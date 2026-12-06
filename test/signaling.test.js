import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, connectAndHello, waitUntil } from './helpers.js';

test('REQ-02: two peers discover each other and a leave updates the list within 2s', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await connectAndHello(srv.wsUrl, 'peer-aaaa-1111', 'Alpha Fox');
  const b = await connectAndHello(srv.wsUrl, 'peer-bbbb-2222', 'Beta Otter');
  t.after(() => a.close());
  t.after(() => b.close());

  const list = await a.waitFor(
    (m) => m.type === 'peers' && m.peers.some((p) => p.id === 'peer-bbbb-2222'),
    2000
  );
  assert.equal(list.peers.length, 2);
  assert.ok(list.peers.some((p) => p.id === 'peer-aaaa-1111'));

  await b.close();
  const after = await a.waitFor(
    (m) => m.type === 'peers' && !m.peers.some((p) => p.id === 'peer-bbbb-2222'),
    2000
  );
  assert.deepEqual(after.peers.map((p) => p.id), ['peer-aaaa-1111']);
});

test('REQ-02: four peers all appear in the same room list', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const clients = [];
  for (let i = 0; i < 4; i += 1) {
    const client = await connectAndHello(srv.wsUrl, `peer-room-000${i}`, `Peer ${i}`);
    clients.push(client);
    t.after(() => client.close());
  }

  const list = await clients[0].waitFor(
    (m) => m.type === 'peers' && m.peers.length === 4,
    2000
  );
  assert.equal(list.peers.length, 4);
});

test('signaling relays offer, answer and ICE only to the target peer', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await connectAndHello(srv.wsUrl, 'peer-aaaa-3333', 'Alpha Fox');
  const b = await connectAndHello(srv.wsUrl, 'peer-bbbb-4444', 'Beta Otter');
  const c = await connectAndHello(srv.wsUrl, 'peer-cccc-5555', 'Gamma Lynx');
  t.after(() => a.close());
  t.after(() => b.close());
  t.after(() => c.close());

  a.send({
    type: 'rtc-offer',
    to: b.id,
    payload: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
  });
  const offer = await b.waitFor((m) => m.type === 'rtc-offer');
  assert.equal(offer.from, a.id);
  assert.match(offer.payload.sdp, /v=0/);

  b.send({ type: 'rtc-answer', to: a.id, payload: { type: 'answer', sdp: 'v=0 answer' } });
  const answer = await a.waitFor((m) => m.type === 'rtc-answer');
  assert.equal(answer.from, b.id);

  a.send({ type: 'rtc-ice', to: b.id, payload: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host' } });
  const ice = await b.waitFor((m) => m.type === 'rtc-ice');
  assert.equal(ice.from, a.id);

  const leaked = c.queue.some((m) => m.type.startsWith('rtc-'));
  assert.equal(leaked, false, 'third peer must not receive relayed signaling');
});

test('REQ-07/REQ-08: stat events are recorded without content', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await connectAndHello(srv.wsUrl, 'peer-stats-7777', 'Stat Fox');
  t.after(() => a.close());

  a.send({ type: 'stat', event: { type: 'message_sent', ok: true } });
  a.send({ type: 'stat', event: { type: 'file_completed', ok: true, bytes: 2048, durationMs: 120, direction: 'out' } });
  // Unknown event types and unknown fields must be ignored.
  a.send({ type: 'stat', event: { type: 'message_text', text: 'secret words' } });
  a.send({ type: 'stat', event: { type: 'file_completed', filename: 'private.pdf', bytes: 10 } });

  const recorded = await waitUntil(() => {
    const totals = srv.app.stats.summary(1).totals;
    return totals.messages === 1 && totals.files === 2;
  });
  assert.ok(recorded, 'expected two completed files and one message');

  const rows = srv.app.stats.db.prepare('SELECT type, reason, bytes FROM events ORDER BY id').all();
  assert.equal(rows.length, 3);
  assert.equal(rows.some((r) => r.type === 'message_text'), false);

  const totals = srv.app.stats.summary(1).totals;
  assert.equal(totals.bytes, 2058);
  assert.equal(totals.p2pOk, 0);
});

test('peer_connect success and failure are counted', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await connectAndHello(srv.wsUrl, 'peer-conn-8888', 'Conn Fox');
  t.after(() => a.close());

  a.send({ type: 'stat', event: { type: 'peer_connect', ok: true } });
  a.send({ type: 'stat', event: { type: 'peer_connect', ok: false, reason: 'ice-failed' } });

  const ok = await waitUntil(() => {
    const totals = srv.app.stats.summary(1).totals;
    return totals.p2pOk === 1 && totals.p2pFailed === 1;
  });
  assert.ok(ok);
});
