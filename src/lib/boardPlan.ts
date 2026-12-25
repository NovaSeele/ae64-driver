// Pure planning, pre-write validation, post-write comparison and section put-back for AE64 restore and profile copy.
// No transport, store, DOM or i18n text.

import {
  ALLOWED_BOARDS, FAMILY, KEYCODE_GROUPS, LAYER_COUNT, LED_RECORDS_PER_PACKET, MACRO_SLOTS, PALETTE_SIZE,
  REPORT_LENGTH, decodeCombo, isRtMode, mmToUm, umToMm,
} from '../protocol';
import type {
  AdvancedRecord, LedRecord, LightingBase, MacroAction, MacroMeta, PaletteEntry, PerfMode, Performance, PhysicalKey,
} from '../protocol';
import {
  BLOCKED_KEYCODES, DIST_FIELDS, UnsafeCommandError, checkFrame, checkPerformanceWrite, isWritableKeycode,
} from '../protocol/safety';
import {
  encodeClearAdvanced, encodeColors, encodeDks, encodeLightingBase, encodeMacroMeta, encodeMacroPages,
  encodeMpt, encodePalette, encodeProfileName, encodeRappySnappyPair, encodeSocdPair, storedProfileName,
} from '../protocol/codec';
import { restoreFrames } from '../protocol/client';
import {
  assignmentsFrom, mptLimit, normalizeDksMask, recordsOf, validateAssignment,
} from '../stores/advanced';
import type { WritableAssignment } from '../stores/advanced';
import { MACRO_MODES, actionLimit, storedRepeat, validateDraft } from '../stores/macro';
import type { MacroMode } from '../stores/macro';
import { breaksFnRule } from '../stores/keymap';
import { isKnownMode, perfMinMm, rangeMm } from '../stores/performance';
import { advancedRecordEqual, ledPageEqual, lightBaseEqual, paletteEqual } from './mkbwRestore';
import { PROFILE_SLOTS } from './boardState';
import type {
  AreaState, BoardContext, BoardSource, LiveBoard, LiveProfile, MacroState, SourceProfile, Travel,
} from './boardState';

export type Section = 'macros' | 'keymap' | 'advanced' /* advanced keys + travel */ | 'lighting' | 'name' | 'settings';
export interface Refusal { section: Section; profile: number | null; code: string; ids?: number[]; layer?: number; detail?: string }
export interface Target { from: number; to: number; name: boolean }
export interface Selection { kind: 'restore' | 'copy'; targets: Target[]; macros: boolean; settings: boolean }
export type PlanResult = { ok: true; plan: BoardPlan } | { ok: false; refusals: Refusal[] };

export interface BoardPlan {
  mode: { from: number; to: number } | null;
  macros: MacroOp[];
  profiles: ProfilePlan[];
  settings: { rgbSleep?: number; shakeOptimization?: boolean };
}

export interface ProfilePlan {
  index: number;
  keymap: { layer: number; id: number; code: number; was: number }[];
  factory: { layer: number; id: number; code: number; factory: number }[];
  unrestorable: { layer: number; id: number; code: number }[];
  advanced: AdvancedOp[];
  advancedLeft: number[];
  travel: Record<number, Travel>;
  travelChanged: number[];
  travelLeft: number[];
  lighting: LightingOp[];
  name: string | null;
}

export type AdvancedOp = { type: 'clear'; id: number } | { type: 'set'; assignment: WritableAssignment };
export type LightingOp =
  | { type: 'base'; area: number; base: LightingBase }
  | { type: 'palette'; area: number; palette: PaletteEntry[] }
  | { type: 'leds'; area: number; page: number; leds: LedRecord[] };
export type MacroOp = { id: number; meta: MacroMeta; actions: MacroAction[] };

/** One difference reported by `diffSection`, or one unwritable item reported in `planPutBack().cannot`. */
export interface Difference {
  section: Section;
  profile: number | null;
  kind: 'keymap' | 'systemMode' | 'advanced' | 'travel' | 'lightBase' | 'palette' | 'leds' | 'lighting' | 'macro' | 'name' | 'rgbSleep' | 'shakeOptimization';
  id?: number;
  layer?: number;
  area?: number;
  page?: number;
  reason?: string;
  detail?: string;
}

// ------------------------------------------------------------------ Constants

const ASSIGNABLE_KEYCODES = new Set<number>();
for (const g of KEYCODE_GROUPS) {
  for (const entry of g.codes) ASSIGNABLE_KEYCODES.add(entry.code);
}

const TRAVEL_TOLERANCE = 0.0005;
/** Travel fields compared for equality (normalRelease is tied to normalPress by AE64 firmware on write). */
const TRAVEL_COMPARE_FIELDS = [
  'normalPress', 'rtFirstTouch', 'rtPress', 'rtRelease', 'pressDeadStroke', 'releaseDeadStroke',
] as const;

const DEFAULT_MACRO_CAPACITY = 960;
const PROFILE_NAME_MAX_BYTES = 32;
const MAX_LED_PAGES = 9;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const UTF8_ENCODER = new TextEncoder();

/** Write command prefixes a board plan may ever produce. Excludes 02 01, 02 05 02, 02 06, 02 07, 02 09, 08, 10. */
const ALLOWED_PLAN_PREFIXES: readonly (readonly number[])[] = [
  [FAMILY.GLOBAL, 0x03, 0x04],
  [FAMILY.GLOBAL, 0x04, 0x02],
  [FAMILY.GLOBAL, 0x0d, 0x00],
  [FAMILY.GLOBAL, 0x10, 0x00],
  [FAMILY.LAYOUT, 0x04],
  [FAMILY.PERFORMANCE, 0x02],
  [FAMILY.LIGHTING, 0x02],
  [FAMILY.LIGHTING, 0x04],
  [FAMILY.ADVANCED, 0x02],
  [FAMILY.MACRO, 0x02],
  [FAMILY.MACRO, 0x04],
];

// ------------------------------------------------------------------ Primitives & cloning

const isIntIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

const isByte = (v: unknown): v is number => isIntIn(v, 0, 0xff);
const isSlot = (v: unknown): v is number => isIntIn(v, 0, PROFILE_SLOTS - 1);
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function emptyProfilePlan(index: number): ProfilePlan {
  return {
    index,
    keymap: [],
    factory: [],
    unrestorable: [],
    advanced: [],
    advancedLeft: [],
    travel: {},
    travelChanged: [],
    travelLeft: [],
    lighting: [],
    name: null,
  };
}

function emptyBoardPlan(): BoardPlan {
  return { mode: null, macros: [], profiles: [], settings: {} };
}

function profileHasWrites(p: ProfilePlan): boolean {
  return p.keymap.length > 0
    || p.advanced.length > 0
    || Object.keys(p.travel).length > 0
    || p.lighting.length > 0
    || p.name !== null;
}

function cloneTravel(t: Travel | Performance): Travel {
  return {
    mode: t.mode,
    normalPress: t.normalPress,
    normalRelease: t.normalRelease,
    rtFirstTouch: t.rtFirstTouch,
    rtPress: t.rtPress,
    rtRelease: t.rtRelease,
    pressDeadStroke: t.pressDeadStroke,
    releaseDeadStroke: t.releaseDeadStroke,
  };
}

function clonePerformance(p: Performance): Performance {
  return {
    mode: p.mode,
    normalPress: p.normalPress,
    normalRelease: p.normalRelease,
    rtFirstTouch: p.rtFirstTouch,
    rtPress: p.rtPress,
    rtRelease: p.rtRelease,
    pressDeadStroke: p.pressDeadStroke,
    releaseDeadStroke: p.releaseDeadStroke,
    axis: p.axis,
    calibrate: p.calibrate,
    axisV2Id: p.axisV2Id,
    axisRangeMax: p.axisRangeMax,
    axisCoefficient: p.axisCoefficient,
  };
}

function cloneAdvanced(r: AdvancedRecord): AdvancedRecord {
  switch (r.type) {
    case 'NONE': return { mode: 0, row: r.row, col: r.col, type: 'NONE' };
    case 'DKS': return { mode: 1, row: r.row, col: r.col, type: 'DKS', keycodes: [...r.keycodes], travels: [...r.travels], deadzones: [...r.deadzones] };
    case 'MPT': return { mode: 2, row: r.row, col: r.col, type: 'MPT', keycodes: [...r.keycodes], depths: [...r.depths] };
    case 'MT': return { mode: 3, row: r.row, col: r.col, type: 'MT', keycodes: [...r.keycodes], time: r.time };
    case 'TGL': return { mode: 4, row: r.row, col: r.col, type: 'TGL', keycode: r.keycode, time: r.time };
    case 'END': return { mode: 5, row: r.row, col: r.col, type: 'END', keycodes: [...r.keycodes], delay: r.delay };
    case 'SOCD': return { mode: 6, row: r.row, col: r.col, type: 'SOCD', pairedRow: r.pairedRow, pairedCol: r.pairedCol, keycodes: [...r.keycodes], delay: r.delay, socdMode: r.socdMode };
    case 'RS': return { mode: 7, row: r.row, col: r.col, type: 'RS', pairedRow: r.pairedRow, pairedCol: r.pairedCol, keycodes: [...r.keycodes], delay: r.delay };
    case 'UNKNOWN': return { mode: r.mode, row: r.row, col: r.col, type: 'UNKNOWN', raw: [...r.raw] };
  }
}

function cloneAssignment(a: WritableAssignment): WritableAssignment {
  switch (a.type) {
    case 'DKS': return { type: 'DKS', keys: [a.keys[0]], keycodes: [...a.keycodes], travels: [...a.travels], dbs: [...a.dbs] };
    case 'MPT': return { type: 'MPT', keys: [a.keys[0]], keycodes: [...a.keycodes], depths: [...a.depths] };
    case 'SOCD': return { type: 'SOCD', keys: [a.keys[0], a.keys[1]], keycodes: [...a.keycodes], delay: a.delay, mode: a.mode };
    case 'RS': return { type: 'RS', keys: [a.keys[0], a.keys[1]], keycodes: [...a.keycodes], delay: a.delay };
  }
}

function cloneAreaState(a: AreaState): AreaState {
  return {
    area: a.area,
    base: { ...a.base },
    palette: a.palette.map((e) => ({ ...e })),
    leds: a.leds.map((l) => ({ ...l })),
  };
}

function cloneMacro(m: MacroState): MacroState {
  return { meta: { ...m.meta }, actions: m.actions.map((a) => ({ ...a })) };
}

function cloneLiveProfile(p: LiveProfile): LiveProfile {
  const keymap: Record<number, Record<number, number>> = {};
  for (const [layer, map] of Object.entries(p.keymap)) keymap[Number(layer)] = { ...map };
  const travel: Record<number, Performance> = {};
  for (const [id, perf] of Object.entries(p.travel)) travel[Number(id)] = clonePerformance(perf);
  const advanced: Record<number, AdvancedRecord> = {};
  for (const [id, rec] of Object.entries(p.advanced)) advanced[Number(id)] = cloneAdvanced(rec);
  return {
    index: p.index,
    name: p.name,
    keymap,
    travel,
    advanced,
    lighting: p.lighting.map(cloneAreaState),
  };
}

