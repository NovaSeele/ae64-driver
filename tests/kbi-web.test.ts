import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildReport, reportFile } from '../src/kbi/report';
import { startWebSession, usbUsable } from '../src/kbi/web';
import {
  FAKE_CONTAINER_MARKER,
  FAKE_PATH_MARKER,
  FAKE_PRESETS,
  FAKE_SERIAL_MARKER,
  installFakeWebHid,
  installFakeWebUsb,
  makeFakeHidDevice,
  makeFakeUsbDevice,
} from './kbi-fakes';
import type { FakeHidDevice, FakeUsbDevice } from './kbi-fakes';

let restores: (() => void)[] = [];

function register(restore: () => void): void {
  restores.push(restore);
}

afterEach(() => {
  while (restores.length > 0) restores.pop()!();
  vi.restoreAllMocks();
});

describe('usbUsable (web.ts)', () => {
  it('returns false when navigator.usb is missing', async () => {
    register(installFakeWebUsb(undefined));
    expect(await usbUsable()).toBe(false);
  });

  it('returns false when navigator.usb.getDevices rejects with SecurityError', async () => {
    register(
      installFakeWebUsb({
        getDevices: vi.fn(() => Promise.reject(new DOMException('Blocked by Permissions-Policy', 'SecurityError'))),
        requestDevice: vi.fn(),
      }),
    );
    expect(await usbUsable()).toBe(false);
  });

  it('returns false without WebHID (Android Chrome has WebUSB only), and readChannels then throws instead of answering []', async () => {
    const dev = makeFakeUsbDevice({ vendorId: 0x1ca6, productId: 0x300d });
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => dev) }));
    register(installFakeWebHid(undefined));
    expect(await usbUsable()).toBe(false);
    const session = startWebSession();
    await session.pickUsb(false);
    await expect(session.readChannels()).rejects.toThrow();
    await session.dispose();
  });

  it('returns true when navigator.usb.getDevices resolves', async () => {
    register(installFakeWebHid({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => []) }));
    register(
      installFakeWebUsb({
        getDevices: vi.fn(() => Promise.resolve([])),
        requestDevice: vi.fn(),
      }),
    );
    expect(await usbUsable()).toBe(true);
  });
});

