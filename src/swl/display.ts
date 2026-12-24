// Display-only layer for a keyboard's own imported switch list (pure: no Vue, no i18n, no Pinia).
// Storage, server payloads, copy/file/send and write paths never read this.
import { sharedById } from '../data/sharedSwitches';
import { makerOfGroup, makerTabs, switchAka, switchBrand, switchName } from '../data/switchDisplay';
import { foldText } from '../data/textFold';
import type { SwlRow } from './types';

export type OwnRowInput = Pick<SwlRow, 'id' | 'rangeUm' | 'coefficient' | 'name' | 'group'>;

export interface OwnRowDisplay {
  name: string;
  maker: string | null;
  known: boolean;
}

// Display-only names for switches not in any built-in catalog or shared list; raw name must match exactly.
const EXTRA_NAMES: readonly { id: number; raw: string; name: string }[] = [
  { id: 14976, raw: '哪吒轴', name: 'Nezha' },
];

/** Turns one own-list row into its shown name and maker; callers keep their own empty-name fallbacks. */
export function ownRowDisplay(row: OwnRowInput): OwnRowDisplay {
  const rawName = row.name.trim();
  const shared = sharedById(row.id);
  const known = Boolean(
    shared
    && ((row.rangeUm === shared.rangeMax && row.coefficient === shared.coefficient)
      || (rawName !== '' && rawName === shared.name.trim())),
  );
  if (known && shared) {
    return {
      name: switchName(shared),
      maker: switchBrand(shared.id) ?? makerOfGroup(row.group),
      known: true,
    };
  }
  const extra = EXTRA_NAMES.find((e) => e.id === row.id && e.raw === rawName);
  return {
    name: extra ? extra.name : rawName,
    maker: makerOfGroup(row.group),
    known: false,
  };
}

/** Case- and accent-folded search match over shown name, maker, aka (when known), raw name and raw group. */
export function ownRowMatches(row: OwnRowInput, foldedQuery: string): boolean {
  const q = foldText(foldedQuery);
  if (!q) return true;
  const d = ownRowDisplay(row);
  const aka = d.known ? switchAka(row.id) : '';
  return foldText(`${d.name} ${d.maker ?? ''} ${aka} ${row.name} ${row.group}`).includes(q);
}

/** Groups own-list items into picker tabs via makerTabs, merging makers that differ only in case (preferring a known row's spelling). */
export function ownListTabs<T extends OwnRowInput>(
  items: readonly T[],
): { id: string; label: string | null; entries: T[] }[];
export function ownListTabs<T>(
  items: readonly T[],
  rowOf: (item: T) => OwnRowInput,
): { id: string; label: string | null; entries: T[] }[];
export function ownListTabs<T>(
  items: readonly T[],
  rowOf: (item: T) => OwnRowInput = (item) => item as unknown as OwnRowInput,
): { id: string; label: string | null; entries: T[] }[] {
  const displays = items.map((item) => ownRowDisplay(rowOf(item)));
  const canonical = new Map<string, string>();
  const fromKnown = new Set<string>();
  for (const d of displays) {
    if (!d.maker) continue;
    const lc = d.maker.toLowerCase();
    if (d.known && !fromKnown.has(lc)) {
      canonical.set(lc, d.maker);
      fromKnown.add(lc);
    } else if (!canonical.has(lc)) {
      canonical.set(lc, d.maker);
    }
  }
  const byItem = new Map<T, string | null>();
  items.forEach((item, i) => {
    const m = displays[i].maker;
    byItem.set(item, m ? (canonical.get(m.toLowerCase()) ?? m) : null);
  });
  return makerTabs(items, (item) => byItem.get(item) ?? null);
}
