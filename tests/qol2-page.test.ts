// Component & store tests for QOL-2 step 3 (Profile page backup / restore, kept copy, copy, locks, focus, edge cases).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { nextTick } from 'vue';
import App from '../src/App.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import ProfileSelect from '../src/components/shell/ProfileSelect.vue';
import TopBar from '../src/components/shell/TopBar.vue';
import { useToast } from '../src/components/ui/toast';
import { CLOSE_BLOCKED_EVENT, desktopShell, holdWindowClose, installDesktopCloseGuard } from '../src/data/desktopClose';
import * as keyboardExport from '../src/data/keyboardExport';
import { routes } from '../src/router';
import { t } from '../src/i18n/vi';
import { locale } from '../src/i18n/locale';
import { BACKUP_MAX_BYTES, buildBackup } from '../src/lib/boardBackup';
import { readBoard } from '../src/lib/boardRun';
import { KEPT_COPY_KEY, buildKeptCopy, closeCopy, storeCopy } from '../src/lib/keptCopy';
import { PHYSICAL_KEYS } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { isBoardFlowDialogVisible } from '../src/stores/boardActivity';
import { useBoardFlowStore } from '../src/stores/boardFlow';
import { useBoardOpsStore } from '../src/stores/boardOps';
import { useCalibrationStore } from '../src/stores/calibration';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { usePerformanceStore } from '../src/stores/performance';
import { clearTuningSnapshots } from '../src/stores/tuning';
import { BoardRunMock, frameNameOf, isDataWriteFrame } from './helpers/boardRunMock';

type InternalPinia = Pinia & { _s: Map<string, unknown>; _e?: { stop(): void } };

let pinia: InternalPinia;
let restoreVis: (() => void) | null = null;
const mounted: VueWrapper[] = [];

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => {
    Reflect.deleteProperty(document, 'visibilityState');
  };
}

function makeRouter() {
  return createRouter({ history: createMemoryHistory(), routes });
}

function clearToasts(): void {
  const toast = useToast();
  for (const it of [...toast.items.value]) toast.dismiss(it.id);
}

function toastTexts(): string[] {
  return useToast().items.value.map((x) => x.text);
}

async function setupMock(opts: {
  seed?: 'max' | 'pro';
  keymapBanks?: boolean;
  mode?: number;
} = {}) {
  const mock = new BoardRunMock({
    seed: opts.seed ?? 'max',
    keymapBanks: opts.keymapBanks ?? true,
  });
  if (opts.mode !== undefined) mock.setHardwareMode(opts.mode);
  mock.syncFlash();
  const device = useDeviceStore();
  await device.adoptFromFirmware(mock, true, opts.seed ?? 'max');
  mock.resetCounters();
  await flushPromises();
  return { mock, device, ops: useBoardOpsStore(), flow: useBoardFlowStore() };
}

async function mountProfiles(mockOpts?: Parameters<typeof setupMock>[0]) {
  const env = await setupMock(mockOpts);
  const router = makeRouter();
  await router.push('/profiles');
  const w = mount(ProfilesPage, { global: { plugins: [router, pinia] }, attachTo: document.body });
  mounted.push(w);
  await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
  await flushPromises();
  return { ...env, w, router };
}

function pickInputFile(w: VueWrapper, file: File): void {
  const input = w.get('[data-test="bk-file-input"]').element as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeFile(content: string, name = 'backup.json', sizeOverride?: number): File {
  const f = new File([content], name, { type: 'application/json' });
  if (sizeOverride !== undefined) {
    Object.defineProperty(f, 'size', { configurable: true, value: sizeOverride });
  }
  return f;
}

function dialogPanel(): HTMLElement | null {
  return document.body.querySelector('.dlg__panel');
}

function writeFrames(mock: BoardRunMock): number[][] {
  return mock.outLog.filter((f) => isDataWriteFrame(f) || (isWriteCommand(f) && !(f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x02)));
}

beforeEach(() => {
  pinia?._e?.stop();
  pinia = createPinia() as InternalPinia;
  setActivePinia(pinia);
  clearTuningSnapshots();
  clearToasts();
  locale.value = 'vi';
  localStorage.clear();
  restoreVis = pauseProfilePoll();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 900 } }]); }
    unobserve() {}
    disconnect() {}
  });
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  try {
    const dev = useDeviceStore();
    if (dev.transport) await dev.disconnect({ flush: false });
  } catch {
    // ignore
  }
  clearToasts();
  restoreVis?.();
  restoreVis = null;
  document.body.innerHTML = '';
  locale.value = 'vi';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('QOL-2 step 3: download, pre-read checks, no writes before confirm', () => {
  it('downloads full 4-profile backup with 0 data-write frames and has no live region inside inert shell', async () => {
    const { w, mock, ops } = await mountProfiles();
    const dlSpy = vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    mock.resetCounters();

    let sawInnerLive = false;
    const origGetName = mock.getProfileName.bind(mock);
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      const res = await origGetName(p);
      await nextTick();
      if (w.find('[data-test="bk-progress"] [role="status"]').exists()) sawInnerLive = true;
      return res;
    });

    await w.get('[data-test="bk-download"]').trigger('click');
    await vi.waitFor(() => expect(dlSpy).toHaveBeenCalledTimes(1), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(dlSpy.mock.calls[0][0]).toMatch(/^everdriver-backup-\d{8}\.json$/);
    const parsed = JSON.parse(dlSpy.mock.calls[0][1]);
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.profiles).toHaveLength(4);
    expect(writeFrames(mock)).toHaveLength(0);
    expect(ops.phase).toBe('idle');
    expect(toastTexts()).toContain(t('bk.saved'));
    // U2: BackupSection must NOT hold its own live region (it sits inside the inert shell).
    expect(sawInnerLive).toBe(false);
  });

  it('rejects tooLarge, json, schema, newer and wrong-board files before reading the keyboard (0 HID frames)', async () => {
    const { w, mock } = await mountProfiles();
    const cases: [File, string][] = [
      [makeFile('{}', 'big.json', BACKUP_MAX_BYTES + 1), t('bk.err.tooLarge')],
      [makeFile('{bad json', 'bad.json'), t('bk.err.json')],
      [makeFile(JSON.stringify({ schemaVersion: 1, appName: 'other' }), 'schema.json'), t('bk.err.json')],
      [makeFile(JSON.stringify({ schemaVersion: 99, appName: 'ae64max' }), 'newer.json'), t('bk.err.newer')],
      [makeFile(JSON.stringify({ schemaVersion: 2, appName: 'ae64max', boardIdHex: '00000001', timestamp: '2026-12-25T10:00:00Z', settings: { systemMode: 0, rgbSleep: 0, shakeOptimization: false }, profiles: [] }), 'board.json'), t('bk.err.board')],
    ];

    for (const [file, expectedMsg] of cases) {
      clearToasts();
      mock.resetCounters();
      pickInputFile(w, file);
      await vi.waitFor(() => expect(toastTexts()).toContain(expectedMsg), { timeout: 5000, interval: 5 });
      expect(mock.outLog).toHaveLength(0);
      expect(dialogPanel()).toBeNull();
    }
  });

  it('picking the exact same file twice in a row triggers restore check both times and actively resets input.value', async () => {
    const { w, mock } = await mountProfiles();
    const bad = makeFile('{not-json', 'same.json');
    mock.resetCounters();

    const input = w.get('[data-test="bk-file-input"]').element as HTMLInputElement;
    let fakeVal = 'C:\\fakepath\\same.json';
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => fakeVal,
      set: (v: string) => { fakeVal = v; },
    });

    pickInputFile(w, bad);
    await vi.waitFor(() => expect(toastTexts()).toContain(t('bk.err.json')), { timeout: 5000, interval: 5 });
    expect(fakeVal).toBe('');

    clearToasts();
    fakeVal = 'C:\\fakepath\\same.json';
    pickInputFile(w, bad);
    await vi.waitFor(() => expect(toastTexts()).toContain(t('bk.err.json')), { timeout: 5000, interval: 5 });
    expect(fakeVal).toBe('');
    expect(mock.outLog).toHaveLength(0);
  });

  it('identical v2 backup shows toast bk.nothing and opens no dialog', async () => {
    const { w, mock } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    const json = JSON.stringify(buildBackup(snap.board, new Date()));

    mock.resetCounters();
    pickInputFile(w, makeFile(json));
    await vi.waitFor(() => expect(toastTexts()).toContain(t('bk.nothing')), { timeout: 10000, interval: 5 });
    expect(dialogPanel()).toBeNull();
    expect(writeFrames(mock)).toHaveLength(0);
  });

  it('v2 restore dialog: nothing written before confirm; unticked rows keep counts; identical rows disabled; confirm count updates; writes on confirm', async () => {
    const { w, mock, flow } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    const payload = buildBackup(snap.board, new Date());
    // Change profile 0 (keymap + name) and profile 2 (travel); leave profiles 1 & 3 identical.
    payload.profiles[0].name = 'Restored0';
    payload.profiles[0].keymap[0][0] = 0x0005;
    payload.profiles[2].performance[1].normalPress = 1.6;
    payload.settings.rgbSleep = payload.settings.rgbSleep === 10 ? 15 : 10;

    mock.resetCounters();
    pickInputFile(w, makeFile(JSON.stringify(payload)));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    // 0 write frames before confirm!
    expect(writeFrames(mock)).toHaveLength(0);

    const panel = dialogPanel()!;
    // Profile 0 & 2 ticked with counts; Profile 1 & 3 unticked, disabled, bk.same
    const row0 = panel.querySelector('[data-test="bk-row-profile-0"]')!;
    const row1 = panel.querySelector('[data-test="bk-row-profile-1"]')!;
    const row2 = panel.querySelector('[data-test="bk-row-profile-2"]')!;
    const row0Box = row0.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const row1Box = row1.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const row2Box = row2.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(row0Box.checked).toBe(true);
    expect(row0.textContent).toContain(t('bk.count.keymap', { n: 1 }));
    expect(row0.textContent).toContain(t('bk.count.name'));
    expect(row1Box.checked).toBe(false);
    expect(row1Box.disabled).toBe(true);
    expect(row1.textContent).toContain(t('bk.same'));
    expect(row2Box.checked).toBe(true);
    expect(row2.textContent).toContain(t('bk.count.travel', { n: 1 }));

    // Initially 3 ticked rows (profile 0, profile 2, settings)
    const confirmBtn = panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement;
    expect(confirmBtn.textContent?.trim()).toBe(t('bk.confirm', { n: 3 }));

    // Unticking profile 0 keeps its counts visible and updates confirm count to 2 (0 writes!)
    row0Box.click();
    await nextTick();
    expect(row0.textContent).toContain(t('bk.count.keymap', { n: 1 }));
    expect(confirmBtn.textContent?.trim()).toBe(t('bk.confirm', { n: 2 }));
    expect(writeFrames(mock)).toHaveLength(0);

    // Untick remaining 2 rows -> confirm disabled (n = 0)
    row2Box.click();
    (panel.querySelector('[data-test="bk-row-settings"] input[type="checkbox"]') as HTMLInputElement).click();
    await nextTick();
    expect(confirmBtn.textContent?.trim()).toBe(t('bk.confirm', { n: 0 }));
    expect(confirmBtn.disabled).toBe(true);

    // Re-tick profile 0 and confirm
    row0Box.click();
    await nextTick();
    expect(confirmBtn.disabled).toBe(false);
    confirmBtn.click();

    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(toastTexts().some((x) => x.includes('Restored0') || x.includes('Default'))).toBe(true);
    expect(writeFrames(mock).length).toBeGreaterThan(0);
    // Kept-copy row is now visible!
    expect(w.find('[data-test="bk-kept"]').exists()).toBe(true);
  });

  it('v1 restore dialog shows slot selector defaulting to active profile, hides missing macros/settings, and updates counts on slot change', async () => {
    const { w, mock, flow } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    const p0 = snap.board.profiles[0];
    const v1 = {
      schemaVersion: 1,
      appName: 'ae64max',
      boardIdHex: snap.board.boardIdHex,
      timestamp: '2026-12-25T12:00:00Z',
      profileIndex: 0,
      profileName: 'OldV1',
      keymap: { 0: { ...p0.keymap[0], 0: 0x0007 } },
    };

    mock.resetCounters();
    pickInputFile(w, makeFile(JSON.stringify(v1), 'v1.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    const panel = dialogPanel()!;
    const select = panel.querySelector('[data-test="bk-v1-slot"]') as HTMLSelectElement;
    expect(select.value).toBe('0');
    expect(panel.querySelector('[data-test="bk-row-macros"]')).toBeNull();
    expect(panel.querySelector('[data-test="bk-row-settings"]')).toBeNull();
    expect(writeFrames(mock)).toHaveLength(0);

    // Change target slot to Profile 3 (index 2)
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    await nextTick();
    expect(flow.v1Slot).toBe(2);
    expect(panel.querySelector('[data-test="bk-row-profile-2"]')).not.toBeNull();
    expect(writeFrames(mock)).toHaveLength(0);

    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(await mock.getProfileName(2)).toBe('OldV1');
    expect(await mock.getProfileName(0)).not.toBe('OldV1');
  });

  it('factory keys gate requires confirmation checkbox; mode switch and left-alone notices render cleanly', async () => {
    const { w, mock } = await mountProfiles({ keymapBanks: true, mode: 0 });
    // Put a factory code (0xF200 = Reset / factory blocked) on live board profile 0 layer 0 key 0
    mock.injectKeycode(0, 0, PHYSICAL_KEYS[0], 0xf200, 0);
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');

    const payload = buildBackup(snap.board, new Date());
    payload.settings.systemMode = 1; // triggers bk.mode notice
    payload.profiles[0].keymap[0][0] = 0x0004; // overwrites factory key -> requires confirmation
    // Add a read-only MT advanced record on live key 5 so it appears in bk.leftAlone
    mock.injectAdvanced(0, PHYSICAL_KEYS[5], [3, 0x04, 0, 0x05, 0, 0xc8, 0]);

    pickInputFile(w, makeFile(JSON.stringify(payload)));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    const panel = dialogPanel()!;
    expect(panel.querySelector('[data-test="board-mode"]')?.textContent).toContain('macOS');
    expect(panel.querySelector('[data-test="board-factory"]')).not.toBeNull();
    expect(panel.querySelector('[data-test="board-left-adv"]')?.textContent).toContain(PHYSICAL_KEYS[5].name);

    const confirmBtn = panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    const fBox = panel.querySelector('[data-test="board-factory-ok"]') as HTMLInputElement;
    fBox.click();
    await nextTick();
    expect(confirmBtn.disabled).toBe(false);
  });
});

