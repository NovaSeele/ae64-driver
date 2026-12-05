// DESIGN v6.47e (P3A-6, P3A-7, P3A-8, MW3A-30..MW3A-34):
// - P3A-6: restoreEpoch moves and perfLedger clears only after at least one write frame; a move in the slot's
//   finally reloads open pages after slot release; a move before the final reload is not repeated in finally.
// - P3A-7: ledPage:a,p with p*15 >= known ledCount(a) is marked `gone`, held in goneJournalIds, and removed by Keep;
//   an unknown count (02 08 00 silent) stays on the read-failure path with no Keep.
// - P3A-8: enableWrites() with a blocking journal refuses with mkbw.refusal.journalBlocking, never mkbw.replug.stillDiff.
import { afterEach, beforeEach, describe, expect, it as vitestIt, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { FAMILY, GenericMockTransport, LED_RECORDS_PER_PACKET } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, LedRecord, Performance } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { mkbwVi } from '../src/i18n/mkbw';
import { mkbwEn } from '../src/i18n/en/mkbw';
import { t as tr } from '../src/i18n/vi';
import { perfRecordEqual } from '../src/lib/mkbwRestore';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function framesOf(mock: GenericMockTransport, prefix: readonly number[]): number[][] {
  return mock.frameLog
    .map((e) => e.req)
    .filter((req) => prefix.every((b, i) => req[i] === b));
}

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req).filter((f) => isWriteCommand(f));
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

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const perf = usePerformanceStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  const exported = await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, sync, mkbw, perf, mock, backup: exported.backup };
}

