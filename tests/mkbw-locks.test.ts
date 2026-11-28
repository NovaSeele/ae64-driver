// MKB-W step 1 — RG4 (Lock 1 alone, Lock 2 alone, WR1, WR2, WR8, WR10) and RG5 (never-list with writes on).
// Covers DESIGN §14.7, §14.13, §16.3 and kills MW4-1..MW4-5, MW4-7, MWR1, MWR2, MW5-1..MW5-4.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  BaseTransport, MockTransport, SAVE_GROUP, UnsafeCommandError, WriteNotAllowedError, createGenericMock,
} from '../src/protocol';
import { NoEchoError } from '../src/protocol/client';
import { checkGenericWrite, createGenericFacts, writeAddressOf } from '../src/protocol/genericWrite';
import type { WriteKind } from '../src/protocol/genericWrite';
import { encodePerformance, le16 } from '../src/protocol/codec';
import { GP_CMD, encodeFrame } from '../src/protocol/gamepad';
import { FW_BOARD_MAX } from '../src/protocol/firmware';
import { makeFw } from './fw-helpers';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

const rawRequest = (t: BaseTransport, payload: number[]) =>
  (t as unknown as { request(p: number[]): Promise<Uint8Array> }).request(payload);

afterEach(() => {
  vi.restoreAllMocks();
});

async function hydrateG60(mock: ReturnType<typeof createGenericMock>) {
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  mock.setSupport('generic');
  await mock.getProfileCount();
  await mock.getActiveProfile();
  await mock.getProfileName(0);
  await mock.getRtPrecision();
  await mock.getLightingAreas();
  await mock.getRgbSleep();
  for (let r = 0; r <= 5; r++) await mock.getLayoutStyle(r);
  await mock.getKeymapRow(0, 1);
  const perf = await mock.getPerformance({ row: 1, col: 0 });
  await mock.getAdvanced({ row: 1, col: 0 });
  await mock.getLightingBase(0);
  await mock.getPalette(0);
  await mock.readLedMatrix(0);
  return { perf };
}

// ------------------------------------------------------------------ RG4: Lock 1 alone

