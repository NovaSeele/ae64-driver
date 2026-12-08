// Gap tests closing reviewer mutants on DESIGN v6.48h (commit a4c2652):
// C1 (G-H4F-2), R2 (G-H4F-3 + direct helper), N2, N3, N4.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  GenericMockTransport, LED_RECORDS_PER_PACKET, MockTransport, SAVE_GROUP, createGenericMock,
} from '../src/protocol';
import type { GenericMockName, GenericMockOptions, LedRecord } from '../src/protocol';
import { setMockQuirks } from '../src/protocol/mock';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import {
  compareAfterRestore, normalizeBackupSource, settleAfterRestoreLedPages,
} from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useLightingStore } from '../src/stores/lighting';
import { ledPageEqual, useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';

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
  const mkbw = useMkbwStore();
  const lighting = useLightingStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  const exported = await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, sync, mkbw, lighting, mock, backup: exported.backup };
}

/** Encode a 64-byte `05 03 area page` reply from a slice of LED records (matching protocol B,G,R,flag order). */
function encodeLedReadReply(area: number, page: number, recs: readonly LedRecord[]): number[] {
  const out = new Array<number>(64).fill(0);
  out[0] = 0x05;
  out[1] = 0x03;
  out[2] = area;
  out[3] = page;
  for (let i = 0; i < Math.min(recs.length, LED_RECORDS_PER_PACKET); i++) {
    const r = recs[i];
    out[4 + i * 4] = r.b & 0xff;
    out[5 + i * 4] = r.g & 0xff;
    out[6 + i * 4] = r.r & 0xff;
    out[7 + i * 4] = r.custom ? 0xff : 0x00;
  }
  return out;
}

function makeLedPage(r: number, g: number, b: number, custom = true): LedRecord[] {
  return Array.from({ length: LED_RECORDS_PER_PACKET }, () => ({ r, g, b, custom }));
}