describe('startWebSession — pickUsb, configuration parsing, and readChannels', () => {
  it('uses boot keyboard filter for wide=false, class 3 for wide=true, and calls requestDevice synchronously', async () => {
    const dev = makeFakeUsbDevice({ vendorId: 0x1ca6, productId: 0x300d });
    const requestDevice = vi.fn(async () => dev);
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice }));

    const session = startWebSession();
    const p1 = session.pickUsb(false);
    // Must be called synchronously before any microtask so click user activation is preserved.
    expect(requestDevice).toHaveBeenCalledTimes(1);
    expect(requestDevice).toHaveBeenLastCalledWith({
      filters: [{ classCode: 3, subclassCode: 1, protocolCode: 1 }],
    });
    await p1;

    const p2 = session.pickUsb(true);
    expect(requestDevice).toHaveBeenCalledTimes(2);
    expect(requestDevice).toHaveBeenLastCalledWith({ filters: [{ classCode: 3 }] });
    await p2;
    await session.dispose();
  });

  it('returns null on NotFoundError cancel and rethrows SecurityError or missing usb', async () => {
    const requestDevice = vi
      .fn<() => Promise<FakeUsbDevice>>()
      .mockRejectedValueOnce(new DOMException('User cancelled', 'NotFoundError'))
      .mockRejectedValueOnce(new DOMException('Blocked', 'SecurityError'));
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice }));

    const session = startWebSession();
    expect(await session.pickUsb(false)).toBeNull();
    await expect(session.pickUsb(false)).rejects.toThrow();

    register(installFakeWebUsb(undefined));
    await expect(session.pickUsb(false)).rejects.toThrow();
    await session.dispose();
  });

  it('falls back to configurations[0], keeps only first alternate setting, and tolerates missing fields', async () => {
    const fallbackDev = makeFakeUsbDevice({
      vendorId: 0x1234,
      productId: 0x5678,
      useConfigurationsFallback: true,
      interfaces: [
        {
          interfaceNumber: 2,
          alternates: [
            { interfaceClass: 3, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [{ direction: 'in', type: 'interrupt', packetSize: 64 }] },
            { interfaceClass: 255, interfaceSubclass: 99, interfaceProtocol: 99, endpoints: [{ direction: 'out', type: 'bulk', packetSize: 512 }] },
          ],
        },
        {
          interfaceNumber: 0,
          alternates: [],
        },
      ],
    });
    const sparseDev = makeFakeUsbDevice({
      vendorId: 0x1234,
      productId: 0x0001,
      manufacturerName: null,
      productName: null,
      omitConfiguration: true,
    });
    const requestDevice = vi
      .fn<() => Promise<FakeUsbDevice>>()
      .mockResolvedValueOnce(fallbackDev)
      .mockResolvedValueOnce(sparseDev);
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice }));

    const session = startWebSession();
    const first = await session.pickUsb(false);
    expect(first).not.toBeNull();
    expect(first!.device.usbVersion).toBeNull();
    expect(first!.interfaces).toEqual([
      { number: 0, class: null, subclass: null, protocol: null, endpoints: [] },
      { number: 2, class: 3, subclass: 0, protocol: 0, endpoints: [{ direction: 'in', type: 'interrupt', packetSize: 64 }] },
    ]);

    // Second pickUsb forgets the first USB device!
    const second = await session.pickUsb(true);
    expect(fallbackDev.forget).toHaveBeenCalledTimes(1);
    expect(second!.device.maker).toBe('');
    expect(second!.device.product).toBe('');
    expect(second!.interfaces).toEqual([]);

    await session.dispose();
    expect(sparseDev.forget).toHaveBeenCalledTimes(1);
  });

  it('filters WebHID devices by VID+PID, merges collections, walks children, and rounds bits up', async () => {
    const usb = makeFakeUsbDevice({ vendorId: 0x1ca6, productId: 0x300d });
    const hidA = makeFakeHidDevice({
      vendorId: 0x1ca6,
      productId: 0x300d,
      collections: [
        {
          usagePage: 0xffb0,
          usage: 0x01,
          inputReports: [{ reportId: 1, items: [{ reportSize: 1, reportCount: 13 }] }],
          outputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: 32 }] }],
          featureReports: [],
          children: [
            {
              usagePage: 0xffb0,
              usage: 0x02,
              inputReports: [
                { reportId: 1, items: [{ reportSize: 8, reportCount: 16 }] },
                { reportId: 2, items: [{ reportSize: 1, reportCount: 9 }] },
              ],
              outputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: 64 }] }],
              featureReports: [{ reportId: 5, items: [{ reportSize: 8, reportCount: 10 }] }],
              children: [],
            },
          ],
        },
      ],
    });
    const hidB = makeFakeHidDevice({
      vendorId: 0x1ca6,
      productId: 0x300d,
      collections: [
        {
          usagePage: 0x000c,
          usage: 0x01,
          inputReports: [{ reportId: 3, items: [{ reportSize: 8, reportCount: 2 }] }],
          outputReports: [],
          featureReports: [],
          children: [],
        },
      ],
    });
    const wrongDevice = makeFakeHidDevice({
      vendorId: 0x9999,
      productId: 0x8888,
      collections: [{ usagePage: 0xff60, usage: 0x61, inputReports: [], outputReports: [], featureReports: [], children: [] }],
    });

    const hidRequest = vi.fn(async () => [hidA, wrongDevice, hidB]);
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => usb) }));
    register(installFakeWebHid({ getDevices: vi.fn(async () => []), requestDevice: hidRequest }));

    const session = startWebSession();
    await session.pickUsb(false);
    const cols = await session.readChannels();

    expect(hidRequest).toHaveBeenCalledWith({ filters: [{ vendorId: 0x1ca6, productId: 0x300d }] });
    expect(cols).toEqual([
      { usagePage: 0x000c, usage: 1, inputs: [{ id: 3, bytes: 2 }], outputs: [], features: [] },
      {
        usagePage: 0xffb0,
        usage: 1,
        inputs: [
          { id: 1, bytes: 16 },
          { id: 2, bytes: 2 },
        ],
        outputs: [{ id: 0, bytes: 64 }],
        features: [{ id: 5, bytes: 10 }],
      },
    ]);
    await session.dispose();
  });
});

