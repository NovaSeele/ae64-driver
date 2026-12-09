// MKB-W step 2 Phase C2b — History F15 (locked during stops, MW15-1), Settings WR6 (rgbSleep atOnce job + boardValue),
// F4 / stop toasts without dead actions (MW6-59), V-C2A-1 / V30-1 generic switchProfile & profileChangedOnKeyboard with
// failing layer0 read (MW6-56, MW6-57, MW6-60), V30-3 / V31-1 one-failure-one-toast through real callers (MW6-61, MW6-62,
// MW6-64), V30-4 storedProfileName + rename verify (MW6-63), and complete MKB-W i18n keys.
// Covers DESIGN v6.29–v6.31 §14.2–§14.16 and §16.3 F15 / RG6 v6.30–v6.31.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, MockTransport, SAVE_GROUP, TransportTimeoutError } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, Performance } from '../src/protocol';
import { WritesDeniedError } from '../src/protocol/client';
import { decodeProfileName, encodeProfileName, storedProfileName } from '../src/protocol/codec';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { mkbwVi } from '../src/i18n/mkbw';
import { mkbwEn } from '../src/i18n/en/mkbw';
import { t as tr, vi as viAll } from '../src/i18n/vi';
import { en as enAll } from '../src/i18n/en';
import { useToast } from '../src/components/ui/toast';
import ProfileSelect from '../src/components/shell/ProfileSelect.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import ProfileCard from '../src/components/profiles/ProfileCard.vue';
import { dksHostEligible } from '../src/stores/advanced';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { isReported, PermanentSyncError, ReportedError, useSyncStore } from '../src/stores/sync';
import type { BatchOutcome, GenericBatchHooks, GenericJobTarget, SyncJob } from '../src/stores/sync';
import { deniedText } from '../src/lib/deniedText';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { createPiniaTracker } from './helpers/stopProfilePoll';

const pinias = createPiniaTracker();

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

/** v6.48 (MW6-59): a stop toast carries "Cách khôi phục", which opens Settings at the write card. */
async function expectRecoveryAction(toast: { action?: { label: string; run: () => void } }): Promise<void> {
  expect(toast.action?.label).toBe(tr('mkbw.stop.howToRecover'));
  const { router } = await import('../src/router');
  const push = vi.spyOn(router, 'push').mockResolvedValue(undefined);
  try {
    toast.action!.run();
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith({ path: '/settings', query: { card: 'write' } }));
  } finally {
    push.mockRestore();
  }
}

function settle<T>(p: Promise<T>): Promise<T> {
  return vi.isFakeTimers() ? advanceUntilSettled(p, { stepMs: 50 }) : p;
}

/**
 * Hide the page so the idle profile poll reads nothing (device.ts idleForProfilePoll); returns the function that shows
 * it again. For tests that count every frame or check state right after an action while fake time advances, which at
 * a short PROFILE_POLL_MS (the 40 ms stress copy) lets the poll run inside the test.
 */
function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function resolveTargets(targets: SyncJob['targets']): readonly GenericJobTarget[] | undefined {
  return typeof targets === 'function' ? targets() : targets;
}

async function connectAndEnable(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions = { latencyMs: 0 },
) {
  vi.useFakeTimers();
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const history = useHistoryStore();
  const settings = useSettingsStore();
  await settle(device.connectGenericMock(name, { latencyMs: 0, ...opts }));
  const mock = device.transport as GenericMockTransport;
  await settle(mkbw.takeOptInBackup());
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, sync, mkbw, history, settings, mock };
}

function makePerfJob(
  row: number,
  col: number,
  before: Performance,
  nextPressMm: number,
  opts: { profile?: number; verify?: SyncJob['verify']; onDrop?: (reason: string) => void } = {},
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
    write: async (t) => { await t.setPerformance({ row, col }, next); },
    verify: opts.verify ?? (async (t) => perfRecordEqual(await t.getPerformance({ row, col }), next)),
    ...(opts.onDrop ? { onDrop: opts.onDrop } : {}),
  };
}

const mountedWrappers: VueWrapper[] = [];

beforeEach(() => {
  installLocks();
  clearToasts();
  document.body.innerHTML = '';
  pinias.freshPinia();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  while (mountedWrappers.length) mountedWrappers.pop()?.unmount();
  await pinias.disconnectAll();
  vi.useRealTimers();
  removeLocks();
  clearToasts();
  vi.restoreAllMocks();
  localStorage.clear();
  setLocale('vi');
});

// ========================================================================= 1. History F15 (MW15-1)

describe('history F15 on generic (DESIGN §14.14, §16.3 F15, MW15-1)', () => {
  it('undo and redo run through runGenericBatch normally, then lock during a board stop with 0 frames and F15 toast', async () => {
    const { sync, mkbw, history, settings, mock } = await connectAndEnable('g60');
    await settle(settings.load());
    const initial = settings.rgbSleep;
    const v1 = initial === 15 ? 20 : 15;
    const v2 = 30;
    const v3 = 45;

    // Two edits, then undo once so both undoStack and redoStack hold an entry.
    settings.setRgbSleep(v1);
    await settle(sync.flush());
    settings.setRgbSleep(v2);
    await settle(sync.flush());

    expect(history.locked()).toBe(false);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);

    const beforeUndoFrames = mock.frameLog.length;
    history.undo();
    await settle(sync.flush());
    const undoFrames = mock.frameLog.slice(beforeUndoFrames);
    expect(undoFrames.some((f) => f.req[0] === 0x02 && f.req[1] === 0x0d && f.req[2] === 0x00)).toBe(true);
    expect(undoFrames.some((f) => f.req[0] === 0x02 && f.req[1] === 0x0d && f.req[2] === 0x01)).toBe(true);
    expect(undoFrames.some((f) => f.req[0] === 0x02 && f.req[1] === 0x02)).toBe(false);
    expect(await settle(mock.getRgbSleep())).toBe(v1);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(true);

    // Trigger a real board stop (mismatch on an rgbSleep edit).
    const baseGet = mock.getRgbSleep.bind(mock);
    const mismatchSpy = vi.spyOn(mock, 'getRgbSleep').mockImplementationOnce(async () => {
      await baseGet();
      return 99;
    });
    settings.setRgbSleep(v3);
    await expect(settle(sync.flush())).rejects.toThrow();
    mismatchSpy.mockRestore();

    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    // Push a redo entry is not needed — let's keep a separate redo test right after verifying board-stop lock.
    // Note: setRgbSleep(v3) cleared redoStack; test both undo() during board stop AND redo() via a second stopped entry.
    expect(history.locked()).toBe(true);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);

    clearToasts();
    const frameStart = mock.frameLog.length;
    const sleepAfterStop = settings.rgbSleep;
    const removeShortcuts = history.installShortcuts(window);
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true }));
    } finally {
      removeShortcuts();
    }
    expect(mock.frameLog.slice(frameStart)).toEqual([]);
    expect(sync.pendingCount()).toBe(0);
    expect(settings.rgbSleep).toBe(sleepAfterStop);
    expect(useToast().items.value.at(-1)?.text).toBe('Đã dừng ghi; hoàn tác cũng là một lần ghi nên tạm khoá.');

    // Verify en locale toast on redo() too.
    setLocale('en');
    clearToasts();
    history.redo();
    expect(mock.frameLog.slice(frameStart)).toEqual([]);
    expect(sync.pendingCount()).toBe(0);
    expect(useToast().items.value.at(-1)?.text).toBe('Writes are stopped; undo writes too, so it is locked.');
  });

  it('locks both undo and redo with non-empty stacks during a session stop (timeout), preserving both stacks', async () => {
    const { sync, mkbw, history, settings, mock } = await connectAndEnable('g60', {
      quirks: { timeoutWriteOn: '04 02' },
    });
    await settle(settings.load());

    // Build non-empty undo and redo stacks with spies so any leak into undo/redo is immediately caught.
    const spyUndo = vi.fn();
    const spyRedo = vi.fn();
    history.push({ label: 'step 1', undo: spyUndo, redo: spyRedo });
    history.push({ label: 'step 2', undo: spyUndo, redo: spyRedo });
    history.undo();
    expect(spyUndo).toHaveBeenCalledTimes(1);
    spyUndo.mockClear();
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(true);

    // Trigger a 1st-timeout session stop via a direct generic perf job (without pushing to history, so redoStack stays non-empty!).
    const perf0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5));
    await expect(settle(sync.flush())).rejects.toThrow();

    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(history.locked()).toBe(true);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);

    clearToasts();
    const start = mock.frameLog.length;
    history.undo();
    expect(spyUndo).not.toHaveBeenCalled();
    expect(mock.frameLog.slice(start)).toEqual([]);
    expect(sync.pendingCount()).toBe(0);
    expect(useToast().items.value.at(-1)?.text).toBe(tr('mkbw.history.locked'));

    clearToasts();
    history.redo();
    expect(spyRedo).not.toHaveBeenCalled();
    expect(mock.frameLog.slice(start)).toEqual([]);
    expect(sync.pendingCount()).toBe(0);
    expect(useToast().items.value.at(-1)?.text).toBe(tr('mkbw.history.locked'));

    // Suppressing history (draft open) stays silent as before (does not emit the stop toast).
    clearToasts();
    const release = history.suspend();
    try {
      history.undo();
      expect(useToast().items.value).toEqual([]);
    } finally {
      release();
    }
  });

  it('does not lock history when writes are merely turned off (no stop), and keeps AE64 history unchanged', async () => {
    const { mkbw, history } = await connectAndEnable('g60');
    const spyUndo = vi.fn();
    history.push({ label: 'edit', undo: spyUndo, redo: vi.fn() });
    await settle(mkbw.disableWrites());
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(history.locked()).toBe(false);
    expect(history.canUndo).toBe(true);
    history.undo();
    expect(spyUndo).toHaveBeenCalledTimes(1);

    // AE64 path unchanged.
    vi.useRealTimers();
    pinias.freshPinia();
    const dev = useDeviceStore();
    await dev.connectDemo();
    const aeHistory = useHistoryStore();
    let v = 0;
    aeHistory.push({ label: 'ae64', undo: () => { v = 1; }, redo: () => { v = 2; } });
    expect(aeHistory.locked()).toBe(false);
    expect(aeHistory.canUndo).toBe(true);
    aeHistory.undo();
    expect(v).toBe(1);
    expect(aeHistory.canRedo).toBe(true);
    aeHistory.redo();
    expect(v).toBe(2);
    expect(useToast().items.value.some((it) => it.text === tr('mkbw.history.locked'))).toBe(false);
  });
});

// ========================================================================= 2. Settings WR6 (rgbSleep)

describe('settings WR6 rgbSleep on generic (DESIGN §14.6 WR6, §14.13)', () => {
  it('enqueues rgbSleep with kind, atOnce: true and targets[{ rgbSleep, before: boardValue }], sends 02 0D 00 + 02 0D 01 with 0 commits, and updates boardValue', async () => {
    const { sync, mkbw, settings, history, mock } = await connectAndEnable('g60');
    const initial = await settle(mock.getRgbSleep());
    await settle(settings.load());
    expect(settings.loaded).toBe(true);
    expect(settings.answered.rgbSleep).toBe(true);
    expect(settings.rgbSleep).toBe(initial);

    const enqueueSpy = vi.spyOn(sync, 'enqueue');
    const next1 = initial === 25 ? 35 : 25;
    settings.setRgbSleep(next1);

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    const job1 = enqueueSpy.mock.calls[0][0];
    expect(job1.kind).toBe('rgbSleep');
    expect(job1.atOnce).toBe(true);
    expect(job1.group).toBeUndefined();
    expect(resolveTargets(job1.targets)).toEqual([{ target: 'rgbSleep', before: initial }]);

    const start1 = mock.frameLog.length;
    await settle(sync.flush());
    const sent1 = mock.frameLog.slice(start1).map((e) => Array.from(e.req));

    // Exact WR6 sequence: write 02 0D 00, read-back 02 0D 01, ZERO 02 02 commits.
    const writeIdx = sent1.findIndex((r) => r[0] === 0x02 && r[1] === 0x0d && r[2] === 0x00 && r[3] === next1 && r[4] === 0x00);
    const readIdx = sent1.findIndex((r, idx) => idx > writeIdx && r[0] === 0x02 && r[1] === 0x0d && r[2] === 0x01);
    expect(writeIdx).toBeGreaterThanOrEqual(0);
    expect(readIdx).toBeGreaterThan(writeIdx);
    expect(sent1.filter((r) => r[0] === 0x02 && r[1] === 0x02)).toEqual([]);
    expect(await settle(mock.getRgbSleep())).toBe(next1);
    expect(settings.rgbSleep).toBe(next1);
    expect(mkbw.journal).toEqual([]);

    // Second edit: boardValue was updated by verify, so next `before` is next1 (not initial).
    const next2 = 40;
    settings.setRgbSleep(next2);
    const job2 = enqueueSpy.mock.calls[1][0];
    expect(job2.kind).toBe('rgbSleep');
    expect(job2.atOnce).toBe(true);
    expect(resolveTargets(job2.targets)).toEqual([{ target: 'rgbSleep', before: next1 }]);
    await settle(sync.flush());
    expect(await settle(mock.getRgbSleep())).toBe(next2);

    // Undo uses the latest boardValue (next2) as `before` and writes next1 back with no 02 02.
    const startUndo = mock.frameLog.length;
    history.undo();
    const undoJob = enqueueSpy.mock.calls[2][0];
    expect(undoJob.kind).toBe('rgbSleep');
    expect(undoJob.atOnce).toBe(true);
    expect(resolveTargets(undoJob.targets)).toEqual([{ target: 'rgbSleep', before: next2 }]);
    await settle(sync.flush());
    expect(mock.frameLog.slice(startUndo).some((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toBe(false);
    expect(await settle(mock.getRgbSleep())).toBe(next1);
  });

  it('records an atOnce differs entry with the true boardValue before on mismatch, and restores boardValue on pre-write drop', async () => {
    const { sync, mkbw, settings, mock } = await connectAndEnable('g60');
    const initial = await settle(mock.getRgbSleep());
    await settle(settings.load());

    // First verify pre-write drop restores boardValue read at load() (not leaving loaded=false).
    await settle(mkbw.disableWrites());
    const vBlocked = initial === 15 ? 20 : 15;
    settings.setRgbSleep(vBlocked);
    expect(settings.rgbSleep).toBe(vBlocked);
    await expect(settle(sync.flush())).rejects.toThrow();
    expect(settings.rgbSleep).toBe(initial);
    expect(settings.loaded).toBe(true);

    // Re-enable writes, succeed once to move boardValue to v1, then mismatch on v2.
    await settle(mkbw.takeOptInBackup());
    expect(mkbw.enableWrites().ok).toBe(true);
    const v1 = initial === 15 ? 20 : 15;
    const v2 = 45;
    settings.setRgbSleep(v1);
    await settle(sync.flush());
    expect(await settle(mock.getRgbSleep())).toBe(v1);

    const origGet = mock.getRgbSleep.bind(mock);
    const spy = vi.spyOn(mock, 'getRgbSleep').mockImplementationOnce(async () => {
      await origGet();
      return 77;
    });
    settings.setRgbSleep(v2);
    await expect(settle(sync.flush())).rejects.toThrow();
    spy.mockRestore();

    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.boardStop!.job.kind).toBe('rgbSleep');
    expect(mkbw.boardStop!.job.targets).toEqual([{ target: 'rgbSleep', before: v1 }]);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0]).toMatchObject({
      kind: 'rgbSleep',
      applied: 'atOnce',
      profile: null,
      state: 'differs',
      targets: [{ target: 'rgbSleep', before: v1 }],
    });
  });

  it('computes fresh boardValue when a second rgbSleep edit is queued while the first batch is in flight', async () => {
    const { sync, mkbw, settings, mock } = await connectAndEnable('g60');
    const initial = await settle(mock.getRgbSleep());
    await settle(settings.load());
    const v1 = initial === 15 ? 20 : 15;
    const v2 = 55;

    const gate = deferred<void>();
    const entered = deferred<void>();
    const origSet = mock.setRgbSleep.bind(mock);
    vi.spyOn(mock, 'setRgbSleep').mockImplementationOnce(async (mins: number) => {
      entered.resolve();
      await gate.promise;
      return origSet(mins);
    });

    settings.setRgbSleep(v1);
    const p1 = sync.flush();
    await settle(entered.promise);

    // Enqueue v2 while batch 1 is mid-flight; boardValue is still `initial` at enqueue time.
    settings.setRgbSleep(v2);
    gate.resolve();
    await settle(p1);
    expect(await settle(mock.getRgbSleep())).toBe(v1);

    // Now force batch 2 to mismatch so its journal/stop record exposes the `before` evaluated at batch 2 start.
    const origGet = mock.getRgbSleep.bind(mock);
    vi.spyOn(mock, 'getRgbSleep').mockImplementationOnce(async () => {
      await origGet();
      return 88;
    });
    await expect(settle(sync.flush())).rejects.toThrow();
    expect(mkbw.boardStop?.job.targets).toEqual([{ target: 'rgbSleep', before: v1 }]);
  });

  it('two quick edits before any write: the second job\'s before is the keyboard\'s value, not the first edit\'s unsaved one (WR6 before from boardValue)', async () => {
    const { sync, mkbw, settings, mock } = await connectAndEnable('g60');
    const initial = await settle(mock.getRgbSleep());
    await settle(settings.load());
    const v1 = initial === 15 ? 20 : 15;
    const v2 = 50;
    const enqueueSpy = vi.spyOn(sync, 'enqueue');

    settings.setRgbSleep(v1);
    settings.setRgbSleep(v2);
    expect(settings.rgbSleep).toBe(v2);
    const job2 = enqueueSpy.mock.calls[1][0];
    expect(resolveTargets(job2.targets)).toEqual([{ target: 'rgbSleep', before: initial }]);

    // The read-back disagrees, so the stop and the journal show the `before` the batch used.
    const origGet = mock.getRgbSleep.bind(mock);
    vi.spyOn(mock, 'getRgbSleep').mockImplementationOnce(async () => {
      await origGet();
      return 66;
    });
    await expect(settle(sync.flush())).rejects.toThrow();
    expect(mkbw.boardStop?.job.targets).toEqual([{ target: 'rgbSleep', before: initial }]);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0]).toMatchObject({ kind: 'rgbSleep', targets: [{ target: 'rgbSleep', before: initial }] });
  });

  it('AE64 invariance: RGB sleep edit omits generic job fields and sends identical frames (02 0D 00 then 02 0D 01, no 02 02)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const settings = useSettingsStore();
    await device.connectDemo();
    const mock = device.transport as MockTransport;
    await settings.load();

    const enqueueSpy = vi.spyOn(sync, 'enqueue');
    const out: number[][] = [];
    mock.onPacket((e) => { if (e.dir === 'out') out.push(Array.from(e.bytes)); });

    settings.setRgbSleep(20);
    const job = enqueueSpy.mock.calls[0][0];
    expect(job.kind).toBeUndefined();
    expect(job.atOnce).toBeUndefined();
    expect(job.targets).toBeUndefined();

    await sync.flush();
    expect(out.map((b) => b.slice(0, 5))).toEqual([
      [0x02, 0x0d, 0x00, 20, 0],
      [0x02, 0x0d, 0x01, 0, 0],
    ]);
    expect(await settle(mock.getRgbSleep())).toBe(20);
  });
});

// ========================================================================= 3. F4 handling in device.ts

