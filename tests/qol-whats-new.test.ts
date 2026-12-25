// QOL §9: "What's new" after an update — pure version rules, package.json guard, busy/dialog waiting,
// toast action opening the Help dialog at the What's new section, NOT_EXPORTED storage, and 0 HID frames.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import {
  SEEN_VERSION_KEY,
  WHATS_NEW,
  compareCoreVersions,
  coreVersion,
  decideWhatsNew,
  entryForHelp,
  hasEntryForVersion,
  parseCoreVersion,
  startWhatsNew,
  type WhatsNewEntry,
} from '../src/data/whatsNew';
import { NOT_EXPORTED, buildExport, pageReload, parseImport, resetKeys, useAppSettings } from '../src/data/appSettings';
import App from '../src/App.vue';
import SidebarFooter from '../src/components/shell/SidebarFooter.vue';
import WhatsNew from '../src/components/shell/WhatsNew.vue';
import { useToast } from '../src/components/ui/toast';
import { useUpdateStore } from '../src/update';
import { useDeviceStore } from '../src/stores/device';
import { useFirmwareStore } from '../src/stores/firmware';
import { useCalibrationStore } from '../src/stores/calibration';
import { useSyncStore } from '../src/stores/sync';
import { useSwitchListStore } from '../src/stores/switchList';
import { locale, setLocale } from '../src/i18n/locale';
import { t as tr, vi as viDict } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { zh as zhDict } from '../src/i18n/zh';
import type { MockTransport } from '../src/protocol';
import { isProfilePoll } from './helpers/profilePoll';

let w: VueWrapper | null = null;
let pinia = createPinia();
function unmountApp(): void {
  w?.unmount();
  w = null;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  pinia = createPinia();
  setActivePinia(pinia);
  useToast().items.value = [];
  locale.value = 'vi';
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  w?.unmount();
  w = null;
  useToast().items.value = [];
  await flushPromises();
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountApp(opts: { version?: string; connected?: boolean } = {}) {
  const update = useUpdateStore();
  if (opts.version) update.currentVersion = opts.version;
  const device = useDeviceStore();
  if (opts.connected) await device.connectDemo('max');
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/:pathMatch(.*)*', component: { template: '<div />' } },
    ],
  });
  await router.push('/');
  w = mount(App, {
    global: {
      plugins: [pinia, router],
      stubs: { TopBar: true, ConnectScreen: true, Wallpaper: true, ViewModeBanner: true },
    },
    attachTo: document.body,
  });
  await flushPromises();
  return { update, device, router };
}

describe('release table & package.json guard', () => {
  it('package.json has a version with an entry in WHATS_NEW', () => {
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string };
    expect(hasEntryForVersion(pkg.version)).toBe(true);
  });

  it('WHATS_NEW keeps at most 3 versions, newest first, 0..4 valid i18n keys each in vi, en and zh', () => {
    expect(WHATS_NEW.length).toBeGreaterThanOrEqual(2);
    expect(WHATS_NEW.length).toBeLessThanOrEqual(3);
    for (let i = 0; i < WHATS_NEW.length; i++) {
      const e = WHATS_NEW[i];
      expect(parseCoreVersion(e.version)).not.toBeNull();
      expect(e.items.length).toBeLessThanOrEqual(4);
      for (const k of e.items) {
        expect(viDict[k], `vi:${k}`).toBeTruthy();
        expect(enDict[k], `en:${k}`).toBeTruthy();
        expect(zhDict[k], `zh:${k}`).toBeTruthy();
      }
      if (i > 0) {
        expect(compareCoreVersions(WHATS_NEW[i - 1].version, e.version)).toBeGreaterThan(0);
      }
    }
  });
});

