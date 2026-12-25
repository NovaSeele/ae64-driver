<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { IconLayoutSidebarLeftCollapse, IconLayoutSidebarLeftExpand, IconRefresh } from '@tabler/icons-vue';
import Dialog from '../ui/Dialog.vue';
import Button from '../ui/Button.vue';
import Segmented from '../ui/Segmented.vue';
import WhatsNew from './WhatsNew.vue';
import { useToast } from '../ui/toast';
import { t } from '../../i18n/vi';
import { isLocale, locale, setLocale, type Locale } from '../../i18n/locale';
import { DESKTOP, useUpdateStore } from '../../update';
import { helpWhatsNewSeq } from '../../shell/helpDialog';

const compact = defineModel<boolean>('compact', { default: false });
const update = useUpdateStore();
const desktop = DESKTOP;
const help = ref(false);
const whatsNewRef = ref<InstanceType<typeof WhatsNew> | null>(null);

watch(helpWhatsNewSeq, async () => {
  help.value = true;
  // Wait for Dialog's own open watcher (1 tick) to render and run initial focus, then move to What's new.
  await nextTick();
  await nextTick();
  if (help.value) whatsNewRef.value?.focus();
});

const currentLocale = computed({
  get: () => locale.value,
  set: (val: Locale | null) => {
    if (!isLocale(val)) return;
    void setLocale(val).then((res) => {
      if (res === 'failed') useToast().show(t('lang.loadFailed'), 'error');
    });
  },
});

const LANG_OPTIONS = computed<{ value: Locale; label: string; title: string }[]>(() => [
  { value: 'zh', label: '中', title: t('lang.zh') },
  { value: 'vi', label: 'VI', title: t('lang.vi') },
  { value: 'en', label: 'EN', title: t('lang.en') },
]);

const updatePending = computed(() => update.state === 'available' || update.state === 'deferred');
const updateAccent = computed(
  () => update.state === 'available' || update.state === 'downloading' || update.state === 'deferred' || update.state === 'installing',
);
const updatePill = computed(() => !compact.value);
const updateBusy = computed(
  () => update.state === 'checking' || update.state === 'downloading' || update.state === 'installing',
);
const updateLabel = computed(() => t('nav.update') + (updatePending.value ? t('nav.updateAvailableSuffix') : ''));
const updateAriaLabel = computed(() =>
  updatePill.value
    ? (updatePending.value ? t('nav.updateShort') + t('nav.updateAvailableSuffix') : undefined)
    : updateLabel.value,
);

const ANNOUNCE_CLEAR_MS = 10_000;
const announce = ref('');
let announceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingVisibleListener: (() => void) | null = null;

function stopVisibleWait(): void {
  if (pendingVisibleListener && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', pendingVisibleListener);
  }
  pendingVisibleListener = null;
}

function clearAnnounce(): void {
  if (announceTimer !== null) {
    clearTimeout(announceTimer);
    announceTimer = null;
  }
  stopVisibleWait();
  announce.value = '';
}

function speakOnce(): void {
  if (update.state !== 'available' || !update.foundQuietly) return;
  if (announceTimer !== null) clearTimeout(announceTimer);
  announce.value = t('nav.updateFoundSr', { label: t('nav.updateShort') });
  announceTimer = setTimeout(() => {
    announceTimer = null;
    announce.value = '';
  }, ANNOUNCE_CLEAR_MS);
}

function scheduleAnnounce(): void {
  if (update.state !== 'available' || !update.foundQuietly) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    stopVisibleWait();
    pendingVisibleListener = () => {
      if (document.visibilityState !== 'visible') return;
      stopVisibleWait();
      speakOnce();
    };
    document.addEventListener('visibilitychange', pendingVisibleListener);
    return;
  }
  speakOnce();
}

watch(
  () => update.foundQuietly,
  (found) => {
    if (found) scheduleAnnounce();
    else clearAnnounce();
  },
);

watch(
  () => update.state,
  (st) => {
    if (st !== 'available') clearAnnounce();
  },
);

onBeforeUnmount(clearAnnounce);

function formatUpdateDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  } catch {
    return iso;
  }
}
</script>

