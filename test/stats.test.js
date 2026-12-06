import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, STATS_TTL_SECONDS, STATS_KEY } from '../server/store.js';
import { Stats, utcDay } from '../server/stats.js';

test('REQ-07: summary aggregates sessions, messages, files, failures and peaks', async () => {
  const store = new MemoryStore();
  const stats = new Stats(store);

  await stats.startSession('session-1', 'Silver Fox', 'Chrome');
  await stats.startSession('session-2', 'Ruby Koi', 'Firefox');
  await stats.touchPeak(utcDay(), 2);

  assert.equal(await stats.recordEvent('session-1', { type: 'peer_connect', ok: true }), true);
  assert.equal(await stats.recordEvent('session-1', { type: 'peer_connect', ok: false, reason: 'ice-failed' }), true);
  assert.equal(await stats.recordEvent('session-1', { type: 'message_sent' }), true);
  assert.equal(
    await stats.recordEvent('session-1', { type: 'file_completed', ok: true, bytes: 1024, durationMs: 500, direction: 'out' }),
    true
  );
  assert.equal(
    await stats.recordEvent('session-2', { type: 'file_completed', ok: true, bytes: 2048, durationMs: 1500, direction: 'out' }),
    true
  );
  assert.equal(await stats.recordEvent('session-2', { type: 'file_failed', ok: false, bytes: 100, reason: 'checksum', direction: 'out' }), true);
  assert.equal(await stats.recordEvent('session-2', { type: 'file_declined', ok: false, direction: 'in' }), true);

  const summary = await stats.summary(7);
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
  assert.equal(summary.totals.successRate, 50);
  assert.equal(summary.daily.length, 7);
  const today = summary.daily.at(-1);
  assert.equal(today.date, utcDay());
  assert.equal(today.sessions, 2);
  assert.equal(today.messages, 1);
  assert.equal(today.files, 2);
  assert.equal(today.bytes, 3072);
  assert.equal(today.failed, 1);
  assert.equal(today.peakPeers, 2);
});

test('REQ-08: stores metadata only, rejects unknown event types, ignores unknown fields', async () => {
  const store = new MemoryStore();
  const stats = new Stats(store);

  assert.equal(await stats.recordEvent('s', { type: 'message_sent', text: 'do not store me' }), true);
  assert.equal(await stats.recordEvent('s', { type: 'file_completed', filename: 'secret.pdf', bytes: 3 }), true);
  assert.equal(await stats.recordEvent('s', { type: 'unknown_event' }), false);

  const all = await store.hgetall(STATS_KEY);
  const dump = JSON.stringify(all);
  for (const forbidden of ['filename', 'file_name', 'ip', 'ip_address', 'text', 'content', 'do not store me', 'secret.pdf']) {
    assert.ok(!dump.includes(forbidden), `must not store ${forbidden}`);
  }
  assert.ok(!('filename' in all));
  assert.ok(!('text' in all));

  await stats.recordEvent('s', { type: 'file_failed', reason: 'Bad<Thing> "here"', ok: false });
  const after = JSON.stringify(await store.hgetall(STATS_KEY));
  assert.ok(!after.includes('Bad'), 'failure reasons are not stored');
  assert.ok(!after.includes('here'));

  // Completed file bytes are stored as a numeric total; no other fields.
  const summary = await stats.summary(1);
  assert.equal(summary.totals.bytes, 3);
  assert.equal(summary.totals.failed, 1);
});

test('REQ-08: retention removes days older than 90 and sets TTL on the hash', async () => {
  const store = new MemoryStore();
  const stats = new Stats(store);

  await stats.recordEvent('s', { type: 'message_sent' });
  const expires = store.expiry.get(STATS_KEY);
  assert.ok(expires > Date.now() + 89 * 86_400_000, 'hash expires after ~90 days');

  const old = '2020-01-01';
  await store.hset(STATS_KEY, {
    [`s:${old}`]: 1,
    [`c:${old}:message_sent:1`]: 1,
    [`p:${old}`]: 3,
    [`pruned:${old}`]: 1,
  });
  await stats.cleanup(90);

  const all = await store.hgetall(STATS_KEY);
  assert.ok(!Object.keys(all).some((field) => field.includes(old)));
  const summary = await stats.summary(30);
  assert.ok(!summary.daily.some((row) => row.date === old));
});

test('EC-08: a failing store drops stats but does not throw', async () => {
  const failing = {
    kind: 'memory',
    async hincrbyMany() { throw new Error('redis down'); },
    async hgetall() { return {}; },
    async hget() { return null; },
    async hset() { throw new Error('redis down'); },
    async hdel() { return 0; },
  };
  const stats = new Stats(failing);

  const result = await stats.recordEvent('s1', { type: 'message_sent' });
  assert.equal(result, false, 'write should fail softly');
  assert.ok(stats.droppedEvents >= 1);
  assert.equal(await stats.recordEvent('s1', { type: 'message_sent', text: 'x' }), false);
});

test('sessions counted at join and stats survive a restart on the same store', async () => {
  const store = new MemoryStore();
  const stats = new Stats(store);
  await stats.startSession('s1', 'Silver Fox', 'Chrome');
  await stats.endSession('s1');
  await stats.recordEvent('s1', { type: 'message_sent' });

  const reopened = new Stats(store);
  assert.equal((await reopened.summary(1)).totals.messages, 1);
  assert.equal((await reopened.summary(1)).totals.sessions, 1);
});
