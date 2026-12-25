// Pure serializer and untrusted-input parser for AE64 backup files (schema versions 1 and 2).
// No store, no transport, no DOM, no i18n. Writability is decided later by boardPlan.ts.
import {
  ALLOWED_BOARDS, LAYER_COUNT, MACRO_ACTIONS_PER_PAGE, MACRO_MAX_DELAY_MS, MACRO_SLOTS, PALETTE_SIZE, REPORT_LENGTH,
} from '../protocol/constants';
import type {
  AdvancedRecord, LedRecord, LightingBase, MacroAction, PaletteEntry,
} from '../protocol/types';
import { PROFILE_SLOTS } from './boardState';
import type {
  AreaState, BoardContext, BoardSettings, BoardSource, LiveBoard, MacroState, ProfileState, SourceProfile, Travel,
} from './boardState';

export const BACKUP_MAX_BYTES = 2 * 1024 * 1024;

const MACRO_MAX_ACTIONS = 64 * MACRO_ACTIONS_PER_PAGE; // 960
const MAX_DISTANCE_MM = 65.535; // uint16 µm wire range (0..65535 µm)
const PROFILE_NAME_MAX_BYTES = 96; // 32 wire bytes can decode to 32 × U+FFFD
const MAX_UNKNOWN_RAW_BYTES = REPORT_LENGTH - 5; // 59 payload bytes after header + mode
const TIMESTAMP_MAX_CHARS = 64;
const LIGHTING_AREA_COUNT = 2;

