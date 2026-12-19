// MKB-W step 3a part 1 — Generic writes for Travel (performance) and Advanced keys (DESIGN v6.47 §14.6–§14.9, §14.11, §14.14, §16.3, §17).
import { afterEach, beforeEach, describe, expect, it as vitestIt, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  GenericMockTransport, MockTransport, keycodeLabel,
} from '../src/protocol';
import type {
  AdvancedRecord, GenericMockName, GenericMockOptions, Performance,
} from '../src/protocol';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import { encodeDks, encodePerformance, le16, mmToUm, read16 } from '../src/protocol/codec';
import { isWriteCommand } from '../src/protocol/safety';
import { READY_SWITCHES } from '../src/data/readySwitches';
import { readyToCustomLike } from '../src/data/customSwitch';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { advancedRecordEqual, perfRecordEqual } from '../src/lib/mkbwRestore';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { useMkbwStore } from '../src/stores/mkbw';
import {
  GENERIC_MIN_TRAVEL_MM, PRESETS, perfMinMm, rangeMm, usePerformanceStore,
} from '../src/stores/performance';
import {
  DKS_FULL_HOLD, dksGroups, dksHostEligible, dksLimit, firmwareAtLeast, mptHostEligible,
  normalizeDksDbs, useAdvancedStore, validateAssignment,
} from '../src/stores/advanced';
import type {
  DksAssignment, MptAssignment, RsAssignment, SocdAssignment, SocdMode,
} from '../src/stores/advanced';
import { useSyncStore } from '../src/stores/sync';
import type { GenericJobTarget, SyncJob } from '../src/stores/sync';
import { clearTuningSnapshots, setTuningSnapshot } from '../src/stores/tuning';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function perfReplyFor(row: number, col: number, p: Performance): number[] {
  const bytes = encodePerformance({ row, col }, p);
  bytes[1] = 0x01;
  return bytes;
}

function dksReplyFor(row: number, col: number, keycodes: [number, number, number, number], travels: [number, number, number, number], dbs: [number, number]): number[] {
  const bytes = encodeDks({ pos: { row, col }, keycodes, travels, dbs });
  bytes[1] = 0x01;
  return bytes;
}

function mtReplyFor(row: number, col: number, tap: number, hold: number, time = 200): number[] {
  return [0x06, 0x01, row, col, 3, ...le16(tap), ...le16(hold), ...le16(time)];
}

function trimFrame(req: readonly number[]): number[] {
  let end = req.length;
  while (end > 4 && req[end - 1] === 0) end--;
  return req.slice(0, end);
}

function isCommitFrame(req: readonly number[]): boolean {
  return req[0] === 0x02 && req[1] === 0x02;
}

function nonCommitWritesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req).filter((f) => isWriteCommand(f) && !isCommitFrame(f));
}

function commitsSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req).filter(isCommitFrame);
}

function framesByOp(frames: readonly (readonly number[])[], family: number, op: number): (readonly number[])[] {
  return frames.filter((f) => f[0] === family && f[1] === op);
}

/** Finds `count` key IDs on the connected device whose layer 0 code is eligible as both DKS and MPT host. */
function hostKeys(device: ReturnType<typeof useDeviceStore>, count: number): number[] {
  const ids: number[] = [];
  for (const k of device.keys) {
    const code = device.layer0[k.id];
    if (dksHostEligible(code) && mptHostEligible(code)) ids.push(k.id);
    if (ids.length >= count) break;
  }
  expect(ids.length).toBe(count);
  return ids;
}

function keyIdAt(device: ReturnType<typeof useDeviceStore>, row: number, col: number): number {
  const k = device.keys.find((x) => x.row === row && x.col === col);
  expect(k, `missing key at ${row},${col}`).toBeDefined();
  return k!.id;
}

function makeDks(keyId: number, overrides: Partial<DksAssignment> = {}): DksAssignment {
  return {
    type: 'DKS',
    keys: [keyId],
    keycodes: [0x04, 0, 0, 0],
    travels: [DKS_FULL_HOLD, 0, 0, 0],
    dbs: [1.5, 3.0],
    ...overrides,
  };
}

function makeMpt(keyId: number, overrides: Partial<MptAssignment> = {}): MptAssignment {
  return {
    type: 'MPT',
    keys: [keyId],
    keycodes: [0x04, 0x05, 0x06],
    depths: [0.5, 1.5, 2.5],
    ...overrides,
  };
}

function makeSocd(k0: number, k1: number, overrides: Partial<SocdAssignment> = {}): SocdAssignment {
  return {
    type: 'SOCD',
    keys: [k0, k1],
    keycodes: [0x04, 0x07],
    delay: 10,
    mode: 0,
    ...overrides,
  };
}

function makeRs(k0: number, k1: number, overrides: Partial<RsAssignment> = {}): RsAssignment {
  return {
    type: 'RS',
    keys: [k0, k1],
    keycodes: [0x04, 0x07],
    delay: 5,
    ...overrides,
  };
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const history = useHistoryStore();
  const perf = usePerformanceStore();
  const adv = useAdvancedStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  const { baseline } = await waitForAutoWrites(mkbw);
  clearToasts();
  return { device, sync, mkbw, history, perf, adv, mock, backup: baseline };
}

async function reconnectMock(mock: GenericMockTransport) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const mod = await import('../src/protocol/mockGeneric');
  const spy = vi.spyOn(mod, 'createGenericMock').mockReturnValueOnce(mock);
  try {
    await device.connectGenericMock(mock.mockName, { latencyMs: 0 });
  } finally {
    spy.mockRestore();
  }
  return { device, sync, mkbw, mock };
}

let restorePoll: (() => void) | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  setLocale('vi');
  localStorage.clear();
  clearToasts();
  clearTuningSnapshots();
  installLocks();
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  vi.restoreAllMocks();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  clearToasts();
  clearTuningSnapshots();
  localStorage.clear();
});

const maybeSetImmediate = (globalThis as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
const realSetImmediate: ((cb: () => void) => unknown) | undefined =
  typeof maybeSetImmediate === 'function' ? maybeSetImmediate.bind(globalThis) : undefined;

async function drainTurn(): Promise<void> {
  if (realSetImmediate) {
    await new Promise<void>((resolve) => { realSetImmediate(resolve); });
    return;
  }
  for (let i = 0; i < 32; i++) await Promise.resolve();
}

/**
 * Runs each test with fake setTimeout/setInterval so mock frame exchanges (latencyMs: 0)
 * and 1500 ms TransportTimeoutError paths execute immediately without Windows ~15.6 ms timer ticks,
 * while still running through the real transport, Lock 1, Lock 2, and sync runner paths.
 */
async function runWithFastTimers(fn: () => Promise<void> | void): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let settled = false;
  let ok = false;
  let error: unknown;
  const p = Promise.resolve()
    .then(() => fn())
    .then(
      () => {
        settled = true;
        ok = true;
      },
      (err) => {
        settled = true;
        error = err;
      },
    );
  try {
    let idle = 0;
    for (let step = 0; step < 200_000 && !settled; step++) {
      await drainTurn();
      if (settled) break;
      if (vi.getTimerCount() > 0) {
        idle = 0;
        await vi.advanceTimersToNextTimerAsync();
      } else {
        idle++;
        if (idle > 500) break;
      }
    }
    if (!settled) {
      throw new Error('Test did not settle under fake timers');
    }
    if (!ok) throw error;
    await p;
  } finally {
    vi.useRealTimers();
  }
}

function fastEach<A, B>(cases: readonly (readonly [A, B])[]): (
  name: string,
  fn: (a: A, b: B) => Promise<void> | void,
  timeout?: number,
) => void;
function fastEach<T>(cases: readonly T[]): (
  name: string,
  fn: (arg: T) => Promise<void> | void,
  timeout?: number,
) => void;
function fastEach(cases: readonly unknown[]) {
  return (name: string, fn: (...args: unknown[]) => Promise<void> | void, timeout?: number) =>
    vitestIt.each(cases)(name, (...args: unknown[]) => runWithFastTimers(() => fn(...args)), timeout);
}

const it = Object.assign(
  (name: string, fn: () => Promise<void> | void, timeout?: number) =>
    vitestIt(name, () => runWithFastTimers(fn), timeout),
  { each: fastEach },
);

// ------------------------------------------------------------------ T1: RG1 — AE64 unchanged

describe('T1: RG1 — AE64 perf & advanced unchanged (MW1-3)', () => {
  it('max and pro run through runBatch, keep 0.001 floor, M8 tolerance, W4 mouse/modifiers, and AE64 commit order', async () => {
    // Pure helpers on AE64 (default generic=false)
    expect(perfMinMm(0.001)).toBe(0.001);
    expect(perfMinMm(0.01)).toBe(0.01);
    expect(perfMinMm(0)).toBe(0.001);
    expect(firmwareAtLeast('1.1.3.0', '1.1.3.0')).toBe(true);
    expect(firmwareAtLeast(undefined, '1.1.3.0')).toBe(true);
    for (const fw of ['1.1.3.0', undefined]) {
      const groups = dksGroups(fw);
      const mouse = groups.find((g) => g.id === 'mouse');
      const ext = groups.find((g) => g.id === 'extended');
      expect(mouse?.codes).toContain(0x4000);
      expect(ext?.codes).toContain(224);
      expect(ext?.codes).toContain(230);
    }

    // Pro connection: runGenericBatch never called
    const device = useDeviceStore();
    const sync = useSyncStore();
    const perf = usePerformanceStore();
    const adv = useAdvancedStore();
    const genericSpy = vi.spyOn(sync, 'runGenericBatch');

    await device.connectDemo('pro');
    await perf.load();
    expect(perf.apply([0], () => ({ normalPress: 1.5 }), 'pro-test')).toBe(1);
    await sync.flush();
    expect(genericSpy).not.toHaveBeenCalled();

    // Max connection: M8 floor raise (0.05 -> 0.1) accepted with keptNotices, DKS mouse code allowed, commit(5) before verify & commit(2) inside verify
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    await perf.load();
    await adv.load();

    // M8 floor raise on AE64 Max: writing 0.05 returns 0.100 on read-back -> accepted with keptNotices
    const origGetPerf = mock.getPerformance.bind(mock);
    let raiseOnce = true;
    const getPerfSpy = vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      const p = await origGetPerf(pos);
      if (raiseOnce && pos.row === device.keys[0].row && pos.col === device.keys[0].col && mmToUm(p.normalPress) === 50) {
        raiseOnce = false;
        return { ...p, normalPress: 0.1, normalRelease: 0.1 };
      }
      return p;
    });
    expect(perf.apply([0], () => ({ mode: 0, normalPress: 0.05 }), 'm8')).toBe(1);
    await sync.flush();
    getPerfSpy.mockRestore();
    expect(perf.keptNotices.length).toBeGreaterThan(0);
    expect(perf.values[0].normalPress).toBe(0.1);

    // AE64 DKS with firmware >= 1.1.3.0 allows mouse code 0x4000 and commits group 5 before verify, then group 2 inside verify
    device.info = { ...device.info!, firmware: '1.1.3.0' };
    const outFrames: number[][] = [];
    const off = mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out') outFrames.push(Array.from(bytes));
    });
    const [k0] = hostKeys(device, 1);
    await adv.save(makeDks(k0, { keycodes: [0x4000, 0, 0, 0] }));
    off();

    const commit5Idx = outFrames.findIndex((f) => f[0] === 0x02 && f[1] === 0x02 && f[2] === 0x05);
    const write0402Idx = outFrames.findIndex((f) => f[0] === 0x04 && f[1] === 0x02);
    const commit2Idx = outFrames.findIndex((f) => f[0] === 0x02 && f[1] === 0x02 && f[2] === 0x02);
    expect(commit5Idx).toBeGreaterThan(-1);
    expect(write0402Idx).toBeGreaterThan(commit5Idx);
    expect(commit2Idx).toBeGreaterThan(write0402Idx);
    expect(genericSpy).not.toHaveBeenCalled();

    // AE64 never instantiates the MKB-W store (neither restoreEpoch watchers nor ledger notes call useMkbwStore)
    const freshPinia = createPinia();
    setActivePinia(freshPinia);
    const aeDev = useDeviceStore();
    const aePerf = usePerformanceStore();
    const aeAdv = useAdvancedStore();
    await aeDev.connectDemo('max');
    await aePerf.load();
    await aeAdv.load();
    expect(aePerf.apply([0], () => ({ normalPress: 1.5 }), 'ae64-no-mkbw')).toBe(1);
    await useSyncStore().flush();
    await aeAdv.save(makeDks(hostKeys(aeDev, 1)[0]));
    expect((freshPinia as unknown as { _s: Map<string, unknown> })._s.has('mkbw')).toBe(false);
    await aeDev.disconnect({ flush: false });
  }, 20_000);
});

// ------------------------------------------------------------------ T2: RG2 — max vs gmax Travel

describe('T2: RG2 — max vs gmax Travel 1 key & 10-key preset (MW2-1)', () => {
  it('produces byte-identical 04 02 write frames and 02 02 commit frames, with normalRelease === normalPress', async () => {
    // 1. Run on AE64 max
    const deviceMax = useDeviceStore();
    const syncMax = useSyncStore();
    const perfMax = usePerformanceStore();
    await deviceMax.connectDemo('max');
    const maxMock = deviceMax.transport as MockTransport;
    await perfMax.load();

    const k0Pos = { row: deviceMax.keys[0].row, col: deviceMax.keys[0].col };
    const tenPositions = deviceMax.keys.slice(0, 10).map((k) => ({ row: k.row, col: k.col }));

    const maxOneOut: number[][] = [];
    let off = maxMock.onPacketRaw((dir, b) => { if (dir === 'out') maxOneOut.push(Array.from(b)); });
    expect(perfMax.apply([0], () => ({ mode: 0, normalPress: 1.4, normalRelease: 1.9 }), 'one')).toBe(1);
    await syncMax.flush();
    off();

    const maxTenOut: number[][] = [];
    off = maxMock.onPacketRaw((dir, b) => { if (dir === 'out') maxTenOut.push(Array.from(b)); });
    expect(perfMax.apply(Array.from({ length: 10 }, (_, i) => i), () => ({ ...PRESETS[1].values }), 'preset')).toBe(10);
    await syncMax.flush();
    off();

    await deviceMax.disconnect({ flush: false });

    // 2. Run identical edits on generic gmax (fresh Pinia)
    setActivePinia(createPinia());
    clearToasts();
    const { device, sync, perf, mock } = await connectAndEnable('gmax');
    await perf.load();

    const gK0 = keyIdAt(device, k0Pos.row, k0Pos.col);
    const gTenIds = tenPositions.map((p) => keyIdAt(device, p.row, p.col));

    const startOne = mock.frameLog.length;
    expect(perf.apply([gK0], () => ({ mode: 0, normalPress: 1.4, normalRelease: 1.9 }), 'one')).toBe(1);
    await sync.flush();
    const gOneAll = mock.frameLog.slice(startOne).map((e) => e.req);

    const startTen = mock.frameLog.length;
    expect(perf.apply(gTenIds, () => ({ ...PRESETS[1].values }), 'preset')).toBe(10);
    await sync.flush();
    const gTenAll = mock.frameLog.slice(startTen).map((e) => e.req);

    // Compare filtered writes and commits byte-for-byte
    const cmp = (ae64All: number[][], genAll: number[][], expectedWrites: number) => {
      const aeWrites = ae64All.filter((f) => isWriteCommand(f) && !isCommitFrame(f)).map(trimFrame);
      const genWrites = genAll.filter((f) => isWriteCommand(f) && !isCommitFrame(f)).map(trimFrame);
      const aeCommits = ae64All.filter(isCommitFrame).map(trimFrame);
      const genCommits = genAll.filter(isCommitFrame).map(trimFrame);
      expect(genWrites.length).toBe(expectedWrites);
      expect(genWrites).toEqual(aeWrites);
      expect(genCommits).toEqual(aeCommits);
      expect(genCommits).toEqual([[0x02, 0x02, 0x02, 0x00]]);

      // Every 04 02 ties normalRelease to normalPress (MW2-1)
      for (const f of genWrites) {
        expect(f[0]).toBe(0x04);
        expect(f[1]).toBe(0x02);
        expect(read16(f, 7)).toBe(read16(f, 5));
      }

      // Every non-write, non-commit frame on gmax is strictly D3 (04 01) or D4 (02 03 01) at its named place
      expect(genAll[0].slice(0, 3)).toEqual([0x02, 0x03, 0x01]); // step 1
      expect(genAll[genAll.length - 1].slice(0, 3)).toEqual([0x02, 0x03, 0x01]); // step 6
      const commitIdx = genAll.findIndex(isCommitFrame);
      expect(genAll[commitIdx - 1].slice(0, 3)).toEqual([0x02, 0x03, 0x01]); // step 4
      for (let i = 0; i < genAll.length; i++) {
        const f = genAll[i];
        if (isWriteCommand(f)) continue;
        const isD4 = f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x01;
        const isD3 = f[0] === 0x04 && f[1] === 0x01;
        expect(isD4 || isD3).toBe(true);
        if (isD3) {
          // D3 sits immediately after its own 04 02
          expect(genAll[i - 1][0]).toBe(0x04);
          expect(genAll[i - 1][1]).toBe(0x02);
          expect(genAll[i - 1][2]).toBe(f[2]);
          expect(genAll[i - 1][3]).toBe(f[3]);
        }
      }
    };

    cmp(maxOneOut, gOneAll, 1);
    cmp(maxTenOut, gTenAll, 10);
  }, 20_000);
});