function makeMinimalLedData(ledPages: Map<string, readonly LedRecord[]>): RestoreProfileData {
  return {
    profile: 0,
    select: null,
    profileNames: new Map(),
    lightBase: new Map(),
    palette: new Map(),
    ledPages,
    keymap: new Map(),
    perf: new Map(),
    advanced: new Map(),
    rgbSleep: null,
  };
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
    // store not active
  }
  clearToasts();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('v6.48h reviewer gap tests (C1, R2, N2, N3, N4)', () => {
  it('G-H4F-2 (kills C1): AE64 Max LED edit with staleReads=3 disconnects during first settle wait — no 05 03 or re-sent write on old transport', async () => {
    // Subcase A: USB unplug during first settle wait (both gen !== mine and t.connected === false).
    {
      const ae = await connectMax(3);
      await ae.lighting.load();
      const k0 = ae.device.keys[0];

      let framesAtDisconnect = -1;
      const origReadLed = ae.mock.readLedMatrix.bind(ae.mock);
      const readLedSpy = vi.spyOn(ae.mock, 'readLedMatrix').mockImplementation(async (area, pages) => {
        const res = await origReadLed(area, pages);
        if (readLedSpy.mock.calls.length === 1) {
          setTimeout(() => {
            framesAtDisconnect = ae.outFrames.length;
            ae.mock.unplug();
          }, 5);
        }
        return res;
      });

      ae.lighting.applyKeyColors([k0.id], { r: 220, g: 40, b: 60 }, 'AE64 unplug mid-settle');
      await expect(ae.sync.flush()).rejects.toThrow();
      ae.offRaw();

      expect(framesAtDisconnect).toBeGreaterThan(0);
      expect(readLedSpy).toHaveBeenCalledTimes(1);
      const afterDisconnect = ae.outFrames.slice(framesAtDisconnect);
      expect(afterDisconnect.filter((f) => f[0] === 0x05 && f[1] === 0x03)).toHaveLength(0);
      expect(afterDisconnect.filter((f) => f[0] === 0x05 && f[1] === 0x04)).toHaveLength(0);
      expect(ae.sync.pendingCount()).toBe(0);
    }

    // Subcase B: device.disconnect({ flush: false }) with async close (gen !== mine while t.connected is still briefly true).
    {
      const ae = await connectMax(3);
      await ae.lighting.load();
      const k0 = ae.device.keys[0];

      const origClose = ae.mock.close.bind(ae.mock);
      let closePromise: Promise<void> | null = null;
      vi.spyOn(ae.mock, 'close').mockImplementation(() => {
        closePromise = new Promise<void>((resolve) => {
          setTimeout(() => {
            void origClose().then(resolve);
          }, 60);
        });
        return closePromise;
      });

      let framesAtDisconnect = -1;
      const origReadLed = ae.mock.readLedMatrix.bind(ae.mock);
      const readLedSpy = vi.spyOn(ae.mock, 'readLedMatrix').mockImplementation(async (area, pages) => {
        const res = await origReadLed(area, pages);
        if (readLedSpy.mock.calls.length === 1) {
          setTimeout(() => {
            framesAtDisconnect = ae.outFrames.length;
            void ae.device.disconnect({ flush: false });
          }, 5);
        }
        return res;
      });

      ae.lighting.applyKeyColors([k0.id], { r: 10, g: 210, b: 140 }, 'AE64 disconnect mid-settle');
      await expect(ae.sync.flush()).rejects.toThrow();
      if (closePromise) await closePromise;
      ae.offRaw();

      expect(framesAtDisconnect).toBeGreaterThan(0);
      expect(readLedSpy).toHaveBeenCalledTimes(1);
      const afterDisconnect = ae.outFrames.slice(framesAtDisconnect);
      expect(afterDisconnect.filter((f) => f[0] === 0x05 && f[1] === 0x03)).toHaveLength(0);
      expect(afterDisconnect.filter((f) => f[0] === 0x05 && f[1] === 0x04)).toHaveLength(0);
      expect(ae.sync.pendingCount()).toBe(0);
    }
  });

  it('G-H4F-3 (kills R2): g60 restore with TWO LED pages stale in after-read settles both pages, reports 0 differs, and full read equals backup', async () => {
    const { device, sync, mkbw, lighting, mock, backup } = await connectGenericAndEnable('g60');
    await lighting.load();

    // Pick two keys on distinct LED pages and a third untouched page.
    const kA = device.keys[0];
    const pageA = Math.floor((kA.row * 15 + kA.col) / LED_RECORDS_PER_PACKET);
    const kB = device.keys.find((k) => Math.floor((k.row * 15 + k.col) / LED_RECORDS_PER_PACKET) !== pageA)!;
    expect(kB).toBeDefined();
    const pageB = Math.floor((kB.row * 15 + kB.col) / LED_RECORDS_PER_PACKET);
    expect(pageB).not.toBe(pageA);
    const totalPages = Math.ceil(lighting.area0Matrix.length / LED_RECORDS_PER_PACKET);
    const otherPage = Array.from({ length: totalPages }, (_, p) => p).find((p) => p !== pageA && p !== pageB)!;
    expect(otherPage).toBeDefined();

    // Edit both keys so both pageA and pageB differ from backup, then capture their edited replies.
    lighting.applyKeyColors([kA.id, kB.id], { r: 180, g: 60, b: 220 }, 'Edit 2 LED pages for R2');
    await sync.flush();
    const editedFull = await mock.readLedMatrix(0);
    const staleReplyA = encodeLedReadReply(
      0,
      pageA,
      editedFull.slice(pageA * LED_RECORDS_PER_PACKET, (pageA + 1) * LED_RECORDS_PER_PACKET),
    );
    const staleReplyB = encodeLedReadReply(
      0,
      pageB,
      editedFull.slice(pageB * LED_RECORDS_PER_PACKET, (pageB + 1) * LED_RECORDS_PER_PACKET),
    );

    // Arm stale after-read ONLY after Plan A's lighting commit (02 02 03), for n=2 reads on BOTH pageA and pageB.
    let afterLightingCommit = false;
    let remainingA = 2;
    let remainingB = 2;
    let commitFrameIdx = -1;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x02 && req[2] === SAVE_GROUP.LIGHTING) {
        afterLightingCommit = true;
        commitFrameIdx = mock.frameLog.length;
        return undefined;
      }
      if (afterLightingCommit && req[0] === 0x05 && req[1] === 0x03 && req[2] === 0) {
        if (req[3] === pageA && remainingA > 0) {
          remainingA--;
          return staleReplyA;
        }
        if (req[3] === pageB && remainingB > 0) {
          remainingB--;
          return staleReplyB;
        }
      }
      return undefined;
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(remainingA).toBe(0);
    expect(remainingB).toBe(0);
    expect(commitFrameIdx).toBeGreaterThan(-1);

    // Both pageA and pageB got 3 reads after commit (1 initial + 2 settle re-reads); untouched page got 1.
    const postCommitFrames = mock.frameLog.slice(commitFrameIdx).map((e) => e.req);
    const readsOf = (p: number) => postCommitFrames.filter((f) => f[0] === 0x05 && f[1] === 0x03 && f[2] === 0 && f[3] === p);
    expect(readsOf(pageA)).toHaveLength(3);
    expect(readsOf(pageB)).toHaveLength(3);
    expect(readsOf(otherPage)).toHaveLength(1);

    // Full LED read afterwards equals the backup byte for byte on every area-0 page.
    const fullAfter = await mock.readLedMatrix(0);
    const normalized = normalizeBackupSource(backup);
    for (const [key, expectedSlice] of normalized.ledPages) {
      const [areaStr, pageStr] = key.split(',');
      if (Number(areaStr) !== 0) continue;
      const p = Number(pageStr);
      const actualSlice = fullAfter.slice(p * LED_RECORDS_PER_PACKET, (p + 1) * LED_RECORDS_PER_PACKET);
      expect(ledPageEqual(actualSlice, expectedSlice), `page ${p} mismatch`).toBe(true);
    }
  });

  it('G-H4F-3 direct (kills R2): settleAfterRestoreLedPages settles BOTH differing pages and skips matching pages', async () => {
    const p0Src = makeLedPage(10, 20, 30);
    const p1Src = makeLedPage(40, 50, 60);
    const p3Src = makeLedPage(70, 80, 90);
    const p1Stale = makeLedPage(1, 2, 3);
    const p3Stale = makeLedPage(4, 5, 6);

    const source = makeMinimalLedData(new Map([
      ['0,0', p0Src],
      ['0,1', p1Src],
      ['0,3', p3Src],
    ]));
    const after = makeMinimalLedData(new Map([
      ['0,0', p0Src],
      ['0,1', p1Stale],
      ['0,3', p3Stale],
    ]));

    const calls = new Map<string, number>();
    const settled = await settleAfterRestoreLedPages(source, after, async (area, page) => {
      const key = `${area},${page}`;
      const n = (calls.get(key) ?? 0) + 1;
      calls.set(key, n);
      if (key === '0,1') return n === 1 ? p1Stale : p1Src;
      if (key === '0,3') return n === 1 ? p3Stale : p3Src;
      throw new Error(`unexpected readPage for ${key}`);
    });

    expect(calls.get('0,0')).toBeUndefined();
    expect(calls.get('0,1')).toBe(2);
    expect(calls.get('0,3')).toBe(2);
    expect(ledPageEqual(settled.ledPages.get('0,1')!, p1Src)).toBe(true);
    expect(ledPageEqual(settled.ledPages.get('0,3')!, p3Src)).toBe(true);
    expect(compareAfterRestore(source, after, settled).differs).toBe(0);
  });

  it('N2 (kills N2): readAndCompareTarget syncs profileNamesRead when replug check reads a profile name that timed out at init', async () => {
    setActivePinia(createPinia());
    const device = useDeviceStore();
    const mkbw = useMkbwStore();

    // Session 1: enable writes, then leave an open journal entry targeting profileName:1 via write timeout (no boardStop).
    const mock1 = createGenericMock('g60', { latencyMs: 0 });
    await device.adoptFromFirmware(mock1, true);
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
    const origName1 = device.profileNames[1];
    mock1.setReplyOverride((req) => (
      req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x04 && req[3] === 1 ? null : undefined
    ));
    vi.useFakeTimers();
    try {
      await expect(
        advanceUntilSettled(device.renameProfile(1, 'Interrupted'), { stepMs: 50, maxSteps: 600 }),
      ).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal.some((e) => e.targets.some((tg) => tg.target === 'profileName:1' && tg.before === origName1))).toBe(true);
    await device.disconnect({ flush: false });

    // Session 2: 02 03 03 01 times out at init (#1) and during the automatic replug check on connect (#2),
    // then answers with echo from read #3 onward.
    const mock2 = createGenericMock('g60', { latencyMs: 0 });
    let p1Reads = 0;
    mock2.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 1) {
        p1Reads++;
        if (p1Reads <= 2) return null;
      }
      return undefined;
    });
    vi.useFakeTimers();
    try {
      await advanceUntilSettled(device.adoptFromFirmware(mock2, true), { stepMs: 50, maxSteps: 600 });
      await advanceUntilSettled(mkbw.waitForFactsRead(), { stepMs: 50, maxSteps: 600 });
    } finally {
      vi.useRealTimers();
    }
    expect(p1Reads).toBe(2);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.lastReplugCheck?.failed).toBe(true);
    expect(mock2.profileNamesSnapshot().has(1)).toBe(false);

    // Run takeOptInBackup on profile 0 so connFacts & profileFacts are ready (still lacking profile 1).
    await mkbw.takeOptInBackup();
    expect(mkbw.factsReadDone).toBe(true);
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mock2.profileNamesSnapshot().has(1)).toBe(false);
    expect(mkbw.checkJobRow('profileName', [{ target: 'profileName:1', before: null }])).toBe(
      tr('mkbw.feat.profileNameMissing'),
    );

    // Manual replug check reads profileName:1 via readAndCompareTarget; tryAutoResume sees factsReadDone && profileFactsReady
    // so NO facts read runs after the check.
    const frameStart = mock2.frameLog.length;
    const replugRes = await mkbw.runReplugCheck();
    expect(replugRes.failed).toBe(false);
    expect(replugRes.stillDifferentCount).toBe(0);
    expect(replugRes.checkedCount).toBe(1);

    // Confirm no facts read ran during or after runReplugCheck (only 02 03 03 01 was sent).
    const frames = mock2.frameLog.slice(frameStart).map((e) => e.req);
    expect(frames.filter((f) => f[0] === 0x03 && f[1] === 0x05)).toHaveLength(0);
    expect(frames.filter((f) => f[0] === 0x04 && f[1] === 0x01)).toHaveLength(0);
    expect(frames.filter((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x03 && f[3] === 1)).toHaveLength(1);

    // Right after the check, before any facts read or batch end, profile 1 is counted and writable.
    expect(mock2.profileNamesSnapshot().has(1)).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.canWriteProfileName(1)).toBe(true);
    expect(mkbw.checkJobRow('profileName', [{ target: 'profileName:1', before: null }])).toBeNull();
  });

  it('N3 (kills N3): restore finally syncs profileNamesRead when restore reads an uncounted profile name with 0 write batches', async () => {
    setActivePinia(createPinia());
    const device = useDeviceStore();
    const mkbw = useMkbwStore();

    // Session 1: store baseline for profile 0 (includes name) and opt-in, then disconnect.
    const mock1 = createGenericMock('g60', { latencyMs: 0 });
    await device.adoptFromFirmware(mock1, true);
    const exported = await mkbw.takeOptInBackup();
    expect(exported.backup.name).toBeTruthy();
    expect(mkbw.enableWrites().ok).toBe(true);
    await device.disconnect({ flush: false });

    // Session 2: 02 03 03 00 times out at init (#1) and during auto-resume's facts read (#2), then echoes from #3 onward.
    const mock2 = createGenericMock('g60', { latencyMs: 0 });
    let p0Reads = 0;
    mock2.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 0) {
        p0Reads++;
        if (p0Reads <= 2) return null;
      }
      return undefined;
    });
    vi.useFakeTimers();
    try {
      await advanceUntilSettled(device.adoptFromFirmware(mock2, true), { stepMs: 50, maxSteps: 600 });
      await advanceUntilSettled(mkbw.waitForFactsRead(), { stepMs: 50, maxSteps: 600 });
    } finally {
      vi.useRealTimers();
    }
    expect(p0Reads).toBe(2);
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.factsReadDone).toBe(true);
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mock2.profileNamesSnapshot().has(0)).toBe(false);
    expect(mkbw.canWriteProfileName(0)).toBe(false);
    expect(mkbw.featureChecks.profileName.ok).toBe(false);
    expect(mkbw.getBaseline(0)?.name).toBe(exported.backup.name);

    // Restore baseline 0: Plan A reads 02 03 03 00 with echo, finds 0 diffs -> 0 write batches (onBatchEnd never runs),
    // and stays on profile 0 with profileFactsReady=true -> scheduleProfileWatcherWork does not run.
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(mock2.profileNamesSnapshot().has(0)).toBe(true);

    // Without another trigger, profile 0's name counts and is writable immediately after restore ends.
    expect(mkbw.canWriteProfileName(0)).toBe(true);
    expect(mkbw.featureChecks.profileName.ok).toBe(true);
    expect(mkbw.checkJobRow('profileName', [{ target: 'profileName:0', before: null }])).toBeNull();
    await device.renameProfile(0, 'AfterRestore');
    expect(device.profileNames[0]).toBe('AfterRestore');
    expect(await mock2.getProfileName(0)).toBe('AfterRestore');
  });

  it('N4 (kills N4): syncProfileNamesFromTransport calls syncGrant when active profile name is later read with echo', async () => {
    setActivePinia(createPinia());
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();

    // Active profile 0's name times out at init (#1) and during takeOptInBackup (#2), then echoes from #3 onward.
    const mock = createGenericMock('g60', { latencyMs: 0 });
    let p0Reads = 0;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 0) {
        p0Reads++;
        if (p0Reads <= 2) return null;
      }
      return undefined;
    });
    vi.useFakeTimers();
    try {
      await advanceUntilSettled(device.adoptFromFirmware(mock, true), { stepMs: 50, maxSteps: 600 });
      await advanceUntilSettled(mkbw.takeOptInBackup(), { stepMs: 50, maxSteps: 600 });
    } finally {
      vi.useRealTimers();
    }
    expect(p0Reads).toBe(2);

    const grantedSnapshots: string[][] = [];
    const origGrant = mock.grantGenericWrites.bind(mock);
    const grantSpy = vi.spyOn(mock, 'grantGenericWrites').mockImplementation((features) => {
      const list = Array.from(features);
      grantedSnapshots.push(list);
      return origGrant(list);
    });

    expect(mkbw.enableWrites().ok).toBe(true);
    expect(grantedSnapshots).toHaveLength(1);
    expect(grantedSnapshots[0]).not.toContain('profileName');
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.featureChecks.profileName.ok).toBe(false);
    expect(mkbw.canWriteProfileName(0)).toBe(false);

    // Clear spy, then read active profile 0's name during a batch so onBatchEnd calls syncProfileNamesFromTransport(t, true).
    grantSpy.mockClear();
    grantedSnapshots.length = 0;

    const rgbBefore = await mock.getRgbSleep();
    const rgbNext = rgbBefore === 15 ? 20 : 15;
    const ok = await sync.runGenericBatch([{
      key: 'test:laterActiveNameRead',
      kind: 'rgbSleep',
      atOnce: true,
      label: 'RGB sleep',
      targets: [{ target: 'rgbSleep', before: rgbBefore }],
      write: async (t) => { await t.setRgbSleep(rgbNext); },
      verify: async (t) => {
        await t.getProfileName(0);
        return (await t.getRgbSleep()) === rgbNext;
      },
    }]);
    expect(ok).toBe(true);

    // Transport grant must now include profileName without any other trigger.
    expect(grantSpy).toHaveBeenCalledTimes(1);
    expect(grantedSnapshots[0]).toContain('profileName');
    expect(mkbw.canWriteProfileName(0)).toBe(true);
    expect(mkbw.featureChecks.profileName.ok).toBe(true);

    // Renaming profile 0 immediately sends 02 03 04 00 + 02 03 03 00 and succeeds with no stop.
    const frameStart = mock.frameLog.length;
    await device.renameProfile(0, 'RenamedP0');
    const sent = mock.frameLog.slice(frameStart).map((e) => e.req);
    expect(sent.some((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x04 && f[3] === 0)).toBe(true);
    expect(sent.some((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x03 && f[3] === 0)).toBe(true);
    expect(device.profileNames[0]).toBe('RenamedP0');
    expect(await mock.getProfileName(0)).toBe('RenamedP0');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
  });
});
