// MKB-W step 1 — RG3 transport-level limit tests across all 6 write mocks (DESIGN §14.8, §16.3).
// Covers every §14.8 row, W1–W3, W5, policy-limits vs hard-bounds split, readBackOf, APPLIED_AT_ONCE,
// and kills MW3-1..MW3-9, MW3-11..MW3-14.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  GENERIC_ROWS, LED_RECORDS_PER_PACKET, SAVE_GROUP,
  UnsafeCommandError,
  createGenericMock,
} from '../src/protocol';
import type { GenericMockQuirks, WriteMockName } from '../src/protocol/mockGeneric';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import {
  APPLIED_AT_ONCE, checkGenericWrite, createGenericFacts, isAppliedAtOnce, kindOf, readBackOf,
} from '../src/protocol/genericWrite';
import type { GenericFacts, RestoreSource, WriteKind } from '../src/protocol/genericWrite';
import {
  encodeClearAdvanced, encodeColors, encodeDks, encodeLightingBase, encodeMpt, encodePalette,
  encodePerformance, encodeRappySnappyPair, encodeSocdPair, le16,
} from '../src/protocol/codec';
import type { BaseTransport, KeyPos, Performance } from '../src/protocol';

const ALL_WRITE_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];
const ALL_KIND_SET: ReadonlySet<WriteKind> = new Set(ALL_WRITE_KINDS);

const rawRequest = (t: BaseTransport, payload: number[]) =>
  (t as unknown as { request(p: number[]): Promise<Uint8Array> }).request(payload);

/** Connect & hydrate a generic mock through its typed reads ONLY (never handing facts from outside). */
async function setupMock(name: WriteMockName, quirks?: GenericMockQuirks) {
  const mock = createGenericMock(name, { latencyMs: 0, quirks });
  await mock.getDeviceInfo();
  const protocol = await mock.getProtocolVersion();
  mock.setSupport('generic');
  const profileCount = await mock.getProfileCount();
  let activeProfile: number | null = null;
  if (profileCount >= 1 && profileCount <= 4) {
    activeProfile = await mock.getActiveProfile();
    for (let p = 0; p < profileCount; p++) await mock.getProfileName(p);
  }
  const rtStep = await mock.getRtPrecision();
  const areas = await mock.getLightingAreas();
  const rgbSleep = await mock.getRgbSleep();

  const keys: KeyPos[] = [];
  const rowsWithKeys = new Set<number>();
  for (const r of GENERIC_ROWS) {
    const entries = await mock.getLayoutStyle(r);
    for (let c = 0; c < 21; c++) {
      if (entries[c]?.ratio) {
        keys.push({ row: r, col: c });
        rowsWithKeys.add(r);
      }
    }
  }
  const firstKey = keys[0];
  const secondKey = keys[1];

  // Read layer 0 on rows with keys, plus first/second keys' perf and advanced records.
  for (const r of rowsWithKeys) await mock.getKeymapRow(0, r);
  const perf0 = await mock.getPerformance(firstKey);
  await mock.getPerformance(secondKey);
  await mock.getAdvanced(firstKey);
  await mock.getAdvanced(secondKey);

  // Read lighting base, palette, and LED pages for listed areas 0..1 when not truncated.
  if (!areas.truncated) {
    for (const sh of areas.shapes) {
      if (sh.id > 1) continue;
      await mock.getLightingBase(sh.id);
      await mock.getPalette(sh.id);
      if (sh.rows >= 2 && sh.rows <= 6 && sh.cols <= 21) {
        await mock.readLedMatrix(sh.id);
      }
    }
  }

  mock.grantGenericWrites(ALL_WRITE_KINDS);
  mock.setGenericBeforeSend(() => {});
  return { mock, protocol, profileCount, activeProfile, rtStep, areas, rgbSleep, keys, firstKey, secondKey, perf0 };
}

/** Expects `request(payload)` to be refused with UnsafeCommandError and 0 new frames sent to mock.frameLog. */
async function expectRefusedNoSend(mock: ReturnType<typeof createGenericMock>, payload: number[], label?: string) {
  const before = mock.frameLog.length;
  await expect(rawRequest(mock, payload), label).rejects.toThrow(UnsafeCommandError);
  expect(mock.frameLog.length, `${label ?? 'frame'} must send 0 frames`).toBe(before);
}

// ------------------------------------------------------------------ Pure helpers

describe('genericWrite pure helpers (kindOf, readBackOf, APPLIED_AT_ONCE)', () => {
  it('classifies every WriteKind, commit, and never-list / read commands', () => {
    expect(kindOf([0x05, 0x02, 0, 0])).toBe('lightBase');
    expect(kindOf([0x05, 0x02, 0, 1])).toBe('palette');
    expect(kindOf([0x05, 0x04, 0, 0])).toBe('ledPage');
    expect(kindOf([0x03, 0x04, 0, 1, 0, 4, 0])).toBe('keymap');
    expect(kindOf([0x04, 0x02, 1, 0, 1])).toBe('perf');
    expect(kindOf([0x06, 0x02, 1, 0, 0])).toBe('advanced');
    expect(kindOf([0x02, 0x03, 0x02, 0])).toBe('profileSelect');
    expect(kindOf([0x02, 0x03, 0x04, 0, 0x41])).toBe('profileName');
    expect(kindOf([0x02, 0x0d, 0x00, 10, 0])).toBe('rgbSleep');
    expect(kindOf([0x02, 0x02, 2])).toBe('commit');

    // Never-list and reads -> null
    for (const p of [
      [0x02, 0x01], [0x02, 0x04, 0x02, 0], [0x02, 0x05, 0x02, 0], [0x02, 0x06, 0x00],
      [0x02, 0x10, 0x00, 1], [0x02, 0x12, 0x00], [0x07, 0x02, 0], [0x07, 0x04, 0, 0],
      [0x08, 0x01], [0x10, 0x01], [0x04, 0x01, 1, 0], [0x01, 0x02],
    ]) {
      expect(kindOf(p)).toBeNull();
    }
  });

  it('maps every §14.7 write to its exact read-back request', () => {
    expect(readBackOf([0x05, 0x02, 1, 0, 1, 0, 80, 50, 0, 0])).toEqual([0x05, 0x01, 1, 0]);
    expect(readBackOf([0x05, 0x02, 0, 1, 0])).toEqual([0x05, 0x01, 0, 1]);
    expect(readBackOf([0x05, 0x04, 0, 3])).toEqual([0x05, 0x03, 0, 3]);
    expect(readBackOf([0x03, 0x04, 2, 1, 5, 4, 0])).toEqual([0x03, 0x03, 2, 1, 5]);
    expect(readBackOf([0x04, 0x02, 2, 3, 1])).toEqual([0x04, 0x01, 2, 3]);
    expect(readBackOf([0x06, 0x02, 2, 3, 0])).toEqual([0x06, 0x01, 2, 3, 0]);
    expect(readBackOf([0x02, 0x03, 0x02, 2])).toEqual([0x02, 0x03, 0x01]);
    expect(readBackOf([0x02, 0x03, 0x04, 2, 0x41])).toEqual([0x02, 0x03, 0x03, 2]);
    expect(readBackOf([0x02, 0x0d, 0x00, 30, 0])).toEqual([0x02, 0x0d, 0x01]);
    expect(readBackOf([0x02, 0x02, 2])).toBeNull();
  });

  it('marks exactly 02 03 02, 02 03 04, and 02 0D 00 as APPLIED_AT_ONCE', () => {
    expect(APPLIED_AT_ONCE).toEqual([[0x02, 0x03, 0x02], [0x02, 0x03, 0x04], [0x02, 0x0d, 0x00]]);
    expect(isAppliedAtOnce([0x02, 0x03, 0x02, 1])).toBe(true);
    expect(isAppliedAtOnce([0x02, 0x03, 0x04, 0, 0x41])).toBe(true);
    expect(isAppliedAtOnce([0x02, 0x0d, 0x00, 5, 0])).toBe(true);
    expect(isAppliedAtOnce([0x04, 0x02, 1, 0, 1])).toBe(false);
    expect(isAppliedAtOnce([0x02, 0x02, 2])).toBe(false);
  });
});

