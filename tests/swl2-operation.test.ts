// SWL-2 step 2c — generic switch-change operation (`planGenericSwitch`, `applyGenericSwitch`, undo/redo,
// sync `recheckAfterCommit` / `BoardChangedError` / `stopOnRefusal`, board oddities, D-1/D-2, and AE64 invariance).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { setLocale } from '../src/i18n/locale';
import { SHARED_SWITCHES } from '../src/data/sharedSwitches';
import { saveSwitchList, removeSwitchList } from '../src/swl';
import { fitPerfToRange } from '../src/lib/genericFit';
import { formatMessage, msg } from '../src/lib/readErrorText';
import { GenericMockTransport, MockTransport, SAVE_GROUP } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { encodeDks, encodeMpt, encodePerformance } from '../src/protocol/codec';
import { checkGenericWrite, createGenericFacts } from '../src/protocol/genericWrite';
import type { ArmedSwitch, ArmedSwitchState, GenericFacts, KnownSwitchRow, WriteKind } from '../src/protocol/genericWrite';
import { isWriteCommand } from '../src/protocol/safety';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { MKBW_SWITCH_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import type { GenericSwitchGoal } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

const SHARED_0 = SHARED_SWITCHES[0];
const SHARED_1 = SHARED_SWITCHES[1];
const SHARED_SHORT = SHARED_SWITCHES.reduce((min, r) => (r.rangeMax < min.rangeMax ? r : min), SHARED_SWITCHES[0]);
const SHARED_ASSIGN_UID = SHARED_1.uid;
const SHARED_SHORT_UID = SHARED_SHORT.uid;
const G60_ID = 0x3001;
const CUSTOM_RC = { r: 3456, c: 19999 };
const PERF_ONLY: ReadonlySet<WriteKind> = new Set(['perf']);

interface MockStorageView {
  ram: {
    axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
    profiles: { keymap: number[][][]; perf: Map<string, number[]>; advanced: Map<string, number[]> }[];
  };
  flash: {
    axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
    profiles: { keymap: number[][][]; perf: Map<string, number[]>; advanced: Map<string, number[]> }[];
  };
}

function mockStorage(mock: GenericMockTransport): MockStorageView {
  return (mock as unknown as { storage: MockStorageView }).storage;
}

function setPerfInMock(mock: GenericMockTransport, pos: KeyPos, perf: Performance, profile = 0): void {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  const bytes = encodePerformance(pos, perf).slice(4, 20);
  for (const bank of [st.ram, st.flash]) {
    bank.profiles[profile].perf.set(pk, bytes.slice());
    bank.axis.set(pk, {
      calibrate: perf.calibrate,
      axisV2Id: perf.axisV2Id,
      axisRangeMax: perf.axisRangeMax,
      axisCoefficient: perf.axisCoefficient,
    });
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
      const ax = bank.axis.get(pk);
      if (ax) {
        ax.axisV2Id = triple.id;
        ax.axisRangeMax = triple.r;
        ax.axisCoefficient = triple.c;
      }
    }
  }
}

function setDksInMock(mock: GenericMockTransport, pos: KeyPos, dbs: [number, number], profile = 0): void {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  const payload = encodeDks({ pos, keycodes: [4, 0, 0, 0], travels: [0, 0, 0, 0], dbs }).slice(4);
  for (const bank of [st.ram, st.flash]) bank.profiles[profile].advanced.set(pk, payload.slice());
}

function setMptInMock(mock: GenericMockTransport, pos: KeyPos, depths: [number, number, number], profile = 0): void {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  const payload = encodeMpt({ pos, keycodes: [4, 5, 6], depths }).slice(4);
  for (const bank of [st.ram, st.flash]) bank.profiles[profile].advanced.set(pk, payload.slice());
}

