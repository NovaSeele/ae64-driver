// SWL-2 step 2b — restore door for open switch jobs (`buildPlanB`, `fitRestoreSource`, `buildRestoreSource`,
// `compareAfterRestore`, and end-to-end generic mock restore under normalise, commitReverts, calDrops, spreads, timeout).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { fitRestoreSource } from '../src/lib/genericFit';
import {
  buildPlanB, buildRestoreSource, compareAfterRestore,
} from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import { SWITCH_RECORD_SCHEMA } from '../src/lib/switchRecord';
import type { SwitchRecordFile } from '../src/lib/switchRecord';
import { GenericMockTransport, SAVE_GROUP, TransportTimeoutError } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { encodePerformance, le16 } from '../src/protocol/codec';
import { writeAddressOf } from '../src/protocol/genericWrite';
import type { KnownSwitchRow, SwitchTargetTriple } from '../src/protocol/genericWrite';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_RECORD_PREFIX, MKBW_SWITCH_PREFIX, useMkbwStore,
} from '../src/stores/mkbw';
import type { MkbwJournalEntry, MkbwRecord } from '../src/stores/mkbw';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

const G60_ID = 0x3001;
const G60_KNOWN_ROW: KnownSwitchRow = { id: G60_ID, rangeMax: 3310, coefficient: 20000 };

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

function samplePerf(overrides: Partial<Performance> = {}): Performance {
  return {
    mode: 1,
    normalPress: 2.0,
    normalRelease: 2.0,
    rtFirstTouch: 1.0,
    rtPress: 0.5,
    rtRelease: 0.5,
    pressDeadStroke: 0.1,
    releaseDeadStroke: 0.1,
    axis: 0,
    calibrate: 1,
    axisV2Id: G60_ID,
    axisRangeMax: 3310,
    axisCoefficient: 20000,
    ...overrides,
  };
}

function makeProfileData(overrides: Partial<RestoreProfileData> = {}): RestoreProfileData {
  return {
    profile: 0,
    select: null,
    profileNames: new Map(),
    lightBase: new Map(),
    palette: new Map(),
    ledPages: new Map(),
    keymap: new Map(),
    perf: new Map(),
    advanced: new Map(),
    rgbSleep: null,
    ...overrides,
  };
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await waitForAutoWrites(mkbw);
  clearToasts();
  return { device, mkbw, mock };
}

async function sendArmedPerfWrite(
  mock: GenericMockTransport,
  pos: KeyPos,
  targetPerf: Performance,
  origin: 'list' | 'first' = 'list',
): Promise<void> {
  mock.armSwitchTarget(
    {
      profile: 0,
      row: pos.row,
      col: pos.col,
      axisV2Id: targetPerf.axisV2Id,
      rangeUm: targetPerf.axisRangeMax,
      coefficient: targetPerf.axisCoefficient,
      origin,
    },
    { knownRows: [G60_KNOWN_ROW] },
  );
  mock.setGenericBeforeSend(() => {});
  try {
    await mock.setPerformance(pos, targetPerf);
  } finally {
    mock.setGenericBeforeSend(null);
  }
}

function seedStrayPerfJournal(kbKey: string, entries: Array<{ id: string; profile: number; pos: KeyPos; before: Performance }>): void {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  const rec: MkbwRecord = raw
    ? (JSON.parse(raw) as MkbwRecord)
    : {
        v: 1,
        rulesVersion: 1,
        optIn: { at: '2026-12-23T00:00:00.000Z', build: '0.5.0' },
        stop: null,
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: {},
        noserialOpen: {},
      };
  const next: MkbwJournalEntry[] = entries.map(({ id, profile, pos, before }) => ({
    id,
    profile,
    kind: 'perf',
    applied: 'onCommit',
    targets: [{ target: `perf:${pos.row},${pos.col}`, before: { ...before } }],
    state: 'stray',
  }));
  rec.journal = [...rec.journal, ...next];
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
}

function outgoingFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => [...e.req]);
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

// ================================================================== 1. Pure restore helpers

