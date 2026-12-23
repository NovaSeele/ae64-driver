// Socket client for server/switch-runner (unix socket on Linux, named pipe on Windows).

import net from 'node:net';

export const DEFAULT_RUNNER_SOCKET = '/run/switch-runner/runner.sock';
export const DEFAULT_MAX_REPLY_BYTES = 512 * 1024;
export const DEFAULT_RUNNER_TIMEOUT_MS = 8 * 60 * 1000;

// Marks outcomes generated locally by this client so a runner cannot spoof our own reason words.
export const LOCAL_RESULT = Symbol('swl.localResult');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function localFail(reason) {
  const obj = { ok: false, reason };
  Object.defineProperty(obj, LOCAL_RESULT, { value: true });
  return obj;
}

/**
 * Parse one reply line from the runner without trusting object keys.
 * Returns parsed runner JSON, or a locally-tagged `{ ok: false, reason: 'invalid' | 'no_answer' }`.
 */
export function parseRunnerReply(buf) {
  let line;
  try {
    line = utf8Decoder.decode(buf);
  } catch {
    return localFail('no_answer');
  }
  if (line.endsWith('\r')) line = line.slice(0, -1);
  if (line.length === 0) return localFail('no_answer');

  let hasForbiddenKey = false;
  let parsed;
  try {
    parsed = JSON.parse(line, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) hasForbiddenKey = true;
      return value;
    });
  } catch {
    return localFail('no_answer');
  }
  if (hasForbiddenKey) return localFail('invalid');
  return parsed;
}

/**
 * Create a client that talks to switch-runner over a unix socket / named pipe.
 * Sends one JSON line `{"board","vidPid"}\n` and keeps the write side open until the reply arrives.
 * Returns `unreachable` only if the request line was never sent; any later failure is `no_answer`.
 */
export function createRunnerClient({
  socketPath = DEFAULT_RUNNER_SOCKET,
  maxReplyBytes = DEFAULT_MAX_REPLY_BYTES,
  timeoutMs = DEFAULT_RUNNER_TIMEOUT_MS,
  timers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
} = {}) {
  return function callRunner({ board, vidPid }, { signal } = {}) {
    if (signal?.aborted) {
      return Promise.resolve(localFail('unreachable'));
    }

    return new Promise((resolve) => {
      let settled = false;
      let requestSent = false;
      const chunks = [];
      let totalBytes = 0;
      let timer = null;
      let socket = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          timers.clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
        if (socket) {
          socket.removeListener('connect', onConnect);
          socket.removeListener('data', onData);
          socket.removeListener('end', onDisconnect);
          socket.removeListener('close', onDisconnect);
          socket.removeListener('error', onDisconnect);
          if (!socket.destroyed) socket.destroy();
        }
        resolve(result);
      };

      const failTransport = () => {
        finish(localFail(requestSent ? 'no_answer' : 'unreachable'));
      };

      const onAbort = () => {
        failTransport();
      };

      const onDisconnect = () => {
        failTransport();
      };

      const onConnect = () => {
        if (settled) return;
        requestSent = true;
        // Keep the sending side open; a half-closed socket tells the runner the caller left.
        try {
          socket.write(`${JSON.stringify({ board, vidPid })}\n`);
        } catch {
          failTransport();
        }
      };

      const onData = (chunk) => {
        if (settled) return;
        const nl = chunk.indexOf(0x0a);
        if (nl === -1) {
          totalBytes += chunk.length;
          if (totalBytes > maxReplyBytes) {
            finish(localFail('no_answer'));
            return;
          }
          chunks.push(chunk);
          return;
        }
        if (totalBytes + nl + 1 > maxReplyBytes) {
          finish(localFail('no_answer'));
          return;
        }
        if (nl > 0) chunks.push(chunk.subarray(0, nl));
        const lineBuf = Buffer.concat(chunks, totalBytes + nl);
        finish(parseRunnerReply(lineBuf));
      };

      timer = timers.setTimeout(() => {
        failTransport();
      }, timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();

      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        socket = net.createConnection(socketPath);
      } catch {
        finish(localFail('unreachable'));
        return;
      }

      socket.on('error', onDisconnect);
      socket.on('connect', onConnect);
      socket.on('data', onData);
      socket.on('end', onDisconnect);
      socket.on('close', onDisconnect);
    });
  };
}
