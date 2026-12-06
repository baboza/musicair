import { createApi, MAX_BODY_BYTES } from './api.js';

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

let singleton = null;

export function getApi() {
  if (!singleton) singleton = createApi();
  return singleton;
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

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('Body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res, status, headers, body, head = false) {
  res.statusCode = status;
  for (const [key, value] of Object.entries({ ...SECURITY_HEADERS, ...headers })) {
    if (value != null) res.setHeader(key, value);
  }
  if (head || body == null) res.end();
  else res.end(body);
}

export async function vercelHandler(req, res) {
  try {
    const url = new URL(req.url || '/', `https://${req.headers.host || 'localhost'}`);
    const headers = normalizeHeaders(req.headers);
    const method = String(req.method || 'GET').toUpperCase();

    let body = req.body;
    if (body === undefined && method === 'POST') {
      const length = Number(headers['content-length'] || 0);
      if (length > MAX_BODY_BYTES) {
        send(res, 413, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ error: 'Body too large' }));
        return;
      }
      const raw = await readRawBody(req);
      body = raw.trim() ? raw : {};
    }
    if (Buffer.isBuffer(body)) body = body.toString('utf8');
    if (typeof body === 'string') {
      if (!body.trim()) {
        body = {};
      } else {
        try {
          body = JSON.parse(body);
        } catch {
          send(res, 400, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ error: 'Invalid JSON body' }));
          return;
        }
      }
    }
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) {
        send(res, 413, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ error: 'Body too large' }));
        return;
      }
    }

    const forwarded = String(headers['x-forwarded-for'] || '');
    const ip = forwarded.split(',')[0].trim() || headers['x-real-ip'] || 'unknown';
    const result = await getApi().handle({
      method,
      pathname: url.pathname,
      query: url.searchParams,
      headers,
      body,
      ip,
      secure: headers['x-forwarded-proto'] === 'https',
    });
    send(res, result.status, result.headers, result.body, method === 'HEAD');
  } catch (err) {
    if (err?.status === 413) {
      send(res, 413, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ error: 'Body too large' }));
      return;
    }
    console.error('[vercel]', err?.message || err);
    send(res, 500, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ error: 'Internal error' }));
  }
}
