// Pro player Rapid Trigger presets (EVD Part B) and pure per-key planning shared by the dialog and write path.
import { supportsIntervalRt } from '../protocol';
import type { Performance, PhysicalKey, ProtocolVersion } from '../protocol';
import { isKnownMode, rangeMm } from '../stores/performance';
import type { PerfEdit } from '../stores/performance';

export type ProPresetId =
  | 'donk' | 'niko' | 'twistzz' | 'yekindar' | 'kyousuke' | 'elige' | 'jks' | 'tn1r' | 'styko' | 'djoko' | 'tenz'
  | 'aspas' | 'f0rsaken' | 'something' | 'jinggg' | 'primmie' | 'derke' | 'chronicle' | 'yay' | 'benjyfishy'
  | 'oxy' | 'meteor' | 'wo0t' | 'miniboo' | 'neon' | 'sato' | 'trent' | 'florescent' | 'hyunmin' | 'shaiiko'
  | 'spoit' | 'beaulo' | 'kronik' | 'lukemino' | 'cjay' | 'mrekk' | 'akolibed' | 'ninerik' | 'lifeline'
  | 'nyanpotato' | 'tgltn' | 'feyerist' | 'peterbot' | 'faide' | 'necros' | 'zoink' | 'trausi';
/** Every game with a preset, in the order the picker shows them. */
export const PRO_GAMES = [
  'CS2', 'Valorant', 'Rainbow Six', 'Overwatch', 'osu!', 'PUBG', 'Fortnite', 'Apex Legends', 'Marvel Rivals', 'Geometry Dash', 'Rust',
] as const;
export type ProGame = (typeof PRO_GAMES)[number];
export type ProSourceKind = 'prosettings' | 'wooting' | 'interview' | 'osuconfigs' | 'community';

/** Distances in mm. No `rt` = Standard; `rel` and `cont` only ever appear next to `rt`. */
export interface ProPresetRule {
  readonly act: number;
  readonly rt?: number;
  /** Release distance when it differs from `rt` (press). */
  readonly rel?: number;
  /** Continuous Rapid Trigger for this rule. */
  readonly cont?: true;
}

export interface ProPresetGroup extends ProPresetRule {
  /** HID usages on layer 0. */
  readonly codes: readonly number[];
}

export interface ProPreset {
  readonly id: ProPresetId;
  readonly player: string;
  readonly game: ProGame;
  readonly source: { readonly kind: ProSourceKind; readonly date: string; readonly code?: string };
  /** The original profile also turns on SOCD for some key pairs; the preset does not. */
  readonly snap?: true;
  /** Empty: `rest` is every key. */
  readonly groups: readonly ProPresetGroup[];
  readonly rest: ProPresetRule;
}

// HID usage of E. Named, because the firmware lock test takes any array literal that starts with 0x08 for a firmware frame.
const KEY_E = 0x08;

