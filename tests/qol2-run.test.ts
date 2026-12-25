import { describe, expect, it, vi } from 'vitest';
import {
  FAMILY, FIRMWARE_ROWS, LAYER_COUNT, MACRO_SLOTS, PHYSICAL_KEYS,
} from '../src/protocol';
import type { AdvancedRecord, MacroAction, PhysicalKey } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { PROFILE_SLOTS, TRAVEL_FIELDS } from '../src/lib/boardState';
import type { BoardContext, BoardSource, LiveBoard, SourceProfile, Travel } from '../src/lib/boardState';
import { diffSection, expectedAfter, framesOf, planBoard } from '../src/lib/boardPlan';
import type { BoardPlan, Section } from '../src/lib/boardPlan';
import { readBoard, readKeymaps, readSection, runPlan } from '../src/lib/boardRun';
import type { At, RunOutcome, RunWhy } from '../src/lib/boardRun';
import { BoardRunMock, auditFrameLog, frameNameOf, isDataWriteFrame } from './helpers/boardRunMock';
import type { FaultAction, FrameName } from './helpers/boardRunMock';

// Suite-wide outgoing frame logs audited at the end of the file.
const ALL_READ_FRAMES: number[][] = [];
const ALL_RUN_FRAMES: number[][] = [];

function keyByName(name: string): PhysicalKey {
  return PHYSICAL_KEYS.find((k) => k.name === name)!;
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

function atKey(at: At): string {
  return `${at.section}:${at.profile ?? 'global'}`;
}

function assertBoardSectionsMatch(
  got: LiveBoard,
  before: LiveBoard,
  wanted: LiveBoard,
  done: readonly At[],
  ctx: BoardContext,
  label: string,
  checkBankMode = true,
): void {
  const doneSet = new Set(done.map(atKey));
  const targetFor = (section: Section, profile: number | null) =>
    (doneSet.has(atKey({ section, profile })) ? wanted : before);

  expect(diffSection('macros', null, targetFor('macros', null), got, ctx), `${label} macros`).toEqual([]);
  expect(diffSection('settings', null, targetFor('settings', null), got, ctx), `${label} settings`).toEqual([]);
  if (checkBankMode) {
    expect(got.settings.systemMode, `${label} systemMode`).toBe(before.settings.systemMode);
  }
  for (let p = 0; p < PROFILE_SLOTS; p++) {
    for (const sec of ['keymap', 'advanced', 'lighting', 'name'] as Section[]) {
      expect(diffSection(sec, p, targetFor(sec, p), got, ctx), `${label} p${p}:${sec}`).toEqual([]);
    }
  }
}

function assertAllSectionsEqual(want: LiveBoard, got: LiveBoard, ctx: BoardContext, label = ''): void {
  expect(diffSection('macros', null, want, got, ctx), `${label} macros`).toEqual([]);
  expect(diffSection('settings', null, want, got, ctx), `${label} settings`).toEqual([]);
  for (let p = 0; p < PROFILE_SLOTS; p++) {
    for (const sec of ['keymap', 'advanced', 'lighting', 'name'] as Section[]) {
      expect(diffSection(sec, p, want, got, ctx), `${label} p${p}:${sec}`).toEqual([]);
    }
  }
}

/**
 * Prepares a `BoardRunMock` whose profiles have distinct values and returns a `BoardSource` that
 * mutates every section with >= 3 writes (where applicable) so first / middle / last writes are distinct.
 */
async function setupFixture(opts: {
  seed?: 'max' | 'pro';
  resetTravelOnAdvanced?: boolean;
  keymapBanks?: boolean;
  home?: number;
  mode?: number;
  globalLog?: number[][];
} = {}): Promise<{
  mock: BoardRunMock;
  before: LiveBoard;
  ctx: BoardContext;
  restoreSource: BoardSource;
  restorePlan: BoardPlan;
  restoreWanted: LiveBoard;
  copyPlan: BoardPlan;
  copyWanted: LiveBoard;
}> {
  const mock = new BoardRunMock({
    seed: opts.seed ?? 'max',
    resetTravelOnAdvanced: opts.resetTravelOnAdvanced ?? true,
    keymapBanks: opts.keymapBanks ?? false,
  });
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();

  const q = keyByName('Q');
  const w = keyByName('W');
  const e = keyByName('E');
  const r = keyByName('R');
  const tKey = keyByName('T');
  const a = keyByName('A');
  const s = keyByName('S');
  const d = keyByName('D');
  const f = keyByName('F');

  if (opts.mode !== undefined) await mock.setSystemMode(opts.mode);

  // Give each profile distinct initial keymap/travel/advanced/lighting so profile switches always differ cleanly.
  for (let p = 0; p < PROFILE_SLOTS; p++) {
    await mock.setActiveProfile(p);
    await mock.setKeycode(q, 0x0004 + p, 0);
    await mock.setKeycode(w, 0x0008 + p, 0);
    await mock.setKeycode(e, 0x000c + p, 0);
    await mock.setKeycode(r, 0x0010 + p, 1);
    const pq = await mock.getPerformance(q);
    await mock.setPerformance(q, { ...pq, mode: 0, normalPress: 1.0 + p * 0.2, normalRelease: 1.0 + p * 0.2 });
    const pe = await mock.getPerformance(e);
    await mock.setPerformance(e, { ...pe, mode: 1, rtFirstTouch: 0.5 + p * 0.1, rtPress: 0.2, rtRelease: 0.2 });
    const b0 = await mock.getLightingBase(0);
    await mock.setLightingBase({ ...b0, mode: (p + 1) % 5, brightness: 40 + p * 10 });
    const pal0 = await mock.getPalette(0);
    pal0[1] = { r: 20 + p * 30, g: 40 + p * 20, b: 60 + p * 10, hue: 0 };
    await mock.setPalette(0, pal0);
    const leds0 = await mock.readLedMatrix(0);
    leds0[0] = { r: 10 + p * 40, g: 50, b: 90, custom: true };
    await mock.writeLedPage(0, 0, leds0.slice(0, 15));
  }
  await mock.setActiveProfile(opts.home ?? 0);
  mock.syncFlash();
  mock.resetCounters();
  if (opts.globalLog) mock.setGlobalLog(opts.globalLog);

  const before = mock.snapshotBoard('ram');
  const ctx = mock.snapshotContext();

  // Build a restore source mutating macros, profiles 0 & 1 (all 4 sections each, >= 3 writes), and settings.
  const restoreSource = toSource(before);
  // Macros: clear slot 0, write slots 2 and 3 (meta + action page each -> 5 writes total).
  restoreSource.macros![0] = { meta: { id: 0, valid: true, actionCount: 0, repeatCount: 1, mode: 0 }, actions: [] };
  const mActs: MacroAction[] = [
    { down: true, delay: 15, keycode: 0x04 },
    { down: false, delay: 15, keycode: 0x04 },
  ];
  restoreSource.macros![2] = { meta: { id: 2, valid: true, actionCount: 2, repeatCount: 2, mode: 0 }, actions: mActs };
  restoreSource.macros![3] = { meta: { id: 3, valid: true, actionCount: 2, repeatCount: 3, mode: 1 }, actions: mActs };

  for (const p of [0, 1]) {
    const sp = restoreSource.profiles[p];
    // 4 keymap writes
    sp.keymap![0][q.id] = 0x0014 + p;
    sp.keymap![0][w.id] = 0x0015 + p;
    sp.keymap![0][e.id] = 0x0016 + p;
    sp.keymap![1][r.id] = 0x0017 + p;
    // Advanced + travel (ops + travel writes >= 4 writes)
    if (p === 0) {
      sp.advanced![tKey.id] = { mode: 1, row: tKey.row, col: tKey.col, type: 'DKS', keycodes: [0x04, 0x05, 0, 0], travels: [0x01, 0x04, 0, 0], deadzones: [1.0, 2.5] };
      sp.advanced![f.id] = { mode: 2, row: f.row, col: f.col, type: 'MPT', keycodes: [0x04, 0x05, 0x06], depths: [0.5, 1.2, 2.4] };
    } else {
      // Profile 1 starts with SOCD(A, D); clear A & D and set RS(S, F)
      sp.advanced![a.id] = { mode: 0, row: a.row, col: a.col, type: 'NONE' };
      sp.advanced![d.id] = { mode: 0, row: d.row, col: d.col, type: 'NONE' };
      sp.advanced![s.id] = { mode: 7, row: s.row, col: s.col, type: 'RS', pairedRow: f.row, pairedCol: f.col, keycodes: [0x16, 0x09], delay: 5 };
      sp.advanced![f.id] = { mode: 7, row: f.row, col: f.col, type: 'RS', pairedRow: s.row, pairedCol: s.col, keycodes: [0x09, 0x16], delay: 5 };
    }
    sp.travel![q.id].normalPress = 1.9;
    sp.travel![q.id].normalRelease = 1.9;
    sp.travel![e.id].rtPress = 0.35;
    // Lighting: base + palette + LED page (3+ writes)
    sp.lighting![0].base.brightness = 77 - p * 10;
    sp.lighting![0].palette[2] = { r: 120 + p * 10, g: 220, b: 30, hue: 0 };
    sp.lighting![0].leds[0] = { r: 200, g: 100 + p * 20, b: 50, custom: true };
    sp.lighting![1].leds[0] = { r: 50, g: 150, b: 250, custom: true };
    // Name
    sp.name = `Restored ${p}`;
  }
  restoreSource.settings!.rgbSleep = 15;
  restoreSource.settings!.shakeOptimization = !before.settings.shakeOptimization;

  const restoreRes = planBoard(restoreSource, before, {
    kind: 'restore',
    targets: [
      { from: 0, to: 0, name: true },
      { from: 1, to: 1, name: true },
    ],
    macros: true,
    settings: true,
  }, ctx);
  if (!restoreRes.ok) throw new Error(`fixture restore planBoard refused: ${JSON.stringify(restoreRes.refusals)}`);

  const copyRes = planBoard(toSource(before), before, {
    kind: 'copy',
    targets: [{ from: 1, to: 2, name: false }],
    macros: false,
    settings: false,
  }, ctx);
  if (!copyRes.ok) throw new Error(`fixture copy planBoard refused: ${JSON.stringify(copyRes.refusals)}`);

  return {
    mock,
    before,
    ctx,
    restoreSource,
    restorePlan: restoreRes.plan,
    restoreWanted: expectedAfter(before, restoreRes.plan, ctx, before),
    copyPlan: copyRes.plan,
    copyWanted: expectedAfter(before, copyRes.plan, ctx, before),
  };
}

// ------------------------------------------------------------------ 1. A1: readBoard, readKeymaps, readSection

describe('A1: readBoard, readKeymaps, readSection', () => {
  it.each(['max', 'pro'] as const)('readBoard reads all 4 profiles, macros, settings, BoardContext on %s and returns to home', async (seed) => {
    const mock = new BoardRunMock({ seed, globalLog: ALL_READ_FRAMES });
    await mock.getDeviceInfo();
    await mock.setActiveProfile(2);
    mock.syncFlash();
    mock.resetCounters();

    const notedModes: number[] = [];
    const progress: At[] = [];
    const res = await readBoard(mock, {
      progress: (at) => progress.push(at),
      modeNote: (m) => notedModes.push(m),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.home).toBe(2);
    expect(mock.hardwareProfile).toBe(2);
    expect(res.board.profiles).toHaveLength(4);
    expect(res.board.macros).toHaveLength(MACRO_SLOTS);
    expect(res.ctx.boardIdHex).toBe(res.board.boardIdHex);
    expect(notedModes.length).toBeGreaterThanOrEqual(6);
    expect(notedModes.every((m) => m === 0)).toBe(true);
    expect(progress.length).toBeGreaterThan(0);
    assertAllSectionsEqual(mock.snapshotBoard('ram'), res.board, res.ctx, seed);
    expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
    await mock.close();
  });

  it('readBoard retries a failed macro read once from slot 0 before falling back to macros=null, and still returns to home', async () => {
    // 1. Single timeout on macro slot 2 (nth=3) -> retries from slot 0 and succeeds with full macros!
    {
      const mock = new BoardRunMock({ seed: 'max' });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(1);
      const expected = mock.snapshotBoard('ram');
      mock.resetCounters();
      mock.setGlobalLog(ALL_READ_FRAMES);
      mock.addFault({ when: { kind: 'named', name: 'getMacroMeta', nth: 3 }, action: { type: 'dropReply', lands: false } });

      const res = await readBoard(mock);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.board.macros).not.toBeNull();
      expect(diffSection('macros', null, expected, res.board, res.ctx)).toEqual([]);
      // Must have restarted from slot 0 on retry: 0, 1, 2 (fails), 0, 1, ..., 15
      const macroMetaSlots = mock.outLog
        .filter((r) => frameNameOf(r) === 'getMacroMeta')
        .map((r) => r[2]);
      expect(macroMetaSlots).toEqual([0, 1, 2, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
      expect(res.home).toBe(1);
      expect(mock.hardwareProfile).toBe(1);
      expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
      await mock.close();
    }

    // 2. Timeout on BOTH macro attempts -> retries once from slot 0, then macros=null
    {
      const mock = new BoardRunMock({ seed: 'max' });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(1);
      mock.resetCounters();
      mock.setGlobalLog(ALL_READ_FRAMES);
      // Fails slot 2 on attempt 1 (3rd getMacroMeta) and slot 2 on attempt 2 (6th getMacroMeta).
      mock.addFault({ when: { kind: 'named', name: 'getMacroMeta', nth: 3 }, action: { type: 'dropReply', lands: false } });
      mock.addFault({ when: { kind: 'named', name: 'getMacroMeta', nth: 6 }, action: { type: 'dropReply', lands: false } });

      const res = await readBoard(mock);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.board.macros).toBeNull();
      const macroMetaSlots = mock.outLog
        .filter((r) => frameNameOf(r) === 'getMacroMeta')
        .map((r) => r[2]);
      expect(macroMetaSlots).toEqual([0, 1, 2, 0, 1, 2]);
      expect(res.home).toBe(1);
      expect(mock.hardwareProfile).toBe(1);
      expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
      await mock.close();
    }

    // 3. Corrupt macro actionCount > 960 while connected -> retries once from slot 0, then macros=null without out-of-range page
    {
      const mock = new BoardRunMock({ seed: 'max' });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(2);
      // Directly corrupt macro slot 1's actionCount to 1200 in RAM
      (mock as unknown as { macroMeta: number[][] }).macroMeta[1] = [1, 0xb0, 0x04, 1, 0, 0];
      mock.resetCounters();
      mock.setGlobalLog(ALL_READ_FRAMES);

      const res = await readBoard(mock);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.board.macros).toBeNull();
      const macroMetaSlots = mock.outLog
        .filter((r) => frameNameOf(r) === 'getMacroMeta')
        .map((r) => r[2]);
      expect(macroMetaSlots).toEqual([0, 1, 0, 1]);
      // b-toolong: must reject actionCount > 960 BEFORE sending any readMacroPage frame for slot 1
      expect(mock.outLog.filter((r) => frameNameOf(r) === 'readMacroPage' && r[2] === 1)).toEqual([]);
      expect(res.home).toBe(2);
      expect(mock.hardwareProfile).toBe(2);
      expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
      await mock.close();
    }
  });

  it('readBoard, readKeymaps, and runPlan send 0 frames and return lost when already disconnected', async () => {
    const mock = new BoardRunMock({ seed: 'max' });
    await mock.getDeviceInfo();
    const before = mock.snapshotBoard('ram');
    const ctx = mock.snapshotContext();
    const src = toSource(before);
    src.settings!.rgbSleep = 33;
    const p = planBoard(src, before, { kind: 'restore', targets: [], macros: false, settings: true }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    mock.unplug();
    mock.resetCounters();
    mock.setGlobalLog(ALL_RUN_FRAMES);

    expect(await readBoard(mock)).toEqual({ ok: false, why: 'lost', home: null, active: null });
    expect(await readKeymaps(mock, { ctx, home: 0, mode: 0 })).toEqual({ ok: false, why: 'lost', home: 0, active: null });
    const progressCalled: At[] = [];
    const runRes = await runPlan(mock, {
      plan: p.plan,
      before,
      ctx,
      home: 0,
      mode: 0,
      hooks: { progress: (at) => progressCalled.push(at) },
    });
    expect(runRes.end).toBe('lost');
    expect(runRes.at).toEqual({ section: 'settings', profile: null });
    expect(runRes.active).toBeNull();
    expect(progressCalled).toEqual([]);
    expect(mock.outLog).toEqual([]);
    await mock.close();
  });

  it('readBoard returns lost (not macros=null) when unplugged during macro reads', async () => {
    const mock = new BoardRunMock({ seed: 'max' });
    await mock.getDeviceInfo();
    await mock.setActiveProfile(1);
    mock.resetCounters();
    mock.setGlobalLog(ALL_READ_FRAMES);
    mock.addFault({ when: { kind: 'named', name: 'getMacroMeta', nth: 2 }, action: { type: 'unplug' } });

    const seenSections: Section[] = [];
    const res = await readBoard(mock, { progress: (at) => seenSections.push(at.section) });
    expect(res).toEqual({ ok: false, why: 'lost', error: 'disconnected', home: 1, active: null });
    expect(mock.connected).toBe(false);
    expect(seenSections).not.toContain('settings'); // stopped right at macros disconnect, never proceeded to settings!
    await mock.close();
  });

  it('readBoard stops immediately on profileMoved (start or end of profile), never reads later profiles, switches back to home', async () => {
    for (const where of ['start', 'end'] as const) {
      const mock = new BoardRunMock({ seed: 'max' });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(3);
      mock.resetCounters();
      mock.setGlobalLog(ALL_READ_FRAMES);
      // Profile 0: getActiveProfile #1 (home), #2 (start of p0), #3..#5 (after parts 1..3), #6 (end of p0).
      // Profile 1: getActiveProfile #7 (start of p1), #8..#10 (after parts 1..3), #11 (end of p1).
      const nth = where === 'start' ? 7 : 11;
      mock.addFault({ when: { kind: 'named', name: 'getActiveProfile', nth }, action: { type: 'switchProfile', to: 0, timing: 'before' } });

      const seenProfiles = new Set<number>();
      const res = await readBoard(mock, { progress: (at) => { if (at.profile !== null) seenProfiles.add(at.profile); } });
      expect(res, where).toEqual({ ok: false, why: 'profileMoved', home: 3, active: 3 });
      expect(mock.hardwareProfile, where).toBe(3);
      if (where === 'start') expect(seenProfiles.has(1), where).toBe(false);
      expect(seenProfiles.has(2), where).toBe(false);
      expect(seenProfiles.has(3), where).toBe(false);
      expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
      await mock.close();
    }
  });

  it('readBoard stops immediately on modeMoved (mid-profile and at final endMode check), does not call modeNote for moved mode, switches back to home', async () => {
    // 1. Mid-profile (getSystemMode #3 = end of profile 1)
    {
      const mock = new BoardRunMock({ seed: 'max', globalLog: ALL_READ_FRAMES });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(2);
      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'getSystemMode', nth: 3 }, action: { type: 'switchMode', to: 1, timing: 'before' } });

      const noted: number[] = [];
      const seenProfiles = new Set<number>();
      const res = await readBoard(mock, {
        progress: (at) => { if (at.profile !== null) seenProfiles.add(at.profile); },
        modeNote: (m) => noted.push(m),
      });
      expect(res).toEqual({ ok: false, why: 'modeMoved', home: 2, active: 2 });
      expect(mock.hardwareProfile).toBe(2);
      expect(noted.every((m) => m === 0)).toBe(true);
      expect(seenProfiles.has(2)).toBe(false);
      expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
      await mock.close();
    }

    // 2. b-endmode: final getSystemMode #6 (after macros and device settings)
    {
      const mock = new BoardRunMock({ seed: 'max', globalLog: ALL_READ_FRAMES });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(1);
      mock.resetCounters();
      // #1 start, #2..#5 end of profiles 0..3, #6 final endMode after settings
      mock.addFault({ when: { kind: 'named', name: 'getSystemMode', nth: 6 }, action: { type: 'switchMode', to: 1, timing: 'before' } });

      const noted: number[] = [];
      const res = await readBoard(mock, { modeNote: (m) => noted.push(m) });
      expect(res).toEqual({ ok: false, why: 'modeMoved', home: 1, active: 1 });
      expect(mock.hardwareProfile).toBe(1);
      expect(noted.every((m) => m === 0)).toBe(true);
      expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
      await mock.close();
    }
  });

  it('readBoard switches back to home even after a read error, retries home switch once, and fails ok=false if home cannot be confirmed', async () => {
    // 1. Read error mid-profile -> still returns to home
    {
      const mock = new BoardRunMock({ seed: 'max', globalLog: ALL_READ_FRAMES });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(2);
      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'getPerformance', nth: 10 }, action: { type: 'dropReply', lands: false } });
      const res = await readBoard(mock);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.why).toBe('error');
        expect(res.home).toBe(2);
        expect(res.active).toBe(2);
      }
      expect(mock.hardwareProfile).toBe(2);
      await mock.close();
    }

    // 2. First returnToHome attempt fails, second succeeds -> ok: true
    {
      const mock = new BoardRunMock({ seed: 'max', globalLog: ALL_READ_FRAMES });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(1);
      mock.resetCounters();
      // setActiveProfile calls: 1..4 for profiles 0..3, #5 is returnToHome attempt 1
      mock.addFault({ when: { kind: 'named', name: 'setActiveProfile', nth: 5 }, action: { type: 'dropReply', lands: false } });
      const res = await readBoard(mock);
      expect(res.ok).toBe(true);
      expect(mock.hardwareProfile).toBe(1);
      await mock.close();
    }

    // 3. Both returnToHome attempts fail -> ok: false, reports actual active profile
    {
      const mock = new BoardRunMock({ seed: 'max' });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(1);
      mock.resetCounters();
      mock.setGlobalLog(ALL_READ_FRAMES);
      // setActiveProfile #1..#4 are profiles 0..3; #5 and #6 are returnToHome's two tries.
      mock.addFault({ when: { kind: 'named', name: 'setActiveProfile', nth: 5 }, action: { type: 'dropReply', lands: false }, times: 2 });
      const res = await readBoard(mock);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.home).toBe(1);
        expect(res.active).toBe(3); // stayed on last read profile (3)
      }
      await mock.close();
    }
  });

  it('readKeymaps reads all 4 keymaps for the active bank, stops on profile/mode moves, and returns to home', async () => {
    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true });
    await mock.getDeviceInfo();
    const ctx = mock.snapshotContext();
    await mock.setSystemMode(1);
    await mock.setActiveProfile(2);
    mock.resetCounters();
    mock.setGlobalLog(ALL_READ_FRAMES);

    const okRes = await readKeymaps(mock, { ctx, home: 2, mode: 1 });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.home).toBe(2);
      expect(okRes.mode).toBe(1);
      expect(okRes.keymaps).toHaveLength(4);
      const macSnap = mock.snapshotBoard('ram', 1);
      for (let p = 0; p < PROFILE_SLOTS; p++) {
        expect(okRes.keymaps[p]).toEqual(macSnap.profiles[p].keymap);
      }
    }
    expect(mock.hardwareProfile).toBe(2);
    expect(auditFrameLog(mock.outLog, 'read')).toBeNull();

    // Mode moved mid-readKeymaps -> stops and returns to home
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'getSystemMode', nth: 3 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
    const failRes = await readKeymaps(mock, { ctx, home: 2, mode: 1 });
    expect(failRes).toEqual({ ok: false, why: 'modeMoved', home: 2, active: 2 });
    expect(mock.hardwareProfile).toBe(2);
    expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
    await mock.close();
  });

  it('readSection reads the whole section (never only a subset of keys or areas)', async () => {
    const mock = new BoardRunMock({ seed: 'max', globalLog: ALL_READ_FRAMES });
    await mock.getDeviceInfo();
    const ctx = mock.snapshotContext();
    mock.resetCounters();

    const km = await readSection(mock, 'keymap', 0, ctx);
    expect(km.section).toBe('keymap');
    if (km.section === 'keymap' && km.profile !== null) {
      for (let l = 0; l < LAYER_COUNT; l++) expect(Object.keys(km.keymap[l])).toHaveLength(PHYSICAL_KEYS.length);
    }

    const adv = await readSection(mock, 'advanced', 0, ctx);
    expect(adv.section).toBe('advanced');
    if (adv.section === 'advanced') {
      expect(Object.keys(adv.advanced)).toHaveLength(PHYSICAL_KEYS.length);
      expect(Object.keys(adv.travel)).toHaveLength(PHYSICAL_KEYS.length);
    }

    const light = await readSection(mock, 'lighting', 0, ctx);
    expect(light.section).toBe('lighting');
    if (light.section === 'lighting') {
      expect(light.lighting).toHaveLength(2);
      expect(light.lighting[0].leds).toHaveLength(ctx.areas[0].leds);
      expect(light.lighting[1].leds).toHaveLength(ctx.areas[1].leds);
    }

    const mac = await readSection(mock, 'macros', null, ctx);
    expect(mac.section).toBe('macros');
    if (mac.section === 'macros') expect(mac.macros).toHaveLength(MACRO_SLOTS);

    const nm = await readSection(mock, 'name', 1, ctx);
    expect(nm).toEqual({ section: 'name', profile: 1, name: 'FPS' });

    const st = await readSection(mock, 'settings', null, ctx);
    expect(st.section).toBe('settings');
    expect(auditFrameLog(mock.outLog, 'read')).toBeNull();
    await mock.close();
  });
});

