// Gap checks for the switch-list UI (review of bd1602e): a dialog that is already open when it is mounted, and the
// "remove this list" question of the picker. Both are used with the keyboard only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import Dialog from '../src/components/ui/Dialog.vue';
import SwitchCard from '../src/components/performance/SwitchCard.vue';
import SwitchListConfirmDialog from '../src/components/switch/SwitchListConfirmDialog.vue';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useSwitchListStore } from '../src/stores/switchList';
import { useFirmwareStore } from '../src/stores/firmware';
import { SWL_PENDING_KEY, getSwitchList, getSwitchListToken, saveSwitchList } from '../src/swl';
import { setLocale } from '../src/i18n/locale';

const wrappers: VueWrapper[] = [];
const keep = <T extends VueWrapper>(w: T): T => { wrappers.push(w); return w; };
const stubs = { transition: true };
const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (key: string, shiftKey = false) => {
  const ev = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(ev);
  return ev;
};
let pinia = createPinia();

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(async () => {
  for (const w of wrappers.splice(0)) w.unmount();
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
  Reflect.deleteProperty(document, 'visibilityState');
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('A dialog that is open from its first render', () => {
  it('G-8: takes the focus, keeps Tab inside and closes with Esc', async () => {
    const Host = defineComponent({
      components: { Dialog },
      setup: () => ({ open: ref(true) }),
      template: '<button id="behind">behind</button><Dialog v-model:open="open" title="T"><button id="in">in</button></Dialog>',
    });
    const w = keep(mount(Host, { attachTo: document.body, global: { stubs } }));
    await flushPromises();
    expect(document.activeElement).toBe(document.getElementById('in'));
    expect(press('Tab').defaultPrevented).toBe(true);
    expect(dialogs()[0].contains(document.activeElement)).toBe(true);
    press('Escape');
    await flushPromises();
    expect((w.vm as unknown as { open: boolean }).open).toBe(false);
    expect(dialogs()).toHaveLength(0);
  });

  it('G-9: a link from outside that is there when the page loads: the question has the focus, and Esc drops the list', async () => {
    const swl = useSwitchListStore();
    // The list is taken in before the app is mounted, as main.ts does.
    swl.pendingConfirm = {
      reason: 'foreign',
      parsed: { kind: 'list', board: '00990077', from: 'hub.xsyd.top', listKind: 'v2', token: 'f'.repeat(32), rows: [{ id: 16640, rangeUm: 3500, coefficient: 19000, name: 'A', group: 'TTC', color: '' }] },
    };
    keep(mount(SwitchListConfirmDialog, { attachTo: document.body, global: { plugins: [pinia], stubs } }));
    await flushPromises();
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0].contains(document.activeElement)).toBe(true);
    press('Escape');
    await flushPromises();
    expect(swl.pendingConfirm).toBeNull();
    expect(dialogs()).toHaveLength(0);
    expect(getSwitchList('00990077')).toBeNull();
  });
});

describe('The question about a list from outside', () => {
  it.each([['v2', false], ['v1', true]] as const)('U4: a %s list: it says that data will be sent: %s', async (listKind, says) => {
    useSwitchListStore().pendingConfirm = {
      reason: 'foreign',
      parsed: { kind: 'list', board: '00990077', from: 'hub.xsyd.top', listKind, token: 'f'.repeat(32), rows: [{ id: 16640, rangeUm: 3500, coefficient: 19000, name: 'A', group: 'TTC', color: '' }] },
    };
    keep(mount(SwitchListConfirmDialog, { attachTo: document.body, global: { plugins: [pinia], stubs } }));
    await flushPromises();
    expect(byId('swl-confirm-send-note') !== null).toBe(says);
  });
});

describe('Dialogs above each other', () => {
  const Two = defineComponent({
    components: { Dialog },
    setup: () => ({ low: ref(false), top: ref(false) }),
    template: '<button id="page">page</button><Dialog v-model:open="low" title="Low"><button id="l">l</button></Dialog><Dialog v-model:open="top" title="Top"><button id="t">t</button></Dialog>',
  });
  type V = { low: boolean; top: boolean };
  const z = () => [...document.querySelectorAll<HTMLElement>('.dlg')].map((d) => Number(d.style.zIndex));

  it('G-12: the lower one closing leaves the focus in the upper one', async () => {
    const w = keep(mount(Two, { attachTo: document.body, global: { stubs } }));
    const v = w.vm as unknown as V;
    document.getElementById('page')!.focus();
    v.low = true; await flushPromises();
    v.top = true; await flushPromises();
    expect(document.activeElement).toBe(document.getElementById('t'));
    v.low = false; await flushPromises();
    expect(document.activeElement).toBe(document.getElementById('t'));
  });

  it('G-13: the layer starts again once all are closed, so dialogs never climb over the toasts (200)', async () => {
    const w = keep(mount(Two, { attachTo: document.body, global: { stubs } }));
    const v = w.vm as unknown as V;
    v.low = true; await flushPromises();
    const first = z()[0];
    for (let i = 0; i < 3; i++) { v.low = false; await flushPromises(); v.low = true; await flushPromises(); }
    expect(z()).toEqual([first]);
    expect(first).toBeLessThan(200);
  });
});

