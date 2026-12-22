// SWL-3C UI & store tests: returned fragment intake, foreign token dialog, unreadable, not-usable auto-send
// (200 gate, 429/500/timeout retry, save file, double-click dedup), used-list click-only share, other-board note,
// AE64 refusal, storage failure, paste/HAR privacy (marker in headers/cookies), same-tab leaveForMaker order
// (write -> close -> assign) and busy gates, bookmark click/Enter guard, desktop variant, removal, live picker
// & key-name updates (own name > shared, file grouping, outside/fixedList, differsFromShared, shared search),
// standalone #/switch-list route & ConnectScreen, single result invariant, and vi/en/zh i18n checks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { defineComponent, nextTick } from 'vue';
import * as fs from 'node:fs';
import * as path from 'node:path';

const desktopFlag = vi.hoisted(() => ({ value: false }));
vi.mock('../src/update/desktop', () => ({
  get DESKTOP() {
    return desktopFlag.value;
  },
}));
const openerMock = vi.hoisted(() => ({ openUrl: vi.fn(async (_url: string) => undefined) }));
vi.mock('@tauri-apps/plugin-opener', () => openerMock);

import App from '../src/App.vue';
import ConnectScreen from '../src/components/shell/ConnectScreen.vue';
import SwitchCard from '../src/components/performance/SwitchCard.vue';
import SwitchTab from '../src/components/switch/SwitchTab.vue';
import SwitchListImport from '../src/components/switch/SwitchListImport.vue';
import SwitchListResult from '../src/components/switch/SwitchListResult.vue';
import SwitchListConfirmDialog from '../src/components/switch/SwitchListConfirmDialog.vue';
import SwitchListPage from '../src/pages/SwitchListPage.vue';
import { SWITCH_LIST_WEB_URL, switchListNav } from '../src/components/switch/switchListNav';
import { registerLeaveGate } from '../src/composables/leaveGate';
import { NAV, installPerfTabGuard, routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useSwitchListStore } from '../src/stores/switchList';
import { useCalibrationStore } from '../src/stores/calibration';
import { useFirmwareStore } from '../src/stores/firmware';
import { useSettingsStore } from '../src/stores/settings';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import {
  MAKER_URLS,
  SWL_LIST_SCHEMA,
  SWL_SENT_KEY,
  SWL_SHAPE_SCHEMA,
  SWL_TOKEN_KEY,
  buildBookmark,
  buildBookmarkCode,
  getSwitchList,
  getSwitchListToken,
  listStoredBoards,
  saveSwitchList,
  serializeForCopy,
  switchListKey,
} from '../src/swl';
import { sharedById } from '../src/data/sharedSwitches';
import * as kbiSave from '../src/kbi/save';
import { GenericMockTransport, MockTransport, SAVE_GROUP } from '../src/protocol';
import { setLocale } from '../src/i18n/locale';
import { t, vi as viDict } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { zh as zhDict } from '../src/i18n/zh';
import { isProfilePoll } from './helpers/profilePoll';

const UR_ICE = sharedById(12432)!; // 12432, 3310 / 20500
const G60_BOARD = '00550060';
const OTHER_BOARD = '00990077';
const AE64_MAX_BOARD = '0030000d';
const AE64_PRO_BOARD = '0030000a';

let wrappers: VueWrapper[] = [];
let restorePoll: (() => void) | null = null;
let activePinia = createPinia();

function keep<T extends VueWrapper>(w: T): T {
  wrappers.push(w);
  return w;
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function mockRes(status: number, body = JSON.stringify({ ok: true })): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: vi.fn(async () => body),
  } as unknown as Response;
}

function makeRouter() {
  const r = createRouter({ history: createMemoryHistory(), routes });
  installPerfTabGuard(r);
  return r;
}

function makeListJson(opts: {
  board?: string;
  token?: string;
  from?: string;
  kind?: string;
  rows?: [number, number, number, string, string, string][];
} = {}): string {
  const obj: Record<string, unknown> = {
    s: SWL_LIST_SCHEMA,
    board: opts.board ?? G60_BOARD,
    from: opts.from ?? 'hub.xsyd.top',
    kind: opts.kind ?? 'v2',
    rows: opts.rows ?? [
      [12432, 3310, 20500, 'Custom Board Ice', 'GATERON', '#88c0d0'],
      [16640, 3500, 19000, 'Board Magnet A', 'TTC', '#d08770'],
    ],
  };
  if (opts.token !== undefined) obj.t = opts.token;
  return JSON.stringify(obj);
}

function makeShapeJson(opts: { board?: string; token?: string; from?: string } = {}): string {
  const obj: Record<string, unknown> = {
    s: SWL_SHAPE_SCHEMA,
    board: opts.board ?? G60_BOARD,
    from: opts.from ?? 'maker.example',
    names: { performance: ['items'], device: ['info'] },
  };
  if (opts.token !== undefined) obj.t = opts.token;
  return JSON.stringify(obj);
}