// ------------------------------------------------------------------ 2. Round trip (restore & copy)

describe('A2/A3: Full 4-profile round trip and profile copy', () => {
  const configs: { seed: 'max' | 'pro'; resetTravelOnAdvanced: boolean; keymapBanks: boolean }[] = [
    { seed: 'max', resetTravelOnAdvanced: true, keymapBanks: true },
    { seed: 'max', resetTravelOnAdvanced: false, keymapBanks: false },
    { seed: 'pro', resetTravelOnAdvanced: true, keymapBanks: false },
    { seed: 'pro', resetTravelOnAdvanced: false, keymapBanks: true },
  ];

  it.each(configs)(
    '4-profile round trip (seed=$seed, resetTravel=$resetTravelOnAdvanced, banks=$keymapBanks): every writable byte equal in RAM and flash',
    async ({ seed, resetTravelOnAdvanced, keymapBanks }) => {
      const mock = new BoardRunMock({ seed, resetTravelOnAdvanced, keymapBanks, globalLog: ALL_RUN_FRAMES });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(2);
      mock.syncFlash();

      const origRead = await readBoard(mock);
      expect(origRead.ok).toBe(true);
      if (!origRead.ok) return;
      const { board: orig, ctx } = origRead;
      const source = toSource(orig);

      // Mutate EVERY writable section on ALL 4 profiles, macros, and settings.
      const q = keyByName('Q');
      const w = keyByName('W');
      const a = keyByName('A');
      const s = keyByName('S');
      const d = keyByName('D');
      for (let p = 0; p < PROFILE_SLOTS; p++) {
        await mock.setActiveProfile(p);
        await mock.setProfileName(p, `Changed ${p}`);
        await mock.setKeycode(q, 0x0004 + p, 0);
        await mock.setKeycode(w, 0x0008 + p, 1);
        const pq = await mock.getPerformance(q);
        await mock.setPerformance(q, { ...pq, mode: 0, normalPress: 1.1 + p * 0.2, normalRelease: 1.1 + p * 0.2 });
        const pa = await mock.getPerformance(a);
        await mock.setPerformance(a, { ...pa, mode: p === 3 ? 2 : 1, rtFirstTouch: 0.4, rtPress: 0.2, rtRelease: 0.2 });
        if (p === 0) await mock.setDks({ pos: w, keycodes: [0x04, 0x05, 0, 0], travels: [0x01, 0x04, 0, 0], dbs: [1.0, 2.5] });
        else if (p === 1) {
          await mock.clearAdvanced(a);
          await mock.clearAdvanced(d);
          await mock.setMpt({ pos: s, keycodes: [0x04, 0x05, 0x06], depths: [0.5, 1.2, 2.5] });
        } else if (p === 2) {
          await mock.setRappySnappyPair({ first: a, second: d, keycodes: [0x04, 0x07], delay: 10 });
        } else {
          await mock.setSocdPair({ first: a, second: d, keycodes: [0x04, 0x07], delay: 5, mode: 1 });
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
      await mock.setActiveProfile(2);
      await mock.setMacroMeta({ id: 0, valid: true, actionCount: 0, repeatCount: 1, mode: 0 });
      const acts: MacroAction[] = [{ down: true, delay: 25, keycode: 0x04 }, { down: false, delay: 15, keycode: 0x04 }];
      await mock.setMacroMeta({ id: 3, valid: true, actionCount: 2, repeatCount: 4, mode: 1 });
      await mock.writeMacroActions(3, acts);
      await mock.setRgbSleep(20);
      await mock.setShakeOptimization(!orig.settings.shakeOptimization);
      mock.syncFlash();

      const mutRead = await readBoard(mock);
      expect(mutRead.ok).toBe(true);
      if (!mutRead.ok) return;
      mock.resetCounters();

      const planRes = planBoard(source, mutRead.board, {
        kind: 'restore',
        targets: [0, 1, 2, 3].map((i) => ({ from: i, to: i, name: true })),
        macros: true,
        settings: true,
      }, ctx);
      expect(planRes.ok).toBe(true);
      if (!planRes.ok) return;

      const progressLog: At[] = [];
      const outcome = await runPlan(mock, {
        plan: planRes.plan,
        before: mutRead.board,
        ctx,
        home: 2,
        mode: 0,
        hooks: { progress: (at) => progressLog.push(at) },
      });

      expect(outcome.end).toBe('done');
      expect(outcome.active).toBe(2);
      expect(mock.hardwareProfile).toBe(2);
      expect(outcome.cannot).toEqual([]);
      expect(outcome.sensorKeys).toEqual([]);
      expect(outcome.otherBank).toBe(false);
      // Exact section order: macros; per profile keymap, advanced, lighting, name; settings.
      const expectedOrder: At[] = [
        { section: 'macros', profile: null },
        ...[0, 1, 2, 3].flatMap((p): At[] => [
          { section: 'keymap', profile: p },
          { section: 'advanced', profile: p },
          { section: 'lighting', profile: p },
          { section: 'name', profile: p },
        ]),
        { section: 'settings', profile: null },
      ];
      expect(outcome.done).toEqual(expectedOrder);
      expect(progressLog).toEqual(expectedOrder);
      assertAllSectionsEqual(orig, outcome.current, ctx, 'current');
      assertAllSectionsEqual(orig, mock.snapshotBoard('ram'), ctx, 'RAM');
      expect(auditFrameLog(mock.outLog, 'run')).toBeNull();

      // Replug and verify flash matches original byte-for-byte on every writable section!
      mock.simulateReplug();
      const afterReplug = await readBoard(mock);
      expect(afterReplug.ok).toBe(true);
      if (!afterReplug.ok) return;
      assertAllSectionsEqual(orig, afterReplug.board, ctx, 'FLASH');

      // Re-planning against restored board yields 0 writes, and runPlan sends 0 frames!
      const rePlan = planBoard(source, afterReplug.board, {
        kind: 'restore',
        targets: [0, 1, 2, 3].map((i) => ({ from: i, to: i, name: true })),
        macros: true,
        settings: true,
      }, ctx);
      expect(rePlan.ok).toBe(true);
      if (!rePlan.ok) return;
      expect(framesOf(rePlan.plan, afterReplug.board, ctx)).toEqual([]);
      mock.resetCounters();
      const noop = await runPlan(mock, {
        plan: rePlan.plan,
        before: afterReplug.board,
        ctx,
        home: 2,
        mode: 0,
      });
      expect(noop.end).toBe('done');
      expect(noop.done).toEqual([]);
      expect(mock.outLog).toEqual([]);
      await mock.close();
    },
  );

  it('profile copy (profile 1 -> profile 2, home 0): source never written, target name preserved, RAM & flash updated', async () => {
    const { mock, before, ctx, copyPlan, copyWanted } = await setupFixture({
      home: 0,
      resetTravelOnAdvanced: true,
      globalLog: ALL_RUN_FRAMES,
    });
    // Track which active profile was active on every data write!
    const writtenProfiles = new Set<number>();
    let trackedActive = mock.hardwareProfile;
    const origOutCount = mock.outLog.length;

    const outcome = await runPlan(mock, { plan: copyPlan, before, ctx, home: 0, mode: 0 });
    for (const f of mock.outLog.slice(origOutCount)) {
      if (f[0] === FAMILY.GLOBAL && f[1] === 0x03 && f[2] === 0x02) trackedActive = f[3];
      else if (isDataWriteFrame(f)) writtenProfiles.add(trackedActive);
    }

    expect(outcome.end).toBe('done');
    expect(outcome.active).toBe(0);
    expect(mock.hardwareProfile).toBe(0);
    expect([...writtenProfiles]).toEqual([2]); // Source profile 1 NEVER written!
    assertAllSectionsEqual(copyWanted, mock.snapshotBoard('ram'), ctx, 'copy RAM');
    mock.simulateReplug();
    assertAllSectionsEqual(copyWanted, mock.snapshotBoard('ram'), ctx, 'copy FLASH');
    expect(mock.snapshotBoard('ram').profiles[2].name).toBe(before.profiles[2].name);
    expect(auditFrameLog(mock.outLog, 'run')).toBeNull();
    await mock.close();
  });
});

// ------------------------------------------------------------------ 3. Targeted A2 rules & edge cases

describe('A2: targeted runner rules and edge cases', () => {
  it('empty sections send nothing, not even a check', async () => {
    const { mock, before, ctx } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
    const src = toSource(before);
    src.profiles[2].lighting![0].base.brightness = 17;
    const planRes = planBoard(src, before, {
      kind: 'restore',
      targets: [0, 1, 2, 3].map((i) => ({ from: i, to: i, name: true })),
      macros: true,
      settings: true,
    }, ctx);
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;

    const seen: At[] = [];
    const out = await runPlan(mock, {
      plan: planRes.plan,
      before,
      ctx,
      home: 0,
      mode: 0,
      hooks: { progress: (at) => seen.push(at) },
    });
    expect(out.end).toBe('done');
    expect(out.done).toEqual([{ section: 'lighting', profile: 2 }]);
    expect(seen).toEqual([{ section: 'lighting', profile: 2 }]);
    // No macro, keymap, advanced, performance, name, or settings frames were sent!
    const names = mock.outLog.map(frameNameOf);
    expect(names).not.toContain('getMacroMeta');
    expect(names).not.toContain('getKeymapRow');
    expect(names).not.toContain('getPerformance');
    expect(names).not.toContain('getAdvanced');
    expect(names).not.toContain('getProfileName');
    expect(names).not.toContain('getRgbSleep');
    expect(names.filter((n) => n.startsWith('commit:'))).toEqual(['commit:LIGHTING']);
    await mock.close();
  });

  it('advanced commit groups: advanced-op-only commits ADVANCED then PERFORMANCE even without travel reset; travel-only commits PERFORMANCE only', async () => {
    const w = keyByName('W');
    const q = keyByName('Q');

    // 1. Advanced op only on a keyboard that does NOT reset travel -> still commits ADVANCED then PERFORMANCE
    {
      const { mock, before, ctx } = await setupFixture({ resetTravelOnAdvanced: false, globalLog: ALL_RUN_FRAMES });
      const src = toSource(before);
      src.profiles[0].advanced![w.id] = { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.0, 2.5] };
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('done');
      const commits = mock.outLog.map(frameNameOf).filter((n) => n.startsWith('commit:'));
      expect(commits).toEqual(['commit:ADVANCED', 'commit:PERFORMANCE']);
      await mock.close();
    }

    // 2. Travel-only (no advanced op) -> commits PERFORMANCE only
    {
      const { mock, before, ctx } = await setupFixture({ resetTravelOnAdvanced: true, globalLog: ALL_RUN_FRAMES });
      const src = toSource(before);
      src.profiles[0].travel![q.id].normalPress = 1.75;
      src.profiles[0].travel![q.id].normalRelease = 1.75;
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('done');
      const commits = mock.outLog.map(frameNameOf).filter((n) => n.startsWith('commit:'));
      expect(commits).toEqual(['commit:PERFORMANCE']);
      await mock.close();
    }
  });

  it('sensor difference in step 3 (calibrate or axisV2Id): puts back section, lists sensorKeys, never continues to next profile', async () => {
    const tKey = keyByName('T');
    for (const patch of [{ calibrate: 0 }, { axisV2Id: 18560 }] as const) {
      const mock = new BoardRunMock({
        seed: 'max',
        resetTravelOnAdvanced: false,
        mutateSwitchOnAdvanced: patch,
        globalLog: ALL_RUN_FRAMES,
      });
      await mock.getDeviceInfo();
      await mock.getProtocolVersion();
      mock.syncFlash();
      const before = mock.snapshotBoard('ram');
      const ctx = mock.snapshotContext();
      const src = toSource(before);
      // Both profile 0 and profile 1 have advanced changes!
      const dks: AdvancedRecord = { mode: 1, row: tKey.row, col: tKey.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.0, 2.5] };
      src.profiles[0].advanced![tKey.id] = dks;
      src.profiles[1].advanced![tKey.id] = dks;

      const p = planBoard(src, before, {
        kind: 'restore',
        targets: [{ from: 0, to: 0, name: false }, { from: 1, to: 1, name: false }],
        macros: false,
        settings: false,
      }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      mock.resetCounters();
      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.at).toEqual({ section: 'advanced', profile: 0 });
      expect(out.why).toBe('mismatch');
      expect(out.back).toBe(true);
      expect(out.sensorKeys).toEqual([tKey.id]);
      expect(out.cannot).toEqual([{ section: 'advanced', profile: 0, kind: 'sensor', id: tKey.id, reason: 'calibrate' }]);
      expect(out.done).toEqual([]); // Stopped at profile 0; profile 1 NEVER started!
      expect(out.active).toBe(0);
      // Profile 0 advanced + travel put back in RAM & flash; profile 1 untouched!
      const ram = mock.snapshotBoard('ram');
      expect(ram.profiles[0].advanced[tKey.id].type).toBe('NONE');
      expect(ram.profiles[1].advanced[tKey.id].type).toBe('NONE');
      expect(ram.profiles[0].travel[tKey.id].axisV2Id).toBe(before.profiles[0].travel[tKey.id].axisV2Id);
      mock.simulateReplug();
      const fl = mock.snapshotBoard('ram');
      expect(fl.profiles[0].advanced[tKey.id].type).toBe('NONE');
      expect(fl.profiles[0].travel[tKey.id].axisV2Id).toBe(before.profiles[0].travel[tKey.id].axisV2Id);
      await mock.close();
    }

    // Also test a writable sensor difference (axisRangeMax) appearing in step 3:
    // put-back restores axisRangeMax cleanly (`cannot` empty!), and `sensorKeys` still lists the key and stops!
    {
      const mock = new BoardRunMock({ seed: 'max', resetTravelOnAdvanced: false });
      await mock.getDeviceInfo();
      await mock.getProtocolVersion();
      mock.syncFlash();
      const before = mock.snapshotBoard('ram');
      const ctx = mock.snapshotContext();
      const src = toSource(before);
      src.profiles[0].travel![tKey.id].normalPress = 1.65;
      src.profiles[0].travel![tKey.id].normalRelease = 1.65;
      src.profiles[1].travel![tKey.id].normalPress = 1.75;
      src.profiles[1].travel![tKey.id].normalRelease = 1.75;
      const p = planBoard(src, before, {
        kind: 'restore',
        targets: [{ from: 0, to: 0, name: false }, { from: 1, to: 1, name: false }],
        macros: false,
        settings: false,
      }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      // Corrupt axisRangeMax in RAM right after setPerformance(T) so step 3 read-back sees a sensor diff on T!
      mock.resetCounters();
      mock.setGlobalLog(ALL_RUN_FRAMES);
      let corrupted = false;
      const detach = mock.onPacketRaw((dir, bytes) => {
        if (!corrupted && dir === 'in' && bytes[0] === FAMILY.PERFORMANCE && bytes[1] === 0x02) {
          corrupted = true;
          const ax = (mock as unknown as { axis: Map<string, { axisRangeMax: number }> }).axis.get(`${tKey.row}:${tKey.col}`);
          if (ax) ax.axisRangeMax = 3000;
        }
      });

      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      detach();
      expect(out.end).toBe('stopped');
      expect(out.at).toEqual({ section: 'advanced', profile: 0 });
      expect(out.why).toBe('mismatch');
      expect(out.back).toBe(true);
      expect(out.cannot).toEqual([]);
      expect(out.sensorKeys).toEqual([tKey.id]);
      expect(out.done).toEqual([]); // Stopped at profile 0; profile 1 NEVER started!
      expect(mock.snapshotBoard('ram').profiles[0].travel[tKey.id].axisRangeMax).toBe(before.profiles[0].travel[tKey.id].axisRangeMax);
      mock.simulateReplug();
      expect(mock.snapshotBoard('ram').profiles[0].travel[tKey.id].axisRangeMax).toBe(before.profiles[0].travel[tKey.id].axisRangeMax);
      await mock.close();
    }
  });

  it('factory key overwritten before failure goes into cannot; other keys put back and committed; back=true', async () => {
    const mock = new BoardRunMock({ seed: 'max', globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    const esc = keyByName('Esc');
    const q = keyByName('Q');
    const w = keyByName('W');
    mock.injectKeycode(0, 2, esc, 0xf200); // blocked factory reset keycode
    const before = mock.snapshotBoard('ram');
    const ctx = mock.snapshotContext();
    const src = toSource(before);
    src.profiles[0].keymap![0][q.id] = 0x0005;
    src.profiles[0].keymap![2][esc.id] = 0x0004;
    src.profiles[0].keymap![2][w.id] = 0x0006;

    const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    // Keymap order: layer 0 Q, layer 2 Esc, layer 2 W -> fail on 3rd setKeycode (W)!
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'dropReply', lands: false } });

    const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
    expect(out.end).toBe('stopped');
    expect(out.why).toBe('noReply');
    expect(out.back).toBe(true);
    expect(out.cannot).toEqual([{ section: 'keymap', profile: 0, kind: 'keymap', layer: 2, id: esc.id, reason: 'factory' }]);
    // Q is back to before; Esc stayed 0x0004 (unwritable factory code); both committed to flash!
    expect(out.current.profiles[0].keymap[0][q.id]).toBe(before.profiles[0].keymap[0][q.id]);
    expect(out.current.profiles[0].keymap[2][esc.id]).toBe(0x0004);
    mock.simulateReplug();
    const fl = mock.snapshotBoard('ram');
    expect(fl.profiles[0].keymap[0][q.id]).toBe(before.profiles[0].keymap[0][q.id]);
    expect(fl.profiles[0].keymap[2][esc.id]).toBe(0x0004);
    expect(fl.profiles[0].keymap[2][w.id]).toBe(before.profiles[0].keymap[2][w.id]);
    await mock.close();
  });

  it('modeMoved during keymap writes (2 banks): without otherKeymaps sets otherBank=true; with otherKeymaps puts back BOTH banks & calls modeForget/modeNote', async () => {
    for (const withOtherKeymaps of [false, true]) {
      const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
      await mock.getDeviceInfo();
      await mock.getProtocolVersion();
      await mock.setSystemMode(1); // running in macOS bank (1); Windows bank (0) is the other bank
      mock.syncFlash();

      const beforeMac = mock.snapshotBoard('ram', 1);
      const beforeWin = mock.snapshotBoard('ram', 0);
      const ctx = mock.snapshotContext();
      const q = keyByName('Q');
      const w = keyByName('W');
      const e = keyByName('E');
      const src = toSource(beforeMac);
      src.profiles[0].keymap![0][q.id] = 0x0004;
      src.profiles[0].keymap![0][w.id] = 0x0005;
      src.profiles[0].keymap![0][e.id] = 0x0006;

      const p = planBoard(src, beforeMac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      mock.resetCounters();
      // Switch mode from 1 -> 0 right before 2nd setKeycode, so Q lands in bank 1 and W, E land in bank 0!
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 0, timing: 'before' } });

      const events: string[] = [];
      let forgetBeforeEverySetMode = true;
      let sawForget = false;
      const detach = mock.onPacketRaw((dir, bytes) => {
        if (dir === 'out' && bytes[0] === FAMILY.GLOBAL && bytes[1] === 0x04 && bytes[2] === 0x02) {
          if (!sawForget) forgetBeforeEverySetMode = false;
          sawForget = false;
          events.push(`wire:setMode:${bytes[3]}`);
        }
      });

      const out = await runPlan(mock, {
        plan: p.plan,
        before: beforeMac,
        ctx,
        home: 0,
        mode: 1,
        hooks: {
          modeForget: () => { sawForget = true; events.push('hook:forget'); },
          modeNote: (m) => events.push(`hook:note:${m}`),
          ...(withOtherKeymaps ? { otherKeymaps: beforeWin.profiles.map((pr) => pr.keymap) } : {}),
        },
      });
      detach();

      expect(out.end).toBe('stopped');
      expect(out.why).toBe('modeMoved');
      expect(out.back).toBe(true);
      expect(out.otherBank).toBe(!withOtherKeymaps);
      expect(mock.hardwareMode).toBe(1);
      expect(forgetBeforeEverySetMode).toBe(true);

      // Bank 1 (active mode) is back to beforeMac in BOTH RAM and flash.
      expect(diffSection('keymap', 0, beforeMac, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
      if (withOtherKeymaps) {
        // Bank 0 (other bank) is ALSO back to beforeWin in RAM before replug...
        expect(diffSection('keymap', 0, beforeWin, mock.snapshotBoard('ram', 0), ctx)).toEqual([]);
      } else {
        // Without otherKeymaps, bank 0 RAM still holds the stray writes (reported by otherBank: true).
        expect(diffSection('keymap', 0, beforeWin, mock.snapshotBoard('ram', 0), ctx).length).toBeGreaterThan(0);
      }

      mock.simulateReplug();
      expect(diffSection('keymap', 0, beforeMac, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);

      if (withOtherKeymaps) {
        // ...and in FLASH after replug!
        expect(diffSection('keymap', 0, beforeWin, mock.snapshotBoard('ram', 0), ctx)).toEqual([]);
        expect(events).toContain('wire:setMode:1');
        expect(events).toContain('wire:setMode:0');
      }
      await mock.close();
    }
  });

  it('profileMoved onto an already-finished profile during a later profile preserves the finished profile in wanted state (RAM & flash)', async () => {
    const { mock, before, ctx, restorePlan, restoreWanted } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
    // Profile 0 finishes completely, then during Profile 1's keymap writes, hardware switches back to Profile 0!
    // Profile 0 has 4 setKeycodes; Profile 1's 2nd setKeycode is overall setKeycode #6.
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 6 }, action: { type: 'switchProfile', to: 0, timing: 'before' } });

    const out = await runPlan(mock, { plan: restorePlan, before, ctx, home: 0, mode: 0 });
    expect(out.end).toBe('stopped');
    expect(out.at).toEqual({ section: 'keymap', profile: 1 });
    expect(out.why).toBe('profileMoved');
    expect(out.back).toBe(true);
    expect(out.active).toBe(0);
    // Profile 0 is in `done` and MUST still equal restoreWanted (both RAM and flash), while Profile 1 equals `before`!
    assertBoardSectionsMatch(mock.snapshotBoard('ram'), before, restoreWanted, out.done, ctx, 'RAM');
    mock.simulateReplug();
    assertBoardSectionsMatch(mock.snapshotBoard('ram'), before, restoreWanted, out.done, ctx, 'FLASH');
    await mock.close();
  });

  it('commit without reply that LANDED in flash is reverted in flash by put-back (even if put-back try 1 fails and try 2 sees RAM already equal)', async () => {
    const { mock, before, ctx, restorePlan, restoreWanted } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
    // Commit #2 is profile 0 LAYOUT (commit #1 is MACRO).
    // 1) Forward commit:LAYOUT drops reply BUT LANDS in flash!
    mock.addFault({ when: { kind: 'named', name: 'commit:LAYOUT', nth: 1 }, action: { type: 'dropReply', lands: true } });
    // 2) Put-back attempt 1 writes RAM back to `before`, then its commit:LAYOUT ALSO drops reply WITHOUT landing!
    //    Put-back attempt 2 will read RAM (which ALREADY equals `before`!) and MUST STILL commit so flash reverts!
    mock.addFault({ when: { kind: 'named', name: 'commit:LAYOUT', nth: 2 }, action: { type: 'dropReply', lands: false } });

    const out = await runPlan(mock, { plan: restorePlan, before, ctx, home: 0, mode: 0 });
    expect(out.end).toBe('stopped');
    expect(out.at).toEqual({ section: 'keymap', profile: 0 });
    expect(out.why).toBe('noReply');
    expect(out.back).toBe(true);
    expect(mock.faultsFired).toBe(2);

    assertBoardSectionsMatch(mock.snapshotBoard('ram'), before, restoreWanted, out.done, ctx, 'RAM');
    mock.simulateReplug();
    assertBoardSectionsMatch(mock.snapshotBoard('ram'), before, restoreWanted, out.done, ctx, 'FLASH');
    await mock.close();
  });

  it('put-back double-failure reports back=false and still returns to home', async () => {
    const { mock, before, ctx, copyPlan } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
    // Refuse on 2nd keymap write, then persistently refuse all subsequent setKeycode calls so both put-back tries fail.
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'refuse' }, times: Infinity });

    const out = await runPlan(mock, { plan: copyPlan, before, ctx, home: 0, mode: 0 });
    expect(out.end).toBe('stopped');
    expect(out.at).toEqual({ section: 'keymap', profile: 2 });
    expect(out.why).toBe('refused');
    expect(out.back).toBe(false);
    expect(out.active).toBe(0);
    expect(mock.hardwareProfile).toBe(0);
    await mock.close();
  });

  it('A2 Sweep: switching p -> q -> p between two writes of keymap, advanced, or lighting puts back both p and q (restore & copy; q = source, finished, or untouched) with 0 writes and 0 commits on equal profiles', async () => {
    interface SweepCase {
      label: string;
      kind: 'restore' | 'copy';
      section: 'keymap' | 'advanced' | 'lighting';
      p: number; // profile being written
      q: number; // profile user switched to and back from
      resetTravelOnAdvanced?: boolean;
      /** Which data write inside `(section, p)` is diverted to `q` (1-based within that section). */
      divertWriteInSection: number;
      /** True when diverting this write actually mutates `q` (false when copying `q`'s own identical keymap/lighting back into `q`). */
      expectDirtied: boolean;
    }

    const cases: SweepCase[] = [
      // Restore: p = 1, q = 0 (already-finished profile!)
      { label: 'restore keymap p1->q0(finished)->p1', kind: 'restore', section: 'keymap', p: 1, q: 0, divertWriteInSection: 2, expectDirtied: true },
      { label: 'restore advanced(reset) p1->q0(finished)->p1', kind: 'restore', section: 'advanced', p: 1, q: 0, resetTravelOnAdvanced: true, divertWriteInSection: 1, expectDirtied: true },
      { label: 'restore advanced(no-reset, travel write) p1->q0(finished)->p1', kind: 'restore', section: 'advanced', p: 1, q: 0, resetTravelOnAdvanced: false, divertWriteInSection: 3, expectDirtied: true },
      { label: 'restore lighting p1->q0(finished)->p1', kind: 'restore', section: 'lighting', p: 1, q: 0, divertWriteInSection: 2, expectDirtied: true },
      // Restore: p = 1, q = 3 (untouched profile!)
      { label: 'restore keymap p1->q3(untouched)->p1', kind: 'restore', section: 'keymap', p: 1, q: 3, divertWriteInSection: 2, expectDirtied: true },
      { label: 'restore advanced(reset) p1->q3(untouched)->p1', kind: 'restore', section: 'advanced', p: 1, q: 3, resetTravelOnAdvanced: true, divertWriteInSection: 1, expectDirtied: true },
      { label: 'restore lighting p1->q3(untouched)->p1', kind: 'restore', section: 'lighting', p: 1, q: 3, divertWriteInSection: 2, expectDirtied: true },
      // Copy (source = 1, target = 2): q = 1 (copy source!)
      // Keymap & lighting writes equal source q=1's own values -> q=1 stays equal and gets 0 writes & 0 commits!
      // Advanced op on resetTravelOnAdvanced board DOES reset source q=1's travel -> q=1 IS dirtied and put back + committed!
      { label: 'copy keymap p2->q1(source)->p2', kind: 'copy', section: 'keymap', p: 2, q: 1, divertWriteInSection: 2, expectDirtied: false },
      { label: 'copy advanced(reset) p2->q1(source)->p2', kind: 'copy', section: 'advanced', p: 2, q: 1, resetTravelOnAdvanced: true, divertWriteInSection: 1, expectDirtied: true },
      { label: 'copy lighting p2->q1(source)->p2', kind: 'copy', section: 'lighting', p: 2, q: 1, divertWriteInSection: 2, expectDirtied: false },
      // Copy (source = 1, target = 2): q = 0 (untouched profile!)
      { label: 'copy keymap p2->q0(untouched)->p2', kind: 'copy', section: 'keymap', p: 2, q: 0, divertWriteInSection: 2, expectDirtied: true },
      { label: 'copy advanced(no-reset) p2->q0(untouched)->p2', kind: 'copy', section: 'advanced', p: 2, q: 0, resetTravelOnAdvanced: false, divertWriteInSection: 2, expectDirtied: true },
      { label: 'copy lighting p2->q0(untouched)->p2', kind: 'copy', section: 'lighting', p: 2, q: 0, divertWriteInSection: 2, expectDirtied: true },
    ];

    for (const c of cases) {
      // Find the global dataWrite index for the target write inside `(c.section, c.p)` using a clean dry run.
      const probe = await setupFixture({ home: 0, resetTravelOnAdvanced: c.resetTravelOnAdvanced ?? false });
      const probePlan = c.kind === 'restore' ? probe.restorePlan : probe.copyPlan;
      let probeStart = -1;
      let probeEnd = -1;
      await runPlan(probe.mock, {
        plan: probePlan,
        before: probe.before,
        ctx: probe.ctx,
        home: 0,
        mode: 0,
        hooks: {
          progress: (at) => {
            if (at.section === c.section && at.profile === c.p) {
              probeStart = probe.mock.outLog.length;
            } else if (probeStart >= 0 && probeEnd < 0) {
              probeEnd = probe.mock.outLog.length;
            }
          },
        },
      });
      if (probeEnd < 0) probeEnd = probe.mock.outLog.length;
      let dataWriteSeq = 0;
      const sectionDataWriteGlobalIndices: number[] = [];
      for (let i = 0; i < probe.mock.outLog.length; i++) {
        if (isDataWriteFrame(probe.mock.outLog[i])) {
          dataWriteSeq++;
          if (i >= probeStart && i < probeEnd) sectionDataWriteGlobalIndices.push(dataWriteSeq);
        }
      }
      await probe.mock.close();

      expect(sectionDataWriteGlobalIndices.length, `${c.label}: needs >= 2 writes`).toBeGreaterThanOrEqual(2);
      const targetDw = sectionDataWriteGlobalIndices[Math.min(c.divertWriteInSection - 1, sectionDataWriteGlobalIndices.length - 1)];
      const nextDw = targetDw + 1;

      // Real run: switch p -> q right before `targetDw`, and switch q -> p right before `nextDw`
      // (or right after `targetDw` if `targetDw` is the last write) so the write lands in q while p sees a mismatch.
      const fx = await setupFixture({ home: 0, resetTravelOnAdvanced: c.resetTravelOnAdvanced ?? false, globalLog: ALL_RUN_FRAMES });
      const plan = c.kind === 'restore' ? fx.restorePlan : fx.copyPlan;
      const wanted = c.kind === 'restore' ? fx.restoreWanted : fx.copyWanted;

      if (c.divertWriteInSection < sectionDataWriteGlobalIndices.length) {
        fx.mock.addFault({ when: { kind: 'nthDataWrite', n: targetDw }, action: { type: 'switchProfile', to: c.q, timing: 'before' } });
        fx.mock.addFault({ when: { kind: 'nthDataWrite', n: nextDw }, action: { type: 'switchProfile', to: c.p, timing: 'before' } });
      } else {
        fx.mock.addFault({ when: { kind: 'nthDataWrite', n: targetDw }, action: { type: 'switchAwayAndBack', to: c.q } });
      }

      let sectionLogStart = -1;
      const out = await runPlan(fx.mock, {
        plan,
        before: fx.before,
        ctx: fx.ctx,
        home: 0,
        mode: 0,
        hooks: {
          progress: (at) => {
            if (at.section === c.section && at.profile === c.p) sectionLogStart = fx.mock.outLog.length;
          },
        },
      });

      expect(sectionLogStart, c.label).toBeGreaterThanOrEqual(0);
      expect(out.end, c.label).toBe('stopped');
      expect(out.at, c.label).toEqual({ section: c.section, profile: c.p });
      expect(out.why, c.label).toBe('mismatch');
      expect(out.back, c.label).toBe(true);
      expect(out.active, c.label).toBe(0);
      expect(fx.mock.hardwareProfile, c.label).toBe(0);

      // Every profile (p, q, finished, untouched, copy source) matches expected in RAM AND flash!
      assertBoardSectionsMatch(fx.mock.snapshotBoard('ram'), fx.before, wanted, out.done, fx.ctx, `${c.label} RAM`);
      fx.mock.simulateReplug();
      assertBoardSectionsMatch(fx.mock.snapshotBoard('ram'), fx.before, wanted, out.done, fx.ctx, `${c.label} FLASH`);

      // Inspect frames sent during this failing section + put-back + sweep:
      // every equal profile r (r !== p && r !== q) MUST be visited (selected) and receive 0 data writes and 0 commits!
      const tail = fx.mock.outLog.slice(sectionLogStart);
      let curSel = -1;
      const visited = new Set<number>();
      const writesPerProfile = [0, 0, 0, 0];
      const commitsPerProfile = [0, 0, 0, 0];
      for (const req of tail) {
        const fn = frameNameOf(req);
        if (fn === 'setActiveProfile') {
          curSel = req[3];
          visited.add(curSel);
        } else if (curSel >= 0 && curSel < PROFILE_SLOTS) {
          if (isDataWriteFrame(req)) writesPerProfile[curSel]++;
          if (fn.startsWith('commit:')) commitsPerProfile[curSel]++;
        }
      }
      for (let r = 0; r < PROFILE_SLOTS; r++) {
        if (r === c.p || r === c.q) continue;
        expect(visited.has(r), `${c.label}: sweep did not inspect equal profile ${r}`).toBe(true);
        expect(writesPerProfile[r], `${c.label}: equal profile ${r} got data writes`).toBe(0);
        expect(commitsPerProfile[r], `${c.label}: equal profile ${r} got commit frames`).toBe(0);
      }
      // Swept profile q: written and committed iff the diverted write actually mutated q; 0 writes & 0 commits if still equal!
      expect(visited.has(c.q), `${c.label}: sweep did not visit profile ${c.q}`).toBe(true);
      if (c.expectDirtied) {
        expect(writesPerProfile[c.q], `${c.label}: dirtied profile ${c.q} was not written back`).toBeGreaterThan(0);
        expect(commitsPerProfile[c.q], `${c.label}: dirtied profile ${c.q} was not committed`).toBeGreaterThan(0);
      } else {
        expect(writesPerProfile[c.q], `${c.label}: equal profile ${c.q} got data writes`).toBe(0);
        expect(commitsPerProfile[c.q], `${c.label}: equal profile ${c.q} got commit frames`).toBe(0);
      }

      await fx.mock.close();
    }
  });

  it('A2 Sweep: cannot read or cannot put back another profile during sweep reports back=false and still returns to home', async () => {
    // 1. Unreadable other profile during sweep (dropReply on getKeymapRow while profile 3 is active during sweep)
    {
      const fx = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      // Copy target is profile 2. Fail on 2nd setKeycode of profile 2, then block reading profile 3 during sweep.
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
      fx.mock.addFault({
        when: {
          kind: 'match',
          predicate: (_req, ctx) => ctx.name === 'getKeymapRow' && ctx.activeProfile === 3,
        },
        action: { type: 'dropReply', lands: false },
        times: Infinity,
      });

      const out = await runPlan(fx.mock, { plan: fx.copyPlan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.at).toEqual({ section: 'keymap', profile: 2 });
      expect(out.back).toBe(false);
      expect(out.active).toBe(0);
      expect(fx.mock.hardwareProfile).toBe(0);
      await fx.mock.close();
    }

    // 2. Dirtied other profile q=0 cannot be put back (refuse setKeycode while activeProfile===0) -> back=false
    {
      const fx = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchAwayAndBack', to: 0 } });
      fx.mock.addFault({
        when: {
          kind: 'match',
          predicate: (_req, ctx) => ctx.name === 'setKeycode' && ctx.activeProfile === 0,
        },
        action: { type: 'refuse' },
        times: Infinity,
      });

      const out = await runPlan(fx.mock, { plan: fx.copyPlan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.at).toEqual({ section: 'keymap', profile: 2 });
      expect(out.why).toBe('mismatch');
      expect(out.back).toBe(false);
      expect(out.active).toBe(0);
      expect(fx.mock.hardwareProfile).toBe(0);
      await fx.mock.close();
    }
  });

  it('A2 two-fault put-back guards: b-pb-verify, b-pb-mode, b-pb-after, b-pb-gate, b-commit-order, b-sweep-midmove, b-sweep-other, b-otherback', async () => {
    const q = keyByName('Q');
    const w = keyByName('W');

    // 1. b-pb-verify: wrong stored value during put-back try 1 only -> retries try 2 (back=true, RAM & flash clean);
    //    wrong stored value on BOTH put-back tries -> back=false!
    for (const badTries of [1, 2] as const) {
      const fx = await setupFixture({ home: 0, keymapBanks: true, globalLog: ALL_RUN_FRAMES });
      const beforeOther = fx.mock.snapshotBoard('ram', 1);
      // Forward copyPlan target=2: fail 2nd setKeycode so 1st setKeycode landed in profile 2 RAM.
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
      // Put-back setKeycode #3 (try 1) and optionally #4 (try 2) store a wrong value!
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'wrongValue' }, times: badTries });

      const out = await runPlan(fx.mock, { plan: fx.copyPlan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
      expect(out.end, `b-pb-verify(${badTries})`).toBe('stopped');
      expect(out.back, `b-pb-verify(${badTries})`).toBe(badTries === 1);
      if (badTries === 1) {
        assertBoardSectionsMatch(fx.mock.snapshotBoard('ram', 0), fx.before, fx.copyWanted, out.done, fx.ctx, 'b-pb-verify RAM b0');
        assertAllSectionsEqual(beforeOther, fx.mock.snapshotBoard('ram', 1), fx.ctx, 'b-pb-verify RAM b1');
        fx.mock.simulateReplug();
        assertBoardSectionsMatch(fx.mock.snapshotBoard('ram', 0), fx.before, fx.copyWanted, out.done, fx.ctx, 'b-pb-verify FLASH b0');
        assertAllSectionsEqual(beforeOther, fx.mock.snapshotBoard('ram', 1), fx.ctx, 'b-pb-verify FLASH b1');
      }
      await fx.mock.close();
    }

    // 2. b-pb-mode: mode moves right before put-back's modeBeforeCommit -> must NOT commit in the wrong mode!
    for (const moveTries of [1, 2] as const) {
      const fx = await setupFixture({ home: 0, keymapBanks: true, globalLog: ALL_RUN_FRAMES });
      const beforeOther = fx.mock.snapshotBoard('ram', 1);
      // Forward copyPlan target=2: fail 2nd setKeycode.
      // getSystemMode calls: #1 forward step-1 check, #2 post-failure foundMode check,
      // #3 put-back try 1 start, #4 put-back try 1 modeBeforeCommit!
      // When try 1 skips commit and loops to try 2: #5 try 2 start (sees 1 -> ensureSystemMode -> #6 confirm 0), #7 try 2 modeBeforeCommit!
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
      fx.mock.addFault({ when: { kind: 'named', name: 'getSystemMode', nth: 4 }, action: { type: 'switchMode', to: 1, timing: 'before' } });
      if (moveTries === 2) {
        fx.mock.addFault({ when: { kind: 'named', name: 'getSystemMode', nth: 7 }, action: { type: 'switchMode', to: 1, timing: 'before' } });
      }

      const commitsInWrongMode: number[] = [];
      const detach = fx.mock.onPacketRaw((dir, bytes) => {
        if (dir === 'out' && frameNameOf(Array.from(bytes)) === 'commit:LAYOUT' && fx.mock.hardwareMode !== 0) {
          commitsInWrongMode.push(fx.mock.hardwareMode);
        }
      });

      const out = await runPlan(fx.mock, { plan: fx.copyPlan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
      detach();
      expect(commitsInWrongMode, `b-pb-mode(${moveTries}): committed LAYOUT in wrong mode`).toEqual([]);
      expect(out.end, `b-pb-mode(${moveTries})`).toBe('stopped');
      expect(out.back, `b-pb-mode(${moveTries})`).toBe(moveTries === 1);
      if (moveTries === 1) {
        assertBoardSectionsMatch(fx.mock.snapshotBoard('ram', 0), fx.before, fx.copyWanted, out.done, fx.ctx, 'b-pb-mode RAM b0');
        assertAllSectionsEqual(beforeOther, fx.mock.snapshotBoard('ram', 1), fx.ctx, 'b-pb-mode RAM b1');
        fx.mock.simulateReplug();
        assertBoardSectionsMatch(fx.mock.snapshotBoard('ram', 0), fx.before, fx.copyWanted, out.done, fx.ctx, 'b-pb-mode FLASH b0');
        assertAllSectionsEqual(beforeOther, fx.mock.snapshotBoard('ram', 1), fx.ctx, 'b-pb-mode FLASH b1');
      }
      await fx.mock.close();
    }

    // 3. b-pb-after: forward commit:LAYOUT drops reply BUT LANDS in bank 0 flash; during put-back try 1,
    //    mode moves 0 -> 1 right BEFORE commit:LAYOUT so try 1 commits bank 1 instead of bank 0!
    //    modeAfterCommit MUST catch it so try 2 commits bank 0 (or returns back=false if both tries move)!
    for (const moveTries of [1, 2] as const) {
      const fx = await setupFixture({ home: 0, keymapBanks: true, globalLog: ALL_RUN_FRAMES });
      const beforeOther = fx.mock.snapshotBoard('ram', 1);
      // Forward commit:LAYOUT (#1) drops reply AND lands in bank 0 flash!
      fx.mock.addFault({ when: { kind: 'named', name: 'commit:LAYOUT', nth: 1 }, action: { type: 'dropReply', lands: true } });
      // Put-back try 1 commit:LAYOUT (#2) (and try 2 commit:LAYOUT #3 when moveTries===2): mode switches 0 -> 1 right before commit!
      fx.mock.addFault({ when: { kind: 'named', name: 'commit:LAYOUT', nth: 2 }, action: { type: 'switchMode', to: 1, timing: 'before' }, times: moveTries });

      const out = await runPlan(fx.mock, { plan: fx.copyPlan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
      expect(out.end, `b-pb-after(${moveTries})`).toBe('stopped');
      expect(out.back, `b-pb-after(${moveTries})`).toBe(moveTries === 1);
      if (moveTries === 1) {
        assertBoardSectionsMatch(fx.mock.snapshotBoard('ram', 0), fx.before, fx.copyWanted, out.done, fx.ctx, 'b-pb-after RAM b0');
        assertAllSectionsEqual(beforeOther, fx.mock.snapshotBoard('ram', 1), fx.ctx, 'b-pb-after RAM b1');
        fx.mock.simulateReplug();
        assertBoardSectionsMatch(fx.mock.snapshotBoard('ram', 0), fx.before, fx.copyWanted, out.done, fx.ctx, 'b-pb-after FLASH b0');
        assertAllSectionsEqual(beforeOther, fx.mock.snapshotBoard('ram', 1), fx.ctx, 'b-pb-after FLASH b1');
      }
      await fx.mock.close();
    }

    // 4. b-pb-gate: modeMoved during keymap + ensureSystemMode(mode) fails both tries -> must NOT enter putBackTarget for `mode`!
    {
      const fx = await setupFixture({ home: 0, keymapBanks: true, globalLog: ALL_RUN_FRAMES });
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 1, timing: 'before' } });
      // Drop both tries of ensureSystemMode(t, 0) in put-back step 1; if b-pb-gate is removed, putBackTarget would call setSystemMode a 3rd time and commit!
      fx.mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 1 }, action: { type: 'dropReply', lands: false }, times: 2 });

      const out = await runPlan(fx.mock, { plan: fx.copyPlan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.why).toBe('modeMoved');
      expect(out.back).toBe(false);
      expect(out.otherBank).toBe(true);
      expect(fx.mock.outLog.filter((r) => frameNameOf(r) === 'setSystemMode')).toHaveLength(2);
      expect(fx.mock.outLog.filter((r) => frameNameOf(r) === 'commit:LAYOUT')).toEqual([]);
      await fx.mock.close();
    }

    // 5. b-commit-order: travel-only forward section fails while an advanced op also differs during put-back ->
    //    merged commit order MUST be ADVANCED then PERFORMANCE (never PERFORMANCE then ADVANCED)!
    {
      const fx = await setupFixture({ home: 0, resetTravelOnAdvanced: false, globalLog: ALL_RUN_FRAMES });
      const src = toSource(fx.before);
      src.profiles[0].travel![q.id].normalPress = 1.65;
      src.profiles[0].travel![q.id].normalRelease = 1.65;
      src.profiles[0].travel![w.id].normalPress = 1.75;
      src.profiles[0].travel![w.id].normalRelease = 1.75;
      const p = planBoard(src, fx.before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, fx.ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      // Fail 2nd setPerformance, and simultaneously inject an advanced DKS record on Q so put-back must clear Q's advanced op + restore travel!
      fx.mock.addFault({ when: { kind: 'named', name: 'setPerformance', nth: 2 }, action: { type: 'dropReply', lands: false } });
      let injected = false;
      const detach = fx.mock.onPacketRaw((dir, bytes) => {
        if (!injected && dir === 'out' && frameNameOf(Array.from(bytes)) === 'setPerformance') {
          injected = true;
          fx.mock.injectAdvanced(0, q, [1, 0x04, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 10, 25]);
        }
      });

      const out = await runPlan(fx.mock, { plan: p.plan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
      detach();
      expect(out.end).toBe('stopped');
      expect(out.back).toBe(true);
      const commits = fx.mock.outLog.map(frameNameOf).filter((n) => n.startsWith('commit:'));
      expect(commits).toEqual(['commit:ADVANCED', 'commit:PERFORMANCE']);
      await fx.mock.close();
    }

    // 6. b-sweep-midmove: profile moves away from an equal swept profile r=3 mid-readSection ->
    //    try 1 only: retries try 2 and sends 0 writes/commits to r=3 (back=true); both tries: back=false & 0 commits to r=3!
    for (const moveTries of [1, 2] as const) {
      const fx = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      // Copy target is profile 2; fail 2nd setKeycode -> put back profile 2 -> sweep 0, 1, 3.
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
      // During sweep read of untouched equal profile 3, switch hardware 3 -> 1 mid-readSection (so readNow mixes p3 & p1)!
      fx.mock.addFault({
        when: { kind: 'match', predicate: (_req, ctx) => ctx.name === 'getKeymapRow' && ctx.activeProfile === 3 },
        action: { type: 'switchProfile', to: 1, timing: 'before' },
        times: moveTries,
      });

      const out = await runPlan(fx.mock, { plan: fx.copyPlan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
      expect(out.end, `b-sweep-midmove(${moveTries})`).toBe('stopped');
      expect(out.back, `b-sweep-midmove(${moveTries})`).toBe(moveTries === 1);
      // Equal profile 3 MUST receive 0 commit:LAYOUT frames!
      let curSel = -1;
      let commitsOn3 = 0;
      for (const req of fx.mock.outLog) {
        const fn = frameNameOf(req);
        if (fn === 'setActiveProfile') curSel = req[3];
        else if (curSel === 3 && fn === 'commit:LAYOUT') commitsOn3++;
      }
      expect(commitsOn3, `b-sweep-midmove(${moveTries}): committed equal profile 3`).toBe(0);
      await fx.mock.close();
    }

    // 7. b-sweep-other: 2-bank modeMoved during keymap with otherKeymaps; repair/sweep of untouched profile 3 in other bank fails -> back=false, otherBank=true!
    {
      const fx = await setupFixture({ home: 0, keymapBanks: true, mode: 1, globalLog: ALL_RUN_FRAMES });
      const beforeWin = fx.mock.snapshotBoard('ram', 0);
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
      fx.mock.addFault({
        when: { kind: 'match', predicate: (_req, ctx) => ctx.name === 'getKeymapRow' && ctx.systemMode === 0 && ctx.activeProfile === 3 },
        action: { type: 'dropReply', lands: false },
        times: Infinity,
      });

      const out = await runPlan(fx.mock, {
        plan: fx.copyPlan,
        before: fx.before,
        ctx: fx.ctx,
        home: 0,
        mode: 1,
        hooks: { otherKeymaps: beforeWin.profiles.map((p) => p.keymap) },
      });
      expect(out.end).toBe('stopped');
      expect(out.why).toBe('modeMoved');
      expect(out.back).toBe(false);
      expect(out.otherBank).toBe(true);
      await fx.mock.close();
    }

    // 8. b-otherback: 2-bank modeMoved during keymap with otherKeymaps; both banks repaired, THEN final switch back to `mode` fails -> back=false!
    {
      const fx = await setupFixture({ home: 0, keymapBanks: true, mode: 1, globalLog: ALL_RUN_FRAMES });
      const beforeWin = fx.mock.snapshotBoard('ram', 0);
      fx.mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
      // setSystemMode #1: 0 -> 1 (step 1 put-back); #2: 1 -> 0 (enter other bank); #3 & #4: 0 -> 1 (backToMode)!
      fx.mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 3 }, action: { type: 'dropReply', lands: false }, times: 2 });

      const out = await runPlan(fx.mock, {
        plan: fx.copyPlan,
        before: fx.before,
        ctx: fx.ctx,
        home: 0,
        mode: 1,
        hooks: { otherKeymaps: beforeWin.profiles.map((p) => p.keymap) },
      });
      expect(out.end).toBe('stopped');
      expect(out.why).toBe('modeMoved');
      expect(out.back).toBe(false);
      expect(fx.mock.hardwareMode).toBe(0);
      await fx.mock.close();
    }
  });

  it('travelWrites refusal in step 2: before any write (travel-only) puts nothing back; after advanced op puts back advanced+travel', async () => {
    const q = keyByName('Q');
    const w = keyByName('W');

    // 1. Travel-only: inject unknown travel mode 9 right before getPerformance -> travelWrites refuses with 0 writes sent
    {
      const { mock, before, ctx } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      const src = toSource(before);
      src.profiles[0].travel![q.id].normalPress = 1.65;
      src.profiles[0].travel![q.id].normalRelease = 1.65;
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      mock.injectTravelMode(0, q, 9);
      mock.resetCounters();
      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.why).toBe('refused');
      expect(out.back).toBe(true);
      // 0 setPerformance and 0 commits sent!
      const names = mock.outLog.map(frameNameOf);
      expect(names).not.toContain('setPerformance');
      expect(names.filter((n) => n.startsWith('commit:'))).toEqual([]);
      await mock.close();
    }

    // 2. Advanced op written, THEN travelWrites refuses -> puts back the advanced op!
    {
      const { mock, before, ctx } = await setupFixture({ home: 0, resetTravelOnAdvanced: false, globalLog: ALL_RUN_FRAMES });
      const src = toSource(before);
      src.profiles[0].advanced![w.id] = { mode: 1, row: w.row, col: w.col, type: 'DKS', keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], deadzones: [1.0, 2.5] };
      src.profiles[0].travel![q.id].normalPress = 1.65;
      src.profiles[0].travel![q.id].normalRelease = 1.65;
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      mock.injectTravelMode(0, q, 9); // Q's travel becomes unknown, W's advanced op was written before Q's travelWrites fails
      mock.resetCounters();
      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.why).toBe('refused');
      expect(out.back).toBe(true);
      // W's DKS was cleared back to NONE in RAM and flash, while Q's unknown travel is reported in `cannot`!
      expect(mock.snapshotBoard('ram').profiles[0].advanced[w.id].type).toBe('NONE');
      mock.simulateReplug();
      expect(mock.snapshotBoard('ram').profiles[0].advanced[w.id].type).toBe('NONE');
      await mock.close();
    }
  });

  it('returnToHome at end of runPlan retries once, and reports actual active profile when both tries fail', async () => {
    // 1. Retry succeeds on try 2
    {
      const { mock, before, ctx, copyPlan } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      mock.addFault({
        when: { kind: 'match', predicate: (req, c) => c.name === 'setActiveProfile' && req[3] === 0 },
        action: { type: 'dropReply', lands: false },
      });
      const out = await runPlan(mock, { plan: copyPlan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('done');
      expect(out.active).toBe(0);
      expect(mock.hardwareProfile).toBe(0);
      await mock.close();
    }

    // 2. Both tries fail -> active reports actual profile (2), never throws
    {
      const { mock, before, ctx, copyPlan } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      mock.addFault({
        when: { kind: 'match', predicate: (req, c) => c.name === 'setActiveProfile' && req[3] === 0 },
        action: { type: 'dropReply', lands: false },
        times: 2,
      });
      const out = await runPlan(mock, { plan: copyPlan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('done');
      expect(out.active).toBe(2);
      await mock.close();
    }
  });

  it('put-back repairs unreadable macro slots (F1: falls back to macros=null and writes all 16 slots) and never throws on transport errors', async () => {
    const { mock, before, ctx, restorePlan } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
    // Fail step 3 macro read-back with an IO error, AND fail put-back's initial macro read with an IO error so put-back
    // falls back to `macros: null` and rewrites all 16 slots from `before`, then verifies & commits cleanly!
    mock.addFault({ when: { kind: 'named', name: 'getMacroMeta', nth: 1 }, action: { type: 'error', message: 'corrupt macro header' }, times: 2 });

    const out = await runPlan(mock, { plan: restorePlan, before, ctx, home: 0, mode: 0 });
    expect(out.end).toBe('stopped');
    expect(out.at).toEqual({ section: 'macros', profile: null });
    expect(out.why).toBe('error');
    expect(out.error).toContain('corrupt macro header');
    expect(out.back).toBe(true);
    expect(out.active).toBe(0);
    // All 16 macro slots written during put-back!
    const setMacroCalls = mock.outLog.filter((f) => frameNameOf(f) === 'setMacroMeta');
    expect(setMacroCalls.length).toBeGreaterThanOrEqual(MACRO_SLOTS);
    expect(diffSection('macros', null, before, mock.snapshotBoard('ram'), ctx)).toEqual([]);
    mock.simulateReplug();
    expect(diffSection('macros', null, before, mock.snapshotBoard('ram'), ctx)).toEqual([]);
    await mock.close();
  });
});

// ------------------------------------------------------------------ 4. Generated fault table (CODE-BRIEF-QOL2 §8 + STEP2-DESIGN A3)

type Place =
  | 'beforeSection'
  | 'firstWrite'
  | 'middleWrite'
  | 'lastWrite'
  | 'readBack'
  | 'beforeCommit'
  | 'atCommit'
  | 'afterCommit';

type FaultKind =
  | 'dropReplyLands'
  | 'dropReplyNoLand'
  | 'wrongValue'
  | 'refuse'
  | 'switchProfile'
  | 'switchMode'
  | 'unplug';

interface SectionTrace {
  at: At;
  startFrame: number; // 1-based inclusive
  endFrame: number;   // 1-based inclusive
  dataWrites: number[];
  readBackFrame: number | null;
  beforeCommitProfile: number | null;
  beforeCommitMode: number | null;
  commits: number[];
  afterCommitProfile: number | null;
  afterCommitMode: number | null;
  firstProfileCheck: number | null;
  firstModeCheck: number | null;
}

async function traceCleanRun(
  kind: 'restore' | 'copy',
  opts: { resetTravelOnAdvanced: boolean; keymapBanks: boolean },
): Promise<{ traces: SectionTrace[]; totalFrames: number }> {
  const fx = await setupFixture({ ...opts, home: 0 });
  const plan = kind === 'restore' ? fx.restorePlan : fx.copyPlan;
  const starts: { at: At; startFrame: number }[] = [];
  const res = await runPlan(fx.mock, {
    plan,
    before: fx.before,
    ctx: fx.ctx,
    home: 0,
    mode: 0,
    hooks: { progress: (at) => starts.push({ at, startFrame: fx.mock.outLog.length + 1 }) },
  });
  expect(res.end).toBe('done');
  const log = fx.mock.outLog;
  await fx.mock.close();

  const traces: SectionTrace[] = [];
  for (let i = 0; i < starts.length; i++) {
    const startFrame = starts[i].startFrame;
    // End of last section excludes the final returnToHome (last setActiveProfile(home) + getActiveProfile).
    const endFrame = i + 1 < starts.length ? starts[i + 1].startFrame - 1 : log.length - 2;
    const dataWrites: number[] = [];
    const commits: number[] = [];
    let firstProfileCheck: number | null = null;
    let firstModeCheck: number | null = null;

    for (let f = startFrame; f <= endFrame; f++) {
      const req = log[f - 1];
      const name = frameNameOf(req);
      if (firstProfileCheck === null && name === 'getActiveProfile') firstProfileCheck = f;
      if (firstModeCheck === null && name === 'getSystemMode') firstModeCheck = f;
      if (isDataWriteFrame(req)) dataWrites.push(f);
      if (name.startsWith('commit:')) commits.push(f);
    }

    const lastWrite = dataWrites[dataWrites.length - 1] ?? startFrame;
    let readBackFrame: number | null = null;
    let beforeCommitProfile: number | null = null;
    let beforeCommitMode: number | null = null;
    const firstCommit = commits[0] ?? (endFrame + 1);
    const lastCommit = commits[commits.length - 1] ?? 0;

    for (let f = lastWrite + 1; f < firstCommit; f++) {
      const name = frameNameOf(log[f - 1]);
      if (readBackFrame === null && name !== 'getActiveProfile' && name !== 'getSystemMode') {
        readBackFrame = f;
      } else if (readBackFrame !== null) {
        if (name === 'getActiveProfile') beforeCommitProfile = f;
        if (name === 'getSystemMode') beforeCommitMode = f;
      }
    }

    let afterCommitProfile: number | null = null;
    let afterCommitMode: number | null = null;
    if (lastCommit > 0) {
      for (let f = lastCommit + 1; f <= endFrame; f++) {
        const name = frameNameOf(log[f - 1]);
        if (name === 'getActiveProfile') afterCommitProfile = f;
        if (name === 'getSystemMode') afterCommitMode = f;
      }
    }

    traces.push({
      at: starts[i].at,
      startFrame,
      endFrame,
      dataWrites,
      readBackFrame,
      beforeCommitProfile,
      beforeCommitMode,
      commits,
      afterCommitProfile,
      afterCommitMode,
      firstProfileCheck,
      firstModeCheck,
    });
  }
  return { traces, totalFrames: log.length };
}

interface GeneratedFaultCase {
  label: string;
  kind: 'restore' | 'copy';
  resetTravelOnAdvanced: boolean;
  keymapBanks: boolean;
  passOtherKeymaps: boolean;
  at: At;
  place: Place;
  fault: FaultKind;
  targetFrame: number;
  expectedWhy?: RunWhy;
  expectedEnd: 'stopped' | 'lost';
  expectedOtherBank: boolean;
  /** Whether mode was written back to `mode` (false when switchMode happens before any write). */
  expectModeRestored: boolean;
}

function buildFaultCases(
  kind: 'restore' | 'copy',
  traces: readonly SectionTrace[],
  opts: { resetTravelOnAdvanced: boolean; keymapBanks: boolean; passOtherKeymaps: boolean; sectionFilter?: (at: At) => boolean },
): GeneratedFaultCase[] {
  const cases: GeneratedFaultCase[] = [];
  const places: Place[] = [
    'beforeSection', 'firstWrite', 'middleWrite', 'lastWrite', 'readBack', 'beforeCommit', 'atCommit', 'afterCommit',
  ];
  const faults: FaultKind[] = [
    'dropReplyLands', 'dropReplyNoLand', 'wrongValue', 'refuse', 'switchProfile', 'switchMode', 'unplug',
  ];

  for (const tr of traces) {
    if (opts.sectionFilter && !opts.sectionFilter(tr.at)) continue;

    for (const place of places) {
      for (const fault of faults) {
        // Resolve exact frame index(es) for (tr, place, fault); `atCommit` covers EVERY commit group of the section (e.g. ADVANCED + PERFORMANCE).
        let targetFrames: { frame: number; tag: string }[] = [];
        if (place === 'beforeSection') {
          if (fault === 'wrongValue' || fault === 'dropReplyLands') continue;
          const f = fault === 'switchMode' ? tr.firstModeCheck : tr.firstProfileCheck;
          if (f !== null) targetFrames = [{ frame: f, tag: place }];
        } else if (place === 'firstWrite') {
          if (tr.dataWrites[0] !== undefined) targetFrames = [{ frame: tr.dataWrites[0], tag: place }];
        } else if (place === 'middleWrite') {
          if (tr.dataWrites.length < 3) continue;
          targetFrames = [{ frame: tr.dataWrites[Math.floor(tr.dataWrites.length / 2)], tag: place }];
        } else if (place === 'lastWrite') {
          if (tr.dataWrites.length < 2) continue;
          targetFrames = [{ frame: tr.dataWrites[tr.dataWrites.length - 1], tag: place }];
        } else if (place === 'readBack') {
          if (fault === 'dropReplyLands') continue; // reads have no side-effect to land
          if (tr.readBackFrame !== null) targetFrames = [{ frame: tr.readBackFrame, tag: place }];
        } else if (place === 'beforeCommit') {
          if (fault === 'wrongValue' || fault === 'dropReplyLands') continue;
          const f = fault === 'switchMode' ? tr.beforeCommitMode : tr.beforeCommitProfile;
          if (f !== null) targetFrames = [{ frame: f, tag: place }];
        } else if (place === 'atCommit') {
          if (fault === 'wrongValue') continue; // commit has no stored value to corrupt
          targetFrames = tr.commits.map((frame, idx) => ({ frame, tag: tr.commits.length > 1 ? `${place}#${idx + 1}` : place }));
        } else if (place === 'afterCommit') {
          if (fault === 'wrongValue' || fault === 'dropReplyLands') continue;
          const f = fault === 'switchMode' ? tr.afterCommitMode : tr.afterCommitProfile;
          if (f !== null) targetFrames = [{ frame: f, tag: place }];
        }

        if (targetFrames.length === 0) continue;

        const expectedEnd: 'stopped' | 'lost' = fault === 'unplug' ? 'lost' : 'stopped';
        const expectedWhy: RunWhy | undefined =
          fault === 'unplug' ? undefined
            : fault === 'dropReplyLands' || fault === 'dropReplyNoLand' ? 'noReply'
              : fault === 'wrongValue' ? 'mismatch'
                : fault === 'refuse' ? 'refused'
                  : fault === 'switchProfile' ? 'profileMoved'
                    : 'modeMoved';

        const afterFirstWrite = place !== 'beforeSection';
        const expectedOtherBank = fault === 'switchMode'
          && afterFirstWrite
          && tr.at.section === 'keymap'
          && !opts.passOtherKeymaps;

        for (const tf of targetFrames) {
          cases.push({
            label: `${kind}[reset=${opts.resetTravelOnAdvanced ? 1 : 0},banks=${opts.keymapBanks ? 1 : 0},okm=${opts.passOtherKeymaps ? 1 : 0}] ${atKey(tr.at)} @ ${tf.tag} : ${fault}`,
            kind,
            resetTravelOnAdvanced: opts.resetTravelOnAdvanced,
            keymapBanks: opts.keymapBanks,
            passOtherKeymaps: opts.passOtherKeymaps,
            at: tr.at,
            place,
            fault,
            targetFrame: tf.frame,
            expectedWhy,
            expectedEnd,
            expectedOtherBank,
            expectModeRestored: fault !== 'switchMode' || afterFirstWrite,
          });
        }
      }
    }
  }
  return cases;
}

describe('A3: Generated fault table (restore & copy × section × fault × place)', () => {
  it('verifies every generated fault case across RAM, flash (after replug), both profiles, active=home, and outcome fields', async () => {
    // 1. Full restore fault table (all 6 section types on profile 0 + macros + settings, plus profile 1 keymap/advanced)
    const restoreTraceReset = await traceCleanRun('restore', { resetTravelOnAdvanced: true, keymapBanks: true });
    // 2. Full copy fault table (keymap, advanced, lighting on target profile 2; source profile 1 untouched)
    const copyTraceReset = await traceCleanRun('copy', { resetTravelOnAdvanced: true, keymapBanks: false });
    // 3. Variant matrix: resetTravelOnAdvanced=false on advanced, and keymapBanks=true with otherKeymaps on keymap
    const restoreTraceNoReset = await traceCleanRun('restore', { resetTravelOnAdvanced: false, keymapBanks: false });

    const allCases: GeneratedFaultCase[] = [
      // Full restore: macros, p0(keymap, advanced, lighting, name), p1(keymap, advanced, lighting, name), settings!
      ...buildFaultCases('restore', restoreTraceReset.traces, {
        resetTravelOnAdvanced: true,
        keymapBanks: true,
        passOtherKeymaps: false,
      }),
      // Full copy: all 3 copy sections (p2 keymap, advanced, lighting) across all places × faults!
      ...buildFaultCases('copy', copyTraceReset.traces, {
        resetTravelOnAdvanced: true,
        keymapBanks: false,
        passOtherKeymaps: false,
      }),
      // Keyboard-kind variants:
      // - resetTravelOnAdvanced=false on advanced
      ...buildFaultCases('restore', restoreTraceNoReset.traces, {
        resetTravelOnAdvanced: false,
        keymapBanks: false,
        passOtherKeymaps: false,
        sectionFilter: (at) => at.section === 'advanced' && at.profile === 0,
      }),
      // - keymapBanks=true WITH otherKeymaps on keymap (both banks put back!)
      ...buildFaultCases('restore', restoreTraceReset.traces, {
        resetTravelOnAdvanced: true,
        keymapBanks: true,
        passOtherKeymaps: true,
        sectionFilter: (at) => at.section === 'keymap' && at.profile === 0,
      }),
    ];

    expect(allCases.length).toBe(676);

    for (const c of allCases) {
      const fx = await setupFixture({
        resetTravelOnAdvanced: c.resetTravelOnAdvanced,
        keymapBanks: c.keymapBanks,
        home: 0,
        globalLog: ALL_RUN_FRAMES,
      });
      const plan = c.kind === 'restore' ? fx.restorePlan : fx.copyPlan;
      const wanted = c.kind === 'restore' ? fx.restoreWanted : fx.copyWanted;
      const beforeOtherBank = c.keymapBanks ? fx.mock.snapshotBoard('ram', 1) : null;

      // Pick a distinct profile to switch to (never the section's own profile, and never copy source unless testing profile move)
      const otherProfile = c.at.profile === 3 ? 2 : 3;
      const action: FaultAction =
        c.fault === 'dropReplyLands' ? { type: 'dropReply', lands: true }
          : c.fault === 'dropReplyNoLand' ? { type: 'dropReply', lands: false }
            : c.fault === 'wrongValue' ? { type: 'wrongValue' }
              : c.fault === 'refuse' ? { type: 'refuse' }
                : c.fault === 'switchProfile' ? { type: 'switchProfile', to: otherProfile, timing: 'before' }
                  : c.fault === 'switchMode' ? { type: 'switchMode', to: 1, timing: 'before' }
                    : { type: 'unplug', lands: true };

      fx.mock.addFault({ when: { kind: 'nthFrame', n: c.targetFrame }, action });

      const out: RunOutcome = await runPlan(fx.mock, {
        plan,
        before: fx.before,
        ctx: fx.ctx,
        home: 0,
        mode: 0,
        hooks: c.passOtherKeymaps && beforeOtherBank
          ? { otherKeymaps: beforeOtherBank.profiles.map((p) => p.keymap) }
          : undefined,
      });

      expect(fx.mock.faultsFired, `${c.label}: fault did not fire`).toBe(1);
      expect(auditFrameLog(fx.mock.outLog, 'run'), `${c.label}: frame audit`).toBeNull();
      expect(out.end, c.label).toBe(c.expectedEnd);
      expect(out.at, c.label).toEqual(c.at);
      expect(out.why, c.label).toBe(c.expectedWhy);
      expect(out.otherBank, c.label).toBe(c.expectedOtherBank);

      if (c.fault === 'unplug') {
        expect(out.active, c.label).toBeNull();
        expect(fx.mock.connected, c.label).toBe(false);
        expect(fx.mock.outLog.length, `${c.label}: sent frame after unplug`).toBe(c.targetFrame);
        // Sections already in `done` must still be committed in flash after replug!
        fx.mock.simulateReplug();
        const flashAfterUnplug = fx.mock.snapshotBoard('ram', 0);
        for (const d of out.done) {
          expect(diffSection(d.section, d.profile, wanted, flashAfterUnplug, fx.ctx), `${c.label} done flash ${atKey(d)}`).toEqual([]);
        }
      } else {
        expect(out.back, c.label).toBe(true);
        expect(out.active, c.label).toBe(0);
        expect(fx.mock.hardwareProfile, c.label).toBe(0);
        if (c.expectModeRestored) {
          expect(fx.mock.hardwareMode, c.label).toBe(0);
        }

        // RAM check across ALL 4 profiles + macros + settings (automatically checks BOTH profiles after switchProfile!)
        const ram = fx.mock.snapshotBoard('ram', 0);
        assertBoardSectionsMatch(ram, fx.before, wanted, out.done, fx.ctx, `${c.label} RAM`, false);

        // If copy: source profile 1 is untouched in RAM!
        if (c.kind === 'copy') {
          for (const sec of ['keymap', 'advanced', 'lighting', 'name'] as Section[]) {
            expect(diffSection(sec, 1, fx.before, ram, fx.ctx), `${c.label} copy source RAM ${sec}`).toEqual([]);
          }
        }

        // Replug and check FLASH across ALL 4 profiles + macros + settings!
        fx.mock.simulateReplug();
        const flash = fx.mock.snapshotBoard('ram', 0);
        assertBoardSectionsMatch(flash, fx.before, wanted, out.done, fx.ctx, `${c.label} FLASH`, false);

        // When keymapBanks=true and otherKeymaps was provided, check the OTHER bank in flash too!
        if (c.keymapBanks && c.passOtherKeymaps && beforeOtherBank) {
          const otherFlash = fx.mock.snapshotBoard('ram', 1);
          for (let p = 0; p < PROFILE_SLOTS; p++) {
            expect(diffSection('keymap', p, beforeOtherBank, otherFlash, fx.ctx), `${c.label} otherBank FLASH p${p}`).toEqual([]);
          }
        }
      }

      await fx.mock.close();
    }
  }, 45_000);
});

// ------------------------------------------------------------------ 5. Seeded random run (200 rounds)

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('A3: Seeded random fault run (200 rounds)', () => {
  it('survives 200 seeded rounds with a fault at a random frame without throwing or corrupting RAM/flash', async () => {
    const rng = mulberry32(0x20261225);
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];
    const int = (lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));

    // Precompute clean frame counts for the 8 combinations of (kind, reset, banks) to avoid double-running every round.
    const cache = new Map<string, { frames: FrameName[]; dataFrames: number[]; dataWriteFrames: number[] }>();
    for (const kind of ['restore', 'copy'] as const) {
      for (const reset of [false, true]) {
        for (const banks of [false, true]) {
          const fx = await setupFixture({ resetTravelOnAdvanced: reset, keymapBanks: banks, home: 0 });
          const plan = kind === 'restore' ? fx.restorePlan : fx.copyPlan;
          await runPlan(fx.mock, { plan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
          const frames = fx.mock.outLog.map(frameNameOf);
          const dataFrames: number[] = [];
          const dataWriteFrames: number[] = [];
          fx.mock.outLog.forEach((req, idx) => {
            if (isDataWriteFrame(req)) {
              dataFrames.push(idx + 1);
              dataWriteFrames.push(idx + 1);
            } else if (!isWriteCommand(req) && frames[idx] !== 'getActiveProfile' && frames[idx] !== 'getSystemMode') {
              dataFrames.push(idx + 1);
            }
          });
          cache.set(`${kind}:${reset}:${banks}`, { frames, dataFrames, dataWriteFrames });
          await fx.mock.close();
        }
      }
    }

    const ROUNDS = 200;
    const faultTypes: (FaultKind | 'switchAwayAndBack')[] = [
      'dropReplyLands', 'dropReplyNoLand', 'wrongValue', 'refuse', 'switchProfile', 'switchAwayAndBack', 'switchMode', 'unplug',
    ];

    for (let round = 0; round < ROUNDS; round++) {
      const seed: 'max' | 'pro' = rng() < 0.5 ? 'max' : 'pro';
      const kind: 'restore' | 'copy' = rng() < 0.65 ? 'restore' : 'copy';
      const resetTravelOnAdvanced = rng() < 0.5;
      const keymapBanks = rng() < 0.5;
      const home = int(0, 3);
      const mode = rng() < 0.5 ? 0 : 1;
      const passOtherKeymaps = rng() < 0.5;
      const fault = pick(faultTypes);

      const fx = await setupFixture({ seed, resetTravelOnAdvanced, keymapBanks, home, mode, globalLog: ALL_RUN_FRAMES });
      const plan = kind === 'restore' ? fx.restorePlan : fx.copyPlan;
      const wanted = kind === 'restore' ? fx.restoreWanted : fx.copyWanted;
      const beforeOtherBank = keymapBanks ? fx.mock.snapshotBoard('ram', 1 - mode) : null;

      const info = cache.get(`${kind}:${resetTravelOnAdvanced}:${keymapBanks}`)!;
      const maxFrame = info.frames.length;
      const targetFrame = fault === 'wrongValue'
        ? pick(info.dataFrames)
        : fault === 'switchAwayAndBack'
          ? pick(info.dataWriteFrames)
          : int(1, maxFrame);

      const otherProfile = (home + int(1, 3)) % PROFILE_SLOTS;
      const action: FaultAction =
        fault === 'dropReplyLands' ? { type: 'dropReply', lands: true }
          : fault === 'dropReplyNoLand' ? { type: 'dropReply', lands: false }
            : fault === 'wrongValue' ? { type: 'wrongValue' }
              : fault === 'refuse' ? { type: 'refuse' }
                : fault === 'switchProfile' ? { type: 'switchProfile', to: otherProfile, timing: rng() < 0.5 ? 'before' : 'after' }
                  : fault === 'switchAwayAndBack' ? { type: 'switchAwayAndBack', to: otherProfile }
                    : fault === 'switchMode' ? { type: 'switchMode', to: 1 - mode, timing: rng() < 0.5 ? 'before' : 'after' }
                      : { type: 'unplug', lands: rng() < 0.5 };

      fx.mock.addFault({ when: { kind: 'nthFrame', n: targetFrame }, action });

      const tag = `round=${round} ${kind} ${seed} reset=${resetTravelOnAdvanced} banks=${keymapBanks} home=${home} mode=${mode} fault=${fault}@${targetFrame}`;
      const out = await runPlan(fx.mock, {
        plan,
        before: fx.before,
        ctx: fx.ctx,
        home,
        mode,
        hooks: passOtherKeymaps && beforeOtherBank
          ? { otherKeymaps: beforeOtherBank.profiles.map((p) => p.keymap) }
          : undefined,
      });

      expect(auditFrameLog(fx.mock.outLog, 'run'), `${tag}: frame audit`).toBeNull();

      if (fault === 'unplug' && fx.mock.faultsFired > 0) {
        expect(out.end, tag).toBe('lost');
        expect(out.active, tag).toBeNull();
        expect(fx.mock.connected, tag).toBe(false);
        expect(fx.mock.outLog.length, `${tag}: extra frame after unplug`).toBe(targetFrame);
      } else {
        expect(out.end, tag).not.toBe('lost');
        expect(out.active, tag).toBe(home);
        expect(fx.mock.hardwareProfile, tag).toBe(home);
        if (out.end === 'stopped') expect(out.back, tag).toBe(true);

        const ram = fx.mock.snapshotBoard('ram', mode);
        assertBoardSectionsMatch(ram, fx.before, wanted, out.done, fx.ctx, `${tag} RAM`, false);

        fx.mock.simulateReplug();
        const flash = fx.mock.snapshotBoard('ram', mode);
        assertBoardSectionsMatch(flash, fx.before, wanted, out.done, fx.ctx, `${tag} FLASH`, false);

        if (keymapBanks && passOtherKeymaps && beforeOtherBank && !out.otherBank) {
          const otherFlash = fx.mock.snapshotBoard('ram', 1 - mode);
          for (let p = 0; p < PROFILE_SLOTS; p++) {
            expect(diffSection('keymap', p, beforeOtherBank, otherFlash, fx.ctx), `${tag} otherBank FLASH p${p}`).toEqual([]);
          }
        }
      }

      await fx.mock.close();
    }
  }, 45_000);

  it('survives 200 seeded two-fault rounds (second fault during put-back/sweep): whenever not lost and back is true, RAM and flash equal before/wanted everywhere (minus cannot)', async () => {
    const rng = mulberry32(0x20261226);
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];
    const int = (lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));

    const cache = new Map<string, { frames: FrameName[]; dataFrames: number[]; dataWriteFrames: number[] }>();
    for (const kind of ['restore', 'copy'] as const) {
      for (const reset of [false, true]) {
        for (const banks of [false, true]) {
          const fx = await setupFixture({ resetTravelOnAdvanced: reset, keymapBanks: banks, home: 0 });
          const plan = kind === 'restore' ? fx.restorePlan : fx.copyPlan;
          await runPlan(fx.mock, { plan, before: fx.before, ctx: fx.ctx, home: 0, mode: 0 });
          const frames = fx.mock.outLog.map(frameNameOf);
          const dataFrames: number[] = [];
          const dataWriteFrames: number[] = [];
          fx.mock.outLog.forEach((req, idx) => {
            if (isDataWriteFrame(req)) {
              dataFrames.push(idx + 1);
              dataWriteFrames.push(idx + 1);
            } else if (!isWriteCommand(req) && frames[idx] !== 'getActiveProfile' && frames[idx] !== 'getSystemMode') {
              dataFrames.push(idx + 1);
            }
          });
          cache.set(`${kind}:${reset}:${banks}`, { frames, dataFrames, dataWriteFrames });
          await fx.mock.close();
        }
      }
    }

    const firstFaults: (FaultKind | 'switchAwayAndBack')[] = [
      'dropReplyLands', 'dropReplyNoLand', 'wrongValue', 'refuse', 'switchProfile', 'switchAwayAndBack', 'switchMode',
    ];
    const secondFaults: (FaultKind | 'switchAwayAndBack')[] = [
      'dropReplyLands', 'dropReplyNoLand', 'wrongValue', 'refuse', 'switchProfile', 'switchAwayAndBack', 'switchMode',
      'dropReplyLands', 'wrongValue', 'switchMode', 'unplug',
    ];

    const sameCannotSlot = (d: { section: Section; profile: number | null; kind: string; layer?: number; id?: number; area?: number; page?: number }, c: typeof d) =>
      d.section === c.section && d.profile === c.profile && d.kind === c.kind
      && d.layer === c.layer && d.id === c.id && d.area === c.area && d.page === c.page;

    const assertMinusCannot = (
      got: LiveBoard,
      before: LiveBoard,
      wanted: LiveBoard,
      done: readonly At[],
      cannot: readonly { section: Section; profile: number | null; kind: string; layer?: number; id?: number; area?: number; page?: number }[],
      ctx: BoardContext,
      label: string,
    ) => {
      const doneSet = new Set(done.map(atKey));
      const targetFor = (section: Section, profile: number | null) =>
        (doneSet.has(atKey({ section, profile })) ? wanted : before);
      const check = (section: Section, profile: number | null) => {
        const diffs = diffSection(section, profile, targetFor(section, profile), got, ctx)
          .filter((d) => !cannot.some((c) => sameCannotSlot(d, c)));
        expect(diffs, `${label} ${section}:${profile ?? 'global'}`).toEqual([]);
      };
      check('macros', null);
      check('settings', null);
      for (let p = 0; p < PROFILE_SLOTS; p++) {
        for (const sec of ['keymap', 'advanced', 'lighting', 'name'] as Section[]) check(sec, p);
      }
    };

    const ROUNDS = 200;
    for (let round = 0; round < ROUNDS; round++) {
      const seed: 'max' | 'pro' = rng() < 0.5 ? 'max' : 'pro';
      const kind: 'restore' | 'copy' = rng() < 0.55 ? 'restore' : 'copy';
      const resetTravelOnAdvanced = rng() < 0.5;
      const keymapBanks = rng() < 0.5;
      const home = int(0, 3);
      const mode = rng() < 0.5 ? 0 : 1;
      const passOtherKeymaps = rng() < 0.5;
      const f1 = pick(firstFaults);
      const f2 = pick(secondFaults);

      const fx = await setupFixture({ seed, resetTravelOnAdvanced, keymapBanks, home, mode, globalLog: ALL_RUN_FRAMES });
      const plan = kind === 'restore' ? fx.restorePlan : fx.copyPlan;
      const wanted = kind === 'restore' ? fx.restoreWanted : fx.copyWanted;
      const beforeOtherBank = keymapBanks ? fx.mock.snapshotBoard('ram', 1 - mode) : null;

      const info = cache.get(`${kind}:${resetTravelOnAdvanced}:${keymapBanks}`)!;
      const frame1 = f1 === 'wrongValue'
        ? pick(info.dataFrames)
        : f1 === 'switchAwayAndBack'
          ? pick(info.dataWriteFrames)
          : int(1, info.frames.length);
      const offset = rng() < 0.6 ? int(1, 60) : int(61, 220);
      const frame2 = frame1 + offset;

      const buildAction = (fk: FaultKind | 'switchAwayAndBack'): FaultAction => {
        const otherP = (home + int(1, 3)) % PROFILE_SLOTS;
        return fk === 'dropReplyLands' ? { type: 'dropReply', lands: true }
          : fk === 'dropReplyNoLand' ? { type: 'dropReply', lands: false }
            : fk === 'wrongValue' ? { type: 'wrongValue' }
              : fk === 'refuse' ? { type: 'refuse' }
                : fk === 'switchProfile' ? { type: 'switchProfile', to: otherP, timing: rng() < 0.5 ? 'before' : 'after' }
                  : fk === 'switchAwayAndBack' ? { type: 'switchAwayAndBack', to: otherP }
                    : fk === 'switchMode' ? { type: 'switchMode', to: 1 - mode, timing: rng() < 0.5 ? 'before' : 'after' }
                      : { type: 'unplug', lands: rng() < 0.5 };
      };

      fx.mock.addFault({ when: { kind: 'nthFrame', n: frame1 }, action: buildAction(f1) });
      fx.mock.addFault({ when: { kind: 'nthFrame', n: frame2 }, action: buildAction(f2) });

      const tag = `2f round=${round} ${kind} ${seed} reset=${resetTravelOnAdvanced} banks=${keymapBanks} home=${home} mode=${mode} f1=${f1}@${frame1} f2=${f2}@${frame2}`;
      const out = await runPlan(fx.mock, {
        plan,
        before: fx.before,
        ctx: fx.ctx,
        home,
        mode,
        hooks: passOtherKeymaps && beforeOtherBank
          ? { otherKeymaps: beforeOtherBank.profiles.map((p) => p.keymap) }
          : undefined,
      });

      expect(auditFrameLog(fx.mock.outLog, 'run'), `${tag}: frame audit`).toBeNull();

      if (out.end === 'lost') {
        expect(out.active, tag).toBeNull();
        expect(fx.mock.connected, tag).toBe(false);
      } else if (out.end === 'done' || out.back === true) {
        // Core safety invariant: `done` or `back: true` MUST match before/wanted in BOTH RAM and flash!
        assertMinusCannot(fx.mock.snapshotBoard('ram', mode), fx.before, wanted, out.done, out.cannot, fx.ctx, `${tag} RAM`);
        fx.mock.simulateReplug();
        assertMinusCannot(fx.mock.snapshotBoard('ram', mode), fx.before, wanted, out.done, out.cannot, fx.ctx, `${tag} FLASH`);

        if (keymapBanks && passOtherKeymaps && beforeOtherBank && !out.otherBank) {
          const otherFlash = fx.mock.snapshotBoard('ram', 1 - mode);
          for (let p = 0; p < PROFILE_SLOTS; p++) {
            const diffs = diffSection('keymap', p, beforeOtherBank, otherFlash, fx.ctx)
              .filter((d) => !out.cannot.some((c) => sameCannotSlot(d, c)));
            expect(diffs, `${tag} otherBank FLASH p${p}`).toEqual([]);
          }
        }
      } else {
        expect(out.end, tag).toBe('stopped');
        expect(out.back, tag).toBe(false);
      }

      await fx.mock.close();
    }
  }, 60_000);
});