<template>
  <div class="side-foot" :class="{ 'side-foot--compact': compact }">
    <div class="side-foot__lang" :title="t('lang.switch')">
      <Segmented v-model="currentLocale" :options="LANG_OPTIONS" :label="t('lang.switch')" size="sm" />
    </div>

    <div class="side-foot__gap" />

    <button
      type="button"
      class="side-foot__btn"
      :class="{ 'side-foot__btn--pill': updatePill, 'side-foot__btn--update': updateAccent }"
      :aria-label="updateAriaLabel"
      :title="updatePill ? undefined : updateLabel"
      aria-haspopup="dialog"
      @click="help = true"
    >
      <template v-if="updatePill">
        <span class="side-foot__icon" aria-hidden="true">
          <IconRefresh class="side-foot__refresh" :class="{ 'side-foot__refresh--spin': updateBusy }" :size="19" stroke-width="1.5" aria-hidden="true" />
          <span v-if="updatePending" class="side-foot__dot" aria-hidden="true" />
        </span>
        <span class="side-foot__pill-label">{{ t('nav.updateShort') }}</span>
      </template>
      <template v-else>
        <IconRefresh class="side-foot__refresh" :class="{ 'side-foot__refresh--spin': updateBusy }" :size="19" stroke-width="1.5" aria-hidden="true" />
        <span v-if="updatePending" class="side-foot__dot" aria-hidden="true" />
      </template>
    </button>

    <button
      type="button"
      class="side-foot__btn"
      :aria-label="compact ? t('nav.expand') : t('nav.collapse')"
      :title="compact ? t('nav.expand') : t('nav.collapse')"
      @click="compact = !compact"
    >
      <component :is="compact ? IconLayoutSidebarLeftExpand : IconLayoutSidebarLeftCollapse" :size="19" stroke-width="1.5" />
    </button>

    <Dialog v-model:open="help" :title="t('help.title')" :width="480">
      <div class="help">
        <p>{{ t('help.body') }}</p>

        <div class="help__update">
          <div class="help__version-row">
            <span class="help__version-text">{{ t('update.version', { version: update.currentVersion }) }}</span>
            <Button
              v-if="update.state === 'idle' || update.state === 'upToDate'"
              size="sm"
              @click="update.check()"
            >
              {{ t('update.check') }}
            </Button>
          </div>

          <div v-if="update.state === 'checking'" class="help__status-row">
            <span class="micro">{{ t('update.checking') }}</span>
          </div>

          <div v-else-if="update.state === 'upToDate'" class="help__status-row help__status-row--ok">
            <span>{{ t('update.upToDate') }}</span>
          </div>

          <template v-else-if="update.state === 'available' && update.availableInfo">
            <div class="help__status-row help__status-row--avail">
              <span>{{ t('update.available', { version: update.availableInfo.version, date: formatUpdateDate(update.availableInfo.builtAt) }) }}</span>
              <Button
                variant="primary"
                size="sm"
                :disabled="!(desktop && update.portable) && update.busyReason !== null"
                :title="!(desktop && update.portable) ? (update.busyReason ?? undefined) : undefined"
                @click="update.apply()"
              >
                {{ t(desktop && update.portable ? 'update.openDownload' : 'update.apply') }}
              </Button>
            </div>
            <div v-if="desktop" class="help__status-row">
              <span>{{ t(update.portable ? 'update.portableHint' : 'update.desktopRestart') }}</span>
            </div>
            <div v-if="update.error" class="help__status-row help__status-row--info" role="status">
              <span>{{ update.error }}</span>
            </div>
          </template>

          <div v-else-if="update.state === 'downloading'" class="help__status-row">
            <span>{{ desktop && typeof update.progress === 'number' ? t('update.downloadingPct', { pct: update.progress }) : t('update.downloading') }}</span>
          </div>

          <template v-else-if="update.state === 'deferred'">
            <div class="help__status-row help__status-row--info" role="status">
              <span>{{ t(desktop ? 'update.deferredDesktop' : 'update.deferred', { version: update.deferredVersion }) }}</span>
              <Button size="sm" :disabled="update.busyReason !== null" :title="update.busyReason ?? undefined" @click="update.reloadNow()">
                {{ t(desktop ? 'update.installNow' : 'update.reloadNow') }}
              </Button>
            </div>
            <div v-if="desktop && update.error" class="help__status-row help__status-row--info" role="status">
              <span>{{ update.error }}</span>
            </div>
          </template>

          <div v-else-if="update.state === 'installing'" class="help__status-row">
            <span>{{ t('update.installing') }}</span>
          </div>

          <div v-else-if="update.state === 'error'" class="help__status-row help__status-row--err">
            <span>{{ t(update.applyFailed ? 'update.applyFailed' : 'update.failed', { error: update.error || '' }) }}</span>
            <Button size="sm" @click="update.check()">
              {{ t('update.retry') }}
            </Button>
          </div>
        </div>

        <h3 class="micro">{{ t('help.shortcuts') }}</h3>
        <dl>
          <dt><kbd>Ctrl</kbd>+<kbd>Z</kbd> · <kbd>Ctrl</kbd>+<kbd>Y</kbd></dt><dd>{{ t('help.shortcutUndo') }}</dd>
          <dt><kbd>Esc</kbd></dt><dd>{{ t('help.shortcutSelect') }}</dd>
        </dl>

        <WhatsNew ref="whatsNewRef" :version="update.currentVersion" />
      </div>
    </Dialog>

    <span class="sr-only" role="status">{{ announce }}</span>
  </div>
