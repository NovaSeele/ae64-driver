// Test-only MockTransport subclass for QOL-2 step 2A (`boardRun.ts`).
// Keeps RAM and flash separate (with simulated replug), supports travel reset on advanced writes,
// single/dual keymap banks, fault injection at nth / named / matched frames, and frame-log auditing.

import {
  FAMILY, FIRMWARE_ROWS, LAYER_COUNT, LED_RECORDS_PER_PACKET, MACRO_ACTIONS_PER_PAGE, MACRO_SLOTS,
  MockTransport, PHYSICAL_KEYS, SAVE_GROUP, TransportTimeoutError, UnsafeCommandError,
  supportsIntervalRt,
} from '../../src/protocol';
import type { AdvancedRecord, LedRecord, MacroAction, Performance, PhysicalKey } from '../../src/protocol';
import { checkFrame, isWriteCommand } from '../../src/protocol/safety';
import {
  decodeAdvanced, decodeLightingBase, decodeMacroMeta, decodeMacroPage,
  decodePalette, decodePerformance, decodeProfileName, le16, read16,
} from '../../src/protocol/codec';
import { PROFILE_SLOTS } from '../../src/lib/boardState';
import type { AreaState, BoardContext, LiveBoard, LiveProfile, MacroState } from '../../src/lib/boardState';

export type FrameName =
  | 'getProtocolVersion'
  | 'getDeviceInfo'
  | 'getFeatures'
  | 'getProfileCount'
  | 'getActiveProfile'
  | 'setActiveProfile'
  | 'getProfileName'
  | 'setProfileName'
  | 'getSystemMode'
  | 'setSystemMode'
  | 'getLightingAreas'
  | 'getRtPrecision'
  | 'getRgbSleep'
  | 'setRgbSleep'
  | 'getMacroSpace'
  | 'getShakeOptimization'
  | 'setShakeOptimization'
  | 'getKeymapRow'
  | 'getKeycode'
  | 'setKeycode'
  | 'getPerformance'
  | 'setPerformance'
  | 'getLightingBase'
  | 'setLightingBase'
  | 'getPalette'
  | 'setPalette'
  | 'readLedPage'
  | 'writeLedPage'
  | 'getAdvanced'
  | 'setAdvanced'
  | 'clearAdvanced'
  | 'getMacroMeta'
  | 'setMacroMeta'
  | 'readMacroPage'
  | 'writeMacroPage'
  | 'commit:ALL'
  | 'commit:CALIBRATION'
  | 'commit:PERFORMANCE'
  | 'commit:LIGHTING'
  | 'commit:LAYOUT'
  | 'commit:ADVANCED'
  | 'commit:MACRO'
  | 'commit:AXIS'
  | 'other';

export interface MatchContext {
  /** 1-based index of outgoing frames since last `resetCounters()` / construction. */
  frameIndex: number;
  /** 1-based index of all outgoing write frames (`isWriteCommand`), 0 for reads. */
  writeIndex: number;
  /** 1-based index of data write frames (write frames excluding `02 02` commits and `02 03 02` profile switches), 0 otherwise. */
  dataWriteIndex: number;
  activeProfile: number;
  systemMode: number;
  name: FrameName;
}

export type FaultTrigger =
  | { kind: 'nthFrame'; n: number }
  | { kind: 'nthWrite'; n: number }
  | { kind: 'nthDataWrite'; n: number }
  | { kind: 'named'; name: FrameName; nth?: number }
  | { kind: 'match'; predicate: (req: readonly number[], ctx: MatchContext) => boolean; nth?: number };

export type FaultAction =
  | { type: 'dropReply'; lands: boolean }
  | { type: 'wrongValue' }
  | { type: 'refuse' }
  | { type: 'switchProfile'; to: number; timing?: 'before' | 'after' }
  | { type: 'switchAwayAndBack'; to?: number }
  | { type: 'switchMode'; to?: number; timing?: 'before' | 'after' }
  | { type: 'unplug'; lands?: boolean }
  | { type: 'error'; message?: string };

export interface FaultRule {
  when: FaultTrigger;
  action: FaultAction;
  /** How many times this rule may fire (default 1). */
  times?: number;
}

interface InternalRule {
  rule: FaultRule;
  matched: number;
  fired: number;
  maxFires: number;
}

interface MockProfileInternal {
  name: string;
  keymap: number[][][];
  keymapMac?: number[][][];
  perf: Map<string, number[]>;
  advanced: Map<string, number[]>;
  lightBase: number[][];
  palette: number[][];
  leds: number[][][];
}

interface MockAxisInternal {
  calibrate: number;
  axisV2Id: number;
  axisRangeMax: number;
  axisCoefficient: number;
}

interface MockInternals {
  open: boolean;
  active: number;
  systemMode: number;
  rgbSleep: number;
  shake: boolean;
  profiles: MockProfileInternal[];
  axis: Map<string, MockAxisInternal>;
  macroMeta: number[][];
  macroActions: number[][];
}

interface FlashState {
  profiles: MockProfileInternal[];
  axis: Map<string, MockAxisInternal>;
  macroMeta: number[][];
  macroActions: number[][];
  systemMode: number;
  rgbSleep: number;
  shake: boolean;
}

