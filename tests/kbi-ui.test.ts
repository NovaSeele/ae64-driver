// Web UI tests for KBI ("Get keyboard info") on ConnectScreen (DESIGN §4, §7, §8; CONTRACT §3).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import ConnectScreen from '../src/components/shell/ConnectScreen.vue';
import { GITHUB_KEYBOARD_INFO_ISSUE_URL } from '../src/data/keyboardExport';
import { locale, setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import * as saveMod from '../src/kbi/save';
import type { KbiReport } from '../src/kbi/types';
import { useDeviceStore } from '../src/stores/device';
import { useSettingsStore } from '../src/stores/settings';
import {
  FAKE_CONTAINER_MARKER,
  FAKE_PATH_MARKER,
  FAKE_PRESETS,
  FAKE_SERIAL_MARKER,
  installFakeWebHid,
  installFakeWebUsb,
  makeFakeHidDevice,
  makeFakeUsbDevice,
  type FakeHidDevice,
  type FakeUsbDevice,
  type FakeWebHidApi,
  type FakeWebUsbApi,
} from './kbi-fakes';

let restores: (() => void)[] = [];
let wrappers: VueWrapper[] = [];
const initialLocale = locale.value;

function keep<T extends VueWrapper>(w: T): T {
  wrappers.push(w);
  return w;
}

function register(restore: () => void): void {
  restores.push(restore);
}

function mockResponse(status: number, body: string): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: vi.fn(async () => body),
  } as unknown as Response;
}

function setupUsbHid(opts: {
  usb?: FakeUsbDevice;
  hidDevices?: FakeHidDevice[];
  preGrantedHid?: FakeHidDevice[];
}): { usbApi: FakeWebUsbApi; hidApi: FakeWebHidApi } {
  const usbApi: FakeWebUsbApi = {
    getDevices: vi.fn(async () => []),
    requestDevice: vi.fn(async () => {
      if (!opts.usb) throw new DOMException('Cancelled', 'NotFoundError');
      return opts.usb;
    }),
  };
  const hidApi: FakeWebHidApi = {
    getDevices: vi.fn(async () => opts.preGrantedHid ?? []),
    requestDevice: vi.fn(async () => opts.hidDevices ?? []),
  };
  register(installFakeWebUsb(usbApi));
  register(installFakeWebHid(hidApi));
  return { usbApi, hidApi };
}

async function mountConnect(): Promise<VueWrapper> {
  const w = keep(mount(ConnectScreen, {
    attachTo: document.body,
    global: { stubs: { transition: true } },
  }));
  await flushPromises();
  await nextTick();
  return w;
}

function dialogPanel(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[role="dialog"]');
}

function q<T extends HTMLElement = HTMLElement>(sel: string): T {
  const el = document.body.querySelector<T>(sel);
  if (!el) throw new Error(`Element not found: ${sel}`);
  return el;
}

/** The buttons of the dialog's footer; a primary one is marked with "*". */
function footer(): string[] {
  return [...dialogPanel()!.querySelectorAll<HTMLElement>('footer button')]
    .map((b) => (b.classList.contains('btn--primary') ? '*' : '') + b.dataset.test);
}

beforeEach(() => {
  setActivePinia(createPinia());
  setLocale('vi');
  vi.spyOn(saveMod, 'saveFile').mockImplementation(() => undefined);
  // A desktop Chrome has WebHID too; without it the block shows the "use Chrome or Edge" line.
  register(installFakeWebHid({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => []) }));
});

afterEach(() => {
  while (wrappers.length > 0) wrappers.pop()!.unmount();
  while (restores.length > 0) restores.pop()!();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLocale(initialLocale);
});

