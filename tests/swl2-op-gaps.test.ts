// SWL-2 step 2c, review of c92dd1b: gaps of the switch operation on boards that behave oddly (G-24 …).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { t as tr } from '../src/i18n/vi';
import { setLocale } from '../src/i18n/locale';
import { SHARED_SWITCHES } from '../src/data/sharedSwitches';
import type { GenericMockName, GenericMockOptions, GenericMockTransport, KeyPos, Performance } from '../src/protocol';
import { encodePerformance } from '../src/protocol/codec';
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
const SHARED_ASSIGN_UID = SHARED_SWITCHES[1].uid;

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


const cell = (k: KeyPos) => `${k.row},${k.col}`;
const isPerfWrite = (f: readonly number[], k?: KeyPos) => f[0] === 0x04 && f[1] === 0x02 && (!k || (f[2] === k.row && f[3] === k.col));
const isPerfRead = (f: readonly number[], k?: KeyPos) => f[0] === 0x04 && f[1] === 0x01 && (!k || (f[2] === k.row && f[3] === k.col));
const isCommit = (f: readonly number[]) => f[0] === 0x02 && f[1] === 0x02;
const LIST: GenericSwitchGoal = { origin: 'list', rangeUm: 3500, coefficient: 19000, assign: SHARED_ASSIGN_UID };
const rc = async (mock: GenericMockTransport, k: KeyPos) => { const p = await mock.getPerformance(k); return [p.axisRangeMax, p.axisCoefficient]; };
const OLD = [SHARED_0.rangeMax, SHARED_0.coefficient];
const NEW = [3500, 19000];

/** Sets R and c of one key as the board itself would. */
function poke(mock: GenericMockTransport, k: KeyPos, r: number, c: number): void {
  for (const bank of [mockStorage(mock).ram, mockStorage(mock).flash]) {
    const ax = bank.axis.get(`${k.row}:${k.col}`)!;
    ax.axisRangeMax = r;
    ax.axisCoefficient = c;
  }
}
/** A write to `on` is taken as sent, and changes `also` too. */
function spreadOn(mock: GenericMockTransport, on: KeyPos, also: readonly KeyPos[]): void {
  mock.setReplyOverride((req) => {
    if (!isPerfWrite(req, on)) return undefined;
    poke(mock, on, 3500, 19000);
    for (const k of also) poke(mock, k, 3900, 21000);
    return [...req];
  });
}
/** Targets of the open journal entries; every one must be marked as changed ("stray"). */
function openTargets(): (string | undefined)[] {
  const list = useMkbwStore().journal;
  expect(list.map((e) => e.state)).toEqual(list.map(() => 'stray'));
  return list.map((e) => e.targets[0]?.target).sort();
}
/** The page is reloaded and the same keyboard plugged in again, with the given keys holding the R and c they were left with. */
async function plugInAgain(left: ReadonlyMap<KeyPos, readonly [number, number]>): Promise<GenericMockTransport> {
  const old = useDeviceStore();
  if (old.connected) await old.disconnect({ flush: false });
  setActivePinia(createPinia());
  const device = useDeviceStore();
  await device.connectGenericMock('g60', { latencyMs: 0 });
  const mock = device.transport as GenericMockTransport;
  setAllKeysTripleInMock(mock, device.keys, { id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient });
  for (const [k, [r, c]] of left) poke(mock, k, r, c);
  await vi.waitFor(() => expect(useMkbwStore().hasBlockingJournal).toBe(true), { interval: 1 });
  await usePerformanceStore().load(true);
  return mock;
}