export const PRO_PRESETS: readonly ProPreset[] = Object.freeze<ProPreset[]>([
  {
    id: 'donk',
    player: 'donk',
    game: 'CS2',
    source: { kind: 'prosettings', date: '2026-12-11', code: '14867b251ec6bd47514f576aa547df5e7289' },
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 1.5, rt: 0.4 },
      { codes: [0xe3], act: 4 },
    ],
    rest: { act: 1.5 },
  },
  {
    id: 'niko',
    player: 'NiKo',
    game: 'CS2',
    source: { kind: 'interview', date: '2026-04-08' },
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 1.2, rt: 0.3, cont: true },
      { codes: [0x2c], act: 2 },
    ],
    rest: { act: 1.5 },
  },
  {
    id: 'twistzz',
    player: 'Twistzz',
    game: 'CS2',
    source: { kind: 'prosettings', date: '2026-11-28', code: '1bd596e9066fbd984d1c0e089a97b0b3d3ba' },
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
    source: { kind: 'prosettings', date: '2026-12-15', code: '0d9536f641358004ccc54e36a2409dc19784' },
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 0.7, rt: 0.7 },
      { codes: [0x2c], act: 1 },
    ],
    rest: { act: 0.5, rt: 0.5 },
  },
  {
    id: 'kyousuke',
    player: 'kyousuke',
    game: 'CS2',
    source: { kind: 'prosettings', date: '2026-12-10', code: 'e3a4ff0a9ff22bd3ffc986f41675beb6fa45' },
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 0.9, rt: 0.4 },
      { codes: [0xe1, 0xe0], act: 1.5 },
      { codes: [0x2c], act: 2.7 },
    ],
    rest: { act: 2 },
  },
  {
    id: 'elige',
    player: 'EliGE',
    game: 'CS2',
    source: { kind: 'prosettings', date: '2026-12-11', code: '64ae158e44ee0914e103cc5586fec1461d06' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 0.2, rt: 0.3, rel: 0.4 },
      { codes: [0x06, 0x0d, 0x11, 0x14, 0x15, 0x17, 0x19, 0x1b, 0x1d], act: 2.2, rt: 0.3, rel: 0.4 },
      { codes: [0x35, 0xe2, 0xe3, 0xe4, 0xe6], act: 3.5, rt: 0.3, rel: 0.4 },
      { codes: [KEY_E, 0xe0, 0xe1], act: 2.2 },
      { codes: [0x0a, 0x2b, 0x39], act: 2.7, rt: 0.3, rel: 0.4 },
      { codes: [0x29, 0x2c], act: 2 },
    ],
    rest: { act: 2, rt: 0.3, rel: 0.4 },
  },
  {
    id: 'jks',
    player: 'jks',
    game: 'CS2',
    source: { kind: 'prosettings', date: '2026-12-20', code: 'd43915b9ec117696830421c8ef34cd18d270' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 1.5, rt: 0.15 },
      { codes: [0x4f, 0x50, 0x51, 0x52, 0xe2, 0xe3], act: 3.5 },
      { codes: [0x0a, 0x29, 0x2c, 0x39, 0xe1], act: 3 },
    ],
    rest: { act: 1.5 },
  },
  {
    id: 'tn1r',
    player: 'tN1R',
    game: 'CS2',
    source: { kind: 'prosettings', date: '2026-12-18', code: '0eef6b09008410824c93629efdf7298a034c' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a, 0x1f, 0x21, 0x22], act: 0.4, rt: 0.4, rel: 0.55 },
      { codes: [0x1e, 0x20], act: 0.45, rt: 0.45, rel: 0.63 },
      { codes: [0xe0, 0xe1], act: 1.15, rt: 1.15, rel: 1.31 },
      { codes: [0x2c], act: 1.71, rt: 1.71, rel: 1.89 },
    ],
    rest: { act: 0.4 },
  },
  {
    id: 'styko',
    player: 'STYKO',
    game: 'CS2',
    source: { kind: 'prosettings', date: '2026-10-28', code: 'b55c36a53fc10c790cdee35e91470ce200bb' },
    groups: [],
    rest: { act: 0.4, rt: 0.4 },
  },
  {
    id: 'djoko',
    player: 'Djoko',
    game: 'CS2',
    source: { kind: 'prosettings', date: '2026-12-19', code: '0b147808b004e051f45cc4e0f37ae80092a2' },
    groups: [
      { codes: [0x14], act: 2.5, rt: 0.5 },
    ],
    rest: { act: 1, rt: 0.5 },
  },
  {
    id: 'tenz',
    player: 'TenZ',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-14', code: '28cf2e9f936cd72fed9bc326a36c49eaf3ea' },
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07, 0xe0], act: 0.4, rt: 0.4, cont: true },
      { codes: [0x29, 0x2b, 0x39, 0x2c], act: 3, rt: 0.4, cont: true },
    ],
    rest: { act: 1, rt: 0.4, cont: true },
  },
  {
    id: 'aspas',
    player: 'aspas',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-14', code: '78f7950fb2896b5528db0b9c86b632249822' },
    groups: [],
    rest: { act: 1, rt: 1 },
  },
  {
    id: 'f0rsaken',
    player: 'f0rsakeN',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-11-23', code: 'db78b730fcd4a6edba1b489ca312b253ad57' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a, 0xe0], act: 0.3, rt: 0.15, cont: true },
    ],
    rest: { act: 2, rt: 0.15, cont: true },
  },
  {
    id: 'something',
    player: 'something',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-18', code: '7d3ea446f4fe4bf16a7be7ea9dd7a5d4944f' },
    groups: [
      { codes: [KEY_E, 0x14, 0x2c], act: 0.8, rt: 0.15, cont: true },
      { codes: [0xe1], act: 1.1, rt: 0.15, cont: true },
    ],
    rest: { act: 0.1, rt: 0.15, cont: true },
  },
  {
    id: 'jinggg',
    player: 'Jinggg',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-14', code: '349268378ba365698de8048338d51e8ff402' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a, 0xe0], act: 0.1, rt: 0.2, cont: true },
      { codes: [0x19], act: 2 },
      { codes: [0xe1], act: 1, rt: 0.2, cont: true },
    ],
    rest: { act: 2, rt: 0.2, cont: true },
  },
  {
    id: 'primmie',
    player: 'Primmie',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-14', code: 'e85680a29743dfbf9e91327fb85328031ca7' },
    groups: [
      { codes: [0xe0], act: 0.1, rt: 0.1, cont: true },
    ],
    rest: { act: 0.3, rt: 0.3, cont: true },
  },
  {
    id: 'derke',
    player: 'Derke',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-14', code: '24ea00f09c65dc75e4b136eeabbfc2647ffd' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 0.2, rt: 0.25 },
      { codes: [0x21], act: 1 },
    ],
    rest: { act: 0.4 },
  },
  {
    id: 'chronicle',
    player: 'Chronicle',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-09', code: '397dd05d671cde00f3ad525907f4d6c158c4' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 0.1, rt: 0.25 },
    ],
    rest: { act: 1 },
  },
  {
    id: 'yay',
    player: 'yay',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-14', code: '4b161eb043fc4b152bb0c82bab6d49f236c1' },
    snap: true,
    groups: [
      { codes: [0x04, 0x06, 0x07, 0x16, 0x1a], act: 0.1, rt: 0.15 },
      { codes: [0x29, 0x2c, 0xe3], act: 4, rt: 0.15 },
    ],
    rest: { act: 2, rt: 0.15 },
  },
  {
    id: 'benjyfishy',
    player: 'benjyfishy',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-18', code: '3315deac1c1a005e4e0e07615bc59834dbaa' },
    groups: [
      { codes: [0x06, 0x14, 0x21], act: 1.2 },
      { codes: [KEY_E], act: 1.2, rt: 1.2, cont: true },
      { codes: [0x2c], act: 2 },
    ],
    rest: { act: 0.1 },
  },
  {
    id: 'oxy',
    player: 'OXY',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-18', code: '33c6b39c03e1b51c6edcd24d4b09bbec2141' },
    groups: [
      { codes: [KEY_E, 0x14, 0x1b], act: 1, rt: 0.15 },
    ],
    rest: { act: 0.1, rt: 0.15 },
  },
  {
    id: 'meteor',
    player: 'Meteor',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-01', code: '029ebafac876b1a89065b326b732cece4535' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 0.3, rt: 0.15 },
      { codes: [0x2c], act: 1, rt: 0.15 },
      { codes: [0xe0], act: 0.1, rt: 0.15 },
      { codes: [0xe1], act: 0.2 },
    ],
    rest: { act: 1 },
  },
  {
    id: 'wo0t',
    player: 'Wo0t',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-11-30', code: '3293da9d509bf952ecbf7007f875fb7af8d7' },
    groups: [],
    rest: { act: 1.2, rt: 0.4 },
  },
  {
    id: 'miniboo',
    player: 'MiniBoo',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-11-16', code: 'b9d92be365ee19519ac765f8a16488f3714e' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 1, rt: 1 },
      { codes: [0x06, 0x10], act: 2 },
      { codes: [0x39], act: 2.5 },
    ],
    rest: { act: 1.5 },
  },
  {
    id: 'neon',
    player: 'Neon',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-14', code: 'ef8780779eebaeca0177cfb57b46b6a6e682' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 0.1, rt: 0.15, cont: true },
      { codes: [0x1e, 0x1f], act: 0.1, rt: 0.3 },
      { codes: [0x06], act: 1.2, rt: 0.15, cont: true },
      { codes: [KEY_E], act: 2.5 },
      { codes: [0x20], act: 0.1, rt: 0.3, cont: true },
      { codes: [0x39], act: 4 },
      { codes: [0xe0], act: 2, rt: 0.3 },
    ],
    rest: { act: 1.2 },
  },
  {
    id: 'sato',
    player: 'Sato',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-18', code: 'cf28a9e98ea980c54e3ab394f94b225b2ea4' },
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 0.3, rt: 0.3 },
      { codes: [0xe0], act: 0.1, rt: 0.15, cont: true },
    ],
    rest: { act: 1, rt: 1, cont: true },
  },
  {
    id: 'trent',
    player: 'trent',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-11-03', code: '9ad1f5cc57a9057700b6a0222d3a1b4d729f' },
    groups: [],
    rest: { act: 0.7, rt: 0.8 },
  },
  {
    id: 'florescent',
    player: 'florescent',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-07', code: '88645138d453456d2f8901ab79c4f7451f1d' },
    groups: [],
    rest: { act: 1, rt: 0.4 },
  },
  {
    id: 'hyunmin',
    player: 'HYUNMIN',
    game: 'Valorant',
    source: { kind: 'prosettings', date: '2026-12-07', code: '676f8ba4039a9124ce07d7c1a1b32ddc35d2' },
    groups: [
      { codes: [0x1a, 0x04, 0x16, 0x07], act: 0.1, rt: 0.15 },
      { codes: [0xe0], act: 2, rt: 0.15 },
    ],
    rest: { act: 1.5, rt: 0.15 },
  },
  {
    id: 'shaiiko',
    player: 'Shaiiko',
    game: 'Rainbow Six',
    source: { kind: 'prosettings', date: '2026-11-03', code: '03d1f85429f88d19434ce65408584868651f' },
    groups: [
      { codes: [0xe3], act: 4, rt: 0.15, cont: true },
    ],
    rest: { act: 1.7, rt: 0.15, cont: true },
  },
  {
    id: 'spoit',
    player: 'Spoit',
    game: 'Rainbow Six',
    source: { kind: 'prosettings', date: '2026-12-07', code: '922d334ede6145e9950c0189079fa581351f' },
    snap: true,
    groups: [
      { codes: [0x09, 0x2c], act: 0.5, rt: 0.15 },
    ],
    rest: { act: 0.1, rt: 0.15 },
  },
  {
    id: 'beaulo',
    player: 'Beaulo',
    game: 'Rainbow Six',
    source: { kind: 'prosettings', date: '2026-10-26', code: 'b71428746525928a84861303092685984aa1' },
    groups: [
      { codes: [0x04, 0x07, KEY_E, 0x14, 0x16, 0x1a, 0xe0], act: 0.1, rt: 0.4 },
      { codes: [0x2c], act: 4, rt: 0.4 },
    ],
    rest: { act: 0.4, rt: 0.4 },
  },
  {
    id: 'kronik',
    player: 'Kronik',
    game: 'Overwatch',
    source: { kind: 'wooting', date: '2026-12-24', code: '88880e9fadd950f5c17b65dab002d51a82a5' },
    snap: true,
    groups: [
      { codes: [0x14, 0x21, 0xe1], act: 0.85, rt: 0.3 },
      { codes: [0x2c], act: 0.85 },
      { codes: [0x39], act: 0.8, rt: 0.3 },
    ],
    rest: { act: 0.3, rt: 0.3 },
  },
  {
    id: 'lukemino',
    player: 'Lukemino',
    game: 'Overwatch',
    source: { kind: 'wooting', date: '2026-12-24', code: '6c9bacad566f41d8027895228b6de665ecb3' },
    snap: true,
    groups: [
      { codes: [0x04, 0x07], act: 1, rt: 0.15 },
    ],
    rest: { act: 1 },
  },
  {
    id: 'cjay',
    player: 'Cjay',
    game: 'Overwatch',
    source: { kind: 'wooting', date: '2026-12-24', code: '4a90c8b2d094aec67f15b92195fef7d4843e' },
    snap: true,
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a], act: 1.5, rt: 1 },
      { codes: [0xe1], act: 1.5 },
    ],
    rest: { act: 1 },
  },
  {
    id: 'mrekk',
    player: 'mrekk',
    game: 'osu!',
    source: { kind: 'osuconfigs', date: '2026-12-24' },
    groups: [],
    rest: { act: 0.8, rt: 0.6 },
  },
  {
    id: 'akolibed',
    player: 'Akolibed',
    game: 'osu!',
    source: { kind: 'osuconfigs', date: '2026-12-24' },
    groups: [],
    rest: { act: 0.8, rt: 0.2 },
  },
  {
    id: 'ninerik',
    player: 'NINERIK',
    game: 'osu!',
    source: { kind: 'osuconfigs', date: '2026-12-24' },
    groups: [],
    rest: { act: 0.8, rt: 0.4 },
  },
  {
    id: 'lifeline',
    player: 'lifeline',
    game: 'osu!',
    source: { kind: 'osuconfigs', date: '2026-12-24' },
    groups: [],
    rest: { act: 0.8, rt: 0.3 },
  },
  {
    id: 'nyanpotato',
    player: 'NyanPotato',
    game: 'osu!',
    source: { kind: 'osuconfigs', date: '2026-12-24' },
    groups: [],
    rest: { act: 0.5, rt: 0.15 },
  },
  {
    id: 'tgltn',
    player: 'TGLTN',
    game: 'PUBG',
    source: { kind: 'community', date: '2026-12-24', code: '03e91cca522d904a280fedb6925aae99130a' },
    snap: true,
    groups: [
      { codes: [0x04, 0x07, 0x16, 0x1a, 0xe1], act: 0.4, rt: 0.2, rel: 0.45, cont: true },
      { codes: [0x28, 0x29, 0x2a, 0x38, 0x4f, 0x50, 0x51, 0x52, 0xe5], act: 0.2 },
      { codes: [0x06, KEY_E, 0x10, 0x14, 0x15, 0x2b], act: 0.1, rt: 0.2, rel: 0.45, cont: true },
      { codes: [0x05, 0x09, 0x0d, 0x18, 0x1d], act: 1, rt: 0.2, rel: 0.45, cont: true },
      { codes: [0x2c, 0x35], act: 3.5, rt: 0.2, rel: 0.45, cont: true },
      { codes: [0x1b], act: 2, rt: 0.2, rel: 0.45, cont: true },
    ],
    rest: { act: 0.2, rt: 0.2, rel: 0.45, cont: true },
  },
  {
    id: 'feyerist',
    player: 'feyerist',
    game: 'PUBG',
    source: { kind: 'community', date: '2026-12-24', code: 'e83cb12ec99fa118061d212f7bd503202890' },
    snap: true,
    groups: [
      { codes: [0x04, 0x07, KEY_E, 0x14, 0x16, 0x1a], act: 0.1, rt: 0.1, cont: true },
      { codes: [0x05, 0x09, 0x15, 0x1e, 0x1f, 0x20, 0x21, 0x22, 0x23, 0x2b, 0xe0], act: 1 },
      { codes: [0x10, 0x11, 0x1d, 0x2c, 0xe2], act: 2 },
      { codes: [0x17, 0x19, 0x1b], act: 1.5 },
      { codes: [0x06], act: 0.8, rt: 0.1, cont: true },
      { codes: [0x0a], act: 1.6 },
      { codes: [0x38], act: 0.95 },
      { codes: [0x39], act: 4 },
      { codes: [0xe1], act: 0.35, rt: 0.4 },
    ],
    rest: { act: 3 },
  },
  {
    id: 'peterbot',
    player: 'Peterbot',
    game: 'Fortnite',
    source: { kind: 'community', date: '2026-12-24', code: '76aa17ae91aa8c754f97197899409348edde' },
    groups: [
      { codes: [KEY_E], act: 0.1 },
      { codes: [0x09], act: 1, rt: 0.4, cont: true },
    ],
    rest: { act: 1 },
  },
  {
    id: 'faide',
    player: 'faide',
    game: 'Apex Legends',
    source: { kind: 'community', date: '2026-12-24', code: '7efbdb8e8ae8fe080d40b7cc3b8d785db2c9' },
    groups: [
      { codes: [0x14, 0x19, 0xe2, 0xe3], act: 4 },
      { codes: [0x1b, 0x1d, 0x2c, 0xe0], act: 1.5 },
      { codes: [0x17, 0x21], act: 1 },
      { codes: [0x22, 0x2b], act: 2.5 },
      { codes: [0x29, 0xe1], act: 3.2 },
      { codes: [0x06], act: 2 },
      { codes: [0x20], act: 0.5 },
    ],
    rest: { act: 0.1 },
  },
  {
    id: 'necros',
    player: 'Necros',
    game: 'Marvel Rivals',
    source: { kind: 'community', date: '2026-12-24', code: '23387fd6f9babd3b17cd8593fed3bcda9d75' },
    groups: [
      { codes: [0x04, 0x07, 0x0a, 0x16, 0x1a, 0x1b, 0x1d, 0x1e, 0x1f, 0x20, 0x21, 0xe0], act: 0.1, rt: 0.4 },
      { codes: [KEY_E, 0xe1], act: 0.3, rt: 0.4 },
      { codes: [0xe3], act: 4, rt: 0.4 },
    ],
    rest: { act: 0.8, rt: 0.4 },
  },
  {
    id: 'zoink',
    player: 'Zoink',
    game: 'Geometry Dash',
    source: { kind: 'wooting', date: '2026-12-24', code: '26c5947d350ab4e8eb7a2acdf4a36a3d0c07' },
    groups: [
      { codes: [0x1a], act: 0.4, rt: 0.4 },
      { codes: [0x04, 0x07, 0xe1], act: 0.4, rt: 1 },
      { codes: [0x2c, 0xe0], act: 0.4, rt: 0.3 },
      { codes: [0x52], act: 0.4, rt: 0.15, rel: 0.25 },
    ],
    rest: { act: 1.6 },
  },
  {
    id: 'trausi',
    player: 'trausi',
    game: 'Rust',
    source: { kind: 'community', date: '2026-12-24', code: '491fc65c1323d38fd5296d45d958e3cb484c' },
    groups: [
      { codes: [0x16, 0x1a], act: 0.4, rt: 0.15, cont: true },
      { codes: [0x04, 0x07, 0xe0], act: 0.2, rt: 0.15, cont: true },
      { codes: [0x29, 0x2b], act: 3 },
      { codes: [KEY_E], act: 0.1, rt: 0.15, cont: true },
      { codes: [0x2c], act: 0.6, rt: 0.15, cont: true },
    ],
    rest: { act: 1 },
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
  /** True when any rule uses non-continuous RT on firmware without mode 2. */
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
  const noMode2 = !hasIntervalRt && [...preset.groups, preset.rest].some((r) => r.rt !== undefined && !r.cont);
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
        : rule.cont
          ? 1
          : hasIntervalRt || cur.mode === 2
            ? 2
            : 1,
      normalPress: act,
      rtFirstTouch: act,
    };

    if (rule.rt !== undefined) {
      edit.rtPress = Math.max(minUm, Math.round(rule.rt * 1000)) / 1000;
      edit.rtRelease = Math.max(minUm, Math.round((rule.rel ?? rule.rt) * 1000)) / 1000;
    }

    if (Math.round(cur.pressDeadStroke * 1000) > actUm) edit.pressDeadStroke = act;

    edits[k.id] = edit;
    ids.push(k.id);
  }

  return { edits, ids, editable: ids.length, capped, noMode2 };
}
