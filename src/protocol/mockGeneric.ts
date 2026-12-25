// Generic (non-AE64) mock keyboards built from public facts only (DESIGN MKB §15, §15.1).
// Each mock supplies a USB identity and byte-level replies (reusing MockTransport's emulation);
// none presets `support` — the pure classifier (§3.3) decides.

import type { Bytes, Performance, TransportCollection, TransportIdentity } from './types';
import { BaseTransport, TransportTimeoutError, replyMatches } from './client';
import { MockTransport } from './mock';
import { encodeLayoutStyleEntry, encodePerformance, le16, mmToUm, read16 } from './codec';
import {
  CONFIG_USAGE, CONFIG_USAGE_PAGE, LED_MATRIX_COLS, LED_RECORDS_PER_PACKET, PALETTE_SIZE,
  RATIO_UNITS, RECEIVER_USAGE_PAGE, REPORT_LENGTH, VENDOR_ID, VENDOR_ID_AULA, VENDOR_ID_WUQUE,
} from './constants';
import { PHYSICAL_KEYS } from './layout';
import { FW_AXIS } from './switches';
import { readAddressOf, readBackOf } from './genericWrite';

/** The 12 MKB-V generic mocks (pinned by MKB-V tests). */
export const GENERIC_MOCK_NAMES = [
  'g60', 'g75', 'godd', 'gmiss', 'gsilent', 'gv3',
  'gproto2', 'gboot', 'gtwin', 'gff80', 'gspoof', 'gspoofPro',
] as const;

/** All 14 generic mocks: the 12 MKB-V mocks plus `gmax` and `g12` added by MKB-W (§15). */
export const ALL_GENERIC_MOCK_NAMES = [...GENERIC_MOCK_NAMES, 'gmax', 'g12'] as const;

/** The 6 write-capable generic mocks (DESIGN §15.1, §16.3). */
export const WRITE_MOCK_NAMES = ['g60', 'g75', 'godd', 'gtwin', 'g12', 'gmax'] as const;

export type GenericMockName = typeof ALL_GENERIC_MOCK_NAMES[number];
export type WriteMockName = typeof WRITE_MOCK_NAMES[number];

export function isGenericMockName(v: unknown): v is GenericMockName {
  return typeof v === 'string' && (ALL_GENERIC_MOCK_NAMES as readonly string[]).includes(v);
}

/** Dev-only `?mock=<name>` lookup (DESIGN MKB §15). Always null outside dev builds (`import.meta.env.DEV`). */
export function devMockNameFromSearch(search?: string): GenericMockName | null {
  if (!import.meta.env.DEV) return null;
  const q = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const name = new URLSearchParams(q).get('mock');
  return isGenericMockName(name) ? name : null;
}

export type SwitchListQuirk = 'free' | 'fixed' | `fixed:${number}` | 'silent' | 'noEcho' | 'short';

/** Frame-level quirks for testing MKB-W recovery, limits, and side effects (DESIGN §15.1). */
export interface GenericMockQuirks {
  roundStep?: number;
  floorRaise?: number;
  tuningReset?: boolean;
  sideEffect?: 'calibrate' | 'triple' | 'axis';
  writeBackDiffers?: boolean;
  mismatchOn?: string;
  timeoutOn?: string;
  timeoutWriteOn?: string;
  echoOtherOn?: string;
  shortReplyOn?: { cmd: string; bytes: number };
  switchProfileAt?: number;
  hueRecompute?: boolean;
  effectColours?: boolean;
  protocol?: string;
  areas?: number;
  profiles?: number;
  range?: { key: string; um: number };
  seenCode?: { where: 'layer1' | 'factory'; code: number };
  missing?: string;
  undecodable?: string;
  axisOnAssign?: boolean;
  noEchoOn?: string;
  serial?: string;
  disconnectAt?: number;
  /** On the 2nd and subsequent `01 02` read, report this 8-hex-digit board ID (KS3b). */
  secondBoard?: string;
  /** On the 2nd and subsequent `01 01` read, report this `a.b.c.d` protocol version (KS3c). */
  secondProtocol?: string;
  /** After a write to an address, the next `n` reads of that address return the pre-write record (DESIGN v6.48h S3). */
  staleReads?: number;
  /** (DESIGN v6.48i I4) replug() keeps RAM: a write never committed survives, as on the AE64 Max. */
  persistUncommitted?: boolean;
  /** (DESIGN v6.48l L3) At start, seed normalRelease = normalPress − 0.2 mm (in µm, ≥ 0) on every key with even col. */
  separateRelease?: boolean;
  /** (DESIGN v6.48l L3) On every 04 02 performance write, store normalRelease = normalPress, like the AE64 firmware. */
  tieRelease?: boolean;
  /** (DESIGN v6.48m M3) The three at-once kinds (profile select, profile name, RGB sleep) go to RAM only until any 02 02 commit copies them to flash. */
  atOnceNeedsCommit?: boolean;
  /** Reply mode for `02 07 00` switch list read (default `'free'`). */
  switchList?: SwitchListQuirk;
  /** Echo `04 02` and store the other fields while keeping the old R and c. */
  refuseTriple?: boolean;
  /** Round R and/or c down to a step when storing them on `04 02`. */
  normaliseTriple?: { stepUm?: number; stepC?: number };
  /** Clamp stored R on `04 02` to at most this value (µm). */
  maxRangeUm?: number;
  /** A `04 02` that changes R or c also changes `axisV2Id`. */
  idMoves?: boolean;
  /** A `04 02` that changes R or c also changes the `axis` byte. */
  axisMoves?: boolean;
  /** A `04 02` that changes R or c also sets `calibrate` to 0. */
  calDrops?: boolean;
  /** A `04 02` that changes R or c also copies R/c to the next key, all keys, or one target key. */
  spreads?: 'next' | 'all' | { row: number; col: number };
  /** `02 02 02` reverts R/c of keys written since the last commit (`true` = every commit, `n >= 1` = from the n-th commit). */
  commitReverts?: boolean | number;
  /** `02 02 02` answers normally, but `replug()` restores the old R/c. */
  forgets?: boolean;
  /** Whether the id/R/c table is shared across all profiles (default `true`) or stored per profile (`false`). */
  sharedTable?: boolean;
  /** Every `04 02` is echoed and nothing at all is stored. */
  echoOnly?: boolean;
}

/**
 * Dev-only `?quirk=<name>[:<arg>]` parser (DESIGN §15.1).
 * Parsed ONLY when `import.meta.env.DEV` AND `?mock=` selects a valid generic mock.
 */
export function devQuirksFromSearch(search?: string): GenericMockQuirks | undefined {
  if (!import.meta.env.DEV) return undefined;
  const q = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const params = new URLSearchParams(q);
  if (!isGenericMockName(params.get('mock'))) return undefined;
  const entries = params.getAll('quirk');
  if (!entries.length) return undefined;
  const quirks: GenericMockQuirks = {};
  for (const raw of entries) {
    const colon = raw.indexOf(':');
    const name = colon < 0 ? raw : raw.slice(0, colon);
    const arg = colon < 0 ? '' : raw.slice(colon + 1);
    switch (name) {
      case 'roundStep': { const n = Number(arg); if (Number.isFinite(n) && n > 0) quirks.roundStep = n; break; }
      case 'floorRaise': { const n = Number(arg); if (Number.isFinite(n) && n > 0) quirks.floorRaise = n; break; }
      case 'tuningReset': quirks.tuningReset = arg !== 'false'; break;
      case 'sideEffect':
        if (arg === 'calibrate' || arg === 'triple' || arg === 'axis') quirks.sideEffect = arg;
        break;
      case 'writeBackDiffers': quirks.writeBackDiffers = arg !== 'false'; break;
      case 'mismatchOn': if (arg) quirks.mismatchOn = arg; break;
      case 'timeoutOn': if (arg) quirks.timeoutOn = arg; break;
      case 'timeoutWriteOn': if (arg) quirks.timeoutWriteOn = arg; break;
      case 'echoOtherOn': if (arg) quirks.echoOtherOn = arg; break;
      case 'shortReplyOn': {
        const last = arg.lastIndexOf(':');
        if (last > 0) {
          const bytes = Number(arg.slice(last + 1));
          if (Number.isInteger(bytes) && bytes >= 0) quirks.shortReplyOn = { cmd: arg.slice(0, last), bytes };
        }
        break;
      }
      case 'switchProfileAt': { const n = Number(arg); if (Number.isInteger(n) && n > 0) quirks.switchProfileAt = n; break; }
      case 'hueRecompute': quirks.hueRecompute = arg !== 'false'; break;
      case 'effectColours': quirks.effectColours = arg !== 'false'; break;
      case 'protocol': if (arg) quirks.protocol = arg; break;
      case 'areas': { const n = Number(arg); if (Number.isInteger(n) && n >= 0) quirks.areas = n; break; }
      case 'profiles': { const n = Number(arg); if (Number.isInteger(n) && n >= 0) quirks.profiles = n; break; }
      case 'range': {
        const last = arg.lastIndexOf(':');
        if (last > 0) {
          const um = Number(arg.slice(last + 1));
          if (Number.isFinite(um) && um >= 0) quirks.range = { key: arg.slice(0, last), um };
        }
        break;
      }
      case 'seenCode': {
        const last = arg.lastIndexOf(':');
        if (last > 0) {
          const where = arg.slice(0, last);
          const code = Number(arg.slice(last + 1));
          if ((where === 'layer1' || where === 'factory') && Number.isInteger(code)) {
            quirks.seenCode = { where, code };
          }
        }
        break;
      }
      case 'missing': if (arg) quirks.missing = arg; break;
      case 'undecodable': if (arg) quirks.undecodable = arg; break;
      case 'axisOnAssign': quirks.axisOnAssign = arg !== 'false'; break;
      case 'noEchoOn': if (arg) quirks.noEchoOn = arg; break;
      case 'serial': if (arg) quirks.serial = arg; break;
      case 'disconnectAt': { const n = Number(arg); if (Number.isInteger(n) && n > 0) quirks.disconnectAt = n; break; }
      case 'secondBoard': if (arg) quirks.secondBoard = arg; break;
      case 'secondProtocol': if (arg) quirks.secondProtocol = arg; break;
      case 'staleReads': { const n = Number(arg); if (Number.isInteger(n) && n > 0) quirks.staleReads = n; break; }
      case 'persistUncommitted': quirks.persistUncommitted = arg !== 'false'; break;
      case 'separateRelease': quirks.separateRelease = arg !== 'false'; break;
      case 'tieRelease': quirks.tieRelease = arg !== 'false'; break;
      case 'atOnceNeedsCommit': quirks.atOnceNeedsCommit = arg !== 'false'; break;
      case 'switchList':
        if (arg === 'free' || arg === 'fixed' || arg === 'silent' || arg === 'noEcho' || arg === 'short') {
          quirks.switchList = arg;
        } else if (arg.startsWith('fixed:')) {
          const n = Number(arg.slice(6));
          if (Number.isInteger(n) && n >= 1 && n <= 255) quirks.switchList = `fixed:${n}`;
        }
        break;
      case 'refuseTriple': quirks.refuseTriple = arg !== 'false'; break;
      case 'normaliseTriple': {
        const parts = arg.split(':');
        const out: { stepUm?: number; stepC?: number } = {};
        if (parts[0]) {
          const n = Number(parts[0]);
          if (Number.isFinite(n) && n > 0) out.stepUm = n;
        }
        if (parts[1]) {
          const n = Number(parts[1]);
          if (Number.isFinite(n) && n > 0) out.stepC = n;
        }
        if (out.stepUm !== undefined || out.stepC !== undefined) quirks.normaliseTriple = out;
        break;
      }
      case 'maxRangeUm': {
        const n = Number(arg);
        if (Number.isFinite(n) && n >= 0) quirks.maxRangeUm = n;
        break;
      }
      case 'idMoves': quirks.idMoves = arg !== 'false'; break;
      case 'axisMoves': quirks.axisMoves = arg !== 'false'; break;
      case 'calDrops': quirks.calDrops = arg !== 'false'; break;
      case 'spreads': {
        if (arg === 'next' || arg === 'all') {
          quirks.spreads = arg;
        } else {
          const parts = arg.split(/[,:]/);
          if (parts.length === 2) {
            const row = Number(parts[0]);
            const col = Number(parts[1]);
            if (Number.isInteger(row) && row >= 0 && Number.isInteger(col) && col >= 0) {
              quirks.spreads = { row, col };
            }
          }
        }
        break;
      }
      case 'commitReverts': {
        if (arg === '' || arg === 'true') quirks.commitReverts = true;
        else if (arg === 'false') quirks.commitReverts = false;
        else {
          const n = Number(arg);
          if (Number.isInteger(n) && n >= 1) quirks.commitReverts = n;
        }
        break;
      }
      case 'forgets': quirks.forgets = arg !== 'false'; break;
      case 'sharedTable': quirks.sharedTable = arg !== 'false'; break;
      case 'echoOnly': quirks.echoOnly = arg !== 'false'; break;
    }
  }
  return quirks;
}

