// DESIGN v6.48n (F-MOCK2-1 N1 amended with verify-only jobs, F-MOCK2-2 N2):
// - N1: a restore never skips a target with an open onCommit journal entry on this profile as "equal".
//   Equal forced targets get a read-only verify job (fresh read -> compare -> ackVerifiedRead -> 02 02 g);
//   differing forced targets keep a normal write job. Result counts distinct targets written or verified (M2).
//   Kills MN-1 (forceTargets ignored in Plan A), MN-2 (ignored in Plan B), MN-3 (profile filter dropped),
//   MN-4 (verify job skips its comparison), MN-5 (verify job's group left out of the commit set).
// - N2: generic TopBar and DataLocation use mkbw.sync.saved / mkbw.sync.savedHelp; AE64 keeps sync.saved / sync.savedHelp.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import TopBar from '../src/components/shell/TopBar.vue';
import DataLocation from '../src/components/settings/DataLocation.vue';
import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import { mkbwVi } from '../src/i18n/mkbw';
import { mkbwEn } from '../src/i18n/en/mkbw';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { buildPhaseFrames, buildPhaseVerifyReads, buildPlanA, buildPlanB } from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import { GenericMockTransport, SAVE_GROUP } from '../src/protocol';
import { decodePerformance, encodePerformance } from '../src/protocol/codec';
import type {
  AdvancedRecord, GenericMockName, GenericMockOptions, KeyPos, LightingBase, PaletteEntry, Performance,
} from '../src/protocol';
import { routes } from '../src/router';
import { DKS_FULL_HOLD, useAdvancedStore } from '../src/stores/advanced';
import type { DksAssignment } from '../src/stores/advanced';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwJournalEntry, MkbwRecord } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { createPiniaTracker } from './helpers/stopProfilePoll';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function readMockFlashPressUm(mock: GenericMockTransport, pos: KeyPos, profile = 0): number {
  const storage = (mock as unknown as {
    storage: { flash: { profiles: { perf: Map<string, number[]> }[] } };
  }).storage;
  const bytes = storage.flash.profiles[profile].perf.get(`${pos.row}:${pos.col}`);
  expect(bytes).toBeDefined();
  return bytes![1] | (bytes![2] << 8);
}

function readMockRamPressUm(mock: GenericMockTransport, pos: KeyPos, profile = 0): number {
  const storage = (mock as unknown as {
    storage: { ram: { profiles: { perf: Map<string, number[]> }[] } };
  }).storage;
  const bytes = storage.ram.profiles[profile].perf.get(`${pos.row}:${pos.col}`);
  expect(bytes).toBeDefined();
  return bytes![1] | (bytes![2] << 8);
}

function readMockFlashAdvanced(mock: GenericMockTransport, pos: KeyPos, profile = 0): number[] | undefined {
  const storage = (mock as unknown as {
    storage: { flash: { profiles: { advanced: Map<string, number[]> }[] } };
  }).storage;
  return storage.flash.profiles[profile].advanced.get(`${pos.row}:${pos.col}`);
}

function isWriteOrCommitFrame(req: readonly number[]): boolean {
  const [f, op] = req;
  return (
    (f === 0x02 && op === 0x02) // commit
    || (f === 0x03 && op === 0x02) // keymap write
    || (f === 0x04 && op === 0x02) // perf write
    || (f === 0x05 && (op === 0x02 || op === 0x04 || op === 0x06)) // lighting write
    || (f === 0x06 && op === 0x02) // advanced write
  );
}

function makeEmptyData(): RestoreProfileData {
  return {
    profile: 0,
    select: null,
    profileNames: new Map(),
    lightBase: new Map(),
    palette: new Map(),
    ledPages: new Map(),
    keymap: new Map(),
    perf: new Map(),
    advanced: new Map(),
    rgbSleep: null,
  };
}

function samplePerf(press = 2.0): Performance {
  return {
    mode: 0,
    normalPress: press,
    normalRelease: press,
    rtFirstTouch: 1.0,
    rtPress: 0.5,
    rtRelease: 0.5,
    pressDeadStroke: 0.1,
    releaseDeadStroke: 0.1,
    axis: 1,
    calibrate: 1,
    axisV2Id: 10,
    axisRangeMax: 3310,
    axisCoefficient: 100,
  };
}

// ------------------------------------------------------------------ N1: Plan builder unit tests (MN-1, MN-2, b2)

