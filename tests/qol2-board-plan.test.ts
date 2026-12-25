import { describe, expect, it } from 'vitest';
import {
  FAMILY, FIRMWARE_ROWS, LAYER_COUNT, LED_RECORDS_PER_PACKET, MACRO_SLOTS, MockTransport, PALETTE_SIZE,
  PHYSICAL_KEYS,
} from '../src/protocol';
import type {
  AdvancedRecord, Ae64Transport, LedRecord, LightingBase, MacroAction, PaletteEntry, PerfMode, Performance, PhysicalKey,
} from '../src/protocol';
import {
  decodeAdvanced, decodeColors, decodeLightingBase, decodeMacroMeta, decodeMacroPage, decodePalette,
  decodePerformance, decodeProfileName, encodePerformance, read16,
} from '../src/protocol/codec';
import { BLOCKED_KEYCODES, checkFrame, checkPerformanceWrite } from '../src/protocol/safety';
import { PROFILE_SLOTS, TRAVEL_FIELDS } from '../src/lib/boardState';
import type {
  AreaState, BoardContext, BoardSource, LiveBoard, LiveProfile, MacroState, SourceProfile, Travel,
} from '../src/lib/boardState';
import {
  diffSection, expectedAfter, framesOf, newFactoryKeys, planBoard, planPutBack, travelWrites,
} from '../src/lib/boardPlan';
import type { BoardPlan, Refusal, Section, Selection } from '../src/lib/boardPlan';

class InstantMock extends MockTransport {
  protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
    return Promise.resolve(this.handle(Array.from(frame)));
  }
}

async function readMock(seed: 'max' | 'pro' = 'max'): Promise<{ board: LiveBoard; ctx: BoardContext }> {
  const t: Ae64Transport = new InstantMock({ seed });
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
    const actions = meta.valid && meta.actionCount > 0 ? await t.readMacroActions(slot, meta.actionCount) : [];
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
    profiles.push({ index: idx, name, keymap, travel, advanced, lighting });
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
  return { board: { boardIdHex: info.boardIdHex, settings, macros, profiles }, ctx };
}

function toSource(board: LiveBoard): BoardSource {
  return {
    boardIdHex: board.boardIdHex,
    settings: { ...board.settings },
    macros: board.macros.map((m) => ({ meta: { ...m.meta }, actions: m.actions.map((a) => ({ ...a })) })),
    profiles: board.profiles.map((p): SourceProfile => {
      const travel: Record<number, Travel> = {};
      for (const [idStr, perf] of Object.entries(p.travel)) {
        const tr = {} as Record<string, number>;
        for (const f of TRAVEL_FIELDS) tr[f] = perf[f];
        travel[Number(idStr)] = tr as unknown as Travel;
      }
      return {
        index: p.index,
        name: p.name,
        keymap: structuredClone(p.keymap),
        travel,
        advanced: structuredClone(p.advanced),
        lighting: structuredClone(p.lighting),
      };
    }),
  };
}

function fullRestoreSel(): Selection {
  return {
    kind: 'restore',
    targets: [0, 1, 2, 3].map((i) => ({ from: i, to: i, name: true })),
    macros: true,
    settings: true,
  };
}

function keyByName(name: string): PhysicalKey {
  return PHYSICAL_KEYS.find((k) => k.name === name)!;
}

function makeActions(count: number, keycode = 0x04, delay = 10): MacroAction[] {
  return Array.from({ length: count }, (_, i) => ({ down: i % 2 === 0, delay, keycode }));
}

function assertAllFramesSafe(plan: BoardPlan, now: LiveBoard, ctx: BoardContext): void {
  const frames = framesOf(plan, now, ctx);
  for (const { frame } of frames) {
    expect(() => checkFrame(frame)).not.toThrow();
    // Never factory reset, polling rate, calibration, firmware, or gamepad.
    expect(frame[0]).not.toBe(0x08);
    expect(frame[0]).not.toBe(0x10);
    if (frame[0] === FAMILY.GLOBAL) {
      expect([0x01, 0x05, 0x06]).not.toContain(frame[1]);
    }
  }
}

function expectRefused(res: ReturnType<typeof planBoard>, code: string, section?: Section): Refusal[] {
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error('expected refusal');
  expect(res.refusals.some((r) => r.code === code && (section === undefined || r.section === section))).toBe(true);
  return res.refusals;
}

