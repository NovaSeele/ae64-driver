// OBL part C: pure server client (src/swl/server.ts), store `source: 'server'`, CSP entries,
// eligibility rules, exact privacy-clean bodies, zero extra HID commands, fake-timer polling,
// and switchFetch store lifecycle (connect GET, click POST, 202 polling, swap, disconnect, AE64/demo silence).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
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

import {
  MockTransport,
  PLATFORM_VENDOR_IDS,
  TransportTimeoutError,
  VENDOR_ID,
  VENDOR_ID_AULA,
  VENDOR_ID_WUQUE,
} from '../src/protocol';
import { replyMatches } from '../src/protocol/client';
import { createGenericMock } from '../src/protocol/mockGeneric';
import type { GenericMockName, GenericMockOptions, GenericMockTransport } from '../src/protocol/mockGeneric';
import {
  SWL_LIST_SCHEMA,
  SWL_REQUEST_SCHEMA,
  SWL_SERVER_PATH,
  SWL_STORE_SCHEMA,
  askServerList,
  getServerList,
  getSwitchList,
  saveSwitchList,
  serverListTarget,
  switchListKey,
  switchListsUrl,
} from '../src/swl';
import type { SwlRow } from '../src/swl';
import { POLL_INTERVAL_MS, POLL_MAX_MS, useSwitchFetchStore } from '../src/stores/switchFetch';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { isProfilePoll } from './helpers/profilePoll';

const G60_BOARD = '00f00001';
const G60_VIDPID = '1ca6f001';
const G60_KEY = `${G60_BOARD}-${G60_VIDPID}`;
const G75_BOARD = '00f00002';
const G75_VIDPID = '38a6f002';
const G75_KEY = `${G75_BOARD}-${G75_VIDPID}`;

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
      [12432, 3310, 20500, 'Server Ice', 'GATERON', '#88c0d0'],
      [16640, 3500, 19000, 'Server Magnet', 'TTC', '#d08770'],
    ],
    ...overrides,
  });
}

let restorePoll: (() => void) | null = null;
let activePinia: ReturnType<typeof createPinia> | null = null;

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
): Promise<{ device: ReturnType<typeof useDeviceStore>; mock: GenericMockTransport }> {
  const mock = makeInstantGenericMock(name, opts);
  connectHidHook.next = async () => mock;
  const device = useDeviceStore();
  await device.connect();
  connectHidHook.next = null;
  return { device, mock };
}

function spyExchange(transport: MockTransport | GenericMockTransport) {
  const frames: number[][] = [];
  const target = transport as unknown as { exchange: (f: Uint8Array, timeoutMs?: number) => Promise<Uint8Array> };
  const orig = target.exchange.bind(transport);
  vi.spyOn(target, 'exchange').mockImplementation((f: Uint8Array, timeoutMs?: number) => {
    if (!isProfilePoll(f)) frames.push(Array.from(f.slice(0, 6)));
    return orig(f, timeoutMs);
  });
  return frames;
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
});