function cloneLiveBoard(b: LiveBoard): LiveBoard {
  return {
    boardIdHex: b.boardIdHex,
    settings: { ...b.settings },
    macros: b.macros.map(cloneMacro),
    profiles: b.profiles.map(cloneLiveProfile),
  };
}

function mergeTravel(base: Performance, travel: Travel): Performance {
  return {
    mode: travel.mode as PerfMode,
    normalPress: travel.normalPress,
    normalRelease: travel.normalRelease,
    rtFirstTouch: travel.rtFirstTouch,
    rtPress: travel.rtPress,
    rtRelease: travel.rtRelease,
    pressDeadStroke: travel.pressDeadStroke,
    releaseDeadStroke: travel.releaseDeadStroke,
    axis: base.axis,
    calibrate: base.calibrate,
    axisV2Id: base.axisV2Id,
    axisRangeMax: base.axisRangeMax,
    axisCoefficient: base.axisCoefficient,
  };
}

function sameSensorFields(a: Performance, b: Performance): boolean {
  return a.axis === b.axis
    && a.calibrate === b.calibrate
    && a.axisV2Id === b.axisV2Id
    && a.axisRangeMax === b.axisRangeMax
    && a.axisCoefficient === b.axisCoefficient;
}

// ------------------------------------------------------------------ Equality helpers

function travelEqual(a: Travel | Performance, b: Travel | Performance): boolean {
  if (!a || !b || a.mode !== b.mode) return false;
  for (const f of TRAVEL_COMPARE_FIELDS) {
    if (!isFiniteNum(a[f]) || !isFiniteNum(b[f]) || mmToUm(a[f]) !== mmToUm(b[f])) return false;
  }
  return true;
}

function advancedEqual(a: AdvancedRecord, b: AdvancedRecord): boolean {
  if (a.type === 'NONE' && b.type === 'NONE' && a.mode === 0 && b.mode === 0) return true;
  try {
    return advancedRecordEqual(a, b);
  } catch {
    return false;
  }
}

function isMacroEmpty(m: MacroState): boolean {
  return !m.meta.valid || m.actions.length === 0;
}

function macroExactEqual(a: MacroState, b: MacroState): boolean {
  const ea = isMacroEmpty(a);
  const eb = isMacroEmpty(b);
  if (ea && eb) return true;
  if (ea !== eb) return false;
  if (a.meta.mode !== b.meta.mode) return false;
  if (a.meta.repeatCount !== b.meta.repeatCount) return false;
  if (a.actions.length !== b.actions.length) return false;
  for (let i = 0; i < a.actions.length; i++) {
    const x = a.actions[i];
    const y = b.actions[i];
    if (!x || !y || x.down !== y.down || x.delay !== y.delay || x.keycode !== y.keycode) return false;
  }
  return true;
}

function macroMatchesCurrent(src: MacroState, cur: MacroState): boolean {
  if (macroExactEqual(src, cur)) return true;
  if (isMacroEmpty(src) || isMacroEmpty(cur)) return false;
  if (!MACRO_MODES.includes(src.meta.mode as MacroMode) || !isIntIn(src.meta.repeatCount, 0, 0xffff)) return false;
  if (src.meta.mode !== cur.meta.mode) return false;
  if (storedRepeat(src.meta) !== cur.meta.repeatCount) return false;
  if (src.actions.length !== cur.actions.length) return false;
  for (let i = 0; i < src.actions.length; i++) {
    const x = src.actions[i];
    const y = cur.actions[i];
    if (!x || !y || x.down !== y.down || x.delay !== y.delay || x.keycode !== y.keycode) return false;
  }
  return true;
}

// ------------------------------------------------------------------ Frame guards & encoders

function checkPlanFrame(frame: readonly number[]): string | null {
  if (!frame.length || frame.length > REPORT_LENGTH) return 'frame length out of range';
  if (!ALLOWED_PLAN_PREFIXES.some((prefix) => prefix.every((b, i) => frame[i] === b))) {
    return 'command prefix is not allowed in a board plan';
  }
  for (let i = 0; i < frame.length; i++) {
    if (!isByte(frame[i])) return `byte ${i} out of range`;
  }
  try {
    checkFrame(frame);
    return null;
  } catch (err) {
    return err instanceof UnsafeCommandError ? err.reason : 'frame refused';
  }
}

function tryBuildFrame(build: () => number[]): { ok: true; frame: number[] } | { ok: false; reason: string } {
  let frame: number[];
  try {
    frame = build();
  } catch {
    return { ok: false, reason: 'encode failed' };
  }
  const why = checkPlanFrame(frame);
  return why === null ? { ok: true, frame } : { ok: false, reason: why };
}

function encodeProfileNameFrame(profile: number, name: string): number[] {
  return [FAMILY.GLOBAL, 0x03, 0x04, profile, ...encodeProfileName(name)];
}

function encodeLedPageFrame(area: number, page: number, leds: readonly LedRecord[]): number[] {
  return [FAMILY.LIGHTING, 0x04, area, page, ...encodeColors(Array.from(leds))];
}

function encodeAdvancedOpFrames(op: AdvancedOp, keys: readonly PhysicalKey[]): number[][] {
  if (op.type === 'clear') {
    const k = keys[op.id];
    if (!k) throw new RangeError('unknown key');
    return [encodeClearAdvanced(k)];
  }
  const a = op.assignment;
  const k0 = keys[a.keys[0]];
  if (!k0) throw new RangeError('unknown key');
  switch (a.type) {
    case 'DKS':
      return [encodeDks({ pos: k0, keycodes: [...a.keycodes], travels: a.travels.map(normalizeDksMask), dbs: [...a.dbs] })];
    case 'MPT':
      return [encodeMpt({ pos: k0, keycodes: [...a.keycodes], depths: [...a.depths] })];
    case 'SOCD': {
      const k1 = keys[a.keys[1]];
      if (!k1) throw new RangeError('unknown key');
      const [f1, f2] = encodeSocdPair({ first: k0, second: k1, keycodes: [...a.keycodes], delay: a.delay, mode: a.mode });
      return [f1, f2];
    }
    case 'RS': {
      const k1 = keys[a.keys[1]];
      if (!k1) throw new RangeError('unknown key');
      const [f1, f2] = encodeRappySnappyPair({ first: k0, second: k1, keycodes: [...a.keycodes], delay: a.delay });
      return [f1, f2];
    }
  }
}

// ------------------------------------------------------------------ Lookups & completeness

function sortedKeys(keys: readonly PhysicalKey[]): PhysicalKey[] {
  return [...keys].sort((a, b) => a.id - b.id);
}

function findProfile<T extends { index: number }>(list: readonly T[], index: number): T | undefined {
  return list.find((p) => p.index === index);
}

function findMacro(board: LiveBoard, id: number): MacroState | undefined {
  return board.macros.find((m) => m?.meta?.id === id) ?? board.macros[id];
}

function findArea(areas: readonly AreaState[], area: number): AreaState | undefined {
  return areas.find((a) => a.area === area);
}

function isCompleteContext(ctx: BoardContext): boolean {
  if (!ctx || typeof ctx.boardIdHex !== 'string') return false;
  if (!Array.isArray(ctx.keys) || ctx.keys.length === 0) return false;
  for (let i = 0; i < ctx.keys.length; i++) {
    const k = ctx.keys[i];
    if (!k || k.id !== i || !isIntIn(k.row, 1, 5) || !isIntIn(k.col, 0, 20)) return false;
  }
  if (!Array.isArray(ctx.areas) || ctx.areas.length < 2) return false;
  for (let a = 0; a < 2; a++) {
    const info = ctx.areas[a];
    if (!info || !isIntIn(info.modes, 0, 0xff) || !isIntIn(info.leds, 1, MAX_LED_PAGES * LED_RECORDS_PER_PACKET)) {
      return false;
    }
  }
  if (!ctx.macroSpace || !isIntIn(ctx.macroSpace.count, 0, 0xff) || !isIntIn(ctx.macroSpace.capacity, 0, 0xffff)) {
    return false;
  }
  return isFiniteNum(ctx.rtPrecision) && ctx.rtPrecision > 0;
}

function isPerformanceRecord(p: Performance | undefined): p is Performance {
  if (!p || typeof p !== 'object') return false;
  if (!isIntIn(p.mode, 0, 0xff)) return false;
  for (const f of DIST_FIELDS) if (!isFiniteNum(p[f])) return false;
  return isByte(p.axis) && isByte(p.calibrate)
    && isIntIn(p.axisV2Id, 0, 0xffff)
    && isIntIn(p.axisRangeMax, 0, 0xffff)
    && isIntIn(p.axisCoefficient, 0, 0xffff);
}

function isCompleteNow(now: LiveBoard, ctx: BoardContext): boolean {
  if (!now || typeof now !== 'object' || typeof now.boardIdHex !== 'string') return false;
  if (!now.settings || !isIntIn(now.settings.systemMode, 0, 0xff) || !isIntIn(now.settings.rgbSleep, 0, 0xffff) || typeof now.settings.shakeOptimization !== 'boolean') {
    return false;
  }
  if (!Array.isArray(now.macros) || now.macros.length < MACRO_SLOTS) return false;
  const seenMacroIds = new Set<number>();
  for (let i = 0; i < MACRO_SLOTS; i++) {
    const m = findMacro(now, i);
    if (!m || !m.meta || m.meta.id !== i || seenMacroIds.has(i)) return false;
    if (typeof m.meta.valid !== 'boolean' || !Array.isArray(m.actions)) return false;
    if (!isIntIn(m.meta.actionCount, 0, 0xffff) || !isIntIn(m.meta.repeatCount, 0, 0xffff) || !isByte(m.meta.mode)) return false;
    if (m.meta.valid && m.actions.length !== m.meta.actionCount) return false;
    seenMacroIds.add(i);
  }
  if (!Array.isArray(now.profiles) || now.profiles.length !== PROFILE_SLOTS) return false;
  const seenProfiles = new Set<number>();
  for (const p of now.profiles) {
    if (!p || !isSlot(p.index) || seenProfiles.has(p.index)) return false;
    seenProfiles.add(p.index);
    if (typeof p.name !== 'string') return false;
    if (!p.keymap || !p.travel || !p.advanced || !Array.isArray(p.lighting)) return false;
    for (let layer = 0; layer < LAYER_COUNT; layer++) {
      const layerMap = p.keymap[layer];
      if (!layerMap) return false;
      for (const k of ctx.keys) {
        if (!isIntIn(layerMap[k.id], 0, 0xffff)) return false;
      }
    }
    for (const k of ctx.keys) {
      if (!isPerformanceRecord(p.travel[k.id])) return false;
      const adv = p.advanced[k.id];
      if (!adv || typeof adv !== 'object' || typeof adv.type !== 'string' || !isByte(adv.mode)) return false;
    }
    const seenAreas = new Set<number>();
    for (const a of p.lighting) {
      if (!a || (a.area !== 0 && a.area !== 1) || seenAreas.has(a.area)) return false;
      seenAreas.add(a.area);
      if (!a.base || a.base.area !== a.area || !Array.isArray(a.palette) || a.palette.length !== PALETTE_SIZE) return false;
      if (!Array.isArray(a.leds) || a.leds.length !== ctx.areas[a.area].leds) return false;
    }
    if (seenAreas.size !== 2) return false;
  }
  return seenProfiles.size === PROFILE_SLOTS;
}

