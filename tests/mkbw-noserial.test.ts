// MKB-W step 2 Phase B — "No serial (WR5)" (DESIGN v6.12 §14.4.2, §16.3).
// Kills MWR5 (noserial journal stored/read across connections) and MWN-2 (noserial opt-in reused without fresh backup).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, MKBW_RULES_VERSION, SAVE_GROUP, createGenericMock } from '../src/protocol';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_BACKUP_PREFIX, MKBW_RECORD_PREFIX, appBuildVersion, perfRecordEqual, useMkbwStore,
} from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { createPiniaTracker } from './helpers/stopProfilePoll';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';

const pinias = createPiniaTracker();

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

beforeEach(() => { fastShortTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

beforeEach(() => {
  installLocks();
  clearToasts();
  pinias.freshPinia();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  await pinias.disconnectAll();
  vi.useRealTimers();
  removeLocks();
  clearToasts();
  vi.restoreAllMocks();
  localStorage.clear();
});

function storedBackupKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith(MKBW_BACKUP_PREFIX)) keys.push(k);
  }
  return keys;
}

describe('No serial (WR5) — DESIGN v6.12 §14.4.2 & §16.3', () => {
  it.each([
    ['all-00 serial', '000000000000000000000000'],
    ['all-FF serial', 'ffffffffffffffffffffffff'],
  ])('%s: A session-stops with stray entry and disconnects -> B (same page AND new page) gets no journal/baseline/opt-in from A, sees count notice, and inherits board stop + timeout counts (kills MWR5, MWN-2)', async (_label, serialHex) => {
    // Connect keyboard A (noserial) with timeoutOn to trigger a session stop with 1 stray entry
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { serial: serialHex, timeoutOn: '04 01' },
    });
    const mockA = device.transport as GenericMockTransport;

    expect(mkbw.activeNoSerial).toBe(true);
    expect(mkbw.activeKbKey).toBe('00f00001:noserial');

    await waitForAutoWrites(mkbw);
    expect(mkbw.getBaseline(0)).not.toBeNull();
    // WR5: noserial baselines NEVER written to localStorage
    expect(storedBackupKeys()).toHaveLength(0);

    // WR5: noserial opt-in NEVER written to localStorage
    const rawRecDuringA = localStorage.getItem(`${MKBW_RECORD_PREFIX}00f00001:noserial`);
    if (rawRecDuringA) {
      expect(JSON.parse(rawRecDuringA).optIn).toBeNull();
    }

    // Write on A -> timeout -> session stop with 1 stray entry
    const perf0A = await mockA.getPerformance({ row: 1, col: 0 });
    vi.useFakeTimers();
    try {
      sync.enqueue({
        key: 'perf:0:0',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        label: 'Travel Esc',
        targets: [{ target: 'perf:1,0', before: perf0A }],
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0A, normalPress: 1.5, normalRelease: 1.5 }); },
        verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...perf0A, normalPress: 1.5, normalRelease: 1.5 }),
      });
      await advanceUntilSettled(sync.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }

    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('stray');
    // WR5: noserial journal NEVER persisted to localStorage!
    const storedDuringA = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}00f00001:noserial`)!);
    expect(storedDuringA.journal).toEqual([]);
    expect(storedDuringA.baselines).toEqual({});
    expect(storedDuringA.optIn).toBeNull();

    // Disconnect A -> ONLY the per-connection count (1) is stored in noserialUnchecked (DESIGN v6.20 §14.4.2 S2F-R2)
    await device.disconnect({ flush: false });
    const storedAfterA = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}00f00001:noserial`)!);
    expect(storedAfterA.journal).toEqual([]);
    expect(storedAfterA.baselines).toEqual({});
    expect(storedAfterA.optIn).toBeNull();
    expect(Object.values(storedAfterA.noserialUnchecked)).toEqual([1]);

    // Keyboard B (another noserial g60) connects in the SAME Pinia page!
    // Hold B's initial auto-read so we inspect the pre-read state before B takes its own in-memory baseline.
    const mockB1 = createGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
    let releaseB1!: () => void;
    const gateB1 = new Promise<void>((r) => { releaseB1 = r; });
    const origLayoutB1 = mockB1.getLayoutStyle.bind(mockB1);
    let b1LayoutCalls = 0;
    vi.spyOn(mockB1, 'getLayoutStyle').mockImplementation(async (row) => {
      if (++b1LayoutCalls === 7) await gateB1;
      return origLayoutB1(row);
    });
    const framesBeforeB1 = mockB1.frameLog.length;
    await device.adoptFromFirmware(mockB1, true);

    expect(mkbw.journal).toHaveLength(0); // Kills MWR5
    expect(mkbw.getBaseline(0)).toBeNull();
    expect(mkbw.writesActive).toBe(false); // Kills MWN-2
    // Count notice shows unchecked count from A
    expect(mkbw.noserialUncheckedCount).toBe(1);
    expect(mkbw.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 1 }));
    // No restore frames sent to B
    expect(mockB1.frameLog.slice(framesBeforeB1).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);
    releaseB1();
    await waitForAutoWrites(mkbw);
    expect(mkbw.getBaseline(0)).not.toBeNull();
    expect(storedBackupKeys()).toHaveLength(0);

    // Keyboard B connects in a NEW Pinia page!
    await device.disconnect({ flush: false });
    pinias.freshPinia();
    const dNew = useDeviceStore();
    const syncNew = useSyncStore();
    const mNew = useMkbwStore();
    await dNew.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex, mismatchOn: '04 02' } });
    const mockB2 = dNew.transport as GenericMockTransport;

    expect(mNew.journal).toHaveLength(0);
    expect(mNew.getBaseline(0)).toBeNull();
    expect(mNew.writesActive).toBe(false);
    expect(mNew.noserialUncheckedCount).toBe(1);
    expect(mNew.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 1 }));
    // Timeout count from A IS shared on B (stricter, never looser)
    expect(mNew.timeouts.perf?.count).toBe(1);

    // Dismissing clears the count notice
    mNew.dismissNoserialNotice(mNew.noserialUncheckedShown);
    expect(mNew.noserialUncheckedCount).toBe(0);
    expect(mNew.noserialUncheckedNotice).toBeNull();

    // Auto-on baseline + enable on B, then trigger a BOARD STOP on B
    await waitForAutoWrites(mNew);
    const perfB = await mockB2.getPerformance({ row: 1, col: 0 });
    syncNew.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel Esc',
      targets: [{ target: 'perf:1,0', before: perfB }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perfB, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...perfB, normalPress: 1.5, normalRelease: 1.5 }),
    });
    await expect(syncNew.flush()).rejects.toThrow();
    expect(mNew.boardStop).not.toBeNull();

    // Another noserial keyboard C connects in a new page -> board stop from B HOLDS on C!
    pinias.freshPinia();
    const dC = useDeviceStore();
    const mC = useMkbwStore();
    await dC.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
    expect(mC.boardStop).not.toBeNull();
    expect(mC.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);
    expect(mC.writesActive).toBe(false);
  });

  it('contrast: readable serial persists opt-in, baselines, and journal across new Pinia page', async () => {
    const d1 = useDeviceStore();
    const m1 = useMkbwStore();
    await d1.connectGenericMock('g60', { latencyMs: 0 });
    expect(m1.activeNoSerial).toBe(false);
    await waitForAutoWrites(m1);
    expect(storedBackupKeys().length).toBeGreaterThan(0);

    // New Pinia page -> baseline persists AND writes auto-resume after facts read!
    await d1.disconnect({ flush: false });
    pinias.freshPinia();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0 });
    expect(m2.writesActive).toBe(false);
    await m2.waitForFactsRead();
    expect(m2.getBaseline(0)).not.toBeNull();
    expect(m2.writesActive).toBe(true);
  });

  it('WR5 direct localStorage isolation (kills persistRecord noserial journal & optIn mutants): pre-seeded optIn/journal/baselines are never reused or kept when persistRecord runs during a noserial session with opt-in + journal entry', async () => {
    const storageKey = `${MKBW_RECORD_PREFIX}00f00001:noserial`;
    const serialHex = '000000000000000000000000';

    // Pre-seed localStorage with a valid v:1 record containing optIn, journal, and baselines on the noserial key
    // (kills `optIn: stored.optIn ?? null` in mutateStoredRecord!).
    localStorage.setItem(storageKey, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: appBuildVersion() },
      stop: null,
      journal: [{
        id: 'c-seed:99',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: {} }],
        state: 'stray',
      }],
      baselines: { 0: 'fake-backup-id' },
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    }));

    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { serial: serialHex, timeoutOn: '04 01' },
    });
    const mock = device.transport as GenericMockTransport;

    // On connect, none of the pre-seeded optIn / journal / baselines are trusted
    expect(mkbw.activeNoSerial).toBe(true);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.journal).toEqual([]);
    expect(mkbw.getBaseline(0)).toBeNull();

    // Auto-on for this connection and produce a live journal entry + timeout persistRecord()
    await waitForAutoWrites(mkbw);
    const perf0 = await mock.getPerformance({ row: 1, col: 0 });

    vi.useFakeTimers();
    try {
      sync.enqueue({
        key: 'perf:0:0',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        label: 'Travel Esc',
        targets: [{ target: 'perf:1,0', before: perf0 }],
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
        verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...perf0, normalPress: 1.5, normalRelease: 1.5 }),
      });
      await advanceUntilSettled(sync.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }

    // Live connection has 1 stray entry in memory, but localStorage MUST have optIn: null, journal: [], baselines: {}!
    expect(mkbw.journal).toHaveLength(1);
    const storedLive = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedLive.optIn).toBeNull();
    expect(storedLive.journal).toEqual([]);
    expect(storedLive.baselines).toEqual({});
    expect(storedLive.rulesVersion).toBe(0);

    // After disconnect, localStorage still has NO optIn, NO journal, NO baselines (only noserialUnchecked: { [conn]: 1 } + timeouts)
    await device.disconnect({ flush: false });
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.optIn).toBeNull();
    expect(storedAfter.journal).toEqual([]);
    expect(storedAfter.baselines).toEqual({});
    expect(Object.values(storedAfter.noserialUnchecked)).toEqual([1]);

    // Fresh Pinia ("new page") sees no opt-in and no journal
    pinias.freshPinia();
    const dFresh = useDeviceStore();
    const mFresh = useMkbwStore();
    await dFresh.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
    expect(mFresh.writesActive).toBe(false);
    expect(mFresh.journal).toEqual([]);
    expect(mFresh.getBaseline(0)).toBeNull();
    expect(mFresh.noserialUncheckedCount).toBe(1);
    await mFresh.waitForFactsRead();
  });

  it('S2PB-6 P3 (kills MWR5-2, MWR5-3): noserialOpen[conn] is saved before first frame and folded into noserialUnchecked on page reload without disconnect; clean batch leaves noserialOpen empty', async () => {
    const storageKey = `${MKBW_RECORD_PREFIX}00f00001:noserial`;
    const serialHex = '000000000000000000000000';

    // 1. Stray write on noserial -> noserialOpen saved to localStorage BEFORE toast; page reload (no disconnect!) folds it into noserialUnchecked!
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex, timeoutOn: '04 01' } });
    const mockA = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);
    const p = await mockA.getPerformance({ row: 1, col: 0 });
    const next = { ...p, normalPress: 1.5, normalRelease: 1.5 };

    vi.useFakeTimers();
    try {
      sync.enqueue({
        key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Travel Esc',
        targets: [{ target: 'perf:1,0', before: p }],
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, next); },
        verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next),
      });
      await advanceUntilSettled(sync.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }

    // Asserted directly on localStorage BEFORE reload/disconnect (kills MWR5-2)!
    const storedBeforeReload = JSON.parse(localStorage.getItem(storageKey)!);
    expect(Object.values(storedBeforeReload.noserialOpen)).toEqual([1]);
    expect(storedBeforeReload.journal).toEqual([]);
    expect(storedBeforeReload.optIn).toBeNull();
    expect(storedBeforeReload.baselines).toEqual({});

    // Simulate page reload WITHOUT disconnect (reviewer probe P3: RAM still holds 1.5 mm!)
    const again = mockA.reconnect({ quirks: { serial: serialHex } });
    pinias.freshPinia();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(again, true);

    // At connection start, noserialOpen was folded into noserialUnchecked and cleared (kills MWR5-3)!
    expect(m2.noserialUncheckedCount).toBe(1);
    expect(m2.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 1 }));
    expect(m2.journal).toEqual([]);
    const storedAfterReload = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterReload.noserialOpen).toEqual({});
    expect(Object.values(storedAfterReload.noserialUnchecked)).toEqual([1]);

    // 2. Clean batch on noserial removes its noserialOpen entry cleanly
    m2.dismissNoserialNotice(m2.noserialUncheckedShown);
    await waitForAutoWrites(m2);
    expect((await again.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
    const s2 = useSyncStore();
    const p2 = await again.getPerformance({ row: 1, col: 0 });
    const next2 = { ...p2, normalPress: 1.4, normalRelease: 1.4 };
    s2.enqueue({
      key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Travel Clean',
      targets: [{ target: 'perf:1,0', before: p2 }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, next2); },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next2),
    });
    await s2.flush();
    const storedAfterClean = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterClean.noserialOpen).toEqual({});
    expect(storedAfterClean.noserialUnchecked).toEqual({});

    // 3. S2PB-4 on noserial: setItem throwing when saving noserialOpen before first frame sends 0 write frames and sets storage session stop
    const realSet = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) throw new DOMException('quota', 'QuotaExceededError');
      return realSet.call(this, k, v);
    });
    const f0 = again.frameLog.length;
    s2.enqueue({
      key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Travel Blocked',
      targets: [{ target: 'perf:1,0', before: next2 }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...next2, normalPress: 1.6, normalRelease: 1.6 }); },
      verify: async () => true,
    });
    await expect(s2.flush()).rejects.toThrow(tr('mkbw.storage.journalStartFailed', { what: 'Travel Blocked' }));
    spy.mockRestore();
    expect(again.frameLog.slice(f0).filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);
    expect(m2.sessionStop?.kind).toBe('storage');
    expect(m2.journal).toEqual([]);
  });

  describe('DESIGN v6.18 T5 (kills MW9-39, MW9-40): syncGrant flushes dirty pageMap via D2 BEFORE granting', () => {
    const serialHex = '00'.repeat(12);
    const storageKey = `${MKBW_RECORD_PREFIX}00f00001:noserial`;
    const seedUnchecked = () => {
      localStorage.setItem(storageKey, JSON.stringify({
        v: 1,
        rulesVersion: 0,
        optIn: null,
        stop: null,
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: { 'c-seed': 1 },
        noserialOpen: {},
      }));
    };

    it('auto-on & retryFactsRead: dirty map refuses with F13 while storage throws (MW9-39), then saves {} first and grants (MW9-40)', async () => {
      seedUnchecked();
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      let releaseRead!: () => void;
      const readGate = new Promise<void>((r) => { releaseRead = r; });
      const origLayout = mock.getLayoutStyle.bind(mock);
      let layoutCalls = 0;
      const layoutSpy = vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
        if (++layoutCalls === 7) await readGate;
        return origLayout(row);
      });
      await d.adoptFromFirmware(mock, true);
      expect(m.noserialUncheckedCount).toBe(1);

      const origSetItem = Storage.prototype.setItem;
      let blockRecordSave = true;
      const events: string[] = [];
      const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) {
          if (blockRecordSave) throw new DOMException('quota on record', 'QuotaExceededError');
          try {
            const parsed = JSON.parse(v);
            const sum = Object.values(parsed.noserialUnchecked as Record<string, number>).reduce((a, b) => a + b, 0);
            events.push(`save:noserialUnchecked=${sum}`);
          } catch {
            // ignore
          }
        }
        return origSetItem.call(this, k, v);
      });
      const grantSpy = vi.spyOn(mock, 'grantGenericWrites').mockImplementation(function (this: GenericMockTransport, kinds) {
        events.push('grant');
        return GenericMockTransport.prototype.grantGenericWrites.call(this, kinds);
      });

      try {
        m.dismissNoserialNotice(m.noserialUncheckedShown);
        expect(m.boardStop).toBeNull();
        expect(m.sessionStop).toBeNull();
        expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toEqual({ 'c-seed': 1 });

        // Storage still failing -> auto-on MUST refuse with F13 text, NO grant, 0 write frames (kills MW9-39)!
        const f0 = mock.frameLog.length;
        releaseRead();
        await m.waitForFactsRead();
        expect(m.refusalReason('perf')).toBe(tr('mkbw.storage.stopSaveFailed'));
        expect(await m.retryFactsRead()).toBe(false);
        expect(m.enableError).toBe(tr('mkbw.storage.stopSaveFailed'));
        expect(m.writesActive).toBe(false);
        expect(mock.hasGenericGrant).toBe(false);
        expect(mock.frameLog.slice(f0).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);

        const p0 = await mock.getPerformance({ row: 1, col: 0 });
        const f1 = mock.frameLog.length;
        s.enqueue({
          key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Travel',
          targets: [{ target: 'perf:1,0', before: p0 }],
          write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: 1.5, normalRelease: 1.5 }); },
          verify: async () => true,
        });
        await expect(s.flush()).rejects.toThrow();
        expect(mock.frameLog.slice(f1).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);

        // Storage working again -> "Đọc lại" (retryFactsRead) saves noserialUnchecked={} FIRST, THEN grants (kills MW9-40)!
        events.length = 0;
        blockRecordSave = false;
        expect(await m.retryFactsRead()).toBe(true);
        expect(m.enableError).toBeNull();
        expect(m.writesActive).toBe(true);
        expect(mock.hasGenericGrant).toBe(true);
        expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toEqual({});
        expect(events).toEqual(['save:noserialUnchecked=0', 'grant']);
      } finally {
        releaseRead();
        layoutSpy.mockRestore();
        setSpy.mockRestore();
        grantSpy.mockRestore();
      }
    });

    it('mid-connection profile change + §14.13 item 4 F13 text, then facts read ending saves {} first and restores grant', async () => {
      seedUnchecked();
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      const mock = d.transport as GenericMockTransport;
      await waitForAutoWrites(m);
      expect(mock.hasGenericGrant).toBe(true);

      const origSetItem = Storage.prototype.setItem;
      let blockRecordSave = true;
      const events: string[] = [];
      const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) {
          if (blockRecordSave) throw new DOMException('quota on record', 'QuotaExceededError');
          try {
            const parsed = JSON.parse(v);
            const sum = Object.values(parsed.noserialUnchecked as Record<string, number>).reduce((a, b) => a + b, 0);
            events.push(`save:noserialUnchecked=${sum}`);
          } catch {
            // ignore
          }
        }
        return origSetItem.call(this, k, v);
      });
      const grantSpy = vi.spyOn(mock, 'grantGenericWrites').mockImplementation(function (this: GenericMockTransport, kinds) {
        events.push('grant');
        return GenericMockTransport.prototype.grantGenericWrites.call(this, kinds);
      });

      let releaseFacts!: () => void;
      const factsGate = new Promise<void>((resolve) => { releaseFacts = resolve; });
      const origGetLayoutStyle = mock.getLayoutStyle.bind(mock);
      const layoutSpy = vi.spyOn(mock, 'getLayoutStyle').mockImplementationOnce(async (row) => {
        await factsGate;
        return origGetLayoutStyle(row);
      });

      try {
        // Dismiss notice while record save throws -> map dirty, NO stop, grant STILL held!
        m.dismissNoserialNotice(m.noserialUncheckedShown);
        expect(m.boardStop).toBeNull();
        expect(m.sessionStop).toBeNull();
        expect(mock.hasGenericGrant).toBe(true);
        expect(m.writesEnabled).toBe(true);
        expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toEqual({ 'c-seed': 1 });

        // Profile change runs syncGrant synchronously while save throws again -> grant ends, writesEnabled stays true, card shows F13!
        mock.setHardwareProfile(1);
        d.activeProfile = 1;
        expect(mock.hasGenericGrant).toBe(false);
        expect(m.writesEnabled).toBe(true);
        expect(m.writesActive).toBe(false);
        expect(m.enableError).toBe(tr('mkbw.storage.stopSaveFailed'));

        // Refused global RGB sleep edit (where items 1–3 and 5–7 all pass!) MUST give item 4's F13 text, NEVER item 8's!
        const rgbBefore = await mock.getRgbSleep();
        for (const loc of ['vi', 'en'] as const) {
          setLocale(loc);
          clearToasts();
          const expectedF13 = loc === 'vi'
            ? 'Không lưu được trạng thái ghi của bàn phím vào trình duyệt; hãy giữ trang này mở cho tới khi khôi phục xong.'
            : 'The keyboard\'s write state could not be saved in the browser; keep this page open until you have recovered.';
          const f0 = mock.frameLog.length;
          s.enqueue({
            key: 'settings:rgbSleep', kind: 'rgbSleep', atOnce: true, label: 'RGB sleep',
            targets: [{ target: 'rgbSleep', before: rgbBefore }],
            write: async (t) => { await t.setRgbSleep(15); },
            verify: async (t) => (await t.getRgbSleep()) === 15,
          });
          await expect(s.flush()).rejects.toThrow(expectedF13);
          expect(m.refusalReason('rgbSleep')).toBe(expectedF13);
          expect(useToast().items.value.at(-1)?.text).toContain(expectedF13);
          expect(useToast().items.value.at(-1)?.text).not.toContain(tr('mkbw.refusal.blocked'));
          expect(mock.frameLog.slice(f0).some((e) => e.req[0] === 0x02 && e.req[1] === 0x0d && e.req[2] === 0x00)).toBe(false);
        }
        setLocale('vi');

        // Storage working again -> let profile 1's facts read finish -> localStorage gets noserialUnchecked=0 FIRST, THEN grant!
        events.length = 0;
        blockRecordSave = false;
        releaseFacts();
        await m.waitForFactsRead();

        expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toEqual({});
        expect(mock.hasGenericGrant).toBe(true);
        expect(m.writesActive).toBe(true);
        expect(m.enableError).toBeNull();
        expect(events).toEqual(['save:noserialUnchecked=0', 'grant']);
      } finally {
        releaseFacts();
        layoutSpy.mockRestore();
        setSpy.mockRestore();
        grantSpy.mockRestore();
        setLocale('vi');
        await m.waitForFactsRead();
      }
    });
  });

  describe('S2F-R2 (WR5 v6.20, kills MWR5-4..MWR5-8)', () => {
    const serialHex = '00'.repeat(12);
    const storageKey = `${MKBW_RECORD_PREFIX}00f00001:noserial`;
    const baseRecord = (over: Record<string, unknown>) => JSON.stringify({
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
      ...over,
    });
    const sumMap = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);

    it('Reviewer Probe 1 (kills MWR5-4): A finalize throws with 1 open value -> B finalizes 3 -> A reconnects -> stored sum is 4', async () => {
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex, timeoutOn: '04 01' } });
      const mockA = d.transport as GenericMockTransport;
      await waitForAutoWrites(m);
      const p0 = await mockA.getPerformance({ row: 1, col: 0 });

      vi.useFakeTimers();
      try {
        s.enqueue({
          key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Travel A',
          targets: [{ target: 'perf:1,0', before: p0 }],
          write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: 1.5, normalRelease: 1.5 }); },
          verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...p0, normalPress: 1.5, normalRelease: 1.5 }),
        });
        await advanceUntilSettled(s.flush().catch((e) => e));
      } finally {
        vi.useRealTimers();
      }
      expect(m.journal).toHaveLength(1);

      // Block record saves during A's disconnect so A's finalize throws with 1 open value
      const origSetItem = Storage.prototype.setItem;
      const failSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) throw new DOMException('quota', 'QuotaExceededError');
        return origSetItem.call(this, k, v);
      });
      await d.disconnect({ flush: false });
      failSave.mockRestore();

      // Page B finalizes 3 under its own connection id 'conn-B'
      localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { 'conn-B': 3 }, noserialOpen: {} }));

      // Page A reconnects (SAME Pinia page!) with storage working -> replays finalize(connA, 1) on top of { 'conn-B': 3 }!
      const nextMock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      await d.adoptFromFirmware(nextMock, true);
      const stored = JSON.parse(localStorage.getItem(storageKey)!);
      expect(stored.noserialUnchecked['conn-B']).toBe(3);
      expect(Object.keys(stored.noserialUnchecked)).toHaveLength(2);
      expect(sumMap(stored.noserialUnchecked)).toBe(4);
      expect(m.noserialUncheckedCount).toBe(4);
      expect(m.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 4 }));
    });

    it('Reviewer Probe 2 (kills MWR5-5): stored { x: 2 }, dismiss save throws, B finalizes { y: 2 } -> A reconnects -> { y: 2 }', async () => {
      localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { x: 2 } }));
      const d = useDeviceStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      const shownA = m.noserialUncheckedShown;
      expect(shownA).toEqual({ x: 2 });
      expect(m.noserialUncheckedCount).toBe(2);

      const origSetItem = Storage.prototype.setItem;
      const failSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) throw new DOMException('quota', 'QuotaExceededError');
        return origSetItem.call(this, k, v);
      });
      m.dismissNoserialNotice(shownA);
      failSave.mockRestore();

      // B finalizes { y: 2 } into localStorage (alongside existing x: 2)
      localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { x: 2, y: 2 } }));

      // A reconnects with storage working -> replays dismiss({ x: 2 }) removing x only, keeping y: 2!
      const nextMock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      await d.adoptFromFirmware(nextMock, true);
      const stored = JSON.parse(localStorage.getItem(storageKey)!);
      expect(stored.noserialUnchecked).toEqual({ y: 2 });
      expect(m.noserialUncheckedCount).toBe(2);
      expect(m.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 2 }));
    });

    it('Reviewer Probe 3 (kills MWR5-6): A fold throws on open[c]=1, c saves open[c]=4 -> A next save stores unchecked[c]=4', async () => {
      localStorage.setItem(storageKey, baseRecord({ noserialOpen: { c: 1 } }));
      const d = useDeviceStore();
      const m = useMkbwStore();
      const origSetItem = Storage.prototype.setItem;
      const failSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) throw new DOMException('quota', 'QuotaExceededError');
        return origSetItem.call(this, k, v);
      });
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      expect(m.noserialUncheckedCount).toBe(1);
      await m.waitForFactsRead();
      failSave.mockRestore();

      // c's page updates noserialOpen[c] to 4 and closes without finalize
      localStorage.setItem(storageKey, baseRecord({ noserialOpen: { c: 4 } }));

      // A's next save (retryFactsRead flushes dirty pageMap via D2) replays fold({ c: 1 }) against stored open[c] = 4!
      expect(await m.retryFactsRead()).toBe(true);
      const stored = JSON.parse(localStorage.getItem(storageKey)!);
      expect(stored.noserialUnchecked).toEqual({ c: 4 });
      expect(stored.noserialOpen).toEqual({});
      expect(m.noserialUncheckedCount).toBe(4);
    });

    it('Double fold of same connection id (2, then 3) -> 3, not 5 (kills MWR5-7)', async () => {
      localStorage.setItem(storageKey, baseRecord({ noserialOpen: { c: 2 } }));
      const d1 = useDeviceStore();
      const m1 = useMkbwStore();
      await d1.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toEqual({ c: 2 });
      expect(m1.noserialUncheckedCount).toBe(2);

      // c is still running and saves noserialOpen[c] = 3 while unchecked[c] is already 2
      localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { c: 2 }, noserialOpen: { c: 3 } }));
      const mNext = createGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      await d1.adoptFromFirmware(mNext, true);
      const stored = JSON.parse(localStorage.getItem(storageKey)!);
      expect(stored.noserialUnchecked).toEqual({ c: 3 });
      expect(stored.noserialOpen).toEqual({});
      expect(m1.noserialUncheckedCount).toBe(3);
    });

    it('Shown 2 for c that grew to 3 survives dismiss — immediate and replayed (kills MWR5-8)', async () => {
      // (a) Immediate dismiss
      localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { c: 2 } }));
      const d = useDeviceStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      const shownImmediate = m.noserialUncheckedShown;
      expect(shownImmediate).toEqual({ c: 2 });
      expect(m.noserialUncheckedCount).toBe(2);

      // Value for c grows from 2 to 3 in storage before dismiss (caller passes the map it rendered: { c: 2 })
      localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { c: 3 } }));
      m.dismissNoserialNotice(shownImmediate);
      expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toEqual({ c: 3 });
      expect(m.noserialUncheckedShown).toEqual({ c: 3 });
      expect(m.noserialUncheckedCount).toBe(3);
      expect(m.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 3 }));

      // (b) Replayed failed-save dismiss
      pinias.freshPinia();
      localStorage.clear();
      localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { c: 2 } }));
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      const shownReplayed = m2.noserialUncheckedShown;
      expect(shownReplayed).toEqual({ c: 2 });
      expect(m2.noserialUncheckedCount).toBe(2);

      const origSetItem = Storage.prototype.setItem;
      const failSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) throw new DOMException('quota', 'QuotaExceededError');
        return origSetItem.call(this, k, v);
      });
      m2.dismissNoserialNotice(shownReplayed);
      failSave.mockRestore();

      localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { c: 3 } }));
      const nextMock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      await d2.adoptFromFirmware(nextMock, true);
      expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toEqual({ c: 3 });
      expect(m2.noserialUncheckedCount).toBe(3);
    });

    it('Connection ending with 0 open entries removes the noserialUnchecked key another page folded', async () => {
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      const mockA = d.transport as GenericMockTransport;
      await waitForAutoWrites(m);
      const p0 = await mockA.getPerformance({ row: 1, col: 0 });
      const next0 = { ...p0, normalPress: 1.5, normalRelease: 1.5 };
      let foldedConnId = '';

      s.enqueue({
        key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Travel Clean',
        targets: [{ target: 'perf:1,0', before: p0 }],
        write: async (t) => {
          // Simulate another page folding this live connection's noserialOpen[connId] while the batch runs!
          const cur = JSON.parse(localStorage.getItem(storageKey)!);
          const ids = Object.keys(cur.noserialOpen);
          expect(ids).toHaveLength(1);
          foldedConnId = ids[0];
          cur.noserialUnchecked[foldedConnId] = cur.noserialOpen[foldedConnId];
          delete cur.noserialOpen[foldedConnId];
          localStorage.setItem(storageKey, JSON.stringify(cur));
          await t.setPerformance({ row: 1, col: 0 }, next0);
        },
        verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next0),
      });
      await s.flush();
      expect(foldedConnId).not.toBe('');
      // Folded key is still present before disconnect
      expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked[foldedConnId]).toBe(1);

      // Disconnect with 0 open entries -> finalize deletes noserialUnchecked[foldedConnId]!
      await d.disconnect({ flush: false });
      const afterDisconnect = JSON.parse(localStorage.getItem(storageKey)!);
      expect(afterDisconnect.noserialUnchecked).toEqual({});
      expect(afterDisconnect.noserialOpen).toEqual({});
    });

    it('Stored record with a number in noserialUnchecked fails E7 and stays byte-equal', async () => {
      for (const numVal of [0, 2]) {
        pinias.freshPinia();
        localStorage.clear();
        const raw = baseRecord({ noserialUnchecked: numVal });
        localStorage.setItem(storageKey, raw);
        const d = useDeviceStore();
        const m = useMkbwStore();
        await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
        const e7 = m.globalChecks.find((c) => c.id === 'E7')!;
        expect(e7.ok, `num=${numVal}`).toBe(false);
        expect(m.unreadableRecord?.kind).toBe('corrupt');
        expect(m.unreadableRecord?.why).toBe('bad-noserialUnchecked');
        expect(localStorage.getItem(storageKey)).toBe(raw);
      }
    });
  });

  it('Reviewer T9 (kills S24, S2F-R2 schema): noserial with writes on, failed dismiss save + failed profile-change facts read -> retryFactsRead while storage throws keeps writesEnabled=true & gives item 4 F13 text; with storage back saves {} first then grants', async () => {
    const serialHex = '00'.repeat(12);
    const storageKey = `${MKBW_RECORD_PREFIX}00f00001:noserial`;
    localStorage.setItem(storageKey, JSON.stringify({
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: { 'c-seed': 1 },
      noserialOpen: {},
    }));

    const d = useDeviceStore();
    const s = useSyncStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
    const mock = d.transport as GenericMockTransport;
    await waitForAutoWrites(m);
    expect(mock.hasGenericGrant).toBe(true);
    expect(m.writesEnabled).toBe(true);
    // F-G-6 item 3: capture profile 1's memory baseline first so step 2's failed case-3 read retains C3-R1 (writesEnabled = true).
    mock.setHardwareProfile(1);
    d.activeProfile = 1;
    await Promise.resolve();
    await m.waitForFactsRead();
    expect(m.hasBaseline(1)).toBe(true);
    mock.setHardwareProfile(0);
    d.activeProfile = 0;
    await Promise.resolve();
    await m.waitForFactsRead();

    const origSetItem = Storage.prototype.setItem;
    let blockRecordSave = true;
    const events: string[] = [];
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey) {
        if (blockRecordSave) throw new DOMException('quota on record', 'QuotaExceededError');
        const parsed = JSON.parse(v);
        const sum = Object.values(parsed.noserialUnchecked as Record<string, number>).reduce((a, b) => a + b, 0);
        events.push(`save:noserialUnchecked=${sum}`);
      }
      return origSetItem.call(this, k, v);
    });
    const grantSpy = vi.spyOn(mock, 'grantGenericWrites').mockImplementation(function (this: GenericMockTransport, kinds) {
      events.push('grant');
      return GenericMockTransport.prototype.grantGenericWrites.call(this, kinds);
    });

    try {
      // 1. Dismiss notice while save throws -> dirty map, no stop, grant still held
      m.dismissNoserialNotice(m.noserialUncheckedShown);
      expect(m.boardStop).toBeNull();
      expect(m.sessionStop).toBeNull();
      expect(mock.hasGenericGrant).toBe(true);
      expect(m.writesEnabled).toBe(true);

      // 2. Make next profile-change facts read fail (timeout on 04 01 for 1,1) so "Đọc lại" (factsReadError) shows
      mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 1 ? null : undefined));
      vi.useFakeTimers();
      try {
        mock.setHardwareProfile(1);
        d.activeProfile = 1;
        await advanceUntilSettled(m.waitForFactsRead());
      } finally {
        vi.useRealTimers();
      }
      mock.setReplyOverride(undefined);
      expect(m.factsReadError).not.toBeNull();
      expect(mock.hasGenericGrant).toBe(false);
      expect(m.writesEnabled).toBe(true);

      // 3. "Đọc lại" (retryFactsRead) with storage STILL throwing -> refuses early before facts read (DESIGN v6.49 D-1),
      //    writesEnabled STAYS true (kills S24!), no grant, and a refused edit gives item 4's F13 text!
      expect(await m.retryFactsRead()).toBe(false);
      expect(m.writesEnabled).toBe(true); // Kills S24!
      expect(mock.hasGenericGrant).toBe(false);
      expect(m.enableError).toBe(tr('mkbw.storage.stopSaveFailed'));

      const rgb0 = await mock.getRgbSleep();
      const expectedF13 = tr('mkbw.storage.stopSaveFailed');
      const notReadText = tr('mkbw.feat.notRead');
      clearToasts();
      const f0 = mock.frameLog.length;
      s.enqueue({
        key: 'settings:rgbSleep', kind: 'rgbSleep', atOnce: true, label: 'RGB sleep',
        targets: [{ target: 'rgbSleep', before: rgb0 }],
        write: async (t) => { await t.setRgbSleep(15); },
        verify: async (t) => (await t.getRgbSleep()) === 15,
      });
      await expect(s.flush()).rejects.toThrow(expectedF13);
      expect(m.refusalReason('rgbSleep')).toBe(expectedF13);
      expect(m.refusalReason('rgbSleep')).not.toBe(notReadText);
      expect(useToast().items.value.at(-1)?.text).toContain(expectedF13);
      expect(mock.frameLog.slice(f0).some((e) => e.req[0] === 0x02 && e.req[1] === 0x0d && e.req[2] === 0x00)).toBe(false);

      // 4. With storage back, "Đọc lại" (retryFactsRead) saves noserialUnchecked: {} FIRST, THEN grants!
      events.length = 0;
      blockRecordSave = false;
      expect(await m.retryFactsRead()).toBe(true);
      expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toEqual({});
      expect(mock.hasGenericGrant).toBe(true);
      expect(m.writesActive).toBe(true);
      expect(m.enableError).toBeNull();
      expect(events).toEqual(['save:noserialUnchecked=0', 'grant']);
    } finally {
      mock.setReplyOverride(undefined);
      setSpy.mockRestore();
      grantSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('Reviewer G3 (S2F-R2 noserial map: R45, R48, R50, R52)', () => {
  const serialHex = '00'.repeat(12);
  const storageKey = `${MKBW_RECORD_PREFIX}00f00001:noserial`;
  const baseRecord = (over: Record<string, unknown>) => JSON.stringify({
    v: 1,
    rulesVersion: 0,
    optIn: null,
    stop: null,
    journal: [],
    baselines: {},
    timeouts: {},
    noserialUnchecked: {},
    noserialOpen: {},
    ...over,
  });

  it('R45: replayed fold skips an id no longer stored in noserialOpen', async () => {
    localStorage.setItem(storageKey, baseRecord({ noserialOpen: { c: 1 } }));
    const d = useDeviceStore();
    const m = useMkbwStore();
    const origSetItem = Storage.prototype.setItem;
    const failSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey) throw new DOMException('quota', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });
    try {
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      expect(m.noserialUncheckedCount).toBe(1);
      await m.waitForFactsRead();
    } finally {
      failSave.mockRestore();
    }

    // Another page removes open.c and unchecked.c (c finalized 0)
    localStorage.setItem(storageKey, baseRecord({ noserialOpen: {}, noserialUnchecked: {} }));

    // A reconnects in the same page with storage working -> replayed fold skips c
    const nextMock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
    await d.adoptFromFirmware(nextMock, true);
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    expect(stored.noserialUnchecked).toEqual({});
    expect(stored.noserialOpen).toEqual({});
    expect(m.noserialUncheckedCount).toBe(0);
    expect(m.noserialUncheckedNotice).toBeNull();
  });

  it('R48: stored count of 0 in noserialUnchecked fails E7 with bad-noserialUnchecked-entry and stays byte-equal', async () => {
    const raw = baseRecord({ noserialUnchecked: { c: 0 } });
    localStorage.setItem(storageKey, raw);
    const d = useDeviceStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });

    const e7 = m.globalChecks.find((c) => c.id === 'E7')!;
    expect(e7.ok).toBe(false);
    expect(m.unreadableRecord?.kind).toBe('corrupt');
    expect(m.unreadableRecord?.why).toBe('bad-noserialUnchecked-entry');
    expect(localStorage.getItem(storageKey)).toBe(raw);
  });

  it('R50: with storage unreadable (getItem throws ioError), view still replays pending fold', async () => {
    localStorage.setItem(storageKey, baseRecord({ noserialOpen: { c: 1 } }));
    const d = useDeviceStore();
    const m = useMkbwStore();
    const origSetItem = Storage.prototype.setItem;
    const failSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey) throw new DOMException('quota', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });
    try {
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      expect(m.noserialUncheckedCount).toBe(1);
      await m.waitForFactsRead();
    } finally {
      failSave.mockRestore();
    }

    const failRead = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    try {
      m.refresh();
      expect(m.noserialUncheckedCount).toBe(1);
      expect(m.noserialUncheckedShown).toEqual({ c: 1 });
      expect(m.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 1 }));
    } finally {
      failRead.mockRestore();
    }
  });

  it('R52: dismissNoserialNotice removes only the ids in the map passed', async () => {
    localStorage.setItem(storageKey, baseRecord({ noserialUnchecked: { a: 2, b: 3 } }));
    const d = useDeviceStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });

    expect(m.noserialUncheckedShown).toEqual({ a: 2, b: 3 });
    expect(m.noserialUncheckedCount).toBe(5);

    m.dismissNoserialNotice({ a: 2 });
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    expect(stored.noserialUnchecked).toEqual({ b: 3 });
    expect(m.noserialUncheckedShown).toEqual({ b: 3 });
    expect(m.noserialUncheckedCount).toBe(3);
    expect(m.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 3 }));
  });
});