interface MockKeyDef {
  row: number;
  col: number;
  x: number;
  y: number;
  ratio: number;
  code: number;
  rangeMax?: number;
}

interface MockAreaDef {
  id: number;
  modes: number;
  rows: number;
  cols: number;
}

interface GenericMockSpec {
  vendorId: number;
  productId: number;
  productName: string;
  extraCollections?: TransportCollection[];
  boardBytes: readonly [number, number, number, number];
  typeByte?: number;
  subTypeByte?: number;
  runMode?: number;
  serial?: readonly number[];
  protocol?: readonly [number, number, number, number];
  profileCount?: number;
  rtPrecisionUm?: number;
  defaultRangeMaxUm?: number;
  areas: readonly MockAreaDef[];
  areasDeclaredCount?: number;
  keys: readonly MockKeyDef[];
  /** Optional non-zero layout entries in cols 21–29 (to test R12 padding handling on `godd`). */
  padding?: readonly { row: number; col: number; x: number; y: number; ratio: number }[];
  /** Seed from `MockTransport` (`max` seed) for `gmax`. */
  seedFromMax?: boolean;
  /** Default `tuningReset` flag (true on `gmax`). */
  defaultTuningReset?: boolean;
  /** Custom reply override (returns null to simulate no answer / timeout; undefined to fall through). */
  overrideReply?: (req: readonly number[]) => number[] | null | undefined;
}

const CONFIG_COLLECTION: TransportCollection = {
  usagePage: CONFIG_USAGE_PAGE,
  usage: CONFIG_USAGE,
  inputReports: [REPORT_LENGTH],
  outputReports: [REPORT_LENGTH],
};

const RECEIVER_COLLECTION: TransportCollection = {
  usagePage: RECEIVER_USAGE_PAGE,
  usage: CONFIG_USAGE,
  inputReports: [REPORT_LENGTH],
  outputReports: [REPORT_LENGTH],
};

interface RowKeyInput {
  code: number;
  ratio: number;
  col?: number;
  x?: number;
}

const rk = (code: number, ratio = 1, col?: number, x?: number): RowKeyInput => ({ code, ratio, col, x });

/** Helper to lay out sequential keys along a single row. */
function rowKeys(row: number, y: number, items: readonly RowKeyInput[]): MockKeyDef[] {
  const out: MockKeyDef[] = [];
  let x = 0;
  const ratioW: Record<number, number> = { 1: 1, 2: 1.25, 3: 1.5, 4: 1.75, 5: 2, 6: 2.25, 9: 6.25 };
  items.forEach((item, idx) => {
    const col = item.col ?? idx;
    if (item.x !== undefined) x = item.x;
    out.push({ row, col, x, y, ratio: item.ratio, code: item.code });
    x += ratioW[item.ratio] ?? 1;
  });
  return out;
}

// 61-key 60% ANSI layout on firmware rows 1–5 (Esc in number row, 6.25u Space, 8-key bottom row with Fn & Menu).
const KEYS_60: readonly MockKeyDef[] = [
  ...rowKeys(1, 0, [
    rk(0x29), rk(0x1e), rk(0x1f), rk(0x20), rk(0x21), rk(0x22), rk(0x23),
    rk(0x24), rk(0x25), rk(0x26), rk(0x27), rk(0x2d), rk(0x2e), rk(0x2a, 5),
  ]),
  ...rowKeys(2, 1, [
    rk(0x2b, 3), rk(0x14), rk(0x1a), rk(0x08), rk(0x15), rk(0x17), rk(0x1c),
    rk(0x18), rk(0x0c), rk(0x12), rk(0x13), rk(0x2f), rk(0x30), rk(0x31, 3),
  ]),
  ...rowKeys(3, 2, [
    rk(0x39, 4), rk(0x04), rk(0x16), rk(0x07), rk(0x09), rk(0x0a), rk(0x0b),
    rk(0x0d), rk(0x0e), rk(0x0f), rk(0x33), rk(0x34), rk(0x28, 6),
  ]),
  ...rowKeys(4, 3, [
    rk(0xe1, 6), rk(0x1d), rk(0x1b), rk(0x06), rk(0x19), rk(0x05), rk(0x11),
    rk(0x10), rk(0x36), rk(0x37), rk(0x38), rk(0xe5, 6),
  ]),
  ...rowKeys(5, 4, [
    rk(0xe0, 2, 0), rk(0xe3, 2, 1), rk(0xe2, 2, 2), rk(0x2c, 9, 6),
    rk(0xe6, 2, 9), rk(0xf101, 2, 10), rk(0x65, 2, 11), rk(0xe4, 2, 12),
  ]),
];

// 81-key 75% ANSI layout with F-row on firmware row 0 (rows 0–5, 16u wide).
const KEYS_75: readonly MockKeyDef[] = [
  ...rowKeys(0, 0, [
    rk(0x29, 1, 0, 0),
    rk(0x3a, 1, 1, 1.5), rk(0x3b, 1, 2), rk(0x3c, 1, 3), rk(0x3d, 1, 4),
    rk(0x3e, 1, 5, 6), rk(0x3f, 1, 6), rk(0x40, 1, 7), rk(0x41, 1, 8),
    rk(0x42, 1, 9, 10.5), rk(0x43, 1, 10), rk(0x44, 1, 11), rk(0x45, 1, 12),
    rk(0x4c, 1, 14, 15),
  ]),
  ...rowKeys(1, 1, [
    rk(0x35), rk(0x1e), rk(0x1f), rk(0x20), rk(0x21), rk(0x22), rk(0x23),
    rk(0x24), rk(0x25), rk(0x26), rk(0x27), rk(0x2d), rk(0x2e), rk(0x2a, 5), rk(0x4a),
  ]),
  ...rowKeys(2, 2, [
    rk(0x2b, 3), rk(0x14), rk(0x1a), rk(0x08), rk(0x15), rk(0x17), rk(0x1c),
    rk(0x18), rk(0x0c), rk(0x12), rk(0x13), rk(0x2f), rk(0x30), rk(0x31, 3), rk(0x4b),
  ]),
  ...rowKeys(3, 3, [
    rk(0x39, 4), rk(0x04), rk(0x16), rk(0x07), rk(0x09), rk(0x0a), rk(0x0b),
    rk(0x0d), rk(0x0e), rk(0x0f), rk(0x33), rk(0x34), rk(0x28, 6), rk(0x4e, 1, 14, 15),
  ]),
  ...rowKeys(4, 4, [
    rk(0xe1, 6), rk(0x1d), rk(0x1b), rk(0x06), rk(0x19), rk(0x05), rk(0x11),
    rk(0x10), rk(0x36), rk(0x37), rk(0x38), rk(0xe5, 4), rk(0x52, 1, 13, 14), rk(0x4d, 1, 14, 15),
  ]),
  ...rowKeys(5, 5, [
    rk(0xe0, 2, 0), rk(0xe3, 2, 1), rk(0xe2, 2, 2), rk(0x2c, 9, 6),
    rk(0xe6, 3, 9), rk(0xf101, 3, 10), rk(0x50, 1, 12), rk(0x51, 1, 13), rk(0x4f, 1, 14),
  ]),
];

