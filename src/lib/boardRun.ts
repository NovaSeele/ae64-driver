// Transport runner for AE64 full-board read, restore and profile copy (QOL-2 step 2A).
// Pure transport logic: no Vue, no Pinia stores, no DOM, no user-facing strings.

import {
  BaseTransport, FIRMWARE_ROWS, LAYER_COUNT, MACRO_ACTIONS_PER_PAGE, MACRO_SLOTS, PHYSICAL_KEYS,
  SAVE_GROUP, TransportTimeoutError, UnsafeCommandError, WriteNotAllowedError, supportsIntervalRt,
} from '../protocol';
import type { AdvancedRecord, Ae64Transport, LedRecord, Performance, SaveGroup } from '../protocol';
import { PROFILE_SLOTS } from './boardState';
import type { AreaState, BoardContext, LiveBoard, LiveProfile, MacroState } from './boardState';
import { diffSection, expectedAfter, planPutBack, travelWrites } from './boardPlan';
import type { BoardPlan, Difference, ProfilePlan, Section } from './boardPlan';

export type At = { section: Section; profile: number | null };

export type ReadFailReason = 'profileMoved' | 'modeMoved' | 'lost' | 'error';

export interface ReadHooks {
  progress?: (at: At) => void;
  modeNote?: (m: number) => void;
}

export type ReadOutcome =
  | { ok: true; board: LiveBoard; ctx: BoardContext; home: number }
  | { ok: false; why: ReadFailReason; error?: string; home: number | null; active: number | null };

export interface ReadKeymapsOptions {
  ctx: BoardContext;
  /** Expected active profile at start (and profile to return to). When omitted, read once at start. */
  home?: number;
  /** Expected system mode. When omitted, read once at start. */
  mode?: number;
  hooks?: ReadHooks;
}

export type ReadKeymapsOutcome =
  | { ok: true; keymaps: Record<number, Record<number, number>>[]; home: number; mode: number }
  | { ok: false; why: ReadFailReason; error?: string; home: number | null; active: number | null };

export type SectionData =
  | { section: 'macros'; profile: null; macros: MacroState[] }
  | { section: 'keymap'; profile: number; keymap: Record<number, Record<number, number>> }
  | { section: 'keymap'; profile: null; systemMode: number }
  | { section: 'advanced'; profile: number; advanced: Record<number, AdvancedRecord>; travel: Record<number, Performance> }
  | { section: 'lighting'; profile: number; lighting: AreaState[] }
  | { section: 'name'; profile: number; name: string }
  | { section: 'settings'; profile: null; rgbSleep: number; shakeOptimization: boolean };

export type RunWhy = 'mismatch' | 'refused' | 'noReply' | 'profileMoved' | 'modeMoved' | 'error';

export interface RunHooks {
  progress?: (at: At) => void;
  modeForget?: () => void;
  modeNote?: (m: number) => void;
  otherKeymaps?: LiveBoard['profiles'][number]['keymap'][];
}

export interface RunPlanOptions {
  plan: BoardPlan;
  before: LiveBoard;
  ctx: BoardContext;
  home: number;
  mode: number;
  hooks?: RunHooks;
}

export interface RunOutcome {
  end: 'done' | 'stopped' | 'lost';
  done: At[];
  at?: At;
  why?: RunWhy;
  error?: string;
  back?: boolean;
  cannot: Difference[];
  sensorKeys: number[];
  otherBank: boolean;
  wroteData: boolean;
  current: LiveBoard;
  active: number | null;
}

const MACRO_MAX_ACTIONS = 64 * MACRO_ACTIONS_PER_PAGE;

// ------------------------------------------------------------------ Helpers

const isSlot = (n: number): boolean => Number.isInteger(n) && n >= 0 && n < PROFILE_SLOTS;
const isMode = (n: number): boolean => n === 0 || n === 1;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function classifyError(err: unknown): 'noReply' | 'refused' | 'error' {
  if (err instanceof TransportTimeoutError) return 'noReply';
  if (err instanceof UnsafeCommandError || err instanceof WriteNotAllowedError) return 'refused';
  return 'error';
}

function findProfile(board: LiveBoard, index: number): LiveProfile | undefined {
  return board.profiles.find((p) => p.index === index);
}

function cloneLiveBoard(board: LiveBoard): LiveBoard {
  return {
    boardIdHex: board.boardIdHex,
    settings: { ...board.settings },
    macros: board.macros === null
      ? null
      : board.macros.map((m) => ({ meta: { ...m.meta }, actions: m.actions.map((a) => ({ ...a })) })),
    profiles: board.profiles.map((p) => {
      const keymap: Record<number, Record<number, number>> = {};
      for (const [l, m] of Object.entries(p.keymap)) keymap[Number(l)] = { ...m };
      const travel: Record<number, Performance> = {};
      for (const [id, perf] of Object.entries(p.travel)) travel[Number(id)] = { ...perf };
      const advanced: Record<number, AdvancedRecord> = {};
      for (const [id, rec] of Object.entries(p.advanced)) advanced[Number(id)] = cloneAdvanced(rec);
      return {
        index: p.index,
        name: p.name,
        keymap,
        travel,
        advanced,
        lighting: p.lighting.map((a) => ({
          area: a.area,
          base: { ...a.base },
          palette: a.palette.map((e) => ({ ...e })),
          leds: a.leds.map((l) => ({ ...l })),
        })),
      };
    }),
  };
}

function cloneAdvanced(r: AdvancedRecord): AdvancedRecord {
  switch (r.type) {
    case 'NONE': return { mode: 0, row: r.row, col: r.col, type: 'NONE' };
    case 'DKS': return { mode: 1, row: r.row, col: r.col, type: 'DKS', keycodes: [...r.keycodes], travels: [...r.travels], deadzones: [...r.deadzones] };
    case 'MPT': return { mode: 2, row: r.row, col: r.col, type: 'MPT', keycodes: [...r.keycodes], depths: [...r.depths] };
    case 'MT': return { mode: 3, row: r.row, col: r.col, type: 'MT', keycodes: [...r.keycodes], time: r.time };
    case 'TGL': return { mode: 4, row: r.row, col: r.col, type: 'TGL', keycode: r.keycode, time: r.time };
    case 'END': return { mode: 5, row: r.row, col: r.col, type: 'END', keycodes: [...r.keycodes], delay: r.delay };
    case 'SOCD': return { mode: 6, row: r.row, col: r.col, type: 'SOCD', pairedRow: r.pairedRow, pairedCol: r.pairedCol, keycodes: [...r.keycodes], delay: r.delay, socdMode: r.socdMode };
    case 'RS': return { mode: 7, row: r.row, col: r.col, type: 'RS', pairedRow: r.pairedRow, pairedCol: r.pairedCol, keycodes: [...r.keycodes], delay: r.delay };
    case 'UNKNOWN': return { mode: r.mode, row: r.row, col: r.col, type: 'UNKNOWN', raw: [...r.raw] };
  }
}

