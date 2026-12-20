// Pro player Rapid Trigger presets (EVD Part B) and pure per-key planning shared by the dialog and write path.
import { supportsIntervalRt } from '../protocol';
import type { Performance, PhysicalKey, ProtocolVersion } from '../protocol';
import { isKnownMode, rangeMm } from '../stores/performance';
import type { PerfEdit } from '../stores/performance';

export type ProPresetId = 'donk' | 'kyousuke' | 'twistzz' | 'yekindar' | 'tenz' | 'hyunmin';
export type ProGame = 'CS2' | 'Valorant';

export interface ProPresetRule {
  readonly act: number;
  readonly rt?: number;
}

export interface ProPresetGroup extends ProPresetRule {
  readonly codes: readonly number[];
}

export interface ProPreset {
  readonly id: ProPresetId;
  readonly player: string;
  readonly game: ProGame;
  readonly date: string;
  readonly continuous: boolean;
  readonly source: string;
  readonly groups: readonly ProPresetGroup[];
  readonly rest: ProPresetRule;
}

export const PRO_PRESETS: readonly ProPreset[] = Object.freeze([
  {
    id: 'donk',
    player: 'donk',
    game: 'CS2',
    date: '2026-12-11',
    continuous: false,
    source: '14867b251ec6bd47514f576aa547df5e7289',
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 1.5, rt: 0.4 },
      { codes: [0xe3], act: 4.0 },
    ],
    rest: { act: 1.5 },
  },
  {
    id: 'kyousuke',
    player: 'kyousuke',
    game: 'CS2',
    date: '2026-12-10',
    continuous: false,
    source: 'e3a4ff0a9ff22bd3ffc986f41675beb6fa45',
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 0.9, rt: 0.4 },
      { codes: [0xe1, 0xe0], act: 1.5 },
      { codes: [0x2c], act: 2.7 },
    ],
    rest: { act: 2.0 },
  },
  {
    id: 'twistzz',
    player: 'Twistzz',
    game: 'CS2',
    date: '2026-11-28',
    continuous: false,
    source: '1bd596e9066fbd984d1c0e089a97b0b3d3ba',
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 1.1, rt: 0.3 },
      { codes: [0x0a, 0xe1, 0xe3, 0x2c], act: 3.2 },
      { codes: [0x29, 0x35, 0x2b, 0x14, 0x39, 0x2a, 0x28, 0x52, 0x50, 0x51, 0x4f], act: 1.8 },
    ],
    rest: { act: 1.3 },
  },
  {
    id: 'yekindar',
    player: 'YEKINDAR',
    game: 'CS2',
    date: '2026-12-15',
    continuous: false,
    source: '0d9536f641358004ccc54e36a2409dc19784',
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 0.7, rt: 0.7 },
      { codes: [0x2c], act: 1.0 },
    ],
    rest: { act: 0.5, rt: 0.5 },
  },
  {
    id: 'tenz',
    player: 'TenZ',
    game: 'Valorant',
    date: '2026-12-14',
    continuous: true,
    source: '28cf2e9f936cd72fed9bc326a36c49eaf3ea',
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07, 0xe0], act: 0.4, rt: 0.4 },
      { codes: [0x29, 0x2b, 0x39, 0x2c], act: 3.0, rt: 0.4 },
    ],
    rest: { act: 1.0, rt: 0.4 },
  },
  {
    id: 'hyunmin',
    player: 'HYUNMIN',
    game: 'Valorant',
    date: '2026-12-07',
    continuous: false,
    source: '676f8ba4039a9124ce07d7c1a1b32ddc35d2',
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 0.1, rt: 0.15 },
      { codes: [0xe0], act: 2.0, rt: 0.15 },
    ],
    rest: { act: 1.5, rt: 0.15 },
  },
]);

export interface ProPlanInput {
  keys: readonly PhysicalKey[];
  layer0: readonly number[];
  values: Readonly<Record<number, Performance>>;
  /** Per-key switch travel in mm (defaults to `rangeMm`). */
  travel?: (p: Performance) => number;
  /** Minimum actuation / RT distance in mm (from `perfMinMm(rtPrecision, generic)`). */
  minMm: number;
  version: ProtocolVersion | null | undefined;
}

