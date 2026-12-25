// QOL-1 item 5 (5a, 5b, 5c): macro names (data + store + inline rename), copy to another slot, bulk delay.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick, watch } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';
import MacroPage from '../src/pages/MacroPage.vue';
import ActionTable from '../src/components/macro/ActionTable.vue';
import {
  MACRO_NAMES_BOARD_MAX, MACRO_NAMES_KEY, MACRO_NAME_MAX,
  cleanMacroName, macroBoardKey, macroNamesValid, readMacroNames, readMacroNamesStore, writeBoardMacroNames, writeMacroName,
} from '../src/data/macroNames';
import { useMacroNamesStore } from '../src/stores/macroNames';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { MACRO_DELAY_MAX, keyboardIdentity, useMacroStore } from '../src/stores/macro';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { MockTransport } from '../src/protocol';
import { locale, setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30_000 });

class RO { observe() {} unobserve() {} disconnect() {} }
const until = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

const serialOf = (n: number) => `36081250433946353605${String(n).padStart(4, '0')}`;
const SERIAL_1 = serialOf(1);
const SERIAL_2 = serialOf(2);

const pinias = createPiniaTracker();
let w: VueWrapper | null = null;
let router: Router;
let pinia: Pinia;
let mock: MockTransport;
let macro: ReturnType<typeof useMacroStore>;

const pageButton = (label: string) => w!.findAll('button').find((b) => b.text().trim() === label)!;
const bodyButton = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.trim() === label).pop();
const dialogOf = (title: string) => [...document.body.querySelectorAll<HTMLElement>('.dlg__panel')].find((p) => p.querySelector('.dlg__title')?.textContent === title);
const toasts = () => useToast().items.value.map((x) => x.text);
const pencilBtn = () => w!.find<HTMLButtonElement>('.head__row .ibtn');
const renameInput = () => w!.find<HTMLInputElement>('.head__input');
const delayBar = () => w!.find('.delaybar');

async function openMacroPage(seed: 'max' | 'pro' = 'max') {
  fakeProfilePollInterval();
  pinia = pinias.freshPinia();
  const device = useDeviceStore(pinia);
  await device.connectDemo(seed);
  mock = device.transport as MockTransport;
  macro = useMacroStore(pinia);
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/macro', component: MacroPage },
      { path: '/keymap', component: { template: '<i />' } },
    ],
  });
  await router.push('/macro');
  w = mount({ template: '<RouterView />' }, { global: { plugins: [router, pinia] }, attachTo: document.body });
  const keymap = useKeymapStore(pinia);
  await until(() => macro.loaded && !macro.loading && macro.slots.length === 16 && !keymap.loading && keymap.loadedProfile === device.activeProfile);
  await flushPromises();
  return { device, macro, mock, names: useMacroNamesStore(pinia) };
}

async function typeRename(value: string, composing = false) {
  const el = renameInput().element;
  el.value = value;
  el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: composing }));
  await nextTick();
}

async function keyOn(el: Element, key: string, opts: KeyboardEventInit = {}) {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts });
  el.dispatchEvent(ev);
  await flushPromises();
  return ev;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  vi.stubGlobal('ResizeObserver', RO);
  useToast().items.value = [];
});

afterEach(async () => {
  w?.unmount();
  w = null;
  await pinias.disconnectAll();
  await flushPromises();
  document.body.innerHTML = '';
  useToast().items.value = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale('vi');
  localStorage.clear();
  sessionStorage.clear();
});

// ----------------------------------------------------------------- 1. Data & validation

