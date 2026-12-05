// MKB-W Phase C4a — runner primitives for restore: onJobDrop + DropSource (v6.25, v6.26 V25-1/V25-2, v6.27, v6.39),
// BatchOutcome.source, step-5 commit groupEntry-first drop, board stop sentence (v6.44), and enqueueRefusal queue gate (v6.27 V26-1).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getActivePinia, type Pinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  GenericMockTransport, SAVE_GROUP, TransportTimeoutError,
} from '../src/protocol';
import type { GenericMockName, GenericMockOptions, LightingBase, Performance } from '../src/protocol';
import { NoEchoError, WritesDeniedError } from '../src/protocol/client';
import type { WriteKind } from '../src/protocol/genericWrite';
import { deniedText } from '../src/lib/deniedText';
import { MkbwSentenceError } from '../src/lib/readErrorText';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import { JournalSaveError, PermanentSyncError, useSyncStore } from '../src/stores/sync';
import type { BatchOutcome, DropSource, GenericBatchHooks, SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

const pinias = createPiniaTracker();
const handGrantPinias: Pinia[] = [];

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

async function setupGeneric(name: GenericMockName = 'g60', opts: GenericMockOptions = {}, checkNoMkbw = true) {
  const active = getActivePinia();
  if (checkNoMkbw && active) handGrantPinias.push(active);
  const device = useDeviceStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mock.getLightingAreas();
  const lightBase = await mock.getLightingBase(0);
  await mock.getPalette(0);
  const rgbSleep = await mock.getRgbSleep();
  const perf0 = await mock.getPerformance({ row: 1, col: 0 });
  const perf1 = await mock.getPerformance({ row: 1, col: 1 });
  const perf2 = await mock.getPerformance({ row: 1, col: 2 });
  const key0 = await mock.getKeycode({ row: 1, col: 0 }, 0);
  mock.grantGenericWrites(ALL_KINDS);
  return { device, mock, lightBase, rgbSleep, perf0, perf1, perf2, key0 };
}

async function connectAndEnableMkbw(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, sync, mkbw, mock };
}

function makePerfJob(
  row: number,
  col: number,
  before: Performance,
  nextPressMm: number,
  opts: {
    profile?: number;
    label?: string;
    key?: string;
    write?: SyncJob['write'];
    verify?: SyncJob['verify'];
    onDrop?: (reason: string) => void;
  } = {},
): SyncJob {
  const next: Performance = { ...before, normalPress: nextPressMm, normalRelease: nextPressMm };
  const profile = opts.profile ?? 0;
  return {
    key: opts.key ?? `perf:${profile}:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: opts.label ?? `hành trình phím ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: opts.write ?? (async (t) => { await t.setPerformance({ row, col }, next); }),
    verify: opts.verify ?? (async (t) => perfRecordEqual(await t.getPerformance({ row, col }), next)),
    ...(opts.onDrop ? { onDrop: opts.onDrop } : {}),
  };
}

function makeLightBaseJob(before: LightingBase, brightness: number, label = 'cài đặt vùng đèn 1'): SyncJob {
  const next: LightingBase = { ...before, brightness };
  return {
    key: 'light:base:0:0',
    group: SAVE_GROUP.LIGHTING,
    profile: 0,
    kind: 'lightBase',
    label,
    targets: [{ target: 'lightBase:0', before }],
    write: async (t) => { await t.setLightingBase(next); },
    verify: async (t) => (await t.getLightingBase(0)).brightness === brightness,
  };
}

function makeKeymapJob(row: number, col: number, before: number, nextCode: number, label = 'keymap lớp 1, phím Esc'): SyncJob {
  return {
    key: `keymap:0:${row},${col}`,
    group: SAVE_GROUP.LAYOUT,
    profile: 0,
    kind: 'keymap',
    label,
    targets: [{ target: `keymap:0:${row},${col}`, before }],
    write: async (t) => { await t.setKeycode({ row, col }, nextCode, 0); },
    verify: async (t) => (await t.getKeycode({ row, col }, 0)) === nextCode,
  };
}

function makeRgbSleepJob(before: number, nextMinutes: number, label = 'thời gian tắt đèn RGB'): SyncJob {
  return {
    key: 'settings:rgbSleep',
    kind: 'rgbSleep',
    atOnce: true,
    label,
    targets: [{ target: 'rgbSleep', before }],
    write: async (t) => { await t.setRgbSleep(nextMinutes); },
    verify: async (t) => (await t.getRgbSleep()) === nextMinutes,
  };
}

function freshOutcome(): BatchOutcome {
  return { reported: false, text: '', source: 'other' };
}

async function resetEnv(): Promise<void> {
  for (const pinia of handGrantPinias.splice(0)) {
    expect('mkbw' in pinia.state.value).toBe(false);
  }
  await pinias.disconnectAll();
  pinias.freshPinia();
  clearToasts();
  localStorage.clear();
  setLocale('vi');
}

beforeEach(() => {
  installLocks();
  fakeProfilePollInterval();
  clearToasts();
  handGrantPinias.length = 0;
  pinias.freshPinia();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  try {
    for (const pinia of handGrantPinias.splice(0)) {
      expect('mkbw' in pinia.state.value).toBe(false);
    }
  } finally {
    await pinias.disconnectAll();
    vi.useRealTimers();
    removeLocks();
    clearToasts();
    vi.restoreAllMocks();
    localStorage.clear();
    setLocale('vi');
  }
});

/** C4A-R1 (v6.39): a false end with no stop returns summarize(problems), the shared sync.failed phrase: source 'other'. */
function expectSummaryEnd(o: BatchOutcome): void {
  expect(o.text.startsWith(tr('sync.failed', { labels: '' }))).toBe(true);
  expect(o.source).toBe('other');
}

