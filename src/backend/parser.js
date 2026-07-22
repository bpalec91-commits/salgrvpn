import { createHash } from 'node:crypto';

const decode64 = value => Buffer.from(value.trim().replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const withId = config => ({ ...config, id: createHash('sha256').update([config.protocol, config.host, config.port, config.credential, config.sni || ''].join('|')).digest('hex').slice(0, 16), rating: 50 });

function standardUrl(line) {
  const url = new URL(line); const params = url.searchParams;
  return withId({ protocol: url.protocol.slice(0, -1), name: decodeURIComponent(url.hash.slice(1)) || url.hostname, host: url.hostname, port: Number(url.port || 443), credential: decodeURIComponent(url.username || url.password), sni: params.get('sni') || params.get('peer') || '', transport: params.get('type') || 'tcp', path: params.get('path') || '', security: params.get('security') || '', flow: params.get('flow') || '' });
}

function vmess(line) {
  const data = JSON.parse(decode64(line.slice(8)));
  return withId({ protocol: 'vmess', name: data.ps || data.add, host: data.add, port: Number(data.port), credential: data.id, sni: data.sni || data.host || '', transport: data.net || 'tcp', path: data.path || '', security: data.tls || '', alterId: Number(data.aid || 0) });
}

function shadowsocks(line) {
  const [raw, hash = ''] = line.slice(5).split('#'); const [main] = raw.split('?');
  const decoded = main.includes('@') ? main : decode64(main); const at = decoded.lastIndexOf('@');
  const credentials = decoded.slice(0, at); const endpoint = new URL(`tcp://${decoded.slice(at + 1)}`); const colon = credentials.indexOf(':');
  return withId({ protocol: 'shadowsocks', name: decodeURIComponent(hash) || endpoint.hostname, host: endpoint.hostname, port: Number(endpoint.port), method: credentials.slice(0, colon), credential: credentials.slice(colon + 1), sni: '' });
}

export function parseConfigLine(line) {
  const value = line.trim();
  if (!value || value.startsWith('#')) return null;
  if (value.startsWith('vmess://')) return vmess(value);
  if (value.startsWith('ss://')) return shadowsocks(value);
  if (value.startsWith('vless://') || value.startsWith('trojan://')) return standardUrl(value);
  return null;
}

export function parseSubscription(text) {
  let source = text.trim();
  if (!source.includes('://')) { try { source = decode64(source); } catch {} }
  return source.split(/\r?\n/).map(line => { try { return parseConfigLine(line); } catch { return null; } }).filter(Boolean);
}