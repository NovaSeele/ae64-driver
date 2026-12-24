// Replug check for `ledPage:<area>,<page>` journal entries on a fresh generic connection.
// Verifies that readAndCompareTarget reads `02 08 00` once per run when ledCount(area) is 0,
// reads each seeded page via `05 03`, and takes the read-failure path (never `stillDiff`) when `02 08 00` fails,
// omits the area, reports 0 LEDs, or the page is past the count (DESIGN v6.47c).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { watch } from 'vue';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { FAMILY, GenericMockTransport, LED_RECORDS_PER_PACKET } from '../src/protocol';
import type { LedRecord } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { installLocks, removeLocks } from './fake-locks';

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function seedStoredRecord(kbKey: string, patch: Partial<MkbwRecord>): void {
  const existingRaw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  const base: MkbwRecord = existingRaw
    ? (JSON.parse(existingRaw) as MkbwRecord)
    : {
        v: 1,
        rulesVersion: 0,
        optIn: null,
        stop: null,
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: {},
        noserialOpen: {},
      };
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({ ...base, ...patch }));
}

function framesOf(mock: GenericMockTransport, prefix: readonly number[], endIdx?: number): number[][] {
  return mock.frameLog
    .slice(0, endIdx)
    .map((e) => e.req)
    .filter((req) => prefix.every((b, i) => req[i] === b));
}

function writeFrames(mock: GenericMockTransport): number[][] {
  return mock.frameLog.map((e) => e.req).filter((req) => isWriteCommand(req));
}

/** Probes a fresh g60 to obtain its kbKey and flash LED pages 0..1, then resets Pinia & localStorage. */
async function probeG60(): Promise<{ kbKey: string; page0: LedRecord[]; page1: LedRecord[] }> {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock('g60', { latencyMs: 0 });
  const kbKey = mkbw.activeKbKey!;
  const mock = device.transport as GenericMockTransport;
  await mock.getLightingAreas();
  const full = await mock.readLedMatrix(0, [0, 1]);
  const page0 = full.slice(0, LED_RECORDS_PER_PACKET);
  const page1 = full.slice(LED_RECORDS_PER_PACKET, 2 * LED_RECORDS_PER_PACKET);
  await device.disconnect({ flush: false });

  setActivePinia(createPinia());
  clearToasts();
  localStorage.clear();
  return { kbKey, page0, page1 };
}

let resumePoll: (() => void) | null = null;

beforeEach(() => {
  installLocks();
  resumePoll = pauseProfilePoll();
  clearToasts();
  setActivePinia(createPinia());
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  resumePoll?.();
  resumePoll = null;
  removeLocks();
  clearToasts();
  vi.restoreAllMocks();
  localStorage.clear();
  setLocale('vi');
});

