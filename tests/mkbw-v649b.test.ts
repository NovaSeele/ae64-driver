// DESIGN v6.49b: locale-reactive job and history labels across MKB-W stops, history rows, AE64 batches,
// old plain-label fallbacks, and r148 persisted record compatibility.
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import { longName } from '../src/components/gamepad/outputs';
import TopBar from '../src/components/shell/TopBar.vue';
import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { buildPlanB, buildRgbSleep } from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import { deniedText } from '../src/lib/deniedText';
import { formatMessage, hasRawMessage, msg } from '../src/lib/readErrorText';
import type { StoredMessage } from '../src/lib/readErrorText';
import LightingPage from '../src/pages/LightingPage.vue';
import {
  GenericMockTransport, MockTransport, SAVE_GROUP, TransportTimeoutError, WriteNotAllowedError,
} from '../src/protocol';
import { WritesDeniedError } from '../src/protocol/client';
import { controlIndex, keyIndexOf } from '../src/protocol/gamepad';
import { routes } from '../src/router';
import { useAdvancedStore } from '../src/stores/advanced';
import { useDeviceStore } from '../src/stores/device';
import { useGamepadStore } from '../src/stores/gamepad';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { useMacroStore } from '../src/stores/macro';
import {
  MKBW_BACKUP_PREFIX, MKBW_RECORD_PREFIX, perfRecordEqual, restoreResultOf, useMkbwStore,
} from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { MAX_ATTEMPTS, PermanentSyncError, useSyncStore } from '../src/stores/sync';
import type { DropSource } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { parseR148StoredRecord } from './helpers/r148RecordParser';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30000 });

const pinias = createPiniaTracker();
const mounted: VueWrapper[] = [];

