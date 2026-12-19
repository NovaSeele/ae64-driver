// Advanced keys (family 06) for the active profile: DKS, MPT, SOCD and Rappy Snappy editors write;
// MT / TGL / END are decoded and shown read-only. Behaviour follows reference AE64_PROTOCOL.md
// ("Advanced keys and macros") and dks.js / mpt.js / rappy.js / profiles.js.
//
// Write path (one change = remove the edited assignment and/or add its new version):
//   history.push → sync.enqueue(one job per change) → sync.flush()
//   job.write  : read every involved key's record and refuse keys owned by another assignment,
//                snapshot each key's Performance, clear keys leaving the assignment, write the new record(s)
//   sync       : commit(SAVE_GROUP.ADVANCED)
//   job.verify : read every involved record back and compare every field, then restore the Hall tuning the
//                firmware resets (setPerformance with the pre-write values, read back) + commit(PERFORMANCE).
// A change is several dependent packets, so it is one sync job: the sync store already runs each batch inside
// one withTransport({ exclusive: true }) call, which keeps pollers out while the job runs.
import { defineStore } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';
import { BaseTransport, KEYCODE_GROUPS, SAVE_GROUP, SOCD_PAIR_MODES, keycodeLabel } from '../protocol';
import type { AdvancedRecord, Ae64Transport, KeyPos, Performance, PhysicalKey } from '../protocol';
import { BLOCKED_KEYCODES } from '../protocol/safety';
import { t as tr } from '../i18n/vi';
import { advancedRecordEqual, perfRecordEqual, perfTuningEqual } from '../lib/mkbwRestore';
import { formatMessage, msg } from '../lib/readErrorText';
import type { MessageDesc, StoredMessage } from '../lib/readErrorText';
import { useDeviceStore } from './device';
import { useHistoryStore } from './history';
import { GenericSideEffectError, MAX_ATTEMPTS, PermanentSyncError, useSyncStore } from './sync';
import type { GenericJobTarget, SyncJob } from './sync';
import { DEFAULT_RANGE_MM, pickEdit, usePerformanceStore } from './performance';
import { useMkbwStore } from './mkbw';
import { deleteTuningSnapshot, getTuningSnapshot, setTuningSnapshot, tuningSnapshotsFor } from './tuning';

type N4 = [number, number, number, number];
type N3 = [number, number, number];
type N2 = [number, number];
export type SocdMode = 0 | 1 | 2 | 3;

export interface DksAssignment { type: 'DKS'; keys: [number]; keycodes: N4; travels: N4; dbs: N2 }
export interface MptAssignment { type: 'MPT'; keys: [number]; keycodes: N3; depths: N3 }
export interface SocdAssignment { type: 'SOCD'; keys: N2; keycodes: N2; delay: number; mode: SocdMode }
export interface RsAssignment { type: 'RS'; keys: N2; keycodes: N2; delay: number }
/** MT / TGL / END / unknown modes and pair records whose partner is missing: shown, deletable, not editable. */
export interface ReadOnlyAssignment { type: 'READONLY'; keys: number[]; record: AdvancedRecord }
export type WritableAssignment = DksAssignment | MptAssignment | SocdAssignment | RsAssignment;
export type Assignment = WritableAssignment | ReadOnlyAssignment;
export type WritableType = WritableAssignment['type'];

// ----------------------------------------------------------------- limits and palettes (reference values)

/** DKS thresholds: fixed 0.1–3.3 mm, 0.1 mm steps (dks.js dksTravelLimit). */
export const DKS_TRAVEL = { min: 0.1, max: 3.3, step: 0.1 };
export const DKS_DEFAULT_DBS: N2 = [1.5, 3.0];
/** P1–S–P2–S–R2–S–R1 cells → lifecycle mask bits; the centre cell owns both turnaround bits (0x18). */
export const DKS_CELLS = [0x01, 0x02, 0x04, 0x18, 0x20, 0x40, 0x80] as const;
export const DKS_FULL_HOLD = 0xff;
/** SOCD / RS delay 0–50 ms (profiles.js). */
export const PAIR_DELAY = { min: 0, max: 50 };
export const MPT_STEP = 0.1;

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
export const MPT_BASIC_CODES: readonly number[] = [...range(4, 39), ...range(44, 56)];
export const MPT_EXTENDED_CODES: readonly number[] = [
  41, ...range(58, 69), ...range(104, 115), ...range(70, 78), 83, ...range(88, 98), ...range(84, 87), ...range(224, 230),
];
const DKS_MOUSE_CODES: readonly number[] = [0x4000, 0x4100, 0x4200, 0x4300, 0x4400, 0x4500, 0x4600, 0x4700, 0x4800, 0x4900, 0x4a01, 0x4b01];
const DKS_HOST_CODES = new Set([...range(4, 115), ...range(224, 231)]);
/** "Keyboard" usages (the reference KEYCODE_GROUPS.keyboard): MPT hosts, SOCD/RS outputs and macro actions. */
const KEYBOARD_GROUP_IDS = ['basic', 'modifier', 'fkeys', 'navigation', 'numpad'];
export const KEYBOARD_CODES: ReadonlySet<number> = new Set(
  KEYCODE_GROUPS.filter((g) => KEYBOARD_GROUP_IDS.includes(g.id)).flatMap((g) => g.codes.map((c) => c.code)).filter((c) => c > 1),
);

export interface OutputGroup { id: string; label: string; codes: readonly number[] }

/** Firmware ≥ 1.1.3.0 adds modifiers to the DKS Extended palette and a Mouse group (unknown/unparsable → yes; generic → always no, W4). */
export function firmwareAtLeast(firmware: string | undefined, target: string, generic = false): boolean {
  if (generic) return false;
  const cur = String(firmware ?? '').trim().split('.').map(Number);
  if (!firmware || cur.some((p) => !Number.isFinite(p))) return true;
  const req = target.split('.').map(Number);
  for (let i = 0; i < Math.max(cur.length, req.length); i++) {
    const d = (cur[i] || 0) - (req[i] || 0);
    if (d) return d > 0;
  }
  return true;
}

export function mptGroups(): OutputGroup[] {
  return [
    { id: 'basic', label: tr('advanced.groupBasic'), codes: MPT_BASIC_CODES },
    { id: 'extended', label: tr('advanced.groupExtended'), codes: MPT_EXTENDED_CODES },
  ];
}

export function dksGroups(
  firmware: string | undefined,
  opts?: { generic?: boolean; seenCodes?: ReadonlySet<number> },
): OutputGroup[] {
  const generic = opts?.generic ?? false;
  const seen = opts?.seenCodes;
  const expanded = firmwareAtLeast(firmware, '1.1.3.0', generic);
  const extendedCodes = expanded
    ? MPT_EXTENDED_CODES
    : MPT_EXTENDED_CODES.filter((c) => c < 224 || (generic && Boolean(seen?.has(c)) && !BLOCKED_KEYCODES.has(c)));
  const groups: OutputGroup[] = [
    { id: 'basic', label: tr('advanced.groupBasic'), codes: MPT_BASIC_CODES },
    { id: 'extended', label: tr('advanced.groupExtended'), codes: extendedCodes },
  ];
  if (expanded) {
    groups.push({ id: 'mouse', label: tr('advanced.groupMouse'), codes: DKS_MOUSE_CODES });
  } else if (generic && seen) {
    const seenMouse = DKS_MOUSE_CODES.filter((c) => seen.has(c) && !BLOCKED_KEYCODES.has(c));
    if (seenMouse.length) groups.push({ id: 'mouse', label: tr('advanced.groupMouse'), codes: seenMouse });
  }
  return groups;
}

