// MODE-2: the keyboard changes its Windows/macOS mode by itself (held 0xF201 / 0xF202 keys).
// Covers every (M) requirement in CODE-BRIEF-MODE.md, every §5 scenario, AE64 & generic (answering and
// silent/no-echo 02 04 01), two-bank and shared-bank mocks, §3 factory refresh, §4 vi/en/zh texts,
// and the 4 b25bb8f fault-injection gaps.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import KeymapPage from '../src/pages/KeymapPage.vue';
import DiagnosticsPage from '../src/pages/DiagnosticsPage.vue';
import KeyPicker from '../src/components/ui/KeyPicker.vue';
import { routes } from '../src/router';
import { MockTransport, PHYSICAL_KEYS, SAVE_GROUP, TransportTimeoutError } from '../src/protocol';
import { BaseTransport, GenericIdentityChangedError, NoEchoError } from '../src/protocol/client';
import { createGenericMock, type GenericMockOptions, type GenericMockTransport } from '../src/protocol/mockGeneric';
import { isWriteCommand } from '../src/protocol/safety';
import { PROFILE_POLL_MS, pollKind, useDeviceStore } from '../src/stores/device';
import { useKeymapStore } from '../src/stores/keymap';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { useLightingStore } from '../src/stores/lighting';
import { useHistoryStore } from '../src/stores/history';
import { ReportedError, useSyncStore, type SyncJob } from '../src/stores/sync';
import { RestoreRefusedError, useDiagnosticsStore } from '../src/stores/diagnostics';
import { useSelectionStore } from '../src/stores/selection';
import { useMkbwStore } from '../src/stores/mkbw';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { isProfilePoll } from './helpers/profilePoll';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { installLocks, removeLocks } from './fake-locks';

class StubResizeObserver {
  constructor(private cb?: (e: unknown[]) => void) {}
  observe() { this.cb?.([{ contentRect: { width: 900 } }]); }
  unobserve() {}
  disconnect() {}
}

type MockBanksInternal = {
  profiles: { keymap: number[][][]; keymapMac?: number[][][] }[];
};

type GenericStorageInternal = {
  storage: {
    ram: { activeProfile: number; systemMode: number; profiles: { keymap: number[][][]; keymapMac?: number[][][] }[] };
    flash: { activeProfile: number; systemMode: number; profiles: { keymap: number[][][]; keymapMac?: number[][][] }[] };
  };
};

const hexPrefix = (bytes: ArrayLike<number>, n = 3) =>
  Array.from(bytes).slice(0, n).map((b) => b.toString(16).padStart(2, '0')).join(' ');

const keyByName = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!;
const keyByPos = (row: number, col: number) => PHYSICAL_KEYS.find((k) => k.row === row && k.col === col)!;

const KEY_ESC = PHYSICAL_KEYS[0];
const KEY_Q = keyByName('Q');
const KEY_W = keyByName('W');
const KEY_E = keyByName('E');
const KEY_TAB = keyByName('Tab');
const KEY_LWIN = keyByPos(5, 1); // Main: LWin 0xe3 (Win) vs LAlt 0xe2 (Mac)

function clearToasts(): void {
  const toast = useToast();
  for (const x of [...toast.items.value]) toast.dismiss(x.id);
}

function bankOf(mock: MockTransport, mode: 0 | 1, profile = 0): number[][][] {
  const p = (mock as unknown as MockBanksInternal).profiles[profile];
  return mode === 1 && p.keymapMac ? p.keymapMac : p.keymap;
}

function snapshotBank(mock: MockTransport, mode: 0 | 1, profile = 0): number[][][] {
  return bankOf(mock, mode, profile).map((layer) => layer.map((row) => row.slice()));
}

function genericBankOf(mock: GenericMockTransport, mode: 0 | 1, profile = 0): number[][][] {
  const p = (mock as unknown as GenericStorageInternal).storage.ram.profiles[profile];
  return mode === 1 && p.keymapMac ? p.keymapMac : p.keymap;
}

function snapshotGenericBank(mock: GenericMockTransport, mode: 0 | 1, profile = 0): number[][][] {
  return genericBankOf(mock, mode, profile).map((layer) => layer.map((row) => row.slice()));
}

function captureAllOut(mock: BaseTransport): string[] {
  const out: string[] = [];
  mock.onPacketRaw((dir, bytes) => {
    if (dir === 'out') out.push(hexPrefix(bytes, 4));
  });
  return out;
}

function captureWrites(mock: BaseTransport): string[] {
  const out: string[] = [];
  mock.onPacketRaw((dir, bytes) => {
    if (dir === 'out' && isWriteCommand([...bytes])) out.push(hexPrefix(bytes, 3));
  });
  return out;
}

class FastMockTransport extends MockTransport {
  protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
    return Promise.resolve(this.handle(Array.from(frame)));
  }
}

async function connectAe64(keymapBanks: boolean): Promise<MockTransport> {
  const mock = new FastMockTransport({ keymapBanks, latencyMs: 0 });
  await useDeviceStore().adoptFromFirmware(mock, true);
  return mock;
}

async function waitKeymapReady(): Promise<void> {
  const device = useDeviceStore();
  const keymap = useKeymapStore();
  await vi.waitFor(() => {
    expect(keymap.loading).toBe(false);
    expect(keymap.loadedProfile).toBe(device.activeProfile);
  }, { timeout: 5000, interval: 1 });
}

let activeWrappers: VueWrapper[] = [];

