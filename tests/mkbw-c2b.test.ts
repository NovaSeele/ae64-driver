// MKB-W step 2 Phase C2b — History F15 (locked during stops, MW15-1), Settings WR6 (rgbSleep atOnce job + boardValue),
// F4 / stop toasts without dead actions (MW6-59), V-C2A-1 / V30-1 generic switchProfile & profileChangedOnKeyboard with
// failing layer0 read (MW6-56, MW6-57, MW6-60), V30-3 / V31-1 one-failure-one-toast through real callers (MW6-61, MW6-62,
// MW6-64), V30-4 storedProfileName + rename verify (MW6-63), and complete MKB-W i18n keys.
// Covers DESIGN v6.29–v6.31 §14.2–§14.16 and §16.3 F15 / RG6 v6.30–v6.31.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, MockTransport, SAVE_GROUP } from '../src/protocol';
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
import { isReported, ReportedError, useSyncStore } from '../src/stores/sync';
import type { GenericBatchHooks, GenericJobTarget, SyncJob } from '../src/stores/sync';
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
  setActivePinia(createPinia());
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  while (mountedWrappers.length) mountedWrappers.pop()?.unmount();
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
    setActivePinia(createPinia());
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

describe('F4 handling in device.ts & no dead stop-toast actions (DESIGN §14.10, §14.11, v6.30 MW6-59)', () => {
  it('generic step-4 F4 emits assertive error toast with §14.10 text and no action, follows profile, clears history, reads 02 03 01 before layer0, and reloads pages', async () => {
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
      expect(toast!.action).toBeUndefined();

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
      expect(toast!.action).toBeUndefined();
    } finally {
      off();
    }
  });

  it('RG6 v6.30 (MW6-59): showStopToast emits error toasts with no dead action on board stops and timeout session stops', async () => {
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
      expect(boardToast!.action).toBeUndefined();
    }

    // 2. Timeout session stop via mkbw.ts showStopToast
    {
      const prevDev = useDeviceStore();
      if (prevDev.transport) await prevDev.disconnect({ flush: false });
      vi.useRealTimers();
      setActivePinia(createPinia());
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
      expect(timeoutToast!.action).toBeUndefined();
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
        'Giá trị trục khác bản sao lưu; bàn phím tự đặt giá trị này.',
        'The axis value differs from the backup; the keyboard sets it itself.'],
      ['mkbw.restore.done', { n: 5 }, 'Đã khôi phục 5 giá trị.', 'Restored 5 values.'],
      ['mkbw.restore.stopped', { what: 'Keymap', reason: 'timeout' },
        'Khôi phục dừng ở Keymap: timeout.',
        'Restore stopped at Keymap: timeout.'],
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
      setActivePinia(createPinia());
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

  it('Lock 1 refusal (WritesDeniedError, kills MW6-62): a reported drop before it leaves no mark, stale lastError is ignored, and Lock 1 text shows once via caller', async () => {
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
    sync.setGenericHooks({
      beforeBatch: () => { throw deniedErr; },
    });

    // 1. Switch via ProfileSelect.choose(1): exactly 1 caller error toast carrying Lock 1's text, NOT staleLastError.
    const { vm } = await mountProfileSelect();
    clearToasts();
    await settle(vm.choose(1));
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toBe(deniedErr.message);
    expect(errorToasts()[0].text).not.toBe(staleLastError);

    // 2. Rename via ProfileSelect.finishRename(true): exactly 1 caller error toast with Lock 1's text.
    clearToasts();
    vm.editing = 0;
    vm.draft = 'DeniedName';
    await settle(vm.finishRename(true));
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0].text).toBe(deniedErr.message);

    // 3. Rename via ProfileCard: 0 toasts, inline error WITH role="alert" and Lock 1's text.
    clearToasts();
    const card = mountProfileCard(0, device.profileNames[0]);
    await editAndSaveCard(card, 'DeniedCard');
    await flushPromises();
    expect(errorToasts()).toEqual([]);
    expect(card.get('input').attributes('aria-invalid')).toBe('true');
    expect(card.get('.pfc__err').text()).toBe(deniedErr.message);
    expect(card.get('.pfc__err').attributes('role')).toBe('alert');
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      setActivePinia(createPinia());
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
      expect(errorToasts().map((it) => it.text)).toEqual([deniedErr.message]);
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

  it('G-C2a-3 / V32-R3 on AE64: a waiter of a batch with nothing left to retry rejects plain with the owner\'s text; one with a retry left writes it and resolves', async () => {
    vi.useRealTimers();
    const device = useDeviceStore();
    await device.connectDemo('max');
    const sync = useSyncStore();
    expect(device.activeProfile).toBe(0);
    clearToasts();

    // Other-profile drop: nothing left to retry.
    const otherProfile: SyncJob = { key: 'ae:other', profile: 1, label: 'Other profile edit', write: async () => undefined };
    sync.enqueue(otherProfile);
    const owner = caught(sync.flush());
    const waiter = caught(sync.flush());
    const [eo, ew] = await Promise.all([owner, waiter]);
    expect(eo).toBeInstanceOf(Error);
    expect(isReported(eo)).toBe(false);
    expect(ew).toBeInstanceOf(Error);
    expect(isReported(ew)).toBe(false);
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
    expect(errorToasts().map((it) => it.text)).toEqual([deniedErr.message]);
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
});
