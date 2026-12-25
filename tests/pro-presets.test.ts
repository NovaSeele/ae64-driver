// EVD Part B — Pro player Rapid Trigger presets: data parity, 0.7.0 regression, pure planner, dialog UX, AE64 Max & generic writes, undo, view mode.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, MockTransport, PHYSICAL_KEYS, TransportTimeoutError } from '../src/protocol';
import type { Performance, PerfMode, PhysicalKey } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { PRO_GAMES, PRO_PRESETS, isLayer0Ready, planProPreset } from '../src/data/proPresets';
import type { ProPreset, ProPresetId } from '../src/data/proPresets';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { useMkbwStore } from '../src/stores/mkbw';
import { perfMinMm, pickEdit, usePerformanceStore } from '../src/stores/performance';
import type { PerfEdit } from '../src/stores/performance';
import { useSelectionStore } from '../src/stores/selection';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t, vi as viDict } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import ProPresetsDialog from '../src/components/performance/ProPresetsDialog.vue';
import { mountPerformance } from './mountPerformance';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';
import { fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30000 });

interface RawFixtureRule {
  act: number;
  rt?: number;
  rel?: number;
  cont?: true;
}

interface RawFixturePreset {
  id: string;
  player: string;
  game: string;
  source: { kind: string; date: string; code?: string };
  snap?: true;
  groups: (RawFixtureRule & { codes: number[] })[];
  rest: RawFixtureRule;
}

interface RawFixture {
  presets: RawFixturePreset[];
}

interface RecordedPlan070 {
  capped: number;
  noMode2: boolean;
  edits: { edit: Partial<PerfEdit>; ids: number[] }[];
}

type Plan070Fixture = Record<string, Record<string, RecordedPlan070>>;

const RAW_FIXTURE = JSON.parse(readFileSync(resolve('tests/fixtures/pro-presets.json'), 'utf8')) as RawFixture;
const PLAN_070 = JSON.parse(readFileSync(resolve('tests/fixtures/pro-presets-plan-0.7.0.json'), 'utf8')) as Plan070Fixture;

const LIVE_070_IDS = ['donk', 'kyousuke', 'twistzz', 'yekindar', 'tenz', 'hyunmin'] as const;
const FULL_PATH_SAMPLE: readonly ProPresetId[] = [
  'donk',
  'styko',    // no groups
  'tn1r',     // split RT
  'neon',     // mixed cont
  'faide',    // no RT
  'feyerist', // nine groups
  'twistzz',  // capped
  'hyunmin',  // top deadzone
];

const ALL = PHYSICAL_KEYS.map((k) => k.id);
const keyByName = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!;
const presetById = (id: ProPresetId): ProPreset => PRO_PRESETS.find((p) => p.id === id)!;
const rawPresetById = (id: ProPresetId): RawFixturePreset => RAW_FIXTURE.presets.find((p) => p.id === id)!;

function makeRec(over: Partial<Performance> = {}): Performance {
  return {
    mode: 1,
    normalPress: 2.0,
    normalRelease: 2.0,
    rtFirstTouch: 1.0,
    rtPress: 0.8,
    rtRelease: 0.3,
    pressDeadStroke: 0.1,
    releaseDeadStroke: 0.1,
    axis: 0,
    calibrate: 1,
    axisV2Id: 12432,
    axisRangeMax: 3500,
    axisCoefficient: 20500,
    ...over,
  };
}

/** Independent expectation computed directly from the JSON fixture (never calls planProPreset). */
function expectedPlanFromFixture(
  raw: RawFixturePreset,
  input: {
    keys: readonly PhysicalKey[];
    layer0: readonly number[];
    values: Readonly<Record<number, Performance>>;
    minMm: number;
    hasMode2: boolean;
  },
) {
  const { keys, layer0, values, minMm, hasMode2 } = input;
  const minUm = Math.round(minMm * 1000);
  const noMode2 = !hasMode2 && [...raw.groups, raw.rest].some((r) => r.rt !== undefined && !r.cont);
  const edits: Record<number, Partial<PerfEdit>> = {};
  const ids: number[] = [];
  let capped = 0;

  for (const k of keys) {
    const cur = values[k.id];
    if (!cur || (cur.mode !== 0 && cur.mode !== 1 && cur.mode !== 2)) continue;

    const code = layer0[k.id] ?? 0;
    const rule: RawFixtureRule = raw.groups.find((g) => g.codes.includes(code)) ?? raw.rest;

    const travelUm = cur.axisRangeMax > 0 ? cur.axisRangeMax : 3310;
    const bottomDzUm = Math.round(cur.releaseDeadStroke * 1000);
    const capUm = Math.floor((travelUm - bottomDzUm - 300) / 100) * 100;
    const wantedUm = Math.round(rule.act * 1000);
    const actUm = Math.max(minUm, Math.min(wantedUm, capUm));
    if (actUm < wantedUm) capped++;
    const act = actUm / 1000;

    const mode: PerfMode = rule.rt === undefined
      ? 0
      : rule.cont
        ? 1
        : hasMode2 || cur.mode === 2
          ? 2
          : 1;

    const edit: Partial<PerfEdit> = {
      mode,
      normalPress: act,
      rtFirstTouch: act,
    };
    if (rule.rt !== undefined) {
      edit.rtPress = Math.max(minUm, Math.round(rule.rt * 1000)) / 1000;
      edit.rtRelease = Math.max(minUm, Math.round((rule.rel ?? rule.rt) * 1000)) / 1000;
    }
    if (Math.round(cur.pressDeadStroke * 1000) > actUm) edit.pressDeadStroke = act;

    edits[k.id] = edit;
    ids.push(k.id);
  }

  return { edits, ids, editable: ids.length, capped, noMode2 };
}

function expandRecordedPlan(rec: RecordedPlan070): Record<number, Partial<PerfEdit>> {
  const out: Record<number, Partial<PerfEdit>> = {};
  for (const group of rec.edits) {
    for (const id of group.ids) {
      expect(id in out).toBe(false);
      out[id] = group.edit;
    }
  }
  return out;
}

let w: VueWrapper | null = null;

async function setupMax(tweak?: (perf: ReturnType<typeof usePerformanceStore>, device: ReturnType<typeof useDeviceStore>) => void) {
  const device = useDeviceStore();
  await device.connectDemo('max');
  const perf = usePerformanceStore();
  await perf.load();
  tweak?.(perf, device);
  useSelectionStore().selectMany([]);
  ({ w } = await mountPerformance('travel', {}, { stubs: { KeyboardView: true } }));
  await flushPromises();
  return { device, perf, history: useHistoryStore(), sync: useSyncStore() };
}

async function setupGeneric(
  mockName: 'g75' | 'g12' | 'g60',
  autoWrites = true,
  mockOpts: { quirks?: { noEchoOn?: string } } = {},
) {
  fakeProfilePollInterval();
  const device = useDeviceStore();
  await device.connectGenericMock(mockName, { latencyMs: 0, ...mockOpts });
  if (autoWrites) {
    installLocks();
    await waitForAutoWrites(useMkbwStore());
  }
  const perf = usePerformanceStore();
  await perf.load();
  useSelectionStore().selectMany([]);
  ({ w } = await mountPerformance('travel', {}, { stubs: { KeyboardView: true } }));
  await flushPromises();
  return { device, perf, history: useHistoryStore(), sync: useSyncStore() };
}

const openBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="pro-presets-open"]')!;
const applyBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="pro-apply"]')!;
const gameChip = (game: string) => document.body.querySelector<HTMLButtonElement>(`button[data-game="${game}"]`)!;
const playerRadio = (id: string) => document.body.querySelector<HTMLButtonElement>(`[role="radio"][data-player="${id}"]`)!;

