// Strict request parsing and result cleaning for the switch-runner socket protocol (PLAN B).

export const MAX_REQUEST_BYTES = 4_096;
export const MAX_RESULT_BYTES = 256 * 1024;
export const MAX_ROWS = 400;
export const MAX_KIND_CHARS = 20;
export const MAX_FROM_CHARS = 60;
export const MAX_NAME_CHARS = 40;
export const MAX_GROUP_CHARS = 40;
export const MAX_COLOUR_CHARS = 20;

export const FAILURE_REASONS = Object.freeze([
  'bad_request',
  'busy',
  'maker_refused',
  'maker_has_none',
  'wrong_board',
  'timeout',
  'failed',
]);

export const JOB_FAILURE_REASONS = new Set([
  'maker_refused',
  'maker_has_none',
  'wrong_board',
  'timeout',
  'failed',
]);

export const FAIL_STAGES = Object.freeze([
  'temp',
  'spawn',
  'load',
  'launch',
  'open',
  'page',
  'result',
  'abort',
]);

export const FAIL_STAGE_SET = new Set(FAIL_STAGES);

// AE64 Max (0030000d) and AE64 Pro (0030000a): their switch list ships with the app.
export const REFUSED_BOARDS = Object.freeze(['0030000d', '0030000a']);
const REFUSED_BOARD_SET = new Set(REFUSED_BOARDS);

export const PROGRESS_PAGES = Object.freeze(['-', 'start', 'spare']);
export const PROGRESS_PAGE_SET = new Set(PROGRESS_PAGES);
export const MAX_PROGRESS_MS = 600_000;
export const MAX_PROGRESS_CLICKS = 99;

const HEX8_RE = /^[0-9a-f]{8}$/;
const REQUEST_KEYS = ['board', 'vidPid'];
const OK_RESULT_KEYS = ['ok', 'kind', 'from', 'rows'];
const FAIL_RESULT_KEYS = ['ok', 'reason'];
const PROGRESS_KEYS = ['page', 'clicks', 'start', 'spare'];

function isPlainObjectWithExactKeys(val, expected) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  if (Object.getPrototypeOf(val) !== Object.prototype) return false;
  const keys = Object.keys(val);
  if (keys.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (!Object.hasOwn(val, expected[i])) return false;
  }
  return true;
}

/**
 * Parse one newline-terminated (or single-line) JSON request up to 4 KB.
 * Returns `{ ok: true, request }` or `{ ok: false, reason: 'bad_request' }`.
 */
export function parseRequest(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'bad_request' };
  if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST_BYTES) return { ok: false, reason: 'bad_request' };

  const line = text.endsWith('\r\n')
    ? text.slice(0, -2)
    : text.endsWith('\n')
      ? text.slice(0, -1)
      : text;
  if (line.length === 0 || line.includes('\n') || line.includes('\r')) {
    return { ok: false, reason: 'bad_request' };
  }

  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'bad_request' };
  }

  if (!isPlainObjectWithExactKeys(parsed, REQUEST_KEYS)) {
    return { ok: false, reason: 'bad_request' };
  }

  const { board, vidPid } = parsed;
  if (typeof board !== 'string' || !HEX8_RE.test(board) || board === '00000000' || REFUSED_BOARD_SET.has(board)) {
    return { ok: false, reason: 'bad_request' };
  }
  if (typeof vidPid !== 'string' || !HEX8_RE.test(vidPid)) {
    return { ok: false, reason: 'bad_request' };
  }

  return { ok: true, request: { board, vidPid } };
}

/**
 * Strictly validate and rebuild a job result before returning it to the caller.
 * Any unexpected shape, out-of-range value, extra key, or > 256 KB JSON becomes `{ ok: false, reason: 'failed' }`.
 */