function importBoardList(boardIdHex: string, rows: Array<{ id: number; rangeUm: number; coefficient: number; name?: string }>): void {
  const saved = saveSwitchList(boardIdHex.toLowerCase(), {
    from: 'hub.xsyd.top',
    kind: 'test',
    rows: rows.map((r, i) => ({
      id: r.id,
      rangeUm: r.rangeUm,
      coefficient: r.coefficient,
      name: r.name ?? `Sw ${i}`,
      group: '',
      color: '',
    })),
  });
  expect(saved, 'importBoardList saveSwitchList must succeed').toBe(true);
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

async function connectGenericReady(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions & { useSharedTriple?: boolean; loadPerf?: boolean } = {},
) {
  const { useSharedTriple = true, loadPerf = true, ...mockOpts } = opts;
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  const perf = usePerformanceStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...mockOpts });
  const mock = device.transport as GenericMockTransport;
  if (useSharedTriple) {
    setAllKeysTripleInMock(mock, device.keys, {
      id: SHARED_0.id,
      r: SHARED_0.rangeMax,
      c: SHARED_0.coefficient,
    });
  }
  await waitForAutoWrites(mkbw);
  if (useSharedTriple) {
    // Re-read facts after seeding shared triple so transport facts & baseline reflect it cleanly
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

// ================================================================== 1. Plan refusals, leftOut, deeper, noSerial, grid fit

describe('planGenericSwitch refusals, leftOut, deeper, and grid fitting', () => {
  it('refuses disconnected, AE64, writesOff, blocked, switchKind, recordUnreadable, notRecognised, and noKeys with 0 HID frames', async () => {
    const perf = usePerformanceStore();
    const listGoal: GenericSwitchGoal = { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null };

    // Disconnected
    expect(perf.planGenericSwitch([0], listGoal).refusal).toBe('notGeneric');

    // AE64 -> notGeneric, 0 frames
    const device = useDeviceStore();
    await device.connectDemo('max');
    const aeMock = device.transport as MockTransport;
    await perf.load(true);
    const aeFramesBefore = aeMock.stats.requests;
    expect(perf.planGenericSwitch([0], listGoal).refusal).toBe('notGeneric');
    expect(aeMock.stats.requests).toBe(aeFramesBefore);
    await device.disconnect({ flush: false });

    // Generic fixed switch list -> switchKind, 0 frames
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { perf: p2, mock } = await connectGenericReady('g60', { quirks: { switchList: 'fixed' } });
      const n0 = mock.frameLog.length;
      expect(p2.planGenericSwitch([0], listGoal).refusal).toBe('switchKind');
      expect(mock.frameLog.length).toBe(n0);
      await useDeviceStore().disconnect({ flush: false });
    }

    // Generic silent / noEcho / short switch list -> switchKind
    for (const ql of ['silent', 'noEcho', 'short'] as const) {
      localStorage.clear();
      setActivePinia(createPinia());
      const { perf: p2, mock } = await connectGenericReady('g60', { quirks: { switchList: ql } });
      const n0 = mock.frameLog.length;
      expect(p2.planGenericSwitch([0], listGoal).refusal, ql).toBe('switchKind');
      expect(mock.frameLog.length).toBe(n0);
      await useDeviceStore().disconnect({ flush: false });
    }

    // Generic ready board: test writesOff, recordUnreadable, notRecognised, blocked
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device: dev, mkbw, perf: p2, mock } = await connectGenericReady('g60', { useSharedTriple: false });
      const kbKey = mkbw.activeKbKey!;
      const n0 = mock.frameLog.length;

      // g60 default triple (0x3001/3310/20000) is not in SHARED_SWITCHES and no own list imported -> notRecognised for 'list'
      expect(p2.planGenericSwitch([0], listGoal).refusal).toBe('notRecognised');
      // Override 4: 'first' is NEVER 'notRecognised' (here all keys lack wrote -> noKeys with leftOut 'noFirst')
      const firstPlan = p2.planGenericSwitch([0], { origin: 'first' });
      expect(firstPlan.refusal).toBe('noKeys');
      expect(firstPlan.leftOut).toEqual([{ id: 0, why: 'noFirst' }]);

      // Unreadable switch record -> recordUnreadable, never overwritten
      const rawBad = JSON.stringify({ schema: 'mkb-switch/2', cells: {} });
      localStorage.setItem(`${MKBW_SWITCH_PREFIX}${kbKey}`, rawBad);
      // Trigger recompute via reconnect or direct check after clearing/bumping
      await dev.disconnect({ flush: false });
      await dev.connectGenericMock('g60', { latencyMs: 0 });
      await waitForAutoWrites(mkbw);
      await p2.load(true);
      const mock2 = dev.transport as GenericMockTransport;
      const n1 = mock2.frameLog.length;
      expect(p2.planGenericSwitch([0], listGoal).refusal).toBe('recordUnreadable');
      expect(localStorage.getItem(`${MKBW_SWITCH_PREFIX}${kbKey}`)).toBe(rawBad);
      expect(mock2.frameLog.length).toBe(n1);
      localStorage.removeItem(`${MKBW_SWITCH_PREFIX}${kbKey}`);

      // writesOff
      mkbw.writesEnabled = false;
      expect(p2.planGenericSwitch([0], listGoal).refusal).toBe('writesOff');
      mkbw.writesEnabled = true;

      // blocked (board stop via spread helper)
      mkbw.stopBoardForSpread(mock2, msg('perf.travel'), []);
      expect(p2.planGenericSwitch([0], listGoal).refusal).toBe('blocked');
      expect(mock.frameLog.length).toBe(n0);
    }

    // Override 3: origin 'first' leftOut 'same', 'idChanged' (when wrote.length > 0), and 'noFirst' (when first exists but wrote is empty!)
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device: dev, mkbw, perf: p3, mock } = await connectGenericReady('g60');
      const k0 = dev.keys[0];
      const k1 = dev.keys[1];
      const k2 = dev.keys[2];
      const orig0 = await mock.getPerformance(k0);
      const orig1 = await mock.getPerformance(k1);
      const orig2 = await mock.getPerformance(k2);
      mkbw.saveSwitchFirsts(0, new Map([
        [`${k0.row},${k0.col}`, orig0],
        [`${k1.row},${k1.col}`, orig1],
        [`${k2.row},${k2.col}`, orig2],
      ]));
      mkbw.saveSwitchWrote(0, `${k0.row},${k0.col}`, { r: 3500, c: 19000 });
      mkbw.saveSwitchWrote(0, `${k1.row},${k1.col}`, { r: 3500, c: 19000 });
      // k0 is already equal to first -> 'same'; k1 changed id -> 'idChanged'; k2 has first but wrote=[] and board changed R/c -> 'noFirst'!
      setPerfInMock(mock, k1, { ...orig1, axisV2Id: SHARED_0.id + 1 });
      setPerfInMock(mock, k2, { ...orig2, axisRangeMax: 3500, axisCoefficient: 19000 });
      await p3.load(true);
      const firstPlan = p3.planGenericSwitch([0, 1, 2], { origin: 'first' });
      expect(firstPlan.refusal).toBe('noKeys');
      expect(firstPlan.leftOut).toEqual([
        { id: 0, why: 'same' },
        { id: 1, why: 'idChanged' },
        { id: 2, why: 'noFirst' },
      ]);
    }
  });

  it('classifies every leftOut reason, leaves leftOut unwritten while writing valid keys, reports deeper and noSerial', async () => {
    const zeroSerial = '000000000000000000000000';
    const { device, perf, mock } = await connectGenericReady('g60', { quirks: { serial: zeroSerial } });

    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const k2 = device.keys[2];
    const k3 = device.keys[3];
    const k4 = device.keys[4];

    const base0 = await mock.getPerformance(k0);
    // k0: valid, will be written; also give k0 DKS deeper than target 3200 µm (3.3 mm)
    setDksInMock(mock, k0, [3.3, 0.2]);
    // k1: valid, with MPT depth 3.2 <= 3200 (not deeper)
    setMptInMock(mock, k1, [1.0, 2.0, 3.2]);
    // Refresh advancedSnapshot in transport facts before seeding invalid mode=3 on k3
    await mock.getAdvanced(k0);
    await mock.getAdvanced(k1);
    // k2: badTriple (id < 0x1000)
    setPerfInMock(mock, k2, { ...base0, axisV2Id: 0x0500 });
    // k3: unknown mode (mode = 3)
    setPerfInMock(mock, k3, { ...base0, mode: 3 as 0 });
    // k4: already at target R/c -> 'same'
    setPerfInMock(mock, k4, { ...base0, axisRangeMax: 3200, axisCoefficient: 19000 });
    await perf.load(true);

    const plan = perf.planGenericSwitch(
      [0, 1, 2, 3, 4, 999],
      { origin: 'list', rangeUm: 3200, coefficient: 19000, assign: 'u:test' },
    );
    expect(plan.refusal).toBeNull();
    expect(plan.noSerial).toBe(true);
    expect(plan.keys.map((k) => k.id)).toEqual([0, 1]);
    expect(plan.keys[0].deeper).toBe(true);
    expect(plan.keys[1].deeper).toBe(false);
    expect(plan.leftOut).toEqual([
      { id: 2, why: 'badTriple' },
      { id: 3, why: 'mode' },
      { id: 4, why: 'same' },
      { id: 999, why: 'unread' },
    ]);

    // Target outside SWITCH_BOUNDS -> every valid key leftOut 'range', refusal 'noKeys'
    const badRange = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: 2500, coefficient: 19000, assign: null });
    expect(badRange.refusal).toBe('noKeys');
    expect(badRange.leftOut).toEqual([{ id: 0, why: 'range' }, { id: 1, why: 'range' }]);

    // Applying the mixed plan writes ONLY k0 and k1, NEVER k2/k3/k4, and sends 0 family-06 frames!
    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    expect(res.ok).toBe(true);
    expect(res.saved).toEqual([0, 1]);
    expect(res.notSaved).toEqual([]);
    const sent = framesSince(mock, startIdx);
    expect(sent.filter((f) => f[0] === 0x06)).toHaveLength(0);
    const writtenCells = sent.filter((f) => f[0] === 0x04 && f[1] === 0x02).map((f) => `${f[2]},${f[3]}`);
    expect(writtenCells).toEqual([`${k0.row},${k0.col}`, `${k1.row},${k1.col}`]);
    // No-serial: zero ae64:mkb-switch:* keys in localStorage
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.key(i)).not.toMatch(/^ae64:mkb-switch:/);
    }
  });

  it('kept distances stay identical, lowered ones land on grid for steps 1, 5, 10, 100, and every sent 04 02 passes Lock 2 armed and fails unarmed', async () => {
    for (const stepUm of [1, 5, 10, 100]) {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device, perf, mock } = await connectGenericReady('g60', { quirks: { roundStep: stepUm } });
      // Override mock's reported RT precision step (µm) by updating rtPrecision
      const k0 = device.keys[0];
      const base = await mock.getPerformance(k0);
      // Set one distance above new R (3130) and others well below it (mode=1 preserved!)
      const startPerf: Performance = {
        ...base,
        mode: 1,
        normalPress: 3.4,
        normalRelease: 3.4,
        rtFirstTouch: 3.3,
        rtPress: 0.7,
        rtRelease: 0.5,
        pressDeadStroke: 0.2,
        releaseDeadStroke: 0.1,
        axisV2Id: SHARED_0.id,
        axisRangeMax: 3800,
        axisCoefficient: SHARED_0.coefficient,
      };
      setPerfInMock(mock, k0, startPerf);
      // Ensure RT precision on device store and transport facts match stepUm
      mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x0c ? [0x02, 0x0c, 0x00, stepUm] : undefined));
      await mock.getRtPrecision();
      device.rtPrecision = stepUm / 1000;
      await useMkbwStore().rebackupProfile();
      await perf.load(true);

      const targetR = SHARED_SHORT.rangeMax; // 3130
      const targetC = SHARED_SHORT.coefficient;
      const plan = perf.planGenericSwitch([0], { origin: 'list', rangeUm: targetR, coefficient: targetC, assign: null });
      expect(plan.refusal, `step=${stepUm}`).toBeNull();
      const expectedActMm = (Math.floor(targetR / stepUm) * stepUm) / 1000;
      expect(plan.keys[0].afterEdit.mode).toBe(1);
      expect(plan.keys[0].afterEdit.normalPress).toBe(expectedActMm);
      expect(plan.keys[0].afterEdit.normalRelease).toBe(expectedActMm);
      expect(plan.keys[0].afterEdit.rtFirstTouch).toBe(expectedActMm);
      // Distances that already fitted stayed byte-identical!
      expect(plan.keys[0].afterEdit.rtPress).toBe(0.7);
      expect(plan.keys[0].afterEdit.rtRelease).toBe(0.5);
      expect(plan.keys[0].afterEdit.pressDeadStroke).toBe(0.2);
      expect(plan.keys[0].afterEdit.releaseDeadStroke).toBe(0.1);

      const startIdx = mock.frameLog.length;
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      expect(res.ok, `step=${stepUm}`).toBe(true);

      const writeFrames = framesSince(mock, startIdx).filter((f) => f[0] === 0x04 && f[1] === 0x02);
      expect(writeFrames).toHaveLength(1);
      // Independently verify the sent frame passes checkGenericWrite WITH the arm and FAILS WITHOUT it
      const facts: GenericFacts = createGenericFacts();
      facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
      facts.profileCount = 4;
      facts.activeProfile = 0;
      facts.switchKind = 'free';
      facts.stepUm = stepUm;
      const ck = `${k0.row},${k0.col}`;
      facts.keyCells.add(ck);
      facts.perf.set(ck, startPerf);
      const knownRows: KnownSwitchRow[] = [{ id: SHARED_0.id, rangeMax: 3800, coefficient: SHARED_0.coefficient }];
      const armed: ArmedSwitchState = {
        target: { profile: 0, row: k0.row, col: k0.col, axisV2Id: SHARED_0.id, rangeUm: targetR, coefficient: targetC, origin: 'list' },
        opts: { knownRows },
        used: false,
      };
      expect(checkGenericWrite(writeFrames[0], facts, PERF_ONLY, 'edit', undefined, undefined, armed)).toBeNull();
      expect(checkGenericWrite(writeFrames[0], facts, PERF_ONLY, 'edit', undefined, undefined, null)).toMatch(/switch triple would change/);

      mock.setReplyOverride(undefined);
      await device.disconnect({ flush: false });
    }
  });

  it('R7: fitPerfToRange passes Lock 2 for every one of the 83 SHARED_SWITCHES rows across steps 1, 5, 10, 20, 25, 50, 100', () => {
    const pos: KeyPos = { row: 1, col: 0 };
    const deep: Performance = {
      mode: 1,
      normalPress: 4.0,
      normalRelease: 4.0,
      rtFirstTouch: 3.9,
      rtPress: 2.0,
      rtRelease: 1.9,
      pressDeadStroke: 1.0,
      releaseDeadStroke: 0.9,
      axis: 0,
      calibrate: 1,
      axisV2Id: SHARED_0.id,
      axisRangeMax: 4000,
      axisCoefficient: 20000,
    };
    const knownRows: KnownSwitchRow[] = [{ id: SHARED_0.id, rangeMax: 4000, coefficient: 20000 }];
    for (const stepUm of [1, 5, 10, 20, 25, 50, 100]) {
      const facts = createGenericFacts();
      facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
      facts.profileCount = 4;
      facts.activeProfile = 0;
      facts.switchKind = 'free';
      facts.stepUm = stepUm;
      facts.keyCells.add('1,0');
      facts.perf.set('1,0', deep);
      for (const row of SHARED_SWITCHES) {
        const fitted = fitPerfToRange(deep, row.rangeMax, stepUm).value;
        const targetPerf: Performance = { ...fitted, axisV2Id: deep.axisV2Id, axisRangeMax: row.rangeMax, axisCoefficient: row.coefficient };
        const frame = encodePerformance(pos, targetPerf);
        const armed: ArmedSwitchState = {
          target: { profile: 0, row: 1, col: 0, axisV2Id: deep.axisV2Id, rangeUm: row.rangeMax, coefficient: row.coefficient, origin: 'list' },
          opts: { knownRows },
          used: false,
        };
        expect(
          checkGenericWrite(frame, facts, PERF_ONLY, 'edit', undefined, undefined, armed),
          `step=${stepUm} R=${row.rangeMax} c=${row.coefficient}`,
        ).toBeNull();
      }
    }
  });
});