describe('QOL-2 step 3: kept copy row & profile copy flow', () => {
  it('kept copy row: download sends 0 HID frames; restore works; corrupted kept copy hides row and shows bk.err.content', async () => {
    const { w, mock, ops, flow } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    // Seed a kept copy differing on profile 1 name
    const beforeBoard = structuredClone(snap.board);
    beforeBoard.profiles[1].name = 'KeptFPS';
    const c = buildKeptCopy(beforeBoard, 'restore', 0);
    storeCopy(c);
    closeCopy(c.id);
    ops.notifyKeptCopyChanged();
    await nextTick();

    expect(w.find('[data-test="bk-kept"]').exists()).toBe(true);

    // Download kept copy -> 0 HID frames
    const dlSpy = vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    mock.resetCounters();
    await w.get('[data-test="bk-kept-download"]').trigger('click');
    await flushPromises();
    expect(mock.outLog).toHaveLength(0);
    expect(dlSpy).toHaveBeenCalledTimes(1);
    expect(toastTexts()).toContain(t('bk.saved'));

    // Restore kept copy -> opens dialog and writes back KeptFPS
    await w.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    (dialogPanel()!.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(await mock.getProfileName(1)).toBe('KeptFPS');

    // Corrupt kept copy right before clicking restore -> row disappears + bk.err.content
    clearToasts();
    localStorage.setItem(KEPT_COPY_KEY, '{"bad":true}');
    await w.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(toastTexts()).toContain(t('bk.err.content')), { timeout: 10000, interval: 5 });
    await nextTick();
    expect(w.find('[data-test="bk-kept"]').exists()).toBe(false);
  });

  it('copy flow: 3 radios none chosen, confirm disabled until picked, replaces text, keeps target name, never writes source', async () => {
    const { w, mock, flow, device } = await mountProfiles();
    const origTargetName = await mock.getProfileName(2);
    mock.resetCounters();

    const copyBtns = w.findAll('[data-test="copy-profile"]');
    expect(copyBtns).toHaveLength(4);
    await copyBtns[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    const panel = dialogPanel()!;
    const radios = panel.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(radios).toHaveLength(3);
    expect([...radios].every((r) => !r.checked)).toBe(true);

    const confirmBtn = panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    expect(writeFrames(mock)).toHaveLength(0);

    // Pick target profile 2 (Profile 3)
    const targetRadio = panel.querySelector<HTMLInputElement>('[data-test="cp-target-2"] input')!;
    targetRadio.checked = true;
    targetRadio.dispatchEvent(new Event('change'));
    await nextTick();

    expect(panel.querySelector('[data-test="copy-replaces"]')?.textContent).toContain(origTargetName);
    expect(confirmBtn.disabled).toBe(false);
    expect(writeFrames(mock)).toHaveLength(0);

    const writesByProfile: number[] = [];
    let activeTrack = device.activeProfile;
    const origOut = mock.outLog.length;

    confirmBtn.click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    for (const f of mock.outLog.slice(origOut)) {
      if (f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x02) activeTrack = f[3];
      else if (isDataWriteFrame(f)) writesByProfile.push(activeTrack);
    }
    expect(writesByProfile.length).toBeGreaterThan(0);
    expect(writesByProfile.every((p) => p === 2)).toBe(true); // source (0) was NEVER written
    expect(await mock.getProfileName(2)).toBe(origTargetName); // target kept its name
    expect(device.activeProfile).toBe(0);
    expect(toastTexts()).toContain(t('cp.done', { from: device.profileNames[0], to: origTargetName }));
  });
});

describe('QOL-2 step 3: guards, focus, shell lock, leaving page, double-click, disconnect, view-only', () => {
  it('two rapid clicks on Confirm start only one run', async () => {
    const { w, mock, ops, flow } = await mountProfiles();
    await w.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel = dialogPanel()!;
    const r = panel.querySelector<HTMLInputElement>('[data-test="cp-target-1"] input')!;
    r.checked = true;
    r.dispatchEvent(new Event('change'));
    await nextTick();

    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const origRun = ops.run;
    const runSpy = vi.spyOn(ops, 'run').mockImplementation(async (...args) => {
      await gate;
      return origRun(...args);
    });

    const btn = panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement;
    btn.click();
    btn.click();
    void flow.runConfirmed();
    expect(runSpy).toHaveBeenCalledTimes(1);

    release();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(mock.connected).toBe(true);
  });

  it('the button that started an action has the focus again after the file is saved and after the dialog closes', async () => {
    const { w, flow } = await mountProfiles();
    vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    const dl = w.get('[data-test="bk-download"]').element as HTMLButtonElement;
    dl.focus();
    dl.click();
    expect(flow.isWorking).toBe(true);
    await nextTick();
    dl.blur(); // jsdom keeps the focus on a disabled button, a browser does not
    await vi.waitFor(() => expect(flow.isWorking).toBe(false), { timeout: 10000, interval: 5 });
    await vi.waitFor(() => expect(document.activeElement).toBe(dl));

    const copy = w.findAll('[data-test="copy-profile"]')[1].element as HTMLButtonElement;
    copy.focus();
    copy.click();
    await nextTick();
    copy.blur();
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await vi.waitFor(() => expect(dialogPanel()!.contains(document.activeElement)).toBe(true));
    (dialogPanel()!.querySelector('[data-test="board-cancel"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.activeElement).toBe(copy));
  });

  it('running state locks dialog (Esc, backdrop, X blocked), disables inputs, and leaving is held while it runs, on any page (tab, desktop window)', async () => {
    const invoke = vi.fn((_c: string, _a?: Record<string, unknown>) => Promise.resolve(null as unknown));
    vi.spyOn(desktopShell, 'get').mockReturnValue({ invoke });
    const { w, mock, ops, flow } = await mountProfiles();
    // Idle: beforeunload does not preventDefault
    const evIdle = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(evIdle);
    expect(evIdle.defaultPrevented).toBe(false);

    await w.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel = dialogPanel()!;
    const r = panel.querySelector<HTMLInputElement>('[data-test="cp-target-1"] input')!;
    r.checked = true;
    r.dispatchEvent(new Event('change'));
    await nextTick();

    let release!: () => void;
    let curGate = new Promise<void>((ok) => { release = ok; });
    const origGet = mock.getProfileName.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      if (!gated) {
        gated = true;
        await curGate;
      }
      return origGet(p);
    });

    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(ops.phase).not.toBe('idle'), { timeout: 5000, interval: 5 });
    await nextTick();

    // Esc, backdrop click, X button must NOT close
    panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.body.querySelector('.dlg')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    (panel.querySelector('.dlg__close') as HTMLButtonElement).click();
    await nextTick();
    expect(flow.dialogOpen).toBe(true);
    expect((panel.querySelector('.dlg__close') as HTMLButtonElement).disabled).toBe(true);
    expect(panel.querySelector('fieldset')?.disabled).toBe(true);

    // beforeunload warns while active
    const evBusy = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(evBusy);
    expect(evBusy.defaultPrevented).toBe(true);
    expect(invoke.mock.calls.at(-1)).toEqual(['hold_close', { on: true }]);

    // The end of a calibration or firmware session does not release the window of a run.
    holdWindowClose(false);
    expect(invoke.mock.calls.at(-1)).toEqual(['hold_close', { on: true }]);
    const uninstall = installDesktopCloseGuard(() => false);
    const toastsBefore = toastTexts().length;
    window.dispatchEvent(new Event(CLOSE_BLOCKED_EVENT));
    expect(invoke.mock.calls.some((c) => c[0] === 'force_close')).toBe(false);
    expect(toastTexts().length).toBe(toastsBefore + 1);
    uninstall();

    // Leaving the page keeps the hold until the run ends.
    w.unmount();
    mounted.pop();
    const evAway = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(evAway);
    expect(evAway.defaultPrevented).toBe(true);

    release();
    await vi.waitFor(() => expect(ops.phase).toBe('idle'), { timeout: 10000, interval: 5 });
    const evAfter = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(evAfter);
    expect(evAfter.defaultPrevented).toBe(false);
    expect(invoke.mock.calls.at(-1)).toEqual(['hold_close', { on: false }]);
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
  });

  it('shell lock during a run: App .shell is inert, ProfileSelect and TopBar undo/redo disabled, and leaving page shows banner + delivers result toast', async () => {
    const { mock, ops, device } = await setupMock();
    // Push an undo item so undo button would normally be enabled
    useHistoryStore().push({ label: 'edit', undo: () => {}, redo: () => {} });

    const router = makeRouter();
    await router.push('/profiles');
    const appW = mount(App, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(appW);
    await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    // Open copy dialog
    await appW.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel = dialogPanel()!;
    const r = panel.querySelector<HTMLInputElement>('[data-test="cp-target-1"] input')!;
    r.checked = true;
    r.dispatchEvent(new Event('change'));
    await nextTick();

    let release!: () => void;
    let curGate = new Promise<void>((ok) => { release = ok; });
    const origGet = mock.getProfileName.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      if (!gated) {
        gated = true;
        await curGate;
      }
      return origGet(p);
    });

    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(ops.phase).not.toBe('idle'), { timeout: 5000, interval: 5 });
    await nextTick();

    // Shell is inert while dialog (teleported to body) is outside .shell
    const shell = appW.get('.shell').element as HTMLElement;
    expect(shell.hasAttribute('inert')).toBe(true);
    expect(shell.contains(dialogPanel()!)).toBe(false);

    // ProfileSelect and TopBar undo/redo disabled
    const ps = appW.findComponent(ProfileSelect);
    expect((ps.get('.ps__trigger').element as HTMLButtonElement).disabled).toBe(true);
    const tb = appW.findComponent(TopBar);
    const histBtns = tb.findAll('.top__hist button');
    expect((histBtns[0].element as HTMLButtonElement).disabled).toBe(true);
    expect((histBtns[1].element as HTMLButtonElement).disabled).toBe(true);

    // Navigate away from /profiles mid-run -> dialog unmounts, shell progress banner shows, run continues & shows result toast
    await router.push('/overview');
    await flushPromises();
    expect(document.body.querySelector('[data-test="board-ops-banner"]')).not.toBeNull();
    expect(shell.hasAttribute('inert')).toBe(true);

    release();
    await vi.waitFor(() => expect(ops.phase).toBe('idle'), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(shell.hasAttribute('inert')).toBe(false);
    expect(document.body.querySelector('[data-test="board-ops-banner"]')).toBeNull();
    expect(toastTexts()).toContain(t('cp.done', { from: device.profileNames[0], to: device.profileNames[1] }));

    // Also verify a result-view outcome (stopped) delivers as a toast when the user left /profiles mid-run
    clearToasts();
    await router.push('/profiles');
    await flushPromises();
    await appW.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel2 = dialogPanel()!;
    const r2 = panel2.querySelector<HTMLInputElement>('[data-test="cp-target-2"] input')!;
    r2.checked = true;
    r2.dispatchEvent(new Event('change'));
    await nextTick();

    let release2!: () => void;
    curGate = new Promise<void>((ok) => { release2 = ok; });
    gated = false;
    mock.addFault({ when: { kind: 'named', name: 'getProfileName', nth: 2 }, action: { type: 'switchProfile', to: 3, timing: 'before' } });
    (panel2.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(ops.phase).not.toBe('idle'), { timeout: 5000, interval: 5 });
    await router.push('/overview');
    await flushPromises();
    release2();
    await vi.waitFor(() => expect(ops.phase).toBe('idle'), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(toastTexts()).toContain(t('bk.moved'));
  });

  it('disconnect with the dialog open closes the dialog immediately and allows no write afterwards', async () => {
    const { w, mock, flow, device } = await mountProfiles();
    await w.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel = dialogPanel()!;
    const r = panel.querySelector<HTMLInputElement>('[data-test="cp-target-1"] input')!;
    r.checked = true;
    r.dispatchEvent(new Event('change'));
    await nextTick();

    mock.resetCounters();
    device.disconnect();
    await flushPromises();

    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();
    await flow.runConfirmed();
    expect(writeFrames(mock)).toHaveLength(0);
  });

  it('ae64-unlisted shows bk.readOnly with disabled buttons and no copy button; generic hides BackupSection and copy button', async () => {
    const { w, device } = await mountProfiles();
    device.support = 'ae64-unlisted';
    device.boardAllowed = false;
    await nextTick();
    expect(w.find('[data-test="backup-section"]').exists()).toBe(true);
    expect(w.get('[data-test="backup-readonly"]').text()).toContain(t('bk.readOnly'));
    expect((w.get('[data-test="bk-download"]').element as HTMLButtonElement).disabled).toBe(true);
    expect((w.get('[data-test="bk-restore"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(w.findAll('[data-test="copy-profile"]')).toHaveLength(0);

    device.support = 'generic';
    await nextTick();
    expect(w.find('[data-test="backup-section"]').exists()).toBe(false);
    expect(w.findAll('[data-test="copy-profile"]')).toHaveLength(0);
    const genericLink = w.find('[data-test="pf-generic-backup"] a');
    expect(genericLink.exists()).toBe(true);
    expect(genericLink.attributes('href')).toBe('/settings?card=write');
  });

  it('clears the factory confirmation checkbox between files (A ticked and cancelled -> B opens unticked, confirm disabled)', async () => {
    const { w, mock, flow } = await mountProfiles();
    const esc = PHYSICAL_KEYS[0];
    const tab = PHYSICAL_KEYS.find((k) => k.name === 'Tab')!;
    mock.injectKeycode(0, 2, esc, 0xf200, 0);
    mock.injectKeycode(0, 2, tab, 0xf200, 0);

    const makeMutated = (mutate: (b: ReturnType<typeof buildBackup>) => void): string => {
      const payload = buildBackup(mock.snapshotBoard('ram'), new Date());
      mutate(payload);
      return JSON.stringify(payload);
    };
    const fileA = makeMutated((b) => { b.profiles[0].keymap[2][esc.id] = 0x0004; });
    const fileB = makeMutated((b) => { b.profiles[0].keymap[2][tab.id] = 0x0005; });

    pickInputFile(w, makeFile(fileA, 'a.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    let panel = dialogPanel()!;
    const boxA = panel.querySelector<HTMLInputElement>('[data-test="board-factory-ok"]')!;
    boxA.click();
    await nextTick();
    expect(boxA.checked).toBe(true);
    expect(panel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.disabled).toBe(false);

    panel.querySelector<HTMLButtonElement>('[data-test="board-cancel"]')!.click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    pickInputFile(w, makeFile(fileB, 'b.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    panel = dialogPanel()!;
    const boxB = panel.querySelector<HTMLInputElement>('[data-test="board-factory-ok"]')!;
    expect(panel.querySelector('[data-test="board-factory"]')!.textContent).toContain('Tab');
    expect(boxB.checked).toBe(false);
    expect(panel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.disabled).toBe(true);
  });

  it('a file whose only difference is an unrestorable factory keycode shows bk.nothing and writes 0 frames; with another diff lists it in left-alone and writes only the other', async () => {
    const { w, mock, flow } = await mountProfiles();
    const q = PHYSICAL_KEYS.find((k) => k.name === 'Q')!;
    const e = PHYSICAL_KEYS.find((k) => k.name === 'E')!;
    const qBefore = mock.snapshotBoard('ram').profiles[0].keymap[0][q.id];

    const makeMutated = (mutate: (b: ReturnType<typeof buildBackup>) => void): string => {
      const payload = buildBackup(mock.snapshotBoard('ram'), new Date());
      mutate(payload);
      return JSON.stringify(payload);
    };

    // Only difference is 0xF200 on Q -> 0 writable diffs -> bk.nothing toast, no dialog, 0 writes.
    const onlyFactory = makeMutated((b) => { b.profiles[0].keymap[0][q.id] = 0xf200; });
    mock.resetCounters();
    pickInputFile(w, makeFile(onlyFactory, 'only-f200.json'));
    await vi.waitFor(() => expect(toastTexts()).toContain(t('bk.nothing')), { timeout: 10000, interval: 5 });
    expect(dialogPanel()).toBeNull();
    expect(writeFrames(mock)).toHaveLength(0);
    expect(mock.snapshotBoard('ram').profiles[0].keymap[0][q.id]).toBe(qBefore);

    // 0xF200 on Q plus writable change on E -> dialog lists Q in left-alone, writes only E, leaves Q untouched.
    clearToasts();
    const withOther = makeMutated((b) => {
      b.profiles[0].keymap[0][q.id] = 0xf200;
      b.profiles[0].keymap[0][e.id] = 0x0009;
    });
    pickInputFile(w, makeFile(withOther, 'f200-and-e.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel = dialogPanel()!;
    expect(panel.querySelector('[data-test="board-left-other"]')?.textContent).toContain('Q');
    panel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    expect(mock.snapshotBoard('ram').profiles[0].keymap[0][q.id]).toBe(qBefore);
    expect(mock.snapshotBoard('ram').profiles[0].keymap[0][e.id]).toBe(0x0009);
  });
});

describe('QOL-2 step 3: targeted selection, rename toast, and shell-banner guards', () => {
  const normLighting = (areas: ReturnType<BoardRunMock['snapshotBoard']>['profiles'][number]['lighting']) =>
    areas.map((a) => ({
      area: a.area,
      base: a.base,
      palette: a.palette,
      leds: a.leds.map((l) => (l.custom ? l : { r: 0, g: 0, b: 0, custom: false })),
    }));

  const normProfile = (p: ReturnType<BoardRunMock['snapshotBoard']>['profiles'][number]) => ({
    index: p.index,
    name: p.name,
    keymap: p.keymap,
    travel: p.travel,
    advanced: p.advanced,
    lighting: normLighting(p.lighting),
  });

  function trackWritesOnProfile(mock: BoardRunMock, targetProfile: number) {
    const violations: string[] = [];
    const off = mock.onPacketRaw((dir, bytes) => {
      if (dir !== 'out') return;
      const req = Array.from(bytes);
      const name = frameNameOf(req);
      // Any write (data write or commit) sent while targetProfile is active, or setProfileName targeting it.
      if (name === 'setProfileName' && req[3] === targetProfile) {
        violations.push(`setProfileName(${targetProfile})`);
        return;
      }
      if (mock.hardwareProfile === targetProfile && isWriteCommand(req) && name !== 'setActiveProfile') {
        violations.push(`${name}@p${targetProfile}`);
      }
    });
    return { violations, stop: off };
  }

  it('v2 restore and kept copy restore only ticked profiles: unticking profile 2 leaves it unchanged in RAM & flash with 0 writes while active, and restores profiles 1 and 3', async () => {
    const { w, mock, ops, flow } = await mountProfiles();
    const q = PHYSICAL_KEYS.find((k) => k.name === 'Q')!;
    const wKey = PHYSICAL_KEYS.find((k) => k.name === 'W')!;

    // ---- Part A: v2 file differing in profiles 1, 2, 3 (indices 0, 1, 2) ----
    const beforeFile = mock.snapshotBoard('ram');
    const payload = buildBackup(beforeFile, new Date());
    payload.profiles[0].name = 'FileP1';
    payload.profiles[0].keymap[0][q.id] = 0x0005;
    payload.profiles[0].performance[wKey.id].normalPress = 1.4;
    payload.profiles[0].lighting.areas[0].base.brightness = 35;

    payload.profiles[1].name = 'FileP2';
    payload.profiles[1].keymap[0][q.id] = 0x0006;
    payload.profiles[1].performance[wKey.id].normalPress = 1.6;
    payload.profiles[1].lighting.areas[0].base.brightness = 45;

    payload.profiles[2].name = 'FileP3';
    payload.profiles[2].keymap[0][q.id] = 0x0007;
    payload.profiles[2].performance[wKey.id].normalPress = 1.8;
    payload.profiles[2].lighting.areas[0].base.brightness = 55;

    pickInputFile(w, makeFile(JSON.stringify(payload), 'three-profiles.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    const panel = dialogPanel()!;
    const box0 = panel.querySelector<HTMLInputElement>('[data-test="bk-row-profile-0"] input[type="checkbox"]')!;
    const box1 = panel.querySelector<HTMLInputElement>('[data-test="bk-row-profile-1"] input[type="checkbox"]')!;
    const box2 = panel.querySelector<HTMLInputElement>('[data-test="bk-row-profile-2"] input[type="checkbox"]')!;
    expect(box0.checked).toBe(true);
    expect(box1.checked).toBe(true);
    expect(box2.checked).toBe(true);

    // Untick Profile 2 (index 1)
    box1.click();
    await nextTick();
    expect(box1.checked).toBe(false);

    const trackerA = trackWritesOnProfile(mock, 1);
    try {
      panel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
      await vi.waitFor(() => {
        expect(flow.dialogOpen).toBe(false);
        expect(ops.phase).toBe('idle');
      }, { timeout: 10000, interval: 5 });
      await flushPromises();
    } finally {
      trackerA.stop();
    }

    expect(trackerA.violations).toEqual([]);
    for (const stage of ['ram', 'flash'] as const) {
      if (stage === 'flash') mock.simulateReplug();
      const after = mock.snapshotBoard('ram');
      // Profile 2 (index 1) untouched
      expect(normProfile(after.profiles[1]), stage).toEqual(normProfile(beforeFile.profiles[1]));
      // Profiles 1 & 3 (indices 0 & 2) restored
      expect(after.profiles[0].name, stage).toBe('FileP1');
      expect(after.profiles[0].keymap[0][q.id], stage).toBe(0x0005);
      expect(after.profiles[0].travel[wKey.id].normalPress, stage).toBeCloseTo(1.4, 3);
      expect(after.profiles[0].lighting[0].base.brightness, stage).toBe(35);
      expect(after.profiles[2].name, stage).toBe('FileP3');
      expect(after.profiles[2].keymap[0][q.id], stage).toBe(0x0007);
      expect(after.profiles[2].travel[wKey.id].normalPress, stage).toBeCloseTo(1.8, 3);
      expect(after.profiles[2].lighting[0].base.brightness, stage).toBe(55);
    }

    // ---- Part B: kept copy differing in profiles 1, 2, 3 (indices 0, 1, 2) ----
    clearToasts();
    const keptBoard = mock.snapshotBoard('ram');
    const keptRec = buildKeptCopy(keptBoard, 'restore', 0);
    expect(storeCopy(keptRec).ok).toBe(true);
    closeCopy(keptRec.id);
    ops.notifyKeptCopyChanged();
    await nextTick();

    // Mutate profiles 0, 1, 2 on the live keyboard (both RAM and flash)
    for (const [idx, name, code, press, bright] of [
      [0, 'LiveP1', 0x0008, 2.2, 65],
      [1, 'LiveP2', 0x0009, 2.4, 75],
      [2, 'LiveP3', 0x000a, 2.6, 85],
    ] as const) {
      await mock.setActiveProfile(idx);
      await mock.setProfileName(idx, name);
      await mock.setKeycode(q, code, 0);
      const curPerf = await mock.getPerformance(wKey);
      await mock.setPerformance(wKey, { ...curPerf, normalPress: press, normalRelease: press });
      const curBase = await mock.getLightingBase(0);
      await mock.setLightingBase({ ...curBase, brightness: bright });
    }
    await mock.setActiveProfile(0);
    mock.syncFlash();
    const beforeKeptRestore = mock.snapshotBoard('ram');

    await w.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    const kPanel = dialogPanel()!;
    const kBox0 = kPanel.querySelector<HTMLInputElement>('[data-test="bk-row-profile-0"] input[type="checkbox"]')!;
    const kBox1 = kPanel.querySelector<HTMLInputElement>('[data-test="bk-row-profile-1"] input[type="checkbox"]')!;
    const kBox2 = kPanel.querySelector<HTMLInputElement>('[data-test="bk-row-profile-2"] input[type="checkbox"]')!;
    expect(kBox0.checked).toBe(true);
    expect(kBox1.checked).toBe(true);
    expect(kBox2.checked).toBe(true);

    // Untick Profile 2 (index 1)
    kBox1.click();
    await nextTick();
    expect(kBox1.checked).toBe(false);

    const trackerB = trackWritesOnProfile(mock, 1);
    try {
      kPanel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
      await vi.waitFor(() => {
        expect(flow.dialogOpen).toBe(false);
        expect(ops.phase).toBe('idle');
      }, { timeout: 10000, interval: 5 });
      await flushPromises();
    } finally {
      trackerB.stop();
    }

    expect(trackerB.violations).toEqual([]);
    for (const stage of ['ram', 'flash'] as const) {
      if (stage === 'flash') mock.simulateReplug();
      const after = mock.snapshotBoard('ram');
      // Profile 2 (index 1) stayed at its live state
      expect(normProfile(after.profiles[1]), stage).toEqual(normProfile(beforeKeptRestore.profiles[1]));
      // Profiles 1 & 3 (indices 0 & 2) restored to keptBoard
      expect(normProfile(after.profiles[0]), stage).toEqual(normProfile(keptBoard.profiles[0]));
      expect(normProfile(after.profiles[2]), stage).toEqual(normProfile(keptBoard.profiles[2]));
    }
  });

  it('unticking keyboard settings or macros leaves that shared section unchanged in RAM & flash with 0 write frames while restoring the ticked rows', async () => {
    const { w, mock, ops, flow } = await mountProfiles();
    const q = PHYSICAL_KEYS.find((k) => k.name === 'Q')!;

    // ---- Part A: untick keyboard settings only -> rgbSleep & shakeOptimization stay, profile + macros restore ----
    const beforeA = mock.snapshotBoard('ram');
    const payloadA = buildBackup(beforeA, new Date());
    payloadA.profiles[0].keymap[0][q.id] = 0x000b;
    payloadA.macros![0] = {
      meta: { id: 0, valid: true, actionCount: 2, repeatCount: 1, mode: 0 },
      actions: [
        { keycode: 0x0004, down: true, delay: 15 },
        { keycode: 0x0004, down: false, delay: 15 },
      ],
    };
    payloadA.settings.rgbSleep = beforeA.settings.rgbSleep === 15 ? 20 : 15;
    payloadA.settings.shakeOptimization = !beforeA.settings.shakeOptimization;

    pickInputFile(w, makeFile(JSON.stringify(payloadA), 'untick-settings.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    const panelA = dialogPanel()!;
    const setBoxA = panelA.querySelector<HTMLInputElement>('[data-test="bk-row-settings"] input[type="checkbox"]')!;
    const macBoxA = panelA.querySelector<HTMLInputElement>('[data-test="bk-row-macros"] input[type="checkbox"]')!;
    expect(setBoxA.checked).toBe(true);
    expect(macBoxA.checked).toBe(true);

    setBoxA.click();
    await nextTick();
    expect(setBoxA.checked).toBe(false);

    mock.resetCounters();
    panelA.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => {
      expect(flow.dialogOpen).toBe(false);
      expect(ops.phase).toBe('idle');
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const sentNamesA = mock.outLog.map(frameNameOf);
    expect(sentNamesA).not.toContain('setRgbSleep');
    expect(sentNamesA).not.toContain('setShakeOptimization');
    for (const stage of ['ram', 'flash'] as const) {
      if (stage === 'flash') mock.simulateReplug();
      const after = mock.snapshotBoard('ram');
      expect(after.settings.rgbSleep, stage).toBe(beforeA.settings.rgbSleep);
      expect(after.settings.shakeOptimization, stage).toBe(beforeA.settings.shakeOptimization);
      expect(after.profiles[0].keymap[0][q.id], stage).toBe(0x000b);
      expect(after.macros![0].actions, stage).toEqual(payloadA.macros![0].actions);
    }

    // ---- Part B: untick macros only -> macros stay, profile + settings restore ----
    clearToasts();
    const beforeB = mock.snapshotBoard('ram');
    const payloadB = buildBackup(beforeB, new Date());
    payloadB.profiles[0].keymap[0][q.id] = 0x000c;
    payloadB.macros![0] = {
      meta: { id: 0, valid: true, actionCount: 2, repeatCount: 2, mode: 1 },
      actions: [
        { keycode: 0x0005, down: true, delay: 30 },
        { keycode: 0x0005, down: false, delay: 30 },
      ],
    };
    payloadB.settings.rgbSleep = beforeB.settings.rgbSleep === 10 ? 25 : 10;
    payloadB.settings.shakeOptimization = !beforeB.settings.shakeOptimization;

    pickInputFile(w, makeFile(JSON.stringify(payloadB), 'untick-macros.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    const panelB = dialogPanel()!;
    const setBoxB = panelB.querySelector<HTMLInputElement>('[data-test="bk-row-settings"] input[type="checkbox"]')!;
    const macBoxB = panelB.querySelector<HTMLInputElement>('[data-test="bk-row-macros"] input[type="checkbox"]')!;
    expect(setBoxB.checked).toBe(true);
    expect(macBoxB.checked).toBe(true);

    macBoxB.click();
    await nextTick();
    expect(macBoxB.checked).toBe(false);

    mock.resetCounters();
    panelB.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => {
      expect(flow.dialogOpen).toBe(false);
      expect(ops.phase).toBe('idle');
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const sentNamesB = mock.outLog.map(frameNameOf);
    expect(sentNamesB).not.toContain('setMacroMeta');
    expect(sentNamesB).not.toContain('writeMacroPage');
    expect(sentNamesB).not.toContain('commit:MACRO');
    for (const stage of ['ram', 'flash'] as const) {
      if (stage === 'flash') mock.simulateReplug();
      const after = mock.snapshotBoard('ram');
      expect(after.macros![0], stage).toEqual(beforeB.macros![0]);
      expect(after.profiles[0].keymap[0][q.id], stage).toBe(0x000c);
      expect(after.settings.rgbSleep, stage).toBe(payloadB.settings.rgbSleep);
      expect(after.settings.shakeOptimization, stage).toBe(payloadB.settings.shakeOptimization);
    }
  });

  it('done toast names the newly restored profile names rather than the old ones', async () => {
    const { w, mock, ops, flow } = await mountProfiles();
    const before = mock.snapshotBoard('ram');
    const oldName0 = before.profiles[0].name;
    const oldName2 = before.profiles[2].name;
    expect(oldName0).not.toBe('RenamedAlpha');
    expect(oldName2).not.toBe('RenamedGamma');

    const payload = buildBackup(before, new Date());
    payload.profiles[0].name = 'RenamedAlpha';
    payload.profiles[2].name = 'RenamedGamma';

    pickInputFile(w, makeFile(JSON.stringify(payload), 'renamed.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    clearToasts();
    dialogPanel()!.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => {
      expect(flow.dialogOpen).toBe(false);
      expect(ops.phase).toBe('idle');
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const expectedToast = t('bk.done', { list: 'RenamedAlpha, RenamedGamma' });
    expect(toastTexts()).toContain(expectedToast);
    expect(toastTexts().some((txt) => txt.includes(oldName0) || txt.includes(oldName2))).toBe(false);
  });

  it('shell progress banner (showShellBoardProgress) is hidden on /profiles while running and shown on other routes', async () => {
    const { mock, ops } = await setupMock();
    const router = makeRouter();
    await router.push('/profiles');
    const appW = mount(App, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(appW);
    await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    const payload = buildBackup(mock.snapshotBoard('ram'), new Date());
    payload.profiles[0].name = 'BannerRun';
    pickInputFile(appW, makeFile(JSON.stringify(payload), 'banner.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const origGet = mock.getProfileName.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origGet(p);
    });

    dialogPanel()!.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => expect(ops.phase).not.toBe('idle'), { timeout: 5000, interval: 5 });
    await nextTick();

    // Still on /profiles: shell progress banner MUST stay hidden (the dialog itself shows progress).
    expect(router.currentRoute.value.path).toBe('/profiles');
    expect(document.body.querySelector('[data-test="board-ops-banner"]')).toBeNull();

    // Leave /profiles while running: shell progress banner MUST appear.
    await router.push('/overview');
    await flushPromises();
    expect(document.body.querySelector('[data-test="board-ops-banner"]')).not.toBeNull();

    // Return to /profiles while still running: shell progress banner MUST hide again.
    await router.push('/profiles');
    await flushPromises();
    expect(document.body.querySelector('[data-test="board-ops-banner"]')).toBeNull();

    release();
    await vi.waitFor(() => expect(ops.phase).toBe('idle'), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(document.body.querySelector('[data-test="board-ops-banner"]')).toBeNull();
  });
});

describe('Review step 3 page updates: multi-copy rows, bk.savedNoMacros, plan.mode counts, capitalized progress', () => {
  it('BackupSection shows one row per copy (open first with bk.beforeOpen, closed with bk.before), aria-describedby on every button, and restores/downloads the chosen row by id', async () => {
    const { w, mock, ops, flow } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');

    const origBoard = structuredClone(snap.board);
    origBoard.profiles[0].name = 'OrigOpen';
    const newerBoard = structuredClone(snap.board);
    newerBoard.profiles[0].name = 'ClosedNew';

    const openRec = buildKeptCopy(origBoard, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const closedRec = buildKeptCopy(newerBoard, 'restore', 0, new Date('2026-12-25T11:30:00.000Z'));
    expect(storeCopy(openRec).ok).toBe(true);
    expect(storeCopy(closedRec).ok).toBe(true);
    expect(closeCopy(closedRec.id)).toBe(true);
    ops.notifyKeptCopyChanged();
    await nextTick();

    const rows = w.findAll('[data-test="bk-kept"]');
    expect(rows).toHaveLength(2);
    // Open copy MUST come first with bk.beforeOpen; closed copy second with bk.before!
    expect(rows[0].attributes('data-copy-id')).toBe(openRec.id);
    expect(rows[0].attributes('data-open')).toBe('1');
    expect(rows[0].text()).toContain('(lần ghi chưa xong)');
    expect(rows[1].attributes('data-copy-id')).toBe(closedRec.id);
    expect(rows[1].attributes('data-open')).toBe('0');
    expect(rows[1].text()).not.toContain('(lần ghi chưa xong)');

    // Every Restore & Download button has aria-describedby pointing to its own row's text span!
    for (const row of rows) {
      const labelEl = row.get('.bk__kept-label');
      const labelId = labelEl.attributes('id');
      expect(labelId).toBeTruthy();
      expect(row.get('[data-test="bk-kept-restore"]').attributes('aria-describedby')).toBe(labelId);
      expect(row.get('[data-test="bk-kept-download"]').attributes('aria-describedby')).toBe(labelId);
    }

    // Download the 2nd (closed) row -> downloads newerBoard (ClosedNew) with 0 HID frames!
    const dlSpy = vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    mock.resetCounters();
    await rows[1].get('[data-test="bk-kept-download"]').trigger('click');
    await flushPromises();
    expect(mock.outLog).toHaveLength(0);
    expect(dlSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(dlSpy.mock.calls[0][1]).profiles[0].name).toBe('ClosedNew');

    // Restore the 2nd (closed) row by its id -> restores ClosedNew (not OrigOpen)!
    await rows[1].get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    expect(dialogPanel()!.querySelector('[data-test="bk-row-profile-0"]')?.textContent).toContain('ClosedNew');
    dialogPanel()!.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(await mock.getProfileName(0)).toBe('ClosedNew');
  });

  it('shows bk.savedNoMacros (warn) instead of bk.saved whenever a downloaded board, kept copy, or needDownload has no macros', async () => {
    const dlSpy = vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    const { w, mock, ops } = await mountProfiles();

    // 1. startDownload when macros cannot be read (both tries fail while connected -> board.macros === null)
    mock.addFault({ when: { kind: 'named', name: 'getMacroMeta' }, action: { type: 'dropReply', lands: false }, times: 10 });
    clearToasts();
    await w.get('[data-test="bk-download"]').trigger('click');
    await vi.waitFor(() => expect(dlSpy).toHaveBeenCalledTimes(1), { timeout: 10000, interval: 5 });
    await flushPromises();
    const toasts1 = useToast().items.value;
    expect(toasts1.some((x) => x.text === t('bk.savedNoMacros') && x.kind === 'warn')).toBe(true);
    expect(toasts1.some((x) => x.text === t('bk.saved'))).toBe(false);

    // 2. downloadKept on a kept copy saved without macros
    mock.clearFaults();
    const noMacroBoard = mock.snapshotBoard('ram');
    noMacroBoard.macros = null;
    const rec = buildKeptCopy(noMacroBoard, 'restore', 0);
    expect(storeCopy(rec).ok).toBe(true);
    ops.notifyKeptCopyChanged();
    await nextTick();
    clearToasts();
    await w.get('[data-test="bk-kept-download"]').trigger('click');
    await flushPromises();
    const toasts2 = useToast().items.value;
    expect(toasts2.some((x) => x.text === t('bk.savedNoMacros') && x.kind === 'warn')).toBe(true);
    expect(toasts2.some((x) => x.text === t('bk.saved'))).toBe(false);

    // 3. pressNeedDownload when needDownloadBoard has macros === null
    clearToasts();
    ops.needDownloadBoard = noMacroBoard;
    useBoardFlowStore().pressNeedDownload();
    await flushPromises();
    const toasts3 = useToast().items.value;
    expect(toasts3.some((x) => x.text === t('bk.savedNoMacros') && x.kind === 'warn')).toBe(true);
    expect(toasts3.some((x) => x.text === t('bk.saved'))).toBe(false);
  });

  it('progress line capitalizes the first letter of lowercase bk.part.* in both BackupSection and BoardChangeDialog', async () => {
    const { w, ops, flow } = await mountProfiles();
    // Inline progress in BackupSection (dialog closed)
    ops.phase = 'reading';
    ops.step = 2;
    ops.total = 18;
    ops.progress = { section: 'keymap', profile: 1 };
    await nextTick();
    expect(w.get('[data-test="bk-progress"]').text()).toContain('Profile 2 / 4 · Keymap');

    ops.progress = { section: 'lighting', profile: 0 };
    await nextTick();
    expect(w.get('[data-test="bk-progress"]').text()).toContain('Profile 1 / 4 · Đèn');

    // Dialog progress in BoardChangeDialog
    flow.dialogOpen = true;
    flow.kind = 'restore-file';
    ops.progress = { section: 'keymap', profile: 2 };
    await nextTick();
    expect(dialogPanel()!.querySelector('[data-test="board-progress"]')?.textContent).toContain('Profile 3 / 4 · Keymap');
    ops.phase = 'idle';
    flow.resetDialog();
  });
});

describe('Step 3 fix review: K1/K2/K3/K5 kept restore and U1-U4/U7 page fixes', () => {
  it('K1/K3: startRestoreKept passes keptId to ops.run', async () => {
    const { w, mock, ops, flow } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    const keptBoard = structuredClone(snap.board);
    keptBoard.profiles[0].name = 'PassKeptId';
    const rec = buildKeptCopy(keptBoard, 'restore', 0);
    expect(storeCopy(rec).ok).toBe(true);
    ops.notifyKeptCopyChanged();
    await nextTick();

    await w.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });

    const origRun = ops.run;
    const runSpy = vi.spyOn(ops, 'run').mockImplementation((...args) => origRun(...args));
    dialogPanel()!.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(runSpy.mock.calls[0][4]?.keptId).toBe(rec.id);
  });

  it('K2: startRestoreKept shows bk.nothing (info) with no dialog and no bk.err.content when read() closes that open copy', async () => {
    const { w, mock, ops, flow } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');

    // Seed an open copy that ALREADY matches the keyboard AND a newer closed copy so closing the open one removes it via D3.
    const openMatching = buildKeptCopy(snap.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const newerBoard = structuredClone(snap.board);
    newerBoard.profiles[1].name = 'NewerClosed';
    const newerClosed = buildKeptCopy(newerBoard, 'restore', 0, new Date('2026-12-25T11:00:00.000Z'));
    expect(storeCopy(openMatching).ok).toBe(true);
    expect(storeCopy(newerClosed).ok).toBe(true);
    expect(closeCopy(newerClosed.id)).toBe(true);
    ops.notifyKeptCopyChanged();
    await nextTick();

    const rows = w.findAll('[data-test="bk-kept"]');
    expect(rows[0].attributes('data-copy-id')).toBe(openMatching.id);
    expect(rows[0].attributes('data-open')).toBe('1');

    clearToasts();
    await rows[0].get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(flow.isWorking).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();
    const items = useToast().items.value;
    expect(items.some((x) => x.text === t('bk.nothing') && x.kind === 'info')).toBe(true);
    expect(items.some((x) => x.text === t('bk.err.content'))).toBe(false);
  });

  it('K5: kept copy shows bk.modeBack (never bk.mode) iff homeMode !== startMode, with at most one mode line', async () => {
    const { w, mock, ops, flow } = await mountProfiles({ keymapBanks: true, mode: 1 });
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');

    // Case 1: keyboard is in macOS (1), kept copy has mode-1 keymap (identical) and homeMode = 0 (Windows).
    const sameKeymapDiffHome = buildKeptCopy(snap.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    expect(storeCopy(sameKeymapDiffHome).ok).toBe(true);
    ops.notifyKeptCopyChanged();
    await nextTick();

    await w.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(flow.modeAfter).toBeNull();
    expect(flow.modeBack).toBe(0);
    const modeNodes1 = dialogPanel()!.querySelectorAll('[data-test="board-mode"]');
    expect(modeNodes1).toHaveLength(1);
    expect(modeNodes1[0].textContent).toContain(t('bk.modeBack', { mode: t('settings.systemModeWin') }));
    expect(modeNodes1[0].textContent).not.toContain(t('bk.mode', { mode: t('settings.systemModeWin') }));
    expect(flow.canConfirm).toBe(true);

    // Confirming Case 1 switches the keyboard back to Windows mode (0) and closes the dialog.
    dialogPanel()!.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(mock.hardwareMode).toBe(0);
    mock.setHardwareMode(1);
    mock.syncFlash();

    // Case 2: kept copy also has payload.settings.systemMode = 0 (so plan.mode would be set) and homeMode = 0.
    // Still modeAfter === null and only bk.modeBack (never bk.mode).
    localStorage.clear();
    const winCopyBoard = structuredClone(snap.board);
    winCopyBoard.settings.systemMode = 0;
    winCopyBoard.profiles[0].name = 'FromWin';
    const winCopy = buildKeptCopy(winCopyBoard, 'restore', 0, new Date('2026-12-25T10:05:00.000Z'));
    expect(storeCopy(winCopy).ok).toBe(true);
    ops.notifyKeptCopyChanged();
    await nextTick();

    await w.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(flow.modeAfter).toBeNull();
    expect(flow.modeBack).toBe(0);
    const modeNodes2 = dialogPanel()!.querySelectorAll('[data-test="board-mode"]');
    expect(modeNodes2).toHaveLength(1);
    expect(modeNodes2[0].textContent).toContain(t('bk.modeBack', { mode: t('settings.systemModeWin') }));
    expect(modeNodes2[0].textContent).not.toContain(t('bk.mode', { mode: t('settings.systemModeWin') }));

    flow.resetDialog();
    await nextTick();

    // Case 3: kept copy has homeMode === startMode (both 1) -> no mode line at all.
    localStorage.clear();
    const sameModeBoard = structuredClone(snap.board);
    sameModeBoard.profiles[0].name = 'SameMode';
    const sameModeCopy = buildKeptCopy(sameModeBoard, 'restore', 1, new Date('2026-12-25T10:10:00.000Z'));
    expect(storeCopy(sameModeCopy).ok).toBe(true);
    ops.notifyKeptCopyChanged();
    await nextTick();

    await w.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(flow.modeAfter).toBeNull();
    expect(flow.modeBack).toBeNull();
    expect(dialogPanel()!.querySelectorAll('[data-test="board-mode"]')).toHaveLength(0);
  });

  it('U1 + U2 + U4: banner capitalizes part without role=status; one live region in App outside inert shell announces profile changes, works for download, stays silent when dialog visible, and keeps stores lazy', async () => {
    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true });
    mock.syncFlash();
    const device = useDeviceStore();
    await device.adoptFromFirmware(mock, true, 'max');
    mock.resetCounters();

    const router = makeRouter();
    await router.push('/overview');
    const appW = mount(App, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(appW);
    await flushPromises();

    // Lazy store access: App.vue does not eagerly instantiate boardOps or boardFlow on /overview.
    expect('boardOps' in pinia.state.value).toBe(false);
    expect('boardFlow' in pinia.state.value).toBe(false);

    // Live region is always in the DOM (teleported to body, outside .shell), even when empty.
    const shell = appW.get('.shell').element as HTMLElement;
    const live = document.body.querySelector<HTMLElement>('[data-test="board-ops-live"]')!;
    expect(live).not.toBeNull();
    expect(shell.contains(live)).toBe(false);
    expect(live.getAttribute('role')).toBe('status');
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.classList.contains('sr-only')).toBe(true);
    expect(live.textContent).toBe('');

    // U1 + U2 on /overview: banner capitalizes part, has NO role="status"/aria-live, and live region speaks only on profile changes.
    const ops = useBoardOpsStore();
    ops.phase = 'reading';
    ops.progress = { section: 'lighting', profile: 3 };
    await nextTick();

    const banner = document.body.querySelector<HTMLElement>('[data-test="board-ops-banner"]')!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('Profile 4 / 4 · Đèn');
    expect(banner.getAttribute('role')).toBeNull();
    expect(banner.getAttribute('aria-live')).toBeNull();
    expect(shell.hasAttribute('inert')).toBe(true);
    expect(live.closest('[inert]')).toBeNull();
    expect(live.textContent).toBe('Profile 4 / 4 · Đèn');

    // Changing part within the SAME profile must NOT update the live region.
    ops.progress = { section: 'name', profile: 3 };
    await nextTick();
    expect(banner.textContent).toContain('Profile 4 / 4 · Tên');
    expect(live.textContent).toBe('Profile 4 / 4 · Đèn');

    // Moving to macros updates the live region once.
    ops.progress = { section: 'macros', profile: null };
    await nextTick();
    expect(live.textContent).toBe(t('bk.macros'));

    ops.phase = 'idle';
    ops.progress = null;
    await nextTick();
    expect(live.textContent).toBe('');

    // U2 during download on /profiles: live region is outside inert shell and announces each profile once.
    await router.push('/profiles');
    await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    const dlSpy = vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    const seenAnnouncements: string[] = [];
    const origGetName = mock.getProfileName.bind(mock);
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      const res = await origGetName(p);
      await nextTick();
      expect(shell.hasAttribute('inert')).toBe(true);
      expect(live.closest('[inert]')).toBeNull();
      if (live.textContent) seenAnnouncements.push(live.textContent);
      return res;
    });

    await appW.get('[data-test="bk-download"]').trigger('click');
    await vi.waitFor(() => expect(dlSpy).toHaveBeenCalledTimes(1), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(seenAnnouncements.length).toBeGreaterThanOrEqual(4);
    expect(new Set(seenAnnouncements).size).toBe(seenAnnouncements.length);
    expect(live.textContent).toBe('');

    // U2 + U4: silent while BoardChangeDialog is visible (isBoardFlowDialogVisible() === true), speaks again when leaving /profiles.
    const flow = useBoardFlowStore();
    flow.dialogOpen = true;
    flow.kind = 'restore-file';
    expect(isBoardFlowDialogVisible()).toBe(true);
    ops.phase = 'writing';
    ops.progress = { section: 'keymap', profile: 0 };
    await nextTick();
    expect(live.textContent).toBe('');

    // Leave /profiles mid-run -> dialog unmounts -> isBoardFlowDialogVisible() false -> App live region takes over.
    flow.running = true;
    await router.push('/overview');
    await flushPromises();
    expect(isBoardFlowDialogVisible()).toBe(false);
    expect(live.textContent).toBe('Profile 1 / 4 · Keymap');

    flow.running = false;
    ops.phase = 'idle';
    ops.progress = null;
    flow.resetDialog();
  });

  it('U3: leaving /profiles with an idle dialog resets the flow; a read finishing after leaving opens no dialog', async () => {
    const { mock, ops, flow } = await setupMock();
    const router = makeRouter();
    await router.push('/profiles');
    const appW = mount(App, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(appW);
    await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    // Part A: open idle copy dialog, leave /profiles, come back -> dialog stays closed & flow was reset.
    await appW.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    expect(flow.dialogOpen).toBe(true);

    await router.push('/overview');
    await flushPromises();
    expect(flow.dialogOpen).toBe(false);
    expect(flow.source).toBeNull();

    await router.push('/profiles');
    await flushPromises();
    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();

    // Part B: start a copy read, leave /profiles mid-read, release read -> no dialog opens.
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const origGet = mock.getProfileName.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origGet(p);
    });

    await appW.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(ops.phase).toBe('reading'), { timeout: 5000, interval: 5 });

    await router.push('/overview');
    await flushPromises();

    release();
    await vi.waitFor(() => expect(ops.phase).toBe('idle'), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();

    await router.push('/profiles');
    await flushPromises();
    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();
  });

  it('U7: progress block stands outside scrolling .dlg__body and above buttons in both restore and copy views', async () => {
    const { ops, flow } = await mountProfiles();

    for (const kind of ['restore-file', 'copy'] as const) {
      flow.kind = kind;
      flow.dialogOpen = true;
      ops.phase = 'writing';
      ops.step = 2;
      ops.total = 8;
      ops.progress = { section: 'keymap', profile: 1 };
      await nextTick();

      const panel = dialogPanel()!;
      const body = panel.querySelector('.dlg__body')!;
      const foot = panel.querySelector('.dlg__foot')!;
      const prog = panel.querySelector('[data-test="board-progress"]')!;
      const cancelBtn = panel.querySelector('[data-test="board-cancel"]')!;
      const confirmBtn = panel.querySelector('[data-test="board-confirm"]')!;

      expect(prog, kind).not.toBeNull();
      expect(body.contains(prog), `${kind}: must be outside .dlg__body`).toBe(false);
      expect(foot.contains(prog), `${kind}: must be inside .dlg__foot`).toBe(true);
      expect(Boolean(prog.compareDocumentPosition(cancelBtn) & Node.DOCUMENT_POSITION_FOLLOWING), `${kind}: above Cancel`).toBe(true);
      expect(Boolean(prog.compareDocumentPosition(confirmBtn) & Node.DOCUMENT_POSITION_FOLLOWING), `${kind}: above Confirm`).toBe(true);

      ops.phase = 'idle';
      ops.progress = null;
      flow.resetDialog();
      await nextTick();
    }
  });

  it('F10: confirm passes seen to ops.run so a keyboard change after dialog open triggers a second read', async () => {
    const { w, mock, flow } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    const payload = buildBackup(snap.board, new Date());
    payload.profiles[0].keymap[0][0] = payload.profiles[0].keymap[0][0] === 0x0005 ? 0x0006 : 0x0005;

    pickInputFile(w, makeFile(JSON.stringify(payload), 'f10.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    // Mutate an unrelated profile after the dialog opened so fp1 !== seen.fingerprint.
    mock.injectKeycode(2, 0, PHYSICAL_KEYS[0], 0x000b, 0);
    mock.resetCounters();

    dialogPanel()!.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    // S4 saw the fingerprint mismatch against `seen` and read the board twice (2 getDeviceInfo calls).
    expect(mock.outLog.filter((f) => frameNameOf(f) === 'getDeviceInfo')).toHaveLength(2);
  });

  it('F22: copy onto an equal profile keeps Confirm disabled', async () => {
    const { w, flow } = await mountProfiles();
    // First copy profile 0 -> profile 1 so profile 1 matches profile 0 on all copied sections.
    await w.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel1 = dialogPanel()!;
    const radio1 = panel1.querySelector<HTMLInputElement>('[data-test="cp-target-1"] input')!;
    radio1.checked = true;
    radio1.dispatchEvent(new Event('change'));
    await nextTick();
    panel1.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => expect(flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    // Open copy from profile 0 again and choose the now-equal profile 1: Confirm MUST stay off.
    await w.findAll('[data-test="copy-profile"]')[0].trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel2 = dialogPanel()!;
    const radio2 = panel2.querySelector<HTMLInputElement>('[data-test="cp-target-1"] input')!;
    radio2.checked = true;
    radio2.dispatchEvent(new Event('change'));
    await nextTick();

    expect(panel2.querySelector('[data-test="copy-same"]')?.textContent).toContain(t('bk.same'));
    expect(flow.canConfirm).toBe(false);
    expect(panel2.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.disabled).toBe(true);
  });

  it('F23: v1 file equal to the active profile but differing from another slot still opens the dialog', async () => {
    const { w, mock, flow } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    const p0 = snap.board.profiles[0];
    // Identical to active profile 0 (name + keymap), but profile 1 has a different name/keymap.
    const v1 = {
      schemaVersion: 1,
      appName: 'ae64max',
      boardIdHex: snap.board.boardIdHex,
      timestamp: '2026-12-25T12:00:00Z',
      profileIndex: 0,
      profileName: p0.name,
      keymap: { 0: { ...p0.keymap[0] } },
    };

    clearToasts();
    pickInputFile(w, makeFile(JSON.stringify(v1), 'v1-same-active.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(flow.dialogOpen).toBe(true);
    expect(toastTexts()).not.toContain(t('bk.nothing'));
    const panel = dialogPanel()!;
    expect(panel.querySelector('[data-test="bk-row-profile-0"]')?.textContent).toContain(t('bk.same'));
    expect(panel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.disabled).toBe(true);

    // Switching target slot to profile 1 enables Confirm.
    const select = panel.querySelector<HTMLSelectElement>('[data-test="bk-v1-slot"]')!;
    select.value = '1';
    select.dispatchEvent(new Event('change'));
    await nextTick();
    expect(panel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.disabled).toBe(false);
  });

  it('V6: BackupSection buttons are disabled while a calibration runs', async () => {
    const { w, mock, ops } = await mountProfiles();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    const keptBoard = structuredClone(snap.board);
    keptBoard.profiles[0].name = 'CalGuard';
    const rec = buildKeptCopy(keptBoard, 'restore', 0);
    expect(storeCopy(rec).ok).toBe(true);
    ops.notifyKeptCopyChanged();
    await nextTick();

    const btns = () => [
      w.get('[data-test="bk-download"]').element as HTMLButtonElement,
      w.get('[data-test="bk-restore"]').element as HTMLButtonElement,
      w.get('[data-test="bk-kept-restore"]').element as HTMLButtonElement,
      w.get('[data-test="bk-kept-download"]').element as HTMLButtonElement,
    ];
    expect(btns().every((b) => !b.disabled)).toBe(true);

    useCalibrationStore().phase = 'running';
    await nextTick();
    expect(btns().every((b) => b.disabled)).toBe(true);

    useCalibrationStore().phase = 'idle';
    await nextTick();
    expect(btns().every((b) => !b.disabled)).toBe(true);
  });

  it('X8: leaving /profiles during a kept-copy restore read prevents the dialog from opening afterwards', async () => {
    const { mock, ops, flow } = await setupMock();
    const snap = await readBoard(mock);
    if (!snap.ok) throw new Error('read failed');
    const keptBoard = structuredClone(snap.board);
    keptBoard.profiles[0].name = 'X8Kept';
    const rec = buildKeptCopy(keptBoard, 'restore', 0);
    expect(storeCopy(rec).ok).toBe(true);
    ops.notifyKeptCopyChanged();

    const router = makeRouter();
    await router.push('/profiles');
    const appW = mount(App, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(appW);
    await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const origGet = mock.getProfileName.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origGet(p);
    });

    await appW.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(ops.phase).toBe('reading'), { timeout: 5000, interval: 5 });

    await router.push('/overview');
    await flushPromises();

    release();
    await vi.waitFor(() => expect(ops.phase).toBe('idle'), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();

    await router.push('/profiles');
    await flushPromises();
    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();
  });

  it('X9: leaving /profiles during a file-restore read prevents the dialog from opening afterwards', async () => {
    const { mock, ops, flow } = await setupMock();
    const payload = buildBackup(mock.snapshotBoard('ram'), new Date());
    payload.profiles[0].name = 'X9File';

    const router = makeRouter();
    await router.push('/profiles');
    const appW = mount(App, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(appW);
    await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const origGet = mock.getProfileName.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origGet(p);
    });

    pickInputFile(appW, makeFile(JSON.stringify(payload), 'x9.json'));
    await vi.waitFor(() => expect(ops.phase).toBe('reading'), { timeout: 5000, interval: 5 });

    await router.push('/overview');
    await flushPromises();

    release();
    await vi.waitFor(() => expect(ops.phase).toBe('idle'), { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();

    await router.push('/profiles');
    await flushPromises();
    expect(flow.dialogOpen).toBe(false);
    expect(dialogPanel()).toBeNull();
  });

  it('X12: leaving /profiles during an active run keeps dialog state so returning while still running shows the dialog', async () => {
    const { mock, ops, flow } = await setupMock();
    const payload = buildBackup(mock.snapshotBoard('ram'), new Date());
    payload.profiles[0].name = 'X12Run';

    const router = makeRouter();
    await router.push('/profiles');
    const appW = mount(App, { global: { plugins: [router, pinia] }, attachTo: document.body });
    mounted.push(appW);
    await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();

    pickInputFile(appW, makeFile(JSON.stringify(payload), 'x12.json'));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const origGet = mock.getProfileName.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origGet(p);
    });

    dialogPanel()!.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => expect(ops.phase).not.toBe('idle'), { timeout: 5000, interval: 5 });
    await nextTick();

    // Leave /profiles mid-run: dialog state MUST NOT be reset while running.
    await router.push('/overview');
    await flushPromises();
    expect(flow.dialogOpen).toBe(true);
    expect(flow.source).not.toBeNull();

    // Return to /profiles while the run is still active: the running dialog reappears with live progress.
    await router.push('/profiles');
    await flushPromises();
    expect(flow.dialogOpen).toBe(true);
    expect(dialogPanel()).not.toBeNull();
    expect(dialogPanel()!.querySelector('[data-test="board-progress"]')).not.toBeNull();

    release();
    await vi.waitFor(() => expect(ops.phase).toBe('idle'), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(flow.dialogOpen).toBe(false);
  });
});
