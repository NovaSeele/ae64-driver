// Review of 9f4a915 (SWL-2d): gaps the UI tests leave open.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeepAlive, defineComponent, h, ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import SwitchCard from '../src/components/performance/SwitchCard.vue';
import SwitchTab from '../src/components/switch/SwitchTab.vue';
import { useToast } from '../src/components/ui/toast';
import type { CustomSwitch } from '../src/data/customSwitch';
import { SHARED_SWITCHES } from '../src/data/sharedSwitches';
import { switchName } from '../src/data/switchDisplay';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { GenericMockTransport } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { encodePerformance } from '../src/protocol/codec';
import { isWriteCommand } from '../src/protocol/safety';
import { saveSwitchList } from '../src/swl';
import { summarizeLeftOut, summarizeLowered } from '../src/lib/switchOpText';
import type { GenericSwitchPlanKey } from '../src/stores/genericSwitch';
import { useDeviceStore } from '../src/stores/device';
import { useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { fastShortTimers } from './helpers/fastShortTimers';
import { waitForAutoWrites } from './helpers/mkbwAuto';

vi.setConfig({ testTimeout: 30_000 });

const SHARED_0 = SHARED_SWITCHES[0]; // 3310 / 20500 (or first shared row)
const SHARED_1 = SHARED_SWITCHES.find((s) => s.rangeMax !== SHARED_0.rangeMax && s.coefficient !== SHARED_0.coefficient)!;
const SHARED_SHORT = SHARED_SWITCHES.reduce((min, r) => (r.rangeMax < min.rangeMax ? r : min), SHARED_SWITCHES[0]);

interface MockStorageView {
  ram: {
    axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
    profiles: { keymap: number[][][]; perf: Map<string, number[]>; advanced: Map<string, number[]> }[];
  };
  flash: {
    axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
    profiles: { keymap: number[][][]; perf: Map<string, number[]>; advanced: Map<string, number[]> }[];
  };
}

function mockStorage(mock: GenericMockTransport): MockStorageView {
  return (mock as unknown as { storage: MockStorageView }).storage;
}

function setPerfInMock(mock: GenericMockTransport, pos: KeyPos, perf: Performance, profile = 0): void {
  const st = mockStorage(mock);
  const pk = `${pos.row}:${pos.col}`;
  const bytes = encodePerformance(pos, perf).slice(4, 20);
  for (const bank of [st.ram, st.flash]) {
    bank.profiles[profile].perf.set(pk, bytes.slice());
    bank.axis.set(pk, {
      calibrate: perf.calibrate,
      axisV2Id: perf.axisV2Id,
      axisRangeMax: perf.axisRangeMax,
      axisCoefficient: perf.axisCoefficient,
    });
  }
}

function setAllKeysTripleInMock(
  mock: GenericMockTransport,
  keys: readonly KeyPos[],
  triple: { id: number; r: number; c: number },
): void {
  const st = mockStorage(mock);
  for (const k of keys) {
    const pk = `${k.row}:${k.col}`;
    for (const bank of [st.ram, st.flash]) {
      const ax = bank.axis.get(pk);
      if (ax) {
        ax.axisV2Id = triple.id;
        ax.axisRangeMax = triple.r;
        ax.axisCoefficient = triple.c;
      }
    }
  }
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function framesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => [...e.req]);
}

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return framesSince(mock, startIdx).filter((f) => isWriteCommand(f));
}

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<i />' } },
      { path: '/performance', component: { template: '<i />' } },
      { path: '/settings', component: { template: '<i />' } },
      { path: '/keymap', component: { template: '<i />' } },
      { path: '/lighting', component: { template: '<i />' } },
      { path: '/advanced', component: { template: '<i />' } },
      { path: '/profiles', component: { template: '<i />' } },
      { path: '/macro', component: { template: '<i />' } },
      { path: '/diagnostics', component: { template: '<i />' } },
    ],
  });
}

const body = () => document.body;
const tileByUid = (uid: string) => body().querySelector<HTMLElement>(`.sw-opt[data-uid="${uid}"]`)!;
const footBtns = () => [...body().querySelectorAll<HTMLButtonElement>('.dlg__foot button')];
const footBtn = (text: string) => footBtns().find((b) => b.textContent?.trim() === text);

