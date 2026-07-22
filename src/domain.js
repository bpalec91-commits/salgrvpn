export const clampRating = value => Math.min(100, Math.max(0, Number(value)));

export function configIdentity(config) {
  return [config.protocol, config.host.toLowerCase(), config.port, config.credential, config.sni || ''].join('|');
}

export function isPrivateHost(host, resolvedAddresses = []) {
  if (host.toLowerCase() === 'localhost') return true;
  return resolvedAddresses.some(address => {
    if (address === '::1') return true;
    const octets = address.split('.').map(Number);
    if (octets.length !== 4 || octets.some(Number.isNaN)) return false;
    return octets[0] === 127 || octets[0] === 10 ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 169 && octets[1] === 254);
  });
}

export function cleanConfigs(configs, resolvedByHost = {}) {
  const seen = new Set();
  return configs.filter(config => {
    const identity = configIdentity(config);
    if (seen.has(identity) || isPrivateHost(config.host, resolvedByHost[config.host] || [])) return false;
    seen.add(identity);
    return true;
  });
}

export function distanceBonus(distanceKm) {
  const scale = [[250, 10], [300, 9], [500, 8], [750, 7], [1000, 6], [2500, 5], [4000, 4], [5000, 3], [7500, 2], [10000, 1]];
  return scale.find(([limit]) => distanceKm <= limit)?.[1] ?? 0;
}

export function geoBonus({ country, distanceKm = Infinity, anycast = false }, restricted = ['IR', 'CN']) {
  if (anycast || !country) return 7;
  const fixed = { SG: 15, BG: 10, GR: 10, MK: 10, AL: 10, RS: 10, XK: 10, HR: 10, BA: 10, HU: 9, RU: 5, BY: 3 };
  if (country in fixed) return fixed[country];
  if (restricted.includes(country)) return -5;
  return distanceBonus(distanceKm);
}

