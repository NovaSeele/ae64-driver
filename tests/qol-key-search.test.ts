// QOL-1 items 7d (Enter in key search: keySearch, KeyPicker, OutputPicker) and 5a (KeyPicker macroNames prop).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { isSearchEnter, searchKeyEntries } from '../src/components/ui/keySearch';
import KeyPicker from '../src/components/ui/KeyPicker.vue';
import OutputPicker from '../src/components/advanced/OutputPicker.vue';
import KeymapPage from '../src/pages/KeymapPage.vue';
import { MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import { useDeviceStore } from '../src/stores/device';
import { useKeymapStore } from '../src/stores/keymap';
import { useMacroNamesStore } from '../src/stores/macroNames';
import { useSelectionStore } from '../src/stores/selection';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30_000 });

class StubResizeObserver {
  constructor(private cb?: (e: unknown[]) => void) {}
  observe() { this.cb?.([{ contentRect: { width: 1100 } }]); }
  unobserve() {}
  disconnect() {}
}

class FastMockTransport extends MockTransport {
  protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
    return Promise.resolve(this.handle(Array.from(frame)));
  }
}

const pinias = createPiniaTracker();
let activeWrapper: VueWrapper | null = null;

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('until: timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function dispatchEnter(el: HTMLElement, opts: { isComposing?: boolean; keyCode?: number; repeat?: boolean } = {}): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    isComposing: opts.isComposing ?? false,
    repeat: opts.repeat ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  el.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  localStorage.clear();
  pinias.freshPinia();
  setLocale('vi');
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  fakeProfilePollInterval();
});

afterEach(async () => {
  activeWrapper?.unmount();
  activeWrapper = null;
  document.body.innerHTML = '';
  await pinias.disconnectAll();
  await flushPromises();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ----------------------------------------------------------------- 1. Pure keySearch helper

describe('7d. Pure keySearch ordering and IME Enter guard', () => {
  it('orders exact label (case-insensitive), then label starts with, then rest in original order', () => {
    const items = [
      { code: 0x01, label: 'Esc', long: 'Escape F1' },
      { code: 0x02, label: 'F10', long: 'Function 10' },
      { code: 0x03, label: 'F12', long: 'Function 12' },
      { code: 0x04, label: 'F1', long: 'Function 1' },
      { code: 0x05, label: 'PF1', long: 'Profile F1' },
      { code: 0x06, label: 'F11', long: 'Function 11' },
    ];
    expect(searchKeyEntries(items, 'f1').map((x) => x.label)).toEqual(['F1', 'F10', 'F12', 'F11', 'Esc', 'PF1']);
    expect(searchKeyEntries(items, '  ').map((x) => x.label)).toEqual(items.map((x) => x.label));
  });

  it('matches hex codes (with or without 0x) and extra text (macro names)', () => {
    const items = [
      { code: 0x29, label: 'Esc', long: 'Escape' },
      { code: 0xf500, label: 'M0', long: 'Macro 0', extra: 'Mua súng' },
    ];
    expect(searchKeyEntries(items, '0x29').map((x) => x.code)).toEqual([0x29]);
    expect(searchKeyEntries(items, '29').map((x) => x.code)).toEqual([0x29]);
    expect(searchKeyEntries(items, 'mua').map((x) => x.code)).toEqual([0xf500]);
  });

  it('isSearchEnter accepts plain Enter and rejects repeat, isComposing and keyCode 229 (R6)', () => {
    const plain = new KeyboardEvent('keydown', { key: 'Enter' });
    expect(isSearchEnter(plain)).toBe(true);

    const repeated = new KeyboardEvent('keydown', { key: 'Enter', repeat: true });
    expect(isSearchEnter(repeated)).toBe(false);

    const composing = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true });
    expect(isSearchEnter(composing)).toBe(false);

    const ime229 = new KeyboardEvent('keydown', { key: 'Enter' });
    Object.defineProperty(ime229, 'keyCode', { value: 229 });
    expect(isSearchEnter(ime229)).toBe(false);

    expect(isSearchEnter(new KeyboardEvent('keydown', { key: 'a' }))).toBe(false);
  });
});

