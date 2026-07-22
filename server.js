import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { SalgrService } from './src/backend/service.js';

const root = process.env.SALGR_APP_ROOT || process.cwd();
const dataRoot = process.env.SALGR_DATA_ROOT || root;
const port = Number(process.env.PORT || 4173);
const service = new SalgrService({ root: dataRoot });
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function api(request, response, pathname) {
  if (request.method === 'GET' && pathname === '/api/status') return json(response, 200, await service.status());
  if (request.method === 'GET' && pathname === '/api/state') return json(response, 200, service.publicState());
  if (request.method === 'POST' && pathname === '/api/subscriptions') return json(response, 201, await service.addSubscription(await body(request)));
  if (request.method === 'POST' && pathname === '/api/configs') return json(response, 201, await service.addConfig(await body(request)));
  if (request.method === 'POST' && pathname === '/api/settings') return json(response, 200, await service.updateSettings(await body(request)));
  if (request.method === 'POST' && pathname === '/api/tests/fast') return json(response, 202, service.startBatchTest('fast', (await body(request)).subscriptionId));
  if (request.method === 'POST' && pathname === '/api/tests/slow') return json(response, 202, service.startBatchTest('slow', (await body(request)).subscriptionId));
  let match = pathname.match(/^\/api\/subscriptions\/([^/]+)\/refresh$/);
  if (request.method === 'POST' && match) return json(response, 200, await service.refreshSubscription(match[1]));
  match = pathname.match(/^\/api\/subscriptions\/([^/]+)$/);
  if (request.method === 'PATCH' && match) return json(response, 200, await service.updateSubscription(match[1], await body(request)));
  match = pathname.match(/^\/api\/configs\/([^/]+)\/(fast-test|full-test)$/);
  if (request.method === 'POST' && match) return json(response, 200, match[2] === 'fast-test' ? await service.fastTest(match[1]) : await service.fullTest(match[1], await body(request)));
  if (request.method === 'POST' && pathname === '/api/vpn/start') return json(response, 200, await service.startVpn((await body(request)).configId));
  if (request.method === 'POST' && pathname === '/api/vpn/stop') return json(response, 200, await service.stopVpn());
  return false;
}

export const server = createServer(async (request, response) => {
  try {
    const urlPath = decodeURIComponent(new URL(request.url, `http://${request.headers.host}`).pathname);
    if (urlPath.startsWith('/api/')) {
      if (await api(request, response, urlPath) !== false) return;
      return json(response, 404, { error: 'API route not found' });
    }
    const relative = normalize(urlPath === '/' ? 'index.html' : urlPath.slice(1));
    const path = join(root, relative);
    if (!path.startsWith(root) || !(await stat(path)).isFile()) throw new Error('Not found');
    response.writeHead(200, { 'content-type': `${types[extname(path)] || 'application/octet-stream'}; charset=utf-8` });
    response.end(await readFile(path));
  } catch (error) {
    if (request.url.startsWith('/api/')) return json(response, 400, { error: error.message });
    response.writeHead(404).end('Not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`SalgrVPN: http://127.0.0.1:${port}`));

export async function shutdown() {
  await service.stopVpn();
  await new Promise(resolve => server.close(resolve));
}

process.on('SIGINT', async () => { await shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });