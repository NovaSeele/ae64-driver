// SWL-2d UI tests: SwitchPicker, SwitchReturnDialog, SwitchCard, SwitchTab, switchOpText,
// undo/redo toasts, mkbw switching refusal, compareAfterRestore switchDiffers, AE64 invariance, and i18n.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import SwitchCard from '../src/components/performance/SwitchCard.vue';
import SwitchTab from '../src/components/switch/SwitchTab.vue';
import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import OverviewPage from '../src/pages/OverviewPage.vue';
import PerformancePage from '../src/pages/PerformancePage.vue';
import TravelTab from '../src/components/performance/TravelTab.vue';
import { useToast } from '../src/components/ui/toast';
import { GENERIC_UID } from '../src/data/customSwitch';
import type { CustomSwitch } from '../src/data/customSwitch';
import { READY_SWITCHES } from '../src/data/readySwitches';
import { SHARED_SWITCHES } from '../src/data/sharedSwitches';
import { switchName } from '../src/data/switchDisplay';
import { setLocale } from '../src/i18n/locale';
import { t, vi as viMessages } from '../src/i18n/vi';
import { en as enMessages } from '../src/i18n/en';
import { zh as zhMessages } from '../src/i18n/zh';
import { compareAfterRestore, normalizeBackupSource } from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import { SETTINGS_MKBW_ROUTE } from '../src/lib/mkbwUi';
import { formatMessage } from '../src/lib/readErrorText';
import { formatUmMm3, switchOpText } from '../src/lib/switchOpText';
import { GenericMockTransport, MockTransport } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { encodeDks, encodePerformance } from '../src/protocol/codec';
import { SWITCH_BOUNDS } from '../src/protocol/genericWrite';
import { isWriteCommand } from '../src/protocol/safety';
import { saveSwitchList } from '../src/swl';
import { useAdvancedStore } from '../src/stores/advanced';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { MKBW_SWITCH_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSelectionStore } from '../src/stores/selection';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { fastShortTimers } from './helpers/fastShortTimers';
import { waitForAutoWrites } from './helpers/mkbwAuto';

vi.setConfig({ testTimeout: 30_000 });

/** An operation on two keys can take over a second on a busy PC (the default limit of `vi.waitFor`). */
function settled(check: () => void): Promise<void> {
  return vi.waitFor(check, { timeout: 15_000, interval: 10 });
}

const SHARED_0 = SHARED_SWITCHES[0]; // 3310 / 20500 (or first shared row)
const SHARED_1 = SHARED_SWITCHES.find((s) => s.rangeMax !== SHARED_0.rangeMax && s.coefficient !== SHARED_0.coefficient)!;
const SHARED_SHORT = SHARED_SWITCHES.reduce((min, r) => (r.rangeMax < min.rangeMax ? r : min), SHARED_SWITCHES[0]);
const READY_0 = READY_SWITCHES.find((r) => r.notes.length > 0 && r.rangeUm !== SHARED_0.rangeMax && r.rangeUm !== SHARED_1.rangeMax)!;

interface MockStorageView {
  ram: {
    axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
    profiles: { keymap: number[][][]; perf: Map<string, number[]>; advanced: Map<string, number[]> }[];
  };
  flash: {
    axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
    profiles: { keymap: number[][][]; perf: Map<string, number[]>; advanced: Map<string, number[]> }[];
  };
}

function mockStorage(mock: GenericMockTransport): MockStorageView {
  return (mock as unknown as { storage: MockStorageView }).storage;
}

function setPerfInMock(mock: GenericMockTransport, pos: KeyPos, perf: Performance, profile = 0): void {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  const bytes = encodePerformance(pos, perf).slice(4, 20);
  for (const bank of [st.ram, st.flash]) {
    bank.profiles[profile].perf.set(pk, bytes.slice());
    bank.axis.set(pk, {
      calibrate: perf.calibrate,
      axisV2Id: perf.axisV2Id,
      axisRangeMax: perf.axisRangeMax,
      axisCoefficient: perf.axisCoefficient,
    });
  }
}

function setAllKeysTripleInMock(
  mock: GenericMockTransport,
  keys: readonly KeyPos[],
  triple: { id: number; r: number; c: number },
): void {
  const st = mockStorage(mock);
  for (const k of keys) {
    const pk = `${k.row}:${k.col}`;
    for (const bank of [st.ram, st.flash]) {
      const ax = bank.axis.get(pk);
      if (ax) {
        ax.axisV2Id = triple.id;
        ax.axisRangeMax = triple.r;
        ax.axisCoefficient = triple.c;
      }
    }
  }
}

function setDksInMock(mock: GenericMockTransport, pos: KeyPos, dbs: [number, number], profile = 0): void {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  const payload = encodeDks({ pos, keycodes: [4, 0, 0, 0], travels: [0, 0, 0, 0], dbs }).slice(4);
  for (const bank of [st.ram, st.flash]) bank.profiles[profile].advanced.set(pk, payload.slice());
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function framesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => [...e.req]);
}

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return framesSince(mock, startIdx).filter((f) => isWriteCommand(f));
}

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<i />' } },
      { path: '/performance', component: { template: '<i />' } },
      { path: '/settings', component: { template: '<i />' } },
      { path: '/keymap', component: { template: '<i />' } },
      { path: '/lighting', component: { template: '<i />' } },
      { path: '/advanced', component: { template: '<i />' } },
      { path: '/profiles', component: { template: '<i />' } },
      { path: '/macro', component: { template: '<i />' } },
      { path: '/diagnostics', component: { template: '<i />' } },
    ],
  });
}

const body = () => document.body;
const tabById = (id: string) => body().querySelector<HTMLElement>(`[role="tab"][data-id="${id}"]`)!;
const tileByUid = (uid: string) => body().querySelector<HTMLElement>(`.sw-opt[data-uid="${uid}"]`)!;
const footBtns = () => [...body().querySelectorAll<HTMLButtonElement>('.dlg__foot button')];
const footBtn = (text: string) => footBtns().find((b) => b.textContent?.trim() === text);

async function connectGenericReady(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions & { useSharedTriple?: boolean; loadPerf?: boolean } = {},
) {
  const { useSharedTriple = true, loadPerf = true, ...mockOpts } = opts;
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  const perf = usePerformanceStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...mockOpts });
  const mock = device.transport as GenericMockTransport;
  if (useSharedTriple) {
    setAllKeysTripleInMock(mock, device.keys, {
      id: SHARED_0.id,
      r: SHARED_0.rangeMax,
      c: SHARED_0.coefficient,
    });
  }
  await waitForAutoWrites(mkbw);
  if (loadPerf) await perf.load(true);
  clearToasts();
  return { device, mkbw, perf, mock };
}

let w: VueWrapper | null = null;
let restorePoll: (() => void) | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
  setLocale('vi');
  clearToasts();
  installLocks();
  fastShortTimers();
  restorePoll = pauseProfilePoll();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 960 } }]); }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  w?.unmount();
  w = null;
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ================================================================== 1. Refusal texts & 0 HID when Apply is off

