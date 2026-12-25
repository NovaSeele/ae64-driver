<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { installDropGuard } from './composables/dropGuard';
import { IconLoader2 } from '@tabler/icons-vue';
import Sidebar from './components/shell/Sidebar.vue';
import TopBar from './components/shell/TopBar.vue';
import ViewModeBanner from './components/shell/ViewModeBanner.vue';
import ConnectScreen from './components/shell/ConnectScreen.vue';
import InstallOverlay from './components/shell/InstallOverlay.vue';
import Wallpaper from './components/shell/Wallpaper.vue';
import SwitchListConfirmDialog from './components/switch/SwitchListConfirmDialog.vue';
import { startWallpaper } from './data/wallpaperState';
import ToastHost from './components/ui/Toast.vue';
import Button from './components/ui/Button.vue';
import { useUpdateStore } from './update';
import { keyboardBusyKind } from './update/busy';
import { useRoute, useRouter } from 'vue-router';
import { createSafePad, toastSafeTarget, useToast } from './components/ui/toast';
import { takeAppcfgDone } from './data/appcfgDone';
import { startWhatsNew, writeSeenVersion } from './data/whatsNew';
import { takeMoveDone } from './move/moveDone';
import { openWhatsNew } from './shell/helpDialog';
import { useDeviceStore } from './stores/device';
import { isBoardFlowDialogVisible } from './stores/boardFlow';
import { getActiveBoardOps } from './stores/boardOps';
import { PROFILE_SLOTS } from './lib/boardState';
import { PART_KEYS, capitalizePart } from './lib/boardSummary';
import { useGamepadStore } from './stores/gamepad';
import { useHistoryStore } from './stores/history';
import { useSettingsStore } from './stores/settings';
import { useSyncStore } from './stores/sync';
import { useFirmwareStore } from './stores/firmware';
import { useSwitchListStore } from './stores/switchList';
import { useSwitchFetchStore } from './stores/switchFetch';
import { t } from './i18n/vi';

const SIDEBAR_KEY = 'ae64.sidebarCollapsed';
const device = useDeviceStore();
const history = useHistoryStore();
const settings = useSettingsStore();
const sync = useSyncStore();
// The keyboard restarts its USB interface after a polling-rate change: keep the page and say so.
const usbRestarting = computed(() => settings.pollingState === 'applying' || settings.pollingState === 'reconnecting');
// Showing / hiding the Xbox controller re-enumerates the keyboard: the Gamepad page stays (busy) until it is back.
const gamepad = useGamepadStore();
// A firmware session (and rescue mode) keeps the page while the keyboard is off USB or in its bootloader (DESIGN FW §3.3).
const firmware = useFirmwareStore();
const switchList = useSwitchListStore();
useSwitchFetchStore();
const keepPage = computed(() => usbRestarting.value || gamepad.usbBusy || firmware.active);
const route = useRoute();
const showRoute = computed(() => device.connected || keepPage.value || route.path === '/switch-list');
const router = useRouter();
const update = useUpdateStore();
const activeBoardOps = computed(() => getActiveBoardOps());
const boardOpsRunning = computed(() => (activeBoardOps.value?.phase ?? 'idle') !== 'idle');
const showShellBoardProgress = computed(() => boardOpsRunning.value && route.path !== '/profiles');
const shellBoardProgressText = computed(() => {
  const at = activeBoardOps.value?.progress ?? null;
  if (!at) return t('bk.moving');
  if (at.profile === null) return t(at.section === 'macros' ? 'bk.macros' : 'bk.settings');
  return t('bk.progress', { n: at.profile + 1, total: PROFILE_SLOTS, part: capitalizePart(t(PART_KEYS[at.section])) });
});
// One polite live region outside the inert shell for downloads and off-page runs; silent while the dialog speaks itself.
const shellBoardAnnounced = ref('');
let lastBoardAnnouncedKey: string | null = null;
watch(
  () => [
    boardOpsRunning.value,
    isBoardFlowDialogVisible(),
    activeBoardOps.value?.progress?.profile ?? null,
    activeBoardOps.value?.progress?.section ?? null,
  ] as const,
  ([running, dialogVisible, profile, section]) => {
    if (!running || dialogVisible) {
      shellBoardAnnounced.value = '';
      lastBoardAnnouncedKey = null;
      return;
    }
    if (!section) return;
    const key = profile !== null ? `p:${profile}` : `s:${section}`;
    if (key !== lastBoardAnnouncedKey) {
      lastBoardAnnouncedKey = key;
      shellBoardAnnounced.value = shellBoardProgressText.value;
    }
  },
);
// A keyboard found in its bootloader (at connect, or after a lost write) opens the firmware page in rescue mode.
watch(() => firmware.rescue, (on) => {
  if (on) void router.push({ path: '/firmware', query: { rescue: '1' } });
});
// A generic board connected while on an AE64-only page leaves it at once (DESIGN MKB §9.2).
watch(() => device.support, (s) => {
  if (s !== 'generic') return;
  if (route.path === '/gamepad') void router.replace('/overview');
  else if (route.path === '/performance' && route.query.tab === 'calibration') {
    void router.replace({ path: '/performance', query: { ...route.query, tab: 'travel' } });
  }
}, { immediate: true });
// Storage may throw (blocked site data, some private windows): the sidebar then opens expanded and is not remembered (W-14).
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}
const collapsed = ref(readCollapsed());
watch(collapsed, (v) => {
  try {
    localStorage.setItem(SIDEBAR_KEY, v ? '1' : '0');
  } catch {
    // not remembered
  }
});

