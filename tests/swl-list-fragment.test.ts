// SWL step 3: token storage, fragment stripping before router/dataMove, reload survival, hashchange, size/encoding errors.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from 'vue';
import { createRouter, createWebHashHistory } from 'vue-router';
import { parseReturned } from '../src/swl/parse';
import { SWL_MAX_FRAGMENT_BYTES, SWL_PENDING_KEY, SWL_PENDING_TTL_MS, SWL_TARGET_HASH } from '../src/swl/fragment';
import { SWL_TOKEN_KEY } from '../src/swl/token';

const STUB = { template: '<div />' };
const stubRoutes = [
  { path: '/', redirect: '/overview' },
  { path: '/overview', component: STUB },
  { path: '/performance', component: STUB },
  { path: '/:pathMatch(.*)*', redirect: '/overview' },
];

function makeSamplePayload(token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'): string {
  return JSON.stringify({
    s: 'everdriver.switch-list/1',
    t: token,
    board: '0030000b',
    from: 'hub.xsyd.top',
    kind: 'v2',
    rows: [[4112, 3430, 22800, 'Jade', 'GATERON', '#dbfdcd']],
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

describe('token.ts (128-bit browser token)', () => {
  it('creates a 128-bit lowercase hex token on first use, persists in localStorage, and matches only itself', async () => {
    vi.resetModules();
    const mod = await import('../src/swl/token');

    expect(mod.readSwitchListToken()).toBeNull();
    expect(mod.matchesSwitchListToken('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false);
    expect(localStorage.getItem(SWL_TOKEN_KEY)).toBeNull();

    const tok = mod.getSwitchListToken();
    expect(tok).toMatch(/^[0-9a-f]{32}$/);
    expect(localStorage.getItem(SWL_TOKEN_KEY)).toBe(tok);
    expect(mod.getSwitchListToken()).toBe(tok);
    expect(mod.readSwitchListToken()).toBe(tok);

    expect(mod.matchesSwitchListToken(tok)).toBe(true);
    expect(mod.matchesSwitchListToken('0'.repeat(32) === tok ? '1'.repeat(32) : '0'.repeat(32))).toBe(false);
    expect(mod.matchesSwitchListToken('')).toBe(false);
    expect(mod.matchesSwitchListToken(null)).toBe(false);
    expect(mod.matchesSwitchListToken(undefined)).toBe(false);
  });

  it('falls back to a page-load-only token when localStorage throws', async () => {
    vi.resetModules();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });

    const mod = await import('../src/swl/token');
    const tok1 = mod.getSwitchListToken();
    expect(tok1).toMatch(/^[0-9a-f]{32}$/);
    expect(mod.getSwitchListToken()).toBe(tok1);
    expect(mod.matchesSwitchListToken(tok1)).toBe(true);
  });
});

describe('fragment.ts (import-time stripping, router order, reload survival, hashchange)', () => {
  it('is the very first import of src/main.ts and imports nothing itself', () => {
    const mainSrc = fs.readFileSync(path.resolve('src/main.ts'), 'utf8').trimStart();
    expect(mainSrc.startsWith("import './swl/fragment';")).toBe(true);

    const fragSrc = fs.readFileSync(path.resolve('src/swl/fragment.ts'), 'utf8');
    expect(fragSrc).not.toMatch(/^\s*import\s+/m);
  });

  it('without #swl= changes nothing (no replaceState, no storage writes)', async () => {
    history.replaceState(null, '', '/#/keymap');
    const replaceSpy = vi.spyOn(history, 'replaceState');

    vi.resetModules();
    const frag = await import('../src/swl/fragment');

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(location.hash).toBe('#/keymap');
    expect(sessionStorage.length).toBe(0);
    expect(localStorage.length).toBe(0);
    expect(frag.takePendingList()).toBeNull();
  });

  it('strips #swl= before vue-router creation (main-like order), sets #/performance?tab=switch, and hands out raw text once', async () => {
    const json = makeSamplePayload();
    history.replaceState(null, '', `/#swl=${encodeURIComponent(json)}`);

    vi.resetModules();
    // Main-like order: fragment imported FIRST, router created AFTER.
    const frag = await import('../src/swl/fragment');
    expect(location.hash).toBe(SWL_TARGET_HASH);

    const webHistory = createWebHashHistory();
    expect(webHistory.location).toBe('/performance?tab=switch');
    const router = createRouter({ history: webHistory, routes: stubRoutes });
    const app = createApp(STUB).use(router);
    await router.isReady();
    expect(router.currentRoute.value.path).toBe('/performance');
    expect(router.currentRoute.value.query).toEqual({ tab: 'switch' });
    void app;

    const first = frag.takePendingList();
    expect(first).toBe(json);
    expect(sessionStorage.getItem(SWL_PENDING_KEY)).toBeNull();
    expect(frag.takePendingList()).toBeNull();

    const parsed = parseReturned(first!);
    expect(parsed.kind).toBe('list');
    webHistory.destroy();
  });

  it('survives a data-move reload via sessionStorage and deletes it on takePendingList()', async () => {
    const json = makeSamplePayload();
    history.replaceState(null, '', `/#swl=${encodeURIComponent(json)}`);

    vi.resetModules();
    await import('../src/swl/fragment');
    expect(location.hash).toBe(SWL_TARGET_HASH);
    expect(sessionStorage.getItem(SWL_PENDING_KEY)).not.toBeNull();

    // Simulate reload after dataMove: fresh module instance, URL is now #/performance?tab=switch.
    vi.resetModules();
    const afterReload = await import('../src/swl/fragment');
    expect(location.hash).toBe(SWL_TARGET_HASH);
    expect(afterReload.takePendingList()).toBe(json);
    expect(sessionStorage.getItem(SWL_PENDING_KEY)).toBeNull();
    expect(afterReload.takePendingList()).toBeNull();
  });

  it('ignores a sessionStorage pending list older than 10 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T00:00:00.000Z'));

    const json = makeSamplePayload();
    history.replaceState(null, '', `/#swl=${encodeURIComponent(json)}`);

    vi.resetModules();
    await import('../src/swl/fragment');

    // Advance past 10 minutes and simulate reload.
    vi.advanceTimersByTime(SWL_PENDING_TTL_MS + 1);
    vi.resetModules();
    const expired = await import('../src/swl/fragment');
    expect(expired.takePendingList()).toBeNull();
    expect(sessionStorage.getItem(SWL_PENDING_KEY)).toBeNull();
  });

  it('handles in-tab hashchange to #swl= before router sees it and notifies onPendingList listeners', async () => {
    history.replaceState(null, '', '/#/overview');
    vi.resetModules();
    const frag = await import('../src/swl/fragment');
    const webHistory = createWebHashHistory();
    const router = createRouter({ history: webHistory, routes: stubRoutes });
    createApp(STUB).use(router);
    await router.isReady();
    expect(router.currentRoute.value.path).toBe('/overview');

    const notified = vi.fn();
    const unsub = frag.onPendingList(notified);

    const json = makeSamplePayload();
    history.replaceState(null, '', `/#swl=${encodeURIComponent(json)}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(notified).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe(SWL_TARGET_HASH);
    expect(frag.takePendingList()).toBe(json);
    expect(frag.takePendingList()).toBeNull();

    // Simulate popstate (as real browsers fire on hash navigation): router navigates to /performance?tab=switch, not /overview
    history.replaceState(null, '', `/#swl=${encodeURIComponent(json)}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/performance'));
    expect(router.currentRoute.value.query).toEqual({ tab: 'switch' });
    expect(notified).toHaveBeenCalledTimes(2);
    expect(frag.takePendingList()).toBe(json);

    unsub();
    history.replaceState(null, '', `/#swl=${encodeURIComponent(json)}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(notified).toHaveBeenCalledTimes(2);
    // Still captured in module even with no listener subscribed
    expect(frag.takePendingList()).toBe(json);
    webHistory.destroy();
  });

  it('cleans address and results in unreadable for 64 KB + 1 byte and broken percent codes', async () => {
    // 64 KB + 1 byte
    history.replaceState(null, '', `/#swl=${'a'.repeat(SWL_MAX_FRAGMENT_BYTES + 1)}`);
    vi.resetModules();
    const over = await import('../src/swl/fragment');
    expect(location.hash).toBe(SWL_TARGET_HASH);
    // Must not dump 64 KB+ into sessionStorage
    expect((sessionStorage.getItem(SWL_PENDING_KEY) ?? '').length).toBeLessThan(128);
    const overRaw = over.takePendingList();
    expect(overRaw).toBe('');
    expect(parseReturned(overRaw!)).toEqual({ kind: 'unreadable' });

    // Broken percent-encoding
    history.replaceState(null, '', '/#swl=%E0%A4%A');
    vi.resetModules();
    const broken = await import('../src/swl/fragment');
    expect(location.hash).toBe(SWL_TARGET_HASH);
    const brokenRaw = broken.takePendingList();
    expect(brokenRaw).toBe('');
    expect(parseReturned(brokenRaw!)).toEqual({ kind: 'unreadable' });
  });
});
