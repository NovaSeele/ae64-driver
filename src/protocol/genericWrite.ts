// Pure transport-level rules for generic (non-AE64) writes (DESIGN MKB §14.6–§14.8, §14.13, §14.15).
// No store imports; no AE64 effect or board table decides what a generic board may get. SHARED_SWITCHES only gives the bounds
// and the known rows of a switch change (SWL-2).

import type {
  AdvancedRecord, LedRecord, LightingAreas, LightingBase, PaletteEntry, Performance, ProtocolVersion, SaveGroup, SwitchKind,
} from './types';
import { SAVE_GROUP } from './types';
import {
  FAMILY, LED_MATRIX_COLS, LED_MATRIX_ROWS, LED_RECORDS_PER_PACKET, PALETTE_SIZE, SOCD_PAIR_MODES,
} from './constants';
import type { WriteDenyEntry } from './constants';
import { mmToUm, read16, supportsIntervalRt } from './codec';
import { KEYCODE_GROUPS } from './keycodes';
import { BLOCKED_KEYCODES } from './safety';
import { FW_AXIS, coefBounds, rangeBounds } from './switches';
import { SHARED_SWITCHES } from '../data/sharedSwitches';

export type WriteKind =
  | 'lightBase'
  | 'palette'
  | 'ledPage'
  | 'keymap'
  | 'perf'
  | 'advanced'
  | 'profileSelect'
  | 'profileName'
  | 'rgbSleep';

export type GenericWriteMode = 'edit' | 'restoreLocal' | 'restoreFile';

/**
 * Facts collected ONLY by the transport's own typed reads after their decode and echo checks (DESIGN §14.13 WR1, WR8).
 * Per-profile maps are cleared on every profile change; connection-wide fields (including `seenCodes`) persist for the connection.
 */
export interface GenericFacts {
  // Connection-wide facts
  protocol: ProtocolVersion | null;
  /** Firmware rows (0–5) whose `03 05` answered on this connection. */
  layoutRowsRead: Set<number>;
  /** Key cells `"r,c"` (row 0–5, col 0–20 with ratio !== 0) from `03 05`. */
  keyCells: Set<string>;
  /** Raw `02 0C 00` step byte (µm, valid 1–100). */
  stepUm: number | null;
  lightingAreas: LightingAreas | null;
  /** Last non-zero `openMode` observed per lighting area on this connection (W5). */
  openModes: Map<number, number>;
  profileCount: number | null;
  activeProfile: number | null;
  /** Profile names read with echoed `02 03 03 p` on this connection. */
  profileNames: Map<number, string>;
  /** RGB sleep minutes read with echoed `02 0D 01` on this connection. */
  rgbSleep: number | null;
  /** Keycodes seen in `03 01`, `03 03` and `03 06` replies on this connection (W3). */
  seenCodes: Set<number>;
  /** Switch list kind read with echoed `02 07 00` on this connection (`null` before read, SWL-2). */
  switchKind: SwitchKind | null;

  // Active-profile facts (dropped on every profile change, WR8)
  perf: Map<string, Performance>;              // "r,c" -> latest 04 01
  /** DESIGN v6.48m M5: `normalRelease` values (µm) read via `04 01` per cell in the active profile. */
  seenNormalReleases: Map<string, Set<number>>;
  advanced: Map<string, AdvancedRecord>;       // "r,c" -> latest 06 01
  keymapLayersRead: Set<number>;               // layers whose 03 01 answered in active profile
  keymap: Map<string, number>;                 // "l,r,c" -> latest keycode from 03 01 / 03 03
  lightBase: Map<number, LightingBase>;        // area -> latest 05 01 a 00
  palette: Map<number, PaletteEntry[]>;        // area -> latest 05 01 a 01
  ledPages: Map<string, LedRecord[]>;          // "a,p" -> latest 05 03 a p
}

export function createGenericFacts(): GenericFacts {
  return {
    protocol: null,
    layoutRowsRead: new Set(),
    keyCells: new Set(),
    stepUm: null,
    lightingAreas: null,
    openModes: new Map(),
    profileCount: null,
    activeProfile: null,
    profileNames: new Map(),
    rgbSleep: null,
    seenCodes: new Set(),
    switchKind: null,
    perf: new Map(),
    seenNormalReleases: new Map(),
    advanced: new Map(),
    keymapLayersRead: new Set(),
    keymap: new Map(),
    lightBase: new Map(),
    palette: new Map(),
    ledPages: new Map(),
  };
}

export function clearProfileFacts(facts: GenericFacts): void {
  facts.perf.clear();
  facts.seenNormalReleases.clear();
  facts.advanced.clear();
  facts.keymapLayersRead.clear();
  facts.keymap.clear();
  facts.lightBase.clear();
  facts.palette.clear();
  facts.ledPages.clear();
}

export interface SwitchBounds {
  readonly rangeMin: number;
  readonly rangeMax: number;
  readonly coefMin: number;
  readonly coefMax: number;
}

/** Min and max rangeMax (µm) and coefficient over SHARED_SWITCHES, computed at load time (SWL-2). */
export const SWITCH_BOUNDS: SwitchBounds = (() => {
  const rb = rangeBounds(SHARED_SWITCHES);
  const cb = coefBounds(SHARED_SWITCHES);
  if (!rb || !cb) throw new Error('SHARED_SWITCHES is empty');
  return Object.freeze({
    rangeMin: rb.min,
    rangeMax: rb.max,
    coefMin: cb.min,
    coefMax: cb.max,
  });
})();

export interface SwitchTargetTriple {
  readonly axisV2Id: number;
  readonly rangeUm: number;
  readonly coefficient: number;
}

export interface KnownSwitchRow {
  readonly id: number;
  readonly rangeMax: number;
  readonly coefficient: number;
}

export type ArmedSwitch = {
  readonly profile: number;
  readonly row: number;
  readonly col: number;
  readonly axisV2Id: number;
  readonly rangeUm: number;
  readonly coefficient: number;
  readonly origin: 'list' | 'first';
};

export interface SwitchWitness {
  readonly row: number;
  readonly col: number;
  readonly first: SwitchTargetTriple;
  readonly wrote: {
    readonly rangeUm: number;
    readonly coefficient: number;
  };
}

export interface SwitchTargetOptions {
  readonly firsts?: ReadonlyMap<string, SwitchTargetTriple>;
  readonly knownRows?: readonly KnownSwitchRow[];
  readonly witness?: SwitchWitness;
}

export interface ArmedSwitchState {
  readonly target: ArmedSwitch;
  readonly opts?: SwitchTargetOptions;
  readonly used?: boolean;
}

/**
 * Source records for `'restoreLocal'` only (local baseline or journal `before` values, §14.8, §14.13).
 * Used ONLY to lift policy limits (never hard bounds) and, via `switchBefore`, to restore a board's own switch R/c
 * on `'free'` boards (SWL-2). Ignored and dropped in `'edit'` and `'restoreFile'`.
 */
