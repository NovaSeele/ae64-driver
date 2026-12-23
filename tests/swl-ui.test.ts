// SWL step 1 UI tests: peer tabs, shared section, generic view/browse/why-disabled, SwitchListEmpty,
// SwitchTab on generic, learn mode (0 HID, unclamped), search aliases, bad-section texts, and copy curveFrom shared.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { GenericMockTransport, MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import type { Performance } from '../src/protocol';
import type { GenericMockQuirks } from '../src/protocol/mockGeneric';
import SwitchCard from '../src/components/performance/SwitchCard.vue';
import SwitchListEmpty from '../src/components/performance/SwitchListEmpty.vue';
import SwitchTab from '../src/components/switch/SwitchTab.vue';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useSelectionStore } from '../src/stores/selection';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { INCOMPATIBLE_SWITCHES, READY_SWITCHES } from '../src/data/readySwitches';
import { SHARED_SWITCHES, findShared, sharedById, sharedMissingFrom } from '../src/data/sharedSwitches';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { isProfilePoll } from './helpers/profilePoll';

const W = PHYSICAL_KEYS.find((k) => k.name === 'W')!;
const A = PHYSICAL_KEYS.find((k) => k.name === 'A')!;
const PINK_LOTUS = findShared('r-wuque-ws-flux-pink-lotus')!; // 14240, 3443 / 21888
const SAKURA = sharedById(13184)!; // 13184, 3625 / 22200 (Pro-only)
const UR_ICE = sharedById(12432)!; // 12432, 3310 / 20500
const STARRY_PUPIL = sharedById(18560)!; // 18560, 3600 / 20224

let w: VueWrapper | null = null;
let restorePoll: (() => void) | null = null;
const body = () => document.body;
const tabById = (id: string) => body().querySelector<HTMLElement>(`[role="tab"][data-id="${id}"]`)!;
const tileByUid = (uid: string) => body().querySelector<HTMLElement>(`.sw-opt[data-uid="${uid}"]`)!;
const footBtns = () => [...body().querySelectorAll<HTMLButtonElement>('.dlg__foot button')];
const footBtn = (text: string) => footBtns().find((b) => b.textContent?.trim() === text);

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function spyExchange(transport: MockTransport | GenericMockTransport) {
  const seen = vi.fn();
  const target = transport as unknown as { exchange: (f: Uint8Array, timeoutMs?: number) => Promise<Uint8Array> };
  const orig = target.exchange.bind(transport);
  vi.spyOn(target, 'exchange').mockImplementation((f: Uint8Array, timeoutMs?: number) => {
    if (!isProfilePoll(f)) seen(f);
    return orig(f, timeoutMs);
  });
  return seen;
}

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<i />' } },
      { path: '/performance', component: { template: '<i />' } },
    ],
  });
}

async function setupMax(ids: number[] = [W.id, A.id]) {
  const device = useDeviceStore();
  await device.connectDemo('max');
  const mock = device.transport as MockTransport;
  const perf = usePerformanceStore();
  await perf.load();
  w = mount(SwitchCard, { props: { ids }, global: { plugins: [makeRouter()] }, attachTo: document.body });
  await flushPromises();
  return { device, mock, perf };
}

async function setupGeneric(quirks?: GenericMockQuirks, ids?: number[]) {
  const device = useDeviceStore();
  await device.connectGenericMock('g60', { latencyMs: 0, quirks });
  const mock = device.transport as GenericMockTransport;
  const perf = usePerformanceStore();
  await perf.load();
  const keyIds = ids ?? [device.keys[0].id];
  w = mount(SwitchCard, { props: { ids: keyIds }, global: { plugins: [makeRouter()] }, attachTo: document.body });
  await flushPromises();
  return { device, mock, perf, keyIds };
}

