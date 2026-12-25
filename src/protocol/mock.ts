// Demo transport: a byte-level emulator of an AE64 (Max or Pro) seeded from contracts/device-snapshot.md.
// seed 'pro' answers as an AE64 Pro (board 0030000a, firmware 0.1.0.0, 20 area-0 lighting modes, the user's profile names and White Wukong switches); everything else is the Max's.
// seed 'pro-xinput' is that Pro running the experimental XInput gamepad firmware (AGP1, see mockGamepad.ts); the others answer
// family 0x10 like stock firmware (`10 FF`).
// Requests go through the same codecs as WebHID; this class only answers 64-byte frames.
// Writes persist in memory for the session; commits are acknowledged and otherwise no-ops.

import type { Bytes, Performance, PhysicalKey, TransportIdentity } from './types';
import { BaseTransport, TransportTimeoutError } from './client';
import { MockGamepadFirmware } from './mockGamepad';
import { MockFwBus } from './mockFirmware';
import { GP_CONTROLS, GP_FAMILY, GP_KEY_COUNT, decodeConfig, defaultBinding, emptyConfig, encodeConfig, gamepadOutputs, keyPosOf, toStandardGamepad } from './gamepad';
import type { GamepadConfig, StandardGamepadState } from './gamepad';
import { encodeLayoutStyleEntry, encodePerformance, le16, mmToUm, read16 } from './codec';
import { frame, rgb } from '../data/ledPatterns';
import {
  CONFIG_USAGE, CONFIG_USAGE_PAGE, LED_MATRIX_COLS, PRODUCT_ID_MAX, PRODUCT_ID_PRO, LED_RECORDS_PER_PACKET,
  LED_STRIP_COUNT, MACRO_ACTIONS_PER_PAGE, RATIO_UNITS, REPORT_LENGTH, VENDOR_ID,
} from './constants';
import { PHYSICAL_KEYS } from './layout';
import { FW_AXIS } from './switches';
import { readAddressOf, readBackOf } from './genericWrite';

const hex = (s: string) => s.trim().split(/\s+/).map((h) => parseInt(h, 16));

// Measured replies (device-snapshot.md).
const SNAPSHOT: Record<string, number[]> = {
  '01:01': hex('01 01 01 03 00 00'),
  '01:02': hex('01 02 01 00 00 30 00 0d 00 00 04 00 01 00 00 00 00 36 08 12 50 43 39 46 35 36 05 16 57 32 30 32 36 31 30 31 32 31 35 3a 31 33 3a 34 31'),
  '01:03': hex('01 03 02 01 01 00'),
  '02:05:00': hex('02 05 00 06 00 01 02 03 04 05'),
  '02:07:00': hex('02 07 00 00'),
  '02:08:00': hex('02 08 00 02 00 13 06 0f 01 05 01 26'),
  '02:09:01': hex('02 09 01 20 10 3e 0d 20 4e'),
  '02:0c:00': hex('02 0c 00 01 01'),
  '02:0e:00': hex('02 0e 00 10 c0 03'),
};

/** Replies that differ on the AE64 Pro seed: board bytes 00 30 00 0a, firmware 0.1.0.0 (bytes 8..11), 20 modes in area 0. */
const PRO_SNAPSHOT: Record<string, number[]> = {
  '01:02': SNAPSHOT['01:02'].map((b, i) => (i === 7 ? 0x0a : i === 9 ? 0x01 : i === 10 ? 0x00 : b)),
  '02:08:00': hex('02 08 00 02 00 14 06 0F 01 05 01 26'),
};

// Layer-0 keymap measured on the user's board (row → firmware column → keycode, 0 = empty).
const LAYER0: number[][] = [
  hex('29 1e 1f 20 21 22 23 24 25 26 27 2d 2e 2a'),
  hex('2b 14 1a 08 15 17 1c 18 0c 12 13 2f 30 31'),
  hex('39 04 16 07 09 0a 0b 0d 0e 0f 33 34 00 28'),
  hex('e1 00 1d 1b 06 19 05 11 10 36 37 38 4c 52 46'),
  [0xe0, 0xe3, 0xe2, 0, 0, 0, 0x2c, 0, 0, 0xe6, 0xf101, 0, 0x50, 0x51, 0x4f],
];

/** Snapshot performance record (W/A/Esc); Space has a 0.2 mm top dead zone. */
const SNAPSHOT_PERF: Performance = {
  mode: 1, normalPress: 2, normalRelease: 2, rtFirstTouch: 1, rtPress: 0.8, rtRelease: 0.3,
  pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 0, calibrate: 1, axisV2Id: 12432, axisRangeMax: 3310, axisCoefficient: 20500,
};

/** The real Pro's profile names (each with a trailing space) and its switch on every key: 14544 White Wukong. */
const PRO_PROFILE_NAMES = ['配置一 ', '配置二 ', '配置三 ', '配置四 '];
const PRO_SWITCH = { axisV2Id: 14544, axisRangeMax: 3400, axisCoefficient: 17664 };

const ROW3_ADC = [2632, 2760, 2687, 2717, 2696, 2835, 2694, 2494, 2680, 2740, 2646, 2634, 0, 2645, 0];
const KEYMAP_COLS = 30;
const RATIO_CODE = new Map(Object.entries(RATIO_UNITS).map(([code, units]) => [units, Number(code)]));
const keyAt = (row: number, col: number) => PHYSICAL_KEYS.find((k) => k.row === row && k.col === col);
const posKey = (row: number, col: number) => `${row}:${col}`;

/** Dev/test-only quirks for MockTransport (DESIGN §15.1, v6.48h S3). */
export interface MockQuirks {
  /** After a write to an address, the next `n` reads of that address return the pre-write record. */
  staleReads?: number;
}

