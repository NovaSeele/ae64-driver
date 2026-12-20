// EVD Part B — Pro player Rapid Trigger presets: data parity, pure planner, dialog UX, AE64 Max & generic writes, undo, view mode.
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
import { PRO_PRESETS, isLayer0Ready, planProPreset } from '../src/data/proPresets';
import type { ProPreset } from '../src/data/proPresets';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { useMkbwStore } from '../src/stores/mkbw';
import { perfMinMm, pickEdit, usePerformanceStore } from '../src/stores/performance';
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
import { fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30000 });

const ALL = PHYSICAL_KEYS.map((k) => k.id);
const keyByName = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!;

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

async function setupGeneric(mockName: 'g75' | 'g12' | 'g60', autoWrites = true) {
  fakeProfilePollInterval();
  const device = useDeviceStore();
  await device.connectGenericMock(mockName, { latencyMs: 0 });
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
const playerRadio = (id: string) => document.body.querySelector<HTMLButtonElement>(`[role="radio"][data-player="${id}"]`)!;

async function openDialogAndSelect(id: string) {
  openBtn().click();
  await flushPromises();
  playerRadio(id).click();
  await flushPromises();
}

function assertReadBackMatchesPlan(
  actual: Performance,
  before: Performance,
  edit: Partial<Performance>,
  generic: boolean,
) {
  const expectedMode = edit.mode ?? before.mode;
  const expectedNormalPress = edit.normalPress ?? before.normalPress;
  const expectedNormalRelease = generic
    ? (Math.round(before.normalRelease * 1000) === Math.round(before.normalPress * 1000)
      ? expectedNormalPress
      : Math.round(before.normalRelease * 1000) <= Math.round(expectedNormalPress * 1000)
        ? before.normalRelease
        : expectedNormalPress)
    : expectedNormalPress;
  const expectedRtFirst = edit.rtFirstTouch ?? before.rtFirstTouch;
  const expectedRtPress = edit.rtPress ?? before.rtPress;
  const expectedRtRelease = edit.rtRelease ?? before.rtRelease;
  const expectedTopDz = edit.pressDeadStroke ?? before.pressDeadStroke;
  const expectedBottomDz = edit.releaseDeadStroke ?? before.releaseDeadStroke;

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

// The mocks answer after 0–2 ms, which the Windows timer rounds up to about 15 ms: hundreds of packets per test took 6 s or
// more. Here such a short wait ends on the next turn of the event loop; the order of the packets stays the same.
const realSetTimeout = globalThis.setTimeout;
const nextTurn = (globalThis as unknown as { setImmediate: (fn: (...a: unknown[]) => void, ...args: unknown[]) => unknown }).setImmediate;
beforeEach(() => {
  vi.stubGlobal('setTimeout', (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) =>
    (ms <= 2 ? nextTurn(fn, ...args) : realSetTimeout(fn, ms, ...args)));
});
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
  interface RawFixture {
    presets: {
      id: string;
      player: string;
      game: string;
      date: string;
      continuous: boolean;
      source: string;
      groups: { keys: string; codes: string[]; act: number; rt?: number }[];
      rest: { act: number; rt?: number };
    }[];
  }

  it('every field and every number in PRO_PRESETS equals the JSON fixture', () => {
    const raw = JSON.parse(readFileSync(resolve('tests/fixtures/pro-presets.json'), 'utf8')) as RawFixture;
    expect(PRO_PRESETS).toHaveLength(raw.presets.length);
    expect(PRO_PRESETS).toHaveLength(6);

    raw.presets.forEach((fp, i) => {
      const p = PRO_PRESETS[i];
      expect(p.id).toBe(fp.id);
      expect(p.player).toBe(fp.player);
      expect(p.game).toBe(fp.game);
      expect(p.date).toBe(fp.date);
      expect(p.continuous).toBe(fp.continuous);
      expect(p.source).toBe(fp.source);
      expect(p.rest.act).toBe(fp.rest.act);
      expect(p.rest.rt).toBe(fp.rest.rt);
      expect(p.groups).toHaveLength(fp.groups.length);
      fp.groups.forEach((fg, gi) => {
        const g = p.groups[gi];
        expect(g.codes).toEqual(fg.codes.map((hex) => Number(hex)));
        expect(g.act).toBe(fg.act);
        expect(g.rt).toBe(fg.rt);
      });
    });
  });

  it('registers exact vi and en texts from B.5 including single-char ellipsis and English plurals', () => {
    expect(viDict['pro.button']).toBe('Theo tuyển thủ…');
    expect(enDict['pro.button']).toBe('From pro players…');
    expect(enDict['pro.button']).not.toContain('...');

    setLocale('en');
    expect(t('pro.keysCapped', { n: 1 })).toBe('1 key has a shorter travel, so the actuation point is lowered to fit.');
    expect(t('pro.keysCapped', { n: 4 })).toBe('4 keys have a shorter travel, so the actuation point is lowered to fit.');
    expect(t('pro.source', { date: '2026-12-11' })).toContain('(2026-12-11)');

    setLocale('vi');
    expect(t('pro.keysCapped', { n: 1 })).toBe('1 phím có hành trình ngắn hơn, nên điểm nhận được giảm cho vừa.');
    expect(t('pro.source', { date: '2026-12-11' })).toContain('(2026-12-11)');
  });
});