export interface BoardRunMockOptions {
  seed?: 'max' | 'pro';
  keymapBanks?: boolean;
  resetTravelOnAdvanced?: boolean;
  mutateSwitchOnAdvanced?: { axisV2Id?: number; axisRangeMax?: number; axisCoefficient?: number; calibrate?: number };
  protocolBytes?: readonly [number, number, number, number];
  rtPrecisionUm?: number;
  /** Optional suite-wide sink that receives every outgoing frame from this mock. */
  globalLog?: number[][];
}

const COMMIT_NAMES: Record<number, FrameName> = {
  [SAVE_GROUP.ALL]: 'commit:ALL',
  [SAVE_GROUP.CALIBRATION]: 'commit:CALIBRATION',
  [SAVE_GROUP.PERFORMANCE]: 'commit:PERFORMANCE',
  [SAVE_GROUP.LIGHTING]: 'commit:LIGHTING',
  [SAVE_GROUP.LAYOUT]: 'commit:LAYOUT',
  [SAVE_GROUP.ADVANCED]: 'commit:ADVANCED',
  [SAVE_GROUP.MACRO]: 'commit:MACRO',
  [SAVE_GROUP.AXIS]: 'commit:AXIS',
};

export function frameNameOf(req: readonly number[]): FrameName {
  const [f, op, a, b, c2] = req;
  if (f === FAMILY.DEVICE) {
    if (op === 0x01) return 'getProtocolVersion';
    if (op === 0x02) return 'getDeviceInfo';
    if (op === 0x03) return 'getFeatures';
  } else if (f === FAMILY.GLOBAL) {
    if (op === 0x02) return COMMIT_NAMES[a] ?? 'other';
    if (op === 0x03) {
      if (a === 0x00) return 'getProfileCount';
      if (a === 0x01) return 'getActiveProfile';
      if (a === 0x02) return 'setActiveProfile';
      if (a === 0x03) return 'getProfileName';
      if (a === 0x04) return 'setProfileName';
    }
    if (op === 0x04) {
      if (a === 0x01) return 'getSystemMode';
      if (a === 0x02) return 'setSystemMode';
    }
    if (op === 0x08 && a === 0x00) return 'getLightingAreas';
    if (op === 0x0c && a === 0x00) return 'getRtPrecision';
    if (op === 0x0d) return a === 0x01 ? 'getRgbSleep' : a === 0x00 ? 'setRgbSleep' : 'other';
    if (op === 0x0e && a === 0x00) return 'getMacroSpace';
    if (op === 0x10) return a === 0x01 ? 'getShakeOptimization' : a === 0x00 ? 'setShakeOptimization' : 'other';
  } else if (f === FAMILY.LAYOUT) {
    if (op === 0x01) return 'getKeymapRow';
    if (op === 0x03) return 'getKeycode';
    if (op === 0x04) return 'setKeycode';
  } else if (f === FAMILY.PERFORMANCE) {
    if (op === 0x01) return 'getPerformance';
    if (op === 0x02) return 'setPerformance';
  } else if (f === FAMILY.LIGHTING) {
    if (op === 0x01) return b === 0 ? 'getLightingBase' : b === 1 ? 'getPalette' : 'other';
    if (op === 0x02) return b === 0 ? 'setLightingBase' : b === 1 ? 'setPalette' : 'other';
    if (op === 0x03) return 'readLedPage';
    if (op === 0x04) return 'writeLedPage';
  } else if (f === FAMILY.ADVANCED) {
    if (op === 0x01) return 'getAdvanced';
    if (op === 0x02) return c2 === 0 ? 'clearAdvanced' : 'setAdvanced';
  } else if (f === FAMILY.MACRO) {
    if (op === 0x01) return 'getMacroMeta';
    if (op === 0x02) return 'setMacroMeta';
    if (op === 0x03) return 'readMacroPage';
    if (op === 0x04) return 'writeMacroPage';
  }
  return 'other';
}

export function isDataWriteFrame(req: readonly number[]): boolean {
  if (!isWriteCommand(req)) return false;
  if (req[0] === FAMILY.GLOBAL && req[1] === 0x02) return false;
  if (req[0] === FAMILY.GLOBAL && req[1] === 0x03 && req[2] === 0x02) return false;
  return true;
}

function cloneProfileInternal(p: MockProfileInternal): MockProfileInternal {
  return {
    name: p.name,
    keymap: p.keymap.map((layer) => layer.map((row) => row.slice())),
    ...(p.keymapMac ? { keymapMac: p.keymapMac.map((layer) => layer.map((row) => row.slice())) } : {}),
    perf: new Map(Array.from(p.perf.entries(), ([k, v]) => [k, v.slice()])),
    advanced: new Map(Array.from(p.advanced.entries(), ([k, v]) => [k, v.slice()])),
    lightBase: p.lightBase.map((a) => a.slice()),
    palette: p.palette.map((a) => a.slice()),
    leds: p.leds.map((area) => area.map((rec) => rec.slice())),
  };
}

