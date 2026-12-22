import { vi } from 'vitest';

export const FAKE_SERIAL_MARKER = 'SECRET-SERIAL-99887766';
export const FAKE_PATH_MARKER = '\\\\?\\hid#vid_1ca6&pid_300d#secret-path-marker';
export const FAKE_CONTAINER_MARKER = '{11111111-2222-3333-4444-555555555555}';

export const FORBIDDEN_USB_METHODS = [
  'open',
  'close',
  'claimInterface',
  'releaseInterface',
  'selectConfiguration',
  'selectAlternateInterface',
  'reset',
  'clearHalt',
  'controlTransferIn',
  'controlTransferOut',
  'transferIn',
  'transferOut',
  'isochronousTransferIn',
  'isochronousTransferOut',
] as const;

export const FORBIDDEN_HID_METHODS = [
  'open',
  'close',
  'sendReport',
  'sendFeatureReport',
  'receiveFeatureReport',
] as const;

export interface FakeUsbEndpoint {
  direction: 'in' | 'out';
  type: 'bulk' | 'interrupt' | 'isochronous';
  packetSize: number;
}

export interface FakeUsbAlternate {
  interfaceClass: number;
  interfaceSubclass: number;
  interfaceProtocol: number;
  endpoints: FakeUsbEndpoint[];
}

export interface FakeUsbInterface {
  interfaceNumber: number;
  alternate?: FakeUsbAlternate | null;
  alternates?: FakeUsbAlternate[];
}

export interface FakeUsbDeviceOptions {
  vendorId: number;
  productId: number;
  manufacturerName?: string | null;
  productName?: string | null;
  deviceVersionMajor?: number;
  deviceVersionMinor?: number;
  deviceVersionSubminor?: number;
  usbVersionMajor?: number;
  usbVersionMinor?: number;
  usbVersionSubminor?: number;
  interfaces?: FakeUsbInterface[];
  useConfigurationsFallback?: boolean;
  omitConfiguration?: boolean;
  forget?: (() => Promise<void>) | undefined;
  omitForget?: boolean;
}

export interface FakeUsbDevice {
  vendorId: number;
  productId: number;
  manufacturerName?: string | null;
  productName?: string | null;
  deviceVersionMajor?: number;
  deviceVersionMinor?: number;
  deviceVersionSubminor?: number;
  usbVersionMajor?: number;
  usbVersionMinor?: number;
  usbVersionSubminor?: number;
  configuration: { interfaces: FakeUsbInterface[] } | null;
  configurations: { interfaces: FakeUsbInterface[] }[];
  devicePath: string;
  containerId: string;
  forget?: ReturnType<typeof vi.fn<() => Promise<void>>>;
  [key: string]: unknown;
}

export function makeFakeUsbDevice(opts: FakeUsbDeviceOptions): FakeUsbDevice {
  const cfg = { interfaces: opts.interfaces ?? [] };
  const dev: Record<string, unknown> = {
    vendorId: opts.vendorId,
    productId: opts.productId,
    manufacturerName: 'manufacturerName' in opts ? opts.manufacturerName : 'TestMaker',
    productName: 'productName' in opts ? opts.productName : 'TestKeyboard',
    deviceVersionMajor: opts.deviceVersionMajor ?? 1,
    deviceVersionMinor: opts.deviceVersionMinor ?? 0,
    deviceVersionSubminor: opts.deviceVersionSubminor ?? 0,
    usbVersionMajor: opts.usbVersionMajor,
    usbVersionMinor: opts.usbVersionMinor,
    usbVersionSubminor: opts.usbVersionSubminor,
    configuration: opts.omitConfiguration || opts.useConfigurationsFallback ? null : cfg,
    configurations: opts.omitConfiguration ? [] : [cfg],
    devicePath: FAKE_PATH_MARKER,
    containerId: FAKE_CONTAINER_MARKER,
  };

  if (!opts.omitForget) {
    dev.forget = opts.forget ? vi.fn(opts.forget) : vi.fn<() => Promise<void>>(() => Promise.resolve());
  }

  for (const method of FORBIDDEN_USB_METHODS) {
    dev[method] = () => {
      throw new Error(`Forbidden USBDevice method called: ${method}`);
    };
  }

  Object.defineProperty(dev, 'serialNumber', {
    enumerable: false,
    configurable: true,
    get() {
      throw new Error(`Forbidden USBDevice.serialNumber read (${FAKE_SERIAL_MARKER})`);
    },
  });

  return dev as FakeUsbDevice;
}

export interface FakeHidDeviceOptions {
  vendorId: number;
  productId: number;
  productName?: string;
  collections?: HIDCollectionInfo[];
  forget?: (() => Promise<void>) | undefined;
  omitForget?: boolean;
}

export type FakeHidDevice = HIDDevice & {
  devicePath: string;
  containerId: string;
  forget: ReturnType<typeof vi.fn<() => Promise<void>>>;
};

