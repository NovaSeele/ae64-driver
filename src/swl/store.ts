// Per-board imported switch list storage in localStorage (`ae64:switch-list:<boardIdHex>`, max 20 boards).
import {
  SWL_GROUP_MAX,
  SWL_KIND_MAX,
  SWL_MAX_ROWS,
  SWL_NAME_MAX,
  SWL_STORE_SCHEMA,
  cleanColor,
  cleanHost,
  cleanSwlText,
  isPlainObject,
  isWholeNonNeg,
  normalizeBoardHex,
  rowToTuple,
} from './types';
import type { SwlRow } from './types';

export const SWL_STORE_PREFIX = 'ae64:switch-list:';
export const SWL_MAX_BOARDS = 20;

const STORE_KEY_RE = /^ae64:switch-list:([0-9a-f]{8})$/;
const STORE_REQUIRED_KEYS = ['schema', 'at', 'from', 'kind', 'rows'] as const;
const STORE_ALLOWED_KEYS: ReadonlySet<string> = new Set([...STORE_REQUIRED_KEYS, 'source']);

export type SwitchListSource = 'server';

export interface StoredSwitchList {
  schema: typeof SWL_STORE_SCHEMA;
  at: number;
  from: string;
  kind: string;
  rows: SwlRow[];
  source?: SwitchListSource;
}

export interface SaveSwitchListInput {
  from: string;
  kind: string;
  rows: readonly SwlRow[];
  at?: number;
  source?: SwitchListSource;
}

const subscribers = new Set<(board: string) => void>();

function notify(board: string): void {
  for (const fn of [...subscribers]) {
    try {
      fn(board);
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function switchListKey(boardIdHex: string): string {
  return `${SWL_STORE_PREFIX}${boardIdHex.toLowerCase()}`;
}

function exactStoreKeys(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!STORE_ALLOWED_KEYS.has(k)) return false;
  }
  for (const k of STORE_REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  }
  return true;
}

function parseStoredRow(item: unknown): SwlRow | null {
  if (!Array.isArray(item) || item.length !== 6) return null;
  const [id, rangeUm, coefficient, name, group, color] = item as unknown[];
  if (!isWholeNonNeg(id) || !isWholeNonNeg(rangeUm) || !isWholeNonNeg(coefficient)) return null;
  if (typeof name !== 'string' || name.length > SWL_NAME_MAX || cleanSwlText(name, SWL_NAME_MAX) !== name) return null;
  if (typeof group !== 'string' || group.length > SWL_GROUP_MAX || cleanSwlText(group, SWL_GROUP_MAX) !== group) return null;
  if (typeof color !== 'string' || (color !== '' && cleanColor(color) !== color)) return null;
  return { id: id + 0, rangeUm: rangeUm + 0, coefficient: coefficient + 0, name, group, color };
}

function parseStoredRecord(raw: string): StoredSwitchList | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !exactStoreKeys(parsed)) return null;
  if (parsed.schema !== SWL_STORE_SCHEMA) return null;
  if (typeof parsed.at !== 'number' || !Number.isSafeInteger(parsed.at) || parsed.at < 0) return null;
  if (typeof parsed.from !== 'string') return null;
  if (parsed.from !== '' && cleanHost(parsed.from) !== parsed.from) return null;
  if (typeof parsed.kind !== 'string' || parsed.kind.length > SWL_KIND_MAX || cleanSwlText(parsed.kind, SWL_KIND_MAX) !== parsed.kind) {
    return null;
  }
  let source: SwitchListSource | undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, 'source')) {
    if (parsed.source !== 'server') return null;
    source = 'server';
  }
  if (!Array.isArray(parsed.rows) || parsed.rows.length > SWL_MAX_ROWS) return null;
  const rows: SwlRow[] = [];
  for (const item of parsed.rows) {
    const row = parseStoredRow(item);
    if (!row) return null;
    rows.push(row);
  }
  const rec: StoredSwitchList = {
    schema: SWL_STORE_SCHEMA,
    at: parsed.at + 0,
    from: parsed.from,
    kind: parsed.kind,
    rows,
  };
  if (source !== undefined) rec.source = source;
  return rec;
}