function cloneAxisMap(axis: Map<string, MockAxisInternal>): Map<string, MockAxisInternal> {
  return new Map(Array.from(axis.entries(), ([k, v]) => [k, { ...v }]));
}

export class BoardRunMock extends MockTransport {
  readonly resetTravelOnAdvanced: boolean;
  readonly hasKeymapBanks: boolean;
  readonly mutateSwitchOnAdvanced?: { axisV2Id?: number; axisRangeMax?: number; axisCoefficient?: number; calibrate?: number };
  readonly protocolBytes?: readonly [number, number, number, number];
  readonly rtPrecisionUm?: number;
  readonly outLog: number[][] = [];
  private globalLog?: number[][];

  private flash: FlashState;
  private rules: InternalRule[] = [];
  private frameCounter = 0;
  private writeCounter = 0;
  private dataWriteCounter = 0;
  private readonly nameCounts = new Map<FrameName, number>();
  /** Number of times armed fault rules actually fired since last `resetCounters()` / `clearFaults()`. */
  faultsFired = 0;

  constructor(opts: BoardRunMockOptions = {}) {
    super({ seed: opts.seed, keymapBanks: opts.keymapBanks, latencyMs: 0 });
    this.resetTravelOnAdvanced = Boolean(opts.resetTravelOnAdvanced);
    this.hasKeymapBanks = Boolean(opts.keymapBanks);
    this.mutateSwitchOnAdvanced = opts.mutateSwitchOnAdvanced;
    this.protocolBytes = opts.protocolBytes;
    this.rtPrecisionUm = opts.rtPrecisionUm;
    this.globalLog = opts.globalLog;
    this.flash = this.captureRamAsFlash();
    this.onPacketRaw((dir, bytes) => {
      if (dir === 'out') {
        const copy = Array.from(bytes);
        this.outLog.push(copy);
        this.globalLog?.push(copy);
      }
    });
  }

  private get mem(): MockInternals {
    return this as unknown as MockInternals;
  }

  private captureRamAsFlash(): FlashState {
    const m = this.mem;
    return {
      profiles: m.profiles.map(cloneProfileInternal),
      axis: cloneAxisMap(m.axis),
      macroMeta: m.macroMeta.map((row) => row.slice()),
      macroActions: m.macroActions.map((row) => row.slice()),
      systemMode: m.systemMode,
      rgbSleep: m.rgbSleep,
      shake: m.shake,
    };
  }

  /** Copies current RAM straight to flash (use after test setup mutations so RAM and flash start equal). */
  syncFlash(): void {
    this.flash = this.captureRamAsFlash();
  }

  /** Simulates USB unplug + replug: reloads RAM from flash (the last committed state of each group) and clears armed faults. */
  simulateReplug(): void {
    const m = this.mem;
    m.profiles.splice(0, m.profiles.length, ...this.flash.profiles.map(cloneProfileInternal));
    m.axis.clear();
    for (const [k, v] of this.flash.axis) m.axis.set(k, { ...v });
    for (let i = 0; i < m.macroMeta.length; i++) m.macroMeta[i] = this.flash.macroMeta[i].slice();
    for (let i = 0; i < m.macroActions.length; i++) m.macroActions[i] = this.flash.macroActions[i].slice();
    m.systemMode = this.flash.systemMode;
    m.rgbSleep = this.flash.rgbSleep;
    m.shake = this.flash.shake;
    m.open = true;
    this.rules = [];
  }

  /** Direct external hardware profile switch (simulates the user pressing a profile key on the keyboard). */
  setHardwareProfile(index: number): void {
    this.mem.active = index;
  }

  /** Direct external hardware system-mode switch (simulates Fn+Win/Mac on the keyboard). */
  setHardwareMode(mode: number): void {
    this.mem.systemMode = mode;
    this.flash.systemMode = mode;
  }

  get hardwareProfile(): number {
    return this.mem.active;
  }

  get hardwareMode(): number {
    return this.mem.systemMode;
  }

  /** Directly injects a raw keycode into both RAM and flash (e.g. factory codes like 0xf200). */
  injectKeycode(profile: number, layer: number, key: PhysicalKey, code: number, bank?: 0 | 1): void {
    const useMac = this.hasKeymapBanks && bank === 1;
    const ramProf = this.mem.profiles[profile];
    const flashProf = this.flash.profiles[profile];
    const ramKm = useMac && ramProf.keymapMac ? ramProf.keymapMac : ramProf.keymap;
    const flashKm = useMac && flashProf.keymapMac ? flashProf.keymapMac : flashProf.keymap;
    ramKm[layer][key.row][key.col] = code;
    flashKm[layer][key.row][key.col] = code;
  }

  /** Directly injects a raw advanced record (bytes 4..) into both RAM and flash (e.g. READONLY MT). */
  injectAdvanced(profile: number, key: PhysicalKey, rawPayload: number[]): void {
    const k = `${key.row}:${key.col}`;
    if (rawPayload.length === 0 || rawPayload[0] === 0) {
      this.mem.profiles[profile].advanced.delete(k);
      this.flash.profiles[profile].advanced.delete(k);
    } else {
      this.mem.profiles[profile].advanced.set(k, rawPayload.slice());
      this.flash.profiles[profile].advanced.set(k, rawPayload.slice());
    }
  }

