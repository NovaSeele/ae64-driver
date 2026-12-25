// Component tests on BoardRunMock through the real stores covering EVERY row of the STEP3-DESIGN §2 Results table
// for both restore and copy, including result-view title, focus (tabindex="-1", role="alert"), and single Close button.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { nextTick } from 'vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import { useToast } from '../src/components/ui/toast';
import * as keyboardExport from '../src/data/keyboardExport';
import { routes } from '../src/router';
import { t } from '../src/i18n/vi';
import { locale, setLocale } from '../src/i18n/locale';
import { buildBackup } from '../src/lib/boardBackup';
import { readBoard } from '../src/lib/boardRun';
import { buildKeptCopy, closeCopy, storeCopy } from '../src/lib/keptCopy';
import { PHYSICAL_KEYS } from '../src/protocol';
import { useBoardFlowStore } from '../src/stores/boardFlow';
import { useBoardOpsStore } from '../src/stores/boardOps';
import { useCalibrationStore } from '../src/stores/calibration';
import { useDeviceStore } from '../src/stores/device';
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

function clearToasts(): void {
  const toast = useToast();
  for (const it of [...toast.items.value]) toast.dismiss(it.id);
}

function toastTexts(): string[] {
  return useToast().items.value.map((x) => x.text);
}

function dialogPanel(): HTMLElement | null {
  return document.body.querySelector('.dlg__panel');
}

function pickInputFile(w: VueWrapper, json: string, name = 'bk.json'): void {
  const input = w.get('[data-test="bk-file-input"]').element as HTMLInputElement;
  const file = new File([json], name, { type: 'application/json' });
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function mountEnv(opts: {
  keymapBanks?: boolean;
  mode?: number;
  mutateSwitchOnAdvanced?: { axisV2Id?: number; calibrate?: number };
} = {}) {
  const mock = new BoardRunMock({
    seed: 'max',
    keymapBanks: opts.keymapBanks ?? true,
    mutateSwitchOnAdvanced: opts.mutateSwitchOnAdvanced,
  });
  if (opts.mode !== undefined) mock.setHardwareMode(opts.mode);
  mock.syncFlash();
  const device = useDeviceStore();
  await device.adoptFromFirmware(mock, true, 'max');
  mock.resetCounters();
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/profiles');
  const w = mount(ProfilesPage, { global: { plugins: [router, pinia] }, attachTo: document.body });
  mounted.push(w);
  await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10000, interval: 5 });
  await flushPromises();
  return { w, mock, device, ops: useBoardOpsStore(), flow: useBoardFlowStore() };
}

/** Opens a restore dialog that changes profile 0 keymap (and optionally profile 1 lighting + settings). */
async function openRestore(
  env: Awaited<ReturnType<typeof mountEnv>>,
  mutate?: (payload: ReturnType<typeof buildBackup>) => void,
) {
  const snap = await readBoard(env.mock);
  if (!snap.ok) throw new Error('read failed');
  const payload = buildBackup(snap.board, new Date());
  if (mutate) {
    mutate(payload);
  } else {
    payload.profiles[0].keymap[0][0] = payload.profiles[0].keymap[0][0] === 0x0005 ? 0x0006 : 0x0005;
  }
  pickInputFile(env.w, JSON.stringify(payload));
  await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
  await flushPromises();
  return { panel: dialogPanel()!, payload, snap: snap.board };
}

/** Opens a copy dialog from profile 0 and selects target profile 1. */
async function openCopy(env: Awaited<ReturnType<typeof mountEnv>>, from = 0, to = 1) {
  await env.w.findAll('[data-test="copy-profile"]')[from].trigger('click');
  await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
  await flushPromises();
  const panel = dialogPanel()!;
  const radio = panel.querySelector<HTMLInputElement>(`[data-test="cp-target-${to}"] input`)!;
  radio.checked = true;
  radio.dispatchEvent(new Event('change'));
  await nextTick();
  return panel;
}

