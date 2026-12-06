import {
  STATS_KEY,
  STATS_RETENTION_DAYS,
  STATS_TTL_SECONDS,
} from './store.js';

const DAY_MS = 86_400_000;

/**
 * Event types that may be stored. Anything else is rejected, so a client can
 * never sneak free-form data (a filename, a message body, an IP) into Redis
 * through the stat channel.
 */
export const EVENT_TYPES = new Set([
  'peer_connect',
  'message_sent',
  'file_offered',
  'file_accepted',
  'file_declined',
  'file_completed',
  'file_failed',
  'file_cancelled',
]);

export function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function clampInt(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(Math.max(Math.round(n), min), max);
}

function cutoffDay(days = STATS_RETENTION_DAYS) {
  return utcDay(new Date(Date.now() - days * DAY_MS));
}

function fieldDay(field) {
  let match = /^[scbdp]:(\d{4}-\d{2}-\d{2})/.exec(field);
  if (!match) match = /^pruned:(\d{4}-\d{2}-\d{2})$/.exec(field);
  return match ? match[1] : null;
}

/*
 * Increment any number of daily counters in one command. The first write of a
 * UTC day also prunes fields older than the retention window, so a single Redis
 * hash can hold all history without a scheduled job.
 */
const STATS_INCR_SCRIPT = `
local key = KEYS[1]
local day = ARGV[1]
local cutoff = ARGV[2]
local ttl = tonumber(ARGV[3])
for i = 4, #ARGV, 2 do
  redis.call('HINCRBY', key, ARGV[i], ARGV[i + 1])
end
local marker = 'pruned:' .. day
if redis.call('HSETNX', key, marker, '1') == 1 then
  local fields = redis.call('HKEYS', key)
  for _, f in ipairs(fields) do
    local d = string.match(f, '^[scbdp]:(%d%d%d%d%-%d%d%-%d%d)')
    if not d then d = string.match(f, '^pruned:(%d%d%d%d%-%d%d%-%d%d)$') end
    if d and d < cutoff then redis.call('HDEL', key, f) end
  end
end
redis.call('EXPIRE', key, ttl)
return 1
`;

const STATS_PEAK_SCRIPT = `
local key = KEYS[1]
local field = ARGV[1]
local n = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local current = tonumber(redis.call('HGET', key, field) or '0')
if n > current then redis.call('HSET', key, field, n) end
redis.call('EXPIRE', key, ttl)
return 1
`;

const STATS_CLEANUP_SCRIPT = `
local key = KEYS[1]
local cutoff = ARGV[1]
local fields = redis.call('HKEYS', key)
local removed = 0
for _, f in ipairs(fields) do
  local d = string.match(f, '^[scbdp]:(%d%d%d%d%-%d%d%-%d%d)')
  if not d then d = string.match(f, '^pruned:(%d%d%d%d%-%d%d%-%d%d)$') end
  if d and d < cutoff then
    redis.call('HDEL', key, f)
    removed = removed + 1
  end
end
return removed
`;

function parseMetricField(field) {
  const match = /^([scbdp]):(\d{4}-\d{2}-\d{2})(?::(.+))?$/.exec(field);
  if (!match) return null;
  const kind = match[1];
  const day = match[2];
  const rest = match[3] || '';
  if (kind === 's' || kind === 'p') return { kind, day, type: null, ok: null };
  const idx = rest.lastIndexOf(':');
  if (idx < 0) return null;
  const type = rest.slice(0, idx);
  const ok = rest.slice(idx + 1);
  if (!EVENT_TYPES.has(type) || (ok !== '0' && ok !== '1')) return null;
  return { kind, day, type, ok };
}

