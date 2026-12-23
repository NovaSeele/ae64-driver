// Child process entry point for a single switch-runner job (the only file that loads playwright-core).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runVisit } from './lib/visit.mjs';

let sent = false;
function sendOnce(result) {
  if (sent) return;
  sent = true;
  if (typeof process.send === 'function') {
    try {
      process.send(result);
    } catch {
      // Parent IPC channel already closed.
    }
  }
}

async function loadPlaywright() {
  const custom = process.env.SWR_PLAYWRIGHT;
  if (custom) {
    const resolved = path.resolve(custom);
    let entry = resolved;
    try {
      if (fs.statSync(resolved).isDirectory()) {
        const esm = path.join(resolved, 'index.mjs');
        entry = fs.existsSync(esm) ? esm : path.join(resolved, 'index.js');
      }
    } catch {
      // Let dynamic import fail cleanly below.
    }
    return await import(pathToFileURL(entry).href);
  }
  return await import('playwright-core');
}

process.on('uncaughtException', () => {
  sendOnce({ ok: false, reason: 'failed' });
  process.exit(1);
});

process.on('unhandledRejection', () => {
  sendOnce({ ok: false, reason: 'failed' });
  process.exit(1);
});

process.once('message', async (msg) => {
  try {
    if (!msg || typeof msg !== 'object' || !msg.job || !msg.config) {
      sendOnce({ ok: false, reason: 'failed' });
      process.exit(0);
    }
    const pw = await loadPlaywright();
    const executablePath = process.env.SWR_CHROMIUM || undefined;
    const result = await runVisit(msg.job, msg.config, {
      chromium: pw.chromium,
      executablePath,
      onResult: sendOnce,
    });
    sendOnce(result);
    process.exit(0);
  } catch {
    sendOnce({ ok: false, reason: 'failed' });
    process.exit(1);
  }
});
