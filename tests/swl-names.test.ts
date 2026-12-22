// SWL: switch identity, shared rows, swatchForKeySwitch, learnable, stale Pink Lotus migration,
// generic & forced-generic 0-HID guard, and Starry Pupil moved id (2128 -> 18560).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { GenericMockTransport, MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import type { GenericMockName, Performance } from '../src/protocol';
import { read16 } from '../src/protocol/codec';
import { FW_BOARD_MAX } from '../src/protocol/firmware';
import {
  MOVED_SWITCH, currentSwitchId, findSwitch, renewTriple, switchCatalogFor,
} from '../src/protocol/switches';
import {
  CUSTOM_SWITCHES_KEY, GENERIC_UID, fallbackId, readCustomSwitches, readyToCustomLike,
  setAssignments, userToCustomLike,
} from '../src/data/customSwitch';
import type { CustomSwitch } from '../src/data/customSwitch';
import { saveBackup, writeAllBackups } from '../src/data/axisBackup';
import type { Triple } from '../src/data/axisBackup';
import { READY_SWITCHES } from '../src/data/readySwitches';
import { findShared, sharedById, sharedToCustomLike } from '../src/data/sharedSwitches';
import { identityOrder, swatchForKeySwitch } from '../src/components/performance/switchGroups';
import { useDeviceStore } from '../src/stores/device';
import { useFirmwareStore } from '../src/stores/firmware';
import { useHistoryStore } from '../src/stores/history';
import { useSyncStore } from '../src/stores/sync';
import { usePerformanceStore } from '../src/stores/performance';
import { locale } from '../src/i18n/locale';

const key = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!;
const W = key('W');
const A = key('A');
const S = key('S');
const D = key('D');
const Q = key('Q');

const PINK_LOTUS = findShared('r-wuque-ws-flux-pink-lotus')!; // 14240, 3443 / 21888 (extra maker row)
const PINK_LOTUS_LIKE = sharedToCustomLike(PINK_LOTUS);
const STARRY_PUPIL = sharedById(18560)!; // 18560, 3600 / 20224 (Max-only, moved from 2128)
const SAKURA = sharedById(13184)!; // 13184, 3625 / 22200 (Pro-only)
const RGB_KING = sharedById(8224)!; // 8224, 3390 / 20100 (shares R/c with Wukong HE 12464)
const UR_ICE = sharedById(12432)!; // 12432, 3310 / 20500 (unique R/c)
const AK_ASTRO = readyToCustomLike(READY_SWITCHES.find((r) => r.uid === 'r-akko-astroaim')!); // 3500 / 17536

const OWN_UNIQUE: CustomSwitch = {
  uid: 'u-000000000101',
  name: 'Own Unique',
  maker: 'Lab',
  travelUm: 3456,
  rangeUm: 3456,
  coefficient: 19123,
  curve: { kind: 'manual' },
  color: '#4f8ef7',
  note: '',
};
const OWN_OUT_OF_BOUNDS: CustomSwitch = {
  uid: 'u-000000000102',
  name: 'Long Travel Own',
  maker: 'Lab',
  travelUm: 4500,
  rangeUm: 4500,
  coefficient: 15000,
  curve: { kind: 'manual' },
  color: '#5cc27a',
  note: '',
};
const OWN_COLLIDE_PINK: CustomSwitch = {
  uid: 'u-000000000103',
  name: 'Clone Pink',
  maker: 'Lab',
  travelUm: 3443,
  rangeUm: 3443,
  coefficient: 21888,
  curve: { kind: 'manual' },
  color: '',
  note: '',
};
const OWN_STARRY_ASSIGN: CustomSwitch = {
  uid: 'u-000000000104',
  name: 'My Starry Clone',
  maker: 'Lab',
  travelUm: 3600,
  rangeUm: 3600,
  coefficient: 20224,
  curve: { kind: 'manual' },
  color: '#f2c94c',
  note: '',
};

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function spyExchange(mock: MockTransport) {
  return vi.spyOn(mock as unknown as { exchange: (frame: Uint8Array) => Promise<Uint8Array> }, 'exchange');
}

/** Extracts the written axisV2Id from every `04 02` frame captured by spyExchange. */
function writtenPerfIds(spy: ReturnType<typeof spyExchange>): number[] {
  return spy.mock.calls
    .map(([f]) => f)
    .filter((f) => f[0] === 0x04 && f[1] === 0x02)
    .map((f) => read16(f, 21));
}