describe('F4 handling in device.ts & the stop toast recovery action (DESIGN §14.10, §14.11, v6.30 MW6-59, v6.48)', () => {
  it('generic step-4 F4 emits assertive error toast with §14.10 text and the recovery action, follows profile, clears history, reads 02 03 01 before layer0, and reloads pages', async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    expect(device.activeProfile).toBe(0);
    history.push({ label: 'old', undo: vi.fn(), redo: vi.fn() });
    const listener = vi.fn();
    const off = device.onProfileChanged(listener);

    try {
      const perf0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
      const nextPress = perf0.normalPress === 1.5 ? 2.0 : 1.5;
      const start = mock.frameLog.length;
      sync.enqueue(makePerfJob(1, 0, perf0, nextPress, {
        verify: async (t) => {
          const ok = perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...perf0, normalPress: nextPress, normalRelease: nextPress });
          // Keyboard switches to profile 2 after read-back, before step 4's 02 03 01.
          mock.setHardwareProfile(2);
          return ok;
        },
      }));

      await expect(settle(sync.flush())).rejects.toThrow(tr('mkbw.stop.f4Toast', { n: 3 }));

      expect(mkbw.sessionStop?.kind).toBe('f4');
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.journal).toHaveLength(1);
      expect(mkbw.journal[0].state).toBe('stray');
      expect(device.activeProfile).toBe(2);
      expect(history.undoLabel).toBeNull();
      expect(history.canUndo).toBe(false);
      expect(listener).toHaveBeenCalledTimes(1);

      const toast = useToast().items.value.find((it) => it.text === tr('mkbw.stop.f4Toast', { n: 3 }));
      expect(toast).toBeDefined();
      expect(toast!.kind).toBe('error');
      await expectRecoveryAction(toast!);

      // Verify no commit frame was sent and profileChangedOnKeyboard read 02 03 01 before layer0 03 01 (WR8b).
      const sent = mock.frameLog.slice(start).map((e) => Array.from(e.req));
      expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02)).toEqual([]);
      const firstLayer0 = sent.findIndex((r) => r[0] === 0x03 && r[1] === 0x01);
      expect(firstLayer0).toBeGreaterThan(0);
      expect(sent[firstLayer0 - 1].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
    } finally {
      off();
    }
  });

  it('generic step-6 F4 emits assertive error toast in English with no action and marks journal uncertain', async () => {
    setLocale('en');
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    setLocale('en');
    const listener = vi.fn();
    const off = device.onProfileChanged(listener);

    try {
      const perf0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
      const nextPress = perf0.normalPress === 1.5 ? 2.0 : 1.5;
      const origCommit = mock.commit.bind(mock);
      vi.spyOn(mock, 'commit').mockImplementationOnce(async (group) => {
        await origCommit(group);
        // Keyboard switches to profile 3 right after step 5 commit, before step 6's 02 03 01.
        mock.setHardwareProfile(3);
      });

      sync.enqueue(makePerfJob(1, 0, perf0, nextPress));
      await expect(settle(sync.flush())).rejects.toThrow(tr('mkbw.stop.f4Toast', { n: 4 }));

      expect(mkbw.sessionStop?.kind).toBe('f4');
      expect(mkbw.journal).toHaveLength(1);
      expect(mkbw.journal[0].state).toBe('uncertain');
      expect(device.activeProfile).toBe(3);
      expect(listener).toHaveBeenCalledTimes(1);

      const expected = 'The keyboard switched to profile 4 while saving. Writes are stopped for this connection; this save\'s changes may not be stored. Unplug and replug the keyboard, then connect again to continue.';
      const toast = useToast().items.value.find((it) => it.text === expected);
      expect(toast).toBeDefined();
      expect(toast!.kind).toBe('error');
      await expectRecoveryAction(toast!);
    } finally {
      off();
    }
  });

  it('RG6 v6.30 (MW6-59): showStopToast emits error toasts with the "Cách khôi phục" action on board stops and timeout session stops', async () => {
    // 1. Board stop (mismatch) via mkbw.ts showStopToast
    {
      const { sync, mkbw, settings, mock } = await connectAndEnable('g60');
      await settle(settings.load());
      const origGet = mock.getRgbSleep.bind(mock);
      const spy = vi.spyOn(mock, 'getRgbSleep').mockImplementationOnce(async () => {
        await origGet();
        return 77;
      });
      settings.setRgbSleep(settings.rgbSleep === 25 ? 35 : 25);
      await expect(settle(sync.flush())).rejects.toThrow();
      spy.mockRestore();

      expect(mkbw.boardStop).not.toBeNull();
      const boardToast = useToast().items.value.find((it) => it.kind === 'error');
      expect(boardToast).toBeDefined();
      expect(boardToast!.kind).toBe('error');
      await expectRecoveryAction(boardToast!);
    }

    // 2. Timeout session stop via mkbw.ts showStopToast
    {
      const prevDev = useDeviceStore();
      if (prevDev.transport) await prevDev.disconnect({ flush: false });
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();

      const { sync, mkbw, mock } = await connectAndEnable('g60', { quirks: { timeoutWriteOn: '04 02' } });
      const perf0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
      sync.enqueue(makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5));
      await expect(settle(sync.flush())).rejects.toThrow();

      expect(mkbw.sessionStop?.kind).toBe('timeout');
      const timeoutToast = useToast().items.value.find((it) => it.kind === 'error');
      expect(timeoutToast).toBeDefined();
      expect(timeoutToast!.kind).toBe('error');
      await expectRecoveryAction(timeoutToast!);
    }
  });

  it('generic outside-batch and step-1 profile changes stay warn toasts without recovery action and set no stop', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const listener = vi.fn();
    const off = device.onProfileChanged(listener);

    try {
      // Outside a batch (idle profile poll).
      mock.setHardwareProfile(1);
      await settle(device.checkKeyboardProfile());
      expect(device.activeProfile).toBe(1);
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.boardStop).toBeNull();
      expect(listener).toHaveBeenCalledTimes(1);
      const pollToast = useToast().items.value.at(-1);
      expect(pollToast?.kind).toBe('warn');
      expect(pollToast?.action).toBeUndefined();
      expect(pollToast?.text).toBe(tr('device.keyboardSwitched', { n: 2 }));

      // Wait for profile 1's facts read to settle, then test step-1 profile switch before any write.
      await settle(mkbw.waitForFactsRead());
      clearToasts();
      const perf1 = await settle(mock.getPerformance({ row: 1, col: 0 }));
      mock.setHardwareProfile(2);
      const writeSpy = vi.fn(async () => undefined);
      sync.enqueue({
        ...makePerfJob(1, 0, perf1, perf1.normalPress === 1.5 ? 2.0 : 1.5, { profile: 1 }),
        write: writeSpy,
      });
      await expect(settle(sync.flush())).rejects.toThrow();
      expect(writeSpy).not.toHaveBeenCalled();
      expect(mkbw.sessionStop).toBeNull();
      expect(device.activeProfile).toBe(2);
      const step1Toast = useToast().items.value.at(-1);
      expect(step1Toast?.kind).toBe('warn');
      expect(step1Toast?.action).toBeUndefined();
    } finally {
      off();
    }
  });

  it('AE64 invariance: profileChangedOnKeyboard with message stays warn without generic recovery action', async () => {
    const device = useDeviceStore();
    await device.connectDemo();
    const showPage = pauseProfilePoll();
    try {
      clearToasts();
      await device.profileChangedOnKeyboard(1, 0, 0, 'AE64 mid-batch switch');
      const toast = useToast().items.value.at(-1);
      expect(toast?.text).toBe('AE64 mid-batch switch');
      expect(toast?.kind).toBe('warn');
      expect(toast?.action).toBeUndefined();
    } finally {
      showPage();
    }
  });
});

// ========================================================================= 4. MKB-W i18n parity & spec copy

function placeholders(str: string): string[] {
  const names = new Set<string>();
  for (const [, name] of str.matchAll(/\{(\w+)(?:\|[^}]*)?\}/g)) names.add(name);
  return [...names].sort();
}

