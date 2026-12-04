// MKB-W step 3b — R1 & R2 regression tests for SettingsPage ?card=write deep-link jump:
// R1: navigating from another page through App's <Transition name="page" mode="out-in"> must scroll to & focus the write card.
// R2: after jumping, ?card=write is stripped (preserving other query keys) so repeat clicks from ViewModeBanner or MkbwPageLine jump again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { defineComponent, Transition } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import type { Router } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import SettingsPage from '../src/pages/SettingsPage.vue';
import { setLocale } from '../src/i18n/locale';
import { useDeviceStore } from '../src/stores/device';
import { useSettingsStore } from '../src/stores/settings';
import { installLocks, removeLocks } from './fake-locks';

vi.setConfig({ testTimeout: 30000 });

const LightingStub = defineComponent({
  name: 'LightingStub',
  template: '<div data-testid="lighting-stub">Lighting</div>',
});

const AppHarness = defineComponent({
  name: 'AppHarness',
  components: { ViewModeBanner, RouterView, Transition },
  template: `
    <div>
      <ViewModeBanner />
      <RouterView v-slot="{ Component, route }">
        <Transition name="page" mode="out-in">
          <component :is="Component" :key="route.path" />
        </Transition>
      </RouterView>
    </div>
  `,
});

let pinia: Pinia;
let restorePoll: (() => void) | null = null;
const mounted: VueWrapper[] = [];
let origScrollIntoView: typeof Element.prototype.scrollIntoView | undefined;
let allScrollTargets: Element[] = [];
let scrollSpy: ReturnType<typeof vi.fn>;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => {
    Reflect.deleteProperty(document, 'visibilityState');
  };
}

function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/lighting', component: LightingStub },
      { path: '/settings', component: SettingsPage },
    ],
  });
}

