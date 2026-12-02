// MKB-W phase C3 — automatic replug check at connect & profile switch (MW6-11), session/profile safety,
// `replugChecking`, `keepCurrentValues` (WR9), and noserial page-memory replug check.
// Covers DESIGN §14.10, §14.11, and §16.3 RG6 case 2 / case 11 / Keep (WR9) / MW6-10 / MW6-11.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { watch } from 'vue';
import { flushPromises } from '@vue/test-utils';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, SAVE_GROUP, TransportTimeoutError } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, Performance } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_BACKUP_PREFIX,
  MKBW_RECORD_PREFIX,
  perfRecordEqual,
  useMkbwStore,
} from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import type { SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';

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

function settle<T>(p: Promise<T>): Promise<T> {
  return vi.isFakeTimers() ? advanceUntilSettled(p, { stepMs: 50 }) : p;
}

/**
 * Hide the page so the idle profile poll reads nothing (device.ts idleForProfilePoll); returns the function that shows
 * it again. Required for every test that counts frames or spies on withTransport (40 ms poll stress).
 */
function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function writeFramesSince(mock: GenericMockTransport, start: number): number {
  return mock.frameLog.slice(start).filter((e) => isWriteCommand(e.req)).length;
}

async function connectAndEnable(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions = { latencyMs: 0 },
) {
  vi.useFakeTimers();
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  await settle(device.connectGenericMock(name, { latencyMs: 0, ...opts }));
  const mock = device.transport as GenericMockTransport;
  await settle(mkbw.takeOptInBackup());
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, sync, mkbw, mock };
}

function makePerfJob(
  row: number,
  col: number,
  before: Performance,
  nextPressMm: number,
  opts: { profile?: number; write?: SyncJob['write']; verify?: SyncJob['verify']; onDrop?: (reason: string) => void } = {},
): SyncJob {
  const next: Performance = { ...before, normalPress: nextPressMm, normalRelease: nextPressMm };
  const profile = opts.profile ?? 0;
  return {
    key: `perf:${profile}:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: `Travel ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: opts.write ?? (async (t) => { await t.setPerformance({ row, col }, next); }),
    verify: opts.verify ?? (async (t) => perfRecordEqual(await t.getPerformance({ row, col }), next)),
    ...(opts.onDrop ? { onDrop: opts.onDrop } : {}),
  };
}

/**
 * Runs a 2-job perf batch where job 1 (1,0) writes and reads back cleanly, and job 2 (1,1) writes then times out on
 * its read-back -> 1st-timeout session stop, 0 commits, 2 'stray' entries, timeouts.perf.count === 1.
 */
async function triggerTwoEntryTimeoutStop() {
  const ctx = await connectAndEnable('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01 01 01' } });
  const { sync, mkbw, mock } = ctx;
  const p0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
  const p1 = await settle(mock.getPerformance({ row: 1, col: 1 }));
  const next0 = p0.normalPress === 1.5 ? 1.8 : 1.5;
  const next1 = p1.normalPress === 1.6 ? 1.9 : 1.6;

  sync.enqueue(makePerfJob(1, 0, p0, next0));
  sync.enqueue(makePerfJob(1, 1, p1, next1));
  await expect(settle(sync.flush())).rejects.toThrow();

  expect(mkbw.boardStop).toBeNull();
  expect(mkbw.sessionStop?.kind).toBe('timeout');
  expect(mkbw.timeouts.perf?.count).toBe(1);
  expect(mkbw.journal).toHaveLength(2);
  expect(mkbw.journal.map((e) => e.state)).toEqual(['stray', 'stray']);
  const kbKey = mkbw.activeKbKey!;
  const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
  return { ...ctx, p0, p1, kbKey, storageKey };
}

beforeEach(() => {
  installLocks();
  clearToasts();
  document.body.innerHTML = '';
  setActivePinia(createPinia());
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  vi.useRealTimers();
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  removeLocks();
  clearToasts();
  vi.restoreAllMocks();
  localStorage.clear();
  setLocale('vi');
});

// ========================================================================= T1

describe('T1 (RG6 case 2 path, kills M1, M10): automatic replug check at connect after mock.replug()', () => {
  it('runs automatically without user action, reads every target, empties journal, sets allMatched, resumes writes, and keeps timeouts[kind] === 1', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock, storageKey } = await triggerTwoEntryTimeoutStop();

    const replugged = mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    await settle(d2.adoptFromFirmware(replugged, true));
    await settle(m2.waitForFactsRead());

    // Every journal target was read automatically during the replug check, with 0 write frames.
    expect(writeFramesSince(replugged, 0)).toBe(0);
    expect(replugged.frameLog.some((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0)).toBe(true);
    expect(replugged.frameLog.some((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 1)).toBe(true);

    // Journal emptied in memory AND storage; lastReplugCheck reports allMatched { n: 2 }.
    expect(m2.journal).toHaveLength(0);
    expect(m2.hasBlockingJournal).toBe(false);
    expect(m2.lastReplugCheck?.checkedCount).toBe(2);
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(0);
    expect(m2.lastReplugCheck?.message).toBe(tr('mkbw.replug.allMatched', { n: 2 }));

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    expect(stored.journal).toEqual([]);

    // Valid opt-in auto-resumed writes with a real Lock 1 grant.
    expect(m2.writesActive).toBe(true);
    expect(replugged.hasGenericGrant).toBe(true);

    // WR15 / C1 (kills M10): clean replug check NEVER resets timeouts[kind].
    expect(m2.timeouts.perf?.count).toBe(1);
    expect(stored.timeouts.perf?.count).toBe(1);
  });
});

// ========================================================================= T2

describe('T2 (RG6 case 11 path, kills M1): reconnect without mock.replug() marks differs and blocks writes', () => {
  it('runs automatically, marks entries differs, reports stillDiff {k}, withholds grant, and a normal edit sends 0 write frames', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock, p0, storageKey } = await triggerTwoEntryTimeoutStop();

    const reconnected = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const s2 = useSyncStore();
    const m2 = useMkbwStore();

    await settle(d2.adoptFromFirmware(reconnected, true));
    await settle(m2.waitForFactsRead());

    expect(m2.journal).toHaveLength(2);
    expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
    expect(m2.lastReplugCheck?.checkedCount).toBe(2);
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(2);
    expect(m2.lastReplugCheck?.message).toBe(tr('mkbw.replug.stillDiff', { k: 2 }));
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.writesActive).toBe(false);
    expect(reconnected.hasGenericGrant).toBe(false);

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    expect(stored.journal.map((e: { state: string }) => e.state)).toEqual(['differs', 'differs']);

    // Normal edit sends 0 write frames (MW6-10).
    const f0 = reconnected.frameLog.length;
    s2.enqueue(makePerfJob(1, 0, p0, 1.2));
    await expect(settle(s2.flush())).rejects.toThrow();
    await flushPromises();
    expect(writeFramesSince(reconnected, f0)).toBe(0);
  });
});

// ========================================================================= T3

describe('T3 (kills M1): writing entry left by a disconnect mid-batch is checked automatically on reconnect', () => {
  it('marks writing entry differs on reconnect without replug, then clears it and resumes after mock.replug()', async () => {
    onTestFinished(pauseProfilePoll());
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const p0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const nextPress = p0.normalPress === 1.5 ? 1.8 : 1.5;

    // Disconnect mid-batch right after 04 02 has been written into RAM (during its 04 01 read-back):
    // simulate USB disconnect without copying flash back to RAM.
    vi.spyOn(mock, 'getPerformance').mockImplementationOnce(async () => {
      // Transport drops mid-batch before read-back completes -> runner leaves entry in state 'writing'.
      await mock.close();
      (mock as unknown as { emitDisconnect: () => void }).emitDisconnect();
      throw new Error('disconnected');
    });

    sync.enqueue(makePerfJob(1, 0, p0, nextPress));
    await expect(settle(sync.flush())).rejects.toThrow();

    const storedAfterDrop = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterDrop.stop).toBeNull();
    expect(storedAfterDrop.journal).toHaveLength(1);
    expect(storedAfterDrop.journal[0].state).toBe('writing');

    // (a) Reconnect WITHOUT replug (RAM still holds nextPress): automatic check marks 'differs' and blocks writes.
    const dropConn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(dropConn, true));
    await settle(m2.waitForFactsRead());

    expect(m2.journal).toHaveLength(1);
    expect(m2.journal[0].state).toBe('differs');
    expect(m2.lastReplugCheck?.checkedCount).toBe(1);
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(m2.lastReplugCheck?.message).toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
    expect(m2.hasBlockingJournal).toBe(true);
    expect(dropConn.hasGenericGrant).toBe(false);

    // (b) Now mock.replug() (RAM back from flash) and reconnect: automatic check clears it and resumes writes.
    const replugged = dropConn.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();
    await settle(d3.adoptFromFirmware(replugged, true));
    await settle(m3.waitForFactsRead());

    expect(m3.journal).toHaveLength(0);
    expect(m3.hasBlockingJournal).toBe(false);
    expect(m3.lastReplugCheck?.message).toBe(tr('mkbw.replug.allMatched', { n: 1 }));
    expect(m3.writesActive).toBe(true);
    expect(replugged.hasGenericGrant).toBe(true);
  });
});

// ========================================================================= T4 (MW6-11)

