// AE64 system-mode keymap bank handling (Parts 0, A, B):
// - MockTransport `keymapBanks` option (one shared bank vs separate Windows/macOS banks per profile).
// - Sync queue ordering (`last: true`), bank forgetting, undo filtering, layer-0/keymap reload, stale plans & dialogs.
// - Backup restore (`applyRestore`) switching mode before planning/writing keymap, rollback on failure, and factory-key refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import KeymapPage from '../src/pages/KeymapPage.vue';
import MacroPage from '../src/pages/MacroPage.vue';
import DiagnosticsPage from '../src/pages/DiagnosticsPage.vue';
import KeyPicker from '../src/components/ui/KeyPicker.vue';
import { routes } from '../src/router';
import { MockTransport, PHYSICAL_KEYS, SAVE_GROUP, keycodeLabel } from '../src/protocol';
import type { KeyPos } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useSettingsStore } from '../src/stores/settings';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { useSyncStore, SYNC_DEBOUNCE_MS } from '../src/stores/sync';
import { useHistoryStore } from '../src/stores/history';
import { RestoreRefusedError, useDiagnosticsStore } from '../src/stores/diagnostics';
import { useSelectionStore } from '../src/stores/selection';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { isProfilePoll } from './helpers/profilePoll';

class StubResizeObserver {
  constructor(private cb?: (e: unknown[]) => void) {}
  observe() { this.cb?.([{ contentRect: { width: 900 } }]); }
  unobserve() {}
  disconnect() {}
}

type MockBanksInternal = {
  profiles: { keymap: number[][][]; keymapMac?: number[][][] }[];
};

const hexPrefix = (bytes: ArrayLike<number>, n = 3) =>
  Array.from(bytes).slice(0, n).map((b) => b.toString(16).padStart(2, '0')).join(' ');

function keyByName(name: string) {
  return PHYSICAL_KEYS.find((k) => k.name === name)!;
}

function keyByPos(row: number, col: number) {
  return PHYSICAL_KEYS.find((k) => k.row === row && k.col === col)!;
}

const KEY_ESC = PHYSICAL_KEYS[0];
const KEY_Q = keyByName('Q');
const KEY_W = keyByName('W');
const KEY_TAB = keyByName('Tab');
const KEY_1 = keyByPos(1, 1);       // Fn1: F1 (Win) vs Bright - (Mac)
const KEY_LWIN = keyByPos(5, 1);    // Main: LWin 0xe3 (Win) vs LAlt 0xe2 (Mac)
const KEY_LALT = keyByPos(5, 2);    // Main: LAlt 0xe2 (Win) vs LWin 0xe3 (Mac)
const KEY_RALT = keyByPos(5, 9);    // Main: RAlt 0xe6 (Win) vs RWin 0xe7 (Mac)

function bankOf(mock: MockTransport, mode: 0 | 1, profile = 0): number[][][] {
  const p = (mock as unknown as MockBanksInternal).profiles[profile];
  return mode === 1 && p.keymapMac ? p.keymapMac : p.keymap;
}

function snapshotBank(mock: MockTransport, mode: 0 | 1, profile = 0): number[][][] {
  return bankOf(mock, mode, profile).map((layer) => layer.map((row) => row.slice()));
}

function captureOut(mock: MockTransport): string[] {
  const out: string[] = [];
  mock.onPacketRaw((dir, bytes) => {
    if (dir === 'out' && !isProfilePoll(bytes)) out.push(hexPrefix(bytes, 4));
  });
  return out;
}

function captureWrites(mock: MockTransport): string[] {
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

async function connectBoard(keymapBanks: boolean): Promise<MockTransport> {
  const mock = new FastMockTransport({ keymapBanks, latencyMs: 0 });
  const device = useDeviceStore();
  await device.adoptFromFirmware(mock, true);
  return mock;
}

async function waitKeymapReady(): Promise<void> {
  const device = useDeviceStore();
  const keymap = useKeymapStore();
  await vi.waitFor(() => {
    expect(keymap.loading).toBe(false);
    expect(keymap.loadedProfile).toBe(device.activeProfile);
  }, { timeout: 5000 });
}

let activeWrapper: VueWrapper | null = null;

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
  setLocale('en');
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  // Keep the 2 s active-profile poll from firing during real-timer tests.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(async () => {
  activeWrapper?.unmount();
  activeWrapper = null;
  document.body.innerHTML = '';
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore cleanup errors
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Part 0: MockTransport keymapBanks option', () => {
  it('keymapBanks: true keeps separate Windows/macOS banks per profile for 03 01, 03 02, 03 03, 03 04', async () => {
    const mock = new MockTransport({ keymapBanks: true, latencyMs: 0 });
    await mock.getDeviceInfo(); // arm boardAllowed

    // Layer 0 and Fn1 differ between mode 0 and mode 1.
    expect(await mock.getKeycode(KEY_LWIN, 0)).toBe(0xe3);
    expect(await mock.getKeycode(KEY_LALT, 0)).toBe(0xe2);
    expect(await mock.getKeycode(KEY_RALT, 0)).toBe(0xe6);
    expect(await mock.getKeycode(KEY_1, 1)).toBe(0x3a);

    await mock.setSystemMode(1);
    expect(await mock.getKeycode(KEY_LWIN, 0)).toBe(0xe2);
    expect(await mock.getKeycode(KEY_LALT, 0)).toBe(0xe3);
    expect(await mock.getKeycode(KEY_RALT, 0)).toBe(0xe7);
    expect(await mock.getKeycode(KEY_1, 1)).toBe(0x2070);
    // 03 01 row read matches 03 03 key read in mode 1
    const row5Mac = await mock.getKeymapRow(0, 5);
    expect(row5Mac[KEY_LWIN.col]).toBe(0xe2);
    expect(row5Mac[KEY_LALT.col]).toBe(0xe3);

    // 03 04 single-key write in mode 1 does not alter mode 0
    await mock.setKeycode(KEY_Q, 0x0005, 0);
    expect(await mock.getKeycode(KEY_Q, 0)).toBe(0x0005);

    // 03 02 full-row write via handle() in mode 1 does not alter mode 0
    const rowWrite = [0x03, 0x02, 0x00, 0x01, 0x06, 0x00]; // layer 0, row 1, col 0 = 0x0006 ('C')
    mock.handle(rowWrite);
    expect(await mock.getKeycode(KEY_ESC, 0)).toBe(0x0006);

    await mock.setSystemMode(0);
    expect(await mock.getKeycode(KEY_Q, 0)).toBe(0x0014);
    expect(await mock.getKeycode(KEY_ESC, 0)).toBe(0x0029);

    // Profile 1 also has its own separate mode-1 bank
    await mock.setActiveProfile(1);
    await mock.setSystemMode(1);
    expect(await mock.getKeycode(KEY_LWIN, 0)).toBe(0xe2);
    expect(await mock.getKeycode(KEY_Q, 0)).toBe(0x0014); // unaffected by profile 0's edit
  });

  it('keymapBanks: false (default) shares a single keymap bank across modes', async () => {
    const mock = new MockTransport({ latencyMs: 0 });
    await mock.getDeviceInfo();
    await mock.setSystemMode(1);
    await mock.setKeycode(KEY_Q, 0x0005, 0);
    await mock.setSystemMode(0);
    expect(await mock.getKeycode(KEY_Q, 0)).toBe(0x0005);
  });
});

