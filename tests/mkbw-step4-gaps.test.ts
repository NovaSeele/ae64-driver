// MKB-W step 4 gap tests: direct kills for the 3 survived mutants (MW6-76, MW6-78, MW7-16)
// and strengthened/direct pins for the 2 partial-defense mutants (MW6-61, MW6-64).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import type { ToastItem } from '../src/components/ui/toast';
import ProfileSelect from '../src/components/shell/ProfileSelect.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import ProfileCard from '../src/components/profiles/ProfileCard.vue';
import { useDeviceStore } from '../src/stores/device';
import { perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { isReported, ReportedError, useSyncStore } from '../src/stores/sync';
import type { GenericBatchHooks, SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { createPiniaTracker } from './helpers/stopProfilePoll';

const pinias = createPiniaTracker();
const mountedWrappers: VueWrapper[] = [];
let restoreVisibility: (() => void) | null = null;
let capturedGenericHooks: GenericBatchHooks | null = null;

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

function errorToasts(): ToastItem[] {
  return useToast().items.value.filter((it) => it.kind === 'error');
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function settle<T>(p: Promise<T>): Promise<T> {
  return vi.isFakeTimers() ? advanceUntilSettled(p, { stepMs: 50 }) : p;
}

function recordAe64OutFrames(t: MockTransport): { frames: number[][]; stop: () => void } {
  const frames: number[][] = [];
  const stop = t.onPacketRaw((dir, bytes) => {
    if (dir === 'out') frames.push(Array.from(bytes));
  });
  return { frames, stop };
}

const isSwitchWrite = (f: number[]): boolean => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x02;

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req).filter((f) => isWriteCommand(f));
}

function enqueuePastGate(sync: ReturnType<typeof useSyncStore>, job: SyncJob): void {
  if (!capturedGenericHooks) throw new Error('capturedGenericHooks not initialized');
  const orig = capturedGenericHooks.enqueueRefusal;
  capturedGenericHooks.enqueueRefusal = () => null;
  try {
    sync.enqueue(job);
  } finally {
    capturedGenericHooks.enqueueRefusal = orig;
  }
}

async function connectAndEnable(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions = {},
  { fakeTimers = true }: { fakeTimers?: boolean } = {},
) {
  if (fakeTimers) vi.useFakeTimers();
  const device = useDeviceStore();
  const sync = useSyncStore();
  const origSetHooks = sync.setGenericHooks.bind(sync);
  vi.spyOn(sync, 'setGenericHooks').mockImplementation((hooks: GenericBatchHooks) => {
    capturedGenericHooks = hooks;
    origSetHooks(hooks);
  });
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
  opts: {
    key?: string;
    profile?: number;
    label?: string;
    onWrite?: () => void;
    onDrop?: (reason: string) => void;
  } = {},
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
    write: async (t) => {
      opts.onWrite?.();
      await t.setPerformance({ row, col }, next);
    },
    verify: async (t) => perfRecordEqual(await t.getPerformance({ row, col }), next),
    ...(opts.onDrop ? { onDrop: opts.onDrop } : {}),
  };
}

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

async function expectRecoveryAction(toast: ToastItem): Promise<void> {
  expect(toast.action).toBeDefined();
  expect(toast.action?.label).toBe(tr('mkbw.stop.howToRecover'));
  const { router } = await import('../src/router');
  const push = vi.spyOn(router, 'push').mockResolvedValue(undefined);
  try {
    toast.action!.run();
    await flushPromises();
    expect(push).toHaveBeenCalledWith({ path: '/settings', query: { card: 'write' } });
  } finally {
    push.mockRestore();
  }
}

async function resetBetweenSubcases(): Promise<void> {
  while (mountedWrappers.length) mountedWrappers.pop()?.unmount();
  await pinias.disconnectAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  capturedGenericHooks = null;
  clearToasts();
  localStorage.clear();
  pinias.freshPinia();
}

beforeEach(() => {
  installLocks();
  restoreVisibility = pauseProfilePoll();
  clearToasts();
  document.body.innerHTML = '';
  capturedGenericHooks = null;
  pinias.freshPinia();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  while (mountedWrappers.length) mountedWrappers.pop()?.unmount();
  await pinias.disconnectAll();
  vi.useRealTimers();
  restoreVisibility?.();
  restoreVisibility = null;
  capturedGenericHooks = null;
  removeLocks();
  clearToasts();
  vi.restoreAllMocks();
  localStorage.clear();
  setLocale('vi');
});

describe('MKB-W step 4 gap tests (G1–G5)', () => {
  it('G1 (kills MW6-76): AE64 switchProfile rejects ReportedError(sync.lost) with 0 switch frames when session changes during a resolving pre-flush', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const sync = useSyncStore();
    const mock1 = device.transport as MockTransport;

    const state: { rec2: { frames: number[][]; stop: () => void } | null; start2: number } = { rec2: null, start2: 0 };
    vi.spyOn(sync, 'flush').mockImplementationOnce(async () => {
      mock1.unplug();
      await device.connectDemo('max');
      const mock2 = device.transport as MockTransport;
      state.rec2 = recordAe64OutFrames(mock2);
      state.start2 = state.rec2.frames.length;
    });

    let caughtErr: unknown = null;
    try {
      await device.switchProfile(1);
    } catch (err) {
      caughtErr = err;
    } finally {
      state.rec2?.stop();
    }

    expect(caughtErr).toBeInstanceOf(ReportedError);
    expect(isReported(caughtErr)).toBe(true);
    expect((caughtErr as Error).message).toBe(tr('sync.lost'));
    expect(state.rec2).not.toBeNull();
    expect(state.rec2!.frames.slice(state.start2).some((f) => isSwitchWrite(f))).toBe(false);
    expect(device.activeProfile).toBe(0);
  });

  it('G2 (kills MW6-78): AE64 switchProfile rejects sync.lost (not device.busy) when session changes during a resolving pre-flush and the new session is busy', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const sync = useSyncStore();
    const mock1 = device.transport as MockTransport;

    const state: {
      rec2: { frames: number[][]; stop: () => void } | null;
      start2: number;
      releaseBusy: (() => void) | null;
    } = { rec2: null, start2: 0, releaseBusy: null };
    vi.spyOn(sync, 'flush').mockImplementationOnce(async () => {
      mock1.unplug();
      await device.connectDemo('max');
      const mock2 = device.transport as MockTransport;
      state.rec2 = recordAe64OutFrames(mock2);
      state.start2 = state.rec2.frames.length;
      state.releaseBusy = device.holdExclusive();
    });

    let caughtErr: unknown = null;
    try {
      await device.switchProfile(1);
    } catch (err) {
      caughtErr = err;
    } finally {
      state.releaseBusy?.();
      state.rec2?.stop();
    }

    expect(caughtErr).toBeInstanceOf(ReportedError);
    expect(isReported(caughtErr)).toBe(true);
    expect((caughtErr as Error).message).toBe(tr('sync.lost'));
    expect((caughtErr as Error).message).not.toBe(tr('device.busy'));
    expect(state.rec2).not.toBeNull();
    expect(state.rec2!.frames.slice(state.start2).some((f) => isSwitchWrite(f))).toBe(false);
    expect(device.activeProfile).toBe(0);
  });

  it('G3 (kills MW7-16): runRestore hold blocks sync.flush() during post-slot followRestoredProfile with sync.held and 0 frames, then outer finally drops the edit', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60', {}, { fakeTimers: false });
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const origPerf0 = await mock.getPerformance(k0);
    const origPerf1 = await mock.getPerformance(k1);

    // Edit k0 so restoreFromBaseline(0) sends >= 1 write frame in Plan B (04 02 + 02 02).
    expect(await sync.runGenericBatch([makePerfJob(k0.row, k0.col, origPerf0, 1.5)])).toBe(true);

    // Fail the first read after Plan B's 02 02 commit (Step 12 phaseVerify) so restore stops with
    // restoreWriteFrames > 0 and !restoreEpochMoved -> reloadAfterSlot = true (no stop set).
    let commitSeen = false;
    const offRaw = mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out' && bytes[0] === 0x02 && bytes[1] === 0x02) commitSeen = true;
    });
    const origGetPerf = mock.getPerformance.bind(mock);
    let trippedVerify = false;
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (commitSeen && !trippedVerify) {
        trippedVerify = true;
        throw new Error('g3-verify-read-fail');
      }
      return origGetPerf(pos);
    });

    // Pause device.followRestoredProfile at mkbw.ts:5052 (after slot release, while holdRelease is still held).
    const enteredFollow = deferred();
    const releaseFollow = deferred();
    const origFollow = device.followRestoredProfile.bind(device);
    vi.spyOn(device, 'followRestoredProfile').mockImplementationOnce(async (profile, opts) => {
      enteredFollow.resolve();
      await releaseFollow.promise;
      return origFollow(profile, opts);
    });

    const restoreP = mkbw.restoreFromBaseline(0);
    await enteredFollow.promise;

    // Confirm we are in the post-slot window: exclusive slot is free, yet restore hold is active.
    expect(trippedVerify).toBe(true);
    expect(sync.busy()).toBe(false);

    let editWriteCalled = false;
    let dropReason: string | null = null;
    const framesBeforeFlush = mock.frameLog.length;

    enqueuePastGate(sync, makePerfJob(k1.row, k1.col, origPerf1, 1.7, {
      key: 'g3:post-slot-edit',
      label: 'G3 post-slot edit',
      onWrite: () => { editWriteCalled = true; },
      onDrop: (reason) => { dropReason = reason; },
    }));
    expect(sync.pendingCount()).toBe(1);

    const flushErr = await sync.flush().then(() => null, (err: unknown) => err);
    expect(flushErr).toBeInstanceOf(Error);
    expect(isReported(flushErr)).toBe(false);
    expect((flushErr as Error).message).toBe(tr('sync.held'));
    expect(editWriteCalled).toBe(false);
    expect(writeFramesSince(mock, framesBeforeFlush)).toHaveLength(0);
    expect(sync.pendingCount()).toBe(1);
    expect(dropReason).toBeNull();

    releaseFollow.resolve();
    const res = await restoreP;
    offRaw();

    expect(res.ok).toBe(false);
    expect(sync.pendingCount()).toBe(0);
    expect(dropReason).toBe(`G3 post-slot edit: ${tr('mkbw.restore.running')}`);
    expect(editWriteCalled).toBe(false);
    expect(writeFramesSince(mock, framesBeforeFlush)).toHaveLength(0);

    await sync.flush();
    expect(editWriteCalled).toBe(false);
    expect(writeFramesSince(mock, framesBeforeFlush)).toHaveLength(0);
    expect((await mock.getPerformance(k1)).normalPress).toBe(origPerf1.normalPress);
  }, 30000);

  it('G4 (kills MW6-61): timeout stop and mismatch stop keep the stop toast recovery action on ProfileSelect choose/finishRename, ProfilesPage use, and ProfileCard save', async () => {
    // 1. ProfileSelect.choose(1) on mismatch stop and timeout stop (ProfileSelect.vue:248).
    for (const kind of ['mismatch', 'timeout'] as const) {
      await resetBetweenSubcases();
      const quirks = kind === 'mismatch' ? { mismatchOn: '02 03 02' } : { timeoutWriteOn: '02 03 02' };
      const { device, mkbw } = await connectAndEnable('g60', { quirks });
      const { vm } = await mountProfileSelect();

      clearToasts();
      await settle(vm.choose(1));
      if (kind === 'mismatch') expect(mkbw.boardStop).not.toBeNull();
      else expect(mkbw.sessionStop?.kind).toBe('timeout');

      const errs = errorToasts();
      expect(errs).toHaveLength(1);
      expect(errs[0].text).toBe(
        kind === 'mismatch'
          ? tr('mkbw.stop.boardToast', { name: device.displayName, what: tr('device.profile') })
          : tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: tr('device.profile') }),
      );
      await expectRecoveryAction(errs[0]);
    }

    // 2. ProfileSelect.finishRename(true) on mismatch stop and timeout stop (ProfileSelect.vue:299).
    for (const kind of ['mismatch', 'timeout'] as const) {
      await resetBetweenSubcases();
      const quirks = kind === 'mismatch' ? { mismatchOn: '02 03 04' } : { timeoutWriteOn: '02 03 04' };
      const { device, mkbw } = await connectAndEnable('g60', { quirks });
      const { vm } = await mountProfileSelect();

      clearToasts();
      vm.editing = 0;
      vm.draft = 'BadRename';
      await settle(vm.finishRename(true));
      if (kind === 'mismatch') expect(mkbw.boardStop).not.toBeNull();
      else expect(mkbw.sessionStop?.kind).toBe('timeout');

      const errs = errorToasts();
      expect(errs).toHaveLength(1);
      expect(errs[0].text).toBe(
        kind === 'mismatch'
          ? tr('mkbw.stop.boardToast', { name: device.displayName, what: tr('device.rename') })
          : tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: tr('device.rename') }),
      );
      await expectRecoveryAction(errs[0]);
    }

    // 3. ProfilesPage.use(1) on mismatch stop and timeout stop (ProfilesPage.vue:88).
    for (const kind of ['mismatch', 'timeout'] as const) {
      await resetBetweenSubcases();
      const quirks = kind === 'mismatch' ? { mismatchOn: '02 03 02' } : { timeoutWriteOn: '02 03 02' };
      const { device, mkbw } = await connectAndEnable('g60', { quirks });
      await settle(usePerformanceStore().load());

      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/profiles', component: ProfilesPage }] });
      await router.push('/profiles');
      const pageW = mount(ProfilesPage, { global: { plugins: [router] }, attachTo: document.body });
      mountedWrappers.push(pageW);
      await flushPromises();
      await nextTick();
      expect(usePerformanceStore().loading).toBe(false);

      const origSwitch = device.switchProfile.bind(device);
      let switchP: Promise<void> | null = null;
      vi.spyOn(device, 'switchProfile').mockImplementationOnce((idx) => {
        switchP = origSwitch(idx);
        return switchP;
      });

      clearToasts();
      await pageW.findAll('.pfc')[1].find('.pfc__foot button').trigger('click');
      expect(switchP).not.toBeNull();
      await settle(switchP!.catch(() => undefined));
      await flushPromises();
      await nextTick();

      if (kind === 'mismatch') expect(mkbw.boardStop).not.toBeNull();
      else expect(mkbw.sessionStop?.kind).toBe('timeout');

      const errs = errorToasts();
      expect(errs).toHaveLength(1);
      expect(errs[0].text).toBe(
        kind === 'mismatch'
          ? tr('mkbw.stop.boardToast', { name: device.displayName, what: tr('device.profile') })
          : tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: tr('device.profile') }),
      );
      await expectRecoveryAction(errs[0]);
    }

    // 4. ProfileCard.save() on mismatch stop and timeout stop (ProfileCard.vue:123).
    for (const kind of ['mismatch', 'timeout'] as const) {
      await resetBetweenSubcases();
      const quirks = kind === 'mismatch' ? { mismatchOn: '02 03 04' } : { timeoutWriteOn: '02 03 04' };
      const { device, mkbw } = await connectAndEnable('g60', { quirks });
      const card = mountProfileCard(0, device.profileNames[0]);

      const origRename = device.renameProfile.bind(device);
      let renameP: Promise<void> | null = null;
      vi.spyOn(device, 'renameProfile').mockImplementationOnce((idx, name) => {
        renameP = origRename(idx, name);
        return renameP;
      });

      clearToasts();
      await editAndSaveCard(card, 'CardStop');
      expect(renameP).not.toBeNull();
      await settle(renameP!.catch(() => undefined));
      await flushPromises();
      await nextTick();

      if (kind === 'mismatch') expect(mkbw.boardStop).not.toBeNull();
      else expect(mkbw.sessionStop?.kind).toBe('timeout');

      const errs = errorToasts();
      expect(errs).toHaveLength(1);
      await expectRecoveryAction(errs[0]);
      expect(card.get('.pfc__err').attributes('role')).toBeUndefined();
      expect(card.find('[role="alert"]').exists()).toBe(false);
    }
  }, 30000);

  it('G5 (kills MW6-64): direct sync.flush() under mid-batch identity drift rejects with ReportedError(sync.lost) and 0 toasts', async () => {
    const { device, sync, mock } = await connectAndEnable('g60', { quirks: { secondBoard: '00f09999' } });
    const k0 = device.keys[0];
    const origPerf0 = await settle(mock.getPerformance(k0));

    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async () => {
      await mock.getDeviceInfo(); // throws GenericIdentityChangedError
    });

    sync.enqueue(makePerfJob(k0.row, k0.col, origPerf0, origPerf0.normalPress === 1.5 ? 2.0 : 1.5));
    clearToasts();

    const caughtErr = await settle(sync.flush()).then(() => null, (err: unknown) => err);

    expect(caughtErr).toBeInstanceOf(ReportedError);
    expect(isReported(caughtErr)).toBe(true);
    expect((caughtErr as Error).message).toBe(tr('sync.lost'));
    expect(useToast().items.value).toEqual([]);
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
  });
});
