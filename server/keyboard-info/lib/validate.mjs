// Strict validation of kbi/1 reports per CONTRACT §1 and DESIGN §9 V2.

import { cleanText } from './sanitize.mjs';
import { computeVerdict } from './verdict.mjs';

const SCHEMA = 'kbi/1';
const SOURCES = new Set(['web', 'desktop']);
const OS_LIST = new Set(['windows', 'macos', 'linux', 'other']);
const HIDS = new Set(['full', 'read', 'empty', 'skipped']);
const VERDICTS = new Set(['receiver', 'platform', 'platform-new', 'via', 'vendor', 'none', 'unknown']);
const DIRECTIONS = new Set(['in', 'out']);
const ENDPOINT_TYPES = new Set(['bulk', 'interrupt', 'isochronous']);

const APP_RE = /^[0-9A-Za-z.+-]{1,64}$/;
const VERSION_RE = /^\d{1,3}\.\d{1,2}\.\d{1,2}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const ROOT_KEYS = ['schema', 'app', 'source', 'os', 'createdAt', 'device', 'interfaces', 'hid', 'collections', 'verdict', 'user'];
const DEVICE_KEYS = ['vendorId', 'productId', 'maker', 'product', 'deviceVersion', 'usbVersion'];
const IFACE_KEYS = ['number', 'class', 'subclass', 'protocol', 'endpoints'];
const ENDPOINT_KEYS = ['direction', 'type', 'packetSize'];
const COLLECTION_KEYS = ['usagePage', 'usage', 'inputs', 'outputs', 'features'];
const REPORT_SIZE_KEYS = ['id', 'bytes'];
const USER_KEYS = ['model', 'software'];

const MAX_MAKER = 128;
const MAX_PRODUCT = 128;
const MAX_MODEL = 80;
const MAX_SOFTWARE = 200;
const MAX_INTERFACES = 32;
const MAX_ENDPOINTS = 64;
const MAX_COLLECTIONS = 64;
const MAX_REPORT_SIZES = 512;

function isPlainObjectWithExactKeys(val, expectedKeys) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const keys = Object.keys(val);
  if (keys.length !== expectedKeys.length) return false;
  for (let i = 0; i < expectedKeys.length; i++) {
    if (!Object.hasOwn(val, expectedKeys[i])) return false;
  }
  return true;
}

function isIntInRange(val, min, max) {
  return typeof val === 'number' && Number.isInteger(val) && val >= min && val <= max;
}

function isNullOrIntInRange(val, min, max) {
  return val === null || isIntInRange(val, min, max);
}

function isValidIsoDate(val) {
  if (typeof val !== 'string' || !ISO_RE.test(val)) return false;
  const d = new Date(val);
  return !Number.isNaN(d.getTime()) && d.toISOString() === val;
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateReportSizes(arr, counter) {
  if (!Array.isArray(arr)) return null;
  if (counter.total + arr.length > MAX_REPORT_SIZES) return null;
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!isPlainObjectWithExactKeys(item, REPORT_SIZE_KEYS)) return null;
    if (!isIntInRange(item.id, 0, 255) || !isIntInRange(item.bytes, 0, 65535)) return null;
    out.push({ id: item.id + 0, bytes: item.bytes + 0 });
  }
  counter.total += arr.length;
  out.sort((a, b) => a.id - b.id || a.bytes - b.bytes);
  return out;
}

/**
 * Validate and normalize a parsed JSON value into a canonical kbi/1 report with
 * server-recomputed verdict. Returns `{ ok: true, report, verdict }` or `{ ok: false, error }`.
 */
