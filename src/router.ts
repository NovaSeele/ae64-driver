// Hash router. The start page (Overview) is bundled with the app; every other page is lazy-loaded into its own chunk.
import { createRouter, createWebHashHistory } from 'vue-router';
import type { Router, RouteRecordRaw } from 'vue-router';
import type { Component } from 'vue';
import { getActivePinia } from 'pinia';
import {
  IconAdjustmentsHorizontal, IconBulb, IconCpu, IconCursorText, IconDeviceGamepad2, IconKeyboard, IconLayoutDashboard,
  IconListDetails, IconSettings, IconStack2, IconStethoscope,
} from '@tabler/icons-vue';
import type { MessageKey } from './i18n/vi';
import OverviewPage from './pages/OverviewPage.vue';
import { FIRMWARE_UI_HIDDEN } from './config/firmwareUi';
import { useDeviceStore } from './stores/device';

declare module 'vue-router' {
  interface RouteMeta {
    title: MessageKey;
  }
}

export interface NavItem {
  path: string;
  title: MessageKey;
  icon: Component;
  /** Feature colour (CSS value) of the sidebar icon tile and the top-bar title tile. */
  tone: string;
  /** Shown only when its labs switch is on, or while the firmware page runs (DESIGN FW §3.8). */
  labs?: true;
}

// DESIGN E §3.8: Travel, Advanced keys, Switch, Calibration and Key test are the five tabs of the one Performance item.
// DESIGN F §3.1: the Overview (start page) comes first. DESIGN G §3.1: Profiles after Performance. DESIGN TT §1: the typing
// test after Profiles.
export const NAV: { group: MessageKey; items: NavItem[] }[] = [
  {
    group: 'nav.groupKeyboard',
    items: [
      { path: '/overview', title: 'page.overview', icon: IconLayoutDashboard, tone: 'var(--f-overview)' },
      { path: '/performance', title: 'page.performance', icon: IconAdjustmentsHorizontal, tone: 'var(--f-performance)' },
      { path: '/profiles', title: 'page.profiles', icon: IconStack2, tone: 'var(--f-profiles)' },
      { path: '/typing', title: 'page.typing', icon: IconCursorText, tone: 'var(--f-live)' },
    ],
  },
  {
    group: 'nav.groupCustomize',
    items: [
      { path: '/keymap', title: 'page.keymap', icon: IconKeyboard, tone: 'var(--f-keymap)' },
      { path: '/macro', title: 'page.macro', icon: IconListDetails, tone: 'var(--f-macro)' },
      { path: '/lighting', title: 'page.lighting', icon: IconBulb, tone: 'var(--f-lighting)' },
      { path: '/gamepad', title: 'page.gamepad', icon: IconDeviceGamepad2, tone: 'var(--f-gamepad)' },
    ],
  },
  {
    group: 'nav.groupDevice',
    items: [
      { path: '/settings', title: 'page.settings', icon: IconSettings, tone: 'var(--f-settings)' },
      { path: '/diagnostics', title: 'page.diagnostics', icon: IconStethoscope, tone: 'var(--f-diagnostics)' },
      { path: '/firmware', title: 'page.firmware', icon: IconCpu, tone: 'var(--f-diagnostics)', labs: true },
    ],
  },
];

// ----- the Performance page's tabs (DESIGN E §3.1)
export const PERF_TABS = ['travel', 'advanced', 'switch', 'calibration', 'test'] as const;
export type PerfTab = (typeof PERF_TABS)[number];
export const asPerfTab = (v: unknown): PerfTab | null => ((PERF_TABS as readonly unknown[]).includes(v) ? (v as PerfTab) : null);
/** The last tab used, in this browser (a view preference: nothing goes to the keyboard). `ae64.switchTab` is not read. */
export const PERF_TAB_KEY = 'ae64.perfTab';
export function storedTab(): PerfTab | null {
  try { return asPerfTab(localStorage.getItem(PERF_TAB_KEY)); } catch { return null; }
}
export function saveTab(tab: PerfTab): void {
  try { localStorage.setItem(PERF_TAB_KEY, tab); } catch { /* storage unavailable: the tab is just not remembered */ }
}

