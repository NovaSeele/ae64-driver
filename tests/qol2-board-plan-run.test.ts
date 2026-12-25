import { describe, expect, it } from 'vitest';
import {
  FAMILY, FIRMWARE_ROWS, LAYER_COUNT, MACRO_SLOTS, MockTransport, PHYSICAL_KEYS, SAVE_GROUP, supportsIntervalRt,
} from '../src/protocol';
import type {
  AdvancedRecord, Ae64Transport, LedRecord, MacroAction, Performance, PhysicalKey,
} from '../src/protocol';
import { checkFrame, isWriteCommand } from '../src/protocol/safety';
import { PROFILE_SLOTS, TRAVEL_FIELDS } from '../src/lib/boardState';
import type {
  AreaState, BoardContext, BoardSource, LiveBoard, LiveProfile, MacroState, SourceProfile, Travel,
} from '../src/lib/boardState';
import {
  diffSection, expectedAfter, framesOf, planBoard, planPutBack, travelWrites,
} from '../src/lib/boardPlan';
import type { BoardPlan, Section } from '../src/lib/boardPlan';

/**
 * Instant MockTransport that optionally simulates AE64 firmware resetting a key's travel (and changing `axis`)
 * whenever an advanced-key write (`06 02`) touches that key.
 */
class RunMock extends MockTransport {
  readonly resetTravelOnAdvanced: boolean;
  readonly mutateSwitchOnAdvanced?: { axisV2Id?: number; axisRangeMax?: number; axisCoefficient?: number; calibrate?: number };
  readonly protocolBytes?: readonly [number, number, number, number];
  readonly rtPrecisionUm?: number;
  readonly outLog: number[][] = [];

  constructor(opts: {
    seed?: 'max' | 'pro';
    keymapBanks?: boolean;
    resetTravelOnAdvanced?: boolean;
    mutateSwitchOnAdvanced?: { axisV2Id?: number; axisRangeMax?: number; axisCoefficient?: number; calibrate?: number };
    protocolBytes?: readonly [number, number, number, number];
    rtPrecisionUm?: number;
  } = {}) {
    super({ seed: opts.seed, keymapBanks: opts.keymapBanks, latencyMs: 0 });
    this.resetTravelOnAdvanced = Boolean(opts.resetTravelOnAdvanced);
    this.mutateSwitchOnAdvanced = opts.mutateSwitchOnAdvanced;
    this.protocolBytes = opts.protocolBytes;
    this.rtPrecisionUm = opts.rtPrecisionUm;
    this.onPacketRaw((dir, bytes) => {
      if (dir === 'out') this.outLog.push(Array.from(bytes));
    });
  }

  protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
    const req = Array.from(frame);
    if (this.protocolBytes && req[0] === FAMILY.DEVICE && req[1] === 0x01) {
      const out = new Uint8Array(64);
      out.set([0x01, 0x01, ...this.protocolBytes]);
      return Promise.resolve(out);
    }
    if (this.rtPrecisionUm !== undefined && req[0] === FAMILY.GLOBAL && req[1] === 0x0c && req[2] === 0x00) {
      const out = new Uint8Array(64);
      out.set([0x02, 0x0c, 0x00, this.rtPrecisionUm]);
      return Promise.resolve(out);
    }
    const reply = this.handle(req);
    if ((this.resetTravelOnAdvanced || this.mutateSwitchOnAdvanced) && req[0] === FAMILY.ADVANCED && req[1] === 0x02) {
      const row = req[2];
      const col = req[3];
      if (this.resetTravelOnAdvanced) {
        // Simulate firmware resetting the key's travel to standard 2.0 mm and toggling its `axis` byte.
        const cur = this.handle([FAMILY.PERFORMANCE, 0x01, row, col]);
        const nextAxis = (cur[19] + 1) & 0xff;
        const resetReq = [
          FAMILY.PERFORMANCE, 0x02, row, col,
          0,                  // mode 0 (Standard)
          0xd0, 0x07,         // normalPress 2.000 mm
          0xd0, 0x07,         // normalRelease 2.000 mm
          0xe8, 0x03,         // rtFirstTouch 1.000 mm
          0xf4, 0x01,         // rtPress 0.500 mm
          0xf4, 0x01,         // rtRelease 0.500 mm
          0x64, 0x00,         // pressDeadStroke 0.100 mm
          0x64, 0x00,         // releaseDeadStroke 0.100 mm
          nextAxis,           // firmware-owned axis byte changes
          cur[20], cur[21], cur[22], cur[23], cur[24], cur[25], cur[26],
        ];
        this.handle(resetReq);
      }
      if (this.mutateSwitchOnAdvanced) {
        const axMap = (this as unknown as {
          axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }>;
        }).axis;
        const ax = axMap.get(`${row}:${col}`);
        if (ax) {
          if (this.mutateSwitchOnAdvanced.calibrate !== undefined) ax.calibrate = this.mutateSwitchOnAdvanced.calibrate;
          if (this.mutateSwitchOnAdvanced.axisV2Id !== undefined) ax.axisV2Id = this.mutateSwitchOnAdvanced.axisV2Id;
          if (this.mutateSwitchOnAdvanced.axisRangeMax !== undefined) ax.axisRangeMax = this.mutateSwitchOnAdvanced.axisRangeMax;
          if (this.mutateSwitchOnAdvanced.axisCoefficient !== undefined) ax.axisCoefficient = this.mutateSwitchOnAdvanced.axisCoefficient;
        }
      }
    }
    return Promise.resolve(reply);
  }
}

