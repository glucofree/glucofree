// SPDX-License-Identifier: GPL-3.0-only

import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const day = 24 * 60 * 60 * 1000;
const retention = 90 * day;
const secret = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const validSecret = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const formatter = new Intl.DateTimeFormat('it-IT', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Rome',
});

export function openClinicalDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS owners (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS readings (
      owner TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
      measured INTEGER NOT NULL, mgdl INTEGER NOT NULL, source TEXT NOT NULL,
      PRIMARY KEY(owner, measured)
    );
    CREATE INDEX IF NOT EXISTS readings_by_age ON readings(measured);
    CREATE TABLE IF NOT EXISTS shares (
      owner TEXT PRIMARY KEY REFERENCES owners(id) ON DELETE CASCADE,
      code_hash TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL
    );
  `);
  return db;
}

export function provisionOwner(db) {
  const token = secret();
  const id = randomBytes(16).toString('hex');
  db.prepare('INSERT INTO owners(id, token_hash) VALUES (?, ?)').run(id, hash(token));
  return { id, token };
}

class RequestError extends Error {
  constructor(status) {
    super('Request rejected');
    this.status = status;
  }
}

async function readBody(req, type, limit) {
  if (req.headers['content-type']?.split(';', 1)[0] !== type) throw new RequestError(415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res, status, value, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store, private',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'X-Robots-Tag': 'noindex, nofollow',
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}

function reportPage(report, invalid = false) {
  const title = 'GlucoFree · Storico per la visita';
  const form = `<form method="post" action="/clinica/" autocomplete="off">
    <label>Codice di condivisione <input name="code" type="password" required minlength="43" maxlength="43" spellcheck="false"></label>
    <label>Intervallo <select name="offset">${Array.from({ length: 14 }, (_, i) =>
      `<option value="${i}"${report?.offset === i ? ' selected' : ''}>${i === 0 ? 'Ultime 24 ore' : `Da ${i + 1} a ${i} giorni fa`}</option>`).join('')}</select></label>
    <button type="submit">Mostra letture</button>
  </form>`;
  const rows = report?.rows ?? [];
  const contents = report == null ? '' : `
    <section><h2>Letture Bluetooth</h2>
    <p>${formatter.format(report.start)} – ${formatter.format(report.end)} · Ora italiana</p>
    <p>${rows.length} letture ricevute. Gli intervalli senza dati restano vuoti.</p>
    ${rows.length === 0 ? '<p>Nessuna lettura disponibile in questo intervallo.</p>' :
    `<table><caption>Storico del glucosio</caption><thead><tr><th>Data e ora</th><th>mg/dL</th><th>Origine</th></tr></thead><tbody>
    ${rows.map(row => `<tr><td>${formatter.format(row.measured)}</td><td>${row.mgdl}</td><td>AiDEX / LinX</td></tr>`).join('')}
    </tbody></table>`}</section>`;
  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
  <style>
    :root{color-scheme:light dark;font:1rem/1.55 system-ui,sans-serif}
    body{margin:0;background:Canvas;color:CanvasText}
    main{max-width:52rem;margin:auto;padding:clamp(1rem,5vw,3rem)}
    h1{font-size:clamp(1.7rem,5vw,2.6rem);line-height:1.15}
    form{display:flex;flex-wrap:wrap;align-items:end;gap:1rem;margin:1.5rem 0}
    label{display:grid;gap:.25rem}input,select,button{font:inherit;padding:.55rem}
    table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
    caption{text-align:left;font-weight:bold;padding:.5rem 0}
    th,td{text-align:left;border-bottom:1px solid GrayText;padding:.5rem}
  </style></head><body><main><h1>${title}</h1><p>Inserisci il codice ricevuto dalla persona che condivide le letture.</p>
  ${invalid ? '<p role="alert">Codice non valido, revocato o scaduto.</p>' : ''}
  ${form}${contents}</main></body></html>`;
}