describe('RG4 Lock 1 alone (Lock 2 replaced by allow-everything)', () => {
  const SAMPLES: readonly [string, number[]][] = [
    ['04 02 perf', [0x04, 0x02, 1, 0, 1]],
    ['03 04 keymap', [0x03, 0x04, 0, 1, 0, 4, 0]],
    ['05 02 lightBase', [0x05, 0x02, 0, 0, 3, 1, 80, 50, 0, 0]],
    ['05 04 ledPage', [0x05, 0x04, 0, 0]],
    ['06 02 advanced', [0x06, 0x02, 1, 0, 0]],
    ['02 03 02 profileSelect', [0x02, 0x03, 0x02, 1]],
    ['02 03 04 profileName', [0x02, 0x03, 0x04, 0, 0x41]],
    ['02 0D 00 rgbSleep', [0x02, 0x0d, 0x00, 10, 0]],
    ['02 02 commit', [0x02, 0x02, 2]],
  ];

  it('refuses every sample write with WriteNotAllowedError when no grant exists, 0 frames sent (MW4-2)', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    await mock.getDeviceInfo();
    mock.setSupport('generic');
    // Bypass Lock 2 completely (no readOnly, no allow).
    vi.spyOn(mock as unknown as { frameOptions(): unknown }, 'frameOptions').mockReturnValue({ rows: 'generic' });

    const before = mock.frameLog.length;
    for (const [label, p] of SAMPLES) {
      await expect(rawRequest(mock, p), label).rejects.toThrow(WriteNotAllowedError);
    }
    expect(mock.frameLog.length).toBe(before);
  });

  it('refuses writes after stopGenericWrites and after endGenericWrites, 0 frames sent (MW4-1)', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    await mock.getDeviceInfo();
    mock.setSupport('generic');
    vi.spyOn(mock as unknown as { frameOptions(): unknown }, 'frameOptions').mockReturnValue({ rows: 'generic' });

    mock.grantGenericWrites(ALL_KINDS);
    mock.endGenericWrites();
    const beforeEnd = mock.frameLog.length;
    await expect(rawRequest(mock, [0x02, 0x0d, 0x00, 5, 0])).rejects.toThrow(WriteNotAllowedError);
    expect(mock.frameLog.length).toBe(beforeEnd);

    // Grant again, then stop permanently for transport life
    mock.grantGenericWrites(ALL_KINDS);
    mock.stopGenericWrites('mismatch');
    expect(mock.genericStopped).toBe('mismatch');
    const beforeStop = mock.frameLog.length;
    for (const [label, p] of SAMPLES) {
      await expect(rawRequest(mock, p), label).rejects.toThrow(WriteNotAllowedError);
    }
    expect(mock.frameLog.length).toBe(beforeStop);
    // Normal grant cannot be re-issued after stop
    expect(() => mock.grantGenericWrites(ALL_KINDS)).toThrow(WriteNotAllowedError);
  });

  it('restore grant allows only phaseFrames each at most once, rejects outside/duplicate/previous-phase frames (MW4-5)', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    await mock.getDeviceInfo();
    mock.setSupport('generic');
    vi.spyOn(mock as unknown as { frameOptions(): unknown }, 'frameOptions').mockReturnValue({ rows: 'generic' });

    // Even after a board stop, a restore grant can be issued
    mock.stopGenericWrites('board-stop');

    const phaseAFrame = [0x03, 0x04, 0, 1, 0, ...le16(0x04)];
    const outsideFrame = [0x03, 0x04, 0, 1, 0, ...le16(0x05)];
    const phaseBFrame = [0x03, 0x04, 0, 1, 1, ...le16(0x06)];

    mock.grantGenericRestore(['keymap'], [phaseAFrame], 'restoreLocal');

    // Frame outside phaseFrames -> refused, 0 sent
    const beforeOut = mock.frameLog.length;
    await expect(rawRequest(mock, outsideFrame)).rejects.toThrow(WriteNotAllowedError);
    expect(mock.frameLog.length).toBe(beforeOut);

    // Phase frame first time -> allowed & sent
    await rawRequest(mock, phaseAFrame);
    expect(mock.frameLog.length).toBe(beforeOut + 1);

    // Same phase frame second time -> refused, 0 sent
    const beforeDup = mock.frameLog.length;
    await expect(rawRequest(mock, phaseAFrame)).rejects.toThrow(WriteNotAllowedError);
    expect(mock.frameLog.length).toBe(beforeDup);

    // Issue next phase grant -> previous phase frame refused, new phase frame allowed
    mock.grantGenericRestore(['keymap'], [phaseBFrame], 'restoreLocal');
    const beforePrev = mock.frameLog.length;
    await expect(rawRequest(mock, phaseAFrame)).rejects.toThrow(WriteNotAllowedError);
    expect(mock.frameLog.length).toBe(beforePrev);

    await rawRequest(mock, phaseBFrame);
    expect(mock.frameLog.length).toBe(beforePrev + 1);
  });

  it('grant/stop/end methods throw on AE64 transports', async () => {
    const ae64 = new MockTransport({ seed: 'max', latencyMs: 0 });
    await ae64.getDeviceInfo();
    expect(ae64.support).toBe('ae64');
    expect(() => ae64.grantGenericWrites(ALL_KINDS)).toThrow();
    expect(() => ae64.grantGenericRestore(ALL_KINDS, [], 'restoreLocal')).toThrow();
    expect(() => ae64.stopGenericWrites('x')).toThrow();
    expect(() => ae64.endGenericWrites()).toThrow();
  });
});

// ------------------------------------------------------------------ RG4: Lock 2 alone, WR1, WR2, WR8