function setAxis(mock: MockTransport, k: typeof W, ax: { axisV2Id: number; axisRangeMax: number; axisCoefficient: number; calibrate?: number }) {
  const m = mock as unknown as { axis: Map<string, { axisV2Id: number; axisRangeMax: number; axisCoefficient: number; calibrate: number }> };
  const cur = m.axis.get(`${k.row}:${k.col}`)!;
  cur.axisV2Id = ax.axisV2Id;
  cur.axisRangeMax = ax.axisRangeMax;
  cur.axisCoefficient = ax.axisCoefficient;
  if (ax.calibrate !== undefined) cur.calibrate = ax.calibrate;
}

async function setupDemo(seed: 'max' | 'pro' = 'max') {
  const device = useDeviceStore();
  await device.connectDemo(seed);
  const mock = device.transport as MockTransport;
  const perf = usePerformanceStore();
  await perf.load();
  return { device, mock, perf };
}

async function setupGeneric(name: GenericMockName = 'g60') {
  const device = useDeviceStore();
  await device.connectGenericMock(name, { latencyMs: 0 });
  const mock = device.transport as GenericMockTransport;
  const perf = usePerformanceStore();
  await perf.load();
  return { device, mock, perf };
}

let restorePoll: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
  locale.value = 'vi';
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  await useDeviceStore().disconnect({ flush: false });
  restorePoll?.();
  restorePoll = null;
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('SWL switchIdentity on AE64 Max mock', () => {
  it('resolves assignment, exact board/shared triples, unique foreign-id R/c, ambiguity, own switches, lost, moved 2128, and c=0', async () => {
    const { device, perf } = await setupDemo('max');
    const serial = device.info!.serialHex;
    const skyline = findSwitch(perf.catalog, 13472)!; // 3500 / 17536
    const maxStarry = findSwitch(perf.catalog, 18560)!; // 3600 / 20224
    const setVal = (id: number, patch: Partial<Performance>) => {
      perf.values = { ...perf.values, [id]: { ...perf.values[id], ...patch } };
    };

    // 1. Lost (R < 1000) beats assignment
    setAssignments(serial, [W.id], PINK_LOTUS.uid);
    perf.reloadCustomSwitches();
    setVal(W.id, { axisV2Id: PINK_LOTUS.id, axisRangeMax: 999, axisCoefficient: PINK_LOTUS.coefficient });
    expect(perf.keySwitch(W.id)).toEqual({
      kind: 'lost',
      triple: { axisV2Id: PINK_LOTUS.id, axisRangeMax: 999, axisCoefficient: PINK_LOTUS.coefficient },
    });

    // 2. Assignment wins over exact board triple and over shared row
    setAssignments(serial, [W.id], AK_ASTRO.uid);
    perf.reloadCustomSwitches();
    setVal(W.id, { axisV2Id: skyline.id, axisRangeMax: skyline.rangeMax, axisCoefficient: skyline.coefficient });
    expect(perf.keySwitch(W.id)).toMatchObject({ kind: 'custom', assigned: true, custom: { uid: AK_ASTRO.uid } });
    perf.forgetKeys([W.id]);

    // 3a. Exact board-list triple -> catalog (board entry)
    expect(perf.keySwitch(W.id)).toEqual({ kind: 'catalog', entry: skyline });

    // 3b. Exact shared-only triple (Pro-only 13184 and extra 14240) -> catalog (shared entry)
    setVal(A.id, { axisV2Id: SAKURA.id, axisRangeMax: SAKURA.rangeMax, axisCoefficient: SAKURA.coefficient });
    expect(perf.keySwitch(A.id)).toEqual({ kind: 'catalog', entry: SAKURA });
    setVal(S.id, { axisV2Id: PINK_LOTUS.id, axisRangeMax: PINK_LOTUS.rangeMax, axisCoefficient: PINK_LOTUS.coefficient });
    expect(perf.keySwitch(S.id)).toEqual({ kind: 'catalog', entry: PINK_LOTUS });

    // 3c. Starry Pupil: exact triple with 18560 OR moved old id 2128/3600/20224 -> catalog 18560 entry
    setVal(D.id, { axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });
    expect(perf.keySwitch(D.id)).toEqual({ kind: 'catalog', entry: maxStarry });
    setVal(Q.id, { axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224 });
    expect(perf.keySwitch(Q.id)).toEqual({ kind: 'catalog', entry: maxStarry });

    // 4a. Unique R/c with foreign id -> custom (assigned: false), and swatchForKeySwitch uses shared photo/colour (not custom pencil)
    setVal(W.id, { axisV2Id: 99999, axisRangeMax: PINK_LOTUS.rangeMax, axisCoefficient: PINK_LOTUS.coefficient });
    const ksForeign = perf.keySwitch(W.id);
    expect(ksForeign).toEqual({
      kind: 'custom',
      custom: PINK_LOTUS_LIKE,
      triple: { axisV2Id: 99999, axisRangeMax: 3443, axisCoefficient: 21888 },
      assigned: false,
    });
    expect(swatchForKeySwitch(ksForeign, [])).toEqual({ color: PINK_LOTUS.color, id: PINK_LOTUS.id });

    // 4b. Ambiguous R/c (pair of shared rows: 3390/20100 = RGB King + Wukong HE; shared + ready: 3430/22800 = Jade + WS Dash HE) -> unnamed (not named)
    setVal(A.id, { axisV2Id: 99999, axisRangeMax: RGB_KING.rangeMax, axisCoefficient: RGB_KING.coefficient });
    expect(perf.keySwitch(A.id)?.kind).toBe('unnamed');
    setVal(S.id, { axisV2Id: 99999, axisRangeMax: 3430, axisCoefficient: 22800 });
    expect(perf.keySwitch(S.id)?.kind).toBe('unnamed');
    // Exact id for one of the ambiguous pair still resolves in step 3
    setVal(A.id, { axisV2Id: RGB_KING.id, axisRangeMax: RGB_KING.rangeMax, axisCoefficient: RGB_KING.coefficient });
    expect(perf.keySwitch(A.id)).toMatchObject({ kind: 'catalog', entry: { id: 8224 } });

    // 4c. Own switch makes a unique match (both raw and clamped) and makes a colliding shared R/c ambiguous
    perf.saveCustomSwitch(OWN_UNIQUE);
    perf.saveCustomSwitch(OWN_OUT_OF_BOUNDS);
    setVal(D.id, { axisV2Id: 12432, axisRangeMax: 3456, axisCoefficient: 19123 });
    expect(perf.keySwitch(D.id)).toMatchObject({ kind: 'custom', assigned: false, custom: { uid: OWN_UNIQUE.uid } });
    expect(swatchForKeySwitch(perf.keySwitch(D.id), perf.customSwitches)).toEqual({ color: '#4f8ef7', custom: true });
    // Out-of-bounds own switch matches both its own (4500/15000) and its Max-clamped (4015/15000) numbers
    setVal(Q.id, { axisV2Id: 12432, axisRangeMax: 4500, axisCoefficient: 15000 });
    expect(perf.keySwitch(Q.id)).toMatchObject({ kind: 'custom', assigned: false, custom: { uid: OWN_OUT_OF_BOUNDS.uid } });
    setVal(Q.id, { axisV2Id: 12432, axisRangeMax: 4015, axisCoefficient: 15000 });
    expect(perf.keySwitch(Q.id)).toMatchObject({ kind: 'custom', assigned: false, custom: { uid: OWN_OUT_OF_BOUNDS.uid } });
    // Adding an own switch with Pink Lotus's R/c makes foreign-id 3443/21888 ambiguous -> unnamed
    perf.saveCustomSwitch(OWN_COLLIDE_PINK);
    expect(perf.keySwitch(W.id)?.kind).toBe('unnamed');

    // 5. c = 0 with valid R -> unknown (never catalog or unnamed)
    setVal(W.id, { axisV2Id: 12432, axisRangeMax: 3500, axisCoefficient: 0 });
    expect(perf.keySwitch(W.id)).toEqual({
      kind: 'unknown',
      triple: { axisV2Id: 12432, axisRangeMax: 3500, axisCoefficient: 0 },
    });

    // identityOrder stays stable for board catalog, shared-only catalog, custom, unnamed, unknown, lost
    expect(identityOrder({ kind: 'catalog', entry: skyline }, perf.catalog)).toBeLessThan(1000);
    expect(identityOrder({ kind: 'catalog', entry: PINK_LOTUS }, perf.catalog)).toBe(1000);
    expect(identityOrder({ kind: 'custom', custom: PINK_LOTUS_LIKE, triple: { axisV2Id: 99999, axisRangeMax: 3443, axisCoefficient: 21888 }, assigned: false }, perf.catalog)).toBe(1001);
  });

  it('stale old Pink Lotus assignment (3500/17536) is flagged with expected 3443/21888 without self-rewriting, and Apply again writes 3443/21888 keeping id', async () => {
    const { device, mock, perf } = await setupDemo('max');
    const sync = useSyncStore();
    const serial = device.info!.serialHex;

    // Seed old Pink Lotus numbers (3500/17536, Skyline V3 base) on W with UR Ice's id (12432) and old readyUid assignment
    setAxis(mock, W, { axisV2Id: 12432, axisRangeMax: 3500, axisCoefficient: 17536, calibrate: 1 });
    setAssignments(serial, [W.id], PINK_LOTUS.uid);

    const ex = spyExchange(mock);
    await perf.load(true);
    await sync.flush();

    // Load sent reads only (no 04 02 write — must NOT rewrite by itself)
    expect(writtenPerfIds(ex)).toEqual([]);
    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 12432, axisRangeMax: 3500, axisCoefficient: 17536 });

    // staleKeys reports W with expected maker numbers 3443 / 21888
    expect(perf.staleKeys).toHaveLength(1);
    expect(perf.staleKeys[0]).toMatchObject({
      id: W.id,
      uid: 'r-wuque-ws-flux-pink-lotus',
      actual: { axisV2Id: 12432, axisRangeMax: 3500, axisCoefficient: 17536 },
      expected: { rangeUm: 3443, coefficient: 21888 },
      isGeneric: false,
    });

    // Apply again with sharedToCustomLike(PINK_LOTUS) -> keeps id 12432, writes 3443 / 21888
    const plan = perf.planSwitch({ kind: 'custom', custom: PINK_LOTUS_LIKE }, [W.id]);
    expect(plan.write).toBe(1);
    expect(plan.idKept).toBe(1);
    expect(plan.idNew).toBe(0);

    const res = perf.applySwitch({ kind: 'custom', custom: PINK_LOTUS_LIKE }, [W.id], 'notReplaced');
    expect(res).toMatchObject({ status: 'applied', written: 1, idNew: 0, name: 'WS Flux Pink Lotus' });
    await sync.flush();

    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 12432, axisRangeMax: 3443, axisCoefficient: 21888 });
    expect(perf.staleKeys).toEqual([]);
    const ks = perf.keySwitch(W.id);
    expect(ks).toMatchObject({ kind: 'custom', assigned: true, custom: { uid: 'r-wuque-ws-flux-pink-lotus' } });
    expect(swatchForKeySwitch(ks, perf.customSwitches)).toEqual({ color: PINK_LOTUS.color, id: 14240 });
  });
});