// Odd board layout (DESIGN §15 `godd`): unknown ratio codes 7, 8 (at row end) and 12 (2-row-tall slot),
// mid-row hole (col 2 absent), > 1/4u overlap on row 2, 4.5 mm key, plus padding entries 21–29 on row 1.
const KEYS_ODD: readonly MockKeyDef[] = [
  { row: 1, col: 0, x: 0, y: 0, ratio: 1, code: 0x29, rangeMax: 4500 },
  { row: 1, col: 1, x: 1, y: 0, ratio: 7, code: 0x1e }, // unknown code 7; gap to col 3 (x=3.75) = 2.75u
  // row 1 col 2 omitted -> ratio 0 mid-row hole
  { row: 1, col: 3, x: 3.75, y: 0, ratio: 1, code: 0x1f },
  { row: 1, col: 4, x: 4.75, y: 0, ratio: 10, code: 0x20 }, // unknown code 10 at row end -> 1u
  { row: 2, col: 0, x: 0, y: 1, ratio: 5, code: 0x2b }, // 2u [0, 2]
  { row: 2, col: 1, x: 1.5, y: 1, ratio: 1, code: 0x14 }, // 1u [1.5, 2.5] -> overlaps col 0 by 0.5u > 0.25u
  { row: 2, col: 2, x: 3, y: 1, ratio: 12, code: 0x28 }, // unknown code 12 (2-row-tall slot); gap to x=4.5 = 1.5u
  { row: 2, col: 3, x: 4.5, y: 1, ratio: 1, code: 0x1a },
  { row: 3, col: 0, x: 0, y: 2, ratio: 1, code: 0x04 },
  { row: 3, col: 1, x: 1, y: 2, ratio: 1, code: 0x16 },
  { row: 3, col: 2, x: 2, y: 2, ratio: 1, code: 0x07 },
];

const RATIO_CODE = new Map(Object.entries(RATIO_UNITS).map(([code, units]) => [units, Number(code)]));
const KEYS_MAX: readonly MockKeyDef[] = PHYSICAL_KEYS.map((k) => ({
  row: k.row,
  col: k.col,
  x: k.x,
  y: k.y,
  ratio: RATIO_CODE.get(k.w) ?? 1,
  code: 0x04,
}));

const ODD_AREAS: readonly MockAreaDef[] = Array.from({ length: 15 }, (_, id) => (
  id === 0 ? { id: 0, modes: 10, rows: 5, cols: 15 }
    : id === 1 ? { id: 1, modes: 4, rows: 1, cols: 12 }
      : { id, modes: 3, rows: 1, cols: 8 }
));

const SPECS: Readonly<Record<GenericMockName, GenericMockSpec>> = {
  g60: {
    vendorId: VENDOR_ID,
    productId: 0xf001,
    productName: 'Mock 60',
    boardBytes: [0x00, 0xf0, 0x00, 0x01],
    protocol: [1, 3, 0, 0],
    profileCount: 4,
    areas: [{ id: 0, modes: 12, rows: 6, cols: 15 }],
    keys: KEYS_60,
  },
  g75: {
    vendorId: VENDOR_ID_AULA,
    productId: 0xf002,
    productName: 'Mock 75',
    boardBytes: [0x00, 0xf0, 0x00, 0x02],
    protocol: [1, 3, 0, 0],
    profileCount: 4,
    defaultRangeMaxUm: 3500,
    rtPrecisionUm: 1,
    areas: [
      { id: 0, modes: 15, rows: 6, cols: 16 },
      { id: 1, modes: 6, rows: 1, cols: 20 },
    ],
    keys: KEYS_75,
  },
  godd: {
    vendorId: VENDOR_ID_WUQUE,
    productId: 0xf003,
    productName: 'Mock Odd',
    boardBytes: [0x00, 0xf0, 0x00, 0x03],
    protocol: [1, 3, 0, 0],
    profileCount: 6,
    areas: ODD_AREAS,
    areasDeclaredCount: 16,
    keys: KEYS_ODD,
    padding: [
      { row: 1, col: 21, x: 14, y: 0, ratio: 1 },
      { row: 1, col: 25, x: 15, y: 0, ratio: 1 },
    ],
  },
  gmiss: {
    vendorId: VENDOR_ID,
    productId: 0xf004,
    productName: '',
    boardBytes: [0x00, 0xf0, 0x00, 0x04],
    protocol: [1, 3, 0, 0],
    profileCount: 4,
    areas: [
      { id: 0, modes: 10, rows: 5, cols: 14 },
      { id: 1, modes: 4, rows: 1, cols: 10 },
    ],
    keys: KEYS_60,
    overrideReply: ([f, op, a, b]) => {
      if (f === 0x02 && op === 0x0c && a === 0x00) return null;
      if (f === 0x03 && op === 0x05 && a === 3) return null;
      if (f === 0x05 && op === 0x01 && a === 1 && b === 0x00) return null;
      if (f === 0x02 && op === 0x03 && a === 0x01) return null;
      return undefined;
    },
  },
  gsilent: {
    vendorId: VENDOR_ID,
    productId: 0xf005,
    productName: 'Mock Silent',
    boardBytes: [0x00, 0xf0, 0x00, 0x05],
    protocol: [1, 3, 0, 0],
    profileCount: 4,
    areas: [{ id: 0, modes: 12, rows: 6, cols: 15 }],
    keys: KEYS_60,
    overrideReply: ([f, op]) => (f === 0x01 && (op === 0x02 || op === 0x01) ? undefined : null),
  },
  gv3: {
    vendorId: VENDOR_ID,
    productId: 0xf006,
    productName: 'Mock V3',
    boardBytes: [0x00, 0xf0, 0x00, 0x06],
    protocol: [1, 3, 0, 0],
    areas: [{ id: 0, modes: 12, rows: 6, cols: 15 }],
    keys: [],
    overrideReply: () => [0x55, 0xaa, 0x01, 0x02, 0x00, 0x01],
  },
  gproto2: {
    vendorId: VENDOR_ID,
    productId: 0xf007,
    productName: 'Mock Proto 2',
    boardBytes: [0x00, 0xf0, 0x00, 0x07],
    protocol: [2, 0, 0, 0],
    areas: [{ id: 0, modes: 12, rows: 6, cols: 15 }],
    keys: KEYS_60,
  },
  gboot: {
    vendorId: VENDOR_ID,
    productId: 0xf008,
    productName: 'Mock Boot',
    boardBytes: [0x00, 0xf0, 0x00, 0x08],
    runMode: 255,
    protocol: [1, 3, 0, 0],
    areas: [{ id: 0, modes: 12, rows: 6, cols: 15 }],
    keys: [],
  },
  gtwin: {
    vendorId: VENDOR_ID,
    productId: 0xf009,
    productName: 'Mock Twin',
    boardBytes: [0x00, 0xf0, 0x00, 0x09],
    typeByte: 2,
    subTypeByte: 3,
    protocol: [1, 2, 0, 0],
    profileCount: 4,
    areas: [
      { id: 0, modes: 14, rows: 6, cols: 15 },
      { id: 1, modes: 5, rows: 1, cols: 16 },
    ],
    keys: KEYS_60,
  },
  gff80: {
    vendorId: VENDOR_ID,
    productId: 0xf00a,
    productName: 'Mock Receiver',
    extraCollections: [RECEIVER_COLLECTION],
    boardBytes: [0x00, 0xf0, 0x00, 0x0a],
    protocol: [1, 3, 0, 0],
    areas: [{ id: 0, modes: 12, rows: 6, cols: 15 }],
    keys: KEYS_60,
  },
  gspoof: {
    vendorId: VENDOR_ID,
    productId: 0xf00b,
    productName: 'Mock Spoof',
    // Intentionally reports AE64 Max board, run mode 0, readable serial (DESIGN MKB §15, N4).
    boardBytes: [0x00, 0x30, 0x00, 0x0d],
    runMode: 0,
    serial: [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc],
    protocol: [1, 3, 0, 0],
    profileCount: 4,
    areas: [{ id: 0, modes: 19, rows: 6, cols: 15 }],
    keys: KEYS_60,
  },
  gspoofPro: {
    vendorId: VENDOR_ID,
    productId: 0xf00c,
    productName: 'Mock Spoof Pro',
    // Intentionally reports AE64 Pro board, run mode 0, readable serial (DESIGN MKB §15, R3).
    boardBytes: [0x00, 0x30, 0x00, 0x0a],
    runMode: 0,
    serial: [0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b, 0x2c],
    protocol: [1, 3, 0, 0],
    profileCount: 4,
    areas: [
      { id: 0, modes: 20, rows: 6, cols: 15 },
      { id: 1, modes: 5, rows: 1, cols: 38 },
    ],
    keys: KEYS_60,
  },
  gmax: {
    vendorId: VENDOR_ID,
    productId: 0xf00d,
    productName: 'Mock Max',
    boardBytes: [0x00, 0xf0, 0x00, 0x0d],
    protocol: [1, 3, 0, 0],
    profileCount: 4,
    rtPrecisionUm: 1,
    areas: [
      { id: 0, modes: 19, rows: 6, cols: 15 },
      { id: 1, modes: 5, rows: 1, cols: 38 },
    ],
    keys: KEYS_MAX,
    seedFromMax: true,
    defaultTuningReset: true,
  },
  g12: {
    vendorId: VENDOR_ID,
    productId: 0xf00e,
    productName: 'Mock 12',
    boardBytes: [0x00, 0xf0, 0x00, 0x0e],
    protocol: [1, 2, 1, 0],
    profileCount: 4,
    rtPrecisionUm: 10,
    areas: [{ id: 0, modes: 12, rows: 6, cols: 15 }],
    keys: KEYS_60,
  },
};

export interface GenericMockOptions {
  latencyMs?: number;
  /** Override VID (used for the `gboot` 38A6:F008 variant, DESIGN §15). */
  vendorId?: number;
  /** Test-only reply override (returns null for no answer / timeout; undefined to fall through). */
  overrideReply?: (req: readonly number[]) => number[] | null | undefined;
  /** Frame-level quirks for MKB-W testing (DESIGN §15.1). */
  quirks?: GenericMockQuirks;
  /** Separate Windows (mode 0) and macOS (mode 1) keymap banks per profile (as on two-bank firmware). */
  keymapBanks?: boolean;
}