describe('RG4 Lock 2 alone (Lock 1 forced open, facts from mock replies only)', () => {
  it('with a grant and Lock 1 forced open, Lock 2 refuses never-list and out-of-limit frames with 0 sent (MW4-3)', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const { perf } = await hydrateG60(mock);
    mock.grantGenericWrites(ALL_KINDS);
    // Force Lock 1 open
    mock.boardAllowed = true;

    const before = mock.frameLog.length;
    // Never-list frames -> UnsafeCommandError
    await expect(rawRequest(mock, [0x02, 0x05, 0x02, 0])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x04, 0x02, 0])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x06, 0x00])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x07, 0x04, 0, 0])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x02, 0])).rejects.toThrow(UnsafeCommandError);
    // Out-of-limit frame -> UnsafeCommandError
    await expect(rawRequest(mock, encodePerformance({ row: 1, col: 0 }, { ...perf, normalPress: 0.05, normalRelease: 0.05 }))).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x0d, 0x00, ...le16(121)])).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
  });

  it('commit gate & WR2: refuses commit while pending or unacked; ackReadBack throws without echoed read after last write (MW4-4, MWR2)', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const { perf } = await hydrateG60(mock);
    mock.grantGenericWrites(ALL_KINDS);
    mock.boardAllowed = true; // Lock 1 forced open so Lock 2 / commit gate alone enforces

    // 1. Commit with no acknowledged write -> refused, 0 frames sent
    const b0 = mock.frameLog.length;
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(b0);

    // 2. At-once write adds nothing to pending and enables no group
    await mock.setRgbSleep(15);
    const bAtOnce = mock.frameLog.length;
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    await expect(mock.commit(SAVE_GROUP.LIGHTING)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(bAtOnce);

    // 3. Write 04 02 -> pending; commit refused
    const wFrame = encodePerformance({ row: 1, col: 0 }, { ...perf, normalPress: 1.5, normalRelease: 1.5 });
    const addr = writeAddressOf(wFrame)!;
    await rawRequest(mock, wFrame);
    const bPend = mock.frameLog.length;
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(bPend);

    // 4. WR2: ackReadBack with NO read after the write -> throws, address stays pending, commit stays refused (kills MWR2)
    expect(() => mock.ackReadBack(addr)).toThrow();
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(bPend);

    // 5. Read back 04 01 (echoed), then commit BEFORE ackReadBack -> still refused
    await mock.getPerformance({ row: 1, col: 0 });
    const bBeforeAck = mock.frameLog.length;
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(bBeforeAck);

    // 6. Another write to the SAME address before ack resets readEchoed -> ackReadBack must throw again!
    await rawRequest(mock, encodePerformance({ row: 1, col: 0 }, { ...perf, normalPress: 1.6, normalRelease: 1.6 }));
    expect(() => mock.ackReadBack(addr)).toThrow();

    // 7. Read back again, ackReadBack succeeds, commit(2) succeeds, commit(3) still refused, second commit(2) refused
    await mock.getPerformance({ row: 1, col: 0 });
    mock.ackReadBack(addr);
    await expect(mock.commit(SAVE_GROUP.LIGHTING)).rejects.toThrow(UnsafeCommandError);
    await mock.commit(SAVE_GROUP.PERFORMANCE);
    const bAfterCommit = mock.frameLog.length;
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(bAfterCommit);
  });

  it('commit gate pending check alone: after A is acked in group 2, pending B (unread or read-but-unacked) blocks 02 02 2 (MW4-4 split)', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const { perf: perfA } = await hydrateG60(mock);
    const keyA = { row: 1, col: 0 };
    const keyB = { row: 1, col: 1 };
    const perfB = await mock.getPerformance(keyB);
    mock.grantGenericWrites(ALL_KINDS);
    mock.boardAllowed = true; // Lock 1 forced open so Lock 2 / commit gate alone enforces

    const commitFrames = () => mock.frameLog.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02);

    // 1. Write A (group 2), read back through typed read, ackReadBack(A) -> group 2 is now in ackedGroups
    const frameA = encodePerformance(keyA, { ...perfA, normalPress: 1.5, normalRelease: 1.5 });
    await rawRequest(mock, frameA);
    await mock.getPerformance(keyA);
    mock.ackReadBack(writeAddressOf(frameA)!);

    // 2. Write B (group 2) to another key and do NOT read it back -> 02 02 2 must be refused with 0 commit frames
    const frameB = encodePerformance(keyB, { ...perfB, normalPress: 1.6, normalRelease: 1.6 });
    await rawRequest(mock, frameB);
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    expect(commitFrames()).toHaveLength(0);

    // 3. Read B back through typed read, but do NOT ackReadBack(B) yet -> still refused with 0 commit frames
    await mock.getPerformance(keyB);
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow(UnsafeCommandError);
    expect(commitFrames()).toHaveLength(0);

    // 4. ackReadBack(B) -> 02 02 2 passes and logs exactly one commit frame
    mock.ackReadBack(writeAddressOf(frameB)!);
    await mock.commit(SAVE_GROUP.PERFORMANCE);
    const commits = commitFrames();
    expect(commits).toHaveLength(1);
    expect(commits[0].req.slice(0, 3)).toEqual([0x02, 0x02, SAVE_GROUP.PERFORMANCE]);
  });

  it('WR1: transport facts come only from mock replies; mutating returned records or passing external rangeMax cannot widen limits (MWR1)', async () => {
    const mock = createGenericMock('g75', { latencyMs: 0 });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(0);
    const perf = await mock.getPerformance({ row: 0, col: 0 });
    expect(perf.axisRangeMax).toBe(3500);

    // Simulate store widening its own copy to 5000 µm
    const widened = { ...perf, axisRangeMax: 5000 };
    perf.axisRangeMax = 5000;

    // Even passing an extra property on grant cannot inject rangeMax into the transport
    (mock.grantGenericWrites as (f: Iterable<WriteKind>, extra?: unknown) => void)(ALL_KINDS, { rangeMax: 5000 });
    mock.boardAllowed = true;

    const before = mock.frameLog.length;
    // Hand-built 3.6 mm frame keeping real 3500 sensor triple -> refused because transport's own rangeMax is 3500!
    const frame36RealTriple = encodePerformance({ row: 0, col: 0 }, {
      ...widened, axisRangeMax: 3500, normalPress: 3.6, normalRelease: 3.6,
    });
    await expect(rawRequest(mock, frame36RealTriple)).rejects.toThrow(UnsafeCommandError);
    // Hand-built 3.6 mm frame using mutated 5000 triple -> also refused (kills uncloned ref MWR1)
    const frame36MutatedTriple = encodePerformance({ row: 0, col: 0 }, {
      ...widened, axisRangeMax: 5000, normalPress: 3.6, normalRelease: 3.6,
    });
    await expect(rawRequest(mock, frame36MutatedTriple)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
  });

  it('WR8: profile change (02 03 02 or 02 03 01 change) drops per-profile facts while keeping seenCodes (MW4-7)', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0, quirks: { seenCode: { where: 'layer1', code: 0x20e9 } } });
    const { perf } = await hydrateG60(mock);
    await mock.getKeymapRow(1, 1); // sees 0x20e9 in profile 0
    mock.grantGenericWrites(ALL_KINDS);
    mock.boardAllowed = true;

    // Switch profile via 02 03 02 1
    await rawRequest(mock, [0x02, 0x03, 0x02, 1]);

    // Hand-built 04 02 without re-reading in profile 1 -> refused, 0 frames sent (kills MW4-7)
    const before = mock.frameLog.length;
    await expect(rawRequest(mock, encodePerformance({ row: 1, col: 0 }, { ...perf, normalPress: 1.5, normalRelease: 1.5 }))).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);

    // Re-read in profile 1 -> allowed
    const perf1 = await mock.getPerformance({ row: 1, col: 0 });
    await rawRequest(mock, encodePerformance({ row: 1, col: 0 }, { ...perf1, normalPress: 1.5, normalRelease: 1.5 }));

    // seenCodes persists across profile change: after reading layer 0 in profile 1, 0x20e9 is still allowed
    await mock.getKeymapRow(0, 1);
    await rawRequest(mock, [0x03, 0x04, 0, 1, 0, ...le16(0x20e9)]);

    // Hardware profile change detected via 02 03 01 ALSO drops per-profile facts!
    mock.setHardwareProfile(2);
    expect(await mock.getActiveProfile()).toBe(2);
    const beforeHw = mock.frameLog.length;
    await expect(rawRequest(mock, encodePerformance({ row: 1, col: 0 }, { ...perf1, normalPress: 1.4, normalRelease: 1.4 }))).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(beforeHw);
  });

  it('WR10 echo checks on generic: noEcho on 02 03 01, 02 03 03 p, 02 0D 01 throws NoEchoError, records no fact, does not count as timeout', async () => {
    // 1. 02 0D 01 noEcho
    const mSleep = createGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0d 01' } });
    await mSleep.getDeviceInfo();
    await mSleep.getProtocolVersion();
    mSleep.setSupport('generic');
    const t0 = mSleep.stats.timeouts;
    await expect(mSleep.getRgbSleep()).rejects.toThrow(NoEchoError);
    expect(mSleep.stats.timeouts).toBe(t0);
    mSleep.grantGenericWrites(['rgbSleep']);
    const b0 = mSleep.frameLog.length;
    await expect(mSleep.setRgbSleep(10)).rejects.toThrow(UnsafeCommandError); // no fact recorded
    expect(mSleep.frameLog.length).toBe(b0);

    // 2. 02 03 01 noEcho
    const mProf = createGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 03 01' } });
    await mProf.getDeviceInfo();
    await mProf.getProtocolVersion();
    mProf.setSupport('generic');
    await mProf.getProfileCount();
    const t1 = mProf.stats.timeouts;
    await expect(mProf.getActiveProfile()).rejects.toThrow(NoEchoError);
    expect(mProf.stats.timeouts).toBe(t1);
    mProf.grantGenericWrites(['profileSelect']);
    const b1 = mProf.frameLog.length;
    await expect(mProf.setActiveProfile(1)).rejects.toThrow(UnsafeCommandError); // no activeProfile fact
    expect(mProf.frameLog.length).toBe(b1);

    // 3. 02 03 03 0 noEcho
    const mName = createGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 03 03 00' } });
    await mName.getDeviceInfo();
    await mName.getProtocolVersion();
    mName.setSupport('generic');
    await mName.getProfileCount();
    await mName.getActiveProfile();
    const t2 = mName.stats.timeouts;
    await expect(mName.getProfileName(0)).rejects.toThrow(NoEchoError);
    expect(mName.stats.timeouts).toBe(t2);
    mName.grantGenericWrites(['profileName']);
    const b2 = mName.frameLog.length;
    await expect(mName.setProfileName(0, 'Test')).rejects.toThrow(UnsafeCommandError); // no name fact for p=0
    expect(mName.frameLog.length).toBe(b2);
  });
});