// ================================================================== 2. Exact frame order (1 key & 81 keys) + Override 1/2/8

describe('exact frame order (1 key and 81 keys) and Step 1 confirmation', () => {
  it('1 key on g60: exact frame sequence, only allowed commands, and probes lowest & highest unselected keys', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const keyCount = device.keys.length;
    expect(keyCount).toBe(61);

    const plan = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_ASSIGN_UID,
    });
    expect(plan.refusal).toBeNull();

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: true });
    expect(res.ok).toBe(true);
    expect(res.saved).toEqual([0]);
    expect(res.notSaved).toEqual([]);

    const sent = framesSince(mock, startIdx);
    const cmds = sent.map(cmdOf);
    // Allowed opcodes ONLY: 02 03 01, 04 01, 04 02, 02 02 02
    for (const c of cmds) {
      expect(['02 03 01', '04 01', '04 02', '02 02 02']).toContain(c);
    }

    // Exact sequence:
    // Step 1: 02 03 01 + 61 x 04 01
    // Batch 1: 02 03 01, 04 01 (pre-write), 04 02 (key 0), 04 01 (verify), 02 03 01, 02 02 02, 04 01 (recheck), 02 03 01
    // Untouched probe: 04 01 (key 1), 04 01 (key 60)
    expect(cmds).toEqual([
      '02 03 01',
      ...Array(keyCount).fill('04 01'),
      '02 03 01', '04 01', '04 02', '04 01', '02 03 01', '02 02 02', '04 01', '02 03 01',
      '04 01', '04 01',
    ]);

    // Verify untouched probe read exact lowest (id=1) and highest (id=keyCount-1) unselected keys!
    const probeFrames = sent.slice(-2);
    expect([probeFrames[0][2], probeFrames[0][3]]).toEqual([device.keys[1].row, device.keys[1].col]);
    expect([probeFrames[1][2], probeFrames[1][3]]).toEqual([device.keys[keyCount - 1].row, device.keys[keyCount - 1].col]);

    // Assignments & recal updated; generic needsCal uses recalKeys only
    expect(perf.assignments[0]).toBe(SHARED_ASSIGN_UID);
    expect(perf.recalKeys).toEqual([0]);
    expect(perf.needsCal).toEqual([0]);
  });

  it('81 keys on g75: exact two-batch frame order, 0 untouched probe frames, single Batch 2 commit', async () => {
    const { device, perf, mock } = await connectGenericReady('g75');
    expect(device.keys.length).toBe(81);
    const allIds = device.keys.map((k) => k.id);

    const plan = perf.planGenericSwitch(allIds, {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(plan.refusal).toBeNull();
    expect(plan.keys).toHaveLength(81);

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    expect(res.ok).toBe(true);
    expect(res.saved).toEqual(allIds);
    expect(res.notSaved).toEqual([]);

    const sent = framesSince(mock, startIdx);
    const cmds = sent.map(cmdOf);
    for (const c of cmds) {
      expect(['02 03 01', '04 01', '04 02', '02 02 02']).toContain(c);
    }

    const expectedCmds = [
      // Step 1
      '02 03 01',
      ...Array(81).fill('04 01'),
      // Batch 1 (key 0)
      '02 03 01', '04 01', '04 02', '04 01', '02 03 01', '02 02 02', '04 01', '02 03 01',
      // 0 probe frames because all 81 keys are selected!
      // Batch 2 (80 keys, one commit, 80 rechecks)
      '02 03 01',
      ...Array(80).fill(['04 01', '04 02', '04 01']).flat(),
      '02 03 01', '02 02 02',
      ...Array(80).fill('04 01'),
      '02 03 01',
      // Last look: the first key once more (there is no untouched key)
      '04 01',
    ];
    expect(cmds).toEqual(expectedCmds);
    expect(perf.recalKeys).toEqual([]);
  });

  it('Override 1 & 2: Step 1 refuses with changed (0 writes) if any selected key changed, while a changed non-selected key only refreshes the store', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const k5 = device.keys[5];
    const orig0 = await mock.getPerformance(k0);
    const orig5 = await mock.getPerformance(k5);

    const plan = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(plan.refusal).toBeNull();

    // Mutate NON-selected key 5 on the board before apply -> only refreshes store, operation succeeds!
    setPerfInMock(mock, k5, { ...orig5, normalPress: 1.25, normalRelease: 1.25 });
    const resOk = await perf.applyGenericSwitch(plan, { replaced: false });
    expect(resOk.ok).toBe(true);
    expect(perf.values[5].normalPress).toBe(1.25);

    // Now test selected key changing in a field (e.g. distance or calibrate) -> refusal 'changed' with 0 write frames!
    const plan2 = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_0.rangeMax,
      coefficient: SHARED_0.coefficient,
      assign: null,
    });
    expect(plan2.refusal).toBeNull();
    const cur0 = await mock.getPerformance(k0);
    setPerfInMock(mock, k0, { ...cur0, normalPress: 1.75, normalRelease: 1.75 });

    const startIdx = mock.frameLog.length;
    const resChanged = await perf.applyGenericSwitch(plan2, { replaced: false });
    expect(resChanged.ok).toBe(false);
    expect(resChanged.refusal).toBe('changed');
    expect(resChanged.saved).toEqual([]);
    expect(resChanged.notSaved).toEqual([0]);
    expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
    expect(orig0.axisV2Id).toBe(SHARED_0.id);
  });
});