  /** Directly sets a key's raw travel mode byte in both RAM and flash (e.g. unknown mode 9). */
  injectTravelMode(profile: number, key: PhysicalKey, mode: number): void {
    const k = `${key.row}:${key.col}`;
    const ramRec = this.mem.profiles[profile].perf.get(k);
    if (ramRec) ramRec[0] = mode;
    const flashRec = this.flash.profiles[profile].perf.get(k);
    if (flashRec) flashRec[0] = mode;
  }

  /** Arms a fault rule. */
  addFault(rule: FaultRule): void {
    this.rules.push({ rule, matched: 0, fired: 0, maxFires: rule.times ?? 1 });
  }

  clearFaults(): void {
    this.rules = [];
    this.faultsFired = 0;
  }

  /** Attaches (or clears) a suite-wide frame sink after test setup completes. */
  setGlobalLog(sink: number[][] | undefined): void {
    this.globalLog = sink;
  }

  resetCounters(): void {
    this.frameCounter = 0;
    this.writeCounter = 0;
    this.dataWriteCounter = 0;
    this.nameCounts.clear();
    this.faultsFired = 0;
    this.outLog.length = 0;
    for (const r of this.rules) {
      r.matched = 0;
      r.fired = 0;
    }
  }

  /** Builds a `LiveBoard` snapshot straight from RAM or flash (for the chosen keymap bank) without sending frames. */
  snapshotBoard(source: 'ram' | 'flash', bankMode?: number): LiveBoard {
    const m = this.mem;
    const st = source === 'ram'
      ? {
          profiles: m.profiles,
          axis: m.axis,
          macroMeta: m.macroMeta,
          macroActions: m.macroActions,
          systemMode: m.systemMode,
          rgbSleep: m.rgbSleep,
          shake: m.shake,
        }
      : this.flash;

    const infoReply = this.handle([FAMILY.DEVICE, 0x02]);
    const boardId = ((infoReply[4] << 24) | (infoReply[5] << 16) | (infoReply[6] << 8) | infoReply[7]) >>> 0;
    const boardIdHex = boardId.toString(16).padStart(8, '0');
    const mode = bankMode ?? st.systemMode;

    const profiles: LiveProfile[] = [];
    for (let idx = 0; idx < PROFILE_SLOTS; idx++) {
      const sp = st.profiles[idx];
      const kmSrc = this.hasKeymapBanks && mode === 1 && sp.keymapMac ? sp.keymapMac : sp.keymap;
      const keymap: Record<number, Record<number, number>> = { 0: {}, 1: {}, 2: {}, 3: {} };
      for (let layer = 0; layer < LAYER_COUNT; layer++) {
        for (const row of FIRMWARE_ROWS) {
          for (const k of PHYSICAL_KEYS) {
            if (k.row === row) keymap[layer][k.id] = kmSrc[layer]?.[row]?.[k.col] ?? 0;
          }
        }
      }
      const travel: Record<number, Performance> = {};
      const advanced: Record<number, AdvancedRecord> = {};
      for (const k of PHYSICAL_KEYS) {
        const pos = `${k.row}:${k.col}`;
        const pBytes = sp.perf.get(pos) ?? new Array<number>(16).fill(0);
        const ax = st.axis.get(pos) ?? { calibrate: 0, axisV2Id: 0, axisRangeMax: 0, axisCoefficient: 0 };
        const pBuf = new Uint8Array(64);
        pBuf.set([4, 1, k.row, k.col, ...pBytes, ax.calibrate, ...le16(ax.axisV2Id), ...le16(ax.axisRangeMax), ...le16(ax.axisCoefficient)]);
        travel[k.id] = decodePerformance(pBuf);

        const aBytes = sp.advanced.get(pos) ?? [0];
        const aBuf = new Uint8Array(64);
        aBuf.set([6, 1, k.row, k.col, ...aBytes]);
        advanced[k.id] = decodeAdvanced(aBuf);
      }
      const lighting: AreaState[] = [];
      for (const area of [0, 1]) {
        const bBuf = new Uint8Array(64);
        bBuf.set([5, 1, area, 0, ...(sp.lightBase[area] ?? [])]);
        const palBuf = new Uint8Array(64);
        palBuf.set([5, 1, area, 1, ...(sp.palette[area] ?? [])]);
        const rawLeds = sp.leds[area] ?? [];
        const leds: LedRecord[] = rawLeds.map((rec) => ({ r: rec[2] ?? 0, g: rec[1] ?? 0, b: rec[0] ?? 0, custom: rec[3] === 0xff }));
        lighting.push({ area, base: decodeLightingBase(bBuf), palette: decodePalette(palBuf), leds });
      }
      const nameBuf = new Uint8Array(64);
      nameBuf.set([2, 3, 3, idx, ...new TextEncoder().encode(sp.name)]);
      profiles.push({ index: idx, name: decodeProfileName(nameBuf), keymap, travel, advanced, lighting });
    }

    const macros: MacroState[] = [];
    for (let slot = 0; slot < MACRO_SLOTS; slot++) {
      const mBuf = new Uint8Array(64);
      mBuf.set([7, 1, slot, ...(st.macroMeta[slot] ?? [])]);
      const meta = decodeMacroMeta(mBuf);
      const actions: MacroAction[] = [];
      if (meta.valid && meta.actionCount > 0) {
        const raw = st.macroActions[slot] ?? [];
        for (let page = 0; page * MACRO_ACTIONS_PER_PAGE < meta.actionCount; page++) {
          const pBuf = new Uint8Array(64);
          const start = page * MACRO_ACTIONS_PER_PAGE * 4;
          pBuf.set([7, 3, slot, page, ...raw.slice(start, start + MACRO_ACTIONS_PER_PAGE * 4)]);
          actions.push(...decodeMacroPage(pBuf));
        }
      }
      macros.push({ meta, actions: actions.slice(0, meta.valid ? meta.actionCount : 0) });
    }

    return {
      boardIdHex,
      settings: { systemMode: mode, rgbSleep: st.rgbSleep, shakeOptimization: st.shake },
      macros,
      profiles,
    };
  }