export interface MockFrameLogEntry {
  req: number[];
  reply: number[] | null;
}

const DEFAULT_SERIAL: readonly number[] = [0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0];
const DEFAULT_TIMESTAMP = Array.from('2026112700:00:00', (ch) => ch.charCodeAt(0));
const DEFAULT_PALETTE: readonly number[] = [
  [0, 0, 255], [0, 255, 0], [0, 255, 255], [255, 0, 0], [255, 0, 255], [255, 255, 0], [255, 255, 255], [0, 0, 0],
].flatMap((bgr) => [...bgr, 0]);
const KEYMAP_COLS = 30;

const posKey = (row: number, col: number): string => `${row}:${col}`;
const normKey = (key: string): string => key.replace(',', ':').trim();

function parseHexBytes(cmd: string): number[] {
  return cmd.trim().split(/[\s:]+/).filter(Boolean).map((s) => parseInt(s, 16));
}

function cmdMatches(req: readonly number[], cmd: string | undefined): boolean {
  if (!cmd) return false;
  const bytes = parseHexBytes(cmd);
  return bytes.length > 0 && bytes.every((b, i) => req[i] === b);
}

function parseSerialHex(hexStr: string): number[] {
  const clean = hexStr.replace(/[^0-9a-fA-F]/g, '');
  const out: number[] = [];
  for (let i = 0; i < 12; i++) {
    const pair = clean.slice(i * 2, i * 2 + 2);
    out.push(pair.length === 2 ? parseInt(pair, 16) : 0);
  }
  return out;
}

function parseProtocolString(str: string): [number, number, number, number] {
  const parts = str.trim().split('.').map((p) => Number(p) & 0xff);
  return [parts[0] ?? 1, parts[1] ?? 3, parts[2] ?? 0, parts[3] ?? 0];
}

function areaLedLen(area: MockAreaDef): number {
  return area.rows === 1 ? area.cols : area.rows * LED_MATRIX_COLS;
}

interface MockAxis {
  calibrate: number;
  axisV2Id: number;
  axisRangeMax: number;
  axisCoefficient: number;
}

interface MockProfileData {
  nameBytes: number[];
  keymap: number[][][];            // [layer 0..3][row 0..5][col 0..29]
  /** Mode-1 (macOS) keymap bank; present only when `keymapBanks: true`. */
  keymapMac?: number[][][];
  perf: Map<string, number[]>;     // row:col -> 16 bytes (mode, 7x u16 dists, axis)
  axis: Map<string, MockAxis>;     // per-profile axis table used when quirks.sharedTable === false
  advanced: Map<string, number[]>; // row:col -> bytes 4.. of 06 01
  lightBase: Map<number, number[]>;
  palette: Map<number, number[]>;
  leds: Map<number, number[][]>;   // area -> [B,G,R,flag][]
}

interface MockDeviceState {
  activeProfile: number;
  rgbSleep: number;
  systemMode: number;
  pollingRate: number;
  shake: boolean;
  axis: Map<string, MockAxis>;
  profiles: MockProfileData[];
}

interface MockBackingStorage {
  areas: MockAreaDef[];
  areasDeclaredCount: number;
  profileCount: number;
  factoryKeymap: number[][][]; // [layer 0..3][row 0..5][col 0..29]
  factoryKeymapMac?: number[][][];
  deviceInfo0102: number[];
  features0103: number[];
  ram: MockDeviceState;
  flash: MockDeviceState;
}

function makeMacKeymap(win: number[][][]): number[][][] {
  const mac = win.map((layer) => layer.map((row) => row.slice()));
  const row5 = mac[0]?.[5];
  if (row5) {
    if (row5[1] === 0xe3 && row5[2] === 0xe2) {
      row5[1] = 0xe2;
      row5[2] = 0xe3;
    }
    if (row5[9] === 0xe6) row5[9] = 0xe7;
  }
  return mac;
}

function cloneProfile(p: MockProfileData): MockProfileData {
  const perf = new Map<string, number[]>();
  for (const [k, v] of p.perf) perf.set(k, v.slice());
  const axis = new Map<string, MockAxis>();
  for (const [k, v] of p.axis) axis.set(k, { ...v });
  const advanced = new Map<string, number[]>();
  for (const [k, v] of p.advanced) advanced.set(k, v.slice());
  const lightBase = new Map<number, number[]>();
  for (const [k, v] of p.lightBase) lightBase.set(k, v.slice());
  const palette = new Map<number, number[]>();
  for (const [k, v] of p.palette) palette.set(k, v.slice());
  const leds = new Map<number, number[][]>();
  for (const [k, v] of p.leds) leds.set(k, v.map((r) => r.slice()));
  return {
    nameBytes: p.nameBytes.slice(),
    keymap: p.keymap.map((layer) => layer.map((row) => row.slice())),
    ...(p.keymapMac ? { keymapMac: p.keymapMac.map((layer) => layer.map((row) => row.slice())) } : {}),
    perf,
    axis,
    advanced,
    lightBase,
    palette,
    leds,
  };
}

function cloneState(s: MockDeviceState): MockDeviceState {
  const axis = new Map<string, MockAxis>();
  for (const [k, v] of s.axis) axis.set(k, { ...v });
  return {
    activeProfile: s.activeProfile,
    rgbSleep: s.rgbSleep,
    systemMode: s.systemMode,
    pollingRate: s.pollingRate,
    shake: s.shake,
    axis,
    profiles: s.profiles.map(cloneProfile),
  };
}

function resolveAreas(spec: GenericMockSpec, quirks: GenericMockQuirks): { areas: MockAreaDef[]; declared: number } {
  if (quirks.areas === undefined) {
    return {
      areas: spec.areas.map((a) => ({ ...a })),
      declared: spec.areasDeclaredCount ?? spec.areas.length,
    };
  }
  const n = Math.max(0, quirks.areas);
  const capped = Math.min(n, 15);
  const out: MockAreaDef[] = [];
  for (let id = 0; id < capped; id++) {
    const existing = spec.areas.find((a) => a.id === id);
    if (existing) out.push({ ...existing });
    else if (id === 0) out.push({ id: 0, modes: 12, rows: 6, cols: 15 });
    else if (id === 1) out.push({ id: 1, modes: 6, rows: 1, cols: 20 });
    else out.push({ id, modes: 4, rows: 1, cols: 10 });
  }
  return { areas: out, declared: n };
}

