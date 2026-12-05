// MKB-W step 2 Phase A — runGenericBatch, generic job contract, runner choice by device.support, RG1 item 3, D1–D8, F2, F4, WR6, WR15, KS1 rule 5, KS3f b.
// Covers DESIGN v6.11 §14.6, §14.7, §14.9, §14.10, §14.11, §14.13, §14.15, §14.16, §16.3.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getActivePinia, type Pinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  GenericMockTransport, MockTransport, SAVE_GROUP, WriteNotAllowedError,
} from '../src/protocol';
import { WritesDeniedError } from '../src/protocol/client';
import type { WriteKind } from '../src/protocol/genericWrite';
import type { DemoSeed } from '../src/protocol/mock';
import type { GenericMockOptions } from '../src/protocol/mockGeneric';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { deniedText } from '../src/lib/deniedText';
import { useDeviceStore } from '../src/stores/device';
import { GenericSideEffectError, PermanentSyncError, useSyncStore } from '../src/stores/sync';
import type { GenericJournalStart, GenericWriteLogRecord, SyncJob } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

const pinias = createPiniaTracker();
const allowMkbwPinias = new Set<Pinia>();

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

function tagOf(req: readonly number[]): string {
  const [f, op, a, b] = req;
  if (f === 0x02 && op === 0x02) return `02 02 ${a.toString(16).padStart(2, '0')}`;
  if (f === 0x02 && op === 0x03) return `02 03 ${a.toString(16).padStart(2, '0')}`;
  if (f === 0x02 && op === 0x0d) return `02 0d ${a.toString(16).padStart(2, '0')}`;
  if (f === 0x05 && (op === 0x01 || op === 0x02)) return `05 ${op.toString(16).padStart(2, '0')} ${a.toString(16).padStart(2, '0')} ${b.toString(16).padStart(2, '0')}`;
  return `${f.toString(16).padStart(2, '0')} ${op.toString(16).padStart(2, '0')}`;
}

interface RecordedJournal {
  id: string;
  entry: GenericJournalStart;
  state: 'writing' | 'stray' | 'uncertain' | 'differs';
  removed: boolean;
}

function makeJournalTracker() {
  let seq = 1;
  const entries: RecordedJournal[] = [];
  const logs: GenericWriteLogRecord[] = [];
  const boardStops: { kind: WriteKind; reason: string }[] = [];
  const timeoutStops: { kind: WriteKind; reason: string }[] = [];
  const refusalStops: { kind: WriteKind; label: string; reason: string }[] = [];
  const f4Stops: { newProfile: number; phase: 'beforeCommit' | 'afterCommit' }[] = [];
  let step1NoEchos = 0;
  const succeeded: Set<WriteKind>[] = [];

  const hooks = {
    journalStart: vi.fn((entry: GenericJournalStart) => {
      const id = `test:${seq++}`;
      entries.push({ id, entry, state: 'writing', removed: false });
      return id;
    }),
    journalUpdate: vi.fn((id: string, state: 'stray' | 'uncertain' | 'differs') => {
      const rec = entries.find((x) => x.id === id);
      if (rec) rec.state = state;
    }),
    journalRemove: vi.fn((id: string) => {
      const rec = entries.find((x) => x.id === id);
      if (rec) rec.removed = true;
    }),
    recordWriteLog: vi.fn((log: GenericWriteLogRecord) => { logs.push(log); }),
    onBoardStop: vi.fn((_t: unknown, info: { kind: WriteKind; reason: string }) => {
      boardStops.push({ kind: info.kind, reason: info.reason });
    }),
    onTimeoutStop: vi.fn((_t: unknown, info: { kind: WriteKind; reason: string }) => {
      timeoutStops.push({ kind: info.kind, reason: info.reason });
      return `timeout-stop:${info.kind}`;
    }),
    onRefusalStop: vi.fn((_t: unknown, info: { kind: WriteKind; label: string; reason: string }) => {
      refusalStops.push({ kind: info.kind, label: info.label, reason: info.reason });
      return tr('mkbw.stop.refusalSessionToast', { what: info.label });
    }),
    onStep1NoEcho: vi.fn(() => {
      step1NoEchos++;
    }),
    onF4Stop: vi.fn((_t: unknown, newProfile: number, phase: 'beforeCommit' | 'afterCommit') => {
      f4Stops.push({ newProfile, phase });
      return `f4-stop:${phase}:${newProfile}`;
    }),
    onBatchSuccess: vi.fn((kinds: ReadonlySet<WriteKind>) => {
      succeeded.push(new Set(kinds));
    }),
  };

  return {
    hooks,
    entries,
    activeEntries: () => entries.filter((e) => !e.removed),
    logs,
    boardStops,
    timeoutStops,
    refusalStops,
    get step1NoEchos() { return step1NoEchos; },
    f4Stops,
    succeeded,
  };
}

async function setupGeneric(name: 'g60' | 'gmax' | 'g12' = 'g60', opts?: GenericMockOptions) {
  const device = useDeviceStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mock.getLightingAreas();
  await mock.getLightingBase(0);
  await mock.getPalette(0);
  await mock.getRgbSleep();
  const perf0 = await mock.getPerformance({ row: 1, col: 0 });
  const perf1 = await mock.getPerformance({ row: 1, col: 1 });
  const perf2 = await mock.getPerformance({ row: 1, col: 2 });
  await mock.getAdvanced({ row: 1, col: 0 });
  await mock.getAdvanced({ row: 1, col: 1 });
  mock.grantGenericWrites(ALL_KINDS);
  return { device, mock, perf0, perf1, perf2 };
}

beforeEach(() => {
  fakeProfilePollInterval();
  allowMkbwPinias.clear();
  pinias.freshPinia();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  try {
    for (const pinia of pinias.pinias) {
      if (!allowMkbwPinias.has(pinia)) expect('mkbw' in pinia.state.value).toBe(false);
    }
  } finally {
    allowMkbwPinias.clear();
    await pinias.disconnectAll();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    localStorage.clear();
  }
});

// ------------------------------------------------------------------ RG1: AE64 unchanged & runner choice