  /** Builds a `BoardContext` directly from this mock's capabilities (without sending frames). */
  snapshotContext(): BoardContext {
    const verReply = this.protocolBytes
      ? Uint8Array.from([0x01, 0x01, ...this.protocolBytes])
      : this.handle([FAMILY.DEVICE, 0x01]);
    const infoReply = this.handle([FAMILY.DEVICE, 0x02]);
    const areasReply = this.handle([FAMILY.GLOBAL, 0x08, 0x00]);
    const precReply = this.rtPrecisionUm !== undefined
      ? Uint8Array.from([0x02, 0x0c, 0x00, this.rtPrecisionUm])
      : this.handle([FAMILY.GLOBAL, 0x0c, 0x00]);
    const macroReply = this.handle([FAMILY.GLOBAL, 0x0e, 0x00]);
    const boardId = ((infoReply[4] << 24) | (infoReply[5] << 16) | (infoReply[6] << 8) | infoReply[7]) >>> 0;
    return {
      boardIdHex: boardId.toString(16).padStart(8, '0'),
      keys: PHYSICAL_KEYS,
      firmware: Array.from(infoReply.slice(8, 12)).join('.'),
      intervalRt: supportsIntervalRt({ main: verReply[2], sub: verReply[3], hardware: verReply[4], software: verReply[5] }),
      rtPrecision: precReply[3] / 1000,
      areas: [
        { modes: areasReply[5] ?? 19, leds: this.ledCount(0) },
        { modes: areasReply[9] ?? 5, leds: this.ledCount(1) },
      ],
      macroSpace: { count: macroReply[3], capacity: read16(macroReply, 4) },
    };
  }

  private applyFrame(req: number[]): Uint8Array {
    if (this.protocolBytes && req[0] === FAMILY.DEVICE && req[1] === 0x01) {
      const out = new Uint8Array(64);
      out.set([0x01, 0x01, ...this.protocolBytes]);
      return out;
    }
    if (this.rtPrecisionUm !== undefined && req[0] === FAMILY.GLOBAL && req[1] === 0x0c && req[2] === 0x00) {
      const out = new Uint8Array(64);
      out.set([0x02, 0x0c, 0x00, this.rtPrecisionUm]);
      return out;
    }

    const reply = this.handle(req);
    const m = this.mem;

    // Firmware side-effects on 06 02 (advanced write)
    if ((this.resetTravelOnAdvanced || this.mutateSwitchOnAdvanced) && req[0] === FAMILY.ADVANCED && req[1] === 0x02) {
      const row = req[2];
      const col = req[3];
      if (this.resetTravelOnAdvanced) {
        const cur = this.handle([FAMILY.PERFORMANCE, 0x01, row, col]);
        const nextAxis = (cur[19] + 1) & 0xff;
        const resetReq = [
          FAMILY.PERFORMANCE, 0x02, row, col,
          0,
          0xd0, 0x07,
          0xd0, 0x07,
          0xe8, 0x03,
          0xf4, 0x01,
          0xf4, 0x01,
          0x64, 0x00,
          0x64, 0x00,
          nextAxis,
          cur[20], cur[21], cur[22], cur[23], cur[24], cur[25], cur[26],
        ];
        this.handle(resetReq);
      }
      if (this.mutateSwitchOnAdvanced) {
        const ax = m.axis.get(`${row}:${col}`);
        if (ax) {
          if (this.mutateSwitchOnAdvanced.calibrate !== undefined) ax.calibrate = this.mutateSwitchOnAdvanced.calibrate;
          if (this.mutateSwitchOnAdvanced.axisV2Id !== undefined) ax.axisV2Id = this.mutateSwitchOnAdvanced.axisV2Id;
          if (this.mutateSwitchOnAdvanced.axisRangeMax !== undefined) ax.axisRangeMax = this.mutateSwitchOnAdvanced.axisRangeMax;
          if (this.mutateSwitchOnAdvanced.axisCoefficient !== undefined) ax.axisCoefficient = this.mutateSwitchOnAdvanced.axisCoefficient;
        }
      }
    }

    // Mirror immediate-flash writes and save-group commits into `this.flash`
    const [f, op, a, b] = req;
    if (f === FAMILY.GLOBAL) {
      if (op === 0x03 && a === 0x04 && this.flash.profiles[b] && m.profiles[b]) {
        this.flash.profiles[b].name = m.profiles[b].name;
      } else if (op === 0x04 && a === 0x02) {
        this.flash.systemMode = m.systemMode;
      } else if (op === 0x0d && a === 0x00) {
        this.flash.rgbSleep = m.rgbSleep;
      } else if (op === 0x10 && a === 0x00) {
        this.flash.shake = m.shake;
      } else if (op === 0x02) {
        this.commitGroupToFlash(a);
      }
    }
    return reply;
  }