describe('SWL switchIdentity and 0-HID guard on generic g60 and forced-generic AE64 (gmax)', () => {
  it('names switches by exact shared triple, moved 2128/3600/20224, unique foreign-id R/c, own switch, and handles ambiguity, lost, c=0', async () => {
    const { device, perf } = await setupGeneric('g60');
    expect(perf.catalog).toBeNull();
    const k0 = device.keys[0].id;
    const k1 = device.keys[1].id;
    const k2 = device.keys[2].id;
    const k3 = device.keys[3].id;
    const k4 = device.keys[4].id;
    const setVal = (id: number, patch: Partial<Performance>) => {
      perf.values = { ...perf.values, [id]: { ...perf.values[id], ...patch } };
    };

    // Exact shared triple -> catalog
    setVal(k0, { axisV2Id: UR_ICE.id, axisRangeMax: UR_ICE.rangeMax, axisCoefficient: UR_ICE.coefficient });
    expect(perf.keySwitch(k0)).toEqual({ kind: 'catalog', entry: UR_ICE });

    // Exact Starry Pupil (18560) AND moved old triple (2128/3600/20224) -> catalog 18560 entry
    setVal(k1, { axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });
    expect(perf.keySwitch(k1)).toEqual({ kind: 'catalog', entry: STARRY_PUPIL });
    setVal(k2, { axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224 });
    expect(perf.keySwitch(k2)).toEqual({ kind: 'catalog', entry: STARRY_PUPIL });

    // Unique R/c with foreign id -> custom (assigned: false)
    setVal(k3, { axisV2Id: 0x7777, axisRangeMax: PINK_LOTUS.rangeMax, axisCoefficient: PINK_LOTUS.coefficient });
    expect(perf.keySwitch(k3)).toEqual({
      kind: 'custom',
      custom: PINK_LOTUS_LIKE,
      triple: { axisV2Id: 0x7777, axisRangeMax: 3443, axisCoefficient: 21888 },
      assigned: false,
    });

    // Ambiguous R/c (3390/20100) with foreign id -> unknown on generic (no board list -> never unnamed)
    setVal(k4, { axisV2Id: 0x7777, axisRangeMax: 3390, axisCoefficient: 20100 });
    expect(perf.keySwitch(k4)?.kind).toBe('unknown');

    // Own switch works on generic even outside AE64 bounds (4500/15000)
    perf.saveCustomSwitch(OWN_OUT_OF_BOUNDS);
    setVal(k4, { axisV2Id: 0x7777, axisRangeMax: 4500, axisCoefficient: 15000 });
    expect(perf.keySwitch(k4)).toEqual({
      kind: 'custom',
      custom: userToCustomLike(OWN_OUT_OF_BOUNDS),
      triple: { axisV2Id: 0x7777, axisRangeMax: 4500, axisCoefficient: 15000 },
      assigned: false,
    });

    // Assignment wins on generic too (when serial is readable)
    if (device.info?.serialHex) {
      setAssignments(device.info.serialHex, [k0], OWN_UNIQUE.uid);
      perf.saveCustomSwitch(OWN_UNIQUE);
      perf.reloadCustomSwitches();
      setVal(k0, { axisV2Id: 0x7777, axisRangeMax: 3456, axisCoefficient: 19123 });
      expect(perf.keySwitch(k0)).toMatchObject({ kind: 'custom', assigned: true, custom: { uid: OWN_UNIQUE.uid } });
    }

    // Lost and c = 0
    setVal(k1, { axisV2Id: 12432, axisRangeMax: 999, axisCoefficient: 20500 });
    expect(perf.keySwitch(k1)?.kind).toBe('lost');
    setVal(k2, { axisV2Id: 12432, axisRangeMax: 3500, axisCoefficient: 0 });
    expect(perf.keySwitch(k2)?.kind).toBe('unknown');
  });

  it.each(['g60', 'forced-max'] as const)('planSwitch and applySwitch on %s send 0 frames and change nothing (including AE64 forced to generic)', async (mode) => {
    const isForced = mode === 'forced-max';
    let device: ReturnType<typeof useDeviceStore>;
    let perf: ReturnType<typeof usePerformanceStore>;
    let countFrames: () => number;
    if (isForced) {
      const s = await setupDemo('max');
      device = s.device;
      perf = s.perf;
      device.support = 'generic';
      expect(device.info?.boardIdHex?.toLowerCase()).toBe('0030000d');
      expect(switchCatalogFor(device.info?.boardIdHex)).not.toBeNull();
      const ex = spyExchange(s.mock);
      countFrames = () => ex.mock.calls.length;
    } else {
      const s = await setupGeneric('g60');
      device = s.device;
      perf = s.perf;
      const base = s.mock.frameLog.length;
      countFrames = () => s.mock.frameLog.length - base;
    }
    expect(device.support).toBe('generic');
    expect(perf.catalog).toBeNull();

    const sync = useSyncStore();
    const history = useHistoryStore();
    const ids = device.keys.slice(0, 4).map((k) => k.id);

    const beforeAssign = { ...perf.assignments };
    const beforeUndo = history.canUndo;
    const enqueue = vi.spyOn(sync, 'enqueue');

    const choices = [
      { kind: 'catalog' as const, entry: UR_ICE },
      { kind: 'catalog' as const, entry: STARRY_PUPIL },
      { kind: 'custom' as const, custom: PINK_LOTUS_LIKE },
      { kind: 'custom' as const, custom: AK_ASTRO },
      { kind: 'custom' as const, custom: userToCustomLike(OWN_UNIQUE) },
      { kind: 'custom' as const, custom: perf.genericEntry },
    ];
    for (const choice of choices) {
      const plan = perf.planSwitch(choice, ids);
      expect(plan.write).toBe(0);
      expect(plan.rename).toBe(0);
      expect(plan.entries).toEqual([]);
      expect(plan.keys).toEqual([]);
      expect(plan.renameKeys).toEqual([]);

      expect(perf.applySwitch(choice, ids)).toEqual({ status: 'noop' });
      expect(perf.applySwitch(choice, ids, 'replaced')).toEqual({ status: 'noop' });
      expect(perf.applySwitch(choice, ids, 'notReplaced')).toEqual({ status: 'noop' });
    }
    await sync.flush();

    expect(countFrames()).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(perf.assignments).toEqual(beforeAssign);
    expect(history.canUndo).toBe(beforeUndo);
  });
});

