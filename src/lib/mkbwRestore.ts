// Pure MKB-W restore planning, backup schema validation, identity comparison, pre-checks and
// post-restore verification (DESIGN MKB v6.44b §14.5, §14.8, §14.12, §14.13, §14.18).
// No Pinia store calls and no transport I/O.

import { SAVE_GROUP } from '../protocol/types';
import type {
  AdvancedRecord, KeyPos, LedRecord, LightingBase, PaletteEntry, Performance, PerfMode, PhysicalKey, ProtocolVersion,
} from '../protocol/types';
import {
  FAMILY, GENERIC_ROWS, LAYER_COUNT, LAYER_NAMES, LED_RECORDS_PER_PACKET, PALETTE_SIZE, REPORT_LENGTH,
  SOCD_PAIR_MODES,
} from '../protocol/constants';
import {
  encodeClearAdvanced, encodeColors, encodeDks, encodeLightingBase, encodeMpt, encodePalette, encodePerformance,
  encodeProfileName, encodeRappySnappyPair, encodeSocdPair, le16, mmToUm, storedProfileName, umToMm,
} from '../protocol/codec';
import { restoreFrames } from '../protocol/client';
import type { GenericVerifyRead } from '../protocol/client';
import { hex4 } from '../protocol/genericName';
import { checkGenericWrite, readAddressOf } from '../protocol/genericWrite';
import type { GenericFacts, RestoreSource, SwitchTargetTriple, WriteKind } from '../protocol/genericWrite';
import { formatMessage, msg } from './readErrorText';
import type { MessageDesc } from './readErrorText';
import { settleVerify } from './settleVerify';
import type { SettleVerifyOptions } from './settleVerify';
import type {
  MkbwBackup, MkbwBackupIdentity, MkbwBackupLightingArea, MkbwHexRecord, MkbwJournalEntry,
} from '../stores/mkbw';
import type { GenericJobTarget } from '../stores/sync';

// ------------------------------------------------------------------ Types

export type ValidateBackupResult =
  | { ok: true; backup: MkbwBackup }
  | { ok: false; field: string };

export interface RestoreIdentity {
  vendorId: number;
  productId: number;
  boardIdHex: string;
  protocol: ProtocolVersion;
  layoutRowsHex: readonly string[];
  profileCount: number;
}

export type IdentityMismatchKey =
  | 'mkbw.restore.mismatchVidPid'
  | 'mkbw.restore.mismatchBoard'
  | 'mkbw.restore.mismatchProtocol'
  | 'mkbw.restore.mismatchLayout'
  | 'mkbw.restore.mismatchProfiles';

export interface IdentityMismatch {
  key: IdentityMismatchKey;
  params: Record<string, string | number>;
}

/**
 * Normalized profile + global snapshot for full backups, journal `before` values, reads and compares.
 * Map keys match `GenericFacts` / `RestoreSource`: `ledPages` `"a,p"`, `keymap` `"l,r,c"`, `perf`/`advanced` `"r,c"`.
 */
export interface RestoreProfileData {
  profile: number | null;
  /** Profile to select in the final phase of a journal restore (`profileSelect` earliest `before`), or `null` for backups / when absent. */
  select: number | null;
  profileNames: ReadonlyMap<number, string>;
  lightBase: ReadonlyMap<number, LightingBase>;
  palette: ReadonlyMap<number, readonly PaletteEntry[]>;
  ledPages: ReadonlyMap<string, readonly LedRecord[]>;
  keymap: ReadonlyMap<string, number>;
  perf: ReadonlyMap<string, Performance>;
  advanced: ReadonlyMap<string, AdvancedRecord>;
  rgbSleep: number | null;
}

export interface RestorePlanOptions {
  /** Layout keys for mapping `(row, col)` → `keyId` (and fallback key names). */
  keys?: readonly Pick<PhysicalKey, 'id' | 'row' | 'col' | 'name'>[];
  /** Injected key-legend lookup by `keyId` (e.g. `(id) => device.legend(device.keys[id])`). */
  legend?: (keyId: number) => string;
  /** Target strings of open `onCommit` journal entries for this restore's profile; never skipped as equal (DESIGN v6.48n N1). */
  forceTargets?: ReadonlySet<string>;
  /** Journal `before` switch triples to restore on `'free'` generic boards (SWL-2). Never passed for baselines or files. */
  switchTriples?: ReadonlyMap<string, SwitchTargetTriple>;
}

interface RestoreJobBase {
  kind: WriteKind;
  label: string;
  labelMsg: MessageDesc;
  targets: GenericJobTarget[];
  atOnce: boolean;
  /** True for a forced target whose plan read already equalled the source (DESIGN v6.48n N1): verify + commit only, no write frame. */
  verifyOnly?: true;
  /** Pre-declared read-back addresses for verify-only jobs (used by Lock 2's commit gate). */
  verifyReads?: readonly GenericVerifyRead[];
  /** Primary write frame (sole frame for single-frame jobs; frame 0 for SOCD/RS pairs; empty for verify-only jobs). */
  payload: number[];
  /** Every write frame sent by this job (1 frame normally; 2 frames for SOCD/RS pairs; empty for verify-only jobs). */
  payloads: number[][];
}

export type RestoreJob =
  | (RestoreJobBase & { kind: 'profileSelect'; atOnce: true; profile: number })
  | (RestoreJobBase & { kind: 'profileName'; atOnce: true; profile: number; name: string })
  | (RestoreJobBase & { kind: 'lightBase'; atOnce: false; area: number; value: LightingBase })
  | (RestoreJobBase & { kind: 'palette'; atOnce: false; area: number; value: PaletteEntry[] })
  | (RestoreJobBase & { kind: 'ledPage'; atOnce: false; area: number; page: number; value: LedRecord[] })
  | (RestoreJobBase & { kind: 'keymap'; atOnce: false; layer: number; pos: KeyPos; keycode: number })
  | (RestoreJobBase & { kind: 'advanced'; atOnce: false; op: 'clear'; pos: KeyPos })
  | (RestoreJobBase & { kind: 'advanced'; atOnce: false; op: 'dks'; pos: KeyPos; record: Extract<AdvancedRecord, { type: 'DKS' }> })
  | (RestoreJobBase & { kind: 'advanced'; atOnce: false; op: 'mpt'; pos: KeyPos; record: Extract<AdvancedRecord, { type: 'MPT' }> })
  | (RestoreJobBase & {
      kind: 'advanced'; atOnce: false; op: 'socd';
      first: KeyPos; second: KeyPos; keycodes: [number, number]; delay: number; mode: 0 | 1 | 2 | 3;
      records: [Extract<AdvancedRecord, { type: 'SOCD' }>, Extract<AdvancedRecord, { type: 'SOCD' }>];
    })
  | (RestoreJobBase & {
      kind: 'advanced'; atOnce: false; op: 'rs';
      first: KeyPos; second: KeyPos; keycodes: [number, number]; delay: number;
      records: [Extract<AdvancedRecord, { type: 'RS' }>, Extract<AdvancedRecord, { type: 'RS' }>];
    })
  | (RestoreJobBase & { kind: 'perf'; atOnce: false; pos: KeyPos; value: Performance })
  | (RestoreJobBase & { kind: 'rgbSleep'; atOnce: true; minutes: number });

export type RestoreLimitKey =
  | 'mkbw.restore.limit.keymap'
  | 'mkbw.restore.limit.perf'
  | 'mkbw.restore.limit.advanced'
  | 'mkbw.restore.limit.lighting'
  | 'mkbw.restore.limit.profileName'
  | 'mkbw.restore.limit.profileSelect'
  | 'mkbw.restore.limit.rgbSleep';

export interface PrecheckRefusal {
  label: string;
  labelMsg: MessageDesc;
  kind: WriteKind;
  detail: string;
}

export interface RestoreCompareResult {
  differs: number;
  axisDiffers: boolean;
  sensorDiffers: boolean;
  switchDiffers: number;
}

// ------------------------------------------------------------------ Local equalizers (semantics match stores/mkbw.ts)

/** Exact §14.7 compare for the 8 tuning fields of `Performance` (mode + 7 distances in µm). */
export function perfTuningEqual(a: Performance, b: Performance): boolean {
  return a.mode === b.mode
    && mmToUm(a.normalPress) === mmToUm(b.normalPress)
    && mmToUm(a.normalRelease) === mmToUm(b.normalRelease)
    && mmToUm(a.rtFirstTouch) === mmToUm(b.rtFirstTouch)
    && mmToUm(a.rtPress) === mmToUm(b.rtPress)
    && mmToUm(a.rtRelease) === mmToUm(b.rtRelease)
    && mmToUm(a.pressDeadStroke) === mmToUm(b.pressDeadStroke)
    && mmToUm(a.releaseDeadStroke) === mmToUm(b.releaseDeadStroke);
}

/** Exact compare for switch triple (`axisV2Id`, `axisRangeMax`, `axisCoefficient`). */
function perfTripleEqual(a: Performance, b: Performance): boolean {
  return a.axisV2Id === b.axisV2Id
    && a.axisRangeMax === b.axisRangeMax
    && a.axisCoefficient === b.axisCoefficient;
}

/** Exact §14.12 compare for `calibrate` and switch triple (sensor block excluding `axis`). */
function perfSensorEqual(a: Performance, b: Performance): boolean {
  return a.calibrate === b.calibrate && perfTripleEqual(a, b);
}

/** Exact §14.7 / §14.11 compare for a `Performance` record (all 13 fields, distances in µm). */
export function perfRecordEqual(a: Performance, b: Performance): boolean {
  return perfTuningEqual(a, b) && a.axis === b.axis && perfSensorEqual(a, b);
}