describe('5a. macroNames pure data, validation, corruption and board bound', () => {
  it('computes distinct board keys for real boards, board-id fallback, demo boards and null', () => {
    expect(macroBoardKey(null, false)).toBeNull();
    expect(macroBoardKey({ serialHex: SERIAL_1, boardIdHex: '0030000d' }, false)).toBe(SERIAL_1);
    expect(macroBoardKey({ serialHex: '00'.repeat(12), boardIdHex: '0030000D' }, false)).toBe('board:0030000d');
    expect(macroBoardKey({ serialHex: '00'.repeat(12), boardIdHex: '' }, false)).toBeNull();
    // Demo uses its own key even when serialHex matches a real board.
    expect(macroBoardKey({ serialHex: SERIAL_1, boardIdHex: '0030000d' }, true)).toBe('demo:0030000d');
    expect(macroBoardKey({ serialHex: SERIAL_1, boardIdHex: '0030000a' }, true)).toBe('demo:0030000a');
    expect(macroBoardKey({ serialHex: SERIAL_1, boardIdHex: '0030000d' }, true))
      .not.toBe(macroBoardKey({ serialHex: SERIAL_1, boardIdHex: '0030000d' }, false));
  });

  it('macroNamesValid accepts valid payloads and refuses extra fields, untrimmed, over-long names and index 16', () => {
    expect(macroNamesValid(JSON.stringify({ v: 1, boards: {} }))).toBe(true);
    expect(macroNamesValid(JSON.stringify({
      v: 1,
      boards: {
        [SERIAL_1]: { at: 100, names: { 0: 'Mua súng', 15: 'x'.repeat(MACRO_NAME_MAX) } },
        'board:0030000d': { at: 200, names: { 3: 'Combo' } },
        'demo:0030000d': { at: 300, names: { 1: 'Demo' } },
      },
    }))).toBe(true);

    const bads: unknown[] = [
      null,
      [],
      { v: 2, boards: {} },
      { v: 1, boards: {}, extra: 1 }, // extra field at root
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 0: 'Ok' }, extra: 1 } } }, // extra field on board
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 0: ' Ok' } } } }, // untrimmed leading
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 0: 'Ok ' } } } }, // untrimmed trailing
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 0: 'x'.repeat(MACRO_NAME_MAX + 1) } } } }, // over-long (25)
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 16: 'Bad index' } } } }, // index 16
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { '-1': 'Neg' } } } },
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { '00': 'ZeroZero' } } } },
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 0: '' } } } },
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 0: 123 } } } },
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 0: 'bad\u202Etext' } } } }, // bidi control
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: { 0: 'e\u0301' } } } }, // non-NFC
      { v: 1, boards: { [SERIAL_1]: { at: 1, names: {} } } }, // empty names object
      { v: 1, boards: { [SERIAL_1]: { at: -1, names: { 0: 'Ok' } } } },
      { v: 1, boards: { '000000000000000000000000': { at: 1, names: { 0: 'Ok' } } } },
      { v: 1, boards: { 'board:0030000D': { at: 1, names: { 0: 'Ok' } } } },
      { v: 1, boards: { 'demo:invalid': { at: 1, names: { 0: 'Ok' } } } },
      {
        v: 1,
        boards: Object.fromEntries(
          Array.from({ length: MACRO_NAMES_BOARD_MAX + 1 }, (_, i) => [serialOf(i + 1), { at: i + 1, names: { 0: 'Ok' } }]),
        ),
      },
    ];
    expect(macroNamesValid('{bad json')).toBe(false);
    for (const bad of bads) {
      const s = JSON.stringify(bad);
      expect(macroNamesValid(s), s).toBe(false);
    }
  });

  it('handles corrupted storage without throwing and drops bad entries while keeping valid ones', () => {
    localStorage.setItem(MACRO_NAMES_KEY, '{not json');
    expect(readMacroNamesStore()).toEqual({ v: 1, boards: {} });
    expect(readMacroNames(SERIAL_1)).toEqual({});

    localStorage.setItem(MACRO_NAMES_KEY, JSON.stringify({
      v: 1,
      boards: {
        'bad-board': { at: 1, names: { 0: 'Drop me' } },
        [SERIAL_1]: {
          at: 50,
          names: {
            0: '  Keep me  ',
            1: 'x'.repeat(30),
            2: '   ',
            3: 42,
            16: 'Out of range',
          },
        },
      },
    }));
    expect(readMacroNames(SERIAL_1)).toEqual({ 0: 'Keep me', 1: 'x'.repeat(MACRO_NAME_MAX) });
    expect(Object.keys(readMacroNamesStore().boards)).toEqual([SERIAL_1]);
  });

  it('enforces the board LRU bound (oldest at dropped) and removes the key when emptied', () => {
    for (let i = 1; i <= MACRO_NAMES_BOARD_MAX; i++) {
      expect(writeMacroName(serialOf(i), 0, `Board ${i}`, { now: i * 100 })).toBe(true);
    }
    // Touch board 1 so board 2 has the oldest timestamp.
    writeMacroName(serialOf(1), 1, 'Touched', { now: 900 });
    writeMacroName(serialOf(9), 0, 'Board 9', { now: 1000 });

    const raw = localStorage.getItem(MACRO_NAMES_KEY)!;
    expect(macroNamesValid(raw)).toBe(true);
    const parsed = JSON.parse(raw);
    expect(Object.keys(parsed.boards)).toHaveLength(MACRO_NAMES_BOARD_MAX);
    expect(parsed.boards[serialOf(2)]).toBeUndefined();
    expect(parsed.boards[serialOf(1)].names).toEqual({ 0: 'Board 1', 1: 'Touched' });
    expect(parsed.boards[serialOf(9)].names).toEqual({ 0: 'Board 9' });

    // Removing the only name on a single-board store removes the localStorage key.
    localStorage.clear();
    writeMacroName(SERIAL_1, 0, 'Temp', { now: 1 });
    expect(localStorage.getItem(MACRO_NAMES_KEY)).not.toBeNull();
    writeMacroName(SERIAL_1, 0, '', { now: 2 });
    expect(localStorage.getItem(MACRO_NAMES_KEY)).toBeNull();
    expect(cleanMacroName('  Mua\u202E súng  ')).toBe('Mua súng');
  });

  it('V6: when getItem throws while setItem works, writeBoardMacroNames writes nothing and other keyboards stay intact', () => {
    expect(writeBoardMacroNames(SERIAL_2, { 0: 'OtherBoard' }, { now: 100 })).toBe(true);
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setSpy = vi.spyOn(Storage.prototype, 'setItem');
    const remSpy = vi.spyOn(Storage.prototype, 'removeItem');

    expect(writeBoardMacroNames(SERIAL_1, { 0: 'ShouldNotWrite' }, { now: 200 })).toBe(false);
    expect(writeMacroName(SERIAL_1, 1, 'AlsoNotWritten', { now: 201 })).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();
    expect(remSpy).not.toHaveBeenCalled();

    getSpy.mockRestore();
    expect(readMacroNames(SERIAL_2)).toEqual({ 0: 'OtherBoard' });
    expect(readMacroNames(SERIAL_1)).toEqual({});
  });
});

// ----------------------------------------------------------------- 2. Store: reload, per-board, demo separation, full storage

