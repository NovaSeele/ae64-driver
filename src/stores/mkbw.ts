// MKB-W store: generic keyboard write eligibility (E1–E7 + per-feature facts read), per-keyboard storage
// records with strict validation & per-field D2 saves, page-lifetime memory map (F13), backups/baselines (§14.5),
// stops/timeouts with WR15/C1, persistent/noserial journal (§14.11, WR5, S2PB-4, S2PB-6), generic refusal
// reasons (§14.13 S2PB-3), write-log data (§14.16), and sync runner hooks.
// DESIGN MKB v6.23 §14.1–§14.16.
import { defineStore } from 'pinia';
import { computed, reactive, ref, shallowRef, watch } from 'vue';
import {
  BaseTransport, FAMILY, GENERIC_ROWS, HidTransport, LAYER_COUNT, LED_MATRIX_COLS, LED_MATRIX_ROWS,
  LED_RECORDS_PER_PACKET, PALETTE_SIZE, SAVE_GROUP, TransportTimeoutError,
  WRITE_DENYLIST, mmToUm,
} from '../protocol';
import type {
  AdvancedRecord, Ae64Transport, KeyPos, LedRecord, LightingBase, PaletteEntry, Performance, ProtocolVersion,
  SupportLevel, WriteDenyEntry,
} from '../protocol';
import { GenericIdentityChangedError, NoEchoError, WritesDeniedError } from '../protocol/client';
import { createGenericFacts, denylistMatch, failedAddressFor, formatFailedAddress, kindOf } from '../protocol/genericWrite';
import type { GenericFacts, RestoreSource, SwitchTargetTriple, WriteKind } from '../protocol/genericWrite';
import { serialReadable } from '../protocol/firmware';
import { FW_AXIS } from '../protocol/switches';
import { deviceLockName, holdsLock, locksAvailable } from '../protocol/tabLock';
import { le16, storedProfileName } from '../protocol/codec';
import { t as tr, vi as viMessages } from '../i18n/vi';
import type { MessageKey } from '../i18n/vi';
import { deniedDesc, deniedText } from '../lib/deniedText';
import { WRITE_KIND_KEY } from '../lib/writeKindLabel';
import { captureRawReply } from '../lib/rawCapture';
import {
  MkbwSentenceError, formatMessage, hasRawMessage, labelDescOf, msg, readErrorDesc, sentenceError,
} from '../lib/readErrorText';
import type { MessageDesc, StoredMessage } from '../lib/readErrorText';
import {
  buildPhase1, buildPhaseFrames, buildPhaseVerifyReads, buildPlanA, buildPlanB, buildRestoreSource, buildRgbSleep,
  compareAfterRestore, findNeverWrittenDesc, identityFromBackup, identityMismatch, isOtherModeEntry, journalBeforeUsable,
  normalizeBackupSource, normalizeJournalSource, otherModeTargetCounts, partitionJournalByMode, perfTuningEqual,
  precheckFile, pruneSourceLedPages, restoreLimitKey, settleAfterRestoreLedPages, validateBackupFile,
} from '../lib/mkbwRestore';
import { fitRestoreSource } from '../lib/genericFit';
import {
  SWITCH_RECORD_SCHEMA, mergeSwitchCells, parseSwitchRecord, restoreTriples, switchCellKey,
  withFirsts, withGot, withWrote,
} from '../lib/switchRecord';
import type { SwitchRC, SwitchRecordCells, SwitchRecordFile } from '../lib/switchRecord';
import type {
  JournalSourceContext, RestoreIdentity, RestoreJob, RestorePlanOptions, RestoreProfileData,
} from '../lib/mkbwRestore';
import { useToast } from '../components/ui/toast';
import { recoveryToastAction } from '../lib/mkbwRoute';
import { useDeviceStore } from './device';
import { useHistoryStore } from './history';
import {
  BackupModeChangedError, GenericSideEffectError, JournalSaveError, PermanentSyncError, ReportedError, disarmDevVerifyFail, useSyncStore,
} from './sync';
import type {
  BatchOutcome, DropSource, GenericBatchFailureInfo, GenericJobTarget, GenericJournalStart, GenericWriteLogRecord,
  SyncJob,
} from './sync';

// ------------------------------------------------------------------ Constants & types

export const MKBW_RECORD_PREFIX = 'ae64:mkbw:';
export const MKBW_BACKUP_PREFIX = 'ae64:mkbw-backup:';
export const MKBW_SWITCH_PREFIX = 'ae64:mkb-switch:';
export const MKBW_STORAGE_TEST_KEY = 'ae64:mkbw-storage-test';

export type SwitchRecordState = 'ok' | 'none' | 'unreadable';
export interface SwitchSpreadItem {
  row: number;
  col: number;
  before: Performance;
  now: Performance;
}
export const MKBW_BACKUP_SCHEMA = 'mkb-backup/1' as const;
export const MKBW_BACKUP_SCHEMA_V2 = 'mkb-backup/2' as const;
export type MkbwBackupSchema = typeof MKBW_BACKUP_SCHEMA | typeof MKBW_BACKUP_SCHEMA_V2;
const BACKUP_SCHEMA_VERSION_RE = /^mkb-backup\/(\d+)$/;

/** L2 / D50-1: distinguishes `mkb-backup/<n>` (n !== 1 && n !== 2) saved by another schema version from damaged/foreign JSON. */
function isOtherVersionBackupSchema(rawObj: unknown): boolean {
  if (!isPlainObject(rawObj) || typeof rawObj.schema !== 'string') return false;
  const match = BACKUP_SCHEMA_VERSION_RE.exec(rawObj.schema);
  if (match === null) return false;
  const n = Number(match[1]);
  return n !== 1 && n !== 2;
}
export const MKBW_BACKUP_FILE_MAX_BYTES = 1_048_576; // 1 MiB (verified >= 4x largest generic mock backup)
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

const ALL_WRITE_KIND_SET: ReadonlySet<WriteKind> = new Set(ALL_WRITE_KINDS);
const WRITE_KIND_SET: ReadonlySet<string> = new Set(ALL_WRITE_KINDS);
const PROFILE_KIND_SET: ReadonlySet<string> = new Set(PROFILE_WRITE_KINDS);
const JOURNAL_STATES: ReadonlySet<string> = new Set(['writing', 'stray', 'uncertain', 'differs']);
const JOURNAL_APPLIED: ReadonlySet<string> = new Set(['onCommit', 'atOnce']);
const LOG_RESULTS: ReadonlySet<string> = new Set(['ok', 'mismatch', 'timeout', 'noEcho', 'sideEffect', 'refused', 'unexpected']);

const RECORD_KEYS = [
  'v', 'rulesVersion', 'optIn', 'stop', 'journal', 'baselines', 'timeouts', 'noserialUnchecked', 'noserialOpen',
] as const;
const OPTIN_KEYS = ['at', 'build'] as const;
const STOP_KEYS = ['at', 'build', 'kind', 'reason', 'job', 'frames'] as const;
const STOP_JOB_KEYS = ['kind', 'targets'] as const;
const LOG_KEYS = ['t', 'kind', 'target', 'written', 'readBack', 'result'] as const;
const LOG_OPTIONAL_KEYS = ['settleReads'] as const;
const JOURNAL_KEYS = ['id', 'profile', 'kind', 'applied', 'targets', 'state'] as const;
const JOURNAL_OPTIONAL_KEYS = ['mode'] as const;
const JOURNAL_ID_RE = /^[^:\s]+:[1-9]\d*$/;
const TARGET_KEYS = ['target', 'before'] as const;
const TIMEOUT_KEYS = ['build', 'count'] as const;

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
  /** DESIGN v6.36 §14.14 (V36-1): one banner reason each (§14.18). */
  kind: 'timeout' | 'f4' | 'refused' | 'storage' | 'unexpected';
  reason: string;
}

export type JournalState = 'writing' | 'stray' | 'uncertain' | 'differs';

export interface MkbwJournalEntry {
  /** Unique across pages: `"<conn>:<n>"` (DESIGN v6.15 §14.11 V14-1). */
  id: string;
  profile: number | null;
  kind: WriteKind;
  applied: 'onCommit' | 'atOnce';
  targets: readonly GenericJobTarget[];
  state: JournalState;
  /** System mode (`02 04 01`, 0–255), only on kind `'keymap'` when the batch's guard read it (DESIGN v6.50 §14.11.1). */
  mode?: number;
}

/** Per-keyboard stored record under `ae64:mkbw:<key>` (DESIGN v6.20 §14.4.2, v6.50 M3-3; `v: 2` iff an entry has `mode`). */
export interface MkbwRecord {
  v: 1 | 2;
  rulesVersion: number;
  optIn: MkbwOptIn | null;
  stop: MkbwStopRecord | null;
  journal: MkbwJournalEntry[];
  baselines: Record<number, string>;
  timeouts: Partial<Record<WriteKind, MkbwTimeoutCount>>;
  /** WR5, S2F-R2: per-connection unchecked target counts (values >= 1); `{}` unless noserial. */
  noserialUnchecked: Record<string, number>;
  /** WR5, S2PB-6: per-connection live open target counts; `{}` unless noserial. */
  noserialOpen: Record<string, number>;
}

/** Diagnostic info for a stored record that cannot be read (DESIGN v6.14 §14.4.3 S2PB-5). */
export interface MkbwUnreadableRecord {
  kind: 'newerVersion' | 'corrupt';
  why: string;
  bytes: number;
  raw: string;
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
  schema: MkbwBackupSchema;
  buildVersion: string;
  at: string;
  identity: MkbwBackupIdentity;
  global: {
    rgbSleep: number | null;
    profileCount: number;
    activeProfile: number;
    /** System mode (`02 04 01`, 0–255); present iff `schema === 'mkb-backup/2'` (DESIGN v6.50 D50-1). */
    systemMode?: number;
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
  /** v6.37 §14.16 (V37-1): session stop of this connection (`at` + `kind` only, never `reason`), or `null`. */
  sessionStop: { at: string; kind: MkbwSessionStop['kind'] } | null;
  journal: MkbwJournalEntry[];
  writeLog: GenericWriteLogRecord[];
  backup: Omit<MkbwBackup, 'name'> | null;
  addressFailures: string[];
  /** Present when the stored record could not be read (§14.4.3 S2PB-5): byte count + failing rule only, never raw text. */
  storedRecord?: { bytes: number; why: string };
}

export interface MkbwWriteReportResult {
  payload: MkbwWriteReportPayload;
  fileName: string;
  json: string;
}

export interface ReplugTargetComparison {
  id: string;
  target: string;
  matched: boolean;
  before: unknown;
  actual: unknown;
  /** v6.47e (P3A-7): the target cannot exist on this board (an LED page at or past a count this connection knows). */
  gone?: boolean;
}

export interface ReplugCheckResult {
  checkedCount: number;
  stillDifferentCount: number;
  comparisons: ReplugTargetComparison[];
  message: string;
  profile: number | null;
  failed: boolean;
  error?: string;
  /** v6.47e (P3A-7): how many checked targets cannot exist on this board (`gone`); absent means 0. */
  goneCount?: number;
  /** v6.48n N4 (b): how many matched onCommit targets were written on this connection and kept as not proven; absent means 0. */
  notProvenCount?: number;
  /** v6.50 §14.11.1: how many distinct targets belonged to another system mode and were skipped; absent means 0. */
  otherModeCount?: number;
}

export interface EnableWritesResult {
  ok: boolean;
  reason?: string;
  denied?: WriteDenyEntry;
}

export interface RestoreResult {
  ok: boolean;
  message: string;
}

/**
 * Builds a `RestoreResult` whose `message` getter follows locale switches (DESIGN v6.49b F-V649b-2).
 * If any part recursively contains a frozen `{ raw }` string, freezes the whole message at creation time
 * so a language switch can never produce a two-language sentence. Keeps only `{ ok, message }` as enumerable keys.
 */
export function restoreResultOf(ok: boolean, ...parts: StoredMessage[]): RestoreResult {
  if (parts.length === 0) return { ok, message: '' };
  if (parts.some(hasRawMessage)) {
    return { ok, message: parts.map(formatMessage).filter(Boolean).join(' ') };
  }
  return {
    ok,
    get message() {
      return parts.map(formatMessage).filter(Boolean).join(' ');
    },
  };
}

function keepFail(m: StoredMessage): { ok: false; reason: string } {
  if (hasRawMessage(m)) return { ok: false, reason: formatMessage(m) };
  return {
    ok: false,
    get reason() {
      return formatMessage(m);
    },
  };
}

// ------------------------------------------------------------------ Pure helpers

const pad2 = (n: number): string => String(n).padStart(2, '0');
const hex2 = (b: number): string => (b & 0xff).toString(16).padStart(2, '0');
const bytesToHex = (bytes: ArrayLike<number>, maxLen?: number): string => {
  const len = maxLen !== undefined ? Math.min(bytes.length, maxLen) : bytes.length;
  return Array.from({ length: len }, (_, i) => hex2(bytes[i])).join(' ');
};

const LAYOUT_ROW_HEX_RE = /^(?:[0-9a-fA-F]{2} ){62}[0-9a-fA-F]{2}$/;
/** F-G-5(c): layout row capture must be at least 63 bytes starting with `03 05 <row>`. */
const isValidLayoutRowBytes = (raw: Uint8Array, row: number): boolean => (
  raw.length >= 63 && raw[0] === FAMILY.LAYOUT && raw[1] === 0x05 && raw[2] === row
);
/** F-G-5(c): true only when all 6 layout rows are 63 space-separated hex bytes matching `03 05 00`..`03 05 05`. */
const hasValidLayoutRows = (rows: readonly string[]): boolean => (
  rows.length === GENERIC_ROWS.length
  && rows.every((hex, r) => LAYOUT_ROW_HEX_RE.test(hex) && hex.toLowerCase().startsWith(`03 05 ${hex2(r)} `))
);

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
  return `everdriver-backup-${board}-p${profileIndex + 1}-${date}-${time}.json`;
}

export function writeReportFileName(boardIdHex: string | null | undefined, now = new Date()): string {
  const board = (boardIdHex || 'unknown').toLowerCase().replace(/[^0-9a-z_-]/g, '') || 'unknown';
  const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  return `everdriver-write-report-${board}-${date}-${time}.json`;
}

function emptyRecord(): MkbwRecord {
  return {
    v: 1,
    // DESIGN v6.49 P5: record keeps v:1 shape identical to prior empty records; r149 never reads rulesVersion/optIn.
    rulesVersion: 0,
    optIn: null,
    stop: null,
    journal: [],
    baselines: {},
    timeouts: {},
    noserialUnchecked: {},
    noserialOpen: {},
  };
}

function cloneJson<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** Canonical distinct target key `(entry.profile, target)` (DESIGN v6.48m M2). */
function journalTargetKey(profile: number | null, target: string): string {
  return `${profile ?? 'global'}:${target}`;
}

/** DESIGN v6.48m M2: counts distinct `(entry.profile, target)` pairs across open journal entries. */
function countOpenTargets(entries: readonly MkbwJournalEntry[]): number {
  const seen = new Set<string>();
  let emptyEntries = 0;
  for (const e of entries) {
    if (e.targets.length === 0) {
      emptyEntries++;
      continue;
    }
    for (const tg of e.targets) seen.add(journalTargetKey(e.profile, tg.target));
  }
  return seen.size + emptyEntries;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkExactKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): string | null {
  const allowedSet = new Set([...required, ...optional]);
  for (const k of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return `missing-field:${k}`;
  }
  for (const k of Object.keys(obj)) {
    if (!allowedSet.has(k)) return `unknown-field:${k}`;
  }
  return null;
}

function isSettleReads(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 3;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isByte(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xff;
}

/** DESIGN v6.50 §14.11.1 (M3-3): record version is 2 iff any journal entry carries `mode`, else 1. */
function recordVersionFor(entries: readonly MkbwJournalEntry[]): 1 | 2 {
  return entries.some((e) => e.mode !== undefined) ? 2 : 1;
}

function modeNameDesc(mode: number): MessageDesc | string {
  if (mode === 0) return msg('settings.systemModeWin');
  if (mode === 1) return msg('settings.systemModeMac');
  return String(mode);
}

function otherModeMessages(entries: readonly MkbwJournalEntry[]): StoredMessage[] {
  return otherModeTargetCounts(entries).map(({ mode, count }) => (
    msg('mkbw.replug.otherMode', { k: count, mode: modeNameDesc(mode) })
  ));
}

/** Internal error raised by `readRestoreProfile` when `02 04 01` differs from the restore's mode M (DESIGN v6.50 §14.12.1). */
class RestoreModeChangedError extends Error {
  constructor(readonly newMode: number) {
    super(`restore mode changed to ${newMode}`);
    this.name = 'RestoreModeChangedError';
  }
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function validateTargets(v: unknown): string | null {
  if (!Array.isArray(v)) return 'bad-targets';
  for (const item of v) {
    if (!isPlainObject(item)) return 'bad-target-item';
    const keyErr = checkExactKeys(item, TARGET_KEYS);
    if (keyErr) return `target:${keyErr}`;
    if (typeof item.target !== 'string') return 'bad-target-name';
  }
  return null;
}

function validateWriteLogRecord(v: unknown): string | null {
  if (!isPlainObject(v)) return 'bad-frames';
  const keyErr = checkExactKeys(v, LOG_KEYS, LOG_OPTIONAL_KEYS);
  if (keyErr) return `frames:${keyErr}`;
  if (typeof v.t !== 'number' || !Number.isFinite(v.t)) return 'bad-frames-t';
  if (typeof v.kind !== 'string' || !WRITE_KIND_SET.has(v.kind)) return 'bad-frames-kind';
  if (typeof v.target !== 'string') return 'bad-frames-target';
  if (!isStringArray(v.written)) return 'bad-frames-written';
  if (!isStringArray(v.readBack)) return 'bad-frames-readBack';
  if (typeof v.result !== 'string' || !LOG_RESULTS.has(v.result)) return 'bad-frames-result';
  if (Object.prototype.hasOwnProperty.call(v, 'settleReads') && !isSettleReads(v.settleReads)) {
    return 'bad-frames-settleReads';
  }
  return null;
}

function validateStopRecord(v: unknown): string | null {
  if (!isPlainObject(v)) return 'bad-stop';
  const keyErr = checkExactKeys(v, STOP_KEYS);
  if (keyErr) return `stop:${keyErr}`;
  if (typeof v.at !== 'string' || typeof v.build !== 'string' || v.kind !== 'board' || typeof v.reason !== 'string') {
    return 'bad-stop-fields';
  }
  if (!isPlainObject(v.job)) return 'bad-stop-job';
  const jobErr = checkExactKeys(v.job, STOP_JOB_KEYS);
  if (jobErr) return `stop.job:${jobErr}`;
  if (typeof v.job.kind !== 'string' || !WRITE_KIND_SET.has(v.job.kind)) return 'bad-stop-job-kind';
  const tErr = validateTargets(v.job.targets);
  if (tErr) return `stop.job:${tErr}`;
  const fErr = validateWriteLogRecord(v.frames);
  if (fErr) return `stop.${fErr}`;
  return null;
}

function validateJournalEntry(v: unknown): string | null {
  if (!isPlainObject(v)) return 'bad-journal-entry';
  const keyErr = checkExactKeys(v, JOURNAL_KEYS, JOURNAL_OPTIONAL_KEYS);
  if (keyErr) return `journal:${keyErr}`;
  if (typeof v.id !== 'string' || !JOURNAL_ID_RE.test(v.id)) return 'bad-journal-id';
  if (v.profile !== null && !isNonNegInt(v.profile)) return 'bad-journal-profile';
  if (typeof v.kind !== 'string' || !WRITE_KIND_SET.has(v.kind)) return 'bad-journal-kind';
  if (typeof v.applied !== 'string' || !JOURNAL_APPLIED.has(v.applied)) return 'bad-journal-applied';
  const tErr = validateTargets(v.targets);
  if (tErr) return `journal:${tErr}`;
  if (typeof v.state !== 'string' || !JOURNAL_STATES.has(v.state)) return 'bad-journal-state';
  if (Object.prototype.hasOwnProperty.call(v, 'mode')) {
    if (v.kind !== 'keymap' || !isByte(v.mode)) return 'bad-journal-mode';
  }
  return null;
}

type ParseRecordResult =
  | { ok: true; record: MkbwRecord }
  | { ok: false; error: MkbwUnreadableRecord };

/** Strict parser for `ae64:mkbw:<key>` (DESIGN v6.14 §14.4.2, §14.4.3 S2PB-5, v6.50 M3-3). Never casts; rejects unknown/missing fields. */
function parseStoredRecord(raw: string): ParseRecordResult {
  const bytes = new TextEncoder().encode(raw).length;
  const fail = (kind: 'newerVersion' | 'corrupt', why: string): ParseRecordResult => ({
    ok: false,
    error: { kind, why, bytes, raw },
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail('corrupt', 'json-parse');
  }
  if (!isPlainObject(parsed)) return fail('corrupt', 'not-object');
  if (typeof parsed.v !== 'number' || !Number.isInteger(parsed.v)) return fail('corrupt', 'bad-version');
  if (parsed.v > 2) return fail('newerVersion', `newer-version:${parsed.v}`);
  if (parsed.v !== 1 && parsed.v !== 2) return fail('corrupt', `bad-version:${parsed.v}`);
  const recordVersion: 1 | 2 = parsed.v;

  const topKeyErr = checkExactKeys(parsed, RECORD_KEYS);
  if (topKeyErr) return fail('corrupt', topKeyErr);

  if (!isNonNegInt(parsed.rulesVersion)) return fail('corrupt', 'bad-rulesVersion');

  let optIn: MkbwOptIn | null = null;
  if (parsed.optIn !== null) {
    if (!isPlainObject(parsed.optIn)) return fail('corrupt', 'bad-optIn');
    const optErr = checkExactKeys(parsed.optIn, OPTIN_KEYS);
    if (optErr) return fail('corrupt', `optIn:${optErr}`);
    if (typeof parsed.optIn.at !== 'string' || typeof parsed.optIn.build !== 'string') return fail('corrupt', 'bad-optIn-fields');
    optIn = { at: parsed.optIn.at, build: parsed.optIn.build };
  }

  let stop: MkbwStopRecord | null = null;
  if (parsed.stop !== null) {
    const stopErr = validateStopRecord(parsed.stop);
    if (stopErr) return fail('corrupt', stopErr);
    stop = cloneJson(parsed.stop) as unknown as MkbwStopRecord;
  }

  if (!Array.isArray(parsed.journal)) return fail('corrupt', 'bad-journal');
  const journal: MkbwJournalEntry[] = [];
  for (const item of parsed.journal) {
    const jErr = validateJournalEntry(item);
    if (jErr) return fail('corrupt', jErr);
    journal.push(cloneJson(item) as unknown as MkbwJournalEntry);
  }
  const hasModeEntry = journal.some((e) => e.mode !== undefined);
  if (recordVersion === 1 && hasModeEntry) return fail('corrupt', 'v1-mode-entry');
  if (recordVersion === 2 && !hasModeEntry) return fail('corrupt', 'v2-no-mode-entry');

  if (!isPlainObject(parsed.baselines)) return fail('corrupt', 'bad-baselines');
  const baselines: Record<number, string> = {};
  for (const [k, v] of Object.entries(parsed.baselines)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || String(idx) !== k || typeof v !== 'string') {
      return fail('corrupt', 'bad-baselines-entry');
    }
    baselines[idx] = v;
  }

  if (!isPlainObject(parsed.timeouts)) return fail('corrupt', 'bad-timeouts');
  const timeouts: Partial<Record<WriteKind, MkbwTimeoutCount>> = {};
  for (const [k, v] of Object.entries(parsed.timeouts)) {
    if (!WRITE_KIND_SET.has(k) || !isPlainObject(v)) return fail('corrupt', 'bad-timeouts-entry');
    const tErr = checkExactKeys(v, TIMEOUT_KEYS);
    if (tErr) return fail('corrupt', `timeouts:${tErr}`);
    if (typeof v.build !== 'string' || !isNonNegInt(v.count)) return fail('corrupt', 'bad-timeouts-fields');
    timeouts[k as WriteKind] = { build: v.build, count: v.count };
  }

  // S2F-R2 (§14.4.2): noserialUnchecked is `{ [conn]: number }` with integer values >= 1; a number in this field fails E7.
  if (!isPlainObject(parsed.noserialUnchecked)) return fail('corrupt', 'bad-noserialUnchecked');
  const noserialUnchecked: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed.noserialUnchecked)) {
    if (!k || typeof v !== 'number' || !Number.isInteger(v) || v < 1) return fail('corrupt', 'bad-noserialUnchecked-entry');
    noserialUnchecked[k] = v;
  }

  if (!isPlainObject(parsed.noserialOpen)) return fail('corrupt', 'bad-noserialOpen');
  const noserialOpen: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed.noserialOpen)) {
    if (!k || !isNonNegInt(v)) return fail('corrupt', 'bad-noserialOpen-entry');
    noserialOpen[k] = v;
  }

  return {
    ok: true,
    record: {
      v: recordVersion,
      rulesVersion: parsed.rulesVersion,
      optIn,
      stop,
      journal,
      baselines,
      timeouts,
      noserialUnchecked,
      noserialOpen,
    },
  };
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
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
    ...(isSettleReads(entry.settleReads) ? { settleReads: entry.settleReads } : {}),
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

/**
 * `deepIsOurs`: this app set the key's present travel. A shorter switch set in one profile leaves the other profiles'
 * distances beyond the travel; that must not turn Travel off there, or nothing could lower them.
 */
function perfValidForFeature(p: Performance, deepIsOurs: boolean): boolean {
  const range = p.axisRangeMax;
  if (range < FW_AXIS.rangeMin || range > FW_AXIS.rangeMax) return false;
  const dists = [
    p.normalPress, p.normalRelease, p.rtFirstTouch, p.rtPress, p.rtRelease, p.pressDeadStroke, p.releaseDeadStroke,
  ];
  return dists.every((d) => Number.isFinite(d) && d >= 0 && (deepIsOurs || mmToUm(d) <= range));
}

// ------------------------------------------------------------------ Storage I/O

type InspectRecordResult =
  | { status: 'missing' }
  | { status: 'ok'; record: MkbwRecord }
  | { status: 'unreadable'; error: MkbwUnreadableRecord }
  | { status: 'ioError' };

function inspectStoredRecord(kbKey: string): InspectRecordResult {
  let raw: string | null;
  try {
    raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  } catch {
    return { status: 'ioError' };
  }
  if (raw === null) return { status: 'missing' };
  const parsed = parseStoredRecord(raw);
  if (!parsed.ok) return { status: 'unreadable', error: parsed.error };
  return { status: 'ok', record: parsed.record };
}

function writeStoredRecord(kbKey: string, rec: MkbwRecord): boolean {
  const toWrite: MkbwRecord = { ...rec, v: recordVersionFor(rec.journal) };
  try {
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(toWrite));
    return true;
  } catch {
    return false;
  }
}

type InspectSwitchRecordResult =
  | { status: 'missing' }
  | { status: 'ok'; file: SwitchRecordFile }
  | { status: 'unreadable' }
  | { status: 'ioError' };

function inspectSwitchRecord(kbKey: string): InspectSwitchRecordResult {
  let raw: string | null;
  try {
    raw = localStorage.getItem(`${MKBW_SWITCH_PREFIX}${kbKey}`);
  } catch {
    return { status: 'ioError' };
  }
  if (raw === null) return { status: 'missing' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unreadable' };
  }
  const file = parseSwitchRecord(parsed);
  if (!file) return { status: 'unreadable' };
  return { status: 'ok', file };
}