/** Exact §14.7 compare for an `AdvancedRecord`. */
export function advancedRecordEqual(a: AdvancedRecord, b: AdvancedRecord): boolean {
  if (a.type !== b.type || a.mode !== b.mode || a.row !== b.row || a.col !== b.col) return false;
  switch (a.type) {
    case 'NONE': return true;
    case 'DKS': {
      const bb = b as Extract<AdvancedRecord, { type: 'DKS' }>;
      return a.keycodes.every((k, i) => k === bb.keycodes[i])
        && a.travels.every((v, i) => v === bb.travels[i])
        && a.deadzones.every((d, i) => mmToUm(d) === mmToUm(bb.deadzones[i]));
    }
    case 'MPT': {
      const bb = b as Extract<AdvancedRecord, { type: 'MPT' }>;
      return a.keycodes.every((k, i) => k === bb.keycodes[i])
        && a.depths.every((d, i) => mmToUm(d) === mmToUm(bb.depths[i]));
    }
    case 'MT': {
      const bb = b as Extract<AdvancedRecord, { type: 'MT' }>;
      return a.keycodes.every((k, i) => k === bb.keycodes[i]) && a.time === bb.time;
    }
    case 'TGL': {
      const bb = b as Extract<AdvancedRecord, { type: 'TGL' }>;
      return a.keycode === bb.keycode && a.time === bb.time;
    }
    case 'END': {
      const bb = b as Extract<AdvancedRecord, { type: 'END' }>;
      return a.keycodes.every((k, i) => k === bb.keycodes[i]) && a.delay === bb.delay;
    }
    case 'SOCD': {
      const bb = b as Extract<AdvancedRecord, { type: 'SOCD' }>;
      return a.pairedRow === bb.pairedRow && a.pairedCol === bb.pairedCol
        && a.keycodes.every((k, i) => k === bb.keycodes[i]) && a.delay === bb.delay && a.socdMode === bb.socdMode;
    }
    case 'RS': {
      const bb = b as Extract<AdvancedRecord, { type: 'RS' }>;
      return a.pairedRow === bb.pairedRow && a.pairedCol === bb.pairedCol
        && a.keycodes.every((k, i) => k === bb.keycodes[i]) && a.delay === bb.delay;
    }
    case 'UNKNOWN': {
      const bb = b as Extract<AdvancedRecord, { type: 'UNKNOWN' }>;
      return a.raw.length === bb.raw.length && a.raw.every((v, i) => v === bb.raw[i]);
    }
  }
}

/** Exact §14.7 compare for a `LightingBase` record. */
export function lightBaseEqual(a: LightingBase, b: LightingBase): boolean {
  return a.area === b.area && a.openMode === b.openMode && a.mode === b.mode
    && a.brightness === b.brightness && a.speed === b.speed
    && a.direction === b.direction && a.paletteIndex === b.paletteIndex;
}

/** §14.7 compare for a `PaletteEntry[]` (X1: hue not compared). */
export function paletteEqual(a: readonly PaletteEntry[], b: readonly PaletteEntry[]): boolean {
  return a.length === b.length && a.every((c, i) => c.r === b[i].r && c.g === b[i].g && c.b === b[i].b);
}

/** §14.7 compare for an LED page (X2: flag-00 RGB not compared). */
export function ledPageEqual(a: readonly LedRecord[], b: readonly LedRecord[]): boolean {
  return a.length === b.length && a.every((c, i) => (
    c.custom === b[i].custom && (!c.custom || (c.r === b[i].r && c.g === b[i].g && c.b === b[i].b))
  ));
}

// ------------------------------------------------------------------ Validation primitives & READ-REPLY re-encoders

const BACKUP_SCHEMA_V1 = 'mkb-backup/1' as const;
const BACKUP_SCHEMA_V2 = 'mkb-backup/2' as const;
const MAX_LED_PAGES = 9;
const LAYOUT_ROW_BYTES = 63;
const MAX_UNKNOWN_ADV_RAW = REPORT_LENGTH - 5;

const HEX_BYTES_RE = /^[0-9a-f]{2}(?: [0-9a-f]{2})*$/;
const BOARD_HEX_RE = /^[0-9a-fA-F]{8}$/;
const LAYER_KEY_RE = /^[0-3]$/;
const CELL_KEY_RE = /^([0-5]),([0-9]|1[0-9]|20)$/;
const UINT_KEY_RE = /^(?:0|[1-9]\d*)$/;

const TOP_KEYS = ['schema', 'buildVersion', 'at', 'identity', 'global', 'lighting', 'keymap', 'perf', 'advanced', 'name'] as const;
const IDENTITY_KEYS = ['vendorId', 'productId', 'productName', 'boardIdHex', 'protocol', 'firmware', 'stepUm', 'layoutRowsHex'] as const;
const PROTO_KEYS = ['main', 'sub', 'hardware', 'software'] as const;
const GLOBAL_KEYS_V1 = ['rgbSleep', 'profileCount', 'activeProfile'] as const;
const GLOBAL_KEYS_V2 = ['rgbSleep', 'profileCount', 'activeProfile', 'systemMode'] as const;
const HEX_REC_KEYS = ['value', 'hex'] as const;
const LIGHT_BASE_KEYS = ['area', 'open', 'openMode', 'mode', 'brightness', 'speed', 'direction', 'paletteIndex'] as const;
const PALETTE_KEYS = ['r', 'g', 'b', 'hue'] as const;
const LED_KEYS = ['r', 'g', 'b', 'custom'] as const;
const PERF_DISTS = [
  'normalPress', 'normalRelease', 'rtFirstTouch', 'rtPress', 'rtRelease', 'pressDeadStroke', 'releaseDeadStroke',
] as const;
const PERF_KEYS = ['mode', ...PERF_DISTS, 'axis', 'calibrate', 'axisV2Id', 'axisRangeMax', 'axisCoefficient'] as const;
const ADV_KEYS: Readonly<Record<AdvancedRecord['type'], readonly string[]>> = {
  NONE: ['mode', 'row', 'col', 'type'],
  DKS: ['mode', 'row', 'col', 'type', 'keycodes', 'travels', 'deadzones'],
  MPT: ['mode', 'row', 'col', 'type', 'keycodes', 'depths'],
  MT: ['mode', 'row', 'col', 'type', 'keycodes', 'time'],
  TGL: ['mode', 'row', 'col', 'type', 'keycode', 'time'],
  END: ['mode', 'row', 'col', 'type', 'keycodes', 'delay'],
  SOCD: ['mode', 'row', 'col', 'type', 'pairedRow', 'pairedCol', 'keycodes', 'delay', 'socdMode'],
  RS: ['mode', 'row', 'col', 'type', 'pairedRow', 'pairedCol', 'keycodes', 'delay'],
  UNKNOWN: ['mode', 'row', 'col', 'type', 'raw'],
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const isByte = (v: unknown): v is number => isInt(v, 0, 0xff);
const isU16 = (v: unknown): v is number => isInt(v, 0, 0xffff);
const isMmU16 = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 65.535 && umToMm(mmToUm(v)) === v;

const bytesToHex = (bytes: readonly number[]): string =>
  bytes.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');

function parseStrictHex(v: unknown, expectedBytes: number): number[] | null {
  if (typeof v !== 'string') return null;
  if (v.length !== expectedBytes * 3 - 1 || !HEX_BYTES_RE.test(v)) return null;
  return v.split(' ').map((p) => parseInt(p, 16));
}

function checkExactKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  prefix: string,
  optional: readonly string[] = [],
): string | null {
  const join = (k: string) => (prefix ? `${prefix}.${k}` : k);
  for (const k of required) if (!Object.prototype.hasOwnProperty.call(obj, k)) return join(k);
  for (const k of Object.keys(obj)) if (!required.includes(k) && !optional.includes(k)) return join(k);
  return null;
}

function parseCellKey(cell: string): KeyPos | null {
  const m = CELL_KEY_RE.exec(cell);
  return m ? { row: Number(m[1]), col: Number(m[2]) } : null;
}