describe('5a. useMacroNamesStore persistence and isolation', () => {
  it('survives reload, isolates keyboards and demo from real hardware, and keeps names in memory if storage throws', async () => {
    fakeProfilePollInterval();
    const p1 = pinias.freshPinia();
    const d1 = useDeviceStore(p1);
    const s1 = useMacroNamesStore(p1);
    expect(s1.names).toEqual({});
    expect(s1.canRename).toBe(false);

    // Connect Demo Max and name slot 0.
    await d1.connectDemo('max');
    const demoSerial = d1.info!.serialHex;
    const demoBoardId = d1.info!.boardIdHex;
    s1.rename(0, 'Demo Max Buy');
    expect(s1.names).toEqual({ 0: 'Demo Max Buy' });
    expect(macroNamesValid(localStorage.getItem(MACRO_NAMES_KEY)!)).toBe(true);

    // Switch to Demo Pro: separate board key.
    await d1.switchDemoModel('pro');
    expect(s1.names).toEqual({});
    s1.rename(0, 'Demo Pro Buy');
    expect(s1.names).toEqual({ 0: 'Demo Pro Buy' });

    // Simulate reload (fresh Pinia) back on Demo Max: name survived!
    const p2 = pinias.freshPinia();
    const d2 = useDeviceStore(p2);
    await d2.connectDemo('max');
    const s2 = useMacroNamesStore(p2);
    expect(s2.names).toEqual({ 0: 'Demo Max Buy' });

    // Real keyboard with the exact same serialHex & boardIdHex as Demo Max must NOT see the demo name!
    d2.demo = false;
    d2.info = { ...d2.info!, serialHex: demoSerial, boardIdHex: demoBoardId };
    await nextTick();
    expect(s2.names).toEqual({});
    s2.rename(0, 'Real Board 1');
    expect(s2.names).toEqual({ 0: 'Real Board 1' });

    // A second real keyboard has its own separate names.
    d2.info = { ...d2.info!, serialHex: SERIAL_2 };
    await nextTick();
    expect(s2.names).toEqual({});
    s2.rename(0, 'Real Board 2');
    expect(s2.names).toEqual({ 0: 'Real Board 2' });

    // Real keyboard where recalBoardKey is null: renaming is not offered and stores nothing.
    d2.info = { ...d2.info!, serialHex: '00'.repeat(12), boardIdHex: '' };
    await nextTick();
    expect(s2.canRename).toBe(false);
    expect(s2.names).toEqual({});
    s2.rename(0, 'Should not store');
    expect(s2.names).toEqual({});

    // Storage throws / full: name still stays for this session without throwing.
    d2.info = { ...d2.info!, serialHex: SERIAL_1, boardIdHex: '0030000d' };
    await nextTick();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
    expect(() => s2.rename(2, 'Session Only')).not.toThrow();
    expect(s2.names[2]).toBe('Session Only');
  });

  it('V2: storage event updates macro names without writing, ignores other keys/unchanged data, respects persisted=false and scope disposal', async () => {
    fakeProfilePollInterval();
    const p1 = createPinia();
    const p2 = createPinia();
    try {
      setActivePinia(p1);
      const d1 = useDeviceStore(p1);
      await d1.connectDemo('max');
      const s1 = useMacroNamesStore(p1);

      setActivePinia(p2);
      const d2 = useDeviceStore(p2);
      await d2.connectDemo('max');
      const s2 = useMacroNamesStore(p2);

      const bk = s1.boardKey!;
      const changes = vi.fn();
      const stop = watch(() => s1.names, changes, { flush: 'sync' });
      const setSpy = vi.spyOn(Storage.prototype, 'setItem');
      const remSpy = vi.spyOn(Storage.prototype, 'removeItem');

      try {
        // Another tab writes slot 0 -> storage event updates both Pinia instances without writing storage.
        localStorage.setItem(MACRO_NAMES_KEY, JSON.stringify({ v: 1, boards: { [bk]: { at: 10, names: { 0: 'FromB' } } } }));
        setSpy.mockClear();
        remSpy.mockClear();
        window.dispatchEvent(new StorageEvent('storage', { key: MACRO_NAMES_KEY }));
        expect(s1.names).toEqual({ 0: 'FromB' });
        expect(s2.names).toEqual({ 0: 'FromB' });
        expect(changes).toHaveBeenCalledTimes(1);
        expect(setSpy).not.toHaveBeenCalled();
        expect(remSpy).not.toHaveBeenCalled();

        // Identical storage event does not replace the ref.
        window.dispatchEvent(new StorageEvent('storage', { key: MACRO_NAMES_KEY }));
        expect(changes).toHaveBeenCalledTimes(1);

        // Other key changes nothing.
        localStorage.setItem(MACRO_NAMES_KEY, JSON.stringify({ v: 1, boards: { [bk]: { at: 20, names: { 0: 'FromB2' } } } }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'ae64.theme' }));
        expect(s1.names).toEqual({ 0: 'FromB' });
        expect(changes).toHaveBeenCalledTimes(1);

        // Disposing s2 unregisters its listener without disturbing s1.
        s2.$dispose();
        window.dispatchEvent(new StorageEvent('storage', { key: MACRO_NAMES_KEY }));
        expect(s1.names).toEqual({ 0: 'FromB2' });
        expect(s2.names).toEqual({ 0: 'FromB' });

        // key: null (storage cleared) clears p1.
        localStorage.clear();
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        expect(s1.names).toEqual({});

        // Refused write (persisted=false): storage events keep this session's names.
        setSpy.mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
        s1.rename(1, 'SessionOne');
        s1.rename(2, 'SessionTwo');
        expect(s1.names).toEqual({ 1: 'SessionOne', 2: 'SessionTwo' });
        window.dispatchEvent(new StorageEvent('storage', { key: MACRO_NAMES_KEY }));
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        expect(s1.names).toEqual({ 1: 'SessionOne', 2: 'SessionTwo' });

        // Once storage accepts writes again, another tab's name is seen again.
        setSpy.mockRestore();
        s1.rename(3, 'PersistedAgain');
        expect(s1.names).toEqual({ 1: 'SessionOne', 2: 'SessionTwo', 3: 'PersistedAgain' });
        localStorage.setItem(MACRO_NAMES_KEY, JSON.stringify({ v: 1, boards: { [bk]: { at: 30, names: { 0: 'TabBAfter' } } } }));
        window.dispatchEvent(new StorageEvent('storage', { key: MACRO_NAMES_KEY }));
        expect(s1.names).toEqual({ 0: 'TabBAfter' });
      } finally {
        stop();
        if (d1.transport) await d1.disconnect({ flush: false });
        if (d2.transport) await d2.disconnect({ flush: false });
      }
    } finally {
      disposePinia(p1);
      disposePinia(p2);
    }
  });

  it('V4: rename starts from storage, keeping a slot written there without a storage event', async () => {
    fakeProfilePollInterval();
    const p = pinias.freshPinia();
    const d = useDeviceStore(p);
    await d.connectDemo('max');
    const s = useMacroNamesStore(p);
    const bk = s.boardKey!;

    // Another tab stores a name for slot 2 without a storage event reaching this tab.
    localStorage.setItem(MACRO_NAMES_KEY, JSON.stringify({
      v: 1,
      boards: { [bk]: { at: 10, names: { 2: 'OtherTabSlot2' } } },
    }));
    expect(s.names).toEqual({});

    s.rename(3, 'ThisTabSlot3');
    expect(s.names).toEqual({ 2: 'OtherTabSlot2', 3: 'ThisTabSlot3' });
    expect(readMacroNames(bk)).toEqual({ 2: 'OtherTabSlot2', 3: 'ThisTabSlot3' });
  });

  it('V5: persisted resets when another keyboard connects, so another tab renaming on B is followed', async () => {
    fakeProfilePollInterval();
    const p = pinias.freshPinia();
    const d = useDeviceStore(p);
    await d.connectDemo('max');
    const s = useMacroNamesStore(p);

    // Refused save on keyboard A marks persisted = false.
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    s.rename(0, 'UnsavedOnA');
    expect(s.names).toEqual({ 0: 'UnsavedOnA' });
    setSpy.mockRestore();

    // Connect keyboard B; another tab renames slot 1 on B -> this tab follows.
    await d.connectDemo('pro');
    const bkB = s.boardKey!;
    localStorage.setItem(MACRO_NAMES_KEY, JSON.stringify({
      v: 1,
      boards: { [bkB]: { at: 20, names: { 1: 'TabBOnPro' } } },
    }));
    window.dispatchEvent(new StorageEvent('storage', { key: MACRO_NAMES_KEY }));
    expect(s.names).toEqual({ 1: 'TabBOnPro' });
  });
});

