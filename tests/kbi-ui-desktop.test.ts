// Desktop UI tests for KBI ("Get keyboard info") on ConnectScreen (DESIGN §5 D1-D4; CONTRACT §3, §6 C-5).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, KeepAlive, nextTick, ref } from 'vue';
import { desktopShell } from '../src/data/desktopClose';
import { GITHUB_KEYBOARD_INFO_ISSUE_URL } from '../src/data/keyboardExport';
import { locale, setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import * as saveMod from '../src/kbi/save';
import type { KbiReport } from '../src/kbi/types';
import { useDeviceStore } from '../src/stores/device';
import { useSettingsStore } from '../src/stores/settings';
import { installFakeWebHid, installFakeWebUsb } from './kbi-fakes';

vi.mock('../src/update/desktop', () => ({ DESKTOP: true }));

import ConnectScreen from '../src/components/shell/ConnectScreen.vue';

let wrappers: VueWrapper[] = [];
let restores: (() => void)[] = [];
const initialLocale = locale.value;

function keep<T extends VueWrapper>(w: T): T {
  wrappers.push(w);
  return w;
}

function setVisibility(state: DocumentVisibilityState): () => void {
  const desc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  return () => {
    if (desc) Object.defineProperty(document, 'visibilityState', desc);
    else delete (document as unknown as { visibilityState?: unknown }).visibilityState;
  };
}

function mockInvoke(fn: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>): ReturnType<typeof vi.fn> {
  const invoke = vi.fn(fn);
  vi.spyOn(desktopShell, 'get').mockReturnValue({ invoke });
  return invoke;
}

function mockResponse(status: number, body: string): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: vi.fn(async () => body),
  } as unknown as Response;
}

const SAMPLE_READ = {
  device: {
    vendorId: 0x1ca6,
    productId: 0x300d,
    maker: 'Everglide',
    product: 'AE64 Max',
    deviceVersion: '1.2.3',
    usbVersion: null,
  },
  interfaces: [
    { number: 0, class: 3, subclass: 1, protocol: 1 },
    { number: 1, class: 3, subclass: 0, protocol: 0 },
  ],
  collections: [
    {
      usagePage: 0xffb0,
      usage: 0x01,
      inputs: [{ id: 0, bytes: 64 }],
      outputs: [{ id: 0, bytes: 64 }],
      features: [],
    },
  ],
};

function q<T extends HTMLElement = HTMLElement>(sel: string): T {
  const el = document.body.querySelector<T>(sel);
  if (!el) throw new Error(`Element not found: ${sel}`);
  return el;
}

beforeEach(() => {
  setActivePinia(createPinia());
  setLocale('vi');
  restores.push(setVisibility('visible'));
  vi.spyOn(saveMod, 'saveFile').mockImplementation(() => undefined);
});

afterEach(() => {
  while (wrappers.length > 0) wrappers.pop()!.unmount();
  while (restores.length > 0) restores.pop()!();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLocale(initialLocale);
});