describe('end-to-end web device archetypes with armed fakes and marker leak checks', () => {
  const cases: {
    label: string;
    preset: () => { usb: FakeUsbDevice; hidDevices: FakeHidDevice[] };
    hidMode: 'read' | 'empty' | 'skipped';
    expectedVerdict: string;
  }[] = [
    { label: 'plain keyboard (F2 empty -> none only after user confirms)', preset: FAKE_PRESETS.plainKeyboard, hidMode: 'empty', expectedVerdict: 'none' },
    { label: 'plain keyboard (skipped -> unknown)', preset: FAKE_PRESETS.plainKeyboard, hidMode: 'skipped', expectedVerdict: 'unknown' },
    { label: 'HE board (FFB0:1 known VID)', preset: FAKE_PRESETS.heBoard, hidMode: 'read', expectedVerdict: 'platform' },
    { label: 'VIA board', preset: FAKE_PRESETS.viaBoard, hidMode: 'read', expectedVerdict: 'via' },
    { label: 'unknown maker', preset: FAKE_PRESETS.unknownMaker, hidMode: 'read', expectedVerdict: 'vendor' },
    { label: 'receiver', preset: FAKE_PRESETS.receiver, hidMode: 'read', expectedVerdict: 'receiver' },
    { label: 'FFB0 with a new VID', preset: FAKE_PRESETS.platformNew, hidMode: 'read', expectedVerdict: 'platform-new' },
    { label: 'mouse receiver', preset: FAKE_PRESETS.mouseReceiver, hidMode: 'read', expectedVerdict: 'vendor' },
  ];

  for (const tc of cases) {
    it(tc.label, async () => {
      const { usb, hidDevices } = tc.preset();
      register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => usb) }));
      register(installFakeWebHid({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => hidDevices) }));

      const session = startWebSession();
      const picked = await session.pickUsb(false);
      expect(picked).not.toBeNull();

      const cols = tc.hidMode === 'skipped' ? [] : await session.readChannels();
      if (tc.hidMode === 'empty') {
        // F2: readChannels returns [] and decides nothing; caller asks user before setting hid='empty'.
        expect(cols).toEqual([]);
      }

      const report = buildReport({
        source: 'web',
        device: picked!.device,
        interfaces: picked!.interfaces,
        hid: tc.hidMode,
        collections: cols,
        model: 'User Model',
        software: 'Maker App',
      });
      expect(report.verdict).toBe(tc.expectedVerdict);

      const { body } = reportFile(report);
      expect(body).not.toContain(FAKE_SERIAL_MARKER);
      expect(body).not.toContain(FAKE_PATH_MARKER);
      expect(body).not.toContain(FAKE_CONTAINER_MARKER);

      await session.dispose();
    });
  }
});