beforeEach(() => { fastShortTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('v6.48n N1: buildPlanA and buildPlanB verify-only vs write jobs (kills MN-1, MN-2)', () => {
  it('emits read-only verify jobs for equal forced Plan A targets, write jobs when differing (b2), and keeps atOnce profileName skipped', () => {
    const base: LightingBase = {
      area: 0, open: true, openMode: 1, mode: 1, direction: 0, speed: 2, brightness: 4, paletteIndex: 0,
    };
    const palette: PaletteEntry[] = Array.from({ length: 8 }, (_, i) => ({
      r: i * 10, g: 20, b: 30, hue: 0,
    }));
    const ledPage = Array.from({ length: 15 }, () => ({ r: 10, g: 20, b: 30, custom: true }));
    const advClear: AdvancedRecord = { mode: 0, row: 1, col: 0, type: 'NONE' };
    const advDks: AdvancedRecord = {
      mode: 1, row: 1, col: 1, type: 'DKS',
      keycodes: [0x04, 0, 0, 0], travels: [1, 0, 0, 0], deadzones: [1.5, 3.0],
    };
    const advMpt: AdvancedRecord = {
      mode: 2, row: 1, col: 2, type: 'MPT',
      keycodes: [0x04, 0x05, 0x06], depths: [0.5, 1.5, 2.5],
    };
    const socdA: AdvancedRecord = {
      mode: 6, row: 2, col: 1, type: 'SOCD',
      pairedRow: 2, pairedCol: 2, keycodes: [0x04, 0x07], delay: 0, socdMode: 0,
    };
    const socdB: AdvancedRecord = {
      mode: 6, row: 2, col: 2, type: 'SOCD',
      pairedRow: 2, pairedCol: 1, keycodes: [0x07, 0x04], delay: 0, socdMode: 0,
    };
    const rsA: AdvancedRecord = {
      mode: 7, row: 2, col: 3, type: 'RS',
      pairedRow: 2, pairedCol: 4, keycodes: [0x08, 0x09], delay: 0,
    };
    const rsB: AdvancedRecord = {
      mode: 7, row: 2, col: 4, type: 'RS',
      pairedRow: 2, pairedCol: 3, keycodes: [0x09, 0x08], delay: 0,
    };

    const makeSnapshot = (): RestoreProfileData => ({
      ...makeEmptyData(),
      profileNames: new Map([[0, 'Default']]),
      lightBase: new Map([[0, { ...base }]]),
      palette: new Map([[0, palette.map((e) => ({ ...e }))]]),
      ledPages: new Map([['0,0', ledPage.map((e) => ({ ...e }))]]),
      keymap: new Map([['0,1,0', 0x04]]),
      advanced: new Map<string, AdvancedRecord>([
        ['1,0', structuredClone(advClear)],
        ['1,1', structuredClone(advDks)],
        ['1,2', structuredClone(advMpt)],
        ['2,1', structuredClone(socdA)],
        ['2,2', structuredClone(socdB)],
        ['2,3', structuredClone(rsA)],
        ['2,4', structuredClone(rsB)],
      ]),
    });

    const source = makeSnapshot();
    const read = makeSnapshot();

    // Without forceTargets: all equal -> 0 jobs.
    expect(buildPlanA(source, read)).toHaveLength(0);

    // atOnce profileName stays skipped even if placed in forceTargets.
    expect(buildPlanA(source, read, { forceTargets: new Set(['profileName:0']) })).toHaveLength(0);

    // Equal forced Plan A targets -> verify-only jobs (0 phaseFrames, pre-declared verifyReads).
    const cases: Array<[string, string, number, number]> = [
      ['lightBase:0', 'lightBase', SAVE_GROUP.LIGHTING, 1],
      ['palette:0', 'palette', SAVE_GROUP.LIGHTING, 1],
      ['ledPage:0,0', 'ledPage', SAVE_GROUP.LIGHTING, 1],
      ['keymap:0:1,0', 'keymap', SAVE_GROUP.LAYOUT, 1],
      ['adv:1,0', 'advanced', SAVE_GROUP.ADVANCED, 1],
      ['adv:1,1', 'advanced', SAVE_GROUP.ADVANCED, 1],
      ['adv:1,2', 'advanced', SAVE_GROUP.ADVANCED, 1],
      // Partner pairs: forcing EITHER cell forces a 2-read verify job for the pair
      ['adv:2,1', 'advanced', SAVE_GROUP.ADVANCED, 2],
      ['adv:2,2', 'advanced', SAVE_GROUP.ADVANCED, 2],
      ['adv:2,3', 'advanced', SAVE_GROUP.ADVANCED, 2],
      ['adv:2,4', 'advanced', SAVE_GROUP.ADVANCED, 2],
    ];
    for (const [target, expectedKind, expectedGroup, readCount] of cases) {
      const jobs = buildPlanA(source, read, { forceTargets: new Set([target]) });
      expect(jobs, `force ${target}`).toHaveLength(1);
      expect(jobs[0].kind, `kind for ${target}`).toBe(expectedKind);
      expect(jobs[0].verifyOnly, `verifyOnly for ${target}`).toBe(true);
      expect(jobs[0].payloads, `payloads for ${target}`).toEqual([]);
      expect(buildPhaseFrames(jobs), `phaseFrames for ${target}`).toHaveLength(0);
      const reads = buildPhaseVerifyReads(jobs);
      expect(reads, `verifyReads count for ${target}`).toHaveLength(readCount);
      expect(reads.every((r) => r.group === expectedGroup), `verifyReads group for ${target}`).toBe(true);
      expect(jobs[0].targets.some((tg) => tg.target === target), `target ${target}`).toBe(true);
    }

    // (b2) Forced target that differs gets a normal write job (NOT verifyOnly)
    const diffRead = makeSnapshot();
    (diffRead.keymap as Map<string, number>).set('0,1,0', 0x05);
    const diffJobs = buildPlanA(source, diffRead, { forceTargets: new Set(['keymap:0:1,0']) });
    expect(diffJobs).toHaveLength(1);
    expect(diffJobs[0].verifyOnly).toBeUndefined();
    expect(diffJobs[0].payloads).toHaveLength(1);
    expect(buildPhaseFrames(diffJobs)).toHaveLength(1);
    expect(buildPhaseVerifyReads(diffJobs)).toHaveLength(0);
  });

  it('emits verify-only job for equal forced Plan B perf target and write job when differing (kills MN-2, b2)', () => {
    const source: RestoreProfileData = {
      ...makeEmptyData(),
      perf: new Map([['3,0', samplePerf(2.0)], ['3,1', samplePerf(2.0)]]),
    };
    const equalReread: RestoreProfileData = {
      ...makeEmptyData(),
      perf: new Map([['3,0', samplePerf(2.0)], ['3,1', samplePerf(2.0)]]),
    };

    expect(buildPlanB(source, equalReread)).toHaveLength(0);

    const verified = buildPlanB(source, equalReread, { forceTargets: new Set(['perf:3,0']) });
    expect(verified).toHaveLength(1);
    expect(verified[0].kind).toBe('perf');
    expect(verified[0].verifyOnly).toBe(true);
    expect(verified[0].payloads).toEqual([]);
    expect(buildPhaseFrames(verified)).toHaveLength(0);
    expect(buildPhaseVerifyReads(verified)).toEqual([
      { address: '04 01 03 00', group: SAVE_GROUP.PERFORMANCE },
    ]);

    // (b2) Differing forced target gets a normal write job
    const diffReread: RestoreProfileData = {
      ...makeEmptyData(),
      perf: new Map([['3,0', samplePerf(2.4)], ['3,1', samplePerf(2.0)]]),
    };
    const written = buildPlanB(source, diffReread, { forceTargets: new Set(['perf:3,0']) });
    expect(written).toHaveLength(1);
    expect(written[0].verifyOnly).toBeUndefined();
    expect(written[0].payloads).toHaveLength(1);
    expect(buildPhaseFrames(written)).toHaveLength(1);
    expect(buildPhaseVerifyReads(written)).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ N1: End-to-end restore tests (a), (b), (b2), (b3), (c), (d), (e)

describe('v6.48n N1: end-to-end restore verify & write jobs', () => {
  const pinias = createPiniaTracker();
  let restorePoll: (() => void) | null = null;

  beforeEach(() => {
    installLocks();
    clearToasts();
    pinias.freshPinia();
    setLocale('vi');
    localStorage.clear();
    restorePoll = pauseProfilePoll();
  });

  afterEach(async () => {
    await pinias.disconnectAll();
    restorePoll?.();
    restorePoll = null;
    removeLocks();
    clearToasts();
    setLocale('vi');
    vi.restoreAllMocks();
    localStorage.clear();
  });

  async function connectReady(name: GenericMockName = 'gmax', opts: GenericMockOptions = {}) {
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock(name, { latencyMs: 0, ...opts });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);
    await perf.load();
    clearToasts();
    return { device, perf, sync, mkbw, mock };
  }

  /**
   * Injects a bad `04 01` read-back (press + 1 µm) for `pos` on every read after `04 02` for `pos` lands in RAM.
   * Leaves RAM at the written value while stopping the batch before `02 02 02`.
   */
  function installPostWritePerfMismatch(mock: GenericMockTransport, pos: KeyPos): () => void {
    let sawWrite = false;
    let writtenPressUm = 0;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02 && req[2] === pos.row && req[3] === pos.col) {
        sawWrite = true;
        writtenPressUm = req[5] | (req[6] << 8);
        return undefined; // Let the mock write RAM normally
      }
      if (sawWrite && req[0] === 0x04 && req[1] === 0x01 && req[2] === pos.row && req[3] === pos.col) {
        const fakePress = (writtenPressUm + 1) & 0xffff;
        const reply = encodePerformance(pos, {
          ...samplePerf(writtenPressUm / 1000),
          normalPress: fakePress / 1000,
        });
        reply[1] = 0x01;
        return reply;
      }
      return undefined;
    });
    return () => mock.setReplyOverride(undefined);
  }

  it('(a) Repro 1 on plain gmax (verify case): RAM 2.0 already equals source, flash 2.4 -> 2nd restore sends NO 04 02 write, sends fresh 04 01 + 02 02 02, flash=2000 µm, counts 1, survives replug, journal empty', async () => {
    const { device, perf, sync, mkbw, mock } = await connectReady('gmax');
    const caps = device.keys.find((k) => k.row === 3 && k.col === 0)!;
    expect(caps).toBeDefined();
    const pos: KeyPos = { row: 3, col: 0 };

    expect(readMockRamPressUm(mock, pos)).toBe(2000);
    expect(readMockFlashPressUm(mock, pos)).toBe(2000);

    // 1. Edit press +0.4 -> committed to RAM and flash (2400 µm)
    perf.apply([caps.id], () => ({ normalPress: 2.4 }), 'Actuation');
    await sync.flush();
    expect(readMockRamPressUm(mock, pos)).toBe(2400);
    expect(readMockFlashPressUm(mock, pos)).toBe(2400);
    expect(mkbw.journal).toHaveLength(0);

    // 2. Restore from backup with wrong read-back after its 04 02 write -> stops (RAM 2000, flash 2400, journal perf:3,0)
    const clearOverride = installPostWritePerfMismatch(mock, pos);
    const try1Start = mock.frameLog.length;
    const res1 = await mkbw.restoreFromBaseline(0);
    clearOverride();

    expect(res1.ok).toBe(false);
    expect(readMockRamPressUm(mock, pos)).toBe(2000);
    expect(readMockFlashPressUm(mock, pos)).toBe(2400);
    expect(
      mock.frameLog.slice(try1Start).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE),
    ).toHaveLength(0);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].applied).toBe('onCommit');
    expect(mkbw.journal[0].targets.map((tg) => tg.target)).toEqual(['perf:3,0']);

    // 3. Restore from backup again (verify case): NO 04 02 write, fresh 04 01 read + 02 02 02 commit, counts 1, flash=2000 µm
    setLocale('en');
    const try2Start = mock.frameLog.length;
    const res2 = await mkbw.restoreFromBaseline(0);
    expect(res2.ok, res2.message).toBe(true);
    expect(res2.message).toBe('Restored 1 value.');

    const try2Frames = mock.frameLog.slice(try2Start);
    const perfWrites = try2Frames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02);
    expect(perfWrites).toHaveLength(0);

    const perfCommitIdx = try2Frames.findIndex(
      (e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE && e.reply !== null,
    );
    expect(perfCommitIdx).toBeGreaterThanOrEqual(0);
    // At least 3 reads of (3,0) before commit: Plan A read, Plan B reread, and the verify job's fresh 04 01 read
    const readsBeforeCommit = try2Frames
      .slice(0, perfCommitIdx)
      .filter((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 3 && e.req[3] === 0 && e.reply !== null);
    expect(readsBeforeCommit.length).toBeGreaterThanOrEqual(3);

    expect(readMockFlashPressUm(mock, pos)).toBe(2000);
    expect(mkbw.journal).toHaveLength(0);

    // 4. After replug(), plain gmax reloads from flash -> app reads 2.0, journal empty
    const m2 = mock.replug();
    await device.adoptFromFirmware(m2, true);
    await mkbw.waitForFactsRead();
    await perf.load();

    expect((await m2.getPerformance(pos)).normalPress).toBe(2.0);
    expect(perf.values[caps.id].normalPress).toBe(2.0);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('(b) Repro 2 (H4f, gmax + sideEffect:calibrate + persistUncommitted): try 2 sends NO 06 02 write, reads (3,2), sends 02 02 05, flash adv (3,2)=none, "Restored 2 values." (kills MN-1, MN-5)', async () => {
    const { device, mkbw, mock } = await connectReady('gmax', {
      quirks: { sideEffect: 'calibrate', persistUncommitted: true },
    });
    const adv = useAdvancedStore();
    await adv.load();

    const keyS = device.keys.find((k) => k.row === 3 && k.col === 2)!;
    expect(keyS).toBeDefined();
    const pos: KeyPos = { row: 3, col: 2 };
    const origPerf = await mock.getPerformance(pos);
    expect((await mock.getAdvanced(pos)).type).toBe('NONE');

    // 1. DKS edit stops on sideEffect:calibrate -> journals adv:3,2 + perf:3,2
    const dks: DksAssignment = {
      type: 'DKS',
      keys: [keyS.id],
      keycodes: [0x04, 0, 0, 0],
      travels: [DKS_FULL_HOLD, 0, 0, 0],
      dbs: [1.5, 3.0],
    };
    await expect(adv.save(dks)).rejects.toThrow();
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].targets.map((tg) => tg.target)).toEqual(['adv:3,2', 'perf:3,2']);

    // 2. Replug keeping sideEffect:calibrate + persistUncommitted -> DKS & reset perf persist in flash
    const m2 = mock.replug({ quirks: { sideEffect: 'calibrate', persistUncommitted: true } });
    await device.adoptFromFirmware(m2, true);
    await mkbw.waitForFactsRead();
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('differs');
    expect(readMockFlashAdvanced(m2, pos)).toBeDefined();

    // 3. Restore try 1 stops at Plan A (06 02 clear triggers sideEffect:calibrate again); RAM adv = NONE, flash adv STILL DKS
    const try1 = await mkbw.restoreJournal();
    expect(try1.ok).toBe(false);
    expect((await m2.getAdvanced(pos)).type).toBe('NONE');
    expect(readMockFlashAdvanced(m2, pos)).toBeDefined(); // flash still holds DKS!
    expect(mkbw.journal).toHaveLength(2);

    // 4. Restore try 2: Plan A sends NO 06 02, sends fresh 06 01 03 02 verify read + 02 02 05 commit;
    //    Plan B writes 04 02 03 02 + 02 02 02; flash adv (3,2) = none; "Restored 2 values."; journal empty
    setLocale('en');
    const try2Start = m2.frameLog.length;
    const try2 = await mkbw.restoreJournal();
    expect(try2.ok, try2.message).toBe(true);
    expect(try2.message).toBe('Restored 2 values.');

    const try2Frames = m2.frameLog.slice(try2Start);
    // Zero 06 02 advanced writes sent on try 2 (verify-only job avoids triggering sideEffect:calibrate!)
    expect(try2Frames.filter((e) => e.req[0] === 0x06 && e.req[1] === 0x02)).toHaveLength(0);

    const advCommitIdx = try2Frames.findIndex(
      (e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.ADVANCED && e.reply !== null,
    );
    expect(advCommitIdx).toBeGreaterThanOrEqual(0);
    // Fresh 06 01 03 02 verify read appears before 02 02 05 (Plan A initial read + batch verify read >= 2)
    const advReadsBeforeCommit = try2Frames
      .slice(0, advCommitIdx)
      .filter((e) => e.req[0] === 0x06 && e.req[1] === 0x01 && e.req[2] === 3 && e.req[3] === 2 && e.reply !== null);
    expect(advReadsBeforeCommit.length).toBeGreaterThanOrEqual(2);

    const perfCommitIdx = try2Frames.findIndex(
      (e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE && e.reply !== null,
    );
    expect(perfCommitIdx).toBeGreaterThan(advCommitIdx);

    // Flash advanced (3,2) is now NONE (deleted), perf tuning matches origPerf, journal empty
    expect(readMockFlashAdvanced(m2, pos)).toBeUndefined();
    expect((await m2.getAdvanced(pos)).type).toBe('NONE');
    const finalPerf = await m2.getPerformance(pos);
    expect(finalPerf.normalPress).toBe(origPerf.normalPress);
    expect(finalPerf.mode).toBe(origPerf.mode);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('(b2) a forced target whose board read differs from source gets a normal write job (04 02 + 02 02 02)', async () => {
    const { device, perf, sync, mkbw, mock } = await connectReady('gmax');
    const caps = device.keys.find((k) => k.row === 3 && k.col === 0)!;
    const pos: KeyPos = { row: 3, col: 0 };

    // Stopped edit leaves RAM=2.4 (differs from baseline 2.0) and an open onCommit journal entry for perf:3,0
    const clearMismatch = installPostWritePerfMismatch(mock, pos);
    perf.apply([caps.id], () => ({ normalPress: 2.4 }), 'Actuation');
    await expect(sync.flush()).rejects.toThrow();
    clearMismatch();

    expect(readMockRamPressUm(mock, pos)).toBe(2400);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].targets.map((tg) => tg.target)).toEqual(['perf:3,0']);

    // Restore from baseline: perf:3,0 is forced AND differs (2.4 != 2.0) -> sends 04 02 write + 02 02 02 commit
    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(t('mkbw.restore.done', { n: 1 }));

    const frames = mock.frameLog.slice(start);
    const writes = frames.filter(
      (e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 3 && e.req[3] === 0 && e.reply !== null,
    );
    expect(writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(writes[0].req)).normalPress).toBe(2.0);
    expect(
      frames.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE && e.reply !== null),
    ).toHaveLength(1);
    expect(readMockFlashPressUm(mock, pos)).toBe(2000);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('(b3) a verify job whose re-read differs stops with no commit and no settle (kills MN-4); on match its fresh 04 01 appears after the last write and before 02 02 02', async () => {
    const { device, perf, sync, mkbw, mock } = await connectReady('gmax');
    const caps = device.keys.find((k) => k.row === 3 && k.col === 0)!;
    const keyA = device.keys.find((k) => k.row === 3 && k.col === 1)!;
    expect(caps).toBeDefined();
    expect(keyA).toBeDefined();
    const posCaps: KeyPos = { row: 3, col: 0 };
    const posA: KeyPos = { row: 3, col: 1 };

    // 1. Edit Caps to 2.4 (committed), then stop a backup restore after its 04 02 write -> RAM Caps=2.0, flash Caps=2.4, journal=[perf:3,0]
    perf.apply([caps.id], () => ({ normalPress: 2.4 }), 'Actuation');
    await sync.flush();
    const clear1 = installPostWritePerfMismatch(mock, posCaps);
    const rStop = await mkbw.restoreFromBaseline(0);
    clear1();
    await mkbw.waitForFactsRead();
    expect(rStop.ok).toBe(false);
    expect(readMockRamPressUm(mock, posCaps)).toBe(2000);
    expect(readMockFlashPressUm(mock, posCaps)).toBe(2400);
    expect(mkbw.journal).toHaveLength(1);

    // 2. Part A (kills MN-4): override the 3rd 04 01 03 00 read (the verify job's fresh re-read inside the batch)
    //    so Plan A read (1st) and Plan B reread (2nd) see 2000 (building a verify job), then the batch verify read sees 2400 -> MUST STOP with no 02 02 02 and no settle!
    let readCount = 0;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x01 && req[2] === 3 && req[3] === 0) {
        readCount++;
        if (readCount === 3) {
          const reply = encodePerformance(posCaps, samplePerf(2.4));
          reply[1] = 0x01;
          return reply;
        }
      }
      return undefined;
    });
    const badStart = mock.frameLog.length;
    const badRes = await mkbw.restoreFromBaseline(0);
    mock.setReplyOverride(undefined);
    await mkbw.waitForFactsRead();

    expect(badRes.ok).toBe(false);
    expect(readCount).toBeGreaterThanOrEqual(3);
    const badFrames = mock.frameLog.slice(badStart);
    expect(badFrames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);
    expect(
      badFrames.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE),
    ).toHaveLength(0);
    expect(readMockFlashPressUm(mock, posCaps)).toBe(2400);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.boardStop).not.toBeNull();

    // 3. Part B (frame-log ordering check): also mutate keyA (3,1) in mock RAM+flash to 2.4 so Plan B has BOTH
    //    a write job (3,1) AND a verify-only job (3,0). The verify job's fresh 04 01 03 00 must appear AFTER the last write (04 02 03 01) and BEFORE 02 02 02.
    const origA = await mock.getPerformance(posA);
    const mutatedABytes = encodePerformance(posA, { ...origA, normalPress: 2.4, normalRelease: 2.4 }).slice(4, 20);
    const storage = (mock as unknown as {
      storage: { ram: { profiles: { perf: Map<string, number[]> }[] }; flash: { profiles: { perf: Map<string, number[]> }[] } };
    }).storage;
    storage.ram.profiles[0].perf.set(`${posA.row}:${posA.col}`, mutatedABytes.slice());
    storage.flash.profiles[0].perf.set(`${posA.row}:${posA.col}`, mutatedABytes.slice());

    const okStart = mock.frameLog.length;
    const okRes = await mkbw.restoreFromBaseline(0);
    expect(okRes.ok, okRes.message).toBe(true);
    expect(okRes.message).toBe(t('mkbw.restore.done', { n: 2 }));

    const okFrames = mock.frameLog.slice(okStart);
    // Caps (3,0) gets NO 04 02 write; keyA (3,1) gets 1 write
    expect(okFrames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 3 && e.req[3] === 0)).toHaveLength(0);
    const lastWriteIdx = okFrames.reduce(
      (acc, e, idx) => (e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 3 && e.req[3] === 1 && e.reply !== null ? idx : acc),
      -1,
    );
    const commitIdx = okFrames.findIndex(
      (e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE && e.reply !== null,
    );
    expect(lastWriteIdx).toBeGreaterThanOrEqual(0);
    expect(commitIdx).toBeGreaterThan(lastWriteIdx);

    // Fresh 04 01 03 00 verify read lies strictly between lastWriteIdx and commitIdx
    const verifyReadBetween = okFrames
      .slice(lastWriteIdx + 1, commitIdx)
      .filter((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 3 && e.req[3] === 0 && e.reply !== null);
    expect(verifyReadBetween).toHaveLength(1);

    expect(readMockFlashPressUm(mock, posCaps)).toBe(2000);
    expect(readMockFlashPressUm(mock, posA)).toBe(2000);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('(c) journal restore after a stopped journal restore on plain gmax sends NO 06 02 write and sends 02 02 05 commit (kills MN-5)', async () => {
    const { device, mkbw, mock } = await connectReady('gmax');
    const adv = useAdvancedStore();
    await adv.load();
    const keyS = device.keys.find((k) => k.row === 3 && k.col === 2)!;
    const pos: KeyPos = { row: 3, col: 2 };
    const origPerf = await mock.getPerformance(pos);
    expect((await mock.getAdvanced(pos)).type).toBe('NONE');

    // Helper: after a 06 02 write to (3,2) lands in RAM, return a wrong 06 01 reply (DKS with wrong keycode 0x05) so the batch stops before 02 02 05.
    const installPostWriteAdvMismatch = (): (() => void) => {
      let sawWrite = false;
      mock.setReplyOverride((req) => {
        if (req[0] === 0x06 && req[1] === 0x02 && req[2] === pos.row && req[3] === pos.col) {
          sawWrite = true;
          return undefined;
        }
        if (sawWrite && req[0] === 0x06 && req[1] === 0x01 && req[2] === pos.row && req[3] === pos.col) {
          return [0x06, 0x01, pos.row, pos.col, 1, 0x05, 0, 0, 0, 0, 0, 0, 0, 0xff, 0, 0, 0, 0xdc, 0x05, 0xb8, 0x0b];
        }
        return undefined;
      });
      return () => mock.setReplyOverride(undefined);
    };

    // 1. Stopped DKS edit on plain gmax (defaultTuningReset resets RAM perf 3,2; flash stays NONE + origPerf) -> 1 journal entry [adv:3,2, perf:3,2]
    const clearEdit = installPostWriteAdvMismatch();
    await expect(adv.save({
      type: 'DKS',
      keys: [keyS.id],
      keycodes: [0x04, 0, 0, 0],
      travels: [DKS_FULL_HOLD, 0, 0, 0],
      dbs: [1.5, 3.0],
    })).rejects.toThrow();
    clearEdit();
    expect(mkbw.journal).toHaveLength(1);
    expect((await mock.getAdvanced(pos)).type).toBe('DKS');

    // 2. Journal restore try 1 stops at Plan A after clearing RAM adv (3,2) to NONE (no 02 02 05 sent; perf 3,2 still differs)
    const clearTry1 = installPostWriteAdvMismatch();
    const try1 = await mkbw.restoreJournal();
    clearTry1();
    await mkbw.waitForFactsRead();
    expect(try1.ok).toBe(false);
    expect((await mock.getAdvanced(pos)).type).toBe('NONE');
    expect(mkbw.journal).toHaveLength(2);

    // 3. Journal restore try 2: Plan A sends NO 06 02 write, sends fresh 06 01 + 02 02 05 commit; Plan B restores perf + 02 02 02
    const try2Start = mock.frameLog.length;
    const try2 = await mkbw.restoreJournal();
    expect(try2.ok, try2.message).toBe(true);
    expect(try2.message).toBe(t('mkbw.restore.done', { n: 2 }));

    const try2Frames = mock.frameLog.slice(try2Start);
    expect(try2Frames.filter((e) => e.req[0] === 0x06 && e.req[1] === 0x02)).toHaveLength(0);
    const advCommitIdx = try2Frames.findIndex(
      (e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.ADVANCED && e.reply !== null,
    );
    expect(advCommitIdx).toBeGreaterThanOrEqual(0);
    expect(
      try2Frames
        .slice(0, advCommitIdx)
        .filter((e) => e.req[0] === 0x06 && e.req[1] === 0x01 && e.req[2] === 3 && e.req[3] === 2 && e.reply !== null).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      try2Frames.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE && e.reply !== null),
    ).toHaveLength(1);
    expect((await mock.getPerformance(pos)).normalPress).toBe(origPerf.normalPress);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('(d) a target equal to the source with no open journal entry gets no write or commit frame', async () => {
    const { mkbw, mock } = await connectReady('gmax');
    expect(mkbw.journal).toHaveLength(0);

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(t('mkbw.restore.done', { n: 0 }));

    const writes = mock.frameLog.slice(start).filter((e) => isWriteOrCommitFrame(e.req));
    expect(writes).toHaveLength(0);
  });

  it('(e) an open onCommit entry on another profile does not force a target of this restore (kills MN-3)', async () => {
    const { mkbw, mock } = await connectReady('gmax');
    const kbKey = mkbw.activeKbKey!;
    const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
    expect(raw).not.toBeNull();
    const rec = JSON.parse(raw!) as MkbwRecord;

    const otherProfileEntry: MkbwJournalEntry = {
      id: 'other-prof:1',
      profile: 1,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:3,0', before: await mock.getPerformance({ row: 3, col: 0 }) }],
      state: 'differs',
    };
    rec.journal.push(otherProfileEntry);
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
    mkbw.refresh();
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].profile).toBe(1);

    // Restoring profile 0 must NOT be forced by profile 1's entry -> 0 write/commit frames, profile 1 entry stays open.
    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(t('mkbw.restore.done', { n: 0 }));

    const writes = mock.frameLog.slice(start).filter((e) => isWriteOrCommitFrame(e.req));
    expect(writes).toHaveLength(0);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].id).toBe('other-prof:1');
  });

  it('(n4-a) same-connection chain on plain gmax: stopped edit + stopped journal restore drops nothing, says notProven 1 (never allMatched), steps 1-2 shown & no tag; next restore verifies (04 01 -> 02 02 02, no 04 02), flash=2.0, "Restored 1 value." (kills MN-9)', async () => {
    // Pin exact mkbw.replug.notProven literals and English plural forms
    expect(mkbwVi['mkbw.replug.notProven']).toBe('{n} giá trị sẽ được đọc lại ở lần kết nối sau.');
    expect(mkbwEn['mkbw.replug.notProven']).toBe('{n|# value|# values} will be read again on the next connection.');
    setLocale('en');
    expect(t('mkbw.replug.notProven', { n: 1 })).toBe('1 value will be read again on the next connection.');
    expect(t('mkbw.replug.notProven', { n: 2 })).toBe('2 values will be read again on the next connection.');
    setLocale('vi');

    const { device, perf, sync, mkbw, mock } = await connectReady('gmax');
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/settings');
    await router.isReady();
    const card = mount(GenericWriteCard, { global: { plugins: [router] } });
    try {
      await flushPromises();
      const caps = device.keys.find((k) => k.row === 3 && k.col === 0)!;
      const pos: KeyPos = { row: 3, col: 0 };

      // 1. Edit to 2.4 stops before commit -> e1 (before 2.0), RAM 2.4, flash 2.0
      const clearEdit = installPostWritePerfMismatch(mock, pos);
      perf.apply([caps.id], () => ({ normalPress: 2.4 }), 'Actuation');
      await expect(sync.flush()).rejects.toThrow();
      clearEdit();
      expect(mkbw.journal).toHaveLength(1);
      expect(readMockRamPressUm(mock, pos)).toBe(2400);
      expect(readMockFlashPressUm(mock, pos)).toBe(2000);

      const afterEditIdx = mock.frameLog.length;

      // 2. Journal restore writes 2.0 to RAM and stops before commit -> e2 (before 2.4), RAM 2.0, flash 2.0
      const clearRestore = installPostWritePerfMismatch(mock, pos);
      const try1 = await mkbw.restoreJournal();
      clearRestore();
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(try1.ok).toBe(false);
      expect(readMockRamPressUm(mock, pos)).toBe(2000);

      // Same-connection check must NOT drop e1 or e2, reports notProven 1, never allMatched, keeps entries unchecked (kills MN-9)
      expect(mkbw.journal).toHaveLength(2);
      expect(mkbw.journal.every((e) => e.state !== 'differs')).toBe(true);
      expect(mkbw.lastReplugCheck?.checkedCount).toBe(0);
      expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(0);
      expect(mkbw.lastReplugCheck?.notProvenCount).toBe(1);
      expect(mkbw.lastReplugCheck?.message).toBe(t('mkbw.replug.notProven', { n: 1 }));
      expect(mkbw.lastReplugCheck?.message).not.toContain(t('mkbw.replug.allMatched', { n: 1 }));
      expect(mkbw.lastReplugCheck?.message).not.toContain(t('mkbw.replug.allMatched', { n: 0 }));

      // Card shows notProven status, steps 1-2, and no "vẫn khác" tag
      expect(card.get('[data-testid="mkbw-replug-status"]').text().trim()).toBe(t('mkbw.replug.notProven', { n: 1 }));
      expect(card.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(true);
      expect(card.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(true);
      expect(card.find('[data-testid="mkbw-still-diff-tag"]').exists()).toBe(false);

      // Explicit same-connection check still drops nothing
      await mkbw.runReplugCheck();
      expect(mkbw.journal).toHaveLength(2);
      expect(mkbw.lastReplugCheck?.notProvenCount).toBe(1);

      // 3. Next journal restore takes the verify path: fresh 04 01 -> 02 02 02, NO 04 02, flash=2.0, "Restored 1 value."
      setLocale('en');
      const try2Start = mock.frameLog.length;
      const try2 = await mkbw.restoreJournal();
      expect(try2.ok, try2.message).toBe(true);
      expect(try2.message).toBe('Restored 1 value.');

      const try2Frames = mock.frameLog.slice(try2Start);
      expect(try2Frames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);
      const commitIdx = try2Frames.findIndex(
        (e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE && e.reply !== null,
      );
      expect(commitIdx).toBeGreaterThanOrEqual(0);
      const readsBeforeCommit = try2Frames
        .slice(0, commitIdx)
        .filter((e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === 3 && e.req[3] === 0 && e.reply !== null);
      expect(readsBeforeCommit.length).toBeGreaterThanOrEqual(3);

      // No 04 02 carrying 2.4 mm (2400 µm) was ever sent after the initial edit
      const writes24 = mock.frameLog.slice(afterEditIdx).filter(
        (e) => e.req[0] === 0x04 && e.req[1] === 0x02 && (e.req[5] | (e.req[6] << 8)) === 2400,
      );
      expect(writes24).toHaveLength(0);

      expect(readMockRamPressUm(mock, pos)).toBe(2000);
      expect(readMockFlashPressUm(mock, pos)).toBe(2000);
      expect(mkbw.journal).toHaveLength(0);
    } finally {
      card.unmount();
    }
  });

  it('(n4-b) replug after chain [e1 before 2.0, e2 before 2.4] on plain gmax: both entries drop against oldest before (2.0), nothing writes 2.4 (kills MN-8, MN-10)', async () => {
    const { device, perf, sync, mkbw, mock } = await connectReady('gmax');
    const caps = device.keys.find((k) => k.row === 3 && k.col === 0)!;
    const pos: KeyPos = { row: 3, col: 0 };

    const clearEdit = installPostWritePerfMismatch(mock, pos);
    perf.apply([caps.id], () => ({ normalPress: 2.4 }), 'Actuation');
    await expect(sync.flush()).rejects.toThrow();
    clearEdit();

    const afterEditIdx = mock.frameLog.length;

    const clearRestore = installPostWritePerfMismatch(mock, pos);
    const try1 = await mkbw.restoreJournal();
    clearRestore();
    await mkbw.waitForFactsRead();
    expect(try1.ok).toBe(false);
    expect(mkbw.journal).toHaveLength(2);

    // No 04 02 carrying 2.4 was sent after the initial edit on conn 1
    expect(
      mock.frameLog.slice(afterEditIdx).filter(
        (e) => e.req[0] === 0x04 && e.req[1] === 0x02 && (e.req[5] | (e.req[6] << 8)) === 2400,
      ),
    ).toHaveLength(0);

    // Replug on plain gmax: flash holds 2.0 -> new connection check compares against oldest (e1.before = 2.0) and drops BOTH e1 and e2
    const m2 = mock.replug();
    await device.adoptFromFirmware(m2, true);
    await mkbw.waitForFactsRead();

    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(1);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(0);
    expect(mkbw.lastReplugCheck?.notProvenCount).toBeUndefined();
    expect(mkbw.lastReplugCheck?.message).toBe(t('mkbw.replug.allMatched', { n: 1 }));
    expect(m2.frameLog.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);
    expect(readMockFlashPressUm(m2, pos)).toBe(2000);
    expect((await m2.getPerformance(pos)).normalPress).toBe(2.0);
  });

  it('(n4-c) replug when flash (2.4) differs from oldest before (2.0) while matching e2.before (2.4): both entries stay and restore writes 2.0 (kills MN-8, MN-10)', async () => {
    const { device, perf, sync, mkbw, mock } = await connectReady('gmax', {
      quirks: { persistUncommitted: true },
    });
    const caps = device.keys.find((k) => k.row === 3 && k.col === 0)!;
    const pos: KeyPos = { row: 3, col: 0 };

    // 1. Stopped edit to 2.4 -> e1 (before 2.0), RAM 2.4; replug copies 2.4 to flash, then m2 runs without persistUncommitted
    const clearEdit = installPostWritePerfMismatch(mock, pos);
    perf.apply([caps.id], () => ({ normalPress: 2.4 }), 'Actuation');
    await expect(sync.flush()).rejects.toThrow();
    clearEdit();

    const m2 = mock.replug({ quirks: {} });
    await device.adoptFromFirmware(m2, true);
    await mkbw.waitForFactsRead();
    expect(readMockFlashPressUm(m2, pos)).toBe(2400);
    expect(mkbw.journal).toHaveLength(1);

    // 2. Stopped journal restore writes 2.0 to RAM (flash stays 2.4) -> e2 (before 2.4)
    const clearRestore = installPostWritePerfMismatch(m2, pos);
    const try1 = await mkbw.restoreJournal();
    clearRestore();
    await mkbw.waitForFactsRead();
    expect(try1.ok).toBe(false);
    expect(mkbw.journal).toHaveLength(2);
    expect(readMockFlashPressUm(m2, pos)).toBe(2400);

    // 3. Replug on plain m2 -> board reloads flash (2.4, which equals e2.before but differs from oldest e1.before = 2.0)
    const m3 = m2.replug();
    await device.adoptFromFirmware(m3, true);
    await mkbw.waitForFactsRead();

    expect((await m3.getPerformance(pos)).normalPress).toBe(2.4);
    expect(mkbw.journal).toHaveLength(2);
    expect(mkbw.journal.every((e) => e.state === 'differs')).toBe(true);
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(1);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(mkbw.lastReplugCheck?.notProvenCount).toBeUndefined();

    // 4. Journal restore uses oldest e1.before (2.0), writes 04 02 (2.0) + 02 02 02, updates flash to 2000 µm, empties journal
    const start = m3.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(t('mkbw.restore.done', { n: 1 }));
    const writes = m3.frameLog
      .slice(start)
      .filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === 3 && e.req[3] === 0 && e.reply !== null);
    expect(writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(writes[0].req)).normalPress).toBe(2.0);
    expect(readMockFlashPressUm(m3, pos)).toBe(2000);
    expect(mkbw.journal).toHaveLength(0);
  });

  it('(n4-d) an atOnce entry (rgbSleep) matched on the same connection drops as today (rule (b) applies to onCommit only)', async () => {
    const { sync, mkbw, mock } = await connectReady('g60');
    const settings = useSettingsStore();
    await settings.load();
    const origSleep = settings.rgbSleep;
    const nextSleep = origSleep === 15 ? 20 : 15;

    // Stop an rgbSleep write on the current connection (read-back override returns a wrong sleep while board is set back to origSleep)
    let sawWrite = false;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x0d && req[2] === 0x00) {
        sawWrite = true;
        return [0x02, 0x0d, 0x00, req[3], 0]; // ack without changing board's stored rgbSleep
      }
      if (sawWrite && req[0] === 0x02 && req[1] === 0x0d && req[2] === 0x01) {
        return [0x02, 0x0d, 0x01, origSleep, 0]; // mismatches nextSleep -> board stop, journal rgbSleep (atOnce, current conn)
      }
      return undefined;
    });
    settings.setRgbSleep(nextSleep);
    await sync.flush().catch(() => undefined);
    mock.setReplyOverride(undefined);

    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].applied).toBe('atOnce');
    expect(mkbw.journal[0].targets).toEqual([{ target: 'rgbSleep', before: origSleep }]);
    expect(await mock.getRgbSleep()).toBe(origSleep);

    // Check on the SAME connection: board holds origSleep == before -> atOnce entry drops immediately (not kept as notProven)
    const rc = await mkbw.runReplugCheck();
    expect(mkbw.journal).toHaveLength(0);
    expect(rc.checkedCount).toBe(1);
    expect(rc.stillDifferentCount).toBe(0);
    expect(rc.notProvenCount).toBeUndefined();
    expect(rc.message).toBe(t('mkbw.replug.allMatched', { n: 1 }));
  });
});