function dispatchSwlHash(rawJson: string): void {
  const hash = `#swl=${encodeURIComponent(rawJson)}`;
  history.replaceState(null, '', `/${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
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

async function setupGeneric(boardHex?: string) {
  const device = useDeviceStore();
  await device.connectGenericMock('g60', { latencyMs: 0 });
  if (boardHex && device.info) device.info.boardIdHex = boardHex;
  const mock = device.transport as GenericMockTransport;
  const perf = usePerformanceStore();
  await perf.load();
  return { device, mock, perf };
}

beforeEach(() => {
  desktopFlag.value = false;
  openerMock.openUrl.mockClear();
  activePinia = createPinia();
  setActivePinia(activePinia);
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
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
  for (const w of wrappers) {
    try { w.unmount(); } catch { /* already unmounted */ }
  }
  wrappers = [];
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  await flushPromises();
  restorePoll?.();
  restorePoll = null;
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SWL-3C intake & store: token check, unreadable, AE64, storage failure, other board', () => {
  it('takes own-token returned list at once, stores under ae64:switch-list:<board>, shows used result and sends nothing without click', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();
    swl.start();

    const w = keep(mount(SwitchListResult, { attachTo: document.body }));
    const tok = getSwitchListToken();
    dispatchSwlHash(makeListJson({ board, token: tok }));
    await flushPromises();

    // Taken at once without confirmation dialog
    expect(swl.pendingConfirm).toBeNull();
    expect(localStorage.getItem(switchListKey(board))).not.toBeNull();
    expect(getSwitchList(board)?.rows).toHaveLength(2);

    // Result line shows exact text and share button; 0 network calls until clicked
    const resEl = w.find('[data-testid="switch-list-result"]');
    expect(resEl.exists()).toBe(true);
    expect(resEl.attributes('role')).toBe('status');
    expect(resEl.text()).toContain(t('swl.res.used', { n: 2, name: device.displayName }));
    expect(resEl.find('[data-testid="swl-share-btn"]').text()).toBe(t('swl.res.share'));
    expect(resEl.find('[data-testid="swl-other-board"]').exists()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Close button clears the result
    await resEl.find('[data-testid="swl-result-close"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-testid="switch-list-result"]').exists()).toBe(false);
  });

  it('asks on foreign token; "Bỏ" stores nothing and sends nothing; "Dùng danh sách này" stores it', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();
    swl.start();
    keep(mount(SwitchListConfirmDialog, { attachTo: document.body, global: { stubs: { transition: true } } }));

    // Ensure our browser has a different token
    const ownTok = getSwitchListToken();
    const foreignTok = ownTok === 'f'.repeat(32) ? 'e'.repeat(32) : 'f'.repeat(32);

    dispatchSwlHash(makeListJson({ board, token: foreignTok, from: 'stranger.example' }));
    await flushPromises();

    // Dialog is shown with board id, switch count, and host; nothing stored yet
    const dlg = document.body.querySelector<HTMLElement>('[data-testid="swl-confirm-dialog"]')!;
    expect(dlg).not.toBeNull();
    expect(dlg.textContent).toContain(board.toUpperCase());
    expect(dlg.textContent).toContain('2');
    expect(dlg.textContent).toContain('stranger.example');
    expect(localStorage.getItem(switchListKey(board))).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Click "Bỏ" -> nothing stored, dialog gone
    document.body.querySelector<HTMLButtonElement>('[data-testid="swl-confirm-discard"]')!.click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid="swl-confirm-dialog"]')).toBeNull();
    expect(localStorage.getItem(switchListKey(board))).toBeNull();
    expect(swl.result).toBeNull();

    // Arrive again and click "Dùng danh sách này" -> stored
    dispatchSwlHash(makeListJson({ board, token: foreignTok, from: 'stranger.example' }));
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="swl-confirm-use"]')!.click();
    await flushPromises();
    expect(getSwitchList(board)?.rows).toHaveLength(2);
    expect(swl.result?.kind).toBe('used');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('unreadable payload shows exact error sentence and stores nothing', async () => {
    const swl = useSwitchListStore();
    swl.start();
    const w = keep(mount(SwitchListResult, { attachTo: document.body }));

    dispatchSwlHash('{not-json');
    await flushPromises();
    expect(w.find('[data-testid="switch-list-result"]').text()).toContain(t('swl.res.unreadable'));
    expect(listStoredBoards()).toEqual([]);

    swl.clearResult();
    swl.paste('totally unreadable text');
    await flushPromises();
    expect(w.find('[data-testid="switch-list-result"]').text()).toContain(t('swl.res.unreadable'));
    expect(listStoredBoards()).toEqual([]);
  });

  it('refuses AE64 Max and Pro: never stores, never sends, says list is already in the app, and hides import block', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const device = useDeviceStore();
    await device.connectDemo('max');
    const swl = useSwitchListStore();

    // Import block is hidden on AE64 Max
    const imp = keep(mount(SwitchListImport, { attachTo: document.body }));
    expect(imp.find('[data-testid="switch-list-import"]').exists()).toBe(false);

    // Pasting a Max list or Pro list never stores or sends
    const resW = keep(mount(SwitchListResult, { attachTo: document.body }));
    swl.paste(makeListJson({ board: AE64_MAX_BOARD }));
    await flushPromises();
    expect(localStorage.getItem(switchListKey(AE64_MAX_BOARD))).toBeNull();
    expect(resW.find('[data-testid="switch-list-result"]').text()).toContain(t('swl.res.ae64', { name: 'AE64 Max' }));
    expect(resW.text()).not.toContain(t('swl.res.used', { n: 2, name: 'AE64 Max' }));

    swl.paste(makeListJson({ board: AE64_PRO_BOARD }));
    await flushPromises();
    expect(localStorage.getItem(switchListKey(AE64_PRO_BOARD))).toBeNull();
    expect(resW.find('[data-testid="switch-list-result"]').text()).toContain(t('swl.res.ae64', { name: 'AE64 Pro' }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('storage failure says it was not saved and never shows "Đã thêm"', async () => {
    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();
    const w = keep(mount(SwitchListResult, { attachTo: document.body }));

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    swl.paste(makeListJson({ board }));
    await flushPromises();

    const text = w.find('[data-testid="switch-list-result"]').text();
    expect(text).toContain(t('swl.res.saveFailed'));
    expect(text).not.toContain('Đã thêm');
    expect(localStorage.getItem(switchListKey(board))).toBeNull();
  });

  it('stores a list for another board and shows "Danh sách này của bàn phím khác ({board})."', async () => {
    await setupGeneric();
    const swl = useSwitchListStore();
    const w = keep(mount(SwitchListResult, { attachTo: document.body }));

    swl.paste(makeListJson({ board: OTHER_BOARD }));
    await flushPromises();

    expect(getSwitchList(OTHER_BOARD)?.rows).toHaveLength(2);
    expect(w.find('[data-testid="swl-other-board"]').text()).toBe(
      t('swl.res.otherBoard', { board: OTHER_BOARD.toUpperCase() }),
    );
  });
});

describe('SWL-3C sending: not-usable auto-send, 200 gate, 429/500/timeout retry, save file, double-click dedup, used share', () => {
  it('not-usable (shape / v1) auto-sends; "Đã gửi" is absent until 200 OK', async () => {
    let resolveFetch!: (r: Response) => void;
    const fetchSpy = vi.fn(() => new Promise<Response>((r) => { resolveFetch = r; }));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();
    const w = keep(mount(SwitchListResult, { attachTo: document.body }));

    swl.paste(makeShapeJson({ board }));
    await flushPromises();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(swl.sending).toBe(true);
    const pendingText = w.find('[data-testid="switch-list-result"]').text();
    expect(pendingText).toContain(t('swl.res.sending', { name: device.displayName }));
    expect(pendingText).not.toContain('Đã gửi');

    resolveFetch(mockRes(200));
    await flushPromises();

    expect(swl.sending).toBe(false);
    expect(w.find('[data-testid="switch-list-result"]').text()).toContain(
      t('swl.res.sent', { name: device.displayName }),
    );
    expect(localStorage.getItem(SWL_SENT_KEY)).not.toBeNull();
  });

  it.each([
    ['429', () => Promise.resolve(mockRes(429, '{}'))],
    ['500', () => Promise.resolve(mockRes(500, '{}'))],
    ['timeout', () => Promise.resolve(mockRes(504, '{}'))],
  ] as const)('handles %s with not-sent result, retry to 200, and "Lưu file" without token/serial', async (label, failImpl) => {
    const saveSpy = vi.spyOn(kbiSave, 'saveFile').mockImplementation(() => undefined);
    const fetchSpy = vi.fn()
      .mockImplementationOnce(failImpl)
      .mockImplementationOnce(() => Promise.resolve(mockRes(200)));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();
    const w = keep(mount(SwitchListResult, { attachTo: document.body }));

    // v1 list is not usable -> auto-sends
    swl.paste(makeListJson({ board, kind: 'v1', rows: [[12432, 3310, 20500, `V1-${label}`, 'GATERON', '#ffffff']] }));
    await flushPromises();

    const text = w.find('[data-testid="switch-list-result"]').text();
    expect(text).toContain(t('swl.res.notSent'));
    expect(text).not.toContain('Đã gửi');
    expect(w.find('[data-testid="swl-retry-btn"]').text()).toBe(t('swl.res.retry'));
    expect(w.find('[data-testid="swl-save-btn"]').text()).toBe(t('swl.res.saveFile'));

    // "Lưu file" saves valid JSON with no token and no serial
    await w.find('[data-testid="swl-save-btn"]').trigger('click');
    expect(saveSpy).toHaveBeenCalledTimes(1);
    const [fileName, body] = saveSpy.mock.calls[0];
    expect(fileName).toBe(`everdriver-switches-${board.toUpperCase()}.json`);
    const parsedBody = JSON.parse(body);
    expect(parsedBody.schema).toBe(SWL_LIST_SCHEMA);
    expect(parsedBody.t).toBeUndefined();
    expect(parsedBody.sn).toBeUndefined();

    // Retry succeeds -> shows sent text
    await w.find('[data-testid="swl-retry-btn"]').trigger('click');
    await flushPromises();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(w.find('[data-testid="switch-list-result"]').text()).toContain(
      t('swl.res.sent', { name: device.displayName }),
    );
  });

  it('used list: double click on share sends once, shows "Đã gửi" after 200, and second import shows "Đã gửi" without sending', async () => {
    let resolveFetch!: (r: Response) => void;
    const fetchSpy = vi.fn(() => new Promise<Response>((r) => { resolveFetch = r; }));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();
    const w = keep(mount(SwitchListResult, { attachTo: document.body }));

    const raw = makeListJson({ board });
    swl.paste(raw);
    await flushPromises();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Double click while in flight -> sends only once
    const shareBtn = w.find('[data-testid="swl-share-btn"]');
    await shareBtn.trigger('click');
    await shareBtn.trigger('click');
    void swl.sendCurrent();
    await flushPromises();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(w.find('[data-testid="swl-sent-badge"]').exists()).toBe(false);

    resolveFetch(mockRes(200));
    await flushPromises();
    expect(w.find('[data-testid="swl-share-btn"]').exists()).toBe(false);
    expect(w.find('[data-testid="swl-sent-badge"]').text()).toBe(t('swl.res.sentBadge'));

    // Re-pasting the exact same list sees wasSwitchDataSent -> already shows "Đã gửi", 0 extra fetches
    swl.paste(raw);
    await flushPromises();
    expect(w.find('[data-testid="swl-share-btn"]').exists()).toBe(false);
    expect(w.find('[data-testid="swl-sent-badge"]').text()).toBe(t('swl.res.sentBadge'));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('SWL-3C paste & HAR privacy (list, plain response, HAR with secret markers)', () => {
  it('pastes a bookmark list, a plain getAxisListV3 response (confirms connected board), and a HAR without leaking markers to storage, DOM, or requests', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();
    keep(mount(SwitchListConfirmDialog, { attachTo: document.body, global: { stubs: { transition: true } } }));
    const imp = keep(mount(SwitchListImport, { attachTo: document.body, global: { stubs: { transition: true } } }));

    // 1) Plain getAxisListV3 response (no board id) -> asks confirmation for connected board; paste dialog shows intro + sendNote
    const plainResp = JSON.stringify({
      code: 0,
      data: {
        isAxisStatus: 'v2',
        axisList: [
          { axis_name: 'Plain Resp Switch', type_name_en: 'GATERON', axis_color: '#a3be8c', aixsDetail: [{ axis_id: 16800, axis_range_max: 3400, axis_coefficient: 20000 }] },
        ],
      },
    });
    await imp.find('[data-testid="swl-paste-open"]').trigger('click');
    await flushPromises();
    const pasteDlg = document.body.querySelector<HTMLElement>('[data-testid="swl-paste-dialog"]')!;
    expect(pasteDlg.textContent).toContain(t('swl.paste.intro'));
    expect(pasteDlg.querySelector('[data-testid="swl-paste-send-note"]')?.textContent).toBe(t('swl.import.sendNote'));
    const area = document.body.querySelector<HTMLTextAreaElement>('[data-testid="swl-paste-input"]')!;
    area.value = plainResp;
    area.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="swl-paste-submit"]')!.click();
    await flushPromises();

    // Must ask confirmation for connected board; not stored yet
    const confirmDlg = document.body.querySelector<HTMLElement>('[data-testid="swl-confirm-dialog"]')!;
    expect(confirmDlg).not.toBeNull();
    expect(confirmDlg.textContent).toContain(device.displayName);
    expect(getSwitchList(board)).toBeNull();

    document.body.querySelector<HTMLButtonElement>('[data-testid="swl-confirm-use"]')!.click();
    await flushPromises();
    expect(getSwitchList(board)?.rows[0].name).toBe('Plain Resp Switch');

    // 2) HAR file via file input with secret markers in headers & cookies
    const HEADER_MARKER = 'SECRET_AUTH_HEADER_MARKER_987654';
    const COOKIE_MARKER = 'SECRET_SESSION_COOKIE_MARKER_123456';
    const harBody = JSON.stringify({
      log: {
        entries: [
          {
            request: {
              url: `https://hub.xsyd.top/api/v2/getAxisListV3?board_id=${board}`,
              headers: [{ name: 'Authorization', value: HEADER_MARKER }],
              cookies: [{ name: 'sid', value: COOKIE_MARKER }],
            },
            response: {
              status: 200,
              headers: [{ name: 'Set-Cookie', value: COOKIE_MARKER }],
              content: {
                text: JSON.stringify({
                  isAxisStatus: 'v2',
                  axisList: [
                    { axis_name: 'Har Switch One', type_name_en: 'TTC', axis_color: '#bf616a', aixsDetail: [{ axis_id: 17000, axis_range_max: 3500, axis_coefficient: 21000 }] },
                  ],
                }),
              },
            },
          },
        ],
      },
    });

    await imp.find('[data-testid="swl-paste-open"]').trigger('click');
    await flushPromises();
    const fileInput = document.body.querySelector<HTMLInputElement>('[data-testid="swl-paste-file-input"]')!;
    const fakeFile = new File([harBody], 'capture.har', { type: 'application/json' });
    Object.defineProperty(fileInput, 'files', { value: [fakeFile], configurable: true });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();

    // HAR parsed cleanly
    expect(getSwitchList(board)?.rows[0].name).toBe('Har Switch One');
    expect(swl.result?.kind).toBe('used');

    // Assert markers appear in NO storage, NO DOM, and NO request
    const allLocal = Object.keys(localStorage).map((k) => `${k}=${localStorage.getItem(k)}`).join('\n');
    const allSession = Object.keys(sessionStorage).map((k) => `${k}=${sessionStorage.getItem(k)}`).join('\n');
    const allDom = document.body.innerHTML;
    for (const marker of [HEADER_MARKER, COOKIE_MARKER]) {
      expect(allLocal).not.toContain(marker);
      expect(allSession).not.toContain(marker);
      expect(allDom).not.toContain(marker);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Even if shared, the request body never contains the markers
    fetchSpy.mockResolvedValueOnce(mockRes(200));
    await swl.sendCurrent();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = String(fetchSpy.mock.calls[0][1]?.body ?? '');
    expect(sentBody).not.toContain(HEADER_MARKER);
    expect(sentBody).not.toContain(COOKIE_MARKER);
  });

  it('plain response pasted with no keyboard connected shows noBoard error and stores nothing', async () => {
    const swl = useSwitchListStore();
    const w = keep(mount(SwitchListResult, { attachTo: document.body }));
    const plainResp = JSON.stringify({
      axisList: [{ axis_name: 'Orphan', aixsDetail: [{ axis_id: 16800, axis_range_max: 3400, axis_coefficient: 20000 }] }],
    });
    swl.paste(plainResp);
    await flushPromises();
    expect(swl.pendingConfirm).toBeNull();
    expect(w.find('[data-testid="switch-list-result"]').text()).toContain(t('swl.res.noBoard'));
    expect(listStoredBoards()).toEqual([]);
  });

  it('A6: a list with no usable row does not overwrite an already-stored usable list, and still sends', async () => {
    const fetchSpy = vi.fn(async () => mockRes(200));
    vi.stubGlobal('fetch', fetchSpy);

    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const swl = useSwitchListStore();

    // First store a usable list
    swl.paste(makeListJson({ board, kind: 'v2', rows: [[12432, 3310, 20500, 'Kept Usable', 'GATERON', '#88c0d0']] }));
    await flushPromises();
    expect(getSwitchList(board)?.rows[0].name).toBe('Kept Usable');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Now import an unusable v1 list for the same board -> existing usable list stays intact, unusable list is sent
    swl.paste(makeListJson({ board, kind: 'v1', rows: [[12432, 3310, 20500, 'Unusable V1', 'GATERON', '#ffffff']] }));
    await flushPromises();
    expect(getSwitchList(board)?.kind).toBe('v2');
    expect(getSwitchList(board)?.rows[0].name).toBe('Kept Usable');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(swl.result?.kind).toBe('sent');

    // Also test an all-outside v2 list -> still preserves the stored usable list and sends
    swl.paste(makeListJson({ board, kind: 'v2', rows: [[19000, 900, 20000, 'All Outside', 'GATERON', '#ffffff']] }));
    await flushPromises();
    expect(getSwitchList(board)?.rows[0].name).toBe('Kept Usable');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(swl.result?.kind).toBe('sent');
  });

  it('A4: stacked paste and confirm dialogs above SwitchPicker paint on top, take focus, handle Esc/mouse/keyboard, and return focus', async () => {
    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();

    // Mount SwitchListConfirmDialog BEFORE SwitchCard (same DOM order as App.vue!) to prove z-index stacking
    const Host = defineComponent({
      components: { SwitchListConfirmDialog, SwitchCard },
      setup: () => ({ ids: [device.keys[0].id] }),
      template: '<SwitchListConfirmDialog /><SwitchCard :ids="ids" />',
    });
    const hostW = keep(mount(Host, {
      global: { plugins: [activePinia, makeRouter()], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    // Open SwitchPicker
    await hostW.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    const pickerOverlay = document.body.querySelector<HTMLElement>('.dlg')!;
    expect(pickerOverlay).not.toBeNull();
    const pickerZ = Number(pickerOverlay.style.zIndex);

    // 1) Open Paste dialog inside SwitchPicker -> higher z-index, takes focus, Esc closes ONLY Paste dialog and returns focus
    const pasteOpenBtn = document.body.querySelector<HTMLButtonElement>('[role="dialog"] [data-testid="swl-paste-open"]')!;
    pasteOpenBtn.focus();
    pasteOpenBtn.click();
    await flushPromises();

    const overlays1 = [...document.body.querySelectorAll<HTMLElement>('.dlg')];
    expect(overlays1).toHaveLength(2);
    const pasteOverlay = overlays1.find((o) => o.querySelector('[data-testid="swl-paste-dialog"]'))!;
    expect(Number(pasteOverlay.style.zIndex)).toBeGreaterThan(pickerZ);
    const pastePanel = pasteOverlay.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(pastePanel.contains(document.activeElement)).toBe(true);

    // Escape closes ONLY Paste dialog; SwitchPicker stays open and focus returns to pasteOpenBtn
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(document.body.querySelector('[data-testid="swl-paste-dialog"]')).toBeNull();
    expect(document.body.querySelectorAll('.dlg')).toHaveLength(1);
    expect(document.activeElement).toBe(pasteOpenBtn);

    // 2) Re-open Paste dialog and submit a plain response -> SwitchListConfirmDialog stacks ON TOP of SwitchPicker
    const plainResp = JSON.stringify({
      axisList: [{ axis_name: 'Stacked Switch', type_name_en: 'TTC', axis_color: '#88c0d0', aixsDetail: [{ axis_id: 16800, axis_range_max: 3400, axis_coefficient: 20000 }] }],
    });
    const submitPlain = async () => {
      pasteOpenBtn.focus();
      pasteOpenBtn.click();
      await flushPromises();
      const area = document.body.querySelector<HTMLTextAreaElement>('[data-testid="swl-paste-input"]')!;
      area.value = plainResp;
      area.dispatchEvent(new Event('input', { bubbles: true }));
      await flushPromises();
      const submitBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="swl-paste-submit"]')!;
      submitBtn.focus();
      submitBtn.click();
      await flushPromises();
      await nextTick();
    };

    await submitPlain();
    const confirmOverlay = [...document.body.querySelectorAll<HTMLElement>('.dlg')]
      .find((o) => o.querySelector('[data-testid="swl-confirm-dialog"]'))!;
    expect(confirmOverlay).not.toBeNull();
    expect(Number(confirmOverlay.style.zIndex)).toBeGreaterThan(pickerZ);
    const confirmPanel = confirmOverlay.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(confirmPanel.contains(document.activeElement)).toBe(true);

    // Esc closes ONLY confirm dialog; SwitchPicker stays open; focus returns to pasteOpenBtn; nothing stored
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(document.body.querySelector('[data-testid="swl-confirm-dialog"]')).toBeNull();
    expect(document.body.querySelectorAll('.dlg')).toHaveLength(1);
    expect(document.activeElement).toBe(pasteOpenBtn);
    expect(getSwitchList(board)).toBeNull();

    // 3) Re-open confirm dialog -> Discard button works via click, then re-open -> Use button works via keyboard focus + click
    await submitPlain();
    document.body.querySelector<HTMLButtonElement>('[data-testid="swl-confirm-discard"]')!.click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid="swl-confirm-dialog"]')).toBeNull();
    expect(getSwitchList(board)).toBeNull();
    expect(document.activeElement).toBe(pasteOpenBtn);

    await submitPlain();
    const useBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="swl-confirm-use"]')!;
    useBtn.focus();
    expect(document.activeElement).toBe(useBtn);
    useBtn.click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid="swl-confirm-dialog"]')).toBeNull();
    expect(getSwitchList(board)?.rows[0].name).toBe('Stacked Switch');
    // SwitchPicker stayed open and updated to the imported list; focus stays inside SwitchPicker
    const pickerPanel = pickerOverlay.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(pickerPanel.contains(document.activeElement)).toBe(true);
  });
});

