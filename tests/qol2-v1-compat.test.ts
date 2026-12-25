// End-to-end compatibility for real version 1 backup files produced by the old Diagnostics exporter
// (Max and Pro fixtures), plus the pending-sync-flush ordering guarantee on boardOps.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { PHYSICAL_KEYS } from '../src/protocol';
import { routes } from '../src/router';
import { parseBackup } from '../src/lib/boardBackup';
import { planBoard, type Selection } from '../src/lib/boardPlan';
import { useBoardFlowStore } from '../src/stores/boardFlow';
import { useBoardOpsStore } from '../src/stores/boardOps';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { BoardRunMock } from './helpers/boardRunMock';

const V1_MAX_JSON = readFileSync(resolve('tests/fixtures/v1-backup-max.json'), 'utf8');
const V1_PRO_JSON = readFileSync(resolve('tests/fixtures/v1-backup-pro.json'), 'utf8');

const keyByName = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!;

const mounted: VueWrapper[] = [];
let restoreVis: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function toastTexts(): string[] {
  return useToast().items.value.map((x) => x.text);
}

function dialogPanel(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('.dlg__panel');
}

function pickJsonFile(w: VueWrapper, json: string, name = 'v1-backup.json'): void {
  const input = w.get<HTMLInputElement>('[data-test="bk-file-input"]').element;
  const file = new File([json], name, { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(json) });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
}

async function mountProfilesWith(seed: 'max' | 'pro') {
  const pinia = createPinia();
  setActivePinia(pinia);
  const device = useDeviceStore();
  const mock = new BoardRunMock({ seed });
  await device.adoptFromFirmware(mock, true, seed);
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/profiles');
  await router.isReady();
  const w = mount(ProfilesPage, { global: { plugins: [router, pinia] }, attachTo: document.body });
  mounted.push(w);
  await flushPromises();
  const perf = usePerformanceStore();
  await vi.waitFor(() => expect(perf.loading).toBe(false), { timeout: 10000, interval: 5 });
  await flushPromises();
  return { w, mock, device, ops: useBoardOpsStore(), flow: useBoardFlowStore() };
}

beforeEach(() => {
  restoreVis = pauseProfilePoll();
  localStorage.clear();
  setLocale('en');
  clearToasts();
});

afterEach(async () => {
  for (const w of mounted.splice(0)) w.unmount();
  try {
    const dev = useDeviceStore();
    if (dev.transport) await dev.disconnect({ flush: false });
  } catch {
    // ignore
  }
  restoreVis?.();
  restoreVis = null;
  document.body.innerHTML = '';
  clearToasts();
  vi.restoreAllMocks();
  localStorage.clear();
  vi.useRealTimers();
});

