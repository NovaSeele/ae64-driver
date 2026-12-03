<script setup lang="ts">
// Single-line locked-page notice for generic boards (DESIGN MKB §14.14, PLAN-3b-ui §2.4).
// Lazily accesses `useMkbwStore()` only when `isMkbwUiShown(device)` is true (RG6(u)).
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { t } from '../../i18n/vi';
import { isMkbwUiShown, SETTINGS_MKBW_ROUTE } from '../../lib/mkbwUi';
import type { WriteKind } from '../../protocol/genericWrite';
import { useDeviceStore } from '../../stores/device';
import { useMkbwStore } from '../../stores/mkbw';

const props = defineProps<{ kind: WriteKind }>();

const device = useDeviceStore();

type LineState =
  | { mode: 'readOnly' }
  | { mode: 'unavailable'; reason: string };

const show = computed(() => isMkbwUiShown(device) && !device.canWrite(props.kind));

const state = computed<LineState | null>(() => {
  if (!show.value) return null;
  const mkbw = useMkbwStore();
  if (mkbw.restoreRunning) {
    return { mode: 'unavailable', reason: t('mkbw.restore.running') };
  }
  if (!mkbw.allGlobalChecksPass) {
    return { mode: 'unavailable', reason: mkbw.firstFailedGlobalCheck?.reason ?? '' };
  }
  if (mkbw.sessionStop !== null) {
    return { mode: 'unavailable', reason: t('mkbw.refusal.sessionStopped') };
  }
  if (mkbw.hasBlockingJournal) {
    return {
      mode: 'unavailable',
      reason: t('mkbw.refusal.journalBlocking', { k: mkbw.blockingTargetCount }),
    };
  }
  if (!mkbw.writesEnabled) {
    const row = mkbw.featureChecks[props.kind];
    if (!row.ok && row.reason !== null && row.reason !== t('mkbw.feat.notRead')) {
      return { mode: 'unavailable', reason: row.reason };
    }
    return { mode: 'readOnly' };
  }
  return { mode: 'unavailable', reason: mkbw.refusalReason(props.kind) };
});
</script>

<template>
  <p
    v-if="state !== null"
    class="mkbw-line"
    :class="{ 'mkbw-line--warn': state.mode === 'unavailable' }"
    role="note"
    :data-testid="`mkbw-page-line-${kind}`"
  >
    <template v-if="state.mode === 'readOnly'">
      {{ t('mkbw.page.readOnly') }} —
      <RouterLink :to="SETTINGS_MKBW_ROUTE" class="mkbw-line__link" data-testid="mkbw-turn-on-link">{{
        t('mkbw.page.turnOnInSettings')
      }}</RouterLink>.
    </template>
    <template v-else>
      {{ t('mkbw.page.unavailable', { reason: state.reason }) }}
    </template>
  </p>
</template>

<style scoped>
.mkbw-line {
  margin: 0;
  color: var(--fg-2);
  font-size: var(--fs-label);
  line-height: 18px;
  overflow-wrap: anywhere;
}
:root[data-wall] .mkbw-line {
  color: var(--fg-1);
}
.mkbw-line--warn {
  color: var(--fg-1);
  border-left: 2px solid var(--warn);
  padding-left: var(--s-2);
}
.mkbw-line__link {
  color: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.mkbw-line__link:hover {
  color: var(--fg-1);
}
.mkbw-line__link:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
  border-radius: 3px;
}
</style>