describe('Review fixes: S2 and S2b (mode away-and-back / put-back read mode move)', () => {
  it.each([false, true])('S2: mode switched away and back inside a keymap section, otherKeymaps known=%s', async (known) => {
    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    await mock.setSystemMode(1);
    mock.syncFlash();

    const mac = mock.snapshotBoard('ram', 1);
    const win = mock.snapshotBoard('ram', 0);
    const ctx = mock.snapshotContext();
    const src = toSource(mac);
    for (const [i, name] of ['Q', 'W', 'E'].entries()) {
      src.profiles[0].keymap![0][keyByName(name).id] = 4 + i;
    }
    const p = planBoard(src, mac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'switchMode', to: 1, timing: 'before' } });

    const out = await runPlan(mock, {
      plan: p.plan,
      before: mac,
      ctx,
      home: 0,
      mode: 1,
      hooks: known ? { otherKeymaps: win.profiles.map((x) => x.keymap) } : {},
    });

    expect(out.end).toBe('stopped');
    expect(out.why).toBe('mismatch');
    expect(out.back).toBe(true);
    expect(out.otherBank).toBe(!known);
    expect(diffSection('keymap', 0, mac, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    expect(diffSection('keymap', 0, mac, mock.snapshotBoard('flash', 1), ctx)).toEqual([]);
    if (known) {
      expect(diffSection('keymap', 0, win, mock.snapshotBoard('ram', 0), ctx)).toEqual([]);
      expect(diffSection('keymap', 0, win, mock.snapshotBoard('flash', 0), ctx)).toEqual([]);
    }
    await mock.close();
  });

  it.each([false, true])('S2b: mode switched while put-back reads, otherKeymaps known=%s', async (known) => {
    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    await mock.setSystemMode(1);
    for (const name of ['Q', 'W', 'E', 'A']) mock.injectKeycode(0, 0, keyByName(name), 0x0020, 0);
    mock.syncFlash();

    const mac = mock.snapshotBoard('ram', 1);
    const win = mock.snapshotBoard('ram', 0);
    const ctx = mock.snapshotContext();
    const src = toSource(mac);
    for (const [i, name] of ['Q', 'W', 'E'].entries()) {
      src.profiles[0].keymap![0][keyByName(name).id] = 4 + i;
    }
    const p = planBoard(src, mac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    mock.resetCounters();
    // 2nd forward setKeycode drops reply (lands); then during put-back's readSection (1st getKeymapRow), mode switches to 0!
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: true } });
    mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: 1 }, action: { type: 'switchMode', to: 0, timing: 'before' } });

    const out = await runPlan(mock, {
      plan: p.plan,
      before: mac,
      ctx,
      home: 0,
      mode: 1,
      hooks: known ? { otherKeymaps: win.profiles.map((x) => x.keymap) } : {},
    });

    expect(out.end).toBe('stopped');
    expect(out.back).toBe(true);
    expect(out.otherBank).toBe(!known);
    expect(diffSection('keymap', 0, mac, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    expect(diffSection('keymap', 0, mac, mock.snapshotBoard('flash', 1), ctx)).toEqual([]);
    // Put-back checked mode right before its first write, so bank 0 MUST NOT have been corrupted in either case!
    expect(diffSection('keymap', 0, win, mock.snapshotBoard('ram', 0), ctx)).toEqual([]);
    expect(diffSection('keymap', 0, win, mock.snapshotBoard('flash', 0), ctx)).toEqual([]);
    await mock.close();
  });

  it.each([false, true])('S2b (flag): mode switches during put-back writes (after pre-write check), otherKeymaps known=%s', async (known) => {
    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    await mock.setSystemMode(1);
    for (const name of ['Q', 'W', 'E']) mock.injectKeycode(0, 0, keyByName(name), 0x0020, 0);
    mock.syncFlash();

    const mac = mock.snapshotBoard('ram', 1);
    const win = mock.snapshotBoard('ram', 0);
    const ctx = mock.snapshotContext();
    const src = toSource(mac);
    for (const [i, name] of ['Q', 'W', 'E'].entries()) {
      src.profiles[0].keymap![0][keyByName(name).id] = 4 + i;
    }
    const p = planBoard(src, mac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    mock.resetCounters();
    // Forward writes 1 & 2 succeed (2 drops reply & lands). Put-back try 1 writes key 1 in bank 1, then mode flips to 0 before key 2 (4th overall setKeycode)!
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: true } });
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 4 }, action: { type: 'switchMode', to: 0, timing: 'before' } });

    const out = await runPlan(mock, {
      plan: p.plan,
      before: mac,
      ctx,
      home: 0,
      mode: 1,
      hooks: known ? { otherKeymaps: win.profiles.map((x) => x.keymap) } : {},
    });

    expect(out.end).toBe('stopped');
    expect(out.back).toBe(true);
    expect(out.otherBank).toBe(!known);
    expect(diffSection('keymap', 0, mac, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    expect(diffSection('keymap', 0, mac, mock.snapshotBoard('flash', 1), ctx)).toEqual([]);
    if (known) {
      expect(diffSection('keymap', 0, win, mock.snapshotBoard('ram', 0), ctx)).toEqual([]);
      expect(diffSection('keymap', 0, win, mock.snapshotBoard('flash', 0), ctx)).toEqual([]);
    }
    await mock.close();
  });
});

