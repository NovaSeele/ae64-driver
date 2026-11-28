// MKB-W step 2 Phase B — "No serial (WR5)" (DESIGN v6.12 §14.4.2, §16.3).
// Kills MWR5 (noserial journal stored/read across connections) and MWN-2 (noserial opt-in reused without fresh backup).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, SAVE_GROUP, createGenericMock } from '../src/protocol';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_BACKUP_PREFIX, MKBW_RECORD_PREFIX, perfRecordEqual, useMkbwStore,
} from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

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
      const pf = sync.flush().catch((e) => e);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(100);
      await pf;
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

    // New Pinia page -> baseline persists AND writes auto-resume!
    await d1.disconnect({ flush: false });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0 });
    expect(m2.getBaseline(0)).not.toBeNull();
    expect(m2.hasValidStoredOptIn).toBe(true);
    expect(m2.writesActive).toBe(true);
  });
});
