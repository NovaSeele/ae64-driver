// SWL-2e: assumption audit tests (A1–A14) against generic mock quirks through the Pinia stores.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { setLocale } from '../src/i18n/locale';
import { SHARED_SWITCHES } from '../src/data/sharedSwitches';
import { SWL_BOUNDS } from '../src/swl/rows';
import { GenericMockTransport } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { encodePerformance, read16 } from '../src/protocol/codec';
import { SWITCH_BOUNDS } from '../src/protocol/genericWrite';
import { devQuirksFromSearch } from '../src/protocol/mockGeneric';
import { isWriteCommand } from '../src/protocol/safety';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_SWITCH_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import type { GenericSwitchGoal } from '../src/stores/performance';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

const ALLOWED_OP_CMDS = new Set(['04 01', '04 02', '02 03 01', '02 02 02']);

const SHARED_0 = SHARED_SWITCHES[0];
const SHARED_1 = SHARED_SWITCHES.find(
  (s) => s.rangeMax !== SHARED_0.rangeMax && s.coefficient !== SHARED_0.coefficient,
)!;
const SHARED_2 = SHARED_SWITCHES.find(
  (s) =>
    s.rangeMax !== SHARED_0.rangeMax
    && s.coefficient !== SHARED_0.coefficient
    && s.rangeMax !== SHARED_1.rangeMax
    && s.coefficient !== SHARED_1.coefficient,
)!;
const SHARED_SHORT = SHARED_SWITCHES.reduce(
  (min, r) => (r.rangeMax < min.rangeMax ? r : min),
  SHARED_SWITCHES[0],
);
const SHARED_TALL = SHARED_SWITCHES.reduce(
  (max, r) => (r.rangeMax > max.rangeMax ? r : max),
  SHARED_SWITCHES[0],
);
const SHARED_GRID = SHARED_SWITCHES.find(
  (s) => s.rangeMax % 10 === 0 && s.coefficient % 10 === 0,
) ?? SHARED_0;
const SHARED_INTERIOR = SHARED_SWITCHES.find(
  (s) =>
    s.rangeMax > SWITCH_BOUNDS.rangeMin
    && s.rangeMax < SWITCH_BOUNDS.rangeMax
    && s.coefficient > SWITCH_BOUNDS.coefMin
    && s.coefficient < SWITCH_BOUNDS.coefMax,
)!;

interface MockAxisView {
  calibrate: number;
  axisV2Id: number;
  axisRangeMax: number;
  axisCoefficient: number;
}

interface MockStorageView {
  ram: {
    axis: Map<string, MockAxisView>;
    profiles: { perf: Map<string, number[]>; axis: Map<string, MockAxisView> }[];
  };
  flash: {
    axis: Map<string, MockAxisView>;
    profiles: { perf: Map<string, number[]>; axis: Map<string, MockAxisView> }[];
  };
}

function mockStorage(mock: GenericMockTransport): MockStorageView {
  return (mock as unknown as { storage: MockStorageView }).storage;
}

function setPerfInMock(mock: GenericMockTransport, pos: KeyPos, perf: Performance, profile = 0): void {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  const bytes = encodePerformance(pos, perf).slice(4, 20);
  const ax: MockAxisView = {
    calibrate: perf.calibrate,
    axisV2Id: perf.axisV2Id,
    axisRangeMax: perf.axisRangeMax,
    axisCoefficient: perf.axisCoefficient,
  };
  for (const bank of [st.ram, st.flash]) {
    bank.profiles[profile].perf.set(pk, bytes.slice());
    bank.axis.set(pk, { ...ax });
    bank.profiles[profile].axis.set(pk, { ...ax });
  }
}

function setAllKeysTripleInMock(
  mock: GenericMockTransport,
  keys: readonly KeyPos[],
  triple: { id: number; r: number; c: number },
): void {
  const st = mockStorage(mock);
  for (const k of keys) {
    const pk = `${k.row}:${k.col}`;
    for (const bank of [st.ram, st.flash]) {
      const sharedAx = bank.axis.get(pk);
      if (sharedAx) {
        sharedAx.axisV2Id = triple.id;
        sharedAx.axisRangeMax = triple.r;
        sharedAx.axisCoefficient = triple.c;
      }
      for (const prof of bank.profiles) {
        const pax = prof.axis.get(pk);
        if (pax) {
          pax.axisV2Id = triple.id;
          pax.axisRangeMax = triple.r;
          pax.axisCoefficient = triple.c;
        }
      }
    }
  }
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function framesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => [...e.req]);
}

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return framesSince(mock, startIdx).filter((f) => isWriteCommand(f));
}

function cmdOf(f: readonly number[]): string {
  const hex = (b: number) => b.toString(16).padStart(2, '0');
  if (f[0] === 0x02) return `${hex(f[0])} ${hex(f[1])} ${hex(f[2] ?? 0)}`;
  return `${hex(f[0])} ${hex(f[1])}`;
}

function assertOnlyAllowedOpCommands(frames: readonly (readonly number[])[]): void {
  for (const f of frames) {
    expect(ALLOWED_OP_CMDS.has(cmdOf(f)), `unexpected command ${cmdOf(f)}`).toBe(true);
  }
}

function perfWritesOf(frames: readonly (readonly number[])[]): (readonly number[])[] {
  return frames.filter((f) => f[0] === 0x04 && f[1] === 0x02);
}

function perfCommitsOf(frames: readonly (readonly number[])[]): (readonly number[])[] {
  return frames.filter((f) => f[0] === 0x02 && f[1] === 0x02 && f[2] === 0x02);
}

async function snapshotAllPerf(
  mock: GenericMockTransport,
  keys: readonly KeyPos[],
): Promise<Map<string, Performance>> {
  const map = new Map<string, Performance>();
  for (const k of keys) {
    map.set(`${k.row},${k.col}`, await mock.getPerformance(k));
  }
  return map;
}

async function expectAllKeysOriginalRC(
  mock: GenericMockTransport,
  keys: readonly KeyPos[],
  orig: ReadonlyMap<string, Performance>,
  excludeCells: ReadonlySet<string> = new Set(),
): Promise<void> {
  for (const k of keys) {
    const cell = `${k.row},${k.col}`;
    if (excludeCells.has(cell)) continue;
    const before = orig.get(cell)!;
    const now = await mock.getPerformance(k);
    expect(now.axisRangeMax, `cell ${cell} rangeMax`).toBe(before.axisRangeMax);
    expect(now.axisCoefficient, `cell ${cell} coefficient`).toBe(before.axisCoefficient);
  }
}