/** Probes a fresh g60 to obtain its kbKey and flash LED page 0, then resets Pinia & localStorage. */
async function probeG60(): Promise<{ kbKey: string; page0: LedRecord[] }> {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock('g60', { latencyMs: 0 });
  const kbKey = mkbw.activeKbKey!;
  const mock = device.transport as GenericMockTransport;
  await mock.getLightingAreas();
  const full = await mock.readLedMatrix(0, [0]);
  const page0 = full.slice(0, LED_RECORDS_PER_PACKET);
  await device.disconnect({ flush: false });

  setActivePinia(createPinia());
  clearToasts();
  localStorage.clear();
  return { kbKey, page0 };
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

/**
 * Runs each async test under fake timers so latencyMs: 0 replies and 1500 ms TransportTimeoutError paths
 * settle immediately and deterministically without wall-clock delays.
 */
async function runWithFastTimers(fn: () => Promise<void> | void): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let settled = false;
  let ok = false;
  let error: unknown;
  const p = Promise.resolve()
    .then(() => fn())
    .then(
      () => { settled = true; ok = true; },
      (err) => { settled = true; error = err; },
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

const it = (name: string, fn: () => Promise<void> | void, timeout?: number) =>
  vitestIt(name, () => runWithFastTimers(fn), timeout);

let resumePoll: (() => void) | null = null;

beforeEach(() => {
  installLocks();
  resumePoll = pauseProfilePoll();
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
  vi.restoreAllMocks();
  resumePoll?.();
  resumePoll = null;
  removeLocks();
  clearToasts();
  localStorage.clear();
  setLocale('vi');
});

describe('DESIGN v6.47e — P3A-6 restore epoch & reload, P3A-7 gone ledPage, P3A-8 enableWrites wording', () => {
  // Kills MW3A-30 (epoch moves on a restore with 0 write frames, or ledger cleared at slot entry).
  it('A1 (P3A-6, MW3A-30): restore refused at in-slot start check keeps restoreEpoch, Travel records, ledger, and next Travel edit writes with no drop', async () => {
    const { device, sync, mkbw, perf, mock } = await connectAndEnable('g60');
    await perf.load();
    const key0 = device.keys[0];
    expect(perf.loadedProfile).toBe(0);
    expect(perf.boardValueOf(key0.id)?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, key0.row, key0.col)?.normalPress).toBe(2.0);

    // Record a WR10 address failure on 02 0d 01 (rgbSleep) only: Step 5 checkRestoreStart refuses baseline restore
    // inside the slot with 0 write frames, while Travel (`perf`) writes stay allowed.
    mock.setReplyOverride((req) => (
      req[0] === FAMILY.GLOBAL && req[1] === 0x0d && req[2] === 0x01
        ? [FAMILY.GLOBAL, 0x0d, 0x99, 0x00, 0x00]
        : undefined
    ));
    await mock.getRgbSleep().catch(() => undefined);
    mock.setReplyOverride(undefined);

    const expectedRefusal = tr('mkbw.feat.noEcho', { cmd: '02 0D 01' });
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(expectedRefusal);
    expect(mkbw.canWriteKind('perf')).toBe(true);

    const epochBefore = mkbw.restoreEpoch;
    const restoreStart = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);

    expect(res.ok).toBe(false);
    expect(res.message).toBe(expectedRefusal);
    expect(writeFramesSince(mock, restoreStart)).toHaveLength(0);
    expect(mkbw.restoreEpoch).toBe(epochBefore);
    expect(perf.loadedProfile).toBe(0);
    expect(perf.loading).toBe(false);
    expect(perf.boardValueOf(key0.id)?.normalPress).toBe(2.0);
    expect(perf.values[key0.id]?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, key0.row, key0.col)?.normalPress).toBe(2.0);

    // Subsequent Travel edit writes cleanly with no drop, no error toast, and no stop.
    clearToasts();
    const editStart = mock.frameLog.length;
    expect(perf.apply([key0.id], () => ({ normalPress: 1.5 }), 'after-start-refusal')).toBe(1);
    await sync.flush();

    const editWrites = writeFramesSince(mock, editStart);
    expect(editWrites.some((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02)).toBe(true);
    expect(editWrites.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x02)).toBe(true);
    expect((await mock.getPerformance(key0)).normalPress).toBe(1.5);
    expect(perf.values[key0.id]?.normalPress).toBe(1.5);
    expect(perf.boardValueOf(key0.id)?.normalPress).toBe(1.5);
    expect(useToast().items.value.filter((t) => t.kind === 'error' || t.kind === 'warn')).toEqual([]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 15_000);

  // Kills MW3A-30 (epoch moves on a restore with 0 write frames, or ledger cleared at slot entry).
  it('A2 (P3A-6, MW3A-30): restore failing at Plan A read keeps restoreEpoch, Travel records, ledger, and next Travel edit writes with no drop', async () => {
    const { device, sync, mkbw, perf, mock } = await connectAndEnable('g60');
    await perf.load();
    const key0 = device.keys[0];
    expect(perf.loadedProfile).toBe(0);
    expect(perf.boardValueOf(key0.id)?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, key0.row, key0.col)?.normalPress).toBe(2.0);

    // Fail Plan A's 02 08 00 read once with a timeout (0 write frames sent, single timeout never trips TO1).
    let timedOutOnce = false;
    mock.setReplyOverride((req) => {
      if (!timedOutOnce && req[0] === FAMILY.GLOBAL && req[1] === 0x08 && req[2] === 0x00) {
        timedOutOnce = true;
        return null;
      }
      return undefined;
    });

    const epochBefore = mkbw.restoreEpoch;
    const restoreStart = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    mock.setReplyOverride(undefined);

    expect(timedOutOnce).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanA'),
      reason: tr('mkbw.readWhy.timeout'),
    }));
    expect(writeFramesSince(mock, restoreStart)).toHaveLength(0);
    expect(mkbw.restoreEpoch).toBe(epochBefore);
    expect(perf.loadedProfile).toBe(0);
    expect(perf.loading).toBe(false);
    expect(perf.boardValueOf(key0.id)?.normalPress).toBe(2.0);
    expect(perf.values[key0.id]?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, key0.row, key0.col)?.normalPress).toBe(2.0);

    // Subsequent Travel edit writes cleanly with no drop, no error toast, and no stop.
    clearToasts();
    const editStart = mock.frameLog.length;
    expect(perf.apply([key0.id], () => ({ normalPress: 1.5 }), 'after-planA-fail')).toBe(1);
    await sync.flush();

    const editWrites = writeFramesSince(mock, editStart);
    expect(editWrites.some((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02)).toBe(true);
    expect(editWrites.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x02)).toBe(true);
    expect((await mock.getPerformance(key0)).normalPress).toBe(1.5);
    expect(perf.values[key0.id]?.normalPress).toBe(1.5);
    expect(perf.boardValueOf(key0.id)?.normalPress).toBe(1.5);
    expect(useToast().items.value.filter((t) => t.kind === 'error' || t.kind === 'warn')).toEqual([]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
  }, 15_000);

  // Kills MW3A-30b (step 14 moves restoreEpoch on a successful 0-write restore).
  it('A3 (P3A-6, MW3A-30b): successful no-op restore when board already equals baseline sends 0 write frames and keeps restoreEpoch, Travel records, and perfLedger', async () => {
    const { device, mkbw, perf, mock } = await connectAndEnable('g60');
    await perf.load();
    const key0 = device.keys[0];
    expect(perf.loadedProfile).toBe(0);
    expect(perf.boardValueOf(key0.id)?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, key0.row, key0.col)?.normalPress).toBe(2.0);

    const epochBefore = mkbw.restoreEpoch;
    const restoreStart = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);

    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('Đã khôi phục');
    expect(writeFramesSince(mock, restoreStart)).toHaveLength(0);
    expect(mkbw.restoreEpoch).toBe(epochBefore);
    expect(perf.loadedProfile).toBe(0);
    expect(perf.loading).toBe(false);
    expect(perf.boardValueOf(key0.id)?.normalPress).toBe(2.0);
    expect(perf.values[key0.id]?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, key0.row, key0.col)).toBeDefined();
    expect(mkbw.profilePerfOf(0, key0.row, key0.col)?.normalPress).toBe(2.0);
  }, 15_000);

  // Kills MW3A-31 (no reload after an epoch move in the slot's finally).
  it('B (P3A-6, MW3A-31): restore stopped after first write frame reloads open Travel store after slot with board current 04 01 values', async () => {
    const { device, sync, mkbw, perf, mock } = await connectAndEnable('g60');
    await perf.load();
    const key0 = device.keys[0];
    const key1 = device.keys[1];

    // Mutate two keys away from the baseline (2.0 -> 1.4) so Plan B has two perf jobs.
    expect(perf.apply([key0.id, key1.id], () => ({ normalPress: 1.4 }), 'pre-mid-stop')).toBe(2);
    await sync.flush();
    expect(perf.values[key0.id]?.normalPress).toBe(1.4);
    expect(perf.values[key1.id]?.normalPress).toBe(1.4);

    // Register the same device.onProfileChanged listener that TravelTab registers.
    let reloadCount = 0;
    let reloadP: Promise<void> | null = null;
    const offProfile = device.onProfileChanged(() => {
      reloadCount++;
      reloadP = perf.load(true);
    });

    // Let key0's 04 02 write succeed (board RAM for key0 becomes 2.0), then make key1's 04 02 echo without
    // updating RAM so key1's verify reads back 1.4 != 2.0 and stops the restore mid-Plan B.
    mock.setReplyOverride((req) => {
      if (req[0] === FAMILY.PERFORMANCE && req[1] === 0x02 && req[2] === key1.row && req[3] === key1.col) {
        return req.slice();
      }
      return undefined;
    });

    const epochBefore = mkbw.restoreEpoch;
    const restoreStart = mock.frameLog.length;
    let res;
    try {
      res = await mkbw.restoreFromBaseline(0);
      mock.setReplyOverride(undefined);
      expect(reloadP).not.toBeNull();
      await reloadP;
      await mkbw.waitForFactsRead();
    } finally {
      mock.setReplyOverride(undefined);
      offProfile();
    }

    expect(res.ok).toBe(false);
    expect(writeFramesSince(mock, restoreStart).length).toBeGreaterThanOrEqual(1);
    expect(mkbw.restoreEpoch).toBe(epochBefore + 1);
    expect(reloadCount).toBe(1);

    const currentBoard0 = await mock.getPerformance(key0);
    const currentBoard1 = await mock.getPerformance(key1);
    expect(currentBoard0.normalPress).toBe(2.0);
    expect(currentBoard1.normalPress).toBe(1.4);

    // Travel store was reloaded after the slot: not empty/stale, holds the board's current 04 01 values.
    expect(perf.loadedProfile).toBe(0);
    expect(perf.loading).toBe(false);
    expect(perf.values[key0.id]?.normalPress).toBe(2.0);
    expect(perf.values[key1.id]?.normalPress).toBe(1.4);
    expect(perfRecordEqual(perf.values[key0.id], currentBoard0)).toBe(true);
    expect(perfRecordEqual(perf.values[key1.id], currentBoard1)).toBe(true);
    expect(perfRecordEqual(perf.boardValueOf(key0.id)!, currentBoard0)).toBe(true);
    expect(perfRecordEqual(perf.boardValueOf(key1.id)!, currentBoard1)).toBe(true);
    expect(perfRecordEqual(mkbw.profilePerfOf(0, key0.row, key0.col)!, currentBoard0)).toBe(true);
  }, 15_000);

  // Kills MW3A-32 (the finally clears the ledger again or moves the epoch a second time after the final reload).
  it('C (P3A-6, MW3A-32): successful restore with Travel open keeps final-reload 04 01 records in perfLedger', async () => {
    const { device, sync, mkbw, perf, mock } = await connectAndEnable('g60');
    await perf.load();
    const key0 = device.keys[0];
    const key1 = device.keys[1];

    expect(perf.apply([key0.id], () => ({ normalPress: 1.4 }), 'pre-restore-ok')).toBe(1);
    await sync.flush();
    expect(mkbw.profilePerfOf(0, key0.row, key0.col)?.normalPress).toBe(1.4);

    // Capture the board's real post-restore 04 01 for key0 during step-12 verify, and during the final reload
    // deliver that board answer for key0 on a microtask so key0 is noted into perfLedger before runRestore's
    // finally executes (killing an unconditional perfLedger.clear() in finally too), while key1..end read normally.
    const origGetPerf = mock.getPerformance.bind(mock);
    let lastVerifiedKey0: Performance | null = null;
    let inFinalReload = false;
    let fastKey0Once = false;
    const perfSpy = vi.spyOn(mock, 'getPerformance').mockImplementation((pos) => {
      if (inFinalReload && !fastKey0Once && pos.row === key0.row && pos.col === key0.col && lastVerifiedKey0) {
        fastKey0Once = true;
        return Promise.resolve({ ...lastVerifiedKey0 });
      }
      return origGetPerf(pos).then((p) => {
        if (pos.row === key0.row && pos.col === key0.col) lastVerifiedKey0 = { ...p };
        return p;
      });
    });

    let reloadCount = 0;
    let reloadP: Promise<void> | null = null;
    const offProfile = device.onProfileChanged(() => {
      reloadCount++;
      inFinalReload = true;
      reloadP = perf.load(true);
    });

    const epochBefore = mkbw.restoreEpoch;
    let res;
    try {
      res = await mkbw.restoreFromBaseline(0);
      // key0 was already noted before runRestore's finally ran, so an unconditional perfLedger.clear() in finally wipes it.
      expect(mkbw.profilePerfOf(0, key0.row, key0.col)).toBeDefined();
      expect(reloadP).not.toBeNull();
      await reloadP;
    } finally {
      perfSpy.mockRestore();
      offProfile();
    }

    const boardPerf0 = await mock.getPerformance(key0);
    const boardPerf1 = await mock.getPerformance(key1);
    expect(res.ok, res.message).toBe(true);
    expect(mkbw.restoreEpoch).toBe(epochBefore + 1);
    expect(reloadCount).toBe(1);
    expect(fastKey0Once).toBe(true);
    expect(perf.loadedProfile).toBe(0);
    expect(perfRecordEqual(mkbw.profilePerfOf(0, key0.row, key0.col)!, boardPerf0)).toBe(true);
    expect(perfRecordEqual(mkbw.profilePerfOf(0, key1.row, key1.col)!, boardPerf1)).toBe(true);
  }, 15_000);

  // Kills MW3A-33 (Keep ignores goneJournalIds).
  it('D1 (P3A-7, MW3A-33): ledPage:a,p with known LED count === 15*p is marked gone, and keepCurrentValues removes it and unblocks writes', async () => {
    const { kbKey, page0 } = await probeG60();
    const targetPage = 2;
    const exactCount = targetPage * LED_RECORDS_PER_PACKET; // 30 LEDs => pages 0..1 exist, page 2 is gone
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:1',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: `ledPage:0,${targetPage}`, before: page0 }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => (
        req[0] === FAMILY.GLOBAL && req[1] === 0x08 && req[2] === 0x00
          ? [FAMILY.GLOBAL, 0x08, 0x00, 1, 0, 12, 1, exactCount]
          : undefined
      ),
    });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(mock.ledCount(0)).toBe(exactCount);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03])).toHaveLength(0);
    expect(writeFramesSince(mock, 0)).toHaveLength(0);

    expect(mkbw.lastReplugCheck?.failed).toBe(false);
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(1);
    expect(mkbw.lastReplugCheck?.goneCount).toBe(1);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(0);
    expect(mkbw.lastReplugCheck?.message).toBe(tr('mkbw.replug.gone', { k: 1 }));
    expect(mkbw.lastReplugCheck?.comparisons).toEqual([
      expect.objectContaining({ id: 'led:1', target: `ledPage:0,${targetPage}`, matched: false, gone: true }),
    ]);
    expect(mkbw.goneJournalIds.has('led:1')).toBe(true);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('stray');
    expect(mkbw.hasBlockingJournal).toBe(true);

    // Keep removes the gone entry without writing any frame and unblocks writes.
    const keepRes = await mkbw.keepCurrentValues();
    expect(keepRes.ok, keepRes.reason).toBe(true);
    expect(mkbw.journal).toEqual([]);
    expect(mkbw.goneJournalIds.size).toBe(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal).toEqual([]);
    expect(writeFramesSince(mock, 0)).toHaveLength(0);

    await mkbw.takeOptInBackup();
    const enableRes = mkbw.enableWrites();
    expect(enableRes.ok, enableRes.reason).toBe(true);
  }, 15_000);

  // Kills MW3A-33 boundary (unknown LED count must stay readFailed, never gone, and Keep must not remove it).
  it('D2 (P3A-7, MW3A-33): same ledPage:a,p with 02 08 00 silent reports readFailed, keeps entry out of goneJournalIds, and Keep does not remove it', async () => {
    const { kbKey, page0 } = await probeG60();
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:2',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:0,2', before: page0 }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 08 00' } });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(mock.ledCount(0)).toBe(0);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03])).toHaveLength(0);
    expect(mkbw.lastReplugCheck?.failed).toBe(true);
    expect(mkbw.lastReplugCheck?.goneCount).toBeUndefined();
    expect(mkbw.lastReplugCheck?.message).toBe(
      tr('mkbw.replug.readFailed', { error: tr('mkbw.readWhy.timeout') }),
    );
    expect(mkbw.goneJournalIds.has('led:2')).toBe(false);
    expect(mkbw.goneJournalIds.size).toBe(0);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('stray');
    expect(mkbw.hasBlockingJournal).toBe(true);

    const keepRes = await mkbw.keepCurrentValues();
    expect(keepRes.ok).toBe(false);
    expect(keepRes.reason).toBe(tr('mkbw.refusal.journalBlocking', { k: 1 }));
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].id).toBe('led:2');
    expect(mkbw.hasBlockingJournal).toBe(true);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['led:2']);
  }, 15_000);

  // Kills MW3A-34 (enableWrites returns mkbw.replug.stillDiff instead of mkbw.refusal.journalBlocking).
  it('E (P3A-8, MW3A-34): enableWrites with an unchecked blocking journal returns mkbw.refusal.journalBlocking, never mkbw.replug.stillDiff', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const kbKey = mkbw.activeKbKey!;
    await mkbw.takeOptInBackup();

    // Seed an unchecked blocking entry after opt-in backup so enableWrites hits the journal gate directly.
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'unchecked:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'perf:1,0', before: {} }],
      }],
    });
    expect(mkbw.lastReplugCheck).toBeNull();

    const res = mkbw.enableWrites();
    expect(res.ok).toBe(false);
    expect(res.reason).toBe(tr('mkbw.refusal.journalBlocking', { k: 1 }));
    expect(res.reason).not.toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
    expect(mkbw.writesEnabled).toBe(false);
  }, 15_000);

  // Pins the exact v6.47e mkbw.replug.gone wording in both Vietnamese and English.
  it('F (P3A-7): pins mkbw.replug.gone exact text in both vi and en', () => {
    const viExpected = '{k} trang đèn không còn trên bàn phím này: bàn phím báo ít đèn hơn lúc ghi. Nếu đèn đang đúng, chọn "Giữ giá trị hiện tại" để bỏ các mục này.';
    const enExpected = '{k|# LED page no longer exists|# LED pages no longer exist} on this keyboard: it reports fewer LEDs than when {k|it was|they were} written. If the lights look right, choose "Keep the keyboard\'s values" to drop {k|this entry|these entries}.';
    // v6.48e (RG12): English counts use the plural form; 1 and 2 read as English.
    const en1 = '1 LED page no longer exists on this keyboard: it reports fewer LEDs than when it was written. If the lights look right, choose "Keep the keyboard\'s values" to drop this entry.';
    const en2 = '2 LED pages no longer exist on this keyboard: it reports fewer LEDs than when they were written. If the lights look right, choose "Keep the keyboard\'s values" to drop these entries.';

    setLocale('vi');
    expect(mkbwVi['mkbw.replug.gone']).toBe(viExpected);
    expect(tr('mkbw.replug.gone', { k: 2 })).toBe(viExpected.replace('{k}', '2'));

    setLocale('en');
    expect(mkbwEn['mkbw.replug.gone']).toBe(enExpected);
    expect(tr('mkbw.replug.gone', { k: 1 })).toBe(en1);
    expect(tr('mkbw.replug.gone', { k: 2 })).toBe(en2);
  });
});
