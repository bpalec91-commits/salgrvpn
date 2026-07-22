import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SalgrService, TrafficBudget, selectBestConfig } from '../src/backend/service.js';

test('TrafficBudget никогда не резервирует больше лимита', () => {
  const budget = new TrafficBudget(850_000_000);
  assert.equal(budget.reserve(700_000_000), 700_000_000);
  assert.equal(budget.reserve(150_000_001), 0);
  assert.equal(budget.reserve(150_000_000), 150_000_000);
  assert.equal(budget.remainingBytes, 0);
  assert.ok(budget.reservedBytes <= budget.limitBytes);
});

test('normalizeLocation понимает формат lat/lon резервного GeoIP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'salgr-location-'));
  const service = new SalgrService({ root });
  await service.ready;
  clearInterval(service.timer);
  assert.deepEqual(service.normalizeLocation({ status: 'success', countryCode: 'NL', lat: 52.37, lon: 4.89 }), {
    country: 'NL', latitude: 52.37, longitude: 4.89, anycast: false
  });
});

test('selectBestConfig выбирает только полностью проверенный лучший маршрут', () => {
  const configs = [
    { id: 'untested', rating: 100 },
    { id: 'failed', rating: 99, testedAt: 'now', measuredMbps: 50, lastError: 'fail' },
    { id: 'slow', rating: 80, ping: 70, testedAt: 'now', measuredMbps: 10, lastError: null },
    { id: 'best', rating: 80, ping: 40, testedAt: 'now', measuredMbps: 12, lastError: null }
  ];
  assert.equal(selectBestConfig(configs)?.id, 'best');
});

test('maybeAutoSwitch переключает активный VPN на лучший проверенный конфиг', async () => {
  const root = await mkdtemp(join(tmpdir(), 'salgr-switch-')); const service = new SalgrService({ root }); await service.ready; clearInterval(service.timer);
  service.state.settings.autoSwitchBest = true;
  service.state.configs = [
    { id: 'old', name: 'Old', protocol: 'vless', host: 'old.test', port: 443, credential: 'a', rating: 60, testedAt: 'now', measuredMbps: 5, lastError: null },
    { id: 'best', name: 'Best', protocol: 'vless', host: 'best.test', port: 443, credential: 'b', rating: 90, testedAt: 'now', measuredMbps: 20, lastError: null }
  ];
  service.state.connectedConfigId = 'old'; const starts = [];
  service.core = { process: {}, start: async config => { starts.push(config.outbounds[0].server); return { running: true }; } };
  const result = await service.maybeAutoSwitch();
  assert.equal(result.switched, true); assert.equal(service.state.connectedConfigId, 'best'); assert.deepEqual(starts, ['best.test']);
});

test('maybeAutoSwitch восстанавливает прежний маршрут при ошибке нового', async () => {
  const root = await mkdtemp(join(tmpdir(), 'salgr-rollback-')); const service = new SalgrService({ root }); await service.ready; clearInterval(service.timer);
  service.state.settings.autoSwitchBest = true;
  service.state.configs = [
    { id: 'old', name: 'Old', protocol: 'vless', host: 'old.test', port: 443, credential: 'a', rating: 60, testedAt: 'now', measuredMbps: 5, lastError: null },
    { id: 'best', name: 'Best', protocol: 'vless', host: 'best.test', port: 443, credential: 'b', rating: 90, testedAt: 'now', measuredMbps: 20, lastError: null }
  ];
  service.state.connectedConfigId = 'old'; const starts = [];
  service.core = { process: {}, start: async config => { const host = config.outbounds[0].server; starts.push(host); if (host === 'best.test') throw new Error('cannot start'); return { running: true }; } };
  const result = await service.maybeAutoSwitch();
  assert.equal(result.switched, false); assert.equal(service.state.connectedConfigId, 'old'); assert.deepEqual(starts, ['best.test', 'old.test']);
});