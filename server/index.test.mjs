// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { configFromEnv, createCgmServer } from './index.mjs';
import { sessionsFromEnv } from './sessions.mjs';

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

async function setup(t, sessions, requestDays = 4) {
  const upstream = [];
  const server = createCgmServer(config, async (input, options) => {
    const url = new URL(input);
    const path = url.pathname;
    upstream.push({ path, options, url });
    if (path.endsWith('/token')) {
      return Response.json({ access_token: 'UPSTREAM', refresh_token: 'REFRESH',
        expires_in: options.body.get('grant_type') === 'authorization_code' ? 2 : 7200 });
    }
    for (const key of ['startDate', 'endDate']) {
      assert.match(url.searchParams.get(key) ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    }
    const start = Date.parse(url.searchParams.get('startDate') + 'Z');
    const end = Date.parse(url.searchParams.get('endDate') + 'Z');
    assert.equal(end - start, Math.min(30, requestDays) * 86_400_000);
    const systemTime = new Date(end - 3 * 60 * 60 * 1000).toISOString();
    return Response.json({ records: [
      { systemTime, value: 122, unit: 'mg/dL', trend: 'flat', transmitterGeneration: 'g7', transmitterId: 'PRIVATE' },
      { systemTime: 'invalid', value: 110, unit: 'mg/dL' },
      { systemTime: new Date(Date.parse(systemTime) - 300_000).toISOString().slice(0, -1),
        value: 39, status: 'low', unit: 'mg/dL', transmitterGeneration: 'g6' },
    ] });
  }, undefined, sessions).listen(0, '127.0.0.1');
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

test('90-day Dexcom history joins three 30-day windows without changing sandbox metadata', async t => {
  const { request, upstream } = await setup(t, undefined, 90);
  assert.equal((await request('readings?days=90')).status, 401);
  const start = await request('dexcom/connect');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const finish = await request('dexcom/callback?code=fixture&state=' + state, {
    headers: { Cookie: start.headers.get('set-cookie').split(';')[0] },
  });
  const session = finish.headers.getSetCookie().find(cookie => cookie.startsWith('__Host-traccia='));
  const headers = { Cookie: session.split(';')[0] };
  for (const days of ['0', '91', '1.5', '7&days=28']) {
    assert.equal((await request('readings?days=' + days, { headers })).status, 400);
  }
  const response = await request('readings?days=90', { headers });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.mode, 'sandbox');
  assert.equal(body.days, 90);
  assert.equal(body.readings.length, 6);
  assert.deepEqual(body.readings.map(reading => reading.timestamp),
    body.readings.map(reading => reading.timestamp).toSorted());
  const windows = upstream.filter(call => call.path.endsWith('/egvs')).map(call => call.url.searchParams);
  assert.equal(windows.length, 3);
  assert.equal(windows[0].get('endDate'), windows[1].get('startDate'));
  assert.equal(windows[1].get('endDate'), windows[2].get('startDate'));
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

test('persistent Dexcom sessions survive a new backend and temporary storage failure', async t => {
  const values = new Map();
  let unavailable = false;
  const redis = async (_url, options) => {
    if (unavailable) return new Response(null, { status: 503 });
    const [command, key, value, , , condition] = JSON.parse(options.body);
    let result;
    switch (command) {
      case 'GET':
        result = values.get(key) ?? null;
        break;
      case 'DEL':
        result = Number(values.delete(key));
        break;
      case 'SET':
        if ((condition === 'NX' && values.has(key)) ||
            (condition === 'XX' && !values.has(key))) {
          result = null;
        } else {
          values.set(key, value);
          result = 'OK';
        }
        break;
      case 'EVAL': {
        const [, , , lock, owner] = JSON.parse(options.body);
        result = values.get(lock) === owner ? Number(values.delete(lock)) : 0;
        break;
      }
      default:
        assert.fail('Unexpected Redis command');
    }
    return Response.json({ result });
  };
  const env = {
    UPSTASH_REDIS_REST_URL: 'https://fixture.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'unit-test-token',
    CGM_SESSION_KEY: 'ab'.repeat(32),
  };
  const store = () => sessionsFromEnv(env, 'fixture:sandbox', redis);
  const first = await setup(t, store());
  const start = await first.request('dexcom/connect');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const callback = await first.request('dexcom/callback?code=fixture&state=' + state, {
    headers: { Cookie: start.headers.get('set-cookie').split(';')[0] },
  });
  assert.equal(callback.status, 303);
  const sessionCookie = callback.headers.getSetCookie()
    .find(cookie => cookie.startsWith('__Host-traccia=')).split(';')[0];
  const options = { headers: { Cookie: sessionCookie } };
  const bearer = sessionCookie.split('=')[1];
  assert.ok([...values.values()].every(value => !value.includes('REFRESH')));
  assert.ok([...values.keys()].every(name => !name.includes(bearer)));

  const second = await setup(t, store());
  const status = await second.request('status', options);
  assert.equal(status.headers.get('x-glucofree-session-store'), 'persistent');
  assert.equal((await status.json()).connected, true);
  unavailable = true;
  assert.equal((await second.request('status', options)).status, 502);
  unavailable = false;
  assert.equal((await second.request('readings', options)).status, 200);
  assert.equal(second.upstream[0].options.body.get('grant_type'), 'refresh_token');
  assert.equal((await first.request('logout', { ...options, method: 'POST' })).status, 204);
  assert.equal((await second.request('readings', options)).status, 401);
});
