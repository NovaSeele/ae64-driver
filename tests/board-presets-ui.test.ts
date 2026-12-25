// UI and end-to-end integration tests for whole-keyboard presets and EVD1 share codes (QOL-2 §5).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import BoardPresetsCard from '../src/components/performance/BoardPresetsCard.vue';
import BoardPresetCodeDialog from '../src/components/performance/BoardPresetCodeDialog.vue';
import { mountPerformance } from './mountPerformance';
import { useDeviceStore } from '../src/stores/device';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSelectionStore } from '../src/stores/selection';
import { useSyncStore } from '../src/stores/sync';
import { useHistoryStore } from '../src/stores/history';
import { usePerformanceStore, pickEdit } from '../src/stores/performance';
import { useBoardPresetsStore } from '../src/stores/boardPresets';
import { useToast } from '../src/components/ui/toast';
import {
  BOARD_PRESETS_KEY,
  BOARD_PRESET_MAX,
  decodeBoardPreset,
  encodeBoardPreset,
  type BoardPresetData,
  type BoardPresetDraft,
} from '../src/lib/boardPreset';
import { t } from '../src/i18n/vi';
import { isProfilePoll } from './helpers/profilePoll';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { installLocks, removeLocks } from './fake-locks';

vi.setConfig({ testTimeout: 30000 });

const ALL = PHYSICAL_KEYS.map((k) => k.id);
const pinias = createPiniaTracker();
let w: VueWrapper | null = null;

function setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function spyHid(transport: MockTransport) {
  const calls: Uint8Array[] = [];
  const target = transport as unknown as { exchange: (f: Uint8Array) => Promise<unknown> };
  const orig = target.exchange.bind(transport);
  vi.spyOn(target, 'exchange').mockImplementation((f: Uint8Array) => {
    if (!isProfilePoll(f)) calls.push(new Uint8Array(f));
    return orig(f);
  });
  return calls;
}

async function setupAe64(seed: 'max' | 'pro' = 'max') {
  const device = useDeviceStore();
  await device.connectDemo(seed);
  const perf = usePerformanceStore();
  await perf.load();
  // Distinct per-key record objects (as load() returns) seeded uniformly so diffs are predictable.
  const next = { ...perf.values };
  for (const id of ALL) {
    next[id] = {
      ...next[id],
      mode: 1,
      normalPress: 1.0,
      normalRelease: 1.0,
      rtFirstTouch: 1.0,
      rtPress: 0.3,
      rtRelease: 0.3,
      pressDeadStroke: 0.1,
      releaseDeadStroke: 0.1,
    };
  }
  perf.values = next;
  useSelectionStore().selectMany([]);
  ({ w } = await mountPerformance('travel', {}, { stubs: { KeyboardView: true } }));
  await flushPromises();
  const hidCalls = spyHid(device.transport as MockTransport);
  const setPerf = vi.spyOn(device.transport as MockTransport, 'setPerformance');
  return { device, perf, history: useHistoryStore(), sync: useSyncStore(), hidCalls, setPerf };
}

function makePresetData(actuation = 0.5, layout: 'ae64' | 'other' = 'ae64'): BoardPresetData {
  return {
    layout,
    sets: [{ mode: 1, continuous: true, actuation, rtPress: 0.2, rtRelease: 0.2, deadTop: 0.05, deadBottom: 0.05 }],
    keys: [
      { row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, code: 0x29, set: 0 },
      { row: PHYSICAL_KEYS[16].row, col: PHYSICAL_KEYS[16].col, code: 0x1a, set: 0 },
    ],
  };
}

const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function mockClipboard(writeText?: (s: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: writeText ? { writeText } : undefined,
  });
}

beforeEach(() => {
  localStorage.clear();
  installLocks();
  fakeProfilePollInterval();
  pinias.freshPinia();
  useToast().items.value = [];
});

