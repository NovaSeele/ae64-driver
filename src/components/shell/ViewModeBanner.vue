<script setup lang="ts">
// View-mode / MKB-W status banner (DESIGN MKB §9.1, §14.14, v6.48): static strip under TopBar while a generic keyboard
// is connected. While `notReleased` applies, renders MKB-V §9.1 verbatim without instantiating useMkbwStore (RG6(u), RG10).
// Announces once per connection and once per state transition via a persistent role="status" region; never on route or locale change.
import { computed, nextTick, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { IconAlertTriangle, IconEye, IconPencil } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import Dialog from '../ui/Dialog.vue';
import { useToast } from '../ui/toast';
import { useDeviceStore } from '../../stores/device';
import { useMkbwStore } from '../../stores/mkbw';
import type { MkbwSessionStop } from '../../stores/mkbw';
import { isReported } from '../../stores/sync';
import { isMkbwUiShown, SETTINGS_MKBW_ROUTE } from '../../lib/mkbwUi';
import { readErrorText } from '../../lib/readErrorText';
import { locale } from '../../i18n/locale';
import { t } from '../../i18n/vi';
import type { MessageKey } from '../../i18n/vi';

type BannerState = 'mkbv' | 'boardStop' | 'sessionStop' | 'paused' | 'on' | 'offFail' | 'offPass';

const SESSION_WHY_KEY: Record<MkbwSessionStop['kind'], MessageKey> = {
  f4: 'mkbw.banner.sessionWhyF4',
  timeout: 'mkbw.banner.sessionWhyTimeout',
  refused: 'mkbw.banner.sessionWhyRefused',
  storage: 'mkbw.banner.sessionWhyStorage',
  unexpected: 'mkbw.banner.sessionWhyUnexpected',
};

const device = useDeviceStore();
const isGeneric = computed(() => device.connected && device.support === 'generic');
const showMkbw = computed(() => isMkbwUiShown(device));
// Lazy store instantiation (RG6(u)): never created on AE64, disconnected, or while notReleased applies.
const mkbw = computed(() => (showMkbw.value ? useMkbwStore() : null));

const bannerEl = ref<HTMLElement | null>(null);
const helpOpen = ref(false);
const restoreConfirmOpen = ref(false);
const turnOffBusy = ref(false);

function queryBannerEnabled(selector: string): HTMLElement | null {
  const root = bannerEl.value;
  if (!root || !root.isConnected) return null;
  const el = root.querySelector<HTMLElement>(selector);
  if (!el || !el.isConnected || (el as HTMLButtonElement).disabled) return null;
  return el;
}

// E2 (v6.48e): when a banner action disables or removes the focused control, move focus instead of leaving it on body.
async function refocusIfLost(pick: () => HTMLElement | null | undefined) {
  await nextTick();
  if (!bannerEl.value || !bannerEl.value.isConnected) return;
  const active = document.activeElement;
  if (active !== document.body && active !== null) return;
  const el = pick();
  if (el && el.isConnected && !(el as HTMLButtonElement).disabled) el.focus();
}

const bannerState = computed<BannerState>(() => {
  const s = mkbw.value;
  if (!s) return 'mkbv';
  if (s.boardStop !== null) return 'boardStop';
  if (s.sessionStop !== null) return 'sessionStop';
  if (s.hasBlockingJournal) return 'paused';
  if (s.writesActive) return 'on';
  if (!s.allGlobalChecksPass) return 'offFail';
  return 'offPass';
});

const isWarn = computed(() =>
  bannerState.value === 'boardStop'
  || bannerState.value === 'sessionStop'
  || bannerState.value === 'paused',
);

const currentTitle = computed(() => {
  switch (bannerState.value) {
    case 'mkbv': return t('mkb.banner.title');
    case 'boardStop': return t('mkbw.banner.boardStopTitle');
    case 'sessionStop': return t('mkbw.banner.sessionStopTitle');
    case 'paused': return t('mkbw.banner.pausedTitle');
    case 'on': return t('mkbw.banner.onTitle');
    case 'offFail':
    case 'offPass': return t('mkbw.banner.viewTitle');
  }
});

const currentBody = computed(() => {
  const s = mkbw.value;
  const name = device.displayName;
  if (!s) return t('mkb.banner.body', { name });
  switch (bannerState.value) {
    case 'boardStop': {
      // v6.48 / V44-8: show the stop record's own sentence; fall back to boardStopBody only if empty.
      const reason = s.boardStop?.reason?.trim() ?? '';
      return reason || t('mkbw.banner.boardStopBody', { name });
    }
    case 'sessionStop': {
      const kind = s.sessionStop?.kind ?? 'unexpected';
      return t('mkbw.banner.sessionStopBody', { why: t(SESSION_WHY_KEY[kind]) });
    }
    case 'paused':
      return t('mkbw.banner.pausedBody', { k: s.blockingTargetCount });
    case 'on':
      return t('mkbw.banner.onBody', { name });
    case 'offFail':
      return t('mkbw.banner.offFailBody', { name, reason: s.firstFailedGlobalCheck?.reason ?? '' });
    case 'offPass':
    case 'mkbv':
      return t('mkbw.banner.offPassBody', { name });
  }
});

const activeBaseline = computed(() => {
  const s = mkbw.value;
  if (!s) return null;
  void s.optInBackupTaken;
  return s.getBaseline(device.activeProfile);
});

const bannerRestoreDisabledReason = computed<string | null>(() => {
  const s = mkbw.value;
  if (!s || bannerState.value !== 'on') return null;
  void device.addressFailureTick;
  void s.featureChecks;
  void s.optInBackupTaken;
  return s.restoreStartRefusal({ kind: 'baseline', profile: device.activeProfile });
});

function formatBackupTime(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(locale.value, { dateStyle: 'short', timeStyle: 'short' }).format(d);
}

async function onTurnOff() {
  const s = mkbw.value;
  if (!s || turnOffBusy.value || s.restoreRunning) return;
  turnOffBusy.value = true;
  const connAtClick = device.connection;
  try {
    await s.disableWrites();
  } finally {
    turnOffBusy.value = false;
    if (device.connection === connAtClick) {
      await refocusIfLost(() =>
        queryBannerEnabled('[data-testid="view-mode-turn-on"]')
        ?? queryBannerEnabled('a[href]'),
      );
    }
  }
}

async function onConfirmRestore() {
  const s = mkbw.value;
  restoreConfirmOpen.value = false;
  if (!s) return;
  const connAtClick = device.connection;
  try {
    await s.restoreFromBaseline(device.activeProfile);
  } catch (err) {
    if (!isReported(err)) useToast().show(readErrorText(err), 'error');
  } finally {
    if (device.connection === connAtClick) {
      await refocusIfLost(() =>
        queryBannerEnabled('[data-testid="view-mode-restore"]')
        ?? queryBannerEnabled('[data-testid="view-mode-turn-on"]')
        ?? queryBannerEnabled('a[href]'),
      );
    }
  }
}

watch(
  () => [device.connection, mkbw.value?.writesActive ?? false] as const,
  ([, active]) => {
    if (!active) restoreConfirmOpen.value = false;
  },
);

watch(
  () => device.connection,
  () => {
    helpOpen.value = false;
    restoreConfirmOpen.value = false;
  },
);

const announcement = ref('');
let announcedConnection = -1;
let announcedState: BannerState | null = null;

// Watch only connection identity/state and bannerState — intentionally NOT locale or route — so page and language changes never re-announce (M17, F10).
watch(
  () => [device.connection, device.connected, device.support, showMkbw.value, bannerState.value] as const,
  ([conn, connected, support, mkbwOn, state]) => {
    if (connected && support === 'generic') {
      const key: BannerState = mkbwOn ? state : 'mkbv';
      if (conn !== announcedConnection || key !== announcedState) {
        announcedConnection = conn;
        announcedState = key;
        announcement.value = key === 'mkbv'
          ? t('mkb.banner.announce', { name: device.displayName })
          : t('mkbw.banner.announce', { title: currentTitle.value, body: currentBody.value });
      }
    } else {
      announcedConnection = -1;
      announcedState = null;
      announcement.value = '';
    }
  },
  { immediate: true },
);
</script>

<template>
  <div
    v-if="isGeneric"
    ref="bannerEl"
    class="vmb"
    :class="{ 'vmb--warn': isWarn }"
    data-testid="view-mode-banner"
    :data-banner-state="bannerState"
  >
    <IconAlertTriangle v-if="isWarn" class="vmb__icon" :size="16" stroke-width="1.75" aria-hidden="true" />
    <IconPencil v-else-if="bannerState === 'on'" class="vmb__icon" :size="16" stroke-width="1.75" aria-hidden="true" />
    <IconEye v-else class="vmb__icon" :size="16" stroke-width="1.75" aria-hidden="true" />

    <p class="vmb__text">
      <strong class="vmb__title">{{ currentTitle }}</strong>
      {{ ' — ' }}{{ currentBody }}
      <button
        v-if="bannerState === 'mkbv'"
        type="button"
        class="vmb__why"
        data-testid="view-mode-why"
        @click="helpOpen = true"
      >{{ t('mkb.banner.why') }}</button>
      <RouterLink
        v-else-if="bannerState === 'boardStop' || bannerState === 'sessionStop' || bannerState === 'paused'"
        :to="SETTINGS_MKBW_ROUTE"
        class="vmb__why"
        data-testid="view-mode-recover"
      >{{ t('mkbw.stop.howToRecover') }}</RouterLink>
      <RouterLink
        v-else-if="bannerState === 'offFail'"
        :to="SETTINGS_MKBW_ROUTE"
        class="vmb__why"
        data-testid="view-mode-why"
      >{{ t('mkbw.banner.why') }}</RouterLink>
      <RouterLink
        v-else-if="bannerState === 'offPass'"
        :to="SETTINGS_MKBW_ROUTE"
        class="vmb__why"
        data-testid="view-mode-turn-on"
      >{{ t('mkbw.card.turnOn') }}</RouterLink>
    </p>

    <div v-if="bannerState === 'on' && mkbw" class="vmb__actions">
      <Button
        size="sm"
        variant="ghost"
        :disabled="bannerRestoreDisabledReason !== null"
        :title="bannerRestoreDisabledReason ?? undefined"
        data-testid="view-mode-restore"
        @click="restoreConfirmOpen = true"
      >
        {{ t('mkbw.restore.action') }}
      </Button>
      <span
        v-if="bannerRestoreDisabledReason"
        class="vmb__reason"
        data-testid="view-mode-restore-reason"
      >{{ bannerRestoreDisabledReason }}</span>
      <Button
        size="sm"
        variant="ghost"
        :disabled="mkbw.restoreRunning || turnOffBusy"
        :title="mkbw.restoreRunning ? t('mkbw.restore.running') : undefined"
        data-testid="view-mode-turn-off"
        @click="onTurnOff"
      >
        {{ t('mkbw.card.turnOff') }}
      </Button>
    </div>
  </div>
  <span class="sr-only" role="status" data-testid="view-mode-announce">{{ announcement }}</span>
  <Dialog v-model:open="helpOpen" :title="t('help.title')" :width="480">
    <p class="vmb__help">{{ t('help.body') }}</p>
  </Dialog>
  <Dialog v-model:open="restoreConfirmOpen" :title="t('mkbw.restore.action')" :width="460" describe>
    <p class="vmb__help">
      {{ t('mkbw.restore.bannerConfirm', { n: device.activeProfile + 1, time: formatBackupTime(activeBaseline?.at) }) }}
    </p>
    <template #footer>
      <Button variant="ghost" data-testid="view-mode-restore-cancel" @click="restoreConfirmOpen = false">
        {{ t('pf.cancel') }}
      </Button>
      <Button variant="danger" data-testid="view-mode-restore-confirm" @click="onConfirmRestore">
        {{ t('mkbw.restore.action') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
/* Height reserved before first paint after connect so the page below never jumps (DESIGN MKB §9.1). */
.vmb {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
  min-height: 40px;
  padding: 8px var(--s-6) 8px calc(var(--s-7) - 3px);
  background: var(--bg-2);
  border-left: 3px solid var(--acc);
  border-bottom: 1px solid var(--line-1);
  color: var(--fg-1);
  font-size: var(--fs-label);
  line-height: 18px;
}
.vmb--warn {
  border-left-color: var(--warn);
}
.vmb__icon {
  flex: none;
  color: var(--fg-2);
}
.vmb--warn .vmb__icon {
  color: var(--warn);
}
.vmb__text {
  margin: 0;
  min-width: 0;
  flex: 1 1 220px;
  overflow-wrap: anywhere;
}
.vmb__title {
  font-weight: 600;
}
/* Underlined at all times (WCAG 1.4.1, R15): colour alone does not mark a link. */
.vmb__why {
  margin-left: 6px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--fg-2);
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.vmb__why:hover {
  color: var(--fg-1);
}
.vmb__why:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
  border-radius: 3px;
}
.vmb__actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
  margin-left: auto;
  min-width: 0;
}
.vmb__reason {
  color: var(--fg-2);
  font-size: var(--fs-label);
  overflow-wrap: anywhere;
}
.vmb__help {
  margin: 0;
  line-height: 1.55;
  color: var(--fg-2);
}
@media (max-width: 768px) {
  .shell--generic .vmb {
    padding: 8px var(--s-4) 8px calc(var(--s-4) - 3px);
  }
  .shell--generic .vmb__actions {
    margin-left: 0;
  }
}
</style>