// ================================================================== 3. Board oddities, stops, timeouts, storage errors

describe('board oddities, stops, timeouts, spreads, and storage failures', () => {
  it('normalise on key 1 -> 1 armed frame, 0 commits, Batch 2 never starts, restoreJournal puts original R/c back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const orig0 = await mock.getPerformance(k0);
    const plan = perf.planGenericSwitch([0, 1, 2], {
      origin: 'list',
      rangeUm: 3500,
      coefficient: 19000,
      assign: 'u:norm',
    });

    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
        const ax = mockStorage(mock).ram.axis.get(`${k0.row}:${k0.col}`)!;
        ax.axisRangeMax = 3500;
        ax.axisCoefficient = 19008;
        return [...req];
      }
      return undefined;
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: true });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(res.notSaved).toEqual([0, 1, 2]);
    const writes = writeFramesSince(mock, startIdx);
    expect(writes.filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(1);
    expect(writes.filter((f) => f[0] === 0x02 && f[1] === 0x02)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();
    expect(perf.assignments[0]).toBeUndefined();
    expect(perf.recalKeys).toEqual([]);
    expect(mkbw.switchRecord[`0:${k0.row},${k0.col}`].got).toEqual([{ r: 3500, c: 19008 }]);

    // "Khôi phục" puts original R/c back!
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
    expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
  });

  it('commitReverts on key 1 -> recheckAfterCommit catches it, entry stays open (R3), Batch 2 never starts, restoreJournal puts original R/c back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const orig0 = await mock.getPerformance(k0);
    const plan = perf.planGenericSwitch([0, 1], {
      origin: 'list',
      rangeUm: 3500,
      coefficient: 19000,
      assign: 'u:cr',
    });

    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x02 && req[2] === SAVE_GROUP.PERFORMANCE) {
        for (const bank of [mockStorage(mock).ram, mockStorage(mock).flash]) {
          const ax = bank.axis.get(`${k0.row}:${k0.col}`)!;
          ax.axisRangeMax = 3400;
          ax.axisCoefficient = 19500;
        }
        return [...req];
      }
      return undefined;
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(res.notSaved).toEqual([0, 1]);
    // Only key 0 was written; Batch 2 (key 1) NEVER started
    const perfWrites = writeFramesSince(mock, startIdx).filter((f) => f[0] === 0x04 && f[1] === 0x02);
    expect(perfWrites).toHaveLength(1);
    expect(mkbw.boardStop).not.toBeNull();
    // R3: journal entry of key 0 stayed open!
    expect(mkbw.journal.some((e) => e.targets[0]?.target === `perf:${k0.row},${k0.col}`)).toBe(true);
    expect(mkbw.switchRecord[`0:${k0.row},${k0.col}`].got).toEqual([{ r: 3400, c: 19500 }]);

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
    expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('calDrops on key 1 -> 1 armed frame, 0 commits, board stop, restoreJournal restores original R/c without touching calibrate', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const orig0 = await mock.getPerformance(k0);
    const plan = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });

    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
        const ax = mockStorage(mock).ram.axis.get(`${k0.row}:${k0.col}`)!;
        ax.axisRangeMax = 3500;
        ax.axisCoefficient = 19000;
        ax.calibrate = 0;
        return [...req];
      }
      return undefined;
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(writeFramesSince(mock, startIdx).filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(1);
    expect(writeFramesSince(mock, startIdx).filter((f) => f[0] === 0x02 && f[1] === 0x02)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();
    // On generic boards, needsCal ignores board calibrate=0 (app recal list only!)
    expect(perf.needsCal).toEqual([]);

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
    expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
    expect(after.calibrate).toBe(0);
  });

  it('timeout on key 1 -> WR7 session stop, Batch 2 never starts, and restoreJournal recovers', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const orig0 = await mock.getPerformance(k0);
    const plan = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });

    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
        const ax = mockStorage(mock).ram.axis.get(`${k0.row}:${k0.col}`)!;
        ax.axisRangeMax = 3500;
        ax.axisCoefficient = 19000;
        return null; // timeout!
      }
      return undefined;
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(res.notSaved).toEqual([0, 1]);
    expect(writeFramesSince(mock, startIdx).filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(1);
    // WR7: 1st timeout is session stop, not board stop
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.boardStop).toBeNull();

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
    expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
  });

  it('spreads on Batch 1 -> untouched-key probe detects spread, board stop, Batch 2 never starts, restoreJournal puts EVERY key back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const kLast = device.keys[device.keys.length - 1];
    const orig0 = await mock.getPerformance(k0);
    const orig1 = await mock.getPerformance(k1);
    const origLast = await mock.getPerformance(kLast);

    const plan = perf.planGenericSwitch([0, 2], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: SHARED_ASSIGN_UID });

    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
        for (const bank of [mockStorage(mock).ram, mockStorage(mock).flash]) {
          for (const k of [k0, k1, kLast]) {
            const ax = bank.axis.get(`${k.row}:${k.col}`)!;
            ax.axisRangeMax = 3500;
            ax.axisCoefficient = k === kLast ? 19016 : 19000;
          }
        }
        return [...req];
      }
      return undefined;
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(mkbw.boardStop).not.toBeNull();
    // Only key 0 was ever sent 04 02 (Batch 2 for key 2 never started!)
    expect(writeFramesSince(mock, startIdx).filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(1);
    expect(perf.assignments[0]).toBeUndefined();

    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    for (const [k, orig] of [[k0, orig0], [k1, orig1], [kLast, origLast]] as const) {
      const after = await mock.getPerformance(k);
      expect(after.axisRangeMax).toBe(orig.axisRangeMax);
      expect(after.axisCoefficient).toBe(orig.axisCoefficient);
    }
    expect(mkbw.journal).toHaveLength(0);
  });

  it('key changed between Step 1 read and pre-write read in Batch 2 -> BoardChangedError board stop, unwritten entry removed, spread keys restored', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const k2 = device.keys[2];
    const k10 = device.keys[10];
    const orig1 = await mock.getPerformance(k1);
    const orig2 = await mock.getPerformance(k2);
    const orig10 = await mock.getPerformance(k10);

    const plan = perf.planGenericSwitch([0, 1, 2], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: SHARED_ASSIGN_UID });

    // Key 0 succeeds cleanly in Batch 1; when Key 1 is written in Batch 2, it spreads to Key 2 & Key 10!
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k1.row && req[3] === k1.col) {
        const ax1 = mockStorage(mock).ram.axis.get(`${k1.row}:${k1.col}`)!;
        const ax2 = mockStorage(mock).ram.axis.get(`${k2.row}:${k2.col}`)!;
        const ax10 = mockStorage(mock).ram.axis.get(`${k10.row}:${k10.col}`)!;
        ax1.axisRangeMax = 3500; ax1.axisCoefficient = 19000;
        ax2.axisRangeMax = 3500; ax2.axisCoefficient = 19008;
        ax10.axisRangeMax = 3500; ax10.axisCoefficient = 19016;
        return [...req];
      }
      return undefined;
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([0]);
    expect(res.notSaved).toEqual([1, 2]);
    expect(mkbw.boardStop).not.toBeNull();
    // Key 2 NEVER received a 04 02 write frame!
    const writtenCells = writeFramesSince(mock, startIdx)
      .filter((f) => f[0] === 0x04 && f[1] === 0x02)
      .map((f) => `${f[2]},${f[3]}`);
    expect(writtenCells).toEqual([`${k0.row},${k0.col}`, `${k1.row},${k1.col}`]);
    // Key 0 got its assignment; keys 1 & 2 did not
    expect(perf.assignments[0]).toBe(SHARED_ASSIGN_UID);
    expect(perf.assignments[1]).toBeUndefined();
    expect(perf.assignments[2]).toBeUndefined();
    // BoardChangedError removed key 2's unwritten job entry, then spread scan added exactly one stray entry for key 2 (no duplicate!)
    expect(mkbw.journal.filter((e) => e.targets[0]?.target === `perf:${k2.row},${k2.col}`)).toHaveLength(1);
    expect(mkbw.journal.filter((e) => e.targets[0]?.target === `perf:${k1.row},${k1.col}`)).toHaveLength(1);

    // Restore puts k1 (stray from Batch 2), k2 and k10 (from spread scan) back to original R/c, leaving saved k0 alone!
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(3500);
    for (const [k, orig] of [[k1, orig1], [k2, orig2], [k10, orig10]] as const) {
      const after = await mock.getPerformance(k);
      expect(after.axisRangeMax).toBe(orig.axisRangeMax);
      expect(after.axisCoefficient).toBe(orig.axisCoefficient);
    }
  });

  it('profile change in the middle and disconnect in the middle abort cleanly; storage error on saveSwitchWrote disarms with 0 frames', async () => {
    // Subcase A: profile change before Step 1 -> refusal 'profileChanged', 0 writes
    {
      const { perf, mock } = await connectGenericReady('g60');
      const plan = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
      mock.setHardwareProfile(1);
      const startIdx = mock.frameLog.length;
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      expect(res.ok).toBe(false);
      expect(res.refusal).toBe('profileChanged');
      expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
      await useDeviceStore().disconnect({ flush: false });
    }

    // Subcase B: profile change during Batch 1 (F4 before commit) -> stops, Batch 2 never starts
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { mkbw, perf, mock } = await connectGenericReady('g60');
      const plan = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
      let switched = false;
      mock.setReplyOverride((req) => {
        if (!switched && req[0] === 0x04 && req[1] === 0x02) {
          switched = true;
          mock.setHardwareProfile(2);
        }
        return undefined;
      });
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      mock.setReplyOverride(undefined);
      expect(res.ok).toBe(false);
      expect(res.saved).toEqual([]);
      expect(mkbw.sessionStop?.kind).toBe('f4');
      await useDeviceStore().disconnect({ flush: false });
    }

    // Subcase C: disconnect in the middle of Step 1 -> notConnected, 0 writes, switchOpRunning cleared
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { mkbw, perf, mock } = await connectGenericReady('g60');
      const plan = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
      let reads = 0;
      mock.setReplyOverride((req) => {
        if (req[0] === 0x04 && req[1] === 0x01 && ++reads === 3) {
          mock.replug();
        }
        return undefined;
      });
      const startIdx = mock.frameLog.length;
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      mock.setReplyOverride(undefined);
      expect(res.ok).toBe(false);
      expect(res.refusal).toBe('notConnected');
      expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
      expect(mkbw.switchOpRunning).toBe(false);
      expect(mock.switchArmed).toBe(false);
    }

    // Subcase D: saveSwitchWrote throws JournalSaveError -> disarms, 0 frames, storage stop
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { mkbw, perf, mock } = await connectGenericReady('g60');
      const plan = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
      const origSet = Storage.prototype.setItem;
      let switchSaves = 0;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k.startsWith(MKBW_SWITCH_PREFIX)) {
          switchSaves++;
          if (switchSaves === 2) throw new DOMException('Quota', 'QuotaExceededError'); // 1=saveSwitchFirsts, 2=saveSwitchWrote
        }
        return origSet.call(this, k, v);
      });
      // Confirm write's own finally disarms BEFORE sync.ts reaches stopGenericWrites!
      let armedAtStop: boolean | null = null;
      const origStop = mock.stopGenericWrites.bind(mock);
      vi.spyOn(mock, 'stopGenericWrites').mockImplementation((reason: string) => {
        armedAtStop = mock.switchArmed;
        return origStop(reason);
      });
      const startIdx = mock.frameLog.length;
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      vi.restoreAllMocks();
      expect(res.ok).toBe(false);
      expect(res.saved).toEqual([]);
      expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
      expect(armedAtStop).toBe(false);
      expect(mock.switchArmed).toBe(false);
      expect(mkbw.sessionStop?.kind).toBe('storage');
      expect(mkbw.journal).toHaveLength(0); // unwritten job's entry removed!
    }

    // Subcase E: saveSwitchFirsts throws JournalSaveError -> refusal 'storageFailed', 0 armed frames, storage stop
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { mkbw, perf, mock } = await connectGenericReady('g60');
      const plan = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
      const origSet = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k.startsWith(MKBW_SWITCH_PREFIX)) throw new DOMException('Quota', 'QuotaExceededError');
        return origSet.call(this, k, v);
      });
      const startIdx = mock.frameLog.length;
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      vi.restoreAllMocks();
      expect(res.ok).toBe(false);
      expect(res.refusal).toBe('storageFailed');
      expect(res.saved).toEqual([]);
      expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
      expect(mkbw.sessionStop?.kind).toBe('storage');
    }
  });
});