beforeEach(() => {
  localStorage.clear();
  clearToasts();
  installLocks();
  setActivePinia(createPinia());
  void setLocale('en');
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = StubResizeObserver;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(async () => {
  for (const w of activeWrappers) w.unmount();
  activeWrappers = [];
  document.body.innerHTML = '';
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore cleanup errors
  }
  clearToasts();
  removeLocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ============================================================================
// 1. AE64: both two-bank (keymapBanks=true) and shared-bank (keymapBanks=false)
// ============================================================================
describe.each([true, false])('AE64 keyboard-initiated mode switch (keymapBanks=%s)', (keymapBanks) => {
  it('(M) §1 measured case: board flips 0 -> 1 before edit and undo leaves macOS bank untouched, 0 wrong writes, exact frames', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();
    const history = useHistoryStore();
    const sync = useSyncStore();
    const toast = useToast();

    await keymap.load();
    expect(keymap.loadedMode).toBe(0);
    expect(device.keyboardMode).toBe(0);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(0xe3);

    const macBefore = snapshotBank(mock, 1);
    const winBefore = snapshotBank(mock, 0);

    // Keyboard switches to macOS by itself (0xF202 held).
    mock.handle([0x02, 0x04, 0x02, 0x01]);

    const frames = captureAllOut(mock);
    const writes = captureWrites(mock);

    // Edit + flush + undo + flush (exact §1 repro).
    keymap.applyKeycode([KEY_LWIN.id], 0x0004); // 'A'
    await sync.flush().catch(() => undefined);
    history.undo();
    await sync.flush().catch(() => undefined);
    await waitKeymapReady();

    // 0 writes of any kind went to the board; both banks intact.
    expect(writes).toEqual([]);
    expect(bankOf(mock, 1)).toEqual(macBefore);
    expect(bankOf(mock, 0)).toEqual(winBefore);

    // Exact frame sequence: profile check -> mode check -> layer 0 (5 rows) -> bank reload (02 04 01 + 20 rows).
    expect(frames.slice(0, 2)).toEqual(['02 03 01 00', '02 04 01 00']);
    expect(frames.filter((f) => f.startsWith('03 04') || f.startsWith('02 02'))).toEqual([]);
    expect(frames.filter((f) => f.startsWith('03 01'))).toHaveLength(25);

    // App followed macOS cleanly with 1 toast (dropped count = 1, warn).
    expect(device.keyboardMode).toBe(1);
    expect(settings.systemMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    expect(device.layer0[KEY_LWIN.id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].kind).toBe('warn');
    expect(toast.items.value[0].text).toBe(t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 1 }));
  });

  it('(M) §1 & §2.2: 10 s of idle polls and window focus follow board flip, update UI/settings, drop keymap+mode undo, keep other undo', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();
    const lighting = useLightingStore();
    const history = useHistoryStore();
    const sync = useSyncStore();
    const toast = useToast();

    await settings.load();
    await keymap.load();
    await lighting.load();

    // Create 3 undo entries: lighting (kept), systemMode (dropped), keymap (dropped).
    lighting.applyBase(0, { brightness: 40 }, 'brightness');
    await sync.flush();
    settings.setSystemMode(1);
    await sync.flush();
    await waitKeymapReady();
    settings.setSystemMode(0);
    await sync.flush();
    await waitKeymapReady();
    keymap.applyKeycode([KEY_Q.id], 0x0005); // 'B'
    await sync.flush();
    expect(history.canUndo).toBe(true);

    // Keyboard switches to macOS by itself.
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    clearToasts();

    // 10 s of idle polls (5 ticks of PROFILE_POLL_MS).
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(PROFILE_POLL_MS);
      await flushPromises();
    }
    await waitKeymapReady();

    expect(device.keyboardMode).toBe(1);
    expect(settings.systemMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    expect(device.layer0[KEY_LWIN.id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    // One toast total across all 5 ticks.
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].kind).toBe('warn');
    expect(toast.items.value[0].text).toBe(t('device.keyboardMode', { mode: t('settings.systemModeMac') }));

    // Keymap undo AND systemMode undo are gone; lighting undo remains!
    expect(history.canUndo).toBe(true);
    expect(history.undoLabel).toBe('brightness');
    history.undo();
    expect(history.canUndo).toBe(false);
    await sync.flush();

    // Window focus also detects a subsequent flip (1 -> 0).
    mock.handle([0x02, 0x04, 0x02, 0x00]);
    clearToasts();
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => {
      expect(device.keyboardMode).toBe(0);
      expect(keymap.loadedMode).toBe(0);
    }, { timeout: 5000, interval: 1 });
    await waitKeymapReady();
    expect(device.keyboardMode).toBe(0);
    expect(settings.systemMode).toBe(0);
    expect(keymap.loadedMode).toBe(0);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].text).toBe(t('device.keyboardMode', { mode: t('settings.systemModeWin') }));
  });

  it('(M) §2.1: undo, redo, and restore-default never write into the wrong mode bank', async () => {
    const mock = await connectAe64(keymapBanks);
    const keymap = useKeymapStore();
    const history = useHistoryStore();
    const sync = useSyncStore();

    await keymap.load();

    // 1. Undo after board flip: 0 writes to macOS bank.
    keymap.applyKeycode([KEY_Q.id], 0x0005); // Q -> B in Windows bank
    await sync.flush();
    const macSnap1 = snapshotBank(mock, 1);
    mock.handle([0x02, 0x04, 0x02, 0x01]); // board flips to macOS
    const w1 = captureWrites(mock);
    history.undo();
    await sync.flush().catch(() => undefined);
    await waitKeymapReady();
    expect(w1).toEqual([]);
    expect(bankOf(mock, 1)).toEqual(macSnap1);

    // 2. Redo after board flip: edit, undo (saved in mode 1), board flips to mode 0, redo -> 0 writes!
    keymap.applyKeycode([KEY_W.id], 0x0006); // W -> C in macOS bank
    await sync.flush();
    history.undo();
    await sync.flush();
    const winSnap2 = snapshotBank(mock, 0);
    mock.handle([0x02, 0x04, 0x02, 0x00]); // board flips to Windows
    const w2 = captureWrites(mock);
    history.redo();
    await sync.flush().catch(() => undefined);
    await waitKeymapReady();
    expect(w2).toEqual([]);
    expect(bankOf(mock, 0)).toEqual(winSnap2);

    // 3. Restore default: compute diff in mode 0, board flips to mode 1 before applyDefault + flush -> 0 writes!
    const diff = await keymap.computeDefaultDiff(0);
    expect(diff.diffCount).toBeGreaterThan(0); // Q is still 'B' in Windows bank
    const macSnap3 = snapshotBank(mock, 1);
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    const w3 = captureWrites(mock);
    keymap.applyDefault(0, diff);
    await sync.flush().catch(() => undefined);
    await waitKeymapReady();
    expect(w3).toEqual([]);
    expect(bankOf(mock, 1)).toEqual(macSnap3);
    // And trying applyDefault again with the stale diff after epoch bumped queues 0 keys.
    expect(keymap.applyDefault(0, diff)).toBe(0);
  });

  it('(M) §2.1: mixed batch drops keymap jobs unwritten (no layout commit) while other jobs still write; profile move wins over mode check', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();

    await settings.load();
    await keymap.load();
    const macBefore = snapshotBank(mock, 1);

    // Queue keymap edit + rgbSleep edit in the same batch; flip mode on board before flush.
    keymap.applyKeycode([KEY_Q.id], 0x0005);
    settings.setRgbSleep(15);
    mock.handle([0x02, 0x04, 0x02, 0x01]);

    const writes = captureWrites(mock);
    await sync.flush().catch(() => undefined);
    await waitKeymapReady();

    // Keymap unwritten, NO layout commit (02 02 04), but rgbSleep (02 0d 00) DID write and save!
    expect(writes).toEqual(['02 0d 00']);
    expect(await mock.getRgbSleep()).toBe(15);
    expect(bankOf(mock, 1)).toEqual(macBefore);
    expect(device.keyboardMode).toBe(1);

    // Profile AND mode both moved before batch -> profile handling wins and 02 04 01 is NOT sent in the batch.
    keymap.applyKeycode([KEY_Q.id], 0x0006);
    mock.handle([0x02, 0x03, 0x02, 1]); // profile 0 -> 1
    mock.handle([0x02, 0x04, 0x02, 0]); // mode 1 -> 0
    const batchFrames: string[] = [];
    const off = mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out') batchFrames.push(hexPrefix(bytes, 3));
    });
    clearToasts();
    await sync.flush().catch(() => undefined);
    off();
    expect(device.activeProfile).toBe(1);
    expect(batchFrames[0]).toBe('02 03 01');
    expect(batchFrames.includes('02 04 01')).toBe(false); // profile moved won before 02 04 01
    expect(useToast().items.value).toHaveLength(1); // profile toast only
  });

  it('(M) §2.1: unanswered 02 04 01 in AE64 batch fails keymap jobs for retry while other jobs still write', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();

    await settings.load();
    await keymap.load();

    keymap.applyKeycode([KEY_Q.id], 0x0005);
    settings.setRgbSleep(20);
    const spy = vi.spyOn(mock, 'getSystemMode').mockRejectedValueOnce(new Error('timeout'));

    const writes = captureWrites(mock);
    await expect(sync.flush()).rejects.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    // rgbSleep still wrote; keymap job was NOT written and remains in failed for Retry; AE64 never becomes modeReads='no'.
    expect(writes).toEqual(['02 0d 00']);
    expect(await mock.getRgbSleep()).toBe(20);
    expect(sync.state).toBe('error');
    expect(sync.pendingCount()).toBe(1);
    expect(device.modeReads).toBe('yes');

    // Retry now succeeds and writes keymap.
    await sync.retry();
    expect(sync.state).toBe('saved');
    expect(await mock.getKeycode(KEY_Q, 0)).toBe(0x0005);
  });

  it('(M) §5: mode changes while edit is queued, while failed edit waits for Retry (onDrop never touches new bank), and while app mode pick is queued (user wins)', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();
    const toast = useToast();

    await settings.load();
    await keymap.load();

    // 1. Mode changes while edit is queued (idle poll drops it unwritten with count 1).
    const macSnap = snapshotBank(mock, 1);
    keymap.applyKeycode([KEY_LWIN.id], 0x0004);
    expect(sync.pendingCount()).toBe(1);
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    clearToasts();
    await device.checkKeyboardProfile();
    await waitKeymapReady();
    expect(sync.pendingCount()).toBe(0);
    expect(sync.state).toBe('saved');
    expect(bankOf(mock, 1)).toEqual(macSnap);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].text).toBe(t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 1 }));

    // 2. Mode changes while a failed edit waits for Retry: pill leaves 'error' AND onDrop never corrupts new bank!
    let capturedOnDrop: ((r: string) => void) | undefined;
    const origEnqueue = sync.enqueue;
    const enqSpy = vi.spyOn(sync, 'enqueue').mockImplementation((job) => {
      capturedOnDrop = job.onDrop;
      origEnqueue(job);
    });
    keymap.applyKeycode([KEY_LWIN.id], 0x0004);
    enqSpy.mockRestore();
    vi.spyOn(mock, 'setKeycode').mockRejectedValueOnce(new Error('usb hiccup'));
    await sync.flush().catch(() => undefined);
    expect(sync.state).toBe('error');
    expect(sync.pendingCount()).toBe(1);

    mock.handle([0x02, 0x04, 0x02, 0x00]); // flip back to Windows
    clearToasts();
    await device.checkKeyboardProfile();
    await waitKeymapReady();
    expect(sync.state).toBe('saved');
    expect(sync.pendingCount()).toBe(0);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(0xe3); // Windows LWin
    // Even if a stale onDrop runs after the new bank loaded, it must NOT overwrite 0xe3 with macOS's 0xe2!
    capturedOnDrop?.('stale');
    expect(keymap.values[0][KEY_LWIN.id]).toBe(0xe3);

    // 3. Mode picked in the app is still queued when keyboard flips -> user's choice wins!
    settings.setSystemMode(1);
    settings.setSystemMode(0);
    expect(sync.hasPending('settings:systemMode')).toBe(true);
    expect(settings.systemMode).toBe(0);
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    await device.checkKeyboardProfile();
    await waitKeymapReady();
    // settings.systemMode was NOT overwritten to 1 because the user's pick (0) is queued.
    expect(settings.systemMode).toBe(0);
    expect(sync.hasPending('settings:systemMode')).toBe(true);
    // Flushing writes the user's queued choice (0) to the board!
    await sync.flush();
    await waitKeymapReady();
    expect(await mock.getSystemMode()).toBe(0);
    expect(settings.systemMode).toBe(0);
    expect(device.keyboardMode).toBe(0);

    // 4. Failed keymap edit held back a queued mode pick (onlyHeldLast) -> board flips -> failed keymap dropped,
    //    pill leaves 'error', and queued mode pick still flushes!
    keymap.applyKeycode([KEY_Q.id], 0x0007);
    settings.setSystemMode(1); // queued as last: true
    vi.spyOn(mock, 'setKeycode').mockRejectedValueOnce(new Error('usb hiccup'));
    await sync.flush().catch(() => undefined);
    expect(sync.state).toBe('error');
    expect(sync.hasPending('settings:systemMode')).toBe(true);
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    await device.checkKeyboardProfile();
    await waitKeymapReady();
    expect(sync.state).not.toBe('error');
    await sync.flush();
    await waitKeymapReady();
    expect(await mock.getSystemMode()).toBe(1);
    expect(settings.systemMode).toBe(1);
  });

  it('(M) §5: mode changes while a keymap load runs (before rows, mid-rows, and repeated flips with no endless loop)', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();

    await settings.load(); // confirms keyboardMode = 0
    expect(device.keyboardMode).toBe(0);

    // 1. Mode flipped before keymap.load() reads 02 04 01 -> stops with 0 row reads of old bank, follows & loads mode 1.
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    const framesBefore = captureAllOut(mock);
    await keymap.load();
    await waitKeymapReady();
    expect(device.keyboardMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    expect(framesBefore[0]).toBe('02 04 01 00');
    expect(framesBefore.filter((f) => f.startsWith('03 01'))).toHaveLength(25);

    // 2. Mode flipped mid-load while reading rows: followKeyboardMode bumps epoch so stale load writes nothing, reloads clean bank.
    const origRow = MockTransport.prototype.getKeymapRow;
    let releaseRow!: () => void;
    let rowPaused!: () => void;
    const paused = new Promise<void>((r) => { rowPaused = r; });
    const rowGate = new Promise<void>((r) => { releaseRow = r; });
    let blockedOnce = false;
    const rowSpy = vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      if (!blockedOnce && layer === 1 && row === 2) {
        blockedOnce = true;
        rowPaused();
        await rowGate;
      }
      return origRow.call(mock, layer, row);
    });
    const inFlightLoad = keymap.load(true);
    await paused;
    mock.handle([0x02, 0x04, 0x02, 0x00]); // flip 1 -> 0 mid-load
    const followPromise = device.followKeyboardMode(0);
    releaseRow();
    await Promise.all([inFlightLoad, followPromise]);
    rowSpy.mockRestore();
    await waitKeymapReady();
    expect(device.keyboardMode).toBe(0);
    expect(keymap.loadedMode).toBe(0);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(0xe3);

    // 3. Endless-loop guard: mock alternates mode on every getSystemMode -> load() terminates cleanly without looping.
    let flips = 0;
    const flipSpy = vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
      flips++;
      return flips % 2; // 1, 0, 1, ...
    });
    await keymap.load(true);
    flipSpy.mockRestore();
    expect(flips).toBeLessThanOrEqual(2);
    // Never an empty page without a way on: the error card with its Reload button.
    expect(keymap.loading).toBe(false);
    expect(keymap.loadError).toBe(t('keymap.notLoaded'));
    await keymap.load(true);
    await waitKeymapReady();
    expect(keymap.loadError).toBeNull();
  });

  it('(M) §5: KeymapPage assign and restore-default dialogs close immediately on keyboard mode switch and page recovers', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const sel = useSelectionStore();

    bankOf(mock, 0)[0][KEY_W.row][KEY_W.col] = 0xf200;
    bankOf(mock, 0)[0][KEY_Q.row][KEY_Q.col] = 0x0005;

    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/keymap');
    await router.isReady();
    const wrapper = mount(KeymapPage, { global: { plugins: [router] }, attachTo: document.body });
    activeWrappers.push(wrapper);
    await waitKeymapReady();
    await flushPromises();

    // 1. Open Assign confirm dialog (factory key W selected -> pick 'A').
    sel.selectMany([KEY_W.id]);
    await flushPromises();
    wrapper.findComponent(KeyPicker).vm.$emit('pick', 0x0004);
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    // Keyboard flips mode 0 -> 1 -> idle poll closes dialog immediately and reloads macOS bank.
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    await device.checkKeyboardProfile();
    await waitKeymapReady();
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(keymap.values[0][KEY_LWIN.id]).toBe(keymapBanks ? 0xe2 : 0xe3);

    // 2. Open Restore Default confirm dialog on macOS bank (modify Q in macOS bank first).
    keymap.applyKeycode([KEY_Q.id], 0x0006);
    await useSyncStore().flush();
    await flushPromises();
    const restoreBtn = wrapper.find('.kaside__restore');
    await restoreBtn.trigger('click');
    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    });

    // Keyboard flips mode 1 -> 0 -> idle poll closes Restore Default dialog immediately and recovers!
    mock.handle([0x02, 0x04, 0x02, 0x00]);
    await device.checkKeyboardProfile();
    await waitKeymapReady();
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(keymap.values[0][KEY_LWIN.id]).toBe(0xe3);
  });

  it('(M) §2.4 Backup: mode changed mid-backup rejects with diagnostics.backupModeChanged and returns no payload', async () => {
    const mock = await connectAe64(keymapBanks);
    const diag = useDiagnosticsStore();

    const origMacro = MockTransport.prototype.getMacroMeta;
    vi.spyOn(mock, 'getMacroMeta').mockImplementation(async (slot: number) => {
      if (slot === 0) mock.handle([0x02, 0x04, 0x02, 0x01]);
      return origMacro.call(mock, slot);
    });

    await expect(diag.generateBackup()).rejects.toThrow(t('diagnostics.backupModeChanged'));
    expect(diag.isExporting).toBe(false);
  });

  it('(M) §2.5 Restore: mode changed before main session writes nothing (and skips redundant 02 04 02 when already in old mode), errors restoreModeChanged, and follows', async () => {
    // Case 1: Same-mode restore (0 -> 0), board flips to 1 right before main session -> 0 writes, follows 1, 1 toast.
    {
      const mock = await connectAe64(keymapBanks);
      const device = useDeviceStore();
      const diag = useDiagnosticsStore();
      const settings = useSettingsStore();
      const toast = useToast();

      const payload = await diag.generateBackup();
      payload.keymap[0][KEY_Q.id] = 0x0005;
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      const winBefore = snapshotBank(mock, 0);
      const macBefore = snapshotBank(mock, 1);

      const origGetProfile = MockTransport.prototype.getActiveProfile;
      vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
        mock.handle([0x02, 0x04, 0x02, 0x01]);
        return origGetProfile.call(mock);
      });
      clearToasts();
      const writes = captureWrites(mock);
      await expect(diag.applyRestore(diff)).rejects.toThrow(
        t('diagnostics.restoreModeChanged', { mode: t('settings.systemModeMac') }),
      );
      expect(writes).toEqual([]);
      expect(bankOf(mock, 0)).toEqual(winBefore);
      expect(bankOf(mock, 1)).toEqual(macBefore);
      expect(device.keyboardMode).toBe(1);
      expect(settings.systemMode).toBe(1);
      expect(toast.items.value).toHaveLength(1);
    }

    // Case 2: Mode-changing restore (0 -> 1), board switches back to old mode (0) after B2/B3 before main session ->
    // 0 further writes (no redundant 02 04 02 00), rejects restoreModeChanged(Windows), follows 0 with 1 toast.
    {
      setActivePinia(createPinia());
      const mock = await connectAe64(keymapBanks);
      const device = useDeviceStore();
      const diag = useDiagnosticsStore();
      const settings = useSettingsStore();
      const toast = useToast();

      await mock.setSystemMode(1);
      const payload = await diag.generateBackup();
      payload.keymap[0][KEY_Q.id] = 0x0005;
      await mock.setSystemMode(0);
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      const winBefore = snapshotBank(mock, 0);
      const macBefore = snapshotBank(mock, 1);

      const origGetProfile = MockTransport.prototype.getActiveProfile;
      let profileReads = 0;
      let writesAfterB2: string[] = [];
      vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
        profileReads++;
        if (profileReads === 2) {
          writesAfterB2 = captureWrites(mock);
          mock.handle([0x02, 0x04, 0x02, 0x00]);
        }
        return origGetProfile.call(mock);
      });
      clearToasts();
      await expect(diag.applyRestore(diff)).rejects.toThrow(
        t('diagnostics.restoreModeChanged', { mode: t('settings.systemModeWin') }),
      );
      expect(writesAfterB2).toEqual([]); // already in old mode 0: 0 further writes!
      expect(bankOf(mock, 0)).toEqual(winBefore);
      expect(bankOf(mock, 1)).toEqual(macBefore);
      expect(device.keyboardMode).toBe(0);
      expect(settings.systemMode).toBe(0);
      expect(toast.items.value).toHaveLength(1);
    }

    // Case 3: Pre-plan loadedMode mismatch -> importUnreadable with 0 writes.
    {
      setActivePinia(createPinia());
      const mock = await connectAe64(keymapBanks);
      const diag = useDiagnosticsStore();
      const keymap = useKeymapStore();
      const payload = await diag.generateBackup();
      payload.keymap[0][KEY_Q.id] = 0x0005;
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      const origLoad = keymap.load;
      vi.spyOn(keymap, 'load').mockImplementationOnce(async (force?: boolean) => {
        await origLoad(force);
        keymap.loadedMode = 1;
      });
      const writes = captureWrites(mock);
      await expect(diag.applyRestore(diff)).rejects.toThrow(t('diagnostics.importUnreadable'));
      expect(writes).toEqual([]);
    }
  });

  it('(M) §3: same-mode restore updates importDiff.factory & open DiagnosticsPage dialog (clears checkbox) when factory keys changed', async () => {
    const mock = await connectAe64(keymapBanks);
    const diag = useDiagnosticsStore();
    const toast = useToast();

    const payload = await diag.generateBackup();
    payload.keymap[0][KEY_Q.id] = 0x0005;
    payload.keymap[0][KEY_E.id] = 0x0008;

    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/diagnostics');
    await router.isReady();
    const wrapper = mount(DiagnosticsPage, { global: { plugins: [router] }, attachTo: document.body });
    activeWrappers.push(wrapper);
    await flushPromises();

    // Open import dialog via file input while key E is a normal key (factory list is empty!).
    const file = new File([JSON.stringify(payload)], 'backup.json', { type: 'application/json' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve(JSON.stringify(payload)) });
    const input = wrapper.find('input[type="file"]');
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
    await input.trigger('change');
    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    });
    expect(diag.importDiff?.factory).toEqual([]);
    expect(document.body.querySelector('[data-test="restore-factory"]')).toBeNull();

    // Before user clicks Apply, key E on the keyboard (SAME mode 0) changes to a factory code 0xF200!
    bankOf(mock, 0)[0][KEY_E.row][KEY_E.col] = 0xf200;

    const writes = captureWrites(mock);
    clearToasts();
    const applyBtn = () => {
      const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.diag-diff-actions button')];
      return buttons[buttons.length - 1];
    };
    applyBtn().click();
    await vi.waitFor(() => {
      expect(toast.items.value.some((x) => x.text === t('diagnostics.restoreFactoryUnconfirmed'))).toBe(true);
    });
    await flushPromises();

    // 0 writes; importDiff.factory now lists key E; open dialog shows key E with checkbox UNCHECKED and Apply DISABLED!
    expect(writes).toEqual([]);
    expect(diag.importDiff?.factory.map((f) => f.id)).toEqual([KEY_E.id]);
    const factoryBox = document.body.querySelector('[data-test="restore-factory"]');
    expect(factoryBox).not.toBeNull();
    expect(factoryBox!.textContent).toContain(KEY_E.name);
    const checkbox = factoryBox!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    expect(applyBtn().disabled).toBe(true);

    // Tick checkbox -> Apply enables -> retry succeeds!
    checkbox.click();
    await flushPromises();
    expect(applyBtn().disabled).toBe(false);
    applyBtn().click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });
    expect(await mock.getKeycode(KEY_Q, 0)).toBe(0x0005);
    expect(await mock.getKeycode(KEY_E, 0)).toBe(0x0008);
  });

  it('(M) §2.2: without a loaded keymap the keycaps still follow the new mode, and the keymap is not read', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    await useSettingsStore().load();
    expect(device.layer0[KEY_LWIN.id]).toBe(0xe3);
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    await device.checkKeyboardProfile();
    expect(device.keyboardMode).toBe(1);
    expect(device.layer0[KEY_LWIN.id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    expect(keymap.loadedProfile).toBeNull();
  });

  it('settings.load() detects keyboard mode flip without overwriting a queued mode pick', async () => {
    const mock = await connectAe64(keymapBanks);
    const device = useDeviceStore();
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const sync = useSyncStore();

    await keymap.load(); // keyboardMode = 0
    // Board flips 0 -> 1; settings.load() detects and follows.
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    await settings.load();
    await waitKeymapReady();
    expect(device.keyboardMode).toBe(1);
    expect(settings.systemMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);

    // Queue a mode change (1 -> 0) and run settings.load() before flush: must NOT overwrite settings.systemMode (0).
    settings.setSystemMode(0);
    expect(sync.hasPending('settings:systemMode')).toBe(true);
    await settings.load();
    expect(settings.systemMode).toBe(0);
  });
});

