// Pure client for EverDriver's server switch-list API (/api/switch-lists) — no Vue, no Pinia, no HID.
// Sends only board id and USB vidPid (8 hex digits); never serial, name, app version, or settings.
import { PLATFORM_VENDOR_IDS, VENDOR_ID } from '../protocol/constants';
import { acceptsImport, usableRowCount } from './rows';
import {
  PRODUCTION_ORIGIN,
  SWL_GROUP_MAX,
  SWL_KIND_MAX,
  SWL_LIST_SCHEMA,
  SWL_MAX_ROWS,
  SWL_NAME_MAX,
  cleanColor,
  cleanHost,
  cleanSwlText,
  isPlainObject,
  isWholeNonNeg,
  normalizeBoardHex,
  utf8ByteLength,
} from './types';
import type { SwlRow } from './types';

export const SWL_SERVER_PATH = '/api/switch-lists';
export const SWL_REQUEST_SCHEMA = 'everdriver.switch-list-request/1';
export const SWL_SERVER_TIMEOUT_MS = 10_000;
const SWL_SERVER_MAX_BYTES = 256 * 1024;

const KEY_RE = /^([0-9a-f]{8})-([0-9a-f]{8})$/;
const VID_PID_8_RE = /^[0-9a-f]{8}$/i;
const LIST_RESPONSE_KEYS = ['schema', 'board', 'vidPid', 'kind', 'from', 'fetchedAt', 'rows'] as const;

export interface SwitchListTarget {
  board: string;
  vidPid: string;
  key: string;
}

export interface ServerSwitchList {
  board: string;
  vidPid: string;
  from: string;
  listKind: string;
  fetchedAt: string;
  rows: SwlRow[];
}

export type ServerLastReason = null | 'failed' | 'maker_has_none';

export type ServerListAnswer =
  | { kind: 'list'; list: ServerSwitchList }
  | { kind: 'wait'; state: 'queued' | 'running' }
  | { kind: 'none'; last: ServerLastReason }
  | { kind: 'failed'; why: 'network' | 'bad' };

export interface ServerFetchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Relative on the web, production origin on desktop (same rule as src/swl/send.ts). */
export function switchListsUrl(): string {
  return typeof __DESKTOP__ !== 'undefined' && __DESKTOP__
    ? `${PRODUCTION_ORIGIN}${SWL_SERVER_PATH}`
    : SWL_SERVER_PATH;
}

/**
 * Computes the server switch-list target (`board`, 8-hex `vidPid`, `<board>-<vid><pid>` key) if the board
 * and USB identity are accepted by contract OBL §1, else null:
 * - non-AE64 (`acceptsImport(board)`), valid non-sentinel 8-hex board
 * - `vendorId` in `PLATFORM_VENDOR_IDS`
 * - for vendor `1CA6`, PID `HHLL` must match board `00HH00LL`.
 */
export function serverListTarget(input: {
  board: string | null | undefined;
  vendorId: number | null | undefined;
  productId: number | null | undefined;
}): SwitchListTarget | null {
  const board = normalizeBoardHex(input.board);
  if (!board || board === '00000000' || board === 'ffffffff') return null;
  if (!acceptsImport(board)) return null;

  const { vendorId, productId } = input;
  if (
    typeof vendorId !== 'number' || !Number.isInteger(vendorId) || vendorId < 0 || vendorId > 0xffff
    || typeof productId !== 'number' || !Number.isInteger(productId) || productId < 0 || productId > 0xffff
  ) {
    return null;
  }
  if (!PLATFORM_VENDOR_IDS.includes(vendorId)) return null;

  const vidHex = vendorId.toString(16).padStart(4, '0');
  const pidHex = productId.toString(16).padStart(4, '0');
  if (vendorId === VENDOR_ID) {
    const expectedBoard = `00${pidHex.slice(0, 2)}00${pidHex.slice(2, 4)}`;
    if (board !== expectedBoard) return null;
  }

  const vidPid = `${vidHex}${pidHex}`;
  return { board, vidPid, key: `${board}-${vidPid}` };
}

function hasExactKeys(obj: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== expected.length) return false;
  for (const k of expected) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  }
  return true;
}

function parseServerRow(item: unknown): SwlRow | null {
  if (!Array.isArray(item) || item.length !== 6) return null;
  const [id, rangeUm, coefficient, rawName, rawGroup, rawColor] = item as unknown[];
  if (!isWholeNonNeg(id, 0xffff) || !isWholeNonNeg(rangeUm, 0xffff) || !isWholeNonNeg(coefficient, 0xffff)) {
    return null;
  }
  if (typeof rawName !== 'string' || typeof rawGroup !== 'string' || typeof rawColor !== 'string') return null;
  return {
    id: id + 0,
    rangeUm: rangeUm + 0,
    coefficient: coefficient + 0,
    name: cleanSwlText(rawName, SWL_NAME_MAX),
    group: cleanSwlText(rawGroup, SWL_GROUP_MAX),
    color: cleanColor(rawColor),
  };
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text || utf8ByteLength(text) > SWL_SERVER_MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isPlainObject(parsed) ? parsed : null;
}