async function connectGenericReady(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions & {
    seedTriple?: { id: number; r: number; c: number } | null;
    loadPerf?: boolean;
  } = {},
) {
  const {
    seedTriple = { id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient },
    loadPerf = true,
    ...mockOpts
  } = opts;
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  const perf = usePerformanceStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...mockOpts });
  const mock = device.transport as GenericMockTransport;
  if (seedTriple !== null) {
    setAllKeysTripleInMock(mock, device.keys, seedTriple);
  }
  await waitForAutoWrites(mkbw);
  if (seedTriple !== null) {
    await mkbw.rebackupProfile();
  }
  if (loadPerf) await perf.load(true);
  clearToasts();
  return { device, mkbw, perf, mock };
}

let restorePoll: (() => void) | null = null;

beforeEach(() => {
  fastShortTimers();
  installLocks();
  localStorage.clear();
  setLocale('vi');
  setActivePinia(createPinia());
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  const device = useDeviceStore();
  if (device.connected) await device.disconnect({ flush: false });
  restorePoll?.();
  restorePoll = null;
  setLocale('vi');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  removeLocks();
  localStorage.clear();
});

// ================================================================== A1

describe('A1: refuseTriple and normaliseTriple', () => {
  it('refuseTriple: 1 armed 04 02, 0 commits, stop, restoreJournal restores every key including lowered distances', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { refuseTriple: true },
      seedTriple: { id: SHARED_TALL.id, r: SHARED_TALL.rangeMax, c: SHARED_TALL.coefficient },
    });
    const k0 = device.keys[0];
    const base0 = await mock.getPerformance(k0);
    setPerfInMock(mock, k0, { ...base0, normalPress: 3.6, normalRelease: 3.6 });
    await mkbw.rebackupProfile();
    await perf.load(true);

    const orig = await snapshotAllPerf(mock, device.keys);
    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: SHARED_SHORT.rangeMax,
      coefficient: SHARED_SHORT.coefficient,
      assign: SHARED_SHORT.uid,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: true });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(res.notSaved).toEqual([0, 1, 2]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(1);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();

    // refuseTriple stored the lowered distance while keeping the old R/c
    const mid0 = await mock.getPerformance(k0);
    expect(mid0.normalPress).toBe(3.13);
    expect(mid0.axisRangeMax).toBe(SHARED_TALL.rangeMax);
    expect(mid0.axisCoefficient).toBe(SHARED_TALL.coefficient);

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    await expectAllKeysOriginalRC(mock, device.keys, orig);
    expect((await mock.getPerformance(k0)).normalPress).toBe(3.6);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('normaliseTriple: 1 armed 04 02, 0 commits, stop, restoreJournal puts every key back to original R/c', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { normaliseTriple: { stepUm: 10, stepC: 10 } },
      seedTriple: { id: SHARED_GRID.id, r: SHARED_GRID.rangeMax, c: SHARED_GRID.coefficient },
    });
    const k0 = device.keys[0];
    const orig = await snapshotAllPerf(mock, device.keys);
    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: 3457,
      coefficient: 19733,
      assign: null,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(res.notSaved).toEqual([0, 1, 2]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(1);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();

    // Mock rounded down to step 10 and app recorded it in `got`
    const mid0 = await mock.getPerformance(k0);
    expect(mid0.axisRangeMax).toBe(3450);
    expect(mid0.axisCoefficient).toBe(19730);
    expect(mkbw.switchRecord[`0:${k0.row},${k0.col}`].got).toContainEqual({ r: 3450, c: 19730 });

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    await expectAllKeysOriginalRC(mock, device.keys, orig);
    expect(mkbw.journal).toHaveLength(0);
  });
});

// ================================================================== A2

describe('A2: 02 07 00 silent, no echo, short, and non-empty switch list', () => {
  it.each(['silent', 'noEcho', 'short', 'fixed', 'fixed:4'] as const)(
    'switchList=%s refuses with switchKind, 0 frames, no stop, and armSwitchTarget throws',
    async (switchList) => {
      const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
        quirks: { switchList },
      });
      const goal: GenericSwitchGoal = {
        origin: 'list',
        rangeUm: SHARED_1.rangeMax,
        coefficient: SHARED_1.coefficient,
        assign: null,
      };
      const startIdx = mock.frameLog.length;
      const plan = perf.planGenericSwitch([0, 1], goal);
      expect(plan.refusal).toBe('switchKind');
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      const sent = framesSince(mock, startIdx);

      expect(res.ok).toBe(false);
      expect(res.refusal).toBe('switchKind');
      expect(sent).toHaveLength(0);
      expect(perfWritesOf(sent)).toHaveLength(0);
      expect(perfCommitsOf(sent)).toHaveLength(0);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();

      const k0 = device.keys[0];
      expect(() => mock.armSwitchTarget({
        profile: 0,
        row: k0.row,
        col: k0.col,
        axisV2Id: SHARED_0.id,
        rangeUm: SHARED_1.rangeMax,
        coefficient: SHARED_1.coefficient,
        origin: 'list',
      })).toThrow(/switch list kind/);
    },
  );
});

// ================================================================== A3

describe('A3: no key holds a known switch triple', () => {
  it('refuses with notRecognised, sends 0 frames, and sets no stop', async () => {
    const { mkbw, perf, mock } = await connectGenericReady('g60', { seedTriple: null });
    const goal: GenericSwitchGoal = {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    };
    const startIdx = mock.frameLog.length;
    const plan = perf.planGenericSwitch([0, 1], goal);
    expect(plan.refusal).toBe('notRecognised');
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.refusal).toBe('notRecognised');
    expect(sent).toHaveLength(0);
    expect(perfWritesOf(sent)).toHaveLength(0);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  });
});

// ================================================================== A4

