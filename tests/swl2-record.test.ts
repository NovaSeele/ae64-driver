// SWL-2 step 2b — pure switch record helpers (`src/lib/switchRecord.ts`),
// D-1/D-2 witness integration with Lock 2, and `useMkbwStore` switch record storage (`ae64:mkb-switch:<kbKey>`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  SWITCH_RECORD_MAX, SWITCH_RECORD_SCHEMA, mergeSwitchCells, parseSwitchRecord, pickWitness,
  restoreTriples, switchCellKey, withFirsts, withGot, withWrote,
} from '../src/lib/switchRecord';
import type { SwitchCellRecord, SwitchRC, SwitchRecordCells, SwitchRecordFile } from '../src/lib/switchRecord';
import { SHARED_SWITCHES } from '../src/data/sharedSwitches';
import { APP_ID, buildExport, parseImport, resetKeys } from '../src/data/appSettings';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { GenericMockTransport, createGenericMock } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { encodePerformance } from '../src/protocol/codec';
import { checkSwitchTarget, createGenericFacts } from '../src/protocol/genericWrite';
import type { ArmedSwitch, GenericFacts, KnownSwitchRow, WriteKind } from '../src/protocol/genericWrite';
import { FW_AXIS } from '../src/protocol/switches';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_SWITCH_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import { JournalSaveError } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

const SHARED_ROW = SHARED_SWITCHES[0];
const SHARED_ROW_2 = SHARED_SWITCHES[1];
const UNLISTED_ID = 0x3001;
const CUSTOM_RC: SwitchRC = { r: 3456, c: 19999 };
const G60_KNOWN_ROW: KnownSwitchRow = { id: UNLISTED_ID, rangeMax: 3310, coefficient: 20000 };
const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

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
    axisV2Id: SHARED_ROW.id,
    axisRangeMax: SHARED_ROW.rangeMax,
    axisCoefficient: SHARED_ROW.coefficient,
    ...overrides,
  };
}

function makeCell(overrides: Partial<SwitchCellRecord> = {}): SwitchCellRecord {
  return {
    id: SHARED_ROW.id,
    first: { r: SHARED_ROW.rangeMax, c: SHARED_ROW.coefficient },
    wrote: [],
    got: [],
    ...overrides,
  };
}

