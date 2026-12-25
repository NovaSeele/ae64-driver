// Write queue: coalesce edits by key, debounce, write → one commit per group → verify by reading back.
//
// Failure handling (each job is isolated, so one bad job never blocks the others):
// - A job that throws, whose commit fails, or whose read-back does not match is a failed attempt. It is
//   retried with the next flush, at most MAX_ATTEMPTS times, unless a newer job with the same key replaced it.
// - Permanent errors are never retried: the transport safety guard (UnsafeCommandError), a read-only board
//   (WriteNotAllowedError) and PermanentSyncError (e.g. an advanced-key conflict found on the device).
// - A job tagged with `profile` is only written while that profile is active (the wire format has no profile
//   byte, so writing it later would land in another profile). Otherwise it is dropped. Before the first such job
//   of a batch the keyboard's own active profile is read: when the keyboard switched by itself (its P1–P4 keys,
//   another app), every profile-tagged job of the batch is dropped unwritten and the device store follows the keyboard.
// - A batch still running when the connection is reset (unplug, another keyboard) settles nothing: its unfinished
//   jobs are dropped silently (the disconnect toast counts them) and never retried on the next connection.
// - Dropped jobs call `onDrop` so their store can put back the value the keyboard really has.
// - flush() rejects unless everything that was pending has been written and verified.
import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';
import { BaseTransport, FAMILY, TransportTimeoutError, UnsafeCommandError, WriteNotAllowedError } from '../protocol';
import type { Ae64Transport, SaveGroup } from '../protocol';
import { GenericIdentityChangedError, GenericWriteOutsideJobError, NoEchoError, WritesDeniedError } from '../protocol/client';
import type { GenericVerifyRead } from '../protocol/client';
import { GamepadUnsupportedError } from '../protocol/gamepad';
import { isAppliedAtOnce, kindOf, readAddressOf, readReplyEchoes, saveGroupOfWrite, writeAddressOf } from '../protocol/genericWrite';
import type { WriteKind } from '../protocol/genericWrite';
import { isWriteCommand } from '../protocol/safety';
import { t as tr } from '../i18n/vi';
import { deniedDesc, deniedText } from '../lib/deniedText';
import { MkbwSentenceError, formatLabel, formatMessage, hasRawMessage, labelDescOf, lostConnectionKey, msg } from '../lib/readErrorText';
import type { StoredMessage } from '../lib/readErrorText';
import { settleVerify } from '../lib/settleVerify';
import { useToast } from '../components/ui/toast';
import { useDeviceStore } from './device';
import { useFlashStore } from './flash';

/** One target record tracked in the generic write journal with its pre-write value (DESIGN §14.11, WR11). */
export interface GenericJobTarget {
  target: string;
  before: unknown;
}

export interface SyncJob {
  /** Jobs with the same key coalesce (last wins), e.g. `perf:<profile>:<keyId>`. */
  key: string;
  /** Commit group written after the batch; omit for commands the firmware applies without a commit (global settings). */
  group?: SaveGroup;
  /** Onboard profile this job belongs to; never written while another profile is active. Omit for global data. */
  profile?: number;
  /** System mode (`02 04 01`) the keymap was read in; never written while the keyboard is in another mode. */
  keymapMode?: number | null;
  /** Resolve `'skip'` when nothing was written: the job is then neither committed nor verified. */
  write: (t: Ae64Transport) => Promise<void | 'skip'>;
  verify?: (t: Ae64Transport) => Promise<boolean>;
  label: string;
  /** Translatable label descriptor; preferred over plain `label` when rendering (DESIGN v6.49b). */
  labelMsg?: StoredMessage;
  /** The job was given up without being saved; restore the state the keyboard really has. */
  onDrop?: (reason: string) => void;
  /** PhysicalKey ids this job writes (per-key data only): flashed on the keyboard view when the job is dropped. */
  keys?: number[];
  /** Generic write kind for MKB-W journal, timeout tracking, and write logs (DESIGN §14.6, §14.11). */
  kind?: WriteKind;
  /** Generic journal targets with pre-write values (DESIGN §14.11, WR11). */
  targets?: readonly GenericJobTarget[] | (() => readonly GenericJobTarget[]);
  /** True for commands applied immediately without a save-group commit: `02 03 02`, `02 03 04`, `02 0D 00` (DESIGN §14.6 WR6). */
  atOnce?: boolean;
  /**
   * When true, a non-matching read-back is re-read after settle waits (20/40/80 ms; DESIGN §14.7 v6.48h S1b).
   * Only a job whose `verify` is a pure read may set this, because re-calling `verify` must send reads only.
   */
  settle?: boolean;
  /**
   * Restore-only read-back verify job (DESIGN v6.48n N1): sends no write frame; re-reads the target(s), compares
   * against the source in `verify`, acknowledges these pre-declared reads via `ackVerifiedRead`, and adds their
   * save group to the batch's commit set on match (or stops with board stop on mismatch).
   */
  verifyReads?: readonly GenericVerifyRead[];
  /**
   * AE64 only: never shares a `runBatch` with other jobs; `flush()` runs all other queued/failed jobs first and runs
   * this job in its own batch only once none of them remain to retry (e.g. system mode switching keymap banks).
   */
  last?: true;
}

/** An error that retrying cannot fix (the job is dropped at once). */
export class PermanentSyncError extends Error {
  readonly descriptor?: StoredMessage;
  constructor(message: string, descriptor?: StoredMessage) {
    super(message);
    this.name = 'PermanentSyncError';
    if (descriptor) this.descriptor = descriptor;
  }
}

/** Internal generic job-contract refusal: carries plain user toast message and technical detail for write log / report only (DESIGN §14.6 S2F-2, S2F-3). */
class ContractRefusalError extends PermanentSyncError {
  constructor(readonly detail: string) {
    super(tr('mkbw.contract.refused'), msg('mkbw.contract.refused'));
    this.name = 'ContractRefusalError';
  }
}

/** Unexpected board side effect on a generic advanced-key write (e.g. calibrate or switch triple changed; DESIGN §14.9 F5). */
export class GenericSideEffectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GenericSideEffectError';
  }
}

/**
 * Thrown by a generic switch job's `write` before any frame of that job leaves when the key no longer holds
 * what was read at the start of the operation (SWL-2 A6 / R2). Ends the batch as a board stop; this job's
 * unwritten journal entry is removed while earlier written jobs stay open as `'stray'`.
 */
export class BoardChangedError extends Error {
  constructor(message = 'Key changed on the keyboard before write') {
    super(message);
    this.name = 'BoardChangedError';
  }
}

/** Thrown by `journalStart` when the journal entry (or `noserialOpen` count) cannot be saved before the job's first frame (DESIGN v6.14 §14.4.3 S2PB-4). */
export class JournalSaveError extends Error {
  constructor(message = 'Journal save failed') {
    super(message);
    this.name = 'JournalSaveError';
  }
}

/** Thrown by `readProfileBackupFromTransport` / `ensureBaseline` when the keyboard changed Windows/macOS mode (DESIGN v6.50 §14.5.1). */
export class BackupModeChangedError extends MkbwSentenceError {
  constructor(readonly newMode: number) {
    const d = msg('mkbw.backup.modeChanged');
    super(formatMessage(d), d);
    this.name = 'BackupModeChangedError';
  }
}

/** Error whose failure has already been reported to the user (stop/drop/disconnect toast or error screen; DESIGN v6.31 §14.6 V30-3). */
export class ReportedError extends Error {
  readonly reported = true;
  readonly descriptor?: StoredMessage;
  constructor(message: string, descriptor?: StoredMessage) {
    super(message);
    this.name = 'ReportedError';
    if (descriptor) this.descriptor = descriptor;
  }
}

/** True when `err` has already been reported to the user, so UI callers skip adding a second toast or alert role. */
export function isReported(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'reported' in err && (err as { reported?: unknown }).reported === true);
}

export interface GenericJournalStart {
  profile: number | null;
  kind: WriteKind;
  applied: 'onCommit' | 'atOnce';
  targets: readonly GenericJobTarget[];
  /** System mode (`02 04 01`, 0–255) for `keymap` entries when the batch's guard read one (DESIGN v6.50 §14.11.1). */
  mode?: number;
}

export interface GenericWriteLogRecord {
  t: number;
  kind: WriteKind | 'unknown';
  target: string;
  written: string[];
  readBack: string[];
  /** DESIGN v6.37 §14.16 (V36-R1): `'unexpected'` is the runner's own error (V34-R2); `'f4'` and `'disconnect'` removed. */
  result: 'ok' | 'mismatch' | 'timeout' | 'noEcho' | 'sideEffect' | 'refused' | 'unexpected';
  /** Technical detail for internal contract refusals — write log & report only, never shown in toasts (DESIGN §14.6 S2F-3). */
  detail?: string;
  /** Count of extra verify calls after a non-matching read-back (0–3; omitted when 0; DESIGN §14.7 v6.48h). */
  settleReads?: number;
}

export interface GenericBatchFailureInfo {
  kind: WriteKind;
  label: string;
  /** Translatable label descriptor for the failing job (DESIGN v6.49b). */
  labelMsg?: StoredMessage;
  targets: readonly GenericJobTarget[];
  reason: string;
  error: unknown;
  log: GenericWriteLogRecord;
  /** v6.35 (V34-R2): the stop's own text instead of the hook's default (an error from the runner's own code). */
  stopText?: string;
  /** v6.49b: translatable descriptor for `stopText`. */
  stopMsg?: StoredMessage;
  /** v6.49b: populated by stop hooks with the stop sentence descriptor so sync's lastError/lastProblem re-translate too. */
  reasonMsg?: StoredMessage;
  /** v6.36 (V36-1): set only by `endOnOwnError` so `onRefusalStop` records sessionStop kind `'unexpected'`. */
  cause?: 'unexpected';
}

/** Store hooks injected by `stores/mkbw.ts` for journal, baseline, stops, timeouts and write-log integration. */
export interface GenericBatchHooks {
  /** Runs before step 2/3 (before any journal entry); never grants (S2PB-1). Throws `WritesDeniedError` / refusal if blocked. */
  beforeBatch?: (t: Ae64Transport, mode: 'edit' | 'restore', jobs: readonly SyncJob[]) => Promise<void> | void;
  /**
   * S2F-R3 (§14.6, edit batches only): runs right before each job's `journalStart`.
   * Checks ONLY the feature row (`featureChecks[kind]`) and per-target row rules (never writes-on or §14.13 list).
   * Returns `null` if the job may run, or the row's/target's own reason string to drop the job unwritten (rule (a)).
   */
  checkJobRow?: (kind: WriteKind, targets: readonly GenericJobTarget[]) => string | null;
  /** S2F-R5 (§14.6): maps a Lock-2-refused write payload to its WR10 address-failure text, or `null` if not an address failure. */
  addressFailureText?: (payload: readonly number[]) => string | null;
  /** S2PB-3 (§14.13): maps a generic refusal to the real reason (1–8), never the AE64 `error.boardNotAllowed` text. */
  refusalReason?: (kind?: WriteKind) => string;
  /** Step 2 (D1, v6.50 §14.5.1): ensure a baseline exists for `profile` before the first profile-tagged write. */
  ensureBaseline?: (t: Ae64Transport, profile: number, guardMode?: number | null) => Promise<{ mode: number | null; changed?: boolean } | number | null | void>;
  /** Step 3: record and persist a `'writing'` journal entry BEFORE the job's write is queued; returns unique `"<conn>:<n>"` id; throws `JournalSaveError` if saving fails (S2PB-4, V14-1). */
  journalStart?: (entry: GenericJournalStart) => string;
  /** Transition a journal entry's state (`'stray'`, `'uncertain'`, `'differs'`). */
  journalUpdate?: (id: string, state: 'stray' | 'uncertain' | 'differs') => void;
  /** Remove a journal entry (never called for `GenericIdentityChangedError`, KS3f b). */
  journalRemove?: (id: string) => void;
  /** Append one sanitized entry to the §14.16 write log. */
  recordWriteLog?: (entry: GenericWriteLogRecord) => void;
  /** Board stop (mismatch, `NoEchoError`, short record, F5 side effect). Returns display reason (v6.44). */
  onBoardStop?: (t: Ae64Transport, info: GenericBatchFailureInfo) => string | void;
  /** Timeout stop (WR7: 1st timeout of kind on build → session stop; 2nd → board stop). Returns display reason. */
  onTimeoutStop?: (t: Ae64Transport, info: GenericBatchFailureInfo) => string;
  /** F4 profile change at step 4 (`beforeCommit`) or step 6 (`afterCommit`): session stop + F4 toast. */
  onF4Stop?: (t: Ae64Transport, newProfile: number, phase: 'beforeCommit' | 'afterCommit') => string;
  /** D50-3 / M3-4 (§14.6.1): keymap read-back mismatch caused by a mode switch → session stop (+ modeToast on edit). */
  onModeStop?: (t: Ae64Transport, newMode: number, batchMode: 'edit' | 'restore') => string;
  /** S2A-1 (b): refusal after part of a job was sent, commit refusal, lock-1 refusal mid-batch, or write error: session stop (no WR7 count). */
  onRefusalStop?: (t: Ae64Transport, info: GenericBatchFailureInfo) => string;
  /** S2PB-4 (§14.4.3): `journalStart` failed to save before job's first frame → session stop + S2PB-4 toast. */
  onStorageStop?: (t: Ae64Transport, info: GenericBatchFailureInfo) => string;
  /** S2A-3: step-1 `02 03 01` answered without echo → turn profile-tagged writes off for this connection (WR10 notice, no stop). */
  onStep1NoEcho?: () => void;
  /** Step 7 (WR15 / C1): reset `timeouts[kind]` to 0 for every kind written in a successful batch. */
  onBatchSuccess?: (kinds: ReadonlySet<WriteKind>) => void;
  /** v6.48f (F1): called once in the `finally` of every `runGenericBatch` run (edit & restore, every outcome) before the next batch can start. */
  onBatchEnd?: () => void;
  /** §14.6 / §14.12 (C4, DESIGN v6.49 P3): returns a refusal reason while a restore or backup read blocks enqueueing, or `null`. */
  enqueueRefusal?: (kind?: WriteKind) => string | null;
}

/** Where a generic drop or batch-end reason came from (§14.12 v6.39, v6.50): only `'own'` is an MKB-W sentence. */
export type DropSource = 'own' | 'lost' | 'otherProfile' | 'otherMode' | 'timeout' | 'other';

export interface GenericBatchOptions {
  /** `'edit'` (default) for normal queued writes; `'restore'` for §14.12 restore phases. */
  mode?: 'edit' | 'restore';
  /** §17 H4b (development only): write and read back, keep the journal entry, send no commit. */
  skipCommit?: boolean;
  /**
   * §14.6 v6.32 (V32-3): the caller's own report, filled on every `false` end before the batch returns. Never shared
   * across calls, so a late batch of an ended session cannot mark another batch's failure.
   */
  outcome?: BatchOutcome;
  /**
   * §14.12 v6.25 / v6.39: called for each of this batch's own jobs settled unwritten, with its label, bare reason and
   * source tag. Never called for F2 queued/failed drops, `reset()` or `runBatch`.
   */
  onJobDrop?: (label: string, reason: string, source: DropSource) => void;
  /** DESIGN v6.49b F-V649b-2: descriptor counterpart of `onJobDrop` for locale-reactive restore stop sentences. */
  onJobDropDesc?: (labelMsg: StoredMessage, reasonMsg: StoredMessage, source: DropSource) => void;
  /**
   * SWL-2 R3: after step 5 commit and before step 6/7, call each written on-commit job's `verify` once more.
   * A false answer or error ends like a step-3 mismatch (board stop, or WR7 on timeout) with every journal entry kept open.
   */
  recheckAfterCommit?: boolean;
  /**
   * SWL-2: on a 0-frame permanent refusal of a job before its first write leaves (e.g. Lock 2 arm refusal),
   * drop that job and stop starting later jobs in this batch without stopping the board, while still committing
   * and settling any earlier jobs of the same batch that were already written and verified.
   */
  stopOnRefusal?: boolean;
}

/**
 * How a failed batch ended (§14.6 v6.31–v6.32, §14.12 v6.39). `reported`: the batch told the user itself (a stop toast,
 * the F4 toast, the drop toast) or ended because the connection went (disconnect toast) or the identity changed (error
 * screen). `text`: that end's own text (stop reason, drop summary, lock 1's reason, or `sync.lost`). `source`: where
 * `text` came from, filled by `runGenericBatch` on every `false` end.
 */