interface DevStaleEntry {
  reply: Uint8Array;
  remaining: number;
}

interface DevMockState {
  staleReads: number;
  stale: Map<string, DevStaleEntry>;
}

const devMockStates = import.meta.env.DEV ? new WeakMap<MockTransport, DevMockState>() : null;

/** Dev-only `?quirk=<name>[:<arg>]` parser for AE64 demo mocks (DESIGN §15.1, v6.48h S3). */
export function devMockQuirksFromSearch(search?: string): MockQuirks | undefined {
  if (!import.meta.env.DEV) return undefined;
  const q = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const params = new URLSearchParams(q);
  if (params.has('mock')) return undefined;
  const entries = params.getAll('quirk');
  if (!entries.length) return undefined;
  const quirks: MockQuirks = {};
  for (const raw of entries) {
    const colon = raw.indexOf(':');
    const name = colon < 0 ? raw : raw.slice(0, colon);
    const arg = colon < 0 ? '' : raw.slice(colon + 1);
    if (name === 'staleReads') {
      const n = Number(arg);
      if (Number.isInteger(n) && n > 0) quirks.staleReads = n;
    }
  }
  return Object.keys(quirks).length ? quirks : undefined;
}

/** Dev/test helper: configure quirks on an existing `MockTransport` instance (no-op outside DEV). */
export function setMockQuirks(transport: MockTransport, quirks: MockQuirks): void {
  if (!import.meta.env.DEV || !devMockStates) return;
  const n = quirks.staleReads !== undefined && Number.isInteger(quirks.staleReads) && quirks.staleReads > 0
    ? quirks.staleReads
    : 0;
  if (n > 0) devMockStates.set(transport, { staleReads: n, stale: new Map() });
  else devMockStates.delete(transport);
}

function devReadReqForWrite(req: readonly number[]): number[] | null {
  const rb = readBackOf(req);
  if (rb) return rb;
  const [f, op, a = 0, b = 0] = req;
  if (f === 0x02 && (op === 0x04 || op === 0x05) && a === 0x02) return [0x02, op, 0x01];
  if (f === 0x02 && op === 0x10 && a === 0x00) return [0x02, 0x10, 0x01];
  if (f === 0x03 && op === 0x02) return [0x03, 0x01, a, b];
  if (f === 0x07 && op === 0x02) return [0x07, 0x01, a];
  if (f === 0x07 && op === 0x04) return [0x07, 0x03, a, b];
  return null;
}

function devStaleKeyForRead(activeProfile: number, readReq: readonly number[]): string | null {
  const [f, op, a = 0, b = 0] = readReq;
  let addr = readAddressOf(readReq);
  if (!addr) {
    const h = (x: number) => (x & 0xff).toString(16).padStart(2, '0');
    if (f === 0x02 && (op === 0x04 || op === 0x05) && a === 0x01) addr = `02 ${h(op)} 01`;
    else if (f === 0x02 && op === 0x10 && a === 0x01) addr = '02 10 01';
    else if (f === 0x03 && op === 0x01) addr = `03 01 ${h(a)} ${h(b)}`;
    else if (f === 0x07 && op === 0x01) addr = `07 01 ${h(a)}`;
    else if (f === 0x07 && op === 0x03) addr = `07 03 ${h(a)} ${h(b)}`;
  }
  if (!addr) return null;
  return f >= 0x03 && f <= 0x06 ? `${activeProfile}:${addr}` : addr;
}

/** Board-wide switch triple + calibration flag per key (one global array in firmware, shared by all profiles). */
interface MockAxis {
  calibrate: number;
  axisV2Id: number;
  axisRangeMax: number;
  axisCoefficient: number;
}

interface MockProfile {
  name: string;
  keymap: number[][][];               // [layer][row 0..5][col]
  /** Mode-1 (macOS) keymap bank; present only when `keymapBanks: true`. */
  keymapMac?: number[][][];
  perf: Map<string, number[]>;        // row:col → bytes 4..19 of the 04 01 reply (per-profile fields + axis)
  advanced: Map<string, number[]>;    // row:col → bytes 4.. of the 06 01 reply
  lightBase: number[][];              // [area] → bytes 4..9
  palette: number[][];                // [area] → 32 bytes
  leds: number[][][];                 // [area][index] → B,G,R,flag
}

interface LiveKey { travel: number; pressed: boolean; extreme: number; rtArmed: boolean }

function perfBytes(p: Performance): number[] {
  return encodePerformance({ row: 0, col: 0 }, p).slice(4, 20);
}

function makeKeymap(mac = false): number[][][] {
  return Array.from({ length: 4 }, (_, layer) =>
    Array.from({ length: 6 }, (_, row) => Array.from({ length: KEYMAP_COLS }, (_, col) => {
      if (row === 0) return 0;
      const base = LAYER0[row - 1][col] ?? 0;
      if (layer === 0) {
        if (!base) return 0;
        if (mac && row === 5) {
          if (col === 1) return 0xe2; // LAlt (Option) on LWin position
          if (col === 2) return 0xe3; // LWin (Cmd) on LAlt position
          if (col === 9) return 0xe7; // RWin (RCmd) on RAlt position
        }
        return base;
      }
      if (!base) return 0;
      if (layer === 1) {
        if (mac && row === 1 && col === 1) return 0x2070;                     // Bright -
        if (mac && row === 1 && col === 2) return 0x206f;                     // Bright +
        if (row === 1 && col >= 1 && col <= 12) return 0x3a + col - 1;        // F1–F12 on the number row
        if (row === 1 && col === 13) return 0x4c;                             // Delete
        if (row === 4 && col === 13) return 0x4b;                             // PgUp
        if (row === 5 && col >= 12) return [0x4a, 0x4e, 0x4d][col - 12];      // Home / PgDn / End
        if (row === 2 && col === 1) return mac ? 0xf301 : 0xf300;             // RGB Color vs RGB Mode
      }
      return 0x0001;                                                          // Transparent
    })),
  );
}

