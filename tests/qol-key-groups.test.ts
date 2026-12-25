// QOL §6: own key selection groups in SelectionBar + OwnGroups popover + localStorage persistence + APP_SETTINGS.
// Selecting, saving, replacing and deleting are UI/browser state only: 0 HID frames are sent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, watch } from 'vue';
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
import Popover from '../src/components/ui/Popover.vue';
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
    expect(own.resolved[0].ids).toEqual([16]);
    expect(own.resolved[1].ids).toEqual([]);
    // Storage keeps the full original coords untouched.
    expect(localStorage.getItem(OWN_GROUPS_KEY)).toBe(raw);
  });

  it('R4: save/remove re-read storage, enforce limits and duplicate names against it, preserve throwing-storage behavior, and omit unused reload()', async () => {
    const device = await demo('max');
    const own = useOwnGroupsStore();
    expect('reload' in own).toBe(false);

    const k0 = keyCoord(device.keys[0]);
    const k1 = keyCoord(device.keys[1]);
    const k2 = keyCoord(device.keys[2]);

    // Another tab saves TabB on ae64 and a group on another board -> this tab saves TabA -> all survive.
    localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({
      v: 1,
      boards: {
        ae64: [{ name: 'TabB', keys: [k0] }],
        a1b2c3d4: [{ name: 'OtherBoard', keys: ['1,0'] }],
      },
    }));
    expect(own.save('TabA', [1])).toEqual({ name: 'TabA', keys: [k1] });
    expect(own.groups.map((g) => g.name)).toEqual(['TabB', 'TabA']);
    const storedAfterSave = JSON.parse(localStorage.getItem(OWN_GROUPS_KEY)!);
    expect(storedAfterSave.boards.ae64.map((g: { name: string }) => g.name)).toEqual(['TabB', 'TabA']);
    expect(storedAfterSave.boards.a1b2c3d4).toEqual([{ name: 'OtherBoard', keys: ['1,0'] }]);

    // Another tab adds TabB2 -> this tab removes TabA -> TabB, TabB2 and OtherBoard survive.
    storedAfterSave.boards.ae64.push({ name: 'TabB2', keys: [k2] });
    localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify(storedAfterSave));
    expect(own.remove('TabA')).toBe(true);
    expect(own.groups.map((g) => g.name)).toEqual(['TabB', 'TabB2']);
    const storedAfterRemove = JSON.parse(localStorage.getItem(OWN_GROUPS_KEY)!);
    expect(storedAfterRemove.boards.ae64.map((g: { name: string }) => g.name)).toEqual(['TabB', 'TabB2']);
    expect(storedAfterRemove.boards.a1b2c3d4).toEqual([{ name: 'OtherBoard', keys: ['1,0'] }]);

    // Another tab fills storage to 8 groups -> save of new name refuses against re-read list; same name (any case) replaces in place.
    const eight = Array.from({ length: OWN_GROUPS_MAX }, (_, i) => ({ name: `G${i + 1}`, keys: [keyCoord(device.keys[i])] }));
    localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({ v: 1, boards: { ae64: eight } }));
    expect(own.save('G9', [16])).toBeNull();
    expect(own.groups).toHaveLength(OWN_GROUPS_MAX);
    expect(own.save('g2', [16, 29])).toEqual({ name: 'g2', keys: [keyCoord(device.keys[16]), keyCoord(device.keys[29])] });
    expect(own.groups).toHaveLength(OWN_GROUPS_MAX);
    expect(own.groups[1].name).toBe('g2');

    // Throwing storage behaves as before: save/remove do not throw and keep in-session entries.
    setActivePinia(createPinia());
    await demo('max');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
    const offline = useOwnGroupsStore();
    expect(offline.save('S1', [0])).not.toBeNull();
    expect(offline.save('S2', [1])).not.toBeNull();
    expect(offline.groups.map((g) => g.name)).toEqual(['S1', 'S2']);
    expect(offline.remove('S1')).toBe(true);
    expect(offline.groups.map((g) => g.name)).toEqual(['S2']);
  });

  it('R4: full storage that can still be read keeps the groups saved in this session', async () => {
    await demo('max');
    const own = useOwnGroupsStore();
    own.save('Stored', [0]);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
    own.save('S1', [1]);
    own.save('S2', [2]);
    expect(own.groups.map((g) => g.name)).toEqual(['Stored', 'S1', 'S2']);
    expect(own.remove('S1')).toBe(true);
    expect(own.groups.map((g) => g.name)).toEqual(['Stored', 'S2']);
  });

  it('ownGroups.remove with refused storage keeps the group removed in this session', async () => {
    await demo('max');
    const own = useOwnGroupsStore();
    expect(own.save('G1', [0])).not.toBeNull();
    expect(own.save('G2', [1])).not.toBeNull();

    // Refuse setItem while storage still holds G1 and G2 -> remove('G1') marks persisted=false and keeps G1 gone.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
    expect(own.remove('G1')).toBe(true);
    expect(own.groups.map((g) => g.name)).toEqual(['G2']);

    // A later storage event or save must not resurrect G1 from the stale storage.
    window.dispatchEvent(new StorageEvent('storage', { key: OWN_GROUPS_KEY }));
    expect(own.groups.map((g) => g.name)).toEqual(['G2']);
    expect(own.save('G3', [2])).not.toBeNull();
    expect(own.groups.map((g) => g.name)).toEqual(['G2', 'G3']);

    // Removing the last group when removeItem refuses also keeps the list empty in this session.
    expect(own.remove('G2')).toBe(true);
    expect(own.remove('G3')).toBe(true);
    expect(own.groups).toEqual([]);
    window.dispatchEvent(new StorageEvent('storage', { key: OWN_GROUPS_KEY }));
    expect(own.groups).toEqual([]);
  });

  it('V2: storage event updates groups without writing, ignores other keys/unchanged data, respects persisted=false and scope disposal', async () => {
    const p1 = createPinia();
    const p2 = createPinia();
    try {
      setActivePinia(p1);
      const d1 = await demo('max');
      const own1 = useOwnGroupsStore(p1);
      setActivePinia(p2);
      await demo('max');
      const own2 = useOwnGroupsStore(p2);

      const k0 = keyCoord(d1.keys[0]);
      const k1 = keyCoord(d1.keys[1]);
      const changes = vi.fn();
      const stop = watch(() => own1.groups, changes, { flush: 'sync' });
      const setSpy = vi.spyOn(Storage.prototype, 'setItem');
      const remSpy = vi.spyOn(Storage.prototype, 'removeItem');

      try {
        // Another tab saves TabB -> storage event updates both active Pinia instances without writing storage.
        localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({ v: 1, boards: { ae64: [{ name: 'TabB', keys: [k0] }] } }));
        setSpy.mockClear();
        remSpy.mockClear();
        window.dispatchEvent(new StorageEvent('storage', { key: OWN_GROUPS_KEY }));
        expect(own1.groups.map((g) => g.name)).toEqual(['TabB']);
        expect(own2.groups.map((g) => g.name)).toEqual(['TabB']);
        expect(changes).toHaveBeenCalledTimes(1);
        expect(setSpy).not.toHaveBeenCalled();
        expect(remSpy).not.toHaveBeenCalled();

        // Identical storage event does not replace the ref (no extra watch trigger).
        window.dispatchEvent(new StorageEvent('storage', { key: OWN_GROUPS_KEY }));
        expect(changes).toHaveBeenCalledTimes(1);

        // Event for another key changes nothing.
        localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({ v: 1, boards: { ae64: [{ name: 'TabB2', keys: [k1] }] } }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'ae64.theme' }));
        expect(own1.groups.map((g) => g.name)).toEqual(['TabB']);
        expect(changes).toHaveBeenCalledTimes(1);

        // Dispose p2: p2 stops following storage events while p1 continues independently.
        disposePinia(p2);
        window.dispatchEvent(new StorageEvent('storage', { key: OWN_GROUPS_KEY }));
        expect(own1.groups.map((g) => g.name)).toEqual(['TabB2']);
        expect(own2.groups.map((g) => g.name)).toEqual(['TabB']);

        // Storage cleared (key: null) clears p1's groups.
        localStorage.clear();
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        expect(own1.groups).toEqual([]);

        // Refused write (persisted=false): storage events keep this session's list.
        setSpy.mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
        expect(own1.save('LocalOnly', [0])).not.toBeNull();
        expect(own1.groups.map((g) => g.name)).toEqual(['LocalOnly']);
        window.dispatchEvent(new StorageEvent('storage', { key: OWN_GROUPS_KEY }));
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        expect(own1.groups.map((g) => g.name)).toEqual(['LocalOnly']);
      } finally {
        stop();
      }
    } finally {
      disposePinia(p1);
      disposePinia(p2);
    }
  });

  it('V3: another tab changing the keys of a group (same name and same count) is followed by this tab', async () => {
    const device = await demo('max');
    const own = useOwnGroupsStore();
    expect(own.save('FPS', [0, 1])).toEqual({
      name: 'FPS',
      keys: [keyCoord(device.keys[0]), keyCoord(device.keys[1])],
    });

    const newKeys = [keyCoord(device.keys[2]), keyCoord(device.keys[3])];
    localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({
      v: 1,
      boards: { ae64: [{ name: 'FPS', keys: newKeys }] },
    }));
    window.dispatchEvent(new StorageEvent('storage', { key: OWN_GROUPS_KEY }));

    expect(own.groups).toEqual([{ name: 'FPS', keys: newKeys }]);
    expect(own.resolved[0].ids).toEqual([2, 3]);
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

  it('G9: Ctrl-click on a saved group on KeymapPage keeps focus inside the popover (data-keep-focus on OwnGroups)', async () => {
    await demo('max');
    useOwnGroupsStore().save('Move', [16, 29, 30, 31]);
    const keymap = useKeymapStore();
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<i />' } }] });
    w = mount(KeymapPage, { global: { plugins: [router], stubs: { KeyboardView: true } }, attachTo: document.body });
    await flushPromises();
    await keymap.load();
    await flushPromises();

    // No keys selected yet, so KeyPicker is not mounted until Ctrl-click selects the group.
    expect(w.find('.kp__search input').exists()).toBe(false);
    const ownBtn = w.get('[data-group="own"]');
    await ownBtn.trigger('click');
    await nextTick();
    const groupBtn = popButtons()[0];
    groupBtn.focus();
    groupBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    await flushPromises();

    expect(w.find('.kp__search input').exists()).toBe(true);
    expect(pop()).not.toBeNull();
    expect(pop()!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(groupBtn);
  });

  it('G10: the popover closes when another keyboard connects', async () => {
    const { device, ownBtn } = await mountWithBoard();
    await ownBtn().trigger('click');
    await nextTick();
    expect(pop()).not.toBeNull();

    await device.connectDemo('pro');
    await flushPromises();
    expect(pop()).toBeNull();
    expect(ownBtn().attributes('aria-expanded')).toBe('false');
  });

  it('R1: Popover re-places when its panel size changes without altering focus/scroll, clamps tall panels, disconnects on close/unmount, and skips missing ResizeObserver', async () => {
    interface TrackedRo { cb: ResizeObserverCallback; targets: Element[]; disconnected: boolean }
    const observers: TrackedRo[] = [];
    vi.stubGlobal('ResizeObserver', class {
      rec: TrackedRo;
      constructor(cb: ResizeObserverCallback) {
        this.rec = { cb, targets: [], disconnected: false };
        observers.push(this.rec);
      }
      observe(el: Element) { this.rec.targets.push(el); }
      unobserve() {}
      disconnect() { this.rec.disconnected = true; }
    });

    const origInnerH = window.innerHeight;
    const origInnerW = window.innerWidth;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    try {
      const anchor = document.createElement('button');
      document.body.appendChild(anchor);
      let rect = { top: 522, bottom: 550, left: 700, right: 800, width: 100, height: 28, x: 700, y: 522, toJSON: () => ({}) };
      vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(() => rect as DOMRect);

      const open = ref(false);
      let panelH = 194;
      w = mount(defineComponent({
        setup: () => () => h(Popover, {
          open: open.value,
          'onUpdate:open': (v: boolean) => { open.value = v; },
          anchor,
          title: 'Groups',
          width: 300,
        }, { default: () => h('input', { class: 'test-in' }) }),
      }), { attachTo: document.body });

      // 1. Opens below the anchor (top = 550 + 6 = 556).
      open.value = true;
      await nextTick();
      await nextTick();
      const el = pop()!;
      Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => panelH });
      expect(observers).toHaveLength(1);
      expect(observers[0].targets).toEqual([el]);
      expect(observers[0].disconnected).toBe(false);
      // Initial place ran with offsetHeight 0 in jsdom; fire RO with initial height 194.
      observers[0].cb([], {} as ResizeObserver);
      await nextTick();
      expect(el.style.top).toBe('556px');

      // Keep focus and scrollTop stable when panel grows and flips above.
      const input = el.querySelector<HTMLInputElement>('.test-in')!;
      input.focus();
      el.scrollTop = 42;
      panelH = 435;
      observers[0].cb([], {} as ResizeObserver);
      await nextTick();
      expect(el.style.top).toBe('81px'); // 522 - 6 - 435 = 81 (bottom 516, inside window)
      expect(document.activeElement).toBe(input);
      expect(el.scrollTop).toBe(42);

      // 2. Opened above, shrinking panel moves down so no gap remains.
      rect = { ...rect, top: 650, bottom: 678, y: 650 };
      panelH = 435;
      observers[0].cb([], {} as ResizeObserver);
      await nextTick();
      expect(el.style.top).toBe('209px'); // 650 - 6 - 435
      panelH = 276;
      observers[0].cb([], {} as ResizeObserver);
      await nextTick();
      expect(el.style.top).toBe('368px'); // 650 - 6 - 276 (bottom 644, 6px above anchor)

      // 3. Taller than both spaces -> clamped inside window [8, innerHeight - 8 - h].
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
      rect = { ...rect, top: 280, bottom: 308, y: 280 };
      panelH = 400;
      observers[0].cb([], {} as ResizeObserver);
      await nextTick();
      const clampedTop = parseFloat(el.style.top);
      expect(clampedTop).toBeGreaterThanOrEqual(8);
      expect(clampedTop + panelH).toBeLessThanOrEqual(600 - 8);

      // CSS keeps max-height and overflow-y: auto so tall content scrolls inside the panel.
      const popSrc = readFileSync(resolve('src/components/ui/Popover.vue'), 'utf8');
      expect(popSrc).toMatch(/max-height:\s*calc\(100vh - 16px\)/);
      expect(popSrc).toMatch(/overflow-y:\s*auto/);

      // 4. Closing disconnects the panel ResizeObserver.
      open.value = false;
      await nextTick();
      expect(observers[0].disconnected).toBe(true);

      // 5. Unmounting while open also disconnects ResizeObserver.
      open.value = true;
      await nextTick();
      await nextTick();
      expect(observers).toHaveLength(2);
      expect(observers[1].disconnected).toBe(false);
      w.unmount();
      w = null;
      expect(observers[1].disconnected).toBe(true);

      // 6. Missing ResizeObserver does not throw.
      vi.stubGlobal('ResizeObserver', undefined);
      const open2 = ref(true);
      w = mount(defineComponent({
        setup: () => () => h(Popover, { open: open2.value, anchor, title: 'NoRO', width: 300 }),
      }), { attachTo: document.body });
      await nextTick();
      await nextTick();
      expect(pop()).not.toBeNull();
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerH });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerW });
    }
  });

  it('R7: base.css sets transition-duration: 0s !important under prefers-reduced-motion so SelectionBar measures synchronously', () => {
    const css = readFileSync(resolve('src/styles/base.css'), 'utf8').replace(/\r\n/g, '\n');
    const match = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*)\}\s*$/);
    expect(match).not.toBeNull();
    expect(match![1]).toMatch(/transition-duration:\s*0s\s*!important;/);
    expect(match![1]).not.toMatch(/transition-duration:\s*0\.01ms/);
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

  it('V2: open popover shows a group saved in another tab at once and offers Replace for its name', async () => {
    const { device, sel, ownBtn } = await mountWithBoard();
    sel.selectMany([16, 29]);
    await ownBtn().trigger('click');
    await nextTick();
    expect(popButtons()).toHaveLength(0);

    await typeName('TabB');
    expect(popSaveBtn().textContent!.trim()).toBe(tr('sel.ownSave', { n: 2 }));

    localStorage.setItem(OWN_GROUPS_KEY, JSON.stringify({
      v: 1,
      boards: { ae64: [{ name: 'TabB', keys: [keyCoord(device.keys[0])] }] },
    }));
    window.dispatchEvent(new StorageEvent('storage', { key: OWN_GROUPS_KEY }));
    await nextTick();

    expect(popButtons()).toHaveLength(1);
    expect(popButtons()[0].textContent).toContain('TabB');
    expect(popSaveBtn().textContent!.trim()).toBe(tr('sel.ownReplace', { name: 'TabB' }));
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