// ------------------------------------------------------------------ T3: RG2 — max vs gmax Advanced

describe('T3: RG2 — max vs gmax DKS, MPT, SOCD, RS, delete (MWF5-5, M3A-14)', () => {
  it('matches max write and commit frames byte-for-byte with 0 stray 04 01 before step 1 and Travel unloaded', async () => {
    const runOps = async (mode: 'max' | 'gmax') => {
      setActivePinia(createPinia());
      clearToasts();
      const device = useDeviceStore();
      const sync = useSyncStore();
      const perf = usePerformanceStore();
      const adv = useAdvancedStore();
      let gMock: GenericMockTransport | null = null;
      let mMock: MockTransport | null = null;

      if (mode === 'max') {
        await device.connectDemo('max');
        mMock = device.transport as MockTransport;
      } else {
        const res = await connectAndEnable('gmax');
        gMock = res.mock;
      }
      // Travel is deliberately NOT loaded (perf.loadedProfile === null)
      expect(perf.loadedProfile).toBeNull();
      await adv.load();

      const kA = keyIdAt(device, 3, 1); // A
      const kD = keyIdAt(device, 3, 3); // D
      const dks = makeDks(kA);
      const mpt = makeMpt(kA);
      const socd = makeSocd(kA, kD);
      const rs = makeRs(kA, kD);

      const capturedTargets: GenericJobTarget[][] = [];
      if (mode === 'gmax') {
        const origRun = sync.runGenericBatch;
        vi.spyOn(sync, 'runGenericBatch').mockImplementation((jobs, opts) => {
          for (const j of jobs) {
            const tg = typeof j.targets === 'function' ? j.targets() : (j.targets ?? []);
            capturedTargets.push(structuredClone(tg as GenericJobTarget[]));
          }
          return origRun(jobs, opts);
        });
      }

      const captureOp = async (fn: () => Promise<void>): Promise<number[][]> => {
        if (gMock) {
          const start = gMock.frameLog.length;
          await fn();
          return gMock.frameLog.slice(start).map((e) => e.req);
        }
        const frames: number[][] = [];
        const off = mMock!.onPacketRaw((dir, b) => { if (dir === 'out') frames.push(Array.from(b)); });
        await fn();
        off();
        return frames;
      };

      const logs: Record<string, number[][]> = {};
      logs.saveDks = await captureOp(() => adv.save(dks));
      logs.rmDks = await captureOp(() => adv.remove(adv.byKey.get(kA)!));
      logs.saveMpt = await captureOp(() => adv.save(mpt));
      logs.rmMpt = await captureOp(() => adv.remove(adv.byKey.get(kA)!));
      logs.saveSocd = await captureOp(() => adv.save(socd));
      logs.rmSocd = await captureOp(() => adv.remove(adv.byKey.get(kA)!));
      logs.saveRs = await captureOp(() => adv.save(rs));
      logs.rmRs = await captureOp(() => adv.remove(adv.byKey.get(kA)!));

      if (mode === 'gmax') {
        const mkbw = useMkbwStore();
        expect(mkbw.boardStop).toBeNull();
        expect(mkbw.sessionStop).toBeNull();
        expect(mkbw.journal).toEqual([]);
        // Kills M3A-14: first saveDks target `adv` before must be NONE (board record), NOT optimistic DKS
        const firstAdvBefore = capturedTargets[0].find((t) => t.target.startsWith('adv:'))?.before as AdvancedRecord;
        expect(firstAdvBefore.type).toBe('NONE');
        // Second op (rmDks) target `adv` before must be DKS (board record), NOT optimistic NONE
        const rmAdvBefore = capturedTargets[1].find((t) => t.target.startsWith('adv:'))?.before as AdvancedRecord;
        expect(rmAdvBefore.type).toBe('DKS');
      }

      await device.disconnect({ flush: false });
      return logs;
    };

    const maxLogs = await runOps('max');
    const gmaxLogs = await runOps('gmax');

    for (const op of Object.keys(maxLogs)) {
      const aeWrites = maxLogs[op].filter((f) => isWriteCommand(f) && !isCommitFrame(f)).map(trimFrame);
      const genWrites = gmaxLogs[op].filter((f) => isWriteCommand(f) && !isCommitFrame(f)).map(trimFrame);
      const aeCommits = maxLogs[op].filter(isCommitFrame).map(trimFrame);
      const genCommits = gmaxLogs[op].filter(isCommitFrame).map(trimFrame);

      expect(genWrites, `${op} write frames`).toEqual(aeWrites);
      expect(genCommits, `${op} commit frames`).toEqual(aeCommits);
      expect(genCommits, `${op} commits 5 then 2`).toEqual([[0x02, 0x02, 0x05, 0x00], [0x02, 0x02, 0x02, 0x00]]);

      // First frame on gmax MUST be step 1 `02 03 01` (0 stray 04 01 before step 1!)
      const gAll = gmaxLogs[op];
      expect(gAll[0].slice(0, 3), `${op} starts with step 1 02 03 01`).toEqual([0x02, 0x03, 0x01]);
      expect(gAll[gAll.length - 1].slice(0, 3), `${op} ends with step 6 02 03 01`).toEqual([0x02, 0x03, 0x01]);
      // Commits occur strictly AFTER step 4 `02 03 01` (never inside verify, MWF5-5)
      const firstCommit = gAll.findIndex(isCommitFrame);
      expect(gAll[firstCommit - 1].slice(0, 3), `${op} step 4 before commits`).toEqual([0x02, 0x03, 0x01]);
      // Every non-write, non-commit frame is strictly D3/D4/D6 (02 03 01, 06 01, 04 01)
      for (const f of gAll) {
        if (isWriteCommand(f)) continue;
        const ok = (f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x01)
          || (f[0] === 0x06 && f[1] === 0x01)
          || (f[0] === 0x04 && f[1] === 0x01);
        expect(ok, `${op} unexpected frame ${f.slice(0, 4)}`).toBe(true);
      }
    }
  }, 25_000);
});

// ------------------------------------------------------------------ T4: F5 — Tuning reset (AE64-like)

describe('T4: F5 — tuningReset on g60 & gmax, DKS + SOCD (MWF5-5)', () => {
  it.each([
    ['g60', { quirks: { tuningReset: true } }],
    ['gmax', {}],
  ] as const)('%s: sends 04 02 write-back + P2 read-back, step 5 commits 5 then 2, no job commit', async (name, opts) => {
    const { device, mkbw, history, adv, mock } = await connectAndEnable(name, opts);
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);

    // DKS (1 key)
    let start = mock.frameLog.length;
    await adv.save(makeDks(k0));
    let frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(framesByOp(frames, 0x06, 0x02)).toHaveLength(1);
    expect(framesByOp(frames, 0x04, 0x02)).toHaveLength(1);
    // P2 read-back immediately after 04 02
    const wbIdx = frames.findIndex((f) => f[0] === 0x04 && f[1] === 0x02);
    expect(frames[wbIdx + 1].slice(0, 2)).toEqual([0x04, 0x01]);
    expect(commitsSince(mock, start).map(trimFrame)).toEqual([[0x02, 0x02, 0x05, 0x00], [0x02, 0x02, 0x02, 0x00]]);
    // Both commits happen after step 4 `02 03 01`
    const firstC = frames.findIndex(isCommitFrame);
    expect(frames[firstC - 1].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(history.canUndo).toBe(true);

    // Clear DKS then save SOCD pair (2 keys)
    await adv.remove(adv.byKey.get(k0)!);
    start = mock.frameLog.length;
    await adv.save(makeSocd(k0, k1));
    frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(framesByOp(frames, 0x06, 0x02)).toHaveLength(2);
    expect(framesByOp(frames, 0x04, 0x02)).toHaveLength(2);
    expect(commitsSince(mock, start).map(trimFrame)).toEqual([[0x02, 0x02, 0x05, 0x00], [0x02, 0x02, 0x02, 0x00]]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(history.canUndo).toBe(true);
  }, 20_000);
});

// ------------------------------------------------------------------ T5: F5 — No side effect

describe('T5: F5 — no side effect on g60 & gmax (tuningReset: false), DKS + SOCD (MWF5-4, MWF5-5)', () => {
  it.each([
    ['g60', {}],
    ['gmax', { quirks: { tuningReset: false } }],
  ] as const)('%s: sends 0 04 02 frames and commits group 5 only', async (name, opts) => {
    const { device, mkbw, history, adv, mock } = await connectAndEnable(name, opts);
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);

    // DKS
    let start = mock.frameLog.length;
    await adv.save(makeDks(k0));
    expect(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)).toHaveLength(0);
    expect(commitsSince(mock, start).map(trimFrame)).toEqual([[0x02, 0x02, 0x05, 0x00]]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(history.canUndo).toBe(true);

    // Clear then SOCD pair
    await adv.remove(adv.byKey.get(k0)!);
    start = mock.frameLog.length;
    await adv.save(makeSocd(k0, k1));
    expect(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)).toHaveLength(0);
    expect(commitsSince(mock, start).map(trimFrame)).toEqual([[0x02, 0x02, 0x05, 0x00]]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(history.canUndo).toBe(true);
  }, 20_000);
});

// ------------------------------------------------------------------ T6: F5 — calibrate changed

describe('T6: F5 — calibrate changed (MWF5-1, MWF5-3, M3A-13)', () => {
  it.each([
    ['g60', 'DKS'],
    ['g60', 'SOCD'],
    ['gmax', 'DKS'],
    ['gmax', 'SOCD'],
  ] as const)('%s %s: board stop, sideEffect log, 0 04 02, 0 commits, stray journal with adv+perf targets, silent onDrop', async (name, kind) => {
    const { device, mkbw, history, adv, mock } = await connectAndEnable(name, { quirks: { sideEffect: 'calibrate' } });
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);
    const involvedCount = kind === 'DKS' ? 1 : 2;

    const start = mock.frameLog.length;
    const assignment = kind === 'DKS' ? makeDks(k0) : makeSocd(k0, k1);
    await expect(adv.save(assignment)).rejects.toThrow();

    const frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.writeLog.some((w) => w.result === 'sideEffect')).toBe(true);
    expect(framesByOp(frames, 0x04, 0x02)).toHaveLength(0);
    expect(commitsSince(mock, start)).toHaveLength(0);
    expect(history.canUndo).toBe(false);

    // Journal entry is stray with both adv:r,c and perf:r,c per key
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('stray');
    expect(mkbw.journal[0].targets).toHaveLength(involvedCount * 2);
    const targetNames = mkbw.journal[0].targets.map((t) => t.target);
    const expectedKeys = kind === 'DKS' ? [k0] : [k0, k1];
    for (const id of expectedKeys) {
      const pos = device.keys[id];
      expect(targetNames).toContain(`adv:${pos.row},${pos.col}`);
      expect(targetNames).toContain(`perf:${pos.row},${pos.col}`);
    }

    // M3A-13: 0 extra 06 01 reads after verify step 3 (exactly 1 per key in step 1 + 1 per key in verify)
    expect(framesByOp(frames, 0x06, 0x01)).toHaveLength(involvedCount * 2);
  }, 20_000);
});

// ------------------------------------------------------------------ T7: F5 — switch triple changed

describe('T7: F5 — switch triple changed (MWF5-1, M3A-11)', () => {
  it.each([
    ['g60', 'DKS'],
    ['g60', 'SOCD'],
    ['gmax', 'DKS'],
    ['gmax', 'SOCD'],
  ] as const)('%s %s: board stop, sideEffect log, 0 04 02, 0 commits, 1 attempt only', async (name, kind) => {
    const { device, mkbw, history, adv, mock } = await connectAndEnable(name, { quirks: { sideEffect: 'triple' } });
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);
    const involvedCount = kind === 'DKS' ? 1 : 2;

    const start = mock.frameLog.length;
    await expect(adv.save(kind === 'DKS' ? makeDks(k0) : makeSocd(k0, k1))).rejects.toThrow();

    const frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.writeLog.some((w) => w.result === 'sideEffect')).toBe(true);
    expect(framesByOp(frames, 0x04, 0x02)).toHaveLength(0);
    expect(commitsSince(mock, start)).toHaveLength(0);
    expect(history.canUndo).toBe(false);
    // 1 attempt only (no settle retry loop, M3A-11)
    expect(framesByOp(frames, 0x06, 0x02)).toHaveLength(involvedCount);
  }, 20_000);
});

// ------------------------------------------------------------------ T8: F5 — axis changed alone & with tuningReset

