// MKB-W step 3b — gap tests: R3 (DeviceCard & OverviewPage cardSub/cardSubOn + lazy store)
// and G-3B-5..8 (ProfileSelect B18, ProfilesPage B19, LightingPage palette B28 & ledPage B29).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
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

import DeviceCard from '../src/components/shell/DeviceCard.vue';
import ProfileSelect from '../src/components/shell/ProfileSelect.vue';
import OverviewPage from '../src/pages/OverviewPage.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import LightingPage from '../src/pages/LightingPage.vue';
import ProfileCard from '../src/components/profiles/ProfileCard.vue';
import ColorPicker from '../src/components/ui/ColorPicker.vue';
import Popover from '../src/components/ui/Popover.vue';
import Slider from '../src/components/ui/Slider.vue';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { isMkbwUiShown } from '../src/lib/mkbwUi';
import type { GenericMockName, GenericMockOptions } from '../src/protocol';
import type { WriteKind } from '../src/protocol/genericWrite';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useLightingStore } from '../src/stores/lighting';
import { useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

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

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function makeRouter(): Router {
  return createRouter({ history: createMemoryHistory(), routes });
}

async function mountComp(comp: object, path = '/overview'): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(path);
  await router.isReady();
  const w = mount(comp as never, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return { w, router };
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = { latencyMs: 0 }) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  await waitForAutoWrites(mkbw);
  clearToasts();
  return { device, mkbw };
}

function spyFailWriteKind(device: ReturnType<typeof useDeviceStore>, blocked: WriteKind): void {
  const origCanWrite = device.canWrite;
  vi.spyOn(device, 'canWrite').mockImplementation((k: WriteKind) => (k === blocked ? false : origCanWrite(k)));
}

