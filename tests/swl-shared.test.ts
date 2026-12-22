// SWL: shared maker-confirmed switch list (83 rows), 49 ready-made entries, uid continuity, bounds, search, and R/c pairs.
import { describe, expect, it } from 'vitest';
import maxJson from '../src/data/switches-0030000D.json';
import proJson from '../src/data/switches-0030000A.json';
import extraJson from '../src/data/switches-extra.json';
import { coefBounds, rangeBounds, switchCatalogFor } from '../src/protocol/switches';
import { READY_SWITCHES, findReadySwitch } from '../src/data/readySwitches';
import { switchAka, switchBrand, switchName } from '../src/data/switchDisplay';
import { foldText, knownCustomUids } from '../src/data/customSwitch';
import {
  SHARED_SWITCHES, findShared, sharedById, sharedMatches, sharedMissingFrom, sharedToCustomLike,
} from '../src/data/sharedSwitches';

const MAX_CATALOG = switchCatalogFor('0030000d')!;
const PRO_CATALOG = switchCatalogFor('0030000a')!;

function rawTriples(data: { row_fields: string[]; rows: unknown }): Map<number, { rangeUm: number; coefficient: number }> {
  const col = (name: string) => data.row_fields.indexOf(name);
  const idCol = col('detail_axis_id');
  const rangeCol = col('detail_axis_range_max');
  const coefCol = col('detail_axis_coefficient');
  const map = new Map<number, { rangeUm: number; coefficient: number }>();
  for (const row of data.rows as (string | number)[][]) {
    const id = row[idCol] as number;
    const pair = { rangeUm: row[rangeCol] as number, coefficient: row[coefCol] as number };
    const prev = map.get(id);
    if (prev) expect(pair, `in-file mismatch for id ${id}`).toEqual(prev);
    else map.set(id, pair);
  }
  return map;
}