describe('T4 (MW6-11, kills M2, M3): profile-1 entry ignored on profile 0, checked at once on profile switch', () => {
  async function seedProfile1Entry(opts: { differsInRam: boolean }) {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    // Read profile 1's perf record for key (1, 0) without switching app state.
    mock.setHardwareProfile(1);
    const p1Actual = await settle(mock.getPerformance({ row: 1, col: 0 }));
    mock.setHardwareProfile(0);
    const p1Before: Performance = opts.differsInRam
      ? { ...p1Actual, normalPress: p1Actual.normalPress === 1.2 ? 1.8 : 1.2, normalRelease: p1Actual.normalPress === 1.2 ? 1.8 : 1.2 }
      : p1Actual;

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [{
      id: 'c-p1:1',
      profile: 1,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,0', before: p1Before }],
      state: 'stray',
    }];
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await device.disconnect({ flush: false });

    const freshMock = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const s2 = useSyncStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(freshMock, true));
    await settle(m2.waitForFactsRead());

    // On profile 0 at connect: profile 1 entry was NOT read and keeps its 'stray' state; profile 0 has writes on.
    expect(d2.activeProfile).toBe(0);
    expect(m2.journal).toHaveLength(1);
    expect(m2.journal[0].profile).toBe(1);
    expect(m2.journal[0].state).toBe('stray');
    expect(m2.lastReplugCheck).toBeNull();
    expect(m2.hasBlockingJournal).toBe(false);
    expect(m2.writesActive).toBe(true);
    expect(freshMock.hasGenericGrant).toBe(true);

    return { d2, s2, m2, mock: freshMock, p1Before, storageKey };
  }

  it('(a) keyboard switches to profile 1 by itself: grant ends synchronously before any await, 0 write frames before check reads, entry checked', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, s2, m2, mock, p1Before } = await seedProfile1Entry({ differsInRam: true });

    // Gate the replug check's read so we can verify 0 writes while checking too.
    const gate = deferred<void>();
    const origWithTransport = d2.withTransport;
    let gated = false;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!gated && opts?.exclusive && opts.what === tr('mkbw.replug.what')) {
        gated = true;
        return origWithTransport(async (t) => {
          await gate.promise;
          return fn(t);
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    const fBeforeSwitch = mock.frameLog.length;
    mock.setHardwareProfile(1);
    const switchPromise = d2.profileChangedOnKeyboard(1);

    // SYNCHRONOUSLY right after the switch (before any await): Lock 1 grant MUST already be ended (kills M3)!
    expect(mock.hasGenericGrant).toBe(false);
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.writesActive).toBe(false);

    // An edit attempted before the check's reads finishes sends 0 write frames.
    s2.enqueue(makePerfJob(1, 0, p1Before, 1.4, { profile: 1 }));
    await expect(settle(s2.flush())).rejects.toThrow();
    expect(writeFramesSince(mock, fBeforeSwitch)).toBe(0);

    gate.resolve();
    await settle(switchPromise);
    await settle(m2.waitForFactsRead());

    // 0 write frames went out between the switch and the check's reads (and after).
    const afterSwitch = mock.frameLog.slice(fBeforeSwitch);
    const checkReadIdx = afterSwitch.findIndex((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0);
    expect(checkReadIdx).toBeGreaterThanOrEqual(0);
    expect(afterSwitch.slice(0, checkReadIdx + 1).filter((e) => isWriteCommand(e.req))).toEqual([]);
    expect(writeFramesSince(mock, fBeforeSwitch)).toBe(0);

    // Entry was checked and marked 'differs'; grant stays off (kills M2).
    expect(m2.lastReplugCheck?.checkedCount).toBe(1);
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(m2.journal[0].state).toBe('differs');
    expect(mock.hasGenericGrant).toBe(false);
  });

  it('(b) app calls device.switchProfile(1): grant ends synchronously on switch, 0 write frames between switch and check reads, entry checked', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, mock } = await seedProfile1Entry({ differsInRam: true });

    // Observe mock.hasGenericGrant synchronously inside activeProfile change (registered after mkbw's sync watcher -> kills M3).
    let grantSyncAtSwitch: boolean | null = null;
    const stopWatch = watch(() => d2.activeProfile, (next) => {
      if (next === 1) grantSyncAtSwitch = mock.hasGenericGrant;
    }, { flush: 'sync' });
    onTestFinished(() => stopWatch());

    const fBeforeSwitch = mock.frameLog.length;
    await settle(d2.switchProfile(1));
    await settle(m2.waitForFactsRead());

    expect(grantSyncAtSwitch).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);

    const afterSwitch = mock.frameLog.slice(fBeforeSwitch);
    const switchWriteIdx = afterSwitch.findIndex((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x02 && e.req[3] === 1);
    const checkReadIdx = afterSwitch.findIndex((e, idx) => idx > switchWriteIdx && e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0);
    expect(switchWriteIdx).toBeGreaterThanOrEqual(0);
    expect(checkReadIdx).toBeGreaterThan(switchWriteIdx);
    // Zero write frames between the 02 03 02 switch frame and the replug check's read (or after).
    expect(afterSwitch.slice(switchWriteIdx + 1, checkReadIdx + 1).filter((e) => isWriteCommand(e.req))).toEqual([]);
    expect(afterSwitch.slice(switchWriteIdx + 1).filter((e) => isWriteCommand(e.req))).toEqual([]);

    // Entry was checked and marked 'differs' (kills M2).
    expect(m2.lastReplugCheck?.checkedCount).toBe(1);
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(m2.journal[0].state).toBe('differs');
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.writesActive).toBe(false);
  });
});

// ========================================================================= T5 Keep (WR9)