async function connectGenericReady(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions & { useSharedTriple?: boolean; loadPerf?: boolean } = {},
) {
  const { useSharedTriple = true, loadPerf = true, ...mockOpts } = opts;
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  const perf = usePerformanceStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...mockOpts });
  const mock = device.transport as GenericMockTransport;
  if (useSharedTriple) {
    setAllKeysTripleInMock(mock, device.keys, {
      id: SHARED_0.id,
      r: SHARED_0.rangeMax,
      c: SHARED_0.coefficient,
    });
  }
  await waitForAutoWrites(mkbw);
  if (loadPerf) await perf.load(true);
  clearToasts();
  return { device, mkbw, perf, mock };
}

let w: VueWrapper | null = null;
let restorePoll: (() => void) | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
  setLocale('vi');
  clearToasts();
  installLocks();
  fastShortTimers();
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
  removeLocks();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});


const WAIT = { timeout: 15_000 };
const isCommit = (f: ArrayLike<number>) => f[0] === 0x02 && f[1] === 0x02;
const isPerfRead = (f: ArrayLike<number>, k: KeyPos) => f[0] === 0x04 && f[1] === 0x01 && f[2] === k.row && f[3] === k.col;
const isPerfWrite = (f: ArrayLike<number>, k: KeyPos) => f[0] === 0x04 && f[1] === 0x02 && f[2] === k.row && f[3] === k.col;
const toastTexts = () => useToast().items.value.map((x) => x.text).join(' | ');
const alertText = () => body().querySelector('[data-testid="switch-op-error"]')?.textContent ?? '';

function setRc(mock: GenericMockTransport, k: KeyPos, r: number, c: number): void {
  for (const bank of [mockStorage(mock).ram, mockStorage(mock).flash]) {
    const ax = bank.axis.get(`${k.row}:${k.col}`)!;
    ax.axisRangeMax = r;
    ax.axisCoefficient = c;
  }
}

/** The card inside a KeepAlive, as the pages of the app are; `show.value = false` leaves the page. */
async function mountCard(ids: number[]) {
  const show = ref(true);
  const Host = defineComponent({
    setup: () => () => h(KeepAlive, null, { default: () => (show.value ? h(SwitchCard, { ids }) : h(Away)) }),
  });
  w = mount(Host, { global: { plugins: [makeRouter()] }, attachTo: document.body });
  await flushPromises();
  return show;
}
const Away = defineComponent({ render: () => h('i') });

async function askFor(uid: string, n: number) {
  (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
  await flushPromises();
  tileByUid(uid).click();
  await flushPromises();
  footBtn(t('sw.apply', { n }))!.click();
  await flushPromises();
}

describe('U-1: the page is left while the operation runs (browser Back); the result is still told', () => {
  it('G-51 picker, a stop: a toast says that writing stopped', async () => {
    const { device, mkbw, mock } = await connectGenericReady('g60');
    const show = await mountCard([0, 1]);
    await askFor(SHARED_1.uid, 2);
    mock.setReplyOverride((req) => {
      if (!isPerfWrite(req, device.keys[0])) return undefined;
      show.value = false;
      setRc(mock, device.keys[0], 3500, 19008);
      return [...req];
    });
    footBtn(t('sw.askYes'))!.click();
    await vi.waitFor(() => expect(mkbw.boardStop !== null && !mkbw.switchOpRunning).toBe(true), WAIT);
    await flushPromises();
    expect(body().querySelector('[role="dialog"]')).toBeNull();
    expect(useToast().items.value.length).toBeGreaterThan(0);
  });

  it('G-52 picker, first key saved and the second refused: a toast says how many keys changed', async () => {
    const { device, mkbw, mock } = await connectGenericReady('g60');
    const show = await mountCard([0, 1]);
    await askFor(SHARED_1.uid, 2);
    const k1 = device.keys[1];
    useSyncStore().setGenericHooks({
      checkJobRow: (_kind: unknown, targets: readonly { target: string }[]) =>
        (targets.some((x) => x.target === `perf:${k1.row},${k1.col}`) ? 'row refused' : null),
    } as never);
    mock.setReplyOverride((req) => { if (isPerfWrite(req, device.keys[0])) show.value = false; return undefined; });
    footBtn(t('sw.askYes'))!.click();
    await vi.waitFor(() => expect(show.value === false && !mkbw.switchOpRunning).toBe(true), WAIT);
    await flushPromises();
    expect(toastTexts()).toContain(t('swl.op.partSaved', { a: 1, b: 1 }));
  });

  it('G-53 return dialog, a stop: a toast says that writing stopped', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([0, 1], {
      origin: 'list', rangeUm: SHARED_1.rangeMax, coefficient: SHARED_1.coefficient, assign: null,
    });
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(true);
    clearToasts();
    const show = await mountCard([0, 1]);
    (w!.find('[data-testid="switch-return-btn"]').element as HTMLElement).click();
    await flushPromises();
    mock.setReplyOverride((req) => {
      if (!isPerfWrite(req, device.keys[0])) return undefined;
      show.value = false;
      setRc(mock, device.keys[0], 3700, 19108);
      return [...req];
    });
    footBtn(t('swl.ret.askYes'))!.click();
    await vi.waitFor(() => expect(mkbw.boardStop !== null && !mkbw.switchOpRunning).toBe(true), WAIT);
    await flushPromises();
    expect(useToast().items.value.length).toBeGreaterThan(0);
  });
});