export interface BatchOutcome {
  reported: boolean;
  text: string;
  source: DropSource;
  /** DESIGN v6.49b F-V649b-2: translatable descriptor corresponding to `text` when available. */
  textMsg?: StoredMessage;
  /** DESIGN v6.50 §14.6.1 / §14.12.1: new system mode observed when the keyboard switched mode during the batch. */
  modeMoved?: number;
}

/** What a batch started by `flush()` ended with (§14.6 v6.32–v6.33, V32-2): read by every `flush()` that waited for it. */
interface FlushRecord {
  ok: boolean;
  reported: boolean;
  text: string;
}

export type SyncState = 'saved' | 'pending' | 'writing' | 'error';

export const SYNC_DEBOUNCE_MS = 350;
/** Attempts per job before it is dropped (transient USB errors, read-back mismatches). */
export const MAX_ATTEMPTS = 3;

let devVerifyFailConn: number | null = null;

/** §17 H4f (development only): arm a one-shot read-back failure for edit batches on `conn`. */
export function armDevVerifyFail(conn: number): void {
  if (import.meta.env.MODE !== 'development') return;
  if (devVerifyFailConn !== null) return;
  devVerifyFailConn = conn;
}

/** §17 H4f (development only): clear any armed verify failure on disconnect or connection change. */
export function disarmDevVerifyFail(): void {
  if (import.meta.env.MODE === 'development') {
    devVerifyFailConn = null;
  }
}

function consumeDevVerifyFail(mode: 'edit' | 'restore', conn: number): boolean {
  if (mode !== 'edit' || devVerifyFailConn === null || devVerifyFailConn !== conn) return false;
  devVerifyFailConn = null;
  return true;
}

interface Entry { job: SyncJob; attempts: number }
/** A job given up on, with the bare reason (no label) the drop toast summarizes. */
interface Dropped { entry: Entry; reason: StoredMessage }

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorReasonDesc(err: unknown): StoredMessage {
  if (err instanceof MkbwSentenceError && err.descriptor) return err.descriptor;
  if (err instanceof PermanentSyncError && err.descriptor) return err.descriptor;
  if (err instanceof TransportTimeoutError) return msg('error.transportTimeout', { cmd: err.cmd });
  if (err instanceof WriteNotAllowedError) return msg('error.boardNotAllowed');
  if (err instanceof GenericWriteOutsideJobError) return msg('mkbw.contract.refused');
  if (err instanceof GamepadUnsupportedError) return msg('gp.noFirmware');
  if (err instanceof Error && 'descriptor' in err) {
    const d = (err as { descriptor?: unknown }).descriptor;
    if (d && typeof d === 'object' && ('key' in d || 'raw' in d)) return d as StoredMessage;
  }
  const lost = lostConnectionKey(err);
  if (lost) return msg(lost);
  return { raw: messageOf(err) };
}

function isPermanent(err: unknown): boolean {
  return err instanceof UnsafeCommandError || err instanceof WriteNotAllowedError || err instanceof PermanentSyncError;
}

interface Problem { label: StoredMessage; reason: StoredMessage }
interface FormattedProblem { label: string; reason: string }

/** Problems shown in full up to this many; beyond it the message shows a group or the first few and a count. */
const MAX_LISTED = 3;

/** The leading words every label shares (e.g. "Hành trình"), or '' when there is none. */
function commonPrefix(labels: string[]): string {
  const words = labels.map((l) => l.split(' '));
  const n = Math.min(...words.map((w) => w.length - 1));
  let i = 0;
  while (i < n && words.every((w) => w[i] === words[0][i])) i++;
  return words[0].slice(0, i).join(' ');
}

/** Reason as shown after a colon: no trailing ".", first letter lowercase unless it starts an acronym (HID, USB). */
function inlineReason(reason: string): string {
  const r = reason.replace(/\.+$/, '');
  const second = r.charAt(1);
  if (second && second !== second.toLocaleLowerCase()) return r;
  return r.charAt(0).toLocaleLowerCase() + r.slice(1);
}

/** Distinct reasons with counts (most frequent first, ties in first-seen order), at most MAX_LISTED, then "+k other errors". */
function reasonList(problems: FormattedProblem[]): string {
  const counts = new Map<string, number>();
  for (const p of problems) {
    const r = inlineReason(p.reason);
    counts.set(r, (counts.get(r) ?? 0) + 1);
  }
  if (counts.size === 1) return [...counts.keys()][0];
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  const parts = sorted.slice(0, MAX_LISTED).map(([r, n]) => `${r} (${n})`);
  if (sorted.length > MAX_LISTED) parts.push(tr('sync.reasonsMore', { k: sorted.length - MAX_LISTED }));
  return parts.join(', ');
}

/** A short "Not saved" message: all of them when few, else "N items (group): reasons" or the first few + a count. */
function summarize(problems: readonly Problem[]): string {
  const formatted = problems.map((p) => ({ label: formatMessage(p.label), reason: formatMessage(p.reason) }));
  if (formatted.length <= MAX_LISTED) return tr('sync.failed', { labels: formatted.map((p) => `${p.label}: ${p.reason}`).join('; ') });
  const group = commonPrefix(formatted.map((p) => p.label));
  if (group) return tr('sync.failedSame', { n: formatted.length, group, reasons: reasonList(formatted) });
  const first = formatted.slice(0, MAX_LISTED).map((p) => `${p.label}: ${p.reason}`).join('; ');
  return tr('sync.failedMore', { labels: first, n: formatted.length - MAX_LISTED });
}

function formatDetail(problems: readonly Problem[]): string {
  return problems.map((p) => `${formatMessage(p.label)}: ${formatMessage(p.reason)}`).join('; ');
}

type SyncTextSource =
  | { kind: 'msg'; msg: StoredMessage }
  | { kind: 'summary'; problems: readonly Problem[] }
  | { kind: 'detail'; problems: readonly Problem[] };

function formatSyncText(src: SyncTextSource | null): string | null {
  if (src === null) return null;
  if (src.kind === 'msg') return formatMessage(src.msg);
  if (src.kind === 'summary') return summarize(src.problems);
  return formatDetail(src.problems);
}

/**
 * Safety net (DESIGN v6.49b F-V649b-1): if any problem's label or reason contains a frozen `{ raw }` part anywhere
 * (recursively through params), freeze the whole formatted sentence now so a language switch can never produce a
 * mixed-language summary or detail. Summary and detail use the exact same check so they freeze together.
 */
function problemsSource(kind: 'summary' | 'detail', problems: readonly Problem[]): SyncTextSource {
  if (problems.some((p) => hasRawMessage(p.label) || hasRawMessage(p.reason))) {
    return { kind: 'msg', msg: { raw: kind === 'summary' ? summarize(problems) : formatDetail(problems) } };
  }
  return { kind, problems };
}

/** Sanitizes a frame for the §14.16 write log: excludes `01 02` and `07 xx`; strips profile-name bytes of `02 03 03/04` (MW12-1). */
function formatLogFrame(bytes: ArrayLike<number>): string | null {
  const f = bytes[0];
  const op = bytes[1];
  if ((f === 0x01 && op === 0x02) || f === 0x07) return null;
  if (f === 0x02 && op === 0x03 && (bytes[2] === 0x04 || bytes[2] === 0x03)) {
    let end = Math.min(bytes.length, 36);
    while (end > 4 && bytes[end - 1] === 0) end--;
    const len = Math.max(0, end - 4);
    const hdr = Array.from({ length: Math.min(4, bytes.length) }, (_, i) => bytes[i].toString(16).padStart(2, '0')).join(' ');
    return `${hdr} <name:${len}B>`;
  }
  let end = bytes.length;
  while (end > 4 && bytes[end - 1] === 0) end--;
  return Array.from({ length: end }, (_, i) => bytes[i].toString(16).padStart(2, '0')).join(' ');
}

/** Sanitizes a Lock-2 `UnsafeCommandError` into write-log/report `detail` (frame hex + Lock 2 reason, never leaked to toasts; §14.6 S2F-R5). */
function unsafeDetail(err: UnsafeCommandError): string {
  const frameHex = formatLogFrame(err.payload);
  return frameHex ? `${frameHex}: ${err.reason}` : err.reason;
}

const VALID_WRITE_KINDS: ReadonlySet<WriteKind> = new Set([
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
]);

function isAtOnceKind(kind: WriteKind): boolean {
  return kind === 'profileSelect' || kind === 'profileName' || kind === 'rgbSleep';
}

/**
 * Maps a generic write payload to its §14.11 target string, or `null` for commits/reads/unknown frames (DESIGN v6.17 §14.6 S2F-4).
 */
export function writeTargetOf(payload: readonly number[]): string | null {
  const [f, op, a, b, c] = payload;
  if (f === FAMILY.GLOBAL) {
    if (op === 0x03 && a === 0x02) return 'profileSelect';
    if (op === 0x03 && a === 0x04 && b !== undefined) return `profileName:${b}`;
    if (op === 0x0d && a === 0x00) return 'rgbSleep';
    return null;
  }
  if (f === FAMILY.LAYOUT && op === 0x04 && a !== undefined && b !== undefined && c !== undefined) {
    return `keymap:${a}:${b},${c}`;
  }
  if (f === FAMILY.PERFORMANCE && op === 0x02 && a !== undefined && b !== undefined) {
    return `perf:${a},${b}`;
  }
  if (f === FAMILY.LIGHTING) {
    if (op === 0x02 && a !== undefined && b === 0x00) return `lightBase:${a}`;
    if (op === 0x02 && a !== undefined && b === 0x01) return `palette:${a}`;
    if (op === 0x04 && a !== undefined && b !== undefined) return `ledPage:${a},${b}`;
    return null;
  }
  if (f === FAMILY.ADVANCED && op === 0x02 && a !== undefined && b !== undefined) {
    return `adv:${a},${b}`;
  }
  return null;
}