describe('SHARED_SWITCHES — union of Max, Pro and extra maker rows', () => {
  it('has 83 frozen rows in Max -> Pro-only -> extra order with unique ids and unique uids', () => {
    expect(Object.isFrozen(SHARED_SWITCHES)).toBe(true);
    expect(SHARED_SWITCHES).toHaveLength(83);
    for (const row of SHARED_SWITCHES) expect(Object.isFrozen(row), `row ${row.id}`).toBe(true);

    const ids = SHARED_SWITCHES.map((r) => r.id);
    const uids = SHARED_SWITCHES.map((r) => r.uid);
    expect(new Set(ids).size).toBe(83);
    expect(new Set(uids).size).toBe(83);

    // Order: Max (76), then Pro-only (1: id 13184), then 6 extra rows with group 'Other'
    expect(SHARED_SWITCHES.slice(0, MAX_CATALOG.length).map((r) => r.id)).toEqual(MAX_CATALOG.map((e) => e.id));
    expect(SHARED_SWITCHES[MAX_CATALOG.length].id).toBe(13184);
    const extraSlice = SHARED_SWITCHES.slice(MAX_CATALOG.length + 1);
    expect(extraSlice.map((r) => r.id)).toEqual(extraJson.rows.map((r) => r.id));
    for (const r of extraSlice) expect(r.group).toBe('Other');

    // knownCustomUids contains all 83 shared uids and every uid resolves via findShared / sharedById
    const known = knownCustomUids([]);
    for (const r of SHARED_SWITCHES) {
      expect(known.has(r.uid), r.uid).toBe(true);
      expect(findShared(r.uid)).toBe(r);
      expect(sharedById(r.id)).toBe(r);
    }
    expect(findShared('r-does-not-exist')).toBeUndefined();
    expect(sharedById(999999)).toBeUndefined();
  });

  it('rows with the same id have equal R and c across all three sources', () => {
    const maxMap = rawTriples(maxJson);
    const proMap = rawTriples(proJson);
    const extraMap = new Map(extraJson.rows.map((r) => [r.id, { rangeUm: r.rangeUm, coefficient: r.coefficient }]));

    for (const row of SHARED_SWITCHES) {
      const want = { rangeUm: row.rangeMax, coefficient: row.coefficient };
      if (maxMap.has(row.id)) expect(maxMap.get(row.id), `max ${row.id}`).toEqual(want);
      if (proMap.has(row.id)) expect(proMap.get(row.id), `pro ${row.id}`).toEqual(want);
      if (extraMap.has(row.id)) expect(extraMap.get(row.id), `extra ${row.id}`).toEqual(want);
    }
  });

  it('has 49 ready-made entries, disjoint from shared uids, with the 4 replaced uids resolving to maker numbers', () => {
    expect(READY_SWITCHES).toHaveLength(49);
    const sharedUids = new Set(SHARED_SWITCHES.map((r) => r.uid));
    for (const r of READY_SWITCHES) {
      expect(sharedUids.has(r.uid), `overlap ${r.uid}`).toBe(false);
    }

    const replaced: [string, number, number, number][] = [
      ['r-wuque-ws-flux-pink-lotus', 14240, 3443, 21888],
      ['r-wuque-ws-flux-ocean-whisper', 14256, 3450, 21888],
      ['r-wuque-ws-flux-diamond-heart-of-the-ocean', 14656, 3555, 24576],
      ['r-wuque-ws-flux-diamond-cullinan', 14672, 3534, 24576],
    ];
    for (const [uid, id, rangeMax, coefficient] of replaced) {
      expect(findReadySwitch(uid), `${uid} removed from ready`).toBeUndefined();
      const row = findShared(uid);
      expect(row, uid).toBeDefined();
      expect(row).toMatchObject({ id, uid, rangeMax, coefficient });
      expect(sharedToCustomLike(row!)).toEqual({
        uid,
        name: switchName(row!),
        maker: 'Wuque Studio',
        rangeUm: rangeMax,
        coefficient,
        curveFrom: { id },
      });
    }

    // Non-replaced rows get uid r-m<id>
    expect(sharedById(12336)?.uid).toBe('r-m12336');
    expect(sharedById(4112)?.uid).toBe('r-m4112');
    expect(sharedToCustomLike(sharedById(12448)!).maker).toBe(''); // Unknown brand -> ''
  });

  it('keeps the 4 updated ready-made Wuque entries on their new curve bases and separates the two Cullinans', () => {
    for (const uid of ['r-wuque-ws-flux-clacky', 'r-wuque-ws-flux-deep-clacky']) {
      const r = findReadySwitch(uid);
      expect(r, uid).toMatchObject({ rangeUm: 3500, coefficient: 21888, curveFrom: { id: 14240 } });
    }
    for (const uid of ['r-wuque-ws-flux-diamond-star-kiss', 'r-wuque-ws-flux-tears-of-the-sun']) {
      const r = findReadySwitch(uid);
      expect(r, uid).toMatchObject({ rangeUm: 3500, coefficient: 24576, curveFrom: { id: 14672 } });
    }

    const evCullinan = sharedById(19504)!;
    const wqCullinan = sharedById(14672)!;
    expect(switchBrand(evCullinan.id)).toBe('Everglide');
    expect(switchName(evCullinan)).toBe('Cullinan');
    expect(evCullinan).toMatchObject({ rangeMax: 3600, coefficient: 19456 });

    expect(switchBrand(wqCullinan.id)).toBe('Wuque Studio');
    expect(switchName(wqCullinan)).toBe('WS Flux Diamond Cullinan');
    expect(wqCullinan).toMatchObject({ rangeMax: 3534, coefficient: 24576 });
  });

  it('fits every shared row inside both Max and Pro bounds unclamped, and keeps switchCatalogFor(other) null', () => {
    for (const cat of [MAX_CATALOG, PRO_CATALOG]) {
      const rb = rangeBounds(cat)!;
      const cb = coefBounds(cat)!;
      for (const row of SHARED_SWITCHES) {
        expect(row.rangeMax, `id ${row.id} range`).toBeGreaterThanOrEqual(rb.min);
        expect(row.rangeMax, `id ${row.id} range`).toBeLessThanOrEqual(rb.max);
        expect(row.coefficient, `id ${row.id} coef`).toBeGreaterThanOrEqual(cb.min);
        expect(row.coefficient, `id ${row.id} coef`).toBeLessThanOrEqual(cb.max);
      }
    }
    expect(switchCatalogFor('0030000d')).toHaveLength(76);
    expect(switchCatalogFor('0030000a')).toHaveLength(76);
    expect(switchCatalogFor('00300001')).toBeNull();
    expect(switchCatalogFor('ffffffff')).toBeNull();
    expect(switchCatalogFor(null)).toBeNull();
    expect(switchCatalogFor(undefined)).toBeNull();
  });

  it('sharedMissingFrom lists missing rows sorted by maker A–Z (unknown last), then English name', () => {
    const all = sharedMissingFrom(null);
    expect(all).toHaveLength(83);

    // Verify sort order: known makers A-Z, unknown last, then English name
    for (let i = 1; i < all.length; i++) {
      const a = all[i - 1], b = all[i];
      const am = switchBrand(a.id), bm = switchBrand(b.id);
      const cmp = (am === null ? 1 : 0) - (bm === null ? 1 : 0)
        || (am && bm ? am.localeCompare(bm, 'en', { sensitivity: 'base' }) : 0)
        || switchName(a).localeCompare(switchName(b), 'en', { sensitivity: 'base' });
      expect(cmp, `${am}/${switchName(a)} before ${bm}/${switchName(b)}`).toBeLessThanOrEqual(0);
    }
    // Unknown-brand rows (12448 Koi, 12720 Purple Star) sit at the very end
    expect(all.slice(-2).map((r) => r.id)).toEqual([12448, 12720]);

    const missingMax = sharedMissingFrom(MAX_CATALOG);
    expect(missingMax).toHaveLength(7);
    expect(missingMax.map((r) => r.id)).toEqual([13184, 12352, 12336, 14672, 14656, 14256, 14240]);

    const missingPro = sharedMissingFrom(PRO_CATALOG);
    expect(missingPro).toHaveLength(7);
    expect(missingPro.map((r) => r.id)).toEqual([18560, 12352, 12336, 14672, 14656, 14256, 14240]);
  });

  it('sharedMatches searches maker, English name, aka and Chinese name (including Starry Pupil aliases)', () => {
    expect(SHARED_SWITCHES.filter((r) => sharedMatches(r, ''))).toHaveLength(83);
    expect(SHARED_SWITCHES.filter((r) => sharedMatches(r, '   '))).toHaveLength(83);

    expect(switchAka(18560)).toBe('Star Eye, Star Pupil');
    expect(switchAka(4112)).toBe('');

    const star = sharedById(18560)!;
    expect(star.aka).toBe('Star Eye, Star Pupil');
    for (const q of ['Star Eye', 'Star Pupil', 'Starry Pupil', '星瞳', 'HUANO']) {
      expect(sharedMatches(star, q), `raw "${q}"`).toBe(true);
      expect(sharedMatches(star, foldText(q)), `folded "${q}"`).toBe(true);
      const found = SHARED_SWITCHES.filter((r) => sharedMatches(r, foldText(q)));
      expect(found.map((r) => r.id), `search "${q}"`).toContain(18560);
    }

    // Extra Chinese names and makers
    expect(SHARED_SWITCHES.filter((r) => sharedMatches(r, foldText('粉藕'))).map((r) => r.id)).toEqual([14240]);
    expect(SHARED_SWITCHES.filter((r) => sharedMatches(r, foldText('八宝'))).map((r) => r.id)).toEqual([12336, 12352]);
    expect(SHARED_SWITCHES.filter((r) => sharedMatches(r, foldText('Wuque Studio'))).length).toBe(6);
    expect(SHARED_SWITCHES.filter((r) => sharedMatches(r, foldText('NoSuchSwitchXYZ')))).toEqual([]);
  });

  it('has exactly four pairs of maker rows sharing the same (R, c)', () => {
    const byRc = new Map<string, number[]>();
    for (const row of SHARED_SWITCHES) {
      const k = `${row.rangeMax}:${row.coefficient}`;
      const list = byRc.get(k);
      if (list) list.push(row.id);
      else byRc.set(k, [row.id]);
    }
    const pairs = [...byRc.entries()]
      .filter(([, ids]) => ids.length > 1)
      .map(([rc, ids]) => [rc, [...ids].sort((a, b) => a - b)] as const)
      .sort((a, b) => a[0].localeCompare(b[0]));

    expect(pairs).toEqual([
      ['3200:25728', [13665, 13681]], // Ice Shine & Snow Shine
      ['3390:20100', [8224, 12464]],  // RGB King & Wukong HE
      ['3420:21000', [8304, 8336]],   // RGB Purple Heart & Helios
      ['3550:18600', [12608, 12720]], // Skyline & Purple Star
    ]);
  });
});
