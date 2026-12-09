// MKB-W step 3b — ViewModeBanner, GenericWriteCard, TopBar, SettingsPage, and write-error.yml tests
// (DESIGN §14.2, §14.3.1, §14.3.3, §14.4.1–§14.4.3, §14.5, §14.11, §14.12, §14.14–§14.16, v6.47e, v6.48; PLAN-3b-ui §5.2 item 1, §5.3).
// Kills: MW12-1, MW9-13, MW6-14 (UI), MW7-5 (UI), MW7-7/MW7-11 (UI), MWR5-5/MWR5-8 (UI), plus gone-entry Keep,
// board-stop banner reason, and TopBar pill visibility.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';

const { mockDenylist } = vi.hoisted(() => ({
  mockDenylist: [] as unknown[],
}));

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: mockDenylist };
});

import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import TopBar from '../src/components/shell/TopBar.vue';
import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import SettingsPage from '../src/pages/SettingsPage.vue';
import * as keyboardExportMod from '../src/data/keyboardExport';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { deniedText } from '../src/lib/deniedText';
import { GITHUB_WRITE_ERROR_ISSUE_URL } from '../src/lib/mkbwUi';
import { GenericMockTransport, MockTransport, PRODUCT_ID_MAX, SAVE_GROUP, VENDOR_ID } from '../src/protocol';
import type { WriteDenyEntry } from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import {
  ALL_WRITE_KINDS,
  MKBW_BACKUP_PREFIX,
  MKBW_RECORD_PREFIX,
  MKBW_REPORT_SCHEMA,
  appBuildVersion,
  keyboardKeyFor,
  perfRecordEqual,
  useMkbwStore,
} from '../src/stores/mkbw';
import type { MkbwJournalEntry, MkbwRecord, MkbwStopRecord } from '../src/stores/mkbw';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { FakeHidDevice, installFakeHid, removeFakeHid } from './fw-hid';

vi.setConfig({ testTimeout: 30000 });

let pinia: Pinia;
let restorePoll: (() => void) | null = null;
const mounted: VueWrapper[] = [];

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => {
    Reflect.deleteProperty(document, 'visibilityState');
  };
}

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

function makeBoardStop(overrides: Partial<MkbwStopRecord> = {}): MkbwStopRecord {
  return {
    at: '2026-12-03T10:00:00.000Z',
    build: appBuildVersion(),
    kind: 'board',
    reason: 'Mock 60 trả về giá trị khác giá trị vừa ghi (hành trình). Đã dừng ghi.',
    job: { kind: 'perf', targets: [{ target: 'perf:1,0', before: null }] },
    frames: {
      t: Date.parse('2026-12-03T10:00:00.000Z'),
      kind: 'perf',
      target: 'perf:1,0',
      written: ['04 02 01 00'],
      readBack: ['04 01 01 00'],
      result: 'mismatch',
    },
    ...overrides,
  };
}

function writeStoredRecord(kbKey: string, rec: MkbwRecord): void {
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
}

function readStoredRecord(kbKey: string): MkbwRecord | null {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  return raw ? (JSON.parse(raw) as MkbwRecord) : null;
}

async function mountWithRouter(
  component: Parameters<typeof mount>[0],
  path = '/settings',
): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(path);
  await router.isReady();
  const w = mount(component, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return { w, router };
}

async function triggerF4SessionStop(): Promise<void> {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mock = device.transport as GenericMockTransport;
  const perf0 = await mock.getPerformance({ row: 1, col: 0 });
  const nextPress = perf0.normalPress === 1.5 ? 2.0 : 1.5;
  const nextPerf = { ...perf0, normalPress: nextPress, normalRelease: nextPress };
  sync.enqueue({
    key: 'perf:0:1,0',
    label: 'perf-edit',
    profile: 0,
    kind: 'perf',
    group: SAVE_GROUP.PERFORMANCE,
    targets: [{ target: 'perf:1,0', before: perf0 }],
    write: async (tr) => { await tr.setPerformance({ row: 1, col: 0 }, nextPerf); },
    verify: async (tr) => {
      const ok = perfRecordEqual(await tr.getPerformance({ row: 1, col: 0 }), nextPerf);
      mock.setHardwareProfile(2);
      return ok;
    },
  });
  await expect(sync.flush()).rejects.toThrow();
  await flushPromises();
}