describe('T5 Keep (WR9, kills M5, M6, M7, M9): keepCurrentValues()', () => {
  async function reachDiffersState(opts: { dropBaseline?: boolean } = {}) {
    const { mock, storageKey } = await triggerTwoEntryTimeoutStop();
    if (opts.dropBaseline) {
      const stored = JSON.parse(localStorage.getItem(storageKey)!);
      for (const id of Object.values(stored.baselines ?? {}) as string[]) {
        localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${id}`);
      }
      stored.baselines = {};
      localStorage.setItem(storageKey, JSON.stringify(stored));
    }

    const reconnected = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(reconnected, true));
    await settle(m2.waitForFactsRead());

    expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
    expect(m2.hasBlockingJournal).toBe(true);
    expect(reconnected.hasGenericGrant).toBe(false);
    return { d2, m2, reconnected, storageKey };
  }

  it('with existing baseline: sends 0 write frames, removes entries from memory and storage, turns writes on, keeps existing baseline deep-equal, preserves timeouts', async () => {
    onTestFinished(pauseProfilePoll());
    const { m2, reconnected, storageKey } = await reachDiffersState({ dropBaseline: false });

    const baselineBefore = structuredClone(m2.getBaseline(0));
    expect(baselineBefore).not.toBeNull();
    expect(m2.hasBaseline(0)).toBe(true);

    const f0 = reconnected.frameLog.length;
    const res = await settle(m2.keepCurrentValues());

    expect(res.ok).toBe(true);
    expect(writeFramesSince(reconnected, f0)).toBe(0);
    expect(m2.journal).toEqual([]);
    expect(m2.hasBlockingJournal).toBe(false);

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    expect(stored.journal).toEqual([]);
    expect(stored.timeouts.perf?.count).toBe(1);
    expect(m2.timeouts.perf?.count).toBe(1);

    // Writes turn on again (kills M7).
    expect(m2.writesActive).toBe(true);
    expect(reconnected.hasGenericGrant).toBe(true);

    // Existing baseline is NEVER replaced — deep-equal before and after (kills M9).
    expect(m2.getBaseline(0)).toEqual(baselineBefore);

    // Guard check: calling keepCurrentValues again when no 'differs' entries remain returns ok: false with existing text.
    const again = await settle(m2.keepCurrentValues());
    expect(again.ok).toBe(false);
    expect(again.reason).toBeTruthy();
  });

  it('with no baseline: reads and stores baseline FIRST (while entries are still open), sends 0 write frames, then removes entries and turns writes on', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, reconnected, storageKey } = await reachDiffersState({ dropBaseline: true });
    expect(m2.hasBaseline(0)).toBe(false);

    let baselineReadRan = false;
    let journalLenDuringBaselineRead = -1;
    const origWithTransport = d2.withTransport;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.backup.what') && !baselineReadRan) {
        baselineReadRan = true;
        journalLenDuringBaselineRead = m2.journal.length;
      }
      return origWithTransport(fn, opts);
    });

    const f0 = reconnected.frameLog.length;
    const res = await settle(m2.keepCurrentValues());

    expect(res.ok).toBe(true);
    expect(writeFramesSince(reconnected, f0)).toBe(0);
    // Baseline read happened BEFORE entries were removed (kills M5 & MW6-16).
    expect(baselineReadRan).toBe(true);
    expect(journalLenDuringBaselineRead).toBe(2);
    expect(m2.hasBaseline(0)).toBe(true);
    expect(m2.getBaseline(0)).not.toBeNull();

    // Entries removed from memory & storage, writes turned on (kills M7).
    expect(m2.journal).toEqual([]);
    expect(m2.hasBlockingJournal).toBe(false);
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    expect(stored.journal).toEqual([]);
    expect(Object.keys(stored.baselines)).toContain('0');
    expect(m2.writesActive).toBe(true);
    expect(reconnected.hasGenericGrant).toBe(true);
  });

  it('when baseline read fails (timeout on first read): removes nothing from memory or storage and returns ok: false', async () => {
    onTestFinished(pauseProfilePoll());
    const { m2, reconnected, storageKey } = await reachDiffersState({ dropBaseline: true });
    expect(m2.hasBaseline(0)).toBe(false);

    // Inject timeout on the very first read of readProfileBackupFromTransport (03 05 00).
    reconnected.setReplyOverride((req) => (req[0] === 0x03 && req[1] === 0x05 && req[2] === 0 ? null : undefined));

    const f0 = reconnected.frameLog.length;
    const res = await settle(m2.keepCurrentValues());

    expect(res.ok).toBe(false);
    expect(res.reason).toBeTruthy();
    expect(writeFramesSince(reconnected, f0)).toBe(0);
    expect(m2.hasBaseline(0)).toBe(false);

    // Nothing removed in memory or storage (kills M6).
    expect(m2.journal).toHaveLength(2);
    expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    expect(stored.journal).toHaveLength(2);
    expect(stored.journal.map((e: { state: string }) => e.state)).toEqual(['differs', 'differs']);
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.writesActive).toBe(false);
    expect(reconnected.hasGenericGrant).toBe(false);
  });
});

// ========================================================================= T6

describe('T6 (kills M4): session and profile safety during runReplugCheck', () => {
  it('disconnect during check mutates nothing on the new connection', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const p0 = await settle(mock.getPerformance({ row: 1, col: 0 }));

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [{
      id: 'c-stale:1',
      profile: 0,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,0', before: p0 }],
      state: 'stray',
    }];
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await device.disconnect({ flush: false });

    // Connection 1 has matching RAM, so Check #1 computes matchedIds = {'c-stale:1'}, then pauses before returning.
    const conn1 = mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d = useDeviceStore();
    const m = useMkbwStore();

    const holdConn1Check = deferred<void>();
    const conn1ReadDone = deferred<void>();
    const origWithTransport = d.withTransport;
    let pausedFirst = false;
    vi.spyOn(d, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!pausedFirst && opts?.exclusive && opts.what === tr('mkbw.replug.what')) {
        pausedFirst = true;
        return origWithTransport(async (t) => {
          const out = await fn(t);
          conn1ReadDone.resolve();
          await holdConn1Check.promise;
          return out;
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    await settle(d.adoptFromFirmware(conn1, true));
    await settle(conn1ReadDone.promise);
    expect(m.replugChecking).toBe(true);

    // Disconnect and connect conn2 whose 04 01 read times out cleanly (so conn2 leaves the entry 'stray' and lastReplugCheck null).
    await d.disconnect({ flush: false });
    const conn2 = conn1.reconnect({ quirks: { missing: '04 01' } });
    await settle(d.adoptFromFirmware(conn2, true));
    await settle(m.waitForFactsRead());

    expect(m.journal).toHaveLength(1);
    expect(m.journal[0].state).toBe('stray');
    expect(m.lastReplugCheck).toBeNull();
    expect(conn2.hasGenericGrant).toBe(false);

    // Now let Check #1 from conn1 resolve -> MUST NOT mutate conn2's journal, storage, lastReplugCheck, or grant (kills M4)!
    holdConn1Check.resolve();
    await flushPromises();
    await settle(Promise.resolve());

    expect(m.journal).toHaveLength(1);
    expect(m.journal[0].id).toBe('c-stale:1');
    expect(m.journal[0].state).toBe('stray');
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal).toHaveLength(1);
    expect(storedAfter.journal[0].state).toBe('stray');
    expect(m.lastReplugCheck).toBeNull();
    expect(conn2.hasGenericGrant).toBe(false);
    expect(m.writesActive).toBe(false);
  });

  it('profile change during check discards the old profile result and runs the new profile check', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    const p0Actual = await settle(mock.getPerformance({ row: 1, col: 0 }));
    mock.setHardwareProfile(1);
    const p1Actual = await settle(mock.getPerformance({ row: 1, col: 1 }));
    mock.setHardwareProfile(0);
    const p1DiffBefore: Performance = {
      ...p1Actual,
      normalPress: p1Actual.normalPress === 1.3 ? 1.8 : 1.3,
      normalRelease: p1Actual.normalPress === 1.3 ? 1.8 : 1.3,
    };

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [
      {
        id: 'c-prof0:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: p0Actual }], // matches on profile 0
        state: 'stray',
      },
      {
        id: 'c-prof1:1',
        profile: 1,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,1', before: p1DiffBefore }], // differs on profile 1
        state: 'stray',
      },
    ];
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await device.disconnect({ flush: false });

    const conn = mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d = useDeviceStore();
    const m = useMkbwStore();

    const holdProf0Check = deferred<void>();
    const prof0ReadDone = deferred<void>();
    const origWithTransport = d.withTransport;
    let pausedProf0 = false;
    vi.spyOn(d, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!pausedProf0 && opts?.exclusive && opts.what === tr('mkbw.replug.what')) {
        pausedProf0 = true;
        return origWithTransport(async (t) => {
          const out = await fn(t);
          prof0ReadDone.resolve();
          await holdProf0Check.promise;
          return out;
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    await settle(d.adoptFromFirmware(conn, true));
    await settle(prof0ReadDone.promise);

    // Switch keyboard to profile 1 while profile 0's replug check is still in flight.
    conn.setHardwareProfile(1);
    const switchP = d.profileChangedOnKeyboard(1);
    holdProf0Check.resolve();

    await settle(switchP);
    await settle(m.waitForFactsRead());

    // Profile 0's check result was discarded: c-prof0:1 MUST STILL BE in journal as 'stray' (kills M4)!
    const e0 = m.journal.find((e) => e.id === 'c-prof0:1');
    const e1 = m.journal.find((e) => e.id === 'c-prof1:1');
    expect(e0?.state).toBe('stray');
    expect(e1?.state).toBe('differs');

    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal.find((e: { id: string }) => e.id === 'c-prof0:1')?.state).toBe('stray');
    expect(storedAfter.journal.find((e: { id: string }) => e.id === 'c-prof1:1')?.state).toBe('differs');

    // New profile's check ran and populated lastReplugCheck for profile 1 only.
    expect(m.lastReplugCheck?.checkedCount).toBe(1);
    expect(m.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(m.lastReplugCheck?.comparisons[0]?.target).toBe('perf:1,1');
    expect(m.lastReplugCheck?.message).toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
    expect(conn.hasGenericGrant).toBe(false);
  });
});

// ========================================================================= T7

describe('T7 (kills M8): replugChecking reflects exclusive read lifetime on success and failure', () => {
  it('is true while the exclusive read runs, and false after success and after a failure', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock } = await triggerTwoEntryTimeoutStop();

    // (1) Success path
    const replugged = mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    const gateOk = deferred<void>();
    const enteredOk = deferred<void>();
    const origWithTransport2 = d2.withTransport;
    let interceptedOk = false;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!interceptedOk && opts?.exclusive && opts.what === tr('mkbw.replug.what')) {
        interceptedOk = true;
        enteredOk.resolve();
        return origWithTransport2(async (t) => {
          await gateOk.promise;
          return fn(t);
        }, opts);
      }
      return origWithTransport2(fn, opts);
    });

    await settle(d2.adoptFromFirmware(replugged, true));
    await settle(enteredOk.promise);
    expect(m2.replugChecking).toBe(true);

    gateOk.resolve();
    await settle(m2.waitForFactsRead());
    expect(m2.replugChecking).toBe(false);
    expect(m2.journal).toHaveLength(0);

    // (2) Failure path (kills M8): true during the read, false after the read throws.
    await d2.disconnect({ flush: false });
    const { mock: mockFail } = await (async () => {
      setActivePinia(createPinia());
      localStorage.clear();
      return triggerTwoEntryTimeoutStop();
    })();
    const failConn = mockFail.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();

    const gateFail = deferred<void>();
    const enteredFail = deferred<void>();
    const origWithTransport3 = d3.withTransport;
    let interceptedFail = false;
    vi.spyOn(d3, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!interceptedFail && opts?.exclusive && opts.what === tr('mkbw.replug.what')) {
        interceptedFail = true;
        enteredFail.resolve();
        return origWithTransport3(async () => {
          await gateFail.promise;
          throw new TransportTimeoutError([0x04, 0x01]);
        }, opts);
      }
      return origWithTransport3(fn, opts);
    });

    await settle(d3.adoptFromFirmware(failConn, true));
    await settle(enteredFail.promise);
    expect(m3.replugChecking).toBe(true);

    gateFail.resolve();
    await settle(m3.waitForFactsRead());
    expect(m3.replugChecking).toBe(false);
  });
});

// ========================================================================= T8

describe('T8: read timeout in replug check leaves entries unchanged, sets no stop, keeps timeouts, no unhandled rejection', () => {
  it('handles TransportTimeoutError cleanly during automatic and direct runReplugCheck calls', async () => {
    onTestFinished(pauseProfilePoll());
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const proc = process as unknown as {
      on?: (ev: string, fn: (r: unknown) => void) => void;
      off?: (ev: string, fn: (r: unknown) => void) => void;
    };
    proc.on?.('unhandledRejection', onUnhandled);
    onTestFinished(() => { proc.off?.('unhandledRejection', onUnhandled); });

    const { mock, storageKey } = await triggerTwoEntryTimeoutStop();
    const storedBefore = localStorage.getItem(storageKey);

    const replugged = mock.replug({ quirks: { missing: '04 01' } });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    await settle(d2.adoptFromFirmware(replugged, true));
    await settle(m2.waitForFactsRead());

    // Direct call also resolves without unhandled rejection.
    await settle(m2.runReplugCheck());
    await flushPromises();

    expect(unhandled).toEqual([]);
    expect(m2.replugChecking).toBe(false);
    expect(m2.journal).toHaveLength(2);
    expect(m2.journal.map((e) => e.state)).toEqual(['stray', 'stray']);
    expect(localStorage.getItem(storageKey)).toBe(storedBefore);
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.sessionStop).toBeNull();
    expect(m2.boardStop).toBeNull();
    expect(m2.timeouts.perf?.count).toBe(1);
    expect(m2.lastReplugCheck).toBeNull();
    expect(m2.writesActive).toBe(false);
    expect(replugged.hasGenericGrant).toBe(false);
  });
});

// ========================================================================= noserial

describe('noserial: replug check and keepCurrentValues work on page-memory journal with 0 storage writes', () => {
  it('checks page-memory journal on profile switch and keeps current values without writing anything to localStorage', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
      latencyMs: 0,
      quirks: { serial: '000000000000000000000000' },
    });
    expect(mkbw.activeNoSerial).toBe(true);
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;

    // Trigger an F4 session stop mid-batch on profile 0 -> keyboard switches to profile 1 while leaving 1 'stray' entry
    // for profile 0 in page memory (and 0 journal entries in localStorage per WR5).
    const p0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const nextPress = p0.normalPress === 1.5 ? 1.8 : 1.5;
    sync.enqueue(makePerfJob(1, 0, p0, nextPress, {
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: nextPress, normalRelease: nextPress });
      },
      verify: async (t) => {
        const ok = perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...p0, normalPress: nextPress, normalRelease: nextPress });
        // Keyboard Fn switches to profile 1 right before step 4's 02 03 01 check!
        mock.setHardwareProfile(1);
        return ok;
      },
    }));
    await expect(settle(sync.flush())).rejects.toThrow();

    expect(device.activeProfile).toBe(1);
    expect(mkbw.sessionStop?.kind).toBe('f4');
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].profile).toBe(0);
    expect(mkbw.journal[0].state).toBe('stray');
    expect(mkbw.hasBlockingJournal).toBe(false);
    const storedBeforeCheck = localStorage.getItem(storageKey);
    expect(JSON.parse(storedBeforeCheck!).journal).toEqual([]);

    // Spy on localStorage writes (ignoring E5's transient `ae64:mkbw-storage-test` probe) during replug check & Keep.
    const snapshotStorage = () => Object.fromEntries(
      Array.from({ length: localStorage.length }, (_, i) => {
        const k = localStorage.key(i)!;
        return [k, localStorage.getItem(k)];
      }),
    );
    const storageBefore = snapshotStorage();
    const recordWrites: string[] = [];
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k !== 'ae64:mkbw-storage-test') recordWrites.push(k);
      return origSetItem.call(this, k, v);
    });

    // Keyboard switches back to profile 0 -> automatic replug check reads page-memory entry, marks 'differs', writes NOTHING to storage!
    mock.setHardwareProfile(0);
    await settle(device.profileChangedOnKeyboard(0));
    await settle(mkbw.waitForFactsRead());

    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('differs');
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(1);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(mkbw.lastReplugCheck?.message).toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
    expect(recordWrites).toEqual([]);
    expect(snapshotStorage()).toEqual(storageBefore);

    // Keep on noserial removes the page-memory entry (existing connection baseline preserved) and STILL writes nothing to storage!
    expect(mkbw.hasBaseline(0)).toBe(true);
    const keepRes = await settle(mkbw.keepCurrentValues());
    expect(keepRes.ok).toBe(true);
    expect(mkbw.journal).toEqual([]);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(recordWrites).toEqual([]);
    expect(snapshotStorage()).toEqual(storageBefore);
  });
});

// ========================================================================= A. F13 path (auto check + Keep)

describe('A. F13 path when record saves throw during automatic replug check and Keep', () => {
  function blockRecordSaves(storageKey: string) {
    const origSetItem = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey) throw new DOMException('quota on record', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });
  }

  function hasCommitSince(mock: GenericMockTransport, start: number): boolean {
    return mock.frameLog.slice(start).some((e) => e.req[0] === 0x02 && e.req[1] === 0x02);
  }

  it('A(1): automatic replug check where every target equals before and record save throws sets storage stop, one F13 toast, dirty/metaDirty, 0 writes, unchanged timeouts', async () => {
    onTestFinished(pauseProfilePoll());
    const f13 = tr('mkbw.storage.stopSaveFailed');

    // (1a) Standard reconnect with entries still in localStorage (setItem throws on removal)
    {
      const { mock, storageKey } = await triggerTwoEntryTimeoutStop();
      const replugged = mock.replug({ quirks: {} });
      setActivePinia(createPinia());
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      clearToasts();

      const setSpy = blockRecordSaves(storageKey);
      try {
        await settle(d2.adoptFromFirmware(replugged, true));
        await settle(m2.waitForFactsRead());

        expect(m2.lastReplugCheck?.checkedCount).toBe(2);
        expect(m2.lastReplugCheck?.stillDifferentCount).toBe(0);
        expect(m2.lastReplugCheck?.message).toBe(tr('mkbw.replug.allMatched', { n: 2 }));
        expect(m2.sessionStop?.kind).toBe('storage');
        expect(m2.sessionStop?.reason).toBe(f13);
        expect(m2.writesEnabled).toBe(false);
        expect(m2.writesActive).toBe(false);
        expect(replugged.hasGenericGrant).toBe(false);
        expect(m2.boardStop).toBeNull();
        expect(m2.timeouts.perf?.count).toBe(1);
        expect(writeFramesSince(replugged, 0)).toBe(0);
        expect(hasCommitSince(replugged, 0)).toBe(false);

        const errorToasts = useToast().items.value.filter((it) => it.kind === 'error');
        expect(errorToasts).toHaveLength(1);
        expect(errorToasts[0].text).toBe(f13);

        // Verify page entry dirty/metaDirty === true via observable item-4 refusal on same-page reconnect (sessionStop resets to null, item 4 beats item 5).
        const probeConn = replugged.reconnect({ quirks: { missing: '04 01' } });
        await settle(d2.adoptFromFirmware(probeConn, true));
        await settle(m2.waitForFactsRead());
        expect(m2.sessionStop).toBeNull();
        expect(m2.refusalReason('perf')).toBe(f13);
        expect(await settle(m2.tryAutoResume())).toBe(false);
      } finally {
        setSpy.mockRestore();
      }
      await d2.disconnect({ flush: false });
    }

    // (1b) Same-page entry held in mem.journal while another tab cleared stored.journal: matched entry leaves in-memory journal ([]), still hits F13 stop & dirty.
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { device, mkbw, mock, storageKey } = await triggerTwoEntryTimeoutStop();
      const stored = JSON.parse(localStorage.getItem(storageKey)!);
      stored.journal = [];
      localStorage.setItem(storageKey, JSON.stringify(stored));

      const replugged = mock.replug({ quirks: {} });
      clearToasts();
      const setSpy = blockRecordSaves(storageKey);
      try {
        await settle(device.adoptFromFirmware(replugged, true));
        await settle(mkbw.waitForFactsRead());

        expect(mkbw.journal).toEqual([]);
        expect(mkbw.hasBlockingJournal).toBe(false);
        expect(mkbw.sessionStop?.kind).toBe('storage');
        expect(mkbw.sessionStop?.reason).toBe(f13);
        expect(mkbw.writesEnabled).toBe(false);
        expect(mkbw.writesActive).toBe(false);
        expect(replugged.hasGenericGrant).toBe(false);
        expect(mkbw.boardStop).toBeNull();
        expect(mkbw.timeouts.perf?.count).toBe(1);
        expect(writeFramesSince(replugged, 0)).toBe(0);
        expect(hasCommitSince(replugged, 0)).toBe(false);

        const errorToasts = useToast().items.value.filter((it) => it.kind === 'error');
        expect(errorToasts).toHaveLength(1);
        expect(errorToasts[0].text).toBe(f13);

        // Same-page reconnect while setItem still throws: sessionStop clears, journal is empty, yet dirty/metaDirty keeps item-4 F13 refusal and blocks auto-resume.
        const probeConn = replugged.reconnect({ quirks: {} });
        await settle(device.adoptFromFirmware(probeConn, true));
        await settle(mkbw.waitForFactsRead());
        expect(mkbw.sessionStop).toBeNull();
        expect(mkbw.hasBlockingJournal).toBe(false);
        expect(mkbw.refusalReason('perf')).toBe(f13);
        expect(await settle(mkbw.tryAutoResume())).toBe(false);
        expect(probeConn.hasGenericGrant).toBe(false);
      } finally {
        setSpy.mockRestore();
      }
    }
  });

  it('A(2): automatic replug check where a target differs and record save throws marks differs in memory, sets storage stop, one F13 toast, dirty/metaDirty, 0 writes, unchanged timeouts', async () => {
    onTestFinished(pauseProfilePoll());
    const f13 = tr('mkbw.storage.stopSaveFailed');
    const { mock, storageKey } = await triggerTwoEntryTimeoutStop();

    const reconnected = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    clearToasts();

    const setSpy = blockRecordSaves(storageKey);
    try {
      await settle(d2.adoptFromFirmware(reconnected, true));
      await settle(m2.waitForFactsRead());

      // In memory: entries updated to 'differs' while localStorage still holds 'stray'.
      expect(m2.journal).toHaveLength(2);
      expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
      expect(JSON.parse(localStorage.getItem(storageKey)!).journal.map((e: { state: string }) => e.state)).toEqual(['stray', 'stray']);

      expect(m2.sessionStop?.kind).toBe('storage');
      expect(m2.sessionStop?.reason).toBe(f13);
      expect(m2.writesEnabled).toBe(false);
      expect(m2.writesActive).toBe(false);
      expect(reconnected.hasGenericGrant).toBe(false);
      expect(m2.boardStop).toBeNull();
      expect(m2.timeouts.perf?.count).toBe(1);
      expect(writeFramesSince(reconnected, 0)).toBe(0);
      expect(hasCommitSince(reconnected, 0)).toBe(false);

      const errorToasts = useToast().items.value.filter((it) => it.kind === 'error');
      expect(errorToasts).toHaveLength(1);
      expect(errorToasts[0].text).toBe(f13);

      // Verify dirty/metaDirty === true via item-4 refusal beating item-5 journal block on same-page reconnect while storage still throws.
      const probeConn = reconnected.reconnect({ quirks: { missing: '04 01' } });
      await settle(d2.adoptFromFirmware(probeConn, true));
      await settle(m2.waitForFactsRead());
      expect(m2.sessionStop).toBeNull();
      expect(m2.hasBlockingJournal).toBe(true);
      expect(m2.refusalReason('perf')).toBe(f13);
    } finally {
      setSpy.mockRestore();
    }

    // Once storage works again, same-page reconnect flushes dirty pageMap so 'differs' reaches localStorage and clears dirty.
    const flushConn = reconnected.reconnect({ quirks: { missing: '04 01' } });
    await settle(d2.adoptFromFirmware(flushConn, true));
    await settle(m2.waitForFactsRead());
    expect(JSON.parse(localStorage.getItem(storageKey)!).journal.map((e: { state: string }) => e.state)).toEqual(['differs', 'differs']);
    expect(m2.refusalReason('perf')).toBe(tr('mkbw.refusal.journalBlocking', { k: 2 }));
  });

  it('A(3): keepCurrentValues() when its stored-record save throws removes entries in memory, sets storage stop, one F13 toast, dirty/metaDirty, 0 writes', async () => {
    onTestFinished(pauseProfilePoll());
    const f13 = tr('mkbw.storage.stopSaveFailed');

    // (3a) Realistic T2 differs state (with existing baseline): setItem throws on Keep's record save.
    {
      const { mock, storageKey } = await triggerTwoEntryTimeoutStop();
      const reconnected = mock.reconnect({ quirks: {} });
      setActivePinia(createPinia());
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      await settle(d2.adoptFromFirmware(reconnected, true));
      await settle(m2.waitForFactsRead());
      expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
      expect(m2.hasBaseline(0)).toBe(true);

      clearToasts();
      const f0 = reconnected.frameLog.length;
      const setSpy = blockRecordSaves(storageKey);
      try {
        const res = await settle(m2.keepCurrentValues());
        expect(res.ok).toBe(true);
        expect(m2.sessionStop?.kind).toBe('storage');
        expect(m2.sessionStop?.reason).toBe(f13);
        expect(m2.writesEnabled).toBe(false);
        expect(m2.writesActive).toBe(false);
        expect(reconnected.hasGenericGrant).toBe(false);
        expect(m2.boardStop).toBeNull();
        expect(m2.timeouts.perf?.count).toBe(1);
        expect(writeFramesSince(reconnected, f0)).toBe(0);
        expect(hasCommitSince(reconnected, f0)).toBe(false);

        const errorToasts = useToast().items.value.filter((it) => it.kind === 'error');
        expect(errorToasts).toHaveLength(1);
        expect(errorToasts[0].text).toBe(f13);

        // Verify dirty/metaDirty === true via item-4 refusal on same-page reconnect while setItem still throws.
        const probeConn = reconnected.reconnect({ quirks: { missing: '04 01' } });
        await settle(d2.adoptFromFirmware(probeConn, true));
        await settle(m2.waitForFactsRead());
        expect(m2.sessionStop).toBeNull();
        expect(m2.refusalReason('perf')).toBe(f13);
      } finally {
        setSpy.mockRestore();
      }
      await d2.disconnect({ flush: false });
    }

    // (3b) In-memory 'differs' entries while stored.journal was cleared by another tab: Keep removes them in memory ([]), sets storage stop & one F13 toast, 0 writes.
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, storageKey } = await triggerTwoEntryTimeoutStop();
      const reconnected = mock.reconnect({ quirks: {} });
      setActivePinia(createPinia());
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      await settle(d2.adoptFromFirmware(reconnected, true));
      await settle(m2.waitForFactsRead());
      expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);

      const stored = JSON.parse(localStorage.getItem(storageKey)!);
      stored.journal = [];
      localStorage.setItem(storageKey, JSON.stringify(stored));

      clearToasts();
      const f0 = reconnected.frameLog.length;
      const setSpy = blockRecordSaves(storageKey);
      try {
        const res = await settle(m2.keepCurrentValues());
        expect(res.ok).toBe(true);
        expect(m2.journal).toEqual([]);
        expect(m2.hasBlockingJournal).toBe(false);
        expect(m2.sessionStop?.kind).toBe('storage');
        expect(m2.sessionStop?.reason).toBe(f13);
        expect(m2.writesEnabled).toBe(false);
        expect(m2.writesActive).toBe(false);
        expect(reconnected.hasGenericGrant).toBe(false);
        expect(m2.boardStop).toBeNull();
        expect(m2.timeouts.perf?.count).toBe(1);
        expect(writeFramesSince(reconnected, f0)).toBe(0);
        expect(hasCommitSince(reconnected, f0)).toBe(false);

        const errorToasts = useToast().items.value.filter((it) => it.kind === 'error');
        expect(errorToasts).toHaveLength(1);
        expect(errorToasts[0].text).toBe(f13);

        // Same-page reconnect while setItem still throws: dirty/metaDirty keeps item-4 F13 refusal and blocks auto-resume.
        const probeConn = reconnected.reconnect({ quirks: {} });
        await settle(d2.adoptFromFirmware(probeConn, true));
        await settle(m2.waitForFactsRead());
        expect(m2.sessionStop).toBeNull();
        expect(m2.refusalReason('perf')).toBe(f13);
        expect(probeConn.hasGenericGrant).toBe(false);
      } finally {
        setSpy.mockRestore();
      }
    }
  });
});

// ========================================================================= B. Keep & replugChecking lead-mutant gaps (L3, L4, L5, L9, L11)

describe('B. Keep and replugChecking lead-mutant gaps (L3, L4, L5, L9, L11)', () => {
  async function reachNoBaselineDiffersState() {
    const { mock, storageKey } = await triggerTwoEntryTimeoutStop();
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    const origBaselineId = stored.baselines['0'] as string;
    const origBaselineRaw = localStorage.getItem(`${MKBW_BACKUP_PREFIX}${origBaselineId}`)!;
    for (const id of Object.values(stored.baselines ?? {}) as string[]) {
      localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${id}`);
    }
    stored.baselines = {};
    localStorage.setItem(storageKey, JSON.stringify(stored));

    const reconnected = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(reconnected, true));
    await settle(m2.waitForFactsRead());

    expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
    expect(m2.hasBaseline(0)).toBe(false);
    expect(reconnected.hasGenericGrant).toBe(false);
    return { d2, m2, reconnected, storageKey, origBaselineId, origBaselineRaw };
  }

  it('L3: keepCurrentValues() removes only blocking differs entries and leaves unchecked profile-1 entries intact with no grant', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;

    const sleepActual = await settle(mock.getRgbSleep());
    const sleepDiffBefore = sleepActual === 15 ? 30 : 15;
    mock.setHardwareProfile(1);
    const p1Actual = await settle(mock.getPerformance({ row: 1, col: 0 }));
    mock.setHardwareProfile(0);

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [
      {
        id: 'c-global:1',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: sleepDiffBefore }],
        state: 'stray',
      },
      {
        id: 'c-p1:1',
        profile: 1,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: p1Actual }],
        state: 'stray',
      },
    ];
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await device.disconnect({ flush: false });

    const conn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(conn, true));
    await settle(m2.waitForFactsRead());

    // On profile 0: global entry checked -> 'differs'; profile-1 entry untouched -> 'stray'.
    expect(m2.journal.find((e) => e.id === 'c-global:1')?.state).toBe('differs');
    expect(m2.journal.find((e) => e.id === 'c-p1:1')?.state).toBe('stray');

    // Inject timeout on the profile-1 check's perf read so profile-1's entry stays unchecked ('stray') on switch.
    conn.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 ? null : undefined));
    conn.setHardwareProfile(1);
    await settle(d2.profileChangedOnKeyboard(1));
    await settle(m2.waitForFactsRead());
    conn.setReplyOverride(undefined);

    expect(d2.activeProfile).toBe(1);
    expect(m2.journal.find((e) => e.id === 'c-global:1')?.state).toBe('differs');
    expect(m2.journal.find((e) => e.id === 'c-p1:1')?.state).toBe('stray');

    // keepCurrentValues() removes ONLY the global 'differs' entry; profile-1's unchecked 'stray' entry stays and blocks writes (kills L3).
    const res = await settle(m2.keepCurrentValues());
    expect(res.ok).toBe(true);
    expect(m2.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'c-p1:1', state: 'stray' }]);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal.map((e: { id: string; state: string }) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'c-p1:1', state: 'stray' }]);
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.writesActive).toBe(false);
    expect(conn.hasGenericGrant).toBe(false);
  });

  it('L4(a): disconnect during Keep baseline read removes nothing, returns ok false, and stores no baseline on the new connection', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, reconnected, storageKey } = await reachNoBaselineDiffersState();

    const readDone = deferred<void>();
    const gate = deferred<void>();
    const origWithTransport = d2.withTransport;
    let paused = false;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!paused && opts?.exclusive && opts.what === tr('mkbw.backup.what')) {
        paused = true;
        return origWithTransport(async (t) => {
          const out = await fn(t);
          readDone.resolve();
          await gate.promise;
          return out;
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    const keepP = m2.keepCurrentValues();
    await settle(readDone.promise);

    // Disconnect and connect a new connection while Keep's baseline read is returning.
    await d2.disconnect({ flush: false });
    const conn2 = reconnected.reconnect({ quirks: { missing: '04 01' } });
    await settle(d2.adoptFromFirmware(conn2, true));
    await settle(m2.waitForFactsRead());

    gate.resolve();
    const res = await settle(keepP);

    expect(res.ok).toBe(false);
    expect(m2.hasBaseline(0)).toBe(false);
    expect(m2.journal).toHaveLength(2);
    expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal).toHaveLength(2);
    expect(storedAfter.baselines).toEqual({});
    expect(conn2.hasGenericGrant).toBe(false);
  });

  it('L4(b): active profile change during Keep baseline read removes nothing, returns ok false, and stores no baseline for the old profile', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, reconnected, storageKey } = await reachNoBaselineDiffersState();

    const readDone = deferred<void>();
    const gate = deferred<void>();
    const origWithTransport = d2.withTransport;
    let paused = false;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!paused && opts?.exclusive && opts.what === tr('mkbw.backup.what')) {
        paused = true;
        return origWithTransport(async (t) => {
          const out = await fn(t);
          readDone.resolve();
          await gate.promise;
          return out;
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    const keepP = m2.keepCurrentValues();
    await settle(readDone.promise);

    // Switch app activeProfile to 1 after the backup read finished on profile 0 (so backup.global.activeProfile === 0 === profAtStart, isolating line 3126's guard).
    reconnected.setHardwareProfile(1);
    const switchP = d2.profileChangedOnKeyboard(1);

    gate.resolve();
    const res = await settle(keepP);
    await settle(switchP);
    await settle(m2.waitForFactsRead());

    expect(res.ok).toBe(false);
    expect(res.reason).toBe(tr('mkbw.backup.profileChanged'));
    expect(m2.hasBaseline(0)).toBe(false);
    expect(m2.journal).toHaveLength(2);
    expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal).toHaveLength(2);
    expect(storedAfter.baselines['0']).toBeUndefined();
  });

  it('L5: hardware profile changes during Keep baseline read before app follows -> backup reports another profile, nothing removed, ok false with profileChanged, no baseline stored for profAtStart', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, reconnected, storageKey } = await reachNoBaselineDiffersState();

    // Switch hardware profile to 1 inside step 1 (03 05 00) BEFORE readProfileBackupFromTransport reads 02 03 01,
    // while device.activeProfile stays 0, so the read completes cleanly with backup.global.activeProfile === 1 !== profAtStart.
    const origGetLayoutStyle = reconnected.getLayoutStyle.bind(reconnected);
    vi.spyOn(reconnected, 'getLayoutStyle').mockImplementationOnce(async (row) => {
      reconnected.setHardwareProfile(1);
      return origGetLayoutStyle(row);
    });

    const res = await settle(m2.keepCurrentValues());

    expect(d2.activeProfile).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe(tr('mkbw.backup.profileChanged'));
    expect(m2.hasBaseline(0)).toBe(false);
    expect(m2.journal).toHaveLength(2);
    expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal).toHaveLength(2);
    expect(storedAfter.baselines['0']).toBeUndefined();
    expect(reconnected.hasGenericGrant).toBe(false);
  });

  it('L9: baseline appearing in storage while Keep baseline read runs is never overwritten (deep-equal), and entries are removed', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, reconnected, storageKey, origBaselineId, origBaselineRaw } = await reachNoBaselineDiffersState();
    const injectedBaseline = JSON.parse(origBaselineRaw);

    const origWithTransport = d2.withTransport;
    let injected = false;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!injected && opts?.exclusive && opts.what === tr('mkbw.backup.what')) {
        injected = true;
        return origWithTransport(async (t) => {
          const out = await fn(t);
          // Another tab / rebackup stores a baseline for profile 0 before Keep resumes after its await.
          localStorage.setItem(`${MKBW_BACKUP_PREFIX}${origBaselineId}`, origBaselineRaw);
          const cur = JSON.parse(localStorage.getItem(storageKey)!);
          cur.baselines['0'] = origBaselineId;
          localStorage.setItem(storageKey, JSON.stringify(cur));
          return out;
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    const res = await settle(m2.keepCurrentValues());

    expect(res.ok).toBe(true);
    expect(injected).toBe(true);
    // Injected baseline MUST remain unchanged (deep-equal and same stored backup id, kills L9).
    expect(m2.getBaseline(0)).toEqual(injectedBaseline);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.baselines['0']).toBe(origBaselineId);
    // Entries removed and writes resumed.
    expect(m2.journal).toEqual([]);
    expect(storedAfter.journal).toEqual([]);
    expect(m2.hasBlockingJournal).toBe(false);
    expect(m2.writesActive).toBe(true);
    expect(reconnected.hasGenericGrant).toBe(true);
  });

  it('L11: two overlapping direct runReplugCheck() calls keep replugChecking true after the first resolves until the second finishes', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2 } = await reachNoBaselineDiffersState();
    expect(m2.replugChecking).toBe(false);

    const gate1 = deferred<void>();
    const gate2 = deferred<void>();
    const origWithTransport = d2.withTransport;
    let calls = 0;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.replug.what')) {
        const idx = ++calls;
        return origWithTransport(async (t) => {
          await (idx === 1 ? gate1.promise : gate2.promise);
          return fn(t);
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    const p1 = m2.runReplugCheck();
    const p2 = m2.runReplugCheck();
    expect(calls).toBe(2);
    expect(m2.replugChecking).toBe(true);

    // First resolves while second is still waiting -> replugChecking MUST remain true (kills L11).
    gate1.resolve();
    await settle(p1);
    expect(m2.replugChecking).toBe(true);

    // Second resolves -> replugChecking becomes false.
    gate2.resolve();
    await settle(p2);
    expect(m2.replugChecking).toBe(false);
  });
});

