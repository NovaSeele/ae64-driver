// MKB-W step 2 Phase B — RG6 store parts (board/session stops, WR7 + WR15/C1 timeouts, persistent journal,
// journal blocking, X1/X2, WR6 atOnce, backups/baselines, §14.16 write report) and MW9-20 end-to-end.
// Covers DESIGN v6.12 §14.5, §14.7, §14.11, §14.15 KS3f b, §14.16, §16.3 RG6 / RG9 MW9-20.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  BaseTransport, GenericMockTransport, MKBW_RULES_VERSION, SAVE_GROUP, WriteNotAllowedError, createGenericMock, mmToUm,
} from '../src/protocol';
import { GenericWriteOutsideJobError, restoreFrames } from '../src/protocol/client';
import { encodeColors } from '../src/protocol/codec';
import { isWriteCommand } from '../src/protocol/safety';
import type { GenericMockName, GenericMockOptions, Performance } from '../src/protocol';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useDiagnosticsStore } from '../src/stores/diagnostics';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import {
  MKBW_BACKUP_PREFIX, MKBW_BACKUP_SCHEMA, MKBW_RECORD_PREFIX, MKBW_REPORT_SCHEMA, advancedRecordEqual,
  appBuildVersion, ledPageEqual, perfRecordEqual, useMkbwStore,
} from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

beforeEach(() => {
  installLocks();
  clearToasts();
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
});

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = { latencyMs: 0 }) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mkbw.takeOptInBackup();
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
  key = `perf:0:${row},${col}`,
  label = `Travel ${row},${col}`,
) {
  const next: Performance = { ...before, normalPress: nextPressMm, normalRelease: nextPressMm };
  return {
    key,
    group: SAVE_GROUP.PERFORMANCE,
    profile: 0,
    kind: 'perf' as const,
    label,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: async (t: import('../src/protocol').Ae64Transport) => {
      await t.setPerformance({ row, col }, next);
    },
    verify: async (t: import('../src/protocol').Ae64Transport) => perfRecordEqual(await t.getPerformance({ row, col }), next),
  };
}