describe('T8: F5 — axis changed alone & with tuningReset (M3A-10)', () => {
  it('axis alone (tuningReset: false): accepted with 0 04 02, commit 5 only, and propagates P1.axis to perf store so follow-up Travel edit passes W1', async () => {
    const { device, sync, mkbw, perf, adv, mock } = await connectAndEnable('g60', {
      quirks: { sideEffect: 'axis', tuningReset: false },
    });
    await perf.load();
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);

    for (const [label, targetId, saveFn] of [
      ['DKS', k0, () => adv.save(makeDks(k0))],
      ['SOCD', k1, async () => {
        await adv.remove(adv.byKey.get(k0)!);
        await adv.save(makeSocd(k0, k1));
      }],
    ] as const) {
      const axisBefore = perf.boardValueOf(targetId)!.axis;
      const start = mock.frameLog.length;
      await saveFn();
      const frames = mock.frameLog.slice(start).map((e) => e.req);
      expect(framesByOp(frames, 0x04, 0x02), label).toHaveLength(0);
      expect(commitsSince(mock, start).every((c) => c[2] === 0x05), label).toBe(true);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();

      // P1.axis propagated to perf store (M3A-10)
      const axisAfter = perf.boardValueOf(targetId)!.axis;
      expect(axisAfter, label).not.toBe(axisBefore);

      // Follow-up Travel edit carries P1.axis and commits cleanly without W1 refusal
      const perfStart = mock.frameLog.length;
      const nextNp = perf.values[targetId].normalPress === 1.6 ? 1.4 : 1.6;
      expect(perf.apply([targetId], () => ({ normalPress: nextNp }), 'after-axis')).toBe(1);
      await sync.flush();
      const perfWrites = framesByOp(mock.frameLog.slice(perfStart).map((e) => e.req), 0x04, 0x02);
      expect(perfWrites).toHaveLength(1);
      expect(perfWrites[0][19]).toBe(axisAfter);
      expect(commitsSince(mock, perfStart).map(trimFrame)).toEqual([[0x02, 0x02, 0x02, 0x00]]);
      expect(mkbw.boardStop).toBeNull();
    }
  }, 20_000);

  it('axis + tuningReset (axisOnAssign: true): 04 02 carries P1.axis, commits 5 then 2, and follow-up Travel edit succeeds', async () => {
    const { device, sync, mkbw, perf, adv, mock } = await connectAndEnable('g60', {
      quirks: { tuningReset: true, axisOnAssign: true },
    });
    await perf.load();
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);

    const axisBefore0 = perf.boardValueOf(k0)!.axis;
    let start = mock.frameLog.length;
    await adv.save(makeDks(k0));
    let wb = framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02);
    expect(wb).toHaveLength(1);
    expect(wb[0][19]).not.toBe(axisBefore0);
    expect(perf.boardValueOf(k0)!.axis).toBe(wb[0][19]);
    expect(commitsSince(mock, start).map(trimFrame)).toEqual([[0x02, 0x02, 0x05, 0x00], [0x02, 0x02, 0x02, 0x00]]);

    // SOCD pair
    await adv.remove(adv.byKey.get(k0)!);
    const axisBefore1 = perf.boardValueOf(k1)!.axis;
    start = mock.frameLog.length;
    await adv.save(makeSocd(k0, k1));
    wb = framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02);
    expect(wb).toHaveLength(2);
    expect(wb[1][19]).not.toBe(axisBefore1);
    expect(commitsSince(mock, start).map(trimFrame)).toEqual([[0x02, 0x02, 0x05, 0x00], [0x02, 0x02, 0x02, 0x00]]);

    // Follow-up Travel edit on k1 carries updated P1.axis
    const perfStart = mock.frameLog.length;
    expect(perf.apply([k1], () => ({ normalPress: 1.3 }), 'after-axis-reset')).toBe(1);
    await sync.flush();
    const perfWrites = framesByOp(mock.frameLog.slice(perfStart).map((e) => e.req), 0x04, 0x02);
    expect(perfWrites).toHaveLength(1);
    expect(perfWrites[0][19]).toBe(wb[1][19]);
    expect(mkbw.boardStop).toBeNull();
  }, 20_000);
});

// ------------------------------------------------------------------ T9: F5 — write-back stored differently

describe('T9: F5 — writeBackDiffers (MWF5-2, M3A-11)', () => {
  it.each([
    ['g60', 'DKS'],
    ['g60', 'SOCD'],
    ['gmax', 'DKS'],
    ['gmax', 'SOCD'],
  ] as const)('%s %s: board stop, 0 commits, 1 attempt only, no history', async (name, kind) => {
    const { device, mkbw, history, adv, mock } = await connectAndEnable(name, {
      quirks: { tuningReset: true, writeBackDiffers: true },
    });
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);
    const involvedCount = kind === 'DKS' ? 1 : 2;

    const start = mock.frameLog.length;
    await expect(adv.save(kind === 'DKS' ? makeDks(k0) : makeSocd(k0, k1))).rejects.toThrow();

    const frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(mkbw.boardStop).not.toBeNull();
    expect(commitsSince(mock, start)).toHaveLength(0);
    expect(framesByOp(frames, 0x06, 0x02)).toHaveLength(involvedCount);
    expect(history.canUndo).toBe(false);
  }, 20_000);
});

// ------------------------------------------------------------------ T10: F5 — 06 01 read-back differs

describe('T10: F5 — 06 01 read-back mismatch & exact compare (M3A-9, M3A-11)', () => {
  it.each(['DKS', 'SOCD'] as const)('mismatchOn 06 02 (%s): board stop, 0 04 02, 0 commits, 1 attempt only', async (kind) => {
    const { device, mkbw, history, adv, mock } = await connectAndEnable('g60', {
      quirks: { mismatchOn: '06 02' },
    });
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);
    const involvedCount = kind === 'DKS' ? 1 : 2;

    const start = mock.frameLog.length;
    await expect(adv.save(kind === 'DKS' ? makeDks(k0) : makeSocd(k0, k1))).rejects.toThrow();

    const frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(mkbw.boardStop).not.toBeNull();
    expect(framesByOp(frames, 0x04, 0x02)).toHaveLength(0);
    expect(commitsSince(mock, start)).toHaveLength(0);
    expect(framesByOp(frames, 0x06, 0x02)).toHaveLength(involvedCount);
    expect(history.canUndo).toBe(false);
  }, 20_000);

  it('rejects 1 µm wire difference (1501 µm vs 1500 µm) and sub-0.5 µm floating difference (1.5005 vs 1.5, kills M3A-9)', async () => {
    // (a) 1 µm wire difference via reply override (1501 µm read back when 1500 µm written)
    {
      const { device, mkbw, adv, mock } = await connectAndEnable('g60');
      await adv.load();
      const [k0] = hostKeys(device, 1);
      const pos = device.keys[k0];
      let sawWrite = false;
      mock.setReplyOverride((req) => {
        if (req[0] === 0x06 && req[1] === 0x02 && req[2] === pos.row && req[3] === pos.col) {
          sawWrite = true;
          return undefined;
        }
        if (sawWrite && req[0] === 0x06 && req[1] === 0x01 && req[2] === pos.row && req[3] === pos.col) {
          return dksReplyFor(pos.row, pos.col, [0x04, 0, 0, 0], [DKS_FULL_HOLD, 0, 0, 0], [1.501, 3.0]);
        }
        return undefined;
      });
      const start = mock.frameLog.length;
      await expect(adv.save(makeDks(k0, { dbs: [1.5, 3.0] }))).rejects.toThrow();
      expect(mkbw.boardStop).not.toBeNull();
      expect(commitsSince(mock, start)).toHaveLength(0);
      await device.disconnect({ flush: false });
    }

    // (b) Sub-0.5 µm boundary (1.5005 vs 1.5): Math.abs(1.5005 - 1.5) < 0.0005 passes sameRecord, but mmToUm(1.5005) === 1501 fails advancedRecordEqual (M3A-9)
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();
      const { device, mkbw, adv, mock } = await connectAndEnable('g60');
      await adv.load();
      const [k0] = hostKeys(device, 1);
      const origGetAdv = mock.getAdvanced.bind(mock);
      let readCount = 0;
      vi.spyOn(mock, 'getAdvanced').mockImplementation(async (pos) => {
        const real = await origGetAdv(pos);
        readCount++;
        // Call 1 = step 1 pre-check (NONE); Call 2 = step 3 verify read-back (DKS)
        if (readCount === 2 && real.type === 'DKS') {
          return { ...real, deadzones: [1.5005, real.deadzones[1]] };
        }
        return real;
      });
      const start = mock.frameLog.length;
      await expect(adv.save(makeDks(k0, { dbs: [1.5, 3.0] }))).rejects.toThrow();
      expect(mkbw.boardStop).not.toBeNull();
      expect(commitsSince(mock, start)).toHaveLength(0);
    }
  }, 20_000);
});

// ------------------------------------------------------------------ T11: Step-4 F4 & Step-5 commit failure + WR11 replug & restore

describe('T11: Step-4 F4 & Step-5 commit failure after verify + WR11 restore (MW6-17, M3A-11, M3A-12, M3A-14, M3A-15)', () => {
  it('step-4 F4 after SOCD verify rejects, pushes no history, leaves 4 WR11 targets, and restoreJournal recovers all 4', async () => {
    const { device, mkbw, history, adv, mock } = await connectAndEnable('gmax');
    await adv.load();
    const k0 = keyIdAt(device, 3, 1);
    const k1 = keyIdAt(device, 3, 3);
    const p0Before = mkbw.profilePerfOf(0, device.keys[k0].row, device.keys[k0].col)!;
    const p1Before = mkbw.profilePerfOf(0, device.keys[k1].row, device.keys[k1].col)!;

    // Seed a stale tuning.ts snapshot to kill M3A-15 (generic write must read live P0, never tuning.ts)
    setTuningSnapshot(0, k0, { ...p0Before, normalPress: 0.77, normalRelease: 0.77 });

    // Switch hardware profile right when step-4 `02 03 01` arrives (after verify returned true)
    let profileReads = 0;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01) {
        profileReads++;
        if (profileReads === 2) mock.setHardwareProfile(1);
      }
      return undefined;
    });

    const start = mock.frameLog.length;
    await expect(adv.save(makeSocd(k0, k1))).rejects.toThrow();
    mock.setReplyOverride(undefined);

    const frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(commitsSince(mock, start)).toHaveLength(0);
    expect(framesByOp(frames, 0x06, 0x02)).toHaveLength(2); // 1 attempt only (M3A-11)
    expect(framesByOp(frames, 0x04, 0x02)).toHaveLength(2); // tuning write-back used live P0, NOT 0.77 (M3A-15)
    expect(read16(framesByOp(frames, 0x04, 0x02)[0], 5)).toBe(mmToUm(p0Before.normalPress));
    expect(history.canUndo).toBe(false); // M3A-12
    expect(mkbw.sessionStop?.kind).toBe('f4');

    // Journal entry holds 4 targets (adv + perf for both keys) with exact pre-write board befores (MW6-17, M3A-14)
    expect(mkbw.journal).toHaveLength(1);
    const entry = mkbw.journal[0];
    expect(entry.state).toBe('stray');
    expect(entry.profile).toBe(0);
    expect(entry.targets).toHaveLength(4);
    const byTarget = new Map(entry.targets.map((t) => [t.target, t.before]));
    const pos0 = device.keys[k0];
    const pos1 = device.keys[k1];
    expect((byTarget.get(`adv:${pos0.row},${pos0.col}`) as AdvancedRecord).type).toBe('NONE');
    expect((byTarget.get(`adv:${pos1.row},${pos1.col}`) as AdvancedRecord).type).toBe('NONE');
    expect(perfRecordEqual(byTarget.get(`perf:${pos0.row},${pos0.col}`) as Performance, p0Before)).toBe(true);
    expect(perfRecordEqual(byTarget.get(`perf:${pos1.row},${pos1.col}`) as Performance, p1Before)).toBe(true);

    // Reconnect WITHOUT replug on profile 0: replug check reads all 4 targets and marks entry still different
    mock.setHardwareProfile(0);
    const nextMock = mock.reconnect();
    await device.disconnect({ flush: false });
    const reconnected = await reconnectMock(nextMock);
    await reconnected.mkbw.waitForFactsRead();

    // Verify replug check read all 4 targets (both 06 01 and both 04 01)
    const reconFrames = nextMock.frameLog.map((e) => e.req);
    for (const pos of [pos0, pos1]) {
      expect(reconFrames.some((f) => f[0] === 0x06 && f[1] === 0x01 && f[2] === pos.row && f[3] === pos.col)).toBe(true);
      expect(reconFrames.some((f) => f[0] === 0x04 && f[1] === 0x01 && f[2] === pos.row && f[3] === pos.col)).toBe(true);
    }
    expect(reconnected.mkbw.hasBlockingJournal).toBe(true);

    // restoreJournal runs Plan A (clears SOCD) then Plan B (restores perf after tuningReset)
    const restoreStart = nextMock.frameLog.length;
    const res = await reconnected.mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(reconnected.mkbw.journal).toEqual([]);
    const rFrames = nextMock.frameLog.slice(restoreStart).map((e) => e.req);
    expect(framesByOp(rFrames, 0x06, 0x02).length).toBeGreaterThanOrEqual(2);
    expect(framesByOp(rFrames, 0x04, 0x02).length).toBeGreaterThanOrEqual(2);
    // Board now holds NONE and original perf for both keys
    expect((await nextMock.getAdvanced(pos0)).type).toBe('NONE');
    expect((await nextMock.getAdvanced(pos1)).type).toBe('NONE');
    expect(perfRecordEqual(await nextMock.getPerformance(pos0), p0Before)).toBe(true);
    expect(perfRecordEqual(await nextMock.getPerformance(pos1), p1Before)).toBe(true);
  }, 25_000);

  it('step-5 commit timeout (timeoutWriteOn: 02 02) rejects, pushes no history, and runs 1 attempt only', async () => {
    const { device, mkbw, history, adv, mock } = await connectAndEnable('gmax', {
      quirks: { timeoutWriteOn: '02 02' },
    });
    await adv.load();
    const k0 = keyIdAt(device, 3, 1);
    const k1 = keyIdAt(device, 3, 3);

    const start = mock.frameLog.length;
    await expect(adv.save(makeSocd(k0, k1))).rejects.toThrow();

    const frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(framesByOp(frames, 0x06, 0x02)).toHaveLength(2); // 1 attempt only (M3A-11)
    expect(history.canUndo).toBe(false); // M3A-12
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('uncertain');
    expect(mkbw.journal[0].targets).toHaveLength(4);
  }, 20_000);
});

// ------------------------------------------------------------------ T12: RG3 Store — Step grid & unknown step