async function selectPlayer(id: ProPresetId) {
  const preset = presetById(id);
  gameChip(preset.game).click();
  await flushPromises();
  playerRadio(id).click();
  await flushPromises();
}

async function openDialogAndSelect(id: ProPresetId) {
  openBtn().click();
  await flushPromises();
  await selectPlayer(id);
}

function assertReadBackMatchesPlan(
  actual: Performance,
  before: Performance,
  edit: Partial<Performance>,
  generic: boolean,
  stepUm = 1,
) {
  const snap = (mm: number, minUm: number, maxUm: number): number => {
    const gridUm = Math.round((mm * 1000) / stepUm) * stepUm;
    return Math.min(maxUm, Math.max(minUm, gridUm)) / 1000;
  };
  const loUm = Math.ceil(Math.max(stepUm, 100) / stepUm) * stepUm;
  const actHiUm = Math.floor(Math.min(before.axisRangeMax, 4000) / stepUm) * stepUm;
  const rtHiUm = Math.floor(Math.min(2000, before.axisRangeMax) / stepUm) * stepUm;
  const deadHiUm = Math.floor(Math.min(1000, before.axisRangeMax) / stepUm) * stepUm;

  const expectedMode = edit.mode ?? before.mode;
  const expectedNormalPress = edit.normalPress !== undefined
    ? (generic ? snap(edit.normalPress, loUm, actHiUm) : edit.normalPress)
    : before.normalPress;
  const expectedNormalRelease = generic
    ? (Math.round(before.normalRelease * 1000) === Math.round(before.normalPress * 1000)
      ? expectedNormalPress
      : Math.round(before.normalRelease * 1000) <= Math.round(expectedNormalPress * 1000)
        ? before.normalRelease
        : expectedNormalPress)
    : expectedNormalPress;
  const expectedRtFirst = edit.rtFirstTouch !== undefined
    ? (generic ? snap(edit.rtFirstTouch, loUm, actHiUm) : edit.rtFirstTouch)
    : before.rtFirstTouch;
  const expectedRtPress = edit.rtPress !== undefined
    ? (generic ? snap(edit.rtPress, loUm, rtHiUm) : edit.rtPress)
    : before.rtPress;
  const expectedRtRelease = edit.rtRelease !== undefined
    ? (generic ? snap(edit.rtRelease, loUm, rtHiUm) : edit.rtRelease)
    : before.rtRelease;
  const expectedTopDz = edit.pressDeadStroke !== undefined
    ? (generic ? snap(edit.pressDeadStroke, 0, deadHiUm) : edit.pressDeadStroke)
    : before.pressDeadStroke;
  const expectedBottomDz = edit.releaseDeadStroke !== undefined
    ? (generic ? snap(edit.releaseDeadStroke, 0, deadHiUm) : edit.releaseDeadStroke)
    : before.releaseDeadStroke;

  expect(actual.mode).toBe(expectedMode);
  expect(actual.normalPress).toBeCloseTo(expectedNormalPress, 3);
  expect(actual.normalRelease).toBeCloseTo(expectedNormalRelease, 3);
  expect(actual.rtFirstTouch).toBeCloseTo(expectedRtFirst, 3);
  expect(actual.rtPress).toBeCloseTo(expectedRtPress, 3);
  expect(actual.rtRelease).toBeCloseTo(expectedRtRelease, 3);
  expect(actual.pressDeadStroke).toBeCloseTo(expectedTopDz, 3);
  expect(actual.releaseDeadStroke).toBeCloseTo(expectedBottomDz, 3);
  // Sensor & switch fields are never altered.
  expect(actual.axis).toBe(before.axis);
  expect(actual.calibrate).toBe(before.calibrate);
  expect(actual.axisV2Id).toBe(before.axisV2Id);
  expect(actual.axisRangeMax).toBe(before.axisRangeMax);
  expect(actual.axisCoefficient).toBe(before.axisCoefficient);
}

beforeEach(() => { fastShortTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  setActivePinia(createPinia());
  useToast().items.value = [];
});

afterEach(async () => {
  await useSyncStore().flush().catch(() => undefined);
  await flushPromises();
  w?.unmount();
  w = null;
  await useDeviceStore().disconnect({ flush: false }).catch(() => undefined);
  document.body.innerHTML = '';
  removeLocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLocale('vi');
  localStorage.clear();
  sessionStorage.clear();
  useToast().items.value = [];
});

// ----------------------------------------------------------------- B.1 Fixture parity & B.5 i18n

describe('B.1 data matches tests/fixtures/pro-presets.json', () => {
  it('PRO_PRESETS strictly equals the JSON fixture both ways and holds every invariant', () => {
    expect(PRO_PRESETS).toHaveLength(47);
    expect(RAW_FIXTURE.presets).toHaveLength(47);
    expect(PRO_PRESETS).toStrictEqual(RAW_FIXTURE.presets);
    expect(RAW_FIXTURE.presets).toStrictEqual(PRO_PRESETS);

    expect(new Set(PRO_PRESETS.map((p) => p.id)).size).toBe(47);

    expect(PRO_GAMES).toEqual([
      'CS2', 'Valorant', 'Rainbow Six', 'Overwatch', 'osu!', 'PUBG',
      'Fortnite', 'Apex Legends', 'Marvel Rivals', 'Geometry Dash', 'Rust',
    ]);
    expect(PRO_GAMES.map((g) => PRO_PRESETS.filter((p) => p.game === g).length)).toEqual([
      10, 19, 3, 3, 5, 2, 1, 1, 1, 1, 1,
    ]);

    for (const p of PRO_PRESETS) {
      expect(PRO_GAMES).toContain(p.game);

      const seenCodes = new Set<number>();
      for (const g of p.groups) {
        expect(g.codes.length).toBeGreaterThan(0);
        for (const code of g.codes) {
          expect(seenCodes.has(code)).toBe(false);
          seenCodes.add(code);
        }
      }

      for (const rule of [...p.groups, p.rest]) {
        expect(rule.act).toBeGreaterThanOrEqual(0.05);
        expect(rule.act).toBeLessThanOrEqual(4);
        if (rule.rt === undefined) {
          expect(rule.rel).toBeUndefined();
          expect(rule.cont).toBeUndefined();
        } else {
          expect(rule.rt).toBeGreaterThanOrEqual(0.1);
          expect(rule.rt).toBeLessThanOrEqual(2);
          if (rule.rel !== undefined) {
            expect(rule.rel).toBeGreaterThanOrEqual(0.1);
            expect(rule.rel).toBeLessThanOrEqual(2);
          }
        }
      }
    }
  });

  it('registers exact vi and en texts from B.5 including single-char ellipsis and English plurals', () => {
    expect(viDict['pro.button']).toBe('Theo tuyển thủ…');
    expect(enDict['pro.button']).toBe('From pro players…');
    expect(enDict['pro.button']).not.toContain('...');

    setLocale('en');
    expect(t('pro.keysCapped', { n: 1 })).toBe('1 key has a shorter travel, so the actuation point is lowered to fit.');
    expect(t('pro.keysCapped', { n: 4 })).toBe('4 keys have a shorter travel, so the actuation point is lowered to fit.');

    setLocale('vi');
    expect(t('pro.keysCapped', { n: 1 })).toBe('1 phím có hành trình ngắn hơn, nên điểm nhận được giảm cho vừa.');
  });
});

// ----------------------------------------------------------------- 0.7.0 regression parity