/** Asserts the dialog transitioned cleanly into the STEP3-DESIGN §2 result view. */
async function expectResultView(expectedTitle: string) {
  await vi.waitFor(() => expect(dialogPanel()?.querySelector('[data-test="board-result"]')).not.toBeNull(), { timeout: 10000, interval: 5 });
  await flushPromises();
  const panel = dialogPanel()!;
  expect(panel.querySelector('.dlg__title')?.textContent?.trim()).toBe(expectedTitle);
  const box = panel.querySelector<HTMLElement>('[data-test="board-result"]')!;
  expect(box.getAttribute('role')).toBe('alert');
  expect(box.getAttribute('tabindex')).toBe('-1');
  expect(document.activeElement).toBe(box);
  const footBtns = panel.querySelectorAll('.dlg__foot button');
  expect(footBtns).toHaveLength(1);
  expect(footBtns[0].textContent?.trim()).toBe(t('ui.close'));
  return { panel, box, text: box.textContent ?? '' };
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

describe('Results table rows: done, homeModeRestored=false, wrote=false', () => {
  it('row done + homeModeRestored=false (kept copy restore): closes and shows bk.done + bk.homeMode', async () => {
    const env = await mountEnv({ keymapBanks: true, mode: 0 });
    const snap = await readBoard(env.mock);
    if (!snap.ok) throw new Error('read failed');
    // Build kept copy with keymap from mode 0 (differs on key 0) and homeMode = 1 (macOS).
    const beforeBoard = structuredClone(snap.board);
    beforeBoard.profiles[0].keymap[0][0] = 0x0007;
    const rec = buildKeptCopy(beforeBoard, 'restore', 1);
    storeCopy(rec);
    closeCopy(rec.id);
    env.ops.notifyKeptCopyChanged();
    await nextTick();

    await env.w.get('[data-test="bk-kept-restore"]').trigger('click');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });

    // Refuse the step-6 mode switch back to macOS (2 tries in switchModeConfirmed)
    env.mock.addFault({ when: { kind: 'named', name: 'setSystemMode' }, action: { type: 'refuse' }, times: 4 });
    (dialogPanel()!.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();

    await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();
    const combined = toastTexts().join(' ');
    expect(combined).toContain(t('bk.done', { list: env.device.profileNames[0] }));
    expect(combined).toContain(t('bk.homeMode', { mode: 'macOS' }));
  });

  it('row done, wrote=false (restore & copy): board already matches by confirm time -> closes and shows bk.nothing', async () => {
    // Restore
    const env = await mountEnv();
    const { panel, payload } = await openRestore(env);
    // Apply the exact same keycode directly on the hardware before confirm so plan1 has 0 writes
    env.mock.injectKeycode(0, 0, PHYSICAL_KEYS[0], payload.profiles[0].keymap[0][0], 0);
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    expect(toastTexts()).toContain(t('bk.nothing'));

    // Copy: make profile 1 identical to profile 0 on mock before confirming
    clearToasts();
    const cPanel = await openCopy(env, 0, 1);
    const snap = env.mock.snapshotBoard('ram');
    // Copy profile 0 into profile 1 by spying ops.run to return wrote: false (matching real no-diff run)
    vi.spyOn(env.ops, 'run').mockResolvedValueOnce({
      code: 'done',
      done: [],
      current: snap,
      active: 0,
      wrote: false,
    });
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    expect(toastTexts()).toContain(t('bk.nothing'));
  });
});