function applySectionToBoard(base: LiveBoard, data: SectionData): LiveBoard {
  const out = cloneLiveBoard(base);
  switch (data.section) {
    case 'macros':
      out.macros = data.macros.map((m) => ({ meta: { ...m.meta }, actions: m.actions.map((a) => ({ ...a })) }));
      return out;
    case 'settings':
      out.settings.rgbSleep = data.rgbSleep;
      out.settings.shakeOptimization = data.shakeOptimization;
      return out;
    case 'keymap': {
      if (data.profile === null) {
        out.settings.systemMode = data.systemMode;
        return out;
      }
      const p = findProfile(out, data.profile);
      if (p) {
        const km: Record<number, Record<number, number>> = {};
        for (const [l, m] of Object.entries(data.keymap)) km[Number(l)] = { ...m };
        p.keymap = km;
      }
      return out;
    }
    case 'advanced': {
      const p = findProfile(out, data.profile);
      if (p) {
        const adv: Record<number, AdvancedRecord> = {};
        for (const [id, rec] of Object.entries(data.advanced)) adv[Number(id)] = cloneAdvanced(rec);
        const trv: Record<number, Performance> = {};
        for (const [id, perf] of Object.entries(data.travel)) trv[Number(id)] = { ...perf };
        p.advanced = adv;
        p.travel = trv;
      }
      return out;
    }
    case 'lighting': {
      const p = findProfile(out, data.profile);
      if (p) {
        p.lighting = data.lighting.map((a) => ({
          area: a.area,
          base: { ...a.base },
          palette: a.palette.map((e) => ({ ...e })),
          leds: a.leds.map((l) => ({ ...l })),
        }));
      }
      return out;
    }
    case 'name': {
      const p = findProfile(out, data.profile);
      if (p) p.name = data.name;
      return out;
    }
  }
}

function emptyProfilePlan(index: number): ProfilePlan {
  return { index, keymap: [], factory: [], advanced: [], travel: {}, travelChanged: [], lighting: [], name: null };
}

function singleSectionPlan(plan: BoardPlan, section: Section, profile: number | null): BoardPlan {
  const empty: BoardPlan = { mode: null, macros: [], profiles: [], settings: {}, left: [] };
  if (section === 'macros') return { ...empty, macros: plan.macros };
  if (section === 'settings') return { ...empty, settings: { ...plan.settings } };
  if (profile === null) return empty;
  const src = plan.profiles.find((p) => p.index === profile);
  if (!src) return empty;
  const sub = emptyProfilePlan(profile);
  if (section === 'keymap') {
    sub.keymap = src.keymap;
    sub.factory = src.factory;
  } else if (section === 'advanced') {
    sub.advanced = src.advanced;
    sub.travel = src.travel;
    sub.travelChanged = src.travelChanged;
  } else if (section === 'lighting') {
    sub.lighting = src.lighting;
  } else if (section === 'name') {
    sub.name = src.name;
  }
  return { ...empty, profiles: [sub] };
}

function sameDiffSlot(a: Difference, b: Difference): boolean {
  return a.section === b.section
    && a.profile === b.profile
    && a.kind === b.kind
    && a.id === b.id
    && a.layer === b.layer
    && a.area === b.area
    && a.page === b.page;
}

function subtractCannot(diffs: readonly Difference[], cannot: readonly Difference[]): Difference[] {
  return diffs.filter((d) => !cannot.some((c) => sameDiffSlot(d, c)));
}

function writeLedPage(t: Ae64Transport, area: number, page: number, leds: readonly LedRecord[]): Promise<void> {
  if (t instanceof BaseTransport) return t.writeLedPage(area, page, leds);
  const maybe = t as unknown as { writeLedPage?: (a: number, p: number, l: readonly LedRecord[]) => Promise<void> };
  if (typeof maybe.writeLedPage === 'function') return maybe.writeLedPage(area, page, leds);
  return Promise.reject(new Error('transport does not support writeLedPage'));
}

// ------------------------------------------------------------------ Primitive section readers

async function readKeymapLayers(t: Ae64Transport, ctx: BoardContext): Promise<Record<number, Record<number, number>>> {
  const keymap: Record<number, Record<number, number>> = { 0: {}, 1: {}, 2: {}, 3: {} };
  for (let layer = 0; layer < LAYER_COUNT; layer++) {
    for (const row of FIRMWARE_ROWS) {
      const codes = await t.getKeymapRow(layer, row);
      for (const k of ctx.keys) {
        if (k.row === row) keymap[layer][k.id] = codes[k.col] ?? 0;
      }
    }
  }
  return keymap;
}

async function readTravelAll(t: Ae64Transport, ctx: BoardContext): Promise<Record<number, Performance>> {
  const travel: Record<number, Performance> = {};
  for (const k of ctx.keys) travel[k.id] = await t.getPerformance(k);
  return travel;
}

async function readAdvancedAll(t: Ae64Transport, ctx: BoardContext): Promise<Record<number, AdvancedRecord>> {
  const advanced: Record<number, AdvancedRecord> = {};
  for (const k of ctx.keys) advanced[k.id] = await t.getAdvanced(k);
  return advanced;
}

async function readLightingAreasState(t: Ae64Transport): Promise<AreaState[]> {
  const lighting: AreaState[] = [];
  for (const area of [0, 1]) {
    lighting.push({
      area,
      base: await t.getLightingBase(area),
      palette: await t.getPalette(area),
      leds: await t.readLedMatrix(area),
    });
  }
  return lighting;
}

async function readMacrosAll(t: Ae64Transport): Promise<MacroState[]> {
  const macros: MacroState[] = [];
  for (let slot = 0; slot < MACRO_SLOTS; slot++) {
    const meta = await t.getMacroMeta(slot);
    if (meta.valid && meta.actionCount > MACRO_MAX_ACTIONS) {
      throw new Error(`macro ${slot} actionCount ${meta.actionCount} exceeds ${MACRO_MAX_ACTIONS}`);
    }
    const actions = meta.valid && meta.actionCount > 0 ? await t.readMacroActions(slot, meta.actionCount) : [];
    macros.push({ meta, actions });
  }
  return macros;
}

/**
 * Reads one whole section of the profile currently active on `t` (never only the written records).
 * Throws on transport errors so callers can classify timeouts, refusals and disconnects.
 */
export async function readSection(
  t: Ae64Transport,
  section: Section,
  profile: number | null,
  ctx: BoardContext,
): Promise<SectionData> {
  switch (section) {
    case 'macros':
      return { section: 'macros', profile: null, macros: await readMacrosAll(t) };
    case 'settings':
      return {
        section: 'settings',
        profile: null,
        rgbSleep: await t.getRgbSleep(),
        shakeOptimization: await t.getShakeOptimization(),
      };
    case 'keymap':
      if (profile === null) {
        return { section: 'keymap', profile: null, systemMode: await t.getSystemMode() };
      }
      return { section: 'keymap', profile, keymap: await readKeymapLayers(t, ctx) };
    case 'advanced': {
      if (profile === null) throw new RangeError('advanced section requires a profile index');
      const advanced = await readAdvancedAll(t, ctx);
      const travel = await readTravelAll(t, ctx);
      return { section: 'advanced', profile, advanced, travel };
    }
    case 'lighting':
      if (profile === null) throw new RangeError('lighting section requires a profile index');
      return { section: 'lighting', profile, lighting: await readLightingAreasState(t) };
    case 'name':
      if (profile === null) throw new RangeError('name section requires a profile index');
      return { section: 'name', profile, name: await t.getProfileName(profile) };
  }
}

// ------------------------------------------------------------------ Home / mode recovery helpers

interface HomeReturn {
  ok: boolean;
  lost: boolean;
  active: number | null;
  error?: string;
}