// ------------------------------------------------------------------ Parameterised RG3 across all 6 write mocks

describe.each(WRITE_MOCK_NAMES)('RG3 limits on %s (parameterised)', (mockName) => {
  it('RGB sleep: 0 and 120 allowed, 121 refused with 0 frames sent (MW3-13)', async () => {
    const { mock } = await setupMock(mockName);
    await rawRequest(mock, [0x02, 0x0d, 0x00, ...le16(0)]);
    await rawRequest(mock, [0x02, 0x0d, 0x00, ...le16(120)]);
    await expectRefusedNoSend(mock, [0x02, 0x0d, 0x00, ...le16(121)], 'rgbSleep 121');
  });

  it('profile select, profile name (32 / 33 / split UTF-8), and godd count-6 refusal (MW3-2, MW3-12)', async () => {
    if (mockName === 'godd') {
      // godd has profileCount = 6 -> every profile-tagged write is refused!
      const { mock, firstKey, perf0 } = await setupMock('godd');
      await expectRefusedNoSend(mock, [0x02, 0x03, 0x02, 0], 'godd profileSelect');
      await expectRefusedNoSend(mock, [0x02, 0x03, 0x04, 0, 0x41], 'godd profileName');
      await expectRefusedNoSend(mock, [0x03, 0x04, 0, firstKey.row, firstKey.col, 0x04, 0], 'godd keymap');
      await expectRefusedNoSend(mock, encodePerformance(firstKey, perf0), 'godd perf');
      await expectRefusedNoSend(mock, encodeClearAdvanced(firstKey), 'godd advanced');
      await expectRefusedNoSend(mock, [0x05, 0x02, 0, 0, 3, 0, 80, 50, 0, 0], 'godd lightBase');
      return;
    }

    const { mock } = await setupMock(mockName);
    // Profile count 4: p=3 allowed, p=4 refused
    await expectRefusedNoSend(mock, [0x02, 0x03, 0x02, 4], 'profile 4');
    // Profile name: 32 ASCII bytes allowed, 33 refused, empty refused, split UTF-8 refused
    const ok32 = [0x02, 0x03, 0x04, 0, ...Array.from({ length: 32 }, () => 0x61)];
    await rawRequest(mock, ok32);
    const bad33 = [0x02, 0x03, 0x04, 0, ...Array.from({ length: 33 }, () => 0x61)];
    await expectRefusedNoSend(mock, bad33, 'name 33 bytes');
    await expectRefusedNoSend(mock, [0x02, 0x03, 0x04, 0], 'empty name');
    // Split UTF-8: first 2 bytes of '€' (E2 82 AC) without third byte
    await expectRefusedNoSend(mock, [0x02, 0x03, 0x04, 0, 0x61, 0xe2, 0x82], 'split UTF-8');
    // Profile 3 select allowed (do last since it drops per-profile facts)
    await rawRequest(mock, [0x02, 0x03, 0x02, 3]);
  });

  it('travel limits: floor 0.1 mm, rangeMax, rtPress 2.0 mm, deadZone 1.0 mm, grid, sensor block W1 (MW3-4..MW3-8)', async () => {
    const quirks: GenericMockQuirks | undefined = mockName === 'godd' ? { profiles: 4 } : undefined;
    const { mock, firstKey, perf0, rtStep } = await setupMock(mockName, quirks);
    const stepUm = Math.round(rtStep * 1000);
    const rangeUm = perf0.axisRangeMax;
    const maxActUm = Math.floor(Math.min(rangeUm, 4000) / stepUm) * stepUm;
    const maxActMm = maxActUm / 1000;

    // At upper actuation limit (min(rangeMax, 4.0)) -> passes
    await rawRequest(mock, encodePerformance(firstKey, { ...perf0, normalPress: maxActMm, normalRelease: maxActMm }));
    // One step past actuation limit -> refused with 0 frames sent
    const pastActMm = (maxActUm + stepUm) / 1000;
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, normalPress: pastActMm, normalRelease: pastActMm }), 'past actuation cap');

    // At 0.100 mm floor -> passes; 0.099 mm -> refused (MW3-5)
    await rawRequest(mock, encodePerformance(firstKey, { ...perf0, normalPress: 0.1, normalRelease: 0.1 }));
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, normalPress: 0.099, normalRelease: 0.099 }), 'below 0.1 floor');

    // rtPress at 2.000 passes; 2.001 refused
    await rawRequest(mock, encodePerformance(firstKey, { ...perf0, rtPress: 2.0 }));
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, rtPress: 2.001 }), 'rtPress 2.001');

    // Dead zone at 1.000 passes; 1.001 refused
    await rawRequest(mock, encodePerformance(firstKey, { ...perf0, pressDeadStroke: 1.0 }));
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, pressDeadStroke: 1.001 }), 'deadZone 1.001');

    // normalRelease differing from normalPress and from latest read -> refused
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, normalPress: 1.5, normalRelease: 1.2 }), 'normalRelease mismatch');

    // W1 sensor block: axis + 1, calibrate flipped, axisV2Id/Range/Coef changed -> all refused (MW3-7, MW3-8)
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, axis: perf0.axis + 1 }), 'W1 axis');
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, calibrate: perf0.calibrate ? 0 : 1 }), 'W1 calibrate');
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, axisV2Id: perf0.axisV2Id + 1 }), 'W1 axisV2Id');
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, axisRangeMax: perf0.axisRangeMax - 10 }), 'W1 axisRangeMax');
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, axisCoefficient: perf0.axisCoefficient + 1 }), 'W1 axisCoefficient');

    // Step grid on g12 (10 µm): 1.230 allowed, 1.235 refused (MW3-4)
    if (mockName === 'g12') {
      await rawRequest(mock, encodePerformance(firstKey, { ...perf0, normalPress: 1.23, normalRelease: 1.23 }));
      await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, normalPress: 1.235, normalRelease: 1.235 }), 'g12 off-grid');
    }

    // Mode 2 on 1.2 mocks (g12, gtwin): refused unless key reports mode 2; on 1.3 mocks: allowed
    const mode2Frame = encodePerformance(firstKey, { ...perf0, mode: 2 });
    if (mockName === 'g12' || mockName === 'gtwin') {
      await expectRefusedNoSend(mock, mode2Frame, 'mode 2 on proto 1.2');
    } else {
      await rawRequest(mock, mode2Frame);
    }
  });

  it('keymap limits: key cell, non-key cell, HID 0x04, unseen function code, blocked 0xF200 (MW3-9)', async () => {
    const quirks: GenericMockQuirks | undefined = mockName === 'godd' ? { profiles: 4 } : undefined;
    const { mock, firstKey } = await setupMock(mockName, quirks);
    // Standard HID usage 0x04 allowed on key cell
    await rawRequest(mock, [0x03, 0x04, 0, firstKey.row, firstKey.col, ...le16(0x04)]);
    // Non-key cell (row 5, col 20 is empty on all 6 mocks) refused
    await expectRefusedNoSend(mock, [0x03, 0x04, 0, 5, 20, ...le16(0x04)], 'non-key cell');
    // Unread layer 2 refused
    await expectRefusedNoSend(mock, [0x03, 0x04, 2, firstKey.row, firstKey.col, ...le16(0x04)], 'unread layer');
    // Unseen function code 0x20e9 (Vol+) refused (MW3-9)
    await expectRefusedNoSend(mock, [0x03, 0x04, 0, firstKey.row, firstKey.col, ...le16(0x20e9)], 'unseen Vol+');
    // Blocked 0xF200 refused
    await expectRefusedNoSend(mock, [0x03, 0x04, 0, firstKey.row, firstKey.col, ...le16(0xf200)], 'blocked F200');
  });

  it('advanced limits: DKS deadzones, MPT depths, SOCD/RS delay 50/51, type 3, blocked 0xF20A', async () => {
    const quirks: GenericMockQuirks | undefined = mockName === 'godd' ? { profiles: 4 } : undefined;
    const { mock, firstKey, secondKey } = await setupMock(mockName, quirks);

    // DKS: 3.3 allowed on default >= 3.31 mm key, 3.4 refused
    const okDks = encodeDks({ pos: firstKey, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.3] });
    await rawRequest(mock, okDks);
    const badDks = encodeDks({ pos: firstKey, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.4] });
    await expectRefusedNoSend(mock, badDks, 'DKS 3.4');

    // MPT: valid 0.5, 1.0, 2.0 allowed; 3.4 refused (when range < 3.4 or check range 3.0 below)
    const okMpt = encodeMpt({ pos: firstKey, keycodes: [0x04, 0x05, 0x06], depths: [0.5, 1.0, 2.0] });
    await rawRequest(mock, okMpt);
    // Non-0.1mm step MPT depth refused
    const badStepMpt = encodeMpt({ pos: firstKey, keycodes: [0x04, 0x05, 0x06], depths: [0.55, 1.0, 2.0] });
    await expectRefusedNoSend(mock, badStepMpt, 'MPT off 0.1 step');

    // SOCD: delay 50 allowed, delay 51 refused, same-key partner refused, non-key partner refused
    const [socd50] = encodeSocdPair({ first: firstKey, second: secondKey, keycodes: [0x04, 0x07], delay: 50, mode: 1 });
    await rawRequest(mock, socd50);
    const [socd51] = encodeSocdPair({ first: firstKey, second: secondKey, keycodes: [0x04, 0x07], delay: 51, mode: 1 });
    await expectRefusedNoSend(mock, socd51, 'SOCD delay 51');
    const [rs50] = encodeRappySnappyPair({ first: firstKey, second: secondKey, keycodes: [0x04, 0x07], delay: 50 });
    await rawRequest(mock, rs50);
    const [rs51] = encodeRappySnappyPair({ first: firstKey, second: secondKey, keycodes: [0x04, 0x07], delay: 51 });
    await expectRefusedNoSend(mock, rs51, 'RS delay 51');

    // Type 3 (MT) refused
    await expectRefusedNoSend(mock, [0x06, 0x02, firstKey.row, firstKey.col, 3, 0x04, 0, 0x05, 0, 200, 0], 'type 3');
    // Output code 0xF20A (Link, blocked) refused
    const blockedAdv = encodeDks({ pos: firstKey, keycodes: [0xf20a, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.0] });
    await expectRefusedNoSend(mock, blockedAdv, 'blocked 0xF20A');
  });

  it('lighting base, palette hue X1, LED pages & strip refusal, open mode W5 (MW3-11)', async () => {
    const quirks: GenericMockQuirks | undefined = mockName === 'godd' ? { profiles: 4, areas: 2 } : undefined;
    const { mock, areas } = await setupMock(mockName, quirks);
    const area0 = areas.areas[0];
    const shape0 = areas.shapes[0];

    // Base: mode count - 1 allowed, mode count refused; brightness 100/101; speed 100/101; openMode W5
    const okBase = encodeLightingBase({ area: 0, open: true, openMode: 3, mode: area0.modes - 1, brightness: 100, speed: 100, direction: 1, paletteIndex: 7 });
    await rawRequest(mock, okBase);
    await expectRefusedNoSend(mock, encodeLightingBase({ area: 0, open: true, openMode: 3, mode: area0.modes, brightness: 80, speed: 50, direction: 0, paletteIndex: 0 }), 'mode >= count');
    await expectRefusedNoSend(mock, encodeLightingBase({ area: 0, open: true, openMode: 3, mode: 0, brightness: 101, speed: 50, direction: 0, paletteIndex: 0 }), 'brightness 101');
    await expectRefusedNoSend(mock, encodeLightingBase({ area: 0, open: true, openMode: 3, mode: 0, brightness: 80, speed: 101, direction: 0, paletteIndex: 0 }), 'speed 101');
    await expectRefusedNoSend(mock, encodeLightingBase({ area: 0, open: true, openMode: 3, mode: 0, brightness: 80, speed: 50, direction: 2, paletteIndex: 0 }), 'direction 2');
    await expectRefusedNoSend(mock, encodeLightingBase({ area: 0, open: true, openMode: 3, mode: 0, brightness: 80, speed: 50, direction: 0, paletteIndex: 8 }), 'paletteIndex 8');
    // W5: openMode 0 allowed; any other non-zero openMode (e.g. 2) refused (MW3-11)
    await rawRequest(mock, encodeLightingBase({ area: 0, open: false, openMode: 0, mode: 0, brightness: 80, speed: 50, direction: 0, paletteIndex: 0 }));
    await expectRefusedNoSend(mock, [0x05, 0x02, 0, 0, 2, 0, 80, 50, 0, 0], 'W5 wrong openMode');

    // Palette: hue matching board read allowed, changed hue refused
    const pal = await mock.getPalette(0);
    await rawRequest(mock, encodePalette(0, pal.map((e) => ({ ...e, r: 100 }))));
    const badPal = pal.map((e, i) => (i === 0 ? { ...e, hue: (e.hue + 1) & 0xff } : e));
    await expectRefusedNoSend(mock, encodePalette(0, badPal), 'changed palette hue');

    // LED page: last valid page allowed, past-count record non-zero refused
    const ledTotal = shape0.rows * 21;
    const lastPage = Math.ceil(ledTotal / LED_RECORDS_PER_PACKET) - 1;
    const inPageCount = ledTotal - lastPage * LED_RECORDS_PER_PACKET;
    const okPageRecs = Array.from({ length: inPageCount }, () => ({ r: 10, g: 20, b: 30, custom: true }));
    await rawRequest(mock, [0x05, 0x04, 0, lastPage, ...encodeColors(okPageRecs)]);
    if (inPageCount < LED_RECORDS_PER_PACKET) {
      // Non-zero past-count slot on last page refused
      const badPast = [0x05, 0x04, 0, lastPage, ...encodeColors(Array.from({ length: LED_RECORDS_PER_PACKET }, () => ({ r: 1, g: 0, b: 0, custom: true })))];
      await expectRefusedNoSend(mock, badPast, 'past-count LED non-zero');
    }
    // Strip (area 1 on g75, gtwin, gmax, godd-2areas): base allowed, LED page refused!
    if (areas.shapes.some((s) => s.id === 1 && s.rows === 1)) {
      await rawRequest(mock, encodeLightingBase({ area: 1, open: true, openMode: 1, mode: 0, brightness: 50, speed: 50, direction: 0, paletteIndex: 0 }));
      await expectRefusedNoSend(mock, [0x05, 0x04, 1, 0, ...encodeColors([])], 'strip LED page refused');
    }
  });
});

