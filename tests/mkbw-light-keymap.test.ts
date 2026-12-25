// MKB-W step 3a part 2: generic (non-AE64) writes for Lighting and Keymap (DESIGN §14.6–§14.8, §14.13, §14.14, §16.3 RG2/RG3, §17 v6.47, v6.47b, v6.47c, v6.47d).
// Covers T1–T15 (P3A-1, P3A-2, P3A-4, v6.47d) and kills MW1-1, MW2-2..MW2-4, MW3-1, MW3-3, MW3-9, MW3-11, MW3-14, MW6-7, MW6-8, K3, MW3A2-1..MW3A2-20, MW3A-22, MW3A-23, MW3A-25, MW3A-26.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, getActivePinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  BaseTransport,
  GenericMockTransport,
  LED_MATRIX_COLS,
  LED_RECORDS_PER_PACKET,
  MockTransport,
  PALETTE_SIZE,
  PHYSICAL_KEYS,
  SAVE_GROUP,
  keycodeLabel,
} from '../src/protocol';
import type { GenericMockName, GenericMockOptions, LedRecord, LightingBase, PaletteEntry, Performance } from '../src/protocol';
import * as mockGenericMod from '../src/protocol/mockGeneric';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import type { SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { isProfilePoll } from './helpers/profilePoll';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

let restorePoll: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

const isCommitFrame = (req: readonly number[]): boolean => req[0] === 0x02 && req[1] === 0x02;
const isNonCommitWrite = (req: readonly number[]): boolean => isWriteCommand(req) && !isCommitFrame(req);

function hexPrefix(req: readonly number[], len = 4): string {
  return req.slice(0, len).map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
}

function createFreshApp() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const device = useDeviceStore();
  const sync = useSyncStore();
  const history = useHistoryStore();
  const lighting = useLightingStore();
  const keymap = useKeymapStore();
  return { pinia, device, sync, history, lighting, keymap };
}

async function connectMax() {
  const app = createFreshApp();
  await app.device.connectDemo('max');
  const mock = app.device.transport as MockTransport;
  (mock as unknown as { latencyMs: number }).latencyMs = 0;
  const outFrames: number[][] = [];
  const offRaw = mock.onPacketRaw((dir, bytes) => {
    if (dir === 'out') outFrames.push(Array.from(bytes));
  });
  return { ...app, mock, outFrames, offRaw };
}

async function connectGenericAndEnable(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions = {},
) {
  const app = createFreshApp();
  const mkbw = useMkbwStore();
  await app.device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = app.device.transport as GenericMockTransport;
  await waitForAutoWrites(mkbw);
  clearToasts();
  return { ...app, mkbw, mock };
}

async function reconnectGenericMock(mock: GenericMockTransport, name: GenericMockName = 'g60') {
  const spy = vi.spyOn(mockGenericMod, 'createGenericMock').mockReturnValueOnce(mock);
  try {
    await useDeviceStore().connectGenericMock(name, { latencyMs: 0 });
  } finally {
    spy.mockRestore();
  }
}

async function expectZeroWritesSince(mock: GenericMockTransport, startIdx: number): Promise<void> {
  await useSyncStore().flush().catch(() => undefined);
  await flushPromises();
  const writes = mock.frameLog.slice(startIdx).filter((e) => isWriteCommand(e.req));
  expect(writes).toEqual([]);
}

function makePerfEditJob(row: number, col: number, before: Performance, nextPress: number, profile = 0): SyncJob {
  const next: Performance = { ...before, normalPress: nextPress, normalRelease: nextPress };
  return {
    key: `perf:${profile}:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    atOnce: false,
    label: `Travel ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: async (t) => { await t.setPerformance({ row, col }, next); },
    verify: async (t) => {
      const got = await t.getPerformance({ row, col });
      return Math.round(got.normalPress * 1000) === Math.round(next.normalPress * 1000);
    },
  };
}