export function cleanResult(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'failed' };
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return { ok: false, reason: 'failed' };
  }

  if (value.ok === false) {
    if (!isPlainObjectWithExactKeys(value, FAIL_RESULT_KEYS)) {
      return { ok: false, reason: 'failed' };
    }
    if (typeof value.reason !== 'string' || !JOB_FAILURE_REASONS.has(value.reason)) {
      return { ok: false, reason: 'failed' };
    }
    return { ok: false, reason: value.reason };
  }

  if (value.ok === true) {
    if (!isPlainObjectWithExactKeys(value, OK_RESULT_KEYS)) {
      return { ok: false, reason: 'failed' };
    }
    const { kind, from, rows } = value;
    if (typeof kind !== 'string' || kind.length > MAX_KIND_CHARS) {
      return { ok: false, reason: 'failed' };
    }
    if (typeof from !== 'string' || from.length > MAX_FROM_CHARS) {
      return { ok: false, reason: 'failed' };
    }
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_ROWS) {
      return { ok: false, reason: 'failed' };
    }

    const cleanRows = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!Array.isArray(r) || r.length !== 6) return { ok: false, reason: 'failed' };
      if (
        typeof r[0] !== 'number' || !Number.isFinite(r[0]) ||
        typeof r[1] !== 'number' || !Number.isFinite(r[1]) ||
        typeof r[2] !== 'number' || !Number.isFinite(r[2])
      ) {
        return { ok: false, reason: 'failed' };
      }
      if (
        typeof r[3] !== 'string' || r[3].length > MAX_NAME_CHARS ||
        typeof r[4] !== 'string' || r[4].length > MAX_GROUP_CHARS ||
        typeof r[5] !== 'string' || r[5].length > MAX_COLOUR_CHARS
      ) {
        return { ok: false, reason: 'failed' };
      }
      cleanRows.push([
        r[0] === 0 ? 0 : r[0],
        r[1] === 0 ? 0 : r[1],
        r[2] === 0 ? 0 : r[2],
        r[3],
        r[4],
        r[5],
      ]);
    }

    const cleaned = { ok: true, kind, from, rows: cleanRows };
    if (Buffer.byteLength(JSON.stringify(cleaned), 'utf8') > MAX_RESULT_BYTES) {
      return { ok: false, reason: 'failed' };
    }
    return cleaned;
  }

  return { ok: false, reason: 'failed' };
}

function cleanMsTriple(value) {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const out = [];
  for (let i = 0; i < 3; i++) {
    const v = value[i];
    if (v === null) {
      out.push(null);
    } else if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_PROGRESS_MS) {
      out.push(v === 0 ? 0 : v);
    } else {
      return null;
    }
  }
  return out;
}

/**
 * Strictly validate and rebuild a progress snapshot sent by a job child over IPC.
 * Returns a clean copy or `null` if any field is invalid.
 */
export function cleanProgress(value) {
  if (!isPlainObjectWithExactKeys(value, PROGRESS_KEYS)) return null;
  const { page, clicks, start, spare } = value;
  if (typeof page !== 'string' || !PROGRESS_PAGE_SET.has(page)) return null;
  if (typeof clicks !== 'number' || !Number.isInteger(clicks) || clicks < 0 || clicks > MAX_PROGRESS_CLICKS) {
    return null;
  }
  const cleanStart = cleanMsTriple(start);
  if (!cleanStart) return null;
  let cleanSpare = null;
  if (spare !== null) {
    cleanSpare = cleanMsTriple(spare);
    if (!cleanSpare) return null;
  }
  return {
    page,
    clicks: clicks === 0 ? 0 : clicks,
    start: cleanStart,
    spare: cleanSpare,
  };
}

/**
 * Format a cleaned progress snapshot for the `swr: end` journal line.
 */
export function formatProgress(progress) {
  if (!progress) return '';
  const fmt = (triple) => triple.map((v) => (v === null ? '-' : String(v))).join(',');
  let out = `page=${progress.page} clicks=${progress.clicks} start=${fmt(progress.start)}`;
  if (progress.spare !== null) {
    out += ` spare=${fmt(progress.spare)}`;
  }
  return out;
}