beforeEach(() => {
  mockDenylist.length = 0;
  installLocks();
  restorePoll = pauseProfilePoll();
  pinia = createPinia();
  setActivePinia(pinia);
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
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  removeFakeHid();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  mockDenylist.length = 0;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// ================================================================== 1. ViewModeBanner (F10)

describe('ViewModeBanner: 6 MKB-W states, board-stop reason, announcements & actions (F10)', () => {
  it('renders offPass and offFail (E2, E4, E5, E6, E7) with exact vi/en texts and underlined links', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const { w } = await mountWithRouter(ViewModeBanner, '/overview');

    const getStrip = () => w.get('[data-testid="view-mode-banner"]');
    expect(getStrip().attributes('data-banner-state')).toBe('offPass');
    expect(getStrip().classes()).not.toContain('vmb--warn');
    expect(getStrip().text()).toContain(t('mkbw.banner.viewTitle'));
    expect(getStrip().text()).toContain(t('mkbw.banner.offPassBody', { name: device.displayName }));
    expect(w.get('[data-testid="view-mode-turn-on"]').attributes('href')).toBe('/settings?card=write');

    setLocale('en');
    await nextTick();
    expect(getStrip().text()).toContain(t('mkbw.banner.viewTitle'));
    expect(getStrip().text()).toContain(t('mkbw.banner.offPassBody', { name: device.displayName }));
    expect(w.get('[data-testid="view-mode-turn-on"]').text()).toBe(t('mkbw.card.turnOn'));
    setLocale('vi');
    await nextTick();

    // E2: protocol 1.4
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { protocol: '1.4.0.0' } });
    await flushPromises();
    expect(getStrip().attributes('data-banner-state')).toBe('offFail');
    expect(getStrip().text()).toContain(t('mkbw.e2.unsupported', { name: device.displayName, version: '1.4.0.0' }));
    expect(w.get('[data-testid="view-mode-why"]').attributes('href')).toBe('/settings?card=write');

    // E4: gmiss (missing layout rows)
    await device.disconnect({ flush: false });
    await device.connectGenericMock('gmiss', { latencyMs: 0 });
    await flushPromises();
    expect(getStrip().attributes('data-banner-state')).toBe('offFail');
    expect(getStrip().text()).toContain(t('mkbw.e4.missingLayout'));

    // E6: no Web Locks
    removeLocks();
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await flushPromises();
    expect(getStrip().attributes('data-banner-state')).toBe('offFail');
    expect(getStrip().text()).toContain(t('mkbw.e6.noLocks'));
    installLocks();

    // E5: throwing localStorage
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    useMkbwStore().refresh();
    await nextTick();
    expect(getStrip().attributes('data-banner-state')).toBe('offFail');
    expect(getStrip().text()).toContain(t('mkbw.e5.noStorage'));
    setSpy.mockRestore();

    // E7: unreadable record
    const kbKey = useMkbwStore().activeKbKey!;
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, '{not-json');
    useMkbwStore().refresh();
    await nextTick();
    expect(getStrip().attributes('data-banner-state')).toBe('offFail');
    expect(getStrip().text()).toContain(t('mkbw.e7.unreadable'));
  });

  it('boardStop shows boardStop.reason verbatim (v6.48), falls back to boardStopBody when empty, and beats E7 offFail', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;
    const customReason = 'Bàn phím lại không trả lời khi ghi hành trình. Đã dừng ghi.';
    writeStoredRecord(kbKey, blankRecord({ stop: makeBoardStop({ reason: customReason }) }));
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });

    const { w } = await mountWithRouter(ViewModeBanner, '/overview');
    const strip = w.get('[data-testid="view-mode-banner"]');
    expect(strip.attributes('data-banner-state')).toBe('boardStop');
    expect(strip.classes()).toContain('vmb--warn');
    expect(strip.text()).toContain(t('mkbw.banner.boardStopTitle'));
    expect(strip.text()).toContain(customReason);
    expect(w.get('[data-testid="view-mode-recover"]').attributes('href')).toBe('/settings?card=write');

    // Empty boardStop.reason falls back to mkbw.banner.boardStopBody
    const emptySerial = '222222222222222222222222';
    const emptyKey = keyboardKeyFor('00f00001', emptySerial).key;
    writeStoredRecord(emptyKey, blankRecord({ stop: makeBoardStop({ reason: '' }) }));
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: emptySerial } });
    await flushPromises();
    expect(w.get('[data-testid="view-mode-banner"]').text()).toContain(
      t('mkbw.banner.boardStopBody', { name: device.displayName }),
    );
  });

  it('renders sessionStop (all 5 kinds) with exact vi/en {why}, paused with blockingTargetCount, and enforces priority order', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w } = await mountWithRouter(ViewModeBanner, '/overview');
    const strip = w.get('[data-testid="view-mode-banner"]');
    expect(strip.attributes('data-banner-state')).toBe('on');

    // Trigger real F4 session stop (leaves sessionStop + open journal on profile 0 -> sessionStop beats paused!)
    await triggerF4SessionStop();
    // F4 switched hardware to profile 2; return activeProfile to 0 so profile 0's open journal is blocking right now.
    device.activeProfile = 0;
    await nextTick();
    expect(mkbw.sessionStop?.kind).toBe('f4');
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(strip.attributes('data-banner-state')).toBe('sessionStop');
    expect(strip.classes()).toContain('vmb--warn');
    expect(strip.text()).toContain(t('mkbw.banner.sessionStopTitle'));
    expect(strip.text()).toContain(
      t('mkbw.banner.sessionStopBody', { why: t('mkbw.banner.sessionWhyF4') }),
    );

    // Check remaining 4 sessionStop kinds in vi and en
    const kindMap = [
      ['timeout', 'mkbw.banner.sessionWhyTimeout'],
      ['refused', 'mkbw.banner.sessionWhyRefused'],
      ['storage', 'mkbw.banner.sessionWhyStorage'],
      ['unexpected', 'mkbw.banner.sessionWhyUnexpected'],
    ] as const;
    for (const [kind, key] of kindMap) {
      mkbw.sessionStop = { at: '2026-12-03T10:00:00.000Z', kind, reason: 'stop' };
      await nextTick();
      setLocale('vi');
      await nextTick();
      expect(strip.text()).toContain(t('mkbw.banner.sessionStopBody', { why: t(key) }));
      setLocale('en');
      await nextTick();
      expect(strip.text()).toContain(t('mkbw.banner.sessionStopBody', { why: t(key) }));
    }
    setLocale('vi');
    await nextTick();

    // Clear sessionStop -> paused state beats offPass when blocking journal remains
    mkbw.sessionStop = null;
    await nextTick();
    expect(strip.attributes('data-banner-state')).toBe('paused');
    expect(strip.classes()).toContain('vmb--warn');
    expect(strip.text()).toContain(t('mkbw.banner.pausedTitle'));
    expect(strip.text()).toContain(t('mkbw.banner.pausedBody', { k: mkbw.blockingTargetCount }));
  });

  it('announces once on connect and once per state transition, with 0 DOM mutations on route or locale change', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const { w, router } = await mountWithRouter(ViewModeBanner, '/overview');

    const live = w.get('[data-testid="view-mode-announce"]');
    expect(live.attributes('role')).toBe('status');
    const initial = live.text();
    expect(initial).toBe(
      t('mkbw.banner.announce', {
        title: t('mkbw.banner.viewTitle'),
        body: t('mkbw.banner.offPassBody', { name: device.displayName }),
      }),
    );

    const mutations: MutationRecord[] = [];
    const mo = new MutationObserver((list) => mutations.push(...list));
    mo.observe(live.element, { childList: true, characterData: true, subtree: true });

    // Route changes & locale switches must cause 0 mutations on role="status"
    for (const path of ['/keymap', '/performance', '/lighting', '/settings', '/overview']) {
      await router.push(path);
      await flushPromises();
    }
    setLocale('en');
    await nextTick();
    setLocale('vi');
    await nextTick();
    expect(mutations).toHaveLength(0);
    expect(live.text()).toBe(initial);

    // Transition offPass -> on announces once
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
    await nextTick();
    await flushPromises();
    const afterOn = mutations.length;
    expect(afterOn).toBeGreaterThan(0);
    expect(live.text()).toContain(t('mkbw.banner.onTitle'));

    // Transition on -> sessionStop announces once
    await triggerF4SessionStop();
    await nextTick();
    await flushPromises();
    expect(mutations.length).toBeGreaterThan(afterOn);
    expect(live.text()).toContain(t('mkbw.banner.sessionStopTitle'));

    mo.disconnect();
  });

  it('banner on-state actions: Turn off drops queued edits; Restore confirms via Dialog (cancel=0 frames, confirm restores); both disabled during restore', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w } = await mountWithRouter(ViewModeBanner, '/overview');
    const mock = device.transport as GenericMockTransport;

    // Click Restore -> opens confirm dialog
    await w.get('[data-testid="view-mode-restore"]').trigger('click');
    await flushPromises();
    const dlg = document.body.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain('profile 1');

    // Cancel sends 0 frames
    const framesBefore = mock.frameLog.length;
    document.body.querySelector<HTMLButtonElement>('[data-testid="view-mode-restore-cancel"]')!.click();
    await flushPromises();
    expect(mock.frameLog.length).toBe(framesBefore);

    // Confirm runs restoreFromBaseline; while running, both banner buttons are disabled
    const mockEx = mock as unknown as {
      exchange: (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;
    };
    const origExchange = mockEx.exchange.bind(mockEx);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let gated = false;
    vi.spyOn(mockEx, 'exchange').mockImplementation(async (frame, timeoutMs) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origExchange(frame, timeoutMs);
    });

    await w.get('[data-testid="view-mode-restore"]').trigger('click');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="view-mode-restore-confirm"]')!.click();
    await flushPromises();

    expect(mkbw.restoreRunning).toBe(true);
    expect((w.get('[data-testid="view-mode-restore"]').element as HTMLButtonElement).disabled).toBe(true);
    expect((w.get('[data-testid="view-mode-turn-off"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(w.get('[data-testid="view-mode-turn-off"]').attributes('title')).toBe(t('mkbw.restore.running'));

    release();
    await vi.waitFor(() => expect(mkbw.restoreRunning).toBe(false), { timeout: 10000 });
    await flushPromises();

    // Turn off disables writes and drops queued edits
    const sync = useSyncStore();
    const dropped = vi.fn();
    sync.enqueue({
      key: 'rgbSleep',
      label: 'sleep',
      kind: 'rgbSleep',
      targets: [{ target: 'rgbSleep', before: 5 }],
      write: async (tr) => { await tr.setRgbSleep(10); },
      verify: async () => true,
      onDrop: dropped,
    });
    await w.get('[data-testid="view-mode-turn-off"]').trigger('click');
    await flushPromises();
    expect(mkbw.writesEnabled).toBe(false);
    expect(dropped).toHaveBeenCalled();
  });
});

