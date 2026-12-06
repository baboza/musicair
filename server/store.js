import crypto from 'node:crypto';

export const PEER_TTL_MS = 30_000;
export const MAX_PEERS = 64;
export const SIGNAL_TTL_SECONDS = 60;
export const SIGNAL_MAX_MESSAGES = 200;
export const STATS_RETENTION_DAYS = 90;
export const STATS_TTL_SECONDS = 91 * 86_400;
export const PEERS_KEY = 'ma:peers';
export const STATS_KEY = 'ma:stats';

export const signalKey = (peerId) => `ma:signal:${peerId}`;
export const sessionKey = (token) => `ma:auth:sess:${token}`;
export const failureKey = (ipHash) => `ma:auth:fail:${ipHash}`;

/*
 * One poll does all of this atomically:
 *   HGETALL peers + conditional HSET self + LPOP up to N signals
 * so a normal presence poll costs exactly one Redis command.
 */
const POLL_SCRIPT = `
local peers = redis.call('HGETALL', KEYS[1])
local exists = false
for i = 1, #peers, 2 do
  if peers[i] == ARGV[1] then exists = true; break end
end
if not exists then return {0, peers, {}} end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
local signals = redis.call('LPOP', KEYS[2], tonumber(ARGV[3]))
if not signals then signals = {} end
return {1, peers, signals}
`;

/*
 * Validate both peers and enqueue one signaling message in a single command.
 * Returns 1 on success, -1 for an unknown sender, -2 for an offline target.
 */
const SIGNAL_PUSH_SCRIPT = `
local from = redis.call('HGET', KEYS[1], ARGV[1])
if not from then return -1 end
local to = redis.call('HGET', KEYS[1], ARGV[2])
if not to then return -2 end
redis.call('RPUSH', KEYS[2], ARGV[3])
local max = tonumber(ARGV[4])
redis.call('LTRIM', KEYS[2], -max, -1)
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[5]))
return 1
`;

function hashToObject(value) {
  if (!value) return {};
  if (Array.isArray(value)) {
    const out = {};
    for (let i = 0; i < value.length; i += 2) out[String(value[i])] = value[i + 1];
    return out;
  }
  if (typeof value === 'object') return value;
  return {};
}

/**
 * In-memory fallback for local development and tests. It implements the same
 * small surface as RedisStore, so the API never knows which one it has.
 */
export class MemoryStore {
  constructor() {
    this.kind = 'memory';
    this.data = new Map();
    this.expiry = new Map();
  }

  _alive(key) {
    const expires = this.expiry.get(key);
    if (expires && expires <= Date.now()) {
      this.data.delete(key);
      this.expiry.delete(key);
      return false;
    }
    return true;
  }

  _raw(key) {
    return this._alive(key) ? this.data.get(key) : undefined;
  }

  _put(key, value, ttlSeconds) {
    this.data.set(key, value);
    if (ttlSeconds) this.expiry.set(key, Date.now() + ttlSeconds * 1000);
    else this.expiry.delete(key);
  }

  async get(key) {
    const value = this._raw(key);
    return value === undefined ? null : value;
  }

  async set(key, value, ttlSeconds) {
    this._put(key, String(value), ttlSeconds);
    return 'OK';
  }

  async del(key) {
    const existed = this.data.delete(key);
    this.expiry.delete(key);
    return existed ? 1 : 0;
  }

  async expire(key, ttlSeconds) {
    if (!this._alive(key) || !this.data.has(key)) return 0;
    if (ttlSeconds <= 0) {
      this.data.delete(key);
      this.expiry.delete(key);
      return 1;
    }
    this.expiry.set(key, Date.now() + ttlSeconds * 1000);
    return 1;
  }

  async hget(key, field) {
    const hash = this._raw(key);
    if (!(hash instanceof Map)) return null;
    return hash.has(field) ? hash.get(field) : null;
  }

  async hset(key, values, ttlSeconds) {
    let hash = this._raw(key);
    if (!(hash instanceof Map)) {
      hash = new Map();
      this.data.set(key, hash);
    }
    for (const [field, value] of Object.entries(values)) hash.set(field, String(value));
    if (ttlSeconds) this.expiry.set(key, Date.now() + ttlSeconds * 1000);
    return Object.keys(values).length;
  }