// ------------------------------------------------------------------ Specific quirk-driven RG3 cases & direct checkGenericWrite

describe('RG3 specific quirk cases & policy-vs-hard-bounds (MW3-1..MW3-14)', () => {
  it('area cap: areas:3 quirk on g60 allows areas 0 and 1, refuses area 2 in both request() and checkGenericWrite (MW3-1)', async () => {
    const { mock, areas } = await setupMock('g60', { areas: 3 });
    expect(areas.shapes).toHaveLength(3);
    expect(areas.truncated).toBe(false);
    await rawRequest(mock, encodeLightingBase({ area: 0, open: true, openMode: 3, mode: 0, brightness: 50, speed: 50, direction: 0, paletteIndex: 0 }));
    await rawRequest(mock, encodeLightingBase({ area: 1, open: true, openMode: 1, mode: 0, brightness: 50, speed: 50, direction: 0, paletteIndex: 0 }));
    await expectRefusedNoSend(mock, [0x05, 0x02, 2, 0, 1, 0, 50, 50, 0, 0], 'area 2 via request');

    // Direct checkGenericWrite call kills MW3-1 even though safety.ts also caps area 0–1
    const facts = createGenericFacts();
    facts.profileCount = 4;
    facts.activeProfile = 0;
    facts.lightingAreas = areas;
    facts.lightBase.set(2, { area: 2, open: true, openMode: 1, mode: 0, brightness: 50, speed: 50, direction: 0, paletteIndex: 0 });
    facts.openModes.set(2, 1);
    expect(checkGenericWrite([0x05, 0x02, 2, 0, 1, 0, 50, 50, 0, 0], facts, ALL_KIND_SET, 'edit')).not.toBeNull();
  });

  it('profile count-2 quirk refuses p=2 and allows p=1 (MW3-2)', async () => {
    const { mock } = await setupMock('g60', { profiles: 2 });
    await expectRefusedNoSend(mock, [0x02, 0x03, 0x02, 2], 'profile 2 on count-2');
    await expectRefusedNoSend(mock, [0x02, 0x03, 0x04, 2, 0x41], 'profileName 2 on count-2');
    await rawRequest(mock, [0x02, 0x03, 0x02, 1]);
  });

  it('LED page past count on 5-row matrix (105 LEDs = 7 pages 0..6): page 6 allowed, page 7 refused (MW3-3)', async () => {
    // godd area 0 is 5x15 -> 105 LEDs = pages 0..6 (page 7 is <= 8 in safety.ts, so kills MW3-3!)
    const { mock, areas } = await setupMock('godd', { profiles: 4, areas: 1 });
    await rawRequest(mock, [0x05, 0x04, 0, 6, ...encodeColors([])]);
    await expectRefusedNoSend(mock, [0x05, 0x04, 0, 7, ...encodeColors([])], 'page 7 on 5-row matrix');

    // Direct checkGenericWrite with page 7 present in ledPages and all-zero records isolates page >= maxPages (kills MW3-3)
    const facts = createGenericFacts();
    facts.profileCount = 4;
    facts.activeProfile = 0;
    facts.lightingAreas = areas;
    facts.ledPages.set('0,7', Array.from({ length: 15 }, () => ({ r: 0, g: 0, b: 0, custom: false })));
    expect(checkGenericWrite([0x05, 0x04, 0, 7, ...encodeColors([])], facts, ALL_KIND_SET, 'edit')).not.toBeNull();
  });

  it('4.5 mm range quirk on g75: 4.000 allowed, 4.001 refused (MW3-6)', async () => {
    const { mock, firstKey, perf0 } = await setupMock('g75', { range: { key: '0,0', um: 4500 } });
    expect(perf0.axisRangeMax).toBe(4500);
    await rawRequest(mock, encodePerformance(firstKey, { ...perf0, normalPress: 4.0, normalRelease: 4.0 }));
    await expectRefusedNoSend(mock, encodePerformance(firstKey, { ...perf0, normalPress: 4.001, normalRelease: 4.001 }), '4.001 on 4.5 mm key');
  });

  it('3.0 mm range quirk on g60: DKS deadzone 3.0 allowed, 3.1 refused', async () => {
    const { mock, firstKey, perf0 } = await setupMock('g60', { range: { key: '1,0', um: 3000 } });
    expect(perf0.axisRangeMax).toBe(3000);
    await rawRequest(mock, encodeDks({ pos: firstKey, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.0] }));
    await expectRefusedNoSend(mock, encodeDks({ pos: firstKey, keycodes: [0x04, 0, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.5, 3.1] }), 'DKS 3.1 on 3.0 mm key');
  });

  it('W3 seenCode quirk: layer1 code allowed after layer 1 read; factory 03 06 code allowed after D9 read', async () => {
    const volUp = 0x20e9;
    // 1. layer1 quirk
    const s1 = await setupMock('g60', { seenCode: { where: 'layer1', code: volUp } });
    await expectRefusedNoSend(s1.mock, [0x03, 0x04, 0, s1.firstKey.row, s1.firstKey.col, ...le16(volUp)], 'before layer1 read');
    await s1.mock.getKeymapRow(1, s1.firstKey.row);
    await rawRequest(s1.mock, [0x03, 0x04, 0, s1.firstKey.row, s1.firstKey.col, ...le16(volUp)]);

    // 2. factory 03 06 quirk (D9)
    const s2 = await setupMock('g60', { seenCode: { where: 'factory', code: volUp } });
    await expectRefusedNoSend(s2.mock, [0x03, 0x04, 0, s2.firstKey.row, s2.firstKey.col, ...le16(volUp)], 'before 03 06 read');
    await s2.mock.getDefaultKeymapRow(0, 0, s2.firstKey.row);
    await rawRequest(s2.mock, [0x03, 0x04, 0, s2.firstKey.row, s2.firstKey.col, ...le16(volUp)]);
  });

  it('W3 blocked code 0xF200: refused even when seen, cell holding 0xF200 refused, restoreLocal never lifts blocked code (MW3-14)', async () => {
    const s = await setupMock('g60', { seenCode: { where: 'layer1', code: 0xf200 } });
    // Read layer 1 so 0xF200 enters seenCodes AND occupies cell (1, 1, 0)
    await s.mock.getKeymapRow(1, s.firstKey.row);
    // Writing 0xF200 to another key (layer 0) -> refused even though seen
    await expectRefusedNoSend(s.mock, [0x03, 0x04, 0, s.secondKey.row, s.secondKey.col, ...le16(0xf200)], 'seen F200 on layer 0');
    // Writing ANY code (even 0x04!) to cell (1, 1, 0) that holds 0xF200 -> refused
    await expectRefusedNoSend(s.mock, [0x03, 0x04, 1, s.firstKey.row, s.firstKey.col, ...le16(0x04)], 'overwrite F200 cell');
    await expectRefusedNoSend(s.mock, [0x03, 0x04, 1, s.firstKey.row, s.firstKey.col, ...le16(0xf200)], 'rewrite F200 to F200 cell');

    // Direct checkGenericWrite check (kills MW3-14 even though safety.ts also blocks 0xF200)
    const facts = createGenericFacts();
    facts.profileCount = 4;
    facts.activeProfile = 0;
    facts.keyCells.add('1,0');
    facts.keyCells.add('1,1');
    facts.keymapLayersRead.add(0);
    facts.keymap.set('0,1,0', 0x04);
    facts.keymap.set('0,1,1', 0xf200);
    facts.seenCodes.add(0xf200);
    const localSrc: RestoreSource = { keymap: new Map([['0,1,0', 0xf200]]) };
    expect(checkGenericWrite([0x03, 0x04, 0, 1, 0, ...le16(0xf200)], facts, ALL_KIND_SET, 'edit')).not.toBeNull();
    expect(checkGenericWrite([0x03, 0x04, 0, 1, 0, ...le16(0xf200)], facts, ALL_KIND_SET, 'restoreLocal', localSrc)).not.toBeNull();
    expect(checkGenericWrite([0x03, 0x04, 0, 1, 1, ...le16(0x04)], facts, ALL_KIND_SET, 'edit')).not.toBeNull();
  });

  it('W5 never-reported non-zero openMode refuses turning light on, allows 0', async () => {
    const mock = createGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => {
        if (req[0] === 0x05 && req[1] === 0x01 && req[2] === 0 && req[3] === 0) {
          return [0x05, 0x01, 0, 0, 0, 1, 80, 50, 0, 0]; // openMode = 0 (off)
        }
        return undefined;
      },
    });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getLightingAreas();
    await mock.getLightingBase(0);
    mock.grantGenericWrites(['lightBase']);
    mock.setGenericBeforeSend(() => {});

    await rawRequest(mock, [0x05, 0x02, 0, 0, 0, 1, 80, 50, 0, 0]);
    await expectRefusedNoSend(mock, [0x05, 0x02, 0, 0, 3, 1, 80, 50, 0, 0], 'W5 never-reported openMode 3');
  });

  it('W1 refuses an earlier-reported triple after the board reports a new triple (MW3-8)', async () => {
    let curId = 0x3001;
    const mock = createGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => {
        if (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0) {
          const p: Performance = {
            mode: 1, normalPress: 2, normalRelease: 2, rtFirstTouch: 1, rtPress: 0.5, rtRelease: 0.5,
            pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 0, calibrate: 1,
            axisV2Id: curId, axisRangeMax: 3310, axisCoefficient: 20000,
          };
          const enc = encodePerformance({ row: 1, col: 0 }, p);
          return [0x04, 0x01, ...enc.slice(2)];
        }
        return undefined;
      },
    });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(1);
    const earlier = await mock.getPerformance({ row: 1, col: 0 });
    curId = 0x3002;
    const latest = await mock.getPerformance({ row: 1, col: 0 });
    expect(earlier.axisV2Id).toBe(0x3001);
    expect(latest.axisV2Id).toBe(0x3002);

    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    // Writing back the earlier triple must be refused (only the LATEST 04 01 triple is allowed)
    await expectRefusedNoSend(mock, encodePerformance({ row: 1, col: 0 }, earlier), 'earlier triple');
    // Writing with the latest triple passes
    await rawRequest(mock, encodePerformance({ row: 1, col: 0 }, { ...latest, normalPress: 1.5, normalRelease: 1.5 }));
  });

  it('restoreLocal lifts policy limits (e.g. 0.05 mm floor, 4.2 mm <= rangeMax) while restoreFile does not; neither lifts hard bounds', () => {
    const facts: GenericFacts = createGenericFacts();
    facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
    facts.profileCount = 4;
    facts.activeProfile = 0;
    facts.stepUm = 10;
    facts.keyCells.add('1,0');
    const cur: Performance = {
      mode: 1, normalPress: 2.0, normalRelease: 2.0, rtFirstTouch: 1.0, rtPress: 0.5, rtRelease: 0.5,
      pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 0, calibrate: 1,
      axisV2Id: 0x3001, axisRangeMax: 4500, axisCoefficient: 20000,
    };
    facts.perf.set('1,0', cur);

    const outOfPolicy: Performance = { ...cur, normalPress: 4.2, normalRelease: 4.2, rtPress: 0.05 };
    const framePolicy = encodePerformance({ row: 1, col: 0 }, outOfPolicy);
    const src: RestoreSource = { perf: new Map([['1,0', outOfPolicy]]) };

    // edit & restoreFile refuse policy violation; restoreLocal allows it because it matches source
    expect(checkGenericWrite(framePolicy, facts, ALL_KIND_SET, 'edit', src)).not.toBeNull();
    expect(checkGenericWrite(framePolicy, facts, ALL_KIND_SET, 'restoreFile', src)).not.toBeNull();
    expect(checkGenericWrite(framePolicy, facts, ALL_KIND_SET, 'restoreLocal', src)).toBeNull();

    // Hard bound (above rangeMax 4500) is NEVER lifted even in restoreLocal!
    const overRange: Performance = { ...cur, normalPress: 4.6, normalRelease: 4.6 };
    const srcOver: RestoreSource = { perf: new Map([['1,0', overRange]]) };
    expect(checkGenericWrite(encodePerformance({ row: 1, col: 0 }, overRange), facts, ALL_KIND_SET, 'restoreLocal', srcOver)).not.toBeNull();
  });

  it('v6.48m M5: seen normalRelease per cell allows <= press in edit mode, refuses deeper/other-key/after-replug, and leaves restore unchanged', async () => {
    const mock = createGenericMock('g60', {
      latencyMs: 0,
      quirks: { separateRelease: true, persistUncommitted: true },
    });
    const evenKey: KeyPos = { row: 1, col: 0 };
    const oddKey: KeyPos = { row: 1, col: 1 };

    const initForPerf = async (trp: typeof mock) => {
      await trp.getDeviceInfo();
      await trp.getProtocolVersion();
      trp.setSupport('generic');
      await trp.getProfileCount();
      await trp.getActiveProfile();
      await trp.getRtPrecision();
      await trp.getLayoutStyle(1);
      const evenRec = await trp.getPerformance(evenKey);
      const oddRec = await trp.getPerformance(oddKey);
      trp.grantGenericWrites(['perf']);
      trp.setGenericBeforeSend(() => {});
      return { evenRec, oddRec };
    };

    const { evenRec, oddRec } = await initForPerf(mock);
    expect(evenRec).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });
    expect(oddRec).toMatchObject({ normalPress: 2.0, normalRelease: 2.0 });

    // Move evenKey to 1.4/1.4 and read back so cur.normalRelease is now 1.4 while 1.8 stays in evenKey's seen set.
    await rawRequest(mock, encodePerformance(evenKey, { ...evenRec, normalPress: 1.4, normalRelease: 1.4 }));
    const tiedRec = await mock.getPerformance(evenKey);
    expect(tiedRec).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });

    // 1. Seen release (1.8) <= press (2.3) is allowed on the same cell (e.g. undo back to 2.3/1.8)
    await rawRequest(mock, encodePerformance(evenKey, { ...tiedRec, normalPress: 2.3, normalRelease: 1.8 }));
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });

    // Move back to 1.4/1.4 so 1.8 is no longer cur.normalRelease
    await rawRequest(mock, encodePerformance(evenKey, { ...tiedRec, normalPress: 1.4, normalRelease: 1.4 }));
    const tiedAgain = await mock.getPerformance(evenKey);
    expect(tiedAgain).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });

    // 2. Seen release (1.8) deeper than press (1.5) is refused with 0 frames sent
    await expectRefusedNoSend(
      mock,
      encodePerformance(evenKey, { ...tiedAgain, normalPress: 1.5, normalRelease: 1.8 }),
      'seen release deeper than press',
    );

    // 3. Value seen only on another key (1.8 seen on evenKey, not oddKey) is refused on oddKey
    await expectRefusedNoSend(
      mock,
      encodePerformance(oddKey, { ...oddRec, normalPress: 2.3, normalRelease: 1.8 }),
      'release seen on another key',
    );

    // 4. Restore modes are unchanged: restoreFile still refuses seen release != current
    const facts: GenericFacts = createGenericFacts();
    facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
    facts.profileCount = 4;
    facts.activeProfile = 0;
    facts.stepUm = 10;
    facts.keyCells.add('1,0');
    facts.perf.set('1,0', tiedAgain);
    facts.seenNormalReleases.set('1,0', new Set([1800, 1400]));
    const undoFrame = encodePerformance(evenKey, { ...tiedAgain, normalPress: 2.3, normalRelease: 1.8 });
    expect(checkGenericWrite(undoFrame, facts, ALL_KIND_SET, 'edit')).toBeNull();
    expect(checkGenericWrite(undoFrame, facts, ALL_KIND_SET, 'restoreFile')).not.toBeNull();

    // 5. After a new connection (replug with 1.4/1.4 on board), old seen values are gone -> 2.3/1.8 is refused
    const mock2 = mock.replug();
    const { evenRec: afterReplug } = await initForPerf(mock2);
    expect(afterReplug).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
    await expectRefusedNoSend(
      mock2,
      encodePerformance(evenKey, { ...afterReplug, normalPress: 2.3, normalRelease: 1.8 }),
      'old seen release after new connection',
    );
  });

  it('v6.48m M5: profile scoping — a release seen on profile 2 does not allow it on profile 1', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const pos: KeyPos = { row: 1, col: 0 };

    // Seed profile 2 (0-based index 1) cell (1,0) to 2.0/1.8 while profile 1 (index 0) stays 2.0/2.0.
    const baseRec = await mock.getPerformance(pos);
    expect(baseRec).toMatchObject({ normalPress: 2.0, normalRelease: 2.0 });
    const p2Bytes = encodePerformance(pos, { ...baseRec, normalPress: 2.0, normalRelease: 1.8 }).slice(4, 20);
    const storage = (mock as unknown as {
      storage: { ram: { profiles: { perf: Map<string, number[]> }[] }; flash: { profiles: { perf: Map<string, number[]> }[] } };
    }).storage;
    storage.ram.profiles[1].perf.set(`${pos.row}:${pos.col}`, p2Bytes.slice());
    storage.flash.profiles[1].perf.set(`${pos.row}:${pos.col}`, p2Bytes.slice());

    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(1);
    mock.grantGenericWrites(['perf', 'profileSelect']);
    mock.setGenericBeforeSend(() => {});

    // Switch to profile 2 (index 1) the way the app does (02 03 02 + 02 03 01) and read (1,0) -> sees 1.8
    await mock.setActiveProfile(1);
    expect(await mock.getActiveProfile()).toBe(1);
    const prof2Rec = await mock.getPerformance(pos);
    expect(prof2Rec).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    // Switch back to profile 1 (index 0) -> clearProfileFacts clears seenNormalReleases; read (1,0) -> 2.0/2.0
    await mock.setActiveProfile(0);
    expect(await mock.getActiveProfile()).toBe(0);
    const prof1Rec = await mock.getPerformance(pos);
    expect(prof1Rec).toMatchObject({ normalPress: 2.0, normalRelease: 2.0 });

    // On profile 1, writing 2.3/1.8 (<= press, seen only on profile 2) must be refused with 0 frames sent
    await expectRefusedNoSend(
      mock,
      encodePerformance(pos, { ...prof1Rec, normalPress: 2.3, normalRelease: 1.8 }),
      'release seen only on profile 2 refused on profile 1',
    );
  });

  it('v6.48m M5: 1 µm boundary — seen release equal to written press (and press - 1 µm) is allowed; written press + 1 µm is refused', async () => {
    // gmax has 1 µm step precision so 1.799 / 1.800 / 1.801 mm are all on-grid.
    const mock = createGenericMock('gmax', { latencyMs: 0, quirks: { separateRelease: true } });
    const pos: KeyPos = { row: 1, col: 0 };

    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    expect(await mock.getRtPrecision()).toBe(0.001);
    await mock.getLayoutStyle(1);
    const initial = await mock.getPerformance(pos);
    expect(initial).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});

    // Move to 1.400/1.400 so cur.normalRelease is 1400 µm while 1800 µm stays in the seen set.
    await rawRequest(mock, encodePerformance(pos, { ...initial, normalPress: 1.4, normalRelease: 1.4 }));
    const tied = await mock.getPerformance(pos);
    expect(tied).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });

    // Seen release (1800 µm) === written press (1800 µm) -> allowed
    await rawRequest(mock, encodePerformance(pos, { ...tied, normalPress: 1.8, normalRelease: 1.8 }));
    expect(await mock.getPerformance(pos)).toMatchObject({ normalPress: 1.8, normalRelease: 1.8 });

    // Move back to 1.400/1.400 so 1800 µm is only in seenNormalReleases (not cur.normalRelease)
    await rawRequest(mock, encodePerformance(pos, { ...tied, normalPress: 1.4, normalRelease: 1.4 }));
    const tiedAgain = await mock.getPerformance(pos);
    expect(tiedAgain).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });

    // Seen release (1800 µm) === written press (1799 µm) + 1 µm -> refused with 0 frames sent
    await expectRefusedNoSend(
      mock,
      encodePerformance(pos, { ...tiedAgain, normalPress: 1.799, normalRelease: 1.8 }),
      'seen release 1 µm deeper than written press',
    );

    // Seen release (1800 µm) === written press (1801 µm) - 1 µm -> allowed
    await rawRequest(mock, encodePerformance(pos, { ...tiedAgain, normalPress: 1.801, normalRelease: 1.8 }));
    expect(await mock.getPerformance(pos)).toMatchObject({ normalPress: 1.801, normalRelease: 1.8 });
  });

  it('v6.48n N1 (b4): Lock 2 ackVerifiedRead refuses edit grants, undeclared addresses (kills MN-6), un-echoed reads, and pending writes; allows declared echoed verify read to commit', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const pos: KeyPos = { row: 1, col: 0 };
    const otherPos: KeyPos = { row: 1, col: 1 };
    const addr = '04 01 01 00';
    const otherAddr = '04 01 01 01';

    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(1);
    const before = await mock.getPerformance(pos);
    const otherBefore = await mock.getPerformance(otherPos);

    // 1. Edit grant: ackVerifiedRead throws even after an echoed read, and 02 02 02 stays refused
    mock.grantGenericWrites(['perf']);
    await mock.getPerformance(pos);
    expect(() => mock.ackVerifiedRead(addr, SAVE_GROUP.PERFORMANCE)).toThrow(/restore grant/i);
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.PERFORMANCE], 'edit grant commit after rejected ackVerifiedRead');
    mock.endGenericWrites();

    // 2. Restore grant with declared verify read on (1,0):
    //    (a) prior read BEFORE the grant does NOT count -> ackVerifiedRead throws, 02 02 02 refused
    mock.grantGenericRestore(['perf'], [], 'restoreLocal', undefined, [
      { address: addr, group: SAVE_GROUP.PERFORMANCE },
    ]);
    expect(() => mock.ackVerifiedRead(addr, SAVE_GROUP.PERFORMANCE)).toThrow(/no echoed verify read/i);
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.PERFORMANCE], 'commit without fresh read in grant');

    //    (b) undeclared address (1,1) read with echoed reply -> ackVerifiedRead throws, 02 02 02 refused (kills MN-6)
    await mock.getPerformance(otherPos);
    expect(() => mock.ackVerifiedRead(otherAddr, SAVE_GROUP.PERFORMANCE)).toThrow(/no declared verify read/i);
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.PERFORMANCE], 'commit after undeclared verify read');

    //    (c) declared address (1,0) whose reply does NOT echo the address -> ackVerifiedRead throws, 02 02 02 refused
    const badEcho = Uint8Array.from(encodePerformance(pos, before));
    badEcho[1] = 0x01;
    badEcho[3] = 0x09; // wrong col echo -> readReplyEchoes returns false
    const exSpy = vi.spyOn(
      mock as unknown as { exchange: (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array> },
      'exchange',
    ).mockResolvedValueOnce(badEcho);
    await rawRequest(mock, [0x04, 0x01, 1, 0]);
    exSpy.mockRestore();
    expect(() => mock.ackVerifiedRead(addr, SAVE_GROUP.PERFORMANCE)).toThrow(/no echoed verify read/i);
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.PERFORMANCE], 'commit after non-echoing verify read');

    //    (d) declared address (1,0) read with echoed reply, wrong group -> throws, 02 02 05 refused
    await mock.getPerformance(pos);
    expect(() => mock.ackVerifiedRead(addr, SAVE_GROUP.ADVANCED)).toThrow(/no declared verify read/i);
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.ADVANCED], 'commit wrong group');

    //    (e) declared address (1,0) + correct group + echoed read -> ackVerifiedRead succeeds and allows 02 02 02
    expect(() => mock.ackVerifiedRead(addr, SAVE_GROUP.PERFORMANCE)).not.toThrow();
    await mock.commit(SAVE_GROUP.PERFORMANCE);
    mock.endGenericWrites();

    // 3. grant.pending must still be empty before 02 02 g even after ackVerifiedRead succeeded
    const writeFrame = encodePerformance(otherPos, { ...otherBefore, normalPress: 1.5, normalRelease: 1.5 });
    mock.grantGenericRestore(['perf'], [writeFrame], 'restoreLocal', undefined, [
      { address: addr, group: SAVE_GROUP.PERFORMANCE },
    ]);
    mock.setGenericBeforeSend(() => {});
    await rawRequest(mock, writeFrame); // leaves otherAddr in grant.pending
    await mock.getPerformance(pos);
    mock.ackVerifiedRead(addr, SAVE_GROUP.PERFORMANCE);
    // Commit still refused while otherAddr awaits read-back in grant.pending
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.PERFORMANCE], 'commit while grant.pending non-empty');
    // Once otherAddr is read back and acknowledged, commit succeeds
    await mock.getPerformance(otherPos);
    mock.ackReadBack(otherAddr);
    await mock.commit(SAVE_GROUP.PERFORMANCE);
    mock.setGenericBeforeSend(null);
    mock.endGenericWrites();
  });

  it('v6.48n N1 (b5, b6): Lock 2 read-after-write voids verify read (kills MN-7) and once-per-commit refuses second 02 02 g without new ack', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const pos: KeyPos = { row: 1, col: 0 };
    const addr = '04 01 01 00';

    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(1);
    const before = await mock.getPerformance(pos);
    const writeFrame = encodePerformance(pos, { ...before, normalPress: 1.5, normalRelease: 1.5 });

    // (b5) Verify read echoes, then a write to the SAME address is sent -> voids the earlier verify read (kills MN-7):
    // ackVerifiedRead throws and 02 02 02 is refused until the address goes through normal read-back + ackReadBack.
    mock.grantGenericRestore(['perf'], [writeFrame], 'restoreLocal', undefined, [
      { address: addr, group: SAVE_GROUP.PERFORMANCE },
    ]);
    mock.setGenericBeforeSend(() => {});
    await mock.getPerformance(pos); // echoed verify read
    await rawRequest(mock, writeFrame); // later write to same address voids verify read
    expect(() => mock.ackVerifiedRead(addr, SAVE_GROUP.PERFORMANCE)).toThrow(/no echoed verify read/i);
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.PERFORMANCE], 'commit after write voided verify read');
    mock.setGenericBeforeSend(null);
    mock.endGenericWrites();

    // (b6) Verify read -> ackVerifiedRead -> 02 02 02 succeeds once -> second 02 02 02 with no new ack is refused,
    // and re-acking the already-consumed verify address is also refused.
    mock.grantGenericRestore(['perf'], [], 'restoreLocal', undefined, [
      { address: addr, group: SAVE_GROUP.PERFORMANCE },
    ]);
    await mock.getPerformance(pos);
    mock.ackVerifiedRead(addr, SAVE_GROUP.PERFORMANCE);
    await mock.commit(SAVE_GROUP.PERFORMANCE);
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.PERFORMANCE], 'second commit without new ack');
    await mock.getPerformance(pos);
    expect(() => mock.ackVerifiedRead(addr, SAVE_GROUP.PERFORMANCE)).toThrow(/no declared verify read/i);
    await expectRefusedNoSend(mock, [0x02, 0x02, SAVE_GROUP.PERFORMANCE], 'second commit after consumed verify read');
    mock.endGenericWrites();
  });
});