beforeEach(() => { fastShortTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

beforeEach(() => {
  installLocks();
  localStorage.clear();
  setLocale('vi');
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  if (getActivePinia()) {
    try {
      await useDeviceStore().disconnect({ flush: false });
    } catch {
      // ignore disconnect errors in cleanup
    }
    clearToasts();
  }
  await flushPromises();
  restorePoll?.();
  restorePoll = null;
  vi.restoreAllMocks();
  localStorage.clear();
  removeLocks();
});

// ========================================================================= T1: RG2 Lighting base
describe('T1 — RG2 Lighting base (max vs gmax)', () => {
  it('T1a: lighting base write and commit frames are byte-identical between max and gmax with only D3/D4 extras (kills MW1-1, MW3A2-1)', async () => {
    const patch: Partial<LightingBase> = { brightness: 60, speed: 35, mode: 2, direction: 1, paletteIndex: 2 };

    // 1. AE64 max path
    const ae = await connectMax();
    const runGenericSpy = vi.spyOn(ae.sync, 'runGenericBatch');
    await ae.lighting.load();
    const aeStart = ae.outFrames.length;
    ae.lighting.applyBase(0, patch, 'RG2 base');
    await ae.sync.flush();
    const aeWindow = ae.outFrames.slice(aeStart);
    ae.offRaw();
    expect(runGenericSpy).not.toHaveBeenCalled();
    await ae.device.disconnect({ flush: false });

    // 2. Generic gmax path
    localStorage.clear();
    const gen = await connectGenericAndEnable('gmax');
    await gen.lighting.load();
    const genStart = gen.mock.frameLog.length;
    gen.lighting.applyBase(0, patch, 'RG2 base');
    await gen.sync.flush();
    const genWindow = gen.mock.frameLog.slice(genStart).map((e) => e.req);

    // Filtered write frames & commit frames must be 100% byte-identical in content and order
    const aeWrites = aeWindow.filter(isNonCommitWrite);
    const genWrites = genWindow.filter(isNonCommitWrite);
    expect(aeWrites).toHaveLength(1);
    expect(genWrites).toEqual(aeWrites);
    expect(hexPrefix(genWrites[0], 4)).toBe('05 02 00 00');

    const aeCommits = aeWindow.filter(isCommitFrame);
    const genCommits = genWindow.filter(isCommitFrame);
    expect(aeCommits).toHaveLength(1);
    expect(genCommits).toEqual(aeCommits);
    expect(hexPrefix(genCommits[0], 3)).toBe('02 02 03');

    // Every other frame in the generic window is D3 (05 01 00 00 before commit) or D4 (02 03 01 at step 1/4/6)
    const genExtras = genWindow.filter((r) => !isWriteCommand(r));
    expect(genExtras.map((r) => hexPrefix(r, 4))).toEqual([
      '02 03 01 00', // step 1
      '05 01 00 00', // D3 read-back
      '02 03 01 00', // step 4 (D4)
      '02 03 01 00', // step 6 (D4)
    ]);
    const readBackIdx = genWindow.findIndex((r) => hexPrefix(r, 4) === '05 01 00 00');
    const commitIdx = genWindow.findIndex(isCommitFrame);
    expect(readBackIdx).toBeGreaterThan(-1);
    expect(readBackIdx).toBeLessThan(commitIdx);

    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.sessionStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });

  it('T1b: generic baseJob.verify rejects mismatched read.area via lightBaseEqual and sets board stop (kills MW3A2-2)', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.lighting.load();

    const origGetBase = gen.mock.getLightingBase.bind(gen.mock);
    vi.spyOn(gen.mock, 'getLightingBase').mockImplementationOnce(async (area) => {
      const rec = await origGetBase(area);
      return { ...rec, area: 1 };
    });

    const start = gen.mock.frameLog.length;
    gen.lighting.applyBase(0, { brightness: 55 }, 'Area mismatch');
    await expect(gen.sync.flush()).rejects.toThrow();

    expect(gen.mkbw.boardStop).not.toBeNull();
    expect(gen.mock.frameLog.slice(start).filter((e) => isCommitFrame(e.req))).toHaveLength(0);
    expect(gen.mkbw.journal).toHaveLength(1);
    expect(gen.mkbw.journal[0].state).toBe('stray');
  });
});

// ========================================================================= T2: RG2 Palette
describe('T2 — RG2 Palette (max vs gmax)', () => {
  it('T2a: default palette write and commit frames are byte-identical between max and gmax (kills MW1-1, MW3A2-3)', async () => {
    const ae = await connectMax();
    const runGenericSpy = vi.spyOn(ae.sync, 'runGenericBatch');
    await ae.lighting.load();
    const aeStart = ae.outFrames.length;
    ae.lighting.applyPaletteColor(0, 1, { r: 12, g: 34, b: 56 }, 'RG2 palette');
    await ae.sync.flush();
    const aeWindow = ae.outFrames.slice(aeStart);
    ae.offRaw();
    expect(runGenericSpy).not.toHaveBeenCalled();
    await ae.device.disconnect({ flush: false });

    localStorage.clear();
    const gen = await connectGenericAndEnable('gmax');
    await gen.lighting.load();
    const genStart = gen.mock.frameLog.length;
    gen.lighting.applyPaletteColor(0, 1, { r: 12, g: 34, b: 56 }, 'RG2 palette');
    await gen.sync.flush();
    const genWindow = gen.mock.frameLog.slice(genStart).map((e) => e.req);

    const aeWrites = aeWindow.filter(isNonCommitWrite);
    const genWrites = genWindow.filter(isNonCommitWrite);
    expect(aeWrites).toHaveLength(1);
    expect(genWrites).toEqual(aeWrites);
    expect(hexPrefix(genWrites[0], 4)).toBe('05 02 00 01');

    const aeCommits = aeWindow.filter(isCommitFrame);
    const genCommits = genWindow.filter(isCommitFrame);
    expect(aeCommits).toHaveLength(1);
    expect(genCommits).toEqual(aeCommits);

    const readBackIdx = genWindow.findIndex((r) => hexPrefix(r, 4) === '05 01 00 01');
    const commitIdx = genWindow.findIndex(isCommitFrame);
    expect(readBackIdx).toBeGreaterThan(-1);
    expect(readBackIdx).toBeLessThan(commitIdx);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });

  it('T2b: non-zero palette hue bytes are preserved byte-for-byte identically on max and gmax (kills MW2-4)', async () => {
    const hues = [11, 22, 33, 44, 55, 66, 77, 88];
    const seededPal: PaletteEntry[] = [
      { r: 255, g: 0, b: 0, hue: hues[0] },
      { r: 0, g: 255, b: 0, hue: hues[1] },
      { r: 255, g: 255, b: 0, hue: hues[2] },
      { r: 0, g: 0, b: 255, hue: hues[3] },
      { r: 255, g: 0, b: 255, hue: hues[4] },
      { r: 0, g: 255, b: 255, hue: hues[5] },
      { r: 255, g: 255, b: 255, hue: hues[6] },
      { r: 0, g: 0, b: 0, hue: hues[7] },
    ];
    const palBytes = seededPal.flatMap((c) => [c.b, c.g, c.r, c.hue]);

    // 1. AE64 max seeded with non-zero hues
    const ae = await connectMax();
    await ae.mock.setPalette(0, seededPal);
    await ae.lighting.load(true);
    const aeStart = ae.outFrames.length;
    ae.lighting.applyPaletteColor(0, 1, { r: 12, g: 34, b: 56 }, 'RG2 hue palette');
    await ae.sync.flush();
    const aeWrite = ae.outFrames.slice(aeStart).find(isNonCommitWrite)!;
    ae.offRaw();
    await ae.device.disconnect({ flush: false });

    // 2. Generic gmax seeded with identical non-zero hues via reply override
    localStorage.clear();
    const currentBytes = palBytes.slice();
    const gen = await connectGenericAndEnable('gmax', {
      overrideReply: (req) => {
        if (req[0] === 0x05 && req[1] === 0x01 && req[2] === 0x00 && req[3] === 0x01) {
          return [0x05, 0x01, 0x00, 0x01, ...currentBytes];
        }
        if (req[0] === 0x05 && req[1] === 0x02 && req[2] === 0x00 && req[3] === 0x01) {
          for (let i = 0; i < PALETTE_SIZE * 4; i++) currentBytes[i] = req[4 + i];
          return Array.from(req);
        }
        return undefined;
      },
    });
    await gen.lighting.load(true);
    const genStart = gen.mock.frameLog.length;
    gen.lighting.applyPaletteColor(0, 1, { r: 12, g: 34, b: 56 }, 'RG2 hue palette');
    await gen.sync.flush();
    const genWrite = gen.mock.frameLog.slice(genStart).map((e) => e.req).find(isNonCommitWrite)!;

    expect(genWrite).toEqual(aeWrite);
    for (let i = 0; i < PALETTE_SIZE; i++) {
      expect(genWrite[4 + i * 4 + 3]).toBe(hues[i]);
    }
  });
});

// ========================================================================= T3: RG2 Per-key LED colour
describe('T3 — RG2 Per-key LED colour (max vs gmax)', () => {
  it('T3a: 100% byte-for-byte parity (max area 0 off vs gmax effectColours) on non-Space key Esc (kills MW1-1, MW2-3, MW3A2-4, MW3A2-5)', async () => {
    // 1. AE64 max with area 0 off so flag-00 cells read [0, 0, 0, 0]
    const ae = await connectMax();
    const runGenericSpy = vi.spyOn(ae.sync, 'runGenericBatch');
    await ae.lighting.load();
    ae.lighting.applyBase(0, { open: false }, 'Area 0 off');
    await ae.sync.flush();
    await ae.lighting.load(true);
    const aeEsc = ae.device.keys.find((k) => k.row === 1 && k.col === 0)!;

    const aeStart = ae.outFrames.length;
    ae.lighting.applyKeyColors([aeEsc.id], { r: 10, g: 200, b: 90 }, 'RG2 led');
    await ae.sync.flush();
    const aeWindow = ae.outFrames.slice(aeStart);
    ae.offRaw();
    expect(runGenericSpy).not.toHaveBeenCalled();
    await ae.device.disconnect({ flush: false });

    // 2. Generic gmax with quirks: { effectColours: true }
    localStorage.clear();
    const gen = await connectGenericAndEnable('gmax', { quirks: { effectColours: true } });
    await gen.lighting.load();
    const genEsc = gen.device.keys.find((k) => k.row === 1 && k.col === 0)!;

    const genStart = gen.mock.frameLog.length;
    gen.lighting.applyKeyColors([genEsc.id], { r: 10, g: 200, b: 90 }, 'RG2 led');
    await gen.sync.flush();
    const genWindow = gen.mock.frameLog.slice(genStart).map((e) => e.req);

    const aeWrites = aeWindow.filter(isNonCommitWrite);
    const genWrites = genWindow.filter(isNonCommitWrite);
    expect(aeWrites).toHaveLength(9);
    expect(genWrites).toEqual(aeWrites);

    // Page 8 past-count slots (6..14, indices 126..134) must be all-zero with flag 00
    const page8 = genWrites[8];
    expect(hexPrefix(page8, 4)).toBe('05 04 00 08');
    for (let slot = 6; slot < LED_RECORDS_PER_PACKET; slot++) {
      expect(page8.slice(4 + slot * 4, 8 + slot * 4)).toEqual([0, 0, 0, 0]);
    }

    const aeCommits = aeWindow.filter(isCommitFrame);
    const genCommits = genWindow.filter(isCommitFrame);
    expect(aeCommits).toHaveLength(1);
    expect(genCommits).toEqual(aeCommits);
    expect(hexPrefix(genCommits[0], 3)).toBe('02 02 03');

    // D3 reads all 9 pages 05 03 00 00..08 BEFORE commit
    const commitIdx = genWindow.findIndex(isCommitFrame);
    const d3Reads = genWindow.slice(0, commitIdx).filter((r) => r[0] === 0x05 && r[1] === 0x03 && r[2] === 0x00);
    expect(d3Reads.map((r) => r[3])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });

  it('T3b: default-state parity (open=true, no quirks) of headers, custom cell record, flags and zeroed past-count slots (kills MW2-3, MW3A2-4)', async () => {
    const ae = await connectMax();
    await ae.lighting.load();
    const aeEsc = ae.device.keys.find((k) => k.row === 1 && k.col === 0)!;
    const aeStart = ae.outFrames.length;
    ae.lighting.applyKeyColors([aeEsc.id], { r: 10, g: 200, b: 90 }, 'RG2 led default');
    await ae.sync.flush();
    const aeWindow = ae.outFrames.slice(aeStart);
    ae.offRaw();
    await ae.device.disconnect({ flush: false });

    localStorage.clear();
    const gen = await connectGenericAndEnable('gmax');
    await gen.lighting.load();
    const genEsc = gen.device.keys.find((k) => k.row === 1 && k.col === 0)!;
    const genStart = gen.mock.frameLog.length;
    gen.lighting.applyKeyColors([genEsc.id], { r: 10, g: 200, b: 90 }, 'RG2 led default');
    await gen.sync.flush();
    const genWindow = gen.mock.frameLog.slice(genStart).map((e) => e.req);

    const aeWrites = aeWindow.filter(isNonCommitWrite);
    const genWrites = genWindow.filter(isNonCommitWrite);
    expect(aeWrites).toHaveLength(9);
    expect(genWrites).toHaveLength(9);

    for (let p = 0; p < 9; p++) {
      // Identical 4-byte frame headers 05 04 00 0p
      expect(genWrites[p].slice(0, 4)).toEqual([0x05, 0x04, 0x00, p]);
      expect(aeWrites[p].slice(0, 4)).toEqual([0x05, 0x04, 0x00, p]);
      for (let slot = 0; slot < LED_RECORDS_PER_PACKET; slot++) {
        const idx = p * LED_RECORDS_PER_PACKET + slot;
        const off = 4 + slot * 4;
        const genRec = genWrites[p].slice(off, off + 4);
        const aeRec = aeWrites[p].slice(off, off + 4);
        if (idx >= 126) {
          // Past-count slots strictly [0, 0, 0, 0]
          expect(genRec).toEqual([0, 0, 0, 0]);
          expect(aeRec).toEqual([0, 0, 0, 0]);
        } else {
          // Identical flags across all 126 cells
          expect(genRec[3]).toBe(aeRec[3]);
          if (idx === 1 * LED_MATRIX_COLS + 0) {
            expect(genRec).toEqual([90, 200, 10, 0xff]);
            expect(aeRec).toEqual([90, 200, 10, 0xff]);
          }
        }
      }
    }
    expect(genWindow.filter(isCommitFrame)).toEqual(aeWindow.filter(isCommitFrame));
  });

  it('T3c: Space on gmax writes ONLY its single cell (5,6), never AE64 5-cell span (kills K3)', async () => {
    const gen = await connectGenericAndEnable('gmax');
    await gen.lighting.load();
    const space = gen.device.keys.find((k) => k.row === 5 && k.col === 6)!;
    // Set name: 'Space' so passing generic=false into keyMatrixIndices would expand to 5 cells (kills K3!).
    gen.device.keys = gen.device.keys.map((k) => (k.id === space.id ? { ...k, name: 'Space' } : k));

    gen.lighting.applyKeyColors([space.id], { r: 255, g: 10, b: 20 }, 'Space 1 cell');
    await gen.sync.flush();

    const read = await gen.mock.readLedMatrix(0);
    const ownIdx = 5 * LED_MATRIX_COLS + 6;
    expect(read[ownIdx]).toEqual({ r: 255, g: 10, b: 20, custom: true });
    for (const off of [-2, -1, 1, 2]) {
      expect(read[ownIdx + off].custom, `adjacent cell offset ${off}`).toBe(false);
    }

    gen.lighting.clearKeyColors([space.id], 'Space clear');
    await gen.sync.flush();
    const afterClear = await gen.mock.readLedMatrix(0);
    expect(afterClear[ownIdx].custom).toBe(false);
  });
});

// ========================================================================= T4: RG2 Keymap
describe('T4 — RG2 Keymap (max vs gmax + g75 row 0)', () => {
  it('T4a: keymap write and commit frames are byte-identical between max and gmax with only D3/D4 extras (kills MW1-1, MW3A2-11)', async () => {
    const ae = await connectMax();
    const runGenericSpy = vi.spyOn(ae.sync, 'runGenericBatch');
    await ae.keymap.load();
    const aeEsc = ae.device.keys.find((k) => k.row === 1 && k.col === 0)!;
    ae.keymap.activeLayer = 0;

    const aeStart = ae.outFrames.length;
    ae.keymap.applyKeycode([aeEsc.id], 0x05);
    await ae.sync.flush();
    const aeWindow = ae.outFrames.slice(aeStart);
    ae.offRaw();
    expect(runGenericSpy).not.toHaveBeenCalled();
    await ae.device.disconnect({ flush: false });

    localStorage.clear();
    const gen = await connectGenericAndEnable('gmax');
    await gen.keymap.load();
    const genEsc = gen.device.keys.find((k) => k.row === 1 && k.col === 0)!;
    gen.keymap.activeLayer = 0;

    const genStart = gen.mock.frameLog.length;
    gen.keymap.applyKeycode([genEsc.id], 0x05);
    await gen.sync.flush();
    const genWindow = gen.mock.frameLog.slice(genStart).map((e) => e.req);

    const aeWrites = aeWindow.filter(isNonCommitWrite);
    const genWrites = genWindow.filter(isNonCommitWrite);
    expect(aeWrites).toHaveLength(1);
    expect(genWrites).toEqual(aeWrites);
    expect(hexPrefix(genWrites[0], 7)).toBe('03 04 00 01 00 05 00');

    const aeCommits = aeWindow.filter(isCommitFrame);
    const genCommits = genWindow.filter(isCommitFrame);
    expect(aeCommits).toHaveLength(1);
    expect(genCommits).toEqual(aeCommits);
    expect(hexPrefix(genCommits[0], 3)).toBe('02 02 04');

    const genExtras = genWindow.filter((r) => !isWriteCommand(r));
    expect(genExtras.map((r) => hexPrefix(r, 5))).toEqual([
      '02 03 01 00 00', // step 1 profile
      '02 04 01 00 00', // step 1 system mode
      '03 03 00 01 00', // D3 read-back
      '02 03 01 00 00', // step 4 (D4)
      '02 03 01 00 00', // step 6 (D4)
      '02 04 01 00 00', // step 6b system mode (MODE-3 M4)
    ]);
    const readBackIdx = genWindow.findIndex((r) => hexPrefix(r, 5) === '03 03 00 01 00');
    const commitIdx = genWindow.findIndex(isCommitFrame);
    expect(readBackIdx).toBeLessThan(commitIdx);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });

  it('T4b: g75 row-0 key (0,0) writes 03 04 00 00 00 and verifies cleanly (kills MW3A2-11)', async () => {
    const gen = await connectGenericAndEnable('g75');
    await gen.keymap.load();
    const row0Key = gen.device.keys.find((k) => k.row === 0 && k.col === 0)!;
    expect(row0Key).toBeDefined();

    gen.keymap.activeLayer = 0;
    const start = gen.mock.frameLog.length;
    gen.keymap.applyKeycode([row0Key.id], 0x05);
    await gen.sync.flush();

    const window = gen.mock.frameLog.slice(start).map((e) => e.req);
    const writes = window.filter(isNonCommitWrite);
    expect(writes).toHaveLength(1);
    expect(hexPrefix(writes[0], 7)).toBe('03 04 00 00 00 05 00');
    expect(await gen.mock.getKeycode(row0Key, 0)).toBe(0x05);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });
});

// ========================================================================= T5: RG2 Mixed batch commit order
describe('T5 — RG2 Mixed batch commit order (max vs gmax)', () => {
  it('T5: commits written groups in first-appearance order ([3, 4] and [4, 3]) on both max and gmax (kills MW2-2)', async () => {
    for (const order of ['light-then-key', 'key-then-light'] as const) {
      const expectedGroups = order === 'light-then-key' ? [SAVE_GROUP.LIGHTING, SAVE_GROUP.LAYOUT] : [SAVE_GROUP.LAYOUT, SAVE_GROUP.LIGHTING];

      // AE64 max
      const ae = await connectMax();
      await ae.lighting.load();
      await ae.keymap.load();
      const aeKey = ae.device.keys.find((k) => k.row === 1 && k.col === 0)!;
      const aeStart = ae.outFrames.length;
      if (order === 'light-then-key') {
        ae.lighting.applyBase(0, { brightness: 44 }, 'Base');
        ae.keymap.applyKeycode([aeKey.id], 0x06);
      } else {
        ae.keymap.applyKeycode([aeKey.id], 0x06);
        ae.lighting.applyBase(0, { brightness: 44 }, 'Base');
      }
      await ae.sync.flush();
      const aeCommitGroups = ae.outFrames.slice(aeStart).filter(isCommitFrame).map((r) => r[2]);
      ae.offRaw();
      await ae.device.disconnect({ flush: false });

      // Generic gmax
      localStorage.clear();
      const gen = await connectGenericAndEnable('gmax');
      await gen.lighting.load();
      await gen.keymap.load();
      const genKey = gen.device.keys.find((k) => k.row === 1 && k.col === 0)!;
      const genStart = gen.mock.frameLog.length;
      if (order === 'light-then-key') {
        gen.lighting.applyBase(0, { brightness: 44 }, 'Base');
        gen.keymap.applyKeycode([genKey.id], 0x06);
      } else {
        gen.keymap.applyKeycode([genKey.id], 0x06);
        gen.lighting.applyBase(0, { brightness: 44 }, 'Base');
      }
      await gen.sync.flush();
      const genCommitGroups = gen.mock.frameLog.slice(genStart).map((e) => e.req).filter(isCommitFrame).map((r) => r[2]);

      expect(aeCommitGroups).toEqual(expectedGroups);
      expect(genCommitGroups).toEqual(expectedGroups);
      expect(gen.mkbw.boardStop).toBeNull();
      expect(gen.mkbw.journal).toHaveLength(0);
      await gen.device.disconnect({ flush: false });
      localStorage.clear();
    }
  });
});

// ========================================================================= T6: X1 Palette hueRecompute
describe('T6 — X1 Palette hueRecompute, consecutive edits & Undo/Redo', () => {
  for (const mockName of ['g60', 'gmax'] as const) {
    it(`T6 (${mockName}): consecutive palette edits and Undo/Redo succeed cleanly on hueRecompute without stop (kills MW6-7, MW2-4, MW3A2-6)`, async () => {
      const gen = await connectGenericAndEnable(mockName, { quirks: { hueRecompute: true } });
      await gen.lighting.load();

      const origSlot2 = { ...gen.lighting.area0Palette[2] };

      // Edit 1 on slot 1: mock recomputes hues to H1 (all non-zero)
      gen.lighting.applyPaletteColor(0, 1, { r: 10, g: 20, b: 30 }, 'Pal 1');
      await gen.sync.flush();
      expect(gen.mkbw.boardStop).toBeNull();
      expect(gen.mkbw.sessionStop).toBeNull();
      expect(gen.mkbw.journal).toHaveLength(0);
      const h1 = gen.lighting.area0Palette.map((e) => e.hue);
      expect(h1.some((h) => h !== 0)).toBe(true);

      // Edit 2 on slot 2: must send recomputed H1 hues, not stale 0
      const e2Start = gen.mock.frameLog.length;
      gen.lighting.applyPaletteColor(0, 2, { r: 40, g: 50, b: 60 }, 'Pal 2');
      await gen.sync.flush();
      const e2Write = gen.mock.frameLog.slice(e2Start).map((e) => e.req).find(isNonCommitWrite)!;
      expect(Array.from({ length: PALETTE_SIZE }, (_, i) => e2Write[4 + i * 4 + 3])).toEqual(h1);
      expect(gen.mkbw.boardStop).toBeNull();
      expect(gen.mkbw.journal).toHaveLength(0);
      const h2 = gen.lighting.area0Palette.map((e) => e.hue);
      expect(h2).not.toEqual(h1);

      // Undo Edit 2: Undo closure captured H1, yet write must send board's latest H2 from freshPalette!
      const undoStart = gen.mock.frameLog.length;
      gen.history.undo();
      await gen.sync.flush();
      const undoWrite = gen.mock.frameLog.slice(undoStart).map((e) => e.req).find(isNonCommitWrite)!;
      expect(Array.from({ length: PALETTE_SIZE }, (_, i) => undoWrite[4 + i * 4 + 3])).toEqual(h2);
      expect(gen.mkbw.boardStop).toBeNull();
      expect(gen.mkbw.journal).toHaveLength(0);
      const afterUndo = await gen.mock.getPalette(0);
      expect({ r: afterUndo[2].r, g: afterUndo[2].g, b: afterUndo[2].b }).toEqual({
        r: origSlot2.r, g: origSlot2.g, b: origSlot2.b,
      });

      // Redo Edit 2: must also use latest H3
      const h3 = gen.lighting.area0Palette.map((e) => e.hue);
      const redoStart = gen.mock.frameLog.length;
      gen.history.redo();
      await gen.sync.flush();
      const redoWrite = gen.mock.frameLog.slice(redoStart).map((e) => e.req).find(isNonCommitWrite)!;
      expect(Array.from({ length: PALETTE_SIZE }, (_, i) => redoWrite[4 + i * 4 + 3])).toEqual(h3);
      expect(gen.mkbw.boardStop).toBeNull();
      expect(gen.mkbw.journal).toHaveLength(0);
    });
  }
});

// ========================================================================= T7: X2 effectColours & length mismatch
describe('T7 — X2 Flag-00 LED colours (effectColours) & verify length check', () => {
  for (const mockName of ['g60', 'gmax'] as const) {
    it(`T7a (${mockName}): applyKeyColors and clearKeyColors verify cleanly under effectColours quirk (kills MW6-8)`, async () => {
      const gen = await connectGenericAndEnable(mockName, { quirks: { effectColours: true } });
      await gen.lighting.load();
      const k0 = gen.device.keys[0];

      gen.lighting.applyKeyColors([k0.id], { r: 200, g: 100, b: 50 }, 'Set X2');
      await gen.sync.flush();
      expect(gen.mkbw.boardStop).toBeNull();
      expect(gen.mkbw.journal).toHaveLength(0);

      gen.lighting.clearKeyColors([k0.id], 'Clear X2');
      await gen.sync.flush();
      expect(gen.mkbw.boardStop).toBeNull();
      expect(gen.mkbw.journal).toHaveLength(0);
    });
  }

  it('T7b: matrixJob.verify triggers board stop on read.length !== n (both shorter and longer reads; kills MW3A2-7)', async () => {
    for (const mode of ['shorter', 'longer'] as const) {
      const gen = await connectGenericAndEnable('g60');
      await gen.lighting.load();
      const k0 = gen.device.keys[0];

      const origRead = gen.mock.readLedMatrix.bind(gen.mock);
      vi.spyOn(gen.mock, 'readLedMatrix').mockImplementation(async (area, pages) => {
        const recs = await origRead(area, pages);
        return mode === 'shorter' ? recs.slice(0, 10) : [...recs, { r: 0, g: 0, b: 0, custom: false }];
      });

      const start = gen.mock.frameLog.length;
      gen.lighting.applyKeyColors([k0.id], { r: 25, g: 50, b: 75 }, `Length ${mode}`);
      await expect(gen.sync.flush()).rejects.toThrow();

      expect(gen.mkbw.boardStop).not.toBeNull();
      expect(gen.mock.frameLog.slice(start).filter((e) => isCommitFrame(e.req))).toHaveLength(0);
      await gen.device.disconnect({ flush: false });
      localStorage.clear();
    }
  });
});

// ========================================================================= T8: RG3 Lighting limits & guards
describe('T8 — RG3 Lighting area caps, truncated 02 08 00, unread areas, strip refusal, matrix page count', () => {
  it('T8a: g60 with areas: 3 writes areas 0 and 1 cleanly, while area 2 refuses eagerly with 0 frames and leaves area 1 untouched (kills MW3-1)', async () => {
    const gen = await connectGenericAndEnable('g60', { quirks: { areas: 3 } });
    await gen.lighting.load();

    gen.lighting.applyBase(0, { brightness: 50 }, 'Area 0');
    gen.lighting.applyBase(1, { brightness: 65 }, 'Area 1');
    await gen.sync.flush();
    expect((await gen.mock.getLightingBase(0)).brightness).toBe(50);
    expect((await gen.mock.getLightingBase(1)).brightness).toBe(65);

    const beforeArea1Base = { ...gen.lighting.area1Base };
    const beforeArea1Pal = gen.lighting.area1Palette.map((e) => ({ ...e }));
    const start = gen.mock.frameLog.length;

    gen.lighting.applyBase(2, { brightness: 11 }, 'Area 2 base');
    gen.lighting.applyPaletteColor(2, 1, { r: 1, g: 2, b: 3 }, 'Area 2 pal');
    await expectZeroWritesSince(gen.mock, start);

    expect(gen.lighting.area1Base).toEqual(beforeArea1Base);
    expect(gen.lighting.area1Palette).toEqual(beforeArea1Pal);
  });

  it('T8b: godd (truncated 02 08 00) refuses applyBase, applyPaletteColor, applyKeyColors eagerly with 0 frames (kills MW3A2-8)', async () => {
    const gen = await connectGenericAndEnable('godd');
    await gen.lighting.load();
    expect(gen.lighting.areasTruncated).toBe(true);

    const beforeBase = { ...gen.lighting.area0Base };
    const beforePal = gen.lighting.area0Palette.map((e) => ({ ...e }));
    const beforeMat = gen.lighting.area0Matrix.map((e) => ({ ...e }));
    const start = gen.mock.frameLog.length;

    gen.lighting.applyBase(0, { brightness: 22 }, 'Trunc base');
    gen.lighting.applyPaletteColor(0, 1, { r: 1, g: 2, b: 3 }, 'Trunc pal');
    gen.lighting.applyKeyColors([gen.device.keys[0].id], { r: 10, g: 20, b: 30 }, 'Trunc led');
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, start);

    expect(gen.lighting.area0Base).toEqual(beforeBase);
    expect(gen.lighting.area0Palette).toEqual(beforePal);
    expect(gen.lighting.area0Matrix).toEqual(beforeMat);
  });

  it('T8c: g75 writes area 1 base & palette cleanly, while applyStripColors/clearStripColors/clearAllStripColors send 0 frames (kills MW3-3)', async () => {
    const gen = await connectGenericAndEnable('g75');
    await gen.lighting.load();

    gen.lighting.applyBase(1, { brightness: 45 }, 'Strip base');
    gen.lighting.applyPaletteColor(1, 1, { r: 11, g: 22, b: 33 }, 'Strip pal');
    await gen.sync.flush();
    expect((await gen.mock.getLightingBase(1)).brightness).toBe(45);
    expect((await gen.mock.getPalette(1))[1]).toMatchObject({ r: 11, g: 22, b: 33 });

    const beforeStrip = gen.lighting.area1Matrix.map((e) => ({ ...e }));
    const start = gen.mock.frameLog.length;

    gen.lighting.applyStripColors([0, 1], { r: 255, g: 0, b: 0 }, 'Strip color');
    gen.lighting.clearStripColors([0], 'Strip clear');
    gen.lighting.clearAllStripColors('Strip clear all');
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, start);
    expect(gen.lighting.area1Matrix).toEqual(beforeStrip);
  });

  it('T8d: g75 missing 05 01 01 00 refuses area 1 base & palette with 0 frames, and reload clears stale freshBase (kills MW3A2-2)', async () => {
    const gen = await connectGenericAndEnable('g75', { quirks: { missing: '05 01 01 00' } });
    await gen.lighting.load();

    const start = gen.mock.frameLog.length;
    gen.lighting.applyBase(1, { brightness: 33 }, 'Missing base');
    gen.lighting.applyPaletteColor(1, 1, { r: 1, g: 2, b: 3 }, 'Missing pal');
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, start);

    await gen.device.disconnect({ flush: false });
    localStorage.clear();

    // Reload after profile 0 read area 1, now 05 01 01 00 disappears:
    // a job already queued before reload must see freshBase cleared (targets() empty -> 0 write frames, kills MW3A2-2!)
    const gen2 = await connectGenericAndEnable('g75');
    await gen2.lighting.load();
    gen2.lighting.applyBase(1, { brightness: 29 }, 'Queued before reload');
    gen2.mock.setReplyOverride((req) => (req[0] === 0x05 && req[1] === 0x01 && req[2] === 0x01 && req[3] === 0x00 ? null : undefined));
    await gen2.lighting.load(true);
    const start2 = gen2.mock.frameLog.length;
    await expectZeroWritesSince(gen2.mock, start2);
    // And a new edit after reload is refused eagerly
    gen2.lighting.applyBase(1, { brightness: 28 }, 'Reload missing');
    expect(gen2.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen2.mock, start2);
  });

  it('T8e: missing 05 01 01 01 refuses palette eagerly, drops base via checkJobRow (areaReadOnly) with synchronous put-back; missing 05 03 refuses matrix eagerly (kills MW3A2-9)', async () => {
    const gen = await connectGenericAndEnable('g75', { quirks: { missing: '05 01 01 01' } });
    await gen.lighting.load();

    const origArea1Base = { ...gen.lighting.area1Base };
    const startPal = gen.mock.frameLog.length;
    gen.lighting.applyPaletteColor(1, 1, { r: 9, g: 8, b: 7 }, 'Missing pal');
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, startPal);

    // Area 1 base reaches sync.enqueue -> checkJobRow drops with mkbw.light.areaReadOnly, 0 frames, no stop, onDrop puts back
    clearToasts();
    const startBase = gen.mock.frameLog.length;
    gen.lighting.applyBase(1, { brightness: 42 }, 'Area1 readOnly');
    await expect(gen.sync.flush()).rejects.toThrow();
    expect(gen.mock.frameLog.slice(startBase).filter((e) => isWriteCommand(e.req))).toHaveLength(0);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.sessionStop).toBeNull();
    expect(gen.lighting.area1Base).toEqual(origArea1Base);
    expect(gen.lighting.staleSeq).toBe(0);
    expect(useToast().items.value.some((t) => t.text.includes(tr('mkbw.light.areaReadOnly').replace(/\.$/, '')))).toBe(true);

    await gen.device.disconnect({ flush: false });
    localStorage.clear();

    // Missing 05 03 00 00 -> freshMatrix not populated -> applyKeyColors refused eagerly with 0 frames
    const gen2 = await connectGenericAndEnable('g60', { quirks: { missing: '05 03 00 00' } });
    await gen2.lighting.load();
    const startMat = gen2.mock.frameLog.length;
    gen2.lighting.applyKeyColors([gen2.device.keys[0].id], { r: 1, g: 2, b: 3 }, 'Missing mat');
    expect(gen2.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen2.mock, startMat);
  });

  it('T8f: area 0 reported as a strip (rows === 1) refuses applyKeyColors with 0 frames (kills MW3A2-10)', async () => {
    const gen = await connectGenericAndEnable('g60', {
      overrideReply: (req) => {
        if (req[0] === 0x02 && req[1] === 0x08 && req[2] === 0x00) {
          return [0x02, 0x08, 0x00, 0x01, 0x00, 0x05, 0x01, 0x14]; // id=0, modes=5, rows=1, cols=20
        }
        return undefined;
      },
    });
    await gen.lighting.load();
    expect(gen.lighting.area0Shape).toEqual({ id: 0, rows: 1, cols: 20 });

    const before = gen.lighting.area0Matrix.map((e) => ({ ...e }));
    const start = gen.mock.frameLog.length;
    gen.lighting.applyKeyColors([gen.device.keys[0].id], { r: 255, g: 0, b: 0 }, 'Strip on area 0');
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, start);
    expect(gen.lighting.area0Matrix).toEqual(before);
  });

  it('T8g: 5-row matrix (105 LEDs) sends only 7 LED pages (0..6) and declares only ledPage:0,0..6 (kills MW3-3)', async () => {
    const gen = await connectGenericAndEnable('g60', {
      overrideReply: (req) => {
        if (req[0] === 0x02 && req[1] === 0x08 && req[2] === 0x00) {
          return [0x02, 0x08, 0x00, 0x01, 0x00, 0x0c, 0x05, 0x0f]; // 5 rows × 15 cols -> ledCount 105 (7 pages)
        }
        return undefined;
      },
    });
    await gen.lighting.load();
    expect(gen.mock.ledCount(0)).toBe(105);

    const k0 = gen.device.keys.find((k) => k.row === 1 && k.col === 0)!;
    let enqueuedJob: SyncJob | null = null;
    const origEnqueue = gen.sync.enqueue.bind(gen.sync);
    vi.spyOn(gen.sync, 'enqueue').mockImplementation((job) => {
      enqueuedJob = job;
      origEnqueue(job);
    });
    const start = gen.mock.frameLog.length;
    gen.lighting.applyKeyColors([k0.id], { r: 50, g: 60, b: 70 }, '5-row LED');
    expect(enqueuedJob).not.toBeNull();
    const rawTargets = typeof enqueuedJob!.targets === 'function' ? enqueuedJob!.targets() : enqueuedJob!.targets;
    expect(rawTargets?.map((t) => t.target)).toEqual([
      'ledPage:0,0', 'ledPage:0,1', 'ledPage:0,2', 'ledPage:0,3', 'ledPage:0,4', 'ledPage:0,5', 'ledPage:0,6',
    ]);
    await gen.sync.flush();

    const ledWrites = gen.mock.frameLog.slice(start).map((e) => e.req).filter((r) => r[0] === 0x05 && r[1] === 0x04);
    expect(ledWrites.map((r) => r[3])).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);

    // Also smoke-check gtwin and g12 write mocks for lighting base & palette
    for (const mockName of ['gtwin', 'g12'] as const) {
      await gen.device.disconnect({ flush: false });
      localStorage.clear();
      const ctx = await connectGenericAndEnable(mockName);
      await ctx.lighting.load();
      ctx.lighting.applyBase(0, { brightness: 52 }, `${mockName} base`);
      ctx.lighting.applyPaletteColor(0, 1, { r: 7, g: 8, b: 9 }, `${mockName} pal`);
      await ctx.sync.flush();
      expect((await ctx.mock.getLightingBase(0)).brightness).toBe(52);
      expect(ctx.mkbw.boardStop).toBeNull();
      await ctx.device.disconnect({ flush: false });
    }
  });
});

