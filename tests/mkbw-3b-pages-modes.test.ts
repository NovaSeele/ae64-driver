// MKB-W step 3b-B / RG14 (pages part): under every mode (`production`, `desktop`, `test`, `development`),
// all pages in Worker 3b-B's lane show MKB-W UI (`[data-testid^="mkbw-page-line"]`); the Macro page only says it is unsupported.
// NO top-level vi.mock of constants.ts so the real shipped WRITE_DENYLIST (empty) is tested.
// MW10-5 is retired; kills MW14-2 (pages part).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { installLocks, removeLocks } from './fake-locks';

vi.setConfig({ testTimeout: 30000 });

const mounted: VueWrapper[] = [];
let restorePoll: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

beforeEach(() => {
  installLocks();
  restorePoll = pauseProfilePoll();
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
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  localStorage.clear();
});

async function loadEnvForMode(mode: 'production' | 'desktop' | 'test' | 'development') {
  vi.stubEnv('MODE', mode);
  vi.resetModules();
  const pinia = createPinia();
  setActivePinia(pinia);

  const [
    { setLocale },
    { t },
    { createGenericMock },
    { routes },
    { useDeviceStore },
    { useMkbwStore },
    { usePerformanceStore },
    { useAdvancedStore },
    { useKeymapStore },
    { useLightingStore },
    TravelTab,
    AdvancedTab,
    KeymapPage,
    LightingPage,
    ProfilesPage,
    MacroPage,
  ] = await Promise.all([
    import('../src/i18n/locale'),
    import('../src/i18n/vi'),
    import('../src/protocol'),
    import('../src/router'),
    import('../src/stores/device'),
    import('../src/stores/mkbw'),
    import('../src/stores/performance'),
    import('../src/stores/advanced'),
    import('../src/stores/keymap'),
    import('../src/stores/lighting'),
    import('../src/components/performance/TravelTab.vue'),
    import('../src/components/advanced/AdvancedTab.vue'),
    import('../src/pages/KeymapPage.vue'),
    import('../src/pages/LightingPage.vue'),
    import('../src/pages/ProfilesPage.vue'),
    import('../src/pages/MacroPage.vue'),
  ]);

  setLocale('vi');
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/performance');
  await router.isReady();

  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  const mock = createGenericMock('g60', { latencyMs: 0 });
  const origLayout = mock.getLayoutStyle.bind(mock);
  // Fail DESIGN v6.49 P1's post-connect backup read so writes stay deterministically off with the
  // unavailable reason across all 5 sequential page mounts (without holding the exclusive transport lock).
  vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
    if (device.status === 'connected') throw new Error('no answer');
    return origLayout(row);
  });
  await device.adoptFromFirmware(mock, true);
  await mkbw.waitForFactsRead();

  const mountPage = async (comp: object, waitReady?: () => boolean) => {
    const w = mount(comp as never, { global: { plugins: [pinia, router] }, attachTo: document.body });
    mounted.push(w);
    if (waitReady) {
      await vi.waitFor(() => { expect(waitReady()).toBe(true); }, { timeout: 10000, interval: 5 });
    }
    await flushPromises();
    return w;
  };

  return {
    t,
    device,
    mkbw,
    perf: usePerformanceStore(),
    adv: useAdvancedStore(),
    keymap: useKeymapStore(),
    lighting: useLightingStore(),
    TravelTab: TravelTab.default,
    AdvancedTab: AdvancedTab.default,
    KeymapPage: KeymapPage.default,
    LightingPage: LightingPage.default,
    ProfilesPage: ProfilesPage.default,
    MacroPage: MacroPage.default,
    mountPage,
  };
}

describe('RG14 (pages): MKB-W page UI shown under production, desktop, test, and development (MW14-2)', () => {
  it.each(['production', 'desktop', 'test', 'development'] as const)(
    'MODE=%s: shows MKB-W page lines on all 5 writable pages and only the unsupported card on MacroPage (kills MW14-2)',
    async (mode) => {
      const env = await loadEnvForMode(mode);
      try {
        expect(env.mkbw.factsReadError).toBeTruthy();
        // F-G-7: factsReadError renders verbatim on MkbwPageLine without mkbw.page.unavailable.
        const expectedLine = env.mkbw.factsReadError!;

        const wTravel = await env.mountPage(env.TravelTab, () => !env.perf.loading && Object.keys(env.perf.values).length > 0);
        expect(wTravel.get('[data-testid="mkbw-page-line-perf"]').text()).toBe(expectedLine);
        expect(wTravel.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
        wTravel.unmount();

        const wAdv = await env.mountPage(env.AdvancedTab, () => !env.adv.loading && env.adv.loadedProfile === env.device.activeProfile);
        expect(wAdv.get('[data-testid="mkbw-page-line-advanced"]').text()).toBe(expectedLine);
        expect(wAdv.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
        wAdv.unmount();

        const wKeymap = await env.mountPage(env.KeymapPage, () => !env.keymap.loading && env.keymap.loadedProfile === env.device.activeProfile);
        expect(wKeymap.get('[data-testid="mkbw-page-line-keymap"]').text()).toBe(expectedLine);
        expect(wKeymap.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
        wKeymap.unmount();

        const wLight = await env.mountPage(env.LightingPage, () => !env.lighting.loading && env.lighting.loadedProfile === env.device.activeProfile);
        expect(wLight.get('[data-testid="mkbw-page-line-lightBase"]').text()).toBe(expectedLine);
        expect(wLight.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
        wLight.unmount();

        const wProfiles = await env.mountPage(env.ProfilesPage, () => !env.perf.loading && env.perf.loadedProfile === env.device.activeProfile);
        expect(wProfiles.get('[data-testid="mkbw-page-line-profileSelect"]').text()).toBe(expectedLine);
        expect(wProfiles.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
        wProfiles.unmount();

        const wMacro = await env.mountPage(env.MacroPage);
        expect(wMacro.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
        expect(wMacro.find('[data-testid="macro-unsupported"]').text()).toBe(env.t('mkb.page.macroUnsupported'));
        expect(wMacro.findAll('a')).toHaveLength(0);
        wMacro.unmount();
      } finally {
        if (env.device.transport) await env.device.disconnect({ flush: false });
      }
    },
  );
});
