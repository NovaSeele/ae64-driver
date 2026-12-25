// QOL §6: own key selection groups in SelectionBar + OwnGroups popover + localStorage persistence + APP_SETTINGS.
// Selecting, saving, replacing and deleting are UI/browser state only: 0 HID frames are sent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import {
  OWN_GROUPS_KEY,
  OWN_GROUPS_MAX,
  OWN_GROUP_NAME_MAX,
  keyCoord,
  layoutKeyOf,
  ownGroupsValid,
  parseOwnGroups,
  readOwnGroups,
  resolveGroupKeys,
} from '../src/data/ownGroups';
import { APP_SETTINGS, buildExport, pageReload, parseImport, resetKeys, storedSettings, useAppSettings } from '../src/data/appSettings';
import { useOwnGroupsStore } from '../src/stores/ownGroups';
import { useDeviceStore } from '../src/stores/device';
import { useSelectionStore } from '../src/stores/selection';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { useSyncStore } from '../src/stores/sync';
import SelectionBar from '../src/components/keyboard/SelectionBar.vue';
import KeyboardView from '../src/components/keyboard/KeyboardView.vue';
import KeymapPage from '../src/pages/KeymapPage.vue';
import type { MockTransport, PhysicalKey } from '../src/protocol';
import { locale, setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { isProfilePoll } from './helpers/profilePoll';

let w: VueWrapper | null = null;
let removeShortcuts: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setActivePinia(createPinia());
  locale.value = 'vi';
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1000 } }]); }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  removeShortcuts?.();
  removeShortcuts = null;
  w?.unmount();
  w = null;
  await flushPromises();
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function demo(model: 'max' | 'pro' = 'max') {
  const device = useDeviceStore();
  await device.connectDemo(model);
  return device;
}

const pop = () => document.body.querySelector<HTMLElement>('.pop');
const popButtons = () => [...document.body.querySelectorAll<HTMLButtonElement>('[data-test="own-group-pick"]')];
const popDeletes = () => [...document.body.querySelectorAll<HTMLButtonElement>('[data-test="own-group-del"]')];
const popInput = () => document.body.querySelector<HTMLInputElement>('[data-test="own-group-name"]')!;
const popSaveBtn = () => document.body.querySelector<HTMLButtonElement>('[data-test="own-group-save"]')!;

async function typeName(value: string): Promise<void> {
  const input = popInput();
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await nextTick();
}

async function submitSave(): Promise<void> {
  const form = document.body.querySelector<HTMLFormElement>('.og__form')!;
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await nextTick();
}