function parseUintKey(raw: string): number | null {
  if (!UINT_KEY_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function checkPreds(obj: Record<string, unknown>, fields: readonly string[], pred: (v: unknown) => boolean, path: string): string | null {
  for (const f of fields) if (!pred(obj[f])) return `${path}.${f}`;
  return null;
}

function checkNumArray(raw: unknown, len: number, pred: (v: unknown) => v is number, path: string): number[] | string {
  if (!Array.isArray(raw) || raw.length !== len) return path;
  for (let i = 0; i < len; i++) if (!pred(raw[i])) return `${path}[${i}]`;
  return [...(raw as number[])];
}

function withReadOp(frame: number[]): number[] {
  frame[1] = 0x01;
  return frame;
}

function reencodeAdvancedReply(rec: AdvancedRecord): number[] {
  const hdr = [FAMILY.ADVANCED, 0x01, rec.row, rec.col, rec.mode];
  switch (rec.type) {
    case 'NONE': return hdr;
    case 'DKS': return withReadOp(encodeDks({ pos: { row: rec.row, col: rec.col }, keycodes: [...rec.keycodes], travels: [...rec.travels], dbs: [...rec.deadzones] }));
    case 'MPT': return [...hdr, ...rec.keycodes.flatMap((k) => le16(k)), ...rec.depths.flatMap((d) => le16(mmToUm(d)))];
    case 'MT': return [...hdr, ...le16(rec.keycodes[0]), ...le16(rec.keycodes[1]), ...le16(rec.time)];
    case 'TGL': return [...hdr, ...le16(rec.keycode), ...le16(rec.time)];
    case 'END': return [...hdr, ...le16(rec.keycodes[0]), ...le16(rec.keycodes[1]), ...le16(rec.delay)];
    case 'SOCD': return [...hdr, rec.pairedRow, rec.pairedCol, ...le16(rec.keycodes[0]), ...le16(rec.keycodes[1]), ...le16(rec.delay), rec.socdMode];
    case 'RS': return [...hdr, rec.pairedRow, rec.pairedCol, ...le16(rec.keycodes[0]), ...le16(rec.keycodes[1]), ...le16(rec.delay)];
    case 'UNKNOWN': return [...hdr, ...rec.raw];
  }
}

// ------------------------------------------------------------------ 1. Schema validation (§14.12 "Schema first")

const fail = (field: string): ValidateBackupResult => ({ ok: false, field });

function validateHexRecord<T>(
  raw: unknown,
  path: string,
  parseValue: (v: unknown, vPath: string) => T | string,
  reencode: (v: T) => readonly number[],
): MkbwHexRecord<T> | string {
  if (!isPlainObject(raw)) return path;
  const kErr = checkExactKeys(raw, HEX_REC_KEYS, path);
  if (kErr) return kErr;
  const value = parseValue(raw.value, `${path}.value`);
  if (typeof value === 'string') return value;
  if (raw.hex !== bytesToHex(reencode(value))) return `${path}.hex`;
  return { value, hex: raw.hex as string };
}

function validateLightingBase(raw: unknown, expectedArea: number, path: string): LightingBase | string {
  if (!isPlainObject(raw)) return path;
  const err = checkExactKeys(raw, LIGHT_BASE_KEYS, path)
    ?? (!isByte(raw.area) || raw.area !== expectedArea ? `${path}.area` : null)
    ?? (typeof raw.open !== 'boolean' ? `${path}.open` : null)
    ?? (!isByte(raw.openMode) ? `${path}.openMode` : null)
    ?? (raw.open !== (raw.openMode !== 0) ? `${path}.open` : null)
    ?? checkPreds(raw, ['mode', 'brightness', 'speed', 'direction', 'paletteIndex'], isByte, path);
  if (err) return err;
  return { ...(raw as unknown as LightingBase) };
}

function validatePalette(raw: unknown, path: string): PaletteEntry[] | string {
  if (!Array.isArray(raw) || raw.length !== PALETTE_SIZE) return path;
  const out: PaletteEntry[] = [];
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const ep = `${path}[${i}]`;
    const e = raw[i];
    if (!isPlainObject(e)) return ep;
    const err = checkExactKeys(e, PALETTE_KEYS, ep) ?? checkPreds(e, PALETTE_KEYS, isByte, ep);
    if (err) return err;
    out.push({ r: e.r as number, g: e.g as number, b: e.b as number, hue: e.hue as number });
  }
  return out;
}

function validateLedPageValue(raw: unknown, isLast: boolean, path: string): LedRecord[] | string {
  if (!Array.isArray(raw)) return path;
  if (isLast ? (raw.length < 1 || raw.length > LED_RECORDS_PER_PACKET) : raw.length !== LED_RECORDS_PER_PACKET) return path;
  const out: LedRecord[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ep = `${path}[${i}]`;
    const e = raw[i];
    if (!isPlainObject(e)) return ep;
    const err = checkExactKeys(e, LED_KEYS, ep)
      ?? checkPreds(e, ['r', 'g', 'b'], isByte, ep)
      ?? (typeof e.custom !== 'boolean' ? `${ep}.custom` : null);
    if (err) return err;
    out.push({ r: e.r as number, g: e.g as number, b: e.b as number, custom: e.custom as boolean });
  }
  return out;
}

function validatePerformance(raw: unknown, path: string): Performance | string {
  if (!isPlainObject(raw)) return path;
  const err = checkExactKeys(raw, PERF_KEYS, path)
    ?? (!isInt(raw.mode, 0, 2) ? `${path}.mode` : null)
    ?? checkPreds(raw, PERF_DISTS, isMmU16, path)
    ?? checkPreds(raw, ['axis', 'calibrate'], isByte, path)
    ?? checkPreds(raw, ['axisV2Id', 'axisRangeMax', 'axisCoefficient'], isU16, path);
  if (err) return err;
  return { ...(raw as unknown as Performance), mode: raw.mode as PerfMode };
}

function validateAdvanced(raw: unknown, pos: KeyPos, path: string): AdvancedRecord | string {
  if (!isPlainObject(raw)) return path;
  if (typeof raw.type !== 'string' || !Object.prototype.hasOwnProperty.call(ADV_KEYS, raw.type)) return `${path}.type`;
  const type = raw.type as AdvancedRecord['type'];
  const kErr = checkExactKeys(raw, ADV_KEYS[type], path);
  if (kErr) return kErr;
  if (!isInt(raw.row, 0, 5) || raw.row !== pos.row) return `${path}.row`;
  if (!isInt(raw.col, 0, 20) || raw.col !== pos.col) return `${path}.col`;

  switch (type) {
    case 'NONE':
      return raw.mode === 0 ? { mode: 0, row: pos.row, col: pos.col, type: 'NONE' } : `${path}.mode`;
    case 'DKS': {
      if (raw.mode !== 1) return `${path}.mode`;
      const kc = checkNumArray(raw.keycodes, 4, isU16, `${path}.keycodes`);
      if (typeof kc === 'string') return kc;
      const trv = checkNumArray(raw.travels, 4, isByte, `${path}.travels`);
      if (typeof trv === 'string') return trv;
      const db = checkNumArray(raw.deadzones, 2, isMmU16, `${path}.deadzones`);
      if (typeof db === 'string') return db;
      return { mode: 1, row: pos.row, col: pos.col, type: 'DKS', keycodes: kc as [number, number, number, number], travels: trv as [number, number, number, number], deadzones: db as [number, number] };
    }
    case 'MPT': {
      if (raw.mode !== 2) return `${path}.mode`;
      const kc = checkNumArray(raw.keycodes, 3, isU16, `${path}.keycodes`);
      if (typeof kc === 'string') return kc;
      const dp = checkNumArray(raw.depths, 3, isMmU16, `${path}.depths`);
      if (typeof dp === 'string') return dp;
      return { mode: 2, row: pos.row, col: pos.col, type: 'MPT', keycodes: kc as [number, number, number], depths: dp as [number, number, number] };
    }
    case 'MT': {
      if (raw.mode !== 3) return `${path}.mode`;
      const kc = checkNumArray(raw.keycodes, 2, isU16, `${path}.keycodes`);
      if (typeof kc === 'string') return kc;
      return isU16(raw.time) ? { mode: 3, row: pos.row, col: pos.col, type: 'MT', keycodes: kc as [number, number], time: raw.time } : `${path}.time`;
    }
    case 'TGL':
      if (raw.mode !== 4) return `${path}.mode`;
      if (!isU16(raw.keycode)) return `${path}.keycode`;
      return isU16(raw.time) ? { mode: 4, row: pos.row, col: pos.col, type: 'TGL', keycode: raw.keycode, time: raw.time } : `${path}.time`;
    case 'END': {
      if (raw.mode !== 5) return `${path}.mode`;
      const kc = checkNumArray(raw.keycodes, 2, isU16, `${path}.keycodes`);
      if (typeof kc === 'string') return kc;
      return isU16(raw.delay) ? { mode: 5, row: pos.row, col: pos.col, type: 'END', keycodes: kc as [number, number], delay: raw.delay } : `${path}.delay`;
    }
    case 'SOCD': {
      if (raw.mode !== 6) return `${path}.mode`;
      const pErr = checkPreds(raw, ['pairedRow', 'pairedCol'], isByte, path);
      if (pErr) return pErr;
      const kc = checkNumArray(raw.keycodes, 2, isU16, `${path}.keycodes`);
      if (typeof kc === 'string') return kc;
      if (!isU16(raw.delay)) return `${path}.delay`;
      if (!isByte(raw.socdMode)) return `${path}.socdMode`;
      return { mode: 6, row: pos.row, col: pos.col, type: 'SOCD', pairedRow: raw.pairedRow as number, pairedCol: raw.pairedCol as number, keycodes: kc as [number, number], delay: raw.delay, socdMode: raw.socdMode };
    }
    case 'RS': {
      if (raw.mode !== 7) return `${path}.mode`;
      const pErr = checkPreds(raw, ['pairedRow', 'pairedCol'], isByte, path);
      if (pErr) return pErr;
      const kc = checkNumArray(raw.keycodes, 2, isU16, `${path}.keycodes`);
      if (typeof kc === 'string') return kc;
      return isU16(raw.delay) ? { mode: 7, row: pos.row, col: pos.col, type: 'RS', pairedRow: raw.pairedRow as number, pairedCol: raw.pairedCol as number, keycodes: kc as [number, number], delay: raw.delay } : `${path}.delay`;
    }
    case 'UNKNOWN': {
      if (!isInt(raw.mode, 8, 0xff)) return `${path}.mode`;
      if (!Array.isArray(raw.raw) || raw.raw.length > MAX_UNKNOWN_ADV_RAW) return `${path}.raw`;
      for (let i = 0; i < raw.raw.length; i++) if (!isByte(raw.raw[i])) return `${path}.raw[${i}]`;
      return { mode: raw.mode, row: pos.row, col: pos.col, type: 'UNKNOWN', raw: [...(raw.raw as number[])] };
    }
  }
}

/**
 * Validates parsed JSON against `mkb-backup/1` or `mkb-backup/2` (DESIGN §14.12 "Schema first", v6.50 D50-1):
 * `/1` forbids `global.systemMode`, `/2` requires `global.systemMode` (0–255); checks every field's type and range,
 * every hex length, and that each record's re-encoded READ-REPLY bytes equal its stored `hex` string.
 */
export function validateBackupFile(json: unknown): ValidateBackupResult {
  if (!isPlainObject(json)) return fail('root');
  if (json.schema !== BACKUP_SCHEMA_V1 && json.schema !== BACKUP_SCHEMA_V2) return fail('schema');
  const schema = json.schema;
  const topErr = checkExactKeys(json, TOP_KEYS, '');
  if (topErr) return fail(topErr);
  if (typeof json.buildVersion !== 'string' || !json.buildVersion) return fail('buildVersion');
  if (typeof json.at !== 'string' || !json.at) return fail('at');

  // identity
  if (!isPlainObject(json.identity)) return fail('identity');
  const id = json.identity;
  const idErr = checkExactKeys(id, IDENTITY_KEYS, 'identity')
    ?? checkPreds(id, ['vendorId', 'productId'], isU16, 'identity')
    ?? (typeof id.productName !== 'string' ? 'identity.productName' : null)
    ?? (typeof id.boardIdHex !== 'string' || !BOARD_HEX_RE.test(id.boardIdHex) ? 'identity.boardIdHex' : null)
    ?? (!isPlainObject(id.protocol) ? 'identity.protocol' : null);
  if (idErr) return fail(idErr);
  const proto = id.protocol as Record<string, unknown>;
  const protoErr = checkExactKeys(proto, PROTO_KEYS, 'identity.protocol') ?? checkPreds(proto, PROTO_KEYS, isByte, 'identity.protocol');
  if (protoErr) return fail(protoErr);
  if (typeof id.firmware !== 'string' || !id.firmware) return fail('identity.firmware');
  if (id.stepUm !== null && !isInt(id.stepUm, 1, 0xff)) return fail('identity.stepUm');
  if (!Array.isArray(id.layoutRowsHex) || id.layoutRowsHex.length !== GENERIC_ROWS.length) return fail('identity.layoutRowsHex');
  const layoutRowsHex: string[] = [];
  for (let r = 0; r < GENERIC_ROWS.length; r++) {
    const rawRow = id.layoutRowsHex[r];
    const parsed = parseStrictHex(rawRow, LAYOUT_ROW_BYTES);
    if (!parsed || parsed[0] !== FAMILY.LAYOUT || parsed[1] !== 0x05 || parsed[2] !== r) return fail(`identity.layoutRowsHex[${r}]`);
    layoutRowsHex.push(rawRow as string);
  }
  const identity: MkbwBackupIdentity = {
    vendorId: id.vendorId as number,
    productId: id.productId as number,
    productName: id.productName as string,
    boardIdHex: (id.boardIdHex as string).toLowerCase(),
    protocol: { main: proto.main as number, sub: proto.sub as number, hardware: proto.hardware as number, software: proto.software as number },
    firmware: id.firmware,
    stepUm: id.stepUm,
    layoutRowsHex,
  };

  // global
  if (!isPlainObject(json.global)) return fail('global');
  const g = json.global;
  const gKeys = schema === BACKUP_SCHEMA_V2 ? GLOBAL_KEYS_V2 : GLOBAL_KEYS_V1;
  const gErr = checkExactKeys(g, gKeys, 'global')
    ?? (g.rgbSleep !== null && !isU16(g.rgbSleep) ? 'global.rgbSleep' : null)
    ?? checkPreds(g, ['profileCount', 'activeProfile'], isByte, 'global')
    ?? (schema === BACKUP_SCHEMA_V2 && !isByte(g.systemMode) ? 'global.systemMode' : null);
  if (gErr) return fail(gErr);
  const pCount = g.profileCount as number;
  const aProf = g.activeProfile as number;
  if (pCount > 0 ? aProf >= pCount : aProf !== 0) return fail('global.activeProfile');

  // lighting
  if (!isPlainObject(json.lighting)) return fail('lighting');
  const lErr = checkExactKeys(json.lighting, ['areas'], 'lighting');
  if (lErr) return fail(lErr);
  if (!Array.isArray(json.lighting.areas)) return fail('lighting.areas');
  const areasOut: MkbwBackupLightingArea[] = [];
  const seenAreas = new Set<number>();
  for (let i = 0; i < json.lighting.areas.length; i++) {
    const ap = `lighting.areas[${i}]`;
    const rawArea = json.lighting.areas[i];
    if (!isPlainObject(rawArea)) return fail(ap);
    const aErr = checkExactKeys(rawArea, ['area', 'base', 'palette'], ap, ['ledPages']);
    if (aErr) return fail(aErr);
    if (!isByte(rawArea.area) || seenAreas.has(rawArea.area)) return fail(`${ap}.area`);
    seenAreas.add(rawArea.area);

    const base = validateHexRecord(rawArea.base, `${ap}.base`, (v, p) => validateLightingBase(v, rawArea.area as number, p), (v) => withReadOp(encodeLightingBase(v)));
    if (typeof base === 'string') return fail(base);
    const palette = validateHexRecord(rawArea.palette, `${ap}.palette`, validatePalette, (v) => withReadOp(encodePalette(rawArea.area as number, v)));
    if (typeof palette === 'string') return fail(palette);

    const areaEntry: MkbwBackupLightingArea = { area: rawArea.area, base, palette };
    if (rawArea.ledPages !== undefined) {
      if (!Array.isArray(rawArea.ledPages) || rawArea.ledPages.length < 1 || rawArea.ledPages.length > MAX_LED_PAGES) return fail(`${ap}.ledPages`);
      const pagesOut: MkbwHexRecord<LedRecord[]>[] = [];
      for (let p = 0; p < rawArea.ledPages.length; p++) {
        const pageRec = validateHexRecord(
          rawArea.ledPages[p],
          `${ap}.ledPages[${p}]`,
          (v, vp) => validateLedPageValue(v, p === (rawArea.ledPages as unknown[]).length - 1, vp),
          (v) => [FAMILY.LIGHTING, 0x03, rawArea.area as number, p, ...encodeColors(v)],
        );
        if (typeof pageRec === 'string') return fail(pageRec);
        pagesOut.push(pageRec);
      }
      areaEntry.ledPages = pagesOut;
    }
    areasOut.push(areaEntry);
  }

  // keymap
  if (!isPlainObject(json.keymap)) return fail('keymap');
  const keymapOut: Record<string, Record<string, MkbwHexRecord<number>>> = {};
  for (const [layerKey, rawLayer] of Object.entries(json.keymap)) {
    const lp = `keymap[${layerKey}]`;
    if (!LAYER_KEY_RE.test(layerKey) || !isPlainObject(rawLayer)) return fail(lp);
    const layerOut: Record<string, MkbwHexRecord<number>> = {};
    for (const [cell, rawRec] of Object.entries(rawLayer)) {
      const cp = `${lp}[${cell}]`;
      if (!parseCellKey(cell)) return fail(cp);
      const rec = validateHexRecord(rawRec, cp, (v, vp) => (isU16(v) ? v : vp), (v) => le16(v));
      if (typeof rec === 'string') return fail(rec);
      layerOut[cell] = rec;
    }
    keymapOut[layerKey] = layerOut;
  }

  // perf
  if (!isPlainObject(json.perf)) return fail('perf');
  const perfOut: Record<string, MkbwHexRecord<Performance>> = {};
  for (const [cell, rawRec] of Object.entries(json.perf)) {
    const cp = `perf[${cell}]`;
    const pos = parseCellKey(cell);
    if (!pos) return fail(cp);
    const rec = validateHexRecord(rawRec, cp, validatePerformance, (v) => withReadOp(encodePerformance(pos, v)));
    if (typeof rec === 'string') return fail(rec);
    perfOut[cell] = rec;
  }

  // advanced
  if (!isPlainObject(json.advanced)) return fail('advanced');
  const advOut: Record<string, MkbwHexRecord<AdvancedRecord>> = {};
  for (const [cell, rawRec] of Object.entries(json.advanced)) {
    const cp = `advanced[${cell}]`;
    const pos = parseCellKey(cell);
    if (!pos) return fail(cp);
    const rec = validateHexRecord(rawRec, cp, (v, vp) => validateAdvanced(v, pos, vp), reencodeAdvancedReply);
    if (typeof rec === 'string') return fail(rec);
    advOut[cell] = rec;
  }

  if (json.name !== null && typeof json.name !== 'string') return fail('name');

  return {
    ok: true,
    backup: {
      schema,
      buildVersion: json.buildVersion,
      at: json.at,
      identity,
      global: schema === BACKUP_SCHEMA_V2
        ? { rgbSleep: g.rgbSleep as number | null, profileCount: pCount, activeProfile: aProf, systemMode: g.systemMode as number }
        : { rgbSleep: g.rgbSleep as number | null, profileCount: pCount, activeProfile: aProf },
      lighting: { areas: areasOut },
      keymap: keymapOut,
      perf: perfOut,
      advanced: advOut,
      name: json.name,
    },
  };
}

// ------------------------------------------------------------------ 2. Identity comparison (§14.12, §14.18)

export function identityFromBackup(backup: MkbwBackup): RestoreIdentity {
  return {
    vendorId: backup.identity.vendorId,
    productId: backup.identity.productId,
    boardIdHex: backup.identity.boardIdHex,
    protocol: { ...backup.identity.protocol },
    layoutRowsHex: [...backup.identity.layoutRowsHex],
    profileCount: backup.global.profileCount,
  };
}

const fmtProtocol = (p: ProtocolVersion): string => `${p.main}.${p.sub}.${p.hardware}.${p.software}`;

/**
 * First differing identity reason in §14.18 order: VID:PID, board, protocol (4 parts), the six `03 05`
 * layout rows, profile count. Never compares serial.
 */
export function identityMismatch(source: RestoreIdentity, keyboard: RestoreIdentity): IdentityMismatch | null {
  if (source.vendorId !== keyboard.vendorId || source.productId !== keyboard.productId) {
    return {
      key: 'mkbw.restore.mismatchVidPid',
      params: {
        source: `${hex4(source.vendorId)}:${hex4(source.productId)}`,
        keyboard: `${hex4(keyboard.vendorId)}:${hex4(keyboard.productId)}`,
      },
    };
  }
  if (source.boardIdHex.toLowerCase() !== keyboard.boardIdHex.toLowerCase()) {
    return {
      key: 'mkbw.restore.mismatchBoard',
      params: { source: source.boardIdHex.toUpperCase(), keyboard: keyboard.boardIdHex.toUpperCase() },
    };
  }
  if (
    source.protocol.main !== keyboard.protocol.main
    || source.protocol.sub !== keyboard.protocol.sub
    || source.protocol.hardware !== keyboard.protocol.hardware
    || source.protocol.software !== keyboard.protocol.software
  ) {
    return {
      key: 'mkbw.restore.mismatchProtocol',
      params: { source: fmtProtocol(source.protocol), keyboard: fmtProtocol(keyboard.protocol) },
    };
  }
  const layoutSame = source.layoutRowsHex.length === GENERIC_ROWS.length
    && keyboard.layoutRowsHex.length === GENERIC_ROWS.length
    && source.layoutRowsHex.every((row, i) => row.toLowerCase() === keyboard.layoutRowsHex[i].toLowerCase());
  if (!layoutSame) return { key: 'mkbw.restore.mismatchLayout', params: {} };
  if (source.profileCount !== keyboard.profileCount) {
    return {
      key: 'mkbw.restore.mismatchProfiles',
      params: { source: source.profileCount, keyboard: keyboard.profileCount },
    };
  }
  return null;
}

// ------------------------------------------------------------------ Source normalizers (backup & journal entries)

export function normalizeBackupSource(backup: MkbwBackup): RestoreProfileData {
  const profileNames = new Map<number, string>();
  if (backup.name !== null) profileNames.set(backup.global.activeProfile, backup.name);

  const lightBase = new Map<number, LightingBase>();
  const palette = new Map<number, readonly PaletteEntry[]>();
  const ledPages = new Map<string, readonly LedRecord[]>();
  for (const a of backup.lighting.areas) {
    lightBase.set(a.area, { ...a.base.value });
    palette.set(a.area, a.palette.value.map((e) => ({ ...e })));
    if (a.ledPages) {
      for (let p = 0; p < a.ledPages.length; p++) ledPages.set(`${a.area},${p}`, a.ledPages[p].value.map((r) => ({ ...r })));
    }
  }

  const keymap = new Map<string, number>();
  for (let layer = 0; layer < LAYER_COUNT; layer++) {
    for (const [cell, rec] of Object.entries(backup.keymap[String(layer)] ?? {})) keymap.set(`${layer},${cell}`, rec.value);
  }
  const perf = new Map<string, Performance>();
  for (const [cell, rec] of Object.entries(backup.perf)) perf.set(cell, { ...rec.value });
  const advanced = new Map<string, AdvancedRecord>();
  for (const [cell, rec] of Object.entries(backup.advanced)) advanced.set(cell, structuredClone(rec.value));

  return { profile: backup.global.activeProfile, select: null, profileNames, lightBase, palette, ledPages, keymap, perf, advanced, rgbSleep: backup.global.rgbSleep };
}

export interface JournalSourceContext {
  profileCount: number;
  ledPageCount(area: number): number | null;
}

type ParsedJournalTarget =
  | { kind: 'profileSelect'; value: number }
  | { kind: 'profileName'; key: number; value: string }
  | { kind: 'rgbSleep'; value: number }
  | { kind: 'lightBase'; key: number; value: LightingBase }
  | { kind: 'palette'; key: number; value: PaletteEntry[] }
  | { kind: 'ledPage'; key: string; value: LedRecord[] }
  | { kind: 'keymap'; key: string; value: number }
  | { kind: 'perf'; key: string; value: Performance }
  | { kind: 'adv'; key: string; value: AdvancedRecord };

function parseUsableJournalTarget(
  target: string,
  before: unknown,
  ctx: JournalSourceContext,
): ParsedJournalTarget | null {
  if (target === 'profileSelect') {
    if (!Number.isInteger(ctx.profileCount) || !isInt(before, 0, ctx.profileCount - 1)) return null;
    return { kind: 'profileSelect', value: before };
  }
  if (target.startsWith('profileName:')) {
    const k = parseUintKey(target.slice(12));
    if (k === null || !Number.isInteger(ctx.profileCount) || k >= ctx.profileCount || typeof before !== 'string') return null;
    return { kind: 'profileName', key: k, value: before };
  }
  if (target === 'rgbSleep') {
    return isU16(before) ? { kind: 'rgbSleep', value: before } : null;
  }
  if (target.startsWith('lightBase:')) {
    const area = parseUintKey(target.slice(10));
    if (area === null || !isByte(area)) return null;
    const v = validateLightingBase(before, area, 'before');
    return typeof v === 'string' ? null : { kind: 'lightBase', key: area, value: v };
  }
  if (target.startsWith('palette:')) {
    const area = parseUintKey(target.slice(8));
    if (area === null || !isByte(area)) return null;
    const v = validatePalette(before, 'before');
    return typeof v === 'string' ? null : { kind: 'palette', key: area, value: v };
  }
  if (target.startsWith('ledPage:')) {
    const parts = target.slice(8).split(',');
    if (parts.length !== 2) return null;
    const area = parseUintKey(parts[0]);
    const page = parseUintKey(parts[1]);
    if (area === null || !isByte(area) || page === null) return null;
    const pageCount = ctx.ledPageCount(area);
    let isLast: boolean;
    if (pageCount === null) {
      // v6.45e (MW7-43): when count is unknown before Plan A's 02 08 00 read, validate shape (1..15) only;
      // pruneSourceLedPages applies the exact length/index rule right after Plan A's read.
      if (page >= MAX_LED_PAGES) return null;
      isLast = true;
    } else {
      if (!isInt(pageCount, 1, MAX_LED_PAGES) || page >= pageCount) return null;
      isLast = page === pageCount - 1;
    }
    const v = validateLedPageValue(before, isLast, 'before');
    return typeof v === 'string' ? null : { kind: 'ledPage', key: `${area},${page}`, value: v };
  }
  if (target.startsWith('keymap:')) {
    const rest = target.slice(7);
    const colon = rest.indexOf(':');
    if (colon <= 0) return null;
    const layerStr = rest.slice(0, colon);
    const cell = rest.slice(colon + 1);
    if (!LAYER_KEY_RE.test(layerStr) || !parseCellKey(cell) || !isU16(before)) return null;
    return { kind: 'keymap', key: `${layerStr},${cell}`, value: before };
  }
  if (target.startsWith('perf:')) {
    const cell = target.slice(5);
    if (!parseCellKey(cell)) return null;
    const v = validatePerformance(before, 'before');
    return typeof v === 'string' ? null : { kind: 'perf', key: cell, value: v };
  }
  if (target.startsWith('adv:')) {
    const cell = target.slice(4);
    const pos = parseCellKey(cell);
    if (!pos) return null;
    const v = validateAdvanced(before, pos, 'before');
    return typeof v === 'string' ? null : { kind: 'adv', key: cell, value: v };
  }
  return null;
}

/**
 * Shared predicate (DESIGN v6.45d/v6.45e §14.12, C4D-R1/R2, MW7-43): true only when `target` is a valid
 * journal target and `before` passes the exact record validator that `validateBackupFile` applies to that kind
 * (when `ledPageCount(area)` is `null`, checks LED page record shape with `isLast = true` until Plan A reads `02 08 00`).
 */
export function journalBeforeUsable(target: string, before: unknown, ctx: JournalSourceContext): boolean {
  return parseUsableJournalTarget(target, before, ctx) !== null;
}

/**
 * Re-checks every `ledPage` entry in `source` using exact per-area page counts from Plan A's `02 08 00` read
 * (DESIGN v6.45e §14.12, MW7-43). Drops any page whose area count is still unknown (`null`), out of range,
 * or whose record length fails `validateLedPageValue(recs, page === count - 1)`.
 */
export function pruneSourceLedPages(
  source: RestoreProfileData,
  ledPageCount: (area: number) => number | null,
): RestoreProfileData {
  if (source.ledPages.size === 0) return source;
  const kept = new Map<string, readonly LedRecord[]>();
  for (const [key, recs] of source.ledPages) {
    const parts = key.split(',');
    if (parts.length !== 2) continue;
    const area = parseUintKey(parts[0]);
    const page = parseUintKey(parts[1]);
    if (area === null || !isByte(area) || page === null) continue;
    const count = ledPageCount(area);
    if (count === null || !isInt(count, 1, MAX_LED_PAGES) || page >= count) continue;
    const v = validateLedPageValue(recs, page === count - 1, 'before');
    if (typeof v === 'string') continue;
    kept.set(key, v);
  }
  return { ...source, ledPages: kept };
}

/**
 * DESIGN v6.50 §14.11.1 / §14.12.1: true iff `entry` carries a `mode`, the keyboard's mode is known
 * (not `null` / `undefined`), and they differ. Entries without `mode` (older 0.8.2 records or silent boards)
 * always belong to the current mode. One rule in one place for replug check, restore, Keep and card counts.
 */
export function isOtherModeEntry(
  entry: Pick<MkbwJournalEntry, 'mode'>,
  keyboardMode: number | null | undefined,
): boolean {
  return entry.mode !== undefined && keyboardMode !== null && keyboardMode !== undefined && entry.mode !== keyboardMode;
}

/** Partitions journal entries into those applicable to `keyboardMode` (`matching`) and other-mode entries (`otherMode`). */
export function partitionJournalByMode<T extends Pick<MkbwJournalEntry, 'mode'>>(
  entries: readonly T[],
  keyboardMode: number | null | undefined,
): { matching: T[]; otherMode: T[] } {
  const matching: T[] = [];
  const otherMode: T[] = [];
  for (const e of entries) {
    if (isOtherModeEntry(e, keyboardMode)) otherMode.push(e);
    else matching.push(e);
  }
  return { matching, otherMode };
}

/** Counts distinct `(profile, target)` pairs per `mode` across other-mode journal entries, sorted by mode. */
export function otherModeTargetCounts(
  entries: readonly MkbwJournalEntry[],
): Array<{ mode: number; count: number }> {
  const byMode = new Map<number, Set<string>>();
  for (const e of entries) {
    if (e.mode === undefined) continue;
    let set = byMode.get(e.mode);
    if (!set) byMode.set(e.mode, (set = new Set()));
    for (const tg of e.targets) set.add(`${e.profile ?? 'global'}:${tg.target}`);
  }
  return [...byMode.entries()]
    .sort(([a], [b]) => a - b)
    .map(([mode, set]) => ({ mode, count: set.size }))
    .filter((x) => x.count > 0);
}

/**
 * Normalizes a chronological list of `MkbwJournalEntry` records into one `RestoreProfileData`.
 * The earliest entry that names a target decides it: if its `before` fails `journalBeforeUsable`, the target
 * stays out of the source and later entries for that target are ignored (DESIGN v6.45d C4D-R1/R2).
 * `profile` is taken only from entries with a non-null `entry.profile` (throwing if two different profiles appear);
 * `select` holds the earliest usable `profileSelect` `before` (or `null`) without affecting `profile`.
 */
export function normalizeJournalSource(
  entries: readonly MkbwJournalEntry[],
  ctx: JournalSourceContext,
): RestoreProfileData {
  let profile: number | null = null;
  let select: number | null = null;
  const profileNames = new Map<number, string>();
  const lightBase = new Map<number, LightingBase>();
  const palette = new Map<number, readonly PaletteEntry[]>();
  const ledPages = new Map<string, readonly LedRecord[]>();
  const keymap = new Map<string, number>();
  const perf = new Map<string, Performance>();
  const advanced = new Map<string, AdvancedRecord>();
  let rgbSleep: number | null = null;
  const decided = new Set<string>();

  for (const entry of entries) {
    if (entry.profile !== null) {
      if (profile !== null && profile !== entry.profile) {
        throw new Error('normalizeJournalSource: entries of two profiles');
      }
      profile = entry.profile;
    }
    for (const { target, before } of entry.targets) {
      if (decided.has(target)) continue;
      decided.add(target);
      const parsed = parseUsableJournalTarget(target, before, ctx);
      if (parsed === null) continue;
      switch (parsed.kind) {
        case 'profileSelect': select = parsed.value; break;
        case 'profileName': profileNames.set(parsed.key, parsed.value); break;
        case 'rgbSleep': rgbSleep = parsed.value; break;
        case 'lightBase': lightBase.set(parsed.key, parsed.value); break;
        case 'palette': palette.set(parsed.key, parsed.value); break;
        case 'ledPage': ledPages.set(parsed.key, parsed.value); break;
        case 'keymap': keymap.set(parsed.key, parsed.value); break;
        case 'perf': perf.set(parsed.key, parsed.value); break;
        case 'adv': advanced.set(parsed.key, parsed.value); break;
      }
    }
  }

  return {
    profile,
    select,
    profileNames, lightBase, palette, ledPages, keymap, perf, advanced, rgbSleep,
  };
}

// ------------------------------------------------------------------ Shared plan helpers

function makeLegendLookup(opts?: RestorePlanOptions): (pos: KeyPos) => string {
  const byPos = new Map<string, Pick<PhysicalKey, 'id' | 'row' | 'col' | 'name'>>();
  if (opts?.keys) for (const k of opts.keys) byPos.set(`${k.row},${k.col}`, k);
  return (pos: KeyPos): string => {
    const cell = `${pos.row},${pos.col}`;
    const k = byPos.get(cell);
    return k !== undefined ? (opts?.legend ? opts.legend(k.id) : k.name) : cell;
  };
}

const compareTupleKeys = (a: string, b: string): number => {
  const pa = a.split(',').map(Number);
  const pb = b.split(',').map(Number);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return pa.length - pb.length;
};

/** Checks whether a `SOCD` or `RS` record forms a complete reciprocal pair writable via `encodeSocdPair` / `encodeRappySnappyPair`. */
function resolveWritablePair(
  rec: Extract<AdvancedRecord, { type: 'SOCD' | 'RS' }>,
  all: ReadonlyMap<string, AdvancedRecord>,
): { partnerCell: string; partner: Extract<AdvancedRecord, { type: 'SOCD' | 'RS' }>; socdMode?: 0 | 1 | 2 | 3 } | null {
  const cell = `${rec.row},${rec.col}`;
  const partnerCell = `${rec.pairedRow},${rec.pairedCol}`;
  if (partnerCell === cell) return null;
  const partner = all.get(partnerCell);
  if (!partner || partner.type !== rec.type || partner.pairedRow !== rec.row || partner.pairedCol !== rec.col) return null;
  if (partner.keycodes[0] !== rec.keycodes[1] || partner.keycodes[1] !== rec.keycodes[0] || partner.delay !== rec.delay) return null;
  if (rec.type === 'SOCD') {
    const pSocd = partner as Extract<AdvancedRecord, { type: 'SOCD' }>;
    const idx = SOCD_PAIR_MODES.findIndex(([ma, mb]) => ma === rec.socdMode && mb === pSocd.socdMode);
    return idx < 0 ? null : { partnerCell, partner: pSocd, socdMode: idx as 0 | 1 | 2 | 3 };
  }
  return { partnerCell, partner: partner as Extract<AdvancedRecord, { type: 'RS' }> };
}

function encodeProfileNamePayload(profile: number, name: string): number[] {
  const rawUtf8 = Array.from(new TextEncoder().encode(name));
  // Valid names (≤ 32 bytes) use `encodeProfileName` verbatim; oversized picked-file names keep raw bytes
  // (capped to fit one 64-byte frame) so Lock 2 (`precheckFile`) refuses them with `limit.profileName`.
  const nameBytes = rawUtf8.length <= 32 ? encodeProfileName(name) : rawUtf8.slice(0, REPORT_LENGTH - 4);
  return [FAMILY.GLOBAL, 0x03, 0x04, profile, ...nameBytes];
}

function encodeMptPayload(rec: Extract<AdvancedRecord, { type: 'MPT' }>): number[] {
  const [d1, d2, d3] = rec.depths;
  if (d1 > 0 && d1 < d2 && d2 < d3) {
    return encodeMpt({ pos: { row: rec.row, col: rec.col }, keycodes: [...rec.keycodes], depths: [...rec.depths] });
  }
  return [FAMILY.ADVANCED, 0x02, rec.row, rec.col, 2, ...rec.keycodes.flatMap((k) => le16(k)), ...rec.depths.flatMap((d) => le16(mmToUm(d)))];
}

// ------------------------------------------------------------------ 3. Plan builders (§14.12)

/** Phase 1: profile select job, or `null` if no target profile or already on `sourceProfile`. */
export function buildPhase1(sourceProfile: number | null, activeProfile: number): RestoreJob | null {
  if (sourceProfile === null || sourceProfile === activeProfile) return null;
  const payload = [FAMILY.GLOBAL, 0x03, 0x02, sourceProfile];
  const labelMsg = msg('mkbw.restore.jobSelect', { n: sourceProfile + 1 });
  return {
    kind: 'profileSelect', atOnce: true, profile: sourceProfile,
    labelMsg,
    get label() { return formatMessage(labelMsg); },
    targets: [{ target: 'profileSelect', before: activeProfile }],
    payload, payloads: [payload],
  };
}

/**
 * Phase 2 (Plan A), emitting only differing records in §14.12 order:
 * name → lighting base / palette (preserving read X1 hue) / LED pages → keymap → advanced (clears, then records).
 */
export function buildPlanA(
  source: RestoreProfileData,
  read: RestoreProfileData,
  opts?: RestorePlanOptions,
): RestoreJob[] {
  const keyLegend = makeLegendLookup(opts);
  const force = opts?.forceTargets;
  const isForced = (target: string): boolean => force?.has(target) ?? false;
  const jobs: RestoreJob[] = [];

  for (const p of [...source.profileNames.keys()].sort((a, b) => a - b)) {
    const name = source.profileNames.get(p)!;
    const readName = read.profileNames.get(p);
    if (readName !== undefined && storedProfileName(name) === readName) continue;
    const payload = encodeProfileNamePayload(p, name);
    const labelMsg = msg('mkbw.restore.jobName', { n: p + 1 });
    jobs.push({
      kind: 'profileName', atOnce: true, profile: p, name,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: [{ target: `profileName:${p}`, before: readName ?? '' }],
      payload, payloads: [payload],
    });
  }

  for (const area of [...source.lightBase.keys()].sort((a, b) => a - b)) {
    const srcBase = source.lightBase.get(area)!;
    const readBase = read.lightBase.get(area);
    const equal = Boolean(readBase && lightBaseEqual(srcBase, readBase));
    if (equal && !isForced(`lightBase:${area}`)) continue;
    const value: LightingBase = { ...srcBase };
    const payload = equal ? [] : encodeLightingBase(value);
    const labelMsg = msg('mkbw.restore.jobLightBase', { area: area + 1 });
    jobs.push({
      kind: 'lightBase', atOnce: false, area, value,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: [{ target: `lightBase:${area}`, before: readBase }],
      ...(equal ? {
        verifyOnly: true as const,
        verifyReads: [{ address: readAddressOf([FAMILY.LIGHTING, 0x01, area, 0x00])!, group: SAVE_GROUP.LIGHTING }],
      } : {}),
      payload, payloads: equal ? [] : [payload],
    });
  }

  for (const area of [...source.palette.keys()].sort((a, b) => a - b)) {
    const srcPal = source.palette.get(area)!;
    const readPal = read.palette.get(area);
    const equal = Boolean(readPal && paletteEqual(srcPal, readPal));
    if (equal && !isForced(`palette:${area}`)) continue;
    // X1: keep the board's latest hue byte so Lock 2 allows the palette write.
    const value: PaletteEntry[] = srcPal.map((e, i) => ({ r: e.r, g: e.g, b: e.b, hue: readPal?.[i]?.hue ?? e.hue }));
    const payload = equal ? [] : encodePalette(area, value);
    const labelMsg = msg('mkbw.restore.jobPalette', { area: area + 1 });
    jobs.push({
      kind: 'palette', atOnce: false, area, value,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: [{ target: `palette:${area}`, before: readPal }],
      ...(equal ? {
        verifyOnly: true as const,
        verifyReads: [{ address: readAddressOf([FAMILY.LIGHTING, 0x01, area, 0x01])!, group: SAVE_GROUP.LIGHTING }],
      } : {}),
      payload, payloads: equal ? [] : [payload],
    });
  }

  for (const key of [...source.ledPages.keys()].sort(compareTupleKeys)) {
    const srcPage = source.ledPages.get(key)!;
    const readPage = read.ledPages.get(key);
    const [area, page] = key.split(',').map(Number);
    const equal = Boolean(readPage && ledPageEqual(srcPage, readPage));
    if (equal && !isForced(`ledPage:${area},${page}`)) continue;
    const value = srcPage.map((r) => ({ ...r }));
    const payload = equal ? [] : [FAMILY.LIGHTING, 0x04, area, page, ...encodeColors(value)];
    const labelMsg = msg('mkbw.restore.jobLedPage', { area: area + 1, page: page + 1 });
    jobs.push({
      kind: 'ledPage', atOnce: false, area, page, value,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: [{ target: `ledPage:${area},${page}`, before: readPage }],
      ...(equal ? {
        verifyOnly: true as const,
        verifyReads: [{ address: readAddressOf([FAMILY.LIGHTING, 0x03, area, page])!, group: SAVE_GROUP.LIGHTING }],
      } : {}),
      payload, payloads: equal ? [] : [payload],
    });
  }

  for (const key of [...source.keymap.keys()].sort(compareTupleKeys)) {
    const keycode = source.keymap.get(key)!;
    const readCode = read.keymap.get(key);
    const [layer, row, col] = key.split(',').map(Number);
    const equal = readCode !== undefined && keycode === readCode;
    if (equal && !isForced(`keymap:${layer}:${row},${col}`)) continue;
    const pos: KeyPos = { row, col };
    const payload = equal ? [] : restoreFrames.keycode(pos, keycode, layer);
    const labelMsg = msg('mkbw.restore.jobKeymap', { layer: LAYER_NAMES[layer] ?? String(layer), key: keyLegend(pos) });
    jobs.push({
      kind: 'keymap', atOnce: false, layer, pos, keycode,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: [{ target: `keymap:${layer}:${row},${col}`, before: readCode }],
      ...(equal ? {
        verifyOnly: true as const,
        verifyReads: [{ address: readAddressOf([FAMILY.LAYOUT, 0x03, layer, row, col])!, group: SAVE_GROUP.LAYOUT }],
      } : {}),
      payload, payloads: equal ? [] : [payload],
    });
  }

  const advCells = [...source.advanced.keys()].sort(compareTupleKeys);
  const advTargetsFor = (cells: readonly string[], verifyOnly = false): GenericJobTarget[] => [
    ...cells.map((c) => ({ target: `adv:${c}`, before: read.advanced.get(c) })),
    ...(verifyOnly ? [] : cells.flatMap((c) => (read.perf.has(c) ? [{ target: `perf:${c}`, before: read.perf.get(c) }] : []))),
  ];
  const advVerifyReadsFor = (positions: readonly KeyPos[]): GenericVerifyRead[] =>
    positions.map((pos) => ({
      address: readAddressOf([FAMILY.ADVANCED, 0x01, pos.row, pos.col])!,
      group: SAVE_GROUP.ADVANCED,
    }));

  // Advanced clears first
  for (const cell of advCells) {
    const src = source.advanced.get(cell)!;
    if (src.type !== 'NONE') continue;
    const cur = read.advanced.get(cell);
    const equal = Boolean(cur && advancedRecordEqual(src, cur));
    if (equal && !isForced(`adv:${cell}`)) continue;
    const pos: KeyPos = { row: src.row, col: src.col };
    const payload = equal ? [] : encodeClearAdvanced(pos);
    const labelMsg = msg('mkbw.restore.jobAdvancedClear', { keys: keyLegend(pos) });
    jobs.push({
      kind: 'advanced', atOnce: false, op: 'clear', pos,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: advTargetsFor([cell], equal),
      ...(equal ? { verifyOnly: true as const, verifyReads: advVerifyReadsFor([pos]) } : {}),
      payload, payloads: equal ? [] : [payload],
    });
  }

  // Advanced non-clear writable records (DKS, MPT, reciprocal SOCD / RS pairs)
  const visitedPairs = new Set<string>();
  for (const cell of advCells) {
    if (visitedPairs.has(cell)) continue;
    const src = source.advanced.get(cell)!;
    if (src.type === 'NONE') continue;
    const cur = read.advanced.get(cell);

    if (src.type === 'DKS') {
      const equal = Boolean(cur && advancedRecordEqual(src, cur));
      if (equal && !isForced(`adv:${cell}`)) continue;
      const pos: KeyPos = { row: src.row, col: src.col };
      const payload = equal ? [] : encodeDks({ pos, keycodes: [...src.keycodes], travels: [...src.travels], dbs: [...src.deadzones] });
      const labelMsg = msg('mkbw.restore.jobAdvanced', { keys: keyLegend(pos) });
      jobs.push({
        kind: 'advanced', atOnce: false, op: 'dks', pos, record: structuredClone(src),
        labelMsg,
        get label() { return formatMessage(labelMsg); },
        targets: advTargetsFor([cell], equal),
        ...(equal ? { verifyOnly: true as const, verifyReads: advVerifyReadsFor([pos]) } : {}),
        payload, payloads: equal ? [] : [payload],
      });
    } else if (src.type === 'MPT') {
      const equal = Boolean(cur && advancedRecordEqual(src, cur));
      if (equal && !isForced(`adv:${cell}`)) continue;
      const pos: KeyPos = { row: src.row, col: src.col };
      const payload = equal ? [] : encodeMptPayload(src);
      const labelMsg = msg('mkbw.restore.jobAdvanced', { keys: keyLegend(pos) });
      jobs.push({
        kind: 'advanced', atOnce: false, op: 'mpt', pos, record: structuredClone(src),
        labelMsg,
        get label() { return formatMessage(labelMsg); },
        targets: advTargetsFor([cell], equal),
        ...(equal ? { verifyOnly: true as const, verifyReads: advVerifyReadsFor([pos]) } : {}),
        payload, payloads: equal ? [] : [payload],
      });
    } else if (src.type === 'SOCD' || src.type === 'RS') {
      const resolved = resolveWritablePair(src, source.advanced);
      if (!resolved) continue; // Refused by `findNeverWritten` before any write.
      visitedPairs.add(cell);
      visitedPairs.add(resolved.partnerCell);
      const curPartner = read.advanced.get(resolved.partnerCell);
      const equal = Boolean(
        cur && advancedRecordEqual(src, cur)
        && curPartner && advancedRecordEqual(resolved.partner, curPartner),
      );
      const forced = isForced(`adv:${cell}`) || isForced(`adv:${resolved.partnerCell}`);
      if (equal && !forced) continue;

      const first: KeyPos = { row: src.row, col: src.col };
      const second: KeyPos = { row: src.pairedRow, col: src.pairedCol };
      const keycodes: [number, number] = [src.keycodes[0], src.keycodes[1]];
      const labelMsg = msg('mkbw.restore.jobAdvanced', { keys: `${keyLegend(first)} + ${keyLegend(second)}` });
      const targets = advTargetsFor([cell, resolved.partnerCell], equal);
      const verifyProps = equal ? { verifyOnly: true as const, verifyReads: advVerifyReadsFor([first, second]) } : {};

      if (src.type === 'SOCD') {
        const mode = resolved.socdMode!;
        const [f1, f2] = equal ? [[], []] : encodeSocdPair({ first, second, keycodes, delay: src.delay, mode });
        jobs.push({
          kind: 'advanced', atOnce: false, op: 'socd', first, second, keycodes, delay: src.delay, mode,
          records: [structuredClone(src), structuredClone(resolved.partner as Extract<AdvancedRecord, { type: 'SOCD' }>)],
          labelMsg, get label() { return formatMessage(labelMsg); }, targets, ...verifyProps, payload: f1, payloads: equal ? [] : [f1, f2],
        });
      } else {
        const [f1, f2] = equal ? [[], []] : encodeRappySnappyPair({ first, second, keycodes, delay: src.delay });
        jobs.push({
          kind: 'advanced', atOnce: false, op: 'rs', first, second, keycodes, delay: src.delay,
          records: [structuredClone(src), structuredClone(resolved.partner as Extract<AdvancedRecord, { type: 'RS' }>)],
          labelMsg, get label() { return formatMessage(labelMsg); }, targets, ...verifyProps, payload: f1, payloads: equal ? [] : [f1, f2],
        });
      }
    }
  }

  return jobs;
}

/**
 * Phase 4 (Plan B): one `04 02` per key whose mode or any of the 7 distances differ from `reread`,
 * or whose cell is in `opts.switchTriples` with a differing R/c (SWL-2),
 * or a read-only verify job when equal and in `forceTargets` (DESIGN v6.48n N1).
 * Takes `source`'s mode and distances, `reread`'s `axis`, `calibrate`, and `axisV2Id`, and
 * `opts.switchTriples`'s R/c for listed journal switch cells (else `reread`'s R/c) so W1 holds.
 * Never falls back to `source`'s sensor block: a cell missing from `reread` emits no job and is counted by `compareAfterRestore`.
 */
export function buildPlanB(
  source: RestoreProfileData,
  reread: RestoreProfileData,
  opts?: RestorePlanOptions,
): RestoreJob[] {
  const keyLegend = makeLegendLookup(opts);
  const force = opts?.forceTargets;
  const switchTriples = opts?.switchTriples;
  const jobs: RestoreJob[] = [];

  for (const cell of [...source.perf.keys()].sort(compareTupleKeys)) {
    const src = source.perf.get(cell)!;
    const cur = reread.perf.get(cell);
    if (!cur) continue;
    const sw = switchTriples?.get(cell);
    const restoreSwitch = sw !== undefined && sw.axisV2Id === cur.axisV2Id;
    const targetRangeMax = restoreSwitch ? sw.rangeUm : cur.axisRangeMax;
    const targetCoefficient = restoreSwitch ? sw.coefficient : cur.axisCoefficient;
    const rcDiffers = targetRangeMax !== cur.axisRangeMax || targetCoefficient !== cur.axisCoefficient;
    const equal = perfTuningEqual(src, cur) && !rcDiffers;
    if (equal && !force?.has(`perf:${cell}`)) continue;
    const [row, col] = cell.split(',').map(Number);
    const pos: KeyPos = { row, col };
    const value: Performance = {
      mode: src.mode,
      normalPress: src.normalPress, normalRelease: src.normalRelease,
      rtFirstTouch: src.rtFirstTouch, rtPress: src.rtPress, rtRelease: src.rtRelease,
      pressDeadStroke: src.pressDeadStroke, releaseDeadStroke: src.releaseDeadStroke,
      axis: cur.axis, calibrate: cur.calibrate,
      axisV2Id: cur.axisV2Id, axisRangeMax: targetRangeMax, axisCoefficient: targetCoefficient,
    };
    const payload = equal ? [] : restoreFrames.performance(pos, value);
    const labelMsg = msg('mkbw.restore.jobPerf', { key: keyLegend(pos) });
    jobs.push({
      kind: 'perf', atOnce: false, pos, value,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: [{ target: `perf:${cell}`, before: cur }],
      ...(equal ? {
        verifyOnly: true as const,
        verifyReads: [{ address: readAddressOf([FAMILY.PERFORMANCE, 0x01, row, col])!, group: SAVE_GROUP.PERFORMANCE }],
      } : {}),
      payload, payloads: equal ? [] : [payload],
    });
  }

  return jobs;
}

/** Phase 5: RGB sleep job if `source.rgbSleep` is set and differs from `read.rgbSleep`. */
export function buildRgbSleep(source: RestoreProfileData, read: RestoreProfileData): RestoreJob | null {
  if (source.rgbSleep === null) return null;
  if (read.rgbSleep !== null && source.rgbSleep === read.rgbSleep) return null;
  const payload = restoreFrames.rgbSleep(source.rgbSleep);
  const labelMsg = msg('mkbw.restore.phaseRgbSleep');
  return {
    kind: 'rgbSleep', atOnce: true, minutes: source.rgbSleep,
    labelMsg,
    get label() { return formatMessage(labelMsg); },
    targets: [{ target: 'rgbSleep', before: read.rgbSleep }],
    payload, payloads: [payload],
  };
}

/** Builds the `RestoreSource` maps for `grantGenericRestore(..., 'restoreLocal', source)`. */
export function buildRestoreSource(
  source: RestoreProfileData,
  switchBefore?: ReadonlyMap<string, SwitchTargetTriple>,
): RestoreSource {
  return {
    lightBase: new Map(source.lightBase),
    palette: new Map(source.palette),
    ledPages: new Map(source.ledPages),
    keymap: new Map(source.keymap),
    perf: new Map(source.perf),
    ...(switchBefore && switchBefore.size > 0
      ? {
          switchBefore: new Map(
            Array.from(switchBefore.entries(), ([k, v]) => [
              k,
              { axisV2Id: v.axisV2Id, rangeUm: v.rangeUm, coefficient: v.coefficient },
            ]),
          ),
        }
      : {}),
    advanced: new Map(source.advanced),
    profileNames: new Map(source.profileNames),
    rgbSleep: source.rgbSleep,
  };
}

/** Builds the ordered list of exact write frames `grantGenericRestore` allows for a phase. */
export function buildPhaseFrames(jobs: readonly (RestoreJob | null | undefined)[]): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (const job of jobs) {
    if (!job || job.verifyOnly) continue;
    for (const payload of job.payloads) frames.push(Uint8Array.from(payload));
  }
  return frames;
}