export interface RestoreSource {
  lightBase?: ReadonlyMap<number, LightingBase>;
  palette?: ReadonlyMap<number, readonly PaletteEntry[]>;
  ledPages?: ReadonlyMap<string, readonly LedRecord[]>;
  keymap?: ReadonlyMap<string, number>;
  perf?: ReadonlyMap<string, Performance>;
  /** Journal `before` switch triples for `'restoreLocal'` only (SWL-2); dropped in `'edit'` and `'restoreFile'`. */
  switchBefore?: ReadonlyMap<string, SwitchTargetTriple>;
  advanced?: ReadonlyMap<string, AdvancedRecord>;
  profileNames?: ReadonlyMap<number, string>;
  rgbSleep?: number | null;
}

/** Commands applied immediately by the firmware without a save-group commit (§14.6 WR6). */
export const APPLIED_AT_ONCE: readonly (readonly [number, number, number])[] = Object.freeze([
  Object.freeze([FAMILY.GLOBAL, 0x03, 0x02] as const), // profile select
  Object.freeze([FAMILY.GLOBAL, 0x03, 0x04] as const), // profile name
  Object.freeze([FAMILY.GLOBAL, 0x0d, 0x00] as const), // RGB sleep
]);

export function isAppliedAtOnce(payload: readonly number[]): boolean {
  return APPLIED_AT_ONCE.some(([a, b, c]) => payload[0] === a && payload[1] === b && payload[2] === c);
}

/** Classifies a write payload into its generic `WriteKind`, `'commit'`, or `null` (read or never-list). */
export function kindOf(payload: readonly number[]): WriteKind | 'commit' | null {
  const [f, op, a, b] = payload;
  if (f === FAMILY.GLOBAL) {
    if (op === 0x02) return 'commit';
    if (op === 0x03 && a === 0x02) return 'profileSelect';
    if (op === 0x03 && a === 0x04) return 'profileName';
    if (op === 0x0d && a === 0x00) return 'rgbSleep';
    return null;
  }
  if (f === FAMILY.LAYOUT && op === 0x04) return 'keymap';
  if (f === FAMILY.PERFORMANCE && op === 0x02) return 'perf';
  if (f === FAMILY.LIGHTING) {
    if (op === 0x02 && b === 0x00) return 'lightBase';
    if (op === 0x02 && b === 0x01) return 'palette';
    if (op === 0x04) return 'ledPage';
    return null;
  }
  if (f === FAMILY.ADVANCED && op === 0x02) return 'advanced';
  return null;
}

/** Save group associated with a non-at-once generic write, or `null` for at-once / commit / disallowed writes. */
export function saveGroupOfWrite(payload: readonly number[]): SaveGroup | null {
  switch (kindOf(payload)) {
    case 'perf': return SAVE_GROUP.PERFORMANCE;
    case 'lightBase':
    case 'palette':
    case 'ledPage': return SAVE_GROUP.LIGHTING;
    case 'keymap': return SAVE_GROUP.LAYOUT;
    case 'advanced': return SAVE_GROUP.ADVANCED;
    default: return null;
  }
}

/** Read payload whose reply must echo the address of `writePayload` (DESIGN §14.7 table). */
export function readBackOf(writePayload: readonly number[]): number[] | null {
  const [f, op, a, b, c] = writePayload;
  if (f === FAMILY.LIGHTING && op === 0x02 && (b === 0x00 || b === 0x01) && a !== undefined) {
    return [FAMILY.LIGHTING, 0x01, a, b];
  }
  if (f === FAMILY.LIGHTING && op === 0x04 && a !== undefined && b !== undefined) {
    return [FAMILY.LIGHTING, 0x03, a, b];
  }
  if (f === FAMILY.LAYOUT && op === 0x04 && a !== undefined && b !== undefined && c !== undefined) {
    return [FAMILY.LAYOUT, 0x03, a, b, c];
  }
  if (f === FAMILY.PERFORMANCE && op === 0x02 && a !== undefined && b !== undefined) {
    return [FAMILY.PERFORMANCE, 0x01, a, b];
  }
  if (f === FAMILY.ADVANCED && op === 0x02 && a !== undefined && b !== undefined) {
    return [FAMILY.ADVANCED, 0x01, a, b, 0x00];
  }
  if (f === FAMILY.GLOBAL && op === 0x03 && a === 0x02) {
    return [FAMILY.GLOBAL, 0x03, 0x01];
  }
  if (f === FAMILY.GLOBAL && op === 0x03 && a === 0x04 && b !== undefined) {
    return [FAMILY.GLOBAL, 0x03, 0x03, b];
  }
  if (f === FAMILY.GLOBAL && op === 0x0d && a === 0x00) {
    return [FAMILY.GLOBAL, 0x0d, 0x01];
  }
  return null;
}

const hexBytes = (bytes: readonly number[]): string =>
  bytes.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');

/** Canonical address string for a read-back payload (used by the commit gate & `ackReadBack`). */
export function readAddressOf(readPayload: readonly number[]): string | null {
  const [f, op, a, b, c] = readPayload;
  if (f === FAMILY.LIGHTING && op === 0x01 && a !== undefined && (b === 0x00 || b === 0x01)) return hexBytes([f, op, a, b]);
  if (f === FAMILY.LIGHTING && op === 0x03 && a !== undefined && b !== undefined) return hexBytes([f, op, a, b]);
  if (f === FAMILY.LAYOUT && op === 0x03 && a !== undefined && b !== undefined && c !== undefined) return hexBytes([f, op, a, b, c]);
  if (f === FAMILY.PERFORMANCE && op === 0x01 && a !== undefined && b !== undefined) return hexBytes([f, op, a, b]);
  if (f === FAMILY.ADVANCED && op === 0x01 && a !== undefined && b !== undefined) return hexBytes([f, op, a, b]);
  if (f === FAMILY.GLOBAL && op === 0x03 && a === 0x01) return hexBytes([f, op, a]);
  if (f === FAMILY.GLOBAL && op === 0x03 && a === 0x03 && b !== undefined) return hexBytes([f, op, a, b]);
  if (f === FAMILY.GLOBAL && op === 0x0d && a === 0x01) return hexBytes([f, op, a]);
  return null;
}

/** Canonical read-back address string for a write payload, or `null` if it has no read-back. */
export function writeAddressOf(writePayload: readonly number[]): string | null {
  const rb = readBackOf(writePayload);
  return rb ? readAddressOf(rb) : null;
}

/** True when `reply` echoes all address bytes of a read-back request (DESIGN §14.7). */
export function readReplyEchoes(readPayload: readonly number[], reply: ArrayLike<number>): boolean {
  const [f, op, a, b, c] = readPayload;
  if (reply[0] !== f || reply[1] !== op) return false;
  if (f === FAMILY.LIGHTING && (op === 0x01 || op === 0x03)) return reply[2] === a && reply[3] === b;
  if (f === FAMILY.LAYOUT && op === 0x03) return reply[2] === a && reply[3] === b && reply[4] === c;
  if (f === FAMILY.PERFORMANCE && op === 0x01) return reply[2] === a && reply[3] === b;
  if (f === FAMILY.ADVANCED && op === 0x01) return reply[2] === a && reply[3] === b;
  if (f === FAMILY.GLOBAL && op === 0x03 && a === 0x01) return reply[2] === 0x01;
  if (f === FAMILY.GLOBAL && op === 0x03 && a === 0x03) return reply[2] === 0x03 && reply[3] === b;
  if (f === FAMILY.GLOBAL && op === 0x0d && a === 0x01) return reply[2] === 0x01;
  return false;
}

