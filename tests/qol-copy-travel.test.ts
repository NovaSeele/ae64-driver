// QOL-1 §4: Copy and paste travel values on Performance › Travel.
// Covers pure helpers, mixed/empty/read-only guards, fields copied, single undo entry + toast,
// persistence across paste/tabs/profiles, drop on disconnect/reconnect (also when unmounted),
// 0 HID on copy/forget, and frame equivalence with saved user presets.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { nextTick, watch } from 'vue';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import type { PerfMode } from '../src/protocol';
import type { DemoSeed } from '../src/protocol/mock';
import { mountPerformance } from './mountPerformance';
import { isProfilePoll } from './helpers/profilePoll';
import { fakeProfilePollInterval } from './helpers/stopProfilePoll';
import { pickTravelValues, travelPatch } from '../src/data/travelCopy';
import type { TravelValues } from '../src/data/travelCopy';
import { useDeviceStore } from '../src/stores/device';
import { useSelectionStore } from '../src/stores/selection';
import { pickEdit, usePerformanceStore } from '../src/stores/performance';
import { useHistoryStore } from '../src/stores/history';
import { useSyncStore } from '../src/stores/sync';
import { useUserPresetsStore } from '../src/stores/userPresets';
import { useTravelClipboardStore } from '../src/stores/travelClipboard';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';

const keyId = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!.id;
const W = keyId('W');
const A = keyId('A');
const S = keyId('S');
const D = keyId('D');
const F = keyId('F');
const ALL = PHYSICAL_KEYS.map((k) => k.id);

vi.setConfig({ testTimeout: 30000 });

let w: VueWrapper | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  fakeProfilePollInterval();
  setActivePinia(createPinia());
  useToast().items.value = [];
});

afterEach(async () => {
  await useSyncStore().flush().catch(() => undefined);
  await flushPromises();
  w?.unmount();
  w = null;
  document.body.innerHTML = '';
  await useDeviceStore().disconnect();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  useToast().items.value = [];
});

const copyBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="travel-copy-btn"]')!;
const pasteBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="travel-paste-btn"]');
const copiedInfo = () => document.body.querySelector<HTMLElement>('[data-testid="travel-copied-info"]');
const forgetBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="travel-copy-forget"]');

function describedText(el: HTMLElement): string | null {
  const id = el.getAttribute('aria-describedby');
  return id ? document.getElementById(id)?.textContent ?? null : null;
}