describe('src/data/ownGroups.ts: pure validation, tolerant reader and key resolution', () => {
  it('layoutKeyOf maps AE64 family to "ae64", generic boards to lowercase 8-hex boardId, rescue/unknown to null', () => {
    expect(layoutKeyOf({ support: 'ae64', boardIdHex: '01020304' })).toBe('ae64');
    expect(layoutKeyOf({ support: 'ae64-unlisted', boardIdHex: 'deadbeef' })).toBe('ae64');
    expect(layoutKeyOf({ support: undefined, isAe64: true, boardIdHex: '01020304' })).toBe('ae64');
    expect(layoutKeyOf({ support: 'generic', boardIdHex: 'A1B2C3D4' })).toBe('a1b2c3d4');
    expect(layoutKeyOf({ support: 'rescue', boardIdHex: '01020304' })).toBeNull();
    expect(layoutKeyOf({ support: 'generic', boardIdHex: 'bad' })).toBeNull();
    expect(layoutKeyOf({})).toBeNull();
  });

  it('strict validator accepts canonical data and refuses everything the tolerant reader would have to fix', () => {
    const valid = JSON.stringify({ v: 1, boards: { ae64: [{ name: 'FPS', keys: ['2,2', '3,1', '3,2', '3,3'] }] } });
    expect(ownGroupsValid(valid)).toBe(true);
    expect(ownGroupsValid(JSON.stringify({ v: 1, boards: {} }))).toBe(true);
    expect(ownGroupsValid(JSON.stringify({ v: 1, boards: { '01020304': [{ name: 'a'.repeat(OWN_GROUP_NAME_MAX), keys: ['0,0'] }] } }))).toBe(true);
    // Exactly 8 groups passes; 9 fails.
    const eight = Array.from({ length: OWN_GROUPS_MAX }, (_, i) => ({ name: `G${i}`, keys: ['1,0'] }));
    expect(ownGroupsValid(JSON.stringify({ v: 1, boards: { ae64: eight } }))).toBe(true);
    expect(ownGroupsValid(JSON.stringify({ v: 1, boards: { ae64: [...eight, { name: 'G8', keys: ['1,0'] }] } }))).toBe(false);

    const badCases: [string, string][] = [
      ['bad json', '{'],
      ['wrong version', JSON.stringify({ v: 2, boards: {} })],
      ['extra top key', JSON.stringify({ v: 1, boards: {}, extra: 1 })],
      ['invalid board key', JSON.stringify({ v: 1, boards: { AE64: [{ name: 'A', keys: ['1,0'] }] } })],
      ['proto board key', '{"v":1,"boards":{"__proto__":[]}}'],
      ['extra group key', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'A', keys: ['1,0'], id: 1 }] } })],
      ['untrimmed name', JSON.stringify({ v: 1, boards: { ae64: [{ name: ' FPS', keys: ['1,0'] }] } })],
      ['control char in name', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'F\u0007PS', keys: ['1,0'] }] } })],
      ['empty name', JSON.stringify({ v: 1, boards: { ae64: [{ name: '', keys: ['1,0'] }] } })],
      ['name > 16 chars', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'a'.repeat(OWN_GROUP_NAME_MAX + 1), keys: ['1,0'] }] } })],
      ['duplicate name different case', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'FPS', keys: ['1,0'] }, { name: 'fps', keys: ['1,1'] }] } })],
      ['empty keys', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'A', keys: [] }] } })],
      ['leading zero coord', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'A', keys: ['01,0'] }] } })],
      ['negative coord', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'A', keys: ['-1,0'] }] } })],
      ['out-of-range coord', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'A', keys: ['1,256'] }] } })],
      ['numeric key index', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'A', keys: [5] }] } })],
      ['duplicate coord', JSON.stringify({ v: 1, boards: { ae64: [{ name: 'A', keys: ['1,0', '1,0'] }] } })],
    ];
    for (const [label, raw] of badCases) {
      expect(ownGroupsValid(raw), label).toBe(false);
    }
  });

  it('tolerant reader never throws on corrupt storage and repairs/drops bad entries', () => {
    expect(parseOwnGroups(null)).toEqual({ v: 1, boards: {} });
    expect(parseOwnGroups('{corrupt')).toEqual({ v: 1, boards: {} });
    expect(parseOwnGroups('[]')).toEqual({ v: 1, boards: {} });
    expect(parseOwnGroups(JSON.stringify({ v: 2, boards: {} }))).toEqual({ v: 1, boards: {} });

    const messy = JSON.stringify({
      v: 1,
      boards: {
        badBoard: [{ name: 'Skip', keys: ['1,0'] }],
        ae64: [
          { name: '  MOBA\u0007 ', keys: ['1,0', 'bad', '1,0', '2,3'] },
          { name: 'moba', keys: ['1,1'] }, // duplicate case-insensitive -> dropped
          { name: '', keys: ['1,0'] }, // empty name -> dropped
          { name: 'NoValidKeys', keys: ['bad', 5] }, // no valid coords -> dropped
          ...Array.from({ length: 10 }, (_, i) => ({ name: `K${i}`, keys: ['1,2'] })),
        ],
      },
    });
    const parsed = parseOwnGroups(messy);
    expect(Object.keys(parsed.boards)).toEqual(['ae64']);
    expect(parsed.boards.ae64).toHaveLength(OWN_GROUPS_MAX);
    expect(parsed.boards.ae64[0]).toEqual({ name: 'MOBA', keys: ['1,0', '2,3'] });

    // Storage throwing still returns empty object without throwing.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(readOwnGroups()).toEqual({ v: 1, boards: {} });
  });

  it('resolveGroupKeys matches by row,col (never by list index) and leaves out missing keys', () => {
    const customKeys: Pick<PhysicalKey, 'id' | 'row' | 'col'>[] = [
      { id: 10, row: 5, col: 9 },
      { id: 42, row: 1, col: 3 },
    ];
    expect(resolveGroupKeys(['1,3', '9,9', '5,9'], customKeys)).toEqual([10, 42]);
    expect(resolveGroupKeys(['9,9'], customKeys)).toEqual([]);
  });
});

