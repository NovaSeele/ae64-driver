// F-H4A-1 (DESIGN v6.48h S1, S1b, S3): opt-in settle re-reads on pure-read verify jobs (LED pages on AE64 & generic)
// and mock `staleReads` dev quirk. Kills MH-1, MH-1b, MH-2, MH-3, MH-4.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, MockTransport, SAVE_GROUP, TransportTimeoutError } from '../src/protocol';
import type { GenericMockName, GenericMockOptions } from '../src/protocol';
import { devMockQuirksFromSearch, setMockQuirks } from '../src/protocol/mock';
import { devQuirksFromSearch } from '../src/protocol/mockGeneric';
import { SETTLE_WAITS_MS, settleVerify } from '../src/lib/settleVerify';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useLightingStore } from '../src/stores/lighting';
import { useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import type { GenericBatchHooks, GenericWriteLogRecord } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

vi.setConfig({ testTimeout: 30_000 });

let restorePoll: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

const hex = (bytes: readonly number[], len = 4): string =>
  bytes.slice(0, len).map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');

async function connectMax(staleReads?: number) {
  setActivePinia(createPinia());
  const device = useDeviceStore();
  const sync = useSyncStore();
  const lighting = useLightingStore();
  await device.connectDemo('max');
  const mock = device.transport as MockTransport;
  (mock as unknown as { latencyMs: number }).latencyMs = 0;
  if (staleReads !== undefined) setMockQuirks(mock, { staleReads });
  const outFrames: number[][] = [];
  const offRaw = mock.onPacketRaw((dir, bytes) => {
    if (dir === 'out') outFrames.push(Array.from(bytes));
  });
  clearToasts();
  return { device, sync, lighting, mock, outFrames, offRaw };
}

async function connectGenericAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  setActivePinia(createPinia());
  const device = useDeviceStore();
  const sync = useSyncStore();
  // Capture the raw GenericWriteLogRecord passed by sync.ts to recordWriteLog while forwarding to mkbw.
  const rawWriteLogs: GenericWriteLogRecord[] = [];
  const origSetHooks = sync.setGenericHooks;
  vi.spyOn(sync, 'setGenericHooks').mockImplementation((hooks: GenericBatchHooks) => {
    const origRecord = hooks.recordWriteLog;
    origSetHooks({
      ...hooks,
      recordWriteLog: (entry) => {
        rawWriteLogs.push(entry);
        origRecord?.(entry);
      },
    });
  });

  const mkbw = useMkbwStore();
  const lighting = useLightingStore();
  const perf = usePerformanceStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason ?? 'enableWrites failed').toBe(true);
  clearToasts();
  return { device, sync, mkbw, lighting, perf, mock, rawWriteLogs };
}

