// Sends switch lists/shapes to /api/keyboard-info (same address & fetch options as src/kbi/send.ts).
// Never includes the bookmark token or any serial number. Caps body at 32 KB (drops colours first, then groups).
// Sends equal content at most once per browser (hash persisted in localStorage only after HTTP 200 ok:true),
// and coalesces concurrent calls for the same content into one request.
import { KBI_ENDPOINT_PATH } from '../kbi/types';
import {
  PRODUCTION_ORIGIN,
  SWL_LIST_SCHEMA,
  SWL_SHAPE_SCHEMA,
  isPlainObject,
  normalizeBoardHex,
  utf8ByteLength,
} from './types';
import type { ParsedSwlList, ParsedSwlShape, SwlRowTuple } from './types';

export const SWL_SENT_KEY = 'ae64:switch-list-sent';
export const SWL_MAX_SEND_BYTES = 32_768;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_SENT_HASHES = 100;
const VID_PID_RE = /^[0-9a-f]{4}:[0-9a-f]{4}$/i;

/** The server takes host names only: no port, no IPv6 literal. */
function hostForServer(from: string): string {
  const host = from.replace(/:\d{1,5}$/, '');
  return /^[a-z0-9.-]+$/.test(host) ? host : '';
}

export interface SendSwitchOptions {
  app?: string;
  vidPid?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: Date;
}

export type SendSwitchResult =
  | { ok: true }
  | { ok: false; why: 'offline' | 'limit' | 'server' | 'timeout' };

export type SendableSwl = ParsedSwlList | ParsedSwlShape;

const inFlight = new Map<string, Promise<SendSwitchResult>>();
const sentInMemory = new Set<string>();

/** Same web/desktop endpoint rule as src/kbi/send.ts (desktop posts to production origin allowed by CSP). */
export function switchEndpointUrl(): string {
  return typeof __DESKTOP__ !== 'undefined' && __DESKTOP__
    ? `${PRODUCTION_ORIGIN}${KBI_ENDPOINT_PATH}`
    : KBI_ENDPOINT_PATH;
}

function resolveAppVersion(app?: string): string {
  const raw = typeof app === 'string' && app.length > 0
    ? app
    : typeof __APP_VERSION__ === 'string'
      ? __APP_VERSION__
      : '0.0.0';
  const cleaned = raw.replace(/[^0-9A-Za-z.+-]/g, '').slice(0, 64);
  return cleaned || '0.0.0';
}

function resolveSource(): 'web' | 'desktop' {
  return typeof __DESKTOP__ !== 'undefined' && __DESKTOP__ ? 'desktop' : 'web';
}

function normalizeVidPid(v: string | null | undefined): string | null {
  return typeof v === 'string' && VID_PID_RE.test(v) ? v.toLowerCase() : null;
}

// ---- Pure synchronous SHA-256 (FIPS 180-4) so double-click dedup has zero async race ----

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, '0')).join('');
}

// ---- Sent-hash persistence ----

function readSentHashes(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(SWL_SENT_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x));
  } catch {
    return [];
  }
}

function hasSentHash(hash: string): boolean {
  if (sentInMemory.has(hash)) return true;
  return readSentHashes().includes(hash);
}

function recordSentHash(hash: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      const prev = readSentHashes().filter((h) => h !== hash);
      prev.push(hash);
      const trimmed = prev.length > MAX_SENT_HASHES ? prev.slice(prev.length - MAX_SENT_HASHES) : prev;
      localStorage.setItem(SWL_SENT_KEY, JSON.stringify(trimmed));
      return;
    }
  } catch {
    // Storage unavailable; fall back to in-memory set for this page load only.
  }
  sentInMemory.add(hash);
}

function canonicalNames(names: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = Object.create(null);
  for (const store of Object.keys(names).sort()) {
    out[store] = [...names[store]];
  }
  return out;
}

/** Deterministic SHA-256 hex digest of the switch content (independent of timestamp/app). */
export function switchContentHash(parsed: SendableSwl): string {
  const board = normalizeBoardHex(parsed.board) ?? '';
  if (parsed.kind === 'list') {
    return sha256Hex(JSON.stringify({
      schema: SWL_LIST_SCHEMA,
      board,
      kind: parsed.listKind,
      from: parsed.from,
      rows: parsed.rows.map((r) => [r.id, r.rangeUm, r.coefficient, r.name, r.group, r.color]),
    }));
  }
  return sha256Hex(JSON.stringify({
    schema: SWL_SHAPE_SCHEMA,
    board,
    from: parsed.from,
    names: canonicalNames(parsed.names),
  }));
}

/** True if this exact switch content has already been accepted by the server in this browser. */
export function wasSwitchDataSent(parsed: SendableSwl): boolean {
  return hasSentHash(switchContentHash(parsed));
}

/**
 * Builds the JSON request body (never contains token or serial), capped at 32 KB:
 * for lists larger than 32 KB, drops colours first, then groups. Returns null if still over 32 KB or invalid board.
 */