export function keyboardGroups(): OutputGroup[] {
  return KEYCODE_GROUPS.filter((g) => KEYBOARD_GROUP_IDS.includes(g.id))
    .map((g) => ({ id: g.id, label: g.label, codes: g.codes.map((c) => c.code).filter((c) => c > 1) }));
}

export function dksHostEligible(layer0Code: number | undefined): boolean {
  return DKS_HOST_CODES.has(Number(layer0Code));
}
export function mptHostEligible(layer0Code: number | undefined): boolean {
  return KEYBOARD_CODES.has(Number(layer0Code));
}

// ----------------------------------------------------------------- DKS / MPT helpers

export function dksCellActive(mask: number, cell: number): boolean {
  const m = DKS_CELLS[cell];
  return (mask & m) === m;
}
/** Keep only whole cells (a lone 0x08 or 0x10 turnaround bit is dropped, as the reference does). */
export function normalizeDksMask(mask: number): number {
  return DKS_CELLS.reduce((acc, m, i) => (dksCellActive(mask, i) ? acc | m : acc), 0);
}
export function setDksCell(mask: number, cell: number, on: boolean): number {
  const m = DKS_CELLS[cell];
  return normalizeDksMask(on ? mask | m : mask & ~m);
}

const r1 = (v: number) => Math.round(v * 10) / 10;

function isTenthMm(v: number): boolean {
  return Number.isFinite(v) && Math.abs(v * 10 - Math.round(v * 10)) < 1e-6;
}

/** Generic DKS maximum deadzone: min(3.3, key's axisRangeMax rounded down to 0.1 mm), at least 0.2 mm (§14.8). */
export function dksLimit(p: Performance | undefined): number {
  if (!p || p.axisRangeMax <= 0) return DKS_TRAVEL.max;
  return Math.max(0.2, Math.min(DKS_TRAVEL.max, Math.floor((p.axisRangeMax + 1e-4) / 100) / 10));
}

export function normalizeDksDbs(dbs: readonly number[], max = DKS_TRAVEL.max): N2 {
  const cap = Math.max(0.2, Math.floor((Math.min(DKS_TRAVEL.max, max) + 1e-7) * 10) / 10);
  const s = r1(Math.min(cap - DKS_TRAVEL.step, Math.max(DKS_TRAVEL.min, Number(dbs[0]) || DKS_DEFAULT_DBS[0])));
  const d = r1(Math.min(cap, Math.max(s + DKS_TRAVEL.step, Number(dbs[1]) || DKS_DEFAULT_DBS[1])));
  return [s, d];
}

function blockedCellMsg(code: number): MessageDesc {
  const lbl = keycodeLabel(code);
  return msg('mkbw.w3.blockedCell', { code: lbl.long ?? lbl.label });
}

function blockedCellMessage(code: number): string {
  return formatMessage(blockedCellMsg(code));
}

/** First blocked keycode (BLOCKED_KEYCODES) held by an advanced record's output codes, or null (W3). */
export function blockedCodeInRecord(r: AdvancedRecord | undefined): number | null {
  if (!r) return null;
  let codes: readonly number[];
  switch (r.type) {
    case 'DKS':
    case 'MPT':
    case 'MT':
    case 'END':
    case 'SOCD':
    case 'RS':
      codes = r.keycodes;
      break;
    case 'TGL':
      codes = [r.keycode];
      break;
    default:
      return null;
  }
  for (const c of codes) if (BLOCKED_KEYCODES.has(c)) return c;
  return null;
}

/** MPT maximum depth: the key's axisRangeMax rounded down to 0.1 mm (at least 0.3 mm). */
export function mptLimit(p: Performance | undefined): number {
  const mm = p && p.axisRangeMax > 0 ? p.axisRangeMax / 1000 : DEFAULT_RANGE_MM;
  return Math.max(0.3, Math.floor((mm + 1e-7) * 10) / 10);
}

/** Strictly increasing depths in 0.1 mm steps inside [0.1, max] (mpt.js normalizeMultipointDepths). */
export function normalizeMptDepths(depths: readonly number[], max: number): N3 {
  const maxStep = Math.max(3, Math.floor(max * 10 + 1e-7));
  const src = [0.5, 1, 1.5].map((fb, i) => Math.round((Number(depths[i]) || fb) * 10));
  const third = Math.max(3, Math.min(maxStep, src[2]));
  const second = Math.max(2, Math.min(third - 1, src[1]));
  const first = Math.max(1, Math.min(second - 1, src[0]));
  return [first / 10, second / 10, third / 10];
}

/**
 * Bounds of MPT depth `i` given its neighbours. Without a stage-3 output, stage 3's depth does not limit stage 2,
 * but stage 2 still stops one step short of full travel so the (unused) stage 3 can sit strictly past it:
 * the firmware always receives strictly increasing depths.
 */
export function mptBounds(i: number, depths: N3, max: number, stage3 = true): { min: number; max: number } {
  if (i === 0) return { min: 0.1, max: r1(depths[1] - MPT_STEP) };
  if (i === 1) return { min: r1(depths[0] + MPT_STEP), max: r1((stage3 ? depths[2] : max) - MPT_STEP) };
  return { min: r1(depths[1] + MPT_STEP), max };
}

/** Without a stage-3 output its depth is meaningless: if it is not already past stage 2 and inside `max`, put it just past stage 2. */
export function fixUnusedStage3(a: MptAssignment, max: number): MptAssignment {
  if (a.keycodes[2] || (a.depths[2] > a.depths[1] && a.depths[2] <= max + 1e-9)) return a;
  return { ...a, depths: [a.depths[0], a.depths[1], Math.min(max, r1(a.depths[1] + MPT_STEP))] };
}

/** Swap a pair's keys and outputs; SOCD "A priority" / "B priority" follow the key they favoured. */
export function swapPair<T extends SocdAssignment | RsAssignment>(d: T): T {
  const out = { ...d, keys: [d.keys[1], d.keys[0]], keycodes: [d.keycodes[1], d.keycodes[0]] } as T;
  if (out.type === 'SOCD' && (out.mode === 1 || out.mode === 2)) out.mode = out.mode === 1 ? 2 : 1;
  return out;
}

/**
 * Key `id` was clicked while pair slot `slot` is being filled. Returns the new draft and slot, or null when the
 * click changes nothing: the key already in the other slot only swaps once both slots are filled.
 */
export function pickPairKey<T extends SocdAssignment | RsAssignment>(d: T, slot: 0 | 1, id: number, layer0: number | undefined): { draft: T; slot: 0 | 1 } | null {
  const other = slot === 0 ? 1 : 0;
  if (d.keys[other] === id) return d.keys[slot] >= 0 ? { draft: swapPair(d), slot } : null;
  const keys: [number, number] = [...d.keys];
  const keycodes: [number, number] = [...d.keycodes];
  keys[slot] = id;
  keycodes[slot] = layer0 !== undefined && KEYBOARD_CODES.has(layer0) ? layer0 : 0;
  return { draft: { ...d, keys, keycodes }, slot: slot === 0 ? 1 : slot };
}

