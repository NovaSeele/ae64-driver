// MKB-W v6.48f (DESIGN.md v6.48f): F1 — a running batch's own live journal entries never show as "paused".
// Safety view (`blockingJournalEntries` / `hasBlockingJournal` / `blockingTargetCount`) stays unchanged;
// shown view (`shownJournal` / `shownBlockingEntries` / `journalPaused` / `journalPausedCount`) excludes live ids.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import MkbwPageLine from '../src/components/shell/MkbwPageLine.vue';
import TopBar from '../src/components/shell/TopBar.vue';
import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { GenericMockTransport, SAVE_GROUP } from '../src/protocol';
import type { Performance } from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import type { GenericBatchHooks, SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30000 });

const tracker = createPiniaTracker();
let pinia: Pinia;
const mounted: VueWrapper[] = [];

function makeRouter(): Router {
  return createRouter({ history: createMemoryHistory(), routes });
}

function blankRecord(overrides: Partial<MkbwRecord> = {}): MkbwRecord {
  return {
    v: 1,
    rulesVersion: 1,
    optIn: null,
    stop: null,
    journal: [],
    baselines: {},
    timeouts: {},
    noserialUnchecked: {},
    noserialOpen: {},
    ...overrides,
  };
}

function writeStoredRecord(kbKey: string, rec: MkbwRecord): void {
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
}

async function mountWithRouter(
  component: Parameters<typeof mount>[0],
  path = '/settings',
  props?: Record<string, unknown>,
): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(path);
  await router.isReady();
  const w = mount(component, {
    props,
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return { w, router };
}

function rgbSleepJob(val: number, before = 5): SyncJob {
  return {
    key: 'rgbSleep',
    label: 'RGB sleep',
    kind: 'rgbSleep',
    atOnce: true,
    targets: [{ target: 'rgbSleep', before }],
    write: async (tr) => { await tr.setRgbSleep(val); },
    verify: async (tr) => (await tr.getRgbSleep()) === val,
  };
}

function makePerfJob(row: number, col: number, before: Performance, nextPressMm: number, profile = 0): SyncJob {
  const next: Performance = { ...before, normalPress: nextPressMm, normalRelease: nextPressMm };
  return {
    key: `perf:${profile}:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: `Travel ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: async (tr) => { await tr.setPerformance({ row, col }, next); },
    verify: async (tr) => {
      const read = await tr.getPerformance({ row, col });
      return Math.abs(read.normalPress - next.normalPress) < 0.005
        && Math.abs(read.normalRelease - next.normalRelease) < 0.005;
    },
  };
}

/** Wrap the store's `onBatchEnd` hook before `useMkbwStore()` registers it so tests can count calls while keeping real cleanup. */
function spyOnBatchEnd() {
  const sync = useSyncStore();
  const orig = sync.setGenericHooks;
  const spy = vi.fn<() => void>();
  vi.spyOn(sync, 'setGenericHooks').mockImplementation((h: GenericBatchHooks) => orig({
    ...h,
    onBatchEnd: () => {
      spy();
      h.onBatchEnd?.();
    },
  }));
  return spy;
}

/** Advance fake setTimeout in small steps until `promise` settles. */
async function settleTimers<T>(promise: Promise<T>, stepMs = 50, maxSteps = 400): Promise<T> {
  let done = false;
  let val!: T;
  let err: unknown;
  let failed = false;
  promise.then(
    (v) => { done = true; val = v; },
    (e) => { done = true; failed = true; err = e; },
  );
  for (let i = 0; i < maxSteps && !done; i++) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  if (!done) throw new Error('settleTimers: timed out');
  if (failed) throw err;
  return val;
}

beforeEach(() => {
  installLocks();
  fakeProfilePollInterval();
  pinia = tracker.freshPinia();
  setLocale('vi');
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1000 } }]); }
    unobserve() {}
    disconnect() {}
  });
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  await tracker.disconnectAll();
  removeLocks();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  setLocale('vi');
});

