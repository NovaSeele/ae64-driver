// Strict request parsing and result cleaning for the switch-runner socket protocol (PLAN B).

export const MAX_REQUEST_BYTES = 4_096;
export const MAX_RESULT_BYTES = 256 * 1024;
export const MAX_AXIS_LIST = 60;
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

const HEX8_RE = /^[0-9a-f]{8}$/;
const REQUEST_KEYS = ['board', 'vidPid', 'axisList'];
const OK_RESULT_KEYS = ['ok', 'kind', 'from', 'rows'];
const FAIL_RESULT_KEYS = ['ok', 'reason'];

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

  const { board, vidPid, axisList } = parsed;
  if (typeof board !== 'string' || !HEX8_RE.test(board) || board === '00000000') {
    return { ok: false, reason: 'bad_request' };
  }
  if (typeof vidPid !== 'string' || !HEX8_RE.test(vidPid)) {
    return { ok: false, reason: 'bad_request' };
  }

  let cleanAxis = null;
  if (axisList !== null) {
    if (!Array.isArray(axisList) || axisList.length > MAX_AXIS_LIST) {
      return { ok: false, reason: 'bad_request' };
    }
    cleanAxis = [];
    for (let i = 0; i < axisList.length; i++) {
      const n = axisList[i];
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 255) {
        return { ok: false, reason: 'bad_request' };
      }
      cleanAxis.push(n === 0 ? 0 : n);
    }
  }

  return { ok: true, request: { board, vidPid, axisList: cleanAxis } };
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
