// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHostedServer } from './hosted.mjs';

async function run(t, env, provider = () => {
  assert.fail('Unexpected upstream request');
}) {
  const server = createHostedServer(env, provider).listen(0, '127.0.0.1');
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


const meals = '/api/meals/recognize';
const cloudConfig = {
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'test-token',
  RENDER_EXTERNAL_URL: 'https://glucofree.example',
};
const cleanPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9kQAAAAASUVORK5CYII=',
  'base64',
);
const result = { items: [{ name: 'Focaccia', grams: 55 }], question: null };
const answer = () => Response.json({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }],
});
const mealPost = (address, body = { image: cleanPng.toString('base64') }) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(address && { 'CF-Connecting-IP': address }) },
  body: JSON.stringify(body),
});

test('meal readiness checks configuration without sending requests to Cloudflare', async t => {
  const unset = await run(t, {});
  assert.equal((await unset('/api/meals/status')).status, 503);
  assert.equal((await unset(meals, mealPost())).status, 503);
  const request = await run(t, cloudConfig);
  assert.equal((await request('/api/meals/status')).status, 204);
  assert.equal((await request('/api/meals/status', { method: 'HEAD' })).status, 204);
  assert.equal((await request(meals)).headers.get('allow'), 'POST');
});

test('anonymous meal uploads are validated and stripped of metadata before inference', async t => {
  const metadata = Buffer.from('00000007744558747072697661746500000000', 'hex');
  const raw = Buffer.concat([cleanPng.subarray(0, 33), metadata, cleanPng.subarray(33)]);
  let calls = 0;
  const request = await run(t, cloudConfig, (url, options) => {
    calls++;
    assert.match(url, /^https:\/\/api\.cloudflare\.com\/.*\/ai\/v1\/chat\/completions$/);
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.redirect, 'error');
    const sent = JSON.parse(options.body);
    assert.equal(sent.model, '@cf/google/gemma-4-26b-a4b-it');
    assert.equal(sent.store, false);
    assert.equal(sent.messages[1].content[1].image_url.url,
      'data:image/png;base64,' + cleanPng.toString('base64'));
    assert.equal(JSON.parse(sent.messages[1].content[0].text).notaSulPasto, 'mezzo piatto');
    return answer();
  });
  const blocked = mealPost(null);
  blocked.headers.Origin = 'https://other.example';
  assert.equal((await request(meals, blocked)).status, 403);
  const oversized = Buffer.from(cleanPng);
  oversized.writeUInt32BE(1601, 16);
  for (const body of [
    { image: 'x' },
    { image: ' !!!!===', note: '' },
    { image: oversized.toString('base64') },
    { image: cleanPng.toString('base64'), note: 'x'.repeat(501) },
    { image: cleanPng.toString('base64'), glucose: 115 },
  ]) assert.equal((await request(meals, mealPost(null, body))).status, 400);
  const tooLarge = { image: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') };
  assert.equal((await request(meals, mealPost(null, tooLarge))).status, 413);
  const allowed = mealPost(null, { image: raw.toString('base64'), note: ' mezzo piatto ' });
  allowed.headers.Origin = cloudConfig.RENDER_EXTERNAL_URL;
  const response = await request(meals, allowed);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await response.json(), result);
  assert.equal(calls, 1);
});

test('an optional missing portion does not discard other recognized meal items', async t => {
  const request = await run(t, cloudConfig, (_url, options) => {
    assert.equal(JSON.parse(options.body).chat_template_kwargs.enable_thinking, false);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content:
      JSON.stringify({ items: [{ name: 'Focaccia', grams: 55 }, { name: 'Tonno' }] })
    } }] });
  });
  const response = await request(meals, mealPost(null));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    items: [{ name: 'Focaccia', grams: 55 }, { name: 'Tonno', grams: null }], question: null,
  });
});

test('an incomplete model reply has a distinct client error', async t => {
  const request = await run(t, cloudConfig, () => Response.json({
    choices: [{ finish_reason: 'length', message: { content: '{' } }],
  }));
  const response = await request(meals, mealPost(null));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'meal_ai_invalid_response' });
});

test('meal quotas count submitted jobs across clients and group IPv6 privacy addresses', async t => {
  let calls = 0;
  const request = await run(t, { ...cloudConfig, RENDER: 'true' }, () => {
    calls++;
    return answer();
  });
  for (let index = 0; index < 6; index++) {
    assert.equal((await request(meals, mealPost('2001:db8::' + (index + 1)))).status, 200);
  }
  const clientLimit = await request(meals, mealPost('2001:db8::19'));
  assert.equal(clientLimit.status, 429);
  assert.deepEqual(await clientLimit.json(), { error: 'meal_quota_reached' });
  for (let index = 0; index < 18; index++) {
    assert.equal((await request(meals, mealPost('192.0.2.' + (index + 1)))).status, 200);
  }
  const totalLimit = await request(meals, mealPost('192.0.2.90'));
  assert.equal(totalLimit.status, 429);
  assert.ok(Number(totalLimit.headers.get('retry-after')) > 0);
  assert.equal(calls, 24);
});

test('meal throttles malformed attempts and bounds simultaneous AI calls', async t => {
  const concurrencyReached = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let calls = 0;
  const request = await run(t, { ...cloudConfig, RENDER: 'true' }, async () => {
    if (++calls === 3) concurrencyReached.resolve();
    await gate.promise;
    return answer();
  });
  for (let index = 0; index < 10; index++) {
    assert.equal((await request(meals, mealPost('192.0.2.2', {}))).status, 400);
  }
  const throttled = await request(meals, mealPost('192.0.2.2'));
  assert.equal(throttled.status, 429);
  assert.deepEqual(await throttled.json(), { error: 'retry_later' });
  const pending = [3, 4, 5].map(part => request(meals, mealPost('192.0.2.' + part)));
  try {
    await concurrencyReached.promise;
    const busy = await request(meals, mealPost('192.0.2.6'));
    assert.equal(busy.status, 429);
    assert.deepEqual(await busy.json(), { error: 'busy' });
  } finally {
    gate.resolve();
  }
  assert.deepEqual((await Promise.all(pending)).map(response => response.status), [200, 200, 200]);
});