// ----------------------------------------------------------------- B.3 / B.4 / B.6 Pure planner cases

describe('B.6 pure planner edge cases', () => {
  const keys3: PhysicalKey[] = [
    { ...keyByName('W'), id: 0 },
    { ...keyByName('E'), id: 1 },
    { ...keyByName('Space'), id: 2 },
  ];
  const v13 = { main: 1, sub: 3, hardware: 0, software: 0 };
  const v12 = { main: 1, sub: 2, hardware: 0, software: 0 };

  it('a remapped W follows layer0 (never position), and two keys sending W both get the W rule', () => {
    const donk = PRO_PRESETS.find((p) => p.id === 'donk')!;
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
    const twistzz = PRO_PRESETS.find((p) => p.id === 'twistzz')!;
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
    const twistzz = PRO_PRESETS.find((p) => p.id === 'twistzz')!;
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
    const hyunmin = PRO_PRESETS.find((p) => p.id === 'hyunmin')!;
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
    const donk = PRO_PRESETS.find((p) => p.id === 'donk')!;
    const tenz = PRO_PRESETS.find((p) => p.id === 'tenz')!;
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

  it('skips keys with an unknown firmware mode and leaves Standard keys RT distances untouched', () => {
    const donk = PRO_PRESETS.find((p) => p.id === 'donk')!;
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

// ----------------------------------------------------------------- B.6 All 6 players on AE64 Max mock

describe('B.6 every player on an AE64 Max mock', () => {
  it.each(PRO_PRESETS)('$player: one perf.apply, one history entry, and mock read-back matches planned values', async (preset: ProPreset) => {
    const { device, perf, history, sync } = await setupMax();
    const before = Object.fromEntries(ALL.map((id) => [id, { ...perf.values[id] }]));
    const expected = planProPreset(preset, {
      keys: device.keys,
      layer0: device.layer0,
      values: before,
      minMm: perfMinMm(device.rtPrecision, false),
      version: device.version,
    });

    const applySpy = vi.spyOn(perf, 'apply');
    const transport = device.transport as MockTransport;
    const otherFamilyWrites: number[][] = [];
    const offPacket = transport.onPacket((e) => {
      if (e.dir === 'out' && isWriteCommand(e.bytes) && (e.bytes[0] === 0x03 || e.bytes[0] === 0x05 || e.bytes[0] === 0x06)) {
        otherFamilyWrites.push(e.bytes);
      }
    });

    await openDialogAndSelect(preset.id);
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

    // Exactly one history entry: one undo clears the stack.
    history.undo();
    expect(history.canUndo).toBe(false);
  });
});

// ----------------------------------------------------------------- B.6 Every player on another keyboard (generic mock)

describe('B.6 every player on another keyboard (generic g75 and protocol 1.2 g12)', () => {
  it.each(PRO_PRESETS)('$player on g75: one perf.apply, one history entry, read-back matches planned values', async (preset: ProPreset) => {
    const { device, perf, history, sync } = await setupGeneric('g75', true);
    const before = Object.fromEntries(device.keys.map((k) => [k.id, { ...perf.values[k.id] }]));
    const expected = planProPreset(preset, {
      keys: device.keys,
      layer0: device.layer0,
      values: before,
      minMm: perfMinMm(device.rtPrecision, true),
      version: device.version,
    });

    const applySpy = vi.spyOn(perf, 'apply');
    await openDialogAndSelect(preset.id);
    applyBtn().click();
    await flushPromises();

    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(history.canUndo).toBe(true);

    await sync.flush();
    const transport = device.transport as GenericMockTransport;
    for (const k of device.keys) {
      const readBack = await transport.getPerformance(k);
      assertReadBackMatchesPlan(readBack, before[k.id], expected.edits[k.id], true);
    }

    history.undo();
    expect(history.canUndo).toBe(false);
  });

  it('g12 (protocol 1.2, no mode 2): shows noMode2 note for donk, hides for TenZ, writes mode 1 and reads back mode 1', async () => {
    const { device, perf, sync } = await setupGeneric('g12', true);
    const before = Object.fromEntries(device.keys.map((k) => [k.id, { ...perf.values[k.id] }]));
    const donk = PRO_PRESETS.find((p) => p.id === 'donk')!;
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

    playerRadio('donk').click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid="pro-no-mode2"]')?.textContent).toBe(t('pro.noMode2'));

    applyBtn().click();
    await flushPromises();
    await sync.flush();

    const transport = device.transport as GenericMockTransport;
    const wKey = device.keys.find((k) => device.layer0[k.id] === 0x1a)!;
    const readW = await transport.getPerformance(wKey);
    expect(readW.mode).toBe(1);
    assertReadBackMatchesPlan(readW, before[wKey.id], expected.edits[wKey.id], true);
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
    const twistzz = PRO_PRESETS.find((p) => p.id === 'twistzz')!;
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
    expect(radios).toHaveLength(6);
    expect(dlg.querySelectorAll('img')).toHaveLength(0);
    expect(dlg.querySelectorAll('.dlg__foot button')).toHaveLength(1);

    // Default selection is donk (CS2): shows CS2 note, keys capped (LWin 4.0 -> 2.9 on 3.31 mm Max), no TenZ note.
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    expect(dlg.querySelector('[data-testid="pro-cs2"]')?.textContent).toBe(t('pro.cs2Note'));
    expect(dlg.querySelector('[data-testid="pro-tenz"]')).toBeNull();
    expect(dlg.querySelector('[data-testid="pro-capped"]')?.textContent).toBe(t('pro.keysCapped', { n: 1 }));
    // HID naming distinguishes Left Win as LWin (not raw "Left Win" JSON string).
    expect([...dlg.querySelectorAll('.pro__key')].map((el) => el.textContent)).toContain('LWin');

    // Keyboard ArrowDown moves selection to kyousuke (no capped keys, LShift & LCtrl from HID naming).
    radios[0].focus();
    radios[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushPromises();
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
    expect(dlg.querySelector('[data-testid="pro-capped"]')).toBeNull();
    const kyoKeys = [...dlg.querySelectorAll('.pro__key')].map((el) => el.textContent);
    expect(kyoKeys).toContain('LShift');
    expect(kyoKeys).toContain('LCtrl');

    // TenZ (Valorant): shows TenZ note, hides CS2 note.
    playerRadio('tenz').click();
    await flushPromises();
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

  it('g75 with row 3 lost at connect: the button is off and says why; a later full read turns it on with the right values', async () => {
    firstReadLost();
    const { device, sync } = await setupGeneric('g75');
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
    const { device, sync } = await setupGeneric('g75');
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
    const { device, perf, sync } = await setupGeneric('g75');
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
    const { device, perf } = await setupGeneric('g75');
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