describe('Review fixes: S4 (readBoard checks profile after each of its 4 parts)', () => {
  it.each([
    { label: 'after name+keymap (away during keymap, back during travel)', awayFrame: 'getKeymapRow', awayNth: 1, backFrame: 'getPerformance', backNth: 1 },
    { label: 'after travel (away during travel, back during lighting)', awayFrame: 'getPerformance', awayNth: 1, backFrame: 'getLightingBase', backNth: 1 },
    { label: 'after lighting (away during lighting, back during advanced)', awayFrame: 'getLightingBase', awayNth: 1, backFrame: 'getAdvanced', backNth: 1 },
  ] as const)('S4: readBoard catches profile away-and-back $label', async ({ awayFrame, awayNth, backFrame, backNth }) => {
    const mock = new BoardRunMock({ seed: 'max', globalLog: ALL_READ_FRAMES });
    mock.addFault({ when: { kind: 'named', name: awayFrame, nth: awayNth }, action: { type: 'switchProfile', to: 1, timing: 'before' } });
    mock.addFault({ when: { kind: 'named', name: backFrame, nth: backNth }, action: { type: 'switchProfile', to: 0, timing: 'before' } });

    const out = await readBoard(mock);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.why).toBe('profileMoved');
    expect(mock.hardwareProfile).toBe(0);
    await mock.close();
  });
});