describe('A4: idMoves and axisMoves', () => {
  it('idMoves: stops after 1 key, no restore frame changes id or axis, restore cannot revert id/R/c, and keepCurrentValues ends the blocking journal', async () => {
    // Part 1: observe what restoreJournal does when axisV2Id moves.
    {
      const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
        quirks: { idMoves: true },
        seedTriple: { id: SHARED_TALL.id, r: SHARED_TALL.rangeMax, c: SHARED_TALL.coefficient },
      });
      const k0 = device.keys[0];
      const base0 = await mock.getPerformance(k0);
      setPerfInMock(mock, k0, { ...base0, normalPress: 2.5, normalRelease: 2.5 });
      await mkbw.rebackupProfile();
      await perf.load(true);

      const plan = perf.planGenericSwitch([0, 1, 2], {
        origin: 'list',
        rangeUm: SHARED_SHORT.rangeMax,
        coefficient: SHARED_SHORT.coefficient,
        assign: null,
      });
      expect(plan.refusal).toBeNull();

      const startIdx = mock.frameLog.length;
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      const sent = framesSince(mock, startIdx);

      expect(res.ok).toBe(false);
      expect(res.saved).toEqual([]);
      assertOnlyAllowedOpCommands(sent);
      expect(perfWritesOf(sent)).toHaveLength(1);
      expect(perfCommitsOf(sent)).toHaveLength(0);
      expect(mkbw.boardStop).not.toBeNull();

      const afterFail0 = await mock.getPerformance(k0);
      expect(afterFail0.axisV2Id).toBe(SHARED_TALL.id + 1);
      expect(afterFail0.axisRangeMax).toBe(SHARED_SHORT.rangeMax);

      // Restore never sends a frame that changes id or axis from the reread value
      const restoreStart = mock.frameLog.length;
      const rest = await mkbw.restoreJournal();
      const restoreWrites = perfWritesOf(framesSince(mock, restoreStart));
      for (const f of restoreWrites) {
        expect(f[19]).toBe(afterFail0.axis);
        expect(read16(f, 21)).toBe(afterFail0.axisV2Id);
      }
      // Restore cannot bring back moved id or R/c (restoreTriples requires matching id)
      const afterRestore0 = await mock.getPerformance(k0);
      expect(afterRestore0.axisV2Id).toBe(SHARED_TALL.id + 1);
      expect(afterRestore0.axisRangeMax).toBe(SHARED_SHORT.rangeMax);
      expect(afterRestore0.axisCoefficient).toBe(SHARED_SHORT.coefficient);
      expect(rest.ok).toBe(true);
      await device.disconnect({ flush: false });
    }

    // Part 2: user can also end the situation directly with runReplugCheck + keepCurrentValues (0 writes).
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { mkbw, perf, mock } = await connectGenericReady('g60', {
        quirks: { idMoves: true },
      });
      const plan = perf.planGenericSwitch([0, 1], {
        origin: 'list',
        rangeUm: SHARED_1.rangeMax,
        coefficient: SHARED_1.coefficient,
        assign: null,
      });
      expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(false);
      expect(mkbw.hasBlockingJournal).toBe(true);

      const keepStart = mock.frameLog.length;
      const check = await mkbw.runReplugCheck();
      expect(check.stillDifferentCount).toBe(1);
      const kept = await mkbw.keepCurrentValues();
      expect(kept.ok, kept.reason).toBe(true);
      expect(mkbw.hasBlockingJournal).toBe(false);
      expect(mkbw.journal).toHaveLength(0);
      expect(writeFramesSince(mock, keepStart)).toHaveLength(0);
    }
  });

  it('axisMoves: stops after 1 key, restore carries reread axis (never original), brings R/c back in RAM while axis moves again, and keepCurrentValues ends the blocking journal', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { axisMoves: true },
    });
    const k0 = device.keys[0];
    const orig = await snapshotAllPerf(mock, device.keys);
    const origAxis = orig.get(`${k0.row},${k0.col}`)!.axis;

    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(1);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();

    const afterFail0 = await mock.getPerformance(k0);
    expect(afterFail0.axis).toBe((origAxis + 1) & 0xff);

    // Restore sends reread's axis (never original axis) and never changes axisV2Id.
    // Because writing original R/c moves axis a second time, restore's verify stops (ok: false).
    const restoreStart = mock.frameLog.length;
    const rest = await mkbw.restoreJournal();
    const restoreWrites = perfWritesOf(framesSince(mock, restoreStart));
    expect(restoreWrites.length).toBeGreaterThanOrEqual(1);
    for (const f of restoreWrites) {
      expect(f[19]).toBe(afterFail0.axis);
      expect(read16(f, 21)).toBe(afterFail0.axisV2Id);
    }
    expect(rest.ok).toBe(false);
    // Original R/c was written back to RAM, while axis moved again and could not be restored
    const afterRestore0 = await mock.getPerformance(k0);
    expect(afterRestore0.axisRangeMax).toBe(SHARED_0.rangeMax);
    expect(afterRestore0.axisCoefficient).toBe(SHARED_0.coefficient);
    expect(afterRestore0.axis).toBe((origAxis + 2) & 0xff);

    // User ends the stuck journal cleanly via runReplugCheck + keepCurrentValues with 0 writes
    const keepStart = mock.frameLog.length;
    const check = await mkbw.runReplugCheck();
    expect(check.stillDifferentCount).toBe(1);
    const kept = await mkbw.keepCurrentValues();
    expect(kept.ok, kept.reason).toBe(true);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journal).toHaveLength(0);
    expect(writeFramesSince(mock, keepStart)).toHaveLength(0);
  });
});

// ================================================================== A5