describe('W7 permissions and dispose lifecycle', () => {
  it('forgets USB and newly granted HID devices when no prior HID permission existed', async () => {
    const { usb, hidDevices } = FAKE_PRESETS.heBoard();
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => usb) }));
    register(installFakeWebHid({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => hidDevices) }));

    const session = startWebSession();
    await session.pickUsb(false);
    await session.readChannels();
    await session.dispose();
    // Idempotent second dispose does not double-forget.
    await session.dispose();

    expect(usb.forget).toHaveBeenCalledTimes(1);
    expect(hidDevices[0].forget).toHaveBeenCalledTimes(1);
  });

  it('forgets USB always but keeps HID devices when same VID+PID was already granted before the first HID picker', async () => {
    const { usb, hidDevices } = FAKE_PRESETS.heBoard();
    const priorGranted = makeFakeHidDevice({ vendorId: 0x1ca6, productId: 0x300d });
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => usb) }));
    register(installFakeWebHid({ getDevices: vi.fn(async () => [priorGranted]), requestDevice: vi.fn(async () => hidDevices) }));

    const session = startWebSession();
    await session.pickUsb(false);
    await session.readChannels();
    await session.dispose();

    expect(usb.forget).toHaveBeenCalledTimes(1);
    expect(hidDevices[0].forget).not.toHaveBeenCalled();
  });

  it('takes the HID prior-permission snapshot only once before the first HID picker', async () => {
    const { usb, hidDevices } = FAKE_PRESETS.heBoard();
    const getDevices = vi
      .fn<() => Promise<HIDDevice[]>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(hidDevices);
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => usb) }));
    register(installFakeWebHid({ getDevices, requestDevice: vi.fn(async () => hidDevices) }));

    const session = startWebSession();
    await session.pickUsb(false);
    await session.readChannels();
    await session.readChannels();
    await session.dispose();

    expect(getDevices).toHaveBeenCalledTimes(1);
    expect(hidDevices[0].forget).toHaveBeenCalledTimes(1);
  });

  it('ignores missing or rejecting forget() without throwing', async () => {
    const usb = makeFakeUsbDevice({ vendorId: 0x1ca6, productId: 0x300d, omitForget: true });
    const hid = makeFakeHidDevice({
      vendorId: 0x1ca6,
      productId: 0x300d,
      forget: () => Promise.reject(new Error('forget failed')),
    });
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => usb) }));
    register(installFakeWebHid({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => [hid]) }));

    const session = startWebSession();
    await session.pickUsb(false);
    await session.readChannels();
    await expect(session.dispose()).resolves.toBeUndefined();
    expect(hid.forget).toHaveBeenCalledTimes(1);
  });

  it('forgets a USB device when pickUsb resolves after dispose', async () => {
    const usb = makeFakeUsbDevice({ vendorId: 0x1ca6, productId: 0x300d });
    let resolvePicker!: (d: FakeUsbDevice) => void;
    const requestDevice = vi.fn(() => new Promise<FakeUsbDevice>((r) => { resolvePicker = r; }));
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice }));

    const session = startWebSession();
    const pending = session.pickUsb(false);
    await session.dispose();
    resolvePicker(usb);
    expect(await pending).toBeNull();
    expect(usb.forget).toHaveBeenCalledTimes(1);
  });

  it('forgets newly granted HID devices (and keeps pre-granted ones) when readChannels resolves after dispose', async () => {
    const usb = makeFakeUsbDevice({ vendorId: 0x1ca6, productId: 0x300d });
    const newHid = makeFakeHidDevice({ vendorId: 0x1ca6, productId: 0x300d });
    const keptHid = makeFakeHidDevice({ vendorId: 0x38a6, productId: 0x1000 });
    const priorHid = makeFakeHidDevice({ vendorId: 0x38a6, productId: 0x1000 });

    let resolveHid!: (d: HIDDevice[]) => void;
    const hidRequest = vi.fn(() => new Promise<HIDDevice[]>((r) => { resolveHid = r; }));
    register(installFakeWebUsb({ getDevices: vi.fn(async () => []), requestDevice: vi.fn(async () => usb) }));
    register(installFakeWebHid({ getDevices: vi.fn(async () => [priorHid]), requestDevice: hidRequest }));

    const session = startWebSession();
    await session.pickUsb(false);
    const pending = session.readChannels();
    // Let getDevices() microtask settle so hidRequest is pending.
    await Promise.resolve();
    await session.dispose();
    resolveHid([newHid, keptHid]);
    expect(await pending).toEqual([]);

    expect(usb.forget).toHaveBeenCalledTimes(1);
    expect(newHid.forget).toHaveBeenCalledTimes(1);
    expect(keptHid.forget).not.toHaveBeenCalled();
  });
});