function buildInitialStorage(spec: GenericMockSpec, quirks: GenericMockQuirks, keymapBanks = false): MockBackingStorage {
  const { areas, declared } = resolveAreas(spec, quirks);
  const profileCount = quirks.profiles ?? spec.profileCount ?? 4;
  const profileSlots = Math.max(4, profileCount);
  const keysByPos = new Map<string, MockKeyDef>();
  for (const k of spec.keys) keysByPos.set(posKey(k.row, k.col), k);

  let deviceInfo0102: number[];
  let features0103 = [0x01, 0x03, 0x02, 0x01, 0x01, 0x00];
  const axis = new Map<string, MockAxis>();
  const profiles: MockProfileData[] = [];
  let factoryKeymap: number[][][];
  let factoryKeymapMac: number[][][] | undefined;

  if (spec.seedFromMax) {
    const seed = new MockTransport({ seed: 'max', latencyMs: 0 });
    const rawInfo = Array.from(seed.handle([0x01, 0x02]));
    rawInfo.splice(4, 4, ...spec.boardBytes);
    if (quirks.serial) rawInfo.splice(17, 12, ...parseSerialHex(quirks.serial));
    deviceInfo0102 = rawInfo;
    features0103 = Array.from(seed.handle([0x01, 0x03]).slice(0, 6));
    factoryKeymap = Array.from({ length: 4 }, (_, layer) =>
      Array.from({ length: 6 }, (_, row) => {
        if (row === 0) return Array.from({ length: KEYMAP_COLS }, () => 0);
        const rep = seed.handle([0x03, 0x06, layer, row]);
        return Array.from({ length: KEYMAP_COLS }, (_, col) => read16(rep, 4 + col * 2));
      }),
    );
    if (keymapBanks) factoryKeymapMac = makeMacKeymap(factoryKeymap);
    for (let p = 0; p < profileSlots; p++) {
      seed.handle([0x02, 0x03, 0x02, p % 4]);
      const nameRep = Array.from(seed.handle([0x02, 0x03, 0x03, p % 4]).slice(4, 36));
      let end = nameRep.length;
      while (end > 0 && nameRep[end - 1] === 0) end--;
      const keymap = Array.from({ length: 4 }, (_, layer) =>
        Array.from({ length: 6 }, (_, row) => {
          if (row === 0) return Array.from({ length: KEYMAP_COLS }, () => 0);
          const rep = seed.handle([0x03, 0x01, layer, row]);
          return Array.from({ length: KEYMAP_COLS }, (_, col) => read16(rep, 4 + col * 2));
        }),
      );
      const perf = new Map<string, number[]>();
      const profAxis = new Map<string, MockAxis>();
      const advanced = new Map<string, number[]>();
      for (const k of spec.keys) {
        const pk = posKey(k.row, k.col);
        const pr = seed.handle([0x04, 0x01, k.row, k.col]);
        perf.set(pk, Array.from(pr.slice(4, 20)));
        const axEntry: MockAxis = {
          calibrate: pr[20],
          axisV2Id: read16(pr, 21),
          axisRangeMax: read16(pr, 23),
          axisCoefficient: read16(pr, 25),
        };
        profAxis.set(pk, { ...axEntry });
        if (p === 0) axis.set(pk, axEntry);
        const ar = seed.handle([0x06, 0x01, k.row, k.col, 0x00]);
        if (ar[4] !== 0) advanced.set(pk, Array.from(ar.slice(4)));
      }
      const lightBase = new Map<number, number[]>();
      const palette = new Map<number, number[]>();
      const leds = new Map<number, number[][]>();
      for (const ar of areas) {
        const lb = ar.id < 2 ? Array.from(seed.handle([0x05, 0x01, ar.id, 0x00]).slice(4, 10)) : [1, 0, 80, 50, 0, 0];
        const pal = ar.id < 2 ? Array.from(seed.handle([0x05, 0x01, ar.id, 0x01]).slice(4, 36)) : DEFAULT_PALETTE.slice();
        lightBase.set(ar.id, lb);
        palette.set(ar.id, pal);
        leds.set(ar.id, Array.from({ length: areaLedLen(ar) }, () => [0xc5, 0xe0, 0x3f, 0]));
      }
      profiles.push({
        nameBytes: nameRep.slice(0, end),
        keymap,
        ...(keymapBanks ? { keymapMac: makeMacKeymap(keymap) } : {}),
        perf, axis: profAxis, advanced, lightBase, palette, leds,
      });
    }
    void seed.close();
  } else {
    const serial = quirks.serial ? parseSerialHex(quirks.serial) : (spec.serial ?? DEFAULT_SERIAL);
    deviceInfo0102 = [
      0x01, 0x02,
      spec.typeByte ?? 1, spec.subTypeByte ?? 0,
      ...spec.boardBytes,
      1, 0, 0, 0, // firmware
      1, 0, 0, 0, // pcb
      spec.runMode ?? 0,
      ...serial,
      ...DEFAULT_TIMESTAMP,
    ];
    factoryKeymap = Array.from({ length: 4 }, (_, layer) =>
      Array.from({ length: 6 }, (_, row) =>
        Array.from({ length: KEYMAP_COLS }, (_, col) => {
          const k = keysByPos.get(posKey(row, col));
          return !k ? 0 : layer === 0 ? k.code : 0x0001;
        }),
      ),
    );
    if (keymapBanks) factoryKeymapMac = makeMacKeymap(factoryKeymap);
    for (const k of spec.keys) {
      const rangeMax = k.rangeMax ?? spec.defaultRangeMaxUm ?? 3310;
      axis.set(posKey(k.row, k.col), {
        calibrate: 1,
        axisV2Id: 0x3001,
        axisRangeMax: rangeMax,
        axisCoefficient: 20000,
      });
    }
    for (let p = 0; p < profileSlots; p++) {
      const nameBytes = Array.from(new TextEncoder().encode(`Profile ${p + 1}`));
      const keymap = factoryKeymap.map((layer) => layer.map((row) => row.slice()));
      const perf = new Map<string, number[]>();
      for (const k of spec.keys) {
        const rangeMax = k.rangeMax ?? spec.defaultRangeMaxUm ?? 3310;
        const rec: Performance = {
          mode: 1,
          normalPress: 2.0,
          normalRelease: 2.0,
          rtFirstTouch: 1.0,
          rtPress: 0.5,
          rtRelease: 0.5,
          pressDeadStroke: 0.1,
          releaseDeadStroke: 0.1,
          axis: 0,
          calibrate: 1,
          axisV2Id: 0x3001,
          axisRangeMax: rangeMax,
          axisCoefficient: 20000,
        };
        perf.set(posKey(k.row, k.col), encodePerformance({ row: k.row, col: k.col }, rec).slice(4, 20));
      }
      const lightBase = new Map<number, number[]>();
      const palette = new Map<number, number[]>();
      const leds = new Map<number, number[][]>();
      for (const ar of areas) {
        lightBase.set(ar.id, ar.id === 0 ? [3, 1, 80, 50, 0, 0] : [1, 0, 80, 50, 0, 0]);
        palette.set(ar.id, DEFAULT_PALETTE.slice());
        leds.set(ar.id, Array.from({ length: areaLedLen(ar) }, () => [0xc5, 0xe0, 0x3f, 0]));
      }
      const profAxis = new Map<string, MockAxis>();
      for (const [k, v] of axis) profAxis.set(k, { ...v });
      profiles.push({
        nameBytes,
        keymap,
        ...(keymapBanks ? { keymapMac: makeMacKeymap(keymap) } : {}),
        perf, axis: profAxis, advanced: new Map(), lightBase, palette, leds,
      });
    }
  }

  // Apply initial state quirks: range, seenCode, undecodable.
  if (quirks.range) {
    const k = normKey(quirks.range.key);
    const ax = axis.get(k);
    if (ax) ax.axisRangeMax = quirks.range.um;
    for (const prof of profiles) {
      const pax = prof.axis.get(k);
      if (pax) pax.axisRangeMax = quirks.range.um;
    }
  }
  if (quirks.seenCode && spec.keys.length > 0) {
    const first = spec.keys[0];
    if (quirks.seenCode.where === 'layer1') {
      for (const prof of profiles) prof.keymap[1][first.row][first.col] = quirks.seenCode.code;
    } else {
      factoryKeymap[0][first.row][first.col] = quirks.seenCode.code;
    }
  }
  if (quirks.undecodable) {
    const k = normKey(quirks.undecodable);
    for (const prof of profiles) prof.advanced.set(k, [0xfe, 0xaa, 0xbb, 0xcc]);
  }
  if (quirks.separateRelease) {
    for (const prof of profiles) {
      for (const k of spec.keys) {
        if (k.col % 2 !== 0) continue;
        const rec = prof.perf.get(posKey(k.row, k.col));
        if (!rec) continue;
        const pressUm = read16(rec, 1);
        const [lo, hi] = le16(Math.max(0, pressUm - 200));
        rec[3] = lo;
        rec[4] = hi;
      }
    }
  }

  const ram: MockDeviceState = {
    activeProfile: 0,
    rgbSleep: 0,
    systemMode: 0,
    pollingRate: 0,
    shake: true,
    axis,
    profiles,
  };
  return {
    areas,
    areasDeclaredCount: declared,
    profileCount,
    factoryKeymap,
    ...(factoryKeymapMac ? { factoryKeymapMac } : {}),
    deviceInfo0102,
    features0103,
    ram,
    flash: cloneState(ram),
  };
}

function isWriteOpcode(req: readonly number[]): boolean {
  const [f, op, a] = req;
  if (f === 0x02) {
    if (op === 0x02) return true;
    if (op === 0x03 && (a === 0x02 || a === 0x04)) return true;
    if (op === 0x04 && a === 0x02) return true;
    if (op === 0x05 && a === 0x02) return true;
    if (op === 0x06) return true;
    if (op === 0x0d && a === 0x00) return true;
    if (op === 0x10 && a === 0x00) return true;
    return false;
  }
  if (f === 0x03 && (op === 0x02 || op === 0x04)) return true;
  if (f === 0x04 && op === 0x02) return true;
  if (f === 0x05 && (op === 0x02 || op === 0x04)) return true;
  if (f === 0x06 && op === 0x02) return true;
  if (f === 0x07 && (op === 0x02 || op === 0x04)) return true;
  return false;
}

function readRecordHeaderLen(req: readonly number[]): number {
  const [f, op, a] = req;
  if (f === 0x03 && op === 0x03) return 5;
  if (f === 0x02 && ((op === 0x03 && a === 0x01) || (op === 0x0d && a === 0x01))) return 3;
  return 4;
}

function genericStaleKey(activeProfile: number, readReq: readonly number[]): string | null {
  const addr = readAddressOf(readReq);
  if (!addr) return null;
  const f = readReq[0];
  return f >= 0x03 && f <= 0x06 ? `${activeProfile}:${addr}` : addr;
}

export class GenericMockTransport extends BaseTransport {
  readonly kind = 'mock' as const;
  readonly mockName: GenericMockName;
  readonly productName: string;
  readonly productId: number;
  /** Every frame that reached the mock HID boundary (`exchange`) and its reply (null on timeout/drop). */
  readonly frameLog: MockFrameLogEntry[] = [];

  private readonly _identity: TransportIdentity;
  private readonly spec: GenericMockSpec;
  private readonly opts: GenericMockOptions;
  private readonly quirks: GenericMockQuirks;
  private readonly storage: MockBackingStorage;
  private readonly latencyMs: number;
  private replyPort: MessagePort | null = null;
  private replyPortIn: MessagePort | null = null;
  private readonly replyQueue: (() => void)[] = [];
  private readonly keysByPos = new Map<string, MockKeyDef>();
  private readonly liveTravel = new Map<string, { travelUm: number; pressed: boolean }>();
  private replyOverride?: (req: readonly number[]) => number[] | null | undefined;
  private open = true;
  private frameCount = 0;
  private deviceInfoReads = 0;
  private protocolVersionReads = 0;
  private hasWritten = false;
  private pendingWriteBackDiff = false;
  private perfCommitCount = 0;
  private readonly dirtyTripleBeforeCommit = new Map<string, { axisRangeMax: number; axisCoefficient: number }>();
  private readonly staleReadsMap = new Map<string, { reply: Uint8Array; remaining: number }>();

  constructor(name: GenericMockName, opts: GenericMockOptions = {}, sharedStorage?: MockBackingStorage) {
    super();
    const spec = SPECS[name];
    this.mockName = name;
    this.spec = spec;
    this.opts = opts;
    this.quirks = {
      ...(spec.defaultTuningReset ? { tuningReset: true } : {}),
      ...(opts.quirks ?? {}),
    };
    this.latencyMs = opts.latencyMs ?? 2;
    this.replyOverride = opts.overrideReply;
    this.productName = spec.productName;
    this.productId = spec.productId;
    this._identity = {
      vendorId: opts.vendorId ?? spec.vendorId,
      productId: spec.productId,
      productName: spec.productName,
      collections: [CONFIG_COLLECTION, ...(spec.extraCollections ?? [])],
    };
    for (const k of spec.keys) this.keysByPos.set(posKey(k.row, k.col), k);
    this.storage = sharedStorage ?? buildInitialStorage(spec, this.quirks, Boolean(opts.keymapBanks));
  }

  override get identity(): TransportIdentity {
    return this._identity;
  }

  get connected(): boolean {
    return this.open;
  }

  async close(): Promise<void> {
    this.open = false;
    this.flushReplyQueue(true);
  }

  private flushReplyQueue(closePorts: boolean): void {
    for (const answer of this.replyQueue.splice(0)) answer();
    if (closePorts) {
      this.replyPort?.close();
      this.replyPortIn?.close();
      this.replyPort = null;
      this.replyPortIn = null;
    }
  }