describe('RG1 item 3: runner choice by device.support (MW1-1)', () => {
  it('max, pro, and pro-xinput batches run through runBatch; spy on runGenericBatch sees 0 calls', async () => {
    for (const seed of ['max', 'pro', 'pro-xinput'] as DemoSeed[]) {
      pinias.freshPinia();
      const device = useDeviceStore();
      const sync = useSyncStore();
      await device.connectDemo(seed);
      const mock = device.transport as MockTransport;
      const genericSpy = vi.spyOn(sync, 'runGenericBatch');
      const commitSpy = vi.spyOn(mock, 'commit');

      const order: string[] = [];
      sync.enqueue({
        key: 'ae64:test',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        label: 'AE64 test',
        write: async () => { order.push('write'); },
        verify: async () => { order.push('verify'); return true; },
      });
      await sync.flush();

      expect(genericSpy, seed).not.toHaveBeenCalled();
      expect(commitSpy, seed).toHaveBeenCalledWith(SAVE_GROUP.PERFORMANCE);
      // AE64 path commits BEFORE verify (unlike generic D2/D3)
      expect(order, seed).toEqual(['write', 'verify']);
      expect(sync.state, seed).toBe('saved');
    }
  });

  it('generic connections dispatch flush() through runGenericBatch', async () => {
    const { mock, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const genericSpy = vi.spyOn(sync, 'runGenericBatch');

    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    await sync.flush();

    expect(genericSpy).toHaveBeenCalledTimes(1);
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
  });
});

// ------------------------------------------------------------------ §14.6 steps 1–7, D1–D8

describe('runGenericBatch steps 1–7 and D1–D8', () => {
  it('D1–D4: runs baseline before first write, reads back each job before commit, commits in first-appearance order (3, 2, 4), checks 02 03 01 at steps 1, 4, 6', async () => {
    const { mock, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    const events: string[] = [];

    const baseBefore = await mock.getLightingBase(0);
    const keyBefore = await mock.getKeycode({ row: 1, col: 0 }, 0);

    sync.setGenericHooks({
      ...tracker.hooks,
      ensureBaseline: vi.fn(async (_t, profile) => {
        events.push(`baseline:${profile}`);
        // Baseline must happen before ANY journal entry is written
        expect(tracker.entries.length).toBe(0);
      }),
      journalStart: vi.fn((entry) => {
        events.push(`journalStart:${entry.kind}`);
        return tracker.hooks.journalStart(entry);
      }),
    });

    const startIdx = mock.frameLog.length;

    sync.enqueue({
      key: 'light:base:0:0',
      group: SAVE_GROUP.LIGHTING,
      profile: 0,
      kind: 'lightBase',
      targets: [{ target: 'lightBase:0', before: baseBefore }],
      label: 'Lighting base',
      write: async (t) => { await t.setLightingBase({ ...baseBefore, brightness: 60 }); },
      verify: async (t) => (await t.getLightingBase(0)).brightness === 60,
    });
    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    sync.enqueue({
      key: 'keymap:0:0:0',
      group: SAVE_GROUP.LAYOUT,
      profile: 0,
      kind: 'keymap',
      targets: [{ target: 'keymap:0:1,0', before: keyBefore }],
      label: 'Keymap Esc',
      write: async (t) => { await t.setKeycode({ row: 1, col: 0 }, 0x05, 0); },
      verify: async (t) => (await t.getKeycode({ row: 1, col: 0 }, 0)) === 0x05,
    });

    await sync.flush();

    expect(events).toEqual(['baseline:0', 'journalStart:lightBase', 'journalStart:perf', 'journalStart:keymap']);

    const tags = mock.frameLog.slice(startIdx).map((e) => tagOf(e.req));
    expect(tags).toEqual([
      '02 03 01',    // step 1
      '05 02 00 00', // job 1 write
      '05 01 00 00', // job 1 immediate read-back (D2/D3)
      '04 02',       // job 2 write
      '04 01',       // job 2 immediate read-back (D2/D3)
      '03 04',       // job 3 write
      '03 03',       // job 3 immediate read-back (D2/D3)
      '02 03 01',    // step 4 (D4)
      '02 02 03',    // step 5: lighting (first appearance)
      '02 02 02',    // step 5: performance
      '02 02 04',    // step 5: layout
      '02 03 01',    // step 6 (D4)
    ]);

    // Step 7: journal cleared, timeout counts reset for all 3 kinds (WR15/C1)
    expect(tracker.activeEntries()).toEqual([]);
    expect(tracker.succeeded).toEqual([new Set(['lightBase', 'perf', 'keymap'])]);
    expect(tracker.logs.map((l) => [l.kind, l.result])).toEqual([
      ['lightBase', 'ok'],
      ['perf', 'ok'],
      ['keymap', 'ok'],
    ]);
  });

  it('D1: baseline failure refuses the batch before first write with 0 writes and 0 journal entries', async () => {
    const { mock, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    const onDrop = vi.fn();

    sync.setGenericHooks({
      ...tracker.hooks,
      ensureBaseline: vi.fn(async () => { throw new Error('storage full'); }),
    });

    const startIdx = mock.frameLog.length;
    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'Travel Esc',
      onDrop,
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });

    await expect(sync.flush()).rejects.toThrow('storage full');
    expect(tracker.entries).toHaveLength(0);
    expect(tracker.boardStops).toHaveLength(0);
    // Only step 1's 02 03 01 ran; 0 write frames
    expect(mock.frameLog.slice(startIdx).map((e) => tagOf(e.req))).toEqual(['02 03 01']);
    expect(onDrop).toHaveBeenCalledTimes(1);
  });

  it('D5 / F2: first failure in 3-job batch ends immediately, sends no commit, marks jobs 1–2 stray, skips job 3, drops queued edits, never retries across 3 flushes', async () => {
    const { mock, perf0, perf1, perf2 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    sync.setGenericHooks(tracker.hooks);

    const drop1 = vi.fn();
    const drop2 = vi.fn();
    const drop3 = vi.fn();
    const dropQueued = vi.fn();
    const write3 = vi.fn(async () => undefined);

    const startIdx = mock.frameLog.length;

    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'Travel Esc',
      onDrop: drop1,
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 });
      },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    sync.enqueue({
      key: 'perf:0:1',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,1', before: perf1 }],
      label: 'Travel 1',
      onDrop: drop2,
      write: async (t) => {
        // Enqueue a new job while this batch is running: must be dropped on failure, not retried
        sync.enqueue({
          key: 'perf:0:99',
          group: SAVE_GROUP.PERFORMANCE,
          profile: 0,
          kind: 'perf',
          label: 'Queued mid-batch',
          onDrop: dropQueued,
          write: async () => undefined,
          verify: async () => true,
        });
        await t.setPerformance({ row: 1, col: 1 }, { ...perf1, normalPress: 1.6, normalRelease: 1.6 });
      },
      verify: async (t) => {
        await t.getPerformance({ row: 1, col: 1 });
        return false; // mismatch!
      },
    });
    sync.enqueue({
      key: 'perf:0:2',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,2', before: perf2 }],
      label: 'Travel 2',
      onDrop: drop3,
      write: write3,
      verify: async () => true,
    });

    await expect(sync.flush()).rejects.toThrow();

    expect(write3).not.toHaveBeenCalled();
    const tags = mock.frameLog.slice(startIdx).map((e) => tagOf(e.req));
    // No 02 02 commit frame anywhere!
    expect(tags.filter((x) => x.startsWith('02 02'))).toEqual([]);
    expect(tags).toEqual(['02 03 01', '04 02', '04 01', '04 02', '04 01']);

    // Jobs 1 and 2 in journal as 'stray'; job 3 never entered journal
    expect(tracker.entries).toHaveLength(2);
    expect(tracker.entries.map((e) => [e.state, e.removed])).toEqual([
      ['stray', false],
      ['stray', false],
    ]);
    expect(tracker.boardStops).toHaveLength(1);
    expect(tracker.succeeded).toHaveLength(0);
    expect(mock.genericStopped).not.toBeNull();
    expect(drop1).toHaveBeenCalledTimes(1);
    expect(drop2).toHaveBeenCalledTimes(1);
    expect(drop3).toHaveBeenCalledTimes(1);
    expect(dropQueued).toHaveBeenCalledTimes(1);

    // 3 more flushes send 0 frames (no retry ever)
    const afterFailFrames = mock.frameLog.length;
    await sync.flush();
    await sync.flush();
    await sync.flush();
    expect(mock.frameLog.length).toBe(afterFailFrames);
  });

  it('D6: advanced job commits group 5 only without side effect, and groups 5 then 2 with tuning write-back; GenericSideEffectError triggers board stop with 0 commits', async () => {
    // Case A: no side effect (g60 default has tuningReset off) -> commit group 5 only
    const { mock: m1, perf0: p1 } = await setupGeneric('g60');
    const sync1 = useSyncStore();
    const start1 = m1.frameLog.length;
    sync1.enqueue({
      key: 'adv:0:0',
      group: SAVE_GROUP.ADVANCED,
      profile: 0,
      kind: 'advanced',
      targets: [{ target: 'adv:1,0', before: null }, { target: 'perf:1,0', before: p1 }],
      label: 'DKS Esc',
      write: async (t) => {
        await t.setDks({ pos: { row: 1, col: 0 }, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.0] });
      },
      verify: async (t) => {
        const adv = await t.getAdvanced({ row: 1, col: 0 });
        if (adv.type !== 'DKS') return false;
        const pAfter = await t.getPerformance({ row: 1, col: 0 });
        return pAfter.normalPress === p1.normalPress;
      },
    });
    await sync1.flush();
    const commits1 = m1.frameLog.slice(start1).map((e) => tagOf(e.req)).filter((x) => x.startsWith('02 02'));
    expect(commits1).toEqual(['02 02 05']);

    // Case B: tuningReset on gmax -> verify writes 04 02 back and reads P2 -> commits group 5 then group 2
    pinias.freshPinia();
    const { mock: m2, perf0: p2 } = await setupGeneric('gmax');
    const sync2 = useSyncStore();
    const start2 = m2.frameLog.length;
    sync2.enqueue({
      key: 'adv:0:0',
      group: SAVE_GROUP.ADVANCED,
      profile: 0,
      kind: 'advanced',
      targets: [{ target: 'adv:1,0', before: null }, { target: 'perf:1,0', before: p2 }],
      label: 'DKS Esc',
      write: async (t) => {
        await t.setDks({ pos: { row: 1, col: 0 }, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.0] });
      },
      verify: async (t) => {
        const adv = await t.getAdvanced({ row: 1, col: 0 });
        if (adv.type !== 'DKS') return false;
        const pAfter = await t.getPerformance({ row: 1, col: 0 });
        if (pAfter.mode !== p2.mode || pAfter.normalPress !== p2.normalPress) {
          const desired = { ...pAfter, mode: p2.mode, normalPress: p2.normalPress, normalRelease: p2.normalPress, rtFirstTouch: p2.rtFirstTouch, rtPress: p2.rtPress, rtRelease: p2.rtRelease, pressDeadStroke: p2.pressDeadStroke, releaseDeadStroke: p2.releaseDeadStroke };
          await t.setPerformance({ row: 1, col: 0 }, desired);
          const pBack = await t.getPerformance({ row: 1, col: 0 });
          return pBack.mode === desired.mode && pBack.normalPress === desired.normalPress;
        }
        return true;
      },
    });
    await sync2.flush();
    const commits2 = m2.frameLog.slice(start2).map((e) => tagOf(e.req)).filter((x) => x.startsWith('02 02'));
    expect(commits2).toEqual(['02 02 05', '02 02 02']);

    // Case C: calibrate/triple changed -> GenericSideEffectError -> board stop, 0 commits
    pinias.freshPinia();
    const { mock: m3, perf0: p3 } = await setupGeneric('g60', { quirks: { sideEffect: 'calibrate' } });
    const sync3 = useSyncStore();
    const tracker3 = makeJournalTracker();
    sync3.setGenericHooks(tracker3.hooks);
    const start3 = m3.frameLog.length;
    sync3.enqueue({
      key: 'adv:0:0',
      group: SAVE_GROUP.ADVANCED,
      profile: 0,
      kind: 'advanced',
      targets: [{ target: 'adv:1,0', before: null }, { target: 'perf:1,0', before: p3 }],
      label: 'DKS Esc',
      write: async (t) => {
        await t.setDks({ pos: { row: 1, col: 0 }, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.0] });
      },
      verify: async (t) => {
        await t.getAdvanced({ row: 1, col: 0 });
        const pAfter = await t.getPerformance({ row: 1, col: 0 });
        if (pAfter.calibrate !== p3.calibrate) throw new GenericSideEffectError('calibrate changed');
        return true;
      },
    });
    await expect(sync3.flush()).rejects.toThrow('calibrate changed');
    expect(m3.frameLog.slice(start3).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toEqual([]);
    expect(tracker3.boardStops).toHaveLength(1);
    expect(tracker3.logs[0].result).toBe('sideEffect');
  });

  it('D7 / D8 / WR6 (atOnce): rgbSleep, profileSelect, profileName remove journal immediately on match, send 0 commits, strip name bytes in write log, and mark differs on mismatch', async () => {
    const { mock } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    sync.setGenericHooks(tracker.hooks);

    const startIdx = mock.frameLog.length;
    const secretName = 'SecretProfile';
    sync.enqueue({
      key: 'settings:rgbSleep',
      kind: 'rgbSleep',
      atOnce: true,
      targets: [{ target: 'rgbSleep', before: 0 }],
      label: 'RGB sleep',
      write: async (t) => { await t.setRgbSleep(15); },
      verify: async (t) => (await t.getRgbSleep()) === 15,
    });
    sync.enqueue({
      key: 'profile:name:0',
      kind: 'profileName',
      atOnce: true,
      targets: [{ target: 'profileName:0', before: 'Profile 1' }],
      label: 'Profile name',
      write: async (t) => { await t.setProfileName(0, secretName); },
      verify: async (t) => (await t.getProfileName(0)) === secretName,
    });
    sync.enqueue({
      key: 'profile:select',
      kind: 'profileSelect',
      atOnce: true,
      targets: [{ target: 'profileSelect', before: 0 }],
      label: 'Profile select',
      write: async (t) => { await t.setActiveProfile(1); },
      verify: async (t) => (await t.getActiveProfile()) === 1,
    });
    await sync.flush();

    const tags = mock.frameLog.slice(startIdx).map((e) => tagOf(e.req));
    expect(tags).toEqual([
      '02 0d 00', '02 0d 01',
      '02 03 04', '02 03 03',
      '02 03 02', '02 03 01',
    ]);
    expect(tracker.activeEntries()).toEqual([]);
    expect(tracker.entries.every((e) => e.entry.applied === 'atOnce' && e.removed)).toBe(true);
    // §14.16 MW12-1: profile name bytes never appear in write log
    const nameLog = tracker.logs.find((l) => l.kind === 'profileName')!;
    expect(JSON.stringify(nameLog)).not.toContain('53 65 63'); // "Sec"
    expect(JSON.stringify(nameLog)).not.toContain(secretName);
    expect(nameLog.written[0]).toBe(`02 03 04 00 <name:${secretName.length}B>`);
    expect(nameLog.readBack[0]).toBe(`02 03 03 00 <name:${secretName.length}B>`);

    // Mismatch on atOnce rgbSleep -> journal stays 'differs', board stop
    pinias.freshPinia();
    const { mock: mMis } = await setupGeneric('g60', { quirks: { mismatchOn: '02 0d 00' } });
    const syncMis = useSyncStore();
    const trMis = makeJournalTracker();
    syncMis.setGenericHooks(trMis.hooks);

    syncMis.enqueue({
      key: 'settings:rgbSleep',
      kind: 'rgbSleep',
      atOnce: true,
      targets: [{ target: 'rgbSleep', before: 0 }],
      label: 'RGB sleep',
      write: async (t) => { await t.setRgbSleep(20); },
      verify: async (t) => (await t.getRgbSleep()) === 20,
    });
    await expect(syncMis.flush()).rejects.toThrow();
    expect(trMis.activeEntries()).toHaveLength(1);
    expect(trMis.activeEntries()[0].state).toBe('differs');
    expect(trMis.boardStops).toHaveLength(1);
    expect(mMis.genericStopped).not.toBeNull();
  });
});