describe('MKB-W i18n keys (DESIGN §14.2–§14.16)', () => {
  it('every mkbw key exists in both vi and en, is merged into vi/en maps, is non-empty, and has matching placeholders', () => {
    const viKeys = Object.keys(mkbwVi).sort();
    const enKeys = Object.keys(mkbwEn).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThanOrEqual(150);

    for (const key of viKeys as (keyof typeof mkbwVi)[]) {
      const v = mkbwVi[key];
      const e = mkbwEn[key];
      expect(v.trim().length, `empty vi for ${key}`).toBeGreaterThan(0);
      expect(e.trim().length, `empty en for ${key}`).toBeGreaterThan(0);
      expect(viAll[key], `missing in vi map: ${key}`).toBe(v);
      expect(enAll[key], `missing in en map: ${key}`).toBe(e);
      expect(placeholders(e), `placeholder mismatch for ${key}`).toEqual(placeholders(v));
    }
  });

  it('KS1b: no MKB-W Vietnamese text uses the forbidden term "đặt lại"', () => {
    for (const [key, val] of Object.entries(mkbwVi)) {
      expect(val.toLowerCase(), `forbidden "đặt lại" in ${key}`).not.toContain('đặt lại');
    }
  });

  it('renders key DESIGN v6.29 strings character-for-character in vi and en', () => {
    const checks: [keyof typeof mkbwVi, Record<string, string | number> | undefined, string, string][] = [
      ['mkbw.history.locked', undefined,
        'Đã dừng ghi; hoàn tác cũng là một lần ghi nên tạm khoá.',
        'Writes are stopped; undo writes too, so it is locked.'],
      ['mkbw.restore.running', undefined,
        'Đang khôi phục bàn phím. Sửa tiếp khi khôi phục xong.',
        'Restoring the keyboard. Edit again when the restore ends.'],
      ['mkbw.scope.macro', undefined,
        'Lý do: chưa biết bộ nhớ macro của bàn phím này được sắp xếp thế nào; ghi sai có thể đè lên cấu hình khác.',
        'Reason: the layout of this keyboard\'s macro memory is not known; a wrong write could overwrite other settings.'],
      ['mkbw.scope.polling', undefined,
        'Chưa đổi được tần số quét cho bàn phím này: khi đổi, bàn phím kết nối lại USB.',
        'The polling rate cannot be changed for this keyboard yet: changing it reconnects the keyboard on USB.'],
      ['mkbw.scope.readOnlySetting', undefined,
        'Chưa ghi được cài đặt này cho bàn phím này: tác dụng của nó trên bàn phím khác AE64 chưa rõ.',
        'This setting cannot be written for this keyboard: its effect on keyboards other than the AE64 is not known.'],
      ['mkbw.card.title', undefined, 'Ghi vào bàn phím này', 'Write to this keyboard'],
      ['mkbw.card.step2', undefined, 'Đọc và lưu bản sao lưu', 'Read and save a backup'],
      ['mkbw.card.turnOn', undefined, 'Bật ghi cho bàn phím này', 'Turn on writes for this keyboard'],
      ['mkbw.card.turnOff', undefined, 'Tắt ghi', 'Turn off writes'],
      ['mkbw.limit.minTravel', undefined, 'Tối thiểu 0.1 mm cho bàn phím này.', 'Minimum 0.1 mm for this keyboard.'],
      ['mkbw.limit.cap4mm', { range: '4.5' },
        'Ứng dụng giới hạn ở 4.0 mm (phím báo 4.5 mm).',
        'The app limits this to 4.0 mm (the key reports 4.5 mm).'],
      ['mkbw.w3.blockedCell', { code: '0xF200' },
        'Phím này giữ một chức năng ứng dụng không bao giờ ghi (0xF200), nên không đổi được ở đây.',
        'This key holds a function the app never writes (0xF200), so it cannot be changed here.'],
      ['mkbw.w3.unseenCode', undefined,
        'Mã này chưa thấy trên bàn phím của bạn, nên chưa ghi được.',
        'This code was not seen on your keyboard, so it cannot be written.'],
      ['mkbw.w5.unknownOpenMode', undefined,
        'Chưa biết giá trị bật đèn của bàn phím này; hãy bật đèn bằng phím trên bàn phím một lần.',
        'This keyboard\'s light-on value is not known yet; turn the light on once with the keyboard\'s own key.'],
      ['mkbw.replug.keepConfirm', undefined,
        'Giữ các giá trị bàn phím đang có? Ứng dụng sẽ coi chúng là đúng và bỏ các mục này.',
        'Keep the values the keyboard has now? The app will treat them as correct and drop these entries.'],
      ['mkbw.restore.invalidFile', { field: 'schema' },
        'Tệp sao lưu không hợp lệ: schema.',
        'The backup file is not valid: schema.'],
      ['mkbw.restore.outOfLimit', { what: 'normalPress', limit: '4.0 mm' },
        'Không khôi phục được: normalPress trong tệp vượt giới hạn (4.0 mm).',
        'Cannot restore: normalPress in the file is outside the limit (4.0 mm).'],
      ['mkbw.restore.axisDiffers', undefined,
        'Giá trị trục khác bản sao lưu; ứng dụng không bao giờ ghi giá trị này.',
        'The axis value differs from the backup; the app never writes this value.'],
      ['mkbw.restore.done', { n: 5 }, 'Đã khôi phục 5 giá trị.', 'Restored 5 values.'],
      ['mkbw.restore.stopped', { what: 'Keymap', reason: 'Hết thời gian.' },
        'Khôi phục dừng ở Keymap: Hết thời gian.',
        'Restore stopped at Keymap: Hết thời gian.'],
      ['mkbw.restore.bannerConfirm', { n: 2, time: '12:00' },
        'Khôi phục profile 2 về bản sao lưu lúc 12:00? Các thay đổi sau đó sẽ mất.',
        'Restore profile 2 to the backup from 12:00? Changes made since then will be lost.'],
      ['mkbw.banner.sessionWhyF4', undefined,
        'bàn phím đổi profile trong lúc lưu',
        'the keyboard changed profile while saving'],
      ['mkbw.banner.sessionWhyTimeout', undefined,
        'bàn phím không trả lời khi ghi',
        'the keyboard did not answer while writing'],
      ['mkbw.report.save', undefined, 'Lưu tệp báo lỗi', 'Save error report'],
      ['mkbw.report.issueTitle', undefined, 'Lỗi khi ghi vào bàn phím', 'Error while writing to a keyboard'],
    ];

    for (const [key, vars, expectedVi, expectedEn] of checks) {
      setLocale('vi');
      expect(tr(key, vars), `vi ${key}`).toBe(expectedVi);
      setLocale('en');
      expect(tr(key, vars), `en ${key}`).toBe(expectedEn);
    }
    setLocale('vi');
  });

  it('pins every DESIGN v6.36 §14.18 string character-for-character in vi and en, plus rendered restore mismatch lines', () => {
    const rawTable: [keyof typeof mkbwVi, string, string][] = [
      ['mkbw.card.checksHeading', 'Điều kiện ghi', 'Write checks'],
      ['mkbw.card.featuresHeading', 'Tính năng', 'Features'],
      ['mkbw.check.e1', 'Nhận diện bàn phím', 'Keyboard identity'],
      ['mkbw.check.e2', 'Phiên bản giao thức', 'Protocol version'],
      ['mkbw.check.e3', 'Danh sách chặn ghi', 'Write block list'],
      ['mkbw.check.e4', 'Sơ đồ phím', 'Key layout'],
      ['mkbw.check.e5', 'Bộ nhớ trình duyệt', 'Browser storage'],
      ['mkbw.check.e6', 'Khoá tab (Web Locks)', 'Tab lock (Web Locks)'],
      ['mkbw.check.e7', 'Trạng thái ghi đã lưu', 'Stored write state'],
      ['mkbw.kind.lightBase', 'Cài đặt đèn', 'Lighting settings'],
      ['mkbw.kind.palette', 'Bảng màu đèn', 'Lighting palette'],
      ['mkbw.kind.ledPage', 'Màu từng phím', 'Per-key colours'],
      ['mkbw.kind.keymap', 'Keymap', 'Keymap'],
      ['mkbw.kind.perf', 'Hành trình và Rapid Trigger', 'Travel and Rapid Trigger'],
      ['mkbw.kind.advanced', 'Phím nâng cao', 'Advanced keys'],
      ['mkbw.kind.profileSelect', 'Chọn profile', 'Profile selection'],
      ['mkbw.kind.profileName', 'Tên profile', 'Profile name'],
      ['mkbw.kind.rgbSleep', 'Thời gian tắt đèn RGB', 'RGB sleep time'],
      ['mkbw.backup.againConfirm',
        'Tạo bản sao lưu mới cho profile {n}? Bản sao lưu trước của profile này sẽ được thay thế.',
        'Create a new backup for profile {n}? This profile\'s previous backup will be replaced.'],
      ['mkbw.backup.download', 'Tải bản sao lưu profile {n}', 'Download the profile {n} backup'],
      ['mkbw.backup.pickFile', 'Chọn tệp sao lưu', 'Choose backup file'],
      ['mkbw.noserial.dismiss', 'Đã hiểu', 'Got it'],
      ['mkbw.profile.global', 'mọi profile', 'all profiles'],
      ['mkbw.replug.checking', 'Đang đọc lại các giá trị bị ảnh hưởng…', 'Reading the affected values again…'],
      ['mkbw.banner.sessionWhyF4', 'bàn phím đổi profile trong lúc lưu', 'the keyboard changed profile while saving'],
      ['mkbw.banner.sessionWhyTimeout', 'bàn phím không trả lời khi ghi', 'the keyboard did not answer while writing'],
      ['mkbw.banner.sessionWhyRefused',
        'ứng dụng đã chặn một phần của lần ghi để giữ an toàn cho bàn phím',
        'the app blocked part of a write to keep the keyboard safe'],
      ['mkbw.banner.sessionWhyStorage', 'trình duyệt không cho lưu dữ liệu của trang', 'the browser did not let the page store its data'],
      ['mkbw.banner.sessionWhyUnexpected', 'ứng dụng gặp lỗi khi ghi', 'the app hit an error while writing'],
      ['mkbw.restore.mismatchVidPid',
        'Không khôi phục được: bản sao lưu dành cho VID:PID {source}, còn bàn phím này là {keyboard}.',
        'Cannot restore: the backup is for VID:PID {source}, and this keyboard is {keyboard}.'],
      ['mkbw.restore.mismatchBoard',
        'Không khôi phục được: bản sao lưu dành cho mã bo mạch {source}, còn bàn phím này có mã {keyboard}.',
        'Cannot restore: the backup is for board {source}, and this keyboard is board {keyboard}.'],
      ['mkbw.restore.mismatchProtocol',
        'Không khôi phục được: bản sao lưu dùng giao thức {source}, còn bàn phím này dùng {keyboard}.',
        'Cannot restore: the backup uses protocol {source}, and this keyboard uses {keyboard}.'],
      ['mkbw.restore.mismatchLayout',
        'Không khôi phục được: sơ đồ phím trong bản sao lưu khác sơ đồ phím của bàn phím này.',
        'Cannot restore: the key layout in the backup differs from this keyboard\'s.'],
      ['mkbw.restore.mismatchProfiles',
        'Không khôi phục được: bản sao lưu có {source} profile, còn bàn phím này có {keyboard}.',
        'Cannot restore: the backup has {source} profiles, and this keyboard has {keyboard}.'],
      ['mkbw.restore.sensorDiffers',
        'Thông số cảm biến hoặc hiệu chuẩn khác bản sao lưu; ứng dụng giữ nguyên giá trị hiện tại trên bàn phím.',
        'The sensor or calibration values differ from the backup; the app kept the keyboard\'s current values.'],
      ['mkbw.restore.phaseProfile', 'chọn profile', 'profile selection'],
      ['mkbw.restore.phasePlanA', 'tên profile, đèn, keymap và phím nâng cao', 'profile name, lighting, keymap and advanced keys'],
      ['mkbw.restore.phasePlanB', 'hành trình phím và Rapid Trigger', 'key travel and Rapid Trigger'],
      ['mkbw.restore.phaseRgbSleep', 'thời gian tắt đèn RGB', 'RGB sleep time'],
      ['mkbw.report.savedDialog',
        'Đã lưu {file}. Gửi tệp báo lỗi này qua GitHub Issues (đính kèm thủ công; không đính kèm tệp sao lưu vì nó chứa tên profile). Issue và tệp đính kèm sẽ công khai.',
        'Saved {file}. Send this error report through GitHub Issues (attach it yourself; do not attach the backup file, because it holds profile names). The issue and the attached file are public.'],
      ['mkbw.report.openGithub', 'Mở GitHub Issues', 'Open GitHub Issues'],
    ];

    expect(rawTable).toHaveLength(41);
    for (const [key, expectedVi, expectedEn] of rawTable) {
      expect(mkbwVi[key], `vi raw ${key}`).toBe(expectedVi);
      expect(mkbwEn[key], `en raw ${key}`).toBe(expectedEn);
      if (!expectedVi.includes('{')) {
        setLocale('vi');
        expect(tr(key), `vi tr ${key}`).toBe(expectedVi);
        setLocale('en');
        expect(tr(key), `en tr ${key}`).toBe(expectedEn);
      }
    }

    // Rendered mismatch texts with real §14.18-formatted {source}/{keyboard} values (plus {n} backup download).
    const rendered: [keyof typeof mkbwVi, Record<string, string | number> | undefined, string, string][] = [
      ['mkbw.backup.download', { n: 2 },
        'Tải bản sao lưu profile 2',
        'Download the profile 2 backup'],
      ['mkbw.restore.mismatchVidPid', { source: '1CA6:F001', keyboard: '38A6:F002' },
        'Không khôi phục được: bản sao lưu dành cho VID:PID 1CA6:F001, còn bàn phím này là 38A6:F002.',
        'Cannot restore: the backup is for VID:PID 1CA6:F001, and this keyboard is 38A6:F002.'],
      ['mkbw.restore.mismatchBoard', { source: '00F00001', keyboard: '00F00002' },
        'Không khôi phục được: bản sao lưu dành cho mã bo mạch 00F00001, còn bàn phím này có mã 00F00002.',
        'Cannot restore: the backup is for board 00F00001, and this keyboard is board 00F00002.'],
      ['mkbw.restore.mismatchProtocol', { source: '1.2.1.0', keyboard: '1.3.0.0' },
        'Không khôi phục được: bản sao lưu dùng giao thức 1.2.1.0, còn bàn phím này dùng 1.3.0.0.',
        'Cannot restore: the backup uses protocol 1.2.1.0, and this keyboard uses 1.3.0.0.'],
      ['mkbw.restore.mismatchLayout', undefined,
        'Không khôi phục được: sơ đồ phím trong bản sao lưu khác sơ đồ phím của bàn phím này.',
        'Cannot restore: the key layout in the backup differs from this keyboard\'s.'],
      ['mkbw.restore.mismatchProfiles', { source: 4, keyboard: 6 },
        'Không khôi phục được: bản sao lưu có 4 profile, còn bàn phím này có 6.',
        'Cannot restore: the backup has 4 profiles, and this keyboard has 6.'],
    ];

    for (const [key, vars, expectedVi, expectedEn] of rendered) {
      setLocale('vi');
      expect(tr(key, vars), `vi rendered ${key}`).toBe(expectedVi);
      setLocale('en');
      expect(tr(key, vars), `en rendered ${key}`).toBe(expectedEn);
    }
    setLocale('vi');
  });

  it('G-C2b-1b (DESIGN v6.37 §14.18 table 2): pins every step 1–2 string character-for-character in vi and en, and removes mkbw.e7.stopped', () => {
    const step12Table: [keyof typeof mkbwVi, string, string][] = [
      ['mkbw.check.failed', 'Chưa đạt: {reason}', 'Not passed: {reason}'],
      ['mkbw.e1.notGeneric',
        'Kết nối hiện tại không phải bàn phím khác AE64 ở chế độ thường, nên cách ghi này không áp dụng.',
        'The current connection is not a keyboard other than the AE64 in normal mode, so this way of writing does not apply.'],
      ['mkbw.e3.denied',
        'Ghi đã bị tắt cho bàn phím này từ bản {since}: {reason}',
        'Writes were turned off for this keyboard in version {since}: {reason}'],
      ['mkbw.e3.deniedNoReason',
        'Ghi đã bị tắt cho bàn phím này từ bản {since}.',
        'Writes were turned off for this keyboard in version {since}.'],
      ['mkbw.e4.missingLayout',
        'Chưa đọc đủ sơ đồ phím, hoặc bàn phím không báo phím nào.',
        'The key layout could not be read in full, or the keyboard reported no keys.'],
      ['mkbw.e6.noLocks',
        'Trình duyệt không hỗ trợ Web Locks, hoặc trang này chưa giữ khoá của bàn phím.',
        'The browser does not support Web Locks, or this page does not hold the keyboard\'s lock.'],
      ['mkbw.feat.noStep',
        'Bàn phím không báo bước hành trình hợp lệ (1–100 µm).',
        'The keyboard did not report a valid travel step (1–100 µm).'],
      ['mkbw.feat.perfRange',
        'Có phím báo hành trình tối đa ngoài khoảng 1–5 mm, hoặc có giá trị vượt quá hành trình tối đa của phím.',
        'A key reported a maximum travel outside 1–5 mm, or a distance beyond the key\'s travel.'],
      ['mkbw.feat.perfMissing',
        'Không đọc được dữ liệu hành trình của mọi phím.',
        'Could not read the travel data of every key.'],
      ['mkbw.feat.advMissing',
        'Không đọc được dữ liệu phím nâng cao của mọi phím.',
        'Could not read the advanced-key data of every key.'],
      ['mkbw.feat.keymapMissing',
        'Không đọc đủ cả 4 lớp keymap.',
        'Could not read all four keymap layers.'],
      ['mkbw.feat.lightingTruncated',
        'Danh sách vùng đèn bị thiếu, hoặc không có vùng đèn nào được hỗ trợ.',
        'The list of light areas is incomplete, or it has no supported light area.'],
      ['mkbw.feat.lightingMissing',
        'Không đọc được cài đặt đèn hoặc bảng màu đèn của bàn phím.',
        'Could not read the lighting settings or the lighting palette from the keyboard.'],
      ['mkbw.feat.ledMatrixMissing',
        'Không có vùng đèn nào nhận màu từng phím, hoặc không đọc đủ màu từng phím.',
        'No light area takes per-key colours, or not all per-key colours could be read.'],
      ['mkbw.feat.rgbSleepMissing',
        'Bàn phím không trả lời thời gian tắt đèn RGB.',
        'The keyboard did not answer the RGB sleep time.'],
      ['mkbw.feat.profileNameMissing',
        'Bàn phím không trả lời đúng khi đọc tên profile.',
        'The keyboard did not answer correctly when the profile names were read.'],
      ['mkbw.adv.keyReadOnly',
        'Phím này chỉ xem được: không đọc được dữ liệu phím nâng cao của nó, hoặc phím ghép với nó không có trong sơ đồ phím.',
        'This key is read-only here: its advanced-key data could not be read, or the key it pairs with is not in the layout.'],
      ['mkbw.light.areaReadOnly',
        'Vùng đèn này chỉ xem được: không đọc được cài đặt đèn hoặc bảng màu đèn của vùng này.',
        'This light area is read-only here: its lighting settings or lighting palette could not be read.'],
      ['mkbw.led.areaReadOnly',
        'Màu từng phím của vùng này chỉ xem được: đây là dải đèn chưa rõ vị trí, hoặc không đọc đủ màu từng phím của vùng.',
        'Per-key colours of this area are read-only here: it is a light strip with unknown positions, or not all its per-key colours could be read.'],
      ['mkbw.storage.optInSaveFailed',
        'Không lưu được trạng thái bật ghi vào bộ nhớ trình duyệt; ghi vẫn đang tắt.',
        'Could not save the write setting in the browser\'s storage; writes stay off.'],
      ['mkbw.storage.backupSaveFailed',
        'Không lưu được bản sao lưu vào bộ nhớ trình duyệt, nên ứng dụng không ghi.',
        'Could not save the backup in the browser\'s storage, so the app did not write.'],
      ['mkbw.backup.profileChanged',
        'Bàn phím đổi profile trong lúc đọc bản sao lưu. Hãy thử lại.',
        'The keyboard changed profile while the backup was being read. Try again.'],
      ['mkbw.optIn.needsBackup',
        'Cần đọc và lưu bản sao lưu trước khi bật ghi.',
        'Read and save a backup before turning writes on.'],
      ['mkbw.backup.what', 'sao lưu bàn phím', 'keyboard backup'],
      ['mkbw.replug.what', 'kiểm tra giá trị sau khi kết nối lại', 'value check after reconnecting'],
      ['mkbw.page.unavailable', 'Chưa ghi được: {reason}', 'Writes are not available: {reason}'],
      ['mkbw.banner.offFailBody',
        '{name} chưa được kiểm chứng với AE64 Control. Chưa ghi được: {reason}',
        '{name} has not been verified with AE64 Control. Writes are not available: {reason}'],
      ['mkbw.banner.announce', '{title}: {body}', '{title}: {body}'],
      ['mkbw.restore.stopped', 'Khôi phục dừng ở {what}: {reason}', 'Restore stopped at {what}: {reason}'],
      ['mkbw.restore.whyLost', 'Mất kết nối với bàn phím.', 'The connection to the keyboard was lost.'],
      ['mkbw.restore.whyOtherProfile',
        'Bàn phím đang ở profile khác với profile đang khôi phục.',
        'The keyboard is on another profile than the one being restored.'],
      ['mkbw.restore.whyTimeout',
        'Bàn phím không trả lời khi khôi phục.',
        'The keyboard did not answer during the restore.'],
      ['mkbw.restore.whyError', 'Ứng dụng gặp lỗi khi khôi phục.', 'The app hit an error while restoring.'],
    ];

    expect(step12Table).toHaveLength(33);
    for (const [key, expectedVi, expectedEn] of step12Table) {
      expect(mkbwVi[key], `vi raw ${key}`).toBe(expectedVi);
      expect(mkbwEn[key], `en raw ${key}`).toBe(expectedEn);
      if (!expectedVi.includes('{')) {
        setLocale('vi');
        expect(tr(key), `vi tr ${key}`).toBe(expectedVi);
        setLocale('en');
        expect(tr(key), `en tr ${key}`).toBe(expectedEn);
      }
    }
    setLocale('vi');

    expect('mkbw.e7.stopped' in mkbwVi).toBe(false);
    expect('mkbw.e7.stopped' in mkbwEn).toBe(false);
  });

  it('pins every DESIGN v6.44 §14.18 restore string character-for-character in vi and en', () => {
    const v644Table: [keyof typeof mkbwVi, string, string][] = [
      ['mkbw.restore.jobSelect', 'chọn profile {n}', 'selecting profile {n}'],
      ['mkbw.restore.jobName', 'tên profile {n}', 'the name of profile {n}'],
      ['mkbw.restore.jobLightBase', 'cài đặt vùng đèn {area}', 'lighting area {area} settings'],
      ['mkbw.restore.jobPalette', 'bảng màu vùng đèn {area}', 'lighting area {area} palette'],
      ['mkbw.restore.jobLedPage', 'màu từng phím vùng đèn {area}, trang {page}', 'lighting area {area} key colours, page {page}'],
      ['mkbw.restore.jobKeymap', 'keymap lớp {layer}, phím {key}', 'keymap of layer {layer}, key {key}'],
      ['mkbw.restore.jobAdvancedClear', 'xóa phím nâng cao {keys}', 'clearing advanced key {keys}'],
      ['mkbw.restore.jobAdvanced', 'phím nâng cao {keys}', 'advanced key {keys}'],
      ['mkbw.restore.jobPerf', 'hành trình phím {key}', 'travel of key {key}'],
      ['mkbw.restore.phaseVerify', 'lần đọc lại sau khôi phục', 'the read after the restore'],
      ['mkbw.restore.verifyMismatch',
        'Bàn phím vẫn khác bản sao lưu ở {n} giá trị.',
        'The keyboard still differs from the backup in {n|# value|# values}.'],
      ['mkbw.restore.noBackup',
        'Không khôi phục được: không đọc được bản sao lưu của profile {n} trên máy này.',
        'Cannot restore: the backup of profile {n} on this computer cannot be read.'],
      ['mkbw.restore.cannotWrite',
        'Không khôi phục được: ứng dụng không ghi {what}.',
        'Cannot restore: the app does not write {what}.'],
      ['mkbw.restore.limit.keymap', 'chỉ các mã phím đã thấy trên bàn phím này', 'only key codes seen on this keyboard'],
      ['mkbw.restore.limit.perf', 'khoảng hành trình bàn phím cho phép', 'the travel range the keyboard allows'],
      ['mkbw.restore.limit.advanced', 'các giá trị phím nâng cao ứng dụng ghi được', 'the advanced key values the app writes'],
      ['mkbw.restore.limit.lighting', 'các giá trị đèn bàn phím đã báo', 'the lighting values the keyboard reported'],
      ['mkbw.restore.limit.profileName', 'độ dài tên profile', 'the profile name length'],
      ['mkbw.restore.limit.profileSelect', 'số profile của bàn phím', 'the keyboard\'s profile count'],
      ['mkbw.restore.limit.rgbSleep', 'khoảng thời gian bàn phím cho phép', 'the time range the keyboard allows'],
    ];

    expect(v644Table).toHaveLength(20);
    for (const [key, expectedVi, expectedEn] of v644Table) {
      expect(mkbwVi[key], `vi raw ${key}`).toBe(expectedVi);
      expect(mkbwEn[key], `en raw ${key}`).toBe(expectedEn);
      if (!expectedVi.includes('{')) {
        setLocale('vi');
        expect(tr(key), `vi tr ${key}`).toBe(expectedVi);
        setLocale('en');
        expect(tr(key), `en tr ${key}`).toBe(expectedEn);
      }
    }
    setLocale('vi');
  });

  it('DESIGN v6.37 rules over all mkbw.* keys: no protocol bytes, no trailing "{reason}.", every {reason} filler ends with "." or "…", and every shipped WRITE_DENYLIST reason has mkbw.e3.why.* in both languages', async () => {
    const hexBytePair = /\b[0-9A-Fa-f]{2} [0-9A-Fa-f]{2}\b/;
    const keys = Object.keys(mkbwVi) as (keyof typeof mkbwVi)[];

    for (const key of keys) {
      const viStr = mkbwVi[key];
      const enStr = mkbwEn[key];
      expect(viStr, `hex bytes in vi ${key}`).not.toMatch(hexBytePair);
      expect(enStr, `hex bytes in en ${key}`).not.toMatch(hexBytePair);
      expect(viStr.endsWith('{reason}.'), `trailing "{reason}." in vi ${key}`).toBe(false);
      expect(enStr.endsWith('{reason}.'), `trailing "{reason}." in en ${key}`).toBe(false);
      expect(viStr.endsWith('{error}.'), `trailing "{error}." in vi ${key}`).toBe(false);
      expect(enStr.endsWith('{error}.'), `trailing "{error}." in en ${key}`).toBe(false);
    }

    // Every leaf text that can fill a `{reason}` or `{error}` slot (E1–E7, feature checks, read-only targets, refusals, stops, E3 why, read why, restore errors, out-of-scope).
    const reasonFillers: (keyof typeof mkbwVi)[] = [
      'mkbw.scope.macro',
      'mkbw.scope.polling',
      'mkbw.scope.readOnlySetting',
      'mkbw.e1.unlisted',
      'mkbw.e1.notGeneric',
      'mkbw.e2.unsupported',
      'mkbw.e3.deniedNoReason',
      'mkbw.e4.missingLayout',
      'mkbw.e5.noStorage',
      'mkbw.e6.noLocks',
      'mkbw.e7.unreadable',
      'mkbw.e7.newerVersion',
      'mkbw.feat.notRead',
      'mkbw.readWhy.timeout',
      'mkbw.readWhy.mismatch',
      'mkbw.readWhy.lost',
      'mkbw.readWhy.error',
      'mkbw.keep.profileChanged',
      'mkbw.feat.profiles',
      'mkbw.feat.noEcho',
      'mkbw.feat.noStep',
      'mkbw.feat.perfRange',
      'mkbw.feat.perfMissing',
      'mkbw.feat.advMissing',
      'mkbw.feat.keymapMissing',
      'mkbw.feat.lightingTruncated',
      'mkbw.feat.lightingMissing',
      'mkbw.feat.ledMatrixMissing',
      'mkbw.adv.keyReadOnly',
      'mkbw.light.areaReadOnly',
      'mkbw.led.areaReadOnly',
      'mkbw.feat.rgbSleepMissing',
      'mkbw.feat.profileNameMissing',
      'mkbw.storage.stopSaveFailed',
      'mkbw.storage.journalStartFailed',
      'mkbw.storage.optInSaveFailed',
      'mkbw.storage.backupSaveFailed',
      'mkbw.backup.profileChanged',
      'mkbw.optIn.needsBackup',
      'mkbw.refusal.sessionStopped',
      'mkbw.refusal.writesOff',
      'mkbw.refusal.journalBlocking',
      'mkbw.refusal.blocked',
      'mkbw.stop.boardToast',
      'mkbw.stop.timeoutAgainToast',
      'mkbw.stop.timeoutSessionToast',
      'mkbw.stop.f4Toast',
      'mkbw.stop.refusalSessionToast',
      'mkbw.stop.retryReplugPrompt',
      'mkbw.contract.refused',
      'mkbw.replug.stillDiff',
      'mkbw.restore.invalidFile',
      'mkbw.restore.outOfLimit',
      'mkbw.restore.mismatchVidPid',
      'mkbw.restore.mismatchBoard',
      'mkbw.restore.mismatchProtocol',
      'mkbw.restore.mismatchLayout',
      'mkbw.restore.mismatchProfiles',
      'mkbw.restore.whyLost',
      'mkbw.restore.whyOtherProfile',
      'mkbw.restore.whyTimeout',
      'mkbw.restore.whyError',
      'mkbw.restore.verifyMismatch',
      'mkbw.restore.noBackup',
      'mkbw.restore.cannotWrite',
    ];
    for (const key of reasonFillers) {
      expect(mkbwVi[key], `vi reason sentence start ${key}`).toMatch(/^(?:\{\w+(?:\|[^|}]*\|[^}]*)?\}|\p{Lu})/u);
      expect(mkbwEn[key], `en reason sentence start ${key}`).toMatch(/^(?:\{\w+(?:\|[^|}]*\|[^}]*)?\}|\p{Lu})/u);
      expect(mkbwVi[key], `vi reason sentence ending ${key}`).toMatch(/[.…]$/);
      expect(mkbwEn[key], `en reason sentence ending ${key}`).toMatch(/[.…]$/);
    }

    // DESIGN v6.37 / v6.44: phrases sitting inside a sentence ({what}, {why}, {profile}, {limit}) start lowercase with no final period.
    const lowerPhrases: (keyof typeof mkbwVi)[] = [
      'mkbw.profile.global',
      'mkbw.backup.what',
      'mkbw.replug.what',
      'mkbw.banner.sessionWhyF4',
      'mkbw.banner.sessionWhyTimeout',
      'mkbw.banner.sessionWhyRefused',
      'mkbw.banner.sessionWhyStorage',
      'mkbw.banner.sessionWhyUnexpected',
      'mkbw.restore.phaseProfile',
      'mkbw.restore.phasePlanA',
      'mkbw.restore.phasePlanB',
      'mkbw.restore.phaseVerify',
      'mkbw.restore.jobSelect',
      'mkbw.restore.jobName',
      'mkbw.restore.jobLightBase',
      'mkbw.restore.jobPalette',
      'mkbw.restore.jobLedPage',
      'mkbw.restore.jobKeymap',
      'mkbw.restore.jobAdvancedClear',
      'mkbw.restore.jobAdvanced',
      'mkbw.restore.jobPerf',
      'mkbw.restore.limit.keymap',
      'mkbw.restore.limit.perf',
      'mkbw.restore.limit.advanced',
      'mkbw.restore.limit.lighting',
      'mkbw.restore.limit.profileName',
      'mkbw.restore.limit.profileSelect',
      'mkbw.restore.limit.rgbSleep',
    ];
    for (const key of lowerPhrases) {
      expect(mkbwVi[key], `vi lower phrase start ${key}`).toMatch(/^\p{Ll}/u);
      expect(mkbwEn[key], `en lower phrase start ${key}`).toMatch(/^\p{Ll}/u);
      expect(mkbwVi[key], `vi phrase no final period ${key}`).not.toMatch(/[.…?!]$/);
      expect(mkbwEn[key], `en phrase no final period ${key}`).not.toMatch(/[.…?!]$/);
    }

    // V37-2 (§14.15): shipped WRITE_DENYLIST is empty; any future entry's reason must have mkbw.e3.why.<reason> in vi and en.
    const { WRITE_DENYLIST: shippedDenylist } = await vi.importActual<typeof import('../src/protocol/constants')>('../src/protocol/constants');
    expect(shippedDenylist).toEqual([]);
    for (const entry of shippedDenylist) {
      const whyKey = `mkbw.e3.why.${entry.reason}` as keyof typeof mkbwVi;
      expect(mkbwVi[whyKey], `missing vi ${whyKey}`).toBeTruthy();
      expect(mkbwEn[whyKey], `missing en ${whyKey}`).toBeTruthy();
      expect(mkbwVi[whyKey], `vi ${whyKey} sentence ending`).toMatch(/[.…]$/);
      expect(mkbwEn[whyKey], `en ${whyKey} sentence ending`).toMatch(/[.…]$/);
    }
  });
});

// ========================================================================= 5. V-C2A-1 (DESIGN v6.30 §14.6, RG6 v6.30)