export function createClinicalServer(db, { clock = Date.now } = {}) {
  const ownerByHash = db.prepare('SELECT id FROM owners WHERE token_hash=?');
  const shareByHash = db.prepare('SELECT owner FROM shares WHERE code_hash=? AND expires>?');
  const putShare = db.prepare(`INSERT INTO shares VALUES (?, ?, ?)
    ON CONFLICT(owner) DO UPDATE SET code_hash=excluded.code_hash, expires=excluded.expires`);
  const revokeShare = db.prepare('DELETE FROM shares WHERE owner=?');
  const shareStatus = db.prepare('SELECT expires FROM shares WHERE owner=? AND expires>?');
  const add = db.prepare(`INSERT INTO readings VALUES (?, ?, ?, 'aidex-linx')
    ON CONFLICT(owner, measured) DO UPDATE SET mgdl=excluded.mgdl`);
  const select = db.prepare(`SELECT measured, mgdl FROM readings
    WHERE owner=? AND measured>? AND measured<=? ORDER BY measured DESC`);
  const purgeReadings = db.prepare('DELETE FROM readings WHERE measured<?');
  const purgeShares = db.prepare('DELETE FROM shares WHERE expires<=?');

  function prune() {
    const now = clock();
    purgeReadings.run(now - retention);
    purgeShares.run(now);
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    try {
      const path = req.url;
      const now = clock();
      if (req.method === 'GET' && path === '/clinica/') {
        return send(res, 200, reportPage(null), 'text/html; charset=utf-8');
      }
      if (req.method === 'POST' && path === '/clinica/') {
        const form = new URLSearchParams(await readBody(req, 'application/x-www-form-urlencoded', 512));
        const code = form.get('code')?.trim();
        const offset = Number(form.get('offset') ?? '0');
        const share = validSecret(code) ? shareByHash.get(hash(code), now) : null;
        if (!share) return send(res, 403, reportPage(null, true), 'text/html; charset=utf-8');
        if (!Number.isInteger(offset) || offset < 0 || offset > 13) throw new RequestError(400);
        const end = now - offset * day;
        const start = end - day;
        return send(res, 200, reportPage({ rows: select.all(share.owner, start, end), offset, start, end }), 'text/html; charset=utf-8');
      }
      if (!path.startsWith('/api/clinical/')) throw new RequestError(404);
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
      const owner = match ? ownerByHash.get(hash(match[1])) : null;
      if (!owner) throw new RequestError(401);

      if (req.method === 'GET' && path === '/api/clinical/profile') {
        return send(res, 200, { shareExpiresAt: shareStatus.get(owner.id, now)?.expires ?? null });
      }
      if (req.method === 'POST' && path === '/api/clinical/readings') {
        let readings;
        try {
          ({ readings } = JSON.parse(await readBody(req, 'application/json', 64 * 1024)));
        } catch (error) {
          if (error instanceof RequestError) throw error;
          throw new RequestError(400);
        }
        if (!Array.isArray(readings) || readings.length < 1 || readings.length > 500 ||
            !readings.every(entry => entry && Number.isSafeInteger(entry.measured) &&
              entry.measured >= now - retention && entry.measured <= now + 60_000 &&
              Number.isInteger(entry.mgDl) && entry.mgDl >= 1 && entry.mgDl <= 1000)) {
          throw new RequestError(400);
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const entry of readings) add.run(owner.id, entry.measured, entry.mgDl);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        return send(res, 200, { accepted: readings.length });
      }
      if (req.method === 'POST' && path === '/api/clinical/share') {
        const code = secret();
        const expiresAt = now + 7 * day;
        putShare.run(owner.id, hash(code), expiresAt);
        return send(res, 201, { code, expiresAt });
      }
      if (req.method === 'DELETE' && path === '/api/clinical/share') {
        revokeShare.run(owner.id);
        return send(res, 200, { revoked: true });
      }
      throw new RequestError(404);
    } catch (error) {
      if (!res.headersSent) send(res, error instanceof RequestError ? error.status : 500, { error: 'Richiesta non riuscita' });
    }
  });
  prune();
  const cleanup = setInterval(prune, 60 * 60 * 1000);
  cleanup.unref();
  server.once('close', () => clearInterval(cleanup));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2] ?? 'serve';
  if (!process.env.CGM_CLINICAL_DB) throw new Error('Imposta CGM_CLINICAL_DB su un percorso privato.');
  const file = resolve(process.env.CGM_CLINICAL_DB);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = openClinicalDatabase(file);
  if (command === 'provision') {
    console.log(JSON.stringify(provisionOwner(db)));
    db.close();
  } else if (command === 'delete-owner' && /^[a-f0-9]{32}$/.test(process.argv[3] ?? '')) {
    db.prepare('DELETE FROM owners WHERE id=?').run(process.argv[3]);
    db.close();
  } else if (command === 'serve') {
    createClinicalServer(db).listen(Number(process.env.CGM_CLINICAL_PORT ?? 8082), '127.0.0.1');
  } else {
    throw new Error('Comando non riconosciuto.');
  }
}