describe('T12: RG3 Store — step grid & unknown step (MW3-4, M3A-1, M3A-2)', () => {
  it('g12 (10 µm) snaps 1.235 -> 1.24, floors 3315 µm range down to 3.31; g75 (1 µm) writes 1.234; 30 µm step rounds 0.05 up to 0.12', async () => {
    // g12 10 µm step + rangeMax 3315 µm
    {
      const { sync, perf, mock } = await connectAndEnable('g12', {
        quirks: { range: { key: '1,0', um: 3315 } },
      });
      await perf.load();
      let start = mock.frameLog.length;
      expect(perf.apply([0], () => ({ normalPress: 1.235 }), 'snap-10')).toBe(1);
      await sync.flush();
      expect(perf.values[0].normalPress).toBe(1.24);
      const f1 = framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02);
      expect(f1).toHaveLength(1);
      expect(read16(f1[0], 5)).toBe(1240);
      expect(read16(f1[0], 5) % 10).toBe(0);

      // M3A-2: 3315 µm rangeMax must clamp DOWN to 3.31 (3310 µm), NEVER round up to 3.32 (3320 µm)
      start = mock.frameLog.length;
      expect(perf.apply([0], () => ({ normalPress: 4.0 }), 'range-floor')).toBe(1);
      await sync.flush();
      expect(perf.values[0].normalPress).toBe(3.31);
      const f2 = framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02);
      expect(read16(f2[0], 5)).toBe(3310);
      await useDeviceStore().disconnect({ flush: false });
    }

    // g75 1 µm step
    {
      setActivePinia(createPinia());
      clearToasts();
      const { sync, perf, mock } = await connectAndEnable('g75');
      await perf.load();
      const start = mock.frameLog.length;
      expect(perf.apply([0], () => ({ normalPress: 1.234 }), 'snap-1')).toBe(1);
      await sync.flush();
      expect(perf.values[0].normalPress).toBe(1.234);
      expect(read16(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)[0], 5)).toBe(1234);
      await useDeviceStore().disconnect({ flush: false });
    }

    // Non-divisor 30 µm step: lower bound must round UP to 0.12 (120 µm), NOT down to 0.09 (90 µm) (M3A-2)
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();
      expect(perfMinMm(0.03, true)).toBe(0.12);
      const grid30: Performance = {
        mode: 1, normalPress: 1.98, normalRelease: 1.98, rtFirstTouch: 0.99, rtPress: 0.51, rtRelease: 0.51,
        pressDeadStroke: 0.09, releaseDeadStroke: 0.09, axis: 0, calibrate: 1,
        axisV2Id: 0x3001, axisRangeMax: 3300, axisCoefficient: 20000,
      };
      let useSeed = true;
      const { sync, perf, mock } = await connectAndEnable('g60', {
        quirks: { roundStep: 30, range: { key: '1,0', um: 3300 } },
        overrideReply: (req) => {
          if (req[0] === 0x02 && req[1] === 0x0c && req[2] === 0x00) return [0x02, 0x0c, 0x00, 30, 1];
          if (req[0] === 0x04 && req[1] === 0x02 && req[2] === 1 && req[3] === 0) {
            useSeed = false;
            return undefined;
          }
          if (useSeed && req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0) {
            return perfReplyFor(1, 0, grid30);
          }
          return undefined;
        },
      });
      await perf.load();
      const start = mock.frameLog.length;
      expect(perf.apply([0], () => ({ normalPress: 0.05 }), 'step30')).toBe(1);
      await sync.flush();
      expect(perf.values[0].normalPress).toBe(0.12);
      expect(read16(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)[0], 5)).toBe(120);
    }
  }, 30_000);

  it('unknown step (missing 02 0c 00): perf.apply and perf.fixDeepTravel return 0 with 0 write frames (M3A-1)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const history = useHistoryStore();
    const perf = usePerformanceStore();

    // Key (1,0) starts with a deep value 3.8 mm > 3.31 mm so fixDeepTravel would act if not guarded
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { missing: '02 0c 00' },
      overrideReply: (req) => {
        if (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0) {
          return perfReplyFor(1, 0, {
            mode: 0, normalPress: 3.8, normalRelease: 3.8, rtFirstTouch: 1.0, rtPress: 0.5, rtRelease: 0.5,
            pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 0, calibrate: 1,
            axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000,
          });
        }
        return undefined;
      },
    });
    const mock = device.transport as GenericMockTransport;
    await perf.load();
    expect(device.unknown.rtPrecision).toBe(true);
    expect(perf.deepKeys).toContain(0);

    const start = mock.frameLog.length;
    expect(perf.apply([0], () => ({ normalPress: 1.5 }), 'unk')).toBe(0);
    expect(perf.fixDeepTravel()).toBe(0);
    await sync.flush().catch(() => undefined);
    await flushPromises();

    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
    expect(history.canUndo).toBe(false);
  }, 20_000);
});

// ------------------------------------------------------------------ T13: RG3 Store — 0.1 mm floor, caps, W2, FST-R0, no M8

describe('T13: RG3 Store — 0.1 mm floor, caps, W2 4.0 mm, FST-R0, and no M8 (MW3-5, MW3-6, MW6-4, M3A-3)', () => {
  it.each(WRITE_MOCK_NAMES)('%s: 0.1 mm floor and RT/deadzone caps', async (name) => {
    expect(GENERIC_MIN_TRAVEL_MM).toBe(0.1);
    expect(perfMinMm(0.001, true)).toBe(0.1);
    expect(perfMinMm(0.01, true)).toBe(0.1);

    const opts: GenericMockOptions = name === 'godd' ? { quirks: { profiles: 4 } } : {};
    const { sync, mkbw, perf, mock } = await connectAndEnable(name, opts);
    await perf.load();

    // 0.05 clamps to 0.100 (MW3-5)
    let start = mock.frameLog.length;
    expect(perf.apply([0], () => ({ mode: 0, normalPress: 0.05 }), 'floor')).toBe(1);
    await sync.flush();
    expect(perf.values[0].normalPress).toBe(0.1);
    expect(read16(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)[0], 5)).toBe(100);
    expect(mkbw.boardStop).toBeNull();

    // RT caps at 2.0, deadzones cap at 1.0
    start = mock.frameLog.length;
    expect(perf.apply([0], () => ({ rtPress: 2.5, rtRelease: 2.5, pressDeadStroke: 1.5, releaseDeadStroke: 1.5 }), 'caps')).toBe(1);
    await sync.flush();
    expect(perf.values[0].rtPress).toBe(2.0);
    expect(perf.values[0].rtRelease).toBe(2.0);
    expect(perf.values[0].pressDeadStroke).toBe(1.0);
    expect(perf.values[0].releaseDeadStroke).toBe(1.0);
    expect(mkbw.boardStop).toBeNull();
  }, 20_000);

  it('W2 4.0 mm cap on rangeMax 4500 (MW3-6), rtHiUm capped by rangeMax 1500 (M3A-3), FST-R0, and grid fixDeepTravel', async () => {
    // W2 4.0 mm cap while rangeMm keeps raw 4.5 mm
    {
      const { sync, mkbw, perf, mock } = await connectAndEnable('g75', {
        quirks: { range: { key: '0,0', um: 4500 } },
      });
      await perf.load();
      expect(rangeMm(perf.values[0])).toBe(4.5);
      const start = mock.frameLog.length;
      expect(perf.apply([0], () => ({ normalPress: 4.5, rtFirstTouch: 4.5 }), 'w2')).toBe(1);
      await sync.flush();
      expect(perf.values[0].normalPress).toBe(4.0);
      expect(perf.values[0].rtFirstTouch).toBe(4.0);
      const f = framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)[0];
      expect(read16(f, 5)).toBe(4000);
      expect(read16(f, 9)).toBe(4000);
      expect(mkbw.boardStop).toBeNull();
      await useDeviceStore().disconnect({ flush: false });
    }

    // M3A-3: rtPress/rtRelease capped by rangeMax 1500 µm (1.5 mm < 2.0 mm)
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();
      let useSeed = true;
      const shortSwitch: Performance = {
        mode: 1, normalPress: 1.0, normalRelease: 1.0, rtFirstTouch: 1.0, rtPress: 0.5, rtRelease: 0.5,
        pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 0, calibrate: 1,
        axisV2Id: 0x3001, axisRangeMax: 1500, axisCoefficient: 20000,
      };
      const { sync, mkbw, perf, mock } = await connectAndEnable('g75', {
        quirks: { range: { key: '0,0', um: 1500 } },
        overrideReply: (req) => {
          if (req[0] === 0x04 && req[1] === 0x02 && req[2] === 0 && req[3] === 0) {
            useSeed = false;
            return undefined;
          }
          if (useSeed && req[0] === 0x04 && req[1] === 0x01 && req[2] === 0 && req[3] === 0) {
            return perfReplyFor(0, 0, shortSwitch);
          }
          return undefined;
        },
      });
      await perf.load();
      const start = mock.frameLog.length;
      expect(perf.apply([0], () => ({ rtPress: 2.0, rtRelease: 2.0 }), 'rt-range')).toBe(1);
      await sync.flush();
      expect(perf.values[0].rtPress).toBe(1.5);
      expect(perf.values[0].rtRelease).toBe(1.5);
      const f = framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)[0];
      expect(read16(f, 11)).toBe(1500);
      expect(read16(f, 13)).toBe(1500);
      expect(mkbw.boardStop).toBeNull();
      await useDeviceStore().disconnect({ flush: false });
    }

    // FST-R0 + mode-entry raise to 0.100 on generic
    {
      setActivePinia(createPinia());
      clearToasts();
      let seededPerf: Performance = {
        mode: 0, normalPress: 2.0, normalRelease: 2.0, rtFirstTouch: 0.05, rtPress: 0.05, rtRelease: 0.05,
        pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 0, calibrate: 1,
        axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000,
      };
      let useSeed = true;
      const { sync, mkbw, perf } = await connectAndEnable('g60', {
        overrideReply: (req) => {
          if (req[0] === 0x04 && req[1] === 0x02 && req[2] === 1 && req[3] === 0) {
            useSeed = false;
            return undefined;
          }
          if (useSeed && req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0) {
            return perfReplyFor(1, 0, seededPerf);
          }
          return undefined;
        },
      });
      await perf.load();
      // Editing normalPress alone keeps rtFirstTouch=0.05 untouched (FST-R0)
      expect(perf.apply([0], () => ({ normalPress: 1.8 }), 'fst-r0')).toBe(1);
      await sync.flush();
      expect(perf.values[0].normalPress).toBe(1.8);
      expect(perf.values[0].rtFirstTouch).toBe(0.05);
      expect(mkbw.boardStop).toBeNull();

      // Entering RT mode raises rtFirstTouch / rtPress / rtRelease from 0.05 to 0.100
      expect(perf.apply([0], () => ({ mode: 1 }), 'enter-rt')).toBe(1);
      await sync.flush();
      expect(perf.values[0].mode).toBe(1);
      expect(perf.values[0].rtFirstTouch).toBe(0.1);
      expect(perf.values[0].rtPress).toBe(0.1);
      expect(perf.values[0].rtRelease).toBe(0.1);
      expect(mkbw.boardStop).toBeNull();
      await useDeviceStore().disconnect({ flush: false });
    }

    // fixDeepTravel lands on step grid (30 µm step, rangeMax 4500 with normalPress 4.20 > 4.0 W2 limit -> lowered to 3.99 on grid)
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();
      let useSeed = true;
      const deepPerf: Performance = {
        mode: 0, normalPress: 4.2, normalRelease: 4.2, rtFirstTouch: 0.99, rtPress: 0.51, rtRelease: 0.51,
        pressDeadStroke: 0.09, releaseDeadStroke: 0.09, axis: 0, calibrate: 1,
        axisV2Id: 0x3001, axisRangeMax: 4500, axisCoefficient: 20000,
      };
      const { sync, mkbw, perf } = await connectAndEnable('g60', {
        quirks: { roundStep: 30, range: { key: '1,0', um: 4500 } },
        overrideReply: (req) => {
          if (req[0] === 0x02 && req[1] === 0x0c && req[2] === 0x00) return [0x02, 0x0c, 0x00, 30, 1];
          if (req[0] === 0x04 && req[1] === 0x02 && req[2] === 1 && req[3] === 0) {
            useSeed = false;
            return undefined;
          }
          if (useSeed && req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0) {
            return perfReplyFor(1, 0, deepPerf);
          }
          return undefined;
        },
      });
      await perf.load();
      expect(perf.deepKeys).toContain(0);
      expect(perf.fixDeepTravel()).toBe(1);
      await sync.flush();
      expect(perf.values[0].normalPress).toBe(3.99);
      expect(perf.values[0].normalRelease).toBe(3.99);
      expect(mkbw.boardStop).toBeNull();
    }
  }, 40_000);

  it('no M8 tolerance on generic: floorRaise: 200 and floorRaise: 100 (on FST-R0 0.05 field) both set board stop with 0 commits and empty keptNotices (MW6-4)', async () => {
    // (a) floorRaise: 200 when writing 0.15 -> stored as 0.200 -> board stop
    {
      const { sync, mkbw, perf, mock } = await connectAndEnable('g60', { quirks: { floorRaise: 200 } });
      await perf.load();
      const start = mock.frameLog.length;
      expect(perf.apply([0], () => ({ mode: 0, normalPress: 0.15 }), 'floor200')).toBe(1);
      await expect(sync.flush()).rejects.toThrow();
      expect(mkbw.boardStop).not.toBeNull();
      expect(commitsSince(mock, start)).toHaveLength(0);
      expect(perf.keptNotices).toEqual([]);
      await useDeviceStore().disconnect({ flush: false });
    }

    // (b) floorRaise: 100 when key carries FST-R0 rtFirstTouch=0.05 -> board raises 0.05 -> 0.100 (exact AE64 M8 window w<0.1, r<=0.1005) -> board stop (kills MW6-4!)
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();
      let useSeed = true;
      const seed: Performance = {
        mode: 0, normalPress: 2.0, normalRelease: 2.0, rtFirstTouch: 0.05, rtPress: 0.5, rtRelease: 0.5,
        pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 0, calibrate: 1,
        axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000,
      };
      const { sync, mkbw, perf, mock } = await connectAndEnable('g60', {
        quirks: { floorRaise: 100 },
        overrideReply: (req) => {
          if (req[0] === 0x04 && req[1] === 0x02 && req[2] === 1 && req[3] === 0) {
            useSeed = false;
            return undefined;
          }
          if (useSeed && req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0) {
            return perfReplyFor(1, 0, seed);
          }
          return undefined;
        },
      });
      await perf.load();
      const start = mock.frameLog.length;
      expect(perf.apply([0], () => ({ normalPress: 1.8 }), 'm8-reject')).toBe(1);
      await expect(sync.flush()).rejects.toThrow();
      expect(mkbw.boardStop).not.toBeNull();
      expect(commitsSince(mock, start)).toHaveLength(0);
      expect(perf.keptNotices).toEqual([]);
    }
  }, 25_000);
});

// ------------------------------------------------------------------ T14: RG3 Store — Mode 2 on 1.2 vs 1.3 & W1 no switch / restoreAxis

describe('T14: RG3 Store — mode 2 on 1.2 vs 1.3 & W1 sensor/switch/restoreAxis (MW3-7, MW3-8, M3A-5, M3A-6)', () => {
  it.each(['g12', 'gtwin'] as const)('%s (protocol 1.2): drops mode 2 on mode-1 key with 0 frames, keeps mode 2 when key already reports mode 2 (M3A-6)', async (name) => {
    const { sync, perf, mock } = await connectAndEnable(name);
    await perf.load();
    const start = mock.frameLog.length;
    expect(perf.apply([0], () => ({ mode: 2 }), 'mode2-12')).toBe(0);
    await sync.flush();
    await flushPromises();
    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
    await useDeviceStore().disconnect({ flush: false });

    // Key already reporting mode 2 keeps mode 2 when editing rtPress
    setActivePinia(createPinia());
    clearToasts();
    let useSeed = true;
    const mode2Perf: Performance = {
      mode: 2, normalPress: 2.0, normalRelease: 2.0, rtFirstTouch: 1.0, rtPress: 0.5, rtRelease: 0.5,
      pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 0, calibrate: 1,
      axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000,
    };
    const r2 = await connectAndEnable(name, {
      overrideReply: (req) => {
        if (req[0] === 0x04 && req[1] === 0x02 && req[2] === 1 && req[3] === 0) {
          useSeed = false;
          return undefined;
        }
        if (useSeed && req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0) {
          return perfReplyFor(1, 0, mode2Perf);
        }
        return undefined;
      },
    });
    await r2.perf.load();
    const s2 = r2.mock.frameLog.length;
    expect(r2.perf.apply([0], () => ({ mode: 2, rtPress: 0.3 }), 'keep-mode2')).toBe(1);
    await r2.sync.flush();
    const f = framesByOp(r2.mock.frameLog.slice(s2).map((e) => e.req), 0x04, 0x02)[0];
    expect(f[4]).toBe(2);
    expect(read16(f, 11)).toBe(300);
  }, 25_000);

  it('g60 (protocol 1.3): allows mode 2, planSwitch/applySwitch no-op, restoreAxis refuses with 0 frames (M3A-5), write preserves all 5 sensor fields (MW3-7, MW3-8)', async () => {
    const { sync, mkbw, perf, mock } = await connectAndEnable('g60');
    await perf.load();

    // Mode 2 allowed on 1.3
    let start = mock.frameLog.length;
    expect(perf.apply([0], () => ({ mode: 2 }), 'mode2-13')).toBe(1);
    await sync.flush();
    expect(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)[0][4]).toBe(2);

    // Switch picker disabled on generic
    expect(perf.catalog).toBeNull();
    const customChoice = { kind: 'custom' as const, custom: readyToCustomLike(READY_SWITCHES[0]) };
    start = mock.frameLog.length;
    const plan = perf.planSwitch(customChoice, [0]);
    expect(plan.write).toBe(0);
    expect(plan.rename).toBe(0);
    expect(perf.applySwitch(customChoice, [0])).toEqual({ status: 'noop' });
    await sync.flush();
    await flushPromises();
    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);

    // restoreAxis refuses all keys with 0 frames (M3A-5)
    start = mock.frameLog.length;
    const res = await perf.restoreAxis({ 0: perf.values[0], 1: perf.values[1] });
    expect(res).toEqual({
      restored: [],
      failed: [],
      refused: [
        { id: 0, reason: tr('mkbw.refusal.blocked') },
        { id: 1, reason: tr('mkbw.refusal.blocked') },
      ],
    });
    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);

    // W1 sensor block preservation (MW3-7, MW3-8): tamper with values[0]'s 5 sensor fields -> write STILL sends fresh.get(0)'s 5 fields verbatim
    const boardRec = perf.boardValueOf(0)!;
    perf.values = {
      ...perf.values,
      0: {
        ...perf.values[0],
        axis: (boardRec.axis + 1) & 0xff,
        calibrate: boardRec.calibrate ? 0 : 1,
        axisV2Id: boardRec.axisV2Id + 1,
        axisRangeMax: boardRec.axisRangeMax - 100,
        axisCoefficient: boardRec.axisCoefficient + 50,
      },
    };
    start = mock.frameLog.length;
    expect(perf.apply([0], () => ({ normalPress: 1.5 }), 'w1-check')).toBe(1);
    await sync.flush();
    const f = framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)[0];
    expect(f[19]).toBe(boardRec.axis);
    expect(f[20]).toBe(boardRec.calibrate);
    expect(read16(f, 21)).toBe(boardRec.axisV2Id);
    expect(read16(f, 23)).toBe(boardRec.axisRangeMax);
    expect(read16(f, 25)).toBe(boardRec.axisCoefficient);
    expect(mkbw.boardStop).toBeNull();
  }, 20_000);
});