async function mountHarness(initialPath: string): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(initialPath);
  await router.isReady();
  const w = mount(AppHarness, {
    global: {
      plugins: [pinia, router],
      stubs: { transition: false },
    },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return { w, router };
}

beforeEach(() => {
  installLocks();
  restorePoll = pauseProfilePoll();
  pinia = createPinia();
  setActivePinia(pinia);
  setLocale('vi');
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1000 } }]); }
    unobserve() {}
    disconnect() {}
  });
  origScrollIntoView = Element.prototype.scrollIntoView;
  allScrollTargets = [];
  scrollSpy = vi.fn(function (this: Element) {
    allScrollTargets.push(this);
  });
  Element.prototype.scrollIntoView = scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  if (origScrollIntoView === undefined) {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  } else {
    Element.prototype.scrollIntoView = origScrollIntoView;
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('SettingsPage ?card=write deep-link jump (G-3B-R1 & G-3B-R2)', () => {
  it('G-3B-R1: scrolls to and focuses write card when switching from /lighting through out-in Transition, then strips card query', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const { w, router } = await mountHarness('/lighting');

    expect(w.find('[data-testid="lighting-stub"]').exists()).toBe(true);
    expect(scrollSpy).not.toHaveBeenCalled();

    await router.push('/settings?card=write');
    await vi.waitFor(() => {
      expect(w.find('#mkbw-write-card').exists()).toBe(true);
    }, { timeout: 10000 });
    await vi.waitFor(() => expect(useSettingsStore().loaded).toBe(true), { timeout: 10000 });
    await flushPromises();

    const cardWrap = w.get('#mkbw-write-card').element;
    const heading = w.get('[data-testid="mkbw-card-heading"]').element;

    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(allScrollTargets).toEqual([cardWrap]);
    expect(document.activeElement).toBe(heading);
    expect(router.currentRoute.value.path).toBe('/settings');
    expect(router.currentRoute.value.query).toEqual({});
  });

  it('G-3B-R2: repeat clicks on banner link and RGB-sleep page-line link each jump again (3 calls total)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const { w, router } = await mountHarness('/settings?card=write');

    await vi.waitFor(() => expect(useSettingsStore().loaded).toBe(true), { timeout: 10000 });
    await flushPromises();

    const cardWrap = w.get('#mkbw-write-card').element;
    const heading = w.get('[data-testid="mkbw-card-heading"]').element as HTMLElement;

    // First jump completed and stripped ?card=write
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(allScrollTargets).toEqual([cardWrap]);
    expect(document.activeElement).toBe(heading);
    expect(router.currentRoute.value.path).toBe('/settings');
    expect(router.currentRoute.value.query).toEqual({});

    // Reset mock & blur, then click ViewModeBanner turn-on link
    scrollSpy.mockClear();
    heading.blur();
    expect(document.activeElement).not.toBe(heading);

    await w.get('[data-testid="view-mode-turn-on"]').trigger('click');
    await vi.waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await flushPromises();

    expect(allScrollTargets).toEqual([cardWrap, cardWrap]);
    expect(document.activeElement).toBe(heading);
    expect(router.currentRoute.value.path).toBe('/settings');
    expect(router.currentRoute.value.query).toEqual({});

    // Reset mock & blur, then click RGB-sleep MkbwPageLine turn-on link inside Settings
    scrollSpy.mockClear();
    heading.blur();
    expect(document.activeElement).not.toBe(heading);

    const sleepLine = w.get('[data-testid="mkbw-page-line-rgbSleep"]');
    await sleepLine.get('[data-testid="mkbw-turn-on-link"]').trigger('click');
    await vi.waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await flushPromises();

    expect(allScrollTargets).toEqual([cardWrap, cardWrap, cardWrap]);
    expect(document.activeElement).toBe(heading);
    expect(router.currentRoute.value.path).toBe('/settings');
    expect(router.currentRoute.value.query).toEqual({});
  });

  it('G-3B-R2: preserves other query keys when stripping card (e.g. /settings?card=write&x=1 -> /settings?x=1)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const { w, router } = await mountHarness('/settings?card=write&x=1');

    await vi.waitFor(() => expect(useSettingsStore().loaded).toBe(true), { timeout: 10000 });
    await flushPromises();

    const cardWrap = w.get('#mkbw-write-card').element;
    const heading = w.get('[data-testid="mkbw-card-heading"]').element;

    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(allScrollTargets).toEqual([cardWrap]);
    expect(document.activeElement).toBe(heading);
    expect(router.currentRoute.value.path).toBe('/settings');
    expect(router.currentRoute.value.query).toEqual({ x: '1' });
  });

  it('fresh mount directly on /settings?card=write jumps once', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const router = makeRouter();
    await router.push('/settings?card=write');
    await router.isReady();
    const w = mount(SettingsPage, {
      global: { plugins: [pinia, router] },
      attachTo: document.body,
    });
    mounted.push(w);
    await vi.waitFor(() => expect(useSettingsStore().loaded).toBe(true), { timeout: 10000 });
    await flushPromises();

    const cardWrap = w.get('#mkbw-write-card').element;
    const heading = w.get('[data-testid="mkbw-card-heading"]').element;

    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(allScrollTargets).toEqual([cardWrap]);
    expect(document.activeElement).toBe(heading);
    expect(router.currentRoute.value.path).toBe('/settings');
    expect(router.currentRoute.value.query).toEqual({});
  });

  it('G-3B-R2 pin: the deep link keeps card=write while the card is hidden, and jumps once the keyboard connects', async () => {
    const device = useDeviceStore();
    const { w, router } = await mountHarness('/settings?card=write');
    await flushPromises();

    // Not connected yet: no card, no jump, the query keeps card=write.
    expect(w.find('#mkbw-write-card').exists()).toBe(false);
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query).toEqual({ card: 'write' });

    await device.connectGenericMock('g60', { latencyMs: 0 });
    await vi.waitFor(() => expect(w.find('#mkbw-write-card').exists()).toBe(true), { timeout: 10000 });
    await vi.waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await flushPromises();

    expect(allScrollTargets).toEqual([w.get('#mkbw-write-card').element]);
    expect(document.activeElement).toBe(w.get('[data-testid="mkbw-card-heading"]').element);
    expect(router.currentRoute.value.query).toEqual({});
  });
});
