// OBL part C UI tests: all states in vi/en/zh, light & dark themes, 320 px & 960 px layout,
// keyboard-only focus (never lost to body), leaving the page in both ways (KeepAlive tab switch & route unmount),
// keyboard swap while waiting, double click, hand-list replacement, picker open / choice / swap question / running op,
// fixed/unknown/AE64/demo rendering, manual link to #/switch-list, ConnectScreen, and README disclosures.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { nextTick } from 'vue';
import * as fs from 'node:fs';
import * as path from 'node:path';

const connectHidHook = vi.hoisted(() => ({
  next: null as (() => Promise<unknown>) | null,
}));

vi.mock('../src/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/protocol')>();
  return {
    ...actual,
    connectHid: (...args: Parameters<typeof actual.connectHid>) =>
      connectHidHook.next ? (connectHidHook.next() as ReturnType<typeof actual.connectHid>) : actual.connectHid(...args),
  };
});

import App from '../src/App.vue';
import ConnectScreen from '../src/components/shell/ConnectScreen.vue';
import SwitchCard from '../src/components/performance/SwitchCard.vue';
import SwitchListFetch from '../src/components/switch/SwitchListFetch.vue';
import { installPerfTabGuard, routes } from '../src/router';
import { TransportTimeoutError } from '../src/protocol';
import { replyMatches } from '../src/protocol/client';
import { createGenericMock } from '../src/protocol/mockGeneric';
import type { GenericMockName, GenericMockOptions, GenericMockTransport } from '../src/protocol/mockGeneric';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useMkbwStore } from '../src/stores/mkbw';
import { POLL_INTERVAL_MS, useSwitchFetchStore } from '../src/stores/switchFetch';
import { useToast } from '../src/components/ui/toast';
import { SWL_LIST_SCHEMA, getSwitchList, removeSwitchList, saveSwitchList } from '../src/swl';
import { sharedById } from '../src/data/sharedSwitches';
import { setLocale } from '../src/i18n/locale';
import { t, vi as viDict } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { zh as zhDict } from '../src/i18n/zh';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

const G60_BOARD = '00f00001';
const G60_VIDPID = '1ca6f001';
const G60_KEY = `${G60_BOARD}-${G60_VIDPID}`;
const G75_BOARD = '00f00002';
const G75_VIDPID = '38a6f002';
const G75_KEY = `${G75_BOARD}-${G75_VIDPID}`;
const UR_ICE = sharedById(12432)!;
const STARRY_PUPIL = sharedById(18560)!;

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

function makeResponse(status: number, body: string): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: vi.fn(async () => body),
  } as unknown as Response;
}

function makeServerListBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: SWL_LIST_SCHEMA,
    board: G60_BOARD,
    vidPid: G60_VIDPID,
    kind: 'v2',
    from: 'hub.xsyd.top',
    fetchedAt: '2026-12-24T00:00:00.000Z',
    rows: [
      [12432, 3310, 20500, 'Fetched Own Ice', 'GATERON', '#88c0d0'],
      [16640, 3500, 19000, 'Fetched Own TTC', 'TTC', '#d08770'],
    ],
    ...overrides,
  });
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function makeInstantGenericMock(name: GenericMockName, opts: GenericMockOptions = {}): GenericMockTransport {
  const mock = createGenericMock(name, { latencyMs: 0, ...opts });
  const target = mock as unknown as {
    exchange(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array>;
    handleGeneric(req: readonly number[]): Uint8Array | null;
  };
  vi.spyOn(target, 'exchange').mockImplementation((frame: Uint8Array) => {
    const req = Array.from(frame);
    const reply = target.handleGeneric(req);
    mock.frameLog.push({ req, reply: reply ? Array.from(reply) : null });
    if (!reply || !replyMatches(frame, reply)) {
      return Promise.reject(new TransportTimeoutError(Array.from(frame.slice(0, 2))));
    }
    return Promise.resolve(reply);
  });
  return mock;
}

async function connectRealGeneric(
  name: GenericMockName = 'g60',
  opts: GenericMockOptions = {},
): Promise<{ device: ReturnType<typeof useDeviceStore>; mock: GenericMockTransport; perf: ReturnType<typeof usePerformanceStore> }> {
  const mock = makeInstantGenericMock(name, opts);
  connectHidHook.next = async () => mock;
  const device = useDeviceStore();
  await device.connect();
  connectHidHook.next = null;
  const perf = usePerformanceStore();
  await perf.load();
  await flushPromises();
  return { device, mock, perf };
}

beforeEach(() => {
  connectHidHook.next = null;
  activePinia = createPinia();
  setActivePinia(activePinia);
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  useToast().items.value = [];
  restorePoll = pauseProfilePoll();
  document.documentElement.removeAttribute('data-theme');
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 960 } }]); }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  connectHidHook.next = null;
  for (const w of wrappers.splice(0)) {
    try { w.unmount(); } catch { /* already unmounted */ }
  }
  useSwitchFetchStore().stopAll();
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
  (activePinia as unknown as { _e?: { stop(): void } } | null)?._e?.stop();
  restorePoll?.();
  restorePoll = null;
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('data-theme');
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OBL UI texts (vi, en, zh), themes (light/dark), and widths (320 px / 960 px)', () => {
  const FETCH_KEYS = [
    'swl.fetch.btn',
    'swl.fetch.line',
    'swl.fetch.working',
    'swl.fetch.none',
    'swl.fetch.failed',
    'swl.fetch.retry',
    'swl.fetch.manual',
  ] as const;

  it('keeps the disabled button readable while working (its text is the progress message)', () => {
    const src = fs.readFileSync(path.resolve('src/components/switch/SwitchListFetch.vue'), 'utf8').replace(/\r\n/g, '\n');
    expect(src).toMatch(/\.swlf \.swlf__btn:disabled \{\n {2}opacity: 1;\n {2}cursor: progress;\n\}/);
  });

  it('pins exact contract texts in vi & en, checks zh rules, confirms all keys used and swl.connectLink removed', () => {
    // Contract §4.2 & §4.5 exact strings
    expect(viDict['swl.fetch.btn']).toBe('Lấy danh sách switch cho phím này');
    expect(viDict['swl.fetch.line']).toBe('Máy chủ EverDriver mở web hãng và lấy danh sách theo mã phím.');
    expect(viDict['swl.fetch.working']).toBe('Đang lấy từ web hãng… có thể mất 1–2 phút');
    expect(viDict['swl.res.used']).toBe('Đã thêm {n} switch cho {name}.');
    expect(viDict['swl.fetch.none']).toBe('Web hãng chưa trả danh sách cho phím này. Danh mục chung vẫn dùng được.');
    expect(viDict['swl.fetch.failed']).toBe('Chưa lấy được từ web hãng. Danh mục chung vẫn dùng được.');
    expect(viDict['swl.fetch.retry']).toBe('Thử lại');
    expect(viDict['swl.fetch.manual']).toBe('Cách thủ công');

    expect(enDict['swl.fetch.btn']).toBe('Get the switch list for this keyboard');
    expect(enDict['swl.fetch.line']).toBe('EverDriver\'s server opens the maker\'s site and gets the list by keyboard model.');
    expect(enDict['swl.fetch.working']).toBe('Getting it from the maker\'s site… it can take 1–2 minutes');
    expect(enDict['swl.fetch.none']).toBe('The maker\'s site gave no list for this keyboard. The shared list still works.');
    expect(enDict['swl.fetch.failed']).toBe('Could not get it from the maker\'s site. The shared list still works.');
    expect(enDict['swl.fetch.retry']).toBe('Try again');
    expect(enDict['swl.fetch.manual']).toBe('Manual way');

    // swl.connectLink removed in all three locales
    expect('swl.connectLink' in viDict).toBe(false);
    expect('swl.connectLink' in enDict).toBe(false);
    expect('swl.connectLink' in zhDict).toBe(false);

    // Every fetch key present in vi, en, zh; zh uses 你, never 您, no Vietnamese leak
    const VI_CHAR = /[ăâđêôơưĂÂĐÊÔƠƯàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/;
    for (const k of FETCH_KEYS) {
      expect(viDict[k], `vi ${k}`).toBeTruthy();
      expect(enDict[k], `en ${k}`).toBeTruthy();
      expect(zhDict[k], `zh ${k}`).toBeTruthy();
      expect(enDict[k], `en vi-leak ${k}`).not.toMatch(VI_CHAR);
      expect(zhDict[k], `zh vi-leak ${k}`).not.toMatch(VI_CHAR);
      expect(zhDict[k], `zh polite 您 ${k}`).not.toContain('您');
    }
    expect(zhDict['swl.fetch.line']).toBe('EverDriver 服务器会打开厂商网站并按键盘型号获取列表。');

    // Every new key referenced in src/
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === 'i18n' ? [] : walk(p);
        return /\.(ts|vue)$/.test(e.name) ? [p] : [];
      });
    const srcCorpus = walk(path.resolve('src')).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    for (const k of FETCH_KEYS) {
      expect(srcCorpus, `unused ${k}`).toContain(`'${k}'`);
    }
  });

  it.each([
    ['vi', 'light', 320],
    ['en', 'graphite', 960],
    ['zh', 'light', 960],
    ['vi', 'graphite', 320],
  ] as const)('renders every state cleanly in %s / %s theme at %d px with role=status', async (loc, theme, width) => {
    await setLocale(loc);
    document.documentElement.setAttribute('data-theme', theme);

    const fetchSpy = vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await connectRealGeneric('g60');
    const store = useSwitchFetchStore();

    const host = document.createElement('div');
    host.style.width = `${width}px`;
    document.body.appendChild(host);

    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: host,
    }));
    await flushPromises();

    // 1. idle: one button, one line, small manual link, persistent live region empty before click
    expect(w.findAll('[data-testid="swl-fetch-btn"]')).toHaveLength(1);
    expect(w.find('[data-testid="swl-fetch-btn"]').text()).toBe(t('swl.fetch.btn'));
    expect(w.find('[data-testid="swl-fetch-line"]').text()).toBe(t('swl.fetch.line'));
    expect(w.find('[data-testid="swl-fetch-manual"]').text()).toBe(t('swl.fetch.manual'));
    expect(w.find('[data-testid="swl-bookmark"]').exists()).toBe(false);
    expect(w.find('[data-testid="switch-list-import"]').exists()).toBe(false);
    const liveWrap = w.find('[data-testid="swl-fetch-live"]');
    expect(liveWrap.exists()).toBe(true);
    expect(liveWrap.classes()).toContain('sr-only');
    expect(liveWrap.attributes('role')).toBe('status');
    expect(liveWrap.attributes('aria-live')).toBe('polite');
    expect(liveWrap.text()).toBe('');
    const liveEl = liveWrap.element;

    // 2. working: button disabled with spinner + working text; same live region gets working text; no extra sr-only status
    let resolvePost!: (r: Response) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((r) => { resolvePost = r; }));
    await w.find('[data-testid="swl-fetch-btn"]').trigger('click');
    await flushPromises();
    const workBtn = w.find('[data-testid="swl-fetch-btn"]');
    expect((workBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(workBtn.find('.spinner').exists()).toBe(true);
    expect(workBtn.text()).toBe(t('swl.fetch.working'));
    expect(w.find('[data-testid="swl-fetch-status"]').exists()).toBe(false);
    expect(w.find('[data-testid="swl-fetch-live"]').element).toBe(liveEl);
    expect(w.find('[data-testid="swl-fetch-live"]').text()).toBe(t('swl.fetch.working'));

    // Double click while working does nothing
    await workBtn.trigger('click');
    expect(fetchSpy).toHaveBeenCalledTimes(2); // 1 connect GET + 1 POST

    // 3. failed: visible status box (no role/aria-live) + Retry button; same live region announces failed (no toast on screen)
    resolvePost(makeResponse(503, JSON.stringify({ error: 'off' })));
    await flushPromises();
    const failStatus = w.find('[data-testid="swl-fetch-status"]');
    expect(failStatus.attributes('role')).toBeUndefined();
    expect(failStatus.attributes('aria-live')).toBeUndefined();
    expect(failStatus.text()).toContain(t('swl.fetch.failed'));
    expect(w.find('[data-testid="swl-fetch-live"]').element).toBe(liveEl);
    expect(w.find('[data-testid="swl-fetch-live"]').text()).toBe(t('swl.fetch.failed'));
    expect(w.find('[data-testid="swl-fetch-retry"]').text()).toBe(t('swl.fetch.retry'));
    expect(useToast().items.value).toHaveLength(0);

    // 4. maker_has_none: visible status box (no role/aria-live), no Retry button; same live region announces none
    fetchSpy.mockResolvedValueOnce(makeResponse(429, JSON.stringify({ error: 'limited', last: 'maker_has_none' })));
    await w.find('[data-testid="swl-fetch-retry"]').trigger('click');
    await flushPromises();
    const noneStatus = w.find('[data-testid="swl-fetch-status"]');
    expect(noneStatus.attributes('role')).toBeUndefined();
    expect(noneStatus.attributes('aria-live')).toBeUndefined();
    expect(noneStatus.text()).toContain(t('swl.fetch.none'));
    expect(w.find('[data-testid="swl-fetch-live"]').element).toBe(liveEl);
    expect(w.find('[data-testid="swl-fetch-live"]').text()).toBe(t('swl.fetch.none'));
    expect(w.find('[data-testid="swl-fetch-retry"]').exists()).toBe(false);
    expect(useToast().items.value).toHaveLength(0);

    // 5. idle again -> same live region clears back to empty; done -> block disappears, toast shown
    store.states = {};
    await flushPromises();
    expect(w.find('[data-testid="swl-fetch-live"]').element).toBe(liveEl);
    expect(w.find('[data-testid="swl-fetch-live"]').text()).toBe('');
    fetchSpy.mockResolvedValueOnce(makeResponse(200, makeServerListBody()));
    await w.find('[data-testid="swl-fetch-btn"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-testid="switch-list-fetch"]').exists()).toBe(false);
    expect(useToast().items.value.map((x) => x.text)).toContain(
      t('swl.res.used', { n: 2, name: device.displayName }),
    );
  });

  it('live region starts empty when mounted with an old state and is absent when active is false', async () => {
    const fetchSpy = vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await connectRealGeneric('g60');
    const store = useSwitchFetchStore();

    // Mounting with an already-existing working / none / failed state must NOT repeat the old message
    for (const oldState of ['working', 'none', 'failed'] as const) {
      store.states = { [G60_BOARD]: oldState };
      const w = keep(mount(SwitchListFetch, {
        global: { plugins: [activePinia, makeRouter()] },
        attachTo: document.body,
      }));
      await flushPromises();
      const live = w.find('[data-testid="swl-fetch-live"]');
      expect(live.exists(), oldState).toBe(true);
      expect(live.text(), oldState).toBe('');
      const el = live.element;

      // Subsequent state change updates the same element
      store.states = { [G60_BOARD]: oldState === 'failed' ? 'none' : 'failed' };
      await flushPromises();
      expect(w.find('[data-testid="swl-fetch-live"]').element).toBe(el);
      expect(w.find('[data-testid="swl-fetch-live"]').text()).toBe(
        t(oldState === 'failed' ? 'swl.fetch.none' : 'swl.fetch.failed'),
      );
      w.unmount();
    }

    // active=false removes swl-fetch-live from DOM; toggling active back to true on an old state stays empty
    store.states = { [G60_BOARD]: 'failed' };
    const wInactive = keep(mount(SwitchListFetch, {
      props: { active: false },
      global: { plugins: [activePinia, makeRouter()] },
      attachTo: document.body,
    }));
    await flushPromises();
    expect(wInactive.find('[data-testid="swl-fetch-live"]').exists()).toBe(false);

    await wInactive.setProps({ active: true });
    await flushPromises();
    expect(wInactive.find('[data-testid="swl-fetch-live"]').exists()).toBe(true);
    expect(wInactive.find('[data-testid="swl-fetch-live"]').text()).toBe('');

    // On SwitchCard, opening SwitchPicker sets active=false on the card's block while the picker's block is active
    store.states = {};
    const cardW = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();
    expect(cardW.find('.swc').attributes('tabindex')).toBe('-1');
    expect(cardW.find('[data-testid="swl-fetch-live"]').exists()).toBe(true);
    await cardW.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    expect(cardW.find('[data-testid="swl-fetch-live"]').exists()).toBe(false);
    expect(document.body.querySelector('[role="dialog"] [data-testid="swl-fetch-live"]')).not.toBeNull();
  });
});

