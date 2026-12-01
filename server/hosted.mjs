// SPDX-License-Identifier: GPL-3.0-only

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configFromEnv, createCgmServer } from './index.mjs';
import { sessionsFromEnv } from './sessions.mjs';
import { createMealHandler } from './meal-api.mjs';

const site = new URL('../site/', import.meta.url);
const types = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/vnd.microsoft.icon'],
  ['.woff2', 'font/woff2'],
]);
const safeSegment = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const httpOptions = { headersTimeout: 15_000, requestTimeout: 45_000, connectionsCheckingInterval: 5_000 };

async function serveSite(req, res) {
  const path = req.url.split('?')[0];
  const common = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  };
  if (path === '/healthz') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.writeHead(405, { ...common, Allow: 'GET, HEAD' }).end();
    }
    return res.writeHead(204, common).end();
  }
  if (path.startsWith('/api/')) {
    return res.writeHead(path.startsWith('/api/cgm/') ? 503 : 404, {
      ...common, 'Content-Type': 'application/json',
    }).end(req.method === 'HEAD' ? undefined : JSON.stringify({
      error: path.startsWith('/api/cgm/') ? 'service_unavailable' : 'not_found',
    }));
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.writeHead(405, { ...common, Allow: 'GET, HEAD' }).end();
  }

  // Resolve public files only. No URL decoding or directory indexes.
  const name = path === '/' ? 'index.html' : path.slice(1);
  const type = types.get(extname(name));
  if (!path.startsWith('/') || !type || !name.split('/').every(part => safeSegment.test(part))) {
    return res.writeHead(404, common).end();
  }
  try {
    const body = await readFile(new URL(name, site));
    res.writeHead(200, {
      ...common, 'Content-Type': type, 'Content-Length': body.byteLength,
      'Cache-Control': type.startsWith('text/html') ? 'no-cache' : 'public, max-age=3600',
    }).end(req.method === 'HEAD' ? undefined : body);
  } catch (error) {
    res.writeHead(['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code) ? 404 : 500, common).end();
  }
}

export function createHostedServer(env, fetchProvider = fetch) {
  const meals = createMealHandler(env, fetchProvider);
  const servePublic = (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/api/meals/status' || path === '/api/meals/recognize') return meals(req, res);
    return serveSite(req, res);
  };
  if (!env.DEXCOM_CLIENT_ID && !env.DEXCOM_CLIENT_SECRET) {
    // The site can launch before OAuth is configured with the assigned hostname.
    return createServer(httpOptions, servePublic);
  }
  const config = configFromEnv({
    ...env,
    CGM_PUBLIC_ORIGIN: env.CGM_PUBLIC_ORIGIN || env.RENDER_EXTERNAL_URL,
    CGM_APP_PATH: '/',
  });
  const store = sessionsFromEnv(env, config.origin + ':' + config.mode);
  return createCgmServer(config, fetchProvider, servePublic, store, httpOptions);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createHostedServer(process.env)
    .listen(Number(process.env.PORT || 8080), process.env.HOST || '127.0.0.1');
}
