// Pre-write safety copies kept in localStorage (`ae64.beforeWrite`), multi-copy with all-open protection (QOL-2 K1).
// Pure module: no Vue, no Pinia store, no transport, no i18n text.
import { BACKUP_MAX_BYTES, buildBackup, parseBackup } from './boardBackup';
import type { BackupFileV2 } from './boardBackup';
import type { BoardContext, BoardSource, LiveBoard } from './boardState';
import { KEPT_COPY_KEY } from './keptCopyKey';

export { KEPT_COPY_KEY };
export const MAX_KEPT_COPIES = 5;

export type KeptCopyWhat = 'restore' | 'copy';

export interface KeptCopyRecord {
  id: string;
  open: boolean;
  board: string;
  at: string;
  what: KeptCopyWhat;
  homeMode: 0 | 1;
  payload: BackupFileV2;
}

export interface KeptCopy {
  id: string;
  open: boolean;
  board: string;
  at: string;
  what: KeptCopyWhat;
  homeMode: 0 | 1;
  payload: BackupFileV2;
  source: BoardSource;
}

export interface StoreCopyOptions {
  /** Whether the stored copy is open (`true`) or closed (`false`). Defaults to `copy.open`. */
  open?: boolean;
  /** ID of a closed copy being restored that must never be displaced (not even on quota retry). */
  keepId?: string;
}

export type StoreCopyResult =
  | { ok: true; displaced: KeptCopyRecord[] }
  | { ok: false };

export type KeptCopyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const ENVELOPE_KEYS = new Set(['v', 'copies']);
const ENTRY_KEYS = new Set(['id', 'open', 'board', 'at', 'what', 'homeMode', 'payload']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_ENVELOPE_EXTRA = 2048;
/** Holds five full max-size (`BACKUP_MAX_BYTES`) copies plus envelope metadata. */
export const MAX_KEPT_RAW_BYTES = MAX_KEPT_COPIES * (BACKUP_MAX_BYTES + MAX_ENVELOPE_EXTRA) + 256;

let nextCopySeq = 0;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function defaultStorage(): KeptCopyStorage | undefined {
  return typeof localStorage !== 'undefined' ? localStorage : undefined;
}

function makeCopyId(at: Date): string {
  nextCopySeq++;
  const rand = Math.floor(Math.random() * 0x100000).toString(36);
  return `kc-${at.getTime().toString(36)}-${nextCopySeq.toString(36)}-${rand}`;
}

/**
 * Deterministic fingerprint of a LiveBoard's exportable state, excluding `timestamp`, `settings.systemMode`,
 * and live animation RGB frames of non-custom (`custom === false`) LEDs (which change every ms in `05 03`).
 * Changing any profile, keymap, travel, advanced key, lighting config/custom LED, macro, rgbSleep or shake
 * setting produces a different fingerprint.
 */
export function boardFingerprint(board: LiveBoard): string {
  const backup = buildBackup(board, new Date(0));
  const normalized: BackupFileV2 = {
    ...backup,
    boardIdHex: backup.boardIdHex.toLowerCase(),
    timestamp: '',
    settings: {
      ...backup.settings,
      systemMode: 0,
    },
    profiles: backup.profiles.map((p) => ({
      ...p,
      lighting: {
        areas: p.lighting.areas.map((a) => ({
          ...a,
          leds: a.leds.map((l) => (l.custom ? l : { r: 0, g: 0, b: 0, custom: false })),
        })),
      },
    })),
  };
  return JSON.stringify(normalized);
}

/** Builds a kept-copy record (`open: true` by default) around `buildBackup(board, at)`. */
export function buildKeptCopy(
  board: LiveBoard,
  what: KeptCopyWhat,
  homeMode: number,
  at: Date = new Date(),
  opts?: { id?: string; open?: boolean },
): KeptCopyRecord {
  const payload = buildBackup(board, at);
  return {
    id: opts?.id ?? makeCopyId(at),
    open: opts?.open ?? true,
    board: board.boardIdHex.toLowerCase(),
    at: payload.timestamp,
    what,
    homeMode: homeMode === 1 ? 1 : 0,
    payload,
  };
}

function validateEntry(entry: unknown): KeptCopyRecord | null {
  if (!isRecord(entry)) return null;
  if (Object.keys(entry).some((k) => !ENTRY_KEYS.has(k))) return null;

  if (
    typeof entry.id !== 'string'
    || entry.id.length === 0
    || entry.id.length > 64
    || CONTROL_CHAR_RE.test(entry.id)
  ) {
    return null;
  }
  if (entry.open !== 0 && entry.open !== 1) return null;
  if (
    typeof entry.board !== 'string'
    || entry.board.length === 0
    || entry.board.length > 64
    || CONTROL_CHAR_RE.test(entry.board)
  ) {
    return null;
  }
  if (
    typeof entry.at !== 'string'
    || entry.at.length === 0
    || entry.at.length > 64
    || CONTROL_CHAR_RE.test(entry.at)
    || Number.isNaN(Date.parse(entry.at))
  ) {
    return null;
  }
  if (entry.what !== 'restore' && entry.what !== 'copy') return null;
  if (entry.homeMode !== 0 && entry.homeMode !== 1) return null;
  if (!isRecord(entry.payload)) return null;
  if (entry.payload.schemaVersion !== 2) return null;
  if (
    typeof entry.payload.boardIdHex !== 'string'
    || entry.payload.boardIdHex.toLowerCase() !== entry.board.toLowerCase()
  ) {
    return null;
  }
  const payloadJson = JSON.stringify(entry.payload);
  if (payloadJson.length > BACKUP_MAX_BYTES) return null;

  return {
    id: entry.id,
    open: entry.open === 1,
    board: entry.board.toLowerCase(),
    at: entry.at,
    what: entry.what,
    homeMode: entry.homeMode,
    payload: entry.payload as unknown as BackupFileV2,
  };
}

type LoadedEnvelope =
  | { ok: true; entries: KeptCopyRecord[] }
  | { ok: false; reason: 'tooLarge' };

/**
 * Parses `{ v: 1, copies: [...] }`, dropping only damaged entries and keeping all valid entries in stored order.
 * Distinguishes an oversized raw value (`tooLarge`) so mutators never mistake it for "no copies" and overwrite it.
 */
function loadEnvelope(raw: string | null): LoadedEnvelope {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: true, entries: [] };
  if (raw.length > MAX_KEPT_RAW_BYTES) return { ok: false, reason: 'tooLarge' };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { ok: true, entries: [] };
    if (Object.keys(parsed).some((k) => !ENVELOPE_KEYS.has(k))) return { ok: true, entries: [] };
    if (parsed.v !== 1) return { ok: true, entries: [] };
    if (!Array.isArray(parsed.copies)) return { ok: true, entries: [] };

    const out: KeptCopyRecord[] = [];
    const seenIds = new Set<string>();
    for (const item of parsed.copies) {
      const rec = validateEntry(item);
      if (!rec || seenIds.has(rec.id)) continue;
      seenIds.add(rec.id);
      out.push(rec);
    }
    return { ok: true, entries: out };
  } catch {
    return { ok: true, entries: [] };
  }
}