function writeSwitchRecord(kbKey: string, cells: SwitchRecordCells): boolean {
  const file: SwitchRecordFile = { schema: SWITCH_RECORD_SCHEMA, cells };
  try {
    localStorage.setItem(`${MKBW_SWITCH_PREFIX}${kbKey}`, JSON.stringify(file));
    return true;
  } catch {
    return false;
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

let connIdCounter = 0;
function randomConnId(): string {
  connIdCounter++;
  return `c-${Date.now().toString(36)}-${connIdCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** V14-1 (§14.4.2): union of page-map journal and stored journal by unique `"<conn>:<n>"` id (map entries stay; missing stored entries are added). */
function unionJournalEntries(memList: readonly MkbwJournalEntry[], storedList: readonly MkbwJournalEntry[]): MkbwJournalEntry[] {
  const out = [...memList];
  const seen = new Set(memList.map((e) => e.id));
  for (const s of storedList) {
    if (!seen.has(s.id)) {
      out.push(cloneJson(s));
      seen.add(s.id);
    }
  }
  return out;
}

// ------------------------------------------------------------------ Internal per-connection state types

interface PendingDiscardState {
  expectedRaw: string;
  armedAtConnection: number;
  vendorId: number;
  productId: number;
  hidDevice: HIDDevice | null;
  unplugged: boolean;
  detachListener: (() => void) | null;
}

interface PendingRetryState {
  armedAtConnection: number;
  vendorId: number;
  productId: number;
  hidDevice: HIDDevice | null;
  unplugged: boolean;
  /** Connection number on which the post-click unplug + reconnect completed, or null while still waiting. */
  repluggedConnection: number | null;
  detachListener: (() => void) | null;
}

type NoserialOp =
  | { type: 'fold'; entries: Record<string, number> }
  | { type: 'finalize'; connId: string; count: number }
  | { type: 'dismiss'; shown: Record<string, number> };

/**
 * Replays one `noserial` operation in-place onto `rec` (DESIGN v6.20–v6.21 §14.4.2, §14.4.3 S2F-R2).
 * Kills MWR5-4..MWR5-8: never writes an absolute total, takes max on fold, removes only shown ids with stored <= shown.
 */
function applyNoserialOp(rec: MkbwRecord, op: NoserialOp, storageReadable = true): void {
  switch (op.type) {
    case 'fold': {
      for (const [cid, seen] of Object.entries(op.entries)) {
        const storedOpen = rec.noserialOpen[cid];
        if (storedOpen === undefined && storageReadable) continue;
        const prevUnchecked = rec.noserialUnchecked[cid] ?? 0;
        const next = Math.max(prevUnchecked, storedOpen ?? 0, seen);
        if (next >= 1) rec.noserialUnchecked[cid] = next;
        delete rec.noserialOpen[cid];
      }
      break;
    }
    case 'finalize': {
      if (op.count >= 1) rec.noserialUnchecked[op.connId] = op.count;
      else delete rec.noserialUnchecked[op.connId];
      delete rec.noserialOpen[op.connId];
      break;
    }
    case 'dismiss': {
      for (const [cid, shownVal] of Object.entries(op.shown)) {
        const cur = rec.noserialUnchecked[cid];
        if (cur !== undefined && cur <= shownVal) {
          delete rec.noserialUnchecked[cid];
        }
      }
      break;
    }
  }
}

function sumNoserialMap(map: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const v of Object.values(map)) total += v;
  return total;
}

interface PageMemoryEntry {
  stop: MkbwStopRecord | null;
  /** In-session descriptor matching `stop` by `(at, build, reason)` for reactive locale switching; never persisted (r148 compat). */
  stopReasonMsg?: { at: string; build: string; reason: string; msg: MessageDesc } | null;
  journal: MkbwJournalEntry[];
  timeouts: Partial<Record<WriteKind, MkbwTimeoutCount>>;
  noserialOpen: Record<string, number>;
  /** Ordered unsaved `noserial` operations (fold / finalize / dismiss) replayed on the stored record (S2F-R2). */
  noserialOps: NoserialOp[];
  /** True when a non-op save failed (`stop`, `timeouts`, `journal`, live `noserialOpen`). */
  metaDirty: boolean;
  /** Unsaved switch record cells when a later save (`saveSwitchGot` / `recordSwitchSpread`) failed (SWL-2). */
  switchCells: SwitchRecordCells;
  /** True when `switchCells` holds unsaved changes for `ae64:mkb-switch:<kbKey>` (SWL-2). */
  switchDirty: boolean;
  /** True when any page-lifetime map change has not yet reached `localStorage` (`metaDirty || noserialOps.length > 0 || switchDirty`; F13, T5). */
  dirty: boolean;
  /** S2PB-5 / V14-2: pending discard armed on a corrupt record; applied only after a WebHID `disconnect` event + next connection. */
  pendingDiscard: PendingDiscardState | null;
  /** S2F-5: pending "Thử ghi lại" after a board stop on a newer build; unlocked only after a post-click WebHID `disconnect` + next connection. */
  pendingRetry: PendingRetryState | null;
}

/** Connection-wide facts read once on this connection (§14.3.1, §14.13). */
interface ConnFacts {
  rgbSleepAnswered: boolean;
  profileNamesRead: Set<number>;
  layoutRowsHex: string[];
}

/** Profile-scoped facts belonging to the profile they were read in (§14.3.1 D1). */
interface ProfileFacts {
  profile: number;
  lightingTruncated: boolean;
  writableLightAreas: Set<number>;
  writableMatrixAreas: Set<number>;
  keymapMissing: boolean;
  perfMissing: boolean;
  perfRangeBad: boolean;
  advMissing: boolean;
  readOnlyAdvancedKeys: Set<string>;
  /** `04 01` of every key as read by this facts read, by "row,col" (v6.47: a source of WR11 `perf:r,c` befores). */
  perfByCell: Map<string, Performance>;
  /** v6.47c (P3A-5): the ledger's sequence counter when this facts read started; `applyFacts` overwrites only older entries. */
  ledgerSeqAtStart: number;
}

/** v6.47c (P3A-4): taken by a page store before it sends a read; a note carrying an older connection or epoch is ignored. */
export interface ReadMark {
  readonly conn: number;
  readonly epoch: number;
}

// ------------------------------------------------------------------ Store

export const useMkbwStore = defineStore('mkbw', () => {
  const device = useDeviceStore();
  const sync = useSyncStore();

  /** Page-lifetime map (§14.4.3, F13): consulted BEFORE localStorage; survives reconnects in the same page. */
  const pageMap = new Map<string, PageMemoryEntry>();

  let backupSeq = 0;
  let boundConnection = -1;
  let wasConnectedGeneric = false;
  let activeConnId = '';
  let connEntrySeq = 0;
  let connNoserialHadOpen = false;
  let factsReadSeq = 0;
  let pendingFactsRead: Promise<void> | null = null;
  let pendingLaterSaveFailed = false;
  let replugCheckSeq = 0;
  const activeReplugChecks = new Set<number>();
  let restoreSeq = 0;
  let switchOpSeq = 0;
  /** Active restore session guard (DESIGN v6.44b §14.12 V44-4): every gate holds ONLY while this session is current. */
  const activeRestore = shallowRef<{ token: number; conn: number; transport: Ae64Transport } | null>(null);
  const restoreRunning = computed<boolean>(() => {
    const cur = activeRestore.value;
    return cur !== null
      && device.connection === cur.conn
      && device.transport === cur.transport
      && device.connected;
  });
  /** Active generic switch-change operation guard (SWL-2): session-scoped like `activeRestore`. */
  const activeSwitchOp = shallowRef<{ token: number; conn: number; transport: Ae64Transport } | null>(null);
  const switchOpRunning = computed<boolean>(() => {
    const cur = activeSwitchOp.value;
    return cur !== null
      && device.connection === cur.conn
      && device.transport === cur.transport
      && device.connected;
  });

  /** Claims the session-scoped switch-operation flag synchronously, or returns `null` if busy / disconnected. */
  function beginSwitchOp(): (() => void) | null {
    if (restoreRunning.value || switchOpRunning.value) return null;
    const t = device.transport;
    if (!device.connected || device.support !== 'generic' || !(t instanceof BaseTransport)) return null;
    const token = ++switchOpSeq;
    activeSwitchOp.value = { token, conn: device.connection, transport: t };
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (activeSwitchOp.value?.token === token) activeSwitchOp.value = null;
    };
  }
  /** Connection-wide W5 non-zero open modes observed on this connection (for `precheckFile`). */
  const connOpenModes = new Map<number, number>();
  /**
   * v6.47b (P3A-1): the latest `04 01` of each key on this connection, by "profile:row,col", whoever read it
   * (the facts read, the Travel store, the advanced store). Cleared on each connection and when a restore moves the epoch.
   */
  const perfLedger = new Map<string, { seq: number; perf: Performance }>();
  const perfLedgerRev = ref(0);
  /** v6.47c (P3A-5): one counter for every ledger note, so a later read wins over an older facts read. */
  let ledgerSeq = 0;
  /**
   * v6.47b (P3A-1), v6.47e (P3A-6): +1 once per restore that sent at least one write frame (see `restoreEpochMoved`).
   * The generic page stores watch it and forget every board record they hold (and mark themselves stale), so no record
   * from before the restore serves as a before.
   */
  const restoreEpoch = ref(0);
  /**
   * v6.47d: whether the running restore has moved `restoreEpoch` already. It moves once per restore: right after the
   * restore's last write and before its final page reload (`followRestoredProfile`), or in the slot's `finally` when the
   * restore ends before that. Moving it after the reload would make each store drop the reload it has just started.
   */
  let restoreEpochMoved = false;
  /**
   * v6.47e (P3A-6): write frames the running restore has sent (counted as they leave the transport). The epoch moves
   * only for a restore that sent at least one; a restore that wrote nothing changed no record.
   */
  let restoreWriteFrames = 0;
  /**
   * v6.47e (P3A-7): journal entries of this connection whose last replug check found a target that cannot exist on
   * this board, and no target that differs. Keep drops them like `'differs'` entries. Connection-scoped, never stored.
   */
  const goneJournalIds = shallowRef<ReadonlySet<string>>(new Set());
  /**
   * v6.50 (§14.11.1, D50-5): journal entries of this connection whose last replug check skipped them as other-mode,
   * or that carry a `mode` when `02 04 01` was not answered. Keep drops them like `goneJournalIds`. Cleared on
   * reconnect and whenever `device.keyboardMode` changes.
   */
  const otherModeJournalIds = shallowRef<ReadonlySet<string>>(new Set());
  let suppressModeWatchClear = false;
  let suppressModeWatchCheck = false;
  /**
   * v6.48f (F1): journal entry ids started by the running batch on this page. Added by `journalStart`,
   * removed by `journalUpdate` / `journalRemove`, and emptied by `onBatchEnd` and connection change.
   */
  const liveJournalIds = shallowRef<ReadonlySet<string>>(new Set());
  function addLiveJournalId(id: string): void {
    const next = new Set(liveJournalIds.value);
    next.add(id);
    liveJournalIds.value = next;
  }
  function removeLiveJournalId(id: string): void {
    if (!liveJournalIds.value.has(id)) return;
    const next = new Set(liveJournalIds.value);
    next.delete(id);
    liveJournalIds.value = next;
  }
  function clearLiveJournalIds(): void {
    if (liveJournalIds.value.size > 0) liveJournalIds.value = new Set();
  }
  /** v6.48 / F-G-4: the running restore's phase key (`step`), translated reactively so the card follows locale changes. */
  const restoreStep = shallowRef<{ key: MessageKey } | null>(null);
  /** v6.48 (§14.12): the label of the restore phase that runs, the same text a stop names; null when no restore runs. */
  const restorePhase = computed<string | null>(() => (restoreStep.value ? tr(restoreStep.value.key) : null));
  function moveRestoreEpoch(): void {
    restoreEpochMoved = true;
    perfLedger.clear();
    perfLedgerRev.value++;
    restoreEpoch.value++;
  }

  const activeKbKey = ref<string | null>(null);
  const activeNoSerial = ref(false);
  const reportedProfileCount = ref<number | null>(null);
  const writesEnabled = ref(false);
  // F-G-4: store message descriptors so rendered error/stop strings re-translate on locale switch; writable computeds preserve consumer API.
  type StoredSessionStop = Omit<MkbwSessionStop, 'reason'> & { reasonMsg: StoredMessage };
  const sessionStopRaw = ref<StoredSessionStop | null>(null);
  const sessionStop = computed<MkbwSessionStop | null>({
    get: () => {
      const s = sessionStopRaw.value;
      return s ? { at: s.at, kind: s.kind, reason: formatMessage(s.reasonMsg) } : null;
    },
    set: (v) => {
      sessionStopRaw.value = v === null ? null : { at: v.at, kind: v.kind, reasonMsg: { raw: v.reason } };
    },
  });
  const enableErrorMsg = ref<StoredMessage | null>(null);
  const baselineErrorMsg = ref<StoredMessage | null>(null);
  // F-G-8: scope factsReadError to the profile whose read failed so leaving that profile hides its error.
  const factsReadErrorEntry = ref<{ profile: number; msg: StoredMessage } | null>(null);
  function setFactsReadError(profile: number, m: StoredMessage): void {
    factsReadErrorEntry.value = { profile, msg: m };
  }
  function hasFactsReadErrorFor(profile: number): boolean {
    return factsReadErrorEntry.value !== null && factsReadErrorEntry.value.profile === profile;
  }
  const backupReplacedNoticeMsg = ref<StoredMessage | null>(null);
  const msgComputed = (src: typeof enableErrorMsg) => computed<string | null>({
    get: () => (src.value ? formatMessage(src.value) : null),
    set: (v) => { src.value = v === null ? null : { raw: v }; },
  });
  const enableError = msgComputed(enableErrorMsg);
  const baselineError = msgComputed(baselineErrorMsg);
  const factsReadError = computed<string | null>({
    get: () => {
      const entry = factsReadErrorEntry.value;
      return entry !== null && entry.profile === device.activeProfile ? formatMessage(entry.msg) : null;
    },
    set: (v) => {
      factsReadErrorEntry.value = v === null ? null : { profile: device.activeProfile, msg: { raw: v } };
    },
  });
  const backupReplacedNotice = msgComputed(backupReplacedNoticeMsg);
  const isStopSaveFailedError = (): boolean => {
    const m = enableErrorMsg.value;
    return m !== null && ('raw' in m ? m.raw === tr('mkbw.storage.stopSaveFailed') : m.key === 'mkbw.storage.stopSaveFailed');
  };
  /** DESIGN v6.49 P3: pending (queued or running) auto-on, case-3, or retryFactsRead tasks keyed by token. */
  const pendingBackupReads = shallowRef<ReadonlyMap<number, { conn: number; profile: number }>>(new Map());
  let backupReadTokenSeq = 0;
  function beginBackupRead(conn: number, profile: number): number {
    const token = ++backupReadTokenSeq;
    const next = new Map(pendingBackupReads.value);
    next.set(token, { conn, profile });
    pendingBackupReads.value = next;
    return token;
  }
  function endBackupRead(token: number): void {
    if (!pendingBackupReads.value.has(token)) return;
    const next = new Map(pendingBackupReads.value);
    next.delete(token);
    pendingBackupReads.value = next;
  }
  async function withBackupRead<T>(conn: number, profile: number, fn: () => Promise<T>): Promise<T> {
    const token = beginBackupRead(conn, profile);
    try {
      return await fn();
    } finally {
      endBackupRead(token);
    }
  }
  const writeLog = shallowRef<GenericWriteLogRecord[]>([]);
  const connFacts = shallowRef<ConnFacts | null>(null);
  const profileFacts = shallowRef<ProfileFacts | null>(null);
  type StoredReplugCheck =
    | { kind: 'raw'; value: ReplugCheckResult }
    | { kind: 'msg'; base: Omit<ReplugCheckResult, 'message' | 'error'>; messageParts: StoredMessage[]; errorMsg?: StoredMessage };
  const lastReplugCheckRaw = shallowRef<StoredReplugCheck | null>(null);
  const lastReplugCheck = computed<ReplugCheckResult | null>({
    get: () => {
      const s = lastReplugCheckRaw.value;
      if (!s) return null;
      if (s.kind === 'raw') return s.value;
      return {
        ...s.base,
        message: s.messageParts.map(formatMessage).join(' '),
        ...(s.errorMsg ? { error: formatMessage(s.errorMsg) } : {}),
      };
    },
    set: (v) => {
      lastReplugCheckRaw.value = v === null ? null : { kind: 'raw', value: v };
    },
  });
  /** DESIGN v6.48m M1(a): clear the replug check result for `profile` (or global) when Restore or Keep ends. */
  function clearLastReplugCheckForProfile(profile: number): void {
    const cur = lastReplugCheckRaw.value;
    if (cur === null) return;
    const curProf = cur.kind === 'raw' ? cur.value.profile : cur.base.profile;
    if (curProf === null || curProf === profile) {
      lastReplugCheckRaw.value = null;
    }
  }
  const replugChecking = ref(false);
  /** Connection-scoped baselines for `noserial` keyboards (WR5: never persisted, never shared across connections). */
  const connNoserialBaselines = new Map<number, MkbwBackup>();
  /** Connection-scoped switch records for `noserial` keyboards (SWL-2: page memory only, per connection id, nothing in storage). */
  const noserialSwitchRecords = new Map<string, SwitchRecordCells>();
  /** Bumped on mutations to `pageMap`, `localStorage`, `connNoserialBaselines`, etc. so computed views refresh. */
  const rev = ref(0);
  const bump = (): void => { rev.value++; };

  // ------------------------------------------------------------------ Page-map + D2 storage helpers

  function getOrCreatePageEntry(kbKey: string): PageMemoryEntry {
    let mem = pageMap.get(kbKey);
    if (!mem) {
      mem = {
        stop: null,
        journal: [],
        timeouts: {},
        noserialOpen: {},
        noserialOps: [],
        metaDirty: false,
        switchCells: {},
        switchDirty: false,
        dirty: false,
        pendingDiscard: null,
        pendingRetry: null,
      };
      pageMap.set(kbKey, mem);
    }
    return mem;
  }

  /**
   * S2F-R2 (§14.4.3): records one `noserial` operation (fold/finalize/dismiss) in order and attempts a D2 save
   * replaying all queued operations onto the freshly read stored record. Success clears `noserialOps`.
   */
  function applyAndPersistNoserialOp(kbKey: string, op: NoserialOp): boolean {
    const mem = getOrCreatePageEntry(kbKey);
    mem.noserialOps.push(op);
    const ok = mutateStoredRecord(kbKey, true, (rec) => {
      for (const pending of mem.noserialOps) applyNoserialOp(rec, pending, true);
    });
    if (ok) {
      mem.noserialOps = [];
      mem.dirty = mem.metaDirty || mem.switchDirty;
    } else {
      mem.dirty = true;
    }
    return ok;
  }

  /**
   * V14-1 (§14.4.2): pull any stored stop, timeouts, and missing journal entries into `pageMap` (union).
   * Called at every connection start and before every write check (kills MW9-35).
   */
  function syncUnionFromStorage(kbKey: string | null, noSerial: boolean): void {
    if (!kbKey) return;
    const inspected = inspectStoredRecord(kbKey);
    if (inspected.status !== 'ok') return;
    const stored = inspected.record;
    const mem = getOrCreatePageEntry(kbKey);
    const build = appBuildVersion();
    let changed = false;

    if (stored.stop !== null && mem.stop === null) {
      mem.stop = cloneJson(stored.stop);
      changed = true;
    }

    for (const k of ALL_WRITE_KINDS) {
      const entry = stored.timeouts[k];
      if (!entry || entry.build !== build || entry.count <= 0) continue;
      const cur = mem.timeouts[k];
      if (!cur || cur.build !== build || entry.count > cur.count) {
        mem.timeouts = { ...mem.timeouts, [k]: { build, count: entry.count } };
        changed = true;
      }
    }

    if (!noSerial) {
      const merged = unionJournalEntries(mem.journal, stored.journal);
      if (merged.length !== mem.journal.length) {
        mem.journal = merged;
        changed = true;
      }
    }

    if (changed) bump();
  }

  /**
   * D2 per-field save (§14.4.2, S2PB-5):
   * - Re-reads the stored record first so another page's stop, entry, or count is NEVER dropped (MW9-33).
   * - Refuses to write if the stored record is unreadable or storage throws (MW9-31).
   * - If storage holds a stop the page map lacks, the map takes it.
   * - Enforces WR5 isolation for `noserial` (never writes optIn, journal, baselines, rulesVersion).
   * - Always writes all 9 fields of v:1.
   */
  function mutateStoredRecord(kbKey: string, noSerial: boolean, apply: (rec: MkbwRecord) => void): boolean {
    const inspected = inspectStoredRecord(kbKey);
    if (inspected.status === 'unreadable' || inspected.status === 'ioError') return false;
    const mem = getOrCreatePageEntry(kbKey);
    const base: MkbwRecord = inspected.status === 'ok' ? cloneJson(inspected.record) : emptyRecord();

    if (noSerial) {
      base.rulesVersion = 0;
      base.optIn = null;
      base.journal = [];
      base.baselines = {};
    }

    apply(base);

    // D2: if storage holds a stop that this page's memory map lacks (and this save did not clear it), the map takes it.
    if (base.stop !== null && mem.stop === null) {
      mem.stop = cloneJson(base.stop);
    }

    if (noSerial) {
      base.rulesVersion = 0;
      base.optIn = null; // WR5: never store opt-in for noserial
      base.journal = []; // WR5: never store journal entries for noserial
      base.baselines = {}; // WR5: never store baselines for noserial
    } else {
      base.noserialUnchecked = {};
      base.noserialOpen = {};
    }

    return writeStoredRecord(kbKey, base);
  }

  /**
   * Flushes unsaved page-lifetime map changes to `localStorage` via the D2 save (§14.4.3, T5, S2F-R2, kills MW9-39, MW9-40, MWR5-4..MWR5-8).
   * Replays queued `noserial` operations in order on the freshly read record and writes only the keys they touch — never an absolute total.
   */
  function flushDirtyPageEntry(kbKey: string, noSerial: boolean): boolean {
    const mem = pageMap.get(kbKey);
    if (!mem || !mem.dirty) return true;
    const build = appBuildVersion();
    let metaOk = true;
    if (mem.metaDirty || mem.noserialOps.length > 0) {
      metaOk = mutateStoredRecord(kbKey, noSerial, (rec) => {
        if (mem.stop) rec.stop = cloneJson(mem.stop);
        for (const k of ALL_WRITE_KINDS) {
          const m = mem.timeouts[k];
          if (m && m.build === build && m.count > 0) {
            const cur = rec.timeouts[k];
            if (!cur || cur.build !== build || m.count > cur.count) rec.timeouts[k] = { build, count: m.count };
          }
        }
        if (noSerial) {
          for (const [cid, cnt] of Object.entries(mem.noserialOpen)) {
            if (cnt > 0) rec.noserialOpen[cid] = cnt;
          }
          for (const op of mem.noserialOps) {
            applyNoserialOp(rec, op, true);
          }
        } else {
          // Union-append unsaved map entries into storage by id (mem's fresher states win; other pages' entries stay).
          rec.journal = unionJournalEntries(mem.journal, rec.journal);
        }
      });
      if (metaOk) {
        mem.metaDirty = false;
        mem.noserialOps = [];
      }
    }
    let switchOk = true;
    if (!noSerial && mem.switchDirty) {
      const inspected = inspectSwitchRecord(kbKey);
      if (inspected.status === 'ok' || inspected.status === 'missing') {
        const storedCells = inspected.status === 'ok' ? inspected.file.cells : {};
        const merged = mergeSwitchCells(storedCells, mem.switchCells);
        switchOk = writeSwitchRecord(kbKey, merged);
        if (switchOk) {
          mem.switchCells = merged;
          mem.switchDirty = false;
        }
      } else {
        switchOk = false;
      }
    }
    mem.dirty = mem.metaDirty || mem.noserialOps.length > 0 || mem.switchDirty;
    return metaOk && switchOk;
  }

  /** Reads merged record for `kbKey`, consulting `pageMap` BEFORE `localStorage` (§14.4.3, WR5, S2PB-5, S2F-R2). */
  function readEffectiveRecord(kbKey: string, noSerial: boolean): { record: MkbwRecord; unreadable: MkbwUnreadableRecord | null } {
    const inspected = inspectStoredRecord(kbKey);
    const mem = pageMap.get(kbKey);
    const build = appBuildVersion();

    if (inspected.status === 'unreadable') {
      return { record: emptyRecord(), unreadable: inspected.error };
    }
    const stored = inspected.status === 'ok' ? inspected.record : null;

    const stop = mem?.stop ?? stored?.stop ?? null;
    if (stop && mem && !mem.stop) mem.stop = cloneJson(stop);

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
      const storageReadable = inspected.status !== 'ioError';
      const view: MkbwRecord = stored ? cloneJson(stored) : emptyRecord();
      if (mem) {
        for (const [cid, cnt] of Object.entries(mem.noserialOpen)) {
          if (cnt > 0) view.noserialOpen[cid] = cnt;
        }
        for (const op of mem.noserialOps) {
          applyNoserialOp(view, op, storageReadable);
        }
      }
      return {
        unreadable: null,
        record: {
          v: 1,
          rulesVersion: 0,
          optIn: null, // WR5: never reused on noserial
          stop,
          journal: [...(mem?.journal ?? [])], // WR5: current connection only
          baselines: {}, // WR5: live in connNoserialBaselines for current connection only
          timeouts,
          noserialUnchecked: view.noserialUnchecked,
          noserialOpen: view.noserialOpen,
        },
      };
    }

    const journal = unionJournalEntries(mem?.journal ?? [], stored?.journal ?? []);
    if (mem && journal.length !== mem.journal.length) {
      mem.journal = journal;
    }
    return {
      unreadable: null,
      record: {
        v: recordVersionFor(journal),
        rulesVersion: stored?.rulesVersion ?? 0,
        // §14.4.3 (MW9-4): opt-in is never assumed when storage cannot be read
        optIn: stored?.optIn ?? null,
        stop,
        journal,
        baselines: { ...(stored?.baselines ?? {}) },
        timeouts,
        noserialUnchecked: {},
        noserialOpen: {},
      },
    };
  }

  /**
   * Hydrates `pageMap` at connection start:
   * - Applies a pending byte-equal discard ONLY after a WebHID `disconnect` event + new connection (S2PB-5, V14-2, MW9-32, MW9-37).
   * - Never overwrites an unreadable record (S2PB-5, MW9-31).
   * - When E5 passes again after an earlier failed save (`mem.dirty`), flushes the map's unsaved changes FIRST (§14.4.2, §14.4.3).
   * - Then unions every stored entry the map lacks (V14-1, MW9-35).
   * - For `noserial`, folds every `noserialOpen` count into `noserialUnchecked` and clears `noserialOpen` (S2PB-6, MWR5-3).
   */
  function hydratePageEntry(kbKey: string, noSerial: boolean): void {
    const mem = getOrCreatePageEntry(kbKey);
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    // S2PB-5 / V14-2 (MW9-32, MW9-37): remove ONLY on a later connection in this page AND after a WebHID `disconnect` event, and ONLY if still byte-equal.
    if (mem.pendingDiscard && mem.pendingDiscard.armedAtConnection !== device.connection && mem.pendingDiscard.unplugged) {
      const pending = mem.pendingDiscard;
      pending.detachListener?.();
      mem.pendingDiscard = null;
      try {
        if (localStorage.getItem(storageKey) === pending.expectedRaw) {
          localStorage.removeItem(storageKey);
        }
      } catch {
        // leave untouched if storage throws
      }
    }

    // S2F-5 (§14.11, kills MW6-30, MW6-31): unlock "Thử ghi lại" ONLY on a later connection in this page AND after a post-click WebHID `disconnect` event.
    if (mem.pendingRetry) {
      if (mem.pendingRetry.repluggedConnection !== null && mem.pendingRetry.repluggedConnection !== device.connection) {
        mem.pendingRetry.detachListener?.();
        mem.pendingRetry = null;
      } else if (mem.pendingRetry.repluggedConnection === null && mem.pendingRetry.armedAtConnection !== device.connection && mem.pendingRetry.unplugged) {
        mem.pendingRetry.detachListener?.();
        mem.pendingRetry.repluggedConnection = device.connection;
      } else if (mem.pendingRetry.repluggedConnection === null && !mem.pendingRetry.unplugged && device.transport instanceof HidTransport) {
        mem.pendingRetry.hidDevice = device.transport.hidDevice;
      }
    }

    const inspected = inspectStoredRecord(kbKey);
    if (inspected.status === 'unreadable') {
      // Never overwrite or fold an unreadable record (S2PB-5).
      return;
    }

    const build = appBuildVersion();

    // §14.4.2 / §14.4.3: save the map's own unsaved changes FIRST, then run the union (T4 / B22).
    if (mem.dirty && checkStorageAvailable()) {
      flushDirtyPageEntry(kbKey, noSerial);
    }

    // Re-read after any dirty flush and union stored stop/timeouts/journal into pageMap (V14-1, MW9-35).
    const postFlush = inspectStoredRecord(kbKey);
    const stored = postFlush.status === 'ok' ? postFlush.record : null;
    if (!mem.stop && stored?.stop) mem.stop = cloneJson(stored.stop);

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
      mem.journal = []; // WR5: never carry over noserial journal across connections
      // S2PB-6 / S2F-R2 (MWR5-3, MWR5-6, MWR5-7): fold remaining noserialOpen entries into noserialUnchecked by connection id.
      const view: MkbwRecord = stored ? cloneJson(stored) : emptyRecord();
      for (const [cid, cnt] of Object.entries(mem.noserialOpen)) {
        if (cnt > 0) view.noserialOpen[cid] = cnt;
      }
      for (const op of mem.noserialOps) applyNoserialOp(view, op, postFlush.status !== 'ioError');
      mem.noserialOpen = {};
      const toFold: Record<string, number> = {};
      for (const [cid, cnt] of Object.entries(view.noserialOpen)) {
        if (cnt > 0) toFold[cid] = cnt;
      }
      if (Object.keys(toFold).length > 0) {
        applyAndPersistNoserialOp(kbKey, { type: 'fold', entries: toFold });
      }
    } else if (stored) {
      mem.journal = unionJournalEntries(mem.journal, stored.journal);
    }
  }

  function detectInitProfileCount(): number | null {
    if (!device.unknown.profiles && device.profileCount >= 1 && device.profileCount <= 4) {
      return device.profileCount;
    }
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
    const connId = activeConnId;
    if (!kbKey || !activeNoSerial.value || !connId) return;
    const mem = getOrCreatePageEntry(kbKey);
    const count = countOpenTargets(mem.journal);
    const hadMemOpen = mem.noserialOpen[connId] !== undefined;
    delete mem.noserialOpen[connId];
    const inspected = inspectStoredRecord(kbKey);
    const storedHasConn = inspected.status === 'ok'
      && (connId in inspected.record.noserialUnchecked || connId in inspected.record.noserialOpen);
    // S2F-R2 (§14.4.2): set noserialUnchecked[connId] to exact own count (0 deletes the key) and remove noserialOpen[connId].
    if (count > 0 || connNoserialHadOpen || hadMemOpen || storedHasConn) {
      applyAndPersistNoserialOp(kbKey, { type: 'finalize', connId, count });
    }
    connNoserialHadOpen = false;
    mem.journal = [];
    connNoserialBaselines.clear();
    noserialSwitchRecords.delete(connId);
  }

  function resetConnectionLocalState(): void {
    writesEnabled.value = false;
    sessionStop.value = null;
    enableError.value = null;
    baselineError.value = null;
    factsReadError.value = null;
    backupReplacedNoticeMsg.value = null;
    if (pendingBackupReads.value.size > 0) pendingBackupReads.value = new Map();
    writeLog.value = [];
    connFacts.value = null;
    profileFacts.value = null;
    lastReplugCheck.value = null;
    activeReplugChecks.clear();
    replugChecking.value = false;
    pendingLaterSaveFailed = false;
    pendingFactsRead = null;
    connNoserialHadOpen = false;
    factsReadSeq++;
    connNoserialBaselines.clear();
    if (activeConnId) noserialSwitchRecords.delete(activeConnId);
    connOpenModes.clear();
    perfLedger.clear();
    perfLedgerRev.value++;
    goneJournalIds.value = new Set();
    otherModeJournalIds.value = new Set();
    clearLiveJournalIds();
    if (import.meta.env.MODE === 'development') disarmDevVerifyFail();
  }

  // ------------------------------------------------------------------ Reactive state views

  const effectiveState = computed<{ record: MkbwRecord; unreadable: MkbwUnreadableRecord | null } | null>(() => {
    void rev.value;
    const kbKey = activeKbKey.value;
    if (!kbKey) return null;
    return readEffectiveRecord(kbKey, activeNoSerial.value);
  });

  const currentRecord = computed<MkbwRecord | null>(() => effectiveState.value?.record ?? null);
  const unreadableRecord = computed<MkbwUnreadableRecord | null>(() => effectiveState.value?.unreadable ?? null);

  const pendingDiscardUnreadable = computed<boolean>(() => {
    void rev.value;
    const kbKey = activeKbKey.value;
    if (!kbKey) return false;
    return pageMap.get(kbKey)?.pendingDiscard !== null && pageMap.get(kbKey)?.pendingDiscard !== undefined;
  });

  /** Offered ONLY for a corrupt unreadable record, never for a newer `v` (§14.4.3 S2PB-5). */
  const canDiscardUnreadableRecord = computed<boolean>(() => (
    unreadableRecord.value !== null
    && unreadableRecord.value.kind === 'corrupt'
    && !pendingDiscardUnreadable.value
  ));

  /** The stop sentence in the app's language: as this page made it, else rebuilt from the record (its stored text has the language and wording of the page that saved it). */
  function boardStopMsgFor(stop: MkbwStopRecord): MessageDesc {
    const kbKey = activeKbKey.value;
    const saved = kbKey ? pageMap.get(kbKey)?.stopReasonMsg : null;
    if (saved && saved.at === stop.at && saved.build === stop.build && saved.reason === stop.reason) {
      return saved.msg;
    }
    const what = msg(WRITE_KIND_KEY[stop.job.kind]);
    return stop.frames.result === 'timeout'
      ? msg('mkbw.stop.timeoutAgainToast', { what })
      : msg('mkbw.stop.boardToast', { name: device.displayName, what });
  }

  const boardStop = computed<MkbwStopRecord | null>(() => {
    const stop = currentRecord.value?.stop ?? null;
    return stop ? { ...stop, reason: formatMessage(boardStopMsgFor(stop)) } : null;
  });
  const journal = computed<readonly MkbwJournalEntry[]>(() => currentRecord.value?.journal ?? []);
  const effectiveSwitchState = computed<{ cells: SwitchRecordCells; state: SwitchRecordState }>(() => {
    void rev.value;
    const kbKey = activeKbKey.value;
    if (!kbKey || device.support !== 'generic') return { cells: {}, state: 'none' };
    if (activeNoSerial.value) {
      const cells = activeConnId ? noserialSwitchRecords.get(activeConnId) : undefined;
      if (cells && Object.keys(cells).length > 0) return { cells, state: 'ok' };
      return { cells: {}, state: 'none' };
    }
    const inspected = inspectSwitchRecord(kbKey);
    const mem = pageMap.get(kbKey);
    if (inspected.status === 'unreadable') {
      return { cells: {}, state: 'unreadable' };
    }
    if (inspected.status === 'ioError') {
      return {
        cells: mem?.switchDirty ? mergeSwitchCells({}, mem.switchCells) : {},
        state: 'unreadable',
      };
    }
    if (inspected.status === 'missing') {
      if (mem?.switchDirty && Object.keys(mem.switchCells).length > 0) {
        return { cells: mergeSwitchCells({}, mem.switchCells), state: 'ok' };
      }
      return { cells: {}, state: 'none' };
    }
    const cells = mem?.switchDirty
      ? mergeSwitchCells(inspected.file.cells, mem.switchCells)
      : inspected.file.cells;
    return { cells, state: 'ok' };
  });
  const switchRecord = computed<SwitchRecordCells>(() => effectiveSwitchState.value.cells);
  const switchRecordState = computed<SwitchRecordState>(() => effectiveSwitchState.value.state);
  /** The key's present id, R and c are a switch this app wrote to this cell, in any profile. */
  function wroteSwitchHere(cell: string, p: Performance): boolean {
    return Object.entries(switchRecord.value).some(([at, rec]) => (
      at.slice(at.indexOf(':') + 1) === cell
      && rec.id === p.axisV2Id
      && rec.wrote.some((w) => w.r === p.axisRangeMax && w.c === p.axisCoefficient)
    ));
  }
  const timeouts = computed<Partial<Record<WriteKind, MkbwTimeoutCount>>>(() => currentRecord.value?.timeouts ?? {});
  /** Pure map rendered by the `noserial` card notice; pass this snapshot to `dismissNoserialNotice(shown)` (§14.4.2 S2F-R2). */
  const noserialUncheckedShown = computed<Readonly<Record<string, number>>>(() => {
    if (!activeNoSerial.value || unreadableRecord.value !== null) return {};
    return { ...(currentRecord.value?.noserialUnchecked ?? {}) };
  });
  const noserialUncheckedCount = computed<number>(() => sumNoserialMap(noserialUncheckedShown.value));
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

  /**
   * v6.48f (F1) shown view: journal entries excluding the running batch's own live `'writing'` entries.
   * Used by UI pause/recovery indicators, `writesActive` and `refusalReason` item 5; safety checks stay on `blockingJournalEntries`.
   */
  const shownJournal = computed<readonly MkbwJournalEntry[]>(() => {
    const live = liveJournalIds.value;
    if (live.size === 0) return journal.value;
    return journal.value.filter((e) => !live.has(e.id));
  });
  const shownBlockingEntries = computed<MkbwJournalEntry[]>(() => {
    const live = liveJournalIds.value;
    if (live.size === 0) return blockingJournalEntries.value;
    return blockingJournalEntries.value.filter((e) => !live.has(e.id));
  });
  const journalPaused = computed<boolean>(() => shownBlockingEntries.value.length > 0);
  const journalPausedCount = computed<number>(() => countOpenTargets(shownBlockingEntries.value));

  /** DESIGN v6.49 P3: true while an auto-on, case-3, or retryFactsRead task is queued or running for the current connection and active profile. */
  const backupReading = computed<boolean>(() => {
    if (!device.connected || device.support !== 'generic') return false;
    const conn = device.connection;
    const prof = device.activeProfile;
    for (const entry of pendingBackupReads.value.values()) {
      if (entry.conn === conn && entry.profile === prof) return true;
    }
    return false;
  });

  /** §14.3.1 S2PB-1 / D1: facts read readiness (connection-wide & active-profile-scoped). */
  const factsReadDone = computed<boolean>(() => connFacts.value !== null);
  const profileFactsReady = computed<boolean>(() => (
    profileFacts.value !== null && profileFacts.value.profile === device.activeProfile
  ));
  /** F-G-9: active profile's read failed and its facts are not ready (includes C3-R1 where writesActive stays true for global kinds). */
  const profileReadFailed = computed<boolean>(() => factsReadError.value !== null && !profileFactsReady.value);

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

  /** Global eligibility checks E1–E7 (§14.3.1–§14.3.3, §14.4.3, §14.14, §14.15, S2PB-5). */
  const globalCheckEntries = computed<Array<GlobalCheckResult & { reasonMsg: StoredMessage | null }>>(() => {
    void rev.value;
    const t = device.transport;
    const ver = device.version;
    const name = device.displayName;
    const board = (device.info?.boardIdHex ?? '').toUpperCase();

    // E1: support === 'generic'
    const e1Ok = device.support === 'generic';
    const e1ReasonMsg: StoredMessage | null = e1Ok
      ? null
      : (device.support === 'ae64-unlisted' ? msg('mkbw.e1.unlisted', { board }) : msg('mkbw.e1.notGeneric'));

    // E2: protocol 1.2.x.x or 1.3.x.x (§14.3.2, MW9-1)
    const e2Ok = ver !== null && ver.main === 1 && (ver.sub === 2 || ver.sub === 3);
    const verParam = ver ? `${ver.main}.${ver.sub}.${ver.hardware}.${ver.software}` : msg('mkb.common.unknown');
    const e2ReasonMsg: StoredMessage | null = e2Ok ? null : msg('mkbw.e2.unsupported', { name, version: verParam });

    // E3: WRITE_DENYLIST via denylistMatch (§14.15, MW9-2)
    const denied = device.support === 'generic'
      ? denyEntry.value
      : denylistMatch(WRITE_DENYLIST, { boardIdHex: device.info?.boardIdHex ?? null, protocol: ver }, import.meta.env.MODE);
    const e3Ok = denied === null;
    const e3Reason = denied ? deniedText(denied) : null;
    const e3ReasonMsg: StoredMessage | null = denied
      ? (Object.prototype.hasOwnProperty.call(viMessages, `mkbw.e3.why.${denied.reason}`)
          ? msg('mkbw.e3.denied', { since: denied.since, reason: msg(`mkbw.e3.why.${denied.reason}` as MessageKey) })
          : msg('mkbw.e3.deniedNoReason', { since: denied.since }))
      : null;

    // E4: every layout row 0–5 answered 03 05, and layout has keys (§14.3.1)
    const e4Ok = device.support === 'generic'
      && device.unknown.missingLayoutRows.length === 0
      && device.keys.length > 0;
    const e4ReasonMsg: StoredMessage | null = e4Ok ? null : msg('mkbw.e4.missingLayout');

    // E5: localStorage write + read + remove (§14.4.3, MW9-3)
    const e5Ok = checkStorageAvailable();
    const e5ReasonMsg: StoredMessage | null = e5Ok ? null : msg('mkbw.e5.noStorage');

    // E6: Web Locks exist and this page holds the keyboard's lock (§14.3.1, §14.14 F14, WR13, MW14-1)
    const e6Ok = locksAvailable()
      && (!(t instanceof HidTransport) || holdsLock(deviceLockName(t.hidDevice.vendorId, t.hidDevice.productId)));
    const e6ReasonMsg: StoredMessage | null = e6Ok ? null : msg('mkbw.e6.noLocks');

    // E7: unreadable record (S2PB-5), board stop, or other-version backup schema (L2); session stop is NOT E7 (V14-4).
    const un = unreadableRecord.value;
    const bs = boardStop.value;
    const kbKeyE7 = activeKbKey.value;
    const newerBackup = Boolean(
      kbKeyE7 && device.connected && device.support === 'generic' && 'newer' in loadValidatedBaseline(kbKeyE7, device.activeProfile),
    );
    const e7Ok = un === null && bs === null && !newerBackup;
    let e7ReasonMsg: StoredMessage | null = null;
    if (un !== null) {
      e7ReasonMsg = un.kind === 'newerVersion' ? msg('mkbw.e7.newerVersion') : msg('mkbw.e7.unreadable');
    } else if (bs !== null) {
      // v6.37 §14.18: E7's reason for a board stop is the stop sentence itself. The stored record, not `bs`: its reason is already in the app's language.
      e7ReasonMsg = boardStopMsgFor(currentRecord.value?.stop ?? bs);
    } else if (newerBackup) {
      e7ReasonMsg = msg('mkbw.e7.newerVersion');
    }

    return [
      { id: 'E1', ok: e1Ok, reason: e1ReasonMsg ? formatMessage(e1ReasonMsg) : null, reasonMsg: e1ReasonMsg },
      { id: 'E2', ok: e2Ok, reason: e2ReasonMsg ? formatMessage(e2ReasonMsg) : null, reasonMsg: e2ReasonMsg },
      { id: 'E3', ok: e3Ok, reason: e3Reason, reasonMsg: e3ReasonMsg, denyEntry: denied },
      { id: 'E4', ok: e4Ok, reason: e4ReasonMsg ? formatMessage(e4ReasonMsg) : null, reasonMsg: e4ReasonMsg },
      { id: 'E5', ok: e5Ok, reason: e5ReasonMsg ? formatMessage(e5ReasonMsg) : null, reasonMsg: e5ReasonMsg },
      { id: 'E6', ok: e6Ok, reason: e6ReasonMsg ? formatMessage(e6ReasonMsg) : null, reasonMsg: e6ReasonMsg },
      { id: 'E7', ok: e7Ok, reason: e7ReasonMsg ? formatMessage(e7ReasonMsg) : null, reasonMsg: e7ReasonMsg },
    ];
  });

  const globalChecks = computed<GlobalCheckResult[]>(() => globalCheckEntries.value.map(({ reasonMsg: _rm, ...rest }) => rest));

  const allGlobalChecksPass = computed<boolean>(() => globalChecks.value.every((c) => c.ok));
  const firstFailedGlobalCheck = computed<GlobalCheckResult | null>(() => globalChecks.value.find((c) => !c.ok) ?? null);

  const EMPTY_ADDRESS_FAILURES: ReadonlySet<string> = new Set();

  /**
   * Shared profile gate for both `featureChecks` and the §14.12 restore start check (DESIGN v6.24 §14.12):
   * checks `02 03 00` / `02 03 01` address failures first, then profile count 1–4 and answered active profile.
   */
  function profileGateReasonDesc(addrFailures?: ReadonlySet<string>): MessageDesc | null {
    const t = device.transport;
    const failures = addrFailures ?? (t instanceof BaseTransport ? t.addressFailures : EMPTY_ADDRESS_FAILURES);
    const addr = failedAddressFor('profileSelect', failures);
    if (addr) return msg('mkbw.feat.noEcho', { cmd: formatFailedAddress(addr) });
    if (device.unknown.profiles || device.profileCount < 1 || device.profileCount > 4) {
      return msg('mkbw.feat.profiles', { n: reportedProfileCount.value ?? msg('mkb.common.unknown') });
    }
    return null;
  }

  function profileGateReason(addrFailures?: ReadonlySet<string>): string | null {
    const m = profileGateReasonDesc(addrFailures);
    return m ? formatMessage(m) : null;
  }

  /**
   * Per-feature eligibility checks (§14.3.1, §14.6 S2F-R5, §14.7 WR1b / S1-3b / WR10, S2PB-1, D1).
   * S2F-R5: every row checks `failedAddressFor` FIRST (before profile count, step, not-read, missing facts),
   * and formats the address with `formatFailedAddress` so every row matches Lock 2 and rule-(a) drop text.
   * Fail-closed: until the facts read has ended for this connection (and for the active profile for profile-tagged
   * kinds), every feature that needs it is off with `mkbw.feat.notRead` (kills MW9-24, MW9-27).
   */
  const featureChecks = computed<Record<WriteKind, FeatureCheckResult>>(() => {
    void rev.value;
    void device.addressFailureTick;
    const t = device.transport;
    const base = t instanceof BaseTransport ? t : null;
    const addrFailures = base ? base.addressFailures : EMPTY_ADDRESS_FAILURES;
    const cf = connFacts.value;
    const pf = profileFactsReady.value ? profileFacts.value : null;
    const notRead = tr('mkbw.feat.notRead');

    const addrReason = (kind: WriteKind, nameProfile?: number): string | null => {
      const addr = failedAddressFor(kind, addrFailures, nameProfile);
      return addr ? tr('mkbw.feat.noEcho', { cmd: formatFailedAddress(addr) }) : null;
    };

    // Shared profile gate (V7, R10, MW9-8, v6.24) — checked AFTER failedAddressFor per S2F-R5 (kills MW6-48).
    const profileReason = profileGateReason(addrFailures);

    // Travel / perf (§14.3.1, MW9-6, MW6-20, MW9-24, MW9-27, S2F-R5)
    let perfReason: string | null = addrReason('perf') ?? profileReason;
    const stepUm = device.unknown.rtPrecision ? 0 : Math.round(device.rtPrecision * 1000);
    if (!perfReason && (device.unknown.rtPrecision || stepUm < 1 || stepUm > 100)) {
      perfReason = tr('mkbw.feat.noStep');
    }
    if (!perfReason && !pf) perfReason = notRead;
    if (!perfReason && pf!.perfMissing) perfReason = tr('mkbw.feat.perfMissing');
    if (!perfReason && pf!.perfRangeBad) perfReason = tr('mkbw.feat.perfRange');

    // Advanced (failedAddressFor first, then Travel's checks + 06 01 answers in active profile)
    let advReason: string | null = addrReason('advanced') ?? perfReason;
    if (!advReason && !pf) advReason = notRead;
    if (!advReason && pf!.advMissing) advReason = tr('mkbw.feat.advMissing');

    // Keymap
    let keymapReason: string | null = addrReason('keymap') ?? profileReason;
    if (!keymapReason && !pf) keymapReason = notRead;
    if (!keymapReason && pf!.keymapMissing) keymapReason = tr('mkbw.feat.keymapMissing');

    // Lighting base & palette
    let lightReason: string | null = addrReason('lightBase') ?? profileReason;
    if (!lightReason && !pf) lightReason = notRead;
    if (!lightReason && pf!.lightingTruncated) lightReason = tr('mkbw.feat.lightingTruncated');
    if (!lightReason && pf!.writableLightAreas.size === 0) lightReason = tr('mkbw.feat.lightingMissing');

    const paletteReason: string | null = addrReason('palette') ?? lightReason;

    // Per-key LED colours (matrix areas only)
    let ledReason: string | null = addrReason('ledPage') ?? lightReason;
    if (!ledReason && !pf) ledReason = notRead;
    if (!ledReason && pf!.writableMatrixAreas.size === 0) ledReason = tr('mkbw.feat.ledMatrixMissing');

    // Profile select (profile-tagged: off until active profile facts read ends)
    let profileSelectReason: string | null = addrReason('profileSelect') ?? profileReason;
    if (!profileSelectReason && !pf) profileSelectReason = notRead;

    // Profile name (connection-wide once 02 03 03 p answered with echo; S2F-1 / S2F-R5: active profile's own reason only)
    let profileNameReason: string | null = addrReason('profileName', device.activeProfile) ?? profileReason;
    if (!profileNameReason && (!cf || !pf)) {
      profileNameReason = notRead;
    } else if (!profileNameReason && !cf!.profileNamesRead.has(device.activeProfile) && device.profileCount > 0) {
      profileNameReason = tr('mkbw.feat.profileNameMissing');
    }

    // RGB sleep (global: stays for connection once facts read has run; does NOT require profileCountReason)
    let rgbSleepReason: string | null = addrReason('rgbSleep');
    if (!rgbSleepReason && !cf) rgbSleepReason = notRead;
    else if (!rgbSleepReason && !cf!.rgbSleepAnswered) rgbSleepReason = tr('mkbw.feat.rgbSleepMissing');

    const make = (kind: WriteKind, reason: string | null): FeatureCheckResult => ({ kind, ok: reason === null, reason });
    return {
      lightBase: make('lightBase', lightReason),
      palette: make('palette', paletteReason),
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
      && sessionStop.value === null
      && allGlobalChecksPass.value
      && !journalPaused.value
      && t instanceof BaseTransport
      && t.hasGenericGrant;
  });

  /** "Thử ghi lại" appears only on a newer build than the board stop, never when E3 denies or record is unreadable (§14.11, KS1, S2PB-5). */
  const canRetryAfterUpdate = computed<boolean>(() => (
    unreadableRecord.value === null
    && boardStop.value !== null
    && boardStop.value.build !== appBuildVersion()
    && denyEntry.value === null
  ));

  /** S2F-5 (§14.11): true after clicking "Thử ghi lại" until a post-click WebHID `disconnect` + next connection arrives. */
  const pendingRetryAfterUpdate = computed<boolean>(() => {
    void rev.value;
    const kbKey = activeKbKey.value;
    if (!kbKey || !canRetryAfterUpdate.value) return false;
    const pending = pageMap.get(kbKey)?.pendingRetry;
    return pending !== null && pending !== undefined && pending.repluggedConnection === null;
  });

  /** S2F-5 (§14.11): unplug prompt line shown on the card after clicking "Thử ghi lại". */
  const retryAfterUpdatePrompt = computed<string | null>(() => (
    pendingRetryAfterUpdate.value ? tr('mkbw.stop.retryReplugPrompt') : null
  ));

  /**
   * S2F-5 (§14.11, kills MW6-30, MW6-31): true ONLY on the next connection after a post-click WebHID `disconnect`
   * event of that device AND after that connection's replug check cleared any blocking journal entries.
   */
  const retryAfterUpdateReady = computed<boolean>(() => {
    void rev.value;
    const kbKey = activeKbKey.value;
    if (!kbKey || !canRetryAfterUpdate.value || hasBlockingJournal.value || sessionStop.value !== null) return false;
    const pending = pageMap.get(kbKey)?.pendingRetry;
    return pending !== null && pending !== undefined && pending.repluggedConnection === device.connection;
  });

  function canWriteKind(kind: WriteKind): boolean {
    if (restoreRunning.value) return false;
    return writesActive.value && featureChecks.value[kind].ok;
  }

  /** §14.3.1 (S2PB-1): area & name checks are ALWAYS false while facts are not read. */
  function canWriteLightArea(area: number): boolean {
    return canWriteKind('lightBase') && profileFactsReady.value && profileFacts.value!.writableLightAreas.has(area);
  }

  function canWriteLedArea(area: number): boolean {
    return canWriteKind('ledPage') && profileFactsReady.value && profileFacts.value!.writableMatrixAreas.has(area);
  }

  function canWriteProfileName(profileIndex: number): boolean {
    const t = device.transport;
    const base = t instanceof BaseTransport ? t : null;
    return canWriteKind('profileName')
      && connFacts.value !== null
      && connFacts.value.profileNamesRead.has(profileIndex)
      && !(base && failedAddressFor('profileName', base.addressFailures, profileIndex) !== null);
  }

  function isAdvancedKeyReadOnly(row: number, col: number): boolean {
    return profileFactsReady.value ? profileFacts.value!.readOnlyAdvancedKeys.has(`${row},${col}`) : true;
  }

  /**
   * S2F-R3 (§14.6, edit batches only, kills MW6-38, MW6-39, MW6-41): checks ONLY `featureChecks[kind]` and the
   * per-target row rules (profileName echo/read, lighting/matrix area, non-read-only advanced key).
   * NEVER reads `writesEnabled`/`writesActive` ("Tắt ghi" mid-batch finishes the running batch, S2PB-2)
   * and NEVER calls `refusalReason` (the batch's own journal entries would trigger item 5).
   */
  function checkJobRow(kind: WriteKind, targets: readonly GenericJobTarget[]): string | null {
    const row = featureChecks.value[kind];
    if (!row.ok) return row.reason ?? tr('mkbw.feat.notRead');

    const t = device.transport;
    const base = t instanceof BaseTransport ? t : null;
    const cf = connFacts.value;
    const pf = profileFactsReady.value ? profileFacts.value : null;

    const contractRefused = tr('mkbw.contract.refused');
    const parseU8 = (s: string): number | null => {
      if (!/^(?:0|[1-9]\d*)$/.test(s)) return null;
      const n = Number(s);
      return Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
    };

    if (kind === 'profileName') {
      for (const tg of targets) {
        if (!tg.target.startsWith('profileName:')) continue;
        const p = parseU8(tg.target.slice(12));
        if (p === null || p > 3) return contractRefused;
        const failedAddr = base ? failedAddressFor('profileName', base.addressFailures, p) : null;
        if (failedAddr) {
          return tr('mkbw.feat.noEcho', { cmd: formatFailedAddress(failedAddr) });
        }
        if (!cf || !cf.profileNamesRead.has(p)) {
          return tr('mkbw.feat.profileNameMissing');
        }
      }
    } else if (kind === 'lightBase' || kind === 'palette') {
      const prefix = `${kind}:`;
      for (const tg of targets) {
        if (!tg.target.startsWith(prefix)) continue;
        const area = parseU8(tg.target.slice(prefix.length));
        if (area === null) return contractRefused;
        if (!pf || !pf.writableLightAreas.has(area)) {
          return tr('mkbw.light.areaReadOnly');
        }
      }
    } else if (kind === 'ledPage') {
      for (const tg of targets) {
        if (!tg.target.startsWith('ledPage:')) continue;
        const parts = tg.target.slice(8).split(',');
        if (parts.length !== 2) return contractRefused;
        const area = parseU8(parts[0]);
        const page = parseU8(parts[1]);
        if (area === null || page === null) return contractRefused;
        if (!pf || !pf.writableLightAreas.has(area)) {
          return tr('mkbw.light.areaReadOnly');
        }
        if (!pf.writableMatrixAreas.has(area)) {
          return tr('mkbw.led.areaReadOnly');
        }
      }
    } else if (kind === 'advanced') {
      for (const tg of targets) {
        if (tg.target.startsWith('adv:')) {
          const parts = tg.target.slice(4).split(',');
          if (parts.length !== 2) return contractRefused;
          const r = parseU8(parts[0]);
          const c = parseU8(parts[1]);
          if (r === null || c === null) return contractRefused;
          const cell = `${r},${c}`;
          if (!pf || pf.readOnlyAdvancedKeys.has(cell)) {
            return tr('mkbw.adv.keyReadOnly');
          }
        } else if (tg.target.startsWith('perf:')) {
          const parts = tg.target.slice(5).split(',');
          if (parts.length !== 2 || parseU8(parts[0]) === null || parseU8(parts[1]) === null) {
            return contractRefused;
          }
        }
      }
    } else if (kind === 'perf') {
      for (const tg of targets) {
        if (!tg.target.startsWith('perf:')) continue;
        const parts = tg.target.slice(5).split(',');
        if (parts.length !== 2 || parseU8(parts[0]) === null || parseU8(parts[1]) === null) {
          return contractRefused;
        }
      }
    } else if (kind === 'keymap') {
      for (const tg of targets) {
        if (!tg.target.startsWith('keymap:')) continue;
        const rest = tg.target.slice(7);
        const colon = rest.indexOf(':');
        if (colon < 0) return contractRefused;
        const layer = parseU8(rest.slice(0, colon));
        const coords = rest.slice(colon + 1).split(',');
        if (layer === null || layer > 3 || coords.length !== 2 || parseU8(coords[0]) === null || parseU8(coords[1]) === null) {
          return contractRefused;
        }
      }
    } else if (kind === 'profileSelect') {
      for (const tg of targets) {
        if (tg.target.startsWith('profileSelect') && tg.target !== 'profileSelect') {
          return contractRefused;
        }
      }
    } else if (kind === 'rgbSleep') {
      for (const tg of targets) {
        if (tg.target.startsWith('rgbSleep') && tg.target !== 'rgbSleep') {
          return contractRefused;
        }
      }
    }

    return null;
  }

  /**
   * S2F-R5 (§14.6): maps a Lock-2-refused write payload to its WR10 address-failure text using the shared
   * `failedAddressFor` + `formatFailedAddress`, or `null` if Lock 2 did not refuse for an address failure.
   */
  function addressFailureText(payload: readonly number[]): string | null {
    const t = device.transport;
    if (!(t instanceof BaseTransport)) return null;
    const kind = kindOf(payload);
    if (kind === null || kind === 'commit') return null;
    const addr = failedAddressFor(kind, t.addressFailures, kind === 'profileName' ? payload[3] : undefined);
    return addr ? tr('mkbw.feat.noEcho', { cmd: formatFailedAddress(addr) }) : null;
  }

  /**
   * S2PB-3 / T5 (§14.13 "What a refusal tells the user"): exact 8-item priority order for generic refusals.
   * NEVER returns `error.boardNotAllowed` (which stays AE64 / `ae64-unlisted` only; kills MW9-28).
   */
  function refusalReason(kind?: WriteKind): string {
    // §14.12 (v6.27, V44-4, DESIGN v6.49 D-1): while this session's restore owns the keyboard, every edit is refused with mkbw.restore.running.
    if (restoreRunning.value) return tr('mkbw.restore.running');
    if (switchOpRunning.value) return tr('mkbw.refusal.switching');
    // 1. An E check fails: E1–E7 (board stop and unreadable record are in E7; session stop is NOT E7, V14-4).
    for (const c of globalChecks.value) {
      if (!c.ok && c.reason) return c.reason;
    }
    // 2. A session stop
    if (sessionStop.value !== null) {
      return tr('mkbw.refusal.sessionStopped');
    }
    // 3. Auto-on backup read in progress or last read failed while writes are off (DESIGN v6.49 P3).
    // Falls through when neither holds so dirty-map (item 4) and blocking-journal (item 5) reasons remain reachable (D-1).
    if (!writesEnabled.value) {
      if (backupReading.value) return tr('mkbw.auto.reading');
      if (factsReadError.value) return factsReadError.value;
    }
    // 4. The page-lifetime map holds changes the browser did not let the store save (§14.4.3, T5, DESIGN v6.49 D-1)
    const kbKey = activeKbKey.value;
    if (kbKey && pageMap.get(kbKey)?.dirty) {
      return tr('mkbw.storage.stopSaveFailed');
    }
    // 5. The journal blocks (§14.11; v6.48f F1 shown view)
    if (journalPaused.value) {
      return tr('mkbw.refusal.journalBlocking', { k: journalPausedCount.value });
    }
    // 6. The facts read has not ended (§14.3.1, DESIGN v6.49 P3, F-G-9)
    const needsProfileFacts = kind === undefined || PROFILE_KIND_SET.has(kind);
    if (!factsReadDone.value || (needsProfileFacts && !profileFactsReady.value)) {
      if (backupReading.value) return tr('mkbw.auto.reading');
      if (needsProfileFacts && !profileFactsReady.value && factsReadError.value) {
        return factsReadError.value;
      }
      return tr('mkbw.feat.notRead');
    }
    // 7. The kind's feature is off
    if (kind !== undefined && !featureChecks.value[kind].ok && featureChecks.value[kind].reason) {
      return featureChecks.value[kind].reason!;
    }
    // 8. Store and Lock 1 disagree (§14.6 (d))
    return tr('mkbw.refusal.blocked');
  }

  /** Re-check WR10 state from `t.hasAddressFailure(...)` and update Lock 1 grant (DESIGN §14.7 S2F-1, S2F-R1). */
  function recordReadNoEcho(_cmd?: '02 03 01' | '02 03 03' | '02 0D 01', _profileIndex?: number): void {
    bump();
    if (restoreRunning.value) return;
    syncGrant();
  }

  // ------------------------------------------------------------------ Single grant function (§14.3.1 S2PB-1, §14.4.3 T5)

  /**
   * The ONLY store function that issues or revokes Lock 1's generic write grant (§14.3.1 S2PB-1, V14-3, T5).
   * Runs only when writes are on (`writesEnabled`), no session stop holds, E checks pass, journal is clear
   * (after V14-1 storage union), and the facts read has ended (kills MW9-38).
   * Before granting, saves every unsaved change of `pageMap` via D2 (T5, kills MW9-39, MW9-40).
   */
  function syncGrant(): { ok: boolean; denied?: WriteDenyEntry; error?: string } {
    // §14.12 (v6.44b V44-2, V44-4): deferred grant during this session's restore touches no grant and answers ok.
    if (restoreRunning.value) return { ok: true };
    const t = device.transport;
    const kbKey = activeKbKey.value;
    if (!(t instanceof BaseTransport) || t.support !== 'generic' || !device.connected || !kbKey) {
      return { ok: false, error: tr('error.notConnected') };
    }
    syncUnionFromStorage(kbKey, activeNoSerial.value);
    const mem = pageMap.get(kbKey);

    const wantsGrant = writesEnabled.value
      && sessionStop.value === null
      && allGlobalChecksPass.value
      && !hasBlockingJournal.value
      && factsReadDone.value;

    if (!wantsGrant) {
      if (t.hasGenericGrant) t.endGenericWrites();
      return { ok: false };
    }

    // T5 (§14.4.3 "The grant saves the map first"): save dirty map changes via D2 BEFORE issuing Lock 1's grant.
    if (mem?.dirty) {
      if (!flushDirtyPageEntry(kbKey, activeNoSerial.value)) {
        if (t.hasGenericGrant) t.endGenericWrites();
        const f13 = msg('mkbw.storage.stopSaveFailed');
        enableErrorMsg.value = f13;
        bump();
        return { ok: false, error: formatMessage(f13) };
      }
      if (isStopSaveFailedError()) {
        enableErrorMsg.value = null;
      }
      bump();
    }

    const kinds = enabledWriteKinds.value;
    if (kinds.length === 0) {
      if (t.hasGenericGrant) t.endGenericWrites();
      return { ok: false };
    }

    try {
      t.grantGenericWrites(kinds);
      return { ok: true };
    } catch (err) {
      // KS1 rule 5 / MW9-12: WritesDeniedError leaves zero trace.
      writesEnabled.value = false;
      if (err instanceof WritesDeniedError) {
        return { ok: false, denied: err.entry, error: deniedText(err.entry) };
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ------------------------------------------------------------------ Backups & Facts read (§14.3.1, §14.5)

  type IdentitySnapshot = { info: NonNullable<typeof device.info>; ver: NonNullable<typeof device.version>; stepUm: number | null };

  /** The device facts a backup identity is built from, taken while the session is known to be live. */
  function snapshotIdentity(): IdentitySnapshot {
    return {
      info: device.info!,
      ver: device.version!,
      stepUm: !device.unknown.rtPrecision && device.rtPrecision > 0 ? Math.round(device.rtPrecision * 1000) : null,
    };
  }

  function buildBackupIdentity(
    t: Ae64Transport,
    layoutRowsHex: string[],
    snap: IdentitySnapshot = snapshotIdentity(),
  ): MkbwBackupIdentity {
    const { info, ver, stepUm } = snap;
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
   * Exclusive facts & backup read of the active profile + global fields (§14.3.1, §14.5, v6.50 §14.5.1).
   * Sends 0 write frames; stops at the first hard error. Never reads `01 02` and never includes serial bytes.
   */
  async function readProfileBackupFromTransport(t: Ae64Transport): Promise<{
    backup: MkbwBackup;
    nextConnFacts: ConnFacts;
    nextProfileFacts: ProfileFacts;
    readMode: number | null;
  }> {
    if (!device.info || !device.version) throw new Error(tr('error.notConnected'));
    // C4d gap N26a/N27a/N28a: a disconnect during the read nulls device.info; build the identity from the entry
    // snapshot so the caller's own session check (after this read) refuses with error.notConnected, never a TypeError.
    const idSnap = snapshotIdentity();
    const base = t instanceof BaseTransport ? t : null;

    const nextConnFacts: ConnFacts = {
      rgbSleepAnswered: false,
      profileNamesRead: new Set(connFacts.value?.profileNamesRead ?? []),
      layoutRowsHex: [],
    };
    const nextProfileFacts: ProfileFacts = {
      profile: device.activeProfile,
      lightingTruncated: false,
      writableLightAreas: new Set(),
      writableMatrixAreas: new Set(),
      keymapMissing: false,
      perfMissing: false,
      perfRangeBad: false,
      advMissing: false,
      readOnlyAdvancedKeys: new Set(),
      perfByCell: new Map(),
      ledgerSeqAtStart: ledgerSeq,
    };

    // 1. Six `03 05` layout style rows (0..5) as hex for backup identity (§14.5, F-G-5(a)/(c))
      const rawLayoutRows: string[] = [];
      for (const r of GENERIC_ROWS) {
        const res = await captureRawReply(t, [FAMILY.LAYOUT, 0x05, r], () => t.getLayoutStyle(r));
        if (isValidLayoutRowBytes(res.raw, r)) {
          rawLayoutRows.push(bytesToHex(res.raw, 63));
        }
      }
      if (rawLayoutRows.length === GENERIC_ROWS.length) {
        nextConnFacts.layoutRowsHex = rawLayoutRows;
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
        && !(base?.hasAddressFailure([0x02, 0x03, 0x00]));

      let activeProf = device.activeProfile;
      let canReadProfileTagged = false;
      if (profilesValid) {
        try {
          activeProf = await t.getActiveProfile();
          nextProfileFacts.profile = activeProf;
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
        nextConnFacts.rgbSleepAnswered = true;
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
      let startMode: number | null = null;

      if (canReadProfileTagged) {
        // 4. Lighting areas (`02 08 00`), base & palette (`05 01`), and matrix LED pages (`05 03`)
        let areasRes: Awaited<ReturnType<Ae64Transport['getLightingAreas']>> | null = null;
        try {
          areasRes = await t.getLightingAreas();
        } catch (err) {
          if (err instanceof TransportTimeoutError && t.connected) {
            nextProfileFacts.lightingTruncated = true;
          } else {
            throw err;
          }
        }
        if (areasRes && !(base?.hasAddressFailure([0x02, 0x08, 0x00]))) {
          if (areasRes.truncated) {
            nextProfileFacts.lightingTruncated = true;
          } else {
            for (const shape of areasRes.shapes) {
              if (shape.id !== 0 && shape.id !== 1) continue;
              try {
                const baseRead = await captureRawReply(t, [FAMILY.LIGHTING, 0x01, shape.id, 0x00], () => t.getLightingBase(shape.id));
                if (baseRead.value.openMode !== 0) connOpenModes.set(shape.id, baseRead.value.openMode);
                const palRead = await captureRawReply(t, [FAMILY.LIGHTING, 0x01, shape.id, 0x01], () => t.getPalette(shape.id));
                nextProfileFacts.writableLightAreas.add(shape.id);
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
                      const pageRead = await captureRawReply(t, [FAMILY.LIGHTING, 0x03, shape.id, page], () => t.readLedMatrix(shape.id, [page]));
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
                    nextProfileFacts.writableMatrixAreas.add(shape.id);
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

        // 5. System mode (`02 04 01`, §14.5.1) right before the first `03 01`, then keymap layers 0–3 (`03 01`)
        if (device.rows.length > 0 && device.modeReads !== 'no') {
          try {
            startMode = await t.getSystemMode();
            if (device.transport === t && device.modeReads === 'unknown') device.modeReads = 'yes';
          } catch (err) {
            if (!device.noteModeReadMiss(err)) throw err;
            startMode = null;
          }
        }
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
          const pRead = await captureRawReply(t, [FAMILY.PERFORMANCE, 0x01, k.row, k.col], () => t.getPerformance({ row: k.row, col: k.col }));
          if (!perfValidForFeature(pRead.value, wroteSwitchHere(cell, pRead.value))) nextProfileFacts.perfRangeBad = true;
          nextProfileFacts.perfByCell.set(cell, { ...pRead.value });
          perfOut[cell] = { value: pRead.value, hex: bytesToHex(pRead.raw, 27) };

          const aRead = await captureRawReply(t, [FAMILY.ADVANCED, 0x01, k.row, k.col, 0x00], () => t.getAdvanced({ row: k.row, col: k.col }));
          if (aRead.value.type === 'UNKNOWN') {
            nextProfileFacts.readOnlyAdvancedKeys.add(cell);
          } else if (aRead.value.type === 'SOCD' || aRead.value.type === 'RS') {
            if (!keyCellSet.has(`${aRead.value.pairedRow},${aRead.value.pairedCol}`)) {
              nextProfileFacts.readOnlyAdvancedKeys.add(cell);
            }
          }
          advOut[cell] = { value: aRead.value, hex: bytesToHex(aRead.raw, advancedReplyByteLength(aRead.value)) };
        }

        // 7. Profile name (`02 03 03 p`, WR10)
        try {
          profileName = await t.getProfileName(activeProf);
          nextConnFacts.profileNamesRead.add(activeProf);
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

        // Verify the keyboard stayed on the same mode (§14.5.1) and profile during the read (profile error wins if both moved).
        let endMode: number | null = startMode;
        if (startMode !== null) {
          endMode = await t.getSystemMode();
        }
        const endProf = await t.getActiveProfile();
        if (endProf !== activeProf) throw sentenceError('mkbw.backup.profileChanged');
        if (startMode !== null && endMode !== startMode) {
          throw new BackupModeChangedError(endMode!);
        }
      }

      // DESIGN v6.48h S4 (§14.3): mirror Lock 2's transport-owned profileNames facts (init, step 7, and any later read).
      if (base) {
        nextConnFacts.profileNamesRead = new Set(base.profileNamesSnapshot());
      }

      return {
        nextConnFacts,
        nextProfileFacts,
        readMode: startMode,
        backup: {
          schema: startMode !== null ? MKBW_BACKUP_SCHEMA_V2 : MKBW_BACKUP_SCHEMA,
          buildVersion: appBuildVersion(),
          at: new Date().toISOString(),
          identity: buildBackupIdentity(t, nextConnFacts.layoutRowsHex, idSnap),
          global: startMode !== null
            ? { rgbSleep, profileCount: pCount, activeProfile: activeProf, systemMode: startMode }
            : { rgbSleep, profileCount: pCount, activeProfile: activeProf },
          lighting: { areas: lightingAreasOut },
          keymap: keymapOut,
          perf: perfOut,
          advanced: advOut,
          name: profileName,
        },
      };
  }

  function applyFacts(nextConn: ConnFacts, nextProfile: ProfileFacts): void {
    connFacts.value = nextConn;
    profileFacts.value = nextProfile;
    // v6.47c (P3A-5): a batch may have noted a key after this facts read started; its later read wins.
    for (const [cell, p] of nextProfile.perfByCell) {
      const key = `${nextProfile.profile}:${cell}`;
      const had = perfLedger.get(key);
      if (had && had.seq > nextProfile.ledgerSeqAtStart) continue;
      perfLedger.set(key, { seq: ++ledgerSeq, perf: { ...p } });
    }
    if (hasFactsReadErrorFor(nextProfile.profile)) {
      factsReadErrorEntry.value = null;
    }
    bump();
  }

  /** Syncs `connFacts.profileNamesRead` from Lock 2's transport-owned facts after a later name read (DESIGN v6.48h S4). */
  function syncProfileNamesFromTransport(t: Ae64Transport | null = device.transport, grant = true): void {
    const cf = connFacts.value;
    if (!cf || !(t instanceof BaseTransport) || t !== device.transport) return;
    const snap = t.profileNamesSnapshot();
    if (snap.size === cf.profileNamesRead.size && [...snap].every((p) => cf.profileNamesRead.has(p))) return;
    connFacts.value = { ...cf, profileNamesRead: new Set(snap) };
    bump();
    if (grant && !restoreRunning.value) syncGrant();
  }

  /**
   * L1: automatic baseline saves are allowed only with no blocking journal entry, dirty map, stop, restore,
   * or E1–E6 failure. (`unreadableRecord` and other-version backups are still refused without writing inside
   * `storeBaselineForProfile`, keeping S2PB-5's `backupSaveFailed` and L2's `e7.newerVersion` diagnostics.)
   */
  function canAutoStoreBaseline(kbKey: string): boolean {
    if (restoreRunning.value) return false;
    syncUnionFromStorage(kbKey, activeNoSerial.value);
    if (sessionStop.value !== null || boardStop.value !== null || hasBlockingJournal.value || pageMap.get(kbKey)?.dirty) {
      return false;
    }
    return globalChecks.value.every((c) => c.id === 'E7' || c.ok);
  }

  function recordReplacedDamagedNotice(profile: number): void {
    const notice = msg('mkbw.backup.replacedDamaged', { n: profile + 1 });
    backupReplacedNoticeMsg.value = notice;
    useToast().show(formatMessage(notice), 'info');
  }

  function storeBaselineForProfile(
    profile: number,
    backup: MkbwBackup,
    opts: { notifyIfDamaged?: boolean } = {},
  ): void {
    const kbKey = activeKbKey.value;
    if (!kbKey) throw new Error(tr('error.notConnected'));
    // F-G-6 item 1: single chokepoint validates every baseline before touching localStorage, record, or memory.
    const checked = validateBackupFile(backup);
    if (!checked.ok || checked.backup.global.activeProfile !== profile) {
      throw sentenceError('mkbw.facts.backupIncomplete');
    }
    if (unreadableRecord.value !== null) {
      // S2PB-5: never store anything under an unreadable record key.
      baselineErrorMsg.value = msg('mkbw.storage.backupSaveFailed');
      throw sentenceError('mkbw.storage.backupSaveFailed');
    }
    const existing = loadValidatedBaseline(kbKey, profile);
    // L2: never replace or delete a backup saved under another `mkb-backup/<n>` schema version.
    if ('newer' in existing) {
      bump();
      throw sentenceError('mkbw.e7.newerVersion');
    }
    const wasDamaged = Boolean(opts.notifyIfDamaged && 'damaged' in existing);
    if (activeNoSerial.value) {
      // WR5: noserial baselines live in connection memory only, never persisted to localStorage.
      connNoserialBaselines.set(profile, checked.backup);
      baselineErrorMsg.value = null;
      if (wasDamaged) recordReplacedDamagedNotice(profile);
      bump();
      return;
    }
    const board = checked.backup.identity.boardIdHex;
    const id = `${board}-p${profile}-${Date.now().toString(36)}-${++backupSeq}`;
    if (!writeStoredBackup(id, checked.backup)) {
      baselineErrorMsg.value = msg('mkbw.storage.backupSaveFailed');
      throw sentenceError('mkbw.storage.backupSaveFailed');
    }
    let oldId: string | undefined;
    const saved = mutateStoredRecord(kbKey, false, (rec) => {
      oldId = rec.baselines[profile];
      rec.baselines[profile] = id;
    });
    if (!saved) {
      removeStoredBackup(id);
      baselineErrorMsg.value = msg('mkbw.storage.backupSaveFailed');
      throw sentenceError('mkbw.storage.backupSaveFailed');
    }
    if (oldId && oldId !== id) removeStoredBackup(oldId);
    baselineErrorMsg.value = null;
    if (wasDamaged) recordReplacedDamagedNotice(profile);
    bump();
  }

  function getBaseline(profile = device.activeProfile): MkbwBackup | null {
    void rev.value;
    const kbKey = activeKbKey.value;
    if (!kbKey) return null;
    // F-G-6 item 2: only a validated (usable) baseline counts as present for display, Download, card, banner, and auto-replace.
    const res = loadValidatedBaseline(kbKey, profile);
    return 'backup' in res ? res.backup : null;
  }

  function hasBaseline(profile = device.activeProfile): boolean {
    return getBaseline(profile) !== null;
  }

  /**
   * Follows the mode observed during an exclusive backup read AFTER the exclusive read ends (§14.5.1).
   * When `changed` is true (a mid-backup flip occurred), always calls `followKeyboardMode` even if `keyboardMode`
   * was still `null` so a connect-time `layer0` from the old mode is refreshed; otherwise uses `noteKeyboardMode`
   * first so the initial confirmation on a connection sends 0 extra frames and 0 toasts.
   */
  async function followReadModeAfterExclusive(readMode: number | null, connAtStart: number, changed = false): Promise<void> {
    if (readMode === null) return;
    if (device.connection !== connAtStart || !device.connected || device.support !== 'generic') return;
    const seen = device.keyboardMode;
    if (changed) {
      await device.followKeyboardMode(readMode, 0, { from: seen }).catch(() => undefined);
    } else if (device.noteKeyboardMode(readMode)) {
      await device.followKeyboardMode(readMode, 0, { from: seen }).catch(() => undefined);
    }
  }

  /**
   * After a good facts read under a verified mode, adopt layer 0 from the keymap just read when it differs
   * from `device.layer0` (e.g. mode switched between connect-time layer-0 read and the first `02 04 01`, R3).
   * Sends 0 frames; skipped if connection, profile, or mode moved on meanwhile.
   */
  function adoptVerifiedLayer0(
    backup: MkbwBackup,
    connAtStart: number,
    profAtStart: number,
    readMode: number | null,
  ): void {
    if (readMode === null) return;
    if (
      device.connection !== connAtStart
      || device.activeProfile !== profAtStart
      || !device.connected
      || device.support !== 'generic'
      || device.keyboardMode !== readMode
    ) {
      return;
    }
    const layer0Map = backup.keymap['0'];
    if (!layer0Map || device.keys.length === 0) return;
    const nextCodes = device.keys.map((k) => layer0Map[`${k.row},${k.col}`]?.value ?? device.layer0[k.id] ?? 0);
    const nextUnread = device.keys
      .filter((k) => !(`${k.row},${k.col}` in layer0Map) && device.layer0Unread.has(k.id))
      .map((k) => k.id);
    const changed = nextCodes.length !== device.layer0.length
      || nextUnread.length !== device.layer0Unread.size
      || nextCodes.some((c, i) => device.layer0[i] !== c);
    if (changed) device.setLayer0(nextCodes, nextUnread);
  }

  /**
   * Facts read for auto-resume (case 2) and profile change (case 3) (§14.3.1 S2PB-1, D1, v6.50 §14.5.1).
   * Keeps the read as baseline ONLY when that profile has none (never replaces an existing baseline).
   * Retries once immediately after a mode change during the read; follows the mode after the exclusive read ends.
   * Failure sets `factsReadError`, leaves writes off, sets NO stop.
   */
  async function runFactsRead(opts: { saveBaselineIfMissing: boolean }): Promise<boolean> {
    const connAtStart = device.connection;
    const profAtStart = device.activeProfile;
    const kbKeyAtStart = activeKbKey.value;
    if (!device.connected || device.support !== 'generic' || !kbKeyAtStart) return false;
    // L1: check before reading so stray RAM read while blocked is never persisted if state clears mid-read.
    const canStoreAtStart = opts.saveBaselineIfMissing && canAutoStoreBaseline(kbKeyAtStart);
    const mySeq = ++factsReadSeq;
    let sawModeChange = false;
    let modeToFollow: number | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { backup, nextConnFacts, nextProfileFacts, readMode } = await device.withTransport(
          (t) => readProfileBackupFromTransport(t),
          { exclusive: true, what: tr('mkbw.backup.what') },
        );
        if (
          device.connection !== connAtStart
          || device.activeProfile !== profAtStart
          || activeKbKey.value !== kbKeyAtStart
          || nextProfileFacts.profile !== profAtStart
          || mySeq !== factsReadSeq
          || !device.connected
          || device.support !== 'generic'
        ) {
          return false;
        }
        // F-G-5(b): reject an incomplete or wrong-profile backup before storing or applying facts.
        const checked = validateBackupFile(backup);
        if (!checked.ok || checked.backup.global.activeProfile !== profAtStart) {
          setFactsReadError(profAtStart, msg('mkbw.facts.backupIncomplete'));
          bump();
          return false;
        }
        // L1: re-sync storage and re-check clear state right before storing (a stop/entry from another tab can appear mid-read).
        if (canStoreAtStart && canAutoStoreBaseline(kbKeyAtStart) && !hasBaseline(profAtStart)) {
          storeBaselineForProfile(profAtStart, checked.backup, { notifyIfDamaged: true });
        }
        applyFacts(nextConnFacts, nextProfileFacts);
        await followReadModeAfterExclusive(readMode, connAtStart, sawModeChange);
        if (!sawModeChange) adoptVerifiedLayer0(checked.backup, connAtStart, profAtStart, readMode);
        return true;
      } catch (err) {
        if (err instanceof BackupModeChangedError) {
          sawModeChange = true;
          modeToFollow = err.newMode;
          if (
            attempt === 0
            && device.connection === connAtStart
            && device.activeProfile === profAtStart
            && activeKbKey.value === kbKeyAtStart
            && mySeq === factsReadSeq
            && device.connected
            && device.support === 'generic'
          ) {
            continue;
          }
        }
        if (device.connection === connAtStart && activeKbKey.value === kbKeyAtStart && mySeq === factsReadSeq) {
          // F-G-2 / F-G-4 / F-G-8: surface MkbwSentenceError verbatim and tag the error with profAtStart.
          setFactsReadError(
            profAtStart,
            err instanceof MkbwSentenceError
              ? (err.descriptor ?? { raw: err.message })
              : msg('mkbw.facts.readFailed', { error: readErrorDesc(err) }),
          );
          bump();
          if (modeToFollow !== null) {
            await followReadModeAfterExclusive(modeToFollow, connAtStart, true);
          }
        }
        return false;
      }
    }
    return false;
  }

  /** Unchained body of rebackupProfile (v6.44 (R-a), v6.45 C4C-R1, v6.50 §14.5.1). */
  async function rebackupProfileBody(
    pressConn: number,
    pressKbKey: string,
    pressProfile: number,
    opts: { now?: Date } = {},
  ): Promise<MkbwBackupExport> {
    // L2: refuse manual re-backup immediately when the stored baseline belongs to another schema version.
    if ('newer' in loadValidatedBaseline(pressKbKey, pressProfile)) {
      bump();
      throw sentenceError('mkbw.e7.newerVersion');
    }
    let res: Awaited<ReturnType<typeof readProfileBackupFromTransport>>;
    try {
      res = await device.withTransport(
        (t) => readProfileBackupFromTransport(t),
        { exclusive: true, what: tr('mkbw.backup.what') },
      );
    } catch (err) {
      if (err instanceof BackupModeChangedError) {
        await followReadModeAfterExclusive(err.newMode, pressConn, true);
      }
      throw err;
    }
    const { backup, nextConnFacts, nextProfileFacts, readMode } = res;
    if (
      !device.connected
      || device.support !== 'generic'
      || device.connection !== pressConn
      || activeKbKey.value !== pressKbKey
    ) {
      const m = msg('error.notConnected');
      const text = formatMessage(m);
      useToast().show(text, 'error');
      throw new ReportedError(text, m);
    }
    if (device.activeProfile !== pressProfile || backup.global.activeProfile !== pressProfile) {
      const m = msg('mkbw.backup.profileChanged');
      const text = formatMessage(m);
      useToast().show(text, 'error');
      throw new ReportedError(text, m);
    }
    const profile = backup.global.activeProfile;
    storeBaselineForProfile(profile, backup);
    applyFacts(nextConnFacts, nextProfileFacts);
    if (!writesEnabled.value && !restoreRunning.value) {
      syncUnionFromStorage(pressKbKey, activeNoSerial.value);
      if (
        sessionStop.value === null
        && allGlobalChecksPass.value
        && !hasBlockingJournal.value
        && !pageMap.get(pressKbKey)?.dirty
      ) {
        // F-G-6 item 6: already running inside the facts chain, so call the unchained auto-on body directly (never scheduleAutoOn).
        await tryAutoResume();
      } else {
        syncGrant();
      }
    } else {
      syncGrant();
    }
    bump();
    await followReadModeAfterExclusive(readMode, pressConn);
    const fileName = backupFileName(backup.identity.boardIdHex, profile, opts.now);
    const json = `${JSON.stringify(backup, null, 2)}\n`;
    return { backup, fileName, json };
  }

  /** Manual re-backup ("Sao lưu lại", §14.5 item 3, v6.44 (R-a), v6.44b V44-6, v6.45 C4C-R1): replaces the active profile's baseline. */
  function rebackupProfile(opts: { now?: Date } = {}): Promise<MkbwBackupExport> {
    if (restoreRunning.value) {
      const m = msg('mkbw.restore.running');
      const text = formatMessage(m);
      useToast().show(text, 'error');
      return Promise.reject(new ReportedError(text, m));
    }
    const pressConn = device.connection;
    const pressKbKey = activeKbKey.value;
    const pressProfile = device.activeProfile;
    return enqueueFactsTask(() => rebackupProfileBody(pressConn, pressKbKey!, pressProfile, opts), {
      expectedProfile: pressProfile,
      onStale: () => {
        const m = msg('error.notConnected');
        const text = formatMessage(m);
        useToast().show(text, 'error');
        throw new ReportedError(text, m);
      },
      onProfileChanged: () => {
        const m = msg('mkbw.backup.profileChanged');
        const text = formatMessage(m);
        useToast().show(text, 'error');
        throw new ReportedError(text, m);
      },
    });
  }

  /** Unchained body of probeFeatures (v6.44 (R-a), v6.45 C4C-R1, v6.50 §14.5.1). */
  async function probeFeaturesBody(pressConn: number, pressKbKey: string): Promise<void> {
    const profAtStart = device.activeProfile;
    let res: Awaited<ReturnType<typeof readProfileBackupFromTransport>>;
    try {
      res = await device.withTransport(
        (t) => readProfileBackupFromTransport(t),
        { exclusive: true, what: tr('mkbw.backup.what') },
      );
    } catch (err) {
      if (err instanceof BackupModeChangedError) {
        await followReadModeAfterExclusive(err.newMode, pressConn, true);
      }
      throw err;
    }
    const { nextConnFacts, nextProfileFacts, readMode } = res;
    if (
      !device.connected
      || device.support !== 'generic'
      || device.connection !== pressConn
      || activeKbKey.value !== pressKbKey
    ) {
      useToast().show(tr('error.notConnected'), 'error');
      return;
    }
    if (device.activeProfile !== profAtStart || nextProfileFacts.profile !== profAtStart) return;
    applyFacts(nextConnFacts, nextProfileFacts);
    syncGrant();
    await followReadModeAfterExclusive(readMode, pressConn);
  }

  /** Probing per-feature facts without saving a backup (useful for card checks or tests, v6.44 (R-a), v6.44b V44-6, v6.45 C4C-R1). */
  function probeFeatures(): Promise<void> {
    if (restoreRunning.value) {
      useToast().show(tr('mkbw.restore.running'), 'error');
      return Promise.resolve();
    }
    const pressConn = device.connection;
    const pressKbKey = activeKbKey.value;
    return enqueueFactsTask(() => probeFeaturesBody(pressConn, pressKbKey!), {
      onStale: () => {
        useToast().show(tr('error.notConnected'), 'error');
      },
    });
  }

  /** Auto-on sequence (DESIGN v6.49 P1 / P2 / P3; §14.3.1 case 2, S2PB-1): runs the facts read BEFORE issuing any grant (kills MW9-25). */
  async function tryAutoResume(): Promise<boolean> {
    const t = device.transport;
    const kbKey = activeKbKey.value;
    if (!(t instanceof BaseTransport) || t.support !== 'generic' || !device.connected || !kbKey) return false;
    if (restoreRunning.value) return false;
    syncUnionFromStorage(kbKey, activeNoSerial.value);
    if (sessionStop.value !== null || !allGlobalChecksPass.value || hasBlockingJournal.value) return false;
    if (pageMap.get(kbKey)?.dirty) return false;

    const connAtStart = device.connection;
    const profAtStart = device.activeProfile;
    return withBackupRead(connAtStart, profAtStart, async () => {
      if (!factsReadDone.value || !profileFactsReady.value || !hasBaseline(profAtStart)) {
        const ok = await runFactsRead({ saveBaselineIfMissing: true });
        if (!ok) {
          if (device.connection === connAtStart && device.connected && activeKbKey.value === kbKey) {
            writesEnabled.value = false;
            syncGrant();
          }
          return false;
        }
      }
      if (
        device.connection !== connAtStart
        || device.activeProfile !== profAtStart
        || !device.connected
        || device.support !== 'generic'
        || activeKbKey.value !== kbKey
        || restoreRunning.value
      ) {
        return false;
      }
      syncUnionFromStorage(kbKey, activeNoSerial.value);
      if (
        sessionStop.value !== null
        || !allGlobalChecksPass.value
        || hasBlockingJournal.value
        || pageMap.get(kbKey)?.dirty
      ) {
        writesEnabled.value = false;
        syncGrant();
        return false;
      }

      // F-G-5(b) / L2 / L4: never grant writes unless a freshly validated baseline loads for this profile.
      const loaded = loadValidatedBaseline(kbKey, profAtStart);
      if (!('backup' in loaded)) {
        writesEnabled.value = false;
        setFactsReadError(profAtStart, msg('newer' in loaded ? 'mkbw.e7.newerVersion' : 'mkbw.facts.backupIncomplete'));
        syncGrant();
        bump();
        return false;
      }

      writesEnabled.value = true;
      const granted = syncGrant();
      if (!granted.ok) {
        writesEnabled.value = false;
        bump();
        return false;
      }
      bump();
      return true;
    });
  }

  /** Unchained body of retryFactsRead (v6.44 (R-a), v6.45 C4C-R1, DESIGN v6.49 P1 / P4 / D-1). */
  async function retryFactsReadBody(pressConn: number, pressKbKey: string): Promise<boolean> {
    const noSerial = activeNoSerial.value;
    // DESIGN v6.49 D-1: flush any dirty page-lifetime map entries and union storage BEFORE checking `dirty`.
    if (pageMap.get(pressKbKey)?.dirty && checkStorageAvailable()) {
      if (flushDirtyPageEntry(pressKbKey, noSerial)) {
        if (isStopSaveFailedError()) {
          enableErrorMsg.value = null;
        }
        bump();
      }
    }
    syncUnionFromStorage(pressKbKey, noSerial);
    if (pageMap.get(pressKbKey)?.dirty) {
      enableErrorMsg.value = msg('mkbw.storage.stopSaveFailed');
      syncGrant();
      bump();
      return false;
    }
    if ('newer' in loadValidatedBaseline(pressKbKey, device.activeProfile)) {
      writesEnabled.value = false;
      setFactsReadError(device.activeProfile, msg('mkbw.e7.newerVersion'));
      syncGrant();
      bump();
      return false;
    }
    return withBackupRead(pressConn, device.activeProfile, async () => {
      const canStoreBefore = canAutoStoreBaseline(pressKbKey);
      let ok = await runFactsRead({ saveBaselineIfMissing: true });
      if (
        !device.connected
        || device.support !== 'generic'
        || device.connection !== pressConn
        || activeKbKey.value !== pressKbKey
      ) {
        useToast().show(tr('error.notConnected'), 'error');
        return false;
      }
      if (!ok) {
        const loadedOnFail = loadValidatedBaseline(pressKbKey, device.activeProfile);
        if (!('backup' in loadedOnFail)) {
          if (writesEnabled.value) writesEnabled.value = false;
          if ('newer' in loadedOnFail) setFactsReadError(device.activeProfile, msg('mkbw.e7.newerVersion'));
        }
        syncGrant();
        bump();
        return false;
      }
      const kbKey = activeKbKey.value;
      syncUnionFromStorage(kbKey, activeNoSerial.value);
      if (
        sessionStop.value === null
        && allGlobalChecksPass.value
        && !hasBlockingJournal.value
        && !pageMap.get(kbKey)?.dirty
        && !restoreRunning.value
      ) {
        // L1: if the initial read skipped storing because a blocker cleared mid-read, take a clean read now before granting.
        if (!canStoreBefore && !hasBaseline(device.activeProfile)) {
          ok = await runFactsRead({ saveBaselineIfMissing: true });
          if (!ok || !device.connected || device.support !== 'generic' || device.connection !== pressConn || activeKbKey.value !== pressKbKey) {
            syncGrant();
            bump();
            return false;
          }
        }
        // F-G-5(b) / L2 / L4: never grant writes unless a freshly validated baseline loads for the active profile.
        const loaded = loadValidatedBaseline(kbKey, device.activeProfile);
        if (!('backup' in loaded)) {
          writesEnabled.value = false;
          setFactsReadError(device.activeProfile, msg('newer' in loaded ? 'mkbw.e7.newerVersion' : 'mkbw.facts.backupIncomplete'));
          syncGrant();
          bump();
          return false;
        }
        const wasEnabled = writesEnabled.value;
        writesEnabled.value = true;
        const g = syncGrant();
        if (!g.ok && !wasEnabled) writesEnabled.value = false;
      } else {
        syncGrant();
      }
      bump();
      return true;
    });
  }

  /** "Đọc lại" button after a failed facts read or blocked dirty map (§14.3.1, v6.44 (R-a), v6.44b V44-6, v6.45 C4C-R1, DESIGN v6.49 P1 / P3 / D-1). */
  function retryFactsRead(): Promise<boolean> {
    if (restoreRunning.value) {
      useToast().show(tr('mkbw.restore.running'), 'error');
      return Promise.resolve(false);
    }
    const pressConn = device.connection;
    const pressKbKey = activeKbKey.value;
    const pressProf = device.activeProfile;
    return enqueueFactsTask(() => retryFactsReadBody(pressConn, pressKbKey!), {
      backupRead: { conn: pressConn, profile: pressProf },
      onStale: () => {
        useToast().show(tr('error.notConnected'), 'error');
        return false;
      },
    });
  }

  /**
   * Case-3 facts read (§14.3.1, C3-R1, DESIGN v6.49 P3, F-G-6 item 3): reads the active profile's facts while writes are
   * already on (after a profile change, clearing replug check, or Keep). Keeps C3-R1 (writes stay on for global kinds on
   * read failure) ONLY when the active profile already has a usable baseline; otherwise turns `writesEnabled` off so no
   * profile stays granted without a validated baseline.
   */
  async function runCase3FactsRead(conn: number, prof: number): Promise<void> {
    if (device.connection !== conn || device.activeProfile !== prof || !device.connected) return;
    await withBackupRead(conn, prof, async () => {
      const ok = await runFactsRead({ saveBaselineIfMissing: true });
      if (device.connection !== conn || device.activeProfile !== prof || !device.connected) return;
      const kbKey = activeKbKey.value;
      // L1: if a dirty page map prevented storing the baseline during the read and can now flush, flush it and re-read cleanly before granting.
      if (ok && kbKey && pageMap.get(kbKey)?.dirty && checkStorageAvailable()) {
        if (flushDirtyPageEntry(kbKey, activeNoSerial.value)) {
          if (isStopSaveFailedError()) enableErrorMsg.value = null;
          bump();
          const postFlush = loadValidatedBaseline(kbKey, prof);
          if (!('backup' in postFlush) && !('newer' in postFlush)) {
            await runFactsRead({ saveBaselineIfMissing: true });
            if (device.connection !== conn || device.activeProfile !== prof || !device.connected) return;
          }
        }
      }
      const loaded = kbKey ? loadValidatedBaseline(kbKey, prof) : ({ missing: true } as const);
      if (!('backup' in loaded)) {
        writesEnabled.value = false;
        if ('newer' in loaded) {
          setFactsReadError(prof, msg('mkbw.e7.newerVersion'));
        } else if (!hasFactsReadErrorFor(prof) && kbKey && canAutoStoreBaseline(kbKey)) {
          // F-G-6 item 7 / L1 / D-1: never stamp backupIncomplete when saving was skipped because the store is blocked (dirty map, journal, stop).
          setFactsReadError(prof, msg('mkbw.facts.backupIncomplete'));
        }
      }
      syncGrant();
      bump();
    });
  }

  async function waitForFactsRead(): Promise<void> {
    while (pendingFactsRead) {
      const cur = pendingFactsRead;
      await cur;
      if (pendingFactsRead === cur) break;
    }
  }

  function enqueueFactsTask<T>(
    fn: () => Promise<T>,
    opts: {
      onStale?: () => T | Promise<T>;
      expectedProfile?: number;
      onProfileChanged?: () => T | Promise<T>;
      backupRead?: { conn: number; profile: number };
    } = {},
  ): Promise<T> {
    // §14.12 (v6.44b V44-4): start nothing new in the chain while this session's restore owns the keyboard.
    if (restoreRunning.value) {
      return Promise.reject(new ReportedError(tr('mkbw.restore.running')));
    }
    const readToken = opts.backupRead ? beginBackupRead(opts.backupRead.conn, opts.backupRead.profile) : null;
    const releaseRead = (): void => {
      if (readToken !== null) endBackupRead(readToken);
    };
    // §14.12 (v6.45 C4C-R1): record connection, keyboard key, and transport at enqueue time.
    const queuedConn = device.connection;
    const queuedKbKey = activeKbKey.value;
    const queuedTransport = device.transport;
    const run = (): Promise<T> => {
      const stale = !device.connected
        || device.support !== 'generic'
        || device.connection !== queuedConn
        || device.transport !== queuedTransport
        || !queuedKbKey
        || activeKbKey.value !== queuedKbKey;
      if (stale) {
        releaseRead();
        if (opts.onStale) return Promise.resolve().then(() => opts.onStale!());
        return Promise.reject(new ReportedError(tr('error.notConnected')));
      }
      if (opts.expectedProfile !== undefined && device.activeProfile !== opts.expectedProfile) {
        releaseRead();
        if (opts.onProfileChanged) return Promise.resolve().then(() => opts.onProfileChanged!());
        return Promise.reject(new ReportedError(tr('mkbw.backup.profileChanged')));
      }
      const p = fn();
      return readToken === null ? p : p.finally(releaseRead);
    };
    const prev = pendingFactsRead;
    const result = prev ? prev.then(run, run) : run();
    const chain = result.then(() => undefined, () => undefined);
    pendingFactsRead = chain;
    void chain.finally(() => {
      if (pendingFactsRead === chain) pendingFactsRead = null;
    });
    return result;
  }

  function scheduleFactsTask(fn: () => Promise<unknown>, backupRead?: { conn: number; profile: number }): void {
    // §14.12 (v6.44b V44-4, v6.45 C4C-R1): drop while restore runs or if connection changed before turn.
    if (restoreRunning.value) return;
    void enqueueFactsTask(fn, { onStale: () => undefined, ...(backupRead ? { backupRead } : {}) }).catch(() => undefined);
  }

  /** DESIGN v6.49 P1 / P3: queue auto-on on the facts chain, guarded on `(conn, prof)`, marking `backupReading` while pending. */
  function scheduleAutoOn(conn: number, prof: number): void {
    scheduleFactsTask(async () => {
      if (device.connection !== conn || device.activeProfile !== prof || !device.connected) return;
      await tryAutoResume();
    }, { conn, profile: prof });
  }

  // ------------------------------------------------------------------ Connection & profile watchers

  function handleConnectionSync(): void {
    const isNowGeneric = device.status === 'connected' && device.support === 'generic' && device.info !== null;
    const connChanged = device.connection !== boundConnection;

    if (connChanged || (wasConnectedGeneric && !isNowGeneric)) {
      if (wasConnectedGeneric) finalizeNoserialConnection();
      resetConnectionLocalState();
      activeKbKey.value = null;
      activeNoSerial.value = false;
      activeConnId = '';
      connEntrySeq = 0;
      reportedProfileCount.value = null;
      wasConnectedGeneric = false;
      boundConnection = device.connection;
    }

    if (isNowGeneric && !wasConnectedGeneric) {
      const info = device.info!;
      const { key, noSerial } = keyboardKeyFor(info.boardIdHex, info.serialHex);
      activeKbKey.value = key;
      activeNoSerial.value = noSerial;
      // V14-1: every generic connection gets a unique `<conn>` id so journal entry ids `"<conn>:<n>"` never collide across pages.
      activeConnId = randomConnId();
      connEntrySeq = 0;
      reportedProfileCount.value = detectInitProfileCount();
      wasConnectedGeneric = true;
      hydratePageEntry(key, noSerial);
      bump();
      // C3 (§14.11): automatically check blocking journal entries on connect BEFORE any grant or auto-resume.
      if (hasBlockingJournal.value) {
        const conn = device.connection;
        const prof = device.activeProfile;
        scheduleFactsTask(async () => {
          if (device.connection !== conn || device.activeProfile !== prof || !device.connected) return;
          // v6.44 (R-a): inside a chain task, call the unchained body to avoid deadlock.
          if (hasBlockingJournal.value) await runReplugCheckBody();
        });
      } else if (sessionStop.value === null && allGlobalChecksPass.value && !pageMap.get(key)?.dirty && !writesEnabled.value && !backupReading.value) {
        // DESIGN v6.49 P1 / S2PB-1 (MW9-25): auto-on runs the facts read asynchronously (including noserial); NEVER grants synchronously before reading facts!
        scheduleAutoOn(device.connection, device.activeProfile);
      }
    } else {
      bump();
    }
  }

  watch(
    [() => device.connection, () => device.status, () => device.support],
    () => handleConnectionSync(),
    { flush: 'sync', immediate: true },
  );

  // DESIGN v6.49 P5: step 4 is removed, so finish an armed retry-after-update automatically when unlocked on a
  // connection (at most once per connection, never during a restore).
  let autoRetryConnection = -1;
  watch(
    [retryAfterUpdateReady, restoreRunning, () => device.connection],
    ([ready, restoring, conn]) => {
      if (!ready || restoring || conn === autoRetryConnection) return;
      autoRetryConnection = conn;
      const res = enableWritesInternal({ tryAgainAfterUpdate: true });
      if (!res.ok) {
        enableErrorMsg.value = res.reasonMsg;
        bump();
      }
    },
    { flush: 'sync' },
  );

  /**
   * Shared profile-watcher work for `device.activeProfile` changes and post-restore `finally` (DESIGN v6.44b V44-3):
   * schedules once through the chain the replug check, case-3 facts read, or auto-resume under each guard.
   */
  function scheduleProfileWatcherWork(conn: number, prof: number, kbKey: string): void {
    if (hasBlockingJournal.value) {
      scheduleFactsTask(async () => {
        if (device.connection !== conn || device.activeProfile !== prof || !device.connected) return;
        // v6.44 (R-a): inside a chain task, call the unchained body to avoid deadlock.
        if (hasBlockingJournal.value) await runReplugCheckBody();
        if (device.connection !== conn || device.activeProfile !== prof || !device.connected) return;
        if (writesEnabled.value && (!profileFactsReady.value || !hasBaseline(prof)) && sessionStop.value === null && allGlobalChecksPass.value && !hasBlockingJournal.value) {
          await runCase3FactsRead(conn, prof);
        }
      });
    } else if (writesEnabled.value && sessionStop.value === null && allGlobalChecksPass.value) {
      if (!profileFactsReady.value || !hasBaseline(prof)) {
        scheduleFactsTask(() => runCase3FactsRead(conn, prof), { conn, profile: prof });
      }
    } else if (
      !writesEnabled.value
      && !backupReading.value
      && sessionStop.value === null
      && boardStop.value === null
      && allGlobalChecksPass.value
      && !pageMap.get(kbKey)?.dirty
    ) {
      // DESIGN v6.49 P1 / D-2 / C3-R4: switching to a clear profile (or ending a restore) while writes are off runs auto-on.
      scheduleAutoOn(conn, prof);
    }
  }

  // D1 / V14-3 / MW6-11 (§14.3.1 case 3, §14.11, MW9-27, MW9-38): profile change drops profile-tagged kinds from the
  // grant AT ONCE (or ends the grant synchronously when the new profile has blocking journal entries), then schedules
  // the replug check if blocking entries exist, or reads the new profile's facts ONLY while writes are on.
  watch(
    () => device.activeProfile,
    (nextProf, prevProf) => {
      if (nextProf === prevProf || !wasConnectedGeneric || device.status !== 'connected' || device.support !== 'generic') return;
      // §14.12 (v6.44b V44-3, V44-4): phase 1 moves activeProfile on purpose; restore's finally runs this work once.
      if (restoreRunning.value) return;
      const kbKey = activeKbKey.value;
      bump();
      // L2: switching onto a profile whose stored backup has another schema version drops writes immediately without reading/replacing it.
      if (kbKey && 'newer' in loadValidatedBaseline(kbKey, nextProf)) {
        writesEnabled.value = false;
      }
      // profileFactsReady is now false (profile !== nextProf) -> syncGrant immediately narrows Lock 1 without profile-tagged kinds
      // (or ends the grant synchronously via t.endGenericWrites() when hasBlockingJournal or newer-backup E7 holds).
      syncGrant();
      bump();
      if (!kbKey) return;
      scheduleProfileWatcherWork(device.connection, nextProf, kbKey);
    },
    { flush: 'sync' },
  );

  // S2F-1 / S2F-R1 (§14.7 WR10, kills MW6-35): rows recompute FIRST (`bump()`), then `syncGrant()` narrows Lock 1 to match.
  watch(
    () => device.addressFailureTick,
    () => {
      if (!wasConnectedGeneric || device.status !== 'connected' || device.support !== 'generic') return;
      // §14.12 (v6.44b V44-3, V44-4): deferred until restore's finally runs bump() + syncGrant().
      if (restoreRunning.value) return;
      bump();
      syncGrant();
    },
    { flush: 'sync' },
  );

  // DESIGN v6.50 §14.11.1 (M3-1): when the app's mode changes, clear otherModeJournalIds (goneJournalIds is light-only);
  // when a blocking entry has a mode (and no restore runs), run the replug check at once through the facts-task chain.
  watch(
    () => device.keyboardMode,
    (nextMode, prevMode) => {
      if (nextMode === prevMode || nextMode === null || prevMode === null) return;
      if (suppressModeWatchClear) return;
      if (otherModeJournalIds.value.size > 0) otherModeJournalIds.value = new Set();
      if (!wasConnectedGeneric || device.status !== 'connected' || device.support !== 'generic') return;
      if (restoreRunning.value || suppressModeWatchCheck) return;
      const kbKey = activeKbKey.value;
      if (!kbKey) return;
      syncUnionFromStorage(kbKey, activeNoSerial.value);
      if (!blockingJournalEntries.value.some((e) => e.mode !== undefined)) return;
      const conn = device.connection;
      const prof = device.activeProfile;
      scheduleFactsTask(async () => {
        if (device.connection !== conn || device.activeProfile !== prof || device.keyboardMode !== nextMode || !device.connected) return;
        if (blockingJournalEntries.value.some((e) => e.mode !== undefined)) {
          await runReplugCheckBody();
        }
        if (device.connection !== conn || device.activeProfile !== prof || !device.connected) return;
        if (writesEnabled.value && (!profileFactsReady.value || !hasBaseline(prof)) && sessionStop.value === null && allGlobalChecksPass.value && !hasBlockingJournal.value) {
          await runCase3FactsRead(conn, prof);
        }
      });
    },
    { flush: 'sync' },
  );

  // ------------------------------------------------------------------ Retry writes after board stop (DESIGN v6.49 P5, §14.11)

  type InternalEnableResult = { ok: true } | { ok: false; reasonMsg: StoredMessage; denied?: WriteDenyEntry };

  function enableWritesInternal(opts: { tryAgainAfterUpdate?: boolean } = {}): InternalEnableResult {
    if (restoreRunning.value) {
      const reasonMsg = msg('mkbw.restore.running');
      useToast().show(formatMessage(reasonMsg), 'error');
      return { ok: false, reasonMsg };
    }
    enableErrorMsg.value = null;
    const t = device.transport;
    const kbKey = activeKbKey.value;
    if (!(t instanceof BaseTransport) || t.support !== 'generic' || !device.connected || !kbKey) {
      return { ok: false, reasonMsg: msg('error.notConnected') };
    }
    syncUnionFromStorage(kbKey, activeNoSerial.value);

    const checks = globalCheckEntries.value;
    // S2F-5 (§14.11, kills MW6-30, MW6-31): retry after a board stop requires post-click WebHID disconnect + next connection + replug check cleared.
    const retryUpdate = Boolean(
      opts.tryAgainAfterUpdate
      && retryAfterUpdateReady.value,
    );
    for (const c of checks) {
      const hasNewerBackup = 'newer' in loadValidatedBaseline(kbKey, device.activeProfile);
      if (c.id === 'E7' && retryUpdate && unreadableRecord.value === null && !hasNewerBackup) continue;
      if (!c.ok) {
        if (c.id === 'E7' && opts.tryAgainAfterUpdate && pendingRetryAfterUpdate.value) {
          return { ok: false, reasonMsg: msg('mkbw.stop.retryReplugPrompt') };
        }
        return { ok: false, reasonMsg: c.reasonMsg ?? { raw: c.id }, ...(c.denyEntry ? { denied: c.denyEntry } : {}) };
      }
    }
    if (sessionStop.value !== null) {
      return { ok: false, reasonMsg: msg('mkbw.refusal.sessionStopped') };
    }
    if (hasBlockingJournal.value) {
      // v6.47e (P3A-8): nobody may have checked these values yet, so "may differ", never "still differ".
      return { ok: false, reasonMsg: msg('mkbw.refusal.journalBlocking', { k: blockingTargetCount.value }) };
    }
    if (!retryUpdate) {
      return { ok: false, reasonMsg: { raw: refusalReason() } };
    }

    const mem = getOrCreatePageEntry(kbKey);
    if (mem.dirty && !flushDirtyPageEntry(kbKey, activeNoSerial.value)) {
      const reasonMsg = msg('mkbw.storage.stopSaveFailed');
      enableErrorMsg.value = reasonMsg;
      bump();
      return { ok: false, reasonMsg };
    }

    // Clear the board stop in the page map and record (D2: touches only `stop`; leaves `rulesVersion`/`optIn` untouched).
    const prevStop = mem.stop;
    const prevStopMsg = mem.stopReasonMsg;
    mem.stop = null;
    mem.stopReasonMsg = null;
    const saved = mutateStoredRecord(kbKey, activeNoSerial.value, (rec) => {
      rec.stop = null;
    });
    if (!saved) {
      mem.stop = prevStop;
      mem.stopReasonMsg = prevStopMsg;
      const reasonMsg = msg('mkbw.storage.stopSaveFailed');
      enableErrorMsg.value = reasonMsg;
      bump();
      return { ok: false, reasonMsg };
    }
    if (mem.pendingRetry) {
      mem.pendingRetry.detachListener?.();
      mem.pendingRetry = null;
    }
    bump();
    // DESIGN v6.49 P5: run P1's auto-on sequence (facts read storing a baseline only if missing, then grant).
    scheduleAutoOn(device.connection, device.activeProfile);
    return { ok: true };
  }

  /** "Thử ghi lại" after a board stop on a newer build (DESIGN v6.49 P5; §14.11 S2F-5, §14.15 E3/KS1). */
  function enableWrites(opts: { tryAgainAfterUpdate?: boolean } = {}): EnableWritesResult {
    const res = enableWritesInternal(opts);
    return res.ok ? res : { ok: false, reason: formatMessage(res.reasonMsg), ...(res.denied ? { denied: res.denied } : {}) };
  }

  function dismissNoserialNotice(shown: Readonly<Record<string, number>>): void {
    const kbKey = activeKbKey.value;
    if (!kbKey || !activeNoSerial.value) return;
    // S2F-R2 (§14.4.2, §14.4.3, kills MWR5-5, MWR5-8): remove ONLY ids in `shown` and ONLY while stored value <= shown[id].
    const clean: Record<string, number> = {};
    for (const [cid, val] of Object.entries(shown)) {
      if (cid && typeof val === 'number' && Number.isInteger(val) && val >= 1) clean[cid] = val;
    }
    if (Object.keys(clean).length === 0) return;
    const wasDirty = Boolean(pageMap.get(kbKey)?.dirty);
    applyAndPersistNoserialOp(kbKey, { type: 'dismiss', shown: clean });
    // DESIGN v6.49 P1 / D-1: when replaying queued noserial ops clears a dirty map mid-connection, resume auto-on (or re-grant).
    if (wasDirty && !pageMap.get(kbKey)?.dirty) {
      if (isStopSaveFailedError()) {
        enableErrorMsg.value = null;
      }
      if (!writesEnabled.value && sessionStop.value === null && allGlobalChecksPass.value && !hasBlockingJournal.value) {
        scheduleAutoOn(device.connection, device.activeProfile);
      } else if (writesEnabled.value) {
        syncGrant();
      }
    }
    bump();
  }

  /**
   * S2F-5 (§14.11, kills MW6-30, MW6-31): arms "Thử ghi lại" after a board stop on a newer build.
   * Waits for a WebHID `disconnect` event of this device on `navigator.hid` that arrives AFTER this click,
   * then unlocks the §14.4.1 step 1–4 retry flow on the next connection of that keyboard in this page
   * (once that connection's replug check clears any blocking journal entries).
   */
  function requestRetryAfterUpdate(): boolean {
    const kbKey = activeKbKey.value;
    const t = device.transport;
    if (!kbKey || !canRetryAfterUpdate.value || !device.connected || !t) return false;
    const mem = getOrCreatePageEntry(kbKey);
    mem.pendingRetry?.detachListener?.();

    const pending: PendingRetryState = {
      armedAtConnection: device.connection,
      vendorId: t.identity.vendorId,
      productId: t.identity.productId,
      hidDevice: t instanceof HidTransport ? t.hidDevice : null,
      unplugged: false,
      repluggedConnection: null,
      detachListener: null,
    };

    if (typeof navigator !== 'undefined' && navigator.hid && typeof navigator.hid.addEventListener === 'function') {
      const onHidDisconnect = (ev: Event) => {
        const dev = (ev as unknown as { device?: { vendorId?: number; productId?: number } }).device;
        if (!dev) return;
        const matched = pending.hidDevice
          ? dev === pending.hidDevice
          : (dev.vendorId === pending.vendorId && dev.productId === pending.productId);
        if (!matched) return;
        pending.unplugged = true;
        pending.detachListener?.();
        bump();
      };
      navigator.hid.addEventListener('disconnect', onHidDisconnect);
      pending.detachListener = () => {
        navigator.hid.removeEventListener('disconnect', onHidDisconnect);
        pending.detachListener = null;
      };
    }

    mem.pendingRetry = pending;
    bump();
    return true;
  }

  /**
   * S2PB-5 / V14-2 (§14.4.3, kills MW9-32, MW9-37): arm discard of a corrupt stored record (never newer `v`).
   * Does NOT remove the record now, and does NOT remove on a software reconnect: waits for a WebHID `disconnect`
   * event of this device on `navigator.hid` after the confirm, then removes on the next connection if still byte-equal.
   */
  function requestDiscardUnreadableRecord(): boolean {
    const kbKey = activeKbKey.value;
    const un = unreadableRecord.value;
    const t = device.transport;
    if (!kbKey || !un || un.kind !== 'corrupt' || !t) return false;
    const mem = getOrCreatePageEntry(kbKey);
    mem.pendingDiscard?.detachListener?.();

    const pending: PendingDiscardState = {
      expectedRaw: un.raw,
      armedAtConnection: device.connection,
      vendorId: t.identity.vendorId,
      productId: t.identity.productId,
      hidDevice: t instanceof HidTransport ? t.hidDevice : null,
      unplugged: false,
      detachListener: null,
    };

    if (typeof navigator !== 'undefined' && navigator.hid && typeof navigator.hid.addEventListener === 'function') {
      const onHidDisconnect = (ev: Event) => {
        const dev = (ev as unknown as { device?: { vendorId?: number; productId?: number } }).device;
        if (!dev) return;
        const matched = pending.hidDevice
          ? dev === pending.hidDevice
          : (dev.vendorId === pending.vendorId && dev.productId === pending.productId);
        if (!matched) return;
        pending.unplugged = true;
        pending.detachListener?.();
        bump();
      };
      navigator.hid.addEventListener('disconnect', onHidDisconnect);
      pending.detachListener = () => {
        navigator.hid.removeEventListener('disconnect', onHidDisconnect);
        pending.detachListener = null;
      };
    }

    mem.pendingDiscard = pending;
    bump();
    return true;
  }

  // ------------------------------------------------------------------ Journal & Write Log (§14.11, §14.16, S2PB-4, S2PB-6, D2, V14-1)

  function handleLaterSaveFailure(t: Ae64Transport | null, deferToast: boolean, target: 'meta' | 'switch' = 'meta'): void {
    const kbKey = activeKbKey.value;
    if (kbKey) {
      const mem = getOrCreatePageEntry(kbKey);
      if (target === 'switch') mem.switchDirty = true;
      else mem.metaDirty = true;
      mem.dirty = true;
    }
    if (deferToast) {
      pendingLaterSaveFailed = true;
      return;
    }
    const f13Msg = msg('mkbw.storage.stopSaveFailed');
    const f13 = formatMessage(f13Msg);
    if (!boardStop.value && !sessionStop.value) {
      if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(f13);
      writesEnabled.value = false;
      sessionStopRaw.value = { at: new Date().toISOString(), kind: 'storage', reasonMsg: f13Msg };
      bump();
    }
    showStopToast(f13);
  }

  /**
   * S2PB-4 (MW9-29), S2PB-6 (MWR5-2), & V14-1 (MW9-36):
   * Assigns a cross-page unique id `"<conn>:<n>"` and saves the entry (or `noserialOpen[connId]` count) to
   * `localStorage` BEFORE mutating `mem.journal` and BEFORE the job's first frame is sent.
   * Throws `JournalSaveError` if saving fails so nothing is sent and entry is not kept.
   */
  function journalStart(entry: GenericJournalStart): string {
    const kbKey = activeKbKey.value;
    if (!kbKey) throw new JournalSaveError(tr('error.notConnected'));
    syncUnionFromStorage(kbKey, activeNoSerial.value);
    const mem = getOrCreatePageEntry(kbKey);
    if (!activeConnId) activeConnId = randomConnId();

    const id = `${activeConnId}:${++connEntrySeq}`;
    const newEntry: MkbwJournalEntry = {
      id,
      profile: entry.profile,
      kind: entry.kind,
      applied: entry.applied,
      targets: cloneJson(entry.targets),
      state: 'writing',
      ...(entry.kind === 'keymap' && isByte(entry.mode) ? { mode: entry.mode } : {}),
    };

    if (activeNoSerial.value) {
      const nextCount = countOpenTargets([...mem.journal, newEntry]);
      const connId = activeConnId;
      const saved = mutateStoredRecord(kbKey, true, (rec) => {
        if (nextCount > 0) rec.noserialOpen[connId] = nextCount;
        else delete rec.noserialOpen[connId];
      });
      if (!saved) {
        throw new JournalSaveError(tr('mkbw.storage.stopSaveFailed'));
      }
      addLiveJournalId(id);
      mem.journal = [...mem.journal, newEntry];
      mem.noserialOpen[connId] = nextCount;
      connNoserialHadOpen = true;
      bump();
      return id;
    }

    const saved = mutateStoredRecord(kbKey, false, (rec) => {
      // D2 / V14-1: upsert strictly by unique `id`, preserving every other page's entry, stop, and timeouts.
      const idx = rec.journal.findIndex((e) => e.id === id);
      if (idx >= 0) rec.journal[idx] = cloneJson(newEntry);
      else rec.journal.push(cloneJson(newEntry));
    });
    if (!saved) {
      throw new JournalSaveError(tr('mkbw.storage.stopSaveFailed'));
    }
    addLiveJournalId(id);
    mem.journal = [...mem.journal, newEntry];
    bump();
    return id;
  }

  function journalUpdate(id: string, state: 'stray' | 'uncertain' | 'differs'): void {
    removeLiveJournalId(id);
    const kbKey = activeKbKey.value;
    if (!kbKey) return;
    const mem = getOrCreatePageEntry(kbKey);
    mem.journal = mem.journal.map((e) => (e.id === id ? { ...e, state } : e));

    let saved: boolean;
    if (activeNoSerial.value) {
      const nextCount = countOpenTargets(mem.journal);
      const connId = activeConnId;
      if (nextCount > 0) mem.noserialOpen[connId] = nextCount;
      else delete mem.noserialOpen[connId];
      saved = mutateStoredRecord(kbKey, true, (rec) => {
        if (nextCount > 0) rec.noserialOpen[connId] = nextCount;
        else delete rec.noserialOpen[connId];
      });
    } else {
      saved = mutateStoredRecord(kbKey, false, (rec) => {
        rec.journal = rec.journal.map((e) => (e.id === id ? { ...e, state } : e));
      });
    }
    if (!saved) handleLaterSaveFailure(device.transport, true);
    bump();
  }

  function journalRemove(id: string): void {
    removeLiveJournalId(id);
    const kbKey = activeKbKey.value;
    if (!kbKey) return;
    const mem = getOrCreatePageEntry(kbKey);
    mem.journal = mem.journal.filter((e) => e.id !== id);

    let saved: boolean;
    if (activeNoSerial.value) {
      const nextCount = countOpenTargets(mem.journal);
      const connId = activeConnId;
      if (nextCount > 0) mem.noserialOpen[connId] = nextCount;
      else delete mem.noserialOpen[connId];
      saved = mutateStoredRecord(kbKey, true, (rec) => {
        if (nextCount > 0) rec.noserialOpen[connId] = nextCount;
        else delete rec.noserialOpen[connId];
      });
    } else {
      saved = mutateStoredRecord(kbKey, false, (rec) => {
        rec.journal = rec.journal.filter((e) => e.id !== id);
      });
    }
    if (!saved) handleLaterSaveFailure(device.transport, false);
    bump();
  }

  // ------------------------------------------------------------------ Switch record storage (SWL-2)

  /**
   * Saves `first` for all valid keys read in `profile` in one save (re-reading storage and merging by cell).
   * Throws `JournalSaveError` if saving fails or the stored record is unreadable (never overwrites an unreadable record).
   * On `noserial` boards, lives in per-connection page memory only (nothing in `localStorage`).
   */
  function saveSwitchFirsts(profile: number, reads: ReadonlyMap<string, Performance>): void {
    const kbKey = activeKbKey.value;
    if (!kbKey || device.support !== 'generic') throw new JournalSaveError(tr('error.notConnected'));
    if (activeNoSerial.value) {
      if (!activeConnId) activeConnId = randomConnId();
      const cur = noserialSwitchRecords.get(activeConnId) ?? {};
      noserialSwitchRecords.set(activeConnId, withFirsts(cur, profile, reads));
      bump();
      return;
    }
    const inspected = inspectSwitchRecord(kbKey);
    if (inspected.status === 'unreadable' || inspected.status === 'ioError') {
      throw new JournalSaveError(tr('mkbw.storage.stopSaveFailed'));
    }
    const mem = getOrCreatePageEntry(kbKey);
    const storedCells = inspected.status === 'ok' ? inspected.file.cells : {};
    const baseCells = mem.switchDirty ? mergeSwitchCells(storedCells, mem.switchCells) : storedCells;
    const nextCells = withFirsts(baseCells, profile, reads);
    if (!writeSwitchRecord(kbKey, nextCells)) {
      throw new JournalSaveError(tr('mkbw.storage.stopSaveFailed'));
    }
    mem.switchCells = nextCells;
    mem.switchDirty = false;
    mem.dirty = mem.metaDirty || mem.noserialOps.length > 0;
    bump();
  }

  /**
   * Appends a target R/c to `wrote` before an armed frame leaves (re-reading storage and merging by cell).
   * Throws `JournalSaveError` if saving fails, the stored record is unreadable, or the cell has no valid `first` record.
   * On `noserial` boards, lives in per-connection page memory only (nothing in `localStorage`).
   */
  function saveSwitchWrote(profile: number, cell: string, rc: SwitchRC): void {
    const kbKey = activeKbKey.value;
    if (!kbKey || device.support !== 'generic') throw new JournalSaveError(tr('error.notConnected'));
    const key = switchCellKey(profile, cell);
    if (activeNoSerial.value) {
      const cur = activeConnId ? (noserialSwitchRecords.get(activeConnId) ?? {}) : {};
      const next = withWrote(cur, key, rc);
      if (next === cur) throw new JournalSaveError(tr('mkbw.storage.stopSaveFailed'));
      if (!activeConnId) activeConnId = randomConnId();
      noserialSwitchRecords.set(activeConnId, next);
      bump();
      return;
    }
    const inspected = inspectSwitchRecord(kbKey);
    if (inspected.status === 'unreadable' || inspected.status === 'ioError') {
      throw new JournalSaveError(tr('mkbw.storage.stopSaveFailed'));
    }
    const mem = getOrCreatePageEntry(kbKey);
    const storedCells = inspected.status === 'ok' ? inspected.file.cells : {};
    const baseCells = mem.switchDirty ? mergeSwitchCells(storedCells, mem.switchCells) : storedCells;
    const nextCells = withWrote(baseCells, key, rc);
    if (nextCells === baseCells) {
      throw new JournalSaveError(tr('mkbw.storage.stopSaveFailed'));
    }
    if (!writeSwitchRecord(kbKey, nextCells)) {
      throw new JournalSaveError(tr('mkbw.storage.stopSaveFailed'));
    }
    mem.switchCells = nextCells;
    mem.switchDirty = false;
    mem.dirty = mem.metaDirty || mem.noserialOps.length > 0;
    bump();
  }

  /**
   * Appends a differing read-back R/c to `got` (R1). Never throws: updates page memory first and reports
   * any storage failure like `journalUpdate` (without ever overwriting an unreadable record).
   */
  function saveSwitchGot(profile: number, cell: string, rc: SwitchRC): void {
    const kbKey = activeKbKey.value;
    if (!kbKey || device.support !== 'generic') return;
    const key = switchCellKey(profile, cell);
    if (activeNoSerial.value) {
      if (!activeConnId) return;
      const cur = noserialSwitchRecords.get(activeConnId);
      if (!cur) return;
      const next = withGot(cur, key, rc);
      if (next === cur) return;
      noserialSwitchRecords.set(activeConnId, next);
      bump();
      return;
    }
    const mem = getOrCreatePageEntry(kbKey);
    const inspected = inspectSwitchRecord(kbKey);
    if (inspected.status === 'unreadable') {
      // Never overwrite an unreadable or newer record, and do not mark switchDirty (it can never flush).
      pendingLaterSaveFailed = true;
      bump();
      return;
    }
    const baseCells = inspected.status === 'ok'
      ? (mem.switchDirty ? mergeSwitchCells(inspected.file.cells, mem.switchCells) : inspected.file.cells)
      : mem.switchCells;
    const nextCells = withGot(baseCells, key, rc);
    if (nextCells !== baseCells) {
      mem.switchCells = nextCells;
    }
    if (inspected.status === 'ioError') {
      handleLaterSaveFailure(device.transport, true, 'switch');
      bump();
      return;
    }
    if (nextCells === baseCells) return;
    if (!writeSwitchRecord(kbKey, nextCells)) {
      handleLaterSaveFailure(device.transport, true, 'switch');
    } else {
      mem.switchDirty = false;
      mem.dirty = mem.metaDirty || mem.noserialOps.length > 0;
    }
    bump();
  }

  /**
   * Records a spread stop's affected keys (R2): adds a `'stray'` journal entry (`before`) and records `got` (`now`'s R/c)
   * for each changed key in one batched save per key store. Never throws and never overwrites an unreadable record.
   */
  function recordSwitchSpread(profile: number, changed: readonly SwitchSpreadItem[]): void {
    const kbKey = activeKbKey.value;
    if (!kbKey || device.support !== 'generic' || changed.length === 0) return;
    const mem = getOrCreatePageEntry(kbKey);
    if (!activeConnId) activeConnId = randomConnId();

    const newEntries: MkbwJournalEntry[] = changed.map(({ row, col, before }) => ({
      id: `${activeConnId}:${++connEntrySeq}`,
      profile,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: `perf:${row},${col}`, before: cloneJson(before) }],
      state: 'stray',
    }));

    const applySpreadToCells = (cells: SwitchRecordCells): SwitchRecordCells => {
      const beforeReads = new Map<string, Performance>();
      for (const { row, col, before } of changed) beforeReads.set(`${row},${col}`, before);
      let next = withFirsts(cells, profile, beforeReads);
      for (const { row, col, now } of changed) {
        next = withGot(next, switchCellKey(profile, `${row},${col}`), {
          r: now.axisRangeMax,
          c: now.axisCoefficient,
        });
      }
      return next;
    };

    mem.journal = [...mem.journal, ...newEntries];

    if (activeNoSerial.value) {
      const curCells = noserialSwitchRecords.get(activeConnId) ?? {};
      noserialSwitchRecords.set(activeConnId, applySpreadToCells(curCells));
      const nextCount = countOpenTargets(mem.journal);
      const connId = activeConnId;
      mem.noserialOpen[connId] = nextCount;
      connNoserialHadOpen = true;
      const savedJournal = mutateStoredRecord(kbKey, true, (rec) => {
        if (nextCount > 0) rec.noserialOpen[connId] = nextCount;
        else delete rec.noserialOpen[connId];
      });
      if (!savedJournal) handleLaterSaveFailure(device.transport, false, 'meta');
      bump();
      return;
    }

    const savedJournal = mutateStoredRecord(kbKey, false, (rec) => {
      for (const entry of newEntries) {
        const idx = rec.journal.findIndex((e) => e.id === entry.id);
        if (idx >= 0) rec.journal[idx] = cloneJson(entry);
        else rec.journal.push(cloneJson(entry));
      }
    });

    const inspected = inspectSwitchRecord(kbKey);
    let savedSwitch = false;
    if (inspected.status === 'unreadable') {
      // Never overwrite an unreadable or newer record; do not poison switchDirty for ordinary writes.
      savedSwitch = true;
    } else {
      const storedCells = inspected.status === 'ok' ? inspected.file.cells : {};
      const baseCells = inspected.status === 'ok'
        ? (mem.switchDirty ? mergeSwitchCells(storedCells, mem.switchCells) : storedCells)
        : mem.switchCells;
      const nextCells = applySpreadToCells(baseCells);
      mem.switchCells = nextCells;
      if (inspected.status === 'ok' || inspected.status === 'missing') {
        savedSwitch = writeSwitchRecord(kbKey, nextCells);
      }
      if (!savedSwitch) mem.switchDirty = true;
      else mem.switchDirty = false;
    }

    if (!savedJournal) mem.metaDirty = true;
    mem.dirty = mem.metaDirty || mem.noserialOps.length > 0 || mem.switchDirty;

    if (!savedJournal || !savedSwitch) {
      handleLaterSaveFailure(device.transport, false, savedJournal ? 'switch' : 'meta');
    }
    bump();
  }

  function recordWriteLog(entry: GenericWriteLogRecord): void {
    const clean = sanitizeWriteLogRecord(entry);
    const next = [...writeLog.value, clean];
    if (next.length > MKBW_WRITE_LOG_MAX) next.splice(0, next.length - MKBW_WRITE_LOG_MAX);
    writeLog.value = next;
  }

  // ------------------------------------------------------------------ Stops & Timeouts (§14.11, WR7, WR15/C1, F13, S2PB-4)

  function showStopToast(text: string): void {
    // §14.11 (v6.30, MW6-59), v6.48: "Cách khôi phục" opens Settings at the write card.
    useToast().show(text, 'error', 10000, recoveryToastAction());
  }

  function consumeLaterSaveFailed(thisSaveOk: boolean): boolean {
    const failed = !thisSaveOk || pendingLaterSaveFailed;
    pendingLaterSaveFailed = false;
    return failed;
  }

  function setBoardStop(t: Ae64Transport, info: GenericBatchFailureInfo, reasonMsg: MessageDesc): string {
    const kbKey = activeKbKey.value;
    const reason = formatMessage(reasonMsg);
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
      // §14.4.3 F13: write to page-lifetime memory map FIRST, then localStorage (D2: changes only `stop`).
      const mem = getOrCreatePageEntry(kbKey);
      mem.pendingRetry?.detachListener?.();
      mem.pendingRetry = null;
      mem.stop = record;
      mem.stopReasonMsg = { at: record.at, build: record.build, reason: record.reason, msg: reasonMsg };
      saved = mutateStoredRecord(kbKey, activeNoSerial.value, (rec) => {
        rec.stop = cloneJson(record);
      });
      if (!saved) {
        mem.metaDirty = true;
        mem.dirty = true;
      }
    }
    const anyFailed = consumeLaterSaveFailed(saved);
    bump();
    showStopToast(anyFailed ? `${reason} ${tr('mkbw.storage.stopSaveFailed')}` : reason);
    return reason;
  }

  function onBoardStop(t: Ae64Transport, info: GenericBatchFailureInfo): string {
    // v6.44 / F-G-4 / v6.49b: board stop stores and returns the stop toast's descriptor & sentence, never raw info.reason.
    const reasonMsg = msg('mkbw.stop.boardToast', { name: device.displayName, what: labelDescOf(info) });
    info.reasonMsg = reasonMsg;
    return setBoardStop(t, info, reasonMsg);
  }

  function onTimeoutStop(t: Ae64Transport, info: GenericBatchFailureInfo): string {
    const kbKey = activeKbKey.value;
    const build = appBuildVersion();
    let count = 1;
    let saved = true;
    if (kbKey) {
      const mem = getOrCreatePageEntry(kbKey);
      const prev = mem.timeouts[info.kind];
      count = prev && prev.build === build ? prev.count + 1 : 1;
      mem.timeouts = { ...mem.timeouts, [info.kind]: { build, count } };
      // D2: change only this kind's timeout count.
      saved = mutateStoredRecord(kbKey, activeNoSerial.value, (rec) => {
        const storedPrev = rec.timeouts[info.kind];
        const nextCount = storedPrev && storedPrev.build === build ? Math.max(count, storedPrev.count + 1) : count;
        count = nextCount;
        mem.timeouts[info.kind] = { build, count: nextCount };
        rec.timeouts[info.kind] = { build, count: nextCount };
      });
      if (!saved) {
        mem.metaDirty = true;
        mem.dirty = true;
      }
    }

    if (count >= 2) {
      // WR7: 2nd timeout of the same kind on the same build (with no success of that kind in between) → board stop.
      const reasonMsg = msg('mkbw.stop.timeoutAgainToast', { what: labelDescOf(info) });
      info.reasonMsg = reasonMsg;
      return setBoardStop(t, info, reasonMsg);
    }

    // WR7: 1st timeout → session stop only (no board stop record).
    const reasonMsg = msg('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: labelDescOf(info) });
    info.reasonMsg = reasonMsg;
    const reason = formatMessage(reasonMsg);
    if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(reason);
    writesEnabled.value = false;
    sessionStopRaw.value = { at: new Date().toISOString(), kind: 'timeout', reasonMsg };
    const anyFailed = consumeLaterSaveFailed(saved);
    bump();
    showStopToast(anyFailed ? `${reason} ${tr('mkbw.storage.stopSaveFailed')}` : reason);
    return reason;
  }

  function onF4Stop(t: Ae64Transport, newProfile: number, _phase: 'beforeCommit' | 'afterCommit'): string {
    const reasonMsg = msg('mkbw.stop.f4Toast', { n: newProfile + 1 });
    const reason = formatMessage(reasonMsg);
    if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(reason);
    writesEnabled.value = false;
    sessionStopRaw.value = { at: new Date().toISOString(), kind: 'f4', reasonMsg };
    const anyFailed = consumeLaterSaveFailed(true);
    bump();
    if (anyFailed) showStopToast(tr('mkbw.storage.stopSaveFailed'));
    return reason;
  }

  /** DESIGN v6.50 §14.6.1 (D50-3, M3-4): keymap read-back mismatch caused by a mode switch → session stop (not board stop). */
  function onModeStop(t: Ae64Transport, newMode: number, batchMode: 'edit' | 'restore'): string {
    const reasonMsg = msg('mkbw.stop.modeToast', { mode: modeNameDesc(newMode) });
    const reason = formatMessage(reasonMsg);
    if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(reason);
    writesEnabled.value = false;
    sessionStopRaw.value = { at: new Date().toISOString(), kind: 'f4', reasonMsg };
    const anyFailed = consumeLaterSaveFailed(true);
    bump();
    if (batchMode === 'edit') {
      showStopToast(anyFailed ? `${reason} ${tr('mkbw.storage.stopSaveFailed')}` : reason);
    } else if (anyFailed) {
      showStopToast(tr('mkbw.storage.stopSaveFailed'));
    }
    return reason;
  }

  /** S2A-1 (b): refusal after part of a job was sent, commit refusal, lock-1 mid-batch refusal, write error, or V34-R2/V36-1 unexpected runner error. */
  function onRefusalStop(t: Ae64Transport, info: GenericBatchFailureInfo): string {
    // v6.35–v6.36 (V34-R2, V36-1): kind `'unexpected'` comes strictly from `info.cause === 'unexpected'`, never from `stopText`.
    const kind = info.cause === 'unexpected' ? 'unexpected' : 'refused';
    const reasonMsg: StoredMessage = info.stopMsg
      ?? (info.stopText
        ? { raw: info.stopText }
        : (kind === 'unexpected' ? msg('sync.unexpected') : msg('mkbw.stop.refusalSessionToast', { what: labelDescOf(info) })));
    info.reasonMsg = reasonMsg;
    const reason = formatMessage(reasonMsg);
    if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(reason);
    writesEnabled.value = false;
    sessionStopRaw.value = { at: new Date().toISOString(), kind, reasonMsg };
    const anyFailed = consumeLaterSaveFailed(true);
    bump();
    showStopToast(anyFailed ? `${reason} ${tr('mkbw.storage.stopSaveFailed')}` : reason);
    return reason;
  }

  /** S2PB-4 (§14.4.3): `journalStart` failed to save before job's first frame → session stop + S2PB-4 toast. */
  function onStorageStop(t: Ae64Transport, info: GenericBatchFailureInfo): string {
    const reasonMsg = msg('mkbw.storage.journalStartFailed', { what: labelDescOf(info) });
    info.reasonMsg = reasonMsg;
    const reason = formatMessage(reasonMsg);
    if (t instanceof BaseTransport && t.support === 'generic') t.stopGenericWrites(reason);
    writesEnabled.value = false;
    sessionStopRaw.value = { at: new Date().toISOString(), kind: 'storage', reasonMsg };
    const anyEarlierFailed = consumeLaterSaveFailed(true);
    bump();
    showStopToast(anyEarlierFailed ? `${reason} ${tr('mkbw.storage.stopSaveFailed')}` : reason);
    return reason;
  }

  function stopBoardForSpread(
    t: Ae64Transport,
    labelMsg: MessageDesc,
    targets: readonly GenericJobTarget[],
    reason = 'Spread detected on an untouched key',
    err?: unknown,
  ): string {
    const label = formatMessage(labelMsg);
    const isTimeout = err instanceof TransportTimeoutError;
    const log: GenericWriteLogRecord = {
      t: Date.now(),
      kind: 'perf',
      target: targets.map((x) => x.target).join(',') || 'perf',
      written: [],
      readBack: [],
      result: isTimeout ? 'timeout' : 'sideEffect',
    };
    recordWriteLog(log);
    const info: GenericBatchFailureInfo = {
      kind: 'perf', label, labelMsg, targets, reason, error: err ?? new Error(reason), log,
    };
    return isTimeout ? onTimeoutStop(t, info) : onBoardStop(t, info);
  }

  function stopStorageForSwitch(t: Ae64Transport, labelMsg: MessageDesc, err: unknown): string {
    const label = formatMessage(labelMsg);
    const reason = err instanceof Error ? err.message : String(err);
    const log: GenericWriteLogRecord = {
      t: Date.now(), kind: 'perf', target: 'switch-firsts', written: [], readBack: [], result: 'refused',
    };
    const info: GenericBatchFailureInfo = {
      kind: 'perf', label, labelMsg, targets: [], reason, error: err, log,
    };
    return onStorageStop(t, info);
  }

  /** Step 7 (WR15 / C1, D2): ONLY a successful batch resets `timeouts[kind]` for each kind written in that batch. */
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
      const saved = mutateStoredRecord(kbKey, activeNoSerial.value, (rec) => {
        for (const k of kinds) delete rec.timeouts[k];
      });
      if (!saved) handleLaterSaveFailure(device.transport, false);
      bump();
    }
  }

  // ------------------------------------------------------------------ Replug check core (§14.11, MW9-20)

  async function readAndCompareTarget(
    t: Ae64Transport,
    target: string,
    before: unknown,
    runState: { areasRead: boolean },
  ): Promise<{ matched: boolean; actual: unknown; gone?: true }> {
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
      if (t.ledCount(area) === 0 && !runState.areasRead) {
        runState.areasRead = true;
        await t.getLightingAreas();
      }
      const count = t.ledCount(area);
      // DESIGN v6.47c/v6.47e: an unknown count (silent, short or 0) or a malformed page takes the read-failure path and
      // never reports "still differs". A page at or past a count this connection knows cannot exist: `gone` (P3A-7).
      if (count === 0 || !Number.isInteger(page) || page < 0) {
        throw new NoEchoError([0x02, 0x08, 0x00], []);
      }
      if (page * LED_RECORDS_PER_PACKET >= count) return { matched: false, actual: undefined, gone: true };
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
      syncProfileNamesFromTransport(t);
      return { matched: actual === before, actual };
    }
    if (target === 'rgbSleep') {
      const actual = await t.getRgbSleep();
      return { matched: actual === before, actual };
    }
    return { matched: false, actual: undefined };
  }

  /**
   * Unchained body of runReplugCheck (§14.11, v6.44 (R-a), v6.50 §14.11.1): reads every target of every open journal entry
   * for `profile === null` and the active profile inside one exclusive read, compares each with `before`, removes entries
   * where every target matches, marks differing entries `'differs'`, and NEVER resets `timeouts[kind]` (WR15 / C1).
   * Entries of another Windows/macOS mode are taken out before N4 grouping, never read/compared/changed, and reported via
   * `mkbw.replug.otherMode`. If mode moves between opening and closing `02 04 01`, follows mode and retries once (D50-4).
   * If connection or activeProfile changes (or the read throws), mutates nothing and never escapes as an unhandled rejection.
   * If all blocking entries clear and a valid opt-in + E1–E7 hold, runs auto-resume (facts read → single grant).
   */
  async function runReplugCheckBody(attempt = 0): Promise<ReplugCheckResult> {
    const connAtStart = device.connection;
    const connIdAtStart = activeConnId;
    const profAtStart = device.activeProfile;
    const kbKeyAtStart = activeKbKey.value;
    const noSerialAtStart = activeNoSerial.value;
    if (!device.connected || device.support !== 'generic' || !kbKeyAtStart) {
      return { checkedCount: 0, stillDifferentCount: 0, comparisons: [], message: '', profile: null, failed: false };
    }

    syncUnionFromStorage(kbKeyAtStart, noSerialAtStart);
    const checkable = [...blockingJournalEntries.value];
    if (checkable.length === 0) {
      const messageParts: StoredMessage[] = [msg('mkbw.replug.allMatched', { n: 0 })];
      const base = { checkedCount: 0, stillDifferentCount: 0, comparisons: [] as ReplugTargetComparison[], profile: profAtStart, failed: false };
      lastReplugCheckRaw.value = { kind: 'msg', base, messageParts };
      if (!hasBlockingJournal.value) syncGrant();
      return { ...base, message: formatMessage(messageParts[0]) };
    }

    const hasProfileEntry = checkable.some((e) => e.profile !== null);
    const hasModeEntry = checkable.some((e) => e.mode !== undefined);
    const checkProfile: number | null = hasProfileEntry ? profAtStart : null;
    const connPrefix = connIdAtStart ? `${connIdAtStart}:` : '';
    const comparisons: ReplugTargetComparison[] = [];
    const checkedTargetKeys = new Set<string>();
    const stillDifferentTargetKeys = new Set<string>();
    const goneTargetKeys = new Set<string>();
    const notProvenTargetKeys = new Set<string>();
    const matchedIds = new Set<string>();
    const differingIds = new Set<string>();
    const goneIds = new Set<string>();
    const otherModeIds = new Set<string>();
    let otherModeEntries: MkbwJournalEntry[] = [];
    let observedRealProfile: number | null = null;
    let startMode: number | null = null;
    let observedModeChanged: number | null = null;
    let modeReadFailed = false;

    const checkToken = ++replugCheckSeq;
    activeReplugChecks.add(checkToken);
    replugChecking.value = true;
    try {
      await device.withTransport(async (t) => {
        // C3-R3 (§14.11): confirm active profile via 02 03 01 before the first target and after the last when any profile entry is checked.
        if (hasProfileEntry) {
          const startProf = await t.getActiveProfile();
          if (typeof startProf !== 'number' || !Number.isInteger(startProf)) {
            throw new NoEchoError([0x02, 0x03, 0x01], []);
          }
          if (startProf !== profAtStart) {
            observedRealProfile = startProf;
            return;
          }
        }
        // DESIGN v6.50 §14.11.1 (D50-5): when any entry carries a mode, read 02 04 01 whatever modeReads says (never change modeReads on miss).
        if (hasModeEntry) {
          try {
            startMode = await t.getSystemMode();
            if (device.modeReads !== 'yes') device.modeReads = 'yes';
          } catch (err) {
            modeReadFailed = true;
            throw err;
          }
        }
        // DESIGN v6.50 §14.11.1: take other-mode entries out BEFORE N4 groups targets, so one mode's old value is never reference for the other.
        const partitioned = partitionJournalByMode(checkable, startMode);
        const matchingEntries = partitioned.matching;
        otherModeEntries = partitioned.otherMode;
        for (const entry of otherModeEntries) otherModeIds.add(entry.id);

        // DESIGN v6.48n N4 (a)–(b): compare each distinct (profile, target) against the oldest matching open entry's `before`,
        // and for onCommit kinds only, never drop an entry covering a target written on the current connection.
        const oldestByTarget = new Map<string, { target: string; before: unknown }>();
        const writtenThisConnOnCommitTargets = new Set<string>();
        for (const entry of matchingEntries) {
          const fromThisConnOnCommit = entry.applied === 'onCommit' && Boolean(connPrefix && entry.id.startsWith(connPrefix));
          for (const tg of entry.targets) {
            const targetKey = journalTargetKey(entry.profile, tg.target);
            if (!oldestByTarget.has(targetKey)) {
              oldestByTarget.set(targetKey, { target: tg.target, before: tg.before });
            }
            if (fromThisConnOnCommit) writtenThisConnOnCommitTargets.add(targetKey);
          }
        }

        const runState = { areasRead: false };
        const targetResults = new Map<string, { matched: boolean; actual: unknown; gone?: boolean; notProven: boolean; before: unknown }>();
        for (const [targetKey, ref] of oldestByTarget) {
          const { matched, actual, gone } = await readAndCompareTarget(t, ref.target, ref.before, runState);
          const notProven = matched && writtenThisConnOnCommitTargets.has(targetKey);
          targetResults.set(targetKey, { matched, actual, gone, notProven, before: ref.before });
          if (notProven) {
            notProvenTargetKeys.add(targetKey);
          } else {
            checkedTargetKeys.add(targetKey);
            if (!matched) {
              if (gone) goneTargetKeys.add(targetKey);
              else stillDifferentTargetKeys.add(targetKey);
            }
          }
        }
        for (const entry of matchingEntries) {
          let entryAllMatched = entry.targets.length > 0;
          let entryAnyNotProven = false;
          let entryDiffers = false;
          let entryGone = false;
          for (const tg of entry.targets) {
            const targetKey = journalTargetKey(entry.profile, tg.target);
            const r = targetResults.get(targetKey)!;
            comparisons.push({
              id: entry.id, target: tg.target, matched: r.matched, before: r.before, actual: r.actual,
              ...(r.gone ? { gone: true } : {}),
            });
            if (r.notProven) entryAnyNotProven = true;
            if (!r.matched) {
              entryAllMatched = false;
              if (r.gone) entryGone = true;
              else entryDiffers = true;
            }
          }
          if (entryAllMatched) {
            if (!entryAnyNotProven) matchedIds.add(entry.id);
          } else if (entryGone && !entryDiffers) {
            // v6.47e (P3A-7): an entry whose only mismatches are targets that cannot exist gets its own state.
            goneIds.add(entry.id);
          } else {
            differingIds.add(entry.id);
          }
        }
        // Closing 02 04 01 right before closing 02 03 01 (§14.11.1); profile change still wins if both moved.
        if (hasModeEntry) {
          try {
            const endMode = await t.getSystemMode();
            if (endMode !== startMode) observedModeChanged = endMode;
          } catch (err) {
            modeReadFailed = true;
            throw err;
          }
        }
        if (hasProfileEntry) {
          const endProf = await t.getActiveProfile();
          if (typeof endProf !== 'number' || !Number.isInteger(endProf)) {
            throw new NoEchoError([0x02, 0x03, 0x01], []);
          }
          if (endProf !== profAtStart) {
            observedRealProfile = endProf;
            return;
          }
        }
      }, { exclusive: true, what: tr('mkbw.replug.what') });
    } catch (err) {
      // C3-R5 (§14.11) / D50-5 (§14.11.1): a failed read on the connection, key, and profile it started on records
      // a failed result; entries and stops stay untouched. If 02 04 01 failed, put mode-bearing entries into
      // otherModeJournalIds so Keep can clear them and a board that stops answering is never stuck.
      if (
        device.connection === connAtStart
        && device.activeProfile === profAtStart
        && device.connected
        && activeKbKey.value === kbKeyAtStart
      ) {
        if (modeReadFailed) {
          otherModeJournalIds.value = new Set(checkable.filter((e) => e.mode !== undefined).map((e) => e.id));
          bump();
        }
        const errorMsg = readErrorDesc(err);
        const messageParts: StoredMessage[] = [msg('mkbw.replug.readFailed', { error: errorMsg })];
        const base = { checkedCount: 0, stillDifferentCount: 0, comparisons: [] as ReplugTargetComparison[], profile: checkProfile, failed: true };
        lastReplugCheckRaw.value = { kind: 'msg', base, messageParts, errorMsg };
        return { ...base, message: formatMessage(messageParts[0]), error: formatMessage(errorMsg) };
      }
      return { checkedCount: 0, stillDifferentCount: 0, comparisons: [], message: '', profile: checkProfile, failed: false };
    } finally {
      activeReplugChecks.delete(checkToken);
      replugChecking.value = activeReplugChecks.size > 0;
    }

    // C3-R3 (§14.11): either 02 03 01 differed -> mutate nothing, set no stop, and follow the keyboard at once after the exclusive read ends.
    if (observedRealProfile !== null) {
      if (
        device.connection === connAtStart
        && device.connected
        && activeKbKey.value === kbKeyAtStart
        && device.activeProfile === profAtStart
      ) {
        void device.profileChangedOnKeyboard(observedRealProfile, 0, profAtStart).catch(() => undefined);
      }
      return { checkedCount: 0, stillDifferentCount: 0, comparisons: [], message: '', profile: checkProfile, failed: false };
    }

    // DESIGN v6.50 §14.11.1 (D50-4): mode moved between opening and closing 02 04 01 -> mutate nothing, follow mode,
    // retry once by itself; a second move leaves a failed result with mkbw.restore.whyModeChanged.
    if (observedModeChanged !== null) {
      if (
        device.connection !== connAtStart
        || device.activeProfile !== profAtStart
        || !device.connected
        || activeKbKey.value !== kbKeyAtStart
      ) {
        return { checkedCount: 0, stillDifferentCount: 0, comparisons: [], message: '', profile: checkProfile, failed: false };
      }
      const prevMode = device.keyboardMode;
      let followP: Promise<void>;
      suppressModeWatchCheck = true;
      try {
        followP = device.followKeyboardMode(observedModeChanged, 0, { from: prevMode });
      } finally {
        suppressModeWatchCheck = false;
      }
      await followP.catch(() => undefined);
      if (
        device.connection !== connAtStart
        || device.activeProfile !== profAtStart
        || !device.connected
        || activeKbKey.value !== kbKeyAtStart
      ) {
        return { checkedCount: 0, stillDifferentCount: 0, comparisons: [], message: '', profile: checkProfile, failed: false };
      }
      if (attempt === 0) {
        return runReplugCheckBody(1);
      }
      const errorMsg = msg('mkbw.restore.whyModeChanged', { mode: modeNameDesc(observedModeChanged) });
      const messageParts: StoredMessage[] = [msg('mkbw.replug.readFailed', { error: errorMsg })];
      const base = { checkedCount: 0, stillDifferentCount: 0, comparisons: [] as ReplugTargetComparison[], profile: checkProfile, failed: true };
      lastReplugCheckRaw.value = { kind: 'msg', base, messageParts, errorMsg };
      return { ...base, message: formatMessage(messageParts[0]), error: formatMessage(errorMsg) };
    }

    // Session & profile guard (§14.11 C3): if connection or activeProfile changed during the exclusive read, mutate nothing.
    if (
      device.connection !== connAtStart
      || device.activeProfile !== profAtStart
      || !device.connected
      || activeKbKey.value !== kbKeyAtStart
    ) {
      return { checkedCount: 0, stillDifferentCount: 0, comparisons: [], message: '', profile: checkProfile, failed: false };
    }

    // Remove matched entries and mark differing entries 'differs' (D2 / V14-1 per unique id). Never touch timeouts[kind] (WR15/C1).
    const mem = getOrCreatePageEntry(kbKeyAtStart);
    mem.journal = mem.journal
      .filter((e) => !matchedIds.has(e.id))
      .map((e) => (differingIds.has(e.id) ? { ...e, state: 'differs' as const } : e));
    if (!noSerialAtStart) {
      const saved = mutateStoredRecord(kbKeyAtStart, false, (rec) => {
        rec.journal = rec.journal
          .filter((e) => !matchedIds.has(e.id))
          .map((e) => (differingIds.has(e.id) ? { ...e, state: 'differs' as const } : e));
      });
      if (!saved) handleLaterSaveFailure(device.transport, false);
    }
    goneJournalIds.value = goneIds;
    otherModeJournalIds.value = otherModeIds;
    bump();

    // DESIGN v6.48m M2 + v6.48n N4 + v6.50 §14.11.1: count distinct (entry.profile, target) pairs; notProven excluded from checked/stillDiff.
    const checkedCount = checkedTargetKeys.size;
    const stillDifferentCount = stillDifferentTargetKeys.size;
    const goneCount = goneTargetKeys.size;
    const notProvenCount = notProvenTargetKeys.size;
    const otherModeMsgs = otherModeMessages(otherModeEntries);
    const otherModeCount = otherModeTargetCounts(otherModeEntries).reduce((sum, x) => sum + x.count, 0);
    const messageParts: StoredMessage[] = [];
    if (stillDifferentCount > 0) messageParts.push(msg('mkbw.replug.stillDiff', { k: stillDifferentCount }));
    if (goneCount > 0) messageParts.push(msg('mkbw.replug.gone', { k: goneCount }));
    if (notProvenCount > 0) messageParts.push(msg('mkbw.replug.notProven', { n: notProvenCount }));
    for (const m of otherModeMsgs) messageParts.push(m);
    if (messageParts.length === 0) messageParts.push(msg('mkbw.replug.allMatched', { n: checkedCount }));
    const base = {
      checkedCount,
      stillDifferentCount,
      comparisons,
      profile: checkProfile,
      failed: false,
      ...(goneCount > 0 ? { goneCount } : {}),
      ...(notProvenCount > 0 ? { notProvenCount } : {}),
      ...(otherModeCount > 0 ? { otherModeCount } : {}),
    };
    const res: ReplugCheckResult = { ...base, message: messageParts.map(formatMessage).join(' ') };
    lastReplugCheckRaw.value = { kind: 'msg', base, messageParts };

    // Sync the app's mode to startMode without wiping the freshly computed sets or scheduling a duplicate check.
    if (startMode !== null) {
      const prevMode = device.keyboardMode;
      let followP: Promise<void> | null = null;
      suppressModeWatchClear = true;
      try {
        if (device.noteKeyboardMode(startMode)) {
          followP = device.followKeyboardMode(startMode, 0, { from: prevMode });
        }
      } finally {
        suppressModeWatchClear = false;
      }
      if (followP) await followP.catch(() => undefined);
    }

    // Writes resume automatically ONLY after facts read completes AND writes were not turned off (§14.3.1, §14.4.2, V14-3).
    // C3-R1: call tryAutoResume() (case 2) ONLY when writesEnabled is false; when writes are already on (case 3:
    // profile switch), call syncGrant() here and let the watcher's continuation run the case-3 facts read.
    // v6.45 (C4C-R1): re-check connection/profile/kbKey before starting a second device.withTransport inside tryAutoResume().
    if (
      !hasBlockingJournal.value
      && device.connection === connAtStart
      && device.activeProfile === profAtStart
      && device.connected
      && device.support === 'generic'
      && activeKbKey.value === kbKeyAtStart
    ) {
      if (!writesEnabled.value && !backupReading.value && sessionStop.value === null) {
        // DESIGN v6.49 P1: run auto-on once the replug check clears blocking entries.
        await tryAutoResume();
      } else {
        syncGrant();
      }
    }
    return res;
  }

  /** Page-called "Đọc lại" replug check (§14.11, v6.44 (R-a), v6.44b V44-6, v6.45 C4C-R1): runs through the facts-task chain. */
  function runReplugCheck(): Promise<ReplugCheckResult> {
    if (restoreRunning.value) {
      const msg = tr('mkbw.restore.running');
      useToast().show(msg, 'error');
      return Promise.resolve({
        checkedCount: 0,
        stillDifferentCount: 0,
        comparisons: [],
        message: msg,
        profile: null,
        failed: false,
      });
    }
    if (!device.connected || device.support !== 'generic' || !activeKbKey.value) {
      return Promise.resolve({
        checkedCount: 0,
        stillDifferentCount: 0,
        comparisons: [],
        message: '',
        profile: null,
        failed: false,
      });
    }
    return enqueueFactsTask(async () => {
      const res = await runReplugCheckBody();
      const conn = device.connection;
      const prof = device.activeProfile;
      // L1: when a direct replug check clears the journal while writesEnabled is already true, take a missing/damaged baseline via case-3.
      if (
        device.connected
        && device.support === 'generic'
        && writesEnabled.value
        && (!profileFactsReady.value || !hasBaseline(prof))
        && !hasBlockingJournal.value
        && sessionStop.value === null
        && allGlobalChecksPass.value
      ) {
        await runCase3FactsRead(conn, prof);
      }
      return res;
    }, {
      onStale: () => {
        const msg = tr('error.notConnected');
        useToast().show(msg, 'error');
        return {
          checkedCount: 0,
          stillDifferentCount: 0,
          comparisons: [],
          message: msg,
          profile: null,
          failed: false,
        };
      },
    });
  }

  /**
   * "Giữ giá trị hiện tại" (§14.11 WR9, C3, C3-R2, v6.44b V44-6): runs inside the facts-task chain so it never interleaves with a
   * replug check or facts read. Captures the press-time connection, active profile, and confirmed `'differs'` ids
   * synchronously before enqueueing so a queued Keep never removes entries from another connection, another profile,
   * or a later check. Ensures the active profile has a baseline (reading one first if missing, never replacing an
   * existing baseline), sending only read frames and never touching `timeouts[kind]` (WR15/C1).
   */
  function keepCurrentValues(): Promise<{ ok: boolean; reason?: string }> {
    if (restoreRunning.value) {
      const res = keepFail(msg('mkbw.restore.running'));
      useToast().show(res.reason, 'error');
      return Promise.resolve(res);
    }
    const tPress = device.transport;
    const kbKeyPress = activeKbKey.value;
    if (!(tPress instanceof BaseTransport) || tPress.support !== 'generic' || !device.connected || !kbKeyPress) {
      return Promise.resolve(keepFail(msg('error.notConnected')));
    }
    const pressConn = device.connection;
    const pressProf = device.activeProfile;
    // v6.47e (P3A-7) + v6.50 (§14.11.1): Keep acts on 'differs', gone LED pages, and other-mode (or unreadable-mode) entries.
    const keepable = (e: MkbwJournalEntry): boolean => (
      e.state === 'differs'
      || goneJournalIds.value.has(e.id)
      || otherModeJournalIds.value.has(e.id)
      || isOtherModeEntry(e, device.keyboardMode)
    );
    const confirmedIds = new Set(blockingJournalEntries.value.filter(keepable).map((e) => e.id));

    return enqueueFactsTask(async () => {
      const t = device.transport;
      const kbKey = activeKbKey.value;
      const noSerial = activeNoSerial.value;
      if (
        device.connection !== pressConn
        || !(t instanceof BaseTransport)
        || t.support !== 'generic'
        || !device.connected
        || !kbKey
        || kbKey !== kbKeyPress
      ) {
        return keepFail(msg('error.notConnected'));
      }
      if (device.activeProfile !== pressProf) {
        return keepFail(msg('mkbw.keep.profileChanged'));
      }

      try {
        syncUnionFromStorage(kbKey, noSerial);
        const differing = blockingJournalEntries.value.filter(
          (e) => keepable(e) && confirmedIds.has(e.id),
        );
        if (differing.length === 0) {
          if (!hasBlockingJournal.value) return { ok: true };
          return keepFail(msg('mkbw.refusal.journalBlocking', { k: blockingTargetCount.value }));
        }

        const connAtStart = device.connection;
        const profAtStart = device.activeProfile;
        const differingIds = new Set(differing.map((e) => e.id));

        // L1: Keep may store a baseline only when the accepted entries are ALL blocking entries (and no stop/dirty/E-fail holds).
        const clearsAllBlockingBefore = blockingJournalEntries.value.every((e) => differingIds.has(e.id))
          && sessionStop.value === null
          && boardStop.value === null
          && allGlobalChecksPass.value
          && !pageMap.get(kbKey)?.dirty;

        let baselineReadMode: number | null = null;
        if (!hasBaseline(profAtStart) && clearsAllBlockingBefore) {
          let backupRes: Awaited<ReturnType<typeof readProfileBackupFromTransport>>;
          try {
            backupRes = await device.withTransport(
              (trp) => readProfileBackupFromTransport(trp),
              { exclusive: true, what: tr('mkbw.backup.what') },
            );
          } catch (err) {
            if (err instanceof BackupModeChangedError) {
              await followReadModeAfterExclusive(err.newMode, connAtStart, true);
              return keepFail(err.descriptor ?? msg('mkbw.backup.modeChanged'));
            }
            return keepFail(msg('mkbw.facts.readFailed', { error: readErrorDesc(err) }));
          }
          baselineReadMode = backupRes.readMode;
          if (
            device.connection !== connAtStart
            || device.activeProfile !== profAtStart
            || !device.connected
            || activeKbKey.value !== kbKey
          ) {
            return keepFail(msg(
              device.connection !== connAtStart || !device.connected || activeKbKey.value !== kbKey
                ? 'error.notConnected'
                : 'mkbw.backup.profileChanged',
            ));
          }
          if (backupRes.backup.global.activeProfile !== profAtStart) {
            return keepFail(msg('mkbw.backup.profileChanged'));
          }
          // L1: re-sync storage and re-check the remainder right before storing (a new blocking entry may have arrived mid-read).
          syncUnionFromStorage(kbKey, noSerial);
          const statusNow = inspectStoredRecord(kbKey).status;
          const clearsAllBlockingNow = (statusNow === 'ok' || statusNow === 'missing')
            && blockingJournalEntries.value.every((e) => differingIds.has(e.id))
            && sessionStop.value === null
            && boardStop.value === null
            && allGlobalChecksPass.value
            && !pageMap.get(kbKey)?.dirty;
          if (clearsAllBlockingNow) {
            if (!hasBaseline(profAtStart)) {
              try {
                storeBaselineForProfile(profAtStart, backupRes.backup, { notifyIfDamaged: true });
              } catch (err) {
                // F-G-6 item 5 / L2: preserve MkbwSentenceError's own sentence (e.g. backupIncomplete, backupSaveFailed, e7.newerVersion).
                return keepFail(
                  err instanceof MkbwSentenceError
                    ? (err.descriptor ?? { raw: err.message })
                    : msg('mkbw.storage.backupSaveFailed'),
                );
              }
            }
            applyFacts(backupRes.nextConnFacts, backupRes.nextProfileFacts);
          }
        }

        // With no await since the guard, remove the accepted entries from pageMap and (unless noserial) storage; never touch timeouts[kind].
        const mem = getOrCreatePageEntry(kbKey);
        mem.journal = mem.journal.filter((e) => !differingIds.has(e.id));
        if (!noSerial) {
          const saved = mutateStoredRecord(kbKey, false, (rec) => {
            rec.journal = rec.journal.filter((e) => !differingIds.has(e.id));
          });
          if (!saved) handleLaterSaveFailure(device.transport, false);
        }
        if ([...goneJournalIds.value].some((id) => differingIds.has(id))) {
          goneJournalIds.value = new Set([...goneJournalIds.value].filter((id) => !differingIds.has(id)));
        }
        if ([...otherModeJournalIds.value].some((id) => differingIds.has(id))) {
          otherModeJournalIds.value = new Set([...otherModeJournalIds.value].filter((id) => !differingIds.has(id)));
        }
        bump();

        if (baselineReadMode !== null) {
          await followReadModeAfterExclusive(baselineReadMode, connAtStart);
        }

        if (
          !hasBlockingJournal.value
          && device.connection === connAtStart
          && device.activeProfile === profAtStart
          && device.connected
          && device.support === 'generic'
          && activeKbKey.value === kbKey
        ) {
          if (
            !writesEnabled.value
            && !backupReading.value
            && sessionStop.value === null
            && boardStop.value === null
            && allGlobalChecksPass.value
            && !pageMap.get(kbKey)?.dirty
          ) {
            // DESIGN v6.49 P1: run auto-on once Keep clears blocking entries.
            await tryAutoResume();
          } else if (
            writesEnabled.value
            && (!profileFactsReady.value || !hasBaseline(profAtStart))
            && sessionStop.value === null
            && boardStop.value === null
            && allGlobalChecksPass.value
            && !pageMap.get(kbKey)?.dirty
          ) {
            if (hasBaseline(profAtStart)) syncGrant();
            await runCase3FactsRead(connAtStart, profAtStart);
          } else {
            syncGrant();
          }
        }
        return { ok: true };
      } finally {
        // DESIGN v6.48m M1(a): clear stale replug check result when Keep ends, success or not.
        if (device.connection === pressConn) clearLastReplugCheckForProfile(pressProf);
      }
    }, { onStale: () => keepFail(msg('error.notConnected')) });
  }

  // ------------------------------------------------------------------ Restore driver (§14.12, §14.13, RG7, v6.44b)

  type RestoreRequest =
    | { kind: 'baseline'; profile: number }
    | { kind: 'file'; json: unknown }
    | { kind: 'journal' };

  /**
   * Step 5 start check (§14.12 S2F-R1, v6.24 profile gate):
   * 1. Check `t.addressFailures` against every kind and target in the plan (`failedAddressFor`).
   * 2. Check the shared `profileGateReason()` when the plan holds any profile-tagged kind (phase 1 select included).
   * RGB sleep alone has no profile-tagged kind, so it is never blocked by the profile gate.
   */
  function checkRestoreStartDesc(
    source: RestoreProfileData,
    currentProfile: number,
    addrFailures: ReadonlySet<string>,
  ): MessageDesc | null {
    // v6.45 (C4B-R1): count profileSelect whenever Phase 1 select OR trailing journal `source.select` is set.
    const needsSelect = (source.profile !== null && source.profile !== currentProfile)
      || source.select !== null;
    const hasProfileTagged = needsSelect
      || source.profileNames.size > 0
      || source.lightBase.size > 0
      || source.palette.size > 0
      || source.ledPages.size > 0
      || source.keymap.size > 0
      || source.perf.size > 0
      || source.advanced.size > 0;

    const checkKind = (kind: WriteKind, nameProfile?: number): MessageDesc | null => {
      const addr = failedAddressFor(kind, addrFailures, nameProfile);
      return addr ? msg('mkbw.feat.noEcho', { cmd: formatFailedAddress(addr) }) : null;
    };

    if (needsSelect) {
      const err = checkKind('profileSelect');
      if (err) return err;
    }
    for (const p of [...source.profileNames.keys()].sort((a, b) => a - b)) {
      const err = checkKind('profileName', p);
      if (err) return err;
    }
    if (source.lightBase.size > 0) {
      const err = checkKind('lightBase');
      if (err) return err;
    }
    if (source.palette.size > 0) {
      const err = checkKind('palette');
      if (err) return err;
    }
    if (source.ledPages.size > 0) {
      const err = checkKind('ledPage');
      if (err) return err;
    }
    if (source.keymap.size > 0) {
      const err = checkKind('keymap');
      if (err) return err;
    }
    if (source.advanced.size > 0) {
      const err = checkKind('advanced');
      if (err) return err;
    }
    if (source.perf.size > 0) {
      const err = checkKind('perf');
      if (err) return err;
    }
    if (source.rgbSleep !== null) {
      const err = checkKind('rgbSleep');
      if (err) return err;
    }

    if (hasProfileTagged) {
      const profErr = profileGateReasonDesc(addrFailures);
      if (profErr) return profErr;
    }
    return null;
  }

  function checkRestoreStart(
    source: RestoreProfileData,
    currentProfile: number,
    addrFailures: ReadonlySet<string>,
  ): string | null {
    const m = checkRestoreStartDesc(source, currentProfile, addrFailures);
    return m ? formatMessage(m) : null;
  }

  /** Builds the connected keyboard's `RestoreIdentity` (VID:PID, board, 4-part protocol, six `03 05` rows, profile count). */
  async function buildKeyboardRestoreIdentity(t: BaseTransport): Promise<RestoreIdentity> {
    if (!device.info || !device.version) throw new Error(tr('error.notConnected'));
    const pCount = reportedProfileCount.value ?? device.profileCount;
    let layoutRowsHex: string[] = [];
    if (connFacts.value && hasValidLayoutRows(connFacts.value.layoutRowsHex)) {
      layoutRowsHex = [...connFacts.value.layoutRowsHex];
    } else {
      const byRow = new Map<number, string>();
      for (const e of device.packetEntries()) {
        if (
          e.dir === 'in'
          && e.bytes.length >= 63
          && e.bytes[0] === 0x03
          && e.bytes[1] === 0x05
          && e.bytes[2] < GENERIC_ROWS.length
        ) {
          byRow.set(e.bytes[2], bytesToHex(e.bytes, 63));
        }
      }
      if (byRow.size === GENERIC_ROWS.length) {
        layoutRowsHex = GENERIC_ROWS.map((r) => byRow.get(r)!);
      } else {
        layoutRowsHex = await device.withTransport(async (trp) => {
          const rowsOut: string[] = [];
          // F-G-5(a)/(c): bind each layout row reply to its own `03 05 r` request and reject incomplete/foreign rows.
          for (const r of GENERIC_ROWS) {
            const res = await captureRawReply(trp, [FAMILY.LAYOUT, 0x05, r], () => trp.getLayoutStyle(r));
            if (!isValidLayoutRowBytes(res.raw, r)) return [];
            rowsOut.push(bytesToHex(res.raw, 63));
          }
          return rowsOut;
        }, { exclusive: true });
      }
    }
    return {
      vendorId: t.identity.vendorId,
      productId: t.identity.productId,
      boardIdHex: device.info.boardIdHex.toLowerCase(),
      protocol: { ...device.version },
      layoutRowsHex,
      profileCount: pCount,
    };
  }

  /**
   * Loads and strictly validates a stored baseline for `profile` via `validateBackupFile` (v6.44b V44-5, L2, L4).
   * Always reads and validates storage fresh (no cache). Distinguishes absent (`missing`: `noBackupYet`),
   * another `mkb-backup/<n>` (n !== 1) schema (`newer`: `e7.newerVersion`), and corrupt/foreign JSON (`damaged`: `noBackup`).
   */
  function loadValidatedBaseline(
    kbKey: string,
    profile: number,
  ): { backup: MkbwBackup } | { missing: true } | { damaged: true } | { newer: true } {
    let rawObj: unknown;
    if (activeNoSerial.value) {
      rawObj = connNoserialBaselines.get(profile);
      if (rawObj === undefined) return { missing: true };
    } else {
      const eff = readEffectiveRecord(kbKey, false);
      if (eff.unreadable) return { damaged: true };
      const id = eff.record.baselines[profile];
      if (!id) return { missing: true };
      let raw: string | null;
      try {
        raw = localStorage.getItem(`${MKBW_BACKUP_PREFIX}${id}`);
      } catch {
        return { damaged: true };
      }
      if (raw === null) return { damaged: true };
      try {
        rawObj = JSON.parse(raw);
      } catch {
        return { damaged: true };
      }
    }
    if (isOtherVersionBackupSchema(rawObj)) return { newer: true };
    const checked = validateBackupFile(rawObj);
    if (!checked.ok || checked.backup.global.activeProfile !== profile) return { damaged: true };
    return { backup: checked.backup };
  }

  /**
   * Strict exclusive read of the target profile (and/or global RGB sleep) for Plan A and post-restore verify (§14.12).
   * Never swallows timeouts or no-echo errors on records the restore compares or writes; builds `GenericFacts` from THIS
   * read for `precheckFile` (V44-1).
   */
  async function readRestoreProfile(
    source: RestoreProfileData,
    opts: {
      fullProfile: boolean;
      readProfileCheck: boolean;
      expectedProfile?: number;
      expectedMode?: number | null;
      expectedTransport: BaseTransport;
      isSessionLive: () => boolean;
    },
  ): Promise<{ data: RestoreProfileData; facts: GenericFacts }> {
    const assertLive = (trp?: Ae64Transport): void => {
      if (!opts.isSessionLive() || (trp !== undefined && trp !== opts.expectedTransport)) {
        throw new Error(tr('error.notConnected'));
      }
    };
    assertLive();
    const hasProfileData = source.profileNames.size > 0
      || source.lightBase.size > 0
      || source.palette.size > 0
      || source.ledPages.size > 0
      || source.keymap.size > 0
      || source.perf.size > 0
      || source.advanced.size > 0;

    return device.withTransport(async (t) => {
      assertLive(t);
      const base = t instanceof BaseTransport ? t : null;
      const facts = createGenericFacts();
      facts.protocol = device.version ? { ...device.version } : null;
      facts.profileCount = reportedProfileCount.value ?? device.profileCount;
      facts.stepUm = !device.unknown.rtPrecision && device.rtPrecision > 0
        ? Math.round(device.rtPrecision * 1000)
        : null;
      for (const r of GENERIC_ROWS) {
        if (!device.unknown.missingLayoutRows.includes(r)) facts.layoutRowsRead.add(r);
      }
      for (const k of device.keys) facts.keyCells.add(`${k.row},${k.col}`);
      for (const [area, openMode] of connOpenModes) facts.openModes.set(area, openMode);

      let readProfile: number | null = source.profile;
      let startProf: number | null = null;
      if (opts.readProfileCheck) {
        startProf = await t.getActiveProfile();
        assertLive(t);
        facts.activeProfile = startProf;
        readProfile = startProf;
        if (opts.expectedProfile !== undefined && startProf !== opts.expectedProfile) {
          throw sentenceError('mkbw.restore.whyOtherProfile');
        }
      }

      let rgbSleep: number | null = null;
      if (source.rgbSleep !== null) {
        rgbSleep = await t.getRgbSleep();
        assertLive(t);
        facts.rgbSleep = rgbSleep;
      }

      const profileNames = new Map<number, string>();
      const lightBase = new Map<number, LightingBase>();
      const palette = new Map<number, PaletteEntry[]>();
      const ledPages = new Map<string, LedRecord[]>();
      const keymap = new Map<string, number>();
      const perf = new Map<string, Performance>();
      const advanced = new Map<string, AdvancedRecord>();

      if (hasProfileData) {
        // 1. Profile names referenced by the source
        for (const p of [...source.profileNames.keys()].sort((a, b) => a - b)) {
          assertLive(t);
          const name = await t.getProfileName(p);
          assertLive(t);
          profileNames.set(p, name);
          facts.profileNames.set(p, name);
        }

        // 2. Lighting (`02 08 00`, `05 01`, `05 03`)
        const needsLighting = source.lightBase.size > 0 || source.palette.size > 0 || source.ledPages.size > 0;
        if (needsLighting) {
          assertLive(t);
          const areasRes = await t.getLightingAreas();
          assertLive(t);
          facts.lightingAreas = areasRes;
          if (!areasRes.truncated) {
            for (const shape of areasRes.shapes) {
              if (shape.id !== 0 && shape.id !== 1) continue;
              const wantBase = source.lightBase.has(shape.id);
              const wantPal = source.palette.has(shape.id);
              const isMatrix = shape.rows >= 2 && shape.rows <= LED_MATRIX_ROWS
                && shape.cols >= 1 && shape.cols <= LED_MATRIX_COLS;
              const count = base ? base.ledCount(shape.id) : 0;
              const totalPages = isMatrix && count > 0 ? Math.ceil(count / LED_RECORDS_PER_PACKET) : 0;
              const wantLed = [...source.ledPages.keys()].some((k) => k.startsWith(`${shape.id},`));
              if (!wantBase && !wantPal && !wantLed) continue;

              if (wantBase || opts.fullProfile) {
                const b = await t.getLightingBase(shape.id);
                lightBase.set(shape.id, b);
                facts.lightBase.set(shape.id, { ...b });
                if (b.openMode !== 0) {
                  connOpenModes.set(shape.id, b.openMode);
                  facts.openModes.set(shape.id, b.openMode);
                }
              }
              if (wantPal || opts.fullProfile) {
                const pal = await t.getPalette(shape.id);
                palette.set(shape.id, pal);
                facts.palette.set(shape.id, pal.map((e) => ({ ...e })));
              }
              if (isMatrix && count > 0 && wantLed) {
                for (let page = 0; page < totalPages; page++) {
                  if (!opts.fullProfile && !source.ledPages.has(`${shape.id},${page}`)) continue;
                  const full = await t.readLedMatrix(shape.id, [page]);
                  const slice = full.slice(page * LED_RECORDS_PER_PACKET, (page + 1) * LED_RECORDS_PER_PACKET);
                  ledPages.set(`${shape.id},${page}`, slice);
                  facts.ledPages.set(`${shape.id},${page}`, slice.map((r) => ({ ...r })));
                }
              }
            }
          }
        }

        // 3. Keymap (`03 01`) with DESIGN v6.50 §14.12.1 steps 4 & 7 mode check right before the first `03 01`.
        const layersToRead = opts.fullProfile
          ? Array.from({ length: LAYER_COUNT }, (_, i) => i)
          : [...new Set([...source.keymap.keys()].map((k) => Number(k.split(',')[0])))].sort((a, b) => a - b);
        const checkMode = opts.expectedMode !== undefined && opts.expectedMode !== null && layersToRead.length > 0;
        if (layersToRead.length > 0) {
          if (checkMode) {
            const startMode = await t.getSystemMode();
            assertLive(t);
            if (startMode !== opts.expectedMode) throw new RestoreModeChangedError(startMode);
          }
          const keysByRow = new Map<number, typeof device.keys>();
          for (const k of device.keys) {
            let arr = keysByRow.get(k.row);
            if (!arr) keysByRow.set(k.row, (arr = []));
            arr.push(k);
          }
          for (const layer of layersToRead) {
            for (const row of device.rows) {
              const codes = await t.getKeymapRow(layer, row);
              for (const k of keysByRow.get(row) ?? []) {
                const code = codes[k.col] ?? 0;
                const kk = `${layer},${k.row},${k.col}`;
                keymap.set(kk, code);
                facts.keymap.set(kk, code);
              }
            }
            facts.keymapLayersRead.add(layer);
          }
        }

        // 4. Performance (`04 01`) and Advanced (`06 01`)
        if (opts.fullProfile) {
          for (const k of device.keys) {
            const cell = `${k.row},${k.col}`;
            const p = await t.getPerformance({ row: k.row, col: k.col });
            perf.set(cell, p);
            facts.perf.set(cell, { ...p });

            const a = await t.getAdvanced({ row: k.row, col: k.col });
            advanced.set(cell, a);
            facts.advanced.set(cell, structuredClone(a));
          }
        } else {
          const cells = [...new Set([...source.perf.keys(), ...source.advanced.keys()])].sort();
          for (const cell of cells) {
            const [row, col] = cell.split(',').map(Number);
            const p = await t.getPerformance({ row, col });
            perf.set(cell, p);
            facts.perf.set(cell, { ...p });
            if (source.advanced.has(cell)) {
              const a = await t.getAdvanced({ row, col });
              advanced.set(cell, a);
              facts.advanced.set(cell, structuredClone(a));
            }
          }
        }

        // 5. Confirm mode (right before closing 02 03 01) and active profile stayed unchanged; profile wins if both moved.
        let endMode: number | null = null;
        if (checkMode) {
          endMode = await t.getSystemMode();
          assertLive(t);
        }
        if (startProf !== null) {
          const endProf = await t.getActiveProfile();
          if (endProf !== startProf) throw sentenceError('mkbw.backup.profileChanged');
        }
        if (checkMode && endMode !== null && endMode !== opts.expectedMode) {
          throw new RestoreModeChangedError(endMode);
        }
      }

      facts.seenCodes = new Set(base ? base.seenCodesSnapshot() : []);
      return {
        data: { profile: readProfile, select: null, profileNames, lightBase, palette, ledPages, keymap, perf, advanced, rgbSleep },
        facts,
      };
    }, { exclusive: true });
  }

  /** Step 10 exclusive re-read of `04 01` before Plan B (§14.12 WR3). */
  async function rereadAllPerformance(
    source: RestoreProfileData,
    fullProfile: boolean,
    expectedTransport: BaseTransport,
    isSessionLive: () => boolean,
  ): Promise<Map<string, Performance>> {
    if (!isSessionLive()) throw new Error(tr('error.notConnected'));
    return device.withTransport(async (t) => {
      if (!isSessionLive() || t !== expectedTransport) throw new Error(tr('error.notConnected'));
      const out = new Map<string, Performance>();
      if (fullProfile) {
        for (const k of device.keys) {
          if (!isSessionLive() || t !== expectedTransport) throw new Error(tr('error.notConnected'));
          out.set(`${k.row},${k.col}`, await t.getPerformance({ row: k.row, col: k.col }));
        }
      } else {
        for (const cell of [...source.perf.keys()].sort()) {
          if (!isSessionLive() || t !== expectedTransport) throw new Error(tr('error.notConnected'));
          const [row, col] = cell.split(',').map(Number);
          out.set(cell, await t.getPerformance({ row, col }));
        }
      }
      if (!isSessionLive() || t !== expectedTransport) throw new Error(tr('error.notConnected'));
      return out;
    }, { exclusive: true });
  }

  /** Step 13 source-to-sentence descriptor mapping (§14.12 v6.38–v6.39, DESIGN v6.49b F-V649b-2, v6.50 §14.12.1). Never tests text shape. */
  function mapRestoreReasonDesc(text: string, source: DropSource, textMsg?: StoredMessage, modeMoved?: number): StoredMessage {
    if (!text) return msg('mkbw.restore.whyError');
    switch (source) {
      case 'lost': return msg('mkbw.restore.whyLost');
      case 'otherProfile': return msg('mkbw.restore.whyOtherProfile');
      case 'otherMode':
        return modeMoved !== undefined
          ? msg('mkbw.restore.whyModeChanged', { mode: modeNameDesc(modeMoved) })
          : (textMsg ?? { raw: text });
      case 'timeout': return msg('mkbw.restore.whyTimeout');
      case 'own': return textMsg ?? { raw: text };
      case 'other':
        sync.lastErrorDetail = text;
        return msg('mkbw.restore.whyError');
    }
  }

  /** Converts a pure `RestoreJob` to a `SyncJob` with NO `onDrop` (kills MW7-12) and exact §14.12 read-backs. */
  function toRestoreSyncJob(
    job: RestoreJob,
    targetProfile: number,
    readBefore: RestoreProfileData | null,
    keymapMode: number | null = null,
  ): SyncJob {
    const labelMsg = labelDescOf(job);
    switch (job.kind) {
      case 'profileSelect':
        return {
          key: 'restore:profileSelect',
          kind: 'profileSelect',
          atOnce: true,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          write: async (t) => { await t.setActiveProfile(job.profile); },
          verify: async (t) => (await t.getActiveProfile()) === job.profile,
        };
      case 'profileName': {
        // Pin (d): verify through storedProfileName, matching renameProfile.
        const expected = storedProfileName(job.name);
        return {
          key: `restore:profileName:${job.profile}`,
          kind: 'profileName',
          atOnce: true,
          profile: targetProfile,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          write: async (t) => { await t.setProfileName(job.profile, job.name); },
          verify: async (t) => (await t.getProfileName(job.profile)) === expected,
        };
      }
      case 'lightBase':
        return {
          key: `restore:lightBase:${job.area}`,
          group: SAVE_GROUP.LIGHTING,
          profile: targetProfile,
          kind: 'lightBase',
          atOnce: false,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          verifyReads: job.verifyOnly ? job.verifyReads : undefined,
          write: job.verifyOnly ? async () => undefined : async (t) => { await t.setLightingBase(job.value); },
          verify: async (t) => lightBaseEqual(await t.getLightingBase(job.area), job.value),
        };
      case 'palette':
        return {
          key: `restore:palette:${job.area}`,
          group: SAVE_GROUP.LIGHTING,
          profile: targetProfile,
          kind: 'palette',
          atOnce: false,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          verifyReads: job.verifyOnly ? job.verifyReads : undefined,
          write: job.verifyOnly ? async () => undefined : async (t) => { await t.setPalette(job.area, job.value); },
          verify: async (t) => paletteEqual(await t.getPalette(job.area), job.value),
        };
      case 'ledPage':
        return {
          key: `restore:ledPage:${job.area},${job.page}`,
          group: SAVE_GROUP.LIGHTING,
          profile: targetProfile,
          kind: 'ledPage',
          atOnce: false,
          settle: !job.verifyOnly,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          verifyReads: job.verifyOnly ? job.verifyReads : undefined,
          write: job.verifyOnly
            ? async () => undefined
            : async (t) => {
                if (!(t instanceof BaseTransport)) throw new Error(tr('error.notConnected'));
                await t.writeLedPage(job.area, job.page, job.value);
              },
          verify: async (t) => {
            const full = await t.readLedMatrix(job.area, [job.page]);
            const slice = full.slice(job.page * LED_RECORDS_PER_PACKET, (job.page + 1) * LED_RECORDS_PER_PACKET);
            return ledPageEqual(slice, job.value);
          },
        };
      case 'keymap':
        return {
          key: `restore:keymap:${job.layer}:${job.pos.row},${job.pos.col}`,
          group: SAVE_GROUP.LAYOUT,
          profile: targetProfile,
          ...(keymapMode !== null ? { keymapMode } : {}),
          kind: 'keymap',
          atOnce: false,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          verifyReads: job.verifyOnly ? job.verifyReads : undefined,
          write: job.verifyOnly ? async () => undefined : async (t) => { await t.setKeycode(job.pos, job.keycode, job.layer); },
          verify: async (t) => (await t.getKeycode(job.pos, job.layer)) === job.keycode,
        };
      case 'advanced': {
        const involved: KeyPos[] = job.op === 'socd' || job.op === 'rs' ? [job.first, job.second] : [job.pos];
        const expectedRecs: AdvancedRecord[] = job.op === 'clear'
          ? [{ mode: 0, row: job.pos.row, col: job.pos.col, type: 'NONE' }]
          : job.op === 'dks' || job.op === 'mpt'
            ? [job.record]
            : [job.records[0], job.records[1]];
        const keySuffix = involved.map((p) => `${p.row},${p.col}`).join(':');
        const p0Map = new Map<string, Performance>();
        return {
          key: `restore:adv:${job.op}:${keySuffix}`,
          group: SAVE_GROUP.ADVANCED,
          profile: targetProfile,
          kind: 'advanced',
          atOnce: false,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          verifyReads: job.verifyOnly ? job.verifyReads : undefined,
          write: job.verifyOnly
            ? async () => undefined
            : async (t) => {
                p0Map.clear();
                for (const pos of involved) {
                  const cell = `${pos.row},${pos.col}`;
                  p0Map.set(cell, readBefore?.perf.get(cell) ?? await t.getPerformance(pos));
                }
                if (job.op === 'clear') {
                  await t.clearAdvanced(job.pos);
                } else if (job.op === 'dks') {
                  await t.setDks({
                    pos: job.pos,
                    keycodes: [...job.record.keycodes],
                    travels: [...job.record.travels],
                    dbs: [...job.record.deadzones],
                  });
                } else if (job.op === 'mpt') {
                  await t.setMpt({
                    pos: job.pos,
                    keycodes: [...job.record.keycodes],
                    depths: [...job.record.depths],
                  });
                } else if (job.op === 'socd') {
                  await t.setSocdPair({
                    first: job.first,
                    second: job.second,
                    keycodes: [...job.keycodes],
                    delay: job.delay,
                    mode: job.mode,
                  });
                } else {
                  await t.setRappySnappyPair({
                    first: job.first,
                    second: job.second,
                    keycodes: [...job.keycodes],
                    delay: job.delay,
                  });
                }
              },
          verify: async (t) => {
            // §14.9 steps 3–4 with NO tuning write-back (§14.12 WR3): Plan B follows.
            for (let i = 0; i < involved.length; i++) {
              const actual = await t.getAdvanced(involved[i]);
              if (!advancedRecordEqual(actual, expectedRecs[i])) return false;
            }
            if (!job.verifyOnly) {
              for (const pos of involved) {
                const cell = `${pos.row},${pos.col}`;
                const p0 = p0Map.get(cell);
                const p1 = await t.getPerformance(pos);
                if (
                  p0 && (
                    p1.calibrate !== p0.calibrate
                    || p1.axisV2Id !== p0.axisV2Id
                    || p1.axisRangeMax !== p0.axisRangeMax
                    || p1.axisCoefficient !== p0.axisCoefficient
                  )
                ) {
                  throw new GenericSideEffectError(`sensor calibration or switch triple changed on ${cell}`);
                }
              }
            }
            return true;
          },
        };
      }
      case 'perf':
        return {
          key: `restore:perf:${job.pos.row},${job.pos.col}`,
          group: SAVE_GROUP.PERFORMANCE,
          profile: targetProfile,
          kind: 'perf',
          atOnce: false,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          verifyReads: job.verifyOnly ? job.verifyReads : undefined,
          write: job.verifyOnly ? async () => undefined : async (t) => { await t.setPerformance(job.pos, job.value); },
          verify: async (t) => (
            job.verifyOnly
              ? perfTuningEqual(await t.getPerformance(job.pos), job.value)
              : perfRecordEqual(await t.getPerformance(job.pos), job.value)
          ),
        };
      case 'rgbSleep':
        return {
          key: 'restore:rgbSleep',
          kind: 'rgbSleep',
          atOnce: true,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: job.targets,
          write: async (t) => { await t.setRgbSleep(job.minutes); },
          verify: async (t) => (await t.getRgbSleep()) === job.minutes,
        };
    }
  }

  /** Runs one restore phase under its own Lock-1 restore grant; continues ONLY when `runGenericBatch` resolves `true`. */
  async function runRestorePhase(
    t: BaseTransport,
    phaseMsg: MessageDesc,
    jobs: readonly RestoreJob[],
    mode: 'restoreLocal' | 'restoreFile',
    restoreSource: RestoreSource | undefined,
    targetProfile: number,
    readBefore: RestoreProfileData | null,
    keymapMode: number | null = null,
    modeFollow?: { mode: number | null },
  ): Promise<RestoreResult> {
    const kinds = new Set<WriteKind>(jobs.map((j) => j.kind));
    const phaseFrames = buildPhaseFrames(jobs);
    const phaseVerifyReads = buildPhaseVerifyReads(jobs);
    try {
      t.grantGenericRestore(
        kinds,
        phaseFrames,
        mode,
        mode === 'restoreLocal' ? restoreSource : undefined,
        phaseVerifyReads,
      );
    } catch (err) {
      if (err instanceof WritesDeniedError) {
        return restoreResultOf(false, msg('mkbw.restore.stopped', { what: phaseMsg, reason: deniedDesc(err.entry) }));
      }
      if (err instanceof GenericIdentityChangedError) {
        return restoreResultOf(false, msg('mkbw.restore.stopped', { what: phaseMsg, reason: msg('mkbw.restore.whyLost') }));
      }
      const raw = err instanceof Error ? err.message : String(err);
      if (raw) sync.lastErrorDetail = raw;
      return restoreResultOf(false, msg('mkbw.restore.stopped', { what: phaseMsg, reason: msg('mkbw.restore.whyError') }));
    }

    const firstDrop: {
      value: { label: string; labelMsg: StoredMessage; reason: string; reasonMsg?: StoredMessage; source: DropSource } | null;
    } = { value: null };
    const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };
    const syncJobs = jobs.map((j) => toRestoreSyncJob(j, targetProfile, readBefore, keymapMode));
    try {
      const ok = await sync.runGenericBatch(syncJobs, {
        mode: 'restore',
        outcome,
        onJobDrop: (label, reason, source) => {
          if (firstDrop.value === null) {
            firstDrop.value = { label, labelMsg: { raw: label }, reason, source };
          }
        },
        onJobDropDesc: (labelMsg, reasonMsg, source) => {
          const label = formatMessage(labelMsg);
          const reason = formatMessage(reasonMsg);
          if (firstDrop.value === null) {
            firstDrop.value = { label, labelMsg, reason, reasonMsg, source };
          } else if (
            firstDrop.value.reasonMsg === undefined
            && firstDrop.value.label === label
            && firstDrop.value.reason === reason
            && firstDrop.value.source === source
          ) {
            firstDrop.value.labelMsg = labelMsg;
            firstDrop.value.reasonMsg = reasonMsg;
          }
        },
      });
      if (outcome.modeMoved !== undefined && modeFollow) {
        modeFollow.mode = outcome.modeMoved;
      }
      if (ok) return restoreResultOf(true);
      // v6.24 / v6.25 / v6.38 / v6.39 / v6.50: stop on any non-true end; firstDrop names the job, else phaseMsg + outcome.
      const dropped = firstDrop.value;
      const whatMsg: StoredMessage = dropped ? dropped.labelMsg : phaseMsg;
      const reasonMsg: StoredMessage = dropped
        ? mapRestoreReasonDesc(dropped.reason, dropped.source, dropped.reasonMsg, outcome.modeMoved)
        : mapRestoreReasonDesc(outcome.text, outcome.source, outcome.textMsg, outcome.modeMoved);
      return restoreResultOf(false, msg('mkbw.restore.stopped', { what: whatMsg, reason: reasonMsg }));
    } catch (err) {
      if (err instanceof WritesDeniedError) {
        return restoreResultOf(false, msg('mkbw.restore.stopped', { what: phaseMsg, reason: deniedDesc(err.entry) }));
      }
      const raw = err instanceof Error ? err.message : String(err);
      if (raw) sync.lastErrorDetail = raw;
      const whatMsg: StoredMessage = firstDrop.value ? firstDrop.value.labelMsg : phaseMsg;
      return restoreResultOf(false, msg('mkbw.restore.stopped', { what: whatMsg, reason: msg('mkbw.restore.whyError') }));
    } finally {
      if (t.support === 'generic' && t.hasGenericGrant) t.endGenericWrites();
    }
  }

  /** Shared per-kind check (DESIGN v6.45c/v6.45e §14.12): true iff `source` holds `target` for `entryProfile`. */
  function sourceHoldsTarget(
    target: string,
    entryProfile: number | null,
    source: RestoreProfileData,
  ): boolean {
    const parseNonNegInt = (raw: string): number | null => {
      if (!/^\d+$/.test(raw)) return null;
      const n = Number(raw);
      return Number.isSafeInteger(n) ? n : null;
    };
    if (target === 'rgbSleep') return source.rgbSleep !== null;
    if (target === 'profileSelect') return source.select !== null;
    if (target.startsWith('profileName:')) {
      const k = parseNonNegInt(target.slice(12));
      return k !== null && source.profileNames.has(k);
    }
    if (entryProfile === null || entryProfile !== source.profile) return false;
    if (target.startsWith('perf:')) return source.perf.has(target.slice(5));
    if (target.startsWith('adv:')) return source.advanced.has(target.slice(4));
    if (target.startsWith('keymap:')) {
      const rest = target.slice(7);
      const colon = rest.indexOf(':');
      return colon > 0 && source.keymap.has(`${rest.slice(0, colon)},${rest.slice(colon + 1)}`);
    }
    if (target.startsWith('lightBase:')) {
      const area = parseNonNegInt(target.slice(10));
      return area !== null && source.lightBase.has(area);
    }
    if (target.startsWith('palette:')) {
      const area = parseNonNegInt(target.slice(8));
      return area !== null && source.palette.has(area);
    }
    if (target.startsWith('ledPage:')) return source.ledPages.has(target.slice(8));
    return false;
  }

  /**
   * Step 14 (DESIGN v6.45c/v6.45d §14.12, C4D-R1, kills MW7-39, v6.50 §14.12.1): true only when the entry is NOT of
   * another mode AND EVERY target of `entry` has a usable `before` (`journalBeforeUsable`) AND is present in `source`,
   * so the restore wrote it (or confirmed it equal) and compared it.
   */
  function entryCoveredBySource(
    entry: MkbwJournalEntry,
    source: RestoreProfileData,
    ctx: JournalSourceContext,
    keyboardMode: number | null,
  ): boolean {
    if (entry.mode !== undefined && entry.mode !== keyboardMode) return false;
    if (entry.targets.length === 0) return false;
    return entry.targets.every(({ target, before }) => (
      journalBeforeUsable(target, before, ctx) && sourceHoldsTarget(target, entry.profile, source)
    ));
  }

  /** Step 14: settles the journal entries covered by a successful restore in both `pageMap` and storage. */
  function settleRestoredJournal(kbKey: string, settledIds: ReadonlySet<string>): void {
    if (settledIds.size === 0) return;
    const mem = getOrCreatePageEntry(kbKey);
    const prevLen = mem.journal.length;
    mem.journal = mem.journal.filter((e) => !settledIds.has(e.id));
    if (mem.journal.length === prevLen && activeNoSerial.value) return;
    let saved: boolean;
    if (activeNoSerial.value) {
      const nextCount = countOpenTargets(mem.journal);
      const connId = activeConnId;
      if (nextCount > 0) mem.noserialOpen[connId] = nextCount;
      else delete mem.noserialOpen[connId];
      saved = mutateStoredRecord(kbKey, true, (rec) => {
        if (nextCount > 0) rec.noserialOpen[connId] = nextCount;
        else delete rec.noserialOpen[connId];
      });
    } else {
      saved = mutateStoredRecord(kbKey, false, (rec) => {
        rec.journal = rec.journal.filter((e) => !settledIds.has(e.id));
      });
    }
    if (!saved) handleLaterSaveFailure(device.transport, false);
    bump();
  }

  /** The journal source's counts on transport `t` (§14.12 step 6). */
  function restoreJournalCtx(t: BaseTransport): JournalSourceContext {
    return {
      profileCount: reportedProfileCount.value ?? device.profileCount,
      ledPageCount: (area) => {
        const count = t.ledCount(area);
        return count > 0 ? Math.ceil(count / LED_RECORDS_PER_PACKET) : null;
      },
    };
  }

  /** §14.12 step 6 (part 1): the request's source, resolved and validated. Shared by the restore and `restoreStartRefusal`. */
  function resolveRestoreSource(
    req: RestoreRequest,
    kbKey: string,
    journalCtx: JournalSourceContext,
    keyboardMode: number | null = null,
  ):
    | { ok: false; message: string; messageMsg: MessageDesc }
    | { ok: true; mode: 'restoreLocal' | 'restoreFile'; fullProfile: boolean; sourceBackup: MkbwBackup | null; source: RestoreProfileData } {
    if (req.kind === 'baseline') {
      const loaded = loadValidatedBaseline(kbKey, req.profile);
      if (!('backup' in loaded)) {
        if ('newer' in loaded) {
          const m = msg('mkbw.e7.newerVersion');
          return { ok: false, message: formatMessage(m), messageMsg: m };
        }
        const key = 'missing' in loaded ? 'mkbw.restore.noBackupYet' : 'mkbw.restore.noBackup';
        const m = msg(key, { n: req.profile + 1 });
        return { ok: false, message: formatMessage(m), messageMsg: m };
      }
      return {
        ok: true,
        mode: 'restoreLocal',
        fullProfile: true,
        sourceBackup: loaded.backup,
        source: normalizeBackupSource(loaded.backup),
      };
    }
    if (req.kind === 'file') {
      const checked = validateBackupFile(req.json);
      if (!checked.ok) {
        const m = msg('mkbw.restore.invalidFile', { field: checked.field });
        return { ok: false, message: formatMessage(m), messageMsg: m };
      }
      return { ok: true, mode: 'restoreFile', fullProfile: true, sourceBackup: checked.backup, source: normalizeBackupSource(checked.backup) };
    }
    const curProf = device.activeProfile;
    // Never mix entries of two profiles: active profile + global (`profile === null`) only; other-mode entries left out.
    const scoped = journal.value.filter((e) => e.profile === null || e.profile === curProf);
    const { matching } = partitionJournalByMode(scoped, keyboardMode);
    const source = normalizeJournalSource(matching, journalCtx);
    return { ok: true, mode: 'restoreLocal', fullProfile: false, sourceBackup: null, source };
  }

  /**
   * v6.48 (§14.12 S2F-R1, v6.24): why a restore of `req` would be refused before its first frame, as the sentence the
   * restore itself would give, or null. The UI disables its restore buttons with it and never copies the checks.
   * It sends nothing: it runs the restore's own pre-slot checks (running, stored record, KS1, source, start check).
   */
  function restoreStartRefusal(req: RestoreRequest): string | null {
    const t = device.transport;
    const kbKey = activeKbKey.value;
    if (!device.connected || device.support !== 'generic' || !(t instanceof BaseTransport) || !kbKey) {
      return tr('error.notConnected');
    }
    if (restoreRunning.value) return tr('mkbw.restore.running');
    if (switchOpRunning.value) return tr('mkbw.refusal.switching');
    const un = unreadableRecord.value;
    if (un !== null) return un.kind === 'newerVersion' ? tr('mkbw.e7.newerVersion') : tr('mkbw.e7.unreadable');
    if (denyEntry.value !== null) return deniedText(denyEntry.value);
    const resolved = resolveRestoreSource(req, kbKey, restoreJournalCtx(t), device.keyboardMode);
    if (!resolved.ok) return resolved.message;
    return checkRestoreStart(resolved.source, device.activeProfile, t.addressFailures);
  }

  /**
   * Number of distinct keys in the active profile that `fitRestoreSource` would lower for `req`
   * (`'baseline'` or `'journal'`), computed purely from reads already held on this connection (0 HID frames).
   * Returns 0 when disconnected, reads are not available yet, or no key would be lowered.
   */
  function restoreFitCount(req: { kind: 'baseline'; profile: number } | { kind: 'journal' }): number {
    void rev.value;
    void perfLedgerRev.value;
    const t = device.transport;
    const kbKey = activeKbKey.value;
    if (!device.connected || device.support !== 'generic' || !(t instanceof BaseTransport) || !kbKey) return 0;
    const prof = device.activeProfile;
    if (req.kind === 'baseline' && req.profile !== prof) return 0;
    const stepUm = !device.unknown.rtPrecision && device.rtPrecision > 0
      ? Math.round(device.rtPrecision * 1000)
      : null;
    if (stepUm === null) return 0;

    const perfNow = new Map<string, Performance>();
    if (profileFacts.value !== null && profileFacts.value.profile === prof) {
      for (const [cell, p] of profileFacts.value.perfByCell) perfNow.set(cell, p);
    }
    const replug = lastReplugCheckRaw.value;
    const replugBase = replug ? (replug.kind === 'raw' ? replug.value : replug.base) : null;
    if (replugBase && !replugBase.failed && replugBase.profile === prof) {
      for (const cmp of replugBase.comparisons) {
        if (cmp.target.startsWith('perf:') && isPlainObject(cmp.actual) && typeof cmp.actual.axisRangeMax === 'number') {
          perfNow.set(cmp.target.slice(5), cmp.actual as unknown as Performance);
        }
      }
    }
    const prefix = `${prof}:`;
    for (const [key, entry] of perfLedger) {
      if (key.startsWith(prefix)) perfNow.set(key.slice(prefix.length), entry.perf);
    }
    if (perfNow.size === 0) return 0;

    const resolved = resolveRestoreSource(req, kbKey, restoreJournalCtx(t), device.keyboardMode);
    if (!resolved.ok) return 0;
    const swTriples = req.kind === 'journal' && device.switchKind === 'free'
      ? restoreTriples(switchRecord.value, prof, resolved.source.perf, perfNow)
      : undefined;
    return fitRestoreSource(resolved.source, perfNow, stepUm, {
      advancedNow: t.advancedSnapshot(),
      ...(swTriples && swTriples.size > 0 ? { switchTriples: swTriples } : {}),
    }).lowered.size;
  }

  /** Steps 5–14 executed inside `sync.runGenericExclusive`'s slot (§14.12, v6.50 §14.12.1). */
  async function runRestoreInSlot(
    req: RestoreRequest,
    t: BaseTransport,
    kbKey: string,
    shownSnapshot: Readonly<Record<string, number>>,
    isSessionLive: () => boolean,
    history: ReturnType<typeof useHistoryStore>,
    step: { key: MessageKey },
    modeFollow: { mode: number | null },
    deferReload: { value: boolean },
  ): Promise<RestoreResult> {
    step.key = 'mkbw.restore.phasePlanA';
    const startActiveProfile = device.activeProfile;
    syncUnionFromStorage(kbKey, activeNoSerial.value);

    // S2PB-5: never write under an unreadable stored record.
    const un = unreadableRecord.value;
    if (un !== null) {
      return restoreResultOf(false, msg(un.kind === 'newerVersion' ? 'mkbw.e7.newerVersion' : 'mkbw.e7.unreadable'));
    }
    // KS1: a denylisted board cannot run a restore.
    if (denyEntry.value !== null) {
      return restoreResultOf(false, deniedDesc(denyEntry.value));
    }

    const journalCtx = restoreJournalCtx(t);
    const lostResult = (what: MessageDesc): RestoreResult => restoreResultOf(
      false,
      msg('mkbw.restore.stopped', { what, reason: msg('mkbw.restore.whyLost') }),
    );
    const emptyReadData = (profile: number | null): RestoreProfileData => ({
      profile,
      select: null,
      profileNames: new Map(),
      lightBase: new Map(),
      palette: new Map(),
      ledPages: new Map(),
      keymap: new Map(),
      perf: new Map(),
      advanced: new Map(),
      rgbSleep: null,
    });

    // Step 6 (part 1): resolve & validate source.
    // For a journal with mode-tagged entries, delay source construction until Step 1 reads the keyboard's mode M (§14.12.1).
    let mode: 'restoreLocal' | 'restoreFile';
    let fullProfile: boolean;
    let sourceBackup: MkbwBackup | null = null;
    let source: RestoreProfileData;
    const rawJournalEntries = req.kind === 'journal'
      ? journal.value.filter((e) => e.profile === null || e.profile === startActiveProfile)
      : [];
    const hasModeJournal = req.kind === 'journal' && rawJournalEntries.some((e) => e.mode !== undefined);

    if (req.kind === 'journal' && hasModeJournal) {
      mode = 'restoreLocal';
      fullProfile = false;
      source = emptyReadData(null);
    } else {
      const resolved = resolveRestoreSource(req, kbKey, journalCtx);
      if (!resolved.ok) return restoreResultOf(false, resolved.messageMsg);
      mode = resolved.mode;
      fullProfile = resolved.fullProfile;
      sourceBackup = resolved.sourceBackup;
      source = resolved.source;

      // Step 5: start check (addressFailures, then shared profileGateReason() for any profile-tagged kind).
      const startRefusalMsg = checkRestoreStartDesc(source, device.activeProfile, t.addressFailures);
      if (startRefusalMsg !== null) return restoreResultOf(false, startRefusalMsg);
    }

    // Step 6 (part 2): identity check (baseline & file only; journal was read from this keyboard).
    if (sourceBackup !== null) {
      let kbIdentity: RestoreIdentity;
      try {
        kbIdentity = await buildKeyboardRestoreIdentity(t);
      } catch (err) {
        return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phasePlanA'), reason: readErrorDesc(err) }));
      }
      const mismatch = identityMismatch(identityFromBackup(sourceBackup), kbIdentity);
      if (mismatch !== null) {
        return restoreResultOf(false, msg(mismatch.key, mismatch.params));
      }
    }

    // DESIGN v6.50 §14.12.1 Step 1 (Start read): after identity check and before Phase 1, read 02 04 01 inside the slot
    // only for a source that holds keymap values or journal entries with a mode.
    const hasKeymapData = source.keymap.size > 0;
    const backupMode: number | null = sourceBackup !== null && isByte(sourceBackup.global.systemMode)
      ? sourceBackup.global.systemMode
      : null;
    const needsModeCheck = hasKeymapData || hasModeJournal;
    const sourceHasMode = (hasKeymapData && backupMode !== null) || hasModeJournal;
    let restoreMode: number | null = null;

    if (needsModeCheck) {
      if (sourceHasMode) {
        // M3-2: source has a mode (backup or journal entry) -> ask 02 04 01 whatever modeReads says,
        // retry once after a miss; never change modeReads on miss; on 2nd miss stop with 0 writes & whyTimeout.
        let readOk = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
          try {
            const m = await device.withTransport(async (trp) => {
              if (!isSessionLive() || trp !== t) throw new Error(tr('error.notConnected'));
              return trp.getSystemMode();
            }, { exclusive: true });
            if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
            restoreMode = m;
            if (device.modeReads !== 'yes') device.modeReads = 'yes';
            readOk = true;
            break;
          } catch (err) {
            if (!isSessionLive() || err instanceof GenericIdentityChangedError) {
              return lostResult(msg('mkbw.restore.phasePlanA'));
            }
            const isMiss = err instanceof TransportTimeoutError || err instanceof NoEchoError;
            if (!isMiss) {
              return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phasePlanA'), reason: readErrorDesc(err) }));
            }
          }
        }
        if (!readOk) {
          return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phasePlanA'), reason: msg('mkbw.restore.whyTimeout') }));
        }
      } else if (device.modeReads !== 'no') {
        if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
        try {
          const m = await device.withTransport(async (trp) => {
            if (!isSessionLive() || trp !== t) throw new Error(tr('error.notConnected'));
            return trp.getSystemMode();
          }, { exclusive: true });
          if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
          restoreMode = m;
          if (device.modeReads !== 'yes') device.modeReads = 'yes';
        } catch (err) {
          if (!isSessionLive() || err instanceof GenericIdentityChangedError) {
            return lostResult(msg('mkbw.restore.phasePlanA'));
          }
          if (device.noteModeReadMiss(err)) {
            restoreMode = null;
          } else {
            return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phasePlanA'), reason: readErrorDesc(err) }));
          }
        }
      }
    }

    // DESIGN v6.50 §14.12.1 Step 2: baseline or file with keymap values and a mode other than M -> refused, 0 writes, no profile select.
    if (sourceBackup !== null && hasKeymapData && backupMode !== null && restoreMode !== null && backupMode !== restoreMode) {
      if (restoreMode !== device.keyboardMode) modeFollow.mode = restoreMode;
      return restoreResultOf(false, msg('mkbw.restore.whyOtherMode', {
        a: modeNameDesc(backupMode),
        b: modeNameDesc(restoreMode),
      }));
    }

    // DESIGN v6.50 §14.12.1 Step 3: journal source filters out other-mode entries before building the source.
    let otherModeEntries: MkbwJournalEntry[] = [];
    if (req.kind === 'journal' && hasModeJournal) {
      const partitioned = partitionJournalByMode(rawJournalEntries, restoreMode);
      otherModeEntries = partitioned.otherMode;
      if (otherModeEntries.length > 0 && partitioned.matching.length === 0) {
        if (restoreMode !== null && restoreMode !== device.keyboardMode) modeFollow.mode = restoreMode;
        return restoreResultOf(false, ...otherModeMessages(otherModeEntries));
      }
      source = normalizeJournalSource(partitioned.matching, journalCtx);
      const startRefusalMsg = checkRestoreStartDesc(source, device.activeProfile, t.addressFailures);
      if (startRefusalMsg !== null) return restoreResultOf(false, startRefusalMsg);
    }

    let restoreSource = mode === 'restoreLocal' ? buildRestoreSource(source) : undefined;
    // DESIGN v6.48n N1 (M2): count distinct targets written or verified across all phases.
    const restoredTargets = new Set<string>();
    const recordRestoredTargets = (jobs: readonly RestoreJob[]): void => {
      for (const job of jobs) {
        switch (job.kind) {
          case 'profileSelect': restoredTargets.add('profileSelect'); break;
          case 'profileName': restoredTargets.add(`profileName:${job.profile}`); break;
          case 'lightBase': restoredTargets.add(`lightBase:${job.area}`); break;
          case 'palette': restoredTargets.add(`palette:${job.area}`); break;
          case 'ledPage': restoredTargets.add(`ledPage:${job.area},${job.page}`); break;
          case 'keymap': restoredTargets.add(`keymap:${job.layer}:${job.pos.row},${job.pos.col}`); break;
          case 'advanced':
            if (job.op === 'socd' || job.op === 'rs') {
              restoredTargets.add(`adv:${job.first.row},${job.first.col}`);
              restoredTargets.add(`adv:${job.second.row},${job.second.col}`);
            } else {
              restoredTargets.add(`adv:${job.pos.row},${job.pos.col}`);
            }
            break;
          case 'perf': restoredTargets.add(`perf:${job.pos.row},${job.pos.col}`); break;
          case 'rgbSleep': restoredTargets.add('rgbSleep'); break;
        }
      }
    };
    const hasProfileData = source.profileNames.size > 0
      || source.lightBase.size > 0
      || source.palette.size > 0
      || source.ledPages.size > 0
      || source.keymap.size > 0
      || source.perf.size > 0
      || source.advanced.size > 0;

    // Step 7: Phase 1 — profile select if source profile differs from keyboard's active profile.
    const phase1Job = buildPhase1(source.profile, device.activeProfile);
    const ranPhase1 = phase1Job !== null && phase1Job.kind === 'profileSelect';
    if (phase1Job !== null && phase1Job.kind === 'profileSelect') {
      step.key = 'mkbw.restore.phaseProfile';
      const res1 = await runRestorePhase(
        t,
        msg('mkbw.restore.phaseProfile'),
        [phase1Job],
        mode,
        restoreSource,
        device.activeProfile,
        null,
        null,
        modeFollow,
      );
      if (!res1.ok) return res1;
      recordRestoredTargets([phase1Job]);
      // Pin (b): device.activeProfile follows INSIDE the slot and pages reload before Plan A's read.
      await device.followRestoredProfile(phase1Job.profile);
      if (!isSessionLive()) {
        return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phaseProfile'), reason: msg('mkbw.restore.whyLost') }));
      }
    }

    const targetProfile = source.profile ?? device.activeProfile;
    const readProfileCheck = hasProfileData || ranPhase1;
    const needsProfileOrRgbRead = readProfileCheck || source.rgbSleep !== null;

    // Step 8: Plan A's read + findNeverWritten + WR4 file precheckFile (v6.44b V44-1, v6.50 §14.12.1 step 4).
    step.key = 'mkbw.restore.phasePlanA';
    if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
    let planARead: RestoreProfileData;
    let planAFacts: GenericFacts;
    if (needsProfileOrRgbRead) {
      try {
        const r = await readRestoreProfile(source, {
          fullProfile,
          readProfileCheck,
          expectedProfile: readProfileCheck ? targetProfile : undefined,
          expectedMode: restoreMode,
          expectedTransport: t,
          isSessionLive,
        });
        planARead = r.data;
        planAFacts = r.facts;
      } catch (err) {
        if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
        if (err instanceof RestoreModeChangedError) {
          modeFollow.mode = err.newMode;
          return restoreResultOf(false, msg('mkbw.restore.stopped', {
            what: msg('mkbw.restore.phasePlanA'),
            reason: msg('mkbw.restore.whyModeChanged', { mode: modeNameDesc(err.newMode) }),
          }));
        }
        return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phasePlanA'), reason: readErrorDesc(err) }));
      }
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
    } else {
      planARead = emptyReadData(source.profile);
      planAFacts = createGenericFacts();
    }

    // v6.45e (MW7-43): re-check journal LED pages with exact counts from Plan A's 02 08 00 read before planning.
    if (req.kind === 'journal' && source.ledPages.size > 0) {
      const postReadLedPageCount = (area: number): number | null => {
        if (planAFacts.lightingAreas?.truncated) return null;
        const count = t.ledCount(area);
        return count > 0 ? Math.ceil(count / LED_RECORDS_PER_PACKET) : null;
      };
      source = pruneSourceLedPages(source, postReadLedPageCount);
      restoreSource = buildRestoreSource(source);
    }

    // Fit distances above the key's target switch travel before planning/precheck;
    // for journal switch restores on 'free' boards, perf cells use the R being restored, not the present one.
    // `restoreSource` keeps the original unfitted source for Lock 2 policy exceptions.
    const rawSource = source;
    const planASwitchTriples = req.kind === 'journal' && device.switchKind === 'free'
      ? restoreTriples(switchRecord.value, targetProfile, rawSource.perf, planARead.perf)
      : undefined;
    const fitA = fitRestoreSource(rawSource, planARead.perf, planAFacts.stepUm, {
      advancedNow: planARead.advanced,
      ownRange: mode === 'restoreFile',
      ...(planASwitchTriples && planASwitchTriples.size > 0 ? { switchTriples: planASwitchTriples } : {}),
    });
    source = fitA.source;
    const loweredAdv = new Set<string>();
    let loweredPerf: ReadonlySet<string> = new Set<string>();
    if (fitA.lowered.size > 0) {
      const perfLowered = new Set<string>();
      for (const cell of fitA.lowered) {
        const origAdv = rawSource.advanced.get(cell);
        const fitAdv = source.advanced.get(cell);
        if (origAdv && fitAdv && !advancedRecordEqual(origAdv, fitAdv)) loweredAdv.add(cell);
        const origPerf = rawSource.perf.get(cell);
        const fitPerf = source.perf.get(cell);
        if (origPerf && fitPerf && !perfTuningEqual(origPerf, fitPerf)) perfLowered.add(cell);
      }
      loweredPerf = perfLowered;
    }

    // DESIGN v6.48n N1 + v6.50 §14.12.1 step 3: never skip a target with an open onCommit journal entry on this profile
    // (of matching mode) as "equal"; other-mode entries and mode-tagged entries under unknown restoreMode are left out.
    const restoreProfile = source.profile ?? startActiveProfile;
    const forceTargets = new Set<string>();
    const profileOnCommit = journal.value.filter((e) => e.applied === 'onCommit' && e.profile === restoreProfile);
    for (const entry of profileOnCommit) {
      if (entry.mode !== undefined && entry.mode !== restoreMode) continue;
      for (const { target } of entry.targets) forceTargets.add(target);
    }

    const planOpts: RestorePlanOptions = {
      keys: device.keys,
      legend: (id) => {
        const k = device.keys[id];
        return k ? device.legend(k) : String(id);
      },
      forceTargets,
    };

    const neverMsg = findNeverWrittenDesc(source, planARead, planOpts);
    if (neverMsg !== null) {
      return restoreResultOf(false, msg('mkbw.restore.cannotWrite', { what: neverMsg }));
    }

    const planAJobs = buildPlanA(source, planARead, planOpts);
    const rgbJob = buildRgbSleep(source, planARead);

    if (mode === 'restoreFile') {
      const planBPreview = buildPlanB(source, planARead, planOpts);
      const refusal = precheckFile([planAJobs, planBPreview, rgbJob], planAFacts, ALL_WRITE_KIND_SET, t.addressFailures);
      if (refusal !== null) {
        sync.lastErrorDetail = refusal.detail;
        return restoreResultOf(false, msg('mkbw.restore.outOfLimit', {
          what: refusal.labelMsg,
          limit: msg(restoreLimitKey(refusal.kind)),
        }));
      }
    }

    // Step 9: Plan A batch (name -> lighting -> keymap -> advanced clears -> advanced records; commits groups 3/4/5).
    // DESIGN v6.50 §14.12.1 steps 5 & 6: keymap jobs carry restoreMode as keymapMode; runner checks mode after commits.
    if (planAJobs.length > 0) {
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
      const resA = await runRestorePhase(
        t,
        msg('mkbw.restore.phasePlanA'),
        planAJobs,
        mode,
        restoreSource,
        targetProfile,
        planARead,
        restoreMode,
        modeFollow,
      );
      if (!resA.ok) return resA;
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanA'));
      recordRestoredTargets(planAJobs);
    }

    // Step 10: Re-read 04 01 of every key (exclusive), build Plan B with latest sensor block, batch + commit group 2.
    let planBSwitchTriples: Map<string, SwitchTargetTriple> | undefined;
    if (source.perf.size > 0) {
      step.key = 'mkbw.restore.phasePlanB';
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanB'));
      let rereadPerf: Map<string, Performance>;
      try {
        rereadPerf = await rereadAllPerformance(source, fullProfile, t, isSessionLive);
      } catch (err) {
        if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanB'));
        return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phasePlanB'), reason: readErrorDesc(err) }));
      }
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanB'));
      if (req.kind === 'journal' && device.switchKind === 'free') {
        const triples = restoreTriples(switchRecord.value, targetProfile, rawSource.perf, rereadPerf);
        if (triples.size > 0) planBSwitchTriples = triples;
      }
      // No `ownRange` here: a picked file has passed the pre-check, and the board may have reset a key whose own deep
      // values fit A left alone. Stopping now would leave the restore half done.
      const fitB = fitRestoreSource(
        { ...rawSource, advanced: new Map() },
        rereadPerf,
        planAFacts.stepUm,
        planBSwitchTriples ? { switchTriples: planBSwitchTriples } : {},
      );
      source = { ...source, perf: fitB.source.perf };
      loweredPerf = fitB.lowered;
      const rereadData: RestoreProfileData = { ...planARead, perf: rereadPerf };
      const planBOpts: RestorePlanOptions = planBSwitchTriples
        ? { ...planOpts, switchTriples: planBSwitchTriples }
        : planOpts;
      const planBJobs = buildPlanB(source, rereadData, planBOpts);
      if (planBJobs.length > 0) {
        const planBRestoreSource = mode === 'restoreLocal'
          ? buildRestoreSource(rawSource, planBSwitchTriples)
          : undefined;
        const resB = await runRestorePhase(
          t,
          msg('mkbw.restore.phasePlanB'),
          planBJobs,
          mode,
          planBRestoreSource,
          targetProfile,
          rereadData,
          null,
          modeFollow,
        );
        if (!resB.ok) return resB;
        if (!isSessionLive()) return lostResult(msg('mkbw.restore.phasePlanB'));
        recordRestoredTargets(planBJobs);
      }
    }

    // Step 11: RGB sleep (one-job batch, applied at once).
    if (rgbJob !== null) {
      step.key = 'mkbw.restore.phaseRgbSleep';
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phaseRgbSleep'));
      const resRgb = await runRestorePhase(
        t,
        msg('mkbw.restore.phaseRgbSleep'),
        [rgbJob],
        mode,
        restoreSource,
        targetProfile,
        planARead,
        null,
        modeFollow,
      );
      if (!resRgb.ok) return resRgb;
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phaseRgbSleep'));
      recordRestoredTargets([rgbJob]);
    }

    // Step 12: Post-restore full read and compareAfterRestore (DESIGN v6.50 §14.12.1 step 7: check mode before compare).
    step.key = 'mkbw.restore.phaseVerify';
    if (!isSessionLive()) return lostResult(msg('mkbw.restore.phaseVerify'));
    let afterData: RestoreProfileData;
    if (needsProfileOrRgbRead) {
      try {
        const r = await readRestoreProfile(source, {
          fullProfile,
          readProfileCheck,
          expectedMode: restoreMode,
          expectedTransport: t,
          isSessionLive,
        });
        // S2 (v6.48h): before counting, re-read any differing LED page with settle waits (20/40/80 ms).
        afterData = await settleAfterRestoreLedPages(
          source,
          r.data,
          (area, page) => device.withTransport(async (trp) => {
            if (!isSessionLive() || trp !== t) throw new Error(tr('error.notConnected'));
            const full = await trp.readLedMatrix(area, [page]);
            return full.slice(page * LED_RECORDS_PER_PACKET, (page + 1) * LED_RECORDS_PER_PACKET);
          }),
          { stillCurrent: () => isSessionLive() && t.connected },
        );
      } catch (err) {
        if (!isSessionLive()) return lostResult(msg('mkbw.restore.phaseVerify'));
        if (err instanceof RestoreModeChangedError) {
          modeFollow.mode = err.newMode;
          return restoreResultOf(false, msg('mkbw.restore.stopped', {
            what: msg('mkbw.restore.phaseVerify'),
            reason: msg('mkbw.restore.whyModeChanged', { mode: modeNameDesc(err.newMode) }),
          }));
        }
        return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phaseVerify'), reason: readErrorDesc(err) }));
      }
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phaseVerify'));
    } else {
      afterData = emptyReadData(source.profile);
    }

    const cmp = compareAfterRestore(source, planARead, afterData, planBSwitchTriples);
    if (cmp.differs > 0) {
      return restoreResultOf(false, msg('mkbw.restore.stopped', {
        what: msg('mkbw.restore.phaseVerify'),
        reason: msg('mkbw.restore.verifyMismatch', { n: cmp.differs }),
      }));
    }

    // Step 13 (v6.45 C4B-R1): trailing journal profileSelect phase — restored LAST, after Plan B, RGB sleep, and compare.
    const trailingSelectJob = buildPhase1(source.select, device.activeProfile);
    let ranTrailingSelect = false;
    if (trailingSelectJob !== null && trailingSelectJob.kind === 'profileSelect') {
      step.key = 'mkbw.restore.phaseProfile';
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phaseProfile'));
      const resSel = await runRestorePhase(
        t,
        msg('mkbw.restore.phaseProfile'),
        [trailingSelectJob],
        mode,
        restoreSource,
        device.activeProfile,
        null,
        null,
        modeFollow,
      );
      if (!resSel.ok) return resSel;
      recordRestoredTargets([trailingSelectJob]);
      ranTrailingSelect = true;
      // v6.47d: the last write is done; the page stores forget their records before the reload below, not after it.
      moveRestoreEpoch();
      // Pin (b): device.activeProfile follows inside the slot.
      await device.followRestoredProfile(trailingSelectJob.profile);
      if (!isSessionLive()) return lostResult(msg('mkbw.restore.phaseProfile'));
    }

    // Step 14 (v6.45c/v6.45d/v6.45e C4D-R1, MW7-39, MW7-43, v6.50 §14.12.1): On success only — settle only entries whose
    // mode is not another mode and whose every target is usable (using live counts now known from Plan A's read) and covered by `source`.
    const settleCtx: JournalSourceContext = {
      profileCount: reportedProfileCount.value ?? device.profileCount,
      ledPageCount: (area) => {
        if (planAFacts.lightingAreas) {
          if (planAFacts.lightingAreas.truncated) return 0;
          const count = t.ledCount(area);
          return count > 0 ? Math.ceil(count / LED_RECORDS_PER_PACKET) : 0;
        }
        const count = t.ledCount(area);
        return count > 0 ? Math.ceil(count / LED_RECORDS_PER_PACKET) : null;
      },
    };
    const coveredIds = new Set(
      journal.value.filter((e) => entryCoveredBySource(e, source, settleCtx, restoreMode)).map((e) => e.id),
    );
    settleRestoredJournal(kbKey, coveredIds);

    // v6.45e: count distinct unusable targets in this restore's own scope (restore's profile or global;
    // for baseline/file, only targets the source holds; other-mode and unknown-mode entries excluded).
    const unusableTargets = new Set<string>();
    for (const entry of journal.value) {
      if (entry.profile !== null && entry.profile !== restoreProfile) continue;
      if (entry.mode !== undefined && entry.mode !== restoreMode) continue;
      for (const { target, before } of entry.targets) {
        if (journalBeforeUsable(target, before, settleCtx)) continue;
        if (req.kind !== 'journal' && !sourceHoldsTarget(target, entry.profile, source)) continue;
        unusableTargets.add(`${entry.profile ?? 'global'}:${target}`);
      }
    }

    dismissNoserialNotice(shownSnapshot);
    history.clear();

    // v6.47d: every write of this restore is done. Move the epoch before the pages reload below, so a store's watch
    // drops what it held and its records are then filled from this reload, not cleared after it.
    if (!restoreEpochMoved && restoreWriteFrames > 0) moveRestoreEpoch();

    // DESIGN v6.50 §14.12.1: a restore that ends well but started in a mode the app did not know follows it after slot release.
    if (restoreMode !== null && restoreMode !== device.keyboardMode) {
      modeFollow.mode = restoreMode;
    }

    if (isSessionLive()) {
      if (afterData.profileNames.size > 0 && device.profileNames.length > 0) {
        const nextNames = [...device.profileNames];
        let namesChanged = false;
        for (const [p, name] of afterData.profileNames) {
          if (p >= 0 && p < nextNames.length && nextNames[p] !== name) {
            nextNames[p] = name;
            namesChanged = true;
          }
        }
        if (namesChanged) device.profileNames = nextNames;
      }
      if (!ranTrailingSelect) {
        if (modeFollow.mode !== null) {
          // Defer page reload until after slot release so followKeyboardMode updates keyboardMode first (no extra toast).
          deferReload.value = true;
        } else {
          const layer0Codes = afterData.keymap.size > 0
            ? device.keys.map((k) => afterData.keymap.get(`0,${k.row},${k.col}`) ?? device.layer0[k.id] ?? 0)
            : [...device.layer0];
          // A key read after the restore is known now; one read neither then nor before stays unread.
          const layer0Unread = device.keys
            .filter((k) => !afterData.keymap.has(`0,${k.row},${k.col}`)
              && (device.layer0Unread.has(k.id) || (layer0Codes.length === device.keys.length && device.layer0[k.id] === undefined)))
            .map((k) => k.id);
          await device.followRestoredProfile(device.activeProfile, { layer0Codes, layer0Unread });
        }
      }
    }

    const loweredKeys = new Set<string>([...loweredAdv, ...loweredPerf]);
    const switchKept = req.kind === 'journal' && cmp.switchDiffers > 0;
    const parts: StoredMessage[] = [];
    if (restoredTargets.size > 0) parts.push(msg('mkbw.restore.done', { n: restoredTargets.size }));
    // Not beside a line that names a value the restore could not put back: "nothing to restore" would contradict it.
    else if (!switchKept && unusableTargets.size === 0 && otherModeEntries.length === 0) parts.push(msg('mkbw.restore.nothing'));
    if (loweredKeys.size > 0) parts.push(msg('mkbw.restore.fitted', { k: loweredKeys.size }));
    if (cmp.axisDiffers) parts.push(msg('mkbw.restore.axisDiffers'));
    if (cmp.switchDiffers > 0) parts.push(msg(switchKept ? 'mkbw.restore.switchKept' : 'mkbw.restore.switchDiffers', { k: cmp.switchDiffers }));
    if (cmp.sensorDiffers) parts.push(msg('mkbw.restore.sensorDiffers'));
    if (unusableTargets.size > 0) parts.push(msg('mkbw.restore.journalUnusable', { m: unusableTargets.size }));
    for (const m of otherModeMessages(otherModeEntries)) parts.push(m);
    return restoreResultOf(true, ...parts);
  }

  /**
   * Orchestrates a generic keyboard restore (DESIGN §14.12 steps 0–15, pins (a)–(e), v6.44b V44-1..V44-7, v6.50 §14.12.1).
   * Resolves `{ ok, message }` (with toast); rejects ONLY for pin (e) when the session ended before/at the slot.
   */
  async function runRestore(req: RestoreRequest): Promise<RestoreResult> {
    // Step 0: refuse a second restore or restore during a switch operation with 0 frames and no state change (kills MW7-21).
    if (restoreRunning.value || switchOpRunning.value) {
      const res = restoreResultOf(false, msg(switchOpRunning.value ? 'mkbw.refusal.switching' : 'mkbw.restore.running'));
      useToast().show(res.message, 'error');
      return res;
    }
    const startTransport = device.transport;
    const startKbKey = activeKbKey.value;
    if (!device.connected || device.support !== 'generic' || !(startTransport instanceof BaseTransport) || !startKbKey) {
      const res = restoreResultOf(false, msg('error.notConnected'));
      useToast().show(res.message, 'error');
      return res;
    }

    // Step 1: set session-scoped restore flag, suspend history, snapshot noserial notice & start profile.
    const startConn = device.connection;
    const startProfile = device.activeProfile;
    const hadBlockingAtStart = hasBlockingJournal.value;
    const shownSnapshot = { ...noserialUncheckedShown.value };
    const myToken = ++restoreSeq;
    activeRestore.value = { token: myToken, conn: startConn, transport: startTransport };
    const history = useHistoryStore();
    const resumeHistory = history.suspend();
    let holdRelease: (() => void) | null = null;
    const isSessionLive = (): boolean => (
      device.connection === startConn
      && device.transport === startTransport
      && device.connected
    );

    const PIN_E = '__mkbw_restore_session_ended__';
    let reloadAfterSlot = false;
    const modeFollow: { mode: number | null } = { mode: null };
    const deferReload: { value: boolean } = { value: false };
    try {
      // Step 2: wait for any in-flight facts-chain task, then verify session (R-b, pin (e)).
      await waitForFactsRead();
      if (!isSessionLive()) throw new ReportedError(tr('mkbw.restore.whyLost'), msg('mkbw.restore.whyLost'));

      // Step 3: flush pending pre-click edits (ignoring rejection), then hold with NO await in between.
      await sync.flush().catch(() => undefined);
      if (!isSessionLive()) throw new ReportedError(tr('mkbw.restore.whyLost'), msg('mkbw.restore.whyLost'));
      holdRelease = sync.hold();

      // Step 4: take sync's exclusive slot; gate checks ONLY session liveness (pin (a), pin (e)).
      let result: RestoreResult;
      try {
        result = await sync.runGenericExclusive(
          () => (isSessionLive() ? null : PIN_E),
          async () => {
            const step = reactive<{ key: MessageKey }>({ key: 'mkbw.restore.phasePlanA' });
            restoreStep.value = step;
            // v6.47e (P3A-6): the ledger is cleared only where the epoch moves (`moveRestoreEpoch`), and the epoch moves
            // only for a restore that sent a write frame. A restore that wrote nothing changed no record.
            restoreEpochMoved = false;
            restoreWriteFrames = 0;
            const offFrames = startTransport.onPacketRaw((dir, bytes) => {
              if (dir === 'out' && kindOf(Array.from(bytes.subarray(0, 4))) !== null) restoreWriteFrames += 1;
            });
            try {
              return await runRestoreInSlot(
                req, startTransport, startKbKey, shownSnapshot, isSessionLive, history, step, modeFollow, deferReload,
              );
            } catch (err) {
              // v6.45d (C4D-R3): never reject from inside the slot; map to mkbw.restore.stopped + lastErrorDetail.
              const raw = err instanceof Error ? err.message : String(err);
              if (raw) sync.lastErrorDetail = raw;
              const reasonMsg = isSessionLive() ? msg('mkbw.restore.whyError') : msg('mkbw.restore.whyLost');
              return restoreResultOf(false, msg('mkbw.restore.stopped', { what: msg(step.key), reason: reasonMsg }));
            } finally {
              offFrames();
              // v6.47d/v6.47e: once per restore, and only after a write frame. A restore that reached its final page
              // reload moved it there already, and then nothing is cleared here. Moved here, the open pages reload
              // after the slot is released (P3A-6).
              if (!restoreEpochMoved && restoreWriteFrames > 0) {
                moveRestoreEpoch();
                reloadAfterSlot = true;
              }
              restoreStep.value = null;
              // Step 15 (part 1): dropQueued BEFORE slot release, ONLY if this session is still live (pin (c), MW7-30).
              if (isSessionLive()) sync.dropQueued(tr('mkbw.restore.running'));
            }
          },
        );
      } catch (err) {
        if (err instanceof Error && err.message === PIN_E) {
          throw new ReportedError(tr('mkbw.restore.whyLost'), msg('mkbw.restore.whyLost'));
        }
        throw err;
      }

      // DESIGN v6.50 §14.12.1: follow the mode AFTER the slot is released, quietly (the restore result names the change),
      // and while restoreRunning is still set so the mode watcher does not schedule a duplicate replug check (M3-1).
      if (modeFollow.mode !== null && isSessionLive()) {
        await device.followKeyboardMode(modeFollow.mode, 0, { quiet: true }).catch(() => undefined);
      }

      // v6.47e (P3A-6): the restore wrote and ended before its final reload (or deferred reload for modeFollow),
      // so reload open pages from the board while the session lives (a stopped session still reads).
      if ((reloadAfterSlot || deferReload.value) && isSessionLive()) {
        const reuseLayer0 = modeFollow.mode !== null && device.layer0.length === device.keys.length
          ? { layer0Codes: [...device.layer0], layer0Unread: [...device.layer0Unread] }
          : undefined;
        await device.followRestoredProfile(device.activeProfile, reuseLayer0).catch(() => undefined);
      }

      // Never show a stale session's toast on a newer connection (V44-4).
      if (device.connection === startConn) {
        useToast().show(result.message, result.ok ? 'success' : 'error');
      }
      return result;
    } finally {
      // Step 15 (no await inside): dropQueued (if live), slot already released, release hold & history resume (pin (c)),
      // clear flag (only if still ours), bump + syncGrant (S2F-R1), then schedule profile watcher work once (V44-3).
      if (isSessionLive()) sync.dropQueued(tr('mkbw.restore.running'));
      holdRelease?.();
      resumeHistory();
      if (activeRestore.value?.token === myToken) activeRestore.value = null;
      if (isSessionLive()) syncProfileNamesFromTransport(startTransport, false);
      bump();
      if (isSessionLive()) {
        // DESIGN v6.48m M1(a): clear stale replug check result when Restore ends, success or not.
        clearLastReplugCheckForProfile(startProfile);
        const curProf = device.activeProfile;
        if (curProf !== startProfile) clearLastReplugCheckForProfile(curProf);
        if (req.kind === 'baseline' && req.profile !== startProfile && req.profile !== curProf) {
          clearLastReplugCheckForProfile(req.profile);
        }
        syncGrant();
        const kbKey = activeKbKey.value;
        if (
          kbKey
          && wasConnectedGeneric
          && device.status === 'connected'
          && device.support === 'generic'
          // DESIGN v6.49 P1 / D-2 / L1: also reach auto-on / case-3 when writes are off or a blocking journal just cleared with no usable baseline.
          && (curProf !== startProfile || !profileFactsReady.value || hasBlockingJournal.value || !writesEnabled.value || (hadBlockingAtStart && !hasBaseline(curProf)))
        ) {
          scheduleProfileWatcherWork(startConn, curProf, kbKey);
        }
      }
    }
  }

  /** Restores `profile`'s local baseline (`'restoreLocal'`, §14.12). */
  function restoreFromBaseline(profile = device.activeProfile): Promise<RestoreResult> {
    return runRestore({ kind: 'baseline', profile });
  }

  /** Restores from a user-picked backup JSON object (`'restoreFile'`, §14.12 WR4). */
  function restoreFromFile(json: unknown): Promise<RestoreResult> {
    return runRestore({ kind: 'file', json });
  }

  /** Restores blocking journal entries of the active profile plus global entries (`'restoreLocal'`, §14.11, §14.12). */
  function restoreJournal(): Promise<RestoreResult> {
    return runRestore({ kind: 'journal' });
  }

  // ------------------------------------------------------------------ Write report (§14.16, F12, S2PB-5)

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
    const curSessionStop = sessionStop.value
      ? { at: sessionStop.value.at, kind: sessionStop.value.kind }
      : null;
    const log = [...writeLog.value];
    if (stop?.frames && !log.some((e) => e.t === stop.frames.t && e.target === stop.frames.target && e.result === stop.frames.result)) {
      log.push(sanitizeWriteLogRecord(stop.frames));
    }
    const identity = rawBackup
      ? cloneJson(rawBackup.identity)
      : (t && device.info && device.version
          ? buildBackupIdentity(t, connFacts.value && hasValidLayoutRows(connFacts.value.layoutRowsHex) ? connFacts.value.layoutRowsHex : [])
          : null);
    const un = unreadableRecord.value;

    const payload: MkbwWriteReportPayload = {
      schema: MKBW_REPORT_SCHEMA,
      buildVersion: appBuildVersion(),
      at: now.toISOString(),
      support: device.support ?? null,
      identity,
      stop,
      sessionStop: curSessionStop,
      journal: sanitizeJournalForReport(journal.value),
      writeLog: log,
      backup: backupNoName,
      addressFailures: base ? [...base.addressFailures] : [],
      ...(un ? { storedRecord: { bytes: un.bytes, why: un.why } } : {}),
    };
    const fileName = writeReportFileName(device.info?.boardIdHex ?? identity?.boardIdHex, now);
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    return { payload, fileName, json };
  }

  // ------------------------------------------------------------------ Register sync hooks (Phase A + v6.14)

  sync.setGenericHooks({
    beforeBatch(t, mode, jobs) {
      if (mode === 'restore') return;
      // V14-1: union stored journal/stop BEFORE every write check so another tab's entry blocks immediately!
      syncUnionFromStorage(activeKbKey.value, activeNoSerial.value);
      if (hasBlockingJournal.value || !allGlobalChecksPass.value || sessionStop.value !== null) {
        syncGrant();
      }
      // S2PB-1 (MW9-26): beforeBatch NEVER grants! With no grant, refuse with the exact §14.13 reason (S2PB-3).
      const firstKind = jobs.find((j) => j.kind !== undefined)?.kind;
      if (!(t instanceof BaseTransport) || !t.hasGenericGrant || !writesActive.value) {
        throw new PermanentSyncError(refusalReason(firstKind));
      }
      if (firstKind !== undefined && jobs.every((j) => j.kind !== undefined && !featureChecks.value[j.kind].ok)) {
        throw new PermanentSyncError(refusalReason(firstKind));
      }
    },
    checkJobRow,
    addressFailureText,
    refusalReason,
    async ensureBaseline(t, profile, guardMode = null) {
      const connAtStart = device.connection;
      const kbKeyAtStart = activeKbKey.value;
      if (!kbKeyAtStart || !device.connected || device.support !== 'generic') {
        throw new Error(tr('error.notConnected'));
      }
      // F-G-6 item 4 / L2 / L4: read and validate storage fresh (no cache) before any edit batch writes.
      const existing = loadValidatedBaseline(kbKeyAtStart, profile);
      if ('backup' in existing) return;
      if ('newer' in existing) {
        bump();
        throw sentenceError('mkbw.e7.newerVersion');
      }
      // L1: refuse to capture a baseline automatically while blocked (blocking journal, dirty map, stop, or E-check failure).
      if (!canAutoStoreBaseline(kbKeyAtStart)) {
        throw new MkbwSentenceError(refusalReason());
      }
      // DESIGN v6.50 §14.5.1: automatic backup retries once immediately after a mid-backup mode change;
      // if the backup's mode differs from the runner guard's mode, refuse the batch unwritten without reading again.
      let sawModeChange = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        let res: Awaited<ReturnType<typeof readProfileBackupFromTransport>>;
        try {
          res = await readProfileBackupFromTransport(t);
        } catch (err) {
          if (
            err instanceof BackupModeChangedError
            && attempt === 0
            && device.connected
            && device.support === 'generic'
            && device.connection === connAtStart
            && activeKbKey.value === kbKeyAtStart
            && device.activeProfile === profile
          ) {
            sawModeChange = true;
            continue;
          }
          throw err;
        }
        if (
          !device.connected
          || device.support !== 'generic'
          || device.connection !== connAtStart
          || activeKbKey.value !== kbKeyAtStart
        ) {
          throw new Error(tr('error.notConnected'));
        }
        if (device.activeProfile !== profile) {
          throw sentenceError('mkbw.backup.profileChanged');
        }
        if (!canAutoStoreBaseline(kbKeyAtStart)) {
          throw new MkbwSentenceError(refusalReason());
        }
        storeBaselineForProfile(profile, res.backup, { notifyIfDamaged: true });
        applyFacts(res.nextConnFacts, res.nextProfileFacts);
        if (guardMode !== null && res.readMode !== null && res.readMode !== guardMode) {
          throw new BackupModeChangedError(res.readMode);
        }
        return { mode: res.readMode, changed: sawModeChange };
      }
      return;
    },
    journalStart,
    journalUpdate,
    journalRemove,
    recordWriteLog,
    onBoardStop,
    onTimeoutStop,
    onF4Stop,
    onModeStop,
    onRefusalStop,
    onStorageStop,
    onStep1NoEcho: () => recordReadNoEcho('02 03 01'),
    onBatchSuccess,
    onBatchEnd: () => {
      clearLiveJournalIds();
      syncProfileNamesFromTransport();
    },
    enqueueRefusal: (kind?: WriteKind) => {
      if (restoreRunning.value) return tr('mkbw.restore.running');
      if (switchOpRunning.value) return tr('mkbw.refusal.switching');
      // DESIGN v6.49 P2 / P3: refuse edits while a pending backup read covers them; never leave them queued.
      if (backupReading.value) {
        const needsProfile = kind === undefined || PROFILE_KIND_SET.has(kind);
        if (!writesEnabled.value || !factsReadDone.value || (needsProfile && !profileFactsReady.value)) {
          return refusalReason(kind);
        }
      }
      return null;
    },
  });

  function clearStopRecords(): boolean {
    if (import.meta.env.MODE !== 'development') return false;
    const kbKey = activeKbKey.value;
    if (!kbKey) return false;
    const mem = getOrCreatePageEntry(kbKey);
    const prevStop = mem.stop;
    const prevStopMsg = mem.stopReasonMsg;
    mem.stop = null;
    mem.stopReasonMsg = null;
    const saved = mutateStoredRecord(kbKey, activeNoSerial.value, (rec) => {
      rec.stop = null;
    });
    if (!saved) {
      mem.stop = prevStop;
      mem.stopReasonMsg = prevStopMsg;
      bump();
      return false;
    }
    if (mem.pendingRetry) {
      mem.pendingRetry.detachListener?.();
      mem.pendingRetry = null;
    }
    sessionStop.value = null;
    bump();
    syncGrant();
    return true;
  }

  if (import.meta.env.MODE === 'development' && typeof window !== 'undefined') {
    void import('./mkbwH4').then((m) => {
      (window as unknown as { __mkbwH4?: unknown }).__mkbwH4 = m.createMkbwH4({
        refusalReason,
        isRestoreRunning: () => restoreRunning.value,
        getActiveKbKey: () => activeKbKey.value,
        clearStopRecords,
        perfRecordEqual,
      });
    });
  }

  /** W5 (§14.8, §14.13): the last non-zero openMode this connection reported for `area`, or null (v6.47). */
  function knownOpenMode(area: number): number | null {
    void rev.value;
    return connOpenModes.get(area) ?? null;
  }

  /** v6.47c (P3A-4): the mark a page store takes before it sends a read whose result it will note. */
  function readMark(): ReadMark {
    return { conn: device.connection, epoch: restoreEpoch.value };
  }
  /** v6.47c: a mark is current while neither the connection nor the restore epoch moved since it was taken. */
  function markCurrent(mark: ReadMark): boolean {
    return mark.conn === device.connection && mark.epoch === restoreEpoch.value && device.connected;
  }

  /**
   * W5 (v6.47, v6.47b P3A-2, v6.47c P3A-4): records a non-zero openMode that a page store read under `mark`
   * (`readMark()` taken before the read). A late read of an older connection or from before a restore is ignored.
   */
  function noteOpenMode(mark: ReadMark, area: number, openMode: number): void {
    if (!markCurrent(mark)) return;
    if (device.support !== 'generic' || !Number.isInteger(area) || area < 0) return;
    if (!Number.isInteger(openMode) || openMode <= 0 || openMode > 0xff) return;
    if (connOpenModes.get(area) === openMode) return;
    connOpenModes.set(area, openMode);
    bump();
  }

  /**
   * v6.47b (P3A-1), v6.47c (P3A-4), v6.47e: records a `04 01` that a page store read under `mark` (`readMark()` taken
   * before the read), so the latest read of each key wins. Ignored for an older connection or epoch and on AE64. The
   * epoch check is the whole restore rule: a note taken before a restore's move is wiped by the move's clear or refused
   * by its old epoch, and a note taken after it (the final reload's) counts.
   */
  function notePerfRead(mark: ReadMark, profile: number, row: number, col: number, perf: Performance): void {
    if (!markCurrent(mark) || device.support !== 'generic') return;
    perfLedger.set(`${profile}:${row},${col}`, { seq: ++ledgerSeq, perf: { ...perf } });
    perfLedgerRev.value++;
  }

  /** WR11 (v6.47, v6.47b): the latest `04 01` of key `row,col` on `profile` that this connection recorded, or undefined. */
  function profilePerfOf(profile: number, row: number, col: number): Performance | undefined {
    const p = perfLedger.get(`${profile}:${row},${col}`);
    return p ? { ...p.perf } : undefined;
  }

  return {
    // State
    activeKbKey,
    activeNoSerial,
    writesEnabled,
    writesActive,
    restoreRunning,
    switchOpRunning,
    restoreEpoch,
    restorePhase,
    goneJournalIds,
    otherModeJournalIds,
    boardStop,
    sessionStop,
    unreadableRecord,
    canDiscardUnreadableRecord,
    pendingDiscardUnreadable,
    journal,
    switchRecord,
    switchRecordState,
    blockingJournalEntries,
    hasBlockingJournal,
    blockingTargetCount,
    shownJournal,
    shownBlockingEntries,
    journalPaused,
    journalPausedCount,
    timeouts,
    noserialUncheckedShown,
    noserialUncheckedCount,
    noserialUncheckedNotice,
    enableError,
    baselineError,
    backupReplacedNotice,
    backupReading,
    factsReadDone,
    profileFactsReady,
    profileReadFailed,
    factsReadError,
    writeLog,
    lastReplugCheck,
    replugChecking,
    denyEntry,
    globalChecks,
    allGlobalChecksPass,
    firstFailedGlobalCheck,
    featureChecks,
    enabledWriteKinds,
    canRetryAfterUpdate,
    pendingRetryAfterUpdate,
    retryAfterUpdatePrompt,
    retryAfterUpdateReady,
    // Actions
    canWriteKind,
    canWriteLightArea,
    canWriteLedArea,
    canWriteProfileName,
    isAdvancedKeyReadOnly,
    checkJobRow,
    addressFailureText,
    refusalReason,
    recordReadNoEcho,
    rebackupProfile,
    probeFeatures,
    getBaseline,
    hasBaseline,
    enableWrites,
    dismissNoserialNotice,
    requestDiscardUnreadableRecord,
    requestRetryAfterUpdate,
    runReplugCheck,
    keepCurrentValues,
    restoreFromBaseline,
    restoreFromFile,
    restoreJournal,
    saveSwitchFirsts,
    saveSwitchWrote,
    saveSwitchGot,
    recordSwitchSpread,
    beginSwitchOp,
    stopBoardForSpread,
    stopStorageForSwitch,
    buildWriteReport,
    tryAutoResume,
    retryFactsRead,
    waitForFactsRead,
    knownOpenMode,
    readMark,
    restoreStartRefusal,
    restoreFitCount,
    noteOpenMode,
    notePerfRead,
    profilePerfOf,
    refresh: bump,
  };
});