// ========================================================================= T9: RG3 Lighting W5 openMode & clamps
describe('T9 — RG3 Lighting W5 openMode & base clamps', () => {
  it('T9a: never-reported non-zero openMode refuses turning on with W5 text & 0 frames; lighting.load() notes non-zero openMode (kills MW3-11, MW3A2-13)', async () => {
    // Turn area 0 off and commit to flash, then replug into a fresh Pinia app
    const gen1 = await connectGenericAndEnable('g60');
    await gen1.lighting.load();
    gen1.lighting.applyBase(0, { open: false }, 'Turn off');
    await gen1.sync.flush();
    expect((await gen1.mock.getLightingBase(0)).openMode).toBe(0);

    const replugged = gen1.mock.replug();
    await gen1.device.disconnect({ flush: false });

    // Fresh app over same replugged device (flash has openMode = 0 on area 0!)
    const app = createFreshApp();
    const mkbw = useMkbwStore();
    await reconnectGenericMock(replugged, 'g60');
    await vi.waitFor(() => expect(mkbw.factsReadDone).toBe(true), { timeout: 5000 });
    await app.lighting.load();

    expect(app.lighting.area0Base.open).toBe(false);
    expect(app.lighting.knownOpenMode(0)).toBeNull();
    expect(app.lighting.canTurnOn(0)).toBe(false);
    expect(app.lighting.openModeReason(0)).toBe(tr('mkbw.w5.unknownOpenMode'));

    const start = replugged.frameLog.length;
    app.lighting.applyBase(0, { open: true }, 'Turn on unknown');
    app.lighting.applyBase(0, { openMode: 3 }, 'Force AE64 openMode 3');
    expect(app.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(replugged, start);
    expect(app.lighting.area0Base.open).toBe(false);

    // Simulate user turning light on with hardware key (openMode = 2) and reloading Lighting without a new facts read
    replugged.setReplyOverride((req) => {
      if (req[0] === 0x05 && req[1] === 0x01 && req[2] === 0x00 && req[3] === 0x00) {
        return [0x05, 0x01, 0x00, 0x00, 0x02, 0x01, 80, 50, 0, 0];
      }
      return undefined;
    });
    await app.lighting.load(true);
    expect(app.lighting.knownOpenMode(0)).toBe(2);
    expect(mkbw.knownOpenMode(0)).toBe(2);
    expect(app.lighting.canTurnOn(0)).toBe(true);
    expect(app.lighting.openModeReason(0)).toBeNull();
  });

  it('T9b: non-AE64 openMode = 2 is preserved across off/on, arbitrary openMode = 3 refused, and profile 1 inherits 2 connection-wide (kills MW3-11, MW3A2-12)', async () => {
    let activeProf = 0;
    const bases: Record<number, number[]> = {
      0: [2, 1, 80, 50, 0, 0], // profile 0 starts openMode = 2
      1: [0, 1, 80, 50, 0, 0], // profile 1 starts openMode = 0 (off)
    };
    const gen = await connectGenericAndEnable('g60', {
      overrideReply: (req) => {
        if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x02) {
          activeProf = req[3];
          return undefined;
        }
        if (req[0] === 0x05 && req[1] === 0x01 && req[2] === 0x00 && req[3] === 0x00) {
          return [0x05, 0x01, 0x00, 0x00, ...(bases[activeProf] ?? bases[0])];
        }
        if (req[0] === 0x05 && req[1] === 0x02 && req[2] === 0x00 && req[3] === 0x00) {
          bases[activeProf] = Array.from(req.slice(4, 10));
          return Array.from(req);
        }
        return undefined;
      },
    });
    await gen.lighting.load();
    expect(gen.lighting.knownOpenMode(0)).toBe(2);

    // Off writes 0
    gen.lighting.applyBase(0, { open: false }, 'Off');
    await gen.sync.flush();
    expect(bases[0][0]).toBe(0);

    // On writes 2 (NOT AE64's 3!)
    gen.lighting.applyBase(0, { open: true }, 'On');
    await gen.sync.flush();
    expect(bases[0][0]).toBe(2);

    // Arbitrary non-zero openMode = 3 refused with 0 frames
    const badStart = gen.mock.frameLog.length;
    gen.lighting.applyBase(0, { openMode: 3 }, 'Arbitrary 3');
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, badStart);
    expect(gen.lighting.area0Base.openMode).toBe(2);

    // Switch to profile 1 (where openMode = 0): connection-wide knownOpenMode(0) is still 2!
    await gen.device.switchProfile(1);
    await vi.waitFor(() => expect(gen.mkbw.profileFactsReady).toBe(true), { timeout: 5000 });
    await gen.lighting.load(true);
    expect(gen.lighting.area0Base.openMode).toBe(0);
    expect(gen.lighting.knownOpenMode(0)).toBe(2);
    expect(gen.lighting.canTurnOn(0)).toBe(true);

    gen.lighting.applyBase(0, { open: true }, 'Profile 1 on');
    await gen.sync.flush();
    expect(bases[1][0]).toBe(2);
    expect(gen.mkbw.boardStop).toBeNull();
  });

  it('T9c: clamps brightness/speed/mode to board limits and refuses mode change when modeCount === 0', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.lighting.load();

    gen.lighting.applyBase(0, { brightness: 150, speed: -5, mode: 99 }, 'Clamp');
    await gen.sync.flush();
    const read = await gen.mock.getLightingBase(0);
    expect(read.brightness).toBe(100);
    expect(read.speed).toBe(0);
    expect(read.mode).toBe(gen.lighting.area0ModeCount - 1);

    await gen.device.disconnect({ flush: false });
    localStorage.clear();

    // modeCount === 0 refuses mode change with 0 frames, while brightness edit still works
    const gen0 = await connectGenericAndEnable('g60', {
      overrideReply: (req) => {
        if (req[0] === 0x02 && req[1] === 0x08 && req[2] === 0x00) {
          return [0x02, 0x08, 0x00, 0x01, 0x00, 0x00, 0x06, 0x0f]; // modes = 0
        }
        return undefined;
      },
    });
    await gen0.lighting.load();
    expect(gen0.lighting.area0ModeCount).toBe(0);

    const start = gen0.mock.frameLog.length;
    gen0.lighting.applyBase(0, { mode: 2 }, 'Mode on 0');
    expect(gen0.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen0.mock, start);

    gen0.lighting.applyBase(0, { brightness: 55 }, 'Brightness on 0 modes');
    await gen0.sync.flush();
    expect((await gen0.mock.getLightingBase(0)).brightness).toBe(55);
  });
});