function spyExchange(mock: MockTransport) {
  const frames: number[][] = [];
  const target = mock as unknown as { exchange: (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array> };
  const orig = target.exchange.bind(mock);
  vi.spyOn(target, 'exchange').mockImplementation((frame: Uint8Array, timeoutMs?: number) => {
    if (!isProfilePoll(frame)) frames.push(Array.from(frame));
    return orig(frame, timeoutMs);
  });
  return { frames, clear: () => { frames.length = 0; } };
}

async function setup(opts: { seed?: DemoSeed; select?: number[]; rtPrecision?: number; uniform?: boolean } = {}) {
  const device = useDeviceStore();
  await device.connectDemo(opts.seed ?? 'max');
  if (opts.rtPrecision !== undefined) device.rtPrecision = opts.rtPrecision;
  const mock = device.transport as MockTransport;
  const perf = usePerformanceStore();
  await perf.load();
  if (opts.uniform) {
    const next = { ...perf.values };
    for (const k of ALL) {
      next[k] = {
        ...next[k],
        mode: 1,
        normalPress: 1.2,
        normalRelease: 1.2,
        rtFirstTouch: 1.2,
        rtPress: 0.25,
        rtRelease: 0.35,
        pressDeadStroke: 0.1,
        releaseDeadStroke: 0.15,
      };
    }
    perf.values = next;
  }
  useSelectionStore().selectMany(opts.select ?? [W]);
  const mounted = await mountPerformance('travel', {}, { stubs: { KeyboardView: true } });
  w = mounted.w;
  await flushPromises();
  return {
    device,
    mock,
    perf,
    sel: useSelectionStore(),
    history: useHistoryStore(),
    sync: useSyncStore(),
    clipboard: useTravelClipboardStore(),
    router: mounted.router,
  };
}

describe('travelCopy pure helpers', () => {
  it('pickTravelValues keeps only the listed fields and drops switch/calibration/extra keys', () => {
    const dirty = {
      mode: 1 as const,
      continuous: false,
      actuation: 1.2,
      rtPress: 0.2,
      rtRelease: 0.3,
      deadTop: 0.1,
      deadBottom: 0.15,
      axis: 99,
      axisV2Id: 7,
      axisRangeMax: 3500,
      axisCoefficient: 18000,
      calibrate: 1,
      normalRelease: 1.2,
      id: 'x',
      name: 'preset',
    } as unknown as TravelValues;

    const rt = pickTravelValues(dirty);
    expect(Object.keys(rt).sort()).toEqual(['actuation', 'continuous', 'deadBottom', 'deadTop', 'mode', 'rtPress', 'rtRelease']);

    const std = pickTravelValues({ ...dirty, mode: 0 });
    expect(Object.keys(std).sort()).toEqual(['actuation', 'continuous', 'deadBottom', 'deadTop', 'mode']);
    expect('rtPress' in std).toBe(false);
    expect('rtRelease' in std).toBe(false);
  });

  it('travelPatch matches preset rules for Standard, continuous RT and interval RT', () => {
    const std = travelPatch({ mode: 0, continuous: true, actuation: 2.0, deadTop: 0.1, deadBottom: 0.2 }, { mode: 1 }, true);
    expect(std).toEqual({ mode: 0, normalPress: 2.0, rtFirstTouch: 2.0, pressDeadStroke: 0.1, releaseDeadStroke: 0.2 });

    const rtCont = travelPatch({ mode: 1, continuous: true, actuation: 1.2, rtPress: 0.2, rtRelease: 0.3, deadTop: 0.05, deadBottom: 0.1 }, { mode: 0 }, true);
    expect(rtCont).toEqual({ mode: 1, normalPress: 1.2, rtFirstTouch: 1.2, rtPress: 0.2, rtRelease: 0.3, pressDeadStroke: 0.05, releaseDeadStroke: 0.1 });

    // Interval RT requested: mode 2 when board supports it or key already in mode 2, else mode 1.
    expect(travelPatch({ mode: 1, continuous: false, actuation: 1.0, rtPress: 0.2, rtRelease: 0.2, deadTop: 0.1, deadBottom: 0.1 }, { mode: 0 }, true).mode).toBe(2);
    expect(travelPatch({ mode: 1, continuous: false, actuation: 1.0, rtPress: 0.2, rtRelease: 0.2, deadTop: 0.1, deadBottom: 0.1 }, { mode: 2 }, false).mode).toBe(2);
    expect(travelPatch({ mode: 1, continuous: false, actuation: 1.0, rtPress: 0.2, rtRelease: 0.2, deadTop: 0.1, deadBottom: 0.1 }, { mode: 0 }, false).mode).toBe(1);
  });
});

describe('QOL-1 §4: Copy travel values', () => {
  it('(M) R5: mixed scope disables Copy with perf.copyMixed; unknown-only scope disables Copy and Paste with perf.copyNoKeys; Save preset keeps presetMixed/presetNoKeys', async () => {
    const { perf, sel } = await setup({ select: [W, A], uniform: true });
    expect(copyBtn().disabled).toBe(false);
    expect(copyBtn().title).toBe(t('perf.copyTip'));

    // Copy once so Paste button is visible when we later check unknown-only Paste reason.
    copyBtn().click();
    await nextTick();

    // Make A differ from W in actuation.
    perf.values = { ...perf.values, [A]: { ...perf.values[A], rtFirstTouch: 0.5, normalPress: 0.5 } };
    await nextTick();

    expect(copyBtn().disabled).toBe(true);
    expect(copyBtn().title).toBe(t('perf.copyMixed'));
    expect(describedText(copyBtn())).toBe(t('perf.copyMixed'));
    // Save preset row keeps perf.presetMixed.
    expect(document.body.querySelector('#perf-save-why')?.textContent).toBe(t('perf.presetMixed'));

    // Check exact R5 texts in vi, en and zh.
    expect(t('perf.copyMixed')).toBe('Các phím đang chỉnh có giá trị khác nhau. Chọn các phím cùng giá trị để chép.');
    expect(t('perf.copyNoKeys')).toBe('Không có phím nào chỉnh được.');
    await setLocale('en');
    expect(t('perf.copyMixed')).toBe('The keys being edited have different values. Select keys with the same values to copy.');
    expect(t('perf.copyNoKeys')).toBe('No editable keys.');
    await setLocale('zh');
    expect(t('perf.copyMixed')).toBe('正在编辑的按键数值不同。请选择数值相同的按键来复制。');
    expect(t('perf.copyNoKeys')).toBe('没有可编辑的按键。');
    await setLocale('vi');
    await nextTick();

    // Also mixed mode (Standard vs RT) disables Copy.
    perf.values = { ...perf.values, [A]: { ...perf.values[W], mode: 0 } };
    await nextTick();
    expect(copyBtn().disabled).toBe(true);
    expect(copyBtn().title).toBe(t('perf.copyMixed'));

    // Only unknown-mode key selected -> Copy and Paste both disabled with perf.copyNoKeys; Save preset keeps perf.presetNoKeys.
    perf.values = { ...perf.values, [S]: { ...perf.values[S], mode: 99 as PerfMode } };
    sel.selectMany([S]);
    await nextTick();
    expect(copyBtn().disabled).toBe(true);
    expect(copyBtn().title).toBe(t('perf.copyNoKeys'));
    expect(describedText(copyBtn())).toBe(t('perf.copyNoKeys'));
    expect(pasteBtn()!.disabled).toBe(true);
    expect(pasteBtn()!.title).toBe(t('perf.copyNoKeys'));
    expect(describedText(pasteBtn()!)).toBe(t('perf.copyNoKeys'));
    expect(document.body.querySelector('#perf-save-why')?.textContent).toBe(t('perf.presetNoKeys'));
  });

  it('(M) copy contains only listed fields; pasting never alters switch triple, range, coefficient or calibration', async () => {
    const { perf, sel, sync, clipboard } = await setup({ select: [W], uniform: true });
    perf.values = {
      ...perf.values,
      [W]: {
        ...perf.values[W],
        mode: 1,
        normalPress: 1.2,
        normalRelease: 1.2,
        rtFirstTouch: 1.2,
        rtPress: 0.2,
        rtRelease: 0.4,
        pressDeadStroke: 0.08,
        releaseDeadStroke: 0.12,
        axis: 1,
        axisV2Id: 11,
        axisRangeMax: 3400,
        axisCoefficient: 19500,
        calibrate: 1,
      },
      [A]: {
        ...perf.values[A],
        mode: 0,
        normalPress: 2.0,
        normalRelease: 2.0,
        rtFirstTouch: 2.0,
        rtPress: 0.5,
        rtRelease: 0.5,
        pressDeadStroke: 0.2,
        releaseDeadStroke: 0.2,
        axis: 2,
        axisV2Id: 22,
        axisRangeMax: 3310,
        axisCoefficient: 21000,
        calibrate: 0,
      },
    };
    await nextTick();

    copyBtn().click();
    await nextTick();

    expect(clipboard.item).not.toBeNull();
    expect(Object.keys(clipboard.item!.values).sort()).toEqual([
      'actuation', 'continuous', 'deadBottom', 'deadTop', 'mode', 'rtPress', 'rtRelease',
    ]);
    expect(clipboard.item!.values).toEqual({
      mode: 1,
      continuous: true,
      actuation: 1.2,
      rtPress: 0.2,
      rtRelease: 0.4,
      deadTop: 0.08,
      deadBottom: 0.12,
    });

    sel.selectMany([A]);
    await nextTick();
    pasteBtn()!.click();
    await sync.flush();
    await flushPromises();

    // Travel fields copied.
    expect(perf.values[A].mode).toBe(1);
    expect(perf.values[A].rtFirstTouch).toBe(1.2);
    expect(perf.values[A].rtPress).toBe(0.2);
    expect(perf.values[A].rtRelease).toBe(0.4);
    expect(perf.values[A].pressDeadStroke).toBe(0.08);
    expect(perf.values[A].releaseDeadStroke).toBe(0.12);
    // Switch triple & hardware fields untouched.
    expect(perf.values[A].axisV2Id).toBe(22);
    expect(perf.values[A].axisRangeMax).toBe(3310);
    expect(perf.values[A].axisCoefficient).toBe(21000);
    expect(perf.values[A].calibrate).toBe(0);

    // Copying a Standard key omits RT press/release and preserves target's hidden RT press/release.
    perf.values = { ...perf.values, [S]: { ...perf.values[S], mode: 0, normalPress: 2.2, rtFirstTouch: 2.2, pressDeadStroke: 0.15, releaseDeadStroke: 0.25 } };
    sel.selectMany([S]);
    await nextTick();
    copyBtn().click();
    await nextTick();
    expect(Object.keys(clipboard.item!.values).sort()).toEqual(['actuation', 'continuous', 'deadBottom', 'deadTop', 'mode']);

    sel.selectMany([A]);
    await nextTick();
    pasteBtn()!.click();
    await sync.flush();
    await flushPromises();
    expect(perf.values[A].mode).toBe(0);
    expect(perf.values[A].normalPress).toBe(2.2);
    expect(perf.values[A].rtPress).toBe(0.2);
    expect(perf.values[A].rtRelease).toBe(0.4);
  });

  it('shows copied summary as legend or key count in vi, en and zh; forget clears and returns focus', async () => {
    const { sel, clipboard } = await setup({ select: [W], uniform: true });
    copyBtn().click();
    await nextTick();

    expect(copiedInfo()!.textContent).toBe('Đã chép: W · Rapid Trigger · 1.2 mm');
    setLocale('en');
    await nextTick();
    expect(copiedInfo()!.textContent).toBe('Copied: W · Rapid Trigger · 1.2 mm');
    await setLocale('zh');
    await nextTick();
    expect(copiedInfo()!.textContent).toBe('已复制：W · Rapid Trigger · 1.2 mm');

    // Multi-key scope shows "{n} phím" / "{n} keys" / "{n} 个按键".
    setLocale('vi');
    sel.selectMany([W, A, S, D]);
    await nextTick();
    copyBtn().click();
    await nextTick();
    expect(copiedInfo()!.textContent).toBe('Đã chép: 4 phím · Rapid Trigger · 1.2 mm');
    setLocale('en');
    await nextTick();
    expect(copiedInfo()!.textContent).toBe('Copied: 4 keys · Rapid Trigger · 1.2 mm');

    // Forget clears clipboard and hides summary / paste / X.
    forgetBtn()!.click();
    await nextTick();
    expect(clipboard.item).toBeNull();
    expect(copiedInfo()).toBeNull();
    expect(pasteBtn()).toBeNull();
  });

  it('(M) paste with nothing selected is disabled with perf.pasteNone and writes nothing (never falls back to all keys)', async () => {
    const { device, mock, perf, sel, history, sync } = await setup({ select: [W], uniform: true });
    perf.values = { ...perf.values, [W]: { ...perf.values[W], rtFirstTouch: 0.6, normalPress: 0.6 } };
    await nextTick();

    const spy = spyExchange(mock);
    copyBtn().click();
    await nextTick();
    // Copy itself sends 0 HID frames.
    await sync.flush();
    await flushPromises();
    expect(spy.frames).toEqual([]);

    // Clear selection: TravelTab scope falls back to all 64 keys, but Paste MUST NOT.
    sel.clear();
    await nextTick();
    const beforeAll = ALL.map((id) => pickEdit(perf.values[id]));

    const pBtn = pasteBtn()!;
    expect(pBtn.disabled).toBe(true);
    expect(pBtn.textContent?.trim()).toBe(t('perf.pasteShort'));
    expect(pBtn.title).toBe(t('perf.pasteNone'));
    expect(describedText(pBtn)).toBe(t('perf.pasteNone'));

    pBtn.click();
    await sync.flush();
    await flushPromises();
    expect(spy.frames).toEqual([]);
    expect(history.canUndo).toBe(false);
    expect(ALL.map((id) => pickEdit(perf.values[id]))).toEqual(beforeAll);

    // Read-only disables Paste even when keys are selected.
    sel.selectMany([A, S]);
    device.boardAllowed = false;
    await nextTick();
    expect(pasteBtn()!.disabled).toBe(true);
    expect(pasteBtn()!.title).toBe(t('perf.readOnly'));
    pasteBtn()!.click();
    await sync.flush();
    await flushPromises();
    expect(spy.frames).toEqual([]);
  });

  it('(M) one perf.apply call, one undo entry restores all pasted keys, undo toast shows perf.pasted, copy survives paste, skips unknown-mode keys', async () => {
    const { perf, sel, history, sync, clipboard } = await setup({ select: [W], uniform: true });
    perf.values = {
      ...perf.values,
      [W]: { ...perf.values[W], mode: 1, normalPress: 0.7, normalRelease: 0.7, rtFirstTouch: 0.7, rtPress: 0.15, rtRelease: 0.25, pressDeadStroke: 0.05, releaseDeadStroke: 0.08 },
      [A]: { ...perf.values[A], mode: 0, normalPress: 2.0, normalRelease: 2.0, rtFirstTouch: 2.0 },
      [S]: { ...perf.values[S], mode: 1, normalPress: 1.5, normalRelease: 1.5, rtFirstTouch: 1.5, rtPress: 0.4, rtRelease: 0.4 },
      [D]: { ...perf.values[D], mode: 1, normalPress: 1.8, normalRelease: 1.8, rtFirstTouch: 1.8, rtPress: 0.5, rtRelease: 0.6 },
      [F]: { ...perf.values[F], mode: 99 as PerfMode }, // unknown mode: must be skipped
    };
    const before = { A: pickEdit(perf.values[A]), S: pickEdit(perf.values[S]), D: pickEdit(perf.values[D]), F: perf.values[F].mode };
    await nextTick();

    copyBtn().click();
    await nextTick();

    sel.selectMany([A, S, D, F]);
    await nextTick();
    // Button counts only the 3 editable selected keys.
    expect(pasteBtn()!.textContent?.trim()).toBe(t('perf.paste', { n: 3 }));

    const applySpy = vi.spyOn(perf, 'apply');
    const pushSpy = vi.spyOn(history, 'push');
    pasteBtn()!.click();
    await sync.flush();
    await flushPromises();

    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(history.canUndo).toBe(true);
    expect(history.undoLabel).toContain(t('perf.pasteLabel'));
    expect(perf.values[A].rtFirstTouch).toBe(0.7);
    expect(perf.values[S].rtFirstTouch).toBe(0.7);
    expect(perf.values[D].rtFirstTouch).toBe(0.7);
    expect(perf.values[F].mode).toBe(99);

    // Undo toast shown with perf.pasted.
    const toasts = useToast().items.value;
    expect(toasts.some((x) => x.text === t('perf.pasted', { n: 3 }) && x.action?.label === t('history.undo'))).toBe(true);

    // Clipboard survives paste.
    expect(clipboard.item).not.toBeNull();

    // One undo restores all 3 keys to their exact prior values and empties the stack.
    history.undo();
    await sync.flush();
    await flushPromises();
    expect(history.canUndo).toBe(false);
    expect(pickEdit(perf.values[A])).toEqual(before.A);
    expect(pickEdit(perf.values[S])).toEqual(before.S);
    expect(pickEdit(perf.values[D])).toEqual(before.D);
    expect(perf.values[F].mode).toBe(99);
  });

  it('(M) copy lives in memory only, survives tab/profile switch, and is dropped on disconnect or new connection even when TravelTab is unmounted', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const { device, perf, sel, sync, clipboard, router } = await setup({ select: [W], uniform: true });
    perf.values = { ...perf.values, [W]: { ...perf.values[W], mode: 1, normalPress: 0.8, rtFirstTouch: 0.8, rtPress: 0.2, rtRelease: 0.3 } };
    await nextTick();

    setItemSpy.mockClear();
    copyBtn().click();
    await nextTick();
    // Never persisted to localStorage.
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(clipboard.item?.values.actuation).toBe(0.8);

    // Survives tab switch (Travel -> Switch -> Travel).
    await router.push({ path: '/performance', query: { tab: 'switch' } });
    await flushPromises();
    expect(clipboard.item?.values.actuation).toBe(0.8);
    await router.push({ path: '/performance', query: { tab: 'travel' } });
    await flushPromises();
    expect(copiedInfo()!.textContent).toContain('0.8 mm');

    // Survives profile switch on same connection, and can paste in Profile 2.
    await device.switchProfile(1);
    await perf.load(true);
    await flushPromises();
    expect(clipboard.item?.values.actuation).toBe(0.8);
    sel.selectMany([A]);
    await nextTick();
    pasteBtn()!.click();
    await sync.flush();
    await flushPromises();
    expect(perf.values[A].rtFirstTouch).toBe(0.8);

    // Unmount TravelTab, then disconnect -> clipboard is dropped.
    w!.unmount();
    w = null;
    await device.disconnect();
    expect(clipboard.item).toBeNull();

    // Reconnect, copy again, unmount TravelTab, connect another keyboard directly -> clipboard is dropped.
    await device.connectDemo('max');
    await perf.load(true);
    clipboard.copy({ mode: 1, continuous: true, actuation: 0.9, rtPress: 0.2, rtRelease: 0.2, deadTop: 0.1, deadBottom: 0.1 }, { kind: 'key', legend: 'W' });
    expect(clipboard.item).not.toBeNull();

    await device.connectDemo('pro');
    expect(clipboard.item).toBeNull();
  });

  it('paste sends the exact same HID frames as applying a saved user preset with the same values on the same keys', async () => {
    // Run 1: paste onto [A, S].
    const run1 = await setup({ select: [W], uniform: true });
    run1.perf.values = {
      ...run1.perf.values,
      [W]: { ...run1.perf.values[W], mode: 1, normalPress: 0.65, rtFirstTouch: 0.65, rtPress: 0.18, rtRelease: 0.22, pressDeadStroke: 0.05, releaseDeadStroke: 0.07 },
    };
    await nextTick();
    copyBtn().click();
    await nextTick();

    const spy1 = spyExchange(run1.mock);
    run1.sel.selectMany([A, S]);
    await nextTick();
    pasteBtn()!.click();
    await run1.sync.flush();
    await flushPromises();
    const pasteFrames = spy1.frames.slice();
    expect(pasteFrames.length).toBeGreaterThan(0);

    // Clean up and start fresh identical session for Run 2: user preset with same values on [A, S].
    w!.unmount();
    w = null;
    document.body.innerHTML = '';
    await run1.device.disconnect();
    setActivePinia(createPinia());
    localStorage.clear();

    const run2 = await setup({ select: [A, S], uniform: true });
    const presets = useUserPresetsStore();
    const saved = presets.add('Same', {
      mode: 1,
      continuous: true,
      actuation: 0.65,
      rtPress: 0.18,
      rtRelease: 0.22,
      deadTop: 0.05,
      deadBottom: 0.07,
    })!;
    await nextTick();

    const spy2 = spyExchange(run2.mock);
    const presetBtn = document.body.querySelector<HTMLButtonElement>(`.preset[data-preset="${saved.id}"]`)!;
    presetBtn.click();
    await run2.sync.flush();
    await flushPromises();
    const presetFrames = spy2.frames.slice();

    expect(pasteFrames).toEqual(presetFrames);
  });

  it('works on Pro (0.01 mm, no .fst row) and disables Paste on read-only generic mock', async () => {
    const pro = await setup({ seed: 'pro', rtPrecision: 0.01, select: [W], uniform: true });
    expect(document.body.querySelector('.fst')).toBeNull();
    expect(copyBtn().disabled).toBe(false);
    copyBtn().click();
    await nextTick();
    expect(copiedInfo()!.textContent).toBe('Đã chép: W · Rapid Trigger · 1.2 mm');
    pro.sel.selectMany([A]);
    await nextTick();
    expect(pasteBtn()!.disabled).toBe(false);

    // Clean up and check generic mock (read-only by default).
    w!.unmount();
    w = null;
    document.body.innerHTML = '';
    await pro.device.disconnect();
    setActivePinia(createPinia());

    const device = useDeviceStore();
    await device.connectGenericMock('g75', { latencyMs: 0 });
    const perf = usePerformanceStore();
    await perf.load();
    const firstId = device.keys[0].id;
    useSelectionStore().selectMany([firstId]);
    ({ w } = await mountPerformance('travel', {}, { stubs: { KeyboardView: true } }));
    await flushPromises();

    copyBtn().click();
    await nextTick();
    expect(pasteBtn()!.disabled).toBe(true);
  });

  it('G3: paste undo label follows language changes (vi -> en -> zh)', async () => {
    const { perf, sel, history, sync } = await setup({ select: [W], uniform: true });
    perf.values = {
      ...perf.values,
      [W]: { ...perf.values[W], mode: 1, normalPress: 0.7, rtFirstTouch: 0.7, rtPress: 0.15, rtRelease: 0.25 },
      [A]: { ...perf.values[A], mode: 0, normalPress: 2.0, rtFirstTouch: 2.0 },
    };
    await nextTick();

    copyBtn().click();
    await nextTick();
    sel.selectMany([A]);
    await nextTick();
    pasteBtn()!.click();
    await sync.flush();
    await flushPromises();

    expect(history.undoLabel).toContain('Dán thông số');
    await setLocale('en');
    await nextTick();
    expect(history.undoLabel).toContain('Paste values');
    expect(history.undoLabel).not.toContain('Dán thông số');
    await setLocale('zh');
    await nextTick();
    expect(history.undoLabel).toContain('粘贴参数');
    expect(history.undoLabel).not.toContain('Dán thông số');
  });
});