const DENY_BOARD_RE = /^[0-9a-fA-F]{8}$/;
const DENY_PROTO_RE = /^\d+\.\d+$/;

/**
 * Evaluates a denylist against `{ boardIdHex, protocol }` (DESIGN MKB §14.1, §14.15 KS1–KS2b).
 * `_mode` is unused and kept in the signature so callers do not change.
 * This is the single place that interprets `WriteDenyEntry` fields. Every ambiguous or malformed case fails closed:
 * - An entry with no selector (`board`, `protocol`, `all`), or any malformed selector (`board` not exactly 8 hex digits
 *   without `0x`, `protocol` not `"a.b"` of two whole numbers, `all` present with a value other than `true`), matches every board.
 * - All present selectors must match (AND). A `boardIdHex` or `protocol` not read yet (null/undefined) counts as a match.
 */
export function denylistMatch(
  list: readonly WriteDenyEntry[],
  target: { boardIdHex?: string | null; protocol?: ProtocolVersion | null },
  _mode: string,
): WriteDenyEntry | null {
  const boardNorm = target.boardIdHex?.toLowerCase() ?? null;
  for (const entry of list) {
    const raw = entry as unknown as Record<string, unknown>;
    const hasAll = 'all' in raw && raw.all !== undefined;
    const hasBoard = 'board' in raw && raw.board !== undefined;
    const hasProto = 'protocol' in raw && raw.protocol !== undefined;

    // Malformed selectors and entries with no selector fail closed (match every board, KS2/KS2b).
    if (!hasAll && !hasBoard && !hasProto) return entry;
    if (hasAll && raw.all !== true) return entry;
    if (hasBoard && (typeof raw.board !== 'string' || !DENY_BOARD_RE.test(raw.board))) return entry;

    let wantMain: number | null = null;
    let wantSub: number | null = null;
    if (hasProto) {
      if (typeof raw.protocol !== 'string' || !DENY_PROTO_RE.test(raw.protocol)) return entry;
      const [mStr, sStr] = raw.protocol.split('.');
      wantMain = Number(mStr);
      wantSub = Number(sStr);
      if (!Number.isSafeInteger(wantMain) || !Number.isSafeInteger(wantSub)) return entry;
    }

    // All present selectors must match (AND); unread boardIdHex / protocol counts as a match.
    if (hasBoard) {
      if (boardNorm !== null && boardNorm !== (raw.board as string).toLowerCase()) continue;
    }
    if (hasProto) {
      if (target.protocol != null && (target.protocol.main !== wantMain || target.protocol.sub !== wantSub)) continue;
    }
    return entry;
  }
  return null;
}

// ------------------------------------------------------------------ §14.8 validation helpers

/** Standard HID keyboard usages 0x04–0xE7 present in KEYCODE_GROUPS (W3). */
const STANDARD_HID_KEYCODES: ReadonlySet<number> = new Set(
  KEYCODE_GROUPS.flatMap((g) => g.codes.map((c) => c.code)).filter((code) => code >= 0x04 && code <= 0xe7),
);

const ALLOWED_COMMIT_GROUPS: ReadonlySet<number> = new Set([
  SAVE_GROUP.PERFORMANCE,
  SAVE_GROUP.LIGHTING,
  SAVE_GROUP.LAYOUT,
  SAVE_GROUP.ADVANCED,
]);

const ALLOWED_SOCD_MODES: ReadonlySet<number> = new Set(SOCD_PAIR_MODES.flat());

const PROFILE_TAGGED_KINDS: ReadonlySet<WriteKind> = new Set([
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName',
]);

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });

const cellKey = (r: number, c: number): string => `${r},${c}`;
const keymapKey = (l: number, r: number, c: number): string => `${l},${r},${c}`;

function isByte(v: number | undefined): v is number {
  return v !== undefined && Number.isInteger(v) && v >= 0 && v <= 0xff;
}

function advancedRecordCodes(rec: AdvancedRecord | undefined): readonly number[] {
  if (!rec) return [];
  switch (rec.type) {
    case 'DKS': return rec.keycodes;
    case 'MPT': return rec.keycodes;
    case 'MT': return rec.keycodes;
    case 'TGL': return [rec.keycode];
    case 'END': return rec.keycodes;
    case 'SOCD': return rec.keycodes;
    case 'RS': return rec.keycodes;
    default: return [];
  }
}

function checkW3Keycode(
  code: number,
  facts: GenericFacts,
  curCode: number | undefined,
  srcCode: number | undefined,
): string | null {
  // Hard bound: BLOCKED_KEYCODES is never lifted (MW3-14).
  if (BLOCKED_KEYCODES.has(code)) {
    return `keycode 0x${code.toString(16).toUpperCase().padStart(4, '0')} is blocked and never written`;
  }
  if (code === 0x0000 || STANDARD_HID_KEYCODES.has(code) || facts.seenCodes.has(code)) return null;
  if (curCode !== undefined && code === curCode) return null;
  if (srcCode !== undefined && code === srcCode) return null;
  return `keycode 0x${code.toString(16).toUpperCase().padStart(4, '0')} was not seen on this keyboard (W3)`;
}

function checkLightingArea(area: number | undefined, facts: GenericFacts): { idx: number } | string {
  if (!facts.lightingAreas) return 'lighting areas (02 08 00) not read on this connection';
  if (facts.lightingAreas.truncated) return 'lighting areas list (02 08 00) is truncated';
  if (area !== 0 && area !== 1) return `lighting area ${area} exceeds AE64 cap 0–1`;
  const idx = facts.lightingAreas.shapes.findIndex((s) => s.id === area);
  if (idx < 0) return `lighting area ${area} is not listed by this keyboard`;
  return { idx };
}

function checkProfileReady(facts: GenericFacts): string | null {
  if (facts.profileCount === null || facts.profileCount < 1 || facts.profileCount > 4) {
    return `profile count ${facts.profileCount ?? 'unknown'} must be 1–4 for profile-tagged writes`;
  }
  if (facts.activeProfile === null || facts.activeProfile < 0 || facts.activeProfile >= facts.profileCount) {
    return 'active profile (02 03 01) not read with echo on this connection';
  }
  return null;
}