describe('MKB-W replug check for ledPage targets on a fresh connection', () => {
  it('reads 02 08 00 once and 05 03 00 00 once, removes the entry, and reports allMatched when board matches before', async () => {
    const { kbKey, page0 } = await probeG60();
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:1',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:0,0', before: page0 }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    // Snapshot frameLog length when lastReplugCheck is written (strictly before DESIGN v6.49 P1 auto-on
    // triggers its own backup read that also reads 02 08 00 once the replug check clears the entry).
    let replugEndIdx = -1;
    const stopWatch = watch(
      () => mkbw.lastReplugCheck,
      (val) => {
        if (val && replugEndIdx < 0) replugEndIdx = (device.transport as GenericMockTransport).frameLog.length;
      },
      { flush: 'sync' },
    );
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    stopWatch();
    const mock = device.transport as GenericMockTransport;

    expect(replugEndIdx).toBeGreaterThan(0);
    expect(framesOf(mock, [FAMILY.GLOBAL, 0x08, 0x00], replugEndIdx)).toHaveLength(1);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03, 0x00, 0x00], replugEndIdx)).toHaveLength(1);
    expect(writeFrames(mock)).toHaveLength(0);

    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal).toEqual([]);

    expect(mkbw.lastReplugCheck?.failed).toBe(false);
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(1);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(0);
    expect(mkbw.lastReplugCheck?.message).toBe(tr('mkbw.replug.allMatched', { n: 1 }));
    expect(mkbw.lastReplugCheck?.message).toContain('đã trở về như đã lưu');
  });

  it('keeps the entry as differs and reports stillDiff when before differs from the board', async () => {
    const { kbKey } = await probeG60();
    const differingPage0: LedRecord[] = Array.from(
      { length: LED_RECORDS_PER_PACKET },
      (_, i) => ({ r: (10 + i * 5) & 0xff, g: 40, b: 90, custom: true }),
    );
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:2',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:0,0', before: differingPage0 }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(framesOf(mock, [FAMILY.GLOBAL, 0x08, 0x00])).toHaveLength(1);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03, 0x00, 0x00])).toHaveLength(1);
    expect(writeFrames(mock)).toHaveLength(0);

    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].id).toBe('led:2');
    expect(mkbw.journal[0].state).toBe('differs');
    expect(mkbw.hasBlockingJournal).toBe(true);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'led:2', state: 'differs' }]);

    expect(mkbw.lastReplugCheck?.failed).toBe(false);
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(1);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(mkbw.lastReplugCheck?.message).toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
  });

  it('reads 02 08 00 only once when one journal entry contains two ledPage targets', async () => {
    const { kbKey, page0, page1 } = await probeG60();
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:3',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [
          { target: 'ledPage:0,0', before: page0 },
          { target: 'ledPage:0,1', before: page1 },
        ],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    // Snapshot frameLog length when lastReplugCheck is written (strictly before DESIGN v6.49 P1 auto-on
    // triggers its own backup read that also reads 02 08 00 once the replug check clears the entry).
    let replugEndIdx = -1;
    const stopWatch = watch(
      () => mkbw.lastReplugCheck,
      (val) => {
        if (val && replugEndIdx < 0) replugEndIdx = (device.transport as GenericMockTransport).frameLog.length;
      },
      { flush: 'sync' },
    );
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    stopWatch();
    const mock = device.transport as GenericMockTransport;

    expect(replugEndIdx).toBeGreaterThan(0);
    expect(framesOf(mock, [FAMILY.GLOBAL, 0x08, 0x00], replugEndIdx)).toHaveLength(1);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03, 0x00, 0x00], replugEndIdx)).toHaveLength(1);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03, 0x00, 0x01], replugEndIdx)).toHaveLength(1);
    expect(writeFrames(mock)).toHaveLength(0);

    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.lastReplugCheck?.failed).toBe(false);
    expect(mkbw.lastReplugCheck?.checkedCount).toBe(2);
    expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(0);
    expect(mkbw.lastReplugCheck?.message).toBe(tr('mkbw.replug.allMatched', { n: 2 }));
  });

  it('keeps the entry with no crash and 0 write frames when 02 08 00 does not answer', async () => {
    const { kbKey, page0 } = await probeG60();
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:4',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:0,0', before: page0 }],
      }],
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const proc = process as unknown as {
      on?: (ev: string, fn: (r: unknown) => void) => void;
      off?: (ev: string, fn: (r: unknown) => void) => void;
    };
    proc.on?.('unhandledRejection', onUnhandled);
    try {
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 08 00' } });
      await mkbw.waitForFactsRead();
      const mock = device.transport as GenericMockTransport;

      expect(unhandled).toEqual([]);
      expect(mkbw.replugChecking).toBe(false);
      expect(mock.ledCount(0)).toBe(0);
      expect(framesOf(mock, [FAMILY.GLOBAL, 0x08, 0x00])).toHaveLength(1);
      expect(framesOf(mock, [FAMILY.LIGHTING, 0x03])).toHaveLength(0);
      expect(writeFrames(mock)).toHaveLength(0);

      expect(mkbw.journal).toHaveLength(1);
      expect(mkbw.journal[0].id).toBe('led:4');
      expect(mkbw.journal[0].state).toBe('stray');
      expect(mkbw.hasBlockingJournal).toBe(true);
      const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
      expect(stored.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'led:4', state: 'stray' }]);
      expect(mkbw.lastReplugCheck?.failed).toBe(true);
      expect(mkbw.lastReplugCheck?.message).toBe(tr('mkbw.replug.readFailed', { error: tr('mkbw.readWhy.timeout') }));
      expect(mkbw.lastReplugCheck?.message).not.toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
      expect(mkbw.lastReplugCheck?.message).not.toContain(tr('mkbw.replug.stillDiffTag'));
    } finally {
      proc.off?.('unhandledRejection', onUnhandled);
    }
  }, 15000);

  it('reports readFailed (never stillDiff) when 02 08 00 reports 0 LEDs; a page past a known count is gone (v6.47e), never stillDiff', async () => {
    const expectedMsg = tr('mkbw.replug.readFailed', { error: tr('mkbw.readWhy.mismatch') });

    // Subcase A: 02 08 00 answers with 0 areas across two targets -> fails on first target, 02 08 00 read once, 0 05 03.
    const { kbKey, page1 } = await probeG60();
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:5',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [
          { target: 'ledPage:0,0', before: [] },
          { target: 'ledPage:0,1', before: page1 },
        ],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { areas: 0 } });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(mock.ledCount(0)).toBe(0);
    expect(framesOf(mock, [FAMILY.GLOBAL, 0x08, 0x00])).toHaveLength(1);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03])).toHaveLength(0);
    expect(writeFrames(mock)).toHaveLength(0);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('stray');
    const storedA = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(storedA.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'led:5', state: 'stray' }]);
    expect(mkbw.lastReplugCheck?.failed).toBe(true);
    expect(mkbw.lastReplugCheck?.message).toBe(expectedMsg);
    expect(mkbw.lastReplugCheck?.message).not.toBe(tr('mkbw.replug.stillDiff', { k: 2 }));
    expect(mkbw.lastReplugCheck?.message).not.toContain(tr('mkbw.replug.stillDiffTag'));

    await device.disconnect({ flush: false });
    setActivePinia(createPinia());
    clearToasts();
    localStorage.clear();

    // Subcase B (v6.47e P3A-7): out-of-range page (page 9 * 15 = 135 >= 126 on g60) -> gone, never stillDiff, 0 05 03.
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:6',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:0,9', before: [] }],
      }],
    });

    const device2 = useDeviceStore();
    const mkbw2 = useMkbwStore();
    await device2.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw2.waitForFactsRead();
    const mock2 = device2.transport as GenericMockTransport;

    expect(mock2.ledCount(0)).toBeGreaterThan(0);
    expect(framesOf(mock2, [FAMILY.GLOBAL, 0x08, 0x00])).toHaveLength(1);
    expect(framesOf(mock2, [FAMILY.LIGHTING, 0x03])).toHaveLength(0);
    expect(writeFrames(mock2)).toHaveLength(0);
    expect(mkbw2.journal).toHaveLength(1);
    expect(mkbw2.journal[0].state).toBe('stray');
    const storedB = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(storedB.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'led:6', state: 'stray' }]);
    expect(mkbw2.lastReplugCheck?.failed).toBe(false);
    expect(mkbw2.lastReplugCheck?.goneCount).toBe(1);
    expect(mkbw2.lastReplugCheck?.stillDifferentCount).toBe(0);
    expect(mkbw2.lastReplugCheck?.message).toBe(tr('mkbw.replug.gone', { k: 1 }));
    expect(mkbw2.goneJournalIds.has('led:6')).toBe(true);
    expect(mkbw2.lastReplugCheck?.message).not.toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
    expect(mkbw2.lastReplugCheck?.message).not.toContain(tr('mkbw.replug.stillDiffTag'));
  });

  it('reports readFailed (never stillDiff) when truncated 02 08 00 omits the journal target area', async () => {
    const expectedMsg = tr('mkbw.replug.readFailed', { error: tr('mkbw.readWhy.mismatch') });
    // quirks: { areas: 16 } declares 16 areas but truncates the 02 08 00 reply to 15 (ids 0..14), omitting area 15.
    const { kbKey, page0 } = await probeG60();
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'led:7',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'ledPage:15,0', before: page0 }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { areas: 16 } });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(mock.ledCount(15)).toBe(0);
    expect(framesOf(mock, [FAMILY.GLOBAL, 0x08, 0x00])).toHaveLength(1);
    expect(framesOf(mock, [FAMILY.LIGHTING, 0x03])).toHaveLength(0);
    expect(writeFrames(mock)).toHaveLength(0);
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].state).toBe('stray');
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'led:7', state: 'stray' }]);
    expect(mkbw.lastReplugCheck?.failed).toBe(true);
    expect(mkbw.lastReplugCheck?.message).toBe(expectedMsg);
    expect(mkbw.lastReplugCheck?.message).not.toBe(tr('mkbw.replug.stillDiff', { k: 1 }));
    expect(mkbw.lastReplugCheck?.message).not.toContain(tr('mkbw.replug.stillDiffTag'));
  });
});