export function buildSwitchPayload(parsed: SendableSwl, opts: SendSwitchOptions = {}): string | null {
  const board = normalizeBoardHex(parsed.board);
  if (!board) return null;

  const base = {
    app: resolveAppVersion(opts.app),
    source: resolveSource(),
    createdAt: (opts.now ?? new Date()).toISOString(),
    board,
    vidPid: normalizeVidPid(opts.vidPid),
    from: hostForServer(parsed.from),
  };

  if (parsed.kind === 'list') {
    const encodeRows = (mode: 'full' | 'noColor' | 'noGroup'): string => {
      const rows: SwlRowTuple[] = parsed.rows.map((r) => [
        r.id,
        r.rangeUm,
        r.coefficient,
        r.name,
        mode === 'noGroup' ? '' : r.group,
        mode === 'full' ? r.color : '',
      ]);
      return JSON.stringify({
        schema: SWL_LIST_SCHEMA,
        app: base.app,
        source: base.source,
        createdAt: base.createdAt,
        board: base.board,
        vidPid: base.vidPid,
        kind: parsed.listKind,
        from: base.from,
        rows,
      });
    };

    for (const mode of ['full', 'noColor', 'noGroup'] as const) {
      const json = encodeRows(mode);
      if (utf8ByteLength(json) <= SWL_MAX_SEND_BYTES) return json;
    }
    return null;
  }

  const names = canonicalNames(parsed.names);
  const full = JSON.stringify({
    schema: SWL_SHAPE_SCHEMA,
    app: base.app,
    source: base.source,
    createdAt: base.createdAt,
    board: base.board,
    vidPid: base.vidPid,
    kind: '',
    from: base.from,
    names,
  });
  if (utf8ByteLength(full) <= SWL_MAX_SEND_BYTES) return full;

  // Trim excess stores if a shape somehow exceeds 32 KB.
  const trimmed: Record<string, string[]> = Object.create(null);
  for (const store of Object.keys(names)) {
    trimmed[store] = names[store];
    const probe = JSON.stringify({
      schema: SWL_SHAPE_SCHEMA,
      app: base.app,
      source: base.source,
      createdAt: base.createdAt,
      board: base.board,
      vidPid: base.vidPid,
      kind: '',
      from: base.from,
      names: trimmed,
    });
    if (utf8ByteLength(probe) > SWL_MAX_SEND_BYTES) {
      delete trimmed[store];
      break;
    }
  }
  const finalJson = JSON.stringify({
    schema: SWL_SHAPE_SCHEMA,
    app: base.app,
    source: base.source,
    createdAt: base.createdAt,
    board: base.board,
    vidPid: base.vidPid,
    kind: '',
    from: base.from,
    names: trimmed,
  });
  return utf8ByteLength(finalJson) <= SWL_MAX_SEND_BYTES ? finalJson : null;
}

async function postJson(
  body: string,
  opts: { signal?: AbortSignal; timeoutMs?: number },
): Promise<SendSwitchResult> {
  if (opts.signal?.aborted) return { ok: false, why: 'offline' };

  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = (): void => {
    controller.abort();
  };
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const abortPromise = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

  try {
    const res = await Promise.race([
      fetch(switchEndpointUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      }),
      abortPromise,
    ]);

    if (res.status === 429) return { ok: false, why: 'limit' };
    if (res.status === 408 || res.status === 504) return { ok: false, why: 'timeout' };
    if (res.status !== 200) return { ok: false, why: 'server' };

    const text = await Promise.race([res.text(), abortPromise]);
    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch {
      return { ok: false, why: 'server' };
    }
    if (!isPlainObject(reply) || reply.ok !== true) {
      return { ok: false, why: 'server' };
    }
    return { ok: true };
  } catch {
    if (timedOut) return { ok: false, why: 'timeout' };
    return { ok: false, why: 'offline' };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Posts a parsed switch list or shape to `/api/keyboard-info`.
 * - Sends equal content at most once per browser (persisted in localStorage only after server OK).
 * - Concurrent calls for the same content share one in-flight request.
 */
export function sendSwitchData(
  parsed: SendableSwl,
  opts: SendSwitchOptions = {},
): Promise<SendSwitchResult> {
  const board = normalizeBoardHex(parsed.board);
  if (!board) return Promise.resolve({ ok: false, why: 'server' });

  const hash = switchContentHash(parsed);
  if (hasSentHash(hash)) return Promise.resolve({ ok: true });

  const existing = inFlight.get(hash);
  if (existing) return existing;

  const body = buildSwitchPayload(parsed, opts);
  if (!body) return Promise.resolve({ ok: false, why: 'server' });

  const req = postJson(body, { signal: opts.signal, timeoutMs: opts.timeoutMs })
    .then((result) => {
      if (result.ok) recordSentHash(hash);
      return result;
    })
    .finally(() => {
      if (inFlight.get(hash) === req) inFlight.delete(hash);
    });

  inFlight.set(hash, req);
  return req;
}
