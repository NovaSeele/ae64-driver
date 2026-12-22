// Tests for desktop self-update (DESIGN DUP §3.1–§3.5, §5, §6 DUP-1..DUP-3, DUP-8).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useCalibrationStore } from '../src/stores/calibration';
import { useSyncStore } from '../src/stores/sync';
import { useFirmwareStore } from '../src/stores/firmware';
import { useSettingsStore } from '../src/stores/settings';
import { useGamepadStore } from '../src/stores/gamepad';
import { useMkbwStore } from '../src/stores/mkbw';
import { desktopShell } from '../src/data/desktopClose';
import { pageReload, useAppSettings } from '../src/data/appSettings';
import { locale, setLocale, type Locale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import SidebarFooter from '../src/components/shell/SidebarFooter.vue';
import InstallOverlay from '../src/components/shell/InstallOverlay.vue';
import App from '../src/App.vue';
import {
  hasUnsavedDraft,
  keyboardBusyKind,
  useUpdateStore,
} from '../src/update';
import {
  announceWindow,
  CHECK_DEADLINE_MS,
  CHECK_TIMEOUT_MS,
  checkDesktop,
  DesktopUpdateError,
  DOWNLOAD_STALL_MS,
  installKind,
  openReleasePage,
  otherWindowOpen,
  RELEASES_URL,
  type DesktopRelease,
} from '../src/update/desktopUpdater';

const desktopFlag = vi.hoisted(() => ({ value: true }));
vi.mock('../src/update/desktop', () => ({
  get DESKTOP() {
    return desktopFlag.value;
  },
}));

const pluginUpdater = vi.hoisted(() => ({
  check: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-updater', () => pluginUpdater);

const pluginOpener = vi.hoisted(() => ({
  openUrl: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-opener', () => pluginOpener);

/** Store-level override hooks for desktopUpdater (when undefined, the real desktopUpdater implementation runs). */
const bridgeMock = vi.hoisted(() => ({
  checkDesktop: null as null | (() => Promise<DesktopRelease | null>),
  installKind: null as null | (() => Promise<'installed' | 'portable'>),
  openReleasePage: null as null | (() => Promise<boolean>),
  otherWindowOpen: null as null | (() => Promise<boolean>),
}));

vi.mock('../src/update/desktopUpdater', async (orig) => {
  const actual = await orig<typeof import('../src/update/desktopUpdater')>();
  return {
    ...actual,
    checkDesktop: () => (bridgeMock.checkDesktop ? bridgeMock.checkDesktop() : actual.checkDesktop()),
    installKind: () => (bridgeMock.installKind ? bridgeMock.installKind() : actual.installKind()),
    openReleasePage: () => (bridgeMock.openReleasePage ? bridgeMock.openReleasePage() : actual.openReleasePage()),
    otherWindowOpen: () => (bridgeMock.otherWindowOpen ? bridgeMock.otherWindowOpen() : actual.otherWindowOpen()),
  };
});

interface MockPluginUpdate {
  version: string;
  rawJson: Record<string, unknown>;
  download: ReturnType<typeof vi.fn>;
  install: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

function makePluginUpdate(overrides: Partial<MockPluginUpdate> = {}): MockPluginUpdate {
  return {
    version: '0.4.0',
    rawJson: { pub_date: '2026-12-21T10:00:00Z' },
    download: vi.fn().mockResolvedValue(undefined),
    install: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

interface MockRelease extends DesktopRelease {
  download: ReturnType<typeof vi.fn<(onProgress: (percent: number | null) => void) => Promise<void>>>;
  install: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

function makeRelease(overrides: Partial<MockRelease> = {}): MockRelease {
  return {
    version: '0.4.0',
    builtAt: '2026-12-21T10:00:00Z',
    download: vi.fn<(onProgress: (percent: number | null) => void) => Promise<void>>().mockResolvedValue(undefined),
    install: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ...overrides,
  };
}

const savedLocale = locale.value;
const origLocks = Object.getOwnPropertyDescriptor(Navigator.prototype, 'locks');

function restoreLocks(): void {
  if (origLocks) Object.defineProperty(navigator, 'locks', origLocks);
  else Reflect.deleteProperty(navigator, 'locks');
}

function installSharedLocks(initialHeld: string[] = []) {
  const held = [...initialHeld];
  const requests: { name: string; opts: unknown }[] = [];
  const locks = {
    request: vi.fn((name: string, opts: { mode?: string }, cb: () => Promise<void>) => {
      requests.push({ name, opts });
      held.push(name);
      return Promise.resolve(cb());
    }),
    query: vi.fn(async () => ({
      held: held.map((name) => ({ name, mode: 'shared' })),
    })),
    held,
    requests,
  };
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true, writable: true });
  return locks;
}

let currentPinia: ReturnType<typeof createPinia> | null = null;

function freshPinia() {
  (currentPinia as unknown as { _e?: { stop(): void } } | null)?._e?.stop();
  currentPinia = createPinia();
  setActivePinia(currentPinia);
  return currentPinia;
}

beforeEach(() => {
  desktopFlag.value = true;
  bridgeMock.checkDesktop = null;
  bridgeMock.installKind = null;
  bridgeMock.openReleasePage = null;
  bridgeMock.otherWindowOpen = null;
  pluginUpdater.check.mockReset();
  pluginOpener.openUrl.mockReset();
  freshPinia();
  Reflect.deleteProperty(navigator, 'serviceWorker');
  restoreLocks();
  locale.value = 'vi';
});

afterEach(() => {
  (currentPinia as unknown as { _e?: { stop(): void } } | null)?._e?.stop();
  currentPinia = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restoreLocks();
  Reflect.deleteProperty(navigator, 'serviceWorker');
  document.body.innerHTML = '';
  locale.value = savedLocale;
});

// ================================================================== 1. desktopUpdater.ts (§3.1 & DUP-8)

describe('3.1 desktopUpdater.ts bridge', () => {
  it('checkDesktop passes 15 s timeout, extracts version and string pub_date, returns null when up to date, and closes superseded Update objects', async () => {
    const u1 = makePluginUpdate({ version: '0.4.0', rawJson: { pub_date: '2026-12-21T10:00:00Z' } });
    pluginUpdater.check.mockResolvedValueOnce(u1);
    const r1 = await checkDesktop();
    expect(pluginUpdater.check).toHaveBeenCalledWith({ timeout: CHECK_TIMEOUT_MS });
    expect(r1?.version).toBe('0.4.0');
    expect(r1?.builtAt).toBe('2026-12-21T10:00:00Z');
    expect(u1.close).not.toHaveBeenCalled();

    // Non-string pub_date -> '' and closes u1
    const u2 = makePluginUpdate({ version: '0.5.0', rawJson: { pub_date: 12345 } });
    pluginUpdater.check.mockResolvedValueOnce(u2);
    const r2 = await checkDesktop();
    expect(u1.close).toHaveBeenCalledTimes(1);
    expect(r2?.version).toBe('0.5.0');
    expect(r2?.builtAt).toBe('');

    // Null result closes u2
    pluginUpdater.check.mockResolvedValueOnce(null);
    expect(await checkDesktop()).toBeNull();
    expect(u2.close).toHaveBeenCalledTimes(1);

    // Rejection wraps as DesktopUpdateError('reach')
    pluginUpdater.check.mockRejectedValueOnce(new Error('dns failed'));
    await expect(checkDesktop()).rejects.toMatchObject({
      name: 'DesktopUpdateError',
      kind: 'reach',
    });
  });

  it('DUP-8: checkDesktop enforces a 20 s JS deadline and closes a late-resolving Update', async () => {
    vi.useFakeTimers();
    let resolveLate!: (u: MockPluginUpdate) => void;
    pluginUpdater.check.mockImplementationOnce(() => new Promise((r) => { resolveLate = r; }));

    const p = checkDesktop();
    const caught = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(CHECK_DEADLINE_MS - 1);
    // Still pending before 20 s
    let settled = false;
    void p.then(() => { settled = true; }, () => { settled = true; });
    await flushPromises();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const err = await caught;
    expect(err).toBeInstanceOf(DesktopUpdateError);
    expect((err as DesktopUpdateError).kind).toBe('reach');

    // Late Update resolving after deadline must be closed immediately
    const lateUpdate = makePluginUpdate();
    resolveLate(lateUpdate);
    await flushPromises();
    expect(lateUpdate.close).toHaveBeenCalledTimes(1);
  });

  it('download passes no timeout, reports monotonic whole-number percentages only on change, and null when contentLength is unknown', async () => {
    const u = makePluginUpdate({
      download: vi.fn(async (onEvent: (ev: unknown) => void, opts?: unknown) => {
        expect(opts).toBeUndefined();
        onEvent({ event: 'Started', data: { contentLength: 1000 } });
        onEvent({ event: 'Progress', data: { chunkLength: 100 } }); // 10%
        onEvent({ event: 'Progress', data: { chunkLength: 5 } });   // 10.5% -> still 10%, not emitted
        onEvent({ event: 'Progress', data: { chunkLength: 400 } }); // 50.5% -> 50%
        onEvent({ event: 'Progress', data: { chunkLength: -50 } }); // never decreases
        onEvent({ event: 'Progress', data: { chunkLength: 600 } }); // 110.5% -> clamped 100%
        onEvent({ event: 'Finished' });                              // already 100%, not emitted again
      }),
    });
    pluginUpdater.check.mockResolvedValueOnce(u);
    const rel = (await checkDesktop())!;
    const seen: (number | null)[] = [];
    await rel.download((pct) => seen.push(pct));
    expect(seen).toEqual([0, 10, 50, 100]);

    // Unknown contentLength -> emits null once
    const uUnknown = makePluginUpdate({
      download: vi.fn(async (onEvent: (ev: unknown) => void) => {
        onEvent({ event: 'Started', data: {} });
        onEvent({ event: 'Progress', data: { chunkLength: 256 } });
        onEvent({ event: 'Progress', data: { chunkLength: 256 } });
        onEvent({ event: 'Finished' });
      }),
    });
    pluginUpdater.check.mockResolvedValueOnce(uUnknown);
    const rel2 = (await checkDesktop())!;
    const seen2: (number | null)[] = [];
    await rel2.download((pct) => seen2.push(pct));
    expect(seen2).toEqual([null]);
  });

  it('download classifies signature errors vs reach errors, and install rejects with DesktopUpdateError(install)', async () => {
    for (const msg of [
      'invalid minisign header', 'Signature mismatch', 'bad Public Key',
      'The update was signed for version 0.4.1 but the update endpoint announced version 9.9.9. The endpoint response may have been tampered with to force installing a different release.',
    ]) {
      const u = makePluginUpdate({ download: vi.fn().mockRejectedValue(new Error(msg)) });
      pluginUpdater.check.mockResolvedValueOnce(u);
      const rel = (await checkDesktop())!;
      await expect(rel.download(() => undefined)).rejects.toMatchObject({ kind: 'signature' });
    }

    const uNet = makePluginUpdate({ download: vi.fn().mockRejectedValue(new Error('connection reset')) });
    pluginUpdater.check.mockResolvedValueOnce(uNet);
    const relNet = (await checkDesktop())!;
    await expect(relNet.download(() => undefined)).rejects.toMatchObject({ kind: 'reach' });

    const uInst = makePluginUpdate({ install: vi.fn().mockRejectedValue(new Error('access denied')) });
    pluginUpdater.check.mockResolvedValueOnce(uInst);
    const relInst = (await checkDesktop())!;
    await expect(relInst.install()).rejects.toMatchObject({ kind: 'install' });
  });

  it('DUP-8: download stalls after 60 s with no bytes, closes Update, ignores late events, and resets timer on real bytes', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: unknown) => void;
    let resolveDl!: () => void;
    const u = makePluginUpdate({
      download: vi.fn((cb: (ev: unknown) => void) => {
        emitEvent = cb;
        return new Promise<void>((r) => { resolveDl = r; });
      }),
    });
    pluginUpdater.check.mockResolvedValueOnce(u);
    const rel = (await checkDesktop())!;

    const seen: (number | null)[] = [];
    const dlPromise = rel.download((pct) => seen.push(pct));
    const caught = dlPromise.catch((e) => e);

    emitEvent({ event: 'Started', data: { contentLength: 100 } });
    // Real bytes at 50 s reset the 60 s timer
    await vi.advanceTimersByTimeAsync(50_000);
    emitEvent({ event: 'Progress', data: { chunkLength: 25 } });
    expect(seen).toEqual([0, 25]);

    // 0-byte chunk at +30 s must NOT reset the timer
    await vi.advanceTimersByTimeAsync(DOWNLOAD_STALL_MS / 2);
    emitEvent({ event: 'Progress', data: { chunkLength: 0 } });
    await vi.advanceTimersByTimeAsync(DOWNLOAD_STALL_MS / 2 - 1);
    expect(u.close).not.toHaveBeenCalled();

    // At 60 s after the last real byte -> stall!
    await vi.advanceTimersByTimeAsync(1);
    const err = await caught;
    expect(err).toBeInstanceOf(DesktopUpdateError);
    expect((err as DesktopUpdateError).kind).toBe('reach');
    expect(u.close).toHaveBeenCalledTimes(1);

    // Late events / resolution from the old download are ignored
    emitEvent({ event: 'Progress', data: { chunkLength: 50 } });
    emitEvent({ event: 'Finished' });
    resolveDl();
    await flushPromises();
    expect(seen).toEqual([0, 25]);
  });

  it('installKind invokes install_kind and falls back to portable on any failure or unknown value', async () => {
    const spy = vi.spyOn(desktopShell, 'get');
    spy.mockReturnValue({ invoke: vi.fn().mockResolvedValue('installed') });
    expect(await installKind()).toBe('installed');

    spy.mockReturnValue({ invoke: vi.fn().mockResolvedValue('portable') });
    expect(await installKind()).toBe('portable');

    spy.mockReturnValue({ invoke: vi.fn().mockResolvedValue('weird') });
    expect(await installKind()).toBe('portable');

    spy.mockReturnValue({ invoke: vi.fn().mockRejectedValue(new Error('ipc fail')) });
    expect(await installKind()).toBe('portable');

    spy.mockReturnValue(null);
    expect(await installKind()).toBe('portable');
  });

  it('openReleasePage opens RELEASES_URL via opener and returns false when it fails', async () => {
    pluginOpener.openUrl.mockResolvedValueOnce(undefined);
    expect(await openReleasePage()).toBe(true);
    expect(pluginOpener.openUrl).toHaveBeenCalledWith(RELEASES_URL);

    pluginOpener.openUrl.mockRejectedValueOnce(new Error('blocked'));
    expect(await openReleasePage()).toBe(false);
  });

  it('announceWindow holds shared ae64-app-window lock once; otherWindowOpen detects > 1 held locks and handles missing API', async () => {
    // Missing Web Locks -> false
    expect(await otherWindowOpen()).toBe(false);

    const locks = installSharedLocks();
    announceWindow();
    announceWindow(); // second call on same manager must not double-acquire
    expect(locks.requests).toEqual([{ name: 'ae64-app-window', opts: { mode: 'shared' } }]);
    expect(await otherWindowOpen()).toBe(false);

    // Second window holds the same shared lock
    locks.held.push('ae64-app-window');
    expect(await otherWindowOpen()).toBe(true);

    // query() error -> false
    locks.query.mockRejectedValueOnce(new Error('denied'));
    expect(await otherWindowOpen()).toBe(false);
  });

  it('source guard: only desktopUpdater.ts imports plugin-updater, both dynamic imports are folded out of web builds, and main.ts announces only on desktop', () => {
    const srcFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts') || entry.name.endsWith('.vue')) srcFiles.push(full);
      }
    };
    walk(path.resolve('src'));

    const root = path.resolve('src');
    const updaterImporters = srcFiles
      .filter((f) => fs.readFileSync(f, 'utf8').includes('@tauri-apps/plugin-updater'))
      .map((f) => `src${f.slice(root.length).replace(/\\/g, '/')}`);
    expect(updaterImporters).toEqual(['src/update/desktopUpdater.ts']);

    const src = fs.readFileSync(path.resolve('src/update/desktopUpdater.ts'), 'utf8');
    const guard = "(typeof __DESKTOP__ !== 'undefined' && __DESKTOP__) || import.meta.env.MODE === 'test'";
    // Both checkDesktop and openReleasePage have the written-out guard before their dynamic import
    expect(src.split(guard).length - 1).toBeGreaterThanOrEqual(2);
    expect(src.indexOf(guard)).toBeLessThan(src.indexOf("import('@tauri-apps/plugin-updater')"));
    expect(src.lastIndexOf(guard)).toBeLessThan(src.indexOf("import('@tauri-apps/plugin-opener')"));

    const mainTs = fs.readFileSync(path.resolve('src/main.ts'), 'utf8');
    expect(mainTs).toContain('if (DESKTOP) announceWindow();');
  });
});

// ================================================================== 2. Desktop store flows (§3.2, §5, §6)

describe('3.2 & 6 desktop update store', () => {
  function setupDesktop(rel: DesktopRelease | null = makeRelease(), kind: 'installed' | 'portable' = 'installed') {
    const checkMock = vi.fn().mockResolvedValue(rel);
    const kindMock = vi.fn().mockResolvedValue(kind);
    const openMock = vi.fn().mockResolvedValue(true);
    const otherMock = vi.fn().mockResolvedValue(false);
    bridgeMock.checkDesktop = checkMock;
    bridgeMock.installKind = kindMock;
    bridgeMock.openReleasePage = openMock;
    bridgeMock.otherWindowOpen = otherMock;
    return { checkMock, kindMock, openMock, otherMock };
  }

  it('manual check: finds release (even if semver string looks lower — plugin decides), finds nothing, and maps check failure to errReach', async () => {
    const rel = makeRelease({ version: '0.0.1', builtAt: '2026-12-21T08:00:00Z' });
    setupDesktop(rel, 'installed');
    const store = useUpdateStore();

    await store.check();
    expect(store.state).toBe('available');
    expect(store.availableInfo).toEqual({ version: '0.0.1', builtAt: '2026-12-21T08:00:00Z' });
    expect(store.portable).toBe(false);
    expect(store.foundQuietly).toBe(false);

    // Up to date
    setupDesktop(null);
    await store.check();
    expect(store.state).toBe('upToDate');
    expect(store.availableInfo).toBeNull();

    // Check failure -> errReach, applyFailed false
    bridgeMock.checkDesktop = vi.fn().mockRejectedValue(new DesktopUpdateError('reach', 'timeout'));
    await store.check();
    expect(store.state).toBe('error');
    expect(store.applyFailed).toBe(false);
    expect(store.error).toBe(tr('update.errReach'));
  });

  it('quiet check on desktop stays silent on failure and sets portable flag on find', async () => {
    vi.useFakeTimers();
    const store = useUpdateStore();
    bridgeMock.checkDesktop = vi.fn().mockRejectedValue(new DesktopUpdateError('reach', 'offline'));
    await store.checkQuietly();
    expect(store.state).toBe('idle');
    expect(store.error).toBeNull();

    vi.advanceTimersByTime(31 * 60 * 1000);
    setupDesktop(makeRelease({ version: '0.4.0' }), 'portable');
    await store.checkQuietly();
    expect(store.state).toBe('available');
    expect(store.foundQuietly).toBe(true);
    expect(store.portable).toBe(true);
  });

  it('DUP-2 & DUP-3: apply runs in order otherWindowOpen -> flush -> download -> otherWindowOpen -> flush -> sync checks/holds -> install in same tick', async () => {
    const order: string[] = [];
    const rel = makeRelease({
      download: vi.fn(async (onProgress: (p: number | null) => void) => {
        order.push('download:start');
        onProgress(0);
        onProgress(55);
        onProgress(100);
        order.push('download:end');
      }),
      install: vi.fn(async () => {
        order.push(`install:state=${store.state}:held=${sync.held}:excl=${device.exclusiveActive}`);
      }),
    });
    const { otherMock } = setupDesktop(rel, 'installed');
    otherMock.mockImplementation(async () => {
      order.push('otherWindowOpen');
      return false;
    });

    const store = useUpdateStore();
    const sync = useSyncStore();
    const device = useDeviceStore();
    vi.spyOn(sync, 'flush').mockImplementation(async () => {
      order.push('flush');
    });

    await store.check();
    await store.apply();

    expect(order).toEqual([
      'otherWindowOpen',
      'flush',
      'download:start',
      'download:end',
      'otherWindowOpen',
      'flush',
      'install:state=installing:held=true:excl=true',
    ]);
    expect(store.progress).toBe(100);
    expect(store.state).toBe('installing');
  });

  it('deferred then reloadNow installs without a second download, and refusal keeps deferred with error', async () => {
    const rel = makeRelease();
    const { otherMock } = setupDesktop(rel, 'installed');
    // Pre-download check clear, post-download check sees another window
    otherMock
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const store = useUpdateStore();
    await store.check();
    await store.apply();

    expect(store.state).toBe('deferred');
    expect(store.deferredVersion).toBe('0.4.0');
    expect(store.error).toBe(tr('update.busyOtherWindow'));
    expect(rel.download).toHaveBeenCalledTimes(1);
    expect(rel.install).not.toHaveBeenCalled();

    // Still another window open -> reloadNow stays deferred with error
    await store.reloadNow();
    expect(store.state).toBe('deferred');
    expect(store.error).toBe(tr('update.busyOtherWindow'));
    expect(rel.download).toHaveBeenCalledTimes(1);
    expect(rel.install).not.toHaveBeenCalled();

    // Other window closed -> reloadNow installs with NO second download
    await store.reloadNow();
    expect(store.state).toBe('installing');
    expect(rel.download).toHaveBeenCalledTimes(1);
    expect(rel.install).toHaveBeenCalledTimes(1);
  });

  it('signature, reach, and install failures set error state, applyFailed true, and exact texts; Try again checks again', async () => {
    for (const [kind, key] of [
      ['signature', 'update.errSignature'],
      ['reach', 'update.errReach'],
    ] as const) {
      freshPinia();
      const rel = makeRelease({
        download: vi.fn().mockRejectedValue(new DesktopUpdateError(kind, 'boom')),
      });
      setupDesktop(rel, 'installed');
      const store = useUpdateStore();
      await store.check();
      await store.apply();
      expect(store.state).toBe('error');
      expect(store.applyFailed).toBe(true);
      expect(store.error).toBe(tr(key));
      expect(rel.install).not.toHaveBeenCalled();
    }

    // Install failure -> errInstall, then Try again (check) checks again
    setActivePinia(createPinia());
    const relFail = makeRelease({
      install: vi.fn().mockRejectedValue(new DesktopUpdateError('install', 'spawn failed')),
    });
    const { checkMock } = setupDesktop(relFail, 'installed');
    const store = useUpdateStore();
    await store.check();
    await store.apply();
    expect(store.state).toBe('error');
    expect(store.applyFailed).toBe(true);
    expect(store.error).toBe(tr('update.errInstall'));

    await store.check();
    expect(checkMock).toHaveBeenCalledTimes(2);
    expect(store.state).toBe('available');
    expect(store.applyFailed).toBe(false);
  });

  it('portable never downloads or installs: apply opens release page, false -> error with errInstall', async () => {
    const rel = makeRelease();
    const { openMock } = setupDesktop(rel, 'portable');
    const store = useUpdateStore();
    await store.check();
    expect(store.portable).toBe(true);

    await store.apply();
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(rel.download).not.toHaveBeenCalled();
    expect(rel.install).not.toHaveBeenCalled();
    expect(store.state).toBe('available');

    openMock.mockResolvedValueOnce(false);
    await store.apply();
    expect(store.state).toBe('error');
    expect(store.applyFailed).toBe(true);
    expect(store.error).toBe(tr('update.errInstall'));
    expect(rel.download).not.toHaveBeenCalled();
  });

  it('double click during otherWindowOpen or downloading never starts two downloads', async () => {
    let resolveWin!: (v: boolean) => void;
    let resolveDl!: () => void;
    const rel = makeRelease({
      download: vi.fn(() => new Promise<void>((r) => { resolveDl = r; })),
    });
    const { otherMock } = setupDesktop(rel, 'installed');
    otherMock
      .mockImplementationOnce(() => new Promise<boolean>((r) => { resolveWin = r; }))
      .mockResolvedValue(false);

    const store = useUpdateStore();
    await store.check();

    const p1 = store.apply();
    const p2 = store.apply(); // second click while otherWindowOpen is pending
    resolveWin(false);
    await flushPromises();
    expect(store.state).toBe('downloading');

    const p3 = store.apply(); // third click while downloading
    resolveDl();
    await Promise.all([p1, p2, p3]);

    expect(rel.download).toHaveBeenCalledTimes(1);
    expect(rel.install).toHaveBeenCalledTimes(1);
  });

  it('DUP-3: an edit enqueued during installing is NOT sent; after a rejected install it IS sent and holds are released', async () => {
    let rejectInstall!: (e: Error) => void;
    const rel = makeRelease({
      install: vi.fn(() => new Promise<void>((_res, rej) => { rejectInstall = rej; })),
    });
    setupDesktop(rel, 'installed');

    const device = useDeviceStore();
    await device.connectDemo('max');
    vi.useFakeTimers();
    try {
      const sync = useSyncStore();
      const store = useUpdateStore();

      await store.check();
      const applyPromise = store.apply();
      await vi.advanceTimersByTimeAsync(0);
      await flushPromises();

      expect(store.state).toBe('installing');
      expect(sync.held).toBe(true);
      expect(device.exclusiveActive).toBe(true);

      // Enqueue a write while installing -> must NOT be sent
      const write = vi.fn().mockResolvedValue(undefined);
      sync.enqueue({ key: 'test:key', label: 'Test key', write });
      await vi.advanceTimersByTimeAsync(2000);
      await flushPromises();
      expect(write).not.toHaveBeenCalled();

      // Install rejects -> holds released, state 'error', queued edit now flushes and writes!
      rejectInstall(new DesktopUpdateError('install', 'cancelled'));
      await applyPromise;

      expect(store.state).toBe('error');
      expect(store.error).toBe(tr('update.errInstall'));
      expect(sync.held).toBe(false);
      expect(device.exclusiveActive).toBe(false);

      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await device.disconnect({ flush: false });
    }
  });
});

// ================================================================== 3. Safety matrix (§5 & §6 DUP-1, DUP-2)

describe('5 & 6 safety checks: every busy reason, drafts, and races (desktop and web)', () => {
  type BusyCase = {
    name: string;
    expectedKey: 'update.busyFirmware' | 'update.busyCalibration' | 'update.busyWrite';
    expectedAppKey: 'update.busyFirmware' | 'appcfg.busyCal' | 'appcfg.busyWrite' | null;
    activate: () => () => void;
  };

  function makeBusyCases(): BusyCase[] {
    return [
      {
        name: 'firmware active',
        expectedKey: 'update.busyFirmware',
        expectedAppKey: 'update.busyFirmware',
        activate: () => {
          const fw = useFirmwareStore();
          fw.active = true;
          return () => { fw.active = false; };
        },
      },
      {
        name: 'calibration running',
        expectedKey: 'update.busyCalibration',
        expectedAppKey: 'appcfg.busyCal',
        activate: () => {
          const cal = useCalibrationStore();
          cal.phase = 'running';
          return () => { cal.phase = 'idle'; };
        },
      },
      {
        name: 'calibration stopFailed',
        expectedKey: 'update.busyCalibration',
        expectedAppKey: 'appcfg.busyCal',
        activate: () => {
          const cal = useCalibrationStore();
          cal.stopFailed = true;
          return () => { cal.stopFailed = false; };
        },
      },
      {
        name: 'device staleCalibration',
        expectedKey: 'update.busyCalibration',
        expectedAppKey: 'appcfg.busyCal',
        activate: () => {
          const dev = useDeviceStore();
          dev.staleCalibration = true;
          return () => { dev.staleCalibration = false; };
        },
      },
      {
        name: 'device calibrationLocked()',
        expectedKey: 'update.busyCalibration',
        expectedAppKey: 'appcfg.busyCal',
        activate: () => {
          const spy = vi.spyOn(useDeviceStore(), 'calibrationLocked').mockReturnValue(true);
          return () => { spy.mockRestore(); };
        },
      },
      {
        name: 'device exclusiveActive',
        expectedKey: 'update.busyWrite',
        expectedAppKey: 'appcfg.busyWrite',
        activate: () => useDeviceStore().holdExclusive(),
      },
      {
        name: 'settings pollingState applying',
        expectedKey: 'update.busyWrite',
        expectedAppKey: 'appcfg.busyWrite',
        activate: () => {
          const s = useSettingsStore();
          s.pollingState = 'applying';
          return () => { s.pollingState = 'idle'; };
        },
      },
      {
        name: 'settings pollingState reconnecting',
        expectedKey: 'update.busyWrite',
        expectedAppKey: 'appcfg.busyWrite',
        activate: () => {
          const s = useSettingsStore();
          s.pollingState = 'reconnecting';
          return () => { s.pollingState = 'idle'; };
        },
      },
      {
        name: 'gamepad usbBusy',
        expectedKey: 'update.busyWrite',
        expectedAppKey: 'appcfg.busyWrite',
        activate: () => {
          const gp = useGamepadStore();
          gp.usbBusy = true;
          return () => { gp.usbBusy = false; };
        },
      },
      {
        name: 'mkbw restoreRunning',
        expectedKey: 'update.busyWrite',
        expectedAppKey: 'appcfg.busyWrite',
        activate: () => {
          const spy = vi.spyOn(useMkbwStore(), 'restoreRunning', 'get').mockReturnValue(true);
          return () => { spy.mockRestore(); };
        },
      },
      {
        name: 'firmware axRestoring',
        expectedKey: 'update.busyWrite',
        expectedAppKey: 'appcfg.busyWrite',
        activate: () => {
          const fw = useFirmwareStore();
          fw.axRestoring = true;
          return () => { fw.axRestoring = false; };
        },
      },
      {
        name: 'sync held (backup restore)',
        expectedKey: 'update.busyWrite',
        expectedAppKey: null,
        activate: () => useSyncStore().hold(),
      },
    ];
  }

  it('every busy reason is caught by keyboardBusyKind(), appSettings.ts, and desktop apply() both before and after download', async () => {
    for (const c of makeBusyCases()) {
      // 1) Shared kind + appSettings + desktop before download
      freshPinia();
      desktopFlag.value = true;
      const rel1 = makeRelease();
      bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel1);
      bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
      bridgeMock.otherWindowOpen = vi.fn().mockResolvedValue(false);
      const store1 = useUpdateStore();
      const app = useAppSettings();
      await store1.check();

      const clear1 = c.activate();
      try {
        if (c.expectedAppKey !== null) {
          expect(keyboardBusyKind(), `${c.name}: kind`).not.toBeNull();
          expect(app.busyNow(), `${c.name}: appSettings`).toBe(tr(c.expectedAppKey));
        }
        await store1.apply();
        expect(store1.state, `${c.name}: before download`).toBe('available');
        expect(store1.error, `${c.name}: before download error`).toBe(tr(c.expectedKey));
        expect(rel1.download, `${c.name}: no download`).not.toHaveBeenCalled();
        expect(rel1.install, `${c.name}: no install`).not.toHaveBeenCalled();
      } finally {
        clear1();
        await nextTick();
      }
      expect(keyboardBusyKind(), `${c.name}: cleared`).toBeNull();
      expect(store1.busyReason, `${c.name}: store cleared`).toBeNull();

      // 2) Desktop after download (activated during download) -> deferred with reason, no install
      freshPinia();
      desktopFlag.value = true;
      const cleanups: (() => void)[] = [];
      const rel2 = makeRelease({
        download: vi.fn(async () => {
          cleanups.push(c.activate());
        }),
      });
      bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel2);
      bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
      bridgeMock.otherWindowOpen = vi.fn().mockResolvedValue(false);
      const store2 = useUpdateStore();
      await store2.check();
      try {
        await store2.apply();
        expect(store2.state, `${c.name}: after download`).toBe('deferred');
        expect(store2.error, `${c.name}: after download error`).toBe(tr(c.expectedKey));
        expect(rel2.install, `${c.name}: no install after download`).not.toHaveBeenCalled();
      } finally {
        cleanups.forEach((fn) => fn());
        await nextTick();
      }
    }
  });

  it('web apply() also refuses every busy reason before and after download (with error=null on web deferred)', async () => {
    const origLocation = window.location;
    for (const c of makeBusyCases()) {
      // Before download
      freshPinia();
      desktopFlag.value = false;
      const reload1 = vi.fn();
      Object.defineProperty(window, 'location', { value: { ...origLocation, reload: reload1 }, writable: true, configurable: true });
      const store1 = useUpdateStore();
      store1.availableInfo = { version: '99.0.0', builtAt: '' };
      store1.state = 'available';

      const clear1 = c.activate();
      try {
        await store1.apply();
        expect(store1.state, `web before/${c.name}`).toBe('available');
        expect(store1.error, `web before/${c.name}`).toBe(tr(c.expectedKey));
        expect(reload1, `web before/${c.name}`).not.toHaveBeenCalled();
      } finally {
        clear1();
        await nextTick();
      }

      // After download (activated during SW apply)
      freshPinia();
      desktopFlag.value = false;
      const reload2 = vi.fn();
      Object.defineProperty(window, 'location', { value: { ...origLocation, reload: reload2 }, writable: true, configurable: true });
      const cleanups: (() => void)[] = [];
      Object.defineProperty(navigator, 'serviceWorker', {
        value: {
          controller: {
            postMessage: vi.fn((msg: { type: string }, ports: MessagePort[]) => {
              if (msg.type === 'apply') {
                cleanups.push(c.activate());
                ports[0].postMessage({ ok: true });
              }
            }),
          },
          ready: Promise.resolve({}),
        },
        configurable: true,
      });
      const store2 = useUpdateStore();
      store2.availableInfo = { version: '99.0.0', builtAt: '' };
      store2.state = 'available';
      try {
        await store2.apply();
        expect(store2.state, `web after/${c.name}`).toBe('deferred');
        expect(store2.error, `web after/${c.name}`).toBeNull();
        expect(reload2, `web after/${c.name}`).not.toHaveBeenCalled();
      } finally {
        cleanups.forEach((fn) => fn());
        await nextTick();
        Reflect.deleteProperty(navigator, 'serviceWorker');
      }
    }
    Object.defineProperty(window, 'location', { value: origLocation, writable: true, configurable: true });
  });

  it('appSettings.ts refuses applyAndReload when mkbw.restoreRunning is true', async () => {
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    const spy = vi.spyOn(useMkbwStore(), 'restoreRunning', 'get').mockReturnValue(true);
    const app = useAppSettings();
    try {
      await expect(app.applyAndReload('reset')).rejects.toThrow(tr('appcfg.busyWrite'));
      expect(reload).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('DUP-1: unsaved draft (beforeunload prevented) blocks desktop before download and before install, but does not block web', async () => {
    let dirty = true;
    const onBeforeUnload = (e: Event) => {
      if (!dirty) return;
      e.preventDefault();
      (e as BeforeUnloadEvent).returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    try {
      expect(hasUnsavedDraft()).toBe(true);

      // Desktop before download
      const rel1 = makeRelease();
      bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel1);
      bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
      bridgeMock.otherWindowOpen = vi.fn().mockResolvedValue(false);
      const store1 = useUpdateStore();
      await store1.check();
      await store1.apply();
      expect(store1.state).toBe('available');
      expect(store1.error).toBe(tr('update.busyDraft'));
      expect(rel1.download).not.toHaveBeenCalled();
      expect(rel1.install).not.toHaveBeenCalled();

      // Desktop after download (draft created while downloading)
      dirty = false;
      freshPinia();
      const rel2 = makeRelease({
        download: vi.fn(async () => { dirty = true; }),
      });
      bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel2);
      bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
      bridgeMock.otherWindowOpen = vi.fn().mockResolvedValue(false);
      const store2 = useUpdateStore();
      await store2.check();
      await store2.apply();
      expect(store2.state).toBe('deferred');
      expect(store2.error).toBe(tr('update.busyDraft'));
      expect(rel2.install).not.toHaveBeenCalled();

      // Clearing draft lets reloadNow install
      dirty = false;
      await store2.reloadNow();
      expect(store2.state).toBe('installing');
      expect(rel2.install).toHaveBeenCalledTimes(1);

      // Web does NOT block on beforeunload (browser handles it)
      dirty = true;
      freshPinia();
      desktopFlag.value = false;
      const origLocation = window.location;
      const reload = vi.fn();
      Object.defineProperty(window, 'location', { value: { ...origLocation, reload }, writable: true, configurable: true });
      try {
        const webStore = useUpdateStore();
        webStore.availableInfo = { version: '99.0.0', builtAt: '' };
        webStore.state = 'available';
        await webStore.apply();
        expect(reload).toHaveBeenCalledTimes(1);
      } finally {
        Object.defineProperty(window, 'location', { value: origLocation, writable: true, configurable: true });
      }
    } finally {
      window.removeEventListener('beforeunload', onBeforeUnload);
    }
  });

  it('DUP-2: app turning busy during otherWindowOpen() blocks both before download and before install', async () => {
    // Before download: calibration starts while otherWindowOpen() awaits
    let resolveWin!: (v: boolean) => void;
    const rel1 = makeRelease();
    bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel1);
    bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
    bridgeMock.otherWindowOpen = vi.fn(() => new Promise<boolean>((r) => { resolveWin = r; }));

    const store1 = useUpdateStore();
    await store1.check();
    const p1 = store1.apply();
    useCalibrationStore().phase = 'running';
    resolveWin(false);
    await p1;
    expect(store1.state).toBe('available');
    expect(store1.error).toBe(tr('update.busyCalibration'));
    expect(rel1.download).not.toHaveBeenCalled();
    expect(rel1.install).not.toHaveBeenCalled();

    // Before install (post-download): exclusive write starts while second otherWindowOpen() awaits
    setActivePinia(createPinia());
    let resolveWin2!: (v: boolean) => void;
    const rel2 = makeRelease();
    bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel2);
    bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
    const otherMock = vi.fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(() => new Promise<boolean>((r) => { resolveWin2 = r; }));
    bridgeMock.otherWindowOpen = otherMock;

    const store2 = useUpdateStore();
    await store2.check();
    const p2 = store2.apply();
    await vi.waitFor(() => expect(otherMock).toHaveBeenCalledTimes(2));
    const releaseExcl = useDeviceStore().holdExclusive();
    try {
      resolveWin2(false);
      await p2;
      expect(store2.state).toBe('deferred');
      expect(store2.error).toBe(tr('update.busyWrite'));
      expect(rel2.install).not.toHaveBeenCalled();
    } finally {
      releaseExcl();
    }
  });

  it('DUP-2: an edit queued while sync.flush() ran is caught synchronously right before install', async () => {
    const rel = makeRelease();
    bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel);
    bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
    bridgeMock.otherWindowOpen = vi.fn().mockResolvedValue(false);

    const store = useUpdateStore();
    const sync = useSyncStore();
    let flushCount = 0;
    vi.spyOn(sync, 'flush').mockImplementation(async () => {
      flushCount++;
      if (flushCount === 2) {
        // Simulate an edit arriving while the pre-install flush ran (sync.ts:2088 leaves queued.size > 0)
        sync.enqueue({ key: 'late:edit', label: 'Late edit', write: vi.fn() });
      }
    });

    await store.check();
    await store.apply();

    expect(store.state).toBe('deferred');
    expect(store.error).toBe(tr('update.busyWrite'));
    expect(rel.install).not.toHaveBeenCalled();
  });

  it('microtask gap: a job waking from the same sync.flush() and taking sync.hold() one microtask later defers install', async () => {
    const rel = makeRelease();
    bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel);
    bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
    bridgeMock.otherWindowOpen = vi.fn().mockResolvedValue(false);

    const store = useUpdateStore();
    const sync = useSyncStore();
    let flushCount = 0;
    let releaseHold: (() => void) | null = null;
    vi.spyOn(sync, 'flush').mockImplementation(() => {
      flushCount++;
      if (flushCount === 2) {
        // Shared flush promise: runDesktopInstall awaits it first, and a competing job (e.g. applyRestore)
        // wakes one microtask later and takes sync.hold().
        const shared = Promise.resolve();
        queueMicrotask(() => {
          void shared.then(() => {
            releaseHold = sync.hold();
          });
        });
        return shared;
      }
      return Promise.resolve();
    });

    await store.check();
    try {
      await store.apply();
      expect(store.state).toBe('deferred');
      expect(store.error).toBe(tr('update.busyWrite'));
      expect(rel.install).not.toHaveBeenCalled();
    } finally {
      (releaseHold as (() => void) | null)?.();
    }
  });

  it('web: an edit queued while sync.flush() runs stops reload in readyToReload() (deferred, error null) and reloadNow(), without looping', async () => {
    const origLocation = window.location;

    // 1) Web apply() -> readyToReload()
    freshPinia();
    desktopFlag.value = false;
    const reload1 = vi.fn();
    Object.defineProperty(window, 'location', { value: { ...origLocation, reload: reload1 }, writable: true, configurable: true });
    try {
      const store1 = useUpdateStore();
      const sync1 = useSyncStore();
      store1.availableInfo = { version: '99.0.0', builtAt: '' };
      store1.state = 'available';
      let calls1 = 0;
      const flushSpy1 = vi.spyOn(sync1, 'flush').mockImplementation(async () => {
        calls1++;
        if (calls1 === 2) {
          // Second flush is readyToReload(): enqueue an edit during it
          sync1.enqueue({ key: 'web:late1', label: 'Late edit', write: vi.fn() });
        }
      });

      await store1.apply();
      expect(store1.state).toBe('deferred');
      expect(store1.deferredVersion).toBe('99.0.0');
      expect(store1.error).toBeNull();
      expect(reload1).not.toHaveBeenCalled();
      expect(flushSpy1).toHaveBeenCalledTimes(2); // no loop
    } finally {
      Object.defineProperty(window, 'location', { value: origLocation, writable: true, configurable: true });
    }

    // 2) Web reloadNow()
    freshPinia();
    desktopFlag.value = false;
    const reload2 = vi.fn();
    Object.defineProperty(window, 'location', { value: { ...origLocation, reload: reload2 }, writable: true, configurable: true });
    try {
      const store2 = useUpdateStore();
      const sync2 = useSyncStore();
      store2.state = 'deferred';
      store2.deferredVersion = '99.0.0';
      const flushSpy2 = vi.spyOn(sync2, 'flush').mockImplementation(async () => {
        sync2.enqueue({ key: 'web:late2', label: 'Late edit', write: vi.fn() });
      });

      await store2.reloadNow();
      expect(reload2).not.toHaveBeenCalled();
      expect(flushSpy2).toHaveBeenCalledTimes(1); // no loop
      expect(store2.state).toBe('deferred');
    } finally {
      Object.defineProperty(window, 'location', { value: origLocation, writable: true, configurable: true });
    }
  });

  it('otherWindowOpen before download stays available without downloading; flush rejection before download sets applyFailed error', async () => {
    const rel1 = makeRelease();
    bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel1);
    bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
    bridgeMock.otherWindowOpen = vi.fn().mockResolvedValue(true);
    const store1 = useUpdateStore();
    await store1.check();
    await store1.apply();
    expect(store1.state).toBe('available');
    expect(store1.error).toBe(tr('update.busyOtherWindow'));
    expect(rel1.download).not.toHaveBeenCalled();

    setActivePinia(createPinia());
    const rel2 = makeRelease();
    bridgeMock.checkDesktop = vi.fn().mockResolvedValue(rel2);
    bridgeMock.installKind = vi.fn().mockResolvedValue('installed');
    bridgeMock.otherWindowOpen = vi.fn().mockResolvedValue(false);
    vi.spyOn(useSyncStore(), 'flush').mockRejectedValueOnce(new Error('Unsaved device edits'));
    const store2 = useUpdateStore();
    await store2.check();
    await store2.apply();
    expect(store2.state).toBe('error');
    expect(store2.applyFailed).toBe(true);
    expect(store2.error).toBe('Unsaved device edits');
    expect(rel2.download).not.toHaveBeenCalled();
  });
});

