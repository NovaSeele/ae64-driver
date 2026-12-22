// Pure per-keyboard switch record helpers for generic boards (SWL-2).
// Tracks each key's first-read switch triple, the last 8 R/c targets written by this app,
// and the last 8 differing R/c read-backs, so restores and D-2 witnesses stay provably safe.
// No Pinia store imports, no Vue imports, and no storage I/O.

import type { Performance } from '../protocol/types';
import { FW_AXIS } from '../protocol/switches';
import { SWITCH_BOUNDS } from '../protocol/genericWrite';
import type { KnownSwitchRow, SwitchTargetTriple, SwitchWitness } from '../protocol/genericWrite';
import { SHARED_SWITCHES } from '../data/sharedSwitches';

export const SWITCH_RECORD_SCHEMA = 'mkb-switch/1' as const;
export const SWITCH_RECORD_MAX = 8;

export type SwitchRC = { r: number; c: number };
export type SwitchCellRecord = {
  id: number;
  first: SwitchRC;
  wrote: SwitchRC[];
  got: SwitchRC[];
  fromProfile?: number;
};
export type SwitchRecordCells = Record<string, SwitchCellRecord>;
export type SwitchRecordFile = { schema: typeof SWITCH_RECORD_SCHEMA; cells: SwitchRecordCells };

const PROFILE_MIN = 0;
const PROFILE_MAX = 3;
const CELL_KEY_RE = /^([0-5]),([0-9]|1[0-9]|20)$/;
const RECORD_KEY_RE = /^([0-3]):([0-5]),([0-9]|1[0-9]|20)$/;

const TOP_KEYS: readonly string[] = ['schema', 'cells'];
const CELL_REQ_KEYS: readonly string[] = ['id', 'first', 'wrote', 'got'];
const CELL_OPT_KEYS: readonly string[] = ['fromProfile'];
const RC_KEYS: readonly string[] = ['r', 'c'];

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isInt = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

const isValidId = (v: unknown): v is number => isInt(v, FW_AXIS.idMin, 0xffff);
const isValidFwRange = (v: unknown): v is number => isInt(v, FW_AXIS.rangeMin, FW_AXIS.rangeMax);
const isValidFwCoef = (v: unknown): v is number => isInt(v, FW_AXIS.coefMin, 0xffff);
const isValidFwRC = (rc: SwitchRC): boolean => isValidFwRange(rc.r) && isValidFwCoef(rc.c);
const isValidU16RC = (rc: SwitchRC): boolean => isInt(rc.r, 0, 0xffff) && isInt(rc.c, 0, 0xffff);

function hasExactKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  for (const k of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  }
  for (const k of Object.keys(obj)) {
    if (!required.includes(k) && !optional.includes(k)) return false;
  }
  return true;
}

function ownCell(cells: SwitchRecordCells, key: string): SwitchCellRecord | undefined {
  return Object.prototype.hasOwnProperty.call(cells, key) ? cells[key] : undefined;
}

function cloneCell(rec: SwitchCellRecord): SwitchCellRecord {
  return {
    id: rec.id,
    first: { r: rec.first.r, c: rec.first.c },
    wrote: rec.wrote.map((w) => ({ r: w.r, c: w.c })),
    got: rec.got.map((g) => ({ r: g.r, c: g.c })),
    ...(rec.fromProfile !== undefined ? { fromProfile: rec.fromProfile } : {}),
  };
}

function hasRC(list: readonly SwitchRC[], r: number, c: number): boolean {
  return list.some((item) => item.r === r && item.c === c);
}

function appendRC(list: readonly SwitchRC[], rc: SwitchRC): SwitchRC[] {
  const out = list
    .filter((item) => item.r !== rc.r || item.c !== rc.c)
    .map((item) => ({ r: item.r, c: item.c }));
  out.push({ r: rc.r, c: rc.c });
  return out.length > SWITCH_RECORD_MAX ? out.slice(out.length - SWITCH_RECORD_MAX) : out;
}

function parseRC(raw: unknown, fwBounds: boolean): SwitchRC | null {
  if (!isPlainObject(raw) || !hasExactKeys(raw, RC_KEYS)) return null;
  if (fwBounds) {
    if (!isValidFwRange(raw.r) || !isValidFwCoef(raw.c)) return null;
  } else if (!isInt(raw.r, 0, 0xffff) || !isInt(raw.c, 0, 0xffff)) {
    return null;
  }
  return { r: raw.r as number, c: raw.c as number };
}