describe.each([true, false])('AE64 system-mode bank handling (keymapBanks=%s)', (keymapBanks) => {
  it('mode change with keymap loaded updates values, layer0 and legends; same for undo and redo', async () => {
    const mock = await connectBoard(keymapBanks);
    const device = useDeviceStore();
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const history = useHistoryStore();
    const sync = useSyncStore();

    await settings.load();
    await keymap.load();

    const expectedWin0 = bankOf(mock, 0)[0][KEY_LWIN.row][KEY_LWIN.col];
    const expectedWinFn1 = bankOf(mock, 0)[1][KEY_1.row][KEY_1.col];
    const expectedMac0 = bankOf(mock, 1)[0][KEY_LWIN.row][KEY_LWIN.col];
    const expectedMacFn1 = bankOf(mock, 1)[1][KEY_1.row][KEY_1.col];

    expect(keymap.values[0][KEY_LWIN.id]).toBe(expectedWin0);
    expect(device.layer0[KEY_LWIN.id]).toBe(expectedWin0);
    expect(device.legend(KEY_LWIN)).toBe(keycodeLabel(expectedWin0).label);
    expect(keymap.legendFor(KEY_1, 1)).toBe(keycodeLabel(expectedWinFn1).label);

    // Switch to macOS
    settings.setSystemMode(1);
    await sync.flush();
    await waitKeymapReady();

    expect(settings.systemMode).toBe(1);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(expectedMac0);
    expect(keymap.values[1][KEY_1.id]).toBe(expectedMacFn1);
    expect(device.layer0[KEY_LWIN.id]).toBe(expectedMac0);
    expect(device.legend(KEY_LWIN)).toBe(keycodeLabel(expectedMac0).label);
    expect(keymap.legendFor(KEY_LWIN, 0)).toBe(keycodeLabel(expectedMac0).label);
    expect(keymap.legendFor(KEY_1, 1)).toBe(keycodeLabel(expectedMacFn1).label);

    // Undo back to Windows
    history.undo();
    await sync.flush();
    await waitKeymapReady();

    expect(settings.systemMode).toBe(0);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(expectedWin0);
    expect(keymap.values[1][KEY_1.id]).toBe(expectedWinFn1);
    expect(device.layer0[KEY_LWIN.id]).toBe(expectedWin0);
    expect(device.legend(KEY_LWIN)).toBe(keycodeLabel(expectedWin0).label);

    // Redo back to macOS
    history.redo();
    await sync.flush();
    await waitKeymapReady();

    expect(settings.systemMode).toBe(1);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(expectedMac0);
    expect(keymap.values[1][KEY_1.id]).toBe(expectedMacFn1);
    expect(device.layer0[KEY_LWIN.id]).toBe(expectedMac0);
    expect(device.legend(KEY_LWIN)).toBe(keycodeLabel(expectedMac0).label);
  });

  it('pending keymap edit then mode change before debounce: edit lands in old bank and 03 04 + commit precede 02 04 02', async () => {
    const mock = await connectBoard(keymapBanks);
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const sync = useSyncStore();

    await settings.load();
    await keymap.load();

    const macBefore = bankOf(mock, 1)[0][KEY_Q.row][KEY_Q.col];
    const frames = captureOut(mock);

    keymap.activeLayer = 0;
    keymap.applyKeycode([KEY_Q.id], 0x0004); // 'A'
    settings.setSystemMode(1);

    await sync.flush();
    await waitKeymapReady();

    const idxKeyWrite = frames.findIndex((f) => f.startsWith('03 04 '));
    const idxCommit = frames.findIndex((f) => f.startsWith(`02 02 0${SAVE_GROUP.LAYOUT}`));
    const idxMode = frames.findIndex((f) => f.startsWith('02 04 02'));
    expect(idxKeyWrite).toBeGreaterThanOrEqual(0);
    expect(idxCommit).toBeGreaterThan(idxKeyWrite);
    expect(idxMode).toBeGreaterThan(idxCommit);

    // Old bank (mode 0) has the edit; mode 1 bank is untouched when separate banks exist.
    expect(bankOf(mock, 0)[0][KEY_Q.row][KEY_Q.col]).toBe(0x0004);
    if (keymapBanks) {
      expect(bankOf(mock, 1)[0][KEY_Q.row][KEY_Q.col]).toBe(macBefore);
      expect(keymap.values[0][KEY_Q.id]).toBe(macBefore);
    } else {
      expect(keymap.values[0][KEY_Q.id]).toBe(0x0004);
    }
  });

  it('failed keymap edit holds back mode without looping; Retry writes edit first then mode', async () => {
    vi.useFakeTimers();
    const mock = await connectBoard(keymapBanks);
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const sync = useSyncStore();

    await settings.load();
    await keymap.load();

    const origSetKeycode = MockTransport.prototype.setKeycode;
    let shouldFail = true;
    const setKeycodeSpy = vi.spyOn(mock, 'setKeycode').mockImplementation(async function (this: MockTransport, pos, code, layer) {
      if (shouldFail) throw new Error('usb hiccup');
      return origSetKeycode.call(mock, pos, code, layer);
    });
    const setModeSpy = vi.spyOn(mock, 'setSystemMode');

    keymap.activeLayer = 0;
    keymap.applyKeycode([KEY_Q.id], 0x0005);
    settings.setSystemMode(1);

    await expect(sync.flush()).rejects.toThrow();
    expect(sync.state).toBe('error');
    expect(sync.pendingCount()).toBe(2);
    expect(setKeycodeSpy).toHaveBeenCalledTimes(1);
    expect(setModeSpy).not.toHaveBeenCalled();
    expect(await mock.getSystemMode()).toBe(0);

    // Advance well past debounce: must NOT loop retrying or overwrite 'error'.
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS * 10);
    expect(sync.state).toBe('error');
    expect(setKeycodeSpy).toHaveBeenCalledTimes(1);
    expect(setModeSpy).not.toHaveBeenCalled();

    // Board answers again -> Retry writes the edit first, then the mode.
    const frames = captureOut(mock);
    shouldFail = false;
    await sync.retry();
    await flushPromises();
    await waitKeymapReady();

    expect(sync.state).toBe('saved');
    expect(sync.pendingCount()).toBe(0);
    expect(await mock.getSystemMode()).toBe(1);
    expect(bankOf(mock, 0)[0][KEY_Q.row][KEY_Q.col]).toBe(0x0005);
    const idxKey = frames.findIndex((f) => f.startsWith('03 04 '));
    const idxCommit = frames.findIndex((f) => f.startsWith(`02 02 0${SAVE_GROUP.LAYOUT}`));
    const idxMode = frames.findIndex((f) => f.startsWith('02 04 02'));
    expect(idxKey).toBeGreaterThanOrEqual(0);
    expect(idxCommit).toBeGreaterThan(idxKey);
    expect(idxMode).toBeGreaterThan(idxCommit);
  });

  it('drops keymap undo entries on mode change while keeping lighting, settings and the mode entry itself', async () => {
    await connectBoard(keymapBanks);
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const lighting = useLightingStore();
    const history = useHistoryStore();
    const sync = useSyncStore();

    await settings.load();
    await keymap.load();
    await lighting.load();

    const origBrightness = lighting.area0Base!.brightness;
    lighting.applyBase(0, { brightness: 55 }, 'Brightness');
    settings.setRgbSleep(15);
    keymap.activeLayer = 0;
    keymap.applyKeycode([KEY_Q.id], 0x0004);
    const defDiff = await keymap.computeDefaultDiff(0);
    keymap.applyDefault(0, defDiff);
    await sync.flush();

    // Change system mode: keymap entries are dropped when mode writes; lighting, rgbSleep, and mode stay.
    settings.setSystemMode(1);
    await sync.flush();
    await waitKeymapReady();

    expect(history.canUndo).toBe(true);
    // 1st undo: systemMode (1 -> 0)
    history.undo();
    expect(settings.systemMode).toBe(0);
    // 2nd undo: rgbSleep (15 -> 0)
    history.undo();
    expect(settings.rgbSleep).toBe(0);
    // 3rd undo: lighting brightness (55 -> orig)
    history.undo();
    expect(lighting.area0Base!.brightness).toBe(origBrightness);
    // Keymap edits were dropped: nothing left on the undo stack!
    expect(history.canUndo).toBe(false);
    await sync.flush();
    await waitKeymapReady();
  });

  it('history coalescing preserves owner and dropOwned during undo/redo does not resurrect dropped entries', () => {
    const history = useHistoryStore();
    let v = 0;
    history.push({ label: 'k1', owner: 'keymap', coalesce: 'c', undo: () => { v = 0; }, redo: () => { v = 1; } });
    history.push({
      label: 'k2', coalesce: 'c', undo: () => { v = 1; }, redo: () => { v = 2; },
      absorb: (older) => ({ label: 'merged', undo: older.undo, redo: () => { v = 2; } }),
    });
    history.dropOwned('keymap');
    expect(history.canUndo).toBe(false);

    // Synchronous dropOwned('keymap') inside a keymap entry's undo must not push that entry onto redoStack.
    history.push({ label: 'keep', undo: () => { v = 10; }, redo: () => { v = 11; } });
    history.push({ label: 'drop-self', owner: 'keymap', undo: () => { history.dropOwned('keymap'); }, redo: () => undefined });
    history.undo();
    expect(history.canRedo).toBe(false);
    expect(history.canUndo).toBe(true); // 'keep' stayed
    void v;
  });

  it('edit after mode change lands in new bank; undoing twice (edit then mode) leaves both banks right', async () => {
    const mock = await connectBoard(keymapBanks);
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const history = useHistoryStore();
    const sync = useSyncStore();

    await settings.load();
    await keymap.load();

    const winBefore = snapshotBank(mock, 0);
    const macBefore = snapshotBank(mock, 1);

    settings.setSystemMode(1);
    await sync.flush();
    await waitKeymapReady();

    keymap.activeLayer = 0;
    keymap.applyKeycode([KEY_W.id], 0x0007); // 'D' on W in mode 1
    await sync.flush();

    expect(bankOf(mock, 1)[0][KEY_W.row][KEY_W.col]).toBe(0x0007);
    if (keymapBanks) {
      expect(bankOf(mock, 0)[0][KEY_W.row][KEY_W.col]).toBe(winBefore[0][KEY_W.row][KEY_W.col]);
    }

    // Undo both back-to-back before debounce: edit undo must land in mode 1 BEFORE mode returns to 0.
    history.undo(); // undoes edit
    history.undo(); // undoes mode
    await sync.flush();
    await waitKeymapReady();

    expect(await mock.getSystemMode()).toBe(0);
    expect(bankOf(mock, 0)).toEqual(winBefore);
    expect(bankOf(mock, 1)).toEqual(macBefore);
  });

  it('keymap load in flight when mode changes never lets old values appear', async () => {
    const mock = await connectBoard(keymapBanks);
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const sync = useSyncStore();
    await settings.load();

    // Pause the first getKeymapRow call of the initial mode-0 load while it is in flight.
    const origGetRow = MockTransport.prototype.getKeymapRow;
    let releaseFirstRow!: () => void;
    const firstRowGate = new Promise<void>((r) => { releaseFirstRow = r; });
    let hitGate = false;
    let enteredGate!: () => void;
    const gateEntered = new Promise<void>((r) => { enteredGate = r; });
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async function (this: MockTransport, layer, row) {
      if (!hitGate) {
        hitGate = true;
        // Read the mode-0 row now, then hold it until after mode 1 has been written.
        const stale = await origGetRow.call(mock, layer, row);
        enteredGate();
        await firstRowGate;
        return stale;
      }
      return origGetRow.call(mock, layer, row);
    });

    const staleLoad = keymap.load();
    await gateEntered;
    expect(keymap.loading).toBe(true);

    // Observe every assignment to keymap.values during the switch.
    const observedLWin: (number | undefined)[] = [];
    const expectedMac = bankOf(mock, 1)[0][KEY_LWIN.row][KEY_LWIN.col];

    settings.setSystemMode(1);
    const flushP = sync.flush();
    releaseFirstRow();
    await Promise.all([staleLoad, flushP]);
    await waitKeymapReady();
    observedLWin.push(keymap.values[0][KEY_LWIN.id]);

    expect(observedLWin).toEqual([expectedMac]);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(expectedMac);
    expect(keymap.values[1][KEY_1.id]).toBe(bankOf(mock, 1)[1][KEY_1.row][KEY_1.col]);
  });

  it('mode write or read-back failing all 3 attempts restores settings value and reloads keymap from board bank', async () => {
    // 1. setSystemMode fails all 3 attempts
    {
      const mock = await connectBoard(keymapBanks);
      const settings = useSettingsStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();

      await settings.load();
      await keymap.load();
      const expected0 = bankOf(mock, 0)[0][KEY_LWIN.row][KEY_LWIN.col];

      vi.spyOn(mock, 'setSystemMode').mockRejectedValue(new Error('usb error'));
      settings.setSystemMode(1);
      for (let i = 0; i < 3; i++) await sync.flush().catch(() => undefined);
      await waitKeymapReady();

      expect(sync.pendingCount()).toBe(0);
      expect(settings.systemMode).toBe(0);
      expect(keymap.loadedProfile).toBe(0);
      expect(keymap.values[0][KEY_LWIN.id]).toBe(expected0);
      expect(keymap.loadError).toBeNull();
    }

    // 2. getSystemMode read-back throws all 3 attempts
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const settings = useSettingsStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();

      await settings.load();
      await keymap.load();

      // Fail only the verify read-back after each setSystemMode attempt; recovery keymap.load() reads the real mode.
      const origSetMode = MockTransport.prototype.setSystemMode;
      const origGetMode = MockTransport.prototype.getSystemMode;
      let failNextReadBack = false;
      vi.spyOn(mock, 'setSystemMode').mockImplementation(async (m: number) => {
        await origSetMode.call(mock, m);
        failNextReadBack = true;
      });
      vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
        if (failNextReadBack) { failNextReadBack = false; throw new Error('read timeout'); }
        return origGetMode.call(mock);
      });
      settings.setSystemMode(1);
      for (let i = 0; i < 3; i++) await sync.flush().catch(() => undefined);
      await waitKeymapReady();

      expect(sync.pendingCount()).toBe(0);
      expect(settings.systemMode).toBe(1); // board switched; recovery keymap.load() read mode 1 and adopted it
      expect(keymap.loadedProfile).toBe(0);
      expect(keymap.values[0][KEY_LWIN.id]).toBe(bankOf(mock, 1)[0][KEY_LWIN.row][KEY_LWIN.col]);
      expect(keymap.loadError).toBeNull();
    }
  });

  /** Runs `during` while the board has the mode frame but has not switched yet. */
  async function whileSwitching(mock: MockTransport, during: () => Promise<void> | void): Promise<void> {
    const real = MockTransport.prototype.setSystemMode;
    vi.spyOn(mock, 'setSystemMode').mockImplementationOnce(async (m: number) => { await during(); await real.call(mock, m); });
    useSettingsStore().setSystemMode(1);
    await useSyncStore().flush();
    await useSyncStore().flush();
  }

  it('an edit made while the mode is being written is refused', async () => {
    const mock = await connectBoard(keymapBanks);
    const keymap = useKeymapStore();
    await useSettingsStore().load();
    await keymap.load();
    const mac = snapshotBank(mock, 1);
    const win = snapshotBank(mock, 0);
    await whileSwitching(mock, () => {
      expect(Object.keys(keymap.planKeycode([KEY_Q.id], 0x0005).after)).toEqual([]);
      keymap.applyKeycode([KEY_Q.id], 0x0005);
    });
    await waitKeymapReady();
    expect(bankOf(mock, 0)).toEqual(win);
    expect(bankOf(mock, 1)).toEqual(mac);
  });

  it('a page that loads the keymap while the mode is being written, and an edit made on it, never reach the new bank', async () => {
    const mock = await connectBoard(keymapBanks);
    const keymap = useKeymapStore();
    await useSettingsStore().load();
    const mac = snapshotBank(mock, 1);
    const win = snapshotBank(mock, 0);
    await whileSwitching(mock, async () => {
      await keymap.load();
      keymap.applyKeycode([KEY_Q.id], 0x0005);
      expect(keymap.values[0][KEY_Q.id]).toBe(0x0005);
    });
    const told = t('device.keyboardModeDropped', { mode: t('settings.systemModeMac'), k: 1 });
    expect(useToast().items.value.filter((x) => x.text === told)).toHaveLength(1);
    await waitKeymapReady();
    expect(keymap.values[0][KEY_LWIN.id]).toBe(mac[0][KEY_LWIN.row][KEY_LWIN.col]);
    expect(keymap.values[0][KEY_Q.id]).toBe(mac[0][KEY_Q.row][KEY_Q.col]);
    expect(bankOf(mock, 0)).toEqual(win);
    expect(bankOf(mock, 1)).toEqual(mac);
  });

  it('a lost read-back with the keymap never opened: layer 0 follows the bank the board really has', async () => {
    const mock = await connectBoard(keymapBanks);
    const device = useDeviceStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();
    await settings.load();
    const origSetMode = MockTransport.prototype.setSystemMode;
    const origGetMode = MockTransport.prototype.getSystemMode;
    let failNextReadBack = false;
    vi.spyOn(mock, 'setSystemMode').mockImplementation(async (m: number) => {
      await origSetMode.call(mock, m);
      failNextReadBack = true;
    });
    vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
      if (failNextReadBack) { failNextReadBack = false; throw new Error('read timeout'); }
      return origGetMode.call(mock);
    });
    settings.setSystemMode(1);
    for (let i = 0; i < 3; i++) await sync.flush().catch(() => undefined);
    await waitKeymapReady();
    expect(device.layer0[KEY_LWIN.id]).toBe(bankOf(mock, 1)[0][KEY_LWIN.row][KEY_LWIN.col]);
  });

  it('a refused restore says so when the old mode cannot be put back', async () => {
    const mock = await connectBoard(keymapBanks);
    const diag = useDiagnosticsStore();
    await mock.setSystemMode(1);
    const payload = await diag.generateBackup();
    payload.keymap[0][KEY_ESC.id] = 0xf204; // unassignable: refused after the mode was switched
    await mock.setSystemMode(0);
    const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
    const real = MockTransport.prototype.setSystemMode;
    vi.spyOn(mock, 'setSystemMode').mockImplementation(async (m: number) => {
      if (m === 0) throw new Error('usb');
      await real.call(mock, m);
    });
    const err = await diag.applyRestore(diff).then(() => null, (e: Error) => e);
    expect(err).not.toBeInstanceOf(RestoreRefusedError);
    expect(err!.message).toMatch(/Device settings could not be restored.*Unplug the keyboard/s);
    expect(useSettingsStore().systemMode).toBe(1); // shows what the board has
  });

  it('layer 0 read failing after a good mode write clears layer0 and still lets mode succeed', async () => {
    const mock = await connectBoard(keymapBanks);
    const device = useDeviceStore();
    const settings = useSettingsStore();
    const sync = useSyncStore();
    await settings.load();
    expect(device.layer0.length).toBe(PHYSICAL_KEYS.length);

    // Keymap is not loaded: only readLayer0 runs after getSystemMode.
    vi.spyOn(mock, 'getKeymapRow').mockRejectedValue(new Error('read hiccup'));
    settings.setSystemMode(1);
    await sync.flush();

    expect(sync.state).toBe('saved');
    expect(settings.systemMode).toBe(1);
    expect(await mock.getSystemMode()).toBe(1);
    expect(device.layer0).toEqual([]);
  });

  it('switchProfile and disconnect right after setSystemMode flush it first, and reset() lost count includes held-back mode', async () => {
    // 1. switchProfile flushes pending keymap edit + setSystemMode before 02 03 02
    {
      const mock = await connectBoard(keymapBanks);
      const device = useDeviceStore();
      const settings = useSettingsStore();
      const keymap = useKeymapStore();
      await settings.load();
      await keymap.load();

      const frames = captureOut(mock);
      keymap.activeLayer = 0;
      keymap.applyKeycode([KEY_Q.id], 0x0006);
      settings.setSystemMode(1);
      await device.switchProfile(1);

      const idxKey = frames.findIndex((f) => f.startsWith('03 04 '));
      const idxMode = frames.findIndex((f) => f.startsWith('02 04 02'));
      const idxProfile = frames.findIndex((f) => f.startsWith('02 03 02'));
      expect(idxKey).toBeGreaterThanOrEqual(0);
      expect(idxMode).toBeGreaterThan(idxKey);
      expect(idxProfile).toBeGreaterThan(idxMode);
      expect(await mock.getSystemMode()).toBe(1);
      expect(bankOf(mock, 0, 0)[0][KEY_Q.row][KEY_Q.col]).toBe(0x0006);
      expect(device.activeProfile).toBe(1);
      await device.disconnect({ flush: false });
    }

    // 2. disconnect() right after setSystemMode flushes it before closing
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const device = useDeviceStore();
      const settings = useSettingsStore();
      await settings.load();

      settings.setSystemMode(1);
      await device.disconnect();
      // MockTransport preserves memory after close()
      expect(mock.handle([0x02, 0x04, 0x01])[3]).toBe(1);
    }

    // 3. reset() during batch 1 counts both the in-flight edit and the held-back mode job as lost
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const settings = useSettingsStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      await settings.load();
      await keymap.load();

      let releaseWrite!: () => void;
      const gate = new Promise<void>((r) => { releaseWrite = r; });
      let inWrite!: () => void;
      const writeEntered = new Promise<void>((r) => { inWrite = r; });
      const origSet = MockTransport.prototype.setKeycode;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async function (this: MockTransport, pos, code, layer) {
        inWrite();
        await gate;
        return origSet.call(mock, pos, code, layer);
      });

      keymap.activeLayer = 0;
      keymap.applyKeycode([KEY_Q.id], 0x0007);
      settings.setSystemMode(1);

      const flushP = sync.flush();
      await writeEntered;
      expect(sync.busy()).toBe(true);
      expect(sync.pendingCount()).toBe(1); // the held-back mode job

      const lost = sync.reset();
      expect(lost).toBe(2); // 1 in-flight keymap edit + 1 held-back mode job
      expect(sync.pendingCount()).toBe(0);
      releaseWrite();
      await expect(flushP).rejects.toThrow();
      expect(await mock.getSystemMode()).toBe(0);
    }

    // 4. hold() and dropQueued() in the gap between batch 1 and batch 2
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const settings = useSettingsStore();
      const keymap = useKeymapStore();
      const sync = useSyncStore();
      await settings.load();
      await keymap.load();

      let releaseHold: (() => void) | null = null;
      const origCommit = MockTransport.prototype.commit;
      vi.spyOn(mock, 'commit').mockImplementationOnce(async function (this: MockTransport, g) {
        await origCommit.call(mock, g);
        // Take a hold right as batch 1 finishes, before batch 2 starts.
        releaseHold = sync.hold();
      });

      keymap.activeLayer = 0;
      keymap.applyKeycode([KEY_Q.id], 0x0008);
      settings.setSystemMode(1);

      await expect(sync.flush()).rejects.toThrow(t('sync.held'));
      expect(sync.pendingCount()).toBe(1);
      expect(await mock.getSystemMode()).toBe(0);
      releaseHold!();
      await sync.flush();
      await waitKeymapReady();
      expect(await mock.getSystemMode()).toBe(1);

      // dropQueued() during batch 1 drops held-back mode and never leaves state stuck 'writing'
      const origCommit2 = MockTransport.prototype.commit;
      vi.spyOn(mock, 'commit').mockImplementationOnce(async function (this: MockTransport, g) {
        await origCommit2.call(mock, g);
        sync.dropQueued('cancelled');
      });
      keymap.applyKeycode([KEY_W.id], 0x0009);
      settings.setSystemMode(0);
      await sync.flush();
      expect(sync.state).toBe('saved');
      expect(sync.pendingCount()).toBe(0);
      expect(await mock.getSystemMode()).toBe(1);
    }
  });

  it('refuses stale DefaultDiff, closes KeymapPage dialogs on mode undo, and KeymapPage & MacroPage recover', async () => {
    const mock = await connectBoard(keymapBanks);
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const history = useHistoryStore();
    const sync = useSyncStore();
    const sel = useSelectionStore();

    await settings.load();
    await keymap.load();

    // 1. Store-level stale DefaultDiff refusal + mid-flight computeDefaultDiff rejection
    const staleDiff = await keymap.computeDefaultDiff(0);
    expect(staleDiff.diffCount).toBeGreaterThan(0);

    // Start a second computeDefaultDiff and forget the bank mid-flight -> rejects
    const origDefaultRow = MockTransport.prototype.getDefaultKeymapRow;
    let releaseDef!: () => void;
    const defGate = new Promise<void>((r) => { releaseDef = r; });
    let defStarted!: () => void;
    const defEntered = new Promise<void>((r) => { defStarted = r; });
    vi.spyOn(mock, 'getDefaultKeymapRow').mockImplementationOnce(async function (this: MockTransport, sys, layer, row) {
      defStarted();
      await defGate;
      return origDefaultRow.call(mock, sys, layer, row);
    });
    const inFlightDiff = keymap.computeDefaultDiff(0);
    await defEntered;

    settings.setSystemMode(1);
    const modeFlush = sync.flush();
    releaseDef();
    await expect(inFlightDiff).rejects.toThrow();
    await modeFlush;
    await waitKeymapReady();

    // Passing either the DefaultDiff or its defaultCodes from an earlier epoch is refused (0 writes).
    const setKeycode = vi.spyOn(mock, 'setKeycode');
    expect(keymap.applyDefault(0, staleDiff)).toBe(0);
    expect(setKeycode).not.toHaveBeenCalled();

    // 2. KeymapPage: dialogs close on Ctrl+Z of mode, and page recovers to mode 0 bank
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/keymap');
    activeWrapper = mount(KeymapPage, { global: { plugins: [router], stubs: { KeyboardView: true } }, attachTo: document.body });
    await flushPromises();
    await waitKeymapReady();

    // Open Restore Default dialog
    await activeWrapper.findAll('button').find((b) => b.text().includes(t('keymap.restoreDefault')))!.trigger('click');
    await vi.waitFor(() => expect(document.body.querySelector('.dlg__panel')).not.toBeNull());

    // Undo systemMode (1 -> 0) while the dialog is open
    history.undo();
    await sync.flush();
    await flushPromises();
    await waitKeymapReady();

    expect(document.body.querySelector('.dlg__panel')).toBeNull();
    expect(settings.systemMode).toBe(0);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(bankOf(mock, 0)[0][KEY_LWIN.row][KEY_LWIN.col]);

    // Open Confirm Assign dialog (> 8 keys) and redo systemMode (0 -> 1) -> closes and recovers
    sel.selectMany(PHYSICAL_KEYS.slice(0, 10).map((k) => k.id), 'replace');
    await flushPromises();
    activeWrapper.findComponent(KeyPicker).vm.$emit('pick', 0x0004);
    await flushPromises();
    await vi.waitFor(() => expect(document.body.querySelector('.dlg__panel')).not.toBeNull());

    history.redo();
    await sync.flush();
    await flushPromises();
    await waitKeymapReady();

    expect(document.body.querySelector('.dlg__panel')).toBeNull();
    expect(settings.systemMode).toBe(1);
    expect(keymap.values[0][KEY_LWIN.id]).toBe(bankOf(mock, 1)[0][KEY_LWIN.row][KEY_LWIN.col]);

    activeWrapper.unmount();
    activeWrapper = null;
    document.body.innerHTML = '';

    // 3. MacroPage recovers Fn-layer macro assignment display after Ctrl+Z of mode
    bankOf(mock, 0)[1][KEY_Q.row][KEY_Q.col] = 0xf500; // Macro 0 on Fn1:Q in mode 0
    if (keymapBanks) bankOf(mock, 1)[1][KEY_Q.row][KEY_Q.col] = 0x0001; // Transparent in mode 1
    await router.push('/macro');
    activeWrapper = mount(MacroPage, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();
    await vi.waitFor(() => expect(activeWrapper!.text()).toContain(t('macro.slotName', { n: 0 })));
    if (keymapBanks) expect(activeWrapper.text()).not.toContain('Fn1:Q');

    history.undo(); // back to mode 0
    await sync.flush();
    await waitKeymapReady();
    await flushPromises();
    expect(activeWrapper.text()).toContain('Fn1:Q');
  });

  it('restore with another mode writes keymap into the file bank only and leaves the other bank untouched', async () => {
    const mock = await connectBoard(keymapBanks);
    const device = useDeviceStore();
    const diag = useDiagnosticsStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();

    // Generate a backup from mode 1 (with custom keymap edits on Main and Fn1)
    await mock.setSystemMode(1);
    const macBackup = await diag.generateBackup();
    macBackup.keymap[0][KEY_Q.id] = 0x0005; // 'B'
    macBackup.keymap[1][KEY_1.id] = 0x003e; // F5
    macBackup.globalSettings.systemMode = 1;
    macBackup.globalSettings.rgbSleep = 15;

    // Board starts in mode 0
    await mock.setSystemMode(0);
    await settings.load();
    await keymap.load(true);
    const winBefore = snapshotBank(mock, 0);

    const diff = await diag.parseAndDiffBackup(JSON.stringify(macBackup));
    const writes = captureWrites(mock);
    await diag.applyRestore(diff);

    // Mode written exactly once, before 03 04 keymap writes
    const modeWrites = writes.filter((w) => w === '02 04 02');
    expect(modeWrites).toHaveLength(1);
    expect(writes.indexOf('02 04 02')).toBeLessThan(writes.indexOf('03 04 00'));

    expect(await mock.getSystemMode()).toBe(1);
    expect(await mock.getRgbSleep()).toBe(15);
    expect(bankOf(mock, 1)[0][KEY_Q.row][KEY_Q.col]).toBe(0x0005);
    expect(bankOf(mock, 1)[1][KEY_1.row][KEY_1.col]).toBe(0x003e);
    if (keymapBanks) {
      expect(bankOf(mock, 0)).toEqual(winBefore);
    }
    expect(settings.systemMode).toBe(1);
    expect(keymap.values[0][KEY_Q.id]).toBe(0x0005);
    expect(device.layer0[KEY_Q.id]).toBe(0x0005);
  });

  it('restore with another mode rolls back mode and banks on plan refusal, load error, read-back error, write failure, and profile move', async () => {
    const makeMode1Backup = async (mock: MockTransport) => {
      const diag = useDiagnosticsStore();
      await mock.setSystemMode(1);
      const payload = await diag.generateBackup();
      payload.keymap[0][KEY_Q.id] = 0x0005;
      payload.keymap[0][KEY_W.id] = 0x0006;
      payload.performance[KEY_Q.id].normalPress = 1.5;
      payload.globalSettings.systemMode = 1;
      await mock.setSystemMode(0);
      return payload;
    };

    // (a) Refusal by perf/settings plan (B1): 0 writes
    {
      const mock = await connectBoard(keymapBanks);
      const diag = useDiagnosticsStore();
      const payload = await makeMode1Backup(mock);
      payload.performance[KEY_Q.id].normalPress = 0; // below min
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      const writes = captureWrites(mock);
      await expect(diag.applyRestore(diff)).rejects.toThrow(RestoreRefusedError);
      expect(writes).toEqual([]);
      expect(await mock.getSystemMode()).toBe(0);
    }

    // (b) Refusal by keymap plan (B3): mode switched then put back (and read back), banks unchanged
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const diag = useDiagnosticsStore();
      const payload = await makeMode1Backup(mock);
      payload.keymap[0][KEY_ESC.id] = 0xf204; // unassignable
      const winBefore = snapshotBank(mock, 0);
      const macBefore = snapshotBank(mock, 1);
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      await expect(diag.applyRestore(diff)).rejects.toThrow(RestoreRefusedError);
      expect(await mock.getSystemMode()).toBe(0);
      expect(bankOf(mock, 0)).toEqual(winBefore);
      expect(bankOf(mock, 1)).toEqual(macBefore);
    }

    // (c) Failing mode read-back in B2: puts mode 0 back, 0 keymap/perf writes
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const diag = useDiagnosticsStore();
      const payload = await makeMode1Backup(mock);
      const winBefore = snapshotBank(mock, 0);
      const macBefore = snapshotBank(mock, 1);
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      const origGetMode = MockTransport.prototype.getSystemMode;
      let calls = 0;
      vi.spyOn(mock, 'getSystemMode').mockImplementation(async function (this: MockTransport) {
        calls++;
        // Call 1 is keymapStore.load(true), call 2 is settingsStore.load() before B2; call 3 is B2 read-back -> mismatch!
        if (calls === 3) return 0;
        return origGetMode.call(mock);
      });
      const writes = captureWrites(mock);
      await expect(diag.applyRestore(diff)).rejects.toThrow(t('diagnostics.secSettings'));
      expect(writes.filter((w) => w.startsWith('03 04') || w.startsWith('04 02'))).toEqual([]);
      expect(await mock.getSystemMode()).toBe(0);
      expect(bankOf(mock, 0)).toEqual(winBefore);
      expect(bankOf(mock, 1)).toEqual(macBefore);
    }

    // (d) Failing keymap write in B5: keymap put back in mode 1 bank, THEN mode put back to 0
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const diag = useDiagnosticsStore();
      const payload = await makeMode1Backup(mock);
      const winBefore = snapshotBank(mock, 0);
      const macBefore = snapshotBank(mock, 1);
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      const origSetKey = MockTransport.prototype.setKeycode;
      let n = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async function (this: MockTransport, pos: KeyPos, code: number, layer: number) {
        if (++n === 2) throw new Error('keymap bus error');
        return origSetKey.call(mock, pos, code, layer);
      });
      const writes = captureWrites(mock);
      await expect(diag.applyRestore(diff)).rejects.toThrow(
        t('diagnostics.restoreFailedBack', { section: t('diagnostics.secKeymap'), msg: 'keymap bus error' }),
      );
      expect(writes.at(-1)).toBe('02 04 02'); // mode put-back is last
      expect(await mock.getSystemMode()).toBe(0);
      expect(bankOf(mock, 0)).toEqual(winBefore);
      expect(bankOf(mock, 1)).toEqual(macBefore);
    }

    // (e) Failing performance write in B5 after keymap succeeded: keymap reported restored (in mode 1), mode back to 0
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const diag = useDiagnosticsStore();
      const payload = await makeMode1Backup(mock);
      const winBefore = snapshotBank(mock, 0);
      const perfBefore = (await mock.getPerformance(KEY_Q)).normalPress;
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      vi.spyOn(mock, 'setPerformance').mockRejectedValueOnce(new Error('perf bus error'));
      await expect(diag.applyRestore(diff)).rejects.toThrow(
        `${t('diagnostics.restoreDoneList', { list: t('diagnostics.secKeymap') })} `
        + t('diagnostics.restoreFailedBack', { section: t('diagnostics.secPerformance'), msg: 'perf bus error' }),
      );
      expect(await mock.getSystemMode()).toBe(0);
      expect((await mock.getPerformance(KEY_Q)).normalPress).toBeCloseTo(perfBefore, 3);
      expect(bankOf(mock, 1)[0][KEY_Q.row][KEY_Q.col]).toBe(0x0005); // restored section
      if (keymapBanks) expect(bankOf(mock, 0)).toEqual(winBefore);
    }

    // (f) Profile moved before B2 AND between B2 and B5 main session -> mode ends 0, banks untouched
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const device = useDeviceStore();
      const diag = useDiagnosticsStore();
      const payload = await makeMode1Backup(mock);
      const winBefore = snapshotBank(mock, 0);
      const macBefore = snapshotBank(mock, 1);
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));

      // Move on the board right after B2 switches mode (before B5 main session checks getActiveProfile)
      const origGetProfile = MockTransport.prototype.getActiveProfile;
      let profileReads = 0;
      vi.spyOn(mock, 'getActiveProfile').mockImplementation(async function (this: MockTransport) {
        profileReads++;
        if (profileReads === 2) {
          await mock.setActiveProfile(2);
          return 2;
        }
        return origGetProfile.call(mock);
      });
      await expect(diag.applyRestore(diff)).rejects.toThrow(t('diagnostics.restoreProfileChanged', { n: 3 }));
      expect(await mock.getSystemMode()).toBe(0);
      expect(bankOf(mock, 0, 0)).toEqual(winBefore);
      expect(bankOf(mock, 1, 0)).toEqual(macBefore);
      expect(device.activeProfile).toBe(2);
    }

    // (g) Putting the old mode back fails in B5 -> reports restoreFailedUnsaved wording
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const diag = useDiagnosticsStore();
      const payload = await makeMode1Backup(mock);
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      const origSetMode = MockTransport.prototype.setSystemMode;
      let modeCalls = 0;
      vi.spyOn(mock, 'setSystemMode').mockImplementation(async function (this: MockTransport, m) {
        modeCalls++;
        if (modeCalls === 2) throw new Error('mode rollback lost');
        return origSetMode.call(mock, m);
      });
      vi.spyOn(mock, 'setKeycode').mockRejectedValueOnce(new Error('keymap write lost'));
      await expect(diag.applyRestore(diff)).rejects.toThrow(
        t('diagnostics.restoreFailedUnsaved', { section: t('diagnostics.secKeymap'), msg: 'keymap write lost' }),
      );
    }
    // (h) B3 fresh keymap load failure puts mode back to 0 and rejects with importUnreadable
    {
      setActivePinia(createPinia());
      const mock = await connectBoard(keymapBanks);
      const diag = useDiagnosticsStore();
      const payload = await makeMode1Backup(mock);
      const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
      const origGetRow = MockTransport.prototype.getKeymapRow;
      let rowCalls = 0;
      vi.spyOn(mock, 'getKeymapRow').mockImplementation(async function (this: MockTransport, l, r) {
        rowCalls++;
        // First 20 rows are initial keymapStore.load(true); row 21 is B3's fresh load in mode 1.
        if (rowCalls === 21) throw new Error('bank1 unreadable');
        return origGetRow.call(mock, l, r);
      });
      await expect(diag.applyRestore(diff)).rejects.toThrow(t('diagnostics.importUnreadable'));
      expect(await mock.getSystemMode()).toBe(0);
    }
  });

  it('restore with another mode refreshes factory keys in DiagnosticsPage dialog (clears checkbox) so confirm & retry succeeds', async () => {
    const mock = await connectBoard(keymapBanks);
    const diag = useDiagnosticsStore();

    // Mode 0 has a factory key on Fn1:Q (user checks box for it); mode 1 has a DIFFERENT factory key on Fn2:Tab.
    await mock.setSystemMode(1);
    const payload = await diag.generateBackup();
    payload.keymap[1][KEY_Q.id] = 0x0005;
    payload.keymap[2][KEY_TAB.id] = 0x0004;
    payload.globalSettings.systemMode = 1;
    await mock.setSystemMode(0);

    bankOf(mock, 0)[1][KEY_Q.row][KEY_Q.col] = 0xf20a; // factory key in mode 0
    if (keymapBanks) {
      bankOf(mock, 1)[2][KEY_TAB.row][KEY_TAB.col] = 0xf200; // different factory key in mode 1 bank
    }
    // Load the board's current mode-0 bank into the app before opening the file (generateBackup cached mode 1).
    await useKeymapStore().load(true);

    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/diagnostics');
    activeWrapper = mount(DiagnosticsPage, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();

    const input = activeWrapper.find<HTMLInputElement>('input[type="file"]').element;
    const file = new File([JSON.stringify(payload)], 'mac.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(document.body.querySelector('.dlg__panel')).not.toBeNull());

    const panel = () => document.body.querySelector<HTMLElement>('.dlg__panel')!;
    const applyBtn = () => [...panel().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('diagnostics.importConfirm'))!;

    // Initially the dialog shows mode 0's factory key (Fn1 · Q); user ticks the box to confirm it.
    const warnBefore = panel().querySelector('[data-test="restore-factory"]')!;
    expect(warnBefore).not.toBeNull();
    expect(warnBefore.textContent).toContain('Fn1 · Q');
    const boxBefore = warnBefore.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(boxBefore.checked).toBe(false);
    expect(applyBtn().disabled).toBe(true);
    boxBefore.click();
    await flushPromises();
    expect(boxBefore.checked).toBe(true);
    expect(applyBtn().disabled).toBe(false);

    if (!keymapBanks) {
      // Single shared bank: simulate a different factory key appearing before Apply so B4 triggers the same refresh path.
      bankOf(mock, 1)[2][KEY_TAB.row][KEY_TAB.col] = 0xf200;
    }

    // 1st click: B3 discovers 0xF200 on Tab in mode 1 bank, reverts mode to 0, updates dialog with checkbox OFF again!
    applyBtn().click();
    await vi.waitFor(() => expect(diag.isRestoring).toBe(false));
    await flushPromises();

    expect(await mock.getSystemMode()).toBe(0);
    expect(panel()).not.toBeNull();
    const warn = panel().querySelector('[data-test="restore-factory"]')!;
    expect(warn).not.toBeNull();
    expect(warn.textContent).toContain('Fn2 · Tab');
    expect(warn.textContent).toContain('0xF200');
    if (keymapBanks) expect(warn.textContent).not.toContain('Fn1 · Q');
    const box = warn.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(box.checked).toBe(false);
    expect(applyBtn().disabled).toBe(true);

    // Confirm the updated list and retry in the same dialog -> succeeds!
    box.click();
    await flushPromises();
    expect(applyBtn().disabled).toBe(false);
    applyBtn().click();
    await vi.waitFor(() => expect(diag.isRestoring).toBe(false));
    await flushPromises();

    expect(document.body.querySelector('.dlg__panel')).toBeNull();
    expect(await mock.getSystemMode()).toBe(1);
    expect(bankOf(mock, 1)[2][KEY_TAB.row][KEY_TAB.col]).toBe(0x0004);
  });

  it('restore with the same mode sends the exact unchanged frame sequence (no 02 04 02)', async () => {
    const mock = await connectBoard(keymapBanks);
    const diag = useDiagnosticsStore();

    const payload = await diag.generateBackup();
    payload.keymap[0][KEY_Q.id] = 0x0005;
    payload.performance[KEY_Q.id].normalPress = 1.5;
    payload.globalSettings.rgbSleep = 10;
    // systemMode matches the board's current mode (0)
    expect(payload.globalSettings.systemMode).toBe(0);

    const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
    const frames = captureOut(mock);
    await diag.applyRestore(diff);

    // Expected frame prefixes in exact order:
    // 1. Pre-plan reloads: keymap (20× 03 01) + perf (64× 04 01) + settings (7 reads)
    // 2. Main session: 02 03 01 (profile check), 03 04 (Q), 02 02 04 (layout commit),
    //    04 01 (Q fresh perf), 04 02 (Q perf), 02 02 02 (perf commit), 02 0d 00 (rgbSleep)
    // 3. Post-restore reloads: Promise.all([keymap 20× 03 01, perf 64× 04 01, settings 7 reads, layer0 5× 03 01])
    const keymap20 = [0, 1, 2, 3].flatMap((l) => [1, 2, 3, 4, 5].map((r) => `03 01 0${l} 0${r}`));
    const perf64 = PHYSICAL_KEYS.map((k) => `04 01 0${k.row} ${k.col.toString(16).padStart(2, '0')}`);
    const settings7 = ['02 04 01 00', '02 05 00 00', '02 05 01 00', '02 0d 01 00', '02 10 01 00', '02 0e 00 00', '02 08 00 00'];
    const qRowCol = `0${KEY_Q.row} ${KEY_Q.col.toString(16).padStart(2, '0')}`;
    const mainSession = [
      '02 03 01 00',
      `03 04 00 ${KEY_Q.row.toString(16).padStart(2, '0')}`,
      `02 02 0${SAVE_GROUP.LAYOUT} 00`,
      `04 01 ${qRowCol}`,
      `04 02 ${qRowCol}`,
      `02 02 0${SAVE_GROUP.PERFORMANCE} 00`,
      '02 0d 00 0a',
    ];
    const preAndMain = [...keymap20, ...perf64, ...settings7, ...mainSession];
    // Notice: isProfilePoll drops `02 03 01` and `02 04 01` in captureOut, so filter both from expected too.
    const expectedPrefix = preAndMain.filter((f) => !f.startsWith('02 03 01') && !f.startsWith('02 04 01'));
    expect(frames.slice(0, expectedPrefix.length)).toEqual(expectedPrefix);
    // Zero 02 04 02 mode writes anywhere in the entire restore
    expect(frames.some((f) => f.startsWith('02 04 02'))).toBe(false);
    // Post-restore reload count matches exactly (20 keymap + 64 perf + 6 non-poll settings + 5 layer0 = 95 frames)
    expect(frames.length - expectedPrefix.length).toBe(95);
  });
});
