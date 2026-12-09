// MKB-W v6.48f re-review gap tests (G-F1-1..5):
// kills surviving F1 mutants L1, V1, C3, C4, C5, R1, S1, S2.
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
import * as keyboardExportMod from '../src/data/keyboardExport';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { GenericMockTransport, SAVE_GROUP } from '../src/protocol';
import type { Performance } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import type { SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30000 });

const NOSERIAL = '000000000000000000000000';

const tracker = createPiniaTracker();
let pinia: Pinia;
const mounted: VueWrapper[] = [];

function makeRouter(): Router {
  return createRouter({ history: createMemoryHistory(), routes });
}

function readStoredRecord(kbKey: string): MkbwRecord {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  if (!raw) throw new Error(`Missing stored record for ${kbKey}`);
  return JSON.parse(raw) as MkbwRecord;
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

function rgbSleepJob(val: number, before = 5, key = 'rgbSleep'): SyncJob {
  return {
    key,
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
  vi.spyOn(keyboardExportMod, 'downloadKeyboardExport').mockImplementation(() => undefined);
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

describe('MKB-W v6.48f re-review gaps (G-F1-1..5)', () => {
  it('G-F1-1 (kills L1): noserial mid-batch live entry keeps journalPaused false, writesActive true, banner on with no announce, and pill writing', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: NOSERIAL } });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/lighting');
    const { w: tb } = await mountWithRouter(TopBar, '/lighting');

    const bannerEl = () => banner.get('[data-testid="view-mode-banner"]');
    const announceEl = () => banner.get('[data-testid="view-mode-announce"]');
    const initialAnnounce = announceEl().text();
    expect(bannerEl().attributes('data-banner-state')).toBe('on');
    expect(initialAnnounce).toContain(t('mkbw.banner.onTitle'));

    const mock = device.transport as GenericMockTransport;
    const origSetRgbSleep = mock.setRgbSleep.bind(mock);

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const spy = vi.spyOn(mock, 'setRgbSleep').mockImplementationOnce(async (mins) => {
      await gate;
      return origSetRgbSleep(mins);
    });

    sync.enqueue(rgbSleepJob(15));
    const flushP = sync.flush();

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    await nextTick();

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(false);
    expect(mkbw.journalPausedCount).toBe(0);
    expect(mkbw.shownJournal).toEqual([]);
    expect(mkbw.writesActive).toBe(true);
    expect(bannerEl().attributes('data-banner-state')).toBe('on');
    expect(announceEl().text()).toBe(initialAnnounce);
    expect(tb.get('.pill').text()).toBe(t('sync.writing'));

    release();
    await flushP;
    await flushPromises();
    spy.mockRestore();

    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journalPaused).toBe(false);
    expect(mkbw.writesActive).toBe(true);
    expect(bannerEl().attributes('data-banner-state')).toBe('on');
    expect(announceEl().text()).toBe(initialAnnounce);
    expect(tb.get('.pill').text()).toContain(t('mkbw.sync.saved'));
  });

  it('G-F1-2 (kills V1, C3, C5, C4): other-profile stray entry keeps banner on, list and unplug step clean mid-batch; settled replug panel hides recovery steps mid-save', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();

    // Part 1 (V1, C3, C5): profile 1 active, profile 2 has a stray atOnce entry; hold an onCommit job on profile 1.
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const mock1 = device.transport as GenericMockTransport;
    const p0 = await mock1.getPerformance({ row: 1, col: 0 });
    const currentSleep = await mock1.getRgbSleep();
    await device.disconnect({ flush: false });

    const rec1 = readStoredRecord(kbKey);
    rec1.journal = [{
      id: 'p2-stray:1',
      profile: 1,
      kind: 'profileName',
      applied: 'atOnce',
      targets: [{ target: 'profileName:1', before: 'OtherName' }],
      state: 'stray',
    }];
    writeStoredRecord(kbKey, rec1);

    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(device.activeProfile).toBe(0);
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journal).toHaveLength(1);

    const { w: banner } = await mountWithRouter(ViewModeBanner, '/performance');
    const { w: card } = await mountWithRouter(GenericWriteCard, '/settings');

    const expectedP2Item = t('mkbw.stop.journalItem', { what: t('mkbw.kind.profileName'), profile: 'profile 2' });
    const mock2 = device.transport as GenericMockTransport;
    const origSetPerf = mock2.setPerformance.bind(mock2);

    let release1!: () => void;
    const gate1 = new Promise<void>((r) => { release1 = r; });
    const perfSpy = vi.spyOn(mock2, 'setPerformance').mockImplementationOnce(async (pos, perf) => {
      await gate1;
      return origSetPerf(pos, perf);
    });

    sync.enqueue(makePerfJob(1, 0, p0, p0.normalPress === 1.5 ? 1.8 : 1.5, 0));
    const flushP1 = sync.flush();

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    await nextTick();

    // Mid-batch: banner stays 'on', writesActive stays true (V1), list shows only profile-2 item (C3), no step-unplug (C5).
    expect(mkbw.journalPaused).toBe(false);
    expect(mkbw.writesActive).toBe(true);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
    const midItems = card.findAll('[data-testid="mkbw-journal-list"] li');
    expect(midItems).toHaveLength(1);
    expect(midItems[0].text()).toContain(expectedP2Item);
    expect(card.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);

    release1();
    await flushP1;
    await flushPromises();
    await nextTick();
    perfSpy.mockRestore();

    // Post-batch: same state.
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.journalPaused).toBe(false);
    expect(mkbw.writesActive).toBe(true);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
    const afterItems = card.findAll('[data-testid="mkbw-journal-list"] li');
    expect(afterItems).toHaveLength(1);
    expect(afterItems[0].text()).toContain(expectedP2Item);
    expect(card.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);

    // Part 2 (C4): reconnect with a stored entry that the replug check settles so only lastReplugCheck keeps the panel open.
    const part2Quirks = { serial: '222222222222222222222222' };
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: part2Quirks });
    const kbKey2 = mkbw.activeKbKey!;
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
    await device.disconnect({ flush: false });

    const rec2 = readStoredRecord(kbKey2);
    rec2.journal = [{
      id: 'settled:1',
      profile: null,
      kind: 'rgbSleep',
      applied: 'atOnce',
      targets: [{ target: 'rgbSleep', before: currentSleep }],
      state: 'stray',
    }];
    writeStoredRecord(kbKey2, rec2);

    await device.connectGenericMock('g60', { latencyMs: 0, quirks: part2Quirks });
    await mkbw.waitForFactsRead();
    await flushPromises();
    await nextTick();

    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.lastReplugCheck).not.toBeNull();
    expect(mkbw.lastReplugCheck!.failed).toBe(false);
    expect(mkbw.lastReplugCheck!.stillDifferentCount).toBe(0);
    expect(mkbw.writesActive).toBe(true);
    expect(card.find('[data-testid="mkbw-recovery-panel"]').exists()).toBe(true);
    expect(card.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);

    const mock3 = device.transport as GenericMockTransport;
    const origSetRgbSleep = mock3.setRgbSleep.bind(mock3);
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => { release2 = r; });
    const rgbSpy = vi.spyOn(mock3, 'setRgbSleep').mockImplementationOnce(async (mins) => {
      await gate2;
      return origSetRgbSleep(mins);
    });

    sync.enqueue(rgbSleepJob(15, currentSleep));
    const flushP2 = sync.flush();

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    await nextTick();

    expect(mkbw.shownJournal).toEqual([]);
    expect(card.find('[data-testid="mkbw-recovery-panel"]').exists()).toBe(true);
    expect(card.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);

    release2();
    await flushP2;
    await flushPromises();
    rgbSpy.mockRestore();

    expect(mkbw.journal).toHaveLength(0);
    expect(card.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);
  });

  it('G-F1-3 (kills R1): MkbwPageLine for a non-ok kind keeps its own reason while another kind is mid-batch', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { areas: 0 } });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const expectedReason = t('mkbw.feat.lightingMissing');
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.featureChecks.lightBase.ok).toBe(false);
    expect(mkbw.featureChecks.lightBase.reason).toBe(expectedReason);

    const { w: pageLine } = await mountWithRouter(MkbwPageLine, '/lighting', { kind: 'lightBase' });
    const expectedLine = t('mkbw.page.unavailable', { reason: expectedReason });
    expect(pageLine.get('[data-testid="mkbw-page-line-lightBase"]').text()).toBe(expectedLine);

    const mock = device.transport as GenericMockTransport;
    const origSetRgbSleep = mock.setRgbSleep.bind(mock);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const spy = vi.spyOn(mock, 'setRgbSleep').mockImplementationOnce(async (mins) => {
      await gate;
      return origSetRgbSleep(mins);
    });

    sync.enqueue(rgbSleepJob(15));
    const flushP = sync.flush();

    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));
    await nextTick();

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(false);
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.refusalReason('lightBase')).toBe(expectedReason);
    const lineText = pageLine.get('[data-testid="mkbw-page-line-lightBase"]').text();
    expect(lineText).toBe(expectedLine);
    expect(lineText).not.toContain(t('mkbw.refusal.journalBlocking', { k: 1 }));

    release();
    await flushP;
    await flushPromises();
    spy.mockRestore();

    expect(mkbw.journal).toHaveLength(0);
    expect(pageLine.get('[data-testid="mkbw-page-line-lightBase"]').text()).toBe(expectedLine);
  });

  it('G-F1-4 (kills S1): activeProfile change mid-batch ends the grant synchronously and stops the next job from writing', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const mock = device.transport as GenericMockTransport;
    const startIdx = mock.frameLog.length;

    let reachedVerify!: () => void;
    const atVerify = new Promise<void>((r) => { reachedVerify = r; });
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((r) => { releaseVerify = r; });

    sync.enqueue({
      ...rgbSleepJob(15, 5, 'rgbSleep:1'),
      verify: async (tr) => {
        reachedVerify();
        await verifyGate;
        return (await tr.getRgbSleep()) === 15;
      },
    });
    sync.enqueue(rgbSleepJob(20, 15, 'rgbSleep:2'));

    const flushP = sync.flush().catch(() => undefined);
    await atVerify;

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(false);
    expect(mock.hasGenericGrant).toBe(true);

    // Board-side profile change triggers mkbw's sync activeProfile watcher -> syncGrant() must end the grant.
    mock.setHardwareProfile(1);
    const profileChangeP = device.profileChangedOnKeyboard(1);

    expect(device.activeProfile).toBe(1);
    expect(mock.hasGenericGrant).toBe(false);

    releaseVerify();
    await flushP;
    await profileChangeP;
    await mkbw.waitForFactsRead();
    await flushPromises();

    // Only job 1's write frame (02 0D 00) went out; job 2 wrote 0 frames.
    const writeFrames = mock.frameLog.slice(startIdx).filter((e) => isWriteCommand(e.req));
    expect(writeFrames).toHaveLength(1);
    expect(await mock.getRgbSleep()).toBe(15);
  });

  it('G-F1-5 (kills S2): disableWrites mid-batch keeps step 2 and step 4 disabled while live; enabled on clean end, disabled on stop end', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();

    const { w: card } = await mountWithRouter(GenericWriteCard, '/settings');
    const step1 = () => card.get('[data-testid="mkbw-step1"]').element as HTMLInputElement;
    const step2 = () => card.get('[data-testid="mkbw-step2"]').element as HTMLButtonElement;
    const step4 = () => card.get('[data-testid="mkbw-step4"]').element as HTMLButtonElement;

    async function turnOnViaCard(): Promise<void> {
      await card.get('[data-testid="mkbw-step1"]').setValue(true);
      await card.get('[data-testid="mkbw-step2"]').trigger('click');
      await vi.waitFor(() => expect(card.find('[data-testid="mkbw-saved-file"]').exists()).toBe(true), { timeout: 10000 });
      await card.get('[data-testid="mkbw-step3"]').setValue(true);
      await card.get('[data-testid="mkbw-step4"]').trigger('click');
      await nextTick();
      expect(mkbw.writesActive).toBe(true);
    }

    // Case A: clean end -> step 2 and step 4 stay disabled while live, then become enabled.
    await turnOnViaCard();

    const mockA = device.transport as GenericMockTransport;
    const origSetA = mockA.setRgbSleep.bind(mockA);
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    const spyA = vi.spyOn(mockA, 'setRgbSleep').mockImplementationOnce(async (mins) => {
      await gateA;
      return origSetA(mins);
    });

    sync.enqueue(rgbSleepJob(15));
    const flushPA = sync.flush();
    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));

    const disablePA = mkbw.disableWrites();
    await nextTick();

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(false);
    expect(step1().checked).toBe(true);
    expect(step1().disabled).toBe(true);
    expect(step2().disabled).toBe(true);
    expect(step4().disabled).toBe(true);

    releaseA();
    await flushPA;
    await disablePA;
    await flushPromises();
    await nextTick();
    spyA.mockRestore();

    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(step1().disabled).toBe(false);
    expect(step2().disabled).toBe(false);
    expect(step4().disabled).toBe(false);

    // Case B: stop quirk leaves an open entry -> step 2 and step 4 stay disabled while live and after end.
    await device.disconnect({ flush: false });
    localStorage.clear();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { mismatchOn: '02 0D 00' } });
    await flushPromises();
    await nextTick();

    await turnOnViaCard();

    const mockB = device.transport as GenericMockTransport;
    const origSetB = mockB.setRgbSleep.bind(mockB);
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => { releaseB = r; });
    const spyB = vi.spyOn(mockB, 'setRgbSleep').mockImplementationOnce(async (mins) => {
      await gateB;
      return origSetB(mins);
    });

    sync.enqueue(rgbSleepJob(15));
    const flushPB = sync.flush().catch(() => undefined);
    await vi.waitFor(() => expect(mkbw.hasBlockingJournal).toBe(true));

    const disablePB = mkbw.disableWrites();
    await nextTick();

    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(false);
    expect(step1().checked).toBe(true);
    expect(step1().disabled).toBe(true);
    expect(step2().disabled).toBe(true);
    expect(step4().disabled).toBe(true);

    releaseB();
    await flushPB;
    await disablePB;
    await flushPromises();
    await nextTick();
    spyB.mockRestore();

    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.journalPaused).toBe(true);
    expect(step2().disabled).toBe(true);
    expect(step4().disabled).toBe(true);
  });
});
