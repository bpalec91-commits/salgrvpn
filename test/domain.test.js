import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFastResult, applyGeoResult, applyQuickSlowResult, applyRating, applySlowResult, cleanConfigs, distanceBonus, geoBonus, pingStability, pingThreshold, shortPingStability, speedBaseline, speedConfidence, speedScore, speedStability } from '../src/domain.js';

test('очистка удаляет дубли и приватные адреса', () => {
  const base = { protocol: 'vless', host: 'vpn.example', port: 443, credential: 'uuid', sni: 'vpn.example' };
  const local = { ...base, host: 'local.example', credential: 'other' };
  assert.deepEqual(cleanConfigs([base, { ...base, name: 'Другое имя' }, local], { 'local.example': ['192.168.1.2'] }), [base]);
});

test('гео приоритетнее дистанции и anycast получает 7', () => {
  assert.equal(geoBonus({ country: 'SG', distanceKm: 12000 }), 15);
  assert.equal(geoBonus({ country: 'CN', distanceKm: 10 }), -5);
  assert.equal(geoBonus({ country: 'US', anycast: true }), 7);
  assert.equal(distanceBonus(301), 8);
});

test('формулы скорости соответствуют двум режимам USB', () => {
  assert.equal(speedBaseline(100), 18);
  assert.equal(speedScore(20, 100), 2);
  assert.equal(speedBaseline(10), 5);
  assert.equal(speedScore(6, 10), 5);
});

test('порог пинга и 30 превышающих секунд', () => {
  assert.equal(pingThreshold(50), 150);
  assert.equal(pingThreshold(300), 250);
  const samples = [...Array(60).fill(20), ...Array(30).fill(220)];
  assert.ok(pingStability(samples, 50).delta < 0);
});

test('стабильность скорости и рейтинг клэмпятся', () => {
  assert.equal(speedStability(10, 18, 20), -8);
  assert.equal(speedStability(22, 18, 20), 0.2);
  assert.equal(applyRating({ rating: 95 }, 20).rating, 100);
  assert.equal(applyFastResult({ rating: 30 }, false, 25).deleted, true);
});

test('гео-бонус применяется один раз и заменяется только после перемещения пользователя', () => {
  const settings = { deletionThreshold: 25, geoRecheckDistanceKm: 100 };
  const singapore = { country: 'SG', latitude: 1.35, longitude: 103.82 };
  const user = { latitude: 55.75, longitude: 37.62 };
  const first = applyGeoResult({ rating: 50 }, singapore, user, settings);
  const repeated = applyGeoResult(first, singapore, { latitude: 55.76, longitude: 37.62 }, settings);
  assert.equal(first.rating, 65);
  assert.equal(repeated.rating, 65);
  assert.equal(repeated.geoBonusApplied, 15);
});

test('повторный полный успех не повторяет geo, но сохраняет базовые +10 каждого цикла', () => {
  const settings = { deletionThreshold: 25 };
  const geo = applyGeoResult({ rating: 50 }, { country: 'SG', latitude: 1.35, longitude: 103.82 }, { latitude: 55.75, longitude: 37.62 }, settings);
  const result = { vpnWorks: true, usb: 18, measured: 18, baselinePing: 50, pingSamples: Array(300).fill(50) };
  const first = applySlowResult(geo, result, settings);
  const second = applySlowResult(first, result, settings);
  assert.equal(geo.rating, 65);
  assert.equal(first.rating, 75);
  assert.equal(second.rating, 85);
  assert.deepEqual(second.lastRatingBreakdown, { success: 10, speed: 0, pingStability: 0, speedStability: 0, total: 10 });
});

test('короткий ping разделяет амплитуду и долю таймаутов', () => {
  const clean = shortPingStability([40, 42, 39, 43, 41], 30);
  const lossy = shortPingStability([40, 42, 5000, 43, 5000, 41, 5000, 39, 40, 5000], 30);
  assert.equal(clean.delta, 0);
  assert.equal(lossy.timeoutRatio, 0.4);
  assert.equal(lossy.delta, -20);
});

test('confidence скорости не даёт короткому сэмплу чрезмерно менять рейтинг', () => {
  assert.equal(speedConfidence(1_000_000, 7_000_000, 1), 0);
  assert.ok(speedConfidence(7_000_000, 7_000_000, 2) >= 1);
  const result = applyQuickSlowResult({ rating: 50 }, { vpnWorks: true, usb: 100, measured: 100, speedConfidence: 0, baselinePing: 30, pingSamples: Array(20).fill(40) }, { deletionThreshold: 25 });
  assert.equal(result.rating, 60);
});

test('короткий пакетный тест не применяет 5-минутный штраф ping', () => {
  const result = applyQuickSlowResult(
    { rating: 50 },
    { vpnWorks: true, usb: 100, measured: 0, speedConfidence: 0, baselinePing: 30, pingSamples: [40, 5000, 5000, 5000] },
    { deletionThreshold: 25 }
  );
  assert.equal(result.rating, 60);
  assert.equal(result.lastRatingBreakdown.pingStability, 0);
});