function makeProfile(name: string, perfFor: (k: PhysicalKey) => Partial<Performance>, keymapBanks = false): MockProfile {
  const keymap = makeKeymap(false);
  const perf = new Map<string, number[]>();
  for (const k of PHYSICAL_KEYS) {
    const p: Performance = { ...SNAPSHOT_PERF, ...(k.name === 'Space' ? { pressDeadStroke: 0.2 } : {}), ...perfFor(k) };
    perf.set(posKey(k.row, k.col), perfBytes(p));
  }
  const palette = [[0, 0, 255], [0, 255, 0], [0, 255, 255], [255, 0, 0], [255, 0, 255], [255, 255, 0], [255, 255, 255], [0, 0, 0]]
    .flatMap((bgr) => [...bgr, 0]);
  return {
    name,
    keymap,
    ...(keymapBanks ? { keymapMac: makeKeymap(true) } : {}),
    perf,
    advanced: new Map(),
    lightBase: [[3, 1, 80, 50, 0, 0], [1, 0, 80, 50, 0, 0]],
    palette: [palette.slice(), palette.slice()],
    leds: [
      Array.from({ length: 6 * LED_MATRIX_COLS }, () => [0xc5, 0xe0, 0x3f, 0]),
      Array.from({ length: LED_STRIP_COUNT }, () => [0xc5, 0xe0, 0x3f, 0]),
    ],
  };
}

const isWasd = (k: PhysicalKey) => ['W', 'A', 'S', 'D'].includes(k.name);

/** Which keyboard the demo emulates. */
export type DemoSeed = 'max' | 'pro' | 'pro-xinput';
/** A stored demo model the app reads as itself (shared with the settings import, DESIGN H §3.5). */
export const isDemoSeed = (v: unknown): v is DemoSeed => v === 'max' || v === 'pro' || v === 'pro-xinput';

/** The demo's gamepad configuration: WASD left stick, Q / E triggers, Space A, Shift B, R X, F Y (geometry fits `travelUm`). */
function demoGamepadBlock(travelUm: number): Uint8Array {
  const cfg: GamepadConfig = emptyConfig();
  const keyOf = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!.id;
  const assign: Record<string, string> = { LT: 'Q', RT: 'E', 'LX-': 'A', 'LX+': 'D', 'LY-': 'S', 'LY+': 'W', A: 'Space', B: 'Shift', X: 'R', Y: 'F' };
  GP_CONTROLS.forEach((c, i) => {
    if (!assign[c.id]) return;
    cfg.bindings[i] = { ...defaultBinding(travelUm), key: keyOf(assign[c.id]) };
  });
  return encodeConfig(cfg);
}

/** A gamepad as `navigator.getGamepads()` lists it. */
export interface VirtualGamepad extends StandardGamepadState {
  id: string;
  index: number;
  connected: boolean;
  mapping: 'standard';
  timestamp: number;
}

export class MockTransport extends BaseTransport {
  readonly kind = 'mock' as const;
  readonly productName: string;
  readonly productId: number;
  private readonly _identity: TransportIdentity;
  private readonly snapshot: Record<string, number[]>;
  private open = true;
  private readonly latencyMs: number;
  /** LED framebuffer reads (05 03) answer on a MessageChannel task instead of a timer (demo in the browser, see exchange). */
  private fastLedReplies: boolean;
  private replyPort: MessagePort | null = null;
  private replyPortIn: MessagePort | null = null;
  private readonly replyQueue: (() => void)[] = [];
  private readonly keymapBanks: boolean;
  private readonly profiles: MockProfile[];
  /** Board-wide switch triple and calibrate flag per key (`row:col`), shared across all 4 profiles as in firmware. */
  private readonly axis = new Map<string, MockAxis>();
  private active = 0;
  private systemMode = 0;
  private pollingRate = 0;
  private rgbSleep = 0;
  private shake = true;
  private calibrating = false;
  /** Keys pressed to the bottom during the running calibration: calibrated when it stops. */
  private newlyCalibrated = new Set<string>();
  private readonly macroMeta: number[][] = Array.from({ length: 16 }, () => [0, 0, 0, 1, 0, 0]);
  private readonly macroActions: number[][] = Array.from({ length: 16 }, () => []);
  private readonly live = new Map<number, LiveKey>();
  /** The XInput gamepad firmware (seed 'pro-xinput' only). */
  readonly gamepadFirmware: MockGamepadFirmware | null = null;
  /** Test hook: the reply to the next AGP1 command this returns true for is lost (the command still runs), as a timeout. */
  dropGamepadReply: ((cmd: number) => boolean) | null = null;
  private gamepadHandler: ((req: Uint8Array) => Uint8Array | null) | null = null;
  /** The demo USB bus of the firmware page: its bootloader and failure flags (mockFirmware.ts). */
  readonly fwMock: MockFwBus | null;
  /** Which device of the bus this is (`app`: the demo keyboard itself). */
  readonly fwLabel: string;
  /** What this demo keyboard was made with (the bus reconnects it as the same keyboard). */
  readonly seed: DemoSeed;
  readonly initOpts: { seed?: DemoSeed; fastLedReplies?: boolean; serial?: number[]; firmware?: number[]; fwLabel?: string };