afterEach(async () => {
  connectHidHook.next = null;
  useSwitchFetchStore().stopAll();
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
  (activePinia as unknown as { _e?: { stop(): void } } | null)?._e?.stop();
  activePinia = null;
  restorePoll?.();
  restorePoll = null;
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OBL §1 eligibility & key (serverListTarget)', () => {
  it('accepts valid 1CA6 boards when PID HHLL matches board 00HH00LL and non-1CA6 platform vendors', () => {
    expect(PLATFORM_VENDOR_IDS).toEqual([VENDOR_ID, VENDOR_ID_AULA, VENDOR_ID_WUQUE]);

    expect(serverListTarget({ board: '00300009', vendorId: VENDOR_ID, productId: 0x3009 })).toEqual({
      board: '00300009',
      vidPid: '1ca63009',
      key: '00300009-1ca63009',
    });
    expect(serverListTarget({ board: '00F00001', vendorId: VENDOR_ID, productId: 0xf001 })).toEqual({
      board: '00f00001',
      vidPid: '1ca6f001',
      key: '00f00001-1ca6f001',
    });
    // Non-1CA6 platform vendors (AULA, Wuque) do not require the 00HH00LL rule
    expect(serverListTarget({ board: '001b0010', vendorId: VENDOR_ID_WUQUE, productId: 0x1234 })).toEqual({
      board: '001b0010',
      vidPid: '36b51234',
      key: '001b0010-36b51234',
    });
    expect(serverListTarget({ board: '00300002', vendorId: VENDOR_ID_AULA, productId: 0x9999 })).toEqual({
      board: '00300002',
      vidPid: '38a69999',
      key: '00300002-38a69999',
    });
  });

  it('refuses AE64 Max/Pro, 1CA6 PID/board mismatch, unknown vendor, sentinels, and malformed ids', () => {
    expect(serverListTarget({ board: '0030000d', vendorId: VENDOR_ID, productId: 0x300d })).toBeNull(); // AE64 Max
    expect(serverListTarget({ board: '0030000a', vendorId: VENDOR_ID, productId: 0x300a })).toBeNull(); // AE64 Pro
    expect(serverListTarget({ board: '0030000d', vendorId: VENDOR_ID_AULA, productId: 0x1234 })).toBeNull(); // Max board even on other VID
    expect(serverListTarget({ board: '00300009', vendorId: VENDOR_ID, productId: 0x300b })).toBeNull(); // 1CA6 PID mismatch
    expect(serverListTarget({ board: '01300009', vendorId: VENDOR_ID, productId: 0x3009 })).toBeNull(); // non-zero high byte
    expect(serverListTarget({ board: '00300009', vendorId: 0x1234, productId: 0x3009 })).toBeNull(); // unknown VID
    expect(serverListTarget({ board: '00000000', vendorId: VENDOR_ID, productId: 0x0000 })).toBeNull(); // zero board
    expect(serverListTarget({ board: 'ffffffff', vendorId: VENDOR_ID_AULA, productId: 0xffff })).toBeNull(); // ff board
    expect(serverListTarget({ board: 'short', vendorId: VENDOR_ID_AULA, productId: 0x0001 })).toBeNull();
    expect(serverListTarget({ board: '00300009', vendorId: -1, productId: 0x3009 })).toBeNull();
    expect(serverListTarget({ board: '00300009', vendorId: VENDOR_ID, productId: 0x10000 })).toBeNull();
  });
});