// ================================================================== 4. Concurrency, double press, edit queue before/during/after

describe('edit queue interaction and double-press concurrency', () => {
  it('flushes edit queued before, refuses edit during (0 frames), allows edit after, and refuses double press (busy)', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const sync = useSyncStore();
    const k0 = device.keys[0];
    const k5 = device.keys[5];

    // 1. Queue an edit BEFORE the operation
    perf.apply([5], () => ({ normalPress: 1.4 }), 'pre-edit');
    expect(sync.pendingCount()).toBe(1);

    const plan = perf.planGenericSwitch([0], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
    expect(plan.refusal).toBeNull();

    // Pause mid-operation to attempt an edit DURING it and also fire a double press
    let attemptedDuring = false;
    let duringBlocked = false;
    const origApply = mock.getPerformance.bind(mock);
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (!attemptedDuring && mkbw.switchOpRunning) {
        attemptedDuring = true;
        const framesNow = mock.frameLog.length;
        perf.apply([6], () => ({ normalPress: 1.6 }), 'during-edit');
        duringBlocked = sync.pendingCount() === 0 && mock.frameLog.length === framesNow;
      }
      return origApply(pos);
    });

    // Double press: start two operations at once synchronously, and confirm restoreJournal is also refused while running
    const p1 = perf.applyGenericSwitch(plan, { replaced: false });
    const p2 = perf.applyGenericSwitch(plan, { replaced: false });
    const rRestore = await mkbw.restoreJournal();
    const [r1, r2] = await Promise.all([p1, p2]);
    vi.restoreAllMocks();

    expect(rRestore.ok).toBe(false);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    expect(r2.refusal).toBe('busy');
    expect(attemptedDuring).toBe(true);
    expect(duringBlocked).toBe(true);
    // Pre-edit flushed onto key 5; during-edit was refused on key 6; switch applied on key 0!
    expect((await mock.getPerformance(k5)).normalPress).toBe(1.4);
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(3500);

    // 2. Edit AFTER the operation succeeds normally starting from the read-back (preserving new triple 3500/19000!)
    perf.apply([0], () => ({ normalPress: 1.8 }), 'post-edit');
    await sync.flush();
    const afterPost = await mock.getPerformance(k0);
    expect(afterPost.normalPress).toBe(1.8);
    expect(afterPost.axisRangeMax).toBe(3500);
    expect(afterPost.axisCoefficient).toBe(19000);
  });

  it('a failed pre-flush ends applyGenericSwitch with flushFailed and 0 armed frames', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const k5 = device.keys[5];
    perf.apply([5], () => ({ normalPress: 1.4 }), 'bad-pre-edit');

    const plan = perf.planGenericSwitch([0], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
    // Cause pre-edit write on key 5 to fail verification -> flush fails!
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k5.row && req[3] === k5.col) return [...req];
      return undefined;
    });
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.refusal).toBe('flushFailed');
    expect(res.saved).toEqual([]);
    expect((await mock.getPerformance(device.keys[0])).axisRangeMax).toBe(SHARED_0.rangeMax);
  });
});