describe('MW9-20 end-to-end (carry-over item 6, reviewer-exact)', () => {
  it('one commit group, two 04 02 travel writes, KS3b 01 02 between job 1 and job 2 -> persistent writing entries, 0 commits, error.protocolUnknown; after mock.replug() replug check asserts each target equals before and removes both entries', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
      latencyMs: 0,
      quirks: { secondBoard: '00f00099' },
    });
    const perf0 = await mock.getPerformance({ row: 1, col: 0 });
    const perf1 = await mock.getPerformance({ row: 1, col: 1 });
    const kbKey = mkbw.activeKbKey!;

    const job1 = makePerfJob(1, 0, perf0, 1.5, 'perf:0:0', 'Travel 1,0');
    const origVerify1 = job1.verify;
    // Queue a second 01 02 right after job 1's read-back, before job 2 runs -> KS3b sets identityChanged!
    job1.verify = async (t) => {
      const ok = await origVerify1(t);
      await t.getDeviceInfo(); // 2nd 01 02 triggers secondBoard drift!
      return ok;
    };
    const job2 = makePerfJob(1, 1, perf1, 1.6, 'perf:0:1', 'Travel 1,1');
    const job2WriteSpy = vi.spyOn(job2, 'write');

    const framesBefore = mock.frameLog.length;
    sync.enqueue(job1);
    sync.enqueue(job2);
    await expect(sync.flush()).rejects.toThrow();

    const batchFrames = mock.frameLog.slice(framesBefore);
    // Job 1 was written (04 02 01 00) and read back (04 01 01 00); job 2 sent 0 frames; NO 02 02 commit!
    expect(batchFrames.some((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 1 && e.req[3] === 0)).toBe(true);
    expect(batchFrames.some((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0)).toBe(true);
    expect(batchFrames.some((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 1 && e.req[3] === 1)).toBe(false);
    expect(batchFrames.some((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toBe(false);

    // Wait: job1's verify threw GenericIdentityChangedError before job2 started; ALSO test when drift lands
    // AFTER job1 finishes and BETWEEN job 1 and job 2 (so job 2 creates its 'writing' entry then gets refused with 0 frames)!
    // Check stored record after this first variant first:
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(job2WriteSpy).not.toHaveBeenCalled();

    // Now test the EXACT between-job-1-and-job-2 interleaving:
    // Job 1 completes cleanly (written + read back), then a queued 01 02 triggers KS3b right as job 2's write starts
    // (AFTER job 2's 'writing' entry was persisted, BEFORE job 2 sends any frame).
    localStorage.clear();
    setActivePinia(createPinia());
    const s2 = await connectAndEnable('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    const p0 = await s2.mock.getPerformance({ row: 1, col: 0 });
    const p1 = await s2.mock.getPerformance({ row: 1, col: 1 });
    const kbKey2 = s2.mkbw.activeKbKey!;

    const j1 = makePerfJob(1, 0, p0, 1.5, 'perf:0:0', 'Travel 1,0');
    const j2 = makePerfJob(1, 1, p1, 1.6, 'perf:0:1', 'Travel 1,1');
    const origJ2Write = j2.write;
    j2.write = async (t) => {
      // Concurrent 01 02 arrives before j2's 04 02 is sent; t marks identityChanged and throws GenericIdentityChangedError
      await t.getDeviceInfo().catch(() => undefined);
      return origJ2Write(t); // throws GenericIdentityChangedError with 0 frames for j2!
    };

    const startIdx = s2.mock.frameLog.length;
    s2.sync.enqueue(j1);
    s2.sync.enqueue(j2);
    await expect(s2.sync.flush()).rejects.toThrow();

    const log2 = s2.mock.frameLog.slice(startIdx);
    // Job 1 written + read back
    expect(log2.some((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 1 && e.req[3] === 0)).toBe(true);
    expect(log2.some((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 1 && e.req[3] === 0)).toBe(true);
    // Job 2 sent 0 frames; NO 02 02 commit
    expect(log2.some((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 1 && e.req[3] === 1)).toBe(false);
    expect(log2.some((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toBe(false);

    // Persistent storage: BOTH entries present as 'writing', NO stop record, timeout count unchanged
    const storedAfter = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey2}`)!);
    expect(storedAfter.stop).toBeNull();
    expect(storedAfter.timeouts).toEqual({});
    expect(storedAfter.journal).toHaveLength(2);
    expect(storedAfter.journal.map((e: { state: string }) => e.state)).toEqual(['writing', 'writing']);
    expect(storedAfter.journal.map((e: { targets: { target: string }[] }) => e.targets[0].target)).toEqual(['perf:1,0', 'perf:1,1']);
    expect(s2.device.status).toBe('error');
    expect(s2.device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(s2.mock.connected).toBe(false);

    // Now mock.replug() (drops uncommitted RAM back to flash) and reconnect in a NEW Pinia page!
    const replugged = s2.mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const dNext = useDeviceStore();
    const mNext = useMkbwStore();
    await dNext.adoptFromFirmware(replugged, true);

    // Writes stay blocked while the 2 'writing' entries are open!
    expect(mNext.journal).toHaveLength(2);
    expect(mNext.hasBlockingJournal).toBe(true);
    expect(mNext.writesActive).toBe(false);

    // Run replug check: reads both targets, asserts each actual equals its `before`, and removes both entries
    const check = await mNext.runReplugCheck();
    expect(check.checkedCount).toBe(2);
    expect(check.stillDifferentCount).toBe(0);
    expect(check.comparisons).toHaveLength(2);
    for (const cmp of check.comparisons) {
      expect(cmp.matched, cmp.target).toBe(true);
      expect(perfRecordEqual(cmp.actual as Performance, cmp.before as Performance), cmp.target).toBe(true);
    }
    expect(mmToUm((check.comparisons[0].actual as Performance).normalPress)).toBe(mmToUm(p0.normalPress));
    expect(mmToUm((check.comparisons[1].actual as Performance).normalPress)).toBe(mmToUm(p1.normalPress));

    // Both entries removed from memory AND localStorage; writes auto-resume!
    expect(mNext.journal).toHaveLength(0);
    expect(mNext.hasBlockingJournal).toBe(false);
    const storedCleaned = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey2}`)!);
    expect(storedCleaned.journal).toHaveLength(0);
    expect(mNext.writesActive).toBe(true);
    expect(kbKey).toBe(kbKey2);
  });
});

describe('RG6 store parts: stops, WR7 + WR15/C1 timeouts, journal, X1/X2, WR6 atOnce, backups & write report', () => {
  it('mismatch on job 2 of 3-job batch: board stop persisted across new Pinia page (MW6-5), 0 commits, 0 retries, jobs 1–2 stray, job 3 never written, clean replug check clears journal', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60', {
      latencyMs: 0,
      quirks: { mismatchOn: '04 02 01 01' },
    });
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const p1 = await mock.getPerformance({ row: 1, col: 1 });
    const p2 = await mock.getPerformance({ row: 1, col: 2 });

    const j1 = makePerfJob(1, 0, p0, 1.5, 'perf:0:0', 'Travel 1,0');
    const j2 = makePerfJob(1, 1, p1, 1.6, 'perf:0:1', 'Travel 1,1');
    const j3 = makePerfJob(1, 2, p2, 1.7, 'perf:0:2', 'Travel 1,2');
    const j3Spy = vi.spyOn(j3, 'write');

    const startIdx = mock.frameLog.length;
    sync.enqueue(j1);
    sync.enqueue(j2);
    sync.enqueue(j3);
    await expect(sync.flush()).rejects.toThrow();

    const batchLog = mock.frameLog.slice(startIdx);
    // 0 commits, job 3 never written
    expect(batchLog.some((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toBe(false);
    expect(j3Spy).not.toHaveBeenCalled();

    // 3 more flushes send 0 frames (no retry, MW6-1)
    const afterStopFrames = mock.frameLog.length;
    await sync.flush();
    await sync.flush();
    await sync.flush();
    expect(mock.frameLog.length).toBe(afterStopFrames);

    // One assertive ('error') toast; board stop set; jobs 1-2 stray in journal
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].kind).toBe('error');
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.boardStop!.kind).toBe('board');
    expect(mkbw.boardStop!.build).toBe(appBuildVersion());
    expect(mkbw.canRetryAfterUpdate).toBe(false);
    expect(mkbw.journal.map((e) => [e.targets[0].target, e.state])).toEqual([
      ['perf:1,0', 'stray'],
      ['perf:1,1', 'stray'],
    ]);

    // Survives a new Pinia page (kills MW6-5)
    const replugged = mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(replugged, true);

    expect(m2.boardStop).not.toBeNull();
    expect(m2.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);
    expect(m2.writesActive).toBe(false);

    // Clean replug check clears the journal and reports allMatched, while boardStop stays!
    const rc = await m2.runReplugCheck();
    expect(rc.checkedCount).toBe(2);
    expect(rc.stillDifferentCount).toBe(0);
    expect(rc.message).toBe(tr('mkbw.replug.allMatched', { n: 2 }));
    expect(m2.journal).toHaveLength(0);
    expect(m2.boardStop).not.toBeNull();
    expect(m2.writesActive).toBe(false);
  });

  it('canRetryAfterUpdate is true only on a newer build and clears boardStop only after post-click unplug + replug and step 4', async () => {
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    Object.defineProperty(navigator, 'hid', {
      value: {
        addEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
          let s = listeners.get(type);
          if (!s) listeners.set(type, (s = new Set()));
          s.add(fn);
        }),
        removeEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
          listeners.get(type)?.delete(fn);
        }),
        getDevices: vi.fn(async () => []),
        requestDevice: vi.fn(async () => []),
      },
      configurable: true,
      writable: true,
    });
    const emitDisconnect = (vendorId: number, productId: number) => {
      const ev = { type: 'disconnect', device: { vendorId, productId } } as unknown as Event;
      for (const fn of [...(listeners.get('disconnect') ?? [])]) fn(ev);
    };

    const kbKey = '00f00001:102030405060708090a0b0c0';
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: null,
      stop: {
        at: '2026-11-27T00:00:00.000Z',
        build: '0.0.1-old',
        kind: 'board',
        reason: 'old mismatch',
        job: { kind: 'perf', targets: [] },
        frames: { t: 1, kind: 'perf', target: 'perf:1,0', written: [], readBack: [], result: 'mismatch' },
      },
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: 0,
      noserialOpen: {},
    }));

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.canRetryAfterUpdate).toBe(true);
    expect(mkbw.retryAfterUpdateReady).toBe(false);

    // Click "Thử ghi lại" -> unplug (WebHID disconnect) -> replug
    expect(mkbw.requestRetryAfterUpdate()).toBe(true);
    expect(mkbw.pendingRetryAfterUpdate).toBe(true);
    emitDisconnect(mock.identity.vendorId, mock.identity.productId);
    const replugged = mock.replug({});
    await device.adoptFromFirmware(replugged, true);
    expect(mkbw.pendingRetryAfterUpdate).toBe(false);
    expect(mkbw.retryAfterUpdateReady).toBe(true);

    // Without backup (step 2), step 4 fails and stop stays!
    expect(mkbw.enableWrites({ tryAgainAfterUpdate: true }).ok).toBe(false);
    expect(mkbw.boardStop).not.toBeNull();

    // After fresh backup (step 2), step 4 clears stop and turns writes on
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites({ tryAgainAfterUpdate: true }).ok).toBe(true);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.writesActive).toBe(true);
  });

  it('WR7 & WR15 (C1): 1st timeout -> session stop (MW6-12); clean replug check does NOT reset count -> 2nd same-kind timeout -> board stop (MW6-13); successful batch resets count -> next timeout is session stop (MW6-18); different kind -> session stop; new build resets counts', async () => {
    // Part A: timeout -> clean replug check -> 2nd timeout of SAME kind -> board stop (C1 + MW6-12 + MW6-13)
    const s1 = await connectAndEnable('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01' } });
    const p0 = await s1.mock.getPerformance({ row: 1, col: 0 });

    vi.useFakeTimers();
    try {
      s1.sync.enqueue(makePerfJob(1, 0, p0, 1.5));
      expect(await advanceUntilSettled(s1.sync.flush().catch((e) => e))).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }

    // 1st timeout -> session stop ONLY (no board stop record!), timeouts.perf.count === 1
    expect(s1.mkbw.boardStop).toBeNull();
    expect(s1.mkbw.sessionStop?.kind).toBe('timeout');
    expect(s1.mkbw.timeouts.perf).toEqual({ build: appBuildVersion(), count: 1 });
    expect(useToast().items.value[0]?.kind).toBe('error');

    // Clean replug + replug check -> journal empties, writes resume, count STAYS 1 (C1)!
    const replug1 = s1.mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(replug1, true);
    const rc1 = await m2.runReplugCheck();
    expect(rc1.stillDifferentCount).toBe(0);
    expect(m2.journal).toHaveLength(0);
    expect(m2.timeouts.perf?.count).toBe(1);
    expect(m2.writesActive).toBe(true);

    // Timeout on a DIFFERENT kind ('keymap') while perf count is 1 -> session stop ONLY!
    const s2Sync = useSyncStore();
    const k0Before = await replug1.getKeycode({ row: 1, col: 0 }, 0);
    replug1.setReplyOverride((req) => (req[0] === 0x03 && req[1] === 0x03 ? null : undefined));
    vi.useFakeTimers();
    try {
      s2Sync.enqueue({
        key: 'keymap:0:1,0',
        group: SAVE_GROUP.LAYOUT,
        profile: 0,
        kind: 'keymap',
        label: 'Keymap 1,0',
        targets: [{ target: 'keymap:0:1,0', before: k0Before }],
        write: async (t) => { await t.setKeycode({ row: 1, col: 0 }, 0x05, 0); },
        verify: async (t) => (await t.getKeycode({ row: 1, col: 0 }, 0)) === 0x05,
      });
      expect(await advanceUntilSettled(s2Sync.flush().catch((e) => e))).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
    expect(m2.boardStop).toBeNull();
    expect(m2.sessionStop?.kind).toBe('timeout');
    expect(m2.timeouts.keymap?.count).toBe(1);
    expect(m2.timeouts.perf?.count).toBe(1);

    // Replug again, clean replug check, now 2nd timeout of SAME kind ('perf') with no perf success in between -> BOARD STOP!
    const replug2 = replug1.replug({ quirks: { timeoutOn: '04 01' } });
    setActivePinia(createPinia());
    const d3 = useDeviceStore();
    const sync3 = useSyncStore();
    const m3 = useMkbwStore();
    await d3.adoptFromFirmware(replug2, true);
    await m3.runReplugCheck();
    expect(m3.writesActive).toBe(true);
    const p0Again = await replug2.getPerformance({ row: 1, col: 0 });
    clearToasts();

    vi.useFakeTimers();
    try {
      sync3.enqueue(makePerfJob(1, 0, p0Again, 1.5, 'perf:0:0', 'Hành trình'));
      expect(await advanceUntilSettled(sync3.flush().catch((e) => e))).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
    expect(m3.boardStop).not.toBeNull();
    expect(m3.boardStop!.reason).toBe(tr('mkbw.stop.timeoutAgainToast', { what: 'Hành trình' }));
    expect(useToast().items.value[0]?.text).toBe(tr('mkbw.stop.timeoutAgainToast', { what: 'Hành trình' }));

    // Part B (WR15 / C1, kills MW6-18): 1st timeout -> clean replug check -> SUCCESSFUL perf batch -> next perf timeout is session stop, NOT board stop!
    localStorage.clear();
    setActivePinia(createPinia());
    const b1 = await connectAndEnable('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01' } });
    const bp0 = await b1.mock.getPerformance({ row: 1, col: 0 });
    vi.useFakeTimers();
    try {
      b1.sync.enqueue(makePerfJob(1, 0, bp0, 1.5));
      await advanceUntilSettled(b1.sync.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }
    expect(b1.mkbw.timeouts.perf?.count).toBe(1);

    const bReplug = b1.mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const bd2 = useDeviceStore();
    const bSync2 = useSyncStore();
    const bm2 = useMkbwStore();
    await bd2.adoptFromFirmware(bReplug, true);
    await bm2.runReplugCheck();
    expect(bm2.timeouts.perf?.count).toBe(1); // clean replug check did NOT reset

    // Now run ONE successful perf batch -> resets timeouts.perf to 0!
    const bp0Good = await bReplug.getPerformance({ row: 1, col: 0 });
    bSync2.enqueue(makePerfJob(1, 0, bp0Good, 1.4));
    await bSync2.flush();
    expect(bm2.timeouts.perf).toBeUndefined();

    // Next timeout on perf MUST be a session stop, NOT a board stop!
    bReplug.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 ? null : undefined));
    const bp0After = { ...bp0Good, normalPress: 1.4, normalRelease: 1.4 };
    vi.useFakeTimers();
    try {
      bSync2.enqueue(makePerfJob(1, 0, bp0After, 1.8));
      await advanceUntilSettled(bSync2.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }
    expect(bm2.boardStop).toBeNull();
    expect(bm2.sessionStop?.kind).toBe('timeout');
    expect(bm2.timeouts.perf?.count).toBe(1);

    // Part C: a count stored under an older BUILD_VERSION resets to 0 on the current build
    localStorage.clear();
    const kbKey = '00f00001:102030405060708090a0b0c0';
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-27T00:00:00.000Z', build: '0.0.1-old' },
      stop: null,
      journal: [],
      baselines: {},
      timeouts: { perf: { build: '0.0.1-old', count: 1 } },
      noserialUnchecked: 0,
      noserialOpen: {},
    }));
    setActivePinia(createPinia());
    const dOld = useDeviceStore();
    const mOld = useMkbwStore();
    await dOld.connectGenericMock('g60', { latencyMs: 0 });
    expect(mOld.timeouts.perf).toBeUndefined();
  });

  it('RG6 (11) journal blocks writes after reconnect WITHOUT replug (MW6-10) and isolates entries per profile', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01' } });
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    // First timeout writes 04 02 into RAM (uncommitted) and times out on 04 01 -> session stop, stray entry
    vi.useFakeTimers();
    try {
      sync.enqueue(makePerfJob(1, 0, p0, 1.5));
      await advanceUntilSettled(sync.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toHaveLength(1);

    // Reconnect WITHOUT replug (RAM still holds 1.5 mm, before was 2.0 mm!)
    const reconnected = mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const sync2 = useSyncStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(reconnected, true);

    const rc = await m2.runReplugCheck();
    expect(rc.checkedCount).toBe(1);
    expect(rc.stillDifferentCount).toBe(1);
    expect(rc.message).toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
    expect(m2.journal[0].state).toBe('differs');
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.writesActive).toBe(false);

    // Normal edit while journal blocks writes -> sends 0 frames (kills MW6-10)
    const framesBefore = reconnected.frameLog.length;
    sync2.enqueue(makePerfJob(1, 0, p0, 1.2));
    await expect(sync2.flush()).rejects.toThrow();
    expect(reconnected.frameLog.length).toBe(framesBefore);

    // Profile isolation: an entry tagged profile 1 is NOT blocking while profile 0 is active
    localStorage.clear();
    const kbKey = '00f00001:102030405060708090a0b0c0';
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: appBuildVersion() },
      stop: null,
      journal: [{
        id: 'c-seed:1',
        profile: 1,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: p0 }],
        state: 'stray',
      }],
      baselines: {},
      timeouts: {},
      noserialUnchecked: 0,
      noserialOpen: {},
    }));
    setActivePinia(createPinia());
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();
    await d3.connectGenericMock('g60', { latencyMs: 0 });
    expect(d3.activeProfile).toBe(0);
    expect(m3.journal).toHaveLength(1);
    expect(m3.hasBlockingJournal).toBe(false);
    // DESIGN v6.14 S2PB-1: writes stay off until the auto-resume facts read ends!
    expect(m3.writesActive).toBe(false);
    await m3.waitForFactsRead();
    expect(m3.writesActive).toBe(true);
  });

  it('RG6 (8, 9, 14): hueRecompute (X1) and effectColours (X2) produce no stop; atOnce mismatch (02 0D 00) stays differs even after mock.replug()', async () => {
    // X1 hueRecompute
    const s1 = await connectAndEnable('g60', { latencyMs: 0, quirks: { hueRecompute: true } });
    const palBefore = await s1.mock.getPalette(0);
    const palNext = palBefore.map((c, i) => (i === 0 ? { ...c, r: 10, g: 20, b: 30 } : c));
    s1.sync.enqueue({
      key: 'light:palette:0',
      group: SAVE_GROUP.LIGHTING,
      profile: 0,
      kind: 'palette',
      label: 'Palette 0',
      targets: [{ target: 'palette:0', before: palBefore }],
      write: async (t) => { await t.setPalette(0, palNext); },
      verify: async (t) => {
        const got = await t.getPalette(0);
        return got.every((c, i) => c.r === palNext[i].r && c.g === palNext[i].g && c.b === palNext[i].b);
      },
    });
    await s1.sync.flush();
    expect(s1.mkbw.boardStop).toBeNull();
    expect(s1.mkbw.journal).toHaveLength(0);

    // WR6 atOnce mismatch on 02 0D 00: persists in flash across mock.replug()
    localStorage.clear();
    setActivePinia(createPinia());
    const s2 = await connectAndEnable('g60', { latencyMs: 0, quirks: { mismatchOn: '02 0D 00' } });
    const sleepBefore = await s2.mock.getRgbSleep();
    s2.sync.enqueue({
      key: 'settings:rgbSleep',
      kind: 'rgbSleep',
      atOnce: true,
      label: 'RGB Sleep',
      targets: [{ target: 'rgbSleep', before: sleepBefore }],
      write: async (t) => { await t.setRgbSleep(15); },
      verify: async (t) => (await t.getRgbSleep()) === 15,
    });
    await expect(s2.sync.flush()).rejects.toThrow();
    expect(s2.mkbw.boardStop).not.toBeNull();
    expect(s2.mkbw.journal).toHaveLength(1);
    expect(s2.mkbw.journal[0].applied).toBe('atOnce');
    expect(s2.mkbw.journal[0].state).toBe('differs');

    // After mock.replug(), flash STILL has the mismatched value -> replug check still marks differs!
    const replugged = s2.mock.replug({ quirks: {} });
    setActivePinia(createPinia());
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();
    await d3.adoptFromFirmware(replugged, true);
    const rc = await m3.runReplugCheck();
    expect(rc.checkedCount).toBe(1);
    expect(rc.stillDifferentCount).toBe(1);
    expect(m3.journal[0].state).toBe('differs');
  });

  it('§14.5 backups & §14.16 write report: backup holds name and NO serial (MW7-4); report strips name, serial, 01 02, 07, and profile-name bytes (MW12-1)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;

    const { backup, json: backupJson } = await mkbw.takeOptInBackup();
    expect(backup.schema).toBe(MKBW_BACKUP_SCHEMA);
    expect(backup.identity.layoutRowsHex).toHaveLength(6);
    expect(backup.name).toBe('Profile 1');
    // No serial or serialHex anywhere in backup JSON (kills MW7-4)
    expect(backupJson).not.toContain('102030405060708090a0b0c0');
    expect(backupJson).not.toMatch(/serial/i);

    expect(mkbw.enableWrites().ok).toBe(true);

    // Rename profile with secret text -> verify report strips name bytes & backup.name & serial & 01 02 & 07!
    const secretName = 'SecretProfileXYZ';
    await mock.getProfileName(0);
    sync.enqueue({
      key: 'profile:name:0',
      profile: 0,
      kind: 'profileName',
      atOnce: true,
      label: 'Profile name',
      targets: [{ target: 'profileName:0', before: 'Profile 1' }],
      write: async (t) => { await t.setProfileName(0, secretName); },
      verify: async (t) => (await t.getProfileName(0)) === secretName,
    });
    await sync.flush();

    const report = mkbw.buildWriteReport();
    expect(report.payload.schema).toBe(MKBW_REPORT_SCHEMA);
    expect(report.fileName).toMatch(/^ae64control-write-report-00f00001-\d{8}-\d{4}\.json$/);
    expect(report.payload.writeLog.length).toBeGreaterThan(0);
    expect(report.payload.backup).not.toBeNull();
    expect('name' in (report.payload.backup as Record<string, unknown>)).toBe(false);

    // Never in report JSON: serial, secretName, raw hex of secretName, 01 02 frames, 07 frames, keyboard key (kills MW12-1)
    expect(report.json).not.toContain('102030405060708090a0b0c0');
    expect(report.json).not.toContain(secretName);
    expect(report.json).not.toContain('53 65 63 72 65 74');
    expect(report.json).not.toContain('Profile 1');
    expect(report.json).toContain('<name:16B>');
    for (const entry of report.payload.writeLog) {
      for (const h of [...entry.written, ...entry.readBack]) {
        expect(h.startsWith('01 02')).toBe(false);
        expect(h.startsWith('07 ')).toBe(false);
      }
    }
  });

  it('RG6 (3, 5, 9, 10): timeoutWriteOn -> session stop; shortReplyOn (half & zero) -> board stop; floorRaise -> board stop; effectColours (X2) -> no stop', async () => {
    // RG6 (3): timeoutWriteOn -> session stop, timeouts.perf.count === 1
    const sTw = await connectAndEnable('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '04 02' } });
    const pTw = await sTw.mock.getPerformance({ row: 1, col: 0 });
    vi.useFakeTimers();
    try {
      sTw.sync.enqueue(makePerfJob(1, 0, pTw, 1.5));
      await advanceUntilSettled(sTw.sync.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }
    expect(sTw.mkbw.boardStop).toBeNull();
    expect(sTw.mkbw.sessionStop?.kind).toBe('timeout');
    expect(sTw.mkbw.timeouts.perf?.count).toBe(1);

    // RG6 (5): shortReplyOn (half bytes & 0 bytes) -> board stop
    for (const cutBytes of [10, 0]) {
      localStorage.clear();
      setActivePinia(createPinia());
      const sSh = await connectAndEnable('g60', { latencyMs: 0 });
      const pSh = await sSh.mock.getPerformance({ row: 1, col: 0 });
      sSh.mock.setReplyOverride((req) => {
        if (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0) {
          const out = new Array(64).fill(0);
          out[0] = 0x04; out[1] = 0x01; out[2] = 1; out[3] = 0;
          if (cutBytes > 0) out[4] = 1; // partial non-zero record cut early
          return out;
        }
        return undefined;
      });
      sSh.sync.enqueue(makePerfJob(1, 0, pSh, 1.5));
      await expect(sSh.sync.flush()).rejects.toThrow();
      expect(sSh.mkbw.boardStop, `cut=${cutBytes}`).not.toBeNull();
    }

    // RG6 (10): floorRaise (values below 0.2 mm stored as 0.2) -> board stop (no M8 tolerance)
    localStorage.clear();
    setActivePinia(createPinia());
    const sFl = await connectAndEnable('g60', { latencyMs: 0, quirks: { floorRaise: 200 } });
    const pFl = await sFl.mock.getPerformance({ row: 1, col: 0 });
    sFl.sync.enqueue(makePerfJob(1, 0, pFl, 0.1));
    await expect(sFl.sync.flush()).rejects.toThrow();
    expect(sFl.mkbw.boardStop).not.toBeNull();

    // RG6 (9): effectColours (X2: flag-00 LEDs read as zeros) -> no stop
    localStorage.clear();
    setActivePinia(createPinia());
    const sX2 = await connectAndEnable('g60', { latencyMs: 0, quirks: { effectColours: true } });
    const ledsBefore = await sX2.mock.readLedMatrix(0);
    const nextFull = ledsBefore.map((c, i) => (
      i === 0 ? { r: 255, g: 0, b: 0, custom: true } : i < 15 ? { r: 50, g: 60, b: 70, custom: false } : c
    ));
    const pageCount = Math.ceil(ledsBefore.length / 15);
    sX2.sync.enqueue({
      key: 'light:matrix:0:0',
      group: SAVE_GROUP.LIGHTING,
      profile: 0,
      kind: 'ledPage',
      label: 'LED matrix 0',
      targets: Array.from({ length: pageCount }, (_, page) => ({
        target: `ledPage:0,${page}`,
        before: ledsBefore.slice(page * 15, (page + 1) * 15),
      })),
      write: async (t) => {
        await t.writeLedMatrix(0, nextFull);
      },
      verify: async (t) => ledPageEqual(await t.readLedMatrix(0), nextFull),
    });
    await sX2.sync.flush();
    expect(sX2.mkbw.boardStop).toBeNull();
    expect(sX2.mkbw.journal).toHaveLength(0);
  });

  it('§14.5 automatic baseline (D1), baseline storage failure refusal (F13), and manual rebackupProfile replacement', async () => {
    // 1. Pre-stored valid opt-in with NO baseline -> case-2 auto-resume facts read takes baseline automatically;
    //    if storing that baseline throws (F13), writes stay off with baselineError and 0 write frames!
    const kbKey = '00f00001:102030405060708090a0b0c0';
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: appBuildVersion() },
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: 0,
      noserialOpen: {},
    }));
    const origSetItem = Storage.prototype.setItem;
    const failBackupSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_BACKUP_PREFIX)) throw new DOMException('quota', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });

    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(mkbw.baselineError).toBe(tr('mkbw.storage.backupSaveFailed'));
    expect(mkbw.factsReadError).toContain(tr('mkbw.storage.backupSaveFailed'));

    const perf0 = await mock.getPerformance({ row: 1, col: 0 });
    const framesBeforeFail = mock.frameLog.length;
    sync.enqueue(makePerfJob(1, 0, perf0, 1.5));
    await expect(sync.flush()).rejects.toThrow();
    expect(mock.frameLog.slice(framesBeforeFail).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);
    failBackupSpy.mockRestore();

    // Now allow storage and click "Đọc lại": automatic baseline succeeds, writes turn on, and edit completes!
    expect(await mkbw.retryFactsRead()).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.hasBaseline(0)).toBe(true);
    expect(mkbw.baselineError).toBeNull();
    sync.enqueue(makePerfJob(1, 0, perf0, 1.5));
    await sync.flush();
    const firstBackupId = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!).baselines[0];
    expect(firstBackupId).toBeTruthy();
    expect(localStorage.getItem(`${MKBW_BACKUP_PREFIX}${firstBackupId}`)).not.toBeNull();

    // Manual rebackupProfile replaces baseline and removes old backup key
    const { backup: replaced } = await mkbw.rebackupProfile();
    const secondBackupId = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!).baselines[0];
    expect(secondBackupId).not.toBe(firstBackupId);
    expect(localStorage.getItem(`${MKBW_BACKUP_PREFIX}${firstBackupId}`)).toBeNull();
    expect(localStorage.getItem(`${MKBW_BACKUP_PREFIX}${secondBackupId}`)).not.toBeNull();
    expect(mmToUm(replaced.perf['1,0'].value.normalPress)).toBe(1500);
  });
});