  /**
   * `serial` (12 bytes) and `firmware` (4 bytes) replace those of the snapshot's `01 02`. `fwBus`: the bus this keyboard is on
   * (a keyboard coming back after a firmware write); a demo AE64 Pro without one gets its own bus.
   */
  constructor(opts: {
    latencyMs?: number; seed?: DemoSeed; fastLedReplies?: boolean; serial?: number[]; firmware?: number[]; fwBus?: MockFwBus; fwLabel?: string;
    quirks?: MockQuirks; keymapBanks?: boolean;
  } = {}) {
    super();
    if (import.meta.env.DEV && opts.quirks) setMockQuirks(this, opts.quirks);
    this.keymapBanks = Boolean(opts.keymapBanks);
    const pro = opts.seed === 'pro' || opts.seed === 'pro-xinput';
    this.productName = pro ? 'AE64 Pro (demo)' : 'AE64-MAX (demo)';
    this.productId = pro ? PRODUCT_ID_PRO : PRODUCT_ID_MAX;
    this._identity = {
      vendorId: VENDOR_ID,
      productId: this.productId,
      productName: this.productName,
      collections: [{ usagePage: CONFIG_USAGE_PAGE, usage: CONFIG_USAGE, inputReports: [REPORT_LENGTH], outputReports: [REPORT_LENGTH] }],
    };
    this.snapshot = pro ? { ...SNAPSHOT, ...PRO_SNAPSHOT } : SNAPSHOT;
    if (opts.serial || opts.firmware) {
      const info = this.snapshot['01:02'].slice();
      if (opts.firmware) info.splice(8, 4, ...opts.firmware);
      if (opts.serial) info.splice(17, 12, ...opts.serial);
      this.snapshot = { ...this.snapshot, '01:02': info };
    }
    this.fwLabel = opts.fwLabel ?? 'app';
    this.seed = opts.seed ?? 'max';
    this.initOpts = { seed: opts.seed, fastLedReplies: opts.fastLedReplies, serial: opts.serial, firmware: opts.firmware, fwLabel: opts.fwLabel };
    // every demo keyboard (AE64 Pro and AE64 Max, DESIGN OFU §5) has its USB bus and bootloader
    this.fwMock = opts.fwBus ?? new MockFwBus(this.snapshot['01:02'].slice(17, 29), { fastLedReplies: opts.fastLedReplies, model: pro ? 'pro' : 'max' });
    if (!opts.fwBus) this.fwMock.attach(this);
    this.latencyMs = opts.latencyMs ?? 2;
    this.fastLedReplies = !!opts.fastLedReplies && typeof MessageChannel !== 'undefined';
    const baseAxis: MockAxis = pro
      ? { calibrate: 1, ...PRO_SWITCH }
      : { calibrate: SNAPSHOT_PERF.calibrate, axisV2Id: SNAPSHOT_PERF.axisV2Id, axisRangeMax: SNAPSHOT_PERF.axisRangeMax, axisCoefficient: SNAPSHOT_PERF.axisCoefficient };
    for (const k of PHYSICAL_KEYS) this.axis.set(posKey(k.row, k.col), { ...baseAxis });
    const profileName = (i: number, name: string) => (pro ? PRO_PROFILE_NAMES[i] : name);
    this.profiles = [
      makeProfile(profileName(0, 'Default'), () => ({}), this.keymapBanks),
      makeProfile(profileName(1, 'FPS'), (k) => (isWasd(k)
        ? { mode: 1, rtFirstTouch: 0.3, rtPress: 0.1, rtRelease: 0.1, pressDeadStroke: 0.1 }
        : { mode: 0, normalPress: 1.2, normalRelease: 1.2 }), this.keymapBanks),
      makeProfile(profileName(2, 'Typing'), () => ({ mode: 0, normalPress: 2, normalRelease: 2, pressDeadStroke: 0.2, releaseDeadStroke: 0.2 }), this.keymapBanks),
      makeProfile(profileName(3, 'Profile 4'), () => ({ mode: 0, normalPress: 1.5, normalRelease: 1.5 }), this.keymapBanks),
    ];
    // FPS profile: SOCD Last Override on A/D (row 3 cols 1 and 3), as a demo of advanced keys.
    this.profiles[1].advanced.set(posKey(3, 1), [6, 3, 3, ...le16(0x04), ...le16(0x07), 0, 0, 0]);
    this.profiles[1].advanced.set(posKey(3, 3), [6, 3, 1, ...le16(0x07), ...le16(0x04), 0, 0, 0]);
    // Macro 0: Ctrl+C then Ctrl+V.
    const act = (down: boolean, delay: number, code: number) => {
      const p = ((down ? 0x80000000 : 0) | (delay << 16) | code) >>> 0;
      return [p & 0xff, (p >>> 8) & 0xff, (p >>> 16) & 0xff, p >>> 24];
    };
    this.macroActions[0] = [
      act(true, 10, 0xe0), act(true, 30, 0x06), act(false, 10, 0x06),
      act(true, 30, 0x19), act(false, 10, 0x19), act(false, 10, 0xe0),
    ].flat();
    this.macroMeta[0] = [1, 6, 0, 1, 0, 0];
    if (opts.seed === 'pro-xinput') {
      const maxTravelUm = (key: number): number => {
        const pos = keyPosOf(key);
        return pos ? (this.axis.get(posKey(pos.row, pos.col))?.axisRangeMax ?? 0) : 0;
      };
      this.gamepadFirmware = new MockGamepadFirmware({ block: demoGamepadBlock(maxTravelUm(0)), maxTravelUm });
    }
  }