describe('boardPlan: general rules, purity, context & selection', () => {
  it('equal comes first: identical source and now produce 0 writes and 0 refusals even with unwritable/out-of-range values', async () => {
    const { board: now, ctx } = await readMock('max');
    const k0 = PHYSICAL_KEYS[0];
    const k1 = PHYSICAL_KEYS[1];
    const k2 = PHYSICAL_KEYS[2];
    const k3 = PHYSICAL_KEYS[3];
    const k4 = PHYSICAL_KEYS[4];

    // Put every kind of normally-refused / read-only value onto `now`, then clone it verbatim as `source`.
    now.settings.systemMode = 9;
    now.profiles[0].name = 'bad\n\u0000' + 'x'.repeat(40);
    now.profiles[0].keymap[0][k0.id] = 0xf200; // blocked factory keycode
    now.profiles[0].keymap[0][k1.id] = 0xf204; // unassignable keycode
    now.profiles[0].keymap[0][k2.id] = 0xf101; // Fn1 with non-transparent above (breaks Fn rule)
    now.profiles[0].keymap[1][k2.id] = 0x0004;
    now.profiles[0].advanced[k0.id] = { mode: 3, row: k0.row, col: k0.col, type: 'MT', keycodes: [4, 225], time: 200 };
    now.profiles[0].advanced[k1.id] = { mode: 99, row: k1.row, col: k1.col, type: 'UNKNOWN', raw: [1, 2, 3] };
    now.profiles[0].advanced[k3.id] = { mode: 6, row: k3.row, col: k3.col, type: 'SOCD', pairedRow: k4.row, pairedCol: k4.col, keycodes: [4, 7], delay: 0, socdMode: 0 };
    now.profiles[0].travel[k0.id] = { ...now.profiles[0].travel[k0.id], mode: 9 as Performance['mode'], normalPress: 9.9 };
    now.profiles[0].travel[k1.id] = { ...now.profiles[0].travel[k1.id], mode: 1, normalPress: 0, rtPress: 0 };
    now.profiles[0].lighting[0].base = { area: 0, open: true, openMode: 99, mode: 99, brightness: 200, speed: 200, direction: 9, paletteIndex: 99 };
    now.macros[0] = { meta: { id: 0, valid: true, actionCount: 2, repeatCount: 0, mode: 99 }, actions: [{ down: true, delay: 0, keycode: 0xf200 }, { down: false, delay: 0, keycode: 0 }] };

    const source = toSource(now);
    const res = planBoard(source, now, fullRestoreSel(), ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBeNull();
    expect(res.plan.macros).toEqual([]);
    expect(res.plan.settings).toEqual({});
    expect(framesOf(res.plan, now, ctx)).toEqual([]);
    for (const p of res.plan.profiles) {
      expect(p.keymap).toEqual([]);
      expect(p.factory).toEqual([]);
      expect(p.unrestorable).toEqual([]);
      expect(p.advanced).toEqual([]);
      expect(p.advancedLeft).toEqual([]);
      expect(p.travel).toEqual({});
      expect(p.travelChanged).toEqual([]);
      expect(p.travelLeft).toEqual([]);
      expect(p.lighting).toEqual([]);
      expect(p.name).toBeNull();
    }
  });

  it('missing parts in source (partial v1) yield nothing', async () => {
    const { board: now, ctx } = await readMock('max');
    const source: BoardSource = {
      boardIdHex: now.boardIdHex,
      profiles: [{ index: 0, name: '' }],
    };
    const res = planBoard(source, now, { kind: 'restore', targets: [{ from: 0, to: 2, name: true }], macros: true, settings: true }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBeNull();
    expect(res.plan.macros).toEqual([]);
    expect(res.plan.settings).toEqual({});
    expect(framesOf(res.plan, now, ctx)).toEqual([]);
  });

  it('is pure: does not mutate inputs and returns no shared references', async () => {
    const { board: now, ctx } = await readMock('max');
    const source = toSource(now);
    const q = keyByName('Q');
    const w = keyByName('W');
    source.profiles[0].keymap![0][q.id] = 0x0004;
    source.profiles[0].travel![q.id].normalPress = 1.4;
    source.profiles[0].advanced![w.id] = { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [4, 5, 0, 0], travels: [0x01, 0x04, 0, 0], deadzones: [1.2, 2.8] };
    source.profiles[0].lighting![0].base.brightness = 40;
    source.profiles[0].lighting![0].palette[1] = { r: 10, g: 20, b: 30, hue: 0 };
    source.profiles[0].lighting![0].leds[0] = { r: 255, g: 0, b: 0, custom: true };
    source.profiles[0].name = 'Edited';
    source.macros![1] = { meta: { id: 1, valid: true, actionCount: 2, repeatCount: 2, mode: 0 }, actions: makeActions(2) };
    source.settings!.rgbSleep = 15;

    const srcSnap = structuredClone(source);
    const nowSnap = structuredClone(now);
    const sel = fullRestoreSel();
    const selSnap = structuredClone(sel);

    const res = planBoard(source, now, sel, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(source).toEqual(srcSnap);
    expect(now).toEqual(nowSnap);
    expect(sel).toEqual(selSnap);

    // Mutating inputs after planning does not affect the plan.
    const planSnap = structuredClone(res.plan);
    source.profiles[0].travel![q.id].normalPress = 3.0;
    source.profiles[0].lighting![0].palette[1].r = 99;
    source.profiles[0].lighting![0].leds[0].r = 99;
    source.macros![1].actions[0].delay = 999;
    expect(res.plan).toEqual(planSnap);

    // expectedAfter does not mutate `now` or `plan`, and mutating output does not touch `now`.
    const after = expectedAfter(now, res.plan, ctx);
    expect(now).toEqual(nowSnap);
    after.profiles[0].keymap[0][q.id] = 0x0009;
    after.profiles[0].travel[q.id].normalPress = 0.5;
    after.profiles[0].lighting[0].palette[1].r = 123;
    after.macros[1].actions[0].delay = 555;
    expect(now).toEqual(nowSnap);
    expect(res.plan).toEqual(planSnap);
  });

  it('refuses invalid context, disallowed board, board mismatch, incomplete now, and bad selections', async () => {
    const { board: now, ctx } = await readMock('max');
    const source = toSource(now);
    const sel = fullRestoreSel();

    // Case-insensitive boardIdHex passes.
    expect(planBoard({ ...source, boardIdHex: '0030000D' }, now, sel, ctx).ok).toBe(true);

    // Invalid context.
    expectRefused(planBoard(source, now, sel, { ...ctx, keys: [] }), 'invalid_context');
    expectRefused(planBoard(source, now, sel, { ...ctx, rtPrecision: 0 }), 'invalid_context');
    expectRefused(planBoard(source, now, sel, { ...ctx, areas: [{ modes: 19, leds: 126 }] }), 'invalid_context');

    // Disallowed board & mismatch.
    expectRefused(planBoard({ ...source, boardIdHex: 'deadbeef' }, { ...now, boardIdHex: 'deadbeef' }, sel, { ...ctx, boardIdHex: 'deadbeef' }), 'board_not_allowed');
    expectRefused(planBoard({ ...source, boardIdHex: '0030000a' }, now, sel, ctx), 'board_mismatch');
    expectRefused(planBoard(source, { ...now, boardIdHex: '0030000a' }, sel, ctx), 'board_mismatch');

    // Incomplete now.
    expectRefused(planBoard(source, { ...now, profiles: now.profiles.slice(0, 3) }, sel, ctx), 'incomplete_now');
    expectRefused(planBoard(source, { ...now, macros: now.macros.slice(0, 10) }, sel, ctx), 'incomplete_now');

    // Selection errors: duplicate target, bad slot index, missing source profile.
    expectRefused(planBoard(source, now, { kind: 'restore', targets: [{ from: 0, to: 1, name: false }, { from: 2, to: 1, name: false }], macros: false, settings: false }, ctx), 'duplicate_target');
    expectRefused(planBoard(source, now, { kind: 'restore', targets: [{ from: 0, to: 4, name: false }], macros: false, settings: false }, ctx), 'bad_profile_index');
    expectRefused(planBoard({ ...source, profiles: [source.profiles[0]] }, now, { kind: 'restore', targets: [{ from: 2, to: 2, name: false }], macros: false, settings: false }, ctx), 'missing_source_profile');

    // Copy rules: exactly 1 target, from !== to, no name, no macros, no settings.
    expectRefused(planBoard(source, now, { kind: 'copy', targets: [], macros: false, settings: false }, ctx), 'copy_target_count');
    expectRefused(planBoard(source, now, { kind: 'copy', targets: [{ from: 0, to: 1, name: false }, { from: 0, to: 2, name: false }], macros: false, settings: false }, ctx), 'copy_target_count');
    expectRefused(planBoard(source, now, { kind: 'copy', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false }, ctx), 'copy_same_slot');
    expectRefused(planBoard(source, now, { kind: 'copy', targets: [{ from: 1, to: 2, name: true }], macros: false, settings: false }, ctx), 'copy_name_forbidden', 'name');
    expectRefused(planBoard(source, now, { kind: 'copy', targets: [{ from: 1, to: 2, name: false }], macros: true, settings: false }, ctx), 'copy_macros_forbidden', 'macros');
    expectRefused(planBoard(source, now, { kind: 'copy', targets: [{ from: 1, to: 2, name: false }], macros: false, settings: true }, ctx), 'copy_settings_forbidden', 'settings');
  });

  it('collects ALL refusals across sections and never throws on malformed objects', async () => {
    const { board: now, ctx } = await readMock('max');
    const source = toSource(now);
    const k0 = PHYSICAL_KEYS[0];
    source.profiles[0].keymap![0][k0.id] = 0xf204; // bad keymap
    source.profiles[0].travel![k0.id].normalPress = 0; // bad travel
    source.profiles[0].lighting![0].base.brightness = 150; // bad lighting
    source.profiles[0].name = 'bad\nname'; // bad name
    source.settings!.rgbSleep = 70000; // bad setting
    source.macros![1] = { meta: { id: 1, valid: true, actionCount: 1, repeatCount: 1, mode: 9 }, actions: makeActions(1) };

    const res = planBoard(source, now, fullRestoreSel(), ctx);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const sections = new Set(res.refusals.map((r) => r.section));
    expect(sections).toEqual(new Set<Section>(['keymap', 'advanced', 'lighting', 'name', 'settings', 'macros']));

    // Malformed null elements inside arrays/records produce refusals, never TypeErrors.
    const malformed = toSource(now);
    (malformed.profiles[0].lighting![0].palette as unknown[])[0] = null;
    (malformed.profiles[0].lighting![0].leds as unknown[])[0] = null;
    (malformed.profiles[0].travel as Record<number, unknown>)[k0.id] = null;
    (malformed.macros![1] as unknown) = { meta: { id: 1, valid: true, actionCount: 1, repeatCount: 1, mode: 0 }, actions: [null] };
    const malRes = planBoard(malformed, now, fullRestoreSel(), ctx);
    expect(malRes.ok).toBe(false);
  });
});

describe('boardPlan: systemMode, keymap, factory keys, Fn rule & newFactoryKeys', () => {
  it('restores systemMode with keymap (not settings or copy) and refuses invalid systemMode only when restoring keymap', async () => {
    const { board: now, ctx } = await readMock('max');
    const source = toSource(now);
    source.settings!.systemMode = 1;

    // Restore with keymap -> plan.mode set.
    const r1 = planBoard(source, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(r1.ok && r1.plan.mode).toEqual({ from: 0, to: 1 });
    if (r1.ok) assertAllFramesSafe(r1.plan, now, ctx);

    // Restore settings only (no targets) -> plan.mode null, even if systemMode is invalid (2)!
    const badModeSrc = toSource(now);
    badModeSrc.settings!.systemMode = 2;
    badModeSrc.settings!.rgbSleep = 15;
    const r2 = planBoard(badModeSrc, now, { kind: 'restore', targets: [], macros: false, settings: true }, ctx);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.plan.mode).toBeNull();
      expect(r2.plan.settings).toEqual({ rgbSleep: 15 });
    }

    // Restore target without keymap (partial v1) -> plan.mode null.
    const noKmSrc: BoardSource = { boardIdHex: now.boardIdHex, settings: { systemMode: 1 }, profiles: [{ index: 0, name: '' }] };
    const r3 = planBoard(noKmSrc, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(r3.ok && r3.plan.mode).toBeNull();

    // Copy -> plan.mode null even when source has another systemMode.
    const r4 = planBoard(source, now, { kind: 'copy', targets: [{ from: 1, to: 2, name: false }], macros: false, settings: false }, ctx);
    expect(r4.ok && r4.plan.mode).toBeNull();

    // Invalid systemMode with keymap -> refused.
    expectRefused(planBoard(badModeSrc, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx), 'bad_system_mode', 'keymap');
  });

  it('handles factory codes (unrestorable vs overwrite), combos, unassignable codes, and the Fn release rule', async () => {
    const { board: now, ctx } = await readMock('max');
    const esc = keyByName('Esc');
    const q = keyByName('Q');
    const tab = keyByName('Tab');
    const fn = keyByName('Fn');

    // Keyboard holds a factory keycode on Fn2·Esc.
    now.profiles[0].keymap[2][esc.id] = 0xf200;
    const source = toSource(now);
    source.profiles[0].keymap![2][esc.id] = 0x0004; // overwrites factory code
    source.profiles[0].keymap![2][q.id] = 0xf20a;   // factory code in source -> unrestorable, left alone
    source.profiles[0].keymap![0][tab.id] = 0x0106; // Ctrl+C combo -> allowed

    const res = planBoard(source, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const p0 = res.plan.profiles[0];
    expect(p0.keymap).toEqual([
      { layer: 0, id: tab.id, code: 0x0106, was: now.profiles[0].keymap[0][tab.id] },
      { layer: 2, id: esc.id, code: 0x0004, was: 0xf200 },
    ]);
    expect(p0.factory).toEqual([{ layer: 2, id: esc.id, code: 0x0004, factory: 0xf200 }]);
    expect(p0.unrestorable).toEqual([{ layer: 2, id: q.id, code: 0xf20a }]);
    assertAllFramesSafe(res.plan, now, ctx);

    // Every BLOCKED_KEYCODES entry in source is unrestorable (not refused).
    for (const code of BLOCKED_KEYCODES) {
      const s = toSource(now);
      s.profiles[0].keymap![2][q.id] = code;
      const r = planBoard(s, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.plan.profiles[0].unrestorable).toEqual([{ layer: 2, id: q.id, code }]);
    }

    // Out-of-u16 keycodes (-1, 0x10000, 1.5) are refused with bad_keycode.
    for (const bad of [-1, 0x10000, 1.5]) {
      const s = toSource(now);
      s.profiles[0].keymap![0][q.id] = bad;
      expectRefused(planBoard(s, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx), 'bad_keycode', 'keymap');
    }

    // Decode-only hidden codes (e.g. 0xf20c FnNum, 0x5310 Pad A) and unknown 0xf204 are refused.
    for (const bad of [0xf204, 0xf20c, 0x5310]) {
      const s = toSource(now);
      s.profiles[0].keymap![0][q.id] = bad;
      expectRefused(planBoard(s, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx), 'unassignable_keycode', 'keymap');
    }

    // Fn release rule: placing non-Transparent on layer 1 above an Fn switch -> refused.
    const fnAbove = toSource(now);
    fnAbove.profiles[0].keymap![1][fn.id] = 0x0004;
    expectRefused(planBoard(fnAbove, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx), 'fn_rule', 'keymap');

    // Fn release rule: placing Fn1 on layer 0 where layer 1 is non-Transparent -> refused.
    const fnNew = toSource(now);
    fnNew.profiles[0].keymap![0][q.id] = 0xf101; // Fn1·Q is 0xf300 (non-Transparent) on the mock!
    expectRefused(planBoard(fnNew, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx), 'fn_rule', 'keymap');

    // Placing Fn1 on layer 0 AND setting layers 1..3 to Transparent (0x0001) in the same plan -> ALLOWED!
    fnNew.profiles[0].keymap![1][q.id] = 0x0001;
    fnNew.profiles[0].keymap![2][q.id] = 0x0001;
    fnNew.profiles[0].keymap![3][q.id] = 0x0001;
    const fnOk = planBoard(fnNew, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(fnOk.ok).toBe(true);

    // Replacing existing Fn switch with 'A' AND writing 'B' above it in the same plan -> ALLOWED!
    const fnReplace = toSource(now);
    fnReplace.profiles[0].keymap![0][fn.id] = 0x0004;
    fnReplace.profiles[0].keymap![1][fn.id] = 0x0005;
    expect(planBoard(fnReplace, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx).ok).toBe(true);
  });

  it('newFactoryKeys compares by profile, layer, key id and factory code', async () => {
    const { board: now, ctx } = await readMock('max');
    const esc = keyByName('Esc');
    const tab = keyByName('Tab');
    now.profiles[0].keymap[2][esc.id] = 0xf200;
    const src = toSource(now);
    src.profiles[0].keymap![2][esc.id] = 0x0004;
    src.profiles[0].keymap![2][tab.id] = 0x0005;
    src.profiles[1].keymap![2][esc.id] = 0x0004;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }, { from: 1, to: 1, name: false }], macros: false, settings: false };

    const shownRes = planBoard(src, now, sel, ctx);
    expect(shownRes.ok).toBe(true);
    if (!shownRes.ok) return;

    // Identical plan -> no new factory keys.
    expect(newFactoryKeys(shownRes.plan, shownRes.plan)).toEqual([]);

    // Keyboard now also has factory keys on P0·Fn2·Tab (new key), P0·Fn2·Esc changed to 0xf20a (different factory code), and P1·Fn2·Esc (other profile).
    const now2 = structuredClone(now);
    now2.profiles[0].keymap[2][esc.id] = 0xf20a;
    now2.profiles[0].keymap[2][tab.id] = 0xf200;
    now2.profiles[1].keymap[2][esc.id] = 0xf200;
    const nextRes = planBoard(src, now2, sel, ctx);
    expect(nextRes.ok).toBe(true);
    if (!nextRes.ok) return;
    expect(newFactoryKeys(nextRes.plan, shownRes.plan)).toEqual([
      { profile: 0, layer: 2, id: esc.id },
      { profile: 0, layer: 2, id: tab.id },
      { profile: 1, layer: 2, id: esc.id },
    ]);
  });
});

describe('boardPlan: advanced keys, travel & travelWrites', () => {
  it('plans DKS, MPT, SOCD, RS, pair replacement (clears before sets), and uses afterLayer0 for host eligibility', async () => {
    const { board: now, ctx } = await readMock('max');
    const q = keyByName('Q');
    const w = keyByName('W');
    const a = keyByName('A');
    const s = keyByName('S');
    const d = keyByName('D');
    const fn = keyByName('Fn');

    // Profile 1 already has SOCD(A, D). Replace with SOCD(D, S) + add DKS on Fn (whose layer 0 changes to 'A') + MPT on W + RS on Q/W? Use Q/E for RS.
    const e = keyByName('E');
    const source = toSource(now);
    source.profiles[1].keymap![0][fn.id] = 0x0004; // Fn becomes 'A' -> now DKS-host-eligible!
    source.profiles[1].advanced![fn.id] = { mode: 1, row: fn.row, col: fn.col, type: 'DKS', keycodes: [4, 5, 0, 0], travels: [0x09, 0x04, 0, 0], deadzones: [1.5, 3.0] };
    source.profiles[1].advanced![w.id] = { mode: 2, row: w.row, col: w.col, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [0.5, 1.5, 3.3] };
    source.profiles[1].advanced![a.id] = { mode: 0, row: a.row, col: a.col, type: 'NONE' };
    source.profiles[1].advanced![d.id] = { mode: 6, row: d.row, col: d.col, type: 'SOCD', pairedRow: s.row, pairedCol: s.col, keycodes: [0x07, 0x16], delay: 10, socdMode: 1 };
    source.profiles[1].advanced![s.id] = { mode: 6, row: s.row, col: s.col, type: 'SOCD', pairedRow: d.row, pairedCol: d.col, keycodes: [0x16, 0x07], delay: 10, socdMode: 2 };
    source.profiles[1].advanced![q.id] = { mode: 7, row: q.row, col: q.col, type: 'RS', pairedRow: e.row, pairedCol: e.col, keycodes: [0x14, 0x08], delay: 5 };
    source.profiles[1].advanced![e.id] = { mode: 7, row: e.row, col: e.col, type: 'RS', pairedRow: q.row, pairedCol: q.col, keycodes: [0x08, 0x14], delay: 5 };

    const res = planBoard(source, now, { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const p1 = res.plan.profiles[0];
    // Clears (A and D from old SOCD) come before all sets.
    const firstSetIdx = p1.advanced.findIndex((op) => op.type === 'set');
    const clearIds = p1.advanced.slice(0, firstSetIdx).map((op) => (op.type === 'clear' ? op.id : -1));
    expect(clearIds).toEqual([a.id, d.id].sort((x, y) => x - y));
    // Lone 0x08 bit normalized out of DKS travels (0x09 -> 0x01).
    const dksOp = p1.advanced.find((op) => op.type === 'set' && op.assignment.type === 'DKS');
    expect(dksOp?.type === 'set' && dksOp.assignment.type === 'DKS' && dksOp.assignment.travels[0]).toBe(0x01);
    // Every key touched by advanced ops is in `travel` (to restore after firmware reset), even though `travelChanged` is empty!
    expect(p1.travelChanged).toEqual([]);
    for (const id of [a.id, d.id, s.id, w.id, q.id, e.id, fn.id]) {
      expect(p1.travel[id]).toBeDefined();
    }
    assertAllFramesSafe(res.plan, now, ctx);

    // SOCD -> RS on same pair clears both first then sets RS; SOCD -> DKS(A)+NONE(D) clears both then sets DKS(A).
    const socdToRs = toSource(now);
    socdToRs.profiles[1].advanced![a.id] = { mode: 7, row: a.row, col: a.col, type: 'RS', pairedRow: d.row, pairedCol: d.col, keycodes: [0x04, 0x07], delay: 5 };
    socdToRs.profiles[1].advanced![d.id] = { mode: 7, row: d.row, col: d.col, type: 'RS', pairedRow: a.row, pairedCol: a.col, keycodes: [0x07, 0x04], delay: 5 };
    const rRs = planBoard(socdToRs, now, { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false }, ctx);
    expect(rRs.ok).toBe(true);
    if (rRs.ok) {
      expect(rRs.plan.profiles[0].advanced.map((op) => op.type)).toEqual(['clear', 'clear', 'set']);
      assertAllFramesSafe(rRs.plan, now, ctx);
    }

    const socdToDks = toSource(now);
    socdToDks.profiles[1].advanced![a.id] = { mode: 1, row: a.row, col: a.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    socdToDks.profiles[1].advanced![d.id] = { mode: 0, row: d.row, col: d.col, type: 'NONE' };
    const rDks = planBoard(socdToDks, now, { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false }, ctx);
    expect(rDks.ok).toBe(true);
    if (rDks.ok) {
      expect(rDks.plan.profiles[0].advanced.map((op) => op.type)).toEqual(['clear', 'clear', 'set']);
      assertAllFramesSafe(rDks.plan, now, ctx);
    }

    // Without changing Fn's layer 0, putting DKS on Fn is refused.
    const badHost = toSource(now);
    badHost.profiles[1].advanced![fn.id] = { mode: 1, row: fn.row, col: fn.col, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    expectRefused(planBoard(badHost, now, { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false }, ctx), 'invalid_advanced', 'advanced');

    // Firmware gate: DKS mouse output refused on 1.1.2.0, accepted on 1.1.3.0.
    const mouseDks = toSource(now);
    mouseDks.profiles[0].advanced![w.id] = { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [0x4100, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    expectRefused(planBoard(mouseDks, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, { ...ctx, firmware: '1.1.2.0' }), 'invalid_advanced', 'advanced');
    expect(planBoard(mouseDks, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, { ...ctx, firmware: '1.1.3.0' }).ok).toBe(true);

    // MPT depth exceeding mptLimit (3.4 > 3.3 on Max 3310 µm) -> refused; SOCD delay > 50 -> refused.
    const badMpt = toSource(now);
    badMpt.profiles[0].advanced![w.id] = { mode: 2, row: w.row, col: w.col, type: 'MPT', keycodes: [4, 5, 6], depths: [0.5, 1.5, 3.4] };
    expectRefused(planBoard(badMpt, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx), 'invalid_advanced', 'advanced');

    const badDelay = toSource(now);
    badDelay.profiles[0].advanced![q.id] = { mode: 7, row: q.row, col: q.col, type: 'RS', pairedRow: e.row, pairedCol: e.col, keycodes: [0x14, 0x08], delay: 51 };
    badDelay.profiles[0].advanced![e.id] = { mode: 7, row: e.row, col: e.col, type: 'RS', pairedRow: q.row, pairedCol: q.col, keycodes: [0x08, 0x14], delay: 51 };
    expectRefused(planBoard(badDelay, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx), 'invalid_advanced', 'advanced');
  });

  it('leaves READONLY advanced records and whole connected pairs alone in advancedLeft, never writes or overwrites them', async () => {
    const { board: now, ctx } = await readMock('max');
    const a = keyByName('A');
    const d = keyByName('D');
    const q = keyByName('Q');
    const w = keyByName('W');

    // Profile 1 has valid SOCD(A, D) on `now`. Source puts MT (READONLY) on A and NONE on D -> BOTH A and D stay untouched!
    // Also `now` has TGL on Q and source wants DKS on Q -> Q stays untouched!
    // Also `now` has NONE on W and source has half-SOCD on W -> W stays untouched!
    // Also `source` has END, UNKNOWN, and an asymmetric SOCD pair (mismatched delay) -> all left alone in advancedLeft!
    const e = keyByName('E');
    const r = keyByName('R');
    const t = keyByName('T');
    const y = keyByName('Y');
    now.profiles[1].advanced[q.id] = { mode: 4, row: q.row, col: q.col, type: 'TGL', keycode: 0x14, time: 100 };
    const source = toSource(now);
    source.profiles[1].advanced![a.id] = { mode: 3, row: a.row, col: a.col, type: 'MT', keycodes: [4, 225], time: 200 };
    source.profiles[1].advanced![d.id] = { mode: 0, row: d.row, col: d.col, type: 'NONE' };
    source.profiles[1].advanced![q.id] = { mode: 1, row: q.row, col: q.col, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    source.profiles[1].advanced![w.id] = { mode: 6, row: w.row, col: w.col, type: 'SOCD', pairedRow: a.row, pairedCol: a.col, keycodes: [4, 7], delay: 0, socdMode: 0 };
    source.profiles[1].advanced![e.id] = { mode: 5, row: e.row, col: e.col, type: 'END', keycodes: [4, 5], delay: 50 };
    source.profiles[1].advanced![r.id] = { mode: 9, row: r.row, col: r.col, type: 'UNKNOWN', raw: [1, 2] };
    source.profiles[1].advanced![t.id] = { mode: 6, row: t.row, col: t.col, type: 'SOCD', pairedRow: y.row, pairedCol: y.col, keycodes: [0x17, 0x1c], delay: 0, socdMode: 0 };
    source.profiles[1].advanced![y.id] = { mode: 6, row: y.row, col: y.col, type: 'SOCD', pairedRow: t.row, pairedCol: t.col, keycodes: [0x1c, 0x17], delay: 10, socdMode: 0 };

    const res = planBoard(source, now, { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.profiles[0].advanced).toEqual([]);
    expect(res.plan.profiles[0].advancedLeft).toEqual([q.id, w.id, e.id, r.id, t.id, y.id, a.id, d.id].sort((x, y2) => x - y2));
  });

  it('enforces travel mode, range, minimum, unknown-mode leaving, half-µm wire rounding, and travelWrites fresh merge', async () => {
    const { board: now, ctx } = await readMock('pro');
    const proCtx: BoardContext = { ...ctx, rtPrecision: 0.01, intervalRt: false };
    const k0 = PHYSICAL_KEYS[0];
    const k1 = PHYSICAL_KEYS[1];
    const k2 = PHYSICAL_KEYS[2];
    const k3 = PHYSICAL_KEYS[3];

    // Unknown mode on keyboard -> left alone in travelLeft AND protects advanced group on that key.
    now.profiles[0].travel[k0.id] = { ...now.profiles[0].travel[k0.id], mode: 9 as Performance['mode'] };
    const srcLeave = toSource(now);
    srcLeave.profiles[0].travel![k0.id] = { ...srcLeave.profiles[0].travel![k0.id], mode: 1, normalPress: 1.5 };
    srcLeave.profiles[0].advanced![k0.id] = { mode: 1, row: k0.row, col: k0.col, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    const rLeave = planBoard(srcLeave, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx);
    expect(rLeave.ok).toBe(true);
    if (rLeave.ok) {
      expect(rLeave.plan.profiles[0].travelLeft).toEqual([k0.id]);
      expect(rLeave.plan.profiles[0].advancedLeft).toEqual([k0.id]);
      expect(rLeave.plan.profiles[0].travel[k0.id]).toBeUndefined();
    }

    // Unknown mode in source on a known-mode key -> refused.
    const badMode = toSource(now);
    badMode.profiles[0].travel![k1.id].mode = 9;
    expectRefused(planBoard(badMode, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx), 'bad_travel_mode', 'advanced');

    // Mode 2 refused when intervalRt: false and cur.mode !== 2; allowed when intervalRt: true or cur.mode === 2.
    const m2 = toSource(now);
    m2.profiles[0].travel![k1.id].mode = 2;
    expectRefused(planBoard(m2, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx), 'mode2_unsupported', 'advanced');
    expect(planBoard(m2, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, { ...proCtx, intervalRt: true }).ok).toBe(true);

    // Below minimum (0.005 < 0.01 on Pro), negative, and above range (3.5 > 3.4 on Pro, including normalRelease) -> refused.
    // Standard mode (0) allows rtPress: 0 while RT mode (1) refuses it.
    const belowMin = toSource(now);
    belowMin.profiles[0].travel![k1.id].rtPress = 0.005;
    expectRefused(planBoard(belowMin, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx), 'travel_below_min', 'advanced');

    const mode0RtZero = toSource(now);
    mode0RtZero.profiles[0].travel![k1.id] = { ...mode0RtZero.profiles[0].travel![k1.id], mode: 0, normalPress: 1.5, rtPress: 0, rtRelease: 0 };
    expect(planBoard(mode0RtZero, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx).ok).toBe(true);

    const negDist = toSource(now);
    negDist.profiles[0].travel![k1.id].pressDeadStroke = -0.1;
    expectRefused(planBoard(negDist, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx), 'bad_travel_distance', 'advanced');

    const overMax = toSource(now);
    overMax.profiles[0].travel![k1.id].normalPress = 3.5;
    expectRefused(planBoard(overMax, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx), 'bad_travel_distance', 'advanced');

    const overRel = toSource(now);
    overRel.profiles[0].travel![k1.id].normalPress = 1.8;
    overRel.profiles[0].travel![k1.id].normalRelease = 3.6;
    expectRefused(planBoard(overRel, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx), 'bad_travel_distance', 'advanced');

    // Half-µm rounding: 1.2345 mm encodes to 1235 µm (1.235 mm). expectedAfter quantizes to 1.235 and diffSection matches!
    const halfUm = toSource(now);
    halfUm.profiles[0].travel![k2.id].normalPress = 1.2345;
    const rHalf = planBoard(halfUm, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, proCtx);
    expect(rHalf.ok).toBe(true);
    if (rHalf.ok) {
      const exp = expectedAfter(now, rHalf.plan, proCtx);
      expect(exp.profiles[0].travel[k2.id].normalPress).toBe(1.235);
      expect(exp.profiles[0].travel[k2.id].normalRelease).toBe(1.235);
      const got = structuredClone(exp);
      got.profiles[0].travel[k2.id].normalPress = 1.235;
      expect(diffSection('advanced', 0, exp, got, proCtx)).toEqual([]);
    }

    // travelWrites merges wanted into fresh sensor fields (including changed `axis` after an advanced write), skips equal keys.
    const fresh = structuredClone(now.profiles[0].travel);
    fresh[k2.id] = { ...fresh[k2.id], axis: 7, mode: 0, normalPress: 2.0, normalRelease: 2.0 };
    const tw = travelWrites(
      {
        [k2.id]: { mode: 1, normalPress: 1.5, normalRelease: 1.5, rtFirstTouch: 0.8, rtPress: 0.2, rtRelease: 0.2, pressDeadStroke: 0.1, releaseDeadStroke: 0.1 },
        [k3.id]: { ...fresh[k3.id] }, // equal to fresh -> skipped
      },
      fresh,
      proCtx,
    );
    expect(tw.ok).toBe(true);
    if (tw.ok) {
      expect(tw.writes).toHaveLength(1);
      expect(tw.writes[0].id).toBe(k2.id);
      expect(tw.writes[0].next.axis).toBe(7);
      expect(tw.writes[0].next.axisV2Id).toBe(fresh[k2.id].axisV2Id);
      expect(tw.writes[0].next.calibrate).toBe(fresh[k2.id].calibrate);
      expect(tw.writes[0].next.mode).toBe(1);
      expect(tw.writes[0].next.normalPress).toBe(1.5);
    }

    // travelWrites refuses unknown key, missing fresh, unknown mode in fresh, mode 2 without intervalRt, below-min, over-max.
    const twBad = travelWrites({
      [k0.id]: { ...fresh[k1.id], normalPress: 1.5 },
      [k1.id]: { ...fresh[k1.id], mode: 2 },
      [k2.id]: { ...fresh[k2.id], normalPress: 0.005 },
      [k3.id]: { ...fresh[k3.id], normalPress: 3.9 },
      99: { ...fresh[k1.id] },
    }, fresh, proCtx);
    expect(twBad.ok).toBe(false);
    if (!twBad.ok) {
      const codes = new Set(twBad.refusals.map((r) => r.code));
      expect(codes).toEqual(new Set(['unknown_travel_mode', 'mode2_unsupported', 'travel_below_min', 'bad_travel_distance', 'unknown_key']));
    }
  });
});

describe('boardPlan: macros, lighting, profile name & settings', () => {
  it('plans macros: clears, hold/click storedRepeat, validation, total capacity across all 16 slots, and exact repeatCount diff', async () => {
    const { board: now, ctx } = await readMock('max');
    const sel: Selection = { kind: 'restore', targets: [], macros: true, settings: false };

    // Clear slot 0 (which has 6 actions on mock), write slot 1 (hold mode 4 -> repeatCount 65535), write slot 2 (click mode 0, repeatCount 0 -> 1).
    const src = toSource(now);
    src.macros![0] = { meta: { id: 0, valid: false, actionCount: 0, repeatCount: 1, mode: 0 }, actions: [] };
    src.macros![1] = { meta: { id: 1, valid: true, actionCount: 2, repeatCount: 5, mode: 4 }, actions: makeActions(2) };
    src.macros![2] = { meta: { id: 2, valid: true, actionCount: 2, repeatCount: 0, mode: 0 }, actions: makeActions(2) };

    const res = planBoard(src, now, sel, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.macros.map((m) => m.id)).toEqual([0, 1, 2]);
    expect(res.plan.macros[0].meta).toMatchObject({ id: 0, valid: true, actionCount: 0 });
    expect(res.plan.macros[0].actions).toEqual([]);
    expect(res.plan.macros[1].meta.repeatCount).toBe(0xffff);
    expect(res.plan.macros[2].meta.repeatCount).toBe(1);
    assertAllFramesSafe(res.plan, now, ctx);

    // Exact capacity boundary: 16 slots + 944 actions = 960 passes; 945 refuses with macro_capacity.
    const capOk = toSource(now);
    capOk.macros![0] = { meta: { id: 0, valid: true, actionCount: 500, repeatCount: 1, mode: 0 }, actions: makeActions(500) };
    capOk.macros![1] = { meta: { id: 1, valid: true, actionCount: 444, repeatCount: 1, mode: 0 }, actions: makeActions(444) };
    expect(planBoard(capOk, now, sel, ctx).ok).toBe(true);

    const capOver = structuredClone(capOk);
    capOver.macros![1] = { meta: { id: 1, valid: true, actionCount: 445, repeatCount: 1, mode: 0 }, actions: makeActions(445) };
    expectRefused(planBoard(capOver, now, sel, ctx), 'macro_capacity', 'macros');

    // Existing unchanged slot + newly added slot exceeding capacity -> refused.
    const nowBig = structuredClone(now);
    nowBig.macros[0] = { meta: { id: 0, valid: true, actionCount: 500, repeatCount: 1, mode: 0 }, actions: makeActions(500) };
    const srcAdd = toSource(nowBig);
    srcAdd.macros![1] = { meta: { id: 1, valid: true, actionCount: 445, repeatCount: 1, mode: 0 }, actions: makeActions(445) };
    expectRefused(planBoard(srcAdd, nowBig, sel, ctx), 'macro_capacity', 'macros');

    // Clearing a slot on an already-over-capacity board to bring it within capacity -> allowed.
    const nowOver = structuredClone(nowBig);
    nowOver.macros[1] = { meta: { id: 1, valid: true, actionCount: 500, repeatCount: 1, mode: 0 }, actions: makeActions(500) };
    const srcShrink = toSource(nowOver);
    srcShrink.macros![1] = { meta: { id: 1, valid: false, actionCount: 0, repeatCount: 1, mode: 0 }, actions: [] };
    expect(planBoard(srcShrink, nowOver, sel, ctx).ok).toBe(true);

    // Duplicate macro slot id and out-of-range macro id -> refused.
    const dupMac = toSource(now);
    dupMac.macros!.push(structuredClone(dupMac.macros![0]));
    expectRefused(planBoard(dupMac, now, sel, ctx), 'duplicate_macro_id', 'macros');
    const badIdMac = toSource(now);
    badIdMac.macros![15].meta.id = 16;
    expectRefused(planBoard(badIdMac, now, sel, ctx), 'bad_macro_slot', 'macros');

    // Invalid repeatCount (-1, 1.5, 70000), invalid mode (6), delay 0, blocked keycode -> refused.
    for (const badRepeat of [-1, 1.5, 70000]) {
      const s = toSource(now);
      s.macros![1] = { meta: { id: 1, valid: true, actionCount: 1, repeatCount: badRepeat, mode: 0 }, actions: makeActions(1) };
      expectRefused(planBoard(s, now, sel, ctx), 'bad_macro_repeat', 'macros');
    }
    const badAction = toSource(now);
    badAction.macros![1] = { meta: { id: 1, valid: true, actionCount: 1, repeatCount: 1, mode: 0 }, actions: [{ down: true, delay: 0, keycode: 0x04 }] };
    expectRefused(planBoard(badAction, now, sel, ctx), 'invalid_macro', 'macros');

    // diffSection catches repeatCount mismatches that storedRepeat would have masked (1 vs 0, 65535 vs 1).
    const want = expectedAfter(now, res.plan, ctx);
    const badGot1 = structuredClone(want);
    badGot1.macros[2].meta.repeatCount = 0; // storedRepeat(0) === 1, MUST NOT mask!
    expect(diffSection('macros', null, want, badGot1, ctx)).toEqual([{ section: 'macros', profile: null, kind: 'macro', id: 2 }]);
    const badGot2 = structuredClone(want);
    badGot2.macros[1].meta.repeatCount = 1; // storedRepeat(mode 4, 1) === 65535, MUST NOT mask!
    expect(diffSection('macros', null, want, badGot2, ctx)).toEqual([{ section: 'macros', profile: null, kind: 'macro', id: 1 }]);
  });

  it('plans lighting: mode counts (including modes=0), openMode rules, palette hue ignored, LED per-page diffing', async () => {
    const { board: now, ctx } = await readMock('max');
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };

    // Hue-only palette change and non-custom LED RGB change -> 0 writes!
    const noop = toSource(now);
    noop.profiles[0].lighting![0].palette[0].hue = 123;
    noop.profiles[0].lighting![0].leds[0] = { r: 1, g: 2, b: 3, custom: false };
    const rNoop = planBoard(noop, now, sel, ctx);
    expect(rNoop.ok && rNoop.plan.profiles[0].lighting).toEqual([]);

    // Change base, palette RGB, and 1 LED on page 2 of area 0 + 1 LED on page 2 of area 1.
    const src = toSource(now);
    src.profiles[0].lighting![0].base = { ...src.profiles[0].lighting![0].base, mode: 18, brightness: 60, open: false, openMode: 0 };
    src.profiles[0].lighting![0].palette[2] = { r: 10, g: 20, b: 30, hue: 0 };
    src.profiles[0].lighting![0].leds[30] = { r: 255, g: 128, b: 0, custom: true }; // page 2 (indices 30..44)
    src.profiles[0].lighting![1].leds[35] = { r: 0, g: 255, b: 64, custom: true };  // page 2 (indices 30..37)

    const res = planBoard(src, now, sel, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const ops = res.plan.profiles[0].lighting;
    expect(ops.map((o) => (o.type === 'leds' ? `${o.type}:${o.area}:${o.page}` : `${o.type}:${o.area}`))).toEqual([
      'base:0', 'palette:0', 'leds:0:2', 'leds:1:2',
    ]);
    assertAllFramesSafe(res.plan, now, ctx);

    // Area 0 mode 19 refused on Max (19 modes: 0..18), allowed on Pro (20 modes: 0..19).
    const m19 = toSource(now);
    m19.profiles[0].lighting![0].base.mode = 19;
    expectRefused(planBoard(m19, now, sel, ctx), 'bad_lighting_base', 'lighting');
    expect(planBoard(m19, now, sel, { ...ctx, areas: [{ modes: 20, leds: 126 }, ctx.areas[1]] }).ok).toBe(true);

    // modes === 0 (unreported): changing mode refused, changing brightness while keeping mode allowed!
    const ctxUnreported: BoardContext = { ...ctx, areas: [{ modes: 0, leds: 126 }, ctx.areas[1]] };
    const changeMode = toSource(now);
    changeMode.profiles[0].lighting![0].base.mode = 2;
    expectRefused(planBoard(changeMode, now, sel, ctxUnreported), 'bad_lighting_base', 'lighting');
    const changeBright = toSource(now);
    changeBright.profiles[0].lighting![0].base.brightness = 50;
    expect(planBoard(changeBright, now, sel, ctxUnreported).ok).toBe(true);

    // Invalid openMode (2 on area 0 when cur is 3), wrong LED count, bad LED byte, out-of-range base fields -> refused.
    const badOpen = toSource(now);
    badOpen.profiles[0].lighting![0].base.openMode = 2;
    expectRefused(planBoard(badOpen, now, sel, ctx), 'bad_lighting_base', 'lighting');

    // Keeping a non-standard openMode that the keyboard already has when changing brightness -> allowed.
    const nowCustomOpen = structuredClone(now);
    nowCustomOpen.profiles[0].lighting[0].base.openMode = 2;
    const srcKeepOpen = toSource(nowCustomOpen);
    srcKeepOpen.profiles[0].lighting![0].base.brightness = 55;
    expect(planBoard(srcKeepOpen, nowCustomOpen, sel, ctx).ok).toBe(true);

    for (const patch of [{ speed: 101 }, { direction: 2 }, { paletteIndex: 8 }] as Partial<LightingBase>[]) {
      const s = toSource(now);
      s.profiles[0].lighting![0].base = { ...s.profiles[0].lighting![0].base, ...patch };
      expectRefused(planBoard(s, now, sel, ctx), 'bad_lighting_base', 'lighting');
    }

    const badLedCount = toSource(now);
    badLedCount.profiles[0].lighting![1].leds.pop();
    expectRefused(planBoard(badLedCount, now, sel, ctx), 'bad_led_count', 'lighting');

    const badLedByte = toSource(now);
    badLedByte.profiles[0].lighting![0].leds[0] = { r: 256, g: 0, b: 0, custom: true };
    expectRefused(planBoard(badLedByte, now, sel, ctx), 'bad_led_record', 'lighting');

    const badPalLen = toSource(now);
    badPalLen.profiles[0].lighting![0].palette = badPalLen.profiles[0].lighting![0].palette.slice(0, PALETTE_SIZE - 1);
    expectRefused(planBoard(badPalLen, now, sel, ctx), 'bad_palette', 'lighting');

    const badPalByte = toSource(now);
    badPalByte.profiles[0].lighting![0].palette[0].r = 256;
    expectRefused(planBoard(badPalByte, now, sel, ctx), 'bad_palette', 'lighting');

    const dupArea = toSource(now);
    dupArea.profiles[0].lighting!.push(structuredClone(dupArea.profiles[0].lighting![0]));
    expectRefused(planBoard(dupArea, now, sel, ctx), 'duplicate_lighting_area', 'lighting');

    const badArea = toSource(now);
    badArea.profiles[0].lighting!.push({ ...structuredClone(badArea.profiles[0].lighting![0]), area: 2 });
    expectRefused(planBoard(badArea, now, sel, ctx), 'bad_lighting_area', 'lighting');
  });

  it('plans profile names (preserves trailing spaces, skips empty, refuses control chars & >32 UTF-8 bytes) and settings', async () => {
    const { board: now, ctx } = await readMock('max');
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: true }], macros: false, settings: true };

    // Trailing space (like real Pro names '配置一 ') preserved; exact 32 UTF-8 bytes accepted.
    const src = toSource(now);
    src.profiles[0].name = '配置一 ';
    src.settings = { systemMode: 0, rgbSleep: 30, shakeOptimization: false };
    const res = planBoard(src, now, sel, ctx);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.plan.profiles[0].name).toBe('配置一 ');
      expect(res.plan.settings).toEqual({ rgbSleep: 30, shakeOptimization: false });
      assertAllFramesSafe(res.plan, now, ctx);
    }

    // Exact 32 UTF-8 bytes accepted; 33 UTF-8 bytes refused; control char refused; empty name skipped.
    const exact32 = toSource(now);
    exact32.profiles[0].name = 'a'.repeat(32);
    expect(planBoard(exact32, now, sel, ctx).ok).toBe(true);

    const over32 = toSource(now);
    over32.profiles[0].name = '配'.repeat(11); // 33 UTF-8 bytes
    expectRefused(planBoard(over32, now, sel, ctx), 'name_too_long', 'name');

    const ctrl = toSource(now);
    ctrl.profiles[0].name = 'Tab\tName';
    expectRefused(planBoard(ctrl, now, sel, ctx), 'name_control_char', 'name');

    const emptyName = toSource(now);
    emptyName.profiles[0].name = '';
    const rEmpty = planBoard(emptyName, now, sel, ctx);
    expect(rEmpty.ok && rEmpty.plan.profiles[0].name).toBeNull();

    // Non-boolean shakeOptimization and out-of-range rgbSleep -> refused.
    const badShake = toSource(now);
    (badShake.settings as Record<string, unknown>).shakeOptimization = 1;
    expectRefused(planBoard(badShake, now, sel, ctx), 'bad_shake_optimization', 'settings');
    const negSleep = toSource(now);
    negSleep.settings!.rgbSleep = -1;
    expectRefused(planBoard(negSleep, now, sel, ctx), 'bad_rgb_sleep', 'settings');
  });
});

describe('boardPlan: diffSection & planPutBack', () => {
  it('planPutBack restores every writable difference per section and lists every unwritable item in cannot', async () => {
    const { board: before, ctx } = await readMock('max');
    const esc = keyByName('Esc');
    const q = keyByName('Q');
    const a = keyByName('A');
    const d = keyByName('D');
    const w = keyByName('W');

    // 1. Keymap: overwritten factory key -> cannot ('factory'); normal key -> put back!
    before.profiles[0].keymap[2][esc.id] = 0xf200;
    const nowKm = structuredClone(before);
    nowKm.profiles[0].keymap[2][esc.id] = 0x0004;
    nowKm.profiles[0].keymap[0][q.id] = 0x0005;
    const pbKm = planPutBack('keymap', 0, before, nowKm, ctx);
    expect(pbKm.cannot).toEqual([{ section: 'keymap', profile: 0, kind: 'keymap', layer: 2, id: esc.id, reason: 'factory' }]);
    expect(pbKm.plan.profiles[0].keymap).toEqual([{ layer: 0, id: q.id, code: before.profiles[0].keymap[0][q.id], was: 0x0005 }]);
    assertAllFramesSafe(pbKm.plan, nowKm, ctx);

    // Keymap profile=null (systemMode): puts back 0/1; refuses invalid before.systemMode.
    const nowMode = structuredClone(before);
    nowMode.settings.systemMode = 1;
    const pbMode = planPutBack('keymap', null, before, nowMode, ctx);
    expect(pbMode.cannot).toEqual([]);
    expect(pbMode.plan.mode).toEqual({ from: 1, to: 0 });

    // 2. Advanced: half-written SOCD left on `now` CAN be cleared/repaired back to `before`; READONLY in `before` goes to `cannot`.
    before.profiles[0].advanced[w.id] = { mode: 3, row: w.row, col: w.col, type: 'MT', keycodes: [4, 225], time: 200 };
    const nowAdv = structuredClone(before);
    // Half-written SOCD on A (partner D is NONE), while `before` had NONE on A and D.
    nowAdv.profiles[0].advanced[a.id] = { mode: 6, row: a.row, col: a.col, type: 'SOCD', pairedRow: d.row, pairedCol: d.col, keycodes: [4, 7], delay: 0, socdMode: 0 };
    // W's MT somehow overwritten to NONE on `now` -> cannot put back MT!
    nowAdv.profiles[0].advanced[w.id] = { mode: 0, row: w.row, col: w.col, type: 'NONE' };
    // Travel changed on Q.
    nowAdv.profiles[0].travel[q.id].normalPress = 0.5;
    const pbAdv = planPutBack('advanced', 0, before, nowAdv, ctx);
    expect(pbAdv.cannot).toEqual([{ section: 'advanced', profile: 0, kind: 'advanced', id: w.id, reason: 'readonly' }]);
    expect(pbAdv.plan.profiles[0].advanced).toEqual([{ type: 'clear', id: a.id }]);
    expect(pbAdv.plan.profiles[0].travel[a.id]).toBeDefined();
    expect(pbAdv.plan.profiles[0].travel[q.id]).toBeDefined();
    assertAllFramesSafe(pbAdv.plan, nowAdv, ctx);

    // Half-updated SOCD pair on Profile 1 (A has delay 10, D still has delay 0) -> repaired back to delay 0!
    const nowHalfSocd = structuredClone(before);
    const p1A = nowHalfSocd.profiles[1].advanced[a.id];
    if (p1A.type === 'SOCD') p1A.delay = 10;
    const pbHalfSocd = planPutBack('advanced', 1, before, nowHalfSocd, ctx);
    expect(pbHalfSocd.cannot).toEqual([]);
    expect(pbHalfSocd.plan.profiles[0].advanced).toHaveLength(1);
    expect(pbHalfSocd.plan.profiles[0].advanced[0].type).toBe('set');
    expect(diffSection('advanced', 1, before, expectedAfter(nowHalfSocd, pbHalfSocd.plan, ctx), ctx)).toEqual([]);

    // Unknown travel mode in `before` when `now` has known mode -> reported in `cannot` with 'unknownTravelMode'.
    const beforeUnkMode = structuredClone(before);
    beforeUnkMode.profiles[0].travel[q.id].mode = 9 as Performance['mode'];
    const pbUnkMode = planPutBack('advanced', 0, beforeUnkMode, before, ctx);
    expect(pbUnkMode.cannot).toEqual([{ section: 'advanced', profile: 0, kind: 'travel', id: q.id, reason: 'unknownTravelMode' }]);

    // 3. Macros: preserves before's exact repeatCount (even > 9999) and clears slots that were empty in `before`.
    before.macros[1] = { meta: { id: 1, valid: true, actionCount: 2, repeatCount: 12345, mode: 0 }, actions: makeActions(2) };
    const nowMac = structuredClone(before);
    nowMac.macros[1] = { meta: { id: 1, valid: true, actionCount: 2, repeatCount: 1, mode: 0 }, actions: makeActions(2) };
    nowMac.macros[2] = { meta: { id: 2, valid: true, actionCount: 2, repeatCount: 1, mode: 0 }, actions: makeActions(2) };
    const pbMac = planPutBack('macros', null, before, nowMac, ctx);
    expect(pbMac.cannot).toEqual([]);
    expect(pbMac.plan.macros.map((m) => [m.id, m.meta.actionCount, m.meta.repeatCount])).toEqual([
      [1, 2, 12345],
      [2, 0, 1],
    ]);
    const afterMac = expectedAfter(nowMac, pbMac.plan, ctx);
    expect(diffSection('macros', null, before, afterMac, ctx)).toEqual([]);
    assertAllFramesSafe(pbMac.plan, nowMac, ctx);

    // 4. Name: unencodable >32-byte name in `before` goes to `cannot` instead of silently truncating; empty name in `before` CAN be put back.
    const beforeWeirdName = structuredClone(before);
    beforeWeirdName.profiles[0].name = '\uFFFD'.repeat(32); // 96 UTF-8 bytes
    const nowName = structuredClone(before);
    nowName.profiles[0].name = 'Changed';
    const pbWeirdName = planPutBack('name', 0, beforeWeirdName, nowName, ctx);
    expect(pbWeirdName.plan.profiles).toEqual([]);
    expect(pbWeirdName.cannot).toHaveLength(1);
    expect(pbWeirdName.cannot[0]).toMatchObject({ section: 'name', profile: 0, kind: 'name' });

    const beforeEmptyName = structuredClone(before);
    beforeEmptyName.profiles[0].name = '';
    const pbEmptyName = planPutBack('name', 0, beforeEmptyName, nowName, ctx);
    expect(pbEmptyName.cannot).toEqual([]);
    expect(pbEmptyName.plan.profiles[0].name).toBe('');
    expect(diffSection('name', 0, beforeEmptyName, expectedAfter(nowName, pbEmptyName.plan, ctx), ctx)).toEqual([]);

    // 5. Lighting & Settings put-back.
    const nowLight = structuredClone(before);
    nowLight.profiles[0].lighting[0].base = { ...nowLight.profiles[0].lighting[0].base, brightness: 10 } satisfies LightingBase;
    nowLight.profiles[0].lighting[0].palette[0] = { r: 1, g: 2, b: 3, hue: 0 } satisfies PaletteEntry;
    nowLight.profiles[0].lighting[0].leds[0] = { r: 1, g: 2, b: 3, custom: true } satisfies LedRecord;
    const pbLight = planPutBack('lighting', 0, before, nowLight, ctx);
    expect(pbLight.cannot).toEqual([]);
    expect(diffSection('lighting', 0, before, expectedAfter(nowLight, pbLight.plan, ctx), ctx)).toEqual([]);
    assertAllFramesSafe(pbLight.plan, nowLight, ctx);

    const nowSet = structuredClone(before);
    nowSet.settings.rgbSleep = 45;
    nowSet.settings.shakeOptimization = !before.settings.shakeOptimization;
    const pbSet = planPutBack('settings', null, before, nowSet, ctx);
    expect(pbSet.cannot).toEqual([]);
    expect(diffSection('settings', null, before, expectedAfter(nowSet, pbSet.plan, ctx), ctx)).toEqual([]);
    assertAllFramesSafe(pbSet.plan, nowSet, ctx);
  });

  it('diffSection detects a single difference in every section and returns empty when equal', async () => {
    const { board: a, ctx } = await readMock('max');
    const b = structuredClone(a);
    const sections: [Section, number | null][] = [
      ['macros', null], ['settings', null], ['keymap', null],
      ['keymap', 0], ['advanced', 0], ['lighting', 0], ['name', 0],
    ];
    for (const [sec, prof] of sections) {
      expect(diffSection(sec, prof, a, b, ctx)).toEqual([]);
    }

    b.settings.systemMode = 1;
    expect(diffSection('keymap', null, a, b, ctx)).toEqual([{ section: 'keymap', profile: null, kind: 'systemMode' }]);
    expect(diffSection('settings', null, a, b, ctx)).toEqual([]);

    b.settings.rgbSleep = 5;
    b.settings.shakeOptimization = !a.settings.shakeOptimization;
    expect(diffSection('settings', null, a, b, ctx).map((d) => d.kind)).toEqual(['rgbSleep', 'shakeOptimization']);

    b.profiles[0].keymap[1][5] ^= 1;
    expect(diffSection('keymap', 0, a, b, ctx)).toEqual([{ section: 'keymap', profile: 0, kind: 'keymap', layer: 1, id: 5 }]);

    b.profiles[0].travel[7].rtPress = 0.25;
    b.profiles[0].advanced[8] = { mode: 1, row: PHYSICAL_KEYS[8].row, col: PHYSICAL_KEYS[8].col, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [1, 0, 0, 0], deadzones: [1, 2] };
    expect(diffSection('advanced', 0, a, b, ctx)).toEqual([
      { section: 'advanced', profile: 0, kind: 'advanced', id: 8 },
      { section: 'advanced', profile: 0, kind: 'travel', id: 7 },
    ]);

    b.profiles[0].lighting[1].base.speed = 11;
    b.profiles[0].lighting[1].palette[3].g ^= 1;
    b.profiles[0].lighting[1].leds[LED_RECORDS_PER_PACKET] = { r: 9, g: 8, b: 7, custom: true };
    expect(diffSection('lighting', 0, a, b, ctx)).toEqual([
      { section: 'lighting', profile: 0, kind: 'lightBase', area: 1 },
      { section: 'lighting', profile: 0, kind: 'palette', area: 1 },
      { section: 'lighting', profile: 0, kind: 'leds', area: 1, page: 1 },
    ]);

    b.profiles[0].name = 'Other';
    expect(diffSection('name', 0, a, b, ctx)).toEqual([{ section: 'name', profile: 0, kind: 'name' }]);
  });
});

// ------------------------------------------------------------------ Pure keyboard model + PRNG for R1, R3, R4

function makeRng(seed: number) {
  let s = seed >>> 0;
  const u32 = () => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    return s >>> 0;
  };
  return {
    u32,
    int: (max: number) => u32() % max,
    bool: (pct = 50) => (u32() % 100) < pct,
    pick: <T>(arr: readonly T[]): T => arr[u32() % arr.length],
  };
}

/** Three distinct post-reset travel records used by R3 so tests never rely on one assumed firmware default. */
const RESET_RECORDS: readonly Travel[] = [
  { mode: 0, normalPress: 2.0, normalRelease: 2.0, rtFirstTouch: 1.0, rtPress: 0.5, rtRelease: 0.5, pressDeadStroke: 0.1, releaseDeadStroke: 0.1 },
  { mode: 1, normalPress: 1.0, normalRelease: 1.0, rtFirstTouch: 1.0, rtPress: 0.3, rtRelease: 0.3, pressDeadStroke: 0.2, releaseDeadStroke: 0.2 },
  { mode: 0, normalPress: 0.5, normalRelease: 0.5, rtFirstTouch: 0.5, rtPress: 0.2, rtRelease: 0.2, pressDeadStroke: 0.0, releaseDeadStroke: 0.0 },
];

const KEY_BY_POS = new Map<string, PhysicalKey>(PHYSICAL_KEYS.map((k) => [`${k.row}:${k.col}`, k]));

interface PureModel {
  board: LiveBoard;
  /** Per-profile, per-key performance history seen by the transport (`perfSeen`). */
  seen: Map<string, Performance[]>;
}

function createPureModel(initial: LiveBoard): PureModel {
  const board = structuredClone(initial);
  const seen = new Map<string, Performance[]>();
  for (const p of board.profiles) {
    for (const k of PHYSICAL_KEYS) {
      seen.set(`${p.index}:${k.id}`, [{ ...p.travel[k.id] }]);
    }
  }
  return { board, seen };
}

function applyModelFrame(
  model: PureModel,
  profile: number | null,
  rawFrame: readonly number[],
  ctx: BoardContext,
  resetTemplate: Travel,
): void {
  checkFrame(rawFrame);
  const frame = new Uint8Array(64);
  for (let i = 0; i < rawFrame.length; i++) frame[i] = rawFrame[i];
  const [f, op, a, b, c] = frame;

  if (f === FAMILY.GLOBAL) {
    if (op === 0x03 && a === 0x04) {
      model.board.profiles[b].name = decodeProfileName(frame);
      return;
    }
    if (op === 0x04 && a === 0x02) {
      model.board.settings.systemMode = b;
      return;
    }
    if (op === 0x0d && a === 0x00) {
      model.board.settings.rgbSleep = read16(frame, 3);
      return;
    }
    if (op === 0x10 && a === 0x00) {
      model.board.settings.shakeOptimization = b === 1;
      return;
    }
    throw new Error(`unexpected global frame ${f} ${op} ${a}`);
  }
  if (f === FAMILY.MACRO) {
    if (op === 0x02) {
      const meta = decodeMacroMeta(frame);
      const slot = model.board.macros[meta.id];
      slot.meta = meta;
      if (meta.actionCount === 0) slot.actions = [];
      else slot.actions = slot.actions.slice(0, meta.actionCount);
      return;
    }
    if (op === 0x04) {
      const id = a;
      const page = b;
      const decoded = decodeMacroPage(frame);
      const slot = model.board.macros[id];
      const count = slot.meta.actionCount;
      while (slot.actions.length < count) slot.actions.push({ down: false, delay: 1, keycode: 0x04 });
      for (let i = 0; i < decoded.length && page * 15 + i < count; i++) {
        slot.actions[page * 15 + i] = decoded[i];
      }
      return;
    }
    throw new Error(`unexpected macro frame ${f} ${op}`);
  }

  if (profile === null) throw new Error(`profile-scoped frame ${f} ${op} with null profile`);
  const prof = model.board.profiles[profile];

  if (f === FAMILY.LAYOUT && op === 0x04) {
    const key = KEY_BY_POS.get(`${b}:${c}`)!;
    prof.keymap[a][key.id] = read16(frame, 5);
    return;
  }
  if (f === FAMILY.PERFORMANCE && op === 0x02) {
    const key = KEY_BY_POS.get(`${a}:${b}`)!;
    const next = decodePerformance(frame);
    const sKey = `${profile}:${key.id}`;
    const hist = model.seen.get(sKey) ?? [];
    const why = checkPerformanceWrite(next, hist, { intervalRt: ctx.intervalRt, boardIdHex: ctx.boardIdHex });
    if (why) throw new Error(`model checkPerformanceWrite failed on p${profile} k${key.id}: ${why}`);
    // Firmware ties normalRelease to normalPress on 04 02 writes.
    const stored: Performance = { ...next, normalRelease: next.normalPress };
    prof.travel[key.id] = stored;
    hist.push({ ...stored });
    model.seen.set(sKey, hist);
    return;
  }
  if (f === FAMILY.ADVANCED && op === 0x02) {
    const key = KEY_BY_POS.get(`${a}:${b}`)!;
    prof.advanced[key.id] = decodeAdvanced(frame);
    // Firmware resets travel and may change `axis` on every 06 02 write.
    const cur = prof.travel[key.id];
    const resetPerf: Performance = {
      ...cur,
      mode: resetTemplate.mode as PerfMode,
      normalPress: resetTemplate.normalPress,
      normalRelease: resetTemplate.normalPress,
      rtFirstTouch: resetTemplate.rtFirstTouch,
      rtPress: resetTemplate.rtPress,
      rtRelease: resetTemplate.rtRelease,
      pressDeadStroke: resetTemplate.pressDeadStroke,
      releaseDeadStroke: resetTemplate.releaseDeadStroke,
      axis: (cur.axis + 1) & 0xff,
    };
    prof.travel[key.id] = resetPerf;
    const sKey = `${profile}:${key.id}`;
    const hist = model.seen.get(sKey) ?? [];
    hist.push({ ...resetPerf });
    model.seen.set(sKey, hist);
    return;
  }
  if (f === FAMILY.LIGHTING) {
    if (op === 0x02 && b === 0x00) {
      prof.lighting[a].base = decodeLightingBase(frame);
      return;
    }
    if (op === 0x02 && b === 0x01) {
      prof.lighting[a].palette = decodePalette(frame);
      return;
    }
    if (op === 0x04) {
      const recs = decodeColors(frame);
      const leds = prof.lighting[a].leds;
      for (let i = 0; i < recs.length && b * LED_RECORDS_PER_PACKET + i < leds.length; i++) {
        leds[b * LED_RECORDS_PER_PACKET + i] = recs[i];
      }
      return;
    }
  }
  throw new Error(`unhandled frame ${f} ${op}`);
}

/** Runs `plan` on `model` using `travelWrites(..., before)` after each profile's advanced ops. */
function runPlanOnModel(
  model: PureModel,
  plan: BoardPlan,
  ctx: BoardContext,
  before: LiveBoard,
  resetTemplate: Travel,
): void {
  const all = framesOf(plan, model.board, ctx);
  // Run non-travel frames through `framesOf`, and run each profile's travel via `travelWrites(..., before)`.
  const travelByProfile = new Map<number, Record<number, Travel>>();
  for (const p of plan.profiles) {
    if (Object.keys(p.travel).length > 0) travelByProfile.set(p.index, p.travel);
  }
  const ranTravelFor = new Set<number>();

  const flushProfileTravel = (profIdx: number) => {
    if (ranTravelFor.has(profIdx)) return;
    const wanted = travelByProfile.get(profIdx);
    if (!wanted) return;
    ranTravelFor.add(profIdx);
    const fresh = model.board.profiles[profIdx].travel;
    const tw = travelWrites(wanted, fresh, ctx, before.profiles[profIdx].travel);
    expect(tw.ok, `travelWrites failed on profile ${profIdx}`).toBe(true);
    if (!tw.ok) return;
    for (const w of tw.writes) {
      applyModelFrame(model, profIdx, encodePerformance(ctx.keys[w.id], w.next), ctx, resetTemplate);
    }
  };

  for (const item of all) {
    if (item.section === 'advanced' && item.profile !== null && item.frame[0] === FAMILY.PERFORMANCE) {
      // Defer travel frames to `travelWrites` right after all `06 02` frames of that profile.
      flushProfileTravel(item.profile);
      continue;
    }
    applyModelFrame(model, item.profile, item.frame, ctx, resetTemplate);
  }
  for (const profIdx of travelByProfile.keys()) flushProfileTravel(profIdx);
}

describe('boardPlan: review findings R1 & rule checks', () => {
  it('rule line 11: type changes (DKS <-> MPT, DKS -> SOCD) emit clear before set', async () => {
    const { board: now, ctx } = await readMock('max');
    const q = keyByName('Q');
    const w = keyByName('W');
    const e = keyByName('E');
    const r = keyByName('R');
    now.profiles[0].advanced[q.id] = { mode: 1, row: q.row, col: q.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    now.profiles[0].advanced[w.id] = { mode: 2, row: w.row, col: w.col, type: 'MPT', keycodes: [0x04, 0x05, 0], depths: [0.5, 1.5, 2.5] };
    now.profiles[0].advanced[e.id] = { mode: 1, row: e.row, col: e.col, type: 'DKS', keycodes: [0x06, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };

    const src = toSource(now);
    // Q: DKS -> MPT, W: MPT -> DKS, E: DKS -> SOCD(E, R)
    src.profiles[0].advanced![q.id] = { mode: 2, row: q.row, col: q.col, type: 'MPT', keycodes: [0x04, 0x05, 0], depths: [0.5, 1.5, 2.5] };
    src.profiles[0].advanced![w.id] = { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    src.profiles[0].advanced![e.id] = { mode: 6, row: e.row, col: e.col, type: 'SOCD', pairedRow: r.row, pairedCol: r.col, keycodes: [0x08, 0x15], delay: 0, socdMode: 0 };
    src.profiles[0].advanced![r.id] = { mode: 6, row: r.row, col: r.col, type: 'SOCD', pairedRow: e.row, pairedCol: e.col, keycodes: [0x15, 0x08], delay: 0, socdMode: 0 };

    const res = planBoard(src, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const ops = res.plan.profiles[0].advanced;
    const clears = ops.filter((o) => o.type === 'clear').map((o) => o.id);
    const firstSet = ops.findIndex((o) => o.type === 'set');
    expect(clears).toEqual([q.id, w.id, e.id].sort((a, b) => a - b));
    expect(firstSet).toBe(3);
  });

  it('idempotency: re-planning from expectedAfter with unnormalized DKS mask yields 0 writes, and lone surrogate name is refused', async () => {
    const { board: now, ctx } = await readMock('max');
    const q = keyByName('Q');
    const src = toSource(now);
    src.profiles[0].advanced![q.id] = { mode: 1, row: q.row, col: q.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x09, 0, 0, 0], deadzones: [1.5, 3.0] };
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const r1 = planBoard(src, now, sel, ctx);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const after = expectedAfter(now, r1.plan, ctx);
    const r2 = planBoard(src, after, sel, ctx);
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(framesOf(r2.plan, after, ctx)).toEqual([]);

    const badSurr = toSource(now);
    badSurr.profiles[0].name = 'hi\uD800';
    expect(planBoard(badSurr, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: true }], macros: false, settings: false }, ctx).ok).toBe(false);
  });

  it('R1a/b/c: advanced op checks travel against a differing reset record; un-restorable present travel leaves group alone / goes to cannot; travelWrites honors before', async () => {
    const { board: now, ctx } = await readMock('pro');
    const oldProCtx: BoardContext = { ...ctx, rtPrecision: 0.01, intervalRt: false };
    const q = keyByName('Q');
    const a = keyByName('A');
    const d = keyByName('D');
    const w = keyByName('W');
    const e = keyByName('E');

    // 1. Key Q has mode 1 with rtFirstTouch = 0 (un-restorable after reset!).
    //    - Equal/missing source travel + new DKS on Q -> left alone in advancedLeft (NOT written, NOT refused!).
    now.profiles[0].travel[q.id] = { ...now.profiles[0].travel[q.id], mode: 1, rtFirstTouch: 0 };
    const srcKeep = toSource(now);
    srcKeep.profiles[0].advanced![q.id] = { mode: 1, row: q.row, col: q.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    const rKeep = planBoard(srcKeep, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, oldProCtx);
    expect(rKeep.ok).toBe(true);
    if (rKeep.ok) {
      expect(rKeep.plan.profiles[0].advanced).toEqual([]);
      expect(rKeep.plan.profiles[0].advancedLeft).toEqual([q.id]);
      expect(rKeep.plan.profiles[0].travel[q.id]).toBeUndefined();
    }

    //    - Pair SOCD(A, D) on Profile 1 where A has rtFirstTouch = 0 -> removing pair leaves WHOLE pair [A, D] alone!
    now.profiles[1].travel[a.id] = { ...now.profiles[1].travel[a.id], mode: 1, rtFirstTouch: 0 };
    const srcPair = toSource(now);
    srcPair.profiles[1].advanced![a.id] = { mode: 0, row: a.row, col: a.col, type: 'NONE' };
    srcPair.profiles[1].advanced![d.id] = { mode: 0, row: d.row, col: d.col, type: 'NONE' };
    const rPair = planBoard(srcPair, now, { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false }, oldProCtx);
    expect(rPair.ok).toBe(true);
    if (rPair.ok) {
      expect(rPair.plan.profiles[0].advanced).toEqual([]);
      expect(rPair.plan.profiles[0].advancedLeft).toEqual([a.id, d.id].sort((x, y) => x - y));
    }

    //    - Different source travel that ALSO fails against reset (normalPress changed, rtFirstTouch still 0) -> REFUSAL!
    const srcBadDiff = toSource(now);
    srcBadDiff.profiles[0].advanced![q.id] = { mode: 1, row: q.row, col: q.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    srcBadDiff.profiles[0].travel![q.id].normalPress = 1.5;
    expect(planBoard(srcBadDiff, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, oldProCtx).ok).toBe(false);

    // 2. R1b: planPutBack refuses to write an advanced op whose key's `before` travel cannot be restored after reset (goes to `cannot`).
    const damagedQ = structuredClone(now);
    damagedQ.profiles[0].advanced[q.id] = { mode: 1, row: q.row, col: q.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    const pbQ = planPutBack('advanced', 0, now, damagedQ, oldProCtx);
    expect(pbQ.plan.profiles).toEqual([]);
    expect(pbQ.cannot.some((c) => c.kind === 'advanced' && c.id === q.id)).toBe(true);

    // 3. R1c: Key W below app minimum (0.005 < 0.01 on Pro) and Key E with mode 2 on intervalRt=false:
    //    planBoard ALLOWS new DKS on both, and travelWrites(..., before) restores both after firmware reset!
    now.profiles[0].travel[w.id] = { ...now.profiles[0].travel[w.id], mode: 1, normalPress: 0.005, normalRelease: 0.005, rtFirstTouch: 0.005, rtPress: 0.005, rtRelease: 0.005 };
    now.profiles[0].travel[e.id] = { ...now.profiles[0].travel[e.id], mode: 2, rtFirstTouch: 0.5, rtPress: 0.2, rtRelease: 0.2 };
    const srcWE = toSource(now);
    srcWE.profiles[0].advanced![w.id] = { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    srcWE.profiles[0].advanced![e.id] = { mode: 1, row: e.row, col: e.col, type: 'DKS', keycodes: [0x05, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
    const rWE = planBoard(srcWE, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, oldProCtx);
    expect(rWE.ok).toBe(true);
    if (!rWE.ok) return;
    expect(rWE.plan.profiles[0].advanced).toHaveLength(2);
    for (const resetTpl of RESET_RECORDS) {
      const model = createPureModel(now);
      runPlanOnModel(model, rWE.plan, oldProCtx, now, resetTpl);
      expect(diffSection('advanced', 0, expectedAfter(now, rWE.plan, oldProCtx), model.board, oldProCtx)).toEqual([]);
      expect(model.board.profiles[0].travel[w.id].normalPress).toBe(0.005);
      expect(model.board.profiles[0].travel[e.id].mode).toBe(2);
    }
  });

  it('put-back names a key whose old travel can no longer be written, also without an advanced key on it', async () => {
    const { board: before, ctx } = await readMock('max');
    const q = keyByName('Q');
    const w = keyByName('W');
    before.profiles[0].travel[q.id] = { ...before.profiles[0].travel[q.id], mode: 1, rtFirstTouch: 0 };
    const now = structuredClone(before);
    now.profiles[0].travel[q.id].rtFirstTouch = 0.5;
    now.profiles[0].travel[w.id].normalPress = 1.7;
    const { plan, cannot } = planPutBack('advanced', 0, before, now, ctx);
    expect(cannot).toEqual([expect.objectContaining({ kind: 'travel', profile: 0, id: q.id, reason: 'guard' })]);
    expect(Object.keys(plan.profiles[0].travel).map(Number)).toEqual([w.id]);
  });
});

describe('boardPlan: R3 seeded property test (>= 1500 pairs) and R4 put-back property', () => {
  const VALID_KEYCODES = [0x04, 0x05, 0x06, 0x07, 0x08, 0x14, 0x1a, 0x16, 0x2c, 0x0106, 0x0506, 0xf101, 0x0000, 0x0001];
  const FACTORY_LIST = [...BLOCKED_KEYCODES];
  const BAD_KEYCODES = [0xf204, 0xf20c, 0x5310, 0x9999];
  const SUBSET_IDS = [0, 1, 2, 14, 15, 16, 17, 29, 30, 31, 58, 60]; // includes Esc, Q, W, E, A, S, D, Fn, arrows

  function randomDecodablePerf(rng: ReturnType<typeof makeRng>, base: Performance, allowBad: boolean): Performance {
    const modePick = allowBad ? rng.pick([0, 1, 2, 0, 1, 9, 255]) : rng.pick([0, 1, 2]);
    const dist = () => {
      if (!allowBad) return (100 + rng.int(2900)) / 1000;
      const k = rng.int(10);
      if (k === 0) return 0;
      if (k === 1) return 0.005;
      if (k === 2) return 1.2345;
      if (k === 3) return (3400 + rng.int(2000)) / 1000;
      return (10 + rng.int(3100)) / 1000;
    };
    const np = dist();
    return {
      ...base,
      axisRangeMax: allowBad && rng.bool(10) ? 0 : base.axisRangeMax,
      mode: modePick as PerfMode,
      normalPress: np,
      normalRelease: allowBad && rng.bool(20) ? dist() : np,
      rtFirstTouch: dist(),
      rtPress: dist(),
      rtRelease: dist(),
      pressDeadStroke: rng.bool(70) ? rng.int(300) / 1000 : dist(),
      releaseDeadStroke: rng.bool(70) ? rng.int(300) / 1000 : dist(),
    };
  }

  function randomAdvancedMap(rng: ReturnType<typeof makeRng>, keys: readonly PhysicalKey[], allowWild: boolean): Record<number, AdvancedRecord> {
    const recs: Record<number, AdvancedRecord> = {};
    for (const k of keys) recs[k.id] = { mode: 0, row: k.row, col: k.col, type: 'NONE' };
    const count = 1 + rng.int(4);
    const used = new Set<number>();
    for (let i = 0; i < count; i++) {
      const id = rng.pick(SUBSET_IDS);
      if (used.has(id)) continue;
      const k = keys[id];
      const kind = rng.int(allowWild ? 10 : 5);
      if (kind === 0) {
        used.add(id);
        const mask = allowWild && rng.bool(40) ? 0x09 : 0x01;
        recs[id] = { mode: 1, row: k.row, col: k.col, type: 'DKS', keycodes: [0x04, 0x05, 0, 0], travels: [mask, 0x04, 0, 0], deadzones: [1.0, 2.5] };
      } else if (kind === 1) {
        used.add(id);
        recs[id] = { mode: 2, row: k.row, col: k.col, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [0.5, 1.5, 2.5] };
      } else if (kind === 2 || kind === 3) {
        const id2 = rng.pick(SUBSET_IDS);
        if (id2 === id || used.has(id2)) continue;
        used.add(id);
        used.add(id2);
        const k2 = keys[id2];
        const delay = allowWild && rng.bool(20) ? 60 : rng.int(30);
        if (kind === 2) {
          const modeIdx = rng.int(4);
          const [m1, m2] = [[0, 0], [1, 2], [2, 1], [3, 3]][modeIdx];
          recs[id] = { mode: 6, row: k.row, col: k.col, type: 'SOCD', pairedRow: k2.row, pairedCol: k2.col, keycodes: [0x04, 0x07], delay, socdMode: m1 };
          // Sometimes create an asymmetric or half pair when allowWild.
          if (!allowWild || rng.bool(70)) {
            recs[id2] = { mode: 6, row: k2.row, col: k2.col, type: 'SOCD', pairedRow: k.row, pairedCol: k.col, keycodes: [0x07, 0x04], delay: allowWild && rng.bool(20) ? delay + 5 : delay, socdMode: m2 };
          }
        } else {
          recs[id] = { mode: 7, row: k.row, col: k.col, type: 'RS', pairedRow: k2.row, pairedCol: k2.col, keycodes: [0x04, 0x07], delay };
          if (!allowWild || rng.bool(75)) {
            recs[id2] = { mode: 7, row: k2.row, col: k2.col, type: 'RS', pairedRow: k.row, pairedCol: k.col, keycodes: [0x07, 0x04], delay };
          }
        }
      } else if (kind === 5) {
        used.add(id);
        recs[id] = { mode: 3, row: k.row, col: k.col, type: 'MT', keycodes: [0x04, 0xe1], time: 200 };
      } else if (kind === 6) {
        used.add(id);
        recs[id] = { mode: 4, row: k.row, col: k.col, type: 'TGL', keycode: 0x05, time: 100 };
      } else if (kind === 7) {
        used.add(id);
        recs[id] = { mode: 5, row: k.row, col: k.col, type: 'END', keycodes: [0x06, 0x07], delay: 50 };
      } else if (kind === 8) {
        used.add(id);
        recs[id] = { mode: 9 + rng.int(20), row: k.row, col: k.col, type: 'UNKNOWN', raw: [rng.int(256), rng.int(256)] };
      } else if (kind === 9) {
        used.add(id);
        recs[id] = { mode: 1, row: k.row, col: k.col, type: 'DKS', keycodes: [0x4100, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.5, 3.0] };
      }
    }
    return recs;
  }

  function mutateBoard(rng: ReturnType<typeof makeRng>, base: LiveBoard, ctx: BoardContext, allowWild: boolean): LiveBoard {
    const b = structuredClone(base);
    b.settings = {
      systemMode: allowWild && rng.bool(10) ? 5 : rng.int(2),
      rgbSleep: rng.pick([0, 5, 15, 60, 65535]),
      shakeOptimization: rng.bool(),
    };
    for (let slot = 0; slot < 4; slot++) {
      if (rng.bool(40)) {
        b.macros[slot] = { meta: { id: slot, valid: false, actionCount: 0, repeatCount: 1, mode: 0 }, actions: [] };
      } else {
        const mode = allowWild && rng.bool(15) ? 9 : rng.int(6);
        const n = 1 + rng.int(6);
        const actions: MacroAction[] = Array.from({ length: n }, () => ({
          down: rng.bool(),
          delay: allowWild && rng.bool(10) ? 0 : 1 + rng.int(500),
          keycode: allowWild && rng.bool(10) ? 0xf200 : rng.pick([0x04, 0x05, 0x06, 0x07, 0xe0]),
        }));
        b.macros[slot] = {
          meta: { id: slot, valid: true, actionCount: n, repeatCount: mode >= 4 ? 0xffff : 1 + rng.int(5), mode },
          actions,
        };
      }
    }
    for (const p of b.profiles) {
      p.name = allowWild && rng.bool(10)
        ? rng.pick(['bad\nname', 'é'.repeat(17), 'x\uD800'])
        : rng.pick(['', 'P' + p.index, '配置一 ', 'Alpha_' + rng.int(99)]);
      for (const id of SUBSET_IDS) {
        if (rng.bool(40)) {
          const layer = rng.int(LAYER_COUNT);
          if (allowWild && rng.bool(10)) p.keymap[layer][id] = rng.pick(BAD_KEYCODES);
          else if (rng.bool(12)) p.keymap[layer][id] = rng.pick(FACTORY_LIST);
          else {
            const code = rng.pick(VALID_KEYCODES);
            p.keymap[layer][id] = code;
            if (!allowWild) {
              if (code === 0xf101) {
                for (let l = layer + 1; l < LAYER_COUNT; l++) p.keymap[l][id] = 0x0001;
              } else {
                for (let l = 0; l < layer; l++) {
                  if (p.keymap[l][id] === 0xf101) p.keymap[layer][id] = 0x0001;
                }
              }
            }
          }
        }
        if (rng.bool(50)) {
          p.travel[id] = randomDecodablePerf(rng, p.travel[id], allowWild);
        }
      }
      p.advanced = randomAdvancedMap(rng, ctx.keys, allowWild);
      for (const area of [0, 1]) {
        const aState = p.lighting[area];
        const maxModes = ctx.areas[area].modes || 1;
        aState.base = {
          area,
          open: rng.bool(80),
          openMode: rng.bool(80) ? (area === 0 ? 3 : 1) : 0,
          mode: allowWild && rng.bool(10) ? maxModes + 2 : rng.int(maxModes),
          brightness: allowWild && rng.bool(10) ? 120 : rng.int(101),
          speed: rng.int(101),
          direction: rng.int(2),
          paletteIndex: rng.int(PALETTE_SIZE),
        };
        aState.base.open = aState.base.openMode !== 0;
        const pIdx = rng.int(PALETTE_SIZE);
        aState.palette[pIdx] = { r: rng.int(256), g: rng.int(256), b: rng.int(256), hue: rng.int(256) };
        const lIdx = rng.int(aState.leds.length);
        aState.leds[lIdx] = { r: rng.int(256), g: rng.int(256), b: rng.int(256), custom: rng.bool() };
      }
    }
    return b;
  }

  it('R3: 1500 seeded random pairs never throw, pass model execution with 3 travel reset records, checkFrame, copy isolation & idempotency', async () => {
    const maxData = await readMock('max');
    const proData = await readMock('pro');
    const rng = makeRng(0x20261225);
    const PAIRS = 1500;
    let okCount = 0;
    let refusedCount = 0;
    let copyOkCount = 0;
    let advOkCount = 0;

    for (let i = 0; i < PAIRS; i++) {
      const isPro = rng.bool(40);
      const baseData = isPro ? proData : maxData;
      const ctx: BoardContext = {
        ...baseData.ctx,
        intervalRt: rng.bool(65),
        rtPrecision: isPro ? 0.01 : 0.001,
        firmware: rng.bool(70) ? '1.1.3.0' : '1.1.2.0',
        areas: rng.bool(15) ? [{ modes: 0, leds: baseData.ctx.areas[0].leds }, baseData.ctx.areas[1]] : baseData.ctx.areas,
      };

      const bucket = i % 3;
      const now = mutateBoard(rng, baseData.board, ctx, bucket !== 0);
      let source: BoardSource;
      let sel: Selection;

      if (bucket === 1) {
        // Near-equal source (tests equal-comes-first + small targeted diffs, including copy).
        const isCopy = rng.bool(40);
        if (isCopy) {
          source = toSource(now);
          const from = rng.int(4);
          const to = (from + 1 + rng.int(3)) % 4;
          sel = { kind: 'copy', targets: [{ from, to, name: false }], macros: false, settings: false };
        } else {
          source = toSource(mutateBoard(rng, now, ctx, rng.bool(40)));
          const targets = [0, 1, 2, 3].filter(() => rng.bool(60)).map((slot) => ({ from: slot, to: slot, name: rng.bool(70) }));
          sel = { kind: 'restore', targets, macros: rng.bool(50), settings: rng.bool(50) };
        }
      } else if (bucket === 0) {
        // Clean/mostly-valid source with targeted edge cases (high ok rate).
        const srcBoard = mutateBoard(rng, baseData.board, ctx, rng.bool(25));
        source = toSource(srcBoard);
        if (rng.bool(20)) delete source.profiles[0].travel;
        if (rng.bool(20)) delete source.profiles[0].lighting;
        if (rng.bool(20)) delete source.macros;
        const isCopy = rng.bool(25);
        if (isCopy) {
          source = toSource(now);
          const from = rng.int(4);
          const to = (from + 1 + rng.int(3)) % 4;
          sel = { kind: 'copy', targets: [{ from, to, name: false }], macros: false, settings: false };
        } else {
          const slotCount = 1 + rng.int(4);
          const targets = Array.from({ length: slotCount }, (_, idx) => ({ from: idx, to: idx, name: rng.bool(60) }));
          sel = { kind: 'restore', targets, macros: rng.bool(60), settings: rng.bool(60) };
        }
      } else {
        // Wild/random source (includes invalid records, READONLY, half-pairs, unknown modes).
        const srcBoard = mutateBoard(rng, baseData.board, ctx, true);
        source = toSource(srcBoard);
        const targets = [0, 1].map((idx) => ({ from: idx, to: idx, name: rng.bool(50) }));
        sel = { kind: 'restore', targets, macros: rng.bool(50), settings: rng.bool(50) };
      }

      const res = planBoard(source, now, sel, ctx);
      if (!res.ok) {
        refusedCount++;
        expect(res.refusals.length).toBeGreaterThan(0);
        continue;
      }

      okCount++;
      const { plan } = res;
      if (sel.kind === 'copy') {
        copyOkCount++;
        expect(plan.mode).toBeNull();
        expect(plan.macros).toEqual([]);
        expect(plan.settings).toEqual({});
        expect(plan.profiles.map((p) => p.index)).toEqual([sel.targets[0].to]);
        expect(plan.profiles.some((p) => p.index === sel.targets[0].from)).toBe(false);
        expect(plan.profiles[0].name).toBeNull();
      }

      // Every frame passes checkFrame and touches no advancedLeft / travelLeft key.
      const frames = framesOf(plan, now, ctx);
      for (const { frame } of frames) expect(() => checkFrame(frame)).not.toThrow();
      for (const p of plan.profiles) {
        const leftAdv = new Set(p.advancedLeft);
        const leftTrv = new Set(p.travelLeft);
        for (const op of p.advanced) {
          const ids = op.type === 'clear' ? [op.id] : op.assignment.keys;
          for (const id of ids) expect(leftAdv.has(id)).toBe(false);
        }
        for (const idStr of Object.keys(p.travel)) expect(leftTrv.has(Number(idStr))).toBe(false);
      }

      const exp = expectedAfter(now, plan, ctx);
      const hasAdv = plan.profiles.some((p) => p.advanced.length > 0);
      if (hasAdv) advOkCount++;
      // Run on pure model with all 3 reset records (or 1 when no advanced ops run).
      const resets = hasAdv ? RESET_RECORDS : [RESET_RECORDS[0]];
      for (const resetTpl of resets) {
        const model = createPureModel(now);
        runPlanOnModel(model, plan, ctx, now, resetTpl);
        expect(diffSection('macros', null, exp, model.board, ctx)).toEqual([]);
        expect(diffSection('settings', null, exp, model.board, ctx)).toEqual([]);
        expect(diffSection('keymap', null, exp, model.board, ctx)).toEqual([]);
        for (let slot = 0; slot < PROFILE_SLOTS; slot++) {
          for (const sec of ['keymap', 'advanced', 'lighting', 'name'] as Section[]) {
            expect(diffSection(sec, slot, exp, model.board, ctx), `pair #${i} p${slot} ${sec}`).toEqual([]);
          }
          for (const k of ctx.keys) {
            const b = now.profiles[slot].travel[k.id];
            const a = model.board.profiles[slot].travel[k.id];
            expect(a.calibrate).toBe(b.calibrate);
            expect(a.axisV2Id).toBe(b.axisV2Id);
            expect(a.axisRangeMax).toBe(b.axisRangeMax);
            expect(a.axisCoefficient).toBe(b.axisCoefficient);
          }
        }
      }

      // Idempotency: re-planning from expectedAfter with the same selection yields 0 writes!
      const again = planBoard(source, exp, sel, ctx);
      expect(again.ok, `pair #${i} re-plan failed`).toBe(true);
      if (again.ok) {
        expect(framesOf(again.plan, exp, ctx), `pair #${i} re-plan emitted writes`).toEqual([]);
      }
    }

    expect(okCount).toBeGreaterThan(200);
    expect(refusedCount).toBeGreaterThan(200);
    expect(copyOkCount).toBeGreaterThan(40);
    expect(advOkCount).toBeGreaterThan(100);
  }, 20000);

  it('R4: stop the model after every frame of every section and run planPutBack -> equals before (empty cannot for writable before, exact cannot otherwise)', async () => {
    const { board: base, ctx: proBaseCtx } = await readMock('pro');
    const ctx: BoardContext = { ...proBaseCtx, rtPrecision: 0.01, intervalRt: false };
    const q = keyByName('Q');
    const w = keyByName('W');
    const e = keyByName('E');
    const a = keyByName('A');
    const s = keyByName('S');
    const d = keyByName('D');

    // Part 1: Clean `before` containing ONLY values the app can write (including R1 edge cases: 0.005 < min and mode 2 on intervalRt=false, empty name).
    const cleanBefore = structuredClone(base);
    cleanBefore.profiles[1].name = '';
    cleanBefore.profiles[1].travel[w.id] = { ...cleanBefore.profiles[1].travel[w.id], mode: 1, normalPress: 0.005, normalRelease: 0.005, rtFirstTouch: 0.005, rtPress: 0.005, rtRelease: 0.005 };
    cleanBefore.profiles[1].travel[a.id] = { ...cleanBefore.profiles[1].travel[a.id], mode: 2, rtFirstTouch: 0.6, rtPress: 0.2, rtRelease: 0.2 };
    cleanBefore.profiles[1].advanced[w.id] = { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [0x04, 0x05, 0, 0], travels: [0x01, 0x04, 0, 0], deadzones: [1.0, 2.5] };

    const cleanTarget = toSource(cleanBefore);
    cleanTarget.settings = { systemMode: 1, rgbSleep: 25, shakeOptimization: !cleanBefore.settings.shakeOptimization };
    cleanTarget.macros![0] = { meta: { id: 0, valid: false, actionCount: 0, repeatCount: 1, mode: 0 }, actions: [] };
    cleanTarget.macros![2] = { meta: { id: 2, valid: true, actionCount: 20, repeatCount: 3, mode: 0 }, actions: makeActions(20) }; // 2 pages!
    cleanTarget.profiles[1].keymap![0][q.id] = 0x0004;
    cleanTarget.profiles[1].keymap![1][w.id] = 0x0005;
    cleanTarget.profiles[1].keymap![2][e.id] = 0x0006;
    // Overlapping pair replacement SOCD(A,D) -> SOCD(D,S) + type change DKS(W) -> MPT(W) + new RS(Q,E) + travel changes!
    cleanTarget.profiles[1].advanced![w.id] = { mode: 2, row: w.row, col: w.col, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [0.5, 1.5, 2.5] };
    cleanTarget.profiles[1].advanced![a.id] = { mode: 0, row: a.row, col: a.col, type: 'NONE' };
    cleanTarget.profiles[1].advanced![d.id] = { mode: 6, row: d.row, col: d.col, type: 'SOCD', pairedRow: s.row, pairedCol: s.col, keycodes: [0x07, 0x16], delay: 5, socdMode: 1 };
    cleanTarget.profiles[1].advanced![s.id] = { mode: 6, row: s.row, col: s.col, type: 'SOCD', pairedRow: d.row, pairedCol: d.col, keycodes: [0x16, 0x07], delay: 5, socdMode: 2 };
    cleanTarget.profiles[1].advanced![q.id] = { mode: 7, row: q.row, col: q.col, type: 'RS', pairedRow: e.row, pairedCol: e.col, keycodes: [0x14, 0x08], delay: 10 };
    cleanTarget.profiles[1].advanced![e.id] = { mode: 7, row: e.row, col: e.col, type: 'RS', pairedRow: q.row, pairedCol: q.col, keycodes: [0x08, 0x14], delay: 10 };
    cleanTarget.profiles[1].travel![q.id].normalPress = 1.4;
    cleanTarget.profiles[1].travel![s.id].normalPress = 1.6;
    cleanTarget.profiles[1].lighting![0].base.brightness = 33;
    cleanTarget.profiles[1].lighting![0].palette[1] = { r: 9, g: 8, b: 7, hue: 0 };
    cleanTarget.profiles[1].lighting![0].leds[0] = { r: 100, g: 50, b: 25, custom: true };
    cleanTarget.profiles[1].lighting![1].leds[35] = { r: 25, g: 50, b: 100, custom: true };
    cleanTarget.profiles[1].name = 'Renamed';

    const cleanRes = planBoard(cleanTarget, cleanBefore, { kind: 'restore', targets: [{ from: 1, to: 1, name: true }], macros: true, settings: true }, ctx);
    expect(cleanRes.ok).toBe(true);
    if (!cleanRes.ok) return;

    const allFrames = framesOf(cleanRes.plan, cleanBefore, ctx);
    const sectionOrder: [Section, number | null][] = [
      ['keymap', null], ['macros', null], ['keymap', 1], ['advanced', 1], ['lighting', 1], ['name', 1], ['settings', null],
    ];
    for (const [sec, prof] of sectionOrder) {
      const secFrames = allFrames.filter((f) => f.section === sec && f.profile === prof);
      expect(secFrames.length, `${sec}:${String(prof)} should have frames`).toBeGreaterThan(0);
      for (let stop = 1; stop <= secFrames.length; stop++) {
        for (const resetTpl of sec === 'advanced' ? RESET_RECORDS : [RESET_RECORDS[0]]) {
          const model = createPureModel(cleanBefore);
          for (let k = 0; k < stop; k++) {
            // For `04 02` after `06 02`, pass the model's current `axis` so the forward frame passes checkPerformanceWrite.
            const item = secFrames[k];
            let frame = item.frame;
            if (frame[0] === FAMILY.PERFORMANCE && frame[1] === 0x02 && prof !== null) {
              const key = KEY_BY_POS.get(`${frame[2]}:${frame[3]}`)!;
              const dec = decodePerformance(Uint8Array.from(frame));
              const cur = model.board.profiles[prof].travel[key.id];
              frame = encodePerformance(key, { ...dec, axis: cur.axis });
            }
            applyModelFrame(model, item.profile, frame, ctx, resetTpl);
          }
          const damaged = structuredClone(model.board);
          const { plan: pb, cannot } = planPutBack(sec, prof, cleanBefore, damaged, ctx);
          expect(cannot, `${sec}:${String(prof)} stop=${stop} had unexpected cannot`).toEqual([]);
          runPlanOnModel(model, pb, ctx, cleanBefore, resetTpl);
          expect(diffSection(sec, prof, cleanBefore, model.board, ctx), `${sec}:${String(prof)} stop=${stop}`).toEqual([]);
        }
      }
    }

    // Part 2: Mixed `before` with unwritable items (overwritten factory key 0xf200, READONLY MT, R1 rtFirstTouch=0, unencodable 96B name).
    const mixedBefore = structuredClone(cleanBefore);
    const esc = keyByName('Esc');
    mixedBefore.profiles[1].keymap[2][esc.id] = 0xf200; // factory key overwritten -> cannot
    mixedBefore.profiles[1].advanced[q.id] = { mode: 3, row: q.row, col: q.col, type: 'MT', keycodes: [4, 225], time: 200 };
    mixedBefore.profiles[1].travel[a.id] = { ...mixedBefore.profiles[1].travel[a.id], mode: 1, rtFirstTouch: 0 };
    mixedBefore.profiles[1].name = '\uFFFD'.repeat(32);

    const mixedDamaged = structuredClone(mixedBefore);
    mixedDamaged.profiles[1].keymap[2][esc.id] = 0x0004;
    mixedDamaged.profiles[1].keymap[0][q.id] = 0x0005;
    mixedDamaged.profiles[1].advanced[q.id] = { mode: 0, row: q.row, col: q.col, type: 'NONE' };
    mixedDamaged.profiles[1].advanced[a.id] = { mode: 0, row: a.row, col: a.col, type: 'NONE' };
    mixedDamaged.profiles[1].advanced[w.id] = { mode: 0, row: w.row, col: w.col, type: 'NONE' };
    mixedDamaged.profiles[1].name = 'Changed';

    for (const [sec, prof] of [['keymap', 1], ['advanced', 1], ['name', 1]] as [Section, number][]) {
      const model = createPureModel(mixedDamaged);
      const { plan: pb, cannot } = planPutBack(sec, prof, mixedBefore, mixedDamaged, ctx);
      expect(cannot.length).toBeGreaterThan(0);
      runPlanOnModel(model, pb, ctx, mixedBefore, RESET_RECORDS[0]);
      // Every remaining difference against `mixedBefore` must be accounted for in `cannot`!
      const rem = diffSection(sec, prof, mixedBefore, model.board, ctx);
      const keyOf = (x: { section: Section; profile: number | null; kind: string; id?: number; layer?: number; area?: number; page?: number }) =>
        `${x.section}:${x.profile}:${x.kind}:${x.id ?? ''}:${x.layer ?? ''}:${x.area ?? ''}:${x.page ?? ''}`;
      expect(rem.map(keyOf).sort()).toEqual(cannot.map(keyOf).sort());
      // And against expectedAfter(mixedDamaged, pb), 0 differences!
      expect(diffSection(sec, prof, expectedAfter(mixedDamaged, pb, ctx), model.board, ctx)).toEqual([]);
    }
  });
});