function checkLightBase(payload: readonly number[], facts: GenericFacts, localSource?: RestoreSource): string | null {
  const area = payload[2];
  const areaCheck = checkLightingArea(area, facts);
  if (typeof areaCheck === 'string') return areaCheck;
  if (payload.length < 10) return 'lighting base payload too short';
  const cur = facts.lightBase.get(area);
  if (!cur) return `lighting base for area ${area} not read in current profile`;
  const src = localSource?.lightBase?.get(area);

  const openMode = payload[4];
  const mode = payload[5];
  const brightness = payload[6];
  const speed = payload[7];
  const direction = payload[8];
  const paletteIndex = payload[9];
  if (!isByte(openMode) || !isByte(mode) || !isByte(brightness) || !isByte(speed) || !isByte(direction) || !isByte(paletteIndex)) {
    return 'lighting base byte out of range';
  }

  // W5: open mode 0, or board's own non-zero value (policy lifted by cur/localSource).
  const knownOpen = facts.openModes.get(area);
  if (openMode !== 0 && openMode !== knownOpen && openMode !== cur.openMode && openMode !== src?.openMode) {
    return `open mode ${openMode} is not this keyboard's reported non-zero open mode (${knownOpen ?? 'none'})`;
  }

  const maxModes = facts.lightingAreas!.areas[areaCheck.idx]?.modes ?? 0;
  if (!(mode >= 0 && mode < maxModes) && mode !== cur.mode && mode !== src?.mode) {
    return `lighting mode ${mode} out of range 0–${Math.max(0, maxModes - 1)}`;
  }
  if (brightness > 100 && brightness !== cur.brightness && brightness !== src?.brightness) {
    return `brightness ${brightness} out of range 0–100`;
  }
  if (speed > 100 && speed !== cur.speed && speed !== src?.speed) {
    return `speed ${speed} out of range 0–100`;
  }
  if (direction !== 0 && direction !== 1) return `direction ${direction} out of range 0–1`;
  if (paletteIndex >= PALETTE_SIZE) return `palette index ${paletteIndex} out of range 0–${PALETTE_SIZE - 1}`;
  return null;
}

function checkPalette(payload: readonly number[], facts: GenericFacts): string | null {
  const area = payload[2];
  const areaCheck = checkLightingArea(area, facts);
  if (typeof areaCheck === 'string') return areaCheck;
  if (payload.length < 4 + PALETTE_SIZE * 4) return 'palette payload too short';
  const cur = facts.palette.get(area);
  if (!cur || cur.length < PALETTE_SIZE) return `palette for area ${area} not read in current profile`;
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const o = 4 + i * 4;
    if (!isByte(payload[o]) || !isByte(payload[o + 1]) || !isByte(payload[o + 2]) || !isByte(payload[o + 3])) {
      return `palette entry ${i} byte out of range`;
    }
    if (payload[o + 3] !== cur[i].hue) {
      return `palette entry ${i} hue ${payload[o + 3]} differs from board's last read ${cur[i].hue}`;
    }
  }
  return null;
}

function checkLedPage(payload: readonly number[], facts: GenericFacts): string | null {
  const area = payload[2];
  const page = payload[3];
  const areaCheck = checkLightingArea(area, facts);
  if (typeof areaCheck === 'string') return areaCheck;
  const shape = facts.lightingAreas!.shapes[areaCheck.idx];
  // Matrix area only: rows 2–6, cols 1–21. Strips (rows === 1) are never written on generic.
  if (!(shape.rows >= 2 && shape.rows <= LED_MATRIX_ROWS && shape.cols >= 1 && shape.cols <= LED_MATRIX_COLS)) {
    return `area ${area} (${shape.rows}x${shape.cols}) is not a writable matrix area`;
  }
  const count = shape.rows * LED_MATRIX_COLS;
  const maxPages = Math.ceil(count / LED_RECORDS_PER_PACKET);
  if (!isByte(page) || page > 8 || page >= maxPages) {
    return `LED page ${page} out of range 0–${Math.min(8, maxPages - 1)} for ${count} LEDs`;
  }
  if (!facts.ledPages.has(`${area},${page}`)) {
    return `LED page ${area},${page} not read in current profile`;
  }
  for (let i = 0; i < LED_RECORDS_PER_PACKET; i++) {
    const o = 4 + i * 4;
    const b = payload[o] ?? 0;
    const g = payload[o + 1] ?? 0;
    const r = payload[o + 2] ?? 0;
    const flag = payload[o + 3] ?? 0;
    if (!isByte(b) || !isByte(g) || !isByte(r) || !isByte(flag)) return `LED record ${i} byte out of range`;
    const idx = page * LED_RECORDS_PER_PACKET + i;
    if (idx >= count) {
      if (b !== 0 || g !== 0 || r !== 0 || flag !== 0) {
        return `LED record ${idx} past count ${count} must be all zero`;
      }
    } else if (flag !== 0x00 && flag !== 0xff) {
      return `LED record ${idx} flag 0x${flag.toString(16)} must be 00 or FF`;
    }
  }
  return null;
}

function checkKeymap(payload: readonly number[], facts: GenericFacts, localSource?: RestoreSource): string | null {
  const layer = payload[2];
  const row = payload[3];
  const col = payload[4];
  if (!isByte(layer) || layer > 3) return `layer ${layer} out of range 0–3`;
  if (!facts.keymapLayersRead.has(layer)) return `layer ${layer} not read (03 01) in current profile`;
  if (!isByte(row) || !isByte(col) || !facts.keyCells.has(cellKey(row, col))) {
    return `cell ${row},${col} is not a key in this keyboard's layout`;
  }
  const kk = keymapKey(layer, row, col);
  const curCode = facts.keymap.get(kk);
  if (curCode === undefined) return `keymap cell ${layer}:${row},${col} not read in current profile`;
  // W3: a cell holding a blocked code is read-only on generic.
  if (BLOCKED_KEYCODES.has(curCode)) {
    return `cell ${layer}:${row},${col} holds blocked keycode 0x${curCode.toString(16).toUpperCase().padStart(4, '0')} and is read-only`;
  }
  if (payload.length < 7 || !isByte(payload[5]) || !isByte(payload[6])) return 'keymap payload too short';
  const code = read16(payload, 5);
  return checkW3Keycode(code, facts, curCode, localSource?.keymap?.get(kk));
}

const tripleKey = (id: number, rangeMax: number, coefficient: number): string => `${id}:${rangeMax}:${coefficient}`;

function isValidKnownRow(row: KnownSwitchRow): boolean {
  return Number.isInteger(row.id)
    && row.id >= FW_AXIS.idMin
    && row.id <= 0xffff
    && Number.isInteger(row.rangeMax)
    && row.rangeMax >= SWITCH_BOUNDS.rangeMin
    && row.rangeMax <= SWITCH_BOUNDS.rangeMax
    && Number.isInteger(row.coefficient)
    && row.coefficient >= SWITCH_BOUNDS.coefMin
    && row.coefficient <= SWITCH_BOUNDS.coefMax;
}

const SHARED_KNOWN_TRIPLES: ReadonlySet<string> = new Set(
  SHARED_SWITCHES.filter(isValidKnownRow).map((r) => tripleKey(r.id, r.rangeMax, r.coefficient)),
);

function buildExtraKnownTriples(knownRows?: readonly KnownSwitchRow[]): Set<string> | null {
  let extra: Set<string> | null = null;
  if (knownRows?.length) {
    for (const row of knownRows) {
      if (!isValidKnownRow(row)) continue;
      if (!extra) extra = new Set();
      extra.add(tripleKey(row.id, row.rangeMax, row.coefficient));
    }
  }
  return extra;
}

