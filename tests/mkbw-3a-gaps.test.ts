// Reviewer gaps G-3A-1..G-3A-6 for MKB-W 3a & v6.47e (`src/stores/mkbw.ts`):
// - G-3A-1 (X7): trailing-select restore moves restoreEpoch before followRestoredProfile reloads open pages.
// - G-3A-2 (X11): second restore in one connection resets restoreEpochMoved at slot entry.
// - G-3A-3 (X5): ledPage replug check sends 0 `02 08 00` frames when the LED count is already known.
// - G-3A-4 (E11): an entry with both a differing ledPage and a gone ledPage is marked `differs`, not gone-only.
// - G-3A-5 (E12): `goneJournalIds` resets on a new connection (same keyboard and a second keyboard with the same id).
// - G-3A-6 (E15): negative or malformed ledPage targets take the read-failure path with 0 `05 03` frames.
import { afterEach, beforeEach, describe, expect, it as vitestIt, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { FAMILY, GenericMockTransport, LED_RECORDS_PER_PACKET } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, LedRecord, Performance } from '../src/protocol';
import { encodePerformance } from '../src/protocol/codec';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { perfRecordEqual } from '../src/lib/mkbwRestore';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwBackup, MkbwRecord } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { DKS_FULL_HOLD, dksHostEligible, mptHostEligible, useAdvancedStore } from '../src/stores/advanced';
import type { DksAssignment } from '../src/stores/advanced';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

const hex2 = (b: number): string => (b & 0xff).toString(16).padStart(2, '0');
const toHex = (bytes: ArrayLike<number>): string =>
  Array.from({ length: bytes.length }, (_, i) => hex2(bytes[i])).join(' ');

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function framesOf(mock: GenericMockTransport, prefix: readonly number[], startIdx = 0): number[][] {
  return mock.frameLog
    .slice(startIdx)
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

function readStoredRecord(kbKey: string): MkbwRecord {
  return JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
}

function setBackupPerf(backup: MkbwBackup, cell: string, patch: Partial<Performance>): void {
  const [row, col] = cell.split(',').map(Number);
  const next: Performance = { ...backup.perf[cell].value, ...patch };
  const frame = encodePerformance({ row, col }, next);
  frame[1] = 0x01;
  backup.perf[cell] = { value: next, hex: toHex(frame) };
}

function hostKey(device: ReturnType<typeof useDeviceStore>): number {
  const key = device.keys.find((k) => {
    const code = device.layer0[k.id];
    return dksHostEligible(code) && mptHostEligible(code);
  });
  expect(key).toBeDefined();
  return key!.id;
}

function makeDks(keyId: number): DksAssignment {
  return {
    type: 'DKS',
    keys: [keyId],
    keycodes: [0x04, 0, 0, 0],
    travels: [DKS_FULL_HOLD, 0, 0, 0],
    dbs: [1.5, 3.0],
  };
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const perf = usePerformanceStore();
  const adv = useAdvancedStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  const { baseline } = await waitForAutoWrites(mkbw);
  clearToasts();
  return { device, sync, mkbw, perf, adv, mock, backup: baseline };
}

/** Probes a fresh generic mock to obtain its kbKey and flash LED page 0, then resets Pinia & localStorage. */
async function probeMock(name: GenericMockName): Promise<{ kbKey: string; page0: LedRecord[] }> {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0 });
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