describe('A5: calDrops', () => {
  it('stops after 1 key, no 04 02 frame ever carries a calibrate byte other than the last read, and restoreJournal restores original R/c', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { calDrops: true },
    });
    const k0 = device.keys[0];
    const orig = await snapshotAllPerf(mock, device.keys);
    expect(orig.get(`${k0.row},${k0.col}`)!.calibrate).toBe(1);

    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const opFrames = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    assertOnlyAllowedOpCommands(opFrames);
    expect(perfWritesOf(opFrames)).toHaveLength(1);
    expect(perfCommitsOf(opFrames)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();
    expect((await mock.getPerformance(k0)).calibrate).toBe(0);

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    await expectAllKeysOriginalRC(mock, device.keys, orig);
    expect((await mock.getPerformance(k0)).calibrate).toBe(0);
    expect(mkbw.journal).toHaveLength(0);

    // Walk EVERY frame logged across apply + restore: every 04 02 calibrate byte must equal the last 04 01 read for that cell.
    const lastReadCal = new Map<string, number>();
    let checkedWrites = 0;
    for (const entry of mock.frameLog) {
      const { req, reply } = entry;
      if (req[0] === 0x04 && req[1] === 0x01 && reply && reply[0] === 0x04 && reply[1] === 0x01 && reply.length >= 21) {
        lastReadCal.set(`${reply[2]},${reply[3]}`, reply[20]);
      } else if (req[0] === 0x04 && req[1] === 0x02) {
        const cell = `${req[2]},${req[3]}`;
        expect(lastReadCal.has(cell), `04 02 without prior 04 01 on ${cell}`).toBe(true);
        expect(req[20], `04 02 calibrate byte on ${cell}`).toBe(lastReadCal.get(cell));
        checkedWrites++;
      }
    }
    expect(checkedWrites).toBeGreaterThanOrEqual(2); // 1 apply write + 1 restore write
  });
});

// ================================================================== A6

describe('A6: spreads next, all, and one far key with 1, 3, and all keys selected', () => {
  type SpreadKind = 'next' | 'all' | 'far';
  type SelKind = '1' | '3' | 'all';

  async function runSpreadCase(spreadKind: SpreadKind, selKind: SelKind, firstIsSaved: boolean) {
    const { device } = await connectGenericReady('g60');
    const lastKey = device.keys[device.keys.length - 1];
    await device.disconnect({ flush: false });

    localStorage.clear();
    setActivePinia(createPinia());
    const spreads = spreadKind === 'far'
      ? { row: lastKey.row, col: lastKey.col }
      : spreadKind;
    const ctx = await connectGenericReady('g60', { quirks: { spreads } });
    const k0 = ctx.device.keys[0];
    const orig = await snapshotAllPerf(ctx.mock, ctx.device.keys);
    const ids = selKind === '1'
      ? [0]
      : selKind === '3'
        ? [0, 1, 2]
        : ctx.device.keys.map((k) => k.id);

    const plan = ctx.perf.planGenericSwitch(ids, {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = ctx.mock.frameLog.length;
    const res = await ctx.perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(ctx.mock, startIdx);

    expect(res.ok).toBe(false);
    assertOnlyAllowedOpCommands(sent);
    expect(ctx.mkbw.boardStop).not.toBeNull();
    // Batch 1 committed before untouched-key probe or Batch 2 pre-write read caught the spread
    expect(perfCommitsOf(sent)).toHaveLength(1);
    if (spreadKind !== 'far' || selKind !== 'all') {
      expect(perfWritesOf(sent)).toHaveLength(1);
    } else {
      // Far key is the last key in Batch 2: pre-write read catches it before writing the far key
      expect(perfWritesOf(sent)).toHaveLength(ctx.device.keys.length - 1);
    }
    if (spreadKind === 'next' && selKind === 'all') {
      // With all keys selected there is no untouched probe: the pre-write 04 01 of key 1 catches the spread
      const k1 = ctx.device.keys[1];
      const afterCommit = sent.slice(sent.findIndex((f) => cmdOf(f) === '02 02 02') + 1);
      expect(afterCommit.some((f) => f[0] === 0x04 && f[1] === 0x01 && f[2] === k1.row && f[3] === k1.col)).toBe(true);
      expect(perfWritesOf(afterCommit)).toHaveLength(0);
    }

    const hadKey0Entry = ctx.mkbw.journal.some((e) => e.targets.some((t) => t.target === `perf:${k0.row},${k0.col}`));
    const rest = await ctx.mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(ctx.mkbw.journal).toHaveLength(0);
    expect(res.saved).toEqual(firstIsSaved ? [0] : []);
    expect(hadKey0Entry).toBe(!firstIsSaved);
    if (!firstIsSaved) {
      await expectAllKeysOriginalRC(ctx.mock, ctx.device.keys, orig);
      return;
    }
    // Every key but the first holds its original values again.
    await expectAllKeysOriginalRC(ctx.mock, ctx.device.keys.slice(1), orig);
    const p0 = await ctx.mock.getPerformance(k0);
    if (spreadKind === 'all') {
      // Such a board gives every key what the last write held, a restore write too: key 0 follows it, and the app says so.
      expect([p0.axisRangeMax, p0.axisCoefficient]).toEqual([SHARED_0.rangeMax, SHARED_0.coefficient]);
      await ctx.perf.load(true);
      expect(ctx.perf.staleKeys.map((x) => x.id)).toEqual([0]);
    } else {
      expect([p0.axisRangeMax, p0.axisCoefficient]).toEqual([SHARED_1.rangeMax, SHARED_1.coefficient]);
    }
  }

  it.each<[SpreadKind, SelKind]>([
    ['next', '1'],
    ['all', '1'],
    ['all', '3'],
    ['far', '1'],
    ['far', '3'],
  ])('spreads=%s with selection=%s stops via untouched probe and restores EVERY key back to original R/c', async (spreadKind, selKind) => {
    await runSpreadCase(spreadKind, selKind, false);
  });

  // The spread hits a key that is still to be written, so the untouched keys look right and the first key is saved.
  // The read before the next write finds it. The first key keeps its new switch, all others go back.
  it.each<[SpreadKind, SelKind]>([
    ['next', '3'],
    ['next', 'all'],
    ['all', 'all'],
    ['far', 'all'],
  ])('spreads=%s with selection=%s is found in Batch 2: the first key stays saved, every other key goes back', async (spreadKind, selKind) => {
    await runSpreadCase(spreadKind, selKind, true);
  });
});

// ================================================================== A7

describe('A7: forgets across replug', () => {
  it('ends ok; after replug and reconnect keys show old R/c, perf.staleKeys lists only named keys, and 0 write frames are sent by themselves', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { forgets: true },
    });

    // Apply named switch to [0, 1] and unnamed switch to [2]
    const planNamed = perf.planGenericSwitch([0, 1], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect(planNamed.refusal).toBeNull();
    const startIdx = mock.frameLog.length;
    const resNamed = await perf.applyGenericSwitch(planNamed, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(resNamed.ok).toBe(true);
    expect(resNamed.saved).toEqual([0, 1]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(2);
    expect(perfCommitsOf(sent)).toHaveLength(2);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();

    const planUnnamed = perf.planGenericSwitch([2], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect((await perf.applyGenericSwitch(planUnnamed, { replaced: false })).ok).toBe(true);

    // Replug and reconnect
    const mock2 = mock.replug({});
    await device.adoptFromFirmware(mock2, true);
    await waitForAutoWrites(mkbw);
    await perf.load(true);

    // Keys 0, 1, 2 show the old R/c again
    for (const id of [0, 1, 2]) {
      const p = await mock2.getPerformance(device.keys[id]);
      expect(p.axisRangeMax).toBe(SHARED_0.rangeMax);
      expect(p.axisCoefficient).toBe(SHARED_0.coefficient);
    }
    // perf.staleKeys lists only the named keys [0, 1] (not unnamed key 2)
    expect(perf.staleKeys.map((s) => s.id)).toEqual([0, 1]);
    // 0 write frames sent by themselves after replug/reconnect
    expect(writeFramesSince(mock2, 0)).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  });
});

// ================================================================== A8

describe('A8: commitReverts on the first key and only in the second batch', () => {
  it('commitReverts on the first key: 1 armed 04 02, 1 commit, stop, journal open (R3), restoreJournal restores every key', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { commitReverts: true },
      seedTriple: { id: SHARED_TALL.id, r: SHARED_TALL.rangeMax, c: SHARED_TALL.coefficient },
    });
    const k0 = device.keys[0];
    const base0 = await mock.getPerformance(k0);
    setPerfInMock(mock, k0, { ...base0, normalPress: 3.6, normalRelease: 3.6 });
    await mkbw.rebackupProfile();
    await perf.load(true);

    const orig = await snapshotAllPerf(mock, device.keys);
    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: SHARED_SHORT.rangeMax,
      coefficient: SHARED_SHORT.coefficient,
      assign: SHARED_SHORT.uid,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(res.notSaved).toEqual([0, 1, 2]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(1);
    expect(perfCommitsOf(sent)).toHaveLength(1);
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.journal.some((e) => e.targets[0]?.target === `perf:${k0.row},${k0.col}`)).toBe(true);

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    await expectAllKeysOriginalRC(mock, device.keys, orig);
    expect((await mock.getPerformance(k0)).normalPress).toBe(3.6);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('commitReverts only in the second batch: Batch 1 saves key 0, Batch 2 reverts and stops, restoreJournal restores Batch 2 keys', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { commitReverts: 2 },
      seedTriple: { id: SHARED_TALL.id, r: SHARED_TALL.rangeMax, c: SHARED_TALL.coefficient },
    });
    for (const id of [0, 1, 2]) {
      const k = device.keys[id];
      const base = await mock.getPerformance(k);
      setPerfInMock(mock, k, { ...base, normalPress: 3.6, normalRelease: 3.6 });
    }
    await mkbw.rebackupProfile();
    await perf.load(true);

    const orig = await snapshotAllPerf(mock, device.keys);
    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: SHARED_SHORT.rangeMax,
      coefficient: SHARED_SHORT.coefficient,
      assign: SHARED_SHORT.uid,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([0]);
    expect(res.notSaved).toEqual([1, 2]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(3);
    expect(perfCommitsOf(sent)).toHaveLength(2);
    expect(mkbw.boardStop).not.toBeNull();

    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const k2 = device.keys[2];
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    // Batch 2 keys (1, 2) and every untouched key hold original R/c; Batch 2 distances restored too
    await expectAllKeysOriginalRC(mock, device.keys, orig, new Set([`${k0.row},${k0.col}`]));
    expect((await mock.getPerformance(k1)).normalPress).toBe(3.6);
    expect((await mock.getPerformance(k2)).normalPress).toBe(3.6);
    // Key 0 committed cleanly in Batch 1
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(SHARED_SHORT.rangeMax);
    expect((await mock.getPerformance(k0)).axisCoefficient).toBe(SHARED_SHORT.coefficient);
    expect(mkbw.journal).toHaveLength(0);
  });
});

