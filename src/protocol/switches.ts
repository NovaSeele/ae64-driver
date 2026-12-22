// Static switch catalogs of the AE64 Max (board 0030000d) and the AE64 Pro (board 0030000a), snapshots of the vendor's axis lists.
// Never fetched at runtime. The switch triple comes from the `detail_*` columns, not the top-level range.
import maxData from '../data/switches-0030000D.json';
import proData from '../data/switches-0030000A.json';
import type { Performance } from './types';

export type SwitchTriple = Pick<Performance, 'axisV2Id' | 'axisRangeMax' | 'axisCoefficient'>;

/** Firmware 04 02 limits (REPORT.md): anything outside is silently dropped. */
export const FW_AXIS = { idMin: 0x1000, rangeMin: 1000, rangeMax: 5000, coefMin: 4096 } as const;

/**
 * Starry Pupil (星瞳轴) moved from id 2128 to 18560 on the maker's AE64 Max list (re-read 2026-12-22,
 * same R 3600 µm and c 20224). Used so older keys, backups and saved curve ids still resolve to Starry Pupil
 * without adding 2128 (< 0x1000) to any catalog or writing 2128 back.
 */
export const MOVED_SWITCH = Object.freeze({
  oldId: 2128,
  newId: 18560,
  rangeMax: 3600,
  coefficient: 20224,
} as const);

/** Maps a moved switch id to its current catalog id (2128 -> 18560); leaves every other id unchanged. */
export function currentSwitchId(id: number): number {
  return id === MOVED_SWITCH.oldId ? MOVED_SWITCH.newId : id;
}

/** Maps the exact moved Starry Pupil triple (2128/3600/20224) to 18560/3600/20224; leaves every other triple unchanged. */
export function renewTriple(t: SwitchTriple): SwitchTriple {
  if (
    t.axisV2Id === MOVED_SWITCH.oldId
    && t.axisRangeMax === MOVED_SWITCH.rangeMax
    && t.axisCoefficient === MOVED_SWITCH.coefficient
  ) {
    return { axisV2Id: MOVED_SWITCH.newId, axisRangeMax: t.axisRangeMax, axisCoefficient: t.axisCoefficient };
  }
  return t;
}

export interface SwitchEntry {
  /** detail_axis_id (= Performance.axisV2Id). */
  id: number;
  /** axis_name, shown as-is. */
  name: string;
  group: 'JIANGWAN' | 'GATERON' | 'TTC' | 'Other';
  /** detail_axis_range_max (µm). */
  rangeMax: number;
  /** detail_axis_coefficient. */
  coefficient: number;
  /** axis_color; '' when empty. */
  color: string;
}

type Group = SwitchEntry['group'];

interface CatalogData { row_fields: string[]; groups: (string | number)[][]; rows: unknown }

function buildCatalog(data: CatalogData): readonly SwitchEntry[] {
  const col = (name: string): number => {
    const i = data.row_fields.indexOf(name);
    if (i < 0) throw new Error(`switch catalog: column ${name} missing`);
    return i;
  };
  const C = {
    group: col('group_type_id'), name: col('axis_name'), color: col('axis_color'),
    id: col('detail_axis_id'), range: col('detail_axis_range_max'), coef: col('detail_axis_coefficient'),
  };
  // groups rows: [group_type_id, Chinese name, English name, …]
  const groupOf = new Map<number, Group>(data.groups.map((g) => [g[0] as number, g[2] as Group]));
  const out: SwitchEntry[] = [];
  const ids = new Set<number>();
  for (const row of data.rows as (string | number)[][]) {
    const id = row[C.id] as number;
    if (ids.has(id)) continue; // keep the first occurrence
    const group = groupOf.get(row[C.group] as number);
    if (!group) throw new Error(`switch catalog: unknown group ${String(row[C.group])}`);
    ids.add(id);
    out.push(Object.freeze({
      id, name: row[C.name] as string, group,
      rangeMax: row[C.range] as number, coefficient: row[C.coef] as number,
      color: (row[C.color] as string) || '',
    }));
  }
  return Object.freeze(out);
}

/** Group order of the Max catalog. */
export const SWITCH_GROUPS: readonly Group[] = maxData.groups.map((g) => g[2] as Group);

const MAX_CATALOG = buildCatalog(maxData);
const PRO_CATALOG = buildCatalog(proData);

/** The catalog for a board ('0030000d' Max, '0030000a' Pro, case-insensitive), or null for any other board. */
export function switchCatalogFor(boardIdHex: string | null | undefined): readonly SwitchEntry[] | null {
  switch (boardIdHex?.toLowerCase()) {
    case '0030000d': return MAX_CATALOG;
    case '0030000a': return PRO_CATALOG;
    default: return null;
  }
}

export function findSwitch(catalog: readonly SwitchEntry[] | null, axisV2Id: number): SwitchEntry | undefined {
  return catalog?.find((e) => e.id === axisV2Id);
}

/** True when the triple equals one catalog entry exactly (id, rangeMax and coefficient). */
export function isCatalogTriple(catalog: readonly SwitchEntry[] | null, t: SwitchTriple): boolean {
  const e = findSwitch(catalog, t.axisV2Id);
  return !!e && e.rangeMax === t.axisRangeMax && e.coefficient === t.axisCoefficient;
}

function boundsOf(catalog: readonly SwitchEntry[] | null, pick: (e: SwitchEntry) => number): { min: number; max: number } | null {
  if (!catalog?.length) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const e of catalog) {
    const v = pick(e);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

/** Smallest and largest rangeMax (µm) over the board's list, or null without a list. */
export function rangeBounds(catalog: readonly SwitchEntry[] | null): { min: number; max: number } | null {
  return boundsOf(catalog, (e) => e.rangeMax);
}

/** Smallest and largest coefficient over the board's list, or null without a list. */
export function coefBounds(catalog: readonly SwitchEntry[] | null): { min: number; max: number } | null {
  return boundsOf(catalog, (e) => e.coefficient);
}

/** A custom triple: the key's latest-read id or an id of the board's list, never below 0x1000; whole R and c within the list's bounds. */
export function isCustomTriple(catalog: readonly SwitchEntry[] | null, t: SwitchTriple, currentId: number): boolean {
  const rb = rangeBounds(catalog), cb = coefBounds(catalog);
  if (!rb || !cb || !Number.isInteger(t.axisV2Id) || t.axisV2Id < FW_AXIS.idMin) return false;
  if (t.axisV2Id !== currentId && !findSwitch(catalog, t.axisV2Id)) return false;
  return Number.isInteger(t.axisRangeMax) && t.axisRangeMax >= rb.min && t.axisRangeMax <= rb.max
    && Number.isInteger(t.axisCoefficient) && t.axisCoefficient >= cb.min && t.axisCoefficient <= cb.max;
}
