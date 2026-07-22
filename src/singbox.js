export class SingBoxController {
  constructor(bridge = globalThis.salgrNative) {
    this.bridge = bridge;
  }

  get available() { return Boolean(this.bridge?.singbox); }

  async start(config) {
    if (!this.available) return { mode: 'preview', message: 'Нативный bridge sing-box недоступен в веб-превью' };
    return this.bridge.singbox.start(JSON.stringify(config));
  }

  async stop() {
    if (!this.available) return { mode: 'preview' };
    return this.bridge.singbox.stop();
  }

  async delay(config, timeoutMs) {
    if (!this.available) throw new Error('Нужен нативный bridge sing-box');
    return this.bridge.singbox.delay(JSON.stringify(config), timeoutMs);
  }
}

export function toSingBoxConfig(config) {
  return {
    log: { level: 'info' },
    inbounds: [{ type: 'tun', tag: 'tun-in', interface_name: 'salgr0', auto_route: true, strict_route: true }],
    outbounds: [{ type: config.protocol, tag: 'proxy', server: config.host, server_port: config.port, uuid: config.protocol === 'vless' ? config.credential : undefined, password: config.protocol !== 'vless' ? config.credential : undefined, tls: config.sni ? { enabled: true, server_name: config.sni } : undefined }, { type: 'direct', tag: 'direct' }],
    route: { final: 'proxy', auto_detect_interface: true }
  };
}