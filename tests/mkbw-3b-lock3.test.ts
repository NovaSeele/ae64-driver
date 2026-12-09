// MKB-W step 3b-B — RG4 Lock 3 alone across all 6 write mocks (g60, g75, godd, gtwin, g12, gmax)
// covering all pages in Worker 3b-B's lane plus ProfileSelect.
// Lock 1 (`canSendGenericWrite`) and Lock 2 (`frameOptions().allow`) are stubbed open so Lock 3 (the UI)
// is tested in isolation; every outgoing write frame is verified against real `checkGenericWrite === null`.
// Kills MW4-6, MW3-5, MW3-6, MW3-9, MW3-10 (UI).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import TravelTab from '../src/components/performance/TravelTab.vue';
import AdvancedTab from '../src/components/advanced/AdvancedTab.vue';
import DksEditor from '../src/components/advanced/DksEditor.vue';
import OutputPicker from '../src/components/advanced/OutputPicker.vue';
import KeymapPage from '../src/pages/KeymapPage.vue';
import LightingPage from '../src/pages/LightingPage.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import ProfileSelect from '../src/components/shell/ProfileSelect.vue';
import MacroPage from '../src/pages/MacroPage.vue';
import NumberField from '../src/components/ui/NumberField.vue';
import Slider from '../src/components/ui/Slider.vue';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { GenericMockTransport } from '../src/protocol';
import type { CheckFrameOptions } from '../src/protocol';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import type { WriteMockName } from '../src/protocol/mockGeneric';
import { isWriteCommand } from '../src/protocol/safety';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useAdvancedStore } from '../src/stores/advanced';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { useSelectionStore } from '../src/stores/selection';
import { useHistoryStore } from '../src/stores/history';
import { useSyncStore } from '../src/stores/sync';
import { useMkbwStore } from '../src/stores/mkbw';
import { useToast } from '../src/components/ui/toast';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

vi.setConfig({ testTimeout: 30000 });

let pinia: Pinia;
let restorePoll: (() => void) | null = null;
const mounted: VueWrapper[] = [];

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function makeRouter(): Router {
  return createRouter({ history: createMemoryHistory(), routes });
}