// ----------------------------------------------------------------- 2. KeyPicker Enter, outline, ARIA, IME & macroNames

describe('7d & 5a. KeyPicker search Enter, screen-reader active descendant and macro names', () => {
  it('empty box keeps group view, has no outline/activedescendant, marks data-app-keys only when empty, and Enter does nothing', async () => {
    activeWrapper = mount(KeyPicker, { attachTo: document.body });
    const input = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    expect(activeWrapper.find('.kp__key--enter').exists()).toBe(false);
    expect(input.attributes('aria-activedescendant')).toBeUndefined();
    expect(input.element.hasAttribute('data-app-keys')).toBe(true);

    await input.setValue('a');
    expect(input.element.hasAttribute('data-app-keys')).toBe(false);
    await input.setValue('');
    expect(input.element.hasAttribute('data-app-keys')).toBe(true);

    dispatchEnter(input.element);
    await nextTick();
    expect(activeWrapper.emitted('pick')).toBeUndefined();
  });

  it('ranks exact match first, outlines first enabled result, announces via aria-activedescendant, picks on Enter and selects text', async () => {
    activeWrapper = mount(KeyPicker, { attachTo: document.body });
    const input = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    await input.setValue('f1');

    const keys = activeWrapper.findAll('.kp__key');
    expect(keys[0].find('.kp__label').text()).toBe('F1');
    expect(keys[0].classes()).toContain('kp__key--enter');
    expect(keys[1].find('.kp__label').text()).toBe('F10');
    expect(input.attributes('aria-activedescendant')).toBe(keys[0].attributes('id'));

    // Enter picks F1 (0x3A), keeps focus in search input and selects the search text.
    dispatchEnter(input.element);
    await nextTick();
    expect(activeWrapper.emitted('pick')).toEqual([[0x3a]]);
    expect(document.activeElement).toBe(input.element);
    expect(input.element.selectionStart).toBe(0);
    expect(input.element.selectionEnd).toBe(2);
  });

  it('skips disabled results when picking the Enter target (modifiers & codeDisabledReason)', async () => {
    activeWrapper = mount(KeyPicker, {
      props: { codeDisabledReason: (c) => (c === 0x3a ? 'blocked' : null) },
      attachTo: document.body,
    });
    const input = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    await input.setValue('f1');

    const keys = activeWrapper.findAll('.kp__key');
    expect(keys[0].find('.kp__label').text()).toBe('F1');
    expect(keys[0].attributes('disabled')).toBeDefined();
    expect(keys[0].classes()).not.toContain('kp__key--enter');
    // Second key (F10, 0x43) is the first enabled result -> outlined and picked on Enter.
    expect(keys[1].find('.kp__label').text()).toBe('F10');
    expect(keys[1].classes()).toContain('kp__key--enter');
    expect(input.attributes('aria-activedescendant')).toBe(keys[1].attributes('id'));

    dispatchEnter(input.element);
    await nextTick();
    expect(activeWrapper.emitted('pick')).toEqual([[0x43]]);
  });

  it('(M) ignores Enter during IME composition (isComposing and keyCode 229)', async () => {
    activeWrapper = mount(KeyPicker, { attachTo: document.body });
    const input = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    await input.setValue('a');

    dispatchEnter(input.element, { isComposing: true });
    dispatchEnter(input.element, { keyCode: 229 });
    await nextTick();
    expect(activeWrapper.emitted('pick')).toBeUndefined();

    // Plain Enter still works afterwards.
    dispatchEnter(input.element);
    await nextTick();
    expect(activeWrapper.emitted('pick')).toEqual([[0x04]]);
  });

  it('R6: ignores repeating Enter (ev.repeat) in KeyPicker and on KeymapPage with > 8 keys selected', async () => {
    activeWrapper = mount(KeyPicker, { attachTo: document.body });
    const input = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    await input.setValue('a');
    dispatchEnter(input.element, { repeat: true });
    await nextTick();
    expect(activeWrapper.emitted('pick')).toBeUndefined();

    // On KeymapPage with > 8 keys selected: holding Enter (repeat: true) does not open confirmation.
    activeWrapper.unmount();
    activeWrapper = null;
    const mock = new FastMockTransport({ latencyMs: 0 });
    const device = useDeviceStore();
    await device.adoptFromFirmware(mock, true);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/keymap', component: KeymapPage }] });
    await router.push('/keymap');
    await router.isReady();

    activeWrapper = mount(KeymapPage, { global: { plugins: [router] }, attachTo: document.body });
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    await until(() => !keymap.loading);
    sel.selectMany(PHYSICAL_KEYS.slice(0, 10).map((k) => k.id), 'replace');
    await nextTick();

    const search = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    search.element.focus();
    await search.setValue('caps');
    dispatchEnter(search.element, { repeat: true });
    await flushPromises();
    expect(document.body.querySelector('.dlg__panel')).toBeNull();
  });

  it('confirmation dialog still comes up on Enter; after cancel or confirm, focus and selected text return to search box', async () => {
    const mock = new FastMockTransport({ latencyMs: 0 });
    const device = useDeviceStore();
    await device.adoptFromFirmware(mock, true);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/keymap', component: KeymapPage }] });
    await router.push('/keymap');
    await router.isReady();

    activeWrapper = mount(KeymapPage, { global: { plugins: [router] }, attachTo: document.body });
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    await until(() => !keymap.loading);

    // Select 10 keys -> bulk confirmation required (> 8 keys).
    sel.selectMany(PHYSICAL_KEYS.slice(0, 10).map((k) => k.id), 'replace');
    await nextTick();

    const input = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    input.element.focus();
    await input.setValue('caps');

    dispatchEnter(input.element);
    await flushPromises();

    // Bulk confirm dialog opened; nothing assigned yet.
    expect(document.body.querySelector('.dlg__panel')).not.toBeNull();
    expect(keymap.values[0][PHYSICAL_KEYS[0].id]).toBe(0x29);

    // Cancel the dialog: focus returns to the search box and search text is selected!
    const cancel = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.restoreDefaultCancel'))!;
    cancel.click();
    await flushPromises();
    expect(document.body.querySelector('.dlg__panel')).toBeNull();
    expect(document.activeElement).toBe(input.element);
    expect(input.element.selectionStart).toBe(0);
    expect(input.element.selectionEnd).toBe('caps'.length);

    // Press Enter again and confirm: keys are assigned, and focus + selected text return to search box!
    dispatchEnter(input.element);
    await flushPromises();
    const confirm = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.assignConfirm'))!;
    confirm.click();
    await flushPromises();
    expect(keymap.values[0][PHYSICAL_KEYS[0].id]).toBe(0x39); // Caps
    expect(document.activeElement).toBe(input.element);
    expect(input.element.selectionStart).toBe(0);
    expect(input.element.selectionEnd).toBe('caps'.length);
  });

  it('5a: displays macroNames under M0..M15, finds them by search, and KeymapPage keeps M0 on the keycap', async () => {
    activeWrapper = mount(KeyPicker, {
      props: { macroNames: { 0: 'Mua súng', 2: 'Combo nhanh' } },
      attachTo: document.body,
    });
    // Switch to Macro group tab
    const macroTab = activeWrapper.findAll('[role="tab"]').find((b) => b.text() === 'Macro')!;
    await macroTab.trigger('click');

    const m0 = activeWrapper.findAll('.kp__key').find((b) => b.find('.kp__label').text() === 'M0')!;
    const m1 = activeWrapper.findAll('.kp__key').find((b) => b.find('.kp__label').text() === 'M1')!;
    expect(m0.find('.kp__long').text()).toBe('Mua súng');
    expect(m1.find('.kp__long').text()).toBe('Macro 1');

    // Searching by macro name finds M0 and Enter picks 0xF500.
    const input = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    await input.setValue('mua súng');
    const results = activeWrapper.findAll('.kp__key');
    expect(results).toHaveLength(1);
    expect(results[0].find('.kp__label').text()).toBe('M0');
    dispatchEnter(input.element);
    await nextTick();
    expect(activeWrapper.emitted('pick')).toEqual([[0xf500]]);

    // On KeymapPage: passes macroNames from useMacroNamesStore, while the keycap still shows "M0".
    activeWrapper.unmount();
    activeWrapper = null;
    const mock = new FastMockTransport({ latencyMs: 0 });
    const device = useDeviceStore();
    await device.adoptFromFirmware(mock, true);
    const macroNames = useMacroNamesStore();
    macroNames.rename(0, 'Mua súng');

    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/keymap', component: KeymapPage }] });
    await router.push('/keymap');
    await router.isReady();
    activeWrapper = mount(KeymapPage, { global: { plugins: [router] }, attachTo: document.body });
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    await until(() => !keymap.loading);

    const wKey = PHYSICAL_KEYS.find((k) => k.name === 'W')!;
    sel.select(wKey.id);
    await nextTick();

    const search = activeWrapper.find<HTMLInputElement>('input[type="search"]');
    await search.setValue('mua súng');
    expect(activeWrapper.find('.kp__key .kp__label').text()).toBe('M0');
    expect(activeWrapper.find('.kp__key .kp__long').text()).toBe('Mua súng');
    dispatchEnter(search.element);
    await nextTick();

    expect(keymap.values[0][wKey.id]).toBe(0xf500);
    expect(activeWrapper.find(`[data-key="${wKey.id}"] .cap__legend`).text()).toBe('M0');
  });
});

