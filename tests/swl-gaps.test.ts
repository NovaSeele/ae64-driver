// Review checks for SWL step 1 and the step 3 core (2026-12-23): each one catches a change that nothing caught before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import SwitchTab from '../src/components/switch/SwitchTab.vue';
import SwitchPicker from '../src/components/performance/SwitchPicker.vue';
import { BaseTransport } from '../src/protocol';
import { sharedById } from '../src/data/sharedSwitches';
import { fallbackId } from '../src/data/customSwitch';
import type { CustomLike } from '../src/data/customSwitch';
import { switchCatalogFor } from '../src/protocol/switches';
import { t } from '../src/i18n/vi';
import { locale } from '../src/i18n/locale';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useSelectionStore } from '../src/stores/selection';
import { buildBookmarkCode } from '../src/swl/bookmark';
import { parsePasted, parseReturned } from '../src/swl/parse';
import { takePendingList } from '../src/swl/fragment';
import { buildSwitchPayload } from '../src/swl/send';

let w: ReturnType<typeof mount> | null = null;

vi.stubGlobal('ResizeObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
});

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
  locale.value = 'vi';
});

afterEach(async () => {
  w?.unmount();
  w = null;
  vi.useRealTimers();
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  localStorage.clear();
});

const axisList = (id: number, name: string) =>
  JSON.stringify({
    data: [{
      axis_name: name,
      axis_color: '#fff',
      type_name_en: 'X',
      aixsDetail: [{ axis_id: id, axis_range_max: 3500, axis_coefficient: 20000 }],
    }],
  });

const entry = (board: string, status: number, text: string) => ({
  request: { url: `https://api.xsyd.top/getAxisListV3?board_id=${board}`, headers: [] },
  response: { status, content: { text } },
});

const har = (...entries: unknown[]) => JSON.stringify({ log: { entries } });

