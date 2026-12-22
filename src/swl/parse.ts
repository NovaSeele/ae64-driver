// Strict parsers for bookmark `#swl=` payloads and pasted switch lists (bookmark JSON/URL, getAxisListV3, HAR).
import {
  DANGEROUS_KEYS,
  SWL_GROUP_MAX,
  SWL_KIND_MAX,
  SWL_LIST_SCHEMA,
  SWL_MAX_ROWS,
  SWL_MAX_STORE_KEYS,
  SWL_MAX_STORES,
  SWL_NAME_MAX,
  SWL_SHAPE_SCHEMA,
  SWL_STORE_KEY_MAX,
  SWL_TOKEN_MAX,
  cleanColor,
  cleanHost,
  cleanSwlText,
  isPlainObject,
  normalizeBoardHex,
  rowToTuple,
  u16OrZero,
  utf8ByteLength,
} from './types';
import type { ParsedSwl, ParsedSwlList, ParsedSwlShape, SwlRow } from './types';

export const SWL_RETURNED_MAX_BYTES = 64 * 1024;
export const SWL_PASTE_MAX_BYTES = 256 * 1024;
export const SWL_HAR_MAX_BYTES = 40 * 1024 * 1024;

const UNREADABLE: ParsedSwl = { kind: 'unreadable' };

const LIST_REQUIRED_KEYS = ['s', 'board', 'from', 'kind', 'rows'] as const;
const LIST_ALLOWED_KEYS: ReadonlySet<string> = new Set([...LIST_REQUIRED_KEYS, 't']);
const SHAPE_REQUIRED_KEYS = ['s', 'board', 'from', 'names'] as const;
const SHAPE_ALLOWED_KEYS: ReadonlySet<string> = new Set([...SHAPE_REQUIRED_KEYS, 't']);

function hasExactSchemaKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  allowed: ReadonlySet<string>,
): boolean {
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!allowed.has(k)) return false;
  }
  for (const req of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, req)) return false;
  }
  return true;
}

function parseTokenField(obj: Record<string, unknown>): string | null {
  if (!Object.prototype.hasOwnProperty.call(obj, 't')) return '';
  if (typeof obj.t !== 'string' || obj.t.length > SWL_TOKEN_MAX) return null;
  return obj.t;
}

function parseRawRow(item: unknown): SwlRow | null {
  if (!Array.isArray(item) || item.length !== 6) return null;
  const [id, rangeUm, coefficient, rawName, rawGroup, rawColor] = item as unknown[];
  if (typeof rawName !== 'string' || typeof rawGroup !== 'string' || typeof rawColor !== 'string') return null;
  return {
    id: u16OrZero(id),
    rangeUm: u16OrZero(rangeUm),
    coefficient: u16OrZero(coefficient),
    name: cleanSwlText(rawName, SWL_NAME_MAX),
    group: cleanSwlText(rawGroup, SWL_GROUP_MAX),
    color: cleanColor(rawColor),
  };
}

function parseNamesMap(rawNames: unknown): Record<string, string[]> | null {
  if (!isPlainObject(rawNames)) return null;
  const entries = Object.entries(rawNames);
  if (entries.length > SWL_MAX_STORES) return null;
  const out: Record<string, string[]> = Object.create(null);
  for (const [rawStore, rawFields] of entries) {
    if (DANGEROUS_KEYS.has(rawStore)) continue;
    const store = cleanSwlText(rawStore, SWL_STORE_KEY_MAX);
    if (!store || DANGEROUS_KEYS.has(store)) continue;
    if (!Array.isArray(rawFields) || rawFields.length > SWL_MAX_STORE_KEYS) return null;
    const fields: string[] = [];
    for (const f of rawFields) {
      if (typeof f !== 'string') return null;
      const cleaned = cleanSwlText(f, SWL_STORE_KEY_MAX);
      if (cleaned) fields.push(cleaned);
    }
    out[store] = fields;
  }
  return out;
}