export function makeFakeHidDevice(opts: FakeHidDeviceOptions): FakeHidDevice {
  const dev: Record<string, unknown> = {
    opened: false,
    vendorId: opts.vendorId,
    productId: opts.productId,
    productName: opts.productName ?? 'TestKeyboard',
    collections: opts.collections ?? [],
    devicePath: FAKE_PATH_MARKER,
    containerId: FAKE_CONTAINER_MARKER,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  };

  if (!opts.omitForget) {
    dev.forget = opts.forget ? vi.fn(opts.forget) : vi.fn<() => Promise<void>>(() => Promise.resolve());
  }

  for (const method of FORBIDDEN_HID_METHODS) {
    dev[method] = () => {
      throw new Error(`Forbidden HIDDevice method called: ${method}`);
    };
  }

  Object.defineProperty(dev, 'serialNumber', {
    enumerable: false,
    configurable: true,
    get() {
      throw new Error(`Forbidden HIDDevice.serialNumber read (${FAKE_SERIAL_MARKER})`);
    },
  });

  return dev as unknown as FakeHidDevice;
}

export interface FakeWebUsbApi {
  getDevices: ReturnType<typeof vi.fn<() => Promise<FakeUsbDevice[]>>>;
  requestDevice: ReturnType<typeof vi.fn<(options: { filters: unknown[] }) => Promise<FakeUsbDevice>>>;
}

export interface FakeWebHidApi {
  getDevices: ReturnType<typeof vi.fn<() => Promise<HIDDevice[]>>>;
  requestDevice: ReturnType<typeof vi.fn<(options?: HIDDeviceRequestOptions) => Promise<HIDDevice[]>>>;
}

export function installFakeWebUsb(usb: FakeWebUsbApi | undefined): () => void {
  const had = Object.prototype.hasOwnProperty.call(navigator, 'usb');
  const prev = Object.getOwnPropertyDescriptor(navigator, 'usb');
  Object.defineProperty(navigator, 'usb', {
    configurable: true,
    writable: true,
    value: usb,
  });
  return () => {
    if (had && prev) Object.defineProperty(navigator, 'usb', prev);
    else delete (navigator as unknown as { usb?: unknown }).usb;
  };
}

export function installFakeWebHid(hid: FakeWebHidApi | undefined): () => void {
  const had = Object.prototype.hasOwnProperty.call(navigator, 'hid');
  const prev = Object.getOwnPropertyDescriptor(navigator, 'hid');
  Object.defineProperty(navigator, 'hid', {
    configurable: true,
    writable: true,
    value: hid,
  });
  return () => {
    if (had && prev) Object.defineProperty(navigator, 'hid', prev);
    else delete (navigator as unknown as { hid?: unknown }).hid;
  };
}

function bootKeyboardInterfaces(): FakeUsbInterface[] {
  return [
    {
      interfaceNumber: 0,
      alternates: [
        {
          interfaceClass: 3,
          interfaceSubclass: 1,
          interfaceProtocol: 1,
          endpoints: [{ direction: 'in', type: 'interrupt', packetSize: 8 }],
        },
      ],
    },
  ];
}

function vendorReport64(reportId = 0): HIDReportInfo[] {
  return [{ reportId, items: [{ reportSize: 8, reportCount: 64 }] }];
}

export interface FakeBoardPreset {
  usb: FakeUsbDevice;
  hidDevices: FakeHidDevice[];
}

