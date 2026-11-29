// MKB-W step 1 — unit tests for GenericMockTransport write emulation, gmax/g12, and all 23 quirks (DESIGN §15, §15.1).
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  MockTransport, SAVE_GROUP, TransportTimeoutError,
  createGenericMock, isAe64,
} from '../src/protocol';
import { NoEchoError } from '../src/protocol/client';
import {
  ALL_GENERIC_MOCK_NAMES, WRITE_MOCK_NAMES, devMockNameFromSearch, devQuirksFromSearch, isGenericMockName,
} from '../src/protocol/mockGeneric';
import type { WriteKind } from '../src/protocol/genericWrite';
import { writeAddressOf } from '../src/protocol/genericWrite';
import {
  encodeColors, encodeDks, encodeLightingBase, encodePalette, encodePerformance, le16,
} from '../src/protocol/codec';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];

const rawRequest = (t: ReturnType<typeof createGenericMock>, payload: number[]) =>
  (t as unknown as { request(p: number[]): Promise<Uint8Array> }).request(payload);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function readyMock(mock: ReturnType<typeof createGenericMock>, grant = true) {
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  if (mock.support !== 'generic') mock.setSupport('generic');
  const count = await mock.getProfileCount();
  if (count >= 1 && count <= 4) {
    await mock.getActiveProfile();
    for (let p = 0; p < count; p++) await mock.getProfileName(p);
  }
  await mock.getRtPrecision();
  const areas = await mock.getLightingAreas();
  await mock.getRgbSleep();
  for (let r = 0; r <= 5; r++) await mock.getLayoutStyle(r);
  await mock.getKeymapRow(0, 1);
  const perf = await mock.getPerformance({ row: 1, col: 0 });
  await mock.getAdvanced({ row: 1, col: 0 });
  if (!areas.truncated && areas.shapes.some((s) => s.id === 0)) {
    await mock.getLightingBase(0);
    await mock.getPalette(0);
    await mock.readLedMatrix(0);
  }
  if (grant) {
    mock.grantGenericWrites(ALL_KINDS);
    mock.setGenericBeforeSend(() => {});
  }
  return { perf, areas };
}

// ------------------------------------------------------------------ gmax & g12 identities and parity

describe('gmax and g12 mocks (§15)', () => {
  it('registers all 14 generic mocks and the 6 write mocks without presetting support', () => {
    expect(ALL_GENERIC_MOCK_NAMES).toHaveLength(14);
    expect(WRITE_MOCK_NAMES).toEqual(['g60', 'g75', 'godd', 'gtwin', 'g12', 'gmax']);
    expect(isGenericMockName('gmax')).toBe(true);
    expect(isGenericMockName('g12')).toBe(true);

    for (const name of ['gmax', 'g12'] as const) {
      const m = createGenericMock(name, { latencyMs: 0 });
      expect(m.support).toBeUndefined();
      expect(m.boardAllowed).toBe(false);
      expect(isAe64(m.identity)).toBe(false);
    }
  });

  it('gmax matches max seed replies behind 1CA6:F00D / board 00F0000D, answers 03 05 0 empty, and has tuningReset on', async () => {
    const gmax = createGenericMock('gmax', { latencyMs: 0 });
    const max = new MockTransport({ seed: 'max', latencyMs: 0 });

    expect(gmax.identity.vendorId).toBe(0x1ca6);
    expect(gmax.identity.productId).toBe(0xf00d);
    expect(gmax.identity.productName).toBe('Mock Max');

    const gInfo = await gmax.getDeviceInfo();
    expect(gInfo.boardIdHex).toBe('00f0000d');
    expect(await gmax.getProtocolVersion()).toEqual(await max.getProtocolVersion());
    gmax.setSupport('generic');

    // Row 0 answers with 30 empty entries
    const row0 = await gmax.getLayoutStyle(0);
    expect(row0).toHaveLength(30);
    expect(row0.every((e) => e.ratio === 0)).toBe(true);
    // Rows 1..5 match max
    for (let r = 1; r <= 5; r++) {
      expect(await gmax.getLayoutStyle(r)).toEqual(await max.getLayoutStyle(r));
      expect(await gmax.getKeymapRow(0, r)).toEqual(await max.getKeymapRow(0, r));
    }
    expect(await gmax.getLightingAreas()).toEqual(await max.getLightingAreas());
    expect(await gmax.getProfileName(0)).toBe(await max.getProfileName(0));
    expect(await gmax.getPerformance({ row: 1, col: 0 })).toEqual(await max.getPerformance({ row: 1, col: 0 }));

    // Default tuningReset on gmax: 06 02 resets 04 01 tuning
    await readyMock(gmax);
    const p0 = await gmax.getPerformance({ row: 1, col: 0 });
    expect(p0.mode).toBe(1);
    await gmax.setDks({ pos: { row: 1, col: 0 }, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.0] });
    const p1 = await gmax.getPerformance({ row: 1, col: 0 });
    expect(p1.mode).toBe(0);
  });

  it('g12 has 1CA6:F00E, board 00F0000E, protocol 1.2.1.0, step 10 µm, and rounds distances to 0.01 mm', async () => {
    const g12 = createGenericMock('g12', { latencyMs: 0 });
    expect(g12.identity.vendorId).toBe(0x1ca6);
    expect(g12.identity.productId).toBe(0xf00e);
    expect((await g12.getDeviceInfo()).boardIdHex).toBe('00f0000e');
    expect(await g12.getProtocolVersion()).toEqual({ main: 1, sub: 2, hardware: 1, software: 0 });
    g12.setSupport('generic');
    expect(await g12.getRtPrecision()).toBe(0.01);

    // Bypass Lock 2 to test mock's native 0.01 mm rounding on off-grid distance
    const perf = await g12.getPerformance({ row: 1, col: 0 });
    g12.boardAllowed = true;
    g12.setGenericBeforeSend(() => {});
    vi.spyOn(g12 as unknown as { frameOptions(): unknown }, 'frameOptions').mockReturnValue({ rows: 'generic' });
    await rawRequest(g12, encodePerformance({ row: 1, col: 0 }, { ...perf, normalPress: 1.236, normalRelease: 1.236 }));
    const after = await g12.getPerformance({ row: 1, col: 0 });
    expect(after.normalPress).toBe(1.24);
  });
});