function oldestOf(items: readonly { rec: KeptCopyRecord; idx: number }[]): { rec: KeptCopyRecord; idx: number } | undefined {
  let best: { rec: KeptCopyRecord; idx: number; ts: number } | undefined;
  for (const item of items) {
    const ts = Date.parse(item.rec.at);
    if (!best || ts < best.ts || (ts === best.ts && item.idx < best.idx)) {
      best = { ...item, ts };
    }
  }
  return best ? { rec: best.rec, idx: best.idx } : undefined;
}

function newestOf(items: readonly { rec: KeptCopyRecord; idx: number }[]): { rec: KeptCopyRecord; idx: number } | undefined {
  let best: { rec: KeptCopyRecord; idx: number; ts: number } | undefined;
  for (const item of items) {
    const ts = Date.parse(item.rec.at);
    if (!best || ts > best.ts || (ts === best.ts && item.idx > best.idx)) {
      best = { ...item, ts };
    }
  }
  return best ? { rec: best.rec, idx: best.idx } : undefined;
}

function serializeEnvelope(copies: readonly KeptCopyRecord[]): string {
  return JSON.stringify({
    v: 1,
    copies: copies.map((c) => ({ ...c, open: c.open ? 1 : 0 })),
  });
}

/**
 * Strictly parses a raw JSON string from `ae64.beforeWrite` through `parseBackup`, returning
 * all valid copies for `ctx`'s board sorted open first, then newest first.
 * Damaged entries are dropped alone; malformed envelopes, oversized raw values, or old single-copy format return `[]`. Never throws.
 */
export function parseKeptCopies(raw: string, ctx: BoardContext): KeptCopy[] {
  try {
    const loaded = loadEnvelope(raw);
    if (!loaded.ok) return [];
    const targetBoard = ctx.boardIdHex.toLowerCase();
    const parsed: { copy: KeptCopy; idx: number; ts: number }[] = [];

    loaded.entries.forEach((rec, idx) => {
      if (rec.board !== targetBoard) return;
      const payloadResult = parseBackup(JSON.stringify(rec.payload), ctx);
      if (!payloadResult.ok || payloadResult.version !== 2) return;
      parsed.push({
        copy: {
          id: rec.id,
          open: rec.open,
          board: payloadResult.source.boardIdHex,
          at: rec.at,
          what: rec.what,
          homeMode: rec.homeMode,
          payload: rec.payload,
          source: payloadResult.source,
        },
        idx,
        ts: Date.parse(rec.at),
      });
    });

    parsed.sort((a, b) => {
      if (a.copy.open !== b.copy.open) return a.copy.open ? -1 : 1;
      if (a.ts !== b.ts) return b.ts - a.ts;
      return b.idx - a.idx;
    });

    return parsed.map((x) => x.copy);
  } catch {
    return [];
  }
}

