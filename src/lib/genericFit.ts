// Pure travel-range fitting for generic keyboard restores when a key's switch travel (axisRangeMax)
// was shortened after the backup or journal entry was captured.
// No Pinia store imports and no transport I/O.

import type { AdvancedRecord, Performance } from '../protocol/types';
import { mmToUm, umToMm } from '../protocol/codec';
import { FW_AXIS } from '../protocol/switches';
import type { SwitchTargetTriple } from '../protocol/genericWrite';
import { advancedRecordEqual, perfTuningEqual } from './mkbwRestore';
import type { RestoreProfileData } from './mkbwRestore';

const ACTUATION_CAP_UM = 4000;
const RT_CAP_UM = 2000;
const DEAD_CAP_UM = 1000;
const DKS_CAP_UM = 3300;
const ADV_STEP_UM = 100;

const perfDistances = (p: Performance): number[] => [
  p.normalPress, p.normalRelease, p.rtFirstTouch, p.rtPress, p.rtRelease, p.pressDeadStroke, p.releaseDeadStroke,
];
const advancedDistances = (a: AdvancedRecord): readonly number[] =>
  (a.type === 'DKS' ? a.deadzones : a.type === 'MPT' ? a.depths : []);

function isValidRange(rangeUm: number): boolean {
  return Number.isFinite(rangeUm) && rangeUm >= FW_AXIS.rangeMin && rangeUm <= FW_AXIS.rangeMax;
}

function isValidStep(stepUm: number): boolean {
  return Number.isInteger(stepUm) && stepUm >= 1 && stepUm <= 100;
}

function floorToGrid(um: number, stepUm: number): number {
  return Math.floor(um / stepUm) * stepUm;
}

/**
 * Fits a performance record's distances to `rangeUm` (integer µm) on the `stepUm` grid.
 * Values <= `rangeUm` stay untouched; values > `rangeUm` lower to `floor(min(cap, rangeUm) / stepUm) * stepUm`.
 * `normalRelease` follows `normalPress` when lowered or when `normalRelease > rangeUm`.
 * Mode and sensor fields are never modified.
 */
export function fitPerfToRange(
  src: Performance,
  rangeUm: number,
  stepUm: number,
): { value: Performance; lowered: boolean } {
  if (!isValidRange(rangeUm) || !isValidStep(stepUm)) {
    return { value: { ...src }, lowered: false };
  }

  const fitDist = (mm: number, capUm: number): { mm: number; um: number; changed: boolean } => {
    const oldUm = mmToUm(mm);
    if (oldUm <= rangeUm) return { mm, um: oldUm, changed: false };
    const nextUm = floorToGrid(Math.min(capUm, rangeUm), stepUm);
    return { mm: umToMm(nextUm), um: nextUm, changed: nextUm !== oldUm };
  };

  const oldNpUm = mmToUm(src.normalPress);
  const oldNrUm = mmToUm(src.normalRelease);
  const np = fitDist(src.normalPress, ACTUATION_CAP_UM);
  const rt1 = fitDist(src.rtFirstTouch, ACTUATION_CAP_UM);
  const rtp = fitDist(src.rtPress, RT_CAP_UM);
  const rtr = fitDist(src.rtRelease, RT_CAP_UM);
  const pd = fitDist(src.pressDeadStroke, DEAD_CAP_UM);
  const rd = fitDist(src.releaseDeadStroke, DEAD_CAP_UM);

  let nrMm = src.normalRelease;
  let nrChanged = false;
  if (np.changed || oldNrUm > rangeUm) {
    const nextNrUm = oldNrUm === oldNpUm ? np.um : Math.min(oldNrUm, np.um);
    if (nextNrUm !== oldNrUm) {
      nrMm = umToMm(nextNrUm);
      nrChanged = true;
    }
  }

  const lowered = np.changed || nrChanged || rt1.changed || rtp.changed || rtr.changed || pd.changed || rd.changed;
  if (!lowered) return { value: { ...src }, lowered: false };

  return {
    value: {
      ...src,
      normalPress: np.mm,
      normalRelease: nrMm,
      rtFirstTouch: rt1.mm,
      rtPress: rtp.mm,
      rtRelease: rtr.mm,
      pressDeadStroke: pd.mm,
      releaseDeadStroke: rd.mm,
    },
    lowered: true,
  };
}

/**
 * Fits an advanced record's travel depths to `rangeUm` (integer µm, 100 µm grid):
 * - DKS deadzones: limit `min(3300, rangeUm)` rounded down to 100 µm; values <= `rangeUm` untouched.
 * - MPT depths: limit `rangeUm` rounded down to 100 µm; strictly increasing and >= 100 µm, walking
 *   last-to-first when lowered while keeping untouched values that still fit and stay ordered.
 * - All other types: unchanged.
 */