// Below this width the sidebar folds into the rail so the page keeps its room.
const NARROW_QUERY = '(max-width: 1249px)';
let narrowMql: MediaQueryList | null = null;
const onNarrow = (e: MediaQueryListEvent) => { if (e.matches) collapsed.value = true; };

// Toast spacer at the bottom of the page scroller: kept while on screen when a toast closes, so the page never jumps.
const scroller = ref<HTMLElement | null>(null);
const safePad = ref(0);
const pad = createSafePad(() => scroller.value, (px) => { safePad.value = px; });
watch(toastSafeTarget, (v) => pad.setTarget(v));
watch(() => route.path, () => pad.reset());
/**
 * A new page (path) starts at the top: the scroller is reset once the old page has left and before the new one is
 * inserted, so the old page is not pulled up while it fades and a page that scrolls itself on mount (a deep link, the
 * live page's ?check=1) still does. A query change (a tab, ?key=) keeps the scroll: the page is the same component.
 */
function pageToTop(): void {
  if (scroller.value) scroller.value.scrollTop = 0;
}

// What's new toast waits while a write, calibration, firmware session, auto-reconnect or startup dialog is active (QOL §9).
const newsBlocked = computed(
  () => keyboardBusyKind() !== null
    || sync.state === 'writing'
    || sync.state === 'pending'
    || sync.held
    || device.status === 'connecting'
    || firmware.rescue
    || switchList.pendingConfirm !== null
    || update.state === 'installing',
);

let removeShortcuts: (() => void) | null = null;
let removeDropGuard: (() => void) | null = null;
let stopNewsWatch: (() => void) | null = null;
onMounted(() => {
  // Read seenVersion and lastDevice before tryAutoReconnect() can write ae64.lastDevice (QOL §9).
  const pendingNews = startWhatsNew(update.currentVersion);
  switchList.start();
  // A file dropped outside a drop zone must not open in this tab (it would end the keyboard session).
  removeDropGuard = installDropGuard();
  // An app-settings import or reset just reloaded the page (DESIGN H §3.6): say it worked, once.
  const done = takeAppcfgDone();
  if (done) useToast().show(t(done === 'import' ? 'appcfg.doneImport' : 'appcfg.doneReset'), 'success');
  const moved = takeMoveDone();
  if (moved) {
    const text = moved === 'wall' ? `${t('move.doneToast')} ${t('move.wallFailed')}` : t('move.doneToast');
    useToast().show(text, moved === 'wall' ? 'warn' : 'success', 8000);
  }
  removeShortcuts = history.installShortcuts();
  if (typeof window.matchMedia === 'function') {
    narrowMql = window.matchMedia(NARROW_QUERY);
    if (narrowMql.matches) collapsed.value = true;
    narrowMql.addEventListener('change', onNarrow);
  }
  if (import.meta.env.DEV && typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('mock')) {
    void import('./protocol/mockGeneric').then(({ devMockNameFromSearch, devQuirksFromSearch }) => {
      const mock = devMockNameFromSearch();
      // `?quirk=` (dev only, with `?mock=`) sets the mock's quirks, for the stop states of RG12.
      if (mock) void device.connectGenericMock(mock, { quirks: devQuirksFromSearch() });
      else void device.tryAutoReconnect();
    });
  } else {
    void device.tryAutoReconnect();
  }
  if (pendingNews) {
    let shown = false;
    const showOnce = (blocked: boolean): void => {
      if (shown || blocked) return;
      shown = true;
      stopNewsWatch?.();
      stopNewsWatch = null;
      writeSeenVersion(pendingNews.version);
      useToast().show(
        t('news.updated', { version: pendingNews.version }),
        'info',
        8000,
        { label: t('news.open'), run: () => openWhatsNew() },
      );
    };
    if (!newsBlocked.value) showOnce(false);
    else stopNewsWatch = watch(newsBlocked, showOnce);
  }
  // The wallpaper (DESIGN J §5.7): read from IndexedDB after the first page is painted, never before.
  void startWallpaper();
});
onBeforeUnmount(() => {
  stopNewsWatch?.();
  stopNewsWatch = null;
  removeShortcuts?.();
  removeDropGuard?.();
  pad.stop();
  narrowMql?.removeEventListener('change', onNarrow);
});
</script>