/**
 * Reads and validates all kept copies for `ctx`, sorted open first, then newest first.
 * Leaves raw storage untouched on read. Never throws.
 */
export function readKeptCopies(
  ctx: BoardContext,
  storage?: Pick<Storage, 'getItem'>,
): KeptCopy[] {
  try {
    const st = storage ?? defaultStorage();
    if (!st) return [];
    const raw = st.getItem(KEPT_COPY_KEY);
    if (raw === null) return [];
    return parseKeptCopies(raw, ctx);
  } catch {
    return [];
  }
}

/**
 * Stores `copy` under the K1 rules:
 * - Every open copy of every keyboard is protected: never displaced by per-keyboard rule, cap, or quota retry.
 * - `opts.keepId` (a closed copy being restored) is also never displaced, not even on quota retry.
 * - `opts.open` sets the stored copy's `open` flag (defaults to `copy.open`).
 * - Per keyboard: an older closed copy of the same keyboard (other than `keepId`) is displaced.
 * - Global cap (`MAX_KEPT_COPIES = 5`): drops oldest closed copies (other than `keepId`) first; if only open copies
 *   (and `keepId`) remain, storage is unchanged and `{ ok: false }` is returned.
 * - On quota error: retries once without closed copies (other than `keepId`); still refused -> storage unchanged, `{ ok: false }`.
 * - An oversized raw value (`> MAX_KEPT_RAW_BYTES`) is never treated as empty and never overwritten (`{ ok: false }`).
 * Never throws.
 */
export function storeCopy(
  copy: KeptCopyRecord,
  opts?: StoreCopyOptions,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): StoreCopyResult {
  try {
    const st = storage ?? defaultStorage();
    if (!st) return { ok: false };

    const loaded = loadEnvelope(st.getItem(KEPT_COPY_KEY));
    if (!loaded.ok) return { ok: false };

    const open = opts?.open ?? copy.open;
    const keepId = opts?.keepId;
    const entry: KeptCopyRecord = {
      ...copy,
      open,
      board: copy.board.toLowerCase(),
    };
    const entries = loaded.entries.filter((e) => e.id !== entry.id);

    const displaced: KeptCopyRecord[] = [];
    const remaining: KeptCopyRecord[] = [];

    // Per keyboard: displace only older closed copies of this keyboard (never open copies, never keepId).
    for (const e of entries) {
      if (e.board === entry.board && !e.open && e.id !== keepId) {
        displaced.push(e);
      } else {
        remaining.push(e);
      }
    }

    // Global cap (at most MAX_KEPT_COPIES = 5 including the new copy): evict oldest closed copies only (never open, never keepId).
    while (remaining.length >= MAX_KEPT_COPIES) {
      const indexed = remaining.map((rec, idx) => ({ rec, idx }));
      const victim = oldestOf(indexed.filter((x) => !x.rec.open && x.rec.id !== keepId));
      if (!victim) {
        return { ok: false };
      }
      remaining.splice(victim.idx, 1);
      displaced.push(victim.rec);
    }

    const next = [...remaining, entry];
    try {
      st.setItem(KEPT_COPY_KEY, serializeEnvelope(next));
      return { ok: true, displaced };
    } catch {
      const closedDropped = remaining.filter((e) => !e.open && e.id !== keepId);
      if (closedDropped.length === 0) return { ok: false };
      const retryNext = [...remaining.filter((e) => e.open || e.id === keepId), entry];
      try {
        st.setItem(KEPT_COPY_KEY, serializeEnvelope(retryNext));
        return { ok: true, displaced: [...displaced, ...closedDropped] };
      } catch {
        return { ok: false };
      }
    }
  } catch {
    return { ok: false };
  }
}

/**
 * Replaces `prevId` (the same run's step-2 copy) in-place with `nextCopy` (step-3 mode-branch copy),
 * preserving the `open` flag of the replaced copy and never displacing open copies or `opts.keepId`.
 * Falls back to `storeCopy` when `prevId` is absent. Never overwrites an oversized raw value. Never throws.
 */