// ------------------------------------------------------------------ RG5: never-list with writes on

describe('RG5 never-list refused with active grant (MW5-1..MW5-4)', () => {
  it('refuses every §14.13 never frame through request(), typed methods, and checkGenericWrite with 0 frames sent', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const { perf } = await hydrateG60(mock);
    mock.grantGenericWrites(ALL_KINDS);

    const before = mock.frameLog.length;

    // Through typed methods
    await expect(mock.setPollingRate(1)).rejects.toThrow();
    await expect(mock.setSystemMode(1)).rejects.toThrow();
    await expect(mock.setShakeOptimization(false)).rejects.toThrow();
    await expect(mock.startCalibration()).rejects.toThrow();
    await expect(mock.stopCalibration()).rejects.toThrow();
    await expect(mock.setMacroMeta({ id: 0, valid: true, actionCount: 0, repeatCount: 1, mode: 0 })).rejects.toThrow();
    await expect(mock.writeMacroActions(0, [{ down: true, delay: 10, keycode: 4 }])).rejects.toThrow();
    for (const g of [SAVE_GROUP.ALL, SAVE_GROUP.CALIBRATION, SAVE_GROUP.MACRO, SAVE_GROUP.AXIS]) {
      await expect(mock.commit(g), `commit(${g})`).rejects.toThrow();
    }
    await expect(mock.setPerformance({ row: 1, col: 0 }, { ...perf, axis: perf.axis + 1 })).rejects.toThrow(UnsafeCommandError);
    await expect(mock.setPerformance({ row: 1, col: 0 }, { ...perf, calibrate: 0 })).rejects.toThrow(UnsafeCommandError);
    await expect(mock.setPerformance({ row: 1, col: 0 }, { ...perf, axisV2Id: 0x3002 })).rejects.toThrow(UnsafeCommandError);

    // Through request() directly (including Lock 1 bypassed -> Lock 2 refuses all!)
    mock.boardAllowed = true;
    const neverPayloads: readonly [string, number[]][] = [
      ['02 01', [0x02, 0x01]],
      ['02 02 0', [0x02, 0x02, 0]],
      ['02 02 1', [0x02, 0x02, 1]],
      ['02 02 6', [0x02, 0x02, 6]],
      ['02 02 7', [0x02, 0x02, 7]],
      ['02 04 02', [0x02, 0x04, 0x02, 0]],
      ['02 05 02', [0x02, 0x05, 0x02, 0]],
      ['02 06 00', [0x02, 0x06, 0x00]],
      ['02 06 01', [0x02, 0x06, 0x01]],
      ['02 10 00', [0x02, 0x10, 0x00, 1]],
      ['02 12 00', [0x02, 0x12, 0x00, 0]],
      ['07 02', [0x07, 0x02, 0, 1, 0, 0, 1, 0, 0]],
      ['07 04', [0x07, 0x04, 0, 0, 0x04, 0, 10, 0x80]],
      ['10 01', encodeFrame(GP_CMD.INFO, 1)],
      ['06 02 type 3', [0x06, 0x02, 1, 0, 3, 4, 0, 5, 0, 200, 0]],
      ['06 02 type 4', [0x06, 0x02, 1, 0, 4, 4, 0, 200, 0]],
      ['06 02 type 5', [0x06, 0x02, 1, 0, 5, 4, 0, 5, 0, 200, 0]],
      ['06 02 type 8', [0x06, 0x02, 1, 0, 8]],
      ['03 04 non-key', [0x03, 0x04, 0, 5, 20, 4, 0]],
      ['05 04 unlisted area 1', [0x05, 0x04, 1, 0]],
    ];
    for (const [label, p] of neverPayloads) {
      await expect(rawRequest(mock, p), label).rejects.toThrow(UnsafeCommandError);
    }
    // Family 08 is blocked directly by frameOf before checkFrame
    await expect(rawRequest(mock, [0x08, 0x01]), '08 01').rejects.toThrow();

    // Direct checkGenericWrite assertions kill MW5-1..MW5-4 even where safety.ts also checks
    const facts = createGenericFacts();
    facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
    facts.profileCount = 4;
    facts.activeProfile = 0;
    facts.keyCells.add('1,0');
    facts.perf.set('1,0', perf);
    facts.advanced.set('1,0', { mode: 0, row: 1, col: 0, type: 'NONE' });
    const kindSet = new Set(ALL_KINDS);
    expect(checkGenericWrite([0x02, 0x05, 0x02, 0], facts, kindSet, 'edit')).not.toBeNull(); // MW5-1
    expect(checkGenericWrite([0x02, 0x02, 0], facts, kindSet, 'edit')).not.toBeNull();       // MW5-2
    expect(checkGenericWrite([0x07, 0x04, 0, 0], facts, kindSet, 'edit')).not.toBeNull();    // MW5-3
    expect(checkGenericWrite([0x06, 0x02, 1, 0, 3, 4, 0, 5, 0, 200, 0], facts, kindSet, 'edit')).not.toBeNull(); // MW5-4

    // raw() still passes family 01 only (reset boardAllowed to real generic state)
    mock.boardAllowed = false;
    await expect(mock.raw([0x02, 0x03, 0x00])).rejects.toThrow(WriteNotAllowedError);
    await expect(mock.raw([0x04, 0x02, 1, 0, 0])).rejects.toThrow(WriteNotAllowedError);
    expect(mock.frameLog.length).toBe(before);

    // Family 01 via raw() still works
    await mock.raw([0x01, 0x01]);
    expect(mock.frameLog.length).toBe(before + 1);

    // Family 08 session still refused on gspoof even with grant
    const spoof = createGenericMock('gspoof', { latencyMs: 0 });
    await spoof.getDeviceInfo();
    await spoof.getProtocolVersion();
    spoof.setSupport('generic');
    spoof.grantGenericWrites(ALL_KINDS);
    const before08 = spoof.frameLog.length;
    await expect(spoof.beginFirmwareSession(makeFw({ board: FW_BOARD_MAX }), { officialOnly: false })).rejects.toThrow();
    expect(spoof.frameLog.slice(before08).filter((e) => e.req[0] === 0x08)).toEqual([]);
  });
});