describe('SWL-3C same-tab leaveForMaker, bookmark guard, copy code, and desktop variant', () => {
  it('order is write -> close -> assign; backup link uses MAKER_URLS.backup', async () => {
    const events: string[] = [];
    const assignSpy = vi.spyOn(switchListNav, 'assign').mockImplementation((url) => {
      events.push(`assign:${url}`);
    });

    // 1) Real queued sync job on AE64 demo verifies sync.flush() writes BEFORE t.close()
    const device = useDeviceStore();
    await device.connectDemo('max');
    const maxMock = device.transport as MockTransport;
    const origMaxClose = maxMock.close.bind(maxMock);
    vi.spyOn(maxMock, 'close').mockImplementation(async () => {
      events.push('close-ae64');
      await origMaxClose();
    });
    const sync = useSyncStore();
    sync.enqueue({
      key: 'test:edit',
      group: SAVE_GROUP.PERFORMANCE,
      keys: [0],
      label: 'Test edit',
      write: async () => { events.push('write-ae64'); },
      verify: async () => true,
    });
    expect(await device.leaveForMaker(() => { events.push('go-ae64'); })).toBe(true);
    expect(events).toEqual(['write-ae64', 'close-ae64', 'go-ae64']);
    expect(device.connected).toBe(false);

    // 2) UI click on "Mở web hãng" on generic board: flush -> close -> assign
    events.length = 0;
    const { mock } = await setupGeneric();
    const origClose = mock.close.bind(mock);
    vi.spyOn(mock, 'close').mockImplementation(async () => {
      events.push('close');
      await origClose();
    });
    vi.spyOn(sync, 'flush').mockImplementation(async () => {
      events.push('write');
    });

    const imp = keep(mount(SwitchListImport, { attachTo: document.body }));
    await imp.find('[data-testid="swl-open-maker"]').trigger('click');
    await flushPromises();

    expect(events).toEqual(['write', 'close', `assign:${MAKER_URLS.main}`]);
    expect(device.connected).toBe(false);
    expect(assignSpy).toHaveBeenCalledTimes(1);

    // Backup link works when disconnected too
    await imp.find('[data-testid="swl-open-backup"]').trigger('click');
    await flushPromises();
    expect(assignSpy).toHaveBeenLastCalledWith(MAKER_URLS.backup);
  });

  it('a failing queued write keeps the user on the page, stays connected, and never calls location.assign', async () => {
    const assignSpy = vi.spyOn(switchListNav, 'assign').mockImplementation(() => undefined);
    const { device, mock } = await setupGeneric();
    const closeSpy = vi.spyOn(mock, 'close');
    const sync = useSyncStore();
    vi.spyOn(sync, 'flush').mockRejectedValueOnce(new Error('write failed'));

    const imp = keep(mount(SwitchListImport, { attachTo: document.body }));
    await imp.find('[data-testid="swl-open-maker"]').trigger('click');
    await flushPromises();

    expect(assignSpy).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(device.connected).toBe(true);
    expect(useToast().items.value.map((x) => x.text)).toContain(t('device.changeBlocked'));
  });

  it('A1: unsaved draft triggers leave question without assigning; confirming "Bỏ thay đổi" runs write -> close -> assign once', async () => {
    const events: string[] = [];
    const assignSpy = vi.spyOn(switchListNav, 'assign').mockImplementation((url) => {
      events.push(`assign:${url}`);
    });
    const { device, mock } = await setupGeneric();
    const origClose = mock.close.bind(mock);
    vi.spyOn(mock, 'close').mockImplementation(async () => {
      events.push('close');
      await origClose();
    });
    const sync = useSyncStore();
    vi.spyOn(sync, 'flush').mockImplementation(async () => {
      events.push('write');
    });

    let pendingResume: (() => void) | null = null;
    const offGate = registerLeaveGate((go) => {
      events.push('ask-draft');
      pendingResume = go;
      return true;
    });

    try {
      const imp = keep(mount(SwitchListImport, { attachTo: document.body }));
      await imp.find('[data-testid="swl-open-maker"]').trigger('click');
      await flushPromises();

      // Draft question asked; nothing written, closed, or assigned yet
      expect(events).toEqual(['ask-draft']);
      expect(pendingResume).not.toBeNull();
      expect(device.connected).toBe(true);
      expect(assignSpy).not.toHaveBeenCalled();

      // User clicks "Bỏ thay đổi" -> invokes continuation -> write -> close -> assign once
      pendingResume!();
      await flushPromises();
      expect(events).toEqual(['ask-draft', 'write', 'close', `assign:${MAKER_URLS.main}`]);
      expect(device.connected).toBe(false);
      expect(assignSpy).toHaveBeenCalledTimes(1);
    } finally {
      offGate();
    }
  });

  it('refuses leaving while calibration, firmware session, polling-rate restart, or generic restore runs', async () => {
    const assignSpy = vi.spyOn(switchListNav, 'assign').mockImplementation(() => undefined);
    const go = vi.fn();
    const { device } = await setupGeneric();

    // 1) Calibration running
    const cal = useCalibrationStore();
    cal.phase = 'running';
    expect(await device.leaveForMaker(go)).toBe(false);
    expect(go).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
    expect(device.connected).toBe(true);
    cal.phase = 'idle';

    // 2) Firmware active
    const fw = useFirmwareStore();
    fw.active = true;
    expect(await device.leaveForMaker(go)).toBe(false);
    expect(go).not.toHaveBeenCalled();
    expect(device.connected).toBe(true);
    fw.active = false;

    // 3) Polling-rate restart
    const settings = useSettingsStore();
    settings.pollingState = 'reconnecting';
    expect(await device.leaveForMaker(go)).toBe(false);
    expect(go).not.toHaveBeenCalled();
    expect(device.connected).toBe(true);
    settings.pollingState = 'idle';

    // 4) Generic restore running
    const mkbw = useMkbwStore();
    const restoreSpy = vi.spyOn(mkbw, 'restoreRunning', 'get').mockReturnValue(true);
    expect(await device.leaveForMaker(go)).toBe(false);
    expect(go).not.toHaveBeenCalled();
    expect(device.connected).toBe(true);
    restoreSpy.mockRestore();
  });

  it('bookmark anchor is draggable with href from buildBookmark; click, middle-click and Enter navigate nowhere and show drag hint; context menu stays; copy code copies buildBookmarkCode', async () => {
    const assignSpy = vi.spyOn(switchListNav, 'assign').mockImplementation(() => undefined);
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });

    const imp = keep(mount(SwitchListImport, { attachTo: document.body }));
    expect(imp.find('[data-testid="swl-send-note"]').text()).toBe(t('swl.import.sendNote'));

    const bm = imp.find('[data-testid="swl-bookmark"]');
    expect(bm.exists()).toBe(true);
    expect(bm.attributes('draggable')).toBe('true');
    const tok = getSwitchListToken();
    const expectedHref = buildBookmark({
      token: tok,
      texts: { noKeyboard: t('swl.bm.noKeyboard'), noList: t('swl.bm.noList') },
    });
    expect(bm.attributes('href')).toBe(expectedHref);
    expect(imp.find('[data-testid="swl-drag-hint"]').exists()).toBe(false);

    // Click prevents navigation and shows drag hint
    const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    bm.element.dispatchEvent(clickEv);
    await flushPromises();
    expect(clickEv.defaultPrevented).toBe(true);
    expect(assignSpy).not.toHaveBeenCalled();
    expect(imp.find('[data-testid="swl-drag-hint"]').text()).toBe(t('swl.import.dragHint'));

    // Middle click (auxclick button 1) is prevented; right-click (contextmenu & button 2) is kept
    const midEv = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true });
    bm.element.dispatchEvent(midEv);
    await flushPromises();
    expect(midEv.defaultPrevented).toBe(true);

    const ctxEv = new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
    bm.element.dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(false);

    const rightAuxEv = new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true });
    bm.element.dispatchEvent(rightAuxEv);
    expect(rightAuxEv.defaultPrevented).toBe(false);

    // Enter also prevents navigation
    const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    bm.element.dispatchEvent(enterEv);
    await flushPromises();
    expect(enterEv.defaultPrevented).toBe(true);
    expect(assignSpy).not.toHaveBeenCalled();

    // "Chép đoạn mã" copies buildBookmarkCode
    await imp.find('[data-testid="swl-copy-code"]').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(buildBookmarkCode({
      token: tok,
      texts: { noKeyboard: t('swl.bm.noKeyboard'), noList: t('swl.bm.noList') },
    }));
  });

  it('desktop variant hides bookmark/maker links, opens https://everdriver.novaseele.com/#/switch-list via opener, and keeps paste', async () => {
    desktopFlag.value = true;
    const imp = keep(mount(SwitchListImport, { attachTo: document.body }));

    expect(imp.find('[data-testid="swl-bookmark"]').exists()).toBe(false);
    expect(imp.find('[data-testid="swl-open-maker"]').exists()).toBe(false);
    expect(imp.find('[data-testid="swl-copy-code"]').exists()).toBe(false);
    expect(imp.find('[data-testid="swl-paste-open"]').exists()).toBe(true);

    const openBtn = imp.find('[data-testid="swl-open-browser"]');
    expect(openBtn.text()).toBe(t('swl.import.openBrowser'));
    await openBtn.trigger('click');
    await flushPromises();

    expect(openerMock.openUrl).toHaveBeenCalledTimes(1);
    expect(openerMock.openUrl).toHaveBeenCalledWith(SWITCH_LIST_WEB_URL);
    expect(SWITCH_LIST_WEB_URL).toBe('https://everdriver.novaseele.com/#/switch-list');
  });
});