// ============================================================================
// 2. Generic keyboards: answering 02 04 01 (2-bank & shared) AND silent / no-echo
// ============================================================================
describe('Generic keyboards: 02 04 01 answering vs silent / no-echo (DESIGN §14 intact)', () => {
  async function connectGenericReady(opts: GenericMockOptions = {}) {
    vi.useFakeTimers();
    const mock = createGenericMock('g60', { latencyMs: 1, ...opts });
    const device = useDeviceStore();
    await advanceUntilSettled(device.adoptFromFirmware(mock, true), { stepMs: 2 });
    const mkbw = useMkbwStore();
    await waitForAutoWrites(mkbw, { stepMs: 5 });
    return {
      mock,
      device,
      mkbw,
      keymap: useKeymapStore(),
      lighting: useLightingStore(),
      settings: useSettingsStore(),
      history: useHistoryStore(),
      sync: useSyncStore(),
    };
  }

  it.each([true, false])('(M) §1 & §2.1 on generic answering 02 04 01 (keymapBanks=%s): edit+undo never writes to wrong bank, 0 02 04 02 ever, mixed batch runs lighting', async (keymapBanks) => {
    const { mock, device, mkbw, keymap, lighting, settings, history, sync } = await connectGenericReady({ keymapBanks });
    const toast = useToast();

    await advanceUntilSettled(keymap.load(), { stepMs: 2 });
    await advanceUntilSettled(lighting.load(), { stepMs: 2 });
    expect(keymap.loadedMode).toBe(0);
    expect(device.modeReads).toBe('yes');
    expect(device.keyboardMode).toBe(0);

    const lwinKey = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    expect(keymap.values[0][lwinKey.id]).toBe(0xe3);

    const macBefore = snapshotGenericBank(mock, 1);
    const winBefore = snapshotGenericBank(mock, 0);

    // Hardware mode flip 0 -> 1 on generic keyboard.
    mock.setHardwareSystemMode(1);
    const startLog = mock.frameLog.length;
    clearToasts();

    // §1 edit + flush + undo + flush: 0 keymap writes, 0 layout commits, 0 02 04 02 ever, NO board/session stop.
    keymap.applyKeycode([lwinKey.id], 0x0004);
    await advanceUntilSettled(sync.flush().catch(() => undefined), { stepMs: 5 });
    history.undo();
    await advanceUntilSettled(sync.flush().catch(() => undefined), { stepMs: 5 });

    const sent = mock.frameLog.slice(startLog).map((e) => e.req);
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x04)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02 && r[2] === SAVE_GROUP.LAYOUT)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x02)).toEqual([]);
    expect(genericBankOf(mock, 1)).toEqual(macBefore);
    expect(genericBankOf(mock, 0)).toEqual(winBefore);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(device.keyboardMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);
    expect(keymap.values[0][lwinKey.id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].text).toBe(t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 1 }));
    // D9 is NOT repeated after mode change; defaults stay unknown (empty).
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x06)).toEqual([]);
    expect(Object.keys(keymap.defaults[0])).toEqual([]);

    // Mixed batch (keymap + lighting) when mode flips 1 -> 0: keymap dropped unwritten, lighting still writes & commits group 3 only!
    mock.setHardwareSystemMode(0);
    const mixStart = mock.frameLog.length;
    keymap.applyKeycode([qKey.id], 0x0005);
    lighting.applyBase(0, { brightness: 55 }, 'brightness');
    await advanceUntilSettled(sync.flush().catch(() => undefined), { stepMs: 5 });
    const mixSent = mock.frameLog.slice(mixStart).map((e) => e.req);
    expect(mixSent.filter((r) => r[0] === 0x03 && r[1] === 0x04)).toEqual([]);
    expect(mixSent.filter((r) => r[0] === 0x02 && r[1] === 0x02 && r[2] === SAVE_GROUP.LAYOUT)).toEqual([]);
    expect(mixSent.filter((r) => r[0] === 0x02 && r[1] === 0x02 && r[2] === SAVE_GROUP.LIGHTING)).toHaveLength(1);
    expect((await advanceUntilSettled(mock.getLightingBase(0), { stepMs: 2 })).brightness).toBe(55);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(device.keyboardMode).toBe(0);

    // Idle poll on generic follows hardware flip 0 -> 1 without ever sending 02 04 02.
    await advanceUntilSettled(settings.load(), { stepMs: 2 });
    mock.setHardwareSystemMode(1);
    const pollStart = mock.frameLog.length;
    await advanceUntilSettled(device.checkKeyboardProfile(), { stepMs: 5 });
    const pollSent = mock.frameLog.slice(pollStart).map((e) => e.req);
    expect(pollSent.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x02)).toEqual([]);
    expect(device.keyboardMode).toBe(1);
    expect(settings.systemMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);

    // Profile + mode both moved before generic batch -> profile handling wins and 02 04 01 is NOT read in the batch!
    mock.setHardwareProfile(1);
    mock.setHardwareSystemMode(0);
    const bothStart = mock.frameLog.length;
    keymap.applyKeycode([qKey.id], 0x0006);
    await advanceUntilSettled(sync.flush().catch(() => undefined), { stepMs: 5 });
    const bothSent = mock.frameLog.slice(bothStart).map((e) => e.req);
    expect(bothSent[0].slice(0, 3)).toEqual([0x02, 0x03, 0x01]);
    expect(bothSent.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x01)).toEqual([]);
    expect(device.activeProfile).toBe(1);

    // Never sent 02 04 02 across the entire generic connection.
    expect(mock.frameLog.some((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x02)).toBe(false);
  });

  it('(M) §2.3 generic silent on 02 04 01: first miss flips modeReads to "no", never asked again, profile poll & writes continue normally', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectGenericReady({ quirks: { missing: '02 04 01' } });
    // MODE-3 §14.5.1: the connect-time automatic backup tried 02 04 01 ONCE -> timeout -> modeReads flipped to 'no'.
    expect(device.modeReads).toBe('no');
    expect(device.connected).toBe(true);
    expect(mock.frameLog.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toHaveLength(1);

    // Idle check sends 02 03 01 only, ZERO 02 04 01; profile check NOT stopped, connection stays live.
    const t0 = mock.frameLog.length;
    await advanceUntilSettled(device.checkKeyboardProfile(), { stepMs: 100 });
    expect(device.modeReads).toBe('no');
    expect(device.connected).toBe(true);
    expect(mock.frameLog.slice(t0).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toEqual([]);

    // 5 more idle checks send 02 03 01 only, ZERO 02 04 01, never disconnect, and profile poll still follows hardware profile switches!
    const t1 = mock.frameLog.length;
    for (let i = 0; i < 5; i++) {
      await advanceUntilSettled(device.checkKeyboardProfile(), { stepMs: 50 });
    }
    expect(device.connected).toBe(true);
    expect(mock.frameLog.slice(t1).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toEqual([]);
    expect(mock.frameLog.slice(t1).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x01).length).toBeGreaterThanOrEqual(5); // the 2 s interval may add its own

    // keymap.load() sends ZERO 02 04 01 and succeeds with loadedMode === null.
    const t2 = mock.frameLog.length;
    await advanceUntilSettled(keymap.load(), { stepMs: 5 });
    expect(keymap.loadError).toBeNull();
    expect(keymap.loadedMode).toBeNull();
    expect(mock.frameLog.slice(t2).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toEqual([]);

    // Keymap edit batch sends ZERO 02 04 01 and writes/verifies/commits normally!
    const t3 = mock.frameLog.length;
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    keymap.applyKeycode([qKey.id], 0x0005);
    await advanceUntilSettled(sync.flush(), { stepMs: 5 });
    expect(mock.frameLog.slice(t3).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toEqual([]);
    expect(await advanceUntilSettled(mock.getKeycode(qKey, 0), { stepMs: 2 })).toBe(0x0005);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();

    // Hardware profile switch is still followed by idle poll.
    mock.setHardwareProfile(1);
    await advanceUntilSettled(device.checkKeyboardProfile(), { stepMs: 5 });
    expect(device.activeProfile).toBe(1);
    expect(mock.frameLog.some((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x02)).toBe(false);
  });

  it('(M) §2.3 generic no-echo on 02 04 01: throws NoEchoError without touching addressFailures, flips modeReads to "no", writes work normally', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectGenericReady({ quirks: { noEchoOn: '02 04 01' } });
    // First load() hits 02 04 01 no-echo -> flips modeReads to 'no', does NOT fail load, does NOT mark addressFailures!
    await advanceUntilSettled(keymap.load(), { stepMs: 5 });
    expect(device.modeReads).toBe('no');
    expect(keymap.loadError).toBeNull();
    expect(keymap.loadedMode).toBeNull();
    expect(mock.addressFailures.size).toBe(0);

    // Subsequent keymap write batch sends 0 02 04 01 and succeeds cleanly.
    const t1 = mock.frameLog.length;
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    keymap.applyKeycode([qKey.id], 0x0006);
    await advanceUntilSettled(sync.flush(), { stepMs: 5 });
    expect(mock.frameLog.slice(t1).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toEqual([]);
    expect(await advanceUntilSettled(mock.getKeycode(qKey, 0), { stepMs: 2 })).toBe(0x0006);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mock.frameLog.some((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x02)).toBe(false);
  });

  it('(M) generic after modeReads="yes": later 02 04 01 timeout or no-echo drops ONLY keymap jobs (no stop, no WR7, other jobs run) and keeps modeReads="yes"', async () => {
    const { mock, device, mkbw, keymap, lighting, sync } = await connectGenericReady({ keymapBanks: true });
    await advanceUntilSettled(keymap.load(), { stepMs: 5 });
    await advanceUntilSettled(lighting.load(), { stepMs: 5 });
    expect(device.modeReads).toBe('yes');
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // 1. Timeout after 'yes' in mixed batch (keymap + lighting): keymap dropped with drop toast, lighting writes & commits, no stop, no WR7.
    mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x04 && req[2] === 0x01 ? null : undefined));
    const toast = useToast();
    clearToasts();
    keymap.applyKeycode([qKey.id], 0x0005);
    lighting.applyBase(0, { brightness: 66 }, 'brightness');
    await advanceUntilSettled(sync.flush().catch(() => undefined), { stepMs: 100 });
    expect(device.modeReads).toBe('yes'); // NEVER flips to 'no' after 'yes'
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.timeouts.keymap ?? 0).toBe(0); // no WR7 count on step-1 unanswered read
    expect((await advanceUntilSettled(mock.getLightingBase(0), { stepMs: 2 })).brightness).toBe(66);
    expect(await advanceUntilSettled(mock.getKeycode(qKey, 0), { stepMs: 2 })).not.toBe(0x0005);
    expect(toast.items.value.some((x) => x.kind === 'error')).toBe(true); // drop toast for keymap job

    // 2. No-echo after 'yes' in keymap-only batch: drops keymap with drop toast (no stop), keeps modeReads='yes'.
    mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x04 && req[2] === 0x01 ? [0x02, 0x04, 0xfe, 0x00] : undefined));
    clearToasts();
    keymap.applyKeycode([qKey.id], 0x0006);
    await advanceUntilSettled(sync.flush().catch(() => undefined), { stepMs: 5 });
    expect(device.modeReads).toBe('yes');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(toast.items.value.some((x) => x.text.includes('02 04 01'))).toBe(true);

    // 3. keymap.load(true) after 'yes' with 02 04 01 no-echo fails load cleanly (does not flip to 'no').
    await advanceUntilSettled(keymap.load(true), { stepMs: 5 });
    expect(keymap.loadError).not.toBeNull();
    expect(device.modeReads).toBe('yes');

    // Direct client check: NoEchoError on bad echo, TransportTimeoutError on timeout.
    await expect(advanceUntilSettled(mock.getSystemMode(), { stepMs: 5 })).rejects.toThrow(NoEchoError);
    mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x04 && req[2] === 0x01 ? null : undefined));
    await expect(advanceUntilSettled(mock.getSystemMode(), { stepMs: 100 })).rejects.toThrow(TransportTimeoutError);
  });
});

