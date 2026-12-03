// MKB-W Phase C4d — C4C-R1 (DESIGN v6.45 §14.12, §16.3 RG7 MW7-36):
// A chained facts-chain task is bound to the connection & keyboard where it was queued (and backups also keep press-time profile).
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, SAVE_GROUP } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, Performance } from '../src/protocol';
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
import type { MkbwRecord } from '../src/stores/mkbw';
import { ReportedError, isReported, useSyncStore } from '../src/stores/sync';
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

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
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
  profile = 0,
): SyncJob {
  const next: Performance = { ...before, normalPress: nextPressMm, normalRelease: nextPressMm };
  return {
    key: `perf:${profile}:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: `Travel ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: async (t) => { await t.setPerformance({ row, col }, next); },
    verify: async (t) => perfRecordEqual(await t.getPerformance({ row, col }), next),
  };
}

/**
 * Leaves 2 'stray' perf entries on profile 0 via a 1st-timeout session stop, then reconnects without replug
 * (RAM still differs -> connect-time replug check runs) and holds that connect-time check right after its reads.
 */
async function setupHeldConnectCheck(holdSecond = false, opts: { withProfile1Baseline?: boolean } = {}) {
  const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
    latencyMs: 0,
    quirks: { timeoutOn: '04 01 01 01' },
  });

  if (opts.withProfile1Baseline) {
    // Capture a baseline for profile 1 as well before triggering the timeout stop on profile 0.
    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    await settle(mkbw.waitForFactsRead());
    await settle(mkbw.rebackupProfile());
    mock.setHardwareProfile(0);
    device.activeProfile = 0;
    await settle(mkbw.waitForFactsRead());
  }

  const p0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
  const p1 = await settle(mock.getPerformance({ row: 1, col: 1 }));
  sync.enqueue(makePerfJob(1, 0, p0, p0.normalPress === 1.5 ? 1.8 : 1.5));
  sync.enqueue(makePerfJob(1, 1, p1, p1.normalPress === 1.6 ? 1.9 : 1.6));
  await expect(settle(sync.flush())).rejects.toThrow();

  const kbKey = mkbw.activeKbKey!;
  const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
  const conn = mock.reconnect({ quirks: {} });

  setActivePinia(createPinia());
  const d2 = useDeviceStore();
  const m2 = useMkbwStore();

  const gate = deferred<void>();
  const readsDone = deferred<void>();
  const gate2 = deferred<void>();
  const readsDone2 = deferred<void>();
  const orig = d2.withTransport;
  let held = 0;
  let backupWithTransportCalls = 0;
  vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, wtOpts) => {
    if (wtOpts?.exclusive && wtOpts.what === tr('mkbw.backup.what')) backupWithTransportCalls++;
    if (wtOpts?.exclusive && wtOpts.what === tr('mkbw.replug.what') && (held === 0 || (held === 1 && holdSecond))) {
      held++;
      const g = held === 1 ? gate : gate2;
      const r = held === 1 ? readsDone : readsDone2;
      return orig(async (t) => {
        const out = await fn(t);
        r.resolve();
        await g.promise;
        return out;
      }, wtOpts);
    }
    return orig(fn, wtOpts);
  });

  await settle(d2.adoptFromFirmware(conn, true));
  await settle(readsDone.promise);
  clearToasts();

  return {
    d2,
    m2,
    conn,
    kbKey,
    storageKey,
    gate,
    gate2,
    readsDone2,
    getBackupCalls: () => backupWithTransportCalls,
    resetBackupCalls: () => { backupWithTransportCalls = 0; },
  };
}

function readStoredBaselines(storageKey: string): Record<number, { id: string; raw: string | null }> {
  const raw = localStorage.getItem(storageKey);
  if (!raw) return {};
  const rec = JSON.parse(raw) as MkbwRecord;
  const out: Record<number, { id: string; raw: string | null }> = {};
  for (const [k, id] of Object.entries(rec.baselines)) {
    out[Number(k)] = { id, raw: localStorage.getItem(`${MKBW_BACKUP_PREFIX}${id}`) };
  }
  return out;
}

function storedBackupKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(MKBW_BACKUP_PREFIX)) keys.push(k);
  }
  return keys.sort();
}

function snapshotFeatureChecks(mkbw: ReturnType<typeof useMkbwStore>) {
  return JSON.parse(JSON.stringify(mkbw.featureChecks));
}

/**
 * Intercepts the LAST read of `readProfileBackupFromTransport` (its 2nd `02 03 01` `getActiveProfile` call),
 * lets that read finish normally so `readProfileBackupFromTransport` resolves, and runs `afterRead` before returning.
 */
function hookLastBackupRead(mock: GenericMockTransport, afterRead: () => Promise<void> | void) {
  const orig = mock.getActiveProfile.bind(mock);
  let calls = 0;
  const spy = vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
    const prof = await orig();
    calls++;
    if (calls === 2) await afterRead();
    return prof;
  });
  return { spy, getCalls: () => calls };
}