beforeEach(() => {
  installLocks();
  localStorage.clear();
  setLocale('vi');
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // store not initialized
  }
  clearToasts();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('F-H4A-1 S1/S1b/S3: settleVerify & staleReads quirk', () => {
  it('1. AE64 Max LED colour edit with staleReads n=1, n=2, and n=3: saved, no error toast, empty failed list, expected frame order (kills MH-1, MH-2)', async () => {
    for (const n of [1, 2, 3] as const) {
      const ae = await connectMax(n);
      await ae.lighting.load();
      const k0 = ae.device.keys[0];
      const pageCount = Math.ceil(ae.lighting.area0Matrix.length / 15);

      const start = ae.outFrames.length;
      ae.lighting.applyKeyColors([k0.id], { r: 220, g: 40, b: 60 }, `AE64 stale n=${n}`);
      await ae.sync.flush();
      ae.offRaw();

      expect(ae.sync.state).toBe('saved');
      expect(ae.sync.lastError).toBeNull();
      expect(ae.sync.pendingCount()).toBe(0);
      expect(useToast().items.value.filter((t) => t.kind === 'error')).toHaveLength(0);

      // Frame log: initial active-profile read (02 03 01), all page writes (05 04),
      // commit (02 02 03), then (1 + n) full page-read passes (05 03), then trailing profile check (02 03 01).
      const frames = ae.outFrames.slice(start);
      const writes = frames.filter((f) => f[0] === 0x05 && f[1] === 0x04);
      const commits = frames.filter((f) => f[0] === 0x02 && f[1] === 0x02);
      const reads = frames.filter((f) => f[0] === 0x05 && f[1] === 0x03);
      expect(writes).toHaveLength(pageCount);
      expect(commits.map((f) => hex(f, 3))).toEqual(['02 02 03']);
      expect(reads).toHaveLength(pageCount * (1 + n));

      // Verify exact sequence ordering: writes -> 02 02 03 -> reads (initial + re-reads)
      const lastIndexOf = (pred: (f: number[]) => boolean): number => {
        for (let i = frames.length - 1; i >= 0; i--) if (pred(frames[i])) return i;
        return -1;
      };
      const firstWriteIdx = frames.findIndex((f) => f[0] === 0x05 && f[1] === 0x04);
      const lastWriteIdx = lastIndexOf((f) => f[0] === 0x05 && f[1] === 0x04);
      const commitIdx = frames.findIndex((f) => f[0] === 0x02 && f[1] === 0x02);
      const firstReadIdx = frames.findIndex((f) => f[0] === 0x05 && f[1] === 0x03);
      const lastReadIdx = lastIndexOf((f) => f[0] === 0x05 && f[1] === 0x03);
      expect(firstWriteIdx).toBeGreaterThanOrEqual(0);
      expect(lastWriteIdx).toBeLessThan(commitIdx);
      expect(commitIdx).toBeLessThan(firstReadIdx);
      expect(lastReadIdx - firstReadIdx + 1).toBe(pageCount * (1 + n));

      await ae.device.disconnect({ flush: false });
    }
  });

  it('2. Generic g60 LED page edit with staleReads n=2 and n=3: saved, no stop, journal empty, write log settleReads=n, ackReadBack once per distinct write address and never during waits (kills MH-1, MH-2, MH-4)', async () => {
    for (const n of [2, 3] as const) {
      const gen = await connectGenericAndEnable('g60', { quirks: { staleReads: n } });
      await gen.lighting.load();
      const k0 = gen.device.keys[0];
      const pageCount = Math.ceil(gen.lighting.area0Matrix.length / 15);
      const ackSpy = vi.spyOn(gen.mock, 'ackReadBack');
      const ackCountsBeforeRead: number[] = [];
      const origReadLed = gen.mock.readLedMatrix.bind(gen.mock);
      vi.spyOn(gen.mock, 'readLedMatrix').mockImplementation(async (area, pages) => {
        // Record ackReadBack count when each verify read starts (including after each settle wait).
        ackCountsBeforeRead.push(ackSpy.mock.calls.length);
        return origReadLed(area, pages);
      });
      const logStart = gen.rawWriteLogs.length;

      gen.lighting.applyKeyColors([k0.id], { r: 10, g: 200, b: 90 }, `Generic LED stale n=${n}`);
      await gen.sync.flush();

      expect(gen.sync.state).toBe('saved');
      expect(gen.mkbw.boardStop).toBeNull();
      expect(gen.mkbw.sessionStop).toBeNull();
      expect(gen.mkbw.journal).toHaveLength(0);
      expect(useToast().items.value.filter((t) => t.kind === 'error')).toHaveLength(0);

      // Zero ackReadBack calls during any verify attempt or settle wait; then exactly 1 per distinct written address after match (kills MH-4).
      expect(ackCountsBeforeRead).toEqual(Array(1 + n).fill(0));
      expect(ackSpy).toHaveBeenCalledTimes(pageCount);
      expect(new Set(ackSpy.mock.calls.map(([addr]) => addr)).size).toBe(pageCount);

      const log = gen.rawWriteLogs.slice(logStart).find((r) => r.kind === 'ledPage');
      expect(log).toBeDefined();
      expect(log!.result).toBe('ok');
      expect(log!.settleReads).toBe(n);
      // readBackHex collects all re-read frames across the (1 + n) verify calls.
      expect(log!.readBack).toHaveLength(pageCount * (1 + n));
      // mkbw.writeLog and the §14.16 report carry settleReads through sanitizeWriteLogRecord.
      const sanitizedLog = gen.mkbw.writeLog.at(-1);
      expect(sanitizedLog?.kind).toBe('ledPage');
      expect(sanitizedLog?.settleReads).toBe(n);
      expect(gen.mkbw.buildWriteReport().payload.writeLog.at(-1)?.settleReads).toBe(n);

      await gen.device.disconnect({ flush: false });
      localStorage.clear();
    }
  });

  it('3. S1b boundary: generic perf (travel) edit with staleReads n=1 is NOT settled — one verify call, mismatch + board stop, no settleReads (kills MH-1b)', async () => {
    const gen = await connectGenericAndEnable('g60', { quirks: { staleReads: 1 } });
    await gen.perf.load();
    const k0 = gen.device.keys[0];
    const ackSpy = vi.spyOn(gen.mock, 'ackReadBack');
    const frameStart = gen.mock.frameLog.length;
    const logStart = gen.rawWriteLogs.length;

    const changed = gen.perf.apply([k0.id], () => ({ normalPress: 1.4, normalRelease: 1.4 }), 'Travel stale n=1');
    expect(changed).toBe(1);
    await expect(gen.sync.flush()).rejects.toThrow();

    expect(gen.mkbw.boardStop).not.toBeNull();
    expect(gen.mkbw.journal).toHaveLength(1);
    expect(gen.mkbw.journal[0].state).toBe('stray');
    expect(ackSpy).not.toHaveBeenCalled();

    // Exactly one 04 01 verify read (no settle re-reads) and zero commits.
    const frames = gen.mock.frameLog.slice(frameStart).map((e) => e.req);
    expect(frames.filter((f) => f[0] === 0x04 && f[1] === 0x01)).toHaveLength(1);
    expect(frames.filter((f) => f[0] === 0x02 && f[1] === 0x02)).toHaveLength(0);

    const log = gen.rawWriteLogs.slice(logStart).find((r) => r.kind === 'perf');
    expect(log).toBeDefined();
    expect(log!.result).toBe('mismatch');
    expect('settleReads' in log!).toBe(false);
    expect(log!.readBack).toHaveLength(1);
  });

  it('4. staleReads n=4 (above bound): generic triggers mismatch + board stop with settleReads=3; AE64 reports sync.verifyMismatch and keeps job failed', async () => {
    // Generic path
    {
      const gen = await connectGenericAndEnable('g60', { quirks: { staleReads: 4 } });
      await gen.lighting.load();
      const k0 = gen.device.keys[0];
      const ackSpy = vi.spyOn(gen.mock, 'ackReadBack');
      const logStart = gen.rawWriteLogs.length;

      gen.lighting.applyKeyColors([k0.id], { r: 255, g: 0, b: 0 }, 'Generic stale n=4');
      await expect(gen.sync.flush()).rejects.toThrow();

      expect(gen.mkbw.boardStop).not.toBeNull();
      expect(gen.mkbw.journal).toHaveLength(1);
      expect(gen.mkbw.journal[0].state).toBe('stray');
      expect(ackSpy).not.toHaveBeenCalled();

      const log = gen.rawWriteLogs.slice(logStart).find((r) => r.kind === 'ledPage');
      expect(log).toBeDefined();
      expect(log!.result).toBe('mismatch');
      expect(log!.settleReads).toBe(SETTLE_WAITS_MS.length);

      await gen.device.disconnect({ flush: false });
      localStorage.clear();
    }

    // AE64 path
    {
      const ae = await connectMax(4);
      await ae.lighting.load();
      const k0 = ae.device.keys[0];

      ae.lighting.applyKeyColors([k0.id], { r: 255, g: 0, b: 0 }, 'AE64 stale n=4');
      await expect(ae.sync.flush()).rejects.toThrow();
      ae.offRaw();

      expect(ae.sync.state).toBe('error');
      expect(ae.sync.lastError).toContain(tr('sync.verifyMismatch'));
      expect(ae.sync.pendingCount()).toBe(1);
    }
  });

  it('5. Verify that throws on first call (settle: true): exactly one verify call (no re-read) on both generic and AE64 (kills MH-3)', async () => {
    // Generic path: timeout throw on first verify call
    {
      const gen = await connectGenericAndEnable('g60');
      await gen.perf.load();
      const k0 = gen.device.keys[0];
      const before = await gen.mock.getPerformance(k0);
      let verifyCalls = 0;

      gen.sync.enqueue({
        key: `perf:0:${k0.id}`,
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        settle: true,
        label: 'Throw verify generic',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before }],
        write: async (t) => { await t.setPerformance(k0, { ...before, normalPress: 1.3, normalRelease: 1.3 }); },
        verify: async () => {
          verifyCalls++;
          throw new TransportTimeoutError([0x04, 0x01]);
        },
      });

      await expect(gen.sync.flush()).rejects.toThrow();
      expect(verifyCalls).toBe(1);
      expect(gen.mkbw.sessionStop ?? gen.mkbw.boardStop).not.toBeNull();
      await gen.device.disconnect({ flush: false });
      localStorage.clear();
    }

    // AE64 path: throw on first verify call
    {
      const ae = await connectMax();
      let verifyCalls = 0;
      ae.sync.enqueue({
        key: 'ae64-throw',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        settle: true,
        label: 'Throw verify AE64',
        write: async () => undefined,
        verify: async () => {
          verifyCalls++;
          throw new TransportTimeoutError([0x04, 0x01]);
        },
      });
      await expect(ae.sync.flush()).rejects.toThrow();
      ae.offRaw();
      expect(verifyCalls).toBe(1);
      expect(ae.sync.state).toBe('error');
      expect(ae.sync.pendingCount()).toBe(1);
    }
  });

  it('6. First read matches: zero settle waits, settleReads omitted, frame log identical to no-quirk run', async () => {
    // Direct helper check: zero setTimeout calls when first verify returns true
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const res = await settleVerify(async () => true);
    expect(res).toEqual({ ok: true, extraReads: 0 });
    expect(timeoutSpy).not.toHaveBeenCalled();
    timeoutSpy.mockRestore();

    // AE64 path: frame log with staleReads=0 matches no-quirk run byte-for-byte (pin Date.now so demo LED animation bytes match).
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const aePlain = await connectMax();
    await aePlain.lighting.load();
    const k0Plain = aePlain.device.keys[0];
    const startPlain = aePlain.outFrames.length;
    aePlain.lighting.applyKeyColors([k0Plain.id], { r: 80, g: 160, b: 240 }, 'No quirk');
    await aePlain.sync.flush();
    const plainFrames = aePlain.outFrames.slice(startPlain);
    aePlain.offRaw();
    await aePlain.device.disconnect({ flush: false });

    const aeZero = await connectMax(0);
    await aeZero.lighting.load();
    const k0Zero = aeZero.device.keys[0];
    const startZero = aeZero.outFrames.length;
    aeZero.lighting.applyKeyColors([k0Zero.id], { r: 80, g: 160, b: 240 }, 'Zero quirk');
    await aeZero.sync.flush();
    const zeroFrames = aeZero.outFrames.slice(startZero);
    aeZero.offRaw();
    await aeZero.device.disconnect({ flush: false });
    nowSpy.mockRestore();

    expect(zeroFrames).toEqual(plainFrames);

    // Generic path: settleReads is omitted when extraReads === 0
    const gen = await connectGenericAndEnable('g60');
    await gen.lighting.load();
    const gk0 = gen.device.keys[0];
    const logStart = gen.rawWriteLogs.length;
    gen.lighting.applyKeyColors([gk0.id], { r: 80, g: 160, b: 240 }, 'No stale');
    await gen.sync.flush();
    const log = gen.rawWriteLogs.slice(logStart).find((r) => r.kind === 'ledPage');
    expect(log).toBeDefined();
    expect(log!.result).toBe('ok');
    expect('settleReads' in log!).toBe(false);
    const sanitizedLog = gen.mkbw.writeLog.at(-1);
    expect(sanitizedLog?.kind).toBe('ledPage');
    expect('settleReads' in sanitizedLog!).toBe(false);
    expect('settleReads' in gen.mkbw.buildWriteReport().payload.writeLog.at(-1)!).toBe(false);
  });

  it('disconnect during settle wait stops waiting without extra re-reads and keeps writing journal entry on generic', async () => {
    const gen = await connectGenericAndEnable('g60');
    await gen.perf.load();
    const k0 = gen.device.keys[0];
    const before = await gen.mock.getPerformance(k0);
    let verifyCalls = 0;

    gen.sync.enqueue({
      key: `perf:0:${k0.id}`,
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      settle: true,
      label: 'Disconnect mid-settle',
      targets: [{ target: `perf:${k0.row},${k0.col}`, before }],
      write: async (t) => { await t.setPerformance(k0, { ...before, normalPress: 1.3, normalRelease: 1.3 }); },
      verify: async () => {
        verifyCalls++;
        if (verifyCalls === 1) {
          // Drop connection right after the first non-matching read, during the 20 ms settle wait.
          setTimeout(() => { void gen.mock.close(); }, 5);
        }
        return false;
      },
    });

    await expect(gen.sync.flush()).rejects.toThrow();
    expect(verifyCalls).toBe(1);
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(1);
    expect(gen.mkbw.journal[0].state).toBe('writing');
  });

  it('dev ?quirk=staleReads:<n> parser works for both mocks in DEV and is disabled when DEV=false', () => {
    expect(devQuirksFromSearch('?mock=g60&quirk=staleReads:2')).toEqual({ staleReads: 2 });
    expect(devQuirksFromSearch('?mock=g60&quirk=staleReads:0')).toEqual({});
    expect(devMockQuirksFromSearch('?quirk=staleReads:3')).toEqual({ staleReads: 3 });
    expect(devMockQuirksFromSearch('?mock=g60&quirk=staleReads:3')).toBeUndefined();

    vi.stubEnv('DEV', false);
    expect(devQuirksFromSearch('?mock=g60&quirk=staleReads:2')).toBeUndefined();
    expect(devMockQuirksFromSearch('?quirk=staleReads:3')).toBeUndefined();
  });

  it('7. H4f dev forced failure (consumeDevVerifyFail / __mkbwH4.mismatchNext) still forces a mismatch after settleVerify', async () => {
    vi.stubEnv('MODE', 'development');
    vi.resetModules();
    delete (window as unknown as { __mkbwH4?: unknown }).__mkbwH4;

    const piniaMod = await import('pinia');
    piniaMod.setActivePinia(piniaMod.createPinia());
    const localeMod = await import('../src/i18n/locale');
    localeMod.setLocale('vi');
    const deviceMod = await import('../src/stores/device');
    const syncMod = await import('../src/stores/sync');
    const mkbwMod = await import('../src/stores/mkbw');
    const lightingMod = await import('../src/stores/lighting');

    const device = deviceMod.useDeviceStore();
    const sync = syncMod.useSyncStore();
    const rawLogs: GenericWriteLogRecord[] = [];
    const origSetHooks = sync.setGenericHooks;
    vi.spyOn(sync, 'setGenericHooks').mockImplementation((hooks: GenericBatchHooks) => {
      const origRecord = hooks.recordWriteLog;
      origSetHooks({
        ...hooks,
        recordWriteLog: (entry) => {
          rawLogs.push(entry);
          origRecord?.(entry);
        },
      });
    });

    const mkbw = mkbwMod.useMkbwStore();
    const lighting = lightingMod.useLightingStore();

    // Run LED page edit (settle: true) with staleReads=2 AND mismatchNext armed:
    // settleVerify runs 2 extra reads and succeeds, then consumeDevVerifyFail forces a mismatch + board stop (settleReads=2).
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { staleReads: 2 } });
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
    await lighting.load();

    await vi.waitFor(() => {
      expect((window as unknown as { __mkbwH4?: { mismatchNext: () => void } }).__mkbwH4).toBeDefined();
    });
    const seam = (window as unknown as { __mkbwH4: { mismatchNext: () => void } }).__mkbwH4;
    seam.mismatchNext();

    const logStart = rawLogs.length;
    const k0 = device.keys[0];
    lighting.applyKeyColors([k0.id], { r: 100, g: 120, b: 140 }, 'H4f forced mismatch');
    await expect(sync.flush()).rejects.toThrow();

    expect(mkbw.boardStop).not.toBeNull();
    const log = rawLogs.slice(logStart).find((r) => r.kind === 'ledPage');
    expect(log).toBeDefined();
    expect(log!.result).toBe('mismatch');
    expect(log!.settleReads).toBe(2);

    await device.disconnect({ flush: false });
    delete (window as unknown as { __mkbwH4?: unknown }).__mkbwH4;
  });
});