// ========================================================================= T10: RG3 Keymap W3 & D9
describe('T10 — RG3 Keymap W3 seen codes, D9 02 04 01 / 03 06, Settings reuse & WR1b non-echo', () => {
  it('T10a: allows 0x0000 and standard HID 0x04, refuses unseen function code 0x20e9 with 0 frames (kills MW3-9)', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.keymap.load();
    const k0 = gen.device.keys[0];

    expect(gen.keymap.isKeycodeAllowed(0x0000)).toBe(true);
    expect(gen.keymap.isKeycodeAllowed(0x0004)).toBe(true);
    expect(gen.keymap.keycodeReason(0x0004)).toBeNull();
    expect(gen.keymap.isKeycodeAllowed(0x20e9)).toBe(false);
    expect(gen.keymap.keycodeReason(0x20e9)).toBe(tr('mkbw.w3.unseenCode'));

    const beforeCode = gen.keymap.values[0][k0.id];
    const start = gen.mock.frameLog.length;
    gen.keymap.applyKeycode([k0.id], 0x20e9);
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, start);
    expect(gen.keymap.values[0][k0.id]).toBe(beforeCode);
  });

  it('T10b: seenCode on layer1 is refused before layer 1 is read, then allowed and written after keymap.load() (kills MW3-9)', async () => {
    const app = createFreshApp();
    await app.device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { seenCode: { where: 'layer1', code: 0x20e9 } },
    });
    const mock = app.device.transport as GenericMockTransport;

    // Before facts/keymap read (only layer 0 read at connect): 0x20e9 has not been seen yet
    expect(app.keymap.isKeycodeAllowed(0x20e9)).toBe(false);

    const mkbw = useMkbwStore();
    await waitForAutoWrites(mkbw);
    await app.keymap.load();

    expect(app.keymap.isKeycodeAllowed(0x20e9)).toBe(true);
    const k1 = app.device.keys[1];
    app.keymap.activeLayer = 0;
    app.keymap.applyKeycode([k1.id], 0x20e9);
    await app.sync.flush();
    expect(await mock.getKeycode(k1, 0)).toBe(0x20e9);
    expect(mkbw.boardStop).toBeNull();
  });

  it('T10c: seenCode in factory (03 06) runs D9 once per connection without inflating loadedCount and unlocks 0x20e9 (kills MW3A2-14, MW3A2-15)', async () => {
    const gen = await connectGenericAndEnable('g60', {
      quirks: { seenCode: { where: 'factory', code: 0x20e9 } },
    });

    // Before keymap.load(), backup only read 03 01 (not 03 06), so 0x20e9 is still unseen
    expect(gen.keymap.isKeycodeAllowed(0x20e9)).toBe(false);

    const loadStart = gen.mock.frameLog.length;
    await gen.keymap.load();
    const loadFrames = gen.mock.frameLog.slice(loadStart).map((e) => e.req);

    // D9 sent 02 04 01 and 20 × 03 06 (4 layers × 5 rows), WITHOUT inflating loadedCount (stays 20)
    expect(loadFrames.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x01)).toHaveLength(1);
    expect(loadFrames.filter((r) => r[0] === 0x03 && r[1] === 0x06)).toHaveLength(4 * gen.device.rows.length);
    expect(gen.keymap.loadedCount).toBe(4 * gen.device.rows.length);

    expect(gen.keymap.isKeycodeAllowed(0x20e9)).toBe(true);
    const k1 = gen.device.keys[1];
    gen.keymap.activeLayer = 0;
    gen.keymap.applyKeycode([k1.id], 0x20e9);
    await gen.sync.flush();
    expect(await gen.mock.getKeycode(k1, 0)).toBe(0x20e9);

    // 2nd keymap.load(true) on same connection must NOT repeat D9 (load() still checks 02 04 01 once)
    const reloadStart = gen.mock.frameLog.length;
    await gen.keymap.load(true);
    const reloadFrames = gen.mock.frameLog.slice(reloadStart).map((e) => e.req);
    expect(reloadFrames.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x01)).toHaveLength(1);
    expect(reloadFrames.filter((r) => r[0] === 0x03 && r[1] === 0x06)).toHaveLength(0);
  });

  it('T10d: when Settings already loaded, D9 skips 02 04 01 and reuses loadedMode in 03 06 (kills MW3A2-15)', async () => {
    const gen = await connectGenericAndEnable('g60', {
      overrideReply: (req) => {
        if (req[0] === 0x02 && req[1] === 0x04 && req[2] === 0x01) {
          return [0x02, 0x04, 0x01, 0x01]; // macOS (system = 1)
        }
        return undefined;
      },
    });
    const settings = useSettingsStore();
    await settings.load();
    expect(settings.loaded).toBe(true);
    expect(settings.answered.systemMode).toBe(true);
    expect(settings.systemMode).toBe(1);

    const start = gen.mock.frameLog.length;
    await gen.keymap.load();
    const frames = gen.mock.frameLog.slice(start).map((e) => e.req);

    // 1 × 02 04 01 from keymap.load() itself; D9 adds 0 extra 02 04 01 and reuses mode 1 in 03 06.
    expect(frames.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x01)).toHaveLength(1);
    const d9Frames = frames.filter((r) => r[0] === 0x03 && r[1] === 0x06);
    expect(d9Frames).toHaveLength(4 * gen.device.rows.length);
    for (const f of d9Frames) {
      expect(f[2] >>> 4).toBe(1); // systemMode = 1 in high nibble
    }
  });

  it('T10e: D9 falls back to system 0 when 02 04 01 misses and survives missing 03 06 row cleanly', async () => {
    // Missing 02 04 01 -> system 0
    const gen1 = await connectGenericAndEnable('g60', { quirks: { missing: '02 04 01' } });
    const s1 = gen1.mock.frameLog.length;
    await gen1.keymap.load();
    expect(gen1.keymap.loadError).toBeNull();
    expect(gen1.keymap.loadedProfile).toBe(0);
    const d9Frames = gen1.mock.frameLog.slice(s1).map((e) => e.req).filter((r) => r[0] === 0x03 && r[1] === 0x06);
    expect(d9Frames).toHaveLength(4 * gen1.device.rows.length);
    for (const f of d9Frames) expect(f[2] >>> 4).toBe(0);
    await gen1.device.disconnect({ flush: false });
    localStorage.clear();

    // Missing one 03 06 row -> load() still succeeds
    const gen2 = await connectGenericAndEnable('g60', { quirks: { missing: '03 06 00 01' } });
    await gen2.keymap.load();
    expect(gen2.keymap.loadError).toBeNull();
    expect(gen2.keymap.loadedProfile).toBe(0);
  });

  it('T10f: WR1b non-echo on 03 06 does NOT add codes to W3 seen set and refuses writing them (kills MW3A2-16)', async () => {
    const gen = await connectGenericAndEnable('g60', {
      quirks: { seenCode: { where: 'factory', code: 0x20e9 }, noEchoOn: '03 06 00 01' },
    });
    await gen.keymap.load();

    expect((gen.mock as BaseTransport).seenCodesSnapshot().has(0x20e9)).toBe(false);
    expect(gen.keymap.isKeycodeAllowed(0x20e9)).toBe(false);

    const k1 = gen.device.keys[1];
    const start = gen.mock.frameLog.length;
    gen.keymap.applyKeycode([k1.id], 0x20e9);
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, start);
  });
});

