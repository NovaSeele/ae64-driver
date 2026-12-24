// Own-list switch display names, maker tabs, search, raw preservation on copy/file/send,
// stored lists, AE64 Max/Pro invariance, and guard against raw row.name/row.group reads in .vue files.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import * as fs from 'node:fs';
import * as path from 'node:path';

import fixture from './fixtures/su66max-own-list.json';
import SwitchCard from '../src/components/performance/SwitchCard.vue';
import { swatchForKeySwitch, swatchForOwnRow } from '../src/components/performance/switchGroups';
import SwitchTab from '../src/components/switch/SwitchTab.vue';
import SwitchListResult from '../src/components/switch/SwitchListResult.vue';
import { installPerfTabGuard, routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSwitchListStore } from '../src/stores/switchList';
import { useToast } from '../src/components/ui/toast';
import {
  SWL_LIST_SCHEMA,
  SWL_STORE_SCHEMA,
  ownListTabs,
  ownRowDisplay,
  ownRowMatches,
  saveSwitchList,
  serializeForCopy,
  switchListKey,
} from '../src/swl';
import type { SwlRow, SwlRowTuple } from '../src/swl';
import { OTHER_TAB, makerOfGroup, makerTabs, switchBrand, switchImage, switchName } from '../src/data/switchDisplay';
import { SHARED_SWITCHES, sharedById } from '../src/data/sharedSwitches';
import { foldText } from '../src/data/customSwitch';
import * as kbiSave from '../src/kbi/save';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

interface FixtureRow {
  row: SwlRowTuple;
  shownName: string;
  shownBrand: string | null;
}

const FIXTURE_ROWS = fixture.rows as FixtureRow[];
const FIXTURE_TABS = fixture.tabs as [string, number][];
const BOARD = fixture.board;

function tupleToRow(tuple: SwlRowTuple): SwlRow {
  const [id, rangeUm, coefficient, name, group, color] = tuple;
  return { id, rangeUm, coefficient, name, group, color };
}

const SU66_ROWS: SwlRow[] = FIXTURE_ROWS.map((r) => tupleToRow(r.row));
const STARRY_ROW = SU66_ROWS.find((r) => r.id === 18560)!;
const JADE_ROW = SU66_ROWS.find((r) => r.id === 4112)!;
const UR_ICE = sharedById(12432)!;

let wrappers: VueWrapper[] = [];
let restorePoll: (() => void) | null = null;
let activePinia = createPinia();

function keep<T extends VueWrapper>(w: T): T {
  wrappers.push(w);
  return w;
}