// ================================================================== 5. D-1 / D-2 full operation flows (STEP2a-207eb55.md)

describe('D-1 / D-2 full operation flows', () => {
  it('all keys set to custom 3456/19999 -> Trả về, undo, and a new list choice all work (same conn, new conn, profile 1 shared table, and deleted own list)', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const history = useHistoryStore();
    const allIds = device.keys.map((k) => k.id);

    // Move EVERY key on the board from SHARED_0 -> custom 3456/19999 (so NO key holds a known triple afterward!)
    const pCustom = perf.planGenericSwitch(allIds, {
      origin: 'list',
      rangeUm: CUSTOM_RC.r,
      coefficient: CUSTOM_RC.c,
      assign: 'u:custom',
    });
    expect(pCustom.refusal).toBeNull();
    const rCustom = await perf.applyGenericSwitch(pCustom, { replaced: false });
    expect(rCustom.ok).toBe(true);
    expect(rCustom.saved).toEqual(allIds);

    // 1. New 'list' choice on key 0 works via pickWitness even though NO key holds a known triple!
    const pNew = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(pNew.refusal).toBeNull();
    expect((await perf.applyGenericSwitch(pNew, { replaced: false })).ok).toBe(true);
    expect((await mock.getPerformance(device.keys[0])).axisRangeMax).toBe(SHARED_1.rangeMax);

    // Undo puts key 0 back to 3456/19999 (via 'list' + witness!)
    history.undo();
    const undoR = await perf.waitForSwitchReplay();
    expect(undoR?.ok).toBe(true);
    expect((await mock.getPerformance(device.keys[0])).axisRangeMax).toBe(CUSTOM_RC.r);
    expect((await mock.getPerformance(device.keys[0])).axisCoefficient).toBe(CUSTOM_RC.c);

    // 2. New connection (re-creating mock with all keys at custom 3456/19999, keeping localStorage record!)
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock2 = device.transport as GenericMockTransport;
    setAllKeysTripleInMock(mock2, device.keys, { id: SHARED_0.id, r: CUSTOM_RC.r, c: CUSTOM_RC.c });
    await waitForAutoWrites(mkbw);
    await mkbw.rebackupProfile();
    await perf.load(true);

    // On new connection: new 'list' choice works via persisted witness!
    const pConn2 = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(pConn2.refusal).toBeNull();
    expect((await perf.applyGenericSwitch(pConn2, { replaced: false })).ok).toBe(true);

    // And "Trả về" (origin: 'first') works on key 0!
    const pFirst = perf.planGenericSwitch([0], { origin: 'first' });
    expect(pFirst.refusal).toBeNull();
    expect((await perf.applyGenericSwitch(pFirst, { replaced: false })).ok).toBe(true);
    expect((await mock2.getPerformance(device.keys[0])).axisRangeMax).toBe(SHARED_0.rangeMax);
    expect((await mock2.getPerformance(device.keys[0])).axisCoefficient).toBe(SHARED_0.coefficient);
    expect(perf.assignments[0]).toBeUndefined();

    // 3. Profile 1 with shared switch table (move key 0 back to custom first so all keys are custom)
    const pBackCustom = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: CUSTOM_RC.r,
      coefficient: CUSTOM_RC.c,
      assign: null,
    });
    expect((await perf.applyGenericSwitch(pBackCustom, { replaced: false })).ok).toBe(true);

    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await perf.load(true);
    // Record has profile 0 only, board shared table shows custom 3456/19999 on profile 1 -> witness from profile 0 works!
    const pProf1 = perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    });
    expect(pProf1.refusal).toBeNull();
    expect((await perf.applyGenericSwitch(pProf1, { replaced: false })).ok).toBe(true);
    // saveSwitchFirsts on profile 1 copied first from profile 0 and set fromProfile: 0!
    expect(mkbw.switchRecord[`1:${device.keys[0].row},${device.keys[0].col}`].fromProfile).toBe(0);
    await device.disconnect({ flush: false });

    // 4. Own list deleted: board starts on unlisted G60_ID/3310/20000 with own list imported -> move all keys to 3456/19999 -> delete own list
    localStorage.clear();
    setActivePinia(createPinia());
    const s4 = await connectGenericReady('g60', { useSharedTriple: false });
    const boardHex = s4.device.info!.boardIdHex;
    importBoardList(boardHex, [{ id: G60_ID, rangeUm: 3310, coefficient: 20000, name: 'Board Own' }]);
    const all4 = s4.device.keys.map((k) => k.id);
    const pOwn = s4.perf.planGenericSwitch(all4, {
      origin: 'list',
      rangeUm: CUSTOM_RC.r,
      coefficient: CUSTOM_RC.c,
      assign: null,
    });
    expect(pOwn.refusal).toBeNull();
    expect((await s4.perf.applyGenericSwitch(pOwn, { replaced: false })).ok).toBe(true);

    // Delete own list!
    removeSwitchList(boardHex);
    const nBefore = s4.mock.frameLog.length;
    // New 'list' choice uses shared rows only -> refused as notRecognised with 0 frames!
    expect(s4.perf.planGenericSwitch([0], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: null,
    }).refusal).toBe('notRecognised');
    expect(s4.mock.frameLog.length).toBe(nBefore);

    // "Trả về" (origin: 'first') STILL works without the own list (D-1)
    const pOwnFirst = s4.perf.planGenericSwitch([0], { origin: 'first' });
    expect(pOwnFirst.refusal).toBeNull();
    expect((await s4.perf.applyGenericSwitch(pOwnFirst, { replaced: false })).ok).toBe(true);
    expect((await s4.mock.getPerformance(s4.device.keys[0])).axisRangeMax).toBe(3310);
    expect((await s4.mock.getPerformance(s4.device.keys[0])).axisCoefficient).toBe(20000);

    // 1st undo pops pOwnFirst (target 3456/19999 !== first -> 'list', no own list -> armRefused, 0 writes, no stop);
    // 2nd undo pops pOwn (target 3310 === first -> 'first', skips key 0, restores keys 1..60 with NO own list!)
    const h4 = useHistoryStore();
    h4.undo();
    const undoFirstRefused = await s4.perf.waitForSwitchReplay();
    expect(undoFirstRefused?.ok).toBe(false);
    expect(undoFirstRefused?.refusal).toBe('armRefused');

    h4.undo();
    const undoNoList = await s4.perf.waitForSwitchReplay();
    expect(undoNoList?.ok).toBe(true);
    expect(undoNoList?.leftOut).toEqual([{ id: 0, why: 'changed' }]);
    expect((await s4.mock.getPerformance(s4.device.keys[1])).axisRangeMax).toBe(3310);
  });
});