describe('useOwnGroupsStore: sharing, isolation, limits and partial boards', () => {
  it('Max and Pro demos share the "ae64" layout key; a generic board uses its own boardIdHex', async () => {
    const device = await demo('max');
    const own = useOwnGroupsStore();
    expect(own.layoutKey).toBe('ae64');
    const k0 = device.keys[0];
    const k1 = device.keys[16];
    const saved = own.save('FPS', [k0.id, k1.id]);
    expect(saved).toEqual({ name: 'FPS', keys: [keyCoord(k0), keyCoord(k1)] });

    // Switch to Pro demo: same groups appear.
    await device.connectDemo('pro');
    expect(own.layoutKey).toBe('ae64');
    expect(own.groups).toHaveLength(1);
    expect(own.groups[0].name).toBe('FPS');

    // Switch to generic g75: separate boardIdHex key, AE64 groups do not leak.
    await device.connectGenericMock('g75', { latencyMs: 0 });
    expect(own.layoutKey).toBe(device.info!.boardIdHex.toLowerCase());
    expect(own.layoutKey).not.toBe('ae64');
    expect(own.groups).toEqual([]);
    own.save('G75Only', [device.keys[0].id]);
    expect(own.groups.map((g) => g.name)).toEqual(['G75Only']);
    await device.disconnect({ flush: false });
  });

  it('caps at 8 groups per keyboard, allows case-insensitive replace even when full', async () => {
    await demo('max');
    const own = useOwnGroupsStore();
    for (let i = 1; i <= OWN_GROUPS_MAX; i++) {
      expect(own.save(`Group ${i}`, [i])).not.toBeNull();
    }
    expect(own.full).toBe(true);
    expect(own.save('Group 9', [9])).toBeNull();
    expect(own.groups).toHaveLength(OWN_GROUPS_MAX);

    // Same name in different case replaces in place even at 8/8 full.
    const replaced = own.save('group 2', [16, 29, 30, 31]);
    expect(replaced).not.toBeNull();
    expect(own.groups).toHaveLength(OWN_GROUPS_MAX);
    expect(own.groups[1].name).toBe('group 2');
    expect(own.resolved[1].ids).toEqual([16, 29, 30, 31]);
  });

  it('keys this board lacks are omitted when used but stay in storage', async () => {
    const device = await demo('max');
    const realCoord = keyCoord(device.keys[16]);
    const raw = JSON.stringify({
      v: 1,
      boards: {
        ae64: [
          { name: 'Mixed', keys: [realCoord, '9,99'] },
          { name: 'Ghost', keys: ['9,98', '9,99'] },
        ],
      },
    });
    localStorage.setItem(OWN_GROUPS_KEY, raw);
    const own = useOwnGroupsStore();
    own.reload();
    expect(own.resolved[0].ids).toEqual([16]);
    expect(own.resolved[1].ids).toEqual([]);
    // Storage keeps the full original coords untouched.
    expect(localStorage.getItem(OWN_GROUPS_KEY)).toBe(raw);
  });
});

