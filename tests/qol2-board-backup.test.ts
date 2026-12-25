import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  FIRMWARE_ROWS, LAYER_COUNT, LED_RECORDS_PER_PACKET, MACRO_ACTIONS_PER_PAGE, MACRO_SLOTS, PHYSICAL_KEYS, createMockTransport,
} from '../src/protocol';
import {
  decodeAdvanced, decodeColors, decodeLightingBase, decodeMacroMeta, decodeMacroPage, decodePalette, decodePerformance,
  decodeProfileName,
} from '../src/protocol/codec';
import type { AdvancedRecord, Ae64Transport, LedRecord, MacroAction, Performance } from '../src/protocol';
import {
  BACKUP_MAX_BYTES, backupFileName, buildBackup, parseBackup,
} from '../src/lib/boardBackup';
import type { BackupErrorCode, BackupFileV2 } from '../src/lib/boardBackup';
import { PROFILE_SLOTS, TRAVEL_FIELDS } from '../src/lib/boardState';
import type {
  AreaState, BoardContext, BoardSource, LiveBoard, LiveProfile, MacroState, ProfileState, Travel,
} from '../src/lib/boardState';

vi.mock('../src/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/protocol')>();
  class InstantMock extends actual.MockTransport {
    protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
      return Promise.resolve((this as unknown as { handle(req: number[]): Uint8Array }).handle(Array.from(frame)));
    }
  }
  return {
    ...actual,
    createMockTransport: (opts?: Parameters<typeof actual.createMockTransport>[0]) => new InstantMock(opts),
  };
});

async function readMockBoard(seed: 'max' | 'pro'): Promise<{
  board: LiveBoard;
  ctx: BoardContext;
  serial: string;
  serialHex: string;
}> {
  const t: Ae64Transport = createMockTransport({ seed });
  const info = await t.getDeviceInfo();
  const areasInfo = await t.getLightingAreas();
  const rtPrecision = await t.getRtPrecision();
  const macroSpace = await t.getMacroSpace();
  const settings = {
    systemMode: await t.getSystemMode(),
    rgbSleep: await t.getRgbSleep(),
    shakeOptimization: await t.getShakeOptimization(),
  };

  const macros: MacroState[] = [];
  for (let slot = 0; slot < MACRO_SLOTS; slot++) {
    const meta = await t.getMacroMeta(slot);
    const actions = meta.actionCount > 0 ? await t.readMacroActions(slot, meta.actionCount) : [];
    macros.push({ meta, actions });
  }

  const profiles: LiveProfile[] = [];
  for (let idx = 0; idx < PROFILE_SLOTS; idx++) {
    await t.setActiveProfile(idx);
    const name = await t.getProfileName(idx);
    const keymap: Record<number, Record<number, number>> = { 0: {}, 1: {}, 2: {}, 3: {} };
    for (let layer = 0; layer < LAYER_COUNT; layer++) {
      for (const row of FIRMWARE_ROWS) {
        const codes = await t.getKeymapRow(layer, row);
        for (const k of PHYSICAL_KEYS) {
          if (k.row === row) keymap[layer][k.id] = codes[k.col] ?? 0;
        }
      }
    }
    const travel: Record<number, Performance> = {};
    const advanced: Record<number, AdvancedRecord> = {};
    for (const k of PHYSICAL_KEYS) {
      travel[k.id] = await t.getPerformance(k);
      advanced[k.id] = await t.getAdvanced(k);
    }
    const lighting: AreaState[] = [];
    for (const area of [0, 1]) {
      lighting.push({
        area,
        base: await t.getLightingBase(area),
        palette: await t.getPalette(area),
        leds: await t.readLedMatrix(area),
      });
    }
    profiles.push({ index: idx, name, keymap, travel, lighting, advanced });
  }
  await t.setActiveProfile(0);
  await t.close();

  const ctx: BoardContext = {
    boardIdHex: info.boardIdHex,
    keys: PHYSICAL_KEYS,
    firmware: info.firmware,
    intervalRt: true,
    rtPrecision,
    areas: [
      { modes: areasInfo.areas[0]?.modes ?? 19, leds: t.ledCount(0) },
      { modes: areasInfo.areas[1]?.modes ?? 5, leds: t.ledCount(1) },
    ],
    macroSpace,
  };

  return {
    board: { boardIdHex: info.boardIdHex, settings, macros, profiles },
    ctx,
    serial: info.serial,
    serialHex: info.serialHex,
  };
}

function stripSensorFields(board: LiveBoard): BoardSource {
  return {
    boardIdHex: board.boardIdHex.toLowerCase(),
    settings: { ...board.settings },
    ...(board.macros !== null
      ? {
          macros: board.macros.map((m) => {
            const actions = !m.meta.valid || m.actions.length === 0 ? [] : m.actions.map((a) => ({ ...a }));
            return { meta: { ...m.meta, actionCount: actions.length }, actions };
          }),
        }
      : {}),
    profiles: board.profiles.map((p) => {
      const travel: Record<number, Travel> = {};
      for (const [idStr, perf] of Object.entries(p.travel)) {
        const t = {} as Record<string, number>;
        for (const f of TRAVEL_FIELDS) t[f] = perf[f];
        travel[Number(idStr)] = t as unknown as Travel;
      }
      return {
        index: p.index,
        name: p.name,
        keymap: structuredClone(p.keymap),
        travel,
        lighting: structuredClone(p.lighting),
        advanced: structuredClone(p.advanced),
      };
    }),
  };
}

function sourceToLiveBoard(src: BoardSource): LiveBoard {
  const profiles: LiveProfile[] = (src.profiles as ProfileState[]).map((p) => {
    const travel: Record<number, Performance> = {};
    for (const [idStr, tr] of Object.entries(p.travel)) {
      travel[Number(idStr)] = {
        ...tr,
        mode: tr.mode as Performance['mode'],
        axis: 0,
        calibrate: 1,
        axisV2Id: 12432,
        axisRangeMax: 3310,
        axisCoefficient: 20500,
      };
    }
    return {
      index: p.index,
      name: p.name,
      keymap: structuredClone(p.keymap),
      travel,
      lighting: structuredClone(p.lighting),
      advanced: structuredClone(p.advanced),
    };
  });
  return {
    boardIdHex: src.boardIdHex,
    settings: {
      systemMode: src.settings!.systemMode!,
      rgbSleep: src.settings!.rgbSleep!,
      shakeOptimization: src.settings!.shakeOptimization!,
    },
    macros: src.macros ? structuredClone(src.macros) : null,
    profiles,
  };
}