function hasKeymapEntries(keymap: SourceProfile['keymap'], keys: readonly PhysicalKey[]): boolean {
  if (!keymap) return false;
  for (let layer = 0; layer < LAYER_COUNT; layer++) {
    const layerMap = keymap[layer];
    if (!layerMap) continue;
    for (const k of keys) if (layerMap[k.id] !== undefined) return true;
  }
  return false;
}

// ------------------------------------------------------------------ Advanced-key grouping & analysis

interface AdvancedSideAnalysis {
  writable: WritableAssignment[];
  writableByKey: Map<number, WritableAssignment>;
  readOnly: Set<number>;
  /** Keys whose read-only status comes from a half/asymmetric SOCD or RS record (never MT/TGL/END/UNKNOWN). */
  halfPairOnly: Set<number>;
}

function reproducesRecord(orig: AdvancedRecord, repro: AdvancedRecord): boolean {
  if (orig.type === 'DKS') {
    if (!Array.isArray(orig.travels) || orig.travels.length !== 4 || !orig.travels.every(isByte)) return false;
    const normalized: AdvancedRecord = {
      ...orig,
      travels: orig.travels.map(normalizeDksMask) as [number, number, number, number],
    };
    return advancedRecordEqual(normalized, repro);
  }
  return advancedRecordEqual(orig, repro);
}

function analyzeAdvancedSide(records: Record<number, AdvancedRecord>, keys: readonly PhysicalKey[]): AdvancedSideAnalysis {
  const writable: WritableAssignment[] = [];
  const writableByKey = new Map<number, WritableAssignment>();
  const readOnly = new Set<number>();
  const halfPairOnly = new Set<number>();

  let list: ReturnType<typeof assignmentsFrom>;
  try {
    list = assignmentsFrom(records, keys);
  } catch {
    for (const k of keys) {
      const r = records[k.id];
      if (r && r.type !== 'NONE') readOnly.add(k.id);
    }
    return { writable, writableByKey, readOnly, halfPairOnly };
  }

  const covered = new Set<number>();
  for (const a of list) {
    for (const id of a.keys) covered.add(id);
    if (a.type === 'READONLY') {
      const isPairType = a.record.type === 'SOCD' || a.record.type === 'RS';
      for (const id of a.keys) {
        readOnly.add(id);
        if (isPairType) halfPairOnly.add(id);
      }
      continue;
    }
    let ok = true;
    try {
      const repro = recordsOf(a, keys);
      if (repro.size !== a.keys.length) ok = false;
      else {
        for (const id of a.keys) {
          const orig = records[id];
          const got = repro.get(id);
          if (!orig || !got || !reproducesRecord(orig, got)) {
            ok = false;
            break;
          }
        }
      }
    } catch {
      ok = false;
    }
    if (ok) {
      writable.push(a);
      for (const id of a.keys) writableByKey.set(id, a);
    } else {
      const isPairType = a.type === 'SOCD' || a.type === 'RS';
      for (const id of a.keys) {
        readOnly.add(id);
        if (isPairType) halfPairOnly.add(id);
      }
    }
  }

  for (const k of keys) {
    const r = records[k.id];
    if (r && r.type !== 'NONE' && !covered.has(k.id)) readOnly.add(k.id);
  }
  return { writable, writableByKey, readOnly, halfPairOnly };
}

