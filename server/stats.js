import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 90;

/**
 * Event types that may be stored. Anything else is rejected, so a client can
 * never sneak free-form data (a filename, a message body, an IP) into the DB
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

function sanitizeReason(reason) {
  if (typeof reason !== 'string') return null;
  const clean = reason.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 64);
  return clean || null;
}

export class Stats {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 300');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        browser TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        type TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 1,
        bytes INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        direction TEXT,
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS daily_metrics (
        day TEXT PRIMARY KEY,
        peak_peers INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
      CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, created_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
    `);

    this.stmt = {
      insertSession: this.db.prepare(
        'INSERT INTO sessions (id, device_name, browser, started_at) VALUES (?, ?, ?, ?)'
      ),
      endSession: this.db.prepare(
        'UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL'
      ),
      insertEvent: this.db.prepare(
        `INSERT INTO events (session_id, type, ok, bytes, duration_ms, direction, reason, created_at)
         VALUES (@sessionId, @type, @ok, @bytes, @durationMs, @direction, @reason, @createdAt)`
      ),
      upsertPeak: this.db.prepare(
        `INSERT INTO daily_metrics (day, peak_peers) VALUES (?, ?)
         ON CONFLICT(day) DO UPDATE SET peak_peers = MAX(peak_peers, excluded.peak_peers)`
      ),
    };

    this.droppedEvents = 0;
    this._lastDropLog = 0;
    this.cleanup(RETENTION_DAYS);
  }

  startSession(id, deviceName, browser) {
    try {
      this.stmt.insertSession.run(
        String(id),
        String(deviceName || 'Unknown').slice(0, 40),
        String(browser || 'Other').slice(0, 20),
        new Date().toISOString()
      );
      return true;
    } catch (err) {
      this._drop('session', err);
      return false;
    }
  }

  endSession(id) {
    try {
      this.stmt.endSession.run(new Date().toISOString(), String(id));
      return true;
    } catch (err) {
      this._drop('session-end', err);
      return false;
    }
  }

  recordEvent(sessionId, event) {
    if (!event || typeof event !== 'object') return false;
    const type = typeof event.type === 'string' ? event.type : '';
    if (!EVENT_TYPES.has(type)) return false;

    const ok = event.ok === false ? 0 : 1;
    const bytes = clampInt(event.bytes, 0, 1e15) ?? 0;
    const durationMs = event.durationMs == null ? null : clampInt(event.durationMs, 0, 7 * DAY_MS);
    const direction =
      event.direction === 'in' || event.direction === 'out' ? event.direction : null;
    const reason = sanitizeReason(event.reason);

    try {
      this.stmt.insertEvent.run({
        sessionId: sessionId == null ? null : String(sessionId),
        type,
        ok,
        bytes,
        durationMs,
        direction,
        reason,
        createdAt: new Date().toISOString(),
      });
      return true;
    } catch (err) {
      this._drop('event', err);
      return false;
    }
  }

  touchPeak(day, count) {
    const n = clampInt(count, 0, 10_000);
    if (!day || n == null) return;
    try {
      this.stmt.upsertPeak.run(String(day), n);
    } catch (err) {
      this._drop('peak', err);
    }
  }

  cleanup(days = RETENTION_DAYS) {
    const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();
    try {
      this.db.prepare('DELETE FROM events WHERE created_at < ?').run(cutoff);
      this.db.prepare('DELETE FROM sessions WHERE started_at < ?').run(cutoff);
      this.db.prepare('DELETE FROM daily_metrics WHERE day < ?').run(cutoff.slice(0, 10));
    } catch (err) {
      this._drop('cleanup', err);
    }
  }

  /**
   * Aggregates for the admin dashboard. `days` is 1 (today), 7 or 30.
   * Days are UTC calendar days; no IP, filename or message content exists here.
   */
  summary(days = 7) {
    const n = [1, 7, 30].includes(Number(days)) ? Number(days) : 7;
    const today = utcDay();
    const startDay = utcDay(new Date(Date.now() - (n - 1) * DAY_MS));
    const startIso = `${startDay}T00:00:00.000Z`;

    const sessionsTotal = this.db
      .prepare('SELECT COUNT(*) AS c FROM sessions WHERE started_at >= ?')
      .get(startIso).c;

    const peakRow = this.db
      .prepare('SELECT MAX(peak_peers) AS p FROM daily_metrics WHERE day >= ?')
      .get(startDay);

    const aggRows = this.db
      .prepare(
        `SELECT type, ok, COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b,
                COALESCE(SUM(duration_ms), 0) AS d
         FROM events WHERE created_at >= ?
         GROUP BY type, ok`
      )
      .all(startIso);

    const agg = new Map();
    for (const row of aggRows) {
      agg.set(`${row.type}:${row.ok}`, row);
    }
    const count = (type, ok = 1) => agg.get(`${type}:${ok}`)?.n ?? 0;
    const sumBytes = (type, ok = 1) => agg.get(`${type}:${ok}`)?.b ?? 0;
    const sumDuration = (type, ok = 1) => agg.get(`${type}:${ok}`)?.d ?? 0;

    const messages = count('message_sent');
    const completed = count('file_completed');
    const failed = count('file_failed', 0);
    const declined = count('file_declined', 0);
    const cancelled = count('file_cancelled', 0);
    const bytes = sumBytes('file_completed');
    const denom = completed + failed + declined + cancelled;

    const totals = {
      sessions: sessionsTotal,
      peakPeers: peakRow?.p ?? 0,
      p2pOk: count('peer_connect', 1),
      p2pFailed: count('peer_connect', 0),
      messages,
      files: completed,
      bytes,
      avgTransferMs: completed > 0 ? Math.round(sumDuration('file_completed') / completed) : null,
      failed,
      declined,
      cancelled,
      successRate: denom > 0 ? Math.round((completed / denom) * 1000) / 10 : null,
    };

    const eventDaily = this.db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, type, ok, COUNT(*) AS n,
                COALESCE(SUM(bytes), 0) AS b
         FROM events WHERE created_at >= ?
         GROUP BY day, type, ok`
      )
      .all(startIso);
    const sessionDaily = this.db
      .prepare(
        `SELECT substr(started_at, 1, 10) AS day, COUNT(*) AS n
         FROM sessions WHERE started_at >= ? GROUP BY day`
      )
      .all(startIso);
    const peakDaily = this.db
      .prepare('SELECT day, peak_peers FROM daily_metrics WHERE day >= ?')
      .all(startDay);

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
    for (const s of sessionDaily) {
      const row = rows.get(s.day);
      if (row) row.sessions = s.n;
    }
    for (const p of peakDaily) {
      const row = rows.get(p.day);
      if (row) row.peakPeers = p.peak_peers;
    }
    for (const e of eventDaily) {
      const row = rows.get(e.day);
      if (!row) continue;
      if (e.type === 'message_sent') row.messages += e.n;
      if (e.type === 'file_completed') {
        row.files += e.n;
        row.bytes += e.b;
      }
      if (e.type === 'file_failed') row.failed += e.n;
    }

    return {
      rangeDays: n,
      startDate: startDay,
      endDate: today,
      generatedAt: new Date().toISOString(),
      totals,
      daily: [...rows.values()],
    };
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  _drop(where, err) {
    this.droppedEvents += 1;
    const now = Date.now();
    // Log at most once a minute so a locked DB cannot spam the console.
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
  startSession() {}
  endSession() {}
  recordEvent() {
    return false;
  }
  touchPeak() {}
  cleanup() {}
  summary(days = 7) {
    return {
      rangeDays: days,
      startDate: utcDay(),
      endDate: utcDay(),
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
      daily: [],
    };
  }
  close() {}
}