function parseRCArray(raw: unknown, fwBounds: boolean): SwitchRC[] | null {
  if (!Array.isArray(raw) || raw.length > SWITCH_RECORD_MAX) return null;
  const out: SwitchRC[] = [];
  for (const item of raw) {
    const parsed = parseRC(item, fwBounds);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

const tripleKey = (id: number, rangeMax: number, coefficient: number): string =>
  `${id}:${rangeMax}:${coefficient}`;

function isValidKnownRow(row: KnownSwitchRow): boolean {
  return isValidId(row.id)
    && isInt(row.rangeMax, SWITCH_BOUNDS.rangeMin, SWITCH_BOUNDS.rangeMax)
    && isInt(row.coefficient, SWITCH_BOUNDS.coefMin, SWITCH_BOUNDS.coefMax);
}

const SHARED_KNOWN_TRIPLES: ReadonlySet<string> = new Set(
  SHARED_SWITCHES.filter(isValidKnownRow).map((r) => tripleKey(r.id, r.rangeMax, r.coefficient)),
);

function buildExtraKnownTriples(knownRows?: readonly KnownSwitchRow[]): Set<string> | null {
  let extra: Set<string> | null = null;
  if (knownRows?.length) {
    for (const row of knownRows) {
      if (!isValidKnownRow(row)) continue;
      if (!extra) extra = new Set();
      extra.add(tripleKey(row.id, row.rangeMax, row.coefficient));
    }
  }
  return extra;
}

function isKnownTriple(
  id: number,
  rangeMax: number,
  coefficient: number,
  extra: ReadonlySet<string> | null,
): boolean {
  const k = tripleKey(id, rangeMax, coefficient);
  return SHARED_KNOWN_TRIPLES.has(k) || (extra !== null && extra.has(k));
}

/** R5 predicate: true when at least one read key holds an exact triple in `SHARED_SWITCHES` or valid `knownRows`. */
export function hasKnownSwitchTriple(
  perfNow: ReadonlyMap<string, Performance>,
  knownRows?: readonly KnownSwitchRow[],
): boolean {
  const extra = buildExtraKnownTriples(knownRows);
  for (const p of perfNow.values()) {
    if (isKnownTriple(p.axisV2Id, p.axisRangeMax, p.axisCoefficient, extra)) return true;
  }
  return false;
}

/** Canonical cell key `"<profile>:<r>,<c>"` used in `SwitchRecordCells`. */
export function switchCellKey(profile: number, cell: string): string {
  return `${profile}:${cell}`;
}

/**
 * Strict parser for `ae64:mkb-switch:<kbKey>` (`mkb-switch/1`).
 * Rejects unknown/missing keys, non-integers, `id < 0x1000`, `first`/`wrote` outside `FW_AXIS`,
 * `got` outside uint16, lists longer than `SWITCH_RECORD_MAX`, and invalid keys or `fromProfile`.
 */
export function parseSwitchRecord(raw: unknown): SwitchRecordFile | null {
  if (!isPlainObject(raw) || !hasExactKeys(raw, TOP_KEYS)) return null;
  if (raw.schema !== SWITCH_RECORD_SCHEMA) return null;
  if (!isPlainObject(raw.cells)) return null;

  const cells: SwitchRecordCells = {};
  for (const [key, val] of Object.entries(raw.cells)) {
    const match = RECORD_KEY_RE.exec(key);
    if (!match) return null;
    const profile = Number(match[1]);
    if (!isPlainObject(val) || !hasExactKeys(val, CELL_REQ_KEYS, CELL_OPT_KEYS)) return null;
    if (!isValidId(val.id)) return null;
    const first = parseRC(val.first, true);
    if (!first) return null;
    const wrote = parseRCArray(val.wrote, true);
    if (!wrote) return null;
    const got = parseRCArray(val.got, false);
    if (!got) return null;

    let fromProfile: number | undefined;
    if (Object.prototype.hasOwnProperty.call(val, 'fromProfile')) {
      if (!isInt(val.fromProfile, PROFILE_MIN, PROFILE_MAX) || val.fromProfile === profile) return null;
      fromProfile = val.fromProfile;
    }

    cells[key] = {
      id: val.id,
      first,
      wrote,
      got,
      ...(fromProfile !== undefined ? { fromProfile } : {}),
    };
  }

  return { schema: SWITCH_RECORD_SCHEMA, cells };
}

/**
 * Records `first` for every valid read in `profile`.
 * - Never overwrites an existing cell whose `id` equals the read `id`.
 * - Replaces an existing cell whose `id` differs (changed outside this app).
 * - Copies `first` and sets `fromProfile` when the read R/c is in `wrote` of the same cell in another profile with the same `id`.
 * - Reads outside `FW_AXIS` or with `id < 0x1000` get no record.
 */
export function withFirsts(
  cells: SwitchRecordCells,
  profile: number,
  reads: ReadonlyMap<string, Performance>,
): SwitchRecordCells {
  if (!isInt(profile, PROFILE_MIN, PROFILE_MAX)) return cells;

  let next: SwitchRecordCells | null = null;
  const ensureNext = (): SwitchRecordCells => {
    if (!next) {
      next = {};
      for (const [k, v] of Object.entries(cells)) next[k] = cloneCell(v);
    }
    return next;
  };

  for (const [cell, perf] of reads) {
    if (!CELL_KEY_RE.test(cell)) continue;
    const id = perf.axisV2Id;
    const r = perf.axisRangeMax;
    const c = perf.axisCoefficient;
    if (!isValidId(id) || !isValidFwRange(r) || !isValidFwCoef(c)) continue;

    const key = switchCellKey(profile, cell);
    const existing = ownCell(cells, key);
    if (existing && existing.id === id) continue;

    let copiedFrom: { first: SwitchRC; originProfile: number } | null = null;
    for (const preferDirect of [true, false]) {
      for (let p = PROFILE_MIN; p <= PROFILE_MAX; p++) {
        if (p === profile) continue;
        const other = ownCell(cells, switchCellKey(p, cell));
        if (!other || other.id !== id) continue;
        if (preferDirect && other.fromProfile !== undefined) continue;
        if (!preferDirect && other.fromProfile === undefined) continue;
        if (!hasRC(other.wrote, r, c)) continue;
        const originProfile = other.fromProfile !== undefined && other.fromProfile !== profile ? other.fromProfile : p;
        copiedFrom = { first: { r: other.first.r, c: other.first.c }, originProfile };
        break;
      }
      if (copiedFrom) break;
    }

    const dst = ensureNext();
    dst[key] = copiedFrom
      ? { id, first: copiedFrom.first, wrote: [], got: [], fromProfile: copiedFrom.originProfile }
      : { id, first: { r, c }, wrote: [], got: [] };
  }

  return next ?? cells;
}

/** Purely appends `rc` to `cells[key].wrote` (newest last, deduplicated, capped to `SWITCH_RECORD_MAX`). */
export function withWrote(cells: SwitchRecordCells, key: string, rc: SwitchRC): SwitchRecordCells {
  if (!RECORD_KEY_RE.test(key) || !isValidFwRC(rc)) return cells;
  const cur = ownCell(cells, key);
  if (!cur) return cells;
  const out: SwitchRecordCells = {};
  for (const [k, v] of Object.entries(cells)) out[k] = cloneCell(v);
  out[key] = { ...cloneCell(cur), wrote: appendRC(cur.wrote, rc) };
  return out;
}

/** Purely appends `rc` to `cells[key].got` (newest last, deduplicated, capped to `SWITCH_RECORD_MAX`). */
export function withGot(cells: SwitchRecordCells, key: string, rc: SwitchRC): SwitchRecordCells {
  if (!RECORD_KEY_RE.test(key) || !isValidU16RC(rc)) return cells;
  const cur = ownCell(cells, key);
  if (!cur) return cells;
  const out: SwitchRecordCells = {};
  for (const [k, v] of Object.entries(cells)) out[k] = cloneCell(v);
  out[key] = { ...cloneCell(cur), got: appendRC(cur.got, rc) };
  return out;
}

/**
 * Pure cell-by-cell merge of `base` (freshly read from storage) and `overlay` (local changes),
 * keeping every other tab's cells and combining `wrote`/`got` history for matching ids.
 */
export function mergeSwitchCells(
  base: SwitchRecordCells,
  overlay: SwitchRecordCells,
): SwitchRecordCells {
  const out: SwitchRecordCells = {};
  for (const [k, v] of Object.entries(base)) out[k] = cloneCell(v);
  for (const [k, over] of Object.entries(overlay)) {
    const cur = ownCell(out, k);
    if (!cur || cur.id !== over.id) {
      out[k] = cloneCell(over);
      continue;
    }
    let wrote = cur.wrote.map((w) => ({ r: w.r, c: w.c }));
    for (const w of over.wrote) wrote = appendRC(wrote, w);
    let got = cur.got.map((g) => ({ r: g.r, c: g.c }));
    for (const g of over.got) got = appendRC(got, g);
    const keepOverlayFirst = cur.fromProfile !== undefined && over.fromProfile === undefined;
    const first = keepOverlayFirst ? { r: over.first.r, c: over.first.c } : { r: cur.first.r, c: cur.first.c };
    const fromProfile = keepOverlayFirst ? undefined : cur.fromProfile;
    out[k] = {
      id: cur.id,
      first,
      wrote,
      got,
      ...(fromProfile !== undefined ? { fromProfile } : {}),
    };
  }
  return out;
}

/**
 * Picks a deterministic D-2 witness for `profile` (lowest row, then column):
 * checks this profile first, then the same cell in other profiles (lowest profile first).
 * All four D-2 conditions must hold, and only `wrote` (never `got`) qualifies.
 */
export function pickWitness(
  cells: SwitchRecordCells,
  profile: number,
  perfNow: ReadonlyMap<string, Performance>,
  knownRows?: readonly KnownSwitchRow[],
): SwitchWitness | undefined {
  if (!isInt(profile, PROFILE_MIN, PROFILE_MAX)) return undefined;
  const extra = buildExtraKnownTriples(knownRows);

  const entries: Array<{ row: number; col: number; cell: string; perf: Performance }> = [];
  for (const [cell, perf] of perfNow) {
    const match = CELL_KEY_RE.exec(cell);
    if (!match) continue;
    entries.push({ row: Number(match[1]), col: Number(match[2]), cell, perf });
  }
  entries.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));

  const tryCell = (
    rec: SwitchCellRecord | undefined,
    row: number,
    col: number,
    perf: Performance,
  ): SwitchWitness | undefined => {
    if (!rec || !isValidId(rec.id) || !isValidFwRC(rec.first)) return undefined;
    if (perf.axisV2Id !== rec.id) return undefined;
    if (!isInt(perf.axisRangeMax, 0, 0xffff) || !isInt(perf.axisCoefficient, 0, 0xffff)) return undefined;
    if (!isKnownTriple(rec.id, rec.first.r, rec.first.c, extra)) return undefined;
    const matched = rec.wrote.find((w) => isValidFwRC(w) && w.r === perf.axisRangeMax && w.c === perf.axisCoefficient);
    if (!matched) return undefined;
    return {
      row,
      col,
      first: { axisV2Id: rec.id, rangeUm: rec.first.r, coefficient: rec.first.c },
      wrote: { rangeUm: matched.r, coefficient: matched.c },
    };
  };

  for (const { row, col, cell, perf } of entries) {
    const w = tryCell(ownCell(cells, switchCellKey(profile, cell)), row, col, perf);
    if (w) return w;
  }

  for (const { row, col, cell, perf } of entries) {
    for (let p = PROFILE_MIN; p <= PROFILE_MAX; p++) {
      if (p === profile) continue;
      const w = tryCell(ownCell(cells, switchCellKey(p, cell)), row, col, perf);
      if (w) return w;
    }
  }

  return undefined;
}