  private commitGroupToFlash(group: number): void {
    const m = this.mem;
    const p = m.active;
    const ramP = m.profiles[p];
    const flP = this.flash.profiles[p];
    switch (group) {
      case SAVE_GROUP.PERFORMANCE:
        if (ramP && flP) flP.perf = new Map(Array.from(ramP.perf.entries(), ([k, v]) => [k, v.slice()]));
        this.flash.axis = cloneAxisMap(m.axis);
        break;
      case SAVE_GROUP.LIGHTING:
        if (ramP && flP) {
          flP.lightBase = ramP.lightBase.map((x) => x.slice());
          flP.palette = ramP.palette.map((x) => x.slice());
          flP.leds = ramP.leds.map((area) => area.map((rec) => rec.slice()));
        }
        break;
      case SAVE_GROUP.LAYOUT:
        if (ramP && flP) {
          if (this.hasKeymapBanks && m.systemMode === 1 && ramP.keymapMac) {
            flP.keymapMac = ramP.keymapMac.map((layer) => layer.map((row) => row.slice()));
          } else {
            flP.keymap = ramP.keymap.map((layer) => layer.map((row) => row.slice()));
          }
        }
        break;
      case SAVE_GROUP.ADVANCED:
        if (ramP && flP) flP.advanced = new Map(Array.from(ramP.advanced.entries(), ([k, v]) => [k, v.slice()]));
        break;
      case SAVE_GROUP.MACRO:
        this.flash.macroMeta = m.macroMeta.map((row) => row.slice());
        this.flash.macroActions = m.macroActions.map((row) => row.slice());
        break;
      case SAVE_GROUP.ALL:
        this.flash = this.captureRamAsFlash();
        break;
    }
  }

