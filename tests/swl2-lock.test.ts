// SWL-2 step 2a — generic switch-change Lock 2 rules, GenericFacts.switchKind, and BaseTransport arm lifecycle.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  BaseTransport, MockTransport, SAVE_GROUP, TransportTimeoutError, UnsafeCommandError, WriteNotAllowedError,
  createGenericMock,
} from '../src/protocol';
import type { GenericMockOptions, GenericMockTransport, KeyPos, PerfMode, Performance, SwitchKind } from '../src/protocol';
import { GenericIdentityChangedError } from '../src/protocol/client';
import { encodePerformance, mmToUm } from '../src/protocol/codec';
import {
  SWITCH_BOUNDS, checkGenericWrite, checkSwitchTarget, clearProfileFacts, createGenericFacts, writeAddressOf,
} from '../src/protocol/genericWrite';
import type {
  ArmedSwitch, ArmedSwitchState, GenericFacts, KnownSwitchRow, RestoreSource,
  SwitchTargetTriple, SwitchWitness, WriteKind,
} from '../src/protocol/genericWrite';
import { FW_AXIS } from '../src/protocol/switches';
import { SHARED_SWITCHES } from '../src/data/sharedSwitches';
import { fitPerfToRange } from '../src/lib/genericFit';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];
const PERF_ONLY: ReadonlySet<WriteKind> = new Set(['perf']);

const rawRequest = (t: BaseTransport, payload: number[]) =>
  (t as unknown as { request(p: number[]): Promise<Uint8Array> }).request(payload);

const SHARED_ROW = SHARED_SWITCHES[0]; // exact maker-confirmed triple in SHARED_SWITCHES
const UNLISTED_ID = 0x3001;
const G60_KNOWN_ROW: KnownSwitchRow = { id: UNLISTED_ID, rangeMax: 3310, coefficient: 20000 };

function samplePerf(overrides: Partial<Performance> = {}): Performance {
  return {
    mode: 1,
    normalPress: 2.0,
    normalRelease: 2.0,
    rtFirstTouch: 1.0,
    rtPress: 0.5,
    rtRelease: 0.5,
    pressDeadStroke: 0.1,
    releaseDeadStroke: 0.1,
    axis: 0,
    calibrate: 1,
    axisV2Id: SHARED_ROW.id,
    axisRangeMax: SHARED_ROW.rangeMax,
    axisCoefficient: SHARED_ROW.coefficient,
    ...overrides,
  };
}

function makeFacts(overrides?: {
  activeProfile?: number | null;
  switchKind?: SwitchKind | null;
  stepUm?: number | null;
  perf?: [string, Performance][];
  keyCells?: string[];
}): GenericFacts {
  const facts = createGenericFacts();
  facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
  facts.profileCount = 4;
  facts.activeProfile = overrides && 'activeProfile' in overrides ? overrides.activeProfile! : 0;
  facts.switchKind = overrides && 'switchKind' in overrides ? overrides.switchKind! : 'free';
  facts.stepUm = overrides && 'stepUm' in overrides ? overrides.stepUm! : 10;
  for (const ck of overrides?.keyCells ?? ['1,0', '1,1']) facts.keyCells.add(ck);
  for (const [ck, p] of overrides?.perf ?? [['1,0', samplePerf()], ['1,1', samplePerf()]]) {
    facts.perf.set(ck, p);
  }
  return facts;
}

function makeTarget(overrides: Partial<ArmedSwitch> = {}): ArmedSwitch {
  return {
    profile: 0,
    row: 1,
    col: 0,
    axisV2Id: SHARED_ROW.id,
    rangeUm: 3500,
    coefficient: 19000,
    origin: 'list',
    ...overrides,
  };
}

async function hydrateGeneric(
  name: 'g60' | 'gmax',
  opts: GenericMockOptions & { readSwitch?: boolean; keys?: KeyPos[] } = {},
) {
  const { readSwitch = true, keys = [{ row: 1, col: 0 }, { row: 1, col: 1 }], ...mockOpts } = opts;
  const mock = createGenericMock(name, { latencyMs: 0, ...mockOpts });
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  mock.setSupport('generic');
  await mock.getProfileCount();
  await mock.getActiveProfile();
  await mock.getRtPrecision();
  for (let r = 0; r <= 5; r++) await mock.getLayoutStyle(r);
  const perfs: Performance[] = [];
  for (const k of keys) perfs.push(await mock.getPerformance(k));
  if (readSwitch) await mock.readSwitchList();
  return { mock, perfs };
}

async function expectRefusedNoSend(mock: GenericMockTransport, payload: number[], label?: string, reasonRe?: RegExp) {
  const before = mock.frameLog.length;
  let err: unknown;
  try {
    await rawRequest(mock, payload);
  } catch (e) {
    err = e;
  }
  expect(err, label).toBeInstanceOf(UnsafeCommandError);
  if (reasonRe) expect((err as Error).message, label).toMatch(reasonRe);
  expect(mock.frameLog.length, `${label ?? 'frame'} must send 0 frames`).toBe(before);
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ------------------------------------------------------------------ 1. SWITCH_BOUNDS & GenericFacts.switchKind

describe('SWITCH_BOUNDS and GenericFacts.switchKind', () => {
  it('computes SWITCH_BOUNDS dynamically from SHARED_SWITCHES and freezes it', () => {
    const expectedRangeMin = Math.min(...SHARED_SWITCHES.map((r) => r.rangeMax));
    const expectedRangeMax = Math.max(...SHARED_SWITCHES.map((r) => r.rangeMax));
    const expectedCoefMin = Math.min(...SHARED_SWITCHES.map((r) => r.coefficient));
    const expectedCoefMax = Math.max(...SHARED_SWITCHES.map((r) => r.coefficient));

    expect(Object.isFrozen(SWITCH_BOUNDS)).toBe(true);
    expect(SWITCH_BOUNDS).toEqual({
      rangeMin: expectedRangeMin,
      rangeMax: expectedRangeMax,
      coefMin: expectedCoefMin,
      coefMax: expectedCoefMax,
    });
    expect(SWITCH_BOUNDS).toEqual({ rangeMin: 3130, rangeMax: 4015, coefMin: 13300, coefMax: 26800 });
  });

  it('starts GenericFacts.switchKind as null and preserves it across clearProfileFacts', () => {
    const facts = createGenericFacts();
    expect(facts.switchKind).toBeNull();
    facts.perf.set('1,0', samplePerf());
    for (const kind of ['free', 'fixed', 'unknown', null] as const) {
      facts.switchKind = kind;
      clearProfileFacts(facts);
      expect(facts.switchKind).toBe(kind);
      expect(facts.perf.size).toBe(0);
    }
  });

  it('readSwitchList sets switchKind on generic connections; unread/fixed/silent/noEcho/short are never free', async () => {
    const key: KeyPos = { row: 1, col: 0 };

    // 1. Not yet asked -> switchKind is null -> arm throws
    const unread = await hydrateGeneric('gmax', { readSwitch: false });
    unread.mock.grantGenericWrites(['perf']);
    expect(() => unread.mock.armSwitchTarget(makeTarget({ axisV2Id: unread.perfs[0].axisV2Id }))).toThrow(/switch list kind/);
    expect(unread.mock.switchArmed).toBe(false);

    // 2. Fixed board -> arm throws
    const fixed = await hydrateGeneric('gmax', { quirks: { switchList: 'fixed' } });
    fixed.mock.grantGenericWrites(['perf']);
    expect(() => fixed.mock.armSwitchTarget(makeTarget({ axisV2Id: fixed.perfs[0].axisV2Id }))).toThrow(/fixed/);

    // 3. No-echo reply -> unknown -> arm throws
    const noEcho = await hydrateGeneric('gmax', { quirks: { switchList: 'noEcho' } });
    noEcho.mock.grantGenericWrites(['perf']);
    expect(() => noEcho.mock.armSwitchTarget(makeTarget({ axisV2Id: noEcho.perfs[0].axisV2Id }))).toThrow(/unknown/);

    // 4. Short reply -> unknown -> arm throws
    const short = await hydrateGeneric('gmax', { quirks: { switchList: 'short' } });
    short.mock.grantGenericWrites(['perf']);
    expect(() => short.mock.armSwitchTarget(makeTarget({ axisV2Id: short.perfs[0].axisV2Id }))).toThrow(/unknown/);

    // 5. Silent reply -> times out, leaves switchKind non-free -> arm throws
    const silent = await hydrateGeneric('gmax', { readSwitch: false, quirks: { switchList: 'silent' } });
    await expect(silent.mock.readSwitchList(10)).rejects.toThrow(TransportTimeoutError);
    silent.mock.grantGenericWrites(['perf']);
    expect(() => silent.mock.armSwitchTarget(makeTarget({ axisV2Id: silent.perfs[0].axisV2Id }))).toThrow(/unknown/);

    // 6. Previously 'free', then a later failed/short/noEcho readSwitchList sets it to non-'free' -> arm throws
    const flips = await hydrateGeneric('gmax');
    flips.mock.grantGenericWrites(['perf']);
    const target = makeTarget({ axisV2Id: flips.perfs[0].axisV2Id });
    flips.mock.armSwitchTarget(target);
    expect(flips.mock.switchArmed).toBe(true);
    flips.mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x07 && req[2] === 0x00 ? null : undefined));
    await expect(flips.mock.readSwitchList(10)).rejects.toThrow(TransportTimeoutError);
    expect(() => flips.mock.armSwitchTarget(target)).toThrow(/unknown/);
    flips.mock.setGenericBeforeSend(() => {});
    await expectRefusedNoSend(
      flips.mock,
      encodePerformance(key, { ...flips.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }),
      'failed readSwitchList after arming',
      /switch triple would change/,
    );

    // Previously 'free', then a short or non-echoing 02 07 00 overwrites switchKind to 'unknown'
    for (const badReply of [[0x02, 0x07, 0x00], [0x02, 0x07, 0xff, 0x00]] as const) {
      const m = await hydrateGeneric('gmax');
      m.mock.grantGenericWrites(['perf']);
      const t = makeTarget({ axisV2Id: m.perfs[0].axisV2Id });
      m.mock.armSwitchTarget(t);
      const exSpy = vi.spyOn(
        m.mock as unknown as { exchange(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array> },
        'exchange',
      ).mockResolvedValueOnce(Uint8Array.from(badReply));
      expect((await m.mock.readSwitchList()).kind).toBe('unknown');
      exSpy.mockRestore();
      expect(() => m.mock.armSwitchTarget(t)).toThrow(/unknown/);
    }
  });
});

// ------------------------------------------------------------------ 2. checkSwitchTarget (one test per rule)

