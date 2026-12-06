import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Stats, NoopStats } from './stats.js';
import {
  AdminAuth,
  COOKIE_NAME,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
} from './auth.js';
import { attachSignaling } from './signaling.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const MAX_BODY_BYTES = 8 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ws: wss:; " +
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const NO_STORE = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  Pragma: 'no-cache',
  Expires: '0',
};

function clientIp(req) {
  const raw = req.socket?.remoteAddress || 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function baseHeaders(extra = {}) {
  return { ...SECURITY_HEADERS, ...extra };
}

function send(res, req, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, {
    ...baseHeaders(),
    'Content-Length': payload.length,
    ...headers,
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(payload);
  }
}

function sendJson(res, req, status, obj, headers = {}) {
  send(res, req, status, JSON.stringify(obj), {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
}

function sendHtmlFile(res, req, filename, status = 200, headers = {}) {
  const filePath = path.join(PUBLIC_DIR, filename);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      send(res, req, 500, 'Internal error', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    send(res, req, status, data, {
      'Content-Type': MIME['.html'],
      ...headers,
    });
  });
}

function redirect(res, req, location, status = 302) {
  send(res, req, status, '', { Location: location, 'Cache-Control': 'no-store' });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('Body too large');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not an object');
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON body');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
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

function safeStaticPath(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded === '/') return path.join(PUBLIC_DIR, 'index.html');
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..')) return null;
  const rel = decoded.replace(/^\/+/, '');
  if (!rel || rel.startsWith('.')) return null;
  const resolved = path.resolve(PUBLIC_DIR, rel);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) return null;
  return resolved;
}

function serveStatic(req, res, urlPath) {
  const filePath = safeStaticPath(urlPath);
  if (!filePath) {
    send(res, req, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      send(res, req, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext];
    if (!type) {
      send(res, req, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    res.writeHead(200, {
      ...baseHeaders(),
      'Content-Type': type,
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });
}

function createStatsSafe(dbPath) {
  try {
    return new Stats(dbPath);
  } catch (err) {
    console.warn(`[stats] disabled — ${err.message}`);
    return new NoopStats();
  }
}

export function createMusicAirServer(options = {}) {
  const dbPath = options.dbPath || process.env.DB_PATH || path.resolve(__dirname, '..', 'data', 'musicair.db');
  const adminPassword =
    options.adminPassword !== undefined ? options.adminPassword : process.env.ADMIN_PASSWORD || '';

  const stats = options.stats || createStatsSafe(dbPath);
  const auth = new AdminAuth(adminPassword);
  let listening = false;
  let closed = false;

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
        send(res, req, 405, 'Method not allowed', {
          'Content-Type': 'text/plain; charset=utf-8',
          Allow: 'GET, HEAD, POST',
        });
        return;
      }

      let url;
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        send(res, req, 400, 'Bad request', { 'Content-Type': 'text/plain; charset=utf-8' });
        return;
      }
      const pathname = url.pathname;

      if (pathname === '/healthz') {
        sendJson(res, req, 200, { ok: true }, { 'Cache-Control': 'no-store' });
        return;
      }

      if (pathname === '/admin' || pathname === '/admin/') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          send(res, req, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
          return;
        }
        const token = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
        if (auth.validate(token)) {
          sendHtmlFile(res, req, 'admin.html', 200, NO_STORE);
        } else {
          sendHtmlFile(res, req, 'login.html', 200, NO_STORE);
        }
        return;
      }

      if (pathname === '/admin.html' || pathname === '/login.html') {
        redirect(res, req, '/admin');
        return;
      }

      if (pathname === '/api/admin/login') {
        if (req.method !== 'POST') {
          sendJson(res, req, 405, { error: 'Method not allowed' }, { ...NO_STORE, Allow: 'POST' });
          return;
        }
        const ip = clientIp(req);
        let body;
        try {
          body = await readJson(req);
        } catch (err) {
          sendJson(res, req, err.status || 400, { error: err.message }, NO_STORE);
          return;
        }
        const result = auth.login(ip, typeof body.password === 'string' ? body.password : '');
        if (result.status === 200) {
          sendJson(
            res,
            req,
            200,
            { ok: true },
            { ...NO_STORE, 'Set-Cookie': sessionCookie(result.token, result.maxAge) }
          );
        } else {
          const headers = { ...NO_STORE };
          if (result.retryAfter) headers['Retry-After'] = String(result.retryAfter);
          sendJson(res, req, result.status, { error: result.error }, headers);
        }
        return;
      }

      if (pathname === '/api/admin/logout') {
        if (req.method !== 'POST') {
          sendJson(res, req, 405, { error: 'Method not allowed' }, { ...NO_STORE, Allow: 'POST' });
          return;
        }
        const token = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
        auth.logout(token);
        sendJson(res, req, 200, { ok: true }, { ...NO_STORE, 'Set-Cookie': clearSessionCookie() });
        return;
      }

      if (pathname === '/api/admin/session') {
        const token = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
        sendJson(res, req, 200, { authed: auth.validate(token) }, NO_STORE);
        return;
      }

      if (pathname === '/api/admin/stats') {
        const token = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
        if (!auth.validate(token)) {
          sendJson(res, req, 401, { error: 'Authentication required.' }, NO_STORE);
          return;
        }
        const days = rangeToDays(url.searchParams.get('range'));
        try {
          const summary = stats.summary(days);
          sendJson(res, req, 200, summary, NO_STORE);
        } catch (err) {
          sendJson(res, req, 503, { error: 'Stats are temporarily unavailable.' }, NO_STORE);
        }
        return;
      }

      if (pathname === '/api/admin/export.csv') {
        const token = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
        if (!auth.validate(token)) {
          sendJson(res, req, 401, { error: 'Authentication required.' }, NO_STORE);
          return;
        }
        const days = rangeToDays(url.searchParams.get('range'));
        try {
          const summary = stats.summary(days);
          send(res, req, 200, toCsv(summary), {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="musicair-stats-${summary.endDate}.csv"`,
            ...NO_STORE,
          });
        } catch {
          sendJson(res, req, 503, { error: 'Stats are temporarily unavailable.' }, NO_STORE);
        }
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, req, 404, { error: 'Not found' }, NO_STORE);
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(res, req, 405, 'Method not allowed', {
          'Content-Type': 'text/plain; charset=utf-8',
          Allow: 'GET, HEAD',
        });
        return;
      }

      serveStatic(req, res, pathname);
    } catch (err) {
      if (!res.headersSent) {
        send(res, req, 500, 'Internal error', { 'Content-Type': 'text/plain; charset=utf-8' });
      } else {
        res.destroy();
      }
    }
  });

  const signaling = attachSignaling(server, { stats });

  return {
    server,
    stats,
    auth,
    signaling,
    get listening() {
      return listening;
    },
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          listening = true;
          resolve(server.address());
        });
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      signaling.close();
      if (listening) {
        await new Promise((resolve) => server.close(resolve));
        listening = false;
      }
      stats.close();
      auth.destroy();
    },
  };
}