/**
 * Connects a generic mock with an existing profile-0 baseline in storage, no stored optIn,
 * and no facts read on the current connection (`factsReadDone === false`, `profileFactsReady === false`).
 */
async function connectWithExistingBaselineNoFacts() {
  vi.useFakeTimers();
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
  const mock1 = device.transport as GenericMockTransport;
  await settle(mkbw.takeOptInBackup());
  const kbKey = mkbw.activeKbKey!;
  const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

  await device.disconnect({ flush: false });
  const mock = mock1.reconnect({ quirks: {} });
  await settle(device.adoptFromFirmware(mock, true));
  clearToasts();

  expect(mkbw.factsReadDone).toBe(false);
  expect(mkbw.profileFactsReady).toBe(false);
  expect(mkbw.hasBaseline(0)).toBe(true);
  return { device, mkbw, mock, kbKey, storageKey };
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

describe('C4C-R1 (v6.45, MW7-36) — case (a): profile moves while a page action is queued behind a held chain task', () => {
  it('takeOptInBackup confirmed on profile 0 refuses with profileChanged after move to profile 1 (0 frames, both baselines untouched, optInBackupTaken stays false)', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn, storageKey, gate } = await setupHeldConnectCheck(false, { withProfile1Baseline: true });
    expect(d2.activeProfile).toBe(0);
    expect(m2.optInBackupTaken).toBe(false);
    const baselinesBefore = readStoredBaselines(storageKey);

    // Pause watcher's auto-resume by removing optIn so ONLY takeOptInBackup could send backup frames.
    const rec = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    rec.optIn = null;
    localStorage.setItem(storageKey, JSON.stringify(rec));
    m2.refresh();

    const p = m2.takeOptInBackup();
    const out = p.then((r) => ({ ok: true as const, r }), (e: unknown) => ({ ok: false as const, e }));

    conn.setHardwareProfile(1);
    const sw = d2.profileChangedOnKeyboard(1);
    await flushPromises();
    const framesAtRelease = conn.frameLog.length;

    clearToasts();
    gate.resolve();
    await settle(sw);
    const res = await settle(out);
    await settle(m2.waitForFactsRead());

    expect(d2.activeProfile).toBe(1);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(isReported(res.e)).toBe(true);
      expect(res.e).toBeInstanceOf(ReportedError);
      expect((res.e as Error).message).toBe(tr('mkbw.backup.profileChanged'));
    }
    expect(useToast().items.value.filter((t) => t.kind === 'error' && t.text === tr('mkbw.backup.profileChanged'))).toHaveLength(1);
    expect(m2.optInBackupTaken).toBe(false);
    expect(readStoredBaselines(storageKey)).toEqual(baselinesBefore);
    // Only profileChangedOnKeyboard's own 02 03 01 + layer0 reads ran — zero backup reads (04 01 / 05 01 / 06 01)!
    const laterFrames = conn.frameLog.slice(framesAtRelease).map((e) => e.req);
    expect(laterFrames.some((f) => f[0] === 0x04 || f[0] === 0x05 || f[0] === 0x06)).toBe(false);
    await d2.disconnect({ flush: false });
  });

  it('rebackupProfile confirmed on profile 0 refuses with profileChanged after move to profile 1 (0 frames, both baselines untouched)', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn, storageKey, gate } = await setupHeldConnectCheck(false, { withProfile1Baseline: true });
    expect(d2.activeProfile).toBe(0);
    const baselinesBefore = readStoredBaselines(storageKey);

    // Disable auto-resume so profile 1 watcher sends no backup frames of its own.
    const rec = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    rec.optIn = null;
    localStorage.setItem(storageKey, JSON.stringify(rec));
    m2.refresh();

    const p = m2.rebackupProfile();
    const out = p.then((r) => ({ ok: true as const, r }), (e: unknown) => ({ ok: false as const, e }));

    conn.setHardwareProfile(1);
    const sw = d2.profileChangedOnKeyboard(1);
    await flushPromises();
    const framesAtRelease = conn.frameLog.length;

    clearToasts();
    gate.resolve();
    await settle(sw);
    const res = await settle(out);
    await settle(m2.waitForFactsRead());

    expect(d2.activeProfile).toBe(1);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(isReported(res.e)).toBe(true);
      expect(res.e).toBeInstanceOf(ReportedError);
      expect((res.e as Error).message).toBe(tr('mkbw.backup.profileChanged'));
    }
    expect(useToast().items.value.filter((t) => t.kind === 'error' && t.text === tr('mkbw.backup.profileChanged'))).toHaveLength(1);
    expect(readStoredBaselines(storageKey)).toEqual(baselinesBefore);
    const laterFrames = conn.frameLog.slice(framesAtRelease).map((e) => e.req);
    expect(laterFrames.some((f) => f[0] === 0x04 || f[0] === 0x05 || f[0] === 0x06)).toBe(false);
    await d2.disconnect({ flush: false });
  });

  it('retryFactsRead queued on profile 0 reads and applies to profile 1 only after profile moves before its turn (profile 0 baseline untouched)', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn, storageKey, gate } = await setupHeldConnectCheck();
    expect(d2.activeProfile).toBe(0);
    const p0BaselineBefore = readStoredBaselines(storageKey)[0];
    expect(readStoredBaselines(storageKey)[1]).toBeUndefined();

    // Remove optIn so watcher does not auto-resume; retryFactsRead itself performs the profile-1 facts read.
    const rec = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    rec.optIn = null;
    localStorage.setItem(storageKey, JSON.stringify(rec));
    m2.refresh();

    const p = m2.retryFactsRead();
    conn.setHardwareProfile(1);
    const sw = d2.profileChangedOnKeyboard(1);
    await flushPromises();

    gate.resolve();
    await settle(sw);
    const ok = await settle(p);
    await settle(m2.waitForFactsRead());

    expect(d2.activeProfile).toBe(1);
    expect(ok).toBe(true);
    expect(m2.profileFactsReady).toBe(true);
    // Profile 0 baseline was NOT touched; profile 1 got its missing baseline from the profile-1 read!
    const baselinesAfter = readStoredBaselines(storageKey);
    expect(baselinesAfter[0]).toEqual(p0BaselineBefore);
    expect(baselinesAfter[1]).toBeDefined();
    await d2.disconnect({ flush: false });
  });

  it('probeFeatures queued on profile 0 reads and applies to profile 1 only after profile moves before its turn (no baseline replaced)', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn, storageKey, gate } = await setupHeldConnectCheck();
    expect(d2.activeProfile).toBe(0);
    const baselinesBefore = readStoredBaselines(storageKey);

    const rec = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    rec.optIn = null;
    localStorage.setItem(storageKey, JSON.stringify(rec));
    m2.refresh();

    const p = m2.probeFeatures();
    conn.setHardwareProfile(1);
    const sw = d2.profileChangedOnKeyboard(1);
    await flushPromises();

    gate.resolve();
    await settle(sw);
    await settle(p);
    await settle(m2.waitForFactsRead());

    expect(d2.activeProfile).toBe(1);
    expect(m2.profileFactsReady).toBe(true);
    expect(readStoredBaselines(storageKey)).toEqual(baselinesBefore);
    await d2.disconnect({ flush: false });
  });

  it('runReplugCheck queued on profile 0 checks profile 1 only after profile moves before its turn (profile 0 entries untouched)', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn, storageKey, gate } = await setupHeldConnectCheck();
    expect(d2.activeProfile).toBe(0);
    expect(m2.journal.filter((e) => e.profile === 0).map((e) => e.state)).toEqual(['stray', 'stray']);

    const rec = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    rec.optIn = null;
    localStorage.setItem(storageKey, JSON.stringify(rec));
    m2.refresh();

    const p = m2.runReplugCheck();
    conn.setHardwareProfile(1);
    const sw = d2.profileChangedOnKeyboard(1);
    await flushPromises();

    gate.resolve();
    await settle(sw);
    const res = await settle(p);
    await settle(m2.waitForFactsRead());

    expect(d2.activeProfile).toBe(1);
    // Checked profile 1 (0 entries on profile 1), leaving profile 0's 'stray' entries untouched!
    expect(res.profile).toBe(1);
    expect(res.checkedCount).toBe(0);
    expect(m2.lastReplugCheck?.profile).toBe(1);
    expect(m2.journal.filter((e) => e.profile === 0).map((e) => e.state)).toEqual(['stray', 'stray']);
    await d2.disconnect({ flush: false });
  });
});

