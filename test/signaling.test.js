import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, joinPeer, pollPeer, waitUntil } from './helpers.js';

test('REQ-02: two peers discover each other and a leave updates the list', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await joinPeer(srv, 'peer-aaaa-1111', 'Alpha Fox');
  const b = await joinPeer(srv, 'peer-bbbb-2222', 'Beta Otter');

  const list = await srv.request(`/api/peers?self=${a.id}`);
  assert.equal(list.status, 200);
  assert.ok(list.json.peers.some((p) => p.id === b.id));
  assert.ok(!list.json.peers.some((p) => p.id === a.id), 'never include self');

  const left = await srv.request('/api/leave', { method: 'POST', body: { peerId: b.id } });
  assert.equal(left.status, 200);

  const removed = await waitUntil(async () => {
    const out = await srv.request(`/api/peers?self=${a.id}`);
    return !out.json.peers.some((p) => p.id === b.id);
  }, { timeout: 2000 });
  assert.ok(removed);
});

test('REQ-02: four peers all appear in the same room list', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const ids = [];
  for (let i = 0; i < 4; i += 1) {
    ids.push(`peer-room-000${i}`);
    await joinPeer(srv, `peer-room-000${i}`, `Peer ${i}`);
  }

  const list = await srv.request(`/api/peers?self=${ids[0]}`);
  assert.equal(list.json.peers.length, 3);
});

test('POST /api/poll combines heartbeat, presence and drained signals in one request', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await joinPeer(srv, 'peer-aaaa-poll', 'Alpha Fox');
  const b = await joinPeer(srv, 'peer-bbbb-poll', 'Beta Otter');

  await srv.request('/api/signal', {
    method: 'POST',
    body: {
      from: a.id,
      to: b.id,
      type: 'rtc-offer',
      payload: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
    },
  });

  const first = await pollPeer(srv, b.id, 'Beta Otter');
  assert.ok(first.peers.some((p) => p.id === a.id));
  assert.equal(first.signals.length, 1);
  assert.equal(first.signals[0].type, 'rtc-offer');
  assert.equal(first.signals[0].from, a.id);
  assert.match(first.signals[0].payload.sdp, /v=0/);

  const second = await pollPeer(srv, b.id, 'Beta Otter');
  assert.equal(second.signals.length, 0, 'signal queue is drained in the same command');

  const pending = await srv.request(`/api/peers?self=${b.id}`);
  assert.equal(pending.json.pendingSignal, false);
});

test('signaling relays offer, answer and ICE only to the target peer', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await joinPeer(srv, 'peer-aaaa-3333', 'Alpha Fox');
  const b = await joinPeer(srv, 'peer-bbbb-4444', 'Beta Otter');
  const c = await joinPeer(srv, 'peer-cccc-5555', 'Gamma Lynx');

  const sent = await srv.request('/api/signal', {
    method: 'POST',
    body: {
      from: a.id,
      to: b.id,
      type: 'rtc-offer',
      payload: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
    },
  });
  assert.equal(sent.status, 202);

  const offer = await srv.request(`/api/signal?peer=${b.id}`);
  assert.equal(offer.json.messages.length, 1);
  assert.equal(offer.json.messages[0].type, 'rtc-offer');
  assert.equal(offer.json.messages[0].from, a.id);
  assert.match(offer.json.messages[0].payload.sdp, /v=0/);

  const drained = await srv.request(`/api/signal?peer=${b.id}`);
  assert.equal(drained.json.messages.length, 0);

  await srv.request('/api/signal', {
    method: 'POST',
    body: { from: b.id, to: a.id, type: 'rtc-answer', payload: { type: 'answer', sdp: 'v=0 answer' } },
  });
  const answer = await srv.request(`/api/signal?peer=${a.id}`);
  assert.equal(answer.json.messages[0].type, 'rtc-answer');
  assert.equal(answer.json.messages[0].from, b.id);

  await srv.request('/api/signal', {
    method: 'POST',
    body: { from: a.id, to: b.id, type: 'rtc-ice', payload: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host' } },
  });
  const ice = await srv.request(`/api/signal?peer=${b.id}`);
  assert.equal(ice.json.messages[0].type, 'rtc-ice');

  const cPending = await srv.request(`/api/signal?peer=${c.id}`);
  assert.equal(cPending.json.messages.length, 0, 'third peer must not receive relayed signaling');
});