describe('OBL §2 & PLAN-C src/swl/server.ts (URLs, fetch options, strict parsing, privacy)', () => {
  it('uses relative path on web and production origin on desktop; sets security fetch options', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(makeResponse(200, makeServerListBody()));

    expect(switchListsUrl()).toBe(SWL_SERVER_PATH);
    const rGet = await getServerList(G60_KEY);
    expect(rGet.kind).toBe('list');
    const [getUrl, getInit] = fetchSpy.mock.calls[0];
    expect(getUrl).toBe(`/api/switch-lists/${G60_KEY}`);
    expect(getInit?.method).toBe('GET');
    expect(getInit?.credentials).toBe('omit');
    expect(getInit?.referrerPolicy).toBe('no-referrer');
    expect(getInit?.redirect).toBe('error');
    expect(getInit?.cache).toBeUndefined(); // GET may use browser cache
    expect(getInit?.signal).toBeInstanceOf(AbortSignal);

    // POST on desktop sends exact 3-key body with cache: 'no-store'
    vi.stubGlobal('__DESKTOP__', true);
    expect(switchListsUrl()).toBe('https://everdriver.novaseele.com/api/switch-lists');
    fetchSpy.mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })));
    const rPost = await askServerList(G60_BOARD.toUpperCase(), G60_VIDPID.toUpperCase());
    expect(rPost).toEqual({ kind: 'wait', state: 'queued' });

    const [postUrl, postInit] = fetchSpy.mock.calls[1];
    expect(postUrl).toBe('https://everdriver.novaseele.com/api/switch-lists');
    expect(postInit?.method).toBe('POST');
    expect(postInit?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(postInit?.credentials).toBe('omit');
    expect(postInit?.referrerPolicy).toBe('no-referrer');
    expect(postInit?.cache).toBe('no-store');
    expect(postInit?.redirect).toBe('error');
    expect(postInit?.signal).toBeInstanceOf(AbortSignal);

    const parsedBody = JSON.parse(String(postInit?.body));
    expect(Object.keys(parsedBody).sort()).toEqual(['board', 'schema', 'vidPid']);
    expect(parsedBody).toEqual({
      schema: SWL_REQUEST_SCHEMA,
      board: G60_BOARD,
      vidPid: G60_VIDPID,
    });
  });

  it('strictly validates 200 lists, cleans hostile text/color, and rejects mismatches, HTML, __proto__, and 0 usable rows', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Hostile row strings cleaned like other lists
    fetchSpy.mockResolvedValueOnce(makeResponse(200, makeServerListBody({
      rows: [
        [12432, 3310, 20500, `\u202E\u0000<b>Jade\u0007</b>${'A'.repeat(45)}`, '\u202EGAT\x00ERON', 'red; url(evil)'],
        [16640, 3500, 19000, 'ok😀\uD800x', 'TTC', '#ABC'],
      ],
    })));
    const cleaned = await getServerList(G60_KEY);
    expect(cleaned.kind).toBe('list');
    if (cleaned.kind === 'list') {
      expect(cleaned.list.rows[0].name).toBe(`<b>Jade</b>${'A'.repeat(29)}`);
      expect(cleaned.list.rows[0].group).toBe('GATERON');
      expect(cleaned.list.rows[0].color).toBe('');
      expect(cleaned.list.rows[1].name).toBe('ok😀x');
      expect(cleaned.list.rows[1].color).toBe('#abc');
    }

    const bad200Bodies: Array<[string, string]> = [
      ['HTML dev server', '<!doctype html><html><body>Vite</body></html>'],
      ['wrong schema', makeServerListBody({ schema: 'everdriver.switch-list/2' })],
      ['wrong board', makeServerListBody({ board: '00f00099' })],
      ['wrong vidPid', makeServerListBody({ vidPid: '1ca6f099' })],
      ['colon vidPid', makeServerListBody({ vidPid: '1ca6:f001' })],
      ['extra key', makeServerListBody({ extra: 1 })],
      ['__proto__ key', `{"__proto__":{"polluted":true},${makeServerListBody().slice(1)}`],
      ['bad host', makeServerListBody({ from: 'https://hub.xsyd.top/api' })],
      ['bad fetchedAt', makeServerListBody({ fetchedAt: 'not-a-date' })],
      ['empty rows', makeServerListBody({ rows: [] })],
      ['401 rows', makeServerListBody({ rows: Array.from({ length: 401 }, (_, i) => [0x1000 + i, 3400, 20000, `S${i}`, 'G', '']) })],
      ['v1 (0 usable rows)', makeServerListBody({ kind: 'v1' })],
      ['all-outside rows (0 usable)', makeServerListBody({ rows: [[19000, 900, 20000, 'Short', 'G', '']] })],
      ['negative row id', makeServerListBody({ rows: [[-1, 3400, 20000, 'Neg', 'G', '']] })],
      ['float range', makeServerListBody({ rows: [[12432, 3400.5, 20000, 'Flt', 'G', '']] })],
    ];
    for (const [label, body] of bad200Bodies) {
      fetchSpy.mockResolvedValueOnce(makeResponse(200, body));
      const res = await getServerList(G60_KEY);
      expect(res, label).toEqual({ kind: 'failed', why: 'bad' });
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('maps 202, 404, 429 (maker_has_none vs limited/full), 503, 422, 400, network, and 10 s timeout', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    fetchSpy.mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'running' })));
    expect(await getServerList(G60_KEY)).toEqual({ kind: 'wait', state: 'running' });

    fetchSpy.mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: null })));
    expect(await getServerList(G60_KEY)).toEqual({ kind: 'none', last: null });

    fetchSpy.mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: 'maker_has_none' })));
    expect(await getServerList(G60_KEY)).toEqual({ kind: 'none', last: 'maker_has_none' });

    fetchSpy.mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: 'failed' })));
    expect(await getServerList(G60_KEY)).toEqual({ kind: 'none', last: 'failed' });

    fetchSpy.mockResolvedValueOnce(makeResponse(404, '<html>Not Found</html>'));
    expect(await getServerList(G60_KEY)).toEqual({ kind: 'failed', why: 'bad' });

    // POST 429 with last: 'maker_has_none' -> none('maker_has_none')
    fetchSpy.mockResolvedValueOnce(makeResponse(429, JSON.stringify({ error: 'limited', last: 'maker_has_none' })));
    expect(await askServerList(G60_BOARD, G60_VIDPID)).toEqual({ kind: 'none', last: 'maker_has_none' });

    // Other POST errors -> failed
    for (const [status, body] of [
      [429, JSON.stringify({ error: 'limited' })],
      [429, JSON.stringify({ error: 'full' })],
      [503, JSON.stringify({ error: 'off' })],
      [422, JSON.stringify({ error: 'unsupported_board' })],
      [400, JSON.stringify({ error: 'bad_request' })],
      [403, JSON.stringify({ error: 'forbidden_origin' })],
    ] as const) {
      fetchSpy.mockResolvedValueOnce(makeResponse(status, body));
      expect(await askServerList(G60_BOARD, G60_VIDPID), `${status} ${body}`).toEqual({ kind: 'failed', why: 'bad' });
    }

    // Network rejection
    fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await getServerList(G60_KEY)).toEqual({ kind: 'failed', why: 'network' });

    // 10 s timeout via fake timers
    vi.useFakeTimers();
    fetchSpy.mockImplementationOnce((_u, init) => new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
    }));
    const p = getServerList(G60_KEY);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toEqual({ kind: 'failed', why: 'network' });
  });
});

