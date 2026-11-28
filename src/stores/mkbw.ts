// MKB-W store: generic keyboard write eligibility (E1–E7 + per-feature checks), per-keyboard storage
// records, page-lifetime memory map (F13), backups/baselines (§14.5), stops/timeouts with WR15/C1,
// persistent/noserial journal (§14.11, WR5), write-log data (§14.16), and sync runner hooks.
// DESIGN MKB v6.12 §14.1–§14.16.
import { defineStore } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';
import {
  BaseTransport, GENERIC_ROWS, HidTransport, LAYER_COUNT, LED_MATRIX_COLS, LED_MATRIX_ROWS,
  LED_RECORDS_PER_PACKET, MKBW_RULES_VERSION, PALETTE_SIZE, TransportTimeoutError,
  WRITE_DENYLIST, WriteNotAllowedError, mmToUm,
} from '../protocol';
import type {
  AdvancedRecord, Ae64Transport, LedRecord, LightingBase, PaletteEntry, Performance, ProtocolVersion,
  SupportLevel, WriteDenyEntry,
} from '../protocol';
import { NoEchoError, WritesDeniedError } from '../protocol/client';
import { denylistMatch } from '../protocol/genericWrite';
import type { WriteKind } from '../protocol/genericWrite';
import { serialReadable } from '../protocol/firmware';
import { FW_AXIS } from '../protocol/switches';
import { deviceLockName, holdsLock, locksAvailable } from '../protocol/tabLock';
import { le16 } from '../protocol/codec';
import { t as tr } from '../i18n/vi';
import { useToast } from '../components/ui/toast';
import { useDeviceStore } from './device';
import { useSyncStore } from './sync';
import type { GenericBatchFailureInfo, GenericJobTarget, GenericJournalStart, GenericWriteLogRecord } from './sync';

// ------------------------------------------------------------------ Constants & types

export const MKBW_RECORD_PREFIX = 'ae64:mkbw:';
export const MKBW_BACKUP_PREFIX = 'ae64:mkbw-backup:';
export const MKBW_STORAGE_TEST_KEY = 'ae64:mkbw-storage-test';
export const MKBW_BACKUP_SCHEMA = 'mkb-backup/1' as const;
export const MKBW_REPORT_SCHEMA = 'mkb-writelog/1' as const;
export const MKBW_WRITE_LOG_MAX = 200;

export const ALL_WRITE_KINDS: readonly WriteKind[] = Object.freeze([
  'lightBase',
  'palette',
  'ledPage',
  'keymap',
  'perf',
  'advanced',
  'profileSelect',
  'profileName',
  'rgbSleep',
]);

export const PROFILE_WRITE_KINDS: readonly WriteKind[] = Object.freeze([
  'lightBase',
  'palette',
  'ledPage',
  'keymap',
  'perf',
  'advanced',
  'profileSelect',
  'profileName',
]);

export type GlobalCheckId = 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E6' | 'E7';

export interface GlobalCheckResult {
  id: GlobalCheckId;
  ok: boolean;
  reason: string | null;
  denyEntry?: WriteDenyEntry | null;
}

export interface FeatureCheckResult {
  kind: WriteKind;
  ok: boolean;
  reason: string | null;
}

export interface MkbwOptIn {
  at: string;
  build: string;
}

export interface MkbwTimeoutCount {
  build: string;
  count: number;
}

export interface MkbwStopRecord {
  at: string;
  build: string;
  kind: 'board';
  reason: string;
  job: { kind: WriteKind; targets: readonly GenericJobTarget[] };
  frames: GenericWriteLogRecord;
}

export interface MkbwSessionStop {
  at: string;
  kind: 'timeout' | 'f4' | 'disconnect';
  reason: string;
}

export type JournalState = 'writing' | 'stray' | 'uncertain' | 'differs';

export interface MkbwJournalEntry {
  seq: number;
  profile: number | null;
  kind: WriteKind;
  applied: 'onCommit' | 'atOnce';
  targets: readonly GenericJobTarget[];
  state: JournalState;
}

export interface MkbwRecord {
  v: 1;
  rulesVersion: number;
  optIn: MkbwOptIn | null;
  stop: MkbwStopRecord | null;
  journal: MkbwJournalEntry[];
  baselines: Record<number, string>;
  timeouts: Partial<Record<WriteKind, MkbwTimeoutCount>>;
  /** WR5 (`noserial` only): count of unchecked values when a prior connection ended. */
  noserialUnchecked?: number;
}

export interface MkbwBackupIdentity {
  vendorId: number;
  productId: number;
  productName: string;
  boardIdHex: string;
  protocol: ProtocolVersion;
  firmware: string;
  stepUm: number | null;
  /** The six `03 05` layout style rows (0..5) as lowercase space-separated hex strings. */
  layoutRowsHex: string[];
}

export interface MkbwHexRecord<T> {
  value: T;
  hex: string;
}

export interface MkbwBackupLightingArea {
  area: number;
  base: MkbwHexRecord<LightingBase>;
  palette: MkbwHexRecord<PaletteEntry[]>;
  ledPages?: MkbwHexRecord<LedRecord[]>[];
}

export interface MkbwBackup {
  schema: typeof MKBW_BACKUP_SCHEMA;
  buildVersion: string;
  at: string;
  identity: MkbwBackupIdentity;
  global: {
    rgbSleep: number | null;
    profileCount: number;
    activeProfile: number;
  };
  lighting: {
    areas: MkbwBackupLightingArea[];
  };
  /** Layer `"0"`–`"3"` → key `"r,c"` → `{ value: keycode, hex }` (2-byte LE hex). */
  keymap: Record<string, Record<string, MkbwHexRecord<number>>>;
  /** Key `"r,c"` → decoded `Performance` + its 27-byte `04 01` reply hex. */
  perf: Record<string, MkbwHexRecord<Performance>>;
  /** Key `"r,c"` → decoded `AdvancedRecord` + its `06 01` reply hex. */
  advanced: Record<string, MkbwHexRecord<AdvancedRecord>>;
  /** Profile name (`02 03 03 p`); kept in local backups/files, stripped from public write reports (§14.5, §14.16). */
  name: string | null;
}

export interface MkbwBackupExport {
  backup: MkbwBackup;
  fileName: string;
  json: string;
}

export interface MkbwWriteReportPayload {
  schema: typeof MKBW_REPORT_SCHEMA;
  buildVersion: string;
  at: string;
  support: SupportLevel | null;
  identity: MkbwBackupIdentity | null;
  stop: MkbwStopRecord | null;
  journal: MkbwJournalEntry[];
  writeLog: GenericWriteLogRecord[];
  backup: Omit<MkbwBackup, 'name'> | null;
  addressFailures: string[];
}

export interface MkbwWriteReportResult {
  payload: MkbwWriteReportPayload;
  fileName: string;
  json: string;
}

export interface ReplugTargetComparison {
  seq: number;
  target: string;
  matched: boolean;
  before: unknown;
  actual: unknown;
}

export interface ReplugCheckResult {
  checkedCount: number;
  stillDifferentCount: number;
  comparisons: ReplugTargetComparison[];
  message: string;
}

export interface EnableWritesResult {
  ok: boolean;
  reason?: string;
  denied?: WriteDenyEntry;
}

// ------------------------------------------------------------------ Pure helpers

const pad2 = (n: number): string => String(n).padStart(2, '0');
const hex2 = (b: number): string => (b & 0xff).toString(16).padStart(2, '0');
const bytesToHex = (bytes: ArrayLike<number>, maxLen?: number): string => {
  const len = maxLen !== undefined ? Math.min(bytes.length, maxLen) : bytes.length;
  return Array.from({ length: len }, (_, i) => hex2(bytes[i])).join(' ');
};

export function appBuildVersion(): string {
  return typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';
}

/** Keyboard storage key: `<board>:<serialHex>` when serial is readable, else `<board>:noserial` (DESIGN §14.4.2, WR5). */
export function keyboardKeyFor(boardIdHex: string, serialHex?: string | null): { key: string; noSerial: boolean } {
  const board = boardIdHex.toLowerCase();
  const serial = serialHex?.toLowerCase() ?? '';
  if (serialReadable(serial)) return { key: `${board}:${serial}`, noSerial: false };
  return { key: `${board}:noserial`, noSerial: true };
}

/** E5 (§14.3.1, §14.4.3): localStorage must write, read back equal, and remove a test key without throwing (kills MW9-3). */
export function checkStorageAvailable(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const probe = `ok:${Date.now()}`;
    localStorage.setItem(MKBW_STORAGE_TEST_KEY, probe);
    const read = localStorage.getItem(MKBW_STORAGE_TEST_KEY);
    localStorage.removeItem(MKBW_STORAGE_TEST_KEY);
    return read === probe;
  } catch {
    return false;
  }
}

export function backupFileName(boardIdHex: string | null | undefined, profileIndex: number, now = new Date()): string {
  const board = (boardIdHex || 'unknown').toLowerCase().replace(/[^0-9a-z_-]/g, '') || 'unknown';
  const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  return `ae64control-backup-${board}-p${profileIndex + 1}-${date}-${time}.json`;
}

export function writeReportFileName(boardIdHex: string | null | undefined, now = new Date()): string {
  const board = (boardIdHex || 'unknown').toLowerCase().replace(/[^0-9a-z_-]/g, '') || 'unknown';
  const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  return `ae64control-write-report-${board}-${date}-${time}.json`;
}

function emptyRecord(): MkbwRecord {
  return {
    v: 1,
    rulesVersion: 0,
    optIn: null,
    stop: null,
    journal: [],
    baselines: {},
    timeouts: {},
  };
}