describe('V-C2A-1: switchProfile and profileChangedOnKeyboard with failing layer0 read (DESIGN v6.30 §14.6, RG6 v6.30)', () => {
  it('RG6 v6.30 (kills MW6-56, MW6-57): g60 switchProfile whose 02 03 02 + 02 03 01 pass and first layer-0 getKeymapRow times out resolves, empties layer0, clears history, updates activeProfile, fires toast and listeners once, with no write frame after 02 03 02', async () => {
    // `timeoutOn: '03 01 00 01'` activates only after a write (`hasWritten`), so init & opt-in backup read layer 0 cleanly,
    // and then the first getKeymapRow(0, 1) after `02 03 02 01` times out.
    const { device, mkbw, history, mock } = await connectAndEnable('g60', {
      quirks: { timeoutOn: '03 01 00 01' },
    });
    expect(device.activeProfile).toBe(0);
    expect(device.layer0.length).toBeGreaterThan(0);

    const hostKeyId = device.keys.findIndex((k) => dksHostEligible(device.layer0[k.id]));
    expect(hostKeyId).toBeGreaterThanOrEqual(0);
    expect(dksHostEligible(device.layer0[hostKeyId])).toBe(true);

    history.push({ label: 'before switch', undo: vi.fn(), redo: vi.fn() });
    expect(history.canUndo).toBe(true);

    const listener1 = vi.fn();
    const listener2 = vi.fn();
    const off1 = device.onProfileChanged(listener1);
    const off2 = device.onProfileChanged(listener2);

    try {
      const startIdx = mock.frameLog.length;
      await expect(settle(device.switchProfile(1))).resolves.toBeUndefined();

      expect(device.activeProfile).toBe(1);
      expect(history.undoLabel).toBeNull();
      expect(history.canUndo).toBe(false);
      expect(device.layer0).toEqual([]);
      expect(dksHostEligible(device.layer0[hostKeyId])).toBe(false);

      const expectedSwitched = tr('device.switched', { name: device.profileNames[1] });
      const switchedToasts = useToast().items.value.filter((it) => it.text === expectedSwitched);
      expect(switchedToasts).toHaveLength(1);
      expect(switchedToasts[0].kind).toBe('success');
      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);

      // Let the post-switch profile-1 facts read settle cleanly (also hits 03 01 00 01 timeout without disconnecting).
      await settle(mkbw.waitForFactsRead());

      const frames = mock.frameLog.slice(startIdx);
      const idxWrite = frames.findIndex((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x02 && e.req[3] === 0x01);
      expect(idxWrite).toBeGreaterThanOrEqual(0);
      expect(frames[idxWrite].reply).not.toBeNull();

      const idxReadBack = frames.findIndex((e, idx) => idx > idxWrite && e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x01);
      expect(idxReadBack).toBeGreaterThan(idxWrite);
      expect(frames[idxReadBack].reply?.[3]).toBe(1);

      const idxTimedOutRow = frames.findIndex((e, idx) => idx > idxReadBack && e.req[0] === 0x03 && e.req[1] === 0x01 && e.req[2] === 0x00 && e.req[3] === 0x01);
      expect(idxTimedOutRow).toBeGreaterThan(idxReadBack);
      expect(frames[idxTimedOutRow].reply).toBeNull();

      // No write frame after 02 03 02.
      expect(frames.slice(idxWrite + 1).some((e) => isWriteCommand(e.req))).toBe(false);
      expect(device.layer0).toEqual([]);
      expect(device.activeProfile).toBe(1);
      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
    } finally {
      off1();
      off2();
    }
  });

  it('RG6 v6.30–v6.31 (V30-1, kills MW6-60): g60 disconnect during switchProfile readLayer0 rejects with ReportedError, fires no success toast, no listener, and leaves activeProfile unchanged', async () => {
    const { device, mock } = await connectAndEnable('g60');
    expect(device.activeProfile).toBe(0);
    const listener = vi.fn();
    const off = device.onProfileChanged(listener);

    try {
      const origGetKeymapRow = mock.getKeymapRow.bind(mock);
      let disconnected = false;
      vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
        if (!disconnected && layer === 0) {
          disconnected = true;
          mock.replug();
          throw new Error('disconnected');
        }
        return origGetKeymapRow(layer, row);
      });

      clearToasts();
      let caught: unknown = null;
      try {
        await settle(device.switchProfile(1));
      } catch (err) {
        caught = err;
      }

      expect(disconnected).toBe(true);
      expect(caught).toBeInstanceOf(ReportedError);
      expect(isReported(caught)).toBe(true);
      expect((caught as Error).message).toBe('disconnected');
      expect(device.connected).toBe(false);
      expect(device.transport).toBeNull();
      expect(device.activeProfile).toBe(0);
      expect(listener).not.toHaveBeenCalled();
      expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
      expect(useToast().items.value.some((it) => it.text === tr('device.switched', { name: 'Profile 2' }))).toBe(false);
      expect(useToast().items.value.filter((it) => it.kind === 'error')).toHaveLength(1);
      expect(useToast().items.value[0]?.text).toBe(tr('device.lost'));
    } finally {
      off();
    }
  });

  it('RG6 v6.30: profileChangedOnKeyboard with a failing layer0 read clears layer0 and fires profile listeners on both generic (g60) and AE64 (max)', async () => {
    // 1. Generic (g60)
    {
      const { device, mkbw, mock } = await connectAndEnable('g60');
      expect(device.layer0.length).toBeGreaterThan(0);
      const hostKeyId = device.keys.findIndex((k) => dksHostEligible(device.layer0[k.id]));
      expect(hostKeyId).toBeGreaterThanOrEqual(0);
      expect(dksHostEligible(device.layer0[hostKeyId])).toBe(true);

      const listener = vi.fn();
      const off = device.onProfileChanged(listener);
      try {
        mock.setHardwareProfile(1);
        mock.setReplyOverride((req) => (req[0] === 0x03 && req[1] === 0x01 && req[2] === 0x00 && req[3] === 0x01 ? null : undefined));
        await settle(device.profileChangedOnKeyboard(1, 0, 0));

        expect(device.activeProfile).toBe(1);
        expect(device.layer0).toEqual([]);
        expect(dksHostEligible(device.layer0[hostKeyId])).toBe(false);
        expect(listener).toHaveBeenCalledTimes(1);

        mock.setReplyOverride(undefined);
        await settle(mkbw.waitForFactsRead());
      } finally {
        off();
      }
      await device.disconnect({ flush: false });
    }

    // 2. AE64 (max demo)
    {
      vi.useRealTimers();
      pinias.freshPinia();
      clearToasts();
      const aeDevice = useDeviceStore();
      await aeDevice.connectDemo('max');
      expect(aeDevice.support).toBe('ae64');
      expect(aeDevice.layer0.length).toBeGreaterThan(0);

      const hostKeyId = aeDevice.keys.findIndex((k) => dksHostEligible(aeDevice.layer0[k.id]));
      expect(hostKeyId).toBeGreaterThanOrEqual(0);
      expect(dksHostEligible(aeDevice.layer0[hostKeyId])).toBe(true);

      const listener = vi.fn();
      const off = aeDevice.onProfileChanged(listener);
      try {
        vi.spyOn(aeDevice.transport!, 'getKeymapRow').mockRejectedValueOnce(new Error('read failed'));
        await aeDevice.profileChangedOnKeyboard(1, 0, 0);

        expect(aeDevice.activeProfile).toBe(1);
        expect(aeDevice.layer0).toEqual([]);
        expect(dksHostEligible(aeDevice.layer0[hostKeyId])).toBe(false);
        expect(listener).toHaveBeenCalledTimes(1);
      } finally {
        off();
      }
    }
  });
});

// ========================================================================= 6. V30-3 & V31-1 (One failure, one toast)

interface ProfileSelectVm {
  choose: (i: number) => Promise<void>;
  editing: number | null;
  draft: string;
  finishRename: (save: boolean) => Promise<void>;
}

async function mountProfileSelect(): Promise<{ w: VueWrapper; vm: ProfileSelectVm }> {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] });
  await router.push('/');
  const w = mount(ProfileSelect, { global: { plugins: [router] }, attachTo: document.body });
  mountedWrappers.push(w);
  return { w, vm: w.vm as unknown as ProfileSelectVm };
}

function mountProfileCard(index: number, name: string): VueWrapper {
  const w = mount(ProfileCard, {
    props: {
      index,
      name,
      active: true,
      values: null,
      at: null,
      read: null,
      loadedCount: 0,
      busy: false,
      switching: false,
      calibrating: false,
      canRename: true,
      editing: false,
    },
    attachTo: document.body,
  });
  mountedWrappers.push(w);
  return w;
}

async function editAndSaveCard(w: VueWrapper, nextName: string): Promise<void> {
  await w.setProps({ editing: true });
  await nextTick();
  const input = w.get('input');
  const el = input.element as HTMLInputElement;
  el.value = nextName;
  el.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await nextTick();
  const saveBtn = w.findAll('.pfc__foot button')[1];
  await saveBtn.trigger('click');
}

function errorToasts() {
  return useToast().items.value.filter((it) => it.kind === 'error');
}

describe('V30-3 & V31-1: one failure, one toast through real callers (DESIGN v6.31 §14.6, RG6 v6.31, MW6-60…MW6-62, MW6-64)', () => {
  it('gate refusal: ProfileSelect (switch & rename), ProfilesPage (switch), and ProfileCard (rename) each emit the caller report only', async () => {
    const { device, mkbw } = await connectAndEnable('g60');
    await settle(mkbw.disableWrites());
    const expected = tr('mkbw.refusal.writesOff');

    // 1. ProfileSelect choose(1) -> 1 caller error toast
    const { vm } = await mountProfileSelect();
    clearToasts();
    await settle(vm.choose(1));
    expect(errorToasts().map((it) => it.text)).toEqual([expected]);

    // 2. ProfileSelect finishRename(true) -> 1 caller error toast
    clearToasts();
    vm.editing = 0;
    vm.draft = 'Renamed';
    await settle(vm.finishRename(true));
    expect(errorToasts().map((it) => it.text)).toEqual([expected]);

    // 3. ProfileCard save() -> 0 toasts, form stays open with typed name, inline error WITH role="alert" & aria-invalid="true"
    clearToasts();
    const card = mountProfileCard(0, device.profileNames[0]);
    await editAndSaveCard(card, 'CardRenamed');
    await flushPromises();
    expect(errorToasts()).toEqual([]);
    expect(card.find('input').exists()).toBe(true);
    expect((card.get('input').element as HTMLInputElement).value).toBe('CardRenamed');
    expect(card.get('input').attributes('aria-invalid')).toBe('true');
    const errEl = card.get('.pfc__err');
    expect(errEl.text()).toBe(expected);
    expect(errEl.attributes('role')).toBe('alert');
  });

  it('Lock 1 refusal (WritesDeniedError, V39-R1, kills MW6-62, MW9-42): a reported drop before it leaves no mark, stale lastError is ignored, and localized E3 deniedText shows once via caller (never raw reason or English client message)', async () => {
    const { device, sync, mock } = await connectAndEnable('g60');

    // First cause a reported failing batch so sync.lastError (stale!) is set; flush() rejects as reported (v6.32).
    const perf0 = await settle(mock.getPerformance({ row: 1, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, perf0, 0.05)); // refused by lock 2 -> rule (a) drop toast -> reported
    const e1 = await settle(sync.flush()).then(() => null, (e: unknown) => e);
    expect(isReported(e1)).toBe(true);
    expect(sync.lastError).not.toBeNull();
    const staleLastError = sync.lastError;

    // A clean batch resolves.
    sync.enqueue(makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5));
    await settle(sync.flush());

    // Trigger another reported drop so lastError is non-null right before WritesDeniedError.
    const perfAfter = await settle(mock.getPerformance({ row: 1, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, perfAfter, 0.05));
    const e2 = await settle(sync.flush()).then(() => null, (e: unknown) => e);
    expect(isReported(e2)).toBe(true);
    expect(sync.lastError).toBe(staleLastError);

    // Override beforeBatch to throw Lock 1's WritesDeniedError (silentFailure: runner shows 0 toasts).
    const deniedErr = new WritesDeniedError({ board: '00f00001', reason: 'killed-v631', since: '0.3.2' });
    const expectedText = deniedText(deniedErr.entry);
    expect(expectedText).toBe('Ghi đã bị tắt cho bàn phím này từ bản 0.3.2.');
    sync.setGenericHooks({
      beforeBatch: () => { throw deniedErr; },
    });

    // 0. Direct runGenericBatch outcome.text uses deniedText (kills MW9-42).
    const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };
    const ok = await settle(sync.runGenericBatch([makePerfJob(1, 0, perfAfter, 1.5)], { outcome }));
    expect(ok).toBe(false);
    expect(outcome.reported).toBe(false);
    expect(outcome.text).toBe(expectedText);
    expect(outcome.text).not.toContain('Generic writes denied');
    expect(outcome.text).not.toContain('killed-v631');

    // 1. Switch via ProfileSelect.choose(1): exactly 1 caller error toast carrying deniedText, NOT staleLastError or client message.
    const { vm } = await mountProfileSelect();
    const switchBox = captureRejection(device, 'switchProfile');
    clearToasts();
    await settle(vm.choose(1));
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toBe(expectedText);
    expect((switchBox.err as Error).message).toBe(expectedText);
    expect(errorToasts()[0].text).not.toBe(staleLastError);
    expect(errorToasts()[0].text).not.toContain('Generic writes denied');
    expect(errorToasts()[0].text).not.toContain('killed-v631');

    // 2. Rename via ProfileSelect.finishRename(true): exactly 1 caller error toast with deniedText.
    const renameBox = captureRejection(device, 'renameProfile');
    clearToasts();
    vm.editing = 0;
    vm.draft = 'DeniedName';
    await settle(vm.finishRename(true));
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toBe(expectedText);
    expect((renameBox.err as Error).message).toBe(expectedText);
    expect(errorToasts()[0].text).not.toContain('Generic writes denied');
    expect(errorToasts()[0].text).not.toContain('killed-v631');

    // 3. Rename via ProfileCard: 0 toasts, inline error WITH role="alert" and deniedText.
    clearToasts();
    const card = mountProfileCard(0, device.profileNames[0]);
    await editAndSaveCard(card, 'DeniedCard');
    await flushPromises();
    expect(errorToasts()).toEqual([]);
    expect(card.get('input').attributes('aria-invalid')).toBe('true');
    expect(card.get('.pfc__err').text()).toBe(expectedText);
    expect(card.get('.pfc__err').text()).not.toContain('Generic writes denied');
    expect(card.get('.pfc__err').text()).not.toContain('killed-v631');
    expect(card.get('.pfc__err').attributes('role')).toBe('alert');

    // 4. With an entry whose reason has mkbw.e3.why.* (testKill): both switch and rename show full E3 sentence in vi & en, never raw word.
    const whyKey = 'mkbw.e3.why.testKill';
    const viMap = viAll as unknown as Record<string, string>;
    const enMap = enAll as unknown as Record<string, string>;
    viMap[whyKey] = 'Phát hiện lỗi ghi trên bo mạch này.';
    enMap[whyKey] = 'A write problem was found on this board.';
    try {
      const knownErr = new WritesDeniedError({ all: true, reason: 'testKill', since: '0.3.2' });
      sync.setGenericHooks({
        beforeBatch: () => { throw knownErr; },
      });
      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        const expectedKnown = deniedText(knownErr.entry);
        const expectedWhy = loc === 'vi' ? viMap[whyKey] : enMap[whyKey];
        expect(expectedKnown).toBe(tr('mkbw.e3.denied', { since: '0.3.2', reason: expectedWhy }));
        const outKnown: BatchOutcome = { reported: false, text: '', source: 'other' };
        expect(await settle(sync.runGenericBatch([makePerfJob(1, 0, perfAfter, 1.5)], { outcome: outKnown }))).toBe(false);
        expect(outKnown.text).toBe(expectedKnown);
        expect(outKnown.text).not.toContain('Generic writes denied');
        expect(outKnown.text).not.toContain('testKill');

        clearToasts();
        await settle(vm.choose(1));
        expect(errorToasts().map((it) => it.text)).toEqual([expectedKnown]);

        clearToasts();
        vm.editing = 0;
        vm.draft = `Denied_${loc}`;
        await settle(vm.finishRename(true));
        expect(errorToasts().map((it) => it.text)).toEqual([expectedKnown]);
      }
    } finally {
      delete viMap[whyKey];
      delete enMap[whyKey];
      setLocale('vi');
    }
  });

  it('Lock 2 refusal (drop toast): switch and rename each show exactly 1 drop toast, and ProfileCard inline error has no role="alert"', async () => {
    const { device, mkbw } = await connectAndEnable('g60');
    const { vm } = await mountProfileSelect();

    // 1. Switch out-of-range profile index 4 -> Lock 2 checkProfileSelect UnsafeCommandError (rule a) -> 1 drop toast only.
    clearToasts();
    await settle(vm.choose(4));
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toContain(tr('mkbw.contract.refused'));

    // 2. Rename with interior NUL via ProfileSelect -> Lock 2 checkProfileName UnsafeCommandError (rule a) -> 1 drop toast only.
    clearToasts();
    vm.editing = 0;
    vm.draft = 'a\0b';
    await settle(vm.finishRename(true));
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toContain(tr('mkbw.contract.refused'));

    // 3. Rename with interior NUL via ProfileCard -> 1 drop toast, form open with typed value, aria-invalid="true", NO role="alert".
    clearToasts();
    const card = mountProfileCard(0, device.profileNames[0]);
    await editAndSaveCard(card, 'x\0y');
    await flushPromises();
    expect(errorToasts()).toHaveLength(1);
    expect(card.find('input').exists()).toBe(true);
    expect((card.get('input').element as HTMLInputElement).value).toBe('x\0y');
    expect(card.get('input').attributes('aria-invalid')).toBe('true');
    expect(card.get('.pfc__err').text().length).toBeGreaterThan(0);
    expect(card.get('.pfc__err').attributes('role')).toBeUndefined();
    expect(card.find('[role="alert"]').exists()).toBe(false);
  });

  it('timeout stop and mismatch stop (kills MW6-61 on ProfileSelect choose/finishRename, ProfileCard, and ProfilesPage): exactly 1 stop toast per failure, ProfileCard inline error has no role="alert"', async () => {
    // 1. Switch mismatch stop via ProfileSelect.choose(1) (P3) -> 1 stop toast, NO second "read-back mismatch" toast!
    let reportedSwitchErr: unknown = null;
    {
      const { device, mkbw } = await connectAndEnable('g60', { quirks: { mismatchOn: '02 03 02' } });
      const { vm } = await mountProfileSelect();
      const origSwitch = device.switchProfile.bind(device);
      vi.spyOn(device, 'switchProfile').mockImplementationOnce(async (idx) => {
        try {
          return await origSwitch(idx);
        } catch (err) {
          reportedSwitchErr = err;
          throw err;
        }
      });

      clearToasts();
      await settle(vm.choose(1));
      expect(mkbw.boardStop).not.toBeNull();
      expect(reportedSwitchErr).toBeInstanceOf(ReportedError);
      expect(errorToasts()).toHaveLength(1);
      expect(errorToasts()[0].text).toBe(tr('mkbw.stop.boardToast', { name: device.displayName, what: tr('device.profile') }));
      await device.disconnect({ flush: false });
    }

    // 2. ProfilesPage real `use(1)` click (kills MW6-61 on ProfilesPage.vue):
    //    - when switchProfile rejects with the real ReportedError above -> 0 extra toasts!
    //    - when switchProfile rejects with an unreported Error (gate / Lock 1) -> 1 caller toast!
    {
      vi.useRealTimers();
      pinias.freshPinia();
      clearToasts();
      const aeDevice = useDeviceStore();
      await aeDevice.connectDemo('max');
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/profiles', component: ProfilesPage }] });
      await router.push('/profiles');
      const pageW = mount(ProfilesPage, { global: { plugins: [router] }, attachTo: document.body });
      mountedWrappers.push(pageW);
      await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
      await flushPromises();

      const useBtn1 = () => pageW.findAll('.pfc')[1].find('.pfc__foot button');
      const swSpy = vi.spyOn(aeDevice, 'switchProfile');

      // ReportedError -> ProfilesPage must NOT add a toast.
      clearToasts();
      swSpy.mockRejectedValueOnce(reportedSwitchErr);
      await useBtn1().trigger('click');
      await flushPromises();
      expect(errorToasts()).toEqual([]);

      // Unreported plain Error -> ProfilesPage MUST show 1 caller error toast.
      clearToasts();
      swSpy.mockRejectedValueOnce(new Error('Gate refusal text'));
      await useBtn1().trigger('click');
      await flushPromises();
      expect(errorToasts().map((it) => it.text)).toEqual(['Gate refusal text']);
      await aeDevice.disconnect({ flush: false });
    }

    // 3. Switch timeout stop via ProfileSelect.choose(1) -> 1 stop toast only.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { device, mkbw } = await connectAndEnable('g60', { quirks: { timeoutWriteOn: '02 03 02' } });
      const { vm } = await mountProfileSelect();
      clearToasts();
      await settle(vm.choose(1));
      expect(mkbw.sessionStop?.kind).toBe('timeout');
      expect(errorToasts()).toHaveLength(1);
      await device.disconnect({ flush: false });
    }

    // 4. Rename mismatch stop via ProfileSelect.finishRename(true) (P4, kills MW6-61 on finishRename) -> 1 stop toast only!
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { device, mkbw } = await connectAndEnable('g60', { quirks: { mismatchOn: '02 03 04' } });
      const { vm } = await mountProfileSelect();
      clearToasts();
      vm.editing = 0;
      vm.draft = 'BadWrite';
      await settle(vm.finishRename(true));
      expect(mkbw.boardStop).not.toBeNull();
      expect(errorToasts()).toHaveLength(1);
      expect(errorToasts()[0].text).toBe(tr('mkbw.stop.boardToast', { name: device.displayName, what: tr('device.rename') }));
      await device.disconnect({ flush: false });
    }

    // 5. Rename mismatch stop + timeout stop via ProfileCard (kills MW6-61 on ProfileCard.vue) -> 1 stop toast, no role="alert"!
    for (const quirks of [{ mismatchOn: '02 03 04' }, { timeoutWriteOn: '02 03 04' }] as const) {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { device, sync } = await connectAndEnable('g60', { quirks });
      const card = mountProfileCard(0, device.profileNames[0]);
      clearToasts();
      await editAndSaveCard(card, 'CardStop');
      await settle(sync.waitCurrentBatch());
      await flushPromises();
      await nextTick();
      expect(errorToasts()).toHaveLength(1);
      expect(card.find('input').exists()).toBe(true);
      expect((card.get('input').element as HTMLInputElement).value).toBe('CardStop');
      expect(card.get('input').attributes('aria-invalid')).toBe('true');
      expect(card.get('.pfc__err').text().length).toBeGreaterThan(0);
      expect(card.get('.pfc__err').attributes('role')).toBeUndefined();
      expect(card.find('[role="alert"]').exists()).toBe(false);
      await device.disconnect({ flush: false });
    }
  });

  it('disconnect during batch and during switch key read (kills MW6-60): exactly 1 disconnect toast, no caller toast', async () => {
    // 1. Switch disconnect during 02 03 02 batch via ProfileSelect.choose(1) -> 1 disconnect toast only.
    {
      const { mock } = await connectAndEnable('g60');
      const { vm } = await mountProfileSelect();
      vi.spyOn(mock, 'setActiveProfile').mockImplementationOnce(async () => {
        mock.replug();
        throw new Error('disconnected');
      });
      clearToasts();
      await settle(vm.choose(1));
      expect(errorToasts().map((it) => it.text)).toEqual([tr('device.unsavedLost', { n: 1 })]);
    }

    // 2. Switch disconnect during readLayer0 via ProfileSelect.choose(1) (kills MW6-60 unmarked rejection!) -> 1 disconnect toast only.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { mock } = await connectAndEnable('g60');
      const { vm } = await mountProfileSelect();
      const origRow = mock.getKeymapRow.bind(mock);
      let tripped = false;
      vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
        if (!tripped && layer === 0) {
          tripped = true;
          mock.replug();
          throw new Error('disconnected');
        }
        return origRow(layer, row);
      });
      clearToasts();
      await settle(vm.choose(1));
      expect(tripped).toBe(true);
      expect(errorToasts().map((it) => it.text)).toEqual([tr('device.lost')]);
    }

    // 3. Rename disconnect during 02 03 04 batch via ProfileSelect.finishRename(true) -> 1 disconnect toast only.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { mock } = await connectAndEnable('g60');
      const { vm } = await mountProfileSelect();
      vi.spyOn(mock, 'setProfileName').mockImplementationOnce(async () => {
        mock.replug();
        throw new Error('disconnected');
      });
      clearToasts();
      vm.editing = 0;
      vm.draft = 'LostName';
      await settle(vm.finishRename(true));
      expect(errorToasts().map((it) => it.text)).toEqual([tr('device.unsavedLost', { n: 1 })]);
    }
  });

  it('identity change during batch (V31-1, kills MW6-64): 0 toasts, error screen with error.protocolUnknown is the only report', async () => {
    // 1. Switch identity drift during batch via ProfileSelect.choose(1) -> 0 toasts, status='error', error.protocolUnknown.
    {
      const { device, mock } = await connectAndEnable('g60', { quirks: { secondBoard: '00f09999' } });
      const { vm } = await mountProfileSelect();
      vi.spyOn(mock, 'setActiveProfile').mockImplementationOnce(async () => {
        await mock.getDeviceInfo(); // throws GenericIdentityChangedError
        return 1;
      });
      clearToasts();
      await settle(vm.choose(1));
      expect(useToast().items.value).toEqual([]);
      expect(device.status).toBe('error');
      expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    }

    // 2. Rename identity drift during batch via ProfileSelect.finishRename(true) -> 0 toasts, error.protocolUnknown.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { device, mock } = await connectAndEnable('g60', { quirks: { secondBoard: '00f09999' } });
      const { vm } = await mountProfileSelect();
      vi.spyOn(mock, 'setProfileName').mockImplementationOnce(async () => {
        await mock.getDeviceInfo(); // throws GenericIdentityChangedError
      });
      clearToasts();
      vm.editing = 0;
      vm.draft = 'DriftName';
      await settle(vm.finishRename(true));
      expect(useToast().items.value).toEqual([]);
      expect(device.status).toBe('error');
      expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    }

    // 3. Rename identity drift via ProfileCard -> 0 toasts, inline error without role="alert", error.protocolUnknown.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { device, mock } = await connectAndEnable('g60', { quirks: { secondBoard: '00f09999' } });
      const card = mountProfileCard(0, device.profileNames[0]);
      vi.spyOn(mock, 'setProfileName').mockImplementationOnce(async () => {
        await mock.getDeviceInfo(); // throws GenericIdentityChangedError
      });
      clearToasts();
      await settle((async () => {
        await editAndSaveCard(card, 'DriftCard');
        await flushPromises();
      })());
      await nextTick();
      expect(useToast().items.value).toEqual([]);
      expect(device.status).toBe('error');
      expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
      expect(card.get('.pfc__err').attributes('role')).toBeUndefined();
      expect(card.find('[role="alert"]').exists()).toBe(false);
    }
  });
});