/**
 * Selects cells whose journal `before` R/c may be restored via Lock 2's `switchBefore` door.
 * A cell enters the map only when:
 * 1. `before` has a non-zero, FW_AXIS-valid triple;
 * 2. `cells` has a record for this exact profile and cell;
 * 3. `id` is equal in `reread`, `before`, and record;
 * 4. `reread`'s R/c is in `wrote` or `got`;
 * 5. `before`'s R/c differs from `reread`'s R/c.
 */
export function restoreTriples(
  cells: SwitchRecordCells,
  profile: number,
  before: ReadonlyMap<string, Performance>,
  reread: ReadonlyMap<string, Performance>,
): Map<string, SwitchTargetTriple> {
  const out = new Map<string, SwitchTargetTriple>();
  if (!isInt(profile, PROFILE_MIN, PROFILE_MAX)) return out;

  for (const [cell, bef] of before) {
    if (!CELL_KEY_RE.test(cell)) continue;
    if (!isValidId(bef.axisV2Id) || !isValidFwRange(bef.axisRangeMax) || !isValidFwCoef(bef.axisCoefficient)) {
      continue;
    }
    const rec = ownCell(cells, switchCellKey(profile, cell));
    if (!rec) continue;
    const cur = reread.get(cell);
    if (!cur) continue;
    if (cur.axisV2Id !== bef.axisV2Id || rec.id !== bef.axisV2Id) continue;
    if (!isInt(cur.axisRangeMax, 0, 0xffff) || !isInt(cur.axisCoefficient, 0, 0xffff)) continue;
    if (bef.axisRangeMax === cur.axisRangeMax && bef.axisCoefficient === cur.axisCoefficient) continue;
    if (!hasRC(rec.wrote, cur.axisRangeMax, cur.axisCoefficient) && !hasRC(rec.got, cur.axisRangeMax, cur.axisCoefficient)) {
      continue;
    }
    out.set(cell, {
      axisV2Id: bef.axisV2Id,
      rangeUm: bef.axisRangeMax,
      coefficient: bef.axisCoefficient,
    });
  }

  return out;
}