describe('checkSwitchTarget rules (one test per condition)', () => {
  it('accepts valid list targets at interior and corners, and valid first targets at FW_AXIS corners', () => {
    const facts = makeFacts();
    expect(checkSwitchTarget(makeTarget({ rangeUm: 3500, coefficient: 19000 }), facts)).toBeNull();
    expect(checkSwitchTarget(makeTarget({ rangeUm: SWITCH_BOUNDS.rangeMin, coefficient: SWITCH_BOUNDS.coefMin }), facts)).toBeNull();
    expect(checkSwitchTarget(makeTarget({ rangeUm: SWITCH_BOUNDS.rangeMax, coefficient: SWITCH_BOUNDS.coefMax }), facts)).toBeNull();

    const firstLow: SwitchTargetTriple = { axisV2Id: SHARED_ROW.id, rangeUm: FW_AXIS.rangeMin, coefficient: FW_AXIS.coefMin };
    const firstHigh: SwitchTargetTriple = { axisV2Id: SHARED_ROW.id, rangeUm: FW_AXIS.rangeMax, coefficient: 0xffff };
    expect(checkSwitchTarget(makeTarget({ ...firstLow, origin: 'first' }), facts, { firsts: new Map([['1,0', firstLow]]) })).toBeNull();
    expect(checkSwitchTarget(makeTarget({ ...firstHigh, origin: 'first' }), facts, { firsts: new Map([['1,0', firstHigh]]) })).toBeNull();
  });

  it('refuses non-integer target or read numbers', () => {
    const facts = makeFacts();
    expect(checkSwitchTarget(makeTarget({ profile: 0.5 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ row: 1.5 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ col: 0.5 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ axisV2Id: SHARED_ROW.id + 0.5 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ rangeUm: 3500.5 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ coefficient: 19000.5 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ rangeUm: Number.NaN }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ coefficient: Number.POSITIVE_INFINITY }), facts)).not.toBeNull();

    const floatRangeFacts = makeFacts({ perf: [['1,0', samplePerf({ axisRangeMax: 3310.5 })], ['1,1', samplePerf()]] });
    expect(checkSwitchTarget(makeTarget(), floatRangeFacts)).not.toBeNull();
    const floatCoefFacts = makeFacts({ perf: [['1,0', samplePerf({ axisCoefficient: 20000.5 })], ['1,1', samplePerf()]] });
    expect(checkSwitchTarget(makeTarget(), floatCoefFacts)).not.toBeNull();
  });

  it('refuses when activeProfile is null or differs from target.profile', () => {
    expect(checkSwitchTarget(makeTarget({ profile: 0 }), makeFacts({ activeProfile: null }))).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ profile: 1 }), makeFacts({ activeProfile: 0 }))).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ profile: 2 }), makeFacts({ activeProfile: 2 }))).toBeNull();
  });

  it('refuses unless switchKind is free (null, fixed, unknown all refused)', () => {
    expect(checkSwitchTarget(makeTarget(), makeFacts({ switchKind: null }))).not.toBeNull();
    expect(checkSwitchTarget(makeTarget(), makeFacts({ switchKind: 'fixed' }))).not.toBeNull();
    expect(checkSwitchTarget(makeTarget(), makeFacts({ switchKind: 'unknown' }))).not.toBeNull();
  });

  it('refuses when cell is not in keyCells or row/col is not a byte', () => {
    expect(checkSwitchTarget(makeTarget({ row: 1, col: 5 }), makeFacts())).not.toBeNull();
    const badCellFacts = makeFacts({ keyCells: ['-1,0', '1,256'], perf: [['-1,0', samplePerf()], ['1,256', samplePerf()]] });
    expect(checkSwitchTarget(makeTarget({ row: -1, col: 0 }), badCellFacts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ row: 1, col: 256 }), badCellFacts)).not.toBeNull();
  });

  it('refuses when performance for the cell has not been read', () => {
    const facts = makeFacts({ perf: [['1,1', samplePerf()]] });
    expect(checkSwitchTarget(makeTarget({ row: 1, col: 0 }), facts)).not.toBeNull();
  });

  it('refuses when target.axisV2Id differs from the latest read id', () => {
    const facts = makeFacts();
    expect(checkSwitchTarget(makeTarget({ axisV2Id: SHARED_ROW.id + 1 }), facts)).not.toBeNull();
  });

  it('refuses when axisV2Id is below FW_AXIS.idMin (0x1000) or above 65535', () => {
    for (const badId of [0, 2128, FW_AXIS.idMin - 1, 0x10000]) {
      const facts = makeFacts({
        perf: [['1,0', samplePerf({ axisV2Id: badId })], ['1,1', samplePerf()]],
      });
      expect(checkSwitchTarget(makeTarget({ axisV2Id: badId }), facts), `id=${badId}`).not.toBeNull();
    }
    const minOkFacts = makeFacts({
      perf: [['1,0', samplePerf({ axisV2Id: FW_AXIS.idMin })], ['1,1', samplePerf()]],
    });
    expect(checkSwitchTarget(makeTarget({ axisV2Id: FW_AXIS.idMin }), minOkFacts)).toBeNull();
  });

  it('refuses when read R is zero or outside FW_AXIS (1000-5000)', () => {
    for (const badR of [0, FW_AXIS.rangeMin - 1, FW_AXIS.rangeMax + 1]) {
      const facts = makeFacts({
        perf: [['1,0', samplePerf({ axisRangeMax: badR })], ['1,1', samplePerf()]],
      });
      expect(checkSwitchTarget(makeTarget(), facts), `readR=${badR}`).not.toBeNull();
    }
    for (const okR of [FW_AXIS.rangeMin, FW_AXIS.rangeMax]) {
      const facts = makeFacts({
        perf: [['1,0', samplePerf({ axisRangeMax: okR })], ['1,1', samplePerf()]],
      });
      expect(checkSwitchTarget(makeTarget(), facts), `readR=${okR}`).toBeNull();
    }
  });

  it('refuses when read c is zero or outside FW_AXIS.coefMin..65535', () => {
    for (const badC of [0, FW_AXIS.coefMin - 1, 65536]) {
      const facts = makeFacts({
        perf: [['1,0', samplePerf({ axisCoefficient: badC })], ['1,1', samplePerf()]],
      });
      expect(checkSwitchTarget(makeTarget(), facts), `readC=${badC}`).not.toBeNull();
    }
    for (const okC of [FW_AXIS.coefMin, 65535]) {
      const facts = makeFacts({
        perf: [['1,0', samplePerf({ axisCoefficient: okC })], ['1,1', samplePerf()]],
      });
      expect(checkSwitchTarget(makeTarget(), facts), `readC=${okC}`).toBeNull();
    }
  });

  it('refuses when read mode is not 0, 1, or 2', () => {
    for (const okMode of [0, 1, 2] as const) {
      const facts = makeFacts({ perf: [['1,0', samplePerf({ mode: okMode })]] });
      expect(checkSwitchTarget(makeTarget(), facts), `mode=${okMode}`).toBeNull();
    }
    for (const badMode of [3, 255]) {
      const facts = makeFacts({ perf: [['1,0', samplePerf({ mode: badMode as PerfMode })]] });
      expect(checkSwitchTarget(makeTarget(), facts), `mode=${badMode}`).not.toBeNull();
    }
  });

  it('origin list: refuses R and c one below and one above SWITCH_BOUNDS, plus zero', () => {
    const facts = makeFacts();
    expect(checkSwitchTarget(makeTarget({ rangeUm: 0 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ rangeUm: SWITCH_BOUNDS.rangeMin - 1 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ rangeUm: SWITCH_BOUNDS.rangeMax + 1 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ coefficient: 0 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ coefficient: SWITCH_BOUNDS.coefMin - 1 }), facts)).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ coefficient: SWITCH_BOUNDS.coefMax + 1 }), facts)).not.toBeNull();
  });

  it('origin first: refuses R/c outside FW_AXIS..65535 and refuses missing or non-matching firsts entry', () => {
    const facts = makeFacts();
    const outOfBounds: SwitchTargetTriple[] = [
      { axisV2Id: SHARED_ROW.id, rangeUm: 0, coefficient: 20000 },
      { axisV2Id: SHARED_ROW.id, rangeUm: FW_AXIS.rangeMin - 1, coefficient: 20000 },
      { axisV2Id: SHARED_ROW.id, rangeUm: FW_AXIS.rangeMax + 1, coefficient: 20000 },
      { axisV2Id: SHARED_ROW.id, rangeUm: 3500, coefficient: 0 },
      { axisV2Id: SHARED_ROW.id, rangeUm: 3500, coefficient: FW_AXIS.coefMin - 1 },
      { axisV2Id: SHARED_ROW.id, rangeUm: 3500, coefficient: 65536 },
    ];
    for (const bad of outOfBounds) {
      expect(
        checkSwitchTarget(makeTarget({ ...bad, origin: 'first' }), facts, { firsts: new Map([['1,0', bad]]) }),
        `first ${bad.rangeUm}/${bad.coefficient}`,
      ).not.toBeNull();
    }

    const validFirst: SwitchTargetTriple = { axisV2Id: SHARED_ROW.id, rangeUm: 2500, coefficient: 10000 };
    const t = makeTarget({ ...validFirst, origin: 'first' });
    // Missing opts / missing cell
    expect(checkSwitchTarget(t, facts)).not.toBeNull();
    expect(checkSwitchTarget(t, facts, { firsts: new Map([['1,1', validFirst]]) })).not.toBeNull();
    // Mismatched id, R, or c in firsts
    expect(checkSwitchTarget(t, facts, { firsts: new Map([['1,0', { ...validFirst, axisV2Id: SHARED_ROW.id + 1 }]]) })).not.toBeNull();
    expect(checkSwitchTarget(t, facts, { firsts: new Map([['1,0', { ...validFirst, rangeUm: 2501 }]]) })).not.toBeNull();
    expect(checkSwitchTarget(t, facts, { firsts: new Map([['1,0', { ...validFirst, coefficient: 10001 }]]) })).not.toBeNull();
    // Exact match passes even outside SWITCH_BOUNDS
    expect(checkSwitchTarget(t, facts, { firsts: new Map([['1,0', validFirst]]) })).toBeNull();
    // Invalid origin value refused
    expect(checkSwitchTarget(makeTarget({ origin: 'other' as 'list' }), facts)).not.toBeNull();
  });

  it('requires at least one key in facts.perf to match SHARED_SWITCHES or a valid knownRows row', () => {
    const unlistedPerf = samplePerf({ axisV2Id: UNLISTED_ID, axisRangeMax: 3310, axisCoefficient: 20000 });
    const target = makeTarget({ axisV2Id: UNLISTED_ID });

    // No known triple anywhere -> refused
    const noKnownFacts = makeFacts({ perf: [['1,0', unlistedPerf], ['1,1', unlistedPerf]] });
    expect(checkSwitchTarget(target, noKnownFacts)).not.toBeNull();

    // Almost-matching SHARED_SWITCHES triple (c off by 1, or R off by 1) -> refused
    const nearFacts = makeFacts({
      perf: [
        ['1,0', unlistedPerf],
        ['1,1', samplePerf({ axisCoefficient: SHARED_ROW.coefficient + 1 })],
      ],
    });
    expect(checkSwitchTarget(target, nearFacts)).not.toBeNull();
    const nearRFacts = makeFacts({
      perf: [
        ['1,0', unlistedPerf],
        ['1,1', samplePerf({ axisRangeMax: SHARED_ROW.rangeMax + 1 })],
      ],
    });
    expect(checkSwitchTarget(target, nearRFacts)).not.toBeNull();

    // Another key holding a SHARED_SWITCHES triple makes it pass
    const otherKnownFacts = makeFacts({ perf: [['1,0', unlistedPerf], ['1,1', samplePerf()]] });
    expect(checkSwitchTarget(target, otherKnownFacts)).toBeNull();

    // A valid knownRows row makes it pass
    expect(checkSwitchTarget(target, noKnownFacts, { knownRows: [G60_KNOWN_ROW] })).toBeNull();

    // Impossible knownRows rows NEVER count (even if a key in facts.perf holds that exact triple!)
    const impossibleRows: KnownSwitchRow[] = [
      { id: FW_AXIS.idMin - 1, rangeMax: 3310, coefficient: 20000 },
      { id: 0x10000, rangeMax: 3310, coefficient: 20000 },
      { id: UNLISTED_ID, rangeMax: SWITCH_BOUNDS.rangeMin - 1, coefficient: 20000 },
      { id: UNLISTED_ID, rangeMax: SWITCH_BOUNDS.rangeMax + 1, coefficient: 20000 },
      { id: UNLISTED_ID, rangeMax: 3310, coefficient: SWITCH_BOUNDS.coefMin - 1 },
      { id: UNLISTED_ID, rangeMax: 3310, coefficient: SWITCH_BOUNDS.coefMax + 1 },
      { id: UNLISTED_ID + 0.5, rangeMax: 3310, coefficient: 20000 },
      { id: UNLISTED_ID, rangeMax: 3310.5, coefficient: 20000 },
      { id: UNLISTED_ID, rangeMax: 3310, coefficient: 20000.5 },
    ];
    for (const badRow of impossibleRows) {
      const f = makeFacts({
        perf: [
          ['1,0', unlistedPerf],
          ['1,1', samplePerf({ axisV2Id: badRow.id, axisRangeMax: badRow.rangeMax, axisCoefficient: badRow.coefficient })],
        ],
      });
      expect(checkSwitchTarget(target, f, { knownRows: [badRow] }), JSON.stringify(badRow)).not.toBeNull();
    }
  });
});

// ------------------------------------------------------------------ 3. W1a in all three modes

describe('W1a hard bound (axis, calibrate, axisV2Id) in all three modes', () => {
  it('refuses axis, calibrate, and axisV2Id changes in edit, restoreLocal, and restoreFile even when armed and switchBefore are set', async () => {
    const key: KeyPos = { row: 1, col: 0 };
    const cur = samplePerf();
    const facts = makeFacts({ perf: [['1,0', cur]] });

    const cases: readonly { label: string; next: Performance; re: RegExp }[] = [
      { label: 'axis', next: { ...cur, axis: cur.axis + 1, axisRangeMax: 3500, axisCoefficient: 19000 }, re: /sensor field axis/ },
      { label: 'calibrate', next: { ...cur, calibrate: 0, axisRangeMax: 3500, axisCoefficient: 19000 }, re: /sensor field calibrate/ },
      { label: 'axisV2Id', next: { ...cur, axisV2Id: cur.axisV2Id + 1, axisRangeMax: 3500, axisCoefficient: 19000 }, re: /switch triple would change/ },
    ];

    for (const { label, next, re } of cases) {
      const frame = encodePerformance(key, next);
      const armed: ArmedSwitchState = {
        target: makeTarget({ axisV2Id: next.axisV2Id, rangeUm: next.axisRangeMax, coefficient: next.axisCoefficient }),
      };
      const source: RestoreSource = {
        perf: new Map([['1,0', next]]),
        switchBefore: new Map([['1,0', { axisV2Id: next.axisV2Id, rangeUm: next.axisRangeMax, coefficient: next.axisCoefficient }]]),
      };
      for (const mode of ['edit', 'restoreLocal', 'restoreFile'] as const) {
        const res = checkGenericWrite(frame, facts, PERF_ONLY, mode, source, undefined, armed);
        expect(res, `${label} in ${mode}`).toMatch(re);
      }
    }

    // Also via real generic mock transport (0 frames sent)
    const { mock, perfs } = await hydrateGeneric('gmax');
    const curMock = perfs[0];
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: curMock.axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await expectRefusedNoSend(mock, encodePerformance(key, { ...curMock, axis: curMock.axis + 1, axisRangeMax: 3500, axisCoefficient: 19000 }), 'edit axis', /axis/);
    await expectRefusedNoSend(mock, encodePerformance(key, { ...curMock, calibrate: 0, axisRangeMax: 3500, axisCoefficient: 19000 }), 'edit calibrate', /calibrate/);
    await expectRefusedNoSend(mock, encodePerformance(key, { ...curMock, axisV2Id: curMock.axisV2Id + 1, axisRangeMax: 3500, axisCoefficient: 19000 }), 'edit id', /switch triple/);

    for (const mode of ['restoreLocal', 'restoreFile'] as const) {
      for (const { label, next, re } of [
        { label: 'axis', next: { ...curMock, axis: curMock.axis + 1, axisRangeMax: 3500, axisCoefficient: 19000 }, re: /axis/ },
        { label: 'calibrate', next: { ...curMock, calibrate: 0, axisRangeMax: 3500, axisCoefficient: 19000 }, re: /calibrate/ },
        { label: 'id', next: { ...curMock, axisV2Id: curMock.axisV2Id + 1, axisRangeMax: 3500, axisCoefficient: 19000 }, re: /switch triple/ },
      ]) {
        const frame = encodePerformance(key, next);
        mock.grantGenericRestore(['perf'], [frame], mode, {
          perf: new Map([['1,0', next]]),
          switchBefore: new Map([['1,0', { axisV2Id: next.axisV2Id, rangeUm: next.axisRangeMax, coefficient: next.axisCoefficient }]]),
        });
        await expectRefusedNoSend(mock, frame, `${mode} ${label}`, re);
      }
    }
  });
});

