// Entry point for the EverDriver switch-runner unix socket service (PLAN B).
// Env: SWR_SOCKET (default /run/switch-runner/runner.sock).

import { PRODUCTION_CONFIG } from './config.mjs';
import { createRunner, createSocketServer } from './lib/runner.mjs';

const socketPath = process.env.SWR_SOCKET || '/run/switch-runner/runner.sock';
const runner = createRunner({ config: PRODUCTION_CONFIG });
const srv = createSocketServer({
  runner,
  socketPath,
  config: PRODUCTION_CONFIG,
  socketMode: 0o660,
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`swr: received ${signal}, shutting down`);
  await srv.close();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await srv.start();
console.log(`swr: listening on ${socketPath}`);
