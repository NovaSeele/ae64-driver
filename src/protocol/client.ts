// Shared implementation of the Ae64Transport API on top of a single `exchange(frame)` primitive.
// HidTransport (WebHID) and MockTransport (byte-level device emulator) only implement `exchange`,
// so every request — demo or real — goes through the same codecs, queue, safety checks and stats.

import type {
  AdvancedRecord, Ae64Transport, AxisDataType, AxisRow, Bytes, DeviceInfo, FeatureBitmap, KeyPos,
  LedRecord, LightingAreas, LightingBase, MacroAction, MacroMeta, PacketLogEntry, PaletteEntry,
  Performance, ProtocolVersion, SaveGroup, SupportLevel, SwitchKind, SwitchListFact, TransportIdentity, TransportStats,
} from './types';
import { SAVE_GROUP } from './types';
import {
  ALLOWED_BOARDS, AXIS_DATA_TYPE, CONFIG_USAGE, CONFIG_USAGE_PAGE, FAMILY, FIRMWARE_FAMILY, LED_MATRIX_COLS, LED_MATRIX_ROWS,
  LED_RECORDS_PER_PACKET, LED_STRIP_COUNT, PRODUCT_ID_MAX, PRODUCT_ID_PRO, REPORT_LENGTH, REQUEST_TIMEOUT_MS, VENDOR_ID,
  WRITE_DENYLIST,
} from './constants';
import type { WriteDenyEntry } from './constants';
import * as c from './codec';
import { checkFirmwareFrame, checkFrame, checkGamepadFrame, checkPerformanceWrite, isWriteCommand, UnsafeCommandError } from './safety';
import type { CheckFrameOptions, FwStep, GamepadStaging } from './safety';
import {
  checkGenericWrite, checkSwitchTarget, clearProfileFacts, createGenericFacts, denylistMatch, isAppliedAtOnce, kindOf,
  readAddressOf, readReplyEchoes, saveGroupOfWrite, writeAddressOf,
} from './genericWrite';
import type {
  ArmedSwitch, GenericFacts, GenericWriteMode, RestoreSource, SwitchTargetOptions, WriteKind,
} from './genericWrite';
import { classify, isAe64 } from './classify';
import { FW_CHUNK, checkFile, chunks, isFwBoard, parseHeader, serialReadable } from './firmware';
import type { FwCheck, KnownFw } from './firmware';
import * as gp from './gamepad';
import type { GamepadInfo, GamepadUsbState } from './gamepad';
import { t } from '../i18n/vi';

type RawPacketListener = (dir: 'out' | 'in', bytes: Uint8Array, note?: string) => void;

/**
 * The payloads of the writes a backup restore sends, built here only: the setters below send exactly these, and the restore
 * checks each one with checkFrame (and the travel guard) before its first write (WX3 W-08). Building one throws when a value
 * does not fit its field (e.g. rgbSleep above 65535).
 */
export const restoreFrames = {
  keycode: (pos: KeyPos, keycode: number, layer: number): number[] =>
    [FAMILY.LAYOUT, 0x04, layer, pos.row, pos.col, ...c.le16(keycode, 'keycode')],
  performance: (pos: KeyPos, p: Performance): number[] => c.encodePerformance(pos, p),
  systemMode: (mode: number): number[] => [FAMILY.GLOBAL, 0x04, 0x02, mode],
  rgbSleep: (minutes: number): number[] => [FAMILY.GLOBAL, 0x0d, 0x00, ...c.le16(minutes, 'minutes')],
  shakeOptimization: (on: boolean): number[] => [FAMILY.GLOBAL, 0x10, 0x00, on ? 1 : 0],
} as const;

export class TransportTimeoutError extends Error {
  readonly cmd: string;
  constructor(command: number[]) {
    const cmd = command.slice(0, 2).map((b) => b.toString(16).padStart(2, '0')).join(':');
    super(t('error.transportTimeout', { cmd }));
    this.name = 'TransportTimeoutError';
    this.cmd = cmd;
  }
}

export class WriteNotAllowedError extends Error {
  constructor() {
    super(t('error.boardNotAllowed'));
    this.name = 'WriteNotAllowedError';
  }
}

/** Thrown on generic connections when a `02 03 01`, `02 03 03 p`, or `02 0D 01` reply does not echo its address (DESIGN §14.7 WR10). */
export class NoEchoError extends Error {
  constructor(readonly command: readonly number[], readonly reply: readonly number[]) {
    const cmdHex = command.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
    super(`Reply to ${cmdHex} did not echo its address`);
    this.name = 'NoEchoError';
  }
}

/** Thrown by generic write/restore grants when `WRITE_DENYLIST` matches (DESIGN MKB §14.15 KS1). */
export class WritesDeniedError extends Error {
  constructor(readonly entry: WriteDenyEntry) {
    super(`Generic writes denied (${entry.reason}, since ${entry.since})`);
    this.name = 'WritesDeniedError';
  }
}

/**
 * Thrown on a generic connection when a later `01 02` (board ID or run mode) or `01 01` (major.minor)
 * disagrees with the classification read captured by `setSupport('generic')` (DESIGN MKB §14.15 KS3b–KS3f).
 * Ends any grant and marks the transport so all later grants and requests throw this error without closing it
 * (the store closes with `error.protocolUnknown`).
 */
export class GenericIdentityChangedError extends Error {
  constructor(readonly kind: 'board' | 'runMode' | 'protocol', readonly detail: string) {
    super(`Generic connection identity changed (${kind}): ${detail}`);
    this.name = 'GenericIdentityChangedError';
  }
}

/**
 * Thrown on a generic connection when a non-commit write frame is sent outside an active `runGenericBatch` job
 * (no send-path check installed; DESIGN v6.19 §14.6 S2F-6).
 * Carries the plain S2F-3 user text as `message`, with the frame and reason in `detail` only.
 */
export class GenericWriteOutsideJobError extends Error {
  readonly detail: string;
  constructor(payload: readonly number[]) {
    super(t('mkbw.contract.refused'));
    this.name = 'GenericWriteOutsideJobError';
    const isProfileName = payload[0] === FAMILY.GLOBAL && payload[1] === 0x03 && payload[2] === 0x04;
    let frameText: string;
    if (isProfileName) {
      let end = Math.min(payload.length, 36);
      while (end > 4 && payload[end - 1] === 0) end--;
      const len = Math.max(0, end - 4);
      const hdr = payload.slice(0, 4).map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
      frameText = `${hdr} <name:${len}B>`;
    } else {
      let end = payload.length;
      while (end > 4 && payload[end - 1] === 0) end--;
      frameText = payload.slice(0, end).map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
    }
    this.detail = `generic write frame [${frameText}] refused: no active job check installed`;
  }
}

export interface GenericVerifyRead {
  readonly address: string;
  readonly group: SaveGroup;
}

interface GenericGrant {
  readonly mode: GenericWriteMode;
  readonly features: ReadonlySet<WriteKind>;
  /** For restore grants only: exact allowed frames, each at most once. */
  readonly phaseFrames?: readonly Uint8Array[];
  readonly usedPhaseIndices?: Set<number>;
  /** For `'restoreLocal'` only: lifts §14.8 policy limits, never hard bounds. */
  readonly source?: RestoreSource;
  /** For `'edit'` grants only: at most one armed switch target (SWL-2). */
  armedSwitch?: {
    readonly target: ArmedSwitch;
    readonly opts?: SwitchTargetOptions;
    used: boolean;
  } | null;
  /** Edit grants only: armed write addresses awaiting a read-back that matches the target (H-1b). */
  readonly switchSent?: Map<string, ArmedSwitch>;
  /** Commit gate: pending write addresses awaiting an echoed read + `ackReadBack`. */
  readonly pending: Map<string, { group: SaveGroup; readEchoed: boolean }>;
  /** Commit gate (restore grants only, DESIGN v6.48n N1): pre-declared verify-only read addresses awaiting a fresh echoed read + `ackVerifiedRead`. */
  readonly verifyReads?: Map<string, { group: SaveGroup; readEchoed: boolean }>;
  /** Commit gate: save groups with an acknowledged write or verified read since their last commit. */
  readonly ackedGroups: Set<number>;
}

const GENERIC_COMMIT_GROUPS: ReadonlySet<number> = new Set([
  SAVE_GROUP.PERFORMANCE, SAVE_GROUP.LIGHTING, SAVE_GROUP.LAYOUT, SAVE_GROUP.ADVANCED,
]);

/** Canonical key for WR1b address-failure entries: every byte as two lowercase hex digits, single-space separated (DESIGN §14.7 S1-6). */
export function addressFailureKey(address: readonly number[]): string {
  return address.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
}

