// Firmware & experimental XInput gamepad UI hidden behind FIRMWARE_UI_HIDDEN (beta park): no user entry point to
// /firmware, its labs switch, /gamepad or the Pro + XInput demo, while automatic bootloader rescue keeps working unchanged.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { RouteRecordRaw } from 'vue-router';
import type { Component } from 'vue';

vi.mock('../src/config/firmwareUi', () => ({ FIRMWARE_UI_HIDDEN: true }));

import App from '../src/App.vue';
import DeviceCard from '../src/components/shell/DeviceCard.vue';
import Sidebar from '../src/components/shell/Sidebar.vue';
import DataLocation from '../src/components/settings/DataLocation.vue';
import { installFirmwareGuard, installPerfTabGuard, routes } from '../src/router';
import { APP_ID, pageReload, parseImport, useAppSettings } from '../src/data/appSettings';
import { MockBootloader } from '../src/protocol/mockFirmware';
import { useDeviceStore } from '../src/stores/device';
import { LABS_FIRMWARE_KEY, useFirmwareStore } from '../src/stores/firmware';
import { useGamepadStore } from '../src/stores/gamepad';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import type { MessageKey } from '../src/i18n/vi';
import { demo, run } from './fw-helpers';

let wrappers: VueWrapper[] = [];
const keep = <T extends VueWrapper>(w: T): T => { wrappers.push(w); return w; };

function makeRouter(opts: { root?: boolean } = {}) {
  const page = (n: string) => ({ template: `<div class="pg-${n}" />` }) as Component;
  const list: RouteRecordRaw[] = [
    ...(opts.root ? [{ path: '/', component: page('root') }] : []),
    ...['/overview', '/performance', '/profiles', '/keymap', '/macro', '/lighting', '/gamepad', '/settings', '/diagnostics', '/firmware']
      .map((path): RouteRecordRaw => ({ path, component: page(path.slice(1)), meta: { title: `page.${path.slice(1)}` as MessageKey } })),
  ];
  const r = createRouter({ history: createMemoryHistory(), routes: list });
  installFirmwareGuard(r, () => {
    const fw = useFirmwareStore();
    return { enabled: fw.enabled, active: fw.active, rescue: fw.rescue };
  });
  return r;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  for (const w of wrappers) { try { w.unmount(); } catch { /* already unmounted */ } }
  wrappers = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  localStorage.clear();
});