// ------------------------------------------------------------------ T15: RG3 Store — W4 & W3 seen codes

describe('T15: RG3 Store — W4 firmwareAtLeast/dksGroups & W3 seen codes (MW3-9, MW3-10)', () => {
  it('firmwareAtLeast always false on generic; dksGroups excludes Mouse & modifiers >= 224 unless seen; adv.save enforces both', async () => {
    for (const fw of ['1.1.3.0', '2.0.0.0', undefined]) {
      expect(firmwareAtLeast(fw, '1.1.3.0', true)).toBe(false);
      const groups = dksGroups(fw, { generic: true });
      expect(groups.find((g) => g.id === 'mouse')).toBeUndefined();
      const ext = groups.find((g) => g.id === 'extended')!;
      expect(ext.codes.some((c) => c >= 224)).toBe(false);
    }

    // Unseen mouse code 0x4000 refused on g60 (0 frames), allowed once seenCode reports it
    {
      const { device, adv, mock } = await connectAndEnable('g60');
      await adv.load();
      const [k0] = hostKeys(device, 1);
      const start = mock.frameLog.length;
      await expect(adv.save(makeDks(k0, { keycodes: [0x4000, 0, 0, 0] }))).rejects.toThrow(tr('advanced.errOutput'));
      expect(mock.frameLog.length).toBe(start);
      await device.disconnect({ flush: false });
    }
    {
      setActivePinia(createPinia());
      clearToasts();
      const { device, mkbw, adv } = await connectAndEnable('g60', {
        quirks: { seenCode: { where: 'layer1', code: 0x4000 } },
      });
      await adv.load();
      const seen = (device.transport as GenericMockTransport).seenCodesSnapshot();
      const mouseGroup = dksGroups(device.info?.firmware, { generic: true, seenCodes: seen }).find((g) => g.id === 'mouse');
      expect(mouseGroup?.codes).toEqual([0x4000]);
      const [k0] = hostKeys(device, 1);
      await adv.save(makeDks(k0, { keycodes: [0x4000, 0, 0, 0] }));
      expect(mkbw.boardStop).toBeNull();
      await device.disconnect({ flush: false });
    }

    // Unseen modifier 224 refused on godd (no modifiers in KEYS_ODD), allowed once seenCode reports 224
    {
      setActivePinia(createPinia());
      clearToasts();
      const { device, adv, mock } = await connectAndEnable('godd', { quirks: { profiles: 4 } });
      await adv.load();
      const [k0] = hostKeys(device, 1);
      const start = mock.frameLog.length;
      await expect(adv.save(makeDks(k0, { keycodes: [224, 0, 0, 0] }))).rejects.toThrow(tr('advanced.errOutput'));
      expect(mock.frameLog.length).toBe(start);
      await device.disconnect({ flush: false });
    }
    {
      setActivePinia(createPinia());
      clearToasts();
      const { device, mkbw, adv } = await connectAndEnable('godd', {
        quirks: { profiles: 4, seenCode: { where: 'layer1', code: 224 } },
      });
      await adv.load();
      const [k0] = hostKeys(device, 1);
      await adv.save(makeDks(k0, { keycodes: [224, 0, 0, 0] }));
      expect(mkbw.boardStop).toBeNull();
    }
  }, 40_000);
});

// ------------------------------------------------------------------ T16: RG3 Store — DKS/MPT/SOCD/RS limits

describe('T16: RG3 Store — DKS range & step, MPT step/range, SOCD/RS delay/pair/mode (M3A-7, M3A-8)', () => {
  it.each(WRITE_MOCK_NAMES)('%s: enforces DKS/MPT step & limits and SOCD/RS delay/pair/blocked/mode', async (name) => {
    const opts: GenericMockOptions = name === 'godd' ? { quirks: { profiles: 4 } } : {};
    const { device, mkbw, adv, mock } = await connectAndEnable(name, opts);
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);

    // DKS [1.5, 3.3] succeeds on >= 3.31 mm key
    await adv.save(makeDks(k0, { dbs: [1.5, 3.3] }));
    expect(mkbw.boardStop).toBeNull();
    await adv.remove(adv.byKey.get(k0)!);

    // Invalid cases send 0 frames
    const start = mock.frameLog.length;
    await expect(adv.save(makeDks(k0, { dbs: [1.5, 3.4] }))).rejects.toThrow(tr('advanced.errDksDbs', { min: '0.1', max: '3.3' }));
    await expect(adv.save(makeDks(k0, { dbs: [1.55, 2.5] }))).rejects.toThrow(tr('advanced.errDksDbs', { min: '0.1', max: '3.3' })); // M3A-8
    await expect(adv.save(makeMpt(k0, { depths: [0.55, 1.0, 1.5] }))).rejects.toThrow(tr('advanced.errMptDepths')); // M3A-8
    await expect(adv.save(makeSocd(k0, k1, { delay: 51 }))).rejects.toThrow(tr('advanced.errDelay'));
    await expect(adv.save(makeSocd(k0, k0))).rejects.toThrow(tr('advanced.errPairSame'));
    await expect(adv.save(makeSocd(k0, k1, { keycodes: [0xf20a, 0x07] }))).rejects.toThrow(tr('advanced.errOutput'));
    await expect(adv.save(makeSocd(k0, k1, { mode: 4 as SocdMode }))).rejects.toThrow(tr('error.socdMode'));
    await expect(adv.save(makeRs(k0, k1, { delay: 51 }))).rejects.toThrow(tr('advanced.errDelay'));
    expect(mock.frameLog.length).toBe(start);

    // Valid SOCD/RS at delay 50 succeed
    await adv.save(makeSocd(k0, k1, { delay: 50 }));
    await adv.remove(adv.byKey.get(k0)!);
    await adv.save(makeRs(k0, k1, { delay: 50 }));
    expect(mkbw.boardStop).toBeNull();
  }, 20_000);

  it('g75 range 3000 µm: DKS [1.5, 3.0] succeeds, [1.5, 3.1] refused with 0 frames (M3A-7), MPT > 3.0 refused', async () => {
    const { device, mkbw, adv, mock } = await connectAndEnable('g75', {
      quirks: { range: { key: '3,1', um: 3000 } },
    });
    await adv.load();
    const kA = keyIdAt(device, 3, 1);

    expect(dksLimit(mkbw.profilePerfOf(0, 3, 1))).toBe(3.0);
    expect(normalizeDksDbs([1.5, 3.3], 3.0)).toEqual([1.5, 3.0]);

    const start = mock.frameLog.length;
    await expect(adv.save(makeDks(kA, { dbs: [1.5, 3.1] }))).rejects.toThrow(tr('advanced.errDksDbs', { min: '0.1', max: '3.0' })); // M3A-7
    await expect(adv.save(makeMpt(kA, { depths: [0.5, 1.5, 3.1] }))).rejects.toThrow(tr('advanced.errMptDepths'));
    expect(mock.frameLog.length).toBe(start);

    await adv.save(makeDks(kA, { dbs: [1.5, 3.0] }));
    expect(mkbw.boardStop).toBeNull();
  }, 20_000);
});

// ------------------------------------------------------------------ T17: RG3 Store — W3 blocked-code read-only advanced record

describe('T17: RG3 Store — W3 blocked-code read-only advanced records & Q6 MT clear (MW3-14, M3A-16)', () => {
  it('refuses blocked codes in validateAssignment/save/remove even when seenCode reports them, and allows clearing non-blocked MT', async () => {
    const { device, mkbw, adv, mock } = await connectAndEnable('g60', {
      quirks: { seenCode: { where: 'layer1', code: 0xf200 } },
      overrideReply: (req) => {
        if (req[0] === 0x06 && req[1] === 0x01) {
          // Key (3,1) A: DKS holding blocked 0xF200
          if (req[2] === 3 && req[3] === 1) {
            return dksReplyFor(3, 1, [0xf200, 0, 0, 0], [DKS_FULL_HOLD, 0, 0, 0], [1.5, 3.0]);
          }
          // Key (3,2) S: MT holding blocked 0xF20A
          if (req[2] === 3 && req[3] === 2) {
            return mtReplyFor(3, 2, 0x04, 0xf20a);
          }
          // Key (3,3) D: MT holding normal codes (cleared via Q6)
          if (req[2] === 3 && req[3] === 3) {
            return mtReplyFor(3, 3, 0x04, 0x05);
          }
        }
        return undefined;
      },
    });
    await adv.load();

    const kA = keyIdAt(device, 3, 1);
    const kS = keyIdAt(device, 3, 2);
    const kD = keyIdAt(device, 3, 3);
    const kF = keyIdAt(device, 3, 4);

    // Pure validation refuses BLOCKED_KEYCODES even when present in seenCodes (MW3-14)
    const seenWithBlocked = new Set([0xf200, 0xf20a]);
    expect(validateAssignment(makeDks(kF, { keycodes: [0xf200, 0, 0, 0] }), {
      layer0: (id) => device.layer0[id], generic: true, seenCodes: seenWithBlocked,
    })).toBe(tr('advanced.errOutput'));
    expect(validateAssignment(makeSocd(kF, kD, { keycodes: [0xf200, 0x05] }), {
      layer0: (id) => device.layer0[id], generic: true, seenCodes: seenWithBlocked,
    })).toBe(tr('advanced.errOutput'));

    expect(adv.blockedCodeForKey(kA)).toBe(0xf200);
    expect(adv.blockedCodeForKey(kS)).toBe(0xf20a);
    expect(adv.blockedCodeForKey(kD)).toBeNull();

    const msgF200 = tr('mkbw.w3.blockedCell', { code: keycodeLabel(0xf200).long! });
    const msgF20A = tr('mkbw.w3.blockedCell', { code: keycodeLabel(0xf20a).long! });

    const start = mock.frameLog.length;
    // Overwriting kA, moving onto kA, moving off kA, and removing kA/kS all refuse with 0 frames (MW3-14, M3A-16)
    await expect(adv.save(makeDks(kA), adv.byKey.get(kA)!)).rejects.toThrow(msgF200);
    await expect(adv.save(makeDks(kA))).rejects.toThrow(msgF200);
    await expect(adv.save(makeDks(kF), adv.byKey.get(kA)!)).rejects.toThrow(msgF200);
    await expect(adv.remove(adv.byKey.get(kA)!)).rejects.toThrow(msgF200);
    await expect(adv.remove(adv.byKey.get(kS)!)).rejects.toThrow(msgF20A);
    expect(mock.frameLog.length).toBe(start);

    // Q6: clearing a non-blocked MT record succeeds (stop reply override for (3,3) once 06 02 clears it)
    let clearedD = false;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x06 && req[1] === 0x02 && req[2] === 3 && req[3] === 3) {
        clearedD = true;
        return undefined;
      }
      if (!clearedD && req[0] === 0x06 && req[1] === 0x01 && req[2] === 3 && req[3] === 3) {
        return mtReplyFor(3, 3, 0x04, 0x05);
      }
      return undefined;
    });
    await adv.remove(adv.byKey.get(kD)!);
    expect(adv.records[kD].type).toBe('NONE');
    expect(mkbw.boardStop).toBeNull();
  }, 20_000);
});

// ------------------------------------------------------------------ T18: Refusals send 0 frames, revert UI, preserve board before

