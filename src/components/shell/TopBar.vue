<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import { IconAlertTriangle, IconArrowBackUp, IconArrowForwardUp, IconCircleCheck, IconLoader2, IconRefresh } from '@tabler/icons-vue';
import IconButton from '../ui/IconButton.vue';
import Tooltip from '../ui/Tooltip.vue';
import { useCalibrationStore } from '../../stores/calibration';
import { getActiveBoardOps } from '../../stores/boardOps';
import { useDeviceStore } from '../../stores/device';
import { useFirmwareStore } from '../../stores/firmware';
import { useHistoryStore } from '../../stores/history';
import { useMkbwStore } from '../../stores/mkbw';
import type { MkbwSessionStop } from '../../stores/mkbw';
import { useSyncStore } from '../../stores/sync';
import { isMkbwUiShown } from '../../lib/mkbwUi';
import { NAV } from '../../router';
import { t } from '../../i18n/vi';
import type { MessageKey } from '../../i18n/vi';

const SESSION_WHY_KEY: Record<MkbwSessionStop['kind'], MessageKey> = {
  f4: 'mkbw.banner.sessionWhyF4',
  timeout: 'mkbw.banner.sessionWhyTimeout',
  refused: 'mkbw.banner.sessionWhyRefused',
  storage: 'mkbw.banner.sessionWhyStorage',
  unexpected: 'mkbw.banner.sessionWhyUnexpected',
};

const route = useRoute();
const history = useHistoryStore();
const sync = useSyncStore();
const device = useDeviceStore();
const isGeneric = computed(() => device.support === 'generic');
const showMkbw = computed(() => isMkbwUiShown(device));
// Lazy instantiation (RG6(u)): never create the mkbw store on AE64, ae64-unlisted, or disconnected.
const mkbw = computed(() => (showMkbw.value ? useMkbwStore() : null));
const showRight = computed(() => {
  if (!isGeneric.value) return true;
  const s = mkbw.value;
  if (!s) return false;
  return s.writesActive || s.writesEnabled || s.boardStop !== null || s.sessionStop !== null || s.journalPaused;
});
const calibration = useCalibrationStore();
const calibrating = computed(() => calibration.phase !== 'idle' || device.calibrationLocked());
const boardOpsBusy = computed(() => (getActiveBoardOps()?.phase ?? 'idle') !== 'idle');
const firmware = useFirmwareStore();
/** A firmware session or rescue mode (DESIGN FW §3.4): the pill says so (warn colours), undo / redo are off. */
const fwPill = computed(() => (firmware.active ? t(firmware.rescue ? 'fw.pillRescue' : 'fw.pill') : null));
// E3 (v6.48e): while MKB-W is shown and the banner is in boardStop / sessionStop / paused, the pill mirrors its title in warn tone.
const stopPill = computed(() => {
  const s = mkbw.value;
  if (!s) return null;
  if (s.boardStop !== null) {
    const reason = s.boardStop.reason?.trim() ?? '';
    return {
      text: t('mkbw.banner.boardStopTitle'),
      tip: sync.lastProblem || reason || t('mkbw.banner.boardStopBody', { name: device.displayName }),
    };
  }
  if (s.sessionStop !== null) {
    const kind = s.sessionStop.kind ?? 'unexpected';
    return {
      text: t('mkbw.banner.sessionStopTitle'),
      tip: sync.lastProblem || t('mkbw.banner.sessionStopBody', { why: t(SESSION_WHY_KEY[kind]) }),
    };
  }
  if (s.journalPaused) {
    return {
      text: t('mkbw.banner.pausedTitle'),
      tip: sync.lastProblem || t('mkbw.banner.pausedBody', { k: s.journalPausedCount }),
    };
  }
  return null;
});
// Why undo/redo is unavailable right now (shown as the tooltip), or null when only the stack is empty.
const histBlock = computed(() => {
  if (fwPill.value) return fwPill.value;
  if (calibrating.value) return t('history.disabledCalibrating');
  if (boardOpsBusy.value) return t('bk.busy');
  if (mkbw.value && (mkbw.value.boardStop !== null || mkbw.value.sessionStop !== null)) return t('mkbw.history.locked');
  if (mkbw.value?.restoreRunning) return t('mkbw.restore.running');
  if (history.suspended) return t('history.disabledDraft');
  return null;
});
const undoLabel = computed(() => histBlock.value
  ?? (history.undoLabel ? `${t('history.undo')}: ${history.undoLabel} (Ctrl+Z)` : `${t('history.undo')} (Ctrl+Z)`));