  /**
   * Test hook: every family-0x10 frame (64 bytes) goes to `fn` instead of the built-in gamepad firmware; a null result is
   * answered like stock firmware (`10 FF`). Pass null to go back to the built-in one. Lets a test put another firmware
   * model (e.g. the real firmware compiled to wasm) behind this demo keyboard.
   */
  useGamepadHandler(fn: ((req: Uint8Array) => Uint8Array | null) | null): void {
    this.gamepadHandler = fn;
  }

  /**
   * Demo helper: the controller the gamepad firmware shows to the computer, computed from the simulated key travel
   * (simulatePress), or null when there is none (no gamepad firmware, mode off, or the Xbox device hidden).
   */
  virtualGamepad(): VirtualGamepad | null {
    const fw = this.gamepadFirmware;
    if (!fw || !this.open) return null;
    let cfg: GamepadConfig;
    try {
      cfg = decodeConfig(fw.active);
    } catch {
      return null;
    }
    if (cfg.mode === 'off' || (cfg.transport === 'xinput' && !fw.usb.enabled)) return null;
    const keys = Array.from({ length: GP_KEY_COUNT }, (_, key) => key);
    const out = gamepadOutputs(
      cfg,
      keys.map((key) => Math.round(mmToUm(this.live.get(key)?.travel ?? 0))),
      keys.map((key) => fw.maxTravelUm(key)),
      keys.map((key) => this.live.get(key)?.pressed ?? false),
    );
    return {
      id: cfg.transport === 'xinput' ? 'AE64 Pro XInput (demo)' : 'AE64 Pro HID gamepad (demo)',
      index: 0, connected: true, mapping: 'standard', timestamp: performance.now(), ...toStandardGamepad(out),
    };
  }

  override get identity(): TransportIdentity {
    return this._identity;
  }

  get connected(): boolean {
    return this.open;
  }

  /** The demo bus unplugs this keyboard (it restarts into its bootloader, or is pulled out). */
  unplug(): void {
    if (!this.open) return;
    this.open = false;
    this.flushReplyQueue(true);
    this.emitDisconnect();
  }

  async close(): Promise<void> {
    this.open = false;
    this.flushReplyQueue(true);
  }

  private flushReplyQueue(closePorts: boolean): void {
    for (const answer of this.replyQueue.splice(0)) answer();
    if (closePorts) {
      this.replyPort?.close();
      this.replyPortIn?.close();
      this.replyPort = null;
      this.replyPortIn = null;
    }
  }

  private travelTicker: ((now: number) => void) | null = null;

  /** Demo helper: a function run before every axis-data read, so simulated travel is current at read time. */
  setTravelTicker(fn: ((now: number) => void) | null): void {
    this.travelTicker = fn;
  }

  /** Test helper: resets every key's switch triple and calibrate flag to 0 (the suspected firmware-update wipe). */
  wipeAxis(): void {
    for (const ax of this.axis.values()) {
      ax.axisV2Id = 0;
      ax.axisRangeMax = 0;
      ax.axisCoefficient = 0;
      ax.calibrate = 0;
    }
  }

  /** Demo helper: set a key's travel (mm) so axis data (route/status/ADC) reflects a press. */
  simulatePress(keyId: number, travelMm: number): void {
    const key = PHYSICAL_KEYS[keyId];
    if (!key) return;
    const pos = posKey(key.row, key.col);
    const perfRec = this.profiles[this.active].perf.get(pos)!;
    const p = this.decodePerfRecord(perfRec, pos);
    const rangeMax = p.axisRangeMax / 1000;
    let t = Math.min(Math.max(travelMm, 0), rangeMax);
    if (t <= p.pressDeadStroke) t = 0;
    const s = this.live.get(keyId) ?? { travel: 0, pressed: false, extreme: 0, rtArmed: false };
    if (p.mode === 0) {
      const release = p.normalRelease > 0 && p.normalRelease < p.normalPress ? p.normalRelease : p.normalPress;
      s.pressed = s.pressed ? t >= release : t >= p.normalPress;
    } else if (p.mode === 1 ? t <= 0 : t < p.rtFirstTouch) {
      // Continuous RT (1) resets only when fully up; mode 2 resets above the first actuation point.
      s.pressed = false;
      s.rtArmed = false;
    } else if (!s.rtArmed) {
      if (t < p.rtFirstTouch) { s.travel = t; this.live.set(keyId, s); return; }
      s.pressed = true;
      s.rtArmed = true;
      s.extreme = t;
    } else if (s.pressed) {
      s.extreme = Math.max(s.extreme, t);
      if (t <= s.extreme - p.rtRelease) { s.pressed = false; s.extreme = t; }
    } else {
      s.extreme = Math.min(s.extreme, t);
      // Never past the bottom: lifting near the bottom and pressing back down re-actuates, as on the real board.
      if (t >= Math.min(s.extreme + p.rtPress, rangeMax)) { s.pressed = true; s.extreme = t; }
    }
    s.travel = t;
    this.live.set(keyId, s);
  }

  private decodePerfRecord(rec: number[], pos: string) {
    const r = (o: number) => read16(rec, o - 4) / 1000;
    return {
      mode: rec[0], normalPress: r(5), normalRelease: r(7), rtFirstTouch: r(9), rtPress: r(11), rtRelease: r(13),
      pressDeadStroke: r(15), axisRangeMax: this.axis.get(pos)?.axisRangeMax ?? 0,
    };
  }