describe('T18: Refusals send 0 write frames, revert UI, and preserve board before across batches (M3A-4, M3A-13, M3A-14)', () => {
  it('(a) writes off, (b) board stopped, (c) restoreRunning enqueueRefusal: 0 write frames, UI reverted, 0 stray reads', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    const history = useHistoryStore();
    const perf = usePerformanceStore();
    const adv = useAdvancedStore();

    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);
    await perf.load();
    await adv.load();
    const [k0] = hostKeys(device, 1);
    const origNp = perf.values[k0].normalPress;

    // (a) Writes off via session stop (DESIGN v6.49 removes static writesOff / disableWrites)
    const stopWrites = () => {
      mock.endGenericWrites();
      mkbw.writesEnabled = false;
      mkbw.sessionStop = { at: new Date().toISOString(), kind: 'timeout', reason: 'test stop' };
    };
    stopWrites();
    let start = mock.frameLog.length;
    expect(perf.apply([k0], () => ({ normalPress: 1.5 }), 'off')).toBe(1);
    await expect(sync.flush()).rejects.toThrow();
    await flushPromises();
    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
    expect(perf.values[k0].normalPress).toBe(origNp);

    history.clear();
    start = mock.frameLog.length;
    await expect(adv.save(makeDks(k0))).rejects.toThrow();
    await flushPromises();
    expect(mock.frameLog.slice(start)).toHaveLength(0); // 0 writes AND 0 refreshKeys reads (M3A-13)
    expect(adv.records[k0].type).toBe('NONE');
    expect(history.canUndo).toBe(false);

    // Resume writes, save one DKS, then session-stop writes and try remove
    mkbw.sessionStop = null;
    expect(await mkbw.tryAutoResume()).toBe(true);
    await adv.save(makeDks(k0));
    history.clear();
    stopWrites();
    start = mock.frameLog.length;
    await expect(adv.remove(adv.byKey.get(k0)!)).rejects.toThrow();
    await flushPromises();
    expect(mock.frameLog.slice(start)).toHaveLength(0);
    expect(adv.records[k0].type).toBe('DKS');
    expect(history.canUndo).toBe(false);

    // (c) restoreRunning enqueueRefusal (synchronous put-back, 0 frames)
    mkbw.sessionStop = null;
    expect(await mkbw.tryAutoResume()).toBe(true);
    const heldAdv = adv.byKey.get(k0)!;
    // Trigger restoreFromBaseline with a deferred first read so mkbw.restoreRunning === true
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((r) => { releaseRestore = r; });
    const origGetLayout = mock.getLayoutStyle.bind(mock);
    const holdSpy = vi.spyOn(mock, 'getLayoutStyle').mockImplementationOnce(async (row) => {
      await restoreGate;
      return origGetLayout(row);
    });
    const restorePromise = mkbw.restoreFromBaseline(0);
    await flushPromises();
    expect(mkbw.restoreRunning).toBe(true);

    start = mock.frameLog.length;
    expect(perf.apply([k0], () => ({ normalPress: 1.4 }), 'during-restore')).toBe(1);
    expect(perf.values[k0].normalPress).toBe(origNp); // reverted AT ONCE (v6.45b)
    await expect(adv.remove(heldAdv)).rejects.toThrow(tr('mkbw.restore.running'));
    expect(adv.records[k0].type).toBe('DKS');
    await expect(adv.save(makeDks(hostKeys(device, 2)[1]))).rejects.toThrow(tr('mkbw.restore.running'));
    expect(adv.records[hostKeys(device, 2)[1]].type).toBe('NONE');
    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
    expect(history.canUndo).toBe(false);

    releaseRestore();
    await restorePromise;
    holdSpy.mockRestore();

    // (b) Board stopped
    await device.disconnect({ flush: false });
    setActivePinia(createPinia());
    clearToasts();
    const s = await connectAndEnable('g60', { quirks: { mismatchOn: '04 02' } });
    await s.perf.load();
    await s.adv.load();
    const [sk0] = hostKeys(s.device, 1);
    const sOrigNp = s.perf.values[sk0].normalPress;
    expect(s.perf.apply([sk0], () => ({ normalPress: 1.5 }), 'trigger-stop')).toBe(1);
    await expect(s.sync.flush()).rejects.toThrow();
    expect(s.mkbw.boardStop).not.toBeNull();
    const afterStopNp = s.perf.values[sk0].normalPress;
    s.history.clear();

    const stopStart = s.mock.frameLog.length;
    expect(s.perf.apply([sk0], () => ({ normalPress: 1.2 }), 'while-stopped')).toBe(1);
    await expect(s.sync.flush()).rejects.toThrow();
    await flushPromises();
    expect(nonCommitWritesSince(s.mock, stopStart)).toHaveLength(0);
    expect(s.perf.values[sk0].normalPress).toBe(afterStopNp);
    expect(sOrigNp).toBeGreaterThan(0);

    const advStopStart = s.mock.frameLog.length;
    await expect(s.adv.save(makeDks(sk0))).rejects.toThrow();
    await flushPromises();
    expect(s.mock.frameLog.slice(advStopStart)).toHaveLength(0);
    expect(s.adv.records[sk0].type).toBe('NONE');
    expect(s.history.canUndo).toBe(false);
  }, 30_000);

  it('(d) undecodable 06 01 (mkbw.adv.keyReadOnly) and (e) godd count 6 (mkbw.feat.profiles): 0 write frames, 0 refreshKeys reads, UI reverted (M3A-13)', async () => {
    // (d) undecodable 06 01
    {
      const { device, mkbw, history, adv, mock } = await connectAndEnable('gmax', {
        quirks: { undecodable: '3,1' },
      });
      await adv.load();
      const kA = keyIdAt(device, 3, 1);
      const readonlyEntry = adv.byKey.get(kA)!;
      expect(readonlyEntry.type).toBe('READONLY');

      const start = mock.frameLog.length;
      await expect(adv.remove(readonlyEntry)).rejects.toThrow(tr('mkbw.adv.keyReadOnly'));
      await flushPromises();
      const frames = mock.frameLog.slice(start).map((e) => e.req);
      expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
      expect(framesByOp(frames, 0x06, 0x01)).toHaveLength(0); // 0 refreshKeys reads (M3A-13)
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(adv.records[kA].type).toBe('UNKNOWN');
      expect(history.canUndo).toBe(false);
      await device.disconnect({ flush: false });
    }

    // (e) godd count 6
    {
      setActivePinia(createPinia());
      clearToasts();
      const { device, sync, mkbw, history, perf, adv, mock } = await connectAndEnable('godd');
      await perf.load();
      await adv.load();
      const [k0] = hostKeys(device, 1);
      const origNp = perf.values[k0].normalPress;

      let start = mock.frameLog.length;
      expect(perf.apply([k0], () => ({ normalPress: 1.5 }), 'godd6')).toBe(1);
      await expect(sync.flush()).rejects.toThrow(tr('mkbw.feat.profiles', { n: 6 }));
      await flushPromises();
      expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
      expect(perf.values[k0].normalPress).toBe(origNp);
      expect(mkbw.boardStop).toBeNull();

      history.clear();
      start = mock.frameLog.length;
      await expect(adv.save(makeDks(k0))).rejects.toThrow(tr('mkbw.feat.profiles', { n: 6 }));
      await flushPromises();
      expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
      expect(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x06, 0x01)).toHaveLength(0);
      expect(adv.records[k0].type).toBe('NONE');
      expect(mkbw.boardStop).toBeNull();
      expect(history.canUndo).toBe(false);
    }
  }, 25_000);

  it('(f) sequential edits record verified board before (not optimistic values/records, not stale batch-0) (M3A-4, M3A-14)', async () => {
    const { device, sync, perf, adv } = await connectAndEnable('g60');
    await perf.load();
    await adv.load();
    const [k0] = hostKeys(device, 1);
    const origNp = perf.boardValueOf(k0)!.normalPress;

    const recorded: GenericJobTarget[][] = [];
    const origRun = sync.runGenericBatch;
    vi.spyOn(sync, 'runGenericBatch').mockImplementation((jobs: readonly SyncJob[], opts) => {
      for (const j of jobs) {
        const tg = typeof j.targets === 'function' ? j.targets() : (j.targets ?? []);
        recorded.push(structuredClone(tg as GenericJobTarget[]));
      }
      return origRun(jobs, opts);
    });

    // Travel batch 1 (origNp -> 1.5), batch 2 (1.5 -> 1.2)
    expect(perf.apply([k0], () => ({ normalPress: 1.5 }), 'b1')).toBe(1);
    await sync.flush();
    expect(perf.apply([k0], () => ({ normalPress: 1.2 }), 'b2')).toBe(1);
    await sync.flush();

    expect((recorded[0][0].before as Performance).normalPress).toBe(origNp); // kills M3A-4 (not optimistic 1.5)
    expect((recorded[1][0].before as Performance).normalPress).toBe(1.5); // verified batch-1 value (not 1.2, not origNp)

    // Advanced batch 1 (NONE -> dks1), batch 2 (dks1 -> dks2)
    await adv.save(makeDks(k0, { dbs: [1.5, 3.0] }));
    await adv.save(makeDks(k0, { dbs: [1.0, 2.5] }), adv.byKey.get(k0)!);

    const advB1 = recorded[2].find((t) => t.target.startsWith('adv:'))!.before as AdvancedRecord;
    const advB2 = recorded[3].find((t) => t.target.startsWith('adv:'))!.before as AdvancedRecord;
    expect(advB1.type).toBe('NONE'); // kills M3A-14 (not optimistic DKS)
    expect(advB2.type).toBe('DKS');
    if (advB2.type === 'DKS') expect(advB2.deadzones).toEqual([1.5, 3.0]); // verified batch-1 DKS (not [1.0, 2.5])
  }, 20_000);
});

// ------------------------------------------------------------------ T19: F15 — Undo & Redo

describe('T19: F15 — Undo & Redo for perf and advanced on generic (MW15-1)', () => {
  it.each([
    ['g60', {}],
    ['gmax', {}],
  ] as const)('%s: perf & advanced (DKS, SOCD, remove) undo/redo run through runGenericBatch and lock on board & session stops', async (name, opts) => {
    const { device, sync, mkbw, history, perf, adv, mock } = await connectAndEnable(name, opts);
    await perf.load();
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);
    const runSpy = vi.spyOn(sync, 'runGenericBatch');

    // Travel undo/redo
    const origNp = perf.boardValueOf(k0)!.normalPress;
    expect(perf.apply([k0], () => ({ normalPress: 1.4 }), 'u1')).toBe(1);
    await sync.flush();
    expect(perf.values[k0].normalPress).toBe(1.4);

    runSpy.mockClear();
    history.undo();
    await sync.flush();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(perf.values[k0].normalPress).toBe(origNp);
    expect((await mock.getPerformance(device.keys[k0])).normalPress).toBe(origNp);

    runSpy.mockClear();
    history.redo();
    await sync.flush();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(perf.values[k0].normalPress).toBe(1.4);
    expect((await mock.getPerformance(device.keys[k0])).normalPress).toBe(1.4);

    // DKS save -> undo -> redo
    await adv.save(makeDks(k0));
    runSpy.mockClear();
    history.undo();
    await sync.flush();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect((await mock.getAdvanced(device.keys[k0])).type).toBe('NONE');

    runSpy.mockClear();
    history.redo();
    await sync.flush();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect((await mock.getAdvanced(device.keys[k0])).type).toBe('DKS');

    // DKS remove -> undo -> redo
    await adv.remove(adv.byKey.get(k0)!);
    runSpy.mockClear();
    history.undo();
    await sync.flush();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect((await mock.getAdvanced(device.keys[k0])).type).toBe('DKS');

    runSpy.mockClear();
    history.redo();
    await sync.flush();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect((await mock.getAdvanced(device.keys[k0])).type).toBe('NONE');

    // SOCD save -> undo -> redo
    await adv.save(makeSocd(k0, k1));
    runSpy.mockClear();
    history.undo();
    await sync.flush();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect((await mock.getAdvanced(device.keys[k0])).type).toBe('NONE');
    expect((await mock.getAdvanced(device.keys[k1])).type).toBe('NONE');

    runSpy.mockClear();
    history.redo();
    await sync.flush();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect((await mock.getAdvanced(device.keys[k0])).type).toBe('SOCD');
    expect((await mock.getAdvanced(device.keys[k1])).type).toBe('SOCD');
    expect(mkbw.journal).toEqual([]);

    // Session stop (F4 at step 4) locks undo/redo
    let profReads = 0;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01) {
        profReads++;
        if (profReads === 2) mock.setHardwareProfile(1);
      }
      return undefined;
    });
    expect(perf.apply([k0], () => ({ normalPress: 1.6 }), 'f4')).toBe(1);
    await expect(sync.flush()).rejects.toThrow();
    mock.setReplyOverride(undefined);
    expect(mkbw.sessionStop).not.toBeNull();
    // Push an entry to verify locked() even with non-empty stack (F4 cleared history)
    history.push({ label: 'dummy', undo: vi.fn(), redo: vi.fn() });
    expect(history.canUndo).toBe(false);
    clearToasts();
    const sStart = mock.frameLog.length;
    history.undo();
    history.redo();
    await sync.flush().catch(() => undefined);
    await flushPromises();
    expect(mock.frameLog.length).toBe(sStart);
    expect(useToast().items.value.some((t) => t.text === tr('mkbw.history.locked'))).toBe(true);
  }, 20_000);

  it('board stop locks undo/redo with 0 frames and shows mkbw.history.locked toast', async () => {
    const { device, sync, mkbw, history, perf, mock } = await connectAndEnable('g60', {
      quirks: { mismatchOn: '04 02' },
    });
    await perf.load();
    const [k0] = hostKeys(device, 1);
    expect(perf.apply([k0], () => ({ normalPress: 1.5 }), 'stop')).toBe(1);
    await expect(sync.flush()).rejects.toThrow();
    expect(mkbw.boardStop).not.toBeNull();
    expect(history.canUndo).toBe(false);

    clearToasts();
    const start = mock.frameLog.length;
    history.undo();
    history.redo();
    await sync.flush().catch(() => undefined);
    await flushPromises();
    expect(mock.frameLog.length).toBe(start);
    expect(useToast().items.value.some((t) => t.text === tr('mkbw.history.locked'))).toBe(true);
  }, 20_000);
});

// ------------------------------------------------------------------ T20: DESIGN v6.47 — Advanced job before check

