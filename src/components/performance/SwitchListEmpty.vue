<script setup lang="ts">
// Empty state for a keyboard without its own switch list (SWL).
// Used in SwitchPicker's first tab and in SwitchCard.
import { IconInfoCircle } from '@tabler/icons-vue';
import { useDeviceStore } from '../../stores/device';
import { t } from '../../i18n/vi';

const device = useDeviceStore();
</script>

<template>
  <div class="swle" data-testid="switch-list-empty">
    <p class="swle__text">
      <IconInfoCircle :size="15" aria-hidden="true" />
      <span>{{ t('swl.emptyOwn', { name: device.displayName }) }}</span>
    </p>
    <div v-if="$slots.default" class="swle__body">
      <slot />
    </div>
    <div v-if="$slots.result" class="swle__result" role="status">
      <slot name="result" />
    </div>
  </div>
</template>

<style scoped>
.swle {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-3);
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-2);
}
.swle__text {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-2);
}
.swle__text > svg {
  flex: none;
  color: var(--fg-3);
  margin-top: 1px;
}
.swle__body {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}
.swle__result {
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-2);
}
</style>