// ----------------------------------------------------------------- 3. MacroPage 5a: inline rename & display

describe('5a. MacroPage inline rename, messages and clear keeps name', () => {
  it('shows names in slot list (with title), heading, save/clear/leave messages; Esc cancels, blur does neither, empty removes', async () => {
    const { names } = await openMacroPage('max');
    const history = useHistoryStore(pinia);
    const removeShortcuts = history.installShortcuts();
    const undoFn = vi.fn();
    history.push({ label: 'prev', undo: undoFn, redo: vi.fn() });
    const prevUndoId = history.undoId;

    try {
      // Open rename: input is focused and selected.
      await pencilBtn().trigger('click');
      await flushPromises();
      expect(document.activeElement).toBe(renameInput().element);

      // Ctrl+Z inside the rename input does not trigger app history undo.
      const ctrlZ = await keyOn(renameInput().element, 'z', { ctrlKey: true });
      expect(undoFn).not.toHaveBeenCalled();
      expect(ctrlZ.defaultPrevented).toBe(false);

      // Blur neither saves nor closes (same as ProfileCard).
      await typeRename('Mua súng');
      await renameInput().trigger('blur');
      await flushPromises();
      expect(renameInput().exists()).toBe(true);
      expect(names.names[0]).toBeUndefined();

      // Esc cancels without saving, stops propagation, and returns focus to pencil.
      const parentEsc = vi.fn();
      window.addEventListener('keydown', parentEsc);
      try {
        await keyOn(renameInput().element, 'Escape');
      } finally {
        window.removeEventListener('keydown', parentEsc);
      }
      expect(parentEsc).not.toHaveBeenCalled();
      expect(renameInput().exists()).toBe(false);
      expect(names.names[0]).toBeUndefined();
      expect(document.activeElement).toBe(pencilBtn().element);

      // IME composing: Enter does not save while composing, nor with keyCode 229.
      await pencilBtn().trigger('click');
      await flushPromises();
      const long26 = '一二三四五六七八九十一二三四五六七八九十一二三四五六';
      await typeRename(long26, true);
      expect(renameInput().element.value).toBe(long26);
      await keyOn(renameInput().element, 'Enter', { isComposing: true });
      expect(renameInput().exists()).toBe(true);
      const ev229 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(ev229, 'keyCode', { value: 229 });
      renameInput().element.dispatchEvent(ev229);
      await flushPromises();
      expect(renameInput().exists()).toBe(true);
      renameInput().element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await nextTick();
      expect(renameInput().element.value).toHaveLength(MACRO_NAME_MAX);

      // Enter saves a 24-char name; focus returns to pencil; no draft dirty and no new history entry.
      const longName = 'Mua súng nhanh cực chuẩn';
      expect(longName.length).toBe(MACRO_NAME_MAX);
      await typeRename(longName);
      await keyOn(renameInput().element, 'Enter');
      expect(renameInput().exists()).toBe(false);
      expect(document.activeElement).toBe(pencilBtn().element);
      expect(names.names[0]).toBe(longName);
      expect(w!.find('.badge').exists()).toBe(false);
      expect(history.undoId).toBe(prevUndoId);
      expect(history.undoLabel).toBe('prev');

      // Slot list and heading display the name with full name in title.
      const tab0 = w!.find('#macro-tab-0');
      expect(tab0.find('.slot__name').text()).toBe(longName);
      expect(tab0.find('.slot__name').attributes('title')).toBe(longName);
      expect(tab0.attributes('title')).toBe(longName);
      expect(w!.find('.head__title').text()).toBe(t('macro.titleNamed', { n: 0, name: longName }));
      expect(w!.find('.head__title').attributes('title')).toBe(t('macro.titleNamed', { n: 0, name: longName }));

      // Leave dialog uses the named title.
      await pageButton(t('macro.add')).trigger('click');
      await flushPromises();
      await router.push('/keymap');
      await flushPromises();
      const leavePanel = dialogOf(t('macro.leaveTitle'))!;
      expect(leavePanel.querySelector('.dlg__body')!.textContent).toBe(
        t('macro.leaveBody', { names: t('macro.titleNamed', { n: 0, name: longName }) }),
      );
      bodyButton(t('macro.leaveKeep'))!.click();
      await flushPromises();

      // Save toast names the macro.
      useToast().items.value = [];
      await pageButton(t('macro.save')).trigger('click');
      await until(() => toasts().includes(t('macro.saved', { n: `0 · ${longName}` })));
      await flushPromises();

      // Clear confirm dialog and cleared toast name the macro, and clearing KEEPS the name!
      useToast().items.value = [];
      await pageButton(t('macro.clearData')).trigger('click');
      await flushPromises();
      const clearPanel = dialogOf(t('macro.clearData'))!;
      expect(clearPanel.querySelector('.dlg__body')!.textContent).toBe(t('macro.clearConfirm', { n: `0 · ${longName}` }));
      bodyButton(t('macro.clearData'))!.click();
      await until(() => toasts().includes(t('macro.cleared', { n: `0 · ${longName}` })));
      await flushPromises();
      expect(names.names[0]).toBe(longName);
      expect(w!.find('#macro-tab-0 .slot__name').text()).toBe(longName);

      // Empty name removes the entry.
      await pencilBtn().trigger('click');
      await flushPromises();
      await typeRename('   ');
      await keyOn(renameInput().element, 'Enter');
      expect(names.names[0]).toBeUndefined();
      expect(w!.find('#macro-tab-0 .slot__name').exists()).toBe(false);
      expect(w!.find('.head__title').text()).toBe(t('macro.slotName', { n: 0 }));
    } finally {
      removeShortcuts();
    }
  });

  it('disables pencil while recording and hides it when recalBoardKey is null on a real board', async () => {
    const { device } = await openMacroPage('max');
    await pageButton(t('macro.record')).trigger('click');
    await flushPromises();
    expect(pencilBtn().element.disabled).toBe(true);
    await pageButton(t('macro.stop')).trigger('click');
    await flushPromises();
    expect(pencilBtn().element.disabled).toBe(false);

    device.demo = false;
    device.info = { ...device.info!, serialHex: '00'.repeat(12), boardIdHex: '' };
    await nextTick();
    expect(w!.find('.head__row .ibtn').exists()).toBe(false);
  });

  it('G7: rename field closes when saving starts (M8)', async () => {
    const { names } = await openMacroPage('max');
    await pageButton(t('macro.add')).trigger('click');
    await flushPromises();

    await pencilBtn().trigger('click');
    await flushPromises();
    await typeRename('Unsaved Name');
    expect(renameInput().exists()).toBe(true);

    let releaseSave!: () => void;
    const saveGate = new Promise<void>((r) => { releaseSave = r; });
    const origSave = macro.save.bind(macro);
    vi.spyOn(macro, 'save').mockImplementation(async (id, d) => {
      await saveGate;
      return origSave(id, d);
    });

    await pageButton(t('macro.save')).trigger('click');
    await nextTick();
    expect(renameInput().exists()).toBe(false);
    expect(names.names[0]).toBeUndefined();

    releaseSave();
    await until(() => toasts().includes(t('macro.saved', { n: 0 })));
    await flushPromises();
  });

  it('G8: rename field closes when another slot is chosen and does not store the typed name on that slot (M10)', async () => {
    const { names } = await openMacroPage('max');
    await pencilBtn().trigger('click');
    await flushPromises();
    await typeRename('Only For Zero');
    expect(renameInput().exists()).toBe(true);

    await w!.find('#macro-tab-1').trigger('click');
    await flushPromises();
    expect(renameInput().exists()).toBe(false);
    expect(names.names[0]).toBeUndefined();
    expect(names.names[1]).toBeUndefined();
  });
});

