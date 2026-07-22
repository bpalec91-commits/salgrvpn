import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { cleanConfigs, applyFastResult, applyGeoResult, applySlowResult, applyQuickSlowResult, pingStability, shortPingStability, speedBaseline, speedConfidence } from '../domain.js';
import { parseConfigLine, parseSubscription } from './parser.js';
import { SingBoxProcess, tunConfig } from './singbox-process.js';

const initial = { settings: { updateMinutes: 60, maxConcurrent: 8, autoFastTest: true, autoSlowTest: false, autoSwitchBest: true, deletionThreshold: 25, slowTestSeconds: 300, quickTestDeadlineSeconds: 285, quickPingSeconds: 20, testTrafficLimitMb: 1000, geoRecheckDistanceKm: 100, restrictedCountries: ['IR', 'CN'] }, subscriptions: [], configs: [], connectedConfigId: null, logs: [], testReports: [] };
const delay = (host, port, timeout = 5000) => new Promise((resolve, reject) => {
  const started = performance.now(); const socket = net.connect({ host, port });
  const timer = setTimeout(() => { socket.destroy(); reject(new Error('Таймаут')); }, timeout);
  socket.once('connect', () => { clearTimeout(timer); const result = Math.round(performance.now() - started); socket.destroy(); resolve(result); });
  socket.once('error', error => { clearTimeout(timer); reject(error); });
});
const curlMeasure = ({ port, url, timeout = 20, connectTimeout = 3, maxBytes = 0 }) => new Promise((resolve, reject) => {
  const proxy = port ? ['--socks5-hostname', `127.0.0.1:${port}`] : [];
  const range = maxBytes > 0 ? ['--range', `0-${Math.max(0, Math.floor(maxBytes) - 1)}`] : [];
  const child = spawn('curl', ['--location', '--silent', '--show-error', '--output', '/dev/null', ...proxy, ...range, '--connect-timeout', String(connectTimeout), '--max-time', String(timeout), '--write-out', '%{speed_download} %{time_total} %{http_code} %{size_download}', url]);
  let output = ''; let error = '';
  child.stdout.on('data', value => { output += value; }); child.stderr.on('data', value => { error += value; });
  child.once('error', reject); child.once('exit', code => {
    const [bytesPerSecond, seconds, status, downloadedBytes] = output.trim().split(/\s+/).map(Number);
    if (code !== 0 && !(downloadedBytes > 0)) return reject(new Error(error || `curl завершился с кодом ${code}`));
    resolve({ measured: bytesPerSecond * 8 / 1_000_000, seconds, status, downloadedBytes: downloadedBytes || 0, partial: code !== 0 });
  });
});
const curlJson = ({ port, url, timeout = 10 }) => new Promise((resolve, reject) => {
  const proxy = port ? ['--socks5-hostname', `127.0.0.1:${port}`] : [];
  const child = spawn('curl', ['--silent', '--show-error', ...proxy, '--max-time', String(timeout), url]);
  let output = ''; let error = '';
  child.stdout.on('data', value => { output += value; }); child.stderr.on('data', value => { error += value; });
  child.once('error', reject); child.once('exit', code => { try { if (code !== 0) throw new Error(error || `curl завершился с кодом ${code}`); resolve(JSON.parse(output)); } catch (parseError) { reject(parseError); } });
});
const curlText = ({ port, url, timeout = 10 }) => new Promise((resolve, reject) => {
  const proxy = port ? ['--socks5-hostname', `127.0.0.1:${port}`] : [];
  const child = spawn('curl', ['--silent', '--show-error', ...proxy, '--max-time', String(timeout), url]);
  let output = ''; let error = '';
  child.stdout.on('data', value => { output += value; }); child.stderr.on('data', value => { error += value; }); child.once('error', reject);
  child.once('exit', code => code === 0 ? resolve(output.trim()) : reject(new Error(error || `curl завершился с кодом ${code}`)));
});
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const average = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const median = values => { const sorted = [...values].sort((a, b) => a - b); const middle = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2; };
const speedUrl = bytes => `https://speed.cloudflare.com/__down?bytes=${bytes}`;
const probeUrls = ['https://www.gstatic.com/generate_204', 'https://connectivitycheck.android.com/generate_204', 'http://www.msftconnecttest.com/connecttest.txt', 'https://captive.apple.com/hotspot-detect.html'];
const geoUrls = ['https://ipinfo.io/json', 'https://ifconfig.co/json', 'https://ipwho.is/'];
const speedUrls = bytes => [speedUrl(bytes), 'https://cachefly.cachefly.net/10mb.test', 'https://proof.ovh.net/files/10Mb.dat'];
const mapLimit = async (items, limit, worker) => { const queue = [...items]; const workers = Array.from({ length: Math.min(queue.length, Math.max(1, limit)) }, async () => { while (queue.length) await worker(queue.shift()); }); await Promise.all(workers); };