function isKnownTriple(
  id: number,
  rangeMax: number,
  coefficient: number,
  extra: ReadonlySet<string> | null,
): boolean {
  const k = tripleKey(id, rangeMax, coefficient);
  return SHARED_KNOWN_TRIPLES.has(k) || (extra !== null && extra.has(k));
}

// D-2: a witness proves the layout on this connection when its `first` is known and the board still shows `wrote` now.
function matchesWitness(
  witness: SwitchWitness | undefined,
  facts: GenericFacts,
  extra: ReadonlySet<string> | null,
): boolean {
  if (!witness || !witness.first || !witness.wrote) return false;
  if (!isByte(witness.row) || !isByte(witness.col)) return false;
  const { first, wrote } = witness;
  if (
    !Number.isInteger(first.axisV2Id)
    || !Number.isInteger(first.rangeUm)
    || !Number.isInteger(first.coefficient)
    || !Number.isInteger(wrote.rangeUm)
    || !Number.isInteger(wrote.coefficient)
  ) {
    return false;
  }
  const wck = cellKey(witness.row, witness.col);
  if (!facts.keyCells.has(wck)) return false;
  const cur = facts.perf.get(wck);
  if (!cur) return false;
  if (!isKnownTriple(first.axisV2Id, first.rangeUm, first.coefficient, extra)) return false;
  if (cur.axisV2Id !== first.axisV2Id) return false;
  if (cur.axisRangeMax !== wrote.rangeUm || cur.axisCoefficient !== wrote.coefficient) return false;
  return true;
}

function hasKnownSwitchTriple(
  facts: GenericFacts,
  knownRows?: readonly KnownSwitchRow[],
  witness?: SwitchWitness,
): boolean {
  const extra = buildExtraKnownTriples(knownRows);
  for (const p of facts.perf.values()) {
    if (isKnownTriple(p.axisV2Id, p.axisRangeMax, p.axisCoefficient, extra)) return true;
  }
  return matchesWitness(witness, facts, extra);
}

/**
 * Pure SWL-2 precondition check for arming or sending a generic switch target.
 * Returns `null` when allowed, or a refusal reason string.
 */
export function checkSwitchTarget(
  target: ArmedSwitch,
  facts: GenericFacts,
  opts: SwitchTargetOptions = {},
): string | null {
  if (
    !Number.isInteger(target.profile)
    || !Number.isInteger(target.row)
    || !Number.isInteger(target.col)
    || !Number.isInteger(target.axisV2Id)
    || !Number.isInteger(target.rangeUm)
    || !Number.isInteger(target.coefficient)
  ) {
    return 'switch target fields must be integers';
  }
  if (facts.activeProfile === null || facts.activeProfile !== target.profile) {
    return `active profile (${facts.activeProfile ?? 'unknown'}) does not match switch target profile ${target.profile}`;
  }
  if (facts.switchKind !== 'free') {
    return `board switch list kind (${facts.switchKind ?? 'unread'}) must be 'free'`;
  }
  const ck = cellKey(target.row, target.col);
  if (!isByte(target.row) || !isByte(target.col) || !facts.keyCells.has(ck)) {
    return `cell ${target.row},${target.col} is not a key in this keyboard's layout`;
  }
  const cur = facts.perf.get(ck);
  if (!cur) {
    return `performance for ${target.row},${target.col} not read in current profile`;
  }
  if (target.axisV2Id !== cur.axisV2Id) {
    return `switch target axisV2Id ${target.axisV2Id} differs from latest read ${cur.axisV2Id}`;
  }
  if (target.axisV2Id < FW_AXIS.idMin || target.axisV2Id > 0xffff) {
    return `switch axisV2Id ${target.axisV2Id} outside ${FW_AXIS.idMin}–65535`;
  }
  if (!Number.isInteger(cur.axisRangeMax) || cur.axisRangeMax < FW_AXIS.rangeMin || cur.axisRangeMax > FW_AXIS.rangeMax) {
    return `key rangeMax ${cur.axisRangeMax} µm outside FW_AXIS ${FW_AXIS.rangeMin}–${FW_AXIS.rangeMax}`;
  }
  if (!Number.isInteger(cur.axisCoefficient) || cur.axisCoefficient < FW_AXIS.coefMin || cur.axisCoefficient > 0xffff) {
    return `key coefficient ${cur.axisCoefficient} outside ${FW_AXIS.coefMin}–65535`;
  }
  if (cur.mode !== 0 && cur.mode !== 1 && cur.mode !== 2) {
    return `key performance mode ${String(cur.mode)} invalid`;
  }
  if (target.origin === 'list') {
    if (target.rangeUm < SWITCH_BOUNDS.rangeMin || target.rangeUm > SWITCH_BOUNDS.rangeMax) {
      return `switch target range ${target.rangeUm} µm outside SWITCH_BOUNDS ${SWITCH_BOUNDS.rangeMin}–${SWITCH_BOUNDS.rangeMax}`;
    }
    if (target.coefficient < SWITCH_BOUNDS.coefMin || target.coefficient > SWITCH_BOUNDS.coefMax) {
      return `switch target coefficient ${target.coefficient} outside SWITCH_BOUNDS ${SWITCH_BOUNDS.coefMin}–${SWITCH_BOUNDS.coefMax}`;
    }
    if (!hasKnownSwitchTriple(facts, opts.knownRows, opts.witness)) {
      return 'no read key matches a known switch triple';
    }
  } else if (target.origin === 'first') {
    if (target.rangeUm < FW_AXIS.rangeMin || target.rangeUm > FW_AXIS.rangeMax) {
      return `switch target range ${target.rangeUm} µm outside FW_AXIS ${FW_AXIS.rangeMin}–${FW_AXIS.rangeMax}`;
    }
    if (target.coefficient < FW_AXIS.coefMin || target.coefficient > 0xffff) {
      return `switch target coefficient ${target.coefficient} outside ${FW_AXIS.coefMin}–65535`;
    }
    const first = opts.firsts?.get(ck);
    if (
      !first
      || first.axisV2Id !== target.axisV2Id
      || first.rangeUm !== target.rangeUm
      || first.coefficient !== target.coefficient
    ) {
      return `switch target for ${target.row},${target.col} does not match recorded first switch`;
    }
    // D-1: 'first' returns this board's own recorded triple, so it does not ask R5 or use a witness.
  } else {
    return `switch target origin '${String(target.origin)}' invalid`;
  }
  return null;
}