function makeFile(cells: SwitchRecordCells = {}): SwitchRecordFile {
  return { schema: SWITCH_RECORD_SCHEMA, cells };
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

interface MockStorageView {
  ram: {
    axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
    profiles: { perf: Map<string, number[]> }[];
  };
  flash: {
    axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
    profiles: { perf: Map<string, number[]> }[];
  };
}

function setPerfInMock(mock: GenericMockTransport, pos: KeyPos, perf: Performance, profile = 0): void {
  const st = (mock as unknown as { storage: MockStorageView }).storage;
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

async function hydrateGeneric(
  name: 'g60' | 'gmax',
  opts: GenericMockOptions & { keys?: KeyPos[] } = {},
) {
  const { keys = [{ row: 1, col: 0 }, { row: 1, col: 1 }], ...mockOpts } = opts;
  const mock = createGenericMock(name, { latencyMs: 0, ...mockOpts });
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  mock.setSupport('generic');
  await mock.getProfileCount();
  await mock.getActiveProfile();
  await mock.getRtPrecision();
  for (let r = 0; r <= 5; r++) await mock.getLayoutStyle(r);
  const perfs = new Map<string, Performance>();
  for (const k of keys) perfs.set(`${k.row},${k.col}`, await mock.getPerformance(k));
  await mock.readSwitchList();
  return { mock, perfs };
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

async function reconnectFresh(opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock('g60', { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mkbw.waitForFactsRead();
  return { device, mkbw, mock };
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

// ================================================================== 1. parseSwitchRecord

describe('parseSwitchRecord', () => {
  it('accepts valid minimal, full, boundary, and 8-entry records and returns defensive copies', () => {
    expect(parseSwitchRecord(makeFile({}))).toEqual({ schema: 'mkb-switch/1', cells: {} });

    const eightWrote = Array.from({ length: SWITCH_RECORD_MAX }, (_, i) => ({ r: 3200 + i, c: 19000 + i }));
    const eightGot = [
      { r: 0, c: 0 },
      { r: 0xffff, c: 0xffff },
      ...Array.from({ length: SWITCH_RECORD_MAX - 2 }, (_, i) => ({ r: 3100 + i, c: 18000 + i })),
    ];
    const input: SwitchRecordFile = {
      schema: 'mkb-switch/1',
      cells: {
        '0:0,0': {
          id: FW_AXIS.idMin,
          first: { r: FW_AXIS.rangeMin, c: FW_AXIS.coefMin },
          wrote: eightWrote,
          got: eightGot,
        },
        '3:5,20': {
          id: 0xffff,
          first: { r: FW_AXIS.rangeMax, c: 0xffff },
          wrote: [],
          got: [],
          fromProfile: 0,
        },
      },
    };
    const parsed = parseSwitchRecord(input);
    expect(parsed).toEqual(input);

    // Defensive copy: mutating input after parsing does not alter parsed result
    input.cells['0:0,0'].first.r = 4999;
    input.cells['0:0,0'].wrote[0].r = 4999;
    input.cells['0:0,0'].got[0].r = 999;
    expect(parsed!.cells['0:0,0'].first.r).toBe(FW_AXIS.rangeMin);
    expect(parsed!.cells['0:0,0'].wrote[0].r).toBe(3200);
    expect(parsed!.cells['0:0,0'].got[0].r).toBe(0);
  });

  it('rejects every invalid top-level shape, schema version, and extra/missing key', () => {
    const badRoots: unknown[] = [
      null,
      undefined,
      'mkb-switch/1',
      42,
      [],
      {},
      { schema: 'mkb-switch/1' },
      { cells: {} },
      { schema: 'mkb-switch/1', cells: {}, extra: 1 },
      { schema: 'mkb-switch/2', cells: {} },
      { schema: 'mkb-switch/0', cells: {} },
      { schema: 1, cells: {} },
      { schema: 'mkb-switch/1', cells: null },
      { schema: 'mkb-switch/1', cells: [] },
      { schema: 'mkb-switch/1', cells: 'bad' },
    ];
    for (const raw of badRoots) {
      expect(parseSwitchRecord(raw), JSON.stringify(raw)).toBeNull();
    }
  });

  it('rejects every invalid cell key, cell object shape, and field bound', () => {
    const validCell = makeCell({ wrote: [{ r: 3500, c: 19000 }], got: [{ r: 3500, c: 19008 }] });

    // Invalid cell keys
    for (const badKey of [
      '', '1,0', '-1:0,0', '4:0,0', '01:0,0', '0:01,0', '0:0,01',
      '0:6,0', '0:-1,0', '0:0,21', '0:0,-1', '0:1:0', '0:1,0 ', ' 0:1,0', 'constructor',
    ]) {
      expect(parseSwitchRecord({ schema: 'mkb-switch/1', cells: { [badKey]: validCell } }), badKey).toBeNull();
    }
    const protoCells = JSON.parse(`{"__proto__":${JSON.stringify(validCell)}}`) as Record<string, unknown>;
    expect(parseSwitchRecord({ schema: 'mkb-switch/1', cells: protoCells })).toBeNull();

    // Invalid cell objects / missing / extra keys
    const badCells: unknown[] = [
      null,
      [],
      'str',
      { first: validCell.first, wrote: [], got: [] },
      { id: validCell.id, wrote: [], got: [] },
      { id: validCell.id, first: validCell.first, got: [] },
      { id: validCell.id, first: validCell.first, wrote: [] },
      { ...validCell, extra: 1 },
      // Bad id
      { ...validCell, id: 0 },
      { ...validCell, id: FW_AXIS.idMin - 1 },
      { ...validCell, id: 0x10000 },
      { ...validCell, id: 4096.5 },
      { ...validCell, id: Number.NaN },
      { ...validCell, id: '12289' },
      // Bad first (FW_AXIS bounds + exact keys)
      { ...validCell, first: null },
      { ...validCell, first: [] },
      { ...validCell, first: { r: 3500 } },
      { ...validCell, first: { c: 19000 } },
      { ...validCell, first: { r: 3500, c: 19000, extra: 0 } },
      { ...validCell, first: { r: FW_AXIS.rangeMin - 1, c: 19000 } },
      { ...validCell, first: { r: FW_AXIS.rangeMax + 1, c: 19000 } },
      { ...validCell, first: { r: 3500, c: FW_AXIS.coefMin - 1 } },
      { ...validCell, first: { r: 3500, c: 0x10000 } },
      { ...validCell, first: { r: 3500.5, c: 19000 } },
      { ...validCell, first: { r: 3500, c: 19000.1 } },
      // Bad wrote (array, <= 8, FW_AXIS bounds)
      { ...validCell, wrote: 'not-array' },
      { ...validCell, wrote: Array.from({ length: SWITCH_RECORD_MAX + 1 }, (_, i) => ({ r: 3200 + i, c: 19000 })) },
      { ...validCell, wrote: [{ r: FW_AXIS.rangeMin - 1, c: 19000 }] },
      { ...validCell, wrote: [{ r: FW_AXIS.rangeMax + 1, c: 19000 }] },
      { ...validCell, wrote: [{ r: 3500, c: FW_AXIS.coefMin - 1 }] },
      { ...validCell, wrote: [{ r: 3500, c: 0x10000 }] },
      { ...validCell, wrote: [{ r: 3500.2, c: 19000 }] },
      { ...validCell, wrote: [{ r: 3500, c: 19000, z: 1 }] },
      // Bad got (array, <= 8, uint16 bounds)
      { ...validCell, got: null },
      { ...validCell, got: Array.from({ length: SWITCH_RECORD_MAX + 1 }, (_, i) => ({ r: 3200 + i, c: 19000 })) },
      { ...validCell, got: [{ r: -1, c: 19000 }] },
      { ...validCell, got: [{ r: 0x10000, c: 19000 }] },
      { ...validCell, got: [{ r: 3500, c: -1 }] },
      { ...validCell, got: [{ r: 3500, c: 0x10000 }] },
      { ...validCell, got: [{ r: 3500, c: 19000.5 }] },
      { ...validCell, got: [{ r: 3500, c: 19000, extra: true }] },
      // Bad fromProfile
      { ...validCell, fromProfile: 0 }, // same as own profile '0:1,0'
      { ...validCell, fromProfile: -1 },
      { ...validCell, fromProfile: 4 },
      { ...validCell, fromProfile: 1.5 },
      { ...validCell, fromProfile: undefined },
      { ...validCell, fromProfile: '1' },
    ];
    for (const [idx, cell] of badCells.entries()) {
      expect(parseSwitchRecord({ schema: 'mkb-switch/1', cells: { '0:1,0': cell } }), `case #${idx}`).toBeNull();
    }
  });
});

// ================================================================== 2. withFirsts, withWrote, withGot, mergeSwitchCells

describe('withFirsts, withWrote, withGot, and mergeSwitchCells', () => {
  it('withFirsts saves valid reads, skips out-of-bounds/low-id/bad-key reads, never overwrites same id, and replaces on id change', () => {
    const reads = new Map<string, Performance>([
      ['1,0', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000 })],
      ['1,1', samplePerf({ axisV2Id: 0x0fff, axisRangeMax: 3310, axisCoefficient: 20000 })], // id < 0x1000
      ['1,2', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 999, axisCoefficient: 20000 })], // R < FW_AXIS
      ['1,3', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 5001, axisCoefficient: 20000 })], // R > FW_AXIS
      ['1,4', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 4095 })], // c < FW_AXIS
      ['9,0', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000 })], // bad cell key
    ]);
    const initial: SwitchRecordCells = {};
    const step1 = withFirsts(initial, 0, reads);
    expect(initial).toEqual({}); // pure
    expect(Object.keys(step1)).toEqual(['0:1,0']);
    expect(step1['0:1,0']).toEqual({ id: 0x3001, first: { r: 3310, c: 20000 }, wrote: [], got: [] });

    // Invalid profile returns input unchanged
    expect(withFirsts(step1, -1, reads)).toBe(step1);
    expect(withFirsts(step1, 4, reads)).toBe(step1);

    // Same id with different R/c MUST NOT overwrite first, wrote, or got
    const withHistory = withGot(withWrote(step1, '0:1,0', { r: 3500, c: 19000 }), '0:1,0', { r: 3500, c: 19008 });
    const sameIdReads = new Map<string, Performance>([
      ['1,0', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3600, axisCoefficient: 18500 })],
    ]);
    const unchanged = withFirsts(withHistory, 0, sameIdReads);
    expect(unchanged).toBe(withHistory);
    expect(unchanged['0:1,0'].first).toEqual({ r: 3310, c: 20000 });
    expect(unchanged['0:1,0'].wrote).toEqual([{ r: 3500, c: 19000 }]);

    // Changed id (external change on the board) replaces the whole cell record
    const newIdReads = new Map<string, Performance>([
      ['1,0', samplePerf({ axisV2Id: 0x3002, axisRangeMax: 3700, axisCoefficient: 17500 })],
    ]);
    const replaced = withFirsts(withHistory, 0, newIdReads);
    expect(replaced['0:1,0']).toEqual({ id: 0x3002, first: { r: 3700, c: 17500 }, wrote: [], got: [] });
    // Previous object untouched
    expect(withHistory['0:1,0'].id).toBe(0x3001);
  });

  it('withFirsts copies first and sets fromProfile across profiles on a shared switch table only when same cell, same id, and in wrote', () => {
    let cells = withFirsts({}, 0, new Map([
      ['1,0', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000 })],
      ['1,1', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000 })],
      ['1,2', samplePerf({ axisV2Id: 0x3002, axisRangeMax: 3310, axisCoefficient: 20000 })],
    ]));
    cells = withWrote(cells, '0:1,0', { r: 3500, c: 19000 });
    cells = withGot(cells, '0:1,1', { r: 3500, c: 19008 });
    cells = withWrote(cells, '0:1,2', { r: 3500, c: 19000 });

    const prof1Reads = new Map<string, Performance>([
      // Same cell, same id, R/c in profile 0's wrote -> copies first & sets fromProfile: 0
      ['1,0', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3500, axisCoefficient: 19000 })],
      // Same cell, same id, R/c only in profile 0's got (not wrote) -> does NOT copy
      ['1,1', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3500, axisCoefficient: 19008 })],
      // Same cell, DIFFERENT id -> does NOT copy
      ['1,2', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3500, axisCoefficient: 19000 })],
      // Different cell (1,3) with same id & same R/c -> does NOT copy from 1,0
      ['1,3', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3500, axisCoefficient: 19000 })],
    ]);
    const afterP1 = withFirsts(cells, 1, prof1Reads);
    expect(afterP1['1:1,0']).toEqual({
      id: 0x3001,
      first: { r: 3310, c: 20000 },
      wrote: [],
      got: [],
      fromProfile: 0,
    });
    expect(afterP1['1:1,1']).toEqual({ id: 0x3001, first: { r: 3500, c: 19008 }, wrote: [], got: [] });
    expect(afterP1['1:1,2']).toEqual({ id: 0x3001, first: { r: 3500, c: 19000 }, wrote: [], got: [] });
    expect(afterP1['1:1,3']).toEqual({ id: 0x3001, first: { r: 3500, c: 19000 }, wrote: [], got: [] });

    // Chain propagation: write on profile 1, then read profile 2 -> keeps origin fromProfile: 0 and original first
    const afterP1Write = withWrote(afterP1, '1:1,0', { r: 3600, c: 18500 });
    const afterP2 = withFirsts(afterP1Write, 2, new Map([
      ['1,0', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3600, axisCoefficient: 18500 })],
    ]));
    expect(afterP2['2:1,0']).toEqual({
      id: 0x3001,
      first: { r: 3310, c: 20000 },
      wrote: [],
      got: [],
      fromProfile: 0,
    });
    expect(parseSwitchRecord(makeFile(afterP2))).not.toBeNull();
  });

  it('withWrote and withGot keep newest last, deduplicate, cut to 8, and ignore invalid keys/bounds', () => {
    const base = withFirsts({}, 0, new Map([['1,0', samplePerf()]]));

    // Invalid key / unknown cell / invalid RC return input untouched
    expect(withWrote(base, '0:1,1', { r: 3500, c: 19000 })).toBe(base);
    expect(withWrote(base, 'bad', { r: 3500, c: 19000 })).toBe(base);
    expect(withWrote(base, '0:1,0', { r: 999, c: 19000 })).toBe(base);
    expect(withWrote(base, '0:1,0', { r: 3500, c: 4095 })).toBe(base);
    expect(withGot(base, '0:1,1', { r: 0, c: 0 })).toBe(base);
    expect(withGot(base, '0:1,0', { r: -1, c: 0 })).toBe(base);
    expect(withGot(base, '0:1,0', { r: 0x10000, c: 0 })).toBe(base);

    // Deduplication below the cap: re-adding an entry keeps length unchanged and moves it to the end
    let small = withWrote(base, '0:1,0', { r: 3210, c: 19001 });
    small = withWrote(small, '0:1,0', { r: 3220, c: 19002 });
    small = withWrote(small, '0:1,0', { r: 3210, c: 19001 });
    expect(small['0:1,0'].wrote).toEqual([{ r: 3220, c: 19002 }, { r: 3210, c: 19001 }]);

    // Append 10 distinct entries to wrote -> oldest 2 dropped, newest last
    let cur = base;
    for (let i = 1; i <= 10; i++) {
      cur = withWrote(cur, '0:1,0', { r: 3200 + i * 10, c: 19000 + i });
    }
    expect(cur['0:1,0'].wrote).toHaveLength(SWITCH_RECORD_MAX);
    expect(cur['0:1,0'].wrote[0]).toEqual({ r: 3230, c: 19003 });
    expect(cur['0:1,0'].wrote[7]).toEqual({ r: 3300, c: 19010 });

    // Re-adding a middle entry moves it to the end without duplicating or dropping index 0
    const dedup = withWrote(cur, '0:1,0', { r: 3250, c: 19005 });
    expect(dedup['0:1,0'].wrote).toHaveLength(SWITCH_RECORD_MAX);
    expect(dedup['0:1,0'].wrote[0]).toEqual({ r: 3230, c: 19003 });
    expect(dedup['0:1,0'].wrote[7]).toEqual({ r: 3250, c: 19005 });
    expect(dedup['0:1,0'].wrote.filter((x) => x.r === 3250)).toHaveLength(1);

    // Same 8-cut and dedup for got, including 0/0
    let curGot = base;
    curGot = withGot(curGot, '0:1,0', { r: 0, c: 0 });
    for (let i = 1; i <= 9; i++) {
      curGot = withGot(curGot, '0:1,0', { r: 3100 + i * 10, c: 18000 + i });
    }
    expect(curGot['0:1,0'].got).toHaveLength(SWITCH_RECORD_MAX);
    expect(curGot['0:1,0'].got[0]).toEqual({ r: 3120, c: 18002 });
    expect(curGot['0:1,0'].got[7]).toEqual({ r: 3190, c: 18009 });

    const dedupGot = withGot(curGot, '0:1,0', { r: 3120, c: 18002 });
    expect(dedupGot['0:1,0'].got).toHaveLength(SWITCH_RECORD_MAX);
    expect(dedupGot['0:1,0'].got[7]).toEqual({ r: 3120, c: 18002 });
    // Pure: base was never mutated
    expect(base['0:1,0'].wrote).toEqual([]);
    expect(base['0:1,0'].got).toEqual([]);
  });

  it('mergeSwitchCells preserves other tabs cells and combines wrote/got history', () => {
    const tabB: SwitchRecordCells = {
      '0:1,0': makeCell({ wrote: [{ r: 3500, c: 19000 }], got: [{ r: 3500, c: 19008 }] }),
      '0:1,1': makeCell({ wrote: [{ r: 3600, c: 18500 }] }),
    };
    const local: SwitchRecordCells = {
      '0:1,0': makeCell({ wrote: [{ r: 3700, c: 18000 }], got: [{ r: 3700, c: 18004 }] }),
      '0:1,2': makeCell({ wrote: [] }),
    };
    const merged = mergeSwitchCells(tabB, local);
    expect(Object.keys(merged).sort()).toEqual(['0:1,0', '0:1,1', '0:1,2']);
    expect(merged['0:1,0'].wrote).toEqual([{ r: 3500, c: 19000 }, { r: 3700, c: 18000 }]);
    expect(merged['0:1,0'].got).toEqual([{ r: 3500, c: 19008 }, { r: 3700, c: 18004 }]);
    expect(merged['0:1,1'].wrote).toEqual([{ r: 3600, c: 18500 }]);

    // Overlay with different id replaces cell; direct overlay first wins over copied fromProfile
    const baseCopied: SwitchRecordCells = {
      '1:1,0': makeCell({ id: 0x3001, first: { r: 3310, c: 20000 }, fromProfile: 0 }),
      '1:1,1': makeCell({ id: 0x3001, first: { r: 3310, c: 20000 }, wrote: [{ r: 3500, c: 19000 }] }),
    };
    const overDirect: SwitchRecordCells = {
      '1:1,0': makeCell({ id: 0x3001, first: { r: 3400, c: 19500 } }),
      '1:1,1': makeCell({ id: 0x3002, first: { r: 3600, c: 18000 } }),
    };
    const m2 = mergeSwitchCells(baseCopied, overDirect);
    expect(m2['1:1,0'].first).toEqual({ r: 3400, c: 19500 });
    expect(m2['1:1,0'].fromProfile).toBeUndefined();
    expect(m2['1:1,1']).toEqual({ id: 0x3002, first: { r: 3600, c: 18000 }, wrote: [], got: [] });
  });
});