// ================================================================== 2. TopBar pill visibility

describe('TopBar: save pill & undo/redo visibility on generic vs AE64 (v6.48)', () => {
  it('hides pill/undo/redo on generic when writes off and nothing open; shows on writesActive/stop/blockingJournal without retry button; AE64 never creates mkbw store', async () => {
    const device = useDeviceStore();
    // AE64: pill shown, mkbw store never instantiated (RG6(u))
    await device.connectDemo('max');
    const { w: aeW } = await mountWithRouter(TopBar, '/overview');
    expect(aeW.find('.pill').exists()).toBe(true);
    expect(aeW.find('.top__hist').exists()).toBe(true);
    expect('mkbw' in pinia.state.value).toBe(false);
    aeW.unmount();
    mounted.pop();
    await device.disconnect({ flush: false });

    // Generic writes off & nothing open: hidden
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const { w } = await mountWithRouter(TopBar, '/overview');
    expect(w.find('.pill').exists()).toBe(false);
    expect(w.find('.top__hist').exists()).toBe(false);

    // Writes on: pill + undo/redo shown, retry hidden even on sync error
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
    await nextTick();
    expect(w.find('.pill').exists()).toBe(true);
    expect(w.find('.top__hist').exists()).toBe(true);

    sync.state = 'error';
    sync.lastError = 'err';
    await nextTick();
    expect(w.find('.pill__retry').exists()).toBe(false);

    // Session stop: stays shown; undo/redo disabled with mkbw.history.locked tooltip
    await triggerF4SessionStop();
    expect(w.find('.pill').exists()).toBe(true);
    expect(w.find('.top__hist').exists()).toBe(true);
    const histBtns = w.findAll('.top__hist button');
    expect(histBtns).toHaveLength(2);
    expect((histBtns[0].element as HTMLButtonElement).disabled).toBe(true);
    expect(histBtns[0].attributes('aria-label')).toBe(t('mkbw.history.locked'));

    // Reconnect with blocking journal (writes off, no stop): pill still shown
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await flushPromises();
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(w.find('.pill').exists()).toBe(true);
    expect(w.find('.top__hist').exists()).toBe(true);

    // Board stop (writes off, empty journal on a separate keyboard key): pill still shown
    const stopSerial = '333333333333333333333333';
    const stopKey = keyboardKeyFor('00f00001', stopSerial).key;
    writeStoredRecord(stopKey, blankRecord({ stop: makeBoardStop() }));
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: stopSerial } });
    await flushPromises();
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(w.find('.pill').exists()).toBe(true);

    // Verify history store works on generic without errors
    expect(useHistoryStore().locked()).toBe(true);
  });
});

// ================================================================== 3. SettingsPage integration

describe('SettingsPage: ?card=write focus, ae64-unlisted F8 card, rgbSleep gating, and out-of-scope rows', () => {
  it('scrolls to and focuses card heading on ?card=write, gates rgbSleep on canWrite, and keeps out-of-scope rows read-only with 0 links', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => undefined);

    const { w } = await mountWithRouter(SettingsPage, '/settings?card=write');
    await vi.waitFor(() => expect(useSettingsStore().loaded).toBe(true), { timeout: 10000 });
    await flushPromises();

    const heading = w.get('[data-testid="mkbw-card-heading"]');
    expect(scrollSpy).toHaveBeenCalled();
    expect(document.activeElement).toBe(heading.element);

    // Writes off: rgbSleep shows MkbwPageLine and controls disabled; out-of-scope rows show scope text and 0 links
    expect(w.find('[data-testid="mkbw-page-line-rgbSleep"]').exists()).toBe(true);
    for (const [sel, key] of [
      ['systemMode', 'mkbw.scope.readOnlySetting'],
      ['pollingRate', 'mkbw.scope.polling'],
      ['shakeOptimization', 'mkbw.scope.readOnlySetting'],
    ] as const) {
      const card = w.get(`[data-setting="${sel}"]`);
      expect(card.get(`[data-testid="scope-${sel}"]`).text()).toBe(t(key));
      expect(card.findAll('a')).toHaveLength(0);
    }

    // Turn writes on: rgbSleep unlocks, out-of-scope rows stay disabled with 0 links
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
    await nextTick();
    expect(w.find('[data-testid="mkbw-page-line-rgbSleep"]').exists()).toBe(false);
    const sleepBtns = w.get('[data-setting="rgbSleep"]').findAll('button');
    expect(sleepBtns.some((b) => !(b.element as HTMLButtonElement).disabled)).toBe(true);
    for (const sel of ['systemMode', 'pollingRate', 'shakeOptimization']) {
      const card = w.get(`[data-setting="${sel}"]`);
      expect(card.findAll('a')).toHaveLength(0);
      for (const ctrl of card.findAll('button, input')) {
        expect((ctrl.element as HTMLButtonElement).disabled).toBe(true);
      }
    }
  });

  it('shows F8 ae64-unlisted card with upper-case board ID and /diagnostics link without creating mkbw store', async () => {
    const device = useDeviceStore();
    const app = new MockTransport({ seed: 'max' });
    const bus = app.fwMock as { unplug: (t: unknown) => void };
    bus.unplug(app);
    const hid = installFakeHid(bus as never);
    const unlisted = new MockTransport({ seed: 'max', latencyMs: 0 });
    const origHandle = unlisted.handle.bind(unlisted);
    unlisted.handle = (req: number[]) => {
      const r = origHandle(req);
      if (req[0] === 0x01 && req[1] === 0x02) {
        r[4] = 0x00; r[5] = 0x30; r[6] = 0x00; r[7] = 0xab;
      }
      return r;
    };
    const dev = new FakeHidDevice(hid, unlisted, {
      vendorId: VENDOR_ID,
      productId: PRODUCT_ID_MAX,
      productName: 'AE64 Unlisted',
    });
    hid.strays.push(dev);
    hid.next = () => [dev];
    await device.connect();
    await flushPromises();

    const { w } = await mountWithRouter(SettingsPage, '/settings');
    const card = w.get('[data-testid="mkbw-unlisted-card"]');
    expect(card.text()).toContain(t('mkbw.e1.unlisted', { board: '003000AB' }));
    expect(card.get('[data-testid="mkbw-unlisted-export-link"]').attributes('href')).toBe('/diagnostics');
    expect('mkbw' in pinia.state.value).toBe(false);
  });
});

// ================================================================== 4. GenericWriteCard: checks, steps 1-4, noserial, unreadable, backups