/** Switches back to `home` and confirms with `getActiveProfile`; one more try if it fails. Never throws. */
async function returnToHome(t: Ae64Transport, home: number): Promise<HomeReturn> {
  if (!t.connected) return { ok: false, lost: true, active: null };
  if (!isSlot(home)) return { ok: false, lost: false, active: null, error: `invalid home profile ${home}` };

  let active: number | null = null;
  let lastError: string | undefined;
  let sawActiveOnLastAttempt = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!t.connected) return { ok: false, lost: true, active: null, ...(lastError ? { error: lastError } : {}) };
    sawActiveOnLastAttempt = false;
    try {
      await t.setActiveProfile(home);
      const got = await t.getActiveProfile();
      active = got;
      sawActiveOnLastAttempt = true;
      if (got === home) return { ok: true, lost: false, active: got };
    } catch (err) {
      lastError = errorText(err);
      if (!t.connected) return { ok: false, lost: true, active: null, error: lastError };
    }
  }

  if (!sawActiveOnLastAttempt && t.connected) {
    try {
      active = await t.getActiveProfile();
    } catch {
      if (!t.connected) return { ok: false, lost: true, active: null, ...(lastError ? { error: lastError } : {}) };
      active = null;
    }
  }
  return { ok: false, lost: !t.connected, active, ...(lastError ? { error: lastError } : {}) };
}

/** Sets system mode to `target` and confirms with `getSystemMode` (two tries). Calls `modeForget`/`modeNote`. */
async function ensureSystemMode(
  t: Ae64Transport,
  target: number,
  hooks?: RunHooks,
): Promise<{ ok: boolean; lost: boolean; error?: string }> {
  if (!t.connected) return { ok: false, lost: true };
  if (!isMode(target)) return { ok: false, lost: false, error: `invalid system mode ${target}` };

  let lastError: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!t.connected) return { ok: false, lost: true, ...(lastError ? { error: lastError } : {}) };
    try {
      hooks?.modeForget?.();
      await t.setSystemMode(target);
      const got = await t.getSystemMode();
      if (got === target) {
        hooks?.modeNote?.(got);
        return { ok: true, lost: false };
      }
    } catch (err) {
      lastError = errorText(err);
      if (!t.connected) return { ok: false, lost: true, error: lastError };
    }
  }
  return { ok: false, lost: !t.connected, ...(lastError ? { error: lastError } : {}) };
}

// ------------------------------------------------------------------ A1: readBoard & readKeymaps

/**
 * Reads all four profiles, macros (null when slots cannot be read while connected), device settings
 * and BoardContext facts. Always switches back to `home` while connected (with one retry). Never throws.
 */
export async function readBoard(t: Ae64Transport, hooks: ReadHooks = {}): Promise<ReadOutcome> {
  if (!t.connected) return { ok: false, why: 'lost', home: null, active: null };

  let home: number | null = null;
  let failWhy: ReadFailReason | null = null;
  let failError: string | undefined;
  let board: LiveBoard | null = null;
  let ctx: BoardContext | null = null;

  try {
    // 1. home, mode, facts for BoardContext
    const startProfile = await t.getActiveProfile();
    if (!isSlot(startProfile)) {
      return { ok: false, why: 'error', error: `active profile ${startProfile} out of range`, home: null, active: null };
    }
    home = startProfile;
    const mode = await t.getSystemMode();
    hooks.modeNote?.(mode);

    const info = await t.getDeviceInfo();
    const version = await t.getProtocolVersion();
    const areasInfo = await t.getLightingAreas();
    const rtPrecision = await t.getRtPrecision();
    const macroSpace = await t.getMacroSpace();

    ctx = {
      boardIdHex: info.boardIdHex,
      keys: PHYSICAL_KEYS,
      firmware: info.firmware,
      intervalRt: supportsIntervalRt(version),
      rtPrecision,
      areas: [
        { modes: areasInfo.areas[0]?.modes ?? 0, leds: t.ledCount(0) },
        { modes: areasInfo.areas[1]?.modes ?? 0, leds: t.ledCount(1) },
      ],
      macroSpace,
    };

    // 2. For profile 0..3
    const profiles: LiveProfile[] = [];
    for (let p = 0; p < PROFILE_SLOTS; p++) {
      await t.setActiveProfile(p);
      if ((await t.getActiveProfile()) !== p) {
        failWhy = 'profileMoved';
        break;
      }
      hooks.progress?.({ section: 'name', profile: p });
      const name = await t.getProfileName(p);

      hooks.progress?.({ section: 'keymap', profile: p });
      const keymap = await readKeymapLayers(t, ctx);
      if ((await t.getActiveProfile()) !== p) {
        failWhy = 'profileMoved';
        break;
      }

      hooks.progress?.({ section: 'advanced', profile: p });
      const travel = await readTravelAll(t, ctx);
      if ((await t.getActiveProfile()) !== p) {
        failWhy = 'profileMoved';
        break;
      }

      hooks.progress?.({ section: 'lighting', profile: p });
      const lighting = await readLightingAreasState(t);
      if ((await t.getActiveProfile()) !== p) {
        failWhy = 'profileMoved';
        break;
      }

      const advanced = await readAdvancedAll(t, ctx);

      const gotMode = await t.getSystemMode();
      if (gotMode !== mode) {
        failWhy = 'modeMoved';
        break;
      }
      hooks.modeNote?.(gotMode);

      if ((await t.getActiveProfile()) !== p) {
        failWhy = 'profileMoved';
        break;
      }

      profiles.push({ index: p, name, keymap, travel, advanced, lighting });
    }

    // 3. Macros (retry once from slot 0 before null when connected), device settings
    if (failWhy === null) {
      hooks.progress?.({ section: 'macros', profile: null });
      let macros: MacroState[] | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          macros = await readMacrosAll(t);
          break;
        } catch (err) {
          if (!t.connected) throw err;
          macros = null;
        }
      }

      hooks.progress?.({ section: 'settings', profile: null });
      const rgbSleep = await t.getRgbSleep();
      const shakeOptimization = await t.getShakeOptimization();

      const endMode = await t.getSystemMode();
      if (endMode !== mode) {
        failWhy = 'modeMoved';
      } else {
        hooks.modeNote?.(endMode);
        board = {
          boardIdHex: info.boardIdHex,
          settings: { systemMode: mode, rgbSleep, shakeOptimization },
          macros,
          profiles,
        };
      }
    }
  } catch (err) {
    failError = errorText(err);
    failWhy = t.connected ? 'error' : 'lost';
  }

  // 4. Always switch back to home while connected
  if (!t.connected || failWhy === 'lost') {
    return { ok: false, why: 'lost', ...(failError ? { error: failError } : {}), home, active: null };
  }
  if (home === null) {
    return { ok: false, why: failWhy ?? 'error', ...(failError ? { error: failError } : {}), home: null, active: null };
  }

  const back = await returnToHome(t, home);
  if (back.lost) {
    return { ok: false, why: 'lost', ...(failError ?? back.error ? { error: failError ?? back.error } : {}), home, active: null };
  }
  if (failWhy !== null) {
    return { ok: false, why: failWhy, ...(failError ? { error: failError } : {}), home, active: back.active };
  }
  if (!back.ok || board === null || ctx === null) {
    const why: ReadFailReason = back.error ? 'error' : 'profileMoved';
    return { ok: false, why, ...(back.error ? { error: back.error } : {}), home, active: back.active };
  }
  return { ok: true, board, ctx, home };
}