function checkPerf(
  payload: readonly number[],
  facts: GenericFacts,
  writeMode: GenericWriteMode,
  localSource?: RestoreSource,
  armed?: ArmedSwitchState | null,
): string | null {
  const row = payload[2];
  const col = payload[3];
  if (!isByte(row) || !isByte(col) || !facts.keyCells.has(cellKey(row, col))) {
    return `cell ${row},${col} is not a key in this keyboard's layout`;
  }
  if (facts.stepUm === null || facts.stepUm < 1 || facts.stepUm > 100) {
    return `RT precision step (${facts.stepUm ?? 'unknown'} µm) not read or outside 1–100 µm`;
  }
  if (payload.length < 27) return 'performance payload too short';
  const ck = cellKey(row, col);
  const cur = facts.perf.get(ck);
  if (!cur) return `performance for ${row},${col} not read in current profile`;
  const src = localSource?.perf?.get(ck);

  const mode = payload[4];
  const np = read16(payload, 5);
  const nr = read16(payload, 7);
  const rt1 = read16(payload, 9);
  const rtp = read16(payload, 11);
  const rtr = read16(payload, 13);
  const pd = read16(payload, 15);
  const rd = read16(payload, 17);
  const axis = payload[19];
  const calibrate = payload[20];
  const axisV2Id = read16(payload, 21);
  const axisRangeMax = read16(payload, 23);
  const axisCoefficient = read16(payload, 25);

  // W1a hard bound: axis, calibrate, and axisV2Id must equal the latest 04 01 read in every mode.
  if (axis !== cur.axis) return `sensor field axis would change (${cur.axis} → ${axis})`;
  if (calibrate !== cur.calibrate) return `sensor field calibrate would change (${cur.calibrate} → ${calibrate})`;
  if (axisV2Id !== cur.axisV2Id) {
    return `switch triple would change (${cur.axisV2Id}/${cur.axisRangeMax}/${cur.axisCoefficient} → ${axisV2Id}/${axisRangeMax}/${axisCoefficient})`;
  }

  // W1b–e: unchanged R/c takes today's path; changed R/c requires an unused edit arm (c) or restoreLocal switchBefore (d).
  const rcChanged = axisRangeMax !== cur.axisRangeMax || axisCoefficient !== cur.axisCoefficient;
  if (rcChanged) {
    if (writeMode === 'edit') {
      if (!armed) {
        return `switch triple would change (${cur.axisV2Id}/${cur.axisRangeMax}/${cur.axisCoefficient} → ${axisV2Id}/${axisRangeMax}/${axisCoefficient})`;
      }
      if (armed.used) {
        return 'armed switch target was already used';
      }
      const at = armed.target;
      if (at.row !== row || at.col !== col) {
        return `armed switch target is for cell ${at.row},${at.col}, not ${row},${col}`;
      }
      if (at.axisV2Id !== axisV2Id || at.rangeUm !== axisRangeMax || at.coefficient !== axisCoefficient) {
        return `frame switch triple (${axisV2Id}/${axisRangeMax}/${axisCoefficient}) does not match armed target (${at.axisV2Id}/${at.rangeUm}/${at.coefficient})`;
      }
      const targetErr = checkSwitchTarget(at, facts, armed.opts);
      if (targetErr) return targetErr;
    } else if (writeMode === 'restoreLocal') {
      const sb = localSource?.switchBefore?.get(ck);
      if (!sb) {
        return `switch triple would change (${cur.axisV2Id}/${cur.axisRangeMax}/${cur.axisCoefficient} → ${axisV2Id}/${axisRangeMax}/${axisCoefficient})`;
      }
      if (sb.axisV2Id !== axisV2Id || sb.rangeUm !== axisRangeMax || sb.coefficient !== axisCoefficient) {
        return `frame switch triple (${axisV2Id}/${axisRangeMax}/${axisCoefficient}) does not match restore switchBefore (${sb.axisV2Id}/${sb.rangeUm}/${sb.coefficient})`;
      }
      if (facts.switchKind !== 'free') {
        return `board switch list kind (${facts.switchKind ?? 'unread'}) must be 'free'`;
      }
      if (axisV2Id < FW_AXIS.idMin) {
        return `switch axisV2Id ${axisV2Id} below ${FW_AXIS.idMin}`;
      }
      if (axisCoefficient < FW_AXIS.coefMin || axisCoefficient > 0xffff) {
        return `switch coefficient ${axisCoefficient} outside ${FW_AXIS.coefMin}–65535`;
      }
    } else {
      return `switch triple would change (${cur.axisV2Id}/${cur.axisRangeMax}/${cur.axisCoefficient} → ${axisV2Id}/${axisRangeMax}/${axisCoefficient})`;
    }
  }

  const rangeUm = axisRangeMax;
  if (rangeUm < FW_AXIS.rangeMin || rangeUm > FW_AXIS.rangeMax) {
    return `key rangeMax ${rangeUm} µm outside FW_AXIS ${FW_AXIS.rangeMin}–${FW_AXIS.rangeMax}`;
  }

  if (mode !== 0 && mode !== 1 && mode !== 2) return `performance mode ${mode} invalid`;
  if (mode === 2 && !supportsIntervalRt(facts.protocol) && cur.mode !== 2) {
    return 'mode 2 requires protocol 1.3.0.0+ or key already reporting mode 2';
  }

  // Hard bound: every distance <= key's own rangeMax (never lifted, even on restoreLocal).
  const allDists: readonly [string, number][] = [
    ['normalPress', np], ['normalRelease', nr], ['rtFirstTouch', rt1],
    ['rtPress', rtp], ['rtRelease', rtr], ['pressDeadStroke', pd], ['releaseDeadStroke', rd],
  ];
  for (const [name, um] of allDists) {
    if (um > rangeUm) return `${name} ${um} µm exceeds key rangeMax ${rangeUm} µm`;
  }

  const stepUm = facts.stepUm;
  const floorUm = Math.max(stepUm, 100); // max(step, 0.1 mm)
  const copied = (um: number, field: keyof Performance): boolean =>
    um === mmToUm(cur[field] as number) || (src !== undefined && um === mmToUm(src[field] as number));

  const checkPolicyDist = (name: keyof Performance, um: number, minUm: number, capUm: number): string | null => {
    if (copied(um, name)) return null;
    if (um % stepUm !== 0) return `${name} ${um} µm is off the ${stepUm} µm step grid`;
    if (um < minUm) return `${name} ${um} µm is below minimum ${minUm} µm`;
    if (um > Math.min(capUm, rangeUm)) return `${name} ${um} µm exceeds cap ${Math.min(capUm, rangeUm)} µm`;
    return null;
  };

  const errNp = checkPolicyDist('normalPress', np, floorUm, 4000);
  if (errNp) return errNp;
  const errRt1 = checkPolicyDist('rtFirstTouch', rt1, floorUm, 4000);
  if (errRt1) return errRt1;
  const errRtp = checkPolicyDist('rtPress', rtp, floorUm, 2000);
  if (errRtp) return errRtp;
  const errRtr = checkPolicyDist('rtRelease', rtr, floorUm, 2000);
  if (errRtr) return errRtr;
  const allowedSeenRelease = writeMode === 'edit' && nr <= np && (facts.seenNormalReleases.get(ck)?.has(nr) ?? false);
  if (nr !== np && !copied(nr, 'normalRelease') && !allowedSeenRelease) {
    return `normalRelease ${nr} µm must equal normalPress ${np} µm or stay unchanged`;
  }
  const errPd = checkPolicyDist('pressDeadStroke', pd, 0, 1000);
  if (errPd) return errPd;
  const errRd = checkPolicyDist('releaseDeadStroke', rd, 0, 1000);
  if (errRd) return errRd;
  return null;
}