<template>
  <div class="shell" :class="{ 'shell--collapsed': collapsed, 'shell--generic': device.support === 'generic' }" :inert="update.state === 'installing' || boardOpsRunning || undefined">
    <Sidebar v-model:compact="collapsed" />
    <main class="main">
      <Wallpaper />
      <div v-if="update.chunkFailed" class="main__stale" role="alert" data-test="chunk-failed">
        <span>{{ t('update.chunkFailed') }}</span>
        <Button size="sm" variant="primary" :disabled="update.busyReason !== null" :title="update.busyReason ?? undefined" @click="update.reloadNow()">
          {{ t('update.reloadNow') }}
        </Button>
      </div>
      <TopBar v-if="device.connected || keepPage" />
      <ViewModeBanner />
      <div v-if="showRoute" ref="scroller" class="main__scroll" :style="{ paddingBottom: `${safePad}px`, scrollPaddingBottom: `${toastSafeTarget}px` }">
        <RouterView v-slot="{ Component, route }">
          <Transition name="page" mode="out-in" @before-enter="pageToTop">
            <component :is="Component" :key="route.path" />
          </Transition>
        </RouterView>
      </div>
      <ConnectScreen v-else />
      <div v-if="usbRestarting" class="main__wait" role="status" aria-live="polite">
        <IconLoader2 class="main__spin" :size="22" stroke-width="1.5" aria-hidden="true" />
        <span>{{ t('settings.pollingOverlay') }}</span>
      </div>
    </main>
    <SwitchListConfirmDialog />
    <ToastHost />
    <InstallOverlay :open="update.state === 'installing'" />
    <Teleport to="body">
      <div v-if="showShellBoardProgress" class="bk-shell" data-test="board-ops-banner">
        <IconLoader2 class="main__spin" :size="18" stroke-width="1.6" aria-hidden="true" />
        <div class="bk-shell__text">
          <span class="bk-shell__step num">{{ shellBoardProgressText }}</span>
          <span class="bk-shell__sub">{{ t('bk.moving') }}</span>
        </div>
      </div>
      <span class="sr-only" role="status" aria-live="polite" data-test="board-ops-live">{{ shellBoardAnnounced }}</span>
    </Teleport>
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  height: 100%;
  min-width: 1044px;
}
.shell--collapsed { min-width: 900px; }
/* Generic boards must fit 75%/80% grids at 360 and 768 px without horizontal page scroll (DESIGN MKB §8.8). */
@media (width < 900px) {
  .shell--generic { min-width: 0; }
}
.main {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background-color: var(--bg-0);
  background-image: var(--bg-art);
  /* its own stacking context: the wallpaper (z-index -1) sits above this background and below every other child (DESIGN J §3.5) */
  isolation: isolate;
}
.main__scroll {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
}
.main__wait {
  position: absolute;
  inset: 0;
  z-index: 50;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--s-3);
  background: var(--glass);
  backdrop-filter: blur(2px);
  color: var(--fg-1);
  font-size: var(--fs-card);
}
.main__stale {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  padding: var(--s-2) var(--s-4);
  background: var(--bg-2);
  border-bottom: 1px solid var(--acc);
  color: var(--fg-1);
  font-size: var(--fs-body);
}
.main__spin { color: var(--acc); animation: main-spin 0.9s linear infinite; }
@keyframes main-spin { to { transform: rotate(360deg); } }
.bk-shell {
  position: fixed;
  left: 50%;
  bottom: 20px;
  transform: translateX(-50%);
  z-index: 150;
  display: flex;
  align-items: center;
  gap: var(--s-3);
  max-width: min(520px, calc(100vw - 32px));
  padding: 12px 16px;
  border-radius: var(--r-card);
  background: var(--bg-2);
  border: 1px solid var(--acc);
  box-shadow: var(--shadow-case);
  color: var(--fg-1);
}
.bk-shell__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.bk-shell__step {
  font-size: var(--fs-label);
  font-weight: 600;
}
.bk-shell__sub {
  font-size: var(--fs-caption);
  color: var(--fg-3);
}
</style>