  protected exchange(frame: Uint8Array, timeoutMs = 1000): Promise<Bytes> {
    const bus = this.fwMock;
    if (bus && (frame[0] === 0x01 || frame[0] === 0x08 || this.fwLabel !== 'app')) {
      bus.log(this.fwLabel, `${frame[0].toString(16).padStart(2, '0')} ${frame[1].toString(16).padStart(2, '0')}`);
    }
    if (bus && frame[0] === 0x01 && frame[1] === 0x02 && bus.swallow(this)) {
      return new Promise((_, reject) => setTimeout(() => reject(new TransportTimeoutError(Array.from(frame.slice(0, 2)))), timeoutMs));
    }
    if (frame[0] === 0x08) {
      // A keyboard running its app takes `08 01` (restart into the bootloader) and nothing else of family 08.
      if (frame[1] !== 0x01 || !bus || this.fwLabel !== 'app') {
        bus?.violation(`08 ${frame[1].toString(16).padStart(2, '0')} sent to ${this.fwLabel} running its app`);
        return Promise.reject(new TransportTimeoutError(Array.from(frame.slice(0, 2))));
      }
      if (!bus.entered(this)) return Promise.reject(new Error('disconnected'));
      const late = bus.flags.enterLate || this.latencyMs;
      if (late > timeoutMs) return new Promise((_, reject) => setTimeout(() => reject(new TransportTimeoutError(Array.from(frame.slice(0, 2)))), timeoutMs));
      if (late <= 0) return this.replySoon(Uint8Array.from({ length: 64 }, (_, i) => (i < 2 ? frame[i] : 0)));
      return new Promise((resolve) => setTimeout(() => resolve(Uint8Array.from({ length: 64 }, (_, i) => (i < 2 ? frame[i] : 0))), late));
    }
    const reply = this.handle(Array.from(frame));
    if (frame[0] === GP_FAMILY && this.dropGamepadReply?.(frame[1])) {
      this.dropGamepadReply = null;
      return Promise.reject(new TransportTimeoutError(Array.from(frame.slice(0, 2))));
    }
    if (this.fastLedReplies && frame[0] === 0x05 && frame[1] === 0x03) return this.replySoon(reply);
    if (this.latencyMs <= 0) return this.replySoon(reply);
    return new Promise((resolve) => setTimeout(() => resolve(reply), this.latencyMs));
  }

  /**
   * The reply on the next task, without a timer. A read loop awaits one reply after another: as timers those nest, and the
   * browser clamps a nested timer to 4 ms from the 5th level, so 10 LED packets took ~40 ms and the demo could not show
   * more than ~25 frames a second. A MessageChannel task is not clamped (the real keyboard answers in ~1.15 ms) and on
   * Windows avoids the 15 ms timer tick for latencyMs: 0 while still yielding between frames and working with fake timers.
   */
  private replySoon(reply: Uint8Array): Promise<Bytes> {
    if (typeof MessageChannel === 'undefined') return Promise.resolve().then(() => reply);
    if (!this.replyPort) {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => this.replyQueue.shift()?.();
      (ch.port1 as unknown as { unref?: () => void }).unref?.(); // Node (tests): does not keep the process alive
      (ch.port2 as unknown as { unref?: () => void }).unref?.();
      this.replyPortIn = ch.port1;
      this.replyPort = ch.port2;
    }
    return new Promise((resolve) => {
      this.replyQueue.push(() => resolve(reply));
      this.replyPort!.postMessage(0);
    });
  }

  /** Byte-level command emulator shared with mockGeneric.ts. */
  handle(req: number[]): Uint8Array {
    if (import.meta.env.DEV && devMockStates) {
      const st = devMockStates.get(this);
      if (st && st.staleReads > 0) {
        const readReq = devReadReqForWrite(req);
        if (readReq) {
          const key = devStaleKeyForRead(this.active, readReq);
          if (key) {
            const oldReply = this.handleRaw(readReq).slice();
            st.stale.set(key, { reply: oldReply, remaining: st.staleReads });
          }
          return this.handleRaw(req);
        }
        const readKey = devStaleKeyForRead(this.active, req);
        if (readKey) {
          const entry = st.stale.get(readKey);
          if (entry) {
            entry.remaining--;
            if (entry.remaining <= 0) st.stale.delete(readKey);
            return entry.reply.slice();
          }
        }
      }
    }
    return this.handleRaw(req);
  }