describe('FIRMWARE_UI_HIDDEN = true', () => {
  it('ignores stored flag, setEnabled is a no-op, Sidebar hides Firmware, Settings hides labs group', async () => {
    localStorage.setItem(LABS_FIRMWARE_KEY, '1');
    setActivePinia(createPinia());
    await useDeviceStore().connectDemo('pro');
    const fw = useFirmwareStore();

    expect(fw.enabled).toBe(false);
    fw.setEnabled(true);
    expect(fw.enabled).toBe(false);
    expect(localStorage.getItem(LABS_FIRMWARE_KEY)).toBe('1');
    fw.setEnabled(false);
    expect(fw.enabled).toBe(false);
    expect(localStorage.getItem(LABS_FIRMWARE_KEY)).toBe('1');

    // Empty storage also stays untouched when setEnabled(true) is called.
    localStorage.removeItem(LABS_FIRMWARE_KEY);
    fw.setEnabled(true);
    expect(fw.enabled).toBe(false);
    expect(localStorage.getItem(LABS_FIRMWARE_KEY)).toBeNull();

    const router = makeRouter({ root: true });
    await router.push('/overview');
    const side = keep(mount(Sidebar, { global: { plugins: [router] }, attachTo: document.body }));
    expect(side.find('a[href="/firmware"]').exists()).toBe(false);

    const dl = keep(mount(DataLocation, { global: { plugins: [router] }, attachTo: document.body }));
    await flushPromises();
    expect(dl.find('.dl__labs').exists()).toBe(false);
    expect(dl.find('[role="switch"]').exists()).toBe(false);
    expect(dl.text()).not.toContain(tr('labs.title'));
    expect(dl.text()).not.toContain(tr('labs.firmware'));
    expect(dl.text()).not.toContain(tr('labs.firmwareHelp'));
  });

  it('an imported settings file containing the labs key cannot turn firmware UI on', async () => {
    setActivePinia(createPinia());
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    const file = (data: Record<string, string>) => JSON.stringify({ app: APP_ID, version: '0.1.0', savedAt: '2026-12-03T00:00:00.000Z', data });

    // Labs key alone is stripped -> errEmpty.
    expect(parseImport(file({ [LABS_FIRMWARE_KEY]: '1' }), 100)).toEqual({ ok: false, error: 'errEmpty' });

    // With another valid setting, labs key is dropped and cannot enable firmware.
    const parsed = parseImport(file({ 'ae64.sidebarCollapsed': '1', [LABS_FIRMWARE_KEY]: '1' }), 200);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data).toEqual({ 'ae64.sidebarCollapsed': '1' });

    await useAppSettings().applyAndReload('import', parsed.data);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LABS_FIRMWARE_KEY)).toBeNull();

    setActivePinia(createPinia());
    expect(useFirmwareStore().enabled).toBe(false);
  });

  it('router guard sends /firmware to / when idle (and / resolves to /overview), but allows /firmware?rescue=1 when rescue is active', async () => {
    setActivePinia(createPinia());
    const fw = useFirmwareStore();

    // Direct check with a router that has an explicit '/' route.
    const direct = makeRouter({ root: true });
    await direct.push('/overview');
    await direct.push('/firmware');
    expect(direct.currentRoute.value.path).toBe('/');

    // With the app's real routes, '/' redirects to '/overview' (valid landing page with no keyboard connected).
    const real = createRouter({ history: createMemoryHistory(), routes });
    installFirmwareGuard(real, () => ({ enabled: fw.enabled, active: fw.active, rescue: fw.rescue }));
    await real.push('/firmware');
    expect(real.currentRoute.value.path).toBe('/overview');

    // With rescue active, navigating to /firmware or another path lands on /firmware?rescue=1.
    fw.active = true;
    fw.rescue = true;
    await direct.push('/settings');
    expect(direct.currentRoute.value.fullPath).toBe('/firmware?rescue=1');
    await direct.push('/firmware');
    expect(direct.currentRoute.value.path).toBe('/firmware');
  });

  it('hides /gamepad in Sidebar and redirects /gamepad to /overview on AE64 Max and Pro', async () => {
    for (const seed of ['max', 'pro'] as const) {
      setActivePinia(createPinia());
      const device = useDeviceStore();
      await device.connectDemo(seed);

      const router = makeRouter({ root: true });
      await router.push('/overview');
      const side = keep(mount(Sidebar, { global: { plugins: [router] }, attachTo: document.body }));
      expect(side.find('a[href="/gamepad"]').exists()).toBe(false);
      side.unmount();

      const real = createRouter({ history: createMemoryHistory(), routes });
      installPerfTabGuard(real);
      await real.push('/gamepad');
      expect(real.currentRoute.value.path).toBe('/overview');
    }
  });

  it('DeviceCard demo picker lists only Max and Pro', async () => {
    setActivePinia(createPinia());
    const device = useDeviceStore();
    await device.connectDemo('pro');
    const card = keep(mount(DeviceCard, { attachTo: document.body }));
    const opts = card.findAll('[role="radiogroup"] [role="radio"]');
    expect(opts).toHaveLength(2);
    expect(opts.map((o) => o.attributes('data-v'))).toEqual(['max', 'pro']);
    expect(opts.map((o) => o.text())).toEqual([tr('device.demoMax'), tr('device.demoPro')]);
    expect(card.text()).not.toContain(tr('device.demoXinput'));
  });

  it('stored or requested pro-xinput demo falls back to plain Pro with no XInput firmware', async () => {
    localStorage.setItem('ae64.demoModel', 'pro-xinput');
    setActivePinia(createPinia());
    const device = useDeviceStore();
    await device.connectDemo();
    expect(device.model).toBe('pro');
    expect(device.demoSeed).toBe('pro');
    expect(localStorage.getItem('ae64.demoModel')).toBe('pro');
    expect(await device.transport!.gamepadInfo()).toBeNull();

    const gp = useGamepadStore();
    await gp.load(true);
    expect(gp.support).toBe('stock');

    // Explicit connectDemo('pro-xinput') also yields a plain Pro.
    await device.connectDemo('pro-xinput');
    expect(device.model).toBe('pro');
    expect(device.demoSeed).toBe('pro');
    expect(await device.transport!.gamepadInfo()).toBeNull();

    // switchDemoModel('pro-xinput') from Pro leaves the plain Pro session unchanged.
    const conn = device.connection;
    await device.switchDemoModel('pro-xinput');
    expect(device.connection).toBe(conn);
    expect(device.model).toBe('pro');
    expect(device.demoSeed).toBe('pro');
    expect(await device.transport!.gamepadInfo()).toBeNull();

    // switchDemoModel('pro-xinput') from Max switches to plain Pro, never XInput.
    await device.connectDemo('max');
    await device.switchDemoModel('pro-xinput');
    expect(device.model).toBe('pro');
    expect(device.demoSeed).toBe('pro');
    expect(await device.transport!.gamepadInfo()).toBeNull();
  });

  it('DataLocation keyboard list omits the Gamepad row', async () => {
    setActivePinia(createPinia());
    await useDeviceStore().connectDemo('pro');
    const router = makeRouter({ root: true });
    await router.push('/settings');
    const dl = keep(mount(DataLocation, { global: { plugins: [router] }, attachTo: document.body }));
    await flushPromises();
    const [kbCol] = dl.findAll('.dl__col');
    const items = kbCol.findAll('.dl__list li').map((li) => li.text());
    expect(items).not.toContain(tr('data.k.gamepad'));
    expect(items).toHaveLength(10);
    expect(dl.text()).not.toContain(tr('data.k.gamepad'));
  });

  it('automatic bootloader rescue still opens /firmware?rescue=1 and shows the Firmware sidebar item while active', async () => {
    const s = await demo('pro');
    expect(s.fw.enabled).toBe(false);
    const router = makeRouter({ root: true });
    await router.push('/overview');
    vi.useRealTimers();
    const app = keep(mount(App, { global: { plugins: [router], stubs: { TopBar: true, ConnectScreen: true } }, attachTo: document.body }));
    await flushPromises();
    expect(app.find('a[href="/firmware"]').exists()).toBe(false);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    s.bus.replugAsBootloader();
    await run(1000);
    const boot = (await s.bus.list()).find((d) => d instanceof MockBootloader)!;
    const p = s.device.adoptFromFirmware(boot, true);
    await run(500);
    await p;
    await run(100);

    expect(s.fw.rescue).toBe(true);
    expect(s.fw.active).toBe(true);
    expect(s.fw.enabled).toBe(false);
    expect(router.currentRoute.value.fullPath).toBe('/firmware?rescue=1');
    expect(app.find('.pg-firmware').exists()).toBe(true);
    expect(app.find('a[href="/firmware"]').exists()).toBe(true);
    await router.push('/keymap');
    expect(router.currentRoute.value.fullPath).toBe('/firmware?rescue=1');
  });
});

describe('real FIRMWARE_UI_HIDDEN constant (unmocked)', () => {
  it('is false under vitest (MODE = test) and true in production/development', async () => {
    vi.resetModules();
    const inTest = await vi.importActual<typeof import('../src/config/firmwareUi')>('../src/config/firmwareUi');
    expect(inTest.FIRMWARE_UI_HIDDEN).toBe(false);

    vi.stubEnv('MODE', 'production');
    vi.resetModules();
    const inProd = await vi.importActual<typeof import('../src/config/firmwareUi')>('../src/config/firmwareUi');
    expect(inProd.FIRMWARE_UI_HIDDEN).toBe(true);

    vi.stubEnv('MODE', 'development');
    vi.resetModules();
    const inDev = await vi.importActual<typeof import('../src/config/firmwareUi')>('../src/config/firmwareUi');
    expect(inDev.FIRMWARE_UI_HIDDEN).toBe(true);
  });
});