describe('OBL store.ts `source: server` and desktop CSP', () => {
  const row: SwlRow = { id: 12432, rangeUm: 3310, coefficient: 20500, name: 'Ice', group: 'GATERON', color: '#88c0d0' };

  it('writes hand-brought lists byte-for-byte unchanged, supports optional source: server, and rejects bad source', () => {
    expect(saveSwitchList(G60_BOARD, { from: 'hub.xsyd.top', kind: 'v2', rows: [row], at: 1000 })).toBe(true);
    const rawHand = localStorage.getItem(switchListKey(G60_BOARD))!;
    expect(rawHand).toBe(JSON.stringify({
      schema: SWL_STORE_SCHEMA,
      at: 1000,
      from: 'hub.xsyd.top',
      kind: 'v2',
      rows: [[12432, 3310, 20500, 'Ice', 'GATERON', '#88c0d0']],
    }));
    const parsedHand = getSwitchList(G60_BOARD)!;
    expect(parsedHand.source).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(parsedHand, 'source')).toBe(false);

    expect(saveSwitchList(G60_BOARD, { from: 'hub.xsyd.top', kind: 'v2', rows: [row], at: 2000, source: 'server' })).toBe(true);
    const rawSrv = localStorage.getItem(switchListKey(G60_BOARD))!;
    expect(JSON.parse(rawSrv).source).toBe('server');
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');

    // Tampered source values rejected
    for (const bad of ['hand', 'manual', '', null, 123]) {
      localStorage.setItem(switchListKey(G60_BOARD), JSON.stringify({
        schema: SWL_STORE_SCHEMA,
        at: 2000,
        from: 'hub.xsyd.top',
        kind: 'v2',
        rows: [[12432, 3310, 20500, 'Ice', 'GATERON', '#88c0d0']],
        source: bad,
      }));
      expect(getSwitchList(G60_BOARD), String(bad)).toBeNull();
    }
  });

  it('src-tauri/tauri.conf.json CSP connect-src contains BOTH /api/switch-lists and /api/switch-lists/', () => {
    const conf = JSON.parse(fs.readFileSync(path.resolve('src-tauri/tauri.conf.json'), 'utf8')) as {
      app: { security: { csp: string } };
    };
    const connectDir = conf.app.security.csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('connect-src '))!;
    const tokens = connectDir.split(/\s+/);
    expect(tokens).toContain('https://everdriver.novaseele.com/api/switch-lists');
    expect(tokens).toContain('https://everdriver.novaseele.com/api/switch-lists/');
    expect(tokens).toContain('https://everdriver.novaseele.com/api/keyboard-info');
  });
});

