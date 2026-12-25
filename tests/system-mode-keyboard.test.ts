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
import { BaseTransport, NoEchoError } from '../src/protocol/client';
import { createGenericMock, type GenericMockOptions, type GenericMockTransport } from '../src/protocol/mockGeneric';
import { isWriteCommand } from '../src/protocol/safety';
import { PROFILE_POLL_MS, pollKind, useDeviceStore } from '../src/stores/device';
import { useKeymapStore } from '../src/stores/keymap';
import { useSettingsStore } from '../src/stores/settings';
import { useLightingStore } from '../src/stores/lighting';
import { useHistoryStore } from '../src/stores/history';
import { useSyncStore } from '../src/stores/sync';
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
    expect(device.modeReads).toBe('unknown');

    // First idle check tries 02 04 01 ONCE -> timeout -> modeReads becomes 'no'; profile check NOT stopped, connection stays live.
    const t0 = mock.frameLog.length;
    await advanceUntilSettled(device.checkKeyboardProfile(), { stepMs: 100 });
    expect(device.modeReads).toBe('no');
    expect(device.connected).toBe(true);
    expect(mock.frameLog.slice(t0).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toHaveLength(1);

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
