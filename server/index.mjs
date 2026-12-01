// SPDX-License-Identifier: GPL-3.0-only

import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createMemorySessions, sessionsFromEnv } from './sessions.mjs';

const prefix = '/api/cgm/';
const authLifetime = 10 * 60_000;
const dayMs = 86_400_000;
const token = () => randomBytes(32).toString('base64url');
const providers = {
  sandbox: 'https://sandbox-api.dexcom.com',
  eu: 'https://api.dexcom.eu',
};

export function configFromEnv(env) {
  const mode = env.DEXCOM_ENV || 'sandbox';
  const origin = new URL(env.CGM_PUBLIC_ORIGIN);
  const loopbackSandbox = mode === 'sandbox' && env.CGM_LOCAL_SANDBOX === '1'
    && origin.protocol === 'http:' && origin.hostname === 'localhost';
  if ((!loopbackSandbox && origin.protocol !== 'https:') ||
      origin.origin !== env.CGM_PUBLIC_ORIGIN) {
    throw new Error('CGM_PUBLIC_ORIGIN must be an HTTPS origin without a trailing slash');
  }
  const appPath = env.CGM_APP_PATH || '/traccia-cgm/';
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(appPath)
      || !Object.hasOwn(providers, mode)
      || !env.DEXCOM_CLIENT_ID || !env.DEXCOM_CLIENT_SECRET) {
    throw new Error('Invalid app path, environment or missing Dexcom credentials');
  }
  return {
    origin: origin.origin, appPath, mode, provider: providers[mode],
    id: env.DEXCOM_CLIENT_ID, secret: env.DEXCOM_CLIENT_SECRET,
  };
}

function cookieValue(req, name) {
  const item = (req.headers.cookie || '').split(';').map(part => part.trim())
    .find(part => part.startsWith(name + '='));
  return item?.slice(name.length + 1);
}

function cookie(name, value, ttl) {
  return name + '=' + value + '; Path=/; Max-Age=' + Math.floor(ttl / 1000)
    + '; Secure; HttpOnly; SameSite=Lax';
}

function bearer(req) {
  return /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')?.[1];
}