// ----------------------------------------------------------------- 4. MacroPage 5b: copy to another slot (M)

describe('5b. MacroPage copy to another slot', () => {
  it('(M) copies current state including unsaved draft as a deep copy, opens target, and writes nothing', async () => {
    const { names } = await openMacroPage('max');
    names.rename(0, 'Source');
    names.rename(2, 'Target');
    await nextTick();

    // Empty slot 1: "Chép sang…" is disabled.
    await w!.find('#macro-tab-1').trigger('click');
    await flushPromises();
    expect((pageButton(t('macro.copyTo')).element as HTMLButtonElement).disabled).toBe(true);

    // Back to slot 0, make an unsaved draft edit (add action + change mode + repeat).
    await w!.find('#macro-tab-0').trigger('click');
    await flushPromises();
    const baseCount = w!.findAll('.row').length;
    await pageButton(t('macro.add')).trigger('click');
    await w!.findAll('.mode')[1].trigger('click');
    await flushPromises();
    expect(w!.findAll('.row')).toHaveLength(baseCount + 1);
    expect(w!.find('.badge').text()).toBe(t('macro.dirty'));

    // Also put an unsaved draft on slot 1 (empty on keyboard) so slot 1 is non-empty and shows replace warning!
    await w!.find('#macro-tab-1').trigger('click');
    await flushPromises();
    await pageButton(t('macro.add')).trigger('click');
    await flushPromises();
    await w!.find('#macro-tab-0').trigger('click');
    await flushPromises();

    // Spy on transport frames after initial load.
    const exchange = vi.spyOn(mock as unknown as { exchange: (f: Uint8Array) => Promise<Uint8Array> }, 'exchange');
    exchange.mockClear();

    await pageButton(t('macro.copyTo')).trigger('click');
    await flushPromises();
    const dlg = dialogOf(t('macro.copyTitle', { n: '0 · Source' }))!;
    expect(dlg).toBeTruthy();
    const select = dlg.querySelector<HTMLSelectElement>('select')!;
    // Slot 1 has a dirty draft, so default target skips slot 1 and picks slot 2 (first empty clean slot)!
    expect(Number(select.value)).toBe(2);
    expect(dlg.querySelector('.copy__warn')).toBeNull();
    // All 15 other slots are listed, with name and action count.
    expect(select.options).toHaveLength(15);
    expect(select.options[1].textContent).toContain(t('macro.titleNamed', { n: 2, name: 'Target' }));

    // Selecting slot 1 (which has an unsaved draft, 0 actions on keyboard) shows the replace line!
    select.value = '1';
    select.dispatchEvent(new Event('change'));
    await flushPromises();
    expect(dlg.querySelector('.copy__warn')?.textContent).toContain(t('macro.copyReplaces', { n: 1 }));

    const rowsShown = () => w!.findComponent(ActionTable).props('actions') as object[];
    const sourceRows = [...rowsShown()];
    // Pick slot 2 and confirm.
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    await flushPromises();
    useToast().items.value = [];
    bodyButton(t('macro.copyConfirm'))!.click();
    await flushPromises();

    // Target (slot 2) is opened as an unsaved draft with the copied actions & mode; toast shown.
    expect(w!.find('#macro-tab-2').attributes('aria-selected')).toBe('true');
    expect(w!.find('.badge').text()).toBe(t('macro.dirty'));
    expect(w!.findAll('.row')).toHaveLength(baseCount + 1);
    expect(w!.findAll('.mode')[1].attributes('aria-checked')).toBe('true');
    expect(toasts()).toContain(t('macro.copied', { n: '2 · Target' }));
    expect(useHistoryStore(pinia).suspended).toBe(true);

    // Not one row object is shared: an edit in place could never reach the other slot.
    expect(rowsShown()).toEqual(sourceRows);
    for (const row of rowsShown()) expect(sourceRows.includes(row)).toBe(false);

    // (M) Deep copy: mutating target's action list and delay does NOT affect source's draft, and vice versa!
    const targetRowInput = w!.find<HTMLInputElement>('.row input');
    targetRowInput.element.value = '777';
    targetRowInput.element.dispatchEvent(new Event('input'));
    await targetRowInput.trigger('blur');
    await pageButton(t('macro.add')).trigger('click');
    await flushPromises();
    expect(w!.findAll('.row')).toHaveLength(baseCount + 2);

    // Switch back to source (slot 0): source kept its own draft untouched (count = baseCount + 1, delay !== 777).
    await w!.find('#macro-tab-0').trigger('click');
    await flushPromises();
    expect(w!.findAll('.row')).toHaveLength(baseCount + 1);
    expect(w!.find<HTMLInputElement>('.row input').element.value).not.toBe('777');

    // Mutate source and check target is unaffected.
    const srcRowInput = w!.find<HTMLInputElement>('.row input');
    srcRowInput.element.value = '555';
    srcRowInput.element.dispatchEvent(new Event('input'));
    await srcRowInput.trigger('blur');
    await flushPromises();
    await w!.find('#macro-tab-2').trigger('click');
    await flushPromises();
    expect(w!.find<HTMLInputElement>('.row input').element.value).toBe('777');

    // (M) Nothing was written to the keyboard (even after flushing sync queue).
    await useSyncStore(pinia).flush();
    await flushPromises();
    expect(exchange).not.toHaveBeenCalled();
    expect(macro.slots[2].actions).toHaveLength(0);
  });

  it('produces no dirty draft if copied content equals what target already has on the keyboard, and falls back to next slot when none is empty', async () => {
    await openMacroPage('max');
    // Save slot 0's exact content onto every other slot so slot 3 matches slot 0 and no slot is empty.
    const slot0 = macro.slots[0];
    for (let id = 1; id < 16; id++) {
      await macro.save(id, { mode: slot0.mode, repeatCount: slot0.repeatCount, actions: slot0.actions.map((a) => ({ ...a })) });
    }
    await flushPromises();

    // Open on slot 15: no empty slot -> defaults to next slot (wraps to 0).
    await w!.find('#macro-tab-15').trigger('click');
    await flushPromises();
    await pageButton(t('macro.copyTo')).trigger('click');
    await flushPromises();
    const dlg = dialogOf(t('macro.copyTitle', { n: 15 }))!;
    const select = dlg.querySelector<HTMLSelectElement>('select')!;
    expect(Number(select.value)).toBe(0);
    expect(dlg.querySelector('.copy__warn')?.textContent).toContain(t('macro.copyReplaces', { n: 0 }));

    // Confirm copy to slot 0 (identical to what slot 0 already has on keyboard): no dirty draft!
    bodyButton(t('macro.copyConfirm'))!.click();
    await flushPromises();
    expect(w!.find('#macro-tab-0').attributes('aria-selected')).toBe('true');
    expect(w!.find('.badge').exists()).toBe(false);
    expect(w!.findAll('.slot__dirty')).toHaveLength(0);
    expect(useHistoryStore(pinia).suspended).toBe(false);
  });

  it('disables copy and bulk delay on a read-only board', async () => {
    const { device } = await openMacroPage('max');
    device.boardAllowed = false;
    await nextTick();
    expect((pageButton(t('macro.copyTo')).element as HTMLButtonElement).disabled).toBe(true);
    expect((pageButton(t('macro.delayApply')).element as HTMLButtonElement).disabled).toBe(true);
    expect(delayBar().find<HTMLInputElement>('input').element.disabled).toBe(true);
  });

  it('G4: copying onto a slot with a carried draft removes the carried note there (M2)', async () => {
    fakeProfilePollInterval();
    pinia = pinias.freshPinia();
    const device = useDeviceStore(pinia);
    await device.connectDemo('max');
    mock = device.transport as MockTransport;
    macro = useMacroStore(pinia);
    macro.carry({
      keyboard: keyboardIdentity(device.info, device.demo)!,
      profile: device.activeProfile,
      current: 2,
      drafts: [[2, { mode: 0, repeatCount: 1, actions: [{ keycode: 0x04, down: true, delay: 10 }] }]],
    });
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/macro', component: MacroPage },
        { path: '/keymap', component: { template: '<i />' } },
      ],
    });
    await router.push('/macro');
    w = mount({ template: '<RouterView />' }, { global: { plugins: [router, pinia] }, attachTo: document.body });
    const keymap = useKeymapStore(pinia);
    await until(() => macro.loaded && !macro.loading && macro.slots.length === 16 && !keymap.loading && keymap.loadedProfile === device.activeProfile);
    await until(() => w!.find('[data-test="macro-carried"]').exists());
    expect(w!.find('#macro-tab-2').attributes('aria-selected')).toBe('true');
    expect(w!.find('[data-test="macro-carried"]').text()).toBe(t('macro.carried'));

    // Copy slot 0 onto carried slot 2 -> slot 2 stays dirty with copied actions, carried note is gone.
    await w!.find('#macro-tab-0').trigger('click');
    await flushPromises();
    await pageButton(t('macro.copyTo')).trigger('click');
    await flushPromises();
    const dlg = dialogOf(t('macro.copyTitle', { n: 0 }))!;
    const select = dlg.querySelector<HTMLSelectElement>('select')!;
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    await flushPromises();
    bodyButton(t('macro.copyConfirm'))!.click();
    await flushPromises();

    expect(w!.find('#macro-tab-2').attributes('aria-selected')).toBe('true');
    expect(w!.find('.badge').text()).toBe(t('macro.dirty'));
    expect(w!.find('[data-test="macro-carried"]').exists()).toBe(false);
  });

  it('G5: leaving by route or leave gate while the copy dialog is open does not open a second dialog (M4, M5)', async () => {
    const { device } = await openMacroPage('max');
    await pageButton(t('macro.add')).trigger('click');
    await flushPromises();

    await pageButton(t('macro.copyTo')).trigger('click');
    await flushPromises();
    expect(document.body.querySelectorAll('.dlg__panel')).toHaveLength(1);
    expect(dialogOf(t('macro.copyTitle', { n: 0 }))).toBeTruthy();

    // M4: route leave while copy dialog is open -> blocked, no second (leave) dialog.
    await router.push('/keymap');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/macro');
    expect(document.body.querySelectorAll('.dlg__panel')).toHaveLength(1);
    expect(dialogOf(t('macro.leaveTitle'))).toBeUndefined();

    // M5: leave gate (user disconnect) while copy dialog is open -> blocked, still connected, no second dialog.
    await device.disconnect({ user: true });
    await flushPromises();
    expect(device.connected).toBe(true);
    expect(document.body.querySelectorAll('.dlg__panel')).toHaveLength(1);
    expect(dialogOf(t('macro.leaveTitle'))).toBeUndefined();
  });
});

