// SPDX-License-Identifier: GPL-3.0-only

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const day = 86_400_000;
const validId = /^[A-Za-z0-9_-]{43}$/;

export function createMemorySessions() {
  const values = new Map();
  const locks = new Set();
  return {
    lifetime: 8 * 60 * 60_000,
    get size() { return values.size; },
    expire(now) {
      for (const [id, session] of values) if (session.until <= now) values.delete(id);
    },
    get: id => values.get(id),
    create: (id, value) => values.set(id, value),
    update(id, value) {
      if (!values.has(id)) return false;
      values.set(id, value);
      return true;
    },
    delete: id => values.delete(id),
    lock(id) {
      if (locks.has(id)) return null;
      locks.add(id);
      return () => locks.delete(id);
    },
  };
}

export function sessionsFromEnv(env, namespace, fetchStore = fetch) {
  const { UPSTASH_REDIS_REST_URL: endpoint, UPSTASH_REDIS_REST_TOKEN: token,
    CGM_SESSION_KEY: secret } = env;
  if (!endpoint && !token && !secret) return createMemorySessions();
  if (!endpoint || !token || !/^[a-f0-9]{64}$/i.test(secret ?? '')) {
    throw new Error('Persistent sessions require all three storage settings');
  }
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.upstash.io') || url.origin !== endpoint) {
    throw new Error('Invalid Upstash REST origin');
  }
  const key = Buffer.from(secret, 'hex');
  function sessionKey(id) {
    return 'glucofree:session:' + createHash('sha256').update(namespace + ':' + id).digest('hex');
  }
  async function command(...args) {
    const response = await fetchStore(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!response.ok) throw new Error('Session store unavailable');
    const data = await response.json();
    if (!Object.hasOwn(data, 'result') || data.error) throw new Error('Session store rejected request');
    return data.result;
  }
  function seal(id, value) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(Buffer.from(id));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
  }
  function open(id, value) {
    const bytes = Buffer.from(value, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      .setAAD(Buffer.from(id)).setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
  }
  async function save(id, value, condition) {
    const name = sessionKey(id);
    const ttl = Math.max(1, Math.ceil((value.until - Date.now()) / 1000));
    return await command('SET', name, seal(name, value), 'EX', ttl, condition) === 'OK';
  }
  return {
    lifetime: 30 * day,
    renewWithin: 29 * day,
    size: 0,
    expire() {},
    async get(id) {
      if (!validId.test(id)) return undefined;
      const name = sessionKey(id);
      const value = await command('GET', name);
      if (value === null) return undefined;
      const session = open(name, value);
      return session.until > Date.now() ? session : undefined;
    },
    async create(id, value) {
      if (!await save(id, value, 'NX')) throw new Error('Session collision');
    },
    update: (id, value) => save(id, value, 'XX'),
    async delete(id) {
      if (validId.test(id)) await command('DEL', sessionKey(id));
    },
    async lock(id) {
      const lockKey = sessionKey(id) + ':lock';
      const owner = randomBytes(18).toString('base64url');
      if (await command('SET', lockKey, owner, 'PX', 60_000, 'NX') !== 'OK') return null;
      return async () => {
        await command('EVAL',
          "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
          1, lockKey, owner);
      };
    },
  };
}