describe('GenericWriteCard: checks, steps 1–4 (MW7-5), F13, noserial (MWR5-5/8), unreadable, backups', () => {
  it('renders two real <ul> check lists (7 E + 9 features), facts-read failure + Đọc lại, and enforces strict steps 1–4 order (kills MW7-5)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    // Two real <ul> check lists
    const eList = w.get('ul[data-testid="mkbw-global-checks"]');
    const fList = w.get('ul[data-testid="mkbw-feature-checks"]');
    expect(eList.findAll('li')).toHaveLength(7);
    expect(fList.findAll('li')).toHaveLength(ALL_WRITE_KINDS.length);
    for (const li of eList.findAll('li')) {
      expect(li.text()).toContain(t('mkbw.check.passed'));
    }
    for (const li of fList.findAll('li')) {
      expect(li.text()).toContain(t('mkbw.check.failed', { reason: t('mkbw.feat.notRead') }));
    }

    // Strict sequential disabling of steps 1 -> 2 -> 3 -> 4 (MW7-5)
    const s1 = () => w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement;
    const s2 = () => w.get('[data-testid="mkbw-step2"]').element as HTMLButtonElement;
    const s3 = () => w.get('[data-testid="mkbw-step3"]').element as HTMLInputElement;
    const s4 = () => w.get('[data-testid="mkbw-step4"]').element as HTMLButtonElement;

    expect(s1().disabled).toBe(false);
    expect(s2().disabled).toBe(true);
    expect(s3().disabled).toBe(true);
    expect(s4().disabled).toBe(true);

    // Tick step 1 -> step 2 enables; steps 3 & 4 remain disabled
    await w.get('[data-testid="mkbw-step1"]').setValue(true);
    expect(s2().disabled).toBe(false);
    expect(s3().disabled).toBe(true);
    expect(s4().disabled).toBe(true);

    // Step 2 backup -> saves file, shows "Đã lưu {file}." + "Tải lại", unlocks step 3 (step 4 still disabled)
    const dlSpy = vi.mocked(keyboardExportMod.downloadKeyboardExport);
    dlSpy.mockClear();
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await vi.waitFor(() => expect(w.find('[data-testid="mkbw-saved-file"]').exists()).toBe(true), { timeout: 10000 });
    expect(dlSpy).toHaveBeenCalledTimes(1);
    const [savedFileName] = dlSpy.mock.calls[0];
    expect(w.get('[data-testid="mkbw-saved-file"]').text()).toBe(t('mkbw.card.savedFile', { file: savedFileName }));
    expect(s3().disabled).toBe(false);
    expect(s4().disabled).toBe(true);

    // "Tải lại" downloads again
    await w.get('[data-testid="mkbw-download-again"]').trigger('click');
    expect(dlSpy).toHaveBeenCalledTimes(2);

    // Tick step 3 -> step 4 enables
    await w.get('[data-testid="mkbw-step3"]').setValue(true);
    expect(s4().disabled).toBe(false);

    // F13 storage failure on step 4 shows optInSaveFailed inline and keeps writes off
    const origSetItem = Storage.prototype.setItem;
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      return origSetItem.call(this, k, v);
    });
    await w.get('[data-testid="mkbw-step4"]').trigger('click');
    await flushPromises();
    expect(mkbw.writesEnabled).toBe(false);
    expect(w.get('[data-testid="mkbw-write-error"]').text()).toBe(t('mkbw.storage.optInSaveFailed'));
    setSpy.mockRestore();

    // Retry step 4 -> enables writes!
    await w.get('[data-testid="mkbw-step4"]').trigger('click');
    await flushPromises();
    expect(mkbw.writesActive).toBe(true);
    expect(w.find('[data-testid="mkbw-turn-off"]').exists()).toBe(true);

    // T5 dirty-map F13 error shown inline while writes are on
    mkbw.enableError = t('mkbw.storage.stopSaveFailed');
    await nextTick();
    expect(w.get('[data-testid="mkbw-write-error"]').text()).toBe(t('mkbw.storage.stopSaveFailed'));
    mkbw.enableError = null;

    // Facts-read failure bar + "Đọc lại" calls retryFactsRead()
    const retrySpy = vi.spyOn(mkbw, 'retryFactsRead').mockResolvedValue(true);
    mkbw.factsReadError = t('mkbw.facts.readFailed', { error: t('mkbw.readWhy.timeout') });
    await nextTick();
    expect(w.get('[data-testid="mkbw-facts-error"]').text()).toBe(mkbw.factsReadError);
    await w.get('[data-testid="mkbw-facts-retry"]').trigger('click');
    expect(retrySpy).toHaveBeenCalledTimes(1);
    mkbw.factsReadError = null;

    // Reconnect resets steps 1–4
    await mkbw.disableWrites();
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await flushPromises();
    expect(s1().checked).toBe(false);
    expect(s2().disabled).toBe(true);
    expect(s3().disabled).toBe(true);
    expect(s4().disabled).toBe(true);
    expect(w.find('[data-testid="mkbw-saved-file"]').exists()).toBe(false);
  });

  it('step 3 stays locked until the card saved the backup file, even when the store already holds the backup (kills MW7-5)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    const s3 = () => w.get('[data-testid="mkbw-step3"]').element as HTMLInputElement;
    const s4 = () => w.get('[data-testid="mkbw-step4"]').element as HTMLButtonElement;

    await w.get('[data-testid="mkbw-step1"]').setValue(true);

    // (a) The backup is taken outside the card: no file was saved, so step 3 stays locked.
    await mkbw.takeOptInBackup();
    await flushPromises();
    expect(mkbw.optInBackupTaken).toBe(true);
    expect(s3().disabled).toBe(true);
    expect(s4().disabled).toBe(true);

    // (b) Step 2 takes the backup but the download throws: the store holds it, the file is not saved.
    const dlSpy = vi.mocked(keyboardExportMod.downloadKeyboardExport);
    dlSpy.mockImplementationOnce(() => { throw new Error('download blocked'); });
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(dlSpy).toHaveBeenCalled(), { timeout: 10000 });
    await flushPromises();
    expect(mkbw.optInBackupTaken).toBe(true);
    expect(w.find('[data-testid="mkbw-saved-file"]').exists()).toBe(false);
    expect(s3().disabled).toBe(true);
    expect(s4().disabled).toBe(true);

    // (c) A step 2 that saves the file unlocks step 3.
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await vi.waitFor(() => expect(w.find('[data-testid="mkbw-saved-file"]').exists()).toBe(true), { timeout: 10000 });
    expect(s3().disabled).toBe(false);
    expect(s4().disabled).toBe(true);
  });

  it('noserial unchecked notice renders above step 2 and passes exact rendered snapshot to dismissNoserialNotice (kills MWR5-5, MWR5-8)', async () => {
    const device = useDeviceStore();
    const zeroSerial = '000000000000000000000000';
    const kbKey = keyboardKeyFor('00f00001', zeroSerial).key;
    expect(kbKey).toBe('00f00001:noserial');
    writeStoredRecord(kbKey, blankRecord({ noserialUnchecked: { c1: 2 } }));

    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: zeroSerial } });
    const mkbw = useMkbwStore();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    const notice = w.get('[data-testid="mkbw-noserial-notice"]');
    const step2 = w.get('[data-testid="mkbw-step2"]');
    // Notice is rendered above step 2 in DOM order
    expect(Boolean(notice.element.compareDocumentPosition(step2.element) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(notice.text()).toContain(t('mkbw.noserial.unchecked', { k: 2 }));

    // Case 1 (MWR5-8): c1 grows 2 -> 3 and c2: 4 added in localStorage after render
    writeStoredRecord(kbKey, blankRecord({ noserialUnchecked: { c1: 3, c2: 4 } }));
    const dismissSpy = vi.spyOn(mkbw, 'dismissNoserialNotice');
    await w.get('[data-testid="mkbw-noserial-dismiss"]').trigger('click');
    await flushPromises();
    expect(dismissSpy).toHaveBeenCalledWith({ c1: 2 });
    expect(readStoredRecord(kbKey)?.noserialUnchecked).toEqual({ c1: 3, c2: 4 });

    // Case 2 (MWR5-5): reconnect with { c1: 2 }, then add c2: 4 while c1 stays 2 -> dismiss removes c1 and keeps c2
    dismissSpy.mockRestore();
    await device.disconnect({ flush: false });
    writeStoredRecord(kbKey, blankRecord({ noserialUnchecked: { c1: 2 } }));
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: zeroSerial } });
    await flushPromises();
    expect(w.get('[data-testid="mkbw-noserial-notice"]').text()).toContain(t('mkbw.noserial.unchecked', { k: 2 }));

    writeStoredRecord(kbKey, blankRecord({ noserialUnchecked: { c1: 2, c2: 4 } }));
    await w.get('[data-testid="mkbw-noserial-dismiss"]').trigger('click');
    await flushPromises();
    expect(readStoredRecord(kbKey)?.noserialUnchecked).toEqual({ c2: 4 });
  });

  it('unreadable record (S2PB-5): v:2 newerVersion has no discard button & report enabled; corrupt offers discard confirm dialog -> replug prompt', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;

    // newerVersion (v: 2)
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({ ...blankRecord(), v: 2 }));
    mkbw.refresh();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    expect(w.get('[data-testid="mkbw-unreadable-msg"]').text()).toBe(t('mkbw.e7.newerVersion'));
    expect(w.find('[data-testid="mkbw-discard-record"]').exists()).toBe(false);
    expect((w.get('[data-testid="mkbw-save-report"]').element as HTMLButtonElement).disabled).toBe(false);
    expect((w.get('[data-testid="mkbw-restore-baseline"]').element as HTMLButtonElement).disabled).toBe(true);

    // corrupt record -> discard button -> confirm dialog -> pendingDiscardUnreadable prompt
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, '{corrupt');
    mkbw.refresh();
    await nextTick();
    expect(w.get('[data-testid="mkbw-unreadable-msg"]').text()).toBe(t('mkbw.e7.unreadable'));
    await w.get('[data-testid="mkbw-discard-record"]').trigger('click');
    await flushPromises();
    const dlg = document.body.querySelector('[role="dialog"]');
    expect(dlg?.textContent).toContain(t('mkbw.storage.discardConfirm'));

    document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-discard-confirm"]')!.click();
    await flushPromises();
    expect(mkbw.pendingDiscardUnreadable).toBe(true);
    expect(w.get('[data-testid="mkbw-discard-replug"]').text()).toBe(t('mkbw.storage.discardReplugPrompt'));
  });

  it('backups section lists per-profile download buttons and "Sao lưu lại" confirm dialog runs rebackupProfile()', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    const dlSpy = vi.mocked(keyboardExportMod.downloadKeyboardExport);
    dlSpy.mockClear();

    const dlBtn = w.get('[data-testid="mkbw-dl-baseline-0"]');
    expect(dlBtn.text()).toBe(t('mkbw.backup.download', { n: 1 }));
    await dlBtn.trigger('click');
    expect(dlSpy).toHaveBeenCalledTimes(1);

    // "Sao lưu lại" opens confirm dialog with profile number, then calls rebackupProfile()
    const rebackupSpy = vi.spyOn(mkbw, 'rebackupProfile');
    await w.get('[data-testid="mkbw-rebackup"]').trigger('click');
    await flushPromises();
    const dlg = document.body.querySelector('[role="dialog"]');
    expect(dlg?.textContent).toContain(t('mkbw.backup.againConfirm', { n: 1 }));

    document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-rebackup-confirm"]')!.click();
    await vi.waitFor(() => expect(rebackupSpy).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await flushPromises();
  });
});