function cloneJson<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

function countOpenTargets(entries: readonly MkbwJournalEntry[]): number {
  return entries.reduce((sum, e) => sum + Math.max(1, e.targets.length), 0);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Exact §14.7 / §14.11 compare for a `Performance` record (all 13 fields, distances in µm). */
export function perfRecordEqual(a: Performance, b: Performance): boolean {
  return a.mode === b.mode
    && mmToUm(a.normalPress) === mmToUm(b.normalPress)
    && mmToUm(a.normalRelease) === mmToUm(b.normalRelease)
    && mmToUm(a.rtFirstTouch) === mmToUm(b.rtFirstTouch)
    && mmToUm(a.rtPress) === mmToUm(b.rtPress)
    && mmToUm(a.rtRelease) === mmToUm(b.rtRelease)
    && mmToUm(a.pressDeadStroke) === mmToUm(b.pressDeadStroke)
    && mmToUm(a.releaseDeadStroke) === mmToUm(b.releaseDeadStroke)
    && a.axis === b.axis
    && a.calibrate === b.calibrate
    && a.axisV2Id === b.axisV2Id
    && a.axisRangeMax === b.axisRangeMax
    && a.axisCoefficient === b.axisCoefficient;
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
        && a.keycodes.every((k, i) => k === bb.keycodes[i])
        && a.delay === bb.delay && a.socdMode === bb.socdMode;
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
  return a.area === b.area
    && a.openMode === b.openMode
    && a.mode === b.mode
    && a.brightness === b.brightness
    && a.speed === b.speed
    && a.direction === b.direction
    && a.paletteIndex === b.paletteIndex;
}

/** §14.7 compare for a `PaletteEntry[]` (X1: hue not compared). */
export function paletteEqual(a: readonly PaletteEntry[], b: readonly PaletteEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((c, i) => c.r === b[i].r && c.g === b[i].g && c.b === b[i].b);
}

/** §14.7 compare for an LED page (X2: flag-00 RGB not compared). */
export function ledPageEqual(a: readonly LedRecord[], b: readonly LedRecord[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((c, i) => {
    if (c.custom !== b[i].custom) return false;
    return !c.custom || (c.r === b[i].r && c.g === b[i].g && c.b === b[i].b);
  });
}

function advancedReplyByteLength(rec: AdvancedRecord): number {
  switch (rec.type) {
    case 'NONE': return 5;
    case 'DKS': return 21;
    case 'MPT': return 17;
    case 'MT': return 11;
    case 'TGL': return 9;
    case 'END': return 11;
    case 'SOCD': return 14;
    case 'RS': return 13;
    case 'UNKNOWN': return 5 + rec.raw.length;
  }
}

/** Defensive frame sanitizer for §14.16 write logs (drops `01 02` and `07 xx`, strips profile name bytes). */
function sanitizeLogFrameHex(hex: string): string | null {
  const parts = hex.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  const f = parseInt(parts[0], 16);
  const op = parseInt(parts[1], 16);
  if ((f === 0x01 && op === 0x02) || f === 0x07) return null;
  if (f === 0x02 && op === 0x03 && parts.length >= 4) {
    const sub = parseInt(parts[2], 16);
    if (sub === 0x03 || sub === 0x04) {
      if (parts[4]?.startsWith('<name:')) return parts.slice(0, 5).join(' ');
      let end = Math.min(parts.length, 36);
      while (end > 4 && parseInt(parts[end - 1], 16) === 0) end--;
      const len = Math.max(0, end - 4);
      return `${parts.slice(0, 4).join(' ')} <name:${len}B>`;
    }
  }
  return hex.trim();
}

function sanitizeWriteLogRecord(entry: GenericWriteLogRecord): GenericWriteLogRecord {
  return {
    t: entry.t,
    kind: entry.kind,
    target: entry.target,
    written: entry.written.map(sanitizeLogFrameHex).filter((s): s is string => s !== null),
    readBack: entry.readBack.map(sanitizeLogFrameHex).filter((s): s is string => s !== null),
    result: entry.result,
  };
}

function sanitizeJournalForReport(entries: readonly MkbwJournalEntry[]): MkbwJournalEntry[] {
  return entries.map((e) => ({
    ...e,
    targets: e.targets.map((tg) => {
      if (e.kind === 'profileName' || tg.target.startsWith('profileName:')) {
        const byteLen = typeof tg.before === 'string' ? new TextEncoder().encode(tg.before).length : 0;
        return { target: tg.target, before: `<name:${byteLen}B>` };
      }
      return { target: tg.target, before: cloneJson(tg.before) };
    }),
  }));
}

function perfValidForFeature(p: Performance): boolean {
  const range = p.axisRangeMax;
  if (range < FW_AXIS.rangeMin || range > FW_AXIS.rangeMax) return false;
  const dists = [
    p.normalPress, p.normalRelease, p.rtFirstTouch, p.rtPress, p.rtRelease, p.pressDeadStroke, p.releaseDeadStroke,
  ];
  return dists.every((d) => Number.isFinite(d) && d >= 0 && mmToUm(d) <= range);
}

// ------------------------------------------------------------------ Storage I/O

function readStoredRecord(kbKey: string): MkbwRecord | null {
  try {
    const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.v !== 1) return null;
    const rec = emptyRecord();
    if (typeof parsed.rulesVersion === 'number') rec.rulesVersion = parsed.rulesVersion;
    if (isPlainObject(parsed.optIn) && typeof parsed.optIn.at === 'string' && typeof parsed.optIn.build === 'string') {
      rec.optIn = { at: parsed.optIn.at, build: parsed.optIn.build };
    }
    if (isPlainObject(parsed.stop) && parsed.stop.kind === 'board' && typeof parsed.stop.build === 'string' && typeof parsed.stop.reason === 'string') {
      rec.stop = parsed.stop as unknown as MkbwStopRecord;
    }
    if (Array.isArray(parsed.journal)) {
      rec.journal = parsed.journal as MkbwJournalEntry[];
    }
    if (isPlainObject(parsed.baselines)) {
      const baselines: Record<number, string> = {};
      for (const [k, v] of Object.entries(parsed.baselines)) {
        const idx = Number(k);
        if (Number.isInteger(idx) && typeof v === 'string') baselines[idx] = v;
      }
      rec.baselines = baselines;
    }
    if (isPlainObject(parsed.timeouts)) {
      const timeouts: Partial<Record<WriteKind, MkbwTimeoutCount>> = {};
      for (const [k, v] of Object.entries(parsed.timeouts)) {
        if ((ALL_WRITE_KINDS as readonly string[]).includes(k) && isPlainObject(v) && typeof v.build === 'string' && typeof v.count === 'number') {
          timeouts[k as WriteKind] = { build: v.build, count: v.count };
        }
      }
      rec.timeouts = timeouts;
    }
    if (typeof parsed.noserialUnchecked === 'number' && parsed.noserialUnchecked > 0) {
      rec.noserialUnchecked = parsed.noserialUnchecked;
    }
    return rec;
  } catch {
    return null;
  }
}

function writeStoredRecord(kbKey: string, rec: MkbwRecord): boolean {
  try {
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
    return true;
  } catch {
    return false;
  }
}

function readStoredBackup(id: string): MkbwBackup | null {
  try {
    const raw = localStorage.getItem(`${MKBW_BACKUP_PREFIX}${id}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.schema !== MKBW_BACKUP_SCHEMA) return null;
    return parsed as unknown as MkbwBackup;
  } catch {
    return null;
  }
}

function writeStoredBackup(id: string, backup: MkbwBackup): boolean {
  try {
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${id}`, JSON.stringify(backup));
    return true;
  } catch {
    return false;
  }
}

function removeStoredBackup(id: string): void {
  try {
    localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${id}`);
  } catch {
    // ignore cleanup failure
  }
}

// ------------------------------------------------------------------ Internal per-connection state types

interface PageMemoryEntry {
  stop: MkbwStopRecord | null;
  journal: MkbwJournalEntry[];
  journalLoaded: boolean;
  timeouts: Partial<Record<WriteKind, MkbwTimeoutCount>>;
  noserialUnchecked: number;
}

interface ProbedFeatures {
  lightingTruncated: boolean;
  writableLightAreas: Set<number>;
  writableMatrixAreas: Set<number>;
  keymapMissing: boolean;
  perfMissing: boolean;
  perfRangeBad: boolean;
  advMissing: boolean;
  readOnlyAdvancedKeys: Set<string>;
  rgbSleepAnswered: boolean;
  profileNamesRead: Set<number>;
  layoutRowsHex: string[];
}

interface NoEchoFlags {
  profileActive: boolean;
  rgbSleep: boolean;
  profileNames: Set<number>;
}

const emptyNoEcho = (): NoEchoFlags => ({
  profileActive: false,
  rgbSleep: false,
  profileNames: new Set(),
});

// ------------------------------------------------------------------ Store

export const useMkbwStore = defineStore('mkbw', () => {
  const device = useDeviceStore();
  const sync = useSyncStore();

  /** Page-lifetime map (§14.4.3, F13): consulted BEFORE localStorage; survives reconnects in the same page. */
  const pageMap = new Map<string, PageMemoryEntry>();

  let backupSeq = 0;
  let boundConnection = -1;
  let wasConnectedGeneric = false;

  const activeKbKey = ref<string | null>(null);
  const activeNoSerial = ref(false);
  const reportedProfileCount = ref<number | null>(null);
  const writesEnabled = ref(false);
  const sessionStop = ref<MkbwSessionStop | null>(null);
  const optInBackupTaken = ref(false);
  const optInBackup = shallowRef<MkbwBackup | null>(null);
  const enableError = ref<string | null>(null);
  const baselineError = ref<string | null>(null);
  const writeLog = shallowRef<GenericWriteLogRecord[]>([]);
  const probed = shallowRef<ProbedFeatures | null>(null);
  const noEcho = shallowRef<NoEchoFlags>(emptyNoEcho());
  const lastReplugCheck = shallowRef<ReplugCheckResult | null>(null);
  /** Connection-scoped journal and baselines for `noserial` keyboards (WR5: never persisted, never shared across connections). */
  const connNoserialJournal = shallowRef<MkbwJournalEntry[]>([]);
  const connNoserialBaselines = new Map<number, MkbwBackup>();
  /** Bumped on mutations to `pageMap`, `localStorage`, `connNoserialBaselines`, etc. so computed views refresh. */
  const rev = ref(0);
  const bump = (): void => { rev.value++; };

  // ------------------------------------------------------------------ Page-map + storage helpers

  function getOrCreatePageEntry(kbKey: string): PageMemoryEntry {
    let mem = pageMap.get(kbKey);
    if (!mem) {
      mem = { stop: null, journal: [], journalLoaded: false, timeouts: {}, noserialUnchecked: 0 };
      pageMap.set(kbKey, mem);
    }
    return mem;
  }

  /** Reads merged record for `kbKey`, consulting `pageMap` BEFORE `localStorage` (§14.4.3, WR5). */
  function readEffectiveRecord(kbKey: string, noSerial: boolean): MkbwRecord {
    const stored = readStoredRecord(kbKey);
    const mem = pageMap.get(kbKey);
    const build = appBuildVersion();

    const stop = mem?.stop ?? stored?.stop ?? null;
    if (stop && mem && !mem.stop) mem.stop = stop;

    const timeouts: Partial<Record<WriteKind, MkbwTimeoutCount>> = {};
    const mergeTimeouts = (src?: Partial<Record<WriteKind, MkbwTimeoutCount>>): void => {
      if (!src) return;
      for (const k of ALL_WRITE_KINDS) {
        const entry = src[k];
        if (!entry || entry.build !== build || entry.count <= 0) continue;
        const cur = timeouts[k];
        if (!cur || entry.count > cur.count) timeouts[k] = { build, count: entry.count };
      }
    };
    mergeTimeouts(stored?.timeouts);
    mergeTimeouts(mem?.timeouts);

    if (noSerial) {
      return {
        v: 1,
        rulesVersion: 0,
        optIn: null, // WR5: never reused on noserial
        stop,
        journal: [...connNoserialJournal.value], // WR5: current connection only
        baselines: {}, // WR5: live in connNoserialBaselines for current connection only
        timeouts,
        noserialUnchecked: mem?.noserialUnchecked || stored?.noserialUnchecked || 0,
      };
    }

    const journal = mem?.journalLoaded ? [...mem.journal] : [...(stored?.journal ?? [])];
    return {
      v: 1,
      rulesVersion: stored?.rulesVersion ?? 0,
      // §14.4.3 (MW9-4): opt-in is never assumed when storage cannot be read
      optIn: stored?.optIn ?? null,
      stop,
      journal,
      baselines: { ...(stored?.baselines ?? {}) },
      timeouts,
    };
  }

  /** Persists the current state of `kbKey` to `localStorage` (respecting WR5 `noserial` isolation). */
  function persistRecord(kbKey: string, noSerial: boolean, overrides?: Partial<MkbwRecord>): boolean {
    const stored = readStoredRecord(kbKey) ?? emptyRecord();
    const mem = getOrCreatePageEntry(kbKey);
    const next: MkbwRecord = noSerial
      ? {
          v: 1,
          rulesVersion: 0,
          optIn: null, // WR5: never store opt-in for noserial
          stop: overrides && 'stop' in overrides ? (overrides.stop ?? null) : (mem.stop ?? stored.stop),
          journal: [], // WR5: never store journal entries for noserial
          baselines: {}, // WR5: never store baselines for noserial
          timeouts: overrides?.timeouts ?? mem.timeouts,
          ...((overrides?.noserialUnchecked ?? mem.noserialUnchecked) > 0
            ? { noserialUnchecked: overrides?.noserialUnchecked ?? mem.noserialUnchecked }
            : {}),
        }
      : {
          v: 1,
          rulesVersion: overrides?.rulesVersion ?? stored.rulesVersion,
          optIn: overrides && 'optIn' in overrides ? (overrides.optIn ?? null) : stored.optIn,
          stop: overrides && 'stop' in overrides ? (overrides.stop ?? null) : (mem.stop ?? stored.stop),
          journal: overrides?.journal ?? (mem.journalLoaded ? mem.journal : stored.journal),
          baselines: overrides?.baselines ?? stored.baselines,
          timeouts: overrides?.timeouts ?? mem.timeouts,
        };
    return writeStoredRecord(kbKey, next);
  }

  /** Hydrates `pageMap` from `localStorage` for `kbKey` without losing in-memory stops/journals (F13). */
  function hydratePageEntry(kbKey: string, noSerial: boolean): void {
    const mem = getOrCreatePageEntry(kbKey);
    const stored = readStoredRecord(kbKey);
    const build = appBuildVersion();
    if (!mem.stop && stored?.stop) mem.stop = stored.stop;
    if (!noSerial && !mem.journalLoaded) {
      mem.journal = cloneJson(stored?.journal ?? []);
      mem.journalLoaded = true;
    }
    // Merge current-build timeout counts; prior-build counts reset to 0 (§14.11).
    const merged: Partial<Record<WriteKind, MkbwTimeoutCount>> = {};
    for (const src of [stored?.timeouts, mem.timeouts]) {
      if (!src) continue;
      for (const k of ALL_WRITE_KINDS) {
        const entry = src[k];
        if (!entry || entry.build !== build || entry.count <= 0) continue;
        if (!merged[k] || entry.count > merged[k]!.count) merged[k] = { build, count: entry.count };
      }
    }
    mem.timeouts = merged;
    if (noSerial) {
      mem.noserialUnchecked = Math.max(mem.noserialUnchecked, stored?.noserialUnchecked ?? 0);
    }
  }

  function detectInitProfileCount(): number | null {
    if (!device.unknown.profiles && device.profileCount >= 1 && device.profileCount <= 4) {
      return device.profileCount;
    }
    // On boards like `godd` (count 6), `device.ts` clamps profileCount to 0 and flags `unknown.profiles`.
    // Recover the raw reported byte from the init `02 03 00` packet reply so the §14.3.1 reason shows `{n}`.
    const entries = device.packetEntries();
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.dir === 'in' && e.bytes.length >= 4 && e.bytes[0] === 0x02 && e.bytes[1] === 0x03 && e.bytes[2] === 0x00) {
        return e.bytes[3];
      }
    }
    return null;
  }

  function finalizeNoserialConnection(): void {
    const kbKey = activeKbKey.value;
    if (!kbKey || !activeNoSerial.value) return;
    const open = connNoserialJournal.value;
    if (open.length > 0) {
      const count = countOpenTargets(open);
      const mem = getOrCreatePageEntry(kbKey);
      mem.noserialUnchecked = count;
      persistRecord(kbKey, true, { noserialUnchecked: count });
    }
    connNoserialJournal.value = [];
    connNoserialBaselines.clear();
  }

  function resetConnectionLocalState(): void {
    writesEnabled.value = false;
    sessionStop.value = null;
    optInBackupTaken.value = false;
    optInBackup.value = null;
    enableError.value = null;
    baselineError.value = null;
    writeLog.value = [];
    probed.value = null;
    noEcho.value = emptyNoEcho();
    lastReplugCheck.value = null;
    connNoserialJournal.value = [];
    connNoserialBaselines.clear();
  }

  // ------------------------------------------------------------------ Reactive state views

  const currentRecord = computed<MkbwRecord | null>(() => {
    void rev.value;
    const kbKey = activeKbKey.value;
    if (!kbKey) return null;
    return readEffectiveRecord(kbKey, activeNoSerial.value);
  });

  const boardStop = computed<MkbwStopRecord | null>(() => currentRecord.value?.stop ?? null);
  const journal = computed<readonly MkbwJournalEntry[]>(() => currentRecord.value?.journal ?? []);
  const timeouts = computed<Partial<Record<WriteKind, MkbwTimeoutCount>>>(() => currentRecord.value?.timeouts ?? {});
  const storedOptIn = computed<MkbwOptIn | null>(() => currentRecord.value?.optIn ?? null);
  const storedRulesVersion = computed<number>(() => currentRecord.value?.rulesVersion ?? 0);
  const noserialUncheckedCount = computed<number>(() => (activeNoSerial.value ? (currentRecord.value?.noserialUnchecked ?? 0) : 0));
  const noserialUncheckedNotice = computed<string | null>(() => (
    noserialUncheckedCount.value > 0 ? tr('mkbw.noserial.unchecked', { k: noserialUncheckedCount.value }) : null
  ));

  /** Open journal entries that block writes right now: global (`profile === null`) or active profile (§14.11). */
  const blockingJournalEntries = computed<MkbwJournalEntry[]>(() => {
    const activeP = device.activeProfile;
    return journal.value.filter((e) => e.profile === null || e.profile === activeP);
  });
  const hasBlockingJournal = computed<boolean>(() => blockingJournalEntries.value.length > 0);
  const blockingTargetCount = computed<number>(() => countOpenTargets(blockingJournalEntries.value));

  /** Valid stored opt-in for auto-resume: exists, not noserial, and rulesVersion matches current build (§14.4.2, MW9-7). */
  const hasValidStoredOptIn = computed<boolean>(() => (
    !activeNoSerial.value
    && storedOptIn.value !== null
    && storedRulesVersion.value === MKBW_RULES_VERSION
  ));

  /** §14.15 E3 kill-switch match via the exact same `denylistMatch` function lock 1 uses. */
  const denyEntry = computed<WriteDenyEntry | null>(() => {
    void rev.value;
    if (device.support !== 'generic') return null;
    return denylistMatch(
      WRITE_DENYLIST,
      { boardIdHex: device.info?.boardIdHex ?? null, protocol: device.version ?? null },
      import.meta.env.MODE,
    );
  });

  /** True while the shipped `notReleased` entry applies (UI hides MKB-W completely, §14.1, RG10). */
  const isNotReleased = computed<boolean>(() => denyEntry.value?.reason === 'notReleased');

  /** Global eligibility checks E1–E7 (§14.3.1–§14.3.3, §14.4.3, §14.14, §14.15). */
  const globalChecks = computed<GlobalCheckResult[]>(() => {
    void rev.value;
    const t = device.transport;
    const ver = device.version;
    const name = device.displayName;
    const board = (device.info?.boardIdHex ?? '').toUpperCase();

    // E1: support === 'generic'
    let e1Ok = device.support === 'generic';
    let e1Reason: string | null = null;
    if (!e1Ok) {
      e1Reason = device.support === 'ae64-unlisted'
        ? tr('mkbw.e1.unlisted', { board })
        : tr('mkbw.e1.notGeneric');
    }

    // E2: protocol 1.2.x.x or 1.3.x.x (§14.3.2, MW9-1)
    const e2Ok = ver !== null && ver.main === 1 && (ver.sub === 2 || ver.sub === 3);
    const verStr = ver ? `${ver.main}.${ver.sub}.${ver.hardware}.${ver.software}` : tr('mkb.common.unknown');
    const e2Reason = e2Ok ? null : tr('mkbw.e2.unsupported', { name, version: verStr });

    // E3: WRITE_DENYLIST via denylistMatch (§14.15, MW9-2)
    const denied = device.support === 'generic'
      ? denyEntry.value
      : denylistMatch(WRITE_DENYLIST, { boardIdHex: device.info?.boardIdHex ?? null, protocol: ver }, import.meta.env.MODE);
    const e3Ok = denied === null;
    const e3Reason = denied ? tr('mkbw.e3.denied', { since: denied.since, reason: denied.reason }) : null;

    // E4: every layout row 0–5 answered 03 05, and layout has keys (§14.3.1)
    const e4Ok = device.support === 'generic'
      && device.unknown.missingLayoutRows.length === 0
      && device.keys.length > 0;
    const e4Reason = e4Ok ? null : tr('mkbw.e4.missingLayout');

    // E5: localStorage write + read + remove (§14.4.3, MW9-3)
    const e5Ok = checkStorageAvailable();
    const e5Reason = e5Ok ? null : tr('mkbw.e5.noStorage');

    // E6: Web Locks exist and this page holds the keyboard's lock (§14.3.1, §14.14 F14, WR13, MW14-1)
    const e6Ok = locksAvailable()
      && (!(t instanceof HidTransport) || holdsLock(deviceLockName(t.hidDevice.vendorId, t.hidDevice.productId)));
    const e6Reason = e6Ok ? null : tr('mkbw.e6.noLocks');

    // E7: keyboard not stopped (board stop or session stop, §14.3.1, §14.11)
    const bs = boardStop.value;
    const ss = sessionStop.value;
    const e7Ok = bs === null && ss === null;
    const e7Reason = bs
      ? tr('mkbw.e7.stopped', { reason: bs.reason })
      : ss
        ? tr('mkbw.e7.sessionStopped', { reason: ss.reason })
        : null;

    return [
      { id: 'E1', ok: e1Ok, reason: e1Reason },
      { id: 'E2', ok: e2Ok, reason: e2Reason },
      { id: 'E3', ok: e3Ok, reason: e3Reason, denyEntry: denied },
      { id: 'E4', ok: e4Ok, reason: e4Reason },
      { id: 'E5', ok: e5Ok, reason: e5Reason },
      { id: 'E6', ok: e6Ok, reason: e6Reason },
      { id: 'E7', ok: e7Ok, reason: e7Reason },
    ];
  });

  const allGlobalChecksPass = computed<boolean>(() => globalChecks.value.every((c) => c.ok));
  const firstFailedGlobalCheck = computed<GlobalCheckResult | null>(() => globalChecks.value.find((c) => !c.ok) ?? null);

  /** S1-3b / WR1b: checks ONLY `t.hasAddressFailure([0x03, 0x05, row])`, never returned layout values (MW6-20). */
  function failedLayoutRowCmd(t: Ae64Transport | null): string | null {
    if (!(t instanceof BaseTransport)) return null;
    for (const row of GENERIC_ROWS) {
      if (t.hasAddressFailure([0x03, 0x05, row])) return `03 05 ${hex2(row)}`;
    }
    return null;
  }

  /** Per-feature eligibility checks (§14.3.1, §14.7 WR1b / S1-3b / WR10). */
  const featureChecks = computed<Record<WriteKind, FeatureCheckResult>>(() => {
    void rev.value;
    const t = device.transport;
    const base = t instanceof BaseTransport ? t : null;
    const p = probed.value;
    const ne = noEcho.value;

    // Shared profile-tagged gate (V7, R10, WR1b, WR10, MW9-8)
    let profileReason: string | null = null;
    if (base?.hasAddressFailure([0x02, 0x03, 0x00])) {
      profileReason = tr('mkbw.feat.noEcho', { cmd: '02 03 00' });
    } else if (ne.profileActive) {
      profileReason = tr('mkbw.feat.noEcho', { cmd: '02 03 01' });
    } else if (device.unknown.profiles || device.profileCount < 1 || device.profileCount > 4) {
      profileReason = tr('mkbw.feat.profiles', { n: reportedProfileCount.value ?? tr('mkb.common.unknown') });
    }

    const layoutFailCmd = failedLayoutRowCmd(t);

    // Travel / perf (§14.3.1, MW9-6, MW6-20)
    let perfReason: string | null = profileReason;
    if (!perfReason && layoutFailCmd) perfReason = tr('mkbw.feat.noEcho', { cmd: layoutFailCmd });
    if (!perfReason && base?.hasAddressFailure([0x02, 0x0c, 0x00])) perfReason = tr('mkbw.feat.noEcho', { cmd: '02 0C 00' });
    const stepUm = device.unknown.rtPrecision ? 0 : Math.round(device.rtPrecision * 1000);
    if (!perfReason && (device.unknown.rtPrecision || stepUm < 1 || stepUm > 100)) {
      perfReason = tr('mkbw.feat.noStep');
    }
    if (!perfReason && p?.perfMissing) perfReason = tr('mkbw.feat.perfMissing');
    if (!perfReason && p?.perfRangeBad) perfReason = tr('mkbw.feat.perfRange');

    // Advanced (requires Travel's checks + 06 01 answers)
    let advReason: string | null = perfReason;
    if (!advReason && p?.advMissing) advReason = tr('mkbw.feat.advMissing');

    // Keymap
    let keymapReason: string | null = profileReason;
    if (!keymapReason && layoutFailCmd) keymapReason = tr('mkbw.feat.noEcho', { cmd: layoutFailCmd });
    if (!keymapReason && p?.keymapMissing) keymapReason = tr('mkbw.feat.keymapMissing');

    // Lighting base & palette
    let lightReason: string | null = profileReason;
    if (!lightReason && base?.hasAddressFailure([0x02, 0x08, 0x00])) lightReason = tr('mkbw.feat.noEcho', { cmd: '02 08 00' });
    if (!lightReason && p?.lightingTruncated) lightReason = tr('mkbw.feat.lightingTruncated');
    if (!lightReason && p && p.writableLightAreas.size === 0) lightReason = tr('mkbw.feat.lightingMissing');

    // Per-key LED colours (matrix areas only)
    let ledReason: string | null = lightReason;
    if (!ledReason && p && p.writableMatrixAreas.size === 0) ledReason = tr('mkbw.feat.ledMatrixMissing');

    // Profile select
    const profileSelectReason = profileReason;

    // Profile name
    let profileNameReason: string | null = profileReason;
    if (!profileNameReason && ne.profileNames.has(device.activeProfile)) {
      profileNameReason = tr('mkbw.feat.noEcho', { cmd: '02 03 03' });
    } else if (!profileNameReason && p && p.profileNamesRead.size === 0 && device.profileCount > 0) {
      profileNameReason = ne.profileNames.size > 0
        ? tr('mkbw.feat.noEcho', { cmd: '02 03 03' })
        : tr('mkbw.feat.profileNameMissing');
    }

    // RGB sleep (global: does NOT require profileReason!)
    let rgbSleepReason: string | null = null;
    if (ne.rgbSleep) rgbSleepReason = tr('mkbw.feat.noEcho', { cmd: '02 0D 01' });
    else if (p && !p.rgbSleepAnswered) rgbSleepReason = tr('mkbw.feat.rgbSleepMissing');

    const make = (kind: WriteKind, reason: string | null): FeatureCheckResult => ({ kind, ok: reason === null, reason });
    return {
      lightBase: make('lightBase', lightReason),
      palette: make('palette', lightReason),
      ledPage: make('ledPage', ledReason),
      keymap: make('keymap', keymapReason),
      perf: make('perf', perfReason),
      advanced: make('advanced', advReason),
      profileSelect: make('profileSelect', profileSelectReason),
      profileName: make('profileName', profileNameReason),
      rgbSleep: make('rgbSleep', rgbSleepReason),
    };
  });

  const enabledWriteKinds = computed<WriteKind[]>(() => ALL_WRITE_KINDS.filter((k) => featureChecks.value[k].ok));

  const writesActive = computed<boolean>(() => {
    void rev.value;
    const t = device.transport;
    return device.support === 'generic'
      && device.connected
      && writesEnabled.value
      && allGlobalChecksPass.value
      && !hasBlockingJournal.value
      && t instanceof BaseTransport
      && t.hasGenericGrant;
  });

  /** "Thử ghi lại" appears only on a newer build than the board stop, and never when E3 denies the board (§14.11, KS1). */
  const canRetryAfterUpdate = computed<boolean>(() => (
    boardStop.value !== null
    && boardStop.value.build !== appBuildVersion()
    && denyEntry.value === null
  ));

  function canWriteKind(kind: WriteKind): boolean {
    return writesActive.value && featureChecks.value[kind].ok;
  }

  function canWriteLightArea(area: number): boolean {
    if (!canWriteKind('lightBase')) return false;
    return !probed.value || probed.value.writableLightAreas.has(area);
  }

  function canWriteLedArea(area: number): boolean {
    if (!canWriteKind('ledPage')) return false;
    return !probed.value || probed.value.writableMatrixAreas.has(area);
  }

  function canWriteProfileName(profileIndex: number): boolean {
    if (!canWriteKind('profileName')) return false;
    if (noEcho.value.profileNames.has(profileIndex)) return false;
    return !probed.value || probed.value.profileNamesRead.has(profileIndex);
  }

  function isAdvancedKeyReadOnly(row: number, col: number): boolean {
    return probed.value?.readOnlyAdvancedKeys.has(`${row},${col}`) ?? false;
  }

  /** Record a WR10 `NoEchoError` seen during init or a page read (never a stop, never a timeout miss). */
  function recordReadNoEcho(cmd: '02 03 01' | '02 03 03' | '02 0D 01', profileIndex?: number): void {
    const cur = noEcho.value;
    const next: NoEchoFlags = {
      profileActive: cur.profileActive || cmd === '02 03 01',
      rgbSleep: cur.rgbSleep || cmd === '02 0D 01',
      profileNames: new Set(cur.profileNames),
    };
    if (cmd === '02 03 03' && profileIndex !== undefined) next.profileNames.add(profileIndex);
    noEcho.value = next;
    syncGrantToCurrentFeatures();
    bump();
  }

  // ------------------------------------------------------------------ Grant synchronization

  function syncGrantToCurrentFeatures(): void {
    const t = device.transport;
    if (!(t instanceof BaseTransport) || t.support !== 'generic' || !writesEnabled.value) return;
    if (!allGlobalChecksPass.value || hasBlockingJournal.value) {
      if (t.hasGenericGrant) t.endGenericWrites();
      writesEnabled.value = false;
      return;
    }
    const kinds = enabledWriteKinds.value;
    if (kinds.length === 0) {
      if (t.hasGenericGrant) t.endGenericWrites();
      return;
    }
    try {
      t.grantGenericWrites(kinds);
    } catch (err) {
      // KS1 rule 5 / MW9-12: WritesDeniedError leaves no trace.
      if (err instanceof WritesDeniedError) {
        writesEnabled.value = false;
        return;
      }
      writesEnabled.value = false;
    }
  }

  /** Auto-resumes writes on reconnect ONLY when every §14.4.2 condition holds (sends 0 HID frames). */
  function tryAutoResume(): boolean {
    const t = device.transport;
    if (!(t instanceof BaseTransport) || t.support !== 'generic' || !device.connected) return false;
    if (!hasValidStoredOptIn.value) return false;
    if (!allGlobalChecksPass.value || hasBlockingJournal.value) return false;
    const kinds = enabledWriteKinds.value;
    if (kinds.length === 0) return false;
    try {
      t.grantGenericWrites(kinds);
      writesEnabled.value = true;
      bump();
      return true;
    } catch (err) {
      // KS1 rule 5: WritesDeniedError leaves no trace.
      if (err instanceof WritesDeniedError) {
        writesEnabled.value = false;
        return false;
      }
      writesEnabled.value = false;
      return false;
    }
  }

  // ------------------------------------------------------------------ Connection watcher

  function handleConnectionSync(): void {
    const isNowGeneric = device.status === 'connected' && device.support === 'generic' && device.info !== null;
    const connChanged = device.connection !== boundConnection;

    if (connChanged || (wasConnectedGeneric && !isNowGeneric)) {
      if (wasConnectedGeneric) finalizeNoserialConnection();
      resetConnectionLocalState();
      activeKbKey.value = null;
      activeNoSerial.value = false;
      reportedProfileCount.value = null;
      wasConnectedGeneric = false;
      boundConnection = device.connection;
    }

    if (isNowGeneric && !wasConnectedGeneric) {
      const info = device.info!;
      const { key, noSerial } = keyboardKeyFor(info.boardIdHex, info.serialHex);
      activeKbKey.value = key;
      activeNoSerial.value = noSerial;
      reportedProfileCount.value = detectInitProfileCount();
      wasConnectedGeneric = true;
      hydratePageEntry(key, noSerial);
      bump();
      tryAutoResume();
    } else {
      bump();
    }
  }

  watch(
    [() => device.connection, () => device.status, () => device.support],
    () => handleConnectionSync(),
    { flush: 'sync', immediate: true },
  );

  // ------------------------------------------------------------------ Backups & Baselines (§14.5)

  function buildBackupIdentity(t: Ae64Transport, layoutRowsHex: string[]): MkbwBackupIdentity {
    const info = device.info!;
    const ver = device.version!;
    const stepUm = !device.unknown.rtPrecision && device.rtPrecision > 0 ? Math.round(device.rtPrecision * 1000) : null;
    return {
      vendorId: t.identity.vendorId,
      productId: t.identity.productId,
      productName: t.identity.productName,
      boardIdHex: info.boardIdHex.toLowerCase(),
      protocol: { ...ver },
      firmware: info.firmware,
      stepUm,
      layoutRowsHex,
    };
  }

  /**
   * Reads a complete §14.5 backup of the active profile from `t` (caller ensures exclusive access),
   * updating per-feature probe facts along the way. Stops at the first hard error (no partial backup returned).
   * Never reads `01 02` and never includes serial bytes.
   */
  async function readProfileBackupFromTransport(t: Ae64Transport): Promise<MkbwBackup> {
    if (!device.info || !device.version) throw new Error(tr('error.notConnected'));
    const base = t instanceof BaseTransport ? t : null;

    let waitingReply = false;
    let lastReply: Uint8Array | null = null;
    const off = t.onPacketRaw((dir, bytes) => {
      if (dir === 'out') {
        waitingReply = true;
        lastReply = null;
      } else if (dir === 'in' && waitingReply && bytes.length > 0) {
        lastReply = Uint8Array.from(bytes);
        waitingReply = false;
      }
    });

    const capture = async <T>(fn: () => Promise<T>): Promise<{ value: T; raw: Uint8Array }> => {
      waitingReply = false;
      lastReply = null;
      const value = await fn();
      return { value, raw: lastReply ?? new Uint8Array(0) };
    };

    const nextProbed: ProbedFeatures = {
      lightingTruncated: false,
      writableLightAreas: new Set(),
      writableMatrixAreas: new Set(),
      keymapMissing: false,
      perfMissing: false,
      perfRangeBad: false,
      advMissing: false,
      readOnlyAdvancedKeys: new Set(),
      rgbSleepAnswered: false,
      profileNamesRead: new Set(),
      layoutRowsHex: [],
    };

    try {
      // 1. Six `03 05` layout style rows (0..5) as hex for backup identity (§14.5)
      for (const r of GENERIC_ROWS) {
        const res = await capture(() => t.getLayoutStyle(r));
        nextProbed.layoutRowsHex.push(bytesToHex(res.raw, 63));
      }

      // 2. Profile count & active profile check
      let pCount = reportedProfileCount.value ?? device.profileCount;
      if (pCount <= 0) {
        try {
          pCount = await t.getProfileCount();
          reportedProfileCount.value = pCount;
        } catch (err) {
          if (!(err instanceof TransportTimeoutError)) throw err;
          pCount = 0;
        }
      }
      const profilesValid = pCount >= 1 && pCount <= 4
        && !(base?.hasAddressFailure([0x02, 0x03, 0x00]))
        && !noEcho.value.profileActive;

      let activeProf = device.activeProfile;
      let canReadProfileTagged = false;
      if (profilesValid) {
        try {
          activeProf = await t.getActiveProfile();
          canReadProfileTagged = true;
        } catch (err) {
          if (err instanceof NoEchoError) {
            recordReadNoEcho('02 03 01');
          } else {
            throw err;
          }
        }
      }

      // 3. Global RGB sleep (`02 0D 01`, if it answered; §14.5, WR10)
      let rgbSleep: number | null = null;
      try {
        rgbSleep = await t.getRgbSleep();
        nextProbed.rgbSleepAnswered = true;
      } catch (err) {
        if (err instanceof TransportTimeoutError) {
          if (!t.connected) throw err;
          rgbSleep = null;
        } else if (err instanceof NoEchoError) {
          recordReadNoEcho('02 0D 01');
          rgbSleep = null;
        } else {
          throw err;
        }
      }

      const lightingAreasOut: MkbwBackupLightingArea[] = [];
      const keymapOut: Record<string, Record<string, MkbwHexRecord<number>>> = {};
      const perfOut: Record<string, MkbwHexRecord<Performance>> = {};
      const advOut: Record<string, MkbwHexRecord<AdvancedRecord>> = {};
      let profileName: string | null = null;

      if (canReadProfileTagged) {
        // 4. Lighting areas (`02 08 00`), base & palette (`05 01`), and matrix LED pages (`05 03`)
        let areasRes: Awaited<ReturnType<Ae64Transport['getLightingAreas']>> | null = null;
        try {
          areasRes = await t.getLightingAreas();
        } catch (err) {
          if (err instanceof TransportTimeoutError && t.connected) {
            nextProbed.lightingTruncated = true;
          } else {
            throw err;
          }
        }
        if (areasRes && !(base?.hasAddressFailure([0x02, 0x08, 0x00]))) {
          if (areasRes.truncated) {
            nextProbed.lightingTruncated = true;
          } else {
            for (const shape of areasRes.shapes) {
              if (shape.id !== 0 && shape.id !== 1) continue;
              try {
                const baseRead = await capture(() => t.getLightingBase(shape.id));
                const palRead = await capture(() => t.getPalette(shape.id));
                nextProbed.writableLightAreas.add(shape.id);
                const areaEntry: MkbwBackupLightingArea = {
                  area: shape.id,
                  base: { value: baseRead.value, hex: bytesToHex(baseRead.raw, 10) },
                  palette: { value: palRead.value, hex: bytesToHex(palRead.raw, 4 + PALETTE_SIZE * 4) },
                };
                const isMatrix = shape.rows >= 2 && shape.rows <= LED_MATRIX_ROWS
                  && shape.cols >= 1 && shape.cols <= LED_MATRIX_COLS;
                const count = base ? base.ledCount(shape.id) : 0;
                if (isMatrix && count > 0) {
                  const totalPages = Math.ceil(count / LED_RECORDS_PER_PACKET);
                  const pagesOut: MkbwHexRecord<LedRecord[]>[] = [];
                  let pagesOk = true;
                  for (let page = 0; page < totalPages; page++) {
                    try {
                      const pageRead = await capture(() => t.readLedMatrix(shape.id, [page]));
                      const slice = pageRead.value.slice(page * LED_RECORDS_PER_PACKET, (page + 1) * LED_RECORDS_PER_PACKET);
                      pagesOut.push({ value: slice, hex: bytesToHex(pageRead.raw, 64) });
                    } catch (err) {
                      if (err instanceof TransportTimeoutError && t.connected) {
                        pagesOk = false;
                        break;
                      }
                      throw err;
                    }
                  }
                  if (pagesOk) {
                    areaEntry.ledPages = pagesOut;
                    nextProbed.writableMatrixAreas.add(shape.id);
                  }
                }
                lightingAreasOut.push(areaEntry);
              } catch (err) {
                if (err instanceof TransportTimeoutError && t.connected) continue;
                throw err;
              }
            }
          }
        }

        // 5. Keymap layers 0–3 (`03 01`), every row with keys (§14.5)
        const keysByRow = new Map<number, typeof device.keys>();
        const keyCellSet = new Set<string>();
        for (const k of device.keys) {
          keyCellSet.add(`${k.row},${k.col}`);
          let arr = keysByRow.get(k.row);
          if (!arr) keysByRow.set(k.row, (arr = []));
          arr.push(k);
        }
        for (let layer = 0; layer < LAYER_COUNT; layer++) {
          const layerMap: Record<string, MkbwHexRecord<number>> = {};
          for (const row of device.rows) {
            const codes = await t.getKeymapRow(layer, row);
            for (const k of keysByRow.get(row) ?? []) {
              const code = codes[k.col] ?? 0;
              layerMap[`${k.row},${k.col}`] = { value: code, hex: bytesToHex(le16(code)) };
            }
          }
          keymapOut[String(layer)] = layerMap;
        }

        // 6. Performance (`04 01`) and Advanced (`06 01`) of every key (§14.5)
        for (const k of device.keys) {
          const cell = `${k.row},${k.col}`;
          const pRead = await capture(() => t.getPerformance({ row: k.row, col: k.col }));
          if (!perfValidForFeature(pRead.value)) nextProbed.perfRangeBad = true;
          perfOut[cell] = { value: pRead.value, hex: bytesToHex(pRead.raw, 27) };

          const aRead = await capture(() => t.getAdvanced({ row: k.row, col: k.col }));
          if (aRead.value.type === 'UNKNOWN') {
            nextProbed.readOnlyAdvancedKeys.add(cell);
          } else if (aRead.value.type === 'SOCD' || aRead.value.type === 'RS') {
            if (!keyCellSet.has(`${aRead.value.pairedRow},${aRead.value.pairedCol}`)) {
              nextProbed.readOnlyAdvancedKeys.add(cell);
            }
          }
          advOut[cell] = { value: aRead.value, hex: bytesToHex(aRead.raw, advancedReplyByteLength(aRead.value)) };
        }

        // 7. Profile name (`02 03 03 p`, WR10)
        try {
          profileName = await t.getProfileName(activeProf);
          nextProbed.profileNamesRead.add(activeProf);
        } catch (err) {
          if (err instanceof NoEchoError) {
            recordReadNoEcho('02 03 03', activeProf);
            profileName = null;
          } else if (err instanceof TransportTimeoutError && t.connected) {
            profileName = null;
          } else {
            throw err;
          }
        }

        // Verify the keyboard stayed on the same profile during the backup read
        const endProf = await t.getActiveProfile();
        if (endProf !== activeProf) throw new Error(tr('mkbw.backup.profileChanged'));
      }

      probed.value = nextProbed;
      bump();
      syncGrantToCurrentFeatures();

      return {
        schema: MKBW_BACKUP_SCHEMA,
        buildVersion: appBuildVersion(),
        at: new Date().toISOString(),
        identity: buildBackupIdentity(t, nextProbed.layoutRowsHex),
        global: { rgbSleep, profileCount: pCount, activeProfile: activeProf },
        lighting: { areas: lightingAreasOut },
        keymap: keymapOut,
        perf: perfOut,
        advanced: advOut,
        name: profileName,
      };
    } finally {
      off();
    }
  }

  function storeBaselineForProfile(profile: number, backup: MkbwBackup): void {
    const kbKey = activeKbKey.value;
    if (!kbKey) throw new Error(tr('error.notConnected'));
    if (activeNoSerial.value) {
      // WR5: noserial baselines live in connection memory only, never persisted to localStorage.
      connNoserialBaselines.set(profile, backup);
      bump();
      return;
    }
    const board = backup.identity.boardIdHex;
    const id = `${board}-p${profile}-${Date.now().toString(36)}-${++backupSeq}`;
    if (!writeStoredBackup(id, backup)) {
      baselineError.value = tr('mkbw.storage.backupSaveFailed');
      throw new Error(baselineError.value);
    }
    const prev = readEffectiveRecord(kbKey, false);
    const oldId = prev.baselines[profile];
    const nextBaselines = { ...prev.baselines, [profile]: id };
    if (!persistRecord(kbKey, false, { baselines: nextBaselines })) {
      removeStoredBackup(id);
      baselineError.value = tr('mkbw.storage.backupSaveFailed');
      throw new Error(baselineError.value);
    }
    if (oldId && oldId !== id) removeStoredBackup(oldId);
    baselineError.value = null;
    bump();
  }

  function getBaseline(profile = device.activeProfile): MkbwBackup | null {
    void rev.value;
    const kbKey = activeKbKey.value;
    if (!kbKey) return null;
    if (activeNoSerial.value) return connNoserialBaselines.get(profile) ?? null;
    const id = readEffectiveRecord(kbKey, false).baselines[profile];
    return id ? readStoredBackup(id) : null;
  }

  function hasBaseline(profile = device.activeProfile): boolean {
    return getBaseline(profile) !== null;
  }

  /** Step 2 of the turn-on card (§14.4.1, §14.5 item 1): exclusive backup of active profile + fill per-feature checks. */
  async function takeOptInBackup(opts: { now?: Date } = {}): Promise<MkbwBackupExport> {
    const backup = await device.withTransport(
      (t) => readProfileBackupFromTransport(t),
      { exclusive: true, what: tr('mkbw.backup.what') },
    );
    const profile = backup.global.activeProfile;
    storeBaselineForProfile(profile, backup);
    optInBackup.value = backup;
    optInBackupTaken.value = true;
    bump();
    const fileName = backupFileName(backup.identity.boardIdHex, profile, opts.now);
    const json = `${JSON.stringify(backup, null, 2)}\n`;
    return { backup, fileName, json };
  }

  /** Manual re-backup ("Sao lưu lại", §14.5 item 3): replaces the active profile's baseline. */
  async function rebackupProfile(opts: { now?: Date } = {}): Promise<MkbwBackupExport> {
    const backup = await device.withTransport(
      (t) => readProfileBackupFromTransport(t),
      { exclusive: true, what: tr('mkbw.backup.what') },
    );
    const profile = backup.global.activeProfile;
    storeBaselineForProfile(profile, backup);
    bump();
    const fileName = backupFileName(backup.identity.boardIdHex, profile, opts.now);
    const json = `${JSON.stringify(backup, null, 2)}\n`;
    return { backup, fileName, json };
  }

  /** Probing per-feature facts without saving a backup (useful for card checks or tests). */
  async function probeFeatures(): Promise<void> {
    await device.withTransport(
      async (t) => { await readProfileBackupFromTransport(t); },
      { exclusive: true, what: tr('mkbw.backup.what') },
    );
  }

  // ------------------------------------------------------------------ Enable / Disable writes (§14.4)

  /** Step 4 of the turn-on card (§14.4.1, §14.4.3 F13, §14.11 "Thử ghi lại", §14.15 E3/KS1). */
  function enableWrites(opts: { tryAgainAfterUpdate?: boolean } = {}): EnableWritesResult {
    enableError.value = null;
    const t = device.transport;
    const kbKey = activeKbKey.value;
    if (!(t instanceof BaseTransport) || t.support !== 'generic' || !device.connected || !kbKey) {
      return { ok: false, reason: tr('error.notConnected') };
    }

    // Check E1–E6 (and E7 unless trying again on a newer build after a board stop).
    const checks = globalChecks.value;
    const retryUpdate = Boolean(opts.tryAgainAfterUpdate && boardStop.value !== null && boardStop.value.build !== appBuildVersion() && sessionStop.value === null);
    for (const c of checks) {
      if (c.id === 'E7' && retryUpdate) continue;
      if (!c.ok) {
        // E3 fails here BEFORE grantGenericWrites is ever called, keeping any stored opt-in intact (§14.15).
        return { ok: false, reason: c.reason ?? c.id, ...(c.denyEntry ? { denied: c.denyEntry } : {}) };
      }
    }

    if (!optInBackupTaken.value) {
      return { ok: false, reason: tr('mkbw.optIn.needsBackup') };
    }
    if (hasBlockingJournal.value) {
      return { ok: false, reason: tr('mkbw.replug.stillDiff', { k: blockingTargetCount.value }) };
    }
    const kinds = enabledWriteKinds.value;
    if (kinds.length === 0) {
      return { ok: false, reason: tr('mkbw.e4.missingLayout') };
    }

    // Issue lock 1 grant FIRST so a `WritesDeniedError` leaves zero trace in storage (KS1 rule 5, MW9-12).
    try {
      t.grantGenericWrites(kinds);
    } catch (err) {
      if (err instanceof WritesDeniedError) {
        writesEnabled.value = false;
        return { ok: false, reason: tr('mkbw.e3.denied', { since: err.entry.since, reason: err.entry.reason }), denied: err.entry };
      }
      writesEnabled.value = false;
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }

    // Persist opt-in (serial-backed only; WR5 never persists opt-in for noserial).
    // Clear board stop only once step 4 succeeds (§14.11).
    const nowIso = new Date().toISOString();
    const build = appBuildVersion();
    const mem = getOrCreatePageEntry(kbKey);
    const prevStop = mem.stop;
    if (retryUpdate) mem.stop = null;

    if (!activeNoSerial.value) {
      const saved = persistRecord(kbKey, false, {
        rulesVersion: MKBW_RULES_VERSION,
        optIn: { at: nowIso, build },
        ...(retryUpdate ? { stop: null } : {}),
      });
      if (!saved) {
        // §14.4.3 F13: saving opt-in threw → revoke grant, keep writes off, report why.
        if (retryUpdate) mem.stop = prevStop;
        t.endGenericWrites();
        writesEnabled.value = false;
        enableError.value = tr('mkbw.storage.optInSaveFailed');
        bump();
        return { ok: false, reason: enableError.value };
      }
    } else if (retryUpdate) {
      const saved = persistRecord(kbKey, true, { stop: null });
      if (!saved) {
        mem.stop = prevStop;
        t.endGenericWrites();
        writesEnabled.value = false;
        enableError.value = tr('mkbw.storage.optInSaveFailed');
        bump();
        return { ok: false, reason: enableError.value };
      }
    }

    writesEnabled.value = true;
    bump();
    return { ok: true };
  }

  /** "Tắt ghi" (§14.4.1): wait for any running batch, end lock 1 grant, drop queued edits, clear opt-in. */
  async function disableWrites(): Promise<void> {
    if (sync.busy()) {
      await sync.flush().catch(() => undefined);
    }
    const t = device.transport;
    if (t instanceof BaseTransport && t.support === 'generic' && t.hasGenericGrant) {
      t.endGenericWrites();
    }
    writesEnabled.value = false;
    if (sync.pendingCount() > 0) sync.reset();
    const kbKey = activeKbKey.value;
    if (kbKey && !activeNoSerial.value) {
      persistRecord(kbKey, false, { optIn: null });
    }
    bump();
  }

  function dismissNoserialNotice(): void {
    const kbKey = activeKbKey.value;
    if (!kbKey || !activeNoSerial.value) return;
    const mem = getOrCreatePageEntry(kbKey);
    mem.noserialUnchecked = 0;
    persistRecord(kbKey, true, { noserialUnchecked: 0 });
    bump();
  }

  // ------------------------------------------------------------------ Journal & Write Log (§14.11, §14.16)

  function updateJournalList(mutate: (list: MkbwJournalEntry[]) => MkbwJournalEntry[]): void {
    const kbKey = activeKbKey.value;
    if (!kbKey) return;
    if (activeNoSerial.value) {
      // WR5: noserial journal stays in connection memory only, never persisted to localStorage.
      connNoserialJournal.value = mutate([...connNoserialJournal.value]);
      bump();
      return;
    }
    const mem = getOrCreatePageEntry(kbKey);
    if (!mem.journalLoaded) hydratePageEntry(kbKey, false);
    mem.journal = mutate([...mem.journal]);
    persistRecord(kbKey, false, { journal: mem.journal });
    bump();
  }

  function journalStart(entry: GenericJournalStart): number {
    let nextSeq = 1;
    updateJournalList((list) => {
      const maxSeq = list.reduce((m, e) => Math.max(m, e.seq), 0);
      nextSeq = maxSeq + 1;
      list.push({
        seq: nextSeq,
        profile: entry.profile,
        kind: entry.kind,
        applied: entry.applied,
        targets: cloneJson(entry.targets),
        state: 'writing',
      });
      return list;
    });
    return nextSeq;
  }

  function journalUpdate(seq: number, state: 'stray' | 'uncertain' | 'differs'): void {
    updateJournalList((list) => list.map((e) => (e.seq === seq ? { ...e, state } : e)));
  }

  function journalRemove(seq: number): void {
    updateJournalList((list) => list.filter((e) => e.seq !== seq));
  }

  function recordWriteLog(entry: GenericWriteLogRecord): void {
    const clean = sanitizeWriteLogRecord(entry);
    const next = [...writeLog.value, clean];
    if (next.length > MKBW_WRITE_LOG_MAX) next.splice(0, next.length - MKBW_WRITE_LOG_MAX);
    writeLog.value = next;
  }

  // ------------------------------------------------------------------ Stops & Timeouts (§14.11, WR7, WR15/C1, F13)

  function showStopToast(text: string): void {
    useToast().show(text, 'error', 10000, {
      label: tr('mkbw.stop.howToRecover'),
      run: () => undefined,
    });
  }

  function setBoardStop(t: Ae64Transport, info: GenericBatchFailureInfo, reason: string, toastBase: string): void {
    const kbKey = activeKbKey.value;
    if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(reason);
    writesEnabled.value = false;

    const record: MkbwStopRecord = {
      at: new Date().toISOString(),
      build: appBuildVersion(),
      kind: 'board',
      reason,
      job: { kind: info.kind, targets: cloneJson(info.targets) },
      frames: sanitizeWriteLogRecord(info.log),
    };

    let saved = true;
    if (kbKey) {
      // §14.4.3 F13: write to page-lifetime memory map FIRST, then localStorage.
      const mem = getOrCreatePageEntry(kbKey);
      mem.stop = record;
      saved = persistRecord(kbKey, activeNoSerial.value, { stop: record });
    }
    bump();
    showStopToast(saved ? toastBase : `${toastBase} ${tr('mkbw.storage.stopSaveFailed')}`);
  }

  function onBoardStop(t: Ae64Transport, info: GenericBatchFailureInfo): void {
    const toastText = tr('mkbw.stop.boardToast', { name: device.displayName, what: info.label });
    setBoardStop(t, info, info.reason, toastText);
  }

  function onTimeoutStop(t: Ae64Transport, info: GenericBatchFailureInfo): string {
    const kbKey = activeKbKey.value;
    const build = appBuildVersion();
    let count = 1;
    if (kbKey) {
      const mem = getOrCreatePageEntry(kbKey);
      const prev = mem.timeouts[info.kind];
      count = prev && prev.build === build ? prev.count + 1 : 1;
      mem.timeouts = { ...mem.timeouts, [info.kind]: { build, count } };
      persistRecord(kbKey, activeNoSerial.value, { timeouts: mem.timeouts });
    }

    if (count >= 2) {
      // WR7: 2nd timeout of the same kind on the same build (with no success of that kind in between) → board stop.
      const reason = tr('mkbw.stop.timeoutAgainToast', { what: info.label });
      setBoardStop(t, info, reason, reason);
      return reason;
    }

    // WR7: 1st timeout → session stop only (no board stop record).
    const reason = tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: info.label });
    if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(reason);
    writesEnabled.value = false;
    sessionStop.value = { at: new Date().toISOString(), kind: 'timeout', reason };
    bump();
    showStopToast(reason);
    return reason;
  }

  function onF4Stop(t: Ae64Transport, newProfile: number, _phase: 'beforeCommit' | 'afterCommit'): string {
    const reason = tr('mkbw.stop.f4Toast', { n: newProfile + 1 });
    if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(reason);
    writesEnabled.value = false;
    sessionStop.value = { at: new Date().toISOString(), kind: 'f4', reason };
    bump();
    return reason;
  }

  /** Step 7 (WR15 / C1): ONLY a successful batch resets `timeouts[kind]` for each kind written in that batch. */
  function onBatchSuccess(kinds: ReadonlySet<WriteKind>): void {
    const kbKey = activeKbKey.value;
    if (!kbKey || kinds.size === 0) return;
    const mem = getOrCreatePageEntry(kbKey);
    let changed = false;
    const nextTimeouts = { ...mem.timeouts };
    for (const k of kinds) {
      if (nextTimeouts[k] && nextTimeouts[k]!.count > 0) {
        delete nextTimeouts[k];
        changed = true;
      }
    }
    if (changed) {
      mem.timeouts = nextTimeouts;
      persistRecord(kbKey, activeNoSerial.value, { timeouts: mem.timeouts });
      bump();
    }
  }

  // ------------------------------------------------------------------ Replug check core (§14.11, MW9-20)

  async function readAndCompareTarget(t: Ae64Transport, target: string, before: unknown): Promise<{ matched: boolean; actual: unknown }> {
    if (target.startsWith('perf:')) {
      const [r, c] = target.slice(5).split(',').map(Number);
      const actual = await t.getPerformance({ row: r, col: c });
      return { matched: isPlainObject(before) && perfRecordEqual(actual, before as unknown as Performance), actual };
    }
    if (target.startsWith('adv:')) {
      const [r, c] = target.slice(4).split(',').map(Number);
      const actual = await t.getAdvanced({ row: r, col: c });
      return { matched: isPlainObject(before) && advancedRecordEqual(actual, before as unknown as AdvancedRecord), actual };
    }
    if (target.startsWith('keymap:')) {
      const rest = target.slice(7);
      const colon = rest.indexOf(':');
      const layer = Number(rest.slice(0, colon));
      const [r, c] = rest.slice(colon + 1).split(',').map(Number);
      const actual = await t.getKeycode({ row: r, col: c }, layer);
      return { matched: actual === before, actual };
    }
    if (target.startsWith('lightBase:')) {
      const area = Number(target.slice(10));
      const actual = await t.getLightingBase(area);
      return { matched: isPlainObject(before) && lightBaseEqual(actual, before as unknown as LightingBase), actual };
    }
    if (target.startsWith('palette:')) {
      const area = Number(target.slice(8));
      const actual = await t.getPalette(area);
      return { matched: Array.isArray(before) && paletteEqual(actual, before as PaletteEntry[]), actual };
    }
    if (target.startsWith('ledPage:')) {
      const [area, page] = target.slice(8).split(',').map(Number);
      const full = await t.readLedMatrix(area, [page]);
      const actual = full.slice(page * LED_RECORDS_PER_PACKET, (page + 1) * LED_RECORDS_PER_PACKET);
      return { matched: Array.isArray(before) && ledPageEqual(actual, before as LedRecord[]), actual };
    }
    if (target === 'profileSelect') {
      const actual = await t.getActiveProfile();
      return { matched: actual === before, actual };
    }
    if (target.startsWith('profileName:')) {
      const p = Number(target.slice(12));
      const actual = await t.getProfileName(p);
      return { matched: actual === before, actual };
    }
    if (target === 'rgbSleep') {
      const actual = await t.getRgbSleep();
      return { matched: actual === before, actual };
    }
    return { matched: false, actual: undefined };
  }

  /**
   * Replug check (§14.11): reads every target of every open journal entry for `profile === null` and the
   * active profile inside one exclusive read, compares each with `before`, removes entries where every target
   * matches, marks differing entries `'differs'`, and NEVER resets `timeouts[kind]` (WR15 / C1).
   * If all blocking entries clear and a valid opt-in + E1–E7 hold, resumes writes automatically.
   */
  async function runReplugCheck(): Promise<ReplugCheckResult> {
    const checkable = [...blockingJournalEntries.value];
    if (checkable.length === 0) {
      const res: ReplugCheckResult = {
        checkedCount: 0,
        stillDifferentCount: 0,
        comparisons: [],
        message: tr('mkbw.replug.allMatched', { n: 0 }),
      };
      lastReplugCheck.value = res;
      return res;
    }

    const comparisons: ReplugTargetComparison[] = [];
    const matchedSeqs = new Set<number>();
    const differingSeqs = new Set<number>();

    await device.withTransport(async (t) => {
      for (const entry of checkable) {
        let entryAllMatched = entry.targets.length > 0;
        for (const tg of entry.targets) {
          const { matched, actual } = await readAndCompareTarget(t, tg.target, tg.before);
          comparisons.push({ seq: entry.seq, target: tg.target, matched, before: tg.before, actual });
          if (!matched) entryAllMatched = false;
        }
        if (entryAllMatched) matchedSeqs.add(entry.seq);
        else differingSeqs.add(entry.seq);
      }
    }, { exclusive: true, what: tr('mkbw.replug.what') });

    // Remove matched entries; keep differing entries marked 'differs'. Never touch timeouts[kind] (WR15/C1).
    updateJournalList((list) => list
      .filter((e) => !matchedSeqs.has(e.seq))
      .map((e) => (differingSeqs.has(e.seq) ? { ...e, state: 'differs' as const } : e)));

    const checkedCount = comparisons.length;
    const stillDifferentCount = comparisons.filter((c) => !c.matched).length;
    const message = stillDifferentCount === 0
      ? tr('mkbw.replug.allMatched', { n: checkedCount })
      : tr('mkbw.replug.stillDiff', { k: stillDifferentCount });
    const res: ReplugCheckResult = { checkedCount, stillDifferentCount, comparisons, message };
    lastReplugCheck.value = res;

    // Writes resume automatically if the replug check cleared every blocking entry (§14.4.2, §14.11).
    if (!hasBlockingJournal.value) tryAutoResume();
    return res;
  }

  // ------------------------------------------------------------------ Write report (§14.16, F12)

  function buildWriteReport(now = new Date()): MkbwWriteReportResult {
    const t = device.transport;
    const base = t instanceof BaseTransport ? t : null;
    const rawBackup = getBaseline(device.activeProfile);
    let backupNoName: Omit<MkbwBackup, 'name'> | null = null;
    if (rawBackup) {
      const { name: _omitName, ...rest } = rawBackup;
      void _omitName;
      backupNoName = cloneJson(rest);
    }
    const stop = boardStop.value ? cloneJson(boardStop.value) : null;
    const log = [...writeLog.value];
    if (stop?.frames && !log.some((e) => e.t === stop.frames.t && e.target === stop.frames.target && e.result === stop.frames.result)) {
      log.push(sanitizeWriteLogRecord(stop.frames));
    }
    const identity = rawBackup
      ? cloneJson(rawBackup.identity)
      : (t && device.info && device.version
          ? buildBackupIdentity(t, probed.value?.layoutRowsHex ?? [])
          : null);

    const payload: MkbwWriteReportPayload = {
      schema: MKBW_REPORT_SCHEMA,
      buildVersion: appBuildVersion(),
      at: now.toISOString(),
      support: device.support ?? null,
      identity,
      stop,
      journal: sanitizeJournalForReport(journal.value),
      writeLog: log,
      backup: backupNoName,
      addressFailures: base ? [...base.addressFailures] : [],
    };
    const fileName = writeReportFileName(device.info?.boardIdHex ?? identity?.boardIdHex, now);
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    return { payload, fileName, json };
  }

  // ------------------------------------------------------------------ Register sync hooks (Phase A)

  sync.setGenericHooks({
    beforeBatch(t, mode) {
      if (mode === 'restore') return;
      if (!allGlobalChecksPass.value || hasBlockingJournal.value) {
        throw new WriteNotAllowedError();
      }
      if (t instanceof BaseTransport && !t.hasGenericGrant) {
        if (!writesEnabled.value && !hasValidStoredOptIn.value) {
          throw new WriteNotAllowedError();
        }
        // Let WritesDeniedError propagate directly to sync.ts Step 0 (KS1 rule 5, MW9-12: leaves 0 trace).
        t.grantGenericWrites(enabledWriteKinds.value);
        writesEnabled.value = true;
      }
    },
    async ensureBaseline(t, profile) {
      if (hasBaseline(profile)) return;
      const backup = await readProfileBackupFromTransport(t);
      storeBaselineForProfile(profile, backup);
    },
    journalStart,
    journalUpdate,
    journalRemove,
    recordWriteLog,
    onBoardStop,
    onTimeoutStop,
    onF4Stop,
    onBatchSuccess,
  });

  return {
    // State
    activeKbKey,
    activeNoSerial,
    writesEnabled,
    writesActive,
    boardStop,
    sessionStop,
    journal,
    blockingJournalEntries,
    hasBlockingJournal,
    blockingTargetCount,
    timeouts,
    storedOptIn,
    storedRulesVersion,
    hasValidStoredOptIn,
    noserialUncheckedCount,
    noserialUncheckedNotice,
    optInBackupTaken,
    optInBackup,
    enableError,
    baselineError,
    writeLog,
    lastReplugCheck,
    denyEntry,
    isNotReleased,
    globalChecks,
    allGlobalChecksPass,
    firstFailedGlobalCheck,
    featureChecks,
    enabledWriteKinds,
    canRetryAfterUpdate,
    // Actions
    canWriteKind,
    canWriteLightArea,
    canWriteLedArea,
    canWriteProfileName,
    isAdvancedKeyReadOnly,
    recordReadNoEcho,
    takeOptInBackup,
    rebackupProfile,
    probeFeatures,
    getBaseline,
    hasBaseline,
    enableWrites,
    disableWrites,
    dismissNoserialNotice,
    runReplugCheck,
    buildWriteReport,
    tryAutoResume,
    refresh: bump,
  };
});