async function mountComp(comp: object, routePath = '/performance'): Promise<VueWrapper> {
  const router = makeRouter();
  await router.push(routePath);
  await router.isReady();
  const wrapper = mount(comp as never, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

function installLock3Spy(mock: GenericMockTransport) {
  const m = mock as unknown as {
    canSendGenericWrite: (p: readonly number[]) => boolean;
    frameOptions: () => CheckFrameOptions | undefined;
    exchange: (f: Uint8Array, ms?: number) => Promise<Uint8Array>;
  };
  const origFrameOpts = m.frameOptions.bind(mock);
  const origExchange = m.exchange.bind(mock);
  const writeChecks: { frame: number[]; why: string | null }[] = [];
  const sentWrites: number[][] = [];

  vi.spyOn(m, 'canSendGenericWrite').mockReturnValue(true);
  vi.spyOn(m, 'frameOptions').mockImplementation(() => {
    const real = origFrameOpts();
    return {
      rows: 'generic',
      allow: (payload: readonly number[]) => {
        const why = real?.allow ? real.allow(payload) : null;
        if (isWriteCommand(payload)) writeChecks.push({ frame: Array.from(payload), why });
        return null; // Stub Lock 2 open: Lock 3 alone must prevent illegal writes
      },
    };
  });
  vi.spyOn(m, 'exchange').mockImplementation((f: Uint8Array, ms?: number) => {
    const arr = Array.from(f);
    if (isWriteCommand(arr)) sentWrites.push(arr);
    return origExchange(f, ms);
  });

  return {
    writeChecks,
    sentWrites,
    clear() {
      writeChecks.length = 0;
      sentWrites.length = 0;
    },
  };
}

/** Query enabled write controls on each page in our lane (excluding pure view/nav/selection/tab controls). */
async function assertZeroEnabledWriteControls(mockName: WriteMockName, spy: ReturnType<typeof installLock3Spy>) {
  const device = useDeviceStore();
  const perf = usePerformanceStore();
  const adv = useAdvancedStore();
  const keymap = useKeymapStore();
  const lighting = useLightingStore();
  const sync = useSyncStore();

  // 1. TravelTab
  useSelectionStore().select(0, 'replace');
  const wTravel = await mountComp(TravelTab, '/performance');
  await vi.waitFor(() => { expect(perf.loading).toBe(false); expect(perf.values[0]).toBeDefined(); }, { timeout: 10000, interval: 5 });
  await flushPromises();
  const travelWriteControls = [
    ...wTravel.findAll('.grid input:not(:disabled)'),
    ...wTravel.findAll('.grid button:not(:disabled)'),
    ...wTravel.findAll('.saved button:not(:disabled)'),
  ];
  expect(travelWriteControls, `${mockName} TravelTab enabled write controls`).toHaveLength(0);
  // Attempt clicking a preset anyway
  const presetBtn = wTravel.find('.preset');
  if (presetBtn.exists()) await presetBtn.trigger('click');
  wTravel.unmount();
  mounted.pop();

  // 2. AdvancedTab
  const wAdv = await mountComp(AdvancedTab, '/performance?tab=advanced');
  await vi.waitFor(() => { expect(adv.loading).toBe(false); expect(adv.loadedProfile).toBe(device.activeProfile); }, { timeout: 10000, interval: 5 });
  await flushPromises();
  expect(wAdv.findAll('.types button:not(:disabled)'), `${mockName} AdvancedTab types`).toHaveLength(0);
  expect(wAdv.findAll('.addkey button:not(:disabled)'), `${mockName} AdvancedTab addkey`).toHaveLength(0);
  expect(wAdv.findAll('.item button:not(:disabled)'), `${mockName} AdvancedTab item buttons`).toHaveLength(0);
  wAdv.unmount();
  mounted.pop();

  // 3. KeymapPage
  useSelectionStore().select(0, 'replace');
  const wKeymap = await mountComp(KeymapPage, '/keymap');
  await vi.waitFor(() => { expect(keymap.loading).toBe(false); expect(keymap.loadedProfile).toBe(device.activeProfile); }, { timeout: 10000, interval: 5 });
  await flushPromises();
  expect((wKeymap.find('.kaside__restore').element as HTMLButtonElement).disabled, `${mockName} Keymap restore`).toBe(true);
  expect((wKeymap.find('fieldset.km-fieldset').element as HTMLFieldSetElement).disabled, `${mockName} Keymap fieldset`).toBe(true);
  const kmQuickEnabled = wKeymap.findAll('.km-quick button:not(:disabled)');
  expect(kmQuickEnabled, `${mockName} Keymap quick buttons`).toHaveLength(0);
  await wKeymap.find('.kaside__restore').trigger('click');
  wKeymap.unmount();
  mounted.pop();

  // 4. LightingPage
  const wLight = await mountComp(LightingPage, '/lighting');
  await vi.waitFor(() => { expect(lighting.loading).toBe(false); expect(lighting.loadedProfile).toBe(device.activeProfile); }, { timeout: 10000, interval: 5 });
  await flushPromises();
  const powerEnabled = wLight.findAll('.wb__group .seg__opt:not(:disabled)');
  expect(powerEnabled, `${mockName} Lighting power`).toHaveLength(0);
  const dockFieldsets = wLight.findAll('.dock fieldset');
  for (const fs of dockFieldsets) {
    expect((fs.element as HTMLFieldSetElement).disabled, `${mockName} Lighting fieldset`).toBe(true);
  }
  const lightSliders = wLight.findAllComponents(Slider);
  for (const sl of lightSliders) {
    expect(sl.props('disabled'), `${mockName} Lighting slider`).toBe(true);
  }
  wLight.unmount();
  mounted.pop();

  // 5. ProfilesPage
  const wProfiles = await mountComp(ProfilesPage, '/profiles');
  await flushPromises();
  const pfUseEnabled = wProfiles.findAll('.pfc__foot button:not(:disabled)');
  const pfRenameEnabled = wProfiles.findAll('.pfc__top .ibtn:not(:disabled)');
  expect(pfUseEnabled, `${mockName} ProfilesPage Use buttons`).toHaveLength(0);
  expect(pfRenameEnabled, `${mockName} ProfilesPage rename buttons`).toHaveLength(0);
  wProfiles.unmount();
  mounted.pop();

  // 6. ProfileSelect
  const wPs = await mountComp(ProfileSelect, '/profiles');
  expect((wPs.find('button.ps__trigger').element as HTMLButtonElement).disabled, `${mockName} ProfileSelect trigger`).toBe(true);
  await wPs.find('button.ps__trigger').trigger('click');
  expect(wPs.find('.ps__pop').exists(), `${mockName} ProfileSelect popover`).toBe(false);
  wPs.unmount();
  mounted.pop();

  // 7. MacroPage
  const wMacro = await mountComp(MacroPage, '/macro');
  expect(wMacro.findAll('button:not(:disabled)'), `${mockName} MacroPage buttons`).toHaveLength(0);
  wMacro.unmount();
  mounted.pop();

  await sync.flush().catch(() => undefined);
  await flushPromises();
  expect(spy.sentWrites, `${mockName} sent 0 write frames`).toHaveLength(0);
}

beforeEach(() => {
  installLocks();
  restorePoll = pauseProfilePoll();
  clearToasts();
  pinia = createPinia();
  setActivePinia(pinia);
  setLocale('vi');
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  clearToasts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ------------------------------------------------------------------ (a) Writes off across all 6 write mocks

describe('RG4 Lock 3 (a): writes off — 0 enabled write controls and 0 write frames (kills MW4-6)', () => {
  it.each(WRITE_MOCK_NAMES)('%s: all pages have 0 enabled write controls and emit 0 write frames', async (mockName) => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock(mockName, { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    (device.transport as GenericMockTransport).endGenericWrites();
    mkbw.writesEnabled = false;
    mkbw.sessionStop = { at: '2026-12-09T00:00:00.000Z', kind: 'timeout', reason: 'test stop' };
    const spy = installLock3Spy(device.transport as GenericMockTransport);
    await assertZeroEnabledWriteControls(mockName, spy);
  });
});

// ------------------------------------------------------------------ (b) Writes on with extreme inputs across all 6 write mocks

describe('RG4 Lock 3 (b): writes on with extreme inputs — every recorded write frame passes checkGenericWrite === null', () => {
  it.each(WRITE_MOCK_NAMES)('%s: extreme UI inputs stay within generic limits (kills MW3-5, MW3-6, MW3-9, MW3-10)', async (mockName) => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock(mockName, { latencyMs: 0 });
    const spy = installLock3Spy(device.transport as GenericMockTransport);

    await waitForAutoWrites(mkbw);
    spy.clear();

    if (mockName === 'godd') {
      // godd has 6 profiles -> all profile-tagged pages stay completely locked even with writes enabled
      await assertZeroEnabledWriteControls(mockName, spy);
      return;
    }

    // 1. TravelTab: extreme high (9.999) and low (0.001) actuation -> clamped to [minMm >= 0.1, min(rangeMax, 4.0)]
    useSelectionStore().select(0, 'replace');
    const wTravel = await mountComp(TravelTab, '/performance');
    const perf = usePerformanceStore();
    await vi.waitFor(() => { expect(perf.loading).toBe(false); expect(perf.values[0]).toBeDefined(); }, { timeout: 10000, interval: 5 });
    await flushPromises();
    const actNf = wTravel.findAllComponents(NumberField)[0];
    const actInput = actNf.find('input');
    await actInput.setValue('9.999');
    await actInput.trigger('keydown', { key: 'Enter' });
    await sync.flush();
    await flushPromises();
    await actInput.setValue('0.001');
    await actInput.trigger('keydown', { key: 'Enter' });
    await sync.flush();
    await flushPromises();
    wTravel.unmount();
    mounted.pop();

    // 2. KeymapPage: unseen code disabled (0 frames), valid HID code 'A' (0x04) writes cleanly
    useSelectionStore().select(0, 'replace');
    const wKeymap = await mountComp(KeymapPage, '/keymap');
    const keymap = useKeymapStore();
    await vi.waitFor(() => { expect(keymap.loading).toBe(false); expect(keymap.loadedProfile).toBe(0); }, { timeout: 10000, interval: 5 });
    await flushPromises();
    const search = wKeymap.find('.kp__search input');
    await search.setValue('20ea'); // unseen media code (Vol -)
    await flushPromises();
    const unseenBtn = wKeymap.findAll('.kp__key').find((b) => (b.attributes('title') ?? '').includes('0x20EA'));
    expect(unseenBtn).toBeDefined();
    expect((unseenBtn!.element as HTMLButtonElement).disabled).toBe(true);
    await search.setValue('');
    await flushPromises();
    const btnB = wKeymap.findAll('.kp__key').find((b) => b.find('.kp__label').text() === 'B')!;
    await btnB.trigger('click');
    await sync.flush();
    await flushPromises();
    wKeymap.unmount();
    mounted.pop();

    // 3. LightingPage: extreme brightness 101 and -5 -> clamped to [0, 100]
    const wLight = await mountComp(LightingPage, '/lighting');
    const lighting = useLightingStore();
    await vi.waitFor(() => { expect(lighting.loading).toBe(false); expect(lighting.loadedProfile).toBe(0); }, { timeout: 10000, interval: 5 });
    await flushPromises();
    const brightSlider = wLight.findAllComponents(Slider)[0];
    brightSlider.vm.$emit('commit', 101);
    await sync.flush();
    await flushPromises();
    brightSlider.vm.$emit('commit', -5);
    await sync.flush();
    await flushPromises();
    wLight.unmount();
    mounted.pop();

    // 4. ProfilesPage: 40+ byte UTF-8 profile name -> truncated <= 32 UTF-8 bytes
    const wProfiles = await mountComp(ProfilesPage, '/profiles');
    await flushPromises();
    await wProfiles.findAll('.pfc')[0].find('.pfc__top .ibtn').trigger('click');
    await flushPromises();
    const nameInput = wProfiles.find('.pfc__input');
    const longUtf8 = 'Á'.repeat(25); // 50 bytes UTF-8
    (nameInput.element as HTMLInputElement).value = longUtf8;
    nameInput.element.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await flushPromises();
    await wProfiles.find('.pfc__btns button:last-child').trigger('click');
    await flushPromises();
    wProfiles.unmount();
    mounted.pop();

    // 5. AdvancedTab DKS: extreme P2·R2 threshold 3.9 -> clamped to dksLimit
    useSelectionStore().select(1, 'replace');
    const wAdv = await mountComp(AdvancedTab, '/performance?tab=advanced');
    const adv = useAdvancedStore();
    await vi.waitFor(() => { expect(adv.loading).toBe(false); expect(adv.loadedProfile).toBe(0); }, { timeout: 10000, interval: 5 });
    await flushPromises();
    await wAdv.find('.type[data-type="DKS"]').trigger('click');
    await flushPromises();
    const dksEd = wAdv.findComponent(DksEditor);
    // Pick 'A' for row 1 (OutputPicker is inside a teleported Dialog, so query via findComponent)
    await dksEd.find('.os').trigger('click');
    await flushPromises();
    const op = wAdv.findComponent(OutputPicker);
    const pickA = op.findAll('.op__key').find((b) => b.find('.op__label').text() === 'A')!;
    await pickA.trigger('click');
    await flushPromises();
    // Drive P2·R2 threshold to 3.9
    const p2Nf = dksEd.findAllComponents(NumberField)[1];
    const p2Input = p2Nf.find('input');
    await p2Input.setValue('3.9');
    await p2Input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    await wAdv.find('.ed__foot button:last-child').trigger('click');
    await flushPromises();
    wAdv.unmount();
    mounted.pop();

    // Every single recorded write frame must have been valid under checkGenericWrite === null!
    expect(spy.sentWrites.length, `${mockName} expected real write frames`).toBeGreaterThan(0);
    expect(spy.writeChecks.length, `${mockName} expected write checks`).toBeGreaterThan(0);
    const failures = spy.writeChecks.filter((c) => c.why !== null);
    expect(failures, `${mockName} Lock 2 would have rejected: ${JSON.stringify(failures)}`).toEqual([]);
  });
});

// ------------------------------------------------------------------ (c) Board stop across writable mocks

describe('RG4 Lock 3 (c): board stop — 0 enabled write controls and locked history undo/redo (kills MW4-6)', () => {
  const WRITABLE_MOCKS = WRITE_MOCK_NAMES.filter((n) => n !== 'godd');

  it.each(WRITABLE_MOCKS)('%s: after board stop, 0 enabled write controls across all pages and undo/redo send 0 write frames', async (mockName) => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    const history = useHistoryStore();
    const perf = usePerformanceStore();

    await device.connectGenericMock(mockName, { latencyMs: 0, quirks: { mismatchOn: '04 02' } });
    await waitForAutoWrites(mkbw);

    // Load Travel and trigger a real mismatched write -> sets board stop
    await perf.load();
    perf.apply([0], () => ({ normalPress: 1.5, rtFirstTouch: 1.5 }), 'Test');
    await sync.flush().catch(() => undefined);
    await flushPromises();
    expect(mkbw.boardStop).not.toBeNull();

    // Now install Lock 3 spy (stubbing Lock 1 & Lock 2 open!)
    const spy = installLock3Spy(device.transport as GenericMockTransport);
    clearToasts();

    await assertZeroEnabledWriteControls(mockName, spy);

    // Undo and redo send 0 write frames and emit mkbw.history.locked
    history.push({ label: 'noop', undo: () => { perf.apply([0], () => ({ normalPress: 1.6, rtFirstTouch: 1.6 }), 'u'); }, redo: () => { perf.apply([0], () => ({ normalPress: 1.7, rtFirstTouch: 1.7 }), 'r'); } });
    history.undo();
    history.redo();
    await sync.flush().catch(() => undefined);
    await flushPromises();

    expect(spy.sentWrites).toHaveLength(0);
    expect(useToast().items.value.some((x) => x.text === t('mkbw.history.locked'))).toBe(true);
  });
});