/** Builds the pre-declared verify-only read addresses `grantGenericRestore` accepts for a phase (DESIGN v6.48n N1). */
export function buildPhaseVerifyReads(jobs: readonly (RestoreJob | null | undefined)[]): GenericVerifyRead[] {
  const reads: GenericVerifyRead[] = [];
  for (const job of jobs) {
    if (!job?.verifyOnly || !job.verifyReads) continue;
    for (const r of job.verifyReads) reads.push(r);
  }
  return reads;
}

// ------------------------------------------------------------------ 4. Pre-checks (v6.44b §14.12, V44-1)

/** Descriptor version of `findNeverWritten` (DESIGN v6.49b F-V649b-2). */
export function findNeverWrittenDesc(
  source: RestoreProfileData,
  read: RestoreProfileData,
  opts?: RestorePlanOptions,
): MessageDesc | null {
  const keyLegend = makeLegendLookup(opts);

  for (const cell of [...source.advanced.keys()].sort(compareTupleKeys)) {
    const src = source.advanced.get(cell)!;
    const cur = read.advanced.get(cell);
    if (cur && advancedRecordEqual(src, cur)) continue;

    if (cur?.type === 'UNKNOWN') {
      const key = src.type === 'NONE' ? 'mkbw.restore.jobAdvancedClear' : 'mkbw.restore.jobAdvanced';
      return msg(key, { keys: keyLegend({ row: src.row, col: src.col }) });
    }
    if (src.type === 'MT' || src.type === 'TGL' || src.type === 'END' || src.type === 'UNKNOWN') {
      return msg('mkbw.restore.jobAdvanced', { keys: keyLegend({ row: src.row, col: src.col }) });
    }
    if (src.type === 'SOCD' || src.type === 'RS') {
      if (resolveWritablePair(src, source.advanced) !== null) continue;
      const first: KeyPos = { row: src.row, col: src.col };
      const partnerCell = `${src.pairedRow},${src.pairedCol}`;
      const partner = partnerCell !== cell ? source.advanced.get(partnerCell) : undefined;
      const pointsBack = partner !== undefined
        && (partner.type === 'SOCD' || partner.type === 'RS')
        && partner.pairedRow === src.row && partner.pairedCol === src.col;
      const keysText = pointsBack
        ? `${keyLegend(first)} + ${keyLegend({ row: src.pairedRow, col: src.pairedCol })}`
        : keyLegend(first);
      return msg('mkbw.restore.jobAdvanced', { keys: keysText });
    }
  }
  return null;
}

