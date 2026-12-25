// QOL-1 §8: Sticky scope bar when SelectionBar scrolls out of the top of `.main__scroll`.
// Covers top-only visibility, lead texts across Travel/Switch/Advanced/Keymap, absence on Calibration/Test/Lighting/Gamepad,
// scroll-into-view + reduced-motion + roving-tabindex focus, IntersectionObserver lifecycle on KeepAlive/unmount,
// no scroll listeners, jsdom guard without IntersectionObserver, scroll-padding-top CSS, and 0 HID frames.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { parse } from '@vue/compiler-sfc';
import { MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import { mountAt, mountPerformance } from './mountPerformance';
import { isProfilePoll } from './helpers/profilePoll';
import { fakeProfilePollInterval } from './helpers/stopProfilePoll';
import PageLayout from '../src/components/shell/PageLayout.vue';
import KeymapPage from '../src/pages/KeymapPage.vue';
import LightingPage from '../src/pages/LightingPage.vue';
import { useDeviceStore } from '../src/stores/device';
import { useSelectionStore } from '../src/stores/selection';
import { usePerformanceStore } from '../src/stores/performance';
import { useKeymapStore } from '../src/stores/keymap';
import { useSyncStore } from '../src/stores/sync';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';

const keyId = (name: string) => PHYSICAL_KEYS.find((k) => k.name === name)!.id;
const W = keyId('W');
const A = keyId('A');
const S = keyId('S');
const D = keyId('D');
const CAPS = keyId('Caps');

vi.setConfig({ testTimeout: 30000 });

interface MockIOInstance {
  cb: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  observed: Element[];
  disconnected: boolean;
  fire: (partial: {
    isIntersecting: boolean;
    boundingClientRect: Partial<DOMRectReadOnly>;
    rootBounds?: Partial<DOMRectReadOnly> | null;
    target?: Element;
  }) => void;
}

let ioInstances: MockIOInstance[] = [];

function installMockIO() {
  ioInstances = [];
  class FakeIntersectionObserver {
    private rec: MockIOInstance;
    constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.rec = {
        cb,
        options,
        observed: [],
        disconnected: false,
        fire: (partial) => {
          if (this.rec.disconnected) return;
          const target = partial.target ?? this.rec.observed[0];
          const rect = (r: Partial<DOMRectReadOnly> | undefined): DOMRectReadOnly => ({
            top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
            ...r,
          });
          const entry = {
            isIntersecting: partial.isIntersecting,
            boundingClientRect: rect(partial.boundingClientRect),
            rootBounds: partial.rootBounds === null ? null : rect(partial.rootBounds),
            intersectionRect: rect(undefined),
            intersectionRatio: partial.isIntersecting ? 1 : 0,
            target,
            time: 0,
          } as IntersectionObserverEntry;
          cb([entry], this as unknown as IntersectionObserver);
        },
      };
      ioInstances.push(this.rec);
    }
    observe(el: Element) { this.rec.observed.push(el); }
    unobserve(el: Element) { this.rec.observed = this.rec.observed.filter((x) => x !== el); }
    disconnect() { this.rec.disconnected = true; }
    takeRecords(): IntersectionObserverEntry[] { return []; }
    root = null;
    rootMargin = '';
    thresholds = [0];
  }
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
}

function makeScroller(): HTMLDivElement {
  const scroller = document.createElement('div');
  scroller.className = 'main__scroll';
  document.body.appendChild(scroller);
  return scroller;
}

function mockMatchMedia(reducedMotion: boolean) {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })));
}

let w: VueWrapper | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  fakeProfilePollInterval();
  setActivePinia(createPinia());
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  installMockIO();
});

afterEach(async () => {
  await useSyncStore().flush().catch(() => undefined);
  await flushPromises();
  w?.unmount();
  w = null;
  document.body.innerHTML = '';
  await useDeviceStore().disconnect();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setLocale('vi');
});

