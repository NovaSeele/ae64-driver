// MKB-W step 3b / RG14 — UI mode tests (DESIGN §14.1, §16.3 RG10, v6.48g; PLAN-3b-ui §3, §5.2 item 2).
// Does NOT top-level mock ../src/protocol/constants so it tests the real shipped WRITE_DENYLIST (empty).
// MW10-4 and MW10-5 are retired; kills MW14-2 (isMkbwUiShown false under production/desktop/test on g60).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { installLocks, removeLocks } from './fake-locks';
import { FakeHidDevice, installFakeHid, removeFakeHid } from './fw-hid';

vi.setConfig({ testTimeout: 30000 });

const mounted: VueWrapper[] = [];
let restorePoll: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => {
    Reflect.deleteProperty(document, 'visibilityState');
  };
}

beforeEach(() => {
  installLocks();
  restorePoll = pauseProfilePoll();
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
  removeFakeHid();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  document.body.innerHTML = '';
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  localStorage.clear();
});

async function loadModulesForMode(mode: 'production' | 'desktop' | 'test' | 'development') {
  vi.stubEnv('MODE', mode);
  vi.resetModules();
  const pinia: Pinia = createPinia();
  setActivePinia(pinia);

  const [
    { routes },
    { setLocale },
    { t },
    { useDeviceStore },
    { useMkbwStore },
    { useSettingsStore },
    { MockTransport, PRODUCT_ID_MAX, VENDOR_ID },
    bannerMod,
    settingsMod,
    topBarMod,
  ] = await Promise.all([
    import('../src/router'),
    import('../src/i18n/locale'),
    import('../src/i18n/vi'),
    import('../src/stores/device'),
    import('../src/stores/mkbw'),
    import('../src/stores/settings'),
    import('../src/protocol'),
    import('../src/components/shell/ViewModeBanner.vue'),
    import('../src/pages/SettingsPage.vue'),
    import('../src/components/shell/TopBar.vue'),
  ]);

  setLocale('vi');
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/settings');
  await router.isReady();

  return {
    pinia,
    router,
    t,
    device: useDeviceStore(),
    useMkbwStore,
    settings: useSettingsStore(),
    MockTransport,
    PRODUCT_ID_MAX,
    VENDOR_ID,
    ViewModeBanner: bannerMod.default,
    SettingsPage: settingsMod.default,
    TopBar: topBarMod.default,
  };
}

async function connectUnlistedAe64(ctx: Awaited<ReturnType<typeof loadModulesForMode>>) {
  const app = new ctx.MockTransport({ seed: 'max' });
  const bus = app.fwMock as { unplug: (t: unknown) => void };
  bus.unplug(app);
  const hid = installFakeHid(bus as never);
  const unlisted = new ctx.MockTransport({ seed: 'max', latencyMs: 0 });
  const origHandle = unlisted.handle.bind(unlisted);
  unlisted.handle = (req: number[]) => {
    const r = origHandle(req);
    if (req[0] === 0x01 && req[1] === 0x02) {
      r[4] = 0x00; r[5] = 0x30; r[6] = 0x00; r[7] = 0x99;
    }
    return r;
  };
  const dev = new FakeHidDevice(hid, unlisted, {
    vendorId: ctx.VENDOR_ID,
    productId: ctx.PRODUCT_ID_MAX,
    productName: 'AE64 Unlisted',
  });
  hid.strays.push(dev);
  hid.next = () => [dev];
  await ctx.device.connect();
  await flushPromises();
}

describe('MKB-W step 3b RG14 modes (MW14-2)', () => {
  for (const mode of ['production', 'desktop', 'test', 'development'] as const) {
    it(`shows MKB-W banner, Settings card, scope lines, TopBar pill, and unlisted F8 card under MODE=${mode} (kills MW14-2)`, async () => {
      const ctx = await loadModulesForMode(mode);
      await ctx.device.connectGenericMock('g60', { latencyMs: 0 });
      const mock = ctx.device.transport as { getLayoutStyle: (row: number) => Promise<unknown> };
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
      await flushPromises();

      const banner = mount(ctx.ViewModeBanner, {
        global: { plugins: [ctx.pinia, ctx.router] },
        attachTo: document.body,
      });
      const settingsW = mount(ctx.SettingsPage, {
        global: { plugins: [ctx.pinia, ctx.router] },
        attachTo: document.body,
      });
      const topBar = mount(ctx.TopBar, {
        global: { plugins: [ctx.pinia, ctx.router] },
        attachTo: document.body,
      });
      mounted.push(banner, settingsW, topBar);

      await vi.waitFor(() => {
        expect(ctx.settings.loaded).toBe(true);
      }, { timeout: 10000, interval: 5 });
      await flushPromises();

      const strip = banner.get('[data-testid="view-mode-banner"]');
      expect(strip.attributes('data-banner-state')).toBe('reading');
      expect(strip.text()).toContain(ctx.t('mkbw.banner.readingBody', { name: ctx.device.displayName }));

      expect(settingsW.find('[data-testid="mkbw-write-card"]').exists()).toBe(true);
      expect(settingsW.find('[data-testid="mkbw-page-line-rgbSleep"]').exists()).toBe(true);
      expect(settingsW.get('[data-testid="scope-pollingRate"]').text()).toBe(ctx.t('mkbw.scope.polling'));
      expect(settingsW.get('[data-testid="scope-systemMode"]').text()).toBe(ctx.t('mkbw.scope.readOnlySetting'));
      expect(settingsW.get('[data-testid="scope-shakeOptimization"]').text()).toBe(ctx.t('mkbw.scope.readOnlySetting'));

      // TopBar hides the sync pill while the backup read is in progress, and shows it once auto-on completes
      expect(topBar.find('.pill').exists()).toBe(false);
      const mkbw = ctx.useMkbwStore();
      releaseRead();
      await mkbw.waitForFactsRead();
      expect(mkbw.writesActive, mkbw.refusalReason()).toBe(true);
      await flushPromises();
      expect(topBar.find('.pill').exists()).toBe(true);
      expect(topBar.find('.top__hist').exists()).toBe(true);

      banner.unmount();
      settingsW.unmount();
      topBar.unmount();
      mounted.length = 0;
      await ctx.device.disconnect({ flush: false });
      await flushPromises();

      // ae64-unlisted shows the F8 card under every mode
      await connectUnlistedAe64(ctx);
      expect(ctx.device.support).toBe('ae64-unlisted');
      const unlistedSettings = mount(ctx.SettingsPage, {
        global: { plugins: [ctx.pinia, ctx.router] },
        attachTo: document.body,
      });
      mounted.push(unlistedSettings);
      await flushPromises();

      const card = unlistedSettings.get('[data-testid="mkbw-unlisted-card"]');
      expect(card.text()).toContain(ctx.t('mkbw.e1.unlisted', { board: '00300099' }));
      expect(card.get('[data-testid="mkbw-unlisted-export-link"]').attributes('href')).toBe('/diagnostics');

      await ctx.device.disconnect({ flush: false });
    });
  }
});
