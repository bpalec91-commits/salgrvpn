import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessSync, constants } from 'node:fs';
import net from 'node:net';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const platformNames = { win32: 'windows', linux: 'linux', darwin: 'darwin' };
const archNames = { x64: 'amd64', arm64: 'arm64' };

export function bundledBinaryPath(platform = process.platform, arch = process.arch) {
  const platformName = platformNames[platform] || platform;
  const archName = archNames[arch] || arch;
  const executable = platform === 'win32' ? 'sing-box.exe' : 'sing-box';
  return join(projectRoot, 'resources', 'sing-box', `${platformName}-${archName}`, executable);
}

export function resolveSingBoxBinary() {
  if (process.env.SING_BOX_PATH) return process.env.SING_BOX_PATH;
  const bundled = bundledBinaryPath();
  try { accessSync(bundled, constants.X_OK); return bundled; } catch { return 'sing-box'; }
}

export function outbound(config, tag = 'proxy') {
  const value = { type: config.protocol, tag, server: config.host, server_port: config.port };
  if (['vless', 'vmess'].includes(config.protocol)) value.uuid = config.credential;
  if (config.protocol === 'vmess') value.alter_id = config.alterId || 0;
  if (config.protocol === 'trojan') value.password = config.credential;
  if (config.protocol === 'shadowsocks') Object.assign(value, { method: config.method, password: config.credential });
  if (config.sni || config.security === 'tls') value.tls = { enabled: true, server_name: config.sni || config.host };
  if (config.transport === 'ws') value.transport = { type: 'ws', path: config.path || '/', headers: config.sni ? { Host: config.sni } : undefined };
  if (config.flow) value.flow = config.flow;
  return value;
}

export const tunConfig = config => ({ log: { level: 'info', timestamp: true }, inbounds: [{ type: 'tun', tag: 'tun-in', interface_name: 'salgr0', address: ['172.19.0.1/30'], auto_route: true, strict_route: true }], outbounds: [outbound(config), { type: 'direct', tag: 'direct' }], route: { auto_detect_interface: true, final: 'proxy' } });

function freePort() { return new Promise((resolve, reject) => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); server.on('error', reject); }); }

async function freePorts(count) {
  const ports = [];
  for (let index = 0; index < count; index++) ports.push(await freePort());
  return ports;
}

export class SingBoxProcess {
  constructor(binary = resolveSingBoxBinary()) { this.binary = binary; this.process = null; this.directory = null; this.logs = []; }
  available() { return new Promise(resolve => { const child = spawn(this.binary, ['version']); child.once('error', () => resolve(false)); child.once('exit', code => resolve(code === 0)); }); }
  async start(configuration) {
    await this.stop(); this.logs = []; this.directory = await mkdtemp(join(tmpdir(), 'salgrvpn-'));
    const path = join(this.directory, 'config.json'); await writeFile(path, JSON.stringify(configuration, null, 2), { mode: 0o600 });
    this.process = spawn(this.binary, ['run', '-c', path], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.process.stdout.on('data', value => this.logs.push(value.toString())); this.process.stderr.on('data', value => this.logs.push(value.toString()));
    await new Promise((resolve, reject) => { const timer = setTimeout(resolve, 800); this.process.once('error', error => { clearTimeout(timer); reject(error); }); this.process.once('exit', code => { clearTimeout(timer); const details = this.logs.slice(-3).join(''); const permission = /operation not permitted|permission denied/i.test(details); reject(new Error(permission ? `Недостаточно прав для TUN. В Linux выполните: sudo setcap cap_net_admin,cap_net_bind_service+eip "${this.binary}"` : `sing-box code ${code}: ${details}`)); }); });
    return { running: true, pid: this.process.pid };
  }
  async startProxy(config) { const port = await freePort(); await this.start({ log: { level: 'warn' }, inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: port }], outbounds: [outbound(config)], route: { final: 'proxy' } }); return port; }
  async startProxyPool(configs) {
    const ports = await freePorts(configs.length);
    const inbounds = configs.map((config, index) => ({ type: 'mixed', tag: `in-${index}`, listen: '127.0.0.1', listen_port: ports[index] }));
    const outbounds = configs.map((config, index) => outbound(config, `proxy-${index}`));
    const rules = configs.map((config, index) => ({ inbound: [`in-${index}`], outbound: `proxy-${index}` }));
    await this.start({ log: { level: 'warn' }, inbounds, outbounds, route: { rules } });
    return new Map(configs.map((config, index) => [config.id, ports[index]]));
  }
  async stop() {
    if (this.process?.exitCode === null) { this.process.kill('SIGTERM'); await new Promise(resolve => { this.process.once('exit', resolve); setTimeout(resolve, 1500); }); }
    this.process = null; if (this.directory) await rm(this.directory, { recursive: true, force: true }); this.directory = null; return { running: false };
  }
}