describe('Sending a list', () => {
  const json = (board: string, kind: string, id = 16640) => JSON.stringify({ s: 'everdriver.switch-list/1', board, from: 'hub.xsyd.top', kind, rows: [[id, 3500, 19000, 'A', 'TTC', '']] });
  const ok = () => ({ status: 200, ok: true, text: async () => '{"ok":true}' }) as unknown as Response;

  it('G-14: a list of another board never carries the USB id of the connected keyboard; its own list does', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return ok(); }));
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const swl = useSwitchListStore();
    swl.paste(json('00990077', 'v1'));
    await flushPromises();
    swl.paste(json(device.info!.boardIdHex.toLowerCase(), 'v1'));
    await flushPromises();
    expect(bodies.map((b) => b.board)).toEqual(['00990077', device.info!.boardIdHex.toLowerCase()]);
    expect(bodies[0].vidPid).toBeNull();
    expect(String(bodies[1].vidPid)).toMatch(/^[0-9a-f]{4}:[0-9a-f]{4}$/i);
  });

  it.each(['v1', 'v2'])('G-15: an answer that comes late (%s) does not bring back a closed line or replace a newer one', async (kind) => {
    const answers: ((r: Response) => void)[] = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { answers.push(r); })));
    const swl = useSwitchListStore();
    swl.paste(json('00990077', kind));
    if (kind === 'v2') void swl.sendCurrent();
    await flushPromises();
    expect(answers).toHaveLength(1);
    swl.clearResult();
    answers[0](ok());
    await flushPromises();
    expect(swl.result).toBeNull();
    swl.paste(json('00990078', kind));
    if (kind === 'v2') void swl.sendCurrent();
    await flushPromises();
    swl.paste(json('00990079', 'v2'));
    const now = JSON.stringify(swl.result);
    answers[1](ok());
    await flushPromises();
    expect(JSON.stringify(swl.result)).toBe(now);
    expect(swl.sending).toBe(false);
  });
});

describe('Taking a list in', () => {
  const list = (board: string, token: string) => JSON.stringify({ s: 'everdriver.switch-list/1', t: token, board, from: 'hub.xsyd.top', kind: 'v2', rows: [[16640, 3500, 19000, 'A', 'TTC', '']] });

  it('G-16: a list that was in the address before the app started is taken by start()', () => {
    sessionStorage.setItem(SWL_PENDING_KEY, JSON.stringify({ at: Date.now(), raw: list('00990077', getSwitchListToken()) }));
    const swl = useSwitchListStore();
    swl.start();
    expect(swl.result?.kind).toBe('used');
    expect(getSwitchList('00990077')).not.toBeNull();
    expect(sessionStorage.getItem(SWL_PENDING_KEY)).toBeNull();
  });

  it('G-17: something unreadable that arrives while a question is open closes the question', () => {
    const swl = useSwitchListStore();
    sessionStorage.setItem(SWL_PENDING_KEY, JSON.stringify({ at: Date.now(), raw: list('00990077', 'f'.repeat(32)) }));
    swl.start();
    expect(swl.pendingConfirm?.reason).toBe('foreign');
    history.replaceState(null, '', '/#swl=%7Bbroken');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(swl.result).toEqual({ kind: 'unreadable' });
    expect(swl.pendingConfirm).toBeNull();
    history.replaceState(null, '', '/');
  });

  it('G-18: a firmware session without a connection (rescue) is not left for the maker’s page either', async () => {
    const device = useDeviceStore();
    const go = vi.fn();
    const fw = useFirmwareStore();
    fw.active = true;
    expect(device.transport).toBeNull();
    expect(await device.leaveForMaker(go)).toBe(false);
    expect(go).not.toHaveBeenCalled();
    fw.active = false;
    expect(await device.leaveForMaker(go)).toBe(true);
    expect(go).toHaveBeenCalledTimes(1);
  });
});