// ================================================================== 3. pickWitness & D-1 / D-2 Lock 2 integration

describe('pickWitness and D-1 / D-2 witness rules', () => {
  function makeFactsFor(perfs: [string, Performance][], profile = 0): GenericFacts {
    const facts = createGenericFacts();
    facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
    facts.profileCount = 4;
    facts.activeProfile = profile;
    facts.switchKind = 'free';
    facts.stepUm = 10;
    for (const [ck, p] of perfs) {
      facts.keyCells.add(ck);
      facts.perf.set(ck, p);
    }
    return facts;
  }

  it('requires all four D-2 conditions, rejects got-only matches, and picks deterministically (this profile first, lowest row/col)', () => {
    const customPerf = samplePerf({
      axisV2Id: SHARED_ROW.id,
      axisRangeMax: CUSTOM_RC.r,
      axisCoefficient: CUSTOM_RC.c,
    });
    const baseCells: SwitchRecordCells = {
      '0:1,2': makeCell({ wrote: [CUSTOM_RC] }),
      '0:1,1': makeCell({ wrote: [CUSTOM_RC] }),
      '1:0,0': makeCell({ wrote: [CUSTOM_RC] }), // lower row/col, but in another profile!
    };
    const perfNow = new Map<string, Performance>([
      ['1,2', customPerf],
      ['1,1', customPerf],
      ['0,0', customPerf],
    ]);

    // Active profile checked BEFORE other profiles, and lowest row/col wins within profile 0
    expect(pickWitness(baseCells, 0, perfNow)).toEqual({
      row: 1,
      col: 1,
      first: { axisV2Id: SHARED_ROW.id, rangeUm: SHARED_ROW.rangeMax, coefficient: SHARED_ROW.coefficient },
      wrote: { rangeUm: CUSTOM_RC.r, coefficient: CUSTOM_RC.c },
    });

    // When active profile has no witness, falls back to same cell in another profile (lowest row/col)
    expect(pickWitness({ '1:0,0': makeCell({ wrote: [CUSTOM_RC] }) }, 0, perfNow)).toEqual({
      row: 0,
      col: 0,
      first: { axisV2Id: SHARED_ROW.id, rangeUm: SHARED_ROW.rangeMax, coefficient: SHARED_ROW.coefficient },
      wrote: { rangeUm: CUSTOM_RC.r, coefficient: CUSTOM_RC.c },
    });

    // Removing each of the 4 conditions in turn yields undefined:
    const oneCell: SwitchRecordCells = { '0:1,0': makeCell({ wrote: [CUSTOM_RC] }) };
    const onePerf = new Map<string, Performance>([['1,0', customPerf]]);
    expect(pickWitness(oneCell, 0, onePerf)).toBeDefined();

    // Condition 1: cell not read in perfNow
    expect(pickWitness(oneCell, 0, new Map())).toBeUndefined();
    // Condition 2: first is NOT a known triple (and no matching knownRows)
    expect(pickWitness(
      { '0:1,0': makeCell({ id: UNLISTED_ID, first: { r: 3310, c: 20000 }, wrote: [CUSTOM_RC] }) },
      0,
      new Map([['1,0', samplePerf({ axisV2Id: UNLISTED_ID, axisRangeMax: CUSTOM_RC.r, axisCoefficient: CUSTOM_RC.c })]]),
    )).toBeUndefined();
    // Condition 3: read id !== rec.id
    expect(pickWitness(
      oneCell,
      0,
      new Map([['1,0', samplePerf({ axisV2Id: SHARED_ROW.id + 1, axisRangeMax: CUSTOM_RC.r, axisCoefficient: CUSTOM_RC.c })]]),
    )).toBeUndefined();
    // Condition 4: present R/c not in wrote
    expect(pickWitness(
      oneCell,
      0,
      new Map([['1,0', samplePerf({ axisV2Id: SHARED_ROW.id, axisRangeMax: CUSTOM_RC.r + 1, axisCoefficient: CUSTOM_RC.c })]]),
    )).toBeUndefined();
    // got NEVER works as a witness
    expect(pickWitness(
      { '0:1,0': makeCell({ wrote: [], got: [CUSTOM_RC] }) },
      0,
      onePerf,
    )).toBeUndefined();

    // Invalid profile and invalid knownRows (outside SWITCH_BOUNDS / id < 0x1000) are rejected
    expect(pickWitness(oneCell, -1, onePerf)).toBeUndefined();
    expect(pickWitness(oneCell, 4, onePerf)).toBeUndefined();
    expect(pickWitness(
      { '0:1,0': makeCell({ id: UNLISTED_ID, first: { r: 2000, c: 20000 }, wrote: [CUSTOM_RC] }) },
      0,
      new Map([['1,0', samplePerf({ axisV2Id: UNLISTED_ID, axisRangeMax: CUSTOM_RC.r, axisCoefficient: CUSTOM_RC.c })]]),
      [{ id: UNLISTED_ID, rangeMax: 2000, coefficient: 20000 }], // rangeMax outside SWITCH_BOUNDS
    )).toBeUndefined();
  });

  it('D-1 / D-2 full scenarios: two keys both custom 3456/19999 -> new connection -> profile 1 shared table -> deleted own list -> witness ignored for first', async () => {
    const keys: KeyPos[] = [{ row: 1, col: 0 }, { row: 1, col: 1 }];
    const startPerf = samplePerf({
      axisV2Id: SHARED_ROW.id,
      axisRangeMax: SHARED_ROW.rangeMax,
      axisCoefficient: SHARED_ROW.coefficient,
    });
    const customPerf = samplePerf({
      axisV2Id: SHARED_ROW.id,
      axisRangeMax: CUSTOM_RC.r,
      axisCoefficient: CUSTOM_RC.c,
    });

    // Build switch record where both keys started on SHARED_ROW and were written to custom 3456/19999
    let cells = withFirsts({}, 0, new Map([['1,0', startPerf], ['1,1', startPerf]]));
    cells = withWrote(cells, '0:1,0', CUSTOM_RC);
    cells = withWrote(cells, '0:1,1', CUSTOM_RC);

    // Scenario A: two keys both custom 3456/19999 on a brand-new connection
    const conn1 = await hydrateGeneric('g60', { keys });
    for (const k of keys) setPerfInMock(conn1.mock, k, customPerf);
    const readNow1 = new Map<string, Performance>();
    for (const k of keys) readNow1.set(`${k.row},${k.col}`, await conn1.mock.getPerformance(k));
    conn1.mock.grantGenericWrites(ALL_KINDS);

    // Without witness, Lock 2 refuses 'list' arm (no key holds a known triple)
    const listTarget: ArmedSwitch = {
      profile: 0,
      row: 1,
      col: 1,
      axisV2Id: SHARED_ROW.id,
      rangeUm: SHARED_ROW_2.rangeMax,
      coefficient: SHARED_ROW_2.coefficient,
      origin: 'list',
    };
    const framesBefore = conn1.mock.frameLog.length;
    expect(() => conn1.mock.armSwitchTarget(listTarget)).toThrow(/known switch triple/);
    expect(conn1.mock.frameLog.length).toBe(framesBefore);

    // With pickWitness, 'list' arm succeeds!
    const witness1 = pickWitness(cells, 0, readNow1);
    expect(witness1).toBeDefined();
    expect(() => conn1.mock.armSwitchTarget(listTarget, { witness: witness1 })).not.toThrow();
    expect(conn1.mock.switchArmed).toBe(true);
    conn1.mock.disarmSwitchTarget();

    // 'first' arm succeeds with no witness, AND a witness (valid or bogus) changes nothing for 'first'
    const firstsMap = new Map([
      ['1,0', { axisV2Id: SHARED_ROW.id, rangeUm: SHARED_ROW.rangeMax, coefficient: SHARED_ROW.coefficient }],
    ]);
    const firstTarget: ArmedSwitch = {
      profile: 0,
      row: 1,
      col: 0,
      axisV2Id: SHARED_ROW.id,
      rangeUm: SHARED_ROW.rangeMax,
      coefficient: SHARED_ROW.coefficient,
      origin: 'first',
    };
    expect(() => conn1.mock.armSwitchTarget(firstTarget, { firsts: firstsMap })).not.toThrow();
    conn1.mock.disarmSwitchTarget();
    expect(() => conn1.mock.armSwitchTarget(firstTarget, {
      firsts: firstsMap,
      witness: { row: 1, col: 0, first: { axisV2Id: 0x9999, rangeUm: 3333, coefficient: 19999 }, wrote: { rangeUm: 1, coefficient: 1 } },
    })).not.toThrow();
    conn1.mock.disarmSwitchTarget();

    // Scenario B: second profile (profile 1) with one shared table — record only has profile 0
    conn1.mock.setHardwareProfile(1);
    expect(await conn1.mock.getActiveProfile()).toBe(1);
    const readP1 = new Map<string, Performance>();
    for (const k of keys) readP1.set(`${k.row},${k.col}`, await conn1.mock.getPerformance(k));
    const witnessP1 = pickWitness(cells, 1, readP1);
    expect(witnessP1).toBeDefined();
    expect(() => conn1.mock.armSwitchTarget({ ...listTarget, profile: 1 }, { witness: witnessP1 })).not.toThrow();
    conn1.mock.disarmSwitchTarget();

    // Scenario C: own list deleted — board started on G60_KNOWN_ROW (unlisted in SHARED_SWITCHES), moved to 3456/19999
    const unlistedStart = samplePerf({ axisV2Id: UNLISTED_ID, axisRangeMax: 3310, axisCoefficient: 20000 });
    const unlistedCustom = samplePerf({ axisV2Id: UNLISTED_ID, axisRangeMax: CUSTOM_RC.r, axisCoefficient: CUSTOM_RC.c });
    let ownCells = withFirsts({}, 0, new Map([['1,0', unlistedStart], ['1,1', unlistedStart]]));
    ownCells = withWrote(ownCells, '0:1,0', CUSTOM_RC);
    ownCells = withWrote(ownCells, '0:1,1', CUSTOM_RC);
    const ownPerfNow = new Map([['1,0', unlistedCustom], ['1,1', unlistedCustom]]);
    const ownFacts = makeFactsFor([['1,0', unlistedCustom], ['1,1', unlistedCustom]]);

    // With own list present: witness found & 'list' target passes Lock 2
    const ownWitness = pickWitness(ownCells, 0, ownPerfNow, [G60_KNOWN_ROW]);
    expect(ownWitness).toBeDefined();
    expect(checkSwitchTarget(
      { profile: 0, row: 1, col: 0, axisV2Id: UNLISTED_ID, rangeUm: 3500, coefficient: 19000, origin: 'list' },
      ownFacts,
      { knownRows: [G60_KNOWN_ROW], witness: ownWitness },
    )).toBeNull();

    // Own list deleted: 'list' witness is undefined (shared rows only -> refused), 'first' STILL passes (D-1)
    expect(pickWitness(ownCells, 0, ownPerfNow, [])).toBeUndefined();
    expect(checkSwitchTarget(
      { profile: 0, row: 1, col: 0, axisV2Id: UNLISTED_ID, rangeUm: 3500, coefficient: 19000, origin: 'list' },
      ownFacts,
      { knownRows: [], witness: ownWitness },
    )).toMatch(/known switch triple/);
    expect(checkSwitchTarget(
      { profile: 0, row: 1, col: 0, axisV2Id: UNLISTED_ID, rangeUm: 3310, coefficient: 20000, origin: 'first' },
      ownFacts,
      { firsts: new Map([['1,0', { axisV2Id: UNLISTED_ID, rangeUm: 3310, coefficient: 20000 }]]) },
    )).toBeNull();
  });
});

