// MKB-W C4d step-label coverage for runRestoreInSlot's slot catch (P19–P23).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

type BoomTarget = null | 'buildPlanA' | 'buildPlanB' | 'compareAfterRestore' | 'rgbSleep' | 'profileSelect';

const boom = vi.hoisted(() => ({ fn: null as BoomTarget }));

vi.mock('../src/lib/mkbwRestore', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/mkbwRestore')>();
  return {
    ...real,
    buildPlanA: (...a: Parameters<typeof real.buildPlanA>) => {
      if (boom.fn === 'buildPlanA') {
        boom.fn = null;
        throw new Error('boom-planA');
      }
      return real.buildPlanA(...a);
    },
    buildPlanB: (...a: Parameters<typeof real.buildPlanB>) => {
      if (boom.fn === 'buildPlanB') {
        boom.fn = null;
        throw new Error('boom-planB');
      }
      return real.buildPlanB(...a);
    },
    compareAfterRestore: (...a: Parameters<typeof real.compareAfterRestore>) => {
      if (boom.fn === 'compareAfterRestore') {
        boom.fn = null;
        throw new Error('boom-verify');
      }
      return real.compareAfterRestore(...a);
    },
    buildPhaseFrames: (...a: Parameters<typeof real.buildPhaseFrames>) => {
      const [jobs] = a;
      if (boom.fn === 'rgbSleep' && jobs.length > 0 && jobs.every((j) => j?.kind === 'rgbSleep')) {
        boom.fn = null;
        throw new Error('boom-rgbSleep');
      }
      if (boom.fn === 'profileSelect' && jobs.length > 0 && jobs.every((j) => j?.kind === 'profileSelect')) {
        boom.fn = null;
        throw new Error('boom-profileSelect');
      }
      return real.buildPhaseFrames(...a);
    },
  };
});

import { FAMILY, GenericMockTransport, SAVE_GROUP } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { MKBW_RECORD_PREFIX, perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import type { SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req).filter((f) => isWriteCommand(f));
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const history = useHistoryStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, sync, mkbw, history, mock };
}