/**
 * Reads the four keymaps only (after a system-mode switch), with the same profile/mode checks
 * and guaranteed return to `home` as `readBoard`. Never throws.
 */
export async function readKeymaps(t: Ae64Transport, opts: ReadKeymapsOptions): Promise<ReadKeymapsOutcome> {
  if (!t.connected) return { ok: false, why: 'lost', home: opts.home ?? null, active: null };
  const hooks = opts.hooks ?? {};

  let home: number | null = opts.home !== undefined ? opts.home : null;
  let mode: number | null = opts.mode !== undefined ? opts.mode : null;
  let failWhy: ReadFailReason | null = null;
  let failError: string | undefined;
  const keymaps: Record<number, Record<number, number>>[] = [];

  try {
    const startProfile = await t.getActiveProfile();
    if (home !== null) {
      if (startProfile !== home) failWhy = 'profileMoved';
    } else if (!isSlot(startProfile)) {
      return { ok: false, why: 'error', error: `active profile ${startProfile} out of range`, home: null, active: null };
    } else {
      home = startProfile;
    }

    if (failWhy === null) {
      const startMode = await t.getSystemMode();
      if (mode !== null && startMode !== mode) {
        failWhy = 'modeMoved';
      } else {
        mode = startMode;
        hooks.modeNote?.(mode);
      }
    }

    if (failWhy === null) {
      for (let p = 0; p < PROFILE_SLOTS; p++) {
        await t.setActiveProfile(p);
        if ((await t.getActiveProfile()) !== p) {
          failWhy = 'profileMoved';
          break;
        }
        hooks.progress?.({ section: 'keymap', profile: p });
        const km = await readKeymapLayers(t, opts.ctx);

        const gotMode = await t.getSystemMode();
        if (gotMode !== mode) {
          failWhy = 'modeMoved';
          break;
        }
        hooks.modeNote?.(gotMode);

        if ((await t.getActiveProfile()) !== p) {
          failWhy = 'profileMoved';
          break;
        }
        keymaps.push(km);
      }
    }
  } catch (err) {
    failError = errorText(err);
    failWhy = t.connected ? 'error' : 'lost';
  }

  if (!t.connected || failWhy === 'lost') {
    return { ok: false, why: 'lost', ...(failError ? { error: failError } : {}), home, active: null };
  }
  if (home === null) {
    return { ok: false, why: failWhy ?? 'error', ...(failError ? { error: failError } : {}), home: null, active: null };
  }

  const back = await returnToHome(t, home);
  if (back.lost) {
    return { ok: false, why: 'lost', ...(failError ?? back.error ? { error: failError ?? back.error } : {}), home, active: null };
  }
  if (failWhy !== null) {
    return { ok: false, why: failWhy, ...(failError ? { error: failError } : {}), home, active: back.active };
  }
  if (!back.ok || mode === null) {
    const why: ReadFailReason = back.error ? 'error' : 'profileMoved';
    return { ok: false, why, ...(back.error ? { error: back.error } : {}), home, active: back.active };
  }
  return { ok: true, keymaps, home, mode };
}

// ------------------------------------------------------------------ A2: Section writer & put-back

interface WriteSectionResult {
  ok: boolean;
  refused?: string;
  wroteAdvanced: boolean;
  wroteTravel: boolean;
}

/**
 * Shared writer for both forward writes and put-back writes.
 * Calls `onFirstWrite` right before sending the first write frame of the section.
 */
async function writeSection(
  t: Ae64Transport,
  section: Section,
  profile: number | null,
  plan: BoardPlan,
  refBoard: LiveBoard,
  ctx: BoardContext,
  onFirstWrite?: () => void,
): Promise<WriteSectionResult> {
  let firstSignalled = false;
  const markWrite = () => {
    if (!firstSignalled) {
      firstSignalled = true;
      onFirstWrite?.();
    }
  };

  if (section === 'macros') {
    for (const op of plan.macros) {
      markWrite();
      await t.setMacroMeta(op.meta);
      if (op.actions.length > 0) await t.writeMacroActions(op.id, op.actions);
    }
    return { ok: true, wroteAdvanced: false, wroteTravel: false };
  }

  if (section === 'settings') {
    if (plan.settings.rgbSleep !== undefined) {
      markWrite();
      await t.setRgbSleep(plan.settings.rgbSleep);
    }
    if (plan.settings.shakeOptimization !== undefined) {
      markWrite();
      await t.setShakeOptimization(plan.settings.shakeOptimization);
    }
    return { ok: true, wroteAdvanced: false, wroteTravel: false };
  }

  if (profile === null) return { ok: true, wroteAdvanced: false, wroteTravel: false };
  const p = plan.profiles.find((x) => x.index === profile);
  if (!p) return { ok: true, wroteAdvanced: false, wroteTravel: false };

  if (section === 'keymap') {
    for (const k of p.keymap) {
      markWrite();
      await t.setKeycode(ctx.keys[k.id], k.code, k.layer);
    }
    return { ok: true, wroteAdvanced: false, wroteTravel: false };
  }

  if (section === 'advanced') {
    let wroteAdvanced = false;
    let wroteTravel = false;
    for (const op of p.advanced) {
      markWrite();
      wroteAdvanced = true;
      if (op.type === 'clear') {
        await t.clearAdvanced(ctx.keys[op.id]);
      } else {
        const a = op.assignment;
        if (a.type === 'DKS') {
          await t.setDks({ pos: ctx.keys[a.keys[0]], keycodes: [...a.keycodes], travels: [...a.travels], dbs: [...a.dbs] });
        } else if (a.type === 'MPT') {
          await t.setMpt({ pos: ctx.keys[a.keys[0]], keycodes: [...a.keycodes], depths: [...a.depths] });
        } else if (a.type === 'SOCD') {
          await t.setSocdPair({ first: ctx.keys[a.keys[0]], second: ctx.keys[a.keys[1]], keycodes: [...a.keycodes], delay: a.delay, mode: a.mode });
        } else {
          await t.setRappySnappyPair({ first: ctx.keys[a.keys[0]], second: ctx.keys[a.keys[1]], keycodes: [...a.keycodes], delay: a.delay });
        }
      }
    }

    const travelIds = Object.keys(p.travel).map(Number).sort((a, b) => a - b);
    if (travelIds.length > 0) {
      const fresh: Record<number, Performance> = {};
      for (const id of travelIds) fresh[id] = await t.getPerformance(ctx.keys[id]);
      const refProf = findProfile(refBoard, profile);
      const tw = travelWrites(p.travel, fresh, ctx, refProf ? refProf.travel : {});
      if (!tw.ok) {
        return {
          ok: false,
          refused: tw.refusals.map((r) => r.code).join(', '),
          wroteAdvanced,
          wroteTravel,
        };
      }
      for (const w of tw.writes) {
        markWrite();
        wroteTravel = true;
        await t.setPerformance(ctx.keys[w.id], w.next);
      }
    }
    return { ok: true, wroteAdvanced, wroteTravel };
  }

  if (section === 'lighting') {
    for (const op of p.lighting) {
      markWrite();
      if (op.type === 'base') await t.setLightingBase(op.base);
      else if (op.type === 'palette') await t.setPalette(op.area, op.palette);
      else await writeLedPage(t, op.area, op.page, op.leds);
    }
    return { ok: true, wroteAdvanced: false, wroteTravel: false };
  }

  if (section === 'name' && p.name !== null) {
    markWrite();
    await t.setProfileName(profile, p.name);
  }
  return { ok: true, wroteAdvanced: false, wroteTravel: false };
}

