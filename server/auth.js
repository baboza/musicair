import crypto from 'node:crypto';
import { failureKey, hashIp, sessionKey } from './store.js';

export const COOKIE_NAME = 'ma_admin';
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000);
export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_MS = 10 * 60 * 1000;
export const FAILURE_WINDOW_SECONDS = Math.floor(FAILURE_WINDOW_MS / 1000);

/**
 * Password check, Redis-backed cookie sessions and a per-IP failure window.
 * The IP itself is never stored: only a short SHA-256 hash with a 10 minute TTL.
 * Failure counting uses atomic INCR when a store supports it (Memory/Redis).
 */
export class AdminAuth {
  constructor(password, { store } = {}) {
    if (!store) throw new Error('AdminAuth requires a store');
    this.password = typeof password === 'string' ? password : '';
    this.store = store;
  }

  get configured() {
    return this.password.length > 0;
  }

  _failureKey(ip) {
    return failureKey(hashIp(ip));
  }

  _blockKey(ip) {
    return `${this._failureKey(ip)}:block`;
  }

  async status(ip) {
    const blockedUntil = Number((await this.store.get(this._blockKey(ip))) || 0);
    if (blockedUntil > Date.now()) {
      return {
        blocked: true,
        retryAfter: Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000)),
      };
    }
    return { blocked: false, retryAfter: 0 };
  }

  async recordFailure(ip) {
    const key = this._failureKey(ip);
    const count = await this.store.incr(key, FAILURE_WINDOW_SECONDS);
    if (count >= MAX_FAILURES) {
      await this.store.set(
        this._blockKey(ip),
        String(Date.now() + FAILURE_WINDOW_MS),
        FAILURE_WINDOW_SECONDS
      );
      await this.store.del(key);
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

  async login(ip, password) {
    if (!this.configured) {
      return {
        status: 503,
        error: 'ADMIN_PASSWORD is not configured on the server.',
      };
    }
    const st = await this.status(ip);
    if (st.blocked) {
      return {
        status: 429,
        retryAfter: st.retryAfter,
        error: 'Too many failed attempts. Try again later.',
      };
    }
    if (!this.checkPassword(password)) {
      const blocked = await this.recordFailure(ip);
      if (blocked) {
        return {
          status: 429,
          retryAfter: FAILURE_WINDOW_SECONDS,
          error: 'Too many failed attempts. Try again later.',
        };
      }
      return { status: 401, error: 'Invalid password.' };
    }

    await this.store.del(this._failureKey(ip));
    await this.store.del(this._blockKey(ip));
    const token = crypto.randomBytes(32).toString('hex');
    await this.store.set(sessionKey(token), '1', SESSION_TTL_SECONDS);
    return { status: 200, token, maxAge: SESSION_TTL_SECONDS };
  }

  async validate(token) {
    if (!token) return false;
    return (await this.store.get(sessionKey(token))) === '1';
  }

  async logout(token) {
    if (token) await this.store.del(sessionKey(token));
  }

  async destroy() {}
}

export function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(value);
      } catch {
        out[key] = value;
      }
    }
  }
  return out;
}

export function sessionCookie(token, maxAgeSeconds, { secure = false } = {}) {
  return (
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; ` +
    `Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
  );
}

export function clearSessionCookie({ secure = false } = {}) {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}