describe('QOL-2 real v1 backup fixtures (Max and Pro) end-to-end restore', () => {
  it('restores the real Max v1 fixture end to end (RAM and flash) and refuses the Pro fixture with 0 frames', async () => {
    const { w, mock, ops, flow } = await mountProfilesWith('max');

    // Pro fixture refused before reading the keyboard (0 HID frames).
    mock.resetCounters();
    pickJsonFile(w, V1_PRO_JSON, 'ae64max-pro-v1.json');
    await vi.waitFor(() => expect(toastTexts()).toContain(t('bk.err.board')), { timeout: 10000, interval: 5 });
    expect(dialogPanel()).toBeNull();
    expect(mock.outLog).toHaveLength(0);
    clearToasts();

    // Max v1 fixture opens with the v1 slot selector defaulting to active profile (0).
    pickJsonFile(w, V1_MAX_JSON, 'ae64max-max-v1.json');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel = dialogPanel()!;
    const select = panel.querySelector<HTMLSelectElement>('[data-test="bk-v1-slot"]')!;
    expect(select).not.toBeNull();
    expect(select.value).toBe('0');
    expect(panel.querySelector('[data-test="bk-row-macros"]')).not.toBeNull();
    expect(panel.querySelector('[data-test="bk-row-settings"]')).not.toBeNull();

    // Confirm and wait for full restore.
    panel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => {
      expect(flow.dialogOpen).toBe(false);
      expect(ops.phase).toBe('idle');
    }, { timeout: 15000, interval: 5 });
    await flushPromises();
    expect(toastTexts().some((txt) => txt.startsWith('Restored:'))).toBe(true);

    // Check every restored section in RAM, then replug and check flash too.
    const q = keyByName('Q');
    const wKey = keyByName('W');
    const a = keyByName('A');
    const d = keyByName('D');
    for (const stage of ['ram', 'flash'] as const) {
      if (stage === 'flash') mock.simulateReplug();
      const snap = mock.snapshotBoard('ram');
      const p0 = snap.profiles[0];
      expect(p0.name, stage).toBe('V1 Max');
      expect(p0.keymap[0][q.id], stage).toBe(0x0005);
      expect(p0.keymap[1][wKey.id], stage).toBe(0x0006);
      expect(p0.travel[wKey.id].mode, stage).toBe(1);
      expect(p0.travel[wKey.id].normalPress, stage).toBeCloseTo(0.8, 3);
      expect(p0.travel[wKey.id].rtFirstTouch, stage).toBeCloseTo(0.4, 3);
      expect(p0.travel[wKey.id].rtPress, stage).toBeCloseTo(0.15, 3);
      expect(p0.travel[wKey.id].rtRelease, stage).toBeCloseTo(0.15, 3);
      expect(p0.advanced[a.id].type, stage).toBe('SOCD');
      expect(p0.advanced[d.id].type, stage).toBe('SOCD');
      expect(p0.lighting[0].base.brightness, stage).toBe(40);
      expect(p0.lighting[0].base.speed, stage).toBe(60);
      expect(p0.lighting[0].base.openMode, stage).toBe(3);
      expect(p0.lighting[0].leds[0], stage).toMatchObject({ r: 12, g: 180, b: 240, custom: true });
      expect(snap.macros![0].meta.valid, stage).toBe(true);
      expect(snap.macros![0].actions, stage).toEqual([
        { keycode: 0x0004, down: true, delay: 25 },
        { keycode: 0x0004, down: false, delay: 10 },
      ]);
      expect(snap.settings.rgbSleep, stage).toBe(15);
      expect(snap.settings.shakeOptimization, stage).toBe(false);
    }
  });

  it('restores the real Pro v1 fixture end to end into a chosen slot (RAM and flash) and refuses the Max fixture with 0 frames', async () => {
    const { w, mock, ops, flow } = await mountProfilesWith('pro');

    // Max fixture refused on Pro with 0 HID frames.
    mock.resetCounters();
    pickJsonFile(w, V1_MAX_JSON, 'ae64max-max-v1.json');
    await vi.waitFor(() => expect(toastTexts()).toContain(t('bk.err.board')), { timeout: 10000, interval: 5 });
    expect(dialogPanel()).toBeNull();
    expect(mock.outLog).toHaveLength(0);
    clearToasts();

    // Pro v1 fixture (originally exported from profile 1) opens with slot selector defaulting to active slot 0;
    // pick slot 2 in the selector so cross-slot v1 restore is proven too!
    pickJsonFile(w, V1_PRO_JSON, 'ae64max-pro-v1.json');
    await vi.waitFor(() => expect(dialogPanel()).not.toBeNull(), { timeout: 10000, interval: 5 });
    const panel = dialogPanel()!;
    const select = panel.querySelector<HTMLSelectElement>('[data-test="bk-v1-slot"]')!;
    expect(select.value).toBe('0');
    select.value = '2';
    select.dispatchEvent(new Event('change'));
    await nextTick();
    expect(panel.querySelector('[data-test="bk-row-profile-2"]')).not.toBeNull();

    panel.querySelector<HTMLButtonElement>('[data-test="board-confirm"]')!.click();
    await vi.waitFor(() => {
      expect(flow.dialogOpen).toBe(false);
      expect(ops.phase).toBe('idle');
    }, { timeout: 15000, interval: 5 });
    await flushPromises();
    expect(toastTexts().some((txt) => txt.startsWith('Restored:'))).toBe(true);

    const e = keyByName('E');
    const s = keyByName('S');
    const a = keyByName('A');
    const d = keyByName('D');
    for (const stage of ['ram', 'flash'] as const) {
      if (stage === 'flash') mock.simulateReplug();
      const snap = mock.snapshotBoard('ram');
      const p2 = snap.profiles[2];
      expect(p2.name, stage).toBe('V1 Pro');
      expect(p2.keymap[0][e.id], stage).toBe(0x0009);
      expect(p2.travel[s.id].mode, stage).toBe(1);
      expect(p2.travel[s.id].normalPress, stage).toBeCloseTo(1.0, 3);
      expect(p2.travel[s.id].rtFirstTouch, stage).toBeCloseTo(0.5, 3);
      expect(p2.travel[s.id].rtPress, stage).toBeCloseTo(0.2, 3);
      expect(p2.travel[s.id].rtRelease, stage).toBeCloseTo(0.2, 3);
      expect(p2.advanced[a.id].type, stage).toBe('RS');
      expect(p2.advanced[d.id].type, stage).toBe('RS');
      expect(p2.lighting[0].base.brightness, stage).toBe(30);
      expect(p2.lighting[0].base.speed, stage).toBe(50);
      expect(snap.macros![1].meta.valid, stage).toBe(true);
      expect(snap.macros![1].actions, stage).toEqual([
        { keycode: 0x0005, down: true, delay: 20 },
        { keycode: 0x0005, down: false, delay: 15 },
      ]);
      expect(snap.settings.rgbSleep, stage).toBe(5);
      expect(snap.settings.shakeOptimization, stage).toBe(true);
    }
  });

  it('flushes a pending queued edit before boardOps.run writes (exact order [1.1, 1.6]) and clears history', async () => {
    setActivePinia(createPinia());
    const device = useDeviceStore();
    const mock = new BoardRunMock({ seed: 'max' });
    await device.adoptFromFirmware(mock, true, 'max');
    const ops = useBoardOpsStore();
    const perf = usePerformanceStore();
    const history = useHistoryStore();
    const sync = useSyncStore();

    await perf.load();
    const wKey = keyByName('W');

    // Prepare a parsed v1 source whose W normalPress is 1.6 mm.
    const read1 = await ops.read();
    expect(read1.code).toBe('done');
    if (read1.code !== 'done') return;
    const rawV1 = JSON.parse(V1_MAX_JSON);
    rawV1.performance[wKey.id] = { ...rawV1.performance[wKey.id], normalPress: 1.6, normalRelease: 1.6 };
    const parsed = parseBackup(JSON.stringify(rawV1), read1.ctx);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: true }], macros: false, settings: false };
    const planned = planBoard(parsed.source, read1.board, sel, read1.ctx);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;

    // Enqueue a pending perf edit on W (1.1 mm) and record every setPerformance call on W.
    perf.apply([wKey.id], () => ({ normalPress: 1.1 }), 'edit W');
    expect(sync.state).toBe('pending');
    expect(history.canUndo).toBe(true);

    const wWrites: number[] = [];
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementation((pos, p) => {
      if (pos.row === wKey.row && pos.col === wKey.col) {
        wWrites.push(Math.round(p.normalPress * 10) / 10);
      }
      return origSetPerf(pos, p);
    });

    const res = await ops.run(parsed.source, sel, planned.plan, 'restore');
    expect(res.code).toBe('done');
    const stateAfter = sync.state;
    await sync.flush();

    // Pending edit landed first (1.1), then restore wrote (1.6), and nothing landed after it.
    expect(wWrites).toEqual([1.1, 1.6]);
    expect(stateAfter).toBe('saved');
    expect(perf.values[wKey.id].normalPress).toBeCloseTo(1.6, 3);
    expect((await mock.getPerformance(wKey)).normalPress).toBeCloseTo(1.6, 3);
    expect(history.canUndo).toBe(false);
  });
});