  /** Next-task reply without a timer (avoids Windows 15 ms setTimeout tick while still yielding between frames). */
  private replySoon(reply: Uint8Array): Promise<Bytes> {
    if (typeof MessageChannel === 'undefined') return Promise.resolve().then(() => reply);
    if (!this.replyPort) {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => this.replyQueue.shift()?.();
      (ch.port1 as unknown as { unref?: () => void }).unref?.();
      (ch.port2 as unknown as { unref?: () => void }).unref?.();
      this.replyPortIn = ch.port1;
      this.replyPort = ch.port2;
    }
    return new Promise((resolve) => {
      this.replyQueue.push(() => resolve(reply));
      this.replyPort!.postMessage(0);
    });
  }

  /**
   * Emulates unplugging and replugging the keyboard (DESIGN §15.1):
   * copies flash back to RAM, drops this connection (`emitDisconnect`), and returns a fresh transport
   * bound to the same backing device storage.
   */
  replug(nextOpts?: Partial<GenericMockOptions>): GenericMockTransport {
    const q = this.quirks;
    if (q.persistUncommitted) {
      this.storage.flash = cloneState(this.storage.ram);
    }
    this.storage.ram = cloneState(this.storage.flash);
    this.dirtyTripleBeforeCommit.clear();
    if (this.open) {
      this.open = false;
      this.flushReplyQueue(true);
      this.emitDisconnect();
    }
    return new GenericMockTransport(this.mockName, { ...this.opts, ...nextOpts }, this.storage);
  }

  /**
   * Opens a new transport on the same backing device WITHOUT copying flash back to RAM
   * (for testing reconnect without replug, e.g. RG6 case 11).
   */
  reconnect(nextOpts?: Partial<GenericMockOptions>): GenericMockTransport {
    this.open = false;
    this.flushReplyQueue(true);
    return new GenericMockTransport(this.mockName, { ...this.opts, ...nextOpts }, this.storage);
  }

  /** Test helper: override replies dynamically (return null for no answer / timeout; undefined to fall through). */
  setReplyOverride(fn?: (req: readonly number[]) => number[] | null | undefined): void {
    this.replyOverride = fn;
  }

  /** Test helper: simulate hardware profile switch (e.g. Fn profile key mid-export). */
  setHardwareProfile(index: number): void {
    this.storage.ram.activeProfile = index;
  }

  /** Test helper: simulate hardware system-mode switch (e.g. held 0xF201/0xF202 keys). */
  setHardwareSystemMode(mode: number): void {
    this.storage.ram.systemMode = mode;
  }

  private activeKeymap(prof: MockProfileData): number[][][] {
    return this.storage.ram.systemMode === 1 && prof.keymapMac ? prof.keymapMac : prof.keymap;
  }

  private axisTable(state: MockDeviceState, profileIndex = state.activeProfile): Map<string, MockAxis> {
    if (this.quirks.sharedTable === false) {
      return (state.profiles[profileIndex] ?? state.profiles[0]).axis;
    }
    return state.axis;
  }

  private dirtyTriplePrefix(profileIndex: number): string {
    return this.quirks.sharedTable === false ? `${profileIndex}:` : 'shared:';
  }

  private applyTripleSpread(
    ram: MockDeviceState,
    pk: string,
    rangeMax: number,
    coef: number,
    spreads: NonNullable<GenericMockQuirks['spreads']>,
  ): void {
    const ramAxis = this.axisTable(ram);
    const setTarget = (targetPk: string) => {
      if (targetPk === pk) return;
      const targetAx = ramAxis.get(targetPk);
      if (!targetAx) return;
      targetAx.axisRangeMax = rangeMax;
      targetAx.axisCoefficient = coef;
    };
    if (spreads === 'all') {
      for (const otherPk of ramAxis.keys()) setTarget(otherPk);
      return;
    }
    if (spreads === 'next') {
      const len = this.spec.keys.length;
      if (len < 2) return;
      const idx = this.spec.keys.findIndex((k) => posKey(k.row, k.col) === pk);
      if (idx < 0) return;
      const nextKey = this.spec.keys[(idx + 1) % len];
      setTarget(posKey(nextKey.row, nextKey.col));
      return;
    }
    setTarget(posKey(spreads.row, spreads.col));
  }

  /** Test helper: simulate a key press on any `(row, col)` of this generic layout (including row 0 on `g75`). */
  simulatePressPos(row: number, col: number, travelMm: number): void {
    const key = this.keysByPos.get(posKey(row, col));
    if (!key) return;
    const rangeUm = this.axisTable(this.storage.ram).get(posKey(row, col))?.axisRangeMax ?? key.rangeMax ?? this.spec.defaultRangeMaxUm ?? 3310;
    const travelUm = Math.min(Math.max(Math.round(mmToUm(travelMm)), 0), rangeUm);
    this.liveTravel.set(posKey(row, col), { travelUm, pressed: travelUm >= 1000 });
  }

  protected exchange(frame: Uint8Array, timeoutMs = 1500): Promise<Bytes> {
    this.frameCount++;
    const req = Array.from(frame);
    if (this.quirks.disconnectAt !== undefined && this.frameCount === this.quirks.disconnectAt) {
      this.frameLog.push({ req, reply: null });
      this.open = false;
      this.flushReplyQueue(true);
      this.emitDisconnect();
      return Promise.reject(new Error('disconnected'));
    }
    if (this.quirks.switchProfileAt !== undefined && this.frameCount === this.quirks.switchProfileAt) {
      const n = Math.max(1, this.storage.profileCount);
      this.storage.ram.activeProfile = (this.storage.ram.activeProfile + 1) % n;
    }
    const reply = this.handleGeneric(req);
    this.frameLog.push({ req, reply: reply ? Array.from(reply) : null });
    if (!reply || !replyMatches(frame, reply)) {
      return new Promise((_, reject) => {
        setTimeout(() => reject(new TransportTimeoutError(Array.from(frame.slice(0, 2)))), timeoutMs);
      });
    }
    if (this.latencyMs <= 0) return this.replySoon(reply);
    return new Promise((resolve) => setTimeout(() => resolve(reply), this.latencyMs));
  }

  private commitGroup(group: number): void {
    const q = this.quirks;
    const ram = this.storage.ram;
    const flash = this.storage.flash;
    if (q.atOnceNeedsCommit) {
      flash.activeProfile = ram.activeProfile;
      flash.rgbSleep = ram.rgbSleep;
      for (let i = 0; i < ram.profiles.length && i < flash.profiles.length; i++) {
        flash.profiles[i].nameBytes = ram.profiles[i].nameBytes.slice();
      }
    }
    const pIdx = ram.activeProfile;
    const rp = ram.profiles[pIdx];
    const fp = flash.profiles[pIdx];
    if (!rp || !fp) return;
    if (group === 2) {
      this.perfCommitCount++;
      const revertFrom = q.commitReverts === true
        ? 1
        : (typeof q.commitReverts === 'number' && q.commitReverts >= 1 ? q.commitReverts : 0);
      const prefix = this.dirtyTriplePrefix(pIdx);
      const ramAxis = this.axisTable(ram, pIdx);
      const shouldRevert = revertFrom > 0 && this.perfCommitCount >= revertFrom;
      for (const [dk, oldRc] of [...this.dirtyTripleBeforeCommit.entries()]) {
        if (!dk.startsWith(prefix)) continue;
        if (shouldRevert) {
          const pk = dk.slice(prefix.length);
          const ax = ramAxis.get(pk);
          if (ax) {
            ax.axisRangeMax = oldRc.axisRangeMax;
            ax.axisCoefficient = oldRc.axisCoefficient;
          }
        }
        this.dirtyTripleBeforeCommit.delete(dk);
      }
    } else if (group === 0) {
      this.dirtyTripleBeforeCommit.clear();
    }
    if (group === 0 || group === 2) {
      fp.perf.clear();
      for (const [k, v] of rp.perf) fp.perf.set(k, v.slice());
      const ramAxis = this.axisTable(ram, pIdx);
      const flashAxis = this.axisTable(flash, pIdx);
      if (q.forgets) {
        for (const [k, v] of ramAxis) {
          const prev = flashAxis.get(k);
          flashAxis.set(k, prev
            ? { calibrate: v.calibrate, axisV2Id: v.axisV2Id, axisRangeMax: prev.axisRangeMax, axisCoefficient: prev.axisCoefficient }
            : { ...v });
        }
      } else {
        flashAxis.clear();
        for (const [k, v] of ramAxis) flashAxis.set(k, { ...v });
      }
    }
    if (group === 0 || group === 3) {
      fp.lightBase.clear();
      for (const [k, v] of rp.lightBase) fp.lightBase.set(k, v.slice());
      fp.palette.clear();
      for (const [k, v] of rp.palette) fp.palette.set(k, v.slice());
      fp.leds.clear();
      for (const [k, v] of rp.leds) fp.leds.set(k, v.map((r) => r.slice()));
    }
    if (group === 0 || group === 4) {
      fp.keymap = rp.keymap.map((layer) => layer.map((row) => row.slice()));
      if (rp.keymapMac) fp.keymapMac = rp.keymapMac.map((layer) => layer.map((row) => row.slice()));
    }
    if (group === 0 || group === 5) {
      fp.advanced.clear();
      for (const [k, v] of rp.advanced) fp.advanced.set(k, v.slice());
    }
    if (group === 7) {
      const ramAxis = this.axisTable(ram, pIdx);
      const flashAxis = this.axisTable(flash, pIdx);
      flashAxis.clear();
      for (const [k, v] of ramAxis) flashAxis.set(k, { ...v });
    }
  }

