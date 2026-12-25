// Whole-keyboard travel presets and EVD1 share-code codec (QOL-2 §5).
// Pure module: no Vue, no Pinia, no store, no i18n. Results are structured codes.
// Never stores, encodes or writes switch, range, coefficient or calibration fields.
import type { Performance, PhysicalKey, SupportLevel } from '../protocol';
import { cleanText } from '../data/textFold';

export const BOARD_PRESETS_KEY = 'ae64.perf.boardPresets';
export const BOARD_PRESET_MAX = 12;
export const BOARD_PRESET_NAME_MAX = 24;
export const BOARD_PRESET_NAME_MAX_BYTES = 72;
export const BOARD_PRESET_SETS_MAX = 128;
export const BOARD_PRESET_KEYS_MAX = 128;
export const SHARE_CODE_MAX_CHARS = 6000;
export const SHARE_CODE_VERSION = 1;
export const SHARE_CODE_PREFIX = `EVD${SHARE_CODE_VERSION}-`;

/** Maximum stored JSON size accepted by parseBoardPresets (bytes/UTF-16 chars). */
const STORAGE_MAX_CHARS = 256 * 1024;
const ID_MAX_LEN = 40;

/** Distance bounds in µm matching LIMITS (0.001..10 mm actuation, 0.001..2 mm RT, 0..1 mm deadzone). */
const ACT_MIN_UM = 1;
const ACT_MAX_UM = 10_000;
const RT_MIN_UM = 1;
const RT_MAX_UM = 2_000;
const DEAD_MAX_UM = 1_000;

/** Hardware coordinate bounds (firmware rows 0–5, columns 0–20). */
const ROW_MAX = 5;
const COL_MAX = 20;

/** Plain HID keyboard usages matched across different keyboard layouts (QOL-2 §5.1). */
export const PLAIN_HID_MIN = 0x04;
export const PLAIN_HID_MAX = 0xe7;

/** Minimum valid EVD1 payload size: 1 fmt + 1 layout + 1+1 name + 1+11 set + 1+5 key + 4 CRC = 26 bytes. */
const MIN_PAYLOAD_BYTES = 26;

export type BoardPresetLayout = 'ae64' | 'other';

export interface BoardPresetSet {
  /** 0 Standard, 1 Rapid Trigger. */
  mode: 0 | 1;
  /** Rapid Trigger only: true = continuous (firmware mode 1), false = mode 2. Always false when mode === 0. */
  continuous: boolean;
  /** mm (0.001..10). */
  actuation: number;
  /** mm (0.001..2 when RT; 0..2 when Standard). */
  rtPress: number;
  /** mm (0.001..2 when RT; 0..2 when Standard). */
  rtRelease: number;
  /** mm (0..1). */
  deadTop: number;
  /** mm (0..1). */
  deadBottom: number;
}

export interface BoardPresetKey {
  row: number;
  col: number;
  /** Layer-0 (Main) keycode u16. 0 when unread or empty. */
  code: number;
  /** Index into `sets`. */
  set: number;
}

export interface BoardPresetData {
  layout: BoardPresetLayout;
  sets: BoardPresetSet[];
  keys: BoardPresetKey[];
}

export interface BoardPreset extends BoardPresetData {
  id: string;
  name: string;
}

export type BoardPresetDraft = Omit<BoardPreset, 'id'>;

export interface BoardPresetsStorage {
  v: 1;
  items: BoardPreset[];
}

export type StorageParseError = 'size' | 'json' | 'shape' | 'item';
export type ParseBoardPresetsResult =
  | { ok: true; data: BoardPresetsStorage }
  | { ok: false; error: StorageParseError };

export type DecodeBoardPresetError = 'bad' | 'newer';
export type DecodeBoardPresetResult =
  | { ok: true; preset: BoardPresetDraft }
  | { ok: false; error: DecodeBoardPresetError };

export interface BoardPresetMatchKey {
  id: number;
  set: BoardPresetSet;
}

