// MKB-W phase C5: development-only H4 seam `window.__mkbwH4` (DESIGN §17 v6.46 / v6.46b, RG10 item 1).
// Kills MW10-6, MWH4-1 .. MWH4-11.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenericMockName, GenericMockOptions, GenericMockTransport, KeyPos, Performance } from '../src/protocol';
import type { MkbwRecord } from '../src/stores/mkbw';
import type { MkbwH4Seam } from '../src/stores/mkbwH4';
import type { SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function getWindowH4(): MkbwH4Seam | undefined {
  return (window as unknown as { __mkbwH4?: MkbwH4Seam }).__mkbwH4;
}

async function waitForH4(): Promise<MkbwH4Seam> {
  await vi.waitFor(() => {
    expect(getWindowH4()).toBeDefined();
  });
  return getWindowH4()!;
}

let restorePoll: (() => void) | null = null;
let activeCleanup: (() => Promise<void>) | null = null;

async function loadEnv(mode: 'development' | 'production' | 'desktop' | 'test') {
  if (activeCleanup) {
    await activeCleanup();
    activeCleanup = null;
  }
  vi.stubEnv('MODE', mode);
  vi.resetModules();
  delete (window as unknown as { __mkbwH4?: unknown }).__mkbwH4;

  const piniaMod = await import('pinia');
  piniaMod.setActivePinia(piniaMod.createPinia());

  const protocol = await import('../src/protocol');
  const mockMod = await import('../src/protocol/mockGeneric');
  const i18n = await import('../src/i18n/vi');
  const locale = await import('../src/i18n/locale');
  const toastMod = await import('../src/components/ui/toast');
  const deviceMod = await import('../src/stores/device');
  const syncMod = await import('../src/stores/sync');
  const mkbwMod = await import('../src/stores/mkbw');

  locale.setLocale('vi');
  localStorage.clear();

  const device = deviceMod.useDeviceStore();
  const sync = syncMod.useSyncStore();
  const mkbw = mkbwMod.useMkbwStore();
  const toast = toastMod.useToast();
  const clearToasts = () => {
    for (const item of [...toast.items.value]) toast.dismiss(item.id);
  };
  clearToasts();

  activeCleanup = async () => {
    try {
      if (device.transport) await device.disconnect({ flush: false });
    } catch {
      // ignore
    }
    clearToasts();
  };

  async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
    await device.connectGenericMock(name, { latencyMs: 0, ...opts });
    const mock = device.transport as GenericMockTransport;
    await mkbw.waitForFactsRead();
    expect(mkbw.writesActive, mkbw.refusalReason()).toBe(true);
    clearToasts();
    return { mock };
  }

  async function reconnectMock(mock: GenericMockTransport, name: GenericMockName = 'g60') {
    const spy = vi.spyOn(mockMod, 'createGenericMock').mockReturnValueOnce(mock);
    try {
      await device.connectGenericMock(name, { latencyMs: 0 });
    } finally {
      spy.mockRestore();
    }
  }

  function makePerfEditJob(pos: KeyPos, before: Performance, nextPress: number, profile = 0): SyncJob {
    const next: Performance = { ...before, normalPress: nextPress, normalRelease: nextPress };
    return {
      key: `perf:${profile}:${pos.row},${pos.col}`,
      group: protocol.SAVE_GROUP.PERFORMANCE,
      profile,
      kind: 'perf',
      label: `hành trình phím ${pos.row},${pos.col}`,
      targets: [{ target: `perf:${pos.row},${pos.col}`, before }],
      write: async (t) => { await t.setPerformance(pos, next); },
      verify: async (t) => mkbwMod.perfRecordEqual(await t.getPerformance(pos), next),
    };
  }

  return {
    protocol,
    tr: i18n.t,
    toast,
    clearToasts,
    device,
    sync,
    mkbw,
    MKBW_RECORD_PREFIX: mkbwMod.MKBW_RECORD_PREFIX,
    armDevVerifyFail: syncMod.armDevVerifyFail,
    connectAndEnable,
    reconnectMock,
    makePerfEditJob,
  };
}

