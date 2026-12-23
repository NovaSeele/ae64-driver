// Job runner (one job at a time, memory gate, deadline, kill, temp folder) and Unix/pipe socket server.

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCTION_CONFIG } from '../config.mjs';
import { killJobTree } from './kill.mjs';
import { cleanProgress, cleanResult, FAIL_STAGE_SET, formatProgress, parseRequest } from './protocol.mjs';

const DEFAULT_JOB_PATH = fileURLToPath(new URL('../job.mjs', import.meta.url));
const DEFAULT_RUNNER_DIR = fileURLToPath(new URL('..', import.meta.url));

function normalizeFailStage(stage) {
  return typeof stage === 'string' && FAIL_STAGE_SET.has(stage) ? stage : 'result';
}

function isProgressEnvelope(msg) {
  return (
    msg !== null &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    Object.hasOwn(msg, 'progress') &&
    !Object.hasOwn(msg, 'ok') &&
    !Object.hasOwn(msg, 'result')
  );
}

function cleanProgressEnvelope(msg) {
  if (Object.getPrototypeOf(msg) !== Object.prototype) return null;
  const keys = Object.keys(msg);
  if (keys.length !== 1 || !Object.hasOwn(msg, 'progress')) return null;
  return cleanProgress(msg.progress);
}

function unpackChildMessage(msg) {
  if (
    msg !== null &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    Object.getPrototypeOf(msg) === Object.prototype
  ) {
    const keys = Object.keys(msg);
    if (keys.length === 2 && Object.hasOwn(msg, 'result') && Object.hasOwn(msg, 'stage')) {
      return { rawResult: msg.result, rawStage: msg.stage };
    }
  }
  return { rawResult: msg, rawStage: undefined };
}

/** Read `MemAvailable` from `/proc/meminfo` in MiB, or null when unavailable (e.g. Windows). */
export function readMemAvailableMb(meminfoPath = '/proc/meminfo') {
  try {
    const raw = fs.readFileSync(meminfoPath, 'utf8');
    const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(raw);
    if (!m) return null;
    return Math.floor(Number(m[1]) / 1024);
  } catch {
    return null;
  }
}

