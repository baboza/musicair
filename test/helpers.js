import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createMusicAirServer } from '../server/app.js';

export async function startTestServer(options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'musicair-test-'));
  const dbPath = options.dbPath || path.join(dir, 'test.db');
  const app = createMusicAirServer({
    dbPath,
    adminPassword: options.adminPassword !== undefined ? options.adminPassword : 'test123',
  });
  await app.listen(0, '127.0.0.1');
  const port = app.server.address().port;

  return {
    app,
    port,
    dir,
    dbPath,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    async close() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function connectAndHello(wsUrl, id, name) {
  const ws = new WebSocket(wsUrl);
  const queue = [];
  const waiters = [];

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    const idx = waiters.findIndex((w) => w.predicate(msg));
    if (idx >= 0) {
      const waiter = waiters.splice(idx, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
    } else {
      queue.push(msg);
    }
  });

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', peerId: id, deviceName: name }));

  const client = {
    ws,
    id,
    name,
    queue,
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    waitFor(predicate, timeout = 3000) {
      const idx = queue.findIndex(predicate);
      if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`Timed out after ${timeout}ms waiting for a message`));
        }, timeout);
        waiters.push(waiter);
      });
    },
    close() {
      return new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once('close', resolve);
        ws.close();
      });
    },
  };

  client.welcome = await client.waitFor((m) => m.type === 'welcome');
  return client;
}

export async function waitUntil(fn, { timeout = 3000, interval = 40 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}