async function mountMkbwUi() {
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/settings');
  await router.isReady();
  const topBar = mount(TopBar, { global: { plugins: [router] } });
  const banner = mount(ViewModeBanner, { global: { plugins: [router] } });
  const card = mount(GenericWriteCard, { global: { plugins: [router] } });
  mounted.push(topBar, banner, card);
  return { topBar, banner, card, router };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

beforeEach(() => {
  localStorage.clear();
  setLocale('vi');
  installLocks();
  fakeProfilePollInterval();
  clearToasts();
  pinias.freshPinia();
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  await pinias.disconnectAll();
  document.body.innerHTML = '';
  removeLocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

describe('DESIGN v6.49b: locale-reactive job & history labels', () => {
  it('live session stop from a labelled perf job re-translates fully (en -> vi and vi -> en) across banner, card, and sync.lastProblem', async () => {
    for (const [startLoc, nextLoc] of [['en', 'vi'], ['vi', 'en']] as const) {
      while (mounted.length) mounted.pop()!.unmount();
      localStorage.clear();
      pinias.freshPinia();
      clearToasts();
      setLocale(startLoc);

      const device = useDeviceStore();
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      const mkbw = useMkbwStore();
      const { banner, card } = await mountMkbwUi();

      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '04 02' } });
      await waitForAutoWrites(mkbw);
      await perf.load(true);

      const key = device.keys[0];
      const legend = device.legend(key);
      const cur = perf.values[key.id];
      const nextPress = Math.abs(cur.normalPress - 1.5) < 0.05 ? 1.8 : 1.5;

      expect(perf.apply([key.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'))).toBe(1);
      await sync.flush().catch(() => undefined);
      await flushPromises();
      await nextTick();

      expect(mkbw.sessionStop?.kind).toBe('timeout');
      expect(mkbw.boardStop).toBeNull();

      const assertLocale = (loc: 'en' | 'vi') => {
        const expectedLabel = tr('perf.keyLabel', { key: legend });
        const expectedReason = tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: expectedLabel });
        const expectedBannerTitle = tr('mkbw.banner.sessionStopTitle');
        const expectedBannerBody = tr('mkbw.banner.sessionStopBody', { why: tr('mkbw.banner.sessionWhyTimeout') });
        const foreignLabelWord = loc === 'vi' ? 'Travel ' : 'Hành trình ';
        const foreignStopWord = loc === 'vi' ? 'did not answer' : 'không trả lời';

        const cardReason = card.get('[data-testid="mkbw-stop-reason"]').text();
        const bannerEl = banner.get('[data-testid="view-mode-banner"]');
        const bannerText = banner.get('.vmb__text').text();

        expect(mkbw.sessionStop?.reason, loc).toBe(expectedReason);
        expect(sync.lastProblem, loc).toBe(expectedReason);
        expect(cardReason, loc).toBe(expectedReason);
        expect(cardReason, loc).toContain(expectedLabel);
        expect(cardReason, loc).not.toContain(foreignLabelWord);
        expect(cardReason, loc).not.toContain(foreignStopWord);

        expect(bannerEl.attributes('data-banner-state'), loc).toBe('sessionStop');
        expect(bannerText, loc).toContain(expectedBannerTitle);
        expect(bannerText, loc).toContain(expectedBannerBody);
        expect(bannerText, loc).not.toContain(foreignStopWord);
      };

      assertLocale(startLoc);
      setLocale(nextLoc);
      await nextTick();
      assertLocale(nextLoc);
      setLocale(startLoc);
      await nextTick();
      assertLocale(startLoc);

      await device.disconnect({ flush: false });
    }
  });

  it('live board stop from a labelled perf job re-translates across banner, card, and write report (en <-> vi)', async () => {
    setLocale('en');
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    const { banner, card } = await mountMkbwUi();

    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { mismatchOn: '04 02' } });
    await waitForAutoWrites(mkbw);
    await perf.load(true);

    const key = device.keys[0];
    const legend = device.legend(key);
    const cur = perf.values[key.id];
    const nextPress = Math.abs(cur.normalPress - 1.5) < 0.05 ? 1.8 : 1.5;

    perf.apply([key.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));
    await sync.flush().catch(() => undefined);
    await flushPromises();
    await nextTick();

    expect(mkbw.boardStop).not.toBeNull();
    for (const loc of ['en', 'vi', 'en'] as const) {
      setLocale(loc);
      await nextTick();
      const expectedLabel = tr('perf.keyLabel', { key: legend });
      const expectedReason = tr('mkbw.stop.boardToast', { name: device.displayName, what: expectedLabel });
      expect(mkbw.boardStop?.reason, loc).toBe(expectedReason);
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state'), loc).toBe('boardStop');
      expect(banner.get('.vmb__text').text(), loc).toContain(expectedReason);
      expect(card.get('[data-testid="mkbw-stop-reason"]').text(), loc).toBe(expectedReason);
      expect(mkbw.buildWriteReport().payload.stop?.reason, loc).toBe(expectedReason);
    }
  });

  it('history undo/redo rows of a perf edit and a lighting tab edit (keys & strip) re-translate on locale switch', async () => {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: (e: unknown[]) => void) {}
      observe() { this.cb([{ contentRect: { width: 400 } }]); }
      disconnect() {}
    });

    setLocale('en');
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    (mock as unknown as { latencyMs: number }).latencyMs = 0;

    const perf = usePerformanceStore();
    const lighting = useLightingStore();
    const settings = useSettingsStore();
    const history = useHistoryStore();
    await perf.load(true);
    await lighting.load(true);
    await settings.load();

    // 1. Perf edit history row (nested perf.mode inside perf.editLabel)
    const k0 = device.keys[0];
    const nextPress = Math.abs(perf.values[k0.id].normalPress - 1.5) < 0.05 ? 1.9 : 1.5;
    expect(perf.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.mode'))).toBe(1);

    expect(history.undoLabel).toBe(tr('perf.editLabel', { what: tr('perf.mode'), n: 1 }));
    expect(history.undoLabel).toContain('Mode');
    setLocale('vi');
    expect(history.undoLabel).toBe(tr('perf.editLabel', { what: tr('perf.mode'), n: 1 }));
    expect(history.undoLabel).toContain('Chế độ');
    expect(history.undoLabel).not.toContain('Mode');

    history.undo();
    setLocale('en');
    expect(history.redoLabel).toBe(tr('perf.editLabel', { what: tr('perf.mode'), n: 1 }));
    expect(history.redoLabel).toContain('Mode');

    // 2. Lighting tab edits via real LightingPage controls (nested lighting.tabKeys & lighting.tabStrip inside lighting.syncBase)
    const page = mount(LightingPage, { attachTo: document.body });
    mounted.push(page);
    await flushPromises();
    lighting.stopLivePolling();
    await flushPromises();

    // Edit Keys tab effect (area 0) while in 'en'
    setLocale('en');
    const keysEffectIdx = lighting.area0Base.mode === 0 ? 1 : 0;
    await page.findAll('.effect-btn')[keysEffectIdx].trigger('click');
    await flushPromises();

    expect(history.undoLabel).toBe(tr('lighting.syncBase', { area: tr('lighting.tabKeys') }));
    expect(history.undoLabel).toContain('Keyboard');
    setLocale('vi');
    expect(history.undoLabel).toBe(tr('lighting.syncBase', { area: tr('lighting.tabKeys') }));
    expect(history.undoLabel).toContain('Bàn phím');
    expect(history.undoLabel).not.toContain('Keyboard');

    // Switch to Strip tab (area 1) and edit effect while in 'vi'
    await page.find('[role="tab"][data-id="strip"]').trigger('click');
    await flushPromises();
    const stripEffectIdx = lighting.area1Base.mode === 0 ? 1 : 0;
    await page.findAll('.effect-btn')[stripEffectIdx].trigger('click');
    await flushPromises();

    expect(history.undoLabel).toBe(tr('lighting.syncBase', { area: tr('lighting.tabStrip') }));
    expect(history.undoLabel).toContain('Dải đèn viền');
    setLocale('en');
    expect(history.undoLabel).toBe(tr('lighting.syncBase', { area: tr('lighting.tabStrip') }));
    expect(history.undoLabel).toContain('Edge strip');
    expect(history.undoLabel).not.toContain('Dải đèn viền');

    // 3. Settings shared labelMsg (sync + history)
    const nextSleep = settings.rgbSleep === 10 ? 15 : 10;
    settings.setRgbSleep(nextSleep);
    const enRgbLabel = history.undoLabel;
    expect(enRgbLabel).toBe(tr('settings.rgbSleep'));
    setLocale('vi');
    expect(history.undoLabel).toBe(tr('settings.rgbSleep'));
    expect(history.undoLabel).not.toBe(enRgbLabel);
  });

  it('AE64 batch failure texts (lastError, lastProblem, lastErrorDetail) re-translate on locale switch, including grouped prefixes and nested lighting labels', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    (mock as unknown as { latencyMs: number }).latencyMs = 0;

    const perf = usePerformanceStore();
    const lighting = useLightingStore();
    const sync = useSyncStore();
    await perf.load(true);
    await lighting.load(true);

    // 1. Grouped AE64 batch (4 perf keys failing verify mismatch): common prefix switches 'Travel' <-> 'Hành trình'
    const k0 = device.keys[0];
    const legend0 = device.legend(k0);
    const origGetPerf = mock.getPerformance.bind(mock);
    const spyGetPerf = vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      const rec = await origGetPerf(pos);
      return { ...rec, normalPress: 3.9, normalRelease: 3.9 };
    });
    setLocale('en');
    const fourIds = device.keys.slice(0, 4).map((k) => k.id);
    perf.apply(fourIds, () => ({ normalPress: 1.4, rtFirstTouch: 1.4 }), msg('perf.actuation'));
    await sync.flush().catch(() => undefined);
    expect(sync.state).toBe('error');
    expect(sync.lastError).toBe(tr('sync.failedSame', {
      n: 4,
      group: 'Travel',
      reasons: tr('sync.verifyMismatch').replace(/\.+$/, '').replace(/^./, (c) => c.toLowerCase()),
    }));

    setLocale('vi');
    expect(sync.lastError).toBe(tr('sync.failedSame', {
      n: 4,
      group: 'Hành trình',
      reasons: tr('sync.verifyMismatch').replace(/\.+$/, '').replace(/^./, (c) => c.toLowerCase()),
    }));
    expect(sync.lastErrorDetail).toContain(tr('perf.keyLabel', { key: legend0 }));
    expect(sync.lastErrorDetail).toContain(tr('sync.verifyMismatch'));

    // 2. Nested AE64 lighting job label (lighting.syncBase with lighting.tabStrip) + descriptor error (WriteNotAllowedError)
    spyGetPerf.mockRestore();
    sync.reset();
    vi.spyOn(mock, 'setLightingBase').mockRejectedValue(new WriteNotAllowedError());
    const nextBright = lighting.area1Base.brightness === 50 ? 60 : 50;
    lighting.applyBase(1, { brightness: nextBright }, msg('lighting.syncBase', { area: msg('lighting.tabStrip') }));
    await sync.flush().catch(() => undefined);

    expect(sync.lastError).toContain(tr('lighting.syncBase', { area: tr('lighting.tabStrip') }));
    expect(sync.lastError).toContain('Dải đèn viền');
    setLocale('en');
    expect(sync.lastError).toContain(tr('lighting.syncBase', { area: tr('lighting.tabStrip') }));
    expect(sync.lastError).toContain('Edge strip');
    expect(sync.lastError).not.toContain('Dải đèn viền');
    expect(sync.lastProblem).toBe(sync.lastError);
  });

  it('F-V649b-1(a): AE64 TransportTimeoutError re-translates wholly across lastError, lastProblem and lastErrorDetail (vi -> en and en -> vi)', async () => {
    for (const [startLoc, nextLoc] of [['vi', 'en'], ['en', 'vi']] as const) {
      localStorage.clear();
      pinias.freshPinia();
      clearToasts();
      setLocale(startLoc);

      const device = useDeviceStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      (mock as unknown as { latencyMs: number }).latencyMs = 0;
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      await perf.load(true);

      const k0 = device.keys[0];
      const legend0 = device.legend(k0);
      vi.spyOn(mock, 'setPerformance').mockRejectedValue(new TransportTimeoutError([0x04, 0x02]));
      const nextPress = Math.abs(perf.values[k0.id].normalPress - 1.5) < 0.05 ? 1.9 : 1.5;
      perf.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));

      // Exhaust retries so the job drops and sets lastProblem as well as lastError / lastErrorDetail.
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        await sync.flush().catch(() => undefined);
      }
      expect(sync.lastProblem).not.toBeNull();

      const assertInLocale = (loc: 'vi' | 'en') => {
        const expectedLabel = tr('perf.keyLabel', { key: legend0 });
        const expectedReason = tr('error.transportTimeout', { cmd: '04:02' });
        const expectedSummary = tr('sync.failed', { labels: `${expectedLabel}: ${expectedReason}` });
        const expectedDetail = `${expectedLabel}: ${expectedReason}`;
        const oldWords = loc === 'en'
          ? ['Chưa lưu', 'Hành trình', 'Bàn phím không phản hồi']
          : ['Not saved', 'Travel ', 'did not respond'];

        expect(sync.lastError, loc).toBe(expectedSummary);
        expect(sync.lastProblem, loc).toBe(expectedSummary);
        expect(sync.lastErrorDetail, loc).toBe(expectedDetail);
        for (const w of oldWords) {
          expect(sync.lastError, `${loc} lastError`).not.toContain(w);
          expect(sync.lastProblem, `${loc} lastProblem`).not.toContain(w);
          expect(sync.lastErrorDetail, `${loc} lastErrorDetail`).not.toContain(w);
        }
      };

      assertInLocale(startLoc);
      setLocale(nextLoc);
      assertInLocale(nextLoc);
      await device.disconnect({ flush: false });
    }
  });

  it('F-V649b-1(b): raw PermanentSyncError freezes the whole sentence byte-for-byte across locale switches (both directions)', async () => {
    for (const [startLoc, nextLoc] of [['vi', 'en'], ['en', 'vi']] as const) {
      localStorage.clear();
      pinias.freshPinia();
      clearToasts();
      setLocale(startLoc);

      const device = useDeviceStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      (mock as unknown as { latencyMs: number }).latencyMs = 0;
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      await perf.load(true);

      const k0 = device.keys[0];
      const legend0 = device.legend(k0);
      vi.spyOn(mock, 'setPerformance').mockRejectedValue(new PermanentSyncError('board refused'));
      const nextPress = Math.abs(perf.values[k0.id].normalPress - 1.5) < 0.05 ? 1.9 : 1.5;
      perf.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));
      await sync.flush().catch(() => undefined);

      const frozenSummary = tr('sync.failed', { labels: `${tr('perf.keyLabel', { key: legend0 })}: board refused` });
      const frozenDetail = `${tr('perf.keyLabel', { key: legend0 })}: board refused`;
      expect(sync.lastError).toBe(frozenSummary);
      expect(sync.lastProblem).toBe(frozenSummary);
      expect(sync.lastErrorDetail).toBe(frozenDetail);

      setLocale(nextLoc);
      expect(sync.lastError, `${startLoc}->${nextLoc}`).toBe(frozenSummary);
      expect(sync.lastProblem, `${startLoc}->${nextLoc}`).toBe(frozenSummary);
      expect(sync.lastErrorDetail, `${startLoc}->${nextLoc}`).toBe(frozenDetail);
      await device.disconnect({ flush: false });
    }
  });

  it('F-V649b-1(c): mixed batch (one descriptor problem + one raw problem) freezes whole summary and detail together', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    (mock as unknown as { latencyMs: number }).latencyMs = 0;
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    await perf.load(true);

    const k0 = device.keys[0];
    const k1 = device.keys[1];
    vi.spyOn(mock, 'setPerformance').mockImplementation(async (pos) => {
      if (pos.row === k0.row && pos.col === k0.col) throw new WriteNotAllowedError();
      throw new PermanentSyncError('board refused');
    });
    perf.apply([k0.id, k1.id], () => ({ normalPress: 1.7, rtFirstTouch: 1.7 }), msg('perf.actuation'));
    await sync.flush().catch(() => undefined);

    const frozenErr = sync.lastError;
    const frozenProb = sync.lastProblem;
    const frozenDetail = sync.lastErrorDetail;
    expect(frozenErr).toContain('Chưa lưu');
    expect(frozenErr).toContain('board refused');
    expect(frozenProb).toBe(frozenErr);
    expect(frozenDetail).toContain('board refused');

    setLocale('en');
    expect(sync.lastError).toBe(frozenErr);
    expect(sync.lastProblem).toBe(frozenProb);
    expect(sync.lastErrorDetail).toBe(frozenDetail);
  });

  it('F-V649b-1(d): lost-connection error (error.notConnected) re-translates vi -> en cleanly', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    (mock as unknown as { latencyMs: number }).latencyMs = 0;
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    await perf.load(true);

    const k0 = device.keys[0];
    const legend0 = device.legend(k0);
    const viNotConnected = tr('error.notConnected');
    vi.spyOn(mock, 'setPerformance').mockRejectedValue(new Error(viNotConnected));
    const nextPress = Math.abs(perf.values[k0.id].normalPress - 1.5) < 0.05 ? 1.9 : 1.5;
    perf.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await sync.flush().catch(() => undefined);
    }

    expect(sync.lastError).toContain('Chưa lưu');
    expect(sync.lastError).toContain(viNotConnected);

    setLocale('en');
    const enNotConnected = tr('error.notConnected');
    const expectedEn = tr('sync.failed', { labels: `${tr('perf.keyLabel', { key: legend0 })}: ${enNotConnected}` });
    expect(sync.lastError).toBe(expectedEn);
    expect(sync.lastProblem).toBe(expectedEn);
    expect(sync.lastErrorDetail).toBe(`${tr('perf.keyLabel', { key: legend0 })}: ${enNotConnected}`);
    expect(sync.lastError).not.toContain('Chưa lưu');
    expect(sync.lastError).not.toContain('Chưa kết nối');
  });

  it('F-V649b-1(e): generic board step-1 timeout (non-stop failure) leaves lastProblem following locale (vi <-> en)', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);
    await perf.load(true);

    // Step-1 02 03 01 timeout drops the batch unwritten with no stop and sets lastProblem.
    vi.spyOn(mock, 'getActiveProfile').mockRejectedValueOnce(new TransportTimeoutError([0x02, 0x03]));
    const k0 = device.keys[0];
    const legend0 = device.legend(k0);
    const nextPress = Math.abs(perf.values[k0.id].normalPress - 1.5) < 0.05 ? 1.9 : 1.5;
    perf.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));
    await sync.flush().catch(() => undefined);

    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect(sync.lastProblem).toBe(tr('error.transportTimeout', { cmd: '02:03' }));
    expect(sync.lastErrorDetail).toBe(`${tr('perf.keyLabel', { key: legend0 })}: ${tr('error.transportTimeout', { cmd: '02:03' })}`);

    setLocale('en');
    expect(sync.lastProblem).toBe(tr('error.transportTimeout', { cmd: '02:03' }));
    expect(sync.lastError).toBe(tr('error.transportTimeout', { cmd: '02:03' }));
    expect(sync.lastErrorDetail).toBe(`${tr('perf.keyLabel', { key: legend0 })}: ${tr('error.transportTimeout', { cmd: '02:03' })}`);
    expect(sync.lastProblem).not.toContain('Bàn phím không phản hồi');
    expect(sync.lastErrorDetail).not.toContain('Hành trình');

    setLocale('vi');
    expect(sync.lastProblem).toBe(tr('error.transportTimeout', { cmd: '02:03' }));
    expect(sync.lastProblem).not.toContain('did not respond');
  });

  it('F-V649b-2(f): mounted GenericWriteCard restore result line follows locale switches for restore stop (both directions) and restore success', async () => {
    // 1. Restore stop (both vi -> en and en -> vi)
    for (const [startLoc, nextLoc] of [['vi', 'en'], ['en', 'vi']] as const) {
      while (mounted.length) mounted.pop()!.unmount();
      localStorage.clear();
      pinias.freshPinia();
      clearToasts();
      setLocale(startLoc);

      const device = useDeviceStore();
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      const mkbw = useMkbwStore();
      const { card } = await mountMkbwUi();

      await device.connectGenericMock('g60', { latencyMs: 0 });
      const mock = device.transport as GenericMockTransport;
      await waitForAutoWrites(mkbw);
      await perf.load(true);

      const k0 = device.keys[0];
      const legend0 = device.legend(k0);
      const nextPress = Math.abs(perf.values[k0.id].normalPress - 1.5) < 0.05 ? 1.8 : 1.5;
      perf.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));
      await sync.flush();

      // Make Plan B's performance write time out so the restore stops with a jobPerf label + timeout stop reason.
      vi.spyOn(mock, 'setPerformance').mockRejectedValue(new TransportTimeoutError([0x04, 0x02]));
      await card.get('[data-testid="mkbw-restore-baseline"]').trigger('click');
      await vi.waitFor(() => expect(card.find('[data-testid="mkbw-restore-result"]').exists()).toBe(true), { timeout: 10000 });
      await flushPromises();
      await nextTick();

      const assertStopLine = (loc: 'vi' | 'en') => {
        const expectedWhat = tr('mkbw.restore.jobPerf', { key: legend0 });
        const expectedWhy = tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: expectedWhat });
        const expected = tr('mkbw.restore.stopped', { what: expectedWhat, reason: expectedWhy });
        const line = card.get('[data-testid="mkbw-restore-result"]').text();
        expect(line, loc).toBe(expected);
        const oldWords = loc === 'en'
          ? ['Khôi phục dừng ở', 'hành trình phím', 'không trả lời']
          : ['Restore stopped at', 'travel of key', 'did not answer'];
        for (const w of oldWords) expect(line, `${loc} restore stop`).not.toContain(w);
      };

      assertStopLine(startLoc);
      setLocale(nextLoc);
      await nextTick();
      assertStopLine(nextLoc);
      await device.disconnect({ flush: false });
    }

    // 2. Restore success line (vi -> en -> vi)
    while (mounted.length) mounted.pop()!.unmount();
    localStorage.clear();
    pinias.freshPinia();
    clearToasts();
    setLocale('vi');

    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    const { card } = await mountMkbwUi();

    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    await perf.load(true);

    const k0 = device.keys[0];
    const nextPress = Math.abs(perf.values[k0.id].normalPress - 1.5) < 0.05 ? 1.8 : 1.5;
    perf.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));
    await sync.flush();

    await card.get('[data-testid="mkbw-restore-baseline"]').trigger('click');
    await vi.waitFor(() => expect(card.find('[data-testid="mkbw-restore-result"]').exists()).toBe(true), { timeout: 10000 });
    await flushPromises();
    await nextTick();

    expect(card.get('[data-testid="mkbw-restore-result"]').text()).toBe(tr('mkbw.restore.done', { n: 1 }));
    expect(card.get('[data-testid="mkbw-restore-result"]').text()).toContain('Đã khôi phục');

    setLocale('en');
    await nextTick();
    expect(card.get('[data-testid="mkbw-restore-result"]').text()).toBe(tr('mkbw.restore.done', { n: 1 }));
    expect(card.get('[data-testid="mkbw-restore-result"]').text()).toContain('Restored');
    expect(card.get('[data-testid="mkbw-restore-result"]').text()).not.toContain('Đã khôi phục');

    setLocale('vi');
    await nextTick();
    expect(card.get('[data-testid="mkbw-restore-result"]').text()).toBe(tr('mkbw.restore.done', { n: 1 }));
    expect(card.get('[data-testid="mkbw-restore-result"]').text()).not.toContain('Restored');
  });

  it('v6.49b(g): AE64 keymap job label, keymap/gamepad/macro/advanced history labels, and mkbwRestore jobPerf label all use live descriptors', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    await device.connectDemo('pro-xinput');
    const mock = device.transport as MockTransport;
    (mock as unknown as { latencyMs: number }).latencyMs = 0;

    const keymap = useKeymapStore();
    const perf = usePerformanceStore();
    const gamepad = useGamepadStore();
    const macro = useMacroStore();
    const advanced = useAdvancedStore();
    const history = useHistoryStore();
    const sync = useSyncStore();

    await perf.load(true);
    await keymap.load(true);
    await gamepad.load(true);
    await macro.load(true);
    await advanced.load(true);

    // 1. Keymap history label (keymap.editLabel) AND AE64 keymap JOB label (failing write -> lastError follows)
    const k0 = device.keys[0];
    const origCode = keymap.values[0][k0.id];
    const nextCode = origCode === 0x04 ? 0x05 : 0x04;
    const spySetKey = vi.spyOn(mock, 'setKeycode').mockRejectedValue(new WriteNotAllowedError());
    keymap.applyKeycode([k0.id], nextCode);

    expect(history.undoLabel).toBe(tr('keymap.editLabel', { n: 1 }));
    expect(history.undoLabel).toContain('Đổi keymap');
    setLocale('en');
    expect(history.undoLabel).toBe(tr('keymap.editLabel', { n: 1 }));
    expect(history.undoLabel).toContain('Remap');
    expect(history.undoLabel).not.toContain('Đổi keymap');

    setLocale('vi');
    await sync.flush().catch(() => undefined);
    const viKeyErr = sync.lastError;
    expect(viKeyErr).toContain('Chưa lưu');
    setLocale('en');
    // If keymap's AE64 job froze its label (no labelMsg), F-V649b-1b would freeze the entire sentence in vi.
    expect(sync.lastError).not.toBe(viKeyErr);
    expect(sync.lastError).toContain('Not saved');
    expect(sync.lastError).not.toContain('Chưa lưu');
    spySetKey.mockRestore();

    // 2. Gamepad history label (gp.editLabel with nested stick direction name)
    setLocale('vi');
    const lyUp = controlIndex('LY+');
    const curLyKey = gamepad.config?.bindings[lyUp].key;
    const targetGpKey = device.keys.find((k) => {
      const idx = keyIndexOf(k.row, k.col);
      return idx !== null && idx !== curLyKey;
    })!;
    const targetGpIdx = keyIndexOf(targetGpKey.row, targetGpKey.col)!;
    expect(gamepad.assign(lyUp, targetGpIdx).ok).toBe(true);
    expect(history.undoLabel).toBe(tr('gp.editLabel', { what: longName('LY+') }));
    expect(history.undoLabel).toContain('Tay cầm:');
    expect(history.undoLabel).toContain('Cần trái');
    setLocale('en');
    expect(history.undoLabel).toBe(tr('gp.editLabel', { what: longName('LY+') }));
    expect(history.undoLabel).toContain('Gamepad:');
    expect(history.undoLabel).toContain('Left stick');
    expect(history.undoLabel).not.toContain('Tay cầm');
    expect(history.undoLabel).not.toContain('Cần trái');
    await sync.flush().catch(() => undefined);

    // 3. Macro history label (macro.histSave descriptor + macro.histClear live switch)
    setLocale('vi');
    const pushSpy = vi.spyOn(history, 'push');
    await macro.save(0, { valid: true, mode: 0, repeatCount: 1, actions: [{ keycode: 0x04, down: true, delay: 10 }, { keycode: 0x04, down: false, delay: 10 }] });
    const macroSaveEntry = pushSpy.mock.calls.at(-1)![0];
    expect(macroSaveEntry.labelMsg).toEqual(msg('macro.histSave', { n: 0 }));
    expect(hasRawMessage(macroSaveEntry.labelMsg!)).toBe(false);

    await macro.clearData(0);
    expect(history.undoLabel).toBe(tr('macro.histClear', { n: 0 }));
    expect(history.undoLabel).toContain('Xoá dữ liệu');
    setLocale('en');
    expect(history.undoLabel).toBe(tr('macro.histClear', { n: 0 }));
    expect(history.undoLabel).toContain('Clear data');
    expect(history.undoLabel).not.toContain('Xoá dữ liệu');

    // 4. Advanced-key history label (histSave with nested typeNameMsg + histRemove live switch)
    setLocale('vi');
    const advKey = device.keys[1];
    const dks = {
      type: 'DKS' as const,
      keys: [advKey.id] as [number],
      keycodes: [0x04, 0, 0, 0] as [number, number, number, number],
      travels: [0x01, 0, 0, 0] as [number, number, number, number],
      dbs: [0.5, 2.0] as [number, number],
    };
    await advanced.save(dks);
    const advSaveEntry = pushSpy.mock.calls.at(-1)![0];
    expect(advSaveEntry.labelMsg).toEqual(msg('advanced.histSave', {
      type: msg('advanced.typeDKS'),
      keys: device.legend(advKey),
    }));
    expect(hasRawMessage(advSaveEntry.labelMsg!)).toBe(false);

    await advanced.remove(dks);
    expect(history.undoLabel).toBe(tr('advanced.histRemove', { type: tr('advanced.typeDKS'), keys: device.legend(advKey) }));
    expect(history.undoLabel).toContain('Xoá ');
    setLocale('en');
    expect(history.undoLabel).toBe(tr('advanced.histRemove', { type: tr('advanced.typeDKS'), keys: device.legend(advKey) }));
    expect(history.undoLabel).toContain('Delete ');
    expect(history.undoLabel).not.toContain('Xoá ');

    // 5. mkbwRestore jobPerf label
    const samplePerf = { ...perf.values[k0.id], normalPress: 1.2, normalRelease: 1.2 };
    const src: RestoreProfileData = {
      profile: 0, select: null, profileNames: new Map(), lightBase: new Map(), palette: new Map(),
      ledPages: new Map(), keymap: new Map(), perf: new Map([['1,0', samplePerf]]), advanced: new Map(), rgbSleep: null,
    };
    const cur: RestoreProfileData = {
      ...src, perf: new Map([['1,0', { ...samplePerf, normalPress: 2.0, normalRelease: 2.0 }]]),
    };
    setLocale('vi');
    const jobs = buildPlanB(src, cur, { keys: [{ id: 0, row: 1, col: 0, name: 'Q' }] });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].label).toBe(tr('mkbw.restore.jobPerf', { key: 'Q' }));
    expect(jobs[0].label).toContain('hành trình phím Q');
    setLocale('en');
    expect(jobs[0].label).toBe(tr('mkbw.restore.jobPerf', { key: 'Q' }));
    expect(jobs[0].label).toContain('travel of key Q');
    expect(jobs[0].label).not.toContain('hành trình phím');
  });

  it('old plain labels (stored r148 stop with vi label, and jobs/history without labelMsg) render unchanged in en', async () => {
    // 1. Seed a real r148-shaped stored record with a Vietnamese board-stop sentence + stray journal entry
    const d0 = useDeviceStore();
    const s0 = useSyncStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    const mock0 = d0.transport as GenericMockTransport;
    const first = await waitForAutoWrites(m0);
    const orig = await mock0.getPerformance({ row: 1, col: 0 });
    const storageKey = `${MKBW_RECORD_PREFIX}${m0.activeKbKey!}`;
    const baselineId = first.backupKey!.slice(MKBW_BACKUP_PREFIX.length);
    // Write a different press value so replug check finds perf:1,0 still differing and keeps the journal row visible.
    const diverged = { ...orig, normalPress: 2.2, normalRelease: 2.2 };
    s0.enqueue({
      key: 'perf:1,0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Hành trình 1,0',
      targets: [{ target: 'perf:1,0', before: orig }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, diverged); },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), diverged),
    });
    await s0.flush();

    const r148ViStopReason = 'Mock 60 trả về giá trị khác giá trị vừa ghi (Hành trình Q). Đã dừng ghi.';
    const r148Record = {
      v: 1,
      rulesVersion: 1,
      optIn: { at: '2026-12-08T12:00:00.000Z', build: '0.3.1' },
      stop: {
        at: '2026-12-08T12:05:00.000Z',
        build: '0.3.1',
        kind: 'board',
        reason: r148ViStopReason,
        job: { kind: 'perf', targets: [{ target: 'perf:1,0', before: orig }] },
        frames: { t: 1, kind: 'perf', target: 'perf:1,0', written: ['04 02 01 00'], readBack: ['04 01 01 00'], result: 'mismatch' },
      },
      journal: [{
        id: 'r148:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: orig }],
        state: 'stray',
      }],
      baselines: { 0: baselineId },
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    };
    expect(parseR148StoredRecord(JSON.stringify(r148Record)).ok).toBe(true);
    localStorage.setItem(storageKey, JSON.stringify(r148Record));

    const mock1 = mock0.replug({});
    await d0.disconnect({ flush: false });
    pinias.freshPinia();
    setLocale('en');

    const d1 = useDeviceStore();
    const m1 = useMkbwStore();
    const { banner, card } = await mountMkbwUi();
    await d1.adoptFromFirmware(mock1, true);
    await m1.waitForFactsRead();
    await flushPromises();
    await nextTick();

    // Stored r148 Vietnamese stop reason stays verbatim in 'en' across store, banner, and card,
    // while journal UI rows render in English.
    expect(m1.unreadableRecord).toBeNull();
    expect(m1.boardStop?.reason).toBe(r148ViStopReason);
    expect(banner.get('.vmb__text').text()).toContain(r148ViStopReason);
    expect(card.get('[data-testid="mkbw-stop-reason"]').text()).toBe(r148ViStopReason);
    expect(card.get('[data-testid="mkbw-journal-list"]').text()).toContain(tr('mkbw.kind.perf'));

    // 2. Plain history entry without labelMsg renders verbatim across locale switches
    const history = useHistoryStore();
    history.push({ label: 'Hành trình 1,0', undo: () => undefined, redo: () => undefined });
    expect(history.undoLabel).toBe('Hành trình 1,0');
    setLocale('vi');
    expect(history.undoLabel).toBe('Hành trình 1,0');
    setLocale('en');
    expect(history.undoLabel).toBe('Hành trình 1,0');
    await d1.disconnect({ flush: false });

    // 3. Plain SyncJob without labelMsg: outer stop sentence translates, plain label stays as is
    localStorage.clear();
    pinias.freshPinia();
    setLocale('vi');
    const d2 = useDeviceStore();
    const s2 = useSyncStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '04 02' } });
    const mock2 = d2.transport as GenericMockTransport;
    await waitForAutoWrites(m2);
    const p2 = await mock2.getPerformance({ row: 1, col: 0 });
    s2.enqueue({
      key: 'perf:plain',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Hành trình 1,0',
      targets: [{ target: 'perf:1,0', before: p2 }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p2, normalPress: 1.9, normalRelease: 1.9 }); },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...p2, normalPress: 1.9, normalRelease: 1.9 }),
    });
    await s2.flush().catch(() => undefined);

    expect(m2.sessionStop?.reason).toBe(tr('mkbw.stop.timeoutSessionToast', { name: d2.displayName, what: 'Hành trình 1,0' }));
    setLocale('en');
    expect(m2.sessionStop?.reason).toBe(tr('mkbw.stop.timeoutSessionToast', { name: d2.displayName, what: 'Hành trình 1,0' }));
    expect(m2.sessionStop?.reason).toContain('Hành trình 1,0');
    expect(m2.sessionStop?.reason).toContain('did not answer');
  });

  it('frozen r148 parser accepts every ae64:mkbw record written after labelled jobs (journal entries, timeouts, and board stop)', async () => {
    const snapshots: Array<{ tag: string; raw: string }> = [];
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) snapshots.push({ tag: k, raw: v });
      return origSetItem.call(this, k, v);
    });

    // 1. Run real labelled jobs across perf, lighting, keymap, settings (successful writes -> journal open + remove)
    setLocale('en');
    const d1 = useDeviceStore();
    const perf1 = usePerformanceStore();
    const light1 = useLightingStore();
    const keymap1 = useKeymapStore();
    const settings1 = useSettingsStore();
    const sync1 = useSyncStore();
    const m1 = useMkbwStore();

    await d1.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(m1);
    const kbKey = m1.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    await perf1.load(true);
    await light1.load(true);
    await keymap1.load(true);
    await settings1.load();

    const k0 = d1.keys[0];
    const nextPress = Math.abs(perf1.values[k0.id].normalPress - 1.5) < 0.05 ? 1.8 : 1.5;
    perf1.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));
    light1.applyBase(0, { brightness: light1.area0Base.brightness === 50 ? 60 : 50 }, msg('lighting.syncBase', { area: msg('lighting.tabKeys') }));
    settings1.setRgbSleep(settings1.rgbSleep === 10 ? 15 : 10);
    await sync1.flush();

    expect(snapshots.some((s) => (JSON.parse(s.raw) as MkbwRecord).journal.length > 0)).toBe(true);
    await d1.disconnect({ flush: false });

    // 2. Reconnect with mismatchOn to produce a board stop + stray journal entry from a labelled perf job
    pinias.freshPinia();
    setLocale('en');
    const d2 = useDeviceStore();
    const perf2 = usePerformanceStore();
    const sync2 = useSyncStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { mismatchOn: '04 02' } });
    await waitForAutoWrites(m2);
    await perf2.load(true);

    const k2 = d2.keys[0];
    const legend2 = d2.legend(k2);
    const cur2 = perf2.values[k2.id];
    const targetPress2 = Math.abs(cur2.normalPress - 1.4) < 0.05 ? 1.7 : 1.4;
    perf2.apply([k2.id], () => ({ normalPress: targetPress2, rtFirstTouch: targetPress2 }), msg('perf.actuation'));
    await sync2.flush().catch(() => undefined);

    expect(m2.boardStop).not.toBeNull();
    const expectedEnStop = tr('mkbw.stop.boardToast', { name: d2.displayName, what: tr('perf.keyLabel', { key: legend2 }) });
    // Live session switches language cleanly
    setLocale('vi');
    expect(m2.boardStop?.reason).toBe(tr('mkbw.stop.boardToast', { name: d2.displayName, what: tr('perf.keyLabel', { key: legend2 }) }));
    await d2.disconnect({ flush: false });

    // Every single persisted snapshot must pass the frozen r148 parser with zero extra fields.
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snap of snapshots) {
      const res = parseR148StoredRecord(snap.raw);
      expect(res.ok, res.ok ? '' : `${snap.tag}: ${res.error.why}`).toBe(true);
      const parsed = JSON.parse(snap.raw) as Record<string, unknown>;
      if (parsed.stop && typeof parsed.stop === 'object') {
        expect('reasonMsg' in parsed.stop).toBe(false);
        expect('labelMsg' in parsed.stop).toBe(false);
        const stopJob = (parsed.stop as { job?: Record<string, unknown> }).job;
        if (stopJob) expect('labelMsg' in stopJob).toBe(false);
      }
      if (Array.isArray(parsed.journal)) {
        for (const entry of parsed.journal as Record<string, unknown>[]) {
          expect('labelMsg' in entry).toBe(false);
          expect('label' in entry).toBe(false);
        }
      }
    }

    // Stored stop.reason keeps the plain string written at stop time ('en') and renders unchanged after a fresh reload in 'vi'.
    const finalRaw = localStorage.getItem(storageKey)!;
    const finalParsed = JSON.parse(finalRaw) as MkbwRecord;
    expect(finalParsed.stop?.reason).toBe(expectedEnStop);
    expect(finalParsed.journal.length).toBeGreaterThan(0);

    pinias.freshPinia();
    setLocale('vi');
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();
    await d3.connectGenericMock('g60', { latencyMs: 0 });
    expect(m3.unreadableRecord).toBeNull();
    expect(m3.boardStop?.reason).toBe(expectedEnStop);
    await d3.disconnect({ flush: false });

    // 3. RestoreJob descriptors also re-translate dynamically via their label getter
    const samplePerf = { ...cur2, normalPress: 1.2, normalRelease: 1.2 };
    const src: RestoreProfileData = {
      profile: 0,
      select: null,
      profileNames: new Map(),
      lightBase: new Map(),
      palette: new Map(),
      ledPages: new Map(),
      keymap: new Map(),
      perf: new Map([['1,0', samplePerf]]),
      advanced: new Map(),
      rgbSleep: 15,
    };
    const read: RestoreProfileData = {
      ...src,
      perf: new Map([['1,0', { ...cur2, normalPress: 2.0, normalRelease: 2.0 }]]),
      rgbSleep: 30,
    };
    setLocale('en');
    const planB = buildPlanB(src, read, { keys: [{ id: 0, row: 1, col: 0, name: 'Q' }] });
    const rgbJob = buildRgbSleep(src, read)!;
    expect(planB).toHaveLength(1);
    expect(planB[0].label).toBe(tr('mkbw.restore.jobPerf', { key: 'Q' }));
    expect(rgbJob.label).toBe(tr('mkbw.restore.phaseRgbSleep'));
    setLocale('vi');
    expect(planB[0].label).toBe(tr('mkbw.restore.jobPerf', { key: 'Q' }));
    expect(rgbJob.label).toBe(tr('mkbw.restore.phaseRgbSleep'));
  });

  it('gap 1: generic keymap job label uses live descriptor so stop reason and detail follow locale', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '03 04' } });
    await waitForAutoWrites(mkbw);
    await keymap.load(true);

    const k0 = device.keys[0];
    const legend0 = device.legend(k0);
    const nextCode = keymap.values[0][k0.id] === 0x04 ? 0x05 : 0x04;
    keymap.applyKeycode([k0.id], nextCode);
    await sync.flush().catch(() => undefined);

    expect(mkbw.sessionStop?.kind).toBe('timeout');
    const expectedLabelVi = tr('keymap.keyLabel', { layer: 'Main', key: legend0 });
    const expectedStopVi = tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: expectedLabelVi });
    expect(mkbw.sessionStop?.reason).toBe(expectedStopVi);
    expect(sync.lastErrorDetail).toBe(`${expectedLabelVi}: ${expectedStopVi}`);

    setLocale('en');
    const expectedLabelEn = tr('keymap.keyLabel', { layer: 'Main', key: legend0 });
    const expectedStopEn = tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: expectedLabelEn });
    expect(mkbw.sessionStop?.reason).toBe(expectedStopEn);
    expect(sync.lastErrorDetail).toBe(`${expectedLabelEn}: ${expectedStopEn}`);
    expect(sync.lastErrorDetail).toContain('did not answer');
    expect(sync.lastErrorDetail).not.toContain('không trả lời');

    setLocale('vi');
    expect(mkbw.sessionStop?.reason).toBe(expectedStopVi);
    expect(sync.lastErrorDetail).toBe(`${expectedLabelVi}: ${expectedStopVi}`);
  });

  it('gap 2: AE64 job with plain raw label and descriptor reason freezes summary and detail together', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    (mock as unknown as { latencyMs: number }).latencyMs = 0;
    const sync = useSyncStore();

    sync.enqueue({
      key: 'raw-label:0',
      label: 'Hành trình Esc',
      write: async () => { throw new WriteNotAllowedError(); },
    });
    await sync.flush().catch(() => undefined);

    const frozenSummary = sync.lastError;
    const frozenProblem = sync.lastProblem;
    const frozenDetail = sync.lastErrorDetail;
    expect(frozenSummary).toContain('Chưa lưu');
    expect(frozenSummary).toContain('Hành trình Esc');
    expect(frozenProblem).toBe(frozenSummary);
    expect(frozenDetail).toContain('Hành trình Esc');

    setLocale('en');
    expect(sync.lastError).toBe(frozenSummary);
    expect(sync.lastProblem).toBe(frozenProblem);
    expect(sync.lastErrorDetail).toBe(frozenDetail);
  });

  it('gap 3: AE64 advanced.conflictDevice PermanentSyncError descriptor follows locale in both directions', async () => {
    for (const [startLoc, nextLoc] of [['vi', 'en'], ['en', 'vi']] as const) {
      localStorage.clear();
      pinias.freshPinia();
      clearToasts();
      setLocale(startLoc);

      const device = useDeviceStore();
      await device.connectDemo('max');
      const mock = device.transport as MockTransport;
      (mock as unknown as { latencyMs: number }).latencyMs = 0;

      const perf = usePerformanceStore();
      const advanced = useAdvancedStore();
      const sync = useSyncStore();
      await perf.load(true);
      await advanced.load(true);

      const advKey = device.keys[1];
      const legend = device.legend(advKey);
      vi.spyOn(mock, 'getAdvanced').mockResolvedValue({
        mode: 4, row: advKey.row, col: advKey.col, type: 'TGL', keycode: 0x04, time: 0,
      });

      const dks = {
        type: 'DKS' as const,
        keys: [advKey.id] as [number],
        keycodes: [0x04, 0, 0, 0] as [number, number, number, number],
        travels: [0x01, 0, 0, 0] as [number, number, number, number],
        dbs: [0.5, 2.0] as [number, number],
      };
      await advanced.save(dks).catch(() => undefined);

      const assertLocale = (loc: 'vi' | 'en') => {
        const expectedLabel = tr('advanced.jobLabel', { keys: legend });
        const expectedReason = tr('advanced.conflictDevice', { key: legend });
        const expectedSummary = tr('sync.failed', { labels: `${expectedLabel}: ${expectedReason}` });
        const expectedDetail = `${expectedLabel}: ${expectedReason}`;
        const oldWords = loc === 'en'
          ? ['Chưa lưu', 'Phím nâng cao', 'đã có chức năng nâng cao']
          : ['Not saved', 'Advanced ', 'already has another advanced'];

        expect(sync.lastError, loc).toBe(expectedSummary);
        expect(sync.lastProblem, loc).toBe(expectedSummary);
        expect(sync.lastErrorDetail, loc).toBe(expectedDetail);
        for (const w of oldWords) {
          expect(sync.lastError, `${loc} lastError`).not.toContain(w);
          expect(sync.lastErrorDetail, `${loc} lastErrorDetail`).not.toContain(w);
        }
      };

      assertLocale(startLoc);
      setLocale(nextLoc);
      assertLocale(nextLoc);
      await device.disconnect({ flush: false });
    }
  });

  it('gap 4: restoreResultOf freezes when any nested param is raw and hasRawMessage recurses through params', () => {
    setLocale('vi');
    const withRaw = restoreResultOf(
      false,
      msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phasePlanA'), reason: { raw: 'x' } }),
    );
    const viFrozen = withRaw.message;
    expect(viFrozen).toContain('Khôi phục dừng ở');
    expect(viFrozen).toContain('x');

    const pureDesc = restoreResultOf(
      false,
      msg('mkbw.restore.stopped', { what: msg('mkbw.restore.phasePlanA'), reason: msg('mkbw.restore.whyTimeout') }),
    );
    const viLive = pureDesc.message;
    expect(viLive).toContain('Khôi phục dừng ở');

    setLocale('en');
    expect(withRaw.message).toBe(viFrozen);
    expect(pureDesc.message).not.toBe(viLive);
    expect(pureDesc.message).toContain('Restore stopped at');
    expect(pureDesc.message).not.toContain('Khôi phục dừng ở');

    const twoLevelsRaw = msg('mkbw.restore.stopped', {
      what: msg('mkbw.restore.jobPerf', { key: { raw: 'x' } }),
      reason: msg('mkbw.restore.whyTimeout'),
    });
    const twoLevelsPure = msg('mkbw.restore.stopped', {
      what: msg('mkbw.restore.jobPerf', { key: 'Q' }),
      reason: msg('mkbw.restore.whyTimeout'),
    });
    expect(hasRawMessage(twoLevelsRaw)).toBe(true);
    expect(hasRawMessage(twoLevelsPure)).toBe(false);
  });

  it('gap 5: GenericWriteCard mkbw-keep-error follows locale switches in both directions', async () => {
    const device0 = useDeviceStore();
    await device0.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw0 = useMkbwStore();
    const kbKey = mkbw0.activeKbKey!;
    await device0.disconnect({ flush: false });

    // Seed a stored record with no profile-0 baseline and one differing rgbSleep journal entry so Keep reads a baseline.
    const stored: MkbwRecord = {
      v: 1,
      rulesVersion: 1,
      optIn: null,
      stop: null,
      journal: [{
        id: 'keep-test:1',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 15 }],
        state: 'differs',
      }],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    };
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(stored));

    pinias.freshPinia();
    setLocale('vi');
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { card } = await mountMkbwUi();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();
    await nextTick();

    const mock = device.transport as GenericMockTransport;
    vi.spyOn(mock, 'getPerformance').mockRejectedValue(new TransportTimeoutError([0x04, 0x01]));

    await card.get('[data-testid="mkbw-keep-values"]').trigger('click');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-keep-confirm"]')!.click();
    await vi.waitFor(() => expect(card.find('[data-testid="mkbw-keep-error"]').exists()).toBe(true), { timeout: 10000 });
    await flushPromises();
    await nextTick();

    const expectedVi = tr('mkbw.facts.readFailed', { error: tr('mkbw.readWhy.timeout') });
    expect(card.get('[data-testid="mkbw-keep-error"]').text()).toBe(expectedVi);

    setLocale('en');
    await nextTick();
    const expectedEn = tr('mkbw.facts.readFailed', { error: tr('mkbw.readWhy.timeout') });
    expect(card.get('[data-testid="mkbw-keep-error"]').text()).toBe(expectedEn);
    expect(expectedEn).not.toBe(expectedVi);

    setLocale('vi');
    await nextTick();
    expect(card.get('[data-testid="mkbw-keep-error"]').text()).toBe(expectedVi);
  });

  it('gap 6: GenericWriteCard mkbw-backup-error follows locale switches in both directions', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { card } = await mountMkbwUi();

    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    await flushPromises();
    await nextTick();

    const mock = device.transport as GenericMockTransport;
    vi.spyOn(mock, 'getPerformance').mockRejectedValue(new TransportTimeoutError([0x04, 0x01]));

    await card.get('[data-testid="mkbw-rebackup"]').trigger('click');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-rebackup-confirm"]')!.click();
    await vi.waitFor(() => expect(card.find('[data-testid="mkbw-backup-error"]').exists()).toBe(true), { timeout: 10000 });
    await flushPromises();
    await nextTick();

    const expectedVi = tr('mkbw.readWhy.timeout');
    expect(card.get('[data-testid="mkbw-backup-error"]').text()).toBe(expectedVi);

    setLocale('en');
    await nextTick();
    const expectedEn = tr('mkbw.readWhy.timeout');
    expect(card.get('[data-testid="mkbw-backup-error"]').text()).toBe(expectedEn);
    expect(expectedEn).not.toBe(expectedVi);

    setLocale('vi');
    await nextTick();
    expect(card.get('[data-testid="mkbw-backup-error"]').text()).toBe(expectedVi);
  });

  it('gap 7: generic batch step-1 raw Error freezes sync.lastErrorDetail across locale switches', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);
    await perf.load(true);

    vi.spyOn(mock, 'getActiveProfile').mockRejectedValueOnce(new Error('USB failure'));
    const k0 = device.keys[0];
    const nextPress = Math.abs(perf.values[k0.id].normalPress - 1.5) < 0.05 ? 1.9 : 1.5;
    perf.apply([k0.id], () => ({ normalPress: nextPress, rtFirstTouch: nextPress }), msg('perf.actuation'));
    await sync.flush().catch(() => undefined);

    const frozenDetail = sync.lastErrorDetail;
    expect(frozenDetail).toContain('Hành trình');
    expect(frozenDetail).toContain('USB failure');

    setLocale('en');
    expect(sync.lastErrorDetail).toBe(frozenDetail);
  });

  it('gap 8: lock-1 WritesDeniedError passes a pure descriptor to onJobDropDesc that formats in both languages', async () => {
    setLocale('vi');
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);

    const orig = await mock.getPerformance({ row: 1, col: 0 });
    const deniedErr = new WritesDeniedError({ board: '00f00001', reason: 'killed-v645b', since: '0.3.2' });
    sync.setGenericHooks({
      beforeBatch: () => { throw deniedErr; },
    });

    const onJobDropDesc = vi.fn<(labelMsg: StoredMessage, reasonMsg: StoredMessage, source: DropSource) => void>();
    const labelMsg = msg('perf.keyLabel', { key: 'Esc' });
    const ok = await sync.runGenericBatch([{
      key: 'perf:1,0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      atOnce: false,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: [{ target: 'perf:1,0', before: orig }],
      write: async () => undefined,
      verify: async () => true,
    }], { mode: 'edit', onJobDropDesc });

    expect(ok).toBe(false);
    expect(onJobDropDesc).toHaveBeenCalledTimes(1);
    const [, reasonDesc, source] = onJobDropDesc.mock.calls[0];
    expect(source).toBe('own');
    expect(hasRawMessage(reasonDesc)).toBe(false);

    const viDenied = deniedText(deniedErr.entry);
    expect(formatMessage(reasonDesc)).toBe(viDenied);

    setLocale('en');
    const enDenied = deniedText(deniedErr.entry);
    expect(formatMessage(reasonDesc)).toBe(enDenied);
    expect(enDenied).not.toBe(viDenied);
  });
});