describe('pure switch restore door helpers', () => {
  it('buildPlanB writes before R/c for switchTriples even when all 7 distances and mode are already equal', () => {
    const before = samplePerf({ axisV2Id: G60_ID, axisRangeMax: 3310, axisCoefficient: 20000, axis: 0, calibrate: 1 });
    const reread = samplePerf({ axisV2Id: G60_ID, axisRangeMax: 3500, axisCoefficient: 19000, axis: 2, calibrate: 0 });
    const source = makeProfileData({ perf: new Map([['1,0', before]]) });
    const read = makeProfileData({ perf: new Map([['1,0', reread]]) });
    const triples = new Map<string, SwitchTargetTriple>([
      ['1,0', { axisV2Id: G60_ID, rangeUm: 3310, coefficient: 20000 }],
    ]);

    // Without switchTriples: distances + mode are equal -> 0 jobs (or verifyOnly when forced)
    expect(buildPlanB(source, read)).toHaveLength(0);
    const forcedWithoutDoor = buildPlanB(source, read, { forceTargets: new Set(['perf:1,0']) });
    expect(forcedWithoutDoor).toHaveLength(1);
    expect(forcedWithoutDoor[0].verifyOnly).toBe(true);

    // With switchTriples: emits a real write job restoring R/c while preserving reread's axis, calibrate, and axisV2Id
    const jobs = buildPlanB(source, read, { switchTriples: triples });
    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    expect(job.kind).toBe('perf');
    expect(job.verifyOnly).toBeUndefined();
    expect(job.payloads).toHaveLength(1);
    if (job.kind === 'perf') {
      expect(job.value.axisRangeMax).toBe(3310);
      expect(job.value.axisCoefficient).toBe(20000);
      expect(job.value.axisV2Id).toBe(G60_ID);
      expect(job.value.axis).toBe(2);
      expect(job.value.calibrate).toBe(0);
    }

    // Mismatched axisV2Id in switchTriples is ignored (does not open the door)
    const wrongIdTriples = new Map<string, SwitchTargetTriple>([
      ['1,0', { axisV2Id: G60_ID + 1, rangeUm: 3310, coefficient: 20000 }],
    ]);
    expect(buildPlanB(source, read, { switchTriples: wrongIdTriples })).toHaveLength(0);
  });

  it('fitRestoreSource uses the R being restored for perf cells in switchTriples while advanced still fits to present R', () => {
    const before = samplePerf({
      normalPress: 3.6,
      normalRelease: 3.6,
      rtFirstTouch: 3.2,
      axisV2Id: G60_ID,
      axisRangeMax: 3800,
      axisCoefficient: 20000,
    });
    const present = samplePerf({
      normalPress: 3.13,
      normalRelease: 3.13,
      rtFirstTouch: 3.13,
      axisV2Id: G60_ID,
      axisRangeMax: 3130,
      axisCoefficient: 19000,
    });
    const source = makeProfileData({
      perf: new Map([['1,0', before]]),
      advanced: new Map([
        ['1,0', { mode: 1, row: 1, col: 0, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [0, 0, 0, 0], deadzones: [3.3, 0.2] }],
      ]),
    });
    const perfNow = new Map([['1,0', present]]);
    const triples = new Map<string, SwitchTargetTriple>([
      ['1,0', { axisV2Id: G60_ID, rangeUm: 3800, coefficient: 20000 }],
    ]);

    // Without switchTriples: perf lowers to present 3.13 mm and DKS lowers to 3.1 mm
    const noDoor = fitRestoreSource(source, perfNow, 10);
    expect(noDoor.source.perf.get('1,0')!.normalPress).toBe(3.13);
    expect(noDoor.lowered.has('1,0')).toBe(true);

    // With switchTriples: perf stays at 3.6 mm (fits restored R=3800), while DKS still lowers to 3.1 mm (present R=3130)
    const withDoor = fitRestoreSource(source, perfNow, 10, { switchTriples: triples });
    expect(withDoor.source.perf.get('1,0')!.normalPress).toBe(3.6);
    expect(withDoor.source.perf.get('1,0')!.rtFirstTouch).toBe(3.2);
    const advAfter = withDoor.source.advanced.get('1,0')!;
    expect(advAfter.type === 'DKS' && advAfter.deadzones[0]).toBe(3.1);

    // Perf-only source with switchTriples lowers nothing
    const perfOnly = fitRestoreSource(makeProfileData({ perf: new Map([['1,0', before]]) }), perfNow, 10, { switchTriples: triples });
    expect(perfOnly.lowered.size).toBe(0);
    expect(perfOnly.source.perf.get('1,0')!.normalPress).toBe(3.6);

    // Even when perf tuning already equals present, a value above the R being restored still lowers when R/c will be written
    const overRestored = samplePerf({ normalPress: 3.9, normalRelease: 3.9, axisV2Id: G60_ID, axisRangeMax: 3500, axisCoefficient: 20000 });
    const presentSameTuning = samplePerf({ normalPress: 3.9, normalRelease: 3.9, axisV2Id: G60_ID, axisRangeMax: 4000, axisCoefficient: 19000 });
    const fitOver = fitRestoreSource(
      makeProfileData({ perf: new Map([['1,0', overRestored]]) }),
      new Map([['1,0', presentSameTuning]]),
      10,
      { switchTriples: new Map([['1,0', { axisV2Id: G60_ID, rangeUm: 3500, coefficient: 20000 }]]) },
    );
    expect(fitOver.lowered.has('1,0')).toBe(true);
    expect(fitOver.source.perf.get('1,0')!.normalPress).toBe(3.5);
  });

  it('buildRestoreSource copies switchBefore defensively and omits it when empty/absent', () => {
    const src = makeProfileData({ perf: new Map([['1,0', samplePerf()]]) });
    expect(buildRestoreSource(src).switchBefore).toBeUndefined();
    expect(buildRestoreSource(src, new Map()).switchBefore).toBeUndefined();

    const triple = { axisV2Id: G60_ID, rangeUm: 3310, coefficient: 20000 };
    const map = new Map<string, SwitchTargetTriple>([['1,0', triple]]);
    const rs = buildRestoreSource(src, map);
    expect(rs.switchBefore?.get('1,0')).toEqual(triple);
    triple.rangeUm = 4000;
    map.clear();
    expect(rs.switchBefore?.get('1,0')).toEqual({ axisV2Id: G60_ID, rangeUm: 3310, coefficient: 20000 });
  });

  it('compareAfterRestore checks triple === before for switchTriples (allowing calDrops) and keeps today rule for all other cells', () => {
    const srcPerf = samplePerf({ axisV2Id: G60_ID, axisRangeMax: 3310, axisCoefficient: 20000, calibrate: 1 });
    const prePerf = samplePerf({ axisV2Id: G60_ID, axisRangeMax: 3500, axisCoefficient: 19000, calibrate: 0 });
    const triples = new Map<string, SwitchTargetTriple>([
      ['1,0', { axisV2Id: G60_ID, rangeUm: 3310, coefficient: 20000 }],
    ]);

    const source = makeProfileData({ perf: new Map([['1,0', srcPerf]]) });
    const before = makeProfileData({ perf: new Map([['1,0', prePerf]]) });

    // Restored triple with pre-restore calibrate=0 (calDrops): differs === 0, sensorDiffers === true, switchDiffers === 0
    const afterOk = makeProfileData({ perf: new Map([['1,0', { ...srcPerf, calibrate: 0 }]]) });
    expect(compareAfterRestore(source, before, afterOk, triples)).toEqual({
      differs: 0,
      axisDiffers: false,
      sensorDiffers: true,
      switchDiffers: 0,
    });

    // Triple failed to restore (stayed at 3500/19000): differs === 1
    const afterWrongTriple = makeProfileData({ perf: new Map([['1,0', prePerf]]) });
    expect(compareAfterRestore(source, before, afterWrongTriple, triples).differs).toBe(1);

    // Calibrate changed DURING restore (1 -> 0): differs === 1
    const beforeCal1 = makeProfileData({ perf: new Map([['1,0', { ...prePerf, calibrate: 1 }]]) });
    expect(compareAfterRestore(source, beforeCal1, afterOk, triples).differs).toBe(1);

    // Cell NOT in switchTriples: present R/c and calibrate both differ from source and stay equal to pre-restore read -> differs === 0, sensorDiffers === true, switchDiffers === 1
    expect(compareAfterRestore(source, before, afterWrongTriple)).toEqual({
      differs: 0,
      axisDiffers: false,
      sensorDiffers: true,
      switchDiffers: 1,
    });
  });
});