function parseBookmarkObject(parsed: unknown): ParsedSwl {
  if (!isPlainObject(parsed)) return UNREADABLE;
  const schema = parsed.s;
  if (schema !== SWL_LIST_SCHEMA && schema !== SWL_SHAPE_SCHEMA) return UNREADABLE;

  const board = normalizeBoardHex(parsed.board);
  if (!board) return UNREADABLE;
  const from = cleanHost(parsed.from);
  if (from === null) return UNREADABLE;
  const token = parseTokenField(parsed);
  if (token === null) return UNREADABLE;

  if (schema === SWL_LIST_SCHEMA) {
    if (!hasExactSchemaKeys(parsed, LIST_REQUIRED_KEYS, LIST_ALLOWED_KEYS)) return UNREADABLE;
    if (typeof parsed.kind !== 'string') return UNREADABLE;
    const listKind = cleanSwlText(parsed.kind, SWL_KIND_MAX);
    if (!Array.isArray(parsed.rows) || parsed.rows.length === 0 || parsed.rows.length > SWL_MAX_ROWS) return UNREADABLE;
    const rows: SwlRow[] = [];
    for (const item of parsed.rows) {
      const row = parseRawRow(item);
      if (!row) return UNREADABLE;
      rows.push(row);
    }
    const result: ParsedSwlList = { kind: 'list', board, from, listKind, rows, token };
    return result;
  }

  if (!hasExactSchemaKeys(parsed, SHAPE_REQUIRED_KEYS, SHAPE_ALLOWED_KEYS)) return UNREADABLE;
  const names = parseNamesMap(parsed.names);
  if (!names) return UNREADABLE;
  const result: ParsedSwlShape = { kind: 'shape', board, from, names, token };
  return result;
}

/** Strictly parses the decoded JSON payload from `#swl=` (at most 64 KB). */
export function parseReturned(raw: string): ParsedSwl {
  if (typeof raw !== 'string' || raw.length === 0) return UNREADABLE;
  if (utf8ByteLength(raw) > SWL_RETURNED_MAX_BYTES) return UNREADABLE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return UNREADABLE;
  }
  return parseBookmarkObject(parsed);
}

/** Serialises a parsed list/shape in the bookmark JSON format without any token (for "Chép danh sách"). */
export function serializeForCopy(parsed: ParsedSwlList | ParsedSwlShape): string {
  if (parsed.kind === 'list') {
    return JSON.stringify({
      s: SWL_LIST_SCHEMA,
      board: parsed.board,
      from: parsed.from,
      kind: parsed.listKind,
      rows: parsed.rows.map(rowToTuple),
    });
  }
  return JSON.stringify({
    s: SWL_SHAPE_SCHEMA,
    board: parsed.board,
    from: parsed.from,
    names: parsed.names,
  });
}

// ---- Pasted getAxisListV3 response & HAR parsing ----

function parseAxisItem(item: unknown, groupHint: string): SwlRow | null {
  if (!isPlainObject(item)) return null;
  const details = Array.isArray(item.aixsDetail)
    ? item.aixsDetail
    : Array.isArray(item.axisDetail)
      ? item.axisDetail
      : null;
  if (!details || details.length === 0 || !isPlainObject(details[0])) return null;
  const a = details[0];
  // A record without these three fields is not a switch; one with odd numbers stays, but cannot be chosen.
  if (!('axis_id' in a) || !('axis_range_max' in a) || !('axis_coefficient' in a)) return null;
  const rawName = typeof item.axis_name === 'string' ? item.axis_name : '';
  const rawGroup =
    (typeof item.type_name_en === 'string' && item.type_name_en)
    || (typeof item.type_name === 'string' && item.type_name)
    || (typeof item.brand === 'string' && item.brand)
    || groupHint;
  const rawColor = typeof item.axis_color === 'string' ? item.axis_color : '';
  return {
    id: u16OrZero(a.axis_id),
    rangeUm: u16OrZero(a.axis_range_max),
    coefficient: u16OrZero(a.axis_coefficient),
    name: cleanSwlText(rawName, SWL_NAME_MAX),
    group: cleanSwlText(rawGroup, SWL_GROUP_MAX),
    color: cleanColor(rawColor),
  };
}

