// QOL-1 items 7a, 7b, 7c: keymap default codes in store, changed-key mark & contrast, Back to default for selected keys.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import KeymapPage from '../src/pages/KeymapPage.vue';
import KeyboardView from '../src/components/keyboard/KeyboardView.vue';
import SelectionBar from '../src/components/keyboard/SelectionBar.vue';
import type { LegendItem } from '../src/components/keyboard/SelectionBar.vue';
import { GenericMockTransport, MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { useSettingsStore } from '../src/stores/settings';
import { useSelectionStore } from '../src/stores/selection';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { isProfilePoll } from './helpers/profilePoll';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30_000 });

class StubResizeObserver {
  constructor(private cb?: (e: unknown[]) => void) {}
  observe() { this.cb?.([{ contentRect: { width: 1100 } }]); }
  unobserve() {}
  disconnect() {}
}

class FastMockTransport extends MockTransport {
  protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
    return Promise.resolve(this.handle(Array.from(frame)));
  }
}

const pinias = createPiniaTracker();
let activeWrapper: VueWrapper | null = null;

const keyByName = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!;
const keyByPos = (row: number, col: number) => PHYSICAL_KEYS.find((k) => k.row === row && k.col === col)!;
const hexPrefix = (bytes: ArrayLike<number>, n = 3) =>
  Array.from(bytes).slice(0, n).map((b) => b.toString(16).padStart(2, '0')).join(' ');

function captureOut(mock: MockTransport): string[] {
  const out: string[] = [];
  mock.onPacketRaw((dir, bytes) => {
    if (dir === 'out' && !isProfilePoll(bytes)) out.push(hexPrefix(bytes, 4));
  });
  return out;
}

async function connectAe64(keymapBanks = false): Promise<MockTransport> {
  const mock = new FastMockTransport({ keymapBanks, latencyMs: 0 });
  const device = useDeviceStore();
  await device.adoptFromFirmware(mock, true);
  return mock;
}

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/keymap', component: KeymapPage }, { path: '/', component: { template: '<i />' } }],
  });
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('until: timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function mountKeymapPage(): Promise<VueWrapper> {
  const router = makeRouter();
  await router.push('/keymap');
  await router.isReady();
  activeWrapper = mount(KeymapPage, { global: { plugins: [router] }, attachTo: document.body });
  await flushPromises();
  const device = useDeviceStore();
  const keymap = useKeymapStore();
  await until(() => !keymap.loading && keymap.loadedProfile === device.activeProfile);
  await nextTick();
  return activeWrapper;
}

async function waitDefaultsLoaded(expectedKeys = 64): Promise<void> {
  const keymap = useKeymapStore();
  await until(() =>
    Object.keys(keymap.defaults[0]).length >= expectedKeys
    && Object.keys(keymap.defaults[3]).length >= expectedKeys);
  await nextTick();
}

beforeEach(() => {
  localStorage.clear();
  pinias.freshPinia();
  setLocale('vi');
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  fakeProfilePollInterval();
  useToast().items.value = [];
});