  async hdel(key, ...fields) {
    const hash = this._raw(key);
    if (!(hash instanceof Map)) return 0;
    let removed = 0;
    for (const field of fields) {
      if (hash.delete(field)) removed += 1;
    }
    if (hash.size === 0) {
      this.data.delete(key);
      this.expiry.delete(key);
    }
    return removed;
  }

  async hgetall(key) {
    const hash = this._raw(key);
    if (!(hash instanceof Map)) return {};
    return Object.fromEntries(hash);
  }

  async hgetallMany(keys) {
    return Promise.all(keys.map((key) => this.hgetall(key)));
  }

  async hincrbyMany(key, entries, ttlSeconds) {
    let hash = this._raw(key);
    if (!(hash instanceof Map)) {
      hash = new Map();
      this.data.set(key, hash);
    }
    for (const [field, increment] of entries) {
      const next = Number(hash.get(field) || 0) + Number(increment);
      hash.set(field, String(next));
    }
    if (ttlSeconds) this.expiry.set(key, Date.now() + ttlSeconds * 1000);
    return entries.length;
  }

  async incr(key, ttlSeconds) {
    const next = Number(this._raw(key) || 0) + 1;
    this._put(key, String(next), ttlSeconds);
    return next;
  }

  async llen(key) {
    const list = this._raw(key);
    return Array.isArray(list) ? list.length : 0;
  }

  async rpush(key, values, { ttlSeconds = 0, max = SIGNAL_MAX_MESSAGES } = {}) {
    let list = this._raw(key);
    if (!Array.isArray(list)) {
      list = [];
      this.data.set(key, list);
    }
    list.push(...values.map(String));
    if (list.length > max) list.splice(0, list.length - max);
    if (ttlSeconds) this.expiry.set(key, Date.now() + ttlSeconds * 1000);
    return list.length;
  }

  async takeList(key) {
    const list = this._raw(key);
    if (!Array.isArray(list)) return [];
    this.data.delete(key);
    this.expiry.delete(key);
    return list.slice();
  }

  /**
   * Atomic poll equivalent: read peers, refresh self, drain signals.
   * One Redis EVAL in production; plain map operations locally.
   */
  async pollPeer({ peersKey, signalKey: sigKey, peerId, record, max = SIGNAL_MAX_MESSAGES }) {
    const hash = this._raw(peersKey);
    const exists = hash instanceof Map && hash.has(peerId);
    if (!exists) {
      return { exists: false, peers: hash instanceof Map ? Object.fromEntries(hash) : {}, signals: [] };
    }
    hash.set(peerId, String(record));
    const list = this._raw(sigKey);
    const signals = Array.isArray(list) ? list.splice(0, max) : [];
    if (Array.isArray(list) && list.length === 0) {
      this.data.delete(sigKey);
      this.expiry.delete(sigKey);
    }
    return { exists: true, peers: Object.fromEntries(hash), signals };
  }

  /**
   * Atomic signal push: validate sender/target and append to the target list.
   * Returns 1 on success, -1 for an unknown sender, -2 for an offline target.
   */
  async pushSignal({ peersKey, signalKey: sigKey, from, to, payload, max, ttlSeconds }) {
    const hash = this._raw(peersKey);
    if (!(hash instanceof Map) || !hash.has(from)) return -1;
    if (!hash.has(to)) return -2;
    await this.rpush(sigKey, [payload], { ttlSeconds, max });
    return 1;
  }

  async keys(prefix = '') {
    const out = [];
    for (const key of this.data.keys()) {
      if (this._alive(key) && key.startsWith(prefix)) out.push(key);
    }
    return out;
  }

  async close() {}
}

export class RedisStore {
  constructor(url, token) {
    this.kind = 'redis';
    this.base = String(url).replace(/\/+$/, '');
    this.token = String(token);
  }