function sectionCommitGroups(
  section: Section,
  wroteAdvanced: boolean,
  wroteTravel: boolean,
): SaveGroup[] {
  switch (section) {
    case 'macros': return [SAVE_GROUP.MACRO];
    case 'keymap': return [SAVE_GROUP.LAYOUT];
    case 'lighting': return [SAVE_GROUP.LIGHTING];
    case 'advanced': {
      const groups: SaveGroup[] = [];
      if (wroteAdvanced) groups.push(SAVE_GROUP.ADVANCED);
      if (wroteAdvanced || wroteTravel) groups.push(SAVE_GROUP.PERFORMANCE);
      return groups;
    }
    case 'name':
    case 'settings':
      return [];
  }
}

function mergeCommitGroups(base: readonly SaveGroup[], extra: readonly SaveGroup[]): SaveGroup[] {
  const out = [...base];
  for (const g of extra) {
    if (!out.includes(g)) out.push(g);
  }
  // Ensure ADVANCED always precedes PERFORMANCE if both are present.
  const advIdx = out.indexOf(SAVE_GROUP.ADVANCED);
  const perfIdx = out.indexOf(SAVE_GROUP.PERFORMANCE);
  if (advIdx > perfIdx && perfIdx >= 0) {
    out[perfIdx] = SAVE_GROUP.ADVANCED;
    out[advIdx] = SAVE_GROUP.PERFORMANCE;
  }
  return out;
}

interface PutBackResult {
  ok: boolean;
  lost: boolean;
  cannot: Difference[];
  readData?: SectionData;
}

/**
 * Puts one section (for `targetProfile`, or global when null) back to `targetBoard`, with two tries.
 * Always commits the section's save group(s) even when the re-read already equals `targetBoard`.
 * Checks active profile and system mode after reading and right before the first write (S2b).
 */
async function putBackTarget(
  t: Ae64Transport,
  section: Section,
  targetProfile: number | null,
  targetBoard: LiveBoard,
  ctx: BoardContext,
  expectedMode: number,
  baseCommitGroups: readonly SaveGroup[],
  hooks?: RunHooks,
  onModeSuspect?: (seenMode?: number) => void,
): Promise<PutBackResult> {
  let lastCannot: Difference[] = [];
  let lastReadData: SectionData | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!t.connected) return { ok: false, lost: true, cannot: lastCannot, readData: lastReadData };
    try {
      if (targetProfile !== null) {
        await t.setActiveProfile(targetProfile);
        if ((await t.getActiveProfile()) !== targetProfile) continue;
      }

      const gotMode = await t.getSystemMode();
      if (gotMode !== expectedMode) {
        onModeSuspect?.(gotMode);
        const modeRes = await ensureSystemMode(t, expectedMode, hooks);
        if (modeRes.lost) return { ok: false, lost: true, cannot: lastCannot, readData: lastReadData };
        if (!modeRes.ok) continue;
      } else {
        hooks?.modeNote?.(gotMode);
      }

      let nowBoard: LiveBoard;
      try {
        const readNow = await readSection(t, section, targetProfile, ctx);
        lastReadData = readNow;
        nowBoard = applySectionToBoard(targetBoard, readNow);
      } catch (err) {
        if (!t.connected) return { ok: false, lost: true, cannot: lastCannot, readData: lastReadData };
        // F1: if macros are unreadable while connected, let planPutBack rewrite all 16 slots from targetBoard.
        if (section === 'macros' && (attempt === 1 || !(err instanceof TransportTimeoutError))) {
          nowBoard = { ...cloneLiveBoard(targetBoard), macros: null };
        } else {
          continue;
        }
      }

      const { plan: pbPlan, cannot } = planPutBack(section, targetProfile, targetBoard, nowBoard, ctx);
      lastCannot = cannot;

      // S2b: confirm profile and mode after reading and right before the first write.
      if (targetProfile !== null) {
        if ((await t.getActiveProfile()) !== targetProfile) continue;
      }
      const modeBeforeWrite = await t.getSystemMode();
      if (modeBeforeWrite !== expectedMode) {
        onModeSuspect?.(modeBeforeWrite);
        continue;
      }
      hooks?.modeNote?.(modeBeforeWrite);

      const writeRes = await writeSection(t, section, targetProfile, pbPlan, targetBoard, ctx);
      if (!writeRes.ok) {
        if (!t.connected) return { ok: false, lost: true, cannot, readData: lastReadData };
        continue;
      }

      const verifyData = await readSection(t, section, targetProfile, ctx);
      lastReadData = verifyData;
      const gotBoard = applySectionToBoard(targetBoard, verifyData);
      const diffs = diffSection(section, targetProfile, targetBoard, gotBoard, ctx);
      if (subtractCannot(diffs, cannot).length > 0) {
        if (section === 'keymap' && targetProfile !== null && verifyData.section === 'keymap' && verifyData.profile === targetProfile) {
          const plannedKeys = pbPlan.profiles[0]?.keymap ?? [];
          if (plannedKeys.some((k) => verifyData.keymap[k.layer]?.[k.id] === k.was)) {
            onModeSuspect?.();
          }
        }
        const mAfterVerify = await t.getSystemMode();
        if (mAfterVerify !== expectedMode) onModeSuspect?.(mAfterVerify);
        continue;
      }

      if (targetProfile !== null) {
        if ((await t.getActiveProfile()) !== targetProfile) continue;
      }
      const modeBeforeCommit = await t.getSystemMode();
      if (modeBeforeCommit !== expectedMode) {
        onModeSuspect?.(modeBeforeCommit);
        continue;
      }
      hooks?.modeNote?.(modeBeforeCommit);

      const pbGroups = sectionCommitGroups(section, writeRes.wroteAdvanced, writeRes.wroteTravel);
      const groups = mergeCommitGroups(baseCommitGroups, pbGroups);
      for (const g of groups) await t.commit(g);

      if (targetProfile !== null) {
        if ((await t.getActiveProfile()) !== targetProfile) continue;
      }
      const modeAfterCommit = await t.getSystemMode();
      if (modeAfterCommit !== expectedMode) {
        onModeSuspect?.(modeAfterCommit);
        continue;
      }
      hooks?.modeNote?.(modeAfterCommit);

      return { ok: true, lost: false, cannot, readData: verifyData };
    } catch {
      if (!t.connected) return { ok: false, lost: true, cannot: lastCannot, readData: lastReadData };
      if (onModeSuspect) {
        try {
          const mErr = await t.getSystemMode();
          if (mErr !== expectedMode) onModeSuspect(mErr);
        } catch {
          if (!t.connected) return { ok: false, lost: true, cannot: lastCannot, readData: lastReadData };
        }
      }
    }
  }

  return { ok: false, lost: !t.connected, cannot: lastCannot, readData: lastReadData };
}

/**
 * Sweep (A2): inspects another profile `targetProfile` for `section` against `targetBoard`.
 * Equal: sends no data write and no commit frame. Different: puts back like `p` via `putBackTarget`.
 * Board-wide unwritable sensor differences already reported in `knownCannotSensors` are ignored when
 * the profile has no per-profile difference of its own.
 */