export const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/overview' },
  // The start page is bundled with the app (no extra round trip on a first visit); the others stay lazy.
  { path: '/overview', name: 'overview', component: OverviewPage, meta: { title: 'page.overview' } },
  { path: '/keymap', component: () => import('./pages/KeymapPage.vue'), meta: { title: 'page.keymap' } },
  { path: '/performance', component: () => import('./pages/PerformancePage.vue'), meta: { title: 'page.performance' } },
  // Named: the Overview shows its Profile button, tile link and 8th shortcut when this route exists (DESIGN F §3.1).
  { path: '/profiles', name: 'profiles', component: () => import('./pages/ProfilesPage.vue'), meta: { title: 'page.profiles' } },
  // Old links and bookmarks land on the tab that replaced the page; ?key= and ?check= are kept (DESIGN E §3.1).
  { path: '/advanced', redirect: { path: '/performance', query: { tab: 'advanced' } } },
  { path: '/switch', redirect: (to) => ({ path: '/performance', query: { tab: to.query.tab === 'calibration' ? 'calibration' : 'switch' } }) },
  { path: '/calibration', redirect: { path: '/performance', query: { tab: 'calibration' } } },
  { path: '/live', redirect: (to) => ({ path: '/performance', query: { ...to.query, tab: 'test' } }) },
  // DESIGN TT §1: the page, its texts and its scoring are one chunk, loaded only when opened.
  { path: '/typing', component: () => import('./pages/TypingPage.vue'), meta: { title: 'page.typing' } },
  { path: '/lighting', component: () => import('./pages/LightingPage.vue'), meta: { title: 'page.lighting' } },
  { path: '/gamepad', component: () => import('./pages/GamepadPage.vue'), meta: { title: 'page.gamepad' } },
  { path: '/macro', component: () => import('./pages/MacroPage.vue'), meta: { title: 'page.macro' } },
  { path: '/settings', component: () => import('./pages/SettingsPage.vue'), meta: { title: 'page.settings' } },
  {
    path: '/diagnostics',
    // Old bookmarks/links to ?focus=backup land on the Profile page's Backup section (QOL-2 step 3 §4).
    beforeEnter: (to) => (to.query.focus === 'backup' ? { path: '/profiles', query: to.query } : undefined),
    component: () => import('./pages/DiagnosticsPage.vue'),
    meta: { title: 'page.diagnostics' },
  },
  // Behind the labs switch (installFirmwareGuard); its own chunk, never loaded while the switch is off.
  { path: '/firmware', component: () => import('./pages/FirmwarePage.vue'), meta: { title: 'page.firmware' } },
  // Standalone switch-list helper page (not in sidebar; works without a connected keyboard).
  { path: '/switch-list', component: () => import('./pages/SwitchListPage.vue'), meta: { title: 'page.switchList' } },
  { path: '/:pathMatch(.*)*', redirect: '/overview' },
];

/**
 * The URL always names the Performance tab, normalised here rather than replaced in the page (review E, P2-b): the page
 * never renders without a valid tab, and a sidebar click to /performance while on ?tab=switch is the current location
 * ("duplicated": no new history entry). On a generic board (DESIGN MKB §9.2), /gamepad redirects to /overview and
 * Calibration is hidden (redirects to Travel). While FIRMWARE_UI_HIDDEN is true, /gamepad redirects to /overview on every board.
 */
export function installPerfTabGuard(r: Router): void {
  r.beforeEach((to) => {
    const generic = Boolean(getActivePinia() && useDeviceStore().support === 'generic');
    if ((FIRMWARE_UI_HIDDEN || generic) && to.path === '/gamepad') return { path: '/overview' };
    if (to.path === '/performance') {
      const requested = asPerfTab(to.query.tab);
      if (generic && requested === 'calibration') {
        return { path: to.path, query: { ...to.query, tab: 'travel' }, hash: to.hash };
      }
      if (!requested) {
        const stored = storedTab();
        const tab = generic && stored === 'calibration' ? 'travel' : (stored ?? 'travel');
        return { path: to.path, query: { ...to.query, tab }, hash: to.hash };
      }
    }
  });
}

/** What the firmware guard reads (the firmware store, given by main.ts so this file does not import a store). */
export interface FirmwareGate {
  /** The labs switch. */
  enabled: boolean;
  /** A session or rescue mode: the whole app is locked to the firmware page. */
  active: boolean;
  rescue: boolean;
}

/**
 * DESIGN FW §3.4, §3.8: while a firmware session runs (or rescue mode) every path other than /firmware goes back to it; with
 * the switch off and nothing running, /firmware goes to / when hidden (Settings has no switch) or /settings otherwise.
 */
export function installFirmwareGuard(r: Router, gate: () => FirmwareGate): void {
  r.beforeEach((to) => {
    const g = gate();
    if (g.active) {
      if (to.path === '/firmware') return;
      return { path: '/firmware', query: g.rescue ? { rescue: '1' } : {} };
    }
    if (to.path === '/firmware' && (FIRMWARE_UI_HIDDEN || !g.enabled)) {
      return { path: FIRMWARE_UI_HIDDEN ? '/' : '/settings' };
    }
  });
}

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});
installPerfTabGuard(router);