afterEach(async () => {
  activeWrapper?.unmount();
  activeWrapper = null;
  document.body.innerHTML = '';
  useToast().items.value = [];
  await pinias.disconnectAll();
  await flushPromises();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ----------------------------------------------------------------- 7a: Store defaults & background read

describe('7a. Default codes in keymap store', () => {
  it('keymap.load() alone sends no 03 06 reads; loadDefaults() reads 4 layers x rows, one row per transport call', async () => {
    const mock = await connectAe64();
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const frames = captureOut(mock);

    await keymap.load();
    expect(frames.filter((f) => f.startsWith('03 06 '))).toHaveLength(0);
    expect(Object.keys(keymap.defaults[0])).toHaveLength(0);

    const withTransport = vi.spyOn(device, 'withTransport');
    await keymap.loadDefaults();

    // 20 getDefaultKeymapRow (reusing loadedMode from keymap.load()), each in its own withTransport call
    const defFrames = frames.filter((f) => f.startsWith('03 06 '));
    expect(defFrames).toHaveLength(4 * device.rows.length);
    expect(withTransport.mock.calls.length).toBe(4 * device.rows.length);
    expect(keymap.defaults[0][keyByName('Caps').id]).toBe(0x39);
    expect(keymap.defaults[1][keyByPos(1, 1).id]).toBe(0x0001); // MockTransport factory defaults on Fn1 are Transparent
  });

  it.each([true, false])('system mode change drops defaults, rereads them, and ignores a late row (keymapBanks=%s)', async (keymapBanks) => {
    const mock = await connectAe64(keymapBanks);
    const settings = useSettingsStore();
    const keymap = useKeymapStore();
    const sync = useSyncStore();
    await settings.load();
    await keymap.load();

    // Pause one mode-0 default row mid-flight, then switch system mode to macOS (1).
    const origDefRow = MockTransport.prototype.getDefaultKeymapRow;
    let releaseLate!: () => void;
    const lateGate = new Promise<void>((r) => { releaseLate = r; });
    let hitGate!: () => void;
    const gateHit = new Promise<void>((r) => { hitGate = r; });
    let blockedOnce = false;
    const defSpy = vi.spyOn(mock, 'getDefaultKeymapRow').mockImplementation(async function (this: MockTransport, sys, layer, row) {
      if (!blockedOnce && layer === 0 && row === 5) {
        blockedOnce = true;
        const stale = await origDefRow.call(mock, sys, layer, row);
        hitGate();
        await lateGate;
        return stale;
      }
      return origDefRow.call(mock, sys, layer, row);
    });

    const staleDefaultsP = keymap.loadDefaults();
    await gateHit;
    expect(keymap.defaults[0][keyByPos(5, 1).id]).toBeUndefined(); // row 5 not written yet

    settings.setSystemMode(1);
    const flushP = sync.flush();
    // Mode write calls forgetBank() -> defaults cleared immediately.
    await flushP;
    await until(() => !keymap.loading);
    expect(keymap.defaults[0]).toEqual({});

    // Release the late mode-0 row 5 AFTER mode switched to macOS: must NOT pollute defaults!
    releaseLate();
    await staleDefaultsP;
    expect(keymap.defaults[0][keyByPos(5, 1).id]).toBeUndefined();

    // Now read defaults for macOS (mode 1): rereads with sys=1; when keymapBanks=true LWin/LAlt are swapped.
    defSpy.mockClear();
    await keymap.loadDefaults();
    expect(defSpy.mock.calls.length).toBe(20);
    expect(defSpy.mock.calls.every(([sys]) => sys === 1)).toBe(true);
    expect(keymap.defaults[0][keyByPos(5, 1).id]).toBe(keymapBanks ? 0xe2 : 0xe3);
    expect(keymap.defaults[0][keyByPos(5, 2).id]).toBe(keymapBanks ? 0xe3 : 0xe2);
  });

  it('a silent row leaves its keys unknown with no error on screen and is not retried endlessly', async () => {
    const mock = await connectAe64();
    const keymap = useKeymapStore();
    await keymap.load();

    const origDefRow = MockTransport.prototype.getDefaultKeymapRow;
    const spy = vi.spyOn(mock, 'getDefaultKeymapRow').mockImplementation(async function (this: MockTransport, sys, layer, row) {
      if (layer === 0 && row === 2) throw new Error('timeout');
      return origDefRow.call(mock, sys, layer, row);
    });

    await keymap.loadDefaults();

    // Row 2 keys (Q, W, E, ...) stay unknown; other rows are populated.
    expect(keymap.defaults[0][keyByName('W').id]).toBeUndefined();
    expect(keymap.defaults[0][keyByName('Esc').id]).toBe(0x29);
    expect(keymap.defaults[0][keyByName('Caps').id]).toBe(0x39);
    expect(keymap.loadError).toBeNull();
    expect(useToast().items.value).toHaveLength(0);

    // Calling loadDefaults() again on the same connection & mode does not retry the silent row.
    const callsAfterFirst = spy.mock.calls.length;
    await keymap.loadDefaults();
    expect(spy.mock.calls.length).toBe(callsAfterFirst);
  });

  it('disconnect in the middle stops cleanly with no further frames and clears defaults', async () => {
    const mock = await connectAe64();
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    await keymap.load();

    const origDefRow = MockTransport.prototype.getDefaultKeymapRow;
    let releaseRow!: () => void;
    const gate = new Promise<void>((r) => { releaseRow = r; });
    let entered!: () => void;
    const rowEntered = new Promise<void>((r) => { entered = r; });
    const spy = vi.spyOn(mock, 'getDefaultKeymapRow').mockImplementation(async function (this: MockTransport, sys, layer, row) {
      if (layer === 0 && row === 2) {
        entered();
        await gate;
        throw new Error('disconnected');
      }
      return origDefRow.call(mock, sys, layer, row);
    });

    const p = keymap.loadDefaults();
    await rowEntered;
    const callsAtDisconnect = spy.mock.calls.length;
    await device.disconnect({ flush: false });
    releaseRow();
    await p;

    expect(spy.mock.calls.length).toBe(callsAtDisconnect);
    expect(keymap.defaults[0]).toEqual({});
    expect(keymap.loadError).toBeNull();
  });

  it('a save during the background read runs between rows and is not delayed behind the whole read', async () => {
    const mock = await connectAe64();
    const keymap = useKeymapStore();
    const sync = useSyncStore();
    await keymap.load();

    const frames = captureOut(mock);
    const origDefRow = MockTransport.prototype.getDefaultKeymapRow;
    let releaseRow1!: () => void;
    const gate = new Promise<void>((r) => { releaseRow1 = r; });
    let row1Hit!: () => void;
    const row1Entered = new Promise<void>((r) => { row1Hit = r; });
    vi.spyOn(mock, 'getDefaultKeymapRow').mockImplementation(async function (this: MockTransport, sys, layer, row) {
      if (layer === 0 && row === 1) {
        row1Hit();
        await gate;
      }
      return origDefRow.call(mock, sys, layer, row);
    });

    const defP = keymap.loadDefaults();
    await row1Entered;

    // Enqueue and flush a save while row 1 of defaults is in flight.
    const wKey = keyByName('W');
    keymap.applyKeycode([wKey.id], 0x0004); // A
    const flushP = sync.flush();
    releaseRow1();
    await flushP;
    await defP;

    const idxWrite = frames.findIndex((f) => f.startsWith('03 04 '));
    const defIndices = frames.map((f, i) => (f.startsWith('03 06 ') ? i : -1)).filter((i) => i >= 0);
    expect(idxWrite).toBeGreaterThan(-1);
    expect(defIndices).toHaveLength(20);
    // The write landed well before the rest of the 20 default rows finished (right after row 1).
    expect(idxWrite).toBeLessThan(defIndices[2]);
  });

  it('a profile switch does not reread defaults', async () => {
    const mock = await connectAe64();
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    await mountKeymapPage();
    await waitDefaultsLoaded();

    const frames = captureOut(mock);
    await device.switchProfile(1);
    await until(() => !keymap.loading && keymap.loadedProfile === 1);
    // Allow any rAF to run if one were wrongly scheduled to send frames.
    await new Promise((r) => setTimeout(r, 30));
    expect(frames.filter((f) => f.startsWith('03 06 '))).toHaveLength(0);
    expect(keymap.defaults[0][keyByName('Caps').id]).toBe(0x39);
  });

  it('G1: leaving KeymapPage stops the background defaults read; returning resumes the rest', async () => {
    const mock = await connectAe64();
    const keymap = useKeymapStore();
    const origDefRow = MockTransport.prototype.getDefaultKeymapRow;
    let releaseRow2!: () => void;
    const row2Gate = new Promise<void>((r) => { releaseRow2 = r; });
    let hitRow2!: () => void;
    const row2Reached = new Promise<void>((r) => { hitRow2 = r; });
    let gated = false;
    const defSpy = vi.spyOn(mock, 'getDefaultKeymapRow').mockImplementation(async function (this: MockTransport, sys, layer, row) {
      if (!gated && layer === 0 && row === 2) {
        gated = true;
        hitRow2();
        await row2Gate;
      }
      return origDefRow.call(mock, sys, layer, row);
    });

    const router = makeRouter();
    await router.push('/keymap');
    await router.isReady();
    activeWrapper = mount({ template: '<RouterView />' }, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();
    await row2Reached;

    const callsBeforeLeave = defSpy.mock.calls.length;
    expect(callsBeforeLeave).toBe(2);

    // Leave the Keymap page while row 2 is in flight -> onBeforeUnmount stops the background read.
    await router.push('/');
    await flushPromises();
    releaseRow2();
    await flushPromises();
    await new Promise((r) => setTimeout(r, 40));

    expect(defSpy.mock.calls.length).toBe(callsBeforeLeave);
    // Row 1 (already finished before leaving) is preserved; row 2 onward did not write/continue.
    expect(keymap.defaults[0][keyByName('Esc').id]).toBe(0x29);
    expect(keymap.defaults[3][keyByName('Esc').id]).toBeUndefined();

    // Returning to KeymapPage resumes and completes the remaining rows.
    await router.push('/keymap');
    await flushPromises();
    await waitDefaultsLoaded();
    expect(keymap.defaults[3][keyByName('Esc').id]).toBeDefined();
  });

  it('G2: background defaults read waits while exclusive work runs (K10) and while the sync queue is held (K12)', async () => {
    const mock = await connectAe64();
    const device = useDeviceStore();
    const keymap = useKeymapStore();
    const sync = useSyncStore();
    await keymap.load();

    // K10: exclusive work active pauses the background defaults read until released.
    const defSpy = vi.spyOn(mock, 'getDefaultKeymapRow');
    const releaseExclusive = device.holdExclusive();
    const p1 = keymap.loadDefaults();
    await flushPromises();
    await new Promise((r) => setTimeout(r, 25));
    expect(defSpy).not.toHaveBeenCalled();

    releaseExclusive();
    await p1;
    expect(defSpy).toHaveBeenCalledTimes(20);
    expect(keymap.defaults[0][keyByName('Caps').id]).toBe(0x39);

    // K12: sync queue hold pauses the background defaults read until released.
    keymap.forgetBank();
    await keymap.load(true);
    defSpy.mockClear();

    const releaseHold = sync.hold();
    const p2 = keymap.loadDefaults();
    await flushPromises();
    await new Promise((r) => setTimeout(r, 25));
    expect(defSpy).not.toHaveBeenCalled();

    releaseHold();
    await p2;
    expect(defSpy).toHaveBeenCalledTimes(20);
    expect(keymap.defaults[0][keyByName('Caps').id]).toBe(0x39);
  });

  it('generic board: opening KeymapPage sends no more frames than keymap.load() and keeps non-echoed D9 rows unknown', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    const keymap = useKeymapStore();

    // First measure keymap.load() frame count on a clean connection.
    const startLoad = mock.frameLog.length;
    await keymap.load();
    const loadFrames = mock.frameLog.slice(startLoad).filter((e) => !isProfilePoll(e.req)).length;
    expect(loadFrames).toBeGreaterThan(0);
    // D9 in load() already populated defaults for g60.
    expect(Object.keys(keymap.defaults[0]).length).toBe(device.keys.length);

    // Mounting KeymapPage sends 0 extra frames (no background 03 06 reads on generic).
    const beforeMount = mock.frameLog.length;
    await mountKeymapPage();
    await new Promise((r) => setTimeout(r, 30));
    const afterMount = mock.frameLog.slice(beforeMount).filter((e) => !isProfilePoll(e.req));
    expect(afterMount).toHaveLength(0);

    // Non-echoed D9 row on a generic board leaves its keys unknown.
    activeWrapper?.unmount();
    activeWrapper = null;
    pinias.freshPinia();
    const dev2 = useDeviceStore();
    await dev2.connectGenericMock('g60', { latencyMs: 0 });
    const mock2 = dev2.transport as GenericMockTransport;
    const origEx = (mock2 as unknown as { exchange: (f: Uint8Array) => Promise<Uint8Array> }).exchange.bind(mock2);
    vi.spyOn(mock2 as unknown as { exchange: (f: Uint8Array) => Promise<Uint8Array> }, 'exchange').mockImplementation((f: Uint8Array) => {
      if (f[0] === 0x03 && f[1] === 0x06 && f[2] === 0x00 && f[3] === 1) {
        // Reply with wrong header (no address echo)
        const bad = new Uint8Array(64);
        bad.set([0x03, 0x06, 0xff, 0xff, 0x04, 0x00]);
        return Promise.resolve(bad);
      }
      return origEx(f);
    });
    const km2 = useKeymapStore();
    await km2.load();
    const row1Key = dev2.keys.find((k) => k.row === 1)!;
    const row2Key = dev2.keys.find((k) => k.row === 2)!;
    expect(km2.defaults[0][row1Key.id]).toBeUndefined();
    expect(km2.defaults[0][row2Key.id]).toBeDefined();
  });
});

// ----------------------------------------------------------------- 7b: Changed mark, legend, optimistic edit & contrast

describe('7b. Changed key mark, legend and contrast', () => {
  it('(M) unknown default gives no mark, no changed aria status and no legend item; unjudgeable code stays unknown', async () => {
    const mock = await connectAe64();
    const keymap = useKeymapStore();
    const wKey = keyByName('W');
    const aKey = keyByName('A');

    // Return an unjudgeable code (0xF20B) for W's default, and fail row 3 (where A is).
    const origDefRow = MockTransport.prototype.getDefaultKeymapRow;
    vi.spyOn(mock, 'getDefaultKeymapRow').mockImplementation(async function (this: MockTransport, sys, layer, row) {
      if (layer === 0 && row === aKey.row) throw new Error('silent');
      const codes = await origDefRow.call(mock, sys, layer, row);
      if (layer === 0 && row === wKey.row) {
        const copy = codes.slice();
        copy[wKey.col] = 0xf20b; // unjudgeable code
        return copy;
      }
      return codes;
    });

    const w = await mountKeymapPage();
    await until(() => keymap.defaults[0][keyByName('Esc').id] === 0x29);

    // Align the two stock-demo keys on Main that already differ from 03 06 so we can verify the legend cleanly.
    keymap.applyDefault(0, keymap.defaults[0]);
    // Change both W (unjudgeable default) and A (silent row default) to B (0x05).
    keymap.applyKeycode([wKey.id, aKey.id], 0x0005);
    await nextTick();

    expect(keymap.defaults[0][wKey.id]).toBeUndefined();
    expect(keymap.defaults[0][aKey.id]).toBeUndefined();
    expect(w.find(`[data-key="${wKey.id}"] .cap__dot`).exists()).toBe(false);
    expect(w.find(`[data-key="${aKey.id}"] .cap__dot`).exists()).toBe(false);
    expect(w.find(`[data-key="${wKey.id}"]`).attributes('aria-label')).not.toContain(t('keymap.showsChanged'));
    expect(w.find(`[data-key="${aKey.id}"]`).attributes('aria-label')).not.toContain(t('keymap.showsChanged'));

    // Legend does not show ● = đã đổi while no key has the mark.
    const sb = w.findComponent(SelectionBar);
    const shows = (sb.props('shows') ?? []) as LegendItem[];
    expect(shows.some((i) => 'glyph' in i && i.glyph === '●')).toBe(false);
    // showsAlt STILL includes ● = đã đổi so SelectionBar reserves the widest legend upfront.
    const showsAlt = (sb.props('showsAlt') ?? []) as LegendItem[][];
    expect(showsAlt.some((list) => list.some((i) => 'glyph' in i && i.glyph === '●' && i.text === t('keymap.showsChanged')))).toBe(true);
  });

  it('optimistic edit shows dot, aria status and legend at once; undo clears them at once', async () => {
    await connectAe64();
    const keymap = useKeymapStore();
    const history = useHistoryStore();
    const w = await mountKeymapPage();
    await waitDefaultsLoaded();

    // Start from a clean layer where all keys match default (no ● legend yet).
    keymap.applyDefault(0, keymap.defaults[0]);
    history.clear();
    await nextTick();

    const wKey = keyByName('W');
    expect(w.find(`[data-key="${wKey.id}"] .cap__dot`).exists()).toBe(false);
    const sb = w.findComponent(SelectionBar);
    expect(((sb.props('shows') ?? []) as LegendItem[]).some((i) => 'glyph' in i && i.glyph === '●')).toBe(false);

    // Optimistic edit (before sync.flush())
    keymap.applyKeycode([wKey.id], 0x0004); // A
    await nextTick();

    expect(w.find(`[data-key="${wKey.id}"] .cap__dot`).exists()).toBe(true);
    expect(w.find(`[data-key="${wKey.id}"]`).attributes('aria-label')).toContain(t('keymap.showsChanged'));
    const shows = (sb.props('shows') ?? []) as LegendItem[];
    expect(shows).toContainEqual({ glyph: '●', tone: 'var(--acc)', text: t('keymap.showsChanged') });

    // Undo clears dot and legend immediately
    history.undo();
    await nextTick();
    expect(w.find(`[data-key="${wKey.id}"] .cap__dot`).exists()).toBe(false);
    expect(w.find(`[data-key="${wKey.id}"]`).attributes('aria-label')).not.toContain(t('keymap.showsChanged'));
    const showsAfter = (sb.props('shows') ?? []) as LegendItem[];
    expect(showsAfter.some((i) => 'glyph' in i && i.glyph === '●')).toBe(false);
  });

  it('KeyboardView without changed prop renders no corner dots', () => {
    const w = mount(KeyboardView, { props: { keys: PHYSICAL_KEYS.slice(0, 4) } });
    expect(w.findAll('.cap__dot')).toHaveLength(0);
    w.unmount();
  });

  it('dot contrast is at least 3:1 in all 11 themes (unselected and selected) and positioned absolutely', () => {
    const read = (p: string) => readFileSync(resolve(p), 'utf8').replace(/\r\n/g, '\n');
    const themes = read('src/styles/themes.css');
    const keycapCss = read('src/components/keyboard/Keycap.vue');

    const dotRule = keycapCss.match(/\.cap__dot\s*\{([^}]*)\}/);
    expect(dotRule, '.cap__dot rule').not.toBeNull();
    expect(dotRule![1]).toMatch(/position:\s*absolute;/);
    const unToken = dotRule![1].match(/background:\s*var\(--([a-z0-9-]+)\);/)?.[1];
    expect(unToken).toBeTruthy();

    const selRule = keycapCss.match(/\.cap--sel\s+\.cap__dot\s*\{([^}]*)\}/);
    const selToken = selRule?.[1].match(/background:\s*var\(--([a-z0-9-]+)\);/)?.[1] ?? unToken!;

    type Rgb = [number, number, number];
    const hex = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
    const lin = (c: number) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    const lum = (c: Rgb) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    const contrast = (a: Rgb, b: Rgb) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const mix = (a: Rgb, p: number, b: Rgb): Rgb => a.map((v, i) => v * p + b[i] * (1 - p)) as Rgb;

    const blocks = [...themes.matchAll(/(?:^|\n)(?::root,\s*)?\[data-theme='([a-z-]+)'\]\s*\{([^}]*)\}/g)].map((m) => ({ name: m[1], body: m[2] }));
    const tok = (body: string, k: string) => { const r = new RegExp(`--${k}:\\s*(#[0-9a-fA-F]{6})`).exec(body); return r ? hex(r[1]) : null; };
    const pct = (body: string, k: string) => { const r = new RegExp(`--${k}:\\s*(\\d+)%`).exec(body); return r ? Number(r[1]) / 100 : null; };

    expect(blocks).toHaveLength(11);
    const low: string[] = [];
    for (const b of blocks) {
      const unColor = tok(b.body, unToken!)!;
      const selColor = tok(b.body, selToken)!;
      const selFill = mix(tok(b.body, 'sel')!, pct(b.body, 'sel-pct')!, tok(b.body, 'cap-bottom')!);
      for (const s of ['cap-top', 'cap-bottom', 'cap-hover-top', 'cap-hover-bottom']) {
        const c = contrast(unColor, tok(b.body, s)!);
        if (c < 3) low.push(`${b.name} ${s} ${c.toFixed(2)}`);
      }
      const cs = contrast(selColor, selFill);
      if (cs < 3) low.push(`${b.name} sel-fill ${cs.toFixed(2)}`);
    }
    expect(low).toEqual([]);
  });
});