// ========================================================================= 7. V30-4 (storedProfileName & rename verify)

describe('V30-4: storedProfileName and renameProfile read-back (DESIGN v6.31 §14.6, RG6 v6.31, MW6-63)', () => {
  it('storedProfileName matches decodeProfileName(encodeProfileName(name)) across ASCII, UTF-8 boundaries, emoji, and NUL', () => {
    const cases: [string, string][] = [
      ['Gaming', 'Gaming'],
      ['A'.repeat(40), 'A'.repeat(32)],
      ['é'.repeat(17), 'é'.repeat(16)],
      ['a'.repeat(30) + '🚀', 'a'.repeat(30)],
      ['🚀'.repeat(9), '🚀'.repeat(8)],
      ['abc\0', 'abc'],
      ['a\0b', 'ab'],
      ['\0\0', ''],
      ['', ''],
    ];
    for (const [input, expected] of cases) {
      expect(storedProfileName(input), `storedProfileName(${JSON.stringify(input)})`).toBe(expected);
      const wire = new Uint8Array(36);
      wire.set(encodeProfileName(input), 4);
      expect(storedProfileName(input)).toBe(decodeProfileName(wire));
    }
  });

  it('RG6 v6.31 (kills MW6-63): P5 (40 ASCII bytes), P6 ("  " + 17×"é" + "  "), trailing U+0000, no-change skip, and interior U+0000 drop', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    // The 0-frame no-change check below counts every frame: keep the idle profile poll out of it.
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);

    // P5: 40 ASCII bytes -> resolves with no stop, profileNames[0] = first 32 bytes.
    const p5 = 'A'.repeat(40);
    await expect(settle(device.renameProfile(0, p5))).resolves.toBeUndefined();
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(device.profileNames[0]).toBe('A'.repeat(32));

    // Shared no-change check: another 40-byte string with the same first 32 bytes sends 0 frames.
    const framesBeforeNoop = mock.frameLog.length;
    await expect(settle(device.renameProfile(0, 'A'.repeat(32) + 'ZZZZZZZZ'))).resolves.toBeUndefined();
    expect(mock.frameLog.length).toBe(framesBeforeNoop);

    // P6: two spaces + 17 × "é" + two spaces -> resolves with no stop, profileNames[0] = 16 × "é" (32 bytes).
    const p6 = `  ${'é'.repeat(17)}  `;
    await expect(settle(device.renameProfile(0, p6))).resolves.toBeUndefined();
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(device.profileNames[0]).toBe('é'.repeat(16));

    // Name ending in U+0000 -> resolves with no stop, profileNames[0] = name without trailing NUL.
    await expect(settle(device.renameProfile(0, 'Gaming\0'))).resolves.toBeUndefined();
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(device.profileNames[0]).toBe('Gaming');

    // Interior U+0000 -> still refused by Lock 2 (rule a drop, NOT a stop), profileNames[0] unchanged.
    clearToasts();
    let err: unknown = null;
    try {
      await settle(device.renameProfile(0, 'Bad\0Name'));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ReportedError);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(device.profileNames[0]).toBe('Gaming');
    expect(errorToasts()).toHaveLength(1);
  });
});

// ========================================================================= 8. v6.32–v6.33: flush() contract, per-call outcome, session gate

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

/** The rejection of `p`, or null when it resolves. */
function caught(p: Promise<unknown>): Promise<unknown> {
  return p.then(() => null, (e: unknown) => e);
}

/** 'pending' while `p` has not settled after a few microtask turns. */
async function stateOf(p: Promise<unknown>): Promise<unknown> {
  await flushMicrotasks();
  return Promise.race([p, Promise.resolve('pending')]);
}

type Req = ArrayLike<number>;

function isLayer0Read(req: Req): boolean {
  return req[0] === 0x03 && req[1] === 0x01 && req[2] === 0x00;
}

function isSwitchWrite(req: Req): boolean {
  return req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x02;
}

function isRenameWrite(req: Req): boolean {
  return req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x04;
}

/** Spy on device.switchProfile / renameProfile once and keep the rejection the caller saw. */
function captureRejection(device: ReturnType<typeof useDeviceStore>, method: 'switchProfile' | 'renameProfile'): { err: unknown } {
  const box: { err: unknown } = { err: null };
  const orig = (device[method] as (...a: unknown[]) => Promise<void>).bind(device);
  vi.spyOn(device, method).mockImplementationOnce((async (...args: unknown[]) => {
    try {
      return await orig(...args);
    } catch (e) {
      box.err = e;
      throw e;
    }
  }) as never);
  return box;
}

describe('G-C2a-1/2: a generic switch whose write or read-back fails follows nothing (reviewer 78234ec, C2-10, C2-12)', () => {
  const cases: ReadonlyArray<readonly [string, GenericMockOptions['quirks']]> = [
    ['read-back mismatch, board stop', { mismatchOn: '02 03 02' }],
    ['write timeout, session stop', { timeoutWriteOn: '02 03 02' }],
  ];
  for (const [what, quirks] of cases) {
    it(`${what}: rejects reported with one stop toast; activeProfile, layer0, listeners and history untouched; no layer-0 read`, async () => {
      const { device, mkbw, history, mock } = await connectAndEnable('g60', { latencyMs: 0, quirks });
      // The mismatch leaves the keyboard on another profile; the idle poll may follow it later (read only). This test
      // checks what the failed switch itself did, so the poll stays idle.
      const showPage = pauseProfilePoll();
      onTestFinished(showPage);
      const layer0Before = [...device.layer0];
      expect(layer0Before.length).toBeGreaterThan(0);
      history.push({ label: 'before switch', undo: vi.fn(), redo: vi.fn() });
      const listener = vi.fn();
      const off = device.onProfileChanged(listener);
      try {
        const { vm } = await mountProfileSelect();
        const box = captureRejection(device, 'switchProfile');
        const start = mock.frameLog.length;
        clearToasts();
        await settle(vm.choose(1));

        expect(isReported(box.err)).toBe(true);
        if (quirks && 'mismatchOn' in quirks) expect(mkbw.boardStop).not.toBeNull();
        else expect(mkbw.sessionStop?.kind).toBe('timeout');
        expect(errorToasts()).toHaveLength(1);
        expect(useToast().items.value.some((it) => it.kind === 'success')).toBe(false);
        expect(device.activeProfile).toBe(0);
        expect(listener).not.toHaveBeenCalled();
        expect(device.layer0).toEqual(layer0Before);
        expect(history.undoLabel).toBe('before switch');
        const frames = mock.frameLog.slice(start);
        const idxWrite = frames.findIndex((e) => isSwitchWrite(e.req));
        expect(idxWrite).toBeGreaterThanOrEqual(0);
        expect(frames.slice(idxWrite).some((e) => isLayer0Read(e.req))).toBe(false);
      } finally {
        off();
      }
    });
  }
});

describe('v6.32 flush() contract (G-C2a-3, G-C2a-4, V32-1, V32-2; RG6 v6.32 (a)–(c))', () => {
  it('G-C2a-3: a flush that waited for a board-stopped batch rejects with that batch\'s text as ReportedError, like its owner', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5, { verify: async () => false }));
    const owner = caught(sync.flush());
    expect(sync.busy()).toBe(true);
    const waiter = caught(sync.flush());
    const [eo, ew] = await settle(Promise.all([owner, waiter]));
    expect(mkbw.boardStop).not.toBeNull();
    expect(isReported(eo)).toBe(true);
    expect(isReported(ew)).toBe(true);
    expect((ew as Error).message).toBe((eo as Error).message);
    expect(errorToasts()).toHaveLength(1);
  });

  it('(a) G-C2a-4: under a hold, a waiter of a board-stopped batch with nothing queued rejects as ReportedError; with an edit queued, sync.held plain', async () => {
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const perf2 = await settle(mock.getPerformance({ row: 2, col: 0 }));

    // Rule 1 (a successful batch): a hold taken while it runs, an edit queued under the hold -> sync.held, plain.
    sync.enqueue(makePerfJob(2, 0, perf2, perf2.normalPress === 1.5 ? 2.0 : 1.5));
    const ok = caught(sync.flush());
    const release1 = sync.hold();
    const heldWaiter = caught(sync.flush());
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.2 ? 1.3 : 1.2));
    const [eOk, eHeld] = await settle(Promise.all([ok, heldWaiter]));
    expect(eOk).toBeNull();
    expect(eHeld).toBeInstanceOf(Error);
    expect((eHeld as Error).message).toBe(tr('sync.held'));
    expect(isReported(eHeld)).toBe(false);
    release1();
    await settle(sync.flush());

    // Rule 3 under a hold: the waited batch ends in a board stop, nothing queued -> its text, reported.
    const perfNow = await settle(mock.getPerformance({ row: 1, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, perfNow, perfNow.normalPress === 1.5 ? 2.0 : 1.5, { verify: async () => false }));
    const owner = caught(sync.flush());
    const release2 = sync.hold();
    const waiter = caught(sync.flush());
    const [eo, ew] = await settle(Promise.all([owner, waiter]));
    release2();
    expect(mkbw.boardStop).not.toBeNull();
    expect(isReported(eo)).toBe(true);
    expect(ew).toBeInstanceOf(ReportedError);
    expect((ew as Error).message).toBe((eo as Error).message);
  });

  it('(b) V32-1: a switch whose pre-flush ends in a board stop, in drops only, or in lock 1\'s refusal shows exactly one toast', async () => {
    // Board stop: the stop toast only; the switch rejects reported.
    {
      const { device, sync, mkbw, mock } = await connectAndEnable('g60');
      const { vm } = await mountProfileSelect();
      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5, { verify: async () => false }));
      const box = captureRejection(device, 'switchProfile');
      clearToasts();
      await settle(vm.choose(1));
      expect(mkbw.boardStop).not.toBeNull();
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts()).toHaveLength(1);
      expect(device.activeProfile).toBe(0);
      await device.disconnect({ flush: false });
    }
    // Drops only (lock 2): the drop toast only.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { device, sync, mkbw, mock } = await connectAndEnable('g60');
      const { vm } = await mountProfileSelect();
      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      sync.enqueue(makePerfJob(1, 0, perf, 0.05));
      const box = captureRejection(device, 'switchProfile');
      clearToasts();
      await settle(vm.choose(1));
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts()).toHaveLength(1);
      expect(device.activeProfile).toBe(0);
      await device.disconnect({ flush: false });
    }
    // Lock 1's refusal: plain, the caller's toast with lock 1's text is the only one.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { device, sync, mock } = await connectAndEnable('g60');
      const { vm } = await mountProfileSelect();
      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      const deniedErr = new WritesDeniedError({ board: '00f00001', reason: 'killed-v632', since: '0.3.2' });
      sync.setGenericHooks({ beforeBatch: () => { throw deniedErr; } });
      sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
      const box = captureRejection(device, 'switchProfile');
      clearToasts();
      await settle(vm.choose(1));
      expect(box.err).toBeInstanceOf(Error);
      expect(isReported(box.err)).toBe(false);
      expect(errorToasts().map((it) => it.text)).toEqual([deniedText(deniedErr.entry)]);
      expect(device.activeProfile).toBe(0);
    }
  });

  it('(c) V32-2: two flushes wait for one drops-only batch; the first writes the edit queued meanwhile; the second answers with that later batch', async () => {
    const { sync, mock } = await connectAndEnable('g60');
    const p10 = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const p20 = await settle(mock.getPerformance({ row: 2, col: 0 }));
    const good = p20.normalPress === 1.5 ? 2.0 : 1.5;

    // The later write succeeds -> both waiters resolve.
    sync.enqueue(makePerfJob(1, 0, p10, 0.05));
    const owner = caught(sync.flush());
    const w1 = caught(sync.flush());
    const w2 = caught(sync.flush());
    sync.enqueue(makePerfJob(2, 0, p20, good));
    const [eo, e1, e2] = await settle(Promise.all([owner, w1, w2]));
    expect(isReported(eo)).toBe(true);
    expect(e1).toBeNull();
    expect(e2).toBeNull();
    expect((await settle(mock.getPerformance({ row: 2, col: 0 }))).normalPress).toBeCloseTo(good, 3);

    // The later write fails too -> both waiters reject with the LATER batch's text, not the first one's.
    const p30 = await settle(mock.getPerformance({ row: 3, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, p10, 0.05));
    const owner2 = caught(sync.flush());
    const w3 = caught(sync.flush());
    const w4 = caught(sync.flush());
    sync.enqueue(makePerfJob(3, 0, p30, 0.04));
    const [eo2, e3, e4] = await settle(Promise.all([owner2, w3, w4]));
    expect(eo2).toBeInstanceOf(Error);
    expect(e3).toBeInstanceOf(Error);
    expect(e4).toBeInstanceOf(Error);
    expect((e4 as Error).message).toBe((e3 as Error).message);
    expect((e4 as Error).message).not.toBe((eo2 as Error).message);
    expect((e4 as Error).message).toContain('Travel 3,0');
  });

  it('G-C2a-3 / V32-4 / V32-R3 on AE64: a waiter of a batch with nothing left to retry rejects as ReportedError with the owner\'s text; one with a retry left writes it and resolves', async () => {
    vi.useRealTimers();
    const device = useDeviceStore();
    await device.connectDemo('max');
    const sync = useSyncStore();
    expect(device.activeProfile).toBe(0);
    clearToasts();

    // Other-profile drop: nothing left to retry -> reported (v6.32 V32-4).
    const otherProfile: SyncJob = { key: 'ae:other', profile: 1, label: 'Other profile edit', write: async () => undefined };
    sync.enqueue(otherProfile);
    const owner = caught(sync.flush());
    const waiter = caught(sync.flush());
    const [eo, ew] = await Promise.all([owner, waiter]);
    expect(eo).toBeInstanceOf(ReportedError);
    expect(isReported(eo)).toBe(true);
    expect(ew).toBeInstanceOf(ReportedError);
    expect(isReported(ew)).toBe(true);
    expect((ew as Error).message).toBe((eo as Error).message);

    // A transient failure: the entry is retried by the waiter, which then resolves.
    let calls = 0;
    const flaky: SyncJob = {
      key: 'ae:flaky',
      label: 'Flaky edit',
      write: async () => {
        calls++;
        if (calls === 1) throw new Error('flaky once');
      },
    };
    sync.enqueue(flaky);
    const owner2 = caught(sync.flush());
    const waiter2 = caught(sync.flush());
    const [eo2, ew2] = await Promise.all([owner2, waiter2]);
    expect(eo2).toBeInstanceOf(Error);
    expect(ew2).toBeNull();
    expect(calls).toBe(2);
    expect(sync.pendingCount()).toBe(0);
  });
});