  private handleRaw(req: number[]): Uint8Array {
    const out = new Uint8Array(64);
    const set = (bytes: number[]) => { out.set(bytes.slice(0, 64)); return out; };
    const [f, op, a = 0, b = 0, c2 = 0] = req;
    const prof = this.profiles[this.active];
    const snap = this.snapshot[[f, op, a].map((x) => x.toString(16).padStart(2, '0')).join(':')]
      ?? this.snapshot[[f, op].map((x) => x.toString(16).padStart(2, '0')).join(':')];
    if (snap) return set(snap);

    switch (f) {
      case GP_FAMILY: {
        const r = this.gamepadHandler
          ? this.gamepadHandler(Uint8Array.from({ length: 64 }, (_, i) => req[i] ?? 0))
          : this.gamepadFirmware?.handle(req);
        // Stock firmware: family 16 is known, the subcommand is not (bytes 2.. cleared).
        return set(r ? Array.from(r) : [GP_FAMILY, 0xff]);
      }
      case 0x02:
        switch (op) {
          case 0x03:
            if (a === 0) return set([2, 3, 0, this.profiles.length]);
            if (a === 1) return set([2, 3, 1, this.active]);
            if (a === 2) {
              if (b < this.profiles.length) { this.active = b; this.live.clear(); this.gamepadFirmware?.selectProfile(b); }
              return set([2, 3, 2, this.active]);
            }
            if (a === 3) return set([2, 3, 3, b, ...new TextEncoder().encode(this.profiles[b]?.name ?? '')]);
            if (a === 4 && this.profiles[b]) {
              const bytes = req.slice(4, 36);
              const end = bytes.indexOf(0);
              this.profiles[b].name = new TextDecoder().decode(Uint8Array.from(end < 0 ? bytes : bytes.slice(0, end)));
            }
            return set(req);
          case 0x04:
            if (a === 1) return set([2, 4, 1, this.systemMode]);
            if (a === 2) this.systemMode = b;
            if (a === 0) return set([2, 4, 0, 2, 0, 1]);
            return set(req);
          case 0x05:
            if (a === 1) return set([2, 5, 1, this.pollingRate]);
            if (a === 2) this.pollingRate = b;
            return set(req);
          case 0x06:
            this.calibrating = a === 0;
            if (a === 0) this.newlyCalibrated.clear();
            else {
              // Stopping keeps what was calibrated: the key's calibrate flag is 1 again.
              for (const pos of this.newlyCalibrated) { const ax = this.axis.get(pos); if (ax) ax.calibrate = 1; }
              this.newlyCalibrated.clear();
            }
            return set(req);
          case 0x0d:
            if (a === 1) return set([2, 0x0d, 1, ...le16(this.rgbSleep)]);
            if (a === 0) this.rgbSleep = read16(req, 3);
            return set(req);
          case 0x10:
            if (a === 1) return set([2, 0x10, 1, this.shake ? 1 : 0]);
            if (a === 0) this.shake = b === 1;
            return set(req);
          default:
            return set(req); // 02 02 commit and anything else: acknowledge
        }
      case 0x03: {
        const km = this.keymapBanks && this.systemMode === 1 && prof.keymapMac ? prof.keymapMac : prof.keymap;
        switch (op) {
          case 0x01: return set([3, 1, a, b, ...(km[a]?.[b] ?? []).flatMap((k) => le16(k))]);
          case 0x02: {
            const row = km[a]?.[b];
            if (row) for (let i = 0; 4 + i * 2 + 1 < req.length && i < KEYMAP_COLS; i++) row[i] = read16(req, 4 + i * 2);
            return set(req);
          }
          case 0x03: return set([3, 3, a, b, c2, ...le16(km[a]?.[b]?.[c2] ?? 0)]);
          case 0x04: {
            const row = km[a]?.[b];
            if (row) row[c2] = read16(req, 5);
            return set(req);
          }
          case 0x05: {
            const entries: number[] = [];
            for (let col = 0; col < 30; col++) {
              const k = keyAt(a, col);
              entries.push(...le16(k ? encodeLayoutStyleEntry({ y: k.y, x: k.x, ratio: RATIO_CODE.get(k.w) ?? 1 }) : 0));
            }
            return set([3, 5, a, ...entries]);
          }
          case 0x06: {
            const sys = (a >> 4) & 15;
            const layer = a & 15;
            const row = b;
            const codes = (LAYER0[row - 1] ?? []).map((code, col) => {
              if (layer !== 0) return code ? 1 : 0;
              if (row === 4 && col >= 12) return [0xe5, 0x52, 0x4c][col - 12]; // factory: RShift / Up / Delete
              if (this.keymapBanks && sys === 1 && row === 5) {
                if (col === 1) return 0xe2;
                if (col === 2) return 0xe3;
                if (col === 9) return 0xe7;
              }
              return code;
            });
            return set([3, 6, a, b, ...codes.flatMap((k) => le16(k))]);
          }
        }
        break;
      }
      case 0x04:
        if (op === 0x01) {
          const pos = posKey(a, b);
          const rec = prof.perf.get(pos);
          const ax = this.axis.get(pos);
          if (!rec || !ax) return set([4, 1, a, b]);
          return set([4, 1, a, b, ...rec, ax.calibrate, ...le16(ax.axisV2Id), ...le16(ax.axisRangeMax), ...le16(ax.axisCoefficient)]);
        }
        if (op === 0x02) {
          const pos = posKey(a, b);
          const old = prof.perf.get(pos);
          const ax = this.axis.get(pos);
          if (old && ax) {
            const next = req.slice(4, 20);
            // Like the firmware: the release point (record bytes 3..4) is stored equal to the press point (1..2), whatever was written.
            next[3] = next[1]; next[4] = next[2];
            prof.perf.set(pos, next);
            const id = read16(req, 21);
            const rangeMax = read16(req, 23);
            const coef = read16(req, 25);
            // Like firmware 04 02: silently drop axis fields outside FW_AXIS while keeping the performance fields above.
            if (id >= FW_AXIS.idMin && rangeMax >= FW_AXIS.rangeMin && rangeMax <= FW_AXIS.rangeMax && coef >= FW_AXIS.coefMin) {
              // Calibrate drops to 0 only when the switch id changes; an R-only or c-only change keeps it.
              if (id !== ax.axisV2Id) ax.calibrate = 0;
              ax.axisV2Id = id;
              ax.axisRangeMax = rangeMax;
              ax.axisCoefficient = coef;
            }
          }
          return set(req);
        }
        if (op === 0x03) return set([4, 3, a, b, ...this.axisRow(a, b).flatMap((v) => le16(v))]);
        break;
      case 0x05: {
        const area = a;
        if (op === 0x01 && b === 0) return set([5, 1, area, 0, ...(prof.lightBase[area] ?? [])]);
        if (op === 0x01 && b === 1) return set([5, 1, area, 1, ...(prof.palette[area] ?? [])]);
        if (op === 0x02 && b === 0 && prof.lightBase[area]) prof.lightBase[area] = req.slice(4, 10);
        if (op === 0x02 && b === 1 && prof.palette[area]) prof.palette[area] = req.slice(4, 36);
        if (op === 0x03) return set([5, 3, area, b, ...this.ledPacket(prof, area, b)]);
        if (op === 0x04) {
          const leds = prof.leds[area] ?? [];
          for (let i = 0; i < LED_RECORDS_PER_PACKET; i++) {
            const idx = b * LED_RECORDS_PER_PACKET + i;
            if (idx < leds.length) leds[idx] = req.slice(4 + i * 4, 8 + i * 4);
          }
        }
        return set(req);
      }
      case 0x06:
        if (op === 0x01) return set([6, 1, a, b, ...(prof.advanced.get(posKey(a, b)) ?? [0])]);
        if (op === 0x02) {
          if (c2 === 0) prof.advanced.delete(posKey(a, b));
          else prof.advanced.set(posKey(a, b), req.slice(4));
          return set(req);
        }
        break;
      case 0x07:
        if (op === 0x01) return set([7, 1, a, ...(this.macroMeta[a] ?? [])]);
        if (op === 0x02) { if (this.macroMeta[a]) this.macroMeta[a] = req.slice(3, 9); return set(req); }
        if (op === 0x03) {
          const start = b * MACRO_ACTIONS_PER_PAGE * 4;
          return set([7, 3, a, b, ...(this.macroActions[a] ?? []).slice(start, start + MACRO_ACTIONS_PER_PAGE * 4)]);
        }
        if (op === 0x04 && this.macroActions[a]) {
          const start = b * MACRO_ACTIONS_PER_PAGE * 4;
          req.slice(4, 4 + MACRO_ACTIONS_PER_PAGE * 4).forEach((v, i) => { this.macroActions[a][start + i] = v; });
          return set(req);
        }
        break;
    }
    return set([f, op, a, b]);
  }