function checkAdvanced(payload: readonly number[], facts: GenericFacts, localSource?: RestoreSource): string | null {
  const row = payload[2];
  const col = payload[3];
  const type = payload[4];
  if (!isByte(row) || !isByte(col) || !facts.keyCells.has(cellKey(row, col))) {
    return `cell ${row},${col} is not a key in this keyboard's layout`;
  }
  const ck = cellKey(row, col);
  const curAdv = facts.advanced.get(ck);
  if (!curAdv) return `advanced record for ${row},${col} not read in current profile`;
  if (curAdv.type === 'UNKNOWN') return `advanced record for ${row},${col} did not decode and is read-only`;
  const curCodes = advancedRecordCodes(curAdv);
  for (const code of curCodes) {
    if (BLOCKED_KEYCODES.has(code)) {
      return `advanced record for ${row},${col} holds blocked keycode 0x${code.toString(16).toUpperCase().padStart(4, '0')} and is read-only`;
    }
  }
  const curPerf = facts.perf.get(ck);
  if (!curPerf) return `performance for ${row},${col} not read in current profile`;
  const rangeUm = curPerf.axisRangeMax;
  if (rangeUm < FW_AXIS.rangeMin || rangeUm > FW_AXIS.rangeMax) {
    return `key rangeMax ${rangeUm} µm outside FW_AXIS ${FW_AXIS.rangeMin}–${FW_AXIS.rangeMax}`;
  }
  const srcAdv = localSource?.advanced?.get(ck);

  if (type === 0) return null;
  if (type === 1) {
    // DKS: 06 02 r c 01 k0..3(8) trp0..3(4) db1(2) db2(2) = 21 bytes
    if (payload.length < 21) return 'DKS payload too short';
    for (let i = 0; i < 4; i++) {
      const code = read16(payload, 5 + i * 2);
      const err = checkW3Keycode(code, facts, curAdv.type === 'DKS' ? curAdv.keycodes[i] : undefined, srcAdv?.type === 'DKS' ? srcAdv.keycodes[i] : undefined);
      if (err) return err;
    }
    const db1 = read16(payload, 17);
    const db2 = read16(payload, 19);
    const maxUm = Math.min(3300, rangeUm);
    const curDbs = curAdv.type === 'DKS' ? curAdv.deadzones.map(mmToUm) : undefined;
    const srcDbs = srcAdv?.type === 'DKS' ? srcAdv.deadzones.map(mmToUm) : undefined;
    for (const [idx, db] of [[0, db1], [1, db2]] as const) {
      if (db > rangeUm) return `DKS deadzone ${db} µm exceeds key rangeMax ${rangeUm} µm`;
      const isCopied = curDbs?.[idx] === db || srcDbs?.[idx] === db;
      if (!isCopied) {
        if (db % 100 !== 0) return `DKS deadzone ${db} µm is not on 0.1 mm step`;
        if (db < 100 || db > maxUm) return `DKS deadzone ${db} µm out of range 100–${maxUm} µm`;
      }
    }
    return null;
  }
  if (type === 2) {
    // MPT: 06 02 r c 02 k0..2(6) d0..2(6) = 17 bytes
    if (payload.length < 17) return 'MPT payload too short';
    for (let i = 0; i < 3; i++) {
      const code = read16(payload, 5 + i * 2);
      const err = checkW3Keycode(code, facts, curAdv.type === 'MPT' ? curAdv.keycodes[i] : undefined, srcAdv?.type === 'MPT' ? srcAdv.keycodes[i] : undefined);
      if (err) return err;
    }
    const depths = [read16(payload, 11), read16(payload, 13), read16(payload, 15)];
    if (!(depths[0] > 0 && depths[0] < depths[1] && depths[1] < depths[2])) {
      return `MPT depths ${depths.join(',')} must be strictly increasing and > 0`;
    }
    const maxUm = Math.max(300, Math.floor(rangeUm / 100) * 100);
    const curDepths = curAdv.type === 'MPT' ? curAdv.depths.map(mmToUm) : undefined;
    const srcDepths = srcAdv?.type === 'MPT' ? srcAdv.depths.map(mmToUm) : undefined;
    for (let i = 0; i < 3; i++) {
      const d = depths[i];
      if (d > rangeUm) return `MPT depth ${d} µm exceeds key rangeMax ${rangeUm} µm`;
      const isCopied = curDepths?.[i] === d || srcDepths?.[i] === d;
      if (!isCopied) {
        if (d % 100 !== 0) return `MPT depth ${d} µm is not on 0.1 mm step`;
        if (d < 100 || d > maxUm) return `MPT depth ${d} µm out of range 100–${maxUm} µm`;
      }
    }
    return null;
  }
  if (type === 6 || type === 7) {
    // SOCD (14 bytes) / RS (13 bytes)
    if (payload.length < (type === 6 ? 14 : 13)) return `${type === 6 ? 'SOCD' : 'RS'} payload too short`;
    const pr = payload[5];
    const pc = payload[6];
    if (!isByte(pr) || !isByte(pc) || !facts.keyCells.has(cellKey(pr, pc))) {
      return `partner cell ${pr},${pc} is not a key in this keyboard's layout`;
    }
    if (pr === row && pc === col) return 'partner cell must differ from key cell';
    for (let i = 0; i < 2; i++) {
      const code = read16(payload, 7 + i * 2);
      const err = checkW3Keycode(
        code,
        facts,
        (curAdv.type === 'SOCD' || curAdv.type === 'RS') ? curAdv.keycodes[i] : undefined,
        (srcAdv?.type === 'SOCD' || srcAdv?.type === 'RS') ? srcAdv.keycodes[i] : undefined,
      );
      if (err) return err;
    }
    const delay = read16(payload, 11);
    if (delay > 50) return `pair delay ${delay} ms out of range 0–50 ms`;
    if (type === 6 && !ALLOWED_SOCD_MODES.has(payload[13])) {
      return `SOCD mode byte ${payload[13]} not allowed`;
    }
    return null;
  }
  return `advanced type ${type} is never allowed on generic`;
}

function checkProfileSelect(payload: readonly number[], facts: GenericFacts): string | null {
  const p = payload[3];
  const limit = Math.min(facts.profileCount!, 4);
  if (!isByte(p) || p >= limit) return `profile ${p} out of range 0–${limit - 1}`;
  return null;
}

function checkProfileName(payload: readonly number[], facts: GenericFacts): string | null {
  const p = payload[3];
  const limit = Math.min(facts.profileCount!, 4);
  if (!isByte(p) || p >= limit) return `profile ${p} out of range 0–${limit - 1}`;
  if (!facts.profileNames.has(p)) return `profile ${p} name (02 03 03) not read with echo on this connection`;
  const raw = payload.slice(4);
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end--;
  const nameBytes = raw.slice(0, end);
  if (nameBytes.length < 1 || nameBytes.length > 32) {
    return `profile name length ${nameBytes.length} bytes out of range 1–32`;
  }
  for (const b of nameBytes) {
    if (!isByte(b) || b === 0x00 || b === 0xff) return 'profile name contains invalid byte';
  }
  try {
    UTF8_STRICT.decode(Uint8Array.from(nameBytes));
  } catch {
    return 'profile name is not valid UTF-8 (split or invalid character)';
  }
  return null;
}