describe('v6.33 V32-R2: a flush batch whose promise rejects (RG6 v6.33 (g), MW6-73)', () => {
  it('a waiter with an edit queued writes it; one without waits for a later holder, then rejects plain with the message', async () => {
    const { sync, mock } = await connectAndEnable('g60');
    const p10 = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const p20 = await settle(mock.getPerformance({ row: 2, col: 0 }));

    // 1. With an edit queued meanwhile: the waiter writes it and resolves.
    {
      const boom = deferred<boolean>();
      vi.spyOn(sync, 'runGenericBatch').mockImplementationOnce(() => boom.promise);
      sync.enqueue(makePerfJob(1, 0, p10, p10.normalPress === 1.5 ? 2.0 : 1.5));
      const owner = caught(sync.flush());
      const waiter = caught(sync.flush());
      const good = p20.normalPress === 1.5 ? 2.0 : 1.5;
      sync.enqueue(makePerfJob(2, 0, p20, good));
      boom.reject(new Error('kaboom'));
      const [eo, ew] = await settle(Promise.all([owner, waiter]));
      // v6.34 (V34-1): the owner reports the rejection itself.
      expect((eo as Error).message).toBe(tr('sync.unexpected'));
      expect(isReported(eo)).toBe(true);
      expect(ew).toBeNull();
      expect(sync.state).not.toBe('writing');
      expect((await settle(mock.getPerformance({ row: 2, col: 0 }))).normalPress).toBeCloseTo(good, 3);
    }

    // 2. Nothing queued, and a later slot holder takes `running` before the waiter wakes: the waiter waits for it,
    //    then rejects plain with the rejected batch's message.
    {
      const boom = deferred<boolean>();
      vi.spyOn(sync, 'runGenericBatch').mockImplementationOnce(() => boom.promise);
      sync.enqueue(makePerfJob(1, 0, p10, p10.normalPress === 1.2 ? 1.3 : 1.2));
      const owner = caught(sync.flush());
      const holderGate = deferred();
      const holder = sync.runGenericExclusive(() => null, () => holderGate.promise);
      const waiter = caught(sync.flush());
      clearToasts();
      boom.reject(new Error('kaboom 2'));
      expect(((await settle(owner)) as Error).message).toBe(tr('sync.unexpected'));
      expect(sync.busy()).toBe(true);
      expect(await stateOf(waiter)).toBe('pending');
      holderGate.resolve();
      await settle(holder);
      const ew = await settle(waiter);
      expect(ew).toBeInstanceOf(ReportedError);
      expect((ew as Error).message).toBe(tr('sync.unexpected'));
      expect(sync.state).not.toBe('writing');
      expect(errorToasts().map((it) => it.text)).toEqual([tr('sync.unexpected')]);
      expect(sync.lastErrorDetail).toBe('kaboom 2');
    }
  });
});

describe('v6.33 V32-R4: a switch or rename never writes after its session ended (RG6 v6.33 (h), MW6-74, MW6-75)', () => {
  for (const action of ['switch', 'rename'] as const) {
    it(`${action} waiting behind a held slot, then a disconnect: 0 frames, reported, the disconnect toast only`, async () => {
      const { device, sync, mock } = await connectAndEnable('g60');
      const { vm } = await mountProfileSelect();
      const card = action === 'rename' ? mountProfileCard(0, device.profileNames[0]) : null;
      const gate = deferred();
      const holder = sync.runGenericExclusive(() => null, () => gate.promise);
      await flushMicrotasks();
      const box = captureRejection(device, action === 'switch' ? 'switchProfile' : 'renameProfile');
      const start = mock.frameLog.length;
      let pending: Promise<unknown> = Promise.resolve();
      if (action === 'switch') pending = vm.choose(1);
      else await editAndSaveCard(card!, 'AfterGone');
      await flushMicrotasks();
      clearToasts();
      mock.replug();
      await flushMicrotasks();
      gate.resolve();
      await settle(holder);
      await settle(pending);
      await flushPromises();
      await nextTick();

      expect(mock.frameLog.slice(start).some((e) => isSwitchWrite(e.req) || isRenameWrite(e.req))).toBe(false);
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts().map((it) => it.text)).toEqual([tr('device.lost')]);
      if (card) expect(card.find('[role="alert"]').exists()).toBe(false);
    });

    it(`${action} waiting behind an old holder kept across a reconnect: 0 frames on the new session, reported`, async () => {
      const { device, sync, mkbw, mock } = await connectAndEnable('g60');
      const { vm } = await mountProfileSelect();
      const gate = deferred();
      const holder = sync.runGenericExclusive(() => null, () => gate.promise);
      await flushMicrotasks();
      const box = captureRejection(device, action === 'switch' ? 'switchProfile' : 'renameProfile');
      let pending: Promise<unknown>;
      if (action === 'switch') {
        pending = vm.choose(1);
      } else {
        vm.editing = 0;
        vm.draft = 'OldSession';
        pending = vm.finishRename(true);
      }
      await flushMicrotasks();
      mock.replug();
      await flushMicrotasks();

      // A new session on another keyboard, writes on, idle.
      await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
      const mock2 = device.transport as GenericMockTransport;
      expect(mock2).not.toBe(mock);
      await settle(mkbw.takeOptInBackup());
      expect(mkbw.enableWrites().ok).toBe(true);
      const start2 = mock2.frameLog.length;
      clearToasts();

      gate.resolve();
      await settle(holder);
      await settle(pending);
      await flushPromises();

      expect(mock2.frameLog.slice(start2).some((e) => isSwitchWrite(e.req) || isRenameWrite(e.req))).toBe(false);
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts()).toEqual([]);
      expect(device.activeProfile).toBe(0);
    });
  }

  it('a session change during the switch\'s pre-flush, with the new session busy: reported, not refuseWhileBusy\'s toast', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const { vm } = await mountProfileSelect();
    const gate = deferred();
    const holder = sync.runGenericExclusive(() => null, () => gate.promise);
    await flushMicrotasks();
    const box = captureRejection(device, 'switchProfile');
    const pending = vm.choose(1);
    await flushMicrotasks();
    mock.replug();
    await flushMicrotasks();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const mock2 = device.transport as GenericMockTransport;
    await settle(mkbw.takeOptInBackup());
    expect(mkbw.enableWrites().ok).toBe(true);
    const releaseBusy = device.holdExclusive();
    const start2 = mock2.frameLog.length;
    clearToasts();
    try {
      gate.resolve();
      await settle(holder);
      await settle(pending);
      await flushPromises();
    } finally {
      releaseBusy();
    }
    expect(isReported(box.err)).toBe(true);
    expect(errorToasts()).toEqual([]);
    expect(mock2.frameLog.slice(start2).some((e) => isSwitchWrite(e.req))).toBe(false);
  });
});

describe('v6.32 V32-3: a reported end of an ended session never marks a later batch\'s failure (RG6 v6.32 (d), MW6-69)', () => {
  it('session 1\'s batch ends reported by a disconnect; session 2\'s switch ends in lock 1\'s refusal: its caller\'s toast shows, once', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');

    // 1. A batch of session 1 that ends reported because the keyboard goes during its write.
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async () => {
      mock.replug();
      throw new Error('disconnected');
    });
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
    const e1 = await settle(caught(sync.flush()));
    expect(isReported(e1)).toBe(true);
    expect(device.connected).toBe(false);

    // 2. Reconnect: session 2 on another keyboard, writes on.
    await settle(device.connectGenericMock('g12', { latencyMs: 0 }));
    await settle(mkbw.takeOptInBackup());
    expect(mkbw.enableWrites().ok).toBe(true);

    // 3. Session 2's switch: its batch ends in lock 1's refusal, which shows nothing itself.
    const deniedErr = new WritesDeniedError({ board: '00f00001', reason: 'killed-v632d', since: '0.3.2' });
    sync.setGenericHooks({ beforeBatch: () => { throw deniedErr; } });
    const { vm } = await mountProfileSelect();
    const box = captureRejection(device, 'switchProfile');
    clearToasts();
    await settle(vm.choose(1));
    await flushPromises();

    // 4. The caller's toast is the only report, shown once.
    expect(box.err).toBeInstanceOf(Error);
    expect(isReported(box.err)).toBe(false);
    expect(errorToasts().map((it) => it.text)).toEqual([deniedText(deniedErr.entry)]);
    expect(device.activeProfile).toBe(0);
  });
});

describe('S2F-3 guard across reset() (reviewer pin on v6.33: batches never overlap, so outcomes never cross)', () => {
  it('a batch in flight, reset(), then a second runGenericBatch: rejects at once with the S2F-3 text, 0 frames, onDrop called', async () => {
    const { sync, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const perf2 = await settle(mock.getPerformance({ row: 2, col: 0 }));
    const hold = deferred<boolean>();
    const entered = deferred();
    const first = caught(sync.runGenericBatch([makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5, {
      verify: async () => {
        entered.resolve();
        return hold.promise;
      },
    })]));
    await settle(entered.promise);

    sync.reset();
    const start = mock.frameLog.length;
    const onDrop = vi.fn();
    const second = caught(sync.runGenericBatch([makePerfJob(2, 0, perf2, perf2.normalPress === 1.5 ? 2.0 : 1.5, { onDrop })]));
    expect(await stateOf(second)).toBeInstanceOf(Error);
    expect(((await second) as Error).message).toBe(tr('mkbw.contract.refused'));
    expect(mock.frameLog.length).toBe(start);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop.mock.calls[0][0]).toContain(tr('mkbw.contract.refused'));

    hold.resolve(true);
    await settle(first);
  });
});

describe('v6.34 V34-1: a flush batch that rejects is reported once and frees the pill (RG6 v6.34 (k1), (k2), MW6-80…MW6-82)', () => {
  it('(k1) a batch in flight, reset(), then a queued edit flushed into the guard: one S2F-3 toast, 0 frames, onDrop, pill not writing, waiter reported', async () => {
    const { sync, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const perf2 = await settle(mock.getPerformance({ row: 2, col: 0 }));
    const hold = deferred<boolean>();
    const entered = deferred();
    const first = caught(sync.runGenericBatch([makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5, {
      verify: async () => {
        entered.resolve();
        return hold.promise;
      },
    })]));
    await settle(entered.promise);
    sync.reset();

    const onDrop = vi.fn();
    sync.enqueue(makePerfJob(2, 0, perf2, perf2.normalPress === 1.5 ? 2.0 : 1.5, { onDrop }));
    const start = mock.frameLog.length;
    clearToasts();
    const owner = caught(sync.flush());
    const waiter = caught(sync.flush());
    const [eo, ew] = await settle(Promise.all([owner, waiter]));

    const refused = tr('mkbw.contract.refused');
    expect(errorToasts().map((it) => it.text)).toEqual([refused]);
    expect(mock.frameLog.length).toBe(start);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(sync.state).not.toBe('writing');
    expect(sync.lastProblem).toBe(refused);
    expect(sync.lastError).toBe(refused);
    expect(isReported(eo)).toBe(true);
    expect(isReported(ew)).toBe(true);
    expect((ew as Error).message).toBe(refused);

    hold.resolve(true);
    await settle(first);
  });

  it('(k2) the runner throws TypeError(\'x\'): one sync.unexpected toast, \'x\' only in lastErrorDetail, pill not writing', async () => {
    const { sync, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    vi.spyOn(sync, 'runGenericBatch').mockImplementationOnce(async () => { throw new TypeError('x'); });
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
    clearToasts();
    // The debounced flush: no caller exists to show anything.
    await settle(new Promise((r) => setTimeout(r, 1000)));
    expect(errorToasts().map((it) => it.text)).toEqual([tr('sync.unexpected')]);
    expect(useToast().items.value.some((it) => it.text.includes('x') && it.text !== tr('sync.unexpected'))).toBe(false);
    expect(sync.lastErrorDetail).toBe('x');
    expect(sync.lastError).toBe(tr('sync.unexpected'));
    expect(sync.lastProblem).toBe(tr('sync.unexpected'));
    expect(sync.state).not.toBe('writing');
  });
});

/**
 * Wrap the MKB-W store's sync hooks when it registers them (call before connectAndEnable, on a fresh pinia), so a test
 * can make one hook throw.
 */
function interceptHooks(wrap: (h: GenericBatchHooks) => GenericBatchHooks): void {
  const sync = useSyncStore();
  const orig = sync.setGenericHooks;
  vi.spyOn(sync, 'setGenericHooks').mockImplementation((h: GenericBatchHooks) => orig(wrap(h)));
}

function writeFramesSince(mock: GenericMockTransport, start: number): number {
  return mock.frameLog.slice(start).filter((e) => isWriteCommand(e.req)).length;
}

describe('v6.35 V34-R1: a stale flush owner touches nothing of the new session (RG6 v6.35 (l), MW6-83)', () => {
  it('(l) a flush batch rejects after a reconnect while a new-session batch runs: state stays writing, no stale toast, ReportedError(sync.lost)', async () => {
    const { device, sync, mkbw } = await connectAndEnable('g60');
    const mock = device.transport as GenericMockTransport;
    const boom = deferred<boolean>();
    vi.spyOn(sync, 'runGenericBatch').mockImplementationOnce(() => boom.promise);
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
    const staleOwner = caught(sync.flush());

    mock.replug();
    await flushMicrotasks();
    await settle(device.connectGenericMock('g12', { latencyMs: 0 }));
    const mock2 = device.transport as GenericMockTransport;
    await settle(mkbw.takeOptInBackup());
    expect(mkbw.enableWrites().ok).toBe(true);

    const gate = deferred<boolean>();
    const entered = deferred();
    const perf2 = await settle(mock2.getPerformance({ row: 1, col: 0 }));
    const press2 = perf2.normalPress === 1.5 ? 2.0 : 1.5;
    const next2: Performance = { ...perf2, normalPress: press2, normalRelease: press2 };
    sync.enqueue(makePerfJob(1, 0, perf2, press2, {
      verify: async (t) => {
        entered.resolve();
        await gate.promise;
        return perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next2);
      },
    }));
    const fresh = caught(sync.flush());
    await settle(entered.promise);
    expect(sync.state).toBe('writing');
    clearToasts();

    boom.reject(new TypeError('stale boom'));
    const es = await settle(staleOwner);
    expect(es).toBeInstanceOf(ReportedError);
    expect((es as Error).message).toBe(tr('sync.lost'));
    expect(sync.state).toBe('writing');
    expect(useToast().items.value).toEqual([]);
    expect(sync.lastErrorDetail).not.toBe('stale boom');

    gate.resolve(true);
    expect(await settle(fresh)).toBeNull();
    expect(sync.state).not.toBe('writing');
  });
});

describe('v6.35 V34-R2: an error from the runner\'s own code (RG6 v6.35 (m), (o), MW6-84…MW6-86, MW6-88…MW6-90)', () => {
  it('(m) the log hook throws on the first ok record: a session stop, sync.unexpected in toast and lastError, entries stray, later edits send nothing', async () => {
    let thrown = false;
    interceptHooks((h) => ({
      ...h,
      recordWriteLog: (log) => {
        if (!thrown && log.result === 'ok') {
          thrown = true;
          throw new TypeError('raw-x');
        }
        h.recordWriteLog?.(log);
      },
    }));
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
    clearToasts();
    const e = await settle(caught(sync.flush()));

    expect(thrown).toBe(true);
    expect(isReported(e)).toBe(true);
    expect(mkbw.sessionStop).not.toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect(errorToasts().map((it) => it.text)).toEqual([tr('sync.unexpected')]);
    expect(useToast().items.value.some((it) => it.text.includes('raw-x'))).toBe(false);
    expect(sync.lastError).toBe(tr('sync.unexpected'));
    expect(sync.lastErrorDetail).toBe('raw-x');
    expect(mkbw.journal.length).toBeGreaterThan(0);
    expect(mkbw.journal.every((j) => j.state === 'stray')).toBe(true);

    const start = mock.frameLog.length;
    const perfNow = await settle(mock.getPerformance({ row: 2, col: 0 }));
    sync.enqueue(makePerfJob(2, 0, perfNow, perfNow.normalPress === 1.5 ? 2.0 : 1.5));
    await settle(caught(sync.flush()));
    expect(writeFramesSince(mock, start)).toBe(0);
  });

  it('(m) a journal hook throws after the commits were sent: a session stop, on-commit entries uncertain', async () => {
    let armed = true;
    interceptHooks((h) => ({
      ...h,
      journalRemove: (id) => {
        if (armed) {
          armed = false;
          throw new TypeError('journal-x');
        }
        h.journalRemove?.(id);
      },
    }));
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const commitsBefore = mock.frameLog.filter((f) => f.req[0] === 0x02 && f.req[1] === 0x02).length;
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
    clearToasts();
    const e = await settle(caught(sync.flush()));

    expect(armed).toBe(false);
    expect(mock.frameLog.filter((f) => f.req[0] === 0x02 && f.req[1] === 0x02).length).toBeGreaterThan(commitsBefore);
    expect(isReported(e)).toBe(true);
    expect(mkbw.sessionStop).not.toBeNull();
    expect(errorToasts().map((it) => it.text)).toEqual([tr('sync.unexpected')]);
    expect(mkbw.journal.length).toBeGreaterThan(0);
    expect(mkbw.journal.every((j) => j.state === 'uncertain')).toBe(true);
  });

  it('(m) a hook throws before the first write: the jobs drop with sync.unexpected, no stop, 0 write frames', async () => {
    let thrown = false;
    interceptHooks((h) => ({
      ...h,
      recordWriteLog: (log) => {
        if (!thrown) {
          thrown = true;
          throw new TypeError('raw-early');
        }
        h.recordWriteLog?.(log);
      },
    }));
    const { sync, mkbw, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    // A job without verify is refused by the contract check, whose write-log record is the first hook call.
    const bad: SyncJob = { ...makePerfJob(2, 0, perf, 1.7), key: 'perf:0:bad' };
    delete (bad as { verify?: unknown }).verify;
    const onDrop = vi.fn();
    sync.enqueue(bad);
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5, { onDrop }));
    const start = mock.frameLog.length;
    clearToasts();
    const e = await settle(caught(sync.flush()));

    expect(thrown).toBe(true);
    expect(e).toBeInstanceOf(Error);
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect(writeFramesSince(mock, start)).toBe(0);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(String(onDrop.mock.calls[0][0])).toContain(tr('sync.unexpected'));
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toContain(tr('sync.unexpected'));
    expect(useToast().items.value.some((it) => it.text.includes('raw-early'))).toBe(false);
    expect(sync.lastErrorDetail).toBe('raw-early');
  });

  it('(m) the log hook throws on every call and onRefusalStop throws at entry: still a session stop, one toast, later edits send nothing', async () => {
    interceptHooks((h) => ({
      ...h,
      recordWriteLog: () => { throw new TypeError('log-always'); },
      onRefusalStop: () => { throw new TypeError('stop-hook'); },
    }));
    const { sync, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
    clearToasts();
    const e = await settle(caught(sync.flush()));

    expect(isReported(e)).toBe(true);
    expect(mock.genericStopped).not.toBeNull();
    expect(errorToasts().map((it) => it.text)).toEqual([tr('sync.unexpected')]);
    expect(sync.lastError).toBe(tr('sync.unexpected'));

    const start = mock.frameLog.length;
    const perfNow = await settle(mock.getPerformance({ row: 2, col: 0 }));
    sync.enqueue(makePerfJob(2, 0, perfNow, perfNow.normalPress === 1.5 ? 2.0 : 1.5));
    await settle(caught(sync.flush()));
    expect(writeFramesSince(mock, start)).toBe(0);
  });

  it('(o) a disconnect during a batch, then the next unguarded hook throws: only the disconnect toast, outcome sync.lost', async () => {
    let thrown = false;
    interceptHooks((h) => ({
      ...h,
      recordWriteLog: (log) => {
        if (!thrown && log.result === 'ok') {
          thrown = true;
          throw new TypeError('after-gone');
        }
        h.recordWriteLog?.(log);
      },
    }));
    const { sync, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const next: Performance = { ...perf, normalPress: perf.normalPress === 1.5 ? 2.0 : 1.5, normalRelease: perf.normalPress === 1.5 ? 2.0 : 1.5 };
    sync.enqueue(makePerfJob(1, 0, perf, next.normalPress, {
      verify: async (t) => {
        const ok = perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next);
        mock.replug();
        return ok;
      },
    }));
    clearToasts();
    const e = await settle(caught(sync.flush()));

    expect(thrown).toBe(true);
    expect(e).toBeInstanceOf(ReportedError);
    expect((e as Error).message).toBe(tr('sync.lost'));
    expect(useToast().items.value.some((it) => it.text === tr('sync.unexpected'))).toBe(false);
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toBe(tr('device.unsavedLost', { n: 1 }));
  });

  it('(p) V36-1 / V36-R1 (kills MW6-91, MW6-92): runner own error after a sent frame records sessionStop.kind === \'unexpected\' and logs result === \'unexpected\'; a Lock-2 refused step-5 commit records sessionStop.kind === \'refused\'', async () => {
    // 1. Runner own error after a sent frame -> sessionStop.kind === 'unexpected', writeLog result === 'unexpected', reason/toast stay sync.unexpected.
    {
      let thrown = false;
      interceptHooks((h) => ({
        ...h,
        recordWriteLog: (log) => {
          if (!thrown && log.result === 'ok') {
            thrown = true;
            throw new TypeError('raw-p');
          }
          h.recordWriteLog?.(log);
        },
      }));
      const { device, sync, mkbw, mock } = await connectAndEnable('g60');
      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
      clearToasts();
      const e = await settle(caught(sync.flush()));

      expect(thrown).toBe(true);
      expect(isReported(e)).toBe(true);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop?.kind).toBe('unexpected');
      expect(mkbw.sessionStop?.reason).toBe(tr('sync.unexpected'));
      expect(errorToasts().map((it) => it.text)).toEqual([tr('sync.unexpected')]);
      const runnerLog = mkbw.writeLog.find((l) => l.target === 'runner');
      expect(runnerLog?.result).toBe('unexpected');
      expect(mkbw.buildWriteReport().payload.writeLog.find((l) => l.target === 'runner')?.result).toBe('unexpected');
      await device.disconnect({ flush: false });
    }

    // 2. Lock-2 refused step-5 commit (unacknowledged save group) -> sessionStop.kind === 'refused'.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { sync, mkbw, mock } = await connectAndEnable('g60');
      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      const origCommit = mock.commit.bind(mock);
      vi.spyOn(mock, 'commit').mockImplementationOnce(() => origCommit(SAVE_GROUP.LIGHTING));

      sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
      clearToasts();
      const e = await settle(caught(sync.flush()));

      expect(isReported(e)).toBe(true);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop?.kind).toBe('refused');
      expect(mkbw.sessionStop?.reason).toBe(tr('mkbw.stop.refusalSessionToast', { what: 'Travel 1,0' }));
      expect(errorToasts().map((it) => it.text)).toEqual([tr('mkbw.stop.refusalSessionToast', { what: 'Travel 1,0' })]);
    }
  });

  it('(q) V37-1 (kills MW6-93): buildWriteReport includes sessionStop { at, kind } with no reason for F4, refused, and V34-R2 unexpected stops, and null after reconnect', async () => {
    // 1. F4 stop -> report.payload.sessionStop has kind 'f4' + at, no reason; reconnect -> null.
    {
      const { device, sync, mkbw, mock } = await connectAndEnable('g60');
      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      const nextPress = perf.normalPress === 1.5 ? 2.0 : 1.5;
      const next: Performance = { ...perf, normalPress: nextPress, normalRelease: nextPress };
      sync.enqueue(makePerfJob(1, 0, perf, nextPress, {
        verify: async (t) => {
          const ok = perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next);
          mock.setHardwareProfile(1);
          return ok;
        },
      }));
      await settle(caught(sync.flush()));
      expect(mkbw.sessionStop?.kind).toBe('f4');

      const report = mkbw.buildWriteReport();
      expect(report.payload.sessionStop).toEqual({ at: mkbw.sessionStop!.at, kind: 'f4' });
      expect(Object.keys(report.payload.sessionStop!).sort()).toEqual(['at', 'kind']);
      expect('reason' in report.payload.sessionStop!).toBe(false);

      mock.replug();
      await flushMicrotasks();
      await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
      expect(mkbw.sessionStop).toBeNull();
      expect(mkbw.buildWriteReport().payload.sessionStop).toBeNull();
      await device.disconnect({ flush: false });
    }

    // 2. Refused stop (Lock-2 commit refusal) -> report.payload.sessionStop has kind 'refused' + at, no reason; reconnect -> null.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      const { device, sync, mkbw, mock } = await connectAndEnable('g60');
      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      const origCommit = mock.commit.bind(mock);
      vi.spyOn(mock, 'commit').mockImplementationOnce(() => origCommit(SAVE_GROUP.LIGHTING));
      sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
      await settle(caught(sync.flush()));
      expect(mkbw.sessionStop?.kind).toBe('refused');

      const report = mkbw.buildWriteReport();
      expect(report.payload.sessionStop).toEqual({ at: mkbw.sessionStop!.at, kind: 'refused' });
      expect(Object.keys(report.payload.sessionStop!).sort()).toEqual(['at', 'kind']);
      expect('reason' in report.payload.sessionStop!).toBe(false);

      mock.replug();
      await flushMicrotasks();
      await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
      expect(mkbw.buildWriteReport().payload.sessionStop).toBeNull();
      await device.disconnect({ flush: false });
    }

    // 3. V34-R2 unexpected stop -> report.payload.sessionStop has kind 'unexpected' + at, no reason; reconnect -> null.
    {
      vi.useRealTimers();
      pinias.freshPinia();
      localStorage.clear();
      clearToasts();
      let thrown = false;
      interceptHooks((h) => ({
        ...h,
        recordWriteLog: (log) => {
          if (!thrown && log.result === 'ok') {
            thrown = true;
            throw new TypeError('raw-q');
          }
          h.recordWriteLog?.(log);
        },
      }));
      const { device, sync, mkbw, mock } = await connectAndEnable('g60');
      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5));
      await settle(caught(sync.flush()));
      expect(mkbw.sessionStop?.kind).toBe('unexpected');

      const report = mkbw.buildWriteReport();
      expect(report.payload.sessionStop).toEqual({ at: mkbw.sessionStop!.at, kind: 'unexpected' });
      expect(Object.keys(report.payload.sessionStop!).sort()).toEqual(['at', 'kind']);
      expect('reason' in report.payload.sessionStop!).toBe(false);

      mock.replug();
      await flushMicrotasks();
      await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
      expect(mkbw.buildWriteReport().payload.sessionStop).toBeNull();
    }
  });
});