export const FAKE_PRESETS = {
  plainKeyboard(): FakeBoardPreset {
    return {
      usb: makeFakeUsbDevice({
        vendorId: 0x046d,
        productId: 0xc31c,
        manufacturerName: 'Logitech',
        productName: 'USB Keyboard',
        usbVersionMajor: 2,
        usbVersionMinor: 0,
        usbVersionSubminor: 0,
        interfaces: bootKeyboardInterfaces(),
      }),
      hidDevices: [],
    };
  },

  heBoard(): FakeBoardPreset {
    return {
      usb: makeFakeUsbDevice({
        vendorId: 0x1ca6,
        productId: 0x300d,
        manufacturerName: 'Everglide',
        productName: 'AE64 Max',
        deviceVersionMajor: 1,
        deviceVersionMinor: 2,
        deviceVersionSubminor: 3,
        usbVersionMajor: 2,
        usbVersionMinor: 0,
        usbVersionSubminor: 0,
        interfaces: [
          ...bootKeyboardInterfaces(),
          {
            interfaceNumber: 1,
            alternates: [
              {
                interfaceClass: 3,
                interfaceSubclass: 0,
                interfaceProtocol: 0,
                endpoints: [
                  { direction: 'in', type: 'interrupt', packetSize: 64 },
                  { direction: 'out', type: 'interrupt', packetSize: 64 },
                ],
              },
            ],
          },
        ],
      }),
      hidDevices: [
        makeFakeHidDevice({
          vendorId: 0x1ca6,
          productId: 0x300d,
          productName: 'AE64 Max',
          collections: [
            {
              usagePage: 0xffb0,
              usage: 0x01,
              inputReports: vendorReport64(0),
              outputReports: vendorReport64(0),
              featureReports: [],
              children: [],
            },
          ],
        }),
      ],
    };
  },

  viaBoard(): FakeBoardPreset {
    return {
      usb: makeFakeUsbDevice({
        vendorId: 0x3434,
        productId: 0x0123,
        manufacturerName: 'Keychron',
        productName: 'Keychron Q1',
        usbVersionMajor: 2,
        usbVersionMinor: 0,
        usbVersionSubminor: 0,
        interfaces: bootKeyboardInterfaces(),
      }),
      hidDevices: [
        makeFakeHidDevice({
          vendorId: 0x3434,
          productId: 0x0123,
          productName: 'Keychron Q1',
          collections: [
            {
              usagePage: 0xff60,
              usage: 0x61,
              inputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: 32 }] }],
              outputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: 32 }] }],
              featureReports: [],
              children: [],
            },
          ],
        }),
      ],
    };
  },

  unknownMaker(): FakeBoardPreset {
    return {
      usb: makeFakeUsbDevice({
        vendorId: 0x046d,
        productId: 0xc339,
        manufacturerName: 'OtherMaker',
        productName: 'Custom Mechanical',
        usbVersionMajor: 2,
        usbVersionMinor: 0,
        usbVersionSubminor: 0,
        interfaces: bootKeyboardInterfaces(),
      }),
      hidDevices: [
        makeFakeHidDevice({
          vendorId: 0x046d,
          productId: 0xc339,
          productName: 'Custom Mechanical',
          collections: [
            {
              usagePage: 0xff00,
              usage: 0x01,
              inputReports: vendorReport64(1),
              outputReports: vendorReport64(1),
              featureReports: [],
              children: [],
            },
          ],
        }),
      ],
    };
  },

  receiver(): FakeBoardPreset {
    return {
      usb: makeFakeUsbDevice({
        vendorId: 0x1ca6,
        productId: 0x4001,
        manufacturerName: 'Everglide',
        productName: '2.4G Wireless Receiver',
        usbVersionMajor: 2,
        usbVersionMinor: 0,
        usbVersionSubminor: 0,
        interfaces: bootKeyboardInterfaces(),
      }),
      hidDevices: [
        makeFakeHidDevice({
          vendorId: 0x1ca6,
          productId: 0x4001,
          productName: '2.4G Wireless Receiver',
          collections: [
            {
              usagePage: 0xff80,
              usage: 0x01,
              inputReports: vendorReport64(0),
              outputReports: vendorReport64(0),
              featureReports: [],
              children: [],
            },
          ],
        }),
      ],
    };
  },

  platformNew(): FakeBoardPreset {
    return {
      usb: makeFakeUsbDevice({
        vendorId: 0x2e3c,
        productId: 0x5750,
        manufacturerName: 'NewBrand',
        productName: 'NewHE 65',
        usbVersionMajor: 2,
        usbVersionMinor: 0,
        usbVersionSubminor: 0,
        interfaces: bootKeyboardInterfaces(),
      }),
      hidDevices: [
        makeFakeHidDevice({
          vendorId: 0x2e3c,
          productId: 0x5750,
          productName: 'NewHE 65',
          collections: [
            {
              usagePage: 0xffb0,
              usage: 0x01,
              inputReports: vendorReport64(0),
              outputReports: vendorReport64(0),
              featureReports: [],
              children: [],
            },
          ],
        }),
      ],
    };
  },

  mouseReceiver(): FakeBoardPreset {
    return {
      usb: makeFakeUsbDevice({
        vendorId: 0x373b,
        productId: 0x11fe,
        manufacturerName: 'DongleCo',
        productName: '2.4G Mouse Receiver',
        usbVersionMajor: 2,
        usbVersionMinor: 0,
        usbVersionSubminor: 0,
        interfaces: [
          ...bootKeyboardInterfaces(),
          {
            interfaceNumber: 1,
            alternates: [
              {
                interfaceClass: 3,
                interfaceSubclass: 1,
                interfaceProtocol: 2,
                endpoints: [{ direction: 'in', type: 'interrupt', packetSize: 16 }],
              },
            ],
          },
        ],
      }),
      hidDevices: [
        makeFakeHidDevice({
          vendorId: 0x373b,
          productId: 0x11fe,
          productName: '2.4G Mouse Receiver',
          collections: [
            {
              usagePage: 0xffa0,
              usage: 0x01,
              inputReports: [{ reportId: 1, items: [{ reportSize: 8, reportCount: 32 }] }],
              outputReports: [],
              featureReports: [],
              children: [],
            },
          ],
        }),
      ],
    };
  },
};