export const useSyncStore = defineStore('sync', () => {
  const state = ref<SyncState>('saved');
  const lastErrorRaw = shallowRef<SyncTextSource | null>(null);
  /** Every problem of the last failed batch, in full (lastError is the short form shown to the user). */
  const lastErrorDetailRaw = shallowRef<SyncTextSource | null>(null);
  /** Problem of the last batch whose failed jobs were all dropped (nothing to retry); cleared by a successful batch. */
  const lastProblemRaw = shallowRef<SyncTextSource | null>(null);
  const syncTextComputed = (src: typeof lastErrorRaw) => computed<string | null>({
    get: () => formatSyncText(src.value),
    set: (v) => { src.value = v === null ? null : { kind: 'msg', msg: { raw: v } }; },
  });
  const lastError = syncTextComputed(lastErrorRaw);
  const lastErrorDetail = syncTextComputed(lastErrorDetailRaw);
  const lastProblem = syncTextComputed(lastProblemRaw);

  let queued = new Map<string, Entry>();
  /** Jobs from a failed batch; retried with the next flush unless a newer job with the same key replaced them. */
  let failed = new Map<string, Entry>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<boolean> | null = null;
  /** True only while `running` is held by a generic writer (`runGenericExclusive` or generic `flush()`); AE64 `reset()` leaves `running` intact. */
  let runningGeneric = false;
  /** Depth counter for nested/concurrent `runGenericBatch` calls (§14.6 v6.28–v6.29; NOT `inFlight`, which `reset()` clears). */
  let genericBatchDepth = 0;
  /** > 0 while something else writes the keyboard directly (backup restore): nothing is written meanwhile. */
  const holds = ref(0);
  const held = computed(() => holds.value > 0);
  /** Bumped by reset(): a batch that started before it belongs to a lost connection and settles nothing. */
  let gen = 0;
  /** Entries of the running batch, and those of them already settled (saved, or dropped): reset() counts the rest as lost. */
  let inFlight: Entry[] = [];
  let inFlightSettled = new Set<Entry>();
  /** Rejection message for silent/unreported failures (e.g. `WritesDeniedError`, which leaves no trace in `lastError`; KS1 rule 5, V30-3). */
  const lastRejectReason = ref<string | null>(null);
  /** §14.6 v6.32–v6.33 (V32-2): each batch started by flush() maps to its record, filled before the batch's promise settles. */
  const flushRecords = new WeakMap<Promise<boolean>, FlushRecord>();
  /** MKB-W store hooks registered for journal, baselines, stops, timeouts and write logs. */
  let genericHooks: GenericBatchHooks = {};

  function setGenericHooks(hooks: GenericBatchHooks): void {
    genericHooks = hooks;
  }

  /** Ask the generic store whether new writes, profile switches or renames are currently refused (§14.6, §14.12, DESIGN v6.49 P3). */
  function enqueueRefusal(kind?: WriteKind): string | null {
    return genericHooks.enqueueRefusal?.(kind) ?? null;
  }

  /**
   * Read-only test inspection helper (copies only, never written through) exposing the active batch's `inFlight` and
   * `inFlightSettled` keys for RG6 v6.28/v6.29 (`MW6-53`) assertions.
   */
  function inFlightSnapshot(): { inFlight: readonly string[]; settled: readonly string[] } {
    return {
      inFlight: inFlight.map((e) => e.job.key),
      settled: [...inFlightSettled].map((e) => e.job.key),
    };
  }

  function schedule(delay = SYNC_DEBOUNCE_MS): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void flush().catch(() => undefined); }, delay);
    if (state.value !== 'writing') state.value = 'pending';
  }

  function enqueue(job: SyncJob): void {
    // v6.27 (V26-1): queue gate on generic — refuse edits while a restore owns the keyboard.
    if (useDeviceStore().support === 'generic') {
      const refusal = enqueueRefusal(job.kind);
      if (refusal !== null) {
        try {
          job.onDrop?.(`${formatLabel(job)}: ${refusal}`);
        } catch {
          // a store callback must never break the queue
        }
        useToast().show(refusal, 'error');
        return;
      }
    }
    queued.delete(job.key);
    failed.delete(job.key);
    queued.set(job.key, { job, attempts: 0 });
    schedule();
  }

  /** Dropped jobs are collected per batch and reported once (toast + flashing keys) by reportDropped. */
  function drop(e: Entry, reason: string, dropped: Dropped[], bareReason: StoredMessage = { raw: reason }): void {
    dropped.push({ entry: e, reason: bareReason });
    inFlightSettled.add(e);
    try {
      e.job.onDrop?.(reason);
    } catch {
      // a store callback must never break the queue
    }
  }

  /** One error toast per batch that gave up on jobs, and the keys they write flash on the keyboard view. */
  function reportDropped(dropped: Dropped[]): void {
    if (!dropped.length) return;
    const summary = summarize(dropped.map((d) => ({ label: labelDescOf(d.entry.job), reason: d.reason })));
    const restored = dropped.every((d) => d.entry.job.onDrop);
    useToast().show(tr('sync.dropped', { summary: summary.replace(/\.+$/, '') }) + (restored ? ` ${tr('sync.restored')}` : ''), 'error');
    useFlashStore().flash([...new Set(dropped.flatMap((d) => d.entry.job.keys ?? []))]);
  }

  /** Runs one batch; returns true when every job was written and verified. */
  async function runBatch(entries: Entry[], outcome?: BatchOutcome, hasMore?: () => boolean): Promise<boolean> {
    const device = useDeviceStore();
    const problems: Problem[] = [];
    const retry: Entry[] = [];
    const dropped: Dropped[] = [];
    const writtenSet = new Set<Entry>();
    /** §14.6 v6.32–v6.33 (V32-4, V32-R1): fill the caller's own outcome on a `false` end, then return false. */
    const end = (wasReported: boolean, text: string): false => {
      if (outcome) {
        outcome.reported = wasReported;
        outcome.text = text;
      }
      return false;
    };
    const fail = (e: Entry, err: unknown, reasonMsg: StoredMessage = errorReasonDesc(err)) => {
      const labelMsg = labelDescOf(e.job);
      const text = `${formatMessage(labelMsg)}: ${formatMessage(reasonMsg)}`;
      problems.push({ label: labelMsg, reason: reasonMsg });
      e.attempts++;
      if (isPermanent(err) || e.attempts >= MAX_ATTEMPTS) drop(e, text, dropped, reasonMsg);
      else retry.push(e);
    };
    const mine = gen;
    inFlight = entries;
    inFlightSettled = new Set();
    const settled = inFlightSettled;
    /**
     * The keyboard's own active profile, read once before the first profile-tagged job (`moved`: it differs from the app's),
     * and once more after the batch wrote profile-tagged jobs (`after`: it switched while they were written; `wrote`: how many).
     */
    const guard: {
      read: boolean; error: unknown; errorMsg: StoredMessage | null;
      moved: number | null; from: number; count: number; after: number | null; wrote: number;
    } = {
      read: false, error: null, errorMsg: null, moved: null, from: device.activeProfile, count: 0, after: null, wrote: 0,
    };
    const modeGuard: {
      read: boolean; error: unknown; errorMsg: StoredMessage | null;
      real: number | null; moved: number | null; count: number; after: number | null; wrote: number;
    } = {
      read: false, error: null, errorMsg: null, real: null, moved: null, count: 0, after: null, wrote: 0,
    };
    try {
      await device.withTransport(async (t) => {
        const written: Entry[] = [];
        for (const e of entries) {
          if (e.job.profile !== undefined && !guard.read) {
            guard.read = true;
            guard.from = device.activeProfile;
            try {
              const real = await t.getActiveProfile();
              if (real !== device.activeProfile) guard.moved = real;
            } catch (err) {
              guard.error = err ?? new Error(tr('sync.error'));
              guard.errorMsg = err != null ? errorReasonDesc(err) : msg('sync.error');
            }
          }
          if (e.job.profile !== undefined && guard.error !== null) {
            // Unknown which profile the keyboard is on: write none of them (a failed attempt, retried like any other).
            fail(e, guard.error, guard.errorMsg ?? errorReasonDesc(guard.error));
            continue;
          }
          if (e.job.profile !== undefined && guard.moved !== null) {
            // The keyboard switched by itself: this edit belongs to the profile it left. Dropped unwritten, no drop toast
            // (the device store shows one toast for the whole switch).
            const reasonMsg = msg('sync.keyboardChangedProfile');
            const reason = formatMessage(reasonMsg);
            const labelMsg = labelDescOf(e.job);
            problems.push({ label: labelMsg, reason: reasonMsg });
            drop(e, `${formatMessage(labelMsg)}: ${reason}`, [], reasonMsg);
            guard.count++;
            continue;
          }
          if (e.job.profile !== undefined && e.job.profile !== device.activeProfile) {
            const reasonMsg = msg('sync.otherProfile');
            const reason = formatMessage(reasonMsg);
            const labelMsg = labelDescOf(e.job);
            problems.push({ label: labelMsg, reason: reasonMsg });
            drop(e, `${formatMessage(labelMsg)}: ${reason}`, dropped, reasonMsg);
            continue;
          }
          if (e.job.keymapMode !== undefined && device.modeReads !== 'no') {
            if (!modeGuard.read) {
              modeGuard.read = true;
              try {
                modeGuard.real = await t.getSystemMode();
              } catch (err) {
                modeGuard.error = err ?? new Error(tr('sync.error'));
                modeGuard.errorMsg = err != null ? errorReasonDesc(err) : msg('sync.error');
              }
            }
            if (modeGuard.error !== null) {
              fail(e, modeGuard.error, modeGuard.errorMsg ?? errorReasonDesc(modeGuard.error));
              continue;
            }
            if (modeGuard.real !== null && e.job.keymapMode !== modeGuard.real) {
              modeGuard.moved = modeGuard.real;
              const modeName = msg(modeGuard.real === 1 ? 'settings.systemModeMac' : 'settings.systemModeWin');
              const reasonMsg = msg('device.keyboardMode', { mode: modeName });
              const reason = formatMessage(reasonMsg);
              const labelMsg = labelDescOf(e.job);
              problems.push({ label: labelMsg, reason: reasonMsg });
              drop(e, `${formatMessage(labelMsg)}: ${reason}`, [], reasonMsg);
              modeGuard.count++;
              continue;
            }
          }
          try {
            if ((await e.job.write(t)) !== 'skip') {
              written.push(e);
              writtenSet.add(e);
            }
          } catch (err) {
            fail(e, err);
          }
        }
        const committed: Entry[] = [];
        for (const group of new Set(written.map((e) => e.job.group))) {
          const members = written.filter((e) => e.job.group === group);
          if (group === undefined) { committed.push(...members); continue; }
          try {
            await t.commit(group);
            committed.push(...members);
          } catch (err) {
            for (const e of members) fail(e, err);
          }
        }
        for (const e of committed) {
          if (!e.job.verify) { settled.add(e); continue; }
          try {
            const ok = e.job.settle === true
              ? (await settleVerify(() => e.job.verify!(t), {
                stillCurrent: () => gen === mine && t.connected,
              })).ok
              : await e.job.verify(t);
            if (ok) settled.add(e);
            else fail(e, new Error(tr('sync.verifyMismatch')), msg('sync.verifyMismatch'));
          } catch (err) {
            fail(e, err);
          }
        }
        // A switch on the keyboard during the writes (its P1–P4 keys) puts the rest of them into the new profile, and the
        // read-back there agrees. One more read turns that silent case into a warning; nothing is written back.
        guard.wrote = written.filter((e) => e.job.profile !== undefined).length;
        if (guard.wrote > 0 && guard.moved === null && guard.error === null) {
          try {
            const real = await t.getActiveProfile();
            if (real !== guard.from) guard.after = real;
          } catch {
            // unknown: the idle poll reads it again
          }
        }
        // M4: the same post-verify check for a system-mode switch during keymap writes (skipped on a profile move; a mode change picked in the app runs in a batch of its own).
        modeGuard.wrote = written.filter((e) => e.job.keymapMode !== undefined).length;
        if (
          modeGuard.wrote > 0
          && modeGuard.real !== null
          && modeGuard.moved === null
          && guard.moved === null
          && guard.after === null
          && guard.error === null
        ) {
          try {
            const real = await t.getSystemMode();
            if (real !== modeGuard.real) modeGuard.after = real;
          } catch {
            // unknown: the idle check reads it again
          }
        }
      }, { exclusive: true });
    } catch (err) {
      // Not connected / transport gone before anything ran: every job is a failed attempt.
      // (Every step inside is caught per job, so this only happens when withTransport itself refused.)
      if (gen === mine) for (const e of entries) fail(e, err);
    }
    if (inFlight === entries) inFlight = [];
    if (gen !== mine) {
      // The connection was reset while this batch ran: the disconnect toast already counted what was not saved.
      // Nothing is retried (a retry would write it to the next keyboard) and the new connection's state is left alone.
      for (const e of entries) {
        if (settled.has(e)) continue;
        settled.add(e);
        try {
          e.job.onDrop?.(tr('sync.lost'));
        } catch {
          // a store callback must never break the queue
        }
      }
      return end(true, tr('sync.lost'));
    }
    // Follow the keyboard (sets the profile, drops the queued edits of the old one, one toast) before the state below counts the queue.
    if (guard.moved !== null) {
      await device.profileChangedOnKeyboard(guard.moved, guard.count, guard.from);
      if (gen !== mine) return end(true, tr('sync.lost'));
    } else if (guard.after !== null) {
      const n = guard.after + 1;
      let profileDropped = 0;
      // Jobs of the profile left are never retried or toasted separately; unwritten ones count toward the toast (once if also queued).
      const reasonMsg = msg('sync.keyboardChangedProfile');
      const reason = formatMessage(reasonMsg);
      const queuedOld = (key: string) =>
        queued.get(key)?.job.profile === guard.from || failed.get(key)?.job.profile === guard.from;
      for (const e of retry.filter((r) => r.job.profile === guard.from)) {
        retry.splice(retry.indexOf(e), 1);
        drop(e, `${formatLabel(e.job)}: ${reason}`, [], reasonMsg);
        if (!writtenSet.has(e) && !queuedOld(e.job.key)) profileDropped++;
      }
      for (let i = dropped.length - 1; i >= 0; i--) {
        const e = dropped[i].entry;
        if (e.job.profile !== guard.from) continue;
        dropped.splice(i, 1);
        if (!writtenSet.has(e) && !queuedOld(e.job.key)) profileDropped++;
      }
      await device.profileChangedOnKeyboard(guard.after, profileDropped, guard.from, tr('sync.switchedWhileSaving', { n, k: guard.wrote }));
      if (gen !== mine) return end(true, tr('sync.lost'));
    }
    if (modeGuard.moved !== null && guard.moved === null) {
      await device.followKeyboardMode(modeGuard.moved, modeGuard.count);
      if (gen !== mine) return end(true, tr('sync.lost'));
    } else if (modeGuard.after !== null && guard.moved === null && guard.after === null) {
      const modeName = msg(modeGuard.after === 1 ? 'settings.systemModeMac' : 'settings.systemModeWin');
      const warnText = formatMessage(msg('sync.modeSwitchedWhileSaving', { mode: modeName, k: modeGuard.wrote }));
      // Keymap jobs of this batch waiting for a retry or dropped on the last attempt are never retried or toasted
      // separately; unwritten ones of the mode left count toward the toast (once if also queued).
      const reasonMsg = msg('device.keyboardMode', { mode: modeName });
      const reason = formatMessage(reasonMsg);
      const queuedKeymap = (key: string) => {
        const q = queued.get(key) ?? failed.get(key);
        return q !== undefined && (q.job.keymapMode !== undefined || key.startsWith('keymap:'));
      };
      let modeDropped = 0;
      for (const e of retry.filter((r) => r.job.keymapMode !== undefined)) {
        retry.splice(retry.indexOf(e), 1);
        drop(e, `${formatLabel(e.job)}: ${reason}`, [], reasonMsg);
        if (!writtenSet.has(e) && !queuedKeymap(e.job.key)) modeDropped++;
      }
      for (let i = dropped.length - 1; i >= 0; i--) {
        const e = dropped[i].entry;
        if (e.job.keymapMode !== modeGuard.real || (e.job.profile !== undefined && e.job.profile !== guard.from)) continue;
        dropped.splice(i, 1);
        if (!writtenSet.has(e) && !queuedKeymap(e.job.key)) modeDropped++;
      }
      await device.followKeyboardMode(modeGuard.after, modeDropped, { message: warnText });
      if (gen !== mine) return end(true, tr('sync.lost'));
    } else if (modeGuard.real !== null && modeGuard.moved === null && device.keyboardMode === null) {
      device.noteKeyboardMode(modeGuard.real);
    }
    reportDropped(dropped);
    for (const e of retry) if (!queued.has(e.job.key)) failed.set(e.job.key, e);
    if (problems.length) {
      const snapshot = [...problems];
      const summary = summarize(snapshot);
      const summarySrc = problemsSource('summary', snapshot);
      lastErrorDetailRaw.value = problemsSource('detail', snapshot);
      lastErrorRaw.value = summarySrc;
      if (failed.size) {
        state.value = 'error';
      } else {
        // Everything that failed was dropped and restored (the drop toast said so): nothing to retry.
        lastProblemRaw.value = summarySrc;
        if (!hasMore?.()) state.value = queued.size ? 'pending' : 'saved';
      }
      // v6.32–v6.33 (V32-4, V32-R1): reported iff this batch kept nothing to retry (never from failed.size: a retry
      // superseded by a newer queued edit of the same key is omitted from `failed`, yet its failure was never told).
      return end(retry.length === 0, summary);
    }
    lastErrorRaw.value = null;
    lastErrorDetailRaw.value = null;
    lastProblemRaw.value = null;
    if (!hasMore?.()) state.value = queued.size ? 'pending' : 'saved';
    return true;
  }

  /**
   * Runs one batch on a generic connection (DESIGN §14.6 steps 1–7, D1–D9, §14.10, §14.11, §14.13, §14.15).
   * One attempt per job (no MAX_ATTEMPTS); each job is read back and acknowledged in Lock 2's commit gate immediately
   * after its write; commits run once per group after every read-back matched; first failure ends the batch with no commit.
   */
  async function runGenericBatch(jobs: readonly SyncJob[], opts: GenericBatchOptions = {}): Promise<boolean> {
    if (genericBatchDepth > 0) {
      // §14.6 v6.28–v6.29 (kills MW6-51, MW6-53): reject at once with S2F-3 text; never call drop();
      // leave inFlight, inFlightSettled, lastError, lastErrorDetail, lastProblem, lastRejectReason and state alone; 0 frames.
      const reason = tr('mkbw.contract.refused');
      for (const job of jobs) {
        try {
          job.onDrop?.(`${formatLabel(job)}: ${reason}`);
        } catch {
          // a store callback must never break the queue
        }
      }
      throw new Error(reason);
    }
    genericBatchDepth++;
    try {
    const mode = opts.mode ?? 'edit';
    // S2A-4 (§14.6): H4b skipCommit exists only under development.
    const skipCommit = import.meta.env.MODE === 'development' && Boolean(opts.skipCommit);
    const device = useDeviceStore();
    const entries: Entry[] = jobs.map((job) => ({ job, attempts: 0 }));
    interface GenericProblem extends Problem { source: DropSource }
    const problems: GenericProblem[] = [];
    const dropped: Dropped[] = [];
    const mine = gen;
    inFlight = entries;
    inFlightSettled = new Set();
    const settled = inFlightSettled;
    lastRejectReason.value = null;
    const modeNameDesc = (m: number): StoredMessage => (
      m === 1 ? msg('settings.systemModeMac') : m === 0 ? msg('settings.systemModeWin') : { raw: String(m) }
    );
    /** §14.6 v6.32 (V32-3) / §14.12 v6.39 / v6.50: fill the caller's own outcome on a `false` end, then return false. */
    const fail = (wasReported: boolean, text: string, source: DropSource = 'other', textMsg?: StoredMessage): false => {
      if (opts.outcome) {
        opts.outcome.reported = wasReported;
        opts.outcome.text = text;
        opts.outcome.source = text ? source : 'other';
        if (textMsg !== undefined) opts.outcome.textMsg = textMsg;
        const movedMode = modeGuard.stopMode ?? modeGuard.after ?? modeGuard.moved ?? modeGuard.baselineMoved;
        if (movedMode !== null) opts.outcome.modeMoved = movedMode;
      }
      return false;
    };
    /** §14.12 v6.25 / v6.26 (V25-2) / v6.39: notify per-batch `onJobDrop` for this batch's own jobs only (never in `drop()`). */
    const notifyJobDrop = (labelMsg: StoredMessage, reasonMsg: StoredMessage, source: DropSource = 'other'): void => {
      const label = formatMessage(labelMsg);
      const reason = formatMessage(reasonMsg);
      const tagged: DropSource = reason ? source : 'other';
      try {
        opts.onJobDrop?.(label, reason, tagged);
      } catch {
        // a callback must never break the batch
      }
      try {
        opts.onJobDropDesc?.(labelMsg, reasonMsg, tagged);
      } catch {
        // a callback must never break the batch
      }
    };
    const dropOwn = (
      e: Entry,
      reason: string,
      list: Dropped[],
      bareReason: StoredMessage = { raw: reason },
      source: DropSource = 'other',
    ): void => {
      drop(e, reason, list, bareReason);
      notifyJobDrop(labelDescOf(e.job), bareReason, source);
    };

    let silentFailure = false;
    let lock1Reason: string | null = null;
    let lock1ReasonMsg: StoredMessage | null = null;
    let boardOrSessionStop = false;
    let stopReason: string | null = null;
    let stopReasonMsg: StoredMessage | null = null;
    let stopSource: DropSource = 'other';
    let identityDrifted = false;
    let transportClosed = false;
    let reported = false;
    let batchEnded = false;
    let batchWroteAny = false;
    // v6.35 (V34-R2): the transport function started (a throw before it is withTransport's own refusal), a commit was
    // sent (on-commit entries become 'uncertain' instead of 'stray'), and the raw text of an error from our own code.
    let runStarted = false;
    let commitSent = false;
    let unexpectedDetail: string | null = null;

    /** v6.35 (V34-R2): a store hook on the stop path never stops the stop; a hook that throws is skipped. */
    const guarded = <T>(fn: () => T, onThrow?: () => void): T | undefined => {
      try {
        return fn();
      } catch {
        onThrow?.();
        return undefined;
      }
    };
    /**
     * v6.35 (V35-2) / v6.44 / v6.49b: a stop hook (onRefusalStop, onTimeoutStop, onBoardStop) that throws still ends in a stop:
     * its default text, and the stop toast the hook would have shown. Returns `{ text, msg, source }`: `'own'` only when the
     * hook returns a non-empty string or `fallbackSource` is `'own'`, otherwise `'other'`.
     */
    const stopHook = (
      fn: () => string | void | undefined,
      fallbackMsg: StoredMessage,
      fallbackSource: DropSource = 'other',
      info?: GenericBatchFailureInfo,
    ): { text: string; msg: StoredMessage; source: DropSource } => {
      let threw = false;
      const r = guarded(fn, () => { threw = true; });
      if (threw) {
        const fb = formatMessage(fallbackMsg);
        useToast().show(fb, 'error', 10000);
        return { text: fb, msg: fallbackMsg, source: fallbackSource };
      }
      if (typeof r === 'string' && r.length > 0) {
        const desc = info?.reasonMsg && formatMessage(info.reasonMsg) === r ? info.reasonMsg : { raw: r };
        return { text: r, msg: desc, source: 'own' };
      }
      return { text: formatMessage(fallbackMsg), msg: fallbackMsg, source: fallbackSource };
    };

    const guard = {
      moved: null as number | null,
      from: device.activeProfile,
      count: 0,
      f4Profile: null as number | null,
    };
    const modeGuard = {
      real: null as number | null,
      moved: null as number | null,
      after: null as number | null,
      stopMode: null as number | null,
      baselineMoved: null as number | null,
      baselineMode: null as number | null,
      baselineChanged: false,
      count: 0,
      wrote: 0,
      errMsg: null as StoredMessage | null,
      errSource: 'other' as DropSource,
    };

    interface ValidatedEntry {
      entry: Entry;
      kind: WriteKind;
      targets: readonly GenericJobTarget[];
      isAtOnce: boolean;
    }

    interface WrittenEntry {
      entry: Entry;
      journalId: string | null;
      kind: WriteKind;
      groups: SaveGroup[];
      targets: readonly GenericJobTarget[];
      writtenHex: string[];
      verifyAddrs: Set<string>;
    }
    const writtenOnCommit: WrittenEntry[] = [];
    const commitGroups: SaveGroup[] = [];
    const commitGroupSet = new Set<SaveGroup>();
    const succeededKinds = new Set<WriteKind>();
    let wroteProfileCount = 0;
    let wroteKeymapCount = 0;
    let lastProfileKind: WriteKind = 'perf';

    const markAllOnCommit = (st: 'stray' | 'uncertain'): void => {
      for (const w of writtenOnCommit) {
        if (w.journalId !== null) guarded(() => genericHooks.journalUpdate?.(w.journalId!, st));
      }
    };

    const ensureTransportStopped = (t: Ae64Transport, reason: string): void => {
      if (t instanceof BaseTransport && t.support === 'generic') {
        if (mode === 'edit' && t.genericStopped === null) t.stopGenericWrites(reason);
        else if (mode === 'restore' && t.hasGenericGrant) t.endGenericWrites();
      }
    };

    const stopBatchOnRefusal = (
      t: Ae64Transport,
      kind: WriteKind,
      labelMsg: StoredMessage,
      targets: readonly GenericJobTarget[],
      targetLabel: string,
      err: unknown,
      writtenHex: string[],
      readBackHex: string[],
    ): { text: string; msg: StoredMessage; source: DropSource } => {
      markAllOnCommit('stray');
      const reason = messageOf(err);
      const detail = err instanceof ContractRefusalError
        ? err.detail
        : err instanceof UnsafeCommandError
          ? unsafeDetail(err)
          : undefined;
      const log: GenericWriteLogRecord = {
        t: Date.now(),
        kind,
        target: targetLabel,
        written: writtenHex,
        readBack: readBackHex,
        result: 'refused',
        ...(detail !== undefined ? { detail } : {}),
      };
      guarded(() => genericHooks.recordWriteLog?.(log));
      const info: GenericBatchFailureInfo = {
        kind, label: formatMessage(labelMsg), labelMsg, targets, reason, error: err, log,
      };
      const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopHook(
        () => genericHooks.onRefusalStop?.(t, info),
        msg('mkbw.stop.refusalSessionToast', { what: labelMsg }),
        'own',
        info,
      );
      ensureTransportStopped(t, finalReason);
      boardOrSessionStop = true;
      stopReason = finalReason;
      stopReasonMsg = finalReasonMsg;
      stopSource = finalSource;
      problems.push({ label: labelMsg, reason: finalReasonMsg, source: finalSource });
      batchEnded = true;
      return { text: finalReason, msg: finalReasonMsg, source: finalSource };
    };

    const stopBatchOnError = (
      t: Ae64Transport,
      err: unknown,
      kind: WriteKind,
      labelMsg: StoredMessage,
      target: string,
      onCommitState: 'stray' | 'uncertain' | null,
    ): void => {
      if (err instanceof GenericIdentityChangedError) {
        identityDrifted = true;
        throw err;
      }
      if (gen !== mine || !t.connected) {
        transportClosed = true;
        batchEnded = true;
        return;
      }
      if (onCommitState) markAllOnCommit(onCommitState);
      const reasonMsg = errorReasonDesc(err);
      const reason = formatMessage(reasonMsg);
      const isTimeout = err instanceof TransportTimeoutError;
      const log: GenericWriteLogRecord = {
        t: Date.now(),
        kind,
        target,
        written: [],
        readBack: [],
        result: isTimeout ? 'timeout' : err instanceof NoEchoError ? 'noEcho' : 'mismatch',
      };
      guarded(() => genericHooks.recordWriteLog?.(log));
      const info: GenericBatchFailureInfo = {
        kind, label: formatMessage(labelMsg), labelMsg, targets: [], reason, error: err, log,
      };
      // v6.44: onBoardStop returns the board stop sentence ('own'); throw/non-string falls back to raw ('other').
      const { text: finalReason, msg: finalReasonMsg, source: finalSource } = isTimeout
        ? stopHook(() => genericHooks.onTimeoutStop?.(t, info), reasonMsg, 'other', info)
        : stopHook(() => genericHooks.onBoardStop?.(t, info), reasonMsg, 'other', info);
      ensureTransportStopped(t, finalReason);
      boardOrSessionStop = true;
      stopReason = finalReason;
      stopReasonMsg = finalReasonMsg;
      stopSource = finalSource;
      problems.push({ label: labelMsg, reason: finalReasonMsg, source: finalSource });
      batchEnded = true;
    };

    const checkProfileAfter = async (t: Ae64Transport, phase: 'beforeCommit' | 'afterCommit'): Promise<boolean> => {
      const stateOnFail = phase === 'beforeCommit' ? 'stray' : 'uncertain';
      try {
        const real = await t.getActiveProfile();
        if (real === guard.from) return true;
        markAllOnCommit(stateOnFail);
        guard.f4Profile = real;
        const hookReason = genericHooks.onF4Stop?.(t, real, phase);
        const f4FallbackMsg = msg('sync.switchedWhileSaving', { n: real + 1, k: wroteProfileCount });
        const f4ToastMsg = msg('mkbw.stop.f4Toast', { n: real + 1 });
        const f4ReasonMsg: StoredMessage = hookReason !== undefined
          ? (hookReason === formatMessage(f4ToastMsg) ? f4ToastMsg : { raw: hookReason })
          : f4FallbackMsg;
        const f4Reason = hookReason ?? formatMessage(f4FallbackMsg);
        ensureTransportStopped(t, f4Reason);
        boardOrSessionStop = true;
        stopReason = f4Reason;
        stopReasonMsg = f4ReasonMsg;
        stopSource = f4Reason ? 'own' : 'other';
        batchEnded = true;
        return false;
      } catch (err) {
        stopBatchOnError(t, err, lastProfileKind, msg('device.profile'), 'activeProfile', stateOnFail);
        return false;
      }
    };

    const genericRefusalMessage = (err: unknown, kind?: WriteKind): StoredMessage => {
      if (err instanceof WriteNotAllowedError) {
        if (mode === 'restore') return msg('mkbw.refusal.blocked');
        const reason = genericHooks.refusalReason?.(kind);
        return reason !== undefined ? { raw: reason } : msg('mkbw.refusal.blocked');
      }
      return errorReasonDesc(err);
    };

    /**
     * v6.35 (V34-R2): an error from the runner's own code between steps (every step is classified inside). Its text is
     * sync.unexpected (the raw message only in lastErrorDetail and the write log). Any frame of the batch sent: a SESSION
     * stop (the keyboard did nothing wrong), on-commit entries 'stray' before a commit was sent, 'uncertain' after one.
     * Nothing sent: the unsettled jobs drop with that text, no stop.
     */
    const endOnOwnError = (t: Ae64Transport, err: unknown): void => {
      const raw = messageOf(err);
      const textMsg = msg('sync.unexpected');
      const text = formatMessage(textMsg);
      unexpectedDetail = raw;
      const unsettled = entries.filter((e) => !settled.has(e));
      const kind: WriteKind = unsettled.find((e) => e.job.kind !== undefined)?.job.kind ?? lastProfileKind;
      // v6.37 (V36-R1): runner own error is logged with result 'unexpected'.
      const log: GenericWriteLogRecord = {
        t: Date.now(), kind, target: 'runner', written: [], readBack: [], result: 'unexpected', detail: raw,
      };
      guarded(() => genericHooks.recordWriteLog?.(log));
      if (batchWroteAny) {
        markAllOnCommit(commitSent ? 'uncertain' : 'stray');
        const info: GenericBatchFailureInfo = {
          kind, label: text, labelMsg: textMsg, targets: [], reason: text, error: err, log, stopText: text, stopMsg: textMsg, cause: 'unexpected',
        };
        const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopHook(
          () => genericHooks.onRefusalStop?.(t, info), textMsg, 'own', info,
        );
        ensureTransportStopped(t, finalReason);
        boardOrSessionStop = true;
        stopReason = finalReason;
        stopReasonMsg = finalReasonMsg;
        stopSource = finalSource;
        for (const e of unsettled) {
          const lMsg = labelDescOf(e.job);
          problems.push({ label: lMsg, reason: finalReasonMsg, source: finalSource });
          dropOwn(e, `${formatMessage(lMsg)}: ${finalReason}`, [], finalReasonMsg, finalSource);
        }
      } else {
        stopReason = text;
        stopReasonMsg = textMsg;
        stopSource = 'own';
        for (const e of unsettled) {
          const lMsg = labelDescOf(e.job);
          problems.push({ label: lMsg, reason: textMsg, source: 'own' });
          dropOwn(e, `${formatMessage(lMsg)}: ${text}`, dropped, textMsg, 'own');
        }
      }
      batchEnded = true;
    };

    try {
      const runInside = async (t: Ae64Transport): Promise<void> => {
        // §14.6 v6.29: drop jobs tagged for another profile before beforeBatch / step 1 with sync.otherProfile and 0 frames
        // (right after switchProfile, the new profile's facts read may still be running so featureChecks[kind] is notRead).
        const currentProfileEntries: Entry[] = [];
        if (!(t instanceof BaseTransport && t.identityChanged)) {
          for (const e of entries) {
            if (e.job.profile !== undefined && e.job.profile !== device.activeProfile) {
              const reasonMsg = msg('sync.otherProfile');
              const reason = formatMessage(reasonMsg);
              const lMsg = labelDescOf(e.job);
              problems.push({ label: lMsg, reason: reasonMsg, source: 'otherProfile' });
              dropOwn(e, `${formatMessage(lMsg)}: ${reason}`, dropped, reasonMsg, 'otherProfile');
              continue;
            }
            currentProfileEntries.push(e);
          }
          if (!currentProfileEntries.length) return;
        } else {
          currentProfileEntries.push(...entries);
        }

        // Step 0 (KS1 rule 5, MW9-12, S2PB-1, S2PB-3): refusal check BEFORE any journal entry; never grants.
        try {
          await genericHooks.beforeBatch?.(t, mode, currentProfileEntries.map((e) => e.job));
        } catch (err) {
          if (err instanceof GenericIdentityChangedError) {
            identityDrifted = true;
            throw err;
          }
          if (err instanceof WritesDeniedError) {
            silentFailure = true;
            // v6.40 (V39-R1): localized E3 sentence, never the English client error with raw reason word.
            lock1Reason = deniedText(err.entry);
            lock1ReasonMsg = deniedDesc(err.entry);
            lastRejectReason.value = lock1Reason;
            batchEnded = true;
            return;
          }
          const firstKind = currentProfileEntries.find((x) => x.job.kind !== undefined)?.job.kind;
          const firstMsg = genericRefusalMessage(err, firstKind);
          // v6.39: lock-1/store refusal sentences are 'own'; any other error defaults to 'other'.
          const src: DropSource = (
            err instanceof WriteNotAllowedError
            || err instanceof PermanentSyncError
            || err instanceof MkbwSentenceError
          ) ? 'own' : 'other';
          stopReason = formatMessage(firstMsg);
          stopReasonMsg = firstMsg;
          stopSource = src;
          for (const e of currentProfileEntries) {
            const perMsg = genericRefusalMessage(err, e.job.kind);
            const lMsg = labelDescOf(e.job);
            problems.push({ label: lMsg, reason: perMsg, source: src });
            dropOwn(e, `${formatMessage(lMsg)}: ${formatMessage(perMsg)}`, isPermanent(err) ? dropped : [], perMsg, src);
          }
          batchEnded = true;
          return;
        }

        // S2A-2 (§14.6): validate generic job contract (kind, non-empty targets, verify, matching atOnce)
        // BEFORE step 1, BEFORE journalStart, and BEFORE any frame. Invalid jobs drop per rule (a) with 0 frames and no stop.
        const validEntries: ValidatedEntry[] = [];
        for (const e of currentProfileEntries) {
          const missing: string[] = [];
          const kind = e.job.kind;
          if (!kind || !VALID_WRITE_KINDS.has(kind)) missing.push('kind');
          const rawTargets = typeof e.job.targets === 'function' ? e.job.targets() : e.job.targets;
          if (!Array.isArray(rawTargets) || rawTargets.length === 0) missing.push('targets');
          if (typeof e.job.verify !== 'function') missing.push('verify');
          if (missing.length > 0) {
            const reasonMsg = msg('mkbw.contract.refused');
            const reason = formatMessage(reasonMsg);
            const lMsg = labelDescOf(e.job);
            genericHooks.recordWriteLog?.({
              t: Date.now(),
              kind: kind && VALID_WRITE_KINDS.has(kind) ? kind : 'unknown',
              target: e.job.key,
              written: [],
              readBack: [],
              result: 'refused',
              detail: `missing required fields: ${missing.join(', ')}`,
            });
            problems.push({ label: lMsg, reason: reasonMsg, source: 'own' });
            dropOwn(e, `${formatMessage(lMsg)}: ${reason}`, dropped, reasonMsg, 'own');
            continue;
          }
          const declaredAtOnce = Boolean(e.job.atOnce);
          if (declaredAtOnce !== isAtOnceKind(kind!)) {
            const reasonMsg = msg('mkbw.contract.refused');
            const reason = formatMessage(reasonMsg);
            const lMsg = labelDescOf(e.job);
            genericHooks.recordWriteLog?.({
              t: Date.now(),
              kind: kind!,
              target: rawTargets!.map((x) => x.target).join(',') || e.job.key,
              written: [],
              readBack: [],
              result: 'refused',
              detail: `declared atOnce=${declaredAtOnce} does not match kind ${kind!}`,
            });
            problems.push({ label: lMsg, reason: reasonMsg, source: 'own' });
            dropOwn(e, `${formatMessage(lMsg)}: ${reason}`, dropped, reasonMsg, 'own');
            continue;
          }
          validEntries.push({ entry: e, kind: kind!, targets: rawTargets!, isAtOnce: declaredAtOnce });
        }
        if (!validEntries.length) return;

        // Step 1 (§14.6, S2A-3): before the first profile-tagged job, read 02 03 01.
        // Step 1 runs before any write: timeout drops unwritten with drop toast (no stop, no WR7 count; §5.2 still counts miss);
        // no-echo turns profile-tagged writes off with WR10 notice (no stop).
        let step1NoEcho = false;
        const firstProfileEntry = validEntries.find((v) => v.entry.job.profile !== undefined);
        if (firstProfileEntry) {
          guard.from = device.activeProfile;
          try {
            const real = await t.getActiveProfile();
            if (real !== device.activeProfile) guard.moved = real;
          } catch (err) {
            if (err instanceof GenericIdentityChangedError) {
              identityDrifted = true;
              throw err;
            }
            if (gen !== mine || !t.connected) {
              transportClosed = true;
              batchEnded = true;
              return;
            }
            if (err instanceof NoEchoError) {
              genericHooks.onStep1NoEcho?.();
              step1NoEcho = true;
            } else {
              const reasonMsg = errorReasonDesc(err);
              const reason = formatMessage(reasonMsg);
              // v6.39: step-1 timeout (no stop) -> 'timeout', any other error -> 'other'.
              const src: DropSource = err instanceof TransportTimeoutError ? 'timeout' : 'other';
              stopReason = reason;
              stopReasonMsg = reasonMsg;
              stopSource = src;
              for (const v of validEntries) {
                const lMsg = labelDescOf(v.entry.job);
                problems.push({ label: lMsg, reason: reasonMsg, source: src });
                dropOwn(v.entry, `${formatMessage(lMsg)}: ${reason}`, dropped, reasonMsg, src);
              }
              batchEnded = true;
              return;
            }
          }
        }

        const hasKeymapMode = validEntries.some((v) => v.entry.job.keymapMode !== undefined);
        if (hasKeymapMode && guard.moved === null && !step1NoEcho && device.modeReads !== 'no') {
          try {
            modeGuard.real = await t.getSystemMode();
            if (device.modeReads === 'unknown') device.modeReads = 'yes';
          } catch (err) {
            if (err instanceof GenericIdentityChangedError) {
              identityDrifted = true;
              throw err;
            }
            if (gen !== mine || !t.connected) {
              transportClosed = true;
              batchEnded = true;
              return;
            }
            if (!device.noteModeReadMiss(err)) {
              if (err instanceof NoEchoError) {
                modeGuard.errMsg = msg('mkbw.feat.noEcho', { cmd: '02 04 01' });
                modeGuard.errSource = 'own';
              } else {
                modeGuard.errMsg = errorReasonDesc(err);
                modeGuard.errSource = err instanceof TransportTimeoutError ? 'timeout' : 'other';
              }
            }
          }
        }

        const runnable: ValidatedEntry[] = [];
        for (const v of validEntries) {
          const e = v.entry;
          if (e.job.profile !== undefined && step1NoEcho) {
            const reasonMsg = msg('mkbw.feat.noEcho', { cmd: '02 03 01' });
            const reason = formatMessage(reasonMsg);
            const lMsg = labelDescOf(e.job);
            problems.push({ label: lMsg, reason: reasonMsg, source: 'own' });
            dropOwn(e, `${formatMessage(lMsg)}: ${reason}`, dropped, reasonMsg, 'own');
            continue;
          }
          if (e.job.profile !== undefined && guard.moved !== null) {
            const reasonMsg = msg('sync.keyboardChangedProfile');
            const reason = formatMessage(reasonMsg);
            const lMsg = labelDescOf(e.job);
            problems.push({ label: lMsg, reason: reasonMsg, source: 'otherProfile' });
            dropOwn(e, `${formatMessage(lMsg)}: ${reason}`, [], reasonMsg, 'otherProfile');
            guard.count++;
            continue;
          }
          if (e.job.profile !== undefined && e.job.profile !== device.activeProfile) {
            const reasonMsg = msg('sync.otherProfile');
            const reason = formatMessage(reasonMsg);
            const lMsg = labelDescOf(e.job);
            problems.push({ label: lMsg, reason: reasonMsg, source: 'otherProfile' });
            dropOwn(e, `${formatMessage(lMsg)}: ${reason}`, dropped, reasonMsg, 'otherProfile');
            continue;
          }
          if (e.job.keymapMode !== undefined && modeGuard.errMsg !== null) {
            const reason = formatMessage(modeGuard.errMsg);
            const lMsg = labelDescOf(e.job);
            problems.push({ label: lMsg, reason: modeGuard.errMsg, source: modeGuard.errSource });
            dropOwn(e, `${formatMessage(lMsg)}: ${reason}`, dropped, modeGuard.errMsg, modeGuard.errSource);
            continue;
          }
          if (e.job.keymapMode !== undefined && modeGuard.real !== null && e.job.keymapMode !== modeGuard.real) {
            modeGuard.moved = modeGuard.real;
            const modeName = modeNameDesc(modeGuard.real);
            const reasonMsg = msg('device.keyboardMode', { mode: modeName });
            const reason = formatMessage(reasonMsg);
            const lMsg = labelDescOf(e.job);
            problems.push({ label: lMsg, reason: reasonMsg, source: 'otherMode' });
            dropOwn(e, `${formatMessage(lMsg)}: ${reason}`, [], reasonMsg, 'otherMode');
            modeGuard.count++;
            continue;
          }
          runnable.push(v);
        }
        if (!runnable.length) return;
        // DESIGN v6.48n N1: in restore batches, run read-only verify jobs after all write jobs (right before commits).
        if (mode === 'restore') {
          const writeEntries = runnable.filter((v) => !(v.entry.job.verifyReads?.length));
          const verifyEntries = runnable.filter((v) => Boolean(v.entry.job.verifyReads?.length));
          runnable.splice(0, runnable.length, ...writeEntries, ...verifyEntries);
        }

        // Step 2 (§14.6, §14.5 item 2, D1, v6.50 §14.5.1): baseline backup before first profile-tagged write.
        // L1: must stay edit-only; restoreJournal and Restore never call ensureBaseline so recovery cannot deadlock.
        if (mode === 'edit' && runnable.some((v) => v.entry.job.profile !== undefined) && genericHooks.ensureBaseline) {
          try {
            const baseRes = await genericHooks.ensureBaseline(t, device.activeProfile, modeGuard.real);
            if (typeof baseRes === 'number') {
              modeGuard.baselineMode = baseRes;
            } else if (baseRes && typeof baseRes === 'object') {
              modeGuard.baselineMode = baseRes.mode;
              modeGuard.baselineChanged = Boolean(baseRes.changed);
            }
          } catch (err) {
            if (err instanceof GenericIdentityChangedError) {
              identityDrifted = true;
              throw err;
            }
            if (gen !== mine || !t.connected) {
              transportClosed = true;
              batchEnded = true;
              return;
            }
            if (err instanceof BackupModeChangedError) {
              modeGuard.baselineMoved = err.newMode;
            }
            const reasonMsg = errorReasonDesc(err);
            const reason = formatMessage(reasonMsg);
            const src: DropSource = err instanceof MkbwSentenceError
              ? 'own'
              : err instanceof TransportTimeoutError ? 'timeout' : 'other';
            stopReason = reason;
            stopReasonMsg = reasonMsg;
            stopSource = src;
            for (const v of runnable) {
              const lMsg = labelDescOf(v.entry.job);
              problems.push({ label: lMsg, reason: reasonMsg, source: src });
              dropOwn(v.entry, `${formatMessage(lMsg)}: ${reason}`, dropped, reasonMsg, src);
            }
            batchEnded = true;
            return;
          }
        }

        // Capture write frames, read-back addresses, save groups and sanitized read-back replies per job.
        let activeCapture: {
          phase: 'write' | 'verify';
          lastOut: number[] | null;
          writtenHex: string[];
          readBackHex: string[];
          writeAddrs: Set<string>;
          verifyAddrs: Set<string>;
          writeGroups: SaveGroup[];
          writeCount: number;
          firstWriteKind: WriteKind | null;
        } | null = null;

        const offPacket = t.onPacketRaw((dir, bytes) => {
          if (!activeCapture) return;
          if (dir === 'out') {
            const copy = Array.from(bytes);
            if (activeCapture.phase === 'verify') {
              // v6.49a: only arm readBackHex capture for read addresses produced by this job's writes (or verifyReads).
              const reqAddr = !isWriteCommand(copy) ? readAddressOf(copy) : null;
              activeCapture.lastOut = reqAddr !== null && activeCapture.verifyAddrs.has(reqAddr) ? copy : null;
            } else {
              activeCapture.lastOut = null;
            }
            if (isWriteCommand(copy)) {
              const k = kindOf(copy);
              if (k !== null && k !== 'commit') {
                batchWroteAny = true;
                activeCapture.writeCount++;
                if (!activeCapture.firstWriteKind) activeCapture.firstWriteKind = k;
                const frameAtOnce = isAppliedAtOnce(copy);
                const hex = formatLogFrame(copy);
                if (hex) activeCapture.writtenHex.push(hex);
                const addr = writeAddressOf(copy);
                if (addr) activeCapture.verifyAddrs.add(addr);
                if (!frameAtOnce) {
                  if (addr) activeCapture.writeAddrs.add(addr);
                  const grp = saveGroupOfWrite(copy);
                  if (grp !== null && !activeCapture.writeGroups.includes(grp)) {
                    activeCapture.writeGroups.push(grp);
                  }
                }
              }
            }
          } else if (dir === 'in' && activeCapture.phase === 'verify' && activeCapture.lastOut) {
            if (bytes.length === 0) {
              activeCapture.lastOut = null;
            } else if (readReplyEchoes(activeCapture.lastOut, bytes)) {
              const hex = formatLogFrame(bytes);
              if (hex) activeCapture.readBackHex.push(hex);
              activeCapture.lastOut = null;
            }
          }
        });

        try {
          // Step 3 (§14.6, D2, D3): per job — journal entry, write, immediate read-back, ackReadBack.
          for (let runIdx = 0; runIdx < runnable.length; runIdx++) {
            const v = runnable[runIdx];
            if (gen !== mine || !t.connected) {
              transportClosed = true;
              batchEnded = true;
              return;
            }
            const { entry: e, kind: jobKind, targets, isAtOnce } = v;
            const isVerifyOnly = mode === 'restore' && (e.job.verifyReads?.length ?? 0) > 0;
            const targetLabel = targets.map((x) => x.target).join(',') || e.job.key;

            const dropRemainingUnwritten = (reasonMsg: StoredMessage, source: DropSource): void => {
              const rText = formatMessage(reasonMsg);
              for (let j = runIdx + 1; j < runnable.length; j++) {
                const rem = runnable[j].entry;
                const rlMsg = labelDescOf(rem.job);
                dropOwn(rem, `${formatMessage(rlMsg)}: ${rText}`, [], reasonMsg, source);
              }
            };

            // S2F-R3 (§14.6, edit batches only, kills MW6-38, MW6-39, MW6-41): ask the store's rows right before journalStart.
            // A stale job whose feature row or target rule turned off is dropped unwritten as rule (a), 0 frames, no journal entry, no stop.
            if (mode === 'edit' && genericHooks.checkJobRow) {
              const rowReason = genericHooks.checkJobRow(jobKind, targets);
              if (rowReason !== null) {
                genericHooks.recordWriteLog?.({
                  t: Date.now(), kind: jobKind, target: targetLabel,
                  written: [], readBack: [], result: 'refused',
                });
                const src: DropSource = rowReason ? 'own' : 'other';
                const rowMsg: StoredMessage = { raw: rowReason };
                const lMsg = labelDescOf(e.job);
                problems.push({ label: lMsg, reason: rowMsg, source: src });
                dropOwn(e, `${formatMessage(lMsg)}: ${rowReason}`, opts.stopOnRefusal ? [] : dropped, rowMsg, src);
                if (opts.stopOnRefusal) {
                  dropRemainingUnwritten(rowMsg, src);
                  break;
                }
                continue;
              }
            }

            // KS3f b / §14.11 / S2PB-4: persist 'writing' entry BEFORE queueing the job's first frame.
            // Read-only verify jobs send no write frame and already correspond to an open onCommit journal entry.
            // If saving fails (JournalSaveError), send nothing, do not keep this entry, mark earlier jobs stray, and stop session.
            let journalId: string | null = null;
            if (!isVerifyOnly) {
              try {
                journalId = genericHooks.journalStart?.({
                  profile: e.job.profile ?? null,
                  kind: jobKind,
                  applied: isAtOnce ? 'atOnce' : 'onCommit',
                  targets,
                  ...(jobKind === 'keymap' && modeGuard.real !== null ? { mode: modeGuard.real } : {}),
                }) ?? null;
              } catch (err) {
                if (err instanceof JournalSaveError) {
                  markAllOnCommit('stray');
                  const lMsg = labelDescOf(e.job);
                  const lText = formatMessage(lMsg);
                  const log: GenericWriteLogRecord = {
                    t: Date.now(), kind: jobKind, target: targetLabel, written: [], readBack: [], result: 'refused',
                  };
                  const info: GenericBatchFailureInfo = {
                    kind: jobKind, label: lText, labelMsg: lMsg, targets, reason: messageOf(err), error: err, log,
                  };
                  const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopHook(
                    () => genericHooks.onStorageStop?.(t, info),
                    msg('mkbw.storage.journalStartFailed', { what: lMsg }),
                    'own',
                    info,
                  );
                  ensureTransportStopped(t, finalReason);
                  boardOrSessionStop = true;
                  stopReason = finalReason;
                  stopReasonMsg = finalReasonMsg;
                  stopSource = finalSource;
                  problems.push({ label: lMsg, reason: finalReasonMsg, source: finalSource });
                  dropOwn(e, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                  batchEnded = true;
                  return;
                }
                throw err;
              }
            }

            activeCapture = {
              phase: 'write',
              lastOut: null,
              writtenHex: [],
              readBackHex: [],
              writeAddrs: new Set(),
              verifyAddrs: new Set((e.job.verifyReads ?? []).map((vr) => vr.address)),
              writeGroups: [],
              writeCount: 0,
              firstWriteKind: null,
            };

            /**
             * Handles a failure in step 3 per DESIGN v6.13 §14.6 (a)–(d) and SWL-2.
             * Returns `'stop'` to end the batch without commit, `'break'` to stop starting later jobs while committing
             * already-written jobs (`opts.stopOnRefusal`), or `'continue'` to move to the next job (rule (a)).
             */
            const failJob = (
              err: unknown,
              duringVerify: boolean,
              logOverride?: GenericWriteLogRecord['result'],
              settleReads = 0,
              reasonOverride?: StoredMessage,
            ): 'stop' | 'break' | 'continue' => {
              const cap = activeCapture!;
              activeCapture = null;
              const kind = jobKind;
              const lMsg = labelDescOf(e.job);
              const lText = formatMessage(lMsg);
              const reasonMsg = reasonOverride ?? errorReasonDesc(err);
              const reason = formatMessage(reasonMsg);

              if (err instanceof GenericIdentityChangedError) {
                // KS3f b (MW9-20): keep 'writing' entry; no stop, no timeout count, no retry, no report; never remove entry.
                identityDrifted = true;
                batchEnded = true;
                throw err;
              }
              if (gen !== mine || !t.connected) {
                // §14.11: interrupted by disconnect keeps 'writing' entry.
                transportClosed = true;
                batchEnded = true;
                return 'stop';
              }

              // SWL-2 A6 / R2: key changed between step-1 read and pre-write read before any frame of this job left.
              // Ends the batch as a board stop; this unwritten job's journal entry is removed, earlier written entries stay stray.
              if (err instanceof BoardChangedError) {
                if (journalId !== null) {
                  if (cap.writeCount === 0) guarded(() => genericHooks.journalRemove?.(journalId!));
                  else guarded(() => genericHooks.journalUpdate?.(journalId!, isAtOnce ? 'differs' : 'stray'));
                }
                markAllOnCommit('stray');
                const log: GenericWriteLogRecord = {
                  t: Date.now(), kind, target: targetLabel,
                  written: cap.writtenHex, readBack: cap.readBackHex, result: 'sideEffect',
                };
                guarded(() => genericHooks.recordWriteLog?.(log));
                const info: GenericBatchFailureInfo = {
                  kind, label: lText, labelMsg: lMsg, targets, reason, error: err, log,
                };
                const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopHook(
                  () => genericHooks.onBoardStop?.(t, info), reasonMsg, 'other', info,
                );
                ensureTransportStopped(t, finalReason);
                boardOrSessionStop = true;
                stopReason = finalReason;
                stopReasonMsg = finalReasonMsg;
                stopSource = finalSource;
                problems.push({ label: lMsg, reason: finalReasonMsg, source: finalSource });
                dropOwn(e, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                batchEnded = true;
                return 'stop';
              }

              // SWL-2: saveSwitchWrote failed before the frame left (0 frames) -> storage stop like journalStart.
              if (err instanceof JournalSaveError && !duringVerify && cap.writeCount === 0) {
                if (journalId !== null) guarded(() => genericHooks.journalRemove?.(journalId!));
                markAllOnCommit('stray');
                const log: GenericWriteLogRecord = {
                  t: Date.now(), kind, target: targetLabel, written: [], readBack: [], result: 'refused',
                };
                const info: GenericBatchFailureInfo = {
                  kind, label: lText, labelMsg: lMsg, targets, reason, error: err, log,
                };
                const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopHook(
                  () => genericHooks.onStorageStop?.(t, info),
                  msg('mkbw.storage.journalStartFailed', { what: lMsg }),
                  'own',
                  info,
                );
                ensureTransportStopped(t, finalReason);
                boardOrSessionStop = true;
                stopReason = finalReason;
                stopReasonMsg = finalReasonMsg;
                stopSource = finalSource;
                problems.push({ label: lMsg, reason: finalReasonMsg, source: finalSource });
                dropOwn(e, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                batchEnded = true;
                return 'stop';
              }

              // §14.6 (d): WritesDeniedError after the first journal entry is rule (b) session stop.
              if (err instanceof WritesDeniedError) {
                if (journalId !== null) {
                  if (cap.writeCount === 0) genericHooks.journalRemove?.(journalId);
                  else genericHooks.journalUpdate?.(journalId, isAtOnce ? 'differs' : 'stray');
                }
                const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopBatchOnRefusal(t, kind, lMsg, targets, targetLabel, err, cap.writtenHex, cap.readBackHex);
                dropOwn(e, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                return 'stop';
              }

              // §14.6 (c)–(d): WriteNotAllowedError (lock 1) is rule (b) once anything in the batch was written;
              // before anything in the batch was written it ends the batch with no stop.
              if (err instanceof WriteNotAllowedError) {
                if (batchWroteAny || cap.writeCount > 0) {
                  if (journalId !== null) {
                    if (cap.writeCount === 0) genericHooks.journalRemove?.(journalId);
                    else genericHooks.journalUpdate?.(journalId, isAtOnce ? 'differs' : 'stray');
                  }
                  const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopBatchOnRefusal(t, kind, lMsg, targets, targetLabel, err, cap.writtenHex, cap.readBackHex);
                  dropOwn(e, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                  return 'stop';
                }
                if (journalId !== null) genericHooks.journalRemove?.(journalId);
                const refMsg = genericRefusalMessage(err, kind);
                const refText = formatMessage(refMsg);
                genericHooks.recordWriteLog?.({
                  t: Date.now(), kind, target: targetLabel,
                  written: cap.writtenHex, readBack: cap.readBackHex, result: 'refused',
                });
                problems.push({ label: lMsg, reason: refMsg, source: 'own' });
                dropOwn(e, `${lText}: ${refText}`, dropped, refMsg, 'own');
                stopReason = refText;
                stopReasonMsg = refMsg;
                stopSource = 'own';
                batchEnded = true;
                return 'stop';
              }

              // §14.6 (a), (b), (d), S2F-R5: UnsafeCommandError (lock 2) or PermanentSyncError (store refusal, including S2F-2 contract refusals)
              if (err instanceof UnsafeCommandError || err instanceof PermanentSyncError) {
                if (!duringVerify && cap.writeCount === 0) {
                  // Rule (a): nothing of this job was sent -> drop ONLY this job, remove its journal entry, batch continues!
                  // S2F-R5 (§14.6): Lock 2 refusal never puts raw `err.message` ("Blocked unsafe command ...") in toast/problems/lastError.
                  let dropReasonMsg: StoredMessage;
                  let dropSource: DropSource = 'other';
                  let detail: string | undefined;
                  if (err instanceof UnsafeCommandError) {
                    const addr = genericHooks.addressFailureText?.(err.payload);
                    dropReasonMsg = addr !== null && addr !== undefined ? { raw: addr } : msg('mkbw.contract.refused');
                    dropSource = 'own';
                    detail = unsafeDetail(err);
                  } else {
                    dropReasonMsg = reasonMsg;
                    if (err instanceof ContractRefusalError) {
                      dropSource = 'own';
                      detail = err.detail;
                    }
                  }
                  const dropReason = formatMessage(dropReasonMsg);
                  if (journalId !== null) genericHooks.journalRemove?.(journalId);
                  genericHooks.recordWriteLog?.({
                    t: Date.now(), kind, target: targetLabel,
                    written: [], readBack: [], result: 'refused',
                    ...(detail !== undefined ? { detail } : {}),
                  });
                  problems.push({ label: lMsg, reason: dropReasonMsg, source: dropSource });
                  dropOwn(e, `${lText}: ${dropReason}`, opts.stopOnRefusal ? [] : dropped, dropReasonMsg, dropSource);
                  if (opts.stopOnRefusal) {
                    dropRemainingUnwritten(dropReasonMsg, dropSource);
                    return 'break';
                  }
                  return 'continue';
                }
                // Rule (b): part of its job was sent -> session stop, entries stay stray, no WR7 count.
                if (journalId !== null) genericHooks.journalUpdate?.(journalId, isAtOnce ? 'differs' : 'stray');
                const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopBatchOnRefusal(t, kind, lMsg, targets, targetLabel, err, cap.writtenHex, cap.readBackHex);
                dropOwn(e, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                return 'stop';
              }

              const isTimeout = err instanceof TransportTimeoutError;
              const isBoardError = err instanceof NoEchoError || err instanceof GenericSideEffectError;
              // SWL-2: a switch job reads its key before it writes. When that read fails, no frame of the job left the app:
              // the stop is the same, but the key holds what it held, so its journal entry goes.
              const unwritten = opts.stopOnRefusal === true && !duringVerify && cap.writeCount === 0;

              // §14.6 (d): any other error from a job's write (not timeout/disconnect/identity/noEcho/sideEffect) is rule (b).
              // The runner cannot know whether its frame went out, so keep its journal entry.
              if (!duringVerify && !isTimeout && !isBoardError) {
                if (journalId !== null) {
                  if (unwritten) genericHooks.journalRemove?.(journalId);
                  else genericHooks.journalUpdate?.(journalId, isAtOnce ? 'differs' : 'stray');
                }
                const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopBatchOnRefusal(t, kind, lMsg, targets, targetLabel, err, cap.writtenHex, cap.readBackHex);
                dropOwn(e, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                return 'stop';
              }

              const logResult: GenericWriteLogRecord['result'] = logOverride
                ?? (isTimeout ? 'timeout'
                  : err instanceof NoEchoError ? 'noEcho'
                    : err instanceof GenericSideEffectError ? 'sideEffect'
                      : 'mismatch');
              const log: GenericWriteLogRecord = {
                t: Date.now(), kind, target: targetLabel,
                written: cap.writtenHex, readBack: cap.readBackHex, result: logResult,
                ...(logResult === 'mismatch' && settleReads > 0 ? { settleReads } : {}),
              };

              if (journalId !== null) {
                guarded(() => (unwritten
                  ? genericHooks.journalRemove?.(journalId!)
                  : genericHooks.journalUpdate?.(journalId!, isAtOnce ? 'differs' : 'stray')));
              }
              markAllOnCommit('stray');
              guarded(() => genericHooks.recordWriteLog?.(log));

              const info: GenericBatchFailureInfo = {
                kind, label: lText, labelMsg: lMsg, targets, reason, error: err, log,
              };
              // v6.44: onBoardStop returns the board stop sentence ('own'); throw/non-string falls back to raw ('other').
              const { text: finalReason, msg: finalReasonMsg, source: finalSource } = isTimeout
                ? stopHook(() => genericHooks.onTimeoutStop?.(t, info), reasonMsg, 'other', info)
                : stopHook(() => genericHooks.onBoardStop?.(t, info), reasonMsg, 'other', info);
              ensureTransportStopped(t, finalReason);
              boardOrSessionStop = true;
              stopReason = finalReason;
              stopReasonMsg = finalReasonMsg;
              stopSource = finalSource;
              problems.push({ label: lMsg, reason: finalReasonMsg, source: finalSource });
              dropOwn(e, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
              batchEnded = true;
              return 'stop';
            };

            // 3a–3c (S2F-2, S2F-4, S2F-6): install the pre-send guard right after journalStart saves and remove it
            // in ONE finally covering write + verify + ackReadBack on every exit (match, throw, disconnect, skip).
            const declaredTargets = new Set(targets.map((x) => x.target));
            let jobOutcome:
              | { kind: 'ok'; cap: NonNullable<typeof activeCapture>; settleReads: number }
              | { kind: 'skip'; cap: NonNullable<typeof activeCapture> }
              | { kind: 'fail'; err: unknown; duringVerify: boolean; logOverride?: GenericWriteLogRecord['result']; settleReads?: number; reasonMsg?: StoredMessage };
            if (t instanceof BaseTransport) {
              t.setGenericBeforeSend((payload) => {
                const frameKind = kindOf(payload);
                if (frameKind === null) return;
                if (isVerifyOnly) {
                  throw new ContractRefusalError(
                    `verify-only restore job ${jobKind} attempted to send write frame`,
                  );
                }
                // S2F-R4 (§14.6, kills MW6-42): a job never sends 02 02; step 5 commits every group the batch wrote.
                if (frameKind === 'commit') {
                  const grp = (payload[2] ?? 0).toString(16).padStart(2, '0');
                  throw new ContractRefusalError(
                    `job ${jobKind} attempted to send commit 02 02 ${grp} while job check is installed`,
                  );
                }
                const frameAtOnce = isAppliedAtOnce(payload);
                if ((frameAtOnce || isAtOnce) && frameKind !== jobKind) {
                  throw new ContractRefusalError(
                    `frame kind ${frameKind} (${frameAtOnce ? 'atOnce' : 'onCommit'}) does not match job kind ${jobKind} (${isAtOnce ? 'atOnce' : 'onCommit'})`,
                  );
                }
                const frameTarget = writeTargetOf(payload);
                if (frameTarget === null || !declaredTargets.has(frameTarget)) {
                  throw new ContractRefusalError(
                    `frame target ${frameTarget ?? 'unknown'} is not in job targets [${[...declaredTargets].join(', ')}]`,
                  );
                }
              });
            }
            try {
              // 3a. Write (skipped for restore verify-only jobs)
              let writeRes: void | 'skip' = undefined;
              let writeFailed = false;
              let writeErr: unknown = null;
              if (!isVerifyOnly) {
                try {
                  writeRes = await e.job.write(t);
                } catch (err) {
                  writeFailed = true;
                  writeErr = err;
                }
              }
              if (writeFailed) {
                jobOutcome = { kind: 'fail', err: writeErr, duringVerify: false };
              } else if (writeRes === 'skip') {
                const skipped = activeCapture;
                activeCapture = null;
                jobOutcome = { kind: 'skip', cap: skipped };
              } else {
                // 3b. Immediate read-back (D2, D3; verify write frames are covered by the same send-path check, S2F-6)
                activeCapture.phase = 'verify';
                let verified = false;
                let settleReads = 0;
                let verifyFailed = false;
                let verifyErr: unknown = null;
                try {
                  if (e.job.settle === true) {
                    const res = await settleVerify(() => e.job.verify!(t), {
                      stillCurrent: () => gen === mine && t.connected,
                    });
                    verified = res.ok;
                    settleReads = res.extraReads;
                  } else {
                    verified = await e.job.verify!(t);
                  }
                  if (import.meta.env.MODE === 'development' && consumeDevVerifyFail(mode, device.connection)) verified = false;
                } catch (err) {
                  verifyFailed = true;
                  verifyErr = err;
                }
                if (verifyFailed) {
                  jobOutcome = { kind: 'fail', err: verifyErr, duringVerify: true };
                } else if (!verified) {
                  jobOutcome = { kind: 'fail', err: new Error(tr('sync.verifyMismatch')), duringVerify: true, logOverride: 'mismatch', settleReads, reasonMsg: msg('sync.verifyMismatch') };
                } else {
                  // 3c. Acknowledge every non-at-once write address (or pre-declared verify read) in Lock 2's commit gate (WR2 / v6.48n N1).
                  const doneCap = activeCapture;
                  activeCapture = null;
                  if (t instanceof BaseTransport && t.hasGenericGrant && (isVerifyOnly || doneCap.writeAddrs.size > 0)) {
                    let ackErr: unknown = null;
                    try {
                      if (isVerifyOnly) {
                        for (const vr of e.job.verifyReads!) t.ackVerifiedRead(vr.address, vr.group);
                      } else {
                        for (const addr of doneCap.writeAddrs) t.ackReadBack(addr);
                      }
                    } catch (err) {
                      ackErr = err;
                    }
                    if (ackErr !== null) {
                      activeCapture = doneCap;
                      jobOutcome = { kind: 'fail', err: ackErr, duringVerify: true, logOverride: 'noEcho' };
                    } else {
                      jobOutcome = { kind: 'ok', cap: doneCap, settleReads };
                    }
                  } else {
                    jobOutcome = { kind: 'ok', cap: doneCap, settleReads };
                  }
                }
              }
            } finally {
              if (t instanceof BaseTransport) t.setGenericBeforeSend(null);
            }

            if (jobOutcome.kind === 'fail') {
              // DESIGN v6.50 §14.6.1 (D50-3, M3-4): before a board stop on a keymap read-back mismatch, read 02 04 01 once.
              // If the mode moved: session stop (not a board stop), entries stay stray with their mode, and app follows mode.
              if (
                jobOutcome.logOverride === 'mismatch'
                && jobKind === 'keymap'
                && modeGuard.real !== null
                && device.modeReads !== 'no'
                && gen === mine
                && t.connected
              ) {
                const savedCap = activeCapture;
                activeCapture = null;
                let movedMode: number | null = null;
                try {
                  const afterMode = await t.getSystemMode();
                  if (afterMode !== modeGuard.real) movedMode = afterMode;
                } catch (err) {
                  if (err instanceof GenericIdentityChangedError) {
                    identityDrifted = true;
                    batchEnded = true;
                    throw err;
                  }
                  if (gen !== mine || !t.connected) {
                    transportClosed = true;
                    batchEnded = true;
                    return;
                  }
                }
                if (movedMode !== null) {
                  if (journalId !== null) guarded(() => genericHooks.journalUpdate?.(journalId!, isAtOnce ? 'differs' : 'stray'));
                  markAllOnCommit('stray');
                  guarded(() => genericHooks.recordWriteLog?.({
                    t: Date.now(),
                    kind: jobKind,
                    target: targetLabel,
                    written: savedCap?.writtenHex ?? [],
                    readBack: savedCap?.readBackHex ?? [],
                    result: 'mismatch',
                  }));
                  const modeName = modeNameDesc(movedMode);
                  const modeToastMsg = msg('mkbw.stop.modeToast', { mode: modeName });
                  const whyModeMsg = msg('mkbw.restore.whyModeChanged', { mode: modeName });
                  const hookReason = guarded(() => genericHooks.onModeStop?.(t, movedMode!, mode));
                  const finalReasonMsg: StoredMessage = mode === 'restore'
                    ? whyModeMsg
                    : (hookReason !== undefined
                      ? (hookReason === formatMessage(modeToastMsg) ? modeToastMsg : { raw: hookReason })
                      : modeToastMsg);
                  const finalReason = mode === 'restore'
                    ? formatMessage(whyModeMsg)
                    : (hookReason ?? formatMessage(modeToastMsg));
                  if (hookReason === undefined && mode === 'edit') {
                    useToast().show(finalReason, 'error', 10000);
                  }
                  ensureTransportStopped(t, mode === 'restore' ? formatMessage(modeToastMsg) : finalReason);
                  boardOrSessionStop = true;
                  modeGuard.stopMode = movedMode;
                  stopReason = finalReason;
                  stopReasonMsg = finalReasonMsg;
                  stopSource = 'otherMode';
                  const lMsg = labelDescOf(e.job);
                  problems.push({ label: lMsg, reason: finalReasonMsg, source: 'otherMode' });
                  dropOwn(e, `${formatMessage(lMsg)}: ${finalReason}`, [], finalReasonMsg, 'otherMode');
                  batchEnded = true;
                  return;
                }
                activeCapture = savedCap;
              }
              const action = failJob(jobOutcome.err, jobOutcome.duringVerify, jobOutcome.logOverride, jobOutcome.settleReads, jobOutcome.reasonMsg);
              if (action === 'stop') return;
              if (action === 'break') break;
              continue;
            }
            if (jobOutcome.kind === 'skip') {
              if (journalId !== null && jobOutcome.cap.writeCount === 0) genericHooks.journalRemove?.(journalId);
              settled.add(e);
              continue;
            }
            const cap = jobOutcome.cap;

            succeededKinds.add(jobKind);
            if (jobKind === 'keymap' && !isVerifyOnly) wroteKeymapCount++;
            if (e.job.profile !== undefined) {
              wroteProfileCount++;
              lastProfileKind = jobKind;
            }

            if (isAtOnce) {
              // §14.11: an atOnce entry leaves the journal as soon as its read-back matches.
              if (journalId !== null) genericHooks.journalRemove?.(journalId);
              settled.add(e);
            } else {
              const jobGroups = isVerifyOnly
                ? [...new Set(e.job.verifyReads!.map((vr) => vr.group))]
                : cap.writeGroups.length > 0
                  ? cap.writeGroups
                  : (e.job.group !== undefined && (!(t instanceof BaseTransport) || !t.hasGenericGrant) ? [e.job.group] : []);
              writtenOnCommit.push({
                entry: e,
                journalId,
                kind: jobKind,
                groups: jobGroups,
                targets,
                writtenHex: [...cap.writtenHex],
                verifyAddrs: new Set(cap.verifyAddrs),
              });
              for (const g of jobGroups) {
                if (!commitGroupSet.has(g)) {
                  commitGroupSet.add(g);
                  commitGroups.push(g);
                }
              }
            }
            // v6.35 (V34-R2): logged after the job is filed, so an error in the log hook leaves its journal entry in the
            // on-commit set the stop marks.
            genericHooks.recordWriteLog?.({
              t: Date.now(), kind: jobKind, target: targetLabel,
              written: cap.writtenHex, readBack: cap.readBackHex, result: 'ok',
              ...(jobOutcome.settleReads > 0 ? { settleReads: jobOutcome.settleReads } : {}),
            });
          }

          // H4b (§17, S2A-4): write + read-back without commit, keeping the journal entry (development only).
          if (skipCommit) {
            for (const w of writtenOnCommit) settled.add(w.entry);
            return;
          }

          // Step 4 (§14.6, §14.10 F4, D4): read 02 03 01 after the last read-back, before commits.
          if (wroteProfileCount > 0 && !(await checkProfileAfter(t, 'beforeCommit'))) return;

          // Step 5 (§14.6): commit each group once in first-appearance order (advanced: 5 then 2 if tuning wrote back).
          for (const group of commitGroups) {
            try {
              commitSent = true;
              await t.commit(group);
            } catch (err) {
              if (err instanceof GenericIdentityChangedError) {
                identityDrifted = true;
                throw err;
              }
              if (gen !== mine || !t.connected) {
                transportClosed = true;
                batchEnded = true;
                return;
              }
              const groupEntry = writtenOnCommit.find((w) => w.groups.includes(group)) ?? writtenOnCommit[0];
              const kind = groupEntry?.kind ?? lastProfileKind;
              const labelMsg: StoredMessage = groupEntry ? labelDescOf(groupEntry.entry.job) : { raw: `commit:${group}` };
              const label = formatMessage(labelMsg);
              if (isPermanent(err) || err instanceof WritesDeniedError) {
                // S2A-1 (b): refused commit -> session stop, written jobs stay stray, no WR7 count.
                const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopBatchOnRefusal(t, kind, labelMsg, [], `commit:${group}`, err, [], []);
                if (groupEntry) dropOwn(groupEntry.entry, `${label}: ${finalReason}`, [], finalReasonMsg, finalSource);
                return;
              }
              stopBatchOnError(t, err, kind, labelMsg, `commit:${group}`, 'uncertain');
              // v6.26 (V25-1) / v6.27: drop groupEntry first with the stop's own text, pass [], push no extra problem.
              if (groupEntry && stopReason !== null && stopReasonMsg !== null) {
                dropOwn(groupEntry.entry, `${label}: ${stopReason}`, [], stopReasonMsg, stopSource);
              }
              return;
            }
          }

          // Step 5b (SWL-2 R3): after commit and before step 6/7, verify each written on-commit job once more.
          // A false answer or error ends like a step-3 mismatch (board stop, or WR7 on timeout) with every journal entry kept open.
          if (opts.recheckAfterCommit && writtenOnCommit.length > 0) {
            for (const w of writtenOnCommit) {
              if (gen !== mine || !t.connected) {
                transportClosed = true;
                batchEnded = true;
                return;
              }
              const targetLabel = w.targets.map((x) => x.target).join(',') || w.entry.job.key;
              const lMsg = labelDescOf(w.entry.job);
              const lText = formatMessage(lMsg);
              activeCapture = {
                phase: 'verify',
                lastOut: null,
                writtenHex: [...w.writtenHex],
                readBackHex: [],
                writeAddrs: new Set(),
                verifyAddrs: new Set(w.verifyAddrs),
                writeGroups: [],
                writeCount: 1,
                firstWriteKind: w.kind,
              };
              let ok = false;
              let recheckErr: unknown = null;
              try {
                ok = await w.entry.job.verify!(t);
              } catch (err) {
                recheckErr = err;
              }
              const cap = activeCapture;
              activeCapture = null;

              if (recheckErr !== null) {
                if (recheckErr instanceof GenericIdentityChangedError) {
                  identityDrifted = true;
                  throw recheckErr;
                }
                if (gen !== mine || !t.connected) {
                  transportClosed = true;
                  batchEnded = true;
                  return;
                }
                markAllOnCommit('stray');
                const reasonMsg = errorReasonDesc(recheckErr);
                const reason = formatMessage(reasonMsg);
                const isTimeout = recheckErr instanceof TransportTimeoutError;
                const log: GenericWriteLogRecord = {
                  t: Date.now(), kind: w.kind, target: targetLabel,
                  written: cap.writtenHex, readBack: cap.readBackHex,
                  result: isTimeout ? 'timeout' : recheckErr instanceof NoEchoError ? 'noEcho' : 'mismatch',
                };
                guarded(() => genericHooks.recordWriteLog?.(log));
                const info: GenericBatchFailureInfo = {
                  kind: w.kind, label: lText, labelMsg: lMsg, targets: w.targets, reason, error: recheckErr, log,
                };
                const { text: finalReason, msg: finalReasonMsg, source: finalSource } = isTimeout
                  ? stopHook(() => genericHooks.onTimeoutStop?.(t, info), reasonMsg, 'other', info)
                  : stopHook(() => genericHooks.onBoardStop?.(t, info), reasonMsg, 'other', info);
                ensureTransportStopped(t, finalReason);
                boardOrSessionStop = true;
                stopReason = finalReason;
                stopReasonMsg = finalReasonMsg;
                stopSource = finalSource;
                problems.push({ label: lMsg, reason: finalReasonMsg, source: finalSource });
                dropOwn(w.entry, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                batchEnded = true;
                return;
              }
              if (!ok) {
                markAllOnCommit('stray');
                const reasonMsg = msg('sync.verifyMismatch');
                const reason = formatMessage(reasonMsg);
                const log: GenericWriteLogRecord = {
                  t: Date.now(), kind: w.kind, target: targetLabel,
                  written: cap.writtenHex, readBack: cap.readBackHex, result: 'mismatch',
                };
                guarded(() => genericHooks.recordWriteLog?.(log));
                const info: GenericBatchFailureInfo = {
                  kind: w.kind, label: lText, labelMsg: lMsg, targets: w.targets, reason, error: new Error(reason), log,
                };
                const { text: finalReason, msg: finalReasonMsg, source: finalSource } = stopHook(
                  () => genericHooks.onBoardStop?.(t, info), reasonMsg, 'other', info,
                );
                ensureTransportStopped(t, finalReason);
                boardOrSessionStop = true;
                stopReason = finalReason;
                stopReasonMsg = finalReasonMsg;
                stopSource = finalSource;
                problems.push({ label: lMsg, reason: finalReasonMsg, source: finalSource });
                dropOwn(w.entry, `${lText}: ${finalReason}`, [], finalReasonMsg, finalSource);
                batchEnded = true;
                return;
              }
            }
          }

          // Step 6 (§14.6, §14.10 F4, D4): read 02 03 01 again after commits.
          if (wroteProfileCount > 0 && !(await checkProfileAfter(t, 'afterCommit'))) return;

          // Step 6b (DESIGN v6.50 §14.6.1 M4 / D50-2): after 02 03 01 came back unchanged, read 02 04 01 if keymap jobs were written.
          if (wroteKeymapCount > 0 && modeGuard.real !== null && device.modeReads === 'yes') {
            try {
              const afterMode = await t.getSystemMode();
              if (afterMode !== modeGuard.real) {
                modeGuard.after = afterMode;
                modeGuard.wrote = wroteKeymapCount;
              }
            } catch (err) {
              if (err instanceof GenericIdentityChangedError) {
                identityDrifted = true;
                throw err;
              }
              if (gen !== mine || !t.connected) {
                transportClosed = true;
                batchEnded = true;
                return;
              }
              // Not answered: values are read back and committed; idle check asks again.
            }
          }

          // Step 7 (§14.6, §14.11 WR15/C1, v6.50 D50-2): clear the batch's journal entries and reset timeout counts for succeeded kinds.
          for (const w of writtenOnCommit) {
            if (w.journalId !== null) genericHooks.journalRemove?.(w.journalId);
            settled.add(w.entry);
          }
          if (succeededKinds.size > 0) genericHooks.onBatchSuccess?.(succeededKinds);
        } finally {
          activeCapture = null;
          offPacket();
        }
      };
      await device.withTransport(async (t) => {
        runStarted = true;
        try {
          await runInside(t);
        } catch (err) {
          // Errors with their own handling below keep it; a lost connection ends as lost.
          if (err instanceof GenericIdentityChangedError || err instanceof WritesDeniedError) throw err;
          if (gen !== mine || !t.connected) {
            transportClosed = true;
            batchEnded = true;
            return;
          }
          // v6.35 (V34-R2): the stop runs here, while this function still holds the transport.
          endOnOwnError(t, err);
        }
      }, { exclusive: true });
    } catch (err) {
      if (err instanceof GenericIdentityChangedError) {
        identityDrifted = true;
      } else if (gen === mine) {
        if (err instanceof WritesDeniedError) {
          silentFailure = true;
          // v6.40 (V39-R1): localized E3 sentence, never the English client error with raw reason word.
          lock1Reason = deniedText(err.entry);
          lock1ReasonMsg = deniedDesc(err.entry);
          lastRejectReason.value = lock1Reason;
        } else {
          // withTransport's own refusal before the function ran (notConnected, the exclusive lock) keeps its text;
          // anything thrown after it started is ours (v6.35, V34-R2).
          const errMsg: StoredMessage = runStarted ? msg('sync.unexpected') : errorReasonDesc(err);
          const errText = formatMessage(errMsg);
          const src: DropSource = runStarted ? 'own' : 'other';
          if (runStarted) unexpectedDetail = messageOf(err);
          stopReason = errText;
          stopReasonMsg = errMsg;
          stopSource = src;
          for (const e of entries) {
            if (settled.has(e)) continue;
            const lMsg = labelDescOf(e.job);
            problems.push({ label: lMsg, reason: errMsg, source: src });
            dropOwn(e, `${formatMessage(lMsg)}: ${errText}`, dropped, errMsg, src);
          }
        }
        batchEnded = true;
      }
    }

    if (inFlight === entries) inFlight = [];
    if (gen !== mine || identityDrifted) {
      // Connection was reset (disconnect toast in device.ts:876, or closeAfterTimeouts protocolUnknown error screen, V31-1):
      // keep 'writing' entries untouched, settle nothing, and mark the batch as reported.
      const lostMsg = msg('sync.lost');
      const lostText = formatMessage(lostMsg);
      for (const e of entries) {
        if (settled.has(e)) continue;
        settled.add(e);
        try { e.job.onDrop?.(lostText); } catch { /* ignore */ }
        // v6.26 (V25-2) / v6.39: direct sync.lost loop bypasses drop(), so notify onJobDrop here.
        notifyJobDrop(labelDescOf(e.job), lostMsg, 'lost');
      }
      return fail(true, lostText, 'lost', lostMsg);
    }

    if (guard.moved !== null) {
      await device.profileChangedOnKeyboard(guard.moved, guard.count, guard.from);
      reported = true;
      if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
    } else if (guard.f4Profile !== null) {
      await device.profileChangedOnKeyboard(guard.f4Profile, 0, guard.from, stopReason ?? undefined);
      reported = true;
      if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
    }
    if (mode === 'edit' && guard.moved === null && guard.f4Profile === null) {
      if (modeGuard.stopMode !== null) {
        await device.followKeyboardMode(modeGuard.stopMode, 0, { quiet: true });
        reported = true;
        if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
      } else if (modeGuard.after !== null) {
        const stopped = boardOrSessionStop
          || (device.transport instanceof BaseTransport && device.transport.genericStopped !== null);
        if (stopped) {
          await device.followKeyboardMode(modeGuard.after, 0, { quiet: true });
          reported = true;
          if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
        } else {
          const modeName = modeNameDesc(modeGuard.after);
          const warnText = formatMessage(msg('sync.modeSwitchedWhileSaving', { mode: modeName, k: modeGuard.wrote }));
          const queuedKeymap = (key: string) => {
            const q = queued.get(key) ?? failed.get(key);
            return q !== undefined && (q.job.keymapMode !== undefined || key.startsWith('keymap:'));
          };
          let modeDropped = 0;
          for (let i = dropped.length - 1; i >= 0; i--) {
            const e = dropped[i].entry;
            if (e.job.keymapMode !== modeGuard.real || (e.job.profile !== undefined && e.job.profile !== guard.from)) continue;
            dropped.splice(i, 1);
            if (!queuedKeymap(e.job.key)) modeDropped++;
          }
          await device.followKeyboardMode(modeGuard.after, modeDropped, { message: warnText });
          reported = true;
          if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
        }
      } else if (modeGuard.moved !== null) {
        await device.followKeyboardMode(modeGuard.moved, modeGuard.count);
        reported = true;
        if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
      } else if (modeGuard.baselineMoved !== null) {
        await device.followKeyboardMode(modeGuard.baselineMoved, 0, { from: device.keyboardMode });
        reported = true;
        if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
      } else if (modeGuard.baselineMode !== null) {
        const seen = device.keyboardMode;
        if (modeGuard.baselineChanged) {
          await device.followKeyboardMode(modeGuard.baselineMode, 0, { from: seen });
          if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
        } else if (device.noteKeyboardMode(modeGuard.baselineMode)) {
          await device.followKeyboardMode(modeGuard.baselineMode, 0, { from: seen });
          if (gen !== mine) return fail(true, tr('sync.lost'), 'lost', msg('sync.lost'));
        }
      } else if (modeGuard.real !== null && device.keyboardMode === null) {
        device.noteKeyboardMode(modeGuard.real);
      }
    }

    if (batchEnded) {
      const closedWithoutStop = transportClosed && stopReason === null;
      const dropReasonMsg: StoredMessage = closedWithoutStop
        ? msg('sync.lost')
        : (stopReasonMsg ?? (lock1ReasonMsg ?? (lock1Reason !== null ? { raw: lock1Reason } : (problems[0]?.reason ?? msg('sync.error')))));
      const dropReason = formatMessage(dropReasonMsg);
      // C4A-R2 (v6.45b): a lock-1 refusal drops the unsettled jobs with its own E3 sentence, tagged 'own'.
      const dropSource: DropSource = closedWithoutStop
        ? 'lost'
        : (stopReason !== null ? stopSource : (lock1Reason !== null ? 'own' : (problems[0]?.source ?? 'other')));
      for (const e of entries) {
        if (settled.has(e)) continue;
        dropOwn(e, `${formatLabel(e.job)}: ${dropReason}`, [], dropReasonMsg, dropSource);
      }
      // F2 (§14.6): no retry, ever; drop any jobs queued while this batch ran (never onJobDrop — V25-2).
      if (timer) { clearTimeout(timer); timer = null; }
      for (const e of [...queued.values(), ...failed.values()]) {
        drop(e, `${formatLabel(e.job)}: ${dropReason}`, [], dropReasonMsg);
      }
      queued = new Map();
      failed = new Map();
      if (!silentFailure) {
        if (!boardOrSessionStop && dropped.length > 0) {
          reportDropped(dropped);
          reported = true;
        }
        const snapshot = [...problems];
        lastErrorDetailRaw.value = unexpectedDetail !== null
          ? { kind: 'msg', msg: { raw: unexpectedDetail } }
          : (snapshot.length ? problemsSource('detail', snapshot) : { kind: 'msg', msg: dropReasonMsg });
        lastErrorRaw.value = stopReasonMsg !== null
          ? { kind: 'msg', msg: stopReasonMsg }
          : (snapshot.length ? problemsSource('summary', snapshot) : { kind: 'msg', msg: dropReasonMsg });
        lastProblemRaw.value = lastErrorRaw.value;
      }
      state.value = 'saved';
      // v6.31–v6.32 (V30-3, V32-3): lock 1's refusal shows nothing, so it is reported only when the batch's own F4 / profile
      // toast fired; any other end is reported by its stop toast, drop toast or the disconnect toast.
      if (silentFailure) {
        return fail(reported, lock1Reason ?? tr('sync.error'), lock1Reason ? 'own' : 'other', lock1ReasonMsg ?? msg('sync.error'));
      }
      const endText = closedWithoutStop ? tr('sync.lost') : (lastError.value ?? dropReason);
      const endMsg: StoredMessage = closedWithoutStop ? msg('sync.lost') : (stopReasonMsg ?? dropReasonMsg);
      // C4A-R1 (v6.39): with no stop the end text is summarize(problems) (sync.failed, a shared phrase) or sync.error: 'other'.
      const endSource: DropSource = closedWithoutStop ? 'lost' : (stopReason !== null ? stopSource : 'other');
      return fail(reported || boardOrSessionStop || transportClosed, endText, endSource, endMsg);
    }

    if (dropped.length > 0) {
      reportDropped(dropped);
      reported = true;
    }
    if (problems.length) {
      const snapshot = [...problems];
      const summarySrc = problemsSource('summary', snapshot);
      lastErrorDetailRaw.value = problemsSource('detail', snapshot);
      lastErrorRaw.value = summarySrc;
      lastProblemRaw.value = summarySrc;
      state.value = queued.size ? 'pending' : 'saved';
      // C4A-R1 (v6.39): the end text is summarize(problems), a shared AE64 phrase, never an MKB-W sentence: 'other'.
      return fail(reported, lastError.value ?? summarize(snapshot), 'other');
    }

    if (mode === 'restore' && modeGuard.after !== null) {
      const whyMsg = msg('mkbw.restore.whyModeChanged', { mode: modeNameDesc(modeGuard.after) });
      return fail(false, formatMessage(whyMsg), 'otherMode', whyMsg);
    }

    lastErrorRaw.value = null;
    lastErrorDetailRaw.value = null;
    lastProblemRaw.value = null;
    state.value = queued.size ? 'pending' : 'saved';
    return true;
    } finally {
      try {
        genericHooks.onBatchEnd?.();
      } catch {
        // a store hook must never break batch teardown
      }
      genericBatchDepth--;
    }
  }

  /**
   * Serializes every non-queue generic writer (profile switch, rename, restore) on the same `running` slot as `flush()`
   * (DESIGN §14.6 v6.28–v6.29). Waits in a loop while `running` is set, then checks `gate()` with no `await` before taking
   * the slot; `running` always resolves `true` so a waiting `flush()` never throws this holder's error.
   */
  async function runGenericExclusive<T>(gate: () => string | null, fn: () => Promise<T>): Promise<T> {
    while (running) {
      const cur = running;
      await cur.then(() => undefined, () => undefined);
    }
    const refusal = gate();
    if (refusal !== null) throw new Error(refusal);
    let resolveMine!: (ok: boolean) => void;
    const mine = new Promise<boolean>((resolve) => { resolveMine = resolve; });
    running = mine;
    runningGeneric = true;
    try {
      return await fn();
    } finally {
      // v6.29 (kills MW6-54): clear `running` only while it still holds our own promise.
      if (running === mine) {
        running = null;
        runningGeneric = false;
      }
      resolveMine(true);
    }
  }

  /**
   * AE64 flush runner: runs every non-`last` job first, holding `last` jobs in `queued` (so pendingCount, reset,
   * dropProfile, dropQueued, hold and coalescing stay accurate across batches), then runs each `last` job in its own
   * `runBatch` only when nothing remains in `failed`, no hold is active, and the connection is unchanged.
   */
  async function runAe64Flush(entries: Entry[], outcome: BatchOutcome, startGen: number): Promise<boolean> {
    const normal = entries.filter((e) => !e.job.last);
    const deferred = entries.filter((e) => e.job.last);
    if (deferred.length === 0 || (normal.length === 0 && deferred.length === 1)) {
      return runBatch(entries, outcome);
    }
    const deferredKeys = new Set<string>();
    for (const e of deferred) {
      queued.set(e.job.key, e);
      deferredKeys.add(e.job.key);
    }
    const hasDeferred = () => [...deferredKeys].some((k) => queued.has(k));
    const moreWhileHeldBack = () => holds.value === 0 && hasDeferred();
    let allOk = true;
    const recordFail = (step: BatchOutcome) => {
      allOk = false;
      outcome.reported = step.reported;
      outcome.text = step.text;
      outcome.source = step.source;
      if (step.textMsg !== undefined) outcome.textMsg = step.textMsg;
    };
    const drainNormalQueued = async () => {
      while (gen === startGen && failed.size === 0 && holds.value === 0 && hasDeferred()) {
        const extra: Entry[] = [];
        for (const [k, e] of queued) {
          if (!e.job.last) {
            queued.delete(k);
            extra.push(e);
          }
        }
        if (!extra.length) break;
        if (timer) { clearTimeout(timer); timer = null; }
        state.value = 'writing';
        const stepOutcome: BatchOutcome = { reported: false, text: '', source: 'other' };
        if (!(await runBatch(extra, stepOutcome, moreWhileHeldBack))) recordFail(stepOutcome);
      }
    };
    if (normal.length > 0) {
      const stepOutcome: BatchOutcome = { reported: false, text: '', source: 'other' };
      if (!(await runBatch(normal, stepOutcome, moreWhileHeldBack))) recordFail(stepOutcome);
    }
    for (const key of deferredKeys) {
      await drainNormalQueued();
      if (gen !== startGen) {
        if (allOk) recordFail({ reported: true, text: tr('sync.lost'), source: 'lost' });
        break;
      }
      if (failed.size > 0) break;
      const entry = queued.get(key);
      if (!entry) continue;
      if (holds.value > 0) {
        if (allOk) recordFail({ reported: false, text: tr('sync.held'), source: 'other' });
        state.value = 'pending';
        break;
      }
      queued.delete(key);
      if (!queued.size && timer) { clearTimeout(timer); timer = null; }
      state.value = 'writing';
      const stepOutcome: BatchOutcome = { reported: false, text: '', source: 'other' };
      if (!(await runBatch([entry], stepOutcome, moreWhileHeldBack))) recordFail(stepOutcome);
    }
    if (gen === startGen && state.value === 'writing') {
      state.value = failed.size ? 'error' : queued.size ? 'pending' : 'saved';
    }
    return allOk;
  }

  /** The error a failed flush batch rejects with (§14.6 v6.32): reported failures as ReportedError, others plain. */
  function flushError(rec: FlushRecord): Error {
    return rec.reported ? new ReportedError(rec.text) : new Error(rec.text);
  }

  /**
   * Write everything queued now (also used before profile switches, updates and disconnects).
   * Rejects unless every pending edit — including ones from a batch that was already running — was saved.
   *
   * The contract (DESIGN §14.6 v6.32–v6.33). It first waits, looping, while `running` is set (any flush batch or slot
   * holder), each holder awaited with its rejection swallowed. Then, where "anything queued" means `queued` or `failed`
   * is not empty:
   *   1. under a hold, with anything queued: rejects with `sync.held`, plain;
   *   2. with no hold, with anything queued: writes it, and that write's result is the result;
   *   3. otherwise: the LAST flush batch it waited for decides: if it failed, rejects with that batch's own recorded
   *      failure (never the store's fields at wake-up); if it succeeded, or only slots were waited for, resolves.
   * A slot (`runGenericExclusive`) never counts. A reported failure rejects with `ReportedError`, any other with `Error`;
   * the batch's owner throws the same. A batch whose promise rejects (v6.34 V34-1) is reported by its owner: one error
   * toast (the S2F-3 guard's text, else `sync.unexpected`), lastError/lastProblem set, the pill off 'writing'.
   */
  async function flush(): Promise<void> {
    if (timer) { clearTimeout(timer); timer = null; }
    const enterGen = gen;
    // §14.6 v6.29 (V28-2, kills MW7-25): wait in a loop for `running` BEFORE checking `holds`, so callers awaiting
    // flush() for quiet wait for any active generic writer (switch, rename, restore); never start a batch under a hold.
    if (running) {
      let last: FlushRecord | null = null;
      while (running) {
        if (gen !== enterGen) break;
        const cur = running;
        // v6.33 (V32-R2): a holder that rejects never stops the loop; its record says it failed.
        await cur.then(() => undefined, () => undefined);
        const rec = flushRecords.get(cur);
        if (rec) last = rec;
      }
      // If reset() ran while waiting (connection changed), never touch or flush the new session's queue.
      if (gen !== enterGen) {
        if (last && !last.ok) throw flushError(last);
        return;
      }
      if (queued.size || failed.size) {
        if (holds.value > 0) throw new Error(tr('sync.held'));
        return flush();
      }
      // v6.32 (G-C2a-4, V32-2): the last flush batch waited for decides, under a hold too.
      if (last && !last.ok) throw flushError(last);
      return;
    }
    if (holds.value > 0) {
      if (queued.size || failed.size) throw new Error(tr('sync.held'));
      return;
    }
    if (!queued.size && !failed.size) return;
    const batch = new Map([...failed, ...queued]);
    failed = new Map();
    queued = new Map();
    state.value = 'writing';
    const isGeneric = useDeviceStore().support === 'generic';
    // v6.32–v6.33 (V32-2, V32-4, V32-R1, V32-R3): both runners fill `outcome` on every `false` end; the record is
    // filled when the batch settles so waiters read that batch's own outcome, never live store fields.
    const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };
    const rec: FlushRecord = { ok: false, reported: false, text: '' };
    const startGen = gen;
    const started = isGeneric
      ? useSyncStore().runGenericBatch([...batch.values()].map((e) => e.job), { outcome })
      : runAe64Flush([...batch.values()], outcome, startGen);
    // The record is filled inside the promise every waiter awaits, so it exists before any of them wakes.
    const mine = started.then(
      (ok) => {
        rec.ok = ok;
        if (!ok) {
          rec.reported = outcome.reported;
          rec.text = outcome.text || (lastError.value ?? lastRejectReason.value ?? tr('sync.lost'));
        }
        return ok;
      },
      (err: unknown) => {
        // v6.33–v6.34 (V32-R2, V34-1): a batch that rejects (the S2F-3 guard, an unexpected error) failed. The debounce
        // and retry() have no caller toast, so the owner reports it here: one error toast with the guard's own text or
        // sync.unexpected (a programming error's message stays in lastErrorDetail), and the pill leaves 'writing'.
        rec.ok = false;
        rec.reported = true;
        // v6.35 (V34-R1): after a reset the new session owns the store's state, texts and toasts; touch none of them.
        if (gen !== startGen) {
          rec.text = tr('sync.lost');
          return false;
        }
        const raw = messageOf(err);
        const textMsg = raw === tr('mkbw.contract.refused') ? msg('mkbw.contract.refused') : msg('sync.unexpected');
        const text = formatMessage(textMsg);
        rec.text = text;
        lastErrorRaw.value = { kind: 'msg', msg: textMsg };
        lastProblemRaw.value = lastErrorRaw.value;
        lastErrorDetailRaw.value = { kind: 'msg', msg: { raw } };
        // v6.35 nit: as runBatch's end, a retry left means 'error'.
        state.value = failed.size ? 'error' : queued.size ? 'pending' : 'saved';
        useToast().show(text, 'error');
        return false;
      },
    );
    flushRecords.set(mine, rec);
    running = mine;
    runningGeneric = isGeneric;
    try {
      await mine;
    } finally {
      // v6.29 (kills MW6-54): clear `running` only while it still holds our own promise.
      if (running === mine) {
        running = null;
        runningGeneric = false;
      }
    }
    if (gen === startGen) {
      // A held-back `last` job waiting behind a failed edit stays in `queued` with state 'error': do not loop rescheduling it.
      const onlyHeldLast = failed.size > 0 && queued.size > 0 && [...queued.values()].every((e) => e.job.last);
      if (onlyHeldLast) {
        if (timer) { clearTimeout(timer); timer = null; }
      } else if (queued.size && holds.value === 0) {
        schedule();
      }
    }
    if (!rec.ok) throw flushError(rec);
  }

  /**
   * Pause writing (edits keep queueing). Call after a successful flush(); the returned release resumes
   * and schedules whatever was queued meanwhile. Releasing twice is a no-op.
   */
  function hold(): () => void {
    holds.value++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holds.value--;
      if (holds.value === 0 && (queued.size || failed.size)) schedule();
    };
  }

  function retry(): Promise<void> {
    return flush().catch(() => undefined);
  }

  /** Unsaved jobs (queued, retrying or being written). */
  function pendingCount(): number {
    return queued.size + failed.size;
  }

  /** Drop everything (disconnect). Returns how many unsaved edits were lost, the unfinished ones of a running batch included. */
  function reset(): number {
    gen++;
    if (timer) clearTimeout(timer);
    timer = null;
    // v6.29 (MW6-54): clear the slot on reset ONLY for generic writers; AE64 keeps its pre-MKB-W behaviour
    // where a reconnect flush waits for an unwinding AE64 runBatch.
    if (runningGeneric) {
      running = null;
      runningGeneric = false;
    }
    const lost = [...queued.values(), ...failed.values()];
    // The running batch drops its own unfinished jobs once its transport call unwinds (see runBatch).
    const flying = inFlight.filter((e) => !inFlightSettled.has(e)).length;
    inFlight = [];
    queued = new Map();
    failed = new Map();
    // No drop toast or key flash: the disconnect path already reports the lost count.
    for (const e of lost) drop(e, tr('sync.lost'), []);
    state.value = 'saved';
    lastError.value = null;
    lastErrorDetail.value = null;
    lastProblem.value = null;
    lastRejectReason.value = null;
    return lost.length + flying;
  }

  /**
   * Drop, unwritten and without a toast, every queued or retrying job of `profile` (the keyboard left it by itself).
   * Returns how many were dropped.
   */
  function dropProfile(profile: number): number {
    const gone: Entry[] = [];
    for (const m of [queued, failed]) {
      for (const [k, e] of m) {
        if (e.job.profile !== profile) continue;
        m.delete(k);
        gone.push(e);
      }
    }
    const reason = tr('sync.keyboardChangedProfile');
    for (const e of gone) drop(e, `${formatLabel(e.job)}: ${reason}`, []);
    if (!queued.size && !failed.size) {
      if (timer) { clearTimeout(timer); timer = null; }
      if (state.value !== 'writing') state.value = 'saved';
    }
    return gone.length;
  }

  /** True when a job with `key` is queued or waiting to retry. */
  function hasPending(key: string): boolean {
    return queued.has(key) || failed.has(key);
  }

  /**
   * Drop, unwritten and without a toast, every queued or retrying keymap job (the keyboard switched system mode by itself).
   * Returns how many were dropped.
   */
  function dropKeymap(): number {
    const gone: Entry[] = [];
    for (const m of [queued, failed]) {
      for (const [k, e] of m) {
        if (e.job.keymapMode === undefined && !k.startsWith('keymap:')) continue;
        m.delete(k);
        gone.push(e);
      }
    }
    const curMode = useDeviceStore().keyboardMode;
    const reason = curMode === null
      ? tr('sync.error')
      : tr('device.keyboardMode', { mode: tr(curMode === 1 ? 'settings.systemModeMac' : 'settings.systemModeWin') });
    for (const e of gone) drop(e, `${formatLabel(e.job)}: ${reason}`, []);
    if (!queued.size && !failed.size) {
      if (timer) { clearTimeout(timer); timer = null; }
      if (state.value !== 'writing') state.value = 'saved';
    } else if (!failed.size && state.value === 'error') {
      if (holds.value === 0) schedule();
      else state.value = 'pending';
    }
    return gone.length;
  }

  /**
   * Drop queued/failed edits without bumping `gen` or cancelling the currently running batch (S2PB-2, §14.4.1).
   * Calls each dropped job's `onDrop(reason)` so pages show the keyboard's values again.
   */
  function dropQueued(reason: string): number {
    if (timer) { clearTimeout(timer); timer = null; }
    const gone = [...queued.values(), ...failed.values()];
    queued = new Map();
    failed = new Map();
    for (const e of gone) drop(e, `${formatLabel(e.job)}: ${reason}`, []);
    if (!running) state.value = 'saved';
    return gone.length;
  }

  /** Wait ONLY for the batch currently running; never starts a new batch for queued edits (S2PB-2, §14.4.1). */
  async function waitCurrentBatch(): Promise<void> {
    const cur = running;
    if (!cur) return;
    await cur.then(() => undefined, () => undefined);
  }

  /** A batch is being written. */
  function busy(): boolean {
    return running !== null;
  }

  return {
    state, held, lastError, lastErrorDetail, lastProblem, lastRejectReason, enqueue, flush, retry, reset, pendingCount, hasPending, hold, dropProfile, dropKeymap, busy,
    dropQueued, waitCurrentBatch, runGenericBatch, runGenericExclusive, setGenericHooks, enqueueRefusal, inFlightSnapshot,
  };
});
