// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createClinicalServer, openClinicalDatabase, provisionOwner } from './clinical.mjs';

test('automatic upload persists, and a clinic code grants only scoped and revocable access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'traccia-clinical-'));
  const file = join(dir, 'test.sqlite');
  let db = openClinicalDatabase(file);
  let server;
  let now = Date.parse('2026-11-26T10:00:00Z');

  async function start() {
    server = createClinicalServer(db, { clock: () => now }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  }
  async function stop() {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    db.close();
  }

  try {
    const first = provisionOwner(db);
    const second = provisionOwner(db);
    let base = await start();
    const auth = token => ({ Authorization: `Bearer ${token}` });
    const upload = (token, mgDl) => fetch(base + '/api/clinical/readings', {
      method: 'POST',
      headers: { ...auth(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ readings: [{ measured: now - 60_000, mgDl }] }),
    });
    const view = code => fetch(base + '/clinica/', {
      method: 'POST', body: new URLSearchParams({ code, offset: '0' }),
    });

    assert.equal((await upload('invalid', 103)).status, 401);
    assert.equal((await upload(first.token, 103)).status, 200);
    assert.equal((await upload(first.token, 103)).status, 200);
    assert.equal((await upload(second.token, 187)).status, 200);
    const issue = () => fetch(base + '/api/clinical/share', { method: 'POST', headers: auth(first.token) });
    const issued = await issue();
    assert.equal(issued.status, 201);
    const { code } = await issued.json();
    assert.equal((await upload(code, 199)).status, 401);
    assert.equal((await view(first.token)).status, 403);

    await stop();
    db = openClinicalDatabase(file);
    base = await start();

    const landing = await fetch(base + '/clinica/');
    assert.doesNotMatch(await landing.text(), /<td>103<\/td>/);
    const report = await view(code);
    assert.equal(report.status, 200);
    assert.match(report.headers.get('cache-control'), /no-store/);
    const html = await report.text();
    assert.equal((html.match(/<td>103<\/td>/g) ?? []).length, 1);
    assert.doesNotMatch(html, /<td>187<\/td>/);
    assert.ok(!html.includes(code), 'viewer code is not embedded in the report');

    const revoke = await fetch(base + '/api/clinical/share', { method: 'DELETE', headers: auth(first.token) });
    assert.equal(revoke.status, 200);
    assert.equal((await view(code)).status, 403);
    const { code: expiring } = await (await issue()).json();
    now += 7 * 86_400_000;
    assert.equal((await view(expiring)).status, 403);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