// ================================================================== A9

describe('A9: maxRangeUm below the chosen R', () => {
  it('1 armed 04 02, 0 commits, stop, restoreJournal restores every key to original R/c', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { maxRangeUm: 3600 },
      seedTriple: { id: SHARED_SHORT.id, r: SHARED_SHORT.rangeMax, c: SHARED_SHORT.coefficient },
    });
    const k0 = device.keys[0];
    const orig = await snapshotAllPerf(mock, device.keys);

    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: SHARED_TALL.rangeMax, // 4015 > maxRangeUm 3600
      coefficient: SHARED_TALL.coefficient,
      assign: null,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(res.notSaved).toEqual([0, 1, 2]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(1);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(3600);
    expect(mkbw.switchRecord[`0:${k0.row},${k0.col}`].got).toContainEqual({
      r: 3600,
      c: SHARED_TALL.coefficient,
    });

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    await expectAllKeysOriginalRC(mock, device.keys, orig);
    expect(mkbw.journal).toHaveLength(0);
  });
});

// ================================================================== A10

describe('A10: sharedTable on (one table for all profiles) and off (per-profile table)', () => {
  it('sharedTable=true: change in profile 0, go to profile 1 -> name from fresh read, first copied with fromProfile=0, origin first restores original', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { sharedTable: true },
    });
    const k0 = device.keys[0];

    // Profile 0: change key 0 from SHARED_0 -> SHARED_1
    const p0Plan = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect(p0Plan.refusal).toBeNull();
    const s0 = mock.frameLog.length;
    const r0 = await perf.applyGenericSwitch(p0Plan, { replaced: false });
    expect(r0.ok).toBe(true);
    assertOnlyAllowedOpCommands(framesSince(mock, s0));
    expect(perfWritesOf(framesSince(mock, s0))).toHaveLength(1);
    expect(perfCommitsOf(framesSince(mock, s0))).toHaveLength(1);

    // Go to profile 1: fresh read sees SHARED_1 (shared table)
    await device.switchProfile(1);
    await waitForAutoWrites(mkbw);
    await perf.load(true);
    const ks1 = perf.keySwitch(0);
    expect(ks1?.kind).toBe('custom');
    if (ks1?.kind === 'custom') expect(ks1.custom.uid).toBe(SHARED_1.uid);

    // Change key 0 in profile 1 -> saveSwitchFirsts copies original SHARED_0 from profile 0 with fromProfile=0
    const p1Plan = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_2.rangeMax,
      coefficient: SHARED_2.coefficient,
      assign: SHARED_2.uid,
    });
    expect(p1Plan.refusal).toBeNull();
    expect((await perf.applyGenericSwitch(p1Plan, { replaced: false })).ok).toBe(true);

    const rec1 = mkbw.switchRecord[`1:${k0.row},${k0.col}`];
    expect(rec1.first).toEqual({ r: SHARED_0.rangeMax, c: SHARED_0.coefficient });
    expect(rec1.fromProfile).toBe(0);

    // { origin: 'first' } in profile 1 carries fromProfile=0 and restores original SHARED_0
    const backPlan = perf.planGenericSwitch([0], { origin: 'first' });
    expect(backPlan.refusal).toBeNull();
    expect(backPlan.keys[0].fromProfile).toBe(0);
    expect(backPlan.keys[0].to).toEqual({
      axisV2Id: SHARED_0.id,
      rangeUm: SHARED_0.rangeMax,
      coefficient: SHARED_0.coefficient,
    });
    const sBack = mock.frameLog.length;
    const backRes = await perf.applyGenericSwitch(backPlan, { replaced: false });
    expect(backRes.ok).toBe(true);
    assertOnlyAllowedOpCommands(framesSince(mock, sBack));
    expect(perfWritesOf(framesSince(mock, sBack))).toHaveLength(1);
    expect(perfCommitsOf(framesSince(mock, sBack))).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();

    const after1 = await mock.getPerformance(k0);
    expect(after1.axisRangeMax).toBe(SHARED_0.rangeMax);
    expect(after1.axisCoefficient).toBe(SHARED_0.coefficient);
  });

  it('sharedTable=false: change in profile 0 leaves profile 1 untouched; profile 1 name comes from fresh read, first has no fromProfile, origin first restores original', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { sharedTable: false },
    });
    const k0 = device.keys[0];

    // Profile 0: change key 0 from SHARED_0 -> SHARED_1
    const p0Plan = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect(p0Plan.refusal).toBeNull();
    expect((await perf.applyGenericSwitch(p0Plan, { replaced: false })).ok).toBe(true);

    // Go to profile 1: fresh read still shows SHARED_0 (per-profile table!), NOT profile 0's SHARED_1
    await device.switchProfile(1);
    await waitForAutoWrites(mkbw);
    await perf.load(true);
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(SHARED_0.rangeMax);
    const ks1 = perf.keySwitch(0);
    expect(ks1?.kind).toBe('catalog');
    if (ks1?.kind === 'catalog') expect(ks1.entry.id).toBe(SHARED_0.id);

    // Change key 0 in profile 1 -> first is profile 1's own SHARED_0 with NO fromProfile
    const p1Plan = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_2.rangeMax,
      coefficient: SHARED_2.coefficient,
      assign: SHARED_2.uid,
    });
    expect(p1Plan.refusal).toBeNull();
    expect((await perf.applyGenericSwitch(p1Plan, { replaced: false })).ok).toBe(true);

    const rec1 = mkbw.switchRecord[`1:${k0.row},${k0.col}`];
    expect(rec1.first).toEqual({ r: SHARED_0.rangeMax, c: SHARED_0.coefficient });
    expect(rec1.fromProfile).toBeUndefined();

    // { origin: 'first' } in profile 1 restores SHARED_0 on profile 1 without changing profile 0
    const backPlan = perf.planGenericSwitch([0], { origin: 'first' });
    expect(backPlan.refusal).toBeNull();
    expect(backPlan.keys[0].fromProfile).toBeUndefined();
    const sBack = mock.frameLog.length;
    const backRes = await perf.applyGenericSwitch(backPlan, { replaced: false });
    expect(backRes.ok).toBe(true);
    assertOnlyAllowedOpCommands(framesSince(mock, sBack));
    expect(perfWritesOf(framesSince(mock, sBack))).toHaveLength(1);
    expect(perfCommitsOf(framesSince(mock, sBack))).toHaveLength(1);
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(SHARED_0.rangeMax);
    expect((await mock.getPerformance(k0)).axisCoefficient).toBe(SHARED_0.coefficient);

    // Profile 0 still holds SHARED_1
    await device.switchProfile(0);
    await waitForAutoWrites(mkbw);
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(SHARED_1.rangeMax);
    expect((await mock.getPerformance(k0)).axisCoefficient).toBe(SHARED_1.coefficient);
  });
});

