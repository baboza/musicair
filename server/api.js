import crypto from 'node:crypto';
import {
  AdminAuth,
  COOKIE_NAME,
  clearSessionCookie,
  parseCookies,
  sessionCookie,
} from './auth.js';
import { Stats, utcDay } from './stats.js';
import {
  MAX_PEERS,
  PEERS_KEY,
  PEER_TTL_MS,
  SIGNAL_MAX_MESSAGES,
  SIGNAL_TTL_SECONDS,
  createStore,
  signalKey,
} from './store.js';

export const MAX_BODY_BYTES = 160 * 1024;
const MAX_SIGNAL_BYTES = 120 * 1024;
const MAX_MESSAGE_BYTES = 8 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const SIGNAL_TYPES = new Set(['rtc-offer', 'rtc-answer', 'rtc-ice']);

const NO_STORE = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  Pragma: 'no-cache',
  Expires: '0',
};

const DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

export function pollingConfig(env = process.env) {
  const idleMs = clampInt(env.POLL_IDLE_MS, 8000, 6000, 60_000);
  const handshakeMs = clampInt(env.POLL_HANDSHAKE_MS, 700, 400, 2000);
  const requestedTtl = clampInt(env.PEER_TTL_MS, PEER_TTL_MS, 15_000, 120_000);
  const peerTtlMs = Math.max(requestedTtl, Math.min(120_000, idleMs * 3));
  return { idleMs, handshakeMs, peerTtlMs };
}

export function iceServersFromEnv(env = process.env) {
  const servers = DEFAULT_ICE_SERVERS.map((server) => ({ ...server }));
  const raw = String(env.TURN_URL || '').trim();
  if (raw) {
    const urls = raw
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (urls.length) {
      const turn = { urls: urls.length === 1 ? urls[0] : urls };
      if (env.TURN_USERNAME) turn.username = String(env.TURN_USERNAME);
      if (env.TURN_CREDENTIAL) turn.credential = String(env.TURN_CREDENTIAL);
      servers.push(turn);
    }
  }
  return servers;
}

function json(status, obj, extra = {}) {
  return {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...NO_STORE,
      ...extra,
    },
    body: JSON.stringify(obj),
  };
}

function methodNotAllowed(allow) {
  return json(405, { error: 'Method not allowed' }, { Allow: allow });
}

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

function normalizeHeaders(raw = {}) {
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    out[String(key).toLowerCase()] = Array.isArray(value)
      ? value.join(',')
      : String(value ?? '');
  }
  return out;
}

function parseBody(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'object' && !Buffer.isBuffer(raw)) {
    if (Array.isArray(raw)) throw new Error('not an object');
    return raw;
  }
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('not an object');
  }
  return parsed;
}

function queryValue(request, name) {
  const query = request.query;
  if (!query) return null;
  if (typeof query.get === 'function') return query.get(name);
  return Object.prototype.hasOwnProperty.call(query, name) ? query[name] : null;
}

function parsePeerRecord(raw) {
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (!rec || typeof rec.id !== 'string' || typeof rec.lastSeen !== 'number') return null;
    return {
      id: rec.id,
      name: typeof rec.name === 'string' ? rec.name.slice(0, 40) : 'Unknown device',
      lastSeen: rec.lastSeen,
    };
  } catch {
    return null;
  }
}

function peerList(records, selfId) {
  return records
    .filter((rec) => rec.id !== selfId)
    .map((rec) => ({ id: rec.id, name: rec.name }));
}

function parseSignal(raw) {
  try {
    const msg = JSON.parse(raw);
    if (!msg || !SIGNAL_TYPES.has(msg.type) || typeof msg.from !== 'string') return null;
    if (msg.payload == null) return null;
    return { type: msg.type, from: msg.from, payload: msg.payload, at: msg.at };
  } catch {
    return null;
  }
}

function rangeToDays(value) {
  const map = {
    today: 1,
    '1d': 1,
    day: 1,
    '7d': 7,
    week: 7,
    '30d': 30,
    month: 30,
  };
  return map[String(value || '').toLowerCase()] || 7;
}

function toCsv(summary) {
  const lines = ['date,sessions,messages,files,bytes,failed'];
  for (const row of summary.daily) {
    lines.push(
      [row.date, row.sessions, row.messages, row.files, row.bytes, row.failed].join(',')
    );
  }
  return `${lines.join('\n')}\n`;
}