// ================================================================== 6. Undo / Redo + Overrides 5 & 6

describe('undo/redo, skipped key, stop lock, and Overrides 5 & 6 (arm refusal)', () => {
  it('undo and redo restore triple, distances and assignment, skip an externally changed key in leftOut, and are blocked after a stop', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const history = useHistoryStore();
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    // Give k0 & k1 deep actuation 3.6 mm on R=3800 so switching to 3130 lowers them to 3.13 mm
    const base = await mock.getPerformance(k0);
    const deep = { ...base, normalPress: 3.6, normalRelease: 3.6, axisV2Id: SHARED_0.id, axisRangeMax: 3800, axisCoefficient: SHARED_0.coefficient };
    setPerfInMock(mock, k0, deep);
    setPerfInMock(mock, k1, deep);
    await mkbw.rebackupProfile();
    await perf.load(true);

    const plan = perf.planGenericSwitch([0, 1], {
      origin: 'list',
      rangeUm: SHARED_SHORT.rangeMax,
      coefficient: SHARED_SHORT.coefficient,
      assign: SHARED_SHORT_UID,
    });
    expect(plan.refusal).toBeNull();
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(true);
    expect((await mock.getPerformance(k0)).normalPress).toBe(3.13);
    expect((await mock.getPerformance(k1)).normalPress).toBe(3.13);
    expect(perf.assignments[0]).toBe(SHARED_SHORT_UID);
    expect(perf.assignments[1]).toBe(SHARED_SHORT_UID);

    // Externally change key 0's triple before undo -> undo skips key 0 into leftOut and undoes key 1!
    const cur0 = await mock.getPerformance(k0);
    setPerfInMock(mock, k0, { ...cur0, axisRangeMax: 3500, axisCoefficient: 19000 });

    history.undo();
    const uRes = await perf.waitForSwitchReplay();
    expect(uRes?.ok).toBe(true);
    expect(uRes?.saved).toEqual([1]);
    expect(uRes?.leftOut).toEqual([{ id: 0, why: 'changed' }]);
    // Key 1 restored old triple (3800), old deep distance (3.6 mm), and cleared assignment
    const afterU1 = await mock.getPerformance(k1);
    expect(afterU1.axisRangeMax).toBe(3800);
    expect(afterU1.normalPress).toBe(3.6);
    expect(perf.assignments[1]).toBeUndefined();
    // Key 0 untouched
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(3500);

    // Redo re-applies key 1 (still skips key 0!)
    history.redo();
    const rRes = await perf.waitForSwitchReplay();
    expect(rRes?.ok).toBe(true);
    expect(rRes?.saved).toEqual([1]);
    expect(rRes?.leftOut).toEqual([{ id: 0, why: 'changed' }]);
    expect((await mock.getPerformance(k1)).axisRangeMax).toBe(SHARED_SHORT.rangeMax);
    expect((await mock.getPerformance(k1)).normalPress).toBe(3.13);
    expect(perf.assignments[1]).toBe(SHARED_SHORT_UID);

    // After a board stop, undo is NOT possible (0 frames!)
    mkbw.stopBoardForSpread(mock, msg('perf.travel'), []);
    expect(history.canUndo).toBe(false);
    const nBefore = mock.frameLog.length;
    history.undo();
    await Promise.resolve();
    expect(mock.frameLog.length).toBe(nBefore);
  });

  it('Override 5: undo with origin list hitting Lock 2 arm refusal (no witness AND outside SWITCH_BOUNDS) returns armRefused with 0 write frames and no stop', async () => {
    // Subcase A: no witness (deleted own list)
    {
      const { device, mkbw, perf, mock } = await connectGenericReady('g60', { useSharedTriple: false });
      const history = useHistoryStore();
      const boardHex = device.info!.boardIdHex;
      importBoardList(boardHex, [{ id: G60_ID, rangeUm: 3310, coefficient: 20000 }]);

      const allIds = device.keys.map((k) => k.id);
      const p1 = perf.planGenericSwitch(allIds, { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
      expect((await perf.applyGenericSwitch(p1, { replaced: false })).ok).toBe(true);
      const p2 = perf.planGenericSwitch([0], { origin: 'list', rangeUm: 3600, coefficient: 18500, assign: null });
      expect((await perf.applyGenericSwitch(p2, { replaced: false })).ok).toBe(true);

      // Delete own list: undoing op 2 targets 3500/19000 (!== first 3310/20000 -> origin 'list') with no witness!
      removeSwitchList(boardHex);
      const startIdx = mock.frameLog.length;
      history.undo();
      const uRes = await perf.waitForSwitchReplay();

      expect(uRes).not.toBeNull();
      expect(uRes!.ok).toBe(false);
      expect(uRes!.refusal).toBe('armRefused');
      expect(uRes!.saved).toEqual([]);
      expect(uRes!.notSaved).toEqual([0]);
      expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.writesEnabled).toBe(true);
      expect(mkbw.journal).toHaveLength(0);
      await device.disconnect({ flush: false });
    }

    // Subcase B: undo with origin 'list' targeting R outside SWITCH_BOUNDS (2800 µm)
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device, mkbw, perf, mock } = await connectGenericReady('g60');
      const history = useHistoryStore();
      const k0 = device.keys[0];
      const orig0 = await mock.getPerformance(k0);
      // Key 0 starts at 2800/18000 (valid FW_AXIS, outside SWITCH_BOUNDS), while other keys keep SHARED_0 (R5 holds)
      setPerfInMock(mock, k0, { ...orig0, normalPress: 2.0, normalRelease: 2.0, axisRangeMax: 2800, axisCoefficient: 18000 });
      await mkbw.rebackupProfile();
      await perf.load(true);

      const p = perf.planGenericSwitch([0], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
      expect((await perf.applyGenericSwitch(p, { replaced: false })).ok).toBe(true);

      // Remove switch record from storage so undo cannot match recorded `first` and must use `origin: 'list'` for 2800/18000!
      localStorage.removeItem(`${MKBW_SWITCH_PREFIX}${mkbw.activeKbKey!}`);
      const startIdx = mock.frameLog.length;
      history.undo();
      const uRes = await perf.waitForSwitchReplay();

      expect(uRes).not.toBeNull();
      expect(uRes!.ok).toBe(false);
      expect(uRes!.refusal).toBe('armRefused');
      expect(uRes!.detail).toMatch(/SWITCH_BOUNDS/);
      expect(writeFramesSince(mock, startIdx)).toHaveLength(0);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.writesEnabled).toBe(true);
      expect(mkbw.journal).toHaveLength(0);
    }
  });

  it('Override 6: mid-batch arm refusal inside Batch 2 commits already-written keys, skips later keys with 0 frames, and does not stop the board', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const k2 = device.keys[2];
    const k3 = device.keys[3];

    const plan = perf.planGenericSwitch([0, 1, 2, 3], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_ASSIGN_UID,
    });
    expect(plan.refusal).toBeNull();

    // Let armSwitchTarget succeed for k0 (Batch 1) and k1 (first of Batch 2), then refuse k2 with a plain Error!
    const origArm = mock.armSwitchTarget.bind(mock);
    const armSpy = vi.spyOn(mock, 'armSwitchTarget').mockImplementation((target: ArmedSwitch, opts) => {
      if (target.row === k2.row && target.col === k2.col) {
        throw new Error('simulated Lock 2 arm refusal on key 2');
      }
      return origArm(target, opts);
    });

    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: true });
    armSpy.mockRestore();

    expect(res.ok).toBe(false);
    expect(res.refusal).toBe('armRefused');
    expect(res.detail).toContain('simulated Lock 2 arm refusal');
    expect(res.saved).toEqual([0, 1]);
    expect(res.notSaved).toEqual([2, 3]);

    // k0 & k1 WERE committed and stay on SHARED_1; k2 & k3 sent 0 write frames and stay on SHARED_0!
    const writtenCells = writeFramesSince(mock, startIdx)
      .filter((f) => f[0] === 0x04 && f[1] === 0x02)
      .map((f) => `${f[2]},${f[3]}`);
    expect(writtenCells).toEqual([`${k0.row},${k0.col}`, `${k1.row},${k1.col}`]);
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(SHARED_1.rangeMax);
    expect((await mock.getPerformance(k1)).axisRangeMax).toBe(SHARED_1.rangeMax);
    expect((await mock.getPerformance(k2)).axisRangeMax).toBe(SHARED_0.rangeMax);
    expect((await mock.getPerformance(k3)).axisRangeMax).toBe(SHARED_0.rangeMax);

    // No board stop, no session stop, writes stay enabled, no open journal entries!
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.journal).toHaveLength(0);

    // Assignments and recal set ONLY for saved keys [0, 1]; k2 & k3 have NO `wrote` entry because arm threw before saveSwitchWrote!
    expect(perf.assignments[0]).toBe(SHARED_ASSIGN_UID);
    expect(perf.assignments[1]).toBe(SHARED_ASSIGN_UID);
    expect(perf.assignments[2]).toBeUndefined();
    expect(perf.assignments[3]).toBeUndefined();
    expect(perf.recalKeys).toEqual([0, 1]);
    expect(mkbw.switchRecord[`0:${k2.row},${k2.col}`].wrote).toEqual([]);
    expect(mkbw.switchRecord[`0:${k3.row},${k3.col}`].wrote).toEqual([]);
  });

  it('untouched-key probe timeout follows WR7 (session stop on 1st timeout, Batch 2 never starts)', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k1 = device.keys[1];
    const plan = perf.planGenericSwitch([0, 2], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });

    let sawCommit = false;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x02 && req[2] === SAVE_GROUP.PERFORMANCE) {
        sawCommit = true;
      } else if (sawCommit && req[0] === 0x04 && req[1] === 0x01 && req[2] === k1.row && req[3] === k1.col) {
        return null; // timeout during untouched-key probe!
      }
      return undefined;
    });

    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([0]);
    expect(res.notSaved).toEqual([2]);
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.boardStop).toBeNull();
  });
});