beforeEach(() => { fastShortTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

beforeEach(() => {
  installLocks();
  localStorage.clear();
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  if (activeCleanup) {
    await activeCleanup();
    activeCleanup = null;
  }
  restorePoll?.();
  restorePoll = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  delete (window as unknown as { __mkbwH4?: unknown }).__mkbwH4;
  localStorage.clear();
  removeLocks();
});

describe('MKB-W phase C5: H4 seam window.__mkbwH4', () => {
  it('RG10 item 1: installs window.__mkbwH4 only under MODE=development (kills MW10-6)', async () => {
    for (const mode of ['production', 'desktop', 'test'] as const) {
      await loadEnv(mode);
      await new Promise((r) => setTimeout(r, 20));
      expect(getWindowH4(), mode).toBeUndefined();
    }

    await loadEnv('development');
    const seam = await waitForH4();
    expect(typeof seam.writeNoCommit, 'development.writeNoCommit').toBe('function');
    expect(typeof seam.mismatchNext, 'development.mismatchNext').toBe('function');
    expect(typeof seam.clearStop, 'development.clearStop').toBe('function');
  });

  it('H4b: writeNoCommit writes and reads back without commit, keeps journal entry, and replug check clears it (kills MWH4-1)', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    const k0 = env.device.keys[0];
    const origPerf = await mock.getPerformance(k0);
    const targetMm = origPerf.normalPress === 1.5 ? 1.65 : 1.5;

    const startIdx = mock.frameLog.length;
    const res = await seam.writeNoCommit(k0.row, k0.col, targetMm);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.reason);
    expect(res.before).toEqual(origPerf);
    expect(res.written).toEqual({ ...origPerf, normalPress: targetMm, normalRelease: targetMm });
    expect(res.readBack.normalPress).toBe(targetMm);
    expect(res.readBack.normalRelease).toBe(targetMm);

    const frames = mock.frameLog.slice(startIdx).map((e) => e.req);
    const perfWrites = frames.filter((f) => f[0] === 0x04 && f[1] === 0x02 && f[2] === k0.row && f[3] === k0.col);
    expect(perfWrites).toHaveLength(1);
    const writeIdx = frames.findIndex((f) => f[0] === 0x04 && f[1] === 0x02 && f[2] === k0.row && f[3] === k0.col);
    const readBackAfter = frames.slice(writeIdx + 1).filter((f) => f[0] === 0x04 && f[1] === 0x01 && f[2] === k0.row && f[3] === k0.col);
    expect(readBackAfter.length).toBeGreaterThanOrEqual(1);
    const commits = frames.filter((f) => f[0] === 0x02 && f[1] === 0x02);
    expect(commits).toHaveLength(0);

    expect(env.mkbw.journal).toHaveLength(1);
    expect(env.mkbw.journal[0].profile).toBe(env.device.activeProfile);
    expect(env.mkbw.journal[0].targets).toEqual([{ target: `perf:${k0.row},${k0.col}`, before: origPerf }]);

    // H4b step 2: unplug & replug -> uncommitted write dropped from RAM, replug check reads old value & empties journal.
    const m2 = mock.replug();
    await env.reconnectMock(m2);
    await env.mkbw.waitForFactsRead();
    expect((await m2.getPerformance(k0)).normalPress).toBe(origPerf.normalPress);
    expect(env.mkbw.journal).toHaveLength(0);
  });

  it('grid: refuses off-step values and unknown travel step with 0 frames, writes on-step values exactly (kills MWH4-11)', async () => {
    // 1. Mock with 0.01 mm step (g12 reports 02 0C 00 -> rtPrecisionUm = 10 -> 0.01 mm).
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock: mock12 } = await env.connectAndEnable('g12');
    expect(env.device.rtPrecision).toBe(0.01);

    const k0 = env.device.keys[0];
    const orig = await mock12.getPerformance(k0);

    const idxOff = mock12.frameLog.length;
    const offRes = await seam.writeNoCommit(k0.row, k0.col, 1.505);
    expect(offRes).toEqual({ ok: false, reason: 'mm is not on the travel step 0.01' });
    expect(mock12.frameLog.slice(idxOff)).toHaveLength(0);

    const onStep = orig.normalPress === 1.55 ? 1.65 : 1.55;
    const onRes = await seam.writeNoCommit(k0.row, k0.col, onStep);
    expect(onRes.ok).toBe(true);
    if (!onRes.ok) throw new Error(onRes.reason);
    expect(onRes.written.normalPress).toBe(onStep);
    expect(onRes.written.normalRelease).toBe(onStep);
    expect(onRes.readBack.normalPress).toBe(onStep);

    // 2. Mock with 0.001 mm step (g60): sub-µm off-step 1.0005 is refused with 0 frames.
    const env001 = await loadEnv('development');
    const seam001 = await waitForH4();
    const { mock: mock001 } = await env001.connectAndEnable('g60');
    expect(env001.device.rtPrecision).toBe(0.001);
    const k001 = env001.device.keys[0];
    const idx001 = mock001.frameLog.length;
    const res001 = await seam001.writeNoCommit(k001.row, k001.col, 1.0005);
    expect(res001).toEqual({ ok: false, reason: 'mm is not on the travel step 0.001' });
    expect(mock001.frameLog.slice(idx001)).toHaveLength(0);

    // 3. Mock with 0.1 mm step (02 0C 00 -> 100 µm): 1.05 is refused with 0 frames, 0.3 is accepted and written as 0.3.
    const env01 = await loadEnv('development');
    const seam01 = await waitForH4();
    const { mock: mock01 } = await env01.connectAndEnable('g60', {
      overrideReply: ([f, op, a]) => (f === 0x02 && op === 0x0c && a === 0x00 ? [0x02, 0x0c, 0x00, 100, 1] : undefined),
    });
    expect(env01.device.rtPrecision).toBe(0.1);
    const k01 = env01.device.keys[0];
    const idx01Off = mock01.frameLog.length;
    const res01Off = await seam01.writeNoCommit(k01.row, k01.col, 1.05);
    expect(res01Off).toEqual({ ok: false, reason: 'mm is not on the travel step 0.1' });
    expect(mock01.frameLog.slice(idx01Off)).toHaveLength(0);

    const res01On = await seam01.writeNoCommit(k01.row, k01.col, 0.3);
    expect(res01On.ok).toBe(true);
    if (!res01On.ok) throw new Error(res01On.reason);
    expect(res01On.written.normalPress).toBe(0.3);
    expect(res01On.written.normalRelease).toBe(0.3);
    expect(res01On.readBack.normalPress).toBe(0.3);

    // 4. Travel step unknown (02 0C 00 reports 0 -> device.rtPrecision === 0) refused before slot with 0 frames.
    const envUnk = await loadEnv('development');
    const seamUnk = await waitForH4();
    await envUnk.device.connectGenericMock('g60', {
      latencyMs: 0,
      overrideReply: ([f, op, a]) => (f === 0x02 && op === 0x0c && a === 0x00 ? [0x02, 0x0c, 0x00, 0x00, 0x01] : undefined),
    });
    const mockUnk = envUnk.device.transport as GenericMockTransport;
    await envUnk.mkbw.waitForFactsRead();
    expect(envUnk.device.rtPrecision).toBe(0);

    const kUnk = envUnk.device.keys[0];
    const idxUnk = mockUnk.frameLog.length;
    const unkRes = await seamUnk.writeNoCommit(kUnk.row, kUnk.col, 1.5);
    expect(unkRes).toEqual({ ok: false, reason: 'travel step unknown' });
    expect(mockUnk.frameLog.slice(idxUnk)).toHaveLength(0);
  });

  it('writeNoCommit gate refusals send 0 frames and return ok false (kills MWH4-5, MWH4-6)', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');
    const k0 = env.device.keys[0];

    // 1. Unknown cell (out of transport range)
    const idxUnknown = mock.frameLog.length;
    const resUnknown = await seam.writeNoCommit(99, 99, 1.5);
    expect(resUnknown).toEqual({ ok: false, reason: 'no key at 99,99' });
    expect(mock.frameLog.slice(idxUnknown)).toHaveLength(0);

    // 2. Non-finite mm
    const idxNan = mock.frameLog.length;
    const resNan = await seam.writeNoCommit(k0.row, k0.col, Number.NaN);
    expect(resNan.ok).toBe(false);
    expect(mock.frameLog.slice(idxNan)).toHaveLength(0);

    // 3. Writes off via session stop (MWH4-5)
    mock.endGenericWrites();
    env.mkbw.writesEnabled = false;
    env.mkbw.sessionStop = { at: new Date().toISOString(), kind: 'timeout', reason: 'test stop' };
    const idxOff = mock.frameLog.length;
    const resOff = await seam.writeNoCommit(k0.row, k0.col, 1.5);
    expect(resOff.ok).toBe(false);
    expect(mock.frameLog.slice(idxOff)).toHaveLength(0);

    // 4. Exclusive slot serialization + session change while waiting for the slot (MWH4-6)
    env.mkbw.sessionStop = null;
    expect(await env.mkbw.tryAutoResume()).toBe(true);
    let releaseSlot!: () => void;
    const slotHeld = new Promise<void>((resolve) => { releaseSlot = resolve; });
    const holderDone = env.sync.runGenericExclusive(() => null, () => slotHeld);

    const idxSession = mock.frameLog.length;
    const pending = seam.writeNoCommit(k0.row, k0.col, 1.5);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    // Must still be waiting on the slot: 0 frames sent while holder runs.
    expect(mock.frameLog.slice(idxSession)).toHaveLength(0);

    await env.device.disconnect({ flush: false });
    releaseSlot();
    await holderDone;

    const resSession = await pending;
    expect(resSession).toEqual({ ok: false, reason: env.tr('sync.lost') });
    expect(mock.frameLog.slice(idxSession)).toHaveLength(0);
  });

  it('session after before read: refuses with sync.lost and 0 write frames on replug or profile change (kills MWH4-7)', async () => {
    // 1. Replug + reconnect while getPerformance is held inside the slot.
    const env1 = await loadEnv('development');
    const seam1 = await waitForH4();
    const { mock: mock1 } = await env1.connectAndEnable('g60');
    const k0 = env1.device.keys[0];
    const orig1 = await mock1.getPerformance(k0);
    const target1 = orig1.normalPress === 1.5 ? 1.65 : 1.5;

    let releaseRead1!: () => void;
    let enteredRead1!: () => void;
    const readHeld1 = new Promise<void>((resolve) => { releaseRead1 = resolve; });
    const readEntered1 = new Promise<void>((resolve) => { enteredRead1 = resolve; });
    vi.spyOn(mock1, 'getPerformance').mockImplementationOnce(async () => {
      enteredRead1();
      await readHeld1;
      return orig1;
    });

    const idx1 = mock1.frameLog.length;
    const pending1 = seam1.writeNoCommit(k0.row, k0.col, target1);
    await readEntered1;

    const m2 = mock1.replug();
    await env1.reconnectMock(m2);
    await env1.mkbw.waitForFactsRead();
    const idx2 = m2.frameLog.length;

    releaseRead1();
    const res1 = await pending1;
    expect(res1).toEqual({ ok: false, reason: env1.tr('sync.lost') });
    expect(mock1.frameLog.slice(idx1).filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);
    expect(m2.frameLog.slice(idx2).filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);

    // 2. Active profile changes while getPerformance is held inside the slot.
    const env2 = await loadEnv('development');
    const seam2 = await waitForH4();
    const { mock: mockP } = await env2.connectAndEnable('g60');
    const kp = env2.device.keys[0];
    const origP = await mockP.getPerformance(kp);
    const targetP = origP.normalPress === 1.5 ? 1.65 : 1.5;

    let releaseReadP!: () => void;
    let enteredReadP!: () => void;
    const readHeldP = new Promise<void>((resolve) => { releaseReadP = resolve; });
    const readEnteredP = new Promise<void>((resolve) => { enteredReadP = resolve; });
    vi.spyOn(mockP, 'getPerformance').mockImplementationOnce(async () => {
      enteredReadP();
      await readHeldP;
      return origP;
    });

    const idxP = mockP.frameLog.length;
    const pendingP = seam2.writeNoCommit(kp.row, kp.col, targetP);
    await readEnteredP;

    env2.device.activeProfile = 1;
    releaseReadP();

    const resP = await pendingP;
    expect(resP).toEqual({ ok: false, reason: env2.tr('sync.lost') });
    expect(mockP.frameLog.slice(idxP).filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);
  });

  it('H4f: mismatchNext triggers one board stop with toast, is one-shot, and second call is a no-op (kills MWH4-2)', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    const k0 = env.device.keys[0];
    const before1 = await mock.getPerformance(k0);
    const next1 = before1.normalPress === 1.5 ? 1.6 : 1.5;
    const job1 = env.makePerfEditJob(k0, before1, next1, env.device.activeProfile);

    // Calling mismatchNext twice while armed must be a no-op.
    seam.mismatchNext();
    seam.mismatchNext();
    env.clearToasts();

    const ok1 = await env.sync.runGenericBatch([job1]);
    expect(ok1).toBe(false);
    expect(env.mkbw.boardStop).not.toBeNull();
    expect(env.mkbw.boardStop?.kind).toBe('board');
    const expectedToast = env.tr('mkbw.stop.boardToast', { name: env.device.displayName, what: job1.label });
    expect(env.toast.items.value.some((item) => item.kind === 'error' && item.text === expectedToast)).toBe(true);

    // Clear stop, replug + reconnect, re-enable if needed, then verify the next edit compares normally.
    expect(seam.clearStop()).toBe(true);
    const m2 = mock.replug();
    await env.reconnectMock(m2);
    await env.mkbw.waitForFactsRead();
    if (!env.mkbw.writesEnabled) {
      expect(env.mkbw.enableWrites().ok).toBe(true);
    }

    const before2 = await m2.getPerformance(k0);
    const next2 = before2.normalPress === 1.7 ? 1.8 : 1.7;
    const ok2 = await env.sync.runGenericBatch([env.makePerfEditJob(k0, before2, next2, env.device.activeProfile)]);
    expect(ok2).toBe(true);
    expect(env.mkbw.boardStop).toBeNull();
    expect((await m2.getPerformance(k0)).normalPress).toBe(next2);
  });

  it('mismatchNext scope: disarmed on replug/reconnect', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    seam.mismatchNext();

    const m2 = mock.replug();
    await env.reconnectMock(m2);
    await env.mkbw.waitForFactsRead();
    if (!env.mkbw.writesEnabled) {
      expect(env.mkbw.enableWrites().ok).toBe(true);
    }

    const k0 = env.device.keys[0];
    const before = await m2.getPerformance(k0);
    const next = before.normalPress === 1.5 ? 1.6 : 1.5;
    const ok = await env.sync.runGenericBatch([env.makePerfEditJob(k0, before, next, env.device.activeProfile)]);
    expect(ok).toBe(true);
    expect(env.mkbw.boardStop).toBeNull();
    expect((await m2.getPerformance(k0)).normalPress).toBe(next);
  });

  it('mismatchNext scope: resetConnectionLocalState disarms flag armed for next connection (kills MWH4-8)', async () => {
    const env = await loadEnv('development');
    await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    const nextConn = env.device.connection + 1;
    env.armDevVerifyFail(nextConn);

    const m2 = mock.replug();
    await env.reconnectMock(m2);
    expect(env.device.connection).toBe(nextConn);
    await env.mkbw.waitForFactsRead();
    if (!env.mkbw.writesEnabled) {
      expect(env.mkbw.enableWrites().ok).toBe(true);
    }

    const k0 = env.device.keys[0];
    const before = await m2.getPerformance(k0);
    const next = before.normalPress === 1.5 ? 1.6 : 1.5;
    const ok = await env.sync.runGenericBatch([env.makePerfEditJob(k0, before, next, env.device.activeProfile)]);
    expect(ok).toBe(true);
    expect(env.mkbw.boardStop).toBeNull();
    expect((await m2.getPerformance(k0)).normalPress).toBe(next);
  });

  it('mismatchNext scope: runner does not consume flag armed for another connection (kills MWH4-9b)', async () => {
    const env = await loadEnv('development');
    await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    env.armDevVerifyFail(env.device.connection + 1000);

    const k0 = env.device.keys[0];
    const before = await mock.getPerformance(k0);
    const next = before.normalPress === 1.5 ? 1.6 : 1.5;
    const ok = await env.sync.runGenericBatch([env.makePerfEditJob(k0, before, next, env.device.activeProfile)]);
    expect(ok).toBe(true);
    expect(env.mkbw.boardStop).toBeNull();
    expect((await mock.getPerformance(k0)).normalPress).toBe(next);
  });

  it('mismatchNext scope: restore batch does not consume flag, next edit still fails with board stop (kills MWH4-9)', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    const k0 = env.device.keys[0];
    const orig = await mock.getPerformance(k0);
    const edited = orig.normalPress === 1.5 ? 1.6 : 1.5;

    // Make one committed edit so restoreFromBaseline(0) has a real write + verify job to run.
    expect(await env.sync.runGenericBatch([env.makePerfEditJob(k0, orig, edited, 0)])).toBe(true);
    expect((await mock.getPerformance(k0)).normalPress).toBe(edited);

    seam.mismatchNext();

    const restoreRes = await env.mkbw.restoreFromBaseline(0);
    expect(restoreRes.ok, restoreRes.message).toBe(true);
    expect(env.mkbw.boardStop).toBeNull();
    expect((await mock.getPerformance(k0)).normalPress).toBe(orig.normalPress);

    await env.mkbw.waitForFactsRead();
    if (!env.mkbw.writesEnabled) {
      expect(env.mkbw.enableWrites().ok).toBe(true);
    }

    // Flag is still armed for the next edit batch.
    const beforeNext = await mock.getPerformance(k0);
    const nextVal = beforeNext.normalPress === 1.7 ? 1.8 : 1.7;
    const okEdit = await env.sync.runGenericBatch([env.makePerfEditJob(k0, beforeNext, nextVal, 0)]);
    expect(okEdit).toBe(false);
    expect(env.mkbw.boardStop).not.toBeNull();
    expect(env.mkbw.boardStop?.kind).toBe('board');
  }, 15_000);

  it('clearStop clears only the stop, leaving journal, optIn, baselines and writesEnabled intact, and refuses when busy or disconnected (kills MWH4-4, MWH4-10)', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    const k0 = env.device.keys[0];
    const before = await mock.getPerformance(k0);
    const next = before.normalPress === 1.5 ? 1.6 : 1.5;

    seam.mismatchNext();
    const ok = await env.sync.runGenericBatch([env.makePerfEditJob(k0, before, next, env.device.activeProfile)]);
    expect(ok).toBe(false);
    expect(env.mkbw.boardStop).not.toBeNull();
    expect(env.mkbw.writesEnabled).toBe(false);

    const kbKey = env.mkbw.activeKbKey;
    expect(kbKey).not.toBeNull();
    const storageKey = `${env.MKBW_RECORD_PREFIX}${kbKey}`;
    const storedBefore = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    // Seed a legacy non-null optIn to verify clearStop leaves optIn untouched (DESIGN v6.49 P5 D2 save rule).
    storedBefore.optIn = { at: '2026-12-01T00:00:00.000Z', build: '0.1.0' };
    localStorage.setItem(storageKey, JSON.stringify(storedBefore));
    const memJournalIdsBefore = env.mkbw.journal.map((e) => e.id);
    const storedJournalIdsBefore = storedBefore.journal.map((e) => e.id);
    expect(storedBefore.stop).not.toBeNull();
    expect(memJournalIdsBefore.length).toBeGreaterThan(0);
    expect(storedJournalIdsBefore).toEqual(memJournalIdsBefore);
    expect(storedBefore.optIn).not.toBeNull();
    expect(Object.keys(storedBefore.baselines).length).toBeGreaterThan(0);

    // Refuses while a slot holds sync.busy().
    let releaseSlot!: () => void;
    const slotHeld = new Promise<void>((resolve) => { releaseSlot = resolve; });
    const holderDone = env.sync.runGenericExclusive(() => null, () => slotHeld);
    expect(seam.clearStop()).toBe(false);
    expect(env.mkbw.boardStop).not.toBeNull();
    releaseSlot();
    await holderDone;

    // Clears only stop in memory + storage, keeps writesEnabled false, sends 0 frames.
    const framesBeforeClear = mock.frameLog.length;
    expect(seam.clearStop()).toBe(true);
    expect(mock.frameLog.slice(framesBeforeClear)).toHaveLength(0);
    expect(env.mkbw.boardStop).toBeNull();
    expect(env.mkbw.sessionStop).toBeNull();
    expect(env.mkbw.writesEnabled).toBe(false);
    expect(env.mkbw.journal.map((e) => e.id)).toEqual(memJournalIdsBefore);
    expect(env.mkbw.hasBaseline(0)).toBe(true);

    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    expect(storedAfter.stop).toBeNull();
    expect(storedAfter.journal.map((e) => e.id)).toEqual(storedJournalIdsBefore);
    expect(storedAfter.optIn).toEqual(storedBefore.optIn);
    expect(storedAfter.baselines).toEqual(storedBefore.baselines);

    // Disconnected: returns false.
    await env.device.disconnect({ flush: false });
    expect(seam.clearStop()).toBe(false);
  });

  it('outside development, armDevVerifyFail does nothing (kills MWH4-3)', async () => {
    // 1. Under MODE=test, armDevVerifyFail() does not arm or fail the next edit.
    const envTest = await loadEnv('test');
    const { mock: mockTest } = await envTest.connectAndEnable('g60');
    const k0 = envTest.device.keys[0];
    const beforeTest = await mockTest.getPerformance(k0);
    const nextTest = beforeTest.normalPress === 1.5 ? 1.6 : 1.5;

    envTest.armDevVerifyFail(envTest.device.connection);
    const okTest = await envTest.sync.runGenericBatch([
      envTest.makePerfEditJob(k0, beforeTest, nextTest, envTest.device.activeProfile),
    ]);
    expect(okTest).toBe(true);
    expect(envTest.mkbw.boardStop).toBeNull();

    // 2. Armed under MODE=development, then MODE switches to test before the batch runs -> runner must not read it.
    const envDev = await loadEnv('development');
    await waitForH4();
    const { mock: mockDev } = await envDev.connectAndEnable('g60');
    const kDev = envDev.device.keys[0];
    const beforeDev = await mockDev.getPerformance(kDev);
    const nextDev = beforeDev.normalPress === 1.5 ? 1.6 : 1.5;

    envDev.armDevVerifyFail(envDev.device.connection);
    vi.stubEnv('MODE', 'test');
    const okAfterSwitch = await envDev.sync.runGenericBatch([
      envDev.makePerfEditJob(kDev, beforeDev, nextDev, envDev.device.activeProfile),
    ]);
    expect(okAfterSwitch).toBe(true);
    expect(envDev.mkbw.boardStop).toBeNull();
  });

  it('C24: writeNoCommit refuses an in-bounds layout hole on g60 with exact reason and 0 frames', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    // Row 5 col 3 is inside transport matrix bounds (rows 0–5, cols 0–20) but absent from g60's layout.
    expect(env.device.keys.some((k) => k.row === 5 && k.col === 3)).toBe(false);

    const idx = mock.frameLog.length;
    const res = await seam.writeNoCommit(5, 3, 1.5);
    expect(res).toEqual({ ok: false, reason: 'no key at 5,3' });
    expect(mock.frameLog.slice(idx)).toHaveLength(0);
  });

  it('C7 + C31: mismatchNext + writeNoCommit returns batch outcome, sets board stop, runs real read-back after write, and sends 0 commits', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    const k0 = env.device.keys[0];
    const orig = await mock.getPerformance(k0);
    const targetMm = orig.normalPress === 1.5 ? 1.65 : 1.5;

    seam.mismatchNext();
    const startIdx = mock.frameLog.length;
    const res = await seam.writeNoCommit(k0.row, k0.col, targetMm);

    const expectedReason = env.tr('mkbw.stop.boardToast', {
      name: env.device.displayName,
      what: `H4 travel ${k0.row},${k0.col}`,
    });
    expect(res).toEqual({ ok: false, reason: expectedReason });
    if (res.ok) throw new Error('expected refusal');
    expect(res.reason).not.toBe(env.tr('sync.error'));

    expect(env.mkbw.boardStop).not.toBeNull();
    expect(env.mkbw.boardStop?.kind).toBe('board');

    const frames = mock.frameLog.slice(startIdx).map((e) => e.req);
    const perfReadIdxs = frames
      .map((f, i) => (f[0] === 0x04 && f[1] === 0x01 && f[2] === k0.row && f[3] === k0.col ? i : -1))
      .filter((i) => i >= 0);
    const writeIdx = frames.findIndex((f) => f[0] === 0x04 && f[1] === 0x02 && f[2] === k0.row && f[3] === k0.col);
    expect(perfReadIdxs).toHaveLength(2);
    expect(writeIdx).toBeGreaterThan(perfReadIdxs[0]);
    expect(perfReadIdxs[1]).toBeGreaterThan(writeIdx);
    expect(frames.filter((f) => f[0] === 0x02 && f[1] === 0x02)).toHaveLength(0);
  });

  it('C11: clearStop clears a real timeout session stop, while enableWrites on the same connection still fails', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60', { quirks: { timeoutOn: '04 01' } });

    const k0 = env.device.keys[0];
    const orig = await mock.getPerformance(k0);
    const next = orig.normalPress === 1.5 ? 1.6 : 1.5;

    vi.useFakeTimers();
    let ok = true;
    try {
      ok = await advanceUntilSettled(
        env.sync.runGenericBatch([env.makePerfEditJob(k0, orig, next, env.device.activeProfile)]),
      );
    } finally {
      vi.useRealTimers();
    }

    expect(ok).toBe(false);
    expect(env.mkbw.boardStop).toBeNull();
    expect(env.mkbw.sessionStop?.kind).toBe('timeout');
    expect(env.mkbw.refusalReason()).toBe(env.tr('mkbw.refusal.sessionStopped'));
    expect(mock.genericStopped).not.toBeNull();

    expect(seam.clearStop()).toBe(true);
    expect(env.mkbw.sessionStop).toBeNull();
    expect(env.mkbw.refusalReason()).not.toBe(env.tr('mkbw.refusal.sessionStopped'));

    const reEnable = env.mkbw.enableWrites();
    expect(reEnable.ok).toBe(false);
    expect(env.mkbw.writesEnabled).toBe(false);
    expect(mock.genericStopped).not.toBeNull();
  });

  it('C15: clearStop returns false and preserves boardStop, stored stop, and sessionStop when storage save throws', async () => {
    // 1. After a board stop: setItem throws -> returns false, boardStop (same `at`), stored stop, and sessionStop unchanged.
    const env1 = await loadEnv('development');
    const seam1 = await waitForH4();
    const { mock: mock1 } = await env1.connectAndEnable('g60');
    const k0 = env1.device.keys[0];
    const orig1 = await mock1.getPerformance(k0);
    const next1 = orig1.normalPress === 1.5 ? 1.6 : 1.5;

    seam1.mismatchNext();
    expect(await env1.sync.runGenericBatch([env1.makePerfEditJob(k0, orig1, next1, 0)])).toBe(false);
    const stopBefore = env1.mkbw.boardStop;
    expect(stopBefore).not.toBeNull();
    const kbKey1 = env1.mkbw.activeKbKey!;
    const storageKey1 = `${env1.MKBW_RECORD_PREFIX}${kbKey1}`;
    const storedBefore1 = JSON.parse(localStorage.getItem(storageKey1)!) as MkbwRecord;

    const setSpy1 = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(seam1.clearStop()).toBe(false);
    setSpy1.mockRestore();

    expect(env1.mkbw.boardStop?.at).toBe(stopBefore!.at);
    expect(env1.mkbw.sessionStop).toBeNull();
    const storedAfter1 = JSON.parse(localStorage.getItem(storageKey1)!) as MkbwRecord;
    expect(storedAfter1.stop).toEqual(storedBefore1.stop);

    // 2. After a real timeout session stop: setItem throws -> returns false and sessionStop stays intact.
    const env2 = await loadEnv('development');
    const seam2 = await waitForH4();
    const { mock: mock2 } = await env2.connectAndEnable('g60', { quirks: { timeoutOn: '04 01' } });
    const k2 = env2.device.keys[0];
    const orig2 = await mock2.getPerformance(k2);
    const next2 = orig2.normalPress === 1.5 ? 1.6 : 1.5;

    vi.useFakeTimers();
    try {
      expect(
        await advanceUntilSettled(env2.sync.runGenericBatch([env2.makePerfEditJob(k2, orig2, next2, 0)])),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    const sessionBefore = env2.mkbw.sessionStop;
    expect(sessionBefore?.kind).toBe('timeout');

    const setSpy2 = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(seam2.clearStop()).toBe(false);
    setSpy2.mockRestore();

    expect(env2.mkbw.sessionStop).toEqual(sessionBefore);
  });

  it('C17: clearStop detaches the pending retry navigator.hid disconnect listener', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();

    const origHid = Object.getOwnPropertyDescriptor(navigator, 'hid');
    const addListener = vi.fn();
    const removeListener = vi.fn();
    Object.defineProperty(navigator, 'hid', {
      value: {
        addEventListener: addListener,
        removeEventListener: removeListener,
        getDevices: vi.fn(async () => []),
        requestDevice: vi.fn(async () => []),
      },
      configurable: true,
      writable: true,
    });

    try {
      const kbKey = '00f00001:102030405060708090a0b0c0';
      localStorage.setItem(`${env.MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
        v: 1,
        rulesVersion: env.protocol.MKBW_RULES_VERSION,
        optIn: null,
        stop: {
          at: '2026-11-27T00:00:00.000Z',
          build: '0.0.1-old',
          kind: 'board',
          reason: 'old mismatch',
          job: { kind: 'perf', targets: [] },
          frames: { t: 1, kind: 'perf', target: 'perf:1,0', written: [], readBack: [], result: 'mismatch' },
        },
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: {},
        noserialOpen: {},
      }));

      await env.device.connectGenericMock('g60', { latencyMs: 0 });
      expect(env.mkbw.boardStop).not.toBeNull();
      expect(env.mkbw.canRetryAfterUpdate).toBe(true);

      expect(env.mkbw.requestRetryAfterUpdate()).toBe(true);
      const disconnectAdd = addListener.mock.calls.find(([type]) => type === 'disconnect');
      expect(disconnectAdd).toBeDefined();
      const handler = disconnectAdd![1];

      expect(seam.clearStop()).toBe(true);
      expect(removeListener).toHaveBeenCalledWith('disconnect', handler);
      expect(env.mkbw.pendingRetryAfterUpdate).toBe(false);
      expect(env.mkbw.boardStop).toBeNull();
    } finally {
      if (origHid) Object.defineProperty(navigator, 'hid', origHid);
      else Reflect.deleteProperty(navigator, 'hid');
    }
  });

  it('C25: writeNoCommit refuses before taking the slot while a restore is held in Plan A read', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    const k0 = env.device.keys[0];
    const orig = await mock.getPerformance(k0);
    const edited = orig.normalPress === 1.5 ? 1.6 : 1.5;
    const h4Val = 2.5;
    const h4Um = Math.round(h4Val * 1000);

    expect(await env.sync.runGenericBatch([env.makePerfEditJob(k0, orig, edited, 0)])).toBe(true);

    let releaseRestore!: () => void;
    let enteredRestore!: () => void;
    const holdRestore = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const restoreEntered = new Promise<void>((resolve) => { enteredRestore = resolve; });
    const origAreas = mock.getLightingAreas.bind(mock);
    vi.spyOn(mock, 'getLightingAreas').mockImplementationOnce(async () => {
      enteredRestore();
      await holdRestore;
      return origAreas();
    });

    const restoreP = env.mkbw.restoreFromBaseline(0);
    await restoreEntered;
    expect(env.mkbw.restoreRunning).toBe(true);

    const framesBeforeH4 = mock.frameLog.length;
    let settled = false;
    let framesAtSettle = -1;
    const h4P = seam.writeNoCommit(k0.row, k0.col, h4Val).then((r) => {
      settled = true;
      framesAtSettle = mock.frameLog.length;
      return r;
    });

    // Must settle BEFORE the restore is released, with 0 frames. Bounded wait, so a missing early refusal fails fast
    // instead of waiting behind the held restore until the test timeout.
    try {
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
    } finally {
      releaseRestore();
    }
    const h4Res = await h4P;
    expect(h4Res).toEqual({ ok: false, reason: env.tr('mkbw.restore.running') });
    // 0 frames from writeNoCommit: nothing was sent between its call and its settle (the restore was still held).
    expect(framesAtSettle).toBe(framesBeforeH4);

    const restoreRes = await restoreP;
    expect(restoreRes.ok, restoreRes.message).toBe(true);

    const h4Writes = mock.frameLog
      .slice(framesBeforeH4)
      .map((e) => e.req)
      .filter((f) => f[0] === 0x04 && f[1] === 0x02 && ((f[5] ?? 0) | ((f[6] ?? 0) << 8)) === h4Um);
    expect(h4Writes).toHaveLength(0);
    expect((await mock.getPerformance(k0)).normalPress).toBe(orig.normalPress);
  }, 15_000);

  it('C25b: writeNoCommit queued behind a held slot refuses in the gate once restoreFromBaseline sets restoreRunning', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    const k0 = env.device.keys[0];
    const orig = await mock.getPerformance(k0);
    const h4Val = 2.5;
    const h4Um = Math.round(h4Val * 1000);

    let releaseSlot!: () => void;
    const slotHeld = new Promise<void>((resolve) => { releaseSlot = resolve; });
    const holderDone = env.sync.runGenericExclusive(() => null, () => slotHeld);

    const framesStart = mock.frameLog.length;
    // The runner would also refuse an edit batch during a restore; the gate must refuse before the `before` read and
    // before any batch is handed to the runner.
    const batchSpy = vi.spyOn(env.sync, 'runGenericBatch');
    const perfReadSpy = vi.spyOn(mock, 'getPerformance');
    const h4P = seam.writeNoCommit(k0.row, k0.col, h4Val);
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const restoreP = env.mkbw.restoreFromBaseline(0);
    await vi.waitFor(() => {
      expect(env.mkbw.restoreRunning).toBe(true);
    });

    releaseSlot();
    await holderDone;

    const h4Res = await h4P;
    expect(h4Res).toEqual({ ok: false, reason: env.tr('mkbw.restore.running') });
    expect(perfReadSpy).not.toHaveBeenCalled();
    const restoreRes = await restoreP;
    expect(batchSpy.mock.calls.some(([jobs]) => jobs.some((j) => String(j.key).startsWith('h4:')))).toBe(false);
    expect(restoreRes.ok, restoreRes.message).toBe(true);

    const h4Writes = mock.frameLog
      .slice(framesStart)
      .map((e) => e.req)
      .filter((f) => f[0] === 0x04 && f[1] === 0x02 && ((f[5] ?? 0) | ((f[6] ?? 0) << 8)) === h4Um);
    expect(h4Writes).toHaveLength(0);
    expect((await mock.getPerformance(k0)).normalPress).toBe(orig.normalPress);
  }, 15_000);

  it('C30: writeNoCommit tags the job with profile so a silent hardware profile change aborts at step 1 with 0 write frames', async () => {
    const env = await loadEnv('development');
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60');

    expect(env.device.activeProfile).toBe(0);
    const k0 = env.device.keys[0];

    // Silently switch the keyboard to profile 1 without notifying the app (profile poll is paused).
    mock.setHardwareProfile(1);
    const otherProfileOrig = await mock.getPerformance(k0);
    const targetMm = otherProfileOrig.normalPress === 1.5 ? 1.65 : 1.5;

    const startIdx = mock.frameLog.length;
    const res = await seam.writeNoCommit(k0.row, k0.col, targetMm);

    const expectedReason = env.tr('sync.failed', {
      labels: `H4 travel ${k0.row},${k0.col}: ${env.tr('sync.keyboardChangedProfile')}`,
    });
    expect(res).toEqual({ ok: false, reason: expectedReason });

    const frames = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(frames.some((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x01)).toBe(true);
    expect(frames.filter((f) => f[0] === 0x04 && f[1] === 0x02)).toHaveLength(0);
    expect((await mock.getPerformance(k0)).normalPress).toBe(otherProfileOrig.normalPress);
  });
});
