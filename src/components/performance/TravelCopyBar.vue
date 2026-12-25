<script setup lang="ts">
// Copy/paste travel values controls shown in the row above TravelTab's editor cards (QOL-1 §4).
// Keeps a fixed 28 px height in every state (disabled reasons go in title + sr-only aria-describedby).
import { nextTick, ref, useId } from 'vue';
import { IconCopy, IconX } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import IconButton from '../ui/IconButton.vue';
import { t } from '../../i18n/vi';

defineProps<{
  copyDisabled: boolean;
  copyReason: string | null;
  copiedText: string | null;
  pasteCount: number;
  pasteDisabled: boolean;
  pasteReason: string | null;
}>();

const emit = defineEmits<{
  copy: [];
  paste: [];
  forget: [];
}>();

const copyWhyId = useId();
const pasteWhyId = useId();
const copyWrap = ref<HTMLElement | null>(null);

function onForget() {
  emit('forget');
  void nextTick(() => {
    const btn = copyWrap.value?.querySelector<HTMLButtonElement>('button[data-testid="travel-copy-btn"]');
    if (btn && !btn.disabled) btn.focus();
  });
}
</script>

<template>
  <div ref="copyWrap" class="tcopy" data-testid="travel-copy-row">
    <Button
      size="sm"
      variant="secondary"
      :icon="IconCopy"
      :disabled="copyDisabled"
      :title="copyReason ?? t('perf.copyTip')"
      :aria-describedby="copyReason ? copyWhyId : undefined"
      data-testid="travel-copy-btn"
      @click="emit('copy')"
    >
      {{ t('perf.copy') }}
    </Button>
    <span v-if="copyReason" :id="copyWhyId" class="sr-only">{{ copyReason }}</span>
    <template v-if="copiedText">
      <span class="tcopy__div" aria-hidden="true" />
      <span class="tcopy__info num" :title="copiedText" data-testid="travel-copied-info">{{ copiedText }}</span>
      <Button
        size="sm"
        variant="secondary"
        :disabled="pasteDisabled"
        :title="pasteReason ?? undefined"
        :aria-describedby="pasteReason ? pasteWhyId : undefined"
        data-testid="travel-paste-btn"
        @click="emit('paste')"
      >
        {{ pasteCount > 0 ? t('perf.paste', { n: pasteCount }) : t('perf.pasteShort') }}
      </Button>
      <span v-if="pasteReason" :id="pasteWhyId" class="sr-only">{{ pasteReason }}</span>
      <IconButton
        :icon="IconX"
        size="sm"
        :label="t('perf.copyForget')"
        data-testid="travel-copy-forget"
        @click="onForget"
      />
    </template>
  </div>
</template>

<style scoped>
.tcopy {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--s-2);
  margin-left: auto;
  height: 28px;
  min-width: 0;
  max-width: 100%;
}
.tcopy__div {
  flex: none;
  width: 1px;
  height: 16px;
  background: var(--line-2);
}
.tcopy__info {
  min-width: 0;
  font-size: var(--fs-label);
  color: var(--fg-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tcopy :deep(.btn),
.tcopy :deep(.ibtn) {
  flex: none;
}
</style>