describe('SelectionBar + OwnGroups popover UI, focus, shortcuts, Esc (M) and 0 HID', () => {
  async function mountWithBoard() {
    const device = await demo('max');
    const mock = device.transport as MockTransport;
    const frames: Uint8Array[] = [];
    const target = mock as unknown as { exchange: (f: Uint8Array) => Promise<unknown> };
    const orig = target.exchange.bind(mock);
    vi.spyOn(target, 'exchange').mockImplementation((f: Uint8Array) => {
      if (!isProfilePoll(f)) frames.push(f);
      return orig(f);
    });
    w = mount(defineComponent({
      setup: () => () => h('div', [
        h(KeyboardView, { keys: device.keys, selectable: true }),
        h(SelectionBar),
      ]),
    }), { attachTo: document.body });
    await flushPromises();
    const sel = useSelectionStore();
    const ownBtn = () => w!.get('[data-group="own"]');
    return { device, sel, ownBtn, frames };
  }

  it('adds exactly ONE button to .sb__grp, never adds buttons when groups are saved, and sends 0 HID frames', async () => {
    const { sel, ownBtn, frames } = await mountWithBoard();
    const initialCount = w!.findAll('.sb__actions button').length;
    expect(initialCount).toBe(8);
    expect(ownBtn().text()).toBe(tr('sel.own'));
    expect(ownBtn().attributes('aria-haspopup')).toBe('dialog');
    expect(ownBtn().attributes('aria-expanded')).toBe('false');

    // Open popover, empty state, Save disabled with 0 keys.
    await ownBtn().trigger('click');
    await nextTick();
    expect(pop()).not.toBeNull();
    expect(document.body.querySelector('[data-test="own-groups-empty"]')!.textContent).toBe(tr('sel.ownEmpty'));
    expect(popSaveBtn().disabled).toBe(true);

    // Select 4 keys, type name, save -> appears in list, input cleared, focus stays inside popover, bar button count unchanged.
    sel.selectMany([16, 29, 30, 31]);
    await nextTick();
    await typeName('WASD-own');
    expect(popSaveBtn().textContent!.trim()).toBe(tr('sel.ownSave', { n: 4 }));
    expect(popSaveBtn().disabled).toBe(false);
    await submitSave();

    expect(w!.findAll('.sb__actions button')).toHaveLength(initialCount);
    expect(popButtons()).toHaveLength(1);
    expect(popButtons()[0].textContent).toContain('WASD-own');
    expect(popButtons()[0].textContent).toContain(tr('sel.ownKeys', { n: 4 }));
    expect(popInput().value).toBe('');
    expect(pop()!.contains(document.activeElement)).toBe(true);

    // Same name in another case shows "Replace group {name}" and replaces on submit.
    sel.selectMany([0, 1]);
    await nextTick();
    await typeName('wasd-own');
    expect(popSaveBtn().textContent!.trim()).toBe(tr('sel.ownReplace', { name: 'WASD-own' }));
    await submitSave();
    expect(popButtons()).toHaveLength(1);
    expect(popButtons()[0].textContent).toContain(tr('sel.ownKeys', { n: 2 }));

    // 0 HID after letting the sync queue run.
    await useSyncStore().flush();
    await flushPromises();
    expect(frames).toEqual([]);
  });

  it('click replaces, Ctrl/⌘/Shift-click adds, Enter and Shift+Enter match; disabled group ignores clicks; 0 HID', async () => {
    const { device, sel, ownBtn, frames } = await mountWithBoard();
    localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({
      v: 1,
      boards: {
        ae64: [
          { name: 'Alpha', keys: [keyCoord(device.keys[16]), keyCoord(device.keys[29])] },
          { name: 'Beta', keys: [keyCoord(device.keys[30]), keyCoord(device.keys[31])] },
          { name: 'None', keys: ['9,99'] },
        ],
      },
    }));
    useOwnGroupsStore().reload();

    // Plain click replaces selection, sets focused anchor to first id, closes popover and focuses anchor.
    sel.selectMany([5]);
    await ownBtn().trigger('click');
    await nextTick();
    expect(popButtons()[2].disabled).toBe(true);
    popButtons()[2].click();
    await nextTick();
    expect(sel.ids).toEqual([5]);

    popButtons()[0].click();
    await nextTick();
    expect(sel.ids).toEqual([16, 29]);
    expect(sel.focused).toBe(16);
    expect(pop()).toBeNull();
    expect(document.activeElement).toBe(ownBtn().element);

    // Ctrl / ⌘ / Shift-click adds and keeps popover open.
    for (const mod of ['ctrlKey', 'metaKey', 'shiftKey'] as const) {
      sel.selectMany([5]);
      await ownBtn().trigger('click');
      await nextTick();
      popButtons()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, [mod]: true }));
      await nextTick();
      expect(sel.ids, mod).toEqual([5, 30, 31]);
      expect(sel.focused, mod).toBe(30);
      expect(pop(), `${mod} keeps popover open`).not.toBeNull();
      // Close before next iteration.
      await ownBtn().trigger('click');
      await nextTick();
    }

    // Enter replaces; Shift+Enter adds.
    sel.selectMany([5]);
    await ownBtn().trigger('click');
    await nextTick();
    popButtons()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await nextTick();
    expect(sel.ids).toEqual([16, 29]);
    expect(pop()).toBeNull();

    await ownBtn().trigger('click');
    await nextTick();
    popButtons()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(sel.ids).toEqual([16, 29, 30, 31]);

    await useSyncStore().flush();
    await flushPromises();
    expect(frames).toEqual([]);
  });

  it('(M) Esc closes the popover only and returns focus to the button; the key selection stays', async () => {
    const { sel, ownBtn } = await mountWithBoard();
    sel.selectMany([16, 29, 30, 31]);
    await ownBtn().trigger('click');
    await nextTick();
    expect(pop()).not.toBeNull();

    // Esc from inside the popover (input or panel): closes popover, focuses anchor, keeps selection.
    popInput().focus();
    popInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await nextTick();
    expect(pop()).toBeNull();
    expect(document.activeElement).toBe(ownBtn().element);
    expect(sel.ids).toEqual([16, 29, 30, 31]);

    // Control: a second Esc (now that the popover is closed) reaches KeyboardView and clears the selection.
    (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await nextTick();
    expect(sel.ids).toEqual([]);
  });

  it('typing letters and Ctrl+Z in the name input does not clear selection or trigger app undo', async () => {
    const { sel, ownBtn } = await mountWithBoard();
    const history = useHistoryStore();
    removeShortcuts = history.installShortcuts();
    const undo = vi.fn();
    history.push({ label: 'edit', undo, redo: vi.fn() });
    sel.selectMany([16, 29]);

    await ownBtn().trigger('click');
    await nextTick();
    const input = popInput();
    input.focus();
    for (const key of ['w', 'a', 's', 'd']) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    await nextTick();

    expect(sel.ids).toEqual([16, 29]);
    expect(undo).not.toHaveBeenCalled();
    expect(pop()).not.toBeNull();
  });

  it('delete removes at once and keeps focus inside the popover for middle, last and final group', async () => {
    const { device, ownBtn } = await mountWithBoard();
    localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({
      v: 1,
      boards: {
        ae64: [
          { name: 'G1', keys: [keyCoord(device.keys[0])] },
          { name: 'G2', keys: [keyCoord(device.keys[1])] },
          { name: 'G3', keys: [keyCoord(device.keys[2])] },
        ],
      },
    }));
    useOwnGroupsStore().reload();

    await ownBtn().trigger('click');
    await nextTick();
    expect(popButtons()).toHaveLength(3);

    // Delete middle (G2) -> G3 stays, focus stays inside popover.
    popDeletes()[1].click();
    await nextTick();
    expect(popButtons().map((b) => b.textContent)).toEqual([
      expect.stringContaining('G1'),
      expect.stringContaining('G3'),
    ]);
    expect(pop()!.contains(document.activeElement)).toBe(true);

    // Delete last (G3) -> G1 stays, focus stays inside popover.
    popDeletes()[1].click();
    await nextTick();
    expect(popButtons()).toHaveLength(1);
    expect(pop()!.contains(document.activeElement)).toBe(true);

    // Delete final (G1) -> list empty, focus lands on name input inside popover.
    popDeletes()[0].click();
    await nextTick();
    expect(popButtons()).toHaveLength(0);
    expect(document.activeElement).toBe(popInput());
  });

  it('8 groups full shows the full notice and disables Save for a new name, while allowing replace of an existing name', async () => {
    const { sel, ownBtn } = await mountWithBoard();
    const own = useOwnGroupsStore();
    for (let i = 1; i <= OWN_GROUPS_MAX; i++) own.save(`G${i}`, [i]);
    sel.selectMany([16, 29]);

    await ownBtn().trigger('click');
    await nextTick();
    expect(document.body.querySelector('[data-test="own-groups-full"]')!.textContent!.trim()).toBe(tr('sel.ownFull', { n: OWN_GROUPS_MAX }));
    await typeName('G9');
    expect(popSaveBtn().disabled).toBe(true);

    // Existing name (different case) hides full notice and enables replace.
    await typeName('g3');
    expect(document.body.querySelector('[data-test="own-groups-full"]')).toBeNull();
    expect(popSaveBtn().disabled).toBe(false);
    expect(popSaveBtn().textContent!.trim()).toBe(tr('sel.ownReplace', { name: 'G3' }));
  });

  it('on KeymapPage, picking a saved group does not pull focus to KeyPicker search (data-keep-focus)', async () => {
    await demo('max');
    useOwnGroupsStore().save('Move', [16, 29, 30, 31]);
    const keymap = useKeymapStore();
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<i />' } }] });
    w = mount(KeymapPage, { global: { plugins: [router], stubs: { KeyboardView: true } }, attachTo: document.body });
    await flushPromises();
    await keymap.load();
    await flushPromises();

    const ownBtn = w.get('[data-group="own"]');
    await ownBtn.trigger('click');
    await nextTick();
    popButtons()[0].click();
    await flushPromises();

    expect(w.find('.km-quick').exists()).toBe(true);
    expect(document.activeElement).toBe(ownBtn.element);
  });

  it('renders cleanly in vi, en and zh with proper English plurals', async () => {
    const { sel, ownBtn } = await mountWithBoard();
    useOwnGroupsStore().save('One', [16]);
    sel.selectMany([16]);
    await ownBtn().trigger('click');
    await nextTick();

    for (const [loc, btnLabel, keyCount, saveText] of [
      ['vi', 'Nhóm', '1 phím', 'Lưu 1 phím đang chọn'],
      ['en', 'Groups', '1 key', 'Save 1 selected key'],
      ['zh', '分组', '1 个按键', '保存所选的 1 个按键'],
    ] as const) {
      await setLocale(loc);
      await nextTick();
      expect(ownBtn().text()).toBe(btnLabel);
      expect(popButtons()[0].textContent).toContain(keyCount);
      expect(popSaveBtn().textContent!.trim()).toBe(saveText);
    }
    await setLocale('vi');
  });
});