describe('0.7.0 regression: the six live presets plan identically to release 0.7.0', () => {
  it.each(['max', 'g75', 'g12'] as const)('%s (read and mixed) matches tests/fixtures/pro-presets-plan-0.7.0.json', async (board) => {
    const device = useDeviceStore();
    if (board === 'max') {
      await device.connectDemo('max');
    } else {
      fakeProfilePollInterval();
      await device.connectGenericMock(board, { latencyMs: 0 });
    }
    const perf = usePerformanceStore();
    await perf.load();
    const minMm = perfMinMm(device.rtPrecision, board !== 'max');

    const readValues = Object.fromEntries(device.keys.map((k) => [k.id, { ...perf.values[k.id] }]));
    const mixedValues = Object.fromEntries(device.keys.map((k) => {
      const p = readValues[k.id];
      return [k.id, {
        ...p,
        mode: [0, 1, 2, 7][k.id % 4] as PerfMode,
        pressDeadStroke: k.id % 3 ? 0.1 : 0.25,
        releaseDeadStroke: k.id % 5 ? 0.1 : 0.3,
      }];
    }));

    for (const [kind, values] of [['read', readValues], ['mixed', mixedValues]] as const) {
      const bucket = PLAN_070[`${board}/${kind}`];
      expect(Object.keys(bucket).sort()).toEqual([...LIVE_070_IDS].sort());

      for (const id of LIVE_070_IDS) {
        const recorded = bucket[id];
        const expectedEdits = expandRecordedPlan(recorded);
        const plan = planProPreset(presetById(id), {
          keys: device.keys,
          layer0: device.layer0,
          values,
          minMm,
          version: device.version,
        });

        expect(plan.capped).toBe(recorded.capped);
        expect(plan.noMode2).toBe(recorded.noMode2);
        expect(plan.edits).toStrictEqual(expectedEdits);
        expect(plan.editable).toBe(Object.keys(expectedEdits).length);
        expect(plan.ids).toEqual(device.keys.map((k) => k.id).filter((kId) => kId in expectedEdits));
      }
    }
  });
});

// ----------------------------------------------------------------- B.3 / B.4 / B.6 Pure planner cases & modes

