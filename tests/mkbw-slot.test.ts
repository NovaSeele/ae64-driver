// MKB-W step 2 Phase C2a — One generic batch at a time (slot, runGenericExclusive, depth guard, flush() hold order),
// device.canWrite(kind) (RG1 item 4, MW1-2), and generic switchProfile / renameProfile one-job batches.
// Covers DESIGN v6.28–v6.29 §14.6, §14.13 S1-2/WR8b, §16.3 RG1 item 4, RG6 v6.28–v6.29 (MW1-2, MW6-49 … MW6-54, MW7-25).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  BaseTransport, CONFIG_USAGE, CONFIG_USAGE_PAGE, GenericMockTransport, PRODUCT_ID_MAX, REPORT_LENGTH, SAVE_GROUP, VENDOR_ID,
} from '../src/protocol';
import type { Bytes, GenericMockName, GenericMockOptions, Performance, TransportIdentity } from '../src/protocol';
import type { DemoSeed } from '../src/protocol/mock';
import type { WriteKind } from '../src/protocol/genericWrite';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { PROFILE_POLL_MS, useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import { SYNC_DEBOUNCE_MS, useSyncStore } from '../src/stores/sync';
import type { GenericBatchHooks, SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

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

/** Flush microtasks a few times without advancing fake timers. */
async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

/** Settle a promise quickly under fake timers without tripping the 2 s profile poll unnecessarily. */
function tick<T>(p: Promise<T>): Promise<T> {
  return advanceUntilSettled(p, { stepMs: 1 });
}

/** Minimal AE64-identity transport reporting an unlisted board `0030000F` (`support === 'ae64-unlisted'`). */
class UnlistedAe64Transport extends BaseTransport {
  readonly kind = 'mock' as const;
  readonly productName = 'AE64 Unlisted';
  readonly productId = PRODUCT_ID_MAX;
  private open = true;
  override get identity(): TransportIdentity {
    return {
      vendorId: VENDOR_ID,
      productId: PRODUCT_ID_MAX,
      productName: this.productName,
      collections: [{ usagePage: CONFIG_USAGE_PAGE, usage: CONFIG_USAGE, inputReports: [0], outputReports: [0] }],
    };
  }
  get connected(): boolean { return this.open; }
  async close(): Promise<void> { this.open = false; }
  protected async exchange(frame: Uint8Array): Promise<Bytes> {
    const out = new Uint8Array(REPORT_LENGTH);
    const [f, op, a, b] = frame;
    out[0] = f;
    out[1] = op;
    if (f === 0x01 && op === 0x02) {
      out.set([0x01, 0x02, 1, 0, 0x00, 0x30, 0x00, 0x0f, 1, 0, 0, 0, 1, 0, 0, 0, 0], 0);
      out.set([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc], 17);
    } else if (f === 0x01 && op === 0x01) {
      out.set([0x01, 0x01, 1, 3, 0, 0], 0);
    } else if (f === 0x02 && op === 0x03 && a === 0x00) {
      out.set([0x02, 0x03, 0x00, 4], 0);
    } else if (f === 0x02 && op === 0x03 && a === 0x01) {
      out.set([0x02, 0x03, 0x01, 0], 0);
    } else if (f === 0x02 && op === 0x03 && a === 0x03) {
      out.set([0x02, 0x03, 0x03, b, 0x50, 0x31], 0);
    } else if (f === 0x02 && op === 0x0c) {
      out.set([0x02, 0x0c, 0x00, 1], 0);
    } else if (f === 0x03 && op === 0x01) {
      out[2] = a;
      out[3] = b;
    }
    return out;
  }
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

async function connectAndEnableFake(name: GenericMockName = 'g60', opts: GenericMockOptions = { latencyMs: 0 }) {
  vi.useFakeTimers();
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  await tick(device.connectGenericMock(name, { latencyMs: 0, ...opts }));
  const mock = device.transport as GenericMockTransport;
  await tick(mkbw.takeOptInBackup());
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
  opts: { profile?: number; key?: string; label?: string; onDrop?: (reason: string) => void } = {},
): SyncJob {
  const next: Performance = { ...before, normalPress: nextPressMm, normalRelease: nextPressMm };
  const profile = opts.profile ?? 0;
  return {
    key: opts.key ?? `perf:${profile}:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: opts.label ?? `Travel ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: async (t) => { await t.setPerformance({ row, col }, next); },
    verify: async (t) => perfRecordEqual(await t.getPerformance({ row, col }), next),
    ...(opts.onDrop ? { onDrop: opts.onDrop } : {}),
  };
}

function makeRgbSleepJob(
  before: number,
  next: number,
  opts: { onWriteStart?: () => void; onDrop?: (reason: string) => void } = {},
): SyncJob {
  return {
    key: 'settings:rgbSleep',
    kind: 'rgbSleep',
    atOnce: true,
    label: 'RGB sleep',
    targets: [{ target: 'rgbSleep', before }],
    write: async (t) => {
      opts.onWriteStart?.();
      await t.setRgbSleep(next);
    },
    verify: async (t) => (await t.getRgbSleep()) === next,
    ...(opts.onDrop ? { onDrop: opts.onDrop } : {}),
  };
}

// ============================================================================
// RG1 item 4 — device.canWrite(kind) (kills MW1-2)
// ============================================================================
describe('RG1 item 4 — device.canWrite(kind) (DESIGN §14.13, kills MW1-2)', () => {
  it.each<DemoSeed>(['max', 'pro', 'pro-xinput'])(
    'on AE64 seed %s, canWrite(kind) equals boardAllowed (true) for every kind with no generic grant',
    async (seed) => {
      vi.useFakeTimers();
      const device = useDeviceStore();
      await tick(device.connectDemo(seed));
      expect(device.support).toBe('ae64');
      expect(device.boardAllowed).toBe(true);
      for (const kind of ALL_KINDS) {
        expect(device.canWrite(kind), `${seed}:${kind}`).toBe(true);
      }
    },
  );

  it('on ae64-unlisted, canWrite(kind) equals boardAllowed (false) for every kind', async () => {
    const device = useDeviceStore();
    const t = new UnlistedAe64Transport();
    await device.adoptFromFirmware(t, false);
    expect(device.support).toBe('ae64-unlisted');
    expect(device.boardAllowed).toBe(false);
    for (const kind of ALL_KINDS) {
      expect(device.canWrite(kind), kind).toBe(false);
    }
  });

  it('on generic, canWrite(kind) delegates directly to mkbw.canWriteKind(kind)', async () => {
    vi.useFakeTimers();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await tick(device.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0d 01' } }));
    expect(device.support).toBe('generic');
    expect(device.boardAllowed).toBe(false);
    for (const kind of ALL_KINDS) {
      expect(device.canWrite(kind), `off:${kind}`).toBe(false);
    }

    await tick(mkbw.takeOptInBackup());
    expect(mkbw.enableWrites().ok).toBe(true);
    for (const kind of ALL_KINDS) {
      expect(device.canWrite(kind), `on:${kind}`).toBe(mkbw.canWriteKind(kind));
    }
    expect(device.canWrite('perf')).toBe(true);
    expect(device.canWrite('profileSelect')).toBe(true);
    expect(device.canWrite('rgbSleep')).toBe(false);
  });

  it('on AE64, sync.reset() while a runBatch is in flight leaves the next flush() waiting for it to unwind', async () => {
    vi.useFakeTimers();
    const device = useDeviceStore();
    const sync = useSyncStore();
    await tick(device.connectDemo('max'));
    expect(device.support).toBe('ae64');

    const batch1Gate = deferred();
    const batch1Entered = deferred();
    sync.enqueue({
      key: 'ae64:job1',
      label: 'AE64 Job 1',
      write: async () => {
        batch1Entered.resolve();
        await batch1Gate.promise;
      },
    });
    const flush1 = sync.flush().catch(() => undefined);
    await tick(batch1Entered.promise);
    expect(sync.busy()).toBe(true);

    // reset() on an in-flight AE64 runBatch MUST NOT clear `running` (pre-MKB-W AE64 behaviour)
    sync.reset();
    expect(sync.busy()).toBe(true);

    let job2Started = false;
    sync.enqueue({
      key: 'ae64:job2',
      label: 'AE64 Job 2',
      write: async () => { job2Started = true; },
    });
    const flush2 = sync.flush();
    await flushMicrotasks();

    // Next flush MUST still wait for the unwinding AE64 runBatch
    expect(job2Started).toBe(false);

    batch1Gate.resolve();
    await tick(Promise.all([flush1, flush2]));
    expect(job2Started).toBe(true);
    expect(sync.busy()).toBe(false);
  });
});

// ============================================================================
// RG6 v6.28 & v6.29 — One generic batch at a time (MW6-49 … MW6-54, MW7-25)
// ============================================================================
describe('RG6 v6.28 & v6.29 — generic writer slot, runGenericExclusive, depth guard, flush() hold order', () => {
  it('RG6 v6.28 (kills MW6-49): a rename during an edit batch waits and runs after it, each job settles once, inFlightSnapshot tracks each batch', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnableFake('g60');
    const p10 = await tick(mock.getPerformance({ row: 1, col: 0 }));
    const p11 = await tick(mock.getPerformance({ row: 1, col: 1 }));

    const editWriteGate = deferred();
    const editEntered = deferred();
    const origSetPerf = mock.setPerformance.bind(mock);
    let heldOnce = false;
    vi.spyOn(mock, 'setPerformance').mockImplementation(async (...args) => {
      if (!heldOnce) {
        heldOnce = true;
        const res = await origSetPerf(...args);
        editEntered.resolve();
        await editWriteGate.promise;
        return res;
      }
      return origSetPerf(...args);
    });

    const drop10 = vi.fn();
    const dropBad = vi.fn();
    const startIdx = mock.frameLog.length;

    // Mix one valid job (1.5 mm) and one rule-(a) dropped job (0.05 mm refused by lock 2) so onDrop fires once, never twice
    sync.enqueue(makePerfJob(1, 0, p10, 1.5, { onDrop: drop10 }));
    sync.enqueue(makePerfJob(1, 1, p11, 0.05, { label: 'TooLow 1,1', onDrop: dropBad }));
    const flushP = sync.flush().catch((e) => e as Error);

    await tick(editEntered.promise);
    expect(sync.busy()).toBe(true);
    expect(sync.inFlightSnapshot()).toEqual({
      inFlight: ['perf:0:1,0', 'perf:0:1,1'],
      settled: [],
    });

    // Start renameProfile WHILE the edit batch is mid-flight
    const renameP = device.renameProfile(0, 'AfterEdit');
    await flushMicrotasks();

    // Rename MUST wait for the slot: 0 `02 03 04` frames sent while edit batch runs (kills MW6-49!)
    const duringEditFrames = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(duringEditFrames.some((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x04)).toBe(false);
    expect(sync.inFlightSnapshot().inFlight).toEqual(['perf:0:1,0', 'perf:0:1,1']);

    editWriteGate.resolve();
    const [flushResult] = await tick(Promise.all([flushP, renameP]));
    expect(flushResult).toBeInstanceOf(Error);

    // Edit batch finished (including its 02 02 commit) BEFORE rename's 02 03 04 + 02 03 03
    const allFrames = mock.frameLog.slice(startIdx).map((e) => e.req);
    const idxCommit = allFrames.findIndex((r) => r[0] === 0x02 && r[1] === 0x02 && r[2] === SAVE_GROUP.PERFORMANCE);
    const idxRenameWrite = allFrames.findIndex((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x04 && r[3] === 0);
    const idxRenameRead = allFrames.findIndex((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x03 && r[3] === 0);
    expect(idxCommit).toBeGreaterThanOrEqual(0);
    expect(idxRenameWrite).toBeGreaterThan(idxCommit);
    expect(idxRenameRead).toBeGreaterThan(idxRenameWrite);

    // Each job settled at most once
    expect(drop10).not.toHaveBeenCalled();
    expect(dropBad).toHaveBeenCalledTimes(1);
    expect(device.profileNames[0]).toBe('AfterEdit');
    expect(sync.busy()).toBe(false);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
  });

  it('RG6 v6.28 (kills MW6-49, MW6-52): a timer flush queued during pre-flush waits for switchProfile, and activeProfile + readLayer0 + history.clear() finish before the edit first frame', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnableFake('g60');
    const history = useHistoryStore();
    const p10 = await tick(mock.getPerformance({ row: 1, col: 0 }));
    const rgbBefore = await tick(mock.getRgbSleep());
    const rgbNext = rgbBefore === 15 ? 20 : 15;

    history.push({ label: 'Travel 1,0', undo: () => {}, redo: () => {} });
    expect(history.canUndo).toBe(true);
    expect(device.activeProfile).toBe(0);

    // Hold the pre-switch edit so we can enqueue a timer-debounced global edit during the switch's pre-flush
    const preEditGate = deferred();
    const preEditStarted = deferred();
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async (...args) => {
      preEditStarted.resolve();
      await preEditGate.promise;
      return origSetPerf(...args);
    });

    // Hold readLayer0 inside switchProfile's tail so the timer fires while switchProfile holds the slot
    const layer0Gate = deferred();
    const layer0Started = deferred();
    const origGetKeymapRow = mock.getKeymapRow.bind(mock);
    let heldLayer0 = false;
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      if (layer === 0 && !heldLayer0) {
        heldLayer0 = true;
        layer0Started.resolve();
        await layer0Gate.promise;
      }
      return origGetKeymapRow(layer, row);
    });

    // Queue pre-switch edit and start switchProfile(1)
    sync.enqueue(makePerfJob(1, 0, p10, 1.5));
    const switchP = device.switchProfile(1);
    await tick(preEditStarted.promise);

    // Queue a global edit (rgbSleep) DURING switchProfile's pre-flush — its debounce timer will fire during the switch!
    let stateAtEditStart: { activeProfile: number; canUndo: boolean; layer0Len: number } | null = null;
    sync.enqueue(makeRgbSleepJob(rgbBefore, rgbNext, {
      onWriteStart: () => {
        stateAtEditStart = {
          activeProfile: device.activeProfile,
          canUndo: history.canUndo,
          layer0Len: device.layer0.length,
        };
      },
    }));

    // Let the pre-switch edit finish so switchProfile enters its slot and pauses in readLayer0
    preEditGate.resolve();
    await tick(layer0Started.promise);

    const beforeTimerIdx = mock.frameLog.length;
    // Advance fake timers past SYNC_DEBOUNCE_MS so the edit's timer flush fires WHILE switchProfile holds the slot!
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS + 50);
    await flushMicrotasks();

    // Edit MUST wait while switchProfile holds the slot: 0 `02 0D 00` frames sent yet (kills MW6-49!)
    expect(stateAtEditStart).toBeNull();
    expect(mock.frameLog.slice(beforeTimerIdx).some((e) => e.req[0] === 0x02 && e.req[1] === 0x0d && e.req[2] === 0x00)).toBe(false);

    // Release readLayer0 -> switchProfile finishes tail (readLayer0, activeProfile=1, history.clear()) BEFORE releasing slot
    layer0Gate.resolve();
    await tick(switchP);
    await tick(sync.waitCurrentBatch());
    await tick(mkbw.waitForFactsRead());

    // Before the edit batch sent its first frame: activeProfile === 1 and history cleared (kills MW6-52!)
    expect(stateAtEditStart).toEqual({
      activeProfile: 1,
      canUndo: false,
      layer0Len: device.keys.length,
    });

    // Verify frame order: 02 03 02 01 -> single 02 03 01 (D7/WR8b) -> 03 01 00 (readLayer0) -> 02 0D 00 (rgbSleep)
    const frames = mock.frameLog.map((e) => e.req);
    const idxSetProf = frames.findIndex((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x02 && r[3] === 1);
    const idxVerifyProf = frames.findIndex((r, idx) => idx > idxSetProf && r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x01);
    const idxFirstLayer0 = frames.findIndex((r, idx) => idx > idxSetProf && r[0] === 0x03 && r[1] === 0x01 && r[2] === 0x00);
    const idxRgbWrite = frames.findIndex((r, idx) => idx > idxSetProf && r[0] === 0x02 && r[1] === 0x0d && r[2] === 0x00);
    expect(idxSetProf).toBeGreaterThanOrEqual(0);
    expect(idxVerifyProf).toBeGreaterThan(idxSetProf);
    expect(idxFirstLayer0).toBeGreaterThan(idxVerifyProf);
    expect(idxRgbWrite).toBeGreaterThan(idxFirstLayer0);
    // Only ONE 02 03 01 between 02 03 02 and readLayer0 (D7 / WR8b — no duplicate back-to-back 02 03 01)
    const getProfBetween = frames.slice(idxSetProf + 1, idxFirstLayer0).filter((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x01);
    expect(getProfBetween).toHaveLength(1);
    expect(await tick(mock.getRgbSleep())).toBe(rgbNext);
  });

  it('RG6 v6.28: no 02 03 01 profile poll runs while switchProfile, renameProfile, or runGenericExclusive holds the slot', async () => {
    const { device, sync, mock } = await connectAndEnableFake('g60');

    // 1. Hold slot via runGenericExclusive with exclusiveActive === false (proves sync.busy() alone blocks idleForProfilePoll)
    const slotGate = deferred();
    const slotP = sync.runGenericExclusive(() => null, () => slotGate.promise);
    await flushMicrotasks();
    expect(sync.busy()).toBe(true);
    expect(device.exclusiveActive).toBe(false);

    const startSlot = mock.frameLog.length;
    await vi.advanceTimersByTimeAsync(PROFILE_POLL_MS * 3 + 100);
    await device.checkKeyboardProfile();
    expect(mock.frameLog.slice(startSlot).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x01)).toHaveLength(0);
    slotGate.resolve();
    await tick(slotP);

    // 2. Hold renameProfile mid-flight and advance timers across 3 poll periods -> 0 poll 02 03 01 frames
    const renameGate = deferred();
    const renameEntered = deferred();
    const origSetName = mock.setProfileName.bind(mock);
    vi.spyOn(mock, 'setProfileName').mockImplementationOnce(async (...args) => {
      renameEntered.resolve();
      await renameGate.promise;
      return origSetName(...args);
    });

    const renameP = device.renameProfile(0, 'QuietPoll');
    await tick(renameEntered.promise);
    const startRenamePoll = mock.frameLog.length;
    await vi.advanceTimersByTimeAsync(PROFILE_POLL_MS * 3 + 100);
    await device.checkKeyboardProfile();
    expect(mock.frameLog.slice(startRenamePoll).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x01)).toHaveLength(0);
    renameGate.resolve();
    await tick(renameP);
    expect(device.profileNames[0]).toBe('QuietPoll');
  });

  it('RG6 v6.28: disableWrites() during a rename waits for the rename to read back clean before ending the grant', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnableFake('g60');

    const renameGate = deferred();
    const renameWritten = deferred();
    const origSetName = mock.setProfileName.bind(mock);
    vi.spyOn(mock, 'setProfileName').mockImplementationOnce(async (...args) => {
      const res = await origSetName(...args);
      renameWritten.resolve();
      await renameGate.promise;
      return res;
    });

    const renameP = device.renameProfile(0, 'CleanFinish');
    await tick(renameWritten.promise);
    expect(sync.busy()).toBe(true);

    // Call disableWrites() while rename is in flight (between write and verify!)
    const disableP = mkbw.disableWrites();
    await flushMicrotasks();

    // Grant MUST stay active while rename finishes (disableWrites waits on sync.waitCurrentBatch() -> running!)
    expect(mock.hasGenericGrant).toBe(true);

    renameGate.resolve();
    await tick(Promise.all([renameP, disableP]));

    expect(device.profileNames[0]).toBe('CleanFinish');
    expect(mock.hasGenericGrant).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    // Persisted at once across replug
    const m2 = mock.replug();
    m2.setSupport('generic');
    expect(await tick(m2.getProfileName(0))).toBe('CleanFinish');
  });

  it('RG6 v6.28: flush() with nothing queued while/after a failed rename resolves (never throws the rename error)', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnableFake('g60', { quirks: { mismatchOn: '02 03 04' } });

    const renameGate = deferred();
    const renameEntered = deferred();
    const origGetName = mock.getProfileName.bind(mock);
    vi.spyOn(mock, 'getProfileName').mockImplementationOnce(async (...args) => {
      renameEntered.resolve();
      await renameGate.promise;
      return origGetName(...args);
    });

    const nameBefore = device.profileNames[0];
    const renameP = device.renameProfile(0, 'MismatchName').then(() => null, (e) => e as Error);
    await tick(renameEntered.promise);
    expect(sync.busy()).toBe(true);

    // Call flush() with NOTHING queued WHILE the failing rename holds the slot
    const flushDuringP = sync.flush();
    await flushMicrotasks();

    renameGate.resolve();

    // Rename itself rejects (board stop on mismatch), while waiting flush() resolves!
    expect(await tick(renameP)).toBeInstanceOf(Error);
    await expect(tick(flushDuringP)).resolves.toBeUndefined();
    // Another flush() right after the failed rename with nothing queued also resolves
    await expect(tick(sync.flush())).resolves.toBeUndefined();

    expect(device.profileNames[0]).toBe(nameBefore);
    expect(mkbw.boardStop).not.toBeNull();
    expect(useToast().items.value.some((t) => t.text.includes('MismatchName'))).toBe(false);
  });

  it('RG6 v6.28 & v6.29 (kills MW6-51, MW6-53): a direct second runGenericBatch rejects at once with S2F-3 text, calls each job onDrop, sends 0 frames, never calls drop(), and leaves batch state unchanged', async () => {
    const { sync, mkbw, mock } = await connectAndEnableFake('g60');
    const p10 = await tick(mock.getPerformance({ row: 1, col: 0 }));
    const p11 = await tick(mock.getPerformance({ row: 1, col: 1 }));
    const p12 = await tick(mock.getPerformance({ row: 1, col: 2 }));

    const batch1Gate = deferred();
    const batch1Entered = deferred();
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async (...args) => {
      const res = await origSetPerf(...args);
      batch1Entered.resolve();
      await batch1Gate.promise;
      return res;
    });

    const drop1 = vi.fn();
    sync.enqueue(makePerfJob(1, 0, p10, 1.5, { onDrop: drop1 }));
    const flush1P = sync.flush();
    await tick(batch1Entered.promise);

    expect(sync.state).toBe('writing');
    const snapBefore = sync.inFlightSnapshot();
    expect(snapBefore).toEqual({ inFlight: ['perf:0:1,0'], settled: [] });
    const lastErrorBefore = sync.lastError;
    const lastDetailBefore = sync.lastErrorDetail;
    const lastProblemBefore = sync.lastProblem;
    const stateBefore = sync.state;
    const toastsBefore = useToast().items.value.length;
    const frameIdxBefore = mock.frameLog.length;

    const dropA = vi.fn();
    const dropB = vi.fn();
    const jobA = makePerfJob(1, 1, p11, 1.6, { label: 'Nested A', onDrop: dropA });
    const jobB = makePerfJob(1, 2, p12, 1.7, { label: 'Nested B', onDrop: dropB });

    // Direct second runGenericBatch while batch 1 is in flight
    await expect(sync.runGenericBatch([jobA, jobB])).rejects.toThrow(tr('mkbw.contract.refused'));

    // Guard called each job's onDrop("{label}: {S2F-3 text}") itself
    expect(dropA).toHaveBeenCalledTimes(1);
    expect(dropA).toHaveBeenCalledWith(`Nested A: ${tr('mkbw.contract.refused')}`);
    expect(dropB).toHaveBeenCalledTimes(1);
    expect(dropB).toHaveBeenCalledWith(`Nested B: ${tr('mkbw.contract.refused')}`);

    // 0 frames from batch 2
    expect(mock.frameLog.length).toBe(frameIdxBefore);
    // Batch 1's inFlight, inFlightSettled, lastError, state and toasts are completely untouched (kills MW6-53!)
    expect(sync.inFlightSnapshot()).toEqual(snapBefore);
    expect(sync.lastError).toBe(lastErrorBefore);
    expect(sync.lastErrorDetail).toBe(lastDetailBefore);
    expect(sync.lastProblem).toBe(lastProblemBefore);
    expect(sync.state).toBe(stateBefore);
    expect(useToast().items.value).toHaveLength(toastsBefore);

    // Release batch 1 -> batch 1 finishes and commits cleanly as it would alone
    batch1Gate.resolve();
    await tick(flush1P);
    expect(drop1).not.toHaveBeenCalled();
    expect((await tick(mock.getPerformance({ row: 1, col: 0 }))).normalPress).toBe(1.5);
    expect((await tick(mock.getPerformance({ row: 1, col: 1 }))).normalPress).toBe(p11.normalPress);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  });

  it('RG6 v6.28: depth counter guard still trips after sync.reset() clears inFlight while first call has not unwound', async () => {
    const { sync, mock } = await connectAndEnableFake('g60');
    const p10 = await tick(mock.getPerformance({ row: 1, col: 0 }));
    const p11 = await tick(mock.getPerformance({ row: 1, col: 1 }));

    const gate = deferred();
    const entered = deferred();
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await gate.promise;
      return origSetPerf(...args);
    });

    const b1 = sync.runGenericBatch([makePerfJob(1, 0, p10, 1.5)]);
    await tick(entered.promise);

    // reset() clears inFlight, yet batch 1 is still on the stack (genericBatchDepth === 1)
    sync.reset();
    expect(sync.inFlightSnapshot().inFlight).toEqual([]);

    const frameIdx = mock.frameLog.length;
    const dropNested = vi.fn();
    await expect(sync.runGenericBatch([makePerfJob(1, 1, p11, 1.6, { onDrop: dropNested })]))
      .rejects.toThrow(tr('mkbw.contract.refused'));
    expect(dropNested).toHaveBeenCalledWith(`Travel 1,1: ${tr('mkbw.contract.refused')}`);
    expect(mock.frameLog.length).toBe(frameIdx);

    gate.resolve();
    await tick(b1);
  });

  it('RG6 v6.28 & v6.29 (kills MW6-50): runGenericExclusive checks gate AFTER waiting on running, and switch/rename ask enqueueRefusal() both before pre-flush and after the wait', async () => {
    const { device, sync, mock } = await connectAndEnableFake('g60');
    const p10 = await tick(mock.getPerformance({ row: 1, col: 0 }));

    // 1. Direct runGenericExclusive: gate passes before wait, flips to refusal DURING wait -> refused after wait (kills MW6-50!)
    const h1Gate = deferred();
    const h1P = sync.runGenericExclusive(() => null, () => h1Gate.promise);
    await flushMicrotasks();

    let blocked = false;
    const fn2 = vi.fn(async () => 'ran');
    const h2P = sync.runGenericExclusive(() => (blocked ? 'blocked-after-wait' : null), fn2)
      .then(() => null, (e) => e as Error);
    await flushMicrotasks();
    blocked = true;
    h1Gate.resolve();
    await h1P;
    const h2Err = await h2P;
    expect(h2Err).toBeInstanceOf(Error);
    expect(h2Err!.message).toBe('blocked-after-wait');
    expect(fn2).not.toHaveBeenCalled();

    // 2. renameProfile with enqueueRefusal flipping DURING wait behind an edit batch -> 0 frames, rejected after wait (kills MW6-50!)
    let restoreRefusal: string | null = null;
    const origEnqueueRefusal = sync.enqueueRefusal;
    const enqueueRefusalSpy = vi.spyOn(sync, 'enqueueRefusal').mockImplementation(() => restoreRefusal ?? origEnqueueRefusal());

    const editGate = deferred();
    const editEntered = deferred();
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async (...args) => {
      editEntered.resolve();
      await editGate.promise;
      return origSetPerf(...args);
    });

    sync.enqueue(makePerfJob(1, 0, p10, 1.5));
    const editP = sync.flush();
    await tick(editEntered.promise);

    // Early check sees null; rename waits inside runGenericExclusive on editP
    const renameP = device.renameProfile(0, 'LateBlocked').then(() => null, (e) => e as Error);
    await flushMicrotasks();
    restoreRefusal = 'Restoring keyboard now';
    const beforeReleaseIdx = mock.frameLog.length;
    editGate.resolve();
    await tick(editP);
    const renameErr = await tick(renameP);
    expect(renameErr).toBeInstanceOf(Error);
    expect(renameErr!.message).toBe('Restoring keyboard now');
    expect(mock.frameLog.slice(beforeReleaseIdx).some((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x04)).toBe(false);
    expect(device.profileNames[0]).not.toBe('LateBlocked');

    // 3. switchProfile with enqueueRefusal flipping DURING its pre-flush -> refused in gate with 0 switch frames
    restoreRefusal = null;
    const p10Now = await tick(mock.getPerformance({ row: 1, col: 0 }));
    const edit2Gate = deferred();
    const edit2Entered = deferred();
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async (...args) => {
      edit2Entered.resolve();
      await edit2Gate.promise;
      return origSetPerf(...args);
    });
    sync.enqueue(makePerfJob(1, 0, p10Now, 1.6));
    const swLateP = device.switchProfile(1).then(() => null, (e) => e as Error);
    await tick(edit2Entered.promise);
    restoreRefusal = 'Restoring keyboard now';
    const beforeSwReleaseIdx = mock.frameLog.length;
    edit2Gate.resolve();
    const swLateErr = await tick(swLateP);
    expect(swLateErr).toBeInstanceOf(Error);
    expect(swLateErr!.message).toBe('Restoring keyboard now');
    expect(mock.frameLog.slice(beforeSwReleaseIdx).some((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x02)).toBe(false);
    expect(device.activeProfile).toBe(0);

    // 4. v6.29 early check BEFORE pre-flush (kills MW7-26): switchProfile & renameProfile reject IMMEDIATELY
    // while restoreRefusal is active even when a batch holds `running` (never waits out the batch)
    const holdGate = deferred();
    const holdSlotP = sync.runGenericExclusive(() => null, () => holdGate.promise);
    await flushMicrotasks();
    const swStart = mock.frameLog.length;
    // Reviewer G-C2a-5: both must already have rejected while the holder still runs, so a mutant without the early
    // check fails this assertion instead of hanging into the test timeout.
    const outcomeOf = (p: Promise<unknown>) => p.then(() => 'resolved', (e: unknown) => (e as Error).message);
    const swEarly = outcomeOf(device.switchProfile(1));
    const rnEarly = outcomeOf(device.renameProfile(0, 'EarlyBlocked'));
    await flushMicrotasks();
    expect(await Promise.race([swEarly, Promise.resolve('pending')])).toBe('Restoring keyboard now');
    expect(await Promise.race([rnEarly, Promise.resolve('pending')])).toBe('Restoring keyboard now');
    expect(mock.frameLog.length).toBe(swStart);
    expect(device.activeProfile).toBe(0);
    holdGate.resolve();
    await holdSlotP;
    await tick(Promise.all([swEarly, rnEarly]));

    enqueueRefusalSpy.mockRestore();
  });

  it('RG6 v6.29 (kills MW6-54): a stale holder (runGenericExclusive or flush) whose slot another took after reset() clears nothing', async () => {
    const { sync, mock } = await connectAndEnableFake('g60');
    const p10 = await tick(mock.getPerformance({ row: 1, col: 0 }));
    const rgbBefore = await tick(mock.getRgbSleep());

    // Part A: stale runGenericExclusive holder A after reset() must NOT clear holder B's slot
    const gateA = deferred();
    const holderA = sync.runGenericExclusive(() => null, () => gateA.promise);
    await flushMicrotasks();
    expect(sync.busy()).toBe(true);

    sync.reset();
    expect(sync.busy()).toBe(false);

    const gateB = deferred();
    const holderB = sync.runGenericExclusive(() => null, () => gateB.promise);
    await flushMicrotasks();
    expect(sync.busy()).toBe(true);

    // Queue an edit and start flush() — must wait on holder B
    const writeStarted = vi.fn();
    sync.enqueue(makeRgbSleepJob(rgbBefore, rgbBefore === 15 ? 20 : 15, { onWriteStart: writeStarted }));
    const waitingFlush = sync.flush();
    await flushMicrotasks();

    // Unwind stale holder A: its finally MUST NOT clear holder B's slot (kills MW6-54 in runGenericExclusive!)
    gateA.resolve();
    await holderA;
    await flushMicrotasks();

    expect(sync.busy()).toBe(true);
    expect(writeStarted).not.toHaveBeenCalled();

    // Even a brand new flush() call now must STILL see busy === true and wait on holder B!
    let secondFlushSettled = false;
    const secondFlush = sync.flush().then(() => { secondFlushSettled = true; });
    await flushMicrotasks();
    expect(secondFlushSettled).toBe(false);
    expect(writeStarted).not.toHaveBeenCalled();

    // Now release holder B -> waiting flushes finish cleanly
    gateB.resolve();
    await tick(Promise.all([holderB, waitingFlush, secondFlush]));
    expect(writeStarted).toHaveBeenCalledTimes(1);
    expect(sync.busy()).toBe(false);

    // Part B: stale flush() holder after reset() must NOT clear a subsequent runGenericExclusive holder's slot
    const flushGate = deferred();
    const flushEntered = deferred();
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async (...args) => {
      flushEntered.resolve();
      await flushGate.promise;
      return origSetPerf(...args);
    });

    sync.enqueue(makePerfJob(1, 0, p10, 1.5));
    const staleFlush = sync.flush().catch(() => undefined);
    await tick(flushEntered.promise);
    expect(sync.busy()).toBe(true);

    sync.reset();
    expect(sync.busy()).toBe(false);

    const gateC = deferred();
    const holderC = sync.runGenericExclusive(() => null, () => gateC.promise);
    await flushMicrotasks();
    expect(sync.busy()).toBe(true);

    // Unwind stale flush(): its finally MUST NOT clear holder C's slot (kills MW6-54 in flush()!)
    flushGate.resolve();
    await tick(staleFlush);
    await flushMicrotasks();
    expect(sync.busy()).toBe(true);

    gateC.resolve();
    await holderC;
    expect(sync.busy()).toBe(false);
  });

  it('RG6 v6.29 (kills MW6-52): an old-profile edit queued during a switch is dropped with sync.otherProfile and 0 frames', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnableFake('g60');
    const p10 = await tick(mock.getPerformance({ row: 1, col: 0 }));

    // Hold switchProfile(1) inside readLayer0 while it holds the slot
    const layer0Gate = deferred();
    const layer0Started = deferred();
    const origGetKeymapRow = mock.getKeymapRow.bind(mock);
    let heldOnce = false;
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      if (layer === 0 && !heldOnce) {
        heldOnce = true;
        layer0Started.resolve();
        await layer0Gate.promise;
      }
      return origGetKeymapRow(layer, row);
    });

    const switchP = device.switchProfile(1);
    await tick(layer0Started.promise);
    expect(sync.busy()).toBe(true);

    // Queue an edit tagged for old profile 0 while switchProfile(1) holds the slot
    const droppedSpy = vi.fn();
    sync.enqueue(makePerfJob(1, 0, p10, 1.5, { profile: 0, label: 'Old travel', onDrop: droppedSpy }));

    // Trigger its debounce timer while switchProfile(1) still holds the slot
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS + 50);
    await flushMicrotasks();
    expect(droppedSpy).not.toHaveBeenCalled();

    const beforeReleaseIdx = mock.frameLog.length;
    layer0Gate.resolve();
    await tick(switchP);
    await tick(sync.waitCurrentBatch());
    await tick(mkbw.waitForFactsRead());

    expect(device.activeProfile).toBe(1);
    expect(droppedSpy).toHaveBeenCalledTimes(1);
    expect(droppedSpy).toHaveBeenCalledWith(`Old travel: ${tr('sync.otherProfile')}`);
    expect(useToast().items.value.some((t) => t.text.includes(tr('sync.otherProfile')))).toBe(true);

    // 0 write/commit frames sent for the old-profile edit
    const afterFrames = mock.frameLog.slice(beforeReleaseIdx).map((e) => e.req);
    expect(afterFrames.some((r) => isWriteCommand(r))).toBe(false);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
  });

  it('RG6 v6.29 (kills MW7-25 / flush checks holds before running): flush() waits in a loop on running BEFORE applying the hold rule, and never starts a batch under a hold', async () => {
    const { sync, mock } = await connectAndEnableFake('g60');
    const rgbBefore = await tick(mock.getRgbSleep());

    // 1. Nothing queued, hold active, slot held -> flush() MUST wait until slot finishes (kills holds-before-running!)
    const slotGate = deferred();
    const slotP = sync.runGenericExclusive(() => null, () => slotGate.promise);
    await flushMicrotasks();

    const releaseHold = sync.hold();
    let emptyFlushDone = false;
    const emptyFlushP = sync.flush().then(() => { emptyFlushDone = true; });
    await flushMicrotasks();
    expect(emptyFlushDone).toBe(false);

    slotGate.resolve();
    await Promise.all([slotP, emptyFlushP]);
    expect(emptyFlushDone).toBe(true);

    // 2. Edit queued, hold still active, slot held -> flush() waits for slot, then throws sync.held and sends 0 frames
    const slot2Gate = deferred();
    const slot2P = sync.runGenericExclusive(() => null, () => slot2Gate.promise);
    await flushMicrotasks();

    const startIdx = mock.frameLog.length;
    sync.enqueue(makeRgbSleepJob(rgbBefore, rgbBefore === 15 ? 20 : 15));
    let queuedFlushErr: unknown = null;
    const queuedFlushP = sync.flush().catch((e) => { queuedFlushErr = e; });
    await flushMicrotasks();
    expect(queuedFlushErr).toBeNull();

    slot2Gate.resolve();
    await Promise.all([slot2P, queuedFlushP]);
    expect(queuedFlushErr).toBeInstanceOf(Error);
    expect((queuedFlushErr as Error).message).toBe(tr('sync.held'));
    expect(mock.frameLog.length).toBe(startIdx);

    sync.dropQueued('cleanup');
    releaseHold();
  });

  it('S1-2 / WR8b: profileChangedOnKeyboard reads 02 03 01 before readLayer0 on generic', async () => {
    const { device, mkbw, mock } = await connectAndEnableFake('g60');
    mock.setHardwareProfile(1);
    const startIdx = mock.frameLog.length;
    await tick(device.profileChangedOnKeyboard(1, 0, 0));
    await tick(mkbw.waitForFactsRead());

    const frames = mock.frameLog.slice(startIdx).map((e) => e.req);
    const idxGetProf = frames.findIndex((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x01);
    const idxLayer0 = frames.findIndex((r) => r[0] === 0x03 && r[1] === 0x01 && r[2] === 0x00);
    expect(idxGetProf).toBeGreaterThanOrEqual(0);
    expect(idxLayer0).toBeGreaterThan(idxGetProf);
    expect(device.activeProfile).toBe(1);
  });

  it('RG6 v6.28: enqueueRefusal hook wired through setGenericHooks is read by sync.enqueueRefusal()', () => {
    const sync = useSyncStore();
    let msg: string | null = null;
    const hooks: GenericBatchHooks = { enqueueRefusal: () => msg };
    sync.setGenericHooks(hooks);
    expect(sync.enqueueRefusal()).toBeNull();
    msg = 'restoring';
    expect(sync.enqueueRefusal()).toBe('restoring');
  });

  it('RG6 v6.29 (V28-2, kills flush single wait): a quiet flush waiting behind a slot holder also waits for the edit batch that takes the slot next', async () => {
    const { sync, mock } = await connectAndEnableFake('g60');
    const p10 = await tick(mock.getPerformance({ row: 1, col: 0 }));
    const next10: Performance = { ...p10, normalPress: 1.5, normalRelease: 1.5 };

    // Hold generic writer A open on the slot
    const gateA = deferred();
    const holderA = sync.runGenericExclusive(() => null, () => gateA.promise);
    await flushMicrotasks();
    expect(sync.busy()).toBe(true);

    // Enqueue a real edit job whose write awaits a second deferred, then queue p1 (flush with edit) and p2 (quiet flush)
    const editEntered = deferred();
    const editGate = deferred();
    sync.enqueue({
      key: 'perf:0:1,0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel 1,0',
      targets: [{ target: 'perf:1,0', before: p10 }],
      write: async (t) => {
        editEntered.resolve();
        await editGate.promise;
        await t.setPerformance({ row: 1, col: 0 }, next10);
      },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next10),
    });

    const p1 = sync.flush();
    let p2Settled = false;
    const p2 = sync.flush().then(() => { p2Settled = true; });
    await flushMicrotasks();
    expect(p2Settled).toBe(false);

    // Release A -> p1 resumes first, synchronously starts the edit batch; p2 MUST loop and wait on the edit batch too!
    gateA.resolve();
    await tick(editEntered.promise);
    await flushMicrotasks();

    expect(sync.busy()).toBe(true);
    expect(p2Settled).toBe(false);

    // Release the edit write -> both p1 and p2 resolve, edit was written & verified, slot is clear
    editGate.resolve();
    await tick(Promise.all([holderA, p1, p2]));

    expect(p2Settled).toBe(true);
    expect((await tick(mock.getPerformance({ row: 1, col: 0 }))).normalPress).toBe(1.5);
    expect(sync.busy()).toBe(false);
    expect(sync.state).toBe('saved');
    expect(sync.inFlightSnapshot()).toEqual({ inFlight: [], settled: ['perf:0:1,0'] });
  });

  it('RG1 item 4 (MW1-2, kills rename gate no canWrite): rename with writes off and an unread name refuses with the writes-off reason, not the name reason, 0 frames', async () => {
    vi.useFakeTimers();
    const settle50 = <T>(p: Promise<T>) => advanceUntilSettled(p, { stepMs: 50, maxSteps: 600 });

    // 1. Writes turned off ("Tắt ghi") + unread profile 1 name (missing 02 03 03 01) -> refuses with writesOff, NOT profileNameMissing
    {
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await settle50(device.connectGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 03 03 01' } }));
      const mock = device.transport as GenericMockTransport;
      await settle50(mkbw.takeOptInBackup());
      expect(mkbw.enableWrites().ok).toBe(true);
      expect(mkbw.featureChecks.profileName.ok).toBe(true);
      expect(mkbw.canWriteProfileName(0)).toBe(true);
      expect(mkbw.canWriteProfileName(1)).toBe(false);

      await settle50(mkbw.disableWrites());
      expect(mkbw.writesActive).toBe(false);
      expect(device.canWrite('profileName')).toBe(false);

      const expectedReason = mkbw.refusalReason('profileName');
      expect(expectedReason).toBe(tr('mkbw.refusal.writesOff'));
      const namesBefore = [...device.profileNames];
      const startIdx = mock.frameLog.length;

      let err: unknown;
      try { await device.renameProfile(1, 'New'); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(expectedReason);
      expect((err as Error).message).not.toContain(tr('mkbw.feat.profileNameMissing'));
      expect(mock.frameLog.length).toBe(startIdx);
      expect(device.profileNames).toEqual(namesBefore);
      expect(mkbw.journal).toHaveLength(0);

      await settle50(device.disconnect({ flush: false }));
    }

    // 2. Session stop (1st write timeout) + unread profile 1 name -> refuses with sessionStopped, NOT profileNameMissing
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();

      const device = useDeviceStore();
      const sync = useSyncStore();
      const mkbw = useMkbwStore();
      await settle50(device.connectGenericMock('g60', {
        latencyMs: 0,
        quirks: { missing: '02 03 03 01', timeoutWriteOn: '02 0d 00' },
      }));
      const mock = device.transport as GenericMockTransport;
      await settle50(mkbw.takeOptInBackup());
      expect(mkbw.enableWrites().ok).toBe(true);
      expect(mkbw.canWriteProfileName(1)).toBe(false);

      const rgbBefore = await settle50(mock.getRgbSleep());
      sync.enqueue(makeRgbSleepJob(rgbBefore, rgbBefore === 15 ? 20 : 15));
      await settle50(sync.flush().catch(() => undefined));
      expect(mkbw.sessionStop).not.toBeNull();
      expect(device.canWrite('profileName')).toBe(false);

      const expectedReason = mkbw.refusalReason('profileName');
      expect(expectedReason).toBe(tr('mkbw.refusal.sessionStopped'));
      const namesBefore = [...device.profileNames];
      const journalLenBefore = mkbw.journal.length;
      const startIdx = mock.frameLog.length;

      let err: unknown;
      try { await device.renameProfile(1, 'NewAfterStop'); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(expectedReason);
      expect((err as Error).message).not.toContain(tr('mkbw.feat.profileNameMissing'));
      expect(mock.frameLog.length).toBe(startIdx);
      expect(device.profileNames).toEqual(namesBefore);
      expect(mkbw.journal).toHaveLength(journalLenBefore);
    }
  });
});