const CANONICAL_UINT_RE = /^(0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const utf8 = new TextEncoder();

export interface BackupFileV2 {
  schemaVersion: 2;
  appName: 'ae64max';
  boardIdHex: string;
  timestamp: string;
  settings: BoardSettings;
  macros?: MacroState[];
  profiles: {
    index: number;
    name: string;
    keymap: Record<number, Record<number, number>>;
    performance: Record<number, Travel>;
    lighting: { areas: AreaState[] };
    advanced: AdvancedRecord[];
  }[];
}

export type BackupErrorCode = 'tooLarge' | 'json' | 'schema' | 'newer' | 'board' | 'boardMismatch' | 'content';

export type ParseResult =
  | { ok: true; version: 1 | 2; at: string | null; source: BoardSource }
  | { ok: false; code: BackupErrorCode; path?: string; fileBoard?: string };

type Fail = { ok: false; code: BackupErrorCode; path?: string; fileBoard?: string };
type Check<T> = { ok: true; value: T } | Fail;

const ok = <T>(value: T): Check<T> => ({ ok: true, value });
const bad = (path: string): Fail => ({ ok: false, code: 'content', path });

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const normZero = (n: number): number => (n === 0 ? 0 : n);

// ------------------------------------------------------------------ deep copy helpers (buildBackup)

function copyTravel(t: Travel): Travel {
  return {
    mode: t.mode,
    normalPress: t.normalPress,
    normalRelease: t.normalRelease,
    rtFirstTouch: t.rtFirstTouch,
    rtPress: t.rtPress,
    rtRelease: t.rtRelease,
    pressDeadStroke: t.pressDeadStroke,
    releaseDeadStroke: t.releaseDeadStroke,
  };
}

function copyLightingBase(b: LightingBase): LightingBase {
  return {
    area: b.area,
    open: b.open,
    openMode: b.openMode,
    mode: b.mode,
    brightness: b.brightness,
    speed: b.speed,
    direction: b.direction,
    paletteIndex: b.paletteIndex,
  };
}

function copyPaletteEntry(e: PaletteEntry): PaletteEntry {
  return { r: e.r, g: e.g, b: e.b, hue: e.hue };
}

function copyLedRecord(l: LedRecord): LedRecord {
  return { r: l.r, g: l.g, b: l.b, custom: l.custom };
}

function copyAreaState(a: AreaState): AreaState {
  return {
    area: a.area,
    base: copyLightingBase(a.base),
    palette: a.palette.map(copyPaletteEntry),
    leds: a.leds.map(copyLedRecord),
  };
}

function copyAdvanced(r: AdvancedRecord): AdvancedRecord {
  switch (r.type) {
    case 'NONE':
      return { mode: 0, row: r.row, col: r.col, type: 'NONE' };
    case 'DKS':
      return {
        mode: 1, row: r.row, col: r.col, type: 'DKS',
        keycodes: [r.keycodes[0], r.keycodes[1], r.keycodes[2], r.keycodes[3]],
        travels: [r.travels[0], r.travels[1], r.travels[2], r.travels[3]],
        deadzones: [r.deadzones[0], r.deadzones[1]],
      };
    case 'MPT':
      return {
        mode: 2, row: r.row, col: r.col, type: 'MPT',
        keycodes: [r.keycodes[0], r.keycodes[1], r.keycodes[2]],
        depths: [r.depths[0], r.depths[1], r.depths[2]],
      };
    case 'MT':
      return { mode: 3, row: r.row, col: r.col, type: 'MT', keycodes: [r.keycodes[0], r.keycodes[1]], time: r.time };
    case 'TGL':
      return { mode: 4, row: r.row, col: r.col, type: 'TGL', keycode: r.keycode, time: r.time };
    case 'END':
      return { mode: 5, row: r.row, col: r.col, type: 'END', keycodes: [r.keycodes[0], r.keycodes[1]], delay: r.delay };
    case 'SOCD':
      return {
        mode: 6, row: r.row, col: r.col, type: 'SOCD',
        pairedRow: r.pairedRow, pairedCol: r.pairedCol,
        keycodes: [r.keycodes[0], r.keycodes[1]], delay: r.delay, socdMode: r.socdMode,
      };
    case 'RS':
      return {
        mode: 7, row: r.row, col: r.col, type: 'RS',
        pairedRow: r.pairedRow, pairedCol: r.pairedCol,
        keycodes: [r.keycodes[0], r.keycodes[1]], delay: r.delay,
      };
    case 'UNKNOWN':
      return { mode: r.mode, row: r.row, col: r.col, type: 'UNKNOWN', raw: [...r.raw] };
  }
}

function copyMacroAction(a: MacroAction): MacroAction {
  return { down: a.down, delay: a.delay, keycode: a.keycode };
}

function copyMacroState(m: MacroState): MacroState {
  const actions = !m.meta.valid || m.actions.length === 0 ? [] : m.actions.map(copyMacroAction);
  return {
    meta: {
      id: m.meta.id,
      valid: m.meta.valid,
      actionCount: actions.length,
      repeatCount: m.meta.repeatCount,
      mode: m.meta.mode,
    },
    actions,
  };
}

/** Builds a schema-v2 backup object by deep-copying only known, exportable fields. */
export function buildBackup(board: LiveBoard, at: Date): BackupFileV2 {
  const settings: BoardSettings = {
    systemMode: board.settings.systemMode,
    rgbSleep: board.settings.rgbSleep,
    shakeOptimization: board.settings.shakeOptimization,
  };
  const macros = board.macros === null ? undefined : board.macros.map(copyMacroState);
  const profiles = board.profiles.map((p) => {
    const keymap: Record<number, Record<number, number>> = {};
    for (const lStr of Object.keys(p.keymap)) {
      const layer = Number(lStr);
      const srcLayer = p.keymap[layer];
      const dstLayer: Record<number, number> = {};
      for (const idStr of Object.keys(srcLayer)) {
        const id = Number(idStr);
        dstLayer[id] = srcLayer[id];
      }
      keymap[layer] = dstLayer;
    }

    const performance: Record<number, Travel> = {};
    for (const idStr of Object.keys(p.travel)) {
      const id = Number(idStr);
      performance[id] = copyTravel(p.travel[id]);
    }

    const advIds = Object.keys(p.advanced).map(Number).sort((a, b) => a - b);
    const advanced = advIds.map((id) => copyAdvanced(p.advanced[id]));

    return {
      index: p.index,
      name: p.name,
      keymap,
      performance,
      lighting: { areas: p.lighting.map(copyAreaState) },
      advanced,
    };
  });

  const out: BackupFileV2 = {
    schemaVersion: 2,
    appName: 'ae64max',
    boardIdHex: board.boardIdHex,
    timestamp: at.toISOString(),
    settings,
    ...(macros !== undefined ? { macros } : {}),
    profiles,
  };
  return out;
}

/** Suggested download file name using the local calendar date. */
export function backupFileName(at: Date): string {
  const y = String(at.getFullYear()).padStart(4, '0');
  const m = String(at.getMonth() + 1).padStart(2, '0');
  const d = String(at.getDate()).padStart(2, '0');
  return `everdriver-backup-${y}${m}${d}.json`;
}

// ------------------------------------------------------------------ primitive validators (parseBackup)

function parseIntRange(raw: unknown, lo: number, hi: number, path: string): Check<number> {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < lo || raw > hi) return bad(path);
  return ok(normZero(raw));
}

function parseBool(raw: unknown, path: string): Check<boolean> {
  if (typeof raw !== 'boolean') return bad(path);
  return ok(raw);
}

function parseDistance(raw: unknown, path: string): Check<number> {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > MAX_DISTANCE_MM) return bad(path);
  return ok(normZero(raw));
}

function parseName(raw: unknown, path: string): Check<string> {
  if (typeof raw !== 'string') return bad(path);
  if (utf8.encode(raw).byteLength > PROFILE_NAME_MAX_BYTES) return bad(path);
  return ok(raw);
}