describe('U-2: own-list row', () => {
  it('G-54 the row the key already shows is "the same switch", not a rename', async () => {
    const { device, perf } = await connectGenericReady('g60');
    expect(saveSwitchList(device.info!.boardIdHex, {
      from: 'hub.xsyd.top',
      kind: 'test',
      rows: [{ id: SHARED_0.id, rangeUm: SHARED_0.rangeMax, coefficient: SHARED_0.coefficient, name: 'Maker name', group: 'Gateron', color: '' }],
    })).toBe(true);
    await flushPromises();
    expect(perf.keySwitch(0)).toMatchObject({ kind: 'imported' });
    w = mount(SwitchCard, { props: { ids: [0] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
    await flushPromises();
    [...body().querySelectorAll<HTMLElement>('.sw-opt')].find((x) => x.textContent?.includes(switchName(SHARED_0)))!.click();
    await flushPromises();
    expect(footBtn(t('csw.renameApply', { n: 1 }))).toBeUndefined();
    expect(footBtn(t('sw.applyBare'))!.disabled).toBe(true);
    expect(body().querySelector('[data-testid="apply-disabled-why"]')?.textContent?.trim()).toBe(t('sw.same'));
  });

  it('G-55 a row that is a shared switch gives the key the shared name; one with another R does not', async () => {
    const { device, perf } = await connectGenericReady('g60');
    expect(saveSwitchList(device.info!.boardIdHex, {
      from: 'hub.xsyd.top',
      kind: 'test',
      rows: [
        { id: SHARED_1.id, rangeUm: SHARED_1.rangeMax, coefficient: SHARED_1.coefficient, name: 'Same as shared', group: 'Gateron', color: '' },
        { id: SHARED_SHORT.id, rangeUm: SHARED_SHORT.rangeMax + 40, coefficient: SHARED_SHORT.coefficient, name: 'Other travel', group: 'Gateron', color: '' },
      ],
    })).toBe(true);
    await flushPromises();
    for (const [name, uid] of [[switchName(SHARED_1), SHARED_1.uid], ['Other travel', undefined]] as const) {
      w = mount(SwitchCard, { props: { ids: [0] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
      await flushPromises();
      (w.findAll('.swc__foot button')[0].element as HTMLElement).click();
      await flushPromises();
      body().querySelectorAll<HTMLElement>('[role="tab"]')[0].click();
      await flushPromises();
      [...body().querySelectorAll<HTMLElement>('.sw-opt')].find((x) => x.textContent?.includes(name))!.click();
      await flushPromises();
      footBtn(t('sw.apply', { n: 1 }))!.click();
      await flushPromises();
      footBtn(t('swl.askNo'))!.click();
      await vi.waitFor(() => expect(body().querySelector('[role="dialog"]')).toBeNull(), WAIT);
      await flushPromises();
      expect(perf.assignments[0] ?? undefined).toBe(uid);
      w.unmount();
      w = null;
      document.body.innerHTML = '';
    }
  });
});

describe('U-3: texts of a stop', () => {
  it('G-56 no answer to the last look: the text does not claim that a key holds another value', async () => {
    const { device, mkbw, mock } = await connectGenericReady('g60');
    await mountCard([0, 1]);
    await askFor(SHARED_1.uid, 2);
    let commits = 0;
    let sawSecond = false;
    mock.setReplyOverride((req) => {
      if (isCommit(req)) commits++;
      if (commits === 2 && isPerfRead(req, device.keys[1])) sawSecond = true;
      return sawSecond && isPerfRead(req, device.keys[0]) ? null : undefined;
    });
    footBtn(t('sw.askYes'))!.click();
    await vi.waitFor(() => expect(alertText()).not.toBe(''), WAIT);
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.journal).toHaveLength(0);
    expect(alertText()).toBe(t('swl.op.stoppedAfter', { card: t('mkbw.card.title'), page: t('page.settings') }) + t('mkbw.stop.howToRecover'));
    expect(alertText()).not.toMatch(/chưa nhận đúng|giá trị khác|sai/i);
  });

  it('G-57 a read before the first write gets no answer: the dialog says why, not only "no key changed"', async () => {
    const { device, mkbw, mock } = await connectGenericReady('g60');
    await mountCard([0, 1]);
    await askFor(SHARED_1.uid, 2);
    const start = mock.frameLog.length;
    mock.setReplyOverride((req) => (isPerfRead(req, device.keys[0]) ? null : undefined));
    footBtn(t('sw.askYes'))!.click();
    await vi.waitFor(() => expect(alertText()).not.toBe(''), WAIT);
    await flushPromises();
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(mkbw.switchOpRunning).toBe(false);
    expect(alertText().replace(t('swl.op.noneSaved'), '').trim()).not.toBe('');
  });

  it('G-58 a journal key whose id moved: the restore message does not say that backups never change switches', async () => {
    const { mkbw, perf, mock, device } = await connectGenericReady('g60', { quirks: { idMoves: true } });
    const plan = perf.planGenericSwitch([0, 1], { origin: 'list', rangeUm: SHARED_1.rangeMax, coefficient: SHARED_1.coefficient, assign: null });
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(false);
    const res = await mkbw.restoreJournal();
    const now = await mock.getPerformance(device.keys[0]);
    expect(now.axisRangeMax).toBe(SHARED_1.rangeMax);
    expect(res.message).not.toContain(t('mkbw.restore.switchDiffers', { k: 1 }));
  });
});


const custom = (uid: `u-${string}`, r: number, c: number): CustomSwitch => ({
  uid, name: uid, maker: 'DIY', travelUm: r, rangeUm: r, coefficient: c, curve: { kind: 'manual' }, color: '', note: '',
});
const asking = () => body().querySelector('.csw-ask') !== null;
const checkedUid = () => body().querySelector<HTMLElement>('.sw-opt[aria-checked="true"]')?.dataset.uid;
const whyText = () => body().querySelector('[data-testid="apply-disabled-why"]')?.textContent?.trim();

describe('the question and the error line', () => {
  it('G-60 values or the profile change while the question is open: back to the summary', async () => {
    const { device, perf } = await connectGenericReady('g60');
    await mountCard([0]);
    await askFor(SHARED_1.uid, 1);
    expect(asking()).toBe(true);
    perf.values = { ...perf.values, 0: { ...perf.values[0], normalPress: 1.7 } };
    await flushPromises();
    expect(asking()).toBe(false);
    footBtn(t('sw.apply', { n: 1 }))!.click();
    await flushPromises();
    expect(asking()).toBe(true);
    device.activeProfile = 1;
    await flushPromises();
    expect(asking()).toBe(false);
  });

  it('G-61 the error of the last try goes when another switch is chosen or the picker opens again', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    expect(saveSwitchList(device.info!.boardIdHex, {
      from: 'hub.xsyd.top', kind: 'test',
      rows: [{ id: 44444, rangeUm: 3520, coefficient: 19222, name: 'Own row', group: 'Gateron', color: '' }],
    })).toBe(true);
    await mountCard([0]);
    const fail = async () => {
      const v = await mock.getPerformance(device.keys[0]);
      footBtn(t('sw.apply', { n: 1 }))!.click();
      await flushPromises();
      setPerfInMock(mock, device.keys[0], { ...v, normalPress: v.normalPress + 0.1, normalRelease: v.normalPress + 0.1 });
      footBtn(t('swl.askNo'))!.click();
      await vi.waitFor(() => expect(alertText()).toContain(t('swl.op.changed')), WAIT);
      await perf.load(true);
      await flushPromises();
    };
    const openShared = async () => {
      (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
      await flushPromises();
      tileByUid(SHARED_1.uid).click();
      await flushPromises();
    };
    await openShared();
    await fail();
    tileByUid(SHARED_SHORT.uid).click();
    await flushPromises();
    expect(alertText()).toBe('');
    await fail();
    footBtn(t('sw.cancel'))!.click();
    await flushPromises();
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    expect(alertText()).toBe('');
    tileByUid(SHARED_1.uid).click();
    await flushPromises();
    await fail();
    body().querySelectorAll<HTMLElement>('[role="tab"]')[0].click();
    await flushPromises();
    [...body().querySelectorAll<HTMLElement>('.sw-opt')].find((x) => x.textContent?.includes('Own row'))!.click();
    await flushPromises();
    expect(alertText()).toBe('');
  });

  it('G-62 while it runs, neither a click nor an arrow key chooses another switch', async () => {
    const { mkbw, mock } = await connectGenericReady('g60');
    await mountCard([0]);
    await askFor(SHARED_1.uid, 1);
    const target = mock as unknown as { exchange: (f: Uint8Array, ms?: number) => Promise<Uint8Array> };
    const real = target.exchange.bind(mock);
    let go!: () => void;
    let held = false;
    vi.spyOn(target, 'exchange').mockImplementation(async (f, ms) => {
      if (!held && f[0] === 0x04 && f[1] === 0x02) { held = true; await new Promise<void>((r) => { go = r; }); }
      return real(f, ms);
    });
    footBtn(t('swl.askNo'))!.click();
    await vi.waitFor(() => expect(held).toBe(true), WAIT);
    await flushPromises();
    tileByUid(SHARED_SHORT.uid).click();
    await flushPromises();
    expect(checkedUid()).toBe(SHARED_1.uid);
    tileByUid(SHARED_1.uid).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await flushPromises();
    expect(checkedUid()).toBe(SHARED_1.uid);
    expect(asking()).toBe(true);
    go();
    await vi.waitFor(() => expect(mkbw.switchOpRunning).toBe(false), WAIT);
  });
});

describe('when only the name can change', () => {
  it('G-63 no serial: no name can be kept, so no rename is offered', async () => {
    const { perf } = await connectGenericReady('g60', { quirks: { serial: '000000000000000000000000' } });
    expect(perf.saveCustomSwitch(custom('u-alias', SHARED_0.rangeMax, SHARED_0.coefficient))).toBe(true);
    await mountCard([0]);
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid('u-alias').click();
    await flushPromises();
    expect(footBtn(t('csw.renameApply', { n: 1 }))).toBeUndefined();
    expect(whyText()).toBe(t('sw.same'));
  });

  it('G-64 a key in an unknown mode: no rename, the mode line is shown', async () => {
    const { perf } = await connectGenericReady('g60');
    expect(perf.saveCustomSwitch(custom('u-alias', SHARED_0.rangeMax, SHARED_0.coefficient))).toBe(true);
    perf.values = { ...perf.values, 0: { ...perf.values[0], mode: 9 as never } };
    await mountCard([0]);
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid('u-alias').click();
    await flushPromises();
    expect(footBtn(t('csw.renameApply', { n: 1 }))).toBeUndefined();
    expect(whyText()).toBe(t('swl.whyNoKeys'));
    expect(body().querySelector('[data-testid="generic-leftout-mode"]')).not.toBeNull();
  });
});

describe('summary lines', () => {
  it('G-65 nothing chosen and writing is off: the reason is shown at once', async () => {
    const { device, mkbw } = await connectGenericReady('g60');
    mkbw.writesEnabled = false;
    await mountCard([0]);
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    expect(checkedUid()).toBeUndefined();
    expect(whyText()).toBe(t('swl.whyWritesOff', { name: device.displayName }));
  });

  it('G-66 no serial, all keys: no second line when the own list holds the new values', async () => {
    const { device, perf } = await connectGenericReady('g60', { quirks: { serial: '000000000000000000000000' } });
    const all = device.keys.map((k) => k.id);
    expect(perf.saveCustomSwitch(custom('u-own', 3510, 19333))).toBe(true);
    await mountCard(all);
    (w!.findAll('.swc__foot button')[1].element as HTMLElement).click();
    await flushPromises();
    tileByUid('u-own').click();
    await flushPromises();
    expect(body().querySelector('[data-testid="generic-noserial-unknown"]')).not.toBeNull();
    expect(saveSwitchList(device.info!.boardIdHex, {
      from: 'hub.xsyd.top', kind: 'test',
      rows: [{ id: SHARED_0.id, rangeUm: 3510, coefficient: 19333, name: 'Own row', group: 'Gateron', color: '' }],
    })).toBe(true);
    await flushPromises();
    expect(body().querySelector('[data-testid="generic-noserial-unknown"]')).toBeNull();
  });
});

const retBtn = () => w!.find<HTMLButtonElement>('[data-testid="switch-return-btn"]');
const change = async (ids: number[], r = SHARED_1.rangeMax, c = SHARED_1.coefficient, assign: string | null = null) => {
  const perf = usePerformanceStore();
  const res = await perf.applyGenericSwitch(perf.planGenericSwitch(ids, { origin: 'list', rangeUm: r, coefficient: c, assign } as never), { replaced: false });
  expect(res.ok).toBe(true);
};
const openReturn = async () => {
  await retBtn().trigger('click');
  await flushPromises();
};
const closed = () => vi.waitFor(() => expect(body().querySelector('[role="dialog"]')).toBeNull(), WAIT);

describe('return dialog', () => {
  it('G-67 the answer decides the recalibration mark; focus, one run for a double click, cannot be closed while it runs', async () => {
    const { mkbw, perf, mock } = await connectGenericReady('g60');
    await change([0]);
    await mountCard([0]);
    await openReturn();
    expect(document.activeElement).toBe(footBtn(t('swl.ret.askYes')));
    clearToasts();
    footBtn(t('swl.askNo'))!.click();
    await closed();
    await flushPromises();
    expect(perf.needsCal).toEqual([]);
    expect(useToast().items.value.at(-1)).toMatchObject({ text: t('swl.ret.ok', { n: 1 }), kind: 'success' });

    await change([0]);
    await flushPromises();
    const target = mock as unknown as { exchange: (f: Uint8Array, ms?: number) => Promise<Uint8Array> };
    const real = target.exchange.bind(mock);
    let go!: () => void;
    let held = false;
    vi.spyOn(target, 'exchange').mockImplementation(async (f, ms) => {
      if (!held && f[0] === 0x04 && f[1] === 0x02) { held = true; await new Promise<void>((r) => { go = r; }); }
      return real(f, ms);
    });
    const spy = vi.spyOn(perf, 'applyGenericSwitch');
    await openReturn();
    const yes = footBtn(t('swl.ret.askYes'))!;
    yes.click();
    yes.click();
    await vi.waitFor(() => expect(held).toBe(true), WAIT);
    await flushPromises();
    body().querySelector<HTMLElement>('.dlg__panel')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(body().querySelector('[data-testid="switch-return-dialog"]')).not.toBeNull();
    go();
    await closed();
    await flushPromises();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mkbw.switchOpRunning).toBe(false);
    expect(perf.needsCal).toEqual([0]);
  });

  it('G-68 keys whose first value comes from another profile get their own row', async () => {
    const { device, mkbw, perf } = await connectGenericReady('g60');
    await change([0]);
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await perf.load(true);
    await change([0, 1], 3550, 19550);
    await mountCard([0, 1]);
    await openReturn();
    expect(body().querySelectorAll('[data-testid="switch-return-rows"] .swr__row')).toHaveLength(2);
    expect(body().querySelectorAll('[data-testid="return-from-profile"]')).toHaveLength(1);
  });

  it('G-69 an old error is gone when the dialog opens again', async () => {
    const { device, perf, mock } = await connectGenericReady('g60');
    await change([0]);
    await mountCard([0]);
    await openReturn();
    const v = await mock.getPerformance(device.keys[0]);
    setPerfInMock(mock, device.keys[0], { ...v, normalPress: v.normalPress + 0.1, normalRelease: v.normalPress + 0.1 });
    footBtn(t('swl.askNo'))!.click();
    await vi.waitFor(() => expect(alertText()).toContain(t('swl.op.changed')), WAIT);
    footBtn(t('sw.cancel'))!.click();
    await flushPromises();
    await perf.load(true);
    await flushPromises();
    await openReturn();
    expect(alertText()).toBe('');
  });
});

describe('return button while writing is off', () => {
  it('G-70 shown only for a key this app changed, that still has its id and is not back at its first values', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    await change([0, 1, 2]);
    // key 1 goes back to its first values, key 2 gets another id outside the app; key 5 was never changed
    expect((await perf.applyGenericSwitch(perf.planGenericSwitch([1], { origin: 'first' }), { replaced: false })).ok).toBe(true);
    const v2 = await mock.getPerformance(device.keys[2]);
    setPerfInMock(mock, device.keys[2], { ...v2, axisV2Id: v2.axisV2Id + 1 });
    const v5 = await mock.getPerformance(device.keys[5]);
    setPerfInMock(mock, device.keys[5], { ...v5, axisRangeMax: 3444, axisCoefficient: 19444 });
    await perf.load(true);
    mkbw.writesEnabled = false;
    for (const [id, shown] of [[0, true], [1, false], [2, false], [5, false]] as const) {
      w = mount(SwitchCard, { props: { ids: [id] }, global: { plugins: [makeRouter()] }, attachTo: document.body });
      await flushPromises();
      expect(retBtn().exists(), `key ${id}`).toBe(shown);
      w.unmount();
      w = null;
    }
  });
});

describe('forgotten row and toasts', () => {
  it('G-71 the forgotten row uses the record of the present profile', async () => {
    const { device, mkbw, perf } = await connectGenericReady('g60');
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await perf.load(true);
    await change([0], SHARED_1.rangeMax, SHARED_1.coefficient, SHARED_1.uid);
    setAllKeysTripleInMock(device.transport as GenericMockTransport, device.keys, { id: SHARED_0.id, r: SHARED_0.rangeMax, c: SHARED_0.coefficient });
    await perf.load(true);
    w = mount(SwitchTab, { global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    expect(w.findAll('.swp__chk-row')).toHaveLength(1);
  });

  it('G-72 a stop told in the dialog removes only its own toast', async () => {
    const { device, mock } = await connectGenericReady('g60');
    await mountCard([0]);
    useToast().show('another message', 'info');
    await askFor(SHARED_1.uid, 1);
    mock.setReplyOverride((req) => (isPerfWrite(req, device.keys[0]) ? [...req] : undefined));
    footBtn(t('swl.askNo'))!.click();
    await vi.waitFor(() => expect(alertText()).not.toBe(''), WAIT);
    expect(useToast().items.value.map((x) => x.text)).toEqual(['another message']);
  });
});

describe('counting for the summary lines', () => {
  const key = (id: number, over: Partial<Performance>, lowered: [string, number, number][]) => ({
    id,
    expected: { mode: 0, normalPress: 3.6, normalRelease: 3.6, rtFirstTouch: 3.6, rtPress: 0.5, rtRelease: 0.5, pressDeadStroke: 0, releaseDeadStroke: 0, ...over },
    lowered: lowered.map(([field, fromMm, toMm]) => ({ field, fromMm, toMm })),
  }) as unknown as GenericSwitchPlanKey;

  it('G-73 actuation and other distances, standard and Rapid Trigger, and the largest new value', () => {
    // standard: a release that follows the press is the same setting
    expect(summarizeLowered([key(1, {}, [['normalPress', 3.6, 3.4], ['normalRelease', 3.6, 3.4]])])).toMatchObject({ act: 1, other: 0, maxMm: '3.40' });
    // standard: a release of its own is another value
    expect(summarizeLowered([key(1, { normalPress: 3.7 }, [['normalRelease', 3.6, 3.4]])])).toMatchObject({ act: 0, other: 1 });
    // Rapid Trigger: the first touch is the actuation, the standard press is not
    expect(summarizeLowered([key(1, { mode: 2 as never }, [['rtFirstTouch', 3.6, 3.4]])])).toMatchObject({ act: 1, other: 0 });
    expect(summarizeLowered([key(1, { mode: 2 as never }, [['normalPress', 3.6, 3.4]])])).toMatchObject({ act: 0, other: 1 });
    expect(summarizeLowered([key(1, {}, [['normalPress', 3.6, 3.4]]), key(2, {}, [['rtFirstTouch', 3.6, 3.2]])])).toMatchObject({ act: 1, other: 1, maxMm: '3.40' });
  });

  it('G-74 left out: "same" and "never changed here" are information, the others warnings', () => {
    const why = ['unread', 'badTriple', 'mode', 'idChanged', 'noFirst', 'same', 'range'] as const;
    const lines = summarizeLeftOut(why.map((x, id) => ({ id, why: x })));
    expect(lines.filter((l) => !l.warn).map((l) => l.why)).toEqual(['noFirst', 'same']);
    expect(lines).toHaveLength(7);
  });
});

describe('U-1b: another page of the app takes this one away for good (only the Performance tabs are kept alive)', () => {
  /** The card as a route page: `show.value = false` unmounts it. */
  async function mountRoute(ids: number[]) {
    const show = ref(true);
    const Host = defineComponent({ setup: () => () => (show.value ? h(SwitchCard, { ids }) : h(Away)) });
    w = mount(Host, { global: { plugins: [makeRouter()] }, attachTo: document.body });
    await flushPromises();
    return show;
  }

  it('G-75 picker, a stop: a toast says that writing stopped and leads to the card', async () => {
    const { device, mkbw, mock } = await connectGenericReady('g60');
    const show = await mountRoute([0, 1]);
    await askFor(SHARED_1.uid, 2);
    mock.setReplyOverride((req) => {
      if (!isPerfWrite(req, device.keys[0])) return undefined;
      show.value = false;
      setRc(mock, device.keys[0], 3500, 19008);
      return [...req];
    });
    footBtn(t('sw.askYes'))!.click();
    await vi.waitFor(() => expect(mkbw.boardStop !== null && !mkbw.switchOpRunning).toBe(true), WAIT);
    await flushPromises();
    expect(body().querySelector('[role="dialog"]')).toBeNull();
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0]).toMatchObject({ kind: 'error' });
    expect(useToast().items.value[0].action).toBeDefined();
  });

  it('G-76 picker, first key saved and the second refused: a toast says how many keys changed', async () => {
    const { device, mkbw, mock } = await connectGenericReady('g60');
    const show = await mountRoute([0, 1]);
    await askFor(SHARED_1.uid, 2);
    const k1 = device.keys[1];
    useSyncStore().setGenericHooks({
      checkJobRow: (_kind: unknown, targets: readonly { target: string }[]) =>
        (targets.some((x) => x.target === `perf:${k1.row},${k1.col}`) ? 'row refused' : null),
    } as never);
    mock.setReplyOverride((req) => { if (isPerfWrite(req, device.keys[0])) show.value = false; return undefined; });
    footBtn(t('sw.askYes'))!.click();
    await vi.waitFor(() => expect(show.value === false && !mkbw.switchOpRunning).toBe(true), WAIT);
    await flushPromises();
    expect(toastTexts()).toContain(t('swl.op.partSaved', { a: 1, b: 1 }));
  });

  it('G-77 return dialog, a stop: a toast says that writing stopped', async () => {
    const { device, mkbw, perf, mock } = await connectGenericReady('g60');
    const plan = perf.planGenericSwitch([0, 1], {
      origin: 'list', rangeUm: SHARED_1.rangeMax, coefficient: SHARED_1.coefficient, assign: null,
    });
    expect((await perf.applyGenericSwitch(plan, { replaced: false })).ok).toBe(true);
    clearToasts();
    const show = await mountRoute([0, 1]);
    (w!.find('[data-testid="switch-return-btn"]').element as HTMLElement).click();
    await flushPromises();
    mock.setReplyOverride((req) => {
      if (!isPerfWrite(req, device.keys[0])) return undefined;
      show.value = false;
      setRc(mock, device.keys[0], 3700, 19108);
      return [...req];
    });
    footBtn(t('swl.ret.askYes'))!.click();
    await vi.waitFor(() => expect(mkbw.boardStop !== null && !mkbw.switchOpRunning).toBe(true), WAIT);
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].action).toBeDefined();
  });

  it('G-78 picker, all saved: the usual toast comes once', async () => {
    const { device, mkbw, mock } = await connectGenericReady('g60');
    const show = await mountRoute([0, 1]);
    await askFor(SHARED_1.uid, 2);
    mock.setReplyOverride((req) => { if (isPerfWrite(req, device.keys[0])) show.value = false; return undefined; });
    footBtn(t('swl.askNo'))!.click();
    await vi.waitFor(() => expect(show.value === false && !mkbw.switchOpRunning).toBe(true), WAIT);
    await flushPromises();
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].kind).toBe('success');
    expect(body().querySelector('[role="dialog"]')).toBeNull();
  });
});