describe('G-C2b-2: withTransport\'s outer catch (DESIGN v6.35 V34-R2)', () => {
  it('1. withTransport throws error.notConnected before fn runs (runStarted false): jobs drop with error.notConnected, no sync.unexpected in toast/lastError/lastErrorDetail, 0 write frames', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const notConnected = tr('error.notConnected');
    const unexpected = tr('sync.unexpected');
    const spy = vi.spyOn(device, 'withTransport').mockRejectedValueOnce(new Error(notConnected));
    onTestFinished(() => spy.mockRestore());

    const onDrop = vi.fn();
    const start = mock.frameLog.length;
    sync.enqueue(makePerfJob(1, 0, perf, perf.normalPress === 1.5 ? 2.0 : 1.5, { onDrop }));
    clearToasts();
    const err = await settle(caught(sync.flush()));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(Error);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop.mock.calls[0][0]).toContain(notConnected);
    expect(onDrop.mock.calls[0][0]).not.toContain(unexpected);
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toContain(notConnected);
    expect(useToast().items.value.some((it) => it.text.includes(unexpected))).toBe(false);
    expect(sync.lastError).toBe(notConnected);
    expect(sync.lastError).not.toContain(unexpected);
    expect(sync.lastErrorDetail).toContain(notConnected);
    expect(sync.lastErrorDetail).not.toContain(unexpected);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(writeFramesSince(mock, start)).toBe(0);
  });

  it('2. withTransport runs fn and then throws TypeError(\'y\') (runStarted true): generic switch rejects plain Error(sync.unexpected), one error toast without \'y\', lastErrorDetail has \'y\', no toast or lastError contains \'y\'', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);
    const { device, sync, mkbw } = await connectAndEnable('g60');
    const { vm } = await mountProfileSelect();
    const origWithTransport = device.withTransport.bind(device);
    const spy = vi.spyOn(device, 'withTransport').mockImplementationOnce(async (fn, opts) => {
      await origWithTransport(fn, opts);
      throw new TypeError('y');
    });
    onTestFinished(() => spy.mockRestore());

    const unexpected = tr('sync.unexpected');
    const box = captureRejection(device, 'switchProfile');
    clearToasts();
    await settle(vm.choose(1));
    await flushPromises();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(box.err).toBeInstanceOf(Error);
    expect(isReported(box.err)).toBe(false);
    expect((box.err as Error).message).toBe(unexpected);
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toBe(unexpected);
    expect(useToast().items.value.map((it) => it.text)).toEqual([unexpected]);
    expect(useToast().items.value.some((it) => /\by\b/.test(it.text))).toBe(false);
    expect(sync.lastErrorDetail).toBe('y');
    expect(sync.lastError).toBe(unexpected);
    expect(/\by\b/.test(sync.lastError ?? '')).toBe(false);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  });

  it('3. withTransport runs fn and then throws TypeError(\'y\') with an unsettled job remaining: unsettled job drops with sync.unexpected, lastErrorDetail has \'y\'', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);
    const { device, sync, mock } = await connectAndEnable('g60');
    const p10 = await settle(mock.getPerformance({ row: 1, col: 0 }));
    const p20 = await settle(mock.getPerformance({ row: 2, col: 0 }));
    const origWithTransport = device.withTransport.bind(device);
    const spy = vi.spyOn(device, 'withTransport').mockImplementationOnce(async (fn, opts) => {
      await origWithTransport(fn, opts);
      throw new TypeError('y');
    });
    onTestFinished(() => spy.mockRestore());

    const unexpected = tr('sync.unexpected');
    const onDrop2 = vi.fn();
    sync.enqueue(makePerfJob(1, 0, p10, p10.normalPress === 1.5 ? 2.0 : 1.5, {
      verify: async () => { throw new Error('verify-boom'); },
    }));
    sync.enqueue(makePerfJob(2, 0, p20, p20.normalPress === 1.5 ? 2.0 : 1.5, { onDrop: onDrop2 }));
    clearToasts();
    await settle(caught(sync.flush()));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(onDrop2).toHaveBeenCalledTimes(1);
    expect(onDrop2.mock.calls[0][0]).toBe(`Travel 2,0: ${unexpected}`);
    expect(/\by\b/.test(String(onDrop2.mock.calls[0][0]))).toBe(false);
    expect(sync.lastErrorDetail).toBe('y');
    expect(sync.lastError).toBe(unexpected);
    expect(/\by\b/.test(sync.lastError ?? '')).toBe(false);
  });

  it('MW9-42b: WritesDeniedError escaping into withTransport\'s outer catch after beforeBatch passed uses deniedText in outcome, flush, and lastRejectReason with no grant', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);
    vi.useFakeTimers();

    const entry = { all: true as const, reason: 'testKill', since: '0.3.2' };
    const whyKey = 'mkbw.e3.why.testKill';
    const viMap = viAll as unknown as Record<string, string>;
    const enMap = enAll as unknown as Record<string, string>;
    viMap[whyKey] = 'Phát hiện lỗi ghi trên bo mạch này.';
    enMap[whyKey] = 'A write problem was found on this board.';

    try {
      const device = useDeviceStore();
      const sync = useSyncStore();
      const mkbw = useMkbwStore();
      await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
      const mock = device.transport as GenericMockTransport;
      await settle(mkbw.takeOptInBackup());
      expect(mock.hasGenericGrant).toBe(false);
      const grantSpy = vi.spyOn(mock, 'grantGenericWrites');
      onTestFinished(() => grantSpy.mockRestore());

      const perf = await settle(mock.getPerformance({ row: 1, col: 0 }));
      // Pass step 0 (beforeBatch) and throw WritesDeniedError from checkJobRow inside runInside so the inner catch
      // rethrows it into runGenericBatch's outer catch (line ~1469).
      sync.setGenericHooks({
        beforeBatch: () => undefined,
        checkJobRow: () => { throw new WritesDeniedError(entry); },
      });

      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        const expected = deniedText(entry);
        const expectedWhy = loc === 'vi' ? viMap[whyKey] : enMap[whyKey];
        expect(expected).toBe(tr('mkbw.e3.denied', { since: entry.since, reason: expectedWhy }));

        const start = mock.frameLog.length;
        const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };
        clearToasts();
        const ok = await settle(sync.runGenericBatch([makePerfJob(1, 0, perf, 1.5)], { outcome }));
        expect(ok).toBe(false);
        expect(outcome.reported).toBe(false);
        expect(outcome.text).toBe(expected);
        expect(sync.lastRejectReason).toBe(expected);
        expect(outcome.text).not.toContain('Generic writes denied');
        expect(outcome.text).not.toMatch(/\btestKill\b/);
        expect(sync.lastRejectReason).not.toContain('Generic writes denied');
        expect(sync.lastRejectReason).not.toMatch(/\btestKill\b/);
        expect(writeFramesSince(mock, start)).toBe(0);

        sync.enqueue(makePerfJob(1, 0, perf, 1.5));
        const flushErr = await settle(caught(sync.flush()));
        expect(flushErr).toBeInstanceOf(Error);
        expect(isReported(flushErr)).toBe(false);
        expect((flushErr as Error).message).toBe(expected);
        expect((flushErr as Error).message).not.toContain('Generic writes denied');
        expect((flushErr as Error).message).not.toMatch(/\btestKill\b/);
        expect(sync.lastRejectReason).toBe(expected);
      }

      expect(grantSpy).not.toHaveBeenCalled();
      expect(mock.hasGenericGrant).toBe(false);
    } finally {
      delete viMap[whyKey];
      delete enMap[whyKey];
      setLocale('vi');
    }
  });
});

// ========================================================================= 9. AE64 parity (DESIGN v6.30–v6.35 §14.6)

function recordAe64OutFrames(t: MockTransport): { frames: number[][]; stop: () => void } {
  const frames: number[][] = [];
  const stop = t.onPacketRaw((dir, bytes) => {
    if (dir === 'out') frames.push(Array.from(bytes));
  });
  return { frames, stop };
}

