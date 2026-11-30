// SPDX-License-Identifier: GPL-3.0-only

import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFromEnv, createCgmServer } from './index.mjs';

const origin = 'http://localhost:8080';
const appPath = '/traccia-cgm/';
const api = configFromEnv({
  ...process.env, CGM_PUBLIC_ORIGIN: origin, CGM_APP_PATH: appPath,
  DEXCOM_ENV: 'sandbox', CGM_LOCAL_SANDBOX: '1',
});
const root = fileURLToPath(new URL('../build/dexcom-sandbox-web', import.meta.url));
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

await readFile(resolve(root, 'index.html'));

async function servePreview(req, res) {
  if (req.headers.host !== 'localhost:8080' || req.method !== 'GET') {
    return res.writeHead(404).end();
  }
  let path;
  try {
    const pathname = decodeURIComponent(new URL(req.url, origin).pathname);
    if (pathname === '/') return res.writeHead(302, { Location: appPath }).end();
    if (!pathname.startsWith(appPath)) return res.writeHead(404).end();
    path = resolve(root, pathname.slice(appPath.length) || 'index.html');
    if (!path.startsWith(root + sep)) return res.writeHead(404).end();
    const contents = await readFile(path);
    return res.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': types[extname(path)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    }).end(contents);
  } catch {
    return res.writeHead(404).end();
  }
}

// Refuse alternate Host headers at the listener before dispatching any route.
const server = createCgmServer(api, fetch, servePreview);
const [request] = server.listeners('request');
server.removeListener('request', request);
server.on('request', (req, res) => {
  if (req.headers.host !== 'localhost:8080') return res.writeHead(421).end();
  return request(req, res);
});
server.listen(8080, '127.0.0.1', () => {
  console.log('Anteprima Dexcom Sandbox: ' + origin + appPath);
});
