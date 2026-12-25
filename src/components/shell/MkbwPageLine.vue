<script setup lang="ts">
// Single-line locked-page notice for generic boards (DESIGN MKB §14.14, PLAN-3b-ui §2.4, DESIGN v6.49 P7).
// Lazily accesses `useMkbwStore()` only when `isMkbwUiShown(device)` is true (RG6(u)).
import { computed } from 'vue';
import { t } from '../../i18n/vi';
import { isMkbwUiShown } from '../../lib/mkbwUi';
import type { WriteKind } from '../../protocol/genericWrite';
import { useDeviceStore } from '../../stores/device';
import { useMkbwStore } from '../../stores/mkbw';

const props = defineProps<{ kind: WriteKind }>();

const device = useDeviceStore();

type LineState =
  | { mode: 'reading' }
  | { mode: 'unavailable'; reason: string; raw?: boolean };

const show = computed(() => isMkbwUiShown(device) && !device.canWrite(props.kind));

const state = computed<LineState | null>(() => {
  if (!show.value) return null;
  const mkbw = useMkbwStore();
  const reason = mkbw.refusalReason(props.kind);
  if (mkbw.backupReading && reason === t('mkbw.auto.reading')) {
    return { mode: 'reading' };
  }
  // Only the kind's own feature reason needs the "cannot be edited yet" prefix; every other reason says it by itself.
  const raw = reason !== mkbw.featureChecks[props.kind].reason;
  // Nothing was written here, so the "this value was not saved" fallback would be wrong (same rule as the card and the banner).
  return { mode: 'unavailable', reason: reason === t('mkbw.refusal.blocked') ? t('mkbw.auto.notOn') : reason, raw };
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
    {{
      state.mode === 'reading'
        ? t('mkbw.page.reading')
        : state.raw
          ? state.reason
          : t('mkbw.page.unavailable', { reason: state.reason })
    }}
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
.mkbw-line--warn {
  color: var(--fg-1);
  border-left: 2px solid var(--warn);
  padding-left: var(--s-2);
}
:root[data-wall] .mkbw-line--warn.wall-plate::before {
  left: -8px;
}
</style>
