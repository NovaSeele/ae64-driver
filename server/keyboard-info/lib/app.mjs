// HTTP app factory for the EverDriver keyboard-info report service.

import http from 'node:http';
import { createDailyLimiter, normalizeAddr } from './limits.mjs';
import { createStore } from './store.mjs';
import { createSwitchLists, SWITCH_LISTS_PATH } from './switch-lists.mjs';
import {
  SWITCH_LIST_SCHEMA,
  SWITCH_SHAPE_SCHEMA,
  validateReport,
  validateSwitchReport,
} from './validate.mjs';

export const ENDPOINT_PATH = '/api/keyboard-info';
export { SWITCH_LISTS_PATH };
export const ALLOWED_ORIGINS = new Set([
  'https://everdriver.novaseele.com',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const DEFAULT_MAX_BODY_BYTES = 32_768;
const DEFAULT_SWL_MAX_BODY_BYTES = 4_096;
const DEFAULT_SWL_MAX_PER_ADDR_PER_DAY = 10;
const DEFAULT_BODY_TIMEOUT_MS = 5_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONNECTIONS = 64;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isJsonContentType(header) {
  if (typeof header !== 'string') return false;
  const mediaType = header.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

function readBody(req, { maxBodyBytes, bodyTimeoutMs }) {
  return new Promise((resolve) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        resolve({ ok: false, status: 413, error: 'payload_too_large', close: true });
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      resolve(result);
    };

    const timer = setTimeout(() => {
      req.pause();
      finish({ ok: false, status: 408, error: 'request_timeout', close: true });
    }, bodyTimeoutMs);

    const onData = (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        req.pause();
        finish({ ok: false, status: 413, error: 'payload_too_large', close: true });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      const buf = Buffer.concat(chunks, totalBytes);
      finish({ ok: true, buf });
    };

    const onError = () => {
      finish({ ok: false, aborted: true });
    };

    const onAborted = () => {
      finish({ ok: false, aborted: true });
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function sendJson(req, res, status, payload, { corsOrigin = null, extraHeaders = null, close = false } = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  };
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers[k] = v;
    }
  }
  if (close) {
    headers.Connection = 'close';
  }
  res.writeHead(status, headers);
  res.end(body, () => {
    if (close && !req.readableEnded) {
      const t = setTimeout(() => {
        if (!req.socket.destroyed) req.socket.destroy();
      }, 200);
      t.unref();
    }
  });
}

export function createApp({
  host = '127.0.0.1',
  port = 8791,
  dbPath,
  now = () => Date.now(),
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS,
  headersTimeoutMs = DEFAULT_HEADERS_TIMEOUT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxConnections = DEFAULT_MAX_CONNECTIONS,
  maxPerAddrPerDay = 30,
  maxLimitEntries = 10_000,
  maxDbBytes = 100 * 1024 * 1024,
  maxNewPerDay = 500,
  maxNewSwitchesPerDay = maxNewPerDay,
  maxUserTextsPerKeyboard = 50,
  switchLists: switchListsOptions = {},
  logger = console,
} = {}) {
  const store = createStore({
    dbPath,
    maxDbBytes,
    maxNewPerDay,
    maxNewSwitchesPerDay,
    maxUserTextsPerKeyboard,
    now,
  });

  const limiter = createDailyLimiter({
    maxPerDay: maxPerAddrPerDay,
    maxEntries: maxLimitEntries,
    now,
  });

  const swlMaxBodyBytes = switchListsOptions.maxBodyBytes ?? DEFAULT_SWL_MAX_BODY_BYTES;
  const swlLimiter = createDailyLimiter({
    maxPerDay: switchListsOptions.maxPerAddrPerDay ?? DEFAULT_SWL_MAX_PER_ADDR_PER_DAY,
    maxEntries: maxLimitEntries,
    now,
  });

  const swl = createSwitchLists({
    store,
    now,
    logger,
    ...switchListsOptions,
  });

  const server = http.createServer(async (req, res) => {
    let isSwitchLists = false;
    try {
      // Parse path early only to tell /api/switch-lists apart; answer bad URL only after Origin check.
      let pathname = null;
      try {
        pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      } catch {
        pathname = null;
      }
      isSwitchLists =
        pathname !== null &&
        (pathname === SWITCH_LISTS_PATH || pathname.startsWith(`${SWITCH_LISTS_PATH}/`));

      // Origin check (CONTRACT §5): allowed origin gets CORS; foreign origin gets 403; absent Origin accepted.
      const rawOrigin = req.headers.origin;
      let corsOrigin = null;
      if (rawOrigin !== undefined) {
        if (typeof rawOrigin === 'string' && ALLOWED_ORIGINS.has(rawOrigin)) {
          corsOrigin = rawOrigin;
        } else {
          sendJson(
            req,
            res,
            403,
            isSwitchLists ? { error: 'forbidden_origin' } : { ok: false, error: 'forbidden_origin' },
            { close: true },
          );
          return;
        }
      }

      if (pathname === null) {
        sendJson(req, res, 400, { ok: false, error: 'bad_request' }, { corsOrigin, close: true });
        return;
      }

      if (isSwitchLists) {
        if (req.method === 'OPTIONS') {
          const headers = {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            Vary: 'Origin',
          };
          if (corsOrigin) {
            headers['Access-Control-Allow-Origin'] = corsOrigin;
            headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
            headers['Access-Control-Allow-Headers'] = 'Content-Type';
            headers['Access-Control-Max-Age'] = '86400';
          }
          res.writeHead(204, headers);
          res.end();
          return;
        }

        if (pathname.startsWith(`${SWITCH_LISTS_PATH}/`)) {
          if (req.method !== 'GET') {
            sendJson(
              req,
              res,
              405,
              { error: 'method_not_allowed' },
              { corsOrigin, extraHeaders: { Allow: 'GET, OPTIONS' } },
            );
            return;
          }
          const rawKey = pathname.slice(SWITCH_LISTS_PATH.length + 1);
          const reply = swl.getByKey(rawKey);
          const extraHeaders = reply.cacheControl ? { 'Cache-Control': reply.cacheControl } : null;
          sendJson(req, res, reply.status, reply.body, { corsOrigin, extraHeaders });
          return;
        }

        if (req.method !== 'POST') {
          sendJson(
            req,
            res,
            405,
            { error: 'method_not_allowed' },
            { corsOrigin, extraHeaders: { Allow: 'POST, OPTIONS' } },
          );
          return;
        }

        const addr = normalizeAddr(req.headers['x-kbi-addr']);
        if (!addr) {
          sendJson(req, res, 400, { error: 'bad_address' }, { corsOrigin, close: true });
          return;
        }

        const rate = swlLimiter.consume(addr);
        if (!rate.allowed) {
          sendJson(
            req,
            res,
            429,
            { error: 'limited' },
            {
              corsOrigin,
              extraHeaders: { 'Retry-After': String(rate.retryAfter) },
              close: true,
            },
          );
          return;
        }

        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(req, res, 415, { error: 'unsupported_media_type' }, { corsOrigin, close: true });
          return;
        }

        const bodyResult = await readBody(req, { maxBodyBytes: swlMaxBodyBytes, bodyTimeoutMs });
        if (!bodyResult.ok) {
          if (bodyResult.aborted) return;
          sendJson(
            req,
            res,
            bodyResult.status,
            { error: bodyResult.error },
            { corsOrigin, close: Boolean(bodyResult.close) },
          );
          return;
        }

        let rawText;
        try {
          rawText = utf8Decoder.decode(bodyResult.buf);
        } catch {
          sendJson(req, res, 400, { error: 'bad_request' }, { corsOrigin });
          return;
        }

        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          sendJson(req, res, 400, { error: 'bad_request' }, { corsOrigin });
          return;
        }

        const reply = swl.postRequest(parsed);
        const extraHeaders =
          reply.retryAfter !== undefined ? { 'Retry-After': String(reply.retryAfter) } : null;
        sendJson(req, res, reply.status, reply.body, { corsOrigin, extraHeaders });
        return;
      }

      if (pathname !== ENDPOINT_PATH) {
        sendJson(req, res, 404, { ok: false, error: 'not_found' }, { corsOrigin });
        return;
      }

      // Method check
      if (req.method === 'OPTIONS') {
        const headers = {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          Vary: 'Origin',
        };
        if (corsOrigin) {
          headers['Access-Control-Allow-Origin'] = corsOrigin;
          headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
          headers['Access-Control-Allow-Headers'] = 'Content-Type';
          headers['Access-Control-Max-Age'] = '86400';
        }
        res.writeHead(204, headers);
        res.end();
        return;
      }

      if (req.method !== 'POST') {
        sendJson(
          req,
          res,
          405,
          { ok: false, error: 'method_not_allowed' },
          { corsOrigin, extraHeaders: { Allow: 'POST, OPTIONS' } },
        );
        return;
      }

      // Address header from nginx (CONTRACT §5): missing or invalid IP => 400. Never logged or stored.
      const addr = normalizeAddr(req.headers['x-kbi-addr']);
      if (!addr) {
        sendJson(req, res, 400, { ok: false, error: 'bad_address' }, { corsOrigin, close: true });
        return;
      }

      // Daily limit counts EVERY POST that passes nginx, valid or not.
      const rate = limiter.consume(addr);
      if (!rate.allowed) {
        sendJson(
          req,
          res,
          429,
          { ok: false, error: 'rate_limited' },
          {
            corsOrigin,
            extraHeaders: { 'Retry-After': String(rate.retryAfter) },
            close: true,
          },
        );
        return;
      }

      // Content-Type check
      if (!isJsonContentType(req.headers['content-type'])) {
        sendJson(req, res, 415, { ok: false, error: 'unsupported_media_type' }, { corsOrigin, close: true });
        return;
      }

      // Streaming byte-counted body read with overall timeout.
      const bodyResult = await readBody(req, { maxBodyBytes, bodyTimeoutMs });
      if (!bodyResult.ok) {
        if (bodyResult.aborted) return;
        sendJson(
          req,
          res,
          bodyResult.status,
          { ok: false, error: bodyResult.error },
          { corsOrigin, close: Boolean(bodyResult.close) },
        );
        return;
      }

      let rawText;
      try {
        rawText = utf8Decoder.decode(bodyResult.buf);
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'invalid_json' }, { corsOrigin });
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'invalid_json' }, { corsOrigin });
        return;
      }

      const schema =
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && Object.hasOwn(parsed, 'schema')
          ? parsed.schema
          : null;

      if (schema === SWITCH_LIST_SCHEMA || schema === SWITCH_SHAPE_SCHEMA) {
        const checked = validateSwitchReport(parsed);
        if (!checked.ok) {
          sendJson(req, res, 400, { ok: false, error: checked.error }, { corsOrigin });
          return;
        }
        const stored = store.recordSwitch(checked.report);
        if (!stored.ok) {
          sendJson(req, res, 503, { ok: false, error: stored.error }, { corsOrigin });
          return;
        }
        sendJson(req, res, 200, { ok: true, known: stored.known }, { corsOrigin });
        return;
      }

      const checked = validateReport(parsed);
      if (!checked.ok) {
        sendJson(req, res, 400, { ok: false, error: checked.error }, { corsOrigin });
        return;
      }

      const stored = store.record(checked.report);
      if (!stored.ok) {
        sendJson(req, res, 503, { ok: false, error: stored.error }, { corsOrigin });
        return;
      }

      sendJson(req, res, 200, { ok: true, verdict: stored.verdict, known: stored.known }, { corsOrigin });
    } catch (err) {
      // Never log request body or client address.
      logger.error('kbi: internal error:', err?.code ?? err?.name ?? 'unknown');
      sendJson(
        req,
        res,
        500,
        isSwitchLists ? { error: 'internal_error' } : { ok: false, error: 'internal_error' },
        { close: true },
      );
    }
  });

  server.headersTimeout = headersTimeoutMs;
  server.requestTimeout = Math.max(requestTimeoutMs, bodyTimeoutMs + 2_000);
  server.keepAliveTimeout = 5_000;
  server.maxConnections = maxConnections;

  let closed = false;

  return {
    server,
    store,
    limiter,
    swlLimiter,
    swl,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          swl.start();
          resolve(server.address());
        });
      });
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      const swlClose = swl.close();
      return new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
        }, 5_000);
        forceTimer.unref();

        server.close(async () => {
          clearTimeout(forceTimer);
          try {
            await swlClose;
          } catch {
            // ignore close error
          }
          try {
            store.close();
          } catch {
            // ignore close error
          }
          resolve();
        });
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      });
    },
  };
}