/**
 * Finds the first record of a type the app never writes (§14.13: advanced types 3–5, unknown types,
 * or a SOCD/RS pair the app cannot write, or an undecodable `UNKNOWN` record on the board) that
 * DIFFERS between `source` and `read`, run after phase 1, on plan A's read (v6.44b, V44-1).
 * Returns its job label (for `mkbw.restore.cannotWrite`), or `null`.
 */
export function findNeverWritten(
  source: RestoreProfileData,
  read: RestoreProfileData,
  opts?: RestorePlanOptions,
): string | null {
  const m = findNeverWrittenDesc(source, read, opts);
  return m ? formatMessage(m) : null;
}

/** Maps a `WriteKind` refused by `precheckFile` to its `mkbw.restore.limit.*` i18n key (v6.44 §14.12, §14.18). */
export function restoreLimitKey(kind: WriteKind): RestoreLimitKey {
  switch (kind) {
    case 'lightBase':
    case 'palette':
    case 'ledPage':
      return 'mkbw.restore.limit.lighting';
    case 'keymap': return 'mkbw.restore.limit.keymap';
    case 'perf': return 'mkbw.restore.limit.perf';
    case 'advanced': return 'mkbw.restore.limit.advanced';
    case 'profileName': return 'mkbw.restore.limit.profileName';
    case 'profileSelect': return 'mkbw.restore.limit.profileSelect';
    case 'rgbSleep': return 'mkbw.restore.limit.rgbSleep';
  }
}