// ================================================================== 4. UI: SidebarFooter dialog & InstallOverlay (§3.3, §3.4, DUP-3)

describe('3.3 & 3.4 desktop SidebarFooter dialog across vi, en, zh', () => {
  const LOCALES: readonly Locale[] = ['vi', 'en', 'zh'];

  async function openDialog() {
    const w = mount(SidebarFooter, { props: { compact: false }, attachTo: document.body });
    await w.find('.side-foot__btn').trigger('click');
    await flushPromises();
    const box = () => document.querySelector('.help__update') as HTMLElement;
    const statusRows = () => [...box().querySelectorAll('.help__status-row')];
    const buttons = () => [...box().querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');
    return { w, box, statusRows, buttons };
  }

  it.each(LOCALES)('renders every desktop dialog state and button accurately in %s', async (loc) => {
    await setLocale(loc);
    desktopFlag.value = true;
    const store = useUpdateStore();
    const { w, box, statusRows, buttons } = await openDialog();
    try {
      // idle
      store.state = 'idle';
      await nextTick();
      expect(statusRows()).toHaveLength(0);
      expect(buttons()).toEqual([tr('update.check')]);

      // checking
      store.state = 'checking';
      await nextTick();
      expect(statusRows()).toHaveLength(1);
      expect(box().textContent).toContain(tr('update.checking'));
      expect(buttons()).toEqual([]);

      // upToDate
      store.state = 'upToDate';
      await nextTick();
      expect(statusRows()).toHaveLength(1);
      expect(box().textContent).toContain(tr('update.upToDate'));
      expect(buttons()).toEqual([tr('update.check')]);

      // available (installed)
      store.state = 'available';
      store.portable = false;
      store.availableInfo = { version: '0.4.0', builtAt: '2026-12-21T10:00:00Z' };
      store.error = null;
      await nextTick();
      expect(statusRows()).toHaveLength(2);
      expect(box().textContent).toContain(tr('update.available', { version: '0.4.0', date: '2026-12-21 10:00 UTC' }));
      expect(box().textContent).toContain(tr('update.desktopRestart'));
      expect(buttons()).toEqual([tr('update.apply')]);

      // available (installed) with refusal reason
      store.error = tr('update.busyOtherWindow');
      await nextTick();
      expect(statusRows()).toHaveLength(3);
      expect(box().textContent).toContain(tr('update.busyOtherWindow'));

      // available (portable)
      store.portable = true;
      store.error = null;
      await nextTick();
      expect(statusRows()).toHaveLength(2);
      expect(box().textContent).toContain(tr('update.portableHint'));
      expect(box().textContent).not.toContain(tr('update.desktopRestart'));
      expect(buttons()).toEqual([tr('update.openDownload')]);

      // downloading (unknown progress -> update.downloading, not a live region)
      store.state = 'downloading';
      store.progress = null;
      await nextTick();
      expect(statusRows()).toHaveLength(1);
      expect(statusRows()[0].getAttribute('role')).toBeNull();
      expect(statusRows()[0].getAttribute('aria-live')).toBeNull();
      expect(box().textContent).toContain(tr('update.downloading'));
      expect(buttons()).toEqual([]);

      // downloading (numeric progress -> update.downloadingPct, still not a live region)
      store.progress = 42;
      await nextTick();
      expect(statusRows()).toHaveLength(1);
      expect(statusRows()[0].getAttribute('role')).toBeNull();
      expect(statusRows()[0].getAttribute('aria-live')).toBeNull();
      expect(box().textContent).toContain(tr('update.downloadingPct', { pct: 42 }));

      // deferred without error
      store.state = 'deferred';
      store.deferredVersion = '0.4.0';
      store.error = null;
      await nextTick();
      expect(statusRows()).toHaveLength(1);
      expect(box().textContent).toContain(tr('update.deferredDesktop', { version: '0.4.0' }));
      expect(buttons()).toEqual([tr('update.installNow')]);

      // deferred with refusal reason
      store.error = tr('update.busyDraft');
      await nextTick();
      expect(statusRows()).toHaveLength(2);
      expect(box().textContent).toContain(tr('update.busyDraft'));
      expect(buttons()).toEqual([tr('update.installNow')]);

      // installing -> no button
      store.state = 'installing';
      store.error = null;
      await nextTick();
      expect(statusRows()).toHaveLength(1);
      expect(box().textContent).toContain(tr('update.installing'));
      expect(buttons()).toEqual([]);

      // error (check failed)
      store.state = 'error';
      store.applyFailed = false;
      store.error = tr('update.errReach');
      await nextTick();
      expect(statusRows()).toHaveLength(1);
      expect(box().textContent).toContain(tr('update.failed', { error: tr('update.errReach') }));
      expect(buttons()).toEqual([tr('update.retry')]);

      // error (apply failed)
      store.applyFailed = true;
      store.error = tr('update.errSignature');
      await nextTick();
      expect(statusRows()).toHaveLength(1);
      expect(box().textContent).toContain(tr('update.applyFailed', { error: tr('update.errSignature') }));
      expect(buttons()).toEqual([tr('update.retry')]);
    } finally {
      w.unmount();
    }
  });
});

describe('DUP-3 InstallOverlay & App.vue modal lock', () => {
  it('DLG-1: the focus stays in the Update dialog after Check, Update and a failed install; Esc closes it', async () => {
    desktopFlag.value = true;
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    let failInstall!: (e: Error) => void;
    const rel = makeRelease({ install: vi.fn(() => new Promise<void>((_, no) => { failInstall = no; })) });
    bridgeMock.checkDesktop = async () => rel;
    bridgeMock.installKind = async () => 'installed';
    bridgeMock.otherWindowOpen = async () => false;
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/');
    await router.isReady();
    const w = mount(App, { global: { plugins: [router] }, attachTo: document.body });
    try {
      const store = useUpdateStore();
      const opener = w.find('.side-foot__btn').element as HTMLButtonElement;
      opener.focus();
      opener.click();
      await flushPromises();
      const panel = document.querySelector('.dlg__panel') as HTMLElement;
      const pressButton = async (label: string) => {
        const b = [...panel.querySelectorAll('button')].find((x) => x.textContent?.trim() === label)!;
        b.focus();
        b.click();
        await flushPromises();
      };

      await pressButton(tr('update.check'));
      expect(store.state).toBe('available');
      expect(document.activeElement).toBe(panel);

      await pressButton(tr('update.apply'));
      await vi.waitFor(() => expect(store.state).toBe('installing'));
      await flushPromises();
      expect(document.activeElement).toBe(document.querySelector('[role="alertdialog"]'));

      failInstall(new DesktopUpdateError('install'));
      await vi.waitFor(() => expect(store.state).toBe('error'));
      await flushPromises();
      expect(document.activeElement).toBe(panel);

      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await flushPromises();
      expect(document.activeElement).toBe(opener);
    } finally {
      w.unmount();
    }
  });

  it('shows non-dismissible alertdialog, moves focus in, sets inert behind, ignores Esc/Tab/backdrop, and restores focus on close', async () => {
    const opener = document.createElement('button');
    opener.textContent = 'Trigger';
    document.body.appendChild(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    const w = mount(InstallOverlay, { props: { open: false }, attachTo: document.body });
    try {
      expect(document.querySelector('[data-test="install-overlay"]')).toBeNull();
      expect(opener.hasAttribute('inert')).toBe(false);

      await w.setProps({ open: true });
      await flushPromises();

      const backdrop = document.querySelector('[data-test="install-overlay"]') as HTMLElement;
      const dialog = backdrop.querySelector('[role="alertdialog"]') as HTMLElement;
      expect(backdrop).toBeTruthy();
      expect(dialog.getAttribute('aria-modal')).toBe('true');
      expect(dialog.textContent).toContain(tr('update.installing'));
      expect(document.activeElement).toBe(dialog);
      expect(opener.hasAttribute('inert')).toBe(true);

      // Esc, Tab, and backdrop clicks do nothing
      for (const key of ['Escape', 'Tab']) {
        const ev = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true });
        window.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(true);
      }
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await flushPromises();
      expect(document.querySelector('[data-test="install-overlay"]')).toBeTruthy();
      expect(document.activeElement).toBe(dialog);

      // Closing restores inert and focus
      await w.setProps({ open: false });
      await flushPromises();
      expect(document.querySelector('[data-test="install-overlay"]')).toBeNull();
      expect(opener.hasAttribute('inert')).toBe(false);
      expect(document.activeElement).toBe(opener);
    } finally {
      w.unmount();
    }
  });

  it('App.vue renders InstallOverlay and marks .shell inert when update.state is installing, and clears when install rejects', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/');
    await router.isReady();

    const w = mount(App, { global: { plugins: [router] }, attachTo: document.body });
    try {
      const store = useUpdateStore();
      const shell = w.find('.shell').element as HTMLElement;
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(shell.hasAttribute('inert')).toBe(false);

      store.state = 'installing';
      await flushPromises();
      const alert = document.querySelector('[role="alertdialog"]') as HTMLElement;
      expect(alert).toBeTruthy();
      expect(alert.getAttribute('aria-modal')).toBe('true');
      expect(alert.textContent).toContain(tr('update.installing'));
      expect(shell.hasAttribute('inert')).toBe(true);

      store.state = 'error';
      await flushPromises();
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(shell.hasAttribute('inert')).toBe(false);
    } finally {
      w.unmount();
    }
  });
});