function parseServerList(text: string, expectedBoard: string, expectedVidPid: string): ServerListAnswer {
  const obj = parseJsonObject(text);
  if (!obj || !hasExactKeys(obj, LIST_RESPONSE_KEYS)) return { kind: 'failed', why: 'bad' };
  if (obj.schema !== SWL_LIST_SCHEMA) return { kind: 'failed', why: 'bad' };

  const board = normalizeBoardHex(obj.board);
  if (!board || board !== expectedBoard) return { kind: 'failed', why: 'bad' };

  if (typeof obj.vidPid !== 'string' || !VID_PID_8_RE.test(obj.vidPid) || obj.vidPid.toLowerCase() !== expectedVidPid) {
    return { kind: 'failed', why: 'bad' };
  }

  if (typeof obj.kind !== 'string') return { kind: 'failed', why: 'bad' };
  const listKind = cleanSwlText(obj.kind, SWL_KIND_MAX);

  if (typeof obj.from !== 'string') return { kind: 'failed', why: 'bad' };
  const from = obj.from === '' ? '' : cleanHost(obj.from);
  if (from === null) return { kind: 'failed', why: 'bad' };

  if (typeof obj.fetchedAt !== 'string' || obj.fetchedAt.length === 0 || obj.fetchedAt.length > 64 || Number.isNaN(Date.parse(obj.fetchedAt))) {
    return { kind: 'failed', why: 'bad' };
  }

  if (!Array.isArray(obj.rows) || obj.rows.length === 0 || obj.rows.length > SWL_MAX_ROWS) {
    return { kind: 'failed', why: 'bad' };
  }

  const rows: SwlRow[] = [];
  for (const item of obj.rows) {
    const row = parseServerRow(item);
    if (!row) return { kind: 'failed', why: 'bad' };
    rows.push(row);
  }

  if (usableRowCount(rows, listKind) === 0) {
    return { kind: 'failed', why: 'bad' };
  }

  return {
    kind: 'list',
    list: {
      board,
      vidPid: expectedVidPid,
      from,
      listKind,
      fetchedAt: obj.fetchedAt,
      rows,
    },
  };
}

function parseWaitBody(text: string): ServerListAnswer {
  const obj = parseJsonObject(text);
  if (!obj || (obj.state !== 'queued' && obj.state !== 'running')) {
    return { kind: 'failed', why: 'bad' };
  }
  return { kind: 'wait', state: obj.state };
}

function parseNotFoundBody(text: string): ServerListAnswer {
  const obj = parseJsonObject(text);
  if (
    !obj
    || obj.error !== 'no_list'
    || (obj.last !== null && obj.last !== 'failed' && obj.last !== 'maker_has_none')
  ) {
    return { kind: 'failed', why: 'bad' };
  }
  return { kind: 'none', last: obj.last };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  opts: ServerFetchOptions,
): Promise<{ ok: true; status: number; text: string } | { ok: false }> {
  if (opts.signal?.aborted) return { ok: false };

  const controller = new AbortController();
  const onCallerAbort = (): void => {
    controller.abort();
  };
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const timeoutMs = opts.timeoutMs ?? SWL_SERVER_TIMEOUT_MS;
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  const abortPromise = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

  try {
    const res = await Promise.race([
      fetch(url, { ...init, signal: controller.signal }),
      abortPromise,
    ]);
    const text = await Promise.race([res.text(), abortPromise]);
    return { ok: true, status: res.status, text };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
}

/** GET /api/switch-lists/<key>. May use the browser HTTP cache for 200 responses. */
export async function getServerList(
  key: string,
  opts: ServerFetchOptions = {},
): Promise<ServerListAnswer> {
  const m = KEY_RE.exec(key);
  if (!m) return { kind: 'failed', why: 'bad' };
  const [, expectedBoard, expectedVidPid] = m;

  const res = await fetchWithTimeout(
    `${switchListsUrl()}/${key}`,
    {
      method: 'GET',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
    },
    opts,
  );
  if (!res.ok) return { kind: 'failed', why: 'network' };
  if (res.status === 200) return parseServerList(res.text, expectedBoard, expectedVidPid);
  if (res.status === 202) return parseWaitBody(res.text);
  if (res.status === 404) return parseNotFoundBody(res.text);
  // 429 comes from nginx when many requests share one address: the poll goes on.
  if (res.status === 408 || res.status === 429 || res.status >= 500) return { kind: 'failed', why: 'network' };
  return { kind: 'failed', why: 'bad' };
}

/** POST /api/switch-lists with exact `{ schema, board, vidPid }` body (no-store). */
export async function askServerList(
  board: string,
  vidPid: string,
  opts: ServerFetchOptions = {},
): Promise<ServerListAnswer> {
  const normBoard = normalizeBoardHex(board);
  if (!normBoard || !VID_PID_8_RE.test(vidPid)) return { kind: 'failed', why: 'bad' };
  const normVidPid = vidPid.toLowerCase();

  const body = JSON.stringify({
    schema: SWL_REQUEST_SCHEMA,
    board: normBoard,
    vidPid: normVidPid,
  });

  const res = await fetchWithTimeout(
    switchListsUrl(),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
    },
    opts,
  );
  if (!res.ok) return { kind: 'failed', why: 'network' };
  if (res.status === 200) return parseServerList(res.text, normBoard, normVidPid);
  if (res.status === 202) return parseWaitBody(res.text);
  if (res.status === 429) {
    const obj = parseJsonObject(res.text);
    if (obj && (obj.last === 'maker_has_none' || obj.error === 'maker_has_none')) {
      return { kind: 'none', last: 'maker_has_none' };
    }
    return { kind: 'failed', why: 'bad' };
  }
  return { kind: 'failed', why: 'bad' };
}