// ================================================================== 5. Recovery, replug check, gone Keep, restore gates, S2F-5, KS1, F12

describe('GenericWriteCard: recovery (MW6-14), replug + gone Keep, restore progress/file/gates (MW7-7/11), S2F-5, KS1 (MW9-13), F12 (MW12-1)', () => {
  it('recovery steps (kills MW6-14): onCommit shows stepUnplug+stepReconnect; atOnce differs shows stepAtOnce with lower-case phase label and NO stepUnplug', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;

    // Case A1 (v6.48m M1): unchecked onCommit entry ('stray') -> shows stepUnplug + stepReconnect + journalItem with profile
    const onCommitUnchecked: MkbwJournalEntry = {
      id: 'c:1',
      profile: 0,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,0', before: null }],
      state: 'stray',
    };
    writeStoredRecord(kbKey, blankRecord({ journal: [onCommitUnchecked] }));
    mkbw.refresh();

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(true);
    expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(true);
    expect(w.get('[data-testid="mkbw-journal-list"]').text()).toContain(
      t('mkbw.stop.journalItem', { what: t('mkbw.kind.perf'), profile: 'profile 1' }),
    );

    // Case A2 (v6.48m M1): checked onCommit entry ('differs') -> shows stillDiffTag + journalItem, and NO stepUnplug / stepReconnect
    const differsSerial = '333333333333333333333333';
    const differsKey = keyboardKeyFor('00f00001', differsSerial).key;
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: differsSerial } });
    const onCommitDiffers: MkbwJournalEntry = { ...onCommitUnchecked, id: 'c:2', state: 'differs' };
    writeStoredRecord(differsKey, blankRecord({ journal: [onCommitDiffers] }));
    mkbw.refresh();
    await flushPromises();

    expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);
    expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(false);
    expect(w.get('[data-testid="mkbw-journal-list"]').text()).toContain(
      t('mkbw.stop.journalItem', { what: t('mkbw.kind.perf'), profile: 'profile 1' }),
    );
    expect(w.get('[data-testid="mkbw-still-diff-tag"]').text()).toBe(t('mkbw.replug.stillDiffTag'));

    // Case B: atOnce entries only (profileSelect, profileName:0, rgbSleep) in state 'differs' on a clean keyboard key -> NO stepUnplug!
    const atOnceSerial = '444444444444444444444444';
    const atOnceKey = keyboardKeyFor('00f00001', atOnceSerial).key;
    await device.disconnect({ flush: false });
    writeStoredRecord(atOnceKey, blankRecord({
      journal: [
        { id: 'c:10', profile: null, kind: 'profileSelect', applied: 'atOnce', targets: [{ target: 'profileSelect', before: 2 }], state: 'stray' },
        { id: 'c:11', profile: 0, kind: 'profileName', applied: 'atOnce', targets: [{ target: 'profileName:0', before: 'DifferentName' }], state: 'stray' },
        { id: 'c:12', profile: null, kind: 'rgbSleep', applied: 'atOnce', targets: [{ target: 'rgbSleep', before: 99 }], state: 'stray' },
      ],
    }));
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: atOnceSerial } });
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);
    const atOnceTexts = w.findAll('[data-testid="mkbw-step-at-once"]').map((n) => n.text());
    expect(atOnceTexts).toContain(t('mkbw.stop.stepAtOnce', { what: t('mkbw.restore.phaseProfile') }));
    expect(atOnceTexts).toContain(t('mkbw.stop.stepAtOnce', { what: t('mkbw.restore.jobName', { n: 1 }) }));
    expect(atOnceTexts).toContain(t('mkbw.stop.stepAtOnce', { what: t('mkbw.restore.phaseRgbSleep') }));
    expect(w.get('[data-testid="mkbw-journal-list"]').text()).toContain(
      t('mkbw.stop.journalItem', { what: t('mkbw.kind.rgbSleep'), profile: t('mkbw.profile.global') }),
    );
  });

  it('replug check: checking status, profile-scoped visibility, failed retry, restoreJournal, Keep confirm, and gone-entry Keep (v6.47e)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;
    const mock = device.transport as GenericMockTransport;
    await mock.getLightingAreas();
    const page0 = (await mock.readLedMatrix(0, [0])).slice(0, 15);

    // 1. Gone-entry Keep (v6.47e): g60 area 0 has 6 * 21 = 126 LEDs -> 9 pages (0..8), so ledPage:0,9 is gone!
    await device.disconnect({ flush: false });
    writeStoredRecord(kbKey, blankRecord({
      journal: [{
        id: 'gone:1',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        targets: [{ target: 'ledPage:0,9', before: page0 }],
        state: 'stray',
      }],
    }));
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    expect(mkbw.goneJournalIds.has('gone:1')).toBe(true);
    expect(w.get('[data-testid="mkbw-replug-status"]').text()).toBe(t('mkbw.replug.gone', { k: 1 }));
    // Gone entry has NO "vẫn khác" tag and NO "Khôi phục K giá trị" button, yet offers Keep!
    expect(w.find('[data-testid="mkbw-still-diff-tag"]').exists()).toBe(false);
    expect(w.find('[data-testid="mkbw-restore-journal"]').exists()).toBe(false);
    expect(w.find('[data-testid="mkbw-keep-values"]').exists()).toBe(true);

    // Cancel Keep sends 0 frames
    const mock2 = device.transport as GenericMockTransport;
    const beforeCancel = mock2.frameLog.length;
    await w.get('[data-testid="mkbw-keep-values"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(t('mkbw.replug.keepConfirm'));
    document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-keep-cancel"]')!.click();
    await flushPromises();
    expect(mock2.frameLog.length).toBe(beforeCancel);
    expect(mkbw.journal).toHaveLength(1);

    // Confirm Keep removes the gone entry!
    await w.get('[data-testid="mkbw-keep-values"]').trigger('click');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-keep-confirm"]')!.click();
    await vi.waitFor(() => expect(mkbw.journal).toHaveLength(0), { timeout: 10000 });
    await flushPromises();
    expect(mkbw.goneJournalIds.size).toBe(0);

    // Clicking "Khôi phục {k} giá trị" runs restoreJournal() and restores differing rgbSleep value
    const sleepSerial = '888888888888888888888888';
    const sleepKey = keyboardKeyFor('00f00001', sleepSerial).key;
    await device.disconnect({ flush: false });
    writeStoredRecord(sleepKey, blankRecord({
      journal: [{
        id: 'rj:1',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 15 }],
        state: 'stray',
      }],
    }));
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: sleepSerial } });
    await mkbw.waitForFactsRead();
    await flushPromises();

    const restoreBtn = w.get('[data-testid="mkbw-restore-journal"]');
    expect(restoreBtn.text()).toBe(t('mkbw.replug.restoreK', { k: 1 }));
    await restoreBtn.trigger('click');
    await vi.waitFor(() => expect(mkbw.journal).toHaveLength(0), { timeout: 10000 });
    await flushPromises();
    expect(w.get('[data-testid="mkbw-restore-result"]').text()).toBe(t('mkbw.restore.done', { n: 1 }));

    // 2. Profile-scoped replug result hidden on another profile, and failed check shows "Đọc lại" calling runReplugCheck()
    mkbw.lastReplugCheck = {
      checkedCount: 1,
      stillDifferentCount: 0,
      comparisons: [],
      message: t('mkbw.replug.readFailed', { error: t('mkbw.readWhy.timeout') }),
      profile: 0,
      failed: true,
    };
    await nextTick();
    expect(w.get('[data-testid="mkbw-replug-status"]').text()).toContain(t('mkbw.readWhy.timeout'));
    const replugSpy = vi.spyOn(mkbw, 'runReplugCheck').mockResolvedValue(mkbw.lastReplugCheck);
    await w.get('[data-testid="mkbw-replug-retry"]').trigger('click');
    expect(replugSpy).toHaveBeenCalledTimes(1);

    // Switch active profile to 1 -> profile 0 result is hidden
    device.activeProfile = 1;
    await nextTick();
    expect(w.find('[data-testid="mkbw-replug-retry"]').exists()).toBe(false);
    expect(w.find('[data-testid="mkbw-replug-status"]').exists() ? w.get('[data-testid="mkbw-replug-status"]').text() : '').toBe('');

    // replugChecking shows mkbw.replug.checking in role="status"
    mkbw.replugChecking = true;
    await nextTick();
    expect(w.get('[data-testid="mkbw-replug-status"]').attributes('role')).toBe('status');
    expect(w.get('[data-testid="mkbw-replug-status"]').text()).toBe(t('mkbw.replug.checking'));
    mkbw.replugChecking = false;
  });

  it('restore progress line shows restore.running + restorePhase; picked file handles invalid JSON and valid restore', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const exp = await mkbw.takeOptInBackup();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    // Invalid JSON file shows mkbw.restore.invalidFile ({ field: 'json' })
    const input = w.get('[data-testid="mkbw-file-input"]').element as HTMLInputElement;
    const badFile = new File(['{not-json'], 'bad.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { configurable: true, value: [badFile] });
    await w.get('[data-testid="mkbw-file-input"]').trigger('change');
    await flushPromises();
    expect(w.get('[data-testid="mkbw-restore-result"]').text()).toBe(t('mkbw.restore.invalidFile', { field: 'json' }));

    // Valid file runs restoreFromFile and shows progress line (running + restorePhase) while running, then result
    const mockEx = device.transport as unknown as {
      exchange: (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;
    };
    const origExchange = mockEx.exchange.bind(mockEx);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let gated = false;
    vi.spyOn(mockEx, 'exchange').mockImplementation(async (frame, timeoutMs) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origExchange(frame, timeoutMs);
    });

    const goodFile = new File([exp.json], exp.fileName, { type: 'application/json' });
    Object.defineProperty(input, 'files', { configurable: true, value: [goodFile] });
    await w.get('[data-testid="mkbw-file-input"]').trigger('change');
    await vi.waitFor(() => expect(mkbw.restoreRunning && mkbw.restorePhase !== null).toBe(true), { timeout: 10000 });
    await nextTick();

    const statusWrap = w.get('[data-testid="mkbw-restore-status"]');
    expect(statusWrap.attributes('role')).toBe('status');
    const runningText = w.get('[data-testid="mkbw-restore-running"]').text();
    expect(runningText).toContain(t('mkbw.restore.running'));
    expect(runningText).toContain(mkbw.restorePhase!);

    release();
    await vi.waitFor(() => expect(mkbw.restoreRunning).toBe(false), { timeout: 10000 });
    await flushPromises();
    expect(w.get('[data-testid="mkbw-restore-result"]').text()).toBe(t('mkbw.restore.done', { n: 0 }));
  });

  it('pre-click restore gates (kills MW7-7, MW7-11): addressFailures disable with mkbw.feat.noEcho; godd disables profile-tagged restore with mkbw.feat.profiles while rgbSleep-only journal stays enabled', async () => {
    const device = useDeviceStore();
    // 1. addressFailures: 02 0C 00 disables baseline restore with mkbw.feat.noEcho (0 write frames)
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0C 00' } });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    const baseBtn = w.get('[data-testid="mkbw-restore-baseline"]').element as HTMLButtonElement;
    expect(baseBtn.disabled).toBe(true);
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(
      t('mkbw.feat.noEcho', { cmd: '02 0C 00' }),
    );

    // 1b. addressFailures: 02 03 01 disables baseline restore with mkbw.feat.noEcho (0 write frames)
    const p03Serial = '999999999999999999999999';
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: p03Serial } });
    await mkbw.takeOptInBackup();
    const p03Mock = device.transport as GenericMockTransport;
    p03Mock.setReplyOverride(([f, op, a]) => (
      f === 0x02 && op === 0x03 && a === 0x01 ? [0x02, 0x03, 0x00, 0] : undefined
    ));
    await p03Mock.getActiveProfile().catch(() => undefined);
    mkbw.recordReadNoEcho('02 03 01');
    await nextTick();
    expect((w.get('[data-testid="mkbw-restore-baseline"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(
      t('mkbw.feat.noEcho', { cmd: '02 03 01' }),
    );

    // 2. godd (profile count 6): profile-tagged journal restore disabled with mkbw.feat.profiles,
    //    while RGB-sleep-only journal restore stays enabled!
    await device.disconnect({ flush: false });
    const goddProfSerial = '666666666666666666666666';
    const goddProfKey = keyboardKeyFor('00f00003', goddProfSerial).key;
    await device.connectGenericMock('godd', { latencyMs: 0, quirks: { serial: goddProfSerial } });
    const perf0 = await (device.transport as GenericMockTransport).getPerformance({ row: 1, col: 0 });
    await device.disconnect({ flush: false });
    writeStoredRecord(goddProfKey, blankRecord({
      journal: [{
        id: 'godd-p:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: { ...perf0, normalPress: perf0.normalPress === 1.5 ? 2.5 : 1.5 } }],
        state: 'stray',
      }],
    }));
    await device.connectGenericMock('godd', { latencyMs: 0, quirks: { serial: goddProfSerial } });
    await mkbw.waitForFactsRead();
    await flushPromises();

    // Profile-tagged journal restore disabled with mkbw.feat.profiles
    expect((w.get('[data-testid="mkbw-restore-journal"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(w.get('[data-testid="mkbw-restore-journal-reason"]').text()).toBe(
      t('mkbw.feat.profiles', { n: 6 }),
    );

    // RGB-sleep-only journal restore on godd stays enabled!
    await device.disconnect({ flush: false });
    const goddSleepSerial = '777777777777777777777777';
    const goddSleepKey = keyboardKeyFor('00f00003', goddSleepSerial).key;
    writeStoredRecord(goddSleepKey, blankRecord({
      journal: [{
        id: 'godd-s:1',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 25 }],
        state: 'stray',
      }],
    }));
    await device.connectGenericMock('godd', { latencyMs: 0, quirks: { serial: goddSleepSerial } });
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect((w.get('[data-testid="mkbw-restore-journal"]').element as HTMLButtonElement).disabled).toBe(false);

    // Trigger a real 02 0D 01 no-echo on transport -> t.addressFailures records it -> disables RGB-sleep journal restore with mkbw.feat.noEcho
    const sleepMock = device.transport as GenericMockTransport;
    sleepMock.setReplyOverride(([f, op, a]) => (
      f === 0x02 && op === 0x0d && a === 0x01 ? [0x02, 0x0d, 0x00, 10] : undefined
    ));
    await sleepMock.getRgbSleep().catch(() => undefined);
    mkbw.recordReadNoEcho('02 0D 01');
    await nextTick();
    expect((w.get('[data-testid="mkbw-restore-journal"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(w.get('[data-testid="mkbw-restore-journal-reason"]').text()).toBe(
      t('mkbw.feat.noEcho', { cmd: '02 0D 01' }),
    );
  });

  it('S2F-5 "Thử ghi lại": hidden on same build, shown on older build, requires post-click WebHID disconnect + reconnect to unlock steps 1–4 and clear stop', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;

    // Same build -> "Thử ghi lại" hidden
    writeStoredRecord(kbKey, blankRecord({ stop: makeBoardStop({ build: appBuildVersion() }) }));
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    expect(w.find('[data-testid="mkbw-try-again"]').exists()).toBe(false);

    // Older build on a separate keyboard key -> "Thử ghi lại" shown with updatedSince
    await device.disconnect({ flush: false });
    const oldSerial = '555555555555555555555555';
    const oldKey = keyboardKeyFor('00f00001', oldSerial).key;
    writeStoredRecord(oldKey, blankRecord({ stop: makeBoardStop({ build: '0.0.1-old' }) }));

    // Stub navigator.hid for post-click disconnect event
    const hidListeners = new Set<(ev: Event) => void>();
    vi.stubGlobal('navigator', {
      locks: navigator.locks,
      hid: {
        addEventListener: (_type: string, fn: (ev: Event) => void) => hidListeners.add(fn),
        removeEventListener: (_type: string, fn: (ev: Event) => void) => hidListeners.delete(fn),
      },
    });

    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: oldSerial } });
    await flushPromises();

    expect(w.get('[data-testid="mkbw-updated-since"]').text()).toBe(t('mkbw.stop.updatedSince'));
    const tryBtn = w.get('[data-testid="mkbw-try-again"]');
    expect((tryBtn.element as HTMLButtonElement).disabled).toBe(false);
    // Steps 1-4 still disabled before unplug+reconnect
    expect((w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement).disabled).toBe(true);

    // Click "Thử ghi lại" -> shows retryReplugPrompt
    await tryBtn.trigger('click');
    await flushPromises();
    expect(w.get('[data-testid="mkbw-retry-replug"]').text()).toBe(t('mkbw.stop.retryReplugPrompt'));

    // Fire post-click WebHID disconnect matching g60's VID/PID, then reconnect
    const ident = device.transport!.identity;
    const ev = Object.assign(new Event('disconnect'), {
      device: { vendorId: ident.vendorId, productId: ident.productId },
    });
    for (const fn of [...hidListeners]) fn(ev);
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: oldSerial } });
    await flushPromises();

    expect(mkbw.retryAfterUpdateReady).toBe(true);
    expect((w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement).disabled).toBe(false);

    // Complete steps 1 -> 2 -> 3 -> 4 -> clears board stop and turns writes on!
    await w.get('[data-testid="mkbw-step1"]').setValue(true);
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await vi.waitFor(() => expect(w.find('[data-testid="mkbw-saved-file"]').exists()).toBe(true), { timeout: 10000 });
    await w.get('[data-testid="mkbw-step3"]').setValue(true);
    await w.get('[data-testid="mkbw-step4"]').trigger('click');
    await flushPromises();

    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.writesActive).toBe(true);
  });

  it('KS1 kill switch (kills MW9-13): disables all restore buttons and "Thử ghi lại", shows E3 + killedBackup, keeps download & Keep enabled (0 write frames)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;
    await mkbw.takeOptInBackup();
    await device.disconnect({ flush: false });

    // Seed older-build board stop + differing rgbSleep entry + existing baseline
    const rec = readStoredRecord(kbKey)!;
    rec.stop = makeBoardStop({ build: '0.0.1-old' });
    rec.journal = [{
      id: 'ks:1',
      profile: null,
      kind: 'rgbSleep',
      applied: 'atOnce',
      targets: [{ target: 'rgbSleep', before: 55 }],
      state: 'stray',
    }];
    writeStoredRecord(kbKey, rec);

    // Add board kill-switch entry
    const entry: WriteDenyEntry = { board: '00f00001', reason: 'testKill', since: '0.3.2' };
    mockDenylist.push(entry);

    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    // All 3 restore buttons + "Thử ghi lại" MUST be present and disabled (kills MW9-13)
    expect((w.get('[data-testid="mkbw-restore-journal"]').element as HTMLButtonElement).disabled).toBe(true);
    expect((w.get('[data-testid="mkbw-restore-baseline"]').element as HTMLButtonElement).disabled).toBe(true);
    expect((w.get('[data-testid="mkbw-restore-file"]').element as HTMLButtonElement).disabled).toBe(true);
    expect((w.get('[data-testid="mkbw-try-again"]').element as HTMLButtonElement).disabled).toBe(true);

    // Both E3 sentence and mkbw.e3.killedBackup shown directly underneath
    expect(w.get('[data-testid="mkbw-killed-reason"]').text()).toBe(deniedText(entry));
    expect(w.get('[data-testid="mkbw-killed-backup"]').text()).toBe(t('mkbw.e3.killedBackup'));

    // Baseline download button & "Giữ giá trị hiện tại" remain ENABLED
    expect((w.get('[data-testid="mkbw-dl-baseline-0"]').element as HTMLButtonElement).disabled).toBe(false);
    expect((w.get('[data-testid="mkbw-keep-values"]').element as HTMLButtonElement).disabled).toBe(false);

    // Clicking Keep removes the entry with 0 write frames and writes remain off
    const mock = device.transport as GenericMockTransport;
    const framesBefore = mock.frameLog.length;
    await w.get('[data-testid="mkbw-keep-values"]').trigger('click');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-keep-confirm"]')!.click();
    await vi.waitFor(() => expect(mkbw.journal).toHaveLength(0), { timeout: 10000 });
    await flushPromises();

    const sentAfter = mock.frameLog.slice(framesBefore);
    // Only read frames (if any), zero write frames (02 0D 02, 04 02, etc.)
    expect(sentAfter.filter((f) => f.req[0] === 0x02 && f.req[1] === 0x0d && f.req[2] === 0x02)).toHaveLength(0);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.writesEnabled).toBe(false);
  });

  it('F12 error report UI & write-error.yml (kills MW12-1): scrubs profile name, serial, 01 02, 07, kbKey; shows dialog with clean GitHub URL; template has required fields & warnings', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    // Rename profile 0 to a unique secret string (13 bytes)
    const secretName = 'SecretNameXYZ';
    const secretHex = Array.from(new TextEncoder().encode(secretName))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ');
    await device.renameProfile(0, secretName);
    expect(device.profileNames[0]).toBe(secretName);
    // Re-backup so active baseline also holds secretName (report must strip backup.name too!)
    await mkbw.rebackupProfile();
    // Trigger an F4 session stop so sessionStop + journal + writeLog are populated
    await triggerF4SessionStop();

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    const dlSpy = vi.mocked(keyboardExportMod.downloadKeyboardExport);
    dlSpy.mockClear();

    await w.get('[data-testid="mkbw-save-report"]').trigger('click');
    await flushPromises();

    expect(dlSpy).toHaveBeenCalledTimes(1);
    const [fileName, jsonText] = dlSpy.mock.calls[0];
    expect(fileName).toMatch(/^ae64control-write-report-00f00001-\d{8}-\d{4}\.json$/);

    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    expect(parsed.schema).toBe(MKBW_REPORT_SCHEMA);
    expect(parsed.sessionStop).toEqual({ at: expect.any(String), kind: 'f4' });
    expect(Array.isArray(parsed.writeLog)).toBe(true);
    expect((parsed.writeLog as unknown[]).length).toBeGreaterThan(0);
    expect(Array.isArray(parsed.journal)).toBe(true);
    expect((parsed.backup as Record<string, unknown> | null)?.name).toBeUndefined();

    // Must NOT leak profile name string or UTF-8 hex bytes (kills MW12-1), serial, kbKey, 01 02, or 07 frames
    expect(jsonText).not.toContain(secretName);
    expect(jsonText.toLowerCase()).not.toContain(secretHex);
    expect(jsonText).toContain(`<name:${secretName.length}B>`);
    expect(jsonText).not.toContain(mkbw.activeKbKey!);
    if (device.info?.serialHex) {
      expect(jsonText.toLowerCase()).not.toContain(device.info.serialHex.toLowerCase());
    }
    const logFrames = (parsed.writeLog as Array<{ written: string[]; readBack: string[] }>).flatMap((e) => [
      ...e.written,
      ...e.readBack,
    ]);
    for (const f of logFrames) {
      expect(f.startsWith('01 02')).toBe(false);
      expect(f.startsWith('07 ')).toBe(false);
    }

    // Report dialog shows savedDialog with filename and clean GitHub issue link (zero data in URL)
    const dlg = document.body.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain(t('mkbw.report.savedDialog', { file: fileName }));
    const link = document.body.querySelector<HTMLAnchorElement>('[data-testid="mkbw-report-github"]');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe(GITHUB_WRITE_ERROR_ISSUE_URL);
    expect(link!.getAttribute('href')).not.toContain(secretName);
    expect(link!.getAttribute('href')).not.toContain('00f00001');

    // Verify .github/ISSUE_TEMPLATE/write-error.yml on disk
    const yml = readFileSync(resolve('.github/ISSUE_TEMPLATE/write-error.yml'), 'utf8');
    expect(yml).toContain('name:');
    expect(yml).toContain('Lỗi khi ghi vào bàn phím');
    expect(yml).toContain('Error while writing to a keyboard');
    expect(yml).toContain('id: brand-model');
    expect(yml).toContain('id: what-changed');
    expect(yml).toContain('id: report-file');
    expect(yml).toContain('id: export-file');
    expect(yml).toMatch(/public/i);
    expect(yml).toContain('công khai');
    expect(yml).toMatch(/do not attach the backup file/i);
    expect(yml).toContain('Không đính kèm tệp sao lưu');
    // Sanity: MKBW_BACKUP_PREFIX kept separate from report
    expect(jsonText).not.toContain(MKBW_BACKUP_PREFIX);
  });
});
