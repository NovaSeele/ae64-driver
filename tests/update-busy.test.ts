// Tests for DUP-R1 / RG6(u): lazy mkbw store check in src/update/busy.ts and real generic restore reactivity.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import SidebarFooter from '../src/components/shell/SidebarFooter.vue';
import { pageReload, useAppSettings } from '../src/data/appSettings';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { isMkbwUiShown } from '../src/lib/mkbwUi';
import { useDeviceStore } from '../src/stores/device';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { keyboardBusyKind, useUpdateStore } from '../src/update';
import type { DesktopRelease } from '../src/update/desktopUpdater';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

const desktopFlag = vi.hoisted(() => ({ value: false }));
vi.mock('../src/update/desktop', () => ({
  get DESKTOP() {
    return desktopFlag.value;
  },
}));

const bridgeMock = vi.hoisted(() => ({
  checkDesktop: vi.fn<() => Promise<DesktopRelease | null>>(),
  installKind: vi.fn<() => Promise<'installed' | 'portable'>>(),
  openReleasePage: vi.fn<() => Promise<boolean>>(),
  otherWindowOpen: vi.fn<() => Promise<boolean>>(),
}));
vi.mock('../src/update/desktopUpdater', async (orig) => {
  const actual = await orig<typeof import('../src/update/desktopUpdater')>();
  return {
    ...actual,
    checkDesktop: () => bridgeMock.checkDesktop(),
    installKind: () => bridgeMock.installKind(),
    openReleasePage: () => bridgeMock.openReleasePage(),
    otherWindowOpen: () => bridgeMock.otherWindowOpen(),
  };
});

type InternalPinia = Pinia & { _s: Map<string, unknown>; _e?: { stop(): void } };

let pinia: InternalPinia;
let restoreVis: (() => void) | null = null;
const wrappers: VueWrapper[] = [];

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => {
    Reflect.deleteProperty(document, 'visibilityState');
  };
}

function makePinia(): InternalPinia {
  pinia?._e?.stop();
  const p = createPinia() as InternalPinia;
  setActivePinia(p);
  return p;
}

beforeEach(() => {
  desktopFlag.value = false;
  bridgeMock.checkDesktop.mockReset().mockResolvedValue(null);
  bridgeMock.installKind.mockReset().mockResolvedValue('installed');
  bridgeMock.openReleasePage.mockReset().mockResolvedValue(true);
  bridgeMock.otherWindowOpen.mockReset().mockResolvedValue(false);
  installLocks();
  restoreVis = pauseProfilePoll();
  pinia = makePinia();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  while (wrappers.length) wrappers.pop()!.unmount();
  try {
    const dev = useDeviceStore();
    if (dev.transport) await dev.disconnect({ flush: false });
  } catch {
    // ignore
  }
  pinia?._e?.stop();
  restoreVis?.();
  restoreVis = null;
  removeLocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  localStorage.clear();
});

