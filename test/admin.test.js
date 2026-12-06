import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';

async function login(srv, password) {
  return fetch(`${srv.url}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

function cookiePair(setCookie) {
  return setCookie.split(';')[0];
}

test('REQ-06: /admin serves only the login page without a session', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const res = await fetch(`${srv.url}/admin`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /id="login-form"/);
  assert.doesNotMatch(html, /id="daily-body"/);
  assert.equal(res.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, max-age=0');

  const api = await fetch(`${srv.url}/api/admin/stats?range=7d`);
  assert.equal(api.status, 401);

  const session = await fetch(`${srv.url}/api/admin/session`);
  assert.deepEqual(await session.json(), { authed: false });

  const direct = await fetch(`${srv.url}/admin.html`, { redirect: 'manual' });
  assert.equal(direct.status, 302);
  assert.equal(direct.headers.get('location'), '/admin');
});

test('REQ-06: successful login sets a 12h HttpOnly SameSite=Lax cookie and unlocks stats', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const res = await login(srv, 'test123');
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=43200/);
  assert.match(setCookie, /Path=\//);

  const cookie = cookiePair(setCookie);
  const admin = await fetch(`${srv.url}/admin`, { headers: { Cookie: cookie } });
  assert.equal(admin.status, 200);
  assert.match(await admin.text(), /id="daily-body"/);
  assert.equal(admin.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, max-age=0');

  const session = await fetch(`${srv.url}/api/admin/session`, { headers: { Cookie: cookie } });
  assert.deepEqual(await session.json(), { authed: true });

  const stats = await fetch(`${srv.url}/api/admin/stats?range=7d`, {
    headers: { Cookie: cookie, Accept: 'application/json' },
  });
  assert.equal(stats.status, 200);
  const data = await stats.json();
  assert.equal(data.rangeDays, 7);
  assert.equal(data.daily.length, 7);
  assert.equal(data.totals.sessions, 0);

  const csv = await fetch(`${srv.url}/api/admin/export.csv?range=7d`, {
    headers: { Cookie: cookie },
  });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(await csv.text(), /^date,sessions,messages,files,bytes,failed/m);

  // Logout clears the server-side session.
  const logout = await fetch(`${srv.url}/api/admin/logout`, { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  const afterLogout = await fetch(`${srv.url}/api/admin/stats`, { headers: { Cookie: cookie } });
  assert.equal(afterLogout.status, 401);
});

test('REQ-06: five wrong passwords block the IP with 429; a fresh store resets', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const statuses = [];
  for (let i = 0; i < 4; i += 1) {
    statuses.push((await login(srv, 'nope')).status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401]);

  const fifth = await login(srv, 'nope');
  assert.equal(fifth.status, 429);
  assert.ok(Number(fifth.headers.get('retry-after')) > 0);

  const blockedCorrect = await login(srv, 'test123');
  assert.equal(blockedCorrect.status, 429);

  await srv.close();

  const fresh = await startTestServer();
  t.after(() => fresh.close());
  const afterReset = await login(fresh, 'test123');
  assert.equal(afterReset.status, 200, 'local in-memory store starts empty');
});

test('REQ-06: without ADMIN_PASSWORD the admin API refuses access', async (t) => {
  const srv = await startTestServer({ adminPassword: '' });
  t.after(() => srv.close());

  const res = await login(srv, 'anything');
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.match(body.error, /ADMIN_PASSWORD/);

  const admin = await fetch(`${srv.url}/admin`);
  assert.equal(admin.status, 200);
  assert.doesNotMatch(await admin.text(), /id="daily-body"/);
});

test('NFR-01: first page payload stays under 500 KB', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const res = await fetch(`${srv.url}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const html = await res.text();
  assert.match(html, /Music air/);

  let total = Buffer.byteLength(html);
  const assets = new Set(
    [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)]
      .map((m) => m[1])
      .filter((p) => /\.(css|js|svg)$/.test(p))
  );
  for (const asset of assets) {
    const assetRes = await fetch(`${srv.url}${asset}`);
    assert.equal(assetRes.status, 200, asset);
    total += Number(assetRes.headers.get('content-length') || 0);
  }
  assert.ok(total < 500 * 1024, `page payload was ${total} bytes`);
});