// ------------------------------------------------------------------ Failure classifications: timeout, NoEcho, refusal, WritesDeniedError, F4, KS3f b

describe('runGenericBatch failure modes, F4, KS1 rule 5 (MW9-12), and KS3f b (MW9-20)', () => {
  it('timeout on write or read-back routes to onTimeoutStop (not onBoardStop), sends no commit, marks stray', async () => {
    for (const q of [{ timeoutWriteOn: '04 02' }, { timeoutOn: '04 01' }] as const) {
      pinias.freshPinia();
      const { mock, perf0 } = await setupGeneric('g60', { quirks: q });
      const sync = useSyncStore();
      const tracker = makeJournalTracker();
      sync.setGenericHooks(tracker.hooks);

      vi.clearAllTimers();
      vi.useFakeTimers();
      try {
        const startIdx = mock.frameLog.length;
        sync.enqueue({
          key: 'perf:0:0',
          group: SAVE_GROUP.PERFORMANCE,
          profile: 0,
          kind: 'perf',
          targets: [{ target: 'perf:1,0', before: perf0 }],
          label: 'Travel Esc',
          write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
          verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
        });

        const err = await advanceUntilSettled(sync.flush().catch((e: unknown) => e));

        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('timeout-stop:perf');
        expect(tracker.timeoutStops).toHaveLength(1);
        expect(tracker.boardStops).toHaveLength(0);
        expect(tracker.activeEntries()[0].state).toBe('stray');
        expect(mock.frameLog.slice(startIdx).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toEqual([]);
      } finally {
        fakeProfilePollInterval();
      }
    }
  });

  it('NoEchoError inside a batch triggers a board stop with 0 commits', async () => {
    const { mock } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    sync.setGenericHooks(tracker.hooks);

    // Trigger no-echo on 02 0D 01 during the batch's read-back
    mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x0d && req[2] === 0x01 ? [0x02, 0x0d, 0xfe, 10, 0] : undefined));

    sync.enqueue({
      key: 'settings:rgbSleep',
      kind: 'rgbSleep',
      atOnce: true,
      targets: [{ target: 'rgbSleep', before: 0 }],
      label: 'RGB sleep',
      write: async (t) => { await t.setRgbSleep(10); },
      verify: async (t) => (await t.getRgbSleep()) === 10,
    });
    await expect(sync.flush()).rejects.toThrow();
    expect(tracker.boardStops).toHaveLength(1);
    expect(tracker.logs[0].result).toBe('noEcho');
    expect(tracker.activeEntries()[0].state).toBe('differs');
  });

  it('S2A-1 (a) (MW6-22): Lock 2 (UnsafeCommandError) or store (PermanentSyncError) refusal before job sent anything drops ONLY that job (removes entry, drop toast), batch continues and commits remaining jobs', async () => {
    // 1. Lock 2 refusal mid-batch: A (1.5 mm on 1,0) + B (0.05 mm refused by Lock 2) + C (1.6 mm on 1,2)
    const { mock, perf0, perf1, perf2 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    const toast = useToast();
    for (const item of [...toast.items.value]) toast.dismiss(item.id);
    sync.setGenericHooks(tracker.hooks);

    const startIdx = mock.frameLog.length;
    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    sync.enqueue({
      key: 'perf:0:1',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,1', before: perf1 }],
      label: 'Travel 1',
      // 0.05 mm is refused by Lock 2 (UnsafeCommandError) before sending anything
      write: async (t) => { await t.setPerformance({ row: 1, col: 1 }, { ...perf1, normalPress: 0.05, normalRelease: 0.05 }); },
      verify: async () => true,
    });
    sync.enqueue({
      key: 'perf:0:2',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,2', before: perf2 }],
      label: 'Travel 2',
      write: async (t) => { await t.setPerformance({ row: 1, col: 2 }, { ...perf2, normalPress: 1.6, normalRelease: 1.6 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 2 })).normalPress === 1.6,
    });

    await expect(sync.flush()).rejects.toThrow();

    // A and C committed with one 02 02 02; B dropped with drop toast and removed from journal; NO stop
    expect(mock.frameLog.slice(startIdx).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02).map((e) => e.req[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
    expect(tracker.boardStops).toHaveLength(0);
    expect(tracker.timeoutStops).toHaveLength(0);
    expect(tracker.refusalStops).toHaveLength(0);
    expect(mock.genericStopped).toBeNull();
    expect(tracker.activeEntries()).toHaveLength(0);
    expect(tracker.entries[1].removed).toBe(true);
    expect(toast.items.value).toHaveLength(1);
    expect(toast.items.value[0].kind).toBe('error');
    const pinia1 = getActivePinia()!;
    expect('mkbw' in pinia1.state.value).toBe(false);
    // replug() fires handleDisconnect -> useFirmwareStore -> usePerformanceStore -> useMkbwStore
    allowMkbwPinias.add(pinia1);

    const replugged = mock.replug({ quirks: {} });
    await replugged.getDeviceInfo();
    await replugged.getProtocolVersion();
    replugged.setSupport('generic');
    expect((await replugged.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
    expect((await replugged.getPerformance({ row: 1, col: 2 })).normalPress).toBe(1.6);

    // 2. Store refusal (PermanentSyncError) before sending anything: drops only that job, commits A, no stop
    pinias.freshPinia();
    const { mock: m2, perf0: p2 } = await setupGeneric('g60');
    const sync2 = useSyncStore();
    const tr2 = makeJournalTracker();
    sync2.setGenericHooks(tr2.hooks);
    const start2 = m2.frameLog.length;
    sync2.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p2 }],
      label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p2, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    sync2.enqueue({
      key: 'adv:0:0',
      group: SAVE_GROUP.ADVANCED,
      profile: 0,
      kind: 'advanced',
      targets: [{ target: 'adv:1,0', before: null }],
      label: 'Conflict',
      write: async () => { throw new PermanentSyncError('conflict'); },
      verify: async () => true,
    });
    await expect(sync2.flush()).rejects.toThrow('conflict');
    expect(m2.frameLog.slice(start2).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02).map((e) => e.req[2])).toEqual([SAVE_GROUP.PERFORMANCE]);
    expect(tr2.boardStops).toHaveLength(0);
    expect(tr2.refusalStops).toHaveLength(0);
    expect(tr2.activeEntries()).toHaveLength(0);
    expect(m2.genericStopped).toBeNull();
  });

  it('S2A-1 (b)–(d) (MW6-21): refusal after partial write, refused commit, mid-batch Lock 1 refusal, late WritesDeniedError, or unexpected write error each trigger a refusal session stop (no WR7 count, no commit, entries stray); Lock 1 before any write sets no stop', async () => {
    // 1. Two-frame job refused on 2nd frame by Lock 2 -> rule (b) session stop
    const { mock: m1, perf0: p0, perf1: p1 } = await setupGeneric('g60');
    const s1 = useSyncStore();
    const t1 = makeJournalTracker();
    s1.setGenericHooks(t1.hooks);
    const start1 = m1.frameLog.length;
    s1.enqueue({
      key: 'perf:0:pair',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p0 }, { target: 'perf:1,1', before: p1 }],
      label: 'Travel pair',
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: 1.5, normalRelease: 1.5 });
        await t.setPerformance({ row: 1, col: 1 }, { ...p1, normalPress: 0.05, normalRelease: 0.05 });
      },
      verify: async () => true,
    });
    await expect(s1.flush()).rejects.toThrow(tr('mkbw.stop.refusalSessionToast', { what: 'Travel pair' }));
    expect(m1.frameLog.slice(start1).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toEqual([]);
    expect(t1.refusalStops).toHaveLength(1);
    expect(t1.boardStops).toHaveLength(0);
    expect(t1.timeoutStops).toHaveLength(0);
    expect(t1.succeeded).toHaveLength(0);
    expect(t1.activeEntries()).toHaveLength(1);
    expect(t1.activeEntries()[0].state).toBe('stray');
    expect(m1.genericStopped).not.toBeNull();

    // 2. PermanentSyncError thrown after frame 1 went out -> rule (b) session stop
    pinias.freshPinia();
    const { mock: m1b, perf0: p1b } = await setupGeneric('g60');
    const s1b = useSyncStore();
    const t1b = makeJournalTracker();
    s1b.setGenericHooks(t1b.hooks);
    s1b.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p1b }],
      label: 'Partial store refusal',
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, { ...p1b, normalPress: 1.5, normalRelease: 1.5 });
        throw new PermanentSyncError('late conflict');
      },
      verify: async () => true,
    });
    await expect(s1b.flush()).rejects.toThrow();
    expect(t1b.refusalStops).toHaveLength(1);
    expect(t1b.activeEntries()[0].state).toBe('stray');
    expect(m1b.genericStopped).not.toBeNull();

    // 3. Refused commit at step 5 -> rule (b) session stop, entry stays stray
    pinias.freshPinia();
    const { mock: m2, perf0: p2 } = await setupGeneric('g60');
    const s2 = useSyncStore();
    const t2 = makeJournalTracker();
    s2.setGenericHooks(t2.hooks);
    vi.spyOn(m2, 'commit').mockRejectedValueOnce(new WriteNotAllowedError());
    s2.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p2 }],
      label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p2, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    await expect(s2.flush()).rejects.toThrow();
    expect(t2.refusalStops).toHaveLength(1);
    expect(t2.timeoutStops).toHaveLength(0);
    expect(t2.boardStops).toHaveLength(0);
    expect(t2.activeEntries()[0].state).toBe('stray');
    expect(m2.genericStopped).not.toBeNull();

    // 4. Lock 1 (WriteNotAllowedError) AFTER job 1 wrote -> rule (b) session stop even though job 2 sent 0 frames
    pinias.freshPinia();
    const { mock: m3, perf0: p3 } = await setupGeneric('g60');
    m3.grantGenericWrites(['perf']); // keymap NOT granted!
    const keyBefore = await m3.getKeycode({ row: 1, col: 0 }, 0);
    const s3 = useSyncStore();
    const t3 = makeJournalTracker();
    s3.setGenericHooks(t3.hooks);
    const start3 = m3.frameLog.length;
    s3.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p3 }],
      label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p3, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    s3.enqueue({
      key: 'keymap:0:0',
      group: SAVE_GROUP.LAYOUT,
      profile: 0,
      kind: 'keymap',
      targets: [{ target: 'keymap:0:1,0', before: keyBefore }],
      label: 'Keymap Esc',
      write: async (t) => { await t.setKeycode({ row: 1, col: 0 }, 0x05, 0); }, // WriteNotAllowedError!
      verify: async () => true,
    });
    await expect(s3.flush()).rejects.toThrow();
    expect(m3.frameLog.slice(start3).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toEqual([]);
    expect(t3.refusalStops).toHaveLength(1);
    expect(t3.entries[0].state).toBe('stray');
    expect(t3.entries[0].removed).toBe(false);
    expect(t3.entries[1].removed).toBe(true);
    expect(m3.genericStopped).not.toBeNull();

    // 5. Lock 1 (WriteNotAllowedError) BEFORE anything in the batch was written -> ends batch with NO stop
    pinias.freshPinia();
    const { mock: m4, perf0: p4 } = await setupGeneric('g60');
    m4.endGenericWrites();
    const s4 = useSyncStore();
    const t4 = makeJournalTracker();
    s4.setGenericHooks(t4.hooks);
    s4.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p4 }],
      label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p4, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async () => true,
    });
    await expect(s4.flush()).rejects.toThrow();
    expect(t4.refusalStops).toHaveLength(0);
    expect(t4.boardStops).toHaveLength(0);
    expect(t4.activeEntries()).toHaveLength(0);
    expect(m4.genericStopped).toBeNull();

    // 6. WritesDeniedError after journalStart AND unexpected write Error -> each triggers rule (b) session stop
    for (const thrownErr of [
      new WritesDeniedError({ board: '00f00001', reason: 'killed', since: '0.3.2' }),
      new Error('unexpected write crash'),
    ]) {
      pinias.freshPinia();
      const { mock: m5, perf0: p5 } = await setupGeneric('g60');
      const s5 = useSyncStore();
      const t5 = makeJournalTracker();
      s5.setGenericHooks(t5.hooks);
      s5.enqueue({
        key: 'perf:0:0',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,0', before: p5 }],
        label: 'Travel Esc',
        write: async () => { throw thrownErr; },
        verify: async () => true,
      });
      await expect(s5.flush()).rejects.toThrow();
      expect(t5.refusalStops).toHaveLength(1);
      expect(t5.boardStops).toHaveLength(0);
      expect(t5.timeoutStops).toHaveLength(0);
      expect(m5.genericStopped).not.toBeNull();
    }
  });

  it('S2A-2 / S2F-2 / S2F-3 (kills MW6-27, MW6-28): static contract failures use plain S2F-3 text with details in write log only; runtime pre-send at-once/kind guard blocks bad frames BEFORE HID boundary (rule (a) on 1st frame, rule (b) on 2nd frame)', async () => {
    const baseValid = (p0: Awaited<ReturnType<GenericMockTransport['getPerformance']>>): SyncJob => ({
      key: 'perf:0:bad',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p0 }],
      label: 'Bad job',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });

    const invalidCases: { name: string; expectDetail: RegExp; build: (p0: Awaited<ReturnType<GenericMockTransport['getPerformance']>>) => SyncJob }[] = [
      { name: 'missing kind', expectDetail: /kind/, build: (p0) => ({ ...baseValid(p0), kind: undefined }) },
      { name: 'missing targets', expectDetail: /targets/, build: (p0) => ({ ...baseValid(p0), targets: undefined }) },
      { name: 'empty targets array', expectDetail: /targets/, build: (p0) => ({ ...baseValid(p0), targets: [] }) },
      { name: 'empty targets fn', expectDetail: /targets/, build: (p0) => ({ ...baseValid(p0), targets: () => [] }) },
      { name: 'missing verify', expectDetail: /verify/, build: (p0) => ({ ...baseValid(p0), verify: undefined }) },
      { name: 'static atOnce=true on perf', expectDetail: /atOnce/, build: (p0) => ({ ...baseValid(p0), atOnce: true }) },
      {
        name: 'static atOnce=false on rgbSleep',
        expectDetail: /atOnce/,
        build: () => ({
          key: 'settings:rgbSleep',
          kind: 'rgbSleep',
          atOnce: false,
          targets: [{ target: 'rgbSleep', before: 0 }],
          label: 'Bad rgbSleep',
          write: async (t) => { await t.setRgbSleep(10); },
          verify: async (t) => (await t.getRgbSleep()) === 10,
        }),
      },
    ];

    const assertPlainContractToast = (text: string, label: string, loc: 'vi' | 'en') => {
      const expected = loc === 'vi'
        ? 'Ứng dụng gặp lỗi khi chuẩn bị lần ghi này nên không gửi gì vào bàn phím.'
        : 'The app made a mistake preparing this write, so nothing was sent to the keyboard.';
      expect(text, label).toContain(expected);
      expect(text, `${label} no field names`).not.toMatch(/\b(kind|targets|verify|atOnce)\b/);
    };

    for (const tc of invalidCases) {
      pinias.freshPinia();
      const { mock, perf0, perf1 } = await setupGeneric('g60');
      const sync = useSyncStore();
      const tracker = makeJournalTracker();
      const toast = useToast();
      for (const item of [...toast.items.value]) toast.dismiss(item.id);
      sync.setGenericHooks(tracker.hooks);

      // Alone: 0 frames (not even 02 03 01!), 0 journal entries, 0 stops, S2F-3 plain toast (vi & en), detail in write log only
      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        for (const item of [...toast.items.value]) toast.dismiss(item.id);
        const framesBefore = mock.frameLog.length;
        const logsBefore = tracker.logs.length;
        sync.enqueue(tc.build(perf0));
        await expect(sync.flush(), `${tc.name} ${loc}`).rejects.toThrow();
        expect(mock.frameLog.length, `${tc.name} ${loc}`).toBe(framesBefore);
        expect(tracker.entries, `${tc.name} ${loc}`).toHaveLength(0);
        expect(tracker.refusalStops, `${tc.name} ${loc}`).toHaveLength(0);
        expect(tracker.boardStops, `${tc.name} ${loc}`).toHaveLength(0);
        expect(mock.genericStopped, `${tc.name} ${loc}`).toBeNull();
        expect(toast.items.value.length, `${tc.name} ${loc}`).toBe(1);
        assertPlainContractToast(toast.items.value[0].text, `${tc.name} ${loc}`, loc);
        expect(tracker.logs.length, `${tc.name} ${loc} log`).toBe(logsBefore + 1);
        expect(tracker.logs.at(-1)?.detail, `${tc.name} ${loc} detail`).toMatch(tc.expectDetail);
      }
      setLocale('vi');

      // Mixed with a valid sibling job: invalid job dropped per rule (a), valid sibling committed!
      const startMixed = mock.frameLog.length;
      sync.enqueue(tc.build(perf0));
      sync.enqueue({
        key: 'perf:0:good',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,1', before: perf1 }],
        label: 'Good sibling',
        write: async (t) => { await t.setPerformance({ row: 1, col: 1 }, { ...perf1, normalPress: 1.6, normalRelease: 1.6 }); },
        verify: async (t) => (await t.getPerformance({ row: 1, col: 1 })).normalPress === 1.6,
      });
      await expect(sync.flush(), `${tc.name} mixed`).rejects.toThrow();
      expect(mock.frameLog.slice(startMixed).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02).map((e) => e.req[2]), tc.name)
        .toEqual([SAVE_GROUP.PERFORMANCE]);
      expect(tracker.activeEntries(), tc.name).toHaveLength(0);
      expect(mock.genericStopped, tc.name).toBeNull();
    }

    // S2F-2 (1, kills MW6-27): perf job whose FIRST frame is 02 0D 00 (with EVERY feature allowed in Lock 1 + Lock 2!) ->
    // 0 frames of 02 0D 00 in mock frame log, rule (a) drop with S2F-3 plain toast, detail in write log, sibling job commits!
    {
      pinias.freshPinia();
      const { mock, perf0, perf1 } = await setupGeneric('g60');
      const sleepBefore = await mock.getRgbSleep(); // populate Lock 2 rgbSleep fact so Lock 1 + Lock 2 allow 02 0D 00!
      const sync = useSyncStore();
      const tracker = makeJournalTracker();
      const toast = useToast();
      for (const item of [...toast.items.value]) toast.dismiss(item.id);
      sync.setGenericHooks(tracker.hooks);

      const startIdx = mock.frameLog.length;
      sync.enqueue({
        key: 'perf:0:rt1',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        atOnce: false,
        targets: [{ target: 'perf:1,0', before: perf0 }],
        label: 'Bad perf first',
        write: async (t) => { await t.setRgbSleep(15); },
        verify: async () => true,
      });
      sync.enqueue({
        key: 'perf:0:sibling',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,1', before: perf1 }],
        label: 'Good perf sibling',
        write: async (t) => { await t.setPerformance({ row: 1, col: 1 }, { ...perf1, normalPress: 1.6, normalRelease: 1.6 }); },
        verify: async (t) => (await t.getPerformance({ row: 1, col: 1 })).normalPress === 1.6,
      });
      await expect(sync.flush()).rejects.toThrow();

      const sent = mock.frameLog.slice(startIdx).map((e) => tagOf(e.req));
      expect(sent).not.toContain('02 0d 00'); // 02 0D 00 NEVER sent (kills MW6-27)!
      expect(sent.filter((x) => x.startsWith('02 02'))).toEqual(['02 02 02']);
      expect(await mock.getRgbSleep()).toBe(sleepBefore);
      expect(tracker.refusalStops).toHaveLength(0);
      expect(tracker.boardStops).toHaveLength(0);
      expect(tracker.activeEntries()).toHaveLength(0);
      expect(mock.genericStopped).toBeNull();
      expect(toast.items.value).toHaveLength(1);
      assertPlainContractToast(toast.items.value[0].text, 'S2F-2 perf first', 'vi');
      const refusedLog = tracker.logs.find((l) => l.result === 'refused');
      expect(refusedLog?.detail).toMatch(/rgbSleep.*perf/);
    }

    // S2F-2 (2, kills MW6-27): perf job whose SECOND frame is 02 0D 00 ->
    // ONLY the first frame (04 02) in mock frame log, 02 0D 00 NOT sent, rule (b) session stop with (b) toast, entry stays stray!
    {
      pinias.freshPinia();
      const { mock, perf0 } = await setupGeneric('g60');
      const sleepBefore = await mock.getRgbSleep();
      const sync = useSyncStore();
      const tracker = makeJournalTracker();
      const toast = useToast();
      for (const item of [...toast.items.value]) toast.dismiss(item.id);
      sync.setGenericHooks(tracker.hooks);

      const startIdx = mock.frameLog.length;
      sync.enqueue({
        key: 'perf:0:rt2',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        atOnce: false,
        targets: [{ target: 'perf:1,0', before: perf0 }],
        label: 'Bad perf second',
        write: async (t) => {
          await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 });
          await t.setRgbSleep(15); // 2nd frame refused BEFORE reaching HID boundary!
        },
        verify: async () => true,
      });
      await expect(sync.flush()).rejects.toThrow(tr('mkbw.stop.refusalSessionToast', { what: 'Bad perf second' }));

      const sent = mock.frameLog.slice(startIdx).map((e) => tagOf(e.req));
      expect(sent).toEqual(['02 03 01', '04 02']); // ONLY the first write frame; NO 02 0D 00, NO 02 02!
      expect(await mock.getRgbSleep()).toBe(sleepBefore);
      expect(tracker.refusalStops).toHaveLength(1);
      expect(tracker.boardStops).toHaveLength(0);
      expect(tracker.activeEntries()).toHaveLength(1);
      expect(tracker.activeEntries()[0].state).toBe('stray');
      expect(mock.genericStopped).toBe(tr('mkbw.stop.refusalSessionToast', { what: 'Bad perf second' }));
      expect(tracker.logs.at(-1)?.detail).toMatch(/rgbSleep.*perf/);
    }

    // S2F-2 (3, kills MW6-27 & MW6-28): rgbSleep job sending 02 03 04 (another at-once kind!) AND rgbSleep sending 04 02 ->
    // refused BEFORE sending (0 frames in mock frame log), rule (a) on 1st frame, rule (b) on 2nd frame!
    {
      pinias.freshPinia();
      const { mock, perf0 } = await setupGeneric('g60');
      const sleepBefore = await mock.getRgbSleep();
      const nameBefore = await mock.getProfileName(0); // populate Lock 2 profileName fact so Lock 1 + Lock 2 allow 02 03 04!
      const sync = useSyncStore();
      const tracker = makeJournalTracker();
      const toast = useToast();
      for (const item of [...toast.items.value]) toast.dismiss(item.id);
      sync.setGenericHooks(tracker.hooks);

      // 3a. rgbSleep job sending 02 03 04 as 1st frame -> 0 frames sent, rule (a) (kills MW6-28!)
      const start3a = mock.frameLog.length;
      sync.enqueue({
        key: 'settings:rgbSleep:badName',
        kind: 'rgbSleep',
        atOnce: true,
        targets: [{ target: 'rgbSleep', before: sleepBefore }],
        label: 'Bad rgbSleep name',
        write: async (t) => { await t.setProfileName(0, 'Hijack'); },
        verify: async () => true,
      });
      await expect(sync.flush()).rejects.toThrow();
      expect(mock.frameLog.slice(start3a)).toEqual([]); // 0 frames sent!
      expect(await mock.getProfileName(0)).toBe(nameBefore);
      expect(tracker.refusalStops).toHaveLength(0);
      expect(tracker.activeEntries()).toHaveLength(0);
      expect(mock.genericStopped).toBeNull();
      assertPlainContractToast(toast.items.value[0].text, 'S2F-2 rgbSleep->profileName', 'vi');
      expect(tracker.logs.at(-1)?.detail).toMatch(/profileName.*rgbSleep/);

      // 3b. rgbSleep job sending 04 02 as 1st frame -> 0 frames sent, rule (a)
      for (const item of [...toast.items.value]) toast.dismiss(item.id);
      const start3b = mock.frameLog.length;
      sync.enqueue({
        key: 'settings:rgbSleep:badPerf',
        kind: 'rgbSleep',
        atOnce: true,
        targets: [{ target: 'rgbSleep', before: sleepBefore }],
        label: 'Bad rgbSleep perf',
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
        verify: async () => true,
      });
      await expect(sync.flush()).rejects.toThrow();
      expect(mock.frameLog.slice(start3b)).toEqual([]);
      expect(tracker.refusalStops).toHaveLength(0);
      expect(mock.genericStopped).toBeNull();

      // 3c. rgbSleep job sending valid 02 0D 00 first, then 02 03 04 second -> ONLY 02 0D 00 sent, rule (b) session stop!
      const start3c = mock.frameLog.length;
      sync.enqueue({
        key: 'settings:rgbSleep:secondName',
        kind: 'rgbSleep',
        atOnce: true,
        targets: [{ target: 'rgbSleep', before: sleepBefore }],
        label: 'Bad rgbSleep 2nd',
        write: async (t) => {
          await t.setRgbSleep(20);
          await t.setProfileName(0, 'Hijack2');
        },
        verify: async () => true,
      });
      await expect(sync.flush()).rejects.toThrow(tr('mkbw.stop.refusalSessionToast', { what: 'Bad rgbSleep 2nd' }));
      expect(mock.frameLog.slice(start3c).map((e) => tagOf(e.req))).toEqual(['02 0d 00']);
      expect(await mock.getProfileName(0)).toBe(nameBefore);
      expect(tracker.refusalStops).toHaveLength(1);
      expect(tracker.activeEntries()[0].state).toBe('differs');
    }
  });

  it('S2A-3 (MW6-23): step-1 02 03 01 timeout drops unwritten with drop toast, no stop, no WR7 count (miss still counted); step-1 NoEchoError calls onStep1NoEcho and drops profile jobs with WR10 notice and no stop', async () => {
    // 1. Step-1 timeout
    const { mock, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    const toast = useToast();
    for (const item of [...toast.items.value]) toast.dismiss(item.id);
    sync.setGenericHooks(tracker.hooks);

    mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01 ? null : undefined));
    const timeoutsBefore = mock.stats.timeouts;
    const startIdx = mock.frameLog.length;

    vi.clearAllTimers();
    vi.useFakeTimers();
    try {
      sync.enqueue({
        key: 'perf:0:0',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,0', before: perf0 }],
        label: 'Travel Esc',
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
        verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
      });
      expect(await advanceUntilSettled(sync.flush().catch((e: unknown) => e))).toBeInstanceOf(Error);
    } finally {
      fakeProfilePollInterval();
    }

    expect(mock.frameLog.slice(startIdx).map((e) => tagOf(e.req))).toEqual(['02 03 01']);
    expect(tracker.entries).toHaveLength(0);
    expect(tracker.timeoutStops).toHaveLength(0); // kills MW6-23
    expect(tracker.boardStops).toHaveLength(0);
    expect(tracker.refusalStops).toHaveLength(0);
    expect(mock.genericStopped).toBeNull();
    expect(mock.stats.timeouts).toBe(timeoutsBefore + 1);
    expect(toast.items.value).toHaveLength(1);

    // 2. Step-1 NoEchoError
    pinias.freshPinia();
    const { mock: m2, perf0: p2 } = await setupGeneric('g60');
    const s2 = useSyncStore();
    const tr2 = makeJournalTracker();
    s2.setGenericHooks(tr2.hooks);
    m2.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01 ? [0x02, 0x03, 0xfe, 0] : undefined));
    const start2 = m2.frameLog.length;

    s2.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p2 }],
      label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p2, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async () => true,
    });
    await expect(s2.flush()).rejects.toThrow(tr('mkbw.feat.noEcho', { cmd: '02 03 01' }));
    expect(m2.frameLog.slice(start2).map((e) => tagOf(e.req))).toEqual(['02 03 01']);
    expect(tr2.step1NoEchos).toBe(1);
    expect(tr2.entries).toHaveLength(0);
    expect(tr2.boardStops).toHaveLength(0);
    expect(tr2.timeoutStops).toHaveLength(0);
    expect(tr2.refusalStops).toHaveLength(0);
    expect(m2.genericStopped).toBeNull();
  });

  it('KS1 rule 5 (MW9-12): WritesDeniedError leaves NO trace (0 frames, 0 journal entries, 0 stops, 0 timeout counts, 0 write logs, null lastError/lastProblem)', async () => {
    const { mock, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    const toast = useToast();
    for (const item of [...toast.items.value]) toast.dismiss(item.id);
    const onDrop = vi.fn();

    sync.setGenericHooks({
      ...tracker.hooks,
      beforeBatch: () => { throw new WritesDeniedError({ board: '00f00001', reason: 'killed', since: '0.3.2' }); },
    });

    const framesBefore = mock.frameLog.length;
    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'Travel Esc',
      onDrop,
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async () => true,
    });

    await expect(sync.flush()).rejects.toThrow(deniedText({ board: '00f00001', reason: 'killed', since: '0.3.2' }));
    expect(mock.frameLog.length).toBe(framesBefore);
    expect(tracker.entries).toHaveLength(0);
    expect(tracker.boardStops).toHaveLength(0);
    expect(tracker.timeoutStops).toHaveLength(0);
    expect(tracker.logs).toHaveLength(0);
    expect(mock.genericStopped).toBeNull();
    expect(sync.lastError).toBeNull();
    expect(sync.lastProblem).toBeNull();
    expect(toast.items.value).toHaveLength(0);
    expect(onDrop).toHaveBeenCalledTimes(1);
  });

  it('F4 mid-batch: step 1 drops unwritten, step 4 stops without commit (stray), step 6 stops after commit (uncertain)', async () => {
    // (a) Step 1: switched before first write
    const { device: d1, mock: m1, perf0: p1 } = await setupGeneric('g60');
    const s1 = useSyncStore();
    const t1 = makeJournalTracker();
    s1.setGenericHooks(t1.hooks);
    m1.setHardwareProfile(1);
    const w1 = vi.fn(async () => undefined);
    s1.enqueue({
      key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p1 }], label: 'Travel Esc', write: w1, verify: async () => true,
    });
    await expect(s1.flush()).rejects.toThrow();
    expect(w1).not.toHaveBeenCalled();
    expect(t1.entries).toHaveLength(0);
    expect(t1.f4Stops).toHaveLength(0);
    expect(d1.activeProfile).toBe(1);

    // (b) Step 4: switched after job read-back, before commit
    pinias.freshPinia();
    const { device: d2, mock: m2, perf0: p2 } = await setupGeneric('g60');
    const s2 = useSyncStore();
    const t2 = makeJournalTracker();
    s2.setGenericHooks(t2.hooks);
    const start2 = m2.frameLog.length;
    s2.enqueue({
      key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p2 }], label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p2, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => {
        const ok = (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5;
        m2.setHardwareProfile(2); // switches before step 4's 02 03 01
        return ok;
      },
    });
    await expect(s2.flush()).rejects.toThrow('f4-stop:beforeCommit:2');
    expect(m2.frameLog.slice(start2).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toEqual([]);
    expect(t2.activeEntries()[0].state).toBe('stray');
    expect(t2.f4Stops).toEqual([{ newProfile: 2, phase: 'beforeCommit' }]);
    expect(m2.genericStopped).not.toBeNull();
    expect(d2.activeProfile).toBe(2);

    // (c) Step 6: switched after commit, before step 6 02 03 01
    pinias.freshPinia();
    const { device: d3, mock: m3, perf0: p3 } = await setupGeneric('g60');
    const s3 = useSyncStore();
    const t3 = makeJournalTracker();
    s3.setGenericHooks(t3.hooks);
    const origCommit = m3.commit.bind(m3);
    vi.spyOn(m3, 'commit').mockImplementation(async (g) => {
      await origCommit(g);
      m3.setHardwareProfile(3); // switches right after commit, before step 6
    });
    s3.enqueue({
      key: 'perf:0:0', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf',
      targets: [{ target: 'perf:1,0', before: p3 }], label: 'Travel Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p3, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    await expect(s3.flush()).rejects.toThrow('f4-stop:afterCommit:3');
    expect(t3.activeEntries()[0].state).toBe('uncertain');
    expect(t3.f4Stops).toEqual([{ newProfile: 3, phase: 'afterCommit' }]);
    expect(m3.genericStopped).not.toBeNull();
    expect(d3.activeProfile).toBe(3);
  });

  it('KS3f b (MW9-20): GenericIdentityChangedError between job 1 and job 2 of one commit group keeps both writing entries, 0 frames for job 2, no 02 02, no stop/count, closes with error.protocolUnknown, replug restores RAM', async () => {
    const { device, mock, perf0, perf1 } = await setupGeneric('g60', { quirks: { secondBoard: '00f00099' } });
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    sync.setGenericHooks(tracker.hooks);

    const startIdx = mock.frameLog.length;
    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'Travel Esc',
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 });
      },
      verify: async (t) => {
        const ok = (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5;
        // Queue an interleaved 01 02 right between job 1 (after ackReadBack) and job 2's 04 02 (carryover item 6)
        void t.getDeviceInfo().catch(() => undefined);
        return ok;
      },
    });
    sync.enqueue({
      key: 'perf:0:1',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,1', before: perf1 }],
      label: 'Travel 1',
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 1 }, { ...perf1, normalPress: 1.6, normalRelease: 1.6 });
      },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 1 })).normalPress === 1.6,
    });

    await expect(sync.flush()).rejects.toThrow();

    const batchFrames = mock.frameLog.slice(startIdx).map((e) => tagOf(e.req));
    // Job 1 wrote + read back, then 01 02 marked transport; job 2 sent 0 frames; 0 commit frames
    expect(batchFrames).toEqual(['02 03 01', '04 02', '04 01', '01 02']);
    expect(batchFrames.filter((x) => x.startsWith('02 02'))).toEqual([]);

    // Both entries remain 'writing' and were NEVER removed or mutated to stray/stop
    expect(tracker.entries).toHaveLength(2);
    expect(tracker.entries.map((e) => [e.state, e.removed])).toEqual([
      ['writing', false],
      ['writing', false],
    ]);
    expect(tracker.hooks.journalUpdate).not.toHaveBeenCalled();
    expect(tracker.hooks.journalRemove).not.toHaveBeenCalled();
    expect(tracker.boardStops).toHaveLength(0);
    expect(tracker.timeoutStops).toHaveLength(0);
    expect(mock.genericStopped).toBeNull();
    // Connection closed via closeAfterTimeouts with error.protocolUnknown
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(mock.connected).toBe(false);

    // After replug(), job 1's uncommitted write is gone from RAM and both targets equal their `before`
    const replugged = mock.replug({ quirks: {} });
    await replugged.getDeviceInfo();
    await replugged.getProtocolVersion();
    replugged.setSupport('generic');
    expect((await replugged.getPerformance({ row: 1, col: 0 })).normalPress).toBe(perf0.normalPress);
    expect((await replugged.getPerformance({ row: 1, col: 1 })).normalPress).toBe(perf1.normalPress);
  });

  it('KS3f b between two restore phases keeps writing entry, sends 0 frames in phase 2, sets no stop, closes with error.protocolUnknown', async () => {
    const { device, mock, perf0, perf1 } = await setupGeneric('g60', { quirks: { secondBoard: '00f00099' } });
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    sync.setGenericHooks(tracker.hooks);

    const phase1Job: SyncJob = {
      key: 'restore:perf:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'Restore Esc',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    };
    const phase2Job: SyncJob = {
      key: 'restore:perf:1',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,1', before: perf1 }],
      label: 'Restore 1',
      write: async (t) => { await t.setPerformance({ row: 1, col: 1 }, { ...perf1, normalPress: 1.6, normalRelease: 1.6 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 1 })).normalPress === 1.6,
    };

    // Phase 1 succeeds
    expect(await sync.runGenericBatch([phase1Job], { mode: 'restore' })).toBe(true);
    expect(tracker.activeEntries()).toHaveLength(0);

    // Drift lands between phase 1 and phase 2
    await mock.getDeviceInfo().catch(() => undefined);
    const framesAtMark = mock.frameLog.length;

    // Phase 2 runs into the mark: 0 frames sent, no stop record, closes connection with error.protocolUnknown
    expect(await sync.runGenericBatch([phase2Job], { mode: 'restore' })).toBe(false);
    expect(mock.frameLog.length).toBe(framesAtMark);
    expect(tracker.boardStops).toHaveLength(0);
    expect(tracker.timeoutStops).toHaveLength(0);
    expect(mock.genericStopped).toBeNull();
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(mock.connected).toBe(false);
  });

  it('H4b / S2A-4 skipCommit: works under MODE=development (keeps journal open, sends 0 commits), and is ignored under MODE=test and MODE=production (commits 02 02 and clears journal)', async () => {
    // 1. Under development: skipCommit skips step 4–7 and keeps the journal entry open
    vi.stubEnv('MODE', 'development');
    const { mock, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const tracker = makeJournalTracker();
    sync.setGenericHooks(tracker.hooks);

    const startIdx = mock.frameLog.length;
    const ok = await sync.runGenericBatch([{
      key: 'h4b:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      label: 'H4b writeNoCommit',
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    }], { skipCommit: true });

    expect(ok).toBe(true);
    expect(mock.frameLog.slice(startIdx).map((e) => tagOf(e.req))).toEqual(['02 03 01', '04 02', '04 01']);
    expect(tracker.activeEntries()).toHaveLength(1);
    expect(tracker.activeEntries()[0].state).toBe('writing');

    // 2. Under test and production: skipCommit: true is ignored -> commits 02 02 02 and clears journal
    for (const mode of ['test', 'production'] as const) {
      vi.stubEnv('MODE', mode);
      pinias.freshPinia();
      const { mock: mMode, perf0: pMode } = await setupGeneric('g60');
      const sMode = useSyncStore();
      const trMode = makeJournalTracker();
      sMode.setGenericHooks(trMode.hooks);

      const startMode = mMode.frameLog.length;
      const okMode = await sMode.runGenericBatch([{
        key: 'h4b:0',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,0', before: pMode }],
        label: 'H4b ignored',
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...pMode, normalPress: 1.5, normalRelease: 1.5 }); },
        verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
      }], { skipCommit: true });

      expect(okMode, mode).toBe(true);
      expect(mMode.frameLog.slice(startMode).map((e) => tagOf(e.req)), mode).toEqual([
        '02 03 01', '04 02', '04 01', '02 03 01', '02 02 02', '02 03 01',
      ]);
      expect(trMode.activeEntries(), mode).toHaveLength(0);
    }
  });
});