describe('MKB-W 3a & v6.47e reviewer gaps (G-3A-1..G-3A-6)', () => {
  // Mutant X7: remove `moveRestoreEpoch();` right before `await device.followRestoredProfile(trailingSelectJob.profile);`
  // in `runRestoreInSlot` (`src/stores/mkbw.ts`).
  it('G-3A-1 (mutant X7): trailing-select journal restore moves restoreEpoch before followRestoredProfile so open Travel keeps reloaded records and ledger', async () => {
    const { device, sync, mkbw, perf, mock } = await connectAndEnable('g60');
    await perf.load();
    const key0 = device.keys[0];
    const key1 = device.keys[1];

    // Give profile 0 a distinct 04 01 value on key0 (1.6 mm) so the post-restore reload onto profile 0 is observable.
    expect(perf.apply([key0.id], () => ({ normalPress: 1.6 }), 'prof0-distinct')).toBe(1);
    await sync.flush();

    // Move to profile 1, load Travel, and mutate key0 to 1.8 mm (differing from the journal's 1.5 mm before).
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await perf.load(true);
    expect(perf.loadedProfile).toBe(1);
    const p1Orig = await mock.getPerformance(key0);
    expect(perf.apply([key0.id], () => ({ normalPress: 1.8 }), 'prof1-edit')).toBe(1);
    await sync.flush();
    expect((await mock.getPerformance(key0)).normalPress).toBe(1.8);

    // Session-stop writes so no post-restore auto-on or case-3 facts read refills perfLedger independently of Travel's reload.
    mock.stopGenericWrites('test stop');
    mkbw.writesEnabled = false;
    mkbw.sessionStop = { at: new Date().toISOString(), kind: 'timeout', reason: 'test stop' };

    const kbKey = mkbw.activeKbKey!;
    const p1Before: Performance = { ...p1Orig, normalPress: 1.5, normalRelease: 1.5 };
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'g3a1:1',
          profile: 1,
          kind: 'perf',
          applied: 'onCommit',
          state: 'differs',
          targets: [{ target: `perf:${key0.row},${key0.col}`, before: p1Before }],
        },
        {
          id: 'g3a1:2',
          profile: null,
          kind: 'profileSelect',
          applied: 'atOnce',
          state: 'differs',
          targets: [{ target: 'profileSelect', before: 0 }],
        },
      ],
    });
    mkbw.refresh();

    // Open Travel page listener (same pattern as TravelTab).
    let reloadCount = 0;
    let reloadP: Promise<void> | null = null;
    const offProfile = device.onProfileChanged(() => {
      reloadCount++;
      reloadP = perf.load(true);
    });

    const epochBefore = mkbw.restoreEpoch;
    const restoreStart = mock.frameLog.length;
    let res;
    try {
      res = await mkbw.restoreJournal();
      expect(reloadP).not.toBeNull();
      await reloadP;
      await mkbw.waitForFactsRead();
    } finally {
      offProfile();
    }

    expect(res.ok, res.message).toBe(true);
    expect(writeFramesSince(mock, restoreStart).some((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02)).toBe(true);
    expect(writeFramesSince(mock, restoreStart).some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x03 && f[2] === 0x02)).toBe(true);
    expect(mkbw.restoreEpoch).toBe(epochBefore + 1);
    expect(reloadCount).toBe(1);
    expect(device.activeProfile).toBe(0);
    expect(perf.loadedProfile).toBe(0);
    expect(perf.loading).toBe(false);

    const board0 = await mock.getPerformance(key0);
    const board1 = await mock.getPerformance(key1);
    expect(board0.normalPress).toBe(1.6);
    expect(perfRecordEqual(perf.values[key0.id], board0)).toBe(true);
    expect(perfRecordEqual(perf.values[key1.id], board1)).toBe(true);
    expect(perfRecordEqual(perf.boardValueOf(key0.id)!, board0)).toBe(true);
    expect(perfRecordEqual(perf.boardValueOf(key1.id)!, board1)).toBe(true);
    expect(perfRecordEqual(mkbw.profilePerfOf(0, key0.row, key0.col)!, board0)).toBe(true);
    expect(perfRecordEqual(mkbw.profilePerfOf(0, key1.row, key1.col)!, board1)).toBe(true);
  }, 20_000);

  // Mutant X11: remove `restoreEpochMoved = false;` at the slot entry in `runRestore` (`src/stores/mkbw.ts`).
  it('G-3A-2 (mutant X11): second restore in one connection advances restoreEpoch, clears closed Travel & ledger, and next advanced edit reads 04 01 once without dropping', async () => {
    const { device, sync, mkbw, perf, adv, mock, backup } = await connectAndEnable('g60');
    const k = hostKey(device);
    const pos = device.keys[k];
    const cell = `${pos.row},${pos.col}`;

    // Load Travel, then leave both Travel and Advanced pages closed (no onProfileChanged listeners).
    await perf.load();
    expect(adv.loadedProfile).toBeNull();
    expect(perf.boardValueOf(k)?.normalPress).toBe(2.0);

    // Mutate k away from baseline (2.0 -> 1.4) so restore 1 writes 2.0 back.
    expect(perf.apply([k], () => ({ normalPress: 1.4 }), 'pre-r1')).toBe(1);
    await sync.flush();
    expect((await mock.getPerformance(pos)).normalPress).toBe(1.4);

    // Restore 1 writes 2.0 on k.
    const epoch0 = mkbw.restoreEpoch;
    const res1 = await mkbw.restoreFromBaseline(0);
    expect(res1.ok, res1.message).toBe(true);
    expect(mkbw.restoreEpoch).toBe(epoch0 + 1);
    expect(perf.loadedProfile).toBeNull();
    expect((await mock.getPerformance(pos)).normalPress).toBe(2.0);

    // Reload Travel once so both Travel and perfLedger hold k's 04 01 from after restore 1 (2.0 mm).
    await perf.load();
    expect(perf.loadedProfile).toBe(0);
    expect(perf.boardValueOf(k)?.normalPress).toBe(2.0);
    expect(mkbw.profilePerfOf(0, pos.row, pos.col)?.normalPress).toBe(2.0);

    // Restore 2 writes a different 04 01 on k (1.3 mm) via a backup file.
    const file2 = structuredClone(backup);
    setBackupPerf(file2, cell, { normalPress: 1.3, normalRelease: 1.3 });
    const res2 = await mkbw.restoreFromFile(file2);
    expect(res2.ok, res2.message).toBe(true);
    expect(mkbw.restoreEpoch).toBe(epoch0 + 2);
    expect(perf.loadedProfile).toBeNull();
    expect((await mock.getPerformance(pos)).normalPress).toBe(1.3);

    const ledgerAfter2 = mkbw.profilePerfOf(0, pos.row, pos.col);
    expect(ledgerAfter2 === undefined || ledgerAfter2.normalPress === 1.3).toBe(true);
    expect(ledgerAfter2?.normalPress).not.toBe(2.0);

    // Open Advanced and save DKS on k: must read k's 04 01 once (MW3A-24) before step-1 02 03 01 and not drop.
    await adv.load();
    clearToasts();
    const editStart = mock.frameLog.length;
    await adv.save(makeDks(k));

    const frames = mock.frameLog.slice(editStart).map((e) => e.req);
    const step1Idx = frames.findIndex((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x03 && f[2] === 0x01);
    expect(step1Idx).toBe(1);
    expect(frames[0].slice(0, 4)).toEqual([FAMILY.PERFORMANCE, 0x01, pos.row, pos.col]);
    expect(adv.records[k].type).toBe('DKS');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(useToast().items.value.some((item) => item.text === tr('mkbw.adv.boardChanged'))).toBe(false);
  }, 25_000);

  // Mutant X5: make `readAndCompareTarget` send `02 08 00` on every `ledPage` check even when `t.ledCount(area) > 0`
  // (`src/stores/mkbw.ts`).
  it('G-3A-3 (mutant X5): replug check of a ledPage entry when the LED count is already known sends 0 `02 08 00` frames', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    const kbKey = mkbw.activeKbKey!;

    // Facts read populates the lighting areas so mock.ledCount(0) is already known (126).
    await mkbw.probeFeatures();
    expect(mock.ledCount(0)).toBe(126);

    const page0 = (await mock.readLedMatrix(0, [0])).slice(0, LED_RECORDS_PER_PACKET);
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:30',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:0,0', before: page0 }],
      }],
    });
    mkbw.refresh();

    const checkStart = mock.frameLog.length;
    const res = await mkbw.runReplugCheck();

    expect(framesOf(mock, [FAMILY.GLOBAL, 0x08, 0x00], checkStart)).toHaveLength(0);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03, 0x00, 0x00], checkStart)).toHaveLength(1);
    expect(writeFramesSince(mock, checkStart)).toHaveLength(0);
    expect(res.failed).toBe(false);
    expect(res.checkedCount).toBe(1);
    expect(res.stillDifferentCount).toBe(0);
    expect(mkbw.journal).toEqual([]);
  }, 15_000);

  // Mutant E11: classify an entry with both a gone target and a differing target as gone-only
  // (remove `&& !entryDiffers` in `runReplugCheckBody`, `src/stores/mkbw.ts`).
  it('G-3A-4 (mutant E11): entry with differing ledPage:0,8 and gone ledPage:0,9 stays differs, out of goneJournalIds, with both sentences', async () => {
    const { kbKey } = await probeMock('g60');
    // g60 has 126 LEDs: page 8 holds LEDs 120..125 (6 records, flash default custom: false); page 9 (135 >= 126) is gone.
    const differingPage8: LedRecord[] = Array.from(
      { length: 6 },
      (_, i) => ({ r: 200, g: (30 + i * 10) & 0xff, b: 15, custom: true }),
    );
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:40',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [
          { target: 'ledPage:0,8', before: differingPage8 },
          { target: 'ledPage:0,9', before: [] },
        ],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(mock.ledCount(0)).toBe(126);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03])).toHaveLength(1);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03, 0x00, 0x08])).toHaveLength(1);
    expect(writeFramesSince(mock, 0)).toHaveLength(0);

    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].id).toBe('led:40');
    expect(mkbw.journal[0].state).toBe('differs');
    expect(readStoredRecord(kbKey).journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([
      { id: 'led:40', state: 'differs' },
    ]);
    expect(mkbw.goneJournalIds.has('led:40')).toBe(false);
    expect(mkbw.goneJournalIds.size).toBe(0);

    expect(mkbw.lastReplugCheck?.failed).toBe(false);
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(2);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(mkbw.lastReplugCheck?.goneCount).toBe(1);
    expect(mkbw.lastReplugCheck?.message).toBe(
      `${tr('mkbw.replug.stillDiff', { k: 1 })} ${tr('mkbw.replug.gone', { k: 1 })}`,
    );
  }, 15_000);

  // Mutant E12: remove `goneJournalIds.value = new Set();` from `resetConnectionLocalState` (`src/stores/mkbw.ts`).
  it('G-3A-5 (mutant E12): goneJournalIds resets on a new connection so Keep cannot drop unchecked led:6 on same or second keyboard', async () => {
    const { kbKey: g60Key } = await probeMock('g60');
    const { kbKey: g75Key } = await probeMock('g75');
    expect(g75Key).not.toBe(g60Key);

    const differingPage0: LedRecord[] = Array.from(
      { length: LED_RECORDS_PER_PACKET },
      (_, i) => ({ r: (25 + i * 7) & 0xff, g: 80, b: 140, custom: true }),
    );
    // g60 has a gone page (`ledPage:0,9`), while g75 has `led:6` on a valid non-gone page (`ledPage:0,0`).
    seedStoredRecord(g60Key, {
      journal: [{
        id: 'led:6',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:0,9', before: [] }],
      }],
    });
    seedStoredRecord(g75Key, {
      journal: [{
        id: 'led:6',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:0,0', before: differingPage0 }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();

    // Connection 1 (g60): replug check marks `led:6` gone.
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    expect(mkbw.goneJournalIds.has('led:6')).toBe(true);
    expect(mkbw.lastReplugCheck?.goneCount).toBe(1);
    await device.disconnect({ flush: false });

    // (a) Reconnect the SAME keyboard (g60) with `02 08 00` silent so the replug check fails and never marks `led:6`.
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 08 00' } });
    expect(mkbw.goneJournalIds.size).toBe(0);
    await mkbw.waitForFactsRead();
    expect(mkbw.lastReplugCheck?.failed).toBe(true);
    expect(mkbw.goneJournalIds.size).toBe(0);

    const keepSame = await mkbw.keepCurrentValues();
    expect(keepSame.ok).toBe(false);
    expect(keepSame.reason).toBe(tr('mkbw.refusal.journalBlocking', { k: 1 }));
    expect(mkbw.journal.map((e) => e.id)).toEqual(['led:6']);
    expect(readStoredRecord(g60Key).journal.map((e) => e.id)).toEqual(['led:6']);
    expect(mkbw.hasBlockingJournal).toBe(true);
    await device.disconnect({ flush: false });

    // Re-arm connection 1 (g60) so `led:6` is marked gone again right before connecting the second keyboard.
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    expect(mkbw.goneJournalIds.has('led:6')).toBe(true);
    await device.disconnect({ flush: false });

    // (b) Connect a SECOND keyboard (g75) whose record also holds `led:6` (not gone on g75), with `02 08 00` silent.
    await device.connectGenericMock('g75', { latencyMs: 0, quirks: { missing: '02 08 00' } });
    expect(mkbw.goneJournalIds.size).toBe(0);
    await mkbw.waitForFactsRead();
    expect(mkbw.lastReplugCheck?.failed).toBe(true);
    expect(mkbw.goneJournalIds.size).toBe(0);

    const keepOther = await mkbw.keepCurrentValues();
    expect(keepOther.ok).toBe(false);
    expect(keepOther.reason).toBe(tr('mkbw.refusal.journalBlocking', { k: 1 }));
    expect(mkbw.journal.map((e) => e.id)).toEqual(['led:6']);
    expect(readStoredRecord(g75Key).journal.map((e) => e.id)).toEqual(['led:6']);
    expect(mkbw.hasBlockingJournal).toBe(true);
  }, 20_000);

  // Mutant E15: remove `!Number.isInteger(page) || page < 0` in `readAndCompareTarget` (`src/stores/mkbw.ts`)
  // so negative or malformed ledPage targets are compared anyway.
  it('G-3A-6 (mutant E15): negative (`ledPage:0,-1`) and malformed (`ledPage:0,x`) targets with known LED count fail with readFailed and 0 `05 03` frames', async () => {
    const expectedMsg = tr('mkbw.replug.readFailed', { error: tr('mkbw.readWhy.mismatch') });

    for (const [id, target] of [
      ['led:61', 'ledPage:0,-1'],
      ['led:62', 'ledPage:0,x'],
    ] as const) {
      setActivePinia(createPinia());
      clearToasts();
      localStorage.clear();

      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const mock = device.transport as GenericMockTransport;
      const kbKey = mkbw.activeKbKey!;

      await mkbw.probeFeatures();
      expect(mock.ledCount(0)).toBe(126);
      const page0 = (await mock.readLedMatrix(0, [0])).slice(0, LED_RECORDS_PER_PACKET);

      seedStoredRecord(kbKey, {
        journal: [{
          id,
          profile: 0,
          kind: 'ledPage',
          applied: 'onCommit',
          state: 'stray',
          targets: [{ target, before: page0 }],
        }],
      });
      mkbw.refresh();

      const checkStart = mock.frameLog.length;
      const res = await mkbw.runReplugCheck();

      expect(framesOf(mock, [FAMILY.LIGHTING, 0x03], checkStart), target).toHaveLength(0);
      expect(writeFramesSince(mock, checkStart), target).toHaveLength(0);
      expect(res.failed, target).toBe(true);
      expect(res.stillDifferentCount, target).toBe(0);
      expect(res.message, target).toBe(expectedMsg);
      expect(mkbw.lastReplugCheck?.failed, target).toBe(true);
      expect(mkbw.lastReplugCheck?.stillDifferentCount, target).toBe(0);
      expect(mkbw.lastReplugCheck?.message, target).toBe(expectedMsg);
      expect(mkbw.journal.map((e) => ({ id: e.id, state: e.state })), target).toEqual([{ id, state: 'stray' }]);
      expect(readStoredRecord(kbKey).journal.map((e) => ({ id: e.id, state: e.state })), target).toEqual([{ id, state: 'stray' }]);
      expect(mkbw.goneJournalIds.has(id), target).toBe(false);
      expect(mkbw.goneJournalIds.size, target).toBe(0);
      expect(mkbw.hasBlockingJournal, target).toBe(true);

      await device.disconnect({ flush: false });
    }
  }, 20_000);
});