// ============================================================================
// 3. Packet log collapsing & isProfilePoll helper
// ============================================================================
describe('pollKind and isProfilePoll cover both 02 03 01 and 02 04 01', () => {
  it('classifies 02 03 01 and 02 04 01 as profile polls and collapses both into one log row', async () => {
    expect(pollKind([0x02, 0x03, 0x01, 0x00])).toBe('profile');
    expect(pollKind([0x02, 0x04, 0x01, 0x00])).toBe('profile');
    expect(pollKind([0x02, 0x04, 0x02, 0x01])).toBeNull();
    expect(isProfilePoll([0x02, 0x03, 0x01, 0x00])).toBe(true);
    expect(isProfilePoll([0x02, 0x04, 0x01, 0x00])).toBe(true);
    expect(isProfilePoll([0x02, 0x04, 0x02, 0x01])).toBe(false);

    await connectAe64(true);
    const device = useDeviceStore();
    const base = device.packetEntries().length;
    for (let i = 0; i < 3; i++) {
      await device.checkKeyboardProfile();
    }
    const entries = device.packetEntries();
    expect(entries.length).toBe(base + 1);
    expect(entries[base].repeat).toBe(12); // 3 ticks × 4 packets (02 03 01 out/in + 02 04 01 out/in)
  });
});

// ============================================================================
// 4. §4 Exact i18n texts in vi, en, and zh
// ============================================================================
describe('§4 exact i18n texts in vi, en, and zh', () => {
  it('matches every text in the brief table verbatim across vi, en, and zh', async () => {
    await setLocale('vi');
    expect(t('diagnostics.restoreFactoryUnconfirmed')).toBe(
      'Chưa khôi phục: danh sách phím nhà máy sẽ bị ghi đè đã thay đổi. Xem lại rồi xác nhận.',
    );
    expect(t('diagnostics.backupModeChanged')).toBe(
      'Bàn phím đã đổi chế độ Windows/macOS trong lúc sao lưu. Hãy thử lại.',
    );
    expect(t('diagnostics.restoreModeChanged', { mode: t('settings.systemModeMac') })).toBe(
      `Chưa khôi phục vì bàn phím đã chuyển sang chế độ ${t('settings.systemModeMac')}.`,
    );
    expect(t('device.keyboardMode', { mode: t('settings.systemModeWin') })).toBe(
      `Bàn phím đã tự chuyển sang chế độ ${t('settings.systemModeWin')}.`,
    );
    expect(t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 3 })).toBe(
      `Bàn phím đã chuyển sang chế độ ${t('settings.systemModeMac')}. 3 thay đổi keymap chưa lưu đã bị bỏ.`,
    );

    await setLocale('en');
    expect(t('diagnostics.restoreFactoryUnconfirmed')).toBe(
      'Not restored: the list of factory keys to overwrite has changed. Check it, then confirm.',
    );
    expect(t('diagnostics.backupModeChanged')).toBe(
      'The keyboard switched its Windows/macOS mode during the backup. Try again.',
    );
    expect(t('diagnostics.restoreModeChanged', { mode: t('settings.systemModeMac') })).toBe(
      'Not restored: the keyboard switched to macOS mode.',
    );
    expect(t('device.keyboardMode', { mode: t('settings.systemModeWin') })).toBe(
      'The keyboard switched to Windows mode by itself.',
    );
    expect(t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 1 })).toBe(
      'The keyboard switched to macOS mode. 1 unsaved keymap change was dropped.',
    );
    expect(t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 2 })).toBe(
      'The keyboard switched to macOS mode. 2 unsaved keymap changes were dropped.',
    );

    expect(await setLocale('zh')).toBe('ok');
    expect(t('diagnostics.restoreFactoryUnconfirmed')).toBe(
      '未恢复：将被覆盖的出厂键列表已变化。请检查后确认。',
    );
    expect(t('diagnostics.backupModeChanged')).toBe(
      '备份期间键盘切换了 Windows/macOS 模式。请重试。',
    );
    expect(t('diagnostics.restoreModeChanged', { mode: t('settings.systemModeMac') })).toBe(
      `未恢复：键盘已切换到 ${t('settings.systemModeMac')} 模式。`,
    );
    expect(t('device.keyboardMode', { mode: t('settings.systemModeWin') })).toBe(
      `键盘已自行切换到 ${t('settings.systemModeWin')} 模式。`,
    );
    expect(t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 2 })).toBe(
      `键盘已切换到 ${t('settings.systemModeMac')} 模式。2 项未保存的键位更改已放弃。`,
    );
  });
});

// ============================================================================
// 5. §5 Closing the 4 b25bb8f planted-fault gaps
// ============================================================================
describe('§5 b25bb8f fault-injection gap tests', () => {
  it('gap 1: DefaultDiff computed on connection 1 is refused on connection 2 (kills removing epoch++ on connection change)', async () => {
    const mock1 = await connectAe64(true);
    const keymap = useKeymapStore();
    const sync = useSyncStore();

    // Edit Q on connection 1 so computeDefaultDiff returns a non-empty diff.
    await keymap.load();
    keymap.applyKeycode([KEY_Q.id], 0x0005);
    await sync.flush();
    const diffConn1 = await keymap.computeDefaultDiff(0);
    expect(diffConn1.diffCount).toBeGreaterThan(0);
    expect(diffConn1.epoch).toBeDefined();

    // Connect a second keyboard (same activeProfile = 0, with Q also different from default).
    const mock2 = new FastMockTransport({ keymapBanks: true, latencyMs: 0 });
    bankOf(mock2, 0)[0][KEY_Q.row][KEY_Q.col] = 0x0006;
    await useDeviceStore().adoptFromFirmware(mock2, true);
    await keymap.load();

    const writes2 = captureWrites(mock2);
    expect(keymap.applyDefault(0, diffConn1)).toBe(0);
    await sync.flush();
    expect(writes2).toEqual([]);
    expect(await mock2.getKeycode(KEY_Q, 0)).toBe(0x0006);
    void mock1;
  });

  it('gap 2: revertMode when board echoes 02 04 02 00 but keeps mode 1 rejects with restoreFailedUnsaved (kills replacing read-back with back=true)', async () => {
    const mock = await connectAe64(true);
    const diag = useDiagnosticsStore();

    // Create a mode-1 backup that will be refused in B3 (unassignable keycode 0xF204) after B2 switched to mode 1.
    await mock.setSystemMode(1);
    const payload = await diag.generateBackup();
    payload.keymap[0][KEY_ESC.id] = 0xf204;
    await mock.setSystemMode(0);
    const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));

    // In revertMode, board echoes 02 04 02 00 without error, yet keeps systemMode = 1!
    const origSetMode = MockTransport.prototype.setSystemMode;
    vi.spyOn(mock, 'setSystemMode').mockImplementation(async (m: number) => {
      if (m === 0) return; // echo OK, but do NOT switch the mock's mode back from 1 to 0!
      await origSetMode.call(mock, m);
    });

    const err = await diag.applyRestore(diff).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    expect(err).not.toBeInstanceOf(RestoreRefusedError);
    expect(err!.message).toContain(t('diagnostics.secSettings'));
    expect(err!.message).toMatch(/Unplug the keyboard/);
    expect(await mock.getSystemMode()).toBe(1);
  });

  it('gap 3: keymap edit queued while batch 1 (before last:true mode change) is writing lands in old bank BEFORE 02 04 02 (kills removing drainNormalQueued)', async () => {
    const mock = await connectAe64(true);
    const keymap = useKeymapStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();

    await settings.load();
    await keymap.load();
    const macBefore = snapshotBank(mock, 1);

    // Pause batch 1 mid-write of KEY_Q, enqueue KEY_W while batch 1 is writing, with settings.setSystemMode(1) deferred as last: true.
    const origSetKeycode = MockTransport.prototype.setKeycode;
    let enteredQ!: () => void;
    let releaseQ!: () => void;
    const qEntered = new Promise<void>((r) => { enteredQ = r; });
    const qGate = new Promise<void>((r) => { releaseQ = r; });
    let blockedQ = false;
    vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
      if (!blockedQ && pos.row === KEY_Q.row && pos.col === KEY_Q.col) {
        blockedQ = true;
        enteredQ();
        await qGate;
      }
      return origSetKeycode.call(mock, pos, code, layer);
    });

    const writes = captureWrites(mock);
    keymap.applyKeycode([KEY_Q.id], 0x0005); // batch 1
    settings.setSystemMode(1);               // deferred last: true
    const flushing = sync.flush();
    await qEntered;

    // Enqueue a SECOND edit (KEY_W) while batch 1 is still writing!
    keymap.applyKeycode([KEY_W.id], 0x0006);
    releaseQ();
    await flushing;
    await waitKeymapReady();

    // Both KEY_Q and KEY_W must have been written & committed BEFORE 02 04 02!
    const modeIdx = writes.indexOf('02 04 02');
    expect(modeIdx).toBeGreaterThan(0);
    const keyWritesBefore = writes.slice(0, modeIdx).filter((w) => w.startsWith('03 04'));
    const keyWritesAfter = writes.slice(modeIdx + 1).filter((w) => w.startsWith('03 04'));
    expect(keyWritesBefore).toHaveLength(2);
    expect(keyWritesAfter).toEqual([]);
    expect(bankOf(mock, 0)[0][KEY_Q.row][KEY_Q.col]).toBe(0x0005);
    expect(bankOf(mock, 0)[0][KEY_W.row][KEY_W.col]).toBe(0x0006);
    expect(bankOf(mock, 1)).toEqual(macBefore);
  });

  it('gap 4: profile moved on keyboard before restore B2 mode write -> 0 writes (no 02 04 02) and follows moved profile (kills removing B2 profile check)', async () => {
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const diag = useDiagnosticsStore();

    await mock.setSystemMode(1);
    const payload = await diag.generateBackup();
    payload.keymap[0][KEY_Q.id] = 0x0005;
    await mock.setSystemMode(0);
    const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));

    // Switch keyboard profile 0 -> 1 right before B2's getActiveProfile() check!
    const origGetProfile = MockTransport.prototype.getActiveProfile;
    vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
      mock.handle([0x02, 0x03, 0x02, 1]);
      return origGetProfile.call(mock);
    });

    const writes = captureWrites(mock);
    await expect(diag.applyRestore(diff)).rejects.toThrow(t('diagnostics.restoreProfileChanged', { n: 2 }));
    expect(writes).toEqual([]); // 0 writes — 02 04 02 was NEVER sent!
    expect(await mock.getSystemMode()).toBe(0);
    expect(device.activeProfile).toBe(1);
  });
});

// ============================================================================
// 6. Review fixes M1, M4 (AE64) and test-gap suite G1–G15
// ============================================================================
async function connectGenericForMode(opts: GenericMockOptions = {}) {
  vi.useFakeTimers();
  const mock = createGenericMock('g60', { latencyMs: 1, ...opts });
  const device = useDeviceStore();
  await advanceUntilSettled(device.adoptFromFirmware(mock, true), { stepMs: 2 });
  const mkbw = useMkbwStore();
  await waitForAutoWrites(mkbw, { stepMs: 5 });
  return {
    mock,
    device,
    mkbw,
    keymap: useKeymapStore(),
    lighting: useLightingStore(),
    settings: useSettingsStore(),
    history: useHistoryStore(),
    sync: useSyncStore(),
  };
}

describe('M1: noteKeyboardMode null case adopts mode into settings without premature store creation', () => {
  it.each(['write', 'read'] as const)('M1 (S1): app picks macOS, board switches, %s reply lost on all 3 attempts -> settings/board consistent and undo works', async (how) => {
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const history = useHistoryStore();
    const sync = useSyncStore();

    await keymap.load();
    await settings.load();

    const origSet = MockTransport.prototype.setSystemMode;
    const origGet = MockTransport.prototype.getSystemMode;
    let lose = true;
    let afterWrite = false;
    vi.spyOn(mock, 'setSystemMode').mockImplementation(async (m: number) => {
      await origSet.call(mock, m);
      afterWrite = true;
      if (lose && how === 'write') throw new TransportTimeoutError([0x02, 0x04, 0x02]);
    });
    vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
      if (lose && how === 'read' && afterWrite) {
        afterWrite = false;
        throw new TransportTimeoutError([0x02, 0x04, 0x01]);
      }
      return origGet.call(mock);
    });

    settings.setSystemMode(1);
    for (let i = 0; i < 3; i++) {
      await sync.flush().catch(() => undefined);
    }
    await waitKeymapReady();

    expect(sync.pendingCount()).toBe(0);
    expect(device.keyboardMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);
    expect(settings.loaded).toBe(true);
    expect(settings.systemMode).toBe(1);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(0xe2);

    // Idle polls stay consistent with no spurious toast.
    lose = false;
    clearToasts();
    for (let i = 0; i < 2; i++) await device.checkKeyboardProfile();
    expect(settings.systemMode).toBe(1);
    expect(useToast().items.value).toEqual([]);

    // Undoing the mode pick returns cleanly to Windows mode.
    history.undo();
    await sync.flush();
    await waitKeymapReady();
    expect(await mock.getSystemMode()).toBe(0);
    expect(device.keyboardMode).toBe(0);
    expect(settings.systemMode).toBe(0);
    expect(keymap.loadedMode).toBe(0);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(0xe3);
  });

  it('M1: noteKeyboardMode does not create settings store on generic when not created yet, and adopts when created later', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    vi.useFakeTimers();
    const mock = createGenericMock('g60', { latencyMs: 1, keymapBanks: true });
    mock.setHardwareSystemMode(1);
    const device = useDeviceStore();
    await advanceUntilSettled(device.adoptFromFirmware(mock, true), { stepMs: 2 });
    await waitForAutoWrites(useMkbwStore(), { stepMs: 5 });
    const keymap = useKeymapStore();
    await advanceUntilSettled(keymap.load(), { stepMs: 5 });

    const storeMap = (pinia as unknown as { _s: Map<string, unknown> })._s;
    expect(device.keyboardMode).toBe(1);
    expect(storeMap.has('settings')).toBe(false);

    // Creating settings later immediately reflects the confirmed keyboardMode.
    const settings = useSettingsStore();
    expect(settings.systemMode).toBe(1);
    expect(settings.loaded).toBe(false);
  });
});