// ------------------------------------------------------------------ 4. W1c: armed switch writes in edit mode

describe('W1c: armed switch writes in edit mode', () => {
  it('allows one armed R/c change (R+c, R-only, c-only) on gmax and commits after echoed read-back', async () => {
    const key: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});

    // 1. Both R and c change
    const target1 = makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 });
    mock.armSwitchTarget(target1);
    expect(mock.switchArmed).toBe(true);
    const frame1 = encodePerformance(key, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 });
    await mock.setPerformance(key, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 });
    expect(mock.switchArmed).toBe(false);
    const after1 = await mock.getPerformance(key);
    expect(after1.axisRangeMax).toBe(3500);
    expect(after1.axisCoefficient).toBe(19000);
    mock.ackReadBack(writeAddressOf(frame1)!);
    await mock.commit(SAVE_GROUP.PERFORMANCE);

    // 2. R-only change
    mock.armSwitchTarget(makeTarget({ axisV2Id: after1.axisV2Id, rangeUm: 3600, coefficient: 19000 }));
    await mock.setPerformance(key, { ...after1, axisRangeMax: 3600 });
    expect(mock.switchArmed).toBe(false);
    const after2 = await mock.getPerformance(key);
    expect(after2.axisRangeMax).toBe(3600);
    expect(after2.axisCoefficient).toBe(19000);

    // 3. c-only change
    mock.armSwitchTarget(makeTarget({ axisV2Id: after2.axisV2Id, rangeUm: 3600, coefficient: 18500 }));
    await mock.setPerformance(key, { ...after2, axisCoefficient: 18500 });
    expect(mock.switchArmed).toBe(false);
    const after3 = await mock.getPerformance(key);
    expect(after3.axisCoefficient).toBe(18500);
  });

  it('refuses changed R/c when not armed, for another cell, another profile, another id, another R, another c, or used twice', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const key1: KeyPos = { row: 1, col: 1 };
    const cur = samplePerf();
    const facts = makeFacts({ perf: [['1,0', cur], ['1,1', cur]] });
    const target = makeTarget({ rangeUm: 3500, coefficient: 19000 });
    const goodFrame = encodePerformance(key0, { ...cur, axisRangeMax: 3500, axisCoefficient: 19000 });

    // Baseline passes
    expect(checkGenericWrite(goodFrame, facts, PERF_ONLY, 'edit', undefined, undefined, { target })).toBeNull();
    // Not armed -> today's message
    expect(checkGenericWrite(goodFrame, facts, PERF_ONLY, 'edit')).toMatch(/switch triple would change/);
    // Other cell armed (target is 1,0; frame is 1,1)
    expect(checkGenericWrite(encodePerformance(key1, { ...cur, axisRangeMax: 3500, axisCoefficient: 19000 }), facts, PERF_ONLY, 'edit', undefined, undefined, { target })).toMatch(/cell 1,0, not 1,1/);
    // Other profile
    const wrongProfileFacts = makeFacts({ activeProfile: 1, perf: [['1,0', cur]] });
    expect(checkGenericWrite(goodFrame, wrongProfileFacts, PERF_ONLY, 'edit', undefined, undefined, { target })).toMatch(/active profile/);
    // Other id on armed target
    expect(checkGenericWrite(goodFrame, facts, PERF_ONLY, 'edit', undefined, undefined, { target: { ...target, axisV2Id: cur.axisV2Id + 1 } })).toMatch(/does not match armed target/);
    // Other R
    expect(checkGenericWrite(encodePerformance(key0, { ...cur, axisRangeMax: 3501, axisCoefficient: 19000 }), facts, PERF_ONLY, 'edit', undefined, undefined, { target })).toMatch(/does not match armed target/);
    // Other c
    expect(checkGenericWrite(encodePerformance(key0, { ...cur, axisRangeMax: 3500, axisCoefficient: 19001 }), facts, PERF_ONLY, 'edit', undefined, undefined, { target })).toMatch(/does not match armed target/);
    // Already used
    expect(checkGenericWrite(goodFrame, facts, PERF_ONLY, 'edit', undefined, undefined, { target, used: true })).toMatch(/already used/);

    // Transport-level checks: 0 frames on every refusal, and second send after one use refused
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    const p0 = perfs[0];
    const p1 = perfs[1];
    const next0 = { ...p0, axisRangeMax: 3500, axisCoefficient: 19000 };

    // Not armed
    await expectRefusedNoSend(mock, encodePerformance(key0, next0), 'not armed', /switch triple would change/);
    // Arm 1,0
    mock.armSwitchTarget(makeTarget({ axisV2Id: p0.axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    // Wrong cell, wrong R, wrong c -> all refused with 0 frames, arm still live
    await expectRefusedNoSend(mock, encodePerformance(key1, { ...p1, axisRangeMax: 3500, axisCoefficient: 19000 }), 'other cell');
    await expectRefusedNoSend(mock, encodePerformance(key0, { ...p0, axisRangeMax: 3510, axisCoefficient: 19000 }), 'other R');
    await expectRefusedNoSend(mock, encodePerformance(key0, { ...p0, axisRangeMax: 3500, axisCoefficient: 19010 }), 'other c');
    expect(mock.switchArmed).toBe(true);
    // First send succeeds and consumes the arm
    await mock.setPerformance(key0, next0);
    expect(mock.switchArmed).toBe(false);
    // Second send refused with 0 frames
    await expectRefusedNoSend(mock, encodePerformance(key0, next0), 'used twice', /not read in current profile/);
  });

  it('refuses when facts change after arming: switchKind flips to fixed, or the only known triple disappears', async () => {
    // 1. switchKind changes from free to fixed after arming
    const key0: KeyPos = { row: 1, col: 0 };
    const key1: KeyPos = { row: 1, col: 1 };
    const h1 = await hydrateGeneric('gmax');
    h1.mock.grantGenericWrites(['perf']);
    h1.mock.setGenericBeforeSend(() => {});
    h1.mock.armSwitchTarget(makeTarget({ axisV2Id: h1.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    h1.mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x07 && req[2] === 0x00 ? [0x02, 0x07, 0x00, 0x02, 0x01, 0x30, 0x02, 0x30] : undefined));
    expect((await h1.mock.readSwitchList()).kind).toBe('fixed');
    await expectRefusedNoSend(
      h1.mock,
      encodePerformance(key0, { ...h1.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }),
      'switchKind became fixed after arming',
      /fixed/,
    );

    // 2. The only key holding a known SHARED_SWITCHES triple changes on a read of another cell after arming
    let key1Shared = true;
    const h2 = await hydrateGeneric('g60', {
      overrideReply: (req) => {
        if (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 1 && key1Shared) {
          const enc = encodePerformance(key1, samplePerf());
          return [0x04, 0x01, ...enc.slice(2)];
        }
        return undefined;
      },
    });
    h2.mock.grantGenericWrites(['perf']);
    h2.mock.setGenericBeforeSend(() => {});
    // Cell (1,0) has g60's unlisted triple 0x3001/3310/20000; cell (1,1) has SHARED_ROW -> arming (1,0) succeeds
    h2.mock.armSwitchTarget(makeTarget({ axisV2Id: UNLISTED_ID, rangeUm: 3500, coefficient: 19000 }));
    expect(h2.mock.switchArmed).toBe(true);
    // Re-read cell (1,1) (DIFFERENT cell so arm on 1,0 is NOT dropped); now (1,1) reports unlisted triple
    key1Shared = false;
    await h2.mock.getPerformance(key1);
    expect(h2.mock.switchArmed).toBe(true);
    // Sending armed frame for (1,0) must now be refused because no read key holds a known triple
    await expectRefusedNoSend(
      h2.mock,
      encodePerformance(key0, { ...h2.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }),
      'known triple disappeared after arming',
      /known switch triple/,
    );
  });
});

// ------------------------------------------------------------------ 5. BaseTransport arm guards, lifecycle & drop triggers

describe('BaseTransport armSwitchTarget guards, defensive copies, timeout, and every drop trigger', () => {
  it('throws on AE64 connections while leaving AE64 paths and disarmSwitchTarget unaffected', async () => {
    const ae64 = new MockTransport({ seed: 'max', latencyMs: 0 });
    await ae64.getDeviceInfo();
    await ae64.getProtocolVersion();
    const p = await ae64.getPerformance({ row: 1, col: 0 });
    expect(ae64.support).toBe('ae64');
    expect(ae64.switchArmed).toBe(false);
    expect(() => ae64.armSwitchTarget(makeTarget({ axisV2Id: p.axisV2Id }))).toThrow(/only allowed on generic connections/);
    expect(() => ae64.disarmSwitchTarget()).not.toThrow();
    expect(ae64.switchArmed).toBe(false);
    // AE64 ordinary performance write still works unchanged
    await expect(ae64.setPerformance({ row: 1, col: 0 }, { ...p, normalPress: 1.5, normalRelease: 1.5 })).resolves.toBeUndefined();
  });

  it('armSwitchTarget throws without edit grant, without perf feature, in restore grant, when stopped, when drifted, or before setSupport', async () => {
    const mock = createGenericMock('gmax', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    // Before setSupport('generic')
    expect(() => mock.armSwitchTarget(makeTarget())).toThrow(/only allowed on generic connections/);
    expect(() => mock.disarmSwitchTarget()).not.toThrow();

    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(1);
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    await mock.readSwitchList();
    const target = makeTarget({ axisV2Id: p0.axisV2Id });

    // No grant
    expect(() => mock.armSwitchTarget(target)).toThrow(/edit grant/);
    // Edit grant without 'perf'
    mock.grantGenericWrites(['keymap']);
    expect(() => mock.armSwitchTarget(target)).toThrow(/'perf'/);
    // Restore grant (even with 'perf')
    mock.grantGenericRestore(['perf'], [], 'restoreLocal');
    expect(() => mock.armSwitchTarget(target)).toThrow(/edit grant/);
    mock.grantGenericRestore(['perf'], [], 'restoreFile');
    expect(() => mock.armSwitchTarget(target)).toThrow(/edit grant/);
    // Stopped
    mock.stopGenericWrites('stopped');
    expect(() => mock.armSwitchTarget(target)).toThrow(WriteNotAllowedError);
    expect(() => mock.disarmSwitchTarget()).not.toThrow();

    // Identity changed
    await expect(mock.getDeviceInfo()).rejects.toThrow(GenericIdentityChangedError);
    expect(() => mock.armSwitchTarget(target)).toThrow(GenericIdentityChangedError);
  });

  it('one target at a time: a second armSwitchTarget replaces the first', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const key1: KeyPos = { row: 1, col: 1 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});

    mock.armSwitchTarget(makeTarget({ row: 1, col: 0, axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    mock.armSwitchTarget(makeTarget({ row: 1, col: 1, axisV2Id: perfs[1].axisV2Id, rangeUm: 3600, coefficient: 18000 }));

    // First target (1,0) is no longer armed -> refused with 0 frames
    await expectRefusedNoSend(mock, encodePerformance(key0, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }), 'replaced target');
    // Second target (1,1) passes
    await mock.setPerformance(key1, { ...perfs[1], axisRangeMax: 3600, axisCoefficient: 18000 });
    expect(mock.switchArmed).toBe(false);
  });

  it('defensively copies target, firsts map, and knownRows array so later caller mutations have no effect', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('g60');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});

    const firstTriple = { axisV2Id: UNLISTED_ID, rangeUm: 2500, coefficient: 10000 };
    const firsts = new Map<string, { axisV2Id: number; rangeUm: number; coefficient: number }>([['1,0', firstTriple]]);
    const rowCopy = { ...G60_KNOWN_ROW };
    const knownRows = [rowCopy];
    const target = {
      profile: 0,
      row: 1,
      col: 0,
      axisV2Id: UNLISTED_ID,
      rangeUm: 2500,
      coefficient: 10000,
      origin: 'first' as const,
    };

    mock.armSwitchTarget(target, { firsts, knownRows });

    // Caller mutates everything in place after arming
    target.rangeUm = 3900;
    target.coefficient = 25000;
    firstTriple.rangeUm = 4400;
    firsts.clear();
    rowCopy.id = 0;
    knownRows.length = 0;

    // Mutated target frame is refused (0 frames)
    await expectRefusedNoSend(mock, encodePerformance(key0, { ...perfs[0], axisRangeMax: 3900, axisCoefficient: 25000 }), 'mutated target');
    // Original armed frame still passes!
    await mock.setPerformance(key0, { ...perfs[0], axisRangeMax: 2500, axisCoefficient: 10000 });
    expect(mock.switchArmed).toBe(false);
  });

  it('timeout on the armed 04 02 frame uses the arm up before exchange', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    let dropNextWrite = true;
    const { mock, perfs } = await hydrateGeneric('gmax', {
      overrideReply: (req) => {
        if (dropNextWrite && req[0] === 0x04 && req[1] === 0x02) {
          dropNextWrite = false;
          return null;
        }
        return undefined;
      },
    });
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    expect(mock.switchArmed).toBe(true);

    const frame = encodePerformance(key0, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 });
    const beforeTimeout = mock.frameLog.length;
    await expect(
      (mock as unknown as { request(p: number[], timeoutMs?: number): Promise<Uint8Array> }).request(frame, 10),
    ).rejects.toThrow(TransportTimeoutError);
    expect(mock.frameLog.length).toBe(beforeTimeout + 1);
    expect(mock.switchArmed).toBe(false);

    // Retry must be refused with 0 frames sent
    await expectRefusedNoSend(mock, frame, 'retry after timeout', /not read in current profile/);
  });

  it('drop 1: disarmSwitchTarget clears the arm', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    expect(mock.switchArmed).toBe(true);
    mock.disarmSwitchTarget();
    expect(mock.switchArmed).toBe(false);
    await expectRefusedNoSend(mock, encodePerformance(key0, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }));
  });

  it('drop 2: echoed 04 01 reply of the armed cell drops the arm, while 04 01 of another cell keeps it', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const key1: KeyPos = { row: 1, col: 1 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));

    // Reading another cell keeps the arm
    await mock.getPerformance(key1);
    expect(mock.switchArmed).toBe(true);

    // Reading the armed cell drops the arm
    await mock.getPerformance(key0);
    expect(mock.switchArmed).toBe(false);
    await expectRefusedNoSend(mock, encodePerformance(key0, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }));
  });

  it('drop 3: non-echoed 04 01 reply of the armed cell (and stray reply carrying armed cell) drops the arm', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));

    // Request for armed cell (1,0), non-echoed reply claiming (1,9)
    const badEcho = Uint8Array.from(encodePerformance(key0, perfs[0]));
    badEcho[1] = 0x01;
    badEcho[3] = 0x09;
    vi.spyOn(
      mock as unknown as { exchange(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array> },
      'exchange',
    ).mockResolvedValueOnce(badEcho);
    await expect(mock.getPerformance(key0)).rejects.toThrow(/does not match key/);
    expect(mock.switchArmed).toBe(false);
    await expectRefusedNoSend(mock, encodePerformance(key0, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }));

    // Re-arm (1,0); request for (1,1) gets a stray reply claiming (1,0) -> also drops the arm
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    const strayReply = Uint8Array.from(encodePerformance(key0, perfs[0]));
    strayReply[1] = 0x01;
    vi.spyOn(
      mock as unknown as { exchange(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array> },
      'exchange',
    ).mockResolvedValueOnce(strayReply);
    await rawRequest(mock, [0x04, 0x01, 1, 1]);
    expect(mock.switchArmed).toBe(false);
  });

  it('drop 4: a new edit grant drops the arm', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    mock.grantGenericWrites(['perf']);
    expect(mock.switchArmed).toBe(false);
    await expectRefusedNoSend(mock, encodePerformance(key0, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }));
  });

  it('drop 5: a new restore grant drops the arm', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    const frame = encodePerformance(key0, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 });
    mock.grantGenericRestore(['perf'], [frame], 'restoreLocal');
    expect(mock.switchArmed).toBe(false);
    await expectRefusedNoSend(mock, frame);
  });

  it('drop 6: stopGenericWrites drops the arm', async () => {
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    mock.stopGenericWrites('stop');
    expect(mock.switchArmed).toBe(false);
  });

  it('drop 7: endGenericWrites drops the arm', async () => {
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    mock.endGenericWrites();
    expect(mock.switchArmed).toBe(false);
  });

  it('drop 8: profile change via 02 03 02 (answered and timed-out) drops the arm', async () => {
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf', 'profileSelect']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    await mock.setActiveProfile(1);
    expect(mock.switchArmed).toBe(false);

    // Timed-out 02 03 02 drops the arm before exchange (WR8b)
    const h2 = await hydrateGeneric('gmax', { quirks: { timeoutWriteOn: '02 03 02' } });
    h2.mock.grantGenericWrites(['perf', 'profileSelect']);
    h2.mock.setGenericBeforeSend(() => {});
    h2.mock.armSwitchTarget(makeTarget({ axisV2Id: h2.perfs[0].axisV2Id }));
    await expect(
      (h2.mock as unknown as { request(p: number[], timeoutMs?: number): Promise<Uint8Array> }).request([0x02, 0x03, 0x02, 1], 10),
    ).rejects.toThrow(TransportTimeoutError);
    expect(h2.mock.switchArmed).toBe(false);
  });

  it('drop 9: active profile read showing another profile drops the arm, while same profile keeps it', async () => {
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));

    // Same profile keeps the arm
    expect(await mock.getActiveProfile()).toBe(0);
    expect(mock.switchArmed).toBe(true);

    // Hardware profile change detected by 02 03 01 drops the arm
    mock.setHardwareProfile(2);
    expect(await mock.getActiveProfile()).toBe(2);
    expect(mock.switchArmed).toBe(false);
  });

  it('drop 10: identity change (board or protocol drift) drops the arm', async () => {
    const hBoard = await hydrateGeneric('gmax', { quirks: { secondBoard: '00f00099' } });
    hBoard.mock.grantGenericWrites(['perf']);
    hBoard.mock.armSwitchTarget(makeTarget({ axisV2Id: hBoard.perfs[0].axisV2Id }));
    expect(hBoard.mock.switchArmed).toBe(true);
    await expect(hBoard.mock.getDeviceInfo()).rejects.toThrow(GenericIdentityChangedError);
    expect(hBoard.mock.switchArmed).toBe(false);

    const hProto = await hydrateGeneric('gmax', { quirks: { secondProtocol: '1.2.0.0' } });
    hProto.mock.grantGenericWrites(['perf']);
    hProto.mock.armSwitchTarget(makeTarget({ axisV2Id: hProto.perfs[0].axisV2Id }));
    expect(hProto.mock.switchArmed).toBe(true);
    await expect(hProto.mock.getProtocolVersion()).rejects.toThrow(GenericIdentityChangedError);
    expect(hProto.mock.switchArmed).toBe(false);
  });

  it('drop 11: disconnect (emitDisconnect / replug) drops the arm before disconnect listeners run', async () => {
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    let armedInsideListener = true;
    mock.onDisconnect(() => { armedInsideListener = mock.switchArmed; });
    mock.replug();
    expect(armedInsideListener).toBe(false);
    expect(mock.switchArmed).toBe(false);

    // Also prove emitDisconnect itself clears the arm even if connected were still true
    const h2 = await hydrateGeneric('gmax');
    h2.mock.grantGenericWrites(['perf']);
    h2.mock.armSwitchTarget(makeTarget({ axisV2Id: h2.perfs[0].axisV2Id }));
    (h2.mock as unknown as { emitDisconnect(): void }).emitDisconnect();
    expect(h2.mock.switchArmed).toBe(false);
  });

  it('drop 12: close() drops the arm and armSwitchTarget throws once closed', async () => {
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }));
    expect(mock.switchArmed).toBe(true);
    await mock.close();
    expect(mock.switchArmed).toBe(false);
    expect(() => mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id }))).toThrow();
  });
});

