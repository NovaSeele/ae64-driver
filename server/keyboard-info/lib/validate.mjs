// Strict validation of kbi/1 reports per CONTRACT §1 and DESIGN §9 V2.

import { cleanText } from './sanitize.mjs';
import { computeVerdict } from './verdict.mjs';

const SCHEMA = 'kbi/1';
export const SWITCH_LIST_SCHEMA = 'everdriver.switch-list/1';
export const SWITCH_SHAPE_SCHEMA = 'everdriver.switch-shape/1';
const SOURCES = new Set(['web', 'desktop']);
const OS_LIST = new Set(['windows', 'macos', 'linux', 'other']);
const HIDS = new Set(['full', 'read', 'empty', 'skipped']);
const VERDICTS = new Set(['receiver', 'platform', 'platform-new', 'via', 'vendor', 'none', 'unknown']);
const DIRECTIONS = new Set(['in', 'out']);
const ENDPOINT_TYPES = new Set(['bulk', 'interrupt', 'isochronous']);

const APP_RE = /^[0-9A-Za-z.+-]{1,64}$/;
const VERSION_RE = /^\d{1,3}\.\d{1,2}\.\d{1,2}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BOARD_RE = /^[0-9a-f]{8}$/;
const VID_PID_RE = /^[0-9a-fA-F]{4}:[0-9a-fA-F]{4}$/;
const HOST_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

const ROOT_KEYS = ['schema', 'app', 'source', 'os', 'createdAt', 'device', 'interfaces', 'hid', 'collections', 'verdict', 'user'];
const SWITCH_LIST_KEYS = ['schema', 'app', 'source', 'createdAt', 'board', 'vidPid', 'kind', 'from', 'rows'];
const SWITCH_SHAPE_KEYS = ['schema', 'app', 'source', 'createdAt', 'board', 'vidPid', 'kind', 'from', 'names'];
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

const MAX_SWITCH_KIND = 60;
const MAX_SWITCH_FROM = 80;
const MAX_SWITCH_ROWS = 400;
const MAX_SWITCH_NAME = 40;
const MAX_SWITCH_GROUP = 60;
const MAX_SWITCH_COLOUR = 60;
const MAX_SHAPE_STORES = 60;
const MAX_SHAPE_FIELDS = 60;
const MAX_SHAPE_NAME = 80;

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

function validateSwitchEnvelope(input) {
  if (typeof input.app !== 'string' || !APP_RE.test(input.app)) return null;
  if (typeof input.source !== 'string' || !SOURCES.has(input.source)) return null;
  if (!isValidIsoDate(input.createdAt)) return null;
  if (typeof input.board !== 'string' || !BOARD_RE.test(input.board)) return null;
  if (input.vidPid !== null && (typeof input.vidPid !== 'string' || !VID_PID_RE.test(input.vidPid))) {
    return null;
  }
  if (typeof input.kind !== 'string' || input.kind.length > MAX_SWITCH_KIND) return null;
  if (
    typeof input.from !== 'string' ||
    input.from.length > MAX_SWITCH_FROM ||
    (input.from !== '' && !HOST_RE.test(input.from))
  ) {
    return null;
  }
  return {
    schema: input.schema,
    app: input.app,
    source: input.source,
    createdAt: input.createdAt,
    board: input.board,
    vidPid: input.vidPid === null ? null : input.vidPid.toUpperCase(),
    kind: cleanText(input.kind, MAX_SWITCH_KIND),
    from: input.from.toLowerCase(),
  };
}

/**
 * Validate and normalize an `everdriver.switch-list/1` or `everdriver.switch-shape/1` payload.
 * Returns `{ ok: true, report }` or `{ ok: false, error: 'invalid_report' }`.
 */
