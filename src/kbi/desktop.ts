import { desktopShell } from '../data/desktopClose';
import { cleanText } from './sanitize';
import type { KbiCollection, KbiDevice, KbiInterface, KbiReportSize } from './types';
import type { KbiPicked } from './web';

export interface KbiListed {
  id: string;
  vendorId: number;
  productId: number;
  name: string;
}

const DEPRIORITIZE_RE = /mouse|receiver|dongle/i;
const VERSION_RE = /^\d{1,3}\.\d{1,2}\.\d{1,2}$/;
const READ_TIMEOUT_MS = 10_000;
const SHELL_ERRORS: ReadonlySet<string> = new Set(['unknown-device', 'unplugged', 'failed']);

let readInFlight = false;

function toReadError(err: unknown): Error {
  const msg = typeof err === 'string'
    ? err
    : err instanceof Error
      ? err.message
      : '';
  return new Error(SHELL_ERRORS.has(msg) ? msg : 'failed');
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

function isDeprioritized(name: string): number {
  return DEPRIORITIZE_RE.test(name) ? 1 : 0;
}

function sanitizeReportSizes(list: unknown): KbiReportSize[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .map((r) => ({
      id: clampInt(r.id, 0, 255),
      bytes: clampInt(r.bytes, 0, 65535),
    }))
    .sort((a, b) => a.id - b.id || a.bytes - b.bytes);
}

export async function listKeyboards(): Promise<KbiListed[]> {
  const shell = desktopShell.get();
  if (!shell) return [];
  const raw = await shell.invoke('kbi_list');
  if (!Array.isArray(raw)) return [];
  const items: KbiListed[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    items.push({
      id: rec.id,
      vendorId: clampInt(rec.vendorId, 0, 65535),
      productId: clampInt(rec.productId, 0, 65535),
      name: cleanText(rec.name, 128),
    });
  }
  items.sort((a, b) =>
    isDeprioritized(a.name) - isDeprioritized(b.name)
    || a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    || a.vendorId - b.vendorId
    || a.productId - b.productId,
  );
  return items;
}

function parseReadResult(raw: unknown): KbiPicked & { collections: KbiCollection[] } {
  if (!raw || typeof raw !== 'object') throw new Error('failed');
  const rec = raw as Record<string, unknown>;
  const rawDev = (rec.device && typeof rec.device === 'object' ? rec.device : {}) as Record<string, unknown>;
  const devVer = typeof rawDev.deviceVersion === 'string' && VERSION_RE.test(rawDev.deviceVersion.trim())
    ? rawDev.deviceVersion.trim()
    : '0.0.0';
  const usbVer = typeof rawDev.usbVersion === 'string' && VERSION_RE.test(rawDev.usbVersion.trim())
    ? rawDev.usbVersion.trim()
    : null;

  const device: KbiDevice = {
    vendorId: clampInt(rawDev.vendorId, 0, 65535),
    productId: clampInt(rawDev.productId, 0, 65535),
    maker: cleanText(rawDev.maker, 128),
    product: cleanText(rawDev.product, 128),
    deviceVersion: devVer,
    usbVersion: usbVer,
  };

  const interfaces: KbiInterface[] = (Array.isArray(rec.interfaces) ? rec.interfaces : [])
    .filter((i): i is Record<string, unknown> => typeof i === 'object' && i !== null)
    .map((i) => ({
      number: clampInt(i.number, 0, 255),
      class: nullableByte(i.class),
      subclass: nullableByte(i.subclass),
      protocol: nullableByte(i.protocol),
      endpoints: [],
    }))
    .sort((a, b) => a.number - b.number);

  const collections: KbiCollection[] = (Array.isArray(rec.collections) ? rec.collections : [])
    .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
    .map((c) => ({
      usagePage: clampInt(c.usagePage, 0, 65535),
      usage: clampInt(c.usage, 0, 65535),
      inputs: sanitizeReportSizes(c.inputs),
      outputs: sanitizeReportSizes(c.outputs),
      features: sanitizeReportSizes(c.features),
    }));

  return { device, interfaces, collections };
}

export function readKeyboard(
  id: string,
  opts?: { timeoutMs?: number },
): Promise<KbiPicked & { collections: KbiCollection[] }> {
  if (readInFlight) return Promise.reject(new Error('busy'));
  const shell = desktopShell.get();
  if (!shell) return Promise.reject(new Error('failed'));

  readInFlight = true;
  const timeoutMs = opts?.timeoutMs ?? READ_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('failed'));
    }, timeoutMs);

    let rawPromise: Promise<unknown>;
    try {
      rawPromise = Promise.resolve(shell.invoke('kbi_read', { id }));
    } catch (err) {
      clearTimeout(timer);
      settled = true;
      readInFlight = false;
      reject(toReadError(err));
      return;
    }

    rawPromise.then(
      (raw) => {
        readInFlight = false;
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        try {
          resolve(parseReadResult(raw));
        } catch (err) {
          reject(toReadError(err));
        }
      },
      (err) => {
        readInFlight = false;
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(toReadError(err));
      },
    );
  });
}