// ------------------------------------------------------------------ 6. W1d (restoreLocal switchBefore) & W1e (restoreFile)

describe('W1d restoreLocal switchBefore and W1e restoreFile', () => {
  it('allows restoreLocal R/c change matching switchBefore within FW_AXIS (even outside SWITCH_BOUNDS and when present R/c on key is 0)', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    // Pure checkGenericWrite: present R = 0, c = 0 on the key -> still restorable!
    const brokenCur = samplePerf({ axisV2Id: UNLISTED_ID, axisRangeMax: 0, axisCoefficient: 0 });
    const facts = makeFacts({ perf: [['1,0', brokenCur]] });
    for (const [r, c] of [[FW_AXIS.rangeMin, FW_AXIS.coefMin], [FW_AXIS.rangeMax, 0xffff], [3310, 20000]] as const) {
      const restored: Performance = {
        ...brokenCur,
        normalPress: Math.min(1.0, r / 1000),
        normalRelease: Math.min(1.0, r / 1000),
        rtFirstTouch: Math.min(1.0, r / 1000),
        rtPress: 0.5,
        rtRelease: 0.5,
        pressDeadStroke: 0.1,
        releaseDeadStroke: 0.1,
        axisRangeMax: r,
        axisCoefficient: c,
      };
      const frame = encodePerformance(key0, restored);
      const source: RestoreSource = {
        perf: new Map([['1,0', restored]]),
        switchBefore: new Map([['1,0', { axisV2Id: UNLISTED_ID, rangeUm: r, coefficient: c }]]),
      };
      expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreLocal', source), `R=${r}, c=${c}`).toBeNull();
    }

    // Via real transport: broken R = 0 on the key in mock storage -> grantGenericRestore restores it cleanly
    const { mock, perfs } = await hydrateGeneric('g60', { quirks: { range: { key: '1,0', um: 0 } } });
    expect(perfs[0].axisRangeMax).toBe(0);
    const restored: Performance = { ...perfs[0], axisRangeMax: 3310, axisCoefficient: 20000 };
    const frame = encodePerformance(key0, restored);
    mock.grantGenericRestore(['perf'], [frame], 'restoreLocal', {
      perf: new Map([['1,0', restored]]),
      switchBefore: new Map([['1,0', { axisV2Id: perfs[0].axisV2Id, rangeUm: 3310, coefficient: 20000 }]]),
    });
    mock.setGenericBeforeSend(() => {});
    await mock.setPerformance(key0, restored);
    const after = await mock.getPerformance(key0);
    expect(after.axisRangeMax).toBe(3310);
    expect(after.axisCoefficient).toBe(20000);
    mock.ackReadBack(writeAddressOf(frame)!);
    await mock.commit(SAVE_GROUP.PERFORMANCE);
  });

  it('refuses each failing condition of W1d in restoreLocal', () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const cur = samplePerf({ axisV2Id: UNLISTED_ID, axisRangeMax: 3500, axisCoefficient: 19000 });
    const targetPerf: Performance = { ...cur, axisRangeMax: 3310, axisCoefficient: 20000 };
    const frame = encodePerformance(key0, targetPerf);
    const validSb: SwitchTargetTriple = { axisV2Id: UNLISTED_ID, rangeUm: 3310, coefficient: 20000 };
    const facts = makeFacts({ perf: [['1,0', cur]] });

    // Baseline passes
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreLocal', { switchBefore: new Map([['1,0', validSb]]) })).toBeNull();

    // 1. Missing switchBefore or missing cell
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreLocal', {})).toMatch(/switch triple would change/);
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreLocal', { switchBefore: new Map([['1,1', validSb]]) })).toMatch(/switch triple would change/);

    // 2. switchBefore id, R, or c differs from frame
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreLocal', { switchBefore: new Map([['1,0', { ...validSb, axisV2Id: UNLISTED_ID + 1 }]]) })).toMatch(/switchBefore/);
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreLocal', { switchBefore: new Map([['1,0', { ...validSb, rangeUm: 3311 }]]) })).toMatch(/switchBefore/);
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreLocal', { switchBefore: new Map([['1,0', { ...validSb, coefficient: 20001 }]]) })).toMatch(/switchBefore/);

    // 3. switchKind not free
    for (const badKind of [null, 'fixed', 'unknown'] as const) {
      const f = makeFacts({ switchKind: badKind, perf: [['1,0', cur]] });
      expect(checkGenericWrite(frame, f, PERF_ONLY, 'restoreLocal', { switchBefore: new Map([['1,0', validSb]]) }), String(badKind)).toMatch(/switch list kind/);
    }

    // 4. id < FW_AXIS.idMin (even when cur and switchBefore agree on the low id)
    const lowCur = samplePerf({ axisV2Id: FW_AXIS.idMin - 1, axisRangeMax: 3500, axisCoefficient: 19000 });
    const lowFrame = encodePerformance(key0, { ...lowCur, axisRangeMax: 3310, axisCoefficient: 20000 });
    expect(checkGenericWrite(
      lowFrame,
      makeFacts({ perf: [['1,0', lowCur]] }),
      PERF_ONLY,
      'restoreLocal',
      { switchBefore: new Map([['1,0', { axisV2Id: FW_AXIS.idMin - 1, rangeUm: 3310, coefficient: 20000 }]]) },
    )).toMatch(/axisV2Id/);

    // 5. R outside FW_AXIS (999 and 5001)
    for (const badR of [FW_AXIS.rangeMin - 1, FW_AXIS.rangeMax + 1]) {
      const badFrame = encodePerformance(key0, { ...cur, normalPress: 0.5, normalRelease: 0.5, rtFirstTouch: 0.5, axisRangeMax: badR, axisCoefficient: 20000 });
      expect(checkGenericWrite(
        badFrame,
        facts,
        PERF_ONLY,
        'restoreLocal',
        { switchBefore: new Map([['1,0', { axisV2Id: UNLISTED_ID, rangeUm: badR, coefficient: 20000 }]]) },
      ), `badR=${badR}`).toMatch(/rangeMax/);
    }

    // 6. c below FW_AXIS.coefMin (4095) and above 65535 (synthetic payload)
    const lowCFrame = encodePerformance(key0, { ...cur, axisRangeMax: 3310, axisCoefficient: FW_AXIS.coefMin - 1 });
    expect(checkGenericWrite(
      lowCFrame,
      facts,
      PERF_ONLY,
      'restoreLocal',
      { switchBefore: new Map([['1,0', { axisV2Id: UNLISTED_ID, rangeUm: 3310, coefficient: FW_AXIS.coefMin - 1 }]]) },
    )).toMatch(/coefficient/);
    const overCFrame = [...frame];
    overCFrame[25] = 0;
    overCFrame[26] = 256; // read16 -> 65536
    expect(checkGenericWrite(
      overCFrame,
      facts,
      PERF_ONLY,
      'restoreLocal',
      { switchBefore: new Map([['1,0', { axisV2Id: UNLISTED_ID, rangeUm: 3310, coefficient: 65536 }]]) },
    )).toMatch(/coefficient/);

    // 7. Distance exceeding restored R is still refused (hard bound never lifted)
    const overDistFrame = encodePerformance(key0, { ...cur, normalPress: 3.4, normalRelease: 3.4, axisRangeMax: 3310, axisCoefficient: 20000 });
    expect(checkGenericWrite(
      overDistFrame,
      facts,
      PERF_ONLY,
      'restoreLocal',
      {
        perf: new Map([['1,0', { ...cur, normalPress: 3.4, normalRelease: 3.4 }]]),
        switchBefore: new Map([['1,0', validSb]]),
      },
    )).toMatch(/exceeds key rangeMax 3310/);
  });

  it('ignores switchBefore in edit and restoreFile, and ignores an armed target in restoreLocal and restoreFile', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const cur = samplePerf();
    const facts = makeFacts({ perf: [['1,0', cur]] });
    const next: Performance = { ...cur, axisRangeMax: 3500, axisCoefficient: 19000 };
    const frame = encodePerformance(key0, next);
    const source: RestoreSource = {
      perf: new Map([['1,0', next]]),
      switchBefore: new Map([['1,0', { axisV2Id: cur.axisV2Id, rangeUm: 3500, coefficient: 19000 }]]),
    };
    const armed: ArmedSwitchState = { target: makeTarget({ rangeUm: 3500, coefficient: 19000 }) };

    // switchBefore ignored in edit and restoreFile (exact today's message)
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'edit', source)).toMatch(/switch triple would change/);
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreFile', source)).toMatch(/switch triple would change/);

    // armed target ignored in restoreLocal and restoreFile
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreLocal', undefined, undefined, armed)).toMatch(/switch triple would change/);
    expect(checkGenericWrite(frame, facts, PERF_ONLY, 'restoreFile', source, undefined, armed)).toMatch(/switch triple would change/);

    // Via real transport: restoreFile grant with switchBefore refuses with 0 frames
    const { mock, perfs } = await hydrateGeneric('gmax');
    const nextMock = { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const mockFrame = encodePerformance(key0, nextMock);
    mock.grantGenericRestore(['perf'], [mockFrame], 'restoreFile', {
      perf: new Map([['1,0', nextMock]]),
      switchBefore: new Map([['1,0', { axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }]]),
    });
    mock.setGenericBeforeSend(() => {});
    await expectRefusedNoSend(mock, mockFrame, 'restoreFile drops switchBefore', /switch triple would change/);
  });
});