const stickyBar = () => document.body.querySelector<HTMLElement>('[data-testid="sticky-scope"]');
const stickyLeadEl = () => document.body.querySelector<HTMLElement>('[data-testid="sticky-scope"] .ss-bar__lead');
const stickyBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="sticky-scope-btn"]');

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

describe('QOL-1 §8: StickyScope bar', () => {
  it('shows only when SelectionBar scrolls out of the top of .main__scroll, stays inert when hidden, and sends 0 HID frames', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    await usePerformanceStore().load();

    const scroller = makeScroller();
    const scrollerAddSpy = vi.spyOn(scroller, 'addEventListener');
    const winAddSpy = vi.spyOn(window, 'addEventListener');

    ({ w } = await mountPerformance('travel', {}, { attachTo: scroller }));
    await flushPromises();

    // No scroll listener added on scroller or window.
    expect(scrollerAddSpy.mock.calls.some(([ev]) => ev === 'scroll')).toBe(false);
    expect(winAddSpy.mock.calls.some(([ev]) => ev === 'scroll')).toBe(false);

    // Exactly one IntersectionObserver with root = .main__scroll observing the SelectionBar.
    expect(ioInstances).toHaveLength(1);
    const io = ioInstances[0];
    expect(io.options?.root).toBe(scroller);
    expect(io.observed).toHaveLength(1);
    expect(io.observed[0].classList.contains('sb')).toBe(true);

    // Hidden initially: inert, aria-hidden, button unfocusable.
    const bar = stickyBar()!;
    expect(bar.classList.contains('ss-bar--on')).toBe(false);
    expect(bar.hasAttribute('inert')).toBe(true);
    expect(bar.getAttribute('aria-hidden')).toBe('true');
    expect(stickyBtn()!.getAttribute('tabindex')).toBe('-1');

    // Out of view at the BOTTOM of .main__scroll -> stays hidden!
    io.fire({
      isIntersecting: false,
      boundingClientRect: { top: 700, bottom: 736, width: 800, height: 36 },
      rootBounds: { top: 56, bottom: 650, width: 1000, height: 594 },
    });
    await nextTick();
    expect(bar.classList.contains('ss-bar--on')).toBe(false);
    expect(bar.hasAttribute('inert')).toBe(true);

    // Partially intersecting -> stays hidden.
    io.fire({
      isIntersecting: true,
      boundingClientRect: { top: 40, bottom: 76, width: 800, height: 36 },
      rootBounds: { top: 56, bottom: 650, width: 1000, height: 594 },
    });
    await nextTick();
    expect(bar.classList.contains('ss-bar--on')).toBe(false);

    // All-zero rect (hidden/unlaid-out) -> stays hidden.
    io.fire({
      isIntersecting: false,
      boundingClientRect: { top: 0, bottom: 0, width: 0, height: 0 },
      rootBounds: { top: 56, bottom: 650, width: 1000, height: 594 },
    });
    await nextTick();
    expect(bar.classList.contains('ss-bar--on')).toBe(false);

    const spy = spyExchange(mock);
    // Scrolled out of the TOP -> bar becomes visible!
    io.fire({
      isIntersecting: false,
      boundingClientRect: { top: 10, bottom: 46, width: 800, height: 36 },
      rootBounds: { top: 56, bottom: 650, width: 1000, height: 594 },
    });
    await nextTick();
    expect(bar.classList.contains('ss-bar--on')).toBe(true);
    expect(bar.hasAttribute('inert')).toBe(false);
    expect(bar.getAttribute('aria-hidden')).toBeNull();
    // Lead text is aria-hidden; button is readable and focusable.
    expect(stickyLeadEl()!.getAttribute('aria-hidden')).toBe('true');
    expect(stickyBtn()!.getAttribute('tabindex')).toBeNull();
    expect(stickyBtn()!.textContent?.trim()).toBe(t('sel.toBoard'));

    // Lead text reflects TravelTab scope ("all 64" -> "4 keys (W A S D)").
    expect(stickyLeadEl()!.textContent).toBe('Đang chỉnh: tất cả 64 phím');
    useSelectionStore().selectMany([W, A, S, D]);
    await nextTick();
    expect(stickyLeadEl()!.textContent).toBe('Đang chỉnh: 4 phím (W A S D)');

    // 0 HID frames sent by showing bar or changing selection.
    await useSyncStore().flush();
    await flushPromises();
    expect(spy.frames).toEqual([]);
  });

  it('pressing "Về bàn phím" scrolls the board into view (instant with reduced motion) and focuses the roving-tabindex key with 0 HID', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const mock = device.transport as MockTransport;
    await usePerformanceStore().load();

    const scroller = makeScroller();
    mockMatchMedia(false);
    ({ w } = await mountPerformance('travel', {}, { attachTo: scroller }));
    await flushPromises();

    // Select W so W becomes KeyboardView's roving tab stop (tabindex="0").
    useSelectionStore().select(W, 'replace');
    await nextTick();
    const wKeyBtn = scroller.querySelector<HTMLButtonElement>(`.kb__key[data-key="${W}"]`)!;
    expect(wKeyBtn.getAttribute('tabindex')).toBe('0');

    ioInstances[0].fire({
      isIntersecting: false,
      boundingClientRect: { top: -40, bottom: -4, width: 800, height: 36 },
      rootBounds: { top: 0, bottom: 600 },
    });
    await nextTick();

    const board = scroller.querySelector<HTMLElement>('.tk__board')!;
    const scrollSpy = vi.fn();
    board.scrollIntoView = scrollSpy;

    const spy = spyExchange(mock);
    stickyBtn()!.click();
    await nextTick();
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' });
    expect(document.activeElement).toBe(wKeyBtn);

    // With prefers-reduced-motion: reduce -> behavior: 'instant'.
    mockMatchMedia(true);
    scrollSpy.mockClear();
    wKeyBtn.blur();
    stickyBtn()!.click();
    await nextTick();
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest', behavior: 'instant' });
    expect(document.activeElement).toBe(wKeyBtn);

    await useSyncStore().flush();
    await flushPromises();
    expect(spy.frames).toEqual([]);
  });

  it('shows selection count on SwitchTab and AdvancedTab, disconnects observer on KeepAlive deactivate, recreates on activate, and omits bar on Calibration and Key test', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    await usePerformanceStore().load();

    const scroller = makeScroller();
    const { w: mounted, router } = await mountPerformance('travel', {}, { attachTo: scroller, stubs: { KeyboardView: true, TravelGraph: true } });
    w = mounted;
    await flushPromises();

    expect(ioInstances).toHaveLength(1);
    const travelIo1 = ioInstances[0];
    expect(travelIo1.disconnected).toBe(false);

    // Switch to Switch tab: Travel's observer disconnects, Switch creates its own.
    await router.push({ path: '/performance', query: { tab: 'switch' } });
    await flushPromises();
    await vi.waitFor(() => expect(ioInstances.length).toBeGreaterThanOrEqual(2));
    expect(travelIo1.disconnected).toBe(true);
    const switchIo = ioInstances[ioInstances.length - 1];
    expect(switchIo.disconnected).toBe(false);

    expect(stickyLeadEl()!.textContent).toBe(t('sel.none'));
    useSelectionStore().selectMany([W, A]);
    await nextTick();
    expect(stickyLeadEl()!.textContent).toBe(t('sel.count', { n: 2 }));

    // Switch to Advanced tab: Switch disconnects, Advanced creates its own.
    await router.push({ path: '/performance', query: { tab: 'advanced' } });
    await flushPromises();
    await vi.waitFor(() => expect(switchIo.disconnected).toBe(true));
    const advIo = ioInstances[ioInstances.length - 1];
    expect(advIo.disconnected).toBe(false);
    expect(stickyLeadEl()!.textContent).toBe(t('sel.count', { n: 2 }));

    // Switch to Calibration: no sticky bar, Advanced's observer disconnected.
    await router.push({ path: '/performance', query: { tab: 'calibration' } });
    await flushPromises();
    await vi.waitFor(() => expect(advIo.disconnected).toBe(true));
    expect(stickyBar()).toBeNull();

    // Switch to Key test: no sticky bar.
    await router.push({ path: '/performance', query: { tab: 'test' } });
    await flushPromises();
    expect(stickyBar()).toBeNull();

    // Return to Travel (KeepAlive reactivate): Travel recreates a fresh observer.
    const countBefore = ioInstances.length;
    await router.push({ path: '/performance', query: { tab: 'travel' } });
    await flushPromises();
    expect(ioInstances.length).toBe(countBefore + 1);
    const travelIo2 = ioInstances[ioInstances.length - 1];
    expect(travelIo2.disconnected).toBe(false);

    // Unmount disconnects the active observer.
    w.unmount();
    w = null;
    expect(travelIo2.disconnected).toBe(true);
  });

  it('shows "Đang sửa: Main · Caps" on KeymapPage and omits bar on LightingPage and PageLayout without lead (Gamepad)', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const km = useKeymapStore();
    await km.load();

    const scroller = makeScroller();
    w = mount(KeymapPage, { attachTo: scroller });
    await flushPromises();

    expect(ioInstances).toHaveLength(1);
    expect(ioInstances[0].options?.root).toBe(scroller);
    expect(stickyLeadEl()!.textContent).toBe(`Main · ${t('sel.none')}`);

    useSelectionStore().select(CAPS, 'replace');
    await nextTick();
    expect(stickyLeadEl()!.textContent).toBe('Đang sửa: Main · Caps');

    km.activeLayer = 1;
    useSelectionStore().selectMany([W, A, S]);
    await nextTick();
    expect(stickyLeadEl()!.textContent).toBe('Đang sửa: Fn1 · 3 phím');

    w.unmount();
    w = null;
    expect(ioInstances[0].disconnected).toBe(true);

    // PageLayout with keyboard=true and no lead (as GamepadPage uses it): no sticky bar.
    const beforeGamepad = ioInstances.length;
    w = mount(PageLayout, { props: { title: 'Gamepad', keyboard: true }, attachTo: scroller });
    await flushPromises();
    expect(stickyBar()).toBeNull();
    expect(ioInstances.length).toBe(beforeGamepad);
    w.unmount();
    w = null;

    // LightingPage: no sticky bar.
    const beforeLighting = ioInstances.length;
    w = mount(LightingPage, { attachTo: scroller, stubs: { KeyboardView: true } });
    await flushPromises();
    expect(stickyBar()).toBeNull();
    expect(ioInstances.length).toBe(beforeLighting);
  });

  it('guards missing IntersectionObserver (jsdom without IO)', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const device = useDeviceStore();
    await device.connectDemo('max');
    await usePerformanceStore().load();

    const scroller = makeScroller();
    const { w: mounted } = await mountAt('/performance?tab=travel', { attachTo: scroller, stubs: { KeyboardView: true } });
    w = mounted;
    await flushPromises();
    expect(stickyBar()).not.toBeNull();
    expect(stickyBar()!.classList.contains('ss-bar--on')).toBe(false);
  });

  it('StickyScope.vue uses opaque --bg-0 with border-bottom and sets scroll-padding-top on .main__scroll via :has()', () => {
    const src = readFileSync(resolve('src/components/keyboard/StickyScope.vue'), 'utf8');
    const { descriptor } = parse(src);
    const styles = descriptor.styles.map((s) => s.content).join('\n');
    expect(styles).toMatch(/background:\s*var\(--bg-0\)/);
    expect(styles).toMatch(/border-bottom:\s*1px solid var\(--line-1\)/);
    expect(styles).toMatch(/\.main__scroll:has\(\.ss-bar\)\s*\{\s*scroll-padding-top:\s*48px;\s*\}/);
  });
});