describe('SwitchPicker generic refusals (#applyWhy) and 0 HID when Apply is off', () => {
  it('shows exact #applyWhy for every refusal and nothing when ready with nothing chosen; Apply off writes 0 HID', async () => {
    const router = makeRouter();
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0].id;
    const k1 = device.keys[1].id;

    // 1. Ready board, nothing chosen -> NO #applyWhy line, only csw.idle, Apply disabled
    w = mount(SwitchCard, { props: { ids: [k0] }, global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();
    expect(w.findAll('.swc__foot button')[0].text()).toBe(t('sw.change'));

    (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    tabById('shared').click();
    await flushPromises();

    const apply = () => footBtn(t('sw.applyBare'))!;
    expect(apply().disabled).toBe(true);
    expect(apply().getAttribute('aria-describedby')).toBeNull();
    expect(body().querySelector('[data-testid="apply-disabled-why"]')).toBeNull();
    expect(body().querySelector('.swp__idle')?.textContent).toBe(t('csw.idle'));

    // Clicking disabled Apply writes 0 HID
    const start0 = mock.frameLog.length;
    apply().click();
    await useSyncStore().flush();
    await flushPromises();
    expect(framesSince(mock, start0)).toHaveLength(0);

    // 2. noKeys all 'same' -> sw.same (and no duplicate leftOut.same line)
    tileByUid(SHARED_0.uid).click();
    await flushPromises();
    expect(apply().disabled).toBe(true);
    expect(document.getElementById(apply().getAttribute('aria-describedby')!)?.textContent?.trim()).toBe(t('sw.same'));
    expect(body().querySelector('[data-testid="generic-leftout-same"]')).toBeNull();

    // 3. noKeys all 'range' -> swl.whyRange using SWITCH_BOUNDS (and no duplicate leftOut.range line)
    const outOfRange: CustomSwitch = {
      uid: 'u-oor',
      name: 'Too Short Switch',
      maker: 'Test',
      travelUm: 2500,
      rangeUm: 2500,
      coefficient: 19000,
      curve: { kind: 'manual' },
      color: '',
      note: '',
    };
    expect(perf.saveCustomSwitch(outOfRange)).toBe(true);
    await flushPromises();
    tileByUid('u-oor').click();
    await flushPromises();
    expect(apply().disabled).toBe(true);
    expect(document.getElementById(apply().getAttribute('aria-describedby')!)?.textContent?.trim()).toBe(
      t('swl.whyRange', {
        switch: 'Too Short Switch',
        rmin: formatUmMm3(SWITCH_BOUNDS.rangeMin),
        rmax: formatUmMm3(SWITCH_BOUNDS.rangeMax),
        cmin: SWITCH_BOUNDS.coefMin,
        cmax: SWITCH_BOUNDS.coefMax,
      }),
    );
    expect(body().querySelector('[data-testid="generic-leftout-range"]')).toBeNull();

    // 4. noKeys other (unknown mode) -> swl.whyNoKeys + left-out mode line
    const savedK0 = perf.values[k0];
    perf.values = { ...perf.values, [k0]: { ...savedK0, mode: 9 as never } };
    tileByUid(SHARED_1.uid).click();
    await flushPromises();
    expect(apply().disabled).toBe(true);
    expect(document.getElementById(apply().getAttribute('aria-describedby')!)?.textContent?.trim()).toBe(t('swl.whyNoKeys'));
    expect(body().querySelector('[data-testid="generic-leftout-mode"]')?.textContent?.trim()).toBe(
      t('swl.leftOut.mode', { n: 1 }),
    );
    perf.values = { ...perf.values, [k0]: savedK0 };
    await flushPromises();

    // 5. writesOff -> swl.whyWritesOff
    mkbw.writesEnabled = false;
    await flushPromises();
    expect(apply().disabled).toBe(true);
    expect(document.getElementById(apply().getAttribute('aria-describedby')!)?.textContent?.trim()).toBe(
      t('swl.whyWritesOff', { name: device.displayName }),
    );
    mkbw.writesEnabled = true;
    await flushPromises();

    // 6. blocked (board stop) -> swl.whyBlocked with real card & page names
    mkbw.stopBoardForSpread(mock, { key: 'perf.travel' }, []);
    await flushPromises();
    expect(apply().disabled).toBe(true);
    expect(document.getElementById(apply().getAttribute('aria-describedby')!)?.textContent?.trim()).toBe(
      t('swl.whyBlocked', { name: device.displayName, card: t('mkbw.card.title'), page: t('page.settings') }),
    );
    const startBlocked = mock.frameLog.length;
    apply().click();
    await useSyncStore().flush();
    await flushPromises();
    expect(framesSince(mock, startBlocked)).toHaveLength(0);

    // 7. busy -> swl.whyBusy
    const releaseOp = mkbw.beginSwitchOp()!;
    await flushPromises();
    expect(apply().disabled).toBe(true);
    expect(document.getElementById(apply().getAttribute('aria-describedby')!)?.textContent?.trim()).toBe(t('swl.whyBusy'));
    releaseOp();
    await flushPromises();

    // Close and test notRecognised, recordUnreadable, fixed, unknown
    w.unmount();
    w = null;
    await device.disconnect({ flush: false });

    // 8. notRecognised (no key holds a known triple)
    localStorage.clear();
    setActivePinia(createPinia());
    const sNR = await connectGenericReady('g60', { useSharedTriple: false });
    w = mount(SwitchCard, { props: { ids: [sNR.device.keys[0].id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    tabById('shared').click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();
    expect(footBtn(t('sw.applyBare'))!.disabled).toBe(true);
    expect(body().querySelector('[data-testid="apply-disabled-why"]')?.textContent?.trim()).toBe(
      t('swl.whyNotRecognised', { name: sNR.device.displayName }),
    );
    w.unmount();
    w = null;
    await sNR.device.disconnect({ flush: false });

    // 9. recordUnreadable
    localStorage.clear();
    setActivePinia(createPinia());
    const sRU = await connectGenericReady('g60');
    const kbKey = sRU.mkbw.activeKbKey!;
    localStorage.setItem(`${MKBW_SWITCH_PREFIX}${kbKey}`, '{bad json');
    await sRU.device.disconnect({ flush: false });
    await sRU.device.connectGenericMock('g60', { latencyMs: 0 });
    setAllKeysTripleInMock(sRU.device.transport as GenericMockTransport, sRU.device.keys, {
      id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient,
    });
    await waitForAutoWrites(sRU.mkbw);
    await sRU.perf.load(true);
    w = mount(SwitchCard, { props: { ids: [k0, k1] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    tabById('shared').click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();
    expect(footBtn(t('sw.applyBare'))!.disabled).toBe(true);
    expect(body().querySelector('[data-testid="apply-disabled-why"]')?.textContent?.trim()).toBe(
      t('swl.whyRecordUnreadable', { name: sRU.device.displayName }),
    );
    w.unmount();
    w = null;
    await sRU.device.disconnect({ flush: false });

    // 10. switchKind fixed & unknown -> swl.browse on card, swl.whyFixed / swl.whyUnknown in picker
    for (const [quirk, whyKey] of [['fixed', 'swl.whyFixed'], ['silent', 'swl.whyUnknown']] as const) {
      localStorage.clear();
      setActivePinia(createPinia());
      const sk = await connectGenericReady('g60', { quirks: { switchList: quirk } });
      w = mount(SwitchCard, { props: { ids: [sk.device.keys[0].id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
      await flushPromises();
      expect(w.findAll('.swc__foot button')[0].text()).toBe(t('swl.browse'));
      (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
      await flushPromises();
      expect(footBtn(t('sw.applyBare'))!.disabled).toBe(true);
      expect(body().querySelector('[data-testid="apply-disabled-why"]')?.textContent?.trim()).toBe(
        t(whyKey, { name: sk.device.displayName }),
      );
      w.unmount();
      w = null;
      await sk.device.disconnect({ flush: false });
    }
  });
});

// ================================================================== 2. Choices (own-list, shared, ready, user, generic) + ok toasts

describe('SwitchPicker generic choices, exact frame counts, identity, and ok toasts', () => {
  it('applies an own-list row with exact frames, shows that own-list name after (unique R/c only), and toggles replug hint on 1st vs 2nd write', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const boardHex = device.info!.boardIdHex;
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    saveSwitchList(boardHex, {
      from: 'hub.xsyd.top',
      kind: 'test',
      rows: [
        { id: 44444, rangeUm: 3550, coefficient: 20123, name: 'Maker Unique Row', group: 'Gateron', color: '#4488cc' },
        { id: 44445, rangeUm: 3610, coefficient: 19222, name: 'Dup Row A', group: 'Gateron', color: '' },
        { id: 44446, rangeUm: 3610, coefficient: 19222, name: 'Dup Row B', group: 'Gateron', color: '' },
        { id: SHARED_1.id, rangeUm: SHARED_1.rangeMax, coefficient: SHARED_1.coefficient, name: SHARED_1.name, group: 'Gateron', color: '' },
      ],
    });
    await flushPromises();

    w = mount(SwitchCard, { props: { ids: [k0.id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();

    // Pick Maker Unique Row on Own tab
    tabById('own').click();
    await flushPromises();
    const rowBtn = body().querySelector<HTMLElement>('.sw-opt[data-swl-id="44444"]')!;
    rowBtn.click();
    await flushPromises();
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();

    const frameStart = mock.frameLog.length;
    footBtn(t('sw.askYes'))!.click();
    await settled(() => {
      expect(body().querySelector('[role="dialog"]')).toBeNull();
    });
    await flushPromises();

    // Exact write frames for 1 key: one 04 02 perf write + one 02 02 02 commit
    const writes = writeFramesSince(mock, frameStart);
    expect(writes.filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(1);
    expect(writes.filter((f) => f[0] === 0x02 && f[1] === 0x02 && f[2] === 2)).toHaveLength(1);
    expect(writes).toHaveLength(2);

    // Key kept its original id, got new R/c, and SwitchCard shows the own-list name (unique R/c match in step 4)
    const after0 = await mock.getPerformance(k0);
    expect(after0.axisV2Id).toBe(SHARED_0.id);
    expect(after0.axisRangeMax).toBe(3550);
    expect(after0.axisCoefficient).toBe(20123);
    expect(perf.keySwitch(k0.id)).toMatchObject({ kind: 'imported', row: { name: 'Maker Unique Row' } });
    expect(w.find('.swc__name').text()).toBe('Maker Unique Row');

    // First write for keyboard -> ok toast INCLUDES replug hint
    const firstToast = useToast().items.value.at(-1)?.text ?? '';
    expect(firstToast).toBe(`${t('swl.op.ok', { n: 1, switch: 'Maker Unique Row' })} ${t('swl.op.replugHint')}`);

    // Duplicate R/c rows in own list must NOT match step 4 (falls through to unknown)
    expect(perf.switchIdentity({ axisV2Id: SHARED_0.id, axisRangeMax: 3610, axisCoefficient: 19222 }, k1.id).kind).toBe('unknown');

    // Second write on this keyboard (own-list row matching shared triple -> assigns shared uid) -> NO replug hint
    clearToasts();
    (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    tabById('own').click();
    await flushPromises();
    body().querySelector<HTMLElement>(`.sw-opt[data-swl-id="${SHARED_1.id}"]`)!.click();
    await flushPromises();
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();
    footBtn(t('swl.askNo'))!.click();
    await settled(() => {
      expect(body().querySelector('[role="dialog"]')).toBeNull();
    });
    await flushPromises();

    expect(perf.assignments[k0.id]).toBe(SHARED_1.uid);
    const secondToast = useToast().items.value.at(-1)?.text ?? '';
    expect(secondToast).toBe(t('swl.op.ok', { n: 1, switch: switchName(SHARED_1) }));
    expect(secondToast).not.toContain(t('swl.op.replugHint'));
  });

  it('applies shared, ready-made, own custom, and generic choices cleanly with exact write counts', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const custom: CustomSwitch = {
      uid: 'u-my-sw',
      name: 'My Custom Sw',
      maker: 'DIY',
      travelUm: 3500,
      rangeUm: 3500,
      coefficient: 19450,
      curve: { kind: 'manual' },
      color: '#f08c3a',
      note: 'hand lubed',
    };
    expect(perf.saveCustomSwitch(custom)).toBe(true);
    const k0 = device.keys[0];

    w = mount(SwitchCard, { props: { ids: [k0.id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();

    const cases = [
      { uid: SHARED_1.uid, r: SHARED_1.rangeMax, c: SHARED_1.coefficient, name: switchName(SHARED_1) },
      { uid: READY_0.uid, r: READY_0.rangeUm, c: READY_0.coefficient, name: READY_0.name },
      { uid: custom.uid, r: custom.rangeUm, c: custom.coefficient, name: custom.name },
      { uid: GENERIC_UID, r: perf.genericEntry.rangeUm, c: perf.genericEntry.coefficient, name: t('csw.generic') },
    ];

    for (const tc of cases) {
      (w.findAll('.swc__foot button')[1].element as HTMLElement).click(); // opens Shared tab
      await flushPromises();
      tileByUid(tc.uid).click();
      await flushPromises();
      footBtn(t('sw.apply', { n: 1 }))!.click();
      await flushPromises();
      const start = mock.frameLog.length;
      footBtn(t('swl.askNo'))!.click();
      await settled(() => {
        expect(body().querySelector('[role="dialog"]')).toBeNull();
      });
      await flushPromises();

      const writes = writeFramesSince(mock, start);
      expect(writes.filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(1);
      expect(writes.filter((f) => f[0] === 0x02 && f[1] === 0x02 && f[2] === 2)).toHaveLength(1);
      expect(writes).toHaveLength(2);
      const after = await mock.getPerformance(k0);
      expect(after.axisRangeMax).toBe(tc.r);
      expect(after.axisCoefficient).toBe(tc.c);
      expect(perf.assignments[k0.id]).toBe(tc.uid);
      expect(w.find('.swc__name').text()).toContain(tc.name);
    }
  });
});

// ================================================================== 3. Rename-only (0 HID, even writes off) & mixed same + written

describe('Generic rename-only and mixed same + written', () => {
  it('rename-only sends 0 HID even when writes are off and pushes one undoable history entry', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const history = useHistoryStore();
    const k0 = device.keys[0];
    const alias: CustomSwitch = {
      uid: 'u-alias',
      name: 'Alias For Shared0',
      maker: 'DIY',
      travelUm: SHARED_0.rangeMax,
      rangeUm: SHARED_0.rangeMax,
      coefficient: SHARED_0.coefficient,
      curve: { kind: 'manual' },
      color: '',
      note: '',
    };
    expect(perf.saveCustomSwitch(alias)).toBe(true);

    // Turn writes OFF — rename-only must still work!
    mkbw.writesEnabled = false;
    await flushPromises();

    w = mount(SwitchCard, { props: { ids: [k0.id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(alias.uid).click();
    await flushPromises();

    expect(body().querySelector('.swp__sum')?.textContent).toContain(t('csw.renameOnly'));
    const btn = footBtn(t('csw.renameApply', { n: 1 }))!;
    expect(btn.disabled).toBe(false);

    const start = mock.frameLog.length;
    btn.click();
    await useSyncStore().flush();
    await flushPromises();
    expect(framesSince(mock, start)).toHaveLength(0);
    expect(body().querySelector('[role="dialog"]')).toBeNull();
    expect(perf.assignments[k0.id]).toBe(alias.uid);
    expect(useToast().items.value.at(-1)?.text).toBe(t('csw.renamed', { n: 1, name: alias.name }));
    expect(history.canUndo).toBe(true);

    // Undo and redo swap assignment with 0 HID
    history.undo();
    await flushPromises();
    expect(perf.assignments[k0.id]).toBeUndefined();
    history.redo();
    await flushPromises();
    expect(perf.assignments[k0.id]).toBe(alias.uid);
    expect(framesSince(mock, start)).toHaveLength(0);
  });

  it('mixed same + written writes only non-same key, names the same key after ok, and keeps same key out of history', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const history = useHistoryStore();
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    // Put SHARED_1's R/c on k0 already (without assignment), while k1 stays on SHARED_0
    const cur0 = await mock.getPerformance(k0);
    setPerfInMock(mock, k0, { ...cur0, axisRangeMax: SHARED_1.rangeMax, axisCoefficient: SHARED_1.coefficient });
    await perf.load(true);

    w = mount(SwitchCard, { props: { ids: [k0.id, k1.id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();

    // Summary lists 1 key as same and Apply is for 1 key
    expect(body().querySelector('[data-testid="generic-leftout-same"]')?.textContent?.trim()).toBe(
      t('swl.leftOut.same', { n: 1 }),
    );
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();

    const start = mock.frameLog.length;
    footBtn(t('swl.askNo'))!.click();
    await settled(() => {
      expect(body().querySelector('[role="dialog"]')).toBeNull();
    });
    await flushPromises();

    // Only 1 perf write frame (for k1)
    const writes = writeFramesSince(mock, start);
    expect(writes.filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(1);
    expect(perf.assignments[k1.id]).toBe(SHARED_1.uid);
    expect(perf.assignments[k0.id]).toBe(SHARED_1.uid);

    // History entry only covers k1 (label says 1 key); undo leaves k0's assignment alone
    expect(history.undoLabel).toBe(t('swl.historyLabel', { n: 1 }));
    history.undo();
    const undoRes = await perf.waitForSwitchReplay();
    expect(undoRes?.ok).toBe(true);
    expect(perf.assignments[k1.id]).toBeUndefined();
    expect(perf.assignments[k0.id]).toBe(SHARED_1.uid);
  });
});

// ================================================================== 4. Summary lines 1-7 (present & absent) + noSerial

describe('SwitchPicker generic summary lines 1-7 (present & absent) and noSerial', () => {
  it('shows items 1-6 when present and omits optional lines when absent', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const adv = useAdvancedStore();
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const k2 = device.keys[2];
    const k3 = device.keys[3];
    const k4 = device.keys[4];

    // Give k0 Standard mode with deep normalPress (3.7 mm) & independent normalRelease (3.5 mm), and DKS deeper than SHARED_SHORT
    const p0 = await mock.getPerformance(k0);
    const deepP0: Performance = { ...p0, mode: 0, normalPress: 3.7, normalRelease: 3.5, axisRangeMax: 3900 };
    setPerfInMock(mock, k0, deepP0);
    setDksInMock(mock, k0, [3.6, 3.6]);

    // Give k2 same R/c as SHARED_SHORT
    const p2 = await mock.getPerformance(k2);
    setPerfInMock(mock, k2, { ...p2, axisRangeMax: SHARED_SHORT.rangeMax, axisCoefficient: SHARED_SHORT.coefficient });

    await perf.load(true);
    await adv.load(true);

    // Give k3 bad triple (rangeMax=0) and k4 unknown mode (9) in perf.values; pass id 999 for unread
    const vals = { ...perf.values };
    vals[k3.id] = { ...vals[k3.id], axisRangeMax: 0 };
    vals[k4.id] = { ...vals[k4.id], mode: 9 as never };
    perf.values = vals;

    // 1. Single key k1 (normal distances, no deeper, no leftOut, 1 key) -> optional lines ABSENT
    w = mount(SwitchCard, { props: { ids: [k1.id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_SHORT.uid).click();
    await flushPromises();

    expect(body().querySelector('[data-testid="generic-clamp-act"]')).toBeNull();
    expect(body().querySelector('[data-testid="generic-clamp-other"]')).toBeNull();
    expect(body().querySelector('[data-testid="generic-deeper"]')).toBeNull();
    expect(body().querySelector('[data-testid^="generic-leftout-"]')).toBeNull();
    expect(body().querySelector('[data-testid="generic-profile-note"]')?.textContent?.trim()).toBe(t('swl.profileNote', { n: 1 }));
    expect(body().querySelector('[data-testid="generic-first-key-note"]')).toBeNull();
    expect(body().querySelector('[data-testid="generic-noserial-note"]')).toBeNull();

    // Ready-made note present when READY_0 chosen
    tileByUid(READY_0.uid).click();
    await flushPromises();
    expect(body().querySelector('.swp__sum')?.textContent).toContain(READY_0.name);

    // 2. Multi-key selection [k0, k1, k2, k3, k4, 999] -> items 2, 3, 4 (all reasons), 5, 6 PRESENT
    await w.setProps({ ids: [k0.id, k1.id, k2.id, k3.id, k4.id, 999] });
    await flushPromises();
    tileByUid(SHARED_SHORT.uid).click();
    await flushPromises();

    const stepUm = perf.genericStepUm()!;
    const expectedLimitUm = Math.floor(SHARED_SHORT.rangeMax / stepUm) * stepUm;
    expect(body().querySelector('[data-testid="generic-clamp-act"]')?.textContent?.trim()).toBe(
      t('sw.clampAct', { n: 1, max: formatUmMm3(expectedLimitUm) }),
    );
    expect(body().querySelector('[data-testid="generic-clamp-other"]')?.textContent?.trim()).toBe(
      t('sw.clampOther', { n: 1, max: formatUmMm3(expectedLimitUm) }),
    );
    expect(body().querySelector('[data-testid="generic-deeper"]')?.textContent?.trim()).toBe(
      t('swl.deeper', { n: 1, mm: formatUmMm3(SHARED_SHORT.rangeMax), page: t('page.advanced') }),
    );
    expect(body().querySelector('[data-testid="generic-leftout-same"]')?.textContent?.trim()).toBe(t('swl.leftOut.same', { n: 1 }));
    expect(body().querySelector('[data-testid="generic-leftout-badTriple"]')?.textContent?.trim()).toBe(t('swl.leftOut.badTriple', { n: 1 }));
    expect(body().querySelector('[data-testid="generic-leftout-mode"]')?.textContent?.trim()).toBe(t('swl.leftOut.mode', { n: 1 }));
    expect(body().querySelector('[data-testid="generic-leftout-unread"]')?.textContent?.trim()).toBe(t('swl.leftOut.unread', { n: 1 }));
    expect(body().querySelector('[data-testid="generic-profile-note"]')?.textContent?.trim()).toBe(t('swl.profileNote', { n: 1 }));
    // 2 writable keys (k0, k1) -> first-key note says 1 remaining key
    expect(body().querySelector('[data-testid="generic-first-key-note"]')?.textContent?.trim()).toBe(t('swl.firstKeyNote', { n: 1 }));
  });

  it('noSerial board shows item 7 with backup download button and second line only when all known triples would vanish', async () => {
    const { device, perf } = await connectGenericReady('g60', { quirks: { serial: '000000000000000000000000' } });
    const custom: CustomSwitch = {
      uid: 'u-ns-custom',
      name: 'NoSerial Custom',
      maker: 'DIY',
      travelUm: 3510,
      rangeUm: 3510,
      coefficient: 19333,
      curve: { kind: 'manual' },
      color: '',
      note: 'custom note text',
    };
    expect(perf.saveCustomSwitch(custom)).toBe(true);
    const allIds = device.keys.map((k) => k.id);

    // Subset of keys -> noSerial note + download button shown, second line ABSENT (other keys still hold known triple)
    w = mount(SwitchCard, { props: { ids: [allIds[0]] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(custom.uid).click();
    await flushPromises();

    expect(body().querySelector('.csw-noteline')?.textContent?.trim()).toBe(t('csw.noteLine', { note: 'custom note text' }));
    expect(body().querySelector('[data-testid="generic-noserial-note"]')?.textContent).toContain(t('swl.noSerialNote'));
    const dlBtn = body().querySelector<HTMLButtonElement>('[data-testid="generic-noserial-download"]')!;
    expect(dlBtn.textContent?.trim()).toBe(t('swl.downloadBackup'));
    expect(body().querySelector('[data-testid="generic-noserial-unknown"]')).toBeNull();

    // Clicking "Tải bản sao lưu" triggers a JSON download via shared helper
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-backup');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    dlBtn.click();
    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrl).toHaveBeenCalledWith('blob:mock-backup');
    createUrl.mockRestore();
    revokeUrl.mockRestore();
    clickSpy.mockRestore();

    // Selecting ALL keys with custom choice -> second line PRESENT
    await w.setProps({ ids: allIds });
    await flushPromises();
    expect(body().querySelector('[data-testid="generic-noserial-unknown"]')?.textContent?.trim()).toBe(
      t('swl.noSerialAllUnknown', { name: device.displayName }),
    );
  });
});

// ================================================================== 5. Question view, kept plan, double click, running lock

describe('SwitchPicker question view, kept plan, double click, and running lock', () => {
  it('handles Quay lại, Esc, focus, kept plan identity, invalidation on change, and replaced true vs false', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0].id;
    const k1 = device.keys[1].id;

    w = mount(SwitchCard, { props: { ids: [k0] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();

    // Open question -> focus lands on "Đã thay, áp dụng"
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();
    expect(body().querySelector('.csw-ask b')?.textContent).toBe(t('swl.askTitle', { n: 1 }));
    expect(body().querySelector('.csw-ask span')?.textContent).toBe(t('swl.askBody', { name: device.displayName }));
    const yesBtn = footBtn(t('sw.askYes'))!;
    expect(document.activeElement).toBe(yesBtn);

    // "Quay lại" returns to summary with 0 HID
    const s0 = mock.frameLog.length;
    footBtn(t('sw.askBack'))!.click();
    await flushPromises();
    expect(body().querySelector('.csw-ask')).toBeNull();
    expect(body().querySelector('[role="dialog"]')).not.toBeNull();
    expect(framesSince(mock, s0)).toHaveLength(0);

    // Re-open question, press Esc -> returns to summary WITHOUT closing dialog (0 HID)
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();
    expect(body().querySelector('.csw-ask')).not.toBeNull();
    body().querySelector<HTMLElement>('.swp')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(body().querySelector('.csw-ask')).toBeNull();
    expect(body().querySelector('[role="dialog"]')).not.toBeNull();
    expect(framesSince(mock, s0)).toHaveLength(0);

    // Re-open question, then change selected ids -> returns to summary so user reviews updated plan
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();
    expect(body().querySelector('.csw-ask')).not.toBeNull();
    await w.setProps({ ids: [k0, k1] });
    await flushPromises();
    expect(body().querySelector('.csw-ask')).toBeNull();

    // Re-open question for [k0, k1], verify exact kept plan object is passed to applyGenericSwitch
    const spyApply = vi.spyOn(perf, 'applyGenericSwitch');
    footBtn(t('sw.apply', { n: 2 }))!.click();
    await flushPromises();
    expect(body().querySelector('.csw-ask b')?.textContent).toBe(t('swl.askTitle', { n: 2 }));

    // Double click "Đã thay, áp dụng" -> applies ONLY ONCE and marks recal keys
    const yes2 = footBtn(t('sw.askYes'))!;
    yes2.click();
    yes2.click();
    await settled(() => {
      expect(body().querySelector('[role="dialog"]')).toBeNull();
    });
    await flushPromises();

    expect(spyApply).toHaveBeenCalledTimes(1);
    expect(spyApply.mock.calls[0][0].keys.map((x) => x.id)).toEqual([k0, k1]);
    expect(spyApply.mock.calls[0][1]).toEqual({ replaced: true });
    expect(perf.needsCal).toEqual([k0, k1]);
    spyApply.mockRestore();

    // Clear recal, run again with "Chỉ đổi thông số" -> replaced: false, no recal added
    perf.clearRecal([k0, k1]);
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_0.uid).click();
    await flushPromises();
    footBtn(t('sw.apply', { n: 2 }))!.click();
    await flushPromises();
    footBtn(t('swl.askNo'))!.click();
    await settled(() => {
      expect(body().querySelector('[role="dialog"]')).toBeNull();
    });
    await flushPromises();
    expect(perf.needsCal).toEqual([]);
  });

  it('while running shows status line, locks Esc / X / backdrop, disables buttons, and reports mkbw.refusal.switching', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0].id;

    let releaseWrite!: () => void;
    let enteredWrite!: () => void;
    const writeStarted = new Promise<void>((r) => { enteredWrite = r; });
    const origApply = perf.applyGenericSwitch.bind(perf);
    let duringRefusal: string | null = null;
    let duringRestoreMsg = '';

    // Hold the first 04 02 reply using a spy on mock.exchange
    const target = mock as unknown as { exchange: (f: Uint8Array, timeoutMs?: number) => Promise<Uint8Array> };
    const origEx = target.exchange.bind(mock);
    let pausedOnce = false;
    vi.spyOn(target, 'exchange').mockImplementation(async (f, timeoutMs) => {
      if (!pausedOnce && f[0] === 0x04 && f[1] === 0x02) {
        pausedOnce = true;
        enteredWrite();
        await new Promise<void>((r) => { releaseWrite = r; });
      }
      return origEx(f, timeoutMs);
    });

    w = mount(SwitchCard, { props: { ids: [k0] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();

    // Start operation
    footBtn(t('sw.askYes'))!.click();
    await writeStarted;
    await flushPromises();

    // Status line, disabled footer buttons, loading pressed button
    expect(body().querySelector('[data-testid="switch-op-running"]')?.textContent?.trim()).toBe(t('swl.op.running'));
    expect(footBtns().every((b) => b.disabled)).toBe(true);
    expect(footBtn(t('sw.askYes'))?.getAttribute('aria-busy')).toBe('true');
    expect(footBtn(t('sw.askYes'))?.querySelector('.spinner')).not.toBeNull();

    // Esc on dialog panel, X close button, and backdrop pointerdown on .dlg do NOT close dialog while running
    const dlgPanel = body().querySelector<HTMLElement>('.dlg__panel')!;
    const dlgBackdrop = body().querySelector<HTMLElement>('.dlg')!;
    const dlgClose = body().querySelector<HTMLButtonElement>('.dlg__close')!;
    expect(dlgClose.disabled).toBe(true);
    dlgPanel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    dlgClose.click();
    dlgBackdrop.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await flushPromises();
    expect(body().querySelector('[role="dialog"]')).not.toBeNull();

    // mkbw refusalReason, enqueueRefusal (via perf.apply -> toast), and refused restore all say mkbw.refusal.switching
    duringRefusal = mkbw.refusalReason('perf');
    clearToasts();
    perf.apply([device.keys[1].id], () => ({ normalPress: 1.5 }), 'during-switch');
    await flushPromises();
    const enqueueToast = useToast().items.value.at(-1)?.text ?? '';
    const restoreDuring = await mkbw.restoreFromBaseline(0);
    duringRestoreMsg = restoreDuring.message;
    expect(duringRefusal).toBe(t('mkbw.refusal.switching'));
    expect(enqueueToast).toBe(t('mkbw.refusal.switching'));
    expect(restoreDuring.ok).toBe(false);
    expect(duringRestoreMsg).toBe(t('mkbw.refusal.switching'));

    // Release write -> dialog closes
    releaseWrite();
    await settled(() => {
      expect(body().querySelector('[role="dialog"]')).toBeNull();
    });
    expect(origApply).toBeTypeOf('function');
  });
});

// ================================================================== 6. Not-ok results, reply overrides, stop -> GenericWriteCard recovery

describe('SwitchPicker not-ok texts and stop -> recovery flow', () => {
  it('formats every not-ok reason (empty & partial saved) and reported:false verbatim without leaking developer strings', () => {
    const devNoise = 'INTERNAL_E_DEV_STACK_TRACE';
    const base = {
      ok: false,
      saved: [] as number[],
      leftOut: [],
      notSaved: [0, 1],
    };

    expect(switchOpText({ ...base, refusal: 'changed' }, { kind: 'change' })).toEqual({
      text: `${t('swl.op.noneSaved')} ${t('swl.op.changed')}`,
      showRecovery: false,
    });
    expect(switchOpText({ ...base, saved: [0], notSaved: [1], refusal: 'profileChanged' }, { kind: 'change' })).toEqual({
      text: `${t('swl.op.partSaved', { a: 1, b: 1 })} ${t('swl.op.profileChanged')}`,
      showRecovery: false,
    });
    expect(switchOpText({ ...base, refusal: 'notConnected' }, { kind: 'change' }).text).toBe(
      `${t('swl.op.noneSaved')} ${t('swl.op.notConnected')}`,
    );
    expect(switchOpText({ ...base, refusal: 'flushFailed' }, { kind: 'change', stopped: true }).text).toBe(
      `${t('swl.op.noneSaved')} ${t('swl.op.flushFailed')}`,
    );
    expect(switchOpText({ ...base, refusal: 'storageFailed' }, { kind: 'change', stopped: true }).text).toBe(
      `${t('swl.op.noneSaved')} ${t('swl.op.storageFailed')}`,
    );
    expect(switchOpText({ ...base, refusal: 'armRefused' }, { kind: 'change' }).text).toBe(
      `${t('swl.op.noneSaved')} ${t('swl.op.armRefused')}`,
    );
    expect(switchOpText({
      ...base,
      detail: devNoise,
      reason: { text: 'Error', reported: true, source: 'own' },
    }, { kind: 'change', stopped: true })).toEqual({
      text: `${t('swl.op.noneSaved')} ${t('swl.op.stopped', { card: t('mkbw.card.title'), page: t('page.settings') })}`,
      showRecovery: true,
    });

    // Every key saved, and the last look found a changed key: no "0 not changed"
    expect(switchOpText(
      { ok: false, saved: [0, 1], notSaved: [], leftOut: [], reason: { reported: true, text: 'x', source: 'own' } },
      { kind: 'change', stopped: true },
    )).toEqual({
      text: t('swl.op.stoppedAfter', { card: t('mkbw.card.title'), page: t('page.settings') }),
      showRecovery: true,
    });
    // Ok complete undo returns empty text (no extra toast)
    expect(switchOpText({ ok: true, saved: [0], notSaved: [], leftOut: [] }, { kind: 'undo' })).toEqual({
      text: '',
      showRecovery: false,
    });

    // reported: false -> reason.text shown as-is; detail never leaked
    const unreported = switchOpText({
      ...base,
      detail: devNoise,
      reason: { text: 'Phím Q không đổi được vì bị khoá.', reported: false, source: 'other' },
    }, { kind: 'change', stopped: false });
    expect(unreported).toEqual({
      text: `${t('swl.op.noneSaved')} Phím Q không đổi được vì bị khoá.`,
      showRecovery: false,
    });
    expect(unreported.text).not.toContain(devNoise);
  });

  it('shows real alert texts for changed and profileChanged', async () => {
    const router = makeRouter();
    await router.push('/performance');
    await router.isReady();
    const { device, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const orig0 = await mock.getPerformance(k0);

    w = mount(SwitchCard, { props: { ids: [k0.id, k1.id] }, global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();

    // 1. changed (board perf differs from plan on re-read)
    footBtn(t('sw.apply', { n: 2 }))!.click();
    await flushPromises();
    setPerfInMock(mock, k0, { ...orig0, normalPress: 1.7, normalRelease: 1.7 });
    footBtn(t('swl.askNo'))!.click();
    await settled(() => {
      expect(body().querySelector('[data-testid="switch-op-error"]')?.textContent).toContain(t('swl.op.changed'));
    });
    await perf.load(true);
    await flushPromises();

    // 2. profileChanged via reply override on 02 03 01
    footBtn(t('sw.apply', { n: 2 }))!.click();
    await flushPromises();
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01) {
        const out = [...req];
        out[3] = 2; // different profile!
        return out;
      }
      return undefined;
    });
    footBtn(t('swl.askNo'))!.click();
    await settled(() => {
      expect(body().querySelector('[data-testid="switch-op-error"]')?.textContent).toContain(
        `${t('swl.op.noneSaved')} ${t('swl.op.profileChanged')}`,
      );
    });
    // The app now reads the other profile. The test ends here, so nothing goes on while that read runs.
  });

  it('shows real alert texts for flushFailed, storageFailed, and stop -> navigates to settings card where Khôi phục restores original switch', async () => {
    const router = makeRouter();
    await router.push('/performance');
    await router.isReady();
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    w = mount(SwitchCard, { props: { ids: [k0.id, k1.id] }, global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();

    // 3. flushFailed (pending queued edit fails pre-flush via reply override -> flushFailed, 0 armed frames)
    const k5 = device.keys[5];
    perf.apply([k5.id], () => ({ normalPress: 1.4 }), 'bad-pre-edit');
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === k5.row && req[3] === k5.col) return [...req];
      return undefined;
    });
    footBtn(t('sw.apply', { n: 2 }))!.click();
    await flushPromises();
    footBtn(t('swl.askNo'))!.click();
    await settled(() => {
      expect(body().querySelector('[data-testid="switch-op-error"]')?.textContent).toContain(t('swl.op.flushFailed'));
    });
    mock.setReplyOverride(undefined);

    // 4. storageFailed (clean session, localStorage.setItem throws when saving switch record)
    w.unmount();
    w = null;
    await device.disconnect({ flush: false });
    localStorage.clear();
    setActivePinia(createPinia());
    const sStor = await connectGenericReady('g60');
    w = mount(SwitchCard, { props: { ids: [sStor.device.keys[0].id, sStor.device.keys[1].id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();
    const origSetItem = Storage.prototype.setItem;
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, val: string) {
      if (key.startsWith(MKBW_SWITCH_PREFIX)) throw new Error('QuotaExceeded');
      return origSetItem.call(this, key, val);
    });
    footBtn(t('sw.apply', { n: 2 }))!.click();
    await flushPromises();
    footBtn(t('swl.askNo'))!.click();
    await settled(() => {
      expect(body().querySelector('[data-testid="switch-op-error"]')?.textContent).toContain(t('swl.op.storageFailed'));
    });
    expect(body().querySelector('[data-testid="switch-op-error"]')?.textContent).not.toContain('QuotaExceeded');
    setItemSpy.mockRestore();

    // 5. Reset & reconnect clean for stop -> recovery test (reply override simulates normalised R/c on read-back)
    w.unmount();
    w = null;
    await sStor.device.disconnect({ flush: false });
    localStorage.clear();
    setActivePinia(createPinia());

    const router2 = makeRouter();
    await router2.push('/performance');
    await router2.isReady();
    const s2 = await connectGenericReady('g60');
    const sk0 = s2.device.keys[0];
    const sk1 = s2.device.keys[1];

    w = mount(SwitchCard, { props: { ids: [sk0.id, sk1.id] }, global: { plugins: [router2] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid(SHARED_1.uid).click();
    await flushPromises();
    footBtn(t('sw.apply', { n: 2 }))!.click();
    await flushPromises();

    // Simulate board normalising R/c on sk0 write so read-back differs -> board stop + `got` recorded
    s2.mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === sk0.row && req[3] === sk0.col) {
        const ax = mockStorage(s2.mock).ram.axis.get(`${sk0.row}:${sk0.col}`)!;
        ax.axisRangeMax = 3500;
        ax.axisCoefficient = 19008;
        return [...req];
      }
      return undefined;
    });
    footBtn(t('swl.askNo'))!.click();

    await settled(() => {
      expect(body().querySelector('[data-testid="switch-op-error"]')).not.toBeNull();
    });
    s2.mock.setReplyOverride(undefined);
    await flushPromises();

    const alertText = body().querySelector('[data-testid="switch-op-error"]')?.textContent ?? '';
    expect(alertText).toContain(t('swl.op.noneSaved'));
    expect(alertText).toContain(t('swl.op.stopped', { card: t('mkbw.card.title'), page: t('page.settings') }));

    // The alert is the one place that tells the stop: no toast over the buttons, no second line that says "paused"
    expect(useToast().items.value).toHaveLength(0);
    expect(body().querySelector('[data-testid="apply-disabled-why"]')).toBeNull();
    expect(footBtn(t('sw.applyBare'))!.disabled).toBe(true);

    // Click recovery button -> navigates to /settings?card=write
    body().querySelector<HTMLButtonElement>('[data-testid="switch-op-recover"]')!.click();
    await flushPromises();
    expect(router2.currentRoute.value.path).toBe(SETTINGS_MKBW_ROUTE.path);
    expect(router2.currentRoute.value.query).toEqual(SETTINGS_MKBW_ROUTE.query);

    // Replug (as recovery steps instruct), mount GenericWriteCard, click "Khôi phục" -> original switch R/c returns!
    w.unmount();
    w = null;
    await s2.device.disconnect({ flush: false });
    await s2.device.connectGenericMock('g60', { latencyMs: 0 });
    const mockRec = s2.device.transport as GenericMockTransport;
    await s2.mkbw.waitForFactsRead();
    await settled(() => {
      expect(s2.mkbw.replugChecking).toBe(false);
    });
    setAllKeysTripleInMock(mockRec, s2.device.keys, { id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient });
    const recCell = s2.mkbw.switchRecord[`0:${sk0.row},${sk0.col}`];
    expect(recCell.got).toEqual([{ r: 3500, c: 19008 }]);
    const curSk0 = await mockRec.getPerformance(sk0);
    setPerfInMock(mockRec, sk0, {
      ...curSk0,
      axisV2Id: recCell.id,
      axisRangeMax: 3500,
      axisCoefficient: 19008,
    });
    // Ensure replug check reads the normalised sk0 state so the journal entry is marked 'differs'
    await s2.mkbw.runReplugCheck();
    await flushPromises();

    w = mount(GenericWriteCard, { global: { plugins: [router2] }, attachTo: document.body });
    await flushPromises();
    const restoreBtn = w.find<HTMLButtonElement>('[data-testid="mkbw-restore-journal"]');
    expect(restoreBtn.exists()).toBe(true);
    await restoreBtn.trigger('click');
    await settled(() => {
      expect(s2.mkbw.restoreRunning).toBe(false);
      expect(s2.mkbw.journal).toHaveLength(0);
    });
    const restored0 = await mockRec.getPerformance(sk0);
    expect(restored0.axisRangeMax).toBe(SHARED_0.rangeMax);
    expect(restored0.axisCoefficient).toBe(SHARED_0.coefficient);
    expect(mkbw).toBeDefined();
  });
});

// ================================================================== 7. SwitchReturnDialog & SwitchCard return button

describe('SwitchReturnDialog and SwitchCard return button', () => {
  it('hides button before any switch change, shows disabled state when writes off, groups rows with fromProfile & leftOut, returns ok and handles stop', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const keys = device.keys.slice(0, 11);
    const ids = keys.map((k) => k.id);

    w = mount(SwitchCard, { props: { ids }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    // Before any switch change -> no Return button
    expect(w.find('[data-testid="switch-return-btn"]').exists()).toBe(false);

    // Change keys[0..6] to 7 distinct R/c pairs (>6 rows!) so rows scroll, keys[7] to SHARED_1,
    // leave keys[8] never changed here (noFirst), mutate keys[9] id (idChanged), and change keys[10] then back to SHARED_0 (same)
    for (let i = 0; i < 7; i++) {
      const p = perf.planGenericSwitch([keys[i].id], {
        origin: 'list',
        rangeUm: 3400 + i * 30,
        coefficient: 19100 + i * 100,
        assign: null,
      });
      expect(p.refusal).toBeNull();
      expect((await perf.applyGenericSwitch(p, { replaced: false })).ok).toBe(true);
    }
    const p7 = perf.planGenericSwitch([keys[7].id], { origin: 'list', rangeUm: SHARED_1.rangeMax, coefficient: SHARED_1.coefficient, assign: SHARED_1.uid });
    expect((await perf.applyGenericSwitch(p7, { replaced: false })).ok).toBe(true);

    const p9 = perf.planGenericSwitch([keys[9].id], { origin: 'list', rangeUm: 3520, coefficient: 19800, assign: null });
    expect((await perf.applyGenericSwitch(p9, { replaced: false })).ok).toBe(true);

    const p10a = perf.planGenericSwitch([keys[10].id], { origin: 'list', rangeUm: 3520, coefficient: 19800, assign: null });
    expect((await perf.applyGenericSwitch(p10a, { replaced: false })).ok).toBe(true);
    const p10b = perf.planGenericSwitch([keys[10].id], { origin: 'first' });
    expect((await perf.applyGenericSwitch(p10b, { replaced: false })).ok).toBe(true);

    // Mutate keys[9] axisV2Id externally AFTER all switch ops so its recorded id stays SHARED_0.id -> leftOut idChanged
    const cur9 = await mock.getPerformance(keys[9]);
    setPerfInMock(mock, keys[9], { ...cur9, axisV2Id: cur9.axisV2Id + 1 });

    await perf.load(true);
    await flushPromises();

    // With writes OFF -> return button is shown, disabled, with title + visible why line
    mkbw.writesEnabled = false;
    await flushPromises();
    const retBtnOff = w.find<HTMLButtonElement>('[data-testid="switch-return-btn"]');
    expect(retBtnOff.exists()).toBe(true);
    expect(retBtnOff.element.disabled).toBe(true);
    expect(retBtnOff.attributes('title')).toBe(t('swl.whyWritesOff', { name: device.displayName }));
    expect(w.find('[data-testid="switch-return-why"]').text()).toBe(t('swl.whyWritesOff', { name: device.displayName }));

    // Re-enable writes -> button enabled, open Return dialog
    mkbw.writesEnabled = true;
    await flushPromises();
    expect(w.find('[data-testid="switch-return-why"]').exists()).toBe(false);
    await w.find('[data-testid="switch-return-btn"]').trigger('click');
    await flushPromises();

    expect(body().querySelector('[data-testid="switch-return-dialog"]')).not.toBeNull();
    expect(body().querySelector('.swr__intro')?.textContent?.trim()).toBe(t('swl.ret.intro'));
    // 8 distinct rows (>6!) with names/numbers
    const rowEls = body().querySelectorAll('[data-testid="switch-return-rows"] .swr__row');
    expect(rowEls).toHaveLength(8);
    expect(body().querySelector('[data-testid="switch-return-rows"]')?.textContent).toContain(switchName(SHARED_1));
    expect(body().querySelector('[data-testid="switch-return-rows"]')?.textContent).toContain(
      t('csw.metaUnnamed', { mm: formatUmMm3(3400), coef: 19100 }),
    );
    // Left out lines: idChanged (keys[9]), noFirst (keys[8]), and same (keys[10])
    expect(body().querySelector('[data-testid="return-leftout-idChanged"]')?.textContent?.trim()).toBe(
      t('swl.leftOut.idChanged', { n: 1 }),
    );
    expect(body().querySelector('[data-testid="return-leftout-noFirst"]')?.textContent?.trim()).toBe(
      t('swl.leftOut.noFirst', { n: 1 }),
    );
    expect(body().querySelector('[data-testid="return-leftout-same"]')?.textContent?.trim()).toBe(
      t('swl.leftOut.same', { n: 1 }),
    );
    expect(body().querySelector('.swr__ask b')?.textContent?.trim()).toBe(t('swl.ret.askTitle'));

    // Apply return -> ok toast & original R/c restored
    clearToasts();
    footBtn(t('swl.ret.askYes'))!.click();
    await settled(() => {
      expect(body().querySelector('[data-testid="switch-return-dialog"]')).toBeNull();
    });
    await flushPromises();
    expect(useToast().items.value.at(-1)?.text).toBe(t('swl.ret.ok', { n: 8 }));
    expect((await mock.getPerformance(keys[0])).axisRangeMax).toBe(SHARED_0.rangeMax);
    expect((await mock.getPerformance(keys[7])).axisRangeMax).toBe(SHARED_0.rangeMax);

    // Test fromProfile badge on profile 1 + stop with recovery button
    const pAgain = perf.planGenericSwitch([keys[0].id], { origin: 'list', rangeUm: 3550, coefficient: 19550, assign: null });
    expect((await perf.applyGenericSwitch(pAgain, { replaced: false })).ok).toBe(true);
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await perf.load(true);
    // Change keys[0] in profile 1 so saveSwitchFirsts copies first from profile 0 (fromProfile: 0)
    const pProf1 = perf.planGenericSwitch([keys[0].id], { origin: 'list', rangeUm: SHARED_1.rangeMax, coefficient: SHARED_1.coefficient, assign: null });
    expect((await perf.applyGenericSwitch(pProf1, { replaced: false })).ok).toBe(true);
    await w.setProps({ ids: [keys[0].id] });
    await flushPromises();

    await w.find('[data-testid="switch-return-btn"]').trigger('click');
    await flushPromises();
    expect(body().querySelector('[data-testid="return-from-profile"]')?.textContent?.trim()).toBe(
      t('swl.ret.fromProfile', { n: 1 }),
    );

    // Force a mismatch on read-back -> stop alert + recovery button in Return dialog
    clearToasts();
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === keys[0].row && req[3] === keys[0].col) {
        return [...req]; // echo without mutating RAM -> read-back mismatches!
      }
      return undefined;
    });
    footBtn(t('swl.askNo'))!.click();
    await settled(() => {
      expect(body().querySelector('[data-testid="switch-op-error"]')).not.toBeNull();
    });
    mock.setReplyOverride(undefined);
    expect(useToast().items.value).toHaveLength(0);
    expect(body().querySelector('[data-testid="return-refusal"]')).toBeNull();
    expect(body().querySelector('[data-testid="switch-op-error"]')?.textContent).toContain(
      t('swl.op.stopped', { card: t('mkbw.card.title'), page: t('page.settings') }),
    );
    expect(body().querySelector('[data-testid="switch-op-recover"]')).not.toBeNull();
  });
});

// ================================================================== 8. Recal strip, partial clear, forgotten row, and other pages unchanged

describe('SwitchTab generic recalibration, forgotten rows, and other pages unchanged', () => {
  it('shows recal strip, keyboard map flags & legend, both clear buttons, and leaves Overview/Travel/Performance unchanged', async () => {
    const router = makeRouter();
    await router.push('/performance?tab=switch');
    await router.isReady();
    const { device, perf } = await connectGenericReady('g60');
    const sel = useSelectionStore();
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    // Change 2 keys with replaced: true -> marks recal
    const plan = perf.planGenericSwitch([k0.id, k1.id], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect((await perf.applyGenericSwitch(plan, { replaced: true })).ok).toBe(true);
    expect(perf.needsCal).toEqual([k0.id, k1.id]);

    w = mount(SwitchTab, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();

    // Recal strip present with exact text & "Đã hiệu chuẩn xong"
    const recalStrip = w.find('[data-testid="switch-generic-recal"]');
    expect(recalStrip.exists()).toBe(true);
    const keyList = `${device.legend(k0)}, ${device.legend(k1)}`;
    expect(recalStrip.text()).toContain(t('swl.recalStatus', { n: 2, keys: keyList, name: device.displayName }));
    expect(w.text()).toContain(t('sel.flagged'));

    // Select 0 keys -> partial clear button ABSENT
    sel.clear();
    await flushPromises();
    expect(w.find('[data-testid="switch-recal-clear-sel"]').exists()).toBe(false);

    // Select ALL recal keys -> partial clear button ABSENT
    sel.selectMany([k0.id, k1.id]);
    await flushPromises();
    expect(w.find('[data-testid="switch-recal-clear-sel"]').exists()).toBe(false);

    // Select ONLY k0 (1 of 2) -> partial clear button PRESENT and clears only k0
    sel.selectMany([k0.id]);
    await flushPromises();
    const clearSelBtn = w.find('[data-testid="switch-recal-clear-sel"]');
    expect(clearSelBtn.exists()).toBe(true);
    expect(clearSelBtn.text()).toBe(t('swl.recalDoneSel', { n: 1 }));
    await clearSelBtn.trigger('click');
    await flushPromises();
    expect(perf.needsCal).toEqual([k1.id]);
    expect(w.find('[data-testid="switch-recal-clear-sel"]').exists()).toBe(false);

    // Check Overview, Travel, PerformancePage on generic while k1 is still in needsCal -> unchanged (no cal tab, no uncal card/flag)
    w.unmount();
    w = null;

    const ov = mount(OverviewPage, { global: { plugins: [router] } });
    await flushPromises();
    expect(ov.text()).not.toContain(t('swp.tabCalibration'));
    expect(ov.text()).not.toContain(t('ov.calMissing', { n: 1 }));
    expect(ov.text()).not.toContain(t('sel.flagged'));
    ov.unmount();

    const tr = mount(TravelTab, { global: { plugins: [router] } });
    await flushPromises();
    expect(tr.text()).not.toContain(t('sel.flagged'));
    tr.unmount();

    const pp = mount(PerformancePage, { global: { plugins: [router] } });
    await flushPromises();
    const perfTabs = pp.findAll('[role="tab"]');
    expect(perfTabs.map((el) => el.text())).not.toContain(t('swp.tabCalibration'));
    expect(pp.find('[role="tab"][data-id="calibration"]').exists()).toBe(false);
    pp.unmount();

    // Re-mount SwitchTab and click "Đã hiệu chuẩn xong" -> clears remaining k1
    w = mount(SwitchTab, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();
    await w.find('[data-testid="switch-recal-clear-all"]').trigger('click');
    await flushPromises();
    expect(perf.needsCal).toEqual([]);
    expect(w.find('[data-testid="switch-generic-recal"]').exists()).toBe(false);
  });

  it('shows forgotten row after replug (only for stale keys matching first with wrote), supports Áp dụng lại (no catalog, 0 HID) and Bỏ tên', async () => {
    const router = makeRouter();
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const k2 = device.keys[2];
    const k3 = device.keys[3];
    const k4 = device.keys[4];

    // Write SHARED_1 to k0, k1 and k2 so all three have `wrote` + assignment
    const plan = perf.planGenericSwitch([k0.id, k1.id, k2.id], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(true);

    // Simulate replug where board forgot the change on k0 & k1 (back to SHARED_0 = first!),
    // k2 has `wrote` + stale assignment but a DIFFERENT R/c (not first!),
    // k3 is lost (rangeMax = 0), and k4 has first (from R2) + stale assignment but wrote === []
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock2 = device.transport as GenericMockTransport;
    setAllKeysTripleInMock(mock2, device.keys, { id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient });
    const cur2 = await mock2.getPerformance(k2);
    setPerfInMock(mock2, k2, { ...cur2, axisRangeMax: 3777, axisCoefficient: 18777 });
    const cur3 = await mock2.getPerformance(k3);
    setPerfInMock(mock2, k3, { ...cur3, axisRangeMax: 0, axisCoefficient: 0 });
    await waitForAutoWrites(mkbw);
    await perf.load(true);
    perf.updateBoardAssignments({ [k4.id]: SHARED_1.uid });

    w = mount(SwitchTab, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();

    // Exactly ONE check row: only k0, k1 (forgotten). k2 (other stale) and k3 (lost) get NO row!
    const rows = w.findAll('.swp__chk-row');
    expect(rows).toHaveLength(1);
    const keyList = `${device.legend(k0)}, ${device.legend(k1)}`;
    expect(rows[0].text()).toContain(t('swl.forgottenRow', { n: 2, keys: keyList }));

    // "Áp dụng lại" selects k0 & k1 and opens SwitchPicker with SHARED_1 pre-selected (no catalog, 0 HID)
    const start = mock2.frameLog.length;
    const reapplyBtn = rows[0].findAll('button').find((b) => b.text() === t('sw.reapply'))!;
    await reapplyBtn.trigger('click');
    await flushPromises();
    expect(useSelectionStore().ids).toEqual([k0.id, k1.id]);
    expect(body().querySelector('[role="dialog"]')).not.toBeNull();
    expect(tileByUid(SHARED_1.uid).getAttribute('aria-checked')).toBe('true');
    expect(framesSince(mock2, start)).toHaveLength(0);

    // Close picker and click "Bỏ tên" -> clears assignments with 0 HID and removes the row
    footBtn(t('sw.cancel'))!.click();
    await flushPromises();
    const forgetBtn = w.find('.swp__chk-row').findAll('button').find((b) => b.text() === t('swl.forgetBtn'))!;
    await forgetBtn.trigger('click');
    await flushPromises();
    expect(perf.assignments[k0.id]).toBeUndefined();
    expect(perf.assignments[k1.id]).toBeUndefined();
    expect(w.findAll('.swp__chk-row')).toHaveLength(0);
    expect(framesSince(mock2, start)).toHaveLength(0);
    expect(mock).toBeDefined();
  });
});

// ================================================================== 9. Undo/redo toasts & switchDiffers after restore

describe('Undo/redo toasts and compareAfterRestore switchDiffers', () => {
  it('shows no extra toast on ok complete undo, shows undoLeftOut toast on partial undo, and shows refusal/stop toast on failed undo/redo', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const history = useHistoryStore();
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    const plan = perf.planGenericSwitch([k0.id, k1.id], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(true);
    expect(history.undoLabel).toBe(t('swl.historyLabel', { n: 2 }));

    // 1. Complete ok undo -> NO extra toast
    clearToasts();
    history.undo();
    const rOk = await perf.waitForSwitchReplay();
    expect(rOk?.ok).toBe(true);
    expect(useToast().items.value).toHaveLength(0);

    // 2. Redo while writes OFF -> shows refusal toast
    mkbw.writesEnabled = false;
    clearToasts();
    history.redo();
    const rOff = await perf.waitForSwitchReplay();
    expect(rOff?.ok).toBe(false);
    expect(useToast().items.value.at(-1)?.text).toContain(t('swl.whyWritesOff', { name: device.displayName }));

    // 3. Re-enable writes, re-apply, then externally mutate k0 so undo skips k0 -> shows undoLeftOut toast!
    mkbw.writesEnabled = true;
    // Re-apply cleanly since failed redo stayed on history stack or redo again
    const p2 = perf.planGenericSwitch([k0.id, k1.id], {
      origin: 'list',
      rangeUm: SHARED_1.rangeMax,
      coefficient: SHARED_1.coefficient,
      assign: SHARED_1.uid,
    });
    expect((await perf.applyGenericSwitch(p2, { replaced: false })).ok).toBe(true);
    const cur0 = await mock.getPerformance(k0);
    setPerfInMock(mock, k0, { ...cur0, axisRangeMax: 3700, axisCoefficient: 18900 });
    await perf.load(true);

    clearToasts();
    history.undo();
    const rPart = await perf.waitForSwitchReplay();
    expect(rPart?.ok).toBe(true);
    expect(rPart?.leftOut).toEqual([{ id: k0.id, why: 'changed' }]);
    expect(useToast().items.value.at(-1)?.text).toBe(t('swl.op.undoLeftOut', { n: 1 }));
  });

  it('an undo that ends in a stop shows one toast, the one of the stop', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const plan = perf.planGenericSwitch([k0.id], {
      origin: 'list', rangeUm: SHARED_1.rangeMax, coefficient: SHARED_1.coefficient, assign: null,
    });
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(true);
    clearToasts();
    mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x02 ? [...req] : undefined)); // echo, store nothing
    useHistoryStore().undo();
    const res = await perf.waitForSwitchReplay();
    mock.setReplyOverride(undefined);
    expect(res?.ok).toBe(false);
    expect(mkbw.boardStop).not.toBeNull();
    expect(useToast().items.value.map((x) => x.text)).toEqual([mkbw.boardStop!.reason]);
  });

  it('reports switchDiffers separately from sensorDiffers and both when both occur', async () => {
    const { device, mkbw, mock } = await connectGenericReady('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const c0 = `${k0.row},${k0.col}`;
    const c1 = `${k1.row},${k1.col}`;
    const baseline = mkbw.getBaseline(0)!;

    // Unit checks on compareAfterRestore
    const src: RestoreProfileData = normalizeBackupSource(baseline);
    const baseP0 = src.perf.get(c0)!;
    const baseP1 = src.perf.get(c1)!;

    // Only R/c differs -> switchDiffers: 1, sensorDiffers: false
    const onlySwitch = normalizeBackupSource(baseline);
    (onlySwitch.perf as Map<string, Performance>).set(c0, { ...baseP0, axisRangeMax: 3550, axisCoefficient: 19550 });
    expect(compareAfterRestore(src, onlySwitch, onlySwitch)).toEqual({
      differs: 0, axisDiffers: false, sensorDiffers: false, switchDiffers: 1,
    });

    // Only calibrate differs -> switchDiffers: 0, sensorDiffers: true
    const onlyCal = normalizeBackupSource(baseline);
    (onlyCal.perf as Map<string, Performance>).set(c0, { ...baseP0, calibrate: baseP0.calibrate ^ 1 });
    expect(compareAfterRestore(src, onlyCal, onlyCal)).toEqual({
      differs: 0, axisDiffers: false, sensorDiffers: true, switchDiffers: 0,
    });

    // Both occur -> switchDiffers: 1, sensorDiffers: true
    const both = normalizeBackupSource(baseline);
    (both.perf as Map<string, Performance>).set(c0, { ...baseP0, axisRangeMax: 3550, axisCoefficient: 19550 });
    (both.perf as Map<string, Performance>).set(c1, { ...baseP1, calibrate: baseP1.calibrate ^ 1 });
    expect(compareAfterRestore(src, both, both)).toEqual({
      differs: 0, axisDiffers: false, sensorDiffers: true, switchDiffers: 1,
    });

    // End-to-end restoreFromBaseline message includes switchDiffers AND sensorDiffers when both occur
    const orig0 = await mock.getPerformance(k0);
    const orig1 = await mock.getPerformance(k1);
    setPerfInMock(mock, k0, { ...orig0, normalPress: 1.5, normalRelease: 1.5, axisRangeMax: 3550, axisCoefficient: 19550 });
    setPerfInMock(mock, k1, { ...orig1, calibrate: orig1.calibrate ^ 1 });
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain(t('mkbw.restore.switchDiffers', { k: 1 }));
    expect(res.message).toContain(t('mkbw.restore.sensorDiffers'));
  });
});

// ================================================================== 10. AE64 invariance & i18n checks

describe('AE64 invariance and SWL-2d i18n completeness', () => {
  it('leaves AE64 Max picker, card, and tab unchanged and never instantiates mkbw store', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = makeRouter();
    const device = useDeviceStore();
    await device.connectDemo('max');
    expect(device.transport).toBeInstanceOf(MockTransport);
    const perf = usePerformanceStore();
    await perf.load();
    const sel = useSelectionStore();
    sel.selectMany([device.keys[0].id]);

    w = mount(SwitchTab, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();

    // No generic return button, recal strip, or forgotten row; mkbw store NEVER created!
    expect(w.find('[data-testid="switch-return-btn"]').exists()).toBe(false);
    expect(w.find('[data-testid="switch-generic-recal"]').exists()).toBe(false);
    expect(w.findAll('.swp__chk-row')).toHaveLength(0);
    expect(w.findAll('.swc__foot button')[0].text()).toBe(t('sw.change'));

    (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    expect(body().querySelector('.swp__for')?.textContent).toContain(t('sw.forBoard'));
    expect(body().querySelector('[data-testid="apply-disabled-why"]')).toBeNull();
    expect('mkbw' in pinia.state.value).toBe(false);
  });

  it('has every new SWL-2d key in vi, en, and zh, uses every one in src/, and removes swl.whyLater everywhere', () => {
    const NEW_KEYS = [
      'swl.whyWritesOff',
      'swl.whyBlocked',
      'swl.whyNotRecognised',
      'swl.whyRecordUnreadable',
      'swl.whyBusy',
      'swl.whyRange',
      'swl.whyNoKeys',
      'swl.deeper',
      'swl.leftOut.unread',
      'swl.leftOut.badTriple',
      'swl.leftOut.mode',
      'swl.leftOut.same',
      'swl.leftOut.range',
      'swl.leftOut.idChanged',
      'swl.leftOut.noFirst',
      'swl.profileNote',
      'swl.firstKeyNote',
      'swl.noSerialNote',
      'swl.downloadBackup',
      'swl.noSerialAllUnknown',
      'swl.askTitle',
      'swl.askBody',
      'swl.askNo',
      'swl.op.running',
      'swl.op.ok',
      'swl.op.replugHint',
      'swl.op.noneSaved',
      'swl.op.partSaved',
      'swl.op.changed',
      'swl.op.profileChanged',
      'swl.op.notConnected',
      'swl.op.flushFailed',
      'swl.op.storageFailed',
      'swl.op.armRefused',
      'swl.op.stopped',
      'swl.op.stoppedAfter',
      'swl.op.undoLeftOut',
      'swl.historyLabel',
      'swl.ret.btn',
      'swl.ret.intro',
      'swl.ret.fromProfile',
      'swl.ret.askTitle',
      'swl.ret.askYes',
      'swl.ret.ok',
      'swl.recalStatus',
      'swl.recalDone',
      'swl.recalDoneSel',
      'swl.forgottenRow',
      'swl.forgetBtn',
      'mkbw.refusal.switching',
      'mkbw.restore.switchDiffers',
    ] as const;

    const placeholdersOf = (s: string) => [...new Set([...s.matchAll(/\{(\w+)(?:\|[^}]*)?\}/g)].map((m) => m[1]))].sort();

    // Collect all source code text outside src/i18n/
    const srcRoot = path.resolve('src');
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
        const full = path.join(dir, d.name);
        return d.isDirectory() ? walk(full) : [full];
      });
    const allSrcFiles = walk(srcRoot);
    const nonI18nSrc = allSrcFiles
      .filter((f) => !/[\\/]i18n[\\/]/.test(f))
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    const allSrc = allSrcFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

    // swl.whyLater deleted from all 3 locales and all src/
    expect('swl.whyLater' in viMessages).toBe(false);
    expect('swl.whyLater' in enMessages).toBe(false);
    expect('swl.whyLater' in zhMessages).toBe(false);
    expect(allSrc).not.toContain('swl.whyLater');

    for (const key of NEW_KEYS) {
      const v = viMessages[key];
      const e = enMessages[key];
      const z = zhMessages[key];
      expect(typeof v === 'string' && v.length > 0, `vi missing ${key}`).toBe(true);
      expect(typeof e === 'string' && e.length > 0, `en missing ${key}`).toBe(true);
      expect(typeof z === 'string' && z.length > 0, `zh missing ${key}`).toBe(true);
      expect(placeholdersOf(e), `en placeholders ${key}`).toEqual(placeholdersOf(v));
      expect(placeholdersOf(z), `zh placeholders ${key}`).toEqual(placeholdersOf(v));
      // Used in non-i18n src/ (either literal key or swl.leftOut.${why} template)
      const used = nonI18nSrc.includes(`'${key}'`)
        || (key.startsWith('swl.leftOut.') && nonI18nSrc.includes('`swl.leftOut.${'));
      expect(used, `${key} unused in src/`).toBe(true);
    }

    // FormatMessage sanity check on historyLabel
    expect(formatMessage({ key: 'swl.historyLabel', params: { n: 3 } })).toBe(t('swl.historyLabel', { n: 3 }));
  });
});