describe('B.6 pure planner edge cases', () => {
  const keys3: PhysicalKey[] = [
    { ...keyByName('W'), id: 0 },
    { ...keyByName('E'), id: 1 },
    { ...keyByName('Space'), id: 2 },
  ];
  const v13 = { main: 1, sub: 3, hardware: 0, software: 0 };
  const v12 = { main: 1, sub: 2, hardware: 0, software: 0 };

  it('a remapped W follows layer0 (never position), and two keys sending W both get the W rule', () => {
    const donk = presetById('donk');
    const values = { 0: makeRec(), 1: makeRec(), 2: makeRec() };
    // Physical W (id 0) sends E (0x08); physical E (id 1) and Space (id 2) both send W (0x1A).
    const plan = planProPreset(donk, {
      keys: keys3,
      layer0: [0x08, 0x1a, 0x1a],
      values,
      minMm: perfMinMm(0.001, false),
      version: v13,
    });
    // Physical W gets rest (Standard 1.5, no rt).
    expect(plan.edits[0]).toEqual({ mode: 0, normalPress: 1.5, rtFirstTouch: 1.5 });
    // Both keys sending 0x1A get W's RT rule.
    expect(plan.edits[1]).toEqual({ mode: 2, normalPress: 1.5, rtFirstTouch: 1.5, rtPress: 0.4, rtRelease: 0.4 });
    expect(plan.edits[2]).toEqual({ mode: 2, normalPress: 1.5, rtFirstTouch: 1.5, rtPress: 0.4, rtRelease: 0.4 });
  });

  it('a missing key from a group is skipped cleanly without error', () => {
    const twistzz = presetById('twistzz');
    // None of Twistzz's group 2 (G, LShift, LWin, Space) or group 3 (Esc, `, ...) exist here.
    const values = { 0: makeRec(), 1: makeRec() };
    const plan = planProPreset(twistzz, {
      keys: keys3.slice(0, 2),
      layer0: [0x1a, 0x08], // W and E only
      values,
      minMm: perfMinMm(0.001, false),
      version: v13,
    });
    expect(plan.editable).toBe(2);
    expect(plan.capped).toBe(0);
    expect(plan.edits[0]).toEqual({ mode: 2, normalPress: 1.1, rtFirstTouch: 1.1, rtPress: 0.3, rtRelease: 0.3 });
    expect(plan.edits[1]).toEqual({ mode: 0, normalPress: 1.3, rtFirstTouch: 1.3 });
  });

  it('a 3.3 mm key with 3.2 mm actuation is capped in integer µm (2.9 with 0.1 bottom dz, 3.0 with 0.0) and never below min', () => {
    const twistzz = presetById('twistzz');
    const values = {
      0: makeRec({ axisRangeMax: 3300, releaseDeadStroke: 0.1 }), // Space (wanted 3.2) -> cap 2.9
      1: makeRec({ axisRangeMax: 3300, releaseDeadStroke: 0.0 }), // LShift (wanted 3.2) -> cap 3.0
      2: makeRec({ axisRangeMax: 3500, releaseDeadStroke: 0.1 }), // LWin (wanted 3.2) -> cap 3.1
    };
    const plan = planProPreset(twistzz, {
      keys: keys3,
      layer0: [0x2c, 0xe1, 0xe3],
      values,
      minMm: perfMinMm(0.001, false),
      version: v13,
    });
    expect(plan.edits[0].normalPress).toBe(2.9);
    expect(plan.edits[0].rtFirstTouch).toBe(2.9);
    expect(plan.edits[1].normalPress).toBe(3.0);
    expect(plan.edits[2].normalPress).toBe(3.1);
    expect(plan.capped).toBe(3);

    // A travel between two 0.1 mm steps rounds down: 3.35 leaves 3.05, so 3.0 and never 3.1.
    const between = planProPreset(twistzz, {
      keys: [keys3[0]],
      layer0: [0x2c],
      values: { 0: makeRec({ axisRangeMax: 3350, releaseDeadStroke: 0 }) },
      minMm: perfMinMm(0.001, false),
      version: v13,
    });
    expect(between.edits[0].normalPress).toBe(3.0);
    expect(between.capped).toBe(1);

    // Extreme short travel: cap would fall below minMm (0.1 on generic), must clamp up to minMm.
    const tiny = planProPreset(twistzz, {
      keys: [keys3[0]],
      layer0: [0x2c],
      values: { 0: makeRec({ axisRangeMax: 400, releaseDeadStroke: 0.2 }) },
      minMm: perfMinMm(0.01, true),
      version: v13,
    });
    expect(tiny.edits[0].normalPress).toBe(0.1);
    expect(tiny.capped).toBe(1);
  });

  it('layer 0 counts as read only when every key has a code that was read, and not all of them are 0', () => {
    const none = new Set<number>();
    expect(isLayer0Ready(keys3, [0x2c, 0, 0xe3], none)).toBe(true);
    expect(isLayer0Ready(keys3, [0x2c, 0xe1], none)).toBe(false);
    expect(isLayer0Ready(keys3, [], none)).toBe(false);
    expect(isLayer0Ready(keys3, [0, 0, 0], none)).toBe(false);
    expect(isLayer0Ready(keys3, [0x2c, 0, 0xe3], new Set([1]))).toBe(false);
    expect(isLayer0Ready([], [], none)).toBe(false);
  });

  it('a top deadzone of 0.2 mm with 0.1 mm actuation becomes 0.1 mm; deeper actuations keep 0.2 mm', () => {
    const hyunmin = presetById('hyunmin');
    const values = {
      0: makeRec({ pressDeadStroke: 0.2, releaseDeadStroke: 0.15 }), // W -> act 0.1 -> top dz lowered to 0.1
      1: makeRec({ pressDeadStroke: 0.2, releaseDeadStroke: 0.15 }), // E (rest) -> act 1.5 -> top dz stays
      2: makeRec({ pressDeadStroke: 0.1, releaseDeadStroke: 0.15 }), // A -> act 0.1 -> top dz equal, untouched
    };
    const plan = planProPreset(hyunmin, {
      keys: keys3,
      layer0: [0x1a, 0x08, 0x04],
      values,
      minMm: perfMinMm(0.001, false),
      version: v13,
    });
    expect(plan.edits[0].pressDeadStroke).toBe(0.1);
    expect(plan.edits[0].releaseDeadStroke).toBeUndefined();
    expect(plan.edits[1].pressDeadStroke).toBeUndefined();
    expect(plan.edits[2].pressDeadStroke).toBeUndefined();
  });

  it('firmware without mode 2 uses mode 1 for non-continuous RT unless the key is already in mode 2, and sets noMode2 only for non-continuous presets', () => {
    const donk = presetById('donk');
    const tenz = presetById('tenz');
    const values = {
      0: makeRec({ mode: 0 }), // W: not in mode 2 -> becomes 1 on v1.2
      1: makeRec({ mode: 2 }), // A: already in mode 2 -> stays 2 on v1.2
      2: makeRec({ mode: 1 }), // E: rest (Standard) -> becomes 0
    };
    const donkPlan = planProPreset(donk, {
      keys: keys3,
      layer0: [0x1a, 0x04, 0x08],
      values,
      minMm: perfMinMm(0.01, false),
      version: v12,
    });
    expect(donkPlan.noMode2).toBe(true);
    expect(donkPlan.edits[0].mode).toBe(1);
    expect(donkPlan.edits[1].mode).toBe(2);
    expect(donkPlan.edits[2].mode).toBe(0);

    // TenZ is continuous -> noMode2 is false even on v1.2, and all keys get mode 1.
    const tenzPlan = planProPreset(tenz, {
      keys: keys3,
      layer0: [0x1a, 0x04, 0x08],
      values,
      minMm: perfMinMm(0.01, false),
      version: v12,
    });
    expect(tenzPlan.noMode2).toBe(false);
    expect(tenzPlan.edits[0].mode).toBe(1);
    expect(tenzPlan.edits[1].mode).toBe(1);
    expect(tenzPlan.edits[2].mode).toBe(1);
  });

  it('Neon and Sato mix modes 1 and 2 in one plan on firmware 1.3; an already-mode-2 key under cont becomes 1', () => {
    const named: [string, number][] = [
      ['W', 0x1a], ['A', 0x04], ['S', 0x16], ['D', 0x07],
      ['1', 0x1e], ['2', 0x1f], ['3', 0x20], ['C', 0x06],
      ['E', 0x08], ['Caps', 0x39], ['Ctrl', 0xe0], ['Space', 0x2c],
    ];
    const keys: PhysicalKey[] = named.map(([name], id) => ({ ...keyByName(name), id }));
    const layer0 = named.map(([, code]) => code);
    const idOf = (name: string) => named.findIndex(([n]) => n === name);

    const startMode0 = Object.fromEntries(keys.map((k) => [k.id, makeRec({ mode: 0 })]));
    const neon13 = planProPreset(presetById('neon'), {
      keys, layer0, values: startMode0, minMm: perfMinMm(0.001, false), version: v13,
    });
    expect(neon13.noMode2).toBe(false);
    // Neon: WASD/C/3 are cont (mode 1), 1/2/LCtrl are non-cont RT (mode 2), E/Caps/Space are Standard (mode 0).
    for (const k of ['W', 'A', 'S', 'D', 'C', '3']) expect(neon13.edits[idOf(k)].mode).toBe(1);
    for (const k of ['1', '2', 'Ctrl']) expect(neon13.edits[idOf(k)].mode).toBe(2);
    for (const k of ['E', 'Caps', 'Space']) expect(neon13.edits[idOf(k)].mode).toBe(0);

    const sato13 = planProPreset(presetById('sato'), {
      keys, layer0, values: startMode0, minMm: perfMinMm(0.001, false), version: v13,
    });
    expect(sato13.noMode2).toBe(false);
    // Sato: WASD are non-cont RT (mode 2), LCtrl and rest (E, Space) are cont (mode 1).
    for (const k of ['W', 'A', 'S', 'D']) expect(sato13.edits[idOf(k)].mode).toBe(2);
    for (const k of ['Ctrl', 'E', 'Space']) expect(sato13.edits[idOf(k)].mode).toBe(1);

    // An already-mode-2 key under a cont rule becomes mode 1 on both firmware 1.3 and 1.2.
    const startMode2 = Object.fromEntries(keys.map((k) => [k.id, makeRec({ mode: 2 })]));
    for (const ver of [v13, v12]) {
      const neonFrom2 = planProPreset(presetById('neon'), {
        keys, layer0, values: startMode2, minMm: perfMinMm(0.01, false), version: ver,
      });
      for (const k of ['W', 'A', 'S', 'D', 'C', '3']) expect(neonFrom2.edits[idOf(k)].mode).toBe(1);
      for (const k of ['1', '2', 'Ctrl']) expect(neonFrom2.edits[idOf(k)].mode).toBe(2);

      const satoFrom2 = planProPreset(presetById('sato'), {
        keys, layer0, values: startMode2, minMm: perfMinMm(0.01, false), version: ver,
      });
      for (const k of ['Ctrl', 'E', 'Space']) expect(satoFrom2.edits[idOf(k)].mode).toBe(1);
      for (const k of ['W', 'A', 'S', 'D']) expect(satoFrom2.edits[idOf(k)].mode).toBe(2);
    }
  });

  it('on g12 (protocol 1.2), noMode2 is true for Neon, Sato, donk, STYKO and false for f0rsakeN, TenZ, faide', async () => {
    fakeProfilePollInterval();
    const device = useDeviceStore();
    await device.connectGenericMock('g12', { latencyMs: 0 });
    const perf = usePerformanceStore();
    await perf.load();
    const input = {
      keys: device.keys,
      layer0: device.layer0,
      values: perf.values,
      minMm: perfMinMm(device.rtPrecision, true),
      version: device.version,
    };

    expect(planProPreset(presetById('neon'), input).noMode2).toBe(true);
    expect(planProPreset(presetById('sato'), input).noMode2).toBe(true);
    expect(planProPreset(presetById('donk'), input).noMode2).toBe(true);
    expect(planProPreset(presetById('styko'), input).noMode2).toBe(true); // no groups; non-continuous RT in rest only
    expect(planProPreset(presetById('f0rsaken'), input).noMode2).toBe(false);
    expect(planProPreset(presetById('tenz'), input).noMode2).toBe(false);
    expect(planProPreset(presetById('faide'), input).noMode2).toBe(false);
  });

  it('clamps rtPress and rtRelease independently up to minMm', () => {
    const base = presetById('donk');
    const run = (rest: ProPreset['rest']) => planProPreset(
      { ...base, groups: [], rest },
      { keys: [keys3[0]], layer0: [0x1a], values: { 0: makeRec() }, minMm: 0.2, version: v13 },
    ).edits[0];

    expect(run({ act: 1, rt: 0.1, rel: 0.3 })).toMatchObject({ rtPress: 0.2, rtRelease: 0.3 });
    expect(run({ act: 1, rt: 0.3, rel: 0.1 })).toMatchObject({ rtPress: 0.3, rtRelease: 0.2 });
    expect(run({ act: 1, rt: 0.1 })).toMatchObject({ rtPress: 0.2, rtRelease: 0.2 });
  });

  it('skips keys with an unknown firmware mode and leaves Standard keys RT distances untouched', () => {
    const donk = presetById('donk');
    const values = {
      0: makeRec({ mode: 7 as PerfMode }), // unknown mode -> skipped
      1: makeRec({ mode: 1, rtPress: 0.77, rtRelease: 0.66 }), // E (rest) -> Standard, rt untouched
    };
    const plan = planProPreset(donk, {
      keys: keys3.slice(0, 2),
      layer0: [0x1a, 0x08],
      values,
      minMm: perfMinMm(0.001, false),
      version: v13,
    });
    expect(plan.ids).toEqual([1]);
    expect(plan.editable).toBe(1);
    expect(plan.edits[0]).toBeUndefined();
    expect(plan.edits[1]).toEqual({ mode: 0, normalPress: 1.5, rtFirstTouch: 1.5 });
    expect('rtPress' in plan.edits[1]).toBe(false);
    expect('rtRelease' in plan.edits[1]).toBe(false);
  });
});