export function distanceKm(first, second) {
  if (![first?.latitude, first?.longitude, second?.latitude, second?.longitude].every(Number.isFinite)) return Infinity;
  const radians = value => value * Math.PI / 180;
  const latitudeDelta = radians(second.latitude - first.latitude);
  const longitudeDelta = radians(second.longitude - first.longitude);
  const a = Math.sin(latitudeDelta / 2) ** 2 + Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude)) * Math.sin(longitudeDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function speedBaseline(usb) {
  return usb >= 18 ? 18 : usb * 0.5;
}

export function speedScore(measured, usb) {
  const baseline = speedBaseline(usb);
  return (measured - baseline) * (usb >= 18 ? 1 : 5);
}

export function pingThreshold(baselinePing) {
  return baselinePing < 100 ? 150 : 150 + (Math.max(0, baselinePing - 100) / 100) * 50;
}

export function pingStability(samples, baselinePing, windowSeconds = 60) {
  const threshold = pingThreshold(baselinePing);
  let exceedingSeconds = 0;
  let maxAmplitude = 0;
  samples.forEach((_, index) => {
    const window = samples.slice(Math.max(0, index - windowSeconds + 1), index + 1);
    const amplitude = Math.max(...window) - Math.min(...window);
    maxAmplitude = Math.max(maxAmplitude, amplitude);
    if (amplitude > threshold) exceedingSeconds += 1;
  });
  return { threshold, exceedingSeconds, maxAmplitude, delta: exceedingSeconds >= 30 ? -0.1 * (maxAmplitude - threshold) : 0 };
}

export function shortPingStability(samples, baselinePing, options = {}) {
  const timeoutValue = Number(options.timeoutValue ?? 5000);
  const valid = samples.filter(value => Number.isFinite(value) && value < timeoutValue);
  const threshold = pingThreshold(baselinePing);
  const timeoutRatio = samples.length ? (samples.length - valid.length) / samples.length : 1;
  if (!valid.length) return { threshold, exceedingSeconds: 0, exceedingRatio: 0, maxAmplitude: 0, timeoutRatio, timeoutDelta: -20, delta: -20 };
  const windowSize = Math.max(2, Math.min(valid.length, Number(options.windowSeconds ?? 10)));
  const amplitudes = valid.map((_, index) => {
    const window = valid.slice(Math.max(0, index - windowSize + 1), index + 1);
    return Math.max(...window) - Math.min(...window);
  });
  const sorted = [...amplitudes].sort((a, b) => a - b);
  const amplitudeP95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  const exceedingSeconds = amplitudes.filter(value => value > threshold).length;
  const exceedingRatio = exceedingSeconds / amplitudes.length;
  const amplitudeDelta = exceedingRatio >= Number(options.exceedingRatio ?? 0.1) ? -0.1 * Math.max(0, amplitudeP95 - threshold) : 0;
  const timeoutDelta = timeoutRatio <= 0.02 ? 0 : timeoutRatio <= 0.05 ? -3 : timeoutRatio <= 0.1 ? -7 : timeoutRatio <= 0.2 ? -12 : -20;
  return { threshold, exceedingSeconds, exceedingRatio, maxAmplitude: amplitudeP95, timeoutRatio, timeoutDelta, delta: Math.max(-20, amplitudeDelta + timeoutDelta) };
}

export function speedConfidence(downloadedBytes, targetBytes, samples = 1) {
  if (!targetBytes || downloadedBytes < Math.min(2_000_000, targetBytes * 0.25)) return 0;
  const coverage = Math.min(1, downloadedBytes / targetBytes);
  return Math.min(1, coverage * (samples > 1 ? 1 : 0.8));
}

export function applyQuickSlowResult(config, result, settings) {
  if (!result.vpnWorks) return applySlowResult(config, result, settings);
  const baseline = speedBaseline(result.usb);
  const goodSpeed = config.goodSpeed ?? ((result.measured + baseline) / 2);
  // Короткий пакетный тест показывает диагностику ping, но не применяет
  // штраф стабильности из §3.4.1: для него нужны 5 минут и >=30 секунд превышения.
  const ping = shortPingStability(result.pingSamples, result.baselinePing);
  const confidence = Math.min(1, Math.max(0, Number(result.speedConfidence ?? 0)));
  const speed = Math.max(-25, Math.min(25, speedScore(result.measured, result.usb) * confidence));
  const speedStabilityDelta = Math.max(-15, Math.min(15, speedStability(result.measured, baseline, goodSpeed) * confidence));
  const delta = 10 + speed + speedStabilityDelta;
  const lastRatingBreakdown = { success: 10, speed, pingStability: 0, speedStability: speedStabilityDelta, total: delta };
  return applyRating({ ...config, goodSpeed, lastRatingBreakdown }, delta, settings.deletionThreshold);
}

export function speedStability(avgSpeed, baseline, goodSpeed) {
  if (avgSpeed < baseline) return -(baseline - avgSpeed);
  if (avgSpeed < goodSpeed) return -((goodSpeed - ((goodSpeed + avgSpeed) / 2)) / 10);
  if (avgSpeed > goodSpeed) return (avgSpeed - goodSpeed) / 10;
  return 0;
}

export function applyRating(config, delta, deletionThreshold = 25) {
  const rating = clampRating((config.rating ?? 50) + delta);
  return { ...config, rating, deleted: rating < Math.min(49, Math.max(0, deletionThreshold)) };
}

export function applyGeoResult(config, serverLocation, userLocation, settings = {}) {
  if (!serverLocation) return config;
  if (!userLocation) return { ...config, country: serverLocation.country || config.country, serverLocation };
  const movedKm = config.geoUserLocation ? distanceKm(config.geoUserLocation, userLocation) : Infinity;
  const movementThresholdKm = Number(settings.geoRecheckDistanceKm ?? 100);
  if (config.geoApplied && movedKm < movementThresholdKm) return config;
  const serverDistanceKm = serverLocation.anycast ? Infinity : distanceKm(userLocation, serverLocation);
  const nextBonus = geoBonus({ country: serverLocation.country, distanceKm: serverDistanceKm, anycast: serverLocation.anycast }, settings.restrictedCountries);
  const previousBonus = config.geoApplied ? Number(config.geoBonusApplied || 0) : 0;
  return applyRating({
    ...config,
    country: serverLocation.country || config.country,
    serverLocation,
    geoApplied: true,
    geoBonusApplied: nextBonus,
    geoUserLocation: userLocation,
    geoDistanceKm: Number.isFinite(serverDistanceKm) ? Math.round(serverDistanceKm) : null,
    lastGeoAt: new Date().toISOString()
  }, nextBonus - previousBonus, settings.deletionThreshold);
}

export function applyFastResult(config, passed, threshold) {
  return passed ? { ...config, lastFastPassed: true } : applyRating({ ...config, lastFastPassed: false }, -10, threshold);
}

export function applySlowResult(config, result, settings) {
  if (!result.vpnWorks) return applyRating({ ...config, lastRatingBreakdown: { success: -20, speed: 0, pingStability: 0, speedStability: 0, total: -20 } }, -20, settings.deletionThreshold);
  const baseline = speedBaseline(result.usb);
  const goodSpeed = config.goodSpeed ?? ((result.measured + baseline) / 2);
  const ping = pingStability(result.pingSamples, result.baselinePing);
  const speed = speedScore(result.measured, result.usb);
  const speedStabilityDelta = speedStability(result.measured, baseline, goodSpeed);
  const delta = 10 + speed + ping.delta + speedStabilityDelta;
  const lastRatingBreakdown = { success: 10, speed, pingStability: ping.delta, speedStability: speedStabilityDelta, total: delta };
  return applyRating({ ...config, goodSpeed, lastRatingBreakdown }, delta, settings.deletionThreshold);
}