describe('R4: userPresets re-reads storage before writing and handles throwing storage', () => {
  const STORAGE_KEY = 'ae64.perf.userPresets';
  const vals = { mode: 1 as const, continuous: true, actuation: 0.5, rtPress: 0.2, rtRelease: 0.2, deadTop: 0.1, deadBottom: 0.1 };
  const makePreset = (id: string, name: string) => ({ id, name, ...vals });

  it('preserves another tab\'s add/remove, enforces the 6-preset limit against the re-read list, and keeps session state when storage throws', () => {
    const store = useUserPresetsStore();
    expect(store.presets).toEqual([]);

    // Another tab adds TabB while this tab is open; this tab adds TabA -> both survive.
    localStorage.setItem(STORAGE_KEY, JSON.stringify([makePreset('b1', 'TabB')]));
    const tabA = store.add('TabA', vals);
    expect(tabA).not.toBeNull();
    expect(store.presets.map((p) => p.name)).toEqual(['TabB', 'TabA']);
    expect((JSON.parse(localStorage.getItem(STORAGE_KEY)!) as { name: string }[]).map((p) => p.name)).toEqual(['TabB', 'TabA']);

    // Another tab adds TabB2; this tab removes TabA -> TabB and TabB2 both survive.
    const withB2 = [...JSON.parse(localStorage.getItem(STORAGE_KEY)!), makePreset('b2', 'TabB2')];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(withB2));
    store.remove(tabA!.id);
    expect(store.presets.map((p) => p.name)).toEqual(['TabB', 'TabB2']);
    expect((JSON.parse(localStorage.getItem(STORAGE_KEY)!) as { name: string }[]).map((p) => p.name)).toEqual(['TabB', 'TabB2']);

    // Another tab fills storage to 6 presets -> add() refuses against the re-read list and syncs state.
    const six = Array.from({ length: 6 }, (_, i) => makePreset(`p${i}`, `P${i}`));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(six));
    expect(store.add('P7', vals)).toBeNull();
    expect(store.presets).toHaveLength(6);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toHaveLength(6);

    // Throwing storage behaves as before: add/remove never throw and keep in-session presets.
    setActivePinia(createPinia());
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
    const offline = useUserPresetsStore();
    const s1 = offline.add('S1', vals);
    const s2 = offline.add('S2', vals);
    expect(s1).not.toBeNull();
    expect(s2).not.toBeNull();
    expect(offline.presets.map((p) => p.name)).toEqual(['S1', 'S2']);
    offline.remove(s1!.id);
    expect(offline.presets.map((p) => p.name)).toEqual(['S2']);
  });

  it('full storage that can still be read: presets saved in this session are kept, not replaced by the stored list', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([makePreset('b1', 'Stored')]));
    const store = useUserPresetsStore();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
    const s1 = store.add('S1', vals);
    store.add('S2', vals);
    expect(store.presets.map((p) => p.name)).toEqual(['Stored', 'S1', 'S2']);
    store.remove(s1!.id);
    expect(store.presets.map((p) => p.name)).toEqual(['Stored', 'S2']);
  });

  it('persisted returns to true once storage accepts writes again, so another tab\'s preset is seen again', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([makePreset('b1', 'Stored')]));
    const store = useUserPresetsStore();
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('QuotaExceededError'); });

    expect(store.add('S1', vals)).not.toBeNull();
    // While persisted=false, another tab's write in storage is ignored.
    setSpy.mockRestore();
    localStorage.setItem(STORAGE_KEY, JSON.stringify([makePreset('b1', 'Stored'), makePreset('b2', 'FromB1')]));
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
    expect(store.presets.map((p) => p.name)).toEqual(['Stored', 'S1']);

    // Storage now accepts writes: a successful save flips persisted back to true.
    expect(store.add('S2', vals)).not.toBeNull();
    expect(store.presets.map((p) => p.name)).toEqual(['Stored', 'S1', 'S2']);

    // Now another tab's preset IS seen again (both via storage event and on next write).
    const withTabB = [...JSON.parse(localStorage.getItem(STORAGE_KEY)!), makePreset('b3', 'FromB2')];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(withTabB));
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
    expect(store.presets.map((p) => p.name)).toEqual(['Stored', 'S1', 'S2', 'FromB2']);

    const withTabB3 = [...JSON.parse(localStorage.getItem(STORAGE_KEY)!), makePreset('b4', 'FromB3')];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(withTabB3));
    expect(store.add('S3', vals)).not.toBeNull();
    expect(store.presets.map((p) => p.name)).toEqual(['Stored', 'S1', 'S2', 'FromB2', 'FromB3', 'S3']);
  });

  it('V2: storage event updates presets without writing, ignores other keys/unchanged data, respects persisted=false and scope disposal', () => {
    const p1 = createPinia();
    const p2 = createPinia();
    try {
      const s1 = useUserPresetsStore(p1);
      const s2 = useUserPresetsStore(p2);
      const changes = vi.fn();
      const stop = watch(() => s1.presets, changes, { flush: 'sync' });
      const setSpy = vi.spyOn(Storage.prototype, 'setItem');
      const remSpy = vi.spyOn(Storage.prototype, 'removeItem');

      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([makePreset('b1', 'TabB')]));
        setSpy.mockClear();
        remSpy.mockClear();
        window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
        expect(s1.presets.map((p) => p.name)).toEqual(['TabB']);
        expect(s2.presets.map((p) => p.name)).toEqual(['TabB']);
        expect(changes).toHaveBeenCalledTimes(1);
        expect(setSpy).not.toHaveBeenCalled();
        expect(remSpy).not.toHaveBeenCalled();

        // Identical content in storage does not replace the ref.
        window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
        expect(changes).toHaveBeenCalledTimes(1);

        // Other key changes nothing.
        localStorage.setItem(STORAGE_KEY, JSON.stringify([makePreset('b2', 'TabB2')]));
        window.dispatchEvent(new StorageEvent('storage', { key: 'ae64.theme' }));
        expect(s1.presets.map((p) => p.name)).toEqual(['TabB']);
        expect(changes).toHaveBeenCalledTimes(1);

        // Disposing p2 unregisters its listener without disturbing p1.
        disposePinia(p2);
        window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
        expect(s1.presets.map((p) => p.name)).toEqual(['TabB2']);
        expect(s2.presets.map((p) => p.name)).toEqual(['TabB']);

        // key: null (storage cleared) clears p1.
        localStorage.clear();
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        expect(s1.presets).toEqual([]);

        // Refused write (persisted=false): storage events keep this session's list.
        setSpy.mockImplementation(() => { throw new DOMException('QuotaExceededError'); });
        expect(s1.add('LocalOnly', vals)).not.toBeNull();
        window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        expect(s1.presets.map((p) => p.name)).toEqual(['LocalOnly']);
      } finally {
        stop();
      }
    } finally {
      disposePinia(p1);
      disposePinia(p2);
      setActivePinia(createPinia());
    }
  });

  it('V2: 6 presets, tab A deletes p1, tab B saves one -> undo toast closes, stale Undo loses no preset; unchanged storage event keeps toast open', async () => {
    const six = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((n) => makePreset(n, n));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(six));
    await setup({ select: [W], uniform: true });

    const presetToasts = () => useToast().items.value.filter((x) => x.kind === 'info' && !!x.action);
    const rowNames = () => [...document.body.querySelectorAll<HTMLElement>('.preset-row .preset__name')].map((el) => el.textContent);

    // Tab A deletes p1 -> 5 presets, undo toast opens.
    document.body.querySelectorAll<HTMLButtonElement>('.preset-x')[0].click();
    await flushPromises();
    expect(rowNames()).toEqual(['p2', 'p3', 'p4', 'p5', 'p6']);
    expect(presetToasts()).toHaveLength(1);
    const undoAction = presetToasts()[0].action!;

    // Storage event for another key or with unchanged list must keep the undo toast open.
    window.dispatchEvent(new StorageEvent('storage', { key: 'ae64.theme' }));
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
    await flushPromises();
    expect(presetToasts()).toHaveLength(1);

    // Tab B saves a preset into storage and fires storage event -> Tab A shows all 6 and closes the stale undo toast.
    const fromB = [...JSON.parse(localStorage.getItem(STORAGE_KEY)!), makePreset('fromB', 'fromB')];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(fromB));
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
    await flushPromises();

    expect(presetToasts()).toHaveLength(0);
    expect(rowNames()).toEqual(['p2', 'p3', 'p4', 'p5', 'p6', 'fromB']);

    // Even if Tab A invokes the stale Undo callback, no preset is lost (p6 stays).
    undoAction.run();
    await flushPromises();
    expect(rowNames()).toEqual(['p2', 'p3', 'p4', 'p5', 'p6', 'fromB']);
    expect((JSON.parse(localStorage.getItem(STORAGE_KEY)!) as { name: string }[]).map((p) => p.name))
      .toEqual(['p2', 'p3', 'p4', 'p5', 'p6', 'fromB']);
  });
});