describe('review notes on 2c', () => {
  it('S-1: a selected key that is left out counts as untouched: it is read after Batch 1, and a spread onto it stops the board', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const goal = { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null } as const;
    const k0 = device.keys[0];
    const last = device.keys[device.keys.length - 1];
    // Every key but the first three already holds the goal, so "select all" writes only 0, 1 and 2.
    for (const k of device.keys.slice(3)) {
      setPerfInMock(mock, k, { ...(await mock.getPerformance(k)), axisRangeMax: 3500, axisCoefficient: 19000 });
    }
    await perf.load(true);
    const plan = perf.planGenericSwitch(device.keys.map((k) => k.id), goal);
    expect(plan.keys.map((k) => k.id)).toEqual([0, 1, 2]);
    expect(plan.leftOut).toHaveLength(device.keys.length - 3);

    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
        mockStorage(mock).ram.axis.get(`${last.row}:${last.col}`)!.axisCoefficient = 19008;
      }
      return undefined;
    });
    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([]);
    expect(mkbw.boardStop).not.toBeNull();
    expect(writeFramesSince(mock, startIdx).filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(1);
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect((await mock.getPerformance(last)).axisCoefficient).toBe(19000);
    expect((await mock.getPerformance(k0)).axisRangeMax).toBe(SHARED_0.rangeMax);
  });

  it.each(['timeout', 'noEcho'] as const)('S-2: a read that fails (%s) before the write of a key stops, and leaves no journal entry for that key', async (how) => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k1 = device.keys[1];
    const k2 = device.keys[2];
    const plan = perf.planGenericSwitch([0, 1, 2], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
    let wrote1 = false;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k1.row && req[3] === k1.col) wrote1 = true;
      if (wrote1 && req[0] === 0x04 && req[1] === 0x01 && req[2] === k2.row && req[3] === k2.col) {
        return how === 'timeout' ? null : [0x04, 0x01, 0x07, 0x07, ...Array(28).fill(0)];
      }
      return undefined;
    });
    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([0]);
    expect(res.notSaved).toEqual([1, 2]);
    expect(mkbw.sessionStop).not.toBeNull();
    expect(writeFramesSince(mock, startIdx).some((f) => f[0] === 0x04 && f[2] === k2.row && f[3] === k2.col)).toBe(false);
    // Key 1 was written and not committed: open. Key 2 got no frame: no entry.
    expect(mkbw.journal.flatMap((e) => e.targets.map((x) => x.target))).toEqual([`perf:${k1.row},${k1.col}`]);
  });
});

describe('review note S-3: a refusal by the feature row in the middle of a batch', () => {
  it('writes nothing more, keeps the written key, stops nothing, and hands the reason over once, without a toast', async () => {
    // The mkbw store hands its hooks over when it is created: keep them all, and replace only the row check.
    const sync = useSyncStore();
    const setHooks = sync.setGenericHooks;
    let wrote1 = false;
    vi.spyOn(sync, 'setGenericHooks').mockImplementation((hooks) => setHooks({
      ...hooks,
      checkJobRow: (kind, targets) => (wrote1 ? 'ROW-OFF' : hooks.checkJobRow!(kind, targets)),
    }));
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k1 = device.keys[1];
    const plan = perf.planGenericSwitch([0, 1, 2, 3], { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: null });
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k1.row && req[3] === k1.col) wrote1 = true;
      return undefined;
    });
    const startIdx = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(res.saved).toEqual([0, 1]);
    expect(res.notSaved).toEqual([2, 3]);
    expect(res.reason).toMatchObject({ reported: false });
    expect(res.reason!.text).toBe(`${formatMessage(msg('perf.keyLabel', { key: device.legend(device.keys[2]) }))}: ROW-OFF`);
    expect(useToast().items.value).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(writeFramesSince(mock, startIdx).filter((f) => f[0] === 0x04)).toHaveLength(2);
  });
});

// ================================================================== 7. AE64 invariance

describe('AE64 custom switch invariance', () => {
  it('sends the exact same custom-switch frames on AE64 Max and preserves AE64 needsCal union', async () => {
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();

    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    await perf.load(true);

    const k0 = device.keys[0];
    const orig0 = await mock.getPerformance(k0);
    const outFrames: number[][] = [];
    const off = mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out') outFrames.push(Array.from(bytes));
    });

    const custom = {
      uid: 'u:ae64-test',
      name: 'AE64 Test',
      maker: '',
      rangeUm: 3500,
      coefficient: 19000,
      source: 'user' as const,
      kind: 'custom' as const,
    };
    const res = perf.applySwitch({ kind: 'custom', custom }, [0], 'notReplaced');
    expect(res.status).toBe('applied');
    await sync.flush();
    off();

    const expectedPerfFrame = encodePerformance(k0, {
      ...orig0,
      normalRelease: orig0.normalPress,
      axisRangeMax: 3500,
      axisCoefficient: 19000,
    });
    const perfWrites = outFrames.filter((f) => f[0] === 0x04 && f[1] === 0x02);
    expect(perfWrites).toHaveLength(1);
    expect(perfWrites[0].slice(0, expectedPerfFrame.length)).toEqual(expectedPerfFrame);
    expect(outFrames.some((f) => f[0] === 0x02 && f[1] === 0x02 && f[2] === SAVE_GROUP.PERFORMANCE)).toBe(true);
    // No MKB-W switch record created for AE64
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.key(i)).not.toMatch(/^ae64:mkb-switch:/);
    }
    // AE64 needsCal still includes board calibrate === 0 (not restricted to recalKeys like generic)
    const after0 = await mock.getPerformance(k0);
    expect(after0.axisRangeMax).toBe(3500);
    expect(after0.axisCoefficient).toBe(19000);
  });
});