describe('DUP-R1 / RG6(u): lazy mkbw access in keyboardBusyKind()', () => {
  it.each(['disconnected', 'ae64'] as const)(
    '%s: offering an update, mounting footer dialog, reading busyReason, and running app-settings import never instantiate mkbw',
    async (mode) => {
      const device = useDeviceStore();
      if (mode === 'ae64') {
        await device.connectDemo('max');
        expect(device.connected).toBe(true);
        expect(device.support).toBe('ae64');
      } else {
        expect(device.connected).toBe(false);
      }

      const update = useUpdateStore();
      update.availableInfo = { version: '99.0.0', builtAt: '2026-12-21T10:00:00Z' };
      update.state = 'available';

      const w = mount(SidebarFooter, {
        props: { compact: false },
        global: { plugins: [pinia] },
        attachTo: document.body,
      });
      wrappers.push(w);
      await w.find('.side-foot__btn').trigger('click');
      await flushPromises();

      expect(update.busyReason).toBeNull();
      expect(keyboardBusyKind()).toBeNull();

      const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
      const app = useAppSettings();
      expect(app.busyReason.value).toBeNull();
      await app.applyAndReload('import', { 'ae64.theme': 'ember' });
      expect(reload).toHaveBeenCalledTimes(1);

      expect(pinia._s.has('mkbw')).toBe(false);
      expect('mkbw' in pinia.state.value).toBe(false);
    },
  );

  it('generic keyboard: real restoreFromBaseline blocks update while restoreRunning is true (even before exclusive/sync.hold), and allows again after mid-restore disconnect unwinds', async () => {
    desktopFlag.value = true;
    const rel: DesktopRelease & { download: ReturnType<typeof vi.fn>; install: ReturnType<typeof vi.fn> } = {
      version: '0.4.0',
      builtAt: '2026-12-21T10:00:00Z',
      download: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockResolvedValue(undefined),
    };
    bridgeMock.checkDesktop.mockResolvedValue(rel);
    bridgeMock.installKind.mockResolvedValue('installed');
    bridgeMock.otherWindowOpen.mockResolvedValue(false);

    const device = useDeviceStore();
    const update = useUpdateStore();
    const sync = useSyncStore();

    // Before generic connect: mkbw is not created yet
    expect(update.busyReason).toBeNull();
    expect(pinia._s.has('mkbw')).toBe(false);
    expect('mkbw' in pinia.state.value).toBe(false);

    await device.connectGenericMock('g75', { latencyMs: 0 });
    expect(isMkbwUiShown(device)).toBe(true);
    const mkbw = useMkbwStore();
    await waitForAutoWrites(mkbw);

    // Public Pinia state.value now has 'mkbw' after setup store creation
    expect(pinia._s.has('mkbw')).toBe(true);
    expect('mkbw' in pinia.state.value).toBe(true);

    await update.check();
    expect(update.state).toBe('available');
    expect(mkbw.restoreRunning).toBe(false);
    expect(update.busyReason).toBeNull();

    // Pause real restoreFromBaseline at Step 3 (sync.flush) BEFORE sync.hold() and BEFORE any exclusive transport call:
    // only mkbw.restoreRunning is true here (device.exclusiveActive === false, sync.held === false).
    let releaseFlush!: () => void;
    const flushGate = new Promise<void>((r) => { releaseFlush = r; });
    const origFlush = sync.flush.bind(sync);
    const flushSpy = vi.spyOn(sync, 'flush').mockImplementationOnce(async () => {
      await flushGate;
      return origFlush();
    });

    // Also pause the first transport frame inside Step 4 so we can disconnect mid-restore.
    const mock = device.transport as unknown as {
      exchange: (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;
    };
    let releaseFrame!: () => void;
    const frameGate = new Promise<void>((r) => { releaseFrame = r; });
    let frameHit = false;
    const origExchange = mock.exchange.bind(mock);
    vi.spyOn(mock, 'exchange').mockImplementation(async (frame, timeoutMs) => {
      if (!frameHit) {
        frameHit = true;
        await frameGate;
      }
      return origExchange(frame, timeoutMs);
    });

    const restorePromise = mkbw.restoreFromBaseline(0);
    await flushPromises();

    // Step 3 pause: real restoreRunning is true while neither exclusiveActive nor sync.held is set
    expect(mkbw.restoreRunning).toBe(true);
    expect(device.exclusiveActive).toBe(false);
    expect(sync.held).toBe(false);
    expect(keyboardBusyKind()).toBe('write');
    expect(update.busyReason).toBe(tr('update.busyWrite'));

    await update.apply();
    expect(update.state).toBe('available');
    expect(update.error).toBe(tr('update.busyWrite'));
    expect(rel.download).not.toHaveBeenCalled();
    expect(rel.install).not.toHaveBeenCalled();

    // Let Step 3 finish and reach Step 4 (inside the slot, holding sync.hold() and sending the first read)
    releaseFlush();
    await vi.waitFor(() => expect(frameHit).toBe(true));
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(mkbw.restoreRunning).toBe(true);
    expect(sync.held).toBe(true);
    expect(update.busyReason).toBe(tr('update.busyWrite'));

    // Disconnect the keyboard in the middle of the restore:
    // isMkbwUiShown becomes false, 'mkbw' remains in pinia.state.value, real restoreRunning follows device.connected -> false,
    // while sync.held keeps the update refused until the restore finishes unwinding.
    await device.disconnect({ flush: false });
    await nextTick();
    expect(isMkbwUiShown(device)).toBe(false);
    expect('mkbw' in pinia.state.value).toBe(true);
    expect(mkbw.restoreRunning).toBe(false);
    expect(sync.held).toBe(true);
    expect(update.busyReason).toBe(tr('update.busyWrite'));

    await update.apply();
    expect(update.state).toBe('available');
    expect(rel.download).not.toHaveBeenCalled();

    // Let the paused restore finish unwinding: both restoreRunning and sync.held clear -> busyReason reactively becomes null
    releaseFrame();
    await restorePromise.catch(() => undefined);
    await nextTick();

    expect(mkbw.restoreRunning).toBe(false);
    expect(sync.held).toBe(false);
    expect(device.exclusiveActive).toBe(false);
    expect(keyboardBusyKind()).toBeNull();
    expect(update.busyReason).toBeNull();

    // Update is now allowed and proceeds to install
    await update.apply();
    expect(rel.download).toHaveBeenCalledTimes(1);
    expect(rel.install).toHaveBeenCalledTimes(1);
    expect(update.state).toBe('installing');
  });
});