function emptySummary(days) {
  const n = [1, 7, 30].includes(Number(days)) ? Number(days) : 7;
  const today = utcDay();
  const startDay = utcDay(new Date(Date.now() - (n - 1) * DAY_MS));
  const daily = [];
  for (let i = 0; i < n; i += 1) {
    daily.push({
      date: utcDay(new Date(Date.now() - (n - 1 - i) * DAY_MS)),
      sessions: 0,
      messages: 0,
      files: 0,
      bytes: 0,
      failed: 0,
      peakPeers: 0,
    });
  }
  return {
    rangeDays: n,
    startDate: startDay,
    endDate: today,
    generatedAt: new Date().toISOString(),
    totals: {
      sessions: 0,
      peakPeers: 0,
      p2pOk: 0,
      p2pFailed: 0,
      messages: 0,
      files: 0,
      bytes: 0,
      avgTransferMs: null,
      failed: 0,
      declined: 0,
      cancelled: 0,
      successRate: null,
    },
    daily,
  };
}

export class Stats {
  constructor(store) {
    if (!store) throw new Error('Stats requires a store');
    this.store = store;
    this.droppedEvents = 0;
    this._lastDropLog = 0;
    this._memoryCleanupDay = '';
  }

  async startSession() {
    const day = utcDay();
    try {
      await this._incr([['s:' + day, 1]], day);
      return true;
    } catch (err) {
      this._drop('session', err);
      return false;
    }
  }

  async endSession() {
    // Sessions are counted at join time; there is no per-session row to close.
    return true;
  }

  async recordEvent(sessionId, event) {
    if (!event || typeof event !== 'object') return false;
    const type = typeof event.type === 'string' ? event.type : '';
    if (!EVENT_TYPES.has(type)) return false;

    const ok = event.ok === false ? 0 : 1;
    const bytes = clampInt(event.bytes, 0, 1e15) ?? 0;
    const durationMs =
      event.durationMs == null ? null : clampInt(event.durationMs, 0, 7 * DAY_MS);
    const day = utcDay();

    const entries = [[`c:${day}:${type}:${ok}`, 1]];
    if (bytes > 0) entries.push([`b:${day}:${type}:${ok}`, bytes]);
    if (durationMs != null) entries.push([`d:${day}:${type}:${ok}`, durationMs]);

    try {
      await this._incr(entries, day);
      return true;
    } catch (err) {
      this._drop('event', err);
      return false;
    }
  }

  async touchPeak(day, count) {
    const n = clampInt(count, 0, 10_000);
    if (!day || n == null) return;
    const field = `p:${day}`;
    try {
      if (this.store.kind === 'redis') {
        await this.store.eval(STATS_PEAK_SCRIPT, [STATS_KEY], [
          field,
          n,
          STATS_TTL_SECONDS,
        ]);
      } else {
        const current = Number((await this.store.hget(STATS_KEY, field)) || 0);
        if (n > current) await this.store.hset(STATS_KEY, { [field]: n }, STATS_TTL_SECONDS);
      }
    } catch (err) {
      this._drop('peak', err);
    }
  }

  async cleanup(days = STATS_RETENTION_DAYS) {
    const cutoff = cutoffDay(days);
    try {
      if (this.store.kind === 'redis') {
        await this.store.eval(STATS_CLEANUP_SCRIPT, [STATS_KEY], [cutoff]);
      } else {
        await this._cleanupMemory(cutoff);
      }
    } catch (err) {
      this._drop('cleanup', err);
    }
  }