describe('OBL switchFetch store: connect GET, zero extra HID, AE64/demo/fixed/unknown silence, click POST & fake-timer polling', () => {
  it('runs GET once per real eligible generic connection, stores with source: server silently, sends zero extra HID frames', async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => makeResponse(200, makeServerListBody()));
    vi.stubGlobal('fetch', fetchSpy);

    const { device, mock: realMock } = await connectRealGeneric('g60');
    await flushPromises();

    // Verify no extra HID after connect when GET resolves and when checkCurrent() is called again.
    const realFrames = realMock.frameLog.map((e) => e.req.slice(0, 6));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe(`/api/switch-lists/${G60_KEY}`);
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(getSwitchList(G60_BOARD)?.rows).toHaveLength(2);
    expect(usePerformanceStore().importedList?.source).toBe('server');
    expect(useToast().items.value).toHaveLength(0); // silent on auto GET

    // Calling checkCurrent() again for same transport sends nothing and 0 extra HID
    await useSwitchFetchStore().checkCurrent();
    await flushPromises();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(realMock.frameLog).toHaveLength(realFrames.length);

    // Compare connect HID frame sequence against demo generic mock -> byte-for-byte identical (zero extra HID commands!)
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const demoConnFrames = (device.transport as GenericMockTransport).frameLog.map((e) => e.req.slice(0, 6));
    expect(realFrames).toEqual(demoConnFrames);

    // Reconnecting with identical 200 does NOT rewrite switch-list storage; different 200 updates silently
    await device.disconnect({ flush: false });
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    await connectRealGeneric('g60');
    await flushPromises();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(setItemSpy.mock.calls.filter(([k]) => k === switchListKey(G60_BOARD))).toHaveLength(0);

    fetchSpy.mockResolvedValueOnce(makeResponse(200, makeServerListBody({
      rows: [[12432, 3310, 20500, 'Updated Ice', 'GATERON', '#88c0d0']],
    })));
    await device.disconnect({ flush: false });
    await connectRealGeneric('g60');
    await flushPromises();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(getSwitchList(G60_BOARD)?.rows[0].name).toBe('Updated Ice');
    expect(useToast().items.value).toHaveLength(0);
  });

  it('skips auto-GET when a usable hand-brought list is stored; click POST replaces it with source: server', async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => makeResponse(200, makeServerListBody()));
    vi.stubGlobal('fetch', fetchSpy);

    saveSwitchList(G60_BOARD, {
      from: 'hub.xsyd.top',
      kind: 'v2',
      rows: [{ id: 12432, rangeUm: 3310, coefficient: 20500, name: 'Hand List', group: 'GATERON', color: '' }],
    });

    const { device, mock } = await connectRealGeneric('g60');
    await flushPromises();
    expect(fetchSpy).not.toHaveBeenCalled(); // skipped because hand list is usable
    expect(getSwitchList(G60_BOARD)?.rows[0].name).toBe('Hand List');
    expect(getSwitchList(G60_BOARD)?.source).toBeUndefined();

    // User clicks button -> POST replaces hand list, 0 HID frames, toast shown
    const frames = spyExchange(mock);
    await useSwitchFetchStore().requestCurrent();
    await flushPromises();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1]?.method).toBe('POST');
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(getSwitchList(G60_BOARD)?.rows[0].name).toBe('Server Ice');
    expect(frames).toEqual([]);
    expect(useToast().items.value.map((x) => x.text)).toContain(
      t('swl.res.used', { n: 2, name: device.displayName }),
    );
  });

  it('auto-GET returning 202 enters working, polls to 200 silently (no toast at all), and never overwrites a hand list added meanwhile', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'running' })))
      .mockResolvedValueOnce(makeResponse(200, makeServerListBody()));
    vi.stubGlobal('fetch', fetchSpy);

    await connectRealGeneric('g60');
    await flushPromises();

    const store = useSwitchFetchStore();
    expect(store.statusOf(G60_BOARD)).toBe('working');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(store.statusOf(G60_BOARD)).toBe('idle');
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(useToast().items.value).toHaveLength(0); // NO toast after automatic 202!

    // Auto-202 ending in 404 failed -> also NO toast even when no block is on screen
    await useDeviceStore().disconnect({ flush: false });
    localStorage.clear();
    fetchSpy
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: 'failed' })));
    await connectRealGeneric('g60');
    await flushPromises();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('failed');
    expect(useToast().items.value).toHaveLength(0);
  });

  it('click POST -> 202 polls every 2 s, tolerates a single network failure, ignores double click, and stops at 210 s', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn()
      // connect GET -> 404
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: null })))
      // click POST -> 202
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      // poll 1 at +2 s -> transient network error (must NOT fail!)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      // poll 2 at +4 s -> 202 running
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'running' })))
      // poll 3 at +6 s -> 200 list
      .mockResolvedValueOnce(makeResponse(200, makeServerListBody()));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await connectRealGeneric('g60', { quirks: { serial: 'AABBCCDDEEFF001122334455' } });
    await flushPromises();
    const store = useSwitchFetchStore();
    expect(store.statusOf(G60_BOARD)).toBe('idle');

    // Double click while working sends only ONE POST
    const p1 = store.requestCurrent();
    const p2 = store.requestCurrent();
    await Promise.all([p1, p2]);
    expect(store.statusOf(G60_BOARD)).toBe('working');
    expect(fetchSpy).toHaveBeenCalledTimes(2); // 1 connect GET + 1 POST

    // Verify exact POST body has NO serial, NO name, NO app version, NO switch list
    const postBody = String(fetchSpy.mock.calls[1][1]?.body);
    expect(JSON.parse(postBody)).toEqual({
      schema: SWL_REQUEST_SCHEMA,
      board: G60_BOARD,
      vidPid: G60_VIDPID,
    });
    expect(postBody).not.toContain('aabbccddeeff');
    expect(postBody).not.toContain('Mock 60');

    // +2 s: network failure -> still working
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('working');

    // +4 s: 202 running -> still working
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('working');

    // +6 s: 200 -> stored and toast shown
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('idle');
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(useToast().items.value.map((x) => x.text)).toContain(
      t('swl.res.used', { n: 2, name: device.displayName }),
    );

    // Now test the 210 s timeout cap
    localStorage.clear();
    useToast().items.value = [];
    fetchSpy.mockReset();
    fetchSpy.mockResolvedValue(makeResponse(202, JSON.stringify({ state: 'running' })));
    await store.requestCurrent();
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('working');

    await vi.advanceTimersByTimeAsync(POLL_MAX_MS - 1);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('working');

    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('failed');
    // Off-screen (no visible block registered) -> toast shown once
    expect(useToast().items.value.map((x) => x.text)).toEqual([t('swl.fetch.failed')]);
  });

  it('goes on polling after a 429 on a poll (202, 429, 200 ends with the list)', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: null })))
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'running' })))
      .mockResolvedValueOnce(makeResponse(429, JSON.stringify({ error: 'limited' })))
      .mockResolvedValueOnce(makeResponse(200, makeServerListBody()));
    vi.stubGlobal('fetch', fetchSpy);

    await connectRealGeneric('g60');
    await flushPromises();
    const store = useSwitchFetchStore();
    await store.requestCurrent();
    await flushPromises();
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await flushPromises();
      expect(store.statusOf(G60_BOARD)).toBe('working');
    }
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('idle');
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it('handles 429 maker_has_none, 404 maker_has_none during poll, 0 usable rows, and storage quota failure', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: null })))
      .mockResolvedValueOnce(makeResponse(429, JSON.stringify({ error: 'limited', last: 'maker_has_none' })));
    vi.stubGlobal('fetch', fetchSpy);

    await connectRealGeneric('g60');
    await flushPromises();
    const store = useSwitchFetchStore();
    store.registerVisible(G60_BOARD); // simulate block on screen -> no toast

    await store.requestCurrent();
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('none');
    expect(useToast().items.value).toHaveLength(0);

    // Poll ending in 404 maker_has_none
    fetchSpy
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: 'maker_has_none' })));
    await store.requestCurrent();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('none');

    // 200 with 0 usable rows -> failed and NOT stored
    fetchSpy.mockResolvedValueOnce(makeResponse(200, makeServerListBody({
      rows: [[19000, 900, 20000, 'Too Short', 'G', '']],
    })));
    await store.requestCurrent();
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('failed');
    expect(getSwitchList(G60_BOARD)).toBeNull();

    // Storage quota failure -> failed and NO "Đã thêm" toast
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    fetchSpy.mockResolvedValueOnce(makeResponse(200, makeServerListBody()));
    await store.requestCurrent();
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('failed');
    expect(useToast().items.value).toHaveLength(0);
  });

  it('continues job across disconnect and keyboard swap, storing for the original board only and keeping errors silent', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return makeResponse(202, JSON.stringify({ state: 'queued' }));
      if (url.endsWith(G75_KEY)) return makeResponse(404, JSON.stringify({ error: 'no_list', last: null }));
      return makeResponse(404, JSON.stringify({ error: 'no_list', last: null }));
    });
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await connectRealGeneric('g60');
    await flushPromises();
    const g60Name = device.displayName;
    const store = useSwitchFetchStore();

    await store.requestCurrent();
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('working');

    // Swap to g75 while g60 is still polling
    await connectRealGeneric('g75');
    await flushPromises();
    expect(store.statusOf(G75_BOARD)).toBe('idle');
    expect(store.statusOf(G60_BOARD)).toBe('working');

    // g60 poll succeeds -> stored for g60, NOT g75; toast uses g60's name taken at click
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.endsWith(G60_KEY)) return makeResponse(200, makeServerListBody({ board: G60_BOARD, vidPid: G60_VIDPID }));
      return makeResponse(404, JSON.stringify({ error: 'no_list', last: null }));
    });
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(getSwitchList(G60_BOARD)?.source).toBe('server');
    expect(getSwitchList(G75_BOARD)).toBeNull();
    expect(usePerformanceStore().importedList).toBeNull(); // g75 does not see g60's list
    expect(useToast().items.value.map((x) => x.text)).toEqual([
      t('swl.res.used', { n: 2, name: g60Name }),
    ]);

    // Now start g75, disconnect completely, let g75 fail -> silent (no toast!)
    useToast().items.value = [];
    fetchSpy.mockReset();
    fetchSpy
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: 'failed' })));
    await store.requestCurrent();
    await flushPromises();
    await device.disconnect({ flush: false });
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await flushPromises();
    expect(store.statusOf(G75_BOARD)).toBe('failed');
    expect(useToast().items.value).toHaveLength(0);
  });

  it('AE64 Max, AE64 Pro, demo keyboards, fixed/unknown boards, and 1CA6 mismatch send ZERO requests', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const device = useDeviceStore();
    const store = useSwitchFetchStore();

    // 1. AE64 Max demo & Pro demo
    await device.connectDemo('max');
    await flushPromises();
    expect(store.eligible).toBe(false);
    await store.requestCurrent();
    await device.connectDemo('pro');
    await flushPromises();
    expect(store.eligible).toBe(false);
    await store.requestCurrent();

    // 2. Real (non-demo) AE64 Max & Pro
    for (const seed of ['max', 'pro'] as const) {
      connectHidHook.next = async () => new MockTransport({ seed, latencyMs: 0 });
      await device.connect();
      connectHidHook.next = null;
      await flushPromises();
      expect(store.eligible).toBe(false);
      await store.requestCurrent();
      await device.disconnect({ flush: false });
    }

    // 3. Generic demo mock (device.demo === true)
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await flushPromises();
    expect(store.eligible).toBe(false);
    await store.requestCurrent();
    await device.disconnect({ flush: false });

    // 4. Real generic boards with switchKind fixed and unknown
    for (const swQuirk of ['fixed', 'silent', 'noEcho'] as const) {
      await connectRealGeneric('g60', { quirks: { switchList: swQuirk } });
      await flushPromises();
      expect(store.eligible, swQuirk).toBe(false);
      await store.requestCurrent();
      await device.disconnect({ flush: false });
    }

    // 5. Real generic board with 1CA6 PID/board mismatch (PID f001 expects board 00f00001, board reports 00f00099)
    const badBoardMock = makeInstantGenericMock('g60');
    const st = (badBoardMock as unknown as { storage: { deviceInfo0102: number[] } }).storage;
    st.deviceInfo0102[4] = 0x00;
    st.deviceInfo0102[5] = 0xf0;
    st.deviceInfo0102[6] = 0x00;
    st.deviceInfo0102[7] = 0x99;
    connectHidHook.next = async () => badBoardMock;
    await device.connect();
    connectHidHook.next = null;
    await flushPromises();
    expect(device.connected).toBe(true);
    expect(device.info?.boardIdHex).toBe('00f00099');
    expect(store.eligible).toBe(false);
    await store.requestCurrent();

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('OBL review gaps', () => {
  it('Y4 (C-2) a list brought by hand after the click is not replaced by the server list', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: null })))
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValue(makeResponse(200, makeServerListBody()));
    vi.stubGlobal('fetch', fetchSpy);
    await connectRealGeneric('g60');
    await flushPromises();
    const store = useSwitchFetchStore();
    void store.requestCurrent();
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('working');
    await vi.advanceTimersByTimeAsync(500);
    saveSwitchList(G60_BOARD, { from: 'hub.xsyd.top', kind: 'v2', rows: [{ id: 12432, rangeUm: 3310, coefficient: 20500, name: 'By hand', group: 'GATERON', color: '' }] });
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('idle');
    expect(getSwitchList(G60_BOARD)?.source).toBeUndefined();
    expect(getSwitchList(G60_BOARD)?.rows).toHaveLength(1);
  });

  it.each([
    ['none', 404, { error: 'no_list', last: 'maker_has_none' }],
    ['failed', 404, { error: 'no_list', last: 'failed' }],
  ] as const)('a job that ends as "%s" says nothing when the user brought a list by hand meanwhile', async (_name, status, body) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(makeResponse(404, JSON.stringify({ error: 'no_list', last: null })))
      .mockResolvedValueOnce(makeResponse(202, JSON.stringify({ state: 'queued' })))
      .mockResolvedValue(makeResponse(status, JSON.stringify(body))));
    await connectRealGeneric('g60');
    await flushPromises();
    const store = useSwitchFetchStore();
    void store.requestCurrent();
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('working');
    const toasts = useToast().items.value.length;
    await vi.advanceTimersByTimeAsync(500);
    saveSwitchList(G60_BOARD, { from: 'hub.xsyd.top', kind: 'v2', rows: [{ id: 12432, rangeUm: 3310, coefficient: 20500, name: 'By hand', group: 'GATERON', color: '' }] });
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    await flushPromises();
    expect(store.statusOf(G60_BOARD)).toBe('idle');
    expect(useToast().items.value).toHaveLength(toasts);
  });
});