// ----------------------------------------------------------------- validation (reference stage* rules)

export function validateAssignment(
  a: WritableAssignment,
  ctx: { firmware?: string; layer0: (id: number) => number | undefined; mptMax?: number; dksMax?: number; generic?: boolean; seenCodes?: ReadonlySet<number> },
): string | null {
  switch (a.type) {
    case 'DKS': {
      if (!dksHostEligible(ctx.layer0(a.keys[0]))) return tr('advanced.errDksHost');
      const used = a.keycodes.filter((c) => c);
      if (!used.length) return tr('advanced.errDksEmpty');
      if (ctx.generic && used.some((c) => BLOCKED_KEYCODES.has(c))) return tr('advanced.errOutput');
      const allowed = new Set(
        (ctx.generic ? dksGroups(ctx.firmware, { generic: true, seenCodes: ctx.seenCodes }) : dksGroups(ctx.firmware))
          .flatMap((g) => g.codes),
      );
      if (used.some((c) => !allowed.has(c))) return tr('advanced.errOutput');
      if (ctx.generic) {
        const dksMax = ctx.dksMax ?? DKS_TRAVEL.max;
        if (
          !isTenthMm(a.dbs[0]) || !isTenthMm(a.dbs[1])
          || !(a.dbs[0] >= DKS_TRAVEL.min - 1e-9 && a.dbs[0] < a.dbs[1] - 1e-9 && a.dbs[1] <= dksMax + 1e-9)
        ) {
          return tr('advanced.errDksDbs', { min: DKS_TRAVEL.min.toFixed(1), max: dksMax.toFixed(1) });
        }
      } else if (!(a.dbs[0] >= DKS_TRAVEL.min && a.dbs[0] < a.dbs[1] && a.dbs[1] <= DKS_TRAVEL.max + 1e-9)) {
        return tr('advanced.errDksDbs', { min: DKS_TRAVEL.min.toFixed(1), max: DKS_TRAVEL.max.toFixed(1) });
      }
      return null;
    }
    case 'MPT': {
      if (!mptHostEligible(ctx.layer0(a.keys[0]))) return tr('advanced.errMptHost');
      const [k1, k2] = a.keycodes;
      if (!k1 || !k2) return tr('advanced.errMptStages');
      const used = a.keycodes.filter((c) => c);
      if (new Set(used).size !== used.length) return tr('advanced.errMptDistinct');
      if (ctx.generic && used.some((c) => BLOCKED_KEYCODES.has(c))) return tr('advanced.errOutput');
      const allowed = new Set(mptGroups().flatMap((g) => g.codes));
      if (used.some((c) => !allowed.has(c))) return tr('advanced.errOutput');
      const [d1, d2, d3] = a.depths;
      if (ctx.generic && (!isTenthMm(d1) || !isTenthMm(d2) || !isTenthMm(d3))) return tr('advanced.errMptDepths');
      // Always strictly increasing, also with an unused stage 3 (save() moves it past stage 2 first: fixUnusedStage3).
      if (!(d1 >= 0.1 && d1 < d2 && d2 < d3 && d3 <= (ctx.mptMax ?? Infinity) + 1e-9)) return tr('advanced.errMptDepths');
      return null;
    }
    case 'SOCD':
    case 'RS':
      if (a.keys[0] === a.keys[1]) return tr('advanced.errPairSame');
      if (!a.keycodes[0] || !a.keycodes[1]) return tr('advanced.errPairOutput');
      if (ctx.generic && (BLOCKED_KEYCODES.has(a.keycodes[0]) || BLOCKED_KEYCODES.has(a.keycodes[1]))) return tr('advanced.errOutput');
      if (!KEYBOARD_CODES.has(a.keycodes[0]) || !KEYBOARD_CODES.has(a.keycodes[1])) return tr('advanced.errOutput');
      if (!Number.isInteger(a.delay) || a.delay < PAIR_DELAY.min || a.delay > PAIR_DELAY.max) return tr('advanced.errDelay');
      if (ctx.generic && a.type === 'SOCD' && (!Number.isInteger(a.mode) || a.mode < 0 || a.mode >= SOCD_PAIR_MODES.length)) {
        return tr('error.socdMode');
      }
      return null;
  }
}

// ----------------------------------------------------------------- records ↔ assignments

function partnerOf(r: AdvancedRecord): KeyPos | null {
  return r.type === 'SOCD' || r.type === 'RS' ? { row: r.pairedRow, col: r.pairedCol } : null;
}

/** The record(s) the firmware should hold for an assignment, by key id. */
export function recordsOf(a: WritableAssignment, keys: readonly PhysicalKey[]): Map<number, AdvancedRecord> {
  const out = new Map<number, AdvancedRecord>();
  const k0 = keys[a.keys[0]];
  switch (a.type) {
    case 'DKS':
      out.set(k0.id, { mode: 1, row: k0.row, col: k0.col, type: 'DKS', keycodes: [...a.keycodes], travels: a.travels.map(normalizeDksMask) as N4, deadzones: [...a.dbs] });
      break;
    case 'MPT':
      out.set(k0.id, { mode: 2, row: k0.row, col: k0.col, type: 'MPT', keycodes: [...a.keycodes], depths: [...a.depths] });
      break;
    case 'SOCD': {
      const k1 = keys[a.keys[1]];
      const [ma, mb] = SOCD_PAIR_MODES[a.mode];
      out.set(k0.id, { mode: 6, row: k0.row, col: k0.col, type: 'SOCD', pairedRow: k1.row, pairedCol: k1.col, keycodes: [a.keycodes[0], a.keycodes[1]], delay: a.delay, socdMode: ma });
      out.set(k1.id, { mode: 6, row: k1.row, col: k1.col, type: 'SOCD', pairedRow: k0.row, pairedCol: k0.col, keycodes: [a.keycodes[1], a.keycodes[0]], delay: a.delay, socdMode: mb });
      break;
    }
    case 'RS': {
      const k1 = keys[a.keys[1]];
      out.set(k0.id, { mode: 7, row: k0.row, col: k0.col, type: 'RS', pairedRow: k1.row, pairedCol: k1.col, keycodes: [a.keycodes[0], a.keycodes[1]], delay: a.delay });
      out.set(k1.id, { mode: 7, row: k1.row, col: k1.col, type: 'RS', pairedRow: k0.row, pairedCol: k0.col, keycodes: [a.keycodes[1], a.keycodes[0]], delay: a.delay });
      break;
    }
  }
  return out;
}

function noneRecord(k: PhysicalKey): AdvancedRecord {
  return { mode: 0, row: k.row, col: k.col, type: 'NONE' };
}