export function replaceCopy(
  prevId: string,
  nextCopy: KeptCopyRecord,
  opts?: { keepId?: string },
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): StoreCopyResult {
  try {
    const st = storage ?? defaultStorage();
    if (!st) return { ok: false };

    const loaded = loadEnvelope(st.getItem(KEPT_COPY_KEY));
    if (!loaded.ok) return { ok: false };

    const entries = loaded.entries;
    const idx = entries.findIndex((e) => e.id === prevId);
    if (idx === -1) return storeCopy(nextCopy, { open: nextCopy.open, keepId: opts?.keepId }, st);

    const keepId = opts?.keepId;
    const entry: KeptCopyRecord = {
      ...nextCopy,
      open: entries[idx].open,
      board: nextCopy.board.toLowerCase(),
    };
    const next = entries.map((e, i) => (i === idx ? entry : e));
    try {
      st.setItem(KEPT_COPY_KEY, serializeEnvelope(next));
      return { ok: true, displaced: [] };
    } catch {
      const closedDropped = entries.filter((e, i) => i !== idx && !e.open && e.id !== keepId);
      if (closedDropped.length === 0) return { ok: false };
      const retryNext = next.filter((e, i) => i === idx || e.open || e.id === keepId);
      try {
        st.setItem(KEPT_COPY_KEY, serializeEnvelope(retryNext));
        return { ok: true, displaced: closedDropped };
      } catch {
        return { ok: false };
      }
    }
  } catch {
    return { ok: false };
  }
}

/**
 * Marks copy `id` as closed (`open: false`). Enforces newest-only among closed copies of the same
 * keyboard (D3: closing an older open copy when a newer closed copy exists drops the older closed copy).
 * - `keepId`: the closed copy this run restores from; it stays, because it may hold more than was put back.
 * - `matches`: the copy equals the keyboard now, so it is the one to go when another closed copy exists.
 * Never overwrites an oversized raw value. Never throws.
 */
export function closeCopy(
  id: string,
  opts?: { keepId?: string; matches?: boolean },
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): boolean {
  try {
    const st = storage ?? defaultStorage();
    if (!st) return false;

    const loaded = loadEnvelope(st.getItem(KEPT_COPY_KEY));
    if (!loaded.ok) return false;

    const entries = loaded.entries;
    const idx = entries.findIndex((e) => e.id === id);
    if (idx === -1) return false;

    const targetBoard = entries[idx].board;
    const updated = entries.map((e, i) => (i === idx ? { ...e, open: false } : e));

    // D3: closed copies of one keyboard: newest only.
    const closedForBoard = updated
      .map((rec, i) => ({ rec, idx: i }))
      .filter((x) => !x.rec.open && x.rec.board === targetBoard);
    let finalEntries = updated;
    if (closedForBoard.length > 1 && opts?.matches) {
      finalEntries = updated.filter((e) => e.id !== id);
    } else if (closedForBoard.length > 1) {
      const newest = newestOf(closedForBoard)!;
      finalEntries = updated.filter(
        (e) => e.board !== targetBoard || e.open || e.id === newest.rec.id || e.id === opts?.keepId,
      );
    }

    st.setItem(KEPT_COPY_KEY, serializeEnvelope(finalEntries));
    return true;
  } catch {
    return false;
  }
}

/**
 * Reverts a `storeCopy` / `replaceCopy` after a run that sent no data write and left mode as before (S1b + D1 + K1):
 * reads storage fresh, removes only `id`, and puts back `displaced` copies that still fit within `MAX_KEPT_COPIES`
 * without displacing any open copy or any copy stored by another tab meanwhile. The displaced copies stood together before
 * the run, so all of them come back; only a closed copy of another tab (not `opts.keepId`) keeps closed ones out. Never overwrites an oversized raw value. Never throws.
 */
export function undoStoreCopy(
  id: string,
  displaced: readonly KeptCopyRecord[],
  opts?: { keepId?: string },
  storage?: KeptCopyStorage,
): void {
  try {
    const st = storage ?? defaultStorage();
    if (!st) return;

    const loaded = loadEnvelope(st.getItem(KEPT_COPY_KEY));
    if (!loaded.ok) return;

    const current = loaded.entries.filter((e) => e.id !== id);
    const restored: KeptCopyRecord[] = [];

    for (const d of displaced) {
      if (current.some((e) => e.id === d.id) || restored.some((e) => e.id === d.id)) continue;
      if (current.length + restored.length >= MAX_KEPT_COPIES) continue;
      if (!d.open && current.some((e) => e.board === d.board && !e.open && e.id !== opts?.keepId)) continue;
      restored.push(d);
    }

    // Preserve chronological order (displaced entries precede later-stored entries on equal timestamps).
    const combined = [...restored, ...current].map((rec, idx) => ({ rec, idx, ts: Date.parse(rec.at) }));
    combined.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx));
    const finalEntries = combined.map((x) => x.rec);

    if (finalEntries.length === 0) {
      st.removeItem(KEPT_COPY_KEY);
    } else {
      st.setItem(KEPT_COPY_KEY, serializeEnvelope(finalEntries));
    }
  } catch {
    // storage refused — leave what it has
  }
}