describe('pure version comparison, help lookup and startup decisions', () => {
  it('compares versions numerically (0.10.0 > 0.9.0) and ignores build suffixes', () => {
    expect(compareCoreVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareCoreVersions('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(compareCoreVersions('0.9.0+20261225', '0.9.0')).toBe(0);
    expect(compareCoreVersions('0.9.0+999', '0.9.0+1')).toBe(0);
    expect(compareCoreVersions('0.10.0+1', '0.9.0+99999')).toBeGreaterThan(0);
    expect(coreVersion('0.9.0+20261225')).toBe('0.9.0');
    for (const bad of ['', 'abc', '0.9', '1.2.3.4', 'v0.9.0', '0.9.0foo']) {
      expect(parseCoreVersion(bad), bad).toBeNull();
    }
  });

  it('entryForHelp returns null for 0.8.2 (empty items) and never reveals 0.9.0 before 0.9.0 runs', () => {
    expect(entryForHelp('0.8.2')).toBeNull();
    expect(entryForHelp('0.8.2+20261225')).toBeNull();
    expect(entryForHelp('0.7.0')).toBeNull();
    expect(entryForHelp('0.9.0')?.version).toBe('0.9.0');
    expect(entryForHelp('0.9.0+20261225')?.items).toHaveLength(4);
    expect(entryForHelp('0.10.0')?.version).toBe('0.9.0');
    const withSilentPatch: WhatsNewEntry[] = [{ version: '0.9.1', items: [] }, ...WHATS_NEW];
    expect(entryForHelp('0.9.1', withSilentPatch)).toBeNull();
  });

  it('decideWhatsNew handles new user (M), returning user, corrupt stored value, same version, and downgrade', () => {
    // (M) New user (no seenVersion, no lastDevice): store running version, say nothing.
    expect(decideWhatsNew('0.9.0', null, false)).toEqual({ kind: 'store', version: '0.9.0' });
    // Corrupt stored value counts as none.
    expect(decideWhatsNew('0.9.0', 'not-a-version', false)).toEqual({ kind: 'store', version: '0.9.0' });
    expect(decideWhatsNew('0.9.0', 'not-a-version', true)).toMatchObject({ kind: 'toast', version: '0.9.0' });
    // Old user with lastDevice and no seenVersion on 0.9.0 -> toast.
    expect(decideWhatsNew('0.9.0+20261225', null, true)).toMatchObject({ kind: 'toast', version: '0.9.0' });
    // Old user upgrading from 0.8.2 -> 0.9.0 -> toast.
    expect(decideWhatsNew('0.9.0', '0.8.2', false)).toMatchObject({ kind: 'toast', version: '0.9.0' });
    // Already seen -> none.
    expect(decideWhatsNew('0.9.0', '0.9.0', true)).toEqual({ kind: 'none' });
    // Stored version newer than running -> say nothing, store nothing.
    expect(decideWhatsNew('0.9.0', '0.10.0', true)).toEqual({ kind: 'none' });
    // Running 0.8.2 (items: []) -> never shows toast, even for returning user.
    expect(decideWhatsNew('0.8.2', null, true)).toEqual({ kind: 'store', version: '0.8.2' });
    expect(decideWhatsNew('0.8.2', '0.8.0', true)).toEqual({ kind: 'store', version: '0.8.2' });
  });

  it('startWhatsNew stores nothing when stored version is newer than running', () => {
    localStorage.setItem(SEEN_VERSION_KEY, '0.10.0');
    expect(startWhatsNew('0.9.0')).toBeNull();
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.10.0');
  });
});

describe('App.vue + SidebarFooter.vue + WhatsNew.vue integration and (M) guards', () => {
  it('(M) new user sees nothing even if auto-reconnect writes ae64.lastDevice during start', async () => {
    const device = useDeviceStore();
    vi.spyOn(device, 'tryAutoReconnect').mockImplementation(async () => {
      // Simulate auto-reconnect writing ae64.lastDevice during start.
      localStorage.setItem('ae64.lastDevice', JSON.stringify({ vendorId: 0x1ca6, productId: 0x300d }));
      return false;
    });
    await mountApp({ version: '0.9.0' });
    expect(useToast().items.value).toHaveLength(0);
    expect(document.body.querySelector('.dlg__panel')).toBeNull();
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');
  });

  it('(M) returning user on 0.9.0 gets one toast, no dialog opens by itself, and clicking action opens Help at What\'s new', async () => {
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    await mountApp({ version: '0.9.0' });
    // (M) No dialog opens by itself.
    expect(document.body.querySelector('.dlg__panel')).toBeNull();
    // One toast with the right text and action; seenVersion stored once shown.
    const toasts = useToast().items.value;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].text).toBe(tr('news.updated', { version: '0.9.0' }));
    expect(toasts[0].action?.label).toBe(tr('news.open'));
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');

    // Click the toast's action button -> Help dialog opens and moves to What's new section.
    const actBtn = document.body.querySelector<HTMLButtonElement>('.toast__act')!;
    actBtn.click();
    await flushPromises();
    await nextTick();
    await nextTick();

    const section = document.body.querySelector<HTMLElement>('[data-test="whats-new"]')!;
    expect(section).not.toBeNull();
    const heading = section.querySelector<HTMLElement>('h3')!;
    expect(heading.textContent!.trim()).toBe(tr('news.title', { version: '0.9.0' }));
    expect([...section.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      tr('news.v090.1'),
      tr('news.v090.2'),
      tr('news.v090.3'),
      tr('news.v090.4'),
    ]);
    expect(document.activeElement).toBe(heading);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('(M) toast waits while firmware session, calibration, write or first-connect dialog runs, then shows once and stores seenVersion', async () => {
    // 1. Firmware session active at start.
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    const fw = useFirmwareStore();
    fw.active = true;
    await mountApp({ version: '0.9.0' });
    expect(useToast().items.value).toHaveLength(0);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.8.2');

    fw.active = false;
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');

    // Becoming busy and idle again must not re-show the toast.
    useToast().items.value = [];
    fw.active = true;
    await nextTick();
    fw.active = false;
    await flushPromises();
    expect(useToast().items.value).toHaveLength(0);
    unmountApp();

    // 2. Calibration running at start.
    pinia = createPinia();
    setActivePinia(pinia);
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    const cal = useCalibrationStore();
    cal.phase = 'running';
    await mountApp({ version: '0.9.0' });
    expect(useToast().items.value).toHaveLength(0);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.8.2');
    cal.phase = 'idle';
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');
    unmountApp();

    // 3. Sync write in progress at start.
    pinia = createPinia();
    setActivePinia(pinia);
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    useToast().items.value = [];
    const sync = useSyncStore();
    sync.state = 'writing';
    await mountApp({ version: '0.9.0' });
    expect(useToast().items.value).toHaveLength(0);
    sync.state = 'saved';
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    unmountApp();

    // 3b. Exclusive transport write in progress at start.
    pinia = createPinia();
    setActivePinia(pinia);
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    useToast().items.value = [];
    const dev = useDeviceStore();
    await dev.connectDemo('max');
    let releaseExclusive!: () => void;
    const exclusiveDone = dev.withTransport(() => new Promise<void>((ok) => { releaseExclusive = ok; }), { exclusive: true });
    await mountApp({ version: '0.9.0' });
    expect(useToast().items.value).toHaveLength(0);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.8.2');
    releaseExclusive();
    await exclusiveDone;
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');
    unmountApp();

    // 4. First-connect screen's SwitchListConfirmDialog open at start.
    pinia = createPinia();
    setActivePinia(pinia);
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    useToast().items.value = [];
    const swl = useSwitchListStore();
    swl.pendingConfirm = {
      reason: 'foreign',
      parsed: { kind: 'shape', board: '01020304', hex: '00', from: 'test' },
    } as never;
    await mountApp({ version: '0.9.0' });
    expect(useToast().items.value).toHaveLength(0);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.8.2');
    swl.pendingConfirm = null;
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');
  });

  it('G11: toast waits during a sync hold (W2) and while connecting (W3), then shows once when idle', async () => {
    // W2: sync.hold() blocks the toast until released.
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    const sync = useSyncStore();
    const releaseHold = sync.hold();
    await mountApp({ version: '0.9.0' });
    expect(useToast().items.value).toHaveLength(0);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.8.2');

    releaseHold();
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].text).toBe(tr('news.updated', { version: '0.9.0' }));
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');
    unmountApp();

    // W3: device.status === 'connecting' blocks the toast until connecting ends.
    pinia = createPinia();
    setActivePinia(pinia);
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    useToast().items.value = [];
    const device = useDeviceStore();
    device.status = 'connecting';
    vi.spyOn(device, 'tryAutoReconnect').mockResolvedValue(false);
    await mountApp({ version: '0.9.0' });
    expect(useToast().items.value).toHaveLength(0);
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.8.2');

    device.status = 'idle';
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].text).toBe(tr('news.updated', { version: '0.9.0' }));
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');
  });

  it('running version 0.8.2 shows neither toast nor Help section (0.9.0 stays hidden)', async () => {
    localStorage.setItem('ae64.lastDevice', JSON.stringify({ vendorId: 0x1ca6, productId: 0x300d }));
    await mountApp({ version: '0.8.2' });
    expect(useToast().items.value).toHaveLength(0);

    // Open Help dialog directly from SidebarFooter.
    const helpBtn = document.body.querySelector<HTMLButtonElement>('.side-foot__btn[aria-haspopup="dialog"]')!;
    helpBtn.click();
    await flushPromises();
    expect(document.body.querySelector('.dlg__panel')).not.toBeNull();
    expect(document.body.querySelector('[data-test="whats-new"]')).toBeNull();
  });

  it('Help dialog always shows What\'s new section when running 0.9.0, across vi, en and zh', async () => {
    const update = useUpdateStore();
    update.currentVersion = '0.9.0';
    w = mount(SidebarFooter, { props: { compact: false }, attachTo: document.body });
    await flushPromises();
    await w.get('.side-foot__btn[aria-haspopup="dialog"]').trigger('click');
    await flushPromises();

    for (const loc of ['vi', 'en', 'zh'] as const) {
      await setLocale(loc);
      await nextTick();
      const sec = document.body.querySelector<HTMLElement>('[data-test="whats-new"]')!;
      expect(sec).not.toBeNull();
      expect(sec.querySelector('h3')!.textContent!.trim()).toBe(tr('news.title', { version: '0.9.0' }));
      expect(sec.querySelectorAll('li')).toHaveLength(4);
      expect(sec.textContent).toContain(tr('news.v090.1'));
    }
    await setLocale('vi');
  });

  it('WhatsNew component renders nothing when version has empty items', () => {
    w = mount(WhatsNew, { props: { version: '0.8.2' } });
    expect(w.find('[data-test="whats-new"]').exists()).toBe(false);
  });

  it('sends 0 HID frames during What\'s new toast and opening the Help dialog', async () => {
    localStorage.setItem(SEEN_VERSION_KEY, '0.8.2');
    const { device } = await mountApp({ version: '0.9.0', connected: true });
    const mock = device.transport as MockTransport;
    const frames: Uint8Array[] = [];
    const target = mock as unknown as { exchange: (f: Uint8Array) => Promise<unknown> };
    const orig = target.exchange.bind(mock);
    vi.spyOn(target, 'exchange').mockImplementation((f: Uint8Array) => {
      if (!isProfilePoll(f)) frames.push(f);
      return orig(f);
    });

    const actBtn = document.body.querySelector<HTMLButtonElement>('.toast__act')!;
    actBtn.click();
    await useSyncStore().flush();
    await flushPromises();
    expect(frames).toEqual([]);
  });
});

describe('NOT_EXPORTED storage contract for ae64.seenVersion', () => {
  it('never exported, refused on import, and kept on reset', async () => {
    expect(NOT_EXPORTED).toContain(SEEN_VERSION_KEY);
    localStorage.setItem(SEEN_VERSION_KEY, '0.9.0');
    localStorage.setItem('ae64.theme', 'ember');

    const { json } = buildExport();
    expect(JSON.parse(json).data[SEEN_VERSION_KEY]).toBeUndefined();
    expect(parseImport(JSON.stringify({ app: 'ae64-control', data: { [SEEN_VERSION_KEY]: '0.9.0' } }), 100)).toEqual({
      ok: false,
      error: 'errKeys',
      keys: SEEN_VERSION_KEY,
    });

    expect(resetKeys()).not.toContain(SEEN_VERSION_KEY);
    vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    await useDeviceStore().connectDemo('max');
    await useAppSettings().applyAndReload('reset');
    expect(localStorage.getItem(SEEN_VERSION_KEY)).toBe('0.9.0');
    expect(localStorage.getItem('ae64.theme')).toBeNull();
  });
});