describe('Picker: "Xoá danh sách này"', () => {
  async function openAsk() {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await usePerformanceStore().load();
    const board = device.info!.boardIdHex.toLowerCase();
    saveSwitchList(board, { from: 'hub.xsyd.top', kind: 'v2', rows: [{ id: 16640, rangeUm: 3500, coefficient: 19000, name: 'A', group: 'TTC', color: '' }] });
    const Host = defineComponent({ components: { SwitchCard }, setup: () => ({ ids: [device.keys[0].id] }), template: '<SwitchCard :ids="ids" />' });
    const w = keep(mount(Host, { attachTo: document.body, global: { plugins: [pinia], stubs } }));
    await flushPromises();
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    byId('swl-remove-btn')!.focus();
    byId('swl-remove-btn')!.click();
    await flushPromises();
    expect(byId('swl-remove-confirm')).not.toBeNull();
    return board;
  }

  it('G-10: the question takes the focus on "Huỷ"; Esc closes the question only, and the list stays', async () => {
    const board = await openAsk();
    expect(document.activeElement).toBe(byId('swl-remove-cancel'));
    press('Escape');
    await flushPromises();
    expect(byId('swl-remove-confirm')).toBeNull();
    expect(dialogs()).toHaveLength(1);
    expect(document.activeElement).toBe(byId('swl-remove-btn'));
    expect(getSwitchList(board)).not.toBeNull();
  });

  it('G-11: "Huỷ" gives the focus back to the button that asked', async () => {
    await openAsk();
    byId('swl-remove-cancel')!.click();
    await flushPromises();
    expect(byId('swl-remove-confirm')).toBeNull();
    expect(document.activeElement).toBe(byId('swl-remove-btn'));
  });

  it('G-19: "Xoá" also takes the "Đã thêm…" line away, and a row out of range cannot be chosen by a click', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await usePerformanceStore().load();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();
    swl.paste(JSON.stringify({ s: 'everdriver.switch-list/1', board, from: 'hub.xsyd.top', kind: 'v2', rows: [[16640, 3500, 19000, 'Good one', 'TTC', ''], [16641, 9000, 19000, 'Too deep', 'TTC', '']] }));
    expect(swl.result?.kind).toBe('used');
    const Host = defineComponent({ components: { SwitchCard }, setup: () => ({ ids: [device.keys[0].id] }), template: '<SwitchCard :ids="ids" />' });
    const w = keep(mount(Host, { attachTo: document.body, global: { plugins: [pinia], stubs } }));
    await flushPromises();
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    const tile = (id: number) => document.querySelector<HTMLElement>(`.swp__list [data-swl-id="${id}"]`)!;
    const sum = () => document.querySelector('.swp__sum')!.textContent ?? '';
    tile(16641).click();
    await flushPromises();
    expect(sum()).not.toContain('Too deep');
    tile(16640).click();
    await flushPromises();
    expect(sum()).toContain('Good one');
    tile(16641).click();
    await flushPromises();
    expect(sum()).toContain('Good one');
    byId('swl-remove-btn')!.click();
    await flushPromises();
    byId('swl-remove-confirm-btn')!.click();
    await flushPromises();
    expect(getSwitchList(board)).toBeNull();
    expect(swl.result).toBeNull();
    expect(byId('switch-list-result')).toBeNull();
    expect(sum()).not.toContain('Good one');
  });

  it('G-20: a shared switch leaves "Dùng chung" only when the keyboard’s own row with that id can be chosen', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await usePerformanceStore().load();
    const board = device.info!.boardIdHex.toLowerCase();
    const Host = defineComponent({ components: { SwitchCard }, setup: () => ({ ids: [device.keys[0].id] }), template: '<SwitchCard :ids="ids" />' });
    const w = keep(mount(Host, { attachTo: document.body, global: { plugins: [pinia], stubs } }));
    await flushPromises();
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    const count = () => Number(document.querySelector('[role="tab"][data-id="shared"] .tabs__n')!.textContent);
    const own = (rangeUm: number) => saveSwitchList(board, { from: 'hub.xsyd.top', kind: 'v2', rows: [{ id: 12432, rangeUm, coefficient: 20500, name: 'Ice', group: 'GATERON', color: '' }] });
    const all = count();
    own(900);
    await flushPromises();
    expect(count()).toBe(all);
    own(3310);
    await flushPromises();
    expect(count()).toBe(all - 1);
  });
});