// ------------------------------------------------------------------ 7. Distances and fitPerfToRange

describe('distances on armed and restoreLocal switch frames', () => {
  const STEPS = [1, 5, 10, 20, 25, 50, 100] as const;

  const DEEP_RECORDS: readonly { name: string; rec: Performance }[] = [
    {
      name: 'deep-tied',
      rec: samplePerf({
        mode: 1,
        normalPress: 4.5,
        normalRelease: 4.5,
        rtFirstTouch: 4.2,
        rtPress: 2.5,
        rtRelease: 2.5,
        pressDeadStroke: 1.5,
        releaseDeadStroke: 1.5,
        axisRangeMax: 4500,
      }),
    },
    {
      name: 'separate-release-cut-with-press',
      rec: samplePerf({
        mode: 0,
        normalPress: 4.2,
        normalRelease: 3.9,
        rtFirstTouch: 3.8,
        rtPress: 1.9,
        rtRelease: 1.9,
        pressDeadStroke: 0.9,
        releaseDeadStroke: 0.9,
        axisRangeMax: 4500,
      }),
    },
    {
      name: 'separate-low-offgrid-release',
      rec: samplePerf({
        mode: 0,
        normalPress: 4.3,
        normalRelease: 1.234,
        rtFirstTouch: 3.7,
        rtPress: 1.777,
        rtRelease: 1.555,
        pressDeadStroke: 0.444,
        releaseDeadStroke: 0.333,
        axisRangeMax: 4500,
      }),
    },
    {
      name: 'inverted-release-deep',
      rec: samplePerf({
        mode: 0,
        normalPress: 1.5,
        normalRelease: 4.2,
        rtFirstTouch: 1.2,
        rtPress: 0.5,
        rtRelease: 0.5,
        pressDeadStroke: 0.1,
        releaseDeadStroke: 0.1,
        axisRangeMax: 4500,
      }),
    },
    {
      name: 'deep-rt-and-deadzones-above-r',
      rec: samplePerf({
        mode: 2,
        normalPress: 4.1,
        normalRelease: 4.1,
        rtFirstTouch: 4.1,
        rtPress: 4.1,
        rtRelease: 4.1,
        pressDeadStroke: 4.1,
        releaseDeadStroke: 4.1,
        axisRangeMax: 4500,
      }),
    },
  ];

  it('for every SHARED_SWITCHES R and steps 1,5,10,20,25,50,100: fitted deep records pass armed & restoreLocal frames, unfitted are refused', () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const uniqueRows = [...new Map(SHARED_SWITCHES.map((r) => [r.rangeMax, r])).values()];
    expect(uniqueRows.length).toBeGreaterThan(10);

    for (const row of uniqueRows) {
      for (const stepUm of STEPS) {
        for (const { name, rec } of DEEP_RECORDS) {
          const facts = makeFacts({
            stepUm,
            perf: [['1,0', rec], ['1,1', samplePerf()]],
          });
          const target = makeTarget({
            axisV2Id: rec.axisV2Id,
            rangeUm: row.rangeMax,
            coefficient: row.coefficient,
          });
          const armed: ArmedSwitchState = { target };

          // Unfitted record has at least one distance > row.rangeMax -> must be refused
          const unfittedFrame = encodePerformance(key0, {
            ...rec,
            axisRangeMax: row.rangeMax,
            axisCoefficient: row.coefficient,
          });
          const maxDistUm = Math.max(
            mmToUm(rec.normalPress), mmToUm(rec.normalRelease), mmToUm(rec.rtFirstTouch),
            mmToUm(rec.rtPress), mmToUm(rec.rtRelease), mmToUm(rec.pressDeadStroke), mmToUm(rec.releaseDeadStroke),
          );
          expect(maxDistUm).toBeGreaterThan(row.rangeMax);
          expect(
            checkGenericWrite(unfittedFrame, facts, PERF_ONLY, 'edit', undefined, undefined, armed),
            `unfitted ${name} R=${row.rangeMax} step=${stepUm}`,
          ).toMatch(/exceeds key rangeMax/);

          // Fitted record passes in armed edit mode
          const { value: fitted } = fitPerfToRange(rec, row.rangeMax, stepUm);
          const fittedFrame = encodePerformance(key0, {
            ...fitted,
            axisRangeMax: row.rangeMax,
            axisCoefficient: row.coefficient,
          });
          expect(
            checkGenericWrite(fittedFrame, facts, PERF_ONLY, 'edit', undefined, undefined, armed),
            `fitted edit ${name} R=${row.rangeMax} step=${stepUm}`,
          ).toBeNull();

          // And fitted record also passes in restoreLocal with switchBefore + source.perf
          const source: RestoreSource = {
            perf: new Map([['1,0', rec]]),
            switchBefore: new Map([['1,0', { axisV2Id: rec.axisV2Id, rangeUm: row.rangeMax, coefficient: row.coefficient }]]),
          };
          expect(
            checkGenericWrite(fittedFrame, facts, PERF_ONLY, 'restoreLocal', source),
            `fitted restoreLocal ${name} R=${row.rangeMax} step=${stepUm}`,
          ).toBeNull();
        }
      }
    }
  });

  it('accepts copied off-grid/over-cap values that still fit the new R, refuses new policy violations, and refuses unfitted deep values via transport with 0 frames', async () => {
    const key0: KeyPos = { row: 1, col: 0 };

    // Copied off-grid / over-cap values still fitting new R pass; new off-grid / over-cap / uncopied release refused
    const oddCur = samplePerf({
      normalPress: 1.234,
      normalRelease: 1.234,
      rtFirstTouch: 1.5,
      rtPress: 2.5,
      rtRelease: 2.5,
      pressDeadStroke: 1.5,
      releaseDeadStroke: 1.5,
      axisRangeMax: 4015,
    });
    const oddFacts = makeFacts({ stepUm: 10, perf: [['1,0', oddCur], ['1,1', samplePerf()]] });
    const oddArmed: ArmedSwitchState = { target: makeTarget({ rangeUm: 3130, coefficient: 24500 }) };
    expect(
      checkGenericWrite(encodePerformance(key0, { ...oddCur, axisRangeMax: 3130, axisCoefficient: 24500 }), oddFacts, PERF_ONLY, 'edit', undefined, undefined, oddArmed),
    ).toBeNull();
    // New off-grid normalPress refused
    expect(
      checkGenericWrite(encodePerformance(key0, { ...oddCur, normalPress: 1.235, normalRelease: 1.235, axisRangeMax: 3130, axisCoefficient: 24500 }), oddFacts, PERF_ONLY, 'edit', undefined, undefined, oddArmed),
    ).toMatch(/step grid/);
    // New over-cap rtPress refused
    expect(
      checkGenericWrite(encodePerformance(key0, { ...oddCur, rtPress: 2.4, axisRangeMax: 3130, axisCoefficient: 24500 }), oddFacts, PERF_ONLY, 'edit', undefined, undefined, oddArmed),
    ).toMatch(/exceeds cap/);
    // Uncopied normalRelease != normalPress refused
    expect(
      checkGenericWrite(encodePerformance(key0, { ...oddCur, normalPress: 2.0, normalRelease: 1.5, axisRangeMax: 3130, axisCoefficient: 24500 }), oddFacts, PERF_ONLY, 'edit', undefined, undefined, oddArmed),
    ).toMatch(/normalRelease/);

    const { mock, perfs } = await hydrateGeneric('gmax', { quirks: { range: { key: '1,0', um: 4015 } } });
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});

    // Write a 3.8 mm record first (fits current R = 4015) and read it back
    await mock.setPerformance(key0, { ...perfs[0], normalPress: 3.8, normalRelease: 3.8, rtFirstTouch: 3.6 });
    const deep = await mock.getPerformance(key0);
    expect(deep.normalPress).toBe(3.8);

    // Arm shorter switch R = 3130
    mock.armSwitchTarget(makeTarget({ axisV2Id: deep.axisV2Id, rangeUm: 3130, coefficient: 24500 }));
    // Unfitted 3.8 mm frame refused with 0 frames (and arm stays unused!)
    await expectRefusedNoSend(
      mock,
      encodePerformance(key0, { ...deep, axisRangeMax: 3130, axisCoefficient: 24500 }),
      'unfitted 3.8 on 3130',
      /exceeds key rangeMax 3130/,
    );
    expect(mock.switchArmed).toBe(true);

    // Fitted record passes
    const { value: fitted } = fitPerfToRange(deep, 3130, 1);
    await mock.setPerformance(key0, { ...fitted, axisRangeMax: 3130, axisCoefficient: 24500 });
    expect(mock.switchArmed).toBe(false);
    const after = await mock.getPerformance(key0);
    expect(after.axisRangeMax).toBe(3130);
    expect(after.normalPress).toBe(3.13);
    expect(after.normalRelease).toBe(3.13);
    expect(after.rtFirstTouch).toBe(3.13);
  });
});

// ------------------------------------------------------------------ 8. Ordinary edits & never-list while armed

describe('ordinary edits and never-list with an armed switch target', () => {
  it('ordinary edits on the same cell and on another cell behave as before and do not consume the arm', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const key1: KeyPos = { row: 1, col: 1 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(ALL_KINDS);
    mock.setGenericBeforeSend(() => {});

    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    expect(mock.switchArmed).toBe(true);

    // Ordinary edit on ANOTHER cell (unchanged triple)
    await mock.setPerformance(key1, { ...perfs[1], normalPress: 1.4, normalRelease: 1.4 });
    expect(mock.switchArmed).toBe(true);

    // Ordinary edit on the SAME armed cell (unchanged triple)
    await mock.setPerformance(key0, { ...perfs[0], normalPress: 1.5, normalRelease: 1.5 });
    expect(mock.switchArmed).toBe(true);

    // Armed changed frame for (1,0) STILL passes!
    await mock.setPerformance(key0, { ...perfs[0], normalPress: 1.5, normalRelease: 1.5, axisRangeMax: 3500, axisCoefficient: 19000 });
    expect(mock.switchArmed).toBe(false);
  });

  it('never-list frames (08, 02 07 01, 02 09 00, disallowed save groups) stay refused with 0 frames while armed', async () => {
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(ALL_KINDS);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));

    const before = mock.frameLog.length;
    await expect(rawRequest(mock, [0x08, 0x01])).rejects.toThrow();
    await expect(rawRequest(mock, [0x02, 0x07, 0x01])).rejects.toThrow(UnsafeCommandError);
    await expect(rawRequest(mock, [0x02, 0x09, 0x00])).rejects.toThrow(UnsafeCommandError);
    for (const g of [SAVE_GROUP.ALL, SAVE_GROUP.CALIBRATION, SAVE_GROUP.MACRO, SAVE_GROUP.AXIS]) {
      await expect(mock.commit(g), `commit(${g})`).rejects.toThrow();
    }
    expect(mock.frameLog.length).toBe(before);
    expect(mock.switchArmed).toBe(true);
  });
});