describe('SWL gaps', () => {
  it('G-1: the id and travel of a listed switch with another coefficient is not that switch', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const perf = usePerformanceStore();
    await perf.load();
    const s = sharedById(12432)!;
    const id = device.keys[0].id;
    perf.values = {
      ...perf.values,
      [id]: {
        ...perf.values[id],
        axisV2Id: s.id,
        axisRangeMax: s.rangeMax,
        axisCoefficient: s.coefficient + 1,
      },
    };
    expect(perf.keySwitch(id)!.kind).toBe('unknown');
  });

  it('G-2: a board that does not answer 02 07 00 holds the connection up for 500 ms, not for the normal timeout', async () => {
    const spy = vi.spyOn(BaseTransport.prototype, 'readSwitchList');
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'silent' } });
    expect(device.connected).toBe(true);
    expect(spy.mock.calls).toEqual([[500]]);
  });

  it('G-3: a key in a mode the app does not know can still be looked at on a generic board', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const perf = usePerformanceStore();
    await perf.load();
    const id = device.keys[0].id;
    perf.values = {
      ...perf.values,
      [id]: { ...perf.values[id], mode: 9 as never },
    };
    w = mount(SwitchTab, {
      global: { plugins: [createRouter({ history: createMemoryHistory(), routes })] },
      attachTo: document.body,
    });
    await flushPromises();
    useSelectionStore().selectMany([id]);
    await flushPromises();
    const browse = w.findAll('button').find((b) => b.text() === t('swl.browse'))!;
    expect(browse.attributes('disabled')).toBeUndefined();
  });

  it('G-4: board_id=00000000 in the page address is no keyboard', () => {
    document.body.innerHTML = '<div id="app"></div>';
    const appEl = document.getElementById('app') as HTMLElement & { __vue_app__?: unknown };
    appEl.__vue_app__ = {
      config: {
        globalProperties: {
          $pinia: {
            state: {
              value: {
                performance: {
                  axisList: (JSON.parse(axisList(4112, 'A')) as { data: unknown }).data,
                },
              },
            },
          },
        },
      },
    };
    const assign = vi.fn();
    const alert = vi.fn();
    const code = buildBookmarkCode({
      returnTo: 'https://x.test/',
      token: 'a'.repeat(32),
      texts: { noKeyboard: 'NOKB', noList: 'NOLIST' },
    });
    new Function('document', 'location', 'performance', 'alert', code)(
      document,
      { host: 'hub.xsyd.top', assign },
      { getEntriesByType: () => [{ name: 'https://hub.xsyd.top/getAxisListV3?board_id=00000000' }] },
      alert,
    );
    expect(alert).toHaveBeenCalledWith('NOKB');
    expect(assign).not.toHaveBeenCalled();
  });

  it('G-5: a HAR gives the last good answer, and a zero board id counts as none', () => {
    const last = parsePasted(
      har(
        entry('0030000b', 200, axisList(4112, 'old')),
        entry('0030000c', 200, axisList(4128, 'new')),
        entry('0030000e', 500, axisList(4144, 'failed')),
      ),
      null,
    );
    expect(last).toMatchObject({ kind: 'list', board: '0030000c', rows: [{ id: 4128, name: 'new' }] });
    const zeroBoard = parsePasted(har(entry('00000000', 200, axisList(4112, 'A'))), '0030000f');
    expect(zeroBoard).toMatchObject({ kind: 'list', board: '0030000f', needsBoard: true });
  });

  it('G-6: the port of the source address is not sent (the service refuses it)', () => {
    const payload = buildSwitchPayload({
      kind: 'shape',
      board: '00300099',
      from: 'v2-dev.xsyd.top:8443',
      names: { a: ['b'] },
      token: '',
    })!;
    const body = JSON.parse(payload) as { from: string };
    expect(body.from).toBe('v2-dev.xsyd.top');
  });

  it('G-7: a custom switch that still names the old Starry Pupil id gets the new one, not the nearest travel', () => {
    const like = (id: number) => ({ curveFrom: { id } }) as unknown as CustomLike;
    const cat = switchCatalogFor('0030000d')!;
    expect(fallbackId(cat, like(2128), 3310)).toBe(18560);
    expect(fallbackId(cat, like(18560), 3310)).toBe(18560);
  });

  it('F-SWL1-2: a copy saved from the search results is shown, chosen and focused', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const perf = usePerformanceStore();
    await perf.load();
    w = mount(SwitchPicker, {
      props: { open: false, ids: [device.keys[0].id] },
      attachTo: document.body,
    });
    await w.setProps({ open: true });
    await flushPromises();
    const q = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    q.value = 'clacky';
    q.dispatchEvent(new Event('input'));
    await flushPromises();
    document.querySelector<HTMLElement>('[data-uid="r-wuque-ws-flux-clacky"]')!.click();
    await flushPromises();
    const btn = (text: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent!.trim() === text)!;
    btn(t('csw.copy')).click();
    await flushPromises();
    const name = document.querySelector<HTMLInputElement>('.csw-cols input[type="text"]')!;
    name.value = 'Ban cua toi';
    name.dispatchEvent(new Event('input'));
    await flushPromises();
    btn(t('csw.save')).click();
    await flushPromises();
    const saved = perf.customSwitches.at(-1)!;
    expect(saved.name).toBe('Ban cua toi');
    const tile = document.querySelector<HTMLElement>(`[data-uid="${saved.uid}"]`);
    expect(tile, 'the new switch is in the list').not.toBeNull();
    expect(tile!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(tile);
  });

  it('F-SWL3-1: the longest list the bookmark makes (400 rows, Chinese names) is read, though its address is over 64 KB', () => {
    const rows = Array.from({ length: 400 }, (_, i) => [4096 + i, 3500, 20000, `磁轴测试名称加长版本第${i}号`, '佳达隆', '#ffffff']);
    const json = JSON.stringify({
      s: 'everdriver.switch-list/1',
      t: 'a'.repeat(32),
      board: '00300099',
      from: 'hub.xsyd.top',
      kind: 'v2',
      rows,
    });
    expect(new TextEncoder().encode(json).byteLength).toBeLessThan(64 * 1024);
    expect(encodeURIComponent(json).length).toBeGreaterThan(64 * 1024);
    history.replaceState(null, '', `#swl=${encodeURIComponent(json)}`);
    window.dispatchEvent(new Event('hashchange'));
    expect(location.hash).toBe('#/performance?tab=switch');
    const got = parseReturned(takePendingList()!);
    expect(got.kind).toBe('list');
    expect(got.kind === 'list' && got.rows.length).toBe(400);
  });
});