// ----------------------------------------------------------------- 5. MacroPage 5c: one delay for all rows + undo labels

describe('5c. MacroPage bulk delay and local undo labels', () => {
  it('shows only with >= 2 actions, updates all rows in draft, and uses macro.undoEdit vs macro.undoRemove', async () => {
    await openMacroPage('max');

    // Slot 1 has 0 actions -> hidden; 1 action -> hidden; 2 actions -> shown.
    await w!.find('#macro-tab-1').trigger('click');
    await flushPromises();
    expect(delayBar().exists()).toBe(false);
    await pageButton(t('macro.add')).trigger('click');
    await flushPromises();
    expect(delayBar().exists()).toBe(false);
    await pageButton(t('macro.add')).trigger('click');
    await flushPromises();
    expect(delayBar().exists()).toBe(true);

    // Whole numbers 1..MACRO_DELAY_MAX: decimal rejected, out-of-range clamped.
    const bulkInput = delayBar().find<HTMLInputElement>('input');
    bulkInput.element.value = '12.5';
    bulkInput.element.dispatchEvent(new Event('input'));
    await bulkInput.trigger('blur');
    await flushPromises();
    expect(delayBar().find('.nf--invalid').exists()).toBe(true);

    bulkInput.element.value = String(MACRO_DELAY_MAX + 500);
    bulkInput.element.dispatchEvent(new Event('input'));
    await bulkInput.trigger('blur');
    await flushPromises();
    expect(bulkInput.element.value).toBe(String(MACRO_DELAY_MAX));

    // Switch to slot 0 (6 actions with original delays [10, 20, ...]).
    await w!.find('#macro-tab-0').trigger('click');
    await flushPromises();
    const origDelays = w!.findAll<HTMLInputElement>('.row input').map((i) => i.element.value);
    expect(origDelays.length).toBeGreaterThanOrEqual(2);

    const bInput = delayBar().find<HTMLInputElement>('input');
    bInput.element.value = '45';
    bInput.element.dispatchEvent(new Event('input'));
    await bInput.trigger('blur');
    await flushPromises();

    // Press "Đặt cho mọi dòng": all rows become 45, local undo link reads macro.undoEdit.
    await pageButton(t('macro.delayApply')).trigger('click');
    await flushPromises();
    expect(w!.findAll<HTMLInputElement>('.row input').map((i) => i.element.value)).toEqual(origDelays.map(() => '45'));
    const undoBtn = w!.find('.seqfoot .link');
    expect(undoBtn.exists()).toBe(true);
    expect(undoBtn.text()).toBe(t('macro.undoEdit'));

    // One press restores every row's original delay.
    await undoBtn.trigger('click');
    await flushPromises();
    expect(w!.findAll<HTMLInputElement>('.row input').map((i) => i.element.value)).toEqual(origDelays);
    expect(w!.find('.seqfoot .link').exists()).toBe(false);

    // After a row delete, the local undo link reads macro.undoRemove.
    const delBtn = w!.find<HTMLButtonElement>(`.row button[aria-label="${t('macro.remove')}"]`);
    await delBtn.trigger('click');
    await flushPromises();
    expect(w!.findAll('.row')).toHaveLength(origDelays.length - 1);
    expect(w!.find('.seqfoot .link').text()).toBe(t('macro.undoRemove'));

    // Disabled while recording.
    await pageButton(t('macro.record')).trigger('click');
    await flushPromises();
    expect((pageButton(t('macro.delayApply')).element as HTMLButtonElement).disabled).toBe(true);
    expect(delayBar().find<HTMLInputElement>('input').element.disabled).toBe(true);
    await pageButton(t('macro.stop')).trigger('click');
    await flushPromises();
  });

  it('G6: local undo link goes away after "add action" (M6) and after a recorded key (M7)', async () => {
    await openMacroPage('max');
    const applyDelay = async (ms: string) => {
      const bInput = delayBar().find<HTMLInputElement>('input');
      bInput.element.value = ms;
      bInput.element.dispatchEvent(new Event('input'));
      await bInput.trigger('blur');
      await pageButton(t('macro.delayApply')).trigger('click');
      await flushPromises();
    };

    // M6: addAction clears the local undo link.
    await applyDelay('55');
    expect(w!.find('.seqfoot .link').exists()).toBe(true);
    await pageButton(t('macro.add')).trigger('click');
    await flushPromises();
    expect(w!.find('.seqfoot .link').exists()).toBe(false);

    // M7: recording a key clears the local undo link (still gone after stopping recording).
    await applyDelay('65');
    expect(w!.find('.seqfoot .link').exists()).toBe(true);
    const countBefore = w!.findAll('.row').length;
    await pageButton(t('macro.record')).trigger('click');
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', key: 'a', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyA', key: 'a', bubbles: true, cancelable: true }));
    await flushPromises();
    await pageButton(t('macro.stop')).trigger('click');
    await flushPromises();
    expect(w!.findAll('.row').length).toBeGreaterThan(countBefore);
    expect(w!.find('.seqfoot .link').exists()).toBe(false);
  });
});