describe('A write that changes another key', () => {
  it('G-24: every key selected, one of them written: a changed key that was left out as "same" stops the board and goes back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    for (const k of device.keys.slice(1)) poke(mock, k, 3500, 19000);
    await mkbw.rebackupProfile();
    await perf.load(true);
    const last = device.keys[device.keys.length - 1];
    const plan = perf.planGenericSwitch(device.keys.map((k) => k.id), LIST);
    expect(plan.keys.map((k) => k.id)).toEqual([0]);
    spreadOn(mock, device.keys[0], [last]);
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: false, saved: [], notSaved: [0] });
    expect(mkbw.boardStop).not.toBeNull();
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(mock, last)).toEqual(NEW);
    expect(await rc(mock, device.keys[0])).toEqual(OLD);
  });

  it('G-25: batch 2 changes the first key, which is saved already: stop, and Restore gives it the new switch again', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([0, 1, 2], LIST);
    spreadOn(mock, device.keys[1], [device.keys[0]]);
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res.ok).toBe(false);
    expect(mkbw.boardStop).not.toBeNull();
    expect(openTargets()).toEqual([`perf:${cell(device.keys[0])}`]);
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    for (const i of [0, 1, 2]) expect(await rc(mock, device.keys[i])).toEqual(NEW);
  });

  it('G-26: the last write of batch 2 changes an untouched key: stop, and Restore gives that key back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const last = device.keys[device.keys.length - 1];
    spreadOn(mock, device.keys[2], [last]);
    const res = await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1, 2], LIST), { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res.ok).toBe(false);
    expect(mkbw.boardStop).not.toBeNull();
    expect(openTargets()).toEqual([`perf:${cell(last)}`]);
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(mock, last)).toEqual(OLD);
  });

  it('G-27: batch 2 changes the saved first key and a key not written yet: both get an entry, and Restore puts every key right', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    spreadOn(mock, device.keys[1], [device.keys[0], device.keys[2]]);
    const res = await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1, 2], LIST), { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: false, saved: [0], notSaved: [1, 2] });
    expect(openTargets()).toEqual([0, 1, 2].map((i) => `perf:${cell(device.keys[i])}`));
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(mock, device.keys[0])).toEqual(NEW);
    expect(await rc(mock, device.keys[1])).toEqual(OLD);
    expect(await rc(mock, device.keys[2])).toEqual(OLD);
  });

  it('G-28: the first key changes by itself after the first read: 0 frames for it, one entry, and Restore puts it back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([0, 1], LIST);
    let reads = 0;
    mock.setReplyOverride((req) => { if (isPerfRead(req, device.keys[0]) && ++reads === 2) poke(mock, device.keys[0], 3900, 21000); return undefined; });
    const i0 = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: false, saved: [], notSaved: [0, 1] });
    expect(writeFramesSince(mock, i0)).toHaveLength(0);
    expect(openTargets()).toEqual([`perf:${cell(device.keys[0])}`]);
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(mock, device.keys[0])).toEqual(OLD);
  });
});

