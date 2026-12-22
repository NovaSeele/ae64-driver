// MKB-W restore fitting when a key's switch travel (axisRangeMax) was shortened after the backup or journal capture.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { fitAdvancedToRange, fitPerfToRange, fitRestoreSource } from '../src/lib/genericFit';
import { buildPlanA, buildPlanB, normalizeBackupSource } from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import { GenericMockTransport } from '../src/protocol';
import type {
  AdvancedRecord, GenericMockName, GenericMockOptions, KeyPos, Performance,
} from '../src/protocol';
import { encodeDks, encodeMpt, encodePerformance, mmToUm } from '../src/protocol/codec';
import { checkGenericWrite, createGenericFacts } from '../src/protocol/genericWrite';
import type { GenericFacts, WriteKind } from '../src/protocol/genericWrite';
import { isWriteCommand } from '../src/protocol/safety';
import { routes } from '../src/router';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { ALL_WRITE_KINDS, MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwJournalEntry, MkbwRecord } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

const ALL_KIND_SET: ReadonlySet<WriteKind> = new Set(ALL_WRITE_KINDS);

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

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function setPerfInMock(
  mock: GenericMockTransport,
  pos: KeyPos,
  perf: Performance,
  profile = 0,
): void {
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

/** Shortens a key's switch travel in both RAM and flash (as if swapped in the maker's software). */
function shortenSwitchInMock(
  mock: GenericMockTransport,
  pos: KeyPos,
  nextRangeUm: number,
  perfPatch?: Partial<Performance>,
  profile = 0,
): { axisV2Id: number; axisRangeMax: number; axisCoefficient: number; calibrate: number; axis: number } {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  const axNow = st.ram.axis.get(pk);
  if (!axNow) throw new Error(`missing axis for ${pk}`);
  const nextAxis = {
    calibrate: axNow.calibrate,
    axisV2Id: 0x3002,
    axisRangeMax: nextRangeUm,
    axisCoefficient: 18000,
  };
  const capMm = Math.floor(nextRangeUm / 100) / 10;
  const curPerf: Performance = {
    mode: 1,
    normalPress: Math.min(1.0, capMm),
    normalRelease: Math.min(1.0, capMm),
    rtFirstTouch: Math.min(0.8, capMm),
    rtPress: Math.min(0.4, capMm),
    rtRelease: Math.min(0.4, capMm),
    pressDeadStroke: Math.min(0.1, capMm),
    releaseDeadStroke: Math.min(0.1, capMm),
    axis: 0,
    ...nextAxis,
    ...perfPatch,
  };
  setPerfInMock(mock, pos, curPerf, profile);
  return { ...nextAxis, axis: curPerf.axis };
}

function setAdvancedInMock(
  mock: GenericMockTransport,
  pos: KeyPos,
  rec: AdvancedRecord,
  profile = 0,
): void {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  let payload: number[];
  if (rec.type === 'NONE') {
    payload = [0];
  } else if (rec.type === 'DKS') {
    payload = encodeDks({ pos, keycodes: [...rec.keycodes], travels: [...rec.travels], dbs: [...rec.deadzones] }).slice(4);
  } else if (rec.type === 'MPT') {
    payload = encodeMpt({ pos, keycodes: [...rec.keycodes], depths: [...rec.depths] }).slice(4);
  } else {
    throw new Error(`unsupported test helper adv type ${rec.type}`);
  }
  for (const bank of [st.ram, st.flash]) {
    if (rec.type === 'NONE') bank.profiles[profile].advanced.delete(pk);
    else bank.profiles[profile].advanced.set(pk, payload.slice());
  }
}

function setKeymapInMock(mock: GenericMockTransport, pos: KeyPos, code: number, layer = 0, profile = 0): void {
  const st = mockStorage(mock);
  st.ram.profiles[profile].keymap[layer][pos.row][pos.col] = code;
  st.flash.profiles[profile].keymap[layer][pos.row][pos.col] = code;
}

function writeFramesNoCommit(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog
    .slice(startIdx)
    .map((e) => e.req)
    .filter((f) => isWriteCommand(f) && !(f[0] === 0x02 && f[1] === 0x02));
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  const { baseline } = await waitForAutoWrites(mkbw);
  clearToasts();
  return { device, mkbw, mock, baseline };
}

async function reconnectMock(mock: GenericMockTransport) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  const mod = await import('../src/protocol/mockGeneric');
  const spy = vi.spyOn(mod, 'createGenericMock').mockReturnValueOnce(mock);
  try {
    await device.connectGenericMock('g60', { latencyMs: 0 });
  } finally {
    spy.mockRestore();
  }
  return { device, mkbw, mock };
}

function seedJournalInStorage(kbKey: string, entries: MkbwJournalEntry[]): void {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  const rec: MkbwRecord = raw
    ? (JSON.parse(raw) as MkbwRecord)
    : {
        v: 1,
        rulesVersion: 1,
        optIn: { at: '2026-12-01T00:00:00.000Z', build: '0.3.1' },
        stop: null,
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: {},
        noserialOpen: {},
      };
  rec.journal = entries;
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
}

function samplePerf(overrides: Partial<Performance> = {}): Performance {
  return {
    mode: 0,
    normalPress: 2.0,
    normalRelease: 2.0,
    rtFirstTouch: 1.0,
    rtPress: 0.5,
    rtRelease: 0.5,
    pressDeadStroke: 0.1,
    releaseDeadStroke: 0.1,
    axis: 0,
    calibrate: 1,
    axisV2Id: 0x3001,
    axisRangeMax: 3310,
    axisCoefficient: 20000,
    ...overrides,
  };
}

let restorePoll: (() => void) | null = null;
const mounted: VueWrapper[] = [];

