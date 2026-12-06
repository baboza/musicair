import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { EVENT_TYPES, utcDay } from './stats.js';

const HELLO_TIMEOUT_MS = 5000;
const MAX_PEERS = 64;
const MAX_RELAY_BYTES = 120 * 1024;

function normalizePeerId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeName(value, fallbackId) {
  if (typeof value !== 'string') return `Guest ${fallbackId.slice(0, 4)}`;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  return clean || `Guest ${fallbackId.slice(0, 4)}`;
}

function browserFamily(ua) {
  if (!ua) return 'Other';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Other';
}

/**
 * Signaling only: peers exchange SDP and ICE through this WebSocket. Message
 * text and file bytes never pass through it.
 */
export function attachSignaling(server, { stats }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 128 * 1024,
    perMessageDeflate: false,
  });
  const peers = new Map(); // peerId -> peer record

  const heartbeat = setInterval(() => {
    for (const peer of peers.values()) {
      if (!peer.alive) {
        peer.ws.terminate();
        continue;
      }
      peer.alive = false;
      try {
        peer.ws.ping();
      } catch {
        /* socket already gone */
      }
    }
  }, 30_000);
  heartbeat.unref?.();

  function peerList() {
    return [...peers.values()].map((p) => ({ id: p.id, name: p.name }));
  }

  function broadcastPeers() {
    const message = JSON.stringify({ type: 'peers', peers: peerList() });
    for (const peer of peers.values()) {
      if (peer.ws.readyState === WebSocket.OPEN) {
        peer.ws.send(message);
      }
    }
  }

  function relay(peer, msg) {
    const to = typeof msg.to === 'string' ? msg.to : '';
    const target = peers.get(to);
    if (!target || target.id === peer.id) return;
    if (msg.payload == null) return;
    let serialized;
    try {
      serialized = JSON.stringify({ type: msg.type, from: peer.id, payload: msg.payload });
    } catch {
      return;
    }
    if (Buffer.byteLength(serialized) > MAX_RELAY_BYTES) return;
    if (target.ws.readyState === WebSocket.OPEN) {
      target.ws.send(serialized);
    }
  }

  function recordStat(peer, msg) {
    const event = msg.event;
    if (!event || typeof event !== 'object') return;
    if (typeof event.type !== 'string' || !EVENT_TYPES.has(event.type)) return;
    // Whitelisted fields only. Message text and filenames are never accepted.
    stats.recordEvent(peer.sessionId, {
      type: event.type,
      ok: event.ok !== false,
      bytes: event.bytes,
      durationMs: event.durationMs,
      direction: event.direction,
      reason: event.reason,
    });
  }

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    let peer = null;

    const helloTimer = setTimeout(() => {
      if (!peer) {
        try {
          ws.close(4000, 'hello timeout');
        } catch {
          /* ignore */
        }
      }
    }, HELLO_TIMEOUT_MS);
    helloTimer.unref?.();

    ws.on('pong', () => {
      ws.isAlive = true;
      if (peer) peer.alive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

      if (!peer) {
        if (msg.type !== 'hello') {
          try {
            ws.close(4002, 'hello required');
          } catch {
            /* ignore */
          }
          return;
        }

        const id = normalizePeerId(msg.peerId) || crypto.randomUUID();
        const name = sanitizeName(msg.deviceName, id);
        const browser = browserFamily(req.headers['user-agent'] || '');
        const existing = peers.get(id);
        if (existing) {
          peers.delete(id);
          stats.endSession(existing.sessionId);
          try {
            existing.ws.close(4003, 'replaced');
          } catch {
            /* ignore */
          }
        }

        const sessionId = crypto.randomUUID();
        peer = { id, name, browser, ws, sessionId, alive: true };
        peers.set(id, peer);
        clearTimeout(helloTimer);

        stats.startSession(sessionId, name, browser);
        stats.touchPeak(utcDay(), peers.size);

        ws.send(JSON.stringify({ type: 'welcome', id, peers: peerList() }));
        broadcastPeers();
        return;
      }

      if (msg.type === 'rtc-offer' || msg.type === 'rtc-answer' || msg.type === 'rtc-ice') {
        relay(peer, msg);
        return;
      }
      if (msg.type === 'stat') {
        recordStat(peer, msg);
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (peer && peers.get(peer.id)?.ws === ws) {
        peers.delete(peer.id);
        stats.endSession(peer.sessionId);
        broadcastPeers();
      }
    });

    ws.on('error', () => {
      /* close event handles cleanup */
    });
  });

  function close() {
    clearInterval(heartbeat);
    for (const peer of peers.values()) {
      try {
        peer.ws.terminate();
      } catch {
        /* ignore */
      }
      stats.endSession(peer.sessionId);
    }
    peers.clear();
    wss.close();
  }

  return { wss, close, peerCount: () => peers.size };
}
