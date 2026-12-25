// Shared patch builder for saved presets and copy/paste of travel values (QOL-1 §4).
// Pure helpers: never touch switch, range, coefficient or calibration.
import type { Performance } from '../protocol';
import type { PerfEdit } from '../stores/performance';

/** The travel fields copied or saved in a user preset. */
export interface TravelValues {
  /** 0 Standard, 1 Rapid Trigger. */
  mode: 0 | 1;
  /** Rapid Trigger only: true = continuous (firmware mode 1), false = mode 2. */
  continuous: boolean;
  /** mm: one actuation point for Standard and Rapid Trigger. */
  actuation: number;
  /** Rapid Trigger only (mm). */
  rtPress?: number;
  /** Rapid Trigger only (mm). */
  rtRelease?: number;
  deadTop: number;
  deadBottom: number;
}

/** Fresh object containing only the listed travel fields (RT press/release only in Rapid Trigger). */
export function pickTravelValues(v: TravelValues): TravelValues {
  const out: TravelValues = {
    mode: v.mode,
    continuous: v.continuous,
    actuation: v.actuation,
    deadTop: v.deadTop,
    deadBottom: v.deadBottom,
  };
  if (v.mode === 1) {
    out.rtPress = v.rtPress;
    out.rtRelease = v.rtRelease;
  }
  return out;
}

/** Build the per-key patch for a preset or a paste; `perf.apply` clamps it to each key's range and board precision. */
export function travelPatch(values: TravelValues, cur: Pick<Performance, 'mode'>, intervalRt: boolean): Partial<PerfEdit> {
  const edit: Partial<PerfEdit> = {
    mode: values.mode === 0 ? 0 : values.continuous ? 1 : intervalRt || cur.mode === 2 ? 2 : 1,
    normalPress: values.actuation,
    rtFirstTouch: values.actuation,
    pressDeadStroke: values.deadTop,
    releaseDeadStroke: values.deadBottom,
  };
  if (values.mode === 1) {
    if (values.rtPress !== undefined) edit.rtPress = values.rtPress;
    if (values.rtRelease !== undefined) edit.rtRelease = values.rtRelease;
  }
  return edit;
}