async function sweepOtherProfile(
  t: Ae64Transport,
  section: Section,
  targetProfile: number,
  targetBoard: LiveBoard,
  ctx: BoardContext,
  expectedMode: number,
  baseCommitGroups: readonly SaveGroup[],
  knownCannotSensors: ReadonlySet<number>,
  hooks?: RunHooks,
  onModeSuspect?: (seenMode?: number) => void,
): Promise<PutBackResult> {
  let lastReadData: SectionData | undefined;
  let dirty = false;
  let readOk = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!t.connected) return { ok: false, lost: true, cannot: [], readData: lastReadData };
    try {
      await t.setActiveProfile(targetProfile);
      if ((await t.getActiveProfile()) !== targetProfile) continue;

      const gotMode = await t.getSystemMode();
      if (gotMode !== expectedMode) {
        onModeSuspect?.(gotMode);
        const modeRes = await ensureSystemMode(t, expectedMode, hooks);
        if (modeRes.lost) return { ok: false, lost: true, cannot: [], readData: lastReadData };
        if (!modeRes.ok) continue;
      } else {
        hooks?.modeNote?.(gotMode);
      }

      const readNow = await readSection(t, section, targetProfile, ctx);
      if ((await t.getActiveProfile()) !== targetProfile) continue;
      const modeAfter = await t.getSystemMode();
      if (modeAfter !== expectedMode) {
        onModeSuspect?.(modeAfter);
        continue;
      }
      hooks?.modeNote?.(modeAfter);

      lastReadData = readNow;
      const nowBoard = applySectionToBoard(targetBoard, readNow);
      const diffs = diffSection(section, targetProfile, targetBoard, nowBoard, ctx);
      if (diffs.length === 0) {
        dirty = false;
      } else if (
        section === 'advanced'
        && diffs.every((d) => d.kind === 'sensor' && d.id !== undefined && knownCannotSensors.has(d.id))
      ) {
        const pbProf = planPutBack(section, targetProfile, targetBoard, nowBoard, ctx).plan.profiles.find((p) => p.index === targetProfile);
        dirty = pbProf !== undefined && (pbProf.advanced.length > 0 || Object.keys(pbProf.travel).length > 0);
      } else {
        dirty = true;
      }
      readOk = true;
      break;
    } catch {
      if (!t.connected) return { ok: false, lost: true, cannot: [], readData: lastReadData };
    }
  }

  if (!readOk) {
    return { ok: false, lost: !t.connected, cannot: [], readData: lastReadData };
  }
  if (!dirty) {
    return { ok: true, lost: false, cannot: [], readData: lastReadData };
  }
  return putBackTarget(t, section, targetProfile, targetBoard, ctx, expectedMode, baseCommitGroups, hooks, onModeSuspect);
}

// ------------------------------------------------------------------ A2: runPlan

interface WorkItem {
  at: At;
  plan: BoardPlan;
  commitGroups: SaveGroup[];
}

function collectWork(plan: BoardPlan): WorkItem[] {
  const items: WorkItem[] = [];
  if (plan.macros.length > 0) {
    items.push({
      at: { section: 'macros', profile: null },
      plan: singleSectionPlan(plan, 'macros', null),
      commitGroups: [SAVE_GROUP.MACRO],
    });
  }
  for (const p of plan.profiles) {
    if (p.keymap.length > 0) {
      items.push({
        at: { section: 'keymap', profile: p.index },
        plan: singleSectionPlan(plan, 'keymap', p.index),
        commitGroups: [SAVE_GROUP.LAYOUT],
      });
    }
    const hasAdv = p.advanced.length > 0;
    const hasTrv = Object.keys(p.travel).length > 0;
    if (hasAdv || hasTrv) {
      items.push({
        at: { section: 'advanced', profile: p.index },
        plan: singleSectionPlan(plan, 'advanced', p.index),
        commitGroups: sectionCommitGroups('advanced', hasAdv, hasTrv),
      });
    }
    if (p.lighting.length > 0) {
      items.push({
        at: { section: 'lighting', profile: p.index },
        plan: singleSectionPlan(plan, 'lighting', p.index),
        commitGroups: [SAVE_GROUP.LIGHTING],
      });
    }
    if (p.name !== null) {
      items.push({
        at: { section: 'name', profile: p.index },
        plan: singleSectionPlan(plan, 'name', p.index),
        commitGroups: [],
      });
    }
  }
  if (plan.settings.rgbSleep !== undefined || plan.settings.shakeOptimization !== undefined) {
    items.push({
      at: { section: 'settings', profile: null },
      plan: singleSectionPlan(plan, 'settings', null),
      commitGroups: [],
    });
  }
  return items;
}

function addSensorKeys(target: Set<number>, diffs: readonly Difference[]): void {
  for (const d of diffs) {
    if (d.kind === 'sensor' && d.id !== undefined) target.add(d.id);
  }
}

async function checkProfileAndMode(
  t: Ae64Transport,
  expectedProfile: number,
  expectedMode: number,
  hooks?: RunHooks,
): Promise<{ ok: true } | { ok: false; why: 'profileMoved' | 'modeMoved'; foundProfile: number | null; foundMode: number | null }> {
  const gotP = await t.getActiveProfile();
  const gotM = await t.getSystemMode();
  if (gotM === expectedMode) hooks?.modeNote?.(gotM);
  if (gotP !== expectedProfile) {
    return { ok: false, why: 'profileMoved', foundProfile: gotP, foundMode: gotM !== expectedMode ? gotM : null };
  }
  if (gotM !== expectedMode) {
    return { ok: false, why: 'modeMoved', foundProfile: null, foundMode: gotM };
  }
  return { ok: true };
}

function buildOtherBankBoard(
  base: LiveBoard,
  otherKeymaps: readonly Record<number, Record<number, number>>[],
): LiveBoard {
  const out = cloneLiveBoard(base);
  for (const p of out.profiles) {
    const km = otherKeymaps[p.index];
    if (!km) continue;
    const copy: Record<number, Record<number, number>> = {};
    for (const [l, m] of Object.entries(km)) copy[Number(l)] = { ...m };
    p.keymap = copy;
  }
  return out;
}

/**
 * Executes a validated `BoardPlan` against `t` section by section with pre/post profile & mode checks,
 * full-section read-back verification, per-section commits, and automatic put-back on failure.
 * Never throws; always returns a `RunOutcome`.
 */