export function fitAdvancedToRange(
  src: AdvancedRecord,
  rangeUm: number,
): { value: AdvancedRecord; lowered: boolean } {
  if (!isValidRange(rangeUm)) return { value: structuredClone(src), lowered: false };

  if (src.type === 'DKS') {
    const limitUm = floorToGrid(Math.min(DKS_CAP_UM, rangeUm), ADV_STEP_UM);
    let lowered = false;
    const nextDeadzones: [number, number] = [src.deadzones[0], src.deadzones[1]];
    for (let i = 0; i < 2; i++) {
      if (mmToUm(src.deadzones[i]) > rangeUm) {
        nextDeadzones[i] = umToMm(limitUm);
        lowered = true;
      }
    }
    if (!lowered) return { value: structuredClone(src), lowered: false };
    return {
      value: {
        ...src,
        keycodes: [...src.keycodes],
        travels: [...src.travels],
        deadzones: nextDeadzones,
      },
      lowered: true,
    };
  }

  if (src.type === 'MPT') {
    const oldUms: [number, number, number] = [
      mmToUm(src.depths[0]),
      mmToUm(src.depths[1]),
      mmToUm(src.depths[2]),
    ];
    if (oldUms[0] <= rangeUm && oldUms[1] <= rangeUm && oldUms[2] <= rangeUm) {
      return { value: structuredClone(src), lowered: false };
    }
    const limitUm = floorToGrid(rangeUm, ADV_STEP_UM);
    const nextUms: [number, number, number] = [...oldUms];
    if (nextUms[2] > rangeUm) nextUms[2] = limitUm;
    for (let i = 1; i >= 0; i--) {
      if (nextUms[i] > rangeUm || nextUms[i] >= nextUms[i + 1]) {
        const belowNext = floorToGrid(nextUms[i + 1] - ADV_STEP_UM, ADV_STEP_UM);
        nextUms[i] = Math.max(ADV_STEP_UM, Math.min(limitUm, belowNext));
      }
    }
    const lowered = nextUms[0] !== oldUms[0] || nextUms[1] !== oldUms[1] || nextUms[2] !== oldUms[2];
    if (!lowered) return { value: structuredClone(src), lowered: false };
    return {
      value: {
        ...src,
        keycodes: [...src.keycodes],
        depths: [
          nextUms[0] === oldUms[0] ? src.depths[0] : umToMm(nextUms[0]),
          nextUms[1] === oldUms[1] ? src.depths[1] : umToMm(nextUms[1]),
          nextUms[2] === oldUms[2] ? src.depths[2] : umToMm(nextUms[2]),
        ],
      },
      lowered: true,
    };
  }

  return { value: structuredClone(src), lowered: false };
}

/**
 * Fits all `perf` and `advanced` entries in `source` to each cell's target `axisRangeMax`:
 * for `perf` cells present in `opts.switchTriples` (journal switch restore), uses the R being restored;
 * for all other `perf` and `advanced` cells, uses the current `axisRangeMax` in `perfNow`.
 * Does not mutate `source`. Cells absent from `perfNow`, with R outside `FW_AXIS`, or when `stepUm` is null
 * stay unchanged, and so does a record the key already holds as it is (nothing would be written for it).
 * `ownRange` (picked files): a value above the travel the file itself gives for that key is not a changed switch but a
 * bad file; it stays as it is, so that the pre-check refuses the file before the first write.
 * Returns the fitted source and the set of distinct lowered `"r,c"` cells.
 */
export function fitRestoreSource(
  source: RestoreProfileData,
  perfNow: ReadonlyMap<string, Performance>,
  stepUm: number | null,
  opts: {
    advancedNow?: ReadonlyMap<string, AdvancedRecord>;
    ownRange?: boolean;
    switchTriples?: ReadonlyMap<string, SwitchTargetTriple>;
  } = {},
): { source: RestoreProfileData; lowered: ReadonlySet<string> } {
  const aboveOwnRange = (cell: string, mms: readonly number[]): boolean => {
    const own = opts.ownRange ? source.perf.get(cell)?.axisRangeMax : undefined;
    return own !== undefined && mms.some((mm) => mmToUm(mm) > own);
  };
  const lowered = new Set<string>();
  if (stepUm === null || !isValidStep(stepUm) || perfNow.size === 0) {
    return { source, lowered };
  }

  let nextPerf: Map<string, Performance> | null = null;
  for (const [cell, perf] of source.perf) {
    const cur = perfNow.get(cell);
    if (!cur) continue;
    const sw = opts.switchTriples?.get(cell);
    const restoreSwitch = sw !== undefined && sw.axisV2Id === cur.axisV2Id;
    const targetRangeUm = restoreSwitch ? sw.rangeUm : cur.axisRangeMax;
    if (!isValidRange(targetRangeUm)) continue;
    const rcRestored = restoreSwitch && (sw.rangeUm !== cur.axisRangeMax || sw.coefficient !== cur.axisCoefficient);
    if ((!rcRestored && perfTuningEqual(perf, cur)) || aboveOwnRange(cell, perfDistances(perf))) continue;
    const fitted = fitPerfToRange(perf, targetRangeUm, stepUm);
    if (fitted.lowered) {
      if (!nextPerf) nextPerf = new Map(source.perf);
      nextPerf.set(cell, fitted.value);
      lowered.add(cell);
    }
  }

  let nextAdv: Map<string, AdvancedRecord> | null = null;
  for (const [cell, adv] of source.advanced) {
    const cur = perfNow.get(cell);
    if (!cur || !isValidRange(cur.axisRangeMax)) continue;
    const held = opts.advancedNow?.get(cell);
    if ((held && advancedRecordEqual(adv, held)) || aboveOwnRange(cell, advancedDistances(adv))) continue;
    const fitted = fitAdvancedToRange(adv, cur.axisRangeMax);
    if (fitted.lowered) {
      if (!nextAdv) nextAdv = new Map(source.advanced);
      nextAdv.set(cell, fitted.value);
      lowered.add(cell);
    }
  }

  if (lowered.size === 0) return { source, lowered };
  return {
    source: {
      ...source,
      ...(nextPerf ? { perf: nextPerf } : {}),
      ...(nextAdv ? { advanced: nextAdv } : {}),
    },
    lowered,
  };
}