describe('T20: DESIGN v6.47 — advanced job before check (MW3A-17, MW3A-18)', () => {
  it('stale perf before (Travel loaded AND Travel unloaded): drops by rule (a) with mkbw.adv.boardChanged, 0 write frames, no stop, empty journal; retry succeeds with board before', async () => {
    for (const loadTravel of [true, false]) {
      setActivePinia(createPinia());
      clearToasts();
      const { device, sync, mkbw, history, perf, adv, mock } = await connectAndEnable('gmax');
      if (loadTravel) await perf.load();
      await adv.load();
      const k0 = keyIdAt(device, 3, 1);
      const pos0 = device.keys[k0];
      const basePerf = mkbw.profilePerfOf(0, pos0.row, pos0.col)!;
      const boardPerf: Performance = { ...basePerf, normalPress: 1.4, normalRelease: 1.4 };

      // Simulate board having newer travel (1.4 mm) than store (2.0 mm); clear override once 06 02 runs so tuningReset & 04 02 write-back flow through real mock RAM
      let useBoardPerf = true;
      mock.setReplyOverride((req) => {
        if (req[0] === 0x06 && req[1] === 0x02 && req[2] === pos0.row && req[3] === pos0.col) {
          useBoardPerf = false;
          return undefined;
        }
        if (useBoardPerf && req[0] === 0x04 && req[1] === 0x01 && req[2] === pos0.row && req[3] === pos0.col) {
          return perfReplyFor(pos0.row, pos0.col, boardPerf);
        }
        return undefined;
      });

      const expectedMsg = tr('mkbw.adv.boardChanged', { key: device.legend(pos0) });
      let start = mock.frameLog.length;
      await expect(adv.save(makeDks(k0))).rejects.toThrow(expectedMsg);

      // Rule (a) drop: 0 write frames (no 06 02, no 04 02, no 02 02), no stop, journal empty (MW3A-17)
      expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
      expect(commitsSince(mock, start)).toHaveLength(0);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.journal).toEqual([]);
      expect(history.canUndo).toBe(false);
      expect(mkbw.profilePerfOf(0, pos0.row, pos0.col)?.normalPress).toBe(1.4);
      if (loadTravel) expect(perf.boardValueOf(k0)?.normalPress).toBe(1.4);

      // Second adv.save succeeds and its journal/replug perf before equals the board (1.4 mm) (MW3A-18)
      const recordedTargets: GenericJobTarget[][] = [];
      const origRun = sync.runGenericBatch;
      vi.spyOn(sync, 'runGenericBatch').mockImplementation((jobs: readonly SyncJob[], opts) => {
        for (const j of jobs) {
          const tg = typeof j.targets === 'function' ? j.targets() : (j.targets ?? []);
          recordedTargets.push(structuredClone(tg as GenericJobTarget[]));
        }
        return origRun(jobs, opts);
      });

      start = mock.frameLog.length;
      await adv.save(makeDks(k0));
      const perfTarget = recordedTargets[0].find((t) => t.target === `perf:${pos0.row},${pos0.col}`)!;
      expect(perfRecordEqual(perfTarget.before as Performance, boardPerf)).toBe(true);
      expect(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x06, 0x02)).toHaveLength(1);
      expect(read16(framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02)[0], 5)).toBe(1400);
      expect(mkbw.journal).toEqual([]);
      expect(history.canUndo).toBe(true);

      await device.disconnect({ flush: false });
    }
  }, 25_000);

  it('stale 06 01 before & multi-key stale before: stores all step-1 reads, drops by rule (a), retry succeeds with board before (MW3A-17, MW3A-18)', async () => {
    const { device, sync, mkbw, history, perf, adv, mock } = await connectAndEnable('g60');
    await perf.load();
    await adv.load();
    const [k0, k1] = hostKeys(device, 2);
    const pos0 = device.keys[k0];
    const pos1 = device.keys[k1];

    // (a) Stale 06 01 on k0: store thinks NONE, board actually holds a DKS with dbs [1.0, 2.5]
    let useBoardAdv = true;
    const boardDksRec: AdvancedRecord = {
      mode: 1, row: pos0.row, col: pos0.col, type: 'DKS',
      keycodes: [0x04, 0, 0, 0], travels: [DKS_FULL_HOLD, 0, 0, 0], deadzones: [1.0, 2.5],
    };
    mock.setReplyOverride((req) => {
      if (req[0] === 0x06 && req[1] === 0x02 && req[2] === pos0.row && req[3] === pos0.col) {
        useBoardAdv = false;
        return undefined;
      }
      if (useBoardAdv && req[0] === 0x06 && req[1] === 0x01 && req[2] === pos0.row && req[3] === pos0.col) {
        return dksReplyFor(pos0.row, pos0.col, [0x04, 0, 0, 0], [DKS_FULL_HOLD, 0, 0, 0], [1.0, 2.5]);
      }
      return undefined;
    });

    const expectedMsg0 = tr('mkbw.adv.boardChanged', { key: device.legend(pos0) });
    let start = mock.frameLog.length;
    await expect(adv.save(makeDks(k0, { dbs: [1.5, 3.0] }))).rejects.toThrow(expectedMsg0);
    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
    expect(commitsSince(mock, start)).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(history.canUndo).toBe(false);
    // Store kept the board's DKS record (MW3A-18)
    expect(advancedRecordEqual(adv.records[k0], boardDksRec)).toBe(true);

    // Retry succeeds and its adv:r,c before equals the board's DKS record
    const recordedTargets: GenericJobTarget[][] = [];
    const origRun = sync.runGenericBatch;
    const runSpy = vi.spyOn(sync, 'runGenericBatch').mockImplementation((jobs: readonly SyncJob[], opts) => {
      for (const j of jobs) {
        const tg = typeof j.targets === 'function' ? j.targets() : (j.targets ?? []);
        recordedTargets.push(structuredClone(tg as GenericJobTarget[]));
      }
      return origRun(jobs, opts);
    });
    await adv.save(makeDks(k0, { dbs: [1.5, 3.0] }));
    const advTarget = recordedTargets[0].find((t) => t.target === `adv:${pos0.row},${pos0.col}`)!;
    expect(advancedRecordEqual(advTarget.before as AdvancedRecord, boardDksRec)).toBe(true);
    expect(mkbw.journal).toEqual([]);
    runSpy.mockRestore();

    // Clear k0 so k0 & k1 are both NONE, then test 2-key SOCD where BOTH keys have stale perf
    await adv.remove(adv.byKey.get(k0)!);
    const p0Stale: Performance = { ...perf.boardValueOf(k0)!, normalPress: 1.3, normalRelease: 1.3 };
    const p1Stale: Performance = { ...perf.boardValueOf(k1)!, normalPress: 1.4, normalRelease: 1.4 };
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x01 && req[2] === pos0.row && req[3] === pos0.col) return perfReplyFor(pos0.row, pos0.col, p0Stale);
      if (req[0] === 0x04 && req[1] === 0x01 && req[2] === pos1.row && req[3] === pos1.col) return perfReplyFor(pos1.row, pos1.col, p1Stale);
      return undefined;
    });

    start = mock.frameLog.length;
    await expect(adv.save(makeSocd(k0, k1))).rejects.toThrow(expectedMsg0);
    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
    // All step-1 reads ran before deciding, so BOTH keys' perf were stored!
    expect(perf.boardValueOf(k0)!.normalPress).toBe(1.3);
    expect(perf.boardValueOf(k1)!.normalPress).toBe(1.4);

    // Retry succeeds on the very first attempt (does NOT drop a second time on k1!)
    await adv.save(makeSocd(k0, k1));
    expect(adv.records[k0].type).toBe('SOCD');
    expect(adv.records[k1].type).toBe('SOCD');

    // Blocked-code check takes priority over boardChanged when board's 06 01 differs AND holds a blocked code
    await adv.remove(adv.byKey.get(k0)!);
    mock.setReplyOverride((req) => {
      if (req[0] === 0x06 && req[1] === 0x01 && req[2] === pos0.row && req[3] === pos0.col) {
        return dksReplyFor(pos0.row, pos0.col, [0xf200, 0, 0, 0], [DKS_FULL_HOLD, 0, 0, 0], [1.5, 3.0]);
      }
      return undefined;
    });
    start = mock.frameLog.length;
    await expect(adv.save(makeDks(k0))).rejects.toThrow(
      tr('mkbw.w3.blockedCell', { code: keycodeLabel(0xf200).long! }),
    );
    expect(nonCommitWritesSince(mock, start)).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 20_000);
});

// ------------------------------------------------------------------ T21: DESIGN v6.47b — Perf ledger, restoreEpoch, and post-restore read

describe('T21: DESIGN v6.47b — perf ledger, restoreEpoch, and post-restore read (MW3A-19..MW3A-22, MW3A-24)', () => {
  it('4a: Travel edit on k then advanced edit on k succeeds with no boardChanged drop; fresher Travel/perfCache wins over stale profilePerfOf (MW3A-19)', async () => {
    const { device, sync, mkbw, perf, adv } = await connectAndEnable('g60', {
      quirks: { axisOnAssign: true },
    });
    await perf.load();
    await adv.load();
    const [k] = hostKeys(device, 1);
    const pos = device.keys[k];
    const origPerf = perf.boardValueOf(k)!;

    // Travel edit on k updates both perf store and mkbw perfLedger
    expect(perf.apply([k], () => ({ normalPress: 1.5 }), 't4a')).toBe(1);
    await sync.flush();
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)?.normalPress).toBe(1.5);

    // Advanced edit on k immediately after Travel edit -> written with no boardChanged drop
    await adv.save(makeDks(k, { dbs: [1.5, 3.0] }));
    expect(adv.records[k].type).toBe('DKS');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);

    // MW3A-19 (part 1): stale ledger entry behind fresher perf.boardValueOf -> perf.boardValueOf wins, no drop
    mkbw.notePerfRead(mkbw.readMark(), 0, pos.row, pos.col, origPerf);
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)?.normalPress).toBe(origPerf.normalPress);
    await adv.save(makeDks(k, { dbs: [1.2, 2.8] }), adv.byKey.get(k)!);
    expect(mkbw.journal).toEqual([]);

    // MW3A-19 (part 2): Travel unloaded, stale ledger entry behind fresher perfCache -> perfCache wins, no drop
    perf.loadedProfile = null;
    mkbw.notePerfRead(mkbw.readMark(), 0, pos.row, pos.col, origPerf);
    await adv.save(makeDks(k, { dbs: [1.0, 2.5] }), adv.byKey.get(k)!);
    expect(mkbw.journal).toEqual([]);
  }, 20_000);

  it('4b: advanced assignment changing axis on k then Travel edit on k writes with new axis and no lock-2 drop (MW3A-20)', async () => {
    const { device, sync, mkbw, perf, adv, mock } = await connectAndEnable('g60', {
      quirks: { axisOnAssign: true },
    });
    await perf.load();
    await adv.load();
    const [k] = hostKeys(device, 1);
    const pos = device.keys[k];
    const axis0 = perf.boardValueOf(k)!.axis;

    await adv.save(makeDks(k));
    const axis1 = perf.boardValueOf(k)!.axis;
    expect(axis1).not.toBe(axis0);
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)?.axis).toBe(axis1);

    const start = mock.frameLog.length;
    expect(perf.apply([k], () => ({ normalPress: 1.4 }), 't4b')).toBe(1);
    await sync.flush();
    const writes = framesByOp(mock.frameLog.slice(start).map((e) => e.req), 0x04, 0x02);
    expect(writes).toHaveLength(1);
    expect(writes[0][19]).toBe(axis1);
    expect(commitsSince(mock, start).map(trimFrame)).toEqual([[0x02, 0x02, 0x02, 0x00]]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  }, 20_000);

  it('4c: two advanced edits in a row on k where the first changed axis (and after adv.load clearing perfCache) succeed with no drop (MW3A-20)', async () => {
    const { device, mkbw, perf, adv } = await connectAndEnable('g60', {
      quirks: { axisOnAssign: true },
    });
    expect(perf.loadedProfile).toBeNull();
    await adv.load();
    const [k] = hostKeys(device, 1);
    const pos = device.keys[k];
    const axis0 = mkbw.profilePerfOf(0, pos.row, pos.col)!.axis;

    await adv.save(makeDks(k, { dbs: [1.5, 3.0] }));
    const axis1 = mkbw.profilePerfOf(0, pos.row, pos.col)!.axis;
    expect(axis1).not.toBe(axis0);

    // Second edit immediately in a row -> written, no drop
    await adv.save(makeDks(k, { dbs: [1.2, 2.8] }), adv.byKey.get(k)!);
    const axis2 = mkbw.profilePerfOf(0, pos.row, pos.col)!.axis;
    expect(axis2).not.toBe(axis1);

    // Force-reload Advanced (clears perfCache; Travel still unloaded so lookupBoardPerf uses ledger) -> third edit succeeds (MW3A-20 ledger note)
    await adv.load(true);
    await adv.save(makeDks(k, { dbs: [1.0, 2.5] }), adv.byKey.get(k)!);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 20_000);

  it('4d: two advanced edits in a row with axisOnAssign + tuningReset keep P2 (not P1) as latest read (MW3A-21)', async () => {
    const { device, mkbw, perf, adv } = await connectAndEnable('g60', {
      quirks: { axisOnAssign: true, tuningReset: true },
    });
    await perf.load();
    await adv.load();
    const [k] = hostKeys(device, 1);
    const pos = device.keys[k];
    // Initial key has mode=1; tuningReset resets P1 to mode=0, then F5 write-back restores mode=1 in P2
    expect(perf.boardValueOf(k)!.mode).toBe(1);
    const axis0 = perf.boardValueOf(k)!.axis;

    await adv.save(makeDks(k, { dbs: [1.5, 3.0] }));
    expect(perf.boardValueOf(k)!.mode).toBe(1);
    expect(perf.boardValueOf(k)!.axis).not.toBe(axis0);
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)!.mode).toBe(1);
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)!.axis).toBe(perf.boardValueOf(k)!.axis);

    // Second edit in a row succeeds with no boardChanged drop (kills MW3A-21 in perfStore)
    await adv.save(makeDks(k, { dbs: [1.2, 2.8] }), adv.byKey.get(k)!);
    expect(perf.boardValueOf(k)!.mode).toBe(1);

    // Unload Travel so lookupBoardPerf uses perfCache -> third edit succeeds (kills MW3A-21 in perfCache)
    perf.loadedProfile = null;
    await adv.save(makeDks(k, { dbs: [1.1, 2.6] }), adv.byKey.get(k)!);

    // Clear perfCache via adv.load(true) so lookupBoardPerf uses mkbw ledger -> fourth edit succeeds (kills MW3A-21 in ledger)
    await adv.load(true);
    await adv.save(makeDks(k, { dbs: [1.0, 2.5] }), adv.byKey.get(k)!);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 20_000);

  it('4e (save): after restoreFromBaseline ("Đã khôi phục"), stores are stale (MW3A-22), and post-restore adv.save reads 1 extra 04 01 per key with board before (MW3A-24)', async () => {
    const { device, sync, mkbw, perf, adv, mock } = await connectAndEnable('g60', {
      quirks: { axisOnAssign: true, tuningReset: true },
    });
    await perf.load();
    await adv.load();
    const [k0, k1, k2] = hostKeys(device, 3);
    const pos0 = device.keys[k0];
    const pos1 = device.keys[k1];
    const pos2 = device.keys[k2];

    // Mutate k0 & k1 travel and k0 advanced record away from baseline
    expect(perf.apply([k0, k1], () => ({ normalPress: 1.5 }), 'pre-restore')).toBe(2);
    await sync.flush();
    await adv.save(makeDks(k0, { dbs: [1.5, 3.0] }));

    // Restore from baseline -> "Đã khôi phục"
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('Đã khôi phục');

    // MW3A-22: both stores watched restoreEpoch (flush sync) and marked themselves stale + cleared board records
    expect(perf.loadedProfile).toBeNull();
    expect(perf.boardValueOf(k0)).toBeUndefined();
    expect(perf.apply([k0], () => ({ normalPress: 1.3 }), 'stale')).toBe(0);
    expect(adv.loadedProfile).toBeNull();
    expect(mkbw.profilePerfOf(0, pos0.row, pos0.col)).toBeUndefined();
    expect(mkbw.profilePerfOf(0, pos1.row, pos1.col)).toBeUndefined();
    await expect(adv.save(makeSocd(k0, k1))).rejects.toThrow(tr('advanced.notLoaded'));

    // Travel stays NOT loaded; reload only Advanced, then save SOCD pair on restored keys [k0, k1]
    // (SOCD does not read 04 01 for DKS/MPT limits, so rule 3 ensureBoardPerf is the sole source — kills MW3A-24)
    await adv.load();
    expect(perf.loadedProfile).toBeNull();
    expect(adv.records[k0].type).toBe('NONE');
    expect(adv.records[k1].type).toBe('NONE');
    const boardPerf0 = await mock.getPerformance(pos0);
    const boardPerf1 = await mock.getPerformance(pos1);
    expect(boardPerf0.normalPress).toBe(2.0);
    expect(boardPerf1.normalPress).toBe(2.0);

    const recordedTargets: GenericJobTarget[][] = [];
    const origRun = sync.runGenericBatch;
    const runSpy = vi.spyOn(sync, 'runGenericBatch').mockImplementation((jobs: readonly SyncJob[], opts) => {
      for (const j of jobs) {
        const tg = typeof j.targets === 'function' ? j.targets() : (j.targets ?? []);
        recordedTargets.push(structuredClone(tg as GenericJobTarget[]));
      }
      return origRun(jobs, opts);
    });

    const start = mock.frameLog.length;
    await adv.save(makeSocd(k0, k1));
    runSpy.mockRestore();

    // Written cleanly with no drop; journal perf before equals the post-restore board record for both keys (MW3A-24)
    expect(adv.records[k0].type).toBe('SOCD');
    expect(adv.records[k1].type).toBe('SOCD');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    const perfTarget0 = recordedTargets[0].find((t) => t.target === `perf:${pos0.row},${pos0.col}`)!;
    const perfTarget1 = recordedTargets[0].find((t) => t.target === `perf:${pos1.row},${pos1.col}`)!;
    expect(perfRecordEqual(perfTarget0.before as Performance, boardPerf0)).toBe(true);
    expect(perfRecordEqual(perfTarget1.before as Performance, boardPerf1)).toBe(true);

    // Exactly ONE extra 04 01 read per involved key before the batch's step-1 02 03 01 (from rule 3)
    const frames = mock.frameLog.slice(start).map((e) => e.req);
    const step1Idx = frames.findIndex((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x01);
    expect(step1Idx).toBe(2);
    expect(frames[0].slice(0, 4)).toEqual([0x04, 0x01, pos0.row, pos0.col]);
    expect(frames[1].slice(0, 4)).toEqual([0x04, 0x01, pos1.row, pos1.col]);

    // Loading Travel afterwards refills the ledger for untouched keys (performance.ts load() notePerfRead)
    expect(mkbw.profilePerfOf(0, pos2.row, pos2.col)).toBeUndefined();
    await perf.load();
    expect(mkbw.profilePerfOf(0, pos2.row, pos2.col)).toBeDefined();
  }, 30_000);

  it('4e (remove & failed rule-3 read): post-restore adv.remove fails cleanly with 0 writes on read error and succeeds with 1 extra 04 01 per key (MW3A-24)', async () => {
    const { device, mkbw, perf, adv, mock } = await connectAndEnable('g60', {
      quirks: { axisOnAssign: true },
    });
    await adv.load();
    const [k] = hostKeys(device, 1);
    const pos = device.keys[k];

    // Put a DKS in the baseline, clear it, then restore so the restore writes DKS back onto k
    await adv.save(makeDks(k, { dbs: [1.5, 3.0] }));
    await mkbw.rebackupProfile();
    await adv.remove(adv.byKey.get(k)!);
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('Đã khôi phục');
    expect(perf.loadedProfile).toBeNull();
    expect(adv.loadedProfile).toBeNull();
    await adv.load();
    expect(adv.records[k].type).toBe('DKS');

    // Failed rule-3 04 01 read throws its error with 0 write frames
    const failStart = mock.frameLog.length;
    const failSpy = vi.spyOn(mock, 'getPerformance').mockRejectedValueOnce(new Error('perf-read-failed'));
    await expect(adv.remove(adv.byKey.get(k)!)).rejects.toThrow('perf-read-failed');
    failSpy.mockRestore();
    expect(nonCommitWritesSince(mock, failStart)).toHaveLength(0);
    expect(adv.records[k].type).toBe('DKS');

    // Succeeding post-restore remove reads exactly 1 extra 04 01 before step-1 02 03 01
    const rmStart = mock.frameLog.length;
    await adv.remove(adv.byKey.get(k)!);
    const rmFrames = mock.frameLog.slice(rmStart).map((e) => e.req);
    const rmStep1 = rmFrames.findIndex((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x01);
    expect(rmStep1).toBe(1);
    expect(rmFrames[0].slice(0, 4)).toEqual([0x04, 0x01, pos.row, pos.col]);
    expect(adv.records[k].type).toBe('NONE');
    expect(mkbw.journal).toEqual([]);
  }, 30_000);
});