describe('APP_SETTINGS export / import round trip and reset for ae64.keyGroups', () => {
  it('registered under group presets, round-trips export → import, refuses corrupt values, and clears on reset', async () => {
    const entry = APP_SETTINGS.find((s) => s.key === OWN_GROUPS_KEY);
    expect(entry?.group).toBe('presets');
    expect(entry?.export).not.toBe(false);

    await demo('max');
    const own = useOwnGroupsStore();
    own.save('FPS', [16, 29, 30, 31]);
    const raw = localStorage.getItem(OWN_GROUPS_KEY)!;
    expect(ownGroupsValid(raw)).toBe(true);

    // Export includes ae64.keyGroups.
    const { json } = buildExport();
    expect(JSON.parse(json).data[OWN_GROUPS_KEY]).toBe(raw);

    // Import into a clean browser restores it character for character.
    localStorage.clear();
    const parsed = parseImport(json, json.length);
    expect(parsed.ok).toBe(true);
    vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    await useAppSettings().applyAndReload('import', (parsed as { data: Record<string, string> }).data);
    expect(localStorage.getItem(OWN_GROUPS_KEY)).toBe(raw);

    // Corrupt value is refused by parseImport and omitted from storedSettings.
    const badFile = JSON.stringify({ app: 'ae64-control', data: { [OWN_GROUPS_KEY]: JSON.stringify({ v: 1, boards: { ae64: [{ name: ' bad ', keys: ['1,0'] }] } }) } });
    expect(parseImport(badFile, badFile.length)).toEqual({ ok: false, error: 'errValue', keys: OWN_GROUPS_KEY });
    localStorage.setItem(OWN_GROUPS_KEY, '{corrupt');
    expect(storedSettings()[OWN_GROUPS_KEY]).toBeUndefined();

    // Reset removes ae64.keyGroups.
    localStorage.setItem(OWN_GROUPS_KEY, raw);
    expect(resetKeys()).toContain(OWN_GROUPS_KEY);
    await useAppSettings().applyAndReload('reset');
    expect(localStorage.getItem(OWN_GROUPS_KEY)).toBeNull();
  });
});