  private axisRow(type: number, row: number): number[] {
    this.travelTicker?.(performance.now());
    return Array.from({ length: 15 }, (_, col) => {
      const key = keyAt(row, col);
      if (!key) return 0;
      const s = this.live.get(key.id);
      const route = s ? Math.round(mmToUm(s.travel)) : 0;
      switch (type) {
        case 0: return (row === 3 ? ROW3_ADC[col] : 2600 + ((row * 37 + col * 53) % 240)) + Math.round(route * 0.45);
        case 1: return route;
        case 2: {
          const pos = posKey(key.row, key.col);
          if (this.calibrating && route > 3000) { this.newlyCalibrated.add(pos); return 2; }
          return this.axis.get(pos)?.calibrate === 0 ? 0 : 1;
        }
        case 3: return s?.pressed ? 1 : 0;
        default: return 0;
      }
    });
  }

  /**
   * 05 03 is also the live framebuffer: custom LEDs return their colour, the others a stand-in motion pattern
   * (demo only, src/data/ledPatterns.ts, the source the Lighting page's previews use too). Depends on Date.now() and on
   * the demo keys currently pressed (simulatePress), which the reactive modes show.
   */
  /** Demo key presses for the reactive stand-ins: a press starts when a key is first seen pressed; kept 3 s. */
  private ledHeld = new Set<number>();
  private ledPressLog: { id: number; t0: number }[] = [];
  private ledPresses(now: number): { cell: number; age: number }[] {
    const held = new Set<number>();
    for (const [id, s] of this.live) {
      if (!s.pressed) continue;
      held.add(id);
      if (!this.ledHeld.has(id)) this.ledPressLog.push({ id, t0: now });
    }
    this.ledHeld = held;
    this.ledPressLog = this.ledPressLog.filter((p) => now - p.t0 <= 3).slice(-16);
    return this.ledPressLog.flatMap((p) => {
      const key = PHYSICAL_KEYS[p.id];
      return key ? [{ cell: key.row * LED_MATRIX_COLS + key.col, age: now - p.t0 }] : [];
    });
  }

  private ledPacket(prof: MockProfile, area: number, packet: number): number[] {
    const leds = prof.leds[area] ?? [];
    const [open, mode, brightness, speed, direction, paletteIndex] = prof.lightBase[area] ?? [0, 0, 0, 50, 0, 0];
    const pal = paletteIndex > 0 ? (prof.palette[area] ?? []).slice(paletteIndex * 4, paletteIndex * 4 + 3) : null; // B, G, R
    const now = Date.now() / 1000;
    const pattern = open ? frame(area, mode, speed, direction, !pal, now, this.ledPresses(now)) : null;
    const colour = pal ? { r: pal[2] ?? 0, g: pal[1] ?? 0, b: pal[0] ?? 0 } : null;
    const out: number[] = [];
    for (let i = 0; i < LED_RECORDS_PER_PACKET; i++) {
      const idx = packet * LED_RECORDS_PER_PACKET + i;
      const rec = leds[idx];
      if (!rec) { out.push(0, 0, 0, 0); continue; }
      if (rec[3] === 0xff) { out.push(...rec); continue; }
      if (!pattern) { out.push(0, 0, 0, 0); continue; }
      const [r, g, b] = rgb(pattern(idx), colour, brightness / 100);
      out.push(Math.round(b), Math.round(g), Math.round(r), 0); // B, G, R
    }
    return out;
  }
}

export function createMockTransport(opts?: { seed?: DemoSeed; quirks?: MockQuirks; keymapBanks?: boolean }): MockTransport {
  // Fast LED replies in the browser only: the unit tests drive this demo with fake timers.
  const quirks = import.meta.env.DEV ? (opts?.quirks ?? devMockQuirksFromSearch()) : undefined;
  return new MockTransport({
    seed: opts?.seed,
    fastLedReplies: import.meta.env.MODE !== 'test',
    ...(opts?.keymapBanks !== undefined ? { keymapBanks: opts.keymapBanks } : {}),
    ...(quirks ? { quirks } : {}),
  });
}