function parseFlatAxisArray(arr: unknown[], groupHint: string): SwlRow[] | null {
  if (arr.length === 0 || arr.length > SWL_MAX_ROWS) return null;
  const rows: SwlRow[] = [];
  for (const item of arr) {
    const row = parseAxisItem(item, groupHint);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function groupHintOf(obj: Record<string, unknown>, fallback: string): string {
  if (typeof obj.type_name_en === 'string' && obj.type_name_en) return obj.type_name_en;
  if (typeof obj.type_name === 'string' && obj.type_name) return obj.type_name;
  return fallback;
}

function extractGroupedAxisRows(arr: unknown[]): SwlRow[] | null {
  if (arr.length === 0 || arr.length > 64) return null;
  const merged: SwlRow[] = [];
  let matchedGroups = 0;
  for (const entry of arr) {
    if (!isPlainObject(entry)) return null;
    const hint = groupHintOf(entry, '');
    let subRows: SwlRow[] | null = null;
    for (const k of Object.keys(entry)) {
      const val = entry[k];
      if (Array.isArray(val) && val.length > 0) {
        const parsed = parseFlatAxisArray(val, hint);
        if (parsed) {
          subRows = parsed;
          break;
        }
      }
    }
    if (subRows) {
      matchedGroups += 1;
      for (const r of subRows) {
        merged.push(r);
        if (merged.length > SWL_MAX_ROWS) return null;
      }
    }
  }
  return matchedGroups > 0 && merged.length > 0 ? merged : null;
}

function extractAxisRowsFromValue(root: unknown): { rows: SwlRow[]; listKind: string } | null {
  let listKind = '';
  const candidates: SwlRow[][] = [];
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number, hint: string): void => {
    if (!node || typeof node !== 'object' || depth > 6 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      const flat = parseFlatAxisArray(node, hint);
      if (flat) {
        candidates.push(flat);
        return;
      }
      const grouped = extractGroupedAxisRows(node);
      if (grouped) {
        candidates.push(grouped);
        return;
      }
      return;
    }
    const obj = node as Record<string, unknown>;
    if (!listKind && typeof obj.isAxisStatus === 'string') {
      listKind = cleanSwlText(obj.isAxisStatus, SWL_KIND_MAX);
    }
    const nextHint = groupHintOf(obj, hint);
    for (const k of Object.keys(obj).slice(0, 64)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      walk(obj[k], depth + 1, nextHint);
    }
  };

  walk(root, 0, '');
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.length - a.length);
  return { rows: candidates[0], listKind };
}

