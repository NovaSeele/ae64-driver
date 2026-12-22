import { cleanText } from './sanitize';
import { KBI_SCHEMA } from './types';
import type {
  KbiCollection,
  KbiDevice,
  KbiEndpoint,
  KbiHid,
  KbiInterface,
  KbiReport,
  KbiReportSize,
} from './types';
import { kbiVerdict } from './verdict';

const MAX_INTERFACES = 32;
const MAX_ENDPOINTS = 64;
const MAX_COLLECTIONS = 64;
const MAX_REPORT_SIZES = 512;
const VERSION_RE = /^\d{1,3}\.\d{1,2}\.\d{1,2}$/;

const pad2 = (n: number): string => String(n).padStart(2, '0');
const hex4 = (n: number): string => (n & 0xffff).toString(16).toUpperCase().padStart(4, '0');

function clampInt(v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return min;
  const n = Math.trunc(v);
  return n < min ? min : n > max ? max : n;
}

function clampNullableByte(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const n = Math.trunc(v);
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

function cleanVersion(v: unknown, fallback: string): string;
function cleanVersion(v: unknown, fallback: null): string | null;
function cleanVersion(v: unknown, fallback: string | null): string | null {
  if (typeof v !== 'string') return fallback;
  const trimmed = v.trim();
  return VERSION_RE.test(trimmed) ? trimmed : fallback;
}

function resolveAppVersion(): string {
  const raw = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
  const cleaned = raw.replace(/[^0-9A-Za-z.+-]/g, '').slice(0, 64);
  return cleaned || '0.0.0';
}

function matchOs(s: string): KbiReport['os'] | null {
  const low = s.toLowerCase();
  if (!low) return null;
  if (low.includes('android')) return 'other';
  if (low.includes('win')) return 'windows';
  if (low.includes('mac') || low.includes('darwin')) return 'macos';
  if (low.includes('linux')) return 'linux';
  return null;
}

function detectOs(): KbiReport['os'] {
  if (typeof navigator === 'undefined') return 'other';
  const uaData = (navigator as { userAgentData?: { platform?: string } }).userAgentData;
  return (
    matchOs(uaData?.platform ?? '')
    ?? matchOs(navigator.platform ?? '')
    ?? matchOs(navigator.userAgent ?? '')
    ?? 'other'
  );
}

function sanitizeEndpoints(list: readonly KbiEndpoint[] | undefined, budget: { left: number }): KbiEndpoint[] {
  if (!Array.isArray(list) || budget.left <= 0) return [];
  const out: KbiEndpoint[] = [];
  for (const e of list) {
    if (budget.left <= 0) break;
    if (!e || (e.direction !== 'in' && e.direction !== 'out')) continue;
    if (e.type !== 'bulk' && e.type !== 'interrupt' && e.type !== 'isochronous') continue;
    out.push({
      direction: e.direction,
      type: e.type,
      packetSize: clampInt(e.packetSize, 0, 65535),
    });
    budget.left -= 1;
  }
  return out;
}

function sanitizeInterfaces(list: readonly KbiInterface[]): KbiInterface[] {
  const sorted = [...list]
    .map((i) => ({
      number: clampInt(i.number, 0, 255),
      class: clampNullableByte(i.class),
      subclass: clampNullableByte(i.subclass),
      protocol: clampNullableByte(i.protocol),
      rawEndpoints: i.endpoints,
    }))
    .sort((a, b) => a.number - b.number)
    .slice(0, MAX_INTERFACES);

  const budget = { left: MAX_ENDPOINTS };
  return sorted.map((i) => ({
    number: i.number,
    class: i.class,
    subclass: i.subclass,
    protocol: i.protocol,
    endpoints: sanitizeEndpoints(i.rawEndpoints, budget),
  }));
}

function sanitizeReportSizes(list: readonly KbiReportSize[] | undefined): KbiReportSize[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((r) => ({
      id: clampInt(r.id, 0, 255),
      bytes: typeof r.bytes === 'number' && Number.isFinite(r.bytes)
        ? clampInt(Math.ceil(r.bytes), 0, 65535)
        : 0,
    }))
    .sort((a, b) => a.id - b.id || a.bytes - b.bytes);
}

function takeBudget(list: readonly KbiReportSize[], budget: { left: number }): KbiReportSize[] {
  if (budget.left <= 0 || list.length === 0) return [];
  if (list.length <= budget.left) {
    budget.left -= list.length;
    return [...list];
  }
  const taken = list.slice(0, budget.left);
  budget.left = 0;
  return taken;
}

function sanitizeCollections(hid: KbiHid, list: readonly KbiCollection[]): KbiCollection[] {
  if (hid === 'skipped' || hid === 'empty') return [];
  const prepared = list
    .map((c) => {
      const col: KbiCollection = {
        usagePage: clampInt(c.usagePage, 0, 65535),
        usage: clampInt(c.usage, 0, 65535),
        inputs: sanitizeReportSizes(c.inputs),
        outputs: sanitizeReportSizes(c.outputs),
        features: sanitizeReportSizes(c.features),
      };
      return { col, json: JSON.stringify(col) };
    })
    .sort((a, b) =>
      a.col.usagePage - b.col.usagePage
      || a.col.usage - b.col.usage
      || (a.json < b.json ? -1 : a.json > b.json ? 1 : 0),
    )
    .slice(0, MAX_COLLECTIONS);

  const budget = { left: MAX_REPORT_SIZES };
  return prepared.map(({ col }) => ({
    usagePage: col.usagePage,
    usage: col.usage,
    inputs: takeBudget(col.inputs, budget),
    outputs: takeBudget(col.outputs, budget),
    features: takeBudget(col.features, budget),
  }));
}

export function buildReport(input: {
  source: KbiReport['source'];
  device: KbiDevice;
  interfaces: readonly KbiInterface[];
  hid: KbiHid;
  collections: readonly KbiCollection[];
  model: string;
  software: string;
  now?: Date;
}): KbiReport {
  const now = input.now ?? new Date();
  const hid: KbiHid = input.source === 'desktop' ? 'full' : (input.hid === 'full' ? 'read' : input.hid);
  const device: KbiDevice = {
    vendorId: clampInt(input.device.vendorId, 0, 65535),
    productId: clampInt(input.device.productId, 0, 65535),
    maker: cleanText(input.device.maker, 128),
    product: cleanText(input.device.product, 128),
    deviceVersion: cleanVersion(input.device.deviceVersion, '0.0.0'),
    usbVersion: cleanVersion(input.device.usbVersion, null),
  };
  const interfaces = sanitizeInterfaces(input.interfaces);
  const collections = sanitizeCollections(hid, input.collections);
  const verdict = kbiVerdict(device.vendorId, hid, collections);
  return {
    schema: KBI_SCHEMA,
    app: resolveAppVersion(),
    source: input.source,
    os: detectOs(),
    createdAt: now.toISOString(),
    device,
    interfaces,
    hid,
    collections,
    verdict,
    user: {
      model: cleanText(input.model, 80),
      software: cleanText(input.software, 200),
    },
  };
}

export function reportFile(r: KbiReport): { name: string; body: string } {
  const parsed = new Date(r.createdAt);
  const d = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const date = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  const name = `everdriver-info-${hex4(r.device.vendorId)}-${hex4(r.device.productId)}-${date}-${time}.json`;
  return { name, body: JSON.stringify(r) };
}