function sourceToV1Json(src: BoardSource, at: string | null): string {
  const p = src.profiles[0];
  const obj: Record<string, unknown> = {
    schemaVersion: 1,
    appName: 'ae64max',
    boardIdHex: src.boardIdHex,
    profileIndex: p.index,
    profileName: p.name,
  };
  if (at !== null) obj.timestamp = at;
  if (src.settings !== undefined) obj.globalSettings = src.settings;
  if (p.keymap !== undefined) obj.keymap = p.keymap;
  if (p.travel !== undefined) obj.performance = p.travel;
  if (p.lighting !== undefined) obj.lighting = { areas: p.lighting };
  if (p.advanced !== undefined) {
    obj.advanced = Object.keys(p.advanced).map(Number).sort((a, b) => a - b).map((id) => p.advanced![id]);
  }
  if (src.macros !== undefined) obj.macros = src.macros;
  return JSON.stringify(obj);
}

/** Deterministic xorshift32 PRNG for reproducible fuzzing. */
function makeRng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    return s >>> 0;
  };
  return {
    u32: next,
    int: (max: number) => next() % max,
    pick: <T>(arr: readonly T[]): T => arr[next() % arr.length],
  };
}

describe('boardBackup', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('formats backup file names using local calendar date', () => {
    expect(backupFileName(new Date(2026, 0, 5, 23, 59, 59))).toBe('everdriver-backup-20260105.json');
    expect(backupFileName(new Date(2026, 11, 25, 0, 0, 1))).toBe('everdriver-backup-20261225.json');
  });

  it.each(['max', 'pro'] as const)('round-trips %s mock board with deep copy and zero forbidden fields', async (seed) => {
    const { board, ctx, serial, serialHex } = await readMockBoard(seed);
    // Attach extra forbidden fields on the runtime object to prove buildBackup drops them.
    const pollutedBoard = {
      ...board,
      serial,
      serialHex,
      settings: { ...board.settings, pollingRate: 0 },
    } as LiveBoard;

    const at = new Date('2026-12-25T14:20:00.000Z');
    const built = buildBackup(pollutedBoard, at);
    const text = JSON.stringify(built);

    // No forbidden field names or device serial anywhere in the exported text.
    const forbidden = [
      'axis', 'calibrate', 'axisV2Id', 'axisRangeMax', 'axisCoefficient',
      'pollingRate', 'serial', 'serialHex', serial, serialHex,
    ];
    for (const token of forbidden) {
      expect(text).not.toContain(token);
    }

    const res = parseBackup(text, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.version).toBe(2);
    expect(res.at).toBe(at.toISOString());
    expect(res.source).toEqual(stripSensorFields(board));

    // Uppercase boardIdHex, extra unknown fields, __proto__, and reordered profiles / areas normalize cleanly.
    const reordered = structuredClone(built) as unknown as Record<string, unknown>;
    reordered.boardIdHex = built.boardIdHex.toUpperCase();
    reordered.extraField = { dropped: true };
    reordered.profiles = [built.profiles[2], built.profiles[0], built.profiles[3], built.profiles[1]];
    (reordered.profiles as BackupFileV2['profiles'])[0].lighting.areas = [
      built.profiles[2].lighting.areas[1],
      built.profiles[2].lighting.areas[0],
    ];
    const withProto = JSON.stringify(reordered).replace('{', '{"__proto__":{"polluted":true},');
    const res2 = parseBackup(withProto, ctx);
    expect(res2.ok).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    if (res2.ok) {
      expect(res2.source).toEqual(res.source);
    }

    // Mutate inputs and built output: neither shares references with parsed source or each other.
    board.settings.rgbSleep = 999;
    board.macros![0].actions[0].delay = 999;
    board.profiles[0].keymap[0][0] = 0x1234;
    board.profiles[0].travel[0].normalPress = 3.5;
    board.profiles[0].lighting[0].leds[0].r = 1;
    board.profiles[0].lighting[0].palette[0].r = 1;
    expect(built.settings.rgbSleep).not.toBe(999);
    expect(built.macros![0].actions[0].delay).not.toBe(999);
    expect(built.profiles[0].keymap[0][0]).not.toBe(0x1234);
    expect(built.profiles[0].performance[0].normalPress).not.toBe(3.5);
    expect(built.profiles[0].lighting.areas[0].leds[0].r).not.toBe(1);
    expect(built.profiles[0].lighting.areas[0].palette[0].r).not.toBe(1);

    built.settings.rgbSleep = 777;
    built.profiles[1].name = 'mutated';
    built.profiles[1].advanced[0] = { mode: 0, row: 1, col: 0, type: 'NONE' };
    expect(res.source.settings?.rgbSleep).not.toBe(777);
    expect(res.source.profiles[1].name).not.toBe('mutated');
  });

  it('preserves READONLY (MT, TGL, END), UNKNOWN advanced records, unknown travel mode and factory keycodes', async () => {
    const { board, ctx } = await readMockBoard('max');
    const p0 = board.profiles[0];
    const k = (i: number) => PHYSICAL_KEYS[i];

    // All AdvancedRecord union variants including READONLY and UNKNOWN.
    p0.advanced[k(0).id] = { mode: 1, row: k(0).row, col: k(0).col, type: 'DKS', keycodes: [4, 5, 6, 7], travels: [1, 2, 3, 255], deadzones: [0.2, 3.2] };
    p0.advanced[k(1).id] = { mode: 2, row: k(1).row, col: k(1).col, type: 'MPT', keycodes: [8, 9, 10], depths: [0.5, 1.5, 3.0] };
    p0.advanced[k(2).id] = { mode: 3, row: k(2).row, col: k(2).col, type: 'MT', keycodes: [0x04, 0xe1], time: 200 };
    p0.advanced[k(3).id] = { mode: 4, row: k(3).row, col: k(3).col, type: 'TGL', keycode: 0x05, time: 65535 };
    p0.advanced[k(4).id] = { mode: 5, row: k(4).row, col: k(4).col, type: 'END', keycodes: [0x06, 0x07], delay: 500 };
    p0.advanced[k(5).id] = { mode: 6, row: k(5).row, col: k(5).col, type: 'SOCD', pairedRow: k(6).row, pairedCol: k(6).col, keycodes: [0x04, 0x07], delay: 12, socdMode: 3 };
    p0.advanced[k(6).id] = { mode: 7, row: k(6).row, col: k(6).col, type: 'RS', pairedRow: k(5).row, pairedCol: k(5).col, keycodes: [0x07, 0x04], delay: 0 };
    p0.advanced[k(7).id] = { mode: 9, row: k(7).row, col: k(7).col, type: 'UNKNOWN', raw: Array.from({ length: 59 }, (_, i) => (i * 7) & 0xff) };
    p0.advanced[k(8).id] = { mode: 255, row: k(8).row, col: k(8).col, type: 'UNKNOWN', raw: [0, 1, 255] };

    // Unknown travel modes, boundary distances (0 and 65.535 mm), and factory / edge keycodes.
    p0.travel[k(0).id] = { ...p0.travel[k(0).id], mode: 9 as Performance['mode'], normalPress: 0, normalRelease: 65.535 };
    p0.travel[k(1).id] = { ...p0.travel[k(1).id], mode: 255 as Performance['mode'] };
    p0.advanced[k(0).id] = { mode: 1, row: k(0).row, col: k(0).col, type: 'DKS', keycodes: [4, 5, 6, 7], travels: [1, 2, 3, 255], deadzones: [0, 65.535] };
    p0.advanced[k(1).id] = { mode: 2, row: k(1).row, col: k(1).col, type: 'MPT', keycodes: [8, 9, 10], depths: [0.5, 12.5, 65.535] };
    p0.keymap[0][k(0).id] = 0xf200;
    p0.keymap[1][k(1).id] = 0xf20a;
    p0.keymap[2][k(2).id] = 0xf401;
    p0.keymap[3][k(3).id] = 0xffff;

    // Boundary wire values for settings, lighting, macro, and 96-byte / control-char profile names.
    p0.name = '\uFFFD'.repeat(32); // 32 × 3 = 96 UTF-8 bytes
    board.profiles[1].name = '';
    board.profiles[2].name = 'ctrl\u0001\t\n\u007f\u0085';
    p0.lighting[0].base = { area: 0, open: false, openMode: 3, mode: 255, brightness: 255, speed: 255, direction: 255, paletteIndex: 200 };
    p0.lighting[0].palette[0] = { r: 255, g: 128, b: 0, hue: 255 };
    board.settings = { systemMode: 42, rgbSleep: 65535, shakeOptimization: false };
    board.macros![1] = {
      meta: { id: 1, valid: true, actionCount: 2, repeatCount: 65535, mode: 250 },
      actions: [
        { down: true, delay: 0, keycode: 0 },
        { down: false, delay: 32767, keycode: 0xffff },
      ],
    };

    const built = buildBackup(board, new Date('2026-12-25T10:00:00.000Z'));
    const res = parseBackup(JSON.stringify(built), ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.source).toEqual(stripSensorFields(board));
  });

  it('normalizes invalid or empty macro slots with garbage meta in buildBackup so the copy always parses', async () => {
    const { board, ctx } = await readMockBoard('max');
    // Erased-flash invalid slot (actionCount = 65535, no actions).
    board.macros![2] = {
      meta: { id: 2, valid: false, actionCount: 65535, repeatCount: 65535, mode: 255 },
      actions: [],
    };
    // Invalid slot carrying stray actions: cleared, other meta fields preserved.
    board.macros![3] = {
      meta: { id: 3, valid: false, actionCount: 2, repeatCount: 12, mode: 7 },
      actions: [{ down: true, delay: 10, keycode: 4 }],
    };
    // Valid slot with no actions and bogus actionCount.
    board.macros![4] = {
      meta: { id: 4, valid: true, actionCount: 65535, repeatCount: 3, mode: 1 },
      actions: [],
    };
    // Valid slot whose meta.actionCount disagrees with actions.length.
    board.macros![5] = {
      meta: { id: 5, valid: true, actionCount: 99, repeatCount: 4, mode: 2 },
      actions: [
        { down: true, delay: 5, keycode: 0x04 },
        { down: false, delay: 5, keycode: 0x04 },
      ],
    };

    const built = buildBackup(board, new Date('2026-12-25T10:00:00.000Z'));
    expect(built.macros![2]).toEqual({
      meta: { id: 2, valid: false, actionCount: 0, repeatCount: 65535, mode: 255 },
      actions: [],
    });
    expect(built.macros![3]).toEqual({
      meta: { id: 3, valid: false, actionCount: 0, repeatCount: 12, mode: 7 },
      actions: [],
    });
    expect(built.macros![4]).toEqual({
      meta: { id: 4, valid: true, actionCount: 0, repeatCount: 3, mode: 1 },
      actions: [],
    });
    expect(built.macros![5]).toEqual({
      meta: { id: 5, valid: true, actionCount: 2, repeatCount: 4, mode: 2 },
      actions: [
        { down: true, delay: 5, keycode: 0x04 },
        { down: false, delay: 5, keycode: 0x04 },
      ],
    });

    const res = parseBackup(JSON.stringify(built), ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.source).toEqual(stripSensorFields(board));
  });

  it('writes a v2 backup without macros when board.macros is null and reads it back without macros', async () => {
    const { board, ctx } = await readMockBoard('max');
    const noMacros: LiveBoard = { ...board, macros: null };
    const at = new Date('2026-12-25T15:00:00.000Z');
    const built = buildBackup(noMacros, at);

    expect('macros' in built).toBe(false);
    expect(built.macros).toBeUndefined();
    const json = JSON.stringify(built);
    expect(json).not.toContain('"macros"');

    const res = parseBackup(json, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.version).toBe(2);
    expect('macros' in res.source).toBe(false);
    expect(res.source.macros).toBeUndefined();
    expect(res.source).toEqual(stripSensorFields(noMacros));

    // Explicit macros: null in JSON is still rejected as invalid content.
    const withNull = JSON.stringify({ ...built, macros: null });
    expect(parseBackup(withNull, ctx)).toEqual({ ok: false, code: 'content', path: 'macros' });
  });

  it('survives build -> JSON -> parse for 200 random-byte boards built through the real decoders', async () => {
    const { ctx } = await readMockBoard('max');
    const rng = makeRng(0xdec0de55);
    const buf = new Uint8Array(64);
    const fill = () => {
      for (let i = 0; i < 64; i += 4) {
        const w = rng.u32();
        buf[i] = w & 0xff;
        buf[i + 1] = (w >>> 8) & 0xff;
        buf[i + 2] = (w >>> 16) & 0xff;
        buf[i + 3] = (w >>> 24) & 0xff;
      }
      return buf;
    };

    const seenAdvModes = new Set<number>();
    const BOARDS = 200;
    const at = new Date('2026-12-25T12:00:00.000Z');

    for (let b = 0; b < BOARDS; b++) {
      const settings = {
        systemMode: rng.u32() & 0xff,
        rgbSleep: rng.u32() & 0xffff,
        shakeOptimization: (rng.u32() & 1) === 1,
      };

      const macros: MacroState[] = [];
      for (let slot = 0; slot < MACRO_SLOTS; slot++) {
        const d = fill();
        d[0] = 0x07;
        d[1] = 0x01;
        d[2] = slot;
        if (b === 0 && slot === 15) {
          // Erased flash: all 0xFF
          d.fill(0xff, 3);
        } else if (slot % 2 === 0) {
          // Force half of slots valid so decodeMacroPage actions are exercised thoroughly
          d[3] = 1;
        }
        const meta = decodeMacroMeta(d);
        let actions: MacroAction[] = [];
        if (meta.valid) {
          const count = b === 0 && slot === 0 ? 960 : meta.actionCount % 25;
          const pages = Math.ceil(count / MACRO_ACTIONS_PER_PAGE);
          const decoded: MacroAction[] = [];
          for (let p = 0; p < pages; p++) {
            const pd = fill();
            pd[0] = 0x07;
            pd[1] = 0x03;
            pd[2] = slot;
            pd[3] = p;
            decoded.push(...decodeMacroPage(pd));
          }
          actions = decoded.slice(0, count);
        }
        macros.push({ meta, actions });
      }

      const profiles: LiveProfile[] = [];
      for (let idx = 0; idx < PROFILE_SLOTS; idx++) {
        const nameBuf = fill();
        if (b === 0 && idx === 0) nameBuf.fill(0x80, 4, 36); // 32 × U+FFFD = 96 UTF-8 bytes
        else if (b === 0 && idx === 1) {
          for (let i = 0; i < 32; i++) nameBuf[4 + i] = i + 1; // ASCII control chars 0x01..0x20
        }
        const name = decodeProfileName(nameBuf);

        const keymap: Record<number, Record<number, number>> = { 0: {}, 1: {}, 2: {}, 3: {} };
        for (let layer = 0; layer < LAYER_COUNT; layer++) {
          for (const k of PHYSICAL_KEYS) keymap[layer][k.id] = rng.u32() & 0xffff;
        }

        const travel: Record<number, Performance> = {};
        const advanced: Record<number, AdvancedRecord> = {};
        for (let kIdx = 0; kIdx < PHYSICAL_KEYS.length; kIdx++) {
          const k = PHYSICAL_KEYS[kIdx];
          const pd = fill();
          if (b === 0 && idx === 0 && kIdx === 0) pd.fill(0xff, 4, 27); // max 65.535 mm + mode 255
          travel[k.id] = decodePerformance(pd);

          const ad = fill();
          ad[0] = 0x06;
          ad[1] = 0x01;
          ad[2] = k.row;
          ad[3] = k.col;
          const modeByte = (idx * 64 + kIdx + b) & 0xff;
          ad[4] = modeByte;
          if (b === 0 && (modeByte === 1 || modeByte === 2)) ad.fill(0xff, 5, 21); // max 65.535 mm in DKS/MPT
          seenAdvModes.add(modeByte);
          advanced[k.id] = decodeAdvanced(ad);
        }

        const lighting: AreaState[] = [];
        for (const area of [0, 1]) {
          const bd = fill();
          bd[0] = 0x05;
          bd[1] = 0x01;
          bd[2] = area;
          bd[3] = 0;
          const base = decodeLightingBase(bd);
          const palette = decodePalette(fill());
          const ledCount = ctx.areas[area].leds;
          const leds: LedRecord[] = [];
          const packets = Math.ceil(ledCount / LED_RECORDS_PER_PACKET);
          for (let p = 0; p < packets; p++) leds.push(...decodeColors(fill()));
          lighting.push({ area, base, palette, leds: leds.slice(0, ledCount) });
        }

        profiles.push({ index: idx, name, keymap, travel, lighting, advanced });
      }

      const liveBoard: LiveBoard = { boardIdHex: ctx.boardIdHex, settings, macros, profiles };
      const built = buildBackup(liveBoard, at);
      const res = parseBackup(JSON.stringify(built), ctx);
      expect(res.ok, `random board #${b} failed: ${res.ok ? '' : `${res.code} @ ${res.path}`}`).toBe(true);
      if (!res.ok) return;
      expect(res.source, `random board #${b} mismatch`).toEqual(stripSensorFields(liveBoard));
    }

    expect(seenAdvModes.size).toBe(256);
  }, 15000);

  it('parses real version 1 files produced by the old diagnostics.generateBackup (Max and Pro) and partial v1 files', async () => {
    const maxRaw = readFileSync(resolve('tests/fixtures/v1-backup-max.json'), 'utf8');
    const proRaw = readFileSync(resolve('tests/fixtures/v1-backup-pro.json'), 'utf8');
    const v1Max = JSON.parse(maxRaw);
    const v1Pro = JSON.parse(proRaw);

    const { ctx } = await readMockBoard('max');
    const res = parseBackup(maxRaw, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.version).toBe(1);
    expect(res.at).toBe(v1Max.timestamp);
    expect(res.source.boardIdHex).toBe('0030000d');
    expect(res.source.profiles).toHaveLength(1);
    expect(res.source.profiles[0].index).toBe(v1Max.profileIndex);
    expect(res.source.profiles[0].name).toBe(v1Max.profileName);
    expect(res.source.settings).toEqual({
      systemMode: v1Max.globalSettings.systemMode,
      rgbSleep: v1Max.globalSettings.rgbSleep,
      shakeOptimization: v1Max.globalSettings.shakeOptimization,
    });
    expect(Object.keys(res.source.settings!)).not.toContain('pollingRate');
    expect(Object.keys(res.source.profiles[0].travel![0]).sort()).toEqual([...TRAVEL_FIELDS].sort());
    expect(res.source.profiles[0].lighting).toHaveLength(2);
    expect(Object.keys(res.source.profiles[0].advanced!)).toHaveLength(PHYSICAL_KEYS.length);
    expect(res.source.macros).toHaveLength(MACRO_SLOTS);

    // Real Pro v1 fixture parses on Pro context and refuses on Max context.
    expect(parseBackup(proRaw, ctx)).toMatchObject({ ok: false, code: 'boardMismatch', fileBoard: '0030000a' });
    const { ctx: proCtx } = await readMockBoard('pro');
    const proRes = parseBackup(proRaw, proCtx);
    expect(proRes.ok).toBe(true);
    if (!proRes.ok) return;
    expect(proRes.version).toBe(1);
    expect(proRes.source.boardIdHex).toBe('0030000a');
    expect(proRes.source.profiles[0].index).toBe(v1Pro.profileIndex);
    expect(proRes.source.profiles[0].name).toBe(v1Pro.profileName);
    expect(proRes.source.macros).toHaveLength(MACRO_SLOTS);

    // Minimal v1 file with all optional parts absent.
    const minimal = {
      schemaVersion: 1,
      appName: 'ae64max',
      boardIdHex: '0030000d',
      profileIndex: 2,
      profileName: 'Solo',
    };
    const minRes = parseBackup(JSON.stringify(minimal), ctx);
    expect(minRes).toEqual({
      ok: true,
      version: 1,
      at: null,
      source: { boardIdHex: '0030000d', profiles: [{ index: 2, name: 'Solo' }] },
    });

    // Partial v1 file: sparse keymap + sparse performance + extra unknown key id ignored + partial settings + 0/1 shakeOptimization.
    const partial = {
      schemaVersion: 1,
      appName: 'ae64max',
      boardIdHex: '0030000D',
      profileIndex: 1,
      profileName: 'Partial',
      keymap: { 0: { 0: 0x0004, 999: 0x99999 } },
      performance: {
        5: {
          mode: 1, normalPress: 1.5, normalRelease: 1.5, rtFirstTouch: 0.5, rtPress: 0.2,
          rtRelease: 0.2, pressDeadStroke: 0.1, releaseDeadStroke: 0.1,
          axis: 1, calibrate: 1, axisV2Id: 12432, axisRangeMax: 3310, axisCoefficient: 20500,
        },
        999: { mode: 'ignored' },
      },
      globalSettings: { pollingRate: 99, rgbSleep: 15, shakeOptimization: 1 },
    };
    const partRes = parseBackup(JSON.stringify(partial), ctx);
    expect(partRes.ok).toBe(true);
    if (!partRes.ok) return;
    expect(partRes.source.settings).toEqual({ rgbSleep: 15, shakeOptimization: true });
    expect(partRes.source.profiles[0].keymap).toEqual({ 0: { 0: 0x0004 } });
    expect(partRes.source.profiles[0].travel).toEqual({
      5: {
        mode: 1, normalPress: 1.5, normalRelease: 1.5, rtFirstTouch: 0.5, rtPress: 0.2,
        rtRelease: 0.2, pressDeadStroke: 0.1, releaseDeadStroke: 0.1,
      },
    });
    expect(partRes.source.profiles[0].lighting).toBeUndefined();
    expect(partRes.source.profiles[0].advanced).toBeUndefined();
    expect(partRes.source.macros).toBeUndefined();

    // shakeOptimization = 0 becomes false; control chars and 96-byte UTF-8 profile names are accepted in v1 too.
    const shake0 = parseBackup(JSON.stringify({ ...minimal, profileName: 'ctrl\u0001\n\u007f', globalSettings: { shakeOptimization: 0 } }), ctx);
    expect(shake0.ok && shake0.source.settings).toEqual({ shakeOptimization: false });
    expect(shake0.ok && shake0.source.profiles[0].name).toBe('ctrl\u0001\n\u007f');
    const name96 = parseBackup(JSON.stringify({ ...minimal, profileName: '\uFFFD'.repeat(32) }), ctx);
    expect(name96.ok && name96.source.profiles[0].name).toBe('\uFFFD'.repeat(32));
  });

  it('enforces the 2 MiB size limit in UTF-8 bytes before JSON.parse', async () => {
    const { board, ctx } = await readMockBoard('max');
    const base = buildBackup(board, new Date('2026-12-25T14:20:00.000Z'));
    const baseObj = { ...base, pad: '' };
    const overhead = new TextEncoder().encode(JSON.stringify(baseObj)).byteLength;

    // Build padding with 3-byte UTF-8 characters so UTF-16 length is well below BACKUP_MAX_BYTES.
    const remain = BACKUP_MAX_BYTES - overhead;
    const triples = Math.floor(remain / 3);
    const tail = remain - triples * 3;
    const exactText = JSON.stringify({ ...base, pad: 'あ'.repeat(triples) + 'a'.repeat(tail) });
    expect(exactText.length).toBeLessThan(BACKUP_MAX_BYTES);
    expect(new TextEncoder().encode(exactText).byteLength).toBe(BACKUP_MAX_BYTES);
    expect(parseBackup(exactText, ctx).ok).toBe(true);

    const overText = JSON.stringify({ ...base, pad: 'あ'.repeat(triples) + 'a'.repeat(tail + 1) });
    expect(overText.length).toBeLessThan(BACKUP_MAX_BYTES);
    expect(new TextEncoder().encode(overText).byteLength).toBe(BACKUP_MAX_BYTES + 1);
    expect(parseBackup(overText, ctx)).toEqual({ ok: false, code: 'tooLarge' });

    // Oversized malformed JSON must fail with tooLarge (size checked before JSON.parse).
    const badHuge = '{' + 'あ'.repeat(Math.ceil(BACKUP_MAX_BYTES / 3));
    expect(badHuge.length).toBeLessThan(BACKUP_MAX_BYTES);
    expect(new TextEncoder().encode(badHuge).byteLength).toBeGreaterThan(BACKUP_MAX_BYTES);
    expect(parseBackup(badHuge, ctx)).toEqual({ ok: false, code: 'tooLarge' });
  });

  it('rejects malformed, incompatible, and out-of-range files with exact code, path, and fileBoard', async () => {
    const { board, ctx } = await readMockBoard('max');
    const validV2 = buildBackup(board, new Date('2026-12-25T14:20:00.000Z'));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cloneV2 = (edit: (f: any) => void): string => {
      const f = structuredClone(validV2);
      edit(f);
      return JSON.stringify(f);
    };

    const cases: {
      label: string;
      text: string;
      code: BackupErrorCode;
      path?: string;
      fileBoard?: string;
    }[] = [
      // json
      { label: 'invalid json', text: '{ broken', code: 'json' },
      { label: 'empty text', text: '', code: 'json' },
      // schema / newer
      { label: 'null root', text: 'null', code: 'schema' },
      { label: 'array root', text: '[]', code: 'schema' },
      { label: 'schemaVersion 0', text: cloneV2((f) => { f.schemaVersion = 0; }), code: 'schema' },
      { label: 'schemaVersion float', text: cloneV2((f) => { f.schemaVersion = 2.5; }), code: 'schema' },
      { label: 'schemaVersion string', text: cloneV2((f) => { f.schemaVersion = '2'; }), code: 'schema' },
      { label: 'schemaVersion newer', text: cloneV2((f) => { f.schemaVersion = 3; }), code: 'newer' },
      { label: 'schemaVersion 99', text: JSON.stringify({ schemaVersion: 99 }), code: 'newer' },
      { label: 'wrong appName', text: cloneV2((f) => { f.appName = 'other'; }), code: 'schema' },
      { label: 'missing appName', text: cloneV2((f) => { delete f.appName; }), code: 'schema' },
      // board / boardMismatch
      { label: 'unknown board', text: cloneV2((f) => { f.boardIdHex = 'DEADBEEF'; }), code: 'board', fileBoard: 'deadbeef' },
      { label: 'missing board', text: cloneV2((f) => { delete f.boardIdHex; }), code: 'board', fileBoard: '' },
      { label: 'non-string board', text: cloneV2((f) => { f.boardIdHex = 123; }), code: 'board', fileBoard: '' },
      { label: 'pro file on max', text: cloneV2((f) => { f.boardIdHex = '0030000A'; }), code: 'boardMismatch', fileBoard: '0030000a' },
      // timestamp / settings
      { label: 'missing timestamp v2', text: cloneV2((f) => { delete f.timestamp; }), code: 'content', path: 'timestamp' },
      { label: 'control char timestamp', text: cloneV2((f) => { f.timestamp = '2026-12-25\n'; }), code: 'content', path: 'timestamp' },
      { label: 'systemMode > 255', text: cloneV2((f) => { f.settings.systemMode = 256; }), code: 'content', path: 'settings.systemMode' },
      { label: 'rgbSleep > 65535', text: cloneV2((f) => { f.settings.rgbSleep = 65536; }), code: 'content', path: 'settings.rgbSleep' },
      { label: 'shakeOptimization numeric in v2', text: cloneV2((f) => { f.settings.shakeOptimization = 1; }), code: 'content', path: 'settings.shakeOptimization' },
      // profiles & names
      { label: 'only 3 profiles', text: cloneV2((f) => { f.profiles.pop(); }), code: 'content', path: 'profiles' },
      { label: 'duplicate profile index', text: cloneV2((f) => { f.profiles[1].index = 0; }), code: 'content', path: 'profiles[1].index' },
      { label: 'profile index 4', text: cloneV2((f) => { f.profiles[0].index = 4; }), code: 'content', path: 'profiles[0].index' },
      { label: 'name > 96 UTF-8 bytes', text: cloneV2((f) => { f.profiles[0].name = '\uFFFD'.repeat(32) + 'a'; }), code: 'content', path: 'profiles[0].name' },
      { label: 'name non-string', text: cloneV2((f) => { f.profiles[0].name = 123; }), code: 'content', path: 'profiles[0].name' },
      // keymap
      { label: 'missing layer 3', text: cloneV2((f) => { delete f.profiles[2].keymap[3]; }), code: 'content', path: 'profiles[2].keymap[3]' },
      { label: 'extra layer 4', text: cloneV2((f) => { f.profiles[2].keymap[4] = {}; }), code: 'content', path: 'profiles[2].keymap[4]' },
      { label: 'missing key in v2 keymap', text: cloneV2((f) => { delete f.profiles[2].keymap[0][14]; }), code: 'content', path: 'profiles[2].keymap[0][14]' },
      { label: 'unknown key id in v2 keymap', text: cloneV2((f) => { f.profiles[2].keymap[0][64] = 4; }), code: 'content', path: 'profiles[2].keymap[0][64]' },
      { label: 'keycode out of u16', text: cloneV2((f) => { f.profiles[2].keymap[0][14] = 0x10000; }), code: 'content', path: 'profiles[2].keymap[0][14]' },
      { label: 'non-canonical key id 00', text: cloneV2((f) => { f.profiles[0].keymap[0]['00'] = 4; }), code: 'content', path: 'profiles[0].keymap[0][00]' },
      {
        label: '__proto__ key in keymap',
        text: JSON.stringify(validV2).replace('"0":{"0":', '"0":{"__proto__":4,"0":'),
        code: 'content',
        path: 'profiles[0].keymap[0][__proto__]',
      },
      // performance
      { label: 'missing key in v2 performance', text: cloneV2((f) => { delete f.profiles[1].performance[10]; }), code: 'content', path: 'profiles[1].performance[10]' },
      { label: 'extra key in v2 performance', text: cloneV2((f) => { f.profiles[1].performance[99] = {}; }), code: 'content', path: 'profiles[1].performance[99]' },
      { label: 'travel mode 256', text: cloneV2((f) => { f.profiles[1].performance[0].mode = 256; }), code: 'content', path: 'profiles[1].performance[0].mode' },
      { label: 'travel distance > 65.535', text: cloneV2((f) => { f.profiles[1].performance[0].normalPress = 65.536; }), code: 'content', path: 'profiles[1].performance[0].normalPress' },
      { label: 'travel distance negative', text: cloneV2((f) => { f.profiles[1].performance[0].rtRelease = -0.01; }), code: 'content', path: 'profiles[1].performance[0].rtRelease' },
      // lighting
      { label: 'missing lighting area', text: cloneV2((f) => { f.profiles[0].lighting.areas.pop(); }), code: 'content', path: 'profiles[0].lighting.areas' },
      { label: 'base.area mismatch', text: cloneV2((f) => { f.profiles[0].lighting.areas[1].base.area = 0; }), code: 'content', path: 'profiles[0].lighting.areas[1].base.area' },
      { label: 'base.open non-boolean', text: cloneV2((f) => { f.profiles[0].lighting.areas[0].base.open = 1; }), code: 'content', path: 'profiles[0].lighting.areas[0].base.open' },
      { label: 'palette length 7', text: cloneV2((f) => { f.profiles[0].lighting.areas[0].palette.pop(); }), code: 'content', path: 'profiles[0].lighting.areas[0].palette' },
      { label: 'palette hue 256', text: cloneV2((f) => { f.profiles[0].lighting.areas[0].palette[3].hue = 256; }), code: 'content', path: 'profiles[0].lighting.areas[0].palette[3].hue' },
      { label: 'leds wrong count', text: cloneV2((f) => { f.profiles[0].lighting.areas[1].leds.pop(); }), code: 'content', path: 'profiles[0].lighting.areas[1].leds' },
      { label: 'led custom non-boolean', text: cloneV2((f) => { f.profiles[0].lighting.areas[0].leds[5].custom = 0; }), code: 'content', path: 'profiles[0].lighting.areas[0].leds[5].custom' },
      // advanced
      { label: 'advanced wrong length', text: cloneV2((f) => { f.profiles[0].advanced.pop(); }), code: 'content', path: 'profiles[0].advanced' },
      { label: 'advanced wrong row', text: cloneV2((f) => { f.profiles[0].advanced[0].row = 5; }), code: 'content', path: 'profiles[0].advanced[0].row' },
      { label: 'advanced mode/type mismatch', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 1, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'NONE' }; }), code: 'content', path: 'profiles[0].advanced[0].mode' },
      { label: 'UNKNOWN with mode 7', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 7, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'UNKNOWN', raw: [] }; }), code: 'content', path: 'profiles[0].advanced[0].mode' },
      { label: 'UNKNOWN raw > 59 bytes', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 8, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'UNKNOWN', raw: Array(60).fill(0) }; }), code: 'content', path: 'profiles[0].advanced[0].raw' },
      { label: 'DKS deadzone > 65.535', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 1, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'DKS', keycodes: [4, 5, 6, 7], travels: [1, 2, 3, 4], deadzones: [0.2, 65.536] }; }), code: 'content', path: 'profiles[0].advanced[0].deadzones[1]' },
      { label: 'MPT negative depth', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 2, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'MPT', keycodes: [4, 5, 6], depths: [0.5, -1, 2] }; }), code: 'content', path: 'profiles[0].advanced[0].depths[1]' },
      { label: 'MT time > u16', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 3, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'MT', keycodes: [4, 5], time: 65536 }; }), code: 'content', path: 'profiles[0].advanced[0].time' },
      { label: 'TGL keycode < 0', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 4, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'TGL', keycode: -1, time: 100 }; }), code: 'content', path: 'profiles[0].advanced[0].keycode' },
      { label: 'END delay float', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 5, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'END', keycodes: [4, 5], delay: 1.5 }; }), code: 'content', path: 'profiles[0].advanced[0].delay' },
      { label: 'SOCD pairedRow 256', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 6, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'SOCD', pairedRow: 256, pairedCol: 1, keycodes: [4, 7], delay: 0, socdMode: 0 }; }), code: 'content', path: 'profiles[0].advanced[0].pairedRow' },
      { label: 'RS pairedCol 256', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 7, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'RS', pairedRow: 1, pairedCol: 256, keycodes: [4, 7], delay: 0 }; }), code: 'content', path: 'profiles[0].advanced[0].pairedCol' },
      { label: 'unknown advanced type', text: cloneV2((f) => { f.profiles[0].advanced[0] = { mode: 0, row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, type: 'BOGUS' }; }), code: 'content', path: 'profiles[0].advanced[0].type' },
      // macros
      { label: 'macros wrong length', text: cloneV2((f) => { f.macros.pop(); }), code: 'content', path: 'macros' },
      { label: 'macro id out of order', text: cloneV2((f) => { f.macros[1].meta.id = 0; }), code: 'content', path: 'macros[1].meta.id' },
      { label: 'macro actionCount > 960', text: cloneV2((f) => { f.macros[0].meta.actionCount = 961; }), code: 'content', path: 'macros[0].meta.actionCount' },
      { label: 'macro actionCount mismatch', text: cloneV2((f) => { f.macros[0].meta.actionCount = 5; }), code: 'content', path: 'macros[0].actions' },
      { label: 'macro action delay 32768', text: cloneV2((f) => { f.macros[0].actions[0].delay = 32768; }), code: 'content', path: 'macros[0].actions[0].delay' },
      { label: 'macro repeatCount 65536', text: cloneV2((f) => { f.macros[0].meta.repeatCount = 65536; }), code: 'content', path: 'macros[0].meta.repeatCount' },
      // v1-specific rejections (including null)
      { label: 'v1 null keymap rejected', text: JSON.stringify({ schemaVersion: 1, appName: 'ae64max', boardIdHex: '0030000d', profileIndex: 0, profileName: 'A', keymap: null }), code: 'content', path: 'keymap' },
      { label: 'v1 name > 96 UTF-8 bytes', text: JSON.stringify({ schemaVersion: 1, appName: 'ae64max', boardIdHex: '0030000d', profileIndex: 0, profileName: '\uFFFD'.repeat(32) + 'a' }), code: 'content', path: 'profileName' },
      { label: 'v1 shakeOptimization 2', text: JSON.stringify({ schemaVersion: 1, appName: 'ae64max', boardIdHex: '0030000d', profileIndex: 0, profileName: 'A', globalSettings: { shakeOptimization: 2 } }), code: 'content', path: 'globalSettings.shakeOptimization' },
      { label: 'v1 incomplete advanced', text: JSON.stringify({ schemaVersion: 1, appName: 'ae64max', boardIdHex: '0030000d', profileIndex: 0, profileName: 'A', advanced: [] }), code: 'content', path: 'advanced' },
      { label: 'v1 incomplete lighting', text: JSON.stringify({ schemaVersion: 1, appName: 'ae64max', boardIdHex: '0030000d', profileIndex: 0, profileName: 'A', lighting: { areas: [] } }), code: 'content', path: 'lighting.areas' },
    ];

    for (const tc of cases) {
      const res = parseBackup(tc.text, ctx);
      expect(res.ok, tc.label).toBe(false);
      if (res.ok) continue;
      expect(res.code, tc.label).toBe(tc.code);
      if (tc.path !== undefined) expect(res.path, tc.label).toBe(tc.path);
      if (tc.fileBoard !== undefined) expect(res.fileBoard, tc.label).toBe(tc.fileBoard);
    }
  });

  it('fuzzes 3500 seeded mutations without throwing and keeps every ok result idempotent', async () => {
    const { board, ctx } = await readMockBoard('max');
    const validV2 = buildBackup(board, new Date('2026-12-25T14:20:00.000Z'));
    const validV2Text = JSON.stringify(validV2);
    const validV1 = {
      schemaVersion: 1,
      appName: 'ae64max',
      boardIdHex: '0030000d',
      timestamp: '2026-12-25T14:20:00.000Z',
      profileIndex: 0,
      profileName: 'Default',
      globalSettings: { systemMode: 0, pollingRate: 0, rgbSleep: 0, shakeOptimization: true },
      keymap: validV2.profiles[0].keymap,
      performance: validV2.profiles[0].performance,
      lighting: validV2.profiles[0].lighting,
      advanced: validV2.profiles[0].advanced,
      macros: validV2.macros,
    };
    const validV1Text = JSON.stringify(validV1);

    const rng = makeRng(0x5eed2026);
    const weirdValues: unknown[] = [
      null, undefined, true, false, 0, -0, 1, -1, 0.5, 65.535, 65.536, 255, 256, 32767, 32768,
      65535, 65536, 960, 961, 1e9, -1e9, '', '0', 'NaN', 'Infinity', 'a\nb', '\uFFFD'.repeat(33), {}, [],
    ];

    function mutateObject(root: Record<string, unknown>, isV2: boolean): string {
      const steps = 1 + rng.int(3);
      for (let s = 0; s < steps; s++) {
        // Walk 1..4 levels down into the object tree.
        let cur: unknown = root;
        const depth = 1 + rng.int(4);
        for (let d = 0; d < depth; d++) {
          if (Array.isArray(cur) && cur.length > 0) {
            const idx = rng.int(cur.length);
            if (d === depth - 1 || typeof cur[idx] !== 'object' || cur[idx] === null) {
              const op = rng.int(4);
              if (op === 0) cur.splice(idx, 1);
              else if (op === 1) cur[idx] = rng.pick(weirdValues);
              else if (op === 2 && cur.length > 1) {
                const other = rng.int(cur.length);
                [cur[idx], cur[other]] = [cur[other], cur[idx]];
              } else cur.push(rng.pick(weirdValues));
              break;
            }
            cur = cur[idx];
          } else if (cur && typeof cur === 'object') {
            const rec = cur as Record<string, unknown>;
            const keys = Object.keys(rec);
            if (keys.length === 0) break;
            const key = rng.pick(keys);
            if (d === depth - 1 || typeof rec[key] !== 'object' || rec[key] === null) {
              const op = rng.int(5);
              if (op === 0) delete rec[key];
              else if (op === 1) rec[key] = rng.pick(weirdValues);
              else if (op === 2) rec[rng.pick(['extra', 'axis', 'pollingRate', '999'])] = rng.pick(weirdValues);
              else if (op === 3 && typeof rec[key] === 'number') rec[key] = -rec[key];
              else if (op === 4 && keys.length > 1) {
                const k2 = rng.pick(keys);
                [rec[key], rec[k2]] = [rec[k2], rec[key]];
              }
              break;
            }
            cur = rec[key];
          } else {
            break;
          }
        }
      }
      let json = JSON.stringify(root);
      // Occasionally inject raw JSON tokens like 1e309 (Infinity), -0, or __proto__.
      const rawOp = rng.int(12);
      if (rawOp === 0) json = json.replace(/:0([,}])/, ':1e309$1');
      else if (rawOp === 1) json = json.replace(/:0([,}])/, ':-0$1');
      else if (rawOp === 2) json = json.replace('{', '{"__proto__":{"polluted":1},');
      else if (rawOp === 3 && !isV2) json = json.slice(0, rng.int(json.length));
      return json;
    }

    function mutateText(base: string): string {
      const op = rng.int(4);
      if (op === 0) return base.slice(0, rng.int(base.length)); // truncated
      if (op === 1) {
        const at = rng.int(base.length);
        return base.slice(0, at) + rng.pick(['NaN', 'Infinity', '"\\u0000"', '}', '[', 'あ', 'null']) + base.slice(at);
      }
      if (op === 2) {
        const at = rng.int(base.length);
        return base.slice(0, at) + base.slice(at + 1 + rng.int(16));
      }
      return base.replace(/0/g, () => rng.pick(['0', '-0', '9', 'NaN']));
    }

    let okCount = 0;
    let errCount = 0;
    const TOTAL = 3500;

    for (let i = 0; i < TOTAL; i++) {
      const isV2 = i < 3000;
      const text = i % 5 === 0
        ? mutateText(isV2 ? validV2Text : validV1Text)
        : mutateObject(structuredClone(isV2 ? validV2 : validV1) as Record<string, unknown>, isV2);

      const res = parseBackup(text, ctx);
      if (res.ok) {
        okCount++;
        const rebuilt = res.version === 2
          ? JSON.stringify(buildBackup(sourceToLiveBoard(res.source), new Date(res.at ?? '2026-12-25T00:00:00.000Z')))
          : sourceToV1Json(res.source, res.at);
        const reparsed = parseBackup(rebuilt, ctx);
        expect(reparsed.ok, `mutation #${i} failed on re-parse`).toBe(true);
        if (reparsed.ok) {
          expect(reparsed.source, `mutation #${i} changed source on round-trip`).toEqual(res.source);
        }
      } else {
        errCount++;
      }
    }

    expect(okCount).toBeGreaterThan(50);
    expect(errCount).toBeGreaterThan(2000);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  }, 15000);
});