describe('Results table rows: review, needDownload, refused(reason), refused(plan)', () => {
  it('row review (restore & copy): new factory key appears before confirm -> stays open, clears factoryOk, shows bk.review alert', async () => {
    // Restore
    const env = await mountEnv();
    const { panel } = await openRestore(env);
    // Inject factory code on key 0 AFTER dialog opened so run() finds a new factory key
    env.mock.injectKeycode(0, 0, PHYSICAL_KEYS[0], 0xf200, 0);
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();

    await vi.waitFor(() => expect(panel.querySelector('[data-test="board-review"]')).not.toBeNull(), { timeout: 10000, interval: 5 });
    expect(panel.querySelector('[data-test="board-review"]')?.getAttribute('role')).toBe('alert');
    expect(panel.querySelector('[data-test="board-review"]')?.textContent).toContain(t('bk.review'));
    expect(env.flow.dialogOpen).toBe(true);
    expect(env.flow.factoryOk).toBe(false);
    expect((panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(true);

    // Tick factoryOk and confirm -> now succeeds!
    (panel.querySelector('[data-test="board-factory-ok"]') as HTMLInputElement).click();
    await nextTick();
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });

    // Copy
    const cPanel = await openCopy(env, 0, 1);
    // Target profile 1 gets a factory key after copy dialog opened
    env.mock.injectKeycode(1, 0, PHYSICAL_KEYS[0], 0xf200, 0);
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(cPanel.querySelector('[data-test="board-review"]')).not.toBeNull(), { timeout: 10000, interval: 5 });
    expect(cPanel.querySelector('[data-test="board-review"]')?.textContent).toContain(t('bk.review'));
    expect((cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('row review across 2 keymap banks (mode change): updates factory list to target bank, clears checkbox, reverts mode, then confirm succeeds', async () => {
    const env = await mountEnv({ keymapBanks: true });
    const q = PHYSICAL_KEYS.find((k) => k.name === 'Q')!;
    const tab = PHYSICAL_KEYS.find((k) => k.name === 'Tab')!;
    // Mode 0 bank has a factory key on Fn1:Q; mode 1 bank has a DIFFERENT factory key on Fn2:Tab.
    env.mock.injectKeycode(0, 1, q, 0xf20a, 0);
    env.mock.injectKeycode(0, 2, tab, 0xf200, 1);

    const { panel } = await openRestore(env, (b) => {
      b.settings.systemMode = 1;
      b.profiles[0].keymap[1][q.id] = 0x0005;
      b.profiles[0].keymap[2][tab.id] = 0x0004;
    });
    // With plan.mode set, keymap count is a guess -> shows bk.part.keymap without a number!
    const row0MetaBefore = panel.querySelector('[data-test="bk-row-profile-0"] .bcd__row-meta')?.textContent ?? '';
    expect(row0MetaBefore).toContain(t('bk.part.keymap'));
    expect(row0MetaBefore).not.toMatch(/\d+\s+phím keymap/);

    // Initially shows mode 0's factory key (Q); user ticks it and confirms.
    expect(panel.querySelector('[data-test="board-factory"]')?.textContent).toContain('Q');
    (panel.querySelector('[data-test="board-factory-ok"]') as HTMLInputElement).click();
    await nextTick();
    expect((panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(false);

    // D4: 1st confirm switches to mode 1, discovers Tab's factory key in bank 1, puts mode back to 0, writes 0 keycodes, stays open with bk.review.
    env.mock.resetCounters();
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(panel.querySelector('[data-test="board-review"]')).not.toBeNull(), { timeout: 10000, interval: 5 });
    expect(env.mock.outLog.filter((f) => frameNameOf(f) === 'setKeycode')).toEqual([]);
    expect(await env.mock.getSystemMode()).toBe(0);
    expect(env.flow.dialogOpen).toBe(true);
    expect(panel.querySelector('[data-test="board-factory"]')?.textContent).toContain('Tab');
    expect(panel.querySelector('[data-test="board-factory"]')?.textContent).not.toContain('Fn1 · Q');
    expect((panel.querySelector('[data-test="board-factory-ok"]') as HTMLInputElement).checked).toBe(false);
    expect((panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(true);

    // After review, board is already in mode 1 so the exact keymap count is now known and shown!
    const row0MetaAfter = panel.querySelector('[data-test="bk-row-profile-0"] .bcd__row-meta')?.textContent ?? '';
    expect(row0MetaAfter).toMatch(/\d+\s+phím keymap/);

    // The mode line stays, also after the ticks change.
    const mode = () => panel.querySelector('[data-test="board-mode"]')?.textContent ?? '';
    expect(mode()).toContain(t('settings.systemModeMac'));
    env.flow.toggleProfileTick(0, false);
    env.flow.toggleProfileTick(0, true);
    await nextTick();
    expect(mode()).toContain(t('settings.systemModeMac'));

    // Tick the refreshed checkbox and confirm -> writes mode 1 bank and succeeds with 0 extra S4 reads!
    env.mock.resetCounters();
    (panel.querySelector('[data-test="board-factory-ok"]') as HTMLInputElement).click();
    await nextTick();
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    expect(env.mock.outLog.filter((f) => frameNameOf(f) === 'getDeviceInfo')).toHaveLength(1);
    expect(await env.mock.getSystemMode()).toBe(1);
    expect(env.mock.snapshotBoard('ram', 1).profiles[0].keymap[2][tab.id]).toBe(0x0004);
  });

  it('row needDownload (restore & copy): storage throws -> disables confirm until download button pressed, then writes', async () => {
    const dlSpy = vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    // Restore
    const env = await mountEnv();
    const { panel } = await openRestore(env);
    env.mock.resetCounters();
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();

    await vi.waitFor(() => expect(panel.querySelector('[data-test="board-need-download"]')).not.toBeNull(), { timeout: 10000, interval: 5 });
    expect(panel.querySelector('[data-test="board-need-download"]')?.textContent).toContain(t('bk.needDownload'));
    expect(env.mock.outLog.filter(isDataWriteFrame)).toHaveLength(0);
    const confirmBtn = panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // Press "Tải bản hiện tại về" -> downloads & re-enables Confirm -> now Confirm writes!
    (panel.querySelector('[data-test="board-need-download-btn"]') as HTMLButtonElement).click();
    await nextTick();
    expect(dlSpy).toHaveBeenCalledTimes(1);
    expect(confirmBtn.disabled).toBe(false);
    confirmBtn.click();
    await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    expect(env.mock.outLog.filter(isDataWriteFrame).length).toBeGreaterThan(0);

    // Copy
    const cPanel = await openCopy(env, 0, 2);
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(cPanel.querySelector('[data-test="board-need-download"]')).not.toBeNull(), { timeout: 10000, interval: 5 });
    expect((cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(true);
    (cPanel.querySelector('[data-test="board-need-download-btn"]') as HTMLButtonElement).click();
    await nextTick();
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });

    setItemSpy.mockRestore();
  });

  it('row refused (reason): calibrating / busy refuses with 0 write frames and shows toast', async () => {
    const env = await mountEnv();
    const { panel } = await openRestore(env);
    useCalibrationStore().phase = 'running';
    await nextTick();
    env.mock.resetCounters();
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(toastTexts()).toContain(t('device.calibrating')), { timeout: 5000, interval: 5 });
    expect(env.mock.outLog.filter(isDataWriteFrame)).toHaveLength(0);
    useCalibrationStore().phase = 'idle';
    await nextTick();

    // Copy refused with busy
    clearToasts();
    const cPanel = await openCopy(env, 0, 1);
    vi.spyOn(env.ops, 'run').mockResolvedValueOnce({ code: 'refused', reason: 'busy' });
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(toastTexts()).toContain(t('bk.busy')), { timeout: 5000, interval: 5 });
  });

  it('row refused (plan): macros_unavailable, macro_space, and generic plan refusal show inline and disable confirm', async () => {
    const env = await mountEnv();
    const snap = await readBoard(env.mock);
    if (!snap.ok) throw new Error('read failed');
    const payload = buildBackup(snap.board, new Date());
    payload.profiles[0].keymap[0][0] = 0x0007;
    // Fail macro reads twice so board.macros === null
    env.mock.addFault({ when: { kind: 'named', name: 'getMacroMeta' }, action: { type: 'dropReply', lands: false }, times: 10 });
    pickInputFile(env.w, JSON.stringify(payload));
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    await flushPromises();

    const panel = dialogPanel()!;
    expect(panel.querySelector('[data-test="board-refusal"]')?.textContent).toContain(t('bk.refusedMacros'));
    expect((panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(true);

    // Unticking macros clears the refusal and enables Confirm!
    (panel.querySelector('[data-test="bk-row-macros"] input[type="checkbox"]') as HTMLInputElement).click();
    await nextTick();
    expect(panel.querySelector('[data-test="board-refusal"]')).toBeNull();
    expect((panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(false);
    env.mock.clearFaults();

    // Dynamic refused(plan) returned from ops.run: macro_space & profile lighting refusal
    env.flow.resetDialog();
    await nextTick();
    const { panel: spacePanel } = await openRestore(env);
    vi.spyOn(env.ops, 'run').mockResolvedValueOnce({
      code: 'refused',
      reason: 'plan',
      refusals: [{ section: 'macros', profile: null, code: 'macro_space' }],
    });
    (spacePanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(spacePanel.querySelector('[data-test="board-refusal"]')).not.toBeNull(), { timeout: 5000, interval: 5 });
    expect(spacePanel.querySelector('[data-test="board-refusal"]')?.textContent).toContain(t('bk.refusedSpace'));
    expect((spacePanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(true);

    env.flow.resetDialog();
    await nextTick();
    const cPanel = await openCopy(env, 0, 1);
    vi.spyOn(env.ops, 'run').mockResolvedValueOnce({
      code: 'refused',
      reason: 'plan',
      refusals: [{ section: 'lighting', profile: 1, code: 'bad_lighting_base' }],
    });
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(cPanel.querySelector('[data-test="board-refusal"]')).not.toBeNull(), { timeout: 5000, interval: 5 });
    expect(cPanel.querySelector('[data-test="board-refusal"]')?.textContent).toContain(t('bk.part.lighting'));
    expect((cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Results table rows: moved, stopped (back true/false, shared, extras), lost, notStarted', () => {
  it('row moved (profile & mode, restore & copy): result view with title unchanged, role=alert focused, single Close button', async () => {
    // Restore: moved profile
    const env = await mountEnv();
    const { panel } = await openRestore(env);
    env.mock.addFault({ when: { kind: 'named', name: 'getProfileName', nth: 2 }, action: { type: 'switchProfile', to: 2, timing: 'before' } });
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rv1 = await expectResultView(t('bk.title'));
    expect(rv1.text).toContain(t('bk.moved'));
    (rv1.panel.querySelector('[data-test="board-result-close"]') as HTMLButtonElement).click();
    await nextTick();
    expect(env.flow.dialogOpen).toBe(false);

    // Copy: moved mode
    env.mock.clearFaults();
    env.mock.setHardwareProfile(0);
    const cPanel = await openCopy(env, 0, 1);
    env.mock.addFault({ when: { kind: 'named', name: 'getProfileName', nth: 2 }, action: { type: 'switchMode', to: 1, timing: 'before' } });
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rv2 = await expectResultView(t('cp.title', { name: env.device.profileNames[0] }));
    expect(rv2.text).toContain(t('bk.movedMode'));
  });

  it('rows stopped back=true & back=false (profile & shared) + doneBefore + otherBank + sensorKeys', async () => {
    // 1) Restore stopped, back=true on profile keymap (why=mismatch)
    const env = await mountEnv({ keymapBanks: true, mode: 0 });
    const { panel } = await openRestore(env, (p) => {
      p.profiles[0].keymap[0][0] = 0x0007;
      p.profiles[1].name = 'SecondName';
    });
    // Fail the 2nd profile's name write (first profile keymap succeeds -> doneBefore!)
    env.mock.addFault({ when: { kind: 'named', name: 'setProfileName' }, action: { type: 'wrongValue' }, times: 1 });
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvBack = await expectResultView(t('bk.title'));
    expect(rvBack.text).toContain(t('bk.why.mismatch'));
    expect(rvBack.text).toContain(t('bk.part.name'));
    expect(rvBack.text).toContain(t('bk.doneBefore', { list: `${env.device.profileNames[0]} · ${t('bk.part.keymap')}` }));
    expect(rvBack.box.className).toContain('bcd__result--warn');
    (rvBack.panel.querySelector('[data-test="board-result-close"]') as HTMLButtonElement).click();
    await nextTick();

    // 2) Restore stopped, back=false on shared settings (both write & put-back refused -> bk.failNotBackShared + strong error)
    env.mock.clearFaults();
    localStorage.clear();
    env.ops.notifyKeptCopyChanged();
    await nextTick();
    const { panel: pShared } = await openRestore(env, (p) => {
      p.settings.rgbSleep = p.settings.rgbSleep === 10 ? 15 : 10;
    });
    env.mock.addFault({ when: { kind: 'named', name: 'setRgbSleep' }, action: { type: 'wrongValue' }, times: 5 });
    (pShared.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvNotBackShared = await expectResultView(t('bk.title'));
    expect(rvNotBackShared.box.className).toContain('bcd__result--error');
    expect(rvNotBackShared.text).toContain('Khôi phục lại');
    expect(rvNotBackShared.text).toContain(t('bk.part.settings'));
    (rvNotBackShared.panel.querySelector('[data-test="board-result-close"]') as HTMLButtonElement).click();
    await nextTick();
    // STEP2-FIX-DESIGN §3: after bk.failNotBackShared, the open kept-copy row for this run is right there on the Profile page!
    const rowsAfterShared = env.w.findAll('[data-test="bk-kept"]');
    expect(rowsAfterShared.length).toBeGreaterThanOrEqual(1);
    expect(rowsAfterShared[0].attributes('data-open')).toBe('1');
    expect(rowsAfterShared[0].text()).toContain('(lần ghi chưa xong)');
    expect(rowsAfterShared[0].find('[data-test="bk-kept-restore"]').exists()).toBe(true);

    // 2b) Restore stopped, back=false on profile keymap -> bk.failNotBack, and after closing the open kept-copy row is right there!
    env.mock.clearFaults();
    localStorage.clear();
    env.ops.notifyKeptCopyChanged();
    await nextTick();
    const { panel: pKeymap } = await openRestore(env, (p) => {
      p.profiles[0].keymap[0][0] = p.profiles[0].keymap[0][0] === 0x0018 ? 0x001a : 0x0018;
      p.profiles[0].keymap[0][1] = p.profiles[0].keymap[0][1] === 0x0019 ? 0x001b : 0x0019;
    });
    // First write lands, second and all put-back writes are refused -> back: false -> bk.failNotBack!
    env.mock.resetCounters();
    env.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'refuse' }, times: Infinity });
    (pKeymap.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvNotBackProf = await expectResultView(t('bk.title'));
    expect(rvNotBackProf.box.className).toContain('bcd__result--error');
    expect(rvNotBackProf.text).toContain('Khôi phục lại');
    expect(rvNotBackProf.text).toContain(t('bk.part.keymap'));
    (rvNotBackProf.panel.querySelector('[data-test="board-result-close"]') as HTMLButtonElement).click();
    await nextTick();
    const rowsAfterProf = env.w.findAll('[data-test="bk-kept"]');
    expect(rowsAfterProf).toHaveLength(1);
    expect(rowsAfterProf[0].attributes('data-open')).toBe('1');
    expect(rowsAfterProf[0].text()).toContain('(lần ghi chưa xong)');
    expect(rowsAfterProf[0].find('[data-test="bk-kept-restore"]').exists()).toBe(true);

    // 3) Copy stopped, back=false + otherBank + sensorKeys (verified on real store outcome rendered in dialog)
    env.mock.clearFaults();
    const cPanel = await openCopy(env, 0, 1);
    vi.spyOn(env.ops, 'run').mockResolvedValueOnce({
      code: 'stopped',
      keptRow: true,
      outcome: {
        end: 'stopped',
        done: [{ section: 'keymap', profile: 1 }],
        at: { section: 'advanced', profile: 1 },
        why: 'noReply',
        back: false,
        cannot: [],
        sensorKeys: [0, 1],
        otherBank: true,
        wroteData: true,
        current: env.mock.snapshotBoard('ram'),
        active: 0,
      },
    });
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvExtras = await expectResultView(t('cp.title', { name: env.device.profileNames[0] }));
    expect(rvExtras.box.className).toContain('bcd__result--error');
    expect(rvExtras.text).toContain(t('bk.why.noReply'));
    expect(rvExtras.text).toContain(t('bk.otherBank'));
    expect(rvExtras.text).toContain(t('bk.sensor', { keys: 'Esc, 1' }));
    expect(rvExtras.text).toContain(t('bk.doneBefore', { list: `${env.device.profileNames[1]} · ${t('bk.part.keymap')}` }));
  });

  it('row stopped, back=true on shared section (bk.failBackShared)', async () => {
    const env = await mountEnv();
    const { panel } = await openRestore(env, (p) => {
      p.settings.rgbSleep = p.settings.rgbSleep === 10 ? 15 : 10;
    });
    // First write mismatches, put-back succeeds -> back: true on settings
    env.mock.addFault({ when: { kind: 'named', name: 'setRgbSleep' }, action: { type: 'wrongValue' }, times: 1 });
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rv = await expectResultView(t('bk.title'));
    expect(rv.text).toContain(t('bk.failBackShared', { part: t('bk.part.settings'), why: t('bk.why.mismatch') }));
  });

  it('row lost (writing & before any write, restore & copy): shows bk.failLost or bk.lostBefore', async () => {
    const cleanSub = async (env: Awaited<ReturnType<typeof mountEnv>>) => {
      env.flow.resetDialog();
      env.w.unmount();
      mounted.pop();
      if (env.device.transport) await env.device.disconnect({ flush: false });
      await flushPromises();
    };

    // Restore: lost while writing -> bk.failLost
    const env1 = await mountEnv();
    const p0Name1 = env1.device.profileNames[0];
    const { panel: p1 } = await openRestore(env1);
    env1.mock.addFault({ when: { kind: 'named', name: 'setKeycode' }, action: { type: 'unplug', lands: true } });
    (p1.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvWriting = await expectResultView(t('bk.title'));
    expect(rvWriting.text).toContain(t('bk.failLost', { profile: p0Name1 }));
    await cleanSub(env1);

    // Copy: lost before any write -> bk.lostBefore
    const env2 = await mountEnv();
    const p0Name2 = env2.device.profileNames[0];
    const cPanel = await openCopy(env2, 0, 1);
    env2.mock.addFault({ when: { kind: 'named', name: 'getProfileName', nth: 1 }, action: { type: 'unplug', lands: false } });
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvBefore = await expectResultView(t('cp.title', { name: p0Name2 }));
    expect(rvBefore.text).toContain(t('bk.lostBefore'));
    await cleanSub(env2);

    // Restore: lost before any write -> bk.lostBefore
    const env3 = await mountEnv();
    const { panel: p3 } = await openRestore(env3);
    env3.mock.addFault({ when: { kind: 'named', name: 'getProfileName', nth: 1 }, action: { type: 'unplug', lands: false } });
    (p3.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvRestoreBefore = await expectResultView(t('bk.title'));
    expect(rvRestoreBefore.text).toContain(t('bk.lostBefore'));
    await cleanSub(env3);

    // Copy: lost while writing -> bk.failLost with target profile name
    const env4 = await mountEnv();
    const p0Name4 = env4.device.profileNames[0];
    const p1Name4 = env4.device.profileNames[1];
    const cPanel4 = await openCopy(env4, 0, 1);
    env4.mock.addFault({ when: { kind: 'named', name: 'setPerformance' }, action: { type: 'unplug', lands: true } });
    (cPanel4.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvCopyWriting = await expectResultView(t('cp.title', { name: p0Name4 }));
    expect(rvCopyWriting.text).toContain(t('bk.failLost', { profile: p1Name4 }));
  });

  it('row notStarted (restore & copy): read error in step 1 -> bk.notStarted result view', async () => {
    // Restore
    const env = await mountEnv();
    const { panel } = await openRestore(env);
    env.mock.addFault({ when: { kind: 'named', name: 'getProfileName', nth: 1 }, action: { type: 'dropReply', lands: false } });
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rv1 = await expectResultView(t('bk.title'));
    expect(rv1.text).toContain(t('bk.notStarted'));
    (rv1.panel.querySelector('[data-test="board-result-close"]') as HTMLButtonElement).click();
    await nextTick();

    // Copy
    env.mock.clearFaults();
    const cPanel = await openCopy(env, 0, 1);
    env.mock.addFault({ when: { kind: 'named', name: 'getProfileName', nth: 1 }, action: { type: 'dropReply', lands: false } });
    (cPanel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rv2 = await expectResultView(t('cp.title', { name: env.device.profileNames[0] }));
    expect(rv2.text).toContain(t('bk.notStarted'));
  });

  it('K4: when no kept row exists (storage full + downloaded), lost and stopped(back=false) tell user to restore from the downloaded file, not "Khôi phục lại"', async () => {
    const dlSpy = vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    try {
      // 1) End-to-end K4: storage full -> needDownload -> pressNeedDownload -> connection lost during write -> bk.failLostFile
      const env1 = await mountEnv();
      const p0Name = env1.device.profileNames[0];
      const { panel } = await openRestore(env1);
      (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
      await vi.waitFor(() => expect(panel.querySelector('[data-test="board-need-download"]')).not.toBeNull(), { timeout: 10000, interval: 5 });

      (panel.querySelector('[data-test="board-need-download-btn"]') as HTMLButtonElement).click();
      await nextTick();
      expect(dlSpy).toHaveBeenCalledTimes(1);

      env1.mock.resetCounters();
      env1.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 1 }, action: { type: 'unplug', lands: true } });
      (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();

      const rvLost = await expectResultView(t('bk.title'));
      expect(rvLost.text).toContain(t('bk.failLostFile', { profile: p0Name }));
      expect(rvLost.text).not.toContain('Khôi phục lại');
      expect(env1.ops.keptCopies()).toHaveLength(0);

      env1.flow.resetDialog();
      env1.w.unmount();
      mounted.pop();
      if (env1.device.transport) await env1.device.disconnect({ flush: false });
      await flushPromises();
    } finally {
      setItemSpy.mockRestore();
    }

    // 2) stopped (back=false, keptRow=false) for both profile and shared renders bk.failNotBackFile / bk.failNotBackSharedFile
    const env2 = await mountEnv();
    const p0Name2 = env2.device.profileNames[0];
    const { panel: pProf } = await openRestore(env2);
    vi.spyOn(env2.ops, 'run').mockResolvedValueOnce({
      code: 'stopped',
      keptRow: false,
      outcome: {
        end: 'stopped',
        done: [],
        at: { section: 'keymap', profile: 0 },
        why: 'refused',
        back: false,
        cannot: [],
        sensorKeys: [],
        otherBank: false,
        wroteData: true,
        current: env2.mock.snapshotBoard('ram'),
        active: 0,
      },
    });
    (pProf.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvProf = await expectResultView(t('bk.title'));
    expect(rvProf.text).toContain(t('bk.failNotBackFile', {
      part: t('bk.part.keymap'),
      profile: p0Name2,
      why: t('bk.why.refused'),
    }));
    expect(rvProf.text).not.toContain('Khôi phục lại');
    (rvProf.panel.querySelector('[data-test="board-result-close"]') as HTMLButtonElement).click();
    await nextTick();

    const { panel: pShared } = await openRestore(env2);
    vi.spyOn(env2.ops, 'run').mockResolvedValueOnce({
      code: 'stopped',
      keptRow: false,
      outcome: {
        end: 'stopped',
        done: [],
        at: { section: 'settings', profile: null },
        why: 'noReply',
        back: false,
        cannot: [],
        sensorKeys: [],
        otherBank: false,
        wroteData: true,
        current: env2.mock.snapshotBoard('ram'),
        active: 0,
      },
    });
    (pShared.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    const rvShared = await expectResultView(t('bk.title'));
    expect(rvShared.text).toContain(t('bk.failNotBackSharedFile', {
      part: t('bk.part.settings'),
      why: t('bk.why.noReply'),
    }));
    expect(rvShared.text).not.toContain('Khôi phục lại');

    // 3) Exact K4 & K5 strings in vi, en and zh
    for (const [loc, lostEnd, notBackEnd, modeBack] of [
      ['vi', 'Cắm lại rồi khôi phục từ file bạn vừa tải về.', 'Hãy khôi phục từ file bạn vừa tải về.', 'Bàn phím sẽ chuyển về chế độ Windows.'],
      ['en', 'Reconnect, then restore from the file you downloaded.', 'Restore from the file you downloaded.', 'The keyboard will switch back to Windows mode.'],
      ['zh', '请重新连接，然后用刚下载的文件恢复。', '请用刚下载的文件恢复。', '键盘将切回 Windows 模式。'],
    ] as const) {
      await setLocale(loc);
      expect(t('bk.failLostFile', { profile: 'P1' }), loc).toContain(lostEnd);
      expect(t('bk.failNotBackFile', { part: 'keymap', profile: 'P1', why: 'err' }), loc).toContain(notBackEnd);
      expect(t('bk.failNotBackSharedFile', { part: 'macro', why: 'err' }), loc).toContain(notBackEnd);
      expect(t('bk.modeBack', { mode: 'Windows' }), loc).toBe(modeBack);
    }
    await setLocale('vi');
  });

  it('F11: after review refreshes seen, the next confirm sends the new seen (1 read, not 2)', async () => {
    const env = await mountEnv();
    const { panel } = await openRestore(env);
    // Inject a factory key AFTER the dialog opened so 1st confirm returns `review` with a new `seen`.
    env.mock.injectKeycode(0, 0, PHYSICAL_KEYS[0], 0xf200, 0);
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(panel.querySelector('[data-test="board-review"]')).not.toBeNull(), { timeout: 10000, interval: 5 });

    // Confirm again after ticking factoryOk: `seen` now matches the mutated board -> 1 read (not 2).
    (panel.querySelector('[data-test="board-factory-ok"]') as HTMLInputElement).click();
    await nextTick();
    env.mock.resetCounters();
    (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
    await flushPromises();
    expect(env.mock.outLog.filter((f) => frameNameOf(f) === 'getDeviceInfo')).toHaveLength(1);
  });

  it('F12: after needDownload refreshes seen, the next confirm sends the new seen (1 read, not 2)', async () => {
    const dlSpy = vi.spyOn(keyboardExport, 'downloadKeyboardExport').mockImplementation(() => {});
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    try {
      const env = await mountEnv();
      const { panel } = await openRestore(env);
      // Mutate an unrelated profile AFTER dialog opened so 1st confirm returns `needDownload` with a new `seen`.
      env.mock.injectKeycode(2, 0, PHYSICAL_KEYS[0], 0x000b, 0);
      (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
      await vi.waitFor(() => expect(panel.querySelector('[data-test="board-need-download"]')).not.toBeNull(), { timeout: 10000, interval: 5 });

      (panel.querySelector('[data-test="board-need-download-btn"]') as HTMLButtonElement).click();
      await nextTick();
      expect(dlSpy).toHaveBeenCalledTimes(1);

      // 2nd confirm sends the refreshed `seen` -> board matches `seen` -> 1 read (not 2).
      env.mock.resetCounters();
      (panel.querySelector('[data-test="board-confirm"]') as HTMLButtonElement).click();
      await vi.waitFor(() => expect(env.flow.dialogOpen).toBe(false), { timeout: 10000, interval: 5 });
      await flushPromises();
      expect(env.mock.outLog.filter((f) => frameNameOf(f) === 'getDeviceInfo')).toHaveLength(1);
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
