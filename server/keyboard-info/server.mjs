// Entry point for the EverDriver keyboard-info report HTTP service.
// Listens on 127.0.0.1 only. Env: KBI_PORT (default 8791), KBI_DB (default ./keyboard-info.sqlite).

import path from 'node:path';
import { createApp } from './lib/app.mjs';

const rawPort = process.env.KBI_PORT ?? '8791';
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('kbi: invalid KBI_PORT');
  process.exit(1);
}

const dbPath = path.resolve(process.env.KBI_DB || 'keyboard-info.sqlite');
const app = createApp({ host: '127.0.0.1', port, dbPath });

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`kbi: received ${signal}, shutting down`);
  await app.close();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

const addr = await app.start();
console.log(`kbi: listening on ${addr.address}:${addr.port}`);