describe('SWL-3C stored list on generic board: picker, live updates, key names, row states, search, removal & 0 HID', () => {
  it('updates picker and SwitchTab key names at once via subscribeSwitchLists, prefers list name over shared, groups as in file, marks outside/fixedList & differsFromShared, searches, and removes after confirm', async () => {
    const { device, mock, perf } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();

    // Put UR Ice exact triple (12432, 3310, 20500) on all keys: initially resolves to shared "UR Ice HE-Ex"
    const nextVals = { ...perf.values };
    for (const k of device.keys) {
      nextVals[k.id] = { ...nextVals[k.id], axisV2Id: UR_ICE.id, axisRangeMax: UR_ICE.rangeMax, axisCoefficient: UR_ICE.coefficient };
    }
    perf.values = nextVals;
    await flushPromises();

    const ex = spyExchange(mock);
    const tabW = keep(mount(SwitchTab, { global: { plugins: [activePinia, makeRouter()] }, attachTo: document.body }));
    await flushPromises();

    expect(tabW.find('.swp__name').text()).toBe('UR Ice HE-Ex');
    expect(tabW.find('[data-testid="switch-list-empty"]').exists()).toBe(true);
    expect(tabW.find('[data-testid="switch-list-import"]').exists()).toBe(true);

    // Import a list for this board:
    // - row 0: exact UR Ice triple with board's OWN name ("Board Own Ice") -> must win over shared!
    // - row 1: known shared id 12464 with DIFFERENT numbers -> marked "khác danh mục chung"
    // - row 2: out-of-bounds range (900 µm) -> greyed with "ngoài khoảng ứng dụng ghi được"
    const swl = useSwitchListStore();
    swl.paste(makeListJson({
      board,
      kind: 'v2',
      rows: [
        [UR_ICE.id, UR_ICE.rangeMax, UR_ICE.coefficient, 'Board Own Ice', 'TTC', '#88c0d0'],
        [12464, 3450, 21000, 'Modified Wukong', 'GATERON', '#d08770'],
        [19000, 900, 20000, 'Too Short Switch', 'GATERON', '#bf616a'],
      ],
    }));
    await flushPromises();

    // Key name in SwitchTab updated AT ONCE to the list's own name (before shared list!)
    expect(tabW.find('.swp__name').text()).toBe('Board Own Ice');
    // SwitchListEmpty is gone, single SwitchListResult is shown in SwitchCard
    expect(tabW.find('[data-testid="switch-list-empty"]').exists()).toBe(false);
    expect(document.body.querySelectorAll('[data-testid="switch-list-result"]')).toHaveLength(1);

    // Click the switch group row to select keys, then open SwitchPicker -> SwitchCard hides its result, Picker shows it ONCE (never twice on one screen!)
    await tabW.find('.swp__row').trigger('click');
    await flushPromises();
    const browseBtn = tabW.findAll('.swc__foot button')[0];
    await browseBtn.trigger('click');
    await flushPromises();
    expect(document.body.querySelectorAll('[data-testid="switch-list-result"]')).toHaveLength(1);

    // Tab "Của phím này" shows count 3 and is selected
    const ownTab = document.body.querySelector<HTMLElement>('[role="tab"][data-id="own"]')!;
    expect(ownTab.getAttribute('aria-selected')).toBe('true');
    expect(ownTab.querySelector('.tabs__n')?.textContent).toBe('3');

    // Groups preserve file order: TTC first, Gateron second
    const subTabs = [...document.body.querySelectorAll<HTMLElement>('.swp__subtabs [role="tab"]')];
    expect(subTabs.map((x) => x.dataset.id)).toEqual(['TTC', 'GATERON']);
    expect(document.body.querySelector('[data-swl-id="12432"] .sw-opt__name')?.textContent).toBe('Board Own Ice');

    // Switch to GATERON sub-tab -> check differsFromShared and outside rows
    subTabs[1].click();
    await flushPromises();
    const diffTile = document.body.querySelector<HTMLElement>('[data-swl-id="12464"]')!;
    expect(diffTile.querySelector('[data-testid="swl-differs-tag"]')?.textContent?.trim()).toBe(t('swl.rowDiffers'));
    expect(diffTile.getAttribute('aria-disabled')).toBeNull();

    const outsideTile = document.body.querySelector<HTMLElement>('[data-swl-id="19000"]')!;
    expect(outsideTile.getAttribute('aria-disabled')).toBe('true');
    expect(outsideTile.getAttribute('tabindex')).toBe('-1');
    expect(outsideTile.querySelector('[data-testid="swl-outside-note"]')?.textContent?.trim()).toBe(t('swl.rowOutside'));

    // Clicking selectable imported tile shows summary, Apply stays disabled (0 HID)
    diffTile.click();
    await flushPromises();
    expect(document.body.querySelector('.swp__sum')?.textContent).toContain('Modified Wukong');
    const applyBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.dlg__foot button')]
      .find((b) => b.textContent?.trim() === t('sw.applyBare'))!;
    expect(applyBtn.disabled).toBe(true);

    // Shared search finds imported row by name
    const search = document.body.querySelector<HTMLInputElement>('.csw-search__in')!;
    search.value = 'Board Own Ice';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    expect(document.body.querySelector('.csw-radios [data-swl-id="12432"] .sw-opt__name')?.textContent).toBe('Board Own Ice');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();

    // "Xoá danh sách này" asks first; Cancel keeps it; Confirm removes it and reverts picker & key name at once
    const removeBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="swl-remove-btn"]')!;
    expect(removeBtn.textContent?.trim()).toBe(t('swl.removeList'));
    removeBtn.click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid="swl-remove-confirm"]')).not.toBeNull();
    expect(getSwitchList(board)).not.toBeNull();

    // Cancel keeps the list
    document.body.querySelector<HTMLButtonElement>('[data-testid="swl-remove-cancel"]')!.click();
    await flushPromises();
    expect(getSwitchList(board)).not.toBeNull();

    // Confirm removes the list
    document.body.querySelector<HTMLButtonElement>('[data-testid="swl-remove-btn"]')!.click();
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid="swl-remove-confirm-btn"]')!.click();
    await flushPromises();

    expect(getSwitchList(board)).toBeNull();
    expect(localStorage.getItem(switchListKey(board))).toBeNull();
    // Picker immediately shows SwitchListEmpty, key name reverts to shared "UR Ice HE-Ex", 0 HID sent
    expect(document.body.querySelector('[role="dialog"] [data-testid="switch-list-empty"]')).not.toBeNull();
    expect(tabW.find('.swp__name').text()).toBe('UR Ice HE-Ex');

    await useSyncStore().flush();
    await flushPromises();
    expect(ex).not.toHaveBeenCalled();
  });

  it('fixedList (v1) rows are all greyed with "ngoài khoảng ứng dụng ghi được"', async () => {
    const { device } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    saveSwitchList(board, {
      from: 'hub.xsyd.top',
      kind: 'v1',
      rows: [{ id: 12432, rangeUm: 3310, coefficient: 20500, name: 'Fixed Switch', group: 'GATERON', color: '#ffffff' }],
    });

    const cardW = keep(mount(SwitchCard, {
      props: { ids: [device.keys[0].id] },
      global: { plugins: [makeRouter()] },
      attachTo: document.body,
    }));
    await flushPromises();

    await cardW.findAll('.swc__foot button')[0].trigger('click');
    await flushPromises();
    const tile = document.body.querySelector<HTMLElement>('[data-swl-id="12432"]')!;
    expect(tile.getAttribute('aria-disabled')).toBe('true');
    expect(tile.querySelector('[data-testid="swl-outside-note"]')?.textContent?.trim()).toBe(t('swl.rowOutside'));
  });

  it('A7: keySwitch matches imported row against raw triple first (old id 2128), then renewed triple (18560)', async () => {
    const { device, perf } = await setupGeneric();
    const board = device.info!.boardIdHex.toLowerCase();
    const k0 = device.keys[0].id;
    perf.values = {
      ...perf.values,
      [k0]: { ...perf.values[k0], axisV2Id: 2128, axisRangeMax: 3600, axisCoefficient: 20224 },
    };

    // Maker's list still carries the old id 2128 -> raw triple matches it directly
    saveSwitchList(board, {
      from: 'hub.xsyd.top',
      kind: 'v2',
      rows: [{ id: 2128, rangeUm: 3600, coefficient: 20224, name: 'Old Starry 2128', group: 'HUANO', color: '#ffffff' }],
    });
    const rawMatch = perf.keySwitch(k0);
    expect(rawMatch?.kind).toBe('imported');
    expect(rawMatch?.kind === 'imported' && rawMatch.row.name).toBe('Old Starry 2128');

    // Maker's list carries the renewed id 18560 -> falls back to renewed triple
    saveSwitchList(board, {
      from: 'hub.xsyd.top',
      kind: 'v2',
      rows: [{ id: 18560, rangeUm: 3600, coefficient: 20224, name: 'New Starry 18560', group: 'HUANO', color: '#ffffff' }],
    });
    const renewedMatch = perf.keySwitch(k0);
    expect(renewedMatch?.kind).toBe('imported');
    expect(renewedMatch?.kind === 'imported' && renewedMatch.row.name).toBe('New Starry 18560');
  });
});