test('invalid signal types and oversized payloads are rejected', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await joinPeer(srv, 'peer-aaaa-9999', 'Alpha Fox');
  const b = await joinPeer(srv, 'peer-bbbb-9999', 'Beta Otter');

  const badType = await srv.request('/api/signal', {
    method: 'POST',
    body: { from: a.id, to: b.id, type: 'chat', payload: { text: 'hi' } },
  });
  assert.equal(badType.status, 400);

  const big = await srv.request('/api/signal', {
    method: 'POST',
    body: { from: a.id, to: b.id, type: 'rtc-ice', payload: { candidate: 'x'.repeat(130_000) } },
  });
  assert.equal(big.status, 413);
});

test('POST /api/heartbeat keeps a peer alive; unknown peers must rejoin', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await joinPeer(srv, 'peer-heartbeat-1', 'Heartbeat Fox');
  const ok = await srv.request('/api/heartbeat', { method: 'POST', body: { peerId: a.id } });
  assert.equal(ok.status, 200);

  const unknown = await srv.request('/api/heartbeat', {
    method: 'POST',
    body: { peerId: 'peer-unknown-9999' },
  });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.rejoin, true);
});

test('GET /api/config exposes ICE, polling and no-store; TURN is optional', async (t) => {
  const srv = await startTestServer({
    env: {
      TURN_URL: 'turn:turn.example.com:3478',
      TURN_USERNAME: 'test-user',
      TURN_CREDENTIAL: 'test-credential',
    },
  });
  t.after(() => srv.close());

  const res = await srv.request('/api/config');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /no-store/);
  const ice = res.json.iceServers;
  assert.ok(ice.some((s) => JSON.stringify(s.urls).includes('stun:stun.l.google.com:19302')));
  const turn = ice.find((s) => JSON.stringify(s.urls).includes('turn:turn.example.com:3478'));
  assert.ok(turn);
  assert.equal(turn.username, 'test-user');
  assert.equal(turn.credential, 'test-credential');
  assert.equal(res.json.polling.idleMs, 8000);
  assert.equal(res.json.polling.handshakeMs, 700);
  assert.equal(res.json.storage, 'memory');
});

test('REQ-07/REQ-08: stat events are recorded without content', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await joinPeer(srv, 'peer-stats-7777', 'Stat Fox');

  await srv.request('/api/stat', { method: 'POST', body: { peerId: a.id, event: { type: 'message_sent', ok: true } } });
  await srv.request('/api/stat', {
    method: 'POST',
    body: { peerId: a.id, event: { type: 'file_completed', ok: true, bytes: 2048, durationMs: 120, direction: 'out' } },
  });
  // Unknown event types and unknown fields must be ignored.
  const unknown = await srv.request('/api/stat', { method: 'POST', body: { peerId: a.id, event: { type: 'message_text', text: 'secret words' } } });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.recorded, false);
  await srv.request('/api/stat', { method: 'POST', body: { peerId: a.id, event: { type: 'file_completed', filename: 'private.pdf', bytes: 10 } } });

  const recorded = await waitUntil(async () => {
    const totals = (await srv.app.stats.summary(1)).totals;
    return totals.messages === 1 && totals.files === 2;
  });
  assert.ok(recorded, 'expected two completed files and one message');

  const totals = (await srv.app.stats.summary(1)).totals;
  assert.equal(totals.bytes, 2058);
  assert.equal(totals.p2pOk, 0);

  const statsDump = JSON.stringify(await srv.store.hgetall('ma:stats'));
  const peersDump = JSON.stringify(await srv.store.hgetall('ma:peers'));
  assert.ok(!statsDump.includes('secret words'));
  assert.ok(!statsDump.includes('private.pdf'));
  assert.ok(!statsDump.includes('message_text'));
  assert.ok(!peersDump.includes('127.0.0.1'), 'no IP address is stored');
});

test('peer_connect success and failure are counted', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const a = await joinPeer(srv, 'peer-conn-8888', 'Conn Fox');

  await srv.request('/api/stat', { method: 'POST', body: { peerId: a.id, event: { type: 'peer_connect', ok: true } } });
  await srv.request('/api/stat', { method: 'POST', body: { peerId: a.id, event: { type: 'peer_connect', ok: false, reason: 'ice-failed' } } });

  const ok = await waitUntil(async () => {
    const totals = (await srv.app.stats.summary(1)).totals;
    return totals.p2pOk === 1 && totals.p2pFailed === 1;
  });
  assert.ok(ok);
});