// ------------------------------------------------------------------ T22: DESIGN v6.47c–d — P3A-4 epochGen/readMark, P3A-5 ledgerSeq, v6.47d restore reload

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('T22: DESIGN v6.47c–d — in-flight load across restore, readMark, facts-read race, and v6.47d final reload (MW3A-25..MW3A-27, MW3A-29)', () => {
  it('2a+2b (Travel): held perf.load() across restoreFromBaseline stays stale, ignores old readMark, and next load writes post-restore before (MW3A-25, MW3A-26)', async () => {
    const { device, sync, mkbw, perf, mock } = await connectAndEnable('g60');
    await perf.load();
    const [k] = hostKeys(device, 1);
    const pos = device.keys[k];
    const origNp = perf.boardValueOf(k)!.normalPress;
    expect(origNp).toBe(2.0);

    // Edit k away from baseline so restoreFromBaseline restores 1.4 -> 2.0
    expect(perf.apply([k], () => ({ normalPress: 1.4 }), 'pre-restore')).toBe(1);
    await sync.flush();
    const preRestorePerf = { ...(await mock.getPerformance(pos)) };
    expect(preRestorePerf.normalPress).toBe(1.4);
    const oldMark = mkbw.readMark();

    // Hold perf.load(true) inside getPerformance(pos) via a deferred spy (no frame sent; transport stays free)
    const readEntered = deferred<void>();
    const releaseRead = deferred<void>();
    const origGetPerf = mock.getPerformance.bind(mock);
    let heldOnce = false;
    const perfSpy = vi.spyOn(mock, 'getPerformance').mockImplementation(async (p) => {
      if (!heldOnce && p.row === pos.row && p.col === pos.col) {
        heldOnce = true;
        readEntered.resolve();
        await releaseRead.promise;
        return preRestorePerf;
      }
      return origGetPerf(p);
    });

    const loadP = perf.load(true);
    try {
      await readEntered.promise;
      perfSpy.mockRestore();

      const epochBefore = mkbw.restoreEpoch;
      const res = await mkbw.restoreFromBaseline(0);
      expect(res.ok, res.message).toBe(true);
      expect(res.message).toContain('Đã khôi phục');
      expect(mkbw.restoreEpoch).toBe(epochBefore + 1);
      expect(perf.loadedProfile).toBeNull();
      expect(perf.loading).toBe(false);
      expect(mkbw.profilePerfOf(0, pos.row, pos.col)).toBeUndefined();

      // Release held pre-restore read and let its continuation settle
      releaseRead.resolve();
      await loadP;
      await flushPromises();
    } finally {
      perfSpy.mockRestore();
      releaseRead.resolve();
      await loadP;
    }

    // MW3A-25: store stayed stale with no records from the held load
    expect(perf.loadedProfile).toBeNull();
    expect(perf.loading).toBe(false);
    expect(perf.boardValueOf(k)).toBeUndefined();
    expect(perf.values[k]).toBeUndefined();
    expect(perf.apply([k], () => ({ normalPress: 1.3 }), 'stale')).toBe(0);

    // MW3A-26: held read carried old mark -> ledger does NOT hold pre-restore 1.4; explicit note with oldMark is ignored
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)).toBeUndefined();
    mkbw.notePerfRead(oldMark, 0, pos.row, pos.col, preRestorePerf);
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)).toBeUndefined();

    // Next load() sends fresh 04 01 reads and populates the post-restore board record (2.0)
    const reloadStart = mock.frameLog.length;
    await perf.load();
    expect(framesByOp(mock.frameLog.slice(reloadStart).map((e) => e.req), 0x04, 0x01).length).toBeGreaterThanOrEqual(device.keys.length);
    expect(perf.loadedProfile).toBe(0);
    expect(perf.boardValueOf(k)?.normalPress).toBe(origNp);
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)?.normalPress).toBe(origNp);

    // MW3A-26 (non-empty ledger): an old mark still cannot overwrite the post-restore ledger entry
    mkbw.notePerfRead(oldMark, 0, pos.row, pos.col, preRestorePerf);
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)?.normalPress).toBe(origNp);

    // Edit after fresh load writes cleanly with journal before = post-restore board (2.0)
    const recordedTargets: GenericJobTarget[][] = [];
    const origRun = sync.runGenericBatch;
    const runSpy = vi.spyOn(sync, 'runGenericBatch').mockImplementation((jobs: readonly SyncJob[], opts) => {
      for (const j of jobs) {
        const tg = typeof j.targets === 'function' ? j.targets() : (j.targets ?? []);
        recordedTargets.push(structuredClone(tg as GenericJobTarget[]));
      }
      return origRun(jobs, opts);
    });
    expect(perf.apply([k], () => ({ normalPress: 1.6 }), 'post-restore')).toBe(1);
    await sync.flush();
    runSpy.mockRestore();

    const perfTarget = recordedTargets[0].find((t) => t.target === `perf:${pos.row},${pos.col}`)!;
    expect((perfTarget.before as Performance).normalPress).toBe(origNp);
    expect((await mock.getPerformance(pos)).normalPress).toBe(1.6);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 20_000);

  it('2a (Advanced): held adv.load() across restoreFromBaseline stays stale, and next load writes post-restore before (MW3A-25)', async () => {
    const { device, sync, mkbw, adv, mock } = await connectAndEnable('g60');
    await adv.load();
    const [k] = hostKeys(device, 1);
    const pos = device.keys[k];

    // Save a DKS on k so restoreFromBaseline restores DKS -> NONE
    await adv.save(makeDks(k, { dbs: [1.5, 3.0] }));
    const preRestoreAdv = structuredClone(await mock.getAdvanced(pos));
    expect(preRestoreAdv.type).toBe('DKS');

    // Hold adv.load(true) inside getAdvanced(pos) via a deferred spy (no frame sent; transport stays free)
    const readEntered = deferred<void>();
    const releaseRead = deferred<void>();
    const origGetAdv = mock.getAdvanced.bind(mock);
    let heldOnce = false;
    const advSpy = vi.spyOn(mock, 'getAdvanced').mockImplementation(async (p) => {
      if (!heldOnce && p.row === pos.row && p.col === pos.col) {
        heldOnce = true;
        readEntered.resolve();
        await releaseRead.promise;
        return preRestoreAdv;
      }
      return origGetAdv(p);
    });

    const loadP = adv.load(true);
    try {
      await readEntered.promise;
      advSpy.mockRestore();

      const epochBefore = mkbw.restoreEpoch;
      const res = await mkbw.restoreFromBaseline(0);
      expect(res.ok, res.message).toBe(true);
      expect(res.message).toContain('Đã khôi phục');
      expect(mkbw.restoreEpoch).toBe(epochBefore + 1);
      expect(adv.loadedProfile).toBeNull();
      expect(adv.loading).toBe(false);

      releaseRead.resolve();
      await loadP;
      await flushPromises();
    } finally {
      advSpy.mockRestore();
      releaseRead.resolve();
      await loadP;
    }

    // MW3A-25: store stayed stale with no records from the held load
    expect(adv.loadedProfile).toBeNull();
    expect(adv.loading).toBe(false);
    expect(adv.records[k]).toBeUndefined();
    await expect(adv.save(makeDks(k))).rejects.toThrow(tr('advanced.notLoaded'));

    // Next load() sends fresh 06 01 reads and sees the post-restore NONE record
    const reloadStart = mock.frameLog.length;
    await adv.load();
    expect(framesByOp(mock.frameLog.slice(reloadStart).map((e) => e.req), 0x06, 0x01).length).toBeGreaterThanOrEqual(device.keys.length);
    expect(adv.loadedProfile).toBe(0);
    expect(adv.records[k].type).toBe('NONE');

    // Edit after fresh load writes cleanly with journal before = post-restore board (NONE & 2.0)
    const boardPerfAfterRestore = await mock.getPerformance(pos);
    const recordedTargets: GenericJobTarget[][] = [];
    const origRun = sync.runGenericBatch;
    const runSpy = vi.spyOn(sync, 'runGenericBatch').mockImplementation((jobs: readonly SyncJob[], opts) => {
      for (const j of jobs) {
        const tg = typeof j.targets === 'function' ? j.targets() : (j.targets ?? []);
        recordedTargets.push(structuredClone(tg as GenericJobTarget[]));
      }
      return origRun(jobs, opts);
    });
    await adv.save(makeDks(k, { dbs: [1.2, 2.8] }));
    runSpy.mockRestore();

    const advTarget = recordedTargets[0].find((t) => t.target === `adv:${pos.row},${pos.col}`)!;
    const perfTarget = recordedTargets[0].find((t) => t.target === `perf:${pos.row},${pos.col}`)!;
    expect((advTarget.before as AdvancedRecord).type).toBe('NONE');
    expect(perfRecordEqual(perfTarget.before as Performance, boardPerfAfterRestore)).toBe(true);
    expect(adv.records[k].type).toBe('DKS');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 20_000);

  it('2c (P3A-5): Travel batch that writes & verifies k while retryFactsRead is held after k 04 01 wins over applyFacts (MW3A-27)', async () => {
    const { device, sync, mkbw, perf, adv, mock } = await connectAndEnable('g60');
    await perf.load();
    const [k] = hostKeys(device, 1);
    const pos = device.keys[k];
    expect(perf.boardValueOf(k)!.normalPress).toBe(2.0);

    // Pause retryFactsRead right after its 04 01 of key k (at the immediately following getAdvanced(pos), before sending)
    const afterKPerf = deferred<void>();
    const releaseFacts = deferred<void>();
    const origGetAdv = mock.getAdvanced.bind(mock);
    let heldOnce = false;
    const advSpy = vi.spyOn(mock, 'getAdvanced').mockImplementation(async (p) => {
      if (!heldOnce && p.row === pos.row && p.col === pos.col) {
        heldOnce = true;
        afterKPerf.resolve();
        await releaseFacts.promise;
      }
      return origGetAdv(p);
    });

    const factsP = mkbw.retryFactsRead();
    try {
      await afterKPerf.promise;
      advSpy.mockRestore();

      // While facts read is held (having already read 2.0 for k), run a Travel batch writing 1.5 and verifying
      expect(perf.apply([k], () => ({ normalPress: 1.5 }), 'during-facts')).toBe(1);
      await sync.flush();
      expect((await mock.getPerformance(pos)).normalPress).toBe(1.5);
      expect(mkbw.profilePerfOf(0, pos.row, pos.col)?.normalPress).toBe(1.5);

      // Release facts read -> applyFacts must NOT overwrite k's newer 1.5 ledger entry with its older 2.0 read
      releaseFacts.resolve();
      expect(await factsP).toBe(true);
    } finally {
      advSpy.mockRestore();
      releaseFacts.resolve();
      await factsP;
    }

    expect(mkbw.profilePerfOf(0, pos.row, pos.col)?.normalPress).toBe(1.5);

    // Unload Travel so adv.save reads k's perf before from the ledger -> succeeds with no boardChanged drop
    perf.loadedProfile = null;
    await adv.load();
    await adv.save(makeDks(k, { dbs: [1.5, 3.0] }));
    expect(adv.records[k].type).toBe('DKS');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 20_000);

  it('2d (v6.47d): restoreFromBaseline with open Travel listener leaves Travel LOADED with restored values and fills ledger so next adv edit needs 0 extra 04 01 frames (MW3A-29)', async () => {
    const { device, sync, mkbw, perf, adv, mock } = await connectAndEnable('g60', {
      quirks: { axisOnAssign: true },
    });
    await perf.load();
    await adv.load();
    const [k0, k1, k2] = hostKeys(device, 3);
    const pos0 = device.keys[k0];
    const pos1 = device.keys[k1];
    const pos2 = device.keys[k2];

    // Mutate k0 & k1 travel (2.0 -> 1.5) and k0 advanced (NONE -> DKS) away from baseline
    expect(perf.apply([k0, k1], () => ({ normalPress: 1.5 }), 'pre-restore-d')).toBe(2);
    await sync.flush();
    await adv.save(makeDks(k0, { dbs: [1.5, 3.0] }));

    // Register the same device.onProfileChanged listener that TravelTab registers
    let reloadP: Promise<void> | null = null;
    const offProfile = device.onProfileChanged(() => {
      reloadP = perf.load(true);
    });
    try {
      const res = await mkbw.restoreFromBaseline(0);
      expect(res.ok, res.message).toBe(true);
      expect(res.message).toContain('Đã khôi phục');
      expect(reloadP).not.toBeNull();
      await reloadP;
    } finally {
      offProfile();
    }

    // Travel ends LOADED with the restored board values (NOT stale), and the ledger is filled from the final reload
    expect(perf.loadedProfile).toBe(0);
    expect(perf.loading).toBe(false);
    expect(perf.values[k0].normalPress).toBe(2.0);
    expect(perf.values[k1].normalPress).toBe(2.0);
    expect(perf.boardValueOf(k0)?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, pos0.row, pos0.col)?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, pos1.row, pos1.col)?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, pos2.row, pos2.col)?.normalPress).toBe(2.0);

    // Advanced edit right after restore needs 0 extra 04 01 frames before step-1 02 03 01
    await adv.load();
    let start = mock.frameLog.length;
    await adv.save(makeSocd(k0, k1));
    let frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(frames[0].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
    expect(adv.records[k0].type).toBe('SOCD');
    expect(adv.records[k1].type).toBe('SOCD');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);

    // Even with Travel unloaded & perfCache cleared, untouched key k2 STILL needs 0 extra 04 01 frames (ledger filled by final reload)
    perf.loadedProfile = null;
    await adv.load(true);
    start = mock.frameLog.length;
    await adv.save(makeDks(k2, { dbs: [1.5, 3.0] }));
    frames = mock.frameLog.slice(start).map((e) => e.req);
    expect(frames[0].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
    expect(adv.records[k2].type).toBe('DKS');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 20_000);
});