export interface BoardPresetMatchResult {
  /** False when matching needs layer 0 and layer 0 is not ready yet (never guesses). */
  ready: boolean;
  /** How matching was performed: by physical (row, col) on AE64↔AE64, or by Main-layer HID code otherwise. */
  by: 'pos' | 'code';
  matched: BoardPresetMatchKey[];
  /** Number of preset keys that had no partner on this keyboard. */
  unmatched: number;
}

const EMPTY_SET: ReadonlySet<number> = new Set();

/** Extra bidi/invisible markers stripped alongside cleanText's C0/C1/DEL/bidi controls. */
const EXTRA_UNSAFE_RE = /[\u061c\ufeff]/g;

/** Clean a preset name: NFC, control & bidi-override characters removed, trimmed, capped to 24 code units without splitting surrogates. */
export function cleanBoardPresetName(raw: string): string {
  const cleaned = cleanText(raw.replace(EXTRA_UNSAFE_RE, ''));
  if (cleaned.length <= BOARD_PRESET_NAME_MAX) return cleaned;
  let cut = cleaned.slice(0, BOARD_PRESET_NAME_MAX);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

/** Case-insensitive comparison key for detecting same-name replacement or rename collisions. */
export function boardPresetNameKey(name: string): string {
  return cleanBoardPresetName(name).toLowerCase();
}

/** Layout tag of the connected keyboard: 'ae64' for AE64 family, 'other' for all other keyboards. */
export function boardLayoutOf(support: SupportLevel | undefined, isAe64Board = false): BoardPresetLayout {
  if (support === 'ae64' || support === 'ae64-unlisted') return 'ae64';
  if (support === undefined && isAe64Board) return 'ae64';
  return 'other';
}

/** True when `code` is a plain HID keyboard usage (0x04–0xE7) eligible for cross-layout matching. */
export function isPlainHidCode(code: number): boolean {
  return Number.isInteger(code) && code >= PLAIN_HID_MIN && code <= PLAIN_HID_MAX;
}

/** True once the whole layer 0 of the active profile has been read (mirrors proPresets.isLayer0Ready without store imports). */
export function isBoardLayer0Ready(
  keys: readonly Pick<PhysicalKey, 'id'>[],
  layer0: readonly number[],
  unread: ReadonlySet<number> = EMPTY_SET,
): boolean {
  return keys.length > 0 && layer0.length === keys.length && unread.size === 0 && layer0.some((c) => c !== 0);
}

/** True when applying `presetLayout` onto `boardLayout` requires layer 0 (everything except AE64 ↔ AE64). */
export function needsLayer0ForMatch(presetLayout: BoardPresetLayout, boardLayout: BoardPresetLayout): boolean {
  return !(presetLayout === 'ae64' && boardLayout === 'ae64');
}

// ------------------------------------------------------------------ CRC-32 (IEEE 802.3)

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let b = 0; b < 8; b++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    table[i] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3: reflected polynomial 0xEDB88320, init and final XOR 0xFFFFFFFF). */
export function crc32(bytes: ArrayLike<number>, length = bytes.length): number {
  let crc = 0xffffffff;
  for (let i = 0; i < length; i++) {
    crc = CRC32_TABLE[(crc ^ (bytes[i] & 0xff)) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------------ Strict base64url (no padding)

const B64_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_DEC: Int8Array = (() => {
  const t = new Int8Array(128);
  t.fill(-1);
  for (let i = 0; i < B64_ALPHA.length; i++) t[B64_ALPHA.charCodeAt(i)] = i;
  return t;
})();

function encodeBase64Url(bytes: Uint8Array): string {
  const len = bytes.length;
  let out = '';
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_ALPHA[(n >>> 18) & 63]
      + B64_ALPHA[(n >>> 12) & 63]
      + B64_ALPHA[(n >>> 6) & 63]
      + B64_ALPHA[n & 63];
  }
  const rem = len - i;
  if (rem === 1) {
    const b0 = bytes[i];
    out += B64_ALPHA[b0 >>> 2] + B64_ALPHA[(b0 & 0x03) << 4];
  } else if (rem === 2) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    out += B64_ALPHA[b0 >>> 2]
      + B64_ALPHA[((b0 & 0x03) << 4) | (b1 >>> 4)]
      + B64_ALPHA[(b1 & 0x0f) << 2];
  }
  return out;
}

/**
 * Decodes unpadded RFC 4648 base64url strictly: rejects any non-alphabet char (including '=', '+', '/', whitespace),
 * invalid length (len === 0 or len % 4 === 1), and non-zero trailing bits in the final quantum.
 */
function decodeBase64UrlStrict(s: string): Uint8Array | null {
  const len = s.length;
  const rem = len & 3;
  if (len === 0 || rem === 1) return null;

  const fullQuanta = len >>> 2;
  const out = new Uint8Array(fullQuanta * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0));
  let o = 0;
  let i = 0;

  const val = (idx: number): number => {
    const cc = s.charCodeAt(idx);
    return cc < 128 ? B64_DEC[cc] : -1;
  };

  for (let q = 0; q < fullQuanta; q++) {
    const v0 = val(i++);
    const v1 = val(i++);
    const v2 = val(i++);
    const v3 = val(i++);
    if ((v0 | v1 | v2 | v3) < 0) return null;
    out[o++] = (v0 << 2) | (v1 >>> 4);
    out[o++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
    out[o++] = ((v2 & 0x03) << 6) | v3;
  }

  if (rem === 2) {
    const v0 = val(i++);
    const v1 = val(i++);
    if ((v0 | v1) < 0 || (v1 & 0x0f) !== 0) return null;
    out[o++] = (v0 << 2) | (v1 >>> 4);
  } else if (rem === 3) {
    const v0 = val(i++);
    const v1 = val(i++);
    const v2 = val(i++);
    if ((v0 | v1 | v2) < 0 || (v2 & 0x03) !== 0) return null;
    out[o++] = (v0 << 2) | (v1 >>> 4);
    out[o++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
  }

  return out;
}

// ------------------------------------------------------------------ Shared validation helpers

const SET_KEYS = ['mode', 'continuous', 'actuation', 'rtPress', 'rtRelease', 'deadTop', 'deadBottom'] as const;
const KEY_KEYS = ['row', 'col', 'code', 'set'] as const;
const ITEM_KEYS = ['id', 'name', 'layout', 'sets', 'keys'] as const;
const STORAGE_KEYS = ['v', 'items'] as const;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const exactKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => {
  const ks = Object.keys(o);
  return ks.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
};

function mmToExactUm(v: unknown, minUm: number, maxUm: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const um = Math.round(v * 1000);
  if (um < minUm || um > maxUm) return null;
  if (um / 1000 !== v) return null;
  return um;
}

function validateSet(raw: unknown): BoardPresetSet | null {
  if (!isPlain(raw) || !exactKeys(raw, SET_KEYS)) return null;
  if (raw.mode !== 0 && raw.mode !== 1) return null;
  if (typeof raw.continuous !== 'boolean') return null;
  if (raw.mode === 0 && raw.continuous) return null;
  const actUm = mmToExactUm(raw.actuation, ACT_MIN_UM, ACT_MAX_UM);
  const rtMin = raw.mode === 1 ? RT_MIN_UM : 0;
  const rtPressUm = mmToExactUm(raw.rtPress, rtMin, RT_MAX_UM);
  const rtReleaseUm = mmToExactUm(raw.rtRelease, rtMin, RT_MAX_UM);
  const deadTopUm = mmToExactUm(raw.deadTop, 0, DEAD_MAX_UM);
  const deadBottomUm = mmToExactUm(raw.deadBottom, 0, DEAD_MAX_UM);
  if (actUm === null || rtPressUm === null || rtReleaseUm === null || deadTopUm === null || deadBottomUm === null) {
    return null;
  }
  return {
    mode: raw.mode,
    continuous: raw.continuous,
    actuation: actUm / 1000,
    rtPress: rtPressUm / 1000,
    rtRelease: rtReleaseUm / 1000,
    deadTop: deadTopUm / 1000,
    deadBottom: deadBottomUm / 1000,
  };
}

function validateKey(raw: unknown, setCount: number): BoardPresetKey | null {
  if (!isPlain(raw) || !exactKeys(raw, KEY_KEYS)) return null;
  const { row, col, code, set } = raw;
  if (!Number.isInteger(row) || (row as number) < 0 || (row as number) > ROW_MAX) return null;
  if (!Number.isInteger(col) || (col as number) < 0 || (col as number) > COL_MAX) return null;
  if (!Number.isInteger(code) || (code as number) < 0 || (code as number) > 0xffff) return null;
  if (!Number.isInteger(set) || (set as number) < 0 || (set as number) >= setCount) return null;
  return { row: row as number, col: col as number, code: code as number, set: set as number };
}

/** Strictly validates a `BoardPresetData` payload (sets, keys, ranges, no duplicate (row, col), no extra fields). */
export function validateBoardPresetData(raw: unknown): BoardPresetData | null {
  if (!isPlain(raw)) return null;
  if (raw.layout !== 'ae64' && raw.layout !== 'other') return null;
  if (!Array.isArray(raw.sets) || raw.sets.length < 1 || raw.sets.length > BOARD_PRESET_SETS_MAX) return null;
  if (!Array.isArray(raw.keys) || raw.keys.length < 1 || raw.keys.length > BOARD_PRESET_KEYS_MAX) return null;

  const sets: BoardPresetSet[] = [];
  for (const s of raw.sets) {
    const valid = validateSet(s);
    if (!valid) return null;
    sets.push(valid);
  }

  const keys: BoardPresetKey[] = [];
  const seenPos = new Set<number>();
  for (const k of raw.keys) {
    const valid = validateKey(k, sets.length);
    if (!valid) return null;
    const pos = (valid.row << 8) | valid.col;
    if (seenPos.has(pos)) return null;
    seenPos.add(pos);
    keys.push(valid);
  }

  return { layout: raw.layout, sets, keys };
}

function validateItem(raw: unknown): BoardPreset | null {
  if (!isPlain(raw) || !exactKeys(raw, ITEM_KEYS)) return null;
  if (typeof raw.id !== 'string' || raw.id.length < 1 || raw.id.length > ID_MAX_LEN) return null;
  if (typeof raw.name !== 'string' || raw.name.length < 1 || raw.name.length > BOARD_PRESET_NAME_MAX) return null;
  if (cleanBoardPresetName(raw.name) !== raw.name) return null;
  const data = validateBoardPresetData(raw);
  if (!data) return null;
  return { id: raw.id, name: raw.name, ...data };
}

/**
 * Strict parser for `ae64.perf.boardPresets` in localStorage / settings import.
 * Rejects malformed JSON, wrong schema version, extra keys, out-of-range numbers, duplicate ids/names/keys,
 * uncleaned names, and lists longer than 12. Never throws.
 */
export function parseBoardPresets(raw: string): ParseBoardPresetsResult {
  try {
    if (typeof raw !== 'string' || raw.length > STORAGE_MAX_CHARS) return { ok: false, error: 'size' };
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return { ok: false, error: 'json' }; }
    if (!isPlain(parsed) || !exactKeys(parsed, STORAGE_KEYS) || parsed.v !== 1 || !Array.isArray(parsed.items)) {
      return { ok: false, error: 'shape' };
    }
    if (parsed.items.length > BOARD_PRESET_MAX) return { ok: false, error: 'shape' };

    const items: BoardPreset[] = [];
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    for (const entry of parsed.items) {
      const item = validateItem(entry);
      if (!item) return { ok: false, error: 'item' };
      const nk = boardPresetNameKey(item.name);
      if (seenIds.has(item.id) || seenNames.has(nk)) return { ok: false, error: 'item' };
      seenIds.add(item.id);
      seenNames.add(nk);
      items.push(item);
    }

    return { ok: true, data: { v: 1, items } };
  } catch {
    return { ok: false, error: 'shape' };
  }
}

/** Strict validator for `APP_SETTINGS` (`ae64.perf.boardPresets`). */
export function boardPresetsValid(raw: string): boolean {
  return parseBoardPresets(raw).ok;
}

// ------------------------------------------------------------------ Building a preset from live values

const clampUm = (mm: number, minUm: number, maxUm: number): number => {
  const um = Number.isFinite(mm) ? Math.round(mm * 1000) : minUm;
  return Math.min(maxUm, Math.max(minUm, um));
};

export interface BuildBoardPresetInput {
  layout: BoardPresetLayout;
  keys: readonly Pick<PhysicalKey, 'id' | 'row' | 'col'>[];
  values: Readonly<Record<number, Performance | undefined>>;
  layer0: readonly number[];
  layer0Unread?: ReadonlySet<number>;
}

/**
 * Builds a whole-keyboard preset from every loaded key with a known mode (0, 1, or 2), deduplicating identical
 * travel sets. Unknown-mode keys are skipped. Never reads or stores switch, range, coefficient or calibration fields.
 * Returns null when no editable key can be saved.
 */
export function buildBoardPreset(input: BuildBoardPresetInput): BoardPresetData | null {
  const unread = input.layer0Unread ?? EMPTY_SET;
  const sets: BoardPresetSet[] = [];
  const setIndexByKey = new Map<string, number>();
  const builtKeys: BoardPresetKey[] = [];
  const seenPos = new Set<number>();

  for (const k of input.keys) {
    if (builtKeys.length >= BOARD_PRESET_KEYS_MAX) break;
    if (!Number.isInteger(k.row) || k.row < 0 || k.row > ROW_MAX) continue;
    if (!Number.isInteger(k.col) || k.col < 0 || k.col > COL_MAX) continue;
    const pos = (k.row << 8) | k.col;
    if (seenPos.has(pos)) continue;

    const p = input.values[k.id];
    if (!p || (p.mode !== 0 && p.mode !== 1 && p.mode !== 2)) continue;

    const isRt = p.mode === 1 || p.mode === 2;
    const mode: 0 | 1 = isRt ? 1 : 0;
    const continuous = p.mode === 1;
    const actUm = clampUm(isRt ? p.rtFirstTouch : p.normalPress, ACT_MIN_UM, ACT_MAX_UM);
    const rtPressUm = isRt ? clampUm(p.rtPress, RT_MIN_UM, RT_MAX_UM) : 0;
    const rtReleaseUm = isRt ? clampUm(p.rtRelease, RT_MIN_UM, RT_MAX_UM) : 0;
    const deadTopUm = clampUm(p.pressDeadStroke, 0, DEAD_MAX_UM);
    const deadBottomUm = clampUm(p.releaseDeadStroke, 0, DEAD_MAX_UM);

    const sig = `${mode}|${continuous ? 1 : 0}|${actUm}|${rtPressUm}|${rtReleaseUm}|${deadTopUm}|${deadBottomUm}`;
    let setIdx = setIndexByKey.get(sig);
    if (setIdx === undefined) {
      if (sets.length >= BOARD_PRESET_SETS_MAX) continue;
      setIdx = sets.length;
      setIndexByKey.set(sig, setIdx);
      sets.push({
        mode,
        continuous,
        actuation: actUm / 1000,
        rtPress: rtPressUm / 1000,
        rtRelease: rtReleaseUm / 1000,
        deadTop: deadTopUm / 1000,
        deadBottom: deadBottomUm / 1000,
      });
    }

    const rawCode = !unread.has(k.id) && k.id < input.layer0.length ? input.layer0[k.id] : 0;
    const code = Number.isInteger(rawCode) && rawCode >= 0 && rawCode <= 0xffff ? rawCode : 0;
    seenPos.add(pos);
    builtKeys.push({ row: k.row, col: k.col, code, set: setIdx });
  }

  if (!builtKeys.length || !sets.length) return null;
  return { layout: input.layout, sets, keys: builtKeys };
}

// ------------------------------------------------------------------ Key matching

export interface MatchBoardInput {
  layout: BoardPresetLayout;
  keys: readonly Pick<PhysicalKey, 'id' | 'row' | 'col'>[];
  layer0: readonly number[];
  layer0Unread?: ReadonlySet<number>;
}

/**
 * Matches preset keys onto the connected keyboard:
 * - Both sides AE64 family → by physical (row, col).
 * - Otherwise → by plain HID keyboard usage (0x04–0xE7) on layer Main, first match, each keyboard key used at most once.
 *   Requires layer 0 to be ready; if not ready, returns `ready: false` and never guesses. Unread codes never match.
 */
export function matchBoardPreset(
  preset: Pick<BoardPreset, 'layout' | 'sets' | 'keys'>,
  board: MatchBoardInput,
): BoardPresetMatchResult {
  const unread = board.layer0Unread ?? EMPTY_SET;

  if (!needsLayer0ForMatch(preset.layout, board.layout)) {
    const idByPos = new Map<number, number>();
    for (const k of board.keys) {
      const pos = (k.row << 8) | k.col;
      if (!idByPos.has(pos)) idByPos.set(pos, k.id);
    }
    const usedIds = new Set<number>();
    const matched: BoardPresetMatchKey[] = [];
    let unmatched = 0;
    for (const pk of preset.keys) {
      const id = idByPos.get((pk.row << 8) | pk.col);
      const set = preset.sets[pk.set];
      if (id !== undefined && set && !usedIds.has(id)) {
        usedIds.add(id);
        matched.push({ id, set });
      } else {
        unmatched++;
      }
    }
    return { ready: true, by: 'pos', matched, unmatched };
  }

  if (!isBoardLayer0Ready(board.keys, board.layer0, unread)) {
    return { ready: false, by: 'code', matched: [], unmatched: preset.keys.length };
  }

  const idsByCode = new Map<number, number[]>();
  for (const k of board.keys) {
    if (unread.has(k.id) || k.id >= board.layer0.length) continue;
    const code = board.layer0[k.id];
    if (!isPlainHidCode(code)) continue;
    let list = idsByCode.get(code);
    if (!list) {
      list = [];
      idsByCode.set(code, list);
    }
    list.push(k.id);
  }

  const cursorByCode = new Map<number, number>();
  const matched: BoardPresetMatchKey[] = [];
  let unmatched = 0;

  for (const pk of preset.keys) {
    const set = preset.sets[pk.set];
    const candidates = set ? idsByCode.get(pk.code) : undefined;
    const cur = candidates ? (cursorByCode.get(pk.code) ?? 0) : 0;
    if (set && candidates && cur < candidates.length) {
      cursorByCode.set(pk.code, cur + 1);
      matched.push({ id: candidates[cur], set });
    } else {
      unmatched++;
    }
  }

  return { ready: true, by: 'code', matched, unmatched };
}

// ------------------------------------------------------------------ EVD1 encoder & decoder

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const readU16Le = (b: Uint8Array, o: number): number => b[o] | (b[o + 1] << 8);
const readU32Le = (b: Uint8Array, o: number): number =>
  (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

function writeU16Le(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
}

function writeU32Le(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function isWrapperChar(ch: string): boolean {
  return /\s/.test(ch) || ch === '`' || ch === '"' || ch === "'"
    || ch === '\u201c' || ch === '\u201d' || ch === '\u2018' || ch === '\u2019'
    || ch === '\u00ab' || ch === '\u00bb' || ch === '\u300c' || ch === '\u300d';
}

function trimShareCode(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && isWrapperChar(raw[start])) start++;
  while (end > start && isWrapperChar(raw[end - 1])) end--;
  return raw.slice(start, end);
}

/**
 * Encodes a whole-keyboard preset into an `EVD1-…` share code (base64url without padding, CRC-32 LE).
 * Returns null if the preset is invalid. Never throws.
 */
export function encodeBoardPreset(preset: BoardPresetDraft): string | null {
  try {
    const name = cleanBoardPresetName(preset.name);
    if (!name) return null;
    const nameBytes = utf8Encoder.encode(name);
    if (nameBytes.length < 1 || nameBytes.length > BOARD_PRESET_NAME_MAX_BYTES) return null;
    const data = validateBoardPresetData(preset);
    if (!data) return null;

    const totalBytes = 2 + 1 + nameBytes.length + 1 + 11 * data.sets.length + 1 + 5 * data.keys.length + 4;
    const buf = new Uint8Array(totalBytes);
    let pos = 0;

    buf[pos++] = SHARE_CODE_VERSION;
    buf[pos++] = data.layout === 'ae64' ? 1 : 0;
    buf[pos++] = nameBytes.length;
    buf.set(nameBytes, pos);
    pos += nameBytes.length;

    buf[pos++] = data.sets.length;
    for (const s of data.sets) {
      buf[pos++] = (s.mode === 1 ? 0x01 : 0x00) | (s.mode === 1 && s.continuous ? 0x10 : 0x00);
      writeU16Le(buf, pos, Math.round(s.actuation * 1000)); pos += 2;
      writeU16Le(buf, pos, Math.round(s.rtPress * 1000)); pos += 2;
      writeU16Le(buf, pos, Math.round(s.rtRelease * 1000)); pos += 2;
      writeU16Le(buf, pos, Math.round(s.deadTop * 1000)); pos += 2;
      writeU16Le(buf, pos, Math.round(s.deadBottom * 1000)); pos += 2;
    }

    buf[pos++] = data.keys.length;
    for (const k of data.keys) {
      buf[pos++] = k.row;
      buf[pos++] = k.col;
      writeU16Le(buf, pos, k.code); pos += 2;
      buf[pos++] = k.set;
    }

    writeU32Le(buf, pos, crc32(buf, pos));
    return SHARE_CODE_PREFIX + encodeBase64Url(buf);
  } catch {
    return null;
  }
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const VERSION_RE = /^[1-9]\d*$/;

/**
 * Decodes an untrusted share code string.
 * Enforces the 6,000-char cap before any work, trims surrounding spaces/line breaks/backticks/quotes,
 * detects newer `EVD<n>-` versions (n > 1), then checks strict unpadded base64url (refusing non-zero
 * trailing bits), CRC-32 LE, exact payload length, fatal UTF-8, mode-byte unused bits, every field range,
 * and no duplicate (row, col) key. Cleans the name (control & bidi-override removed, max 24). Never throws.
 */
export function decodeBoardPreset(raw: string): DecodeBoardPresetResult {
  try {
    if (typeof raw !== 'string' || raw.length > SHARE_CODE_MAX_CHARS) return { ok: false, error: 'bad' };
    const trimmed = trimShareCode(raw);
    if (!trimmed.startsWith('EVD')) return { ok: false, error: 'bad' };

    const dash = trimmed.indexOf('-');
    if (dash <= 3) return { ok: false, error: 'bad' };
    const verStr = trimmed.slice(3, dash);
    if (!VERSION_RE.test(verStr)) return { ok: false, error: 'bad' };
    const body = trimmed.slice(dash + 1);
    if (!body) return { ok: false, error: 'bad' };

    if (verStr !== '1') {
      return BASE64URL_RE.test(body) ? { ok: false, error: 'newer' } : { ok: false, error: 'bad' };
    }

    const bytes = decodeBase64UrlStrict(body);
    if (!bytes || bytes.length < MIN_PAYLOAD_BYTES) return { ok: false, error: 'bad' };

    const end = bytes.length - 4;
    if (crc32(bytes, end) !== readU32Le(bytes, end)) return { ok: false, error: 'bad' };

    let pos = 0;
    const format = bytes[pos++];
    if (format !== SHARE_CODE_VERSION) return { ok: false, error: 'bad' };

    const layoutByte = bytes[pos++];
    if (layoutByte !== 0 && layoutByte !== 1) return { ok: false, error: 'bad' };
    const layout: BoardPresetLayout = layoutByte === 1 ? 'ae64' : 'other';

    const nameLen = bytes[pos++];
    if (nameLen < 1 || nameLen > BOARD_PRESET_NAME_MAX_BYTES || pos + nameLen > end) {
      return { ok: false, error: 'bad' };
    }
    let rawName: string;
    try {
      rawName = utf8Decoder.decode(bytes.subarray(pos, pos + nameLen));
    } catch {
      return { ok: false, error: 'bad' };
    }
    pos += nameLen;
    const name = cleanBoardPresetName(rawName);
    if (!name) return { ok: false, error: 'bad' };

    if (pos >= end) return { ok: false, error: 'bad' };
    const setCount = bytes[pos++];
    if (setCount < 1 || setCount > BOARD_PRESET_SETS_MAX || pos + setCount * 11 > end) {
      return { ok: false, error: 'bad' };
    }

    const sets: BoardPresetSet[] = [];
    for (let i = 0; i < setCount; i++) {
      const modeByte = bytes[pos++];
      if ((modeByte & ~0x11) !== 0) return { ok: false, error: 'bad' };
      const mode: 0 | 1 = (modeByte & 0x01) !== 0 ? 1 : 0;
      const continuous = (modeByte & 0x10) !== 0;
      if (mode === 0 && continuous) return { ok: false, error: 'bad' };

      const actUm = readU16Le(bytes, pos); pos += 2;
      const rtPressUm = readU16Le(bytes, pos); pos += 2;
      const rtReleaseUm = readU16Le(bytes, pos); pos += 2;
      const deadTopUm = readU16Le(bytes, pos); pos += 2;
      const deadBottomUm = readU16Le(bytes, pos); pos += 2;

      if (actUm < ACT_MIN_UM || actUm > ACT_MAX_UM) return { ok: false, error: 'bad' };
      const rtMin = mode === 1 ? RT_MIN_UM : 0;
      if (rtPressUm < rtMin || rtPressUm > RT_MAX_UM) return { ok: false, error: 'bad' };
      if (rtReleaseUm < rtMin || rtReleaseUm > RT_MAX_UM) return { ok: false, error: 'bad' };
      if (deadTopUm > DEAD_MAX_UM || deadBottomUm > DEAD_MAX_UM) return { ok: false, error: 'bad' };

      sets.push({
        mode,
        continuous,
        actuation: actUm / 1000,
        rtPress: rtPressUm / 1000,
        rtRelease: rtReleaseUm / 1000,
        deadTop: deadTopUm / 1000,
        deadBottom: deadBottomUm / 1000,
      });
    }

    if (pos >= end) return { ok: false, error: 'bad' };
    const keyCount = bytes[pos++];
    if (keyCount < 1 || keyCount > BOARD_PRESET_KEYS_MAX) return { ok: false, error: 'bad' };
    if (pos + keyCount * 5 !== end) return { ok: false, error: 'bad' };

    const keys: BoardPresetKey[] = [];
    const seenPos = new Set<number>();
    for (let i = 0; i < keyCount; i++) {
      const row = bytes[pos++];
      const col = bytes[pos++];
      const code = readU16Le(bytes, pos); pos += 2;
      const set = bytes[pos++];

      if (row > ROW_MAX || col > COL_MAX || set >= setCount) return { ok: false, error: 'bad' };
      const posKey = (row << 8) | col;
      if (seenPos.has(posKey)) return { ok: false, error: 'bad' };
      seenPos.add(posKey);
      keys.push({ row, col, code, set });
    }

    return { ok: true, preset: { name, layout, sets, keys } };
  } catch {
    return { ok: false, error: 'bad' };
  }
}