async function firstSuccessful(items, worker) {
  let lastError;
  for (const item of items) { try { return await worker(item); } catch (error) { lastError = error; } }
  throw lastError || new Error('Все проверочные endpoint-ы недоступны');
}

export function selectBestConfig(configs = []) {
  return configs.filter(config => !config.deleted && config.testedAt && config.lastError == null && Number(config.measuredMbps) > 0)
    .sort((first, second) => (Number(second.rating ?? 50) - Number(first.rating ?? 50)) || (Number(first.ping ?? Infinity) - Number(second.ping ?? Infinity)) || first.id.localeCompare(second.id))[0] || null;
}

export class TrafficBudget {
  constructor(limitBytes) { this.limitBytes = Math.max(0, Math.floor(limitBytes)); this.reservedBytes = 0; this.downloadedBytes = 0; }
  reserve(requestedBytes) { const bytes = Math.max(0, Math.floor(requestedBytes)); if (this.reservedBytes + bytes > this.limitBytes) return 0; this.reservedBytes += bytes; return bytes; }
  consume(bytes) { this.downloadedBytes += Math.max(0, Number(bytes) || 0); }
  get remainingBytes() { return Math.max(0, this.limitBytes - this.reservedBytes); }
}

export class SalgrService {
  constructor({ root }) { this.path = join(root, 'data', 'state.json'); this.state = structuredClone(initial); this.core = new SingBoxProcess(); this.batch = null; this.ready = this.load(); this.timer = setInterval(() => this.scheduledRefresh().catch(error => this.note(`Автообновление: ${error.message}`)), 60_000); this.timer.unref(); }
  async load() { try { const stored = JSON.parse(await readFile(this.path, 'utf8')); this.state = { ...structuredClone(initial), ...stored, settings: { ...initial.settings, ...stored.settings } }; } catch { await this.save(); } }
  async save() { await mkdir(join(this.path, '..'), { recursive: true }); await writeFile(this.path, JSON.stringify(this.state, null, 2)); }
  publicState() { return { ...this.state, connected: Boolean(this.core.process), testProgress: this.batch ? { type: this.batch.type, subscriptionId: this.batch.subscriptionId, completed: this.batch.completed, total: this.batch.total, currentSeconds: this.batch.currentSeconds || 0, durationSeconds: this.batch.durationSeconds || this.state.settings.quickTestDeadlineSeconds, phase: this.batch.phase, downloadedBytes: this.batch.downloadedBytes || 0, trafficLimitBytes: this.batch.trafficLimitBytes || 0 } : null }; }
  note(message) { this.state.logs.unshift(`${new Date().toISOString()} ${message}`); this.state.logs = this.state.logs.slice(0, 200); }
  addTestReport(report) { this.state.testReports.unshift({ id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...report }); this.state.testReports = this.state.testReports.slice(0, 100); }
  async status() { await this.ready; return { singBoxAvailable: await this.core.available(), running: Boolean(this.core.process), connectedConfigId: this.state.connectedConfigId }; }
  removeDeleted() { this.state.configs = this.state.configs.filter(config => !config.deleted); }
  async testConcurrent(configs) {
    const queue = [...configs]; const workers = Array.from({ length: Math.min(queue.length, Math.max(1, this.state.settings.maxConcurrent)) }, async () => {
      while (queue.length) await this.fastTest(queue.shift().id);
    });
    await Promise.all(workers);
  }
  shouldAutoSlowTest(configs) { const untested = configs.filter(config => !config.testedAt).length; return configs.length > 0 && (untested === configs.length || (untested >= 3 && untested / configs.length >= 0.5)); }
  startBatchTest(type, subscriptionId) {
    if (this.batch) throw new Error('Тест уже выполняется');
    const configs = this.state.configs.filter(config => config.subscriptionId === subscriptionId); if (!configs.length) throw new Error('В выбранной подписке нет конфигураций');
    this.batch = { type, subscriptionId, completed: 0, total: configs.length };
    this.runBatch(type, configs).catch(error => this.note(`Ошибка ${type === 'slow' ? 'медленного' : 'быстрого'} теста: ${error.message}`));
    return { started: true, type, total: configs.length };
  }
  async runBatch(type, configs) {
    this.note(`${type === 'slow' ? 'Медленный' : 'Быстрый'} тест: запущено ${configs.length} конфигураций`); await this.save();
    try {
      if (type === 'fast') { const queue = [...configs]; const workers = Array.from({ length: Math.min(queue.length, Math.max(1, this.state.settings.maxConcurrent)) }, async () => { while (queue.length) { const config = queue.shift(); await this.fastTest(config.id); this.batch.completed++; } }); await Promise.all(workers); }
      else await this.quickBatchTest(configs);
      await this.maybeAutoSwitch();
      this.note(`${type === 'slow' ? 'Медленный' : 'Быстрый'} тест завершён`);
    } finally { this.batch = null; await this.save(); }
  }
  async scheduledRefresh() {
    await this.ready; const interval = Math.max(5, this.state.settings.updateMinutes) * 60_000; const now = Date.now();
    for (const subscription of this.state.subscriptions) if (!subscription.skipAutoUpdate && (!subscription.updatedAt || now - Date.parse(subscription.updatedAt) >= interval)) await this.refreshSubscription(subscription.id);
  }
  async addSubscription({ name, url, skipAutoUpdate = false }) {
    await this.ready; if (!/^https?:\/\//.test(url || '')) throw new Error('Нужен HTTP(S) URL подписки');
    const subscription = { id: crypto.randomUUID(), name: name || new URL(url).hostname, url, skipAutoUpdate, updatedAt: null };
    this.state.subscriptions.push(subscription); await this.save(); return this.refreshSubscription(subscription.id);
  }
  async updateSettings(values = {}) {
    const numeric = {
      updateMinutes: [5, 10080], maxConcurrent: [1, 64], deletionThreshold: [0, 49], slowTestSeconds: [300, 300], quickTestDeadlineSeconds: [120, 285], quickPingSeconds: [10, 30], testTrafficLimitMb: [100, 1000], geoRecheckDistanceKm: [1, 10000]
    };
    for (const [key, [minimum, maximum]] of Object.entries(numeric)) if (key in values) this.state.settings[key] = Math.min(maximum, Math.max(minimum, Number(values[key])));
    for (const key of ['autoFastTest', 'autoSlowTest', 'autoSwitchBest']) if (key in values) this.state.settings[key] = Boolean(values[key]);
    if (values.autoSwitchBest) await this.maybeAutoSwitch();
    await this.save(); return this.state.settings;
  }
  async updateSubscription(id, values = {}) {
    const subscription = this.state.subscriptions.find(item => item.id === id); if (!subscription) throw new Error('Подписка не найдена');
    if ('skipAutoUpdate' in values) subscription.skipAutoUpdate = Boolean(values.skipAutoUpdate);
    await this.save(); return subscription;
  }
  async addConfig({ name, line }) {
    await this.ready;
    if (!line || !/^(vless|vmess|trojan|ss):\/\//i.test(line.trim())) throw new Error('Нужна VLESS, VMess, Trojan или Shadowsocks-ссылка');
    const parsed = parseConfigLine(line.trim());
    if (!parsed) throw new Error('Не удалось разобрать конфигурацию');
    const subscriptionId = 'local';
    if (!this.state.subscriptions.some(item => item.id === subscriptionId)) this.state.subscriptions.push({ id: subscriptionId, name: 'Отдельные конфигурации', count: 0, skipAutoUpdate: true, local: true });
    const existing = this.state.configs.find(item => item.id === parsed.id);
    const config = { ...parsed, name: name?.trim() || parsed.name, subscriptionId };
    if (existing) Object.assign(existing, config); else this.state.configs.push(config);
    this.state.subscriptions.find(item => item.id === subscriptionId).count = this.state.configs.filter(item => item.subscriptionId === subscriptionId).length;
    this.note(`Добавлена конфигурация: ${config.name}`); await this.save(); return config;
  }
  async refreshSubscription(id) {
    await this.ready; const subscription = this.state.subscriptions.find(item => item.id === id); if (!subscription) throw new Error('Подписка не найдена');
    const response = await fetch(subscription.url, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'SalgrVPN/0.1' } }); if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const parsed = parseSubscription(await response.text()).map(config => ({ ...config, subscriptionId: id })); const resolved = {};
    await Promise.all([...new Set(parsed.map(item => item.host))].map(async host => { try { resolved[host] = (await lookup(host, { all: true })).map(item => item.address); } catch { resolved[host] = []; } }));
    const cleaned = cleanConfigs(parsed, resolved); const old = new Map(this.state.configs.filter(item => item.subscriptionId === id).map(item => [item.id, item]));
    this.state.configs = this.state.configs.filter(item => item.subscriptionId !== id).concat(cleaned.map(item => {
      const previous = old.get(item.id);
      return previous ? { ...previous, ...item, subscriptionId: id } : item;
    }));
    subscription.updatedAt = new Date().toISOString(); this.note(`Подписка ${subscription.name}: загружено ${cleaned.length}`); await this.save();
    if (this.state.settings.autoFastTest) await this.testConcurrent(cleaned);
    const current = this.state.configs.filter(item => item.subscriptionId === id); if (this.state.settings.autoSlowTest && !this.batch && this.shouldAutoSlowTest(current)) this.startBatchTest('slow', id);
    await this.maybeAutoSwitch();
    return { subscription, imported: parsed.length, retained: cleaned.length };
  }
  async fastTest(id) {
    await this.ready; const config = this.state.configs.find(item => item.id === id); if (!config) throw new Error('Конфиг не найден');
    try { config.ping = await delay(config.host, config.port); Object.assign(config, applyFastResult(config, true, this.state.settings.deletionThreshold)); }
    catch (error) { Object.assign(config, applyFastResult(config, false, this.state.settings.deletionThreshold), { lastError: error.message }); }
    this.removeDeleted(); await this.save(); return config;
  }
  async measureBaseline(options = {}) {
    const bytes = Number(options.speedBytes || 5_000_000);
    const [traffic, ping, location] = await Promise.all([
      firstSuccessful(options.speedUrl ? [options.speedUrl] : speedUrls(bytes), url => curlMeasure({ url, maxBytes: bytes, timeout: 15 }).then(value => { if (value.status < 200 || value.status >= 400 || value.measured <= 0) throw new Error(`Speed HTTP ${value.status}`); return value; })),
      firstSuccessful(options.probeUrl ? [options.probeUrl] : probeUrls, url => curlMeasure({ url, timeout: 6 }).then(value => { if (value.status < 200 || value.status >= 400) throw new Error(`Probe HTTP ${value.status}`); return value; })),
      this.resolveLocation(null, options.geoUrl ? [options.geoUrl] : geoUrls).catch(() => null)
    ]);
    if (traffic.status < 200 || traffic.status >= 400 || traffic.measured <= 0) throw new Error('Не удалось измерить скорость без VPN');
    if (ping.status < 200 || ping.status >= 400) throw new Error('Не удалось измерить baseline ping без VPN');
    const result = { usb: traffic.measured, baselinePing: ping.seconds * 1000, userLocation: this.normalizeLocation(location) };
    this.state.lastBaseline = { ...result, measuredAt: new Date().toISOString() };
    this.note(`Baseline без VPN: ${result.usb.toFixed(1)} Мбит/с, ${Math.round(result.baselinePing)} мс`); await this.save(); return result;
  }
  normalizeLocation(value) {
    if (!value?.success && value?.success !== undefined) return null;
    const [locLatitude, locLongitude] = String(value?.loc || '').split(',').map(Number);
    const latitude = Number(value?.latitude ?? value?.lat ?? locLatitude); const longitude = Number(value?.longitude ?? value?.lon ?? locLongitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    return { country: value.country_code || value.countryCode || value.country_iso || (String(value.country || '').length === 2 ? value.country : null), latitude, longitude, anycast: Boolean(value.anycast || value.type === 'anycast') };
  }
  async resolveLocation(port, urls = geoUrls) {
    try {
      return await firstSuccessful(urls, async url => { const location = this.normalizeLocation(await curlJson({ port, url, timeout: 6 })); if (!location) throw new Error(`GeoIP ${url}: неполный ответ`); return location; });
    } catch (primaryError) {
      if (!port) throw primaryError;
      const external = await firstSuccessful(['https://api.ipify.org?format=json', 'https://ifconfig.me/ip', 'https://www.cloudflare.com/cdn-cgi/trace'], async url => {
        if (url.includes('ipify')) return (await curlJson({ port, url, timeout: 6 }))?.ip;
        const output = await curlText({ port, url, timeout: 6 });
        return url.includes('cloudflare') ? output.match(/^ip=(.+)$/m)?.[1]?.trim() : output;
      });
      if (!net.isIP(String(external || '').trim())) throw primaryError;
      const location = this.normalizeLocation(await curlJson({ url: `https://ipwho.is/${encodeURIComponent(String(external).trim())}`, timeout: 6 }));
      if (!location) throw primaryError;
      return location;
    }
  }
  async functionalProbe(port, urls = probeUrls) {
    return firstSuccessful(urls, async url => { const probe = await curlMeasure({ port, url, timeout: 5, connectTimeout: 2 }); if (probe.status < 200 || probe.status >= 400) throw new Error(`Probe HTTP ${probe.status}`); return { ...probe, url }; });
  }
  async speedProbe(port, bytes) {
    const minimumBytes = Math.min(250_000, Math.max(1, bytes * 0.1));
    return firstSuccessful(speedUrls(bytes), async url => { const sample = await curlMeasure({ port, url, maxBytes: bytes, timeout: 7, connectTimeout: 2 }); if (sample.status < 200 || sample.status >= 400 || sample.measured <= 0 || sample.downloadedBytes < minimumBytes) throw new Error(`Speed ${url}: получено только ${sample.downloadedBytes} байт`); return { ...sample, url }; });
  }
  async quickBatchTest(configs, options = {}) {
    if (!await this.core.available()) throw new Error('sing-box не найден. Укажите SING_BOX_PATH');
    const started = Date.now();
    const deadlineSeconds = Number(options.deadlineSeconds || this.state.settings.quickTestDeadlineSeconds || 285);
    const deadlineAt = started + deadlineSeconds * 1000;
    const hardLimitBytes = Math.min(1_000_000_000, Number(this.state.settings.testTrafficLimitMb || 1000) * 1_000_000);
    const budget = new TrafficBudget(Math.floor(hardLimitBytes * 0.85));
    const baselineBytes = budget.reserve(5_000_000);
    const baseline = await this.measureBaseline({ speedBytes: baselineBytes || 2_000_000 });
    budget.consume(baselineBytes);
    const testCore = new SingBoxProcess(this.core.binary);
    const results = new Map(configs.map(config => [config.id, { config, ratingBefore: config.rating ?? 50, pingSamples: [], speedSamples: [], downloadedBytes: 0, targetBytes: 0, serverLocation: null, functional: false }]));
    this.batch.durationSeconds = deadlineSeconds; this.batch.trafficLimitBytes = hardLimitBytes; this.batch.phase = 'Быстрая TCP-фаза';
    const updateProgress = () => { if (!this.batch) return; this.batch.currentSeconds = Math.floor((Date.now() - started) / 1000); this.batch.downloadedBytes = budget.downloadedBytes; };
    const progressTimer = setInterval(updateProgress, 500); progressTimer.unref();
    try {
      await mapLimit(configs, this.state.settings.maxConcurrent, async config => {
        const result = results.get(config.id);
        try { config.ping = await delay(config.host, config.port, 3000); config.lastFastPassed = true; result.fastPassed = true; }
        catch (error) { Object.assign(config, applyFastResult(config, false, this.state.settings.deletionThreshold), { lastError: error.message }); result.error = error.message; result.fastPassed = false; }
      });
      const fastPassed = configs.filter(config => results.get(config.id).fastPassed);
      for (const config of configs.filter(config => !results.get(config.id).fastPassed)) { this.applyQuickBatchResult(results.get(config.id), baseline, Date.now() - started); this.batch.completed++; }
      if (!fastPassed.length) { this.removeDeleted(); this.note('Пакетный тест: ни один конфиг не прошёл TCP-фазу'); return; }
      this.batch.phase = 'Запуск sing-box';
      const ports = await testCore.startProxyPool(fastPassed);
      this.batch.phase = 'Проверка трафика';
      await mapLimit(fastPassed, Math.min(32, this.state.settings.maxConcurrent * 4), async config => {
        const result = results.get(config.id); const port = ports.get(config.id);
        try {
          const probe = options.probeUrl ? await this.functionalProbe(port, [options.probeUrl]) : await this.functionalProbe(port);
          result.functional = true; result.probeUrl = probe.url;
          result.pingSamples.push(probe.seconds * 1000);
        } catch (error) { result.error = error.message; result.pingSamples.push(5000); }
      });
      const alive = fastPassed.filter(config => results.get(config.id).functional);
      this.batch.phase = 'Геолокация';
      await mapLimit(alive.filter(config => !config.geoApplied), 8, async config => { results.get(config.id).serverLocation = await this.resolveLocation(ports.get(config.id), options.geoUrl ? [options.geoUrl] : geoUrls).catch(() => null); });
      const pingSeconds = Number(options.pingSeconds || this.state.settings.quickPingSeconds || 20);
      this.batch.phase = 'Ping и скорость';
      const pingTask = (async () => {
        for (let second = 1; second < pingSeconds && Date.now() < deadlineAt - 10_000; second++) {
          const target = started + second * 1000; const wait = target - Date.now(); if (wait > 0) await sleep(wait);
          await mapLimit(alive, 32, async config => {
            const result = results.get(config.id);
            try { const probe = await curlMeasure({ port: ports.get(config.id), url: result.probeUrl, timeout: 3, connectTimeout: 1.5 }); result.pingSamples.push(probe.status >= 200 && probe.status < 400 ? probe.seconds * 1000 : 5000); }
            catch { result.pingSamples.push(5000); }
          });
        }
      })();
      const usablePrimaryBytes = Math.floor(budget.remainingBytes * 0.82);
      const bytesPerConfig = alive.length ? Math.min(7_000_000, Math.floor(usablePrimaryBytes / alive.length)) : 0;
      await mapLimit(alive, 2, async config => {
        if (Date.now() >= deadlineAt - 20_000) return;
        const result = results.get(config.id); const requestBytes = budget.reserve(bytesPerConfig); if (!requestBytes) return;
        result.targetBytes += requestBytes;
        try {
          const sample = await this.speedProbe(ports.get(config.id), requestBytes);
          budget.consume(sample.downloadedBytes); result.downloadedBytes += sample.downloadedBytes;
          if (sample.measured > 0) result.speedSamples.push(sample.measured);
        } catch (error) { result.error ||= error.message; }
      });
      await pingTask;
      this.batch.phase = 'Уточнение результатов';
      const uncertain = alive.filter(config => {
        const result = results.get(config.id); const confidence = speedConfidence(result.downloadedBytes, result.targetBytes, result.speedSamples.length);
        return confidence < 0.8 || (result.speedSamples[0] || 0) < speedBaseline(baseline.usb) * 1.2;
      }).sort((a, b) => Math.abs((a.rating ?? 50) - this.state.settings.deletionThreshold) - Math.abs((b.rating ?? 50) - this.state.settings.deletionThreshold)).slice(0, 25);
      await mapLimit(uncertain, 2, async config => {
        if (Date.now() >= deadlineAt - 15_000) return;
        const result = results.get(config.id); const requestBytes = budget.reserve(Math.min(6_000_000, budget.remainingBytes)); if (!requestBytes) return;
        result.targetBytes += requestBytes;
        try { const sample = await this.speedProbe(ports.get(config.id), requestBytes); budget.consume(sample.downloadedBytes); result.downloadedBytes += sample.downloadedBytes; if (sample.measured > 0) result.speedSamples.push(sample.measured); } catch {}
      });
      this.batch.phase = 'Рейтинг';
      for (const config of fastPassed) { this.applyQuickBatchResult(results.get(config.id), baseline, Date.now() - started); this.batch.completed++; }
      this.removeDeleted();
      this.note(`Пакетный тест: ${configs.length} конфигов за ${Math.ceil((Date.now() - started) / 1000)} с, speed-трафик ${(budget.downloadedBytes / 1_000_000).toFixed(1)} МБ (лимит ${(hardLimitBytes / 1_000_000).toFixed(0)} МБ)`);
    } finally { clearInterval(progressTimer); await testCore.stop(); }
  }
  applyQuickBatchResult(result, baseline, elapsedMs) {
    const { config, ratingBefore } = result;
    if (result.fastPassed === false) {
      this.addTestReport({ configId: config.id, configName: config.name, host: config.host, port: config.port, protocol: config.protocol, status: 'fast-failed', ratingBefore, ratingAfter: config.rating, rawDelta: -10, appliedDelta: config.rating - ratingBefore, error: result.error, fastPingMs: null, mode: 'quick-batch' }); return;
    }
    if (!result.functional) {
      const rated = applySlowResult(config, { vpnWorks: false }, this.state.settings); Object.assign(config, rated, { lastError: result.error || 'Трафик через VPN не прошёл', testedAt: new Date().toISOString() });
      this.addTestReport({ configId: config.id, configName: config.name, host: config.host, port: config.port, protocol: config.protocol, status: 'vpn-failed', ratingBefore, ratingAfter: config.rating, rawDelta: -20, appliedDelta: config.rating - ratingBefore, error: config.lastError, mode: 'quick-batch' }); return;
    }
    const measured = result.speedSamples.length ? median(result.speedSamples) : 0;
    const confidence = speedConfidence(result.downloadedBytes, result.targetBytes, result.speedSamples.length);
    let rated = applyGeoResult(config, result.serverLocation, baseline.userLocation, this.state.settings); const geoDelta = rated.rating - config.rating;
    rated = applyQuickSlowResult(rated, { vpnWorks: true, usb: baseline.usb, measured, speedConfidence: confidence, baselinePing: baseline.baselinePing, pingSamples: result.pingSamples }, this.state.settings);
    Object.assign(config, rated, { measuredMbps: measured, testedAt: new Date().toISOString(), testDurationSeconds: Math.round(elapsedMs / 1000), pingSampleCount: result.pingSamples.length, speedSampleCount: result.speedSamples.length, lastError: null });
    const ping = shortPingStability(result.pingSamples, baseline.baselinePing); const successful = result.pingSamples.filter(value => value < 5000); const rawDelta = geoDelta + config.lastRatingBreakdown.total;
    this.addTestReport({ configId: config.id, configName: config.name, host: config.host, port: config.port, protocol: config.protocol, status: 'passed', mode: 'quick-batch', ratingBefore, ratingAfter: config.rating, rawDelta, appliedDelta: config.rating - ratingBefore, deletionThreshold: this.state.settings.deletionThreshold, deleted: config.deleted, fastPingMs: config.ping, durationSeconds: Math.round(elapsedMs / 1000), geo: { country: result.serverLocation?.country || config.country || null, anycast: Boolean(result.serverLocation?.anycast), distanceKm: config.geoDistanceKm ?? null, bonus: config.geoBonusApplied ?? null, deltaThisTest: geoDelta }, baseline: { usbMbps: baseline.usb, speedTargetMbps: speedBaseline(baseline.usb), pingMs: baseline.baselinePing }, speed: { averageMbps: measured, minimumMbps: result.speedSamples.length ? Math.min(...result.speedSamples) : 0, maximumMbps: result.speedSamples.length ? Math.max(...result.speedSamples) : 0, samples: result.speedSamples.length, downloadedBytes: result.downloadedBytes, targetBytes: result.targetBytes, confidence, goodSpeedMbps: config.goodSpeed, scoreDelta: config.lastRatingBreakdown.speed, stabilityDelta: config.lastRatingBreakdown.speedStability }, ping: { samples: result.pingSamples.length, successful: successful.length, timeouts: result.pingSamples.length - successful.length, minimumMs: successful.length ? Math.min(...successful) : null, averageMs: successful.length ? average(successful) : null, maximumMs: successful.length ? Math.max(...successful) : null, thresholdMs: ping.threshold, maxAmplitudeMs: ping.maxAmplitude, exceedingSeconds: ping.exceedingSeconds, exceedingRatio: ping.exceedingRatio, timeoutRatio: ping.timeoutRatio, stabilityDelta: ping.delta }, rating: { successDelta: 10, speedDelta: config.lastRatingBreakdown.speed, pingStabilityDelta: config.lastRatingBreakdown.pingStability, speedStabilityDelta: config.lastRatingBreakdown.speedStability, geoDelta, rawTotal: rawDelta } });
  }
  async slowWindow(proxyPort, options = {}) {
    const durationSeconds = Math.max(1, Number(options.durationSeconds ?? this.state.settings.slowTestSeconds ?? 300));
    const pingSamples = []; const speedSamples = []; const started = Date.now();
    const pingLoop = async () => {
      const requests = [];
      for (let second = 0; second < durationSeconds; second++) {
        const target = started + second * 1000; const wait = target - Date.now(); if (wait > 0) await sleep(wait);
        requests.push(curlMeasure({ port: proxyPort, url: options.probeUrl || 'https://www.google.com/generate_204', timeout: 5 })
          .then(probe => probe.status >= 200 && probe.status < 400 ? probe.seconds * 1000 : 5000)
          .catch(() => 5000));
        if (this.batch) this.batch.currentSeconds = second + 1;
      }
      pingSamples.push(...await Promise.all(requests));
    };
    const speedLoop = async () => {
      const sampleCount = Math.max(1, Math.ceil(durationSeconds / 60));
      for (let sample = 0; sample < sampleCount; sample++) {
        const wait = started + sample * 60_000 - Date.now(); if (wait > 0) await sleep(wait);
        try {
          const speed = await curlMeasure({ port: proxyPort, url: options.speedUrl || speedUrl(Number(options.speedBytes || 5_000_000)), timeout: 30 });
          if (speed.status >= 200 && speed.status < 400 && speed.measured > 0) speedSamples.push(speed.measured);
        } catch {}
      }
    };
    await Promise.all([pingLoop(), speedLoop()]);
    return { durationSeconds, pingSamples, speedSamples, measured: speedSamples.length ? average(speedSamples) : 0 };
  }
  async fullTest(id, options = {}) {
    const beforeFast = this.state.configs.find(item => item.id === id); const ratingBefore = beforeFast?.rating ?? 50;
    const config = await this.fastTest(id);
    if (!config.lastFastPassed) {
      this.addTestReport({ configId: id, configName: config.name, host: config.host, protocol: config.protocol, status: 'fast-failed', ratingBefore, ratingAfter: config.rating, appliedDelta: config.rating - ratingBefore, error: config.lastError, fastPingMs: null });
      await this.save(); return config;
    }
    if (!await this.core.available()) throw new Error('sing-box не найден. Укажите SING_BOX_PATH');
    const baseline = Number.isFinite(options.usb) ? options : await this.measureBaseline(options);
    const testCore = new SingBoxProcess(this.core.binary);
    try {
      const proxyPort = await testCore.startProxy(config);
      const [serverLocation, window] = await Promise.all([
        this.resolveLocation(proxyPort, options.geoUrl ? [options.geoUrl] : geoUrls).catch(() => null),
        this.slowWindow(proxyPort, options)
      ]);
      const vpnWorks = window.speedSamples.length > 0 && window.pingSamples.some(value => value < 5000);
      let rated = applyGeoResult(config, serverLocation, baseline.userLocation, this.state.settings);
      const geoDelta = rated.rating - config.rating;
      rated = applySlowResult(rated, { vpnWorks, usb: baseline.usb, measured: window.measured, baselinePing: baseline.baselinePing, pingSamples: window.pingSamples }, this.state.settings);
      Object.assign(config, rated, { measuredMbps: window.measured, testedAt: new Date().toISOString(), testDurationSeconds: window.durationSeconds, pingSampleCount: window.pingSamples.length, speedSampleCount: window.speedSamples.length, lastError: null });
      const ping = pingStability(window.pingSamples, baseline.baselinePing);
      const successfulPings = window.pingSamples.filter(value => value < 5000);
      const rawDelta = geoDelta + config.lastRatingBreakdown.total;
      this.addTestReport({
        configId: id, configName: config.name, host: config.host, port: config.port, protocol: config.protocol, status: vpnWorks ? 'passed' : 'vpn-failed',
        ratingBefore, ratingAfter: config.rating, rawDelta, appliedDelta: config.rating - ratingBefore, clamped: Math.abs(rawDelta - (config.rating - ratingBefore)) > 0.001, deletionThreshold: this.state.settings.deletionThreshold, deleted: config.deleted,
        fastPingMs: config.ping, durationSeconds: window.durationSeconds,
        geo: { country: serverLocation?.country || null, anycast: Boolean(serverLocation?.anycast), distanceKm: config.geoDistanceKm ?? null, bonus: config.geoBonusApplied ?? null, deltaThisTest: geoDelta, appliedPreviously: geoDelta === 0 && Boolean(config.geoApplied) },
        baseline: { usbMbps: baseline.usb, speedTargetMbps: speedBaseline(baseline.usb), pingMs: baseline.baselinePing, userCountry: baseline.userLocation?.country || null },
        speed: { averageMbps: window.measured, minimumMbps: window.speedSamples.length ? Math.min(...window.speedSamples) : 0, maximumMbps: window.speedSamples.length ? Math.max(...window.speedSamples) : 0, samples: window.speedSamples.length, downloadedBytes: window.speedSamples.length * Number(options.speedBytes || 5_000_000), goodSpeedMbps: config.goodSpeed, scoreDelta: config.lastRatingBreakdown.speed, stabilityDelta: config.lastRatingBreakdown.speedStability },
        ping: { samples: window.pingSamples.length, successful: successfulPings.length, timeouts: window.pingSamples.length - successfulPings.length, minimumMs: successfulPings.length ? Math.min(...successfulPings) : null, averageMs: successfulPings.length ? average(successfulPings) : null, maximumMs: successfulPings.length ? Math.max(...successfulPings) : null, thresholdMs: ping.threshold, maxAmplitudeMs: ping.maxAmplitude, exceedingSeconds: ping.exceedingSeconds, stabilityDelta: ping.delta },
        rating: { successDelta: config.lastRatingBreakdown.success, speedDelta: config.lastRatingBreakdown.speed, pingStabilityDelta: config.lastRatingBreakdown.pingStability, speedStabilityDelta: config.lastRatingBreakdown.speedStability, geoDelta, rawTotal: rawDelta }
      });
      this.note(`${config.name}: ${ratingBefore.toFixed(1)} → ${config.rating.toFixed(1)} (сырая Δ ${rawDelta.toFixed(1)}, применено ${(config.rating - ratingBefore).toFixed(1)}); подробнее — в отчёте теста`);
    } catch (error) {
      const failed = applySlowResult(config, { vpnWorks: false }, this.state.settings); Object.assign(config, failed, { lastError: error.message });
      this.addTestReport({ configId: id, configName: config.name, host: config.host, port: config.port, protocol: config.protocol, status: 'error', ratingBefore, ratingAfter: config.rating, rawDelta: -20, appliedDelta: config.rating - ratingBefore, deleted: config.deleted, deletionThreshold: this.state.settings.deletionThreshold, fastPingMs: config.ping, error: error.message });
      this.note(`${config.name}: ошибка полного теста — ${error.message}; рейтинг ${ratingBefore.toFixed(1)} → ${config.rating.toFixed(1)}`);
    }
    finally { await testCore.stop(); }
    this.removeDeleted(); await this.maybeAutoSwitch(); await this.save(); return config;
  }
  async maybeAutoSwitch() {
    if (!this.state.settings.autoSwitchBest || !this.core.process || !this.state.connectedConfigId) return { switched: false, reason: 'disabled-or-disconnected' };
    const best = selectBestConfig(this.state.configs); if (!best || best.id === this.state.connectedConfigId) return { switched: false, reason: best ? 'already-best' : 'no-tested-config' };
    const previous = this.state.configs.find(item => item.id === this.state.connectedConfigId);
    try {
      await this.core.start(tunConfig(best)); this.state.connectedConfigId = best.id; this.note(`Автопереключение: ${previous?.name || 'старый маршрут'} → ${best.name} (рейтинг ${Number(best.rating ?? 50).toFixed(1)})`); await this.save(); return { switched: true, configId: best.id };
    } catch (error) {
      this.note(`Автопереключение на ${best.name} не удалось: ${error.message}`);
      if (previous) try { await this.core.start(tunConfig(previous)); this.state.connectedConfigId = previous.id; this.note(`Восстановлен прежний маршрут: ${previous.name}`); } catch (restoreError) { this.state.connectedConfigId = null; this.note(`Не удалось восстановить ${previous.name}: ${restoreError.message}`); }
      await this.save(); return { switched: false, reason: 'start-failed', error: error.message };
    }
  }
  async startVpn(configId) { await this.ready; const config = this.state.configs.find(item => item.id === configId); if (!config) throw new Error('Конфиг не найден'); if (!await this.core.available()) throw new Error('sing-box не найден. Задайте SING_BOX_PATH'); const result = await this.core.start(tunConfig(config)); this.state.connectedConfigId = configId; this.note(`VPN запущен: ${config.name}`); await this.save(); return result; }
  async stopVpn() { const result = await this.core.stop(); this.state.connectedConfigId = null; await this.save(); return result; }
}