export function validateSwitchReport(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'schema')) {
    return { ok: false, error: 'invalid_report' };
  }

  if (input.schema === SWITCH_LIST_SCHEMA) {
    if (!isPlainObjectWithExactKeys(input, SWITCH_LIST_KEYS)) {
      return { ok: false, error: 'invalid_report' };
    }
    const env = validateSwitchEnvelope(input);
    if (!env) return { ok: false, error: 'invalid_report' };

    if (!Array.isArray(input.rows) || input.rows.length < 1 || input.rows.length > MAX_SWITCH_ROWS) {
      return { ok: false, error: 'invalid_report' };
    }

    const rows = [];
    for (let i = 0; i < input.rows.length; i++) {
      const r = input.rows[i];
      if (!Array.isArray(r) || r.length < 4 || r.length > 6) {
        return { ok: false, error: 'invalid_report' };
      }
      if (
        !isIntInRange(r[0], 0, 65535) ||
        !isIntInRange(r[1], 0, 65535) ||
        !isIntInRange(r[2], 0, 65535)
      ) {
        return { ok: false, error: 'invalid_report' };
      }
      if (typeof r[3] !== 'string' || r[3].length > MAX_SWITCH_NAME) {
        return { ok: false, error: 'invalid_report' };
      }
      let group = '';
      if (r.length >= 5) {
        if (typeof r[4] !== 'string' || r[4].length > MAX_SWITCH_GROUP) {
          return { ok: false, error: 'invalid_report' };
        }
        group = cleanText(r[4], MAX_SWITCH_GROUP);
      }
      let colour = '';
      if (r.length === 6) {
        if (typeof r[5] !== 'string' || r[5].length > MAX_SWITCH_COLOUR) {
          return { ok: false, error: 'invalid_report' };
        }
        colour = cleanText(r[5], MAX_SWITCH_COLOUR);
      }
      rows.push([r[0] + 0, r[1] + 0, r[2] + 0, cleanText(r[3], MAX_SWITCH_NAME), group, colour]);
    }

    return { ok: true, report: { ...env, rows } };
  }

  if (input.schema === SWITCH_SHAPE_SCHEMA) {
    if (!isPlainObjectWithExactKeys(input, SWITCH_SHAPE_KEYS)) {
      return { ok: false, error: 'invalid_report' };
    }
    const env = validateSwitchEnvelope(input);
    if (!env) return { ok: false, error: 'invalid_report' };

    const rawNames = input.names;
    if (rawNames === null || typeof rawNames !== 'object' || Array.isArray(rawNames)) {
      return { ok: false, error: 'invalid_report' };
    }
    const storeKeys = Object.keys(rawNames);
    if (storeKeys.length > MAX_SHAPE_STORES) {
      return { ok: false, error: 'invalid_report' };
    }

    const storeMap = new Map();
    for (let i = 0; i < storeKeys.length; i++) {
      const rawStore = storeKeys[i];
      if (rawStore.length > MAX_SHAPE_NAME) {
        return { ok: false, error: 'invalid_report' };
      }
      const rawFields = rawNames[rawStore];
      if (!Array.isArray(rawFields) || rawFields.length > MAX_SHAPE_FIELDS) {
        return { ok: false, error: 'invalid_report' };
      }
      const cleanedFields = [];
      for (let j = 0; j < rawFields.length; j++) {
        const f = rawFields[j];
        if (typeof f !== 'string' || f.length > MAX_SHAPE_NAME) {
          return { ok: false, error: 'invalid_report' };
        }
        cleanedFields.push(cleanText(f, MAX_SHAPE_NAME));
      }
      const cleanStore = cleanText(rawStore, MAX_SHAPE_NAME);
      const prev = storeMap.get(cleanStore);
      if (prev) {
        const merged = Array.from(new Set([...prev, ...cleanedFields]));
        if (merged.length > MAX_SHAPE_FIELDS) merged.length = MAX_SHAPE_FIELDS;
        storeMap.set(cleanStore, merged);
      } else {
        storeMap.set(cleanStore, cleanedFields);
      }
    }

    const names = Object.create(null);
    for (const storeName of [...storeMap.keys()].sort(cmpStr)) {
      names[storeName] = storeMap.get(storeName).sort(cmpStr);
    }

    return { ok: true, report: { ...env, names } };
  }

  return { ok: false, error: 'invalid_report' };
}