function buildAdvancedGroups(
  targetRecs: Record<number, AdvancedRecord>,
  curRecs: Record<number, AdvancedRecord>,
  targetSide: AdvancedSideAnalysis,
  curSide: AdvancedSideAnalysis,
  keys: readonly PhysicalKey[],
): number[][] {
  const parent = new Map<number, number>();
  const byPos = new Map<string, PhysicalKey>();
  for (const k of keys) {
    parent.set(k.id, k.id);
    byPos.set(`${k.row}:${k.col}`, k);
  }
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r)! !== r) r = parent.get(r)!;
    while (parent.get(x)! !== r) {
      const next = parent.get(x)!;
      parent.set(x, r);
      x = next;
    }
    return r;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb));
  };

  for (const a of targetSide.writable) {
    if (a.keys.length === 2) unite(a.keys[0], a.keys[1]);
  }
  for (const a of curSide.writable) {
    if (a.keys.length === 2) unite(a.keys[0], a.keys[1]);
  }
  // Connect asymmetric/dangling pair records to their target key when that key is non-NONE on either side.
  for (const recs of [targetRecs, curRecs]) {
    for (const k of keys) {
      const r = recs[k.id];
      if (!r || (r.type !== 'SOCD' && r.type !== 'RS')) continue;
      const partner = byPos.get(`${r.pairedRow}:${r.pairedCol}`);
      if (!partner || partner.id === k.id) continue;
      const pTarget = targetRecs[partner.id];
      const pCur = curRecs[partner.id];
      if ((pTarget && pTarget.type !== 'NONE') || (pCur && pCur.type !== 'NONE')) {
        unite(k.id, partner.id);
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (const k of sortedKeys(keys)) {
    const r = find(k.id);
    const g = groups.get(r);
    if (g) g.push(k.id);
    else groups.set(r, [k.id]);
  }
  return [...groups.values()];
}

function buildGroupOps(
  group: readonly number[],
  curRecs: Record<number, AdvancedRecord>,
  targetSide: AdvancedSideAnalysis,
  keys: readonly PhysicalKey[],
): { clears: number[]; sets: WritableAssignment[] } {
  const byPos = new Map<string, PhysicalKey>();
  for (const k of keys) byPos.set(`${k.row}:${k.col}`, k);

  const clears: number[] = [];
  const clearedSet = new Set<number>();
  for (const id of group) {
    const cur = curRecs[id];
    if (!cur || cur.type === 'NONE') continue;
    const targetAssign = targetSide.writableByKey.get(id);
    if (!targetAssign || targetAssign.type !== cur.type) {
      clears.push(id);
      clearedSet.add(id);
      continue;
    }
    if (cur.type === 'SOCD' || cur.type === 'RS') {
      const curPartner = byPos.get(`${cur.pairedRow}:${cur.pairedCol}`);
      const samePair = targetAssign.keys.length === 2
        && curPartner !== undefined
        && targetAssign.keys.includes(curPartner.id);
      if (!samePair) {
        clears.push(id);
        clearedSet.add(id);
      }
    }
  }

  const sets: WritableAssignment[] = [];
  const emitted = new Set<WritableAssignment>();
  for (const id of group) {
    const a = targetSide.writableByKey.get(id);
    if (!a || emitted.has(a)) continue;
    emitted.add(a);
    const repro = recordsOf(a, keys);
    const unchanged = a.keys.every((kId) => !clearedSet.has(kId) && advancedEqual(repro.get(kId)!, curRecs[kId]));
    if (!unchanged) sets.push(cloneAssignment(a));
  }
  return { clears, sets };
}

function sortAdvancedOps(clears: number[], sets: WritableAssignment[]): AdvancedOp[] {
  clears.sort((a, b) => a - b);
  sets.sort((a, b) => a.keys[0] - b.keys[0] || (a.keys[1] ?? -1) - (b.keys[1] ?? -1));
  return [
    ...clears.map((id): AdvancedOp => ({ type: 'clear', id })),
    ...sets.map((assignment): AdvancedOp => ({ type: 'set', assignment })),
  ];
}

// ------------------------------------------------------------------ Travel validation

function differingDistance(v: number): number {
  return isFiniteNum(v) && mmToUm(v) === 1000 ? 2.0 : 1.0;
}

/**
 * Synthetic post-reset Performance carrying `cur`'s own sensor fields, with a different mode (never 2)
 * and every distance differing from `wanted` (in both float and integer µm), so every field is checked
 * as a change without guessing the firmware's reset defaults.
 */
function differingResetRecord(cur: Performance, wanted: Travel): Performance {
  return {
    mode: (wanted.mode === 0 ? 1 : 0) as PerfMode,
    normalPress: differingDistance(wanted.normalPress),
    normalRelease: differingDistance(wanted.normalRelease),
    rtFirstTouch: differingDistance(wanted.rtFirstTouch),
    rtPress: differingDistance(wanted.rtPress),
    rtRelease: differingDistance(wanted.rtRelease),
    pressDeadStroke: differingDistance(wanted.pressDeadStroke),
    releaseDeadStroke: differingDistance(wanted.releaseDeadStroke),
    axis: cur.axis,
    calibrate: cur.calibrate,
    axisV2Id: cur.axisV2Id,
    axisRangeMax: cur.axisRangeMax,
    axisCoefficient: cur.axisCoefficient,
  };
}

function validateTravelWrite(
  id: number,
  key: PhysicalKey,
  wanted: Travel,
  cur: Performance,
  ctx: BoardContext,
  profile: number | null,
  refusals: Refusal[],
  before?: Performance,
): Performance | null {
  if (!isKnownMode(wanted.mode)) {
    refusals.push({ section: 'advanced', profile, code: 'bad_travel_mode', ids: [id] });
    return null;
  }
  if (wanted.mode === 2 && !ctx.intervalRt && cur.mode !== 2 && before?.mode !== 2) {
    refusals.push({ section: 'advanced', profile, code: 'mode2_unsupported', ids: [id] });
    return null;
  }
  const max = rangeMm(cur);
  let fieldBad = false;
  for (const f of DIST_FIELDS) {
    const v = wanted[f];
    const keptFromBefore = before !== undefined && isFiniteNum(v) && mmToUm(v) === mmToUm(before[f]);
    if (!isFiniteNum(v) || v < 0 || (!keptFromBefore && v > max + TRAVEL_TOLERANCE)) {
      refusals.push({ section: 'advanced', profile, code: 'bad_travel_distance', ids: [id], detail: f });
      fieldBad = true;
    }
  }
  const min = perfMinMm(ctx.rtPrecision);
  const minFields = isRtMode(wanted.mode)
    ? (['normalPress', 'rtFirstTouch', 'rtPress', 'rtRelease'] as const)
    : (['normalPress'] as const);
  for (const f of minFields) {
    const v = wanted[f];
    if (!isFiniteNum(v)) continue;
    if (mmToUm(v) === mmToUm(cur[f])) continue;
    if (before !== undefined && mmToUm(v) === mmToUm(before[f])) continue;
    if (v < min - 1e-9) {
      refusals.push({ section: 'advanced', profile, code: 'travel_below_min', ids: [id], detail: f });
      fieldBad = true;
    }
  }
  if (fieldBad) return null;

  const merged = mergeTravel(cur, wanted);
  if (!sameSensorFields(cur, merged)) {
    refusals.push({ section: 'advanced', profile, code: 'sensor_changed', ids: [id] });
    return null;
  }
  const seen = before ? [before, cur] : [cur];
  const guardWhy = checkPerformanceWrite(merged, seen, { intervalRt: ctx.intervalRt, boardIdHex: ctx.boardIdHex });
  if (guardWhy) {
    refusals.push({ section: 'advanced', profile, code: 'travel_guard', ids: [id], detail: guardWhy });
    return null;
  }
  const frameRes = tryBuildFrame(() => restoreFrames.performance(key, merged));
  if (!frameRes.ok) {
    refusals.push({ section: 'advanced', profile, code: 'frame_refused', ids: [id], detail: frameRes.reason });
    return null;
  }
  return merged;
}

// ------------------------------------------------------------------ planBoard

export function planBoard(source: BoardSource, now: LiveBoard, sel: Selection, ctx: BoardContext): PlanResult {
  const refusals: Refusal[] = [];

  if (!isCompleteContext(ctx)) {
    refusals.push({ section: 'settings', profile: null, code: 'invalid_context' });
    return { ok: false, refusals };
  }

  const ctxBoard = ctx.boardIdHex.toLowerCase();
  if (!ALLOWED_BOARDS.includes(ctxBoard)) {
    refusals.push({ section: 'settings', profile: null, code: 'board_not_allowed' });
  }
  if (!now || typeof now.boardIdHex !== 'string' || now.boardIdHex.toLowerCase() !== ctxBoard) {
    refusals.push({ section: 'settings', profile: null, code: 'board_mismatch' });
  }
  if (!source || typeof source.boardIdHex !== 'string' || source.boardIdHex.toLowerCase() !== ctxBoard) {
    refusals.push({ section: 'settings', profile: null, code: 'board_mismatch' });
  }
  if (!isCompleteNow(now, ctx)) {
    refusals.push({ section: 'settings', profile: null, code: 'incomplete_now' });
  }

  // Selection validation
  if (!sel || (sel.kind !== 'restore' && sel.kind !== 'copy') || !Array.isArray(sel.targets)) {
    refusals.push({ section: 'settings', profile: null, code: 'invalid_selection' });
    return { ok: false, refusals };
  }
  if (sel.kind === 'copy') {
    if (sel.targets.length !== 1) {
      refusals.push({ section: 'settings', profile: null, code: 'copy_target_count' });
    }
    if (sel.macros) {
      refusals.push({ section: 'macros', profile: null, code: 'copy_macros_forbidden' });
    }
    if (sel.settings) {
      refusals.push({ section: 'settings', profile: null, code: 'copy_settings_forbidden' });
    }
  }

  const seenTargets = new Set<number>();
  const sourceProfilesByIndex = new Map<number, SourceProfile>();
  if (source && Array.isArray(source.profiles)) {
    for (const sp of source.profiles) {
      if (sp && isSlot(sp.index) && !sourceProfilesByIndex.has(sp.index)) {
        sourceProfilesByIndex.set(sp.index, sp);
      }
    }
  }

  for (const t of sel.targets) {
    if (!t || !isSlot(t.from) || !isSlot(t.to)) {
      refusals.push({ section: 'settings', profile: isSlot(t?.to) ? t.to : null, code: 'bad_profile_index' });
      continue;
    }
    if (seenTargets.has(t.to)) {
      refusals.push({ section: 'settings', profile: t.to, code: 'duplicate_target' });
    }
    seenTargets.add(t.to);
    if (!sourceProfilesByIndex.has(t.from)) {
      refusals.push({ section: 'settings', profile: t.to, code: 'missing_source_profile' });
    }
    if (sel.kind === 'copy') {
      if (t.from === t.to) refusals.push({ section: 'settings', profile: t.to, code: 'copy_same_slot' });
      if (t.name) refusals.push({ section: 'name', profile: t.to, code: 'copy_name_forbidden' });
    }
  }

  if (refusals.length > 0) return { ok: false, refusals };

  const plan = emptyBoardPlan();
  const keys = sortedKeys(ctx.keys);
  const targets = [...sel.targets].sort((a, b) => a.to - b.to);

  // 1. System mode (with keymap, not settings)
  const restoresKeymap = sel.kind === 'restore'
    && targets.some((t) => hasKeymapEntries(sourceProfilesByIndex.get(t.from)?.keymap, keys));
  if (restoresKeymap && source.settings?.systemMode !== undefined) {
    const srcMode = source.settings.systemMode;
    if (srcMode !== now.settings.systemMode) {
      if (srcMode !== 0 && srcMode !== 1) {
        refusals.push({ section: 'keymap', profile: null, code: 'bad_system_mode' });
      } else {
        const frameRes = tryBuildFrame(() => restoreFrames.systemMode(srcMode));
        if (!frameRes.ok) {
          refusals.push({ section: 'keymap', profile: null, code: 'frame_refused', detail: frameRes.reason });
        } else {
          plan.mode = { from: now.settings.systemMode, to: srcMode };
        }
      }
    }
  }

  // 2. Macros
  if (sel.macros && source.macros !== undefined) {
    planMacros(source.macros, now, ctx, plan, refusals);
  }

  // 3. Target profiles
  for (const t of targets) {
    const srcProf = sourceProfilesByIndex.get(t.from)!;
    const nowProf = findProfile(now.profiles, t.to)!;
    const profPlan = emptyProfilePlan(t.to);

    // 3a. Keymap
    const afterLayer0 = planKeymap(srcProf, nowProf, keys, t.to, profPlan, refusals);

    // 3b. Advanced keys
    const { touchedIds: touchedAdvIds, refusedTravelIds } = planAdvanced(srcProf, nowProf, afterLayer0, keys, ctx, t.to, profPlan, refusals);

    // 3c. Travel
    planTravel(srcProf, nowProf, touchedAdvIds, refusedTravelIds, keys, ctx, t.to, profPlan, refusals);

    // 3d. Lighting
    planLighting(srcProf, nowProf, ctx, t.to, profPlan, refusals);

    // 3e. Name
    if (t.name) {
      planName(srcProf, nowProf, t.to, profPlan, refusals);
    }

    plan.profiles.push(profPlan);
  }

  // 4. Settings (rgbSleep and shakeOptimization only)
  if (sel.settings && source.settings !== undefined) {
    planSettings(source.settings, now, plan, refusals);
  }

  if (refusals.length > 0) return { ok: false, refusals };
  return { ok: true, plan };
}

function planMacros(
  srcMacros: readonly MacroState[],
  now: LiveBoard,
  ctx: BoardContext,
  plan: BoardPlan,
  refusals: Refusal[],
): void {
  if (!Array.isArray(srcMacros)) {
    refusals.push({ section: 'macros', profile: null, code: 'bad_macros' });
    return;
  }
  const byId = new Map<number, MacroState>();
  for (const m of srcMacros) {
    if (!m || !m.meta || !isIntIn(m.meta.id, 0, MACRO_SLOTS - 1) || !Array.isArray(m.actions)) {
      refusals.push({ section: 'macros', profile: null, code: 'bad_macro_slot' });
      continue;
    }
    if (byId.has(m.meta.id)) {
      refusals.push({ section: 'macros', profile: null, code: 'duplicate_macro_id', ids: [m.meta.id] });
      continue;
    }
    byId.set(m.meta.id, m);
  }

  const limit = actionLimit(ctx.macroSpace);
  const finalCounts = new Array<number>(MACRO_SLOTS).fill(0);

  for (let id = 0; id < MACRO_SLOTS; id++) {
    const cur = findMacro(now, id)!;
    const src = byId.get(id);
    if (!src) {
      finalCounts[id] = isMacroEmpty(cur) ? 0 : cur.actions.length;
      continue;
    }
    if (macroMatchesCurrent(src, cur)) {
      finalCounts[id] = isMacroEmpty(cur) ? 0 : cur.actions.length;
      continue;
    }
    if (isMacroEmpty(src)) {
      // Source empty, keyboard non-empty: clear data (valid true, 0 actions).
      const mode = MACRO_MODES.includes(cur.meta.mode as MacroMode) ? cur.meta.mode : 0;
      const meta: MacroMeta = {
        id,
        valid: true,
        actionCount: 0,
        repeatCount: storedRepeat({ mode, repeatCount: cur.meta.repeatCount }),
        mode,
      };
      const frameRes = tryBuildFrame(() => encodeMacroMeta(meta));
      if (!frameRes.ok) {
        refusals.push({ section: 'macros', profile: null, code: 'frame_refused', ids: [id], detail: frameRes.reason });
      } else {
        plan.macros.push({ id, meta, actions: [] });
        finalCounts[id] = 0;
      }
      continue;
    }

    // Source non-empty, differs from keyboard.
    if (!MACRO_MODES.includes(src.meta.mode as MacroMode)) {
      refusals.push({ section: 'macros', profile: null, code: 'bad_macro_mode', ids: [id] });
      continue;
    }
    const mode = src.meta.mode as MacroMode;
    if (!isIntIn(src.meta.repeatCount, 0, 0xffff)) {
      refusals.push({ section: 'macros', profile: null, code: 'bad_macro_repeat', ids: [id] });
      continue;
    }
    if (src.actions.some((a) => !a || typeof a.down !== 'boolean' || !isFiniteNum(a.delay) || !isFiniteNum(a.keycode))) {
      refusals.push({ section: 'macros', profile: null, code: 'bad_macro_action', ids: [id] });
      continue;
    }
    const repeatCount = storedRepeat({ mode, repeatCount: src.meta.repeatCount });
    const actions = src.actions.map((a) => ({ down: a.down, delay: a.delay, keycode: a.keycode }));
    if (validateDraft({ valid: true, mode, repeatCount, actions }, limit) !== null) {
      refusals.push({ section: 'macros', profile: null, code: 'invalid_macro', ids: [id] });
      continue;
    }
    const meta: MacroMeta = { id, valid: true, actionCount: actions.length, repeatCount, mode };
    const metaRes = tryBuildFrame(() => encodeMacroMeta(meta));
    if (!metaRes.ok) {
      refusals.push({ section: 'macros', profile: null, code: 'frame_refused', ids: [id], detail: metaRes.reason });
      continue;
    }
    let pagesOk = true;
    try {
      for (const pageFrame of encodeMacroPages(id, actions)) {
        const why = checkPlanFrame(pageFrame);
        if (why !== null) {
          refusals.push({ section: 'macros', profile: null, code: 'frame_refused', ids: [id], detail: why });
          pagesOk = false;
          break;
        }
      }
    } catch {
      refusals.push({ section: 'macros', profile: null, code: 'frame_refused', ids: [id] });
      pagesOk = false;
    }
    if (!pagesOk) continue;

    plan.macros.push({ id, meta, actions });
    finalCounts[id] = actions.length;
  }

  // Total capacity across all 16 slots as they will be, checked only when something is written.
  if (plan.macros.length > 0) {
    const slotCount = Math.max(1, Math.min(MACRO_SLOTS, ctx.macroSpace.count || MACRO_SLOTS));
    const capacity = ctx.macroSpace.capacity || DEFAULT_MACRO_CAPACITY;
    const totalActions = finalCounts.reduce((acc, n) => acc + n, 0);
    if (slotCount + totalActions > capacity) {
      refusals.push({ section: 'macros', profile: null, code: 'macro_capacity' });
    }
  }
}

function planKeymap(
  srcProf: SourceProfile,
  nowProf: LiveProfile,
  keys: readonly PhysicalKey[],
  profile: number,
  profPlan: ProfilePlan,
  refusals: Refusal[],
): Record<number, number> {
  const afterKeymap: Record<number, Record<number, number>> = {};
  for (let l = 0; l < LAYER_COUNT; l++) afterKeymap[l] = { ...nowProf.keymap[l] };
  if (!srcProf.keymap) return afterKeymap[0];

  for (let layer = 0; layer < LAYER_COUNT; layer++) {
    const srcLayer = srcProf.keymap[layer];
    if (!srcLayer) continue;
    for (const k of keys) {
      const code = srcLayer[k.id];
      if (code === undefined) continue;
      const cur = nowProf.keymap[layer][k.id];
      if (cur === code) continue;
      if (!isIntIn(code, 0, 0xffff)) {
        refusals.push({ section: 'keymap', profile, code: 'bad_keycode', layer, ids: [k.id] });
        continue;
      }
      if (BLOCKED_KEYCODES.has(code)) {
        profPlan.unrestorable.push({ layer, id: k.id, code });
        continue;
      }
      if (!ASSIGNABLE_KEYCODES.has(code) && decodeCombo(code) === null) {
        refusals.push({ section: 'keymap', profile, code: 'unassignable_keycode', layer, ids: [k.id] });
        continue;
      }
      if (!isWritableKeycode(code)) {
        refusals.push({ section: 'keymap', profile, code: 'unwritable_keycode', layer, ids: [k.id] });
        continue;
      }
      const frameRes = tryBuildFrame(() => restoreFrames.keycode(k, code, layer));
      if (!frameRes.ok) {
        refusals.push({ section: 'keymap', profile, code: 'frame_refused', layer, ids: [k.id], detail: frameRes.reason });
        continue;
      }
      profPlan.keymap.push({ layer, id: k.id, code, was: cur });
      if (BLOCKED_KEYCODES.has(cur)) profPlan.factory.push({ layer, id: k.id, code, factory: cur });
      afterKeymap[layer][k.id] = code;
    }
  }

  // Fn release rule on the keymap as it will be afterwards (checked for written keys).
  const fnBroken = [...new Set(
    profPlan.keymap
      .filter((entry) => breaksFnRule(afterKeymap, entry.layer, entry.id, entry.code))
      .map((entry) => entry.id),
  )].sort((a, b) => a - b);
  if (fnBroken.length > 0) {
    refusals.push({ section: 'keymap', profile, code: 'fn_rule', ids: fnBroken });
  }

  return afterKeymap[0];
}

function planAdvanced(
  srcProf: SourceProfile,
  nowProf: LiveProfile,
  afterLayer0: Record<number, number>,
  keys: readonly PhysicalKey[],
  ctx: BoardContext,
  profile: number,
  profPlan: ProfilePlan,
  refusals: Refusal[],
): { touchedIds: Set<number>; refusedTravelIds: Set<number> } {
  const touchedIds = new Set<number>();
  const refusedTravelIds = new Set<number>();
  if (!srcProf.advanced) return { touchedIds, refusedTravelIds };

  // Fill any key missing in the source with the keyboard's present record so missing parts yield nothing.
  const srcRecs: Record<number, AdvancedRecord> = {};
  for (const k of keys) srcRecs[k.id] = srcProf.advanced[k.id] ?? nowProf.advanced[k.id];

  const srcSide = analyzeAdvancedSide(srcRecs, ctx.keys);
  const nowSide = analyzeAdvancedSide(nowProf.advanced, ctx.keys);
  const groups = buildAdvancedGroups(srcRecs, nowProf.advanced, srcSide, nowSide, ctx.keys);

  const clears: number[] = [];
  const sets: WritableAssignment[] = [];
  const leftIds = new Set<number>();

  for (const group of groups) {
    const equal = group.every((id) => advancedEqual(srcRecs[id], nowProf.advanced[id]));
    if (equal) continue;

    const hasReadOnly = group.some((id) => srcSide.readOnly.has(id) || nowSide.readOnly.has(id));
    if (hasReadOnly) {
      for (const id of group) leftIds.add(id);
      continue;
    }

    const ops = buildGroupOps(group, nowProf.advanced, srcSide, ctx.keys);
    if (ops.clears.length === 0 && ops.sets.length === 0) continue;

    const hasUnknownTravel = group.some((id) => !isKnownMode(nowProf.travel[id].mode));
    if (hasUnknownTravel) {
      for (const id of group) leftIds.add(id);
      continue;
    }

    // R1a: an advanced write resets travel on the keyboard; prove before the first write that every
    // touched key's wanted travel can be written onto a differing reset record.
    const opTouched = [...new Set([...ops.clears, ...ops.sets.flatMap((a) => a.keys)])].sort((a, b) => a - b);
    let sourceTravelFailed = false;
    let presentTravelFailed = false;
    for (const id of opTouched) {
      const cur = nowProf.travel[id];
      const srcT = srcProf.travel?.[id];
      if (srcT !== undefined && (!srcT || typeof srcT !== 'object')) {
        refusals.push({ section: 'advanced', profile, code: 'bad_travel', ids: [id] });
        refusedTravelIds.add(id);
        sourceTravelFailed = true;
        continue;
      }
      const differs = srcT !== undefined && !travelEqual(cur, srcT);
      const wanted = differs ? cloneTravel(srcT!) : cloneTravel(cur);
      const tmpRefusals: Refusal[] = [];
      const reset = differingResetRecord(cur, wanted);
      if (!validateTravelWrite(id, ctx.keys[id], wanted, reset, ctx, profile, tmpRefusals, cur)) {
        if (differs) {
          refusals.push(...tmpRefusals);
          refusedTravelIds.add(id);
          sourceTravelFailed = true;
        } else {
          presentTravelFailed = true;
        }
      }
    }
    if (presentTravelFailed && !sourceTravelFailed) {
      for (const id of group) leftIds.add(id);
      continue;
    }

    let groupOk = !sourceTravelFailed;
    for (const id of ops.clears) {
      const frameRes = tryBuildFrame(() => encodeClearAdvanced(ctx.keys[id]));
      if (!frameRes.ok) {
        refusals.push({ section: 'advanced', profile, code: 'frame_refused', ids: [id], detail: frameRes.reason });
        groupOk = false;
      }
    }
    for (const a of ops.sets) {
      const mptMax = a.type === 'MPT' ? mptLimit(nowProf.travel[a.keys[0]]) : undefined;
      if (validateAssignment(a, { firmware: ctx.firmware, layer0: (id) => afterLayer0[id], mptMax }) !== null) {
        refusals.push({ section: 'advanced', profile, code: 'invalid_advanced', ids: [...a.keys] });
        groupOk = false;
        continue;
      }
      try {
        for (const frame of encodeAdvancedOpFrames({ type: 'set', assignment: a }, ctx.keys)) {
          const why = checkPlanFrame(frame);
          if (why !== null) {
            refusals.push({ section: 'advanced', profile, code: 'frame_refused', ids: [...a.keys], detail: why });
            groupOk = false;
            break;
          }
        }
      } catch {
        refusals.push({ section: 'advanced', profile, code: 'frame_refused', ids: [...a.keys] });
        groupOk = false;
      }
    }
    if (!groupOk) continue;

    for (const id of ops.clears) {
      clears.push(id);
      touchedIds.add(id);
    }
    for (const a of ops.sets) {
      sets.push(a);
      for (const id of a.keys) touchedIds.add(id);
    }
  }

  profPlan.advanced = sortAdvancedOps(clears, sets);
  profPlan.advancedLeft = [...leftIds].sort((a, b) => a - b);
  return { touchedIds, refusedTravelIds };
}

function planTravel(
  srcProf: SourceProfile,
  nowProf: LiveProfile,
  touchedAdvIds: ReadonlySet<number>,
  refusedTravelIds: ReadonlySet<number>,
  keys: readonly PhysicalKey[],
  ctx: BoardContext,
  profile: number,
  profPlan: ProfilePlan,
  refusals: Refusal[],
): void {
  for (const k of keys) {
    if (refusedTravelIds.has(k.id)) continue;
    const cur = nowProf.travel[k.id];
    const src = srcProf.travel?.[k.id];
    const touched = touchedAdvIds.has(k.id);
    if (src !== undefined && (!src || typeof src !== 'object')) {
      refusals.push({ section: 'advanced', profile, code: 'bad_travel', ids: [k.id] });
      continue;
    }
    const differs = src !== undefined && !travelEqual(cur, src);

    if (!differs && !touched) continue;

    if (differs && !isKnownMode(cur.mode)) {
      profPlan.travelLeft.push(k.id);
      continue;
    }

    const wanted = differs ? cloneTravel(src!) : cloneTravel(cur);
    if (!touched) {
      const merged = validateTravelWrite(k.id, k, wanted, cur, ctx, profile, refusals);
      if (!merged) continue;
    }

    profPlan.travel[k.id] = wanted;
    if (differs) profPlan.travelChanged.push(k.id);
  }
}

function planLighting(
  srcProf: SourceProfile,
  nowProf: LiveProfile,
  ctx: BoardContext,
  profile: number,
  profPlan: ProfilePlan,
  refusals: Refusal[],
): void {
  if (!srcProf.lighting) return;
  if (!Array.isArray(srcProf.lighting)) {
    refusals.push({ section: 'lighting', profile, code: 'bad_lighting' });
    return;
  }

  const byArea = new Map<number, AreaState>();
  for (const entry of srcProf.lighting) {
    if (!entry || (entry.area !== 0 && entry.area !== 1)) {
      refusals.push({ section: 'lighting', profile, code: 'bad_lighting_area' });
      continue;
    }
    if (byArea.has(entry.area)) {
      refusals.push({ section: 'lighting', profile, code: 'duplicate_lighting_area' });
      continue;
    }
    byArea.set(entry.area, entry);
  }

  for (const area of [0, 1]) {
    const srcArea = byArea.get(area);
    if (!srcArea) continue;
    const curArea = findArea(nowProf.lighting, area)!;
    const areaInfo = ctx.areas[area];
    const normalOn = area === 0 ? 3 : 1;

    // Base
    if (srcArea.base !== undefined) {
      const sb = srcArea.base;
      const cb = curArea.base;
      if (!sb || typeof sb !== 'object') {
        refusals.push({ section: 'lighting', profile, code: 'bad_lighting_base', detail: `area:${area}` });
      } else if (!lightBaseEqual(cb, sb)) {
        let baseOk = true;
        if (sb.area !== area) baseOk = false;
        if (!isIntIn(sb.brightness, 0, 100)) baseOk = false;
        if (!isIntIn(sb.speed, 0, 100)) baseOk = false;
        if (sb.direction !== 0 && sb.direction !== 1) baseOk = false;
        if (!isIntIn(sb.paletteIndex, 0, PALETTE_SIZE - 1)) baseOk = false;
        const modeOk = areaInfo.modes > 0
          ? isIntIn(sb.mode, 0, areaInfo.modes - 1)
          : sb.mode === cb.mode;
        if (!modeOk) baseOk = false;
        const openModeOk = isByte(sb.openMode)
          && (sb.openMode === 0 || sb.openMode === normalOn || sb.openMode === cb.openMode);
        if (!openModeOk) baseOk = false;

        if (!baseOk) {
          refusals.push({ section: 'lighting', profile, code: 'bad_lighting_base', detail: `area:${area}` });
        } else {
          const nextBase: LightingBase = {
            area,
            open: sb.openMode !== 0,
            openMode: sb.openMode,
            mode: sb.mode,
            brightness: sb.brightness,
            speed: sb.speed,
            direction: sb.direction,
            paletteIndex: sb.paletteIndex,
          };
          const frameRes = tryBuildFrame(() => encodeLightingBase(nextBase));
          if (!frameRes.ok) {
            refusals.push({ section: 'lighting', profile, code: 'frame_refused', detail: frameRes.reason });
          } else {
            profPlan.lighting.push({ type: 'base', area, base: nextBase });
          }
        }
      }
    }

    // Palette
    if (srcArea.palette !== undefined) {
      if (!Array.isArray(srcArea.palette) || srcArea.palette.length !== PALETTE_SIZE) {
        refusals.push({ section: 'lighting', profile, code: 'bad_palette', detail: `area:${area}` });
      } else if (!srcArea.palette.every((e) => Boolean(e && typeof e === 'object')) || !paletteEqual(curArea.palette, srcArea.palette)) {
        const bytesOk = srcArea.palette.every((e) => e && isByte(e.r) && isByte(e.g) && isByte(e.b) && isByte(e.hue));
        if (!bytesOk) {
          refusals.push({ section: 'lighting', profile, code: 'bad_palette', detail: `area:${area}` });
        } else {
          const pal = srcArea.palette.map((e) => ({ r: e.r, g: e.g, b: e.b, hue: e.hue }));
          const frameRes = tryBuildFrame(() => encodePalette(area, pal));
          if (!frameRes.ok) {
            refusals.push({ section: 'lighting', profile, code: 'frame_refused', detail: frameRes.reason });
          } else {
            profPlan.lighting.push({ type: 'palette', area, palette: pal });
          }
        }
      }
    }

    // LEDs
    if (srcArea.leds !== undefined) {
      if (!Array.isArray(srcArea.leds) || srcArea.leds.length !== areaInfo.leds) {
        refusals.push({ section: 'lighting', profile, code: 'bad_led_count', detail: `area:${area}` });
      } else {
        for (let page = 0; page * LED_RECORDS_PER_PACKET < areaInfo.leds; page++) {
          const start = page * LED_RECORDS_PER_PACKET;
          const end = Math.min(areaInfo.leds, start + LED_RECORDS_PER_PACKET);
          const srcSlice = srcArea.leds.slice(start, end);
          const curSlice = curArea.leds.slice(start, end);
          if (srcSlice.every((r) => Boolean(r && typeof r === 'object')) && ledPageEqual(curSlice, srcSlice)) continue;
          const pageOk = srcSlice.every((r) => r && typeof r.custom === 'boolean' && isByte(r.r) && isByte(r.g) && isByte(r.b));
          if (!pageOk) {
            refusals.push({ section: 'lighting', profile, code: 'bad_led_record', detail: `area:${area}:page:${page}` });
            continue;
          }
          const leds = srcSlice.map((r) => ({ r: r.r, g: r.g, b: r.b, custom: r.custom }));
          const frameRes = tryBuildFrame(() => encodeLedPageFrame(area, page, leds));
          if (!frameRes.ok) {
            refusals.push({ section: 'lighting', profile, code: 'frame_refused', detail: frameRes.reason });
          } else {
            profPlan.lighting.push({ type: 'leds', area, page, leds });
          }
        }
      }
    }
  }
}

function planName(
  srcProf: SourceProfile,
  nowProf: LiveProfile,
  profile: number,
  profPlan: ProfilePlan,
  refusals: Refusal[],
): void {
  if (typeof srcProf.name !== 'string') {
    refusals.push({ section: 'name', profile, code: 'bad_name' });
    return;
  }
  if (srcProf.name === '' || srcProf.name === nowProf.name) return;
  if (CONTROL_CHAR_RE.test(srcProf.name)) {
    refusals.push({ section: 'name', profile, code: 'name_control_char' });
    return;
  }
  if (UTF8_ENCODER.encode(srcProf.name).length > PROFILE_NAME_MAX_BYTES) {
    refusals.push({ section: 'name', profile, code: 'name_too_long' });
    return;
  }
  if (storedProfileName(srcProf.name) !== srcProf.name) {
    refusals.push({ section: 'name', profile, code: 'bad_name' });
    return;
  }
  const frameRes = tryBuildFrame(() => encodeProfileNameFrame(profile, srcProf.name));
  if (!frameRes.ok) {
    refusals.push({ section: 'name', profile, code: 'frame_refused', detail: frameRes.reason });
    return;
  }
  profPlan.name = srcProf.name;
}

function planSettings(
  src: NonNullable<BoardSource['settings']>,
  now: LiveBoard,
  plan: BoardPlan,
  refusals: Refusal[],
): void {
  if (src.rgbSleep !== undefined && src.rgbSleep !== now.settings.rgbSleep) {
    if (!isIntIn(src.rgbSleep, 0, 0xffff)) {
      refusals.push({ section: 'settings', profile: null, code: 'bad_rgb_sleep' });
    } else {
      const frameRes = tryBuildFrame(() => restoreFrames.rgbSleep(src.rgbSleep!));
      if (!frameRes.ok) {
        refusals.push({ section: 'settings', profile: null, code: 'frame_refused', detail: frameRes.reason });
      } else {
        plan.settings.rgbSleep = src.rgbSleep;
      }
    }
  }
  if (src.shakeOptimization !== undefined && src.shakeOptimization !== now.settings.shakeOptimization) {
    if (typeof src.shakeOptimization !== 'boolean') {
      refusals.push({ section: 'settings', profile: null, code: 'bad_shake_optimization' });
    } else {
      const frameRes = tryBuildFrame(() => restoreFrames.shakeOptimization(src.shakeOptimization!));
      if (!frameRes.ok) {
        refusals.push({ section: 'settings', profile: null, code: 'frame_refused', detail: frameRes.reason });
      } else {
        plan.settings.shakeOptimization = src.shakeOptimization;
      }
    }
  }
}

// ------------------------------------------------------------------ travelWrites

/**
 * Travel writes from a fresh read (after the advanced keys were written, which resets travel).
 * The caller must always pass `before` (the performance records read before the section) so values
 * the key already held (below the app minimum, or mode 2 on an older protocol) can be restored safely.
 */
export function travelWrites(
  wanted: Record<number, Travel>,
  fresh: Record<number, Performance>,
  ctx: BoardContext,
  before?: Record<number, Performance>,
): { ok: true; writes: { id: number; next: Performance }[] } | { ok: false; refusals: Refusal[] } {
  const refusals: Refusal[] = [];
  if (!isCompleteContext(ctx)) {
    return { ok: false, refusals: [{ section: 'advanced', profile: null, code: 'invalid_context' }] };
  }
  const writes: { id: number; next: Performance }[] = [];
  const ids = Object.keys(wanted).map(Number).sort((a, b) => a - b);

  for (const id of ids) {
    const key = Number.isInteger(id) ? ctx.keys[id] : undefined;
    if (!key) {
      refusals.push({ section: 'advanced', profile: null, code: 'unknown_key', ids: Number.isInteger(id) ? [id] : undefined });
      continue;
    }
    const w = wanted[id];
    const cur = fresh[id];
    if (!isPerformanceRecord(cur)) {
      refusals.push({ section: 'advanced', profile: null, code: 'missing_fresh_travel', ids: [id] });
      continue;
    }
    if (!w || typeof w !== 'object') {
      refusals.push({ section: 'advanced', profile: null, code: 'bad_travel', ids: [id] });
      continue;
    }
    if (travelEqual(cur, w)) continue;
    if (!isKnownMode(cur.mode)) {
      refusals.push({ section: 'advanced', profile: null, code: 'unknown_travel_mode', ids: [id] });
      continue;
    }
    const prev = before && isPerformanceRecord(before[id]) ? before[id] : undefined;
    const merged = validateTravelWrite(id, key, cloneTravel(w), cur, ctx, null, refusals, prev);
    if (merged) writes.push({ id, next: merged });
  }

  if (refusals.length > 0) return { ok: false, refusals };
  return { ok: true, writes };
}

// ------------------------------------------------------------------ expectedAfter

export function expectedAfter(now: LiveBoard, plan: BoardPlan, ctx: BoardContext): LiveBoard {
  const out = cloneLiveBoard(now);

  if (plan.mode !== null) {
    out.settings.systemMode = plan.mode.to;
  }

  for (const op of plan.macros) {
    const idx = out.macros.findIndex((m) => m.meta.id === op.id);
    const next: MacroState = { meta: { ...op.meta }, actions: op.actions.map((a) => ({ ...a })) };
    if (idx >= 0) out.macros[idx] = next;
    else out.macros[op.id] = next;
  }

  for (const p of plan.profiles) {
    const outProf = findProfile(out.profiles, p.index);
    if (!outProf) continue;

    for (const k of p.keymap) {
      if (!outProf.keymap[k.layer]) outProf.keymap[k.layer] = {};
      outProf.keymap[k.layer][k.id] = k.code;
    }

    for (const op of p.advanced) {
      if (op.type === 'clear') {
        const key = ctx.keys[op.id];
        if (key) outProf.advanced[op.id] = { mode: 0, row: key.row, col: key.col, type: 'NONE' };
      } else {
        for (const [id, rec] of recordsOf(op.assignment, ctx.keys)) {
          outProf.advanced[id] = cloneAdvanced(rec);
        }
      }
    }

    for (const [idStr, trv] of Object.entries(p.travel)) {
      const id = Number(idStr);
      const cur = outProf.travel[id];
      if (cur) {
        // AE64 firmware stores distances in integer µm and ties normalRelease to normalPress on every 04 02 write.
        const q = (mm: number) => umToMm(mmToUm(mm));
        const press = q(trv.normalPress);
        outProf.travel[id] = mergeTravel(cur, {
          mode: trv.mode,
          normalPress: press,
          normalRelease: press,
          rtFirstTouch: q(trv.rtFirstTouch),
          rtPress: q(trv.rtPress),
          rtRelease: q(trv.rtRelease),
          pressDeadStroke: q(trv.pressDeadStroke),
          releaseDeadStroke: q(trv.releaseDeadStroke),
        });
      }
    }

    for (const op of p.lighting) {
      const areaState = findArea(outProf.lighting, op.area);
      if (!areaState) continue;
      if (op.type === 'base') {
        areaState.base = { ...op.base, area: op.area, open: op.base.openMode !== 0 };
      } else if (op.type === 'palette') {
        areaState.palette = op.palette.map((e) => ({ ...e }));
      } else {
        const start = op.page * LED_RECORDS_PER_PACKET;
        for (let i = 0; i < op.leds.length && start + i < areaState.leds.length; i++) {
          areaState.leds[start + i] = { ...op.leds[i] };
        }
      }
    }

    if (p.name !== null) {
      outProf.name = storedProfileName(p.name);
    }
  }

  if (plan.settings.rgbSleep !== undefined) out.settings.rgbSleep = plan.settings.rgbSleep;
  if (plan.settings.shakeOptimization !== undefined) out.settings.shakeOptimization = plan.settings.shakeOptimization;

  return out;
}

// ------------------------------------------------------------------ diffSection

export function diffSection(
  section: Section,
  profile: number | null,
  want: LiveBoard,
  got: LiveBoard,
  ctx: BoardContext,
): Difference[] {
  const diffs: Difference[] = [];
  const keys = sortedKeys(ctx.keys);

  switch (section) {
    case 'macros': {
      for (let id = 0; id < MACRO_SLOTS; id++) {
        const w = findMacro(want, id);
        const g = findMacro(got, id);
        if (!w || !g) {
          if (w !== g) diffs.push({ section, profile: null, kind: 'macro', id, reason: 'missing' });
          continue;
        }
        if (!macroExactEqual(w, g)) diffs.push({ section, profile: null, kind: 'macro', id });
      }
      return diffs;
    }

    case 'settings': {
      if (want.settings.rgbSleep !== got.settings.rgbSleep) {
        diffs.push({ section, profile: null, kind: 'rgbSleep' });
      }
      if (want.settings.shakeOptimization !== got.settings.shakeOptimization) {
        diffs.push({ section, profile: null, kind: 'shakeOptimization' });
      }
      return diffs;
    }

    case 'keymap': {
      if (profile === null) {
        if (want.settings.systemMode !== got.settings.systemMode) {
          diffs.push({ section, profile: null, kind: 'systemMode' });
        }
        return diffs;
      }
      const wp = findProfile(want.profiles, profile);
      const gp = findProfile(got.profiles, profile);
      if (!wp || !gp) {
        diffs.push({ section, profile, kind: 'keymap', reason: 'missing' });
        return diffs;
      }
      for (let layer = 0; layer < LAYER_COUNT; layer++) {
        for (const k of keys) {
          if (wp.keymap[layer]?.[k.id] !== gp.keymap[layer]?.[k.id]) {
            diffs.push({ section, profile, kind: 'keymap', layer, id: k.id });
          }
        }
      }
      return diffs;
    }

    case 'advanced': {
      if (profile === null) return diffs;
      const wp = findProfile(want.profiles, profile);
      const gp = findProfile(got.profiles, profile);
      if (!wp || !gp) {
        diffs.push({ section, profile, kind: 'advanced', reason: 'missing' });
        return diffs;
      }
      for (const k of keys) {
        const wa = wp.advanced[k.id];
        const ga = gp.advanced[k.id];
        if (!wa || !ga) {
          if (wa !== ga) diffs.push({ section, profile, kind: 'advanced', id: k.id, reason: 'missing' });
          continue;
        }
        if (!advancedEqual(wa, ga)) diffs.push({ section, profile, kind: 'advanced', id: k.id });
      }
      for (const k of keys) {
        const wt = wp.travel[k.id];
        const gt = gp.travel[k.id];
        if (!wt || !gt) {
          if (wt !== gt) diffs.push({ section, profile, kind: 'travel', id: k.id, reason: 'missing' });
          continue;
        }
        if (!travelEqual(wt, gt)) diffs.push({ section, profile, kind: 'travel', id: k.id });
      }
      return diffs;
    }

    case 'lighting': {
      if (profile === null) return diffs;
      const wp = findProfile(want.profiles, profile);
      const gp = findProfile(got.profiles, profile);
      if (!wp || !gp) {
        diffs.push({ section, profile, kind: 'lighting', reason: 'missing' });
        return diffs;
      }
      for (const area of [0, 1]) {
        const wa = findArea(wp.lighting, area);
        const ga = findArea(gp.lighting, area);
        if (!wa || !ga) {
          if (wa !== ga) diffs.push({ section, profile, kind: 'lighting', area, reason: 'missing' });
          continue;
        }
        if (!lightBaseEqual(wa.base, ga.base)) {
          diffs.push({ section, profile, kind: 'lightBase', area });
        }
        if (!paletteEqual(wa.palette, ga.palette)) {
          diffs.push({ section, profile, kind: 'palette', area });
        }
        const count = ctx.areas[area]?.leds ?? Math.max(wa.leds.length, ga.leds.length);
        if (wa.leds.length !== count || ga.leds.length !== count) {
          diffs.push({ section, profile, kind: 'leds', area, reason: 'length' });
        } else {
          for (let page = 0; page * LED_RECORDS_PER_PACKET < count; page++) {
            const start = page * LED_RECORDS_PER_PACKET;
            const end = Math.min(count, start + LED_RECORDS_PER_PACKET);
            if (!ledPageEqual(wa.leds.slice(start, end), ga.leds.slice(start, end))) {
              diffs.push({ section, profile, kind: 'leds', area, page });
            }
          }
        }
      }
      return diffs;
    }

    case 'name': {
      if (profile === null) return diffs;
      const wp = findProfile(want.profiles, profile);
      const gp = findProfile(got.profiles, profile);
      if (!wp || !gp) {
        diffs.push({ section, profile, kind: 'name', reason: 'missing' });
        return diffs;
      }
      if (wp.name !== gp.name) diffs.push({ section, profile, kind: 'name' });
      return diffs;
    }
  }
}

// ------------------------------------------------------------------ planPutBack

export function planPutBack(
  section: Section,
  profile: number | null,
  before: LiveBoard,
  now: LiveBoard,
  ctx: BoardContext,
): { plan: BoardPlan; cannot: Difference[] } {
  const plan = emptyBoardPlan();
  const cannot: Difference[] = [];
  const keys = sortedKeys(ctx.keys);

  switch (section) {
    case 'macros': {
      for (let id = 0; id < MACRO_SLOTS; id++) {
        const bm = findMacro(before, id);
        const nm = findMacro(now, id);
        if (!bm || !nm || macroExactEqual(bm, nm)) continue;
        if (isMacroEmpty(bm)) {
          const mode = MACRO_MODES.includes(nm.meta.mode as MacroMode) ? nm.meta.mode : 0;
          const meta: MacroMeta = {
            id,
            valid: true,
            actionCount: 0,
            repeatCount: storedRepeat({ mode, repeatCount: nm.meta.repeatCount }),
            mode,
          };
          const res = tryBuildFrame(() => encodeMacroMeta(meta));
          if (!res.ok) cannot.push({ section, profile: null, kind: 'macro', id, reason: 'guard', detail: res.reason });
          else plan.macros.push({ id, meta, actions: [] });
          continue;
        }
        const actions = bm.actions.map((a) => ({ down: a.down, delay: a.delay, keycode: a.keycode }));
        const meta: MacroMeta = {
          id,
          valid: true,
          actionCount: actions.length,
          repeatCount: bm.meta.repeatCount,
          mode: bm.meta.mode,
        };
        const metaRes = tryBuildFrame(() => encodeMacroMeta(meta));
        if (!metaRes.ok) {
          cannot.push({ section, profile: null, kind: 'macro', id, reason: 'guard', detail: metaRes.reason });
          continue;
        }
        let pagesOk = true;
        let pageWhy: string | undefined;
        try {
          for (const frame of encodeMacroPages(id, actions)) {
            const why = checkPlanFrame(frame);
            if (why !== null) {
              pagesOk = false;
              pageWhy = why;
              break;
            }
          }
        } catch {
          pagesOk = false;
          pageWhy = 'encode failed';
        }
        if (!pagesOk) cannot.push({ section, profile: null, kind: 'macro', id, reason: 'guard', detail: pageWhy });
        else plan.macros.push({ id, meta, actions });
      }
      return { plan, cannot };
    }

    case 'settings': {
      if (before.settings.rgbSleep !== now.settings.rgbSleep) {
        const res = tryBuildFrame(() => restoreFrames.rgbSleep(before.settings.rgbSleep));
        if (res.ok) plan.settings.rgbSleep = before.settings.rgbSleep;
        else cannot.push({ section, profile: null, kind: 'rgbSleep', reason: 'guard', detail: res.reason });
      }
      if (before.settings.shakeOptimization !== now.settings.shakeOptimization) {
        const res = tryBuildFrame(() => restoreFrames.shakeOptimization(before.settings.shakeOptimization));
        if (res.ok) plan.settings.shakeOptimization = before.settings.shakeOptimization;
        else cannot.push({ section, profile: null, kind: 'shakeOptimization', reason: 'guard', detail: res.reason });
      }
      return { plan, cannot };
    }

    case 'keymap': {
      if (profile === null) {
        if (before.settings.systemMode !== now.settings.systemMode) {
          const res = tryBuildFrame(() => restoreFrames.systemMode(before.settings.systemMode));
          if (res.ok) plan.mode = { from: now.settings.systemMode, to: before.settings.systemMode };
          else cannot.push({ section, profile: null, kind: 'systemMode', reason: 'guard', detail: res.reason });
        }
        return { plan, cannot };
      }
      if (!isSlot(profile)) return { plan, cannot };
      const bp = findProfile(before.profiles, profile);
      const np = findProfile(now.profiles, profile);
      if (!bp || !np) return { plan, cannot };
      const profPlan = emptyProfilePlan(profile);

      for (let layer = 0; layer < LAYER_COUNT; layer++) {
        for (const k of keys) {
          const bCode = bp.keymap[layer]?.[k.id];
          const nCode = np.keymap[layer]?.[k.id];
          if (bCode === undefined || nCode === undefined || bCode === nCode) continue;
          if (BLOCKED_KEYCODES.has(bCode)) {
            cannot.push({ section, profile, kind: 'keymap', layer, id: k.id, reason: 'factory' });
            continue;
          }
          const res = tryBuildFrame(() => restoreFrames.keycode(k, bCode, layer));
          if (!res.ok) {
            cannot.push({ section, profile, kind: 'keymap', layer, id: k.id, reason: 'guard', detail: res.reason });
            continue;
          }
          profPlan.keymap.push({ layer, id: k.id, code: bCode, was: nCode });
          if (BLOCKED_KEYCODES.has(nCode)) profPlan.factory.push({ layer, id: k.id, code: bCode, factory: nCode });
        }
      }
      if (profileHasWrites(profPlan)) plan.profiles.push(profPlan);
      return { plan, cannot };
    }

    case 'advanced': {
      if (profile === null || !isSlot(profile)) return { plan, cannot };
      const bp = findProfile(before.profiles, profile);
      const np = findProfile(now.profiles, profile);
      if (!bp || !np) return { plan, cannot };
      const profPlan = emptyProfilePlan(profile);

      const beforeSide = analyzeAdvancedSide(bp.advanced, ctx.keys);
      const nowSide = analyzeAdvancedSide(np.advanced, ctx.keys);
      const groups = buildAdvancedGroups(bp.advanced, np.advanced, beforeSide, nowSide, ctx.keys);

      const clears: number[] = [];
      const sets: WritableAssignment[] = [];
      const touchedAdvIds = new Set<number>();

      for (const group of groups) {
        const diffIds = group.filter((id) => !advancedEqual(bp.advanced[id], np.advanced[id]));
        if (diffIds.length === 0) continue;

        // `before` read-only records cannot be written back; non-pair read-only records on `now` are never overwritten.
        // A half-written SOCD/RS pair left on `now` by an interrupted write CAN be cleared/repaired back to `before`.
        const blockedByReadOnly = group.some(
          (id) => beforeSide.readOnly.has(id) || (nowSide.readOnly.has(id) && !nowSide.halfPairOnly.has(id)),
        );
        if (blockedByReadOnly) {
          for (const id of diffIds) cannot.push({ section, profile, kind: 'advanced', id, reason: 'readonly' });
          continue;
        }
        const blockedByTravel = group.some((id) => !bp.travel[id] || !np.travel[id] || !isKnownMode(bp.travel[id].mode) || !isKnownMode(np.travel[id].mode));
        if (blockedByTravel) {
          for (const id of diffIds) cannot.push({ section, profile, kind: 'advanced', id, reason: 'unknownTravelMode' });
          continue;
        }

        const ops = buildGroupOps(group, np.advanced, beforeSide, ctx.keys);

        // Verify that the encoded ops reproduce `before` verbatim (e.g. unnormalized DKS bits cannot be restored).
        const afterMap = new Map<number, AdvancedRecord>();
        for (const id of group) afterMap.set(id, np.advanced[id]);
        for (const id of ops.clears) afterMap.set(id, { mode: 0, row: ctx.keys[id].row, col: ctx.keys[id].col, type: 'NONE' });
        for (const a of ops.sets) {
          for (const [id, rec] of recordsOf(a, ctx.keys)) afterMap.set(id, rec);
        }
        if (diffIds.some((id) => !advancedEqual(bp.advanced[id], afterMap.get(id)!))) {
          for (const id of diffIds) cannot.push({ section, profile, kind: 'advanced', id, reason: 'guard', detail: 'cannot encode record verbatim' });
          continue;
        }

        // R1b: prove before writing that every key touched by the group can get its `before` travel back after reset.
        const opTouched = [...new Set([...ops.clears, ...ops.sets.flatMap((a) => a.keys)])].sort((a, b) => a - b);
        let travelFailWhy: string | null = null;
        for (const id of opTouched) {
          const bt = bp.travel[id];
          const nt = np.travel[id];
          const wanted = cloneTravel(bt);
          const reset = differingResetRecord(nt, wanted);
          const merged = mergeTravel(reset, wanted);
          const guardWhy = sameSensorFields(reset, merged)
            ? checkPerformanceWrite(merged, [bt, reset], { intervalRt: ctx.intervalRt, boardIdHex: ctx.boardIdHex })
            : 'sensor fields would change';
          const frameRes = guardWhy ? null : tryBuildFrame(() => restoreFrames.performance(ctx.keys[id], merged));
          const failWhy = guardWhy ?? (frameRes && !frameRes.ok ? frameRes.reason : null);
          if (failWhy !== null) {
            travelFailWhy = failWhy;
            break;
          }
        }
        if (travelFailWhy !== null) {
          for (const id of diffIds) cannot.push({ section, profile, kind: 'advanced', id, reason: 'travelGuard', detail: travelFailWhy });
          continue;
        }

        let groupOk = true;
        let guardWhy: string | undefined;
        for (const id of ops.clears) {
          const res = tryBuildFrame(() => encodeClearAdvanced(ctx.keys[id]));
          if (!res.ok) { groupOk = false; guardWhy = res.reason; break; }
        }
        if (groupOk) {
          for (const a of ops.sets) {
            try {
              for (const frame of encodeAdvancedOpFrames({ type: 'set', assignment: a }, ctx.keys)) {
                const why = checkPlanFrame(frame);
                if (why !== null) { groupOk = false; guardWhy = why; break; }
              }
            } catch {
              groupOk = false;
              guardWhy = 'encode failed';
            }
            if (!groupOk) break;
          }
        }
        if (!groupOk) {
          for (const id of diffIds) cannot.push({ section, profile, kind: 'advanced', id, reason: 'guard', detail: guardWhy });
          continue;
        }
        for (const id of ops.clears) {
          clears.push(id);
          touchedAdvIds.add(id);
        }
        for (const a of ops.sets) {
          sets.push(a);
          for (const id of a.keys) touchedAdvIds.add(id);
        }
      }

      profPlan.advanced = sortAdvancedOps(clears, sets);

      // Travel put-back (guards only; also restores travel of any key touched by an advanced op).
      for (const k of keys) {
        const bt = bp.travel[k.id];
        const nt = np.travel[k.id];
        if (!bt || !nt) continue;
        const differs = !travelEqual(bt, nt);
        const touched = touchedAdvIds.has(k.id);
        if (!differs && !touched) continue;

        if (!isKnownMode(bt.mode) || !isKnownMode(nt.mode)) {
          if (differs) cannot.push({ section, profile, kind: 'travel', id: k.id, reason: 'unknownTravelMode' });
          continue;
        }
        const wanted = cloneTravel(bt);
        const merged = mergeTravel(nt, wanted);
        const guardWhy = sameSensorFields(nt, merged)
          ? checkPerformanceWrite(merged, [bt, nt], { intervalRt: ctx.intervalRt, boardIdHex: ctx.boardIdHex })
          : 'sensor fields would change';
        const frameRes = guardWhy ? null : tryBuildFrame(() => restoreFrames.performance(k, merged));
        const failWhy = guardWhy ?? (frameRes && !frameRes.ok ? frameRes.reason : null);
        if (failWhy !== null) {
          if (differs || touched) {
            cannot.push({ section, profile, kind: 'travel', id: k.id, reason: 'guard', detail: failWhy });
          }
          continue;
        }
        profPlan.travel[k.id] = wanted;
        if (differs) profPlan.travelChanged.push(k.id);
      }

      if (profileHasWrites(profPlan)) plan.profiles.push(profPlan);
      return { plan, cannot };
    }

    case 'lighting': {
      if (profile === null || !isSlot(profile)) return { plan, cannot };
      const bp = findProfile(before.profiles, profile);
      const np = findProfile(now.profiles, profile);
      if (!bp || !np) return { plan, cannot };
      const profPlan = emptyProfilePlan(profile);

      for (const area of [0, 1]) {
        const ba = findArea(bp.lighting, area);
        const na = findArea(np.lighting, area);
        if (!ba || !na) continue;

        if (!lightBaseEqual(ba.base, na.base)) {
          const nextBase: LightingBase = { ...ba.base, area, open: ba.base.openMode !== 0 };
          const res = tryBuildFrame(() => encodeLightingBase(nextBase));
          if (res.ok) profPlan.lighting.push({ type: 'base', area, base: nextBase });
          else cannot.push({ section, profile, kind: 'lightBase', area, reason: 'guard', detail: res.reason });
        }

        if (!paletteEqual(ba.palette, na.palette)) {
          const pal = ba.palette.map((e) => ({ r: e.r, g: e.g, b: e.b, hue: e.hue }));
          const res = tryBuildFrame(() => encodePalette(area, pal));
          if (res.ok) profPlan.lighting.push({ type: 'palette', area, palette: pal });
          else cannot.push({ section, profile, kind: 'palette', area, reason: 'guard', detail: res.reason });
        }

        const count = ctx.areas[area]?.leds ?? ba.leds.length;
        if (ba.leds.length !== count || na.leds.length !== count) {
          cannot.push({ section, profile, kind: 'leds', area, reason: 'guard', detail: 'led count mismatch' });
        } else {
          for (let page = 0; page * LED_RECORDS_PER_PACKET < count; page++) {
            const start = page * LED_RECORDS_PER_PACKET;
            const end = Math.min(count, start + LED_RECORDS_PER_PACKET);
            const bSlice = ba.leds.slice(start, end);
            const nSlice = na.leds.slice(start, end);
            if (ledPageEqual(bSlice, nSlice)) continue;
            const leds = bSlice.map((r) => ({ r: r.r, g: r.g, b: r.b, custom: r.custom }));
            const res = tryBuildFrame(() => encodeLedPageFrame(area, page, leds));
            if (res.ok) profPlan.lighting.push({ type: 'leds', area, page, leds });
            else cannot.push({ section, profile, kind: 'leds', area, page, reason: 'guard', detail: res.reason });
          }
        }
      }

      if (profileHasWrites(profPlan)) plan.profiles.push(profPlan);
      return { plan, cannot };
    }

    case 'name': {
      if (profile === null || !isSlot(profile)) return { plan, cannot };
      const bp = findProfile(before.profiles, profile);
      const np = findProfile(now.profiles, profile);
      if (!bp || !np || bp.name === np.name) return { plan, cannot };
      if (storedProfileName(bp.name) !== bp.name) {
        cannot.push({ section, profile, kind: 'name', reason: 'guard', detail: 'name cannot be encoded verbatim' });
        return { plan, cannot };
      }
      const res = tryBuildFrame(() => encodeProfileNameFrame(profile, bp.name));
      if (res.ok) {
        const profPlan = emptyProfilePlan(profile);
        profPlan.name = bp.name;
        plan.profiles.push(profPlan);
      } else {
        cannot.push({ section, profile, kind: 'name', reason: 'guard', detail: res.reason });
      }
      return { plan, cannot };
    }
  }
}

// ------------------------------------------------------------------ framesOf

export function framesOf(
  plan: BoardPlan,
  now: LiveBoard,
  ctx: BoardContext,
): { section: Section; profile: number | null; frame: number[] }[] {
  const out: { section: Section; profile: number | null; frame: number[] }[] = [];

  if (plan.mode !== null) {
    out.push({ section: 'keymap', profile: null, frame: restoreFrames.systemMode(plan.mode.to) });
  }

  for (const op of plan.macros) {
    out.push({ section: 'macros', profile: null, frame: encodeMacroMeta(op.meta) });
    if (op.actions.length > 0) {
      for (const frame of encodeMacroPages(op.id, op.actions)) {
        out.push({ section: 'macros', profile: null, frame });
      }
    }
  }

  for (const p of plan.profiles) {
    const nowProf = findProfile(now.profiles, p.index);

    for (const k of p.keymap) {
      out.push({ section: 'keymap', profile: p.index, frame: restoreFrames.keycode(ctx.keys[k.id], k.code, k.layer) });
    }

    for (const op of p.advanced) {
      for (const frame of encodeAdvancedOpFrames(op, ctx.keys)) {
        out.push({ section: 'advanced', profile: p.index, frame });
      }
    }

    if (nowProf) {
      const travelIds = Object.keys(p.travel).map(Number).sort((a, b) => a - b);
      for (const id of travelIds) {
        const cur = nowProf.travel[id];
        if (!cur) continue;
        out.push({
          section: 'advanced',
          profile: p.index,
          frame: restoreFrames.performance(ctx.keys[id], mergeTravel(cur, p.travel[id])),
        });
      }
    }

    for (const op of p.lighting) {
      if (op.type === 'base') {
        out.push({ section: 'lighting', profile: p.index, frame: encodeLightingBase(op.base) });
      } else if (op.type === 'palette') {
        out.push({ section: 'lighting', profile: p.index, frame: encodePalette(op.area, op.palette) });
      } else {
        out.push({ section: 'lighting', profile: p.index, frame: encodeLedPageFrame(op.area, op.page, op.leds) });
      }
    }

    if (p.name !== null) {
      out.push({ section: 'name', profile: p.index, frame: encodeProfileNameFrame(p.index, p.name) });
    }
  }

  if (plan.settings.rgbSleep !== undefined) {
    out.push({ section: 'settings', profile: null, frame: restoreFrames.rgbSleep(plan.settings.rgbSleep) });
  }
  if (plan.settings.shakeOptimization !== undefined) {
    out.push({ section: 'settings', profile: null, frame: restoreFrames.shakeOptimization(plan.settings.shakeOptimization) });
  }

  return out;
}

// ------------------------------------------------------------------ newFactoryKeys

export function newFactoryKeys(next: BoardPlan, shown: BoardPlan): { profile: number; layer: number; id: number }[] {
  const seen = new Set<string>();
  for (const p of shown.profiles) {
    for (const f of p.factory) seen.add(`${p.index}:${f.layer}:${f.id}:${f.factory}`);
  }
  const added: { profile: number; layer: number; id: number }[] = [];
  for (const p of next.profiles) {
    for (const f of p.factory) {
      if (!seen.has(`${p.index}:${f.layer}:${f.id}:${f.factory}`)) {
        added.push({ profile: p.index, layer: f.layer, id: f.id });
      }
    }
  }
  return added;
}