/**
 * Runs Lock 2 (`checkGenericWrite` in `'restoreFile'` mode, with no backup exception) over every frame of
 * the planned phases after phase 1, on plan A's read (v6.44b, V44-1; WR4). Returns the first refusal or `null`.
 */
export function precheckFile(
  plans: readonly (readonly RestoreJob[] | RestoreJob | null | undefined)[],
  facts: GenericFacts,
  features: ReadonlySet<WriteKind>,
  addressFailures?: ReadonlySet<string>,
): PrecheckRefusal | null {
  for (const phase of plans) {
    if (!phase) continue;
    const jobs = Array.isArray(phase) ? phase : [phase];
    for (const job of jobs) {
      for (const payload of job.payloads) {
        const detail = checkGenericWrite(payload, facts, features, 'restoreFile', undefined, addressFailures);
        if (detail !== null) {
          const labelMsg = job.labelMsg;
          return { labelMsg, get label() { return formatMessage(labelMsg); }, kind: job.kind, detail };
        }
      }
    }
  }
  return null;
}

// ------------------------------------------------------------------ 5. Post-restore compare (§14.12)

/**
 * DESIGN v6.48h S2: before `compareAfterRestore` counts differences, re-read any LED page (`"area,page"`)
 * present in `after` that differs from `source`, using the 20/40/80 ms settle waits on that page only.
 * Only LED pages get settle re-reads (S1b); all other kinds compare on the first after-read.
 * Returns `after` unchanged when no LED page differs; otherwise returns a shallow copy with updated `ledPages`.
 */