async function setInput(el: HTMLInputElement, value: string, blur = false) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  if (blur) el.dispatchEvent(new Event('blur', { bubbles: true }));
  await flushPromises();
}

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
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
  w?.unmount();
  w = null;
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
  restorePoll?.();
  restorePoll = null;
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SWL on AE64 Max: peer tabs, shared section, apply, default open & copy shared curveFrom', () => {
  it('shows two peer tabs, shared missing rows only, and applying a shared row writes the key own id plus row R/c', async () => {
    const { mock, perf } = await setupMax([W.id]);
    const btns = w!.findAll('.swc__foot button');
    expect(btns.map((b) => b.text())).toEqual([t('sw.change'), t('csw.open')]);
    expect(t('csw.open')).toBe('Switch dùng chung');

    // Open on Shared tab
    (btns[1].element as HTMLElement).click();
    await flushPromises();
    const topTabs = [...body().querySelectorAll<HTMLElement>('.swp__toptabs [role="tab"]')];
    expect(topTabs.map((x) => x.dataset.id)).toEqual(['own', 'shared']);
    expect(topTabs[0].textContent).toContain(t('swl.tabOwn'));
    expect(topTabs[1].textContent).toContain(t('swl.tabShared'));
    expect(topTabs[1].getAttribute('aria-selected')).toBe('true');

    // First section is swl.sharedHead with only the 7 missing rows (none from Max's catalog)
    const missing = sharedMissingFrom(perf.catalog);
    expect(missing).toHaveLength(7);
    const secs = [...body().querySelectorAll<HTMLElement>('.csw-sec')];
    expect(secs[0].textContent).toBe(t('swl.sharedHead'));
    for (const row of missing) expect(tileByUid(row.uid)).not.toBeNull();
    expect(body().querySelector(`.sw-opt[data-uid="${UR_ICE.uid}"]`)).toBeNull();

    // Shared tile has swatch/photo (not custom dashed), brand eyebrow, name, travel, no .csw-borrow
    const pinkTile = tileByUid(PINK_LOTUS.uid);
    expect(pinkTile.querySelector('.swatch--custom')).toBeNull();
    expect(pinkTile.querySelector('.sw-opt__brand')?.textContent).toBe('Wuque Studio');
    expect(pinkTile.querySelector('.sw-opt__name')?.textContent).toBe('WS Flux Pink Lotus');
    expect(pinkTile.querySelector('.csw-borrow')).toBeNull();

    // Choose Pink Lotus -> summary shows shared head + 3443 µm / 21888, no custom dashed swatch
    pinkTile.click();
    await flushPromises();
    const sum = body().querySelector('.swp__sum')!;
    expect(sum.textContent).toContain('WS Flux Pink Lotus');
    expect(sum.textContent).toContain(t('swl.sharedHead'));
    expect(sum.textContent).toContain('3443 µm');
    expect(sum.textContent).toContain('21888');

    // Apply goes through swap question, then writes W's OWN id (12432) + Pink Lotus R/c (3443 / 21888)
    const setPerf = vi.spyOn(mock, 'setPerformance');
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();
    expect(body().querySelector('.csw-ask')).not.toBeNull();
    expect(setPerf).not.toHaveBeenCalled();

    footBtn(t('sw.askNo'))!.click();
    await flushPromises();
    await useSyncStore().flush();
    await flushPromises();

    expect(setPerf).toHaveBeenCalledTimes(1);
    const written = setPerf.mock.calls[0][1];
    expect([written.axisV2Id, written.axisRangeMax, written.axisCoefficient]).toEqual([12432, 3443, 21888]);
    expect(perf.assignments[W.id]).toBe(PINK_LOTUS.uid);
    expect(w!.find('.swc__name').text()).toBe('WS Flux Pink Lotus');

    // Default reopen lands on Shared tab with inUse badge and focus on Pink Lotus
    (w!.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    expect(tabById('shared').getAttribute('aria-selected')).toBe('true');
    expect(tileByUid(PINK_LOTUS.uid).querySelector('.sw-opt__tag')?.textContent).toBe(t('sw.inUse'));
    expect(document.activeElement).toBe(tileByUid(PINK_LOTUS.uid));
  });

  it('opens Shared tab on a key whose exact triple is a shared row missing from the board list (Sakura on Max)', async () => {
    const { perf } = await setupMax([W.id]);
    perf.values = {
      ...perf.values,
      [W.id]: { ...perf.values[W.id], axisV2Id: SAKURA.id, axisRangeMax: SAKURA.rangeMax, axisCoefficient: SAKURA.coefficient },
    };
    await flushPromises();

    (w!.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    expect(tabById('shared').getAttribute('aria-selected')).toBe('true');
    const sakuraTile = tileByUid(SAKURA.uid);
    expect(sakuraTile.querySelector('.sw-opt__tag')?.textContent).toBe(t('sw.inUse'));
    expect(document.activeElement).toBe(sakuraTile);
  });

  it('copying WS Flux (curveFrom.id = 14240, outside Max catalog) keeps WS Flux Pink Lotus in curve select and saves it with 0 HID', async () => {
    const { mock, perf } = await setupMax([W.id]);
    const ex = spyExchange(mock);
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();

    const flux = READY_SWITCHES.find((r) => r.name === 'WS Flux')!;
    expect(flux.curveFrom.id).toBe(14240);
    tileByUid(flux.uid).click();
    await flushPromises();
    body().querySelector<HTMLButtonElement>('.csw-acts button')!.click();
    await flushPromises();

    const likeRadio = body().querySelector<HTMLInputElement>('input[type="radio"][value="like"]')!;
    const select = body().querySelector<HTMLSelectElement>('.csw-select')!;
    expect(likeRadio.checked).toBe(true);
    expect(select.value).toBe('14240');
    expect(select.selectedOptions[0]?.textContent).toContain('WS Flux Pink Lotus');

    footBtn(t('csw.save'))!.click();
    await flushPromises();
    await useSyncStore().flush();
    await flushPromises();
    expect(ex).not.toHaveBeenCalled();
    expect(perf.customSwitches).toHaveLength(1);
    expect(perf.customSwitches[0]).toMatchObject({
      curve: { kind: 'like', id: 14240, name: 'WS Flux Pink Lotus' },
      coefficient: 21888,
    });
  });
});

