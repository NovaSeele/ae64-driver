// MKB-W step 2 Phase B — RG6 store parts (board/session stops, WR7 + WR15/C1 timeouts, persistent journal,
// journal blocking, X1/X2, WR6 atOnce, backups/baselines, §14.16 write report) and MW9-20 end-to-end.
// Covers DESIGN v6.12 §14.5, §14.7, §14.11, §14.15 KS3f b, §14.16, §16.3 RG6 / RG9 MW9-20.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  GenericMockTransport, MKBW_RULES_VERSION, SAVE_GROUP, mmToUm,
} from '../src/protocol';
import type { GenericMockName, GenericMockOptions, Performance } from '../src/protocol';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_BACKUP_PREFIX, MKBW_BACKUP_SCHEMA, MKBW_RECORD_PREFIX, MKBW_REPORT_SCHEMA, appBuildVersion,
  ledPageEqual, perfRecordEqual, useMkbwStore,
} from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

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

  it('canRetryAfterUpdate is true only on a newer build and clears boardStop only when step 4 succeeds', async () => {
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
    }));

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.canRetryAfterUpdate).toBe(true);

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
      const pFlush = s1.sync.flush().catch((e) => e);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(100);
      expect(await pFlush).toBeInstanceOf(Error);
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
      const pFlush2 = s2Sync.flush().catch((e) => e);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(100);
      expect(await pFlush2).toBeInstanceOf(Error);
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
      const pFlush3 = sync3.flush().catch((e) => e);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(100);
      expect(await pFlush3).toBeInstanceOf(Error);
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
      const pf = b1.sync.flush().catch((e) => e);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(100);
      await pf;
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
      const pf2 = bSync2.flush().catch((e) => e);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(100);
      await pf2;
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
      const pf = sync.flush().catch((e) => e);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(100);
      await pf;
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
        seq: 1,
        profile: 1,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: p0 }],
        state: 'stray',
      }],
      baselines: {},
      timeouts: {},
    }));
    setActivePinia(createPinia());
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();
    await d3.connectGenericMock('g60', { latencyMs: 0 });
    expect(d3.activeProfile).toBe(0);
    expect(m3.journal).toHaveLength(1);
    expect(m3.hasBlockingJournal).toBe(false);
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
      const pf = sTw.sync.flush().catch((e) => e);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(100);
      await pf;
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
    sX2.sync.enqueue({
      key: 'light:matrix:0:0',
      group: SAVE_GROUP.LIGHTING,
      profile: 0,
      kind: 'ledPage',
      label: 'LED matrix 0',
      targets: [{ target: 'ledPage:0,0', before: ledsBefore.slice(0, 15) }],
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
    // 1. Pre-stored valid opt-in with NO baseline -> first profile-tagged write auto-reads baseline BEFORE first write!
    const kbKey = '00f00001:102030405060708090a0b0c0';
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: appBuildVersion() },
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
    }));
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.hasBaseline(0)).toBe(false);

    // If storing the baseline throws (F13), the write is refused with 0 write frames!
    const perf0 = await mock.getPerformance({ row: 1, col: 0 });
    const origSetItem = Storage.prototype.setItem;
    const failBackupSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_BACKUP_PREFIX)) throw new DOMException('quota', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });
    const framesBeforeFail = mock.frameLog.length;
    sync.enqueue(makePerfJob(1, 0, perf0, 1.5));
    await expect(sync.flush()).rejects.toThrow();
    expect(mock.frameLog.slice(framesBeforeFail).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(mkbw.baselineError).toBe(tr('mkbw.storage.backupSaveFailed'));
    failBackupSpy.mockRestore();

    // Now allow storage: automatic baseline succeeds BEFORE the 04 02 write, and write completes!
    sync.enqueue(makePerfJob(1, 0, perf0, 1.5));
    await sync.flush();
    expect(mkbw.hasBaseline(0)).toBe(true);
    expect(mkbw.baselineError).toBeNull();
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