describe('MKB-W v6.48f F1: live journal entries never show as paused', () => {
  it('F1-a: mid-batch live entry keeps writesActive, banner on (no announce), TopBar writing, no MkbwPageLine journalBlocking, no card recovery panel (kills MF1-1, MF1-2, MF1-3, MF1-4, MF1-9)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/lighting');
    const { w: tb } = await mountWithRouter(TopBar, '/lighting');
    const { w: pageLine } = await mountWithRouter(MkbwPageLine, '/lighting', { kind: 'rgbSleep' });
    const { w: card } = await mountWithRouter(GenericWriteCard, '/settings');

    const bannerEl = () => banner.get('[data-testid="view-mode-banner"]');
    const announceEl = () => banner.get('[data-testid="view-mode-announce"]');
    const initialAnnounce = announceEl().text();
    expect(bannerEl().attributes('data-banner-state')).toBe('on');
    expect(initialAnnounce).toContain(t('mkbw.banner.onTitle'));

    const mock = device.transport as GenericMockTransport;
    const origSetRgbSleep = mock.setRgbSleep.bind(mock);

    // Gate first batch mid-write (after journalStart, before batch ends)
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => { release1 = r; });
    const spy1 = vi.spyOn(mock, 'setRgbSleep').mockImplementationOnce(async (mins) => {
      await gate1;
      return origSetRgbSleep(mins);
    });

    sync.enqueue(rgbSleepJob(15));
    const flushP1 = sync.flush();

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    await nextTick();

    // Safety view still sees the live entry; shown view excludes it.
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.blockingTargetCount).toBe(1);
    expect(mkbw.shownJournal).toEqual([]);
    expect(mkbw.shownBlockingEntries).toEqual([]);
    expect(mkbw.journalPaused).toBe(false);
    expect(mkbw.journalPausedCount).toBe(0);
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.canWriteKind('rgbSleep')).toBe(true);
    expect(device.canWrite('rgbSleep')).toBe(true);

    // Banner stays 'on' and never announces 'paused'
    expect(bannerEl().attributes('data-banner-state')).toBe('on');
    expect(announceEl().text()).toBe(initialAnnounce);
    expect(announceEl().text()).not.toContain(t('mkbw.banner.pausedTitle'));

    // TopBar pill shows sync.writing and never the paused title
    const pill = tb.get('.pill');
    expect(pill.text()).toBe(t('sync.writing'));
    expect(pill.text()).not.toBe(t('mkbw.banner.pausedTitle'));
    expect(pill.classes()).not.toContain('pill--stop');

    // MkbwPageLine shows no journalBlocking line; GenericWriteCard shows no recovery panel
    expect(pageLine.find('[data-testid="mkbw-page-line-rgbSleep"]').exists()).toBe(false);
    expect(card.find('[data-testid="mkbw-recovery-panel"]').exists()).toBe(false);
    expect(card.get('[data-testid="mkbw-write-card"]').classes()).not.toContain('mkbw-card--warn');

    // Release batch -> succeeds -> still 'on', journal empty, announcement unchanged
    release1();
    await flushP1;
    await flushPromises();
    spy1.mockRestore();

    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journalPaused).toBe(false);
    expect(mkbw.writesActive).toBe(true);
    expect(bannerEl().attributes('data-banner-state')).toBe('on');
    expect(announceEl().text()).toBe(initialAnnounce);
    expect(tb.get('.pill').text()).toContain(t('mkbw.sync.saved'));

    // Second gated batch + disableWrites mid-batch: MkbwPageLine becomes visible (writesEnabled=false)
    // and must render readOnly rather than journalBlocking while the live entry is in flight (kills MF1-4).
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => { release2 = r; });
    const spy2 = vi.spyOn(mock, 'setRgbSleep').mockImplementationOnce(async (mins) => {
      await gate2;
      return origSetRgbSleep(mins);
    });

    sync.enqueue(rgbSleepJob(20, 15));
    const flushP2 = sync.flush();

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    const disableP = mkbw.disableWrites();
    await nextTick();

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(false);
    const line = pageLine.get('[data-testid="mkbw-page-line-rgbSleep"]');
    expect(line.text()).toContain(t('mkbw.page.readOnly'));
    expect(line.text()).not.toContain(t('mkbw.refusal.journalBlocking', { k: 1 }));
    expect(line.classes()).not.toContain('mkbw-line--warn');

    release2();
    await flushP2;
    await disableP;
    await flushPromises();
    spy2.mockRestore();

    expect(mkbw.journal).toHaveLength(0);
  });

  it('F1-b: batch ending in timeout stop leaves an open entry that pauses after batch ends with stop precedence (kills MF1-5)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const device = useDeviceStore();
    const sync = useSyncStore();

    await settleTimers(device.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '02 0D 00' } }));
    const mkbw = useMkbwStore();
    await settleTimers(mkbw.takeOptInBackup());
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/lighting');
    const { w: tb } = await mountWithRouter(TopBar, '/lighting');
    const { w: pageLine } = await mountWithRouter(MkbwPageLine, '/lighting', { kind: 'rgbSleep' });
    const { w: card } = await mountWithRouter(GenericWriteCard, '/settings');

    sync.enqueue(rgbSleepJob(15));
    await settleTimers(sync.flush().catch(() => undefined));
    await flushPromises();

    // Entry left by stop is no longer live: journalPaused is true, and sessionStop takes banner precedence.
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(true);
    expect(mkbw.journalPausedCount).toBe(1);
    expect(mkbw.writesActive).toBe(false);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('sessionStop');

    // Clear session stop -> banner, pill, page line, and card show 'paused' for the left entry.
    mkbw.sessionStop = null;
    await nextTick();

    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('paused');
    expect(banner.get('.vmb__text').text()).toContain(t('mkbw.banner.pausedBody', { k: 1 }));
    expect(tb.get('.pill').text()).toBe(t('mkbw.banner.pausedTitle'));
    expect(pageLine.get('[data-testid="mkbw-page-line-rgbSleep"]').text()).toContain(
      t('mkbw.refusal.journalBlocking', { k: 1 }),
    );
    expect(card.find('[data-testid="mkbw-recovery-panel"]').exists()).toBe(true);
  });

  it('F1-c: reload with a stored open journal entry for this board shows banner paused and journalPaused true (kills MF1-2, MF1-9)', async () => {
    const device1 = useDeviceStore();
    await device1.connectGenericMock('g60', { latencyMs: 0 });
    const kbKey = useMkbwStore().activeKbKey!;
    await device1.disconnect({ flush: false });

    // Seed stored open entry before creating a fresh Pinia (simulating a page reload)
    writeStoredRecord(kbKey, blankRecord({
      journal: [{
        id: 'prev-page:1',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 55 }],
        state: 'writing',
      }],
    }));

    pinia = tracker.freshPinia();
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.waitForFactsRead();
    await flushPromises();

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/lighting');
    const { w: tb } = await mountWithRouter(TopBar, '/lighting');
    const { w: card } = await mountWithRouter(GenericWriteCard, '/settings');

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(true);
    expect(mkbw.journalPausedCount).toBe(1);
    expect(mkbw.writesActive).toBe(false);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('paused');
    expect(tb.get('.pill').text()).toBe(t('mkbw.banner.pausedTitle'));
    expect(card.find('[data-testid="mkbw-recovery-panel"]').exists()).toBe(true);
  });

  it('F1-d: runGenericBatch calls onBatchEnd once per batch in edit success, edit stop, and restore mode (kills MF1-7)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;

    const onBatchEnd = vi.fn();
    sync.setGenericHooks({ onBatchEnd });
    await mock.getRgbSleep();
    mock.grantGenericWrites(['rgbSleep']);

    // 1. Edit mode success
    const ok1 = await sync.runGenericBatch([rgbSleepJob(15)], { mode: 'edit' });
    expect(ok1).toBe(true);
    expect(onBatchEnd).toHaveBeenCalledTimes(1);

    // 2. Edit mode stop (verify mismatch)
    const ok2 = await sync.runGenericBatch([{
      ...rgbSleepJob(20, 15),
      verify: async () => false,
    }], { mode: 'edit' });
    expect(ok2).toBe(false);
    expect(onBatchEnd).toHaveBeenCalledTimes(2);

    // 3. Restore mode
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock2 = device.transport as GenericMockTransport;
    await mock2.getRgbSleep();
    mock2.grantGenericWrites(['rgbSleep']);

    const ok3 = await sync.runGenericBatch([rgbSleepJob(10, 5)], { mode: 'restore' });
    expect(ok3).toBe(true);
    expect(onBatchEnd).toHaveBeenCalledTimes(3);
  });

  it('F1-e: journal entry left writing by a thrown path blocks after batch ends via onBatchEnd (kills MF1-5, MF1-6, MF1-7)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/lighting');
    const { w: tb } = await mountWithRouter(TopBar, '/lighting');
    const { w: card } = await mountWithRouter(GenericWriteCard, '/settings');

    // Throw right after journalStart, before write/verify runs -> endOnOwnError leaves the entry 'writing'
    // without calling journalUpdate or journalRemove; only onBatchEnd clears liveJournalIds.
    const mock = device.transport as GenericMockTransport;
    vi.spyOn(mock, 'setGenericBeforeSend').mockImplementationOnce(() => {
      throw new Error('simulated runner failure');
    });

    sync.enqueue(rgbSleepJob(15));
    await sync.flush().catch(() => undefined);
    await flushPromises();

    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('writing');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(true);
    expect(mkbw.journalPausedCount).toBe(1);
    expect(mkbw.shownBlockingEntries).toHaveLength(1);
    expect(mkbw.writesActive).toBe(false);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('paused');
    expect(tb.get('.pill').text()).toBe(t('mkbw.banner.pausedTitle'));
    expect(card.find('[data-testid="mkbw-recovery-panel"]').exists()).toBe(true);
  });

  it('F1-f: disconnecting and reconnecting mid-batch clears liveJournalIds so the stored entry pauses the new connection (kills MF1-8)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/lighting');

    const mock1 = device.transport as GenericMockTransport;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.spyOn(mock1, 'setRgbSleep').mockImplementationOnce(async () => {
      await gate;
    });

    // Use before: 55 (differs from default) so the replug check on reconnect keeps the same entry id open as 'differs'.
    sync.enqueue(rgbSleepJob(15, 55));
    const flushP = sync.flush().catch(() => undefined);

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    expect(mkbw.journalPaused).toBe(false);

    // Disconnect and reconnect while connection 1's batch is still suspended (its onBatchEnd has NOT run yet).
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    // Connection change emptied liveJournalIds, so the persisted entry pauses connection 2 immediately.
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(true);
    expect(mkbw.journalPausedCount).toBe(1);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('paused');

    // Clean up suspended promise from connection 1
    release();
    await flushP;
  });

  it('F1-g (i): beforeBatch throwing before journalStart still calls onBatchEnd once and leaves liveJournalIds empty (kills MF1-10)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const onBatchEndSpy = spyOnBatchEnd();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    // Writes stay off -> beforeBatch throws PermanentSyncError before any journalStart.
    expect(mkbw.writesActive).toBe(false);

    const ok = await sync.runGenericBatch([rgbSleepJob(15)]);
    expect(ok).toBe(false);
    expect(onBatchEndSpy).toHaveBeenCalledTimes(1);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journalPaused).toBe(mkbw.hasBlockingJournal);
  });

  it('F1-g (ii): write throwing after journalStart calls onBatchEnd once and leaves liveJournalIds empty (kills MF1-10; see also F1-e)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const onBatchEndSpy = spyOnBatchEnd();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    // Job writes a frame after journalStart and then throws a non-transport error (see also F1-e for a throw leaving state 'writing').
    sync.enqueue({
      ...rgbSleepJob(15),
      write: async (tr) => {
        await tr.setRgbSleep(15);
        throw new Error('simulated write error');
      },
    });
    await sync.flush().catch(() => undefined);
    await flushPromises();

    expect(onBatchEndSpy).toHaveBeenCalledTimes(1);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(mkbw.hasBlockingJournal);
  });

  it('F1-g (iii): mid-batch stop (mismatch) calls onBatchEnd once and leaves liveJournalIds empty (kills MF1-10)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const onBatchEndSpy = spyOnBatchEnd();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    sync.enqueue({
      ...rgbSleepJob(15),
      verify: async () => false,
    });
    await sync.flush().catch(() => undefined);
    await flushPromises();

    expect(mkbw.boardStop).not.toBeNull();
    expect(onBatchEndSpy).toHaveBeenCalledTimes(1);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(mkbw.hasBlockingJournal);
  });

  it('F1-g (iv): mid-batch disconnect unwinds with onBatchEnd once, empties liveJournalIds, and reconnect shows paused (kills MF1-8, MF1-10)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const onBatchEndSpy = spyOnBatchEnd();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/lighting');

    const mock1 = device.transport as GenericMockTransport;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.spyOn(mock1, 'setRgbSleep').mockImplementationOnce(async () => {
      await gate;
    });

    sync.enqueue(rgbSleepJob(15, 55));
    const flushP = sync.flush().catch(() => undefined);

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    expect(mkbw.journalPaused).toBe(false);
    expect(onBatchEndSpy).toHaveBeenCalledTimes(0);

    // Unplug mid-batch, unwind the suspended batch, then reconnect the same board (extends F1-f with unwind assertion).
    await device.disconnect({ flush: false });
    release();
    await flushP;
    await flushPromises();

    expect(onBatchEndSpy).toHaveBeenCalledTimes(1);
    expect(mkbw.journalPaused).toBe(mkbw.hasBlockingJournal);

    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(true);
    expect(mkbw.journalPaused).toBe(mkbw.hasBlockingJournal);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('paused');
  });

  it('F1-g (v): depth-guard rejection refuses batch B without calling onBatchEnd and keeps batch A live until A finishes (kills MF1-11)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const onBatchEndSpy = spyOnBatchEnd();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/lighting');

    const mock = device.transport as GenericMockTransport;
    const origSetRgbSleep = mock.setRgbSleep.bind(mock);
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    vi.spyOn(mock, 'setRgbSleep').mockImplementationOnce(async (mins) => {
      await gateA;
      return origSetRgbSleep(mins);
    });

    sync.enqueue(rgbSleepJob(15));
    const flushA = sync.flush();

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    await nextTick();
    expect(onBatchEndSpy).toHaveBeenCalledTimes(0);
    expect(mkbw.journalPaused).toBe(false);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');

    // Concurrent batch B hits depth guard: rejects with mkbw.contract.refused, must NOT call onBatchEnd, A stays live.
    await expect(sync.runGenericBatch([rgbSleepJob(20, 15)])).rejects.toThrow(t('mkbw.contract.refused'));
    await nextTick();

    expect(onBatchEndSpy).toHaveBeenCalledTimes(0);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(false);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');

    // Release batch A -> finishes cleanly, onBatchEnd fires once, live set empty.
    releaseA();
    await flushA;
    await flushPromises();

    expect(onBatchEndSpy).toHaveBeenCalledTimes(1);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journalPaused).toBe(mkbw.hasBlockingJournal);
  });

  it('F1-h: generic one-job batches of device.switchProfile and device.renameProfile stay non-paused mid-batch and clear cleanly after tail', async () => {
    const device = useDeviceStore();
    const onBatchEndSpy = spyOnBatchEnd();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/profiles');
    const { w: tb } = await mountWithRouter(TopBar, '/profiles');
    const { w: selectLine } = await mountWithRouter(MkbwPageLine, '/profiles', { kind: 'profileSelect' });
    const { w: nameLine } = await mountWithRouter(MkbwPageLine, '/profiles', { kind: 'profileName' });

    const mock = device.transport as GenericMockTransport;
    const origSetActiveProfile = mock.setActiveProfile.bind(mock);
    const origSetProfileName = mock.setProfileName.bind(mock);

    // 1. device.switchProfile(1) held mid-batch
    let releaseSwitch!: () => void;
    const gateSwitch = new Promise<void>((r) => { releaseSwitch = r; });
    vi.spyOn(mock, 'setActiveProfile').mockImplementationOnce(async (i) => {
      await gateSwitch;
      return origSetActiveProfile(i);
    });

    const switchP = device.switchProfile(1);
    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    await nextTick();

    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
    expect(mkbw.journalPaused).toBe(false);
    // Matches AE64's switchProfile/renameProfile, which do not go through flush(): pill stays non-stop and shows mkbw.sync.saved.
    expect(tb.get('.pill').classes()).not.toContain('pill--stop');
    expect(tb.get('.pill').text()).not.toContain(t('mkbw.banner.pausedTitle'));
    expect(tb.get('.pill').text()).toContain(t('mkbw.sync.saved'));
    expect(selectLine.find('[data-testid="mkbw-page-line-profileSelect"]').exists()).toBe(false);

    releaseSwitch();
    await switchP;
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(device.activeProfile).toBe(1);
    expect(onBatchEndSpy).toHaveBeenCalledTimes(1);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journalPaused).toBe(false);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');

    // 2. device.renameProfile(1, 'Alpha') held mid-batch
    expect(mkbw.canWriteProfileName(1)).toBe(true);
    let releaseRename!: () => void;
    const gateRename = new Promise<void>((r) => { releaseRename = r; });
    vi.spyOn(mock, 'setProfileName').mockImplementationOnce(async (i, name) => {
      await gateRename;
      return origSetProfileName(i, name);
    });

    const renameP = device.renameProfile(1, 'Alpha');
    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    await nextTick();

    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
    expect(mkbw.journalPaused).toBe(false);
    // Matches AE64's switchProfile/renameProfile, which do not go through flush(): pill stays non-stop and shows mkbw.sync.saved.
    expect(tb.get('.pill').classes()).not.toContain('pill--stop');
    expect(tb.get('.pill').text()).not.toContain(t('mkbw.banner.pausedTitle'));
    expect(tb.get('.pill').text()).toContain(t('mkbw.sync.saved'));
    expect(nameLine.find('[data-testid="mkbw-page-line-profileName"]').exists()).toBe(false);

    releaseRename();
    await renameP;
    await flushPromises();

    expect(device.profileNames[1]).toBe('Alpha');
    expect(onBatchEndSpy).toHaveBeenCalledTimes(2);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journalPaused).toBe(false);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
  });

  it('F1-i: timeoutWriteOn sessionStop precedence -> resolve via reconnect + keep -> second batch leaves stray entries with refusalReason item 5 and MkbwPageLine', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const device = useDeviceStore();
    const sync = useSyncStore();

    await settleTimers(device.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '02 0D 00' } }));
    const mkbw = useMkbwStore();
    await settleTimers(mkbw.takeOptInBackup());
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/performance');
    const { w: pageLine } = await mountWithRouter(MkbwPageLine, '/performance', { kind: 'perf' });

    // 1. First batch: timeoutWriteOn on rgbSleep -> sessionStop with open entry; sessionStop takes banner precedence over paused.
    sync.enqueue(rgbSleepJob(15, 55));
    await settleTimers(sync.flush().catch(() => undefined));
    await flushPromises();

    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journalPaused).toBe(true);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('sessionStop');

    // 2. Clear sessionStop via reconnect, run automatic connect-time replug check, and resolve via keepCurrentValues.
    await settleTimers(device.disconnect({ flush: false }));
    await settleTimers(device.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01 01 01' } }));
    await settleTimers(mkbw.waitForFactsRead());
    await flushPromises();

    expect(mkbw.sessionStop).toBeNull();
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('paused');
    const keepRes = await settleTimers(mkbw.keepCurrentValues());
    expect(keepRes.ok).toBe(true);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.writesActive).toBe(true);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');

    // 3. Second batch: 2 on-commit perf jobs; job 2 times out on read-back -> sessionStop, 0 commits, 2 'stray' entries.
    const mock2 = device.transport as GenericMockTransport;
    const p0 = await settleTimers(mock2.getPerformance({ row: 1, col: 0 }));
    const p1 = await settleTimers(mock2.getPerformance({ row: 1, col: 1 }));
    sync.enqueue(makePerfJob(1, 0, p0, p0.normalPress === 1.5 ? 1.8 : 1.5));
    sync.enqueue(makePerfJob(1, 1, p1, p1.normalPress === 1.6 ? 1.9 : 1.6));
    await settleTimers(sync.flush().catch(() => undefined));
    await flushPromises();

    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.journal).toHaveLength(2);
    expect(mkbw.journal.map((e) => e.state)).toEqual(['stray', 'stray']);
    expect(mkbw.journalPaused).toBe(true);
    expect(mkbw.journalPausedCount).toBe(2);

    // 4. Clear sessionStop so no earlier §14.13 item applies -> item 5 refusalReason, MkbwPageLine, and paused banner.
    mkbw.sessionStop = null;
    await nextTick();

    const expectedLine = t('mkbw.refusal.journalBlocking', { k: 2 });
    expect(mkbw.allGlobalChecksPass).toBe(true);
    expect(mkbw.hasValidStoredOptIn).toBe(true);
    expect(mkbw.journalPaused).toBe(true);
    expect(mkbw.refusalReason('perf')).toBe(expectedLine);
    expect(pageLine.get('[data-testid="mkbw-page-line-perf"]').text()).toContain(expectedLine);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('paused');
  });
});