describe('SWL-3C route #/switch-list & ConnectScreen without keyboard', () => {
  it('route #/switch-list is lazy, not in sidebar NAV, renders without a connected keyboard, and shows "Chép danh sách"', async () => {
    const rec = routes.find((r) => r.path === '/switch-list');
    expect(rec).toBeDefined();
    expect(typeof rec!.component).toBe('function'); // lazy
    expect(rec!.meta?.title).toBe('page.switchList');
    expect(NAV.flatMap((g) => g.items).some((it) => it.path === '/switch-list')).toBe(false);

    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });

    const router = makeRouter();
    await router.push('/switch-list');
    await router.isReady();

    // App lets /switch-list through when disconnected (does not render ConnectScreen)
    const appW = keep(mount(App, {
      global: { plugins: [router], stubs: { Sidebar: true, Wallpaper: true, transition: false } },
      attachTo: document.body,
    }));
    await flushPromises();
    await nextTick();

    expect(appW.find('[data-testid="switch-list-page"]').exists()).toBe(true);
    expect(appW.find('[data-testid="switch-list-import"]').exists()).toBe(true);
    expect(appW.find('[data-test="connect-switch-list"]').exists()).toBe(false);

    // Paste a list -> shows result + "Chép danh sách" button which copies token-free serializeForCopy
    const swl = useSwitchListStore();
    const tok = getSwitchListToken();
    swl.paste(makeListJson({ board: OTHER_BOARD, token: tok }));
    await flushPromises();

    expect(document.body.querySelectorAll('[data-testid="switch-list-result"]')).toHaveLength(1);
    const copyBtn = appW.find('[data-testid="swl-copy-list-btn"]');
    expect(copyBtn.exists()).toBe(true);
    expect(copyBtn.text()).toBe(t('swl.res.copyList'));
    await copyBtn.trigger('click');
    await flushPromises();

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0];
    expect(copied).not.toContain(tok);
    expect(copied).toBe(serializeForCopy((swl.result as { parsed: Parameters<typeof serializeForCopy>[0] }).parsed));
  });

  it('ConnectScreen shows link under KeyboardInfoBlock and shows SwitchListResult when disconnected', async () => {
    const router = makeRouter();
    await router.push('/overview');
    await router.isReady();

    const w = keep(mount(ConnectScreen, {
      global: { plugins: [router], stubs: { transition: true } },
      attachTo: document.body,
    }));
    await flushPromises();

    const link = w.find('[data-test="connect-switch-list"]');
    expect(link.exists()).toBe(true);
    expect(link.attributes('href')).toBe('#/switch-list');
    expect(link.text()).toBe(t('swl.connectLink'));

    // Link appears after KeyboardInfoBlock in DOM order
    const kbi = w.find('[data-test="kbi-block"]');
    if (kbi.exists()) {
      expect(kbi.element.compareDocumentPosition(link.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    // Result shows on ConnectScreen when no keyboard is connected
    const swl = useSwitchListStore();
    swl.paste(makeListJson({ board: OTHER_BOARD }));
    await flushPromises();
    expect(w.find('[data-testid="switch-list-result"]').exists()).toBe(true);
    expect(w.find('[data-testid="switch-list-result"]').text()).toContain(
      t('swl.res.used', { n: 2, name: OTHER_BOARD.toUpperCase() }),
    );
  });

  it('SwitchListPage does not show import block when AE64 Max is connected', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const w = keep(mount(SwitchListPage, {
      global: { plugins: [makeRouter()] },
      attachTo: document.body,
    }));
    await flushPromises();
    expect(w.find('[data-testid="switch-list-import"]').exists()).toBe(false);
    expect(w.text()).toContain(t('swl.res.ae64', { name: 'AE64 Max' }));
  });
});

