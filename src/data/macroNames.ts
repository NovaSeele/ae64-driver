// Pure data module for per-keyboard macro slot names (`ae64.macroNames`). No Vue, no Pinia, no transport, no HID.
import { MACRO_SLOTS } from '../protocol/constants';
import { ASSIGN_BOARD_MAX, recalBoardKey } from './customSwitch';
import type { BoardRef } from './customSwitch';
import { cleanText } from './textFold';

export const MACRO_NAMES_KEY = 'ae64.macroNames';
export const MACRO_NAME_MAX = 24;
export const MACRO_NAMES_BOARD_MAX = ASSIGN_BOARD_MAX;

export interface BoardMacroNames {
  at: number;
  names: Record<string, string>;
}

export interface MacroNamesData {
  v: 1;
  boards: Record<string, BoardMacroNames>;
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => {
  const ks = Object.keys(o);
  return ks.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
};

const SLOT_KEY_RE = /^(?:[0-9]|1[0-5])$/;
const BOARD_HEX_RE = /^[0-9a-f]{8}$/i;
const DEMO_BOARD_RE = /^demo(?::[0-9a-f]{8})?$/;

/** Clean and cap a macro name to MACRO_NAME_MAX UTF-16 code units without splitting a surrogate pair. */
export function cleanMacroName(raw: string): string {
  const cleaned = cleanText(raw);
  if (cleaned.length <= MACRO_NAME_MAX) return cleaned;
  let cut = cleaned.slice(0, MACRO_NAME_MAX);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

/** Storage key for a keyboard's macro names: demo uses its own prefix so demo names never show on real hardware. */
export function macroBoardKey(info: BoardRef, demo: boolean): string | null {
  if (!info) return null;
  if (demo) {
    if (typeof info === 'string') return DEMO_BOARD_RE.test(info) ? info : null;
    return info.boardIdHex && BOARD_HEX_RE.test(info.boardIdHex) ? `demo:${info.boardIdHex.toLowerCase()}` : 'demo';
  }
  return recalBoardKey(info);
}

export function isMacroBoardKey(k: string): boolean {
  return recalBoardKey(k) !== null || DEMO_BOARD_RE.test(k);
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

function setStorage(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function removeStorage(key: string): boolean {
  try {
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function trimBoards(boards: Record<string, BoardMacroNames>, keepKey?: string): Record<string, BoardMacroNames> {
  const entries = Object.entries(boards);
  if (entries.length <= MACRO_NAMES_BOARD_MAX) return boards;
  // Keep the written board and the most recently touched others up to MACRO_NAMES_BOARD_MAX.
  const keep = entries
    .map(([key, b], idx) => ({ key, b, idx }))
    .sort((a, b) => (b.key === keepKey ? 1 : 0) - (a.key === keepKey ? 1 : 0) || b.b.at - a.b.at || b.idx - a.idx)
    .slice(0, MACRO_NAMES_BOARD_MAX);
  return Object.fromEntries(keep.map((x) => [x.key, x.b]));
}

/** Strict validator for settings import: refuses anything readMacroNamesStore() would have to fix or drop. */
export function macroNamesValid(raw: string): boolean {
  const v = parseJson(raw);
  if (!isPlain(v) || !exactKeys(v, ['v', 'boards']) || v.v !== 1 || !isPlain(v.boards)) return false;
  const entries = Object.entries(v.boards);
  if (entries.length > MACRO_NAMES_BOARD_MAX) return false;
  for (const [bk, board] of entries) {
    if (!isMacroBoardKey(bk) || !isPlain(board) || !exactKeys(board, ['at', 'names'])) return false;
    if (typeof board.at !== 'number' || !Number.isFinite(board.at) || board.at < 0) return false;
    if (!isPlain(board.names)) return false;
    const slotEntries = Object.entries(board.names);
    if (!slotEntries.length) return false;
    for (const [slotKey, val] of slotEntries) {
      if (!SLOT_KEY_RE.test(slotKey)) return false;
      if (typeof val !== 'string' || val.length < 1 || val.length > MACRO_NAME_MAX || cleanText(val) !== val) return false;
    }
  }
  return true;
}

/** Reads untrusted localStorage data, or null if storage is unavailable or throws. */
function tryReadMacroNamesStore(): MacroNamesData | null {
  let raw: string | null;
  try {
    if (typeof localStorage === 'undefined') return null;
    raw = localStorage.getItem(MACRO_NAMES_KEY);
  } catch {
    return null;
  }
  if (raw === null) return { v: 1, boards: {} };
  const v = parseJson(raw);
  if (!isPlain(v) || v.v !== 1 || !isPlain(v.boards)) return { v: 1, boards: {} };
  const boards: Record<string, BoardMacroNames> = {};
  for (const [bk, board] of Object.entries(v.boards)) {
    if (!isMacroBoardKey(bk) || !isPlain(board) || !isPlain(board.names)) continue;
    const at = typeof board.at === 'number' && Number.isFinite(board.at) && board.at >= 0 ? board.at : 0;
    const names: Record<string, string> = {};
    for (const [slotKey, val] of Object.entries(board.names)) {
      if (!SLOT_KEY_RE.test(slotKey) || typeof val !== 'string') continue;
      const cleaned = cleanMacroName(val);
      if (cleaned) names[slotKey] = cleaned;
    }
    if (Object.keys(names).length) boards[bk] = { at, names };
  }
  return { v: 1, boards: trimBoards(boards) };
}

/** Reads untrusted localStorage data, dropping invalid boards/entries and capping to MACRO_NAMES_BOARD_MAX. */
export function readMacroNamesStore(): MacroNamesData {
  return tryReadMacroNamesStore() ?? { v: 1, boards: {} };
}

/** Macro names for one board (slot index 0..15 → name), or null if storage is unavailable or throws. */
export function tryReadMacroNames(boardKey: string | null | undefined): Record<number, string> | null {
  if (!boardKey || !isMacroBoardKey(boardKey)) return {};
  const data = tryReadMacroNamesStore();
  if (!data) return null;
  const board = data.boards[boardKey];
  if (!board) return {};
  const out: Record<number, string> = {};
  for (const [k, name] of Object.entries(board.names)) out[Number(k)] = name;
  return out;
}

/** Macro names for one board (slot index 0..15 → name). Empty when the board key is null or unknown. */
export function readMacroNames(boardKey: string | null | undefined): Record<number, string> {
  return tryReadMacroNames(boardKey) ?? {};
}

/** Replaces one board's macro names in localStorage; returns false if localStorage refused the write. */
export function writeBoardMacroNames(
  boardKey: string | null | undefined,
  slotNames: Readonly<Record<number, string>>,
  opts: { now?: number } = {},
): boolean {
  if (!boardKey || !isMacroBoardKey(boardKey)) return false;
  const data = tryReadMacroNamesStore();
  if (!data) return false;
  const names: Record<string, string> = {};
  for (const [k, raw] of Object.entries(slotNames)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx >= MACRO_SLOTS) continue;
    const cleaned = cleanMacroName(raw);
    if (cleaned) names[String(idx)] = cleaned;
  }
  const prev = data.boards[boardKey];
  if (!Object.keys(names).length) {
    if (!prev) return true;
    delete data.boards[boardKey];
  } else {
    delete data.boards[boardKey];
    data.boards[boardKey] = { at: opts.now ?? Date.now(), names };
    data.boards = trimBoards(data.boards, boardKey);
  }
  return Object.keys(data.boards).length
    ? setStorage(MACRO_NAMES_KEY, JSON.stringify(data))
    : removeStorage(MACRO_NAMES_KEY);
}

/** Sets or removes one macro slot's name for a board; returns false if localStorage refused the write. */
export function writeMacroName(
  boardKey: string | null | undefined,
  index: number,
  name: string,
  opts: { now?: number } = {},
): boolean {
  if (!boardKey || !isMacroBoardKey(boardKey)) return false;
  if (!Number.isInteger(index) || index < 0 || index >= MACRO_SLOTS) return false;
  return writeBoardMacroNames(boardKey, { ...readMacroNames(boardKey), [index]: name }, opts);
}