describe('C4C-R1 (v6.45, MW7-36) — case (b): replug before turn refuses every page action with error.notConnected and 0 frames on connection 2', () => {
  type ActionName = 'takeOptInBackup' | 'rebackupProfile' | 'retryFactsRead' | 'probeFeatures' | 'runReplugCheck';

  it.each<ActionName>(['takeOptInBackup', 'rebackupProfile', 'retryFactsRead', 'probeFeatures', 'runReplugCheck'])(
    '%s queued on connection 1 refuses on replug with exact V44-6 shape, 1 toast, 0 frames on conn2, and nothing written on conn2',
    async (action) => {
      onTestFinished(pauseProfilePoll());
      const { d2, m2, conn, storageKey, gate, gate2, readsDone2 } = await setupHeldConnectCheck(true);
      const baselinesBefore = readStoredBaselines(storageKey);

      // Queue the page action behind connection 1's held connect-time check.
      let settled = false;
      const runAction = (): Promise<unknown> => {
        switch (action) {
          case 'takeOptInBackup': return m2.takeOptInBackup();
          case 'rebackupProfile': return m2.rebackupProfile();
          case 'retryFactsRead': return m2.retryFactsRead();
          case 'probeFeatures': return m2.probeFeatures();
          case 'runReplugCheck': return m2.runReplugCheck();
        }
      };
      const out = runAction().then(
        (v) => { settled = true; return { ok: true as const, v }; },
        (e: unknown) => { settled = true; return { ok: false as const, e }; },
      );

      // Disconnect connection 1 and connect connection 2 (whose own connect-time check holds at gate2).
      await d2.disconnect({ flush: false });
      const conn2 = conn.reconnect({ quirks: {} });
      const a2 = d2.adoptFromFirmware(conn2, true);
      await settle(readsDone2.promise);

      const conn1FramesAtHold2 = conn.frameLog.length;
      const conn2FramesAtHold2 = conn2.frameLog.length;
      const prevReplug = m2.lastReplugCheck;
      const prevFactsErr = m2.factsReadError;
      clearToasts();

      // Release ONLY connection 1's check!
      gate.resolve();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(100);
      await flushPromises();

      const framesOnConn1 = conn.frameLog.length - conn1FramesAtHold2;
      const framesDuringHold2 = conn2.frameLog.length - conn2FramesAtHold2;
      const toastsRightAfterRefusal = useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }));

      // Nothing written on connection 2 while its check is still held!
      expect(settled).toBe(true);
      expect(framesOnConn1).toBe(0);
      expect(framesDuringHold2).toBe(0);
      expect(m2.optInBackupTaken).toBe(false);
      expect(m2.lastReplugCheck).toBe(prevReplug);
      expect(m2.factsReadError).toBe(prevFactsErr);
      expect(readStoredBaselines(storageKey)).toEqual(baselinesBefore);
      expect(toastsRightAfterRefusal).toEqual([{ kind: 'error', text: tr('error.notConnected') }]);

      const res = await out;
      if (action === 'takeOptInBackup' || action === 'rebackupProfile') {
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(isReported(res.e)).toBe(true);
          expect(res.e).toBeInstanceOf(ReportedError);
          expect((res.e as Error).message).toBe(tr('error.notConnected'));
        }
      } else if (action === 'retryFactsRead') {
        expect(res).toEqual({ ok: true, v: false });
      } else if (action === 'probeFeatures') {
        expect(res).toEqual({ ok: true, v: undefined });
      } else {
        expect(res).toEqual({
          ok: true,
          v: {
            checkedCount: 0,
            stillDifferentCount: 0,
            comparisons: [],
            message: tr('error.notConnected'),
            profile: null,
            failed: false,
          },
        });
      }

      // Release connection 2's check and verify connection 2 finishes cleanly.
      gate2.resolve();
      await settle(a2);
      await settle(m2.waitForFactsRead());
      await d2.disconnect({ flush: false });
    },
  );

  it('scheduled watcher task queued behind held check on connection 1 drops silently on replug (0 frames on conn2, 0 toasts)', async () => {
    onTestFinished(pauseProfilePoll());
    const { d2, m2, conn, gate, gate2, readsDone2 } = await setupHeldConnectCheck(true);

    // Switching profile on connection 1 queues a profile-watcher task via scheduleFactsTask behind gate.
    d2.activeProfile = 1;
    await flushPromises();

    // Replug to connection 2 (held at gate2).
    await d2.disconnect({ flush: false });
    const conn2 = conn.reconnect({ quirks: {} });
    const a2 = d2.adoptFromFirmware(conn2, true);
    await settle(readsDone2.promise);

    const conn2FramesAtHold2 = conn2.frameLog.length;
    clearToasts();

    gate.resolve();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(100);
    await flushPromises();

    expect(conn2.frameLog.length - conn2FramesAtHold2).toBe(0);
    expect(useToast().items.value).toHaveLength(0);

    gate2.resolve();
    await settle(a2);
    await settle(m2.waitForFactsRead());
    await d2.disconnect({ flush: false });
  });

  it('runReplugCheckBody re-checks connection before starting tryAutoResume second withTransport', async () => {
    onTestFinished(pauseProfilePoll());
    const { mock, sync } = await connectAndEnable('g60', {
      latencyMs: 0,
      quirks: { timeoutOn: '04 01 01 01' },
    });
    const p0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const p1 = await settle(mock.getPerformance({ row: 1, col: 1 }));
    sync.enqueue(makePerfJob(1, 0, p0, p0.normalPress === 1.5 ? 1.8 : 1.5));
    sync.enqueue(makePerfJob(1, 1, p1, p1.normalPress === 1.6 ? 1.9 : 1.6));
    await expect(settle(sync.flush())).rejects.toThrow();

    // Actual replug (flash -> RAM): entries MATCH, so runReplugCheckBody wants to call tryAutoResume() (2nd withTransport).
    const conn1 = mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();

    const gate1 = deferred<void>();
    const readsDone1 = deferred<void>();
    const origWt = d2.withTransport;
    let replugCalls = 0;
    let backupCalls = 0;
    vi.spyOn(d2, 'withTransport').mockImplementation(async (fn, opts) => {
      if (opts?.exclusive && opts.what === tr('mkbw.backup.what')) backupCalls++;
      if (opts?.exclusive && opts.what === tr('mkbw.replug.what') && replugCalls === 0) {
        replugCalls++;
        return origWt(async (t) => {
          const out = await fn(t);
          readsDone1.resolve();
          await gate1.promise;
          return out;
        }, opts);
      }
      return origWt(fn, opts);
    });

    await settle(d2.adoptFromFirmware(conn1, true));
    await settle(readsDone1.promise);

    // Disconnect BEFORE gate1 resolves -> runReplugCheckBody must NOT start tryAutoResume's 2nd withTransport!
    await d2.disconnect({ flush: false });
    gate1.resolve();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(100);
    await flushPromises();

    expect(backupCalls).toBe(0);
    expect(m2.writesEnabled).toBe(false);
  });
});

