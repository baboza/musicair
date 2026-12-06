import crypto from 'node:crypto';

export const COOKIE_NAME = 'ma_admin';
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_MS = 10 * 60 * 1000;
export const BLOCK_MS = 10 * 60 * 1000;

export class AdminAuth {
  constructor(password, options = {}) {
    this.password = typeof password === 'string' ? password : '';
    this.sessions = new Map(); // token -> expiresAt
    this.attempts = new Map(); // ip -> { failures: number[], blockedUntil: number }
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    this.sweepTimer.unref?.();
  }

  get configured() {
    return this.password.length > 0;
  }

  status(ip) {
    const now = Date.now();
    const rec = this.attempts.get(ip);
    if (!rec) return { blocked: false, retryAfter: 0 };
    if (rec.blockedUntil && rec.blockedUntil > now) {
      return { blocked: true, retryAfter: Math.ceil((rec.blockedUntil - now) / 1000) };
    }
    if (rec.blockedUntil && rec.blockedUntil <= now) {
      this.attempts.delete(ip);
      return { blocked: false, retryAfter: 0 };
    }
    rec.failures = rec.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
    if (rec.failures.length === 0) {
      this.attempts.delete(ip);
      return { blocked: false, retryAfter: 0 };
    }
    return { blocked: false, retryAfter: 0 };
  }

  recordFailure(ip) {
    const now = Date.now();
    let rec = this.attempts.get(ip);
    if (!rec) {
      rec = { failures: [], blockedUntil: 0 };
      this.attempts.set(ip, rec);
    }
    rec.failures = rec.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
    rec.failures.push(now);
    if (rec.failures.length >= MAX_FAILURES) {
      rec.blockedUntil = now + BLOCK_MS;
      rec.failures = [];
      return true;
    }
    return false;
  }

  checkPassword(password) {
    if (!this.configured) return false;
    const a = crypto.createHash('sha256').update(String(password)).digest();
    const b = crypto.createHash('sha256').update(this.password).digest();
    return crypto.timingSafeEqual(a, b);
  }

  login(ip, password) {
    if (!this.configured) {
      return {
        status: 503,
        error: 'ADMIN_PASSWORD is not configured on the server.',
      };
    }
    const st = this.status(ip);
    if (st.blocked) {
      return {
        status: 429,
        retryAfter: st.retryAfter,
        error: 'Too many failed attempts. Try again later.',
      };
    }
    if (!this.checkPassword(password)) {
      const blocked = this.recordFailure(ip);
      if (blocked) {
        return {
          status: 429,
          retryAfter: Math.ceil(BLOCK_MS / 1000),
          error: 'Too many failed attempts. Try again later.',
        };
      }
      return { status: 401, error: 'Invalid password.' };
    }

    this.attempts.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions.set(token, Date.now() + SESSION_TTL_MS);
    return { status: 200, token, maxAge: Math.floor(SESSION_TTL_MS / 1000) };
  }

  validate(token) {
    if (!token) return false;
    const expires = this.sessions.get(token);
    if (!expires) return false;
    if (expires <= Date.now()) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  logout(token) {
    if (token) this.sessions.delete(token);
  }

  sweep() {
    const now = Date.now();
    for (const [token, expires] of this.sessions) {
      if (expires <= now) this.sessions.delete(token);
    }
    for (const [ip, rec] of this.attempts) {
      if (rec.blockedUntil) {
        if (rec.blockedUntil <= now) this.attempts.delete(ip);
        continue;
      }
      rec.failures = rec.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
      if (rec.failures.length === 0) this.attempts.delete(ip);
    }
  }

  destroy() {
    clearInterval(this.sweepTimer);
    this.sessions.clear();
    this.attempts.clear();
  }
}

export function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export function sessionCookie(token, maxAgeSeconds) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

export function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}
