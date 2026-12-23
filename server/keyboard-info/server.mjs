// Entry point for the EverDriver keyboard-info report HTTP service.
// Listens on 127.0.0.1 only.
// Env: KBI_PORT (default 8791), KBI_DB (default ./keyboard-info.sqlite),
// SWL_FETCH (default on; anything other than on is off), SWL_RUNNER_SOCKET (default /run/switch-runner/runner.sock).

import path from 'node:path';
import { createApp } from './lib/app.mjs';
import { DEFAULT_RUNNER_SOCKET } from './lib/runner-client.mjs';
import { parseSwlFetchEnv } from './lib/switch-lists.mjs';

const rawPort = process.env.KBI_PORT ?? '8791';
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('kbi: invalid KBI_PORT');
  process.exit(1);
}

const fetchEnabled = parseSwlFetchEnv(process.env.SWL_FETCH);
const runnerSocket = process.env.SWL_RUNNER_SOCKET || DEFAULT_RUNNER_SOCKET;

const dbPath = path.resolve(process.env.KBI_DB || 'keyboard-info.sqlite');
const app = createApp({
  host: '127.0.0.1',
  port,
  dbPath,
  switchLists: { fetchEnabled, runnerSocket },
});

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