// ================================================================== A11

describe('A11: two boards with the same serial and swapped triples', () => {
  const SHARED_SERIAL = 'aabbccddeeff001122334455';

  it('record of Board A never leads to a write on Board B when id differs (origin first, journal restore, and witness)', async () => {
    // Board A: SHARED_0 -> SHARED_1 on key 0 (writes record under SHARED_SERIAL)
    const { device, perf } = await connectGenericReady('g60', {
      quirks: { serial: SHARED_SERIAL },
      seedTriple: { id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient },
    });
    const planA = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect((await perf.applyGenericSwitch(planA, { replaced: false })).ok).toBe(true);
    await device.disconnect({ flush: false });

    // Board B: same serial, swapped id (SHARED_1.id instead of SHARED_0.id)
    setActivePinia(createPinia());
    const b = await connectGenericReady('g60', {
      quirks: { serial: SHARED_SERIAL },
      seedTriple: { id: SHARED_1.id, r: SHARED_1.rangeMax, c: SHARED_1.coefficient },
    });
    const startIdx = b.mock.frameLog.length;
    const planFirst = b.perf.planGenericSwitch([0], { origin: 'first' });
    expect(planFirst.refusal).toBe('noKeys');
    expect(planFirst.leftOut).toEqual([{ id: 0, why: 'idChanged' }]);
    const resFirst = await b.perf.applyGenericSwitch(planFirst, { replaced: false });
    expect(resFirst.ok).toBe(false);
    expect(framesSince(b.mock, startIdx)).toHaveLength(0);
    expect(b.mkbw.boardStop).toBeNull();
  });

  it('open journal from Board A never writes Board A triple onto Board B when Board B holds an unrelated R/c or different id', async () => {
    const otherId = SHARED_SWITCHES.find((s) => s.id !== SHARED_GRID.id)!.id;
    const otherRc = SHARED_SWITCHES.find((s) => s.rangeMax !== SHARED_GRID.rangeMax && s.coefficient !== SHARED_GRID.coefficient)!;
    for (const boardBTriple of [
      { label: 'same id, unrelated R/c', id: SHARED_GRID.id, r: otherRc.rangeMax, c: otherRc.coefficient },
      { label: 'different id, matching wrote R/c', id: otherId, r: 3457, c: 19733 },
    ]) {
      localStorage.clear();
      setActivePinia(createPinia());
      // Board A fails on key 0 via normaliseTriple -> leaves open journal (before = SHARED_GRID, wrote = 3457/19733, got = 3450/19730)
      const a = await connectGenericReady('g60', {
        quirks: { serial: SHARED_SERIAL, normaliseTriple: { stepUm: 10, stepC: 10 } },
        seedTriple: { id: SHARED_GRID.id, r: SHARED_GRID.rangeMax, c: SHARED_GRID.coefficient },
      });
      const planA = a.perf.planGenericSwitch([0], {
        origin: 'list',
        rangeUm: 3457,
        coefficient: 19733,
        assign: null,
      });
      expect((await a.perf.applyGenericSwitch(planA, { replaced: false })).ok).toBe(false);
      await a.device.disconnect({ flush: false });

      // Board B: same serial -> inherits Board A's open journal & boardStop (so writes stay off; do not waitForAutoWrites).
      setActivePinia(createPinia());
      const devB = useDeviceStore();
      const mkbwB = useMkbwStore();
      await devB.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: SHARED_SERIAL } });
      const mockB = devB.transport as GenericMockTransport;
      setAllKeysTripleInMock(mockB, devB.keys, boardBTriple);
      await mkbwB.waitForFactsRead();
      expect(mkbwB.hasBlockingJournal, boardBTriple.label).toBe(true);

      const k0 = devB.keys[0];
      const startIdx = mockB.frameLog.length;
      await mkbwB.restoreJournal();
      const restoreWrites = perfWritesOf(framesSince(mockB, startIdx));
      for (const f of restoreWrites) {
        // Never writes Board A's triple onto Board B!
        expect(read16(f, 21), boardBTriple.label).toBe(boardBTriple.id);
        expect(read16(f, 23), boardBTriple.label).toBe(boardBTriple.r);
        expect(read16(f, 25), boardBTriple.label).toBe(boardBTriple.c);
      }
      const afterB = await mockB.getPerformance(k0);
      expect(afterB.axisV2Id, boardBTriple.label).toBe(boardBTriple.id);
      expect(afterB.axisRangeMax, boardBTriple.label).toBe(boardBTriple.r);
      expect(afterB.axisCoefficient, boardBTriple.label).toBe(boardBTriple.c);
      await devB.disconnect({ flush: false });
    }
  });

  it('Board A witness record never unlocks a list write on Board B whose keys hold an unfitting unknown triple', async () => {
    // Board A moves all keys from SHARED_0 to custom 3456/19999 -> wrote = [3456/19999]
    const { device, perf } = await connectGenericReady('g60', {
      quirks: { serial: SHARED_SERIAL },
      seedTriple: { id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient },
    });
    const allIds = device.keys.map((k) => k.id);
    const pA = perf.planGenericSwitch(allIds, {
      origin: 'list',
      rangeUm: 3456,
      coefficient: 19999,
      assign: null,
    });
    expect((await perf.applyGenericSwitch(pA, { replaced: false })).ok).toBe(true);
    await device.disconnect({ flush: false });

    // Board B: same serial, unknown triple with same id but different R/c (3457/19998 not in wrote)
    setActivePinia(createPinia());
    const b = await connectGenericReady('g60', {
      quirks: { serial: SHARED_SERIAL },
      seedTriple: { id: SHARED_0.id, r: 3457, c: 19998 },
    });
    const startIdx = b.mock.frameLog.length;
    const planB = b.perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(planB.refusal).toBe('notRecognised');
    expect((await b.perf.applyGenericSwitch(planB, { replaced: false })).ok).toBe(false);
    expect(framesSince(b.mock, startIdx)).toHaveLength(0);
  });
});

