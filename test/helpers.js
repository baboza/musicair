import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMusicAirServer } from '../server/app.js';
import { MemoryStore } from '../server/store.js';

export async function startTestServer(options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'musicair-test-'));
  const store = options.store || new MemoryStore();
  const app = createMusicAirServer({
    store,
    adminPassword: options.adminPassword !== undefined ? options.adminPassword : 'test123',
    env: options.env || {},
  });
  await app.listen(0, '127.0.0.1');
  const port = app.server.address().port;
  const url = `http://127.0.0.1:${port}`;

  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(url + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON */
    }
    return { res, status: res.status, headers: res.headers, text, json };
  }

  return {
    app,
    store,
    port,
    dir,
    url,
    request,
    async close() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function joinPeer(srv, id, name) {
  const out = await srv.request('/api/join', {
    method: 'POST',
    body: { peerId: id, name },
  });
  if (out.status !== 200) {
    throw new Error(`join failed ${out.status} ${out.text}`);
  }
  return { id: out.json.id, name, peers: out.json.peers, pendingSignal: out.json.pendingSignal };
}

export async function pollPeer(srv, id, name) {
  const out = await srv.request('/api/poll', {
    method: 'POST',
    body: { peerId: id, name },
  });
  if (out.status !== 200) throw new Error(`poll failed ${out.status} ${out.text}`);
  return out.json;
}

export async function waitUntil(fn, { timeout = 3000, interval = 40 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}