describe('M4 (AE64): post-verify 02 04 01 catches mid-batch mode switch', () => {
  it('M4 texts: sync.modeSwitchedWhileSaving matches table verbatim in vi, en (singular & plural) and zh', async () => {
    await setLocale('vi');
    expect(t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 6 })).toBe(
      'Bàn phím chuyển sang chế độ macOS trong lúc lưu. Hãy xem lại 6 phím vừa lưu ở cả hai chế độ.',
    );

    await setLocale('en');
    expect(t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 1 })).toBe(
      'The keyboard switched to macOS mode while saving. Check the 1 key just saved in both modes.',
    );
    expect(t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeWin'), k: 6 })).toBe(
      'The keyboard switched to Windows mode while saving. Check the 6 keys just saved in both modes.',
    );

    expect(await setLocale('zh')).toBe('ok');
    expect(t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 6 })).toBe(
      '保存期间键盘切换到了 macOS 模式。请在两种模式下检查刚保存的 6 个按键。',
    );
  });

  it.each([1, 3, 6])('M4 (S13): switch at write %i of 6 keymap edits -> 1 warn toast (8000 ms, k=6), no drop toast, no retry, pill saved, follows mode', async (flipAt) => {
    vi.useFakeTimers();
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();
    const toast = useToast();

    await settings.load();
    await keymap.load();

    const ks = device.keys.filter((k) => k.row === 2).slice(0, 6);
    const origSetKeycode = MockTransport.prototype.setKeycode;
    let writeNum = 0;
    const setSpy = vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
      if (++writeNum === flipAt) mock.handle([0x02, 0x04, 0x02, 0x01]);
      return origSetKeycode.call(mock, pos, code, layer);
    });

    clearToasts();
    keymap.applyKeycode(ks.map((k) => k.id), 0x003a); // F1
    await sync.flush().catch(() => undefined);
    await waitKeymapReady();

    expect(setSpy).toHaveBeenCalledTimes(6);
    expect(device.keyboardMode).toBe(1);
    expect(settings.systemMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);
    expect(sync.state).toBe('saved');
    expect(sync.pendingCount()).toBe(0);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].kind).toBe('warn');
    expect(toast.items.value[0].text).toBe(
      t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 6 }),
    );

    // Warn toast lasts 8000 ms (still visible at 7500 ms, dismissed after 8000 ms).
    await vi.advanceTimersByTimeAsync(7500);
    expect(toast.items.value).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(toast.items.value).toHaveLength(0);

    // Retry and idle check write nothing back and emit no extra toast.
    setSpy.mockClear();
    await sync.retry();
    await device.checkKeyboardProfile();
    expect(setSpy).not.toHaveBeenCalled();
    expect(toast.items.value).toEqual([]);
  });

  it('M4: drops failed keymap write & queued old-mode keymap edit without drop toast while keeping unrelated lighting retry unchanged', async () => {
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const lighting = useLightingStore();
    const sync = useSyncStore();
    const toast = useToast();

    await keymap.load();
    await lighting.load();

    const ks = device.keys.filter((k) => k.row === 2).slice(0, 3);
    const extraKey = device.keys.filter((k) => k.row === 2)[4];
    const origSetKeycode = MockTransport.prototype.setKeycode;
    let keyWriteNum = 0;
    vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
      keyWriteNum++;
      if (keyWriteNum === 1) throw new Error('first key write hiccup');
      if (keyWriteNum === 3) {
        mock.handle([0x02, 0x04, 0x02, 0x01]);
        // Queue another old-mode keymap edit while the batch is running.
        keymap.applyKeycode([extraKey.id], 0x003b);
      }
      return origSetKeycode.call(mock, pos, code, layer);
    });
    // Make lighting verify fail once so it stays in retry/failed.
    const origGetBase = MockTransport.prototype.getLightingBase;
    vi.spyOn(mock, 'getLightingBase').mockImplementationOnce(async (area) => {
      const base = await origGetBase.call(mock, area);
      return { ...base, brightness: (base.brightness + 10) % 100 };
    });

    clearToasts();
    keymap.applyKeycode(ks.map((k) => k.id), 0x003a);
    lighting.applyBase(0, { brightness: 45 }, 'brightness');
    await sync.flush().catch(() => undefined);
    await waitKeymapReady();

    // Only 2 of the 3 keymap jobs were written (k = 2); 1st failed write and extra queued edit both reported as dropped (2).
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].kind).toBe('warn');
    expect(toast.items.value[0].text).toBe(
      `${t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 2 })} ${t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 2 })}`,
    );
    // Unrelated lighting job stays pending retry (state = 'error'), keymap jobs are gone.
    expect(sync.state).toBe('error');
    expect(sync.pendingCount()).toBe(1);
    expect(sync.hasPending('light:base:0:0')).toBe(true);

    // Retry writes lighting only (0 keymap writes) and succeeds.
    const retryWrites = captureWrites(mock);
    await sync.retry();
    expect(sync.state).toBe('saved');
    expect(retryWrites.filter((w) => w.startsWith('03 04'))).toEqual([]);
    expect((await mock.getLightingBase(0)).brightness).toBe(45);
  });

  it('M4: a keymap job that writes nothing asks for no second mode read; keymap edit + mode picked in the app give no warning', async () => {
    const mock = await connectAe64(true);
    const keymap = useKeymapStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();
    const toast = useToast();
    await settings.load();
    await keymap.load();
    const reads = vi.spyOn(mock, 'getSystemMode');

    sync.enqueue({ key: 'keymap:test', profile: 0, keymapMode: 0, label: 'x', write: async () => 'skip' });
    await sync.flush();
    expect(reads).toHaveBeenCalledTimes(1);

    clearToasts();
    keymap.applyKeycode([KEY_Q.id], 0x0005);
    settings.setSystemMode(1);
    await sync.flush();
    await waitKeymapReady();
    expect(settings.systemMode).toBe(1);
    expect(toast.items.value.filter((x) => x.kind === 'warn')).toEqual([]);
  });

  it('M4: failed second 02 04 01 leaves state saved with no toast and idle check follows later; profile move mid-batch wins over mode move', async () => {
    // 1. Failed second 02 04 01 read: unknown -> no toast, saved, idle check catches flip.
    {
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();

      await keymap.load();
      const origSet = MockTransport.prototype.setKeycode;
      const origGet = MockTransport.prototype.getSystemMode;
      let getCalls = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementationOnce(async (pos, code, layer) => {
        mock.handle([0x02, 0x04, 0x02, 0x01]);
        return origSet.call(mock, pos, code, layer);
      });
      vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
        getCalls++;
        if (getCalls === 2) throw new TransportTimeoutError([0x02, 0x04, 0x01]);
        return origGet.call(mock);
      });

      clearToasts();
      keymap.applyKeycode([KEY_Q.id], 0x0005);
      await sync.flush();
      expect(sync.state).toBe('saved');
      expect(device.keyboardMode).toBe(0);
      expect(toast.items.value).toEqual([]);

      await device.checkKeyboardProfile();
      await waitKeymapReady();
      expect(device.keyboardMode).toBe(1);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(t('device.keyboardMode', { mode: t('settings.systemModeMac') }));
      await device.disconnect({ flush: false });
    }

    // 2. Both profile and mode flip mid-batch -> profile case wins, second 02 04 01 is NOT sent, 1 profile toast.
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();

      await keymap.load();
      const origSet = MockTransport.prototype.setKeycode;
      vi.spyOn(mock, 'setKeycode').mockImplementationOnce(async (pos, code, layer) => {
        mock.handle([0x02, 0x03, 0x02, 1]); // profile 0 -> 1
        mock.handle([0x02, 0x04, 0x02, 1]); // mode 0 -> 1
        return origSet.call(mock, pos, code, layer);
      });

      const frames = captureAllOut(mock);
      keymap.applyKeycode([KEY_Q.id], 0x0005);
      await sync.flush().catch(() => undefined);

      // Only the 1st 02 04 01 (before write) ran; the post-verify 02 04 01 was skipped because guard.after !== null.
      expect(frames.filter((f) => f.startsWith('02 04 01'))).toHaveLength(1);
      expect(device.activeProfile).toBe(1);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(t('sync.switchedWhileSaving', { n: 2, k: 1 }));
    }

    // 3. Bank switch (last: true) batch skips post-verify 02 04 01 (only its own verify read-back runs).
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const settings = useSettingsStore();
      const sync = useSyncStore();

      await settings.load();
      const frames = captureAllOut(mock);
      settings.setSystemMode(1);
      await sync.flush();

      expect(frames.filter((f) => f.startsWith('02 04 01'))).toHaveLength(1);
    }

    // 4. Attempt 3 keymap read-back mismatch caused by mid-batch switch emits ONLY the 1 M4 warn toast (no drop toast).
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();

      await keymap.load();
      const origSet = MockTransport.prototype.setKeycode;
      let attempt = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
        attempt++;
        if (attempt <= 4) throw new Error('transient');
        if (attempt === 6) mock.handle([0x02, 0x04, 0x02, 0x01]);
        return origSet.call(mock, pos, code, layer);
      });

      keymap.applyKeycode([KEY_Q.id, KEY_W.id], 0x003a);
      await sync.flush().catch(() => undefined); // attempt 1 fails (2 keys)
      await sync.flush().catch(() => undefined); // attempt 2 fails (2 keys)
      clearToasts();
      await sync.flush().catch(() => undefined); // attempt 3: Q writes to Win, board flips before W -> Q read-back fails on 3rd attempt
      await waitKeymapReady();

      expect(sync.state).toBe('saved');
      expect(sync.pendingCount()).toBe(0);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].kind).toBe('warn');
      expect(toast.items.value[0].text).toBe(
        t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 2 }),
      );
    }
  });
});