// ================================================================== A12

describe('A12: SWITCH_BOUNDS edges, one step outside, and SWL_BOUNDS single source', () => {
  const EXPECTED_BOUNDS = {
    rangeMin: Math.min(...SHARED_SWITCHES.map((s) => s.rangeMax)),
    rangeMax: Math.max(...SHARED_SWITCHES.map((s) => s.rangeMax)),
    coefMin: Math.min(...SHARED_SWITCHES.map((s) => s.coefficient)),
    coefMax: Math.max(...SHARED_SWITCHES.map((s) => s.coefficient)),
  };

  it('SWITCH_BOUNDS and SWL_BOUNDS match the min/max of SHARED_SWITCHES', () => {
    expect(SWITCH_BOUNDS).toEqual(EXPECTED_BOUNDS);
    expect(SWL_BOUNDS).toEqual({
      rMin: EXPECTED_BOUNDS.rangeMin,
      rMax: EXPECTED_BOUNDS.rangeMax,
      cMin: EXPECTED_BOUNDS.coefMin,
      cMax: EXPECTED_BOUNDS.coefMax,
    });
  });

  it('targets at every corner of SWITCH_BOUNDS succeed, and one step outside each bound is leftOut range with 0 frames', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      seedTriple: { id: SHARED_INTERIOR.id, r: SHARED_INTERIOR.rangeMax, c: SHARED_INTERIOR.coefficient },
    });
    const k0 = device.keys[0];

    const validEdges = [
      { rangeUm: EXPECTED_BOUNDS.rangeMin, coefficient: EXPECTED_BOUNDS.coefMin },
      { rangeUm: EXPECTED_BOUNDS.rangeMax, coefficient: EXPECTED_BOUNDS.coefMax },
      { rangeUm: EXPECTED_BOUNDS.rangeMin, coefficient: EXPECTED_BOUNDS.coefMax },
      { rangeUm: EXPECTED_BOUNDS.rangeMax, coefficient: EXPECTED_BOUNDS.coefMin },
    ];
    for (const edge of validEdges) {
      const plan = perf.planGenericSwitch([0], { origin: 'list', ...edge, assign: null });
      expect(plan.refusal, JSON.stringify(edge)).toBeNull();
      const startIdx = mock.frameLog.length;
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      const sent = framesSince(mock, startIdx);
      expect(res.ok, JSON.stringify(edge)).toBe(true);
      assertOnlyAllowedOpCommands(sent);
      expect(perfWritesOf(sent)).toHaveLength(1);
      expect(perfCommitsOf(sent)).toHaveLength(1);
      expect(mkbw.boardStop).toBeNull();
      const now = await mock.getPerformance(k0);
      expect(now.axisRangeMax).toBe(edge.rangeUm);
      expect(now.axisCoefficient).toBe(edge.coefficient);
    }

    const outsideEdges = [
      { rangeUm: EXPECTED_BOUNDS.rangeMin - 1, coefficient: EXPECTED_BOUNDS.coefMin },
      { rangeUm: EXPECTED_BOUNDS.rangeMax + 1, coefficient: EXPECTED_BOUNDS.coefMax },
      { rangeUm: EXPECTED_BOUNDS.rangeMin, coefficient: EXPECTED_BOUNDS.coefMin - 1 },
      { rangeUm: EXPECTED_BOUNDS.rangeMax, coefficient: EXPECTED_BOUNDS.coefMax + 1 },
    ];
    for (const bad of outsideEdges) {
      const startIdx = mock.frameLog.length;
      const plan = perf.planGenericSwitch([0], { origin: 'list', ...bad, assign: null });
      expect(plan.refusal, JSON.stringify(bad)).toBe('noKeys');
      expect(plan.leftOut, JSON.stringify(bad)).toEqual([{ id: 0, why: 'range' }]);
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      expect(res.ok).toBe(false);
      expect(framesSince(mock, startIdx)).toHaveLength(0);
      expect(mkbw.boardStop).toBeNull();
    }
  });
});

