import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfigLine, parseSubscription } from '../src/backend/parser.js';
import { bundledBinaryPath, outbound } from '../src/backend/singbox-process.js';

test('разбирает VLESS и параметры транспорта', () => {
  const config = parseConfigLine('vless://uuid@example.com:443?security=tls&sni=cdn.example&type=ws&path=%2Fvpn#Edge');
  assert.equal(config.protocol, 'vless'); assert.equal(config.host, 'example.com'); assert.equal(config.sni, 'cdn.example'); assert.equal(config.path, '/vpn');
});
test('разбирает base64 подписку и vmess', () => {
  const vmess = `vmess://${Buffer.from(JSON.stringify({ ps: 'VM', add: 'vm.example', port: '443', id: 'id', net: 'ws', tls: 'tls' })).toString('base64')}`;
  assert.equal(parseSubscription(Buffer.from(`vless://id@one.example:443#One\n${vmess}`).toString('base64')).length, 2);
});
test('создаёт sing-box outbound', () => { const result = outbound(parseConfigLine('trojan://secret@example.com:443?sni=edge.example#Trojan')); assert.equal(result.password, 'secret'); assert.equal(result.tls.server_name, 'edge.example'); });
test('определяет путь bundled binary по платформе', () => { assert.match(bundledBinaryPath('win32', 'x64'), /resources\/sing-box\/windows-amd64\/sing-box\.exe$/); });