describe('DESIGN v6.13 S2A-1 & S2A-3 end-to-end with mkbw store (MW6-21, MW6-22, MW6-23)', () => {
  it('S2A-1 (a) reviewer g60 probe (kills MW6-22): batch 1 = A (1.5 mm on 1,0) + B (0.05 mm refused by Lock 2) commits A with one 02 02, drops B with toast, no stop; after mock.replug() A reads 1.5', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const perf0 = await mock.getPerformance({ row: 1, col: 0 });
    const perf1 = await mock.getPerformance({ row: 1, col: 1 });
    const toast = useToast();
    clearToasts();

    const startIdx = mock.frameLog.length;
    sync.enqueue(makePerfJob(1, 0, perf0, 1.5, 'perf:0:1,0', 'Travel 1,0'));
    sync.enqueue(makePerfJob(1, 1, perf1, 0.05, 'perf:0:1,1', 'Travel 1,1'));
    await expect(sync.flush()).rejects.toThrow();

    const commits = mock.frameLog.slice(startIdx).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02);
    expect(commits.map((e) => e.req[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.writesActive).toBe(true);
    expect(mock.genericStopped).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].kind).toBe('error');

    // After mock.replug(), A's 1.5 mm was committed to flash and survives; B remains at its original value.
    const replugged = mock.replug({ quirks: {} });
    await replugged.getDeviceInfo();
    await replugged.getProtocolVersion();
    replugged.setSupport('generic');
    expect((await replugged.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
    expect((await replugged.getPerformance({ row: 1, col: 1 })).normalPress).toBe(perf1.normalPress);
  });

  it('S2A-1 (b) end-to-end (kills MW6-21): two-frame job refused on 2nd frame AND refused commit each set sessionStop.kind="refused" with exact (b) toast, keep stray entry, add no WR7 count, and subsequent edit sends 0 frames', async () => {
    // 1. Two-frame job refused on its second frame by Lock 2
    const s1 = await connectAndEnable('g60');
    const p0 = await s1.mock.getPerformance({ row: 1, col: 0 });
    const p1 = await s1.mock.getPerformance({ row: 1, col: 1 });
    const p2 = await s1.mock.getPerformance({ row: 1, col: 2 });
    const toast = useToast();
    clearToasts();

    const start1 = s1.mock.frameLog.length;
    s1.sync.enqueue({
      key: 'perf:0:pair',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel pair',
      targets: [
        { target: 'perf:1,0', before: p0 },
        { target: 'perf:1,1', before: p1 },
      ],
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: 1.5, normalRelease: 1.5 });
        await t.setPerformance({ row: 1, col: 1 }, { ...p1, normalPress: 0.05, normalRelease: 0.05 }); // Lock 2 refuses 2nd frame
      },
      verify: async () => true,
    });

    const expectedToastVi = tr('mkbw.stop.refusalSessionToast', { what: 'Travel pair' });
    await expect(s1.sync.flush()).rejects.toThrow(expectedToastVi);

    expect(s1.mock.frameLog.slice(start1).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toEqual([]);
    expect(s1.mkbw.boardStop).toBeNull();
    expect(s1.mkbw.sessionStop?.kind).toBe('refused');
    expect(s1.mkbw.sessionStop?.kind).not.toBe('timeout');
    expect(s1.mkbw.sessionStop?.kind).not.toBe('f4');
    expect(s1.mkbw.sessionStop?.reason).toBe(expectedToastVi);
    expect(s1.mkbw.timeouts).toEqual({});
    expect(s1.mkbw.journal).toHaveLength(1);
    expect(s1.mkbw.journal[0].state).toBe('stray');
    expect(s1.mkbw.writesActive).toBe(false);
    expect(s1.mock.genericStopped).toBe(expectedToastVi);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].text).toBe(expectedToastVi);

    // Subsequent normal edit sends 0 frames (stray RAM write on 1,0 cannot be committed by a later batch — kills MW6-21)
    const framesAfterStop = s1.mock.frameLog.length;
    s1.sync.enqueue(makePerfJob(1, 2, p2, 1.7, 'perf:0:1,2', 'Travel 1,2'));
    await expect(s1.sync.flush()).rejects.toThrow();
    expect(s1.mock.frameLog.length).toBe(framesAfterStop);

    // 2. Refused commit at step 5 -> same sessionStop.kind="refused" (check en toast too)
    localStorage.clear();
    setActivePinia(createPinia());
    setLocale('en');
    const s2 = await connectAndEnable('g60');
    const q0 = await s2.mock.getPerformance({ row: 1, col: 0 });
    const q1 = await s2.mock.getPerformance({ row: 1, col: 1 });
    clearToasts();
    vi.spyOn(s2.mock, 'commit').mockRejectedValueOnce(new (await import('../src/protocol')).WriteNotAllowedError());

    const expectedToastEn = tr('mkbw.stop.refusalSessionToast', { what: 'Travel 1,0' });
    s2.sync.enqueue(makePerfJob(1, 0, q0, 1.5, 'perf:0:1,0', 'Travel 1,0'));
    await expect(s2.sync.flush()).rejects.toThrow(expectedToastEn);

    expect(s2.mkbw.boardStop).toBeNull();
    expect(s2.mkbw.sessionStop?.kind).toBe('refused');
    expect(s2.mkbw.sessionStop?.reason).toBe(expectedToastEn);
    expect(s2.mkbw.timeouts).toEqual({});
    expect(s2.mkbw.journal).toHaveLength(1);
    expect(s2.mkbw.journal[0].state).toBe('stray');
    expect(s2.mkbw.writesActive).toBe(false);
    expect(s2.mock.genericStopped).toBe(expectedToastEn);
    expect(useToast().items.value[0].text).toBe(expectedToastEn);

    const framesAfterCommitStop = s2.mock.frameLog.length;
    s2.sync.enqueue(makePerfJob(1, 1, q1, 1.6, 'perf:0:1,1', 'Travel 1,1'));
    await expect(s2.sync.flush()).rejects.toThrow();
    expect(s2.mock.frameLog.length).toBe(framesAfterCommitStop);
    setLocale('vi');
  });

  it('S2A-3 end-to-end (kills MW6-23): step-1 02 03 01 timeout drops unwritten with no stop and no WR7 count (miss still counted); step-1 no-echo turns profile-tagged writes off with WR10 notice and no stop', async () => {
    // 1. Step-1 02 03 01 timeout
    const s1 = await connectAndEnable('g60');
    const p0 = await s1.mock.getPerformance({ row: 1, col: 0 });
    const toast = useToast();
    clearToasts();

    s1.mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01 ? null : undefined));
    const timeoutsBefore = s1.mock.stats.timeouts;
    const startIdx = s1.mock.frameLog.length;

    vi.useFakeTimers();
    try {
      s1.sync.enqueue(makePerfJob(1, 0, p0, 1.5));
      expect(await advanceUntilSettled(s1.sync.flush().catch((e) => e))).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }

    // 0 write frames, 0 journal entries, NO stop, NO WR7 timeout count, miss STILL counted (§5.2)
    expect(s1.mock.frameLog.slice(startIdx).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);
    expect(s1.mock.frameLog.slice(startIdx).some((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toBe(false);
    expect(s1.mkbw.journal).toHaveLength(0);
    expect(s1.mkbw.boardStop).toBeNull();
    expect(s1.mkbw.sessionStop).toBeNull();
    expect(s1.mkbw.timeouts).toEqual({}); // kills MW6-23
    expect(s1.mkbw.writesActive).toBe(true);
    expect(s1.mock.genericStopped).toBeNull();
    expect(s1.mock.stats.timeouts).toBe(timeoutsBefore + 1);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].kind).toBe('error');

    // Clear override -> writes still work because there was no stop!
    s1.mock.setReplyOverride(undefined);
    s1.sync.enqueue(makePerfJob(1, 0, p0, 1.5));
    await s1.sync.flush();
    expect((await s1.mock.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);

    // 2. Step-1 02 03 01 NoEchoError -> turns profile-tagged features off with WR10 notice, leaves rgbSleep on, no stop
    localStorage.clear();
    setActivePinia(createPinia());
    const s2 = await connectAndEnable('g60');
    const q0 = await s2.mock.getPerformance({ row: 1, col: 0 });
    s2.mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01 ? [0x02, 0x03, 0xfe, 0] : undefined));
    const start2 = s2.mock.frameLog.length;

    s2.sync.enqueue(makePerfJob(1, 0, q0, 1.5));
    await expect(s2.sync.flush()).rejects.toThrow();

    expect(s2.mock.frameLog.slice(start2).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);
    expect(s2.mkbw.journal).toHaveLength(0);
    expect(s2.mkbw.boardStop).toBeNull();
    expect(s2.mkbw.sessionStop).toBeNull();
    expect(s2.mock.genericStopped).toBeNull();

    const wr10Notice = tr('mkbw.feat.noEcho', { cmd: '02 03 01' });
    for (const k of ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName'] as const) {
      expect(s2.mkbw.featureChecks[k].ok, k).toBe(false);
      expect(s2.mkbw.featureChecks[k].reason, k).toBe(wr10Notice);
    }
    expect(s2.mkbw.featureChecks.rgbSleep.ok).toBe(true);
  });
});