// ------------------------------------------------------------------ RAM / Flash / Commit / Replug / At-once / 3 Exceptions

describe('write emulation: RAM, flash, commit, replug, at-once, 3 exceptions (§15.1)', () => {
  it('uncommitted writes revert on replug(), committed writes persist, reconnect() keeps RAM, at-once persists immediately', async () => {
    const m1 = createGenericMock('g60', { latencyMs: 0 });
    const { perf } = await readyMock(m1);

    // 1. Committed keymap write
    const kmFrame = [0x03, 0x04, 0, 1, 0, ...le16(0x05)];
    await rawRequest(m1, kmFrame);
    expect(await m1.getKeycode({ row: 1, col: 0 }, 0)).toBe(0x05);
    m1.ackReadBack(writeAddressOf(kmFrame)!);
    await m1.commit(SAVE_GROUP.LAYOUT);

    // 2. Uncommitted perf write (RAM only)
    await rawRequest(m1, encodePerformance({ row: 1, col: 0 }, { ...perf, normalPress: 1.4, normalRelease: 1.4 }));
    expect((await m1.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.4);

    // 3. Applied-at-once writes (name, rgbSleep, profile select) -> RAM and flash immediately
    await m1.setProfileName(0, 'Renamed');
    await m1.setRgbSleep(45);
    await m1.setActiveProfile(2);

    // reconnect() without replug keeps uncommitted RAM perf (1.4)
    const mReconn = m1.reconnect();
    mReconn.setSupport('generic');
    expect(await mReconn.getActiveProfile()).toBe(2);
    await mReconn.getProfileCount();
    mReconn.grantGenericWrites(ALL_KINDS);
    mReconn.setGenericBeforeSend(() => {});
    await mReconn.setActiveProfile(0);
    expect(await mReconn.getActiveProfile()).toBe(0);
    expect((await mReconn.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.4);
    await mReconn.setActiveProfile(2);

    // replug() drops connection (fires disconnect), restores RAM from flash
    let disconnected = false;
    mReconn.onDisconnect(() => { disconnected = true; });
    const m2 = mReconn.replug();
    expect(mReconn.connected).toBe(false);
    expect(disconnected).toBe(true);
    expect(m2.connected).toBe(true);
    m2.setSupport('generic');
    // At-once active profile, name, rgbSleep persisted across replug
    expect(await m2.getActiveProfile()).toBe(2);
    expect(await m2.getProfileName(0)).toBe('Renamed');
    expect(await m2.getRgbSleep()).toBe(45);
    // Switch back to profile 0: committed keymap persisted, uncommitted perf reverted to 2.0
    m2.setHardwareProfile(0);
    expect(await m2.getKeycode({ row: 1, col: 0 }, 0)).toBe(0x05);
    expect((await m2.getPerformance({ row: 1, col: 0 })).normalPress).toBe(2.0);
  });

  it('drops axis fields outside FW_AXIS and stores past-count LED records as zeros', async () => {
    const m = createGenericMock('g60', { latencyMs: 0 });
    await m.getDeviceInfo();
    m.setSupport('generic');
    await m.getLightingAreas();
    const perf = await m.getPerformance({ row: 1, col: 0 });
    // Bypass Lock 1 & Lock 2 to test mock's native firmware exceptions
    m.boardAllowed = true;
    m.setGenericBeforeSend(() => {});
    vi.spyOn(m as unknown as { frameOptions(): unknown }, 'frameOptions').mockReturnValue({ rows: 'generic' });

    // Axis fields outside FW_AXIS (id < 0x1000) are dropped while distance is kept
    await rawRequest(m, encodePerformance({ row: 1, col: 0 }, { ...perf, normalPress: 1.5, normalRelease: 1.5, axisV2Id: 0x0100 }));
    const afterAxis = await m.getPerformance({ row: 1, col: 0 });
    expect(afterAxis.normalPress).toBe(1.5);
    expect(afterAxis.axisV2Id).toBe(perf.axisV2Id);

    // Past-count LED records on page 8 of 126-LED area (indices 126..134) stay zero
    const full15 = Array.from({ length: 15 }, () => ({ r: 255, g: 128, b: 64, custom: true }));
    await rawRequest(m, [0x05, 0x04, 0, 8, ...encodeColors(full15)]);
    const page8Raw = await rawRequest(m, [0x05, 0x03, 0, 8]);
    // Slot 5 (index 125) is stored, slot 6 (index 126) is zero
    expect(page8Raw[4 + 5 * 4 + 3]).toBe(0xff);
    expect(Array.from(page8Raw.slice(4 + 6 * 4, 4 + 7 * 4))).toEqual([0, 0, 0, 0]);
  });
});

// ------------------------------------------------------------------ Every single quirk of §15.1

describe('all 23 quirks of §15.1 and dev-only ?quirk= parser', () => {
  it('roundStep & floorRaise', async () => {
    const m1 = createGenericMock('g60', { latencyMs: 0, quirks: { roundStep: 50 } });
    const { perf } = await readyMock(m1);
    await rawRequest(m1, encodePerformance({ row: 1, col: 0 }, { ...perf, normalPress: 1.23, normalRelease: 1.23 }));
    expect((await m1.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.25);

    const m2 = createGenericMock('g60', { latencyMs: 0, quirks: { floorRaise: 200 } });
    const { perf: p2 } = await readyMock(m2);
    await rawRequest(m2, encodePerformance({ row: 1, col: 0 }, { ...p2, normalPress: 0.1, normalRelease: 0.1 }));
    expect((await m2.getPerformance({ row: 1, col: 0 })).normalPress).toBe(0.2);
  });

  it('tuningReset, sideEffect (calibrate/triple/axis), axisOnAssign, writeBackDiffers', async () => {
    for (const sideEffect of ['calibrate', 'triple', 'axis'] as const) {
      const m = createGenericMock('g60', { latencyMs: 0, quirks: { sideEffect } });
      const { perf: p0 } = await readyMock(m);
      await rawRequest(m, encodeDks({ pos: { row: 1, col: 0 }, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.0] }));
      const p1 = await m.getPerformance({ row: 1, col: 0 });
      if (sideEffect === 'calibrate') expect(p1.calibrate).not.toBe(p0.calibrate);
      if (sideEffect === 'triple') expect(p1.axisV2Id).not.toBe(p0.axisV2Id);
      if (sideEffect === 'axis') expect(p1.axis).not.toBe(p0.axis);
    }

    const mBoth = createGenericMock('g60', { latencyMs: 0, quirks: { tuningReset: true, axisOnAssign: true, writeBackDiffers: true } });
    const { perf: b0 } = await readyMock(mBoth);
    await rawRequest(mBoth, encodeDks({ pos: { row: 1, col: 0 }, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.0] }));
    const b1 = await mBoth.getPerformance({ row: 1, col: 0 });
    expect(b1.mode).toBe(0);
    expect(b1.axis).not.toBe(b0.axis);
    // First 04 02 after 06 02 stores different rtPress
    await rawRequest(mBoth, encodePerformance({ row: 1, col: 0 }, { ...b1, rtPress: 0.5 }));
    const b2 = await mBoth.getPerformance({ row: 1, col: 0 });
    expect(b2.rtPress).not.toBe(0.5);
  });

  it('mismatchOn, hueRecompute, effectColours', async () => {
    const mMis = createGenericMock('g60', { latencyMs: 0, quirks: { mismatchOn: '02 0d 00' } });
    await readyMock(mMis);
    await mMis.setRgbSleep(30);
    expect(await mMis.getRgbSleep()).not.toBe(30);

    const mHue = createGenericMock('g60', { latencyMs: 0, quirks: { hueRecompute: true } });
    await readyMock(mHue);
    const pal = await mHue.getPalette(0);
    await rawRequest(mHue, encodePalette(0, pal.map((e) => ({ ...e, r: 120, g: 50, b: 10 }))));
    const palAfter = await mHue.getPalette(0);
    expect(palAfter[0].hue).not.toBe(pal[0].hue);

    const mEff = createGenericMock('g60', { latencyMs: 0, quirks: { effectColours: true } });
    await readyMock(mEff);
    const leds = await mEff.readLedMatrix(0, [0]);
    expect(leds[0]).toEqual({ r: 0, g: 0, b: 0, custom: false });
  });

  it('timeoutOn, timeoutWriteOn, echoOtherOn, noEchoOn, shortReplyOn, missing', async () => {
    vi.useFakeTimers();

    // missing: fails from connect before any write
    const mMiss = createGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 0d 01' } });
    const pMiss = mMiss.getRgbSleep().catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await pMiss).toBeInstanceOf(TransportTimeoutError);

    // timeoutOn: works before write, times out after write
    const mTo = createGenericMock('g60', { latencyMs: 0, quirks: { timeoutOn: '02 0d 01' } });
    const initP = readyMock(mTo);
    await vi.runAllTimersAsync();
    await initP;
    const writeP = mTo.setRgbSleep(10);
    await vi.runAllTimersAsync();
    await writeP;
    const readAfter = mTo.getRgbSleep().catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await readAfter).toBeInstanceOf(TransportTimeoutError);

    // timeoutWriteOn: write times out, yet value is still stored in RAM
    const mTw = createGenericMock('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '02 0d 00' } });
    const initTw = readyMock(mTw);
    await vi.runAllTimersAsync();
    await initTw;
    const twErr = mTw.setRgbSleep(42).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await twErr).toBeInstanceOf(TransportTimeoutError);
    const verifyTw = mTw.getRgbSleep();
    await vi.runAllTimersAsync();
    expect(await verifyTw).toBe(42);

    // echoOtherOn on 04 01 -> replyMatches fails -> timeout
    const mEcho = createGenericMock('g60', { latencyMs: 0, quirks: { echoOtherOn: '04 01' } });
    mEcho.setSupport('generic');
    const echoErr = mEcho.getPerformance({ row: 1, col: 0 }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await echoErr).toBeInstanceOf(TransportTimeoutError);

    // noEchoOn on 02 0d 01 -> NoEchoError
    const mNoEcho = createGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0d 01' } });
    mNoEcho.setSupport('generic');
    const noEchoP = mNoEcho.getRgbSleep().catch((e: Error) => e);
    await vi.runAllTimersAsync();
    expect(await noEchoP).toBeInstanceOf(NoEchoError);

    // shortReplyOn bytes: 0 -> zero record; bytes: 2 -> cut after 2 bytes
    const mShort0 = createGenericMock('g60', { latencyMs: 0, quirks: { shortReplyOn: { cmd: '04 01', bytes: 0 } } });
    mShort0.setSupport('generic');
    const pShort0 = mShort0.getPerformance({ row: 1, col: 0 });
    await vi.runAllTimersAsync();
    const rec0 = await pShort0;
    expect(rec0.axisRangeMax).toBe(0);
    expect(rec0.normalPress).toBe(0);

    const mShort4 = createGenericMock('g60', { latencyMs: 0, quirks: { shortReplyOn: { cmd: '04 01', bytes: 4 } } });
    mShort4.setSupport('generic');
    const pShort4 = mShort4.getPerformance({ row: 1, col: 0 });
    await vi.runAllTimersAsync();
    const rec4 = await pShort4;
    expect(rec4.normalPress).toBe(2.0);
    expect(rec4.axisRangeMax).toBe(0);
  });

  it('protocol, areas, profiles, range, seenCode, undecodable, serial, switchProfileAt, disconnectAt', async () => {
    const m = createGenericMock('g60', {
      latencyMs: 0,
      quirks: {
        protocol: '1.4.2.3',
        areas: 3,
        profiles: 2,
        range: { key: '1,0', um: 4500 },
        seenCode: { where: 'layer1', code: 0xf300 },
        undecodable: '1,0',
        serial: '000000000000000000000000',
      },
    });
    expect(await m.getProtocolVersion()).toEqual({ main: 1, sub: 4, hardware: 2, software: 3 });
    expect((await m.getDeviceInfo()).serialHex).toBe('000000000000000000000000');
    m.setSupport('generic');
    expect(await m.getProfileCount()).toBe(2);
    expect((await m.getLightingAreas()).shapes).toHaveLength(3);
    expect((await m.getPerformance({ row: 1, col: 0 })).axisRangeMax).toBe(4500);
    expect((await m.getKeymapRow(1, 1))[0]).toBe(0xf300);
    expect((await m.getAdvanced({ row: 1, col: 0 })).type).toBe('UNKNOWN');

    // switchProfileAt: switches profile on frame 2
    const mSw = createGenericMock('g60', { latencyMs: 0, quirks: { switchProfileAt: 2 } });
    mSw.setSupport('generic');
    expect(await mSw.getActiveProfile()).toBe(0); // frame 1
    expect(await mSw.getActiveProfile()).toBe(1); // frame 2 -> switched

    // disconnectAt: drops connection on frame 2
    const mDisc = createGenericMock('g60', { latencyMs: 0, quirks: { disconnectAt: 2 } });
    let dropped = false;
    mDisc.onDisconnect(() => { dropped = true; });
    await mDisc.getDeviceInfo(); // frame 1
    await expect(mDisc.getProtocolVersion()).rejects.toThrow('disconnected'); // frame 2
    expect(dropped).toBe(true);
    expect(mDisc.connected).toBe(false);
  });

  it('devQuirksFromSearch parses ?quirk= only with ?mock= in DEV, and returns undefined when DEV is false', () => {
    expect(devMockNameFromSearch('?mock=gmax')).toBe('gmax');
    expect(devMockNameFromSearch('?mock=g12')).toBe('g12');
    expect(devQuirksFromSearch('?quirk=tuningReset')).toBeUndefined(); // missing ?mock=
    expect(devQuirksFromSearch('?mock=g60&quirk=tuningReset&quirk=roundStep:10&quirk=switchProfileAt:5&quirk=range:1,0:4500&quirk=shortReplyOn:04%2001:4')).toEqual({
      tuningReset: true,
      roundStep: 10,
      switchProfileAt: 5,
      range: { key: '1,0', um: 4500 },
      shortReplyOn: { cmd: '04 01', bytes: 4 },
    });

    vi.stubEnv('DEV', false);
    expect(devQuirksFromSearch('?mock=g60&quirk=tuningReset')).toBeUndefined();
  });

  it('lightingBase write in generic mock stores and reads back cleanly', async () => {
    const m = createGenericMock('g60', { latencyMs: 0 });
    await readyMock(m);
    await rawRequest(m, encodeLightingBase({ area: 0, open: true, openMode: 3, mode: 5, brightness: 40, speed: 60, direction: 1, paletteIndex: 2 }));
    const rb = await m.getLightingBase(0);
    expect(rb).toEqual({ area: 0, open: true, openMode: 3, mode: 5, brightness: 40, speed: 60, direction: 1, paletteIndex: 2 });
  });
});