beforeEach(() => {
  mockDenylist.length = 0;
  installLocks();
  restorePoll = pauseProfilePoll();
  clearToasts();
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
  mockDenylist.length = 0;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ================================================================== PART R3 (G-3B-R3)

describe('G-3B-R3: DeviceCard & OverviewPage cardSub / cardSubOn + lazy mkbw store', () => {
  it('g60 switches between cardSub and cardSubOn across writes off -> on -> off in vi and en', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as unknown as { getLayoutStyle: (row: number) => Promise<unknown>; endGenericWrites: () => void };
    const origLayout = mock.getLayoutStyle.bind(mock);
    let releaseRead!: () => void;
    const readGate = new Promise<void>((r) => { releaseRead = r; });
    let held = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (!held) {
        held = true;
        await readGate;
      }
      return origLayout(row);
    });
    const board = device.info!.boardIdHex.toUpperCase();
    const fw = device.info!.firmware;

    const { w: card } = await mountComp(DeviceCard, '/overview');
    const { w: ov } = await mountComp(OverviewPage, '/overview');
    await vi.waitFor(() => {
      expect(usePerformanceStore().loading).toBe(false);
      expect(useSettingsStore().loading).toBe(false);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const assertText = async (key: 'mkb.name.cardSub' | 'mkb.name.cardSubOn') => {
      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        await nextTick();
        const expected = t(key, { board, fw });
        expect(card.get('[data-testid="device-card-generic-sub"]').text()).toBe(expected);
        expect(ov.get('.ovh__meta').text()).toBe(expected);
      }
      setLocale('vi');
      await nextTick();
    };

    // Writes off -> cardSub
    await assertText('mkb.name.cardSub');

    // Writes on (after auto-on backup read finishes) -> cardSubOn
    const mkbw = useMkbwStore();
    releaseRead();
    await waitForAutoWrites(mkbw);
    await nextTick();
    await assertText('mkb.name.cardSubOn');

    // Writes off again (session stop) -> back to cardSub
    mock.endGenericWrites();
    mkbw.writesEnabled = false;
    mkbw.sessionStop = { at: new Date().toISOString(), kind: 'timeout', reason: 'test stop' };
    await nextTick();
    await assertText('mkb.name.cardSub');
  });

  it('AE64 demo never creates mkbw store and keeps DeviceCard & Overview text unchanged', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');

    const { w: card } = await mountComp(DeviceCard, '/overview');
    const { w: ov } = await mountComp(OverviewPage, '/overview');
    await vi.waitFor(() => {
      expect(usePerformanceStore().loading).toBe(false);
      expect(useSettingsStore().loading).toBe(false);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    expect('mkbw' in pinia.state.value).toBe(false);
    expect(card.find('[data-testid="device-card-generic-sub"]').exists()).toBe(false);
    expect(card.get('.dc__status').text()).toContain(t('device.demo'));
    expect(card.get('.dc__meta').text()).toContain(device.info!.firmware);
    expect(card.get('.dc__meta').text()).toContain(device.info!.boardIdHex.toUpperCase());

    const meta = ov.get('.ovh__meta').text();
    expect(meta).toContain(t('device.demo'));
    expect(meta).toContain(t('device.firmware'));
    expect(meta).toContain(device.info!.firmware);
  });

  it('denylisted board (production) keeps cardSub on DeviceCard and OverviewPage in vi and en', async () => {
    mockDenylist.push({ all: true, reason: 'testKill', since: '0.3.2' });
    vi.stubEnv('MODE', 'production');

    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    expect(isMkbwUiShown(device)).toBe(true);
    expect('mkbw' in pinia.state.value).toBe(false);
    const board = device.info!.boardIdHex.toUpperCase();
    const fw = device.info!.firmware;

    const { w: card } = await mountComp(DeviceCard, '/overview');
    const { w: ov } = await mountComp(OverviewPage, '/overview');
    await vi.waitFor(() => {
      expect(usePerformanceStore().loading).toBe(false);
      expect(useSettingsStore().loading).toBe(false);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await nextTick();
      const expected = t('mkb.name.cardSub', { board, fw });
      expect(card.get('[data-testid="device-card-generic-sub"]').text()).toBe(expected);
      expect(ov.get('.ovh__meta').text()).toBe(expected);
    }
  });
});

// ================================================================== G-3B-5 (mutant B18)

describe('G-3B-5 (B18): ProfileSelect blocks keyboard Enter switch when profileSelect cannot write', () => {
  it('opens when profile names are writable, moves focus with ArrowDown, and Enter does not call switchProfile or close the list', async () => {
    const { device, mkbw } = await connectAndEnable('g60');
    expect(mkbw.canWriteProfileName(0)).toBe(true);
    spyFailWriteKind(device, 'profileSelect');
    const switchSpy = vi.spyOn(device, 'switchProfile');

    const { w } = await mountComp(ProfileSelect, '/profiles');
    const trigger = w.get('button.ps__trigger');
    expect((trigger.element as HTMLButtonElement).disabled).toBe(false);

    // Open via trigger keyboard ArrowDown (focuses active row 0)
    await trigger.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(w.find('.ps__pop').exists()).toBe(true);

    const rows = w.findAll('[role="option"]');
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[1].attributes('aria-disabled')).toBe('true');

    // ArrowDown from row 0 -> row 1, then press Enter on row 1
    await rows[0].trigger('keydown', { key: 'ArrowDown' });
    await nextTick();
    expect(document.activeElement).toBe(rows[1].element);

    await rows[1].trigger('keydown', { key: 'Enter' });
    await flushPromises();

    expect(switchSpy).not.toHaveBeenCalled();
    expect(w.find('.ps__pop').exists()).toBe(true);
    expect(trigger.attributes('aria-expanded')).toBe('true');
  });
});

// ================================================================== G-3B-6 (mutant B19)

describe('G-3B-6 (B19): ProfilesPage blocks switch event when profileSelect cannot write', () => {
  it('direct ProfileCard use emit for profile 2 does not call device.switchProfile', async () => {
    const { device, mkbw } = await connectAndEnable('g60');
    expect(mkbw.canWriteProfileName(0)).toBe(true);
    spyFailWriteKind(device, 'profileSelect');
    const switchSpy = vi.spyOn(device, 'switchProfile');

    const { w } = await mountComp(ProfilesPage, '/profiles');
    const perf = usePerformanceStore();
    await vi.waitFor(() => {
      expect(perf.loading).toBe(false);
      expect(perf.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const cards = w.findAllComponents(ProfileCard);
    expect(cards.length).toBeGreaterThanOrEqual(2);
    expect(cards[1].props('canSwitch')).toBe(false);
    expect(cards[1].props('busy')).toBe(false);

    cards[1].vm.$emit('use');
    await flushPromises();

    expect(switchSpy).not.toHaveBeenCalled();
  });
});

/** The page's own popovers, without the selection bar's key groups one. */
function pagePopovers(w: VueWrapper) {
  return w.findAllComponents(Popover).filter((p) => p.props('title') !== t('sel.ownTitle'));
}

// ================================================================== G-3B-7 (mutant B28)

describe('G-3B-7 (B28): LightingPage gates palette editing on palette, not lightBase', () => {
  it('with lightBase writable and palette failed, base controls stay enabled while palette edit button and palette ColorPicker are disabled', async () => {
    const { device } = await connectAndEnable('g60');
    spyFailWriteKind(device, 'palette');

    const { w } = await mountComp(LightingPage, '/lighting');
    const lighting = useLightingStore();
    await vi.waitFor(() => {
      expect(lighting.loading).toBe(false);
      expect(lighting.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    // Base controls (power, effects, tuning sliders) remain enabled
    const powerOpts = w.findAll('.wb__group .seg__opt');
    expect(powerOpts.length).toBeGreaterThan(0);
    expect(powerOpts.every((b) => !(b.element as HTMLButtonElement).disabled)).toBe(true);
    expect((w.get('.col--fx fieldset').element as HTMLFieldSetElement).disabled).toBe(false);
    expect((w.get('.col--tune fieldset').element as HTMLFieldSetElement).disabled).toBe(false);
    for (const sl of w.findAllComponents(Slider)) {
      expect(sl.props('disabled')).toBe(false);
    }

    // Select palette slot 1 (writes lightBase.paletteIndex) so the palette colour edit button renders
    await w.findAll('.palette-swatch')[1].trigger('click');
    await useSyncStore().flush();
    await flushPromises();

    // Palette edit button is disabled and clicking it does not open the popover
    const palEditBtn = w.get('.pal__edit');
    expect((palEditBtn.element as HTMLButtonElement).disabled).toBe(true);
    await palEditBtn.trigger('click');
    await flushPromises();
    expect(document.body.querySelector('.pop')).toBeNull();

    // Even if the palette popover is opened, its ColorPicker is disabled and commit writes nothing
    const applyPalSpy = vi.spyOn(lighting, 'applyPaletteColor');
    const popovers = pagePopovers(w);
    popovers[0].vm.$emit('update:open', true);
    await flushPromises();

    const picker = w.findComponent(ColorPicker);
    expect(picker.exists()).toBe(true);
    expect(picker.props('disabled')).toBe(true);
    picker.vm.$emit('commit', '#ff0000');
    await flushPromises();
    expect(applyPalSpy).not.toHaveBeenCalled();
  });
});

// ================================================================== G-3B-8 (mutant B29)

describe('G-3B-8 (B29): LightingPage gates per-key LED controls on ledPage, not lightBase', () => {
  it('with lightBase writable and ledPage failed via canWrite, per-key LED fieldset and ColorPicker are disabled while base controls stay enabled', async () => {
    const { device } = await connectAndEnable('g60');
    spyFailWriteKind(device, 'ledPage');

    const { w } = await mountComp(LightingPage, '/lighting');
    const lighting = useLightingStore();
    await vi.waitFor(() => {
      expect(lighting.loading).toBe(false);
      expect(lighting.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    // Base controls enabled
    expect((w.get('.col--fx fieldset').element as HTMLFieldSetElement).disabled).toBe(false);
    expect((w.get('.col--tune fieldset').element as HTMLFieldSetElement).disabled).toBe(false);
    for (const sl of w.findAllComponents(Slider)) {
      expect(sl.props('disabled')).toBe(false);
    }

    // Per-key LED fieldset disabled
    expect((w.get('.col--own fieldset').element as HTMLFieldSetElement).disabled).toBe(true);

    // Per-key LED ColorPicker inside its Popover is disabled
    const popovers = pagePopovers(w);
    popovers[1].vm.$emit('update:open', true);
    await flushPromises();
    const picker = w.findComponent(ColorPicker);
    expect(picker.exists()).toBe(true);
    expect(picker.props('disabled')).toBe(true);
  });

  it('with g60 missing 05 03 00 00 (real ledPage feature check fail), per-key LED fieldset and ColorPicker are disabled while base controls stay enabled', async () => {
    const { mkbw } = await connectAndEnable('g60', { quirks: { missing: '05 03 00 00' } });
    expect(mkbw.featureChecks.lightBase.ok).toBe(true);
    expect(mkbw.featureChecks.ledPage.ok).toBe(false);

    const { w } = await mountComp(LightingPage, '/lighting');
    const lighting = useLightingStore();
    await vi.waitFor(() => {
      expect(lighting.loading).toBe(false);
      expect(lighting.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    expect((w.get('.col--fx fieldset').element as HTMLFieldSetElement).disabled).toBe(false);
    expect((w.get('.col--tune fieldset').element as HTMLFieldSetElement).disabled).toBe(false);
    expect((w.get('.col--own fieldset').element as HTMLFieldSetElement).disabled).toBe(true);

    const popovers = pagePopovers(w);
    popovers[1].vm.$emit('update:open', true);
    await flushPromises();
    const picker = w.findComponent(ColorPicker);
    expect(picker.exists()).toBe(true);
    expect(picker.props('disabled')).toBe(true);
  });
});
