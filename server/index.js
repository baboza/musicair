import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMusicAirServer } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const adminPassword = process.env.ADMIN_PASSWORD || '';
const dbPath = process.env.DB_PATH
  ? path.resolve(process.cwd(), process.env.DB_PATH)
  : path.resolve(__dirname, '..', 'data', 'musicair.db');

const app = createMusicAirServer({ dbPath, adminPassword });

const address = await app.listen(port, host);
const shownHost = host === '0.0.0.0' ? 'localhost' : host;

console.log(`Music air is running at http://${shownHost}:${address.port}`);
console.log(`Stats database: ${dbPath}`);
if (!adminPassword) {
  console.warn(
    'WARNING: ADMIN_PASSWORD is not set. /admin is locked until you start the server with ADMIN_PASSWORD=...'
  );
} else {
  console.log('Admin dashboard: /admin (password from ADMIN_PASSWORD)');
}

const retentionTimer = setInterval(() => app.stats.cleanup(90), 24 * 60 * 60 * 1000);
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