function bytesEqual(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Zero-padded 64-byte report. Rejects firmware-family packets and anything not on the safety allow-list. */
export function frameOf(payload: number[], opts?: CheckFrameOptions): Uint8Array {
  if (payload[0] === FIRMWARE_FAMILY) throw new Error(t('error.firmwareBlocked'));
  checkFrame(payload, opts);
  if (payload.length > REPORT_LENGTH) throw new RangeError(t('error.hidLength', { max: REPORT_LENGTH }));
  const frame = new Uint8Array(REPORT_LENGTH);
  payload.forEach((b, i) => { frame[i] = c.byte(b, `byte ${i}`); });
  return frame;
}

/** Max LEDs addressable by `05 03` pages 0–8 (safety.ts: 9 × 15 = 135; DESIGN MKB §10.2). */
const MAX_STRIP_LEDS = 9 * LED_RECORDS_PER_PACKET;

/** Number of LED records for a lighting area: AE64 kinds keep 6×21 / 38; generic uses `02 08 00` shapes (DESIGN MKB §10.2). */
export function ledCount(area: number, opts?: { support?: SupportLevel; areas?: LightingAreas | null }): number {
  if (opts?.support === 'generic') {
    const shape = opts.areas?.shapes.find((s) => s.id === area);
    if (!shape) return 0;
    if (shape.rows === 1) return shape.cols > MAX_STRIP_LEDS ? 0 : shape.cols;
    if (shape.rows > LED_MATRIX_ROWS || shape.cols > LED_MATRIX_COLS) return 0;
    return shape.rows * LED_MATRIX_COLS;
  }
  return area === 0 ? LED_MATRIX_ROWS * LED_MATRIX_COLS : LED_STRIP_COUNT;
}

/**
 * Request parameters the firmware echoes back at the same offsets (the decoders read data after them).
 * A reply only answers a request when these bytes match too, so a late reply to an earlier read
 * (e.g. Q's performance record after Q timed out) is never taken as the answer for another key.
 */
const ECHOED: readonly { prefix: readonly [number, number]; at: readonly number[] }[] = [
  { prefix: [0x03, 0x01], at: [2, 3] }, // layer, row
  { prefix: [0x03, 0x03], at: [2, 3, 4] }, // layer, row, col
  { prefix: [0x04, 0x01], at: [2, 3] }, // row, col
  { prefix: [0x04, 0x03], at: [2, 3] }, // axis data type, row
  { prefix: [0x05, 0x01], at: [2, 3] }, // area, kind
  { prefix: [0x05, 0x03], at: [2, 3] }, // area, LED page
  { prefix: [0x06, 0x01], at: [2, 3] }, // row, col
  { prefix: [0x07, 0x01], at: [2] }, // macro id
  { prefix: [0x07, 0x03], at: [2, 3] }, // macro id, page
];

/** True when `reply` answers `request`: same family/command and, for the reads above, the same echoed parameters. */
export function replyMatches(request: ArrayLike<number>, reply: ArrayLike<number>): boolean {
  // AGP1: the stock firmware's `10 FF`, or the same command, sequence and magic.
  if (request[0] === gp.GP_FAMILY) return gp.agp1ReplyMatches(request, reply);
  if (reply[0] !== request[0] || reply[1] !== request[1]) return false;
  const rule = ECHOED.find((r) => r.prefix[0] === request[0] && r.prefix[1] === request[1]);
  return !rule || rule.at.every((i) => reply[i] === request[i]);
}

/** 02 06 00 (enter) / 02 06 01 (leave calibration): the only writes allowed while calibration is locked. */
const isCalibrationControl = (p: readonly number[]): boolean => p[0] === FAMILY.GLOBAL && p[1] === 0x06 && (p[2] === 0x00 || p[2] === 0x01);

export abstract class BaseTransport implements Ae64Transport {
  abstract readonly kind: 'hid' | 'mock';
  abstract readonly productName: string;
  abstract readonly productId?: number;
  abstract get connected(): boolean;

  /**
   * Default AE64 identity for pre-MKB test subclasses (`MODE === 'test'` only; DESIGN MKB §3.1).
   * Outside tests this throws so a transport that forgets its override fails closed before sending any frame.
   */
  get identity(): TransportIdentity {
    if (import.meta.env.MODE !== 'test') {
      throw new Error('BaseTransport subclass must override identity');
    }
    return {
      vendorId: VENDOR_ID,
      productId: this.productId === PRODUCT_ID_PRO ? PRODUCT_ID_PRO : PRODUCT_ID_MAX,
      productName: this.productName,
      collections: [{ usagePage: CONFIG_USAGE_PAGE, usage: CONFIG_USAGE, inputReports: [], outputReports: [] }],
    };
  }

  #lastInfo: DeviceInfo | null = null;
  #support: SupportLevel | undefined = undefined;
  private lightingAreas: LightingAreas | null = null;
  /** Transport-owned facts collected only by typed reads on this connection (DESIGN §14.13 WR1, WR8). */
  #facts: GenericFacts = createGenericFacts();
  /** Classification board ID (`01 02`) and protocol (`01 01`) captured by `setSupport('generic')` (KS3, KS3b, KS3c). */
  #classifiedBoardIdHex: string | null = null;
  #classifiedProtocol: ProtocolVersion | null = null;
  /** Set once a later generic `01 02` or `01 01` disagrees with the classification read (KS3d–KS3f). */
  #identityChanged: GenericIdentityChangedError | null = null;
  /** Active generic write or restore grant (DESIGN §14.13 lock 1 + commit gate). */
  #grant: GenericGrant | null = null;
  /** Sticky stop reason for normal generic writes on this transport instance. */
  #genericStopped: string | null = null;
  /** Failed WR1b address-echo checks on this generic connection (DESIGN §14.7 S1-3b). Entries are never removed. */
  readonly #addressFailures = new Set<string>();

  /**
   * Connection support level (DESIGN MKB §3.3):
   * - AE64 identity: derived from the latest `01 02` (undefined before the first `01 02`).
   * - Non-AE64 identity: undefined until `setSupport('generic')` is called once after G4.
   */
  get support(): SupportLevel | undefined {
    if (isAe64(this.identity)) {
      if (!this.#lastInfo) return undefined;
      const cls = classify(this.identity, this.#lastInfo);
      return cls.ok ? cls.support : undefined;
    }
    return this.#support;
  }

  /** Marks a non-AE64 connection as `'generic'` once after G4 (DESIGN MKB §3.3). Throws on an AE64 identity or a second call. */
  setSupport(support: 'generic'): void {
    if (isAe64(this.identity)) throw new Error('support is derived for an AE64 identity');
    if (this.#support !== undefined) throw new Error('support is already set for this connection');
    if (support !== 'generic') throw new Error(`unsupported support level: ${String(support)}`);
    this.#support = support;
    // Snapshot the classification 01 02 / 01 01 reads so lock 1 and generic facts never follow a later read (KS3, KS3b, KS3c).
    this.#classifiedBoardIdHex = this.#lastInfo ? this.#lastInfo.boardIdHex.toLowerCase() : null;
    this.#classifiedProtocol = this.protocol ? { ...this.protocol } : null;
    this.#facts.protocol = this.#classifiedProtocol ? { ...this.#classifiedProtocol } : null;
  }

  /** Per-connection LED count for `area` (DESIGN MKB §10.2). */
  ledCount(area: number): number {
    return ledCount(area, { support: this.support, areas: this.lightingAreas });
  }

  /**
   * Frame-checking options for this connection:
   * - generic with an active grant: `{ rows: 'generic', allow }` (DESIGN §14.13 lock 2);
   * - generic without a grant: `{ readOnly: true, rows: 'generic' }`;
   * - any other non-AE64 identity (pre-G4 gates, non-AE64 1CA6 devices/bootloaders): `{ readOnly: true }`;
   * - AE64 identity: `undefined`.
   */
  protected frameOptions(): CheckFrameOptions | undefined {
    if (this.support === 'generic') {
      if (this.#grant) return { rows: 'generic', allow: (p) => this.checkGenericAllow(p) };
      return { readOnly: true, rows: 'generic' };
    }
    if (!isAe64(this.identity)) return { readOnly: true };
    return undefined;
  }

  /** Reason generic writes were stopped for this transport's life, or null. */
  get genericStopped(): string | null {
    return this.#genericStopped;
  }

  /** True while this generic transport has an active write or restore grant. */
  get hasGenericGrant(): boolean {
    return this.#grant !== null;
  }

  /** True while this generic edit grant holds an unused armed switch target on a live connection (SWL-2). */
  get switchArmed(): boolean {
    if (!this.connected) {
      if (this.#grant) this.#grant.armedSwitch = null;
      return false;
    }
    const armed = this.#grant?.armedSwitch;
    return Boolean(armed && !armed.used);
  }

  /** Read-only set of WR1b fact reads whose reply failed the address-echo check on generic (DESIGN §14.7 S1-3b). */
  get addressFailures(): ReadonlySet<string> {
    return new Set(this.#addressFailures);
  }

  /** True when the WR1b fact read for `address` (the read's own bytes) failed its address-echo check (DESIGN §14.7 S1-6). */
  hasAddressFailure(address: readonly number[]): boolean {
    return this.#addressFailures.has(addressFailureKey(address));
  }

  /** Read-only snapshot of keycodes seen in `03 01`, `03 03`, and `03 06` replies on this generic connection (W3). */
  seenCodesSnapshot(): ReadonlySet<number> {
    return new Set(this.#facts.seenCodes);
  }

  /** Read-only snapshot of profile indices whose `02 03 03 p` name was read with its echo on this generic connection (DESIGN §14.3 S4). */
  profileNamesSnapshot(): ReadonlySet<number> {
    return new Set(this.#facts.profileNames.keys());
  }

  /** Read-only snapshot of the latest `06 01` record per key cell of the active profile on this generic connection. */
  advancedSnapshot(): ReadonlyMap<string, AdvancedRecord> {
    return new Map(this.#facts.advanced);
  }

  /** True once a later generic `01 02` or `01 01` disagrees with the classification read; always false on AE64/demo (DESIGN §14.15 KS3d–KS3g). */
  get identityChanged(): boolean {
    return this.#identityChanged !== null;
  }

  /** Per-job pre-send guard set by the generic batch runner (DESIGN v6.16 §14.6 S2F-2). */
  #beforeGenericSend: ((payload: readonly number[]) => void) | null = null;

  /** Registers or clears a pre-send guard checked inside `request()` for generic writes before any frame leaves the transport. */
  setGenericBeforeSend(hook: ((payload: readonly number[]) => void) | null): void {
    this.#beforeGenericSend = hook;
  }

  private assertCanGrantGeneric(): void {
    if (this.support !== 'generic') throw new Error('generic write grants are only allowed on generic connections');
    const denied = denylistMatch(
      WRITE_DENYLIST,
      { boardIdHex: this.#classifiedBoardIdHex, protocol: this.#classifiedProtocol },
      import.meta.env.MODE,
    );
    if (denied) throw new WritesDeniedError(denied);
    if (this.#identityChanged) throw this.#identityChanged;
  }

  /** Grants normal generic edits for `features` (DESIGN §14.13 lock 1). Refused on AE64, when denylisted, or after a stop. */
  grantGenericWrites(features: Iterable<WriteKind>): void {
    this.assertCanGrantGeneric();
    if (this.#genericStopped !== null) throw new WriteNotAllowedError();
    this.#grant = {
      mode: 'edit',
      switchSent: new Map(),
      features: new Set(features),
      pending: new Map(),
      ackedGroups: new Set(),
    };
  }

  /**
   * Grants a single restore phase (DESIGN §14.13 lock 1). Only frames byte-equal to one of `phaseFrames`
   * (each at most once) plus commits allowed by the commit gate may pass. Allowed even after `stopGenericWrites`.
   */
  grantGenericRestore(
    kinds: Iterable<WriteKind>,
    phaseFrames: readonly (readonly number[] | Uint8Array)[],
    mode: 'restoreLocal' | 'restoreFile',
    source?: RestoreSource,
    verifyReads?: readonly GenericVerifyRead[],
  ): void {
    this.assertCanGrantGeneric();
    const verifyMap = new Map<string, { group: SaveGroup; readEchoed: boolean }>();
    if (verifyReads) {
      for (const { address, group } of verifyReads) {
        if (GENERIC_COMMIT_GROUPS.has(group)) {
          verifyMap.set(address, { group, readEchoed: false });
        }
      }
    }
    this.#grant = {
      mode,
      features: new Set(kinds),
      phaseFrames: phaseFrames.map((f) => Uint8Array.from(f)),
      usedPhaseIndices: new Set(),
      source: mode === 'restoreLocal' ? source : undefined,
      pending: new Map(),
      verifyReads: verifyMap,
      ackedGroups: new Set(),
    };
  }

  /** Permanently stops normal generic writes for the life of this transport and terminates any active grant. */
  stopGenericWrites(reason: string): void {
    if (this.support !== 'generic') throw new Error('generic write grants are only allowed on generic connections');
    this.#genericStopped = reason;
    this.#grant = null;
  }

  /** Ends the active generic write or restore grant (end of a restore phase, or when the grant conditions no longer hold). */
  endGenericWrites(): void {
    if (this.support !== 'generic') throw new Error('generic write grants are only allowed on generic connections');
    this.#grant = null;
  }

  /**
   * Arms one switch R/c target inside the active generic edit grant (SWL-2).
   * Throws unless support is `'generic'`, connected, no identity change, not stopped, an edit grant with `'perf'`
   * is active, and `checkSwitchTarget` passes. Clears any earlier target first (even on refusal) and copies inputs defensively.
   */
  armSwitchTarget(target: ArmedSwitch, opts?: SwitchTargetOptions): void {
    if (this.support !== 'generic') throw new Error('armSwitchTarget is only allowed on generic connections');
    this.disarmSwitchTarget(); // H-2: a refused target leaves nothing armed
    if (!this.connected) throw new Error(t('error.notConnected'));
    if (this.#identityChanged) throw this.#identityChanged;
    if (this.#genericStopped !== null) throw new WriteNotAllowedError();
    const grant = this.#grant;
    if (!grant || grant.mode !== 'edit') throw new Error('armSwitchTarget requires an active generic edit grant');
    if (!grant.features.has('perf')) throw new Error("armSwitchTarget requires 'perf' in the edit grant");
    const targetCopy: ArmedSwitch = {
      profile: target.profile,
      row: target.row,
      col: target.col,
      axisV2Id: target.axisV2Id,
      rangeUm: target.rangeUm,
      coefficient: target.coefficient,
      origin: target.origin,
    };
    const optsCopy: SwitchTargetOptions | undefined = opts
      ? {
          ...(opts.firsts
            ? {
                firsts: new Map(
                  Array.from(opts.firsts.entries(), ([k, v]) => [
                    k,
                    { axisV2Id: v.axisV2Id, rangeUm: v.rangeUm, coefficient: v.coefficient },
                  ]),
                ),
              }
            : {}),
          ...(opts.knownRows
            ? {
                knownRows: opts.knownRows.map((r) => ({
                  id: r.id,
                  rangeMax: r.rangeMax,
                  coefficient: r.coefficient,
                })),
              }
            : {}),
          ...(opts.witness && opts.witness.first && opts.witness.wrote
            ? {
                witness: {
                  row: opts.witness.row,
                  col: opts.witness.col,
                  first: {
                    axisV2Id: opts.witness.first.axisV2Id,
                    rangeUm: opts.witness.first.rangeUm,
                    coefficient: opts.witness.first.coefficient,
                  },
                  wrote: {
                    rangeUm: opts.witness.wrote.rangeUm,
                    coefficient: opts.witness.wrote.coefficient,
                  },
                },
              }
            : {}),
        }
      : undefined;
    const why = checkSwitchTarget(targetCopy, this.#facts, optsCopy);
    if (why) throw new Error(why);
    grant.armedSwitch = { target: targetCopy, opts: optsCopy, used: false };
  }

  /** Clears any armed switch target on the active grant. Never throws. */
  disarmSwitchTarget(): void {
    if (this.#grant) this.#grant.armedSwitch = null;
  }

  /**
   * Acknowledges a read-back for `address` (canonical hex address string or read-back payload) in the commit gate (WR2).
   * Accepted only if this transport sent a read of that address after the last write to it and received an echoed reply.
   */
  ackReadBack(address: string | readonly number[]): void {
    if (this.support !== 'generic' || !this.#grant) {
      throw new Error('ackReadBack requires an active generic write grant');
    }
    const key = typeof address === 'string' ? address : readAddressOf(address);
    if (!key) throw new Error('invalid read-back address');
    const entry = this.#grant.pending.get(key);
    if (!entry) throw new Error(`no pending write for address ${key}`);
    if (!entry.readEchoed) throw new Error(`no echoed read-back received for address ${key} since its last write`);
    // H-1b: refuse to commit an armed switch write unless the read-back on that profile matches the written triple.
    const want = this.#grant.switchSent?.get(key);
    if (want) {
      const ck = `${want.row},${want.col}`;
      const got = this.#facts.perf.get(ck);
      if (
        this.#facts.activeProfile !== want.profile
        || !got
        || got.axisV2Id !== want.axisV2Id
        || got.axisRangeMax !== want.rangeUm
        || got.axisCoefficient !== want.coefficient
      ) {
        throw new Error(`the key at ${ck} does not hold the switch that was written`);
      }
      this.#grant.switchSent!.delete(key);
    }
    this.#grant.pending.delete(key);
    this.#grant.ackedGroups.add(entry.group);
  }

  /**
   * Acknowledges a pre-declared read-only verify read in a restore grant's commit gate (DESIGN v6.48n N1).
   * Accepted only in a restore grant (never `edit`), for a declared `(address, group)`, after a fresh read of that
   * address echoed in this grant. `grant.pending` must still be empty before `02 02 g` is allowed.
   */
  ackVerifiedRead(address: string | readonly number[], group: SaveGroup): void {
    if (this.support !== 'generic' || !this.#grant) {
      throw new Error('ackVerifiedRead requires an active generic restore grant');
    }
    if (this.#grant.mode === 'edit' || !this.#grant.verifyReads) {
      throw new Error('ackVerifiedRead is only allowed in a restore grant');
    }
    if (!GENERIC_COMMIT_GROUPS.has(group)) {
      throw new Error(`invalid commit group ${group}`);
    }
    const key = typeof address === 'string' ? address : readAddressOf(address);
    if (!key) throw new Error('invalid read-back address');
    const entry = this.#grant.verifyReads.get(key);
    if (!entry || entry.group !== group) {
      throw new Error(`no declared verify read for address ${key} in group ${group}`);
    }
    if (!entry.readEchoed) {
      throw new Error(`no echoed verify read received for address ${key} in this grant`);
    }
    this.#grant.verifyReads.delete(key);
    this.#grant.ackedGroups.add(group);
  }

  /** Finds an unused matching restore-phase frame index for `payload`, or -1. */
  private findUnusedPhaseFrame(grant: GenericGrant, payload: readonly number[]): number {
    if (!grant.phaseFrames || !grant.usedPhaseIndices) return -1;
    for (let i = 0; i < grant.phaseFrames.length; i++) {
      if (!grant.usedPhaseIndices.has(i) && bytesEqual(grant.phaseFrames[i], payload)) return i;
    }
    return -1;
  }

  /** Lock 1 generic write gate (DESIGN §14.13). */
  protected canSendGenericWrite(payload: readonly number[]): boolean {
    if (this.support !== 'generic') return false;
    const grant = this.#grant;
    if (!grant) return false;
    if (grant.mode === 'edit' && this.#genericStopped !== null) return false;
    const kind = kindOf(payload);
    if (kind === null) return false;
    if (kind === 'commit') return GENERIC_COMMIT_GROUPS.has(payload[2]);
    if (!grant.features.has(kind)) return false;
    if (grant.phaseFrames) return this.findUnusedPhaseFrame(grant, payload) >= 0;
    return true;
  }

  /** Lock 2 generic write + commit-gate validator (DESIGN §14.7 S2F-R1, §14.8, §14.13). */
  private checkGenericAllow(payload: readonly number[]): string | null {
    const grant = this.#grant;
    if (!grant) return 'write command on a read-only path';
    const armed = grant.mode === 'edit' ? (grant.armedSwitch ?? null) : null;
    const why = checkGenericWrite(
      payload,
      this.#facts,
      grant.features,
      grant.mode,
      grant.source,
      this.#addressFailures,
      armed,
    );
    if (why) return why;
    if (kindOf(payload) === 'commit') {
      const group = payload[2];
      if (grant.pending.size > 0) {
        return `commit group ${group} refused while ${grant.pending.size} write(s) await read-back`;
      }
      if (!grant.ackedGroups.has(group)) {
        return `commit group ${group} refused: no acknowledged write for group ${group} since its last commit`;
      }
    }
    return null;
  }

  readonly stats: TransportStats = { lastLatencyMs: 0, avgLatencyMs: 0, requests: 0, timeouts: 0 };
  /** Set by getDeviceInfo(): writes are refused until the board ID is in ALLOWED_BOARDS. */
  boardAllowed = false;
  /**
   * True from the moment `02 06 00` is sent until `02 06 01` was acknowledged: while the keyboard is in
   * calibration mode every write except "stop calibration" is refused (history shortcuts, profile switch,
   * sync retries, restores…), whichever store sends it.
   */
  private calibrationLock = false;

  private queue: Promise<unknown> = Promise.resolve();
  private readonly disconnectListeners = new Set<() => void>();
  private readonly packetListeners = new Set<RawPacketListener>();

  /** Send one frame and resolve with the reply whose bytes 0–1 match; reject with TransportTimeoutError on timeout. */
  protected abstract exchange(frame: Uint8Array, timeoutMs: number): Promise<Bytes>;
  abstract close(): Promise<void>;

  onDisconnect(cb: () => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  onPacket(cb: (e: PacketLogEntry) => void): () => void {
    return this.onPacketRaw((dir, bytes, note) => cb({ t: Date.now(), dir, bytes: Array.from(bytes), note }));
  }

  onPacketRaw(cb: RawPacketListener): () => void {
    this.packetListeners.add(cb);
    return () => this.packetListeners.delete(cb);
  }

  protected emitDisconnect(): void {
    this.disarmSwitchTarget();
    for (const cb of [...this.disconnectListeners]) cb();
  }

  private log(dir: 'out' | 'in', bytes: Uint8Array, note?: string): void {
    if (!this.packetListeners.size) return;
    for (const cb of this.packetListeners) cb(dir, bytes, note);
  }

  /** Serialised request: one in flight at a time, replies matched on bytes 0–1. */
  protected request(payload: number[], timeoutMs = REQUEST_TIMEOUT_MS): Promise<Bytes> {
    const run = async (): Promise<Bytes> => {
      if (!this.connected) {
        this.disarmSwitchTarget();
        throw new Error(t('error.notConnected'));
      }
      // KS3e/KS3f a: a generic transport marked after identity drift sends nothing more (01 02 included), stats untouched.
      if (this.#identityChanged) throw this.#identityChanged;
      // A keyboard not running its app (bootloader, or told to restart into it) only ever gets `01 02` (DESIGN FW §3.5).
      if ((this.#runModeSeen !== null || this.#leftApp) && !(payload[0] === FAMILY.DEVICE && payload[1] === 0x02)) {
        throw new UnsafeCommandError(payload, `the keyboard is not running its app (run mode ${this.#runModeSeen ?? 'restarting'}): only 01 02 is sent`);
      }
      if (payload[0] === gp.GP_FAMILY) {
        if (this.support !== 'ae64') throw new UnsafeCommandError(payload, 'family 10 only on an AE64 connection');
        const why = checkGamepadFrame(payload, { boardIdHex: this.boardIdHex, caps: this.gamepad?.caps ?? null, staging: this.gamepadStaging });
        if (why) throw new UnsafeCommandError(payload, why);
      }
      if (!this.boardAllowed && isWriteCommand(payload) && !this.canSendGenericWrite(payload)) {
        throw new WriteNotAllowedError();
      }
      if (this.calibrationLock && isWriteCommand(payload) && !isCalibrationControl(payload)) {
        throw new UnsafeCommandError(payload, 'the keyboard is calibrating; only "stop calibration" may be sent');
      }
      const frame = frameOf(payload, this.frameOptions());
      if (this.support === 'generic' && isWriteCommand(payload)) {
        if (this.#beforeGenericSend) {
          this.#beforeGenericSend(payload);
        } else if (kindOf(payload) !== 'commit') {
          throw new GenericWriteOutsideJobError(payload);
        }
      }
      if (this.support === 'generic' && payload[0] === FAMILY.GLOBAL && payload[1] === 0x03 && payload[2] === 0x02) {
        // WR8b: a sent 02 03 02 may switch the board even if it times out; drop per-profile facts and clear activeProfile before sending.
        clearProfileFacts(this.#facts);
        this.#facts.activeProfile = null;
        this.disarmSwitchTarget();
      }
      const grant = this.support === 'generic' ? this.#grant : null;
      if (grant && isWriteCommand(payload)) {
        const k = kindOf(payload);
        if (grant.phaseFrames && k !== null && k !== 'commit') {
          const idx = this.findUnusedPhaseFrame(grant, payload);
          if (idx >= 0) grant.usedPhaseIndices!.add(idx);
        }
        if (grant.mode === 'edit' && grant.armedSwitch && !grant.armedSwitch.used && k === 'perf') {
          const cur = this.#facts.perf.get(`${payload[2]},${payload[3]}`);
          if (
            cur
            && (
              c.read16(payload, 21) !== cur.axisV2Id
              || c.read16(payload, 23) !== cur.axisRangeMax
              || c.read16(payload, 25) !== cur.axisCoefficient
            )
          ) {
            grant.armedSwitch.used = true;
            const ck = `${payload[2]},${payload[3]}`;
            const addr = writeAddressOf(payload);
            if (addr) grant.switchSent?.set(addr, grant.armedSwitch.target);
            // H-1a: key state is unknown until its next echoed 04 01 (seenNormalReleases stays intact).
            this.#facts.perf.delete(ck);
          }
        }
        if (k !== null && k !== 'commit' && !isAppliedAtOnce(payload)) {
          const addr = writeAddressOf(payload);
          const group = saveGroupOfWrite(payload);
          if (addr && group !== null) {
            grant.pending.set(addr, { group, readEchoed: false });
            // DESIGN v6.48n N1 pin (1): a write to an address voids any earlier verify read for that address.
            const vr = grant.verifyReads?.get(addr);
            if (vr) vr.readEchoed = false;
          }
        }
      }
      this.log('out', frame);
      const t0 = performance.now();
      let reply: Bytes;
      try {
        reply = await this.exchange(frame, timeoutMs);
      } catch (err) {
        if (err instanceof TransportTimeoutError) this.stats.timeouts++;
        this.log('in', new Uint8Array(0), err instanceof Error ? err.message : String(err));
        throw err;
      }
      const ms = performance.now() - t0;
      const s = this.stats;
      s.requests++;
      s.lastLatencyMs = ms;
      s.avgLatencyMs = s.requests === 1 ? ms : s.avgLatencyMs * 0.95 + ms * 0.05;
      this.log('in', reply);
      if (this.support === 'generic' && payload[0] === FAMILY.PERFORMANCE && payload[1] === 0x01) {
        const curGrant = this.#grant;
        const at = curGrant?.armedSwitch?.target;
        if (
          at
          && (
            (at.row === payload[2] && at.col === payload[3])
            || (reply.length >= 4 && reply[0] === FAMILY.PERFORMANCE && reply[1] === 0x01 && at.row === reply[2] && at.col === reply[3])
          )
        ) {
          curGrant!.armedSwitch = null;
        }
      }
      if (this.support === 'generic' && grant) {
        if (payload[0] === FAMILY.GLOBAL && payload[1] === 0x02) {
          grant.ackedGroups.delete(payload[2]);
        } else if (!isWriteCommand(payload)) {
          const readAddr = readAddressOf(payload);
          if (readAddr && readReplyEchoes(payload, reply)) {
            if (grant.pending.has(readAddr)) {
              grant.pending.get(readAddr)!.readEchoed = true;
            }
            if (grant.verifyReads?.has(readAddr)) {
              grant.verifyReads.get(readAddr)!.readEchoed = true;
            }
          }
        }
      }
      return reply;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private write(payload: number[]): Promise<Bytes> {
    if (this.#identityChanged) return Promise.reject(this.#identityChanged);
    if (!this.boardAllowed && !this.canSendGenericWrite(payload)) return Promise.reject(new WriteNotAllowedError());
    return this.request(payload);
  }

  /** Diagnostics only. Family 08 is always refused; on a non-allowed board only family 01 reads pass. */
  raw(payload: number[], timeoutMs?: number): Promise<Bytes> {
    if (this.#identityChanged) return Promise.reject(this.#identityChanged);
    if (!this.boardAllowed && payload[0] !== FAMILY.DEVICE) return Promise.reject(new WriteNotAllowedError());
    try {
      checkFrame(payload, { readOnly: true });
    } catch (err) {
      return Promise.reject(err);
    }
    return this.request(payload, timeoutMs);
  }

  // ------------------------------------------------------------------ 01 device

  /** Last protocol version read on this connection; gates performance mode 2 in the write guard. */
  private protocol: ProtocolVersion | null = null;

  async getProtocolVersion(): Promise<ProtocolVersion> {
    const ver = c.decodeProtocolVersion(await this.request([FAMILY.DEVICE, 0x01]));
    if (this.support === 'generic') {
      // KS3c/KS3d: compare before storing; a later 01 01 whose major.minor differs ends the grant, marks the transport, and throws without closing.
      if (this.#classifiedProtocol !== null && (ver.main !== this.#classifiedProtocol.main || ver.sub !== this.#classifiedProtocol.sub)) {
        const err = new GenericIdentityChangedError(
          'protocol',
          `${this.#classifiedProtocol.main}.${this.#classifiedProtocol.sub} → ${ver.main}.${ver.sub}`,
        );
        this.#identityChanged = err;
        this.#grant = null;
        throw err;
      }
      return ver;
    }
    this.protocol = ver;
    this.#facts.protocol = { ...ver };
    return this.protocol;
  }

  /** Board id read by getDeviceInfo(), lowercase: selects the switch catalog in the performance write guard. */
  private boardIdHex: string | undefined;

  /** `timeoutMs`: a firmware probe waits FW_PROBE_TIMEOUT_MS (or 3 s for the check after `08 01`). */
  async getDeviceInfo(timeoutMs?: number): Promise<DeviceInfo> {
    const info = c.decodeDeviceInfo(await this.request([FAMILY.DEVICE, 0x02], timeoutMs));
    if (this.support === 'generic') {
      // KS3b/KS3d/KS3e: compare right after decode before storing anything; on mismatch end grant, mark transport, throw without closing.
      const boardLower = info.boardIdHex.toLowerCase();
      if (info.runMode !== 0) {
        const err = new GenericIdentityChangedError('runMode', `runMode ${info.runMode}`);
        this.#identityChanged = err;
        this.#grant = null;
        throw err;
      }
      if (this.#classifiedBoardIdHex !== null && boardLower !== this.#classifiedBoardIdHex) {
        const err = new GenericIdentityChangedError('board', `${this.#classifiedBoardIdHex} → ${boardLower}`);
        this.#identityChanged = err;
        this.#grant = null;
        throw err;
      }
      return info;
    }
    this.#lastInfo = info;
    if (info.runMode !== 0) this.#runModeSeen = info.runMode;
    if (isAe64(this.identity)) this.boardAllowed = ALLOWED_BOARDS.includes(info.boardIdHex);
    this.boardIdHex = info.boardIdHex.toLowerCase();
    return info;
  }

  async getFeatures(): Promise<FeatureBitmap> {
    return c.decodeFeatures(await this.request([FAMILY.DEVICE, 0x03]));
  }

  // ------------------------------------------------------------------ 02 global

  async commit(group: SaveGroup): Promise<void> {
    await this.write([FAMILY.GLOBAL, 0x02, group]);
  }

  async getProfileCount(): Promise<number> {
    const d = await this.request([FAMILY.GLOBAL, 0x03, 0x00]);
    const count = d[3];
    if (this.support === 'generic') {
      if (d[0] === FAMILY.GLOBAL && d[1] === 0x03 && d[2] === 0x00) this.#facts.profileCount = count;
      else this.#addressFailures.add(addressFailureKey([FAMILY.GLOBAL, 0x03, 0x00]));
    }
    return count;
  }

  async getActiveProfile(): Promise<number> {
    const req = [FAMILY.GLOBAL, 0x03, 0x01];
    const d = await this.request(req);
    if (this.support === 'generic') {
      if (d[0] !== FAMILY.GLOBAL || d[1] !== 0x03 || d[2] !== 0x01) {
        this.#addressFailures.add(addressFailureKey(req));
        throw new NoEchoError(req, Array.from(d.slice(0, 4)));
      }
      const active = d[3];
      if (this.#facts.activeProfile !== null && this.#facts.activeProfile !== active) {
        clearProfileFacts(this.#facts);
        this.disarmSwitchTarget();
      }
      this.#facts.activeProfile = active;
      return active;
    }
    return d[3];
  }

  async setActiveProfile(index: number): Promise<number> {
    return (await this.write([FAMILY.GLOBAL, 0x03, 0x02, index]))[3];
  }

  async getProfileName(index: number): Promise<string> {
    const req = [FAMILY.GLOBAL, 0x03, 0x03, index];
    const d = await this.request(req);
    if (this.support === 'generic' && (d[0] !== FAMILY.GLOBAL || d[1] !== 0x03 || d[2] !== 0x03 || d[3] !== index)) {
      this.#addressFailures.add(addressFailureKey(req));
      throw new NoEchoError(req, Array.from(d.slice(0, 4)));
    }
    const name = c.decodeProfileName(d);
    if (this.support === 'generic') this.#facts.profileNames.set(index, name);
    return name;
  }

  async setProfileName(index: number, name: string): Promise<void> {
    await this.write([FAMILY.GLOBAL, 0x03, 0x04, index, ...c.encodeProfileName(name)]);
  }

  async getSystemMode(): Promise<number> {
    const req = [FAMILY.GLOBAL, 0x04, 0x01];
    const d = await this.request(req);
    if (this.support === 'generic' && (d.length < 4 || d[0] !== FAMILY.GLOBAL || d[1] !== 0x04 || d[2] !== 0x01)) {
      throw new NoEchoError(req, Array.from(d.slice(0, 4)));
    }
    return d[3];
  }

  async setSystemMode(mode: number): Promise<void> {
    await this.write(restoreFrames.systemMode(mode));
  }

  async getPollingRates(): Promise<number[]> {
    return c.decodeByteList(await this.request([FAMILY.GLOBAL, 0x05, 0x00]));
  }

  async getPollingRate(): Promise<number> {
    return (await this.request([FAMILY.GLOBAL, 0x05, 0x01]))[3];
  }

  async setPollingRate(value: number): Promise<void> {
    await this.write([FAMILY.GLOBAL, 0x05, 0x02, value]);
  }

  async startCalibration(): Promise<void> {
    // Locked before sending: if the reply is lost the keyboard may still have entered calibration.
    this.calibrationLock = true;
    await this.write([FAMILY.GLOBAL, 0x06, 0x00]);
  }

  /** Stays locked if this fails: the keyboard may still be calibrating (reconnecting clears it). */
  async stopCalibration(): Promise<void> {
    await this.write([FAMILY.GLOBAL, 0x06, 0x01]);
    this.calibrationLock = false;
  }

  get calibrationLocked(): boolean {
    return this.calibrationLock;
  }

  /**
   * W-12: the keyboard may be calibrating from an earlier page. Writes are refused (but "stop calibration") until a stop is
   * answered, as after `02 06 00`. Sends nothing.
   */
  lockCalibration(): void {
    this.calibrationLock = true;
  }

  /** Read-only `02 07 00` switch list probe. Missing echo or short reply resolves as `unknown` (never throws or marks addressFailures). */
  async readSwitchList(timeoutMs?: number): Promise<SwitchListFact> {
    let d: Bytes;
    try {
      d = await this.request([FAMILY.GLOBAL, 0x07, 0x00], timeoutMs);
    } catch (err) {
      if (this.support === 'generic') this.#facts.switchKind = 'unknown';
      throw err;
    }
    let end = d.length;
    while (end > 4 && d[end - 1] === 0) end--;
    const hex = Array.from(d.slice(0, end), (b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
    if (d.length < 4 || d[0] !== FAMILY.GLOBAL || d[1] !== 0x07 || d[2] !== 0x00) {
      if (this.support === 'generic') this.#facts.switchKind = 'unknown';
      return { kind: 'unknown', count: null, hex };
    }
    const count = d[3];
    const kind: SwitchKind = count === 0 ? 'free' : 'fixed';
    if (this.support === 'generic') this.#facts.switchKind = kind;
    return { kind, count, hex };
  }

  async getLightingAreas(): Promise<LightingAreas> {
    const d = await this.request([FAMILY.GLOBAL, 0x08, 0x00]);
    this.lightingAreas = c.decodeLightingAreas(d);
    if (this.support === 'generic') {
      if (d[0] === FAMILY.GLOBAL && d[1] === 0x08 && d[2] === 0x00) {
        this.#facts.lightingAreas = {
          ...this.lightingAreas,
          areas: this.lightingAreas.areas.map((a) => ({ ...a })),
          shapes: this.lightingAreas.shapes.map((s) => ({ ...s })),
          raw: [...this.lightingAreas.raw],
        };
      } else {
        this.#addressFailures.add(addressFailureKey([FAMILY.GLOBAL, 0x08, 0x00]));
      }
    }
    return this.lightingAreas;
  }

  async getRtPrecision(): Promise<number> {
    const d = await this.request([FAMILY.GLOBAL, 0x0c, 0x00]);
    const stepUm = d[3];
    if (this.support === 'generic') {
      if (d[0] === FAMILY.GLOBAL && d[1] === 0x0c && d[2] === 0x00) this.#facts.stepUm = stepUm;
      else this.#addressFailures.add(addressFailureKey([FAMILY.GLOBAL, 0x0c, 0x00]));
    }
    return stepUm / 1000;
  }

  async getRgbSleep(): Promise<number> {
    const req = [FAMILY.GLOBAL, 0x0d, 0x01];
    const d = await this.request(req);
    if (this.support === 'generic' && (d[0] !== FAMILY.GLOBAL || d[1] !== 0x0d || d[2] !== 0x01)) {
      this.#addressFailures.add(addressFailureKey(req));
      throw new NoEchoError(req, Array.from(d.slice(0, 4)));
    }
    const minutes = c.read16(d, 3);
    if (this.support === 'generic') this.#facts.rgbSleep = minutes;
    return minutes;
  }

  async setRgbSleep(minutes: number): Promise<void> {
    await this.write(restoreFrames.rgbSleep(minutes));
  }

  async getMacroSpace(): Promise<{ count: number; capacity: number }> {
    const d = await this.request([FAMILY.GLOBAL, 0x0e, 0x00]);
    return { count: d[3], capacity: c.read16(d, 4) };
  }

  async getShakeOptimization(): Promise<boolean> {
    return (await this.request([FAMILY.GLOBAL, 0x10, 0x01]))[3] === 1;
  }

  async setShakeOptimization(on: boolean): Promise<void> {
    await this.write(restoreFrames.shakeOptimization(on));
  }

  // ------------------------------------------------------------------ 03 layout

  async getLayoutStyle(row: number): Promise<{ y: number; x: number; ratio: number }[]> {
    const d = await this.request([FAMILY.LAYOUT, 0x05, row]);
    const entries = c.decodeLayoutStyle(d);
    if (this.support === 'generic') {
      if (d[0] === FAMILY.LAYOUT && d[1] === 0x05 && d[2] === row) {
        this.#facts.layoutRowsRead.add(row);
        const limit = Math.min(entries.length, LED_MATRIX_COLS);
        for (let col = 0; col < limit; col++) {
          const key = `${row},${col}`;
          if (entries[col].ratio !== 0) this.#facts.keyCells.add(key);
          else this.#facts.keyCells.delete(key);
        }
      } else {
        this.#addressFailures.add(addressFailureKey([FAMILY.LAYOUT, 0x05, row]));
      }
    }
    return entries;
  }

  async getKeymapRow(layer: number, row: number): Promise<number[]> {
    const codes = c.decodeKeycodeRow(await this.request([FAMILY.LAYOUT, 0x01, layer, row]));
    if (this.support === 'generic') {
      this.#facts.keymapLayersRead.add(layer);
      const limit = Math.min(codes.length, LED_MATRIX_COLS);
      for (let col = 0; col < limit; col++) {
        this.#facts.keymap.set(`${layer},${row},${col}`, codes[col]);
        this.#facts.seenCodes.add(codes[col]);
      }
    }
    return codes;
  }

  async getKeycode(pos: KeyPos, layer: number): Promise<number> {
    const code = c.read16(await this.request([FAMILY.LAYOUT, 0x03, layer, pos.row, pos.col]), 5);
    if (this.support === 'generic') {
      this.#facts.keymap.set(`${layer},${pos.row},${pos.col}`, code);
      this.#facts.seenCodes.add(code);
    }
    return code;
  }

  async setKeycode(pos: KeyPos, keycode: number, layer: number): Promise<void> {
    await this.write(restoreFrames.keycode(pos, keycode, layer));
  }

  async getDefaultKeymapRow(system: number, layer: number, row: number): Promise<number[]> {
    const x = ((system & 15) << 4) | (layer & 15);
    const d = await this.request([FAMILY.LAYOUT, 0x06, x, row]);
    const codes = c.decodeKeycodeRow(d);
    if (this.support === 'generic') {
      if (d[0] === FAMILY.LAYOUT && d[1] === 0x06 && d[2] === x && d[3] === row) {
        const limit = Math.min(codes.length, LED_MATRIX_COLS);
        for (let col = 0; col < limit; col++) this.#facts.seenCodes.add(codes[col]);
      } else {
        this.#addressFailures.add(addressFailureKey([FAMILY.LAYOUT, 0x06, x, row]));
      }
    }
    return codes;
  }

  // ------------------------------------------------------------------ 04 performance

  /** Performance records read from each key during this connection (newest last), for the write guard. */
  private readonly perfSeen = new Map<string, Performance[]>();

  async getPerformance(pos: KeyPos): Promise<Performance> {
    const d = await this.request([FAMILY.PERFORMANCE, 0x01, pos.row, pos.col]);
    // Never record another key's sensor fields as this key's (they feed the write guard below).
    if (d[2] !== pos.row || d[3] !== pos.col) throw new Error(`performance reply for ${d[2]},${d[3]} does not match key ${pos.row},${pos.col}`);
    const p = c.decodePerformance(d);
    if (this.support === 'generic') {
      const ck = `${pos.row},${pos.col}`;
      this.#facts.perf.set(ck, { ...p });
      let seen = this.#facts.seenNormalReleases.get(ck);
      if (!seen) {
        seen = new Set();
        this.#facts.seenNormalReleases.set(ck, seen);
      }
      seen.add(c.mmToUm(p.normalRelease));
    } else {
      const k = `${pos.row}:${pos.col}`;
      const seen = this.perfSeen.get(k) ?? [];
      seen.push({ ...p });
      // Keep the first read of this connection plus the 7 newest: the key's original record (e.g. its switch before a
      // switch change) stays restorable by undo however many reads follow.
      if (seen.length > 8) seen.splice(1, seen.length - 8);
      this.perfSeen.set(k, seen);
    }
    return p;
  }

  /** Refused unless the key was read first and the sensor fields stay as the device reported them. */
  async setPerformance(pos: KeyPos, p: Performance): Promise<void> {
    const payload = restoreFrames.performance(pos, p);
    if (this.support !== 'generic') {
      const why = checkPerformanceWrite(p, this.perfSeen.get(`${pos.row}:${pos.col}`) ?? [], {
        intervalRt: c.supportsIntervalRt(this.protocol),
        boardIdHex: isAe64(this.identity) ? this.boardIdHex : undefined,
      });
      if (why) throw new UnsafeCommandError(payload, why);
    }
    await this.write(payload);
  }

  async getAxisData(type: AxisDataType, row: number): Promise<AxisRow> {
    const r = c.decodeAxisRow(await this.request([FAMILY.PERFORMANCE, 0x03, AXIS_DATA_TYPE[type], row]));
    // A stray reply for another matrix or row must never be shown (or calibrated against) as this one.
    if (r.type !== AXIS_DATA_TYPE[type] || r.row !== row) {
      throw new Error(`axis data reply for type ${r.type} row ${r.row}, expected type ${AXIS_DATA_TYPE[type]} row ${row}`);
    }
    return r;
  }

  // ------------------------------------------------------------------ 05 lighting

  async getLightingBase(area: number): Promise<LightingBase> {
    const base = c.decodeLightingBase(await this.request([FAMILY.LIGHTING, 0x01, area, 0x00]));
    if (this.support === 'generic') {
      this.#facts.lightBase.set(area, { ...base });
      if (base.openMode !== 0) this.#facts.openModes.set(area, base.openMode);
    }
    return base;
  }

  async setLightingBase(base: LightingBase): Promise<void> {
    await this.write(c.encodeLightingBase(base));
  }

  async getPalette(area: number): Promise<PaletteEntry[]> {
    const pal = c.decodePalette(await this.request([FAMILY.LIGHTING, 0x01, area, 0x01]));
    if (this.support === 'generic') {
      this.#facts.palette.set(area, pal.map((e) => ({ ...e })));
    }
    return pal;
  }

  async setPalette(area: number, colors: PaletteEntry[]): Promise<void> {
    await this.write(c.encodePalette(area, colors));
  }

  async readLedMatrix(area: number, pages?: readonly number[]): Promise<LedRecord[]> {
    const n = this.ledCount(area);
    if (pages) {
      // Only these packets (the live preview reads the ones that hold LEDs): the full length, holes where not read.
      const out: LedRecord[] = new Array(n);
      for (const p of pages) {
        if (!(p >= 0 && p * LED_RECORDS_PER_PACKET < n)) continue;
        const recs = c.decodeColors(await this.request([FAMILY.LIGHTING, 0x03, area, p]));
        if (this.support === 'generic') this.#facts.ledPages.set(`${area},${p}`, recs.map((r) => ({ ...r })));
        for (let i = 0; i < recs.length && p * LED_RECORDS_PER_PACKET + i < n; i++) out[p * LED_RECORDS_PER_PACKET + i] = recs[i];
      }
      return out;
    }
    const out: LedRecord[] = [];
    for (let p = 0; p * LED_RECORDS_PER_PACKET < n; p++) {
      const recs = c.decodeColors(await this.request([FAMILY.LIGHTING, 0x03, area, p]));
      if (this.support === 'generic') this.#facts.ledPages.set(`${area},${p}`, recs.map((r) => ({ ...r })));
      out.push(...recs);
    }
    return out.slice(0, n);
  }

  async writeLedMatrix(area: number, leds: LedRecord[]): Promise<void> {
    const n = this.ledCount(area);
    for (let p = 0; p * LED_RECORDS_PER_PACKET < n; p++) {
      const slice = leds.slice(p * LED_RECORDS_PER_PACKET, Math.min(n, (p + 1) * LED_RECORDS_PER_PACKET));
      await this.write([FAMILY.LIGHTING, 0x04, area, p, ...c.encodeColors(slice)]);
    }
  }

  /** Write a single `05 04` LED page through the same write path and Lock 1 / Lock 2 checks as `writeLedMatrix` (DESIGN §14.12). */
  async writeLedPage(area: number, page: number, leds: readonly LedRecord[]): Promise<void> {
    await this.write([FAMILY.LIGHTING, 0x04, area, page, ...c.encodeColors(Array.from(leds))]);
  }

  // ------------------------------------------------------------------ 06 advanced

  async getAdvanced(pos: KeyPos): Promise<AdvancedRecord> {
    const rec = c.decodeAdvanced(await this.request([FAMILY.ADVANCED, 0x01, pos.row, pos.col, 0x00]));
    if (this.support === 'generic') {
      this.#facts.advanced.set(`${pos.row},${pos.col}`, structuredClone(rec));
    }
    return rec;
  }

  async clearAdvanced(pos: KeyPos): Promise<void> {
    await this.write(c.encodeClearAdvanced(pos));
  }

  async setDks(a: { pos: KeyPos; keycodes: number[]; travels: number[]; dbs: [number, number] }): Promise<AdvancedRecord> {
    return c.decodeAdvanced(await this.write(c.encodeDks(a)));
  }

  async setMpt(a: { pos: KeyPos; keycodes: number[]; depths: number[] }): Promise<AdvancedRecord> {
    return c.decodeAdvanced(await this.write(c.encodeMpt(a)));
  }

  async setSocdPair(a: { first: KeyPos; second: KeyPos; keycodes: [number, number]; delay: number; mode: 0 | 1 | 2 | 3 }): Promise<[AdvancedRecord, AdvancedRecord]> {
    const [p1, p2] = c.encodeSocdPair(a);
    const r1 = c.decodeAdvanced(await this.write(p1));
    const r2 = c.decodeAdvanced(await this.write(p2));
    return [r1, r2];
  }

  async setRappySnappyPair(a: { first: KeyPos; second: KeyPos; keycodes: [number, number]; delay: number }): Promise<[AdvancedRecord, AdvancedRecord]> {
    const [p1, p2] = c.encodeRappySnappyPair(a);
    const r1 = c.decodeAdvanced(await this.write(p1));
    const r2 = c.decodeAdvanced(await this.write(p2));
    return [r1, r2];
  }

  // ------------------------------------------------------------------ 07 macro

  async getMacroMeta(id: number): Promise<MacroMeta> {
    return c.decodeMacroMeta(await this.request([FAMILY.MACRO, 0x01, id]));
  }

  async setMacroMeta(m: MacroMeta): Promise<void> {
    await this.write(c.encodeMacroMeta(m));
  }

  async readMacroActions(id: number, count: number): Promise<MacroAction[]> {
    const out: MacroAction[] = [];
    for (let p = 0; p < c.macroPageCount(count); p++) {
      out.push(...c.decodeMacroPage(await this.request([FAMILY.MACRO, 0x03, id, p])));
    }
    return out.slice(0, count);
  }

  async writeMacroActions(id: number, actions: MacroAction[]): Promise<void> {
    for (const page of c.encodeMacroPages(id, actions)) await this.write(page);
  }

  // ------------------------------------------------------------------ 10 gamepad (AGP1, experimental AE64 Pro XInput firmware)
  // Every frame passes checkGamepadFrame (safety.ts) in request(): AE64 Pro only, INFO first, WRITE/COMMIT only for this
  // connection's BEGIN, COMMIT only for a complete, valid block whose output the firmware offers.

  /** INFO that confirmed the gamepad firmware on this connection; null before, or for stock / unknown firmware. */
  private gamepad: GamepadInfo | null = null;
  /** The upload this connection started with BEGIN, until COMMIT or ABORT was sent. */
  private gamepadStaging: GamepadStaging | null = null;
  private gamepadSeq = 0;

  /** One AGP1 request; the data of an OK reply. Throws GamepadUnsupportedError for `10 FF`, GamepadStatusError for a refusal. */
  private async agp1(cmd: number, data: number[] = []): Promise<number[]> {
    this.gamepadSeq = (this.gamepadSeq + 1) & 0xff;
    const payload = gp.encodeFrame(cmd, this.gamepadSeq, data);
    const reply = gp.decodeReply(payload, await this.request(payload));
    if (reply.stock) throw new gp.GamepadUnsupportedError();
    if (reply.status !== gp.GP_STATUS.OK) throw new gp.GamepadStatusError(reply.status, cmd);
    return reply.data;
  }

  /** INFO. Null when the keyboard runs stock firmware (`10 FF`) or firmware this app does not know; GamepadNewerError for a newer AGP1 version. Clears any upload. */
  async gamepadInfo(): Promise<GamepadInfo | null> {
    this.gamepad = null;
    this.gamepadStaging = null;
    let data: number[];
    try {
      data = await this.agp1(gp.GP_CMD.INFO);
    } catch (err) {
      if (err instanceof gp.GamepadUnsupportedError) return null;
      throw err;
    }
    this.gamepad = gp.decodeInfo(data);
    if (!this.gamepad) {
      const newer = gp.newerInfo(data);
      if (newer) throw new gp.GamepadNewerError(newer.version, newer.caps);
    }
    return this.gamepad;
  }

  async gamepadRead(revision: number, offset: number, count: number): Promise<number[]> {
    return gp.decodeReadReply(await this.agp1(gp.GP_CMD.READ, gp.readData(revision, offset, count)), revision, offset, count);
  }

  async gamepadBegin(revision: number, crc: number, token: readonly number[]): Promise<void> {
    this.gamepadStaging = null;
    await this.agp1(gp.GP_CMD.BEGIN, gp.beginData(revision, crc, token));
    const block = new Uint8Array(gp.GP_CONFIG_BYTES);
    this.gamepadStaging = { token: [...token], crc: crc >>> 0, revision: revision >>> 0, block, received: new Uint8Array(gp.GP_CONFIG_BYTES) };
  }

  async gamepadWrite(token: readonly number[], offset: number, chunk: readonly number[]): Promise<void> {
    await this.agp1(gp.GP_CMD.WRITE, gp.writeData(token, offset, chunk));
    const st = this.gamepadStaging;
    if (!st) return;
    st.block.set(chunk, offset);
    st.received.fill(1, offset, offset + chunk.length);
  }

  /** COMMIT: the new revision, or null when the reply does not confirm it (revision + 1, 5 bytes). Ends the upload either way. */
  async gamepadCommit(token: readonly number[], crc: number, revision: number): Promise<{ revision: number; persistent: boolean } | null> {
    try {
      return gp.decodeCommitReply(await this.agp1(gp.GP_CMD.COMMIT, gp.commitData(token, crc, revision)), revision);
    } finally {
      this.gamepadStaging = null;
    }
  }

  async gamepadAbort(token: readonly number[]): Promise<void> {
    try {
      await this.agp1(gp.GP_CMD.ABORT, gp.abortData(token));
    } finally {
      this.gamepadStaging = null;
    }
  }

  async gamepadUsbStatus(): Promise<GamepadUsbState> {
    return gp.decodeUsbState(await this.agp1(gp.GP_CMD.USB_STATUS));
  }

  /** USB_SET: the state the keyboard answered (a queued change is not verified until it reconnects). */
  async gamepadUsbSet(enabled: boolean, revision: number): Promise<GamepadUsbState> {
    return gp.decodeUsbState(await this.agp1(gp.GP_CMD.USB_SET, gp.usbSetData(enabled, revision)));
  }

  // ------------------------------------------------------------------ 08 firmware (DESIGN FW §3.5)
  // Family 08 is built only below (#fwFrame) and sent only through #fwRequest, after checkFirmwareFrame, for a session this
  // module opened (the ticket's state is in `fwSessions`, never handed out). frameOf / checkFrame / raw() refuse 08 always.

  /** Run mode other than 0 read by `01 02` on this connection (sticky); null while the keyboard ran its app. */
  #runModeSeen: number | null = null;
  /** `08 01` was sent here: the keyboard is (or may be) restarting into its bootloader. Only `01 02` from now on. */
  #leftApp = false;

  /** Run mode other than 0 that `01 02` reported on this connection, or null. */
  get runModeSeen(): number | null {
    return this.#runModeSeen;
  }

  /**
   * Opens a firmware session on this connection (the keyboard running its app). Copies `bytes`, checks the copy, then reads a
   * fresh `01 02`: run mode 0, a board of FW_BOARDS (AE64 Pro or Max) equal to the file's, a readable serial. Never takes a check, board or serial
   * from outside. Throws FirmwareSessionError (nothing of family 08 was sent).
   */
  async beginFirmwareSession(bytes: Uint8Array, opts: { officialOnly?: boolean } = {}): Promise<FwTicket> {
    const copy = Uint8Array.from(bytes);
    const fileBoard = parseHeader(copy).board;
    if (!isFwBoard(fileBoard)) throw new FirmwareSessionError('file');
    const pre = checkFile(copy, fileBoard);
    if (!pre.ok) throw new FirmwareSessionError('file');
    if (opts.officialOnly && pre.known?.kind !== 'official') throw new FirmwareSessionError('official');
    const info = await this.getDeviceInfo();
    if (info.runMode !== 0) throw new FirmwareSessionError('mode');
    if (!isFwBoard(info.boardId) || info.boardId !== pre.header.board) throw new FirmwareSessionError('board', info.boardId);
    if (!serialReadable(info.serialHex)) throw new FirmwareSessionError('serial');
    const check = checkFile(copy, info.boardId);
    if (!check.ok) throw new FirmwareSessionError('file');
    const cls = classify(this.identity, info);
    if (!cls.ok || cls.support !== 'ae64') throw new FirmwareSessionError('kind');
    return newSession({
      bytes: copy, check, board: info.boardId, serialHex: info.serialHex, appSerialHex: info.serialHex, step: 'open', app: this, boot: null,
      rescue: false, support: cls.support,
    });
  }

  /**
   * Rescue (DESIGN FW §3.6): a session on this connection, a keyboard already in its bootloader. Like beginFirmwareSession but
   * run mode 255 and a readable board; the session starts attached. `officialOnly` (only ever narrows) also needs an official
   * build of KNOWN_FW. The bootloader's serial, when it reports one, is the session's. `appSerialHex`: the serial the keyboard
   * reported from its app, when a session on the app led here (W-06: its bootloader may report another one). It is accepted
   * only for the keyboard back in its app (fwFind), never to choose a bootloader.
   */
  async beginRescueSession(bytes: Uint8Array, opts: { officialOnly?: boolean; appSerialHex?: string | null } = {}): Promise<FwTicket> {
    const copy = Uint8Array.from(bytes);
    const info = await this.getDeviceInfo();
    if (info.runMode !== 255) throw new FirmwareSessionError('mode');
    if (!isFwBoard(info.boardId)) throw new FirmwareSessionError('board', info.boardId);
    const check = checkFile(copy, info.boardId);
    if (!check.ok) throw new FirmwareSessionError('file');
    if (opts.officialOnly && check.known?.kind !== 'official') throw new FirmwareSessionError('official');
    const cls = classify(this.identity, info);
    if (!cls.ok || cls.support !== 'rescue') throw new FirmwareSessionError('kind');
    const serial = serialReadable(info.serialHex) ? info.serialHex : null;
    const appSerialHex = opts.appSerialHex && serialReadable(opts.appSerialHex) ? opts.appSerialHex : serial;
    return newSession({
      bytes: copy, check, board: info.boardId, serialHex: serial, appSerialHex, step: 'attached', app: null, boot: this, rescue: true,
      support: cls.support,
    });
  }

  /** `08 01`, once, on the app connection that opened the session. The reply is optional (the keyboard may reset first). */
  async fwEnter(ticket: FwTicket): Promise<void> {
    const st = sessionOf(ticket);
    await this.#fwRequest(st, [FIRMWARE_FAMILY, 0x01], FW_ENTER_TIMEOUT_MS, () => {
      st.step = 'entered';
      this.#leftApp = true;
    }).catch((err: unknown) => {
      if (err instanceof UnsafeCommandError) throw err;
    });
  }

  /**
   * Every `08 02` of the session's file from offset 0, each waiting at most 3 s for an `08 02` reply, never resent. Runs the file
   * check again on the session's copy first. A rewrite (after a failed packet or check) first drops every input report for
   * FW_RETRY_QUIET_MS. Throws FirmwarePacketError (step `packetFail`) at the first packet without a reply.
   */
  async fwWrite(ticket: FwTicket, onProgress?: (sent: number, total: number) => void): Promise<void> {
    const st = sessionOf(ticket);
    if (st.boot !== this) throw new UnsafeCommandError([FIRMWARE_FAMILY, 0x02], 'this connection is not the bootloader of the session');
    if (st.step !== 'attached' && st.step !== 'packetFail' && st.step !== 'verifyFail') {
      throw new UnsafeCommandError([FIRMWARE_FAMILY, 0x02], `08 02 in step ${st.step}`);
    }
    if (!checkFile(st.bytes, st.board).ok) throw new FirmwareSessionError('file');
    if (st.step !== 'attached') await this.drainInput(FW_RETRY_QUIET_MS);
    st.step = 'writing';
    st.nextOffset = 0;
    const list = chunks(st.bytes);
    for (let i = 0; i < list.length; i++) {
      const { offset, data } = list[i];
      const payload = [
        FIRMWARE_FAMILY, 0x02, offset & 0xff, (offset >>> 8) & 0xff, (offset >>> 16) & 0xff, (offset >>> 24) & 0xff,
        data.length & 0xff, (data.length >>> 8) & 0xff, ...data,
      ];
      try {
        await this.#fwRequest(st, payload, FW_PACKET_TIMEOUT_MS);
      } catch (err) {
        if (st.step === 'writing') st.step = 'packetFail';
        if (err instanceof UnsafeCommandError) throw err;
        throw new FirmwarePacketError(i, err);
      }
      st.nextOffset = offset + data.length;
      onProgress?.(i + 1, list.length);
    }
    st.step = 'written';
  }

  /** `08 03` once every packet was acknowledged. True when byte 2 of the reply is 1; false (step `verifyFail`) otherwise or after 10 s. */
  async fwVerify(ticket: FwTicket): Promise<boolean> {
    const st = sessionOf(ticket);
    let ok = false;
    try {
      const reply = await this.#fwRequest(st, [FIRMWARE_FAMILY, 0x03], FW_VERIFY_TIMEOUT_MS);
      ok = reply[2] === 1;
    } catch (err) {
      if (err instanceof UnsafeCommandError) throw err;
    }
    st.step = ok ? 'verified' : 'verifyFail';
    return ok;
  }

  /** `08 04`, only after `08 03` passed. The reply is optional. */
  async fwRestart(ticket: FwTicket): Promise<void> {
    const st = sessionOf(ticket);
    await this.#fwRequest(st, [FIRMWARE_FAMILY, 0x04], FW_RESTART_TIMEOUT_MS, () => { st.step = 'restarted'; }).catch((err: unknown) => {
      if (err instanceof UnsafeCommandError) throw err;
    });
  }

  /** Drops every input report for `ms` before the next request (a late reply must not answer it). The base just waits. */
  protected async drainInput(ms: number): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
  }

  /** The 64-byte report of a family-08 payload. Only #fwRequest calls it. */
  #fwFrame(payload: number[]): Uint8Array {
    const frame = new Uint8Array(REPORT_LENGTH);
    payload.forEach((b, i) => { frame[i] = c.byte(b, `byte ${i}`); });
    return frame;
  }

  /**
   * The only path of family 08: checkFirmwareFrame against the session (and this connection's place in it), then `before`
   * (the step change), then the same queue as every other request.
   */
  #fwRequest(st: FwState, payload: number[], timeoutMs: number, before?: () => void): Promise<Bytes> {
    if (st.support !== 'ae64' && st.support !== 'rescue') {
      return Promise.reject(new UnsafeCommandError(payload, 'firmware only in an AE64 or rescue session'));
    }
    const sender = this === st.app ? 'app' : this === st.boot ? 'boot' : 'other';
    const why = checkFirmwareFrame(payload, { board: st.board, step: st.step, sender, nextOffset: st.nextOffset, size: st.bytes.length });
    if (why) return Promise.reject(new UnsafeCommandError(payload, why));
    if (payload.length > REPORT_LENGTH) return Promise.reject(new UnsafeCommandError(payload, 'longer than one report'));
    const frame = this.#fwFrame(payload);
    before?.();
    const run = async (): Promise<Bytes> => {
      if (!this.connected) throw new Error(t('error.notConnected'));
      this.log('out', frame);
      try {
        const reply = await this.exchange(frame, timeoutMs);
        this.log('in', reply);
        return reply;
      } catch (err) {
        if (err instanceof TransportTimeoutError) this.stats.timeouts++;
        this.log('in', new Uint8Array(0), err instanceof Error ? err.message : String(err));
        throw err;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

// ---------------------------------------------------------------- firmware sessions (DESIGN FW §3.5)

/** `08 01`: the keyboard may reset before answering (optional reply). */
export const FW_ENTER_TIMEOUT_MS = 10_000;
/** `08 02`: one packet, never resent (USB already retries a NAKed report). */
export const FW_PACKET_TIMEOUT_MS = 3_000;
export const FW_VERIFY_TIMEOUT_MS = 10_000;
export const FW_RESTART_TIMEOUT_MS = 1_000;
/** Input reports dropped before packet 0 of a rewrite. */
export const FW_RETRY_QUIET_MS = 1_000;
/** A probe (`01 02`) of a device while looking for the bootloader or the keyboard. */
export const FW_PROBE_TIMEOUT_MS = 1_500;
/** A device that did not answer its probe is asked again, at most this many times in all, this far apart (W-05). */
export const FW_PROBE_TRIES = 3;
export const FW_PROBE_AGAIN_MS = 2_000;

/** The key of a session: an empty frozen object. Its state is only in `fwSessions` below. */
export type FwTicket = Readonly<Record<string, never>>;

interface FwState {
  bytes: Uint8Array;
  check: FwCheck;
  board: number;
  /** null: a rescue session whose bootloader reports no serial. */
  serialHex: string | null;
  /** The serial the keyboard reports from its app, when known (W-06: may differ from its bootloader's). Only fwFind uses it. */
  appSerialHex: string | null;
  step: FwStep;
  app: BaseTransport | null;
  boot: BaseTransport | null;
  rescue: boolean;
  /** Support level classified when the session opened (DESIGN MKB §6.4). */
  support: SupportLevel;
  nextOffset: number;
  /** Devices that got their `01 02` while looking for the bootloader / the keyboard, and what they answered (null: nothing yet). */
  probedBoot: Map<BaseTransport, DeviceInfo | null>;
  probedApp: Map<BaseTransport, DeviceInfo | null>;
  /** Probes without an answer: how many, and when the last one was sent. */
  misses: Map<BaseTransport, { n: number; at: number }>;
}

const fwSessions = new WeakMap<FwTicket, FwState>();

function newSession(s: Omit<FwState, 'nextOffset' | 'probedBoot' | 'probedApp' | 'misses'>): FwTicket {
  const ticket: FwTicket = Object.freeze({});
  fwSessions.set(ticket, { ...s, nextOffset: 0, probedBoot: new Map(), probedApp: new Map(), misses: new Map() });
  return ticket;
}

/** Test-only seam to exercise `#fwRequest`'s session-support lock (DESIGN MKB §6.4). Stripped outside `MODE === 'test'`. */
export const __fwTestSeam = import.meta.env.MODE === 'test' ? { newSession } : undefined;

function sessionOf(ticket: FwTicket): FwState {
  const st = fwSessions.get(ticket);
  if (!st) throw new UnsafeCommandError([FIRMWARE_FAMILY], 'not a firmware session of this app');
  return st;
}

export type FwSessionReason = 'file' | 'mode' | 'board' | 'serial' | 'official' | 'kind';

export class FirmwareSessionError extends Error {
  constructor(readonly reason: FwSessionReason, readonly board?: number) {
    super(`firmware session refused: ${reason}`);
    this.name = 'FirmwareSessionError';
  }
}

export class FirmwarePacketError extends Error {
  constructor(readonly index: number, readonly reason?: unknown) {
    super(`packet ${index} was not acknowledged`);
    this.name = 'FirmwarePacketError';
  }
}

/** What a session's file is, as the session checked it (for the page: the build, the versions to compare). */
export function sessionFile(ticket: FwTicket): { known: KnownFw | null; size: number; packets: number; rescue: boolean } {
  const st = sessionOf(ticket);
  return { known: st.check.known, size: st.bytes.length, packets: Math.ceil(st.bytes.length / FW_CHUNK), rescue: st.rescue };
}

/** The probe of this device that is out: a second caller waits for its answer instead of asking twice at once (N-WX2-2). */
const probing = new WeakMap<BaseTransport, Promise<DeviceInfo | null>>();

/**
 * One `01 02` per device until it is unplugged; null when it does not answer. A device that did not answer is asked again, up to
 * FW_PROBE_TRIES in all, FW_PROBE_AGAIN_MS apart (a bootloader may still be busy right after it enumerated), as the maker's
 * transport resends a command without a reply.
 */
async function probe(t: BaseTransport, seen: Map<BaseTransport, DeviceInfo | null>, misses: FwState['misses']): Promise<DeviceInfo | null> {
  const had = seen.get(t);
  if (had) return had;
  const out = probing.get(t);
  if (out) {
    // the same answer as the caller that asked; a miss it already counted for this session is not counted twice
    const info = await out;
    if (info) {
      seen.set(t, info);
      misses.delete(t);
    } else {
      if (!seen.has(t)) seen.set(t, null);
      if (!misses.has(t)) misses.set(t, { n: 1, at: Date.now() });
    }
    return info;
  }
  if (seen.has(t)) {
    const m = misses.get(t);
    if (!m || m.n >= FW_PROBE_TRIES || Date.now() - m.at < FW_PROBE_AGAIN_MS) return null;
  }
  seen.set(t, null);
  const asked = t.getDeviceInfo(FW_PROBE_TIMEOUT_MS).catch(() => null);
  probing.set(t, asked);
  let info: DeviceInfo | null;
  try {
    info = await asked;
  } finally {
    probing.delete(t);
  }
  seen.set(t, info);
  if (info) misses.delete(t);
  else misses.set(t, { n: (misses.get(t)?.n ?? 0) + 1, at: Date.now() });
  return info;
}

export type FwAttachResult =
  | { ok: true; transport: BaseTransport; info: DeviceInfo }
  | { ok: false; why: 'none' | 'many' | 'wrong' | 'appBack' };

/**
 * Looks for the session's keyboard in its bootloader among `devices` (DESIGN FW §3.3). Each device gets one `01 02` (until it is
 * unplugged); the session's own app connection gets none. A bootloader counts when it reports run mode 255 and the session's
 * board; it is the one when its serial equals the session's, or (no serial reported) when it is the only bootloader plugged in.
 * `appBack`: the session's keyboard answered from its app (same serial and board, run mode 0): it did not enter update mode.
 * `wrong`: something answered, but not the session's bootloader.
 */
export async function fwAttach(ticket: FwTicket, devices: readonly BaseTransport[]): Promise<FwAttachResult> {
  const st = sessionOf(ticket);
  if (st.step !== 'entered') throw new UnsafeCommandError([FIRMWARE_FAMILY, 0x02], `looking for the bootloader in step ${st.step}`);
  for (const d of devices) if (d !== st.app && d.connected) await probe(d, st.probedBoot, st.misses);
  for (const d of [...st.probedBoot.keys()]) if (!d.connected) st.probedBoot.delete(d);
  const live = [...st.probedBoot];
  const boots = live.filter(([, i]) => i?.runMode === 255 && i.boardId === st.board);
  const same = boots.filter(([, i]) => i!.serialHex === st.serialHex);
  if (same.length > 1) return { ok: false, why: 'many' };
  let pick = same[0]?.[0];
  if (!pick) {
    const noSerial = boots.filter(([, i]) => !serialReadable(i!.serialHex));
    if (noSerial.length === 1 && boots.length === 1) pick = noSerial[0][0];
    else if (noSerial.length > 1) return { ok: false, why: 'many' };
  }
  if (pick) {
    st.boot = pick;
    st.step = 'attached';
    // the probe's answer: the page shows its version as the bootloader's (DESIGN OFU §6)
    return { ok: true, transport: pick, info: st.probedBoot.get(pick)! };
  }
  if (live.some(([, i]) => i?.runMode === 0 && i.boardId === st.board && i.serialHex === st.serialHex)) return { ok: false, why: 'appBack' };
  // `wrong` only when something answered: a device still busy (no answer yet) is not judged (N-WX2-2)
  return { ok: false, why: live.some(([, i]) => i !== null) ? 'wrong' : 'none' };
}

/**
 * After fwAttach said `appBack`: the connection to the session's keyboard back in its app (its probe said run mode 0, the
 * session's board and serial), still connected; null if there is none. The page hands it to device.init (it got only `01 02`).
 */
export function fwAppBack(ticket: FwTicket): BaseTransport | null {
  const st = sessionOf(ticket);
  const back = [...st.probedBoot].filter(([d, i]) => d !== st.app && d.connected && i?.runMode === 0 && i.boardId === st.board
    && i.serialHex === st.serialHex);
  return back.length === 1 ? back[0][0] : null;
}

export type FwFindResult =
  | { ok: true; transport: BaseTransport; info: DeviceInfo }
  | { ok: false; why: 'none' | 'many' | 'boot' };

/**
 * After `08 04`: the session's keyboard back in its app among `devices` (one `01 02` each): run mode 0, the session's board and
 * serial, or the serial it reported from its app (W-06, N-WX2-1). A rescue session without either takes the only AE64 Pro in
 * app mode; several: `many`. `boot`: the keyboard showed up in its bootloader again.
 */
export async function fwFind(ticket: FwTicket, devices: readonly BaseTransport[]): Promise<FwFindResult> {
  const st = sessionOf(ticket);
  if (st.step !== 'restarted') throw new UnsafeCommandError([FIRMWARE_FAMILY], `looking for the keyboard in step ${st.step}`);
  for (const d of devices) if (d !== st.boot && d.connected) await probe(d, st.probedApp, st.misses);
  for (const d of [...st.probedApp.keys()]) if (!d.connected) st.probedApp.delete(d);
  const live = [...st.probedApp];
  const apps = live.filter(([, i]) => i?.runMode === 0 && i.boardId === st.board);
  const known = [st.serialHex, st.appSerialHex].filter((h): h is string => h !== null);
  const pickable = known.length ? apps.filter(([, i]) => known.includes(i!.serialHex)) : apps;
  if (pickable.length === 1) return { ok: true, transport: pickable[0][0], info: pickable[0][1]! };
  if (pickable.length > 1) return { ok: false, why: 'many' };
  const boot = live.some(([, i]) => i?.runMode === 255 && i.boardId === st.board && (!st.serialHex || i.serialHex === st.serialHex));
  return { ok: false, why: boot ? 'boot' : 'none' };
}

/** "Search again": every device gets its `01 02` again. */
export function fwForgetProbes(ticket: FwTicket): void {
  const st = sessionOf(ticket);
  st.probedBoot.clear();
  st.probedApp.clear();
  st.misses.clear();
}

/**
 * After fwAttach said `wrong` (W-06): the one AE64 Pro bootloader it probed (run mode 255, the session's board) whose readable
 * serial is not the session's, still connected; null when there is none or several. Never attached: the page may only offer
 * rescue mode on it, which the user confirms and which runs its own checks.
 */
export function fwOtherBoot(ticket: FwTicket): BaseTransport | null {
  const st = sessionOf(ticket);
  const other = [...st.probedBoot].filter(([d, i]) => d.connected && i?.runMode === 255 && i.boardId === st.board
    && serialReadable(i.serialHex) && i.serialHex !== st.serialHex);
  return other.length === 1 ? other[0][0] : null;
}

/**
 * The board and serial (null: a rescue session whose bootloader reported none) the session's keyboard has, and the serial it
 * reports from its app (`appSerialHex`, null when unknown).
 */
export function fwSessionKeyboard(ticket: FwTicket): { board: number; serialHex: string | null; appSerialHex: string | null } {
  const st = sessionOf(ticket);
  return { board: st.board, serialHex: st.serialHex, appSerialHex: st.appSerialHex };
}

/**
 * After fwFind said `boot`: the bootloader it saw with the session's board, the one with the session's serial first; null when
 * none is connected any more (W-13: not just the first bootloader listed).
 */
export function fwFoundBoot(ticket: FwTicket): BaseTransport | null {
  const st = sessionOf(ticket);
  const boots = [...st.probedApp].filter(([d, i]) => d.connected && i?.runMode === 255 && i.boardId === st.board);
  return (boots.find(([, i]) => st.serialHex !== null && i!.serialHex === st.serialHex) ?? boots[0])?.[0] ?? null;
}