describe('SWL on generic boards: switchKind reasons, empty state in both places, search, bad texts, defaults & 0 HID', () => {
  it.each([
    ['free', 'free', 'swl.whyBlocked', 'sw.change'],
    ['fixed', 'fixed', 'swl.whyFixed', 'swl.browse'],
    ['unknown', 'silent', 'swl.whyUnknown', 'swl.browse'],
    ['null', 'free', 'swl.whyUnknown', 'swl.browse'],
  ] as const)('switchKind %s disables Apply with aria-describedby pointing to %s and sends 0 HID', async (kindLabel, quirk, expectedKey, primaryBtnKey) => {
    const { device, mock } = await setupGeneric({ switchList: quirk });
    if (kindLabel === 'null') device.switchList = null;
    await flushPromises();

    const ex = spyExchange(mock);

    // SwitchCard: no swp.readOnly or sw.unsupported; shows SwitchListEmpty; primary button matches switchKind
    expect(w!.find('[data-test="switch-read-only"]').exists()).toBe(false);
    expect(w!.text()).not.toContain(t('swp.readOnly'));
    expect(w!.text()).not.toContain('0030000D');
    expect(w!.find('[data-testid="switch-list-empty"] .swle__text').text()).toBe(t('swl.emptyOwn', { name: device.displayName }));
    const btns = w!.findAll('.swc__foot button');
    expect(btns[0].text()).toBe(t(primaryBtnKey));
    expect(btns[1].text()).toBe(t('csw.open'));

    // First button opens picker on "Của phím này" showing SwitchListEmpty
    (btns[0].element as HTMLElement).click();
    await flushPromises();
    expect(tabById('own').getAttribute('aria-selected')).toBe('true');
    expect(body().querySelector('[role="dialog"] [data-testid="switch-list-empty"] .swle__text')?.textContent)
      .toBe(t('swl.emptyOwn', { name: device.displayName }));
    expect(body().querySelector('.swp__for')?.textContent).not.toContain(t('sw.forBoard'));

    // Apply is disabled with aria-describedby -> ONE why line
    const apply = footBtn(t('sw.applyBare'))!;
    expect(apply.disabled).toBe(true);
    const descId = apply.getAttribute('aria-describedby')!;
    expect(descId).toBeTruthy();
    const whyEl = document.getElementById(descId)!;
    expect(whyEl.textContent).toContain(t(expectedKey, {
      name: device.displayName,
      card: t('mkbw.card.title'),
      page: t('page.settings'),
    }));

    // Switch to Shared tab: all 83 shared rows, only csw.explain in why panel, choosing a switch never shows sw.same
    tabById('shared').click();
    await flushPromises();
    expect(tabById('shared').querySelector('.tabs__n')?.textContent).toBe(
      String(SHARED_SWITCHES.length + READY_SWITCHES.length + 1),
    );
    body().querySelector<HTMLButtonElement>('.csw-why')!.click();
    await flushPromises();
    const whyParas = body().querySelectorAll('.csw-whybody p');
    expect(whyParas).toHaveLength(1);
    expect(whyParas[0].textContent).toBe(t('csw.explain'));

    tileByUid(UR_ICE.uid).click();
    await flushPromises();
    expect(body().querySelector('.swp__sum')?.textContent).not.toContain(t('sw.same'));
    expect(body().querySelector('.swp__sum')?.textContent).toContain('UR Ice HE-Ex');
    expect(body().querySelector('.csw-ask')).toBeNull();
    expect(apply.disabled).toBe(true);

    // Attempting to click disabled Apply writes 0 frames
    apply.click();
    await useSyncStore().flush();
    await flushPromises();
    expect(ex).not.toHaveBeenCalled();
  });

  it('searching "Star Eye", "Star Pupil" and "星瞳" finds Starry Pupil on generic; bad section uses swl.bad* without "không dùng được"', async () => {
    await setupGeneric();
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();

    const search = body().querySelector<HTMLInputElement>('.csw-search__in')!;
    for (const q of ['Star Eye', 'Star Pupil', '星瞳']) {
      await setInput(search, q);
      expect(body().querySelector('.csw-nomatch'), q).toBeNull();
      const tile = tileByUid(STARRY_PUPIL.uid);
      expect(tile, q).not.toBeNull();
      expect(tile.querySelector('.sw-opt__name')?.textContent).toBe('Starry Pupil');
    }

    // Clear search and check bad-section texts in vi, en, zh
    await setInput(search, '');
    const badTiles = () => [...body().querySelectorAll<HTMLElement>('.sw-opt[aria-disabled="true"]')];
    expect(badTiles()).toHaveLength(INCOMPATIBLE_SWITCHES.length);

    for (const [loc, forbidden] of [
      ['vi', 'không dùng được'],
      ['en', 'not usable'],
      ['zh', '不可用'],
    ] as const) {
      await setLocale(loc);
      await flushPromises();
      const secs = [...body().querySelectorAll('.csw-sec')].map((x) => x.textContent);
      expect(secs, loc).toContain(t('swl.badHead'));
      expect(body().querySelector('.csw-scroll')?.textContent, loc).toContain(t('swl.badText'));
      const firstBad = badTiles()[0];
      expect(firstBad.querySelector('.csw-borrow')?.textContent, loc).toBe(t('swl.badMeta'));
      expect(firstBad.getAttribute('aria-label')?.toLowerCase(), loc).not.toContain(forbidden);
      expect(firstBad.getAttribute('tabindex'), loc).toBe('-1');
    }

    // Clicking a bad tile never selects it
    badTiles()[0].click();
    await flushPromises();
    expect(body().querySelector('.swp__idle')?.textContent).toBe(t('csw.idle'));
  });

  it('default tab on generic opens Shared on the matching shared switch (both catalog:<id> and custom:<uid>)', async () => {
    const { perf, keyIds } = await setupGeneric();
    const k0 = keyIds[0];

    // Exact shared triple (UR Ice) -> opens Shared on UR Ice
    perf.values = {
      ...perf.values,
      [k0]: { ...perf.values[k0], axisV2Id: UR_ICE.id, axisRangeMax: UR_ICE.rangeMax, axisCoefficient: UR_ICE.coefficient },
    };
    await flushPromises();
    (w!.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    expect(tabById('shared').getAttribute('aria-selected')).toBe('true');
    expect(tileByUid(UR_ICE.uid).querySelector('.sw-opt__tag')?.textContent).toBe(t('sw.inUse'));
    expect(document.activeElement).toBe(tileByUid(UR_ICE.uid));
    body().querySelector<HTMLButtonElement>('.dlg__close')!.click();
    await flushPromises();

    // Foreign id + Pink Lotus R/c -> opens Shared on Pink Lotus
    perf.values = {
      ...perf.values,
      [k0]: { ...perf.values[k0], axisV2Id: 0x7777, axisRangeMax: PINK_LOTUS.rangeMax, axisCoefficient: PINK_LOTUS.coefficient },
    };
    await flushPromises();
    (w!.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    expect(tabById('shared').getAttribute('aria-selected')).toBe('true');
    expect(tileByUid(PINK_LOTUS.uid).querySelector('.sw-opt__tag')?.textContent).toBe(t('sw.inUse'));
    expect(document.activeElement).toBe(tileByUid(PINK_LOTUS.uid));
  });

  it('can create and edit own switches on generic with 0 HID frames sent', async () => {
    const { mock, perf } = await setupGeneric();
    const ex = spyExchange(mock);
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();

    body().querySelector<HTMLButtonElement>('.csw-head__btns button')!.click();
    await flushPromises();
    await setInput(body().querySelector<HTMLInputElement>('input[placeholder*="WS Flux"]')!, 'Generic Own');
    await setInput(body().querySelector<HTMLInputElement>('.nf__input')!, '3.5', true);
    footBtn(t('csw.save'))!.click();
    await flushPromises();
    await useSyncStore().flush();
    await flushPromises();

    expect(ex).not.toHaveBeenCalled();
    expect(perf.customSwitches).toHaveLength(1);
    expect(perf.customSwitches[0].name).toBe('Generic Own');
  });
});

describe('SWL learn mode on AE64 and generic (0 HID, locked R/c, unclamped outside board bounds)', () => {
  it.each([
    ['AE64', 3456, 19123],
    ['AE64-out-of-bounds', 4500, 50000],
    ['generic', 4500, 50000],
  ] as const)('%s: shows swl.learn, locks travel & coef, focuses name, saves unclamped with 0 HID, and names the key', async (mode, rangeUm, coef) => {
    const isGen = mode === 'generic';
    const ctx = isGen ? await setupGeneric() : await setupMax([W.id]);
    const keyId = isGen ? ctx.device.keys[0].id : W.id;
    const keyLegend = ctx.device.legend(ctx.device.keys[keyId]);

    // Known switch on AE64 -> learn button hidden
    if (!isGen) expect(w!.find('[data-testid="switch-learn"]').exists()).toBe(false);

    // Give the key a learnable (R, c) pair
    ctx.perf.values = {
      ...ctx.perf.values,
      [keyId]: { ...ctx.perf.values[keyId], axisV2Id: 0x3001, axisRangeMax: rangeUm, axisCoefficient: coef },
    };
    await flushPromises();

    const learnBtn = w!.find('[data-testid="switch-learn"]');
    expect(learnBtn.exists()).toBe(true);
    expect(learnBtn.text()).toBe(t('swl.learn'));

    const ex = spyExchange(ctx.mock);
    (learnBtn.element as HTMLElement).click();
    await flushPromises();

    // Opens straight into learn form with swl.learnHint, focus on name, travel & coef readonly (not disabled), curve manual locked
    expect(body().querySelector('[data-testid="learn-hint"]')?.textContent).toBe(t('swl.learnHint', { key: keyLegend }));
    const nameIn = body().querySelector<HTMLInputElement>('input[placeholder*="WS Flux"]')!;
    expect(document.activeElement).toBe(nameIn);

    const travelIn = body().querySelector<HTMLInputElement>('[data-testid="learn-travel"]')!;
    const coefIn = body().querySelector<HTMLInputElement>('[data-testid="learn-coef"]')!;
    expect(travelIn.readOnly).toBe(true);
    expect(travelIn.disabled).toBe(false);
    expect(travelIn.value).toContain(String(rangeUm / 1000));
    expect(coefIn.readOnly).toBe(true);
    expect(coefIn.disabled).toBe(false);
    expect(coefIn.value).toBe(String(coef));

    const radios = [...body().querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios).toHaveLength(3);
    for (const r of radios) expect(r.disabled).toBe(true);
    expect(radios.find((r) => r.value === 'manual')!.checked).toBe(true);

    // Fill name and save -> 0 HID, stored unclamped, key now shows that name and learn button disappears
    await setInput(nameIn, 'Learned Switch');
    footBtn(t('csw.save'))!.click();
    await flushPromises();
    await useSyncStore().flush();
    await flushPromises();

    expect(ex).not.toHaveBeenCalled();
    expect(ctx.perf.customSwitches).toHaveLength(1);
    expect(ctx.perf.customSwitches[0]).toMatchObject({
      name: 'Learned Switch',
      travelUm: rangeUm,
      rangeUm,
      coefficient: coef,
      curve: { kind: 'manual' },
    });
    expect(w!.find('.swc__name').text()).toBe('Learned Switch');
    expect(w!.find('[data-testid="switch-learn"]').exists()).toBe(false);
  });
});

describe('SWL SwitchTab on generic & SwitchListEmpty slots', () => {
  it('SwitchTab on generic renders key map with names, swatches, group colours, photo/travel toggle, genericRecord, and no cal/check/verify UI', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    const perf = usePerformanceStore();
    await perf.load();

    // Put UR Ice on key 0 so there are 2 switch groups (unknown + UR Ice), and seed uncalibrated/verify/lost state
    const k0 = device.keys[0].id;
    const k1 = device.keys[1].id;
    perf.values = {
      ...perf.values,
      [k0]: { ...perf.values[k0], axisV2Id: UR_ICE.id, axisRangeMax: UR_ICE.rangeMax, axisCoefficient: UR_ICE.coefficient, calibrate: 0 },
      [k1]: { ...perf.values[k1], axisRangeMax: 0, axisCoefficient: 0, calibrate: 0 } as Performance,
    };
    perf.uncalibrated = [k0, k1];
    perf.verify = { board: device.info!.serialHex, keys: [k0], name: 'Test', rangeUm: 3310, passed: false };

    const ex = spyExchange(mock);
    w = mount(SwitchTab, { global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();

    // Map with groups, swatches, group colour bars, legend without cal flag
    expect(w.findAll('.swp__row').length).toBeGreaterThanOrEqual(2);
    expect(w.findAll('.swp__bar').length).toBeGreaterThanOrEqual(2);
    expect(w.findAll('.cap__extra .swatch')).toHaveLength(device.keys.length);
    expect(w.find('.sb__shows .sr-only').text()).toContain(t('swp.shows'));
    expect(w.find('.sb__shows .sr-only').text()).toContain(t('swp.showsGroups'));
    expect(w.find('.sb__shows .sr-only').text()).not.toContain(t('sel.flagged'));
    expect(w.findAll('.cap--flag')).toHaveLength(0);

    // No recal banner, no check strip, no verify line, no 4-profile mapSub
    expect(w.find('.swp__recal').exists()).toBe(false);
    expect(w.find('.swp__chk').exists()).toBe(false);
    expect(w.find('.swp__verify').exists()).toBe(false);
    expect(w.text()).not.toContain(t('swp.mapSub'));

    // Keeps genericRecord numbers line & SwitchListEmpty in SwitchCard
    expect(w.find('[data-testid="switch-generic-record"]').exists()).toBe(true);
    expect(w.find('[data-testid="switch-list-empty"] .swle__text').text()).toBe(t('swl.emptyOwn', { name: device.displayName }));

    // Photo/travel toggle switches cleanly with 0 HID
    const segBtns = w.findAll('.card__actions .seg__opt');
    expect(segBtns).toHaveLength(2);
    await segBtns[1].trigger('click');
    await flushPromises();
    expect(w.findAll('.cap__extra')).toHaveLength(0);
    expect(w.find(`[data-key="${k0}"] .cap__sub`).text()).toBe('3.31');

    // Clicking a group row selects its keys
    await w.findAll('.swp__row')[0].trigger('click');
    await flushPromises();
    expect(useSelectionStore().ids.length).toBeGreaterThan(0);
    expect(ex).not.toHaveBeenCalled();
  });

  it('SwitchListEmpty renders nothing for empty slots and renders default and result slots when provided', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });

    const empty = mount(SwitchListEmpty);
    expect(empty.find('.swle__text').text()).toBe(t('swl.emptyOwn', { name: 'Mock 60' }));
    expect(empty.find('.swle__body').exists()).toBe(false);
    expect(empty.find('.swle__result').exists()).toBe(false);
    empty.unmount();

    const filled = mount(SwitchListEmpty, {
      slots: {
        default: '<p class="step">Step</p>',
        result: '<span class="res">Done</span>',
      },
    });
    expect(filled.find('.swle__body .step').text()).toBe('Step');
    expect(filled.find('.swle__result .res').text()).toBe('Done');
    filled.unmount();
  });
});

