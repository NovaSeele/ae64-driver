// Pre-write safety copy kept in localStorage (`ae64.beforeWrite`), one per browser, newest only (QOL-2 step 2B1).
// Pure module: no Vue, no Pinia store, no transport, no i18n text.
import { BACKUP_MAX_BYTES, buildBackup, parseBackup } from './boardBackup';
import type { BackupFileV2 } from './boardBackup';
import type { BoardContext, BoardSource, LiveBoard } from './boardState';

export const KEPT_COPY_KEY = 'ae64.beforeWrite';

export type KeptCopyWhat = 'restore' | 'copy';

export interface KeptCopyRecord {
  v: 1;
  board: string;
  at: string;
  what: KeptCopyWhat;
  homeMode: 0 | 1;
  payload: BackupFileV2;
}

export interface KeptCopy {
  board: string;
  at: string;
  what: KeptCopyWhat;
  homeMode: 0 | 1;
  payload: BackupFileV2;
  source: BoardSource;
}

const ALLOWED_KEYS = new Set(['v', 'board', 'at', 'what', 'homeMode', 'payload']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_ENVELOPE_EXTRA = 2048;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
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

/** Builds a v1 kept-copy envelope around `buildBackup(board, at)`. */
export function buildKeptCopy(
  board: LiveBoard,
  what: KeptCopyWhat,
  homeMode: number,
  at: Date = new Date(),
): KeptCopyRecord {
  const payload = buildBackup(board, at);
  return {
    v: 1,
    board: board.boardIdHex.toLowerCase(),
    at: payload.timestamp,
    what,
    homeMode: homeMode === 1 ? 1 : 0,
    payload,
  };
}

/**
 * Strictly parses a raw JSON string from `ae64.beforeWrite` through `parseBackup`.
 * Anything malformed, newer (`v !== 1` or `schemaVersion > 2`), wrong board, or failing `parseBackup`
 * returns `null`. Never throws.
 */
export function parseKeptCopy(raw: string, ctx: BoardContext): KeptCopy | null {
  try {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > BACKUP_MAX_BYTES + MAX_ENVELOPE_EXTRA) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;

    if (Object.keys(parsed).some((k) => !ALLOWED_KEYS.has(k))) return null;

    if (parsed.v !== 1) return null;

    if (typeof parsed.board !== 'string' || parsed.board.length === 0) return null;
    const boardLower = parsed.board.toLowerCase();
    if (boardLower !== ctx.boardIdHex.toLowerCase()) return null;

    if (
      typeof parsed.at !== 'string'
      || parsed.at.length === 0
      || parsed.at.length > 64
      || CONTROL_CHAR_RE.test(parsed.at)
      || Number.isNaN(Date.parse(parsed.at))
    ) {
      return null;
    }

    if (parsed.what !== 'restore' && parsed.what !== 'copy') return null;
    if (parsed.homeMode !== 0 && parsed.homeMode !== 1) return null;
    if (!isRecord(parsed.payload)) return null;

    const payloadResult = parseBackup(JSON.stringify(parsed.payload), ctx);
    if (!payloadResult.ok || payloadResult.version !== 2) return null;

    return {
      board: payloadResult.source.boardIdHex,
      at: parsed.at,
      what: parsed.what,
      homeMode: parsed.homeMode,
      payload: parsed.payload as unknown as BackupFileV2,
      source: payloadResult.source,
    };
  } catch {
    return null;
  }
}

/**
 * Reads and validates the kept copy for `ctx`.
 * Returns `null` when absent, unreadable, damaged, newer, or for another board;
 * leaves the raw value in storage untouched until the next write replaces it.
 */
export function readKeptCopy(
  ctx: BoardContext,
  storage?: Pick<Storage, 'getItem'>,
): KeptCopy | null {
  try {
    const st = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (!st) return null;
    const raw = st.getItem(KEPT_COPY_KEY);
    if (raw === null) return null;
    return parseKeptCopy(raw, ctx);
  } catch {
    return null;
  }
}

/** The stored value as it is, to put it back when a run ends before anything was written. Never throws. */
export function keptCopyRaw(): string | null {
  try {
    return localStorage.getItem(KEPT_COPY_KEY);
  } catch {
    return null;
  }
}

/** Puts back a value from `keptCopyRaw()`; storage that refuses keeps what it has. Never throws. */
export function putKeptCopyRaw(raw: string | null): void {
  try {
    if (raw === null) localStorage.removeItem(KEPT_COPY_KEY);
    else localStorage.setItem(KEPT_COPY_KEY, raw);
  } catch {
    // the newer copy stays
  }
}

/**
 * Stores a kept copy in localStorage. Returns `false` when storage is unavailable or throws (quota/private window).
 * Never throws.
 */
export function writeKeptCopy(
  copy: KeptCopyRecord,
  storage?: Pick<Storage, 'setItem'>,
): boolean {
  try {
    const st = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (!st) return false;
    st.setItem(KEPT_COPY_KEY, JSON.stringify(copy));
    return true;
  } catch {
    return false;
  }
}