// ========================================================================= T11: RG3 Keymap BLOCKED_KEYCODES & blocked cells
describe('T11 — RG3 Keymap BLOCKED_KEYCODES refused even when seen & blocked cells read-only', () => {
  it('T11a: BLOCKED_KEYCODES (0xF200, 0xF20A) are refused even when seen in layer1 or factory (kills MW3-14)', async () => {
    for (const cfg of [
      { where: 'layer1' as const, code: 0xf200 },
      { where: 'factory' as const, code: 0xf200 },
      { where: 'layer1' as const, code: 0xf20a },
    ]) {
      const gen = await connectGenericAndEnable('g60', { quirks: { seenCode: cfg } });
      await gen.keymap.load();

      expect(gen.mock.seenCodesSnapshot().has(cfg.code)).toBe(true);
      expect(gen.keymap.isKeycodeAllowed(cfg.code)).toBe(false);
      expect(gen.keymap.keycodeReason(cfg.code)).toBe(tr('mkbw.refusal.blocked'));

      const k1 = gen.device.keys[1];
      const start = gen.mock.frameLog.length;
      gen.keymap.applyKeycode([k1.id], cfg.code);
      expect(gen.sync.pendingCount()).toBe(0);
      await expectZeroWritesSince(gen.mock, start);

      await gen.device.disconnect({ flush: false });
      localStorage.clear();
    }
  });

  it('T11b: cellReadOnlyReason formats blocked cell with keycodeLabel(code).long for 0xF200 and 0xF20A', async () => {
    for (const code of [0xf200, 0xf20a] as const) {
      const gen = await connectGenericAndEnable('g60', { quirks: { seenCode: { where: 'layer1', code } } });
      await gen.keymap.load();
      const k0 = gen.device.keys[0];
      const k1 = gen.device.keys[1];

      expect(gen.keymap.isCellReadOnly(1, k0.id)).toBe(true);
      expect(gen.keymap.cellReadOnlyReason(1, k0.id)).toBe(
        tr('mkbw.w3.blockedCell', { code: keycodeLabel(code).long! }),
      );
      expect(gen.keymap.isCellReadOnly(1, k1.id)).toBe(false);
      expect(gen.keymap.cellReadOnlyReason(1, k1.id)).toBeNull();

      await gen.device.disconnect({ flush: false });
      localStorage.clear();
    }
  });

  it('T11c: blocked cell cannot be overwritten via planKeycode, applyKeycode, computeDefaultDiff, applyDefault, or Undo/Redo commit (kills MW3A2-17)', async () => {
    const gen = await connectGenericAndEnable('g60', { quirks: { seenCode: { where: 'layer1', code: 0xf200 } } });
    await gen.keymap.load();
    const k0 = gen.device.keys[0];
    const k1 = gen.device.keys[1];
    gen.keymap.activeLayer = 1;

    // 1. planKeycode
    const plan = gen.keymap.planKeycode([k0.id], 0x04);
    expect(Object.keys(plan.after)).toHaveLength(0);
    expect(plan.factoryLost).toEqual([]);
    expect(plan.blockedCells).toEqual([{ layer: 1, id: k0.id, code: 0xf200 }]);

    // 2. applyKeycode
    const sApply = gen.mock.frameLog.length;
    gen.keymap.applyKeycode([k0.id], 0x04);
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, sApply);
    expect(gen.keymap.values[1][k0.id]).toBe(0xf200);

    // 3. computeDefaultDiff
    const diff = await gen.keymap.computeDefaultDiff(1);
    expect(diff.defaultCodes[k0.id]).toBeUndefined();
    expect(diff.factoryLost).toEqual([]);
    expect(diff.skipped).toBeGreaterThanOrEqual(1);

    // 4. applyDefault
    const sDef = gen.mock.frameLog.length;
    expect(gen.keymap.applyDefault(1, { [k0.id]: 0x04 })).toBe(0);
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, sDef);
    expect(gen.keymap.values[1][k0.id]).toBe(0xf200);

    // 5. commit directly via Undo after a cell becomes blocked
    gen.keymap.applyKeycode([k1.id], 0x04);
    await gen.sync.flush();
    expect(gen.keymap.values[1][k1.id]).toBe(0x04);
    gen.keymap.values = { ...gen.keymap.values, 1: { ...gen.keymap.values[1], [k1.id]: 0xf200 } };
    const sUndo = gen.mock.frameLog.length;
    gen.history.undo();
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, sUndo);
    expect(gen.keymap.values[1][k1.id]).toBe(0xf200);
  });

  it('T11d: Fn-release rule skips key when a higher layer holds a blocked cell OR when 0x0001 is unseen (kills MW3A2-18)', async () => {
    // 1. Higher layer (layer 1) at keys[0] holds blocked 0xF200; Fn1 (0xF101) & 0x0001 are seen on g60
    const gen1 = await connectGenericAndEnable('g60', { quirks: { seenCode: { where: 'layer1', code: 0xf200 } } });
    await gen1.keymap.load();
    const k0 = gen1.device.keys[0];
    expect(gen1.keymap.isKeycodeAllowed(0xf101)).toBe(true);
    gen1.keymap.activeLayer = 0;

    const origL0 = gen1.keymap.values[0][k0.id];
    const plan1 = gen1.keymap.planKeycode([k0.id], 0xf101);
    expect(Object.keys(plan1.after)).toHaveLength(0);
    expect(plan1.blockedCells).toEqual([{ layer: 1, id: k0.id, code: 0xf200 }]);

    const s1 = gen1.mock.frameLog.length;
    gen1.keymap.applyKeycode([k0.id], 0xf101);
    expect(gen1.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen1.mock, s1);
    expect(gen1.keymap.values[0][k0.id]).toBe(origL0);
    expect(gen1.keymap.values[1][k0.id]).toBe(0xf200);

    await gen1.device.disconnect({ flush: false });
    localStorage.clear();

    // 2. 0x0001 is never seen (layers 1..3 hold 0x04 everywhere in both 03 01 and 03 06), while layer 0 has 0xF101
    const row04 = Array.from({ length: 30 }, () => [0x04, 0x00]).flat();
    const gen2 = await connectGenericAndEnable('g60', {
      overrideReply: (req) => {
        if (req[0] === 0x03 && req[1] === 0x01 && req[2] >= 1) {
          return [0x03, 0x01, req[2], req[3], ...row04];
        }
        if (req[0] === 0x03 && req[1] === 0x06 && (req[2] & 15) >= 1) {
          return [0x03, 0x06, req[2], req[3], ...row04];
        }
        return undefined;
      },
    });
    await gen2.keymap.load();
    expect(gen2.keymap.isKeycodeAllowed(0xf101)).toBe(true);
    expect(gen2.keymap.isKeycodeAllowed(0x0001)).toBe(false);

    const k1 = gen2.device.keys[1];
    gen2.keymap.activeLayer = 0;
    const origK1 = gen2.keymap.values[0][k1.id];
    const s2 = gen2.mock.frameLog.length;
    gen2.keymap.applyKeycode([k1.id], 0xf101);
    expect(gen2.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen2.mock, s2);
    expect(gen2.keymap.values[0][k1.id]).toBe(origK1);
    expect(gen2.keymap.values[1][k1.id]).toBe(0x04);
  });
});