describe('DESIGN v6.14 S2PB-2, S2PB-4 & D2 (MW9-29, MW9-33, MW9-34)', () => {
  it('S2PB-2 P2 (kills MW9-34): "Tắt ghi" while batch A runs drops queued edit B with onDrop (0 frames), refuses edit C made while waiting, lets A finish & commit, then ends grant and clears opt-in', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60', { latencyMs: 3 });
    const pa = await mock.getPerformance({ row: 1, col: 0 });
    const pb = await mock.getPerformance({ row: 1, col: 2 });
    const pc = await mock.getPerformance({ row: 1, col: 3 });
    const kbKey = mkbw.activeKbKey!;

    const f0 = mock.frameLog.length;
    const droppedB: string[] = [];
    sync.enqueue(makePerfJob(1, 0, pa, 1.5, 'perf:0:1,0', 'Travel A'));
    const runningA = sync.flush();

    // Wait until batch A is actively running
    for (let i = 0; i < 50 && !sync.busy(); i++) await new Promise((r) => setTimeout(r, 1));
    expect(sync.busy()).toBe(true);

    // Queue B while A runs
    sync.enqueue({
      ...makePerfJob(1, 2, pb, 1.7, 'perf:0:1,2', 'Travel B'),
      onDrop: (why) => droppedB.push(why),
    });
    expect(sync.pendingCount()).toBe(1);

    // Click "Tắt ghi": immediately turns writesEnabled off, drops B, waits ONLY for A!
    const disableP = mkbw.disableWrites();
    expect(mkbw.writesEnabled).toBe(false);
    expect(droppedB).toHaveLength(1);
    expect(droppedB[0]).toContain(tr('mkbw.refusal.writesOff'));

    // Edit C made while disableWrites waits is refused with 0 frames!
    sync.enqueue(makePerfJob(1, 3, pc, 1.8, 'perf:0:1,3', 'Travel C'));
    const flushC = sync.flush().catch((e) => e);

    await disableP;
    await runningA;
    await flushC;

    const log = mock.frameLog.slice(f0);
    const writesA = log.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 1 && e.req[3] === 0);
    const writesB = log.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 1 && e.req[3] === 2);
    const writesC = log.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 1 && e.req[3] === 3);
    const commits = log.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02);

    expect(writesA).toHaveLength(1);
    expect(writesB).toHaveLength(0); // kills MW9-34!
    expect(writesC).toHaveLength(0);
    expect(commits).toHaveLength(1);
    expect(mkbw.writesEnabled).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
    expect((await mock.getPerformance({ row: 1, col: 2 })).normalPress).toBe(pb.normalPress);
    expect((await mock.getPerformance({ row: 1, col: 3 })).normalPress).toBe(pc.normalPress);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!);
    expect(stored.optIn).toBeNull();
  });

  it('S2PB-4 P4 (kills MW9-29): failed journalStart save sends 0 write frames and sets storage session stop; failed later save keeps writing entry in localStorage, shows F13 text, and blocks edits after reload without unplug', async () => {
    // Part 1 (P4): setItem throws at journalStart -> 0 write frames, sessionStop.kind='storage', exact toast, RAM & flash untouched
    const s1 = await connectAndEnable('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01' } });
    const p10 = await s1.mock.getPerformance({ row: 1, col: 0 });
    const kbKey = s1.mkbw.activeKbKey!;
    const realSetItem = Storage.prototype.setItem;
    const spy1 = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) throw new DOMException('quota', 'QuotaExceededError');
      return realSetItem.call(this, k, v);
    });
    clearToasts();

    const f0 = s1.mock.frameLog.length;
    s1.sync.enqueue(makePerfJob(1, 0, p10, 1.5, 'perf:0:1,0', 'Travel 1,0'));
    const expectedToast = tr('mkbw.storage.journalStartFailed', { what: 'Travel 1,0' });
    await expect(s1.sync.flush()).rejects.toThrow(expectedToast);
    spy1.mockRestore();

    // 0 write frames sent (kills MW9-29!), 0 commits, journal empty in memory & localStorage
    expect(s1.mock.frameLog.slice(f0).filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);
    expect(s1.mock.frameLog.slice(f0).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toHaveLength(0);
    expect(s1.mkbw.sessionStop?.kind).toBe('storage');
    expect(s1.mkbw.writesActive).toBe(false);
    expect(s1.mock.genericStopped).toBe(expectedToast);
    expect(s1.mkbw.journal).toEqual([]);
    expect(JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!).journal).toEqual([]);
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].text).toBe(expectedToast);

    // Reload without unplugging: RAM is STILL p10.normalPress (never written!), later edit on 1,2 commits cleanly, flash on 1,0 untouched
    const again1 = s1.mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d1b = useDeviceStore();
    const s1b = useSyncStore();
    const m1b = useMkbwStore();
    await d1b.adoptFromFirmware(again1, true);
    await m1b.waitForFactsRead();
    expect((await again1.getPerformance({ row: 1, col: 0 })).normalPress).toBe(p10.normalPress);
    const p12 = await again1.getPerformance({ row: 1, col: 2 });
    s1b.enqueue(makePerfJob(1, 2, p12, 1.7));
    await s1b.flush();
    const m1c = again1.replug({});
    await m1c.getDeviceInfo();
    await m1c.getProtocolVersion();
    m1c.setSupport('generic');
    expect((await m1c.getPerformance({ row: 1, col: 0 })).normalPress).toBe(p10.normalPress);

    // Part 2: journalStart save SUCCEEDS, then setItem throws at the LATER update (journalUpdate + onTimeoutStop) ->
    //         shows unified F13 text; after reload without unplugging, 1 value still different & later edit sends 0 frames!
    localStorage.clear();
    setActivePinia(createPinia());
    const s2 = await connectAndEnable('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01' } });
    const q10 = await s2.mock.getPerformance({ row: 1, col: 0 });
    let recordWrites = 0;
    const spy2 = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) {
        recordWrites++;
        if (recordWrites >= 2) throw new DOMException('quota', 'QuotaExceededError');
      }
      return realSetItem.call(this, k, v);
    });
    clearToasts();

    vi.useFakeTimers();
    try {
      s2.sync.enqueue(makePerfJob(1, 0, q10, 1.5));
      await advanceUntilSettled(s2.sync.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }
    spy2.mockRestore();

    expect(s2.mkbw.sessionStop?.kind).toBe('timeout');
    expect(useToast().items.value[0]?.text).toContain(tr('mkbw.storage.stopSaveFailed'));
    // localStorage STILL holds the 'writing' entry saved at journalStart!
    const storedAfterLaterFail = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${s2.mkbw.activeKbKey}`)!);
    expect(storedAfterLaterFail.journal).toHaveLength(1);
    expect(storedAfterLaterFail.journal[0].state).toBe('writing');

    // Reload without unplugging -> replug check sees 1.5 != 2.0 ("1 value still different") and blocks later edit!
    const again2 = s2.mock.reconnect({ quirks: {} });
    setActivePinia(createPinia());
    const d2b = useDeviceStore();
    const s2b = useSyncStore();
    const m2b = useMkbwStore();
    await d2b.adoptFromFirmware(again2, true);
    expect(m2b.writesActive).toBe(false);
    const rc = await m2b.runReplugCheck();
    expect(rc.stillDifferentCount).toBe(1);
    expect(m2b.journal[0].state).toBe('differs');
    const fAfterReload = again2.frameLog.length;
    s2b.enqueue(makePerfJob(1, 0, q10, 1.2));
    await expect(s2b.flush()).rejects.toThrow();
    expect(again2.frameLog.length).toBe(fAfterReload);
  });

  it('D2 (kills MW9-33): each save re-reads storage and edits only its own fields, so a board stop saved by another page is never dropped', async () => {
    const { mkbw } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    // Simulate page B writing a board stop into localStorage while page A's memory map still has stop: null
    const externalStop = {
      at: '2026-11-29T00:00:00.000Z',
      build: appBuildVersion(),
      kind: 'board' as const,
      reason: 'saved by page B',
      job: { kind: 'perf' as const, targets: [] },
      frames: { t: 42, kind: 'perf' as const, target: 'perf:1,0', written: [], readBack: [], result: 'mismatch' as const },
    };
    const rawFromB = JSON.parse(localStorage.getItem(storageKey)!);
    rawFromB.stop = externalStop;
    localStorage.setItem(storageKey, JSON.stringify(rawFromB));

    // Page A now performs an unrelated save (disableWrites clears ONLY optIn)
    await mkbw.disableWrites();

    // Stored stop from page B MUST still be intact in localStorage AND adopted into page A's memory map!
    const afterA = JSON.parse(localStorage.getItem(storageKey)!);
    expect(afterA.optIn).toBeNull();
    expect(afterA.stop).toEqual(externalStop);
    expect(mkbw.boardStop).toEqual(externalStop);
  });
});

describe('DESIGN v6.15 V14-1: journal union across pages & unique "<conn>:<n>" ids (MW9-35, MW9-36)', () => {
  it('V14-1 (kills MW9-35, MW9-36): two Pinia pages on shared localStorage — tab A open across tab B sees B\'s stray entry on reconnect and before its next write check, and entry ids "<conn>:<n>" never collide or overwrite B\'s entry', async () => {
    const kbKey = '00f00001:102030405060708090a0b0c0';
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    // Two distinct pages (two Pinia apps) sharing one localStorage
    const piniaA = createPinia();
    const piniaB = createPinia();

    // 1. Tab A connects g60, opts in, writes a clean batch, disconnects, and STAYS OPEN (pageMap initialized with journal: [])
    setActivePinia(piniaA);
    const dA = useDeviceStore(piniaA);
    const sA = useSyncStore(piniaA);
    const mA = useMkbwStore(piniaA);
    await dA.connectGenericMock('g60', { latencyMs: 0 });
    const mockA1 = dA.transport as GenericMockTransport;
    await mA.takeOptInBackup();
    expect(mA.enableWrites().ok).toBe(true);
    const pA0 = await mockA1.getPerformance({ row: 1, col: 0 });
    sA.enqueue(makePerfJob(1, 0, pA0, 1.4));
    await sA.flush();
    expect(mA.journal).toHaveLength(0);
    await dA.disconnect({ flush: false });

    // 2. Tab B connects g60, auto-resumes, then times out on 04 01 read-back -> leaves a stray entry on profile 0, disconnects
    setActivePinia(piniaB);
    const dB = useDeviceStore(piniaB);
    const sB = useSyncStore(piniaB);
    const mB = useMkbwStore(piniaB);
    const mockB1Clean = createGenericMock('g60', { latencyMs: 0 });
    await dB.adoptFromFirmware(mockB1Clean, true);
    await mB.waitForFactsRead();
    expect(mB.writesActive).toBe(true);
    const pB0 = await mockB1Clean.getPerformance({ row: 1, col: 0 });
    mockB1Clean.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 ? null : undefined));
    vi.useFakeTimers();
    try {
      sB.enqueue(makePerfJob(1, 0, pB0, 1.5));
      await advanceUntilSettled(sB.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }
    mockB1Clean.setReplyOverride(undefined);
    await dB.disconnect({ flush: false });

    const storedAfterB = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterB.journal).toHaveLength(1);
    const bEntry0 = storedAfterB.journal[0];
    expect(bEntry0.id).toMatch(/^[^:\s]+:1$/);
    expect(bEntry0.state).toBe('stray');

    // 3. Tab A (STILL THE SAME piniaA!) reconnects -> MUST union B's stray entry into pageMap and block writes (kills MW9-35)!
    setActivePinia(piniaA);
    const mockA2 = mockB1Clean.reconnect({ quirks: {} });
    await dA.adoptFromFirmware(mockA2, true);
    await mA.waitForFactsRead();
    expect(mA.journal.map((e) => e.id)).toContain(bEntry0.id);
    expect(mA.hasBlockingJournal).toBe(true);
    expect(mA.writesActive).toBe(false);
    expect(mockA2.hasGenericGrant).toBe(false);

    const fBeforeBlocked = mockA2.frameLog.length;
    sA.enqueue(makePerfJob(1, 0, pB0, 1.3));
    await expect(sA.flush()).rejects.toThrow();
    expect(mockA2.frameLog.length).toBe(fBeforeBlocked);

    // 4. Replug & clear bEntry0 on Tab A -> writes auto-resume on profile 0; then while Tab A STAYS CONNECTED,
    //    another tab writes a blocking profile-0 stray entry to localStorage -> Tab A's next write check MUST union & block (0 frames)!
    const mockA3 = mockA2.replug({ quirks: {} });
    await dA.adoptFromFirmware(mockA3, true);
    const rc0 = await mA.runReplugCheck();
    expect(rc0.stillDifferentCount).toBe(0);
    await mA.waitForFactsRead();
    expect(mA.writesActive).toBe(true);

    const liveBId = 'c-tabB-live:1';
    const rawNow = JSON.parse(localStorage.getItem(storageKey)!);
    rawNow.journal.push({
      id: liveBId,
      profile: 0,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,0', before: pB0 }],
      state: 'stray',
    });
    localStorage.setItem(storageKey, JSON.stringify(rawNow));

    const fBeforeLiveBlock = mockA3.frameLog.length;
    sA.enqueue(makePerfJob(1, 0, pB0, 1.6));
    await expect(sA.flush()).rejects.toThrow();
    expect(mockA3.frameLog.length).toBe(fBeforeLiveBlock);
    expect(mA.journal.map((e) => e.id)).toContain(liveBId);
    expect(mA.writesActive).toBe(false);

    // Clear liveBId (hardware still equals pB0) so Tab A has writes on again, and commit one clean perf batch (resets WR7 timeout count via WR15/C1)
    const rcLive = await mA.runReplugCheck();
    expect(rcLive.stillDifferentCount).toBe(0);
    await mA.waitForFactsRead();
    expect(mA.writesActive).toBe(true);
    sA.enqueue(makePerfJob(1, 0, pB0, 1.4));
    await sA.flush();
    expect(mA.timeouts).toEqual({});

    // 5. Cross-page unique ids "<conn>:<n>" (kills MW9-36):
    //    Tab B leaves a stray entry on profile 1 (`bIdP1`, matching `<connB>:1`).
    //    Tab A (on profile 0, NOT blocked by profile 1) runs a batch that writes + commits + removes its own entry,
    //    AND a second fresh Tab A2 runs a batch where Tab B's entry lands in storage right before journalStart!
    //    Assert: Tab A's own entry id has format `<connA>:1` with `<connA> !== <connB>`, and Tab B's entry stays intact in localStorage!
    await dA.disconnect({ flush: false });
    setActivePinia(piniaB);
    const mockBP1 = createGenericMock('g60', { latencyMs: 0 });
    mockBP1.setHardwareProfile(1);
    await dB.adoptFromFirmware(mockBP1, true);
    await mB.waitForFactsRead();
    expect(dB.activeProfile).toBe(1);
    expect(mB.writesActive).toBe(true);
    const kcBP1 = await mockBP1.getKeycode({ row: 1, col: 0 }, 0);
    mockBP1.setReplyOverride((req) => (req[0] === 0x03 && req[1] === 0x03 ? null : undefined));
    vi.useFakeTimers();
    try {
      sB.enqueue({
        key: 'keymap:1:0:1,0',
        group: SAVE_GROUP.LAYOUT,
        profile: 1,
        kind: 'keymap',
        label: 'Keymap 1,0',
        targets: [{ target: 'keymap:0:1,0', before: kcBP1 }],
        write: async (t) => { await t.setKeycode({ row: 1, col: 0 }, 0x05, 0); },
        verify: async (t) => (await t.getKeycode({ row: 1, col: 0 }, 0)) === 0x05,
      });
      await advanceUntilSettled(sB.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }
    mockBP1.setReplyOverride(undefined);
    await dB.disconnect({ flush: false });

    const storedAfterBP1 = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterBP1.journal).toHaveLength(1);
    const bEntryP1 = storedAfterBP1.journal[0];
    expect(bEntryP1.profile).toBe(1);
    expect(bEntryP1.id).toMatch(/^[^:\s]+:1$/);

    // Tab A connects on profile 0 (unblocked), runs a batch, and captures every journal id written to localStorage
    setActivePinia(piniaA);
    const mockA4 = createGenericMock('g60', { latencyMs: 0 });
    await dA.adoptFromFirmware(mockA4, true);
    await mA.waitForFactsRead();
    expect(dA.activeProfile).toBe(0);
    expect(mA.writesActive).toBe(true);
    expect(mA.journal.map((e) => e.id)).toContain(bEntryP1.id);

    const seenAIds: string[] = [];
    const realSetItem = Storage.prototype.setItem;
    const captureSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey) {
        const parsed = JSON.parse(v);
        for (const e of parsed.journal ?? []) {
          if (e.id !== bEntryP1.id && !seenAIds.includes(e.id)) seenAIds.push(e.id);
        }
      }
      return realSetItem.call(this, k, v);
    });
    const pA4 = await mockA4.getPerformance({ row: 1, col: 0 });
    sA.enqueue(makePerfJob(1, 0, pA4, 1.6));
    await sA.flush();
    captureSpy.mockRestore();

    // Tab A used its own `<connA>:1` id (distinct `<conn>` prefix from Tab B, NOT `max+1` = 2!)
    expect(seenAIds).toHaveLength(1);
    expect(seenAIds[0]).toMatch(/^[^:\s]+:1$/);
    expect(seenAIds[0].split(':')[0]).not.toBe(bEntryP1.id.split(':')[0]);

    // After Tab A's batch committed & removed its own entry, Tab B's entry MUST still be intact in localStorage!
    const storedAfterA4 = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterA4.journal).toEqual([bEntryP1]);

    // Concurrent race check (kills MW9-36 even if map-highest computes `1` on an empty map):
    // Remove B's entry temporarily so a fresh Tab A2 connects with an empty journal, then inject B's entry into localStorage
    // during Tab A2's step-1 `02 03 01` read (right before journalStart!). Tab A2 must NOT overwrite or delete B's entry!
    await dA.disconnect({ flush: false });
    const withoutB = JSON.parse(localStorage.getItem(storageKey)!);
    withoutB.journal = [];
    localStorage.setItem(storageKey, JSON.stringify(withoutB));

    const piniaA2 = createPinia();
    setActivePinia(piniaA2);
    const dA2 = useDeviceStore(piniaA2);
    const sA2 = useSyncStore(piniaA2);
    const mA2 = useMkbwStore(piniaA2);
    const mockA5 = createGenericMock('g60', { latencyMs: 0 });
    await dA2.adoptFromFirmware(mockA5, true);
    await mA2.waitForFactsRead();
    expect(mA2.journal).toEqual([]);
    const pA5 = await mockA5.getPerformance({ row: 1, col: 0 });

    let injected = false;
    mockA5.setReplyOverride((req) => {
      if (!injected && req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01) {
        injected = true;
        const cur = JSON.parse(localStorage.getItem(storageKey)!);
        cur.journal.push(bEntryP1);
        localStorage.setItem(storageKey, JSON.stringify(cur));
      }
      return undefined;
    });
    sA2.enqueue(makePerfJob(1, 0, pA5, 1.7));
    await sA2.flush();
    mockA5.setReplyOverride(undefined);

    expect(injected).toBe(true);
    const storedAfterRace = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterRace.journal).toEqual([bEntryP1]);
    await dA2.disconnect({ flush: false });

    // 6. Union monotonicity (§14.4.2): an entry in pageMap that storage no longer has stays in pageMap until replug check!
    setActivePinia(piniaA);
    const mockA6 = createGenericMock('g60', { latencyMs: 0 });
    await dA.adoptFromFirmware(mockA6, true);
    // mA's pageMap still holds bEntryP1 even if localStorage clears journal externally
    const cleared = JSON.parse(localStorage.getItem(storageKey)!);
    cleared.journal = [];
    localStorage.setItem(storageKey, JSON.stringify(cleared));
    mA.refresh();
    expect(mA.journal.map((e) => e.id)).toContain(bEntryP1.id);
    await dA.disconnect({ flush: false });
  });
});

describe('DESIGN v6.16 S2F-2 & S2F-3 end-to-end with mkbw store & report', () => {
  it('S2F-2 + S2F-3: contract refusal shows plain user text (no field names) in toast and records technical detail in writeLog & write report', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const sleepBefore = await mock.getRgbSleep();
    clearToasts();

    const f0 = mock.frameLog.length;
    sync.enqueue({
      key: 'perf:0:contract-bad',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p0 }],
      label: 'Travel bad',
      write: async (t) => { await t.setRgbSleep(25); },
      verify: async () => true,
    });
    await expect(sync.flush()).rejects.toThrow();

    // 0 frames of 02 0D 00 sent; plain S2F-3 toast with no field names; detail present in writeLog & buildWriteReport()
    expect(mock.frameLog.slice(f0).some((e) => e.req[0] === 0x02 && e.req[1] === 0x0d && e.req[2] === 0x00)).toBe(false);
    expect(await mock.getRgbSleep()).toBe(sleepBefore);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.writesActive).toBe(true);
    const toastText = useToast().items.value[0]?.text ?? '';
    expect(toastText).toContain('Ứng dụng gặp lỗi khi chuẩn bị lần ghi này nên không gửi gì vào bàn phím.');
    expect(toastText).not.toMatch(/\b(kind|targets|verify|atOnce)\b/);

    const report = mkbw.buildWriteReport();
    const entry = report.payload.writeLog.find((l) => l.result === 'refused');
    expect(entry?.detail).toMatch(/rgbSleep.*perf/);
  });

  it('S2F-2 reviewer probe (kills MW6-27): perf job writing 04 02 (1,0), then setActiveProfile(1) (02 03 02 01), then 04 02 (1,2) sends ONLY 02 03 01 and 04 02 (1,0), keeps board activeProfile=0, and triggers rule (b) sessionStop kind="refused" with (b) toast', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const p10 = await mock.getPerformance({ row: 1, col: 0 });
    const p12 = await mock.getPerformance({ row: 1, col: 2 });
    const toast = useToast();
    clearToasts();

    const startIdx = mock.frameLog.length;
    const label = 'Travel 1,0+switch+1,2';
    sync.enqueue({
      key: 'perf:0:probe-mid-switch',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [
        { target: 'perf:1,0', before: p10 },
        { target: 'perf:1,2', before: p12 },
      ],
      label,
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, { ...p10, normalPress: 1.5, normalRelease: 1.5 });
        await t.setActiveProfile(1); // frame 02 03 02 01 -> must be refused BEFORE reaching HID boundary!
        await t.setPerformance({ row: 1, col: 2 }, { ...p12, normalPress: 1.6, normalRelease: 1.6 });
      },
      verify: async () => true,
    });

    const expectedToast = tr('mkbw.stop.refusalSessionToast', { what: label });
    await expect(sync.flush()).rejects.toThrow(expectedToast);

    // Exact frames sent on the mock frame log: 02 03 01, 04 02 01 00, and NOTHING else!
    const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent).toHaveLength(2);
    expect(sent[0].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
    expect(sent[1].slice(0, 4)).toEqual([0x04, 0x02, 1, 0]);

    // Mock board's active profile is STILL 0 and key 1,2 was NEVER written
    expect(await mock.getActiveProfile()).toBe(0);
    expect((await mock.getPerformance({ row: 1, col: 2 })).normalPress).toBe(p12.normalPress);

    // Rule (b): sessionStop.kind === 'refused', (b) toast, stray journal entry, no board stop, no WR7 count
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop?.kind).toBe('refused');
    expect(mkbw.sessionStop?.reason).toBe(expectedToast);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.timeouts).toEqual({});
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('stray');
    expect(mock.genericStopped).toBe(expectedToast);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].text).toBe(expectedToast);
    expect(mkbw.buildWriteReport().payload.writeLog.at(-1)?.detail).toMatch(/profileSelect.*perf/);
  });
});

describe('DESIGN v6.17 S2F-4 & S2F-5 (MW6-29, MW6-30, MW6-31) + Reviewer T1 & T4 (B10, B22)', () => {
  it('S2F-4 (kills MW6-29): pre-send target check refuses undeclared target before HID — rule (a) on 1st frame, rule (b) on 2nd frame with software-reconnect replug check, and allows WR11 DKS tuningReset 04 02 write-back', async () => {
    // 1. Rule (a): perf job for 1,0 whose 1st frame writes 04 02 for 1,2 -> 0 frames of it sent, plain S2F-3 toast, sibling 1,1 commits!
    {
      const { sync, mkbw, mock } = await connectAndEnable('g60');
      const p10 = await mock.getPerformance({ row: 1, col: 0 });
      const p11 = await mock.getPerformance({ row: 1, col: 1 });
      const p12 = await mock.getPerformance({ row: 1, col: 2 });
      clearToasts();

      const startIdx = mock.frameLog.length;
      sync.enqueue({
        key: 'perf:0:bad-target-first',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,0', before: p10 }],
        label: 'Travel 1,0',
        write: async (t) => {
          await t.setPerformance({ row: 1, col: 2 }, { ...p12, normalPress: 1.5, normalRelease: 1.5 });
        },
        verify: async () => true,
      });
      sync.enqueue(makePerfJob(1, 1, p11, 1.4));

      await expect(sync.flush()).rejects.toThrow();

      // 0 frames of 1,2 ever reached the mock frame log; sibling 1,1 wrote and committed!
      const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
      expect(sent.some((r) => r[0] === 0x04 && r[1] === 0x02 && r[2] === 1 && r[3] === 2)).toBe(false);
      expect(sent.some((r) => r[0] === 0x04 && r[1] === 0x02 && r[2] === 1 && r[3] === 1)).toBe(true);
      expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02 && r[2] === SAVE_GROUP.PERFORMANCE)).toHaveLength(1);
      expect((await mock.getPerformance({ row: 1, col: 2 })).normalPress).toBe(p12.normalPress);
      expect((await mock.getPerformance({ row: 1, col: 1 })).normalPress).toBe(1.4);

      // No stop, journal empty, plain S2F-3 toast without target/field detail, detail in writeLog/report
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.writesActive).toBe(true);
      expect(mkbw.journal).toHaveLength(0);
      const toastText = useToast().items.value[0]?.text ?? '';
      expect(toastText).toContain(tr('mkbw.contract.refused'));
      expect(toastText).not.toContain('perf:1,2');
      expect(mkbw.buildWriteReport().payload.writeLog.find((l) => l.result === 'refused')?.detail).toContain('perf:1,2');
    }

    // 2. Rule (b): perf job for 1,0 whose 2nd frame writes 04 02 for 1,2 -> ONLY 02 03 01 + 04 02 (1,0) sent,
    //    sessionStop 'refused' with (b) toast, software reconnect -> replug check reads perf:1,0 only, 1,2 never written!
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { device, sync, mkbw, mock } = await connectAndEnable('g60');
      const p10 = await mock.getPerformance({ row: 1, col: 0 });
      const p12 = await mock.getPerformance({ row: 1, col: 2 });
      clearToasts();

      const startIdx = mock.frameLog.length;
      const label = 'Travel 1,0 stray';
      sync.enqueue({
        key: 'perf:0:bad-target-second',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,0', before: p10 }],
        label,
        write: async (t) => {
          await t.setPerformance({ row: 1, col: 0 }, { ...p10, normalPress: 1.5, normalRelease: 1.5 });
          await t.setPerformance({ row: 1, col: 2 }, { ...p12, normalPress: 1.6, normalRelease: 1.6 });
        },
        verify: async () => true,
      });

      const expectedToast = tr('mkbw.stop.refusalSessionToast', { what: label });
      await expect(sync.flush()).rejects.toThrow(expectedToast);

      const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
      expect(sent).toHaveLength(2);
      expect(sent[0].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
      expect(sent[1].slice(0, 4)).toEqual([0x04, 0x02, 1, 0]);
      expect(mkbw.sessionStop?.kind).toBe('refused');
      expect(mkbw.boardStop).toBeNull();
      expect(useToast().items.value[0]?.text).toBe(expectedToast);
      expect(mkbw.journal.map((e) => [e.targets.map((x) => x.target), e.state])).toEqual([[['perf:1,0'], 'stray']]);

      // Software reconnect keeps RAM -> replug check reads perf:1,0 only, and 1,2 was NEVER modified!
      const reconnected = mock.reconnect({});
      await device.adoptFromFirmware(reconnected, true);
      const rc = await mkbw.runReplugCheck();
      expect(rc.comparisons.map((c) => c.target)).toEqual(['perf:1,0']);
      expect(rc.stillDifferentCount).toBe(1);
      expect((await reconnected.getPerformance({ row: 1, col: 2 })).normalPress).toBe(p12.normalPress);
    }

    // 3. Advanced DKS job on tuningReset quirk writes 06 02 (1,0) and 04 02 (1,0) write-back -> BOTH pass (WR11 targets),
    //    commits group 5 then group 2, no stop, commits and reads never refused!
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { sync, mkbw, mock } = await connectAndEnable('g60', { latencyMs: 0, quirks: { tuningReset: true } });
      const p10 = await mock.getPerformance({ row: 1, col: 0 });
      const a10 = await mock.getAdvanced({ row: 1, col: 0 });
      const nextDks = {
        mode: 1 as const,
        row: 1,
        col: 0,
        type: 'DKS' as const,
        keycodes: [0x04, 0, 0, 0] as [number, number, number, number],
        travels: [1, 0, 0, 0] as [number, number, number, number],
        deadzones: [1.0, 2.0] as [number, number],
      };

      const startIdx = mock.frameLog.length;
      let expectedPerfAfter = p10;
      sync.enqueue({
        key: 'adv:0:1,0',
        group: SAVE_GROUP.ADVANCED,
        profile: 0,
        kind: 'advanced',
        label: 'DKS 1,0',
        targets: [
          { target: 'adv:1,0', before: a10 },
          { target: 'perf:1,0', before: p10 },
        ],
        write: async (t) => {
          await t.setDks({ pos: { row: 1, col: 0 }, keycodes: nextDks.keycodes, travels: nextDks.travels, dbs: nextDks.deadzones });
          // Read 04 01 after DKS write (must not be refused by pre-send hook!) and write back tuning with latest sensor block
          const p1 = await t.getPerformance({ row: 1, col: 0 });
          expectedPerfAfter = {
            ...p1,
            mode: p10.mode,
            normalPress: p10.normalPress,
            normalRelease: p10.normalRelease,
            rtFirstTouch: p10.rtFirstTouch,
            rtPress: p10.rtPress,
            rtRelease: p10.rtRelease,
            pressDeadStroke: p10.pressDeadStroke,
            releaseDeadStroke: p10.releaseDeadStroke,
          };
          await t.setPerformance({ row: 1, col: 0 }, expectedPerfAfter);
        },
        verify: async (t) => {
          const gotAdv = await t.getAdvanced({ row: 1, col: 0 });
          const gotPerf = await t.getPerformance({ row: 1, col: 0 });
          return advancedRecordEqual(gotAdv, nextDks) && perfRecordEqual(gotPerf, expectedPerfAfter);
        },
      });

      await sync.flush();
      const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
      expect(sent.some((r) => r[0] === 0x06 && r[1] === 0x02 && r[2] === 1 && r[3] === 0)).toBe(true);
      expect(sent.some((r) => r[0] === 0x04 && r[1] === 0x02 && r[2] === 1 && r[3] === 0)).toBe(true);
      const commits = sent.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2]);
      expect(commits).toEqual([SAVE_GROUP.ADVANCED, SAVE_GROUP.PERFORMANCE]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.journal).toHaveLength(0);
    }
  });

  it('S2F-4 write-frames-only boundary: (a) pre-send hook is invoked ONLY for write frames (never step-1 02 03 01, in-write reads, 04 01 read-back, or 02 02 commits); (b) captured hook itself never throws for reads or commits', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const p0 = await mock.getPerformance({ row: 1, col: 0 });

    const origSetBeforeSend = BaseTransport.prototype.setGenericBeforeSend;
    let capturedHook: ((payload: readonly number[]) => void) | null = null;
    const hookCalls: { payload: number[]; threw: boolean }[] = [];
    const hookSpy = vi.spyOn(BaseTransport.prototype, 'setGenericBeforeSend').mockImplementation(function (this: BaseTransport, fn) {
      if (!fn) return origSetBeforeSend.call(this, null);
      capturedHook = fn;
      return origSetBeforeSend.call(this, (payload) => {
        let threw = false;
        try {
          fn(payload);
        } catch (err) {
          threw = true;
          throw err;
        } finally {
          hookCalls.push({ payload: Array.from(payload), threw });
        }
      });
    });

    try {
      // (a1) Normal 1-job perf batch on 1,0: hook sees ONLY the 04 02 write; mock log has step-1 02 03 01, 04 01 read-back, and one 02 02 commit.
      const startIdx1 = mock.frameLog.length;
      sync.enqueue(makePerfJob(1, 0, p0, 1.5));
      await sync.flush();

      expect(hookCalls).toHaveLength(1);
      expect(hookCalls[0].threw).toBe(false);
      expect(hookCalls[0].payload.slice(0, 4)).toEqual([0x04, 0x02, 1, 0]);

      const sent1 = mock.frameLog.slice(startIdx1).map((e) => e.req);
      expect(sent1[0].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
      expect(sent1.some((r) => r[0] === 0x04 && r[1] === 0x01 && r[2] === 1 && r[3] === 0)).toBe(true);
      expect(sent1.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.journal).toHaveLength(0);
      expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);

      // (a2) Perf job that also reads 04 01 inside write(t) while the hook is active: hook STILL sees ONLY 04 02 (kills removing `isWriteCommand(payload) &&` in client.ts)!
      hookCalls.length = 0;
      const p1 = await mock.getPerformance({ row: 1, col: 0 });
      const next2 = { ...p1, normalPress: 1.6, normalRelease: 1.6 };
      const startIdx2 = mock.frameLog.length;
      sync.enqueue({
        key: 'perf:0:1,0-read-in-write',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        label: 'Travel 1,0 (with in-write read)',
        targets: [{ target: 'perf:1,0', before: p1 }],
        write: async (t) => {
          await t.getPerformance({ row: 1, col: 0 });
          await t.setPerformance({ row: 1, col: 0 }, next2);
        },
        verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next2),
      });
      await sync.flush();

      expect(hookCalls).toHaveLength(1);
      expect(hookCalls[0].threw).toBe(false);
      expect(hookCalls[0].payload.slice(0, 4)).toEqual([0x04, 0x02, 1, 0]);

      const sent2 = mock.frameLog.slice(startIdx2).map((e) => e.req);
      expect(sent2[0].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
      expect(sent2.filter((r) => r[0] === 0x04 && r[1] === 0x01 && r[2] === 1 && r[3] === 0)).toHaveLength(2);
      expect(sent2.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.journal).toHaveLength(0);
      expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.6);

      // (b) Captured hook itself never throws for reads (02 03 01, 04 01) or commits (02 02) (kills refusing frameKind === null || frameKind === 'commit')!
      expect(capturedHook).not.toBeNull();
      expect(() => capturedHook!([0x02, 0x03, 0x01])).not.toThrow();
      expect(() => capturedHook!([0x04, 0x01, 0x01, 0x00])).not.toThrow();
      expect(() => capturedHook!([0x02, 0x02, 0x02])).not.toThrow();
    } finally {
      hookSpy.mockRestore();
    }
  });

  it('S2F-4 target formats (kills adv/ledPage/keymap/profileName writeTargetOf mutants): each field mismatch is refused rule (a) with 0 frames and S2F-3 plain text', async () => {
    // 1. adv:1,0 job sending 06 02 for 1,2 (kills `adv:${a},${b}` -> `adv:${a},0`)
    {
      const { sync, mkbw, mock } = await connectAndEnable('g60');
      const a10 = await mock.getAdvanced({ row: 1, col: 0 });
      const p11 = await mock.getPerformance({ row: 1, col: 1 });
      clearToasts();

      const startIdx = mock.frameLog.length;
      sync.enqueue({
        key: 'adv:0:bad-col',
        group: SAVE_GROUP.ADVANCED,
        profile: 0,
        kind: 'advanced',
        label: 'DKS 1,0',
        targets: [{ target: 'adv:1,0', before: a10 }],
        write: async (t) => {
          await t.setDks({ pos: { row: 1, col: 2 }, keycodes: [0x04, 0, 0, 0], travels: [1, 0, 0, 0], dbs: [1.0, 2.0] });
        },
        verify: async () => true,
      });
      sync.enqueue(makePerfJob(1, 1, p11, 1.4));

      await expect(sync.flush()).rejects.toThrow();
      const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
      expect(sent.some((r) => r[0] === 0x06 && r[1] === 0x02)).toBe(false);
      expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.journal).toHaveLength(0);
      expect(useToast().items.value[0]?.text).toContain(tr('mkbw.contract.refused'));
      expect(mkbw.buildWriteReport().payload.writeLog.find((l) => l.result === 'refused')?.detail).toContain('adv:1,2');
    }

    // 2. ledPage:0,0 job sending 05 04 for area 0 page 1 (kills `ledPage:${a},${b}` -> `ledPage:${a},0`)
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { sync, mkbw, mock } = await connectAndEnable('g60');
      const leds = await mock.readLedMatrix(0);
      const p11 = await mock.getPerformance({ row: 1, col: 1 });
      const page1Recs = leds.slice(15, 30).map((r, i) => (i === 0 ? { r: 255, g: 10, b: 20, custom: true } : r));
      clearToasts();

      const startIdx = mock.frameLog.length;
      sync.enqueue({
        key: 'led:0:bad-page',
        group: SAVE_GROUP.LIGHTING,
        profile: 0,
        kind: 'ledPage',
        label: 'LED page 0,0',
        targets: [{ target: 'ledPage:0,0', before: leds.slice(0, 15) }],
        write: async (t) => {
          await (t as unknown as { request: (p: number[]) => Promise<Uint8Array> }).request([
            0x05, 0x04, 0, 1, ...encodeColors(page1Recs),
          ]);
        },
        verify: async () => true,
      });
      sync.enqueue(makePerfJob(1, 1, p11, 1.4));

      await expect(sync.flush()).rejects.toThrow();
      const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
      expect(sent.some((r) => r[0] === 0x05 && r[1] === 0x04)).toBe(false);
      expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.journal).toHaveLength(0);
      expect(useToast().items.value[0]?.text).toContain(tr('mkbw.contract.refused'));
      expect(mkbw.buildWriteReport().payload.writeLog.find((l) => l.result === 'refused')?.detail).toContain('ledPage:0,1');
    }

    // 3. keymap:0:1,0 job sending 03 04 for layer 1 of key 1,0 (kills `keymap:${a}:${b},${c}` -> `keymap:0:${b},${c}`)
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { sync, mkbw, mock } = await connectAndEnable('g60');
      const k0 = await mock.getKeycode({ row: 1, col: 0 }, 0);
      const p11 = await mock.getPerformance({ row: 1, col: 1 });
      clearToasts();

      const startIdx = mock.frameLog.length;
      sync.enqueue({
        key: 'keymap:0:bad-layer',
        group: SAVE_GROUP.LAYOUT,
        profile: 0,
        kind: 'keymap',
        label: 'Keymap L0 1,0',
        targets: [{ target: 'keymap:0:1,0', before: k0 }],
        write: async (t) => {
          await t.setKeycode({ row: 1, col: 0 }, 0x04, 1);
        },
        verify: async () => true,
      });
      sync.enqueue(makePerfJob(1, 1, p11, 1.4));

      await expect(sync.flush()).rejects.toThrow();
      const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
      expect(sent.some((r) => r[0] === 0x03 && r[1] === 0x04)).toBe(false);
      expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.journal).toHaveLength(0);
      expect(useToast().items.value[0]?.text).toContain(tr('mkbw.contract.refused'));
      expect(mkbw.buildWriteReport().payload.writeLog.find((l) => l.result === 'refused')?.detail).toContain('keymap:1:1,0');
    }

    // 4. profileName:0 job sending 02 03 04 01 ... (kills `profileName:${b}` -> `profileName:0`); mock name 1 unchanged
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { sync, mkbw, mock } = await connectAndEnable('g60');
      const name0Before = await mock.getProfileName(0);
      const name1Before = await mock.getProfileName(1);
      const p11 = await mock.getPerformance({ row: 1, col: 1 });
      clearToasts();

      const startIdx = mock.frameLog.length;
      sync.enqueue({
        key: 'profileName:0:bad-idx',
        profile: 0,
        kind: 'profileName',
        atOnce: true,
        label: 'Profile 1 name',
        targets: [{ target: 'profileName:0', before: name0Before }],
        write: async (t) => {
          await t.setProfileName(1, 'Renamed1');
        },
        verify: async () => true,
      });
      sync.enqueue(makePerfJob(1, 1, p11, 1.4));

      await expect(sync.flush()).rejects.toThrow();
      const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
      expect(sent.some((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x04)).toBe(false);
      expect(await mock.getProfileName(1)).toBe(name1Before);
      expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.journal).toHaveLength(0);
      expect(useToast().items.value[0]?.text).toContain(tr('mkbw.contract.refused'));
      expect(mkbw.buildWriteReport().payload.writeLog.find((l) => l.result === 'refused')?.detail).toContain('profileName:1');
    }
  });

  it('S2F-2 at-once kind check independent of S2F-4 (kills disabling atOnce/kind check): perf job declaring ["perf:1,0", "profileSelect"] that sends 02 03 02 01 first sends 0 frames, keeps activeProfile=0, and drops rule (a)', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const p10 = await mock.getPerformance({ row: 1, col: 0 });
    const p11 = await mock.getPerformance({ row: 1, col: 1 });
    clearToasts();

    const startIdx = mock.frameLog.length;
    sync.enqueue({
      key: 'perf:0:atonce-declared-target',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel 1,0 with profileSelect target',
      targets: [
        { target: 'perf:1,0', before: p10 },
        { target: 'profileSelect', before: 0 },
      ],
      write: async (t) => {
        await t.setActiveProfile(1); // target IS declared, so ONLY the S2F-2 atOnce/kind check refuses it!
      },
      verify: async () => true,
    });
    sync.enqueue(makePerfJob(1, 1, p11, 1.4));

    await expect(sync.flush()).rejects.toThrow();

    const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent.some((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x02)).toBe(false);
    expect(await mock.getActiveProfile()).toBe(0);
    // Rule (a): sibling 1,1 committed, no stop, journal empty, S2F-3 plain toast
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.journal).toHaveLength(0);
    expect(useToast().items.value[0]?.text).toContain(tr('mkbw.contract.refused'));
    expect(mkbw.buildWriteReport().payload.writeLog.find((l) => l.result === 'refused')?.detail).toMatch(/profileSelect.*perf/);
  });

  it('S2F-5 (kills MW6-30, MW6-31): "Thử ghi lại" after a board stop on a new BUILD_VERSION requires a post-click WebHID disconnect + next connection + replug check, and new backup reads flash values', async () => {
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    Object.defineProperty(navigator, 'hid', {
      value: {
        addEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
          let s = listeners.get(type);
          if (!s) listeners.set(type, (s = new Set()));
          s.add(fn);
        }),
        removeEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
          listeners.get(type)?.delete(fn);
        }),
        getDevices: vi.fn(async () => []),
        requestDevice: vi.fn(async () => []),
      },
      configurable: true,
      writable: true,
    });
    const emitDisconnect = (vendorId: number, productId: number) => {
      const ev = { type: 'disconnect', device: { vendorId, productId } } as unknown as Event;
      for (const fn of [...(listeners.get('disconnect') ?? [])]) fn(ev);
    };

    // 1. Trigger a real board stop leaving uncommitted mismatched value in RAM (flash stays at p0) + stray entry in journal,
    //    then age stop.build to an older BUILD_VERSION to simulate app update.
    const { sync, mkbw, mock } = await connectAndEnable('g60', { latencyMs: 0, quirks: { mismatchOn: '04 02' } });
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    sync.enqueue(makePerfJob(1, 0, p0, 1.5));
    await expect(sync.flush()).rejects.toThrow();
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.journal).toHaveLength(1);

    // Simulate an app update (new page, newer BUILD_VERSION than stop.build) reconnecting without unplugging (RAM still holds dirty value!)
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.stop.build = '0.0.1-old';
    localStorage.setItem(storageKey, JSON.stringify(stored));

    setActivePinia(createPinia());
    const d = useDeviceStore();
    const m = useMkbwStore();
    const soft1 = mock.reconnect({ quirks: {} });
    await d.adoptFromFirmware(soft1, true);
    const dirtyRamPress = (await soft1.getPerformance({ row: 1, col: 0 })).normalPress;
    expect(dirtyRamPress).not.toBe(p0.normalPress);
    expect(m.canRetryAfterUpdate).toBe(true);
    expect(m.pendingRetryAfterUpdate).toBe(false);
    expect(m.retryAfterUpdateReady).toBe(false);

    // 2. A WebHID disconnect BEFORE clicking "Thử ghi lại" MUST NOT count (kills MW6-31)!
    emitDisconnect(soft1.identity.vendorId, soft1.identity.productId);
    expect(m.requestRetryAfterUpdate()).toBe(true);
    expect(m.pendingRetryAfterUpdate).toBe(true);
    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      const expected = loc === 'vi'
        ? 'Hãy rút cáp bàn phím rồi cắm lại để bỏ các giá trị chưa lưu, rồi mới bật ghi lại.'
        : 'Unplug the keyboard and plug it back in to drop any unsaved values, then writes can be turned on again.';
      expect(m.retryAfterUpdatePrompt).toBe(expected);
    }
    setLocale('vi');

    // Software reconnect after pre-click disconnect (no post-click disconnect) -> NOT offered, unplug line stays (kills MW6-30 & MW6-31)!
    const soft2 = soft1.reconnect({ quirks: {} });
    await d.adoptFromFirmware(soft2, true);
    expect(m.pendingRetryAfterUpdate).toBe(true);
    expect(m.retryAfterUpdatePrompt).toBe(tr('mkbw.stop.retryReplugPrompt'));
    expect(m.retryAfterUpdateReady).toBe(false);
    expect(m.enableWrites({ tryAgainAfterUpdate: true }).ok).toBe(false);

    // Non-matching device disconnect + software reconnect -> still NOT offered
    emitDisconnect(0xdead, 0xbeef);
    const soft3 = soft2.reconnect({ quirks: {} });
    await d.adoptFromFirmware(soft3, true);
    expect(m.pendingRetryAfterUpdate).toBe(true);
    expect(m.retryAfterUpdateReady).toBe(false);

    // 3. Matching post-click WebHID disconnect + mock.replug() (power cycle reloads RAM from flash!)
    emitDisconnect(soft3.identity.vendorId, soft3.identity.productId);
    const replugged = soft3.replug({ quirks: {} });
    await d.adoptFromFirmware(replugged, true);

    // Before that connection's replug check clears the stray journal entry, retry flow is NOT ready yet!
    expect(m.pendingRetryAfterUpdate).toBe(false);
    expect(m.hasBlockingJournal).toBe(true);
    expect(m.retryAfterUpdateReady).toBe(false);
    expect(m.enableWrites({ tryAgainAfterUpdate: true }).ok).toBe(false);

    // Replug check reads flash (equals p0) and clears the journal -> NOW retry flow is offered!
    const rc = await m.runReplugCheck();
    expect(rc.checkedCount).toBe(1);
    expect(rc.stillDifferentCount).toBe(0);
    expect(m.hasBlockingJournal).toBe(false);
    expect(m.retryAfterUpdateReady).toBe(true);

    // Step 2 backup reads FLASH value (p0.normalPress), NOT pre-unplug dirty RAM value!
    const exp = await m.takeOptInBackup();
    expect(exp.backup.perf['1,0'].value.normalPress).toBe(p0.normalPress);
    expect(exp.backup.perf['1,0'].value.normalPress).not.toBe(dirtyRamPress);

    // Step 4 clears boardStop and turns writes on!
    expect(m.enableWrites({ tryAgainAfterUpdate: true }).ok).toBe(true);
    expect(m.boardStop).toBeNull();
    expect(m.writesActive).toBe(true);
  });

  it('Reviewer T1 (kills B10): setItem throws once on journalUpdate during a board stop whose own stop save succeeds -> toast has F13 text, and next connection start flushes stray state to localStorage', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60', { latencyMs: 0, quirks: { mismatchOn: '04 02' } });
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    clearToasts();

    const origSetItem = Storage.prototype.setItem;
    let threwOnStray = false;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey && !threwOnStray) {
        try {
          const parsed = JSON.parse(v);
          if (Array.isArray(parsed.journal) && parsed.journal.some((e: { state?: string }) => e.state === 'stray')) {
            threwOnStray = true;
            throw new DOMException('quota once on journalUpdate', 'QuotaExceededError');
          }
        } catch (err) {
          if (err instanceof DOMException) throw err;
        }
      }
      return origSetItem.call(this, k, v);
    });

    try {
      sync.enqueue(makePerfJob(1, 0, p0, 1.5));
      await expect(sync.flush()).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }

    expect(threwOnStray).toBe(true);
    // Board stop save SUCCEEDED, while journalUpdate threw so localStorage still has 'writing'
    const storedAfterStop = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterStop.stop).not.toBeNull();
    expect(storedAfterStop.journal).toHaveLength(1);
    expect(storedAfterStop.journal[0].state).toBe('writing');

    // Toast MUST include F13 text (kills B10 part 1)
    expect(useToast().items.value[0]?.text).toContain(tr('mkbw.storage.stopSaveFailed'));

    // Next connection start in the SAME page flushes mem.dirty -> 'stray' reaches localStorage (kills B10 part 2)!
    const m2 = mock.replug({ quirks: {} });
    await device.adoptFromFirmware(m2, true);
    const storedAfterReconnect = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterReconnect.journal).toHaveLength(1);
    expect(storedAfterReconnect.journal[0].state).toBe('stray');
  });

  it('Reviewer T4 (kills B22): storage throws while saving a board stop, then works again -> reconnect in same page flushes stop to localStorage, and a new Pinia fails E7', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60', { latencyMs: 0, quirks: { mismatchOn: '04 02' } });
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const storageKey = `${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`;
    clearToasts();

    const origSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey) {
        try {
          const parsed = JSON.parse(v);
          if (parsed.stop !== null) {
            throw new DOMException('quota on stop save', 'QuotaExceededError');
          }
        } catch (err) {
          if (err instanceof DOMException) throw err;
        }
      }
      return origSetItem.call(this, k, v);
    });

    try {
      sync.enqueue(makePerfJob(1, 0, p0, 1.5));
      await expect(sync.flush()).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }

    // Stop is in page memory map, NOT yet in localStorage
    expect(mkbw.boardStop).not.toBeNull();
    expect(JSON.parse(localStorage.getItem(storageKey)!).stop).toBeNull();
    expect(useToast().items.value[0]?.text).toContain(tr('mkbw.storage.stopSaveFailed'));

    // Storage works again; reconnect in the SAME page -> localStorage MUST now hold the stop (kills B22)!
    const m2 = mock.replug({ quirks: {} });
    await device.adoptFromFirmware(m2, true);
    const storedAfterReconnect = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterReconnect.stop).not.toBeNull();
    expect(storedAfterReconnect.stop.kind).toBe('board');

    // A brand-new Pinia app over the same localStorage sees E7 failing (kills B22)!
    setActivePinia(createPinia());
    const dNew = useDeviceStore();
    const mNew = useMkbwStore();
    await dNew.adoptFromFirmware(m2.replug({ quirks: {} }), true);
    expect(mNew.boardStop).not.toBeNull();
    expect(mNew.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);
    expect(mNew.writesActive).toBe(false);
  });
});

describe('RG6 v6.19 (S2F-6): No write frame outside a job', () => {
  it('case 1 (kills MW6-32): perf job for 1,0 whose verify sends 04 02 for 1,2 after read-back refuses it with 0 frames for 1,2, rule (b) session stop, and stray entry; legal verify write-back passes', async () => {
    // 1a. Illegal write inside verify (04 02 for 1,2 on a perf:1,0 job) -> refused before sending, rule (b) session stop, entry stray
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const p10 = await mock.getPerformance({ row: 1, col: 0 });
    const p12 = await mock.getPerformance({ row: 1, col: 2 });
    const next10: Performance = { ...p10, normalPress: 1.5, normalRelease: 1.5 };
    const next12: Performance = { ...p12, normalPress: 1.4, normalRelease: 1.4 };
    clearToasts();

    const startIdx = mock.frameLog.length;
    sync.enqueue({
      key: 'perf:0:1,0-verify-stray-write',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel 1,0',
      targets: [{ target: 'perf:1,0', before: p10 }],
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, next10);
      },
      verify: async (t) => {
        const rb = await t.getPerformance({ row: 1, col: 0 });
        expect(perfRecordEqual(rb, next10)).toBe(true);
        // Stray write inside verify to another target 1,2 (Lock 2 has facts for 1,2, so ONLY the send-path check blocks it)
        await t.setPerformance({ row: 1, col: 2 }, next12);
        return true;
      },
    });

    await expect(sync.flush()).rejects.toThrow();

    // Mock log holds ONLY step-1 02 03 01, the job's 04 02 for 1,0, and its 04 01 read-back for 1,0 — nothing for 1,2 and no 02 02!
    const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent).toHaveLength(3);
    expect(Array.from(sent[0].slice(0, 3))).toEqual([0x02, 0x03, 0x01]);
    expect(Array.from(sent[1].slice(0, 4))).toEqual([0x04, 0x02, 1, 0]);
    expect(Array.from(sent[2].slice(0, 4))).toEqual([0x04, 0x01, 1, 0]);
    expect(sent.some((r) => r[0] === 0x04 && r[1] === 0x02 && r[2] === 1 && r[3] === 2)).toBe(false);
    expect(sent.some((r) => r[0] === 0x02 && r[1] === 0x02)).toBe(false);
    expect((await mock.getPerformance({ row: 1, col: 2 })).normalPress).toBe(p12.normalPress);

    // Rule (b) session stop (NOT a board stop), entry kept as stray, (b) toast, detail in write log
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).not.toBeNull();
    expect(mkbw.sessionStop!.kind).toBe('refused');
    expect(mkbw.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('stray');
    expect(mkbw.journal[0].targets.map((x) => x.target)).toEqual(['perf:1,0']);
    expect(useToast().items.value[0]?.text).toBe(tr('mkbw.stop.refusalSessionToast', { what: 'Travel 1,0' }));
    expect(mkbw.buildWriteReport().payload.writeLog.find((l) => l.result === 'refused')?.detail).toContain('perf:1,2');

    // 1b. Legal write inside verify (D6 / WR11 DKS tuning write-back on tuningReset quirk for declared target perf:1,0) PASSES!
    await useDeviceStore().disconnect({ flush: false });
    localStorage.clear();
    setActivePinia(createPinia());
    const s2 = await connectAndEnable('g60', { latencyMs: 0, quirks: { tuningReset: true } });
    const a10 = await s2.mock.getAdvanced({ row: 1, col: 0 });
    const p10b = await s2.mock.getPerformance({ row: 1, col: 0 });
    const dks = { pos: { row: 1, col: 0 }, keycodes: [0x04, 0, 0, 0] as [number, number, number, number], travels: [0xff, 0, 0, 0] as [number, number, number, number], dbs: [1.5, 3.0] as [number, number] };
    const startIdx2 = s2.mock.frameLog.length;
    s2.sync.enqueue({
      key: 'adv:0:1,0-verify-writeback',
      group: SAVE_GROUP.ADVANCED,
      profile: 0,
      kind: 'advanced',
      label: 'DKS 1,0',
      targets: [
        { target: 'adv:1,0', before: a10 },
        { target: 'perf:1,0', before: p10b },
      ],
      write: async (t) => {
        await t.setDks(dks);
      },
      verify: async (t) => {
        const rbAdv = await t.getAdvanced({ row: 1, col: 0 });
        if (rbAdv.type !== 'DKS') return false;
        const pAfter = await t.getPerformance({ row: 1, col: 0 });
        const restoredPerf = { ...pAfter, mode: p10b.mode, normalPress: p10b.normalPress, normalRelease: p10b.normalRelease };
        await t.setPerformance({ row: 1, col: 0 }, restoredPerf);
        return perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), restoredPerf);
      },
    });
    await s2.sync.flush();
    const sent2 = s2.mock.frameLog.slice(startIdx2).map((e) => e.req);
    expect(sent2.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([SAVE_GROUP.ADVANCED, SAVE_GROUP.PERFORMANCE]);
    expect(s2.mkbw.boardStop).toBeNull();
    expect(s2.mkbw.sessionStop).toBeNull();
    expect(s2.mkbw.journal).toHaveLength(0);
  });

  it('case 2 (kills MW6-33): grant held, no batch -> direct setActiveProfile(1), setProfileName(0,"x"), setPerformance(1,0) each refused with S2F-3 text, 0 frames, no journal, no stop, and activeProfile & per-profile facts unchanged', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const p10 = await mock.getPerformance({ row: 1, col: 0 });
    const next10: Performance = { ...p10, normalPress: 1.5, normalRelease: 1.5 };
    expect(mock.hasGenericGrant).toBe(true);
    expect(mkbw.writesActive).toBe(true);

    const startIdx = mock.frameLog.length;

    // 1. Direct t.setActiveProfile(1) -> refused BEFORE WR8b, 0 frames, S2F-3 text in message, frame+reason only in detail
    let errProf: unknown;
    try { await mock.setActiveProfile(1); } catch (e) { errProf = e; }
    expect(errProf).toBeInstanceOf(GenericWriteOutsideJobError);
    expect((errProf as Error).message).toBe(tr('mkbw.contract.refused'));
    expect((errProf as Error).message).not.toMatch(/02 03|active job/i);
    expect((errProf as GenericWriteOutsideJobError).detail).toContain('02 03 02 01');

    // 2. Direct t.setProfileName(0, "x") -> refused with GenericWriteOutsideJobError (NOT UnsafeCommandError, proving WR8b did NOT clear t's activeProfile!)
    let errName: unknown;
    try { await mock.setProfileName(0, 'x'); } catch (e) { errName = e; }
    expect(errName).toBeInstanceOf(GenericWriteOutsideJobError);
    expect((errName as Error).message).toBe(tr('mkbw.contract.refused'));
    expect((errName as GenericWriteOutsideJobError).detail).toContain('02 03 04 00 <name:1B>');
    expect((errName as GenericWriteOutsideJobError).detail).not.toContain('78');

    // 3. Direct t.setPerformance for 1,0 -> refused with GenericWriteOutsideJobError (NOT UnsafeCommandError, proving WR8b did NOT clear t's per-profile facts!)
    let errPerf: unknown;
    try { await mock.setPerformance({ row: 1, col: 0 }, next10); } catch (e) { errPerf = e; }
    expect(errPerf).toBeInstanceOf(GenericWriteOutsideJobError);
    expect((errPerf as Error).message).toBe(tr('mkbw.contract.refused'));
    expect((errPerf as GenericWriteOutsideJobError).detail).toContain('04 02 01 00');

    // English S2F-3 message check
    setLocale('en');
    let errEn: unknown;
    try { await mock.setActiveProfile(1); } catch (e) { errEn = e; }
    expect(errEn).toBeInstanceOf(GenericWriteOutsideJobError);
    expect((errEn as Error).message).toBe('The app made a mistake preparing this write, so nothing was sent to the keyboard.');
    setLocale('vi');

    // Also verify device.switchProfile and device.renameProfile (not converted until Phase C) are refused with 0 write frames
    await expect(device.switchProfile(1)).rejects.toThrow(GenericWriteOutsideJobError);
    await expect(device.renameProfile(0, 'renamed')).rejects.toThrow(GenericWriteOutsideJobError);

    // 0 mock frames sent across ALL direct calls, no journal entry, never a stop!
    expect(mock.frameLog.length).toBe(startIdx);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
    expect(device.activeProfile).toBe(0);

    // Prove t's per-profile facts AND activeProfile are still intact by committing a normal perf:1,0 job WITHOUT re-reading 04 01 first!
    sync.enqueue(makePerfJob(1, 0, p10, 1.5));
    await sync.flush();
    expect(await mock.getActiveProfile()).toBe(0);
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
  });

  it('case 3: Diagnostics restore called on the store on g60 with writes on sends 0 write frames', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const diag = useDiagnosticsStore();
    const keymapStore = useKeymapStore();
    const perfStore = usePerformanceStore();
    const settingsStore = useSettingsStore();

    await keymapStore.load(true);
    await perfStore.load(true);
    await settingsStore.load();

    const k0 = device.keys[0];
    const baseKeymap: Record<number, Record<number, number>> = {
      0: { ...keymapStore.values[0] },
      1: { ...keymapStore.values[1] },
      2: { ...keymapStore.values[2] },
      3: { ...keymapStore.values[3] },
    };
    const basePerf: Record<number, Performance> = {};
    for (const key of device.keys) basePerf[key.id] = { ...perfStore.values[key.id] };
    const baseSettings = {
      systemMode: settingsStore.systemMode,
      pollingRate: settingsStore.pollingRate,
      rgbSleep: settingsStore.rgbSleep,
      shakeOptimization: settingsStore.shakeOptimization,
    };

    const makeBackup = (overrides: {
      keymapCode?: number;
      perfPress?: number;
      rgbSleep?: number;
    }) => ({
      schemaVersion: 1 as const,
      appName: 'ae64max' as const,
      boardIdHex: device.info!.boardIdHex,
      timestamp: new Date().toISOString(),
      profileIndex: device.activeProfile,
      profileName: 'Profile 1',
      globalSettings: {
        ...baseSettings,
        ...(overrides.rgbSleep !== undefined ? { rgbSleep: overrides.rgbSleep } : {}),
      },
      keymap: {
        ...baseKeymap,
        0: {
          ...baseKeymap[0],
          ...(overrides.keymapCode !== undefined ? { [k0.id]: overrides.keymapCode } : {}),
        },
      },
      performance: {
        ...basePerf,
        ...(overrides.perfPress !== undefined
          ? { [k0.id]: { ...basePerf[k0.id], normalPress: overrides.perfPress, normalRelease: overrides.perfPress } }
          : {}),
      },
      lighting: { areas: [] },
      advanced: [],
      macros: [],
    });

    const nextCode = baseKeymap[0][k0.id] === 0x05 ? 0x06 : 0x05;
    const nextSleep = baseSettings.rgbSleep === 15 ? 20 : 15;

    // 1. Keymap + perf + rgbSleep diff
    const start1 = mock.frameLog.length;
    await expect(diag.applyRestore({
      payload: makeBackup({ keymapCode: nextCode, perfPress: 1.5, rgbSleep: nextSleep }),
      keymapDiffCount: 1, perfDiffCount: 1, settingsDiffCount: 1, unrestorable: [], factory: [], refused: null,
    })).rejects.toThrow(tr('mkbw.contract.refused'));
    expect(mock.frameLog.slice(start1).filter((e) => isWriteCommand(e.req))).toHaveLength(0);

    // 2. Perf-only diff
    const start2 = mock.frameLog.length;
    await expect(diag.applyRestore({
      payload: makeBackup({ perfPress: 1.5 }),
      keymapDiffCount: 0, perfDiffCount: 1, settingsDiffCount: 0, unrestorable: [], factory: [], refused: null,
    })).rejects.toThrow(tr('mkbw.contract.refused'));
    expect(mock.frameLog.slice(start2).filter((e) => isWriteCommand(e.req))).toHaveLength(0);

    // 3. rgbSleep-only diff (at-once write: would even persist without commit gate if S2F-6 were missing!)
    const start3 = mock.frameLog.length;
    await expect(diag.applyRestore({
      payload: makeBackup({ rgbSleep: nextSleep }),
      keymapDiffCount: 0, perfDiffCount: 0, settingsDiffCount: 1, unrestorable: [], factory: [], refused: null,
    })).rejects.toThrow(tr('mkbw.contract.refused'));
    expect(mock.frameLog.slice(start3).filter((e) => isWriteCommand(e.req))).toHaveLength(0);

    expect(await mock.getRgbSleep()).toBe(baseSettings.rgbSleep);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
  });

  it('case 4 (kills MW6-34): a job whose write throws after its first frame removes the send-path check, and a later direct t.setPerformance for 1,0 is refused with 0 frames', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const p10 = await mock.getPerformance({ row: 1, col: 0 });
    const next10: Performance = { ...p10, normalPress: 1.5, normalRelease: 1.5 };
    const next10After: Performance = { ...p10, normalPress: 1.6, normalRelease: 1.6 };

    const origSetBeforeSend = BaseTransport.prototype.setGenericBeforeSend;
    const hookArgs: (((payload: readonly number[]) => void) | null)[] = [];
    const hookSpy = vi.spyOn(BaseTransport.prototype, 'setGenericBeforeSend').mockImplementation(function (this: BaseTransport, fn) {
      hookArgs.push(fn);
      return origSetBeforeSend.call(this, fn);
    });

    try {
      sync.enqueue({
        key: 'perf:0:1,0-throws-after-first-frame',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        label: 'Travel 1,0',
        targets: [{ target: 'perf:1,0', before: p10 }],
        write: async (t) => {
          await t.setPerformance({ row: 1, col: 0 }, next10);
          throw new Error('simulated failure after first frame');
        },
        verify: async () => true,
      });

      await expect(sync.flush()).rejects.toThrow();
      expect(mkbw.sessionStop?.kind).toBe('refused');

      // Direct t.setPerformance while stopped -> refused, 0 frames
      const beforeStoppedDirect = mock.frameLog.length;
      await expect(mock.setPerformance({ row: 1, col: 0 }, next10After)).rejects.toThrow();
      expect(mock.frameLog.length).toBe(beforeStoppedDirect);

      // Re-open Lock 1 on the SAME transport via a real post-stop restore grant for perf:1,0:
      // Lock 1 and Lock 2 both allow frame2, so ONLY removing the send-path check blocks this direct write (kills MW6-34 at frameLog!)
      const frame2 = restoreFrames.performance({ row: 1, col: 0 }, next10After);
      mock.grantGenericRestore(['perf'], [frame2], 'restoreLocal');
      const beforeRestoreDirect = mock.frameLog.length;
      await expect(mock.setPerformance({ row: 1, col: 0 }, next10After)).rejects.toThrow(GenericWriteOutsideJobError);
      expect(mock.frameLog.length).toBe(beforeRestoreDirect);

      // Spy confirms the check was installed for the job and cleared to null in finally
      expect(hookArgs.length).toBeGreaterThanOrEqual(2);
      expect(typeof hookArgs[hookArgs.length - 2]).toBe('function');
      expect(hookArgs[hookArgs.length - 1]).toBeNull();
    } finally {
      hookSpy.mockRestore();
    }
  });

  it('case 5: normal perf + keymap + rgbSleep batch sends the exact same frames as before with one 02 02 per group', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const p10 = await mock.getPerformance({ row: 1, col: 0 });
    const kc10 = await mock.getKeycode({ row: 1, col: 0 }, 0);
    const nextCode = kc10 === 0x05 ? 0x06 : 0x05;
    const sleep0 = await mock.getRgbSleep();
    const nextSleep = sleep0 === 15 ? 20 : 15;

    const startIdx = mock.frameLog.length;
    sync.enqueue(makePerfJob(1, 0, p10, 1.5));
    sync.enqueue({
      key: 'keymap:0:0:1,0',
      group: SAVE_GROUP.LAYOUT,
      profile: 0,
      kind: 'keymap',
      label: 'Keymap 1,0',
      targets: [{ target: 'keymap:0:1,0', before: kc10 }],
      write: async (t) => {
        await t.setKeycode({ row: 1, col: 0 }, nextCode, 0);
      },
      verify: async (t) => (await t.getKeycode({ row: 1, col: 0 }, 0)) === nextCode,
    });
    sync.enqueue({
      key: 'settings:rgbSleep',
      kind: 'rgbSleep',
      atOnce: true,
      label: 'RGB sleep',
      targets: [{ target: 'rgbSleep', before: sleep0 }],
      write: async (t) => {
        await t.setRgbSleep(nextSleep);
      },
      verify: async (t) => (await t.getRgbSleep()) === nextSleep,
    });

    await sync.flush();

    const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent.map((r) => {
      if (r[0] === 0x02 && (r[1] === 0x02 || r[1] === 0x03 || r[1] === 0x0d)) return Array.from(r.slice(0, 3));
      if (r[0] === 0x03) return Array.from(r.slice(0, 5));
      return Array.from(r.slice(0, 4));
    })).toEqual([
      [0x02, 0x03, 0x01],             // Step 1: active profile check
      [0x04, 0x02, 1, 0],             // Job 1 write: perf 1,0
      [0x04, 0x01, 1, 0],             // Job 1 read-back
      [0x03, 0x04, 0, 1, 0],          // Job 2 write: keymap 0:1,0
      [0x03, 0x03, 0, 1, 0],          // Job 2 read-back
      [0x02, 0x0d, 0x00],             // Job 3 write: rgbSleep (atOnce)
      [0x02, 0x0d, 0x01],             // Job 3 read-back
      [0x02, 0x03, 0x01],             // Step 4: F4 beforeCommit
      [0x02, 0x02, SAVE_GROUP.PERFORMANCE], // Step 5: one 02 02 for perf
      [0x02, 0x02, SAVE_GROUP.LAYOUT],      // Step 5: one 02 02 for keymap
      [0x02, 0x03, 0x01],             // Step 6: F4 afterCommit
    ]);
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02).map((r) => r[2])).toEqual([
      SAVE_GROUP.PERFORMANCE,
      SAVE_GROUP.LAYOUT,
    ]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);

    // Persists across replug
    const m2 = mock.replug();
    m2.setSupport('generic');
    expect((await m2.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
    expect(await m2.getKeycode({ row: 1, col: 0 }, 0)).toBe(nextCode);
    expect(await m2.getRgbSleep()).toBe(nextSleep);
  });

  it('gate: setGenericBeforeSend appears in src/ ONLY at BaseTransport definition in client.ts and call sites inside runGenericBatch in sync.ts', () => {
    const srcRoot = resolve('src');
    const matches: { file: string; line: number; text: string }[] = [];
    const walk = (prefix: string) => {
      for (const entry of readdirSync(join(srcRoot, prefix), { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(rel);
        } else if (entry.isFile()) {
          const lines = readFileSync(join(srcRoot, rel), 'utf8').split(/\r?\n/);
          lines.forEach((text, i) => {
            if (text.includes('setGenericBeforeSend')) {
              matches.push({ file: rel, line: i + 1, text: text.trim() });
            }
          });
        }
      }
    };
    walk('');

    expect(matches.map((m) => m.file)).toEqual([
      'protocol/client.ts',
      'stores/sync.ts',
      'stores/sync.ts',
    ]);
    expect(matches[0].text).toMatch(/^setGenericBeforeSend\(/);

    // Verify both sync.ts lines lie inside runGenericBatch (between `async function runGenericBatch(` and its closing brace before `function setGenericHooks` / next function)
    const syncLines = readFileSync(join(srcRoot, 'stores/sync.ts'), 'utf8').split(/\r?\n/);
    const fnStart = syncLines.findIndex((l) => l.includes('async function runGenericBatch(')) + 1;
    const fnEnd = syncLines.findIndex((l, idx) => idx > fnStart && /^  (?:async )?function /.test(l)) + 1;
    expect(fnStart).toBeGreaterThan(0);
    expect(fnEnd).toBeGreaterThan(fnStart);
    expect(matches[1].line).toBeGreaterThan(fnStart);
    expect(matches[1].line).toBeLessThan(fnEnd);
    expect(matches[2].line).toBeGreaterThan(fnStart);
    expect(matches[2].line).toBeLessThan(fnEnd);
  });

  it('case 6 (kills MW6-37): with no grant (writes off) on generic, direct t.setActiveProfile(1) and request([02 03 02 01]) reject with WriteNotAllowedError and lock 1 text, NOT S2F-3 text, 0 frames', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    expect(mock.hasGenericGrant).toBe(false);
    expect(mkbw.writesActive).toBe(false);

    const startIdx = mock.frameLog.length;

    // 1. Direct typed call t.setActiveProfile(1) with no grant -> WriteNotAllowedError (Lock 1 text, NOT S2F-3 text)
    let errTyped: unknown;
    try { await mock.setActiveProfile(1); } catch (e) { errTyped = e; }
    expect(errTyped).toBeInstanceOf(WriteNotAllowedError);
    expect(errTyped).not.toBeInstanceOf(GenericWriteOutsideJobError);
    expect((errTyped as Error).message).toBe(tr('error.boardNotAllowed'));
    expect((errTyped as Error).message).not.toBe(tr('mkbw.contract.refused'));

    // 2. Direct request([02 03 02 01]) reaching request()'s own lock-1 vs S2F-6 order (kills MW6-37 in request()!)
    const rawReq = (mock as unknown as { request(p: number[]): Promise<Uint8Array> }).request([0x02, 0x03, 0x02, 1]);
    let errReq: unknown;
    try { await rawReq; } catch (e) { errReq = e; }
    expect(errReq).toBeInstanceOf(WriteNotAllowedError);
    expect(errReq).not.toBeInstanceOf(GenericWriteOutsideJobError);
    expect((errReq as Error).message).toBe(tr('error.boardNotAllowed'));
    expect((errReq as Error).message).not.toBe(tr('mkbw.contract.refused'));

    // 3. Same under English locale
    setLocale('en');
    let errEn: unknown;
    try { await mock.setActiveProfile(1); } catch (e) { errEn = e; }
    expect(errEn).toBeInstanceOf(WriteNotAllowedError);
    expect((errEn as Error).message).toBe(tr('error.boardNotAllowed'));
    expect((errEn as Error).message).not.toBe(tr('mkbw.contract.refused'));
    setLocale('vi');

    expect(mock.frameLog.length).toBe(startIdx);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  });

  it('case 7 (v6.19 caller-state pin): with writes on, refused device.switchProfile(1) and device.renameProfile(0,"x") leave state/pages/history unchanged, emit no toasts, 0 write frames, and reject with S2F-3 text only', async () => {
    // Phase C turns device.switchProfile and device.renameProfile into one-job batches with their own toast (§14.6 S2F-6).
    // Until then, UI callers stay disabled on generic and display err.message as their toast, so the store-level contract is the rejected error.
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const keymapStore = useKeymapStore();
    const perfStore = usePerformanceStore();
    const history = useHistoryStore();

    await keymapStore.load(true);
    await perfStore.load(true);
    expect(sync.state).toBe('saved'); // empty sync queue

    const profileChangedSpy = vi.fn();
    device.onProfileChanged(profileChangedSpy);
    history.push({ label: 'Travel 1,0', undo: () => {}, redo: () => {} });
    const historyIdBefore = history.undoId;
    const historyLabelBefore = history.undoLabel;

    const activeProfileBefore = device.activeProfile;
    const layer0Before = [...device.layer0];
    const keymapBefore = JSON.parse(JSON.stringify(keymapStore.values));
    const perfBefore = JSON.parse(JSON.stringify(perfStore.values));
    const namesBefore = [...device.profileNames];
    clearToasts();

    // 1. Refused device.switchProfile(1)
    const startSwitch = mock.frameLog.length;
    let errSwitch: unknown;
    try { await device.switchProfile(1); } catch (e) { errSwitch = e; }
    expect(errSwitch).toBeInstanceOf(GenericWriteOutsideJobError);
    expect((errSwitch as Error).message).toBe(tr('mkbw.contract.refused'));
    expect((errSwitch as Error).message).not.toMatch(/02 03|no active job/i);
    expect((errSwitch as GenericWriteOutsideJobError).detail).toContain('02 03 02 01');

    expect(useToast().items.value).toHaveLength(0); // no "switched" toast and no other toast
    expect(device.activeProfile).toBe(activeProfileBefore);
    expect(device.layer0).toEqual(layer0Before);
    expect(keymapStore.values).toEqual(keymapBefore);
    expect(perfStore.values).toEqual(perfBefore);
    expect(profileChangedSpy).not.toHaveBeenCalled();
    expect(history.canUndo).toBe(true);
    expect(history.undoId).toBe(historyIdBefore);
    expect(history.undoLabel).toBe(historyLabelBefore);
    expect(device.status).toBe('connected');
    expect(device.transport).toBe(mock);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
    expect(mock.frameLog.slice(startSwitch).filter((e) => isWriteCommand(e.req))).toHaveLength(0);
    expect(mock.frameLog.length).toBe(startSwitch);

    // 2. Refused device.renameProfile(0, "x")
    const startRename = mock.frameLog.length;
    let errRename: unknown;
    try { await device.renameProfile(0, 'x'); } catch (e) { errRename = e; }
    expect(errRename).toBeInstanceOf(GenericWriteOutsideJobError);
    expect((errRename as Error).message).toBe(tr('mkbw.contract.refused'));
    expect((errRename as Error).message).not.toMatch(/02 03|no active job/i);
    expect((errRename as GenericWriteOutsideJobError).detail).toContain('02 03 04 00 <name:1B>');

    expect(useToast().items.value).toHaveLength(0); // no "renamed" toast and no other toast
    expect(device.profileNames).toEqual(namesBefore);
    expect(device.status).toBe('connected');
    expect(device.transport).toBe(mock);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
    expect(mock.frameLog.slice(startRename).filter((e) => isWriteCommand(e.req))).toHaveLength(0);
    expect(mock.frameLog.length).toBe(startRename);

    // 3. Same plain S2F-3 rejection text under English locale
    setLocale('en');
    const enStart = mock.frameLog.length;
    let errSwitchEn: unknown;
    try { await device.switchProfile(1); } catch (e) { errSwitchEn = e; }
    let errRenameEn: unknown;
    try { await device.renameProfile(0, 'x'); } catch (e) { errRenameEn = e; }
    expect((errSwitchEn as Error).message).toBe('The app made a mistake preparing this write, so nothing was sent to the keyboard.');
    expect((errRenameEn as Error).message).toBe('The app made a mistake preparing this write, so nothing was sent to the keyboard.');
    expect(useToast().items.value).toHaveLength(0);
    expect(mock.frameLog.length).toBe(enStart);
    setLocale('vi');
  });
});