describe('Review survivor table: R31, R32, R39, R51, R7, R6, R9, R10, R12, R18, R21, R28, R40', () => {
  it('R31, R32: profile switch not taking (R31) and profile moving before first write on own profile (R32) both stop with 0 data writes', async () => {
    const q = keyByName('Q');

    // R31: home=0, writing profile 1; setActiveProfile(1) resolves silently without switching profile -> 0 data writes!
    {
      const { mock, before, ctx } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      const src = toSource(before);
      src.profiles[1].keymap![0][q.id] = 0x0015;
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      const origSetProf = mock.setActiveProfile.bind(mock);
      vi.spyOn(mock, 'setActiveProfile').mockImplementation(async (slot) => {
        if (slot === 1) return mock.hardwareProfile; // does not take!
        return origSetProf(slot);
      });

      mock.resetCounters();
      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.why).toBe('profileMoved');
      expect(out.back).toBe(true);
      expect(out.wroteData).toBe(false);
      expect(mock.outLog.filter((f) => isDataWriteFrame(f))).toEqual([]);
      await mock.close();
    }

    // R32: home=0, writing profile 0 (no switch needed); hardware switches to profile 2 before first check -> 0 data writes!
    {
      const { mock, before, ctx } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      const src = toSource(before);
      src.profiles[0].keymap![0][q.id] = 0x0015;
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'getActiveProfile', nth: 1 }, action: { type: 'switchProfile', to: 2, timing: 'before' } });

      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.why).toBe('profileMoved');
      expect(out.back).toBe(true);
      expect(out.wroteData).toBe(false);
      expect(mock.outLog.filter((f) => isDataWriteFrame(f))).toEqual([]);
      await mock.close();
    }
  });

  it.each([false, true])('R39: no answer to a key write AND mode moved -> other keymap repaired when known=%s else otherBank=true', async (known) => {
    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    await mock.setSystemMode(1);
    mock.syncFlash();

    const mac = mock.snapshotBoard('ram', 1);
    const win = mock.snapshotBoard('ram', 0);
    const ctx = mock.snapshotContext();
    const src = toSource(mac);
    src.profiles[0].keymap![0][keyByName('Q').id] = 0x0004;
    src.profiles[0].keymap![0][keyByName('W').id] = 0x0005;
    const p = planBoard(src, mac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    mock.resetCounters();
    // Mode flips 1 -> 0 right after 1st setKeycode; 2nd setKeycode lands in bank 0 AND drops reply (noReply)!
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 1 }, action: { type: 'switchMode', to: 0, timing: 'after' } });
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: true } });

    const out = await runPlan(mock, {
      plan: p.plan,
      before: mac,
      ctx,
      home: 0,
      mode: 1,
      hooks: known ? { otherKeymaps: win.profiles.map((x) => x.keymap) } : {},
    });

    expect(out.end).toBe('stopped');
    expect(out.why).toBe('noReply');
    expect(out.back).toBe(true);
    expect(out.otherBank).toBe(!known);
    expect(diffSection('keymap', 0, mac, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    expect(diffSection('keymap', 0, mac, mock.snapshotBoard('flash', 1), ctx)).toEqual([]);
    if (known) {
      expect(diffSection('keymap', 0, win, mock.snapshotBoard('ram', 0), ctx)).toEqual([]);
      expect(diffSection('keymap', 0, win, mock.snapshotBoard('flash', 0), ctx)).toEqual([]);
    }
    await mock.close();
  });

  it.each([false, true])('R51: keymap section where mode cannot be set back (both tries fail) -> otherBank=true, back=false (otherKeymaps known=%s)', async (known) => {
    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    await mock.setSystemMode(1);
    mock.syncFlash();

    const mac = mock.snapshotBoard('ram', 1);
    const win = mock.snapshotBoard('ram', 0);
    const ctx = mock.snapshotContext();
    const src = toSource(mac);
    src.profiles[0].keymap![0][keyByName('Q').id] = 0x0004;
    src.profiles[0].keymap![0][keyByName('W').id] = 0x0005;
    const p = planBoard(src, mac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
    mock.addFault({ when: { kind: 'named', name: 'setSystemMode' }, action: { type: 'dropReply', lands: false }, times: 4 });

    const out = await runPlan(mock, {
      plan: p.plan,
      before: mac,
      ctx,
      home: 0,
      mode: 1,
      hooks: known ? { otherKeymaps: win.profiles.map((x) => x.keymap) } : {},
    });

    expect(out.end).toBe('stopped');
    expect(out.why).toBe('modeMoved');
    expect(out.back).toBe(false);
    expect(out.otherBank).toBe(true);
    await mock.close();
  });

  it('R7: ensureSystemMode retries when first switch is accepted without effect, and fails when both tries have no effect', async () => {
    // 1. First setSystemMode resolves without changing mode -> second try succeeds -> back=true!
    {
      const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
      await mock.getDeviceInfo();
      await mock.getProtocolVersion();
      await mock.setSystemMode(1);
      mock.syncFlash();

      const mac = mock.snapshotBoard('ram', 1);
      const ctx = mock.snapshotContext();
      const src = toSource(mac);
      src.profiles[0].keymap![0][keyByName('Q').id] = 0x0004;
      src.profiles[0].keymap![0][keyByName('W').id] = 0x0005;
      const p = planBoard(src, mac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
      const origSetMode = mock.setSystemMode.bind(mock);
      let calls = 0;
      vi.spyOn(mock, 'setSystemMode').mockImplementation(async (m) => {
        calls++;
        if (calls === 1) return; // accepted silently without effect!
        return origSetMode(m);
      });

      const noted: number[] = [];
      const out = await runPlan(mock, { plan: p.plan, before: mac, ctx, home: 0, mode: 1, hooks: { modeNote: (m) => noted.push(m) } });
      expect(out.end).toBe('stopped');
      expect(out.back).toBe(true);
      expect(calls).toBe(2);
      expect(mock.hardwareMode).toBe(1);
      expect(noted).not.toContain(0);
      await mock.close();
    }

    // 2. Both setSystemMode tries resolve without changing mode -> back=false, otherBank=true, 0 put-back reads, modeNote never notes wrong mode!
    {
      const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
      await mock.getDeviceInfo();
      await mock.getProtocolVersion();
      await mock.setSystemMode(1);
      mock.syncFlash();

      const mac = mock.snapshotBoard('ram', 1);
      const ctx = mock.snapshotContext();
      const src = toSource(mac);
      src.profiles[0].keymap![0][keyByName('Q').id] = 0x0004;
      src.profiles[0].keymap![0][keyByName('W').id] = 0x0005;
      const p = planBoard(src, mac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
      vi.spyOn(mock, 'setSystemMode').mockImplementation(async () => undefined); // both tries silent no-op!

      const noted: number[] = [];
      const out = await runPlan(mock, { plan: p.plan, before: mac, ctx, home: 0, mode: 1, hooks: { modeNote: (m) => noted.push(m) } });
      expect(out.end).toBe('stopped');
      expect(out.back).toBe(false);
      expect(out.otherBank).toBe(true);
      expect(mock.hardwareMode).toBe(0);
      expect(noted).not.toContain(0);
      // Since ensureSystemMode failed in step 1, put-back never entered step 2 (no extra put-back reads after forward read-back!)
      expect(mock.outLog.filter((f) => frameNameOf(f) === 'getKeymapRow')).toHaveLength(LAYER_COUNT * FIRMWARE_ROWS.length);
      await mock.close();
    }
  });

  it('R6: returnToHome ending on another profile twice causes readBoard to fail and report the real active profile', async () => {
    const mock = new BoardRunMock({ seed: 'max', globalLog: ALL_READ_FRAMES });
    await mock.getDeviceInfo();
    await mock.setActiveProfile(1);
    mock.resetCounters();

    const origSetProf = mock.setActiveProfile.bind(mock);
    let sawProfile3 = false;
    vi.spyOn(mock, 'setActiveProfile').mockImplementation(async (slot) => {
      if (slot === 3) sawProfile3 = true;
      // After reading profile 3, returnToHome(1) is accepted silently while keyboard stays on profile 3!
      if (sawProfile3 && slot === 1) return mock.hardwareProfile;
      return origSetProf(slot);
    });

    const out = await readBoard(mock);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.why).toBe('profileMoved');
      expect(out.home).toBe(1);
      expect(out.active).toBe(3);
    }
    expect(mock.hardwareProfile).toBe(3);
    await mock.close();
  });

  it('R9, R10, R12: readKeymaps detects moved profile at start (R9), moved mode at start (R10), and moved profile during a profile (R12)', async () => {
    const base = new BoardRunMock({ seed: 'max', keymapBanks: true });
    await base.getDeviceInfo();
    await base.getProtocolVersion();
    const ctx = base.snapshotContext();
    await base.close();

    // R9: moved profile at start (expected home=0, hardware is on profile 2)
    {
      const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_READ_FRAMES });
      await mock.getDeviceInfo();
      await mock.setActiveProfile(2);
      mock.resetCounters();
      const out = await readKeymaps(mock, { ctx, home: 0, mode: 0 });
      expect(out).toEqual({ ok: false, why: 'profileMoved', home: 0, active: 0 });
      expect(mock.outLog.filter((f) => frameNameOf(f) === 'getKeymapRow')).toEqual([]);
      await mock.close();
    }

    // R10: moved mode at start (expected mode=1, hardware is in mode 0)
    {
      const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_READ_FRAMES });
      await mock.getDeviceInfo();
      mock.resetCounters();
      const out = await readKeymaps(mock, { ctx, home: 0, mode: 1 });
      expect(out).toEqual({ ok: false, why: 'modeMoved', home: 0, active: 0 });
      expect(mock.outLog.filter((f) => frameNameOf(f) === 'getKeymapRow')).toEqual([]);
      await mock.close();
    }

    // R12: moved profile during profile 1 (after profile 1 start check, before end-of-profile check)
    {
      const rowsPerKm = LAYER_COUNT * FIRMWARE_ROWS.length;
      const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_READ_FRAMES });
      await mock.getDeviceInfo();
      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm + 1 }, action: { type: 'switchProfile', to: 3, timing: 'before' } });
      const seenProfiles = new Set<number>();
      const out = await readKeymaps(mock, {
        ctx,
        home: 0,
        mode: 0,
        hooks: { progress: (at) => { if (at.profile !== null) seenProfiles.add(at.profile); } },
      });
      expect(out).toEqual({ ok: false, why: 'profileMoved', home: 0, active: 0 });
      expect(seenProfiles.has(2)).toBe(false);
      expect(seenProfiles.has(3)).toBe(false);
      await mock.close();
    }
  });

  it('R18, R21, R28: profile moved before (R18) and after (R21) put-back commit; mode moved during sweep read (R28)', async () => {
    const q = keyByName('Q');
    const w = keyByName('W');
    const rowsPerKm = LAYER_COUNT * FIRMWARE_ROWS.length;

    // R18: profile moves right before commit:LAYOUT on both put-back attempts -> never commits on wrong profile, back=false!
    {
      const { mock, before, ctx } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      const src = toSource(before);
      src.profiles[0].keymap![0][q.id] = 0x0018;
      src.profiles[0].keymap![0][w.id] = 0x0019;
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      expect(p.plan.profiles[0].keymap).toHaveLength(2);

      mock.resetCounters();
      // 2nd forward setKeycode drops reply -> enters put-back.
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
      // During put-back, right after verify read finishes (2 * rowsPerKm per try), switch hardware profile to 2 before pre-commit profile check!
      mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm * 2 }, action: { type: 'switchProfile', to: 2, timing: 'after' } });
      mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm * 4 }, action: { type: 'switchProfile', to: 2, timing: 'after' } });

      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.back).toBe(false);
      expect(mock.outLog.filter((f) => frameNameOf(f) === 'commit:LAYOUT')).toEqual([]);
      await mock.close();
    }

    // R21: profile moves right AFTER commit:LAYOUT on both put-back attempts -> put-back detects post-commit move and reports back=false!
    {
      const { mock, before, ctx } = await setupFixture({ home: 0, globalLog: ALL_RUN_FRAMES });
      const src = toSource(before);
      src.profiles[0].keymap![0][q.id] = 0x0018;
      src.profiles[0].keymap![0][w.id] = 0x0019;
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;
      expect(p.plan.profiles[0].keymap).toHaveLength(2);

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
      mock.addFault({ when: { kind: 'named', name: 'commit:LAYOUT', nth: 1 }, action: { type: 'switchProfile', to: 2, timing: 'after' }, times: 2 });

      const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
      expect(out.end).toBe('stopped');
      expect(out.back).toBe(false);
      await mock.close();
    }

    // R28: mode moves during sweepOtherProfile's read on BOTH attempts (when bank 0 == bank 1 so diffs would be 0 if not checked!) -> back=false, otherBank=true!
    {
      const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
      await mock.getDeviceInfo();
      await mock.getProtocolVersion();
      await mock.setSystemMode(1);
      mock.syncFlash();

      const mac = mock.snapshotBoard('ram', 1);
      const ctx = mock.snapshotContext();
      const src = toSource(mac);
      src.profiles[0].keymap![0][q.id] = 0x0004;
      src.profiles[0].keymap![0][w.id] = 0x0005;
      const p = planBoard(src, mac, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
      expect(p.ok).toBe(true);
      if (!p.ok) return;

      mock.resetCounters();
      // 2nd forward setKeycode drops reply -> put-back of profile 0 finishes cleanly (2 * rowsPerKm getKeymapRows: read + verify).
      // Then sweepOtherProfile(profile 1) runs: try 1 starts at 2*rowsPerKm + 1, try 2 starts at 3*rowsPerKm + 1!
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
      mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm * 2 + 1 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
      mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm * 3 + 1 }, action: { type: 'switchMode', to: 0, timing: 'before' } });

      const out = await runPlan(mock, { plan: p.plan, before: mac, ctx, home: 0, mode: 1 });
      expect(out.end).toBe('stopped');
      expect(out.back).toBe(false);
      expect(out.otherBank).toBe(true);
      await mock.close();
    }
  });

  it('R40: profile moved and travelWrites refuses -> why is profileMoved (not refused)', async () => {
    const { mock, before, ctx } = await setupFixture({ home: 0, resetTravelOnAdvanced: false, globalLog: ALL_RUN_FRAMES });
    const q = keyByName('Q');
    const tKey = keyByName('T');
    const src = toSource(before);
    // Plan a valid advanced op + travel write on profile 0 (so wrote=true from advanced op, then travelWrites reads fresh performance and refuses!)
    src.profiles[0].advanced![tKey.id] = {
      mode: 1, row: tKey.row, col: tKey.col, type: 'DKS',
      keycodes: [0x04, 0x05, 0, 0], travels: [0x01, 0x04, 0, 0], deadzones: [1.0, 2.5],
    };
    src.profiles[0].travel![q.id].normalPress = 2.0;
    src.profiles[0].travel![q.id].normalRelease = 2.0;
    const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.plan.profiles[0].advanced).toHaveLength(1);
    expect(Object.keys(p.plan.profiles[0].travel).length).toBeGreaterThan(0);

    // On the first getPerformance inside writeSection, switch hardware profile to 1 AND return an unknown travel mode (mode=99 -> travelWrites refuses)!
    const origGetPerf = mock.getPerformance.bind(mock);
    let tricked = false;
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      const perf = await origGetPerf(pos);
      if (!tricked && pos.row === q.row && pos.col === q.col) {
        tricked = true;
        mock.setHardwareProfile(1);
        return { ...perf, mode: 99 as unknown as typeof perf.mode };
      }
      return perf;
    });

    const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 0 });
    expect(tricked).toBe(true);
    expect(out.end).toBe('stopped');
    expect(out.why).toBe('profileMoved');
    await mock.close();
  });

  it('fuzz regression (seed 1309): 1-bank keyboard with otherKeymaps does not overwrite an already-finished profile keymap when mode moves on a later profile', async () => {
    const mock = new BoardRunMock({ seed: 'max', keymapBanks: false, globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    await mock.setSystemMode(1);
    mock.syncFlash();

    const before = mock.snapshotBoard('ram', 1);
    const ctx = mock.snapshotContext();
    const q = keyByName('Q');
    const src = toSource(before);
    src.profiles[0].keymap![0][q.id] = 0x0018;
    src.profiles[1].keymap![0][q.id] = 0x0019;
    const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }, { from: 1, to: 1, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    const rowsPerKm = LAYER_COUNT * FIRMWARE_ROWS.length;
    mock.resetCounters();
    // Profile 0 finishes (rowsPerKm getKeymapRows); during profile 1's read-back (rowsPerKm + 2), mode flips 1 -> 0!
    mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm + 2 }, action: { type: 'switchMode', to: 0, timing: 'after' } });

    const out = await runPlan(mock, {
      plan: p.plan,
      before,
      ctx,
      home: 0,
      mode: 1,
      hooks: { otherKeymaps: before.profiles.map((pr) => structuredClone(pr.keymap)) },
    });

    expect(out.end).toBe('stopped');
    expect(out.why).toBe('modeMoved');
    expect(out.back).toBe(true);
    expect(out.done).toEqual([{ section: 'keymap', profile: 0 }]);
    // Profile 0 is in `done` -> MUST keep 0x0018 in RAM & flash; Profile 1 MUST be back to before!
    expect(mock.snapshotBoard('ram', 1).profiles[0].keymap[0][q.id]).toBe(0x0018);
    expect(mock.snapshotBoard('flash', 1).profiles[0].keymap[0][q.id]).toBe(0x0018);
    expect(mock.snapshotBoard('ram', 1).profiles[1].keymap[0][q.id]).toBe(before.profiles[1].keymap[0][q.id]);
    expect(mock.snapshotBoard('flash', 1).profiles[1].keymap[0][q.id]).toBe(before.profiles[1].keymap[0][q.id]);
    await mock.close();
  });

  it('1-bank keyboard: a second disturbance at any later row read never takes back a finished profile; an unclear probe says otherBank', async () => {
    const rowsPerKm = LAYER_COUNT * FIRMWARE_ROWS.length;
    const q = keyByName('Q');
    let unclear = 0;
    for (let nth = rowsPerKm * 2 + 1; nth <= rowsPerKm * 9; nth += 3) {
      const mock = new BoardRunMock({ seed: 'max', keymapBanks: false, globalLog: ALL_RUN_FRAMES });
      await mock.getDeviceInfo();
      await mock.getProtocolVersion();
      await mock.setSystemMode(1);
      mock.syncFlash();
      const before = mock.snapshotBoard('ram', 1);
      const ctx = mock.snapshotContext();
      const src = toSource(before);
      src.profiles[0].keymap![0][q.id] = 0x0018;
      src.profiles[1].keymap![0][q.id] = 0x0019;
      const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }, { from: 1, to: 1, name: false }], macros: false, settings: false }, ctx);
      if (!p.ok) throw new Error('plan');
      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm + 2 }, action: { type: 'switchMode', to: 0, timing: 'after' } });
      mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth }, action: { type: 'switchMode', to: nth % 2 === 0 ? 0 : 1, timing: 'after' } });
      const out = await runPlan(mock, {
        plan: p.plan, before, ctx, home: 0, mode: 1,
        hooks: { otherKeymaps: before.profiles.map((pr) => structuredClone(pr.keymap)) },
      });
      expect(out.end, `row read ${nth}`).toBe('stopped');
      expect(mock.snapshotBoard('ram', 1).profiles[0].keymap[0][q.id], `row read ${nth}`).toBe(0x0018);
      if (out.otherBank) unclear++;
      await mock.close();
    }
    expect(unclear).toBeGreaterThan(0);
  }, 60000);

  it('N4: profile moves during put-back read -> no data write goes out while another profile is active, and retry restores cleanly', async () => {
    const rowsPerKm = LAYER_COUNT * FIRMWARE_ROWS.length;
    const q = keyByName('Q');
    const w = keyByName('W');

    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    await mock.setSystemMode(1);
    mock.syncFlash();

    const before = mock.snapshotBoard('ram', 1);
    const ctx = mock.snapshotContext();
    const src = toSource(before);
    src.profiles[0].keymap![0][q.id] = 0x0004;
    src.profiles[0].keymap![0][w.id] = 0x0005;
    const p = planBoard(src, before, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    mock.resetCounters();
    // Forward write #2 drops -> enters put-back for profile 0.
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
    // Right after the last row of put-back's readSection (nth: rowsPerKm), hardware switches from profile 0 to profile 2!
    mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm }, action: { type: 'switchProfile', to: 2, timing: 'after' } });

    const dataWritesOnWrongProfile: number[] = [];
    const detach = mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out' && isDataWriteFrame(Array.from(bytes)) && mock.hardwareProfile !== 0) {
        dataWritesOnWrongProfile.push(mock.hardwareProfile);
      }
    });

    const out = await runPlan(mock, { plan: p.plan, before, ctx, home: 0, mode: 1 });
    detach();

    expect(out.end).toBe('stopped');
    expect(out.back).toBe(true);
    // Zero data write frames may go out while another profile (profile 2) is active!
    expect(dataWritesOnWrongProfile).toEqual([]);
    // Profile 0 is put back and Profile 2 is completely untouched in RAM and flash!
    expect(diffSection('keymap', 0, before, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    expect(diffSection('keymap', 2, before, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    mock.simulateReplug();
    expect(diffSection('keymap', 0, before, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    expect(diffSection('keymap', 2, before, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    await mock.close();
  });

  it('N7: put-back keymap write lands in the other bank because mode flips for that frame and flips right back -> otherBank is true', async () => {
    const rowsPerKm = LAYER_COUNT * FIRMWARE_ROWS.length;
    const q = keyByName('Q');
    const w = keyByName('W');

    const mock = new BoardRunMock({ seed: 'max', keymapBanks: true, globalLog: ALL_RUN_FRAMES });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    await mock.setSystemMode(1);
    mock.injectKeycode(0, 0, q, 0x0033, 0);
    mock.injectKeycode(0, 0, w, 0x0034, 0);
    mock.syncFlash();

    const macBefore = mock.snapshotBoard('ram', 1);
    const ctx = mock.snapshotContext();
    const src = toSource(macBefore);
    src.profiles[0].keymap![0][q.id] = 0x0004;
    src.profiles[0].keymap![0][w.id] = 0x0005;
    const p = planBoard(src, macBefore, { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false }, ctx);
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    mock.resetCounters();
    // Forward write #2 drops -> enters put-back for profile 0 (mode 1, no otherKeymaps).
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'dropReply', lands: false } });
    // Right before put-back's setKeycode (#3), hardware flips mode 1 -> 0 so the put-back write lands in Windows bank...
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'switchMode', to: 0, timing: 'before' } });
    // ...and flips right back 0 -> 1 before verify's first getKeymapRow (rowsPerKm + 1), so getSystemMode never sees mode 0!
    mock.addFault({ when: { kind: 'named', name: 'getKeymapRow', nth: rowsPerKm + 1 }, action: { type: 'switchMode', to: 1, timing: 'before' } });

    const out = await runPlan(mock, { plan: p.plan, before: macBefore, ctx, home: 0, mode: 1 });

    expect(out.end).toBe('stopped');
    expect(out.back).toBe(true);
    // Windows bank was actually modified by the stray put-back write, so otherBank MUST be reported true!
    expect(mock.snapshotBoard('ram', 0).profiles[0].keymap[0][q.id]).not.toBe(0x0033);
    expect(out.otherBank).toBe(true);
    // macOS bank itself was put back on attempt 2!
    expect(diffSection('keymap', 0, macBefore, mock.snapshotBoard('ram', 1), ctx)).toEqual([]);
    await mock.close();
  });
});

// ------------------------------------------------------------------ 6. Whole-file frame log audit

describe('A3: Whole-file frame log safety check', () => {
  it('never sent any forbidden command (02 01, 02 05 02, 02 06, 02 07, 02 09, 08, 10) across the entire suite', () => {
    expect(ALL_READ_FRAMES.length).toBeGreaterThan(0);
    expect(ALL_RUN_FRAMES.length).toBeGreaterThan(0);
    expect(auditFrameLog(ALL_READ_FRAMES, 'read')).toBeNull();
    expect(auditFrameLog(ALL_RUN_FRAMES, 'run')).toBeNull();
  });
});
