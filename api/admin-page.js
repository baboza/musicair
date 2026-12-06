import { createApi } from '../server/api.js';

const api = createApi();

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

export default async function handler(req, res) {
  try {
    const result = await api.adminPage(req.headers.cookie || '');
    res.statusCode = result.status;
    for (const [key, value] of Object.entries({ ...SECURITY_HEADERS, ...result.headers })) {
      if (value != null) res.setHeader(key, value);
    }
    res.end(result.body);
  } catch {
    res.statusCode = 500;
    res.end('Internal error');
  }
}