describe('G1–G15: review fault-injection gap coverage', () => {
  it('G1* (D4): AE64 missing its very first 02 04 01 never flips modeReads to "no" and next batch reads mode again', async () => {
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const sync = useSyncStore();

    expect(device.modeReads).toBe('unknown');
    vi.spyOn(mock, 'getSystemMode').mockRejectedValueOnce(new TransportTimeoutError([0x02, 0x04, 0x01]));
    await device.checkKeyboardProfile();
    expect(device.modeReads).toBe('unknown');

    // Subsequent load and batch still read 02 04 01 and block wrong-bank writes.
    await keymap.load();
    expect(device.modeReads).toBe('yes');
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    const frames = captureAllOut(mock);
    const writes = captureWrites(mock);
    keymap.applyKeycode([KEY_Q.id], 0x0005);
    await sync.flush().catch(() => undefined);
    await waitKeymapReady();
    expect(frames.slice(0, 2)).toEqual(['02 03 01 00', '02 04 01 00']);
    expect(writes).toEqual([]);
  });

  it('G2* (K14, K8): Restore defaults in macOS mode sends 03 06 with mode 1 on AE64 (K14) and generic (K8)', async () => {
    // AE64 (K14)
    {
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();

      mock.handle([0x02, 0x04, 0x02, 0x01]);
      await keymap.load();
      expect(keymap.loadedMode).toBe(1);
      keymap.applyKeycode([KEY_LWIN.id], 0x0004);
      await sync.flush();
      expect(bankOf(mock, 1)[0][KEY_LWIN.row][KEY_LWIN.col]).toBe(0x0004);

      const frames = captureAllOut(mock);
      const diff = await keymap.computeDefaultDiff(0);
      expect(frames).toEqual(['03 06 10 01', '03 06 10 02', '03 06 10 03', '03 06 10 04', '03 06 10 05']);
      expect(diff.defaultCodes[KEY_LWIN.id]).toBe(0xe2);

      keymap.applyDefault(0, diff);
      await sync.flush();
      expect(bankOf(mock, 1)[0][KEY_LWIN.row][KEY_LWIN.col]).toBe(0xe2);
      expect(bankOf(mock, 0)[0][KEY_LWIN.row][KEY_LWIN.col]).toBe(0xe3);

      await keymap.loadDefaults();
      expect(keymap.defaults[0][KEY_LWIN.id]).toBe(0xe2);
      await device.disconnect({ flush: false });
    }

    // Generic (K8)
    {
      setActivePinia(createPinia());
      const { mock, device, keymap, sync } = await connectGenericForMode({ keymapBanks: true });
      mock.setHardwareSystemMode(1);
      await advanceUntilSettled(keymap.load(), { stepMs: 5 });
      expect(keymap.loadedMode).toBe(1);

      const lwinKey = device.keys.find((k) => k.row === 5 && k.col === 1)!;
      keymap.applyKeycode([lwinKey.id], 0x0004);
      await advanceUntilSettled(sync.flush(), { stepMs: 5 });
      expect(genericBankOf(mock, 1)[0][lwinKey.row][lwinKey.col]).toBe(0x0004);

      const startIdx = mock.frameLog.length;
      const diff = await advanceUntilSettled(keymap.computeDefaultDiff(0), { stepMs: 5 });
      const sent = mock.frameLog.slice(startIdx).map((e) => hexPrefix(e.req, 4));
      expect(sent).toEqual(device.rows.map((r) => `03 06 10 0${r}`));
      expect(diff.defaultCodes[lwinKey.id]).toBe(0xe2);

      keymap.applyDefault(0, diff);
      await advanceUntilSettled(sync.flush(), { stepMs: 5 });
      expect(genericBankOf(mock, 1)[0][lwinKey.row][lwinKey.col]).toBe(0xe2);
    }
  });

  it('G3 (K7): keymap job carries loadedMode (not device.keyboardMode), blocking wrong-bank writes on AE64 and generic', async () => {
    // AE64
    {
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();

      await keymap.load();
      expect(keymap.loadedMode).toBe(0);

      // Simulate device.keyboardMode diverging to 1 while keymap still holds mode 0 values.
      device.keyboardMode = 1;
      mock.handle([0x02, 0x04, 0x02, 0x01]);
      const macBefore = snapshotBank(mock, 1);

      let queuedJob: SyncJob | undefined;
      const origEnq = sync.enqueue;
      const spy = vi.spyOn(sync, 'enqueue').mockImplementation((job) => { queuedJob = job; origEnq(job); });
      keymap.applyKeycode([KEY_Q.id], 0x0005);
      spy.mockRestore();

      expect(queuedJob?.keymapMode).toBe(0);
      const writes = captureWrites(mock);
      await sync.flush().catch(() => undefined);
      expect(writes).toEqual([]);
      expect(bankOf(mock, 1)).toEqual(macBefore);
      await device.disconnect({ flush: false });
    }

    // Generic
    {
      setActivePinia(createPinia());
      const { mock, device, keymap, sync } = await connectGenericForMode({ keymapBanks: true });
      await advanceUntilSettled(keymap.load(), { stepMs: 5 });
      expect(keymap.loadedMode).toBe(0);

      device.keyboardMode = 1;
      mock.setHardwareSystemMode(1);
      const macBefore = snapshotGenericBank(mock, 1);
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

      let queuedJob: SyncJob | undefined;
      const origEnq = sync.enqueue;
      const spy = vi.spyOn(sync, 'enqueue').mockImplementation((job) => { queuedJob = job; origEnq(job); });
      keymap.applyKeycode([qKey.id], 0x0005);
      spy.mockRestore();

      expect(queuedJob?.keymapMode).toBe(0);
      const startLog = mock.frameLog.length;
      await advanceUntilSettled(sync.flush().catch(() => undefined), { stepMs: 5 });
      expect(mock.frameLog.slice(startLog).filter((e) => e.req[0] === 0x03 && e.req[1] === 0x04)).toEqual([]);
      expect(genericBankOf(mock, 1)).toEqual(macBefore);
    }
  });

  it('G4 (Y9): generic GenericIdentityChangedError during batch 02 04 01 closes connection with 0 writes and 0 drop toasts', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectGenericForMode({ keymapBanks: true });
    await advanceUntilSettled(keymap.load(), { stepMs: 5 });
    expect(device.modeReads).toBe('yes');

    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const toast = useToast();
    clearToasts();

    vi.spyOn(mock, 'getSystemMode').mockRejectedValueOnce(
      new GenericIdentityChangedError('board', 'drifted during 02 04 01'),
    );
    const startLog = mock.frameLog.length;
    keymap.applyKeycode([qKey.id], 0x0005);
    await advanceUntilSettled(sync.flush().catch(() => undefined), { stepMs: 5 });

    const sent = mock.frameLog.slice(startLog).map((e) => e.req);
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x04)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02)).toEqual([]);
    expect(device.status).toBe('error');
    expect(device.refusal?.reason).toBe('protocol');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(toast.items.value).toEqual([]);
  });

  it('G5* (R2): restore refuses post-switch B3 plan when loadedMode !== nextMode, reverts mode, writes 0 keycodes', async () => {
    const mock = await connectAe64(true);
    const diag = useDiagnosticsStore();
    const keymap = useKeymapStore();

    await mock.setSystemMode(1);
    const payload = await diag.generateBackup();
    payload.keymap[0][KEY_Q.id] = 0x0005;
    await mock.setSystemMode(0);
    const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));

    const winBefore = snapshotBank(mock, 0);
    const macBefore = snapshotBank(mock, 1);

    const origLoad = keymap.load;
    let loadCalls = 0;
    vi.spyOn(keymap, 'load').mockImplementation(async (force?: boolean) => {
      loadCalls++;
      await origLoad(force);
      // 1st call is pre-plan (mode 0); 2nd call is B3 after mode switched to 1 -> simulate stale loadedMode 0.
      if (loadCalls === 2) keymap.loadedMode = 0;
    });

    const writes = captureWrites(mock);
    await expect(diag.applyRestore(diff)).rejects.toThrow(t('diagnostics.importUnreadable'));
    expect(writes.filter((w) => w.startsWith('03 04'))).toEqual([]);
    expect(await mock.getSystemMode()).toBe(0);
    expect(bankOf(mock, 0)).toEqual(winBefore);
    expect(bankOf(mock, 1)).toEqual(macBefore);
  });

  it('G6* (D6): non-timeout/non-noEcho error on first generic 02 04 01 leaves modeReads "unknown" and next read still asks', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0, keymapBanks: true });
    // Fail the connect-time facts read's 02 04 01 with a non-timeout/non-noEcho error so modeReads stays 'unknown'
    // and the exclusive backup finishes before testing device.checkKeyboardProfile() directly.
    vi.spyOn(mock, 'getSystemMode').mockRejectedValueOnce(new Error('transient usb error'));
    const device = useDeviceStore();
    await device.adoptFromFirmware(mock, true);
    await useMkbwStore().waitForFactsRead();
    expect(device.modeReads).toBe('unknown');

    vi.spyOn(mock, 'getSystemMode').mockRejectedValueOnce(new Error('transient usb error'));
    await device.checkKeyboardProfile();
    expect(device.modeReads).toBe('unknown');

    const beforeNext = mock.frameLog.length;
    await device.checkKeyboardProfile();
    expect(mock.frameLog.slice(beforeNext).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toHaveLength(1);
    expect(device.modeReads).toBe('yes');
  });

  it('G7 (D1, D2, D16): idle check ignores answer if busy (D1) or keyboardMode changed meanwhile (D2); followKeyboardMode ignores stale from (D16)', async () => {
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const toast = useToast();

    await keymap.load();
    expect(device.keyboardMode).toBe(0);

    // D1: exclusive/write starts while idle check's 02 04 01 is in flight -> answer ignored.
    {
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((r) => { enter = r; });
      const gate = new Promise<void>((r) => { release = r; });
      vi.spyOn(mock, 'getSystemMode').mockImplementationOnce(async () => {
        enter();
        await gate;
        return 1;
      });
      clearToasts();
      const poll = device.checkKeyboardProfile();
      await entered;
      const releaseExclusive = device.holdExclusive();
      release();
      await poll;
      releaseExclusive();
      expect(device.keyboardMode).toBe(0);
      expect(keymap.loadedMode).toBe(0);
      expect(toast.items.value).toEqual([]);
    }

    // D2: keyboardMode changed (0 -> null via forgetKeyboardMode) while idle check's 02 04 01 was in flight -> stale 0 answer must NOT re-record 0.
    {
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((r) => { enter = r; });
      const gate = new Promise<void>((r) => { release = r; });
      vi.spyOn(mock, 'getSystemMode').mockImplementationOnce(async () => {
        enter();
        await gate;
        return 0;
      });
      clearToasts();
      const poll = device.checkKeyboardProfile();
      await entered;
      device.forgetKeyboardMode();
      expect(device.keyboardMode).toBeNull();
      release();
      await poll;
      expect(device.keyboardMode).toBeNull();
      expect(toast.items.value).toEqual([]);
      device.noteKeyboardMode(1);
    }

    // D16: followKeyboardMode with outdated `from` does nothing (0 frames, 0 toasts).
    {
      clearToasts();
      const frames = captureAllOut(mock);
      await device.followKeyboardMode(0, 0, { from: 0 });
      await device.followKeyboardMode(0, 0, { from: null });
      expect(device.keyboardMode).toBe(1);
      expect(frames).toEqual([]);
      expect(toast.items.value).toEqual([]);
    }
  });

  it('G8* (D13, D15): followKeyboardMode clears layer0 on row read failure (D13) and still toasts when same mode has dropped edits (D15)', async () => {
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const toast = useToast();

    await useSettingsStore().load();
    expect(device.layer0).toHaveLength(PHYSICAL_KEYS.length);

    // D13: layer-0 read throws during followKeyboardMode -> layer0 becomes [].
    vi.spyOn(mock, 'getKeymapRow').mockRejectedValueOnce(new Error('row read failed'));
    clearToasts();
    await device.followKeyboardMode(1);
    expect(device.keyboardMode).toBe(1);
    expect(device.layer0).toEqual([]);
    expect(toast.items.value).toHaveLength(1);

    // D15: keyboardMode is already 1, but dropped = 2 > 0 -> still shows dropped toast.
    clearToasts();
    await device.followKeyboardMode(1, 2);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].kind).toBe('warn');
    expect(toast.items.value[0].text).toBe(
      t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 2 }),
    );
  });

  it('G9* (Y2): exact frames of one AE64 batch with two keymap edits and one lighting edit (one 02 04 01 before writes + one M4 at end)', async () => {
    const mock = await connectAe64(true);
    const keymap = useKeymapStore();
    const lighting = useLightingStore();
    const sync = useSyncStore();

    await keymap.load();
    await lighting.load();

    const frames: string[] = [];
    mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out') frames.push(hexPrefix(bytes, 5));
    });

    keymap.applyKeycode([KEY_Q.id, KEY_W.id], 0x0005);
    lighting.applyBase(0, { brightness: 45 }, 'brightness');
    await sync.flush();

    const qPos = `${KEY_Q.row.toString(16).padStart(2, '0')} ${KEY_Q.col.toString(16).padStart(2, '0')}`;
    const wPos = `${KEY_W.row.toString(16).padStart(2, '0')} ${KEY_W.col.toString(16).padStart(2, '0')}`;
    expect(frames).toEqual([
      '02 03 01 00 00',
      '02 04 01 00 00',
      `03 04 00 ${qPos}`,
      `03 04 00 ${wPos}`,
      `05 02 00 00 ${lighting.area0Base!.openMode.toString(16).padStart(2, '0')}`,
      `02 02 0${SAVE_GROUP.LAYOUT} 00 00`,
      `02 02 0${SAVE_GROUP.LIGHTING} 00 00`,
      `03 03 00 ${qPos}`,
      `03 03 00 ${wPos}`,
      '05 01 00 00 00',
      '02 03 01 00 00',
      '02 04 01 00 00',
    ]);
  });

  it('G10 (Y4): when both modeGuard.moved and guard.moved fire in one batch, only the profile is followed (1 toast)', async () => {
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const sync = useSyncStore();
    const toast = useToast();

    await useSettingsStore().load();
    mock.handle([0x02, 0x04, 0x02, 0x01]); // mode 0 -> 1
    mock.handle([0x02, 0x03, 0x02, 0x01]); // profile 0 -> 1

    clearToasts();
    // 1st job has keymapMode without profile (triggers modeGuard.moved = 1); 2nd has profile (triggers guard.moved = 1).
    sync.enqueue({ key: 'test:km', keymapMode: 0, label: 'km', write: async () => undefined });
    sync.enqueue({ key: 'test:prof', profile: 0, label: 'prof', write: async () => undefined });
    await sync.flush().catch(() => undefined);

    expect(device.activeProfile).toBe(1);
    expect(device.keyboardMode).toBe(0);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].text).toBe(t('device.keyboardSwitchedDropped', { n: 2, m: 1, k: 1 }));
  });

  it('G11* (T5, Y5): read-back after app mode write (T5) and mode read of a batch (Y5) record keyboardMode so an immediate flip is followed', async () => {
    // T5: settings mode write without keymap loaded -> verify records keyboardMode = 1 -> immediate hardware flip to 0 is followed!
    {
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const settings = useSettingsStore();
      const sync = useSyncStore();
      const toast = useToast();

      await settings.load();
      settings.setSystemMode(1);
      await sync.flush();
      expect(device.keyboardMode).toBe(1);

      mock.handle([0x02, 0x04, 0x02, 0x00]);
      clearToasts();
      await device.checkKeyboardProfile();
      expect(device.keyboardMode).toBe(0);
      expect(settings.systemMode).toBe(0);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(t('device.keyboardMode', { mode: t('settings.systemModeWin') }));
      await device.disconnect({ flush: false });
    }

    // Y5 (AE64): keyboardMode null before batch -> batch mode read records 0 -> immediate flip to 1 is followed!
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();

      await keymap.load();
      device.forgetKeyboardMode();
      expect(device.keyboardMode).toBeNull();

      keymap.applyKeycode([KEY_Q.id], 0x0005);
      await sync.flush();
      expect(device.keyboardMode).toBe(0);

      mock.handle([0x02, 0x04, 0x02, 0x01]);
      clearToasts();
      await device.checkKeyboardProfile();
      await waitKeymapReady();
      expect(device.keyboardMode).toBe(1);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(t('device.keyboardMode', { mode: t('settings.systemModeMac') }));
      await device.disconnect({ flush: false });
    }

    // Y5 (generic): keyboardMode null before generic batch -> batch mode read records 0 -> immediate flip to 1 is followed!
    {
      setActivePinia(createPinia());
      clearToasts();
      const { mock, device, keymap, sync } = await connectGenericForMode({ keymapBanks: true });
      const toast = useToast();
      await advanceUntilSettled(keymap.load(), { stepMs: 5 });
      device.forgetKeyboardMode();
      expect(device.keyboardMode).toBeNull();

      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      keymap.applyKeycode([qKey.id], 0x0005);
      await advanceUntilSettled(sync.flush(), { stepMs: 5 });
      expect(device.keyboardMode).toBe(0);

      mock.setHardwareSystemMode(1);
      clearToasts();
      await advanceUntilSettled(device.checkKeyboardProfile(), { stepMs: 5 });
      expect(device.keyboardMode).toBe(1);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(t('device.keyboardMode', { mode: t('settings.systemModeMac') }));
    }
  });

  it('G12* (T4): newer pick in Settings is not overwritten by the read-back of the older mode write', async () => {
    const mock = await connectAe64(true);
    const settings = useSettingsStore();
    const sync = useSyncStore();

    await settings.load();
    let enterVerify!: () => void;
    let releaseVerify!: () => void;
    const verifyEntered = new Promise<void>((r) => { enterVerify = r; });
    const verifyGate = new Promise<void>((r) => { releaseVerify = r; });
    const origGet = MockTransport.prototype.getSystemMode;
    vi.spyOn(mock, 'getSystemMode').mockImplementationOnce(async () => {
      enterVerify();
      await verifyGate;
      return origGet.call(mock);
    });

    settings.setSystemMode(1);
    const firstFlush = sync.flush();
    await verifyEntered;

    // User picks Windows (0) before the read-back of macOS (1) finishes.
    settings.setSystemMode(0);
    const releaseHold = sync.hold();
    expect(settings.systemMode).toBe(0);
    expect(sync.hasPending('settings:systemMode')).toBe(true);

    releaseVerify();
    await firstFlush;

    // Older read-back (1) MUST NOT overwrite the newer queued pick (0).
    expect(settings.systemMode).toBe(0);
    expect(sync.hasPending('settings:systemMode')).toBe(true);

    releaseHold();
    await sync.flush();
    expect(await mock.getSystemMode()).toBe(0);
    expect(settings.systemMode).toBe(0);
  });

  it('G13* (T7, T8): generic settings.load() follows a changed mode (T7) and skips 02 04 01 when modeReads is "no" (T8)', async () => {
    // T7: generic settings.load() detects mode change and follows it.
    {
      const { mock, device, keymap, settings } = await connectGenericForMode({ keymapBanks: true });
      const toast = useToast();
      await advanceUntilSettled(keymap.load(), { stepMs: 5 });
      expect(device.keyboardMode).toBe(0);
      expect(keymap.loadedMode).toBe(0);

      const lwinKey = device.keys.find((k) => k.row === 5 && k.col === 1)!;
      mock.setHardwareSystemMode(1);
      clearToasts();
      await advanceUntilSettled(settings.load(), { stepMs: 5 });

      expect(device.keyboardMode).toBe(1);
      expect(settings.loaded).toBe(true);
      expect(settings.answered.systemMode).toBe(true);
      expect(settings.systemMode).toBe(1);
      expect(keymap.loadedMode).toBe(1);
      expect(keymap.values[0][lwinKey.id]).toBe(0xe2);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(t('device.keyboardMode', { mode: t('settings.systemModeMac') }));
      await advanceUntilSettled(device.disconnect({ flush: false }), { stepMs: 2 });
    }

    // T8: generic with modeReads === 'no' sends 0 02 04 01 during settings.load().
    {
      setActivePinia(createPinia());
      const { mock, device, keymap, settings } = await connectGenericForMode({ quirks: { missing: '02 04 01' } });
      await advanceUntilSettled(keymap.load(), { stepMs: 100 });
      expect(device.modeReads).toBe('no');

      const startLog = mock.frameLog.length;
      await advanceUntilSettled(settings.load(), { stepMs: 5 });
      const sent = mock.frameLog.slice(startLog).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01);
      expect(sent).toEqual([]);
      expect(settings.loaded).toBe(true);
      expect(settings.answered.systemMode).toBe(false);
    }
  });

  it('G14* (R4, R5, R7, R8): restore follows mode change that stopped it (R4), not a mode it put back itself (R5), and shows new factory list + key count after switch (R7, R8)', async () => {
    // R4: restore stopped by mode change calls followKeyboardMode before finally reloads (still followed even if reloads fail).
    {
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const diag = useDiagnosticsStore();
      const keymap = useKeymapStore();
      const settings = useSettingsStore();
      const toast = useToast();

      const payload = await diag.generateBackup();
      payload.keymap[0][KEY_Q.id] = 0x0005;
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));

      const origGetProfile = MockTransport.prototype.getActiveProfile;
      vi.spyOn(mock, 'getActiveProfile').mockImplementationOnce(async () => {
        mock.handle([0x02, 0x04, 0x02, 0x01]);
        return origGetProfile.call(mock);
      });
      const origLoad = keymap.load;
      let loadCalls = 0;
      let modeAtFinallyLoad: number | null = null;
      vi.spyOn(keymap, 'load').mockImplementation(async (force?: boolean) => {
        loadCalls++;
        if (loadCalls === 1) return origLoad(force);
        // 2nd call is finally's reload: followKeyboardMode must ALREADY have moved keyboardMode to 1.
        modeAtFinallyLoad = device.keyboardMode;
        throw new Error('reload failed');
      });
      const origSettingsLoad = settings.load;
      let settingsCalls = 0;
      vi.spyOn(settings, 'load').mockImplementation(async () => {
        settingsCalls++;
        if (settingsCalls === 1) return origSettingsLoad();
        throw new Error('settings reload failed');
      });

      clearToasts();
      await expect(diag.applyRestore(diff)).rejects.toThrow(
        t('diagnostics.restoreModeChanged', { mode: t('settings.systemModeMac') }),
      );
      expect(modeAtFinallyLoad).toBe(1);
      expect(device.keyboardMode).toBe(1);
      expect(settings.systemMode).toBe(1);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(t('device.keyboardMode', { mode: t('settings.systemModeMac') }));
      await device.disconnect({ flush: false });
    }

    // R5: mode-changing restore (0 -> 1) sees unexpected mode 2 in main session, puts board back to 0 itself -> does NOT follow 2!
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const diag = useDiagnosticsStore();
      const settings = useSettingsStore();
      const toast = useToast();

      await mock.setSystemMode(1);
      const payload = await diag.generateBackup();
      payload.keymap[0][KEY_Q.id] = 0x0005;
      await mock.setSystemMode(0);
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));

      const origGetProfile = MockTransport.prototype.getActiveProfile;
      let profileCalls = 0;
      vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
        profileCalls++;
        if (profileCalls === 2) mock.handle([0x02, 0x04, 0x02, 0x02]); // mode 2: neither expected 1 nor old 0
        return origGetProfile.call(mock);
      });
      const followSpy = vi.spyOn(device, 'followKeyboardMode');
      clearToasts();
      await expect(diag.applyRestore(diff)).rejects.toThrow(
        t('diagnostics.restoreModeChanged', { mode: t('settings.systemModeWin') }),
      );
      expect(followSpy).not.toHaveBeenCalled();
      expect(await mock.getSystemMode()).toBe(0);
      expect(device.keyboardMode).toBe(0);
      expect(settings.systemMode).toBe(0);
      expect(toast.items.value).toEqual([]);
      await device.disconnect({ flush: false });
    }

    // R7, R8: refusal after mode switch updates importDiff.factory, keymapDiffCount, settingsDiffCount and the open dialog.
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const diag = useDiagnosticsStore();

      await mock.setSystemMode(1);
      const payload = await diag.generateBackup();
      payload.keymap[1][KEY_Q.id] = 0x0005;
      payload.keymap[2][KEY_TAB.id] = 0x0004;
      payload.globalSettings.systemMode = 1;
      await mock.setSystemMode(0);

      bankOf(mock, 0)[1][KEY_Q.row][KEY_Q.col] = 0xf20a; // factory key in mode 0
      bankOf(mock, 1)[2][KEY_TAB.row][KEY_TAB.col] = 0xf200; // different factory key in mode 1
      await useKeymapStore().load(true);

      const router = createRouter({ history: createMemoryHistory(), routes });
      await router.push('/diagnostics');
      await router.isReady();
      const wrapper = mount(DiagnosticsPage, { global: { plugins: [router] }, attachTo: document.body });
      activeWrappers.push(wrapper);
      await flushPromises();

      const file = new File([JSON.stringify(payload)], 'mac.json', { type: 'application/json' });
      Object.defineProperty(file, 'text', { value: () => Promise.resolve(JSON.stringify(payload)) });
      const input = wrapper.find<HTMLInputElement>('input[type="file"]').element;
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input.dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(document.body.querySelector('.dlg__panel')).not.toBeNull());

      // Against mode 0 bank, Win/Mac differences inflate keymapDiffCount well past 2.
      expect(diag.importDiff!.keymapDiffCount).toBeGreaterThan(2);
      const panel = () => document.body.querySelector<HTMLElement>('.dlg__panel')!;
      const applyBtn = () => [...panel().querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent?.trim() === t('diagnostics.importConfirm'))!;

      panel().querySelector<HTMLInputElement>('[data-test="restore-factory"] input[type="checkbox"]')!.click();
      await flushPromises();
      applyBtn().click();
      await vi.waitFor(() => expect(diag.isRestoring).toBe(false));
      await flushPromises();

      // After B3 refusal in mode 1 bank: exact target key count (2), settings count (1 = systemMode), new factory list.
      expect(diag.importDiff!.keymapDiffCount).toBe(2);
      expect(diag.importDiff!.settingsDiffCount).toBe(1);
      expect(diag.importDiff!.factory).toEqual([{ layer: 2, id: KEY_TAB.id, code: 0x0004, factory: 0xf200 }]);
      expect(panel().textContent).toContain(t('diagnostics.importDiffKeymap', { n: 2 }));
      expect(panel().textContent).toContain(t('diagnostics.importDiffSettings', { n: 1 }));
      const warn = panel().querySelector('[data-test="restore-factory"]')!;
      expect(warn.textContent).toContain('Fn2 · Tab');
      expect(warn.textContent).toContain('0xF200');
      expect(warn.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
      expect(applyBtn().disabled).toBe(true);
    }
  });

  it('G15* (K3, K4, K5): generic keymap job of a forgotten bank sends no write (K3), and neither verify (K4) nor onDrop (K5) touches the new bank', async () => {
    const { mock, device, keymap, sync } = await connectGenericForMode({ keymapBanks: true });
    await advanceUntilSettled(keymap.load(), { stepMs: 5 });

    const lwinKey = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    expect(keymap.values[0][lwinKey.id]).toBe(0xe3);

    let staleJob: SyncJob | undefined;
    const origEnq = sync.enqueue;
    const enqSpy = vi.spyOn(sync, 'enqueue').mockImplementation((job) => { staleJob = job; origEnq(job); });
    keymap.applyKeycode([lwinKey.id], 0x0004);
    enqSpy.mockRestore();
    expect(staleJob).toBeDefined();

    // Switch hardware to macOS and follow -> old bank forgotten, macOS bank (0xe2) loaded.
    mock.setHardwareSystemMode(1);
    await advanceUntilSettled(device.checkKeyboardProfile(), { stepMs: 5 });
    expect(keymap.loadedMode).toBe(1);
    expect(keymap.values[0][lwinKey.id]).toBe(0xe2);
    expect(device.layer0[lwinKey.id]).toBe(0xe2);

    // K3: stale job write returns 'skip' with 0 write frames and leaves macOS bank untouched.
    const macBefore = snapshotGenericBank(mock, 1);
    const startLog = mock.frameLog.length;
    expect(await staleJob!.write(mock)).toBe('skip');
    expect(mock.frameLog.slice(startLog).filter((e) => e.req[0] === 0x03 && e.req[1] === 0x04)).toEqual([]);
    expect(genericBankOf(mock, 1)).toEqual(macBefore);

    // K4: stale job verify must NOT update fresh or device.layer0 of the new bank.
    vi.spyOn(mock, 'getKeycode').mockResolvedValueOnce(0x001e);
    await staleJob!.verify!(mock);
    expect(device.layer0[lwinKey.id]).toBe(0xe2);

    // Make a new optimistic edit in mode 1: its targets().before proves `fresh` is still 0xe2 (K4),
    // and its optimistic value (0x0005) proves stale onDrop does not revert it to 0xe2 (K5).
    let freshJob: SyncJob | undefined;
    const enqSpy2 = vi.spyOn(sync, 'enqueue').mockImplementation((job) => { freshJob = job; origEnq(job); });
    keymap.applyKeycode([lwinKey.id], 0x0005);
    enqSpy2.mockRestore();
    const targets = typeof freshJob!.targets === 'function' ? freshJob!.targets() : freshJob!.targets;
    expect(targets).toEqual([{ target: `keymap:0:${lwinKey.row},${lwinKey.col}`, before: 0xe2 }]);
    expect(keymap.values[0][lwinKey.id]).toBe(0x0005);
    expect(device.layer0[lwinKey.id]).toBe(0x0005);

    // K5: stale job onDrop must NOT touch the new bank's values or layer0.
    staleJob!.onDrop!('stale');
    expect(keymap.values[0][lwinKey.id]).toBe(0x0005);
    expect(device.layer0[lwinKey.id]).toBe(0x0005);
  });
});