export function createApi(options = {}) {
  const env = options.env || process.env;
  const store = options.store || createStore(env);
  const stats = options.stats || new Stats(store);
  const auth =
    options.auth ||
    new AdminAuth(
      options.adminPassword !== undefined
        ? options.adminPassword
        : env.ADMIN_PASSWORD || '',
      { store }
    );
  const iceServers = options.iceServers || iceServersFromEnv(env);
  const polling = pollingConfig(env);
  const degraded = Boolean(env.VERCEL) && store.kind !== 'redis';

  async function listFreshPeers(now) {
    const all = await store.hgetall(PEERS_KEY);
    const fresh = [];
    const stale = [];
    for (const [id, raw] of Object.entries(all)) {
      const rec = parsePeerRecord(raw);
      if (!rec || rec.id !== id || now - rec.lastSeen > polling.peerTtlMs) {
        stale.push(id);
      } else {
        fresh.push(rec);
      }
    }
    if (stale.length) {
      // Re-check before deleting so a peer that polled during this request is safe.
      const current = await store.hgetall(PEERS_KEY);
      const remove = stale.filter((id) => {
        const rec = parsePeerRecord(current[id]);
        return !rec || now - rec.lastSeen > polling.peerTtlMs;
      });
      if (remove.length) await store.hdel(PEERS_KEY, ...remove);
    }
    return fresh;
  }

  async function getFreshPeer(id, now) {
    const raw = await store.hget(PEERS_KEY, id);
    const rec = parsePeerRecord(raw);
    if (!rec || rec.id !== id || now - rec.lastSeen > polling.peerTtlMs) {
      if (raw) await store.hdel(PEERS_KEY, id);
      return null;
    }
    return rec;
  }

  function configPayload() {
    return {
      iceServers,
      polling,
      limits: {
        maxMessageBytes: MAX_MESSAGE_BYTES,
        maxFileBytes: MAX_FILE_BYTES,
        maxPeers: MAX_PEERS,
        signalMaxBytes: MAX_SIGNAL_BYTES,
      },
      storage: store.kind,
      degraded,
    };
  }

  async function handle(request) {
    const method = String(request.method || 'GET').toUpperCase();
    const readMethod = method === 'HEAD' ? 'GET' : method;
    let pathname = String(request.pathname || '/');
    // Admin sub-routes are served by flat functions (see api/) whose route
    // names are flat, e.g. /api/adminLogin. Accept both spellings.
    const ADMIN_ROUTE_ALIASES = {
      '/api/admin/login': '/api/adminLogin',
      '/api/admin/logout': '/api/adminLogout',
      '/api/admin/session': '/api/adminSession',
      '/api/admin/stats': '/api/adminStats',
      '/api/admin/export.csv': '/api/adminExport',
    };
    const route = ADMIN_ROUTE_ALIASES[pathname] || pathname;
    if (route !== pathname) pathname = route;
    const headers = normalizeHeaders(request.headers);
    const secure =
      request.secure === true ||
      headers['x-forwarded-proto'] === 'https' ||
      headers['x-forwarded-ssl'] === 'on';

    if (!['GET', 'HEAD', 'POST'].includes(method)) {
      return json(405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' });
    }

    if (pathname === '/healthz' || pathname === '/api/health') {
      return json(200, { ok: true, storage: store.kind, degraded });
    }

    if (pathname === '/api/config') {
      if (readMethod !== 'GET') return methodNotAllowed('GET');
      return json(200, configPayload());
    }

    if (degraded && pathname.startsWith('/api/')) {
      return json(503, {
        error:
          'Redis is not configured. Set KV_REST_API_URL and KV_REST_API_TOKEN on Vercel.',
      });
    }

    const contentLength = Number(headers['content-length'] || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return json(413, { error: 'Body too large' });
    }

    let body = {};
    if (readMethod === 'POST') {
      try {
        body = parseBody(request.body);
        if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) {
          return json(413, { error: 'Body too large' });
        }
      } catch {
        return json(400, { error: 'Invalid JSON body' });
      }
    }

    try {
      if (pathname === '/api/join') {
        if (readMethod !== 'POST') return methodNotAllowed('POST');
        const now = Date.now();
        const requested = normalizePeerId(body.peerId);
        const id = requested || crypto.randomUUID();
        const name = sanitizeName(body.name, id);
        const fresh = await listFreshPeers(now);
        const existing = fresh.find((rec) => rec.id === id);
        if (!existing && fresh.length >= MAX_PEERS) {
          return json(503, { error: 'Room is full. Try again in a minute.' });
        }
        const record = { id, name, lastSeen: now };
        await store.hset(PEERS_KEY, { [id]: JSON.stringify(record) });
        if (!existing) {
          await stats.startSession(id, name, '');
        }
        await stats.touchPeak(utcDay(), fresh.length + (existing ? 0 : 1));
        const peers = peerList(
          existing ? fresh : [...fresh, record],
          id
        );
        const pendingSignal = (await store.llen(signalKey(id))) > 0;
        return json(200, {
          id,
          peers,
          pendingSignal,
          storage: store.kind,
          degraded,
        });
      }

      if (pathname === '/api/poll') {
        if (readMethod !== 'POST') return methodNotAllowed('POST');
        const id = normalizePeerId(body.peerId);
        if (!id) return json(400, { error: 'Invalid peerId' });
        const now = Date.now();
        const name = sanitizeName(body.name, id);
        const record = JSON.stringify({ id, name, lastSeen: now });
        const result = await store.pollPeer({
          peersKey: PEERS_KEY,
          signalKey: signalKey(id),
          peerId: id,
          record,
          max: SIGNAL_MAX_MESSAGES,
        });
        if (!result.exists) {
          return json(404, { error: 'Unknown peer', rejoin: true });
        }
        const peers = [];
        for (const raw of Object.values(result.peers)) {
          const rec = parsePeerRecord(raw);
          if (rec && rec.id !== id && now - rec.lastSeen <= polling.peerTtlMs) {
            peers.push({ id: rec.id, name: rec.name });
          }
        }
        const signals = result.signals.map(parseSignal).filter(Boolean);
        return json(200, {
          peers,
          signals,
          now,
          storage: store.kind,
        });
      }

      if (pathname === '/api/heartbeat') {
        if (readMethod !== 'POST') return methodNotAllowed('POST');
        const id = normalizePeerId(body.peerId);
        if (!id) return json(400, { error: 'Invalid peerId' });
        const now = Date.now();
        const rec = await getFreshPeer(id, now);
        if (!rec) return json(404, { error: 'Unknown peer', rejoin: true });
        await store.hset(PEERS_KEY, {
          [id]: JSON.stringify({ ...rec, lastSeen: now }),
        });
        return json(200, { ok: true });
      }

      if (pathname === '/api/leave') {
        if (readMethod !== 'POST') return methodNotAllowed('POST');
        const id = normalizePeerId(body.peerId);
        if (!id) return json(400, { error: 'Invalid peerId' });
        await store.hdel(PEERS_KEY, id);
        return json(200, { ok: true });
      }

      if (pathname === '/api/peers') {
        if (readMethod !== 'GET') return methodNotAllowed('GET');
        const self = normalizePeerId(queryValue(request, 'self'));
        if (!self) return json(400, { error: 'Invalid self' });
        const now = Date.now();
        const fresh = await listFreshPeers(now);
        const pendingSignal = (await store.llen(signalKey(self))) > 0;
        return json(200, {
          peers: peerList(fresh, self),
          pendingSignal,
          now,
        });
      }

      if (pathname === '/api/signal') {
        if (readMethod === 'GET') {
          const peer = normalizePeerId(queryValue(request, 'peer'));
          if (!peer) return json(400, { error: 'Invalid peer' });
          const raw = await store.takeList(signalKey(peer));
          const messages = raw.map(parseSignal).filter(Boolean);
          return json(200, { messages });
        }
        if (readMethod !== 'POST') return methodNotAllowed('GET, POST');
        const from = normalizePeerId(body.from);
        const to = normalizePeerId(body.to);
        if (!from || !to || from === to) {
          return json(400, { error: 'Invalid from/to' });
        }
        if (!SIGNAL_TYPES.has(body.type)) {
          return json(400, { error: 'Invalid signal type' });
        }
        if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
          return json(400, { error: 'Invalid payload' });
        }
        let serialized;
        try {
          serialized = JSON.stringify({
            type: body.type,
            from,
            payload: body.payload,
            at: Date.now(),
          });
        } catch {
          return json(400, { error: 'Invalid payload' });
        }
        if (Buffer.byteLength(serialized) > MAX_SIGNAL_BYTES) {
          return json(413, { error: 'Signal too large' });
        }
        const result = await store.pushSignal({
          peersKey: PEERS_KEY,
          signalKey: signalKey(to),
          from,
          to,
          payload: serialized,
          max: SIGNAL_MAX_MESSAGES,
          ttlSeconds: SIGNAL_TTL_SECONDS,
        });
        if (result === -1) return json(404, { error: 'Unknown sender', rejoin: true });
        if (result === -2) return json(404, { error: 'Peer is offline' });
        return json(202, { ok: true });
      }

      if (pathname === '/api/stat') {
        if (readMethod !== 'POST') return methodNotAllowed('POST');
        const id = normalizePeerId(body.peerId);
        if (!id) return json(400, { error: 'Invalid peerId' });
        if (!body.event || typeof body.event !== 'object' || Array.isArray(body.event)) {
          return json(400, { error: 'Invalid event' });
        }
        const now = Date.now();
        const rec = await getFreshPeer(id, now);
        if (!rec) return json(404, { error: 'Unknown peer', rejoin: true });
        const recorded = await stats.recordEvent(id, body.event);
        return json(200, { ok: true, recorded });
      }

      if (pathname === '/api/adminLogin') {
        if (readMethod !== 'POST') return methodNotAllowed('POST');
        const ip = request.ip || 'unknown';
        const result = await auth.login(
          ip,
          typeof body.password === 'string' ? body.password : ''
        );
        if (result.status === 200) {
          return json(
            200,
            { ok: true },
            {
              'Set-Cookie': sessionCookie(result.token, result.maxAge, { secure }),
            }
          );
        }
        const extra = {};
        if (result.retryAfter) extra['Retry-After'] = String(result.retryAfter);
        return json(result.status, { error: result.error }, extra);
      }

      if (pathname === '/api/adminLogout') {
        if (readMethod !== 'POST') return methodNotAllowed('POST');
        const token = parseCookies(headers.cookie || '')[COOKIE_NAME];
        await auth.logout(token);
        return json(
          200,
          { ok: true },
          { 'Set-Cookie': clearSessionCookie({ secure }) }
        );
      }

      if (pathname === '/api/adminSession') {
        if (readMethod !== 'GET') return methodNotAllowed('GET');
        const token = parseCookies(headers.cookie || '')[COOKIE_NAME];
        const authed = await auth.validate(token);
        return json(200, { authed });
      }

      if (pathname === '/api/adminStats') {
        if (readMethod !== 'GET') return methodNotAllowed('GET');
        const token = parseCookies(headers.cookie || '')[COOKIE_NAME];
        if (!(await auth.validate(token))) {
          return json(401, { error: 'Authentication required.' });
        }
        const days = rangeToDays(queryValue(request, 'range'));
        try {
          const summary = await stats.summary(days);
          return json(200, summary);
        } catch {
          return json(503, { error: 'Stats are temporarily unavailable.' });
        }
      }

      if (pathname === '/api/adminExport') {
        if (readMethod !== 'GET') return methodNotAllowed('GET');
        const token = parseCookies(headers.cookie || '')[COOKIE_NAME];
        if (!(await auth.validate(token))) {
          return json(401, { error: 'Authentication required.' });
        }
        const days = rangeToDays(queryValue(request, 'range'));
        try {
          const summary = await stats.summary(days);
          return {
            status: 200,
            headers: {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="musicair-stats-${summary.endDate}.csv"`,
              ...NO_STORE,
            },
            body: toCsv(summary),
          };
        } catch {
          return json(503, { error: 'Stats are temporarily unavailable.' });
        }
      }

      return json(404, { error: 'Not found' });
    } catch (err) {
      console.error('[api]', err?.message || err);
      return json(503, { error: 'Service temporarily unavailable.' });
    }
  }

  async function adminPage(cookieHeader = '') {
    const token = parseCookies(cookieHeader)[COOKIE_NAME];
    let authed = false;
    try {
      authed = await auth.validate(token);
    } catch {
      authed = false;
    }
    return {
      status: 302,
      headers: {
        Location: authed ? '/admin.html' : '/login.html',
        'Cache-Control': 'no-store',
      },
      body: '',
    };
  }

  async function close() {
    await stats.close();
    await store.close();
  }

  return {
    handle,
    adminPage,
    config: configPayload,
    polling,
    iceServers,
    store,
    stats,
    auth,
    degraded,
    close,
  };
}