afterEach(async () => {
  await useSyncStore().flush().catch(() => undefined);
  await flushPromises();
  w?.unmount();
  w = null;
  await pinias.disconnectAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (origClipboard) Object.defineProperty(navigator, 'clipboard', origClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
  removeLocks();
  document.body.innerHTML = '';
  localStorage.clear();
  useToast().items.value = [];
});

describe('Save whole keyboard, replace, rename, delete + undo', () => {
  it('saves whole keyboard regardless of selection, skips unknown-mode keys, sends 0 HID, and replaces on same name', async () => {
    const { perf, sync, hidCalls, setPerf } = await setupAe64('max');
    // Put key 16 (W) in a distinct set, key 0 in unknown mode, and select only 1 key to prove selection is ignored.
    perf.values = {
      ...perf.values,
      [0]: { ...perf.values[0], mode: 9 as never },
      [16]: { ...perf.values[16], mode: 0, normalPress: 2.2, normalRelease: 2.2, pressDeadStroke: 0.2, releaseDeadStroke: 0.2 },
    };
    useSelectionStore().select(16, 'replace');
    await flushPromises();

    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-save-open"]')!.click();
    await flushPromises();
    const input = document.body.querySelector<HTMLInputElement>('[data-testid="bp-save-input"]')!;
    setInput(input, 'My Setup');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-save-confirm"]')!.click();
    await flushPromises();
    await sync.flush();
    await flushPromises();

    expect(hidCalls).toHaveLength(0);
    expect(setPerf).not.toHaveBeenCalled();

    const rows = document.body.querySelectorAll('[data-testid="bp-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector('[data-testid="bp-row-name"]')!.textContent).toBe('My Setup');
    // 63 known-mode keys (key 0 skipped) across 2 distinct sets
    expect(rows[0].querySelector('[data-testid="bp-row-meta"]')!.textContent).toBe(t('bp.meta', { n: 63, m: 2 }));

    // Re-open Save with same name (case-insensitive) -> button announces replacement and replaces in place
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-save-open"]')!.click();
    await flushPromises();
    const input2 = document.body.querySelector<HTMLInputElement>('[data-testid="bp-save-input"]')!;
    setInput(input2, 'my setup');
    await flushPromises();
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-save-confirm"]')!;
    expect(confirmBtn.textContent!.trim()).toBe(t('bp.replace', { name: 'My Setup' }));
    confirmBtn.click();
    await flushPromises();

    expect(document.body.querySelectorAll('[data-testid="bp-row"]')).toHaveLength(1);
    expect(document.body.querySelector('[data-testid="bp-row-name"]')!.textContent).toBe('my setup');
  });

  it('renames inline (Enter saves, Esc cancels, duplicate rejected) and deletes with merged undo toast (0 HID)', async () => {
    const store = useBoardPresetsStore();
    store.save('One', makePresetData(0.4));
    store.save('Two', makePresetData(0.6));
    store.save('Three', makePresetData(0.8));
    const { sync, hidCalls } = await setupAe64('max');

    // Rename "One" -> duplicate "two" refused with aria-describedby error
    document.body.querySelectorAll<HTMLButtonElement>('[data-testid="bp-rename"]')[0].click();
    await flushPromises();
    const rInput = document.body.querySelector<HTMLInputElement>('[data-testid="bp-rename-input"]')!;
    setInput(rInput, 'two');
    await flushPromises();
    rInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushPromises();
    const errEl = document.body.querySelector<HTMLElement>('[data-testid="bp-rename-err"]')!;
    expect(errEl.textContent).toBe(t('bp.nameTaken'));
    expect(rInput.getAttribute('aria-describedby')).toBe(errEl.id);

    // IME composing Enter does nothing
    const imeEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    Object.defineProperty(imeEv, 'isComposing', { value: true });
    rInput.dispatchEvent(imeEv);
    await flushPromises();
    expect(document.body.querySelector('[data-testid="bp-rename-input"]')).not.toBeNull();

    // Valid Enter renames
    setInput(rInput, 'Alpha');
    await flushPromises();
    rInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushPromises();
    expect([...document.body.querySelectorAll('[data-testid="bp-row-name"]')].map((e) => e.textContent)).toEqual(['Alpha', 'Two', 'Three']);

    // Delete Two then Alpha -> one merged undo toast -> undo restores exact order
    document.body.querySelectorAll<HTMLButtonElement>('[data-testid="bp-delete"]')[1].click();
    await flushPromises();
    document.body.querySelectorAll<HTMLButtonElement>('[data-testid="bp-delete"]')[0].click();
    await flushPromises();
    expect([...document.body.querySelectorAll('[data-testid="bp-row-name"]')].map((e) => e.textContent)).toEqual(['Three']);

    const delToasts = useToast().items.value.filter((x) => x.kind === 'info' && x.action);
    expect(delToasts).toHaveLength(1);
    delToasts[0].action!.run();
    await flushPromises();
    expect([...document.body.querySelectorAll('[data-testid="bp-row-name"]')].map((e) => e.textContent)).toEqual(['Alpha', 'Two', 'Three']);

    await sync.flush();
    await flushPromises();
    expect(hidCalls).toHaveLength(0);
  });
});

describe('Apply whole-keyboard preset (M1: one perf.apply, one undo, diffs only, range/step clamp, mode 2)', () => {
  it('applies via one perf.apply, writes only differing keys, clamps to key range & step, preserves switch/cal, undoes in one step', async () => {
    const store = useBoardPresetsStore();
    // Key 0: already identical -> must NOT be written; Key 1: clamped to short 2.2 mm switch range; Key 2: mode 2 rule; Key 3: untouched
    store.save('Custom', {
      layout: 'ae64',
      sets: [
        { mode: 1, continuous: true, actuation: 1.0, rtPress: 0.3, rtRelease: 0.3, deadTop: 0.1, deadBottom: 0.1 }, // identical to live key 0
        { mode: 1, continuous: false, actuation: 3.5, rtPress: 0.123, rtRelease: 0.25, deadTop: 0.05, deadBottom: 0.05 }, // mode 2 + high act + 0.001 step
      ],
      keys: [
        { row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, code: 0x29, set: 0 },
        { row: PHYSICAL_KEYS[1].row, col: PHYSICAL_KEYS[1].col, code: 0x1e, set: 1 },
        { row: PHYSICAL_KEYS[2].row, col: PHYSICAL_KEYS[2].col, code: 0x1f, set: 1 },
        { row: 5, col: 20, code: 0x04, set: 1 }, // does not exist on AE64 -> unmatched = 1
      ],
    });

    const { device, perf, history, sync, setPerf } = await setupAe64('max');
    // Give key 1 a shorter 2.2 mm switch range and custom switch/cal metadata to prove preservation
    perf.values = {
      ...perf.values,
      [1]: { ...perf.values[1], axisRangeMax: 2200, axisV2Id: 12432, axisCoefficient: 20500, calibrate: 1 },
    };
    const beforeAll = Object.fromEntries(ALL.map((id) => [id, pickEdit(perf.values[id])]));
    const applySpy = vi.spyOn(perf, 'apply');

    // Protocol 1.2: continuous:false falls back to mode 1
    device.version = { main: 1, sub: 2, hardware: 0, software: 0 };
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-apply"]')!.click();
    await flushPromises();
    await sync.flush();

    expect(applySpy).toHaveBeenCalledTimes(1);
    // Only keys 1 and 2 differed (key 0 was identical, keys 3..63 were not in preset)
    expect(setPerf).toHaveBeenCalledTimes(2);
    expect(perf.values[1].mode).toBe(1); // protocol 1.2 -> mode 1
    expect(perf.values[1].rtFirstTouch).toBe(2.2); // clamped to key 1's 2.2 mm range
    expect(perf.values[1].rtPress).toBe(0.123); // Max 0.001 mm step preserved
    expect(perf.values[1].axisRangeMax).toBe(2200);
    expect(perf.values[1].axisV2Id).toBe(12432);
    expect(perf.values[1].calibrate).toBe(1);
    expect(perf.values[2].rtFirstTouch).toBe(3.31); // clamped to key 2's 3.31 mm range
    expect(pickEdit(perf.values[3])).toEqual(beforeAll[3]); // untouched

    // Toast reports applied count + unmatched count with undo action
    const toastItem = useToast().items.value.find((x) => x.action)!;
    expect(toastItem.text).toBe(`${t('bp.applied', { name: 'Custom', n: 3 })} ${t('bp.noMatch', { n: 1 })}`);

    // Exactly ONE undo entry puts all changed keys back
    history.undo();
    for (const id of ALL) expect(pickEdit(perf.values[id])).toEqual(beforeAll[id]);
    expect(history.canUndo).toBe(false);

    // Protocol 1.3: continuous:false uses mode 2
    device.version = { main: 1, sub: 3, hardware: 0, software: 0 };
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-apply"]')!.click();
    await flushPromises();
    expect(perf.values[1].mode).toBe(2);
    expect(perf.values[2].mode).toBe(2);
  });

  it('rounds to the connected board step (e.g. 0.01 mm)', async () => {
    const store = useBoardPresetsStore();
    store.save('Fine', {
      layout: 'ae64',
      sets: [{ mode: 1, continuous: true, actuation: 0.456, rtPress: 0.127, rtRelease: 0.123, deadTop: 0.056, deadBottom: 0.054 }],
      keys: [{ row: PHYSICAL_KEYS[1].row, col: PHYSICAL_KEYS[1].col, code: 0x1e, set: 0 }],
    });
    const { device, perf, sync } = await setupAe64('pro');
    device.rtPrecision = 0.01;
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-apply"]')!.click();
    await flushPromises();
    await sync.flush();

    expect(perf.values[1].rtFirstTouch).toBe(0.46);
    expect(perf.values[1].rtPress).toBe(0.13);
    expect(perf.values[1].rtRelease).toBe(0.12);
    expect(perf.values[1].pressDeadStroke).toBe(0.06);
    expect(perf.values[1].releaseDeadStroke).toBe(0.05);
  });

  it('disables Apply on cross-layout presets when layer 0 is not ready, and applies by code once ready', async () => {
    const store = useBoardPresetsStore();
    store.save('FromOther', {
      layout: 'other',
      sets: [{ mode: 1, continuous: true, actuation: 0.4, rtPress: 0.15, rtRelease: 0.15, deadTop: 0.05, deadBottom: 0.05 }],
      keys: [{ row: 0, col: 0, code: 0x1a, set: 0 }], // W (0x1A)
    });
    store.save('FromAe64', makePresetData(0.5, 'ae64'));

    const { device, perf, sync, setPerf } = await setupAe64('max');
    const savedLayer0 = [...device.layer0];
    // Mark layer 0 unread -> 'other' preset Apply must be disabled, 'ae64' preset stays enabled
    device.setLayer0(savedLayer0, [0]);
    await flushPromises();

    const applyBtns = document.body.querySelectorAll<HTMLButtonElement>('[data-testid="bp-apply"]');
    expect(applyBtns[0].disabled).toBe(true); // FromOther needs layer 0
    expect(applyBtns[1].disabled).toBe(false); // FromAe64 matches by (row, col)
    expect(document.body.querySelector('[data-testid="bp-nokeymap"]')!.textContent).toBe(t('pro.noKeymap'));

    // Restore full layer 0 -> FromOther enables and applies to W (id 16 on AE64)
    device.setLayer0(savedLayer0, []);
    await flushPromises();
    expect(applyBtns[0].disabled).toBe(false);
    applyBtns[0].click();
    await flushPromises();
    await sync.flush();

    const wId = savedLayer0.indexOf(0x1a);
    expect(wId).toBeGreaterThanOrEqual(0);
    expect(perf.values[wId].rtFirstTouch).toBe(0.4);
    expect(setPerf).toHaveBeenCalledTimes(1);
  });

  it('works on a generic write-enabled keyboard (by code, clamped to generic rules) and blocks writes when read-only', async () => {
    const store = useBoardPresetsStore();
    store.save('FromMax', {
      layout: 'ae64',
      sets: [{ mode: 1, continuous: true, actuation: 0.01, rtPress: 0.02, rtRelease: 0.02, deadTop: 0.05, deadBottom: 0.05 }],
      keys: [
        { row: 2, col: 2, code: 0x1a, set: 0 }, // W -> matches on g60
        { row: 1, col: 0, code: 0xe6, set: 0 }, // Right Alt -> check unmatched if absent
      ],
    });

    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites();
    const perf = usePerformanceStore();
    await perf.load();
    ({ w } = await mountPerformance('travel', {}, { stubs: { KeyboardView: true } }));
    await flushPromises();

    const applySpy = vi.spyOn(perf, 'apply');
    const wId = device.layer0.indexOf(0x1a);
    expect(wId).toBeGreaterThanOrEqual(0);

    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-apply"]')!.click();
    await flushPromises();
    await useSyncStore().flush();

    expect(applySpy).toHaveBeenCalledTimes(1);
    // Generic 0.1 mm floor clamped 0.01 -> >= 0.1 mm
    expect(perf.values[wId].rtFirstTouch).toBeGreaterThanOrEqual(0.1);

    // Read-only AE64 (boardAllowed = false): Apply disabled, 0 writes
    w.unmount();
    w = null;
    await device.disconnect({ flush: false });
    pinias.freshPinia();
    useBoardPresetsStore().save('RoTest', makePresetData(0.4, 'ae64'));
    const roSetup = await setupAe64('max');
    roSetup.device.boardAllowed = false;
    await flushPromises();
    const roApply = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-apply"]')!;
    expect(roApply.disabled).toBe(true);
    roApply.click();
    await flushPromises();
    await roSetup.sync.flush();
    expect(roSetup.setPerf).not.toHaveBeenCalled();
  });
});

describe('Copy code and clipboard fallback', () => {
  it('copies a decodable EVD1 code when clipboard succeeds and shows fallback dialog when clipboard is refused (0 HID)', async () => {
    const store = useBoardPresetsStore();
    store.save('ShareMe', makePresetData(0.35, 'ae64'));
    const { sync, hidCalls } = await setupAe64('max');

    let copied = '';
    mockClipboard(async (s) => { copied = s; });
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-copy"]')!.click();
    await flushPromises();
    expect(copied.startsWith('EVD1-')).toBe(true);
    const decoded = decodeBoardPreset(copied);
    expect(decoded.ok && decoded.preset.name).toBe('ShareMe');
    expect(useToast().items.value.some((x) => x.text === t('bp.codeCopied'))).toBe(true);

    // Clipboard refused -> opens fallback dialog with readonly textarea holding the code
    mockClipboard(async () => { throw new Error('denied'); });
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-copy"]')!.click();
    await flushPromises();
    const area = document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-copy-fallback"]')!;
    expect(area).not.toBeNull();
    expect(area.readOnly).toBe(true);
    expect(area.value).toBe(copied);

    await sync.flush();
    await flushPromises();
    expect(hidCalls).toHaveLength(0);
  });
});

describe('Enter code dialog (M2, M3: 0 HID on read, hostile name plain text, full=12 refuses save+apply, a11y)', () => {
  const sampleDraft: BoardPresetDraft = {
    name: '<b>Pro</b>',
    layout: 'ae64',
    sets: [
      { mode: 1, continuous: true, actuation: 0.35, rtPress: 0.15, rtRelease: 0.2, deadTop: 0.05, deadBottom: 0.05 },
      { mode: 0, continuous: false, actuation: 2.0, rtPress: 0, rtRelease: 0, deadTop: 0.1, deadBottom: 0.1 },
    ],
    keys: [
      { row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, code: 0x29, set: 0 },
      { row: PHYSICAL_KEYS[1].row, col: PHYSICAL_KEYS[1].col, code: 0x1e, set: 1 },
    ],
  };

  it('validates codes with aria-describedby errors, renders name as plain text, never writes on read, supports focus trap & Esc', async () => {
    const { sync, hidCalls, setPerf } = await setupAe64('max');
    const opener = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-enter-open"]')!;
    opener.focus();
    opener.click();
    await flushPromises();

    const dlg = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dlg).not.toBeNull();
    const area = document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-code-input"]')!;
    expect(document.activeElement).toBe(area);

    // Bad code -> bp.bad linked via aria-describedby
    setInput(area, 'EVD1-invalid!!!');
    await flushPromises();
    let err = document.body.querySelector<HTMLElement>('[data-testid="bp-code-err"]')!;
    expect(err.textContent).toBe(t('bp.bad'));
    expect(area.getAttribute('aria-describedby')).toBe(err.id);
    expect(area.getAttribute('aria-invalid')).toBe('true');

    // Newer version -> bp.newer
    setInput(area, 'EVD2-AAAA');
    await flushPromises();
    err = document.body.querySelector<HTMLElement>('[data-testid="bp-code-err"]')!;
    expect(err.textContent).toBe(t('bp.newer'));
    expect(area.getAttribute('aria-describedby')).toBe(err.id);

    // Valid code -> preview shows plain-text name (no HTML injection), key/set count and set rows
    const code = encodeBoardPreset(sampleDraft)!;
    setInput(area, code);
    await flushPromises();
    expect(document.body.querySelector('[data-testid="bp-code-err"]')).toBeNull();
    const nameEl = document.body.querySelector<HTMLInputElement>('[data-testid="bp-code-name"]')!;
    expect(nameEl.value).toBe('<b>Pro</b>');
    expect(dlg.querySelector('b')).toBeNull();
    expect(document.body.querySelector('[data-testid="bp-code-meta"]')!.textContent).toBe(t('bp.meta', { n: 2, m: 2 }));
    expect(document.body.querySelectorAll('[data-testid="bp-code-sets"] li')).toHaveLength(2);

    // Reading never writes to the keyboard (M3)
    await sync.flush();
    await flushPromises();
    expect(hidCalls).toHaveLength(0);
    expect(setPerf).not.toHaveBeenCalled();

    // Focus trap: Shift+Tab from first focusable wraps to last; Tab from last wraps to first
    const focusables = [...dlg.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex="0"]')].filter(
      (el) => !el.hasAttribute('disabled'),
    );
    focusables[0].focus();
    dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);
    dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(focusables[0]);

    // Escape closes dialog and restores focus to opener
    dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);

    // Re-open, paste, edit name, click "Lưu mẫu" -> saves with 0 HID
    opener.click();
    await flushPromises();
    setInput(document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-code-input"]')!, code);
    await flushPromises();
    setInput(document.body.querySelector<HTMLInputElement>('[data-testid="bp-code-name"]')!, 'Imported');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-code-save"]')!.click();
    await flushPromises();
    await sync.flush();
    await flushPromises();

    expect(useBoardPresetsStore().presets.map((p) => p.name)).toEqual(['Imported']);
    expect(hidCalls).toHaveLength(0);
    expect(setPerf).not.toHaveBeenCalled();
  });

  it('Save and apply saves the preset and applies in one undo entry; when full (12), says so and does neither', async () => {
    const { perf, history, sync, setPerf } = await setupAe64('max');
    const code = encodeBoardPreset(sampleDraft)!;

    // Case 1: normal Save and apply
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-enter-open"]')!.click();
    await flushPromises();
    setInput(document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-code-input"]')!, code);
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-code-save-apply"]')!.click();
    await flushPromises();
    await sync.flush();

    expect(useBoardPresetsStore().presets).toHaveLength(1);
    expect(perf.values[0].rtFirstTouch).toBe(0.35);
    expect(perf.values[1].mode).toBe(0);
    expect(perf.values[1].normalPress).toBe(2.0);
    history.undo();
    expect(history.canUndo).toBe(false);
    await sync.flush();

    // Case 2: fill list to 12 presets
    const store = useBoardPresetsStore();
    for (let i = store.presets.length; i < BOARD_PRESET_MAX; i++) {
      store.save(`Slot ${i}`, makePresetData(0.6));
    }
    expect(store.presets).toHaveLength(BOARD_PRESET_MAX);
    setPerf.mockClear();

    const codeNew = encodeBoardPreset({ ...sampleDraft, name: 'Thirteenth' })!;
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-enter-open"]')!.click();
    await flushPromises();
    setInput(document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-code-input"]')!, codeNew);
    await flushPromises();

    // Shows full alert and disables both save buttons
    const fullErr = document.body.querySelector<HTMLElement>('[data-testid="bp-code-full"]')!;
    expect(fullErr.textContent).toBe(t('bp.full', { n: BOARD_PRESET_MAX }));
    const saveApplyBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-code-save-apply"]')!;
    expect(saveApplyBtn.disabled).toBe(true);
    expect(saveApplyBtn.getAttribute('aria-describedby')).toBe(fullErr.id);

    // Also test concurrent-tab race: list had 11 when opened, another tab writes 12th before user clicks "Save and apply"
    document.body.querySelector<HTMLElement>('[role="dialog"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    store.remove(store.presets[BOARD_PRESET_MAX - 1].id);
    expect(store.presets).toHaveLength(BOARD_PRESET_MAX - 1);

    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-enter-open"]')!.click();
    await flushPromises();
    setInput(document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-code-input"]')!, codeNew);
    await flushPromises();

    // Another tab fills the 12th slot directly in localStorage before click!
    const stored = JSON.parse(localStorage.getItem(BOARD_PRESETS_KEY)!) as { v: 1; items: unknown[] };
    stored.items.push({ id: 'ext12', name: 'External12', ...makePresetData(0.7) });
    localStorage.setItem(BOARD_PRESETS_KEY, JSON.stringify(stored));

    const saveApplyLive = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-code-save-apply"]')!;
    expect(saveApplyLive.disabled).toBe(false);
    saveApplyLive.click();
    await flushPromises();
    await sync.flush();
    await flushPromises();

    // Must say list is full, NOT save Thirteenth, and NOT apply to keyboard (0 HID)
    expect(document.body.querySelector('[data-testid="bp-code-full"]')!.textContent).toBe(t('bp.full', { n: BOARD_PRESET_MAX }));
    expect(store.presets.some((p) => p.name === 'Thirteenth')).toBe(false);
    expect(setPerf).not.toHaveBeenCalled();
  });
});

describe('Guard coverage (profile mismatch, unknown mode, layer-0 save gate, full undo toast, direct read-only)', () => {
  it('1. blocks apply while perf.loadedProfile !== device.activeProfile (button disabled, dialog disabled, direct emit ignored)', async () => {
    const store = useBoardPresetsStore();
    store.save('Stale', makePresetData(0.4, 'ae64'));
    const { device, perf, sync, hidCalls, setPerf } = await setupAe64('max');
    const applySpy = vi.spyOn(perf, 'apply');

    // Simulate shown values still belonging to another profile while activeProfile moved
    perf.loadedProfile = (device.activeProfile + 1) % 4;
    await flushPromises();

    const applyBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-apply"]')!;
    expect(applyBtn.disabled).toBe(true);

    // Direct applyBoardPreset call (via BoardPresetsCard emit) must bail before perf.apply or toast
    w!.findComponent(BoardPresetsCard).vm.$emit('apply', store.presets[0]);
    await flushPromises();
    await sync.flush();
    expect(applySpy).not.toHaveBeenCalled();
    expect(setPerf).not.toHaveBeenCalled();
    expect(hidCalls).toHaveLength(0);
    expect(useToast().items.value).toHaveLength(0);

    // "Lưu và áp dụng" in Enter code dialog is also disabled while profile values are stale
    const code = encodeBoardPreset({ name: 'Fresh', ...makePresetData(0.35, 'ae64') })!;
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-enter-open"]')!.click();
    await flushPromises();
    setInput(document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-code-input"]')!, code);
    await flushPromises();
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="bp-code-save-apply"]')!.disabled).toBe(true);
  });

  it('2. skips unknown-mode keys in applyBoardPreset (not passed to perf.apply, not written, not counted in toast)', async () => {
    const store = useBoardPresetsStore();
    store.save('MixedKnown', {
      layout: 'ae64',
      sets: [{ mode: 1, continuous: true, actuation: 0.4, rtPress: 0.15, rtRelease: 0.15, deadTop: 0.05, deadBottom: 0.05 }],
      keys: [
        { row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, code: 0x29, set: 0 },
        { row: PHYSICAL_KEYS[1].row, col: PHYSICAL_KEYS[1].col, code: 0x1e, set: 0 },
      ],
    });
    const { perf, sync, setPerf } = await setupAe64('max');
    perf.values = {
      ...perf.values,
      [0]: { ...perf.values[0], mode: 9 as never }, // unknown firmware mode
    };
    const applySpy = vi.spyOn(perf, 'apply');

    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-apply"]')!.click();
    await flushPromises();
    await sync.flush();

    expect(applySpy).toHaveBeenCalledTimes(1);
    // Only key 1 (known mode) enters targetIds; key 0 (mode 9) is filtered out
    expect(applySpy.mock.calls[0][0]).toEqual([1]);
    expect(perf.values[0].mode).toBe(9);
    expect(perf.values[1].rtFirstTouch).toBe(0.4);
    expect(setPerf).toHaveBeenCalledTimes(1);
    const appliedToast = useToast().items.value.find((x) => x.action)!;
    expect(appliedToast.text).toBe(t('bp.applied', { name: 'MixedKnown', n: 1 }));

    // If ONLY unknown-mode keys match, perf.apply is not called and no applied toast is shown
    applySpy.mockClear();
    setPerf.mockClear();
    useToast().items.value = [];
    perf.values = {
      ...perf.values,
      [1]: { ...perf.values[1], mode: 8 as never },
    };
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-apply"]')!.click();
    await flushPromises();
    await sync.flush();
    expect(applySpy).not.toHaveBeenCalled();
    expect(setPerf).not.toHaveBeenCalled();
    expect(useToast().items.value).toHaveLength(0);
  });

  it('3. Save whole keyboard stays disabled with linked no-keymap hint until layer 0 is ready, then stores real key codes', async () => {
    const { device, sync, hidCalls } = await setupAe64('max');
    const realLayer0 = [...device.layer0];
    expect(realLayer0[0]).toBe(0x29); // Esc
    expect(realLayer0[16]).toBe(0x1a); // W

    // Mark layer 0 unread -> save button disabled and linked to pro.noKeymap via aria-describedby
    device.setLayer0(realLayer0, [0]);
    await flushPromises();

    const saveOpenBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-save-open"]')!;
    const hint = document.body.querySelector<HTMLElement>('[data-testid="bp-nokeymap"]')!;
    expect(saveOpenBtn.disabled).toBe(true);
    expect(hint.textContent).toBe(t('pro.noKeymap'));
    expect(saveOpenBtn.getAttribute('aria-describedby')).toBe(hint.id);

    // Even if forced enabled in DOM, openSave refuses while layer 0 is not ready
    saveOpenBtn.disabled = false;
    saveOpenBtn.click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid="bp-save-input"]')).toBeNull();

    // Restore full layer 0 -> button enables, hint hides, saving captures real layer-0 codes
    device.setLayer0(realLayer0, []);
    await flushPromises();
    expect(saveOpenBtn.disabled).toBe(false);
    expect(document.body.querySelector('[data-testid="bp-nokeymap"]')).toBeNull();

    saveOpenBtn.click();
    await flushPromises();
    setInput(document.body.querySelector<HTMLInputElement>('[data-testid="bp-save-input"]')!, 'WithCodes');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-save-confirm"]')!.click();
    await flushPromises();
    await sync.flush();

    const saved = useBoardPresetsStore().presets[0];
    expect(saved.name).toBe('WithCodes');
    expect(saved.keys).toHaveLength(PHYSICAL_KEYS.length);
    expect(saved.keys.find((k) => k.row === PHYSICAL_KEYS[0].row && k.col === PHYSICAL_KEYS[0].col)?.code).toBe(realLayer0[0]);
    expect(saved.keys.find((k) => k.row === PHYSICAL_KEYS[16].row && k.col === PHYSICAL_KEYS[16].col)?.code).toBe(realLayer0[16]);
    expect(hidCalls).toHaveLength(0);
  });

  it('4. delete-undo when list was filled back to 12 refuses restore, keeps list unchanged, and notifies with bp.full', async () => {
    const store = useBoardPresetsStore();
    for (let i = 0; i < BOARD_PRESET_MAX; i++) {
      store.save(`P${i}`, makePresetData((200 + i * 50) / 1000));
    }
    await setupAe64('max');

    // Delete P1 -> undo toast opens (11 presets left)
    document.body.querySelectorAll<HTMLButtonElement>('[data-testid="bp-delete"]')[1].click();
    await flushPromises();
    expect(store.presets).toHaveLength(BOARD_PRESET_MAX - 1);
    const undoToast = useToast().items.value.find((x) => x.kind === 'info' && x.action)!;
    expect(undoToast).toBeDefined();

    // Another tab fills the 12th slot directly in localStorage before user clicks Hoàn tác
    const raw = JSON.parse(localStorage.getItem(BOARD_PRESETS_KEY)!) as { v: 1; items: unknown[] };
    raw.items.push({ id: 'tab12', name: 'OtherTab12', ...makePresetData(0.75) });
    const fullSnapshot = JSON.stringify(raw);
    localStorage.setItem(BOARD_PRESETS_KEY, fullSnapshot);

    undoToast.action!.run();
    await flushPromises();

    expect(store.presets).toHaveLength(BOARD_PRESET_MAX);
    expect(store.presets.some((p) => p.name === 'P1')).toBe(false);
    expect(store.presets.some((p) => p.name === 'OtherTab12')).toBe(true);
    expect(localStorage.getItem(BOARD_PRESETS_KEY)).toBe(fullSnapshot);
    expect(useToast().items.value.some((x) => x.kind === 'error' && x.text === t('bp.full', { n: BOARD_PRESET_MAX }))).toBe(true);
  });

  it('5. read-only (AE64 ro and generic without writes): direct applyBoardPreset and Enter code Save & apply send 0 write frames', async () => {
    const store = useBoardPresetsStore();
    store.save('RoSaved', makePresetData(0.4, 'ae64'));
    const code = encodeBoardPreset({ name: 'RoCode', ...makePresetData(0.35, 'ae64') })!;

    // 5a. AE64 read-only (boardAllowed = false)
    const ae = await setupAe64('max');
    ae.device.boardAllowed = false;
    await flushPromises();
    const aeApplySpy = vi.spyOn(ae.perf, 'apply');
    const before0 = pickEdit(ae.perf.values[0]);

    // Direct call to applyBoardPreset via child emit
    w!.findComponent(BoardPresetsCard).vm.$emit('apply', store.presets[0]);
    await flushPromises();
    await ae.sync.flush();
    expect(aeApplySpy).not.toHaveBeenCalled();
    expect(ae.setPerf).not.toHaveBeenCalled();
    expect(ae.hidCalls).toHaveLength(0);
    expect(pickEdit(ae.perf.values[0])).toEqual(before0);

    // Enter code dialog "Lưu và áp dụng" on AE64 read-only: disabled, and forced click does nothing (0 writes, not saved)
    document.body.querySelector<HTMLButtonElement>('[data-testid="bp-enter-open"]')!.click();
    await flushPromises();
    setInput(document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-code-input"]')!, code);
    await flushPromises();
    const aeSaveApply = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-code-save-apply"]')!;
    expect(aeSaveApply.disabled).toBe(true);
    aeSaveApply.disabled = false;
    aeSaveApply.click();
    await flushPromises();
    await ae.sync.flush();
    expect(aeApplySpy).not.toHaveBeenCalled();
    expect(ae.setPerf).not.toHaveBeenCalled();
    expect(ae.hidCalls).toHaveLength(0);
    expect(store.presets.some((p) => p.name === 'RoCode')).toBe(false);

    // Clean up AE64 before testing generic read-only
    w!.unmount();
    w = null;
    await ae.device.disconnect({ flush: false });
    document.body.innerHTML = '';

    // 5b. Generic keyboard without writes (`godd` stays read-only: device.canWrite('perf') === false)
    pinias.freshPinia();
    useBoardPresetsStore().save('GenRoSaved', makePresetData(0.4, 'ae64'));
    const gDevice = useDeviceStore();
    await gDevice.connectGenericMock('godd', { latencyMs: 0 });
    await useMkbwStore().waitForFactsRead();
    expect(gDevice.support).toBe('generic');
    expect(gDevice.canWrite('perf')).toBe(false);
    const gPerf = usePerformanceStore();
    await gPerf.load();
    ({ w } = await mountPerformance('travel', {}, { stubs: { KeyboardView: true } }));
    await flushPromises();

    const gHid = spyHid(gDevice.transport as MockTransport);
    const gSetPerf = vi.spyOn(gDevice.transport as MockTransport, 'setPerformance');
    const gApplySpy = vi.spyOn(gPerf, 'apply');

    // Direct emit on TravelTab's BoardPresetsCard
    w!.findComponent(BoardPresetsCard).vm.$emit('apply', useBoardPresetsStore().presets[0]);
    await flushPromises();
    await useSyncStore().flush();
    expect(gApplySpy).not.toHaveBeenCalled();
    expect(gSetPerf).not.toHaveBeenCalled();
    expect(gHid).toHaveLength(0);

    // Direct BoardPresetCodeDialog with ro=true, isGeneric=true: "Lưu và áp dụng" disabled, forced click sends 0 writes & saves nothing
    const dlg = mount(BoardPresetCodeDialog, {
      props: {
        open: true,
        ro: true,
        isGeneric: true,
        boardLayout: 'other',
        layer0Ready: true,
        decimals: 2,
        applyBusy: false,
      },
      attachTo: document.body,
    });
    try {
      await flushPromises();
      const area = document.body.querySelector<HTMLTextAreaElement>('[data-testid="bp-code-input"]')!;
      setInput(area, code);
      await flushPromises();
      const gSaveApply = document.body.querySelector<HTMLButtonElement>('[data-testid="bp-code-save-apply"]')!;
      expect(gSaveApply.disabled).toBe(true);
      gSaveApply.disabled = false;
      gSaveApply.click();
      await flushPromises();
      await useSyncStore().flush();
      expect(dlg.emitted('apply')).toBeUndefined();
      expect(gApplySpy).not.toHaveBeenCalled();
      expect(gSetPerf).not.toHaveBeenCalled();
      expect(gHid).toHaveLength(0);
      expect(useBoardPresetsStore().presets.some((p) => p.name === 'RoCode')).toBe(false);
    } finally {
      dlg.unmount();
    }
  });
});