  private applyReadQuirks(req: number[], reply: Uint8Array): Uint8Array {
    const q = this.quirks;
    if (cmdMatches(req, q.echoOtherOn)) {
      const out = reply.slice();
      const [f, op, a] = req;
      if (f === 0x02 && op === 0x03 && a === 0x03) out[3] = (out[3] + 1) & 0xff;
      else if (f === 0x02 && ((op === 0x03 && a === 0x01) || (op === 0x0d && a === 0x01))) out[2] = (out[2] + 1) & 0xff;
      else out[2] = (out[2] + 1) & 0xff;
      return out;
    }
    if (cmdMatches(req, q.noEchoOn)) {
      const out = reply.slice();
      const [f, op, a] = req;
      if (f === 0x02 && op === 0x03 && a === 0x03) out[3] = (out[3] ^ 0xff) & 0xff;
      else out[2] = (out[2] ^ 0xff) & 0xff;
      return out;
    }
    if (q.shortReplyOn && cmdMatches(req, q.shortReplyOn.cmd)) {
      const out = reply.slice();
      const cut = readRecordHeaderLen(req) + q.shortReplyOn.bytes;
      for (let i = cut; i < REPORT_LENGTH; i++) out[i] = 0;
      return out;
    }
    return reply;
  }

  private handleGeneric(req: number[]): Uint8Array | null {
    const out = new Uint8Array(REPORT_LENGTH);
    const set = (bytes: readonly number[]) => { out.set(bytes.slice(0, REPORT_LENGTH)); return out; };
    const dyn = this.replyOverride?.(req);
    if (dyn === null) return null;
    if (dyn !== undefined) return set(dyn);
    const override = this.spec.overrideReply?.(req);
    if (override === null) return null;
    if (override !== undefined) return set(override);

    const q = this.quirks;
    const isWrite = isWriteOpcode(req);

    // Read-missing quirks before handling.
    if (!isWrite && cmdMatches(req, q.missing)) return null;
    if (!isWrite && this.hasWritten && cmdMatches(req, q.timeoutOn)) return null;

    const staleN = q.staleReads ?? 0;
    if (staleN > 0) {
      if (isWrite) {
        const readReq = readBackOf(req);
        if (readReq) {
          const key = genericStaleKey(this.storage.ram.activeProfile, readReq);
          if (key) {
            const oldOut = new Uint8Array(REPORT_LENGTH);
            const oldReply = this.dispatch(readReq, (bytes) => {
              oldOut.set(bytes.slice(0, REPORT_LENGTH));
              return oldOut;
            });
            if (oldReply) this.staleReadsMap.set(key, { reply: oldReply.slice(), remaining: staleN });
          }
        }
      } else {
        const key = genericStaleKey(this.storage.ram.activeProfile, req);
        if (key) {
          const entry = this.staleReadsMap.get(key);
          if (entry) {
            entry.remaining--;
            if (entry.remaining <= 0) this.staleReadsMap.delete(key);
            return this.applyReadQuirks(req, entry.reply.slice());
          }
        }
      }
    }

    const reply = this.dispatch(req, set);
    if (isWrite) {
      this.hasWritten = true;
      if (cmdMatches(req, q.timeoutWriteOn)) return null;
      return reply;
    }
    return reply ? this.applyReadQuirks(req, reply) : null;
  }

  private dispatch(req: number[], set: (bytes: readonly number[]) => Uint8Array): Uint8Array | null {
    const [f, op, a = 0, b = 0, c2 = 0] = req;
    const s = this.spec;
    const q = this.quirks;
    const ram = this.storage.ram;
    const flash = this.storage.flash;
    const prof = ram.profiles[ram.activeProfile] ?? ram.profiles[0];
    const mismatch = cmdMatches(req, q.mismatchOn);

    // ---------------------------------------------------------------- 01 device
    if (f === 0x01) {
      if (op === 0x01) {
        this.protocolVersionReads++;
        const protoStr = this.protocolVersionReads >= 2 && q.secondProtocol ? q.secondProtocol : q.protocol;
        const proto = protoStr ? parseProtocolString(protoStr) : (s.protocol ?? [1, 3, 0, 0]);
        return set([0x01, 0x01, ...proto]);
      }
      if (op === 0x02) {
        this.deviceInfoReads++;
        if (this.deviceInfoReads >= 2 && q.secondBoard) {
          const copy = this.storage.deviceInfo0102.slice();
          const clean = q.secondBoard.replace(/[^0-9a-fA-F]/g, '').padStart(8, '0');
          copy.splice(4, 4,
            parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16),
            parseInt(clean.slice(4, 6), 16), parseInt(clean.slice(6, 8), 16));
          return set(copy);
        }
        return set(this.storage.deviceInfo0102);
      }
      if (op === 0x03) return set(this.storage.features0103);
    }

    // ---------------------------------------------------------------- 02 global
    if (f === 0x02) {
      if (op === 0x02) {
        this.commitGroup(a);
        return set(req);
      }
      if (op === 0x03) {
        if (a === 0x00) return set([0x02, 0x03, 0x00, this.storage.profileCount]);
        if (a === 0x01) return set([0x02, 0x03, 0x01, ram.activeProfile]);
        if (a === 0x02) {
          // Applied at once: RAM and flash together (WR6), unless atOnceNeedsCommit (v6.48m M3).
          const count = Math.max(1, this.storage.profileCount);
          const next = mismatch ? ((b + 1) % count) : b;
          if (next < ram.profiles.length) {
            ram.activeProfile = next;
            if (!q.atOnceNeedsCommit) flash.activeProfile = next;
          }
          return set([0x02, 0x03, 0x02, ram.activeProfile]);
        }
        if (a === 0x03) {
          const target = ram.profiles[b];
          return set([0x02, 0x03, 0x03, b, ...(target?.nameBytes ?? [])]);
        }
        if (a === 0x04) {
          // Applied at once: RAM and flash together (WR6), unless atOnceNeedsCommit (v6.48m M3).
          const raw = req.slice(4, 36);
          let end = raw.length;
          while (end > 0 && raw[end - 1] === 0) end--;
          const stored = raw.slice(0, end);
          if (mismatch) {
            if (stored.length > 0) stored[0] = stored[0] === 0x41 ? 0x42 : 0x41;
            else stored.push(0x3f);
          }
          if (ram.profiles[b]) ram.profiles[b].nameBytes = stored.slice();
          if (!q.atOnceNeedsCommit && flash.profiles[b]) flash.profiles[b].nameBytes = stored.slice();
          return set(req);
        }
      }
      if (op === 0x04) {
        if (a === 0x01) return set([0x02, 0x04, 0x01, ram.systemMode]);
        if (a === 0x02) ram.systemMode = b;
        return set(req);
      }
      if (op === 0x05) {
        if (a === 0x00) return set([0x02, 0x05, 0x00, 0x06, 0, 1, 2, 3, 4, 5]);
        if (a === 0x01) return set([0x02, 0x05, 0x01, ram.pollingRate]);
        if (a === 0x02) ram.pollingRate = b;
        return set(req);
      }
      if (op === 0x07 && a === 0x00) {
        const sl = q.switchList;
        if (sl === 'silent') return null;
        if (sl === 'noEcho') return set([0x02, 0x07, 0xff, 0x00]);
        if (sl === 'short') return new Uint8Array([0x02, 0x07, 0x00]);
        if (sl === 'fixed' || sl?.startsWith('fixed:')) {
          const count = sl === 'fixed' ? 2 : Math.max(1, Math.min(255, Number(sl.slice(6)) || 1));
          const ids: number[] = [];
          for (let i = 0; i < count; i++) ids.push(...le16(0x3001 + i));
          return set([0x02, 0x07, 0x00, count, ...ids]);
        }
        return set([0x02, 0x07, 0x00, 0x00]);
      }
      if (op === 0x08 && a === 0x00) {
        const body = this.storage.areas.flatMap((ar) => [ar.id, ar.modes, ar.rows, ar.cols]);
        return set([0x02, 0x08, 0x00, this.storage.areasDeclaredCount, ...body]);
      }
      if (op === 0x0c && a === 0x00) {
        return set([0x02, 0x0c, 0x00, s.rtPrecisionUm ?? 1, 1]);
      }
      if (op === 0x0d) {
        if (a === 0x01) return set([0x02, 0x0d, 0x01, ...le16(ram.rgbSleep)]);
        if (a === 0x00) {
          // Applied at once: RAM and flash together (WR6), unless atOnceNeedsCommit (v6.48m M3).
          const val = read16(req, 3);
          const stored = mismatch ? (val === 120 ? 119 : val + 1) : val;
          ram.rgbSleep = stored;
          if (!q.atOnceNeedsCommit) flash.rgbSleep = stored;
          return set(req);
        }
      }
      if (op === 0x0e && a === 0x00) return set([0x02, 0x0e, 0x00, 0x10, 0xc0, 0x03]);
      if (op === 0x10) {
        if (a === 0x01) return set([0x02, 0x10, 0x01, ram.shake ? 1 : 0]);
        if (a === 0x00) ram.shake = b === 1;
        return set(req);
      }
      return set(req);
    }

    // ---------------------------------------------------------------- 03 layout
    if (f === 0x03) {
      if (op === 0x05) {
        const entries: number[] = [];
        for (let col = 0; col < 30; col++) {
          const k = this.keysByPos.get(posKey(a, col));
          const pad = !k ? s.padding?.find((p) => p.row === a && p.col === col) : undefined;
          const src = k ?? pad;
          entries.push(...le16(src ? encodeLayoutStyleEntry({ y: src.y, x: src.x, ratio: src.ratio }) : 0));
        }
        return set([0x03, 0x05, a, ...entries]);
      }
      if (op === 0x01) {
        const codes = this.activeKeymap(prof)[a]?.[b] ?? [];
        return set([0x03, 0x01, a, b, ...codes.flatMap((code) => le16(code))]);
      }
      if (op === 0x06) {
        const sys = a >> 4;
        const layer = a & 15;
        const src = sys === 1 && this.storage.factoryKeymapMac ? this.storage.factoryKeymapMac : this.storage.factoryKeymap;
        const codes = src[layer]?.[b] ?? [];
        return set([0x03, 0x06, a, b, ...codes.flatMap((code) => le16(code))]);
      }
      if (op === 0x03) {
        const code = this.activeKeymap(prof)[a]?.[b]?.[c2] ?? 0;
        return set([0x03, 0x03, a, b, c2, ...le16(code)]);
      }
      if (op === 0x04) {
        const row = this.activeKeymap(prof)[a]?.[b];
        if (row && c2 < row.length) {
          const code = read16(req, 5);
          row[c2] = mismatch ? (code === 0x04 ? 0x05 : 0x04) : code;
        }
        return set(req);
      }
    }