// ----------------------------------------------------------------- 3. OutputPicker Enter, outline, ARIA & IME

describe('7d. OutputPicker search Enter, ordering and IME guard', () => {
  const GROUPS = [
    { id: 'basic', label: 'Basic', codes: [0x04, 0x05, 0x06, 0x28, 0x39] }, // A, B, C, Enter, Caps
    { id: 'fkeys', label: 'F-keys', codes: [0x3a, 0x43, 0x44] }, // F1, F10, F11
  ];

  it('orders exact match first, skips disabledCodes, announces active descendant, picks on Enter and ignores IME Enter', async () => {
    activeWrapper = mount(OutputPicker, {
      props: { groups: GROUPS, disabledCodes: [0x3a] }, // F1 disabled
      attachTo: document.body,
    });
    const input = activeWrapper.find<HTMLInputElement>('input[type="search"]');

    // Empty search: no outline, no data-app-keys (OutputPicker lives in dialogs), Enter does nothing.
    expect(activeWrapper.find('.op__key--enter').exists()).toBe(false);
    expect(input.element.hasAttribute('data-app-keys')).toBe(false);
    dispatchEnter(input.element);
    await nextTick();
    expect(activeWrapper.emitted('pick')).toBeUndefined();

    // Search "f1": F1 is first (exact) but disabled -> F10 (0x43) is outlined & announced.
    await input.setValue('f1');
    const keys = activeWrapper.findAll('.op__key');
    expect(keys[0].find('.op__label').text()).toBe('F1');
    expect(keys[0].attributes('disabled')).toBeDefined();
    expect(keys[1].find('.op__label').text()).toBe('F10');
    expect(keys[1].classes()).toContain('op__key--enter');
    expect(input.attributes('aria-activedescendant')).toBe(keys[1].attributes('id'));

    // (M) IME Enter and repeating Enter (R6) ignored
    dispatchEnter(input.element, { isComposing: true });
    dispatchEnter(input.element, { keyCode: 229 });
    dispatchEnter(input.element, { repeat: true });
    await nextTick();
    expect(activeWrapper.emitted('pick')).toBeUndefined();

    // Real Enter picks F10 (0x43), keeps focus in box with text selected.
    dispatchEnter(input.element);
    await nextTick();
    expect(activeWrapper.emitted('pick')).toEqual([[0x43]]);
    expect(document.activeElement).toBe(input.element);
    expect(input.element.selectionStart).toBe(0);
    expect(input.element.selectionEnd).toBe(2);
  });
});
