// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHostedServer } from './hosted.mjs';

async function run(t, env) {
  const server = createHostedServer(env, () => {
    assert.fail('Preview tests do not call the Dexcom API');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, {
    redirect: 'manual', ...options,
  });
}

test('the public landing is accessible before Dexcom setup', async t => {
  const request = await run(t, {});
  const page = await request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const html = await page.text();
  assert.match(html, /GlucoFree/);
  assert.equal((await request('/', { method: 'HEAD' })).status, 200);
  assert.equal((await request('/healthz')).status, 204);
  for (const path of ['/server/index.mjs', '/render.yaml', '/.env', '/api/other', '/%2e%2e%2fserver/index.mjs']) {
    assert.equal((await request(path)).status, 404, path);
  }
  const unavailable = await request('/api/cgm/status');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await unavailable.json(), { error: 'service_unavailable' });
});

test('hosted entry routes the current mobile integration from the public HTTPS origin', async t => {
  const requestedOrigin = 'https://glucofree.example.com';
  const request = await run(t, {
    RENDER_EXTERNAL_URL: 'https://glucofree-preview.onrender.com',
    CGM_PUBLIC_ORIGIN: requestedOrigin,
    DEXCOM_CLIENT_ID: 'fixture',
    DEXCOM_CLIENT_SECRET: 'not-a-real-secret',
  });
  assert.equal((await request('/healthz')).status, 204);
  const status = await request('/api/cgm/status');
  assert.deepEqual(await status.json(), { connected: false, mode: 'sandbox' });
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.equal((await request('/api/cgm/readings')).status, 401);
  const start = await request('/api/cgm/dexcom/mobile/start', { method: 'POST' });
  const { proof, url } = await start.json();
  assert.match(proof, /^[\w-]{43}$/);
  assert.equal(new URL(url).origin, requestedOrigin);
  const open = await request(new URL(url).pathname + new URL(url).search);
  assert.equal(open.status, 303);
  const authorize = new URL(open.headers.get('location'));
  assert.equal(authorize.origin, 'https://sandbox-api.dexcom.com');
  assert.equal(authorize.searchParams.get('redirect_uri'), requestedOrigin + '/api/cgm/dexcom/callback');
  assert.doesNotMatch(authorize.href, /not-a-real-secret/);
});

test('Render supplies the origin before an optional custom domain is set', async t => {
  const request = await run(t, {
    RENDER_EXTERNAL_URL: 'https://glucofree-preview.onrender.com',
    DEXCOM_CLIENT_ID: 'fixture',
    DEXCOM_CLIENT_SECRET: 'not-a-real-secret',
  });
  const start = await request('/api/cgm/dexcom/mobile/start', { method: 'POST' });
  assert.equal(new URL((await start.json()).url).origin, 'https://glucofree-preview.onrender.com');
});

test('partial Dexcom configuration fails during startup', () => {
  assert.throws(() => createHostedServer({
    RENDER_EXTERNAL_URL: 'https://glucofree-preview.onrender.com',
    DEXCOM_CLIENT_ID: 'fixture',
  }), /missing Dexcom credentials/);
});