</template>

<style scoped>
.side-foot {
  margin-top: auto;
  position: sticky;
  bottom: calc(-1 * var(--s-3));
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 2px;
  margin-bottom: calc(-1 * var(--s-3));
  padding: var(--s-2) 0 var(--s-3);
  background: var(--bg-1);
  border-top: 1px solid var(--line-1);
}
.side-foot__lang { flex-shrink: 0; }
.side-foot__lang :deep(.seg) { padding: 2px; gap: 1px; }
.side-foot__lang :deep(.seg__opt) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 24px;
  padding: 0 5px;
}
.side-foot__gap { flex: 1; }
.side-foot__btn {
  position: relative;
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--fg-3);
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}
.side-foot__btn:hover { color: var(--fg-1); background: var(--bg-2); }
.side-foot__btn--pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  width: auto;
  height: 28px;
  padding: 0 8px 0 7px;
  border: 1px solid var(--line-1);
  border-radius: 999px;
  box-sizing: border-box;
  background: transparent;
  color: var(--fg-2);
  font-size: var(--fs-label);
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 1;
  min-width: 0;
  overflow: hidden;
}
.side-foot__btn--pill:hover {
  background: var(--bg-2);
  color: var(--fg-1);
}
.side-foot__btn--update {
  color: var(--acc);
  background: color-mix(in srgb, var(--acc) var(--soft-pct), transparent);
  border-color: transparent;
}
.side-foot__btn--update:hover {
  color: var(--acc-hover);
  background: color-mix(in srgb, var(--acc) calc(var(--soft-pct) * 1.8), transparent);
}
.side-foot__icon {
  position: relative;
  display: inline-grid;
  flex-shrink: 0;
}
.side-foot__pill-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.side-foot__dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--acc);
  box-shadow: 0 0 0 2px var(--bg-1);
}
.side-foot__icon .side-foot__dot {
  top: -3px;
  right: -3px;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--acc) var(--soft-pct), var(--bg-1));
}
.side-foot__btn--update:hover .side-foot__icon .side-foot__dot {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--acc) calc(var(--soft-pct) * 1.8), var(--bg-1));
}
.side-foot__refresh--spin { animation: side-foot-spin 1s linear infinite; }
@keyframes side-foot-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .side-foot__refresh--spin { animation: none; }
}

/* compact: stacked, 中|VI|EN shrunk to fit the 40px column while keeping >= 24x24px targets */
.side-foot--compact { flex-direction: column; gap: 4px; }
.side-foot--compact .side-foot__gap { display: none; }
.side-foot--compact .side-foot__lang :deep(.seg) { flex-direction: column; align-items: stretch; padding: 2px; gap: 1px; }
.side-foot--compact .side-foot__lang :deep(.seg__opt) { min-width: 24px; height: 24px; padding: 0 4px; font-size: var(--fs-caption); font-weight: 600; }

/* About dialog */
.help { display: flex; flex-direction: column; gap: var(--s-3); }
.help dl { display: grid; grid-template-columns: auto 1fr; gap: 6px 16px; margin: 0; }
.help dt { color: var(--fg-1); }
.help dd { margin: 0; }
.help kbd {
  font: inherit;
  font-size: var(--fs-caption);
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--line-2);
  background: var(--bg-3);
}
.help__update {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: var(--s-3);
  border-radius: var(--r-card);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}
.help__version-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}
.help__version-text {
  font-weight: 600;
  color: var(--fg-1);
  font-size: var(--fs-body);
}
.help__status-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  font-size: var(--fs-label);
  color: var(--fg-2);
}
.help__status-row--ok {
  color: var(--ok);
}
.help__status-row--avail {
  color: var(--ok); /* new version info reads green like "up to date"; the Update button keeps the theme colour */
}
.help__status-row--info {
  color: var(--info);
}
.help__status-row--err {
  color: var(--danger);
}
</style>
