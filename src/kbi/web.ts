import { cleanText } from './sanitize';
import type { KbiCollection, KbiDevice, KbiEndpoint, KbiInterface, KbiReportSize } from './types';

export interface KbiPicked {
  device: KbiDevice;
  interfaces: KbiInterface[];
}

export interface KbiWebSession {
  pickUsb(wide: boolean): Promise<KbiPicked | null>;
  readChannels(): Promise<KbiCollection[]>;
  dispose(): Promise<void>;
}

interface WebUsbEndpoint {
  readonly direction?: string;
  readonly type?: string;
  readonly packetSize?: number;
}

interface WebUsbAlternateInterface {
  readonly interfaceClass?: number;
  readonly interfaceSubclass?: number;
  readonly interfaceProtocol?: number;
  readonly endpoints?: readonly WebUsbEndpoint[];
}

interface WebUsbInterface {
  readonly interfaceNumber?: number;
  readonly alternate?: WebUsbAlternateInterface | null;
  readonly alternates?: readonly WebUsbAlternateInterface[];
}

interface WebUsbConfiguration {
  readonly interfaces?: readonly WebUsbInterface[];
}

interface WebUsbDevice {
  readonly vendorId: number;
  readonly productId: number;
  readonly manufacturerName?: string | null;
  readonly productName?: string | null;
  readonly deviceVersionMajor?: number;
  readonly deviceVersionMinor?: number;
  readonly deviceVersionSubminor?: number;
  readonly usbVersionMajor?: number;
  readonly usbVersionMinor?: number;
  readonly usbVersionSubminor?: number;
  readonly configuration?: WebUsbConfiguration | null;
  readonly configurations?: readonly WebUsbConfiguration[];
  forget?: () => Promise<void>;
}

interface WebUsbFilter {
  classCode?: number;
  subclassCode?: number;
  protocolCode?: number;
}

interface WebUsb {
  getDevices(): Promise<WebUsbDevice[]>;
  requestDevice(options: { filters: WebUsbFilter[] }): Promise<WebUsbDevice>;
}

function getUsb(): WebUsb | null {
  if (typeof navigator === 'undefined') return null;
  const usb = (navigator as unknown as { usb?: WebUsb }).usb;
  if (!usb || typeof usb.getDevices !== 'function' || typeof usb.requestDevice !== 'function') return null;
  return usb;
}

function getHid(): HID | null {
  if (typeof navigator === 'undefined') return null;
  const hid = navigator.hid as HID | undefined;
  if (!hid || typeof hid.requestDevice !== 'function') return null;
  return hid;
}

function isNotFoundError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'NotFoundError';
}

function vidPidKey(vid: number, pid: number): string {
  return `${vid}:${pid}`;
}

async function forgetSafe(d: { forget?: () => Promise<void> } | null | undefined): Promise<void> {
  if (!d || typeof d.forget !== 'function') return;
  try {
    await d.forget();
  } catch {
    // W7: missing or failing forget is ignored.
  }
}

function clampInt(v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return min;
  const n = Math.trunc(v);
  return n < min ? min : n > max ? max : n;
}