  async _request(path, body) {
    const res = await fetch(`${this.base}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`Redis HTTP ${res.status}`);
    return res.json();
  }

  async command(args) {
    const json = await this._request('', args);
    if (json?.error) throw new Error('Redis command failed');
    return json?.result ?? null;
  }

  async pipeline(commands) {
    const json = await this._request('/pipeline', commands);
    if (!Array.isArray(json)) throw new Error('Redis pipeline failed');
    for (const item of json) {
      if (item?.error) throw new Error('Redis pipeline command failed');
    }
    return json.map((item) => item?.result ?? null);
  }

  async eval(script, keys = [], args = []) {
    return this.command([
      'EVAL',
      script,
      String(keys.length),
      ...keys,
      ...args.map((value) => String(value)),
    ]);
  }

  async get(key) {
    return this.command(['GET', key]);
  }

  async set(key, value, ttlSeconds) {
    const args = ['SET', key, String(value)];
    if (ttlSeconds) args.push('EX', String(ttlSeconds));
    return this.command(args);
  }

  async del(key) {
    return this.command(['DEL', key]);
  }

  async expire(key, ttlSeconds) {
    return this.command(['EXPIRE', key, String(ttlSeconds)]);
  }

  async hget(key, field) {
    return this.command(['HGET', key, field]);
  }

  async hset(key, values, ttlSeconds) {
    const fields = Object.entries(values);
    if (!fields.length) return 0;
    const commands = [['HSET', key, ...fields.flatMap(([field, value]) => [field, String(value)])]];
    if (ttlSeconds) commands.push(['EXPIRE', key, String(ttlSeconds)]);
    const results = await this.pipeline(commands);
    return Number(results[0] || 0);
  }

  async hdel(key, ...fields) {
    if (!fields.length) return 0;
    return this.command(['HDEL', key, ...fields]);
  }

  async hgetall(key) {
    return hashToObject(await this.command(['HGETALL', key]));
  }

  async hgetallMany(keys) {
    if (!keys.length) return [];
    const results = await this.pipeline(keys.map((key) => ['HGETALL', key]));
    return results.map((value) => hashToObject(value));
  }

  async hincrbyMany(key, entries, ttlSeconds) {
    if (!entries.length) return 0;
    const commands = entries.map(([field, increment]) => [
      'HINCRBY',
      key,
      field,
      String(increment),
    ]);
    if (ttlSeconds) commands.push(['EXPIRE', key, String(ttlSeconds)]);
    const results = await this.pipeline(commands);
    return Number(results[0] || 0);
  }

  async incr(key, ttlSeconds) {
    const results = await this.pipeline([
      ['INCR', key],
      ['EXPIRE', key, String(ttlSeconds)],
    ]);
    return Number(results[0] || 0);
  }

  async llen(key) {
    return Number((await this.command(['LLEN', key])) || 0);
  }

  async rpush(key, values, { ttlSeconds = 0, max = SIGNAL_MAX_MESSAGES } = {}) {
    if (!values.length) return 0;
    const commands = [
      ['RPUSH', key, ...values.map(String)],
      ['LTRIM', key, String(-max), '-1'],
    ];
    if (ttlSeconds) commands.push(['EXPIRE', key, String(ttlSeconds)]);
    const results = await this.pipeline(commands);
    return Number(results[0] || 0);
  }

  async takeList(key) {
    const result = await this.command([
      'EVAL',
      "local v=redis.call('LRANGE',KEYS[1],0,-1); if #v>0 then redis.call('DEL',KEYS[1]) end; return v",
      '1',
      key,
    ]);
    return Array.isArray(result) ? result : [];
  }

  async pollPeer({ peersKey, signalKey: sigKey, peerId, record, max = SIGNAL_MAX_MESSAGES }) {
    const result = await this.command([
      'EVAL',
      POLL_SCRIPT,
      '2',
      peersKey,
      sigKey,
      peerId,
      String(record),
      String(max),
    ]);
    return {
      exists: Number(result?.[0]) === 1,
      peers: hashToObject(result?.[1]),
      signals: Array.isArray(result?.[2]) ? result[2] : [],
    };
  }

  async pushSignal({ peersKey, signalKey: sigKey, from, to, payload, max, ttlSeconds }) {
    const result = await this.command([
      'EVAL',
      SIGNAL_PUSH_SCRIPT,
      '2',
      peersKey,
      sigKey,
      from,
      to,
      String(payload),
      String(max),
      String(ttlSeconds),
    ]);
    return Number(result);
  }

  async close() {}
}

export function createStore(env = process.env) {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) return new RedisStore(url, token);
  return new MemoryStore();
}

export function hashIp(ip) {
  return crypto.createHash('sha256').update(String(ip || 'unknown')).digest('hex').slice(0, 32);
}