export interface ProPresetPlan {
  /** Per-key partial edits keyed by PhysicalKey.id, ready for a single `perf.apply` call. */
  edits: Record<number, Partial<PerfEdit>>;
  /** Editable key ids included in `edits`, in `keys` order. */
  ids: number[];
  /** Number of editable keys included in `edits`. */
  editable: number;
  /** Number of keys whose actuation point was lowered by the travel cap. */
  capped: number;
  /** True when the preset uses non-continuous RT on firmware without mode 2. */
  noMode2: boolean;
}

/** Margin kept above bottom deadzone so capped actuation points still actuate reliably (µm). */
const CAP_MARGIN_UM = 300;
const CAP_STEP_UM = 100;

/**
 * True once the whole layer 0 of the active profile has been read. `unread` holds the keys whose row did not answer: their 0 is
 * a stand-in, and a preset would write them as "other keys". A key that really sends nothing does not count against it.
 */
export function isLayer0Ready(keys: readonly PhysicalKey[], layer0: readonly number[], unread: ReadonlySet<number>): boolean {
  return keys.length > 0 && layer0.length === keys.length && unread.size === 0 && layer0.some((c) => c !== 0);
}

/** True when any rule in `preset` enables Rapid Trigger. */
export function proPresetHasRt(preset: ProPreset): boolean {
  return preset.rest.rt !== undefined || preset.groups.some((g) => g.rt !== undefined);
}

/**
 * Pure per-key planner for a pro preset: maps each editable key by its layer-0 HID usage,
 * caps actuation in integer µm to leave headroom above bottom deadzone, falls back from mode 2
 * to mode 1 on firmware without interval RT (unless the key is already in mode 2), and lowers
 * a deeper top deadzone to match actuation.
 */
export function planProPreset(preset: ProPreset, input: ProPlanInput): ProPresetPlan {
  const { keys, layer0, values, minMm, version } = input;
  const travelOf = input.travel ?? rangeMm;
  const hasIntervalRt = supportsIntervalRt(version);
  const noMode2 = !preset.continuous && proPresetHasRt(preset) && !hasIntervalRt;
  const minUm = Math.round(minMm * 1000);

  const ruleByCode = new Map<number, ProPresetRule>();
  for (const g of preset.groups) {
    for (const code of g.codes) ruleByCode.set(code, g);
  }

  const edits: Record<number, Partial<PerfEdit>> = {};
  const ids: number[] = [];
  let capped = 0;

  for (const k of keys) {
    const cur = values[k.id];
    if (!cur || !isKnownMode(cur.mode)) continue;

    const code = layer0[k.id] ?? 0;
    const rule = ruleByCode.get(code) ?? preset.rest;

    const travelUm = Math.round(travelOf(cur) * 1000);
    const bottomDzUm = Math.round(cur.releaseDeadStroke * 1000);
    const capUm = Math.floor((travelUm - bottomDzUm - CAP_MARGIN_UM) / CAP_STEP_UM) * CAP_STEP_UM;
    const wantedUm = Math.round(rule.act * 1000);
    const actUm = Math.max(minUm, Math.min(wantedUm, capUm));
    if (actUm < wantedUm) capped++;
    const act = actUm / 1000;

    const edit: Partial<PerfEdit> = {
      mode: rule.rt === undefined
        ? 0
        : preset.continuous
          ? 1
          : hasIntervalRt || cur.mode === 2
            ? 2
            : 1,
      normalPress: act,
      rtFirstTouch: act,
    };

    if (rule.rt !== undefined) {
      const rt = Math.max(minUm, Math.round(rule.rt * 1000)) / 1000;
      edit.rtPress = rt;
      edit.rtRelease = rt;
    }

    if (Math.round(cur.pressDeadStroke * 1000) > actUm) edit.pressDeadStroke = act;

    edits[k.id] = edit;
    ids.push(k.id);
  }

  return { edits, ids, editable: ids.length, capped, noMode2 };
}