describe('The keyboard’s own list: names, tabs, arrow keys, search', () => {
  const row = (id: number, name: string, group: string, rangeUm = 3500) => ({ id, rangeUm, coefficient: 19000, name, group, color: '' });

  async function setup() {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const perf = usePerformanceStore();
    await perf.load();
    return { device, perf, board: device.info!.boardIdHex.toLowerCase(), id: device.keys[0].id };
  }
  async function openPicker(id: number) {
    const Host = defineComponent({ components: { SwitchCard }, setup: () => ({ ids: [id] }), template: '<SwitchCard :ids="ids" />' });
    const w = keep(mount(Host, { attachTo: document.body, global: { plugins: [pinia], stubs } }));
    await flushPromises();
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
  }

  it('G-21: a key has the name of a listed switch only when id, travel and coefficient are all the same; a listed pair is not offered for learning', async () => {
    const { perf, board, id } = await setup();
    saveSwitchList(board, { from: 'hub.xsyd.top', kind: 'v2', rows: [row(20001, 'Own', 'TTC')] });
    const put = (axisV2Id: number, axisRangeMax: number, axisCoefficient: number) => { perf.values = { ...perf.values, [id]: { ...perf.values[id], axisV2Id, axisRangeMax, axisCoefficient } }; };
    put(20001, 3500, 19000);
    expect(perf.keySwitch(id)?.kind).toBe('imported');
    expect(perf.learnable(id)).toBeNull();
    put(20001, 3501, 19000);
    expect(perf.keySwitch(id)?.kind).not.toBe('imported');
    put(20001, 3500, 19001);
    expect(perf.keySwitch(id)?.kind).not.toBe('imported');
  });

  it('G-22: when a new list has no switch of the open maker, the first maker of the new list is shown', async () => {
    const { board, id } = await setup();
    saveSwitchList(board, { from: 'hub.xsyd.top', kind: 'v2', rows: [row(20001, 'One', 'TTC')] });
    await openPicker(id);
    expect(document.querySelectorAll('.swp__list .sw-opt')).toHaveLength(1);
    saveSwitchList(board, { from: 'hub.xsyd.top', kind: 'v2', rows: [row(20002, 'Two', 'GATERON'), row(20003, 'Three', 'GATERON')] });
    await flushPromises();
    expect(document.querySelectorAll('.swp__list .sw-opt')).toHaveLength(2);
  });

  it('U5: makers with the same shown name share one tab', async () => {
    const { board, id } = await setup();
    saveSwitchList(board, {
      from: 'hub.xsyd.top',
      kind: 'v2',
      rows: [
        row(20001, 'One', 'Gateron'),
        row(20002, 'Two', 'GATERON'),
        row(20003, 'Three', 'gateron'),
        row(20004, 'Four', 'Gateron'),
        row(20005, 'Five', 'GATERON'),
        row(20006, 'Six', 'Other'),
        row(20007, 'Seven', ''),
      ],
    });
    await openPicker(id);
    const labels = [...document.querySelectorAll('.swp__subtabs [role="tab"]')].map((e) => e.textContent!.replace(/\s*\d+\s*$/, '').trim());
    expect(labels).toEqual(['Gateron', 'Khác']);
    expect(document.querySelectorAll('.swp__list .sw-opt')).toHaveLength(5);
  });

  it('G-23: arrow keys skip a row out of range, in the tab and in the search; the search counts own rows', async () => {
    const { board, id } = await setup();
    saveSwitchList(board, { from: 'hub.xsyd.top', kind: 'v2', rows: [row(20001, 'Zzq one', 'TTC'), row(20002, 'Zzq deep', 'TTC', 9000), row(20003, 'Zzq two', 'TTC')] });
    await openPicker(id);
    const on = () => document.activeElement?.getAttribute('data-swl-id');
    document.querySelector<HTMLElement>('.swp__list [data-swl-id="20001"]')!.click();
    document.querySelector<HTMLElement>('.swp__list [data-swl-id="20001"]')!.focus();
    press('ArrowRight');
    await flushPromises();
    expect(on()).toBe('20003');
    const q = document.querySelector<HTMLInputElement>('.csw-search__in')!;
    q.value = 'zzq'; q.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    expect(byId('search-status')!.textContent!.trim()).toBe('Tìm thấy 3 switch');
    document.querySelector<HTMLElement>('.csw-radios [data-swl-id="20001"]')!.click();
    document.querySelector<HTMLElement>('.csw-radios [data-swl-id="20001"]')!.focus();
    press('ArrowRight');
    await flushPromises();
    expect(on()).toBe('20003');
  });
});
