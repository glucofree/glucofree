// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { configFromEnv, createCgmServer } from './index.mjs';

const config = configFromEnv({
  CGM_PUBLIC_ORIGIN: 'https://traccia.example',
  DEXCOM_CLIENT_ID: 'fixture',
  DEXCOM_CLIENT_SECRET: 'secret-fixture',
});

test('HTTP is accepted only for the explicit localhost Sandbox preview', () => {
  const local = {
    CGM_PUBLIC_ORIGIN: 'http://localhost:8080',
    DEXCOM_CLIENT_ID: 'fixture',
    DEXCOM_CLIENT_SECRET: 'secret-fixture',
  };
  assert.throws(() => configFromEnv(local));
  assert.equal(configFromEnv({ ...local, CGM_LOCAL_SANDBOX: '1' }).mode, 'sandbox');
  assert.throws(() => configFromEnv({ ...local, CGM_LOCAL_SANDBOX: '1', DEXCOM_ENV: 'eu' }));
  assert.throws(() => configFromEnv({
    ...local, CGM_LOCAL_SANDBOX: '1', CGM_PUBLIC_ORIGIN: 'http://test.example',
  }));
});

async function setup(t) {
  const upstream = [];
  const server = createCgmServer(config, async (input, options) => {
    const url = new URL(input);
    const path = url.pathname;
    upstream.push({ path, options });
    if (path.endsWith('/token')) {
      return Response.json({ access_token: 'UPSTREAM', refresh_token: 'REFRESH',
        expires_in: options.body.get('grant_type') === 'authorization_code' ? 2 : 7200 });
    }
    for (const key of ['startDate', 'endDate']) {
      assert.match(url.searchParams.get(key) ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    }
    const start = Date.parse(url.searchParams.get('startDate') + 'Z');
    const end = Date.parse(url.searchParams.get('endDate') + 'Z');
    assert.equal(end - start, 96 * 60 * 60_000);
    const systemTime = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    return Response.json({ records: [
      { systemTime, value: 122, unit: 'mg/dL', trend: 'flat', transmitterGeneration: 'g7', transmitterId: 'PRIVATE' },
      { systemTime: 'invalid', value: 110, unit: 'mg/dL' },
      { systemTime: new Date(Date.parse(systemTime) - 300_000).toISOString().slice(0, -1),
        value: 39, status: 'low', unit: 'mg/dL', transmitterGeneration: 'g6' },
    ] });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const request = (route, options) => fetch(
    'http://127.0.0.1:' + server.address().port + '/api/cgm/' + route,
    { redirect: 'manual', ...options },
  );
  return { request, upstream };
}

test('web connection binds callback to browser, fetches documented EGV records and ends session', async t => {
  const { request, upstream } = await setup(t);
  assert.equal((await request('readings')).status, 401);
  const start = await request('dexcom/connect');
  const auth = start.headers.get('set-cookie').split(';')[0];
  const login = new URL(start.headers.get('location'));
  assert.equal(login.pathname, '/v3/oauth2/login');
  assert.equal(login.searchParams.get('scope'), 'offline_access');
  const state = login.searchParams.get('state');
  const callback = 'dexcom/callback?code=fixture&state=' + state;
  assert.equal((await request(callback)).status, 400);
  assert.equal(upstream.length, 0);
  const finish = await request(callback, { headers: { Cookie: auth } });
  assert.equal(finish.status, 303);
  assert.equal((await request(callback, { headers: { Cookie: auth } })).status, 400);
  const session = finish.headers.getSetCookie().find(cookie => cookie.startsWith('__Host-traccia='));
  assert.match(session, /Secure; HttpOnly; SameSite=Lax/);
  const headers = { Cookie: session.split(';')[0] };
  const result = await request('readings', { headers });
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const body = await result.json();
  assert.equal(body.mode, 'sandbox');
  assert.deepEqual(body.readings.map(item => [item.mgDl, item.model]), [[39, 'G6'], [122, 'G7']]);
  assert.ok(!JSON.stringify(body).includes('PRIVATE'));
  assert.equal(upstream[1].options.body.get('refresh_token'), 'REFRESH');
  assert.equal((await request('logout', { method: 'POST', headers: { ...headers, Origin: 'https://other.example' } })).status, 403);
  assert.equal((await request('logout', { method: 'POST', headers })).status, 204);
  assert.equal((await request('readings', { headers })).status, 401);
});

test('mobile gets only a one-time app session after browser approval', async t => {
  const { request } = await setup(t);
  const start = await request('dexcom/mobile/start', { method: 'POST' });
  const { proof, url } = await start.json();
  const headers = { Authorization: 'Bearer ' + proof };
  const check = () => request('dexcom/mobile/finish', { method: 'POST', headers });
  assert.equal((await check()).status, 202);
  const state = new URL(url).searchParams.get('state');
  assert.notEqual(state, proof);
  const browser = await request('dexcom/mobile/open?state=' + state);
  assert.equal(browser.status, 303);
  const auth = browser.headers.get('set-cookie').split(';')[0];
  const callback = await request('dexcom/callback?code=fixture&state=' + state,
    { headers: { Cookie: auth } });
  assert.equal(callback.status, 200);
  const session = await (await check()).json();
  assert.match(session.session, /^[\w-]{43}$/);
  assert.equal(session.mode, 'sandbox');
  assert.deepEqual(Object.keys(session).sort(), ['mode', 'session']);
  assert.equal((await check()).status, 401);
  const readings = await request('readings', { headers: { Authorization: 'Bearer ' + session.session } });
  assert.equal(readings.status, 200);
});