describe('KBI Desktop UI — polling, empty/single/multi list, readKeyboard & dialog', () => {
  it('saving and sending both fail: no GitHub address while there is no file, it appears after a retry that saves (G-6)', async () => {
    mockInvoke(async (cmd) => {
      if (cmd === 'kbi_list') return [{ id: 'k1', vendorId: 0x1ca6, productId: 0x300d, name: 'AE64 Max' }];
      return cmd === 'kbi_read' ? SAMPLE_READ : null;
    });
    const saveSpy = vi.spyOn(saveMod, 'saveFile').mockImplementationOnce(() => { throw new Error('disk full'); });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => mockResponse(502, ''));

    const w = keep(mount(ConnectScreen, { attachTo: document.body, global: { stubs: { transition: true } } }));
    await flushPromises();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    q('[data-test="kbi-send"]').click();
    await flushPromises();
    expect(q('[data-test="kbi-send-error"]').textContent).toContain(t('kbi.send.failedUnsaved'));
    expect(q('[data-test="kbi-save-error"]').textContent).toBe(t('kbi.err.saveFailed'));
    expect(document.body.querySelector('[data-test="kbi-issue-address"]')).toBeNull();

    q('[data-test="kbi-retry-send"]').click();
    await flushPromises();
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(q('[data-test="kbi-send-error"]').textContent).toContain(t('kbi.send.failedSaved'));
    expect(q<HTMLInputElement>('[data-test="kbi-issue-address"]').value).toBe(GITHUB_KEYBOARD_INFO_ISSUE_URL);
  });

  it('never touches WebUSB or WebHID on desktop', async () => {
    const usbGet = vi.fn(async () => []);
    const usbReq = vi.fn();
    const hidGet = vi.fn(async () => []);
    const hidReq = vi.fn();
    restores.push(installFakeWebUsb({ getDevices: usbGet, requestDevice: usbReq }));
    restores.push(installFakeWebHid({ getDevices: hidGet, requestDevice: hidReq }));

    mockInvoke(async (cmd) => (cmd === 'kbi_list' ? [] : null));

    keep(mount(ConnectScreen, { attachTo: document.body }));
    await flushPromises();

    expect(usbGet).not.toHaveBeenCalled();
    expect(usbReq).not.toHaveBeenCalled();
    expect(hidGet).not.toHaveBeenCalled();
    expect(hidReq).not.toHaveBeenCalled();
  });

  it('polls listKeyboards on mount and every 2 s while visible, never overlaps, stops when hidden/unmounted/deactivated, treats errors as empty', async () => {
    vi.useFakeTimers();

    let pendingResolve: ((v: unknown) => void) | null = null;
    let call = 0;
    const invoke = mockInvoke(async (cmd) => {
      if (cmd !== 'kbi_list') return null;
      call += 1;
      if (call === 1) return [];
      if (call === 2) {
        return new Promise((res) => { pendingResolve = res; });
      }
      if (call === 3) throw new Error('temporary ipc error');
      return [{ id: 'k1', vendorId: 0x1ca6, productId: 0x300d, name: 'AE64 Max' }];
    });

    const w = keep(mount(ConnectScreen, { attachTo: document.body }));
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect((w.find('[data-test="kbi-button"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(w.find('[data-test="kbi-plug-note"]').text()).toBe(t('kbi.desktop.plugUsb'));

    // At 2 s: starts call 2 (pending)
    await vi.advanceTimersByTimeAsync(2000);
    expect(invoke).toHaveBeenCalledTimes(2);

    // At 4 s and 6 s while call 2 is still in flight: NEVER two calls at once.
    await vi.advanceTimersByTimeAsync(4000);
    expect(invoke).toHaveBeenCalledTimes(2);

    // Resolve call 2 with one keyboard -> button lights up
    pendingResolve!([{ id: 'k1', vendorId: 0x1ca6, productId: 0x300d, name: 'AE64 Max' }]);
    await flushPromises();
    expect((w.find('[data-test="kbi-button"]').element as HTMLButtonElement).disabled).toBe(false);
    expect(w.find('[data-test="kbi-plug-note"]').exists()).toBe(false);

    // Next tick: call 3 throws -> counts as empty list, button disables again
    await vi.advanceTimersByTimeAsync(2000);
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect((w.find('[data-test="kbi-button"]').element as HTMLButtonElement).disabled).toBe(true);

    // Hide document -> stops polling completely
    restores.push(setVisibility('hidden'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invoke).toHaveBeenCalledTimes(3);

    // Visible again -> resumes immediately (call 4)
    restores.push(setVisibility('visible'));
    document.dispatchEvent(new Event('visibilitychange'));
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(4);
    expect((w.find('[data-test="kbi-button"]').element as HTMLButtonElement).disabled).toBe(false);

    // Unmount -> stops polling
    w.unmount();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('stops polling on KeepAlive deactivation and resumes on activation', async () => {
    vi.useFakeTimers();
    const invoke = mockInvoke(async () => []);
    const show = ref(true);
    const Host = defineComponent({
      components: { ConnectScreen, KeepAlive },
      setup: () => ({ show }),
      template: '<KeepAlive><ConnectScreen v-if="show" /></KeepAlive>',
    });

    keep(mount(Host, { attachTo: document.body }));
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(1);

    show.value = false;
    await nextTick();
    await vi.advanceTimersByTimeAsync(6000);
    expect(invoke).toHaveBeenCalledTimes(1);

    show.value = true;
    await nextTick();
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('single keyboard: click reads immediately, ignores second click while reading, opens dialog without channel step (hid full) and shows selectable URL on send failure', async () => {
    let resolveRead!: (v: unknown) => void;
    const invoke = mockInvoke(async (cmd) => {
      if (cmd === 'kbi_list') return [{ id: 'k1', vendorId: 0x1ca6, productId: 0x300d, name: 'AE64 Max' }];
      if (cmd === 'kbi_read') return new Promise((res) => { resolveRead = res; });
      return null;
    });

    const saveSpy = vi.spyOn(saveMod, 'saveFile').mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockResponse(503, '{"ok":false,"error":"full"}'))
      .mockResolvedValueOnce(mockResponse(200, JSON.stringify({ ok: true, verdict: 'platform', known: false })));

    const w = keep(mount(ConnectScreen, { attachTo: document.body, global: { stubs: { transition: true } } }));
    await flushPromises();

    const btn = w.find('[data-test="kbi-button"]');
    (btn.element as HTMLButtonElement).focus();
    await btn.trigger('click');
    await nextTick();

    // Loading state on button and second click does nothing
    expect(btn.attributes('aria-busy')).toBe('true');
    await btn.trigger('click');
    const readCalls = invoke.mock.calls.filter(([cmd]) => cmd === 'kbi_read');
    expect(readCalls).toHaveLength(1);
    expect(readCalls[0][1]).toEqual({ id: 'k1' });

    resolveRead(SAMPLE_READ);
    await flushPromises();
    await nextTick();

    // Dialog open, NO channel step, pre-send verdict shown from collections; sending is the one main button
    expect([...document.body.querySelectorAll<HTMLElement>('[role="dialog"] footer button')].map((b) => b.dataset.test)).toEqual(['kbi-close', 'kbi-send']);
    expect([...document.body.querySelectorAll<HTMLElement>('[role="dialog"] .btn--primary')].map((b) => b.dataset.test)).toEqual(['kbi-send']);
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.querySelector('[data-test="kbi-channels-section"]')).toBeNull();
    expect(q('[data-test="kbi-verdict"]').textContent).toBe(t('kbi.verdict.platform'));

    // Send & download -> fails 503 -> desktop shows selectable address (NOT an <a> link)
    q('[data-test="kbi-send"]').click();
    await flushPromises();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string) as KbiReport;
    expect(sent.source).toBe('desktop');
    expect(sent.hid).toBe('full');
    expect(sent.collections).toHaveLength(1);

    expect(document.body.querySelector('[data-test="kbi-issue-link"]')).toBeNull();
    const addr = q<HTMLInputElement>('[data-test="kbi-issue-address"]');
    expect(addr.readOnly).toBe(true);
    expect(addr.value).toBe(GITHUB_KEYBOARD_INFO_ISSUE_URL);

    // Retry succeeds -> only Close button remains
    q('[data-test="kbi-retry-send"]').click();
    await flushPromises();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(q('[data-test="kbi-send-result"]')).not.toBeNull();

    // Closing dialog returns focus to opener button
    q('[data-test="kbi-close"]').click();
    await flushPromises();
    expect(document.activeElement).toBe(btn.element);
  });

  it('several keyboards: shows keyboard-usable list with mouse/receiver last, and polling same entries keeps DOM nodes and focus', async () => {
    vi.useFakeTimers();
    const entries = [
      { id: 'k2', vendorId: 0x373b, productId: 0x11fe, name: '2.4G Mouse Receiver' },
      { id: 'k1', vendorId: 0x1ca6, productId: 0x300d, name: 'AE64 Max' },
    ];
    mockInvoke(async (cmd) => {
      if (cmd === 'kbi_list') return entries.map((e) => ({ ...e }));
      if (cmd === 'kbi_read') return SAMPLE_READ;
      return null;
    });

    const w = keep(mount(ConnectScreen, { attachTo: document.body, global: { stubs: { transition: true } } }));
    await flushPromises();

    // Clicking button opens the small list (not reading yet)
    await w.find('[data-test="kbi-button"]').trigger('click');
    await nextTick();
    const list = w.find('[data-test="kbi-desktop-list"]');
    expect(list.exists()).toBe(true);
    const items = list.findAll('button');
    expect(items).toHaveLength(2);
    // Sorted: AE64 Max first, Mouse Receiver last
    expect(items[0].text()).toContain('AE64 Max');
    expect(items[0].text()).toContain('1CA6:300D');
    expect(items[1].text()).toContain('2.4G Mouse Receiver');
    expect(items[1].text()).toContain('373B:11FE');

    // Focus first item and use ArrowDown to move to second item
    const firstEl = items[0].element as HTMLButtonElement;
    const secondEl = items[1].element as HTMLButtonElement;
    firstEl.focus();
    list.trigger('keydown', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(secondEl);

    // Advance 2 s so polling runs again with the exact same entries: DOM node & focus MUST NOT be lost!
    await vi.advanceTimersByTimeAsync(2000);
    await flushPromises();
    const itemsAfter = w.find('[data-test="kbi-desktop-list"]').findAll('button');
    expect(itemsAfter[1].element).toBe(secondEl);
    expect(document.activeElement).toBe(secondEl);

    // Click first item -> reads k1 and opens dialog
    await itemsAfter[0].trigger('click');
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it.each([
    ['unplugged', 'kbi.err.unplugged'],
    ['unknown-device', 'kbi.err.unplugged'],
    ['failed', 'kbi.err.readFailed'],
    ['busy', 'kbi.err.readFailed'],
  ] as const)('maps readKeyboard error %s to the required Vietnamese alert sentence', async (errCode, expectedKey) => {
    mockInvoke(async (cmd) => {
      if (cmd === 'kbi_list') return [{ id: 'k1', vendorId: 0x1ca6, productId: 0x300d, name: 'AE64 Max' }];
      if (cmd === 'kbi_read') throw errCode;
      return null;
    });

    const w = keep(mount(ConnectScreen, { attachTo: document.body }));
    await flushPromises();

    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    const err = w.find('[data-test="kbi-inline-error"]');
    expect(err.exists()).toBe(true);
    expect(err.attributes('role')).toBe('alert');
    expect(err.text()).toContain(t(expectedKey));
  });

  it('respects device connecting and usbRestarting disabled conditions on desktop', async () => {
    mockInvoke(async () => [{ id: 'k1', vendorId: 0x1ca6, productId: 0x300d, name: 'AE64 Max' }]);
    const w = keep(mount(ConnectScreen, { attachTo: document.body }));
    await flushPromises();

    const device = useDeviceStore();
    const settings = useSettingsStore();
    const btn = w.find('[data-test="kbi-button"]').element as HTMLButtonElement;
    expect(btn.disabled).toBe(false);

    device.status = 'connecting';
    await nextTick();
    expect(btn.disabled).toBe(true);

    device.status = 'idle';
    settings.pollingState = 'reconnecting';
    await nextTick();
    expect(btn.disabled).toBe(true);
  });
});