describe('SWL moved Starry Pupil id (2128 -> 18560)', () => {
  it('helpers & stored curve id: currentSwitchId, renewTriple, and localStorage curve.id 2128 -> 18560', () => {
    expect(MOVED_SWITCH).toEqual({ oldId: 2128, newId: 18560, rangeMax: 3600, coefficient: 20224 });
    expect(currentSwitchId(2128)).toBe(18560);
    expect(currentSwitchId(18560)).toBe(18560);
    expect(currentSwitchId(4112)).toBe(4112);
    expect(currentSwitchId(2064)).toBe(2064);

    // Exact triple renews; any other id, R or c stays unchanged
    expect(renewTriple({ axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224 }))
      .toEqual({ axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });
    const diffR = { axisV2Id: 2128, axisRangeMax: 3500, axisCoefficient: 20224 };
    const diffC = { axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20000 };
    const diffId = { axisV2Id: 2064, axisRangeMax: 3600, axisCoefficient: 20224 };
    expect(renewTriple(diffR)).toBe(diffR);
    expect(renewTriple(diffC)).toBe(diffC);
    expect(renewTriple(diffId)).toBe(diffId);

    // Stored user custom switch pointing at curve.id 2128 reads back as 18560 and resolves fallbackId to 18560
    const stored = {
      v: 1,
      list: [{
        uid: 'u-000000002128',
        name: 'Based on Star Eye',
        maker: 'HUANO',
        travelUm: 3500,
        rangeUm: 3500,
        coefficient: 20224,
        curve: { kind: 'like', id: 2128, name: 'Star Eye' },
        color: '',
        note: '',
      }],
    };
    localStorage.setItem(CUSTOM_SWITCHES_KEY, JSON.stringify(stored));
    const list = readCustomSwitches();
    expect(list).toHaveLength(1);
    expect(list[0].curve).toEqual({ kind: 'like', id: 18560, name: 'Star Eye' });
    expect(userToCustomLike(list[0]).curveFrom).toEqual({ id: 18560 });
    expect(fallbackId(switchCatalogFor('0030000d')!, userToCustomLike(list[0]), 3500)).toBe(18560);
  });

  it('(a) exact 2128/3600/20224 resolves as catalog 18560 on Max, Pro and generic; other R/c is unlisted low id; assignment wins', async () => {
    for (const mode of ['max', 'pro', 'generic'] as const) {
      setActivePinia(createPinia());
      localStorage.clear();
      const { device, perf } = mode === 'generic' ? await setupGeneric('g60') : await setupDemo(mode);
      const k = device.keys[0].id;
      const setVal = (patch: Partial<Performance>) => {
        perf.values = { ...perf.values, [k]: { ...perf.values[k], ...patch } };
      };

      // Exact 2128/3600/20224 -> catalog 18560 on every board (never unassigned custom)
      setVal({ axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224 });
      const ks = perf.keySwitch(k);
      expect(ks?.kind, mode).toBe('catalog');
      if (ks?.kind === 'catalog') expect(ks.entry.id, mode).toBe(18560);

      // Different R or different c with id 2128 -> NOT Starry Pupil (just an unlisted low id)
      setVal({ axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20000 });
      expect(perf.keySwitch(k)?.kind, `${mode} diff c`).toBe(mode === 'generic' ? 'unknown' : 'unnamed');
      setVal({ axisV2Id: 2128, axisRangeMax: 3456, axisCoefficient: 20224 });
      expect(perf.keySwitch(k)?.kind, `${mode} diff R`).toBe(mode === 'generic' ? 'unknown' : 'unnamed');

      // Valid user assignment (step 2) still wins over 2128/3600/20224
      if (device.info?.serialHex) {
        perf.saveCustomSwitch(OWN_STARRY_ASSIGN);
        setAssignments(device.info.serialHex, [k], OWN_STARRY_ASSIGN.uid);
        perf.reloadCustomSwitches();
        setVal({ axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224 });
        expect(perf.keySwitch(k), `${mode} assigned`).toMatchObject({
          kind: 'custom',
          assigned: true,
          custom: { uid: OWN_STARRY_ASSIGN.uid },
        });
      }

      await device.disconnect({ flush: false });
    }
  });

  it('(b) undo/redo of switch change writes 18560 (never 2128); other-field edit keeps 2128 untouched', async () => {
    const { mock, perf } = await setupDemo('max');
    const sync = useSyncStore();
    const history = useHistoryStore();
    const apollo = findSwitch(perf.catalog, 4208)!;

    // Seed W with old Starry Pupil triple 2128/3600/20224
    setAxis(mock, W, { axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224, calibrate: 1 });
    await perf.load(true);
    expect(perf.keySwitch(W.id)).toMatchObject({ kind: 'catalog', entry: { id: 18560 } });

    // Editing another field (normalPress) on W keeps its existing triple 2128/3600/20224 untouched
    expect(perf.apply([W.id], () => ({ mode: 0, normalPress: 1.5 }), 'test')).toBe(1);
    await sync.flush();
    expect(await mock.getPerformance(W)).toMatchObject({
      normalPress: 1.5,
      axisV2Id: 2128,
      axisRangeMax: 3600,
      axisCoefficient: 20224,
    });

    // Switch W from 2128 -> Apollo (4208), then Undo -> writes 18560 (NEVER 2128!), then Redo -> writes 4208
    const ex = spyExchange(mock);
    expect(perf.applySwitch({ kind: 'catalog', entry: apollo }, [W.id])).toMatchObject({ status: 'applied', written: 1 });
    await sync.flush();
    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 4208, axisRangeMax: 3130, axisCoefficient: 24500 });

    history.undo();
    await sync.flush();
    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });

    history.redo();
    await sync.flush();
    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 4208, axisRangeMax: 3130, axisCoefficient: 24500 });

    // No 04 02 frame in apply / undo / redo ever wrote id 2128
    const ids = writtenPerfIds(ex);
    expect(ids).toEqual([4208, 18560, 4208]);
    expect(ids).not.toContain(2128);
  });

  it('(b) restoreAxis renews a saved 2128/3600/20224 record to 18560/3600/20224 and never writes 2128', async () => {
    const { mock, perf } = await setupDemo('max');
    const savedW: Performance = { ...perf.values[W.id], axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224 };
    mock.wipeAxis();
    await perf.load(true);

    const ex = spyExchange(mock);
    const res = await perf.restoreAxis({ [W.id]: savedW });
    expect(res).toEqual({ restored: [W.id], failed: [], refused: [] });
    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });
    const ids = writtenPerfIds(ex);
    expect(ids).toEqual([18560]);
    expect(ids).not.toContain(2128);
  });

  it('(b) firmware compare/restore: saved 2128 restores as 18560 after wipe, counts equal to 18560 and 2128, refuses wrong R/c', async () => {
    const { device, mock, perf } = await setupDemo('max');
    const fw = useFirmwareStore();
    const serial = device.info!.serialHex;

    // Seed backup: W = [2128, 3600, 20224] (moved Starry Pupil), A = [2128, 3600, 20224], S = [2128, 3600, 20224], D = [2128, 3500, 20224] (wrong R)
    // Board state after update: W wiped (0/0/0), A holds 18560/3600/20224, S still holds 2128/3600/20224, D wiped (0/0/0)
    const keys: Record<number, Triple> = {
      [W.id]: [2128, 3600, 20224],
      [A.id]: [2128, 3600, 20224],
      [S.id]: [2128, 3600, 20224],
      [D.id]: [2128, 3500, 20224],
    };
    const after: Record<number, Triple> = {
      [W.id]: [0, 0, 0],
      [A.id]: [18560, 3600, 20224],
      [S.id]: [2128, 3600, 20224],
      [D.id]: [0, 0, 0],
    };
    writeAllBackups(saveBackup({}, { v: 1, serialHex: serial, board: FW_BOARD_MAX, fwBefore: '0.0.4.0', takenAt: Date.now(), keys, after }));

    setAxis(mock, W, { axisV2Id: 0, axisRangeMax: 0, axisCoefficient: 0, calibrate: 0 });
    setAxis(mock, A, { axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224, calibrate: 1 });
    setAxis(mock, S, { axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224, calibrate: 1 });
    setAxis(mock, D, { axisV2Id: 0, axisRangeMax: 0, axisCoefficient: 0, calibrate: 0 });
    await perf.load(true);
    fw.refreshAxisBackup();

    expect(fw.axCompare).not.toBeNull();
    expect(fw.axCompare!.same).toEqual([A.id, S.id].sort((a, b) => a - b));
    expect(fw.axCompare!.restore).toEqual([W.id]);
    expect(fw.axCompare!.cant).toEqual([D.id]);
    expect(fw.axCompare!.next[W.id]).toMatchObject({ axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });

    const ex = spyExchange(mock);
    const res = await fw.restoreSwitchValues();
    expect(res).toEqual({ restored: [W.id], failed: [], cant: [D.id], blocked: [] });
    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });
    // A and S were untouched; only W was written and as 18560 (never 2128)
    const ids = writtenPerfIds(ex);
    expect(ids).toEqual([18560]);
    expect(ids).not.toContain(2128);
  });

  it('(c) choosing Starry Pupil (18560) for a key holding 2128/3600/20224 plans a write and writes 18560 (undo also never writes 2128)', async () => {
    const { mock, perf } = await setupDemo('max');
    const sync = useSyncStore();
    const history = useHistoryStore();
    const maxStarry = findSwitch(perf.catalog, 18560)!;

    setAxis(mock, W, { axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224, calibrate: 1 });
    await perf.load(true);

    const plan = perf.planSwitch({ kind: 'catalog', entry: maxStarry }, [W.id]);
    expect(plan.write).toBe(1);
    expect(plan.idNew).toBe(1);
    expect(plan.idKept).toBe(0);
    expect(plan.keys).toEqual([W.id]);

    const ex = spyExchange(mock);
    const res = perf.applySwitch({ kind: 'catalog', entry: maxStarry }, [W.id]);
    expect(res).toMatchObject({ status: 'applied', written: 1, idNew: 1 });
    await sync.flush();
    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });

    // Undo also renews 2128 -> 18560 and never writes 2128
    history.undo();
    await sync.flush();
    expect(await mock.getPerformance(W)).toMatchObject({ axisV2Id: 18560, axisRangeMax: 3600, axisCoefficient: 20224 });

    const ids = writtenPerfIds(ex);
    expect(ids).toEqual([18560, 18560]);
    expect(ids).not.toContain(2128);
  });
});