describe('AE64 commit (DESIGN v6.30–v6.35 §14.6: V-C2A-1, V32-4, V32-R1, V32-R4, V33-1)', () => {
  it('V-C2A-1 AE64 (kills MW6-58): switchProfile with failing first layer-0 getKeymapRow resolves, empties layer0, clears history, fires toast and listeners once, byte-for-byte frames; disconnect during that read rejects ReportedError', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);

    // 0. Baseline normal switch on 'max': capture exact 64-byte outgoing frame sequence.
    let normalFrames: number[][] = [];
    {
      const device = useDeviceStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      const rec = recordAe64OutFrames(mock);
      try {
        await device.switchProfile(1);
        normalFrames = rec.frames.slice();
      } finally {
        rec.stop();
      }
      await device.disconnect({ flush: false });
    }
    expect(normalFrames.length).toBeGreaterThanOrEqual(2);
    expect(isSwitchWrite(normalFrames[0])).toBe(true);
    expect(isLayer0Read(normalFrames[1])).toBe(true);

    // 1. Failing first layer-0 getKeymapRow (session unchanged): resolves, layer0=[], activeProfile=1, history cleared,
    //    one success toast, listeners fired once, outgoing frames byte-for-byte equal to normal switch up to failed read.
    {
      pinias.freshPinia();
      clearToasts();
      const device = useDeviceStore();
      const history = useHistoryStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      expect(device.activeProfile).toBe(0);
      expect(device.layer0.length).toBeGreaterThan(0);

      const hostKeyId = device.keys.findIndex((k) => dksHostEligible(device.layer0[k.id]));
      expect(hostKeyId).toBeGreaterThanOrEqual(0);
      expect(dksHostEligible(device.layer0[hostKeyId])).toBe(true);

      history.push({ label: 'before ae64 switch', undo: vi.fn(), redo: vi.fn() });
      expect(history.canUndo).toBe(true);

      const listener1 = vi.fn();
      const listener2 = vi.fn();
      const off1 = device.onProfileChanged(listener1);
      const off2 = device.onProfileChanged(listener2);
      const rec = recordAe64OutFrames(mock);
      try {
        type ExchangeFn = (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;
        const mockEx = mock as unknown as { exchange: ExchangeFn };
        const origExchange = mockEx.exchange.bind(mock);
        let failedRead = false;
        vi.spyOn(mockEx, 'exchange').mockImplementation(async (frame, timeoutMs) => {
          if (!failedRead && frame[0] === 0x03 && frame[1] === 0x01 && frame[2] === 0x00 && frame[3] === 0x01) {
            failedRead = true;
            throw new TransportTimeoutError([0x03, 0x01]);
          }
          return origExchange(frame, timeoutMs);
        });

        clearToasts();
        await expect(device.switchProfile(1)).resolves.toBeUndefined();

        expect(failedRead).toBe(true);
        expect(device.activeProfile).toBe(1);
        expect(device.layer0).toEqual([]);
        expect(dksHostEligible(device.layer0[hostKeyId])).toBe(false);
        expect(history.canUndo).toBe(false);
        expect(history.undoLabel).toBeNull();

        const expectedSwitched = tr('device.switched', { name: device.profileNames[1] });
        const switchedToasts = useToast().items.value.filter((it) => it.text === expectedSwitched);
        expect(switchedToasts).toHaveLength(1);
        expect(switchedToasts[0].kind).toBe('success');
        expect(errorToasts()).toEqual([]);
        expect(listener1).toHaveBeenCalledTimes(1);
        expect(listener2).toHaveBeenCalledTimes(1);

        // Byte-for-byte identical frame sequence to a normal switch up to and including the failed first layer-0 read.
        expect(rec.frames).toHaveLength(2);
        expect(rec.frames).toEqual(normalFrames.slice(0, rec.frames.length));
      } finally {
        rec.stop();
        off1();
        off2();
      }
      await device.disconnect({ flush: false });
    }

    // 2. Disconnect during that layer-0 read: rejects ReportedError, no success toast, no listener, only disconnect toast.
    {
      pinias.freshPinia();
      clearToasts();
      const device = useDeviceStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      const listener = vi.fn();
      const off = device.onProfileChanged(listener);
      try {
        const origGetKeymapRow = mock.getKeymapRow.bind(mock);
        let disconnected = false;
        vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
          if (!disconnected && layer === 0) {
            disconnected = true;
            mock.unplug();
            throw new Error('disconnected');
          }
          return origGetKeymapRow(layer, row);
        });

        clearToasts();
        const err = await caught(device.switchProfile(1));
        expect(disconnected).toBe(true);
        expect(err).toBeInstanceOf(ReportedError);
        expect(isReported(err)).toBe(true);
        expect(device.connected).toBe(false);
        expect(device.transport).toBeNull();
        expect(device.activeProfile).toBe(0);
        expect(listener).not.toHaveBeenCalled();
        expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
        expect(errorToasts().map((it) => it.text)).toEqual([tr('device.lost')]);
      } finally {
        off();
      }
    }
  });

  it('(e) V32-4 on AE64: pre-flush with all failures dropped rejects ReportedError with drop toast only; with a retry left rejects plain Error and shows caller toast', async () => {
    // 1. Every failure dropped (other-profile job): switch rejects reported, drop toast only through ProfileSelect.
    {
      const device = useDeviceStore();
      await device.connectDemo('max');
      const sync = useSyncStore();
      const { vm } = await mountProfileSelect();
      sync.enqueue({ key: 'ae:other', profile: 1, label: 'Other profile edit', write: async () => undefined });
      const box = captureRejection(device, 'switchProfile');
      clearToasts();
      await vm.choose(1);
      expect(box.err).toBeInstanceOf(ReportedError);
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts()).toHaveLength(1);
      expect(errorToasts()[0].text).toContain(tr('sync.otherProfile'));
      expect(device.activeProfile).toBe(0);
      await device.disconnect({ flush: false });
    }

    // 2. Every failure dropped (permanent error): switch rejects reported, drop toast only through ProfileSelect.
    {
      pinias.freshPinia();
      clearToasts();
      const device = useDeviceStore();
      await device.connectDemo('max');
      const sync = useSyncStore();
      const { vm } = await mountProfileSelect();
      sync.enqueue({
        key: 'ae:perm',
        label: 'Permanent edit',
        write: async () => { throw new PermanentSyncError('conflict'); },
      });
      const box = captureRejection(device, 'switchProfile');
      clearToasts();
      await vm.choose(1);
      expect(box.err).toBeInstanceOf(ReportedError);
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts()).toHaveLength(1);
      expect(errorToasts()[0].text).toContain('conflict');
      expect(device.activeProfile).toBe(0);
      await device.disconnect({ flush: false });
    }

    // 3. One failure with a retry left: switch rejects plain Error, caller toast shows once through ProfileSelect.
    {
      pinias.freshPinia();
      clearToasts();
      const device = useDeviceStore();
      await device.connectDemo('max');
      const sync = useSyncStore();
      const { vm } = await mountProfileSelect();
      sync.enqueue({
        key: 'ae:retry',
        label: 'Transient edit',
        write: async () => { throw new Error('transient io'); },
      });
      const box = captureRejection(device, 'switchProfile');
      clearToasts();
      await vm.choose(1);
      expect(box.err).toBeInstanceOf(Error);
      expect(isReported(box.err)).toBe(false);
      expect(errorToasts()).toHaveLength(1);
      expect(errorToasts()[0].text).toBe((box.err as Error).message);
      expect(errorToasts()[0].text).toContain('transient io');
      expect(device.activeProfile).toBe(0);
    }
  });

  it('(f) V32-R1 on AE64: pre-flush where key K fails once (transient) while a newer edit of K is queued rejects with plain Error (not reported)', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const sync = useSyncStore();
    const { vm } = await mountProfileSelect();

    sync.enqueue({
      key: 'ae:keyK',
      label: 'Key K',
      write: async () => {
        // Supersede the retry in `failed` with a newer queued edit of the same key before failing.
        sync.enqueue({ key: 'ae:keyK', label: 'Key K', write: async () => undefined });
        throw new Error('transient K');
      },
    });

    const box = captureRejection(device, 'switchProfile');
    clearToasts();
    await vm.choose(1);

    // `failed` is empty (superseded by queued edit), yet the retry's failure was never told -> plain Error.
    expect(sync.state).toBe('pending');
    expect(box.err).toBeInstanceOf(Error);
    expect(isReported(box.err)).toBe(false);
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toBe((box.err as Error).message);
    expect(errorToasts()[0].text).toContain('transient K');
    expect(device.activeProfile).toBe(0);
  });

  it('(i) V32-R4 on AE64: session change during switch pre-flush sends 0 switch frames and rejects ReportedError, including when the new session is busy', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);

    // 1. Disconnect while the switch's pre-flush batch runs: 0 switch frames, reported, disconnect toast only.
    {
      const device = useDeviceStore();
      await device.connectDemo('max');
      const sync = useSyncStore();
      const mock1 = device.transport as MockTransport;
      const rec1 = recordAe64OutFrames(mock1);
      const { vm } = await mountProfileSelect();
      const entered = deferred();
      const gate = deferred();
      sync.enqueue({
        key: 'ae:preflush1',
        label: 'Pre-flush edit',
        write: async () => {
          entered.resolve();
          await gate.promise;
        },
      });
      const box = captureRejection(device, 'switchProfile');
      const pending = vm.choose(1);
      await entered.promise;
      const start1 = rec1.frames.length;
      clearToasts();

      mock1.unplug();
      gate.resolve();
      await pending;
      await flushPromises();
      rec1.stop();

      expect(rec1.frames.slice(start1).some((req) => isSwitchWrite(req))).toBe(false);
      expect(box.err).toBeInstanceOf(ReportedError);
      expect(isReported(box.err)).toBe(true);
      expect((box.err as Error).message).toBe(tr('sync.lost'));
      expect(errorToasts().map((it) => it.text)).toEqual([tr('device.unsavedLost', { n: 1 })]);
    }

    // 2. Reconnect during pre-flush (idle new session, flush resolves after running a new-session edit): 0 switch frames on new session, reported.
    {
      pinias.freshPinia();
      clearToasts();
      const device = useDeviceStore();
      await device.connectDemo('max');
      const sync = useSyncStore();
      const mock1 = device.transport as MockTransport;
      const { vm } = await mountProfileSelect();
      const entered = deferred();
      const gate = deferred();
      sync.enqueue({
        key: 'ae:preflush2',
        label: 'Old session edit',
        write: async () => {
          entered.resolve();
          await gate.promise;
        },
      });
      const owner = caught(sync.flush());
      await entered.promise;
      const box = captureRejection(device, 'switchProfile');
      const pending = vm.choose(1);
      await flushMicrotasks();

      mock1.unplug();
      await device.connectDemo('max');
      const mock2 = device.transport as MockTransport;
      const rec2 = recordAe64OutFrames(mock2);
      // Queue a succeeding new-session edit so the waiting pre-flush resolves on session 2 and hits the session check.
      sync.enqueue({ key: 'ae:new2', label: 'New session edit', write: async () => undefined });
      const start2 = rec2.frames.length;
      clearToasts();

      gate.resolve();
      await owner;
      await pending;
      await flushPromises();
      rec2.stop();

      expect(rec2.frames.slice(start2).some((req) => isSwitchWrite(req))).toBe(false);
      expect(box.err).toBeInstanceOf(ReportedError);
      expect(isReported(box.err)).toBe(true);
      expect((box.err as Error).message).toBe(tr('sync.lost'));
      expect(errorToasts()).toEqual([]);
      expect(device.activeProfile).toBe(0);
      await device.disconnect({ flush: false });
    }

    // 3. Reconnect during pre-flush with the new session busy (exclusive job active): reported with sync.lost, NOT refuseWhileBusy's text.
    {
      pinias.freshPinia();
      clearToasts();
      const device = useDeviceStore();
      await device.connectDemo('max');
      const sync = useSyncStore();
      const mock1 = device.transport as MockTransport;
      const { vm } = await mountProfileSelect();
      const entered = deferred();
      const gate = deferred();
      sync.enqueue({
        key: 'ae:preflush3',
        label: 'Old session edit',
        write: async () => {
          entered.resolve();
          await gate.promise;
        },
      });
      const owner = caught(sync.flush());
      await entered.promise;
      const box = captureRejection(device, 'switchProfile');
      const pending = vm.choose(1);
      await flushMicrotasks();

      mock1.unplug();
      await device.connectDemo('max');
      const mock2 = device.transport as MockTransport;
      const rec2 = recordAe64OutFrames(mock2);
      sync.enqueue({ key: 'ae:new3', label: 'New session edit', write: async () => undefined });
      const releaseBusy = device.holdExclusive();
      const start2 = rec2.frames.length;
      clearToasts();

      try {
        gate.resolve();
        await owner;
        await pending;
        await flushPromises();
      } finally {
        releaseBusy();
        rec2.stop();
      }

      expect(rec2.frames.slice(start2).some((req) => isSwitchWrite(req))).toBe(false);
      expect(box.err).toBeInstanceOf(ReportedError);
      expect(isReported(box.err)).toBe(true);
      expect((box.err as Error).message).toBe(tr('sync.lost'));
      expect((box.err as Error).message).not.toBe(tr('device.busy'));
      expect(errorToasts()).toEqual([]);
      expect(device.activeProfile).toBe(0);
    }
  });

  it('V33-1 on AE64: disconnect between rename setProfileName and getProfileName, and during switch setActiveProfile, rejects ReportedError with only disconnect toast and no ProfileCard role="alert"', async () => {
    // 1. Rename disconnect between setProfileName and getProfileName via ProfileSelect.
    {
      const device = useDeviceStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      const { vm } = await mountProfileSelect();
      const setSpy = vi.spyOn(mock, 'setProfileName');
      vi.spyOn(mock, 'getProfileName').mockImplementationOnce(async () => {
        mock.unplug();
        throw new Error('disconnected');
      });
      const box = captureRejection(device, 'renameProfile');
      clearToasts();
      vm.editing = 0;
      vm.draft = 'LostRename';
      await vm.finishRename(true);
      await flushPromises();

      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(box.err).toBeInstanceOf(ReportedError);
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts().map((it) => it.text)).toEqual([tr('device.lost')]);
    }

    // 2. Rename disconnect between setProfileName and getProfileName via ProfileCard: no role="alert".
    {
      pinias.freshPinia();
      clearToasts();
      const device = useDeviceStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      const card = mountProfileCard(0, device.profileNames[0]);
      const setSpy = vi.spyOn(mock, 'setProfileName');
      vi.spyOn(mock, 'getProfileName').mockImplementationOnce(async () => {
        mock.unplug();
        throw new Error('disconnected');
      });
      const box = captureRejection(device, 'renameProfile');
      clearToasts();
      await editAndSaveCard(card, 'LostCard');
      await vi.waitFor(() => expect(box.err).not.toBeNull());
      await flushPromises();
      await nextTick();

      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(box.err).toBeInstanceOf(ReportedError);
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts().map((it) => it.text)).toEqual([tr('device.lost')]);
      expect(card.get('.pfc__err').attributes('role')).toBeUndefined();
      expect(card.find('[role="alert"]').exists()).toBe(false);
    }

    // 3. Switch disconnect during setActiveProfile via ProfileSelect.
    {
      pinias.freshPinia();
      clearToasts();
      const device = useDeviceStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      const { vm } = await mountProfileSelect();
      vi.spyOn(mock, 'setActiveProfile').mockImplementationOnce(async () => {
        mock.unplug();
        throw new Error('disconnected');
      });
      const box = captureRejection(device, 'switchProfile');
      clearToasts();
      await vm.choose(1);
      await flushPromises();

      expect(box.err).toBeInstanceOf(ReportedError);
      expect(isReported(box.err)).toBe(true);
      expect(errorToasts().map((it) => it.text)).toEqual([tr('device.lost')]);
      expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
      expect(device.activeProfile).toBe(0);
    }
  });

  it('AE64 gen end reported (kills "AE64 gen end plain"): disconnect mid-batch causes direct sync.flush() to reject as ReportedError(sync.lost) with only the disconnect toast and onDrop(sync.lost)', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    const sync = useSyncStore();

    const entered = deferred();
    const gate = deferred();
    const onDrop = vi.fn();
    sync.enqueue({
      key: 'ae:midbatch-disconnect',
      label: 'Mid-batch AE64 edit',
      group: SAVE_GROUP.PERFORMANCE,
      onDrop,
      write: async (t) => {
        entered.resolve();
        await gate.promise;
        await t.getActiveProfile();
      },
    });

    const flushErr = caught(sync.flush());
    await entered.promise;
    clearToasts();

    mock.unplug();
    gate.resolve();
    const err = await flushErr;

    expect(err).toBeInstanceOf(ReportedError);
    expect(isReported(err)).toBe(true);
    expect((err as Error).message).toBe(tr('sync.lost'));
    expect(errorToasts().map((it) => it.text)).toEqual([tr('device.unsavedLost', { n: 1 })]);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledWith(tr('sync.lost'));
  });

  it('G-AE64-1 (kills A5): setActiveProfile failing while session holds rejects with the same plain error, keeps activeProfile/layer0/history/connected, no success toast, no listener', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);
    const device = useDeviceStore();
    const history = useHistoryStore();
    const sync = useSyncStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;

    expect(device.activeProfile).toBe(0);
    const layer0Before = [...device.layer0];
    expect(layer0Before.length).toBeGreaterThan(0);
    history.push({ label: 'before failed switch', undo: vi.fn(), redo: vi.fn() });
    expect(history.canUndo).toBe(true);
    expect(sync.pendingCount()).toBe(0);

    const err = new TransportTimeoutError([0x02, 0x03]);
    const spy = vi.spyOn(mock, 'setActiveProfile').mockRejectedValueOnce(err);
    onTestFinished(() => spy.mockRestore());
    const listener = vi.fn();
    const off = device.onProfileChanged(listener);
    onTestFinished(off);

    clearToasts();
    const got = await caught(device.switchProfile(1));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(got).toBe(err);
    expect(isReported(got)).toBe(false);
    expect(device.activeProfile).toBe(0);
    expect(device.layer0).toEqual(layer0Before);
    expect(device.layer0.length).toBeGreaterThan(0);
    expect(history.canUndo).toBe(true);
    expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
    expect(useToast().items.value.some((it) => it.text === tr('device.switched', { name: device.profileNames[1] }))).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(device.status).toBe('connected');
  });

  it('G-AE64-2 (a) guard.moved (kills R5a): disconnect during profileChangedOnKeyboard readLayer0 rejects direct flush as ReportedError(sync.lost) with only keyboard-switched + disconnect toasts and no listener', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    expect(device.activeProfile).toBe(0);

    // Hardware switched to profile 1 by itself (P2 key) before the batch's profile read.
    await mock.setActiveProfile(1);

    const listener = vi.fn();
    const off = device.onProfileChanged(listener);
    onTestFinished(off);

    const rowSpy = vi.spyOn(mock, 'getKeymapRow').mockImplementationOnce(async () => {
      mock.unplug();
      throw new Error('disconnected');
    });
    onTestFinished(() => rowSpy.mockRestore());

    sync.enqueue({
      key: 'ae:moved-disconnect',
      profile: 0,
      label: 'Moved profile edit',
      write: async () => undefined,
    });
    clearToasts();
    const err = await caught(sync.flush());

    expect(rowSpy).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ReportedError);
    expect(isReported(err)).toBe(true);
    expect((err as Error).message).toBe(tr('sync.lost'));
    expect(useToast().items.value.map((it) => ({ kind: it.kind, text: it.text }))).toEqual([
      { kind: 'warn', text: tr('device.keyboardSwitchedDropped', { n: 2, m: 1, k: 1 }) },
      { kind: 'error', text: tr('device.lost') },
    ]);
    expect(listener).not.toHaveBeenCalled();
  });

  it('G-AE64-2 (b) guard.after (kills R5b): disconnect during switched-while-saving profileChangedOnKeyboard readLayer0 rejects direct flush as ReportedError(sync.lost) with only switched-while-saving + disconnect toasts and no listener', async () => {
    const showPage = pauseProfilePoll();
    onTestFinished(showPage);
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    expect(device.activeProfile).toBe(0);

    const listener = vi.fn();
    const off = device.onProfileChanged(listener);
    onTestFinished(off);

    const rowSpy = vi.spyOn(mock, 'getKeymapRow').mockImplementationOnce(async () => {
      mock.unplug();
      throw new Error('disconnected');
    });
    onTestFinished(() => rowSpy.mockRestore());

    sync.enqueue({
      key: 'ae:after-disconnect',
      profile: 0,
      label: 'Switched while saving edit',
      write: async (t) => {
        // Hardware switches to profile 1 while the batch is writing (guard.after).
        await t.setActiveProfile(1);
      },
    });
    clearToasts();
    const err = await caught(sync.flush());

    expect(rowSpy).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ReportedError);
    expect(isReported(err)).toBe(true);
    expect((err as Error).message).toBe(tr('sync.lost'));
    expect(useToast().items.value.map((it) => ({ kind: it.kind, text: it.text }))).toEqual([
      { kind: 'warn', text: tr('sync.switchedWhileSaving', { n: 2, k: 1 }) },
      { kind: 'error', text: tr('device.lost') },
    ]);
    expect(listener).not.toHaveBeenCalled();
  });
});

// ========================================================================= 10. G-C2b-3: session guards before success toasts & H04

describe('G-C2b-3: the session guards before the success toasts, and AE64 never creates the MKB-W store', () => {
  it('1a. D20 generic switch: unplugging right after the last layer-0 getKeymapRow resolves cleanly with no success toast, no profile listener, only disconnect toast', async () => {
    const { device, mock } = await connectAndEnable('g60');
    const lastRow = device.rows[device.rows.length - 1];
    const listener = vi.fn();
    const off = device.onProfileChanged(listener);
    onTestFinished(off);

    const origGetKeymapRow = mock.getKeymapRow.bind(mock);
    let unplugged = false;
    const spy = vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      const res = await origGetKeymapRow(layer, row);
      if (!unplugged && layer === 0 && row === lastRow) {
        unplugged = true;
        mock.replug();
      }
      return res;
    });
    onTestFinished(() => spy.mockRestore());

    clearToasts();
    await expect(settle(device.switchProfile(1))).resolves.toBeUndefined();

    expect(unplugged).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
    expect(useToast().items.value.map((it) => it.text)).toEqual([tr('device.lost')]);
  });

  it('1b. D20 generic switch: unplugging synchronously right after runGenericBatch settles rejects ReportedError with no success toast, no profile listener, only disconnect toast', async () => {
    const { device, sync, mock } = await connectAndEnable('g60');
    const listener = vi.fn();
    const off = device.onProfileChanged(listener);
    onTestFinished(off);

    const origBatch = sync.runGenericBatch.bind(sync);
    const spy = vi.spyOn(sync, 'runGenericBatch').mockImplementationOnce(async (jobs, opts) => {
      const ok = await origBatch(jobs, opts);
      mock.replug();
      return ok;
    });
    onTestFinished(() => spy.mockRestore());

    clearToasts();
    const err = await settle(caught(device.switchProfile(1)));

    expect(spy).toHaveBeenCalledTimes(1);
    // Unplugging right after runGenericBatch makes the subsequent tail readLayer0 hit withTransport(!transport) -> ReportedError.
    expect(err).toBeInstanceOf(ReportedError);
    expect(isReported(err)).toBe(true);
    expect((err as Error).message).toBe(tr('error.notConnected'));
    expect(listener).not.toHaveBeenCalled();
    expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
    expect(useToast().items.value.map((it) => it.text)).toEqual([tr('device.lost')]);
  });

  it('2. D23 generic rename: unplugging synchronously right after runGenericBatch resolves with no device.renamed toast, profileNames unchanged, only disconnect toast', async () => {
    const { device, sync, mock } = await connectAndEnable('g60');
    const origBatch = sync.runGenericBatch.bind(sync);
    const spy = vi.spyOn(sync, 'runGenericBatch').mockImplementationOnce(async (jobs, opts) => {
      const ok = await origBatch(jobs, opts);
      mock.replug();
      return ok;
    });
    onTestFinished(() => spy.mockRestore());

    clearToasts();
    await expect(settle(device.renameProfile(0, 'DroppedRename'))).resolves.toBeUndefined();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(device.profileNames).toEqual([]);
    expect(device.profileNames).not.toContain('DroppedRename');
    expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
    expect(useToast().items.value.map((it) => it.text)).toEqual([tr('device.lost')]);
  });

  it('3a. AE64 switch guard: unplugging right after the last layer-0 row reply resolves with no success toast, no listener, and no post-disconnect history.clear()', async () => {
    const device = useDeviceStore();
    const history = useHistoryStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    const lastRow = device.rows[device.rows.length - 1];
    history.push({ label: 'before ae64 unplug', undo: vi.fn(), redo: vi.fn() });

    const listener = vi.fn();
    const off = device.onProfileChanged(listener);
    onTestFinished(off);

    const clearSpy = vi.spyOn(history, 'clear');
    onTestFinished(() => clearSpy.mockRestore());

    const origGetKeymapRow = mock.getKeymapRow.bind(mock);
    let unplugged = false;
    let clearsAfterUnplug = 0;
    const spy = vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      const res = await origGetKeymapRow(layer, row);
      if (!unplugged && layer === 0 && row === lastRow) {
        unplugged = true;
        mock.unplug();
        clearsAfterUnplug = clearSpy.mock.calls.length;
      }
      return res;
    });
    onTestFinished(() => spy.mockRestore());

    clearToasts();
    await expect(device.switchProfile(1)).resolves.toBeUndefined();

    expect(unplugged).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    expect(clearSpy.mock.calls.length).toBe(clearsAfterUnplug);
    expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
    expect(useToast().items.value.map((it) => it.text)).toEqual([tr('device.lost')]);
  });

  it('3b. AE64 rename guard: unplugging right after getProfileName resolves shows no device.renamed toast and leaves profileNames unchanged', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    const origGetProfileName = mock.getProfileName.bind(mock);
    const spy = vi.spyOn(mock, 'getProfileName').mockImplementationOnce(async (idx) => {
      const res = await origGetProfileName(idx);
      mock.unplug();
      return res;
    });
    onTestFinished(() => spy.mockRestore());

    clearToasts();
    await expect(device.renameProfile(0, 'Ae64Unplugged')).resolves.toBeUndefined();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(device.profileNames).toEqual([]);
    expect(device.profileNames).not.toContain('Ae64Unplugged');
    expect(useToast().items.value.filter((it) => it.kind === 'success')).toEqual([]);
    expect(useToast().items.value.map((it) => it.text)).toEqual([tr('device.lost')]);
  });

  it('4. H04: AE64 edit, undo, redo, and reading canUndo/canRedo never create the mkbw Pinia store', async () => {
    const pinia = pinias.freshPinia();
    const device = useDeviceStore();
    const history = useHistoryStore();
    const perf = usePerformanceStore();
    await device.connectDemo('max');
    await perf.load();

    expect(perf.apply([0], () => ({ normalPress: 1.5 }), 'AE64 edit')).toBe(1);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);
    history.undo();
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(true);
    history.redo();
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);

    const storeMap = (pinia as unknown as { _s: Map<string, unknown> })._s;
    expect(storeMap.has('mkbw')).toBe(false);
    expect('mkbw' in pinia.state.value).toBe(false);
  });
});