// ----------------------------------------------------------------- 7c: Back to default for selected keys

describe('7c. Back to default button', () => {
  it('(M) writes only the selected keys on the shown layer, shows shared default name, and makes one undo entry', async () => {
    const mock = await connectAe64();
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    const history = useHistoryStore();
    const sync = useSyncStore();
    const w = await mountKeymapPage();
    await waitDefaultsLoaded();

    const kCaps = keyByName('Caps');
    const kW = keyByName('W');
    const kA = keyByName('A');
    const kEsc = keyByName('Esc');
    const defCaps = keymap.defaults[0][kCaps.id]!;
    const defW = keymap.defaults[0][kW.id]!;

    // Change Caps, W, A on Main and Esc on Fn1.
    keymap.activeLayer = 0;
    keymap.applyKeycode([kCaps.id, kW.id, kA.id], 0x0005); // B
    keymap.activeLayer = 1;
    keymap.applyKeycode([kEsc.id], 0x0006); // C
    await sync.flush();
    history.clear();

    // Select only Caps on Main: label includes default name "(Caps)", title carries full text.
    keymap.activeLayer = 0;
    sel.select(kCaps.id);
    await nextTick();
    const btn = () => w.get('[data-testid="keymap-quick-default"]');
    expect(btn().text()).toBe(t('keymap.toDefaultOf', { key: 'Caps' }));
    expect(btn().attributes('title')).toContain(t('keymap.toDefaultOf', { key: 'Caps' }));
    expect(btn().attributes('disabled')).toBeUndefined();

    // Select Caps + W (different defaults): label falls back to plain "Về mặc định".
    sel.selectMany([kCaps.id, kW.id], 'replace');
    await nextTick();
    expect(btn().text()).toBe(t('keymap.toDefault'));
    expect(btn().attributes('disabled')).toBeUndefined();

    const setSpy = vi.spyOn(mock, 'setKeycode');
    await btn().trigger('click');
    await sync.flush();

    // ONLY Caps and W on layer 0 were written; A on layer 0 and Esc on layer 1 stay changed!
    expect(setSpy.mock.calls).toHaveLength(2);
    expect(keymap.values[0][kCaps.id]).toBe(defCaps);
    expect(keymap.values[0][kW.id]).toBe(defW);
    expect(keymap.values[0][kA.id]).toBe(0x0005);
    expect(keymap.values[1][kEsc.id]).toBe(0x0006);

    // One undo entry puts both Caps and W back to B.
    expect(history.canUndo).toBe(true);
    history.undo();
    expect(keymap.values[0][kCaps.id]).toBe(0x0005);
    expect(keymap.values[0][kW.id]).toBe(0x0005);
    expect(history.canUndo).toBe(false);
    await sync.flush();
  });

  it('asks for confirmation when restoring more than 8 selected keys or overwriting a factory key', async () => {
    const mock = await connectAe64();
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    const sync = useSyncStore();
    const w = await mountKeymapPage();
    await waitDefaultsLoaded();

    // 1. More than 8 keys (10 keys)
    const ten = PHYSICAL_KEYS.slice(0, 10).map((k) => k.id);
    keymap.activeLayer = 0;
    keymap.applyKeycode(ten, 0x0005); // B
    await sync.flush();
    sel.selectMany(ten, 'replace');
    await nextTick();

    const setSpy = vi.spyOn(mock, 'setKeycode');
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await flushPromises();

    // Dialog opened; nothing written yet.
    const dlg = () => document.body.querySelector('.dlg__panel');
    expect(dlg()).not.toBeNull();
    expect(setSpy).not.toHaveBeenCalled();

    // Cancel writes nothing.
    const cancelBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.restoreDefaultCancel'))!;
    cancelBtn.click();
    await flushPromises();
    expect(dlg()).toBeNull();
    expect(setSpy).not.toHaveBeenCalled();

    // Click again and confirm: writes the 10 keys.
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await flushPromises();
    const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.restoreDefaultConfirm', { n: 10 }))!;
    confirmBtn.click();
    await flushPromises();
    await sync.flush();
    expect(setSpy).toHaveBeenCalledTimes(10);

    // 2. Single key holding a factory keycode (0xF200 Reset) asks first.
    setSpy.mockClear();
    const esc = keyByName('Esc');
    keymap.values = { ...keymap.values, 0: { ...keymap.values[0], [esc.id]: 0xf200 } };
    sel.select(esc.id);
    await nextTick();
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await flushPromises();
    expect(dlg()).not.toBeNull();
    expect(dlg()!.textContent).toContain(t('keymap.assignFactory', { n: 1, keys: 'Esc' }));
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('respects the Fn release rule and skips blocked defaults when restoring selected keys', async () => {
    const mock = await connectAe64();
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    const sync = useSyncStore();

    const caps = keyByName('Caps');
    const gKey = keyByName('G');
    const hKey = keyByName('H');

    // Mock Fn1 defaults: Caps defaults to 'A' (will break Fn rule once Caps is Fn1 on Main),
    // G defaults to 0xF200 (blocked factory code), H defaults to 0x0001 (Trans).
    const origDefRow = MockTransport.prototype.getDefaultKeymapRow;
    vi.spyOn(mock, 'getDefaultKeymapRow').mockImplementation(async function (this: MockTransport, sys, layer, row) {
      const codes = (await origDefRow.call(mock, sys, layer, row)).slice();
      if (layer === 1 && row === caps.row) codes[caps.col] = 0x0004;
      if (layer === 1 && row === gKey.row) codes[gKey.col] = 0xf200;
      return codes;
    });

    const w = await mountKeymapPage();
    await waitDefaultsLoaded();

    // Put Fn1 on Caps (Main) -> Fn1 at Caps becomes Transparent (0x0001).
    keymap.activeLayer = 0;
    keymap.applyKeycode([caps.id], 0xf101);
    // Change G and H on Fn1 to 'B' (0x0005).
    keymap.activeLayer = 1;
    keymap.applyKeycode([gKey.id, hKey.id], 0x0005);
    await sync.flush();
    useToast().items.value = [];

    // Selecting ONLY Caps (Fn-blocked) or ONLY G (blocked default): button is disabled.
    sel.select(caps.id);
    await nextTick();
    expect(w.get('[data-testid="keymap-quick-default"]').attributes('disabled')).toBeDefined();
    sel.select(gKey.id);
    await nextTick();
    expect(w.get('[data-testid="keymap-quick-default"]').attributes('disabled')).toBeDefined();

    // Selecting Caps + G + H: H is restored, G is skipped, Caps stays Transparent and is named in a toast.
    sel.selectMany([caps.id, gKey.id, hKey.id], 'replace');
    await nextTick();
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await sync.flush();

    expect(keymap.values[1][hKey.id]).toBe(0x0001);
    expect(keymap.values[1][caps.id]).toBe(0x0001);
    expect(keymap.values[1][gKey.id]).toBe(0x0005);
    const msgs = useToast().items.value.map((x) => x.text);
    expect(msgs).toContain(t('keymap.restoreDefaultSuccessSkipped', { n: 1, skipped: 1 }));
    expect(msgs).toContain(t('keymap.restoreDefaultFnSkipped', { n: 1, keys: caps.name }));
  });

  it('R2: moves focus to KeyPicker search after write only if the button (or dialog return) held it; never steals focus otherwise', async () => {
    await connectAe64();
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    const sync = useSyncStore();
    const w = await mountKeymapPage();
    await waitDefaultsLoaded();

    const kCaps = keyByName('Caps');
    const kW = keyByName('W');
    keymap.activeLayer = 0;
    keymap.applyKeycode([kCaps.id, kW.id], 0x0005); // B
    await sync.flush();

    const defaultBtn = () => w.get<HTMLButtonElement>('[data-testid="keymap-quick-default"]').element;
    const transBtn = () => w.get<HTMLButtonElement>('[data-testid="keymap-quick-transparent"]').element;
    const searchInput = () => w.get<HTMLInputElement>('.kp__search input').element;

    // 1. Direct click WITH focus on "Về mặc định" -> after write, focus moves to KeyPicker search box.
    sel.select(kCaps.id);
    await nextTick();
    defaultBtn().focus();
    expect(document.activeElement).toBe(defaultBtn());
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await nextTick();
    expect(defaultBtn().disabled).toBe(true);
    expect(document.activeElement).toBe(searchInput());

    // 2. Direct click WITHOUT focus on "Về mặc định" (focus is on Transparent button) -> never steals focus.
    sel.select(kW.id);
    await nextTick();
    transBtn().focus();
    expect(document.activeElement).toBe(transBtn());
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await nextTick();
    expect(defaultBtn().disabled).toBe(true);
    expect(document.activeElement).toBe(transBtn());

    // 2b. A click that focused nothing (Safari does not focus a clicked button): the focus stays where it was.
    keymap.applyKeycode([kW.id], 0x0005);
    await sync.flush();
    await nextTick();
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await nextTick();
    expect(defaultBtn().disabled).toBe(true);
    expect(document.activeElement).toBe(document.body);

    // 3. Confirmation dialog (> 8 keys) WITH focus on "Về mặc định":
    //    Cancel keeps focus on button; Confirm moves focus to KeyPicker search box.
    const ten = PHYSICAL_KEYS.slice(0, 10).map((k) => k.id);
    keymap.applyKeycode(ten, 0x0005);
    await sync.flush();
    sel.selectMany(ten, 'replace');
    await nextTick();

    defaultBtn().focus();
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await flushPromises();
    const cancelBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.restoreDefaultCancel'))!;
    cancelBtn.click();
    await flushPromises();
    expect(document.activeElement).toBe(defaultBtn());

    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await flushPromises();
    const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.restoreDefaultConfirm', { n: 10 }))!;
    confirmBtn.click();
    await flushPromises();
    expect(defaultBtn().disabled).toBe(true);
    expect(document.activeElement).toBe(searchInput());

    // 4. Confirmation dialog WITHOUT focus on "Về mặc định" -> returns focus to original opener, never steals to search.
    keymap.applyKeycode(ten, 0x0005);
    await sync.flush();
    await nextTick();
    transBtn().focus();
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await flushPromises();
    const confirmBtn2 = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.restoreDefaultConfirm', { n: 10 }))!;
    confirmBtn2.click();
    await flushPromises();
    expect(document.activeElement).toBe(transBtn());

    // 5. Layer restore button confirmation -> never moves focus to KeyPicker search box.
    keymap.applyKeycode([kCaps.id], 0x0005);
    await sync.flush();
    sel.select(kCaps.id);
    await nextTick();
    const layerRestoreBtn = w.get<HTMLButtonElement>('.kaside__restore').element;
    layerRestoreBtn.focus();
    await w.get('.kaside__restore').trigger('click');
    await flushPromises();
    const confirmLayer = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(t('keymap.restoreDefaultConfirm', { n: 1 }).split(' ')[0]))!;
    confirmLayer.click();
    await flushPromises();
    expect(document.activeElement).not.toBe(searchInput());
    await sync.flush();
  });

  it('R3: confirmation uses keymap.toDefault for selected keys and keeps keymap.restoreDefaultTitle for layer restore', async () => {
    await connectAe64();
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    const sync = useSyncStore();
    const w = await mountKeymapPage();
    await waitDefaultsLoaded();

    const ten = PHYSICAL_KEYS.slice(0, 10).map((k) => k.id);
    keymap.activeLayer = 0;
    keymap.applyKeycode(ten, 0x0005);
    await sync.flush();
    sel.selectMany(ten, 'replace');
    await nextTick();

    const dlgTitle = () => document.body.querySelector<HTMLElement>('.dlg__title')?.textContent?.trim();

    // Selected-keys button -> title is keymap.toDefault (NOT restoreDefaultTitle).
    await w.get('[data-testid="keymap-quick-default"]').trigger('click');
    await flushPromises();
    expect(dlgTitle()).toBe(t('keymap.toDefault'));
    expect(dlgTitle()).not.toBe(t('keymap.restoreDefaultTitle'));

    const cancel1 = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.restoreDefaultCancel'))!;
    cancel1.click();
    await flushPromises();

    // Layer restore button -> keeps keymap.restoreDefaultTitle.
    await w.get('.kaside__restore').trigger('click');
    await flushPromises();
    expect(dlgTitle()).toBe(t('keymap.restoreDefaultTitle'));
  });

  it('V1: Ctrl+Z after "Về mặc định" restores codes (1 key and 10 keys); with text it leaves keymap alone; Esc once clears text, twice clears selection', async () => {
    await connectAe64();
    const keymap = useKeymapStore();
    const sel = useSelectionStore();
    const history = useHistoryStore();
    const sync = useSyncStore();
    const w = await mountKeymapPage();
    await waitDefaultsLoaded();
    const removeShortcuts = history.installShortcuts();

    try {
      const kCaps = keyByName('Caps');
      const defCaps = keymap.defaults[0][kCaps.id]!;
      keymap.activeLayer = 0;
      keymap.applyKeycode([kCaps.id], 0x0005); // B
      await sync.flush();

      const defaultBtn = () => w.get<HTMLButtonElement>('[data-testid="keymap-quick-default"]').element;
      const searchInput = () => w.get<HTMLInputElement>('.kp__search input').element;

      // 1. Single key reset with focus on button -> focus lands in empty search (data-app-keys=""), Ctrl+Z restores B.
      sel.select(kCaps.id);
      await nextTick();
      defaultBtn().focus();
      await w.get('[data-testid="keymap-quick-default"]').trigger('click');
      await nextTick();
      expect(keymap.values[0][kCaps.id]).toBe(defCaps);
      expect(document.activeElement).toBe(searchInput());
      expect(searchInput().hasAttribute('data-app-keys')).toBe(true);

      const ctrlZ1 = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
      searchInput().dispatchEvent(ctrlZ1);
      await nextTick();
      expect(ctrlZ1.defaultPrevented).toBe(true);
      expect(keymap.values[0][kCaps.id]).toBe(0x0005);

      // 2. 10 keys reset via dialog confirmation -> focus lands in empty search, Ctrl+Z restores all 10 keys.
      const ten = PHYSICAL_KEYS.slice(0, 10).map((k) => k.id);
      keymap.applyKeycode(ten, 0x0005);
      await sync.flush();
      sel.selectMany(ten, 'replace');
      await nextTick();
      defaultBtn().focus();
      await w.get('[data-testid="keymap-quick-default"]').trigger('click');
      await flushPromises();
      const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('keymap.restoreDefaultConfirm', { n: 10 }))!;
      confirmBtn.click();
      await flushPromises();
      expect(document.activeElement).toBe(searchInput());
      expect(keymap.values[0][ten[0]]).toBe(keymap.defaults[0][ten[0]]);

      // Typing text in search removes data-app-keys: Ctrl+Z belongs to the input and does NOT touch the keymap.
      await w.get('.kp__search input').setValue('caps');
      await nextTick();
      expect(searchInput().hasAttribute('data-app-keys')).toBe(false);
      const ctrlZText = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
      searchInput().dispatchEvent(ctrlZText);
      await nextTick();
      expect(ctrlZText.defaultPrevented).toBe(false);
      expect(keymap.values[0][ten[0]]).toBe(keymap.defaults[0][ten[0]]);

      // Esc once clears the text and keeps the key selection (and focus in search).
      searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await nextTick();
      expect(searchInput().value).toBe('');
      expect(searchInput().hasAttribute('data-app-keys')).toBe(true);
      expect(sel.ids).toEqual(ten);

      // Now empty: Ctrl+Z restores all 10 keys to B.
      const ctrlZ10 = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
      searchInput().dispatchEvent(ctrlZ10);
      await nextTick();
      expect(ctrlZ10.defaultPrevented).toBe(true);
      for (const id of ten) expect(keymap.values[0][id]).toBe(0x0005);

      // Esc a second time (on empty search) clears selection and moves focus to the keyboard plate.
      searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await nextTick();
      expect(sel.ids).toEqual([]);
      expect((document.activeElement as HTMLElement | null)?.hasAttribute('data-key')).toBe(true);
      await sync.flush();
    } finally {
      removeShortcuts();
    }
  });
});