function makePerfEditJob(pos: KeyPos, before: Performance, nextPress: number, profile = 0): SyncJob {
  const next: Performance = { ...before, normalPress: nextPress, normalRelease: nextPress };
  return {
    key: `perf:${profile}:${pos.row},${pos.col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: `hành trình phím ${pos.row},${pos.col}`,
    targets: [{ target: `perf:${pos.row},${pos.col}`, before }],
    write: async (t) => { await t.setPerformance(pos, next); },
    verify: async (t) => perfRecordEqual(await t.getPerformance(pos), next),
  };
}

function seedStoredRecord(kbKey: string, patch: Partial<MkbwRecord>): void {
  const existingRaw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  const base: MkbwRecord = existingRaw
    ? (JSON.parse(existingRaw) as MkbwRecord)
    : {
        v: 1,
        rulesVersion: 0,
        optIn: null,
        stop: null,
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: {},
        noserialOpen: {},
      };
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({ ...base, ...patch }));
}

async function resetEnv(): Promise<void> {
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  setActivePinia(createPinia());
  clearToasts();
  localStorage.clear();
  setLocale('vi');
}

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
    if (!settled) throw new Error('Test did not settle under fake timers');
    if (!ok) throw error;
    await p;
  } finally {
    vi.useRealTimers();
  }
}

async function assertReleasedAndWritable(
  device: ReturnType<typeof useDeviceStore>,
  sync: ReturnType<typeof useSyncStore>,
  mkbw: ReturnType<typeof useMkbwStore>,
  history: ReturnType<typeof useHistoryStore>,
  mock: GenericMockTransport,
): Promise<void> {
  expect(mkbw.restoreRunning).toBe(false);
  expect(sync.busy()).toBe(false);
  expect(history.suspended).toBe(false);
  await mkbw.waitForFactsRead();
  expect(mkbw.canWriteKind('perf')).toBe(true);
  const k0 = device.keys[0];
  const beforePerf = await mock.getPerformance(k0);
  const nextPress = beforePerf.normalPress === 1.6 ? 1.7 : 1.6;
  sync.enqueue(makePerfEditJob(k0, beforePerf, nextPress, device.activeProfile));
  await sync.flush();
  expect((await mock.getPerformance(k0)).normalPress).toBe(nextPress);
}

let restorePoll: (() => void) | null = null;

beforeEach(async () => {
  boom.fn = null;
  installLocks();
  await resetEnv();
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  boom.fn = null;
  vi.useRealTimers();
  restorePoll?.();
  restorePoll = null;
  await resetEnv();
  removeLocks();
  vi.restoreAllMocks();
});

describe('MKB-W restore step labels on slot catch (P19–P23)', () => {
  it('P19: unexpected throw in Plan A after Phase 1 reports phasePlanA and releases slot, hold, history, and flag', () => runWithFastTimers(async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(1);

    boom.fn = 'buildPlanA';
    clearToasts();
    sync.lastErrorDetail = null;

    const expectedMsg = tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanA'),
      reason: tr('mkbw.restore.whyError'),
    });
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({ ok: false, message: expectedMsg });
    expect(sync.lastErrorDetail).toBe('boom-planA');
    expect(useToast().items.value.some((item) => item.kind === 'error' && item.text === expectedMsg)).toBe(true);
    expect(device.activeProfile).toBe(0);

    await assertReleasedAndWritable(device, sync, mkbw, history, mock);
  }), 30000);

  it('P20: unexpected throw in Plan B reports phasePlanB and releases slot, hold, history, and flag', () => runWithFastTimers(async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');

    boom.fn = 'buildPlanB';
    clearToasts();
    sync.lastErrorDetail = null;

    const expectedMsg = tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanB'),
      reason: tr('mkbw.restore.whyError'),
    });
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({ ok: false, message: expectedMsg });
    expect(sync.lastErrorDetail).toBe('boom-planB');
    expect(useToast().items.value.some((item) => item.kind === 'error' && item.text === expectedMsg)).toBe(true);

    await assertReleasedAndWritable(device, sync, mkbw, history, mock);
  }), 30000);

  it('P21: unexpected throw in RGB sleep phase reports phaseRgbSleep and releases slot, hold, history, and flag', () => runWithFastTimers(async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    expect(mkbw.canWriteKind('rgbSleep')).toBe(true);

    const beforeSleep = await mock.getRgbSleep();
    const nextSleep = beforeSleep === 10 ? 15 : 10;
    const edited = await sync.runGenericBatch([{
      key: 'edit:rgbSleep',
      kind: 'rgbSleep',
      atOnce: true,
      label: 'thời gian tắt đèn RGB',
      targets: [{ target: 'rgbSleep', before: beforeSleep }],
      write: async (t) => { await t.setRgbSleep(nextSleep); },
      verify: async (t) => (await t.getRgbSleep()) === nextSleep,
    }]);
    expect(edited).toBe(true);
    expect(await mock.getRgbSleep()).toBe(nextSleep);

    boom.fn = 'rgbSleep';
    clearToasts();
    sync.lastErrorDetail = null;

    const expectedMsg = tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phaseRgbSleep'),
      reason: tr('mkbw.restore.whyError'),
    });
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({ ok: false, message: expectedMsg });
    expect(sync.lastErrorDetail).toBe('boom-rgbSleep');
    expect(useToast().items.value.some((item) => item.kind === 'error' && item.text === expectedMsg)).toBe(true);

    await assertReleasedAndWritable(device, sync, mkbw, history, mock);
  }), 30000);

  it('P22: unexpected throw in verify (compareAfterRestore) reports phaseVerify and releases slot, hold, history, and flag', () => runWithFastTimers(async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');

    boom.fn = 'compareAfterRestore';
    clearToasts();
    sync.lastErrorDetail = null;

    const expectedMsg = tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phaseVerify'),
      reason: tr('mkbw.restore.whyError'),
    });
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({ ok: false, message: expectedMsg });
    expect(sync.lastErrorDetail).toBe('boom-verify');
    expect(useToast().items.value.some((item) => item.kind === 'error' && item.text === expectedMsg)).toBe(true);

    await assertReleasedAndWritable(device, sync, mkbw, history, mock);
  }), 30000);

  it('P23: unexpected throw in trailing journal profileSelect reports phaseProfile and releases slot, hold, history, and flag', () => runWithFastTimers(async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];

    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(1);
    const p1Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Orig, 1.8, 1)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    const p1Before: Performance = { ...p1Orig, normalPress: 1.5, normalRelease: 1.5 };
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'p23:1',
          profile: 1,
          kind: 'perf',
          applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p1Before }],
          state: 'differs',
        },
        {
          id: 'p23:2',
          profile: null,
          kind: 'profileSelect',
          applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 0 }],
          state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    boom.fn = 'profileSelect';
    clearToasts();
    sync.lastErrorDetail = null;

    const start = mock.frameLog.length;
    const expectedMsg = tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phaseProfile'),
      reason: tr('mkbw.restore.whyError'),
    });
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: false, message: expectedMsg });
    expect(sync.lastErrorDetail).toBe('boom-profileSelect');
    expect(useToast().items.value.some((item) => item.kind === 'error' && item.text === expectedMsg)).toBe(true);

    // Phase 1 did not run; Plan B wrote & committed profile 1 before the trailing select threw with 0 select frames.
    const writes = writeFramesSince(mock, start);
    expect(writes.some((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02)).toBe(true);
    expect(writes.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x02 && f[2] === SAVE_GROUP.PERFORMANCE)).toBe(true);
    expect(writes.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x03 && f[2] === 0x02)).toBe(false);
    expect(device.activeProfile).toBe(1);

    // Immediate release checks before clearing the unsettled blocking journal, then confirm hold is 0 via flush.
    expect(mkbw.restoreRunning).toBe(false);
    expect(sync.busy()).toBe(false);
    expect(history.suspended).toBe(false);
    const kept = await mkbw.keepCurrentValues();
    expect(kept.ok).toBe(true);
    await assertReleasedAndWritable(device, sync, mkbw, history, mock);
  }), 30000);
});