const redoLabel = computed(() => histBlock.value
  ?? (history.redoLabel ? `${t('history.redo')}: ${history.redoLabel} (Ctrl+Y)` : `${t('history.redo')} (Ctrl+Y)`));
const title = computed(() => (route.meta.title ? t(route.meta.title) : ''));
const nav = computed(() => NAV.flatMap((g) => g.items).find((it) => it.path === route.path));
const busy = computed(() => sync.state === 'pending' || sync.state === 'writing');
// "Saved": the pill takes focus and has one bubble, the last save's problem if any, else the promise (DESIGN H §3.2).
const saved = computed(() => sync.state === 'saved');
const savedTip = computed(() => (sync.lastProblem ? t('sync.lastProblem', { msg: sync.lastProblem }) : t('sync.savedHelp')));
// In a narrow window the pill's text can end in an ellipsis: the bubble then starts with the whole text. Measured when
// the pointer or the focus arrives, before the bubble opens.
const pillEl = ref<HTMLElement | null>(null);
const cut = ref(false);
function measurePill() {
  const el = pillEl.value?.querySelector<HTMLElement>('.pill__text');
  cut.value = !!el && el.scrollWidth > el.clientWidth;
}
const withCut = (text: string, tip: string) => (cut.value ? [text, tip].filter(Boolean).join(' — ') : tip);
</script>

<template>
  <header class="top">
    <div class="top__head">
      <span v-if="nav" class="tile" :style="{ '--f': nav.tone }"><component :is="nav.icon" :size="18" stroke-width="1.5" aria-hidden="true" /></span>
      <h2 class="top__title">{{ title }}</h2>
    </div>
    <div v-if="showRight" class="top__right">
      <!-- Always wrapped (disabled when not saved): the live region is never re-created, so "Saved" is still announced. -->
      <Tooltip :text="stopPill ? withCut(stopPill.text, stopPill.tip) : savedTip" class="top__sync" placement="bottom" :disabled="!!fwPill || (!stopPill && !saved)">
        <div
          ref="pillEl"
          class="pill"
          :class="fwPill ? 'pill--fw' : stopPill ? 'pill--stop' : `pill--${sync.state}`"
          role="status"
          :aria-live="stopPill && !fwPill ? 'off' : 'polite'"
          :tabindex="!fwPill && (stopPill || saved) ? 0 : undefined"
          @pointerenter="measurePill"
          @focusin="measurePill"
          :aria-describedby="saved && !fwPill && !stopPill ? 'sync-saved-help' : undefined"
        >
          <template v-if="fwPill">
            <IconAlertTriangle :size="15" stroke-width="1.5" aria-hidden="true" />
            <span class="pill__text">{{ fwPill }}</span>
          </template>
          <template v-else-if="stopPill">
            <IconAlertTriangle :size="15" stroke-width="1.5" aria-hidden="true" />
            <span class="pill__text">{{ stopPill.text }}</span>
          </template>
          <template v-else>
            <IconLoader2 v-if="busy" class="pill__spin" :size="15" stroke-width="1.5" aria-hidden="true" />
            <IconAlertTriangle v-else-if="sync.state === 'error'" :size="15" stroke-width="1.5" aria-hidden="true" />
            <IconCircleCheck v-else :size="15" stroke-width="1.5" aria-hidden="true" />
            <Tooltip v-if="sync.state === 'error'" :text="withCut(t('sync.error'), sync.lastError ?? '')" class="pill__errtip" placement="bottom">
              <span class="pill__text">{{ t('sync.error') }}</span>
            </Tooltip>
            <span v-else class="pill__text">{{ busy ? t('sync.writing') : t('sync.saved') }}</span>
            <span v-if="saved" id="sync-saved-help" hidden>{{ savedTip }}</span>
            <button v-if="!isGeneric && sync.state === 'error'" type="button" class="pill__retry" :aria-label="t('sync.retry')" :title="t('sync.retry')" @click="sync.retry()">
              <IconRefresh :size="14" stroke-width="1.5" />
            </button>
          </template>
        </div>
      </Tooltip>
      <div class="top__hist">
        <IconButton
          :icon="IconArrowBackUp"
          :label="undoLabel"
          :disabled="!history.canUndo || calibrating || firmware.active || boardOpsBusy"
          @click="history.undo()"
        />
        <IconButton
          :icon="IconArrowForwardUp"
          :label="redoLabel"
          :disabled="!history.canRedo || calibrating || firmware.active || boardOpsBusy"
          @click="history.redo()"
        />
      </div>
    </div>
  </header>