// ----------------------------------------------------------------- All 47 planner parity against JSON fixture

describe('all 47 presets: planner matches independent JSON expectation on AE64 Max and g75', () => {
  it.each(['max', 'g75'] as const)('%s: all 47 presets match independent expectation computed from pro-presets.json', async (board) => {
    const device = useDeviceStore();
    if (board === 'max') {
      await device.connectDemo('max');
    } else {
      fakeProfilePollInterval();
      await device.connectGenericMock('g75', { latencyMs: 0 });
    }
    const perf = usePerformanceStore();
    await perf.load();
    const values = Object.fromEntries(device.keys.map((k) => [k.id, { ...perf.values[k.id] }]));
    const minMm = perfMinMm(device.rtPrecision, board !== 'max');
    const hasMode2 = (device.version?.main ?? 0) > 1
      || ((device.version?.main ?? 0) === 1 && (device.version?.sub ?? 0) >= 3);

    expect(PRO_PRESETS).toHaveLength(47);
    for (let i = 0; i < PRO_PRESETS.length; i++) {
      const actual = planProPreset(PRO_PRESETS[i], {
        keys: device.keys,
        layer0: device.layer0,
        values,
        minMm,
        version: device.version,
      });
      const expected = expectedPlanFromFixture(RAW_FIXTURE.presets[i], {
        keys: device.keys,
        layer0: device.layer0,
        values,
        minMm,
        hasMode2,
      });
      expect(actual).toStrictEqual(expected);
    }
  });
});

// ----------------------------------------------------------------- tN1R split RT through the dialog

describe('tN1R split RT press/release read back through the dialog', () => {
  it.each(['max', 'g75'] as const)('%s: tN1R writes rtPress 0.4 and rtRelease 0.55 on W; donk writes both 0.4', async (board) => {
    const { device, sync } = board === 'max' ? await setupMax() : await setupGeneric('g75', true);
    const transport = device.transport as MockTransport | GenericMockTransport;
    const wKey = device.keys.find((k) => device.layer0[k.id] === 0x1a)!;

    await openDialogAndSelect('tn1r');
    applyBtn().click();
    await flushPromises();
    await sync.flush();
    const tn1rW = await transport.getPerformance(wKey);
    expect(tn1rW.mode).toBe(2);
    expect(tn1rW.rtPress).toBeCloseTo(0.4, 3);
    expect(tn1rW.rtRelease).toBeCloseTo(0.55, 3);

    await openDialogAndSelect('donk');
    applyBtn().click();
    await flushPromises();
    await sync.flush();
    const donkW = await transport.getPerformance(wKey);
    expect(donkW.mode).toBe(2);
    expect(donkW.rtPress).toBeCloseTo(0.4, 3);
    expect(donkW.rtRelease).toBeCloseTo(0.4, 3);
  });
});

// ----------------------------------------------------------------- B.6 Sample full path on AE64 Max mock

describe('B.6 sample presets full path on AE64 Max mock', () => {
  it.each(FULL_PATH_SAMPLE)('%s: one perf.apply, mock read-back matches JSON expectation, no other-family writes, one undo restores every key', async (id: ProPresetId) => {
    const { device, perf, history, sync } = await setupMax(
      id === 'hyunmin'
        ? (p) => {
            const wId = keyByName('W').id;
            p.values = { ...p.values, [wId]: { ...p.values[wId], pressDeadStroke: 0.2 } };
          }
        : undefined,
    );
    const before = Object.fromEntries(ALL.map((kId) => [kId, { ...perf.values[kId] }]));
    const beforeEdits = Object.fromEntries(ALL.map((kId) => [kId, pickEdit(before[kId])]));
    const expected = expectedPlanFromFixture(rawPresetById(id), {
      keys: device.keys,
      layer0: device.layer0,
      values: before,
      minMm: perfMinMm(device.rtPrecision, false),
      hasMode2: true,
    });
    if (id === 'hyunmin') expect(expected.edits[keyByName('W').id].pressDeadStroke).toBe(0.1);

    const applySpy = vi.spyOn(perf, 'apply');
    const transport = device.transport as MockTransport;
    const otherFamilyWrites: number[][] = [];
    const offPacket = transport.onPacket((e) => {
      if (e.dir === 'out' && isWriteCommand(e.bytes) && (e.bytes[0] === 0x03 || e.bytes[0] === 0x05 || e.bytes[0] === 0x06)) {
        otherFamilyWrites.push(e.bytes);
      }
    });

    await openDialogAndSelect(id);
    applyBtn().click();
    await flushPromises();

    // Exactly one perf.apply call and one history entry.
    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(history.canUndo).toBe(true);

    // Flush sync and verify read-back directly from the AE64 Max mock transport.
    await sync.flush();
    offPacket();
    for (const k of device.keys) {
      const readBack = await transport.getPerformance(k);
      assertReadBackMatchesPlan(readBack, before[k.id], expected.edits[k.id], false);
    }

    // Keymap (0x03), lighting (0x05), and advanced keys (0x06) stay untouched.
    expect(otherFamilyWrites).toEqual([]);

    // One undo + flush restores every edit field on every key and empties history.
    history.undo();
    await flushPromises();
    await sync.flush();
    expect(history.canUndo).toBe(false);
    for (const k of device.keys) {
      expect(pickEdit(perf.values[k.id])).toEqual(beforeEdits[k.id]);
      expect(pickEdit(await transport.getPerformance(k))).toEqual(beforeEdits[k.id]);
    }
  });
});

// ----------------------------------------------------------------- B.6 Sample full path on generic g75 and protocol 1.2 g12