/** Build a minimal child environment whose temp/home variables point into `tempDir`. */
export function buildChildEnv(tempDir, baseEnv = process.env, platform = process.platform) {
  const env = {
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    HOME: tempDir,
  };
  const pathVal = baseEnv.PATH ?? baseEnv.Path;
  if (pathVal) env.PATH = pathVal;
  if (baseEnv.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = baseEnv.PLAYWRIGHT_BROWSERS_PATH;
  if (baseEnv.SWR_PLAYWRIGHT) env.SWR_PLAYWRIGHT = baseEnv.SWR_PLAYWRIGHT;
  if (baseEnv.SWR_CHROMIUM) env.SWR_CHROMIUM = baseEnv.SWR_CHROMIUM;

  if (platform === 'win32') {
    env.USERPROFILE = tempDir;
    for (const k of ['SystemRoot', 'WINDIR', 'ComSpec', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']) {
      if (baseEnv[k]) env[k] = baseEnv[k];
    }
  } else {
    env.XDG_CONFIG_HOME = path.join(tempDir, '.config');
    env.XDG_CACHE_HOME = path.join(tempDir, '.cache');
  }
  return env;
}

function defaultSpawnJob({ jobPath, env, cwd, detached }) {
  return spawn(process.execPath, [jobPath], {
    cwd,
    env,
    detached,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  });
}

function waitAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function removeTempDir(tempDir) {
  const tries = process.platform === 'win32' ? 12 : 2;
  for (let i = 0; i < tries; i++) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return;
    } catch {
      if (i + 1 < tries) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
}

/**
 * Create a single-slot job runner with memory gate, temp folder isolation, deadline, kill, and clean shutdown.
 */
export function createRunner({
  config = PRODUCTION_CONFIG,
  spawnJob = defaultSpawnJob,
  readMem = () => readMemAvailableMb(),
  killTree = killJobTree,
  now = Date.now,
  log = (line) => console.log(line),
  jobPath = DEFAULT_JOB_PATH,
  cwd = DEFAULT_RUNNER_DIR,
} = {}) {
  let busy = false;
  let closing = false;
  let activeAbort = null;
  let activePromise = null;

  async function runJob(request, { signal } = {}) {
    if (busy || closing) {
      return { ok: false, reason: 'busy' };
    }
    busy = true;
    const jobAbort = new AbortController();
    activeAbort = jobAbort;

    const forwardAbort = () => jobAbort.abort();
    if (signal) {
      if (signal.aborted) jobAbort.abort();
      else signal.addEventListener('abort', forwardAbort, { once: true });
    }

    const execute = async () => {
      // 1. Memory gate: wait while MemAvailable < minMemAvailableMb, up to memWaitMaxMs.
      const waitStart = now();
      while (true) {
        if (jobAbort.signal.aborted) return { ok: false, reason: 'failed' };
        const avail = readMem();
        if (avail === null || avail >= config.minMemAvailableMb) break;
        const elapsed = now() - waitStart;
        if (elapsed >= config.memWaitMaxMs) {
          return { ok: false, reason: 'busy' };
        }
        const waitMs = Math.min(config.memPollMs, config.memWaitMaxMs - elapsed);
        await waitAbortable(waitMs, jobAbort.signal);
      }
      if (jobAbort.signal.aborted) return { ok: false, reason: 'failed' };

      const startedAt = now();
      log(`swr: start board=${request.board} vidPid=${request.vidPid}`);

      // 2. Fresh 0700 temp directory under OS temp.
      let tempDir;
      try {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swr-job-'));
      } catch {
        const elapsedMs = Math.max(0, now() - startedAt);
        log(`swr: end board=${request.board} reason=failed at=temp ms=${elapsedMs}`);
        return { ok: false, reason: 'failed' };
      }
      try {
        fs.chmodSync(tempDir, 0o700);
      } catch {
        // Ignore on filesystems without POSIX mode bits.
      }

      let child = null;
      let finalResult = { ok: false, reason: 'failed' };
      let failStage = 'spawn';
      let lastProgress = null;
      let exited = false;
      let exitResolve = null;
      const exitPromise = new Promise((resolve) => {
        exitResolve = resolve;
      });

      try {
        const env = buildChildEnv(tempDir);
        child = spawnJob({
          jobPath,
          env,
          cwd,
          detached: process.platform !== 'win32',
        });

        let settled = false;
        let receivedResult = false;
        let timedOut = false;

        let resolveOutcome = null;
        const outcomePromise = new Promise((resolve) => {
          resolveOutcome = resolve;
        });

        const settle = (res, opts = {}) => {
          if (settled) return;
          settled = true;
          finalResult = res;
          if (res.ok === false && res.reason === 'failed') {
            failStage = normalizeFailStage(opts.stage);
          }
          if (opts.fromMessage) receivedResult = true;
          if (opts.fromDeadline) timedOut = true;
          resolveOutcome();
        };

        child.on('message', (msg) => {
          if (settled) return;
          if (isProgressEnvelope(msg)) {
            const p = cleanProgressEnvelope(msg);
            if (p) lastProgress = p;
            return;
          }
          const { rawResult, rawStage } = unpackChildMessage(msg);
          const cleaned = cleanResult(rawResult);
          const reportedFailed =
            rawResult !== null &&
            typeof rawResult === 'object' &&
            !Array.isArray(rawResult) &&
            Object.getPrototypeOf(rawResult) === Object.prototype &&
            Object.keys(rawResult).length === 2 &&
            rawResult.ok === false &&
            rawResult.reason === 'failed';
          settle(cleaned, {
            fromMessage: true,
            stage: reportedFailed ? normalizeFailStage(rawStage) : 'result',
          });
        });
        child.on('exit', () => {
          exited = true;
          exitResolve();
          settle({ ok: false, reason: 'failed' }, { stage: 'result' });
        });
        child.on('error', () => {
          exited = true;
          exitResolve();
          settle({ ok: false, reason: 'failed' }, { stage: 'spawn' });
        });

        const onAbort = () => {
          settle({ ok: false, reason: 'failed' }, { stage: 'abort' });
        };
        if (jobAbort.signal.aborted) {
          onAbort();
        } else {
          jobAbort.signal.addEventListener('abort', onAbort, { once: true });
        }

        const deadlineTimer = setTimeout(() => {
          settle({ ok: false, reason: 'timeout' }, { fromDeadline: true });
        }, config.jobTimeoutMs);

        try {
          if (!settled && typeof child.send === 'function') {
            child.send({ job: request, config });
          }
        } catch {
          settle({ ok: false, reason: 'failed' }, { stage: 'spawn' });
        }

        await outcomePromise;
        clearTimeout(deadlineTimer);
        jobAbort.signal.removeEventListener('abort', onAbort);

        // Give the child up to graceAfterResultMs to close its browser when it returned a result before the deadline.
        if (receivedResult && !timedOut && !jobAbort.signal.aborted && !exited && config.graceAfterResultMs > 0) {
          await Promise.race([
            exitPromise,
            waitAbortable(config.graceAfterResultMs, jobAbort.signal),
          ]);
        }
      } catch {
        finalResult = { ok: false, reason: 'failed' };
        failStage = child ? 'result' : 'spawn';
      } finally {
        if (child && typeof child.pid === 'number' && child.pid > 1) {
          await killTree(child.pid, { maxWaitMs: config.killWaitMaxMs });
        }
        await removeTempDir(tempDir);
      }

      const elapsedMs = Math.max(0, now() - startedAt);
      const progPart = lastProgress ? ` ${formatProgress(lastProgress)}` : '';
      if (finalResult.ok) {
        log(`swr: end board=${request.board} ok rows=${finalResult.rows.length}${progPart} ms=${elapsedMs}`);
      } else if (finalResult.reason === 'failed') {
        log(`swr: end board=${request.board} reason=failed at=${failStage}${progPart} ms=${elapsedMs}`);
      } else {
        log(`swr: end board=${request.board} reason=${finalResult.reason}${progPart} ms=${elapsedMs}`);
      }
      return finalResult;
    };

    activePromise = execute();
    try {
      return await activePromise;
    } finally {
      signal?.removeEventListener('abort', forwardAbort);
      activeAbort = null;
      activePromise = null;
      busy = false;
    }
  }

  async function shutdown() {
    closing = true;
    activeAbort?.abort();
    if (activePromise) {
      await activePromise.catch(() => {});
    }
  }

  return {
    runJob,
    shutdown,
    isBusy: () => busy,
  };
}

function isNamedPipe(socketPath) {
  return process.platform === 'win32' && socketPath.startsWith('\\\\.\\pipe\\');
}

function removeStaleSocket(socketPath) {
  if (isNamedPipe(socketPath)) return;
  try {
    const stat = fs.lstatSync(socketPath);
    if (stat.isSocket()) fs.unlinkSync(socketPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

/**
 * Create a newline-delimited JSON server over a Unix domain socket (or Windows named pipe in tests).
 */
export function createSocketServer({
  runner,
  socketPath,
  config = PRODUCTION_CONFIG,
  socketMode = 0o660,
}) {
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {
      // Peer disconnect / EPIPE; handled via close.
    });

    let doneReading = false;
    let totalBytes = 0;
    const chunks = [];

    const replyAndClose = (obj) => {
      if (socket.destroyed || !socket.writable) return;
      socket.end(`${JSON.stringify(obj)}\n`);
    };

    const readTimer = setTimeout(() => {
      if (!doneReading) {
        doneReading = true;
        socket.destroy();
      }
    }, config.requestTimeoutMs);

    const clearReadTimer = () => clearTimeout(readTimer);
    socket.once('close', clearReadTimer);

    const handleLineBuffer = async (rawBuf) => {
      const parsed = parseRequest(rawBuf.toString('utf8'));
      if (!parsed.ok) {
        replyAndClose({ ok: false, reason: 'bad_request' });
        return;
      }
      const ac = new AbortController();
      const onGone = () => ac.abort();
      socket.once('close', onGone);
      socket.once('error', onGone);
      try {
        const res = await runner.runJob(parsed.request, { signal: ac.signal });
        replyAndClose(res);
      } catch {
        replyAndClose({ ok: false, reason: 'failed' });
      } finally {
        socket.removeListener('close', onGone);
        socket.removeListener('error', onGone);
      }
    };

    socket.on('data', (chunk) => {
      if (doneReading) return;
      totalBytes += chunk.length;
      if (totalBytes > config.maxRequestBytes) {
        doneReading = true;
        clearReadTimer();
        replyAndClose({ ok: false, reason: 'bad_request' });
        return;
      }
      chunks.push(chunk);
      if (chunk.includes(0x0a)) {
        doneReading = true;
        clearReadTimer();
        void handleLineBuffer(Buffer.concat(chunks, totalBytes));
      }
    });
  });

  async function start() {
    removeStaleSocket(socketPath);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    if (!isNamedPipe(socketPath)) {
      fs.chmodSync(socketPath, socketMode);
    }
    return socketPath;
  }

  async function close() {
    await new Promise((resolve) => {
      server.close(() => resolve());
      for (const s of sockets) s.destroy();
    });
    await runner.shutdown();
    if (!isNamedPipe(socketPath)) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // Already removed.
      }
    }
  }

  return { server, start, close };
}
