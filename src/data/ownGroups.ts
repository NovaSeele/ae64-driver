// Pure storage, validation and key-resolution helpers for user-defined key selection groups (QOL §6).
// No Vue, no Pinia, no transport, no HID: keys are stored by firmware "row,col", never by list index.
import type { PhysicalKey, SupportLevel } from '../protocol';
import { cleanText } from './textFold';

export const OWN_GROUPS_KEY = 'ae64.keyGroups';
export const OWN_GROUPS_MAX = 8;
export const OWN_GROUP_NAME_MAX = 16;
const MAX_GROUP_KEYS = 256;

export interface OwnKeyGroup {
  name: string;
  keys: string[];
}

export interface OwnGroupsData {
  v: 1;
  boards: Record<string, OwnKeyGroup[]>;
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const exactKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => {
  const ks = Object.keys(o);
  return ks.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
};

const COORD_RE = /^(?:0|[1-9]\d*),(?:0|[1-9]\d*)$/;
const BOARD_HEX_RE = /^[0-9a-f]{8}$/;

/** Canonical "row,col" string of a keyboard key definition. */
export function keyCoord(key: Pick<PhysicalKey, 'row' | 'col'>): string {
  return `${key.row},${key.col}`;
}

/** True for a canonical "row,col" string with uint8 firmware coordinates (0..255). */
export function isKeyCoord(v: unknown): v is string {
  if (typeof v !== 'string' || !COORD_RE.test(v)) return false;
  const sep = v.indexOf(',');
  const row = Number(v.slice(0, sep));
  const col = Number(v.slice(sep + 1));
  return row >= 0 && row <= 255 && col >= 0 && col <= 255;
}

/** Valid layout key in storage: 'ae64' for the AE64 family, else an 8-digit lowercase hex board id. */
export function isLayoutKey(k: string): boolean {
  return k === 'ae64' || BOARD_HEX_RE.test(k);
}

/** Layout key of the connected keyboard: 'ae64' for Max/Pro and their demos, else the board id. */
export function layoutKeyOf(opts: {
  support?: SupportLevel;
  boardIdHex?: string | null;
  isAe64?: boolean;
}): string | null {
  if (opts.support === 'ae64' || opts.support === 'ae64-unlisted') return 'ae64';
  if (opts.support === 'rescue') return null;
  if (opts.support === undefined && opts.isAe64) return 'ae64';
  const hex = opts.boardIdHex?.toLowerCase();
  if (hex && BOARD_HEX_RE.test(hex)) return hex;
  return null;
}

/** Cleans a group name (NFC, unsafe control/bidi chars stripped, trimmed). */
export function normalizeGroupName(name: string): string {
  return cleanText(name);
}

/** Case-insensitive comparison key for detecting duplicate / replaced group names. */
export function groupNameKey(name: string): string {
  return cleanText(name).toLowerCase();
}

/**
 * Strict validator for settings import (APP_SETTINGS): refuses anything the tolerant reader would have to fix
 * (untrimmed/unsafe names, duplicate names in any case, > 8 groups per board, duplicate or invalid coords, extra fields).
 */
export function ownGroupsValid(raw: string): boolean {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return false; }
  if (!isPlain(v) || !exactKeys(v, ['v', 'boards']) || v.v !== 1 || !isPlain(v.boards)) return false;
  for (const [bk, list] of Object.entries(v.boards)) {
    if (!isLayoutKey(bk) || !Array.isArray(list) || list.length > OWN_GROUPS_MAX) return false;
    const seenNames = new Set<string>();
    for (const entry of list) {
      if (!isPlain(entry) || !exactKeys(entry, ['name', 'keys'])) return false;
      if (
        typeof entry.name !== 'string'
        || entry.name.length < 1
        || entry.name.length > OWN_GROUP_NAME_MAX
        || cleanText(entry.name) !== entry.name
      ) {
        return false;
      }
      const nk = groupNameKey(entry.name);
      if (seenNames.has(nk)) return false;
      seenNames.add(nk);
      if (!Array.isArray(entry.keys) || entry.keys.length < 1 || entry.keys.length > MAX_GROUP_KEYS) return false;
      const seenKeys = new Set<string>();
      for (const k of entry.keys) {
        if (!isKeyCoord(k) || seenKeys.has(k)) return false;
        seenKeys.add(k);
      }
    }
  }
  return true;
}

/** Tolerant parser for browser storage: repairs or drops corrupt entries, never throws. */
export function parseOwnGroups(raw: string | null): OwnGroupsData {
  if (!raw) return { v: 1, boards: {} };
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return { v: 1, boards: {} }; }
  if (!isPlain(v) || v.v !== 1 || !isPlain(v.boards)) return { v: 1, boards: {} };
  const boards: Record<string, OwnKeyGroup[]> = {};
  for (const [rawBk, list] of Object.entries(v.boards)) {
    const bk = rawBk === 'ae64' ? 'ae64' : rawBk.toLowerCase();
    if (!isLayoutKey(bk) || !Array.isArray(list)) continue;
    const seenNames = new Set<string>();
    const out: OwnKeyGroup[] = [];
    for (const entry of list) {
      if (out.length >= OWN_GROUPS_MAX) break;
      if (!isPlain(entry) || typeof entry.name !== 'string' || !Array.isArray(entry.keys)) continue;
      const name = cleanText(entry.name);
      if (!name || name.length > OWN_GROUP_NAME_MAX) continue;
      const nk = groupNameKey(name);
      if (seenNames.has(nk)) continue;
      const seenKeys = new Set<string>();
      const keys: string[] = [];
      for (const k of entry.keys) {
        if (keys.length >= MAX_GROUP_KEYS) break;
        if (!isKeyCoord(k) || seenKeys.has(k)) continue;
        seenKeys.add(k);
        keys.push(k);
      }
      if (!keys.length) continue;
      seenNames.add(nk);
      out.push({ name, keys });
    }
    if (out.length) boards[bk] = out;
  }
  return { v: 1, boards };
}

/** Reads stored groups from localStorage, or null if storage is unavailable or throws. */
export function tryReadOwnGroups(): OwnGroupsData | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return parseOwnGroups(localStorage.getItem(OWN_GROUPS_KEY));
  } catch {
    return null;
  }
}

/** Reads stored groups from localStorage; never throws. */
export function readOwnGroups(): OwnGroupsData {
  return tryReadOwnGroups() ?? { v: 1, boards: {} };
}

/** Persists groups to localStorage (omitting empty boards, removing the key when none remain); returns false if storage refused. */
export function writeOwnGroups(data: OwnGroupsData): boolean {
  const boards: Record<string, OwnKeyGroup[]> = {};
  for (const [bk, list] of Object.entries(data.boards)) {
    if (isLayoutKey(bk) && list.length) boards[bk] = list;
  }
  try {
    if (typeof localStorage === 'undefined') return false;
    if (!Object.keys(boards).length) localStorage.removeItem(OWN_GROUPS_KEY);
    else localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({ v: 1, boards }));
    return true;
  } catch {
    // storage unavailable or full: groups stay for this session only
    return false;
  }
}

/** Resolves stored "row,col" coords to the connected keyboard's PhysicalKey ids, omitting keys this board lacks. */
export function resolveGroupKeys(
  coords: readonly string[],
  keys: readonly Pick<PhysicalKey, 'id' | 'row' | 'col'>[],
): number[] {
  const want = new Set(coords);
  return keys.filter((k) => want.has(keyCoord(k))).map((k) => k.id);
}
