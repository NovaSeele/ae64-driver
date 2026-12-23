// Child process entry point for a single switch-runner job (the only file that loads playwright-core).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

let sent = false;
let stage = 'load';

function sendProgress(progress) {
  if (sent) return;
  if (typeof process.send === 'function') {
    try {
      process.send({ progress });
    } catch {
      // Parent IPC channel already closed.
    }
  }
}

function sendOnce(result, failStage = null) {
  if (sent) return;
  sent = true;
  if (typeof process.send === 'function') {
    try {
      const payload = result && result.ok === false && result.reason === 'failed'
        ? { result, stage: failStage }
        : { result, stage: null };
      process.send(payload);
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
  sendOnce({ ok: false, reason: 'failed' }, stage);
  process.exit(1);
});

process.on('unhandledRejection', () => {
  sendOnce({ ok: false, reason: 'failed' }, stage);
  process.exit(1);
});

process.once('message', async (msg) => {
  try {
    if (!msg || typeof msg !== 'object' || !msg.job || !msg.config) {
      sendOnce({ ok: false, reason: 'failed' }, 'result');
      process.exit(0);
    }
    stage = 'load';
    const [{ runVisit }, pw] = await Promise.all([
      import('./lib/visit.mjs'),
      loadPlaywright(),
    ]);
    if (typeof pw?.chromium?.launch !== 'function') {
      sendOnce({ ok: false, reason: 'failed' }, 'load');
      process.exit(1);
    }
    stage = 'page';
    const executablePath = process.env.SWR_CHROMIUM || undefined;
    const result = await runVisit(msg.job, msg.config, {
      chromium: pw.chromium,
      executablePath,
      onProgress: sendProgress,
      onResult: (res, failStage) => sendOnce(res, failStage),
    });
    sendOnce(result, 'result');
    process.exit(0);
  } catch {
    sendOnce({ ok: false, reason: 'failed' }, stage);
    process.exit(1);
  }
});