describe('MKB-W C4a runner primitives (onJobDrop, DropSource, step-5, v6.44 boardStop, queue gate)', () => {
  it('T1: rule (a) other-profile drop tags otherProfile on onJobDrop and BatchOutcome', async () => {
    const { perf0, perf1 } = await setupGeneric('g60');
    const sync = useSyncStore();

    // (a) Pre-step-0 other-profile filter (only job in batch -> outcome text is its drop summary)
    const onJobDrop1 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome1 = freshOutcome();
    const jobOther = makePerfJob(1, 0, perf0, 1.5, { profile: 1, label: 'hành trình phím Esc' });
    const ok1 = await sync.runGenericBatch([jobOther], { mode: 'restore', onJobDrop: onJobDrop1, outcome: outcome1 });

    expect(ok1).toBe(false);
    expect(onJobDrop1).toHaveBeenCalledTimes(1);
    expect(onJobDrop1).toHaveBeenCalledWith('hành trình phím Esc', tr('sync.otherProfile'), 'otherProfile');
    expect(outcome1.reported).toBe(true);
    expect(outcome1.text).toContain(tr('sync.otherProfile'));
    expectSummaryEnd(outcome1); // C4A-R1: was 'otherProfile'

    // (b) Step-1 keyboard switched profile on its own (guard.moved !== null) -> otherProfile
    await resetEnv();
    const { mock: mock2, perf0: p2 } = await setupGeneric('g60');
    const sync2 = useSyncStore();
    vi.spyOn(mock2, 'getActiveProfile').mockResolvedValueOnce(2);
    const onJobDrop2 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome2 = freshOutcome();
    const jobMoved = makePerfJob(1, 0, p2, 1.5, { profile: 0, label: 'hành trình phím Tab' });
    const ok2 = await sync2.runGenericBatch([jobMoved], { mode: 'restore', onJobDrop: onJobDrop2, outcome: outcome2 });

    expect(ok2).toBe(false);
    expect(onJobDrop2).toHaveBeenCalledTimes(1);
    expect(onJobDrop2).toHaveBeenCalledWith('hành trình phím Tab', tr('sync.keyboardChangedProfile'), 'otherProfile');
    expectSummaryEnd(outcome2); // C4A-R1: was 'otherProfile'

    // (c) One other-profile job + one valid current-profile job -> only the other-profile job drops with otherProfile
    await resetEnv();
    const { perf0: p3, perf1: p3b } = await setupGeneric('g60');
    const sync3 = useSyncStore();
    const onJobDrop3 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome3 = freshOutcome();
    const ok3 = await sync3.runGenericBatch([
      makePerfJob(1, 0, p3, 1.5, { profile: 1, label: 'hành trình phím Q' }),
      makePerfJob(1, 1, p3b, perf1.normalPress === 1.6 ? 1.7 : 1.6, { profile: 0, label: 'hành trình phím W' }),
    ], { mode: 'restore', onJobDrop: onJobDrop3, outcome: outcome3 });

    expect(ok3).toBe(false);
    expect(onJobDrop3).toHaveBeenCalledTimes(1);
    expect(onJobDrop3).toHaveBeenCalledWith('hành trình phím Q', tr('sync.otherProfile'), 'otherProfile');
    expectSummaryEnd(outcome3); // C4A-R1: was 'otherProfile'
  });

  it('T2: step-1 02 03 01 TransportTimeoutError gives timeout; step-1 non-timeout error gives other', async () => {
    const { mock, perf0, perf1 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const onTimeoutStop = vi.fn(() => 'should-not-run');
    const onBoardStop = vi.fn(() => 'should-not-run');
    sync.setGenericHooks({ onTimeoutStop, onBoardStop });

    // (a) TransportTimeoutError in step-1 -> every runnable job dropped with 'timeout', no stop set
    const timeoutErr = new TransportTimeoutError([0x02, 0x03, 0x01]);
    vi.spyOn(mock, 'getActiveProfile').mockRejectedValueOnce(timeoutErr);
    const onJobDropTimeout = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeTimeout = freshOutcome();
    const okTimeout = await sync.runGenericBatch([
      makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím Esc' }),
      makePerfJob(1, 1, perf1, 1.6, { label: 'hành trình phím 1' }),
    ], { mode: 'restore', onJobDrop: onJobDropTimeout, outcome: outcomeTimeout });

    expect(okTimeout).toBe(false);
    expect(onTimeoutStop).not.toHaveBeenCalled();
    expect(onBoardStop).not.toHaveBeenCalled();
    expect(mock.genericStopped).toBeNull();
    expect(onJobDropTimeout.mock.calls).toEqual([
      ['hành trình phím Esc', timeoutErr.message, 'timeout'],
      ['hành trình phím 1', timeoutErr.message, 'timeout'],
    ]);
    expect(outcomeTimeout.reported).toBe(true);
    expect(outcomeTimeout.text).toBe(timeoutErr.message);
    expect(outcomeTimeout.source).toBe('timeout');

    // (b) Step-1 non-timeout error (e.g. sendReport rejects with plain Error) -> 'other', no stop set
    const sendErr = new Error('Failed to write the report.');
    vi.spyOn(mock, 'getActiveProfile').mockRejectedValueOnce(sendErr);
    const onJobDropOther = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeOther = freshOutcome();
    const okOther = await sync.runGenericBatch([
      makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím Esc' }),
      makePerfJob(1, 1, perf1, 1.6, { label: 'hành trình phím 1' }),
    ], { mode: 'restore', onJobDrop: onJobDropOther, outcome: outcomeOther });

    expect(okOther).toBe(false);
    expect(onTimeoutStop).not.toHaveBeenCalled();
    expect(onBoardStop).not.toHaveBeenCalled();
    expect(mock.genericStopped).toBeNull();
    expect(onJobDropOther.mock.calls).toEqual([
      ['hành trình phím Esc', sendErr.message, 'other'],
      ['hành trình phím 1', sendErr.message, 'other'],
    ]);
    expect(outcomeOther.reported).toBe(true);
    expect(outcomeOther.text).toBe(sendErr.message);
    expect(outcomeOther.source).toBe('other');
  });

  it('T3: contract refusal, lock-2 refusal, WR10 address text, and job-row refusal tag own', async () => {
    const { perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();

    // (a) Contract refusal: missing verify before step 1 -> 'own'
    const onJobDropContract = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeContract = freshOutcome();
    const badContractJob: SyncJob = {
      key: 'perf:0:bad',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'hành trình phím Esc',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      write: async () => undefined,
      // verify intentionally omitted
    };
    const okContract = await sync.runGenericBatch([badContractJob], {
      mode: 'restore',
      onJobDrop: onJobDropContract,
      outcome: outcomeContract,
    });
    expect(okContract).toBe(false);
    expect(onJobDropContract).toHaveBeenCalledWith('hành trình phím Esc', tr('mkbw.contract.refused'), 'own');
    expectSummaryEnd(outcomeContract); // C4A-R1: was 'own'

    // (b) Send-path contract refusal (undeclared target in frame, 0 frames sent) -> 'own'
    const onJobDropSendContract = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeSendContract = freshOutcome();
    const wrongTargetJob: SyncJob = {
      key: 'perf:0:wrong-target',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'hành trình phím 1',
      targets: [{ target: 'perf:1,1', before: perf0 }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async () => true,
    };
    const okSendContract = await sync.runGenericBatch([wrongTargetJob], {
      mode: 'restore',
      onJobDrop: onJobDropSendContract,
      outcome: outcomeSendContract,
    });
    expect(okSendContract).toBe(false);
    expect(onJobDropSendContract).toHaveBeenCalledWith('hành trình phím 1', tr('mkbw.contract.refused'), 'own');
    expectSummaryEnd(outcomeSendContract); // C4A-R1: was 'own'

    // (c) Lock-2 refusal (out-of-range travel 5.0 mm -> mkbw.contract.refused) -> 'own'
    const onJobDropLock2 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeLock2 = freshOutcome();
    const outOfRangeJob = makePerfJob(1, 0, perf0, 5.0, { label: 'hành trình phím 2' });
    const okLock2 = await sync.runGenericBatch([outOfRangeJob], {
      mode: 'restore',
      onJobDrop: onJobDropLock2,
      outcome: outcomeLock2,
    });
    expect(okLock2).toBe(false);
    expect(onJobDropLock2).toHaveBeenCalledWith('hành trình phím 2', tr('mkbw.contract.refused'), 'own');
    expectSummaryEnd(outcomeLock2); // C4A-R1: was 'own'

    // (d) Lock-2 refusal with WR10 addressFailureText -> 'own'
    const wr10Text = tr('mkbw.feat.noEcho', { cmd: '02 0C 00' });
    sync.setGenericHooks({ addressFailureText: () => wr10Text });
    const onJobDropWr10 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeWr10 = freshOutcome();
    const okWr10 = await sync.runGenericBatch([makePerfJob(1, 0, perf0, 5.0, { label: 'hành trình phím 3' })], {
      mode: 'restore',
      onJobDrop: onJobDropWr10,
      outcome: outcomeWr10,
    });
    expect(okWr10).toBe(false);
    expect(onJobDropWr10).toHaveBeenCalledWith('hành trình phím 3', wr10Text, 'own');
    expectSummaryEnd(outcomeWr10); // C4A-R1: was 'own'

    // (e) Edit-mode checkJobRow refusal -> 'own'
    const rowReason = tr('mkbw.feat.perfRange');
    sync.setGenericHooks({ checkJobRow: () => rowReason });
    const onJobDropRow = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeRow = freshOutcome();
    const okRow = await sync.runGenericBatch([makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím 4' })], {
      mode: 'edit',
      onJobDrop: onJobDropRow,
      outcome: outcomeRow,
    });
    expect(okRow).toBe(false);
    expect(onJobDropRow).toHaveBeenCalledWith('hành trình phím 4', rowReason, 'own');
    expectSummaryEnd(outcomeRow); // C4A-R1: was 'own'

    // (f) Contract atOnce mismatch -> 'own', and step-1 NoEchoError (WR10 02 03 01) -> 'own'
    sync.setGenericHooks({});
    const onJobDropAtOnce = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeAtOnce = freshOutcome();
    const badAtOnceJob: SyncJob = {
      ...makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím 5' }),
      atOnce: true, // perf is onCommit, not atOnce
    };
    expect(await sync.runGenericBatch([badAtOnceJob], {
      mode: 'restore',
      onJobDrop: onJobDropAtOnce,
      outcome: outcomeAtOnce,
    })).toBe(false);
    expect(onJobDropAtOnce).toHaveBeenCalledWith('hành trình phím 5', tr('mkbw.contract.refused'), 'own');
    expectSummaryEnd(outcomeAtOnce); // C4A-R1: was 'own'

    await resetEnv();
    const { mock: mockNoEcho, perf0: pNoEcho } = await setupGeneric('g60');
    const syncNoEcho = useSyncStore();
    vi.spyOn(mockNoEcho, 'getActiveProfile').mockRejectedValueOnce(new NoEchoError([0x02, 0x03, 0x01], [0x02, 0x03, 0x00]));
    const onJobDropNoEcho = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeNoEcho = freshOutcome();
    expect(await syncNoEcho.runGenericBatch([makePerfJob(1, 0, pNoEcho, 1.5, { label: 'hành trình phím 6' })], {
      mode: 'restore',
      onJobDrop: onJobDropNoEcho,
      outcome: outcomeNoEcho,
    })).toBe(false);
    expect(onJobDropNoEcho).toHaveBeenCalledWith('hành trình phím 6', tr('mkbw.feat.noEcho', { cmd: '02 03 01' }), 'own');
    expectSummaryEnd(outcomeNoEcho); // C4A-R1: was 'own'
  });

  it('T4: readback mismatch board stop stores and returns mkbw.stop.boardToast (own); throwing or non-string hook falls back to raw (other)', async () => {
    // (a) Real mkbw store hooks: mismatch sets boardStop.reason, E7.reason, outcome.text, sync.lastError, and onJobDrop to boardToast ('own')
    const { device, sync, mkbw, mock } = await connectAndEnableMkbw('g60', { quirks: { mismatchOn: '04 02' } });
    const perf0 = await mock.getPerformance({ row: 1, col: 0 });
    const perf1 = await mock.getPerformance({ row: 1, col: 1 });
    const job1 = makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím Esc' });
    const job2 = makePerfJob(1, 1, perf1, perf1.normalPress === 1.6 ? 2.1 : 1.6, { label: 'hành trình phím 1' });

    const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome = freshOutcome();
    const ok = await sync.runGenericBatch([job1, job2], { mode: 'restore', onJobDrop, outcome });

    const expectedToast = tr('mkbw.stop.boardToast', { name: device.displayName, what: job1.label });
    expect(ok).toBe(false);
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.boardStop!.reason).toBe(expectedToast);
    expect(mkbw.boardStop!.reason).not.toBe(tr('sync.verifyMismatch'));
    const e7 = mkbw.globalChecks.find((c) => c.id === 'E7')!;
    expect(e7.ok).toBe(false);
    expect(e7.reason).toBe(expectedToast);
    expect(outcome.reported).toBe(true);
    expect(outcome.text).toBe(expectedToast);
    expect(outcome.source).toBe('own');
    expect(sync.lastError).toBe(expectedToast);
    expect(onJobDrop.mock.calls).toEqual([
      [job1.label, expectedToast, 'own'],
      [job2.label, expectedToast, 'own'],
    ]);

    // (b) Throwing onBoardStop hook: falls back to raw reason with 'other', shows stop toast (V35-2), revokes grant
    await resetEnv();
    const { mock: mockThrow, perf0: pThrow } = await setupGeneric('g60', { quirks: { mismatchOn: '04 02' } });
    const syncThrow = useSyncStore();
    syncThrow.setGenericHooks({
      onBoardStop: () => { throw new Error('hook-boom'); },
    });
    const onJobDropThrow = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeThrow = freshOutcome();
    const jobThrow = makePerfJob(1, 0, pThrow, pThrow.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím A' });
    const okThrow = await syncThrow.runGenericBatch([jobThrow], {
      mode: 'restore',
      onJobDrop: onJobDropThrow,
      outcome: outcomeThrow,
    });

    const rawMismatch = tr('sync.verifyMismatch');
    expect(okThrow).toBe(false);
    expect(onJobDropThrow).toHaveBeenCalledTimes(1);
    expect(onJobDropThrow).toHaveBeenCalledWith(jobThrow.label, rawMismatch, 'other');
    expect(outcomeThrow.reported).toBe(true);
    expect(outcomeThrow.text).toBe(rawMismatch);
    expect(outcomeThrow.source).toBe('other');
    expect(syncThrow.lastError).toBe(rawMismatch);
    expect(mockThrow.hasGenericGrant).toBe(false);
    expect(useToast().items.value.some((it) => it.kind === 'error' && it.text === rawMismatch)).toBe(true);

    // (c) Non-string return from onBoardStop: falls back to raw reason with 'other'
    await resetEnv();
    const { perf0: pNonStr } = await setupGeneric('g60', { quirks: { mismatchOn: '04 02' } });
    const syncNonStr = useSyncStore();
    syncNonStr.setGenericHooks({
      onBoardStop: () => (123 as unknown as string),
    });
    const onJobDropNonStr = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeNonStr = freshOutcome();
    const jobNonStr = makePerfJob(1, 0, pNonStr, pNonStr.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím B' });
    const okNonStr = await syncNonStr.runGenericBatch([jobNonStr], {
      mode: 'restore',
      onJobDrop: onJobDropNonStr,
      outcome: outcomeNonStr,
    });

    expect(okNonStr).toBe(false);
    expect(onJobDropNonStr).toHaveBeenCalledWith(jobNonStr.label, rawMismatch, 'other');
    expect(outcomeNonStr.text).toBe(rawMismatch);
    expect(outcomeNonStr.source).toBe('other');
  });

  it('T5: step-5 commit timeout on keymap group drops keymap job first with stop text and pushes exactly one problem', async () => {
    const { device, sync, mock } = await connectAndEnableMkbw('g60');
    const lightBefore = await mock.getLightingBase(0);
    const keyBefore = await mock.getKeycode({ row: 1, col: 0 }, 0);
    const lightJob = makeLightBaseJob(lightBefore, lightBefore.brightness === 55 ? 65 : 55, 'cài đặt vùng đèn 1');
    const keymapJob = makeKeymapJob(1, 0, keyBefore, keyBefore === 0x05 ? 0x06 : 0x05, 'keymap lớp 1, phím Esc');

    const origCommit = mock.commit.bind(mock);
    const commitTimeoutErr = new TransportTimeoutError([0x02, 0x02, SAVE_GROUP.LAYOUT]);
    vi.spyOn(mock, 'commit').mockImplementation(async (group) => {
      if (group === SAVE_GROUP.LAYOUT) throw commitTimeoutErr;
      return origCommit(group);
    });

    const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome = freshOutcome();
    const ok = await sync.runGenericBatch([lightJob, keymapJob], { mode: 'restore', onJobDrop, outcome });

    const expectedStop = tr('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: keymapJob.label });
    expect(ok).toBe(false);
    // First call MUST name keymapJob (groupEntry), NOT lightJob (writtenOnCommit[0]), with stopReason (never messageOf(err)).
    expect(onJobDrop.mock.calls).toEqual([
      [keymapJob.label, expectedStop, 'own'],
      [lightJob.label, expectedStop, 'own'],
    ]);
    expect(onJobDrop.mock.calls[0][1]).not.toBe(commitTimeoutErr.message);
    // Problems list has exactly one entry for keymapJob (lastErrorDetail formats every problem separated by '; ').
    expect(sync.lastErrorDetail).toBe(`${keymapJob.label}: ${expectedStop}`);
    expect(sync.lastError).toBe(expectedStop);
    expect(outcome.reported).toBe(true);
    expect(outcome.text).toBe(expectedStop);
    expect(outcome.source).toBe('own');

    // Also verify step-5 commit mismatch (board stop via stopBatchOnError) uses boardToast sentence and drops groupEntry first.
    await resetEnv();
    const { device: d2, sync: s2, mkbw: m2, mock: mock2 } = await connectAndEnableMkbw('g60');
    const lb2 = await mock2.getLightingBase(0);
    const kb2 = await mock2.getKeycode({ row: 1, col: 0 }, 0);
    const lj2 = makeLightBaseJob(lb2, lb2.brightness === 55 ? 65 : 55, 'cài đặt vùng đèn 1');
    const kj2 = makeKeymapJob(1, 0, kb2, kb2 === 0x05 ? 0x06 : 0x05, 'keymap lớp 1, phím Esc');
    const origCommit2 = mock2.commit.bind(mock2);
    vi.spyOn(mock2, 'commit').mockImplementation(async (group) => {
      if (group === SAVE_GROUP.LAYOUT) throw new NoEchoError([0x02, 0x02, SAVE_GROUP.LAYOUT], [0x02, 0x02, 0x00]);
      return origCommit2(group);
    });
    const onJobDrop2 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome2 = freshOutcome();
    const ok2 = await s2.runGenericBatch([lj2, kj2], { mode: 'restore', onJobDrop: onJobDrop2, outcome: outcome2 });

    const expectedBoard = tr('mkbw.stop.boardToast', { name: d2.displayName, what: kj2.label });
    expect(ok2).toBe(false);
    expect(onJobDrop2.mock.calls).toEqual([
      [kj2.label, expectedBoard, 'own'],
      [lj2.label, expectedBoard, 'own'],
    ]);
    expect(m2.boardStop!.reason).toBe(expectedBoard);
    expect(s2.lastErrorDetail).toBe(`${kj2.label}: ${expectedBoard}`);
    expect(outcome2.text).toBe(expectedBoard);
    expect(outcome2.source).toBe('own');
  });

  it('T6: disconnect during batch calls onJobDrop once per unsettled own job with lost; F2 queued edits never reach onJobDrop', async () => {
    // (a) Disconnect mid-batch (sync.lost loop): atOnce job 0 already settled -> 0 calls; unsettled jobs 1, 2, 3 -> 1 call each with 'lost'
    // mock.replug() triggers handleDisconnect -> useFirmwareStore -> useMkbwStore on generic, so skip the no-mkbw assertion for (a).
    const { mock, rgbSleep, perf0, perf1, perf2 } = await setupGeneric('g60', {}, false);
    const sync = useSyncStore();

    const job0 = makeRgbSleepJob(rgbSleep, rgbSleep === 15 ? 20 : 15, 'thời gian tắt đèn RGB');
    const job1 = makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím Esc' });
    const job2 = makePerfJob(1, 1, perf1, perf1.normalPress === 1.6 ? 2.1 : 1.6, {
      label: 'hành trình phím 1',
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 1 }, { ...perf1, normalPress: 2.1, normalRelease: 2.1 });
        mock.replug();
      },
    });
    const job3 = makePerfJob(1, 2, perf2, perf2.normalPress === 1.7 ? 2.2 : 1.7, { label: 'hành trình phím 2' });

    const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome = freshOutcome();
    const ok = await sync.runGenericBatch([job0, job1, job2, job3], { mode: 'restore', onJobDrop, outcome });

    expect(ok).toBe(false);
    expect(onJobDrop.mock.calls).toEqual([
      [job1.label, tr('sync.lost'), 'lost'],
      [job2.label, tr('sync.lost'), 'lost'],
      [job3.label, tr('sync.lost'), 'lost'],
    ]);
    expect(outcome.reported).toBe(true);
    expect(outcome.text).toBe(tr('sync.lost'));
    expect(outcome.source).toBe('lost');

    // (b) F2 batch-end loop drops edits queued while a batch runs -> their onDrop runs, but onJobDrop NEVER sees them
    await resetEnv();
    const { device: d2, sync: s2, mock: m2 } = await connectAndEnableMkbw('g60', { quirks: { mismatchOn: '04 02' } });
    const p2a = await m2.getPerformance({ row: 1, col: 0 });
    const p2b = await m2.getPerformance({ row: 1, col: 1 });
    const p2c = await m2.getPerformance({ row: 1, col: 2 });
    const gate = deferred();

    const batchJob1 = makePerfJob(1, 0, p2a, p2a.normalPress === 1.5 ? 2.0 : 1.5, {
      label: 'hành trình phím Esc',
      write: async (t) => {
        await gate.promise;
        await t.setPerformance({ row: 1, col: 0 }, { ...p2a, normalPress: p2a.normalPress === 1.5 ? 2.0 : 1.5, normalRelease: p2a.normalPress === 1.5 ? 2.0 : 1.5 });
      },
    });
    const batchJob2 = makePerfJob(1, 1, p2b, p2b.normalPress === 1.6 ? 2.1 : 1.6, { label: 'hành trình phím 1' });

    const onJobDropF2 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeF2 = freshOutcome();
    const running = s2.runGenericBatch([batchJob1, batchJob2], { mode: 'restore', onJobDrop: onJobDropF2, outcome: outcomeF2 });

    // Enqueue edits while the restore batch is in flight (no enqueueRefusal registered here so they sit in sync's queued map)
    const queuedDrop1 = vi.fn();
    const queuedDrop2 = vi.fn();
    s2.enqueue(makePerfJob(1, 2, p2c, 1.9, { key: 'queued:1', label: 'sửa trong hàng đợi 1', onDrop: queuedDrop1 }));
    s2.enqueue(makePerfJob(1, 2, p2c, 2.0, { key: 'queued:2', label: 'sửa trong hàng đợi 2', onDrop: queuedDrop2 }));
    expect(s2.pendingCount()).toBe(2);

    gate.resolve();
    const okF2 = await running;
    const expectedBoard = tr('mkbw.stop.boardToast', { name: d2.displayName, what: batchJob1.label });

    expect(okF2).toBe(false);
    expect(s2.pendingCount()).toBe(0);
    expect(queuedDrop1).toHaveBeenCalledTimes(1);
    expect(queuedDrop2).toHaveBeenCalledTimes(1);
    // onJobDrop saw ONLY batchJob1 and batchJob2 — NEVER the queued edits dropped by F2
    expect(onJobDropF2.mock.calls).toEqual([
      [batchJob1.label, expectedBoard, 'own'],
      [batchJob2.label, expectedBoard, 'own'],
    ]);
    expect(outcomeF2.source).toBe('own');

    // (c) Transport closed mid-batch without sync.reset() (gen === mine, !t.connected) -> 'lost'
    await resetEnv();
    const { mock: mClosed, perf0: pClosed } = await setupGeneric('g60');
    const sClosed = useSyncStore();
    const onJobDropClosed = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeClosed = freshOutcome();
    const okClosed = await sClosed.runGenericBatch([makePerfJob(1, 0, pClosed, 1.5, {
      label: 'hành trình phím đóng',
      write: async (t) => {
        await mClosed.close();
        await t.setPerformance({ row: 1, col: 0 }, { ...pClosed, normalPress: 1.5, normalRelease: 1.5 });
      },
    })], { mode: 'restore', onJobDrop: onJobDropClosed, outcome: outcomeClosed });
    expect(okClosed).toBe(false);
    expect(onJobDropClosed.mock.calls).toEqual([
      ['hành trình phím đóng', tr('sync.lost'), 'lost'],
    ]);
    expect(outcomeClosed.text).toBe(tr('sync.lost'));
    expect(outcomeClosed.source).toBe('lost');
  });

  it('T7: onJobDrop is never called by runBatch (AE64) or by reset()', async () => {
    // (a) While a generic batch with onJobDrop is in flight, reset() drops a queued edit via drop(): onJobDrop never sees the queued edit
    const { perf0, perf1 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const gate = deferred();
    const batchJob = makePerfJob(1, 0, perf0, 1.5, {
      label: 'hành trình phím Esc',
      write: async (t) => {
        await gate.promise;
        await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 });
      },
    });
    const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome = freshOutcome();
    const batchPromise = sync.runGenericBatch([batchJob], { mode: 'restore', onJobDrop, outcome });

    const queuedOnDrop = vi.fn();
    sync.enqueue(makePerfJob(1, 1, perf1, 1.6, { key: 'queued:reset', label: 'sửa bị reset', onDrop: queuedOnDrop }));
    expect(sync.pendingCount()).toBe(1);

    // reset() drops queued jobs synchronously via drop() — onJobDrop must NOT be called by reset()!
    sync.reset();
    expect(queuedOnDrop).toHaveBeenCalledTimes(1);
    expect(onJobDrop).not.toHaveBeenCalled();

    gate.resolve();
    expect(await batchPromise).toBe(false);
    // After unwinding, onJobDrop saw ONLY batchJob (from the sync.lost loop), never the reset queued job
    expect(onJobDrop.mock.calls).toEqual([
      [batchJob.label, tr('sync.lost'), 'lost'],
    ]);

    // (b) Standalone reset() after a batch ended never calls any prior onJobDrop
    const resetDrop2 = vi.fn();
    sync.enqueue(makePerfJob(1, 1, perf1, 1.7, { key: 'queued:reset2', label: 'sửa bị reset 2', onDrop: resetDrop2 }));
    sync.reset();
    expect(resetDrop2).toHaveBeenCalledTimes(1);
    expect(onJobDrop).toHaveBeenCalledTimes(1);

    // (c) AE64 runBatch drops permanent error job via drop() — never calls onJobDrop
    const device = useDeviceStore();
    await device.disconnect({ flush: false });
    await device.connectDemo('max');
    expect(device.support).toBe('ae64');

    const ae64OnDrop = vi.fn();
    sync.enqueue({
      key: 'ae64:fail',
      label: 'AE64 edit',
      onDrop: ae64OnDrop,
      write: async () => { throw new PermanentSyncError('ae64 permanent refusal'); },
    });
    await expect(sync.flush()).rejects.toThrow();
    expect(ae64OnDrop).toHaveBeenCalledTimes(1);
    expect(onJobDrop).toHaveBeenCalledTimes(1);
  });

  it('T8: queue gate (enqueueRefusal) refuses on generic with onDrop and one toast, allows null, and never runs on AE64', async () => {
    const { mock, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const refusalText = tr('mkbw.restore.running');
    const refusalHook = vi.fn<() => string | null>(() => refusalText);
    sync.setGenericHooks({ enqueueRefusal: refusalHook });

    // (a) Generic + refusal text: 10 enqueue calls -> 0 queued, each onDrop gets "{label}: {text}", 1 visible error toast, 0 frames on flush
    const onDrops: ReturnType<typeof vi.fn>[] = [];
    for (let i = 0; i < 10; i++) {
      const onDrop = vi.fn();
      onDrops.push(onDrop);
      sync.enqueue(makePerfJob(1, 0, perf0, 1.5, {
        key: `edit:${i}`,
        label: `Phím ${i + 1}`,
        onDrop,
      }));
    }

    expect(refusalHook).toHaveBeenCalledTimes(10);
    expect(sync.pendingCount()).toBe(0);
    expect(sync.state).toBe('saved');
    for (let i = 0; i < 10; i++) {
      expect(onDrops[i]).toHaveBeenCalledTimes(1);
      expect(onDrops[i]).toHaveBeenCalledWith(`Phím ${i + 1}: ${refusalText}`);
    }
    const toasts = useToast().items.value;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('error');
    expect(toasts[0].text).toBe(refusalText);

    const framesBefore = mock.frameLog.length;
    await sync.flush();
    expect(mock.frameLog.length).toBe(framesBefore);

    // (b) Generic + hook returning null -> queued as before, no onDrop, no new toast
    clearToasts();
    refusalHook.mockReturnValue(null);
    const allowedOnDrop = vi.fn();
    sync.enqueue(makePerfJob(1, 0, perf0, 1.5, { key: 'edit:allowed', label: 'Phím được phép', onDrop: allowedOnDrop }));
    expect(sync.pendingCount()).toBe(1);
    expect(allowedOnDrop).not.toHaveBeenCalled();
    expect(useToast().items.value).toHaveLength(0);
    sync.reset();

    // (c) AE64: enqueueRefusal hook is NEVER called, edit is queued normally
    const device = useDeviceStore();
    await device.disconnect({ flush: false });
    await device.connectDemo('max');
    expect(device.support).toBe('ae64');

    clearToasts();
    const ae64RefusalSpy = vi.fn<() => string | null>(() => refusalText);
    sync.setGenericHooks({ enqueueRefusal: ae64RefusalSpy });
    const ae64OnDrop = vi.fn();
    sync.enqueue({
      key: 'ae64:edit',
      label: 'AE64 phím',
      onDrop: ae64OnDrop,
      write: async () => undefined,
    });
    expect(ae64RefusalSpy).not.toHaveBeenCalled();
    expect(sync.pendingCount()).toBe(1);
    expect(ae64OnDrop).not.toHaveBeenCalled();
    expect(useToast().items.value).toHaveLength(0);
    sync.reset();
  });

  it('T9: no-tag default gives other for unknown error types and empty text; sync.unexpected and mkbw.restore.running give own', async () => {
    class UnknownWeirdError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'UnknownWeirdError';
      }
    }

    const { device, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();

    // (a) Unknown error thrown from beforeBatch -> 'other'
    sync.setGenericHooks({
      beforeBatch: () => { throw new UnknownWeirdError('mystery-before-batch'); },
    });
    const onJobDrop1 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome1 = freshOutcome();
    expect(await sync.runGenericBatch([makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím Esc' })], {
      mode: 'restore',
      onJobDrop: onJobDrop1,
      outcome: outcome1,
    })).toBe(false);
    expect(onJobDrop1).toHaveBeenCalledWith('hành trình phím Esc', 'mystery-before-batch', 'other');
    expect(outcome1.text).toBe('mystery-before-batch');
    expect(outcome1.source).toBe('other');

    // (b) Unknown error thrown before runInside starts (device.withTransport rejects) -> 'other'
    sync.setGenericHooks({});
    const wtSpy = vi.spyOn(device, 'withTransport').mockRejectedValueOnce(new UnknownWeirdError('mystery-transport'));
    const onJobDrop2 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome2 = freshOutcome();
    expect(await sync.runGenericBatch([makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím 1' })], {
      mode: 'restore',
      onJobDrop: onJobDrop2,
      outcome: outcome2,
    })).toBe(false);
    wtSpy.mockRestore();
    expect(onJobDrop2).toHaveBeenCalledWith('hành trình phím 1', 'mystery-transport', 'other');
    expect(outcome2.text).toBe('mystery-transport');
    expect(outcome2.source).toBe('other');

    // (c) Plain PermanentSyncError (not ContractRefusalError) in rule (a) write -> 'other'
    const onJobDrop3 = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome3 = freshOutcome();
    expect(await sync.runGenericBatch([makePerfJob(1, 0, perf0, 1.5, {
      label: 'hành trình phím 2',
      write: async () => { throw new PermanentSyncError('raw job refusal'); },
    })], { mode: 'restore', onJobDrop: onJobDrop3, outcome: outcome3 })).toBe(false);
    expect(onJobDrop3).toHaveBeenCalledWith('hành trình phím 2', 'raw job refusal', 'other');
    expect(outcome3.source).toBe('other');

    // (d) Empty text -> outcome.source is 'other' (even if an error carries an empty string)
    sync.setGenericHooks({
      beforeBatch: () => { throw new PermanentSyncError(''); },
    });
    const onJobDropEmpty = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeEmpty = freshOutcome();
    expect(await sync.runGenericBatch([makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím 3' })], {
      mode: 'restore',
      onJobDrop: onJobDropEmpty,
      outcome: outcomeEmpty,
    })).toBe(false);
    expect(onJobDropEmpty).toHaveBeenCalledWith('hành trình phím 3', '', 'other');
    expect(outcomeEmpty.text).toBe('');
    expect(outcomeEmpty.source).toBe('other');

    // (e) Runner own unexpected error (sync.unexpected) -> 'own'
    const hooksUnexpected: GenericBatchHooks = {
      recordWriteLog: () => { throw new TypeError('internal-bug'); },
    };
    sync.setGenericHooks(hooksUnexpected);
    const onJobDropUnexp = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeUnexp = freshOutcome();
    expect(await sync.runGenericBatch([makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím 4' })], {
      mode: 'restore',
      onJobDrop: onJobDropUnexp,
      outcome: outcomeUnexp,
    })).toBe(false);
    expect(onJobDropUnexp).toHaveBeenCalledWith('hành trình phím 4', tr('sync.unexpected'), 'own');
    expect(outcomeUnexp.text).toBe(tr('sync.unexpected'));
    expect(outcomeUnexp.source).toBe('own');

    // (f) mkbw.restore.running via beforeBatch refusal -> 'own'
    sync.setGenericHooks({
      beforeBatch: () => { throw new PermanentSyncError(tr('mkbw.restore.running')); },
    });
    const onJobDropRunning = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcomeRunning = freshOutcome();
    expect(await sync.runGenericBatch([makePerfJob(1, 0, perf0, 1.5, { label: 'hành trình phím 5' })], {
      mode: 'restore',
      onJobDrop: onJobDropRunning,
      outcome: outcomeRunning,
    })).toBe(false);
    expect(onJobDropRunning).toHaveBeenCalledWith('hành trình phím 5', tr('mkbw.restore.running'), 'own');
    expect(outcomeRunning.text).toBe(tr('mkbw.restore.running'));
    expect(outcomeRunning.source).toBe('own');
  });

  it('G-C4A-1: an F4 stop (beforeCommit and afterCommit) is tagged own on onJobDrop and BatchOutcome', async () => {
    for (const phase of ['beforeCommit', 'afterCommit'] as const) {
      if (phase === 'afterCommit') await resetEnv();
      const { mock, perf0, perf1 } = await setupGeneric('g60');
      const sync = useSyncStore();

      const spy = vi.spyOn(mock, 'getActiveProfile');
      if (phase === 'beforeCommit') {
        spy.mockResolvedValueOnce(0).mockResolvedValueOnce(2);
      } else {
        spy.mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(2);
      }

      const job1 = makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím Esc' });
      const job2 = makePerfJob(1, 1, perf1, perf1.normalPress === 1.6 ? 2.1 : 1.6, { label: 'hành trình phím 1' });
      const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
      const outcome = freshOutcome();

      const ok = await sync.runGenericBatch([job1, job2], { mode: 'restore', onJobDrop, outcome });
      const expectedF4 = tr('sync.switchedWhileSaving', { n: 3, k: 2 });

      expect(ok, phase).toBe(false);
      expect(onJobDrop, phase).toHaveBeenCalledTimes(2);
      expect(onJobDrop.mock.calls, phase).toEqual([
        [job1.label, expectedF4, 'own'],
        [job2.label, expectedF4, 'own'],
      ]);
      expect(outcome.reported, phase).toBe(true);
      expect(outcome.source, phase).toBe('own');
      expect(outcome.text, phase).toContain(expectedF4);
    }
  });

  it('G-C4A-2: a stop hook that returns empty string falls back to raw reason with source other', async () => {
    const { perf0 } = await setupGeneric('g60', { quirks: { mismatchOn: '04 02' } });
    const sync = useSyncStore();
    sync.setGenericHooks({
      onBoardStop: () => '',
    });

    const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome = freshOutcome();
    const job = makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím C' });
    const ok = await sync.runGenericBatch([job], {
      mode: 'restore',
      onJobDrop,
      outcome,
    });

    const rawMismatch = tr('sync.verifyMismatch');
    expect(ok).toBe(false);
    expect(onJobDrop).toHaveBeenCalledTimes(1);
    expect(onJobDrop).toHaveBeenCalledWith(job.label, rawMismatch, 'other');
    expect(outcome.reported).toBe(true);
    expect(outcome.text).toBe(rawMismatch);
    expect(outcome.text).not.toBe('');
    expect(outcome.source).toBe('other');
    expect(sync.lastError).toBe(rawMismatch);
  });

  it('G-C4A-3: step 2 baseline failure tags timeout, other, and own and sends 0 write frames', async () => {
    const { mock, perf0, perf1 } = await setupGeneric('g60');
    const sync = useSyncStore();

    const cases: Array<{ label: string; err: Error; expectedSource: DropSource }> = [
      { label: 'timeout', err: new TransportTimeoutError([0x03, 0x05, 0x00]), expectedSource: 'timeout' },
      { label: 'other', err: new Error('x'), expectedSource: 'other' },
      { label: 'own', err: new MkbwSentenceError(tr('mkbw.backup.profileChanged')), expectedSource: 'own' },
    ];

    for (const c of cases) {
      sync.setGenericHooks({
        ensureBaseline: async () => { throw c.err; },
      });

      const framesBefore = mock.frameLog.length;
      const job1 = makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím Esc' });
      const job2 = makePerfJob(1, 1, perf1, perf1.normalPress === 1.6 ? 2.1 : 1.6, { label: 'hành trình phím 1' });
      const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
      const outcome = freshOutcome();

      const ok = await sync.runGenericBatch([job1, job2], { mode: 'edit', onJobDrop, outcome });

      expect(ok, c.label).toBe(false);
      expect(onJobDrop, c.label).toHaveBeenCalledTimes(2);
      expect(onJobDrop.mock.calls, c.label).toEqual([
        [job1.label, c.err.message, c.expectedSource],
        [job2.label, c.err.message, c.expectedSource],
      ]);
      expect(outcome.reported, c.label).toBe(true);
      expect(outcome.source, c.label).toBe(c.expectedSource);
      expect(outcome.text, c.label).toBe(c.err.message);

      const afterFrames = mock.frameLog.slice(framesBefore);
      expect(afterFrames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02), c.label).toHaveLength(0);
      expect(afterFrames.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02), c.label).toHaveLength(0);
    }
  });

  it('G-C4A-4: storage stop fallback on throwing or empty onStorageStop uses journalStartFailed with source own', async () => {
    const cases: Array<{ label: string; onStorageStop: GenericBatchHooks['onStorageStop'] }> = [
      { label: 'throw', onStorageStop: () => { throw new Error('storage-hook-boom'); } },
      { label: 'empty', onStorageStop: () => '' },
    ];

    for (const c of cases) {
      if (c.label !== 'throw') await resetEnv();
      const { mock, perf0, perf1 } = await setupGeneric('g60');
      const sync = useSyncStore();
      sync.setGenericHooks({
        journalStart: () => { throw new JournalSaveError('quota'); },
        onStorageStop: c.onStorageStop,
      });

      const framesBefore = mock.frameLog.length;
      const job1 = makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím Esc' });
      const job2 = makePerfJob(1, 1, perf1, perf1.normalPress === 1.6 ? 2.1 : 1.6, { label: 'hành trình phím 1' });
      const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
      const outcome = freshOutcome();

      const ok = await sync.runGenericBatch([job1, job2], { mode: 'restore', onJobDrop, outcome });
      const expected = tr('mkbw.storage.journalStartFailed', { what: job1.label });

      expect(ok, c.label).toBe(false);
      expect(onJobDrop, c.label).toHaveBeenCalledTimes(2);
      expect(onJobDrop.mock.calls, c.label).toEqual([
        [job1.label, expected, 'own'],
        [job2.label, expected, 'own'],
      ]);
      expect(outcome.reported, c.label).toBe(true);
      expect(outcome.text, c.label).toBe(expected);
      expect(outcome.source, c.label).toBe('own');

      const afterFrames = mock.frameLog.slice(framesBefore);
      expect(afterFrames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02), c.label).toHaveLength(0);
      expect(afterFrames.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02), c.label).toHaveLength(0);
    }
  });

  it('G-C4A-5: outer catch after runStarted gives sync.unexpected with source own and records detail', async () => {
    const { device, perf0 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const origWithTransport = device.withTransport.bind(device);
    const wtSpy = vi.spyOn(device, 'withTransport').mockImplementation(async (fn, opts) => {
      await origWithTransport(fn, opts);
      throw new Error('boom');
    });

    const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome = freshOutcome();
    try {
      const ok = await sync.runGenericBatch([
        makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím Esc' }),
      ], { mode: 'restore', onJobDrop, outcome });

      expect(ok).toBe(false);
      expect(outcome.text).toBe(tr('sync.unexpected'));
      expect(outcome.source).toBe('own');
      expect(sync.lastErrorDetail).toContain('boom');
    } finally {
      wtSpy.mockRestore();
    }
  });

  it('G-C4A-6: lock-1 refusal (WritesDeniedError) before any entry drops with E3 deniedText, source own, 0 write frames, and 0 toasts', async () => {
    const { mock, perf0, perf1 } = await setupGeneric('g60');
    const sync = useSyncStore();
    const deniedErr = new WritesDeniedError({ board: '00f00001', reason: 'killed-v645b', since: '0.3.2' });
    const expectedText = deniedText(deniedErr.entry);
    sync.setGenericHooks({
      beforeBatch: () => { throw deniedErr; },
    });

    clearToasts();
    const framesBefore = mock.frameLog.length;
    const job1 = makePerfJob(1, 0, perf0, perf0.normalPress === 1.5 ? 2.0 : 1.5, { label: 'hành trình phím Esc' });
    const job2 = makePerfJob(1, 1, perf1, perf1.normalPress === 1.6 ? 2.1 : 1.6, { label: 'hành trình phím 1' });
    const onJobDrop = vi.fn<(label: string, reason: string, source: DropSource) => void>();
    const outcome = freshOutcome();

    const ok = await sync.runGenericBatch([job1, job2], { mode: 'restore', onJobDrop, outcome });

    expect(ok).toBe(false);
    expect(expectedText).not.toBe(tr('sync.error'));
    expect(onJobDrop).toHaveBeenCalledTimes(2);
    expect(onJobDrop.mock.calls).toEqual([
      [job1.label, expectedText, 'own'],
      [job2.label, expectedText, 'own'],
    ]);
    expect(outcome.reported).toBe(false);
    expect(outcome.text).toBe(expectedText);
    expect(outcome.source).toBe('own');
    expect(useToast().items.value).toHaveLength(0);

    const afterFrames = mock.frameLog.slice(framesBefore);
    expect(afterFrames.filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toHaveLength(0);
    expect(afterFrames.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02)).toHaveLength(0);
  });
});