describe('KBI Web UI — ConnectScreen block', () => {
  it('Android Chrome (WebUSB without WebHID): no button, the line instead', async () => {
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn() }));
    register(installFakeWebHid(undefined));
    const w = await mountConnect();
    expect(w.find('[data-test="kbi-button"]').exists()).toBe(false);
    expect(w.find('[data-test="kbi-unsupported"]').exists()).toBe(true);
  });

  it('sent while the channel dialog is still open: the report says skipped and the late answer changes nothing', async () => {
    const usb = makeFakeUsbDevice({ vendorId: 0x1234, productId: 1 });
    const { hidApi } = setupUsbHid({ usb });
    let settle!: (d: FakeHidDevice[]) => void;
    hidApi.requestDevice = vi.fn(() => new Promise<FakeHidDevice[]>((r) => { settle = r; }));
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => mockResponse(200, JSON.stringify({ ok: true, verdict: 'unknown', known: false })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const w = await mountConnect();
      await w.find('[data-test="kbi-button"]').trigger('click');
      await flushPromises();
      q('[data-test="kbi-read-channels"]').click();
      await flushPromises();
      q('[data-test="kbi-skip-send"]').click();
      await flushPromises();
      settle([]);
      await flushPromises();
      expect((JSON.parse(String(fetchMock.mock.calls[0][1].body)) as KbiReport).hid).toBe('skipped');
      expect(document.body.querySelector('[data-test="kbi-read-channels"]')).toBeNull();
      expect(document.body.querySelector('[data-test="kbi-f2-box"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['a list', 'an error'])('a channel answer (%s) after a failed send changes neither the verdict nor the report', async (kind) => {
    const preset = FAKE_PRESETS.heBoard();
    const { hidApi } = setupUsbHid({ usb: preset.usb });
    let settle!: () => void;
    hidApi.requestDevice = vi.fn(() => new Promise<FakeHidDevice[]>((res, rej) => {
      settle = () => (kind === 'a list' ? res(preset.hidDevices) : rej(new Error('late')));
    }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => mockResponse(502, ''));
    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    q('[data-test="kbi-skip-send"]').click();
    await flushPromises();
    const before = dialogPanel()!.textContent;
    settle();
    await flushPromises();
    expect(document.body.querySelector('[data-test="kbi-verdict"]')).toBeNull();
    expect(dialogPanel()!.textContent).toBe(before);
    q('[data-test="kbi-retry-send"]').click();
    await flushPromises();
    expect((JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)) as KbiReport).hid).toBe('skipped');
  });

  it('shows nothing while usbUsable() is pending, then shows unsupported line and no button when navigator.usb is missing', async () => {
    register(installFakeWebUsb(undefined));
    const w = keep(mount(ConnectScreen, { attachTo: document.body }));
    // Before usbUsable() resolves, nothing jumps into view.
    expect(w.find('[data-test="kbi-block"]').exists()).toBe(false);
    await flushPromises();
    expect(w.find('[data-test="kbi-button"]').exists()).toBe(false);
    expect(w.find('[data-test="kbi-wide-link"]').exists()).toBe(false);
    expect(w.find('[data-test="kbi-unsupported"]').text()).toBe(t('kbi.usbUnsupported'));
  });

  it('shows unsupported line and no button when navigator.usb.getDevices rejects with SecurityError', async () => {
    register(installFakeWebUsb({
      getDevices: vi.fn(() => Promise.reject(new DOMException('Blocked by policy', 'SecurityError'))),
      requestDevice: vi.fn(),
    }));
    const w = await mountConnect();
    expect(w.find('[data-test="kbi-button"]').exists()).toBe(false);
    expect(w.find('[data-test="kbi-unsupported"]').text()).toBe(t('kbi.usbUnsupported'));
  });

  it('replaces button with unsupported line when pickUsb throws SecurityError at click time', async () => {
    register(installFakeWebUsb({
      getDevices: vi.fn(async () => []),
      requestDevice: vi.fn(() => Promise.reject(new DOMException('Blocked', 'SecurityError'))),
    }));
    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-test="kbi-button"]').exists()).toBe(false);
    expect(w.find('[data-test="kbi-unsupported"]').text()).toBe(t('kbi.usbUnsupported'));
  });

  it('disables button and wide link when device.status is connecting or settings polling is restarting', async () => {
    const preset = FAKE_PRESETS.heBoard();
    setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });
    const w = await mountConnect();
    const device = useDeviceStore();
    const settings = useSettingsStore();

    const btn = w.find('[data-test="kbi-button"]');
    const wide = w.find('[data-test="kbi-wide-link"]');
    expect((btn.element as HTMLButtonElement).disabled).toBe(false);
    expect((wide.element as HTMLButtonElement).disabled).toBe(false);

    device.status = 'connecting';
    await nextTick();
    expect((btn.element as HTMLButtonElement).disabled).toBe(true);
    expect((wide.element as HTMLButtonElement).disabled).toBe(true);

    device.status = 'idle';
    settings.pollingState = 'applying';
    await nextTick();
    expect((btn.element as HTMLButtonElement).disabled).toBe(true);
    expect((wide.element as HTMLButtonElement).disabled).toBe(true);

    settings.pollingState = 'reconnecting';
    await nextTick();
    expect((btn.element as HTMLButtonElement).disabled).toBe(true);

    settings.pollingState = 'idle';
    await nextTick();
    expect((btn.element as HTMLButtonElement).disabled).toBe(false);
  });

  it('calls requestDevice synchronously on click (user activation), uses boot filter for main button and class 3 for wide link', async () => {
    const preset = FAKE_PRESETS.heBoard();
    const { usbApi } = setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });
    const w = await mountConnect();

    const btn = w.find('[data-test="kbi-button"]');
    const clickPromise = btn.trigger('click');
    // Must be called synchronously inside the click handler before awaiting microtasks.
    expect(usbApi.requestDevice).toHaveBeenCalledTimes(1);
    expect(usbApi.requestDevice).toHaveBeenLastCalledWith({
      filters: [{ classCode: 3, subclassCode: 1, protocolCode: 1 }],
    });
    await clickPromise;
    await flushPromises();
    expect(dialogPanel()).not.toBeNull();

    // Close dialog then click wide link.
    q('[data-test="kbi-close"]').click();
    await flushPromises();
    expect(dialogPanel()).toBeNull();

    const wide = w.find('[data-test="kbi-wide-link"]');
    expect(wide.text()).toBe(t('kbi.wideLink'));
    const wideClick = wide.trigger('click');
    expect(usbApi.requestDevice).toHaveBeenCalledTimes(2);
    expect(usbApi.requestDevice).toHaveBeenLastCalledWith({
      filters: [{ classCode: 3 }],
    });
    await wideClick;
    await flushPromises();
    expect(dialogPanel()).not.toBeNull();
  });

  it('cancel (NotFoundError) opens nothing and shows no error; other error shows inline alert', async () => {
    const usbApi: FakeWebUsbApi = {
      getDevices: vi.fn(async () => []),
      requestDevice: vi
        .fn<(o: { filters: unknown[] }) => Promise<FakeUsbDevice>>()
        .mockRejectedValueOnce(new DOMException('Cancelled', 'NotFoundError'))
        .mockRejectedValueOnce(new Error('Hardware glitch')),
    };
    register(installFakeWebUsb(usbApi));
    const w = await mountConnect();

    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    expect(dialogPanel()).toBeNull();
    expect(w.find('[data-test="kbi-inline-error"]').exists()).toBe(false);

    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    expect(dialogPanel()).toBeNull();
    const err = w.find('[data-test="kbi-inline-error"]');
    expect(err.exists()).toBe(true);
    expect(err.attributes('role')).toBe('alert');
    expect(err.text()).toContain(t('kbi.err.pick'));
  });
});