// ================================================================== A13

describe('A13: localStorage throwing on setItem', () => {
  it('throwing on setItem during saveSwitchFirsts sends 0 write frames and sets storage session stop', async () => {
    const { mkbw, perf, mock } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([0, 1], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(plan.refusal).toBeNull();

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceeded', 'QuotaExceededError');
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    vi.restoreAllMocks();
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.refusal).toBe('storageFailed');
    expect(res.saved).toEqual([]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(0);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
    expect(mkbw.sessionStop?.kind).toBe('storage');
    expect(mkbw.boardStop).toBeNull();
  });

  it('throwing on setItem during saveSwitchWrote disarms with 0 write frames and leaves no open journal', async () => {
    const { mkbw, perf, mock } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([0, 1], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(plan.refusal).toBeNull();

    const origSet = Storage.prototype.setItem;
    let switchSaves = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_SWITCH_PREFIX)) {
        switchSaves++;
        if (switchSaves === 2) throw new DOMException('QuotaExceeded', 'QuotaExceededError');
      }
      return origSet.call(this, k, v);
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    vi.restoreAllMocks();
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent)).toHaveLength(0);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
    expect(mock.switchArmed).toBe(false);
    expect(mkbw.sessionStop?.kind).toBe('storage');
    expect(mkbw.journal).toHaveLength(0);
  });
});

// ================================================================== A14

describe('A14: echoOnly with known and unknown triples', () => {
  it('with a known triple: looks free, at most 1 armed 04 02, 0 commits, stop, nothing stored, restoreJournal closes cleanly', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { echoOnly: true },
    });
    expect(device.switchKind).toBe('free');
    const orig = await snapshotAllPerf(mock, device.keys);

    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(res.notSaved).toEqual([0, 1, 2]);
    assertOnlyAllowedOpCommands(sent);
    expect(perfWritesOf(sent).length).toBeLessThanOrEqual(1);
    expect(perfWritesOf(sent)).toHaveLength(1);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();

    // Nothing was stored at all
    await expectAllKeysOriginalRC(mock, device.keys, orig);

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    await expectAllKeysOriginalRC(mock, device.keys, orig);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('with no known triple: refused as notRecognised with 0 frames', async () => {
    const { mkbw, perf, mock } = await connectGenericReady('g60', {
      quirks: { echoOnly: true },
      seedTriple: null,
    });
    const startIdx = mock.frameLog.length;
    const plan = perf.planGenericSwitch([0, 1], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(plan.refusal).toBe('notRecognised');
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    const sent = framesSince(mock, startIdx);

    expect(res.ok).toBe(false);
    expect(res.refusal).toBe('notRecognised');
    expect(sent).toHaveLength(0);
    expect(perfWritesOf(sent)).toHaveLength(0);
    expect(perfCommitsOf(sent)).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  });
});

// ================================================================== devQuirksFromSearch

describe('devQuirksFromSearch parses SWL-2e quirks in DEV only', () => {
  it('parses all new quirks with ?mock= in DEV and returns undefined outside DEV', () => {
    expect(
      devQuirksFromSearch(
        '?mock=g60&quirk=refuseTriple&quirk=normaliseTriple:50:500&quirk=maxRangeUm:3600&quirk=idMoves&quirk=axisMoves&quirk=calDrops&quirk=spreads:5,12&quirk=commitReverts:2&quirk=forgets&quirk=sharedTable:false&quirk=echoOnly',
      ),
    ).toEqual({
      refuseTriple: true,
      normaliseTriple: { stepUm: 50, stepC: 500 },
      maxRangeUm: 3600,
      idMoves: true,
      axisMoves: true,
      calDrops: true,
      spreads: { row: 5, col: 12 },
      commitReverts: 2,
      forgets: true,
      sharedTable: false,
      echoOnly: true,
    });
    expect(devQuirksFromSearch('?mock=g60&quirk=spreads:next&quirk=commitReverts')).toEqual({
      spreads: 'next',
      commitReverts: true,
    });
    expect(devQuirksFromSearch('?mock=g60&quirk=spreads:all&quirk=normaliseTriple:25')).toEqual({
      spreads: 'all',
      normaliseTriple: { stepUm: 25 },
    });

    vi.stubEnv('DEV', false);
    try {
      expect(devQuirksFromSearch('?mock=g60&quirk=refuseTriple&quirk=echoOnly')).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