describe('OBL keyboard-only focus (never lost to body) in SwitchCard & SwitchPicker', () => {
  it('SwitchCard: button -> working -> done moves focus to an enabled card button (or card when 0 keys), never body; failed moves focus to Retry', async () => {
    const fetchSpy = vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await connectRealGeneric('g60');
    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    // 1. Focus fetch button -> click -> working (not body!) -> failed -> focus on Retry button
    let resolvePost!: (r: Response) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((r) => { resolvePost = r; }));
    const btnEl = w.find('[data-testid="swl-fetch-btn"]').element as HTMLButtonElement;
    btnEl.focus();
    expect(document.activeElement).toBe(btnEl);
    btnEl.click();
    await flushPromises();
    expect(document.activeElement).not.toBe(document.body);
    expect(w.element.contains(document.activeElement)).toBe(true);

    resolvePost(makeResponse(503, JSON.stringify({ error: 'off' })));
    await flushPromises();
    await nextTick();
    const retryEl = w.find('[data-testid="swl-fetch-retry"]').element as HTMLButtonElement;
    expect(document.activeElement).toBe(retryEl);

    // 2. Retry succeeds -> block disappears -> focus moves to first enabled foot button inside SwitchCard, never body
    fetchSpy.mockResolvedValueOnce(makeResponse(200, makeServerListBody()));
    retryEl.click();
    await flushPromises();
    await nextTick();
    expect(w.find('[data-testid="switch-list-fetch"]').exists()).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    expect(w.find('.swc__foot').element.contains(document.activeElement)).toBe(true);

    // 3. When 0 keys are selected (foot buttons disabled), focus moves to SwitchCard container, never body
    removeSwitchList(G60_BOARD);
    useSwitchFetchStore().states = {};
    const wEmpty = keep(mount(SwitchCard, {
      props: { ids: [] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();
    const btnEmpty = wEmpty.find('[data-testid="swl-fetch-btn"]').element as HTMLButtonElement;
    btnEmpty.focus();
    fetchSpy.mockResolvedValueOnce(makeResponse(200, makeServerListBody()));
    btnEmpty.click();
    await flushPromises();
    await nextTick();
    expect(wEmpty.find('[data-testid="switch-list-fetch"]').exists()).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    expect(wEmpty.element.contains(document.activeElement)).toBe(true);
  });

  it('SwitchPicker empty own tab: fetch button -> working -> done switches to the list and focuses first selectable tile, never body', async () => {
    const fetchSpy = vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await connectRealGeneric('g60');
    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    // Open SwitchPicker on empty own tab
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    const pickerPanel = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const pickerBtn = pickerPanel.querySelector<HTMLButtonElement>('[data-testid="swl-fetch-btn"]')!;
    expect(pickerBtn).not.toBeNull();
    expect(pickerPanel.querySelector('[data-testid="swl-fetch-line"]')?.textContent).toBe(t('swl.fetch.line'));
    expect(pickerPanel.querySelector('[data-testid="swl-bookmark"]')).toBeNull();

    // Focus and activate via keyboard/click
    let resolvePost!: (r: Response) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((r) => { resolvePost = r; }));
    pickerBtn.focus();
    pickerBtn.click();
    await flushPromises();
    expect(document.activeElement).not.toBe(document.body);
    expect(pickerPanel.contains(document.activeElement)).toBe(true);

    // Server returns 200 -> empty tab becomes own list, focus moves to first selectable radio tile
    resolvePost(makeResponse(200, makeServerListBody()));
    await flushPromises();
    await nextTick();
    expect(pickerPanel.querySelector('[data-testid="swl-own-imported"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.getAttribute('role')).toBe('radio');
    expect(pickerPanel.contains(document.activeElement)).toBe(true);
  });

  it('SwitchPicker: a list that arrives while open shows the first maker, also when there is an "other" group', async () => {
    const rows = [
      [20001, 3400, 20000, 'First 1', 'GATERON', ''],
      [20002, 3400, 20000, 'First 2', 'GATERON', ''],
      [20003, 3400, 20000, 'First 3', 'GATERON', ''],
      [20004, 3400, 20000, 'First 4', 'GATERON', ''],
      [20005, 3400, 20000, 'First 5', 'GATERON', ''],
      [20006, 3400, 20500, 'No maker', '', ''],
    ];
    const fetchSpy = vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
    vi.stubGlobal('fetch', fetchSpy);
    const { device } = await connectRealGeneric('g60');
    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    const panel = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    fetchSpy.mockImplementationOnce(async () => makeResponse(200, JSON.stringify({ ...JSON.parse(makeServerListBody()), rows })));
    panel.querySelector<HTMLButtonElement>('[data-testid="swl-fetch-btn"]')!.click();
    await flushPromises();
    await nextTick();
    const tabs = [...panel.querySelectorAll<HTMLElement>('.swp__subtabs [role="tab"]')];
    expect(tabs).toHaveLength(2);
    expect(tabs.map((x) => x.getAttribute('aria-selected'))).toEqual(['true', 'false']);
  });
});

describe('OBL leaving the page in both ways (KeepAlive tab switch & route change unmount), swap & hand list', () => {
  it('Way 1 (tab switch inside PerformancePage KeepAlive): polling survives, failed/none toasts once while hidden, no duplicate toast on return', async () => {
    const fetchSpy = vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
    vi.stubGlobal('fetch', fetchSpy);

    const router = makeRouter();
    await router.push('/performance?tab=switch');
    await router.isReady();
    await connectRealGeneric('g60');

    const appW = keep(mount(App, {
      global: { plugins: [activePinia, router], stubs: { Sidebar: true, Wallpaper: true, transition: true } },
      attachTo: document.body,
    }));
    await vi.waitFor(() => expect(appW.find('[data-testid="swl-fetch-btn"]').exists()).toBe(true));

    vi.useFakeTimers();
    // Start job on Switch tab
    fetchSpy
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: 'failed' })));
    await appW.find('[data-testid="swl-fetch-btn"]').trigger('click');
    await flushPromises();

    // Switch to Travel tab (KeepAlive deactivates SwitchTab without unmounting it!)
    await router.push('/performance?tab=travel');
    await flushPromises();
    await nextTick();

    // Poll finishes with failed while on Travel tab -> toast shown ONCE
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(useToast().items.value.map((x) => x.text)).toEqual([t('swl.fetch.failed')]);

    // Switch back to Switch tab -> shows failed inline, NO second toast
    await router.push('/performance?tab=switch');
    await flushPromises();
    await nextTick();
    expect(appW.find('[data-testid="swl-fetch-status"]').text()).toContain(t('swl.fetch.failed'));
    expect(useToast().items.value.map((x) => x.text)).toEqual([t('swl.fetch.failed')]);
  });

  it('Way 2 (route change unmounts PerformancePage): polling survives, done stores list & toasts, none/failed toasts once', async () => {
    const fetchSpy = vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
    vi.stubGlobal('fetch', fetchSpy);

    const router = makeRouter();
    await router.push('/performance?tab=switch');
    await router.isReady();
    const { device } = await connectRealGeneric('g60');

    const appW = keep(mount(App, {
      global: { plugins: [activePinia, router], stubs: { Sidebar: true, Wallpaper: true, transition: true } },
      attachTo: document.body,
    }));
    await vi.waitFor(() => expect(appW.find('[data-testid="swl-fetch-btn"]').exists()).toBe(true));

    vi.useFakeTimers();
    // First test off-screen `none` toast while on Overview
    fetchSpy
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: 'maker_has_none' })));
    await appW.find('[data-testid="swl-fetch-btn"]').trigger('click');
    await flushPromises();

    // Navigate to Overview (unmounts PerformancePage completely)
    await router.push('/overview');
    await flushPromises();
    await nextTick();
    expect(appW.find('[data-testid="switch-list-fetch"]').exists()).toBe(false);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(useToast().items.value.map((x) => x.text)).toEqual([t('swl.fetch.none')]);

    // Return to Switch -> shows `none` inline, no duplicate toast
    await router.push('/performance?tab=switch');
    await flushPromises();
    await nextTick();
    expect(appW.find('[data-testid="swl-fetch-status"]').text()).toContain(t('swl.fetch.none'));
    expect(useToast().items.value.map((x) => x.text)).toEqual([t('swl.fetch.none')]);

    // Now test off-screen 200 completion while on Overview
    useToast().items.value = [];
    useSwitchFetchStore().states = {};
    await flushPromises();
    fetchSpy
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValueOnce(makeResponse(200, makeServerListBody()));
    await appW.find('[data-testid="swl-fetch-btn"]').trigger('click');
    await flushPromises();

    await router.push('/overview');
    await flushPromises();
    await nextTick();
    expect(appW.find('[data-testid="switch-list-fetch"]').exists()).toBe(false);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(useToast().items.value.map((x) => x.text)).toEqual([
      t('swl.res.used', { n: 2, name: device.displayName }),
    ]);

    // Navigate back to Switch -> block is now gone because list came from server
    await router.push('/performance?tab=switch');
    await flushPromises();
    await nextTick();
    expect(appW.find('[data-testid="switch-list-fetch"]').exists()).toBe(false);
  });

  it('hand-brought list shows replace button on SwitchCard and disappears once replaced by server; manual link opens #/switch-list', async () => {
    const fetchSpy = vi.fn(async () => makeResponse(200, makeServerListBody()));
    vi.stubGlobal('fetch', fetchSpy);

    saveSwitchList(G60_BOARD, {
      from: 'hub.xsyd.top',
      kind: 'v2',
      rows: [{ id: 12432, rangeUm: 3310, coefficient: 20500, name: 'Hand Switch', group: 'GATERON', color: '' }],
    });

    const router = makeRouter();
    await router.push('/performance?tab=switch');
    await router.isReady();
    const { device } = await connectRealGeneric('g60');

    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, router], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    // Auto-GET skipped; SwitchCard shows fetch block (without SwitchListEmpty) so user can replace hand list
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(w.find('[data-testid="switch-list-empty"]').exists()).toBe(false);
    expect(w.find('[data-testid="switch-list-fetch"]').exists()).toBe(true);
    expect(w.find('[data-testid="swl-fetch-btn"]').exists()).toBe(true);

    // Clicking "Cách thủ công" opens #/switch-list
    await w.find('[data-testid="swl-fetch-manual"]').trigger('click');
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/switch-list'));

    // Clicking the button replaces hand list with server list, then block hides
    await w.find('[data-testid="swl-fetch-btn"]').trigger('click');
    await flushPromises();
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(getSwitchList(G60_BOARD)?.rows[0].name).toBe('Fetched Own Ice');
    expect(w.find('[data-testid="switch-list-fetch"]').exists()).toBe(false);
  });

  it('keyboard swapped while waiting: new keyboard shows its own idle state, not the old working state', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return makeResponse(202, JSON.stringify({ state: 'queued' }));
      if (url.endsWith(G75_KEY)) return makeResponse(404, JSON.stringify({ error: 'no_list', last: null }));
      return makeResponse(404, JSON.stringify({ error: 'no_list', last: null }));
    });
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await connectRealGeneric('g60');
    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    await w.find('[data-testid="swl-fetch-btn"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-testid="swl-fetch-btn"]').text()).toBe(t('swl.fetch.working'));

    // Connect g75 -> card immediately shows g75's own idle button (enabled!)
    await connectRealGeneric('g75');
    await flushPromises();
    const g75Btn = w.find('[data-testid="swl-fetch-btn"]');
    expect(g75Btn.text()).toBe(t('swl.fetch.btn'));
    expect((g75Btn.element as HTMLButtonElement).disabled).toBe(false);

    // g60 finishes -> stored for g60, g75 still shows its own idle button
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.endsWith(G60_KEY)) return makeResponse(200, makeServerListBody({ board: G60_BOARD, vidPid: G60_VIDPID }));
      return makeResponse(404, JSON.stringify({ error: 'no_list', last: null }));
    });
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(getSwitchList(G75_BOARD)).toBeNull();
    expect(w.find('[data-testid="swl-fetch-btn"]').text()).toBe(t('swl.fetch.btn'));
  });
});