    // ---------------------------------------------------------------- 04 performance
    if (f === 0x04) {
      if (op === 0x01) {
        const pk = posKey(a, b);
        const rec = prof.perf.get(pk);
        const ax = this.axisTable(ram).get(pk);
        if (!rec || !ax) return set([0x04, 0x01, a, b]);
        return set([0x04, 0x01, a, b, ...rec, ax.calibrate, ...le16(ax.axisV2Id), ...le16(ax.axisRangeMax), ...le16(ax.axisCoefficient)]);
      }
      if (op === 0x02) {
        if (q.echoOnly) return set(req);
        const pk = posKey(a, b);
        const old = prof.perf.get(pk);
        const ax = this.axisTable(ram).get(pk);
        if (old && ax) {
          const next = req.slice(4, 20);
          const step = q.roundStep ?? s.rtPrecisionUm ?? 1;
          // Exception 1: round all 7 distance fields to mock's step (µm), to the nearest.
          for (let off = 1; off <= 13; off += 2) {
            let um = read16(next, off);
            if (step > 1) um = Math.round(um / step) * step;
            // floorRaise quirk: distances below floorRaise stored as floorRaise (actuation/RT fields).
            if (q.floorRaise !== undefined && off <= 9 && um < q.floorRaise) um = q.floorRaise;
            const [lo, hi] = le16(um);
            next[off] = lo;
            next[off + 1] = hi;
          }
          if (q.tieRelease) {
            next[3] = next[1];
            next[4] = next[2];
          }
          if (this.pendingWriteBackDiff) {
            this.pendingWriteBackDiff = false;
            const curRtp = read16(next, 7);
            const alt = curRtp + 100 <= ax.axisRangeMax ? curRtp + 100 : Math.max(100, curRtp - 100);
            const [lo, hi] = le16(alt);
            next[7] = lo;
            next[8] = hi;
          }
          if (mismatch) {
            const np = read16(next, 1);
            const alt = np + step <= ax.axisRangeMax ? np + step : Math.max(step, np - step);
            const [lo, hi] = le16(alt);
            next[1] = lo;
            next[2] = hi;
          }

          // Exception 2: drop axis fields outside FW_AXIS while keeping performance fields.
          const id = read16(req, 21);
          const rawRange = read16(req, 23);
          const rawCoef = read16(req, 25);
          const validTriple = id >= FW_AXIS.idMin && rawRange >= FW_AXIS.rangeMin && rawRange <= FW_AXIS.rangeMax && rawCoef >= FW_AXIS.coefMin;
          const oldRange = ax.axisRangeMax;
          const oldCoef = ax.axisCoefficient;
          const rcChanged = validTriple && !q.refuseTriple && (rawRange !== oldRange || rawCoef !== oldCoef);

          if (validTriple && !q.refuseTriple) {
            let nextRange = rawRange;
            let nextCoef = rawCoef;
            if (q.normaliseTriple) {
              const { stepUm, stepC } = q.normaliseTriple;
              if (stepUm !== undefined && Number.isFinite(stepUm) && stepUm > 0) {
                nextRange = Math.floor(nextRange / stepUm) * stepUm;
              }
              if (stepC !== undefined && Number.isFinite(stepC) && stepC > 0) {
                nextCoef = Math.floor(nextCoef / stepC) * stepC;
              }
            }
            if (q.maxRangeUm !== undefined && Number.isFinite(q.maxRangeUm) && nextRange > q.maxRangeUm) {
              nextRange = Math.max(0, Math.floor(q.maxRangeUm));
            }
            if (rcChanged) {
              const dk = `${this.dirtyTriplePrefix(ram.activeProfile)}${pk}`;
              if (!this.dirtyTripleBeforeCommit.has(dk)) {
                this.dirtyTripleBeforeCommit.set(dk, { axisRangeMax: oldRange, axisCoefficient: oldCoef });
              }
            }
            if (id !== ax.axisV2Id) ax.calibrate = 0;
            ax.axisV2Id = id;
            ax.axisRangeMax = nextRange;
            ax.axisCoefficient = nextCoef;

            if (rcChanged) {
              if (q.idMoves) {
                ax.axisV2Id = ax.axisV2Id >= 0xffff ? FW_AXIS.idMin : ax.axisV2Id + 1;
              }
              if (q.axisMoves) {
                next[15] = (next[15] + 1) & 0xff;
              }
              if (q.calDrops) {
                ax.calibrate = 0;
              }
              if (q.spreads) {
                this.applyTripleSpread(ram, pk, nextRange, nextCoef, q.spreads);
              }
            }
          }

          prof.perf.set(pk, next);
        }
        return set(req);
      }
      if (op === 0x03) {
        const vals: number[] = [];
        for (let col = 0; col < LED_MATRIX_COLS; col++) {
          const k = this.keysByPos.get(posKey(b, col));
          if (!k) { vals.push(0); continue; }
          const st = this.liveTravel.get(posKey(b, col));
          const route = st?.travelUm ?? 0;
          if (a === 0) vals.push(2600 + Math.round(route * 0.45));
          else if (a === 1) vals.push(route);
          else if (a === 2) vals.push(1);
          else if (a === 3) vals.push(st?.pressed ? 1 : 0);
          else vals.push(0);
        }
        return set([0x04, 0x03, a, b, ...vals.flatMap((v) => le16(v))]);
      }
    }

    // ---------------------------------------------------------------- 05 lighting
    if (f === 0x05) {
      const area = a;
      if (op === 0x01 && b === 0x00) return set([0x05, 0x01, area, 0x00, ...(prof.lightBase.get(area) ?? [])]);
      if (op === 0x01 && b === 0x01) return set([0x05, 0x01, area, 0x01, ...(prof.palette.get(area) ?? [])]);
      if (op === 0x02 && b === 0x00) {
        if (prof.lightBase.has(area)) {
          const next = req.slice(4, 10);
          if (mismatch) next[2] = (next[2] + 1) % 101;
          prof.lightBase.set(area, next);
        }
        return set(req);
      }
      if (op === 0x02 && b === 0x01) {
        if (prof.palette.has(area)) {
          const next = req.slice(4, 4 + PALETTE_SIZE * 4);
          if (q.hueRecompute) {
            for (let i = 0; i < PALETTE_SIZE; i++) {
              const o = i * 4;
              const derived = ((next[o] * 3 + next[o + 1] * 5 + next[o + 2] * 7) & 0xff) || 1;
              next[o + 3] = derived === next[o + 3] ? ((derived + 1) & 0xff) : derived;
            }
          }
          if (mismatch) next[2] = (next[2] + 1) & 0xff;
          prof.palette.set(area, next);
        }
        return set(req);
      }
      if (op === 0x03) {
        const leds = prof.leds.get(area) ?? [];
        const body: number[] = [];
        for (let i = 0; i < LED_RECORDS_PER_PACKET; i++) {
          const idx = b * LED_RECORDS_PER_PACKET + i;
          const rec = leds[idx];
          if (!rec) { body.push(0, 0, 0, 0); continue; }
          if (q.effectColours && rec[3] === 0x00) { body.push(0, 0, 0, 0); continue; }
          body.push(...rec);
        }
        return set([0x05, 0x03, area, b, ...body]);
      }
      if (op === 0x04) {
        // Exception 3: LED records past the area's count are ignored (stay zeros on read).
        const leds = prof.leds.get(area);
        if (leds) {
          for (let i = 0; i < LED_RECORDS_PER_PACKET; i++) {
            const idx = b * LED_RECORDS_PER_PACKET + i;
            if (idx >= leds.length) continue;
            const rec = req.slice(4 + i * 4, 8 + i * 4);
            if (mismatch && i === 0) {
              if (rec[3] === 0xff) rec[2] = (rec[2] + 1) & 0xff;
              else rec[3] = 0xff;
            }
            leds[idx] = rec;
          }
        }
        return set(req);
      }
    }

    // ---------------------------------------------------------------- 06 advanced
    if (f === 0x06) {
      const pk = posKey(a, b);
      if (op === 0x01) {
        return set([0x06, 0x01, a, b, ...(prof.advanced.get(pk) ?? [0])]);
      }
      if (op === 0x02) {
        if (c2 === 0) {
          if (mismatch) prof.advanced.set(pk, [1, 0x04, 0, 0, 0, 0, 0, 0, 0, 0xff, 0, 0, 0, ...le16(1500), ...le16(3000)]);
          else prof.advanced.delete(pk);
        } else {
          const next = req.slice(4);
          if (mismatch) {
            const kOff = c2 === 6 || c2 === 7 ? 3 : 1;
            next[kOff] = next[kOff] === 0x04 ? 0x05 : 0x04;
          }
          prof.advanced.set(pk, next);
        }
        // Apply 06 02 side effects on the key's 04 01 record.
        const perfRec = prof.perf.get(pk);
        const ax = this.axisTable(ram).get(pk);
        if (perfRec && q.tuningReset) {
          const wasMode0 = perfRec[0] === 0;
          const wasNp = read16(perfRec, 1);
          const resetNp = wasMode0 && wasNp === 2000 ? 1500 : 2000;
          const resetBytes = [
            0, ...le16(resetNp), ...le16(resetNp), ...le16(1000),
            ...le16(500), ...le16(500), ...le16(100), ...le16(100),
            perfRec[15],
          ];
          prof.perf.set(pk, resetBytes);
        }
        if (perfRec && (q.axisOnAssign || q.sideEffect === 'axis')) {
          const cur = prof.perf.get(pk)!;
          cur[15] = ((cur[15] + 1) & 0xff) || 1;
        }
        if (ax && q.sideEffect === 'calibrate') {
          ax.calibrate = ax.calibrate ? 0 : 1;
        }
        if (ax && q.sideEffect === 'triple') {
          ax.axisV2Id = (ax.axisV2Id + 1) & 0xffff;
        }
        if (q.writeBackDiffers) {
          this.pendingWriteBackDiff = true;
        }
        return set(req);
      }
    }

    return set([f, op, a, b]);
  }
}

export function createGenericMock(name: GenericMockName, opts?: GenericMockOptions): GenericMockTransport {
  return new GenericMockTransport(name, opts);
}