beforeEach(() => {
  fastShortTimers();
  installLocks();
  localStorage.clear();
  setLocale('vi');
  setActivePinia(createPinia());
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  for (const w of mounted.splice(0)) w.unmount();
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

// ------------------------------------------------------------------ 1. Baseline, file, journal restores

describe('restore fitting on shortened switch travel', () => {
  it('restores a stored baseline when one key switch travel was shortened and a keymap cell differs', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const key0 = device.keys[0];
    const key1 = device.keys[1];

    // Give key0 deep tuning values and re-backup so the stored baseline holds values > 1500 µm.
    const deepPerf = samplePerf({
      mode: 1,
      normalPress: 2.8,
      normalRelease: 2.8,
      rtFirstTouch: 2.5,
      rtPress: 1.8,
      rtRelease: 1.8,
      pressDeadStroke: 0.8,
      releaseDeadStroke: 0.8,
      axisRangeMax: 3310,
    });
    setPerfInMock(mock, key0, deepPerf);
    await mkbw.rebackupProfile();
    clearToasts();

    const origKey1Code = await mock.getKeycode(key1, 0);
    const shortSensor = shortenSwitchInMock(mock, key0, 1500);
    setKeymapInMock(mock, key1, origKey1Code === 0x04 ? 0x05 : 0x04);

    const logStart = mkbw.writeLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(mkbw.writeLog.slice(logStart).filter((e) => e.result === 'refused')).toHaveLength(0);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.writesActive).toBe(true);

    const afterPerf = await mock.getPerformance(key0);
    expect(afterPerf.mode).toBe(1);
    expect(afterPerf.normalPress).toBe(1.5);
    expect(afterPerf.normalRelease).toBe(1.5);
    expect(afterPerf.rtFirstTouch).toBe(1.5);
    expect(afterPerf.rtPress).toBe(1.5);
    expect(afterPerf.rtRelease).toBe(1.5);
    expect(afterPerf.pressDeadStroke).toBe(0.8);
    expect(afterPerf.releaseDeadStroke).toBe(0.8);
    expect(afterPerf.axisV2Id).toBe(shortSensor.axisV2Id);
    expect(afterPerf.axisRangeMax).toBe(shortSensor.axisRangeMax);
    expect(afterPerf.axisCoefficient).toBe(shortSensor.axisCoefficient);
    expect(afterPerf.calibrate).toBe(shortSensor.calibrate);
    expect(afterPerf.axis).toBe(shortSensor.axis);

    expect(await mock.getKeycode(key1, 0)).toBe(origKey1Code);
    expect(res.message).toContain(tr('mkbw.restore.fitted', { k: 1 }));
    await setLocale('en');
    expect(res.message).toContain('1 key was lowered to fit the switches now in the keyboard.');
  });

  it('restores a backup file when one key switch travel was shortened and a keymap cell differs', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const key0 = device.keys[0];
    const key1 = device.keys[1];

    setPerfInMock(mock, key0, samplePerf({
      mode: 0,
      normalPress: 2.6,
      normalRelease: 2.6,
      rtFirstTouch: 2.2,
      rtPress: 1.9,
      rtRelease: 1.7,
      pressDeadStroke: 0.5,
      releaseDeadStroke: 0.5,
      axisRangeMax: 3310,
    }));
    const exp = await mkbw.rebackupProfile();
    const fileJson = JSON.parse(exp.json) as unknown;
    clearToasts();

    const origKey1Code = await mock.getKeycode(key1, 0);
    const shortSensor = shortenSwitchInMock(mock, key0, 1600);
    setKeymapInMock(mock, key1, origKey1Code === 0x04 ? 0x05 : 0x04);

    const logStart = mkbw.writeLog.length;
    const res = await mkbw.restoreFromFile(fileJson);
    expect(res.ok, res.message).toBe(true);
    expect(mkbw.writeLog.slice(logStart).filter((e) => e.result === 'refused')).toHaveLength(0);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.writesActive).toBe(true);

    const afterPerf = await mock.getPerformance(key0);
    expect(afterPerf.normalPress).toBe(1.6);
    expect(afterPerf.normalRelease).toBe(1.6);
    expect(afterPerf.rtFirstTouch).toBe(1.6);
    expect(afterPerf.rtPress).toBe(1.6);
    expect(afterPerf.rtRelease).toBe(1.6);
    expect(afterPerf.pressDeadStroke).toBe(0.5);
    expect(afterPerf.releaseDeadStroke).toBe(0.5);
    expect(afterPerf.axisV2Id).toBe(shortSensor.axisV2Id);
    expect(afterPerf.axisRangeMax).toBe(shortSensor.axisRangeMax);
    expect(afterPerf.axisCoefficient).toBe(shortSensor.axisCoefficient);
    expect(afterPerf.calibrate).toBe(shortSensor.calibrate);
    expect(afterPerf.axis).toBe(shortSensor.axis);
    expect(await mock.getKeycode(key1, 0)).toBe(origKey1Code);
    expect(res.message).toContain(tr('mkbw.restore.fitted', { k: 1 }));
  });

  it('restores an open journal entry when the key switch travel was shortened and clears the journal', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const key0 = device.keys[0];
    const key1 = device.keys[1];
    const origKey1Code = await mock.getKeycode(key1, 0);
    const beforePerf = samplePerf({
      mode: 1,
      normalPress: 2.7,
      normalRelease: 2.7,
      rtFirstTouch: 2.4,
      rtPress: 1.6,
      rtRelease: 1.6,
      pressDeadStroke: 0.3,
      releaseDeadStroke: 0.3,
      axisRangeMax: 3310,
    });

    // Unplug, shorten switch on key0, change keymap on key1, and seed open blocking journal entries.
    const nextMock = mock.replug();
    await device.disconnect({ flush: false });
    const shortSensor = shortenSwitchInMock(nextMock, key0, 1500);
    setKeymapInMock(nextMock, key1, origKey1Code === 0x04 ? 0x05 : 0x04);
    seedJournalInStorage(kbKey, [
      {
        id: 'old-conn:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        state: 'uncertain',
        targets: [{ target: `perf:${key0.row},${key0.col}`, before: beforePerf }],
      },
      {
        id: 'old-conn:2',
        profile: 0,
        kind: 'keymap',
        applied: 'onCommit',
        state: 'uncertain',
        targets: [{ target: `keymap:0:${key1.row},${key1.col}`, before: origKey1Code }],
      },
    ]);

    const { mkbw: mkbw2 } = await reconnectMock(nextMock);
    await mkbw2.waitForFactsRead();
    expect(mkbw2.journal).toHaveLength(2);
    expect(mkbw2.journal.every((e) => e.state === 'differs')).toBe(true);

    const logStart = mkbw2.writeLog.length;
    const res = await mkbw2.restoreJournal();
    await mkbw2.waitForFactsRead();
    expect(res.ok, res.message).toBe(true);
    expect(mkbw2.writeLog.slice(logStart).filter((e) => e.result === 'refused')).toHaveLength(0);
    expect(mkbw2.sessionStop).toBeNull();
    expect(mkbw2.journal).toHaveLength(0);
    expect(mkbw2.writesActive).toBe(true);

    const afterPerf = await nextMock.getPerformance(key0);
    expect(afterPerf.normalPress).toBe(1.5);
    expect(afterPerf.normalRelease).toBe(1.5);
    expect(afterPerf.rtFirstTouch).toBe(1.5);
    expect(afterPerf.rtPress).toBe(1.5);
    expect(afterPerf.rtRelease).toBe(1.5);
    expect(afterPerf.pressDeadStroke).toBe(0.3);
    expect(afterPerf.releaseDeadStroke).toBe(0.3);
    expect(afterPerf.axisV2Id).toBe(shortSensor.axisV2Id);
    expect(afterPerf.axisRangeMax).toBe(shortSensor.axisRangeMax);
    expect(afterPerf.axisCoefficient).toBe(shortSensor.axisCoefficient);
    expect(afterPerf.calibrate).toBe(shortSensor.calibrate);
    expect(afterPerf.axis).toBe(shortSensor.axis);
    expect(await nextMock.getKeycode(key1, 0)).toBe(origKey1Code);
    expect(res.message).toContain(tr('mkbw.restore.fitted', { k: 1 }));
  });

  // ------------------------------------------------------------------ 2. DKS and MPT on a shortened key

  it('fits DKS deadzones and MPT depths on shortened keys and counts distinct keys', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const key0 = device.keys[0];
    const key1 = device.keys[1];

    const dksSrc: Extract<AdvancedRecord, { type: 'DKS' }> = {
      mode: 1,
      row: key0.row,
      col: key0.col,
      type: 'DKS',
      keycodes: [0x04, 0x05, 0x00, 0x00],
      travels: [0x01, 0x02, 0x00, 0x00],
      deadzones: [1.5, 3.0],
    };
    const mptSrc: Extract<AdvancedRecord, { type: 'MPT' }> = {
      mode: 2,
      row: key1.row,
      col: key1.col,
      type: 'MPT',
      keycodes: [0x04, 0x05, 0x06],
      depths: [1.0, 2.0, 3.0],
    };
    setPerfInMock(mock, key0, samplePerf({ normalPress: 2.8, normalRelease: 2.8, axisRangeMax: 3310 }));
    setAdvancedInMock(mock, key0, dksSrc);
    setAdvancedInMock(mock, key1, mptSrc);
    await mkbw.rebackupProfile();
    clearToasts();

    // Shorten key0 to 1800 µm (both perf and DKS lowered on key0) and key1 to 2000 µm (MPT lowered on key1).
    const s0 = shortenSwitchInMock(mock, key0, 1800);
    const s1 = shortenSwitchInMock(mock, key1, 2000);
    setAdvancedInMock(mock, key0, { mode: 0, row: key0.row, col: key0.col, type: 'NONE' });
    setAdvancedInMock(mock, key1, { mode: 0, row: key1.row, col: key1.col, type: 'NONE' });

    const logStart = mkbw.writeLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(mkbw.writeLog.slice(logStart).filter((e) => e.result === 'refused')).toHaveLength(0);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.writesActive).toBe(true);

    const afterAdv0 = await mock.getAdvanced(key0);
    expect(afterAdv0.type).toBe('DKS');
    if (afterAdv0.type === 'DKS') {
      expect(afterAdv0.deadzones).toEqual([1.5, 1.8]);
    }
    const afterPerf0 = await mock.getPerformance(key0);
    expect(afterPerf0.normalPress).toBe(1.8);
    expect(afterPerf0.normalRelease).toBe(1.8);
    expect(afterPerf0.axisRangeMax).toBe(s0.axisRangeMax);

    const afterAdv1 = await mock.getAdvanced(key1);
    expect(afterAdv1.type).toBe('MPT');
    if (afterAdv1.type === 'MPT') {
      expect(afterAdv1.depths).toEqual([1.0, 1.9, 2.0]);
    }
    const afterPerf1 = await mock.getPerformance(key1);
    expect(afterPerf1.axisRangeMax).toBe(s1.axisRangeMax);

    // Distinct keys: key0 (perf + DKS) and key1 (MPT) -> k = 2.
    expect(res.message).toContain(tr('mkbw.restore.fitted', { k: 2 }));
    await setLocale('en');
    expect(res.message).toContain('2 keys were lowered to fit the switches now in the keyboard.');
  });

  it('restores a journal entry holding only an advanced record on a shortened key (reads 04 01 for R)', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const key0 = device.keys[0];
    const dksBefore: Extract<AdvancedRecord, { type: 'DKS' }> = {
      mode: 1,
      row: key0.row,
      col: key0.col,
      type: 'DKS',
      keycodes: [0x04, 0x05, 0x00, 0x00],
      travels: [0x01, 0x02, 0x00, 0x00],
      deadzones: [1.0, 2.8],
    };

    const nextMock = mock.replug();
    await device.disconnect({ flush: false });
    shortenSwitchInMock(nextMock, key0, 1750);
    setAdvancedInMock(nextMock, key0, { mode: 0, row: key0.row, col: key0.col, type: 'NONE' });
    seedJournalInStorage(kbKey, [
      {
        id: 'old-conn:10',
        profile: 0,
        kind: 'advanced',
        applied: 'onCommit',
        state: 'uncertain',
        targets: [{ target: `adv:${key0.row},${key0.col}`, before: dksBefore }],
      },
    ]);

    const { mkbw: mkbw2 } = await reconnectMock(nextMock);
    await mkbw2.waitForFactsRead();

    const res = await mkbw2.restoreJournal();
    await mkbw2.waitForFactsRead();
    expect(res.ok, res.message).toBe(true);
    expect(mkbw2.journal).toHaveLength(0);
    expect(mkbw2.writesActive).toBe(true);

    const afterAdv = await nextMock.getAdvanced(key0);
    expect(afterAdv.type).toBe('DKS');
    if (afterAdv.type === 'DKS') {
      expect(afterAdv.deadzones).toEqual([1.0, 1.7]);
    }
    expect(res.message).toContain(tr('mkbw.restore.fitted', { k: 1 }));
  });

  // ------------------------------------------------------------------ 3. Unchanged R byte-for-byte parity

  it('sends the exact same write frames as buildPlanA/buildPlanB for the unfitted source when R is unchanged', async () => {
    const { device, mkbw, mock, baseline } = await connectAndEnable('g60');
    const key0 = device.keys[0];
    const key1 = device.keys[1];
    const origKey1Code = await mock.getKeycode(key1, 0);

    // Mutate keymap, perf, and advanced without changing R.
    const curPerf0 = await mock.getPerformance(key0);
    setPerfInMock(mock, key0, { ...curPerf0, normalPress: 1.3, normalRelease: 1.3 });
    setKeymapInMock(mock, key1, origKey1Code === 0x04 ? 0x05 : 0x04);
    setAdvancedInMock(mock, key1, {
      mode: 1,
      row: key1.row,
      col: key1.col,
      type: 'DKS',
      keycodes: [0x04, 0x05, 0x00, 0x00],
      travels: [0x01, 0x02, 0x00, 0x00],
      deadzones: [1.0, 2.0],
    });

    // Build expected write frames from the unfitted baseline source vs current board snapshot.
    const source = normalizeBackupSource(baseline);
    const currentSnap: RestoreProfileData = {
      ...source,
      keymap: new Map(source.keymap),
      perf: new Map(source.perf),
      advanced: new Map(source.advanced),
    };
    (currentSnap.keymap as Map<string, number>).set(`0,${key1.row},${key1.col}`, origKey1Code === 0x04 ? 0x05 : 0x04);
    (currentSnap.perf as Map<string, Performance>).set(`${key0.row},${key0.col}`, { ...curPerf0, normalPress: 1.3, normalRelease: 1.3 });
    (currentSnap.advanced as Map<string, AdvancedRecord>).set(`${key1.row},${key1.col}`, {
      mode: 1,
      row: key1.row,
      col: key1.col,
      type: 'DKS',
      keycodes: [0x04, 0x05, 0x00, 0x00],
      travels: [0x01, 0x02, 0x00, 0x00],
      deadzones: [1.0, 2.0],
    });

    const expectedPlanA = buildPlanA(source, currentSnap);
    const expectedPlanB = buildPlanB(source, currentSnap);
    const expectedFrames = [
      ...expectedPlanA.flatMap((j) => j.payloads),
      ...expectedPlanB.flatMap((j) => j.payloads),
    ];
    expect(expectedFrames.length).toBeGreaterThanOrEqual(3);

    const frameStart = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).not.toContain('switch đang lắp');

    const sentFrames = writeFramesNoCommit(mock, frameStart);
    expect(sentFrames.length).toBe(expectedFrames.length);
    for (let i = 0; i < expectedFrames.length; i++) {
      // Compare exact payload prefix (sent HID frames are 64-byte zero-padded).
      expect(sentFrames[i].slice(0, expectedFrames[i].length)).toEqual(expectedFrames[i]);
    }
  });
});