/** Reads and strictly validates the stored switch list for `boardIdHex`, or null if missing/corrupt. */
export function getSwitchList(boardIdHex: string | null | undefined): StoredSwitchList | null {
  const board = normalizeBoardHex(boardIdHex);
  if (!board) return null;
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(switchListKey(board));
    return raw === null ? null : parseStoredRecord(raw);
  } catch {
    return null;
  }
}

function listAllStoredEntries(): Array<{ key: string; board: string; raw: string; at: number }> {
  const out: Array<{ key: string; board: string; raw: string; at: number }> = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key) continue;
    const m = STORE_KEY_RE.exec(key);
    if (!m) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    const rec = parseStoredRecord(raw);
    out.push({ key, board: m[1], raw, at: rec ? rec.at : -1 });
  }
  return out;
}

/**
 * Saves a board's imported switch list under `ae64:switch-list:<boardIdHex>`, keeping at most 20 boards
 * (evicting the oldest `at` when needed). Returns false on invalid input or storage failure.
 */
export function saveSwitchList(boardIdHex: string, input: SaveSwitchListInput): boolean {
  const board = normalizeBoardHex(boardIdHex);
  if (!board) return false;
  if (!Array.isArray(input.rows) || input.rows.length > SWL_MAX_ROWS) return false;

  const at = input.at !== undefined ? Math.trunc(input.at) : Date.now();
  if (!Number.isSafeInteger(at) || at < 0) return false;

  const from = input.from === '' ? '' : (cleanHost(input.from) ?? '');
  const kind = cleanSwlText(input.kind, SWL_KIND_MAX);
  const rows: SwlRow[] = [];
  for (const r of input.rows) {
    if (!isWholeNonNeg(r.id) || !isWholeNonNeg(r.rangeUm) || !isWholeNonNeg(r.coefficient)) return false;
    rows.push({
      id: r.id + 0,
      rangeUm: r.rangeUm + 0,
      coefficient: r.coefficient + 0,
      name: cleanSwlText(r.name, SWL_NAME_MAX),
      group: cleanSwlText(r.group, SWL_GROUP_MAX),
      color: cleanColor(r.color),
    });
  }

  if (input.source !== undefined && input.source !== 'server') return false;

  const record: Record<string, unknown> = {
    schema: SWL_STORE_SCHEMA,
    at,
    from,
    kind,
    rows: rows.map(rowToTuple),
  };
  if (input.source === 'server') record.source = 'server';
  const serialized = JSON.stringify(record);

  const targetKey = switchListKey(board);
  const evicted: Array<{ key: string; raw: string }> = [];

  try {
    if (typeof localStorage === 'undefined') return false;
    const others = listAllStoredEntries().filter((e) => e.key !== targetKey);
    if (others.length >= SWL_MAX_BOARDS) {
      others.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const dropCount = others.length - (SWL_MAX_BOARDS - 1);
      for (let i = 0; i < dropCount; i++) {
        evicted.push({ key: others[i].key, raw: others[i].raw });
        localStorage.removeItem(others[i].key);
      }
    }
    localStorage.setItem(targetKey, serialized);
  } catch {
    for (const e of evicted) {
      try {
        localStorage.setItem(e.key, e.raw);
      } catch {
        // nothing more to do
      }
    }
    return false;
  }

  notify(board);
  return true;
}

/** Removes the stored switch list for `boardIdHex`. Returns true if removed (or absent) without storage error. */
export function removeSwitchList(boardIdHex: string): boolean {
  const board = normalizeBoardHex(boardIdHex);
  if (!board) return false;
  const key = switchListKey(board);
  try {
    if (typeof localStorage === 'undefined') return false;
    const existed = localStorage.getItem(key) !== null;
    localStorage.removeItem(key);
    if (existed) notify(board);
    return true;
  } catch {
    return false;
  }
}

/** Lists all valid stored board ids (newest `at` first). */
export function listStoredBoards(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    return listAllStoredEntries()
      .filter((e) => e.at >= 0)
      .sort((a, b) => b.at - a.at || (a.board < b.board ? -1 : a.board > b.board ? 1 : 0))
      .map((e) => e.board);
  } catch {
    return [];
  }
}

/** Subscribes to saves/removals in the imported switch-list store; returns an unsubscribe function. */
export function subscribeSwitchLists(listener: (board: string) => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}