describe('N1 & N2 (REVIEW-MODE2-FIXES-ad3d3c8): dropped-edit counts after mid-batch switch & disconnect during follow', () => {
  it('N1 texts & followKeyboardMode: device.keyboardModeAlsoDropped in vi, en (singular/plural), zh; left mode (known & null); quiet stays silent', async () => {
    await setLocale('vi');
    expect(t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 1 })).toBe(
      '1 thay đổi chưa lưu của keymap Windows đã bỏ.',
    );
    expect(t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeMac'), k: 2 })).toBe(
      '2 thay đổi chưa lưu của keymap macOS đã bỏ.',
    );

    await setLocale('en');
    expect(t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 1 })).toBe(
      'Dropped 1 unsaved change to the Windows keymap.',
    );
    expect(t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeMac'), k: 2 })).toBe(
      'Dropped 2 unsaved changes to the macOS keymap.',
    );

    expect(await setLocale('zh')).toBe('ok');
    expect(t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 1 })).toBe(
      'Windows 键位的 1 项未保存更改已放弃。',
    );
    expect(t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeMac'), k: 2 })).toBe(
      'macOS 键位的 2 项未保存更改已放弃。',
    );

    await setLocale('en');
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const toast = useToast();
    const warnMsg = 'Base warning.';

    // 1. keyboardMode = 0 -> real = 1 => left mode is Windows.
    device.noteKeyboardMode(0);
    clearToasts();
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    await device.followKeyboardMode(1, 2, { message: warnMsg });
    expect(toast.items.value.map((x) => x.text)).toEqual([
      `${warnMsg} Dropped 2 unsaved changes to the Windows keymap.`,
    ]);

    // 2. keyboardMode = 1 -> real = 0 => left mode is macOS.
    clearToasts();
    mock.handle([0x02, 0x04, 0x02, 0x00]);
    await device.followKeyboardMode(0, 1, { message: warnMsg });
    expect(toast.items.value.map((x) => x.text)).toEqual([
      `${warnMsg} Dropped 1 unsaved change to the macOS keymap.`,
    ]);

    // 3. keyboardMode = null -> real = 1 => left mode is the other of 0/1 (Windows).
    device.forgetKeyboardMode();
    expect(device.keyboardMode).toBeNull();
    clearToasts();
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    await device.followKeyboardMode(1, 1, { message: warnMsg });
    expect(toast.items.value.map((x) => x.text)).toEqual([
      `${warnMsg} Dropped 1 unsaved change to the Windows keymap.`,
    ]);

    // 4. keyboardMode = null -> real = 0 => left mode is the other of 0/1 (macOS).
    device.forgetKeyboardMode();
    clearToasts();
    mock.handle([0x02, 0x04, 0x02, 0x00]);
    await device.followKeyboardMode(0, 2, { message: warnMsg });
    expect(toast.items.value.map((x) => x.text)).toEqual([
      `${warnMsg} Dropped 2 unsaved changes to the macOS keymap.`,
    ]);

    // 5. quiet stays silent even with message and dropped > 0.
    clearToasts();
    mock.handle([0x02, 0x04, 0x02, 0x01]);
    await device.followKeyboardMode(1, 3, { message: warnMsg, quiet: true });
    expect(toast.items.value).toEqual([]);
  });

  it('N1 table (4 cells): 3 keys saved, keyboard switches at 3rd write (profile / mode × 2 more edits / first write failed, incl. attempt 3 drop)', async () => {
    await setLocale('en');

    // Cell (1, 1): Profile switch × 2 more edits made meanwhile -> Check 3 changes + Dropped 2 to profile 1.
    {
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      const toast = useToast();
      await perf.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 5);
      const origSet = MockTransport.prototype.setPerformance;
      let writes = 0;
      vi.spyOn(mock, 'setPerformance').mockImplementation(async (...a) => {
        writes++;
        if (writes === 3) {
          mock.handle([0x02, 0x03, 0x02, 1]);
          perf.apply([ks[3].id, ks[4].id], () => ({ rtPress: 0.5 }), 'RT press');
        }
        return origSet.apply(mock, a);
      });

      clearToasts();
      perf.apply([ks[0].id, ks[1].id, ks[2].id], () => ({ rtPress: 0.4 }), 'RT press');
      await sync.flush().catch(() => undefined);

      expect(device.activeProfile).toBe(1);
      expect(sync.state).toBe('saved');
      expect(sync.pendingCount()).toBe(0);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].kind).toBe('warn');
      expect(toast.items.value[0].text).toBe(
        `${t('sync.switchedWhileSaving', { n: 2, k: 3 })} ${t('device.keyboardSwitchedAlsoDropped', { m: 1, k: 2 })}`,
      );
      await device.disconnect({ flush: false });
    }

    // Cell (1, 2): Mode switch × 2 more edits made meanwhile -> Check 3 keys + Dropped 2 to Windows keymap.
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();
      await keymap.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 5);
      const origSet = MockTransport.prototype.setKeycode;
      let writes = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
        writes++;
        if (writes === 3) {
          mock.handle([0x02, 0x04, 0x02, 1]);
          keymap.applyKeycode([ks[3].id, ks[4].id], 0x003b);
        }
        return origSet.call(mock, pos, code, layer);
      });

      clearToasts();
      keymap.applyKeycode([ks[0].id, ks[1].id, ks[2].id], 0x003a);
      await sync.flush().catch(() => undefined);
      await waitKeymapReady();

      expect(device.keyboardMode).toBe(1);
      expect(sync.state).toBe('saved');
      expect(sync.pendingCount()).toBe(0);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].kind).toBe('warn');
      expect(toast.items.value[0].text).toBe(
        `${t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 3 })} ${t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 2 })}`,
      );
      await device.disconnect({ flush: false });
    }

    // Cell (2, 1a): Profile switch × first write failed (attempt 1 retry) -> Check 2 changes + Dropped 1 to profile 1.
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      const toast = useToast();
      await perf.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 3);
      const origSet = MockTransport.prototype.setPerformance;
      let writes = 0;
      vi.spyOn(mock, 'setPerformance').mockImplementation(async (...a) => {
        writes++;
        if (writes === 1) throw new Error('first perf write failed');
        if (writes === 3) mock.handle([0x02, 0x03, 0x02, 1]);
        return origSet.apply(mock, a);
      });

      clearToasts();
      perf.apply(ks.map((k) => k.id), () => ({ rtPress: 0.4 }), 'RT press');
      await sync.flush().catch(() => undefined);

      expect(device.activeProfile).toBe(1);
      expect(sync.state).toBe('saved');
      expect(sync.pendingCount()).toBe(0);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].kind).toBe('warn');
      expect(toast.items.value[0].text).toBe(
        `${t('sync.switchedWhileSaving', { n: 2, k: 2 })} ${t('device.keyboardSwitchedAlsoDropped', { m: 1, k: 1 })}`,
      );
      await device.disconnect({ flush: false });
    }

    // Cell (2, 1b): Profile switch × first write failed on last attempt (attempt 3 -> dropped[]) -> Check 2 + Dropped 1, NO separate drop toast.
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      const toast = useToast();
      await perf.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 3);
      const origSet = MockTransport.prototype.setPerformance;
      let calls = 0;
      vi.spyOn(mock, 'setPerformance').mockImplementation(async (...a) => {
        calls++;
        if (calls <= 3) throw new Error('transient'); // ks[0] fails attempt 1, 2, and 3
        if (calls === 5) mock.handle([0x02, 0x03, 0x02, 1]);
        return origSet.apply(mock, a);
      });

      perf.apply([ks[0].id], () => ({ rtPress: 0.4 }), 'RT press');
      await sync.flush().catch(() => undefined); // attempt 1 fails
      await sync.flush().catch(() => undefined); // attempt 2 fails
      clearToasts();
      perf.apply([ks[1].id, ks[2].id], () => ({ rtPress: 0.4 }), 'RT press');
      await sync.flush().catch(() => undefined); // attempt 3: ks[0] drops unwritten, ks[1..2] write, switch at ks[2]

      expect(device.activeProfile).toBe(1);
      expect(sync.state).toBe('saved');
      expect(sync.pendingCount()).toBe(0);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].kind).toBe('warn');
      expect(toast.items.value[0].text).toBe(
        `${t('sync.switchedWhileSaving', { n: 2, k: 2 })} ${t('device.keyboardSwitchedAlsoDropped', { m: 1, k: 1 })}`,
      );
      await device.disconnect({ flush: false });
    }

    // Cell (2, 2a): Mode switch × first write failed (attempt 1 retry) -> Check 2 keys + Dropped 1 to Windows keymap.
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();
      await keymap.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 3);
      const origSet = MockTransport.prototype.setKeycode;
      let writes = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
        writes++;
        if (writes === 1) throw new Error('first keymap write failed');
        if (writes === 3) mock.handle([0x02, 0x04, 0x02, 1]);
        return origSet.call(mock, pos, code, layer);
      });

      clearToasts();
      keymap.applyKeycode(ks.map((k) => k.id), 0x003a);
      await sync.flush().catch(() => undefined);
      await waitKeymapReady();

      expect(device.keyboardMode).toBe(1);
      expect(sync.state).toBe('saved');
      expect(sync.pendingCount()).toBe(0);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].kind).toBe('warn');
      expect(toast.items.value[0].text).toBe(
        `${t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 2 })} ${t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 1 })}`,
      );
      await device.disconnect({ flush: false });
    }

    // Cell (2, 2b): Mode switch × first write failed on last attempt (attempt 3 -> dropped[]) -> Check 2 + Dropped 1, NO separate drop toast.
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();
      await keymap.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 3);
      const origSet = MockTransport.prototype.setKeycode;
      let calls = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
        calls++;
        if (calls <= 3) throw new Error('transient'); // ks[0] fails attempt 1, 2, and 3
        if (calls === 5) mock.handle([0x02, 0x04, 0x02, 1]);
        return origSet.call(mock, pos, code, layer);
      });

      keymap.applyKeycode([ks[0].id], 0x003a);
      await sync.flush().catch(() => undefined); // attempt 1 fails
      await sync.flush().catch(() => undefined); // attempt 2 fails
      clearToasts();
      keymap.applyKeycode([ks[1].id, ks[2].id], 0x003a);
      await sync.flush().catch(() => undefined); // attempt 3: ks[0] drops unwritten, ks[1..2] write, switch at ks[2]
      await waitKeymapReady();

      expect(device.keyboardMode).toBe(1);
      expect(sync.state).toBe('saved');
      expect(sync.pendingCount()).toBe(0);
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].kind).toBe('warn');
      expect(toast.items.value[0].text).toBe(
        `${t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 2 })} ${t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 1 })}`,
      );
    }
  });

  it('N1 overlap: failed write + newer queued edit on the same key counts once (profile & mode, retry & attempt 3)', async () => {
    await setLocale('en');

    // 1. Profile switch: ks[0] fails write (retry) AND ks[0] + ks[3] queued meanwhile -> wrote=2, dropped=2 (NOT 3).
    {
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      const toast = useToast();
      await perf.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 4);
      const origSet = MockTransport.prototype.setPerformance;
      let writes = 0;
      vi.spyOn(mock, 'setPerformance').mockImplementation(async (...a) => {
        writes++;
        if (writes === 1) throw new Error('ks0 failed');
        if (writes === 3) {
          mock.handle([0x02, 0x03, 0x02, 1]);
          perf.apply([ks[0].id, ks[3].id], () => ({ rtPress: 0.6 }), 'RT press');
        }
        return origSet.apply(mock, a);
      });

      clearToasts();
      perf.apply([ks[0].id, ks[1].id, ks[2].id], () => ({ rtPress: 0.4 }), 'RT press');
      await sync.flush().catch(() => undefined);

      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(
        `${t('sync.switchedWhileSaving', { n: 2, k: 2 })} ${t('device.keyboardSwitchedAlsoDropped', { m: 1, k: 2 })}`,
      );
      await device.disconnect({ flush: false });
    }

    // 2. Profile switch: ks[0] fails attempt 3 (dropped[]) AND ks[0] + ks[3] queued meanwhile -> wrote=2, dropped=2 (NOT 3).
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const perf = usePerformanceStore();
      const sync = useSyncStore();
      const toast = useToast();
      await perf.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 4);
      const origSet = MockTransport.prototype.setPerformance;
      let calls = 0;
      vi.spyOn(mock, 'setPerformance').mockImplementation(async (...a) => {
        calls++;
        if (calls <= 3) throw new Error('ks0 transient');
        if (calls === 5) {
          mock.handle([0x02, 0x03, 0x02, 1]);
          perf.apply([ks[0].id, ks[3].id], () => ({ rtPress: 0.6 }), 'RT press');
        }
        return origSet.apply(mock, a);
      });

      perf.apply([ks[0].id], () => ({ rtPress: 0.4 }), 'RT press');
      await sync.flush().catch(() => undefined);
      await sync.flush().catch(() => undefined);
      clearToasts();
      perf.apply([ks[1].id, ks[2].id], () => ({ rtPress: 0.4 }), 'RT press');
      await sync.flush().catch(() => undefined);

      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(
        `${t('sync.switchedWhileSaving', { n: 2, k: 2 })} ${t('device.keyboardSwitchedAlsoDropped', { m: 1, k: 2 })}`,
      );
      await device.disconnect({ flush: false });
    }

    // 3. Mode switch: ks[0] fails write (retry) AND ks[0] + ks[3] queued meanwhile -> wrote=2, dropped=2 (NOT 3).
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();
      await keymap.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 4);
      const origSet = MockTransport.prototype.setKeycode;
      let writes = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
        writes++;
        if (writes === 1) throw new Error('ks0 failed');
        if (writes === 3) {
          mock.handle([0x02, 0x04, 0x02, 1]);
          keymap.applyKeycode([ks[0].id, ks[3].id], 0x003c);
        }
        return origSet.call(mock, pos, code, layer);
      });

      clearToasts();
      keymap.applyKeycode([ks[0].id, ks[1].id, ks[2].id], 0x003a);
      await sync.flush().catch(() => undefined);
      await waitKeymapReady();

      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(
        `${t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 2 })} ${t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 2 })}`,
      );
      await device.disconnect({ flush: false });
    }

    // 4. Mode switch: ks[0] fails attempt 3 (dropped[]) AND ks[0] + ks[3] queued meanwhile -> wrote=2, dropped=2 (NOT 3).
    {
      setActivePinia(createPinia());
      clearToasts();
      const mock = await connectAe64(true);
      const device = useDeviceStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      const toast = useToast();
      await keymap.load();

      const ks = device.keys.filter((k) => k.row === 2).slice(0, 4);
      const origSet = MockTransport.prototype.setKeycode;
      let calls = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
        calls++;
        if (calls <= 3) throw new Error('ks0 transient');
        if (calls === 5) {
          mock.handle([0x02, 0x04, 0x02, 1]);
          keymap.applyKeycode([ks[0].id, ks[3].id], 0x003c);
        }
        return origSet.call(mock, pos, code, layer);
      });

      keymap.applyKeycode([ks[0].id], 0x003a);
      await sync.flush().catch(() => undefined);
      await sync.flush().catch(() => undefined);
      clearToasts();
      keymap.applyKeycode([ks[1].id, ks[2].id], 0x003a);
      await sync.flush().catch(() => undefined);
      await waitKeymapReady();

      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].text).toBe(
        `${t('sync.modeSwitchedWhileSaving', { mode: t('settings.systemModeMac'), k: 2 })} ${t('device.keyboardModeAlsoDropped', { mode: t('settings.systemModeWin'), k: 2 })}`,
      );
    }
  });

  it('N2: connection lost during followKeyboardMode(modeGuard.after) with a lighting job waiting for retry -> state saved, pendingCount 0, flush rejects with sync.lost', async () => {
    const mock = await connectAe64(true);
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const lighting = useLightingStore();
    const sync = useSyncStore();

    await keymap.load();
    await lighting.load();

    // Flip mode during keymap write so modeGuard.after === 1.
    const origSetKeycode = MockTransport.prototype.setKeycode;
    vi.spyOn(mock, 'setKeycode').mockImplementationOnce(async (pos, code, layer) => {
      mock.handle([0x02, 0x04, 0x02, 1]);
      return origSetKeycode.call(mock, pos, code, layer);
    });
    // Lighting verify mismatches so lighting stays in `retry`.
    const origGetBase = MockTransport.prototype.getLightingBase;
    vi.spyOn(mock, 'getLightingBase').mockImplementationOnce(async (area) => {
      const base = await origGetBase.call(mock, area);
      return { ...base, brightness: (base.brightness + 15) % 100 };
    });
    // Lose connection inside followKeyboardMode's layer-0 read.
    vi.spyOn(mock, 'getKeymapRow').mockImplementationOnce(async () => {
      mock.unplug();
      throw new Error('gone');
    });

    keymap.applyKeycode([KEY_Q.id], 0x003a);
    lighting.applyBase(0, { brightness: 45 }, 'brightness');

    let caught: unknown = null;
    try {
      await sync.flush();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ReportedError);
    expect((caught as Error).message).toBe(t('sync.lost'));
    expect(device.connected).toBe(false);
    expect(sync.state).toBe('saved');
    expect(sync.pendingCount()).toBe(0);

    // Reconnect: the old lighting job must not linger or retry on the next keyboard.
    const mock2 = await connectAe64(true);
    const writes = captureWrites(mock2);
    await sync.retry();
    expect(writes).toEqual([]);
    expect(sync.pendingCount()).toBe(0);
    expect(sync.state).toBe('saved');
  });
});