describe('Read errors, commit, unplug, storage', () => {
  it('G-38: a stop after a spread, then a reload and a replug: the entries are still there, and Restore gives every key back', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const last = device.keys[device.keys.length - 1];
    spreadOn(mock, device.keys[0], [last]);
    await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1], LIST), { replaced: false });
    mock.setReplyOverride(undefined);
    expect(openTargets()).toEqual([device.keys[0], last].map((k) => `perf:${cell(k)}`).sort());
    const again = await plugInAgain(new Map([[device.keys[0], [3500, 19000]], [last, [3900, 21000]]]));
    const rest = await useMkbwStore().restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(again, device.keys[0])).toEqual(OLD);
    expect(await rc(again, last)).toEqual(OLD);
  });

  it('G-39: the first values of all keys are kept before the first write, not only those of the chosen keys', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    let atWrite = -1;
    mock.setReplyOverride((req) => {
      if (atWrite < 0 && isPerfWrite(req)) atWrite = Object.keys((JSON.parse(localStorage.getItem(`${MKBW_SWITCH_PREFIX}${mkbw.activeKbKey!}`)!) as { cells: object }).cells).length;
      return undefined;
    });
    await perf.applyGenericSwitch(perf.planGenericSwitch([0], LIST), { replaced: false });
    mock.setReplyOverride(undefined);
    expect(atWrite).toBe(device.keys.length);
  });

  it('G-29: the read before a write gets no answer: that key got no frame, so it has no journal entry', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k1 = device.keys[1];
    const plan = perf.planGenericSwitch([0, 1, 2], LIST);
    let committed = false;
    mock.setReplyOverride((req) => { if (isCommit(req)) committed = true; return committed && isPerfRead(req, k1) ? null : undefined; });
    const i0 = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: false, saved: [0], notSaved: [1, 2] });
    expect(writeFramesSince(mock, i0).filter((f) => isPerfWrite(f))).toHaveLength(1);
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.journal).toHaveLength(0);
  });

  it('G-30: one key of batch 2 is taken back on commit: only the first key counts as saved, named and to recalibrate; Restore gives the rest back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([0, 1, 2, 3], LIST);
    let commits = 0;
    mock.setReplyOverride((req) => {
      if (!isCommit(req) || ++commits !== 2) return undefined;
      poke(mock, device.keys[2], 3400, 19500);
      return [...req];
    });
    const res = await perf.applyGenericSwitch(plan, { replaced: true });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: false, saved: [0], notSaved: [1, 2, 3] });
    expect(perf.recalKeys).toEqual([0]);
    expect(Object.keys(perf.assignments)).toEqual(['0']);
    expect(openTargets()).toEqual([1, 2, 3].map((i) => `perf:${cell(device.keys[i])}`));
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    for (const i of [1, 2, 3]) expect(await rc(mock, device.keys[i])).toEqual(OLD);
    expect(await rc(mock, device.keys[0])).toEqual(NEW);
  });

  it('G-31: no answer to the read after the commit: a session stop, the entry stays open, and Restore gives the key back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    let committed = false;
    mock.setReplyOverride((req) => { if (isCommit(req)) committed = true; return committed && isPerfRead(req, device.keys[0]) ? null : undefined; });
    const res = await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1], LIST), { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: false, saved: [], notSaved: [0, 1] });
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.boardStop).toBeNull();
    expect(openTargets()).toEqual([`perf:${cell(device.keys[0])}`]);
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(mock, device.keys[0])).toEqual(OLD);
  });

  it.each(['write', 'commit'] as const)('G-32: unplugged at the %s of the first key: after a reload and plugging in again Restore gives the old switch back', async (at) => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    let done = false;
    mock.setReplyOverride((req) => {
      if (done || !(at === 'write' ? isPerfWrite(req) : isCommit(req))) return undefined;
      done = true;
      void Promise.resolve().then(() => mock.replug());
      return null;
    });
    const res = await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1], LIST), { replaced: false });
    expect(res).toMatchObject({ ok: false, saved: [], notSaved: [0, 1] });
    expect(mkbw.switchOpRunning).toBe(false);
    const again = await plugInAgain(new Map([[device.keys[0], [3500, 19000]]]));
    expect(usePerformanceStore().planGenericSwitch([1], LIST).refusal).toBe('blocked');
    const rest = await useMkbwStore().restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(again, device.keys[0])).toEqual(OLD);
  });

  it('G-33: the record breaks after the plan was made: 0 write frames, and the broken text is not overwritten', async () => {
    const { mkbw, perf, mock } = await connectGenericReady('g60');
    expect((await perf.applyGenericSwitch(perf.planGenericSwitch([0], LIST), { replaced: false })).ok).toBe(true);
    const plan = perf.planGenericSwitch([1, 2], LIST);
    const at = `${MKBW_SWITCH_PREFIX}${mkbw.activeKbKey!}`;
    localStorage.setItem(at, '{broken');
    const i0 = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    expect(res).toMatchObject({ ok: false, saved: [], notSaved: [1, 2] });
    expect(writeFramesSince(mock, i0)).toHaveLength(0);
    expect(localStorage.getItem(at)).toBe('{broken');
  });

  it('G-34: a board without a serial: nothing about switches in storage, and Restore in the same connection still works', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60', { quirks: { serial: '000000000000000000000000' } });
    mock.setReplyOverride((req) => { if (!isPerfWrite(req, device.keys[1])) return undefined; poke(mock, device.keys[1], 3500, 19008); return [...req]; });
    const res = await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1], LIST), { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: false, saved: [0], notSaved: [1] });
    expect(Object.keys(localStorage).filter((k) => k.startsWith(MKBW_SWITCH_PREFIX))).toEqual([]);
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(mock, device.keys[1])).toEqual(OLD);
  });
});

/** Tuning of one key in one profile, as the board holds it. */
async function setTuning(mock: GenericMockTransport, k: KeyPos, profile: number, fields: Partial<Performance>): Promise<void> {
  const bytes = encodePerformance(k, { ...(await mock.getPerformance(k)), ...fields }).slice(4, 20);
  for (const bank of [mockStorage(mock).ram, mockStorage(mock).flash]) bank.profiles[profile].perf.set(`${k.row}:${k.col}`, bytes.slice());
}