// ========================================================================= C. C3-R1, L1, L12

describe('C. C3-R1 (case-3 facts read after check/Keep), L1 (facts-task chain), and L12 (stale profile-switch guard)', () => {
  const PROFILE_TAGGED_KINDS = [
    'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName',
  ] as const;

  async function seedWritesOnProfile0WithProfile1Entry(opts: {
    differsInRam: boolean;
    withProfile1Baseline?: boolean;
  }) {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;

    // Optionally capture a real baseline for profile 1 first, then return to profile 0.
    if (opts.withProfile1Baseline) {
      mock.setHardwareProfile(1);
      device.activeProfile = 1;
      await settle(mkbw.waitForFactsRead());
      expect(mkbw.hasBaseline(1)).toBe(true);
      mock.setHardwareProfile(0);
      device.activeProfile = 0;
      await settle(mkbw.waitForFactsRead());
    }

    mock.setHardwareProfile(1);
    const p1Actual = await settle(mock.getPerformance({ row: 1, col: 0 }));
    mock.setHardwareProfile(0);
    const p1Before: Performance = opts.differsInRam
      ? { ...p1Actual, normalPress: p1Actual.normalPress === 1.2 ? 1.8 : 1.2, normalRelease: p1Actual.normalPress === 1.2 ? 1.8 : 1.2 }
      : p1Actual;

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [{
      id: 'c-p1:1',
      profile: 1,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,0', before: p1Before }],
      state: 'stray',
    }];
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await device.disconnect({ flush: false });

    const conn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(conn, true));
    await settle(m2.waitForFactsRead());

    expect(d2.activeProfile).toBe(0);
    expect(m2.writesEnabled).toBe(true);
    expect(m2.writesActive).toBe(true);
    expect(conn.hasGenericGrant).toBe(true);
    expect(m2.journal).toHaveLength(1);
    expect(m2.journal[0].state).toBe('stray');
    return { d2, m2, conn, storageKey };
  }

  it('C3-R1 (1) double switch: 0 -> 1 (entries clear, facts read held) -> 2 keeps writesEnabled true and grants profile 2 profile-tagged kinds', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn } = await seedWritesOnProfile0WithProfile1Entry({ differsInRam: false });

    const p1FactsEntered = deferred<void>();
    const p1FactsGate = deferred<void>();
    const origWithTransport = d2.withTransport;
    let heldP1Facts = false;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (!heldP1Facts && opts?.exclusive && opts.what === tr('mkbw.backup.what')) {
        heldP1Facts = true;
        return origWithTransport(async (t) => {
          const out = await fn(t);
          p1FactsEntered.resolve();
          await p1FactsGate.promise;
          return out;
        }, opts);
      }
      return origWithTransport(fn, opts);
    });
    const grantSpy = vi.spyOn(conn, 'grantGenericWrites');

    // Switch 0 -> 1: check clears profile 1's entry, then profile 1's case-3 facts read starts and pauses.
    conn.setHardwareProfile(1);
    const sw1 = d2.profileChangedOnKeyboard(1);
    await settle(p1FactsEntered.promise);
    expect(m2.journal).toEqual([]);

    // Switch 1 -> 2 BEFORE profile 1's facts read finishes.
    conn.setHardwareProfile(2);
    const sw2 = d2.profileChangedOnKeyboard(2);
    p1FactsGate.resolve();

    await settle(sw1);
    await settle(sw2);
    await settle(m2.waitForFactsRead());

    // writesEnabled MUST stay true (kills unconditional tryAutoResume in runReplugCheck's tail) and profile 2 gets profile-tagged kinds!
    expect(d2.activeProfile).toBe(2);
    expect(m2.writesEnabled).toBe(true);
    expect(m2.factsReadError).toBeNull();
    expect(m2.profileFactsReady).toBe(true);
    expect(m2.writesActive).toBe(true);
    expect(conn.hasGenericGrant).toBe(true);
    const lastGranted = [...grantSpy.mock.calls.at(-1)![0]];
    for (const k of PROFILE_TAGGED_KINDS) {
      expect(lastGranted).toContain(k);
    }
  });

  it('C3-R1 (2) check + failing case-3 facts read: writesEnabled stays true, factsReadError set, grant excludes profile-tagged kinds; retryFactsRead() restores them', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn } = await seedWritesOnProfile0WithProfile1Entry({ differsInRam: false });

    // Inject timeout on the first read of profile 1's facts read (03 05 00); replug check only reads 04 01 so it clears cleanly first.
    conn.setReplyOverride((req) => (req[0] === 0x03 && req[1] === 0x05 && req[2] === 0 ? null : undefined));
    const grantSpy = vi.spyOn(conn, 'grantGenericWrites');

    conn.setHardwareProfile(1);
    await settle(d2.profileChangedOnKeyboard(1));
    await settle(m2.waitForFactsRead());

    expect(m2.journal).toEqual([]);
    expect(m2.writesEnabled).toBe(true);
    expect(m2.factsReadError).not.toBeNull();
    expect(m2.profileFactsReady).toBe(false);
    expect(conn.hasGenericGrant).toBe(true);
    const narrowedGrant = [...grantSpy.mock.calls.at(-1)![0]];
    expect(narrowedGrant).toEqual(['rgbSleep']);
    for (const k of PROFILE_TAGGED_KINDS) {
      expect(narrowedGrant).not.toContain(k);
    }

    // Clearing the timeout and calling retryFactsRead() restores profile-tagged kinds.
    conn.setReplyOverride(undefined);
    expect(await settle(m2.retryFactsRead())).toBe(true);
    expect(m2.factsReadError).toBeNull();
    expect(m2.profileFactsReady).toBe(true);
    expect(conn.hasGenericGrant).toBe(true);
    const restoredGrant = [...grantSpy.mock.calls.at(-1)![0]];
    for (const k of PROFILE_TAGGED_KINDS) {
      expect(restoredGrant).toContain(k);
    }
  });

  it('C3-R1 (3) Keep + failing case-3 facts read: writesEnabled stays true, factsReadError set, grant excludes profile-tagged kinds; retryFactsRead() restores them', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn } = await seedWritesOnProfile0WithProfile1Entry({
      differsInRam: true,
      withProfile1Baseline: true,
    });

    // Switch to profile 1 -> check marks entry 'differs', ends Lock 1 grant while writesEnabled stays true.
    conn.setHardwareProfile(1);
    await settle(d2.profileChangedOnKeyboard(1));
    await settle(m2.waitForFactsRead());

    expect(m2.writesEnabled).toBe(true);
    expect(m2.journal[0]?.state).toBe('differs');
    expect(m2.hasBaseline(1)).toBe(true);
    expect(m2.profileFactsReady).toBe(false);
    expect(conn.hasGenericGrant).toBe(false);

    // Inject timeout on the case-3 facts read that runs in Keep's tail after removing the 'differs' entry.
    conn.setReplyOverride((req) => (req[0] === 0x03 && req[1] === 0x05 && req[2] === 0 ? null : undefined));
    const grantSpy = vi.spyOn(conn, 'grantGenericWrites');

    const res = await settle(m2.keepCurrentValues());
    expect(res.ok).toBe(true);
    expect(m2.journal).toEqual([]);
    // Case-3 failure keeps writesEnabled true with global-only grant and sets factsReadError (kills unconditional tryAutoResume in Keep's tail).
    expect(m2.writesEnabled).toBe(true);
    expect(m2.factsReadError).not.toBeNull();
    expect(m2.profileFactsReady).toBe(false);
    expect(conn.hasGenericGrant).toBe(true);
    const narrowedGrant = [...grantSpy.mock.calls.at(-1)![0]];
    expect(narrowedGrant).toEqual(['rgbSleep']);
    for (const k of PROFILE_TAGGED_KINDS) {
      expect(narrowedGrant).not.toContain(k);
    }

    // retryFactsRead() then restores profile-tagged kinds.
    conn.setReplyOverride(undefined);
    expect(await settle(m2.retryFactsRead())).toBe(true);
    expect(m2.factsReadError).toBeNull();
    expect(m2.profileFactsReady).toBe(true);
    expect(conn.hasGenericGrant).toBe(true);
    const restoredGrant = [...grantSpy.mock.calls.at(-1)![0]];
    for (const k of PROFILE_TAGGED_KINDS) {
      expect(restoredGrant).toContain(k);
    }
  });

  it('L1 (facts-task chain): next scheduled task first frame comes strictly after the in-progress replug check last frame in mock.frameLog', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;

    const p0a = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const p0b = await settle(mock.getPerformance({ row: 1, col: 1 }));
    mock.setHardwareProfile(1);
    const p1cActual = await settle(mock.getPerformance({ row: 1, col: 2 }));
    mock.setHardwareProfile(0);
    const p1cDiff: Performance = {
      ...p1cActual,
      normalPress: p1cActual.normalPress === 1.3 ? 1.8 : 1.3,
      normalRelease: p1cActual.normalPress === 1.3 ? 1.8 : 1.3,
    };

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [
      { id: 'c-p0:1', profile: 0, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,0', before: p0a }], state: 'stray' },
      { id: 'c-p0:2', profile: 0, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,1', before: p0b }], state: 'stray' },
      { id: 'c-p1:1', profile: 1, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,2', before: p1cDiff }], state: 'stray' },
    ];
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await device.disconnect({ flush: false });

    const conn = mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    // Hold the reply to check #1's FIRST read (04 01 01 00) AFTER its frame has already hit conn.frameLog,
    // before check #1 sends its LAST read (04 01 01 01).
    const firstFrameSent = deferred<void>();
    const holdFirstReply = deferred<void>();
    const origGetPerf = conn.getPerformance.bind(conn);
    let held = false;
    vi.spyOn(conn, 'getPerformance').mockImplementation(async (pos) => {
      const res = await origGetPerf(pos);
      if (!held && pos.row === 1 && pos.col === 0) {
        held = true;
        firstFrameSent.resolve();
        await holdFirstReply.promise;
      }
      return res;
    });

    await settle(d2.adoptFromFirmware(conn, true));
    await settle(firstFrameSent.promise);

    // Profile switches to 1 while check #1 is still in flight -> schedules check #2 (perf:1,2).
    conn.setHardwareProfile(1);
    const sw1 = d2.profileChangedOnKeyboard(1);

    // Release check #1's held reply and let both tasks finish.
    holdFirstReply.resolve();
    await settle(sw1);
    await settle(m2.waitForFactsRead());

    const check1FirstIdx = conn.frameLog.findIndex((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0);
    const check1LastIdx = conn.frameLog.findIndex((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 1);
    const nextTaskFirstIdx = conn.frameLog.findIndex((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 2);

    expect(check1FirstIdx).toBeGreaterThanOrEqual(0);
    expect(check1LastIdx).toBeGreaterThan(check1FirstIdx);
    expect(nextTaskFirstIdx).toBeGreaterThan(check1LastIdx);
  });

  it('L12 (stale profile-switch guard): 0 -> 3 (held) -> 1 (blocking) -> 2 (clean) leaves lastReplugCheck unchanged, never reads profile 1 targets, and leaves profile 1 entries untouched', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn, storageKey } = await seedWritesOnProfile0WithProfile1Entry({ differsInRam: true });
    const prevCheck = structuredClone(m2.lastReplugCheck);
    expect(prevCheck).toBeNull();

    const p3ReadDone = deferred<void>();
    const p3ReadGate = deferred<void>();
    const origWithTransport = d2.withTransport;
    let heldP3 = false;
    let replugCheckCalls = 0;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.replug.what')) replugCheckCalls++;
      if (!heldP3 && opts?.exclusive && opts.what === tr('mkbw.backup.what')) {
        heldP3 = true;
        return origWithTransport(async (t) => {
          const out = await fn(t);
          p3ReadDone.resolve();
          await p3ReadGate.promise;
          return out;
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    // Record every profile active on hardware whenever 04 01 (perf) is read after profile 3's read finishes.
    let trackPerfReads = false;
    const perfReadProfiles: number[] = [];
    const origGetPerf = conn.getPerformance.bind(conn);
    vi.spyOn(conn, 'getPerformance').mockImplementation(async (pos) => {
      if (trackPerfReads) {
        perfReadProfiles.push((conn as unknown as { storage: { ram: { activeProfile: number } } }).storage.ram.activeProfile);
      }
      return origGetPerf(pos);
    });

    // Switch 0 -> 3 (no entries) and hold its facts read after it completes.
    conn.setHardwareProfile(3);
    const sw3 = d2.profileChangedOnKeyboard(3);
    await settle(p3ReadDone.promise);
    trackPerfReads = true;

    // While profile 3's task is held: switch 3 -> 1 (has blocking entry c-p1:1), then 1 -> 2 (no entries).
    conn.setHardwareProfile(1);
    const sw1 = d2.profileChangedOnKeyboard(1);
    conn.setHardwareProfile(2);
    const sw2 = d2.profileChangedOnKeyboard(2);

    // Release profile 3's held task and let all queued tasks finish.
    p3ReadGate.resolve();
    await settle(sw3);
    await settle(sw1);
    await settle(sw2);
    await settle(m2.waitForFactsRead());

    expect(d2.activeProfile).toBe(2);
    // Guard skipped the stale profile-1 replug-check task (kills L12): lastReplugCheck unchanged (never set to allMatched {n:0}).
    expect(m2.lastReplugCheck).toEqual(prevCheck);
    expect(replugCheckCalls).toBe(0);
    // Profile 1's targets were NEVER read, and profile 1's entry stays untouched as 'stray' in memory & storage.
    expect(perfReadProfiles).not.toContain(1);
    expect(m2.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'c-p1:1', state: 'stray' }]);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal.map((e: { id: string; state: string }) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'c-p1:1', state: 'stray' }]);
  });

  it('L12 (b) stale profile-switch guard when destination also blocks: 0 -> 3 (held) -> 1 (blocking) -> 2 (blocking differs) checks profile 2 only once', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;

    mock.setHardwareProfile(1);
    const p1Actual = await settle(mock.getPerformance({ row: 1, col: 0 }));
    mock.setHardwareProfile(2);
    const p2Actual = await settle(mock.getPerformance({ row: 1, col: 1 }));
    mock.setHardwareProfile(0);
    const p2Diff: Performance = {
      ...p2Actual,
      normalPress: p2Actual.normalPress === 1.3 ? 1.8 : 1.3,
      normalRelease: p2Actual.normalPress === 1.3 ? 1.8 : 1.3,
    };

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [
      { id: 'c-p1:1', profile: 1, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,0', before: p1Actual }], state: 'stray' },
      { id: 'c-p2:1', profile: 2, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,1', before: p2Diff }], state: 'stray' },
    ];
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await device.disconnect({ flush: false });

    const conn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(conn, true));
    await settle(m2.waitForFactsRead());
    expect(m2.writesActive).toBe(true);

    const p3ReadDone = deferred<void>();
    const p3ReadGate = deferred<void>();
    const origWithTransport = d2.withTransport;
    let heldP3 = false;
    let replugCheckCalls = 0;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.replug.what')) replugCheckCalls++;
      if (!heldP3 && opts?.exclusive && opts.what === tr('mkbw.backup.what')) {
        heldP3 = true;
        return origWithTransport(async (t) => {
          const out = await fn(t);
          p3ReadDone.resolve();
          await p3ReadGate.promise;
          return out;
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    conn.setHardwareProfile(3);
    const sw3 = d2.profileChangedOnKeyboard(3);
    await settle(p3ReadDone.promise);
    const fAfterP3 = conn.frameLog.length;

    // Queue stale profile-1 blocking task, then switch to profile 2 (which also has a differing entry).
    conn.setHardwareProfile(1);
    const sw1 = d2.profileChangedOnKeyboard(1);
    conn.setHardwareProfile(2);
    const sw2 = d2.profileChangedOnKeyboard(2);

    p3ReadGate.resolve();
    await settle(sw3);
    await settle(sw1);
    await settle(sw2);
    await settle(m2.waitForFactsRead());

    // Stale profile-1 task skipped by (conn, nextProf) guard (kills L12): profile 2 checked ONCE, never twice.
    expect(d2.activeProfile).toBe(2);
    expect(replugCheckCalls).toBe(1);
    const p2TargetReads = conn.frameLog.slice(fAfterP3).filter(
      (e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 1,
    );
    expect(p2TargetReads).toHaveLength(1);
    expect(m2.journal.find((e) => e.id === 'c-p1:1')?.state).toBe('stray');
    expect(m2.journal.find((e) => e.id === 'c-p2:1')?.state).toBe('differs');
  });

  it('revisit same profile while check is held (0 -> 1 -> 0 -> 1): second queued task skips runReplugCheck once entries clear, preserving real lastReplugCheck, single target read, and profile-1 grant', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;

    mock.setHardwareProfile(1);
    const p1a = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const p1b = await settle(mock.getPerformance({ row: 1, col: 1 }));
    mock.setHardwareProfile(0);

    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [
      { id: 'c-p1:1', profile: 1, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,0', before: p1a }], state: 'stray' },
      { id: 'c-p1:2', profile: 1, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,1', before: p1b }], state: 'stray' },
    ];
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await device.disconnect({ flush: false });

    const conn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(conn, true));
    await settle(m2.waitForFactsRead());

    expect(d2.activeProfile).toBe(0);
    expect(m2.writesEnabled).toBe(true);
    expect(m2.writesActive).toBe(true);
    expect(m2.journal).toHaveLength(2);

    // Hold the first profile-1 check's first read reply so we can queue 1 -> 0 -> 1 behind it.
    const firstReplySent = deferred<void>();
    const holdFirstReply = deferred<void>();
    const origGetPerf = conn.getPerformance.bind(conn);
    let held = false;
    vi.spyOn(conn, 'getPerformance').mockImplementation(async (pos) => {
      const res = await origGetPerf(pos);
      if (!held && pos.row === 1 && pos.col === 0) {
        held = true;
        firstReplySent.resolve();
        await holdFirstReply.promise;
      }
      return res;
    });

    let replugCheckCalls = 0;
    let factsReadCalls = 0;
    const origWithTransport = d2.withTransport;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.replug.what')) replugCheckCalls++;
      if (opts?.exclusive && opts.what === tr('mkbw.backup.what')) factsReadCalls++;
      return origWithTransport(fn, opts);
    });
    const grantSpy = vi.spyOn(conn, 'grantGenericWrites');

    const fBefore = conn.frameLog.length;

    // 0 -> 1: starts check #1 on profile 1 and pauses on its held reply.
    conn.setHardwareProfile(1);
    d2.activeProfile = 1;
    await settle(firstReplySent.promise);

    // While check #1 is held, go 1 -> 0 -> 1 (queues a second profile-1 task while entries are still open).
    conn.setHardwareProfile(0);
    d2.activeProfile = 0;
    conn.setHardwareProfile(1);
    d2.activeProfile = 1;

    // Release check #1 and wait for the entire chain to settle.
    holdFirstReply.resolve();
    await settle(m2.waitForFactsRead());

    // Real check result MUST be preserved — never overwritten with allMatched { n: 0 } (kills removing if (hasBlockingJournal.value)).
    expect(m2.journal).toEqual([]);
    expect(m2.lastReplugCheck?.checkedCount).toBe(2);
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(0);
    expect(m2.lastReplugCheck?.message).toBe(tr('mkbw.replug.allMatched', { n: 2 }));
    expect(m2.lastReplugCheck?.message).not.toBe(tr('mkbw.replug.allMatched', { n: 0 }));

    // Profile-1 targets were read only ONCE for the replug check (count frames before the single facts read's 03 05 00).
    expect(replugCheckCalls).toBe(1);
    expect(factsReadCalls).toBe(1);
    const afterSwitch = conn.frameLog.slice(fBefore);
    const factsStartIdx = afterSwitch.findIndex((e) => e.req[0] === 0x03 && e.req[1] === 0x05 && e.req[2] === 0);
    expect(factsStartIdx).toBeGreaterThan(0);
    const checkFrames = afterSwitch.slice(0, factsStartIdx);
    expect(checkFrames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0)).toHaveLength(1);
    expect(checkFrames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 1)).toHaveLength(1);
    // Across the whole window: 1 check read + 1 facts read = 2 reads of each target, never 3+.
    expect(afterSwitch.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0)).toHaveLength(2);
    expect(afterSwitch.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 1)).toHaveLength(2);

    // Writes stay on and profile 1 ends with its profile-tagged kinds granted.
    expect(d2.activeProfile).toBe(1);
    expect(m2.writesEnabled).toBe(true);
    expect(m2.writesActive).toBe(true);
    expect(m2.profileFactsReady).toBe(true);
    expect(conn.hasGenericGrant).toBe(true);
    const lastGranted = [...grantSpy.mock.calls.at(-1)![0]];
    for (const k of PROFILE_TAGGED_KINDS) {
      expect(lastGranted).toContain(k);
    }
  });
});

