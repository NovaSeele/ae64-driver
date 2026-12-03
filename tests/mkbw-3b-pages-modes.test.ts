// MKB-W step 3b-B — RG10 item 1 (pages part): while `notReleased` applies (`production`, `desktop`, `test`),
// none of the pages in Worker 3b-B's lane show MKB-W UI (`[data-testid^="mkbw-page-line"]`, `macro-scope-reason`,
// or MKB-W limit notes); under `development` they do.
// NO top-level vi.mock of constants.ts so the real shipped WRITE_DENYLIST (`notReleased`) is tested.
// Kills MW10-5 (pages part).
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
    { routes },
    { useDeviceStore },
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
    import('../src/router'),
    import('../src/stores/device'),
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
  await device.connectGenericMock('g60', { latencyMs: 0 });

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

describe('RG10 item 1 (pages): MKB-W page UI hidden under notReleased modes and shown in development', () => {
  it.each(['production', 'desktop', 'test'] as const)(
    'MODE=%s: hides all MKB-W page lines and macro-scope-reason on g60 (kills MW10-5)',
    async (mode) => {
      const env = await loadEnvForMode(mode);
      try {
        const wTravel = await env.mountPage(env.TravelTab, () => !env.perf.loading && Object.keys(env.perf.values).length > 0);
        expect(wTravel.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
        expect(wTravel.find('[data-testid="travel-min-note"]').exists()).toBe(false);
        expect(wTravel.find('[data-testid="travel-cap4mm"]').exists()).toBe(false);
        wTravel.unmount();

        const wAdv = await env.mountPage(env.AdvancedTab, () => !env.adv.loading && env.adv.loadedProfile === env.device.activeProfile);
        expect(wAdv.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
        expect(wAdv.find('.cols--single').exists()).toBe(true);
        expect(wAdv.find('.types').exists()).toBe(false);
        wAdv.unmount();

        const wKeymap = await env.mountPage(env.KeymapPage, () => !env.keymap.loading && env.keymap.loadedProfile === env.device.activeProfile);
        expect(wKeymap.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
        expect(wKeymap.find('[data-testid="keymap-blocked-cell"]').exists()).toBe(false);
        wKeymap.unmount();

        const wLight = await env.mountPage(env.LightingPage, () => !env.lighting.loading && env.lighting.loadedProfile === env.device.activeProfile);
        expect(wLight.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
        expect(wLight.find('[data-testid="lighting-w5-note"]').exists()).toBe(false);
        expect(wLight.find('[data-testid="lighting-area-readonly"]').exists()).toBe(false);
        expect(wLight.find('[data-testid="lighting-led-readonly"]').exists()).toBe(false);
        wLight.unmount();

        const wProfiles = await env.mountPage(env.ProfilesPage, () => !env.perf.loading && env.perf.loadedProfile === env.device.activeProfile);
        expect(wProfiles.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
        wProfiles.unmount();

        const wMacro = await env.mountPage(env.MacroPage);
        expect(wMacro.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
        expect(wMacro.find('[data-testid="macro-scope-reason"]').exists()).toBe(false);
        expect(wMacro.find('[data-testid="macro-unsupported"]').text()).toBe(env.t('mkb.page.macroUnsupported'));
        wMacro.unmount();
      } finally {
        if (env.device.transport) await env.device.disconnect({ flush: false });
      }
    },
  );

  it('MODE=development: shows MKB-W page lines on all 5 writable pages and macro-scope-reason on MacroPage', async () => {
    const env = await loadEnvForMode('development');
    try {
      const wTravel = await env.mountPage(env.TravelTab, () => !env.perf.loading && Object.keys(env.perf.values).length > 0);
      expect(wTravel.find('[data-testid="mkbw-page-line-perf"]').exists()).toBe(true);
      expect(wTravel.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(true);
      wTravel.unmount();

      const wAdv = await env.mountPage(env.AdvancedTab, () => !env.adv.loading && env.adv.loadedProfile === env.device.activeProfile);
      expect(wAdv.find('[data-testid="mkbw-page-line-advanced"]').exists()).toBe(true);
      expect(wAdv.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(true);
      wAdv.unmount();

      const wKeymap = await env.mountPage(env.KeymapPage, () => !env.keymap.loading && env.keymap.loadedProfile === env.device.activeProfile);
      expect(wKeymap.find('[data-testid="mkbw-page-line-keymap"]').exists()).toBe(true);
      expect(wKeymap.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(true);
      wKeymap.unmount();

      const wLight = await env.mountPage(env.LightingPage, () => !env.lighting.loading && env.lighting.loadedProfile === env.device.activeProfile);
      expect(wLight.find('[data-testid="mkbw-page-line-lightBase"]').exists()).toBe(true);
      expect(wLight.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(true);
      wLight.unmount();

      const wProfiles = await env.mountPage(env.ProfilesPage, () => !env.perf.loading && env.perf.loadedProfile === env.device.activeProfile);
      expect(wProfiles.find('[data-testid="mkbw-page-line-profileSelect"]').exists()).toBe(true);
      expect(wProfiles.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(true);
      wProfiles.unmount();

      const wMacro = await env.mountPage(env.MacroPage);
      expect(wMacro.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
      expect(wMacro.find('[data-testid="macro-scope-reason"]').text()).toBe(env.t('mkbw.scope.macro'));
      expect(wMacro.findAll('a')).toHaveLength(0);
      wMacro.unmount();
    } finally {
      if (env.device.transport) await env.device.disconnect({ flush: false });
    }
  });
});