describe('OBL safety: list arriving during choice, swap question, or running switch change never disturbs them', () => {
  it('preserves chosen switch, open swap question, and running generic switch write when a server list arrives', async () => {
    installLocks();
    try {
      const fetchSpy = vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
      vi.stubGlobal('fetch', fetchSpy);

      const { device, mock, perf } = await connectRealGeneric('g60');
      const k0 = device.keys[0].id;
      const pk = `${device.keys[0].row}:${device.keys[0].col}`;
      const st = (mock as unknown as { storage: { ram: { axis: Map<string, { axisV2Id: number; axisRangeMax: number; axisCoefficient: number }> }; flash: { axis: Map<string, { axisV2Id: number; axisRangeMax: number; axisCoefficient: number }> } } }).storage;
      for (const bank of [st.ram, st.flash]) {
        const ax = bank.axis.get(pk);
        if (ax) {
          ax.axisV2Id = UR_ICE.id;
          ax.axisRangeMax = UR_ICE.rangeMax;
          ax.axisCoefficient = UR_ICE.coefficient;
        }
      }
      const mkbw = useMkbwStore();
      await waitForAutoWrites(mkbw);
      await perf.load(true);

      const w = keep(mount(SwitchCard, {
        props: { ids: [k0] },
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();

      // Open SwitchPicker, switch to Shared tab, choose Starry Pupil, click Apply -> swap question opens
      await w.findAll('.swc__foot button')[1].trigger('click');
      await flushPromises();
      const starryTile = document.body.querySelector<HTMLElement>(`.sw-opt[data-uid="${STARRY_PUPIL.uid}"]`)!;
      starryTile.click();
      await flushPromises();

      const applyBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.dlg__foot button')]
        .find((b) => b.textContent?.trim() === t('sw.apply', { n: 1 }))!;
      expect(applyBtn.disabled).toBe(false);
      applyBtn.click();
      await flushPromises();
      expect(document.body.querySelector('.csw-ask')).not.toBeNull();

      // Server list arrives right while swap question is open!
      saveSwitchList(G60_BOARD, {
        from: 'hub.xsyd.top',
        kind: 'v2',
        rows: [
          { id: 12432, rangeUm: 3310, coefficient: 20500, name: 'Arrived Ice', group: 'GATERON', color: '#88c0d0' },
          { id: 16640, rangeUm: 3500, coefficient: 19000, name: 'Arrived TTC', group: 'TTC', color: '#d08770' },
        ],
        source: 'server',
      });
      await flushPromises();

      // Swap question and choice MUST still be intact and Shared tab still selected!
      expect(document.body.querySelector('.csw-ask')).not.toBeNull();
      expect(document.body.querySelector('.swp__sum')?.textContent).toContain('Starry Pupil');
      expect(document.body.querySelector('[role="tab"][data-id="shared"]')?.getAttribute('aria-selected')).toBe('true');

      // Now start running applyGenericSwitch and deliver another list update mid-operation
      let resolveOp!: (res: Awaited<ReturnType<typeof perf.applyGenericSwitch>>) => void;
      const applySpy = vi.spyOn(perf, 'applyGenericSwitch').mockImplementation(
        () => new Promise((r) => { resolveOp = r; }),
      );
      const noBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.dlg__foot button')]
        .find((b) => b.textContent?.trim() === t('swl.askNo'))!;
      noBtn.click();
      await flushPromises();
      expect(applySpy).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector('[data-testid="switch-op-running"]')).not.toBeNull();

      saveSwitchList(G60_BOARD, {
        from: 'hub.xsyd.top',
        kind: 'v2',
        rows: [{ id: 16640, rangeUm: 3500, coefficient: 19000, name: 'Mid-Op List', group: 'TTC', color: '' }],
        source: 'server',
      });
      await flushPromises();
      expect(document.body.querySelector('[data-testid="switch-op-running"]')).not.toBeNull();

      resolveOp({ ok: true, saved: [k0], notSaved: [] });
      await flushPromises();
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      removeLocks();
    }
  });
});

describe('OBL fixed/unknown/AE64/demo UI, ConnectScreen, and READMEs', () => {
  it.each(['fixed', 'silent'] as const)('switchKind quirk %s: shows emptyOwn + manual link, NO fetch button, 0 fetches', async (quirk) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await connectRealGeneric('g60', { quirks: { switchList: quirk } });
    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    expect(w.find('[data-testid="switch-list-empty"] .swle__text').text()).toBe(
      t('swl.emptyOwn', { name: device.displayName }),
    );
    expect(w.find('[data-testid="swl-fetch-manual"]').text()).toBe(t('swl.fetch.manual'));
    expect(w.find('[data-testid="swl-fetch-btn"]').exists()).toBe(false);
    expect(w.find('[data-testid="swl-fetch-line"]').exists()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Open SwitchPicker -> empty own tab also shows manual link only, no button, and keeps whyFixed / whyUnknown
    await w.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    const dlg = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dlg.querySelector('[data-testid="swl-fetch-btn"]')).toBeNull();
    expect(dlg.querySelector('[data-testid="swl-fetch-manual"]')?.textContent?.trim()).toBe(t('swl.fetch.manual'));
    expect(dlg.textContent).toContain(t(quirk === 'fixed' ? 'swl.whyFixed' : 'swl.whyUnknown', { name: device.displayName }));
  });

  it('AE64 Max/Pro and demo keyboards show NO fetch block, NO button, NO tabindex on .swc, and send nothing', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const device = useDeviceStore();
    for (const kind of ['max', 'pro'] as const) {
      await device.connectDemo(kind);
      const perf = usePerformanceStore();
      await perf.load();

      const w = keep(mount(SwitchCard, {
        props: { ids: [device.keys[0].id] },
        global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
        attachTo: document.body,
      }));
      await flushPromises();
      expect(w.find('.swc').attributes('tabindex'), kind).toBeUndefined();
      expect(w.find('[data-testid="switch-list-fetch"]').exists(), kind).toBe(false);
      expect(w.find('[data-testid="swl-fetch-btn"]').exists(), kind).toBe(false);
      expect(w.find('[data-testid="swl-fetch-live"]').exists(), kind).toBe(false);
      w.unmount();
    }

    // ConnectScreen has no old switch-list link
    const cs = keep(mount(ConnectScreen, {
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    expect(cs.find('[data-test="connect-switch-list"]').exists()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Standalone SwitchListFetch on ineligible demo shows no button and no live region
    const sf = keep(mount(SwitchListFetch, { global: { plugins: [activePinia, makeRouter()] } }));
    expect(sf.find('[data-testid="swl-fetch-btn"]').exists()).toBe(false);
    expect(sf.find('[data-testid="swl-fetch-live"]').exists()).toBe(false);
  });

  it('README.md and README.vi.md document what is sent, when, and the manual way', () => {
    const enReadme = fs.readFileSync(path.resolve('README.md'), 'utf8');
    const viReadme = fs.readFileSync(path.resolve('README.vi.md'), 'utf8');

    expect(enReadme).toContain('Get the switch list for this keyboard');
    expect(enReadme).toContain('board ID');
    expect(enReadme).toContain('Manual way');

    expect(viReadme).toContain('Lấy danh sách switch cho phím này');
    expect(viReadme).toContain('mã bo mạch');
    expect(viReadme).toContain('Cách thủ công');
  });
});

describe('OBL "remove this list" in SwitchPicker', () => {
  const rows = [{ id: 12432, rangeUm: 3310, coefficient: 20500, name: 'Own Ice', group: 'GATERON', color: '' }];
  async function openPicker() {
    vi.stubGlobal('fetch', vi.fn(async () => makeResponse(404, JSON.stringify({ error: 'no_list', last: null }))));
    const { device } = await connectRealGeneric('g60');
    const w = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();
    return async () => {
      await w.findAll('.swc__foot button')[0].trigger('click');
      await flushPromises();
    };
  }
  const byId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const topTab = (id: string) => document.body.querySelector<HTMLElement>(`[role="tab"][data-id="${id}"]`)!;

  it('is offered for a list brought by hand, not for one from the server, and an open question closes when the list changes', async () => {
    const open = await openPicker();
    saveSwitchList(G60_BOARD, { from: 'hub.xsyd.top', kind: 'v2', rows });
    await open();
    expect(byId('swl-own-imported')).not.toBeNull();
    byId('swl-remove-btn')!.click();
    await flushPromises();
    expect(byId('swl-remove-confirm')).not.toBeNull();

    saveSwitchList(G60_BOARD, { from: 'hub.xsyd.top', kind: 'v2', rows, source: 'server' });
    await flushPromises();
    expect(byId('swl-own-imported')).not.toBeNull();
    expect(byId('swl-remove-confirm')).toBeNull();
    expect(byId('swl-remove-btn')).toBeNull();
  });

  it('keeps a choice made on the shared tab when the hand list is removed', async () => {
    const open = await openPicker();
    saveSwitchList(G60_BOARD, { from: 'hub.xsyd.top', kind: 'v2', rows });
    await open();
    topTab('shared').click();
    await flushPromises();
    document.body.querySelector<HTMLElement>(`.sw-opt[data-uid="${STARRY_PUPIL.uid}"]`)!.click();
    await flushPromises();
    topTab('own').click();
    await flushPromises();
    byId('swl-remove-btn')!.click();
    await flushPromises();
    byId('swl-remove-confirm-btn')!.click();
    await flushPromises();
    expect(getSwitchList(G60_BOARD)).toBeNull();
    expect(document.body.querySelector('.swp__sum')?.textContent).toContain('Starry Pupil');
  });
});