describe('B.6 sample presets full path on generic g75 and protocol 1.2 g12', () => {
  it.each(FULL_PATH_SAMPLE)('%s on g75: one perf.apply, mock read-back matches JSON expectation, no other-family writes, one undo restores every key', async (id: ProPresetId) => {
    const { device, perf, history, sync } = await setupGeneric('g75', true);
    if (id === 'hyunmin') {
      const wKey = device.keys.find((k) => device.layer0[k.id] === 0x1a)!;
      perf.values = { ...perf.values, [wKey.id]: { ...perf.values[wKey.id], pressDeadStroke: 0.2 } };
    }
    const before = Object.fromEntries(device.keys.map((k) => [k.id, { ...perf.values[k.id] }]));
    const beforeEdits = Object.fromEntries(device.keys.map((k) => [k.id, pickEdit(before[k.id])]));
    const expected = expectedPlanFromFixture(rawPresetById(id), {
      keys: device.keys,
      layer0: device.layer0,
      values: before,
      minMm: perfMinMm(device.rtPrecision, true),
      hasMode2: true,
    });
    if (id === 'hyunmin') {
      const wKey = device.keys.find((k) => device.layer0[k.id] === 0x1a)!;
      expect(expected.edits[wKey.id].pressDeadStroke).toBe(0.1);
    }

    const transport = device.transport as GenericMockTransport;
    const startIdx = transport.frameLog.length;
    const applySpy = vi.spyOn(perf, 'apply');
    await openDialogAndSelect(id);
    applyBtn().click();
    await flushPromises();

    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(history.canUndo).toBe(true);

    await sync.flush();
    const stepUm = Math.round(device.rtPrecision * 1000);
    for (const k of device.keys) {
      const readBack = await transport.getPerformance(k);
      assertReadBackMatchesPlan(readBack, before[k.id], expected.edits[k.id], true, stepUm);
    }

    // Keymap (0x03), lighting (0x05), and advanced keys (0x06) stay untouched.
    const otherFamilyWrites = transport.frameLog
      .slice(startIdx)
      .map((e) => e.req)
      .filter((b) => isWriteCommand(b) && (b[0] === 0x03 || b[0] === 0x05 || b[0] === 0x06));
    expect(otherFamilyWrites).toEqual([]);

    // One undo + flush restores every edit field on every key and empties history.
    history.undo();
    await flushPromises();
    await sync.flush();
    expect(history.canUndo).toBe(false);
    for (const k of device.keys) {
      expect(pickEdit(perf.values[k.id])).toEqual(beforeEdits[k.id]);
      expect(pickEdit(await transport.getPerformance(k))).toEqual(beforeEdits[k.id]);
    }
  });

  it('g12 (protocol 1.2, no mode 2): shows noMode2 note for donk, hides for TenZ, writes mode 1 and reads back mode 1', async () => {
    const { device, perf, sync } = await setupGeneric('g12', true);
    const before = Object.fromEntries(device.keys.map((k) => [k.id, { ...perf.values[k.id] }]));
    const donk = presetById('donk');
    const expected = planProPreset(donk, {
      keys: device.keys,
      layer0: device.layer0,
      values: before,
      minMm: perfMinMm(device.rtPrecision, true),
      version: device.version,
    });
    expect(expected.noMode2).toBe(true);

    await openDialogAndSelect('tenz');
    expect(document.body.querySelector('[data-testid="pro-no-mode2"]')).toBeNull();

    await selectPlayer('donk');
    expect(document.body.querySelector('[data-testid="pro-no-mode2"]')?.textContent).toBe(t('pro.noMode2'));

    applyBtn().click();
    await flushPromises();
    await sync.flush();

    const transport = device.transport as GenericMockTransport;
    const wKey = device.keys.find((k) => device.layer0[k.id] === 0x1a)!;
    const readW = await transport.getPerformance(wKey);
    expect(readW.mode).toBe(1);
    assertReadBackMatchesPlan(readW, before[wKey.id], expected.edits[wKey.id], true, Math.round(device.rtPrecision * 1000));
  });
});

// ----------------------------------------------------------------- B.6 Undo, selection ignored, view mode, UI guards