// ========================================================================= D. Keep inside the facts-task chain

describe('D. keepCurrentValues() inside the facts-task chain', () => {
  /**
   * Produces a stored record with 2 'differs' entries on profile 0 and NO baseline for profile 0, returning a
   * transport ready for a fresh reconnect (replug or reconnect without replug).
   */
  async function seedPersistedDiffersNoBaseline(opts: {
    clearOptIn?: boolean;
    addProfile1KeymapEntry?: boolean;
    addProfile1MatchingPerfEntry?: boolean;
  } = {}) {
    const { mock, storageKey } = await triggerTwoEntryTimeoutStop();
    // First reconnect without replug marks both entries 'differs' in storage.
    const c1 = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d1 = useDeviceStore();
    const m1 = useMkbwStore();
    await settle(d1.adoptFromFirmware(c1, true));
    await settle(m1.waitForFactsRead());
    expect(m1.journal.map((e) => e.state)).toEqual(['differs', 'differs']);

    // Drop profile 0's baseline (and optionally clear optIn / add a profile-1 entry).
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    for (const id of Object.values(stored.baselines ?? {}) as string[]) {
      localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${id}`);
    }
    stored.baselines = {};
    if (opts.clearOptIn) stored.optIn = null;
    if (opts.addProfile1KeymapEntry) {
      c1.setHardwareProfile(1);
      const code10 = await settle(c1.getKeycode({ row: 1, col: 0 }, 0));
      c1.setHardwareProfile(0);
      stored.journal.push({
        id: 'c-p1-km:1',
        profile: 1,
        kind: 'keymap',
        applied: 'onCommit',
        targets: [{ target: 'keymap:0:1,0', before: code10 === 0x04 ? 0x05 : 0x04 }],
        state: 'stray',
      });
    }
    if (opts.addProfile1MatchingPerfEntry) {
      c1.setHardwareProfile(1);
      const p1Actual = await settle(c1.getPerformance({ row: 1, col: 0 }));
      c1.setHardwareProfile(0);
      stored.journal.push({
        id: 'c-p1-after:1',
        profile: 1,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: p1Actual }],
        state: 'stray',
      });
    }
    localStorage.setItem(storageKey, JSON.stringify(stored));
    await d1.disconnect({ flush: false });
    return { mock: c1, storageKey };
  }

  it('D1: Keep pressed while a check is reading waits on the chain so Keep first frame comes after check last frame in mock.frameLog', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock } = await seedPersistedDiffersNoBaseline();

    const conn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    // Hold the auto check's FIRST read reply (04 01 01 00) after its frame hit conn.frameLog, before 04 01 01 01 is sent.
    const firstCheckFrameSent = deferred<void>();
    const holdCheckReply = deferred<void>();
    const origGetPerf = conn.getPerformance.bind(conn);
    let held = false;
    vi.spyOn(conn, 'getPerformance').mockImplementation(async (pos) => {
      const res = await origGetPerf(pos);
      if (!held && pos.row === 1 && pos.col === 0) {
        held = true;
        firstCheckFrameSent.resolve();
        await holdCheckReply.promise;
      }
      return res;
    });

    await settle(d2.adoptFromFirmware(conn, true));
    await settle(firstCheckFrameSent.promise);

    // Press Keep while the check is mid-read (entries are already 'differs' in memory/storage, no baseline).
    const keepP = m2.keepCurrentValues();

    // Release check's held reply and let the chain finish.
    holdCheckReply.resolve();
    const keepRes = await settle(keepP);
    await settle(m2.waitForFactsRead());

    expect(keepRes.ok).toBe(true);
    expect(m2.journal).toEqual([]);
    expect(m2.hasBaseline(0)).toBe(true);
    expect(m2.writesActive).toBe(true);

    // Check's frames (04 01 01 00, 04 01 01 01) MUST finish strictly before Keep's first frame (03 05 00).
    const checkFirstIdx = conn.frameLog.findIndex((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0);
    const checkLastIdx = conn.frameLog.findIndex((e, i) => i > checkFirstIdx && e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 1);
    const keepFirstIdx = conn.frameLog.findIndex((e, i) => i > checkFirstIdx && e.req[0] === 0x03 && e.req[1] === 0x05 && e.req[2] === 0);

    expect(checkFirstIdx).toBeGreaterThanOrEqual(0);
    expect(checkLastIdx).toBeGreaterThan(checkFirstIdx);
    expect(keepFirstIdx).toBeGreaterThan(checkLastIdx);
  });

  it('D2: Keep pressed while a check is reading that clears every entry sends 0 frames and returns the existing not-ok reason', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock } = await seedPersistedDiffersNoBaseline({ clearOptIn: true });

    // Replug reloads RAM from flash -> check clears both entries!
    const conn = mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    const firstCheckFrameSent = deferred<void>();
    const holdCheckReply = deferred<void>();
    const origGetPerf = conn.getPerformance.bind(conn);
    let held = false;
    vi.spyOn(conn, 'getPerformance').mockImplementation(async (pos) => {
      const res = await origGetPerf(pos);
      if (!held && pos.row === 1 && pos.col === 0) {
        held = true;
        firstCheckFrameSent.resolve();
        await holdCheckReply.promise;
      }
      return res;
    });

    let backupCalls = 0;
    const origWithTransport = d2.withTransport;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.backup.what')) backupCalls++;
      return origWithTransport(fn, opts);
    });

    await settle(d2.adoptFromFirmware(conn, true));
    await settle(firstCheckFrameSent.promise);

    // At press time, both entries are STILL 'differs' while the check is held.
    expect(m2.journal.map((e) => e.state)).toEqual(['differs', 'differs']);
    const keepP = m2.keepCurrentValues();

    holdCheckReply.resolve();
    const keepRes = await settle(keepP);
    await settle(m2.waitForFactsRead());

    expect(keepRes.ok).toBe(false);
    expect(keepRes.reason).toBe(tr('mkbw.replug.allMatched', { n: 0 }));
    expect(m2.journal).toEqual([]);
    expect(m2.hasBaseline(0)).toBe(false);
    expect(backupCalls).toBe(0);

    // After check's first frame, ONLY the 2 check frames (04 01 01 00 and 04 01 01 01) were sent — 0 frames from Keep.
    const checkFirstIdx = conn.frameLog.findIndex((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0);
    const tailFrames = conn.frameLog.slice(checkFirstIdx).map((e) => e.req.slice(0, 4));
    expect(tailFrames).toEqual([
      [0x04, 0x01, 1, 0],
      [0x04, 0x01, 1, 1],
    ]);
  });

  it('D3: profile switch during Keep baseline read queues the switch check strictly after Keep last frame (and waitForFactsRead covers Keep)', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock } = await seedPersistedDiffersNoBaseline({ addProfile1KeymapEntry: true });

    const conn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(conn, true));
    await settle(m2.waitForFactsRead());

    expect(m2.hasBaseline(0)).toBe(false);
    expect(m2.journal.filter((e) => e.profile === 0).map((e) => e.state)).toEqual(['differs', 'differs']);
    expect(m2.journal.find((e) => e.id === 'c-p1-km:1')?.state).toBe('stray');

    // Hold Keep's first baseline read reply (03 05 00) after it hits conn.frameLog.
    const keepStarted = deferred<void>();
    const holdKeep = deferred<void>();
    const origGetLayoutStyle = conn.getLayoutStyle.bind(conn);
    let held = false;
    vi.spyOn(conn, 'getLayoutStyle').mockImplementation(async (row) => {
      const res = await origGetLayoutStyle(row);
      if (!held && row === 0) {
        held = true;
        keepStarted.resolve();
        await holdKeep.promise;
      }
      return res;
    });

    let keepLastFrameIdx = -1;
    const origWithTransport = d2.withTransport;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.backup.what')) {
        return origWithTransport(async (t) => {
          try {
            return await fn(t);
          } finally {
            keepLastFrameIdx = conn.frameLog.length - 1;
          }
        }, opts);
      }
      return origWithTransport(fn, opts);
    });

    const fBeforeKeep = conn.frameLog.length;
    const keepP = m2.keepCurrentValues();
    await settle(keepStarted.promise);

    // waitForFactsRead() covers Keep while it is in flight (recorded before releasing so frame-order assertions run too).
    let waitSettled = false;
    const waitP = m2.waitForFactsRead().then(() => { waitSettled = true; });
    await flushPromises();
    const waitSettledDuringKeep = waitSettled;

    // Switch to profile 1 (has blocking keymap:0:1,0 entry whose check sends 03 03 00 01 00) while Keep is held.
    conn.setHardwareProfile(1);
    d2.activeProfile = 1;

    holdKeep.resolve();
    const keepRes = await settle(keepP);
    await settle(waitP);
    await settle(m2.waitForFactsRead());

    // Switch check's 03 03 00 01 00 frame MUST come strictly AFTER Keep's last frame (kills Keep outside chain).
    const afterKeepStart = conn.frameLog.slice(fBeforeKeep);
    const keepLastRelIdx = keepLastFrameIdx - fBeforeKeep;
    const switchCheckIdx = afterKeepStart.findIndex(
      (e) => e.req[0] === 0x03 && e.req[1] === 0x03 && e.req[2] === 0 && e.req[3] === 1 && e.req[4] === 0,
    );
    expect(keepLastRelIdx).toBeGreaterThan(0);
    expect(switchCheckIdx).toBeGreaterThan(keepLastRelIdx);
    expect(waitSettledDuringKeep).toBe(false);
    expect(waitSettled).toBe(true);
    expect(keepRes.ok).toBe(false);
    expect(m2.journal.find((e) => e.id === 'c-p1-km:1')?.state).toBe('differs');
  });

  it('D4: Keep failure returns { ok: false } with no unhandled rejection and the chain keeps running later tasks', async () => {
    onTestFinished(pauseProfilePoll());
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const proc = process as unknown as {
      on?: (ev: string, fn: (r: unknown) => void) => void;
      off?: (ev: string, fn: (r: unknown) => void) => void;
    };
    proc.on?.('unhandledRejection', onUnhandled);
    onTestFinished(() => { proc.off?.('unhandledRejection', onUnhandled); });

    const { mock } = await seedPersistedDiffersNoBaseline({ addProfile1MatchingPerfEntry: true });

    const conn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await settle(d2.adoptFromFirmware(conn, true));
    await settle(m2.waitForFactsRead());

    // Make Keep's baseline read fail with a timeout.
    conn.setReplyOverride((req) => (req[0] === 0x03 && req[1] === 0x05 && req[2] === 0 ? null : undefined));
    const failRes = await settle(m2.keepCurrentValues());
    await flushPromises();

    expect(failRes.ok).toBe(false);
    expect(failRes.reason).toBeTruthy();
    expect(unhandled).toEqual([]);
    expect(m2.hasBaseline(0)).toBe(false);
    expect(m2.journal.filter((e) => e.profile === 0)).toHaveLength(2);

    // Clear timeout: later tasks on the chain MUST still run cleanly!
    conn.setReplyOverride(undefined);
    conn.setHardwareProfile(1);
    d2.activeProfile = 1;
    await settle(m2.waitForFactsRead());
    expect(m2.journal.find((e) => e.id === 'c-p1-after:1')).toBeUndefined();
    expect(m2.lastReplugCheck?.checkedCount).toBe(1);
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(0);

    // Returning to profile 0 and calling Keep again succeeds cleanly on the same chain.
    conn.setHardwareProfile(0);
    d2.activeProfile = 0;
    await settle(m2.waitForFactsRead());
    const okRes = await settle(m2.keepCurrentValues());
    expect(okRes.ok).toBe(true);
    expect(m2.journal).toEqual([]);
    expect(m2.hasBaseline(0)).toBe(true);
    expect(m2.writesActive).toBe(true);
    expect(unhandled).toEqual([]);
  });

  it('D5 (C3-R2): Keep queued behind a check then profile switches to 2 (with its own differs entries) returns profileChanged, sends 0 frames, and leaves profile 2 entries and baseline untouched', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock, storageKey } = await seedPersistedDiffersNoBaseline();

    // Seed profile 2 with its own differing entry (state 'differs') and NO baseline.
    const cProbe = mock.reconnect({ quirks: {} });
    cProbe.setHardwareProfile(2);
    const p2Actual = await settle(cProbe.getPerformance({ row: 1, col: 0 }));
    cProbe.setHardwareProfile(0);
    const p2Diff: Performance = {
      ...p2Actual,
      normalPress: p2Actual.normalPress === 1.3 ? 1.8 : 1.3,
      normalRelease: p2Actual.normalPress === 1.3 ? 1.8 : 1.3,
    };
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal.push({
      id: 'c-p2-diff:1',
      profile: 2,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,0', before: p2Diff }],
      state: 'differs',
    });
    localStorage.setItem(storageKey, JSON.stringify(stored));

    const conn = cProbe.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    // Hold profile 0's auto check after its first read (04 01 01 00).
    const firstCheckFrameSent = deferred<void>();
    const holdCheckReply = deferred<void>();
    const origGetPerf = conn.getPerformance.bind(conn);
    let held = false;
    vi.spyOn(conn, 'getPerformance').mockImplementation(async (pos) => {
      const res = await origGetPerf(pos);
      if (!held && pos.row === 1 && pos.col === 0) {
        held = true;
        firstCheckFrameSent.resolve();
        await holdCheckReply.promise;
      }
      return res;
    });

    let backupCalls = 0;
    const origWithTransport = d2.withTransport;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.backup.what')) backupCalls++;
      return origWithTransport(fn, opts);
    });

    await settle(d2.adoptFromFirmware(conn, true));
    await settle(firstCheckFrameSent.promise);

    // Queue Keep on profile 0, then switch to profile 2 BEFORE Keep runs.
    const keepP = m2.keepCurrentValues();
    conn.setHardwareProfile(2);
    d2.activeProfile = 2;

    holdCheckReply.resolve();
    const keepRes = await settle(keepP);
    await settle(m2.waitForFactsRead());

    expect(keepRes.ok).toBe(false);
    expect(keepRes.reason).toBe(tr('mkbw.backup.profileChanged'));
    expect(backupCalls).toBe(0);
    const checkFirstIdx = conn.frameLog.findIndex((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0);
    // Zero backup/baseline reads (03 05) sent by Keep after check started.
    expect(conn.frameLog.slice(checkFirstIdx).some((e) => e.req[0] === 0x03 && e.req[1] === 0x05)).toBe(false);

    // Profile 2's entry and missing baseline are completely untouched.
    const p2Entry = m2.journal.find((e) => e.id === 'c-p2-diff:1');
    expect(p2Entry?.state).toBe('differs');
    expect(m2.hasBaseline(2)).toBe(false);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal.find((e: { id: string }) => e.id === 'c-p2-diff:1')?.state).toBe('differs');
    expect(storedAfter.baselines['2']).toBeUndefined();
  });

  it('D6 (C3-R2): Keep queued then disconnect and reconnect before Keep runs returns notConnected, sends 0 frames on new connection, and leaves entries untouched', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock, storageKey } = await seedPersistedDiffersNoBaseline();

    const conn1 = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    const firstCheckFrameSent = deferred<void>();
    const holdCheck1 = deferred<void>();
    const origGetPerf = conn1.getPerformance.bind(conn1);
    let held = false;
    vi.spyOn(conn1, 'getPerformance').mockImplementation(async (pos) => {
      const res = await origGetPerf(pos);
      if (!held && pos.row === 1 && pos.col === 0) {
        held = true;
        firstCheckFrameSent.resolve();
        await holdCheck1.promise;
      }
      return res;
    });

    await settle(d2.adoptFromFirmware(conn1, true));
    await settle(firstCheckFrameSent.promise);
    const expectedIds = m2.journal.map((e) => e.id);
    expect(expectedIds).toHaveLength(2);

    // Queue Keep on conn1's chain while check #1 is held.
    const keepP = m2.keepCurrentValues();

    // Disconnect conn1 and reconnect conn2 (missing 04 01 so conn2 leaves the entries untouched as 'differs').
    await d2.disconnect({ flush: false });
    const conn2 = conn1.reconnect({ quirks: { missing: '04 01' } });
    await settle(d2.adoptFromFirmware(conn2, true));
    await settle(m2.waitForFactsRead());

    const fBeforeRelease = conn2.frameLog.length;

    // Release conn1's held check so conn1's queued Keep wakes up on conn2.
    holdCheck1.resolve();
    const keepRes = await settle(keepP);
    await flushPromises();

    expect(keepRes.ok).toBe(false);
    expect(keepRes.reason).toBe(tr('error.notConnected'));
    expect(conn2.frameLog.slice(fBeforeRelease)).toEqual([]);
    expect(m2.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual(
      expectedIds.map((id) => ({ id, state: 'differs' })),
    );
    expect(m2.hasBaseline(0)).toBe(false);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal.map((e: { id: string; state: string }) => ({ id: e.id, state: e.state }))).toEqual(
      expectedIds.map((id) => ({ id, state: 'differs' })),
    );
    expect(storedAfter.baselines).toEqual({});
  });

  it('D7 (C3-R2): at press time entry X is differs (confirmed) and entry Y is unchecked; check marks Y differs -> Keep removes only X and Y stays differs', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock, storageKey } = await triggerTwoEntryTimeoutStop();

    // Entry X (perf:1,0) is already 'differs' (confirmed); entry Y (perf:1,1) is still 'stray' (unchecked).
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    expect(stored.journal).toHaveLength(2);
    stored.journal[0].state = 'differs';
    stored.journal[1].state = 'stray';
    const idX = stored.journal[0].id as string;
    const idY = stored.journal[1].id as string;
    localStorage.setItem(storageKey, JSON.stringify(stored));

    const conn = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    // Hold the connect check after reading X (04 01 01 00), before Y (04 01 01 01) is marked 'differs'.
    const firstCheckFrameSent = deferred<void>();
    const holdCheck = deferred<void>();
    const origGetPerf = conn.getPerformance.bind(conn);
    let held = false;
    vi.spyOn(conn, 'getPerformance').mockImplementation(async (pos) => {
      const res = await origGetPerf(pos);
      if (!held && pos.row === 1 && pos.col === 0) {
        held = true;
        firstCheckFrameSent.resolve();
        await holdCheck.promise;
      }
      return res;
    });

    await settle(d2.adoptFromFirmware(conn, true));
    await settle(firstCheckFrameSent.promise);

    // At press time: X is 'differs' (confirmed), Y is still 'stray' (not confirmed).
    expect(m2.journal.find((e) => e.id === idX)?.state).toBe('differs');
    expect(m2.journal.find((e) => e.id === idY)?.state).toBe('stray');
    const keepP = m2.keepCurrentValues();

    // Release check -> check marks Y 'differs', then Keep runs.
    holdCheck.resolve();
    const keepRes = await settle(keepP);
    await settle(m2.waitForFactsRead());

    expect(keepRes.ok).toBe(true);
    // Only confirmed entry X is removed; Y (which became 'differs' AFTER the press) stays 'differs' (kills mutant (a)).
    expect(m2.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: idY, state: 'differs' }]);
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.journal.map((e: { id: string; state: string }) => ({ id: e.id, state: e.state }))).toEqual([
      { id: idY, state: 'differs' },
    ]);
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.writesActive).toBe(false);
    expect(conn.hasGenericGrant).toBe(false);
  });
});