  /** Corrupts the RAM record written by `req` (for write frames) or mutates `reply` (for read frames). */
  private corruptWrongValue(req: number[], reply: Uint8Array): void {
    const m = this.mem;
    const prof = m.profiles[m.active];
    const [f, op, a, b, c2] = req;

    if (!isWriteCommand(req)) {
      // Read-back frame corruption (does not change RAM, causes diffSection to see wrong value).
      if (f === FAMILY.LAYOUT && op === 0x01) {
        const key = PHYSICAL_KEYS.find((k) => k.row === b);
        if (key) {
          const off = 4 + key.col * 2;
          reply[off] = (reply[off] ^ 0x01) & 0xff;
        }
      } else if (f === FAMILY.PERFORMANCE && op === 0x01) {
        reply[5] = (reply[5] + 100) & 0xff; // normalPress low byte
      } else if (f === FAMILY.ADVANCED && op === 0x01) {
        reply[4] = reply[4] === 0 ? 1 : 0; // flip NONE <-> DKS
      } else if (f === FAMILY.LIGHTING && op === 0x01 && b === 0) {
        reply[6] = reply[6] === 50 ? 51 : 50; // brightness
      } else if (f === FAMILY.LIGHTING && op === 0x01 && b === 1) {
        reply[6] = (reply[6] ^ 0x01) & 0xff; // palette r
      } else if (f === FAMILY.LIGHTING && op === 0x03) {
        reply[7] = 0xff; // force custom flag + mutate R
        reply[6] = (reply[6] ^ 0x55) & 0xff;
      } else if (f === FAMILY.MACRO && op === 0x01) {
        reply[6] = (reply[6] + 1) & 0xff; // repeatCount
        reply[3] = 1;
        if (reply[4] === 0 && reply[5] === 0) reply[4] = 1;
      } else if (f === FAMILY.MACRO && op === 0x03) {
        reply[4] = (reply[4] ^ 0x01) & 0xff;
      } else if (f === FAMILY.GLOBAL && op === 0x03 && a === 0x03) {
        reply[4] = reply[4] === 0x58 ? 0x59 : 0x58; // 'X' / 'Y'
      } else if (f === FAMILY.GLOBAL && op === 0x0d && a === 0x01) {
        reply[3] = (reply[3] + 1) & 0xff;
      } else if (f === FAMILY.GLOBAL && op === 0x10 && a === 0x01) {
        reply[3] = reply[3] ? 0 : 1;
      }
      return;
    }

    // Write frame corruption: alter the stored RAM value so read-back catches it!
    if (f === FAMILY.LAYOUT && op === 0x04) {
      const km = this.hasKeymapBanks && m.systemMode === 1 && prof.keymapMac ? prof.keymapMac : prof.keymap;
      const cur = km[a]?.[b]?.[c2] ?? 0;
      if (km[a]?.[b]) km[a][b][c2] = cur === 0x001b ? 0x001c : 0x001b;
    } else if (f === FAMILY.PERFORMANCE && op === 0x02) {
      const rec = prof.perf.get(`${a}:${b}`);
      if (rec) {
        const curUm = read16(rec, 1);
        const nextUm = curUm === 1500 ? 1700 : 1500;
        const [lo, hi] = le16(nextUm);
        rec[1] = lo; rec[2] = hi; rec[3] = lo; rec[4] = hi;
      }
    } else if (f === FAMILY.ADVANCED && op === 0x02) {
      const k = `${a}:${b}`;
      if (c2 === 0) {
        // Was supposed to clear: put a valid DKS record instead so put-back can still clear it cleanly.
        prof.advanced.set(k, [1, 0x04, 0, 0, 0, 0, 0, 0, 0, 0x01, 0, 0, 0, 0xe8, 0x03, 0xc4, 0x09]);
      } else {
        // Was supposed to set: drop it back to NONE.
        prof.advanced.delete(k);
      }
    } else if (f === FAMILY.LIGHTING && op === 0x02 && b === 0) {
      if (prof.lightBase[a]) prof.lightBase[a][2] = prof.lightBase[a][2] === 42 ? 43 : 42;
    } else if (f === FAMILY.LIGHTING && op === 0x02 && b === 1) {
      if (prof.palette[a]) prof.palette[a][2] = (prof.palette[a][2] ^ 0x11) & 0xff;
    } else if (f === FAMILY.LIGHTING && op === 0x04) {
      const idx = b * LED_RECORDS_PER_PACKET;
      const led = prof.leds[a]?.[idx];
      if (led) {
        led[3] = 0xff;
        led[2] = (led[2] ^ 0x33) & 0xff;
      }
    } else if (f === FAMILY.MACRO && op === 0x02) {
      const meta = m.macroMeta[a];
      if (meta) {
        if (read16(meta, 1) === 0) {
          // Was clearing slot: store 1 action instead
          meta[0] = 1; meta[1] = 1; meta[2] = 0; meta[3] = 1; meta[4] = 0; meta[5] = 0;
          m.macroActions[a] = [0x04, 0x00, 0x0a, 0x80];
        } else {
          meta[3] = meta[3] === 7 ? 8 : 7; // wrong repeatCount
        }
      }
    } else if (f === FAMILY.MACRO && op === 0x04) {
      const start = b * MACRO_ACTIONS_PER_PAGE * 4;
      if (m.macroActions[a] && start < m.macroActions[a].length) {
        m.macroActions[a][start] = (m.macroActions[a][start] === 0x1d ? 0x1c : 0x1d);
      }
    } else if (f === FAMILY.GLOBAL && op === 0x03 && a === 0x04 && m.profiles[b]) {
      m.profiles[b].name = m.profiles[b].name === 'WrongName' ? 'WrongName2' : 'WrongName';
      this.flash.profiles[b].name = m.profiles[b].name;
    } else if (f === FAMILY.GLOBAL && op === 0x0d && a === 0x00) {
      m.rgbSleep = m.rgbSleep === 99 ? 98 : 99;
      this.flash.rgbSleep = m.rgbSleep;
    } else if (f === FAMILY.GLOBAL && op === 0x10 && a === 0x00) {
      m.shake = !m.shake;
      this.flash.shake = m.shake;
    }
  }

  private pickMatchingRule(req: number[], ctx: MatchContext, nameCount: number): InternalRule | null {
    for (const entry of this.rules) {
      if (entry.fired >= entry.maxFires) continue;
      const w = entry.rule.when;
      let hit = false;
      if (w.kind === 'nthFrame') hit = ctx.frameIndex === w.n;
      else if (w.kind === 'nthWrite') hit = ctx.writeIndex === w.n;
      else if (w.kind === 'nthDataWrite') hit = ctx.dataWriteIndex === w.n;
      else if (w.kind === 'named') {
        if (ctx.name === w.name) {
          hit = nameCount >= (w.nth ?? 1);
        }
      } else if (w.kind === 'match') {
        if (w.predicate(req, ctx)) {
          entry.matched++;
          hit = entry.matched >= (w.nth ?? 1);
        }
      }
      if (hit) return entry;
    }
    return null;
  }

  protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
    const req = Array.from(frame);
    this.frameCounter++;
    const isWrite = isWriteCommand(req);
    const isDataWrite = isDataWriteFrame(req);
    if (isWrite) this.writeCounter++;
    if (isDataWrite) this.dataWriteCounter++;

    const name = frameNameOf(req);
    const nameCount = (this.nameCounts.get(name) ?? 0) + 1;
    this.nameCounts.set(name, nameCount);

    const ctx: MatchContext = {
      frameIndex: this.frameCounter,
      writeIndex: isWrite ? this.writeCounter : 0,
      dataWriteIndex: isDataWrite ? this.dataWriteCounter : 0,
      activeProfile: this.mem.active,
      systemMode: this.mem.systemMode,
      name,
    };

    const hit = this.pickMatchingRule(req, ctx, nameCount);
    if (!hit) return Promise.resolve(this.applyFrame(req));

