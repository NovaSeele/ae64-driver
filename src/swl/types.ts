// Shared constants, types and pure sanitisation helpers for SWL step 3 (no Vue, no Pinia, no HID).
import { cleanText as foldCleanText } from '../data/customSwitch';
import { cleanText as kbiCleanText } from '../kbi/sanitize';

export const PRODUCTION_ORIGIN = 'https://everdriver.novaseele.com';
export const PRODUCTION_RETURN_TO = `${PRODUCTION_ORIGIN}/`;

/** Official maker web configurator addresses (contract §1). */
export const MAKER_URLS = Object.freeze({
  main: 'https://hub.xsyd.top/',
  backup: 'https://v2-dev.xsyd.top/connect',
} as const);

export const SWL_LIST_SCHEMA = 'everdriver.switch-list/1';
export const SWL_SHAPE_SCHEMA = 'everdriver.switch-shape/1';
export const SWL_STORE_SCHEMA = 'everdriver.switch-list-store/1';

export const SWL_MAX_ROWS = 400;
export const SWL_NAME_MAX = 40;
export const SWL_GROUP_MAX = 40;
export const SWL_COLOR_MAX = 20;
export const SWL_HOST_MAX = 80;
export const SWL_KIND_MAX = 20;
export const SWL_TOKEN_MAX = 128;
/** Same caps as server/keyboard-info/lib/validate.mjs: a report above them would be refused. */
export const SWL_MAX_STORES = 60;
export const SWL_MAX_STORE_KEYS = 60;
export const SWL_STORE_KEY_MAX = 60;

export type SwlRowTuple = [
  id: number,
  rangeUm: number,
  coefficient: number,
  name: string,
  group: string,
  color: string,
];

export interface SwlRow {
  id: number;
  rangeUm: number;
  coefficient: number;
  name: string;
  group: string;
  color: string;
}

export interface ParsedSwlList {
  kind: 'list';
  board: string;
  from: string;
  listKind: string;
  rows: SwlRow[];
  token: string;
  needsBoard?: boolean;
}

export interface ParsedSwlShape {
  kind: 'shape';
  board: string;
  from: string;
  names: Record<string, string[]>;
  token: string;
}

export type ParsedSwl = ParsedSwlList | ParsedSwlShape | { kind: 'unreadable' };

export const BOARD_HEX_RE = /^[0-9a-f]{8}$/i;
const COLOR_HEX_RE = /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i;
const HOST_NAME_RE = /^(?:[a-z0-9](?:[a-z0-9.-]{0,78}[a-z0-9])?|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

export const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(s: string): number {
  return utf8Encoder.encode(s).byteLength;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isBoardHex(v: unknown): v is string {
  return typeof v === 'string' && BOARD_HEX_RE.test(v);
}

export function normalizeBoardHex(v: unknown): string | null {
  return isBoardHex(v) ? v.toLowerCase() : null;
}

/** Cleans untrusted text: NFC + control/bidi/lone-surrogate/invisible removal + safe UTF-16 cut. */
export function cleanSwlText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return kbiCleanText(foldCleanText(v), max);
}

/** Cleans and validates a host name (domain, IPv4, IPv6, optional port), max 80 chars, lowercase; null if invalid. */
export function cleanHost(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = cleanSwlText(v, SWL_HOST_MAX + 1).toLowerCase();
  if (!cleaned || cleaned.length > SWL_HOST_MAX) return null;
  if (!HOST_NAME_RE.test(cleaned)) return null;
  return cleaned;
}

/** Cleans a colour string: keeps valid #rgb or #rrggbb hex, otherwise ''. */
export function cleanColor(v: unknown): string {
  if (typeof v !== 'string') return '';
  const cleaned = cleanSwlText(v, SWL_COLOR_MAX);
  return COLOR_HEX_RE.test(cleaned) ? cleaned.toLowerCase() : '';
}

export function isWholeNonNeg(v: unknown, max = 0xffffffff): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
}

/** A number of a switch record as the firmware holds it (u16); anything else becomes 0, which is never a row that can be chosen. */
export function u16OrZero(v: unknown): number {
  return isWholeNonNeg(v, 0xffff) ? v + 0 : 0;
}

export function rowToTuple(r: SwlRow): SwlRowTuple {
  return [r.id, r.rangeUm, r.coefficient, r.name, r.group, r.color];
}