export async function settleAfterRestoreLedPages(
  source: RestoreProfileData,
  after: RestoreProfileData,
  readPage: (area: number, page: number) => Promise<LedRecord[]>,
  opts?: SettleVerifyOptions,
): Promise<RestoreProfileData> {
  const differing: Array<{ key: string; area: number; page: number; srcPage: readonly LedRecord[] }> = [];
  for (const [key, srcPage] of source.ledPages) {
    const afterPage = after.ledPages.get(key);
    if (!afterPage || ledPageEqual(srcPage, afterPage)) continue;
    const [areaStr, pageStr] = key.split(',');
    const area = Number(areaStr);
    const page = Number(pageStr);
    if (Number.isInteger(area) && Number.isInteger(page)) {
      differing.push({ key, area, page, srcPage });
    }
  }
  if (differing.length === 0) return after;

  const updatedLedPages = new Map<string, readonly LedRecord[]>(after.ledPages);
  for (const { key, area, page, srcPage } of differing) {
    // The initial after-read already ran and differed; settleVerify performs only the 20/40/80 ms re-reads.
    let initialSkipped = false;
    await settleVerify(async () => {
      if (!initialSkipped) {
        initialSkipped = true;
        return false;
      }
      const latest = await readPage(area, page);
      updatedLedPages.set(key, latest);
      return ledPageEqual(srcPage, latest);
    }, opts);
  }
  return { ...after, ledPages: updatedLedPages };
}