function checkRgbSleep(payload: readonly number[], facts: GenericFacts): string | null {
  if (facts.rgbSleep === null) return 'RGB sleep (02 0D 01) not read with echo on this connection';
  if (payload.length < 5 || !isByte(payload[3]) || !isByte(payload[4])) return 'RGB sleep payload too short';
  const minutes = read16(payload, 3);
  if (minutes > 120) return `RGB sleep ${minutes} min out of range 0–120`;
  return null;
}

/**
 * The failed `03 05 r` key with the lowest row, rows beyond GENERIC_ROWS included (row 10 = `03 05 0a`, DESIGN v6.24
 * §14.6 / RG6). Keys come from addressFailureKey (two hex digits); an unparsable row sorts last but still counts.
 */
function lowestFailedLayoutRow(addressFailures: ReadonlySet<string>): string | null {
  let bestKey: string | null = null;
  let bestRow = Infinity;
  for (const addr of addressFailures) {
    if (!addr.startsWith('03 05 ')) continue;
    const rowStr = addr.slice(6);
    const row = /^[0-9a-f]{2}$/i.test(rowStr) ? parseInt(rowStr, 16) : Infinity;
    if (bestKey === null || row < bestRow) {
      bestRow = row;
      bestKey = addr;
    }
  }
  return bestKey;
}

/**
 * S2F-R5 (§14.6): single shared address-failure table & walk order for Lock 2, `featureChecks`, `checkJobRow`,
 * rule-(a) drop text (`addressFailureText`), and the §14.12 restore check.
 * Returns the first failed address key (lowercase hex, as stored in `t.addressFailures`) that turns `kind` off, or `null`.
 */
export function failedAddressFor(
  kind: WriteKind,
  addressFailures: ReadonlySet<string>,
  nameProfile?: number,
): string | null {
  if (addressFailures.size === 0) return null;
  if (kind === 'rgbSleep') {
    return addressFailures.has('02 0d 01') ? '02 0d 01' : null;
  }
  // All other kinds are profile-tagged: 02 03 00, then 02 03 01 first.
  if (addressFailures.has('02 03 00')) return '02 03 00';
  if (addressFailures.has('02 03 01')) return '02 03 01';
  switch (kind) {
    case 'perf':
    case 'advanced': {
      const row = lowestFailedLayoutRow(addressFailures);
      if (row) return row;
      return addressFailures.has('02 0c 00') ? '02 0c 00' : null;
    }
    case 'keymap':
      return lowestFailedLayoutRow(addressFailures);
    case 'lightBase':
    case 'palette':
    case 'ledPage':
      return addressFailures.has('02 08 00') ? '02 08 00' : null;
    case 'profileName': {
      if (isByte(nameProfile)) {
        const key = `02 03 03 ${nameProfile.toString(16).padStart(2, '0')}`;
        if (addressFailures.has(key)) return key;
      }
      return null;
    }
    case 'profileSelect':
      return null;
  }
}

/**
 * S2F-R5 (§14.6): formats a failed address key from `t.addressFailures` for user-visible WR10 notices —
 * upper-case hex, dropping `p` for profile-name reads (`02 03 03`, `02 0C 00`, `02 0D 01`, `03 05 0A`).
 */
export function formatFailedAddress(addr: string): string {
  const upper = addr.toUpperCase();
  if (upper.startsWith('02 03 03 ')) return '02 03 03';
  return upper;
}

/**
 * S2F-R1 / S2F-R5 (§14.6, §14.7): Lock 2 refuses at once any write kind turned off by an address failure
 * recorded on this connection, using `failedAddressFor` so Lock 2 and the store rows agree on order and reason.
 */
function checkAddressFailures(
  payload: readonly number[],
  kind: WriteKind,
  addressFailures: ReadonlySet<string>,
): string | null {
  const addr = failedAddressFor(kind, addressFailures, kind === 'profileName' ? payload[3] : undefined);
  if (!addr) return null;
  if (addr === '02 03 00') return 'profile count (02 03 00) failed address check on this connection';
  if (addr === '02 03 01') return 'active profile (02 03 01) failed address echo on this connection';
  if (addr.startsWith('02 03 03 ')) return `profile name (${addr.toUpperCase()}) failed address echo on this connection`;
  if (addr === '02 0d 01') return 'RGB sleep (02 0D 01) failed address echo on this connection';
  if (addr === '02 08 00') return 'lighting areas (02 08 00) failed address check on this connection';
  if (addr === '02 0c 00') return 'RT precision step (02 0C 00) failed address check on this connection';
  // failedAddressFor returns nothing else: what is left is a layout row `03 05 r`.
  return `layout row (${addr.toUpperCase()}) failed address check on this connection`;
}

/**
 * Pure Lock-2 validator for generic writes (DESIGN MKB §14.7 S2F-R1, §14.8, §14.13).
 * Returns `null` when allowed, or a refusal reason string.
 */
export function checkGenericWrite(
  payload: readonly number[],
  facts: GenericFacts,
  features: ReadonlySet<WriteKind>,
  mode: GenericWriteMode,
  source?: RestoreSource,
  addressFailures?: ReadonlySet<string>,
  armedSwitch?: ArmedSwitchState | null,
): string | null {
  const kind = kindOf(payload);
  if (kind === null) return 'command is never allowed on a generic keyboard';
  if (kind === 'commit') {
    const group = payload[2];
    if (!isByte(group) || !ALLOWED_COMMIT_GROUPS.has(group)) {
      return `save group ${group} is never allowed on a generic keyboard`;
    }
    return null;
  }
  if (!features.has(kind)) return `write kind '${kind}' is not enabled in this grant`;
  if (addressFailures) {
    const addrErr = checkAddressFailures(payload, kind, addressFailures);
    if (addrErr) return addrErr;
  }
  if (PROFILE_TAGGED_KINDS.has(kind)) {
    const profErr = checkProfileReady(facts);
    if (profErr) return profErr;
  }
  // Source records (including `switchBefore`) apply ONLY in 'restoreLocal' and are dropped for 'edit' and 'restoreFile' (WR4).
  const localSource = mode === 'restoreLocal' ? source : undefined;
  switch (kind) {
    case 'lightBase': return checkLightBase(payload, facts, localSource);
    case 'palette': return checkPalette(payload, facts);
    case 'ledPage': return checkLedPage(payload, facts);
    case 'keymap': return checkKeymap(payload, facts, localSource);
    case 'perf': return checkPerf(payload, facts, mode, localSource, armedSwitch);
    case 'advanced': return checkAdvanced(payload, facts, localSource);
    case 'profileSelect': return checkProfileSelect(payload, facts);
    case 'profileName': return checkProfileName(payload, facts);
    case 'rgbSleep': return checkRgbSleep(payload, facts);
  }
}