// ================================================================== 4. restoreTriples

describe('restoreTriples', () => {
  it('includes a cell iff all 5 conditions hold (including got 0/0, R-only diff, c-only diff)', () => {
    const bef = samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000 });
    let cells = withFirsts({}, 0, new Map([['1,0', bef], ['1,1', bef], ['1,2', bef], ['1,3', bef]]));
    cells = withWrote(cells, '0:1,0', { r: 3500, c: 19000 });
    cells = withWrote(cells, '0:1,1', { r: 3500, c: 20000 }); // R-only diff
    cells = withWrote(cells, '0:1,2', { r: 3310, c: 19500 }); // c-only diff
    cells = withGot(cells, '0:1,3', { r: 0, c: 0 }); // zeroed by board -> still restorable via got!

    const beforeMap = new Map<string, Performance>([
      ['1,0', bef],
      ['1,1', bef],
      ['1,2', bef],
      ['1,3', bef],
    ]);
    const rereadMap = new Map<string, Performance>([
      ['1,0', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3500, axisCoefficient: 19000 })],
      ['1,1', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3500, axisCoefficient: 20000 })],
      ['1,2', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 19500 })],
      ['1,3', samplePerf({ axisV2Id: 0x3001, axisRangeMax: 0, axisCoefficient: 0 })],
    ]);

    const res = restoreTriples(cells, 0, beforeMap, rereadMap);
    expect([...res.keys()].sort()).toEqual(['1,0', '1,1', '1,2', '1,3']);
    for (const k of ['1,0', '1,1', '1,2', '1,3']) {
      expect(res.get(k)).toEqual({ axisV2Id: 0x3001, rangeUm: 3310, coefficient: 20000 });
    }
  });

  it('omits any cell when any single condition fails', () => {
    const bef = samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 20000 });
    const rereadWrote = samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3500, axisCoefficient: 19000 });
    const cells = withWrote(withFirsts({}, 0, new Map([['1,0', bef]])), '0:1,0', { r: 3500, c: 19000 });

    // Baseline passes
    expect(restoreTriples(cells, 0, new Map([['1,0', bef]]), new Map([['1,0', rereadWrote]])).size).toBe(1);

    // 1. before outside FW_AXIS or low id
    for (const badBefore of [
      samplePerf({ axisV2Id: 0x0fff, axisRangeMax: 3310, axisCoefficient: 20000 }),
      samplePerf({ axisV2Id: 0x3001, axisRangeMax: 0, axisCoefficient: 20000 }),
      samplePerf({ axisV2Id: 0x3001, axisRangeMax: 999, axisCoefficient: 20000 }),
      samplePerf({ axisV2Id: 0x3001, axisRangeMax: 5001, axisCoefficient: 20000 }),
      samplePerf({ axisV2Id: 0x3001, axisRangeMax: 3310, axisCoefficient: 4095 }),
    ]) {
      expect(restoreTriples(cells, 0, new Map([['1,0', badBefore]]), new Map([['1,0', rereadWrote]])).size).toBe(0);
    }

    // 2. Wrong profile (record is for profile 0, asking for profile 1) or missing cell record
    expect(restoreTriples(cells, 1, new Map([['1,0', bef]]), new Map([['1,0', rereadWrote]])).size).toBe(0);
    expect(restoreTriples({}, 0, new Map([['1,0', bef]]), new Map([['1,0', rereadWrote]])).size).toBe(0);
    expect(restoreTriples(cells, 4, new Map([['1,0', bef]]), new Map([['1,0', rereadWrote]])).size).toBe(0);

    // 3. id mismatch (reread vs before, or record vs before)
    expect(restoreTriples(
      cells,
      0,
      new Map([['1,0', bef]]),
      new Map([['1,0', { ...rereadWrote, axisV2Id: 0x3002 }]]),
    ).size).toBe(0);
    const diffRecId: SwitchRecordCells = {
      '0:1,0': { ...cells['0:1,0'], id: 0x3002 },
    };
    expect(restoreTriples(diffRecId, 0, new Map([['1,0', bef]]), new Map([['1,0', rereadWrote]])).size).toBe(0);

    // 4. reread R/c NOT in wrote or got
    expect(restoreTriples(
      cells,
      0,
      new Map([['1,0', bef]]),
      new Map([['1,0', { ...rereadWrote, axisCoefficient: 19001 }]]),
    ).size).toBe(0);

    // 5. before R/c equals reread R/c (even if in wrote)
    const cellsWithSame = withWrote(cells, '0:1,0', { r: 3310, c: 20000 });
    expect(restoreTriples(cellsWithSame, 0, new Map([['1,0', bef]]), new Map([['1,0', bef]])).size).toBe(0);

    // Missing in reread
    expect(restoreTriples(cells, 0, new Map([['1,0', bef]]), new Map()).size).toBe(0);
  });
});