// ========================================================================= T12: Refusals, onDrop put-back, stops & AE64 isolation
describe('T12 — Refusals with 0 frames, onDrop put-back, stops/replug & AE64 isolation', () => {
  it('T12a: writes off drops lighting & keymap with 0 write frames, writesOff toast, synchronous put-back and staleSeq === 0 (kills MW3A2-19)', async () => {
    const app = await connectGenericAndEnable('g60');
    const { mkbw, mock } = app;
    await app.lighting.load();
    await app.keymap.load();

    // Put writes off via sessionStop (DESIGN v6.49 removes static writesOff / disableWrites).
    mock.endGenericWrites();
    mkbw.writesEnabled = false;
    mkbw.sessionStop = { at: new Date().toISOString(), kind: 'timeout', reason: 'test stop' };

    const origBase = { ...app.lighting.area0Base };
    const origPal = app.lighting.area0Palette.map((e) => ({ ...e }));
    const origMat = app.lighting.area0Matrix.map((e) => ({ ...e }));
    const k0 = app.device.keys[0];
    const origKey = app.keymap.values[0][k0.id];

    clearToasts();
    const start = mock.frameLog.length;
    app.lighting.applyBase(0, { brightness: 12 }, 'Off base');
    app.lighting.applyPaletteColor(0, 1, { r: 1, g: 2, b: 3 }, 'Off pal');
    app.lighting.applyKeyColors([k0.id], { r: 9, g: 8, b: 7 }, 'Off led');
    app.keymap.applyKeycode([k0.id], 0x05);

    await expect(app.sync.flush()).rejects.toThrow();
    await flushPromises();

    expect(mock.frameLog.slice(start).filter((e) => isWriteCommand(e.req))).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(app.lighting.area0Base).toEqual(origBase);
    expect(app.lighting.area0Palette).toEqual(origPal);
    expect(app.lighting.area0Matrix).toEqual(origMat);
    expect(app.lighting.staleSeq).toBe(0);
    expect(app.lighting.loadedProfile).toBe(0);
    expect(app.keymap.values[0][k0.id]).toBe(origKey);
    expect(app.device.layer0[k0.id]).toBe(origKey);
    expect(useToast().items.value.some((t) => t.text.includes(tr('mkbw.refusal.sessionStopped').replace(/\.$/, '')))).toBe(true);
  });

  it('T12b: during restoreRunning, lighting edits are refused synchronously at enqueue with 1 toast, immediate put-back & staleSeq === 0 (kills MW3A2-19)', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.lighting.load();
    const k0 = gen.device.keys[0];
    const beforePerf0 = await gen.mock.getPerformance(k0);

    // Edit perf so restore runs Plan B and pauses there
    expect(await gen.sync.runGenericBatch([makePerfEditJob(k0.row, k0.col, beforePerf0, 1.4)])).toBe(true);

    const origBase = { ...gen.lighting.area0Base };
    const origPal = gen.lighting.area0Palette.map((e) => ({ ...e }));
    const origMat = gen.lighting.area0Matrix.map((e) => ({ ...e }));

    const planBEntered = deferred<void>();
    const gateHold = deferred<void>();
    const origSetPerf = gen.mock.setPerformance.bind(gen.mock);
    let paused = false;
    vi.spyOn(gen.mock, 'setPerformance').mockImplementation(async (pos, p) => {
      if (!paused && pos.row === k0.row && pos.col === k0.col) {
        paused = true;
        planBEntered.resolve();
        await gateHold.promise;
      }
      return origSetPerf(pos, p);
    });

    const restoreP = gen.mkbw.restoreFromBaseline(0);
    await planBEntered.promise;
    expect(gen.mkbw.restoreRunning).toBe(true);

    clearToasts();
    const start = gen.mock.frameLog.length;
    gen.lighting.applyBase(0, { brightness: 19 }, 'Restore base');
    gen.lighting.applyPaletteColor(0, 1, { r: 99, g: 88, b: 77 }, 'Restore pal');
    gen.lighting.applyKeyColors([k0.id], { r: 77, g: 66, b: 55 }, 'Restore led');

    expect(gen.sync.pendingCount()).toBe(0);
    // Synchronous put-back BEFORE restore finishes, with staleSeq untouched
    expect(gen.lighting.area0Base).toEqual(origBase);
    expect(gen.lighting.area0Palette).toEqual(origPal);
    expect(gen.lighting.area0Matrix).toEqual(origMat);
    expect(gen.lighting.staleSeq).toBe(0);
    expect(gen.lighting.loadedProfile).toBe(0);
    expect(useToast().items.value.filter((t) => t.text === tr('mkbw.restore.running'))).toHaveLength(1);
    expect(gen.mock.frameLog.slice(start).filter((e) => e.req[0] === 0x05 && isWriteCommand(e.req))).toHaveLength(0);

    gateHold.resolve();
    const res = await restoreP;
    expect(res.ok).toBe(true);
  });

  it('T12c: mismatch on lightBase, palette, ledPage (distinct pages), and keymap sets board stop, stray journal, locks undo, and replug clears journal (kills MW3A2-5)', async () => {
    const cases: readonly {
      name: 'lightBase' | 'palette' | 'ledPage' | 'keymap';
      mismatchOn: string;
      expectedTargetPrefix: string;
    }[] = [
      { name: 'lightBase', mismatchOn: '05 02 00 00', expectedTargetPrefix: 'lightBase:0' },
      { name: 'palette', mismatchOn: '05 02 00 01', expectedTargetPrefix: 'palette:0' },
      { name: 'ledPage', mismatchOn: '05 04 00 00', expectedTargetPrefix: 'ledPage:0,0' },
      { name: 'keymap', mismatchOn: '03 04', expectedTargetPrefix: 'keymap:0:1,0' },
    ];

    for (const c of cases) {
      let gen: Awaited<ReturnType<typeof connectGenericAndEnable>>;
      if (c.name === 'ledPage') {
        // First commit a custom colour on page 1 (key 1,0 = index 21 = page 1 slot 6) WITHOUT mismatch so page 0 !== page 1 (kills wrong-offset MW3A2-5!).
        const setup = await connectGenericAndEnable('g60');
        await setup.lighting.load();
        const k10 = setup.device.keys.find((k) => k.row === 1 && k.col === 0)!;
        setup.lighting.applyKeyColors([k10.id], { r: 210, g: 120, b: 30 }, 'Commit page 1 custom');
        await setup.sync.flush();
        const armed = setup.mock.replug({ quirks: { mismatchOn: c.mismatchOn } });
        await setup.device.disconnect({ flush: false });

        const app = createFreshApp();
        const mkbw = useMkbwStore();
        await reconnectGenericMock(armed, 'g60');
        await vi.waitFor(() => expect(mkbw.writesActive).toBe(true), { timeout: 5000 });
        clearToasts();
        gen = { ...app, mkbw, mock: armed };
      } else {
        gen = await connectGenericAndEnable('g60', { quirks: { mismatchOn: c.mismatchOn } });
      }

      await gen.lighting.load();
      await gen.keymap.load();
      const k0 = gen.device.keys.find((k) => k.row === 1 && k.col === 0)!;
      const k1 = gen.device.keys.find((k) => k.row === 1 && k.col === 1)!;

      const start = gen.mock.frameLog.length;
      if (c.name === 'lightBase') gen.lighting.applyBase(0, { brightness: 33 }, 'Mismatch base');
      else if (c.name === 'palette') gen.lighting.applyPaletteColor(0, 1, { r: 12, g: 34, b: 56 }, 'Mismatch pal');
      else if (c.name === 'ledPage') gen.lighting.applyKeyColors([k1.id], { r: 44, g: 55, b: 66 }, 'Mismatch led');
      else gen.keymap.applyKeycode([k0.id], 0x05);

      await expect(gen.sync.flush()).rejects.toThrow();

      // Board stop, 0 commits, stray journal entry with exact target & before
      expect(gen.mkbw.boardStop, `${c.name} boardStop`).not.toBeNull();
      expect(gen.mock.frameLog.slice(start).filter((e) => isCommitFrame(e.req))).toHaveLength(0);
      expect(gen.mkbw.journal).toHaveLength(1);
      expect(gen.mkbw.journal[0].state).toBe('stray');
      expect(gen.mkbw.journal[0].targets[0].target).toBe(c.expectedTargetPrefix);

      if (c.name === 'ledPage') {
        const tgs = gen.mkbw.journal[0].targets;
        expect(tgs).toHaveLength(9);
        expect((tgs[0].before as LedRecord[])).toHaveLength(15);
        expect((tgs[8].before as LedRecord[])).toHaveLength(6);
        // Page 1 slot 6 holds the previously committed custom colour, page 0 slot 6 does NOT (kills wrong-offset MW3A2-5)
        expect((tgs[1].before as LedRecord[])[6]).toMatchObject({ custom: true, r: 210, g: 120, b: 30 });
        expect((tgs[0].before as LedRecord[])[6].custom).toBe(false);
      }

      // History undo is locked under stop with 0 frames
      clearToasts();
      const undoStart = gen.mock.frameLog.length;
      gen.history.undo();
      expect(useToast().items.value.some((t) => t.text === tr('mkbw.history.locked'))).toBe(true);
      await expectZeroWritesSince(gen.mock, undoStart);

      // Replug drops uncommitted RAM -> replug check reads all targets equal to before and clears journal
      const replugged = gen.mock.replug({ quirks: {} });
      await gen.device.disconnect({ flush: false });

      const app2 = createFreshApp();
      const mkbw2 = useMkbwStore();
      await reconnectGenericMock(replugged, 'g60');
      await vi.waitFor(() => expect(mkbw2.lastReplugCheck).not.toBeNull(), { timeout: 5000 });

      if (c.name === 'ledPage' && replugged.ledCount(0) === 0) {
        // NOTE (reported under Open issues): mkbw.ts:3290 readAndCompareTarget('ledPage:...') calls t.readLedMatrix
        // before 02 08 00 has been read on a fresh connection, so t.ledCount(0) is 0 and connect-time replug check gets [].
        // Once lighting.load() reads 02 08 00, runReplugCheck() compares all 9 pages against before and clears the journal.
        await app2.lighting.load();
        await mkbw2.runReplugCheck();
      }

      expect(mkbw2.lastReplugCheck!.failed).toBe(false);
      expect(mkbw2.lastReplugCheck!.stillDifferentCount).toBe(0);
      expect(mkbw2.journal).toHaveLength(0);

      await app2.device.disconnect({ flush: false });
      localStorage.clear();
    }
  });

  it('T12d: AE64 lighting & keymap never instantiate mkbw or settings, send 0 D9 03 06 frames, and keep AE64 factoryLost (kills MW3A2-20, MW6-98)', async () => {
    const ae = await connectMax();
    const loadStart = ae.outFrames.length;
    await ae.lighting.load();
    await ae.keymap.load();
    const loadFrames = ae.outFrames.slice(loadStart).filter((f) => !isProfilePoll(f));

    // Zero D9 03 06 frames sent on AE64 load
    expect(loadFrames.filter((f) => f[0] === 0x03 && f[1] === 0x06)).toHaveLength(0);

    // AE64 lighting (including strip) & keymap edits + undo/redo work cleanly
    const esc = PHYSICAL_KEYS[0];
    ae.lighting.applyBase(0, { brightness: 50 }, 'AE64 base');
    ae.lighting.applyPaletteColor(0, 1, { r: 10, g: 20, b: 30 }, 'AE64 pal');
    ae.lighting.applyKeyColors([esc.id], { r: 40, g: 50, b: 60 }, 'AE64 key');
    ae.lighting.applyStripColors([0], { r: 70, g: 80, b: 90 }, 'AE64 strip');
    ae.keymap.applyKeycode([esc.id], 0x04);
    await ae.sync.flush();
    ae.history.undo();
    ae.history.redo();
    await ae.sync.flush();

    // AE64 blocked-cell overwrite still populates plan.factoryLost (NOT blockedCells)
    ae.keymap.values = { ...ae.keymap.values, 0: { ...ae.keymap.values[0], [esc.id]: 0xf200 } };
    const plan = ae.keymap.planKeycode([esc.id], 0x04);
    expect(plan.factoryLost).toEqual([{ layer: 0, id: esc.id, code: 0xf200 }]);
    expect(plan.blockedCells).toEqual([]);

    // AE64 never instantiated mkbw or settings stores (including the v6.47b restoreEpoch watches)
    const storeMap = (ae.pinia as unknown as { _s: Map<string, unknown> })._s;
    expect(storeMap.has('mkbw')).toBe(false);
    expect('mkbw' in ae.pinia.state.value).toBe(false);
    expect(storeMap.has('settings')).toBe(false);
    ae.offRaw();
    await ae.device.disconnect({ flush: false });

    // Also verify stores created AFTER connectDemo('max') never instantiate mkbw via the restoreEpoch watch
    const piniaAfter = createPinia();
    setActivePinia(piniaAfter);
    const devAfter = useDeviceStore();
    await devAfter.connectDemo('max');
    const lightAfter = useLightingStore();
    const keymapAfter = useKeymapStore();
    await lightAfter.load();
    await keymapAfter.load();
    const afterMap = (piniaAfter as unknown as { _s: Map<string, unknown> })._s;
    expect(afterMap.has('mkbw')).toBe(false);
    expect('mkbw' in piniaAfter.state.value).toBe(false);
  });
});