</template>

<style scoped>
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-4);
  height: var(--topbar-h);
  padding: 0 var(--s-6) 0 var(--s-7);
  border-bottom: 1px solid var(--line-1);
  background: var(--glass);
  backdrop-filter: blur(8px);
  flex: none;
  /* a layer above the page, so page controls never paint over its tooltips; every overlay (50 and up) stays above it */
  position: relative;
  z-index: 10;
}
.top__head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.tile {
  display: grid;
  place-items: center;
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--acc) 16%, transparent);
  color: var(--acc);
}
.top__title { font-size: var(--fs-section); }
.top__right { display: flex; align-items: center; gap: var(--s-4); }
.top__hist { display: flex; gap: 2px; padding-left: var(--s-3); border-left: 1px solid var(--line-1); }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 28px;
  padding: 0 12px;
  border-radius: 14px;
  font-size: var(--fs-label);
  font-weight: 500;
  border: 1px solid var(--line-1);
  background: var(--bg-2);
  color: var(--fg-2);
  white-space: nowrap;
  transition: color var(--t-med) var(--ease), background var(--t-med) var(--ease), border-color var(--t-med) var(--ease);
}
.pill--saved { color: var(--ok); }
.pill--pending, .pill--writing { color: var(--fg-1); }
.pill--fw { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, transparent); background: color-mix(in srgb, var(--warn) 12%, transparent); }
/* E3 (v6.48e): the text stays --fg-1 as on the banner (warn text on the 82% top bar over a dark wallpaper fell to 3.1:1); the icon and border carry the warn tone. */
.pill--stop { color: var(--fg-1); border-color: color-mix(in srgb, var(--warn) 45%, transparent); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.pill--stop > svg { color: var(--warn); }
.pill--error { color: var(--danger); background: var(--danger-soft); border-color: var(--danger-line); padding-right: 4px; }
.pill__spin { animation: spin 0.9s linear infinite; color: var(--acc); }
@keyframes spin { to { transform: rotate(360deg); } }
.pill__retry {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 11px;
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger);
}
.pill__retry:hover { background: color-mix(in srgb, var(--danger) 22%, transparent); }
@media (width < 900px) {
  .shell--generic .top { padding: 0 var(--s-4); gap: var(--s-2); }
  .shell--generic .top__title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* One line always: the title gives way first (down to its icon), then the pill's text ends in an ellipsis. */
  .shell--generic .top__head { flex: 0 1 auto; min-width: 26px; }
  .shell--generic .top__right { flex: none; max-width: calc(100% - 26px - var(--s-2)); gap: var(--s-2); }
  .shell--generic .top__hist { flex: none; padding-left: var(--s-2); }
  .shell--generic .top__sync, .shell--generic .pill, .shell--generic .pill__errtip { min-width: 0; }
  .shell--generic .pill > svg { flex: none; }
  .shell--generic .pill__text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
}
/* "Saved" is the resting state: its icon alone, so the title stays readable. The text stays for screen readers (live region). */
@media (width < 480px) {
  .shell--generic .pill { padding: 0 7px; gap: 4px; }
  .shell--generic .pill--saved { width: 28px; padding: 0; justify-content: center; }
  .shell--generic .pill--saved .pill__text { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
}
</style>