describe('SWL learnable(id) across AE64 Max and generic g60', () => {
  it.each(['max', 'generic'] as const)('enforces loaded, non-lost, whole FW_AXIS/coef bounds, and no known entry on %s', async (mode) => {
    const { device, perf } = mode === 'max' ? await setupDemo('max') : await setupGeneric('g60');
    const k = device.keys[0].id;
    const setVal = (patch: Partial<Performance>) => {
      perf.values = { ...perf.values, [k]: { ...perf.values[k], ...patch } };
    };

    // Unloaded key -> null
    expect(perf.learnable(9999)).toBeNull();

    // Unknown valid (R, c) inside AE64 bounds -> learnable
    setVal({ axisV2Id: 12432, axisRangeMax: 3456, axisCoefficient: 19123 });
    expect(perf.learnable(k)).toEqual({ rangeUm: 3456, coefficient: 19123 });

    // Unknown valid (R, c) outside AE64 bounds yet inside 1000..5000 / 4096..65535 -> learnable
    setVal({ axisV2Id: 9999, axisRangeMax: 5000, axisCoefficient: 65535 });
    expect(perf.learnable(k)).toEqual({ rangeUm: 5000, coefficient: 65535 });
    setVal({ axisV2Id: 9999, axisRangeMax: 1000, axisCoefficient: 4096 });
    expect(perf.learnable(k)).toEqual({ rangeUm: 1000, coefficient: 4096 });

    // Generic switch numbers (3400 / 20550) are not in shared/ready/own -> learnable
    setVal({ axisV2Id: 12432, axisRangeMax: 3400, axisCoefficient: 20550 });
    expect(perf.learnable(k)).toEqual({ rangeUm: 3400, coefficient: 20550 });
    // Even if assigned generic uid, still not a known shared/ready/own entry
    if (device.info?.serialHex) {
      setAssignments(device.info.serialHex, [k], GENERIC_UID);
      perf.reloadCustomSwitches();
      expect(perf.learnable(k)).toEqual({ rangeUm: 3400, coefficient: 20550 });
    }

    // Out of bounds / lost / c=0 / non-integer -> null
    for (const bad of [
      { axisRangeMax: 0, axisCoefficient: 0 },
      { axisRangeMax: 999, axisCoefficient: 20000 },
      { axisRangeMax: 5001, axisCoefficient: 20000 },
      { axisRangeMax: 3500, axisCoefficient: 0 },
      { axisRangeMax: 3500, axisCoefficient: 4095 },
      { axisRangeMax: 3500, axisCoefficient: 65536 },
      { axisRangeMax: 3500.5, axisCoefficient: 20000 },
      { axisRangeMax: 3500, axisCoefficient: 20000.5 },
    ]) {
      setVal(bad);
      expect(perf.learnable(k), JSON.stringify(bad)).toBeNull();
    }

    // Known entries (unique shared, ambiguous shared pair, ready-made) -> null
    setVal({ axisV2Id: 9999, axisRangeMax: PINK_LOTUS.rangeMax, axisCoefficient: PINK_LOTUS.coefficient });
    expect(perf.learnable(k)).toBeNull();
    setVal({ axisV2Id: 9999, axisRangeMax: 3390, axisCoefficient: 20100 }); // ambiguous shared pair
    expect(perf.learnable(k)).toBeNull();
    setVal({ axisV2Id: 9999, axisRangeMax: 3500, axisCoefficient: 21888 }); // ready-made (WS Flux)
    expect(perf.learnable(k)).toBeNull();

    // Once learned (saved as own switch), learnable turns null
    setVal({ axisV2Id: 9999, axisRangeMax: 3456, axisCoefficient: 19123 });
    expect(perf.learnable(k)).toEqual({ rangeUm: 3456, coefficient: 19123 });
    perf.saveCustomSwitch(OWN_UNIQUE);
    expect(perf.learnable(k)).toBeNull();
  });
});