function makeRouter() {
  const r = createRouter({ history: createMemoryHistory(), routes });
  installPerfTabGuard(r);
  return r;
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

async function setupGeneric(boardHex = BOARD) {
  const device = useDeviceStore();
  await device.connectGenericMock('g60', { latencyMs: 0 });
  if (device.info) device.info.boardIdHex = boardHex;
  const perf = usePerformanceStore();
  await perf.load();
  return { device, perf };
}

function setAllKeysTriple(perf: ReturnType<typeof usePerformanceStore>, id: number, rangeUm: number, coefficient: number) {
  const next = { ...perf.values };
  for (const k of Object.keys(next)) {
    const num = Number(k);
    next[num] = { ...next[num], axisV2Id: id, axisRangeMax: rangeUm, axisCoefficient: coefficient };
  }
  perf.values = next;
}

beforeEach(() => {
  activePinia = createPinia();
  setActivePinia(activePinia);
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  useToast().items.value = [];
  restorePoll = pauseProfilePoll();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 960 } }]); }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  for (const w of wrappers.splice(0)) {
    try { w.unmount(); } catch { /* already unmounted */ }
  }
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
  restorePoll?.();
  restorePoll = null;
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SU66 Max 77-row own list in mounted SwitchPicker', () => {
  it('search finds "starry", "huano", "star eye", "星瞳", and "nezha" each exactly once', async () => {
    const { device } = await setupGeneric(BOARD);
    saveSwitchList(BOARD, { from: 'v2-dev.xsyd.top', kind: 'v2', rows: SU66_ROWS });

    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();

    const search = document.body.querySelector<HTMLInputElement>('.csw-search__in')!;
    const cases: [string, number, string][] = [
      ['starry', 18560, 'Starry Pupil'],
      ['huano', 18560, 'Starry Pupil'],
      ['star eye', 18560, 'Starry Pupil'],
      ['星瞳', 18560, 'Starry Pupil'],
      ['nezha', 14976, 'Nezha'],
    ];

    for (const [q, expectedId, expectedName] of cases) {
      search.value = q;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await flushPromises();
      const tiles = [...document.body.querySelectorAll<HTMLElement>('.csw-radios .sw-opt[data-swl-id]')];
      const matches = tiles.filter((el) => Number(el.dataset.swlId) === expectedId);
      expect(matches, `search "${q}" should find id ${expectedId} once`).toHaveLength(1);
      expect(tiles, `search "${q}" should match only one own-list row`).toHaveLength(1);
      expect(matches[0].querySelector('.sw-opt__name')?.textContent?.trim(), `search "${q}" name`).toBe(expectedName);
      expect(matches[0].querySelector('.sw-opt__name')?.getAttribute('title'), `search "${q}" title`).toBe(expectedName);
      const eyebrow = matches[0].querySelector('.sw-opt__brand')?.textContent?.trim() ?? null;
      expect(eyebrow, `search "${q}" eyebrow`).toBe(expectedId === 18560 ? 'HUANO' : null);
    }
  });

  it('mounts all 77 rows across the expected tabs with shown names, titles, and eyebrows in Khác', async () => {
    const { device } = await setupGeneric(BOARD);
    saveSwitchList(BOARD, { from: 'v2-dev.xsyd.top', kind: 'v2', rows: SU66_ROWS });

    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();

    const subTabs = [...document.body.querySelectorAll<HTMLElement>('.swp__subtabs [role="tab"]')];
    expect(subTabs.map((el) => [el.dataset.id, Number(el.querySelector('.tabs__n')?.textContent)])).toEqual(FIXTURE_TABS);
    expect(subTabs.at(-1)?.dataset.id).toBe(OTHER_TAB);

    const expectedById = new Map(FIXTURE_ROWS.map((r) => [r.row[0], r]));
    const seenIds = new Set<number>();

    for (const tabEl of subTabs) {
      tabEl.click();
      await flushPromises();
      const tabId = tabEl.dataset.id!;
      const tiles = [...document.body.querySelectorAll<HTMLElement>('.swp__list .sw-opt[data-swl-id]')];
      expect(tiles).toHaveLength(Number(tabEl.querySelector('.tabs__n')?.textContent));

      for (const tile of tiles) {
        const id = Number(tile.dataset.swlId);
        seenIds.add(id);
        const want = expectedById.get(id)!;
        const nameEl = tile.querySelector<HTMLElement>('.sw-opt__name')!;
        expect(nameEl.textContent?.trim(), `id ${id} name`).toBe(want.shownName);
        expect(nameEl.getAttribute('title'), `id ${id} title`).toBe(want.shownName);

        const brandEl = tile.querySelector<HTMLElement>('.sw-opt__brand');
        if (tabId === OTHER_TAB) {
          if (want.shownBrand) {
            expect(brandEl?.textContent?.trim(), `id ${id} eyebrow in Khác`).toBe(want.shownBrand);
          } else {
            expect(brandEl, `id ${id} should have no eyebrow in Khác`).toBeNull();
          }
        } else if (want.shownBrand && want.shownBrand.toLowerCase() !== tabId.toLowerCase()) {
          expect(brandEl?.textContent?.trim(), `id ${id} aliased eyebrow`).toBe(want.shownBrand);
        } else {
          expect(brandEl, `id ${id} should have no redundant eyebrow in ${tabId}`).toBeNull();
        }
      }
    }

    expect(seenIds.size).toBe(77);
  });

  it('shows Starry Pupil / HUANO across card, key aria, picker tile, aria-label, chosen line, "from" line, and return dialog; reopens on its tab', async () => {
    installLocks();
    try {
      const { device, perf } = await setupGeneric(BOARD);
      const mock = device.transport as unknown as {
        storage: {
          ram: { axis: Map<string, { axisV2Id: number; axisRangeMax: number; axisCoefficient: number }> };
          flash: { axis: Map<string, { axisV2Id: number; axisRangeMax: number; axisCoefficient: number }> };
        };
      };
      for (const k of device.keys) {
        const pk = `${k.row}:${k.col}`;
        for (const bank of [mock.storage.ram, mock.storage.flash]) {
          const ax = bank.axis.get(pk);
          if (ax) {
            ax.axisV2Id = STARRY_ROW.id;
            ax.axisRangeMax = STARRY_ROW.rangeUm;
            ax.axisCoefficient = STARRY_ROW.coefficient;
          }
        }
      }
      const mkbw = useMkbwStore();
      await waitForAutoWrites(mkbw);
      await perf.load(true);
      saveSwitchList(BOARD, { from: 'v2-dev.xsyd.top', kind: 'v2', rows: SU66_ROWS });
      await flushPromises();

      const tabW = keep(mount(SwitchTab, {
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();

      // SwitchTab map row + SwitchCard single group
      expect(tabW.find('.swp__name').text()).toBe('Starry Pupil');
      expect(tabW.find('.swp__meta').text()).toContain('HUANO');
      expect(tabW.find('.swp__name').text()).not.toContain('星瞳');

      // Keyboard key aria-label (from nameOfKey -> KeyboardView :status)
      const firstKeyBtn = tabW.find<HTMLElement>('.kb button[aria-label]');
      expect(firstKeyBtn.attributes('aria-label')).toContain('Starry Pupil');
      expect(firstKeyBtn.attributes('aria-label')).not.toContain('星瞳');

      // Select all keys via the map row -> SwitchCard shows Starry Pupil / HUANO
      await tabW.find('.swp__row').trigger('click');
      await flushPromises();
      expect(tabW.find('.swc__name').text()).toBe('Starry Pupil');
      expect(tabW.find('.swc__name').attributes('title')).toBe('Starry Pupil');
      expect(tabW.find('.swc__meta').text()).toContain('HUANO');
      expect(tabW.find('.swc__meta').text()).not.toContain(t('sw.groupOther'));

      // Open SwitchPicker -> opens directly on Khác tab holding Starry Pupil (in use!)
      await tabW.findAll('.swc__foot button')[0].trigger('click');
      await flushPromises();
      const selectedSubTab = document.body.querySelector<HTMLElement>('.swp__subtabs [role="tab"][aria-selected="true"]')!;
      expect(selectedSubTab.dataset.id).toBe(OTHER_TAB);

      const starryTile = document.body.querySelector<HTMLElement>('.swp__list [data-swl-id="18560"]')!;
      expect(starryTile.querySelector('.sw-opt__name')?.textContent?.trim()).toBe('Starry Pupil');
      expect(starryTile.querySelector('.sw-opt__name')?.getAttribute('title')).toBe('Starry Pupil');
      expect(starryTile.querySelector('.sw-opt__brand')?.textContent?.trim()).toBe('HUANO');
      expect(starryTile.getAttribute('aria-label')).toContain('Starry Pupil');
      expect(starryTile.getAttribute('aria-label')).toContain('HUANO');

      // Click Starry Pupil -> chosen line shows Starry Pupil and HUANO
      starryTile.click();
      await flushPromises();
      const sumText = document.body.querySelector('.swp__sum')?.textContent ?? '';
      expect(sumText).toContain('Starry Pupil');
      expect(sumText).toContain('HUANO');

      // Switch to Gateron tab and click Magnetic Jade -> "from" line shows Starry Pupil -> Magnetic Jade
      document.body.querySelector<HTMLElement>('.swp__subtabs [role="tab"][data-id="Gateron"]')!.click();
      await flushPromises();
      document.body.querySelector<HTMLElement>(`.swp__list [data-swl-id="${JADE_ROW.id}"]`)!.click();
      await flushPromises();
      const changeText = document.body.querySelector('.swp__change')?.textContent ?? '';
      expect(changeText).toContain('Starry Pupil');
      expect(changeText).toContain('Magnetic Jade');

      // Close picker
      document.body.querySelector<HTMLButtonElement>('.dlg__foot button')!.click();
      await flushPromises();

      // Now test Return dialog: write Magnetic Jade via generic switch op on key 0 (from Starry Pupil)
      const k0 = device.keys[0];
      const plan = perf.planGenericSwitch([k0.id], {
        origin: 'list',
        rangeUm: JADE_ROW.rangeUm,
        coefficient: JADE_ROW.coefficient,
        assign: null,
      });
      const res = await perf.applyGenericSwitch(plan, { replaced: false });
      expect(res.ok).toBe(true);
      await flushPromises();

      // Mount SwitchCard on key 0 and open Return dialog
      const cardW = keep(mount(SwitchCard, {
        props: { ids: [k0.id] },
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();
      await cardW.find('[data-testid="switch-return-btn"]').trigger('click');
      await flushPromises();

      const returnRows = document.body.querySelector('[data-testid="switch-return-rows"]')?.textContent ?? '';
      expect(returnRows).toContain('Magnetic Jade');
      expect(returnRows).toContain('Starry Pupil');
      expect(returnRows).not.toContain('星瞳');
      expect(returnRows).not.toContain('磁玉');
    } finally {
      removeLocks();
    }
  });

  it('copy, save file, and send still carry raw Chinese text 星瞳轴', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const saveSpy = vi.spyOn(kbiSave, 'saveFile').mockImplementation(() => undefined);
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => ({
      status: 200,
      ok: true,
      text: vi.fn(async () => JSON.stringify({ ok: true })),
    }) as unknown as Response);
    vi.stubGlobal('fetch', fetchSpy);

    await setupGeneric(BOARD);
    const swl = useSwitchListStore();
    const resW = keep(mount(SwitchListResult, { props: { showCopy: true }, attachTo: document.body }));

    swl.paste(JSON.stringify({
      s: SWL_LIST_SCHEMA,
      board: BOARD,
      from: 'v2-dev.xsyd.top',
      kind: 'v2',
      rows: [STARRY_ROW].map((r) => [r.id, r.rangeUm, r.coefficient, r.name, r.group, r.color]),
    }));
    await flushPromises();

    // 1. Copy list
    await resW.find('[data-testid="swl-copy-list-btn"]').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain('星瞳轴');
    expect(writeText.mock.calls[0][0]).not.toContain('Starry Pupil');
    expect(serializeForCopy((swl.result as { parsed: Parameters<typeof serializeForCopy>[0] }).parsed)).toContain('星瞳轴');

    // 2. Send to server
    await resW.find('[data-testid="swl-share-btn"]').trigger('click');
    await flushPromises();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = String(fetchSpy.mock.calls[0][1]?.body ?? '');
    expect(sentBody).toContain('星瞳轴');
    expect(sentBody).not.toContain('Starry Pupil');

    // 3. Save file (when send fails)
    swl.paste(JSON.stringify({
      s: SWL_LIST_SCHEMA,
      board: BOARD,
      from: 'v2-dev.xsyd.top',
      kind: 'v1',
      rows: [[18560, 3600, 20224, '星瞳轴', 'other', '#ffffff']],
    }));
    fetchSpy.mockResolvedValueOnce({ status: 500, ok: false, text: vi.fn(async () => '{}') } as unknown as Response);
    await flushPromises();
    // Force a failed send so save-file button appears
    swl.clearResult();
    fetchSpy.mockResolvedValueOnce({ status: 500, ok: false, text: vi.fn(async () => '{}') } as unknown as Response);
    swl.paste(JSON.stringify({
      s: SWL_LIST_SCHEMA,
      board: BOARD,
      from: 'v2-dev.xsyd.top',
      kind: 'v1',
      rows: [[18560, 3600, 20224, '星瞳轴', 'other', '#fafafa']],
    }));
    await flushPromises();
    await resW.find('[data-testid="swl-save-btn"]').trigger('click');
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy.mock.calls[0][1]).toContain('星瞳轴');
    expect(saveSpy.mock.calls[0][1]).not.toContain('Starry Pupil');
  });

  it('shows a pre-existing stored list (written before this fix) properly with zero network fetches', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    // Pre-populate localStorage directly in exact old raw format before connecting
    localStorage.setItem(switchListKey(BOARD), JSON.stringify({
      schema: SWL_STORE_SCHEMA,
      at: 1735000000000,
      from: 'v2-dev.xsyd.top',
      kind: 'v2',
      source: 'server',
      rows: FIXTURE_ROWS.map((r) => r.row),
    }));

    const { device, perf } = await setupGeneric(BOARD);
    setAllKeysTriple(perf, STARRY_ROW.id, STARRY_ROW.rangeUm, STARRY_ROW.coefficient);
    await flushPromises();

    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(w.find('.swc__name').text()).toBe('Starry Pupil');
    expect(w.find('.swc__meta').text()).toContain('HUANO');
  });

  it('keeps AE64 Max and AE64 Pro unchanged', async () => {
    for (const kind of ['max', 'pro'] as const) {
      const device = useDeviceStore();
      await device.connectDemo(kind);
      const perf = usePerformanceStore();
      await perf.load();

      const w = keep(mount(SwitchCard, {
        props: { ids: [device.keys[0].id] },
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();

      const ks = perf.keySwitch(device.keys[0].id)!;
      expect(ks.kind).toBe('catalog');
      if (ks.kind === 'catalog') {
        expect(w.find('.swc__name').text()).toBe(switchName(ks.entry));
      }

      await w.findAll('.swc__foot button')[0].trigger('click');
      await flushPromises();
      const subTabs = [...document.body.querySelectorAll<HTMLElement>('.swp__subtabs [role="tab"]')];
      expect(subTabs.map((el) => el.dataset.id)).toEqual(['Gateron', 'TTC', 'Unionwell', 'Everglide', OTHER_TAB]);
      w.unmount();
      document.body.innerHTML = '';
      await device.disconnect({ flush: false });
      await flushPromises();
    }
  });

  it('handles same-id differsFromShared, unknown id, empty name, and case-merged groups in mounted picker', async () => {
    const { device, perf } = await setupGeneric(BOARD);
    const rows: SwlRow[] = [
      // Same id, other numbers, same raw name -> catalog name + differsFromShared tag
      { id: 18560, rangeUm: 3500, coefficient: 20000, name: '星瞳轴', group: 'other', color: '' },
      // Same id, other numbers, other name -> raw name + differsFromShared tag
      { id: UR_ICE.id, rangeUm: 3500, coefficient: 20000, name: 'Custom Renamed', group: 'other', color: '' },
      // Empty name, known id + exact numbers -> catalog name
      { id: 4112, rangeUm: 3430, coefficient: 22800, name: '', group: '', color: '' },
      // Empty name, unknown id -> sw.unknownRow fallback
      { id: 29999, rangeUm: 3500, coefficient: 20000, name: '', group: '', color: '' },
    ];
    saveSwitchList(BOARD, { from: 'v2-dev.xsyd.top', kind: 'v2', rows });
    setAllKeysTriple(perf, 29999, 3500, 20000);
    await flushPromises();

    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();
    // Empty unknown name on card falls back to sw.unknown
    expect(w.find('.swc__name').text()).toBe(t('sw.unknown'));

    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();

    const tile18560 = document.body.querySelector<HTMLElement>('.swp__list [data-swl-id="18560"]')!;
    expect(tile18560.querySelector('.sw-opt__name')?.textContent?.trim()).toBe('Starry Pupil');
    expect(tile18560.querySelector('[data-testid="swl-differs-tag"]')?.textContent?.trim()).toBe(t('swl.rowDiffers'));

    const tile12432 = document.body.querySelector<HTMLElement>(`.swp__list [data-swl-id="${UR_ICE.id}"]`)!;
    expect(tile12432.querySelector('.sw-opt__name')?.textContent?.trim()).toBe('Custom Renamed');
    expect(tile12432.querySelector('[data-testid="swl-differs-tag"]')?.textContent?.trim()).toBe(t('swl.rowDiffers'));

    const tile4112 = document.body.querySelector<HTMLElement>('.swp__list [data-swl-id="4112"]')!;
    expect(tile4112.querySelector('.sw-opt__name')?.textContent?.trim()).toBe('Magnetic Jade');

    const tile29999 = document.body.querySelector<HTMLElement>('.swp__list [data-swl-id="29999"]')!;
    const fallback = t('sw.unknownRow', { id: 29999 });
    expect(tile29999.querySelector('.sw-opt__name')?.textContent?.trim()).toBe(fallback);
    expect(tile29999.querySelector('.sw-opt__name')?.getAttribute('title')).toBe(fallback);
  });

  it('opens on the TTC tab for an in-use TTC switch and switches to Unionwell after picking a Unionwell search result and clearing search', async () => {
    const { device, perf } = await setupGeneric(BOARD);
    saveSwitchList(BOARD, { from: 'v2-dev.xsyd.top', kind: 'v2', rows: SU66_ROWS });
    // 8208 / 3420 / 20500 = King (KOM) in TTC tab (not the default "other" tab)
    setAllKeysTriple(perf, 8208, 3420, 20500);
    await flushPromises();

    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();

    const activeTab = () => document.body.querySelector<HTMLElement>('.swp__subtabs [role="tab"][aria-selected="true"]');
    expect(activeTab()?.dataset.id).toBe('TTC');
    const ttcTile = document.body.querySelector<HTMLElement>('.swp__list [data-swl-id="8208"]');
    expect(ttcTile).not.toBeNull();
    expect(ttcTile?.querySelector('.sw-opt__tag')?.textContent?.trim()).toBe(t('sw.inUse'));
    expect(ttcTile?.getAttribute('tabindex')).toBe('0');

    // Search for a Unionwell switch (13088 Polar Pro+), choose it, then clear the search -> active tab becomes Unionwell
    const search = document.body.querySelector<HTMLInputElement>('.csw-search__in')!;
    search.value = 'Polar Pro+';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();

    const searchTile = document.body.querySelector<HTMLElement>('.csw-radios .sw-opt[data-swl-id="13088"]')!;
    searchTile.click();
    await flushPromises();
    expect(searchTile.getAttribute('aria-checked')).toBe('true');

    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();

    expect(activeTab()?.dataset.id).toBe('Unionwell');
    const unionTile = document.body.querySelector<HTMLElement>('.swp__list [data-swl-id="13088"]');
    expect(unionTile).not.toBeNull();
    expect(unionTile?.getAttribute('aria-checked')).toBe('true');
  });

  it('shows catalog names in SwitchCard multi-switch rows (rowName) when selected keys hold Starry Pupil and Magnetic Jade', async () => {
    const { device, perf } = await setupGeneric(BOARD);
    saveSwitchList(BOARD, { from: 'v2-dev.xsyd.top', kind: 'v2', rows: SU66_ROWS });
    const k0 = device.keys[0].id;
    const k1 = device.keys[1].id;
    perf.values = {
      ...perf.values,
      [k0]: { ...perf.values[k0], axisV2Id: STARRY_ROW.id, axisRangeMax: STARRY_ROW.rangeUm, axisCoefficient: STARRY_ROW.coefficient },
      [k1]: { ...perf.values[k1], axisV2Id: JADE_ROW.id, axisRangeMax: JADE_ROW.rangeUm, axisCoefficient: JADE_ROW.coefficient },
    };
    await flushPromises();

    const w = keep(mount(SwitchCard, {
      props: { ids: [k0, k1] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    const rows = w.findAll('.swc__rows .swc__row');
    expect(rows).toHaveLength(2);
    const names = rows.map((r) => r.find('.swc__name').text());
    const titles = rows.map((r) => r.find('.swc__name').attributes('title'));
    expect([...names].sort()).toEqual(['Magnetic Jade', 'Starry Pupil']);
    expect([...titles].sort()).toEqual(['Magnetic Jade', 'Starry Pupil']);
  });
});

describe('Pure helpers: makerOfGroup, makerTabs, ownRowDisplay, ownRowMatches, ownListTabs', () => {
  it('makerOfGroup trims, maps empty / other (any case) to null, and applies groupName', () => {
    expect(makerOfGroup('')).toBeNull();
    expect(makerOfGroup('   ')).toBeNull();
    expect(makerOfGroup('other')).toBeNull();
    expect(makerOfGroup('Other')).toBeNull();
    expect(makerOfGroup('  OTHER  ')).toBeNull();
    expect(makerOfGroup('GATERON')).toBe('Gateron');
    expect(makerOfGroup('JIANGWAN')).toBe('Everglide');
    expect(makerOfGroup('  TTC  ')).toBe('TTC');
    expect(makerOfGroup('CustomMaker')).toBe('CustomMaker');
  });

  it('makerTabs accepts a custom makerOf callback and aliases KTEK (TTC) into TTC', () => {
    const items = [
      { key: 'a', maker: 'TTC' },
      { key: 'b', maker: 'TTC' },
      { key: 'c', maker: 'TTC' },
      { key: 'd', maker: 'TTC' },
      { key: 'e', maker: 'KTEK (TTC)' },
      { key: 'f', maker: null },
    ];
    const tabs = makerTabs(items, (x) => x.maker);
    expect(tabs.map((t) => [t.id, t.label, t.entries.length])).toEqual([
      ['TTC', 'TTC', 5],
      [OTHER_TAB, null, 1],
    ]);
  });

  it('resolves all 77 SU66 Max fixture rows via ownRowDisplay and groups them into exact fixture tabs', () => {
    expect(FIXTURE_ROWS).toHaveLength(77);
    for (const item of FIXTURE_ROWS) {
      const row = tupleToRow(item.row);
      const d = ownRowDisplay(row);
      expect(d.name, `id ${row.id} name`).toBe(item.shownName);
      expect(d.maker, `id ${row.id} maker`).toBe(item.shownBrand);
      expect(d.known, `id ${row.id} known`).toBe(row.id !== 14976);
    }

    const tabs = ownListTabs(SU66_ROWS);
    expect(tabs.map((t) => [t.id, t.entries.length])).toEqual(FIXTURE_TABS);
    expect(tabs.at(-1)?.id).toBe(OTHER_TAB);
    expect(tabs.at(-1)?.label).toBeNull();

    // 14976 is display-only: never in SHARED_SWITCHES or switch-display.json
    expect(sharedById(14976)).toBeUndefined();
    expect(SHARED_SWITCHES.some((s) => s.id === 14976)).toBe(false);
    expect(switchBrand(14976)).toBeNull();
  });

  it('ownRowMatches finds "huano", "nezha", "星瞳", "starry", and "star eye" each exactly once on the 77-row list', () => {
    const cases: [string, number][] = [
      ['huano', 18560],
      ['nezha', 14976],
      ['星瞳', 18560],
      ['starry', 18560],
      ['star eye', 18560],
    ];
    for (const [q, id] of cases) {
      const found = SU66_ROWS.filter((r) => ownRowMatches(r, foldText(q)));
      expect(found.map((r) => r.id), `ownRowMatches "${q}"`).toEqual([id]);
    }
    // Raw group still searchable (Jiang Wan on 19504)
    expect(SU66_ROWS.filter((r) => ownRowMatches(r, foldText('jiang wan'))).map((r) => r.id)).toEqual([19504]);
  });

  it('handles same-id cases, unknown id, empty names (known and not known), and 14976 with another name', () => {
    // Same id, other numbers, same raw name -> known (catalog name/brand)
    expect(ownRowDisplay({ id: 18560, rangeUm: 3500, coefficient: 20000, name: ' 星瞳轴 ', group: 'other' })).toEqual({
      name: 'Starry Pupil',
      maker: 'HUANO',
      known: true,
    });
    // Same id, other numbers, other name -> NOT known (raw name, no switchAka match)
    const collided = { id: 18560, rangeUm: 3500, coefficient: 20000, name: 'Other Axis', group: 'Acme' };
    expect(ownRowDisplay(collided)).toEqual({ name: 'Other Axis', maker: 'Acme', known: false });
    expect(ownRowMatches(collided, foldText('star eye'))).toBe(false);
    expect(ownRowMatches(collided, foldText('starry'))).toBe(false);
    expect(ownRowMatches(collided, foldText('other axis'))).toBe(true);

    // Same id, SAME range, OTHER coefficient, other name -> NOT known (both range AND coefficient must match)
    expect(ownRowDisplay({ id: 18560, rangeUm: 3600, coefficient: 20000, name: 'Same Range Other Coef', group: 'Acme' })).toEqual({
      name: 'Same Range Other Coef',
      maker: 'Acme',
      known: false,
    });
    // Same id, OTHER range, SAME coefficient, other name -> NOT known
    expect(ownRowDisplay({ id: 18560, rangeUm: 3500, coefficient: 20224, name: 'Other Range Same Coef', group: 'Acme' })).toEqual({
      name: 'Other Range Same Coef',
      maker: 'Acme',
      known: false,
    });

    // Known id with Unknown brand (12448 Koi) falls back to makerOfGroup when group is provided
    expect(ownRowDisplay({ id: 12448, rangeUm: 3340, coefficient: 21500, name: '锦鲤轴', group: 'other' })).toEqual({
      name: 'Koi',
      maker: null,
      known: true,
    });
    expect(ownRowDisplay({ id: 12448, rangeUm: 3340, coefficient: 21500, name: '锦鲤轴', group: 'Acme' })).toEqual({
      name: 'Koi',
      maker: 'Acme',
      known: true,
    });

    // Empty name: known (exact numbers) vs not known (other numbers or unknown id)
    expect(ownRowDisplay({ id: 18560, rangeUm: 3600, coefficient: 20224, name: '', group: '' })).toEqual({
      name: 'Starry Pupil',
      maker: 'HUANO',
      known: true,
    });
    expect(ownRowDisplay({ id: 18560, rangeUm: 3500, coefficient: 20000, name: '   ', group: '' })).toEqual({
      name: '',
      maker: null,
      known: false,
    });
    expect(ownRowDisplay({ id: 29999, rangeUm: 3500, coefficient: 20000, name: '', group: 'other' })).toEqual({
      name: '',
      maker: null,
      known: false,
    });

    // Unknown id with raw name
    expect(ownRowDisplay({ id: 29999, rangeUm: 3500, coefficient: 20000, name: '  Custom Switch  ', group: 'MyMaker' })).toEqual({
      name: 'Custom Switch',
      maker: 'MyMaker',
      known: false,
    });

    // 14976 with exact raw name vs another name, and another unlisted id named 哪吒轴
    expect(ownRowDisplay({ id: 14976, rangeUm: 3358, coefficient: 17664, name: ' 哪吒轴 ', group: 'TTC' })).toEqual({
      name: 'Nezha',
      maker: 'TTC',
      known: false,
    });
    expect(ownRowDisplay({ id: 14976, rangeUm: 3358, coefficient: 17664, name: 'Different Name', group: 'other' })).toEqual({
      name: 'Different Name',
      maker: null,
      known: false,
    });
    expect(ownRowDisplay({ id: 20001, rangeUm: 3358, coefficient: 17664, name: '哪吒轴', group: 'other' })).toEqual({
      name: '哪吒轴',
      maker: null,
      known: false,
    });
  });

  it('merges makers differing only in case into one tab, preferring the spelling of a known row', () => {
    // Unknown lowercase "gateron" appears before known "Gateron" -> tab spelling must be "Gateron"
    const mixed: SwlRow[] = [
      { id: 29901, rangeUm: 3400, coefficient: 20000, name: 'Extra 1', group: 'gateron', color: '' },
      { id: 29902, rangeUm: 3400, coefficient: 20000, name: 'Extra 2', group: 'gateron', color: '' },
      { id: 4112, rangeUm: 3430, coefficient: 22800, name: '磁玉轴', group: 'GATERON', color: '' },
      { id: 4128, rangeUm: 3390, coefficient: 20000, name: '磁玉Pro', group: 'GATERON', color: '' },
      { id: 4144, rangeUm: 3400, coefficient: 19000, name: '磁玉Gaming', group: 'GATERON', color: '' },
    ];
    const tabs = ownListTabs(mixed);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].id).toBe('Gateron');
    expect(tabs[0].label).toBe('Gateron');
    expect(tabs[0].entries).toHaveLength(5);

    // Two unknown groups differing only in case -> one tab using first seen spelling
    const unknownCase: SwlRow[] = [
      { id: 29911, rangeUm: 3400, coefficient: 20000, name: 'A1', group: 'Acme', color: '' },
      { id: 29912, rangeUm: 3400, coefficient: 20000, name: 'A2', group: 'ACME', color: '' },
      { id: 29913, rangeUm: 3400, coefficient: 20000, name: 'A3', group: 'acme', color: '' },
      { id: 29914, rangeUm: 3400, coefficient: 20000, name: 'A4', group: 'AcMe', color: '' },
      { id: 29915, rangeUm: 3400, coefficient: 20000, name: 'A5', group: 'ACME', color: '' },
    ];
    const uTabs = ownListTabs(unknownCase);
    expect(uTabs).toHaveLength(1);
    expect(uTabs[0].id).toBe('Acme');
    expect(uTabs[0].entries).toHaveLength(5);
  });
});

describe('Guard: no .vue file reads row.name or row.group of an own-list row directly', () => {
  it('forbids direct .row.name and .row.group access in src/**/*.vue', () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return walk(p);
        return e.name.endsWith('.vue') ? [p] : [];
      });

    const srcRoot = path.resolve('src');
    const violations: string[] = [];
    for (const file of walk(srcRoot)) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (/\brow\.(name|group)\b/.test(line)) {
          violations.push(`${file.slice(srcRoot.length + 1)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });
});

describe('Own-list swatch rule: photo only when ownRowDisplay(row).known, never for unknown', () => {
  const UNKNOWN_18560: SwlRow = { id: 18560, rangeUm: 3300, coefficient: 15000, name: '别的轴', group: 'other', color: '#00ff00' };
  const KNOWN_18560: SwlRow = { id: 18560, rangeUm: 3600, coefficient: 20224, name: '星瞳轴', group: 'other', color: '#ffffff' };

  function normalizeCssColor(color: string): string {
    const probe = document.createElement('div');
    probe.style.color = color;
    return probe.style.color;
  }

  function expectPhotoSwatch(el: Element | null, id: number, label: string) {
    expect(el, `${label}: swatch missing`).not.toBeNull();
    expect(el!.tagName.toLowerCase(), `${label}: expected img`).toBe('img');
    expect(el!.getAttribute('src'), `${label}: img src`).toContain(String(id));
  }

  function expectDrawnSwatch(el: Element | null, color: string | null, label: string) {
    expect(el, `${label}: swatch missing`).not.toBeNull();
    expect(el!.tagName.toLowerCase(), `${label}: expected svg`).toBe('svg');
    expect(el!.classList.contains('swatch'), `${label}: svg.swatch`).toBe(true);
    const stem = el!.querySelector<SVGPathElement>('.swatch__stem');
    expect(stem, `${label}: .swatch__stem`).not.toBeNull();
    expect(stem!.style.fill, `${label}: stem fill`).toBe(color ? normalizeCssColor(color) : '');
  }

  function expectHostPhoto(host: Element, id: number, label: string) {
    expect(host.querySelector('svg.swatch'), `${label}: unexpected svg.swatch`).toBeNull();
    expectPhotoSwatch(host.querySelector('img.swatch'), id, label);
  }

  function expectHostDrawn(host: Element, color: string | null, label: string) {
    expect(host.querySelector('img'), `${label}: unexpected img`).toBeNull();
    expectDrawnSwatch(host.querySelector('svg.swatch'), color, label);
  }

  it('pure: swatchForOwnRow and swatchForKeySwitch include id only when ownRowDisplay(row).known, never for unknown', () => {
    const byNumbers: SwlRow = { id: 18560, rangeUm: 3600, coefficient: 20224, name: '别的轴', group: 'other', color: '#112233' };
    const byRawName: SwlRow = { id: 18560, rangeUm: 3300, coefficient: 15000, name: '星瞳轴', group: 'other', color: '#445566' };

    expect(swatchForOwnRow(byNumbers)).toEqual({ color: '#112233', id: 18560 });
    expect(swatchForOwnRow(byRawName)).toEqual({ color: '#445566', id: 18560 });
    const unknownOwn = swatchForOwnRow(UNKNOWN_18560);
    expect(unknownOwn).toEqual({ color: '#00ff00' });
    expect('id' in unknownOwn).toBe(false);

    expect(swatchForKeySwitch({ kind: 'imported', row: byNumbers }, [])).toEqual({ color: '#112233', id: 18560 });
    expect(swatchForKeySwitch({ kind: 'imported', row: byRawName }, [])).toEqual({ color: '#445566', id: 18560 });
    const unknownImported = swatchForKeySwitch({ kind: 'imported', row: UNKNOWN_18560 }, []);
    expect(unknownImported).toEqual({ color: '#00ff00' });
    expect('id' in unknownImported).toBe(false);

    const unknownTriple = swatchForKeySwitch(
      { kind: 'unknown', triple: { axisV2Id: 18560, axisRangeMax: 3300, axisCoefficient: 15000 } },
      [],
    );
    expect(unknownTriple).toEqual({ color: '' });
    expect('id' in unknownTriple).toBe(false);
  });

  it('mounted: unknown id-18560 own row draws its colour while known id-18560 shows photo across card, tab, picker, and return dialog', async () => {
    const img18560 = switchImage(18560);
    expect(img18560, 'switchImage(18560) must be defined under vitest').toBeDefined();
    expect(img18560).toContain('18560');

    installLocks();
    try {
      const { device, perf } = await setupGeneric(BOARD);
      const mock = device.transport as unknown as {
        storage: {
          ram: { axis: Map<string, { axisV2Id: number; axisRangeMax: number; axisCoefficient: number }> };
          flash: { axis: Map<string, { axisV2Id: number; axisRangeMax: number; axisCoefficient: number }> };
        };
      };
      const k0 = device.keys[0];
      const k1 = device.keys[1];
      for (const k of device.keys) {
        const pk = `${k.row}:${k.col}`;
        const row = k.id === k0.id ? UNKNOWN_18560 : KNOWN_18560;
        for (const bank of [mock.storage.ram, mock.storage.flash]) {
          const ax = bank.axis.get(pk);
          if (ax) {
            ax.axisV2Id = row.id;
            ax.axisRangeMax = row.rangeUm;
            ax.axisCoefficient = row.coefficient;
          }
        }
      }
      const mkbw = useMkbwStore();
      await waitForAutoWrites(mkbw);
      await perf.load(true);
      saveSwitchList(BOARD, { from: 'v2-dev.xsyd.top', kind: 'v2', rows: [UNKNOWN_18560, KNOWN_18560] });
      await flushPromises();

      // SwitchTab: key caps, list rows, and SwitchCard big swatch
      const tabW = keep(mount(SwitchTab, {
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();

      expectHostDrawn(tabW.find(`.kb__key[data-key="${k0.id}"]`).element, UNKNOWN_18560.color, 'SwitchTab unknown key cap');
      expectHostPhoto(tabW.find(`.kb__key[data-key="${k1.id}"]`).element, 18560, 'SwitchTab known key cap');

      const mapRows = tabW.findAll('.swp__list .swp__row');
      expect(mapRows).toHaveLength(2);
      const unknownMapRow = mapRows.find((r) => r.find('.swp__name').text() === '别的轴')!;
      const knownMapRow = mapRows.find((r) => r.find('.swp__name').text() === 'Starry Pupil')!;
      expectHostDrawn(unknownMapRow.element, UNKNOWN_18560.color, 'SwitchTab unknown list row');
      expectHostPhoto(knownMapRow.element, 18560, 'SwitchTab known list row');

      // Select unknown group -> SwitchCard big swatch
      await unknownMapRow.trigger('click');
      await flushPromises();
      expectHostDrawn(tabW.find('.swc__current').element, UNKNOWN_18560.color, 'SwitchCard big swatch (unknown)');

      // Select known group -> SwitchCard big swatch
      await knownMapRow.trigger('click');
      await flushPromises();
      expectHostPhoto(tabW.find('.swc__current').element, 18560, 'SwitchCard big swatch (known)');

      tabW.unmount();
      document.body.innerHTML = '';

      // SwitchCard rows with several switches
      const multiCard = keep(mount(SwitchCard, {
        props: { ids: [k0.id, k1.id] },
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();
      const cardRows = multiCard.findAll('.swc__rows .swc__row');
      expect(cardRows).toHaveLength(2);
      expectHostDrawn(
        cardRows.find((r) => r.find('.swc__name').text() === '别的轴')!.element,
        UNKNOWN_18560.color,
        'SwitchCard multi-row (unknown)',
      );
      expectHostPhoto(
        cardRows.find((r) => r.find('.swc__name').text() === 'Starry Pupil')!.element,
        18560,
        'SwitchCard multi-row (known)',
      );
      multiCard.unmount();
      document.body.innerHTML = '';

      // SwitchPicker from k0 (unknown): tab tiles, search tiles, chosen line, and "from" swatch (unknown -> known)
      const unkCard = keep(mount(SwitchCard, {
        props: { ids: [k0.id] },
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();
      await unkCard.findAll('.swc__foot button')[0].trigger('click');
      await flushPromises();

      const tabTiles = [...document.body.querySelectorAll<HTMLElement>('.swp__list .sw-opt[data-swl-id="18560"]')];
      expect(tabTiles).toHaveLength(2);
      const unkTabTile = tabTiles.find((el) => el.querySelector('.sw-opt__name')?.textContent?.trim() === '别的轴')!;
      const knownTabTile = tabTiles.find((el) => el.querySelector('.sw-opt__name')?.textContent?.trim() === 'Starry Pupil')!;
      expectHostDrawn(unkTabTile, UNKNOWN_18560.color, 'Picker tab tile (unknown)');
      expectHostPhoto(knownTabTile, 18560, 'Picker tab tile (known)');

      // Search tiles
      const search = document.body.querySelector<HTMLInputElement>('.csw-search__in')!;
      search.value = '别的轴';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await flushPromises();
      const unkSearchTiles = [...document.body.querySelectorAll<HTMLElement>('.csw-radios .sw-opt[data-swl-id="18560"]')];
      expect(unkSearchTiles).toHaveLength(1);
      expectHostDrawn(unkSearchTiles[0], UNKNOWN_18560.color, 'Picker search tile (unknown)');

      search.value = 'Starry Pupil';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await flushPromises();
      const knownSearchTiles = [...document.body.querySelectorAll<HTMLElement>('.csw-radios .sw-opt[data-swl-id="18560"]')];
      expect(knownSearchTiles).toHaveLength(1);
      expectHostPhoto(knownSearchTiles[0], 18560, 'Picker search tile (known)');

      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await flushPromises();

      // Chosen line (unknown alone, same switch as k0)
      const unkTileNow = [...document.body.querySelectorAll<HTMLElement>('.swp__list .sw-opt[data-swl-id="18560"]')]
        .find((el) => el.querySelector('.sw-opt__name')?.textContent?.trim() === '别的轴')!;
      unkTileNow.click();
      await flushPromises();
      const changeSingleUnk = document.body.querySelector('.swp__change')!;
      expectHostDrawn(changeSingleUnk, UNKNOWN_18560.color, 'Picker chosen line (unknown)');

      // "from" swatch (unknown) -> chosen swatch (known)
      const knownTileNow = [...document.body.querySelectorAll<HTMLElement>('.swp__list .sw-opt[data-swl-id="18560"]')]
        .find((el) => el.querySelector('.sw-opt__name')?.textContent?.trim() === 'Starry Pupil')!;
      knownTileNow.click();
      await flushPromises();
      const unkToKnownSwatches = [...document.body.querySelectorAll('.swp__change .swatch')];
      expect(unkToKnownSwatches).toHaveLength(2);
      expectDrawnSwatch(unkToKnownSwatches[0], UNKNOWN_18560.color, 'Picker "from" swatch (unknown)');
      expectPhotoSwatch(unkToKnownSwatches[1], 18560, 'Picker chosen swatch (known)');

      unkCard.unmount();
      document.body.innerHTML = '';

      // SwitchPicker from k1 (known): chosen line (known alone) and "from" swatch (known) -> chosen swatch (unknown)
      const knownCard = keep(mount(SwitchCard, {
        props: { ids: [k1.id] },
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();
      await knownCard.findAll('.swc__foot button')[0].trigger('click');
      await flushPromises();

      const k1Tiles = [...document.body.querySelectorAll<HTMLElement>('.swp__list .sw-opt[data-swl-id="18560"]')];
      const k1KnownTile = k1Tiles.find((el) => el.querySelector('.sw-opt__name')?.textContent?.trim() === 'Starry Pupil')!;
      const k1UnkTile = k1Tiles.find((el) => el.querySelector('.sw-opt__name')?.textContent?.trim() === '别的轴')!;

      k1KnownTile.click();
      await flushPromises();
      expectHostPhoto(document.body.querySelector('.swp__change')!, 18560, 'Picker chosen line (known)');

      k1UnkTile.click();
      await flushPromises();
      const knownToUnkSwatches = [...document.body.querySelectorAll('.swp__change .swatch')];
      expect(knownToUnkSwatches).toHaveLength(2);
      expectPhotoSwatch(knownToUnkSwatches[0], 18560, 'Picker "from" swatch (known)');
      expectDrawnSwatch(knownToUnkSwatches[1], UNKNOWN_18560.color, 'Picker chosen swatch (unknown)');

      knownCard.unmount();
      document.body.innerHTML = '';

      // SwitchReturnDialog: swap k0 (unknown -> known) and k1 (known -> unknown) so both from & to cover unknown and known
      const planK0 = perf.planGenericSwitch([k0.id], {
        origin: 'list',
        rangeUm: KNOWN_18560.rangeUm,
        coefficient: KNOWN_18560.coefficient,
        assign: null,
      });
      expect((await perf.applyGenericSwitch(planK0, { replaced: false })).ok).toBe(true);
      const planK1 = perf.planGenericSwitch([k1.id], {
        origin: 'list',
        rangeUm: UNKNOWN_18560.rangeUm,
        coefficient: UNKNOWN_18560.coefficient,
        assign: null,
      });
      expect((await perf.applyGenericSwitch(planK1, { replaced: false })).ok).toBe(true);
      await flushPromises();

      const retCard = keep(mount(SwitchCard, {
        props: { ids: [k0.id, k1.id] },
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();
      await retCard.find('[data-testid="switch-return-btn"]').trigger('click');
      await flushPromises();

      const retRows = [...document.body.querySelectorAll<HTMLElement>('[data-testid="switch-return-rows"] .swr__row')];
      expect(retRows).toHaveLength(2);
      const knownToUnkRet = retRows.find((r) => {
        const names = [...r.querySelectorAll('.swr__name')].map((n) => n.textContent?.trim());
        return names[0] === 'Starry Pupil' && names[1] === '别的轴';
      })!;
      const unkToKnownRet = retRows.find((r) => {
        const names = [...r.querySelectorAll('.swr__name')].map((n) => n.textContent?.trim());
        return names[0] === '别的轴' && names[1] === 'Starry Pupil';
      })!;
      expect(knownToUnkRet, 'return row known -> unknown').toBeDefined();
      expect(unkToKnownRet, 'return row unknown -> known').toBeDefined();

      const k2uRetSwatches = [...knownToUnkRet.querySelectorAll('.swr__pair .swatch')];
      expect(k2uRetSwatches).toHaveLength(2);
      expectPhotoSwatch(k2uRetSwatches[0], 18560, 'Return dialog from (known)');
      expectDrawnSwatch(k2uRetSwatches[1], UNKNOWN_18560.color, 'Return dialog to (unknown)');

      const u2kRetSwatches = [...unkToKnownRet.querySelectorAll('.swr__pair .swatch')];
      expect(u2kRetSwatches).toHaveLength(2);
      expectDrawnSwatch(u2kRetSwatches[0], UNKNOWN_18560.color, 'Return dialog from (unknown)');
      expectPhotoSwatch(u2kRetSwatches[1], 18560, 'Return dialog to (known)');
    } finally {
      removeLocks();
    }
  }, 15_000);

  it('mounted: unknown triple with id 18560 and numbers outside every list shows no img on card and key cap', async () => {
    const { device, perf } = await setupGeneric(BOARD);
    saveSwitchList(BOARD, { from: 'v2-dev.xsyd.top', kind: 'v2', rows: SU66_ROWS });
    setAllKeysTriple(perf, 18560, 3333, 15555);
    await flushPromises();

    const k0 = device.keys[0];
    expect(perf.keySwitch(k0.id)?.kind).toBe('unknown');

    const tabW = keep(mount(SwitchTab, {
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    expectHostDrawn(tabW.find(`.kb__key[data-key="${k0.id}"]`).element, null, 'Unknown triple key cap');
    await tabW.find('.swp__row').trigger('click');
    await flushPromises();
    expectHostDrawn(tabW.find('.swc__current').element, null, 'Unknown triple SwitchCard');
  });
});
