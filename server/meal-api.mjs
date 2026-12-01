// SPDX-License-Identifier: GPL-3.0-only

import { createHmac, randomBytes } from 'node:crypto';
import { isIP, SocketAddress } from 'node:net';
import { cleanMealPhoto } from './meal-photo.mjs';
import { recognizeMeal } from './meal-vision.mjs';

const maxImageBytes = 2 * 1024 * 1024;
const maxBodyBytes = Math.ceil(maxImageBytes / 3) * 4 + 4096;
const minuteMs = 60_000;
const dayMs = 86_400_000;

class MealRequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    const timer = setTimeout(() => fail(408, 'upload_timeout'), 15_000);
    const clear = () => {
      clearTimeout(timer);
      req.off('data', add);
      req.off('error', abort);
      req.off('close', abort);
      req.off('end', finish);
    };
    const fail = (status, code) => {
      clear();
      chunks = [];
      req.pause();
      reject(new MealRequestError(status, code));
    };
    const add = chunk => {
      size += chunk.length;
      if (size > maxBodyBytes) return fail(413, 'photo_too_large');
      chunks.push(chunk);
    };
    const abort = () => fail(400, 'invalid_upload');
    const finish = () => {
      clear();
      resolve(Buffer.concat(chunks, size));
    };
    req.on('data', add);
    req.once('error', abort);
    req.once('close', abort);
    req.once('end', finish);
  });
}

function parseUpload(body) {
  let payload;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new MealRequestError(400, 'invalid_json');
  }
  if (!payload || Array.isArray(payload) || typeof payload !== 'object'
      || Object.keys(payload).some(key => key !== 'image' && key !== 'note')
      || typeof payload.image !== 'string' || payload.image.length % 4
      || ('note' in payload && (typeof payload.note !== 'string' || payload.note.length > 500
        || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(payload.note)))) {
    throw new MealRequestError(400, 'invalid_meal');
  }
  const photo = Buffer.from(payload.image, 'base64');
  if (photo.length > maxImageBytes) throw new MealRequestError(413, 'photo_too_large');
  if (!photo.length || photo.toString('base64') !== payload.image) {
    throw new MealRequestError(400, 'invalid_photo');
  }
  try {
    return { photo: cleanMealPhoto(photo), note: payload.note };
  } catch {
    throw new MealRequestError(400, 'invalid_photo');
  }
}

function clientAddress(req, behindRender) {
  const connecting = req.headers['cf-connecting-ip'];
  const address = behindRender && typeof connecting === 'string' && isIP(connecting)
    ? connecting
    : req.socket.remoteAddress || 'unknown';
  const family = isIP(address);
  if (family === 6) {
    const canonical = new SocketAddress({ address, family: 'ipv6' }).address;
    if (canonical.startsWith('::ffff:')) return canonical.slice(7);
    // Group privacy addresses from the same standard IPv6 prefix.
    const [head, tail] = canonical.split('::');
    const leading = head ? head.split(':') : [];
    const trailing = tail ? tail.split(':') : [];
    const expanded = leading.concat(Array(8 - leading.length - trailing.length).fill('0'), trailing);
    return expanded.slice(0, 4).join(':');
  }
  return address;
}

function counterFor(interval) {
  return { interval, current: -1, total: 0, byClient: new Map() };
}

function refresh(counter, now) {
  const current = Math.floor(now / counter.interval);
  if (current === counter.current) return;
  counter.current = current;
  counter.total = 0;
  counter.byClient.clear();
}

function count(counter, client) {
  counter.total++;
  counter.byClient.set(client, (counter.byClient.get(client) ?? 0) + 1);
}

export function createMealHandler(env, fetchProvider) {
  const configured = /^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '')
    && Boolean(env.CLOUDFLARE_API_TOKEN?.trim());
  const allowedOrigins = new Set([env.CGM_PUBLIC_ORIGIN, env.RENDER_EXTERNAL_URL].filter(Boolean));
  const quotaDay = counterFor(dayMs);
  const attempts = counterFor(minuteMs);
  const fingerprintKey = randomBytes(32);
  let jobs = 0;

  return async (req, res) => {
    const path = req.url.split('?')[0];
    const headers = {
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    };
    const end = (status, payload, extra) => {
      if (res.destroyed) return;
      const body = payload ? JSON.stringify(payload) : undefined;
      res.writeHead(status, {
        ...headers,
        ...(body && { 'Content-Type': 'application/json; charset=utf-8' }),
        ...extra,
      }).end(req.method === 'HEAD' ? undefined : body);
    };
    const fail = (status, error, extra) => end(status, { error }, {
      ...(!req.complete && { Connection: 'close' }),
      ...extra,
    });
    if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) {
      return fail(403, 'invalid_origin');
    }
    const statusPath = path === '/api/meals/status';
    const methods = statusPath ? ['GET', 'HEAD'] : ['POST'];
    if (!methods.includes(req.method)) {
      return fail(405, 'method_not_allowed', { Allow: methods.join(', ') });
    }
    if (!configured) return fail(503, 'meal_ai_unavailable');
    if (statusPath) return end(204);

    const now = Date.now();
    refresh(attempts, now);
    refresh(quotaDay, now);
    const client = createHmac('sha256', fingerprintKey)
      .update(clientAddress(req, env.RENDER === 'true')).digest('base64url');
    if ((attempts.byClient.get(client) ?? 0) >= 10 || attempts.total >= 45) {
      return fail(429, 'retry_later', { 'Retry-After': Math.ceil((minuteMs - now % minuteMs) / 1000) });
    }
    count(attempts, client);
    const checkQuota = () => (quotaDay.byClient.get(client) ?? 0) >= 6 || quotaDay.total >= 24;
    const quotaReached = time => fail(429, 'meal_quota_reached', {
      'Retry-After': Math.ceil((dayMs - time % dayMs) / 1000),
    });
    if (checkQuota()) return quotaReached(now);
    if (!/^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i.test(req.headers['content-type'] || '')
        || ![undefined, 'identity'].includes(req.headers['content-encoding'])) {
      return fail(415, 'content_type_required');
    }
    if (Number(req.headers['content-length']) > maxBodyBytes) return fail(413, 'photo_too_large');
    if (jobs >= 3) return fail(429, 'busy', { 'Retry-After': '5' });

    jobs++;
    try {
      const upload = parseUpload(await readBody(req));
      const submitted = Date.now();
      refresh(quotaDay, submitted);
      if (checkQuota()) return quotaReached(submitted);
      count(quotaDay, client);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        end(200, await recognizeMeal(upload, env, fetchProvider, controller.signal));
      } finally {
        res.off('close', cancel);
      }
    } catch (error) {
      if (error instanceof MealRequestError) return fail(error.status, error.message);
      if (error.providerStatus === 429) return fail(429, 'provider_quota_reached', { 'Retry-After': '60' });
      if (error.code === 'meal_ai_timeout') return fail(504, error.code);
      if (error.code === 'meal_ai_invalid_response') return fail(502, error.code);
      return fail(502, 'meal_ai_failed');
    } finally {
      jobs--;
    }
  };
}

