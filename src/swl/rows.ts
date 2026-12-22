// Row eligibility, shared-list comparison, import eligibility and triple lookup (SWL step 3 §3–4).
import { SHARED_SWITCHES, sharedById } from '../data/sharedSwitches';
import { FW_AXIS, switchCatalogFor } from '../protocol/switches';
import type { SwitchTriple } from '../protocol/switches';
import { getSwitchList } from './store';
import { normalizeBoardHex } from './types';
import type { ParsedSwl, SwlRow } from './types';

export type RowState = 'ok' | 'outside' | 'fixedList';
export type ListResult = 'used' | 'notUsable';

export interface SwlBounds {
  readonly rMin: number;
  readonly rMax: number;
  readonly cMin: number;
  readonly cMax: number;
}

function computeSharedBounds(): SwlBounds {
  let rMin = Infinity;
  let rMax = -Infinity;
  let cMin = Infinity;
  let cMax = -Infinity;
  for (const s of SHARED_SWITCHES) {
    if (s.rangeMax < rMin) rMin = s.rangeMax;
    if (s.rangeMax > rMax) rMax = s.rangeMax;
    if (s.coefficient < cMin) cMin = s.coefficient;
    if (s.coefficient > cMax) cMax = s.coefficient;
  }
  return Object.freeze({ rMin, rMax, cMin, cMax });
}

/** Safe range and coefficient bounds computed dynamically from SHARED_SWITCHES. */
export const SWL_BOUNDS: SwlBounds = computeSharedBounds();

/**
 * Classifies one imported row:
 * - `'fixedList'` when `listKind` is `'v1'`
 * - `'ok'` when whole numbers, `id` in `0x1000..0xffff`, and R/c lie within `SWL_BOUNDS`
 * - `'outside'` otherwise.
 */
export function rowState(
  row: Pick<SwlRow, 'id' | 'rangeUm' | 'coefficient'>,
  listKind: string,
): RowState {
  if (listKind.toLowerCase() === 'v1') return 'fixedList';
  if (
    Number.isInteger(row.id)
    && row.id >= FW_AXIS.idMin
    && row.id <= 0xffff
    && Number.isInteger(row.rangeUm)
    && row.rangeUm >= SWL_BOUNDS.rMin
    && row.rangeUm <= SWL_BOUNDS.rMax
    && Number.isInteger(row.coefficient)
    && row.coefficient >= SWL_BOUNDS.cMin
    && row.coefficient <= SWL_BOUNDS.cMax
  ) {
    return 'ok';
  }
  return 'outside';
}

/** True when `row.id` exists in SHARED_SWITCHES with a different R or c. */
export function differsFromShared(row: Pick<SwlRow, 'id' | 'rangeUm' | 'coefficient'>): boolean {
  const known = sharedById(row.id);
  if (!known) return false;
  return known.rangeMax !== row.rangeUm || known.coefficient !== row.coefficient;
}

/** Counts how many rows are selectable (`rowState === 'ok'`). */
export function usableRowCount(rows: readonly SwlRow[], listKind: string): number {
  let count = 0;
  for (const r of rows) {
    if (rowState(r, listKind) === 'ok') count += 1;
  }
  return count;
}

/** `'used'` when at least one row can be chosen; `'notUsable'` for shape, unreadable, v1, or zero usable rows. */
export function listResult(parsed: ParsedSwl): ListResult {
  if (parsed.kind !== 'list') return 'notUsable';
  return usableRowCount(parsed.rows, parsed.listKind) > 0 ? 'used' : 'notUsable';
}

/** False for AE64 Max (`0030000d`) and Pro (`0030000a`) (whose built-in lists stay the only ones) and invalid board ids. */
export function acceptsImport(boardIdHex: string | null | undefined): boolean {
  const board = normalizeBoardHex(boardIdHex);
  if (!board) return false;
  return switchCatalogFor(board) === null;
}

/** Selectable triples stored in this board's own imported list (always empty for Max/Pro or missing/v1 lists). */
export function ownListTriples(boardIdHex: string | null | undefined): SwitchTriple[] {
  if (!acceptsImport(boardIdHex)) return [];
  const stored = getSwitchList(boardIdHex);
  if (!stored) return [];
  const out: SwitchTriple[] = [];
  for (const r of stored.rows) {
    if (rowState(r, stored.kind) === 'ok') {
      out.push({ axisV2Id: r.id, axisRangeMax: r.rangeUm, axisCoefficient: r.coefficient });
    }
  }
  return out;
}