// ----------------------------------------------------------------- 6. Frame count: 0 HID for naming, copying, bulk delay

describe('5a/5b/5c frame count: naming, copying and setting bulk delay send 0 HID frames', () => {
  it('sends zero frames across rename, copy and bulk delay (even after sync.flush)', async () => {
    await openMacroPage('max');
    const exchange = vi.spyOn(mock as unknown as { exchange: (f: Uint8Array) => Promise<Uint8Array> }, 'exchange');
    exchange.mockClear();

    // 1. Rename slot 0.
    await pencilBtn().trigger('click');
    await flushPromises();
    await typeRename('Zero HID');
    await keyOn(renameInput().element, 'Enter');

    // 2. Bulk delay on slot 0.
    const bInput = delayBar().find<HTMLInputElement>('input');
    bInput.element.value = '75';
    bInput.element.dispatchEvent(new Event('input'));
    await bInput.trigger('blur');
    await pageButton(t('macro.delayApply')).trigger('click');
    await flushPromises();

    // 3. Copy slot 0 to slot 1.
    await pageButton(t('macro.copyTo')).trigger('click');
    await flushPromises();
    bodyButton(t('macro.copyConfirm'))!.click();
    await flushPromises();

    await useSyncStore(pinia).flush();
    await flushPromises();
    expect(exchange).not.toHaveBeenCalled();

    // Check en and zh locales render cleanly too.
    for (const loc of ['en', 'zh'] as const) {
      await setLocale(loc);
      await flushPromises();
      expect(locale.value).toBe(loc);
      expect(pageButton(t('macro.copyTo')).exists()).toBe(true);
      expect(pageButton(t('macro.delayApply')).exists()).toBe(true);
    }
  });
});