describe('B.6 undo, selection, view mode, and dialog behavior', () => {
  it('one undo puts back every field on every key, including lowered top deadzone', async () => {
    const { device, perf, history, sync } = await setupMax((p) => {
      const wId = keyByName('W').id;
      const eId = keyByName('E').id;
      const next = { ...p.values };
      // Give W a 0.2 mm top deadzone so HYUNMIN (act 0.1) lowers it, and E a distinct mode/RT/deadzone.
      next[wId] = { ...next[wId], mode: 0, normalPress: 1.8, normalRelease: 1.8, rtFirstTouch: 1.2, rtPress: 0.55, rtRelease: 0.45, pressDeadStroke: 0.2, releaseDeadStroke: 0.15 };
      next[eId] = { ...next[eId], mode: 2, normalPress: 2.2, normalRelease: 2.2, rtFirstTouch: 0.9, rtPress: 0.35, rtRelease: 0.25, pressDeadStroke: 0.12, releaseDeadStroke: 0.18 };
      p.values = next;
    });
    const beforeEdits = Object.fromEntries(ALL.map((id) => [id, pickEdit(perf.values[id])]));

    await openDialogAndSelect('hyunmin');
    applyBtn().click();
    await flushPromises();
    await sync.flush();

    expect(perf.values[keyByName('W').id].pressDeadStroke).toBe(0.1);
    expect(perf.values[keyByName('W').id].mode).toBe(2);

    history.undo();
    await flushPromises();
    await sync.flush();

    expect(history.canUndo).toBe(false);
    const transport = device.transport as MockTransport;
    for (const k of device.keys) {
      expect(pickEdit(perf.values[k.id])).toEqual(beforeEdits[k.id]);
      expect(pickEdit(await transport.getPerformance(k))).toEqual(beforeEdits[k.id]);
    }
  });

  it('ignores the current selection and writes every key of the active profile, with full-profile toast count', async () => {
    const { device, perf, sync } = await setupMax();
    const wId = keyByName('W').id;
    const qId = keyByName('Q').id;
    const spaceId = keyByName('Space').id;
    const eId = keyByName('E').id;
    useSelectionStore().selectMany([wId, qId]);
    await flushPromises();

    await openDialogAndSelect('kyousuke');
    applyBtn().click();
    await flushPromises();
    await sync.flush();

    // Unselected Space and E must also be updated!
    expect(perf.values[spaceId].mode).toBe(0);
    expect(perf.values[spaceId].normalPress).toBe(2.7);
    expect(perf.values[eId].mode).toBe(0);
    expect(perf.values[eId].normalPress).toBe(2.0);

    // Toast reports all 64 editable keys of the profile, with Undo action.
    const toast = useToast().items.value.find((x) => x.text === t('perf.presetApplied', { name: 'kyousuke', n: device.keys.length }));
    expect(toast).toBeDefined();
    expect(toast?.action?.label).toBe(t('history.undo'));
  });

  it('applies each key its own planned value when neighbouring keys differ and some keys are skipped (unknown mode)', async () => {
    const skippedIds = [keyByName('Q').id, keyByName('S').id, keyByName('F').id, keyByName('Shift').id];
    const skippedSet = new Set(skippedIds);
    const { device, perf, sync } = await setupMax((p) => {
      const next = { ...p.values };
      for (const id of skippedIds) {
        next[id] = { ...next[id], mode: 7 as PerfMode, normalPress: 1.77, normalRelease: 1.77, rtFirstTouch: 1.77 };
      }
      p.values = next;
    });
    const before = Object.fromEntries(ALL.map((id) => [id, { ...perf.values[id] }]));
    const twistzz = presetById('twistzz');
    const expected = planProPreset(twistzz, {
      keys: device.keys,
      layer0: device.layer0,
      values: before,
      minMm: perfMinMm(device.rtPrecision, false),
      version: device.version,
    });
    expect(expected.editable).toBe(device.keys.length - skippedIds.length);

    await openDialogAndSelect('twistzz');
    applyBtn().click();
    await flushPromises();
    await sync.flush();

    const transport = device.transport as MockTransport;
    for (const k of device.keys) {
      if (skippedSet.has(k.id)) {
        // Skipped unknown-mode keys are never altered in store or sent to the keyboard.
        expect(perf.values[k.id]).toEqual(before[k.id]);
      } else {
        const readBack = await transport.getPerformance(k);
        assertReadBackMatchesPlan(readBack, before[k.id], expected.edits[k.id], false);
      }
    }
    // Spot-check distinct neighbouring keys around skipped Q/S/F/Shift to be sure nothing shifted.
    expect(perf.values[keyByName('Tab').id]).toMatchObject({ mode: 0, normalPress: 1.8 });
    expect(perf.values[keyByName('W').id]).toMatchObject({ mode: 2, normalPress: 1.1, rtPress: 0.3, rtRelease: 0.3 });
    expect(perf.values[keyByName('E').id]).toMatchObject({ mode: 0, normalPress: 1.3 });
    expect(perf.values[keyByName('A').id]).toMatchObject({ mode: 2, normalPress: 1.1, rtPress: 0.3, rtRelease: 0.3 });
    expect(perf.values[keyByName('D').id]).toMatchObject({ mode: 2, normalPress: 1.1, rtPress: 0.3, rtRelease: 0.3 });
    expect(perf.values[keyByName('G').id]).toMatchObject({ mode: 0, normalPress: 2.9 });
  });

  it('sends nothing in view mode (opener is off, no keymap hint shown, AE64 unlisted and generic view-only)', async () => {
    // 1. AE64 view mode (boardAllowed = false): opener is off and no-keymap hint does not show even if layer0 is empty.
    const { device, perf } = await setupMax((_, d) => { d.boardAllowed = false; });
    const setPerfSpy = vi.spyOn(device.transport as MockTransport, 'setPerformance');
    const applySpy = vi.spyOn(perf, 'apply');

    expect(openBtn().disabled).toBe(true);
    expect(document.body.querySelector('#perf-pro-why')).toBeNull();
    expect(openBtn().getAttribute('aria-describedby')).toBeNull();
    device.layer0 = [];
    await nextTick();
    expect(openBtn().disabled).toBe(true);
    expect(document.body.querySelector('#perf-pro-why')).toBeNull();

    openBtn().click();
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(applySpy).not.toHaveBeenCalled();
    expect(setPerfSpy).not.toHaveBeenCalled();

    // 2. Generic view mode (auto-writes NOT enabled)
    w?.unmount();
    w = null;
    await device.disconnect({ flush: false });
    document.body.innerHTML = '';
    setActivePinia(createPinia());

    const gen = await setupGeneric('g60', false);
    const mock = gen.device.transport as GenericMockTransport;
    const startIdx = mock.frameLog.length;
    expect(openBtn().disabled).toBe(true);
    expect(document.body.querySelector('#perf-pro-why')).toBeNull();
    openBtn().click();
    await flushPromises();
    await gen.sync.flush();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    const writes = mock.frameLog.slice(startIdx).map((e) => e.req).filter(isWriteCommand);
    expect(writes).toEqual([]);
  });

  it('until layer 0 is read, the opener button is off and says why', async () => {
    const { device } = await setupMax((_, d) => { d.layer0 = []; });
    expect(isLayer0Ready(device.keys, device.layer0, device.layer0Unread)).toBe(false);
    expect(openBtn().disabled).toBe(true);
    const why = document.body.querySelector('#perf-pro-why');
    expect(why?.textContent).toBe(t('pro.noKeymap'));
    expect(openBtn().getAttribute('aria-describedby')).toBe('perf-pro-why');
    openBtn().click();
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('Apply is off while the values are loading and while they belong to another profile', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const perf = usePerformanceStore();
    await perf.load();
    const dlg = mount(ProPresetsDialog, { props: { open: true }, attachTo: document.body });
    try {
      await flushPromises();
      expect(applyBtn().disabled).toBe(false);

      perf.loading = true;
      await flushPromises();
      expect(applyBtn().disabled).toBe(true);
      perf.loading = false;
      await flushPromises();
      expect(applyBtn().disabled).toBe(false);

      perf.loadedProfile = device.activeProfile + 1;
      await flushPromises();
      expect(applyBtn().disabled).toBe(true);
      applyBtn().click();
      expect(dlg.emitted('apply')).toBeUndefined();
    } finally {
      dlg.unmount();
    }
  });

  it('dialog uses HID key naming, radio-group keyboard navigation, player-specific notes, and one footer button', async () => {
    await setupMax();
    openBtn().click();
    await flushPromises();

    const dlg = document.body.querySelector('[role="dialog"]')!;
    const group = dlg.querySelector<HTMLElement>('[role="radiogroup"]')!;
    const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios).toHaveLength(10);
    expect(dlg.querySelectorAll('img')).toHaveLength(0);
    expect(dlg.querySelectorAll('.dlg__foot button')).toHaveLength(1);

    // Default selection is donk (CS2): shows CS2 note, keys capped (LWin 4.0 -> 2.9 on 3.31 mm Max), no TenZ note.
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    expect(dlg.querySelector('[data-testid="pro-cs2"]')?.textContent).toBe(t('pro.cs2Note'));
    expect(dlg.querySelector('[data-testid="pro-tenz"]')).toBeNull();
    expect(dlg.querySelector('[data-testid="pro-capped"]')?.textContent).toBe(t('pro.keysCapped', { n: 1 }));
    // HID naming distinguishes Left Win as LWin (not raw "Left Win" JSON string).
    expect([...dlg.querySelectorAll('.pro__key')].map((el) => el.textContent)).toContain('LWin');

    // Keyboard ArrowDown moves selection to the next CS2 player (NiKo, no capped keys).
    radios[0].focus();
    radios[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushPromises();
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
    expect(dlg.querySelector('[data-testid="pro-capped"]')).toBeNull();

    // kyousuke uses LShift & LCtrl from HID naming and has no capped keys.
    playerRadio('kyousuke').click();
    await flushPromises();
    expect(dlg.querySelector('[data-testid="pro-capped"]')).toBeNull();
    const kyoKeys = [...dlg.querySelectorAll('.pro__key')].map((el) => el.textContent);
    expect(kyoKeys).toContain('LShift');
    expect(kyoKeys).toContain('LCtrl');

    // TenZ (Valorant): shows TenZ note, hides CS2 note.
    await selectPlayer('tenz');
    expect(dlg.querySelector('[data-testid="pro-cs2"]')).toBeNull();
    expect(dlg.querySelector('[data-testid="pro-tenz"]')?.textContent).toBe(t('pro.tenzNote'));
  });

  it('plans against live values at click time, closes on view mode / profile change / reconnect / disconnect without sending, and keeps applyDisabled guard while loading', async () => {
    const { device, perf, sync } = await setupMax();
    const dlg = () => document.body.querySelector('[role="dialog"]');
    await openDialogAndSelect('hyunmin');

    // Change W's top deadzone AFTER opening the dialog; click must plan against the new live value.
    const wId = keyByName('W').id;
    perf.values = { ...perf.values, [wId]: { ...perf.values[wId], pressDeadStroke: 0.25 } };
    await nextTick();
    applyBtn().click();
    await flushPromises();
    await sync.flush();
    expect(perf.values[wId].pressDeadStroke).toBe(0.1);

    const setPerfSpy = vi.spyOn(device.transport as MockTransport, 'setPerformance');
    const applySpy = vi.spyOn(perf, 'apply');

    // Short moment while keymap is unread or loading: dialog stays open with Apply disabled as the second guard.
    openBtn().click();
    await flushPromises();
    expect(dlg()).not.toBeNull();
    expect(applyBtn().disabled).toBe(false);
    const savedLayer0 = device.layer0;
    device.layer0 = [];
    await nextTick();
    expect(dlg()).not.toBeNull();
    expect(applyBtn().disabled).toBe(true);
    device.layer0 = savedLayer0;
    await nextTick();
    expect(applyBtn().disabled).toBe(false);

    // 1. Switch to view mode while open -> closes immediately, sends nothing.
    device.boardAllowed = false;
    await flushPromises();
    expect(dlg()).toBeNull();
    expect(applySpy).not.toHaveBeenCalled();
    expect(setPerfSpy).not.toHaveBeenCalled();

    // 2. Switch active profile while open -> closes immediately, sends nothing.
    device.boardAllowed = true;
    await nextTick();
    openBtn().click();
    await flushPromises();
    expect(dlg()).not.toBeNull();
    device.activeProfile = 1;
    await flushPromises();
    expect(dlg()).toBeNull();
    expect(applySpy).not.toHaveBeenCalled();
    expect(setPerfSpy).not.toHaveBeenCalled();

    // 3. Reconnect (connection bump) while open -> closes immediately, sends nothing.
    device.activeProfile = 0;
    await perf.load(true);
    await flushPromises();
    openBtn().click();
    await flushPromises();
    expect(dlg()).not.toBeNull();
    device.connection++;
    await flushPromises();
    expect(dlg()).toBeNull();
    expect(applySpy).not.toHaveBeenCalled();
    expect(setPerfSpy).not.toHaveBeenCalled();

    // 4. Disconnect while open -> closes immediately, sends nothing.
    await perf.load(true);
    await flushPromises();
    openBtn().click();
    await flushPromises();
    expect(dlg()).not.toBeNull();
    await device.disconnect({ flush: false });
    await flushPromises();
    expect(dlg()).toBeNull();
    expect(applySpy).not.toHaveBeenCalled();
    expect(setPerfSpy).not.toHaveBeenCalled();
  });

  it('applying a preset when nothing changes shows a plain success toast without Undo and pushes no history entry', async () => {
    const { device, history } = await setupMax();
    await openDialogAndSelect('donk');
    applyBtn().click();
    await flushPromises();
    expect(history.canUndo).toBe(true);

    useToast().items.value = [];
    // Apply donk a second time: every key already holds the planned values.
    await openDialogAndSelect('donk');
    applyBtn().click();
    await flushPromises();

    const toasts = useToast().items.value;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('success');
    expect(toasts[0].text).toBe(t('perf.presetApplied', { name: 'donk', n: device.keys.length }));
    expect(toasts[0].action).toBeUndefined();

    // Still only the single history entry from the first apply.
    history.undo();
    expect(history.canUndo).toBe(false);
  });
});

describe('P-1: a layer-0 row without an answer never counts as "other keys"', () => {
  const WASD = [0x1a, 0x04, 0x16, 0x07];
  /** Answers row `row` of layer 0 the way `answer` says (null = as the keyboard does), by the number of its reads so far. */
  function tamperRow(row: number, answer: (n: number, codes: () => Promise<number[]>) => Promise<number[]>) {
    const real = GenericMockTransport.prototype.getKeymapRow;
    let n = 0;
    return vi.spyOn(GenericMockTransport.prototype, 'getKeymapRow').mockImplementation(function (this: GenericMockTransport, layer, r) {
      const codes = () => real.call(this, layer, r);
      return layer === 0 && r === row ? answer(n++, codes) : codes();
    });
  }
  const noAnswer = () => Promise.reject(new TransportTimeoutError([0x03, 0x01]));
  const firstReadLost = () => tamperRow(3, (n, codes) => (n === 0 ? noAnswer() : codes()));

  function expectOff() {
    expect(openBtn().disabled).toBe(true);
    expect(document.body.querySelector('#perf-pro-why')?.textContent).toBe(t('pro.noKeymap'));
  }
  async function expectOnAndRight(device: ReturnType<typeof useDeviceStore>, sync: ReturnType<typeof useSyncStore>) {
    await flushPromises();
    expect(device.layer0Unread.size).toBe(0);
    expect(openBtn().disabled).toBe(false);
    expect(document.body.querySelector('#perf-pro-why')).toBeNull();
    await openDialogAndSelect('hyunmin');
    applyBtn().click();
    await flushPromises();
    await sync.flush();
    const wasd = device.keys.filter((k) => WASD.includes(device.layer0[k.id]));
    expect(wasd).toHaveLength(4);
    for (const k of wasd) expect((await device.transport!.getPerformance(k)).normalPress).toBeCloseTo(0.1, 3);
  }

  // Under R3 a facts read with a verified mode heals unread/empty layer 0; use a board silent on 02 04 01 so
  // connect/switch misses stay unread until refreshLayer0 / Keymap page / followRestoredProfile runs.
  const setupSilentG75 = () => setupGeneric('g75', true, { quirks: { noEchoOn: '02 04 01' } });

  it('g75 with row 3 lost at connect: the button is off and says why; a later full read turns it on with the right values', async () => {
    firstReadLost();
    const { device, sync } = await setupSilentG75();
    expect([...device.layer0Unread]).toEqual(device.keys.filter((k) => k.row === 3).map((k) => k.id));
    expect(device.canWrite('perf')).toBe(true);
    expectOff();
    openBtn().click();
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    await device.refreshLayer0();
    await expectOnAndRight(device, sync);
  });

  it('the Keymap page read turns it on; one that misses the row again leaves it off', async () => {
    const spy = firstReadLost();
    const { device, sync } = await setupSilentG75();
    const keymap = useKeymapStore();
    const answered = spy.getMockImplementation()!;
    spy.mockImplementation(function (this: GenericMockTransport, layer, r) {
      return layer === 0 && r === 3 ? noAnswer() : answered.call(this, layer, r);
    });
    await keymap.load(true);
    await flushPromises();
    expect(keymap.loadError).not.toBeNull();
    expectOff();

    spy.mockImplementation(answered);
    await keymap.load(true);
    await expectOnAndRight(device, sync);
  });

  it('a profile switch whose layer-0 read failed: the Keymap page read fills the empty layer and turns it on (G-EVD-5)', async () => {
    let lost = false;
    tamperRow(3, (_n, codes) => (lost ? noAnswer() : codes()));
    const { device, perf, sync } = await setupSilentG75();
    expect(openBtn().disabled).toBe(false);

    lost = true;
    await device.switchProfile(1).catch(() => undefined);
    lost = false; // the backup of this profile reads the row too; only the read of the switch was lost
    await waitForAutoWrites(useMkbwStore());
    await perf.load();
    await flushPromises();
    expect(device.activeProfile).toBe(1);
    expect(device.layer0).toEqual([]);
    expect(device.layer0Unread.size).toBe(0);
    expectOff();

    await useKeymapStore().load();
    expect(device.layer0).toHaveLength(device.keys.length);
    await expectOnAndRight(device, sync);
  });

  it('a profile follow after a restore keeps the unread keys it is told about and drops the rest', async () => {
    firstReadLost();
    const { device, perf } = await setupSilentG75();
    const codes = [...device.layer0];
    const left = [...device.layer0Unread].slice(0, 1);
    await device.followRestoredProfile(device.activeProfile, { layer0Codes: codes, layer0Unread: left });
    await perf.load(); // the page shows its cards again once the values are read back
    await flushPromises();
    expect([...device.layer0Unread]).toEqual(left);
    expectOff();
    // Reading that one key back is enough for the layer to be whole.
    device.noteLayer0Key(left[0], 0x04);
    await flushPromises();
    expect(openBtn().disabled).toBe(false);
  });

  it('one key read back while no layer is held does not make a layer', async () => {
    const { device } = await setupGeneric('g75');
    device.setLayer0([]);
    device.noteLayer0Key(device.keys.length - 1, 0x04);
    await flushPromises();
    expect(device.layer0).toEqual([]);
    expectOff();
  });

  it('a row that answers with a real 0 does not turn the button off', async () => {
    tamperRow(3, async (_n, codes) => { const c = [...await codes()]; c[1] = 0; return c; });
    const { device } = await setupGeneric('g75');
    expect(device.keys.some((k) => k.row === 3 && device.layer0[k.id] === 0)).toBe(true);
    expect(device.layer0Unread.size).toBe(0);
    expect(openBtn().disabled).toBe(false);
  });

  it('an AE64 with a key that sends nothing keeps the button on', async () => {
    const { device } = await setupMax((_, d) => { d.setLayer0(d.layer0.map((c, i) => (i === 5 ? 0 : c))); });
    expect(device.layer0Unread.size).toBe(0);
    expect(openBtn().disabled).toBe(false);
  });

  it('Apply checks it again: nothing is written when a key turns unread while the dialog is open', async () => {
    const { device, perf } = await setupGeneric('g75');
    await openDialogAndSelect('hyunmin');
    const applySpy = vi.spyOn(perf, 'apply');
    const btn = applyBtn();
    expect(btn.disabled).toBe(false);
    device.setLayer0([...device.layer0], [device.keys[0].id]);
    btn.click(); // before the page has redrawn
    await flushPromises();
    expect(applySpy).not.toHaveBeenCalled();
    expect(applyBtn().disabled).toBe(true);
  });
});