describe('C4C-R1 second layer — chain bodies re-check connection and profile AFTER their own read (mutants N26a–N29, N31)', () => {
  it('N26a: takeOptInBackup rejects with error.notConnected when the connection ends and reconnects during its last read (no applyFacts, no baseline, optInBackupTaken stays false)', async () => {
    onTestFinished(pauseProfilePoll());
    vi.useFakeTimers();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock1 = device.transport as GenericMockTransport;
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    const checksBefore = snapshotFeatureChecks(mkbw);
    clearToasts();

    const hook = hookLastBackupRead(mock1, async () => {
      await device.disconnect({ flush: false });
      const conn2 = mock1.reconnect({ quirks: {} });
      await device.adoptFromFirmware(conn2, true);
    });
    const out = await settle(
      mkbw.takeOptInBackup().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    );
    expect(hook.getCalls()).toBe(2);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(isReported(out.e)).toBe(true);
      expect(out.e).toBeInstanceOf(ReportedError);
      expect((out.e as Error).message).toBe(tr('error.notConnected'));
    }
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('error.notConnected') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksBefore);
    expect(mkbw.optInBackupTaken).toBe(false);
    expect(mkbw.optInBackup).toBeNull();
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);
  });

  // N26a (pure disconnect): the identity comes from the snapshot taken at the read's start, so the body's own
  // session check refuses with error.notConnected instead of a TypeError on a null device.info.
  it('N26a (pure disconnect): takeOptInBackup rejects with ReportedError(error.notConnected) when the connection ends without reconnecting during its last read', async () => {
    onTestFinished(pauseProfilePoll());
    vi.useFakeTimers();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock = device.transport as GenericMockTransport;
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    clearToasts();

    const hook = hookLastBackupRead(mock, async () => {
      await device.disconnect({ flush: false });
    });
    const out = await settle(
      mkbw.takeOptInBackup().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    );
    expect(hook.getCalls()).toBe(2);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(isReported(out.e)).toBe(true);
      expect(out.e).toBeInstanceOf(ReportedError);
      expect((out.e as Error).message).toBe(tr('error.notConnected'));
    }
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('error.notConnected') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(mkbw.optInBackupTaken).toBe(false);
    expect(mkbw.optInBackup).toBeNull();
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);
  });

  it('N26b: takeOptInBackup rejects with mkbw.backup.profileChanged when the profile moves during its last read (optInBackupTaken stays false, no applyFacts, no baseline)', async () => {
    onTestFinished(pauseProfilePoll());
    vi.useFakeTimers();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock = device.transport as GenericMockTransport;
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    const checksBefore = snapshotFeatureChecks(mkbw);
    clearToasts();

    // (1) Both keyboard and app profile move to profile 1 before the last read returns.
    const hook = hookLastBackupRead(mock, () => {
      mock.setHardwareProfile(1);
      device.activeProfile = 1;
    });
    const out1 = await settle(
      mkbw.takeOptInBackup().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    );
    hook.spy.mockRestore();
    expect(hook.getCalls()).toBe(2);
    expect(device.activeProfile).toBe(1);
    expect(out1.ok).toBe(false);
    if (!out1.ok) {
      expect(isReported(out1.e)).toBe(true);
      expect(out1.e).toBeInstanceOf(ReportedError);
      expect((out1.e as Error).message).toBe(tr('mkbw.backup.profileChanged'));
    }
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('mkbw.backup.profileChanged') },
    ]);
    expect(mkbw.optInBackupTaken).toBe(false);
    expect(mkbw.optInBackup).toBeNull();
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksBefore);
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(mkbw.hasBaseline(1)).toBe(false);
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);

    // (2) Keyboard 02 03 01 answers profile 0 while app is still on profile 1 (`backup.global.activeProfile !== pressProfile`).
    clearToasts();
    mock.setHardwareProfile(0);
    const out2 = await settle(
      mkbw.takeOptInBackup().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    );
    expect(out2.ok).toBe(false);
    if (!out2.ok) {
      expect(isReported(out2.e)).toBe(true);
      expect(out2.e).toBeInstanceOf(ReportedError);
      expect((out2.e as Error).message).toBe(tr('mkbw.backup.profileChanged'));
    }
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('mkbw.backup.profileChanged') },
    ]);
    expect(mkbw.optInBackupTaken).toBe(false);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);
  });

  it('N27a: rebackupProfile rejects with error.notConnected when the connection ends and reconnects during its last read (no applyFacts, old baseline unchanged)', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock, storageKey } = await connectWithExistingBaselineNoFacts();
    const baselinesBefore = readStoredBaselines(storageKey);
    const backupKeysBefore = storedBackupKeys();
    const checksBefore = snapshotFeatureChecks(mkbw);

    const hook = hookLastBackupRead(mock, async () => {
      await device.disconnect({ flush: false });
      const conn2 = mock.reconnect({ quirks: {} });
      await device.adoptFromFirmware(conn2, true);
    });
    const out = await settle(
      mkbw.rebackupProfile().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    );
    expect(hook.getCalls()).toBe(2);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(isReported(out.e)).toBe(true);
      expect(out.e).toBeInstanceOf(ReportedError);
      expect((out.e as Error).message).toBe(tr('error.notConnected'));
    }
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('error.notConnected') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksBefore);
    expect(readStoredBaselines(storageKey)).toEqual(baselinesBefore);
    expect(storedBackupKeys()).toEqual(backupKeysBefore);
  });

  // N27a (pure disconnect): the identity comes from the snapshot taken at the read's start, so the body's own
  // session check refuses with error.notConnected instead of a TypeError on a null device.info.
  it('N27a (pure disconnect): rebackupProfile rejects with ReportedError(error.notConnected) when the connection ends without reconnecting during its last read', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock, storageKey } = await connectWithExistingBaselineNoFacts();
    const baselinesBefore = readStoredBaselines(storageKey);
    const backupKeysBefore = storedBackupKeys();

    const hook = hookLastBackupRead(mock, async () => {
      await device.disconnect({ flush: false });
    });
    const out = await settle(
      mkbw.rebackupProfile().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    );
    expect(hook.getCalls()).toBe(2);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(isReported(out.e)).toBe(true);
      expect(out.e).toBeInstanceOf(ReportedError);
      expect((out.e as Error).message).toBe(tr('error.notConnected'));
    }
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('error.notConnected') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(readStoredBaselines(storageKey)).toEqual(baselinesBefore);
    expect(storedBackupKeys()).toEqual(backupKeysBefore);
  });

  it('N27b: rebackupProfile rejects with mkbw.backup.profileChanged when the profile moves during its last read (no applyFacts, old baseline unchanged in storage)', async () => {
    onTestFinished(pauseProfilePoll());
    const { device, mkbw, mock, storageKey } = await connectWithExistingBaselineNoFacts();
    const baselinesBefore = readStoredBaselines(storageKey);
    const backupKeysBefore = storedBackupKeys();
    const checksBefore = snapshotFeatureChecks(mkbw);

    // (1) Both keyboard and app profile move to profile 1 before the last read returns.
    const hook = hookLastBackupRead(mock, () => {
      mock.setHardwareProfile(1);
      device.activeProfile = 1;
    });
    const out1 = await settle(
      mkbw.rebackupProfile().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    );
    hook.spy.mockRestore();
    expect(hook.getCalls()).toBe(2);
    expect(device.activeProfile).toBe(1);
    expect(out1.ok).toBe(false);
    if (!out1.ok) {
      expect(isReported(out1.e)).toBe(true);
      expect(out1.e).toBeInstanceOf(ReportedError);
      expect((out1.e as Error).message).toBe(tr('mkbw.backup.profileChanged'));
    }
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('mkbw.backup.profileChanged') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksBefore);
    expect(readStoredBaselines(storageKey)).toEqual(baselinesBefore);
    expect(storedBackupKeys()).toEqual(backupKeysBefore);

    // (2) Keyboard 02 03 01 answers profile 0 while app is on profile 1 (`backup.global.activeProfile !== pressProfile`).
    clearToasts();
    mock.setHardwareProfile(0);
    const out2 = await settle(
      mkbw.rebackupProfile().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    );
    expect(out2.ok).toBe(false);
    if (!out2.ok) {
      expect(isReported(out2.e)).toBe(true);
      expect(out2.e).toBeInstanceOf(ReportedError);
      expect((out2.e as Error).message).toBe(tr('mkbw.backup.profileChanged'));
    }
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('mkbw.backup.profileChanged') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(readStoredBaselines(storageKey)).toEqual(baselinesBefore);
    expect(storedBackupKeys()).toEqual(backupKeysBefore);
  });

  it('N28a: probeFeatures shows error.notConnected toast and leaves featureChecks and facts unchanged when the connection ends and reconnects during its last read', async () => {
    onTestFinished(pauseProfilePoll());
    vi.useFakeTimers();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock1 = device.transport as GenericMockTransport;
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    const checksBefore = snapshotFeatureChecks(mkbw);
    clearToasts();

    const hook = hookLastBackupRead(mock1, async () => {
      await device.disconnect({ flush: false });
      const conn2 = mock1.reconnect({ quirks: {} });
      await device.adoptFromFirmware(conn2, true);
    });
    await settle(mkbw.probeFeatures());
    expect(hook.getCalls()).toBe(2);
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('error.notConnected') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksBefore);
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);
  });

  // N28a (pure disconnect): the identity comes from the snapshot taken at the read's start, so the body's own
  // session check refuses with error.notConnected instead of a TypeError on a null device.info.
  it('N28a (pure disconnect): probeFeatures shows error.notConnected toast and leaves featureChecks and facts unchanged when the connection ends without reconnecting during its last read', async () => {
    onTestFinished(pauseProfilePoll());
    vi.useFakeTimers();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock = device.transport as GenericMockTransport;
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    clearToasts();

    let checksRightAfterDisconnect: ReturnType<typeof snapshotFeatureChecks> | null = null;
    const hook = hookLastBackupRead(mock, async () => {
      await device.disconnect({ flush: false });
      checksRightAfterDisconnect = snapshotFeatureChecks(mkbw);
    });
    await settle(mkbw.probeFeatures());
    expect(hook.getCalls()).toBe(2);
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('error.notConnected') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(mkbw.featureChecks.rgbSleep).toEqual({ kind: 'rgbSleep', ok: false, reason: tr('mkbw.feat.notRead') });
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksRightAfterDisconnect);
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);
  });

  it('N28b: probeFeatures skips applyFacts and leaves featureChecks and facts unchanged when the profile moves during its last read', async () => {
    onTestFinished(pauseProfilePoll());
    vi.useFakeTimers();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock = device.transport as GenericMockTransport;
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    const checksBefore = snapshotFeatureChecks(mkbw);
    clearToasts();

    // (1) Both keyboard and app profile move to profile 1 before the last read returns.
    const hook = hookLastBackupRead(mock, () => {
      mock.setHardwareProfile(1);
      device.activeProfile = 1;
    });
    await settle(mkbw.probeFeatures());
    hook.spy.mockRestore();
    expect(hook.getCalls()).toBe(2);
    expect(device.activeProfile).toBe(1);
    expect(useToast().items.value).toHaveLength(0);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksBefore);
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);

    // (2) Keyboard 02 03 01 answers profile 0 while app is on profile 1 (`nextProfileFacts.profile !== profAtStart`).
    mock.setHardwareProfile(0);
    await settle(mkbw.probeFeatures());
    expect(useToast().items.value).toHaveLength(0);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksBefore);
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);
  });

  it('N29: retryFactsRead resolves false and shows error.notConnected toast when the connection ends during its last read (no applyFacts, no baseline)', async () => {
    onTestFinished(pauseProfilePoll());
    vi.useFakeTimers();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock1 = device.transport as GenericMockTransport;
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    const checksBefore = snapshotFeatureChecks(mkbw);
    clearToasts();

    // (1) Connection ends and reconnects to a fresh connection on the same keyboard before the last read returns.
    let conn2!: GenericMockTransport;
    const hook1 = hookLastBackupRead(mock1, async () => {
      await device.disconnect({ flush: false });
      conn2 = mock1.reconnect({ quirks: {} });
      await device.adoptFromFirmware(conn2, true);
    });
    const ok1 = await settle(mkbw.retryFactsRead());
    expect(hook1.getCalls()).toBe(2);
    expect(ok1).toBe(false);
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('error.notConnected') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(mkbw.factsReadError).toBeNull();
    expect(snapshotFeatureChecks(mkbw)).toEqual(checksBefore);
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);

    // (2) Connection ends without reconnecting before the last read returns.
    clearToasts();
    const hook2 = hookLastBackupRead(conn2, async () => {
      await device.disconnect({ flush: false });
    });
    const ok2 = await settle(mkbw.retryFactsRead());
    expect(hook2.getCalls()).toBe(2);
    expect(ok2).toBe(false);
    expect(useToast().items.value.map((t) => ({ kind: t.kind, text: t.text }))).toEqual([
      { kind: 'error', text: tr('error.notConnected') },
    ]);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(mkbw.factsReadError).toBeNull();
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);
  });

  it('N31: runFactsRead resolves false with no applyFacts and no stored baseline when keyboard 02 03 01 answers another profile while device.activeProfile has not moved', async () => {
    onTestFinished(pauseProfilePoll());
    // Seed a valid stored optIn with NO stored baselines so connect-time auto-resume triggers runFactsRead({ saveBaselineIfMissing: true }).
    const { mkbw: m1, mock: mock1 } = await connectAndEnable('g60');
    const kbKey = m1.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const rec = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    for (const id of Object.values(rec.baselines)) {
      localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${id}`);
    }
    rec.baselines = {};
    localStorage.setItem(storageKey, JSON.stringify(rec));

    // Reconnect on a fresh Pinia store: initGeneric reads 02 03 01 -> profile 0 (so device.activeProfile === 0),
    // then the keyboard switches hardware profile to 1 before connect-time runFactsRead reads 02 03 01.
    const conn = mock1.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    const origGetActive = conn.getActiveProfile.bind(conn);
    let activeCalls = 0;
    vi.spyOn(conn, 'getActiveProfile').mockImplementation(async () => {
      const p = await origGetActive();
      activeCalls++;
      if (activeCalls === 1) conn.setHardwareProfile(1);
      return p;
    });

    await settle(d2.adoptFromFirmware(conn, true));
    await settle(m2.waitForFactsRead());

    // Connect-time runFactsRead read both 02 03 01 frames (answering 1) while device.activeProfile stayed 0.
    expect(activeCalls).toBe(3);
    expect(d2.activeProfile).toBe(0);
    expect(m2.writesEnabled).toBe(false);
    expect(m2.factsReadDone).toBe(false);
    expect(m2.profileFactsReady).toBe(false);
    expect(m2.factsReadError).toBeNull();
    expect(m2.featureChecks.rgbSleep).toEqual({ kind: 'rgbSleep', ok: false, reason: tr('mkbw.feat.notRead') });
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);

    // Direct store entry points calling runFactsRead also resolve false with no applyFacts and no stored baseline.
    expect(await settle(m2.tryAutoResume())).toBe(false);
    expect(await settle(m2.retryFactsRead())).toBe(false);
    expect(d2.activeProfile).toBe(0);
    expect(m2.writesEnabled).toBe(false);
    expect(m2.factsReadDone).toBe(false);
    expect(m2.profileFactsReady).toBe(false);
    expect(m2.factsReadError).toBeNull();
    expect(readStoredBaselines(storageKey)).toEqual({});
    expect(storedBackupKeys()).toEqual([]);
  });
});

describe('C4d part 4 gaps (reviewer, 4012e00)', () => {
  it('K6: connect watcher runs unchained runReplugCheckBody when the facts chain is busy on connect (no deadlock)', async () => {
    onTestFinished(pauseProfilePoll());
    vi.useFakeTimers();
    const { watch } = await import('vue');

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock1 = device.transport as GenericMockTransport;
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    const p0 = await settle(mock1.getPerformance({ row: 1, col: 0 }));
    const p0Diff: Performance = {
      ...p0,
      normalPress: p0.normalPress === 1.5 ? 1.8 : 1.5,
      normalRelease: p0.normalPress === 1.5 ? 1.8 : 1.5,
    };

    // Seed a blocking journal entry for connection 2.
    const storedRec: MkbwRecord = {
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: null,
      journal: [{
        id: 'k6:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: p0Diff }],
        state: 'stray',
      }],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    };
    localStorage.setItem(storageKey, JSON.stringify(storedRec));

    await device.disconnect({ flush: false });
    const conn2 = mock1.reconnect({ quirks: {} });

    // Because resetConnectionLocalState() clears pendingFactsRead on disconnect and on connection.value++,
    // enqueue a facts-chain task right before initGeneric flips status to 'connected' (at unknown.value = unk,
    // zero awaits before status.value = 'connected') so the facts chain is busy when handleConnectionSync runs.
    let queuedMidConnect = false;
    let replugCheckingAtConnect: boolean | null = null;
    const stopUnknownWatch = watch(
      () => device.unknown,
      () => {
        if (device.status === 'connecting' && device.support === 'generic' && device.info !== null) {
          stopUnknownWatch();
          queuedMidConnect = true;
          void mkbw.probeFeatures();
        }
      },
      { flush: 'sync' },
    );
    const stopStatusWatch = watch(
      () => device.status,
      (st) => {
        if (st === 'connected' && queuedMidConnect) {
          stopStatusWatch();
          replugCheckingAtConnect = mkbw.replugChecking;
        }
      },
      { flush: 'sync' },
    );

    try {
      await settle(device.adoptFromFirmware(conn2, true));
    } finally {
      stopUnknownWatch();
      stopStatusWatch();
    }

    // Confirm the connect watcher queued behind the busy chain rather than starting runReplugCheckBody synchronously.
    expect(queuedMidConnect).toBe(true);
    expect(replugCheckingAtConnect).toBe(false);

    // Bound waitForFactsRead with a short timer so a circular deadlock (K6 calling chained runReplugCheck) fails fast.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await settle(
      Promise.race([
        mkbw.waitForFactsRead().then(() => 'done' as const),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 1000);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      }),
    );

    expect(outcome).toBe('done');
    expect(mkbw.lastReplugCheck).not.toBeNull();
    expect(mkbw.lastReplugCheck?.failed).toBe(false);
    expect(mkbw.lastReplugCheck?.profile).toBe(0);
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(1);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(mkbw.lastReplugCheck?.comparisons[0]?.target).toBe('perf:1,0');
    expect(mkbw.journal.find((e) => e.id === 'k6:1')?.state).toBe('differs');
  });
});