/**
 * Compares the post-restore full read (`after`) against `source` and the pre-restore read (`before`).
 * - Every record in `source` must equal `after`, except:
 *   - `axis`: counted only in `axisDiffers`, never in `differs`;
 *   - for cells in `switchTriples` (journal switch restore, SWL-2): the switch triple must equal `source` (`before` in
 *     the journal) and `switchTriples`'s target (otherwise counts in `differs`), while `calibrate` keeps the pre-restore rule;
 *   - for every other cell: `calibrate` + switch triple are compared against `before` (if changed from `before`, counts
 *     in `differs`; if equal to `before` but different from `source`, counts differing R/c in `switchDiffers` and
 *     differing `calibrate`/`axisV2Id` in `sensorDiffers`, and does not count in `differs`).
 */
export function compareAfterRestore(
  source: RestoreProfileData,
  before: RestoreProfileData,
  after: RestoreProfileData,
  switchTriples?: ReadonlyMap<string, SwitchTargetTriple>,
): RestoreCompareResult {
  let differs = 0;
  let axisDiffers = false;
  let sensorDiffers = false;
  let switchDiffers = 0;

  if (source.profile !== null && after.profile !== source.profile) differs++;

  for (const [p, srcName] of source.profileNames) {
    const afterName = after.profileNames.get(p);
    if (afterName === undefined || afterName !== storedProfileName(srcName)) differs++;
  }
  for (const [area, srcBase] of source.lightBase) {
    const afterBase = after.lightBase.get(area);
    if (!afterBase || !lightBaseEqual(srcBase, afterBase)) differs++;
  }
  for (const [area, srcPal] of source.palette) {
    const afterPal = after.palette.get(area);
    if (!afterPal || !paletteEqual(srcPal, afterPal)) differs++;
  }
  for (const [key, srcPage] of source.ledPages) {
    const afterPage = after.ledPages.get(key);
    if (!afterPage || !ledPageEqual(srcPage, afterPage)) differs++;
  }
  for (const [key, srcCode] of source.keymap) {
    if (after.keymap.get(key) !== srcCode) differs++;
  }
  for (const [cell, srcAdv] of source.advanced) {
    const afterAdv = after.advanced.get(cell);
    if (!afterAdv || !advancedRecordEqual(srcAdv, afterAdv)) differs++;
  }
  for (const [cell, srcPerf] of source.perf) {
    const afterPerf = after.perf.get(cell);
    if (!afterPerf) { differs++; continue; }
    if (afterPerf.axis !== srcPerf.axis) axisDiffers = true;

    const beforePerf = before.perf.get(cell);
    const sw = switchTriples?.get(cell);
    if (sw !== undefined) {
      const calChangedFromBefore = !beforePerf || afterPerf.calibrate !== beforePerf.calibrate;
      if (!calChangedFromBefore && afterPerf.calibrate !== srcPerf.calibrate) sensorDiffers = true;
      const tripleMatched = perfTripleEqual(afterPerf, srcPerf)
        && afterPerf.axisV2Id === sw.axisV2Id
        && afterPerf.axisRangeMax === sw.rangeUm
        && afterPerf.axisCoefficient === sw.coefficient;
      if (!perfTuningEqual(srcPerf, afterPerf) || !tripleMatched || calChangedFromBefore) differs++;
      continue;
    }

    const sensorChangedFromBefore = !beforePerf || !perfSensorEqual(afterPerf, beforePerf);
    if (!sensorChangedFromBefore) {
      if (afterPerf.axisRangeMax !== srcPerf.axisRangeMax || afterPerf.axisCoefficient !== srcPerf.axisCoefficient) {
        switchDiffers++;
      }
      if (afterPerf.calibrate !== srcPerf.calibrate || afterPerf.axisV2Id !== srcPerf.axisV2Id) {
        sensorDiffers = true;
      }
    }
    if (!perfTuningEqual(srcPerf, afterPerf) || sensorChangedFromBefore) differs++;
  }
  if (source.rgbSleep !== null && after.rgbSleep !== source.rgbSleep) differs++;

  return { differs, axisDiffers, sensorDiffers, switchDiffers };
}
