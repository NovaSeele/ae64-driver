// Shared types of the full backup, the restore and the profile copy (AE64 family). Pure data: no transport, no store.
//   boardBackup.ts: BoardState <-> backup file (untrusted input).
//   boardPlan.ts  : what a restore or a copy would write, checked before the first write; comparison after it.
import type {
  AdvancedRecord, LedRecord, LightingBase, MacroAction, MacroMeta, PaletteEntry, Performance, PhysicalKey,
} from '../protocol';

export const PROFILE_SLOTS = 4;

/** The travel values of a key. The switch, calibration and sensor fields belong to the key itself and are never in here. */
export const TRAVEL_FIELDS = [
  'mode', 'normalPress', 'normalRelease', 'rtFirstTouch', 'rtPress', 'rtRelease', 'pressDeadStroke', 'releaseDeadStroke',
] as const satisfies readonly (keyof Performance)[];
/** `mode` is a plain number: a value this app does not know is kept as read, so that it is never silently rewritten. */
export type Travel = { mode: number } & Pick<Performance, Exclude<(typeof TRAVEL_FIELDS)[number], 'mode'>>;

export interface AreaState { area: number; base: LightingBase; palette: PaletteEntry[]; leds: LedRecord[] }
export interface MacroState { meta: MacroMeta; actions: MacroAction[] }
export interface BoardSettings { systemMode: number; rgbSleep: number; shakeOptimization: boolean }

/** One profile. `keymap[layer][keyId]`, `travel[keyId]` and `advanced[keyId]` hold every key of the keyboard. */
export interface ProfileState {
  index: number;
  name: string;
  keymap: Record<number, Record<number, number>>;
  travel: Record<number, Travel>;
  advanced: Record<number, AdvancedRecord>;
  lighting: AreaState[];
}

/** A profile as read from the keyboard: the whole record per key, because a travel write carries the sensor fields too. */
export interface LiveProfile extends Omit<ProfileState, 'travel'> { travel: Record<number, Performance> }

/** What the read phase leaves: all four profiles, macros (null when unreadable) and settings. */
export interface LiveBoard { boardIdHex: string; settings: BoardSettings; macros: MacroState[] | null; profiles: LiveProfile[] }

/** What a restore reads from. A version 1 file has one profile and may lack parts; a missing part is never written. */
export type SourceProfile = Pick<ProfileState, 'index' | 'name'> & Partial<Omit<ProfileState, 'index' | 'name'>>;
export interface BoardSource {
  boardIdHex: string;
  settings?: Partial<BoardSettings>;
  macros?: MacroState[];
  profiles: SourceProfile[];
}

/** Facts about the connected keyboard the checks need. */
export interface BoardContext {
  boardIdHex: string;
  keys: readonly PhysicalKey[];
  firmware?: string;
  intervalRt: boolean;
  /** mm */
  rtPrecision: number;
  /** By area: effect count from `02 08 00` (0 = not reported) and LED count. */
  areas: readonly { modes: number; leds: number }[];
  macroSpace: { count: number; capacity: number };
}