async function readFullBoard(t: Ae64Transport): Promise<{ board: LiveBoard; ctx: BoardContext }> {
  const version = await t.getProtocolVersion();
  const info = await t.getDeviceInfo();
  const areasInfo = await t.getLightingAreas();
  const rtPrecision = await t.getRtPrecision();
  const macroSpace = await t.getMacroSpace();
  const prevProfile = await t.getActiveProfile();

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
  await t.setActiveProfile(prevProfile);

  const macros: MacroState[] = [];
  for (let slot = 0; slot < MACRO_SLOTS; slot++) {
    const meta = await t.getMacroMeta(slot);
    const actions = meta.valid && meta.actionCount > 0 ? await t.readMacroActions(slot, meta.actionCount) : [];
    macros.push({ meta, actions });
  }
  const settings = {
    systemMode: await t.getSystemMode(),
    rgbSleep: await t.getRgbSleep(),
    shakeOptimization: await t.getShakeOptimization(),
  };

  const ctx: BoardContext = {
    boardIdHex: info.boardIdHex,
    keys: PHYSICAL_KEYS,
    firmware: info.firmware,
    intervalRt: supportsIntervalRt(version),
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
    ...(board.macros !== null
      ? { macros: board.macros.map((m) => ({ meta: { ...m.meta }, actions: m.actions.map((a) => ({ ...a })) })) }
      : {}),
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

/**
 * Executes a BoardPlan against a real MockTransport using the exact write order of CODE-BRIEF-QOL2 §2.5:
 * mode -> macros -> per profile (keymap, advanced -> fresh travel read -> travelWrites, lighting, name) -> settings.
 */
async function executePlan(t: RunMock, plan: BoardPlan, ctx: BoardContext, before: LiveBoard): Promise<void> {
  const startProfile = await t.getActiveProfile();

  if (plan.mode !== null) {
    await t.setSystemMode(plan.mode.to);
  }

  if (plan.macros.length > 0) {
    for (const op of plan.macros) {
      await t.setMacroMeta(op.meta);
      if (op.actions.length > 0) await t.writeMacroActions(op.id, op.actions);
    }
    await t.commit(SAVE_GROUP.MACRO);
  }

  for (const p of plan.profiles) {
    const hasProfileWork = p.keymap.length > 0 || p.advanced.length > 0 || Object.keys(p.travel).length > 0
      || p.lighting.length > 0 || p.name !== null;
    if (!hasProfileWork) continue;

    await t.setActiveProfile(p.index);

    if (p.keymap.length > 0) {
      for (const k of p.keymap) await t.setKeycode(ctx.keys[k.id], k.code, k.layer);
      await t.commit(SAVE_GROUP.LAYOUT);
    }

    if (p.advanced.length > 0 || Object.keys(p.travel).length > 0) {
      if (p.advanced.length > 0) {
        for (const op of p.advanced) {
          if (op.type === 'clear') {
            await t.clearAdvanced(ctx.keys[op.id]);
          } else {
            const a = op.assignment;
            if (a.type === 'DKS') await t.setDks({ pos: ctx.keys[a.keys[0]], keycodes: [...a.keycodes], travels: [...a.travels], dbs: [...a.dbs] });
            else if (a.type === 'MPT') await t.setMpt({ pos: ctx.keys[a.keys[0]], keycodes: [...a.keycodes], depths: [...a.depths] });
            else if (a.type === 'SOCD') await t.setSocdPair({ first: ctx.keys[a.keys[0]], second: ctx.keys[a.keys[1]], keycodes: [...a.keycodes], delay: a.delay, mode: a.mode });
            else await t.setRappySnappyPair({ first: ctx.keys[a.keys[0]], second: ctx.keys[a.keys[1]], keycodes: [...a.keycodes], delay: a.delay });
          }
        }
        await t.commit(SAVE_GROUP.ADVANCED);
      }

      if (Object.keys(p.travel).length > 0) {
        // Fresh read after advanced ops (which reset travel on real firmware).
        const fresh: Record<number, Performance> = {};
        for (const idStr of Object.keys(p.travel)) {
          const id = Number(idStr);
          fresh[id] = await t.getPerformance(ctx.keys[id]);
        }
        const tw = travelWrites(p.travel, fresh, ctx, before.profiles[p.index].travel);
        expect(tw.ok, `travelWrites failed for profile ${p.index}`).toBe(true);
        if (tw.ok && tw.writes.length > 0) {
          for (const w of tw.writes) await t.setPerformance(ctx.keys[w.id], w.next);
          await t.commit(SAVE_GROUP.PERFORMANCE);
        }
      }
    }

    if (p.lighting.length > 0) {
      for (const op of p.lighting) {
        if (op.type === 'base') await t.setLightingBase(op.base);
        else if (op.type === 'palette') await t.setPalette(op.area, op.palette);
        else await t.writeLedPage(op.area, op.page, op.leds);
      }
      await t.commit(SAVE_GROUP.LIGHTING);
    }

    if (p.name !== null) {
      await t.setProfileName(p.index, p.name);
    }
  }

  if (plan.settings.rgbSleep !== undefined) await t.setRgbSleep(plan.settings.rgbSleep);
  if (plan.settings.shakeOptimization !== undefined) await t.setShakeOptimization(plan.settings.shakeOptimization);

  await t.setActiveProfile(startProfile);
}

/** Verifies every outgoing write frame in `log` passes `checkFrame` and only uses §2.5-allowed commands. */
function assertWriteLogSafe(log: readonly number[][]): void {
  const allowedWritePrefixes: readonly (readonly number[])[] = [
    [FAMILY.GLOBAL, 0x02],       // commit
    [FAMILY.GLOBAL, 0x03, 0x02], // setActiveProfile
    [FAMILY.GLOBAL, 0x03, 0x04], // setProfileName
    [FAMILY.GLOBAL, 0x04, 0x02], // setSystemMode
    [FAMILY.GLOBAL, 0x0d, 0x00], // setRgbSleep
    [FAMILY.GLOBAL, 0x10, 0x00], // setShakeOptimization
    [FAMILY.LAYOUT, 0x04],       // setKeycode
    [FAMILY.PERFORMANCE, 0x02],  // setPerformance
    [FAMILY.LIGHTING, 0x02],     // setLightingBase / setPalette
    [FAMILY.LIGHTING, 0x04],     // writeLedPage
    [FAMILY.ADVANCED, 0x02],     // set/clear advanced
    [FAMILY.MACRO, 0x02],        // setMacroMeta
    [FAMILY.MACRO, 0x04],        // writeMacroPage
  ];
  for (const frame of log) {
    expect(() => checkFrame(frame)).not.toThrow();
    expect(frame[0]).not.toBe(0x08);
    expect(frame[0]).not.toBe(0x10);
    if (!isWriteCommand(frame)) continue;
    const ok = allowedWritePrefixes.some((p) => p.every((b, i) => frame[i] === b));
    expect(ok, `unexpected write frame: ${frame.slice(0, 4).map((b) => b.toString(16).padStart(2, '0')).join(' ')}`).toBe(true);
  }
}

function assertSensorsUntouched(before: LiveBoard, after: LiveBoard): void {
  for (let p = 0; p < PROFILE_SLOTS; p++) {
    for (const k of PHYSICAL_KEYS) {
      const b = before.profiles[p].travel[k.id];
      const a = after.profiles[p].travel[k.id];
      expect(a.calibrate).toBe(b.calibrate);
      expect(a.axisV2Id).toBe(b.axisV2Id);
      expect(a.axisRangeMax).toBe(b.axisRangeMax);
      expect(a.axisCoefficient).toBe(b.axisCoefficient);
    }
  }
}

function assertAllSectionsEqual(want: LiveBoard, got: LiveBoard, ctx: BoardContext): void {
  expect(diffSection('macros', null, want, got, ctx)).toEqual([]);
  expect(diffSection('settings', null, want, got, ctx)).toEqual([]);
  expect(diffSection('keymap', null, want, got, ctx)).toEqual([]);
  for (let p = 0; p < PROFILE_SLOTS; p++) {
    for (const sec of ['keymap', 'advanced', 'lighting', 'name'] as Section[]) {
      expect(diffSection(sec, p, want, got, ctx), `profile ${p} section ${sec}`).toEqual([]);
    }
  }
}

function keyByName(name: string): PhysicalKey {
  return PHYSICAL_KEYS.find((k) => k.name === name)!;
}

describe('boardPlan run against MockTransport', () => {
  it.each(['max', 'pro'] as const)('full 4-profile round trip on %s (with firmware travel reset on advanced writes)', async (seed) => {
    const mock = new RunMock({ seed, resetTravelOnAdvanced: true });
    const { board: orig, ctx } = await readFullBoard(mock);
    const source = toSource(orig);

    // Mutate EVERY section across ALL 4 profiles, macros, and settings on the mock.
    const q = keyByName('Q');
    const w = keyByName('W');
    const a = keyByName('A');
    const s = keyByName('S');
    const d = keyByName('D');
    for (let p = 0; p < PROFILE_SLOTS; p++) {
      await mock.setActiveProfile(p);
      await mock.setProfileName(p, `Mutated ${p}`);
      await mock.setKeycode(q, 0x0004 + p, 0);
      await mock.setKeycode(w, 0x0008 + p, 1);
      const perfQ = await mock.getPerformance(q);
      await mock.setPerformance(q, { ...perfQ, mode: 0, normalPress: 1.1 + p * 0.2, normalRelease: 1.1 + p * 0.2 });
      const perfA = await mock.getPerformance(a);
      await mock.setPerformance(a, { ...perfA, mode: 1, rtFirstTouch: 0.4, rtPress: 0.2, rtRelease: 0.2 });
      if (p === 0) {
        await mock.setDks({ pos: w, keycodes: [0x04, 0x05, 0, 0], travels: [0x01, 0x04, 0, 0], dbs: [1.0, 2.5] });
      } else if (p === 1) {
        await mock.clearAdvanced(a);
        await mock.clearAdvanced(d);
        await mock.setMpt({ pos: s, keycodes: [0x04, 0x05, 0x06], depths: [0.5, 1.2, 2.5] });
      } else if (p === 2) {
        await mock.setRappySnappyPair({ first: a, second: d, keycodes: [0x04, 0x07], delay: 10 });
      }
      const b0 = await mock.getLightingBase(0);
      await mock.setLightingBase({ ...b0, mode: (b0.mode + 1) % ctx.areas[0].modes, brightness: 35, open: true, openMode: 3 });
      const pal0 = await mock.getPalette(0);
      pal0[1] = { r: 12, g: 34, b: 56, hue: 0 };
      await mock.setPalette(0, pal0);
      const leds0 = await mock.readLedMatrix(0);
      leds0[0] = { r: 255, g: 0, b: 128, custom: true };
      await mock.writeLedPage(0, 0, leds0.slice(0, 15));
      const leds1 = await mock.readLedMatrix(1);
      leds1[35] = { r: 0, g: 200, b: 255, custom: true };
      await mock.writeLedPage(1, 2, leds1.slice(30, 38));
    }
    await mock.setActiveProfile(0);
    await mock.setMacroMeta({ id: 0, valid: true, actionCount: 0, repeatCount: 1, mode: 0 });
    const acts: MacroAction[] = [{ down: true, delay: 25, keycode: 0x04 }, { down: false, delay: 15, keycode: 0x04 }];
    await mock.setMacroMeta({ id: 3, valid: true, actionCount: 2, repeatCount: 4, mode: 1 });
    await mock.writeMacroActions(3, acts);
    await mock.setRgbSleep(20);
    await mock.setShakeOptimization(!orig.settings.shakeOptimization);

    // Read mutated board, plan restore back to `orig`, check framesOf, execute, and verify.
    const { board: mutated } = await readFullBoard(mock);
    mock.outLog.length = 0;

    const res = planBoard(source, mutated, {
      kind: 'restore',
      targets: [0, 1, 2, 3].map((i) => ({ from: i, to: i, name: true })),
      macros: true,
      settings: true,
    }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const plannedFrames = framesOf(res.plan, mutated, ctx);
    expect(plannedFrames.length).toBeGreaterThan(0);
    for (const f of plannedFrames) expect(() => checkFrame(f.frame)).not.toThrow();

    await executePlan(mock, res.plan, ctx, mutated);
    assertWriteLogSafe(mock.outLog);

    const { board: restored } = await readFullBoard(mock);
    const want = expectedAfter(mutated, res.plan, ctx);
    assertAllSectionsEqual(want, restored, ctx);
    assertAllSectionsEqual(orig, restored, ctx);
    assertSensorsUntouched(orig, restored);

    // Second plan after round trip must yield 0 write frames!
    const res2 = planBoard(source, restored, {
      kind: 'restore',
      targets: [0, 1, 2, 3].map((i) => ({ from: i, to: i, name: true })),
      macros: true,
      settings: true,
    }, ctx);
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(framesOf(res2.plan, restored, ctx)).toEqual([]);
    await mock.close();
  });

  it('profile copy (FPS profile 1 -> Typing profile 2): copies keymap, advanced+travel, lighting; keeps target name; source untouched', async () => {
    const mock = new RunMock({ seed: 'max', resetTravelOnAdvanced: true });
    await mock.getProtocolVersion();
    await mock.getDeviceInfo();
    // Customize profile 1 lighting, travel (including mode 2), & keymap so every copied section has real diffs.
    await mock.setActiveProfile(1);
    const q = keyByName('Q');
    await mock.setKeycode(q, 0x0006, 0);
    const perfQ = await mock.getPerformance(q);
    await mock.setPerformance(q, { ...perfQ, mode: 2, rtFirstTouch: 0.7, rtPress: 0.2, rtRelease: 0.25 });
    const b0 = await mock.getLightingBase(0);
    await mock.setLightingBase({ ...b0, mode: 4, brightness: 65 });
    const leds1 = await mock.readLedMatrix(1);
    leds1[2] = { r: 255, g: 60, b: 0, custom: true };
    await mock.writeLedPage(1, 0, leds1.slice(0, 15));
    await mock.setActiveProfile(0);

    const { board: before, ctx } = await readFullBoard(mock);
    const source = toSource(before);
    mock.outLog.length = 0;

    const res = planBoard(source, before, {
      kind: 'copy',
      targets: [{ from: 1, to: 2, name: false }],
      macros: false,
      settings: false,
    }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBeNull();
    expect(res.plan.macros).toEqual([]);
    expect(res.plan.settings).toEqual({});
    expect(res.plan.profiles.map((p) => p.index)).toEqual([2]);
    expect(res.plan.profiles[0].name).toBeNull();

    await executePlan(mock, res.plan, ctx, before);
    assertWriteLogSafe(mock.outLog);

    const { board: after } = await readFullBoard(mock);
    const want = expectedAfter(before, res.plan, ctx);
    assertAllSectionsEqual(want, after, ctx);
    // Profile 2 now matches profile 1 in keymap, advanced+travel, and lighting, but kept its own name ('Typing').
    expect(after.profiles[2].name).toBe(before.profiles[2].name);
    const asTarget2 = structuredClone(before);
    asTarget2.profiles[2] = { ...structuredClone(before.profiles[1]), index: 2, name: before.profiles[2].name };
    expect(diffSection('keymap', 2, asTarget2, after, ctx)).toEqual([]);
    expect(diffSection('advanced', 2, asTarget2, after, ctx)).toEqual([]);
    expect(diffSection('lighting', 2, asTarget2, after, ctx)).toEqual([]);
    // Source profile 1 (and untouched profiles 0, 3) stayed identical!
    for (const untouched of [0, 1, 3]) {
      for (const sec of ['keymap', 'advanced', 'lighting', 'name'] as Section[]) {
        expect(diffSection(sec, untouched, before, after, ctx)).toEqual([]);
      }
    }
    assertSensorsUntouched(before, after);
    await mock.close();
  });

  it.each([true, false])('systemMode two-step restore (keymapBanks=%s): switches mode first, re-reads bank, re-plans, writes, verifies', async (keymapBanks) => {
    const mock = new RunMock({ seed: 'max', keymapBanks });
    await mock.getProtocolVersion();
    await mock.getDeviceInfo();
    // Take a backup while the keyboard is in macOS mode (systemMode = 1) with a custom key in macOS bank.
    const q = keyByName('Q');
    await mock.setSystemMode(1);
    await mock.setActiveProfile(0);
    await mock.setKeycode(q, 0x0005, 0);
    const { board: macBackup, ctx } = await readFullBoard(mock);
    const source = toSource(macBackup);

    // Now switch keyboard back to Windows mode (systemMode = 0) and change Q in macOS bank too.
    await mock.setKeycode(q, 0x0007, 0);
    await mock.setSystemMode(0);
    const { board: winNow } = await readFullBoard(mock);
    mock.outLog.length = 0;

    // Step 1: initial plan sees systemMode 0 -> 1.
    const sel = { kind: 'restore' as const, targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const p1 = planBoard(source, winNow, sel, ctx);
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.plan.mode).toEqual({ from: 0, to: 1 });

    // Step 2: switch mode FIRST, then re-read board in target mode and plan again.
    await mock.setSystemMode(p1.plan.mode!.to);
    expect(await mock.getSystemMode()).toBe(1);
    const { board: reReadInMac } = await readFullBoard(mock);
    const p2 = planBoard(source, reReadInMac, sel, ctx);
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(p2.plan.mode).toBeNull();
    expect(p2.plan.profiles[0].keymap).toEqual([{ layer: 0, id: q.id, code: 0x0005, was: 0x0007 }]);

    await executePlan(mock, p2.plan, ctx, reReadInMac);
    assertWriteLogSafe(mock.outLog);

    const { board: finalBoard } = await readFullBoard(mock);
    expect(finalBoard.settings.systemMode).toBe(1);
    expect(diffSection('keymap', null, macBackup, finalBoard, ctx)).toEqual([]);
    expect(diffSection('keymap', 0, macBackup, finalBoard, ctx)).toEqual([]);

    // When keymapBanks is true, Windows bank was never clobbered by macOS keymap writes!
    if (keymapBanks) {
      await mock.setSystemMode(0);
      expect(await mock.getKeycode(q, 0)).toBe(winNow.profiles[0].keymap[0][q.id]);
    }
    await mock.close();
  });

  it('partial v1 restore (advanced-only without travel) restores travel after firmware reset without touching other sections', async () => {
    const mock = new RunMock({ seed: 'max', resetTravelOnAdvanced: true });
    await mock.getProtocolVersion();
    await mock.getDeviceInfo();
    const w = keyByName('W');
    await mock.setActiveProfile(0);
    const origPerf = await mock.getPerformance(w);
    await mock.setPerformance(w, { ...origPerf, mode: 1, normalPress: 1.3, normalRelease: 1.3, rtFirstTouch: 0.6, rtPress: 0.15, rtRelease: 0.25 });

    const { board: before, ctx } = await readFullBoard(mock);
    const partialSource: BoardSource = {
      boardIdHex: before.boardIdHex,
      profiles: [{
        index: 0,
        name: '',
        advanced: {
          [w.id]: { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [0x04, 0x05, 0, 0], travels: [0x01, 0x04, 0, 0], deadzones: [1.0, 2.5] },
        },
      }],
    };
    mock.outLog.length = 0;

    const res = planBoard(partialSource, before, {
      kind: 'restore',
      targets: [{ from: 0, to: 0, name: true }],
      macros: true,
      settings: true,
    }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.profiles[0].advanced).toHaveLength(1);
    expect(res.plan.profiles[0].travelChanged).toEqual([]);
    expect(res.plan.profiles[0].travel[w.id]).toBeDefined();

    await executePlan(mock, res.plan, ctx, before);
    assertWriteLogSafe(mock.outLog);

    const { board: after } = await readFullBoard(mock);
    const want = expectedAfter(before, res.plan, ctx);
    assertAllSectionsEqual(want, after, ctx);
    // W kept its custom RT travel even though RunMock reset it on `06 02`!
    expect(after.profiles[0].travel[w.id].mode).toBe(1);
    expect(after.profiles[0].travel[w.id].rtPress).toBe(0.15);
    expect(after.profiles[0].travel[w.id].rtRelease).toBe(0.25);
    assertSensorsUntouched(before, after);
    await mock.close();
  });

  it('planPutBack restores every section cleanly on MockTransport after partial mid-section mutations', async () => {
    const mock = new RunMock({ seed: 'max', resetTravelOnAdvanced: true });
    const { board: before, ctx } = await readFullBoard(mock);
    const q = keyByName('Q');
    const a = keyByName('A');
    const d = keyByName('D');
    const s = keyByName('S');

    // Simulate half-finished writes in every section on Profile 1 (which starts with SOCD(A, D)) and global sections.
    await mock.setActiveProfile(1);
    await mock.setKeycode(q, 0x0009, 0);
    // Interrupted SOCD(A, D) -> SOCD(D, S) write: cleared A, wrote D -> S, stopped before writing S -> D (half-pair!).
    await mock.clearAdvanced(a);
    mock.handle([FAMILY.ADVANCED, 0x02, d.row, d.col, 6, s.row, s.col, 0x07, 0x00, 0x16, 0x00, 0, 0, 0]);
    const pQ = await mock.getPerformance(q);
    await mock.setPerformance(q, { ...pQ, normalPress: 0.4, normalRelease: 0.4 });
    const b0 = await mock.getLightingBase(0);
    await mock.setLightingBase({ ...b0, brightness: 15 });
    const leds0: LedRecord[] = (await mock.readLedMatrix(0)).slice(0, 15);
    leds0[0] = { r: 200, g: 10, b: 10, custom: true };
    await mock.writeLedPage(0, 0, leds0);
    await mock.setProfileName(1, 'Halfway');
    await mock.setMacroMeta({ id: 0, valid: true, actionCount: 2, repeatCount: 5, mode: 2 });
    await mock.writeMacroActions(0, [{ down: true, delay: 10, keycode: 0x04 }, { down: false, delay: 10, keycode: 0x04 }]);
    await mock.setRgbSleep(45);
    await mock.setShakeOptimization(!before.settings.shakeOptimization);
    await mock.setSystemMode(1);
    await mock.setActiveProfile(0);

    const { board: damaged } = await readFullBoard(mock);
    mock.outLog.length = 0;

    const steps: [Section, number | null][] = [
      ['keymap', null],
      ['macros', null],
      ['keymap', 1],
      ['advanced', 1],
      ['lighting', 1],
      ['name', 1],
      ['settings', null],
    ];
    for (const [sec, prof] of steps) {
      expect(diffSection(sec, prof, before, damaged, ctx).length, `${sec}:${String(prof)} should differ before put-back`).toBeGreaterThan(0);
      const { plan, cannot } = planPutBack(sec, prof, before, damaged, ctx);
      expect(cannot, `cannot for ${sec}:${String(prof)}`).toEqual([]);
      await executePlan(mock, plan, ctx, before);
    }
    assertWriteLogSafe(mock.outLog);

    const { board: putBack } = await readFullBoard(mock);
    assertAllSectionsEqual(before, putBack, ctx);
    assertSensorsUntouched(before, putBack);
    await mock.close();
  });

  it('keeps READONLY advanced, unknown travel mode, and unrestorable factory codes intact on MockTransport; put-back reports overwritten factory key in cannot', async () => {
    const mock = new RunMock({ seed: 'max', resetTravelOnAdvanced: true });
    await mock.getProtocolVersion();
    await mock.getDeviceInfo();
    const esc = keyByName('Esc');
    const q = keyByName('Q');
    const w = keyByName('W');
    const tab = keyByName('Tab');

    // Inject onto mock profile 0 (directly via handle/internals, as factory firmware can hold):
    // - Fn2·Esc = 0xf200 (factory reset keycode)
    // - W = MT (READONLY advanced record)
    // - Tab = unknown travel mode 9
    type MockInternals = {
      profiles: {
        keymap: number[][][];
        advanced: Map<string, number[]>;
        perf: Map<string, number[]>;
      }[];
    };
    const p0Raw = (mock as unknown as MockInternals).profiles[0];
    p0Raw.keymap[2][esc.row][esc.col] = 0xf200;
    p0Raw.advanced.set(`${w.row}:${w.col}`, [3, 0x04, 0x00, 0xe1, 0x00, 0xc8, 0x00]); // MT
    const tabPerf = p0Raw.perf.get(`${tab.row}:${tab.col}`)!.slice();
    tabPerf[0] = 9; // unknown mode 9
    p0Raw.perf.set(`${tab.row}:${tab.col}`, tabPerf);

    const { board: before, ctx } = await readFullBoard(mock);
    const source = toSource(before);
    source.profiles[0].keymap![2][esc.id] = 0x0004; // confirmed overwrite of factory key
    source.profiles[0].keymap![0][q.id] = 0x0005;   // normal keymap change
    source.profiles[0].keymap![2][q.id] = 0xf20a;   // factory code in source -> unrestorable
    source.profiles[0].advanced![w.id] = { mode: 0, row: w.row, col: w.col, type: 'NONE' }; // READONLY -> left alone
    source.profiles[0].travel![tab.id] = { ...source.profiles[0].travel![tab.id], mode: 1, normalPress: 1.5 }; // unknown mode on board -> left alone

    mock.outLog.length = 0;
    const res = planBoard(source, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.profiles[0].factory).toEqual([{ layer: 2, id: esc.id, code: 0x0004, factory: 0xf200 }]);
    expect(res.plan.left).toEqual([
      { section: 'keymap', profile: 0, kind: 'keymap', layer: 2, id: q.id, reason: 'factory_code' },
      { section: 'advanced', profile: 0, kind: 'advanced', id: w.id, reason: 'read_only' },
      { section: 'advanced', profile: 0, kind: 'travel', id: tab.id, reason: 'unknown_travel_mode' },
    ]);

    await executePlan(mock, res.plan, ctx, before);
    assertWriteLogSafe(mock.outLog);

    const { board: after } = await readFullBoard(mock);
    const want = expectedAfter(before, res.plan, ctx);
    assertAllSectionsEqual(want, after, ctx);
    expect(after.profiles[0].keymap[2][esc.id]).toBe(0x0004);
    expect(after.profiles[0].keymap[0][q.id]).toBe(0x0005);
    expect(after.profiles[0].keymap[2][q.id]).toBe(before.profiles[0].keymap[2][q.id]);
    expect(after.profiles[0].advanced[w.id].type).toBe('MT');
    expect(after.profiles[0].travel[tab.id].mode).toBe(9);

    // Put-back of keymap restores Q, and lists Fn2·Esc (0xf200) in `cannot` without trying to write 0xf200!
    const pb = planPutBack('keymap', 0, before, after, ctx);
    expect(pb.cannot).toEqual([{ section: 'keymap', profile: 0, kind: 'keymap', layer: 2, id: esc.id, reason: 'factory' }]);
    await executePlan(mock, pb.plan, ctx, before);
    assertWriteLogSafe(mock.outLog);

    const { board: afterPb } = await readFullBoard(mock);
    expect(afterPb.profiles[0].keymap[0][q.id]).toBe(before.profiles[0].keymap[0][q.id]);
    expect(afterPb.profiles[0].keymap[2][esc.id]).toBe(0x0004);
    expect(diffSection('keymap', 0, before, afterPb, ctx)).toEqual([{ section: 'keymap', profile: 0, kind: 'keymap', layer: 2, id: esc.id }]);
    await mock.close();
  });

  it('systemMode rollback via planPutBack when the second plan after switching mode refuses', async () => {
    const mock = new RunMock({ seed: 'max', keymapBanks: true });
    await mock.getProtocolVersion();
    await mock.getDeviceInfo();
    const { board: winBefore, ctx } = await readFullBoard(mock);
    const source = toSource(winBefore);
    source.settings!.systemMode = 1;
    // Exceed macro memory on the second plan so it refuses after switching mode.
    const actions500: MacroAction[] = Array.from({ length: 500 }, (_, i) => ({ down: i % 2 === 0, delay: 10, keycode: 0x04 }));
    source.macros![0] = { meta: { id: 0, valid: true, actionCount: 500, repeatCount: 1, mode: 0 }, actions: actions500 };
    source.macros![1] = { meta: { id: 1, valid: true, actionCount: 500, repeatCount: 1, mode: 0 }, actions: actions500 };

    // Step 1: mode is switched to 1, re-read, second plan refuses (macro_space).
    mock.outLog.length = 0;
    await mock.setSystemMode(1);
    const { board: inMac } = await readFullBoard(mock);
    const secondPlan = planBoard(source, inMac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: true, settings: false }, ctx);
    expect(secondPlan.ok).toBe(false);

    // Step 2: put mode back to 0 using planPutBack('keymap', null, winBefore, inMac, ctx).
    const pb = planPutBack('keymap', null, winBefore, inMac, ctx);
    expect(pb.cannot).toEqual([]);
    expect(pb.plan.mode).toEqual({ from: 1, to: 0 });
    await executePlan(mock, pb.plan, ctx, winBefore);
    assertWriteLogSafe(mock.outLog);

    const { board: rolledBack } = await readFullBoard(mock);
    expect(rolledBack.settings.systemMode).toBe(0);
    assertAllSectionsEqual(winBefore, rolledBack, ctx);
    await mock.close();
  });

  it('framesOf matches the exact write bytes BaseTransport sends across all sections and all 4 SOCD modes', async () => {
    const mock = new RunMock({ seed: 'max', resetTravelOnAdvanced: false });
    await mock.getProtocolVersion();
    await mock.getDeviceInfo();
    const { board: now, ctx } = await readFullBoard(mock);
    const source = toSource(now);

    const q = keyByName('Q');
    const w = keyByName('W');
    const e = keyByName('E');
    const r = keyByName('R');
    const tKey = keyByName('T');
    const y = keyByName('Y');
    const u = keyByName('U');
    const iKey = keyByName('I');
    const o = keyByName('O');
    const pKey = keyByName('P');

    // Exercise all 4 SOCD modes (0..3) on profile 0 + travel change on every touched key + keymap, lighting, name, macros, settings.
    const pairs: [PhysicalKey, PhysicalKey, [number, number]][] = [
      [q, w, [0, 0]], // mode 0: Last Override
      [e, r, [1, 2]], // mode 1: A priority
      [tKey, y, [2, 1]], // mode 2: B priority
      [u, iKey, [3, 3]], // mode 3: Neutral
    ];
    for (const [k1, k2, [m1, m2]] of pairs) {
      source.profiles[0].advanced![k1.id] = { mode: 6, row: k1.row, col: k1.col, type: 'SOCD', pairedRow: k2.row, pairedCol: k2.col, keycodes: [0x04, 0x05], delay: 5, socdMode: m1 };
      source.profiles[0].advanced![k2.id] = { mode: 6, row: k2.row, col: k2.col, type: 'SOCD', pairedRow: k1.row, pairedCol: k1.col, keycodes: [0x05, 0x04], delay: 5, socdMode: m2 };
      source.profiles[0].travel![k1.id].normalPress = 1.6;
      source.profiles[0].travel![k2.id].normalPress = 1.7;
    }
    source.profiles[0].keymap![0][o.id] = 0x0106; // Ctrl+C
    source.profiles[0].keymap![1][pKey.id] = 0x0004;
    source.profiles[0].lighting![0].base.brightness = 42;
    source.profiles[0].lighting![0].palette[1] = { r: 1, g: 2, b: 3, hue: 0 };
    source.profiles[0].lighting![0].leds[0] = { r: 10, g: 20, b: 30, custom: true };
    source.profiles[0].name = 'ExactBytes';
    source.macros![2] = { meta: { id: 2, valid: true, actionCount: 2, repeatCount: 3, mode: 0 }, actions: [{ down: true, delay: 10, keycode: 0x04 }, { down: false, delay: 10, keycode: 0x04 }] };
    source.settings!.rgbSleep = 12;
    source.settings!.shakeOptimization = !now.settings.shakeOptimization;

    const res = planBoard(source, now, { kind: 'restore', targets: [{ from: 0, to: 0, name: true }], macros: true, settings: true }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const pad64 = (bytes: readonly number[]) => Array.from({ length: 64 }, (_, idx) => bytes[idx] ?? 0);
    const expectedFrames = framesOf(res.plan, now, ctx).map((f) => pad64(f.frame));

    mock.outLog.length = 0;
    await executePlan(mock, res.plan, ctx, now);
    assertWriteLogSafe(mock.outLog);

    // Filter out read frames, profile switches (02 03 02), and commits (02 02): remaining write frames must equal framesOf byte-for-byte!
    const sentPlanWrites = mock.outLog.filter((f) => {
      if (!isWriteCommand(f)) return false;
      if (f[0] === FAMILY.GLOBAL && f[1] === 0x02) return false;
      if (f[0] === FAMILY.GLOBAL && f[1] === 0x03 && f[2] === 0x02) return false;
      return true;
    });
    expect(sentPlanWrites).toEqual(expectedFrames);

    const { board: after } = await readFullBoard(mock);
    assertAllSectionsEqual(expectedAfter(now, res.plan, ctx), after, ctx);
    await mock.close();
  });

  it('R2: R1 travel cases (RT=0, below min on Pro, mode 2 on old protocol) x (new, changed, removed adv) x (restore, copy, put-back) lose nothing on MockTransport', async () => {
    const q = keyByName('Q');
    type TravelCase = 'rtZero' | 'belowMin' | 'mode2Old';
    type AdvTransition = 'new' | 'changed' | 'removed';
    type OpKind = 'restore' | 'copy' | 'putBack';

    type MockInternals = {
      profiles: {
        perf: Map<string, number[]>;
        advanced: Map<string, number[]>;
      }[];
    };

    const setRawTravel = (mock: RunMock, profIdx: number, key: PhysicalKey, t: Travel) => {
      const rec = (mock as unknown as MockInternals).profiles[profIdx].perf;
      const k = `${key.row}:${key.col}`;
      const axis = rec.get(k)?.[15] ?? 0;
      const bytes = [
        t.mode,
        Math.round(t.normalPress * 1000) & 0xff, Math.round(t.normalPress * 1000) >>> 8,
        Math.round(t.normalRelease * 1000) & 0xff, Math.round(t.normalRelease * 1000) >>> 8,
        Math.round(t.rtFirstTouch * 1000) & 0xff, Math.round(t.rtFirstTouch * 1000) >>> 8,
        Math.round(t.rtPress * 1000) & 0xff, Math.round(t.rtPress * 1000) >>> 8,
        Math.round(t.rtRelease * 1000) & 0xff, Math.round(t.rtRelease * 1000) >>> 8,
        Math.round(t.pressDeadStroke * 1000) & 0xff, Math.round(t.pressDeadStroke * 1000) >>> 8,
        Math.round(t.releaseDeadStroke * 1000) & 0xff, Math.round(t.releaseDeadStroke * 1000) >>> 8,
        axis,
      ];
      rec.set(k, bytes);
    };

    const dksA = (k: PhysicalKey): AdvancedRecord => ({
      mode: 1, row: k.row, col: k.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.2, 2.8],
    });
    const dksB = (k: PhysicalKey): AdvancedRecord => ({
      mode: 1, row: k.row, col: k.col, type: 'DKS', keycodes: [0x05, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.0, 2.5],
    });
    const noneAdv = (k: PhysicalKey): AdvancedRecord => ({ mode: 0, row: k.row, col: k.col, type: 'NONE' });

    const cases: TravelCase[] = ['rtZero', 'belowMin', 'mode2Old'];
    const transitions: AdvTransition[] = ['new', 'changed', 'removed'];
    const ops: OpKind[] = ['restore', 'copy', 'putBack'];

    for (const tc of cases) {
      for (const tr of transitions) {
        for (const op of ops) {
          const mock = new RunMock({
            seed: 'pro',
            resetTravelOnAdvanced: true,
            protocolBytes: tc === 'mode2Old' ? [1, 2, 0, 0] : [1, 3, 0, 0],
            rtPrecisionUm: tc === 'belowMin' ? 10 : 1, // 0.01 mm vs 0.001 mm
          });
          await mock.getProtocolVersion();
          await mock.getDeviceInfo();

          // Target profile = 0, copy source profile = 2, test key = Q.
          const targetSlot = 0;
          const copyFromSlot = 2;

          // Seed initial advanced key on targetSlot (and copyFromSlot for copy).
          if (tr === 'changed' || tr === 'removed') {
            await mock.setActiveProfile(targetSlot);
            await mock.setDks({ pos: q, keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], dbs: [1.2, 2.8] });
          }
          if (op === 'copy') {
            await mock.setActiveProfile(copyFromSlot);
            if (tr === 'new') await mock.setDks({ pos: q, keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], dbs: [1.2, 2.8] });
            else if (tr === 'changed') await mock.setDks({ pos: q, keycodes: [0x05, 0, 0, 0], travels: [0x01, 0, 0, 0], dbs: [1.0, 2.5] });
            // tr === 'removed': copyFromSlot has NONE on Q.
          }
          await mock.setActiveProfile(targetSlot);

          // Inject the special R1 travel record onto targetSlot BEFORE the first getPerformance read
          // (matching a real keyboard that already held this record before the session started).
          const specialTravel: Travel = tc === 'rtZero'
            ? { mode: 1, normalPress: 2.0, normalRelease: 2.0, rtFirstTouch: 0, rtPress: 0, rtRelease: 0, pressDeadStroke: 0.1, releaseDeadStroke: 0.1 }
            : tc === 'belowMin'
              ? { mode: 1, normalPress: 0.005, normalRelease: 0.005, rtFirstTouch: 0.005, rtPress: 0.005, rtRelease: 0.005, pressDeadStroke: 0.1, releaseDeadStroke: 0.1 }
              : { mode: 2, normalPress: 1.5, normalRelease: 1.5, rtFirstTouch: 0.8, rtPress: 0.2, rtRelease: 0.2, pressDeadStroke: 0.1, releaseDeadStroke: 0.1 };
          setRawTravel(mock, targetSlot, q, specialTravel);
          if (op === 'copy') setRawTravel(mock, copyFromSlot, q, specialTravel);

          const { board: before, ctx } = await readFullBoard(mock);
          expect(ctx.intervalRt).toBe(tc !== 'mode2Old');
          expect(ctx.rtPrecision).toBe(tc === 'belowMin' ? 0.01 : 0.001);
          mock.outLog.length = 0;

          if (op === 'restore' || op === 'copy') {
            const source = toSource(before);
            if (op === 'restore') {
              source.profiles[targetSlot].advanced![q.id] = tr === 'new' ? dksA(q) : tr === 'changed' ? dksB(q) : noneAdv(q);
            }
            const sel = op === 'copy'
              ? { kind: 'copy' as const, targets: [{ from: copyFromSlot, to: targetSlot, name: false }], macros: false, settings: false }
              : { kind: 'restore' as const, targets: [{ from: targetSlot, to: targetSlot, name: false }], macros: false, settings: false };

            const res = planBoard(source, before, sel, ctx);
            expect(res.ok, `${tc}/${tr}/${op} planBoard failed`).toBe(true);
            if (!res.ok) continue;

            if (tc === 'rtZero') {
              expect(res.plan.profiles[0].advanced, `${tc}/${tr}/${op}`).toEqual([]);
              expect(res.plan.left, `${tc}/${tr}/${op}`).toEqual([
                { section: 'advanced', profile: targetSlot, kind: 'advanced', id: q.id, reason: 'travel_not_writable' },
              ]);
            } else {
              expect(res.plan.profiles[0].advanced.length, `${tc}/${tr}/${op}`).toBeGreaterThan(0);
              expect(res.plan.left, `${tc}/${tr}/${op}`).toEqual([]);
            }

            await executePlan(mock, res.plan, ctx, before);
            assertWriteLogSafe(mock.outLog);

            const { board: after } = await readFullBoard(mock);
            const exp = expectedAfter(before, res.plan, ctx);
            assertAllSectionsEqual(exp, after, ctx);
            // Nothing lost: travel equals before (and wanted)!
            expect(after.profiles[targetSlot].travel[q.id].mode, `${tc}/${tr}/${op}`).toBe(specialTravel.mode);
            expect(after.profiles[targetSlot].travel[q.id].normalPress, `${tc}/${tr}/${op}`).toBe(specialTravel.normalPress);
            expect(after.profiles[targetSlot].travel[q.id].rtFirstTouch, `${tc}/${tr}/${op}`).toBe(specialTravel.rtFirstTouch);
          } else {
            // Put-back: simulate the interrupted write (having already applied the advanced change + travel reset on mock).
            await mock.setActiveProfile(targetSlot);
            if (tr === 'new') await mock.setDks({ pos: q, keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], dbs: [1.2, 2.8] });
            else if (tr === 'changed') await mock.setDks({ pos: q, keycodes: [0x05, 0, 0, 0], travels: [0x01, 0, 0, 0], dbs: [1.0, 2.5] });
            else await mock.clearAdvanced(q);
            const { board: damaged } = await readFullBoard(mock);
            mock.outLog.length = 0;

            const { plan: pb, cannot } = planPutBack('advanced', targetSlot, before, damaged, ctx);
            if (tc === 'rtZero') {
              // R1b: cannot restore rtFirstTouch=0 after reset -> reported in `cannot`, advanced op NOT written!
              expect(pb.profiles.flatMap((p) => p.advanced), `${tc}/${tr}/putBack`).toEqual([]);
              expect(cannot.some((c) => c.kind === 'advanced' && c.id === q.id), `${tc}/${tr}/putBack`).toBe(true);
            } else {
              // R1b+c: belowMin and mode2Old CAN be put back cleanly with `before` passed to `travelWrites`!
              expect(cannot, `${tc}/${tr}/putBack`).toEqual([]);
              await executePlan(mock, pb, ctx, before);
              assertWriteLogSafe(mock.outLog);
              const { board: afterPb } = await readFullBoard(mock);
              expect(diffSection('advanced', targetSlot, before, afterPb, ctx), `${tc}/${tr}/putBack`).toEqual([]);
              expect(afterPb.profiles[targetSlot].travel[q.id].mode, `${tc}/${tr}/putBack`).toBe(specialTravel.mode);
              expect(afterPb.profiles[targetSlot].travel[q.id].normalPress, `${tc}/${tr}/putBack`).toBe(specialTravel.normalPress);
            }
          }

          await mock.close();
        }
      }
    }

    // Extra R2 check: copying a profile with valid travel (1.5 mm) onto a target holding rtFirstTouch=0 succeeds
    // and writes both the new advanced key and the wanted travel (1.5 mm); copying rtFirstTouch=0 onto valid travel refuses.
    {
      const mock = new RunMock({ seed: 'pro', resetTravelOnAdvanced: true });
      await mock.getProtocolVersion();
      await mock.getDeviceInfo();
      await mock.setActiveProfile(2);
      await mock.setDks({ pos: q, keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], dbs: [1.2, 2.8] });
      setRawTravel(mock, 0, q, { mode: 1, normalPress: 2.0, normalRelease: 2.0, rtFirstTouch: 0, rtPress: 0, rtRelease: 0, pressDeadStroke: 0.1, releaseDeadStroke: 0.1 });
      setRawTravel(mock, 2, q, { mode: 0, normalPress: 1.5, normalRelease: 1.5, rtFirstTouch: 1.0, rtPress: 0.3, rtRelease: 0.3, pressDeadStroke: 0.1, releaseDeadStroke: 0.1 });
      const { board: before, ctx } = await readFullBoard(mock);
      mock.outLog.length = 0;

      // Copy 0 (rtZero) -> 2 (valid): leaves Q's travel and DKS-clear alone instead of refusing; Q stays intact.
      const leftRes = planBoard(toSource(before), before, { kind: 'copy', targets: [{ from: 0, to: 2, name: false }], macros: false, settings: false }, ctx);
      expect(leftRes.ok).toBe(true);
      if (leftRes.ok) {
        expect(leftRes.plan.profiles[0].advanced).toEqual([]);
        expect(leftRes.plan.profiles[0].travel[q.id]).toBeUndefined();
        expect(leftRes.plan.left).toEqual([
          { section: 'advanced', profile: 2, kind: 'advanced', id: q.id, reason: 'travel_not_writable' },
          expect.objectContaining({ section: 'advanced', profile: 2, kind: 'travel', id: q.id }),
        ]);
      }

      // Copy 2 (valid 1.5 mm + DKS) -> 0 (rtZero): succeeds, target ends at wanted travel (1.5 mm) + DKS.
      const okRes = planBoard(toSource(before), before, { kind: 'copy', targets: [{ from: 2, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        await executePlan(mock, okRes.plan, ctx, before);
        assertWriteLogSafe(mock.outLog);
        const { board: after } = await readFullBoard(mock);
        assertAllSectionsEqual(expectedAfter(before, okRes.plan, ctx), after, ctx);
        expect(after.profiles[0].travel[q.id].mode).toBe(0);
        expect(after.profiles[0].travel[q.id].normalPress).toBe(1.5);
        expect(after.profiles[0].advanced[q.id].type).toBe('DKS');
      }
      await mock.close();
    }
  });

  it('repairs half-written SOCD and RS pairs on MockTransport after unplug without touching MT pairs', async () => {
    const a = keyByName('A');
    const d = keyByName('D');
    for (const pairType of ['SOCD', 'RS'] as const) {
      const modeByte = pairType === 'SOCD' ? 6 : 7;
      for (const keptHasPair of [false, true]) {
        const mock = new RunMock({ seed: 'max', resetTravelOnAdvanced: true });
        await mock.getProtocolVersion();
        await mock.getDeviceInfo();
        await mock.setActiveProfile(0);
        if (keptHasPair) {
          if (pairType === 'SOCD') await mock.setSocdPair({ first: a, second: d, keycodes: [0x04, 0x07], delay: 5, mode: 1 });
          else await mock.setRappySnappyPair({ first: a, second: d, keycodes: [0x04, 0x07], delay: 5 });
        }
        const { board: kept, ctx } = await readFullBoard(mock);
        const source = toSource(kept);

        // Leave only half A -> D on the keyboard, D empty (simulating unplug between the two frames).
        await mock.setActiveProfile(0);
        await mock.clearAdvanced(d);
        const halfFrame = pairType === 'SOCD'
          ? [FAMILY.ADVANCED, 0x02, a.row, a.col, modeByte, d.row, d.col, 0x04, 0x00, 0x07, 0x00, 5, 0, 1]
          : [FAMILY.ADVANCED, 0x02, a.row, a.col, modeByte, d.row, d.col, 0x04, 0x00, 0x07, 0x00, 5, 0];
        mock.handle(halfFrame);

        const { board: damaged } = await readFullBoard(mock);
        mock.outLog.length = 0;

        const res = planBoard(source, damaged, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
        expect(res.ok, `${pairType} keptHasPair=${keptHasPair}`).toBe(true);
        if (!res.ok) continue;
        expect(res.plan.left).toEqual([]);
        if (keptHasPair) {
          expect(res.plan.profiles[0].advanced).toHaveLength(1);
          expect(res.plan.profiles[0].advanced[0].type).toBe('set');
        } else {
          expect(res.plan.profiles[0].advanced).toEqual([{ type: 'clear', id: a.id }]);
        }

        await executePlan(mock, res.plan, ctx, damaged);
        assertWriteLogSafe(mock.outLog);
        const { board: after } = await readFullBoard(mock);
        assertAllSectionsEqual(kept, after, ctx);
        await mock.close();
      }
    }
  });

  it('restores switch fields mutated during an advanced write on MockTransport and reports changed calibrate', async () => {
    const w = keyByName('W');
    const mutations: { label: string; patch: { axisV2Id?: number; axisRangeMax?: number; axisCoefficient?: number; calibrate?: number }; writable: boolean }[] = [
      { label: 'axisV2Id', patch: { axisV2Id: 18560 }, writable: true },
      { label: 'axisRangeMax', patch: { axisRangeMax: 3000 }, writable: true },
      { label: 'axisCoefficient', patch: { axisCoefficient: 18000 }, writable: true },
      { label: 'calibrate', patch: { calibrate: 0 }, writable: false },
    ];

    for (const { label, patch, writable } of mutations) {
      const mock = new RunMock({ seed: 'max', resetTravelOnAdvanced: false, mutateSwitchOnAdvanced: patch });
      await mock.getProtocolVersion();
      await mock.getDeviceInfo();
      const { board: before, ctx } = await readFullBoard(mock);
      const source = toSource(before);
      source.profiles[0].advanced![w.id] = { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.0, 2.5] };
      mock.outLog.length = 0;

      const res = planBoard(source, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(res.ok, label).toBe(true);
      if (!res.ok) continue;

      await executePlan(mock, res.plan, ctx, before);
      assertWriteLogSafe(mock.outLog);

      const { board: after } = await readFullBoard(mock);
      const exp = expectedAfter(before, res.plan, ctx);
      if (writable) {
        // travelWrites put the switch triple back even though travel values had not changed.
        expect(after.profiles[0].travel[w.id].axisV2Id, label).toBe(before.profiles[0].travel[w.id].axisV2Id);
        expect(after.profiles[0].travel[w.id].axisRangeMax, label).toBe(before.profiles[0].travel[w.id].axisRangeMax);
        expect(after.profiles[0].travel[w.id].axisCoefficient, label).toBe(before.profiles[0].travel[w.id].axisCoefficient);
        if (label === 'axisV2Id') {
          // Changing axisV2Id drops calibrate to 0 on AE64 firmware; diffSection catches that side effect as kind 'sensor'.
          expect(after.profiles[0].travel[w.id].calibrate).toBe(0);
          expect(diffSection('advanced', 0, exp, after, ctx), label).toEqual([
            { section: 'advanced', profile: 0, kind: 'sensor', id: w.id },
          ]);
        } else {
          expect(diffSection('advanced', 0, exp, after, ctx), label).toEqual([]);
        }
      } else {
        // calibrate cannot be written: diffSection catches it as kind 'sensor', and planPutBack reports it in cannot.
        expect(diffSection('advanced', 0, exp, after, ctx), label).toEqual([
          { section: 'advanced', profile: 0, kind: 'sensor', id: w.id },
        ]);
        const pb = planPutBack('advanced', 0, before, after, ctx);
        expect(pb.cannot, label).toEqual([
          { section: 'advanced', profile: 0, kind: 'sensor', id: w.id, reason: 'calibrate' },
        ]);
      }
      await mock.close();
    }
  });

  it('F1: write one macro on the mock, re-read as null -> one missing difference, put-back writes all 16 slots and board equals before', async () => {
    const mock = new RunMock({ seed: 'max' });
    const { board: before, ctx } = await readFullBoard(mock);

    // Write one macro (slot 1) on the mock.
    const source = toSource(before);
    const acts: MacroAction[] = [
      { down: true, delay: 20, keycode: 0x04 },
      { down: false, delay: 15, keycode: 0x04 },
    ];
    source.macros![1] = { meta: { id: 1, valid: true, actionCount: 2, repeatCount: 3, mode: 1 }, actions: acts };
    const res = planBoard(source, before, { kind: 'restore', targets: [], macros: true, settings: false }, ctx);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.macros.map((m) => m.id)).toEqual([1]);

    await executePlan(mock, res.plan, ctx, before);
    const want = expectedAfter(before, res.plan, ctx);

    // Re-read after write with macros unreadable (null): diffSection reports one `missing` difference.
    const { board: afterWrite } = await readFullBoard(mock);
    const gotNull: LiveBoard = { ...afterWrite, macros: null };
    expect(diffSection('macros', null, want, gotNull, ctx)).toEqual([
      { section: 'macros', profile: null, kind: 'macro', reason: 'missing' },
    ]);

    // Put-back from null writes all 16 slots of `before` (clears first, then non-empty), and board equals `before` afterwards.
    mock.outLog.length = 0;
    const pb = planPutBack('macros', null, before, gotNull, ctx);
    expect(pb.cannot).toEqual([]);
    expect(pb.plan.macros).toHaveLength(MACRO_SLOTS);
    expect(new Set(pb.plan.macros.map((m) => m.id)).size).toBe(MACRO_SLOTS);
    const firstNonEmpty = pb.plan.macros.findIndex((m) => m.actions.length > 0);
    expect(firstNonEmpty).toBeGreaterThan(0);
    expect(pb.plan.macros.slice(0, firstNonEmpty).every((m) => m.actions.length === 0)).toBe(true);
    expect(pb.plan.macros.slice(firstNonEmpty).every((m) => m.actions.length > 0)).toBe(true);

    await executePlan(mock, pb.plan, ctx, before);
    assertWriteLogSafe(mock.outLog);

    const { board: afterPb } = await readFullBoard(mock);
    assertAllSectionsEqual(before, afterPb, ctx);
    await mock.close();
  });
});