// ========================================================================= v6.47b: P3A-1 restoreEpoch & P3A-2 noteOpenMode(conn, ...)
describe('T13 — v6.47b P3A-1 (restoreEpoch invalidation) & P3A-2 (noteOpenMode connection guard)', () => {
  it('P3A-2: held 05 01 a 00 read on connection A released after connecting B never populates B knownOpenMode (kills MW3A-23)', async () => {
    const genA = await connectGenericAndEnable('g60');
    await genA.lighting.load();
    expect(genA.lighting.knownOpenMode(0)).toBe(3);

    // Hold baseJob.verify's 05 01 00 00 read on connection A after capturing connA
    const readEntered = deferred<void>();
    const releaseRead = deferred<void>();
    const origGetBase = genA.mock.getLightingBase.bind(genA.mock);
    vi.spyOn(genA.mock, 'getLightingBase').mockImplementationOnce(async (area) => {
      const real = await origGetBase(area);
      readEntered.resolve();
      await releaseRead.promise;
      return real;
    });

    genA.lighting.applyBase(0, { brightness: 55 }, 'Held verify on A');
    const flushA = genA.sync.flush().catch(() => undefined);
    try {
      await readEntered.promise;

      // Replug into connection B whose area 0 always reports openMode = 0 (never reported non-zero on B)
      const mockB = genA.mock.replug({
        overrideReply: (req) => {
          if (req[0] === 0x05 && req[1] === 0x01 && req[2] === 0x00 && req[3] === 0x00) {
            return [0x05, 0x01, 0x00, 0x00, 0x00, 0x01, 80, 50, 0, 0];
          }
          return undefined;
        },
      });
      await genA.device.disconnect({ flush: false });
      await reconnectGenericMock(mockB, 'g60');
      await genA.mkbw.waitForFactsRead();
      await genA.lighting.load(true);

      expect(genA.lighting.knownOpenMode(0)).toBeNull();
      expect(genA.mkbw.knownOpenMode(0)).toBeNull();
      expect(genA.lighting.canTurnOn(0)).toBe(false);
      expect(genA.lighting.openModeReason(0)).toBe(tr('mkbw.w5.unknownOpenMode'));

      // Release connection A's late read (openMode = 3): noteOpenMode(connA, 0, 3) MUST be ignored on connection B
      releaseRead.resolve();
      await flushA;
      await flushPromises();

      expect(genA.lighting.knownOpenMode(0)).toBeNull();
      expect(genA.mkbw.knownOpenMode(0)).toBeNull();
      expect(genA.lighting.canTurnOn(0)).toBe(false);
      expect(genA.lighting.openModeReason(0)).toBe(tr('mkbw.w5.unknownOpenMode'));
    } finally {
      releaseRead.resolve();
      await flushA;
    }
  });

  it('P3A-1: restoreEpoch marks Lighting & Keymap stale, refuses pre-reload edits with 0 frames, and post-reload edits record post-restore before (kills MW3A-22)', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.lighting.load();
    await gen.keymap.load();
    expect(gen.lighting.loadedProfile).toBe(0);
    expect(gen.keymap.loadedProfile).toBe(0);

    const k0 = gen.device.keys[0];
    const origBrightness = gen.lighting.area0Base.brightness;
    const origKey0 = gen.keymap.values[0][k0.id];
    const k0Cell = k0.row * LED_MATRIX_COLS + k0.col;
    const origCustom = gen.lighting.area0Matrix[k0Cell].custom;
    expect(origCustom).toBe(false);

    // Edit lighting base, per-key colour, and keymap so the board diverges from the saved baseline
    gen.lighting.applyBase(0, { brightness: 35 }, 'Pre-restore base');
    gen.lighting.applyKeyColors([k0.id], { r: 220, g: 40, b: 10 }, 'Pre-restore led');
    gen.keymap.activeLayer = 0;
    gen.keymap.applyKeycode([k0.id], 0x05);
    await gen.sync.flush();
    expect((await gen.mock.getLightingBase(0)).brightness).toBe(35);
    expect((await gen.mock.readLedMatrix(0))[k0Cell].custom).toBe(true);
    expect(await gen.mock.getKeycode(k0, 0)).toBe(0x05);

    // Run restore from baseline without any page-reload listener attached
    const epochBefore = gen.mkbw.restoreEpoch;
    const staleBefore = gen.lighting.staleSeq;
    const restoreRes = await gen.mkbw.restoreFromBaseline(0);
    expect(restoreRes.ok, restoreRes.message).toBe(true);
    expect(restoreRes.message).toContain('Đã khôi phục');
    expect(gen.mkbw.restoreEpoch).toBe(epochBefore + 1);

    // Immediately after restore (without reloading): both stores are stale, keymap keeps shown values, edits send 0 frames
    expect(gen.lighting.loadedProfile).toBeNull();
    expect(gen.lighting.staleSeq).toBe(staleBefore + 1);
    expect(gen.keymap.loadedProfile).toBeNull();
    expect(gen.keymap.values[0][k0.id]).toBe(0x05);

    const startRefused = gen.mock.frameLog.length;
    gen.lighting.applyBase(0, { brightness: 44 }, 'Stale base');
    gen.lighting.applyPaletteColor(0, 1, { r: 1, g: 2, b: 3 }, 'Stale pal');
    gen.lighting.applyKeyColors([k0.id], { r: 10, g: 20, b: 30 }, 'Stale led');
    gen.keymap.applyKeycode([k0.id], 0x06);
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, startRefused);

    // Reload both pages: keymap keeps d9Done (0 extra D9 03 06 reads) and both stores reflect post-restore board values
    const reloadStart = gen.mock.frameLog.length;
    await gen.lighting.load();
    await gen.keymap.load();
    const reloadFrames = gen.mock.frameLog.slice(reloadStart).map((e) => e.req);
    expect(reloadFrames.filter((r) => r[0] === 0x03 && r[1] === 0x06)).toHaveLength(0);
    expect(gen.lighting.area0Base.brightness).toBe(origBrightness);
    expect(gen.lighting.area0Matrix[k0Cell].custom).toBe(false);
    expect(gen.keymap.values[0][k0.id]).toBe(origKey0);

    // Post-reload edits write cleanly and persist journal `before` equal to the board's post-restore values
    const recordedTargets: { kind: string; target: string; before: unknown }[] = [];
    const origSetItem = Storage.prototype.setItem;
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('ae64:mkbw:')) {
        try {
          const rec = JSON.parse(v) as { journal?: { kind: string; state: string; targets: { target: string; before: unknown }[] }[] };
          for (const entry of rec.journal ?? []) {
            if (entry.state === 'writing') {
              for (const tg of entry.targets) recordedTargets.push({ kind: entry.kind, target: tg.target, before: tg.before });
            }
          }
        } catch {
          // ignore non-JSON
        }
      }
      return origSetItem.call(this, k, v);
    });

    try {
      gen.lighting.applyBase(0, { brightness: 61 }, 'Post-restore base');
      gen.lighting.applyKeyColors([k0.id], { r: 15, g: 25, b: 35 }, 'Post-restore led');
      gen.keymap.applyKeycode([k0.id], 0x06);
      await gen.sync.flush();
    } finally {
      setItemSpy.mockRestore();
    }

    const baseTg = recordedTargets.find((t) => t.target === 'lightBase:0');
    expect(baseTg).toBeDefined();
    expect((baseTg!.before as LightingBase).brightness).toBe(origBrightness);

    const k0Page = Math.floor(k0Cell / LED_RECORDS_PER_PACKET);
    const k0Slot = k0Cell % LED_RECORDS_PER_PACKET;
    const ledTg = recordedTargets.find((t) => t.target === `ledPage:0,${k0Page}`);
    expect(ledTg).toBeDefined();
    expect((ledTg!.before as LedRecord[])[k0Slot].custom).toBe(false);

    const keyTg = recordedTargets.find((t) => t.target === `keymap:0:${k0.row},${k0.col}`);
    expect(keyTg).toBeDefined();
    expect(keyTg!.before).toBe(origKey0);

    expect((await gen.mock.getLightingBase(0)).brightness).toBe(61);
    expect((await gen.mock.readLedMatrix(0))[k0Cell]).toMatchObject({ custom: true, r: 15, g: 25, b: 35 });
    expect(await gen.mock.getKeycode(k0, 0)).toBe(0x06);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });
});

// ========================================================================= v6.47c: P3A-4 in-flight load spanning a restore
describe('T14 — v6.47c P3A-4 (in-flight load spanning a restore drops its result, kills MW3A-25)', () => {
  function captureWritingJournalTargets() {
    const targets: { kind: string; target: string; before: unknown }[] = [];
    const origSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('ae64:mkbw:')) {
        try {
          const rec = JSON.parse(v) as { journal?: { kind: string; state: string; targets: { target: string; before: unknown }[] }[] };
          for (const entry of rec.journal ?? []) {
            if (entry.state === 'writing') {
              for (const tg of entry.targets) targets.push({ kind: entry.kind, target: tg.target, before: tg.before });
            }
          }
        } catch {
          // ignore non-JSON
        }
      }
      return origSetItem.call(this, k, v);
    });
    return { targets, restore: () => spy.mockRestore() };
  }

  it('T14a (Lighting): load held across restoreFromBaseline stays stale, leaves fresh* empty and knownOpenMode unchanged, and next load writes post-restore before (kills MW3A-25)', async () => {
    // Area 0 starts with openMode = 0 so mkbw.knownOpenMode(0) is null after connect/backup/restore
    let area0Bytes = [0, 1, 80, 50, 0, 0];
    const gen = await connectGenericAndEnable('g60', {
      overrideReply: (req) => {
        if (req[0] === 0x05 && req[1] === 0x01 && req[2] === 0x00 && req[3] === 0x00) {
          return [0x05, 0x01, 0x00, 0x00, ...area0Bytes];
        }
        if (req[0] === 0x05 && req[1] === 0x02 && req[2] === 0x00 && req[3] === 0x00) {
          area0Bytes = Array.from(req.slice(4, 10));
          return Array.from(req);
        }
        return undefined;
      },
    });
    await gen.lighting.load();
    expect(gen.lighting.loadedProfile).toBe(0);
    expect(gen.mkbw.knownOpenMode(0)).toBeNull();

    const k0 = gen.device.keys[0];
    const k0Cell = k0.row * LED_MATRIX_COLS + k0.col;
    const origBrightness = gen.lighting.area0Base.brightness;
    expect(origBrightness).toBe(80);
    expect(gen.lighting.area0Matrix[k0Cell].custom).toBe(false);

    // Edit lighting base (openMode stays 0) & per-key LED so restoreFromBaseline restores real board state
    gen.lighting.applyBase(0, { brightness: 35 }, 'Pre-restore base');
    gen.lighting.applyKeyColors([k0.id], { r: 220, g: 40, b: 10 }, 'Pre-restore led');
    await gen.sync.flush();
    expect((await gen.mock.getLightingBase(0)).brightness).toBe(35);
    expect((await gen.mock.readLedMatrix(0))[k0Cell].custom).toBe(true);

    // Capture pre-restore payloads; hold readLedMatrix(0) via deferred so transport stays free during restore
    const preRestoreBase: LightingBase = { ...(await gen.mock.getLightingBase(0)), open: true, openMode: 2 };
    const preRestoreMat: LedRecord[] = (await gen.mock.readLedMatrix(0)).map((r) => ({ ...r }));
    const readEntered = deferred<void>();
    const releaseRead = deferred<void>();
    vi.spyOn(gen.mock, 'getLightingBase').mockImplementationOnce(async () => preRestoreBase);
    vi.spyOn(gen.mock, 'readLedMatrix').mockImplementationOnce(async () => {
      readEntered.resolve();
      await releaseRead.promise;
      return preRestoreMat;
    });
    const noteOpenModeSpy = vi.spyOn(gen.mkbw, 'noteOpenMode');

    const loadP = gen.lighting.load(true);
    let openModeAfterRestore: number | null = null;
    try {
      await readEntered.promise;

      // While lighting.load() is held mid-read, run restoreFromBaseline(0) to completion
      const epochBefore = gen.mkbw.restoreEpoch;
      const restoreRes = await gen.mkbw.restoreFromBaseline(0);
      expect(restoreRes.ok, restoreRes.message).toBe(true);
      expect(restoreRes.message).toContain('Đã khôi phục');
      expect(gen.mkbw.restoreEpoch).toBe(epochBefore + 1);
      expect(gen.lighting.loadedProfile).toBeNull();
      expect(gen.lighting.loading).toBe(false);

      openModeAfterRestore = gen.mkbw.knownOpenMode(0);
      expect(openModeAfterRestore).toBeNull();
      noteOpenModeSpy.mockClear();

      // Release held pre-restore read and flush microtasks
      releaseRead.resolve();
      await loadP;
      await flushPromises();
    } finally {
      releaseRead.resolve();
      await loadP;
      noteOpenModeSpy.mockRestore();
    }

    // Dying load must leave store stale, fresh* empty (refusing edits with 0 frames), and knownOpenMode untouched
    expect(gen.lighting.loadedProfile).toBeNull();
    expect(gen.lighting.loading).toBe(false);
    expect(gen.mkbw.knownOpenMode(0)).toBe(openModeAfterRestore);
    expect(noteOpenModeSpy).not.toHaveBeenCalled();

    const startRefused = gen.mock.frameLog.length;
    gen.lighting.applyBase(0, { brightness: 44 }, 'Stale base');
    gen.lighting.applyPaletteColor(0, 1, { r: 1, g: 2, b: 3 }, 'Stale pal');
    gen.lighting.applyKeyColors([k0.id], { r: 10, g: 20, b: 30 }, 'Stale led');
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, startRefused);

    // Following load() sends its own reads and hydrates post-restore board state
    const reloadStart = gen.mock.frameLog.length;
    await gen.lighting.load();
    const reloadFrames = gen.mock.frameLog.slice(reloadStart).map((e) => hexPrefix(e.req, 4));
    expect(reloadFrames.some((f) => f.startsWith('02 08 00'))).toBe(true);
    expect(reloadFrames.some((f) => f === '05 01 00 00')).toBe(true);
    expect(reloadFrames.some((f) => f === '05 01 00 01')).toBe(true);
    expect(reloadFrames.some((f) => f.startsWith('05 03 00'))).toBe(true);
    expect(gen.lighting.loadedProfile).toBe(0);
    expect(gen.lighting.area0Base.brightness).toBe(origBrightness);
    expect(gen.lighting.area0Matrix[k0Cell].custom).toBe(false);

    // Post-reload edits write cleanly with journal `before` equal to post-restore board values
    const cap = captureWritingJournalTargets();
    try {
      gen.lighting.applyBase(0, { brightness: 61 }, 'Post-restore base');
      gen.lighting.applyKeyColors([k0.id], { r: 15, g: 25, b: 35 }, 'Post-restore led');
      await gen.sync.flush();
    } finally {
      cap.restore();
    }

    const baseTg = cap.targets.find((t) => t.target === 'lightBase:0');
    expect(baseTg).toBeDefined();
    expect((baseTg!.before as LightingBase).brightness).toBe(origBrightness);

    const k0Page = Math.floor(k0Cell / LED_RECORDS_PER_PACKET);
    const k0Slot = k0Cell % LED_RECORDS_PER_PACKET;
    const ledTg = cap.targets.find((t) => t.target === `ledPage:0,${k0Page}`);
    expect(ledTg).toBeDefined();
    expect((ledTg!.before as LedRecord[])[k0Slot].custom).toBe(false);

    expect((await gen.mock.getLightingBase(0)).brightness).toBe(61);
    expect((await gen.mock.readLedMatrix(0))[k0Cell]).toMatchObject({ custom: true, r: 15, g: 25, b: 35 });
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });

  it('T14b (Keymap): load held in a 03 01/03 03 read across restoreFromBaseline stays stale, leaves fresh empty and values untouched, and next load writes post-restore before (kills MW3A-25)', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.keymap.load();
    expect(gen.keymap.loadedProfile).toBe(0);

    const k0 = gen.device.keys[0];
    const origKey0 = gen.keymap.values[0][k0.id];
    const holdRow = gen.device.rows[1];

    // Edit k0 on layer 0 so restoreFromBaseline restores it back to origKey0
    gen.keymap.activeLayer = 0;
    gen.keymap.applyKeycode([k0.id], 0x05);
    await gen.sync.flush();
    expect(await gen.mock.getKeycode(k0, 0)).toBe(0x05);

    // Let layer 0 first row (with pre-restore k0 = 0x05) complete, then hold the second row via deferred
    const preRestoreHoldRow = await gen.mock.getKeymapRow(0, holdRow);
    const readEntered = deferred<void>();
    const releaseRead = deferred<void>();
    const origGetKeymapRow = gen.mock.getKeymapRow.bind(gen.mock);
    let heldOnce = false;
    const getRowSpy = vi.spyOn(gen.mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      if (!heldOnce && layer === 0 && row === holdRow) {
        heldOnce = true;
        readEntered.resolve();
        await releaseRead.promise;
        return preRestoreHoldRow;
      }
      return origGetKeymapRow(layer, row);
    });

    const loadP = gen.keymap.load(true);
    try {
      await readEntered.promise;
      getRowSpy.mockRestore();

      // While keymap.load() is held mid-read, run restoreFromBaseline(0) to completion
      const epochBefore = gen.mkbw.restoreEpoch;
      const restoreRes = await gen.mkbw.restoreFromBaseline(0);
      expect(restoreRes.ok, restoreRes.message).toBe(true);
      expect(restoreRes.message).toContain('Đã khôi phục');
      expect(gen.mkbw.restoreEpoch).toBe(epochBefore + 1);
      expect(gen.keymap.loadedProfile).toBeNull();
      expect(gen.keymap.loading).toBe(false);

      // Release held pre-restore read and flush microtasks
      releaseRead.resolve();
      await loadP;
      await flushPromises();
    } finally {
      getRowSpy.mockRestore();
      releaseRead.resolve();
      await loadP;
    }

    // Dying load must leave store stale, values as watch left them, and fresh empty (refusing edits with 0 frames)
    expect(gen.keymap.loadedProfile).toBeNull();
    expect(gen.keymap.loading).toBe(false);
    expect(gen.keymap.values[0][k0.id]).toBeUndefined();

    const startRefused = gen.mock.frameLog.length;
    gen.keymap.applyKeycode([k0.id], 0x06);
    expect(gen.sync.pendingCount()).toBe(0);
    await expectZeroWritesSince(gen.mock, startRefused);

    // Following load() sends its own 03 01/03 03 reads and hydrates post-restore board state
    const reloadStart = gen.mock.frameLog.length;
    await gen.keymap.load();
    const reloadRowReads = gen.mock.frameLog
      .slice(reloadStart)
      .filter((e) => e.req[0] === 0x03 && (e.req[1] === 0x01 || e.req[1] === 0x03));
    expect(reloadRowReads.length).toBe(4 * gen.device.rows.length);
    expect(gen.keymap.loadedProfile).toBe(0);
    expect(gen.keymap.values[0][k0.id]).toBe(origKey0);

    // Post-reload edit writes cleanly with journal `before` equal to post-restore keycode
    const cap = captureWritingJournalTargets();
    try {
      gen.keymap.applyKeycode([k0.id], 0x06);
      await gen.sync.flush();
    } finally {
      cap.restore();
    }

    const keyTg = cap.targets.find((t) => t.target === `keymap:0:${k0.row},${k0.col}`);
    expect(keyTg).toBeDefined();
    expect(keyTg!.before).toBe(origKey0);

    expect(await gen.mock.getKeycode(k0, 0)).toBe(0x06);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });
});