/** Deep compare with a 0.5 µm tolerance for millimetre fields. */
export function sameRecord(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 0.0005;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameRecord(v, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => sameRecord((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return a === b;
}

/** Group per-key records into assignments; SOCD / RS pairs are listed once (from the lower key id). */
export function assignmentsFrom(records: Record<number, AdvancedRecord>, keys: readonly PhysicalKey[]): Assignment[] {
  const at = (p: KeyPos) => keys.find((k) => k.row === p.row && k.col === p.col);
  const out: Assignment[] = [];
  const seen = new Set<number>();
  for (const key of keys) {
    const r = records[key.id];
    if (!r || r.type === 'NONE' || seen.has(key.id)) continue;
    seen.add(key.id);
    if (r.type === 'DKS') out.push({ type: 'DKS', keys: [key.id], keycodes: [...r.keycodes], travels: r.travels.map(normalizeDksMask) as N4, dbs: [...r.deadzones] });
    else if (r.type === 'MPT') out.push({ type: 'MPT', keys: [key.id], keycodes: [...r.keycodes], depths: [...r.depths] });
    else if (r.type === 'SOCD' || r.type === 'RS') {
      const partner = at(partnerOf(r)!);
      const pr = partner ? records[partner.id] : undefined;
      if (!partner || partner.id === key.id || seen.has(partner.id) || pr?.type !== r.type) {
        out.push({ type: 'READONLY', keys: [key.id], record: r });
        continue;
      }
      seen.add(partner.id);
      if (r.type === 'SOCD') {
        const other = pr.type === 'SOCD' ? pr.socdMode : r.socdMode;
        const idx = SOCD_PAIR_MODES.findIndex(([ma, mb]) => ma === r.socdMode && mb === other);
        const mode = (idx >= 0 ? idx : Math.min(3, Math.max(0, r.socdMode))) as SocdMode;
        out.push({ type: 'SOCD', keys: [key.id, partner.id], keycodes: [...r.keycodes], delay: r.delay, mode });
      } else out.push({ type: 'RS', keys: [key.id, partner.id], keycodes: [...r.keycodes], delay: r.delay });
    } else out.push({ type: 'READONLY', keys: [key.id], record: r });
  }
  return out;
}

/** Same type on the same set of keys (an edit of this assignment rather than a different one). */
export function sameSlot(a: Assignment, b: Assignment): boolean {
  const ka = [...a.keys].sort((x, y) => x - y).join(',');
  const kb = [...b.keys].sort((x, y) => x - y).join(',');
  return a.type === b.type && ka === kb;
}

export class AdvancedConflictError extends Error {
  readonly descriptor: MessageDesc;
  constructor(readonly conflict: Assignment, keyName: string) {
    const descriptor = msg('advanced.conflict', { key: keyName });
    super(formatMessage(descriptor));
    this.name = 'AdvancedConflictError';
    this.descriptor = descriptor;
  }
}

function sameTuning(a: Performance, b: Performance): boolean {
  const ea = pickEdit(a);
  const eb = pickEdit(b);
  return (Object.keys(ea) as (keyof typeof ea)[]).every((f) => Math.abs(ea[f] - eb[f]) < 0.0005);
}

function sameGenericAssignment(a: WritableAssignment, b: WritableAssignment, keys: readonly PhysicalKey[]): boolean {
  const ra = recordsOf(a, keys);
  const rb = recordsOf(b, keys);
  if (ra.size !== rb.size) return false;
  for (const [id, recA] of ra) {
    const recB = rb.get(id);
    if (!recB || !advancedRecordEqual(recA, recB)) return false;
  }
  return true;
}

function sameGenericAny(a: Assignment, b: Assignment, keys: readonly PhysicalKey[]): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'READONLY' && b.type === 'READONLY') return advancedRecordEqual(a.record, b.record);
  if (a.type !== 'READONLY' && b.type !== 'READONLY') return sameGenericAssignment(a, b, keys);
  return false;
}

// ----------------------------------------------------------------- store

interface Change { before: Assignment | null; after: WritableAssignment | null }
/** One enqueued change: `verified` once the keyboard confirmed it; `cancel` makes the job a no-op and restores the records. */
interface Pending {
  verified: boolean;
  cancelled: boolean;
  /** The job started writing: the keyboard may already differ from what the UI showed before, so it is retried, never rolled back. */
  touched: boolean;
  /** The sync queue gave the job up. */
  dropped: boolean;
  rollback: () => void;
  dropReason?: string;
  conflictOnDevice?: boolean;
  readBackAdvanced?: boolean;
}

export const useAdvancedStore = defineStore('advanced', () => {
  const device = useDeviceStore();
  const history = useHistoryStore();
  const sync = useSyncStore();

  /** Current (optimistic) record per PhysicalKey.id. */
  const records = shallowRef<Record<number, AdvancedRecord>>({});
  /** Last board-confirmed `06 01` record per PhysicalKey.id (WR11 journal `before`, generic rollback). */
  const boardRecords = new Map<number, AdvancedRecord>();
  const loading = ref(false);
  const loadedCount = ref(0);
  const loadError = ref<string | null>(null);
  const loadedProfile = ref<number | null>(null);
  let loadPromise: Promise<void> | null = null;
  let epochGen = 0;
  /** Performance per key read for MPT limits (cleared with the profile). */
  const perfCache = new Map<string, Performance>(); // `${profile}:${keyId}`
  // Another keyboard (or the demo) was connected: nothing cached belongs to it.
  watch(() => device.connection, () => {
    records.value = {};
    boardRecords.clear();
    perfCache.clear();
    loadedProfile.value = null;
    loadPromise = null; // a load of the old keyboard may still be running: a new load() must start fresh
    loading.value = false;
  }, { flush: 'sync' });
  // DESIGN v6.47b–c (P3A-1, P3A-4): a restore may change any record; advance load generation, drop any in-flight
  // load, forget board records/perf cache and mark stale. Never instantiates the MKB-W store on AE64.
  watch(
    () => (device.support === 'generic' ? useMkbwStore().restoreEpoch : 0),
    (n, o) => {
      if (n === o || device.support !== 'generic') return;
      epochGen++;
      boardRecords.clear();
      perfCache.clear();
      loadedProfile.value = null;
      loadPromise = null;
      loading.value = false;
    },
    { flush: 'sync' },
  );
  // Tuning snapshots follow the physical keyboard (serial from `01 02`), not the connection: see stores/tuning.ts.
  // device.info is read before the connection becomes usable, so no job can run before this has decided.
  watch(() => [device.info, device.support] as const, ([info, support]) => {
    if (!info) return;
    const known = support !== 'generic' && !device.demo && !/^0*$/.test(info.serial) && info.serial !== '255'.repeat(12); // all 0x00 / all 0xFF: never programmed
    tuningSnapshotsFor(known ? `${info.boardIdHex}:${info.serial}` : null);
  }, { flush: 'sync', immediate: true });

  const assignments = computed(() => assignmentsFrom(records.value, device.keys));
  const byKey = computed(() => {
    const m = new Map<number, Assignment>();
    for (const a of assignments.value) for (const id of a.keys) m.set(id, a);
    return m;
  });

  function blockedCodeForKey(id: number): number | null {
    return blockedCodeInRecord(boardRecords.get(id) ?? records.value[id]);
  }

  function blockedCodeForAssignment(a: Assignment): number | null {
    for (const id of a.keys) {
      const code = blockedCodeForKey(id);
      if (code !== null) return code;
    }
    return null;
  }

  /** Latest board-confirmed `04 01` of key `id` on `profile` (0 HID frames): Travel store → perfCache → MKB-W facts read. */
  function lookupBoardPerf(profile: number, id: number): Performance | undefined {
    const perf = usePerformanceStore();
    const fromPerf = perf.loadedProfile === profile ? perf.boardValueOf(id) : undefined;
    if (fromPerf) return fromPerf;
    const fromCache = perfCache.get(`${profile}:${id}`);
    if (fromCache) return { ...fromCache };
    if (device.support === 'generic') {
      const k = device.keys[id];
      if (k) return useMkbwStore().profilePerfOf(profile, k.row, k.col);
    }
    return undefined;
  }

  function load(force = false): Promise<void> {
    if (loadPromise) return force ? loadPromise.then(() => load(true)) : loadPromise;
    if (!force && loadedProfile.value === device.activeProfile && Object.keys(records.value).length) return Promise.resolve();
    const gen = device.connection;
    const eg = epochGen;
    let mine: Promise<void> | null = null;
    mine = (async () => {
      loading.value = true;
      loadError.value = null;
      loadedCount.value = 0;
      records.value = {};
      boardRecords.clear();
      perfCache.clear();
      const profile = device.activeProfile;
      try {
        const next: Record<number, AdvancedRecord> = {};
        await device.withTransport(async (t) => {
          for (const key of device.keys) {
            const rec = await t.getAdvanced(key);
            if (gen !== device.connection || eg !== epochGen) return;
            // A read carries no profile number: it reads the keyboard's active profile. Switched mid-read: drop it all.
            if (device.activeProfile !== profile) return;
            next[key.id] = rec;
            loadedCount.value++;
          }
        });
        if (gen !== device.connection || eg !== epochGen) return;
        // Not an error: the read stops, `records` stays empty, and the new profile's load() reads it fresh.
        if (device.activeProfile !== profile) return;
        boardRecords.clear();
        for (const key of device.keys) if (next[key.id]) boardRecords.set(key.id, structuredClone(next[key.id]));
        records.value = next;
        loadedProfile.value = profile;
      } catch (err) {
        if (gen !== device.connection || eg !== epochGen) return;
        loadError.value = err instanceof Error ? err.message : String(err);
      } finally {
        if (loadPromise === mine) {
          loading.value = false;
          loadPromise = null;
        }
      }
    })();
    loadPromise = mine;
    return mine;
  }

  /** Performance of a key (performance page cache, else one read) — for the MPT / DKS travel limit. */
  async function performanceOf(id: number): Promise<Performance> {
    const profile = device.activeProfile;
    if (device.support === 'generic') {
      const cached = lookupBoardPerf(profile, id);
      if (cached) return cached;
      const conn = device.connection;
      const eg = epochGen;
      const mark = useMkbwStore().readMark();
      const key = device.keys[id];
      const p = await device.withTransport((t) => t.getPerformance(key));
      if (device.connection === conn && eg === epochGen && device.activeProfile === profile) {
        perfCache.set(`${profile}:${id}`, { ...p });
        useMkbwStore().notePerfRead(mark, profile, key.row, key.col, p);
      }
      return p;
    }
    const perf = usePerformanceStore();
    // The performance store may still hold the profile the Travel tab loaded before a switch: only the active one counts.
    const cached = (perf.loadedProfile === profile ? perf.values[id] : undefined) ?? perfCache.get(`${profile}:${id}`);
    if (cached) return cached;
    const p = await device.withTransport((t) => t.getPerformance(device.keys[id]));
    // A read carries no profile number: keep it only if the profile did not change meanwhile.
    if (device.activeProfile === profile) perfCache.set(`${profile}:${id}`, p);
    return p;
  }

  /** Rule 3 (DESIGN v6.47b): after a restore the ledger/caches are empty; fill any missing `04 01` before queueing. */
  async function ensureBoardPerf(change: Change): Promise<void> {
    if (device.support !== 'generic' || !device.canWrite('advanced')) return;
    const profile = device.activeProfile;
    const involved = [...new Set([...(change.before?.keys ?? []), ...(change.after?.keys ?? [])])].sort((x, y) => x - y);
    for (const id of involved) {
      if (!device.keys[id]) continue;
      if (lookupBoardPerf(profile, id) === undefined) await performanceOf(id);
    }
    if (loadedProfile.value !== device.activeProfile) throw new Error(tr('advanced.notLoaded'));
  }

  /** Another assignment occupying one of `a`'s keys (ignoring `editing`, the assignment being edited). */
  function conflictFor(a: WritableAssignment, editing: Assignment | null): Assignment | null {
    for (const id of a.keys) {
      const cur = byKey.value.get(id);
      if (!cur) continue;
      if (editing && sameSlot(cur, editing)) continue;
      if (!editing && sameSlot(cur, a)) continue; // re-saving it; while editing another one this would overwrite it silently
      return cur;
    }
    return null;
  }

  function genericJobFor(change: Change, profile: number, pending: Pending): SyncJob {
    const keys = device.keys;
    const involved = [...new Set([...(change.before?.keys ?? []), ...(change.after?.keys ?? [])])].sort((x, y) => x - y);
    const expected = change.after ? recordsOf(change.after, keys) : new Map<number, AdvancedRecord>();
    const allowedOnGeneric = (id: number, r: AdvancedRecord): boolean => {
      if (r.type === 'NONE') return true;
      return [change.before, change.after].some((a) => {
        if (!a || !a.keys.includes(id)) return false;
        if (a.type === 'READONLY') return advancedRecordEqual(r, a.record);
        if (r.type !== a.type) return false;
        const p = partnerOf(r);
        if (!p) return true;
        const otherId = a.keys.find((k) => k !== id);
        const other = otherId === undefined ? undefined : keys[otherId];
        return other !== undefined && p.row === other.row && p.col === other.col;
      });
    };
    let lastAdvBefore = new Map<number, AdvancedRecord>();
    let lastPerfBefore = new Map<number, Performance>();
    let p0: Map<number, Performance> | null = null;
    const names = involved.map((id) => device.legend(keys[id])).join(' + ');
    const labelMsg = msg('advanced.jobLabel', { keys: names });

    return {
      key: `adv:${profile}:${involved.join(',')}`,
      group: SAVE_GROUP.ADVANCED,
      profile,
      kind: 'advanced',
      atOnce: false,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      // WR11 (§14.11): two targets per involved key — adv:r,c (06 01) AND perf:r,c (04 01) — evaluated at batch start.
      targets: (): readonly GenericJobTarget[] => {
        const out: GenericJobTarget[] = [];
        const advMap = new Map<number, AdvancedRecord>();
        const perfMap = new Map<number, Performance>();
        for (const id of involved) {
          const k = keys[id];
          const advBefore = boardRecords.get(id);
          const perfBefore = lookupBoardPerf(profile, id);
          if (!k || !advBefore || !perfBefore) return [];
          const advCopy = structuredClone(advBefore);
          const perfCopy = { ...perfBefore };
          advMap.set(id, advCopy);
          perfMap.set(id, perfCopy);
          out.push({ target: `adv:${k.row},${k.col}`, before: advCopy });
          out.push({ target: `perf:${k.row},${k.col}`, before: perfCopy });
        }
        lastAdvBefore = advMap;
        lastPerfBefore = perfMap;
        return out;
      },
      onDrop: (reason: string) => {
        pending.dropped = true;
        pending.dropReason = reason;
        if (!pending.touched) {
          pending.rollback();
          return;
        }
        // Generic F2: send no extra read frames from onDrop after a write failure/stop.
        if (!pending.readBackAdvanced) pending.rollback();
        usePerformanceStore().loadedProfile = null;
      },
      write: async (t: Ae64Transport) => {
        if (pending.cancelled) return 'skip';
        // §14.9 step 1 & DESIGN v6.47: read 06 01 (cur) and P0 (04 01) of EVERY involved key before deciding or writing.
        const curAdv = new Map<number, AdvancedRecord>();
        for (const id of involved) curAdv.set(id, await t.getAdvanced(keys[id]));
        const mkbw = useMkbwStore();
        const snap = new Map<number, Performance>();
        for (const id of involved) {
          const mark = mkbw.readMark();
          const p = await t.getPerformance(keys[id]);
          mkbw.notePerfRead(mark, profile, keys[id].row, keys[id].col, p);
          snap.set(id, p);
        }

        const storeStep1Reads = (): void => {
          const perfStore = usePerformanceStore();
          const readBack: Record<number, AdvancedRecord> = {};
          for (const id of involved) {
            const c = curAdv.get(id)!;
            const p = snap.get(id)!;
            boardRecords.set(id, structuredClone(c));
            perfCache.set(`${profile}:${id}`, { ...p });
            perfStore.noteRead(profile, id, p);
            readBack[id] = c;
          }
          if (profile === device.activeProfile && loadedProfile.value === profile) {
            records.value = { ...records.value, ...readBack };
          }
        };

        // 1. Blocked-code check first (W3).
        for (const id of involved) {
          const blocked = blockedCodeInRecord(curAdv.get(id));
          if (blocked !== null) {
            storeStep1Reads();
            const d = blockedCellMsg(blocked);
            throw new PermanentSyncError(formatMessage(d), d);
          }
        }
        // 2. Before check (DESIGN v6.47): every journal before must equal the board before the first write frame.
        for (const id of involved) {
          const cur = curAdv.get(id)!;
          const p = snap.get(id)!;
          const advBefore = lastAdvBefore.get(id);
          const perfBefore = lastPerfBefore.get(id);
          if (!advBefore || !perfBefore || !advancedRecordEqual(cur, advBefore) || !perfRecordEqual(p, perfBefore)) {
            storeStep1Reads();
            const d = msg('mkbw.adv.boardChanged', { key: device.legend(keys[id]) });
            throw new PermanentSyncError(formatMessage(d), d);
          }
        }
        // 3. Conflict check (allowedOnGeneric).
        for (const id of involved) {
          if (!allowedOnGeneric(id, curAdv.get(id)!)) {
            pending.conflictOnDevice = true;
            const d = msg('advanced.conflictDevice', { key: device.legend(keys[id]) });
            throw new PermanentSyncError(formatMessage(d), d);
          }
        }
        p0 = snap;

        // §14.9 step 2: clear keys leaving the assignment, then write new record(s).
        pending.touched = true;
        for (const id of involved) if (!expected.has(id)) await t.clearAdvanced(keys[id]);
        const a = change.after;
        if (!a) return;
        const pos = (i: number) => keys[a.keys[i]];
        if (a.type === 'DKS') await t.setDks({ pos: pos(0), keycodes: [...a.keycodes], travels: a.travels.map(normalizeDksMask), dbs: [...a.dbs] });
        else if (a.type === 'MPT') await t.setMpt({ pos: pos(0), keycodes: [...a.keycodes], depths: [...a.depths] });
        else if (a.type === 'SOCD') await t.setSocdPair({ first: pos(0), second: pos(1), keycodes: [...a.keycodes], delay: a.delay, mode: a.mode });
        else await t.setRappySnappyPair({ first: pos(0), second: pos(1), keycodes: [...a.keycodes], delay: a.delay });
      },
      verify: async (t: Ae64Transport) => {
        if (pending.cancelled) return true;
        // §14.9 step 3 & §14.7 F3: read back 06 01 of every involved key and compare exactly via advancedRecordEqual.
        let ok = true;
        const readBack: Record<number, AdvancedRecord> = {};
        for (const id of involved) {
          const r = await t.getAdvanced(keys[id]);
          readBack[id] = r;
          boardRecords.set(id, structuredClone(r));
          if (!advancedRecordEqual(r, expected.get(id) ?? noneRecord(keys[id]))) ok = false;
        }
        pending.readBackAdvanced = true;
        if (profile === device.activeProfile && loadedProfile.value === profile) {
          records.value = { ...records.value, ...readBack };
        }
        if (!ok) return false;

        // §14.9 step 4 (F5): read P1 (04 01) for every involved key and compare against P0.
        const perfStore = usePerformanceStore();
        const mkbw = useMkbwStore();
        for (const id of involved) {
          const before = p0!.get(id)!;
          const markP1 = mkbw.readMark();
          const p1 = await t.getPerformance(keys[id]);
          mkbw.notePerfRead(markP1, profile, keys[id].row, keys[id].col, p1);
          if (
            p1.calibrate !== before.calibrate
            || p1.axisV2Id !== before.axisV2Id
            || p1.axisRangeMax !== before.axisRangeMax
            || p1.axisCoefficient !== before.axisCoefficient
          ) {
            throw new GenericSideEffectError(
              `advanced write changed sensor/calibration on ${keys[id].row},${keys[id].col}`,
            );
          }
          // `axis` change alone is accepted. Check mode + 7 distances exactly.
          if (perfTuningEqual(p1, before)) {
            perfStore.noteRead(profile, id, p1);
            perfCache.set(`${profile}:${id}`, { ...p1 });
            continue;
          }
          // AE64-like tuning reset observed: write back { ...P1, P0 tuning } and verify P2 exactly.
          const desired: Performance = {
            ...p1,
            mode: before.mode,
            normalPress: before.normalPress,
            normalRelease: before.normalRelease,
            rtFirstTouch: before.rtFirstTouch,
            rtPress: before.rtPress,
            rtRelease: before.rtRelease,
            pressDeadStroke: before.pressDeadStroke,
            releaseDeadStroke: before.releaseDeadStroke,
          };
          await t.setPerformance(keys[id], desired);
          const markP2 = mkbw.readMark();
          const p2 = await t.getPerformance(keys[id]);
          mkbw.notePerfRead(markP2, profile, keys[id].row, keys[id].col, p2);
          perfStore.noteRead(profile, id, p2);
          perfCache.set(`${profile}:${id}`, { ...p2 });
          if (!perfRecordEqual(p2, desired)) return false;
        }

        // S2F-R4: never call t.commit(SAVE_GROUP.PERFORMANCE) here; runner step 5 commits group 5, then group 2 if 04 02 ran.
        pending.verified = true;
        return true;
      },
    };
  }

  function jobFor(change: Change, profile: number, pending: Pending): SyncJob {
    if (device.support === 'generic') return genericJobFor(change, profile, pending);
    const keys = device.keys;
    const involved = [...new Set([...(change.before?.keys ?? []), ...(change.after?.keys ?? [])])].sort((x, y) => x - y);
    const expected = change.after ? recordsOf(change.after, keys) : new Map<number, AdvancedRecord>();
    const allowedOn = (id: number, r: AdvancedRecord): boolean => {
      if (r.type === 'NONE') return true;
      return [change.before, change.after].some((a) => {
        if (!a || !a.keys.includes(id)) return false;
        if (a.type === 'READONLY') return sameRecord(r, a.record);
        if (r.type !== a.type) return false;
        const p = partnerOf(r);
        if (!p) return true;
        const otherId = a.keys.find((k) => k !== id);
        const other = otherId === undefined ? undefined : keys[otherId];
        return other !== undefined && p.row === other.row && p.col === other.col;
      });
    };
    // Captured once (per key: inherited from an unfinished job, see stores/tuning.ts): a retried job must restore the tuning from before the first write, not the reset one.
    let tuning: Map<number, Performance> | null = null;
    const names = involved.map((id) => device.legend(keys[id])).join(' + ');
    const jobKey = `adv:${profile}:${involved.join(',')}`;
    return {
      key: jobKey,
      group: SAVE_GROUP.ADVANCED,
      profile,
      get labelMsg(): MessageDesc {
        return msg(pending.touched ? 'advanced.jobLabelReset' : 'advanced.jobLabel', { keys: names });
      },
      get label(): string {
        return formatMessage(msg(pending.touched ? 'advanced.jobLabelReset' : 'advanced.jobLabel', { keys: names }));
      },
      onDrop: () => {
        pending.dropped = true;
        if (!pending.touched) { pending.rollback(); return; }
        // Written (at least partly) and never completed: the keys may have lost their travel settings,
        // and the optimistic records may not be on the board (undo/redo has no settle() to re-read them).
        usePerformanceStore().loadedProfile = null;
        void refreshKeys(involved).then((ok) => {
          if (ok || loadedProfile.value !== profile) return;
          // Could not read them either: the list is not trustworthy, show the "read again" card.
          loadedProfile.value = null;
          loadError.value = tr('advanced.notLoaded');
        });
      },
      // Idempotent: every step reads the keyboard first and rewrites the same data; the tuning snapshot never changes.
      write: async (t: Ae64Transport) => {
        if (pending.cancelled) return 'skip';
        for (const id of involved) {
          const cur = await t.getAdvanced(keys[id]);
          if (!allowedOn(id, cur)) {
            const d = msg('advanced.conflictDevice', { key: device.legend(keys[id]) });
            throw new PermanentSyncError(formatMessage(d), d);
          }
        }
        if (!tuning) {
          const snap = new Map<number, Performance>();
          for (const id of involved) snap.set(id, getTuningSnapshot(profile, id) ?? await t.getPerformance(keys[id]));
          tuning = snap;
        }
        // From here on the keyboard may change, even if a packet below fails.
        pending.touched = true;
        for (const [id, p] of tuning) setTuningSnapshot(profile, id, p);
        for (const id of involved) if (!expected.has(id)) await t.clearAdvanced(keys[id]);
        const a = change.after;
        if (!a) return;
        const pos = (i: number) => keys[a.keys[i]];
        if (a.type === 'DKS') await t.setDks({ pos: pos(0), keycodes: [...a.keycodes], travels: a.travels.map(normalizeDksMask), dbs: [...a.dbs] });
        else if (a.type === 'MPT') await t.setMpt({ pos: pos(0), keycodes: [...a.keycodes], depths: [...a.depths] });
        else if (a.type === 'SOCD') await t.setSocdPair({ first: pos(0), second: pos(1), keycodes: [...a.keycodes], delay: a.delay, mode: a.mode });
        else await t.setRappySnappyPair({ first: pos(0), second: pos(1), keycodes: [...a.keycodes], delay: a.delay });
      },
      verify: async (t: Ae64Transport) => {
        if (pending.cancelled) return true;
        let ok = true;
        const readBack: Record<number, AdvancedRecord> = {};
        for (const id of involved) {
          const r = await t.getAdvanced(keys[id]);
          readBack[id] = r;
          if (!sameRecord(r, expected.get(id) ?? noneRecord(keys[id]))) ok = false;
        }
        if (profile === device.activeProfile && loadedProfile.value === profile) records.value = { ...records.value, ...readBack };
        if (!ok) return false;
        // Restore the Hall tuning the firmware resets on assignment changes (reference applyMultipointDraft …).
        for (const id of involved) {
          const before = tuning!.get(id)!;
          const current = await t.getPerformance(keys[id]);
          const desired: Performance = { ...current, ...before, axis: current.axis, calibrate: current.calibrate };
          await t.setPerformance(keys[id], desired);
          const restored = await t.getPerformance(keys[id]);
          if (!sameTuning(restored, desired)) throw new Error(tr('advanced.tuningFailed', { key: device.legend(keys[id]) }));
          // The keyboard's axis / calibrate now: a later travel edit must start from them, not from an older read.
          usePerformanceStore().noteRead(profile, id, restored);
          perfCache.set(`${profile}:${id}`, restored);
        }
        await t.commit(SAVE_GROUP.PERFORMANCE);
        pending.verified = true;
        for (const id of involved) deleteTuningSnapshot(profile, id);
        return true;
      },
    };
  }

  /** Show the change at once (optimistic) and queue its write. A job that is given up puts the previous records back. */
  function commit(change: Change): Pending {
    const profile = device.activeProfile;
    const pending: Pending = { verified: false, cancelled: false, touched: false, dropped: false, rollback: () => undefined };
    if (profile !== loadedProfile.value) { // stale history entry from another profile
      pending.cancelled = true;
      return pending;
    }
    const isGeneric = device.support === 'generic';
    const set = new Map<number, AdvancedRecord>();
    for (const id of change.before?.keys ?? []) set.set(id, noneRecord(device.keys[id]));
    if (change.after) for (const [id, r] of recordsOf(change.after, device.keys)) set.set(id, r);
    const prev = new Map([...set.keys()].map((id) => [id, records.value[id]]));
    records.value = { ...records.value, ...Object.fromEntries(set) };
    pending.rollback = () => {
      pending.cancelled = true;
      const now = { ...records.value };
      let changed = false;
      // Only keys still showing this change's own record: a newer edit or a read-back is the better truth.
      for (const [id, r] of set) {
        if (now[id] !== r) continue;
        const before = isGeneric ? boardRecords.get(id) : prev.get(id);
        if (before) now[id] = isGeneric ? structuredClone(before) : before; else delete now[id];
        changed = true;
      }
      if (changed) records.value = now;
    };
    sync.enqueue(jobFor(change, profile, pending));
    return pending;
  }

  /**
   * Flush `pending`. Never written: give it up, show the previous records and re-read the keys from the keyboard.
   * Already (partly) written: keep flushing so the job retries (rewrite + tuning restore); once it is given up,
   * show what the keyboard really has. Rejects unless the change was saved; a failure of another job after this
   * change was verified does not count.
   */
  async function settle(pending: Pending, change: Change): Promise<void> {
    const ids = [...new Set([...(change.before?.keys ?? []), ...(change.after?.keys ?? [])])];
    if (device.support === 'generic') {
      if (pending.dropped) {
        pending.rollback();
        throw new Error(pending.dropReason || tr('sync.error'));
      }
      let failure: unknown = null;
      try {
        await sync.flush();
      } catch (err) {
        failure = err;
      }
      if (!pending.dropped && pending.verified) return;
      if (!pending.touched) {
        pending.rollback();
        if (pending.conflictOnDevice) await refreshKeys(ids);
      }
      throw failure ?? new Error(pending.dropReason || tr('sync.error'));
    }
    let failure: unknown = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await sync.flush();
        return;
      } catch (err) {
        failure = err;
      }
      if (pending.verified) return;
      if (!pending.touched || pending.dropped) break;
    }
    if (!pending.touched) {
      pending.rollback();
      await refreshKeys(ids);
    } else if (pending.dropped) {
      await refreshKeys(ids);
    }
    throw failure;
  }

  /** Re-read `ids` from the keyboard; false when the read failed (the previous records stay). */
  async function refreshKeys(ids: number[]): Promise<boolean> {
    const eg = epochGen;
    const shown = ids.map((id) => records.value[id]);
    try {
      const fresh = await device.withTransport(async (t) => {
        const out: AdvancedRecord[] = [];
        for (const id of ids) out.push(await t.getAdvanced(device.keys[id]));
        return out;
      });
      if (eg !== epochGen || loadedProfile.value !== device.activeProfile) return true;
      const next = { ...records.value };
      ids.forEach((id, i) => {
        boardRecords.set(id, structuredClone(fresh[i]));
        if (next[id] === shown[i]) next[id] = fresh[i];
      });
      records.value = next;
      return true;
    } catch {
      return false;
    }
  }

  function typeNameMsg(a: Assignment): StoredMessage {
    return a.type === 'READONLY' ? { raw: a.record.type } : msg(`advanced.type${a.type}`);
  }

  function typeName(a: Assignment): string {
    return formatMessage(typeNameMsg(a));
  }

  /**
   * Write `next` (replacing `editing`, if any). Refuses keys owned by another assignment with
   * AdvancedConflictError. Resolves once written, committed, verified and the Hall tuning restored.
   */
  async function save(next: WritableAssignment, editing: Assignment | null = null): Promise<void> {
    if (loadedProfile.value !== device.activeProfile) throw new Error(tr('advanced.notLoaded'));
    const isGeneric = device.support === 'generic';
    if (isGeneric) {
      const checkKeys = new Set<number>([...next.keys, ...(editing?.keys ?? [])]);
      for (const id of checkKeys) {
        if (!device.keys[id]) throw new Error(tr('mkbw.contract.refused'));
      }
      const currentSlot = next.keys.map((id) => byKey.value.get(id)).find((a) => a && sameSlot(a, next)) ?? null;
      for (const id of currentSlot?.keys ?? []) checkKeys.add(id);
      for (const id of checkKeys) {
        const blocked = blockedCodeForKey(id);
        if (blocked !== null) {
          throw new Error(blockedCellMessage(blocked));
        }
      }
      let perfRec: Performance | undefined;
      if (next.type === 'DKS' || next.type === 'MPT') {
        perfRec = lookupBoardPerf(device.activeProfile, next.keys[0]);
        if (!perfRec && device.canWrite('advanced')) perfRec = await performanceOf(next.keys[0]);
      }
      const dksMax = next.type === 'DKS' ? dksLimit(perfRec) : undefined;
      const mptMax = next.type === 'MPT' ? mptLimit(perfRec) : undefined;
      if (next.type === 'MPT') next = fixUnusedStage3(next, mptMax!);
      const seenCodes = device.transport instanceof BaseTransport ? device.transport.seenCodesSnapshot() : undefined;
      const invalid = validateAssignment(next, {
        firmware: device.info?.firmware,
        layer0: (id) => device.layer0[id],
        mptMax,
        dksMax,
        generic: true,
        seenCodes,
      });
      if (invalid) throw new Error(invalid);
    } else {
      const mptMax = next.type === 'MPT' ? mptLimit(await performanceOf(next.keys[0])) : undefined;
      if (next.type === 'MPT') next = fixUnusedStage3(next, mptMax!);
      const invalid = validateAssignment(next, { firmware: device.info?.firmware, layer0: (id) => device.layer0[id], mptMax });
      if (invalid) throw new Error(invalid);
    }
    const conflict = conflictFor(next, editing);
    if (conflict) {
      const id = next.keys.find((k) => conflict.keys.includes(k))!;
      throw new AdvancedConflictError(conflict, device.legend(device.keys[id]));
    }
    // What the keyboard holds in that slot now (U-11): the editor's `editing` may be stale (an undo, a read-back changed it).
    const current = next.keys.map((id) => byKey.value.get(id)).find((a) => a && sameSlot(a, next)) ?? null;
    const before = editing ?? current;
    if (current && current.type !== 'READONLY' && (isGeneric ? sameGenericAssignment(current, next, device.keys) : sameRecord(current, next))) {
      // Already shown, but maybe only optimistically (a queued or failed write): report success only once it is written.
      if (sync.state !== 'saved') await sync.flush();
      return;
    }
    const change: Change = { before, after: next };
    if (isGeneric) await ensureBoardPerf(change);
    const pending = commit(change);
    let failure: unknown = null;
    await settle(pending, change).catch((err) => { failure = err; });
    if (pending.verified && (!isGeneric || (!pending.dropped && !failure))) {
      const saved = next;
      const keysLabel = saved.keys.map((id) => device.legend(device.keys[id])).join(' + ');
      history.push({
        labelMsg: msg('advanced.histSave', { type: typeNameMsg(saved), keys: keysLabel }),
        undo: () => commit({ before: saved, after: before && before.type !== 'READONLY' ? before : null }),
        redo: () => commit(change),
      });
    }
    if (failure) throw failure;
  }

  /** Clear an assignment (both keys of a pair). Read-only kinds cannot be re-created, so they get no undo. */
  async function remove(a: Assignment): Promise<void> {
    if (loadedProfile.value !== device.activeProfile) throw new Error(tr('advanced.notLoaded'));
    const isGeneric = device.support === 'generic';
    if (isGeneric) {
      const blocked = blockedCodeForAssignment(a);
      if (blocked !== null) throw new Error(blockedCellMessage(blocked));
    }
    // `a` came from a list or dialog shown earlier: delete it only while the active profile still has exactly it.
    const cur = byKey.value.get(a.keys[0]);
    if (!cur || !sameSlot(cur, a) || !(isGeneric ? sameGenericAny(cur, a, device.keys) : sameRecord(cur, a))) {
      throw new Error(tr('advanced.changedMeanwhile'));
    }
    const change: Change = { before: a, after: null };
    if (isGeneric) await ensureBoardPerf(change);
    const pending = commit(change);
    let failure: unknown = null;
    await settle(pending, change).catch((err) => { failure = err; });
    if (pending.verified && (!isGeneric || (!pending.dropped && !failure)) && a.type !== 'READONLY') {
      const keysLabel = a.keys.map((id) => device.legend(device.keys[id])).join(' + ');
      history.push({
        labelMsg: msg('advanced.histRemove', { type: typeNameMsg(a), keys: keysLabel }),
        undo: () => commit({ before: null, after: a }),
        redo: () => commit({ before: a, after: null }),
      });
    }
    if (failure) throw failure;
  }

  return {
    records, loading, loadedCount, loadError, loadedProfile, assignments, byKey,
    blockedCodeForKey, blockedCodeForAssignment,
    load, performanceOf, conflictFor, save, remove, typeName,
  };
});