function normalizeReadings(data, start, end) {
  if (!Array.isArray(data.records)) throw new Error('Invalid EGV response');
  const readings = new Map();
  for (const entry of data.records) {
    if (!entry || typeof entry.systemTime !== 'string') continue;
    // Dexcom systemTime represents UTC even when the offset is absent.
    const time = /(?:Z|[+-]\d\d:\d\d)$/i.test(entry.systemTime)
      ? entry.systemTime : entry.systemTime + 'Z';
    const ms = Date.parse(time);
    if (!(ms >= start && ms < end) || entry.unit !== 'mg/dL'
        || !Number.isInteger(entry.value) || entry.value < 39 || entry.value > 401) continue;
    const model = ({ g6: 'G6', g7: 'G7', g715day: 'G7 15 Day', 'd1+': 'ONE+' })[
      entry.transmitterGenerationVariant || entry.transmitterGeneration];
    readings.set(ms, { timestamp: new Date(ms).toISOString(), mgDl: entry.value,
      trend: typeof entry.trend === 'string' ? entry.trend : null,
      model: typeof model === 'string' ? model : null });
  }
  return [...readings.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

export function createCgmServer(config, fetchProvider = fetch, servePreview,
  sessions = createMemorySessions(), httpOptions = {}) {
  const attempts = new Map();
  const nativeTickets = new Map();
  const sessionLifetime = sessions.lifetime;
  const redirectUri = config.origin + prefix + 'dexcom/callback';
  const clearAuth = cookie('__Host-traccia_oauth', '', 0);

  async function exchange(params) {
    const response = await fetchProvider(config.provider + '/v3/oauth2/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
      body: new URLSearchParams({ client_id: config.id, client_secret: config.secret, ...params }),
    });
    if (!response.ok) {
      const error = new Error('Provider token exchange failed');
      if (params.grant_type === 'refresh_token' && response.status === 400) {
        const failure = await response.json().catch(() => null);
        error.invalidGrant = failure?.error === 'invalid_grant';
      }
      throw error;
    }
    const data = await response.json();
    if (typeof data.access_token !== 'string' || !data.access_token
        || typeof data.refresh_token !== 'string' || !data.refresh_token
        || !Number.isFinite(Number(data.expires_in)) || Number(data.expires_in) <= 0) {
      throw new Error('Invalid provider token response');
    }
    return { access: data.access_token, refresh: data.refresh_token,
      accessUntil: Date.now() + Number(data.expires_in) * 1000 };
  }

  function authorize(res, state) {
    const url = new URL('/v3/oauth2/login', config.provider);
    url.search = new URLSearchParams({ client_id: config.id, redirect_uri: redirectUri,
      response_type: 'code', scope: 'offline_access', state });
    res.setHeader('Set-Cookie', cookie('__Host-traccia_oauth', state, authLifetime));
    res.writeHead(303, { Location: url.href }).end();
  }

  function expire(now) {
    for (const map of [attempts, nativeTickets]) {
      for (const [key, item] of map) if (item.until <= now) map.delete(key);
    }
    sessions.expire(now);
  }

  const expiry = setInterval(() => expire(Date.now()), 60_000);
  expiry.unref();
  const server = createServer(httpOptions, async (req, res) => {
    if (servePreview && !req.url.startsWith(prefix)) {
      await servePreview(req, res);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(data));
    const fail = (status, error) => json(status, { error });
    const now = Date.now();
    expire(now);
    try {
      const url = new URL(req.url, config.origin);
      const route = url.pathname;
      const method = req.method;
      if (method === 'POST' && req.headers.origin && req.headers.origin !== config.origin) {
        return fail(403, 'invalid_origin');
      }
      if (method === 'GET' && route === prefix + 'dexcom/connect') {
        if (attempts.size >= 1000 || sessions.size >= 5000) return fail(503, 'busy');
        const state = token();
        attempts.set(state, { until: now + authLifetime });
        return authorize(res, state);
      }
      if (method === 'POST' && route === prefix + 'dexcom/mobile/start') {
        if (attempts.size >= 1000 || nativeTickets.size >= 1000 || sessions.size >= 5000) {
          return fail(503, 'busy');
        }
        const state = token();
        const proof = token();
        const attempt = { until: now + authLifetime, proof, opened: false };
        nativeTickets.set(proof, attempt);
        attempts.set(state, attempt);
        return json(200, { proof, url: config.origin + prefix + 'dexcom/mobile/open?state=' + state });
      }
      if (method === 'GET' && route === prefix + 'dexcom/mobile/open') {
        const state = url.searchParams.get('state');
        const attempt = attempts.get(state);
        if (!attempt?.proof || attempt.opened) return fail(400, 'invalid_attempt');
        attempt.opened = true;
        return authorize(res, state);
      }
      if (method === 'GET' && route === prefix + 'dexcom/callback') {
        const state = url.searchParams.get('state');
        const attempt = attempts.get(state);
        if (!attempt || cookieValue(req, '__Host-traccia_oauth') !== state) {
          return fail(400, 'invalid_state');
        }
        attempts.delete(state);
        res.setHeader('Set-Cookie', clearAuth);
        try {
          const code = url.searchParams.get('code');
          if (!code || sessions.size >= 5000) throw new Error('Authorization incomplete');
          const credentials = await exchange({ grant_type: 'authorization_code',
            redirect_uri: redirectUri, code });
          if (attempt.proof && (attempt.until <= Date.now() || nativeTickets.get(attempt.proof) !== attempt)) {
            throw new Error('Mobile authorization expired');
          }
          if (attempt.proof) {
            attempt.credentials = credentials;
            return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
              .end('Accesso completato. Torna a GlucoFree.');
          }
          const session = token();
          await sessions.delete(cookieValue(req, '__Host-traccia'));
          await sessions.create(session, { ...credentials, until: Date.now() + sessionLifetime });
          res.setHeader('Set-Cookie', [clearAuth, cookie('__Host-traccia', session, sessionLifetime)]);
          return res.writeHead(303, { Location: config.appPath }).end();
        } catch {
          if (attempt.proof) {
            attempt.failed = true;
            return fail(400, 'authorization_failed');
          }
          return res.writeHead(303, { Location: config.appPath + '?collegamento=interrotto' }).end();
        }
      }
      if (method === 'POST' && route === prefix + 'dexcom/mobile/finish') {
        const proof = bearer(req);
        const attempt = nativeTickets.get(proof);
        if (!attempt) return fail(401, 'invalid_attempt');
        if (attempt.failed) {
          nativeTickets.delete(proof);
          return fail(400, 'authorization_failed');
        }
        if (!attempt.credentials || attempt.saving) return res.writeHead(202).end();
        if (sessions.size >= 5000) return fail(503, 'busy');
        attempt.saving = true;
        const session = token();
        try {
          await sessions.create(session, { ...attempt.credentials, until: Date.now() + sessionLifetime });
        } finally {
          attempt.saving = false;
        }
        nativeTickets.delete(proof);
        return json(200, { session, mode: config.mode });
      }

      const sessionKey = bearer(req) || cookieValue(req, '__Host-traccia');
      if (method === 'GET' && route === prefix + 'status') {
        res.setHeader('X-GlucoFree-Session-Store', sessions.renewWithin ? 'persistent' : 'memory');
        return json(200, { connected: !!(await sessions.get(sessionKey)), mode: config.mode });
      }
      if (method === 'POST' && route === prefix + 'logout') {
        await sessions.delete(sessionKey);
        res.setHeader('Set-Cookie', cookie('__Host-traccia', '', 0));
        return res.writeHead(204).end();
      }
      if (method === 'GET' && route === prefix + 'readings') {
        if (!await sessions.get(sessionKey)) return fail(401, 'not_connected');
        const requestedDays = url.searchParams.getAll('days');
        if (requestedDays.length > 1 || (requestedDays.length === 1
            && !/^(?:[1-9]|[1-8][0-9]|90)$/.test(requestedDays[0]))) {
          return fail(400, 'invalid_reading_window');
        }
        const days = Number(requestedDays[0] ?? 4);
        const release = await sessions.lock(sessionKey);
        if (!release) return fail(429, 'request_in_progress');
        try {
          const session = await sessions.get(sessionKey);
          if (!session) return fail(401, 'not_connected');
          if (session.accessUntil <= now + 30_000) {
            Object.assign(session, await exchange({ grant_type: 'refresh_token',
              refresh_token: session.refresh }));
            if (!await sessions.update(sessionKey, session)) return fail(401, 'not_connected');
          }
          const end = Math.floor(now / 1000) * 1000;
          const start = end - days * dayMs;
          const upstreamWindows = [];
          // Dexcom's v3 API accepts at most 30 days per request, with an exclusive end.
          // https://ui-g7int-us.platform.dexcomdev.com/docs/dexcomv3/endpoint-overview
          for (let from = start; from < end; from += 30 * dayMs) {
            upstreamWindows.push([from, Math.min(from + 30 * dayMs, end)]);
          }
          const signal = AbortSignal.timeout(12_000);
          const windows = await Promise.all(upstreamWindows.map(async ([from, to]) => {
            const egvs = new URL('/v3/users/self/egvs', config.provider);
            egvs.search = new URLSearchParams({
              startDate: new Date(from).toISOString().slice(0, 19),
              endDate: new Date(to).toISOString().slice(0, 19),
            });
            const response = await fetchProvider(egvs, { redirect: 'error',
              headers: { Authorization: 'Bearer ' + session.access }, signal });
            return { status: response.status, readings: response.ok
              ? normalizeReadings(await response.json(), from, to) : null };
          }));
          if (windows.some(window => window.status === 401)) {
            await sessions.update(sessionKey, { ...session, accessUntil: 0 });
          }
          if (windows.some(window => !window.readings)) {
            return fail(windows.some(window => window.status === 429) ? 429 : 502, 'provider_unavailable');
          }
          const readings = windows.flatMap(window => window.readings);
          if (sessions.renewWithin && session.until - now < sessions.renewWithin) {
            if (!await sessions.update(sessionKey, { ...session, until: now + sessionLifetime })) {
              return fail(401, 'not_connected');
            }
          } else if (!await sessions.get(sessionKey)) return fail(401, 'not_connected');
          return json(200, { mode: config.mode, readings, ...(requestedDays.length && { days }) });
        } catch (error) {
          if (error.invalidGrant) {
            await sessions.delete(sessionKey);
            return fail(401, 'authorization_expired');
          }
          return fail(502, 'provider_unavailable');
        } finally {
          await Promise.resolve().then(release).catch(() => {});
        }
      }
      return fail(404, 'not_found');
    } catch {
      if (!res.headersSent) return fail(502, 'service_unavailable');
      res.end();
    }
  });
  server.on('close', () => clearInterval(expiry));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = configFromEnv(process.env);
  createCgmServer(config, fetch, undefined, sessionsFromEnv(process.env, config.origin + ':' + config.mode))
    .listen(Number(process.env.PORT || 8080), '127.0.0.1');
}
