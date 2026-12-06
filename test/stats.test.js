import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Stats, utcDay } from '../server/stats.js';

function tempDbPath() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'musicair-stats-'));
  return { dir, dbPath: path.join(dir, 'stats.db') };
}

test('REQ-07: summary aggregates sessions, messages, files, failures and peaks', (t) => {
  const { dir, dbPath } = tempDbPath();
  const stats = new Stats(dbPath);
  t.after(() => {
    stats.close();
    rmSync(dir, { recursive: true, force: true });
  });

  stats.startSession('session-1', 'Silver Fox', 'Chrome');
  stats.startSession('session-2', 'Ruby Koi', 'Firefox');
  stats.touchPeak(utcDay(), 2);

  assert.equal(stats.recordEvent('session-1', { type: 'peer_connect', ok: true }), true);
  assert.equal(stats.recordEvent('session-1', { type: 'peer_connect', ok: false, reason: 'ice-failed' }), true);
  assert.equal(stats.recordEvent('session-1', { type: 'message_sent' }), true);
  assert.equal(
    stats.recordEvent('session-1', {
      type: 'file_completed',
      ok: true,
      bytes: 1024,
      durationMs: 500,
      direction: 'out',
    }),
    true
  );
  assert.equal(
    stats.recordEvent('session-2', {
      type: 'file_completed',
      ok: true,
      bytes: 2048,
      durationMs: 1500,
      direction: 'out',
    }),
    true
  );
  assert.equal(
    stats.recordEvent('session-2', { type: 'file_failed', ok: false, bytes: 100, reason: 'checksum', direction: 'out' }),
    true
  );
  assert.equal(stats.recordEvent('session-2', { type: 'file_declined', ok: false, direction: 'in' }), true);

  const summary = stats.summary(7);
  assert.equal(summary.totals.sessions, 2);
  assert.equal(summary.totals.peakPeers, 2);
  assert.equal(summary.totals.p2pOk, 1);
  assert.equal(summary.totals.p2pFailed, 1);
  assert.equal(summary.totals.messages, 1);
  assert.equal(summary.totals.files, 2);
  assert.equal(summary.totals.bytes, 3072);
  assert.equal(summary.totals.avgTransferMs, 1000);
  assert.equal(summary.totals.failed, 1);
  assert.equal(summary.totals.declined, 1);
  // 2 completed / (2 completed + 1 failed + 1 declined) = 50%
  assert.equal(summary.totals.successRate, 50);
  assert.equal(summary.daily.length, 7);
  const today = summary.daily.at(-1);
  assert.equal(today.date, utcDay());
  assert.equal(today.sessions, 2);
  assert.equal(today.messages, 1);
  assert.equal(today.files, 2);
  assert.equal(today.bytes, 3072);
  assert.equal(today.failed, 1);
});

test('REQ-08: schema stores metadata only and rejects unknown event types', (t) => {
  const { dir, dbPath } = tempDbPath();
  const stats = new Stats(dbPath);
  t.after(() => {
    stats.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const eventColumns = stats.db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
  const sessionColumns = stats.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  for (const forbidden of ['filename', 'file_name', 'ip', 'ip_address', 'message', 'text', 'content']) {
    assert.equal(eventColumns.includes(forbidden), false, `events must not have ${forbidden}`);
    assert.equal(sessionColumns.includes(forbidden), false, `sessions must not have ${forbidden}`);
  }

  assert.equal(stats.recordEvent('s', { type: 'message_sent', text: 'do not store me' }), true);
  assert.equal(stats.recordEvent('s', { type: 'file_completed', filename: 'secret.pdf', bytes: 3 }), true);
  assert.equal(stats.recordEvent('s', { type: 'unknown_event' }), false);

  const rows = stats.db.prepare('SELECT * FROM events ORDER BY id').all();
  assert.equal(rows.length, 2);
  assert.equal('text' in rows[0], false);
  assert.equal('filename' in rows[1], false);
  assert.equal(rows[1].bytes, 3);

  stats.recordEvent('s', { type: 'file_failed', reason: 'Bad<Thing> "here"', ok: false });
  const reason = stats.db.prepare("SELECT reason FROM events WHERE type = 'file_failed'").get().reason;
  assert.equal(reason, 'bad-thing---here-');
});

test('REQ-08: retention deletes data older than 90 days', (t) => {
  const { dir, dbPath } = tempDbPath();
  const stats = new Stats(dbPath);
  t.after(() => {
    stats.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const old = new Date(Date.now() - 120 * 86_400_000).toISOString();
  stats.db
    .prepare('INSERT INTO events (session_id, type, ok, bytes, created_at) VALUES (?, ?, 1, 0, ?)')
    .run('old', 'message_sent', old);
  stats.db
    .prepare('INSERT INTO sessions (id, device_name, browser, started_at) VALUES (?, ?, ?, ?)')
    .run('old', 'Old Fox', 'Chrome', old);
  stats.db.prepare('INSERT INTO daily_metrics (day, peak_peers) VALUES (?, ?)').run(old.slice(0, 10), 3);

  assert.equal(stats.db.prepare('SELECT COUNT(*) AS c FROM events').get().c, 1);
  stats.cleanup(90);
  assert.equal(stats.db.prepare('SELECT COUNT(*) AS c FROM events').get().c, 0);
  assert.equal(stats.db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 0);
  assert.equal(stats.db.prepare('SELECT COUNT(*) AS c FROM daily_metrics').get().c, 0);
});

test('EC-08: a locked SQLite database drops stats but does not throw', (t) => {
  const { dir, dbPath } = tempDbPath();
  const stats = new Stats(dbPath);
  t.after(() => {
    stats.close();
    rmSync(dir, { recursive: true, force: true });
  });

  stats.startSession('s1', 'Lock Fox', 'Chrome');
  const blocker = new Database(dbPath);
  blocker.pragma('busy_timeout = 0');
  blocker.exec('BEGIN EXCLUSIVE');

  try {
    const result = stats.recordEvent('s1', { type: 'message_sent' });
    assert.equal(result, false, 'write should fail softly while the DB is locked');
    assert.ok(stats.droppedEvents >= 1);
  } finally {
    blocker.exec('ROLLBACK');
    blocker.close();
  }

  assert.equal(stats.recordEvent('s1', { type: 'message_sent' }), true);
  assert.equal(stats.summary(1).totals.messages, 1);
});

test('sessions end cleanly and stats survive a restart', async (t) => {
  const { dir, dbPath } = tempDbPath();
  const stats = new Stats(dbPath);
  stats.startSession('s1', 'Silver Fox', 'Chrome');
  stats.endSession('s1');
  stats.recordEvent('s1', { type: 'message_sent' });
  stats.close();

  const reopened = new Stats(dbPath);
  t.after(() => {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(reopened.summary(1).totals.messages, 1);
  const session = reopened.db.prepare('SELECT ended_at FROM sessions WHERE id = ?').get('s1');
  assert.ok(session.ended_at);
});