// ========================================================================= v6.47c/v6.47d: MW3A-26 & open-page restore reload
describe('T15 — v6.47c/v6.47d (noteOpenMode epoch guard MW3A-26 & open-page reload after restore)', () => {
  function captureWritingJournalTargets() {
    const targets: { kind: string; target: string; before: unknown }[] = [];
    const origSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('ae64:mkbw:')) {
        try {
          const rec = JSON.parse(v) as { journal?: { kind: string; state: string; targets: { target: string; before: unknown }[] }[] };
          for (const entry of rec.journal ?? []) {
            if (entry.state === 'writing') {
              for (const tg of entry.targets) targets.push({ kind: entry.kind, target: tg.target, before: tg.before });
            }
          }
        } catch {
          // ignore non-JSON
        }
      }
      return origSetItem.call(this, k, v);
    });
    return { targets, restore: () => spy.mockRestore() };
  }

  it('T15a (MW3A-26): held baseJob.verify read released after restoreFromBaseline with a different openMode leaves mkbw.knownOpenMode at the restore value', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.lighting.load();
    expect(gen.mkbw.knownOpenMode(0)).toBe(3);

    // Diverge board state from baseline so restoreFromBaseline(0) actually writes and reports "Đã khôi phục"
    gen.lighting.applyBase(0, { brightness: 35 }, 'Diverge before restore');
    await gen.sync.flush();
    expect((await gen.mock.getLightingBase(0)).brightness).toBe(35);

    // Capture a generic baseJob without holding the sync slot so restoreFromBaseline can run freely
    let capturedJob: SyncJob | undefined;
    const enqueueSpy = vi.spyOn(gen.sync, 'enqueue').mockImplementationOnce((job) => {
      capturedJob = job;
    });
    gen.lighting.applyBase(0, { brightness: 45 }, 'Capture baseJob');
    enqueueSpy.mockRestore();
    expect(capturedJob?.verify).toBeDefined();

    // Hold baseJob.verify's getLightingBase(0) via deferred (no frame sent; transport stays free)
    const readEntered = deferred<void>();
    const releaseRead = deferred<LightingBase>();
    vi.spyOn(gen.mock, 'getLightingBase').mockImplementationOnce(async () => {
      readEntered.resolve();
      return await releaseRead.promise;
    });

    const connBefore = gen.device.connection;
    const epochBefore = gen.mkbw.restoreEpoch;
    const verifyP = capturedJob!.verify!(gen.mock);
    let openModeAfterRestore: number | null = null;
    const noteSpy = vi.spyOn(gen.mkbw, 'noteOpenMode');
    try {
      await readEntered.promise;

      // While baseJob.verify is held with the pre-restore mark, run restoreFromBaseline(0) to completion
      const restoreRes = await gen.mkbw.restoreFromBaseline(0);
      expect(restoreRes.ok, restoreRes.message).toBe(true);
      expect(restoreRes.message).toContain('Đã khôi phục');
      expect(gen.mkbw.restoreEpoch).toBe(epochBefore + 1);

      openModeAfterRestore = gen.mkbw.knownOpenMode(0);
      expect(openModeAfterRestore).toBe(3);
      noteSpy.mockClear();

      // Release held pre-restore read with a DIFFERENT non-zero openMode (2 !== 3)
      releaseRead.resolve({
        area: 0,
        open: true,
        openMode: 2,
        mode: 1,
        brightness: 45,
        speed: 50,
        direction: 0,
        paletteIndex: 0,
      });
      await verifyP;
      await flushPromises();

      // noteOpenMode was actually called with the older epoch mark and ignored; W5 stays at the restore value (3)
      expect(noteSpy).toHaveBeenCalledWith({ conn: connBefore, epoch: epochBefore }, 0, 2);
    } finally {
      releaseRead.resolve({
        area: 0,
        open: true,
        openMode: 2,
        mode: 1,
        brightness: 45,
        speed: 50,
        direction: 0,
        paletteIndex: 0,
      });
      await verifyP;
      noteSpy.mockRestore();
    }

    expect(gen.mkbw.knownOpenMode(0)).toBe(openModeAfterRestore);
    expect(gen.lighting.knownOpenMode(0)).toBe(openModeAfterRestore);
    expect(gen.lighting.loadedProfile).toBeNull();
  });

  it('T15b (v6.47d): with open Lighting & Keymap onProfileChanged listeners, restore leaves both stores loaded with restored values and immediate edits record restored before', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.lighting.load();
    await gen.keymap.load();
    expect(gen.lighting.loadedProfile).toBe(0);
    expect(gen.keymap.loadedProfile).toBe(0);

    const k0 = gen.device.keys[0];
    const k0Cell = k0.row * LED_MATRIX_COLS + k0.col;
    const origBrightness = gen.lighting.area0Base.brightness;
    const origPalette1 = { ...gen.lighting.area0Palette[1] };
    const origKey0 = gen.keymap.values[0][k0.id];
    expect(gen.lighting.area0Matrix[k0Cell].custom).toBe(false);

    // Register the same device.onProfileChanged listeners that LightingPage.vue and KeymapPage.vue register
    let lightReloadP: Promise<void> | null = null;
    let keymapReloadP: Promise<void> | null = null;
    const offLight = gen.device.onProfileChanged(() => { lightReloadP = gen.lighting.load(true); });
    const offKeymap = gen.device.onProfileChanged(() => { keymapReloadP = gen.keymap.load(true); });

    try {
      // Edit Lighting (base, palette, per-key LED) and Keymap, then flush to board
      gen.lighting.applyBase(0, { brightness: 35 }, 'Pre-restore base');
      gen.lighting.applyPaletteColor(0, 1, { r: 12, g: 34, b: 56 }, 'Pre-restore pal');
      gen.lighting.applyKeyColors([k0.id], { r: 220, g: 40, b: 10 }, 'Pre-restore led');
      gen.keymap.activeLayer = 0;
      gen.keymap.applyKeycode([k0.id], 0x05);
      await gen.sync.flush();

      expect((await gen.mock.getLightingBase(0)).brightness).toBe(35);
      expect((await gen.mock.getPalette(0))[1]).toMatchObject({ r: 12, g: 34, b: 56 });
      expect((await gen.mock.readLedMatrix(0))[k0Cell].custom).toBe(true);
      expect(await gen.mock.getKeycode(k0, 0)).toBe(0x05);

      // Run restore to "Đã khôi phục": v6.47d moves restoreEpoch BEFORE followRestoredProfile fires onProfileChanged
      const epochBefore = gen.mkbw.restoreEpoch;
      const restoreRes = await gen.mkbw.restoreFromBaseline(0);
      expect(restoreRes.ok, restoreRes.message).toBe(true);
      expect(restoreRes.message).toContain('Đã khôi phục');
      expect(gen.mkbw.restoreEpoch).toBe(epochBefore + 1);

      expect(lightReloadP).not.toBeNull();
      expect(keymapReloadP).not.toBeNull();
      await Promise.all([lightReloadP, keymapReloadP]);
      await flushPromises();
    } finally {
      offLight();
      offKeymap();
    }

    // Both stores must be LOADED (not stale!) with restored board values (fails if epoch moved after followRestoredProfile)
    expect(gen.lighting.loadedProfile).toBe(gen.device.activeProfile);
    expect(gen.lighting.area0Base.brightness).toBe(origBrightness);
    expect(gen.lighting.area0Palette[1]).toMatchObject({ r: origPalette1.r, g: origPalette1.g, b: origPalette1.b });
    expect(gen.lighting.area0Matrix[k0Cell].custom).toBe(false);
    expect(gen.keymap.loadedProfile).toBe(gen.device.activeProfile);
    expect(gen.keymap.values[0][k0.id]).toBe(origKey0);

    // Without calling load() manually, immediate edits write cleanly with journal `before` equal to the restored board
    const cap = captureWritingJournalTargets();
    try {
      gen.lighting.applyBase(0, { brightness: 61 }, 'Post-restore base');
      gen.lighting.applyPaletteColor(0, 1, { r: 77, g: 88, b: 99 }, 'Post-restore pal');
      gen.lighting.applyKeyColors([k0.id], { r: 15, g: 25, b: 35 }, 'Post-restore led');
      gen.keymap.applyKeycode([k0.id], 0x06);
      await gen.sync.flush();
    } finally {
      cap.restore();
    }

    const baseTg = cap.targets.find((t) => t.target === 'lightBase:0');
    expect(baseTg).toBeDefined();
    expect((baseTg!.before as LightingBase).brightness).toBe(origBrightness);

    const palTg = cap.targets.find((t) => t.target === 'palette:0');
    expect(palTg).toBeDefined();
    expect((palTg!.before as PaletteEntry[])[1]).toMatchObject({ r: origPalette1.r, g: origPalette1.g, b: origPalette1.b });

    const k0Page = Math.floor(k0Cell / LED_RECORDS_PER_PACKET);
    const k0Slot = k0Cell % LED_RECORDS_PER_PACKET;
    const ledTg = cap.targets.find((t) => t.target === `ledPage:0,${k0Page}`);
    expect(ledTg).toBeDefined();
    expect((ledTg!.before as LedRecord[])[k0Slot].custom).toBe(false);

    const keyTg = cap.targets.find((t) => t.target === `keymap:0:${k0.row},${k0.col}`);
    expect(keyTg).toBeDefined();
    expect(keyTg!.before).toBe(origKey0);

    expect((await gen.mock.getLightingBase(0)).brightness).toBe(61);
    expect((await gen.mock.getPalette(0))[1]).toMatchObject({ r: 77, g: 88, b: 99 });
    expect((await gen.mock.readLedMatrix(0))[k0Cell]).toMatchObject({ custom: true, r: 15, g: 25, b: 35 });
    expect(await gen.mock.getKeycode(k0, 0)).toBe(0x06);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });
});