describe('SWL-3C i18n: all keys exist and are non-empty in vi, en, zh, and every new swl.* key is used', () => {
  const NEW_KEYS = [
    'page.switchList',
    'swl.bm.noKeyboard',
    'swl.bm.noList',
    'swl.import.sendNote',
    'swl.import.step1',
    'swl.import.bookmark',
    'swl.import.dragHint',
    'swl.import.step2',
    'swl.import.openMaker',
    'swl.import.openBackup',
    'swl.import.step3',
    'swl.import.copyCode',
    'swl.import.codeCopied',
    'swl.import.paste',
    'swl.import.desktopHint',
    'swl.import.openBrowser',
    'swl.import.openBrowserFailed',
    'swl.paste.title',
    'swl.paste.intro',
    'swl.paste.connectedNote',
    'swl.paste.label',
    'swl.paste.placeholder',
    'swl.paste.pickFile',
    'swl.paste.submit',
    'swl.confirm.foreignTitle',
    'swl.confirm.foreignBody',
    'swl.confirm.noBoardTitle',
    'swl.confirm.noBoardBody',
    'swl.confirm.board',
    'swl.confirm.count',
    'swl.confirm.shapeKind',
    'swl.confirm.from',
    'swl.confirm.use',
    'swl.confirm.discard',
    'swl.res.used',
    'swl.res.sending',
    'swl.res.sent',
    'swl.res.notSent',
    'swl.res.unreadable',
    'swl.res.ae64',
    'swl.res.saveFailed',
    'swl.res.noBoard',
    'swl.res.otherBoard',
    'swl.res.share',
    'swl.res.sendingBtn',
    'swl.res.sentBadge',
    'swl.res.retry',
    'swl.res.saveFile',
    'swl.res.copyList',
    'swl.res.copiedList',
    'swl.res.close',
    'swl.rowOutside',
    'swl.rowDiffers',
    'swl.removeList',
    'swl.removeTitle',
    'swl.removeBody',
    'swl.removed',
    'swl.connectLink',
    'swl.pageBack',
    'swl.pageSub',
  ] as const;

  it('defines every key in vi, en, and zh with non-empty strings and no Vietnamese leaks in en/zh', () => {
    const VI_CHAR = /[ăâđêôơưĂÂĐÊÔƠƯàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/;
    for (const k of NEW_KEYS) {
      expect(viDict[k], `vi ${k}`).toBeTruthy();
      expect(enDict[k], `en ${k}`).toBeTruthy();
      expect(zhDict[k], `zh ${k}`).toBeTruthy();
      expect(enDict[k], `en vi-leak ${k}`).not.toMatch(VI_CHAR);
      expect(zhDict[k], `zh vi-leak ${k}`).not.toMatch(VI_CHAR);
      expect(zhDict[k], `zh polite 您 ${k}`).not.toContain('您');
    }
  });

  it('every new key is referenced in src/ (no unused i18n keys)', () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === 'i18n' ? [] : walk(p);
        return /\.(ts|vue)$/.test(e.name) ? [p] : [];
      });
    const srcCorpus = walk(path.resolve('src')).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    for (const k of NEW_KEYS) {
      expect(srcCorpus, `unused key ${k}`).toContain(`'${k}'`);
    }
  });

  it('never displays or logs the bookmark token in SwitchListImport / SwitchListResult DOM', async () => {
    const tok = getSwitchListToken();
    const swl = useSwitchListStore();
    const imp = keep(mount(SwitchListImport, { attachTo: document.body }));
    const res = keep(mount(SwitchListResult, { props: { showCopy: true }, attachTo: document.body }));
    swl.paste(makeListJson({ board: OTHER_BOARD, token: tok }));
    await flushPromises();

    expect(res.html()).not.toContain(tok);
    expect(imp.text()).not.toContain(tok);
    expect(localStorage.getItem(SWL_TOKEN_KEY)).toBe(tok);
  });
});