describe('KBI Web UI — Dialog, channels, F2, save-before-send, failures, abort, W7 & a11y', () => {
  it('shows device info, real labels with maxlength 80/200, reads channels and shows page verdict', async () => {
    const preset = FAKE_PRESETS.viaBoard();
    const { hidApi } = setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });
    const w = await mountConnect();

    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    expect(q('[data-test="kbi-meta-product"]').textContent).toBe('Keychron Q1');
    expect(q('[data-test="kbi-meta-maker"]').textContent).toBe('Keychron');
    expect(q('[data-test="kbi-meta-vidpid"]').textContent).toBe('3434:0123');
    expect(q('[data-test="kbi-meta-version"]').textContent).toContain('1.0.0');
    expect(q('[data-test="kbi-meta-interfaces"]').textContent).toBe('1');

    const modelInput = q<HTMLInputElement>('[data-test="kbi-input-model"]');
    const softwareInput = q<HTMLInputElement>('[data-test="kbi-input-software"]');
    expect(modelInput.maxLength).toBe(80);
    expect(softwareInput.maxLength).toBe(200);
    expect(document.body.querySelector(`label[for="${modelInput.id}"]`)?.textContent).toBe(t('kbi.field.model'));
    expect(document.body.querySelector(`label[for="${softwareInput.id}"]`)?.textContent).toBe(t('kbi.field.software'));

    // Read channels
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    expect(hidApi.requestDevice).toHaveBeenCalledWith({
      filters: [{ vendorId: 0x3434, productId: 0x0123 }],
    });
    expect(q('[data-test="kbi-channel-count"]').textContent).toBe(t('kbi.channels.found', { n: 1 }));
    expect(q('[data-test="kbi-verdict"]').textContent).toBe(t('kbi.verdict.via'));
    expect(q('[data-test="kbi-presend-status"]').closest('[role="status"]')).not.toBeNull();
  });

  it('F2: empty [] asks the question without deciding none; Retry retries; Confirmed sets hid empty; unanswered sends skipped', async () => {
    const preset = FAKE_PRESETS.plainKeyboard();
    const { hidApi } = setupUsbHid({ usb: preset.usb, hidDevices: [] });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockResponse(200, JSON.stringify({ ok: true, verdict: 'unknown', known: false })),
    );
    const w = await mountConnect();

    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    // Click Read channels -> returns [] -> F2 question, NOT 'none' verdict.
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    expect(q('[data-test="kbi-f2-box"]').textContent).toContain(t('kbi.channels.f2Question'));
    expect(document.body.querySelector('[data-test="kbi-verdict"]')).toBeNull();

    // Retry calls requestDevice again.
    q('[data-test="kbi-f2-retry"]').click();
    await flushPromises();
    expect(hidApi.requestDevice).toHaveBeenCalledTimes(2);
    expect(q('[data-test="kbi-f2-box"]')).not.toBeNull();

    // Sending while F2 question is still unanswered sends hid: 'skipped'.
    q('[data-test="kbi-skip-send"]').click();
    await flushPromises();
    const sentBody = fetchSpy.mock.calls[0][1]?.body as string;
    const parsed = JSON.parse(sentBody) as KbiReport;
    expect(parsed.hid).toBe('skipped');
    expect(parsed.collections).toEqual([]);
    expect(parsed.verdict).toBe('unknown');

    // Close and reopen to test clicking "Đã chọn" (confirmed empty -> hid 'empty', verdict 'none').
    q('[data-test="kbi-close"]').click();
    await flushPromises();

    fetchSpy.mockResolvedValueOnce(
      mockResponse(200, JSON.stringify({ ok: true, verdict: 'none', known: false })),
    );
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    q('[data-test="kbi-f2-confirmed"]').click();
    await flushPromises();
    expect(q('[data-test="kbi-verdict"]').textContent).toBe(t('kbi.verdict.none'));

    q('[data-test="kbi-send"]').click();
    await flushPromises();
    const parsed2 = JSON.parse(fetchSpy.mock.calls[1][1]?.body as string) as KbiReport;
    expect(parsed2.hid).toBe('empty');
    expect(parsed2.collections).toEqual([]);
    expect(parsed2.verdict).toBe('none');
  });

  it('channel read exception shows alert error and can be retried', async () => {
    const preset = FAKE_PRESETS.heBoard();
    const { hidApi } = setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });
    hidApi.requestDevice.mockRejectedValueOnce(new Error('HID blocked'));
    const w = await mountConnect();

    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    const err = q('[data-test="kbi-channel-error"]');
    expect(err.getAttribute('role')).toBe('alert');
    expect(err.textContent).toBe(t('kbi.err.channels'));

    // Retry succeeds
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    expect(document.body.querySelector('[data-test="kbi-channel-error"]')).toBeNull();
    expect(q('[data-test="kbi-verdict"]').textContent).toBe(t('kbi.verdict.platform'));
  });

  it('saves file BEFORE fetch, sent body equals saved file with no markers, locks fields, handles double click, shows server verdict & known text', async () => {
    const preset = FAKE_PRESETS.platformNew();
    setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });

    const callOrder: string[] = [];
    let savedName = '';
    let savedBody = '';
    const saveSpy = vi.spyOn(saveMod, 'saveFile').mockImplementation((name, body) => {
      callOrder.push('save');
      savedName = name;
      savedBody = body;
    });

    let resolveFetch!: (r: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      callOrder.push('fetch');
      return new Promise<Response>((res) => { resolveFetch = res; });
    });

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    // Type optional fields (skip channel step -> hid: 'skipped')
    const modelInput = q<HTMLInputElement>('[data-test="kbi-input-model"]');
    const softwareInput = q<HTMLInputElement>('[data-test="kbi-input-software"]');
    modelInput.value = 'NewHE 65 Pro';
    modelInput.dispatchEvent(new Event('input'));
    softwareInput.value = 'https://example.com/driver';
    softwareInput.dispatchEvent(new Event('input'));
    await nextTick();

    // Double click "Bỏ qua, gửi luôn"
    const sendBtn = q<HTMLButtonElement>('[data-test="kbi-skip-send"]');
    sendBtn.click();
    sendBtn.click();
    await nextTick();

    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['save', 'fetch']);
    expect(savedName).toMatch(/^everdriver-info-2E3C-5750-\d{8}-\d{4}\.json$/);

    const fetchBody = fetchSpy.mock.calls[0][1]?.body as string;
    expect(fetchBody).toBe(savedBody);
    expect(savedBody).not.toContain(FAKE_SERIAL_MARKER);
    expect(savedBody).not.toContain(FAKE_PATH_MARKER);
    expect(savedBody).not.toContain(FAKE_CONTAINER_MARKER);

    const report = JSON.parse(savedBody) as KbiReport;
    expect(report.hid).toBe('skipped');
    expect(report.user).toEqual({ model: 'NewHE 65 Pro', software: 'https://example.com/driver' });

    // Fields and channel button are locked immediately once sending starts
    // The inputs and the channel button are gone; the typed texts are shown as part of the saved file.
    expect(modelInput.isConnected).toBe(false);
    expect(softwareInput.isConnected).toBe(false);
    expect(document.body.querySelector('[data-test="kbi-read-channels"]')).toBeNull();
    const sent = JSON.parse(savedBody) as KbiReport;
    expect(q('[data-test="kbi-meta-model"]').textContent).toBe(sent.user.model);
    expect(q('[data-test="kbi-meta-software"]').textContent).toBe(sent.user.software);

    // Server answers with its own verdict ('platform-new') and known: true
    resolveFetch(mockResponse(200, JSON.stringify({ ok: true, verdict: 'platform-new', known: true })));
    await flushPromises();

    expect(q('[data-test="kbi-send-result"]').textContent).toContain(t('kbi.send.sent'));
    expect(q('[data-test="kbi-verdict"]').textContent).toBe(t('kbi.verdict.platformNew'));
    expect(q('[data-test="kbi-known"]').textContent).toBe(t('kbi.send.known'));
    // Only Close button remains in footer
    expect(footer()).toEqual(['kbi-close']);
    expect(document.body.querySelector('[data-test="kbi-close"]')).not.toBeNull();
  });

  it.each([
    ['429 limited', () => Promise.resolve(mockResponse(429, '{"ok":false,"error":"rate_limit"}')), 'kbi.send.reasonLimited'],
    ['503 full', () => Promise.resolve(mockResponse(503, '{"ok":false,"error":"full"}')), 'kbi.send.reasonFull'],
    ['200 HTML', () => Promise.resolve(mockResponse(200, '<html><body>Proxy error</body></html>')), 'kbi.send.reasonRefused'],
    ['network error', () => Promise.reject(new TypeError('Failed to fetch')), 'kbi.send.reasonNetwork'],
  ] as const)('file is saved when send fails (%s); shows failed notice, issue link, and Retry resends exact body without second file', async (_label, makeReply, reasonKey) => {
    const preset = FAKE_PRESETS.heBoard();
    setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });
    const saveSpy = vi.spyOn(saveMod, 'saveFile').mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => makeReply())
      .mockResolvedValueOnce(mockResponse(200, JSON.stringify({ ok: true, verdict: 'platform', known: false })));

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    q('[data-test="kbi-skip-send"]').click();
    await flushPromises();

    expect(saveSpy).toHaveBeenCalledTimes(1);
    const errBox = q('[data-test="kbi-send-error"]');
    expect(errBox.getAttribute('role')).toBe('alert');
    expect(errBox.textContent).toContain(t('kbi.send.failedSaved'));
    expect(q('[data-test="kbi-send-reason"]').textContent).toBe(t(reasonKey));

    const issueLink = q<HTMLAnchorElement>('[data-test="kbi-issue-link"]');
    expect(issueLink.href).toBe(GITHUB_KEYBOARD_INFO_ISSUE_URL);
    expect(issueLink.target).toBe('_blank');
    expect(issueLink.rel).toBe('noopener noreferrer');
    expect(issueLink.getAttribute('tabindex')).toBe('0');

    // Retry resends exact same string and does NOT save a second file.
    q('[data-test="kbi-retry-send"]').click();
    await flushPromises();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1][1]?.body).toBe(fetchSpy.mock.calls[0][1]?.body);
    expect(q('[data-test="kbi-send-result"]')).not.toBeNull();
    expect(document.body.querySelector('[data-test="kbi-known"]')).toBeNull();
  });

  it('file is saved when send times out (fake timers, no real 10 s wait)', async () => {
    vi.useFakeTimers();
    const preset = FAKE_PRESETS.receiver();
    setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });
    const saveSpy = vi.spyOn(saveMod, 'saveFile').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    q('[data-test="kbi-skip-send"]').click();
    await nextTick();
    expect(saveSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(q('[data-test="kbi-send-reason"]').textContent).toBe(t('kbi.send.reasonTimeout'));
  });

  it('if saveFile throws, shows error and still sends the report', async () => {
    const preset = FAKE_PRESETS.unknownMaker();
    setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });
    vi.spyOn(saveMod, 'saveFile').mockImplementation(() => { throw new Error('disk full'); });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockResponse(200, JSON.stringify({ ok: true, verdict: 'vendor', known: false })),
    );

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    q('[data-test="kbi-skip-send"]').click();
    await flushPromises();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(q('[data-test="kbi-save-error"]').getAttribute('role')).toBe('alert');
    expect(q('[data-test="kbi-save-error"]').textContent).toBe(t('kbi.err.saveFailed'));
    expect(q('[data-test="kbi-send-result"]').textContent).toContain(t('kbi.send.sentUnsaved'));
    expect(q('[data-test="kbi-verdict"]').textContent).toBe(t('kbi.verdict.vendor'));
  });

  it('saving and sending both fail: no false promise, "Gửi lại" saves again once, and never after it worked', async () => {
    const preset = FAKE_PRESETS.unknownMaker();
    setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });
    const saveSpy = vi.spyOn(saveMod, 'saveFile').mockImplementationOnce(() => { throw new Error('disk full'); });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => mockResponse(502, ''));

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    q('[data-test="kbi-skip-send"]').click();
    await flushPromises();
    expect(q('[data-test="kbi-save-error"]').textContent).toBe(t('kbi.err.saveFailed'));
    expect(q('[data-test="kbi-send-error"]').textContent).toContain(t('kbi.send.failedUnsaved'));
    expect(q('[data-test="kbi-send-reason"]').textContent).toBe(t('kbi.send.reasonNetwork'));
    // There is no file to attach, so nothing asks for one.
    expect(document.body.querySelector('[data-test="kbi-issue-link"]')).toBeNull();

    q('[data-test="kbi-retry-send"]').click();
    await flushPromises();
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(saveSpy.mock.calls[1]).toEqual(saveSpy.mock.calls[0]);
    expect(document.body.querySelector('[data-test="kbi-save-error"]')).toBeNull();
    expect(q('[data-test="kbi-send-error"]').textContent).toContain(t('kbi.send.failedSaved'));
    expect(document.body.querySelector('[data-test="kbi-issue-link"]')).not.toBeNull();

    q('[data-test="kbi-retry-send"]').click();
    await flushPromises();
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls[2][1]?.body).toBe(saveSpy.mock.calls[1][1]);
  });

  it('closing dialog aborts in-flight fetch, disposes session, and ignores late results', async () => {
    const preset = FAKE_PRESETS.heBoard();
    setupUsbHid({ usb: preset.usb, hidDevices: preset.hidDevices });

    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (r: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((res) => { resolveFetch = res; });
    });

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    q('[data-test="kbi-skip-send"]').click();
    await nextTick();
    expect(capturedSignal?.aborted).toBe(false);

    // Close via Esc while request is in flight
    dialogPanel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();

    expect(dialogPanel()).toBeNull();
    expect(capturedSignal?.aborted).toBe(true);
    expect(preset.usb.forget).toHaveBeenCalledTimes(1);

    // Late fetch reply after close changes nothing
    resolveFetch(mockResponse(200, JSON.stringify({ ok: true, verdict: 'platform', known: false })));
    await flushPromises();
    expect(dialogPanel()).toBeNull();
  });

  it('unmounting while USB picker is still open disposes and forgets device when picker settles', async () => {
    const dev = FAKE_PRESETS.heBoard().usb;
    let resolveUsb!: (d: FakeUsbDevice) => void;
    register(installFakeWebUsb({
      getDevices: vi.fn(async () => []),
      requestDevice: vi.fn(() => new Promise<FakeUsbDevice>((res) => { resolveUsb = res; })),
    }));

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await nextTick();

    w.unmount();
    resolveUsb(dev);
    await flushPromises();

    expect(dev.forget).toHaveBeenCalledTimes(1);
    expect(dialogPanel()).toBeNull();
  });

  it('W7 permissions through the dialog: keeps pre-existing HID permission, forgets newly granted HID and USB', async () => {
    const existingHid = makeFakeHidDevice({ vendorId: 0x1ca6, productId: 0x300d, productName: 'AE64 Max' });
    const presetA = FAKE_PRESETS.heBoard();
    setupUsbHid({ usb: presetA.usb, hidDevices: [existingHid], preGrantedHid: [existingHid] });

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    q('[data-test="kbi-close"]').click();
    await flushPromises();

    expect(presetA.usb.forget).toHaveBeenCalledTimes(1);
    expect(existingHid.forget).not.toHaveBeenCalled();

    // Now a brand-new keyboard whose HID permission was NOT granted before: both USB and HID are forgotten on close.
    const presetB = FAKE_PRESETS.viaBoard();
    setupUsbHid({ usb: presetB.usb, hidDevices: presetB.hidDevices, preGrantedHid: [existingHid] });
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    q('[data-test="kbi-close"]').click();
    await flushPromises();

    expect(presetB.usb.forget).toHaveBeenCalledTimes(1);
    expect(presetB.hidDevices[0].forget).toHaveBeenCalledTimes(1);
  });

  it('renders hostile device names as plain text only (no HTML injection, controls/bidi cleaned)', async () => {
    const hostileUsb = makeFakeUsbDevice({
      vendorId: 0x1234,
      productId: 0x5678,
      manufacturerName: '<script>alert(1)</script>\u202eMaker',
      productName: '<img src=x onerror=alert(2)>\u0000Board',
    });
    setupUsbHid({ usb: hostileUsb, hidDevices: [] });

    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();

    const meta = q('[data-test="kbi-device-meta"]');
    expect(meta.querySelector('script')).toBeNull();
    expect(meta.querySelector('img')).toBeNull();
    expect(q('[data-test="kbi-meta-maker"]').textContent).toBe('<script>alert(1)</script>Maker');
    expect(q('[data-test="kbi-meta-product"]').textContent).toBe('<img src=x onerror=alert(2)>Board');
  });

  it('accessibility: focus enters dialog, stays on panel when button disappears, Tab reaches issue link, Esc returns focus to opener', async () => {
    const preset = FAKE_PRESETS.plainKeyboard();
    setupUsbHid({ usb: preset.usb, hidDevices: [] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockResponse(429, '{"ok":false,"error":"rate_limit"}'),
    );

    const w = await mountConnect();
    const opener = w.find('[data-test="kbi-button"]').element as HTMLButtonElement;
    opener.focus();
    expect(document.activeElement).toBe(opener);

    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    await nextTick();

    const panel = dialogPanel()!;
    expect(panel.contains(document.activeElement)).toBe(true);

    // Focus disappears when clicking F2 confirmed: focus must stay inside dialog (not body).
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    const confirmBtn = q<HTMLButtonElement>('[data-test="kbi-f2-confirmed"]');
    confirmBtn.focus();
    confirmBtn.click();
    await flushPromises();
    expect(document.activeElement).not.toBe(document.body);
    expect(panel.contains(document.activeElement) || document.activeElement === panel).toBe(true);

    // Fail send so GitHub issue link appears; verify Tab trap includes the issue link.
    q('[data-test="kbi-send"]').click();
    await flushPromises();
    const focusables = [...panel.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex="0"]')]
      .filter((el) => !el.hasAttribute('disabled'));
    const issueLink = q<HTMLAnchorElement>('[data-test="kbi-issue-link"]');
    expect(focusables).toContain(issueLink);

    // Tab wraps from last focusable to first focusable inside dialog.
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    last.focus();
    const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    last.dispatchEvent(tabEv);
    expect(tabEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    // Esc closes dialog and returns focus to the opener button.
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(dialogPanel()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

describe('KBI Web UI — reading the channels is the main step (DESIGN §4b)', () => {
  const NOT_READ = ['kbi-close', 'kbi-skip-send', '*kbi-read-channels'];
  const focused = (): string | undefined => (document.activeElement as HTMLElement | null)?.dataset.test;

  async function openDialog(hidDevices: FakeHidDevice[] = []): Promise<FakeWebHidApi> {
    const { hidApi } = setupUsbHid({ usb: FAKE_PRESETS.heBoard().usb, hidDevices });
    const w = await mountConnect();
    await w.find('[data-test="kbi-button"]').trigger('click');
    await flushPromises();
    return hidApi;
  }

  /** Never two main buttons, in the footer or in the body. */
  function primaries(): number {
    return dialogPanel()!.querySelectorAll('.btn--primary').length;
  }

  it('footer and body in every state', async () => {
    const hidApi = await openDialog();
    let settle!: (d: FakeHidDevice[]) => void;
    let fail!: (e: Error) => void;
    hidApi.requestDevice = vi.fn(() => new Promise<FakeHidDevice[]>((res, rej) => { settle = res; fail = rej; }));

    // Not read yet
    expect(footer()).toEqual(NOT_READ);
    expect(primaries()).toBe(1);
    expect(q('[data-test="kbi-channels-why"]').textContent).toBe(t('kbi.channels.why'));
    expect(q('[data-test="kbi-skip-send"]').textContent).toContain(t('kbi.channels.skip'));
    expect(document.body.querySelector('[data-test="kbi-verdict"]')).toBeNull();

    // Reading. The chooser follows the click with nothing between them but the one look at the permissions given before
    // (hid.getDevices); the click's activation lasts far longer than that.
    q('[data-test="kbi-read-channels"]').click();
    expect(hidApi.getDevices).toHaveBeenCalledTimes(1);
    await flushPromises();
    expect(hidApi.requestDevice).toHaveBeenCalledTimes(1);
    expect(footer()).toEqual(NOT_READ);
    expect(q('[data-test="kbi-read-channels"]').getAttribute('aria-busy')).toBe('true');
    expect(q<HTMLButtonElement>('[data-test="kbi-skip-send"]').disabled).toBe(false);

    // Failed read
    fail(new Error('blocked'));
    await flushPromises();
    expect(footer()).toEqual(NOT_READ);
    expect(q('[data-test="kbi-channels-why"]')).not.toBeNull();
    expect(focused()).toBe('kbi-channel-error');

    // Empty answer: the question has no main button
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    settle([]);
    await flushPromises();
    expect(footer()).toEqual(['kbi-close', 'kbi-skip-send']);
    expect(primaries()).toBe(0);
    expect(document.body.querySelector('[data-test="kbi-channels-why"]')).toBeNull();
    expect(focused()).toBe('kbi-f2-box');

    // "Thử lại": the chooser opens inside the click itself
    q('[data-test="kbi-f2-retry"]').click();
    expect(hidApi.requestDevice).toHaveBeenCalledTimes(3);
    await flushPromises();
    expect(footer()).toEqual(NOT_READ);
    settle([]);
    await flushPromises();

    // "Đã chọn"
    q('[data-test="kbi-f2-confirmed"]').focus();
    q('[data-test="kbi-f2-confirmed"]').click();
    await flushPromises();
    expect(footer()).toEqual(['kbi-close', '*kbi-send']);
    expect(primaries()).toBe(1);
    expect(focused()).toBe('kbi-presend-status');
  });

  it('after a read: the result has the focus, "Gửi và tải file" is the main button; then sending, failed and sent', async () => {
    await openDialog(FAKE_PRESETS.heBoard().hidDevices);
    let reply!: (r: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((res) => { reply = res; }));
    q('[data-test="kbi-read-channels"]').focus();
    q('[data-test="kbi-read-channels"]').click();
    await flushPromises();
    expect(focused()).toBe('kbi-presend-status');
    expect(footer()).toEqual(['kbi-close', '*kbi-send']);
    expect(q('[data-test="kbi-verdict"]').textContent).toBe(t('kbi.verdict.platform'));

    q('[data-test="kbi-send"]').click();
    await flushPromises();
    expect(footer()).toEqual(['kbi-close', '*kbi-send']);
    expect((JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as KbiReport).hid).toBe('read');
    reply(mockResponse(502, ''));
    await flushPromises();
    expect(footer()).toEqual(['kbi-close', '*kbi-retry-send']);
    q('[data-test="kbi-retry-send"]').click();
    await flushPromises();
    reply(mockResponse(200, JSON.stringify({ ok: true, verdict: 'platform', known: false })));
    await flushPromises();
    expect(footer()).toEqual(['kbi-close']);
  });

  it('a double click on "Bỏ qua, gửi luôn" sends once, and its second click does not close the dialog', async () => {
    await openDialog();
    const saveSpy = vi.mocked(saveMod.saveFile);
    let signal: AbortSignal | null | undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_u, init) => { signal = init?.signal; return new Promise(() => {}); });
    const skip = q('[data-test="kbi-skip-send"]');
    skip.click();
    skip.click();
    await flushPromises();
    // The dialog is shorter now: "Đóng" or the backdrop may lie under the pointer.
    const mouse = async (sel: string): Promise<void> => {
      q(sel).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      q(sel).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }));
      await flushPromises();
    };
    await mouse('[data-test="kbi-close"]');
    await mouse('.dlg');
    expect(dialogPanel()).not.toBeNull();
    expect(signal?.aborted).toBe(false);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as KbiReport).hid).toBe('skipped');

    // After the double-click time the mouse works again.
    await new Promise((r) => setTimeout(r, 550));
    await mouse('.dlg');
    expect(dialogPanel()).toBeNull();
  });

  it('closing with Esc right after a send gives the mouse back to the page at once (G-7)', async () => {
    await openDialog();
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}));
    const outside = document.createElement('button');
    document.body.append(outside);
    const got: string[] = [];
    for (const type of ['pointerdown', 'click']) outside.addEventListener(type, () => got.push(type));
    const press = (): boolean[] => ['pointerdown', 'click'].map((type) => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 });
      outside.dispatchEvent(e);
      return e.defaultPrevented;
    });

    q('[data-test="kbi-skip-send"]').click();
    await flushPromises();
    // While the dialog is open the guard is on.
    expect(press()).toEqual([true, true]);
    expect(got).toEqual([]);

    dialogPanel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(dialogPanel()).toBeNull();
    expect(press()).toEqual([false, false]);
    expect(got).toEqual(['pointerdown', 'click']);
  });
});