// ------------------------------------------------------------------ 9. H-1a / H-1b / H-2 hardening

describe('H-1a, H-1b, H-2: post-send read-back, commit verification, and disarm-on-refusal', () => {
  it('H-1a/H-1b: two armed frames to different cells in one grant both require exact read-back before commit', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const key1: KeyPos = { row: 1, col: 1 };

    // Happy path: both cells change and match -> both ack, commit succeeds
    const ok = await hydrateGeneric('gmax');
    ok.mock.grantGenericWrites(['perf']);
    ok.mock.setGenericBeforeSend(() => {});
    const next0 = { ...ok.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const next1 = { ...ok.perfs[1], axisRangeMax: 3600, axisCoefficient: 18500 };
    ok.mock.armSwitchTarget(makeTarget({ row: 1, col: 0, axisV2Id: ok.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await ok.mock.setPerformance(key0, next0);
    // Cell (1,0) is unread now, while (1,1) is still read and can be armed
    await expectRefusedNoSend(ok.mock, encodePerformance(key0, ok.perfs[0]), 'cell 0 unread after send', /not read in current profile/);
    ok.mock.armSwitchTarget(makeTarget({ row: 1, col: 1, axisV2Id: ok.perfs[1].axisV2Id, rangeUm: 3600, coefficient: 18500 }));
    await ok.mock.setPerformance(key1, next1);
    await ok.mock.getPerformance(key0);
    await ok.mock.getPerformance(key1);
    ok.mock.ackReadBack(writeAddressOf(encodePerformance(key0, next0))!);
    // Still pending cell (1,1) -> commit refused with 0 frames
    const beforeCommitBlocked = ok.mock.frameLog.length;
    await expect(ok.mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(ok.mock.frameLog.length).toBe(beforeCommitBlocked);
    ok.mock.ackReadBack(writeAddressOf(encodePerformance(key1, next1))!);
    await ok.mock.commit(SAVE_GROUP.PERFORMANCE);

    // Second cell rounds on read-back -> first cell acks, second cell refuses ack and blocks commit
    const bad = await hydrateGeneric('gmax');
    bad.mock.grantGenericWrites(['perf']);
    bad.mock.setGenericBeforeSend(() => {});
    const bNext0 = { ...bad.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const bNext1 = { ...bad.perfs[1], axisRangeMax: 3600, axisCoefficient: 18500 };
    bad.mock.armSwitchTarget(makeTarget({ row: 1, col: 0, axisV2Id: bad.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await bad.mock.setPerformance(key0, bNext0);
    bad.mock.armSwitchTarget(makeTarget({ row: 1, col: 1, axisV2Id: bad.perfs[1].axisV2Id, rangeUm: 3600, coefficient: 18500 }));
    await bad.mock.setPerformance(key1, bNext1);
    bad.mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 1
      ? [0x04, 0x01, ...encodePerformance(key1, { ...bNext1, axisCoefficient: 18508 }).slice(2)] : undefined));
    await bad.mock.getPerformance(key0);
    await bad.mock.getPerformance(key1);
    bad.mock.ackReadBack(writeAddressOf(encodePerformance(key0, bNext0))!);
    const sent = bad.mock.frameLog.length;
    expect(() => bad.mock.ackReadBack(writeAddressOf(encodePerformance(key1, bNext1))!)).toThrow(/does not hold the switch/);
    await expect(bad.mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(bad.mock.frameLog.length).toBe(sent);
  });

  it('H-1a/H-1b: second armed frame to the same cell after read updates the expected target; ordinary write cannot wash away a mismatch', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});

    // 1. First armed write -> read (WITHOUT ack yet) -> second armed write to same cell
    const first = { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const second = { ...perfs[0], axisRangeMax: 3600, axisCoefficient: 18500 };
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await mock.setPerformance(key0, first);
    await mock.getPerformance(key0);
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3600, coefficient: 18500 }));
    await mock.setPerformance(key0, second);

    // Before reading after second write, ackReadBack is refused
    const addr = writeAddressOf(encodePerformance(key0, second))!;
    expect(() => mock.ackReadBack(addr)).toThrow(/no echoed read-back/);

    // Read returning the FIRST target (not the second) is refused by ackReadBack
    mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0
      ? [0x04, 0x01, ...encodePerformance(key0, first).slice(2)] : undefined));
    await mock.getPerformance(key0);
    const sent = mock.frameLog.length;
    expect(() => mock.ackReadBack(addr)).toThrow(/does not hold the switch/);
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(mock.frameLog.length).toBe(sent);

    // Once the read actually returns the second target (3600/18500), ackReadBack and commit pass
    mock.setReplyOverride(undefined);
    await mock.getPerformance(key0);
    mock.ackReadBack(addr);
    await mock.commit(SAVE_GROUP.PERFORMANCE);

    // 1b. Raw 04 01 without getPerformance echoes pending.readEchoed, but facts.perf is still empty -> ackReadBack refuses
    const hRaw = await hydrateGeneric('gmax');
    hRaw.mock.grantGenericWrites(['perf']);
    hRaw.mock.setGenericBeforeSend(() => {});
    const rawTarget = { ...hRaw.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    hRaw.mock.armSwitchTarget(makeTarget({ axisV2Id: hRaw.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await hRaw.mock.setPerformance(key0, rawTarget);
    await rawRequest(hRaw.mock, [0x04, 0x01, 1, 0]);
    expect(() => hRaw.mock.ackReadBack(writeAddressOf(encodePerformance(key0, rawTarget))!)).toThrow(/does not hold the switch/);

    // 2. An ordinary edit keeping a mismatched (rounded) triple cannot clear switchSent
    const hWash = await hydrateGeneric('gmax');
    hWash.mock.grantGenericWrites(['perf']);
    hWash.mock.setGenericBeforeSend(() => {});
    const target3 = { ...hWash.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const rounded = { ...target3, axisCoefficient: 19008 };
    hWash.mock.armSwitchTarget(makeTarget({ axisV2Id: hWash.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await hWash.mock.setPerformance(key0, target3);
    hWash.mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0
      ? [0x04, 0x01, ...encodePerformance(key0, rounded).slice(2)] : undefined));
    await hWash.mock.getPerformance(key0);
    const addr3 = writeAddressOf(encodePerformance(key0, target3))!;
    expect(() => hWash.mock.ackReadBack(addr3)).toThrow(/does not hold the switch/);
    await hWash.mock.setPerformance(key0, { ...rounded, normalPress: 1.8, normalRelease: 1.8 });
    await hWash.mock.getPerformance(key0);
    const sentWash = hWash.mock.frameLog.length;
    expect(() => hWash.mock.ackReadBack(addr3)).toThrow(/does not hold the switch/);
    await expect(hWash.mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(hWash.mock.frameLog.length).toBe(sentWash);
  });

  it('H-1b: read-back with another axisV2Id is also refused by ackReadBack', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    const next = { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await mock.setPerformance(key0, next);
    mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0
      ? [0x04, 0x01, ...encodePerformance(key0, { ...next, axisV2Id: perfs[0].axisV2Id + 1 }).slice(2)] : undefined));
    await mock.getPerformance(key0);
    const sent = mock.frameLog.length;
    expect(() => mock.ackReadBack(writeAddressOf(encodePerformance(key0, next))!)).toThrow(/does not hold the switch/);
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(mock.frameLog.length).toBe(sent);
  });

  it('H-1a/H-1b: armed frame timeout followed by read showing new value is acknowledged; old value is refused', async () => {
    const key0: KeyPos = { row: 1, col: 0 };

    // Case 1: frame reached board before timing out -> later read returns new value -> ack + commit succeed
    let dropWrite1 = true;
    const hNew = await hydrateGeneric('gmax', {
      overrideReply: (req) => {
        if (dropWrite1 && req[0] === 0x04 && req[1] === 0x02) {
          dropWrite1 = false;
          return null;
        }
        return undefined;
      },
    });
    hNew.mock.grantGenericWrites(['perf']);
    hNew.mock.setGenericBeforeSend(() => {});
    const nextNew = { ...hNew.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const frameNew = encodePerformance(key0, nextNew);
    hNew.mock.armSwitchTarget(makeTarget({ axisV2Id: hNew.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await expect(
      (hNew.mock as unknown as { request(p: number[], timeoutMs?: number): Promise<Uint8Array> }).request(frameNew, 10),
    ).rejects.toThrow(TransportTimeoutError);
    // Before reading back: ordinary write and re-arm both refused with 0 frames
    await expectRefusedNoSend(hNew.mock, encodePerformance(key0, hNew.perfs[0]), 'write before read after timeout', /not read in current profile/);
    expect(() => hNew.mock.armSwitchTarget(makeTarget({ axisV2Id: hNew.perfs[0].axisV2Id, rangeUm: 3600 }))).toThrow(/not read/);
    // Simulate board having applied the new value
    hNew.mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0
      ? [0x04, 0x01, ...frameNew.slice(2)] : undefined));
    const readNew = await hNew.mock.getPerformance(key0);
    expect(readNew.axisRangeMax).toBe(3500);
    hNew.mock.ackReadBack(writeAddressOf(frameNew)!);
    await hNew.mock.commit(SAVE_GROUP.PERFORMANCE);

    // Case 2: frame never reached board -> later read returns old value -> ack and commit refused with 0 frames
    let dropWrite2 = true;
    const hOld = await hydrateGeneric('gmax', {
      overrideReply: (req) => {
        if (dropWrite2 && req[0] === 0x04 && req[1] === 0x02) {
          dropWrite2 = false;
          return null;
        }
        return undefined;
      },
    });
    hOld.mock.grantGenericWrites(['perf']);
    hOld.mock.setGenericBeforeSend(() => {});
    const nextOld = { ...hOld.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const frameOld = encodePerformance(key0, nextOld);
    hOld.mock.armSwitchTarget(makeTarget({ axisV2Id: hOld.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await expect(
      (hOld.mock as unknown as { request(p: number[], timeoutMs?: number): Promise<Uint8Array> }).request(frameOld, 10),
    ).rejects.toThrow(TransportTimeoutError);
    // Mock did not apply the write (overrideReply returned null before mutating), so read returns old triple
    const readOld = await hOld.mock.getPerformance(key0);
    expect(readOld.axisRangeMax).toBe(hOld.perfs[0].axisRangeMax);
    const sent = hOld.mock.frameLog.length;
    expect(() => hOld.mock.ackReadBack(writeAddressOf(frameOld)!)).toThrow(/does not hold the switch/);
    await expect(hOld.mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(hOld.mock.frameLog.length).toBe(sent);
  });

  it('H-1a/H-1b: a new grant starts with empty pending/ackedGroups so nothing from the old grant can be committed, and unread cells stay unread', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    const next = { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const frame = encodePerformance(key0, next);
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await mock.setPerformance(key0, next);

    // Start a fresh grant before reading back (1,0)
    mock.grantGenericWrites(['perf']);
    const sentBefore = mock.frameLog.length;
    // Unread cell stays forgotten across grants
    await expectRefusedNoSend(mock, encodePerformance(key0, perfs[0]), 'still unread in new grant', /not read in current profile/);
    expect(() => mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3600 }))).toThrow(/not read/);
    // Even after reading (1,0) with matching triple, pending & ackedGroups are empty so old write cannot be acked or committed
    await mock.getPerformance(key0);
    const sentAfterRead = mock.frameLog.length;
    expect(sentAfterRead).toBe(sentBefore + 1);
    expect(() => mock.ackReadBack(writeAddressOf(frame)!)).toThrow(/no pending write/);
    await expect(mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(mock.frameLog.length).toBe(sentAfterRead);
  });

  it('H-1b: profile change prevents a matching read on another profile from acknowledging profile 0 switch write', async () => {
    const key0: KeyPos = { row: 1, col: 0 };

    // 1. Explicit setActiveProfile(1) after armed write on profile 0
    const h1 = await hydrateGeneric('gmax');
    h1.mock.grantGenericWrites(['perf', 'profileSelect']);
    h1.mock.setGenericBeforeSend(() => {});
    const next1 = { ...h1.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const addr1 = writeAddressOf(encodePerformance(key0, next1))!;
    h1.mock.armSwitchTarget(makeTarget({ profile: 0, axisV2Id: h1.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await h1.mock.setPerformance(key0, next1);
    await h1.mock.setActiveProfile(1);
    expect(await h1.mock.getActiveProfile()).toBe(1);
    // Suppose profile 1 key (1,0) happens to report the exact same triple 3500/19000
    h1.mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0
      ? [0x04, 0x01, ...encodePerformance(key0, next1).slice(2)] : undefined));
    await h1.mock.getPerformance(key0);
    const sent1 = h1.mock.frameLog.length;
    expect(() => h1.mock.ackReadBack(addr1)).toThrow(/does not hold the switch/);
    await expect(h1.mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(h1.mock.frameLog.length).toBe(sent1);

    // 2. Hardware profile switch observed by getActiveProfile() -> 1
    const h2 = await hydrateGeneric('gmax');
    h2.mock.grantGenericWrites(['perf']);
    h2.mock.setGenericBeforeSend(() => {});
    const next2 = { ...h2.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const addr2 = writeAddressOf(encodePerformance(key0, next2))!;
    h2.mock.armSwitchTarget(makeTarget({ profile: 0, axisV2Id: h2.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await h2.mock.setPerformance(key0, next2);
    h2.mock.setHardwareProfile(1);
    expect(await h2.mock.getActiveProfile()).toBe(1);
    h2.mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0
      ? [0x04, 0x01, ...encodePerformance(key0, next2).slice(2)] : undefined));
    await h2.mock.getPerformance(key0);
    const sent2 = h2.mock.frameLog.length;
    expect(() => h2.mock.ackReadBack(addr2)).toThrow(/does not hold the switch/);
    await expect(h2.mock.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
    expect(h2.mock.frameLog.length).toBe(sent2);

    // 3. After an armed write on profile 0 IS acknowledged, switching to profile 1 and doing an ordinary edit on (1,0) acks cleanly
    const h3 = await hydrateGeneric('gmax');
    h3.mock.grantGenericWrites(['perf', 'profileSelect']);
    h3.mock.setGenericBeforeSend(() => {});
    const next3 = { ...h3.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    h3.mock.armSwitchTarget(makeTarget({ profile: 0, axisV2Id: h3.perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await h3.mock.setPerformance(key0, next3);
    await h3.mock.getPerformance(key0);
    h3.mock.ackReadBack(writeAddressOf(encodePerformance(key0, next3))!);
    await h3.mock.setActiveProfile(1);
    expect(await h3.mock.getActiveProfile()).toBe(1);
    const p1k0 = await h3.mock.getPerformance(key0);
    const ord = { ...p1k0, normalPress: 1.6, normalRelease: 1.6 };
    await h3.mock.setPerformance(key0, ord);
    await h3.mock.getPerformance(key0);
    h3.mock.ackReadBack(writeAddressOf(encodePerformance(key0, ord))!);
    await h3.mock.commit(SAVE_GROUP.PERFORMANCE);
  });

  it('H-1a: forgetting facts.perf on an armed switch write preserves seenNormalReleases for that cell', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax', {
      overrideReply: undefined,
    });
    // Seed key (1,0) with a separate normalRelease = 1.5 mm while normalPress = 2.0 mm on first read
    let returnSeparate = true;
    const sepPerf: Performance = { ...perfs[0], normalPress: 2.0, normalRelease: 1.5 };
    mock.setReplyOverride((req) => (returnSeparate && req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0
      ? [0x04, 0x01, ...encodePerformance(key0, sepPerf).slice(2)] : undefined));
    const seen = await mock.getPerformance(key0);
    expect(seen.normalRelease).toBe(1.5);
    returnSeparate = false;
    mock.setReplyOverride(undefined);

    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});

    // Armed switch change writes normalPress = 2.0, normalRelease = 2.0 and forgets facts.perf for (1,0)
    mock.armSwitchTarget(makeTarget({ axisV2Id: seen.axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    await mock.setPerformance(key0, { ...seen, normalPress: 2.0, normalRelease: 2.0, axisRangeMax: 3500, axisCoefficient: 19000 });
    const afterSwitch = await mock.getPerformance(key0);
    expect(afterSwitch.normalRelease).toBe(2.0);
    expect(afterSwitch.axisRangeMax).toBe(3500);

    // Restoring the earlier seen normalRelease (1.5 <= 2.0) in an ordinary edit must STILL pass
    await mock.setPerformance(key0, { ...afterSwitch, normalPress: 2.0, normalRelease: 1.5 });
    const afterRestoreRelease = await mock.getPerformance(key0);
    expect(afterRestoreRelease.normalRelease).toBe(1.5);
  });

  it('H-1b: restore grants have no armed targets and stay unchanged', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    const restored = { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 };
    const frame = encodePerformance(key0, restored);
    mock.grantGenericRestore(['perf'], [frame], 'restoreLocal', {
      perf: new Map([['1,0', restored]]),
      switchBefore: new Map([['1,0', { axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }]]),
    });
    mock.setGenericBeforeSend(() => {});
    await mock.setPerformance(key0, restored);
    await mock.getPerformance(key0);
    mock.ackReadBack(writeAddressOf(frame)!);
    await mock.commit(SAVE_GROUP.PERFORMANCE);
  });

  it('H-2: refused armSwitchTarget clears the earlier arm so the earlier target cannot be sent (0 frames)', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const { mock, perfs } = await hydrateGeneric('gmax');
    mock.grantGenericWrites(['perf']);
    mock.setGenericBeforeSend(() => {});
    mock.armSwitchTarget(makeTarget({ axisV2Id: perfs[0].axisV2Id, rangeUm: 3500, coefficient: 19000 }));
    expect(mock.switchArmed).toBe(true);
    // Refused because wrong profile
    expect(() => mock.armSwitchTarget(makeTarget({ profile: 1, axisV2Id: perfs[0].axisV2Id }))).toThrow(/active profile/);
    expect(mock.switchArmed).toBe(false);
    await expectRefusedNoSend(
      mock,
      encodePerformance(key0, { ...perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 }),
      'earlier arm cleared after refusal',
      /switch triple would change/,
    );
  });
});

// ------------------------------------------------------------------ 10. D-1 & D-2 (origin 'first' skips R5; witness for 'list')

describe('D-1 and D-2: origin first skips R5, witness unlocks origin list', () => {
  const CUSTOM_R = 3456;
  const CUSTOM_C = 19999;

  function makeBothCustomFacts(id = SHARED_ROW.id): GenericFacts {
    const p = samplePerf({ axisV2Id: id, axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C });
    return makeFacts({ perf: [['1,0', p], ['1,1', p]] });
  }

  function makeWitness(overrides: Partial<SwitchWitness> = {}): SwitchWitness {
    return {
      row: 1,
      col: 1,
      first: { axisV2Id: SHARED_ROW.id, rangeUm: SHARED_ROW.rangeMax, coefficient: SHARED_ROW.coefficient },
      wrote: { rangeUm: CUSTOM_R, coefficient: CUSTOM_C },
      ...overrides,
    };
  }

  it('D-1: origin first does not ask R5, keeps all other checks, and ignores witness', () => {
    const facts = makeBothCustomFacts(UNLISTED_ID);
    const firstTriple: SwitchTargetTriple = { axisV2Id: UNLISTED_ID, rangeUm: 3310, coefficient: 20000 };
    const target = makeTarget({ ...firstTriple, origin: 'first' });

    // No known triple anywhere, no knownRows, no witness -> origin 'first' passes when firsts matches
    expect(checkSwitchTarget(target, facts, { firsts: new Map([['1,0', firstTriple]]) })).toBeNull();

    // All other conditions still hold for origin 'first'
    expect(checkSwitchTarget(target, facts)).not.toBeNull(); // missing firsts
    expect(checkSwitchTarget(target, facts, { firsts: new Map([['1,0', { ...firstTriple, rangeUm: 3311 }]]) })).not.toBeNull();
    expect(checkSwitchTarget(target, makeFacts({ switchKind: 'fixed', perf: [['1,0', samplePerf({ axisV2Id: UNLISTED_ID, axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })]] }), { firsts: new Map([['1,0', firstTriple]]) })).not.toBeNull();
    expect(checkSwitchTarget(makeTarget({ ...firstTriple, profile: 1, origin: 'first' }), facts, { firsts: new Map([['1,0', firstTriple]]) })).not.toBeNull();

    // A broken/invalid witness passed to origin 'first' changes nothing (still passes)
    const brokenWitness: SwitchWitness = {
      row: 99,
      col: 99,
      first: { axisV2Id: Number.NaN, rangeUm: 0, coefficient: 0 },
      wrote: { rangeUm: 1, coefficient: 1 },
    };
    expect(checkSwitchTarget(target, facts, { firsts: new Map([['1,0', firstTriple]]), witness: brokenWitness })).toBeNull();

    // A valid witness does NOT rescue a failing origin 'first' (missing firsts)
    const validWitness = makeWitness({
      first: { axisV2Id: UNLISTED_ID, rangeUm: G60_KNOWN_ROW.rangeMax, coefficient: G60_KNOWN_ROW.coefficient },
    });
    expect(checkSwitchTarget(target, facts, { knownRows: [G60_KNOWN_ROW], witness: validWitness })).toMatch(/recorded first switch/);
  });

  it('D-2: each of the four witness conditions removed in turn is refused, plus non-integers and stale/got wrote', () => {
    const facts = makeBothCustomFacts();
    const target = makeTarget({ rangeUm: 3500, coefficient: 19000, origin: 'list' });
    const goodWitness = makeWitness();

    // Baseline: passes with valid witness (both another cell and the target cell itself)
    expect(checkSwitchTarget(target, facts, { witness: goodWitness })).toBeNull();
    expect(checkSwitchTarget(target, facts, { witness: makeWitness({ row: 1, col: 0 }) })).toBeNull();

    // Condition 1a: witness cell is NOT a key of the layout (even when present in facts.perf!)
    const nonKeyFacts = makeBothCustomFacts();
    nonKeyFacts.perf.set('1,2', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C }));
    expect(checkSwitchTarget(target, nonKeyFacts, { witness: makeWitness({ row: 1, col: 2 }) })).toMatch(/known switch triple/);

    // Condition 1b: witness cell is a key in keyCells, but was NOT read on this connection
    const unreadWitnessFacts = makeFacts({
      keyCells: ['1,0', '1,1'],
      perf: [['1,0', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })]],
    });
    expect(checkSwitchTarget(target, unreadWitnessFacts, { witness: makeWitness({ row: 1, col: 1 }) })).toMatch(/known switch triple/);

    // Condition 2: witness `first` is NOT a known triple (neither shared list nor valid knownRows)
    expect(checkSwitchTarget(target, facts, {
      witness: makeWitness({ first: { axisV2Id: SHARED_ROW.id, rangeUm: SHARED_ROW.rangeMax + 1, coefficient: SHARED_ROW.coefficient } }),
    })).toMatch(/known switch triple/);
    expect(checkSwitchTarget(target, facts, {
      witness: makeWitness({ first: { axisV2Id: SHARED_ROW.id, rangeUm: SHARED_ROW.rangeMax, coefficient: SHARED_ROW.coefficient + 1 } }),
    })).toMatch(/known switch triple/);
    // Witness `first` in valid knownRows passes; impossible knownRows row never counts
    const unlistedFacts = makeBothCustomFacts(UNLISTED_ID);
    const unlistedTarget = makeTarget({ axisV2Id: UNLISTED_ID, rangeUm: 3500, coefficient: 19000, origin: 'list' });
    const unlistedWitness = makeWitness({
      first: { axisV2Id: UNLISTED_ID, rangeUm: G60_KNOWN_ROW.rangeMax, coefficient: G60_KNOWN_ROW.coefficient },
    });
    expect(checkSwitchTarget(unlistedTarget, unlistedFacts, { witness: unlistedWitness })).toMatch(/known switch triple/);
    expect(checkSwitchTarget(unlistedTarget, unlistedFacts, { knownRows: [G60_KNOWN_ROW], witness: unlistedWitness })).toBeNull();
    const badKnownRow: KnownSwitchRow = { id: UNLISTED_ID, rangeMax: SWITCH_BOUNDS.rangeMin - 1, coefficient: 20000 };
    expect(checkSwitchTarget(unlistedTarget, unlistedFacts, {
      knownRows: [badKnownRow],
      witness: makeWitness({ first: { axisV2Id: UNLISTED_ID, rangeUm: badKnownRow.rangeMax, coefficient: badKnownRow.coefficient } }),
    })).toMatch(/known switch triple/);

    // Condition 3: id read now on witness cell differs from witness.first.axisV2Id
    const otherShared = SHARED_SWITCHES.find((r) => r.id !== SHARED_ROW.id)!;
    expect(checkSwitchTarget(target, facts, {
      witness: makeWitness({ first: { axisV2Id: otherShared.id, rangeUm: otherShared.rangeMax, coefficient: otherShared.coefficient } }),
    })).toMatch(/known switch triple/);

    // Condition 4: R or c read now on witness cell differs from witness.wrote (e.g. `got` vs `wrote` or off-by-1)
    expect(checkSwitchTarget(target, facts, {
      witness: makeWitness({ wrote: { rangeUm: CUSTOM_R + 1, coefficient: CUSTOM_C } }),
    })).toMatch(/known switch triple/);
    expect(checkSwitchTarget(target, facts, {
      witness: makeWitness({ wrote: { rangeUm: CUSTOM_R, coefficient: CUSTOM_C - 1 } }),
    })).toMatch(/known switch triple/);
    // Witness `wrote` differs from what the key holds now (e.g. board rounded to 19992 while wrote was 19999)
    const roundedFacts = makeFacts({
      perf: [
        ['1,0', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })],
        ['1,1', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: 19992 })],
      ],
    });
    expect(checkSwitchTarget(target, roundedFacts, { witness: goodWitness })).toMatch(/known switch triple/);

    // Integers only on every witness numeric field
    const nonIntWitnesses: SwitchWitness[] = [
      makeWitness({ row: 1.5 }),
      makeWitness({ col: 1.5 }),
      makeWitness({ row: -1 }),
      makeWitness({ col: 256 }),
      makeWitness({ first: { axisV2Id: SHARED_ROW.id + 0.5, rangeUm: SHARED_ROW.rangeMax, coefficient: SHARED_ROW.coefficient } }),
      makeWitness({ first: { axisV2Id: SHARED_ROW.id, rangeUm: SHARED_ROW.rangeMax + 0.5, coefficient: SHARED_ROW.coefficient } }),
      makeWitness({ first: { axisV2Id: SHARED_ROW.id, rangeUm: SHARED_ROW.rangeMax, coefficient: SHARED_ROW.coefficient + 0.5 } }),
      makeWitness({ wrote: { rangeUm: CUSTOM_R + 0.5, coefficient: CUSTOM_C } }),
      makeWitness({ wrote: { rangeUm: CUSTOM_R, coefficient: CUSTOM_C + 0.5 } }),
      makeWitness({ wrote: { rangeUm: Number.NaN, coefficient: CUSTOM_C } }),
      makeWitness({ wrote: { rangeUm: CUSTOM_R, coefficient: Number.POSITIVE_INFINITY } }),
    ];
    for (const w of nonIntWitnesses) {
      expect(checkSwitchTarget(target, facts, { witness: w }), JSON.stringify(w)).toMatch(/known switch triple/);
    }
    // Even if facts synthetically contain non-byte cell keys or float read values, integers-only still refuses
    const synthRowFacts = makeFacts({
      keyCells: ['1,0', '-1,1', '1,256', '1.5,1'],
      perf: [
        ['1,0', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })],
        ['-1,1', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })],
        ['1,256', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })],
        ['1.5,1', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })],
      ],
    });
    expect(checkSwitchTarget(target, synthRowFacts, { witness: makeWitness({ row: -1, col: 1 }) })).toMatch(/known switch triple/);
    expect(checkSwitchTarget(target, synthRowFacts, { witness: makeWitness({ row: 1, col: 256 }) })).toMatch(/known switch triple/);
    expect(checkSwitchTarget(target, synthRowFacts, { witness: makeWitness({ row: 1.5, col: 1 }) })).toMatch(/known switch triple/);

    const synthFloatFacts = makeFacts({
      perf: [
        ['1,0', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })],
        ['1,1', samplePerf({ axisRangeMax: 3456.5, axisCoefficient: 19999.5 })],
      ],
    });
    expect(checkSwitchTarget(target, synthFloatFacts, { witness: makeWitness({ wrote: { rangeUm: 3456.5, coefficient: 19999.5 } }) })).toMatch(/known switch triple/);
    const synthFloatRFacts = makeFacts({
      perf: [
        ['1,0', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })],
        ['1,1', samplePerf({ axisRangeMax: 3456.5, axisCoefficient: CUSTOM_C })],
      ],
    });
    expect(checkSwitchTarget(target, synthFloatRFacts, { witness: makeWitness({ wrote: { rangeUm: 3456.5, coefficient: CUSTOM_C } }) })).toMatch(/known switch triple/);
    const synthFloatCFacts = makeFacts({
      perf: [
        ['1,0', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C })],
        ['1,1', samplePerf({ axisRangeMax: CUSTOM_R, axisCoefficient: 19999.5 })],
      ],
    });
    expect(checkSwitchTarget(target, synthFloatCFacts, { witness: makeWitness({ wrote: { rangeUm: CUSTOM_R, coefficient: 19999.5 } }) })).toMatch(/known switch triple/);
  });

  it('D-1/D-2 transport: two keys both on 3456/19999 — first allowed, list with witness allowed (other cell or self), list without witness refused', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const key1: KeyPos = { row: 1, col: 1 };

    // Hydrate gmax, move BOTH keys to custom 3456/19999, then simulate a fresh connection/state where both read 3456/19999
    async function bothCustomBoard() {
      const h = await hydrateGeneric('gmax');
      const id = h.perfs[0].axisV2Id;
      const sharedOrig = { axisV2Id: id, rangeUm: h.perfs[0].axisRangeMax, coefficient: h.perfs[0].axisCoefficient };
      h.mock.grantGenericWrites(['perf']);
      h.mock.setGenericBeforeSend(() => {});
      // Move key0 and key1 to 3456/19999 while key1/key0 still holds the shared triple or via witness
      h.mock.armSwitchTarget(makeTarget({ row: 1, col: 0, axisV2Id: id, rangeUm: CUSTOM_R, coefficient: CUSTOM_C }));
      await h.mock.setPerformance(key0, { ...h.perfs[0], axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C });
      await h.mock.getPerformance(key0);
      h.mock.armSwitchTarget(makeTarget({ row: 1, col: 1, axisV2Id: id, rangeUm: CUSTOM_R, coefficient: CUSTOM_C }));
      await h.mock.setPerformance(key1, { ...h.perfs[1], axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C });
      const p1 = await h.mock.getPerformance(key1);
      const p0 = await h.mock.getPerformance(key0);
      expect(p0.axisRangeMax).toBe(CUSTOM_R);
      expect(p1.axisRangeMax).toBe(CUSTOM_R);
      h.mock.grantGenericWrites(['perf']);
      return { mock: h.mock, p0, p1, id, sharedOrig };
    }

    // 1. origin 'list' without witness -> refused (0 frames)
    const b1 = await bothCustomBoard();
    const sent1 = b1.mock.frameLog.length;
    expect(() => b1.mock.armSwitchTarget(makeTarget({ axisV2Id: b1.id, rangeUm: 3500, coefficient: 19000, origin: 'list' }))).toThrow(/known switch triple/);
    expect(b1.mock.frameLog.length).toBe(sent1);

    // 2. origin 'first' -> allowed without witness or knownRows
    const b2 = await bothCustomBoard();
    b2.mock.armSwitchTarget(
      makeTarget({ axisV2Id: b2.id, rangeUm: b2.sharedOrig.rangeUm, coefficient: b2.sharedOrig.coefficient, origin: 'first' }),
      { firsts: new Map([['1,0', b2.sharedOrig]]) },
    );
    const backFrame = encodePerformance(key0, { ...b2.p0, axisRangeMax: b2.sharedOrig.rangeUm, axisCoefficient: b2.sharedOrig.coefficient });
    await b2.mock.setPerformance(key0, { ...b2.p0, axisRangeMax: b2.sharedOrig.rangeUm, axisCoefficient: b2.sharedOrig.coefficient });
    await b2.mock.getPerformance(key0);
    b2.mock.ackReadBack(writeAddressOf(backFrame)!);
    await b2.mock.commit(SAVE_GROUP.PERFORMANCE);

    // 3. origin 'list' with another key as witness -> allowed
    const b3 = await bothCustomBoard();
    const wOther: SwitchWitness = { row: 1, col: 1, first: b3.sharedOrig, wrote: { rangeUm: CUSTOM_R, coefficient: CUSTOM_C } };
    b3.mock.armSwitchTarget(
      makeTarget({ axisV2Id: b3.id, rangeUm: 3500, coefficient: 19000, origin: 'list' }),
      { witness: wOther },
    );
    await b3.mock.setPerformance(key0, { ...b3.p0, axisRangeMax: 3500, axisCoefficient: 19000 });
    expect((await b3.mock.getPerformance(key0)).axisRangeMax).toBe(3500);

    // 4. origin 'list' with the target cell ITSELF as witness -> allowed
    const b4 = await bothCustomBoard();
    const wSelf: SwitchWitness = { row: 1, col: 0, first: b4.sharedOrig, wrote: { rangeUm: CUSTOM_R, coefficient: CUSTOM_C } };
    b4.mock.armSwitchTarget(
      makeTarget({ axisV2Id: b4.id, rangeUm: 3500, coefficient: 19000, origin: 'list' }),
      { witness: wSelf },
    );
    await b4.mock.setPerformance(key0, { ...b4.p0, axisRangeMax: 3500, axisCoefficient: 19000 });
    expect((await b4.mock.getPerformance(key0)).axisRangeMax).toBe(3500);
  });

  it('D-2: witness and knownRows mutated by caller after arming have no effect; witness is re-checked when the frame leaves', async () => {
    const key0: KeyPos = { row: 1, col: 0 };
    const key1: KeyPos = { row: 1, col: 1 };

    // 1. Caller mutates knownRows after arming origin 'list' on g60 -> frame still sends cleanly
    const hKnown = await hydrateGeneric('g60');
    hKnown.mock.grantGenericWrites(['perf']);
    hKnown.mock.setGenericBeforeSend(() => {});
    const rowCopy = { ...G60_KNOWN_ROW };
    const knownRows = [rowCopy];
    hKnown.mock.armSwitchTarget(
      makeTarget({ axisV2Id: UNLISTED_ID, rangeUm: 3500, coefficient: 19000, origin: 'list' }),
      { knownRows },
    );
    rowCopy.id = 0;
    knownRows.length = 0;
    await hKnown.mock.setPerformance(key0, { ...hKnown.perfs[0], axisRangeMax: 3500, axisCoefficient: 19000 });
    expect(hKnown.mock.switchArmed).toBe(false);

    // 2. Caller mutates witness in place after arming -> frame still sends cleanly
    const hMut = await hydrateGeneric('gmax');
    const id = hMut.perfs[0].axisV2Id;
    const orig = { axisV2Id: id, rangeUm: hMut.perfs[0].axisRangeMax, coefficient: hMut.perfs[0].axisCoefficient };
    hMut.mock.grantGenericWrites(['perf']);
    hMut.mock.setGenericBeforeSend(() => {});
    hMut.mock.armSwitchTarget(makeTarget({ row: 1, col: 0, axisV2Id: id, rangeUm: CUSTOM_R, coefficient: CUSTOM_C }));
    await hMut.mock.setPerformance(key0, { ...hMut.perfs[0], axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C });
    await hMut.mock.getPerformance(key0);
    hMut.mock.armSwitchTarget(makeTarget({ row: 1, col: 1, axisV2Id: id, rangeUm: CUSTOM_R, coefficient: CUSTOM_C }));
    await hMut.mock.setPerformance(key1, { ...hMut.perfs[1], axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C });
    const p0 = await hMut.mock.getPerformance(key0);
    await hMut.mock.getPerformance(key1);

    const witness = {
      row: 1,
      col: 1,
      first: { ...orig },
      wrote: { rangeUm: CUSTOM_R, coefficient: CUSTOM_C },
    };
    hMut.mock.armSwitchTarget(
      makeTarget({ row: 1, col: 0, axisV2Id: id, rangeUm: 3500, coefficient: 19000, origin: 'list' }),
      { witness },
    );
    // Mutate every field of witness in place after arming
    witness.row = 9;
    witness.col = 9;
    witness.first.axisV2Id = 0;
    witness.first.rangeUm = 0;
    witness.first.coefficient = 0;
    witness.wrote.rangeUm = 0;
    witness.wrote.coefficient = 0;
    await hMut.mock.setPerformance(key0, { ...p0, axisRangeMax: 3500, axisCoefficient: 19000 });
    expect(hMut.mock.switchArmed).toBe(false);

    // 3. Witness cell changes on re-read AFTER arming -> frame send is refused with 0 frames
    const hDrift = await hydrateGeneric('gmax');
    const dId = hDrift.perfs[0].axisV2Id;
    const dOrig = { axisV2Id: dId, rangeUm: hDrift.perfs[0].axisRangeMax, coefficient: hDrift.perfs[0].axisCoefficient };
    hDrift.mock.grantGenericWrites(['perf']);
    hDrift.mock.setGenericBeforeSend(() => {});
    hDrift.mock.armSwitchTarget(makeTarget({ row: 1, col: 0, axisV2Id: dId, rangeUm: CUSTOM_R, coefficient: CUSTOM_C }));
    await hDrift.mock.setPerformance(key0, { ...hDrift.perfs[0], axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C });
    await hDrift.mock.getPerformance(key0);
    hDrift.mock.armSwitchTarget(makeTarget({ row: 1, col: 1, axisV2Id: dId, rangeUm: CUSTOM_R, coefficient: CUSTOM_C }));
    await hDrift.mock.setPerformance(key1, { ...hDrift.perfs[1], axisRangeMax: CUSTOM_R, axisCoefficient: CUSTOM_C });
    const dp0 = await hDrift.mock.getPerformance(key0);
    const dp1 = await hDrift.mock.getPerformance(key1);

    hDrift.mock.armSwitchTarget(
      makeTarget({ row: 1, col: 0, axisV2Id: dId, rangeUm: 3500, coefficient: 19000, origin: 'list' }),
      { witness: { row: 1, col: 1, first: dOrig, wrote: { rangeUm: CUSTOM_R, coefficient: CUSTOM_C } } },
    );
    // Witness cell (1,1) now reports a different coefficient on re-read
    hDrift.mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 1
      ? [0x04, 0x01, ...encodePerformance(key1, { ...dp1, axisCoefficient: 19992 }).slice(2)] : undefined));
    await hDrift.mock.getPerformance(key1);
    expect(hDrift.mock.switchArmed).toBe(true);
    await expectRefusedNoSend(
      hDrift.mock,
      encodePerformance(key0, { ...dp0, axisRangeMax: 3500, axisCoefficient: 19000 }),
      'witness drifted after arming',
      /known switch triple/,
    );
  });
});