// ================================================================== 5. useMkbwStore switch record storage

describe('useMkbwStore switch record storage (ae64:mkb-switch:<kbKey>)', () => {
  it('saves firsts in one localStorage.setItem call, tracks wrote/got, merges with another tab, and sends 0 HID frames', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_SWITCH_PREFIX}${kbKey}`;

    expect(mkbw.switchRecordState).toBe('none');
    expect(mkbw.switchRecord).toEqual({});

    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const p0 = await mock.getPerformance(k0);
    const p1 = await mock.getPerformance(k1);
    const reads = new Map<string, Performance>([
      [`${k0.row},${k0.col}`, p0],
      [`${k1.row},${k1.col}`, p1],
    ]);

    const framesBefore = mock.frameLog.length;
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    mkbw.saveSwitchFirsts(0, reads);
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(setItemSpy).toHaveBeenCalledWith(storageKey, expect.any(String));
    expect(mock.frameLog.length).toBe(framesBefore);
    setItemSpy.mockRestore();

    expect(mkbw.switchRecordState).toBe('ok');
    const key0 = switchCellKey(0, `${k0.row},${k0.col}`);
    const key1 = switchCellKey(0, `${k1.row},${k1.col}`);
    expect(mkbw.switchRecord[key0].first).toEqual({ r: p0.axisRangeMax, c: p0.axisCoefficient });
    expect(mkbw.switchRecord[key1].first).toEqual({ r: p1.axisRangeMax, c: p1.axisCoefficient });

    // saveSwitchWrote & saveSwitchGot (0 HID frames)
    mkbw.saveSwitchWrote(0, `${k0.row},${k0.col}`, { r: 3500, c: 19000 });
    mkbw.saveSwitchGot(0, `${k0.row},${k0.col}`, { r: 3500, c: 19008 });
    expect(mock.frameLog.length).toBe(framesBefore);
    expect(mkbw.switchRecord[key0].wrote).toEqual([{ r: 3500, c: 19000 }]);
    expect(mkbw.switchRecord[key0].got).toEqual([{ r: 3500, c: 19008 }]);

    // Another tab writes a different cell AND another wrote on key0 directly to localStorage
    const rawFromStorage = JSON.parse(localStorage.getItem(storageKey)!) as SwitchRecordFile;
    const k2 = device.keys[2];
    const key2 = switchCellKey(0, `${k2.row},${k2.col}`);
    rawFromStorage.cells[key2] = makeCell({ id: p0.axisV2Id, first: { r: 3310, c: 20000 }, wrote: [{ r: 3600, c: 18500 }] });
    rawFromStorage.cells[key0].wrote.push({ r: 3550, c: 18800 });
    localStorage.setItem(storageKey, JSON.stringify(rawFromStorage));

    // Our saveSwitchWrote re-reads storage before saving, keeping Tab B's cell and wrote entry
    mkbw.saveSwitchWrote(0, `${k0.row},${k0.col}`, { r: 3700, c: 18000 });
    const afterMerge = parseSwitchRecord(JSON.parse(localStorage.getItem(storageKey)!))!;
    expect(afterMerge.cells[key2]).toBeDefined();
    expect(afterMerge.cells[key2].wrote).toEqual([{ r: 3600, c: 18500 }]);
    expect(afterMerge.cells[key0].wrote).toEqual([
      { r: 3500, c: 19000 },
      { r: 3550, c: 18800 },
      { r: 3700, c: 18000 },
    ]);

    // Calling saveSwitchWrote for a cell with no first throws JournalSaveError with 0 HID frames
    expect(() => mkbw.saveSwitchWrote(1, `${k0.row},${k0.col}`, { r: 3500, c: 19000 })).toThrow(JournalSaveError);
    expect(mock.frameLog.length).toBe(framesBefore);
  });

  it('throws JournalSaveError when storage throws on saveSwitchFirsts/saveSwitchWrote (0 HID frames); saveSwitchGot never throws, keeps page memory, and flushes later', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_SWITCH_PREFIX}${kbKey}`;
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const p0 = await mock.getPerformance(k0);
    const framesBefore = mock.frameLog.length;

    // Storage throws on saveSwitchFirsts -> JournalSaveError, 0 HID frames
    const failSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    expect(() => mkbw.saveSwitchFirsts(0, new Map([[cell0, p0]]))).toThrow(JournalSaveError);
    expect(mock.frameLog.length).toBe(framesBefore);
    failSet.mockRestore();

    // Save firsts cleanly, then fail storage on saveSwitchWrote -> JournalSaveError, 0 frames
    mkbw.saveSwitchFirsts(0, new Map([[cell0, p0]]));
    const failWrote = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    expect(() => mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 })).toThrow(JournalSaveError);
    expect(mock.frameLog.length).toBe(framesBefore);

    // saveSwitchGot NEVER throws when setItem fails; keeps got in page memory!
    expect(() => mkbw.saveSwitchGot(0, cell0, { r: 3500, c: 19008 })).not.toThrow();
    expect(mkbw.switchRecordState).toBe('ok');
    expect(mkbw.switchRecord[switchCellKey(0, cell0)].got).toEqual([{ r: 3500, c: 19008 }]);
    // Storage still has the pre-failure record without got
    expect(parseSwitchRecord(JSON.parse(localStorage.getItem(storageKey)!))!.cells[switchCellKey(0, cell0)].got).toEqual([]);
    failWrote.mockRestore();

    // Once storage recovers and keyboard reconnects in the same page, dirty switch record flushes cleanly
    await device.disconnect({ flush: false });
    await reconnectFresh();
    expect(parseSwitchRecord(JSON.parse(localStorage.getItem(storageKey)!))!.cells[switchCellKey(0, cell0)].got).toEqual([
      { r: 3500, c: 19008 },
    ]);
  });

  it('never overwrites an unreadable or newer switch record, treats it as absent, and does not break ordinary writes', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_SWITCH_PREFIX}${kbKey}`;
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const p0 = await mock.getPerformance(k0);

    for (const rawBad of ['{not valid json', JSON.stringify({ schema: 'mkb-switch/2', cells: {} })]) {
      localStorage.setItem(storageKey, rawBad);
      // Re-read on reconnect
      await device.disconnect({ flush: false });
      const re = await reconnectFresh();

      expect(mkbw.switchRecordState).toBe('unreadable');
      expect(mkbw.switchRecord).toEqual({});

      const framesBefore = re.mock.frameLog.length;
      expect(() => mkbw.saveSwitchFirsts(0, new Map([[cell0, p0]]))).toThrow(JournalSaveError);
      expect(() => mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 })).toThrow(JournalSaveError);
      expect(re.mock.frameLog.length).toBe(framesBefore);
      expect(localStorage.getItem(storageKey)).toBe(rawBad);

      // saveSwitchGot and recordSwitchSpread do not throw and never overwrite storage
      expect(() => mkbw.saveSwitchGot(0, cell0, { r: 3500, c: 19008 })).not.toThrow();
      expect(localStorage.getItem(storageKey)).toBe(rawBad);
      expect(() => mkbw.recordSwitchSpread(0, [{
        row: k0.row,
        col: k0.col,
        before: p0,
        now: { ...p0, axisRangeMax: 3500, axisCoefficient: 19000 },
      }])).not.toThrow();
      expect(localStorage.getItem(storageKey)).toBe(rawBad);
      expect(mkbw.switchRecordState).toBe('unreadable');
      expect(mkbw.switchRecord).toEqual({});
      // Journal stray entry WAS recorded even though switch record is unreadable
      expect(mkbw.journal.some((e) => e.state === 'stray' && e.targets[0]?.target === `perf:${cell0}`)).toBe(true);

      // Clean journal before next loop iteration
      await mkbw.keepCurrentValues();
      expect(localStorage.getItem(storageKey)).toBe(rawBad);
    }
  });

  it('recordSwitchSpread adds a stray journal entry and got for each changed key in one save', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_SWITCH_PREFIX}${kbKey}`;
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const p0 = await mock.getPerformance(k0);
    const p1 = await mock.getPerformance(k1);

    mkbw.saveSwitchFirsts(0, new Map([[`${k0.row},${k0.col}`, p0], [`${k1.row},${k1.col}`, p1]]));
    mkbw.recordSwitchSpread(0, [
      { row: k0.row, col: k0.col, before: p0, now: { ...p0, axisRangeMax: 3500, axisCoefficient: 19000 } },
      { row: k1.row, col: k1.col, before: p1, now: { ...p1, axisRangeMax: 3500, axisCoefficient: 19008 } },
    ]);

    expect(mkbw.journal).toHaveLength(2);
    expect(mkbw.journal.every((e) => e.state === 'stray' && e.kind === 'perf' && e.applied === 'onCommit')).toBe(true);
    expect(mkbw.journal.map((e) => e.targets[0].target)).toEqual([
      `perf:${k0.row},${k0.col}`,
      `perf:${k1.row},${k1.col}`,
    ]);

    const stored = parseSwitchRecord(JSON.parse(localStorage.getItem(storageKey)!))!;
    expect(stored.cells[switchCellKey(0, `${k0.row},${k0.col}`)].got).toEqual([{ r: 3500, c: 19000 }]);
    expect(stored.cells[switchCellKey(0, `${k1.row},${k1.col}`)].got).toEqual([{ r: 3500, c: 19008 }]);
  });

  it('keeps switch records in per-connection page memory only on a noserial board (nothing in localStorage)', async () => {
    const zeroSerial = '000000000000000000000000';
    const { device, mkbw, mock } = await connectAndEnable('g60', { quirks: { serial: zeroSerial } });
    expect(mkbw.activeNoSerial).toBe(true);

    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const p0 = await mock.getPerformance(k0);

    mkbw.saveSwitchFirsts(0, new Map([[cell0, p0]]));
    mkbw.saveSwitchWrote(0, cell0, { r: 3500, c: 19000 });
    mkbw.saveSwitchGot(0, cell0, { r: 3500, c: 19008 });

    expect(mkbw.switchRecordState).toBe('ok');
    expect(mkbw.switchRecord[switchCellKey(0, cell0)].wrote).toEqual([{ r: 3500, c: 19000 }]);
    expect(mkbw.switchRecord[switchCellKey(0, cell0)].got).toEqual([{ r: 3500, c: 19008 }]);

    // Nothing written to localStorage under ae64:mkb-switch:*
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.key(i)).not.toMatch(/^ae64:mkb-switch:/);
    }

    // Disconnecting drops the connection's in-memory record; next connection starts fresh
    mkbw.recordSwitchSpread(0, [{
      row: k0.row,
      col: k0.col,
      before: p0,
      now: { ...p0, axisRangeMax: 3500, axisCoefficient: 19016 },
    }]);
    expect(mkbw.switchRecord[switchCellKey(0, cell0)].got).toEqual([
      { r: 3500, c: 19008 },
      { r: 3500, c: 19016 },
    ]);
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.key(i)).not.toMatch(/^ae64:mkb-switch:/);
    }

    await device.disconnect({ flush: false });
    await reconnectFresh({ quirks: { serial: zeroSerial } });
    expect(mkbw.switchRecordState).toBe('none');
    expect(mkbw.switchRecord).toEqual({});
  });

  it('guards non-generic / disconnected states and reports deferred saveSwitchGot failure on board stop', async () => {
    const mkbw = useMkbwStore();
    expect(mkbw.switchRecordState).toBe('none');
    expect(mkbw.switchRecord).toEqual({});
    expect(() => mkbw.saveSwitchFirsts(0, new Map())).toThrow(JournalSaveError);
    expect(() => mkbw.saveSwitchWrote(0, '1,0', { r: 3500, c: 19000 })).toThrow(JournalSaveError);
    expect(() => mkbw.saveSwitchGot(0, '1,0', { r: 3500, c: 19008 })).not.toThrow();
    expect(() => mkbw.recordSwitchSpread(0, [])).not.toThrow();

    // Deferred failure in saveSwitchGot is reported in toast on board stop (just like journalUpdate)
    const { device, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const cell0 = `${k0.row},${k0.col}`;
    const p0 = await mock.getPerformance(k0);
    mkbw.saveSwitchFirsts(0, new Map([[cell0, p0]]));
    const failSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    mkbw.saveSwitchGot(0, cell0, { r: 3500, c: 19008 });
    failSet.mockRestore();

    // Trigger a board stop (mock mismatchOn a perf write) to observe deferred storage-failed message
    clearToasts();
    mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x02 ? [...req] : undefined));
    const sync = (await import('../src/stores/sync')).useSyncStore();
    const ok = await sync.runGenericBatch([{
      key: `test:perf:${cell0}`,
      group: 2,
      profile: 0,
      kind: 'perf',
      atOnce: false,
      label: 'key 0',
      targets: [{ target: `perf:${cell0}`, before: p0 }],
      write: async (t) => { await t.setPerformance(k0, { ...p0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance(k0)).normalPress === 1.5,
    }]);
    mock.setReplyOverride(undefined);
    expect(ok).toBe(false);
    const toasts = useToast().items.value.map((x) => x.text).join('\n');
    expect(toasts).toContain(tr('mkbw.storage.stopSaveFailed'));
  });

  it('never exports, imports, or resets ae64:mkb-switch:<kbKey> through appSettings', () => {
    const switchKey = `${MKBW_SWITCH_PREFIX}00f00001:102030405060708090a0b0c0`;
    const payload = JSON.stringify(makeFile({ '0:1,0': makeCell() }));
    localStorage.setItem(switchKey, payload);
    localStorage.setItem('ae64.theme', 'dark');

    const exported = buildExport();
    const parsedExport = JSON.parse(exported.json) as { data: Record<string, string> };
    expect(Object.keys(parsedExport.data)).not.toContain(switchKey);

    const importText = JSON.stringify({ app: APP_ID, version: '0.5.0', savedAt: '2026-12-23T00:00:00Z', data: { [switchKey]: payload } });
    const imp = parseImport(importText, importText.length);
    expect(imp.ok).toBe(false);
    if (!imp.ok) expect(imp.error).toBe('errKeys');

    const toReset = resetKeys();
    expect(toReset).toContain('ae64.theme');
    expect(toReset).not.toContain(switchKey);
  });
});