// ------------------------------------------------------------------ 4. Property tests of genericFit

describe('genericFit property tests', () => {
  const RANGES = [1000, 2000, 3130, 3337, 3500, 3534, 4015, 5000] as const;
  const STEPS = [1, 5, 10, 20, 25, 50, 100] as const;

  const PERF_SOURCES: readonly { name: string; src: Performance }[] = [
    {
      name: 'deep-standard',
      src: samplePerf({
        mode: 0, normalPress: 4.5, normalRelease: 4.5,
        rtFirstTouch: 4.2, rtPress: 2.5, rtRelease: 2.5,
        pressDeadStroke: 1.5, releaseDeadStroke: 1.5, axisRangeMax: 5000,
      }),
    },
    {
      name: 'off-grid',
      src: samplePerf({
        mode: 1, normalPress: 3.333, normalRelease: 3.333,
        rtFirstTouch: 3.531, rtPress: 1.777, rtRelease: 0.999,
        pressDeadStroke: 0.444, releaseDeadStroke: 0.777, axisRangeMax: 4000,
      }),
    },
    {
      name: 'inverted-release-low-press',
      src: samplePerf({
        mode: 0, normalPress: 1.5, normalRelease: 3.8,
        rtFirstTouch: 1.2, rtPress: 0.5, rtRelease: 0.5,
        pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axisRangeMax: 4500,
      }),
    },
    {
      name: 'inverted-release-both-deep',
      src: samplePerf({
        mode: 0, normalPress: 3.6, normalRelease: 4.4,
        rtFirstTouch: 3.2, rtPress: 1.9, rtRelease: 1.9,
        pressDeadStroke: 0.9, releaseDeadStroke: 0.9, axisRangeMax: 4500,
      }),
    },
    {
      name: 'separate-lower-release-off-grid',
      src: samplePerf({
        mode: 0, normalPress: 3.8, normalRelease: 1.234,
        rtFirstTouch: 3.4, rtPress: 1.5, rtRelease: 1.5,
        pressDeadStroke: 0.2, releaseDeadStroke: 0.2, axisRangeMax: 4000,
      }),
    },
    {
      name: 'separate-release-near-range',
      src: samplePerf({
        mode: 0, normalPress: 3.5, normalRelease: 3.33,
        rtFirstTouch: 3.1, rtPress: 2.2, rtRelease: 2.2,
        pressDeadStroke: 1.1, releaseDeadStroke: 1.1, axisRangeMax: 4000,
      }),
    },
    {
      name: 'rt-mode2-deep',
      src: samplePerf({
        mode: 2, normalPress: 2.003, normalRelease: 2.003,
        rtFirstTouch: 4.01, rtPress: 2.05, rtRelease: 3.15,
        pressDeadStroke: 1.25, releaseDeadStroke: 1.05, axisRangeMax: 4200,
      }),
    },
    {
      name: 'short-values-off-grid',
      src: samplePerf({
        mode: 1, normalPress: 0.05, normalRelease: 0.05,
        rtFirstTouch: 0.07, rtPress: 0.09, rtRelease: 0.08,
        pressDeadStroke: 0.03, releaseDeadStroke: 0.04, axisRangeMax: 3310,
      }),
    },
  ];

  function makeFactsFor(pos: KeyPos, rangeUm: number, stepUm: number, curAdv?: AdvancedRecord): GenericFacts {
    const facts = createGenericFacts();
    facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
    facts.profileCount = 4;
    facts.activeProfile = 0;
    facts.stepUm = stepUm;
    facts.layoutRowsRead.add(pos.row);
    const cell = `${pos.row},${pos.col}`;
    facts.keyCells.add(cell);
    facts.perf.set(cell, samplePerf({
      mode: 0,
      normalPress: 1.0,
      normalRelease: 1.0,
      rtFirstTouch: 1.0,
      rtPress: 0.5,
      rtRelease: 0.5,
      pressDeadStroke: 0.1,
      releaseDeadStroke: 0.1,
      axis: 0,
      calibrate: 1,
      axisV2Id: 0x3002,
      axisRangeMax: rangeUm,
      axisCoefficient: 18000,
    }));
    facts.advanced.set(cell, curAdv ?? { mode: 0, row: pos.row, col: pos.col, type: 'NONE' });
    return facts;
  }

  it('fits every performance source across all (R, step) combinations so Lock 2 restoreLocal passes and no value exceeds R', () => {
    const pos: KeyPos = { row: 1, col: 0 };
    const cell = '1,0';
    for (const rangeUm of RANGES) {
      for (const stepUm of STEPS) {
        const facts = makeFactsFor(pos, rangeUm, stepUm);
        const cur = facts.perf.get(cell)!;
        for (const { name, src } of PERF_SOURCES) {
          const snapshot = structuredClone(src);
          const { value } = fitPerfToRange(src, rangeUm, stepUm);

          // Input not mutated.
          expect(src).toEqual(snapshot);
          // Mode and sensor fields untouched.
          expect(value.mode).toBe(src.mode);
          expect(value.axis).toBe(src.axis);
          expect(value.calibrate).toBe(src.calibrate);
          expect(value.axisV2Id).toBe(src.axisV2Id);
          expect(value.axisRangeMax).toBe(src.axisRangeMax);
          expect(value.axisCoefficient).toBe(src.axisCoefficient);

          // No distance exceeds R.
          const dists = [
            value.normalPress, value.normalRelease, value.rtFirstTouch,
            value.rtPress, value.rtRelease, value.pressDeadStroke, value.releaseDeadStroke,
          ];
          for (const d of dists) {
            expect(mmToUm(d), `${name} R=${rangeUm} step=${stepUm}`).toBeLessThanOrEqual(rangeUm);
          }

          // Encode as Plan B does (fitted tuning + current sensor block) and verify Lock 2 accepts in restoreLocal.
          const planBVal: Performance = {
            ...value,
            axis: cur.axis,
            calibrate: cur.calibrate,
            axisV2Id: cur.axisV2Id,
            axisRangeMax: cur.axisRangeMax,
            axisCoefficient: cur.axisCoefficient,
          };
          const frame = encodePerformance(pos, planBVal);
          const err = checkGenericWrite(
            frame,
            facts,
            ALL_KIND_SET,
            'restoreLocal',
            { perf: new Map([[cell, src]]) },
          );
          expect(err, `${name} R=${rangeUm} step=${stepUm}: ${err}`).toBeNull();
        }
      }
    }
  });

  it('fits DKS and MPT advanced records across all R values so Lock 2 restoreLocal passes and no depth exceeds R', () => {
    const pos: KeyPos = { row: 1, col: 0 };
    const cell = '1,0';
    const advSources: readonly { name: string; src: AdvancedRecord }[] = [
      {
        name: 'dks-deep',
        src: { mode: 1, row: 1, col: 0, type: 'DKS', keycodes: [0x04, 0x05, 0, 0], travels: [1, 2, 0, 0], deadzones: [1.5, 3.8] },
      },
      {
        name: 'dks-both-deep-offgrid',
        src: { mode: 1, row: 1, col: 0, type: 'DKS', keycodes: [0x04, 0x05, 0, 0], travels: [1, 2, 0, 0], deadzones: [3.33, 4.12] },
      },
      {
        name: 'mpt-regular',
        src: { mode: 2, row: 1, col: 0, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [1.0, 2.0, 3.0] },
      },
      {
        name: 'mpt-tight-deep',
        src: { mode: 2, row: 1, col: 0, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [3.2, 3.4, 3.8] },
      },
      {
        name: 'mpt-offgrid-kept',
        src: { mode: 2, row: 1, col: 0, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [1.85, 1.95, 4.2] },
      },
      {
        name: 'mpt-offgrid-cascade',
        src: { mode: 2, row: 1, col: 0, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [3.25, 3.32, 3.5] },
      },
    ];

    for (const rangeUm of RANGES) {
      const facts = makeFactsFor(pos, rangeUm, 10);
      for (const { name, src } of advSources) {
        const snapshot = structuredClone(src);
        const { value } = fitAdvancedToRange(src, rangeUm);
        expect(src).toEqual(snapshot);

        let frame: number[];
        if (value.type === 'DKS') {
          for (const db of value.deadzones) {
            expect(mmToUm(db), `${name} R=${rangeUm}`).toBeLessThanOrEqual(rangeUm);
          }
          frame = encodeDks({ pos, keycodes: [...value.keycodes], travels: [...value.travels], dbs: [...value.deadzones] });
        } else if (value.type === 'MPT') {
          const [d0, d1, d2] = value.depths.map(mmToUm);
          expect(d0, `${name} R=${rangeUm}`).toBeGreaterThan(0);
          expect(d0, `${name} R=${rangeUm}`).toBeLessThan(d1);
          expect(d1, `${name} R=${rangeUm}`).toBeLessThan(d2);
          expect(d2, `${name} R=${rangeUm}`).toBeLessThanOrEqual(rangeUm);
          frame = encodeMpt({ pos, keycodes: [...value.keycodes], depths: [...value.depths] });
        } else {
          throw new Error('unexpected type');
        }

        const err = checkGenericWrite(
          frame,
          facts,
          ALL_KIND_SET,
          'restoreLocal',
          { advanced: new Map([[cell, src]]) },
        );
        expect(err, `${name} R=${rangeUm}: ${err}`).toBeNull();
      }
    }
  });

  it('leaves records unchanged when cell is missing from perfNow, R is outside FW_AXIS, or stepUm is null', () => {
    const deep = samplePerf({ normalPress: 3.5, normalRelease: 3.5, axisRangeMax: 4000 });
    const dks: Extract<AdvancedRecord, { type: 'DKS' }> = {
      mode: 1, row: 1, col: 0, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [1, 0, 0, 0], deadzones: [1.0, 3.5],
    };
    const source: RestoreProfileData = {
      profile: 0,
      select: null,
      profileNames: new Map(),
      lightBase: new Map(),
      palette: new Map(),
      ledPages: new Map(),
      keymap: new Map(),
      perf: new Map([['1,0', deep], ['1,1', deep]]),
      advanced: new Map([['1,0', dks]]),
      rgbSleep: null,
    };

    // stepUm null -> unchanged
    const nullStep = fitRestoreSource(source, new Map([['1,0', samplePerf({ axisRangeMax: 1500 })]]), null);
    expect(nullStep.lowered.size).toBe(0);
    expect(nullStep.source.perf.get('1,0')!.normalPress).toBe(3.5);

    // R outside FW_AXIS (999 or 5001) and missing cell '1,1' -> unchanged
    const badRange = fitRestoreSource(
      source,
      new Map([['1,0', samplePerf({ axisRangeMax: 999 })]]),
      10,
    );
    expect(badRange.lowered.size).toBe(0);
    expect(badRange.source.perf.get('1,0')!.normalPress).toBe(3.5);
    expect(badRange.source.advanced.get('1,0')).toEqual(dks);

    const tooLong = fitRestoreSource(
      source,
      new Map([['1,0', samplePerf({ axisRangeMax: 5001 })]]),
      10,
    );
    expect(tooLong.lowered.size).toBe(0);
  });

  it('leaves a record the key already holds, and with ownRange a value above the travel the file itself gives', () => {
    const deep = samplePerf({ normalPress: 3.5, normalRelease: 3.5, axisRangeMax: 4000 });
    const bad = samplePerf({ normalPress: 4.5, normalRelease: 4.5, axisRangeMax: 4000 });
    const mpt: Extract<AdvancedRecord, { type: 'MPT' }> = {
      mode: 2, row: 1, col: 0, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [1, 2, 3.4],
    };
    const source: RestoreProfileData = {
      profile: 0, select: null, profileNames: new Map(), lightBase: new Map(), palette: new Map(), ledPages: new Map(),
      keymap: new Map(), perf: new Map([['1,0', deep], ['1,1', bad]]), advanced: new Map([['1,0', mpt]]), rgbSleep: null,
    };
    const short = samplePerf({ axisRangeMax: 3130 });
    const now = new Map([['1,0', short], ['1,1', short]]);

    expect([...fitRestoreSource(source, now, 10).lowered].sort()).toEqual(['1,0', '1,1']);

    // Held as it is, only the travel became shorter: nothing would be written, so nothing is lowered.
    const held = fitRestoreSource(source, new Map([['1,0', { ...deep, axisRangeMax: 3130 }]]), 10, { advancedNow: source.advanced });
    expect(held.lowered.size).toBe(0);
    expect(held.source).toBe(source);

    const file = fitRestoreSource(source, now, 10, { ownRange: true });
    expect([...file.lowered]).toEqual(['1,0']);
    expect(file.source.perf.get('1,1')!.normalPress).toBe(4.5);
  });
});

