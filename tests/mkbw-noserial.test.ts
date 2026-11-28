// MKB-W step 2 Phase B — "No serial (WR5)" (DESIGN v6.12 §14.4.2, §16.3).
// Kills MWR5 (noserial journal stored/read across connections) and MWN-2 (noserial opt-in reused without fresh backup).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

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

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

beforeEach(() => {
  installLocks();
  clearToasts();
  setActivePinia(createPinia());
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  vi.useRealTimers();
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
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

    await mkbw.takeOptInBackup();
    expect(mkbw.getBaseline(0)).not.toBeNull();
    // WR5: noserial baselines NEVER written to localStorage
    expect(storedBackupKeys()).toHaveLength(0);
    expect(mkbw.enableWrites().ok).toBe(true);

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

    // Disconnect A -> ONLY the count (1) is stored in noserialUnchecked
    await device.disconnect({ flush: false });
    const storedAfterA = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}00f00001:noserial`)!);
    expect(storedAfterA.journal).toEqual([]);
    expect(storedAfterA.baselines).toEqual({});
    expect(storedAfterA.optIn).toBeNull();
    expect(storedAfterA.noserialUnchecked).toBe(1);

    // Keyboard B (another noserial g60) connects in the SAME Pinia page!
    const mockB1 = createGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
    const framesBeforeB1 = mockB1.frameLog.length;
    await device.adoptFromFirmware(mockB1, true);

    expect(mkbw.journal).toHaveLength(0); // Kills MWR5
    expect(mkbw.getBaseline(0)).toBeNull();
    expect(mkbw.writesActive).toBe(false); // Kills MWN-2
    expect(mkbw.hasValidStoredOptIn).toBe(false);
    // Count notice shows above step 2
    expect(mkbw.noserialUncheckedCount).toBe(1);
    expect(mkbw.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 1 }));
    // Cannot enable writes without running step 2 (fresh backup) again!
    expect(mkbw.enableWrites().ok).toBe(false);
    // No restore frames sent to B
    expect(mockB1.frameLog.slice(framesBeforeB1).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);

    // Keyboard B connects in a NEW Pinia page!
    await device.disconnect({ flush: false });
    setActivePinia(createPinia());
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
    mNew.dismissNoserialNotice();
    expect(mNew.noserialUncheckedCount).toBe(0);
    expect(mNew.noserialUncheckedNotice).toBeNull();

    // Fresh backup + enable on B, then trigger a BOARD STOP on B
    await mNew.takeOptInBackup();
    expect(mNew.enableWrites().ok).toBe(true);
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
    setActivePinia(createPinia());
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
    await m1.takeOptInBackup();
    expect(storedBackupKeys().length).toBeGreaterThan(0);
    expect(m1.enableWrites().ok).toBe(true);

    // New Pinia page -> baseline persists AND writes auto-resume after facts read!
    await d1.disconnect({ flush: false });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0 });
    expect(m2.writesActive).toBe(false);
    await m2.waitForFactsRead();
    expect(m2.getBaseline(0)).not.toBeNull();
    expect(m2.hasValidStoredOptIn).toBe(true);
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
      noserialUnchecked: 0,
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
    expect(mkbw.storedOptIn).toBeNull();
    expect(mkbw.hasValidStoredOptIn).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.journal).toEqual([]);
    expect(mkbw.getBaseline(0)).toBeNull();

    // Opt in for this connection and produce a live journal entry + timeout persistRecord()
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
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

    // After disconnect, localStorage still has NO optIn, NO journal, NO baselines (only noserialUnchecked: 1 + timeouts)
    await device.disconnect({ flush: false });
    const storedAfter = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfter.optIn).toBeNull();
    expect(storedAfter.journal).toEqual([]);
    expect(storedAfter.baselines).toEqual({});
    expect(storedAfter.noserialUnchecked).toBe(1);

    // Fresh Pinia ("new page") sees no opt-in and no journal
    setActivePinia(createPinia());
    const dFresh = useDeviceStore();
    const mFresh = useMkbwStore();
    await dFresh.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
    expect(mFresh.storedOptIn).toBeNull();
    expect(mFresh.hasValidStoredOptIn).toBe(false);
    expect(mFresh.writesActive).toBe(false);
    expect(mFresh.journal).toEqual([]);
    expect(mFresh.getBaseline(0)).toBeNull();
    expect(mFresh.noserialUncheckedCount).toBe(1);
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
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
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
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(again, true);

    expect((await again.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
    // At connection start, noserialOpen was folded into noserialUnchecked and cleared (kills MWR5-3)!
    expect(m2.noserialUncheckedCount).toBe(1);
    expect(m2.noserialUncheckedNotice).toBe(tr('mkbw.noserial.unchecked', { k: 1 }));
    expect(m2.journal).toEqual([]);
    const storedAfterReload = JSON.parse(localStorage.getItem(storageKey)!);
    expect(storedAfterReload.noserialOpen).toEqual({});
    expect(storedAfterReload.noserialUnchecked).toBe(1);

    // 2. Clean batch on noserial removes its noserialOpen entry cleanly
    m2.dismissNoserialNotice();
    await m2.takeOptInBackup();
    expect(m2.enableWrites().ok).toBe(true);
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
    expect(storedAfterClean.noserialUnchecked).toBe(0);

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

  it('DESIGN v6.18 T5 (kills MW9-39, MW9-40): syncGrant flushes dirty pageMap via D2 BEFORE granting (step 4 "Bật ghi" AND mid-connection profile change + §14.13 item 4 F13 text)', async () => {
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
        noserialUnchecked: 1,
        noserialOpen: {},
      }));
    };

    // Case 1 (step 4 "Bật ghi"): dismiss notice while save throws -> dirty, no stop;
    // storage still failing -> "Bật ghi" refuses with F13 text, no grant, 0 write frames (kills MW9-39);
    // storage working again -> "Bật ghi" writes noserialUnchecked=0 FIRST, then grants (kills MW9-40)!
    {
      seedUnchecked();
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      const mock = d.transport as GenericMockTransport;
      expect(m.noserialUncheckedCount).toBe(1);

      const origSetItem = Storage.prototype.setItem;
      let blockRecordSave = true;
      const events: string[] = [];
      const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) {
          if (blockRecordSave) throw new DOMException('quota on record', 'QuotaExceededError');
          try {
            const parsed = JSON.parse(v);
            events.push(`save:noserialUnchecked=${parsed.noserialUnchecked}`);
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
        m.dismissNoserialNotice();
        expect(m.boardStop).toBeNull();
        expect(m.sessionStop).toBeNull();
        expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toBe(1);

        await m.takeOptInBackup();

        // Storage still failing -> "Bật ghi" MUST refuse with F13 text, NO grant, 0 write frames (kills MW9-39)!
        const f0 = mock.frameLog.length;
        const failRes = m.enableWrites();
        expect(failRes.ok).toBe(false);
        expect(failRes.reason).toBe(tr('mkbw.storage.stopSaveFailed'));
        expect(m.enableError).toBe(tr('mkbw.storage.stopSaveFailed'));
        expect(m.writesEnabled).toBe(false);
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

        // Storage working again -> "Bật ghi" saves noserialUnchecked=0 FIRST, THEN grants (kills MW9-40)!
        events.length = 0;
        blockRecordSave = false;
        const okRes = m.enableWrites();
        expect(okRes.ok).toBe(true);
        expect(m.enableError).toBeNull();
        expect(m.writesActive).toBe(true);
        expect(mock.hasGenericGrant).toBe(true);
        expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toBe(0);
        expect(events).toEqual(['save:noserialUnchecked=0', 'grant']);
      } finally {
        setSpy.mockRestore();
        grantSpy.mockRestore();
      }
    }

    // Case 2 (mid-connection §14.13 item 4): writes on by step 4 & grant held -> dismiss notice while save throws
    // (dirty map, no stop, grant STILL held) -> profile change runs syncGrant and save throws again -> grant ends,
    // writesEnabled stays true, card shows F13, refused edit gives item 4's F13 text (NEVER item 8's!) ->
    // storage works again -> that profile's facts read ending saves noserialUnchecked=0 FIRST, then restores grant!
    {
      setActivePinia(createPinia());
      localStorage.clear();
      seedUnchecked();
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      const mock = d.transport as GenericMockTransport;
      await m.takeOptInBackup();
      expect(m.enableWrites().ok).toBe(true);
      expect(mock.hasGenericGrant).toBe(true);

      const origSetItem = Storage.prototype.setItem;
      let blockRecordSave = true;
      const events: string[] = [];
      const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) {
          if (blockRecordSave) throw new DOMException('quota on record', 'QuotaExceededError');
          try {
            const parsed = JSON.parse(v);
            events.push(`save:noserialUnchecked=${parsed.noserialUnchecked}`);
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
        m.dismissNoserialNotice();
        expect(m.boardStop).toBeNull();
        expect(m.sessionStop).toBeNull();
        expect(mock.hasGenericGrant).toBe(true);
        expect(m.writesEnabled).toBe(true);
        expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toBe(1);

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

        expect(JSON.parse(localStorage.getItem(storageKey)!).noserialUnchecked).toBe(0);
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
    }
  });
});