describe('What else can happen while it runs', () => {
  it('G-40: only a distance of the key changes after the first read: 0 frames, stop', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const plan = perf.planGenericSwitch([0, 1], LIST);
    let reads = 0;
    mock.setReplyOverride((req) => {
      if (isPerfRead(req, k0) && ++reads === 2) { const b = mockStorage(mock).ram.profiles[0].perf.get(`${k0.row}:${k0.col}`)!; const other = mockStorage(mock).ram.profiles[0].perf.get(`${device.keys[1].row}:${device.keys[1].col}`)!; other.splice(0, other.length, ...b); b[2] = (b[2] + 1) & 0xff; }
      return undefined;
    });
    const i0 = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(plan, { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: false, saved: [] });
    expect(writeFramesSince(mock, i0)).toHaveLength(0);
    expect(mkbw.boardStop).not.toBeNull();
  });

  it('G-41: a plan of an earlier connection sends nothing', async () => {
    const { device, mkbw, perf } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([0], LIST);
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const again = device.transport as GenericMockTransport;
    setAllKeysTripleInMock(again, device.keys, { id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient });
    await waitForAutoWrites(mkbw);
    await mkbw.rebackupProfile();
    await perf.load(true);
    const i0 = again.frameLog.length;
    expect(await perf.applyGenericSwitch(plan, { replaced: false })).toMatchObject({ ok: false, refusal: 'notConnected' });
    expect(writeFramesSince(again, i0)).toHaveLength(0);
  });

  it('G-42: it does not start while a restore runs', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([1], LIST);
    const before = await mock.getPerformance(device.keys[0]);
    mkbw.recordSwitchSpread(0, [{ ...device.keys[0], before, now: { ...before, axisRangeMax: 3900 } }]);
    const restore = mkbw.restoreJournal();
    expect(await perf.applyGenericSwitch(plan, { replaced: false })).toMatchObject({ ok: false, refusal: 'busy' });
    await restore;
  });

  it('G-43: undo leaves a key alone whose switch id was changed outside the app', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    await perf.applyGenericSwitch(perf.planGenericSwitch([0], LIST), { replaced: false });
    for (const bank of [mockStorage(mock).ram, mockStorage(mock).flash]) bank.axis.get(`${device.keys[0].row}:${device.keys[0].col}`)!.axisV2Id += 1;
    const i0 = mock.frameLog.length;
    useHistoryStore().undo();
    expect(await perf.waitForSwitchReplay()).toMatchObject({ ok: false, leftOut: [{ id: 0, why: 'idChanged' }] });
    expect(writeFramesSince(mock, i0)).toHaveLength(0);
  });

  it('G-35: a profile switch asked for during the operation is refused; the operation ends well on its own profile', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    let asked: Promise<string> | null = null;
    mock.setReplyOverride((req) => {
      if (!asked && isPerfWrite(req, device.keys[0])) asked = device.switchProfile(1).then(() => 'switched', () => 'refused');
      return undefined;
    });
    const res = await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1, 2], LIST), { replaced: false });
    mock.setReplyOverride(undefined);
    expect(res).toMatchObject({ ok: true, saved: [0, 1, 2] });
    expect(await asked).toBe('refused');
    expect(device.activeProfile).toBe(0);
  });

  it('G-36: an edit of a selected key that is still waiting goes out first, and the confirmed plan still holds', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    perf.apply([0], () => ({ normalPress: 1.4 }), 'waiting');
    const res = await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1], LIST), { replaced: false });
    expect(res).toMatchObject({ ok: true, saved: [0, 1] });
    expect((await mock.getPerformance(device.keys[0])).normalPress).toBe(1.4);
    expect(await rc(mock, device.keys[0])).toEqual(NEW);
  });

  it('G-37: undo and redo are off while it runs', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const history = useHistoryStore();
    expect((await perf.applyGenericSwitch(perf.planGenericSwitch([5], LIST), { replaced: false })).ok).toBe(true);
    expect(history.canUndo).toBe(true);
    const seen: boolean[] = [];
    mock.setReplyOverride((req) => { if (isPerfWrite(req, device.keys[0])) seen.push(history.canUndo); return undefined; });
    await perf.applyGenericSwitch(perf.planGenericSwitch([0], LIST), { replaced: false });
    mock.setReplyOverride(undefined);
    expect(seen).toEqual([false]);
    expect(history.canUndo).toBe(true);
  });

  it('G-45: travel and coefficient of a listed switch under another id do not count as recognised', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    setAllKeysTripleInMock(mock, device.keys, { id: 0x3001, r: SHARED_0.rangeMax, c: SHARED_0.coefficient });
    await mkbw.rebackupProfile();
    await perf.load(true);
    expect(perf.planGenericSwitch([0], LIST).refusal).toBe('notRecognised');
  });
});