// ------------------------------------------------------------------ 5. GenericWriteCard hint line

describe('GenericWriteCard willFit hint line', () => {
  function mountCard() {
    const router = createRouter({ history: createMemoryHistory(), routes });
    const w = mount(GenericWriteCard, { global: { plugins: [router] } });
    mounted.push(w);
    return w;
  }

  it('shows nothing before reads exist or when no key needs lowering, and shows k with aria-describedby and 0 frames when needed', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);
    clearToasts();

    const key0 = device.keys[0];
    const key1 = device.keys[1];

    // No key shortened yet -> hint line absent, no aria-describedby, 0 frames on mount.
    const framesBeforeNoNeed = mock.frameLog.length;
    const w1 = mountCard();
    await flushPromises();
    expect(mock.frameLog.length).toBe(framesBeforeNoNeed);
    expect(w1.find('[data-testid="mkbw-restore-baseline-fit"]').exists()).toBe(false);
    expect(w1.find('[data-testid="mkbw-restore-baseline"]').attributes('aria-describedby')).toBeUndefined();
    w1.unmount();

    // Shorten two keys in mock and read them via performance store (notes 04 01 into perfLedger).
    shortenSwitchInMock(mock, key0, 1500);
    shortenSwitchInMock(mock, key1, 1600);
    await usePerformanceStore().load(true);

    const framesBeforeShown = mock.frameLog.length;
    const w2 = mountCard();
    await flushPromises();
    expect(mock.frameLog.length).toBe(framesBeforeShown);

    const hint = w2.find('[data-testid="mkbw-restore-baseline-fit"]');
    expect(hint.exists()).toBe(true);
    expect(hint.text()).toBe(tr('mkbw.restore.willFit', { k: 2 }));
    const btn = w2.find('[data-testid="mkbw-restore-baseline"]');
    expect(btn.attributes('aria-describedby')).toBe(hint.attributes('id'));
    expect(hint.attributes('id')).toBeTruthy();

    await setLocale('en');
    await flushPromises();
    expect(hint.text()).toBe('2 keys will be lowered to fit the switches now in the keyboard.');
    await setLocale('zh');
    await flushPromises();
    expect(hint.text()).toBe('2 个按键将被调低，以适配当前安装的轴体。');
    expect(mock.frameLog.length).toBe(framesBeforeShown);
  });

  it('shows nothing on a new connection before any read of the active profile completes', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const key0 = device.keys[0];
    const nextMock = mock.replug();
    await device.disconnect({ flush: false });
    shortenSwitchInMock(nextMock, key0, 1500);

    // Hold the auto-read at its first 04 01 read so device.init() finishes while profile facts are not ready yet.
    let reached!: () => void;
    const atGate = new Promise<void>((r) => { reached = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const orig = nextMock.getPerformance.bind(nextMock);
    vi.spyOn(nextMock, 'getPerformance').mockImplementationOnce(async (pos) => {
      reached();
      await gate;
      return orig(pos);
    });

    await reconnectMock(nextMock);
    await atGate;
    const framesBefore = nextMock.frameLog.length;
    const w = mountCard();
    await flushPromises();
    expect(nextMock.frameLog.length).toBe(framesBefore);
    expect(w.find('[data-testid="mkbw-restore-baseline-fit"]').exists()).toBe(false);

    release();
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(w.find('[data-testid="mkbw-restore-baseline-fit"]').exists()).toBe(true);
    expect(w.find('[data-testid="mkbw-restore-baseline-fit"]').text()).toBe(tr('mkbw.restore.willFit', { k: 1 }));
  });

  it('shows the willFit hint next to both the journal restore button and the baseline restore button in recovery mode with 0 frames', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const key0 = device.keys[0];
    const beforePerf = samplePerf({ normalPress: 2.5, normalRelease: 2.5, axisRangeMax: 3310 });

    const nextMock = mock.replug();
    await device.disconnect({ flush: false });
    shortenSwitchInMock(nextMock, key0, 1500);
    seedJournalInStorage(kbKey, [
      {
        id: 'old-conn:20',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        state: 'uncertain',
        targets: [{ target: `perf:${key0.row},${key0.col}`, before: beforePerf }],
      },
    ]);

    const { mkbw: mkbw2 } = await reconnectMock(nextMock);
    await mkbw2.waitForFactsRead();

    const framesBeforeMount = nextMock.frameLog.length;
    const w = mountCard();
    await flushPromises();
    expect(nextMock.frameLog.length).toBe(framesBeforeMount);

    const jHint = w.find('[data-testid="mkbw-restore-journal-fit"]');
    const jBtn = w.find('[data-testid="mkbw-restore-journal"]');
    expect(jHint.exists()).toBe(true);
    expect(jHint.text()).toBe(tr('mkbw.restore.willFit', { k: 1 }));
    expect(jBtn.attributes('aria-describedby')).toBe(jHint.attributes('id'));

    const bHint = w.find('[data-testid="mkbw-restore-baseline-fit"]');
    const bBtn = w.find('[data-testid="mkbw-restore-baseline"]');
    expect(bHint.exists()).toBe(true);
    expect(bHint.text()).toBe(tr('mkbw.restore.willFit', { k: 1 }));
    expect(bBtn.attributes('aria-describedby')).toBe(bHint.attributes('id'));

    await setLocale('en');
    await flushPromises();
    expect(jHint.text()).toBe('1 key will be lowered to fit the switches now in the keyboard.');
    expect(nextMock.frameLog.length).toBe(framesBeforeMount);
  });
});