function parseCanonicalUint(s: string): number | null {
  if (!CANONICAL_UINT_RE.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function parseIntTuple(raw: unknown, len: number, lo: number, hi: number, path: string): Check<number[]> {
  if (!Array.isArray(raw) || raw.length !== len) return bad(path);
  const out: number[] = [];
  for (let i = 0; i < len; i++) {
    const v = parseIntRange(raw[i], lo, hi, `${path}[${i}]`);
    if (!v.ok) return v;
    out.push(v.value);
  }
  return ok(out);
}

function parseDistTuple(raw: unknown, len: number, path: string): Check<number[]> {
  if (!Array.isArray(raw) || raw.length !== len) return bad(path);
  const out: number[] = [];
  for (let i = 0; i < len; i++) {
    const v = parseDistance(raw[i], `${path}[${i}]`);
    if (!v.ok) return v;
    out.push(v.value);
  }
  return ok(out);
}

function prop(obj: Record<string, unknown>, key: string): unknown {
  return hasOwn(obj, key) ? obj[key] : undefined;
}

// ------------------------------------------------------------------ section validators

function parseKeymap(
  raw: unknown,
  ctx: BoardContext,
  validKeyIds: ReadonlySet<number>,
  complete: boolean,
  path: string,
): Check<Record<number, Record<number, number>>> {
  if (!isRecord(raw)) return bad(path);

  const out: Record<number, Record<number, number>> = {};
  for (const lStr of Object.keys(raw)) {
    const layer = parseCanonicalUint(lStr);
    if (layer === null || layer >= LAYER_COUNT) return bad(`${path}[${lStr}]`);
    const layerRaw = raw[lStr];
    const lp = `${path}[${layer}]`;
    if (!isRecord(layerRaw)) return bad(lp);

    const outLayer: Record<number, number> = {};
    for (const idStr of Object.keys(layerRaw)) {
      const id = parseCanonicalUint(idStr);
      if (id === null) return bad(`${lp}[${idStr}]`);
      if (!validKeyIds.has(id)) {
        if (complete) return bad(`${lp}[${id}]`);
        continue;
      }
      const code = parseIntRange(layerRaw[idStr], 0, 0xffff, `${lp}[${id}]`);
      if (!code.ok) return code;
      outLayer[id] = code.value;
    }

    if (complete) {
      for (const k of ctx.keys) {
        if (!hasOwn(outLayer, String(k.id))) return bad(`${lp}[${k.id}]`);
      }
    }
    out[layer] = outLayer;
  }

  if (complete) {
    for (let layer = 0; layer < LAYER_COUNT; layer++) {
      if (!hasOwn(out, String(layer))) return bad(`${path}[${layer}]`);
    }
  }
  return ok(out);
}

function parseTravel(raw: unknown, path: string): Check<Travel> {
  if (!isRecord(raw)) return bad(path);
  const mode = parseIntRange(prop(raw, 'mode'), 0, 0xff, `${path}.mode`);
  if (!mode.ok) return mode;
  const normalPress = parseDistance(prop(raw, 'normalPress'), `${path}.normalPress`);
  if (!normalPress.ok) return normalPress;
  const normalRelease = parseDistance(prop(raw, 'normalRelease'), `${path}.normalRelease`);
  if (!normalRelease.ok) return normalRelease;
  const rtFirstTouch = parseDistance(prop(raw, 'rtFirstTouch'), `${path}.rtFirstTouch`);
  if (!rtFirstTouch.ok) return rtFirstTouch;
  const rtPress = parseDistance(prop(raw, 'rtPress'), `${path}.rtPress`);
  if (!rtPress.ok) return rtPress;
  const rtRelease = parseDistance(prop(raw, 'rtRelease'), `${path}.rtRelease`);
  if (!rtRelease.ok) return rtRelease;
  const pressDeadStroke = parseDistance(prop(raw, 'pressDeadStroke'), `${path}.pressDeadStroke`);
  if (!pressDeadStroke.ok) return pressDeadStroke;
  const releaseDeadStroke = parseDistance(prop(raw, 'releaseDeadStroke'), `${path}.releaseDeadStroke`);
  if (!releaseDeadStroke.ok) return releaseDeadStroke;

  return ok({
    mode: mode.value,
    normalPress: normalPress.value,
    normalRelease: normalRelease.value,
    rtFirstTouch: rtFirstTouch.value,
    rtPress: rtPress.value,
    rtRelease: rtRelease.value,
    pressDeadStroke: pressDeadStroke.value,
    releaseDeadStroke: releaseDeadStroke.value,
  });
}

function parsePerformance(
  raw: unknown,
  ctx: BoardContext,
  validKeyIds: ReadonlySet<number>,
  complete: boolean,
  path: string,
): Check<Record<number, Travel>> {
  if (!isRecord(raw)) return bad(path);

  const out: Record<number, Travel> = {};
  for (const idStr of Object.keys(raw)) {
    const id = parseCanonicalUint(idStr);
    if (id === null) return bad(`${path}[${idStr}]`);
    if (!validKeyIds.has(id)) {
      if (complete) return bad(`${path}[${id}]`);
      continue;
    }
    const tr = parseTravel(raw[idStr], `${path}[${id}]`);
    if (!tr.ok) return tr;
    out[id] = tr.value;
  }

  if (complete) {
    for (const k of ctx.keys) {
      if (!hasOwn(out, String(k.id))) return bad(`${path}[${k.id}]`);
    }
  }
  return ok(out);
}

function parseLighting(raw: unknown, ctx: BoardContext, path: string): Check<AreaState[]> {
  if (!isRecord(raw)) return bad(path);
  const areasRaw = prop(raw, 'areas');
  const areasPath = `${path}.areas`;
  if (!Array.isArray(areasRaw) || areasRaw.length !== LIGHTING_AREA_COUNT || ctx.areas.length < LIGHTING_AREA_COUNT) {
    return bad(areasPath);
  }

  const seen = new Set<number>();
  const out: AreaState[] = [];
  for (let i = 0; i < LIGHTING_AREA_COUNT; i++) {
    const ap = `${areasPath}[${i}]`;
    const item = areasRaw[i];
    if (!isRecord(item)) return bad(ap);

    const area = parseIntRange(prop(item, 'area'), 0, LIGHTING_AREA_COUNT - 1, `${ap}.area`);
    if (!area.ok || seen.has(area.value)) return bad(`${ap}.area`);
    seen.add(area.value);

    const baseRaw = prop(item, 'base');
    const bp = `${ap}.base`;
    if (!isRecord(baseRaw)) return bad(bp);
    const baseArea = parseIntRange(prop(baseRaw, 'area'), area.value, area.value, `${bp}.area`);
    if (!baseArea.ok) return baseArea;
    const open = parseBool(prop(baseRaw, 'open'), `${bp}.open`);
    if (!open.ok) return open;
    const openMode = parseIntRange(prop(baseRaw, 'openMode'), 0, 0xff, `${bp}.openMode`);
    if (!openMode.ok) return openMode;
    const mode = parseIntRange(prop(baseRaw, 'mode'), 0, 0xff, `${bp}.mode`);
    if (!mode.ok) return mode;
    const brightness = parseIntRange(prop(baseRaw, 'brightness'), 0, 0xff, `${bp}.brightness`);
    if (!brightness.ok) return brightness;
    const speed = parseIntRange(prop(baseRaw, 'speed'), 0, 0xff, `${bp}.speed`);
    if (!speed.ok) return speed;
    const direction = parseIntRange(prop(baseRaw, 'direction'), 0, 0xff, `${bp}.direction`);
    if (!direction.ok) return direction;
    const paletteIndex = parseIntRange(prop(baseRaw, 'paletteIndex'), 0, 0xff, `${bp}.paletteIndex`);
    if (!paletteIndex.ok) return paletteIndex;

    const palRaw = prop(item, 'palette');
    const pp = `${ap}.palette`;
    if (!Array.isArray(palRaw) || palRaw.length !== PALETTE_SIZE) return bad(pp);
    const palette: PaletteEntry[] = [];
    for (let j = 0; j < PALETTE_SIZE; j++) {
      const ep = `${pp}[${j}]`;
      const entry = palRaw[j];
      if (!isRecord(entry)) return bad(ep);
      const r = parseIntRange(prop(entry, 'r'), 0, 0xff, `${ep}.r`);
      if (!r.ok) return r;
      const g = parseIntRange(prop(entry, 'g'), 0, 0xff, `${ep}.g`);
      if (!g.ok) return g;
      const b = parseIntRange(prop(entry, 'b'), 0, 0xff, `${ep}.b`);
      if (!b.ok) return b;
      const hue = parseIntRange(prop(entry, 'hue'), 0, 0xff, `${ep}.hue`);
      if (!hue.ok) return hue;
      palette.push({ r: r.value, g: g.value, b: b.value, hue: hue.value });
    }

    const ledsRaw = prop(item, 'leds');
    const lp = `${ap}.leds`;
    const wantLeds = ctx.areas[area.value].leds;
    if (!Array.isArray(ledsRaw) || ledsRaw.length !== wantLeds) return bad(lp);
    const leds: LedRecord[] = [];
    for (let j = 0; j < wantLeds; j++) {
      const ep = `${lp}[${j}]`;
      const led = ledsRaw[j];
      if (!isRecord(led)) return bad(ep);
      const r = parseIntRange(prop(led, 'r'), 0, 0xff, `${ep}.r`);
      if (!r.ok) return r;
      const g = parseIntRange(prop(led, 'g'), 0, 0xff, `${ep}.g`);
      if (!g.ok) return g;
      const b = parseIntRange(prop(led, 'b'), 0, 0xff, `${ep}.b`);
      if (!b.ok) return b;
      const custom = parseBool(prop(led, 'custom'), `${ep}.custom`);
      if (!custom.ok) return custom;
      leds.push({ r: r.value, g: g.value, b: b.value, custom: custom.value });
    }

    out.push({
      area: area.value,
      base: {
        area: baseArea.value,
        open: open.value,
        openMode: openMode.value,
        mode: mode.value,
        brightness: brightness.value,
        speed: speed.value,
        direction: direction.value,
        paletteIndex: paletteIndex.value,
      },
      palette,
      leds,
    });
  }

  out.sort((a, b) => a.area - b.area);
  return ok(out);
}

function parseAdvancedRecord(raw: unknown, rowWant: number, colWant: number, path: string): Check<AdvancedRecord> {
  if (!isRecord(raw)) return bad(path);
  const row = parseIntRange(prop(raw, 'row'), rowWant, rowWant, `${path}.row`);
  if (!row.ok) return row;
  const col = parseIntRange(prop(raw, 'col'), colWant, colWant, `${path}.col`);
  if (!col.ok) return col;
  const mode = parseIntRange(prop(raw, 'mode'), 0, 0xff, `${path}.mode`);
  if (!mode.ok) return mode;
  const type = prop(raw, 'type');
  if (typeof type !== 'string') return bad(`${path}.type`);

  switch (type) {
    case 'NONE':
      if (mode.value !== 0) return bad(`${path}.mode`);
      return ok({ mode: 0, row: row.value, col: col.value, type: 'NONE' });
    case 'DKS': {
      if (mode.value !== 1) return bad(`${path}.mode`);
      const keycodes = parseIntTuple(prop(raw, 'keycodes'), 4, 0, 0xffff, `${path}.keycodes`);
      if (!keycodes.ok) return keycodes;
      const travels = parseIntTuple(prop(raw, 'travels'), 4, 0, 0xff, `${path}.travels`);
      if (!travels.ok) return travels;
      const deadzones = parseDistTuple(prop(raw, 'deadzones'), 2, `${path}.deadzones`);
      if (!deadzones.ok) return deadzones;
      return ok({
        mode: 1, row: row.value, col: col.value, type: 'DKS',
        keycodes: keycodes.value as [number, number, number, number],
        travels: travels.value as [number, number, number, number],
        deadzones: deadzones.value as [number, number],
      });
    }
    case 'MPT': {
      if (mode.value !== 2) return bad(`${path}.mode`);
      const keycodes = parseIntTuple(prop(raw, 'keycodes'), 3, 0, 0xffff, `${path}.keycodes`);
      if (!keycodes.ok) return keycodes;
      const depths = parseDistTuple(prop(raw, 'depths'), 3, `${path}.depths`);
      if (!depths.ok) return depths;
      return ok({
        mode: 2, row: row.value, col: col.value, type: 'MPT',
        keycodes: keycodes.value as [number, number, number],
        depths: depths.value as [number, number, number],
      });
    }
    case 'MT': {
      if (mode.value !== 3) return bad(`${path}.mode`);
      const keycodes = parseIntTuple(prop(raw, 'keycodes'), 2, 0, 0xffff, `${path}.keycodes`);
      if (!keycodes.ok) return keycodes;
      const time = parseIntRange(prop(raw, 'time'), 0, 0xffff, `${path}.time`);
      if (!time.ok) return time;
      return ok({
        mode: 3, row: row.value, col: col.value, type: 'MT',
        keycodes: keycodes.value as [number, number], time: time.value,
      });
    }
    case 'TGL': {
      if (mode.value !== 4) return bad(`${path}.mode`);
      const keycode = parseIntRange(prop(raw, 'keycode'), 0, 0xffff, `${path}.keycode`);
      if (!keycode.ok) return keycode;
      const time = parseIntRange(prop(raw, 'time'), 0, 0xffff, `${path}.time`);
      if (!time.ok) return time;
      return ok({ mode: 4, row: row.value, col: col.value, type: 'TGL', keycode: keycode.value, time: time.value });
    }
    case 'END': {
      if (mode.value !== 5) return bad(`${path}.mode`);
      const keycodes = parseIntTuple(prop(raw, 'keycodes'), 2, 0, 0xffff, `${path}.keycodes`);
      if (!keycodes.ok) return keycodes;
      const delay = parseIntRange(prop(raw, 'delay'), 0, 0xffff, `${path}.delay`);
      if (!delay.ok) return delay;
      return ok({
        mode: 5, row: row.value, col: col.value, type: 'END',
        keycodes: keycodes.value as [number, number], delay: delay.value,
      });
    }
    case 'SOCD': {
      if (mode.value !== 6) return bad(`${path}.mode`);
      const pairedRow = parseIntRange(prop(raw, 'pairedRow'), 0, 0xff, `${path}.pairedRow`);
      if (!pairedRow.ok) return pairedRow;
      const pairedCol = parseIntRange(prop(raw, 'pairedCol'), 0, 0xff, `${path}.pairedCol`);
      if (!pairedCol.ok) return pairedCol;
      const keycodes = parseIntTuple(prop(raw, 'keycodes'), 2, 0, 0xffff, `${path}.keycodes`);
      if (!keycodes.ok) return keycodes;
      const delay = parseIntRange(prop(raw, 'delay'), 0, 0xffff, `${path}.delay`);
      if (!delay.ok) return delay;
      const socdMode = parseIntRange(prop(raw, 'socdMode'), 0, 0xff, `${path}.socdMode`);
      if (!socdMode.ok) return socdMode;
      return ok({
        mode: 6, row: row.value, col: col.value, type: 'SOCD',
        pairedRow: pairedRow.value, pairedCol: pairedCol.value,
        keycodes: keycodes.value as [number, number], delay: delay.value, socdMode: socdMode.value,
      });
    }
    case 'RS': {
      if (mode.value !== 7) return bad(`${path}.mode`);
      const pairedRow = parseIntRange(prop(raw, 'pairedRow'), 0, 0xff, `${path}.pairedRow`);
      if (!pairedRow.ok) return pairedRow;
      const pairedCol = parseIntRange(prop(raw, 'pairedCol'), 0, 0xff, `${path}.pairedCol`);
      if (!pairedCol.ok) return pairedCol;
      const keycodes = parseIntTuple(prop(raw, 'keycodes'), 2, 0, 0xffff, `${path}.keycodes`);
      if (!keycodes.ok) return keycodes;
      const delay = parseIntRange(prop(raw, 'delay'), 0, 0xffff, `${path}.delay`);
      if (!delay.ok) return delay;
      return ok({
        mode: 7, row: row.value, col: col.value, type: 'RS',
        pairedRow: pairedRow.value, pairedCol: pairedCol.value,
        keycodes: keycodes.value as [number, number], delay: delay.value,
      });
    }
    case 'UNKNOWN': {
      if (mode.value < 8) return bad(`${path}.mode`);
      const rawBytes = prop(raw, 'raw');
      const rp = `${path}.raw`;
      if (!Array.isArray(rawBytes) || rawBytes.length > MAX_UNKNOWN_RAW_BYTES) return bad(rp);
      const bytes: number[] = [];
      for (let i = 0; i < rawBytes.length; i++) {
        const b = parseIntRange(rawBytes[i], 0, 0xff, `${rp}[${i}]`);
        if (!b.ok) return b;
        bytes.push(b.value);
      }
      return ok({ mode: mode.value, row: row.value, col: col.value, type: 'UNKNOWN', raw: bytes });
    }
    default:
      return bad(`${path}.type`);
  }
}

function parseAdvanced(raw: unknown, ctx: BoardContext, path: string): Check<Record<number, AdvancedRecord>> {
  if (!Array.isArray(raw) || raw.length !== ctx.keys.length) return bad(path);
  const out: Record<number, AdvancedRecord> = {};
  for (let i = 0; i < ctx.keys.length; i++) {
    const key = ctx.keys[i];
    const rec = parseAdvancedRecord(raw[i], key.row, key.col, `${path}[${i}]`);
    if (!rec.ok) return rec;
    out[key.id] = rec.value;
  }
  return ok(out);
}

function parseMacros(raw: unknown, path: string): Check<MacroState[]> {
  if (!Array.isArray(raw) || raw.length !== MACRO_SLOTS) return bad(path);
  const out: MacroState[] = [];
  for (let i = 0; i < MACRO_SLOTS; i++) {
    const mp = `${path}[${i}]`;
    const item = raw[i];
    if (!isRecord(item)) return bad(mp);

    const metaRaw = prop(item, 'meta');
    const mtp = `${mp}.meta`;
    if (!isRecord(metaRaw)) return bad(mtp);
    const id = parseIntRange(prop(metaRaw, 'id'), i, i, `${mtp}.id`);
    if (!id.ok) return id;
    const valid = parseBool(prop(metaRaw, 'valid'), `${mtp}.valid`);
    if (!valid.ok) return valid;
    const actionCount = parseIntRange(prop(metaRaw, 'actionCount'), 0, MACRO_MAX_ACTIONS, `${mtp}.actionCount`);
    if (!actionCount.ok) return actionCount;
    const repeatCount = parseIntRange(prop(metaRaw, 'repeatCount'), 0, 0xffff, `${mtp}.repeatCount`);
    if (!repeatCount.ok) return repeatCount;
    const mode = parseIntRange(prop(metaRaw, 'mode'), 0, 0xff, `${mtp}.mode`);
    if (!mode.ok) return mode;

    const actionsRaw = prop(item, 'actions');
    const ap = `${mp}.actions`;
    if (!Array.isArray(actionsRaw) || actionsRaw.length !== actionCount.value) return bad(ap);
    const actions: MacroAction[] = [];
    for (let j = 0; j < actionsRaw.length; j++) {
      const jp = `${ap}[${j}]`;
      const act = actionsRaw[j];
      if (!isRecord(act)) return bad(jp);
      const down = parseBool(prop(act, 'down'), `${jp}.down`);
      if (!down.ok) return down;
      const delay = parseIntRange(prop(act, 'delay'), 0, MACRO_MAX_DELAY_MS, `${jp}.delay`);
      if (!delay.ok) return delay;
      const keycode = parseIntRange(prop(act, 'keycode'), 0, 0xffff, `${jp}.keycode`);
      if (!keycode.ok) return keycode;
      actions.push({ down: down.value, delay: delay.value, keycode: keycode.value });
    }

    out.push({
      meta: {
        id: id.value,
        valid: valid.value,
        actionCount: actionCount.value,
        repeatCount: repeatCount.value,
        mode: mode.value,
      },
      actions,
    });
  }
  return ok(out);
}

function parseSettingsV2(raw: unknown, path: string): Check<BoardSettings> {
  if (!isRecord(raw)) return bad(path);
  const systemMode = parseIntRange(prop(raw, 'systemMode'), 0, 0xff, `${path}.systemMode`);
  if (!systemMode.ok) return systemMode;
  const rgbSleep = parseIntRange(prop(raw, 'rgbSleep'), 0, 0xffff, `${path}.rgbSleep`);
  if (!rgbSleep.ok) return rgbSleep;
  const shakeOptimization = parseBool(prop(raw, 'shakeOptimization'), `${path}.shakeOptimization`);
  if (!shakeOptimization.ok) return shakeOptimization;
  return ok({ systemMode: systemMode.value, rgbSleep: rgbSleep.value, shakeOptimization: shakeOptimization.value });
}

function parseSettingsV1(raw: unknown, path: string): Check<Partial<BoardSettings>> {
  if (!isRecord(raw)) return bad(path);
  const out: Partial<BoardSettings> = {};
  if (hasOwn(raw, 'systemMode')) {
    const v = parseIntRange(raw.systemMode, 0, 0xff, `${path}.systemMode`);
    if (!v.ok) return v;
    out.systemMode = v.value;
  }
  if (hasOwn(raw, 'rgbSleep')) {
    const v = parseIntRange(raw.rgbSleep, 0, 0xffff, `${path}.rgbSleep`);
    if (!v.ok) return v;
    out.rgbSleep = v.value;
  }
  if (hasOwn(raw, 'shakeOptimization')) {
    const s = raw.shakeOptimization;
    if (typeof s === 'boolean') out.shakeOptimization = s;
    else if (s === 0 || s === 1) out.shakeOptimization = s === 1;
    else return bad(`${path}.shakeOptimization`);
  }
  return ok(out);
}

function parseTimestamp(root: Record<string, unknown>, required: boolean): Check<string | null> {
  if (!hasOwn(root, 'timestamp')) return required ? bad('timestamp') : ok(null);
  const ts = root.timestamp;
  if (typeof ts !== 'string' || ts.length > TIMESTAMP_MAX_CHARS || CONTROL_CHAR_RE.test(ts)) return bad('timestamp');
  return ok(Number.isFinite(Date.parse(ts)) ? ts : null);
}

// ------------------------------------------------------------------ version parsers

function parseV2(root: Record<string, unknown>, fileBoard: string, ctx: BoardContext, validKeyIds: ReadonlySet<number>): ParseResult {
  const at = parseTimestamp(root, true);
  if (!at.ok) return at;

  const settings = parseSettingsV2(prop(root, 'settings'), 'settings');
  if (!settings.ok) return settings;

  let macros: MacroState[] | undefined;
  if (hasOwn(root, 'macros')) {
    const parsedMacros = parseMacros(root.macros, 'macros');
    if (!parsedMacros.ok) return parsedMacros;
    macros = parsedMacros.value;
  }

  const profilesRaw = prop(root, 'profiles');
  if (!Array.isArray(profilesRaw) || profilesRaw.length !== PROFILE_SLOTS) return bad('profiles');

  const seenIndices = new Set<number>();
  const profiles: ProfileState[] = [];
  for (let i = 0; i < PROFILE_SLOTS; i++) {
    const pp = `profiles[${i}]`;
    const p = profilesRaw[i];
    if (!isRecord(p)) return bad(pp);

    const index = parseIntRange(prop(p, 'index'), 0, PROFILE_SLOTS - 1, `${pp}.index`);
    if (!index.ok || seenIndices.has(index.value)) return bad(`${pp}.index`);
    seenIndices.add(index.value);

    const name = parseName(prop(p, 'name'), `${pp}.name`);
    if (!name.ok) return name;

    const keymap = parseKeymap(prop(p, 'keymap'), ctx, validKeyIds, true, `${pp}.keymap`);
    if (!keymap.ok) return keymap;

    const travel = parsePerformance(prop(p, 'performance'), ctx, validKeyIds, true, `${pp}.performance`);
    if (!travel.ok) return travel;

    const lighting = parseLighting(prop(p, 'lighting'), ctx, `${pp}.lighting`);
    if (!lighting.ok) return lighting;

    const advanced = parseAdvanced(prop(p, 'advanced'), ctx, `${pp}.advanced`);
    if (!advanced.ok) return advanced;

    profiles.push({
      index: index.value,
      name: name.value,
      keymap: keymap.value,
      travel: travel.value,
      lighting: lighting.value,
      advanced: advanced.value,
    });
  }

  profiles.sort((a, b) => a.index - b.index);
  const source: BoardSource = {
    boardIdHex: fileBoard,
    settings: settings.value,
    ...(macros !== undefined ? { macros } : {}),
    profiles,
  };
  return {
    ok: true,
    version: 2,
    at: at.value,
    source,
  };
}

function parseV1(root: Record<string, unknown>, fileBoard: string, ctx: BoardContext, validKeyIds: ReadonlySet<number>): ParseResult {
  const at = parseTimestamp(root, false);
  if (!at.ok) return at;

  const index = parseIntRange(prop(root, 'profileIndex'), 0, PROFILE_SLOTS - 1, 'profileIndex');
  if (!index.ok) return index;

  const name = parseName(prop(root, 'profileName'), 'profileName');
  if (!name.ok) return name;

  const profile: SourceProfile = { index: index.value, name: name.value };

  if (hasOwn(root, 'keymap')) {
    const keymap = parseKeymap(root.keymap, ctx, validKeyIds, false, 'keymap');
    if (!keymap.ok) return keymap;
    profile.keymap = keymap.value;
  }

  if (hasOwn(root, 'performance')) {
    const travel = parsePerformance(root.performance, ctx, validKeyIds, false, 'performance');
    if (!travel.ok) return travel;
    profile.travel = travel.value;
  }

  if (hasOwn(root, 'lighting')) {
    const lighting = parseLighting(root.lighting, ctx, 'lighting');
    if (!lighting.ok) return lighting;
    profile.lighting = lighting.value;
  }

  if (hasOwn(root, 'advanced')) {
    const advanced = parseAdvanced(root.advanced, ctx, 'advanced');
    if (!advanced.ok) return advanced;
    profile.advanced = advanced.value;
  }

  const source: BoardSource = { boardIdHex: fileBoard, profiles: [profile] };

  if (hasOwn(root, 'macros')) {
    const macros = parseMacros(root.macros, 'macros');
    if (!macros.ok) return macros;
    source.macros = macros.value;
  }

  if (hasOwn(root, 'globalSettings')) {
    const settings = parseSettingsV1(root.globalSettings, 'globalSettings');
    if (!settings.ok) return settings;
    source.settings = settings.value;
  }

  return { ok: true, version: 1, at: at.value, source };
}

/** Parses and validates untrusted backup JSON text (schema v1 or v2). Never throws. */
export function parseBackup(text: string, ctx: BoardContext): ParseResult {
  try {
    if (typeof text !== 'string') return { ok: false, code: 'json' };
    if (text.length > BACKUP_MAX_BYTES) return { ok: false, code: 'tooLarge' };
    if (text.length * 3 > BACKUP_MAX_BYTES && utf8.encode(text).byteLength > BACKUP_MAX_BYTES) {
      return { ok: false, code: 'tooLarge' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, code: 'json' };
    }

    if (!isRecord(parsed)) return { ok: false, code: 'schema' };
    if (hasOwn(parsed, 'appName') && parsed.appName !== 'ae64max') return { ok: false, code: 'schema' };

    const sv = prop(parsed, 'schemaVersion');
    if (typeof sv !== 'number' || !Number.isInteger(sv)) return { ok: false, code: 'schema' };
    if (sv > 2) return { ok: false, code: 'newer' };
    if (sv !== 1 && sv !== 2) return { ok: false, code: 'schema' };
    if (prop(parsed, 'appName') !== 'ae64max') return { ok: false, code: 'schema' };

    const rawBoard = prop(parsed, 'boardIdHex');
    const fileBoard = typeof rawBoard === 'string' ? rawBoard.toLowerCase() : '';
    if (!fileBoard || !ALLOWED_BOARDS.includes(fileBoard)) {
      return { ok: false, code: 'board', fileBoard };
    }
    if (fileBoard !== ctx.boardIdHex.toLowerCase()) {
      return { ok: false, code: 'boardMismatch', fileBoard };
    }

    const validKeyIds = new Set<number>(ctx.keys.map((k) => k.id));
    return sv === 2 ? parseV2(parsed, fileBoard, ctx, validKeyIds) : parseV1(parsed, fileBoard, ctx, validKeyIds);
  } catch {
    return { ok: false, code: 'content' };
  }
}