function nullableByte(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const n = Math.trunc(v);
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

function formatVersion(major: unknown, minor: unknown, sub: unknown): string {
  return `${clampInt(major, 0, 255)}.${clampInt(minor, 0, 99)}.${clampInt(sub, 0, 99)}`;
}

function parseUsbDevice(dev: WebUsbDevice): KbiPicked {
  const hasUsbVer = typeof dev.usbVersionMajor === 'number' && Number.isFinite(dev.usbVersionMajor);
  const device: KbiDevice = {
    vendorId: clampInt(dev.vendorId, 0, 65535),
    productId: clampInt(dev.productId, 0, 65535),
    maker: cleanText(dev.manufacturerName ?? '', 128),
    product: cleanText(dev.productName ?? '', 128),
    deviceVersion: formatVersion(dev.deviceVersionMajor, dev.deviceVersionMinor, dev.deviceVersionSubminor),
    usbVersion: hasUsbVer
      ? formatVersion(dev.usbVersionMajor, dev.usbVersionMinor, dev.usbVersionSubminor)
      : null,
  };

  const cfg = dev.configuration ?? dev.configurations?.[0];
  const rawInterfaces = Array.isArray(cfg?.interfaces) ? cfg.interfaces : [];
  const interfaces: KbiInterface[] = rawInterfaces
    .map((iface, idx) => {
      const alt = iface?.alternates?.[0] ?? iface?.alternate ?? undefined;
      const endpoints: KbiEndpoint[] = [];
      if (Array.isArray(alt?.endpoints)) {
        for (const ep of alt.endpoints) {
          if (!ep || (ep.direction !== 'in' && ep.direction !== 'out')) continue;
          if (ep.type !== 'bulk' && ep.type !== 'interrupt' && ep.type !== 'isochronous') continue;
          endpoints.push({
            direction: ep.direction,
            type: ep.type,
            packetSize: clampInt(ep.packetSize, 0, 65535),
          });
        }
      }
      return {
        number: clampInt(iface?.interfaceNumber ?? idx, 0, 255),
        class: nullableByte(alt?.interfaceClass),
        subclass: nullableByte(alt?.interfaceSubclass),
        protocol: nullableByte(alt?.interfaceProtocol),
        endpoints,
      };
    })
    .sort((a, b) => a.number - b.number);

  return { device, interfaces };
}

function reportByteSize(report: HIDReportInfo): number {
  if (!Array.isArray(report.items)) return 0;
  let bits = 0;
  for (const item of report.items) {
    const size = typeof item?.reportSize === 'number' && Number.isFinite(item.reportSize) && item.reportSize > 0
      ? Math.trunc(item.reportSize)
      : 0;
    const count = typeof item?.reportCount === 'number' && Number.isFinite(item.reportCount) && item.reportCount > 0
      ? Math.trunc(item.reportCount)
      : 0;
    bits += size * count;
  }
  return bits > 0 ? Math.min(65535, Math.ceil(bits / 8)) : 0;
}

function mergeReports(reports: readonly HIDReportInfo[] | undefined, target: Map<number, number>): void {
  if (!Array.isArray(reports)) return;
  for (const r of reports) {
    if (!r || typeof r !== 'object') continue;
    const id = clampInt(r.reportId ?? 0, 0, 255);
    const bytes = reportByteSize(r);
    const prev = target.get(id);
    if (prev === undefined || bytes > prev) target.set(id, bytes);
  }
}

function collectSubtreeReports(
  col: HIDCollectionInfo,
  inputs: Map<number, number>,
  outputs: Map<number, number>,
  features: Map<number, number>,
  seen: Set<HIDCollectionInfo>,
): void {
  if (seen.has(col)) return;
  seen.add(col);
  mergeReports(col.inputReports, inputs);
  mergeReports(col.outputReports, outputs);
  mergeReports(col.featureReports, features);
  if (Array.isArray(col.children)) {
    for (const child of col.children) {
      if (child && typeof child === 'object') {
        collectSubtreeReports(child, inputs, outputs, features, seen);
      }
    }
  }
}

function mapToReportSizes(map: Map<number, number>): KbiReportSize[] {
  return Array.from(map, ([id, bytes]) => ({ id, bytes })).sort((a, b) => a.id - b.id);
}

function mergeHidCollections(devices: readonly HIDDevice[]): KbiCollection[] {
  const prepared: { col: KbiCollection; json: string }[] = [];
  for (const d of devices) {
    if (!Array.isArray(d.collections)) continue;
    for (const top of d.collections) {
      if (!top || typeof top !== 'object') continue;
      const inputs = new Map<number, number>();
      const outputs = new Map<number, number>();
      const features = new Map<number, number>();
      collectSubtreeReports(top, inputs, outputs, features, new Set());
      const col: KbiCollection = {
        usagePage: clampInt(top.usagePage ?? 0, 0, 65535),
        usage: clampInt(top.usage ?? 0, 0, 65535),
        inputs: mapToReportSizes(inputs),
        outputs: mapToReportSizes(outputs),
        features: mapToReportSizes(features),
      };
      prepared.push({ col, json: JSON.stringify(col) });
    }
  }
  prepared.sort((a, b) =>
    a.col.usagePage - b.col.usagePage
    || a.col.usage - b.col.usage
    || (a.json < b.json ? -1 : a.json > b.json ? 1 : 0),
  );
  return prepared.map((p) => p.col);
}

export async function usbUsable(): Promise<boolean> {
  const usb = getUsb();
  // Chrome on Android has WebUSB but no WebHID: without the channel step, an empty answer there would be read as "no channel".
  if (!usb || !getHid()) return false;
  try {
    await usb.getDevices();
    return true;
  } catch {
    return false;
  }
}

export function startWebSession(): KbiWebSession {
  let disposed = false;
  let usbDevice: WebUsbDevice | null = null;
  let hidGrantedBefore: Set<string> | null = null;
  const hidToForget = new Set<HIDDevice>();

  return {
    async pickUsb(wide: boolean): Promise<KbiPicked | null> {
      if (disposed) return null;
      const usb = getUsb();
      if (!usb) throw new Error('WebUSB unavailable');
      const filters: WebUsbFilter[] = wide
        ? [{ classCode: 3 }]
        : [{ classCode: 3, subclassCode: 1, protocolCode: 1 }];

      // Call requestDevice before any await to keep click user activation.
      let dev: WebUsbDevice;
      try {
        dev = await usb.requestDevice({ filters });
      } catch (err) {
        if (isNotFoundError(err)) return null;
        throw err;
      }

      if (disposed) {
        await forgetSafe(dev);
        return null;
      }
      const prev = usbDevice;
      usbDevice = dev;
      if (prev && prev !== dev) {
        await forgetSafe(prev);
      }
      return parseUsbDevice(dev);
    },

    async readChannels(): Promise<KbiCollection[]> {
      if (disposed || !usbDevice) return [];
      const hid = getHid();
      if (!hid) throw new Error('WebHID unavailable');
      const { vendorId, productId } = usbDevice;

      if (hidGrantedBefore === null) {
        const existing = typeof hid.getDevices === 'function' ? await hid.getDevices() : [];
        hidGrantedBefore = new Set(existing.map((d) => vidPidKey(d.vendorId, d.productId)));
      }
      if (disposed) return [];

      let devices: HIDDevice[];
      try {
        devices = await hid.requestDevice({ filters: [{ vendorId, productId }] });
      } catch (err) {
        if (isNotFoundError(err)) return [];
        throw err;
      }

      const newlyGranted = devices.filter((d) => !hidGrantedBefore!.has(vidPidKey(d.vendorId, d.productId)));
      if (disposed) {
        await Promise.all(newlyGranted.map((d) => forgetSafe(d)));
        return [];
      }
      for (const d of newlyGranted) hidToForget.add(d);

      const matching = devices.filter((d) => d.vendorId === vendorId && d.productId === productId);
      if (matching.length === 0) return [];
      return mergeHidCollections(matching);
    },

    async dispose(): Promise<void> {
      disposed = true;
      const usb = usbDevice;
      usbDevice = null;
      const hids = Array.from(hidToForget);
      hidToForget.clear();
      await Promise.all([forgetSafe(usb), ...hids.map((d) => forgetSafe(d))]);
    },
  };
}
