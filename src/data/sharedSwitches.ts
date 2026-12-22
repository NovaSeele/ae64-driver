// Shared maker-confirmed switch list: union of AE64 Max, AE64 Pro, and switches-extra.json (pure, no Vue/HID).
import { switchCatalogFor } from '../protocol/switches';
import type { SwitchEntry } from '../protocol/switches';
import extraData from './switches-extra.json';
import { switchAka, switchBrand, switchName } from './switchDisplay';
import { foldText } from './textFold';
import type { CustomLike } from './customSwitch';

export interface SharedSwitch extends SwitchEntry {
  uid: string;
  aka: string;
}

interface ExtraRow {
  id: number;
  name: string;
  rangeUm: number;
  coefficient: number;
  color: string;
  readyUid?: string;
}

function buildShared(): readonly SharedSwitch[] {
  const out: SharedSwitch[] = [];
  const seen = new Set<number>();
  const push = (entry: SwitchEntry, readyUid?: string): void => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    out.push(Object.freeze({
      id: entry.id,
      name: entry.name,
      group: entry.group,
      rangeMax: entry.rangeMax,
      coefficient: entry.coefficient,
      color: entry.color,
      uid: readyUid ?? `r-m${entry.id}`,
      aka: switchAka(entry.id),
    }));
  };
  for (const e of switchCatalogFor('0030000d')!) push(e);
  for (const e of switchCatalogFor('0030000a')!) push(e);
  for (const r of (extraData as { rows: ExtraRow[] }).rows) {
    push({
      id: r.id,
      name: r.name,
      group: 'Other',
      rangeMax: r.rangeUm,
      coefficient: r.coefficient,
      color: r.color || '',
    }, r.readyUid);
  }
  return Object.freeze(out);
}

/** All 83 maker-confirmed switch rows: Max list, then Pro-only rows, then extra rows; one per id. */
export const SHARED_SWITCHES: readonly SharedSwitch[] = buildShared();

const BY_UID: ReadonlyMap<string, SharedSwitch> = new Map(SHARED_SWITCHES.map((r) => [r.uid, r]));
const BY_ID: ReadonlyMap<number, SharedSwitch> = new Map(SHARED_SWITCHES.map((r) => [r.id, r]));

function searchText(row: SharedSwitch): string {
  return foldText(`${switchBrand(row.id) ?? ''} ${switchName(row)} ${row.aka} ${row.name}`);
}

const HAYSTACK_BY_ID: ReadonlyMap<number, string> = new Map(SHARED_SWITCHES.map((r) => [r.id, searchText(r)]));

export function findShared(uid: string): SharedSwitch | undefined {
  return BY_UID.get(uid);
}

export function sharedById(id: number): SharedSwitch | undefined {
  return BY_ID.get(id);
}

export function sharedToCustomLike(row: SharedSwitch): CustomLike {
  return {
    uid: row.uid,
    name: switchName(row),
    maker: switchBrand(row.id) ?? '',
    rangeUm: row.rangeMax,
    coefficient: row.coefficient,
    curveFrom: { id: row.id },
  };
}

/** Shared rows whose id the board's own list lacks (all 83 for null), sorted by maker A–Z (unknown last), then name. */
export function sharedMissingFrom(catalog: readonly SwitchEntry[] | null): SharedSwitch[] {
  const present = catalog ? new Set(catalog.map((e) => e.id)) : null;
  const rows = present ? SHARED_SWITCHES.filter((r) => !present.has(r.id)) : [...SHARED_SWITCHES];
  return rows.sort((a, b) => {
    const am = switchBrand(a.id);
    const bm = switchBrand(b.id);
    return (am === null ? 1 : 0) - (bm === null ? 1 : 0)
      || (am && bm ? am.localeCompare(bm, 'en', { sensitivity: 'base' }) : 0)
      || switchName(a).localeCompare(switchName(b), 'en', { sensitivity: 'base' });
  });
}

/** Case- and accent-folded substring match over maker, English name, aka, and original Chinese row name. */
export function sharedMatches(row: SharedSwitch, foldedQuery: string): boolean {
  const q = foldText(foldedQuery);
  if (!q) return true;
  const hay = HAYSTACK_BY_ID.get(row.id) ?? searchText(row);
  return hay.includes(q);
}