export function validateReport(input) {
  if (!isPlainObjectWithExactKeys(input, ROOT_KEYS)) {
    return { ok: false, error: 'invalid_report' };
  }

  if (input.schema !== SCHEMA) return { ok: false, error: 'invalid_report' };
  if (typeof input.app !== 'string' || !APP_RE.test(input.app)) return { ok: false, error: 'invalid_report' };
  if (typeof input.source !== 'string' || !SOURCES.has(input.source)) return { ok: false, error: 'invalid_report' };
  if (typeof input.os !== 'string' || !OS_LIST.has(input.os)) return { ok: false, error: 'invalid_report' };
  if (!isValidIsoDate(input.createdAt)) return { ok: false, error: 'invalid_report' };
  if (typeof input.hid !== 'string' || !HIDS.has(input.hid)) return { ok: false, error: 'invalid_report' };
  if (typeof input.verdict !== 'string' || !VERDICTS.has(input.verdict)) return { ok: false, error: 'invalid_report' };

  // Source / hid compatibility (CONTRACT §1).
  if (input.source === 'desktop' && input.hid !== 'full') return { ok: false, error: 'invalid_report' };
  if (input.source === 'web' && input.hid === 'full') return { ok: false, error: 'invalid_report' };

  // Device
  const dev = input.device;
  if (!isPlainObjectWithExactKeys(dev, DEVICE_KEYS)) return { ok: false, error: 'invalid_report' };
  if (!isIntInRange(dev.vendorId, 0, 65535) || !isIntInRange(dev.productId, 0, 65535)) {
    return { ok: false, error: 'invalid_report' };
  }
  if (typeof dev.maker !== 'string' || dev.maker.length > MAX_MAKER) return { ok: false, error: 'invalid_report' };
  if (typeof dev.product !== 'string' || dev.product.length > MAX_PRODUCT) return { ok: false, error: 'invalid_report' };
  if (typeof dev.deviceVersion !== 'string' || !VERSION_RE.test(dev.deviceVersion)) {
    return { ok: false, error: 'invalid_report' };
  }
  if (dev.usbVersion !== null && (typeof dev.usbVersion !== 'string' || !VERSION_RE.test(dev.usbVersion))) {
    return { ok: false, error: 'invalid_report' };
  }

  // Interfaces
  if (!Array.isArray(input.interfaces) || input.interfaces.length > MAX_INTERFACES) {
    return { ok: false, error: 'invalid_report' };
  }
  let endpointCount = 0;
  const interfaces = [];
  for (let i = 0; i < input.interfaces.length; i++) {
    const iface = input.interfaces[i];
    if (!isPlainObjectWithExactKeys(iface, IFACE_KEYS)) return { ok: false, error: 'invalid_report' };
    if (
      !isIntInRange(iface.number, 0, 255) ||
      !isNullOrIntInRange(iface.class, 0, 255) ||
      !isNullOrIntInRange(iface.subclass, 0, 255) ||
      !isNullOrIntInRange(iface.protocol, 0, 255)
    ) {
      return { ok: false, error: 'invalid_report' };
    }
    if (!Array.isArray(iface.endpoints)) return { ok: false, error: 'invalid_report' };
    endpointCount += iface.endpoints.length;
    if (endpointCount > MAX_ENDPOINTS) return { ok: false, error: 'invalid_report' };

    const endpoints = [];
    for (let j = 0; j < iface.endpoints.length; j++) {
      const ep = iface.endpoints[j];
      if (!isPlainObjectWithExactKeys(ep, ENDPOINT_KEYS)) return { ok: false, error: 'invalid_report' };
      if (typeof ep.direction !== 'string' || !DIRECTIONS.has(ep.direction)) return { ok: false, error: 'invalid_report' };
      if (typeof ep.type !== 'string' || !ENDPOINT_TYPES.has(ep.type)) return { ok: false, error: 'invalid_report' };
      if (!isIntInRange(ep.packetSize, 0, 65535)) return { ok: false, error: 'invalid_report' };
      endpoints.push({
        direction: ep.direction,
        type: ep.type,
        packetSize: ep.packetSize + 0,
      });
    }

    interfaces.push({
      number: iface.number + 0,
      class: iface.class === null ? null : iface.class + 0,
      subclass: iface.subclass === null ? null : iface.subclass + 0,
      protocol: iface.protocol === null ? null : iface.protocol + 0,
      endpoints,
    });
  }
  interfaces.sort((a, b) => a.number - b.number);

  // Collections
  if (!Array.isArray(input.collections) || input.collections.length > MAX_COLLECTIONS) {
    return { ok: false, error: 'invalid_report' };
  }
  if ((input.hid === 'skipped' || input.hid === 'empty') && input.collections.length > 0) {
    return { ok: false, error: 'invalid_report' };
  }
  const reportSizeCounter = { total: 0 };
  const collections = [];
  for (let i = 0; i < input.collections.length; i++) {
    const col = input.collections[i];
    if (!isPlainObjectWithExactKeys(col, COLLECTION_KEYS)) return { ok: false, error: 'invalid_report' };
    if (!isIntInRange(col.usagePage, 0, 65535) || !isIntInRange(col.usage, 0, 65535)) {
      return { ok: false, error: 'invalid_report' };
    }
    const inputs = validateReportSizes(col.inputs, reportSizeCounter);
    const outputs = validateReportSizes(col.outputs, reportSizeCounter);
    const features = validateReportSizes(col.features, reportSizeCounter);
    if (!inputs || !outputs || !features) return { ok: false, error: 'invalid_report' };
    collections.push({
      usagePage: col.usagePage + 0,
      usage: col.usage + 0,
      inputs,
      outputs,
      features,
    });
  }
  collections.sort(
    (a, b) =>
      a.usagePage - b.usagePage ||
      a.usage - b.usage ||
      cmpStr(JSON.stringify(a), JSON.stringify(b)),
  );

  // User
  const user = input.user;
  if (!isPlainObjectWithExactKeys(user, USER_KEYS)) return { ok: false, error: 'invalid_report' };
  if (typeof user.model !== 'string' || user.model.length > MAX_MODEL) return { ok: false, error: 'invalid_report' };
  if (typeof user.software !== 'string' || user.software.length > MAX_SOFTWARE) return { ok: false, error: 'invalid_report' };

  const device = {
    vendorId: dev.vendorId + 0,
    productId: dev.productId + 0,
    maker: cleanText(dev.maker, MAX_MAKER),
    product: cleanText(dev.product, MAX_PRODUCT),
    deviceVersion: dev.deviceVersion,
    usbVersion: dev.usbVersion,
  };

  const verdict = computeVerdict(device.vendorId, input.hid, collections);

  const report = {
    schema: SCHEMA,
    app: input.app,
    source: input.source,
    os: input.os,
    createdAt: input.createdAt,
    device,
    interfaces,
    hid: input.hid,
    collections,
    verdict,
    user: {
      model: cleanText(user.model, MAX_MODEL),
      software: cleanText(user.software, MAX_SOFTWARE),
    },
  };

  return { ok: true, report, verdict };
}