describe('Refused rows, and distances beyond the new travel', () => {
  it('G-46: a key refused before its frame ends the operation there: no frame for it or for the keys after it', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const target = `perf:${cell(device.keys[1])}`;
    useSyncStore().setGenericHooks({
      checkJobRow: (kind, targets) => (targets.some((x) => x.target === target) ? 'refused here' : mkbw.checkJobRow(kind, targets)),
    });
    const i0 = mock.frameLog.length;
    const res = await perf.applyGenericSwitch(perf.planGenericSwitch([0, 1, 2], LIST), { replaced: false });
    expect(res).toMatchObject({ ok: false, saved: [0], notSaved: [1, 2], reason: { reported: false } });
    expect(res.reason!.text).toContain('refused here');
    expect(writeFramesSince(mock, i0).filter((f) => isPerfWrite(f))).toHaveLength(1);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
  });

  it('G-47: a shorter switch that did not stay: Restore gives the switch and the deeper distance back', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    await setTuning(mock, k0, 0, { normalPress: 3.4, normalRelease: 3.4 });
    await mkbw.rebackupProfile();
    await perf.load(true);
    const plan = perf.planGenericSwitch([0], { origin: 'list', rangeUm: 3300, coefficient: 19000, assign: null });
    expect(plan.keys[0].lowered.map((l) => [l.field, l.fromMm, l.toMm])).toContainEqual(['normalPress', 3.4, 3.3]);
    mock.setReplyOverride((req) => { if (!isCommit(req)) return undefined; poke(mock, k0, 3310, 19008); return [...req]; });
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(false);
    mock.setReplyOverride(undefined);
    const rest = await mkbw.restoreJournal();
    expect(rest.ok, rest.message).toBe(true);
    expect(await rc(mock, k0)).toEqual(OLD);
    expect((await mock.getPerformance(k0)).normalPress).toBe(3.4);
  });

  async function shorterThanProfile2() {
    const ctx = await connectGenericReady('g60');
    const { device, mkbw, perf, mock } = ctx;
    await setTuning(mock, device.keys[0], 1, { normalPress: 3.4, normalRelease: 3.4 });
    const plan = perf.planGenericSwitch([0], { origin: 'list', rangeUm: 3300, coefficient: 19000, assign: null });
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(true);
    await device.switchProfile(1);
    await waitForAutoWrites(mkbw);
    await perf.load(true);
    return ctx;
  }

  it('G-48: a shorter switch leaves another profile with a deeper distance: Travel stays on there, and "fit" lowers it', async () => {
    const { device, mkbw, perf, mock } = await shorterThanProfile2();
    expect(perf.deepKeys).toEqual([0]);
    expect(mkbw.featureChecks.perf).toMatchObject({ ok: true });
    expect(mkbw.featureChecks.advanced).toMatchObject({ ok: true });
    expect(perf.fixDeepTravel()).toBe(1);
    await useSyncStore().flush();
    expect((await mock.getPerformance(device.keys[0])).normalPress).toBe(3.3);
    expect(perf.deepKeys).toEqual([]);
  });

  it('G-49: in that profile an edit of another value of the key is saved, and lowers the deep one with it', async () => {
    const { device, perf, mock } = await shorterThanProfile2();
    perf.apply([0], () => ({ rtPress: 0.4 }), 'edit');
    await useSyncStore().flush();
    const p = await mock.getPerformance(device.keys[0]);
    expect([p.rtPress, p.normalPress, p.axisRangeMax]).toEqual([0.4, 3.3, 3300]);
  });

  it('G-44: there, undo of a still shorter switch gives the switch back and a distance that fits it, not the deeper one', async () => {
    const { device, perf, mock } = await shorterThanProfile2();
    const plan = perf.planGenericSwitch([0], { origin: 'list', rangeUm: 3200, coefficient: 19000, assign: null });
    expect(plan.keys[0].lowered.map((l) => [l.field, l.fromMm, l.toMm])).toContainEqual(['normalPress', 3.4, 3.2]);
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(true);
    useHistoryStore().undo();
    expect(await perf.waitForSwitchReplay()).toMatchObject({ ok: true, saved: [0] });
    const p = await mock.getPerformance(device.keys[0]);
    expect([p.axisRangeMax, p.normalPress]).toEqual([3300, 3.3]);
  });

  it('G-50: a distance beyond a travel this app did not set still turns Travel off', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    await setTuning(mock, device.keys[0], 1, { normalPress: 3.7, normalRelease: 3.7 });
    await device.switchProfile(1);
    await vi.waitFor(() => expect(mkbw.featureChecks.perf.reason).toBe(tr('mkbw.feat.perfRange')), { interval: 1 });
    await perf.load(true);
    expect(perf.planGenericSwitch([0], LIST).refusal).toBe('blocked');
  });
});