// ------------------------------------------------------------------ 6. Review checks (FIT-fb0dbb7)

const DEEP = { mode: 1 as const, normalPress: 2.8, normalRelease: 2.8, rtFirstTouch: 2.5, rtPress: 1.8, rtRelease: 1.8, pressDeadStroke: 0.8, releaseDeadStroke: 0.8, axisRangeMax: 3310 };
const dksOf = (k: KeyPos): Extract<AdvancedRecord, { type: 'DKS' }> => ({ mode: 1, row: k.row, col: k.col, type: 'DKS', keycodes: [0x04, 0x05, 0, 0], travels: [1, 2, 0, 0], deadzones: [1.0, 3.0] });
/** The maker's page changes only the switch: the distances in the key stay as deep as they were. */
function onlyShorter(mock: GenericMockTransport, k: KeyPos, r: number): void {
  const st = mockStorage(mock);
  for (const b of [st.ram, st.flash]) {
    const a = b.axis.get(`${k.row}:${k.col}`)!;
    b.axis.set(`${k.row}:${k.col}`, { ...a, axisRangeMax: r });
  }
}
describe('values as deep as the switch, resets and other profiles', () => {
  it('a value equal to the travel is not lowered, on and off the grid', () => {
    for (const r of [3443, 3500]) {
      const f = fitPerfToRange(samplePerf({ normalPress: r / 1000, normalRelease: r / 1000 }), r, 10);
      expect(f.lowered).toBe(false);
      expect(f.value.normalPress).toBe(r / 1000);
    }
  });
  it('a dead zone above the travel comes down to its own cap', () => {
    const f = fitPerfToRange(samplePerf({ pressDeadStroke: 1.8, releaseDeadStroke: 1.6 }), 1500, 10);
    expect([f.value.pressDeadStroke, f.value.releaseDeadStroke]).toEqual([1, 1]);
  });
  it('writing the advanced record changes the performance of a key that still held the deep values', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60', { quirks: { tuningReset: true } });
    const k = device.keys[0];
    setPerfInMock(mock, k, samplePerf(DEEP)); setAdvancedInMock(mock, k, { ...dksOf(k), deadzones: [1.0, 1.4] }); await mkbw.rebackupProfile(); clearToasts();
    onlyShorter(mock, k, 1500);
    setAdvancedInMock(mock, k, { mode: 0, row: k.row, col: k.col, type: 'NONE' });
    const from = mkbw.writeLog.length, res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(mkbw.writeLog.slice(from).filter((e) => e.result === 'refused')).toHaveLength(0);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    const p = await mock.getPerformance(k);
    expect([p.normalPress, p.rtPress]).toEqual([1.5, 1.5]);
    expect(res.message).toContain(tr('mkbw.restore.fitted', { k: 1 }));
  });
  it('a key that already holds the deep records is neither written nor announced', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const k = device.keys[0];
    setPerfInMock(mock, k, samplePerf(DEEP)); setAdvancedInMock(mock, k, dksOf(k)); await mkbw.rebackupProfile(); clearToasts();
    onlyShorter(mock, k, 1800);
    const next = mock.replug();
    await device.disconnect({ flush: false });
    const { mkbw: m2 } = await reconnectMock(next);
    await m2.waitForFactsRead();
    await flushPromises();
    expect(m2.restoreFitCount({ kind: 'baseline', profile: 0 })).toBe(0);
    const n = next.frameLog.length, res = await m2.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(writeFramesNoCommit(next, n)).toEqual([]);
    expect(res.message).not.toContain(tr('mkbw.restore.fitted', { k: 1 }));
  });
  it('a file made while the key held values deeper than its switch does not stop half way', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60', { quirks: { tuningReset: true } });
    const k = device.keys[0];
    setPerfInMock(mock, k, samplePerf({ ...DEEP, axisRangeMax: 1500 }));
    setAdvancedInMock(mock, k, { ...dksOf(k), deadzones: [1.0, 1.4] });
    const file = JSON.parse((await mkbw.rebackupProfile()).json) as unknown;
    clearToasts();
    setAdvancedInMock(mock, k, { mode: 0, row: k.row, col: k.col, type: 'NONE' });
    const from = mkbw.writeLog.length;
    const res = await mkbw.restoreFromFile(file);
    expect(res.ok, res.message).toBe(true);
    expect(mkbw.writeLog.slice(from).filter((e) => e.result === 'refused')).toHaveLength(0);
    expect((await mock.getPerformance(k)).normalPress).toBe(1.5);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('no count for a profile that is not the active one', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const k = device.keys[0];
    for (const p of [1, 0]) {
      setPerfInMock(mock, k, samplePerf(DEEP), p);
      await device.switchProfile(p);
      await mkbw.waitForFactsRead();
      await mkbw.rebackupProfile();
    }
    shortenSwitchInMock(mock, k, 1500);
    mkbw.notePerfRead(mkbw.readMark(), 0, k.row, k.col, await mock.getPerformance(k));
    expect(mkbw.restoreFitCount({ kind: 'baseline', profile: 0 })).toBe(1);
    expect(mkbw.restoreFitCount({ kind: 'baseline', profile: 1 })).toBe(0);
  });
});