describe('SWL whole-picker search (one search across both tabs, 0 HID)', () => {
  it('AE64 Max: searching "Starry Pupil", "star eye" and "星瞳" from Shared finds own row 18560 once under own heading; searching from Own finds shared-only rows', async () => {
    const { mock } = await setupMax([W.id]);
    const ex = spyExchange(mock);

    // Open on Shared tab
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    expect(tabById('shared').getAttribute('aria-selected')).toBe('true');

    const search = () => body().querySelector<HTMLInputElement>('.csw-search__in')!;
    for (const q of ['Starry Pupil', 'star eye', '星瞳']) {
      await setInput(search(), q);
      // Top tabs replaced by status line swl.found (1 match)
      expect(body().querySelector('.swp__toptabs')).toBeNull();
      expect(body().querySelector('[data-testid="search-status"]')?.getAttribute('role')).toBe('status');
      expect(body().querySelector('[data-testid="search-status"]')?.textContent?.trim()).toBe(t('swl.found', { n: 1 }));
      expect(body().querySelector('.csw-nomatch')).toBeNull();

      // Own row 18560 appears ONCE under the own heading, with maker HUANO, and NOT duplicated in Shared
      const ownTiles = [...body().querySelectorAll<HTMLElement>('.csw-radios .sw-opt[data-id="18560"]')];
      expect(ownTiles, q).toHaveLength(1);
      expect(ownTiles[0].querySelector('.sw-opt__brand')?.textContent).toBe('HUANO');
      expect(ownTiles[0].querySelector('.sw-opt__name')?.textContent).toBe('Starry Pupil');
      expect(body().querySelector(`.sw-opt[data-uid="${STARRY_PUPIL.uid}"]`), q).toBeNull();

      const secs = [...body().querySelectorAll<HTMLElement>('.csw-sec')].map((x) => x.textContent);
      expect(secs[0], q).toBe(t('swl.tabOwn'));
      expect(secs[1], q).toBe(`${t('swl.tabShared')} · ${t('csw.genericSec')}`);
    }

    // Clear via Esc -> returns to Shared tab (nothing chosen), dialog stays open
    search().focus();
    search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(body().querySelector('[role="dialog"]')).not.toBeNull();
    expect(tabById('shared').getAttribute('aria-selected')).toBe('true');
    // Headings drop the "{tabShared} · " prefix when not searching
    expect([...body().querySelectorAll('.csw-sec')][0].textContent).toBe(t('swl.sharedHead'));

    // Switch to Own tab and search for shared-only Pink Lotus
    tabById('own').click();
    await flushPromises();
    expect(tabById('own').getAttribute('aria-selected')).toBe('true');

    await setInput(search(), 'Pink Lotus');
    expect(body().querySelector('.swp__toptabs')).toBeNull();
    expect(body().querySelector('.swp__subtabs')).toBeNull();
    expect(tileByUid(PINK_LOTUS.uid)).not.toBeNull();
    expect([...body().querySelectorAll('.csw-sec')][0].textContent).toBe(`${t('swl.tabShared')} · ${t('swl.sharedHead')}`);
    expect(ex).not.toHaveBeenCalled();
  });

  it('typing closes "How it works" and pack panel, resets scroll, puts no-match first with empty status line, arrows cross own → shared, and Esc opens chosen row tab', async () => {
    const { mock } = await setupMax([W.id]);
    const ex = spyExchange(mock);

    // Open on Shared tab, open "How it works", scroll down, then type -> closes why & scrolls to top
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    body().querySelector<HTMLButtonElement>('.csw-why')!.click();
    await flushPromises();
    expect(body().querySelector('.csw-whybody')).not.toBeNull();
    const scroll = body().querySelector<HTMLElement>('.csw-scroll')!;
    scroll.scrollTop = 120;

    const search = body().querySelector<HTMLInputElement>('.csw-search__in')!;
    await setInput(search, 'flux');
    expect(body().querySelector('.csw-whybody')).toBeNull();
    expect(scroll.scrollTop).toBe(0);

    // Clear, open pack panel, then type -> closes pack panel
    await setInput(search, '');
    const packBtn = [...body().querySelectorAll<HTMLButtonElement>('.csw-head__btns button')][1];
    packBtn.click();
    await flushPromises();
    expect(body().querySelector('.csw-packpanel')).not.toBeNull();
    await setInput(search, 'NoSuchSwitch999');
    expect(body().querySelector('.csw-packpanel')).toBeNull();

    // Zero hits in both tabs: status line (role="status") carries the one no-match sentence, not repeated in the radiogroup
    const status = body().querySelector<HTMLElement>('[data-testid="search-status"]')!;
    expect(status).not.toBeNull();
    expect(status.getAttribute('role')).toBe('status');
    expect(status.textContent?.trim()).toBe(t('csw.noMatch', { q: 'NoSuchSwitch999' }));
    const noMatchEls = [...body().querySelectorAll<HTMLElement>('.csw-nomatch')];
    expect(noMatchEls).toHaveLength(1);
    expect(status.contains(noMatchEls[0])).toBe(true);
    expect(body().querySelector('.csw-radios .csw-nomatch')).toBeNull();
    expect(body().querySelector('.csw-radios')?.textContent).not.toContain(t('csw.noMatch', { q: 'NoSuchSwitch999' }));

    // ArrowRight passes from the last own row directly to the first shared/ready row in one radiogroup
    // "jade" matches own catalog Gateron Jade entries AND ready-made/shared Jade entries
    await setInput(search, 'jade');
    const ownMatches = [...body().querySelectorAll<HTMLElement>('.csw-radios .sw-opt[data-id]')];
    const sharedMatches = [...body().querySelectorAll<HTMLElement>('.csw-radios .sw-opt[data-uid]:not([aria-disabled="true"])')];
    expect(ownMatches.length).toBeGreaterThan(0);
    expect(sharedMatches.length).toBeGreaterThan(1); // at least one match + generic

    const lastOwn = ownMatches.at(-1)!;
    const firstShared = sharedMatches[0];
    lastOwn.focus();
    lastOwn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await flushPromises();
    expect(document.activeElement).toBe(firstShared);
    expect(firstShared.getAttribute('aria-checked')).toBe('true');

    // Esc while a shared/custom row is chosen -> dialog stays open and Shared tab opens
    search.focus();
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(body().querySelector('[role="dialog"]')).not.toBeNull();
    expect(tabById('shared').getAttribute('aria-selected')).toBe('true');

    // Now search "Wukong" from Shared tab, choose own catalog row Wukong HE (12464), then Esc -> Own tab + Everglide sub-tab opens!
    await setInput(search, 'Wukong HE');
    const wukongTile = body().querySelector<HTMLElement>('.csw-radios .sw-opt[data-id="12464"]')!;
    expect(wukongTile).not.toBeNull();
    wukongTile.click();
    await flushPromises();
    // Typing a non-matching query keeps chosen Wukong HE in summary
    await setInput(search, 'NoSuchSwitch999');
    expect(body().querySelector('.swp__sum')?.textContent).toContain('Wukong HE');

    search.focus();
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(body().querySelector('[role="dialog"]')).not.toBeNull();
    expect(tabById('own').getAttribute('aria-selected')).toBe('true');
    expect(body().querySelector('.swp__subtabs [role="tab"][aria-selected="true"]')?.textContent).toContain('Everglide');
    expect(ex).not.toHaveBeenCalled();
  });

  it('generic mock without catalog: search works directly from the empty own tab with 0 HID', async () => {
    const { mock } = await setupGeneric();
    const ex = spyExchange(mock);

    // First button opens on empty Own tab
    (w!.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    expect(tabById('own').getAttribute('aria-selected')).toBe('true');
    expect(body().querySelector('[role="dialog"] [data-testid="switch-list-empty"]')).not.toBeNull();

    // Search field is present right above the tabs and searches Shared rows
    const search = body().querySelector<HTMLInputElement>('.csw-search__in')!;
    expect(search).not.toBeNull();
    await setInput(search, '星瞳');
    expect(body().querySelector('[data-testid="search-status"]')?.textContent?.trim()).toBe(t('swl.found', { n: 1 }));
    expect(tileByUid(STARRY_PUPIL.uid)).not.toBeNull();
    expect(body().querySelector('.csw-nomatch')).toBeNull();

    // Choose Starry Pupil then Esc -> returns to Shared tab (where it lives) with dialog open
    tileByUid(STARRY_PUPIL.uid).click();
    await flushPromises();
    search.focus();
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(body().querySelector('[role="dialog"]')).not.toBeNull();
    expect(tabById('shared').getAttribute('aria-selected')).toBe('true');
    expect(ex).not.toHaveBeenCalled();
  });
});