  /**
   * Aggregates for the admin dashboard. `days` is 1 (today), 7 or 30.
   * Days are UTC calendar days. One HGETALL returns every range, which keeps
   * the dashboard cheap on the Upstash free tier.
   */
  async summary(days = 7) {
    const n = [1, 7, 30].includes(Number(days)) ? Number(days) : 7;
    const all = await this.store.hgetall(STATS_KEY);
    const rows = new Map();
    for (let i = 0; i < n; i += 1) {
      const date = utcDay(new Date(Date.now() - (n - 1 - i) * DAY_MS));
      rows.set(date, {
        date,
        sessions: 0,
        messages: 0,
        files: 0,
        bytes: 0,
        failed: 0,
        peakPeers: 0,
      });
    }

    const agg = new Map();
    const bump = (type, ok, field, value) => {
      const key = `${type}:${ok}`;
      let rec = agg.get(key);
      if (!rec) {
        rec = { count: 0, bytes: 0, duration: 0 };
        agg.set(key, rec);
      }
      rec[field] += value;
    };

    for (const [field, raw] of Object.entries(all)) {
      const parsed = parseMetricField(field);
      if (!parsed) continue;
      const value = Number(raw);
      if (!Number.isFinite(value)) continue;
      const row = rows.get(parsed.day);
      if (parsed.kind === 's') {
        if (row) row.sessions += value;
        continue;
      }
      if (parsed.kind === 'p') {
        if (row) row.peakPeers = Math.max(row.peakPeers, value);
        continue;
      }
      if (!row) continue;
      if (parsed.kind === 'c') bump(parsed.type, parsed.ok, 'count', value);
      if (parsed.kind === 'b') bump(parsed.type, parsed.ok, 'bytes', value);
      if (parsed.kind === 'd') bump(parsed.type, parsed.ok, 'duration', value);
      if (parsed.kind === 'c') {
        if (parsed.type === 'message_sent' && parsed.ok === '1') row.messages += value;
        if (parsed.type === 'file_completed' && parsed.ok === '1') row.files += value;
        if (parsed.type === 'file_failed' && parsed.ok === '0') row.failed += value;
      }
      if (parsed.kind === 'b' && parsed.type === 'file_completed' && parsed.ok === '1') {
        row.bytes += value;
      }
    }

    const daily = [...rows.values()];
    const count = (type, ok) => agg.get(`${type}:${ok}`)?.count ?? 0;
    const bytes = (type, ok) => agg.get(`${type}:${ok}`)?.bytes ?? 0;
    const duration = (type, ok) => agg.get(`${type}:${ok}`)?.duration ?? 0;

    const sessions = daily.reduce((sum, row) => sum + row.sessions, 0);
    const peakPeers = daily.reduce((max, row) => Math.max(max, row.peakPeers), 0);
    const messages = count('message_sent', '1');
    const files = count('file_completed', '1');
    const totalBytes = bytes('file_completed', '1');
    const failed = count('file_failed', '0');
    const declined = count('file_declined', '0');
    const cancelled = count('file_cancelled', '0');
    const denom = files + failed + declined + cancelled;

    return {
      rangeDays: n,
      startDate: daily[0].date,
      endDate: daily.at(-1).date,
      generatedAt: new Date().toISOString(),
      totals: {
        sessions,
        peakPeers,
        p2pOk: count('peer_connect', '1'),
        p2pFailed: count('peer_connect', '0'),
        messages,
        files,
        bytes: totalBytes,
        avgTransferMs:
          files > 0 ? Math.round(duration('file_completed', '1') / files) : null,
        failed,
        declined,
        cancelled,
        successRate: denom > 0 ? Math.round((files / denom) * 1000) / 10 : null,
      },
      daily,
    };
  }

  close() {}

  async _incr(entries, day) {
    const cutoff = cutoffDay();
    if (this.store.kind === 'redis') {
      const args = [day, cutoff, STATS_TTL_SECONDS];
      for (const [field, value] of entries) args.push(field, value);
      await this.store.eval(STATS_INCR_SCRIPT, [STATS_KEY], args);
      return;
    }

    await this.store.hincrbyMany(STATS_KEY, entries, STATS_TTL_SECONDS);
    if (this._memoryCleanupDay !== day) {
      this._memoryCleanupDay = day;
      await this._cleanupMemory(cutoff);
    }
  }

  async _cleanupMemory(cutoff) {
    const all = await this.store.hgetall(STATS_KEY);
    const old = Object.keys(all).filter((field) => {
      const day = fieldDay(field);
      return day && day < cutoff;
    });
    if (old.length) await this.store.hdel(STATS_KEY, ...old);
  }

  _drop(where, err) {
    this.droppedEvents += 1;
    const now = Date.now();
    // Log at most once a minute so a Redis hiccup cannot spam the console.
    if (now - this._lastDropLog > 60_000) {
      this._lastDropLog = now;
      console.warn(`[stats] dropped ${where}: ${err?.message || err}`);
    }
  }
}

export class NoopStats {
  constructor() {
    this.disabled = true;
  }
  async startSession() {}
  async endSession() {}
  async recordEvent() {
    return false;
  }
  async touchPeak() {}
  async cleanup() {}
  async summary(days = 7) {
    return emptySummary(days);
  }
  close() {}
}