// ------------------------------------------------------------------ N2: TopBar & DataLocation texts per support level

describe('v6.48n N2: TopBar and DataLocation saved texts on AE64 vs generic (vi and en)', () => {
  const pinias = createPiniaTracker();
  const mounted: VueWrapper[] = [];
  let restorePoll: (() => void) | null = null;

  beforeEach(() => {
    installLocks();
    clearToasts();
    pinias.freshPinia();
    setLocale('vi');
    localStorage.clear();
    restorePoll = pauseProfilePoll();
  });

  afterEach(async () => {
    while (mounted.length > 0) mounted.pop()!.unmount();
    document.body.innerHTML = '';
    await pinias.disconnectAll();
    restorePoll?.();
    restorePoll = null;
    removeLocks();
    clearToasts();
    setLocale('vi');
    vi.restoreAllMocks();
    localStorage.clear();
  });

  async function mountWithRouter(comp: object, path: string): Promise<VueWrapper> {
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push(path);
    await router.isReady();
    const w = mount(comp as never, { global: { plugins: [router] }, attachTo: document.body });
    mounted.push(w);
    await flushPromises();
    return w;
  }

  it('(f) pins exact vi/en literals and renders sync.saved/sync.savedHelp on AE64 and mkbw.sync.saved/mkbw.sync.savedHelp on generic', async () => {
    // 1. Exact literals in mkbw dictionaries
    expect(mkbwVi['mkbw.sync.saved']).toBe('Đã ghi và đọc lại');
    expect(mkbwEn['mkbw.sync.saved']).toBe('Written and read back');
    expect(mkbwVi['mkbw.sync.savedHelp']).toBe(
      'Mỗi thay đổi được ghi rồi đọc lại từ phím để kiểm tra; ứng dụng không ghi các cài đặt khác của phím.',
    );
    expect(mkbwEn['mkbw.sync.savedHelp']).toBe(
      'Every change is written, then read back from the keyboard to check it; the app does not write the keyboard\'s other settings.',
    );

    // 2. AE64 (demo max): TopBar and DataLocation use sync.saved / sync.savedHelp in vi and en
    const dAe64 = useDeviceStore();
    await dAe64.connectDemo('max');
    expect(dAe64.support).toBe('ae64');

    const tbAe64 = await mountWithRouter(TopBar, '/overview');
    const dlAe64 = await mountWithRouter(DataLocation, '/settings');

    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await flushPromises();
      const expectedSaved = loc === 'vi' ? 'Đã lưu vào phím' : 'Saved to keyboard';
      const expectedHelp = loc === 'vi'
        ? 'Mỗi thay đổi được ghi rồi đọc lại từ phím để kiểm tra; các cài đặt khác của phím được giữ nguyên.'
        : 'Every change is written, then read back from the keyboard to check it; the keyboard’s other settings stay as they are.';
      expect(tbAe64.get('.pill').text()).toContain(expectedSaved);
      expect(tbAe64.get('#sync-saved-help').text()).toBe(expectedHelp);
      expect(dlAe64.get('.dl__promise').text()).toBe(expectedHelp);
    }

    tbAe64.unmount();
    dlAe64.unmount();
    mounted.length = 0;
    await dAe64.disconnect({ flush: false });

    // 3. Generic (g60 with writes enabled): TopBar and DataLocation use mkbw.sync.saved / mkbw.sync.savedHelp in vi and en
    pinias.freshPinia();
    setLocale('vi');
    const dGen = useDeviceStore();
    const mkbw = useMkbwStore();
    await dGen.connectGenericMock('g60', { latencyMs: 0 });
    expect(dGen.support).toBe('generic');
    await waitForAutoWrites(mkbw);
    clearToasts();

    const tbGen = await mountWithRouter(TopBar, '/overview');
    const dlGen = await mountWithRouter(DataLocation, '/settings');

    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await flushPromises();
      const expectedSaved = loc === 'vi' ? 'Đã ghi và đọc lại' : 'Written and read back';
      const expectedHelp = loc === 'vi'
        ? 'Mỗi thay đổi được ghi rồi đọc lại từ phím để kiểm tra; ứng dụng không ghi các cài đặt khác của phím.'
        : 'Every change is written, then read back from the keyboard to check it; the app does not write the keyboard\'s other settings.';
      expect(tbGen.get('.pill').text()).toContain(expectedSaved);
      expect(tbGen.get('#sync-saved-help').text()).toBe(expectedHelp);
      expect(dlGen.get('.dl__promise').text()).toBe(expectedHelp);
    }
  });
});