function decodeBase64Utf8(b64: string): string | null {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function parseHarObject(har: Record<string, unknown>, connectedBoard: string | null): ParsedSwl {
  const log = har.log;
  if (!isPlainObject(log) || !Array.isArray(log.entries)) return UNREADABLE;

  // Pick the last matching getAxisList* entry; take ONLY its response body, board_id, and host.
  let chosenUrl: string | null = null;
  let chosenText: string | null = null;
  let chosenEncoding: string | null = null;

  for (let i = log.entries.length - 1; i >= 0; i--) {
    const entry = log.entries[i];
    if (!isPlainObject(entry)) continue;
    const req = entry.request;
    const res = entry.response;
    if (!isPlainObject(req) || !isPlainObject(res)) continue;
    if (typeof req.url !== 'string' || !/getAxisList/i.test(req.url)) continue;
    if (typeof res.status === 'number' && res.status !== 200) continue;
    const content = res.content;
    if (!isPlainObject(content) || typeof content.text !== 'string' || content.text.length === 0) continue;
    chosenUrl = req.url;
    chosenText = content.text;
    chosenEncoding = typeof content.encoding === 'string' ? content.encoding : null;
    break;
  }

  if (chosenUrl === null || chosenText === null) return UNREADABLE;

  const bodyText = chosenEncoding === 'base64' ? decodeBase64Utf8(chosenText) : chosenText;
  if (!bodyText || utf8ByteLength(bodyText) > SWL_PASTE_MAX_BYTES) return UNREADABLE;

  let bodyJson: unknown;
  try {
    bodyJson = JSON.parse(bodyText);
  } catch {
    return UNREADABLE;
  }

  const extracted = extractAxisRowsFromValue(bodyJson);
  if (!extracted) return UNREADABLE;

  const askedFor = /[?&]board_id=([0-9a-f]{8})\b/i.exec(chosenUrl)?.[1]?.toLowerCase() ?? null;
  const boardFromUrl = askedFor === '00000000' ? null : askedFor;
  let host = '';
  try {
    host = cleanHost(new URL(chosenUrl).host) ?? '';
  } catch {
    host = '';
  }

  if (boardFromUrl) {
    return {
      kind: 'list',
      board: boardFromUrl,
      from: host,
      listKind: extracted.listKind,
      rows: extracted.rows,
      token: '',
    };
  }
  return {
    kind: 'list',
    board: normalizeBoardHex(connectedBoard) ?? '',
    from: host,
    listKind: extracted.listKind,
    rows: extracted.rows,
    token: '',
    needsBoard: true,
  };
}

function tryExtractSwlHash(trimmed: string): string | null {
  const idx = trimmed.indexOf('#swl=');
  if (idx < 0) return null;
  const before = trimmed.slice(0, idx);
  // Only accept `#swl=...` or `http(s)://...#swl=...`
  if (before.length > 0 && !/^https?:\/\/[^\s#]+$/i.test(before)) return null;
  const encoded = trimmed.slice(idx + 5);
  if (!encoded || utf8ByteLength(encoded) > SWL_PASTE_MAX_BYTES) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/**
 * Parses pasted text:
 * 1) Bookmark result (raw bookmark JSON or `#swl=...` URL/hash)
 * 2) A copied `getAxisListV3` JSON response (carries `needsBoard: true` and uses `connectedBoard`)
 * 3) A whole HAR file (max 40 MB; extracts only the `getAxisList*` response body and its `board_id`, dropping everything else immediately).
 * Non-HAR inputs are limited to 256 KB.
 */
export function parsePasted(text: string, connectedBoard: string | null): ParsedSwl {
  if (typeof text !== 'string') return UNREADABLE;
  const trimmed = text.trim();
  if (!trimmed) return UNREADABLE;
  if (trimmed.length > SWL_HAR_MAX_BYTES) return UNREADABLE;

  // 1) Bookmark URL / `#swl=...` hash
  if (trimmed.startsWith('#swl=') || /^https?:\/\//i.test(trimmed)) {
    if (utf8ByteLength(trimmed) > SWL_PASTE_MAX_BYTES) return UNREADABLE;
    const decoded = tryExtractSwlHash(trimmed);
    return decoded === null ? UNREADABLE : parseReturned(decoded);
  }

  // Size gate before JSON.parse: only HAR may exceed 256 KB (up to 40 MB).
  const bytes = utf8ByteLength(trimmed);
  if (bytes > SWL_HAR_MAX_BYTES) return UNREADABLE;
  const maybeHar = trimmed.startsWith('{') && trimmed.includes('"log"') && trimmed.includes('"entries"');
  if (!maybeHar && bytes > SWL_PASTE_MAX_BYTES) return UNREADABLE;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return UNREADABLE;
  }

  // 3) HAR file
  if (isPlainObject(parsed) && isPlainObject(parsed.log) && Array.isArray(parsed.log.entries)) {
    return parseHarObject(parsed, connectedBoard);
  }

  // Not a HAR: enforce 256 KB limit.
  if (bytes > SWL_PASTE_MAX_BYTES) return UNREADABLE;

  // 1b) Raw bookmark JSON
  if (isPlainObject(parsed) && (parsed.s === SWL_LIST_SCHEMA || parsed.s === SWL_SHAPE_SCHEMA)) {
    return parseBookmarkObject(parsed);
  }

  // 2) Plain getAxisListV3 response
  const extracted = extractAxisRowsFromValue(parsed);
  if (!extracted) return UNREADABLE;
  return {
    kind: 'list',
    board: normalizeBoardHex(connectedBoard) ?? '',
    from: '',
    listKind: extracted.listKind,
    rows: extracted.rows,
    token: '',
    needsBoard: true,
  };
}