export async function runPlan(t: Ae64Transport, opts: RunPlanOptions): Promise<RunOutcome> {
  const { plan, before, ctx, home, mode, hooks } = opts;
  const done: At[] = [];
  let current = cloneLiveBoard(before);
  const work = collectWork(plan);

  if (work.length === 0) {
    if (!t.connected) {
      return { end: 'lost', done, cannot: [], sensorKeys: [], otherBank: false, wroteData: false, current, active: null };
    }
    return { end: 'done', done, cannot: [], sensorKeys: [], otherBank: false, wroteData: false, current, active: home };
  }

  if (!t.connected) {
    return { end: 'lost', done, at: work[0].at, cannot: [], sensorKeys: [], otherBank: false, wroteData: false, current, active: null };
  }

  let expectedActive = home;
  let stopAt: At | undefined;
  let stopWhy: RunWhy | undefined;
  let stopError: string | undefined;
  let stopBack: boolean | undefined;
  let lost = false;
  const allCannot: Difference[] = [];
  const sensorKeySet = new Set<number>();
  let otherBank = false;
  let anyDataWrite = false;
  // S2/S2b: one flag per run — set if mode is ever seen different, or an own keymap write reads back as its old code,
  // at any moment after the first write of a keymap section (put-back included).
  let keymapModeSuspect = false;
  let suspectOtherMode: number | null = null;
  const noteKeymapModeSuspect = (seen?: number): void => {
    keymapModeSuspect = true;
    if (seen !== undefined && isMode(seen) && seen !== mode) suspectOtherMode = seen;
  };

  try {
    for (const item of work) {
      const { section, profile } = item.at;
      hooks?.progress?.(item.at);

      let wrote = false;
      let secFailWhy: RunWhy | null = null;
      let secFailError: string | undefined;
      let travelRefused = false;
      let foundProfile: number | null = null;
      let foundMode: number | null = null;
      let usedCommitGroups = item.commitGroups;

      try {
        // 1. Select profile when needed (checking current profile first so an external switch before this section is caught),
        //    confirm active profile and system mode.
        const targetActive = profile ?? expectedActive;
        if (profile !== null && expectedActive !== profile) {
          const curBeforeSwitch = await t.getActiveProfile();
          if (curBeforeSwitch !== expectedActive) {
            secFailWhy = 'profileMoved';
            foundProfile = curBeforeSwitch;
          } else {
            await t.setActiveProfile(profile);
            expectedActive = profile;
            const curAfterSwitch = await t.getActiveProfile();
            if (curAfterSwitch !== profile) {
              secFailWhy = 'profileMoved';
              foundProfile = curAfterSwitch;
            }
          }
        } else {
          const curActive = await t.getActiveProfile();
          if (curActive !== targetActive) {
            secFailWhy = 'profileMoved';
            foundProfile = curActive;
          }
        }

        if (secFailWhy === null) {
          const curMode = await t.getSystemMode();
          if (curMode !== mode) {
            secFailWhy = 'modeMoved';
            foundMode = curMode;
          } else {
            hooks?.modeNote?.(curMode);
          }
        }

        // 2. Write the section's records
        let writeRes: WriteSectionResult = { ok: true, wroteAdvanced: false, wroteTravel: false };
        if (secFailWhy === null) {
          writeRes = await writeSection(t, section, profile, item.plan, before, ctx, () => {
            wrote = true;
            anyDataWrite = true;
          });
          if (!writeRes.ok) {
            secFailWhy = 'refused';
            secFailError = writeRes.refused;
            travelRefused = true;
          }
        }

        // 3. Full-section read-back & compare against expectedAfter(before, <this section>, ctx, before)
        let readBackData: SectionData | null = null;
        if (secFailWhy === null) {
          readBackData = await readSection(t, section, profile, ctx);
          const gotBoard = applySectionToBoard(current, readBackData);
          const wantBoard = expectedAfter(before, item.plan, ctx, before);
          const diffs = diffSection(section, profile, wantBoard, gotBoard, ctx);
          if (diffs.length > 0) {
            // Check whether a profile or mode switch caused the mismatch before classifying as `mismatch`.
            const chk = await checkProfileAndMode(t, targetActive, mode, hooks);
            if (!chk.ok) {
              secFailWhy = chk.why;
              foundProfile = chk.foundProfile;
              foundMode = chk.foundMode;
            } else {
              secFailWhy = 'mismatch';
              addSensorKeys(sensorKeySet, diffs);
              // S2: if a keymap write still reads back as its old code, it may have landed in the other bank.
              if (section === 'keymap' && profile !== null && readBackData.section === 'keymap' && readBackData.profile === profile) {
                const plannedKeys = item.plan.profiles[0]?.keymap ?? [];
                if (plannedKeys.some((k) => readBackData!.section === 'keymap' && readBackData!.profile === profile && readBackData!.keymap[k.layer]?.[k.id] === k.was)) {
                  noteKeymapModeSuspect();
                }
              }
            }
          }
        }

        // 4. Confirm active profile and system mode before committing
        if (secFailWhy === null) {
          const chk = await checkProfileAndMode(t, targetActive, mode, hooks);
          if (!chk.ok) {
            secFailWhy = chk.why;
            foundProfile = chk.foundProfile;
            foundMode = chk.foundMode;
          }
        }

        // 5. Commit the group(s)
        if (secFailWhy === null) {
          usedCommitGroups = sectionCommitGroups(section, writeRes.wroteAdvanced, writeRes.wroteTravel);
          for (const g of usedCommitGroups) await t.commit(g);

          // 6. Confirm active profile and system mode after committing (moved here = moved during the section)
          if (usedCommitGroups.length > 0) {
            const chk = await checkProfileAndMode(t, targetActive, mode, hooks);
            if (!chk.ok) {
              secFailWhy = chk.why;
              foundProfile = chk.foundProfile;
              foundMode = chk.foundMode;
            }
          }
        }

        // Section succeeded!
        if (secFailWhy === null && readBackData !== null) {
          current = applySectionToBoard(current, readBackData);
          done.push(item.at);
          continue;
        }
      } catch (err) {
        secFailError = errorText(err);
        if (!t.connected) {
          lost = true;
          stopAt = item.at;
          stopError = secFailError;
          break;
        }
        secFailWhy = classifyError(err);
      }

      // Failure anywhere in 1..6 while connected or disconnected
      if (!t.connected) {
        lost = true;
        stopAt = item.at;
        stopError = secFailError;
        break;
      }

      stopAt = item.at;
      stopWhy = secFailWhy ?? 'error';
      stopError = secFailError;

      // Before the first write frame of the section: nothing is put back.
      if (!wrote) {
        stopBack = true;
        break;
      }

      // If failure happened before step 4/6 (e.g. step 2 refusal/timeout or step 3 read error),
      // inspect active profile & mode once so a moved profile or mode is still cleaned up.
      const targetActive = profile ?? expectedActive;
      if (foundProfile === null || foundMode === null) {
        try {
          if (foundProfile === null) {
            const pNow = await t.getActiveProfile();
            if (pNow !== targetActive) foundProfile = pNow;
          }
          if (foundMode === null) {
            const mNow = await t.getSystemMode();
            if (mNow !== mode) foundMode = mNow;
            else hooks?.modeNote?.(mNow);
          }
        } catch {
          if (!t.connected) {
            lost = true;
            break;
          }
        }
        // A step-2 travelWrites refusal caused by an external profile/mode move reports the move as the cause.
        if (travelRefused && foundProfile !== null) {
          stopWhy = 'profileMoved';
        } else if (travelRefused && foundMode !== null) {
          stopWhy = 'modeMoved';
        }
      }

      // Put-back phase:
      // 1. If mode moved, switch back to `mode` and confirm first.
      if (section === 'keymap' && foundMode !== null) {
        noteKeymapModeSuspect(foundMode);
      }
      let allPutBackOk = true;
      let modeRestoredOk = true;
      if (foundMode !== null) {
        const modeRes = await ensureSystemMode(t, mode, hooks);
        if (modeRes.lost) {
          lost = true;
          break;
        }
        if (!modeRes.ok) {
          modeRestoredOk = false;
          allPutBackOk = false;
          if (section === 'keymap') otherBank = true;
        }
      }

      // 2. Affected profiles: for keymap/advanced/lighting: p, and foundProfile when it is not p;
      //    for macros, name and settings: once.
      const affectedProfiles: (number | null)[] =
        section === 'macros' || section === 'settings'
          ? [null]
          : section === 'name'
            ? [profile]
            : foundProfile !== null && foundProfile !== profile && isSlot(foundProfile)
              ? [profile, foundProfile]
              : [profile];

      const pbRef = cloneLiveBoard(current);
      const onSuspect = section === 'keymap' ? noteKeymapModeSuspect : undefined;
      if (modeRestoredOk) {
        for (const tp of affectedProfiles) {
          const pbRes = await putBackTarget(t, section, tp, pbRef, ctx, mode, usedCommitGroups, hooks, onSuspect);
          if (pbRes.readData) current = applySectionToBoard(current, pbRes.readData);
          allCannot.push(...pbRes.cannot);
          addSensorKeys(sensorKeySet, pbRes.cannot);
          if (pbRes.lost) {
            lost = true;
            break;
          }
          if (!pbRes.ok) allPutBackOk = false;
        }
      }
      if (lost) break;

      // 2b. Sweep (A2): for keymap, advanced and lighting, inspect every other profile against `current`.
      // Equal -> nothing written or committed; different -> put back like p; unreadable/failed -> back: false.
      if (modeRestoredOk && (section === 'keymap' || section === 'advanced' || section === 'lighting')) {
        const knownCannotSensors = new Set<number>();
        for (const d of allCannot) {
          if (d.kind === 'sensor' && d.id !== undefined) knownCannotSensors.add(d.id);
        }
        for (let sp = 0; sp < PROFILE_SLOTS; sp++) {
          if (affectedProfiles.includes(sp)) continue;
          const swRes = await sweepOtherProfile(t, section, sp, pbRef, ctx, mode, usedCommitGroups, knownCannotSensors, hooks, onSuspect);
          if (swRes.readData) current = applySectionToBoard(current, swRes.readData);
          allCannot.push(...swRes.cannot);
          addSensorKeys(sensorKeySet, swRes.cannot);
          if (swRes.lost) {
            lost = true;
            break;
          }
          if (!swRes.ok) allPutBackOk = false;
        }
      }
      if (lost) break;

      // 3. S2/S2b: if mode was seen different or a keymap write read back as its old code at any moment
      //    after the first write of a keymap section (put-back included), sweep the other bank (or report otherBank).
      if (modeRestoredOk && section === 'keymap' && keymapModeSuspect) {
        const otherMode = suspectOtherMode ?? (mode === 0 ? 1 : 0);
        if (hooks?.otherKeymaps && isMode(otherMode)) {
          const otherRef = buildOtherBankBoard(pbRef, hooks.otherKeymaps);
          const knownTwoBanks = before.profiles.some(
            (bp) => diffSection('keymap', bp.index, before, otherRef, ctx).length > 0,
          );
          const toOther = await ensureSystemMode(t, otherMode, hooks);
          if (toOther.lost) {
            lost = true;
            break;
          }
          if (!toOther.ok) {
            otherBank = true;
            allPutBackOk = false;
          } else {
            // On a 1-bank keyboard (`!knownTwoBanks`), switching to `otherMode` still reads the same single bank:
            // if an already-finished keymap profile still reads as `current` (which differs from pre-run `otherRef`),
            // there is no separate other bank to sweep — do not overwrite `done` profiles.
            // The probe could not be read under a confirmed profile and mode: nobody knows, so nothing is written and it is said.
            let banks: 'one' | 'two' | 'unknown' = 'two';
            if (!knownTwoBanks) {
              const doneKmProfile = done.find((d) => d.section === 'keymap' && d.profile !== null)?.profile ?? null;
              if (doneKmProfile !== null) {
                banks = 'unknown';
                try {
                  await t.setActiveProfile(doneKmProfile);
                  if ((await t.getActiveProfile()) === doneKmProfile && (await t.getSystemMode()) === otherMode) {
                    const probeData = await readSection(t, 'keymap', doneKmProfile, ctx);
                    if ((await t.getActiveProfile()) === doneKmProfile && (await t.getSystemMode()) === otherMode) {
                      const probeBoard = applySectionToBoard(current, probeData);
                      const matchesDone = diffSection('keymap', doneKmProfile, current, probeBoard, ctx).length === 0;
                      const differsPreRun = diffSection('keymap', doneKmProfile, otherRef, probeBoard, ctx).length > 0;
                      banks = matchesDone && differsPreRun ? 'one' : 'two';
                    }
                  }
                } catch {
                  if (!t.connected) {
                    lost = true;
                    break;
                  }
                }
              }
            }
            if (banks === 'unknown') {
              otherBank = true;
              allPutBackOk = false;
            } else if (banks === 'two') {
              let otherOk = true;
              const emptySensors = new Set<number>();
              for (let sp = 0; sp < PROFILE_SLOTS; sp++) {
                const swOb = await sweepOtherProfile(t, 'keymap', sp, otherRef, ctx, otherMode, [SAVE_GROUP.LAYOUT], emptySensors, hooks);
                allCannot.push(...swOb.cannot);
                if (swOb.lost) {
                  lost = true;
                  break;
                }
                if (!swOb.ok) otherOk = false;
              }
              if (lost) break;
              if (!otherOk) {
                otherBank = true;
                allPutBackOk = false;
              }
            }
            const backToMode = await ensureSystemMode(t, mode, hooks);
            if (backToMode.lost) {
              lost = true;
              break;
            }
            if (!backToMode.ok) allPutBackOk = false;
          }
        } else {
          otherBank = true;
        }
      }

      stopBack = allPutBackOk;
      break;
    }
  } catch (err) {
    stopError = errorText(err);
    if (!t.connected) {
      lost = true;
    } else if (stopWhy === undefined) {
      stopWhy = 'error';
      stopBack = false;
    }
  }

  const sensorKeys = [...sensorKeySet].sort((a, b) => a - b);

  // Not connected: outcome `lost`, no other frame.
  if (lost || !t.connected) {
    return {
      end: 'lost',
      done,
      ...(stopAt ? { at: stopAt } : {}),
      ...(stopError ? { error: stopError } : {}),
      cannot: allCannot,
      sensorKeys,
      otherBank,
      wroteData: anyDataWrite,
      current,
      active: null,
    };
  }

  // Always at the end while connected: setActiveProfile(home), confirm, one more try.
  const homeRes = await returnToHome(t, home);
  if (homeRes.lost || !t.connected) {
    return {
      end: 'lost',
      done,
      ...(stopAt ? { at: stopAt } : {}),
      ...(stopError ?? homeRes.error ? { error: stopError ?? homeRes.error } : {}),
      ...(stopBack !== undefined ? { back: stopBack } : {}),
      cannot: allCannot,
      sensorKeys,
      otherBank,
      wroteData: anyDataWrite,
      current,
      active: null,
    };
  }
  if (stopAt !== undefined || stopWhy !== undefined) {
    return {
      end: 'stopped',
      done,
      ...(stopAt ? { at: stopAt } : {}),
      ...(stopWhy ? { why: stopWhy } : {}),
      ...(stopError ? { error: stopError } : {}),
      ...(stopBack !== undefined ? { back: stopBack } : {}),
      cannot: allCannot,
      sensorKeys,
      otherBank,
      wroteData: anyDataWrite,
      current,
      active: homeRes.active,
    };
  }

  return {
    end: 'done',
    done,
    cannot: allCannot,
    sensorKeys,
    otherBank,
    wroteData: anyDataWrite,
    current,
    active: homeRes.active,
  };
}
