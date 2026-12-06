import { createMusicAirServer } from './app.js';

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const adminPassword = process.env.ADMIN_PASSWORD || '';

const app = createMusicAirServer({ adminPassword });

const address = await app.listen(port, host);
const shownHost = host === '0.0.0.0' ? 'localhost' : host;
const storage =
  app.store.kind === 'redis'
    ? 'Upstash Redis REST'
    : 'in-memory (local development only)';

console.log(`Music air is running at http://${shownHost}:${address.port}`);
console.log(`Shared state: ${storage}`);
console.log(
  `Polling: presence ${app.api.polling.idleMs} ms, handshake ${app.api.polling.handshakeMs} ms`
);
if (!adminPassword) {
  console.warn(
    'WARNING: ADMIN_PASSWORD is not set. /admin is locked until you start the server with ADMIN_PASSWORD=...'
  );
} else {
  console.log('Admin dashboard: /admin (password from ADMIN_PASSWORD)');
}

const retentionTimer = setInterval(() => {
  app.stats.cleanup(90).catch(() => {});
}, 24 * 60 * 60 * 1000);
retentionTimer.unref?.();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(retentionTimer);
  console.log(`\n${signal} received — shutting down.`);
  await app.close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