// ================================================================== 2. End-to-end generic mock restore tests

describe('end-to-end switch restore via useMkbwStore', () => {
  it('normalise: armed write normalised to 3500/19008 -> restoreJournal puts original R/c back', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const orig0 = await mock.getPerformance(k0);

    mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
    mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });

    // Simulate a board that normalises 3500/19000 -> 3500/19008 on an armed 04 02 write
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
        const ax = mockStorage(mock).ram.axis.get(`${k0.row}:${k0.col}`)!;
        ax.axisRangeMax = 3500;
        ax.axisCoefficient = 19008;
        return [...req];
      }
      return undefined;
    });
    await sendArmedPerfWrite(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
    mock.setReplyOverride(undefined);

    const readBack = await mock.getPerformance(k0);
    expect(readBack.axisRangeMax).toBe(3500);
    expect(readBack.axisCoefficient).toBe(19008);
    mkbw.saveSwitchGot(0, cell0, { r: readBack.axisRangeMax, c: readBack.axisCoefficient });
    seedStrayPerfJournal(kbKey, [{ id: 'c1:1', profile: 0, pos: k0, before: orig0 }]);

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
    expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
    expect(after.axisV2Id).toBe(orig0.axisV2Id);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('commitReverts: commit changes R/c to 3400/19500 -> restoreJournal puts original R/c back', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const orig0 = await mock.getPerformance(k0);

    mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
    mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });

    // Armed write applies 3500/19000; read-back passes; then commit 02 02 02 mutates RAM+flash to 3400/19500
    const targetPerf: Performance = { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 };
    await sendArmedPerfWrite(mock, k0, targetPerf);
    await mock.getPerformance(k0);
    mock.ackReadBack(writeAddressOf(encodePerformance(k0, targetPerf))!);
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
    await mock.commit(SAVE_GROUP.PERFORMANCE);
    mock.setReplyOverride(undefined);

    const afterCommit = await mock.getPerformance(k0);
    expect(afterCommit.axisRangeMax).toBe(3400);
    expect(afterCommit.axisCoefficient).toBe(19500);
    mkbw.saveSwitchGot(0, cell0, { r: afterCommit.axisRangeMax, c: afterCommit.axisCoefficient });
    seedStrayPerfJournal(kbKey, [{ id: 'c2:1', profile: 0, pos: k0, before: orig0 }]);

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
    expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('calDrops: armed write applies 3500/19000 and drops calibrate 1->0 -> restoreJournal restores original R/c without touching calibrate', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const orig0 = await mock.getPerformance(k0);
    expect(orig0.calibrate).toBe(1);

    mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
    mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });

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
    await sendArmedPerfWrite(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
    mock.setReplyOverride(undefined);

    const readBack = await mock.getPerformance(k0);
    expect(readBack.calibrate).toBe(0);
    expect(readBack.axisRangeMax).toBe(3500);
    seedStrayPerfJournal(kbKey, [{ id: 'c3:1', profile: 0, pos: k0, before: orig0 }]);

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
    expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
    expect(after.calibrate).toBe(0);
    expect(res.message).toContain(tr('mkbw.restore.sensorDiffers'));
    expect(mkbw.journal).toHaveLength(0);
  });

  it('spreads: armed write on key 0 mutates keys 1 & 2 -> recordSwitchSpread + restoreJournal puts original R/c back on EVERY key', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const k2 = device.keys[2];
    const orig0 = await mock.getPerformance(k0);
    const orig1 = await mock.getPerformance(k1);
    const orig2 = await mock.getPerformance(k2);

    mkbw.saveSwitchFirsts(0, new Map([
      [`${k0.row},${k0.col}`, orig0],
      [`${k1.row},${k1.col}`, orig1],
      [`${k2.row},${k2.col}`, orig2],
    ]));
    mkbw.saveSwitchWrote(0, `${k0.row},${k0.col}`, { r: 3500, c: 19000 });

    // Armed write on k0 also spreads to k1 (3500/19000) and k2 (3500/19016)
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
        const ax0 = mockStorage(mock).ram.axis.get(`${k0.row}:${k0.col}`)!;
        const ax1 = mockStorage(mock).ram.axis.get(`${k1.row}:${k1.col}`)!;
        const ax2 = mockStorage(mock).ram.axis.get(`${k2.row}:${k2.col}`)!;
        ax0.axisRangeMax = 3500; ax0.axisCoefficient = 19000;
        ax1.axisRangeMax = 3500; ax1.axisCoefficient = 19000;
        ax2.axisRangeMax = 3500; ax2.axisCoefficient = 19016;
        return [...req];
      }
      return undefined;
    });
    await sendArmedPerfWrite(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
    mock.setReplyOverride(undefined);

    const now1 = await mock.getPerformance(k1);
    const now2 = await mock.getPerformance(k2);
    seedStrayPerfJournal(kbKey, [{ id: 'c4:1', profile: 0, pos: k0, before: orig0 }]);
    mkbw.recordSwitchSpread(0, [
      { row: k1.row, col: k1.col, before: orig1, now: now1 },
      { row: k2.row, col: k2.col, before: orig2, now: now2 },
    ]);

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    for (const [k, orig] of [[k0, orig0], [k1, orig1], [k2, orig2]] as const) {
      const after = await mock.getPerformance(k);
      expect(after.axisRangeMax).toBe(orig.axisRangeMax);
      expect(after.axisCoefficient).toBe(orig.axisCoefficient);
    }
    expect(mkbw.journal).toHaveLength(0);
  });

  it('after a timeout of an armed frame (H-1a cell unread), restoreJournal re-reads the key before planning and restores original R/c', async () => {
    for (const boardAppliedBeforeTimeout of [true, false]) {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device, mkbw, mock } = await connectAndEnable('g60');
      const kbKey = mkbw.activeKbKey!;
      const k0 = device.keys[0];
      const cell0 = `${k0.row},${k0.col}`;
      const orig0 = await mock.getPerformance(k0);

      mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
      mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });

      mock.setReplyOverride((req) => {
        if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
          if (boardAppliedBeforeTimeout) {
            const ax = mockStorage(mock).ram.axis.get(`${k0.row}:${k0.col}`)!;
            ax.axisRangeMax = 3500;
            ax.axisCoefficient = 19000;
          }
          return null; // timeout!
        }
        return undefined;
      });
      await expect(sendArmedPerfWrite(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 }))
        .rejects.toThrow(TransportTimeoutError);
      mock.setReplyOverride(undefined);

      // H-1a: cell is now unread in transport facts (any write before a read is refused)
      mock.setGenericBeforeSend(() => {});
      try {
        await expect(mock.setPerformance(k0, orig0)).rejects.toThrow(/not read/);
      } finally {
        mock.setGenericBeforeSend(null);
      }

      seedStrayPerfJournal(kbKey, [{ id: 'c5:1', profile: 0, pos: k0, before: orig0 }]);
      const res = await mkbw.restoreJournal();
      expect(res.ok, `applied=${boardAppliedBeforeTimeout}: ${res.message}`).toBe(true);

      const after = await mock.getPerformance(k0);
      expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
      expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
      expect(mkbw.journal).toHaveLength(0);

      await device.disconnect({ flush: false });
    }
  });

  it('distances already equal: restoreJournal still writes 04 02 and restores original R/c', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const orig0 = await mock.getPerformance(k0);

    mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
    mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });
    // Change ONLY R/c on the board, keeping mode and all 7 distances identical
    setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
    seedStrayPerfJournal(kbKey, [{ id: 'c6:1', profile: 0, pos: k0, before: orig0 }]);

    const logStart = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);

    const perfWrites = outgoingFramesSince(mock, logStart).filter((f) => f[0] === 0x04 && f[1] === 0x02);
    expect(perfWrites).toHaveLength(1);
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
    expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('fit uses the R being restored (not present R): restores both R=3800 and 3.6 mm without lowering', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const orig0 = samplePerf({
      normalPress: 3.6,
      normalRelease: 3.6,
      rtFirstTouch: 3.2,
      axisV2Id: G60_ID,
      axisRangeMax: 3800,
      axisCoefficient: 20000,
    });
    const shortened = samplePerf({
      normalPress: 3.13,
      normalRelease: 3.13,
      rtFirstTouch: 3.13,
      axisV2Id: G60_ID,
      axisRangeMax: 3130,
      axisCoefficient: 19000,
    });

    setPerfInMock(mock, k0, orig0);
    setPerfInMock(mock, k0, shortened);
    // Let facts/ledger know the shortened read for restoreFitCount preview
    mkbw.notePerfRead(mkbw.readMark(), 0, k0.row, k0.col, await mock.getPerformance(k0));

    // Create a live stray journal entry AND switch record for this key via recordSwitchSpread
    mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
    mkbw.saveSwitchWrote(0, cell0, { r: 3130, c: 19000 });
    mkbw.recordSwitchSpread(0, [{ row: k0.row, col: k0.col, before: orig0, now: shortened }]);
    expect(mkbw.journal).toHaveLength(1);

    // With switchTriples open: fits against restored R=3800 -> 0 keys lowered
    expect(mkbw.restoreFitCount({ kind: 'journal' })).toBe(0);

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(res.message).not.toContain(tr('mkbw.restore.fitted', { k: 1 }));
    const after = await mock.getPerformance(k0);
    expect(after.axisRangeMax).toBe(3800);
    expect(after.axisCoefficient).toBe(20000);
    expect(after.normalPress).toBe(3.6);
    expect(after.normalRelease).toBe(3.6);
    expect(after.rtFirstTouch).toBe(3.2);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('verify of a restored switch job compares all 13 fields (stops if board ignores restored R/c)', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const orig0 = await mock.getPerformance(k0);

    mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
    mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });
    setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
    seedStrayPerfJournal(kbKey, [{ id: 'c8:1', profile: 0, pos: k0, before: orig0 }]);

    // Override 04 02 during restore so the board echoes the write but keeps 3500/19000 in RAM
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k0.row && req[3] === k0.col) {
        return [...req]; // does not update RAM axis!
      }
      return undefined;
    });
    const res = await mkbw.restoreJournal();
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.journal.some((e) => e.id === 'c8:1')).toBe(true);
  });

  it('post-restore compare fails and keeps journal open if commit reverts the restored switch triple', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const orig0 = await mock.getPerformance(k0);

    mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
    mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });
    setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
    seedStrayPerfJournal(kbKey, [{ id: 'c9:1', profile: 0, pos: k0, before: orig0 }]);

    // Plan B write + pre-commit verify pass, then 02 02 02 commit reverts R/c back to 3500/19000
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x02 && req[2] === SAVE_GROUP.PERFORMANCE) {
        for (const bank of [mockStorage(mock).ram, mockStorage(mock).flash]) {
          const ax = bank.axis.get(`${k0.row}:${k0.col}`)!;
          ax.axisRangeMax = 3500;
          ax.axisCoefficient = 19000;
        }
        return [...req];
      }
      return undefined;
    });
    const res = await mkbw.restoreJournal();
    mock.setReplyOverride(undefined);

    expect(res.ok).toBe(false);
    expect(mkbw.journal.some((e) => e.id === 'c9:1')).toBe(true);
  });

  it('only the switch values differ: a backup restore says "nothing to restore" first, a journal restore counts the value it checked and saved', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const k0 = device.keys[0];
    const orig0 = await mock.getPerformance(k0);
    // Only the switch values differ, and this app did not write them
    setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });

    const fromBackup = await mkbw.restoreFromBaseline(0);
    expect(fromBackup.ok, fromBackup.message).toBe(true);
    expect(fromBackup.message).toBe(`${tr('mkbw.restore.nothing')} ${tr('mkbw.restore.switchDiffers', { k: 1 })}`);

    seedStrayPerfJournal(kbKey, [{ id: 'n0:1', profile: 0, pos: k0, before: orig0 }]);
    const fromJournal = await mkbw.restoreJournal();
    expect(fromJournal.ok, fromJournal.message).toBe(true);
    expect(fromJournal.message).toBe(`${tr('mkbw.restore.done', { n: 1 })} ${tr('mkbw.restore.switchKept', { k: 1 })}`);
  });

  it('keeps the door shut when present R/c is not in wrote/got, when records of two boards are swapped, when switchKind !== free, or when record is unreadable', async () => {
    // Case 1: present R/c NOT in wrote or got -> keeps present triple, restores tuning, sensorDiffers in toast
    {
      const { device, mkbw, mock } = await connectAndEnable('g60');
      const kbKey = mkbw.activeKbKey!;
      const k0 = device.keys[0];
      const cell0 = `${k0.row},${k0.col}`;
      const orig0 = await mock.getPerformance(k0);

      mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
      mkbw.saveSwitchWrote(0, cell0, { r: 3600, c: 18500 }); // wrote 3600/18500, NOT 3500/19000
      setPerfInMock(mock, k0, { ...orig0, normalPress: 1.4, normalRelease: 1.4, axisRangeMax: 3500, axisCoefficient: 19000 });
      seedStrayPerfJournal(kbKey, [{ id: 'd1:1', profile: 0, pos: k0, before: orig0 }]);

      const res = await mkbw.restoreJournal();
      expect(res.ok, res.message).toBe(true);
      const after = await mock.getPerformance(k0);
      expect(after.normalPress).toBe(orig0.normalPress);
      expect(after.axisRangeMax).toBe(3500);
      expect(after.axisCoefficient).toBe(19000);
      expect(res.message).toContain(tr('mkbw.restore.switchKept', { k: 1 }));
      expect(mkbw.journal).toHaveLength(0);
      await device.disconnect({ flush: false });
    }

    // Case 2: swapped records of two boards (different id in record -> present triple kept)
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device, mkbw, mock } = await connectAndEnable('g60');
      const kbKey = mkbw.activeKbKey!;
      const k0 = device.keys[0];
      const cell0 = `${k0.row},${k0.col}`;
      const orig0 = await mock.getPerformance(k0);

      // Put another board's switch record (different axisV2Id 0x3002) under this keyboard's key
      const otherBoardFile: SwitchRecordFile = {
        schema: SWITCH_RECORD_SCHEMA,
        cells: {
          [`0:${cell0}`]: {
            id: G60_ID + 1,
            first: { r: orig0.axisRangeMax, c: orig0.axisCoefficient },
            wrote: [{ r: 3500, c: 19000 }],
            got: [],
          },
        },
      };
      localStorage.setItem(`${MKBW_SWITCH_PREFIX}${kbKey}`, JSON.stringify(otherBoardFile));
      setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
      seedStrayPerfJournal(kbKey, [{ id: 'd2:1', profile: 0, pos: k0, before: orig0 }]);

      const logStart = mock.frameLog.length;
      const res = await mkbw.restoreJournal();
      expect(res.ok, res.message).toBe(true);
      expect(outgoingFramesSince(mock, logStart).filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(0);
      const after = await mock.getPerformance(k0);
      expect(after.axisRangeMax).toBe(3500);
      expect(after.axisCoefficient).toBe(19000);
      await device.disconnect({ flush: false });
    }

    // Case 3: switchKind === 'fixed' -> door never opens even with matching record
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device, mkbw, mock } = await connectAndEnable('g60', { quirks: { switchList: 'fixed' } });
      const kbKey = mkbw.activeKbKey!;
      const k0 = device.keys[0];
      const cell0 = `${k0.row},${k0.col}`;
      const orig0 = await mock.getPerformance(k0);

      mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
      mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });
      setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
      seedStrayPerfJournal(kbKey, [{ id: 'd3:1', profile: 0, pos: k0, before: orig0 }]);

      const logStart = mock.frameLog.length;
      const res = await mkbw.restoreJournal();
      expect(res.ok, res.message).toBe(true);
      expect(outgoingFramesSince(mock, logStart).filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(0);
      expect((await mock.getPerformance(k0)).axisRangeMax).toBe(3500);
      await device.disconnect({ flush: false });
    }

    // Case 4: unreadable switch record -> treated as absent, never overwritten, present triple kept
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device, mkbw, mock } = await connectAndEnable('g60');
      const kbKey = mkbw.activeKbKey!;
      const k0 = device.keys[0];
      const orig0 = await mock.getPerformance(k0);
      const rawNewer = JSON.stringify({ schema: 'mkb-switch/2', cells: {} });
      localStorage.setItem(`${MKBW_SWITCH_PREFIX}${kbKey}`, rawNewer);
      setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });
      seedStrayPerfJournal(kbKey, [{ id: 'd4:1', profile: 0, pos: k0, before: orig0 }]);

      await device.disconnect({ flush: false });
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const mock2 = device.transport as GenericMockTransport;
      await mkbw.waitForFactsRead();
      setPerfInMock(mock2, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19000 });

      expect(mkbw.switchRecordState).toBe('unreadable');
      const res = await mkbw.restoreJournal();
      expect(res.ok, res.message).toBe(true);
      expect(localStorage.getItem(`${MKBW_SWITCH_PREFIX}${kbKey}`)).toBe(rawNewer);
      expect((await mock2.getPerformance(k0)).axisRangeMax).toBe(3500);
    }
  });

  it('baseline and file restore never open switchBefore and send byte-identical frames with or without a switch record', async () => {
    async function runBackupRestore(kind: 'baseline' | 'file', withSwitchRecord: boolean) {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device, mkbw, mock } = await connectAndEnable('g60');
      const k0 = device.keys[0];
      const cell0 = `${k0.row},${k0.col}`;
      const orig0 = await mock.getPerformance(k0);

      // Export a backup JSON while orig0 (3310/20000) is on the board
      const exp = await mkbw.rebackupProfile();
      const fileJson = JSON.parse(exp.json) as unknown;
      clearToasts();

      if (withSwitchRecord) {
        mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
        mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });
      }

      // Change both tuning and R/c on k0 so Plan B definitely writes k0
      setPerfInMock(mock, k0, { ...orig0, normalPress: 1.2, normalRelease: 1.2, axisRangeMax: 3500, axisCoefficient: 19000 });

      const logStart = mock.frameLog.length;
      const res = kind === 'baseline' ? await mkbw.restoreFromBaseline(0) : await mkbw.restoreFromFile(fileJson);
      expect(res.ok, res.message).toBe(true);
      const frames = outgoingFramesSince(mock, logStart);
      const after = await mock.getPerformance(k0);
      await device.disconnect({ flush: false });
      return { frames, after, res };
    }

    for (const kind of ['baseline', 'file'] as const) {
      const withoutRec = await runBackupRestore(kind, false);
      const withRec = await runBackupRestore(kind, true);

      // Exact byte-for-byte frame equality!
      expect(withRec.frames, `${kind} restore frames must be byte-identical`).toEqual(withoutRec.frames);
      // Present triple (3500/19000) MUST be kept on both baseline and file restore
      expect(withRec.after.axisRangeMax).toBe(3500);
      expect(withRec.after.axisCoefficient).toBe(19000);
      expect(withoutRec.after.axisRangeMax).toBe(3500);
      expect(withoutRec.after.axisCoefficient).toBe(19000);
      // Confirm the 04 02 frame itself carried 3500/19000 (not 3310/20000)
      const perfWrite = withRec.frames.find((f) => f[0] === 0x04 && f[1] === 0x02)!;
      expect(perfWrite).toBeDefined();
      expect(perfWrite.slice(23, 27)).toEqual([...le16(3500), ...le16(19000)]);
    }
  });

  it('restores a zeroed key (got 0/0), restores on profile 1, and restores on a noserial board using page memory', async () => {
    // Subcase A: board zeroed R/c to 0/0 on an armed write -> got records 0/0 -> restoreJournal restores original R/c
    {
      const { device, mkbw, mock } = await connectAndEnable('g60');
      const kbKey = mkbw.activeKbKey!;
      const k0 = device.keys[0];
      const cell0 = `${k0.row},${k0.col}`;
      const orig0 = await mock.getPerformance(k0);

      mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
      mkbw.saveSwitchGot(0, cell0, { r: 0, c: 0 });
      setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 0, axisCoefficient: 0 });
      seedStrayPerfJournal(kbKey, [{ id: 'z0:1', profile: 0, pos: k0, before: orig0 }]);

      const res = await mkbw.restoreJournal();
      expect(res.ok, res.message).toBe(true);
      const after = await mock.getPerformance(k0);
      expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
      expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
      await device.disconnect({ flush: false });
    }

    // Subcase B: non-zero profile (profile 1) uses profile 1's switch record (not profile 0)
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const { device, mkbw, mock } = await connectAndEnable('g60');
      const kbKey = mkbw.activeKbKey!;
      const k0 = device.keys[0];
      const cell0 = `${k0.row},${k0.col}`;
      await device.switchProfile(1);
      await mkbw.waitForFactsRead();
      const orig1 = await mock.getPerformance(k0);

      mkbw.saveSwitchFirsts(1, new Map([[cell0, orig1]]));
      mkbw.saveSwitchWrote(1, cell0, { r: 3500, c: 19000 });
      setPerfInMock(mock, k0, { ...orig1, axisRangeMax: 3500, axisCoefficient: 19000 }, 1);
      seedStrayPerfJournal(kbKey, [{ id: 'p1:1', profile: 1, pos: k0, before: orig1 }]);

      const res = await mkbw.restoreJournal();
      expect(res.ok, res.message).toBe(true);
      const after = await mock.getPerformance(k0);
      expect(after.axisRangeMax).toBe(orig1.axisRangeMax);
      expect(after.axisCoefficient).toBe(orig1.axisCoefficient);
      await device.disconnect({ flush: false });
    }

    // Subcase C: noserial board restores from page-memory switch record with nothing in localStorage
    {
      localStorage.clear();
      setActivePinia(createPinia());
      const zeroSerial = '000000000000000000000000';
      const { device, mkbw, mock } = await connectAndEnable('g60', { quirks: { serial: zeroSerial } });
      const k0 = device.keys[0];
      const cell0 = `${k0.row},${k0.col}`;
      const orig0 = await mock.getPerformance(k0);

      mkbw.saveSwitchFirsts(0, new Map([[cell0, orig0]]));
      setPerfInMock(mock, k0, { ...orig0, axisRangeMax: 3500, axisCoefficient: 19008 });
      mkbw.recordSwitchSpread(0, [{
        row: k0.row,
        col: k0.col,
        before: orig0,
        now: { ...orig0, axisRangeMax: 3500, axisCoefficient: 19008 },
      }]);

      const res = await mkbw.restoreJournal();
      expect(res.ok, res.message).toBe(true);
      const after = await mock.getPerformance(k0);
      expect(after.axisRangeMax).toBe(orig0.axisRangeMax);
      expect(after.axisCoefficient).toBe(orig0.axisCoefficient);
      for (let i = 0; i < localStorage.length; i++) {
        expect(localStorage.key(i)).not.toMatch(/^ae64:mkb-switch:/);
      }
    }
  });
});