    hit.fired++;
    this.faultsFired++;
    const act = hit.rule.action;

    switch (act.type) {
      case 'dropReply':
        if (act.lands) this.applyFrame(req);
        return Promise.reject(new TransportTimeoutError(req));

      case 'wrongValue': {
        const reply = this.applyFrame(req);
        this.corruptWrongValue(req, reply);
        return Promise.resolve(reply);
      }

      case 'refuse':
        return Promise.reject(new UnsafeCommandError(req, 'mock refused frame'));

      case 'switchProfile': {
        const timing = act.timing ?? 'before';
        if (timing === 'before') this.mem.active = act.to;
        const reply = this.applyFrame(req);
        if (timing === 'after') this.mem.active = act.to;
        return Promise.resolve(reply);
      }

      case 'switchAwayAndBack': {
        const prev = this.mem.active;
        const other = act.to !== undefined && act.to !== prev ? act.to : (prev + 1) % PROFILE_SLOTS;
        this.mem.active = other;
        const reply = this.applyFrame(req);
        this.mem.active = prev;
        return Promise.resolve(reply);
      }

      case 'switchMode': {
        const timing = act.timing ?? 'before';
        const nextMode = act.to ?? (this.mem.systemMode === 0 ? 1 : 0);
        if (timing === 'before') {
          this.mem.systemMode = nextMode;
          this.flash.systemMode = nextMode;
        }
        const reply = this.applyFrame(req);
        if (timing === 'after') {
          this.mem.systemMode = nextMode;
          this.flash.systemMode = nextMode;
        }
        return Promise.resolve(reply);
      }

      case 'unplug':
        if (act.lands) this.applyFrame(req);
        this.unplug();
        return Promise.reject(new Error('disconnected'));

      case 'error':
        return Promise.reject(new Error(act.message ?? 'mock IO error'));
    }
  }
}

// ------------------------------------------------------------------ Frame-log safety audit

const FORBIDDEN_PREFIXES: readonly (readonly number[])[] = [
  [FAMILY.GLOBAL, 0x01],       // factory reset
  [FAMILY.GLOBAL, 0x05, 0x02], // polling rate write
  [FAMILY.GLOBAL, 0x06],       // calibration
  [FAMILY.GLOBAL, 0x07],       // switch list
  [FAMILY.GLOBAL, 0x09],       // reserved/legacy global
];

const ALLOWED_RUN_WRITE_PREFIXES: readonly (readonly number[])[] = [
  [FAMILY.GLOBAL, 0x02],       // commit
  [FAMILY.GLOBAL, 0x03, 0x02], // setActiveProfile
  [FAMILY.GLOBAL, 0x03, 0x04], // setProfileName
  [FAMILY.GLOBAL, 0x04, 0x02], // setSystemMode
  [FAMILY.GLOBAL, 0x0d, 0x00], // setRgbSleep
  [FAMILY.GLOBAL, 0x10, 0x00], // setShakeOptimization
  [FAMILY.LAYOUT, 0x04],       // setKeycode
  [FAMILY.PERFORMANCE, 0x02],  // setPerformance
  [FAMILY.LIGHTING, 0x02],     // setLightingBase / setPalette
  [FAMILY.LIGHTING, 0x04],     // writeLedPage
  [FAMILY.ADVANCED, 0x02],     // set / clear advanced
  [FAMILY.MACRO, 0x02],        // setMacroMeta
  [FAMILY.MACRO, 0x04],        // writeMacroPage
];

const ALLOWED_READ_WRITE_PREFIXES: readonly (readonly number[])[] = [
  [FAMILY.GLOBAL, 0x03, 0x02], // setActiveProfile only
];

function hexPrefix(frame: readonly number[]): string {
  return frame.slice(0, 4).map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
}

/**
 * Verifies every outgoing frame in `log` passes `checkFrame`, never sends forbidden commands
 * (02 01, 02 05 02, 02 06, 02 07, 02 09, 08, 10), and only sends write commands permitted for `kind`.
 */
export function auditFrameLog(log: readonly (readonly number[])[], kind: 'read' | 'run'): string | null {
  const allowedWrites = kind === 'read' ? ALLOWED_READ_WRITE_PREFIXES : ALLOWED_RUN_WRITE_PREFIXES;
  for (let i = 0; i < log.length; i++) {
    const frame = log[i];
    if (frame[0] === 0x08 || frame[0] === 0x10) {
      return `frame #${i}: forbidden family ${hexPrefix(frame)}`;
    }
    if (FORBIDDEN_PREFIXES.some((p) => p.every((b, idx) => frame[idx] === b))) {
      return `frame #${i}: forbidden command ${hexPrefix(frame)}`;
    }
    try {
      checkFrame(frame);
    } catch (err) {
      return `frame #${i}: checkFrame refused ${hexPrefix(frame)}: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (isWriteCommand(frame)) {
      const ok = allowedWrites.some((p) => p.every((b, idx) => frame[idx] === b));
      if (!ok) return `frame #${i}: unexpected ${kind} write ${hexPrefix(frame)}`;
    }
  }
  return null;
}

