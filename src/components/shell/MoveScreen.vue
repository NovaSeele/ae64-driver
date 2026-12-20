<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { IconAlertTriangle, IconLoader2, IconRefresh } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import { t } from '../../i18n/vi';
import type { MoveScreenState } from '../../move/dataMove';

const props = defineProps<{
  state: MoveScreenState;
}>();

const emit = defineEmits<{
  retry: [];
  skip: [];
}>();

const card = ref<HTMLElement | null>(null);
// Bumped whenever busy/failed is entered (or retried) so the role="alert" element is recreated and re-announced.
const alertSeq = ref(0);
let focusRetryOnReturn = false;

function handleRetry(): void {
  focusRetryOnReturn = true;
  alertSeq.value++;
  emit('retry');
}

watch(() => props.state, async (next) => {
  if (next !== 'busy' && next !== 'failed') return;
  alertSeq.value++;
  if (!focusRetryOnReturn) return;
  focusRetryOnReturn = false;
  await nextTick();
  card.value?.querySelector<HTMLButtonElement>('[data-test="move-retry"]')?.focus();
});
</script>

<template>
  <div v-if="state !== 'silent'" class="move" data-test="move-screen">
    <div ref="card" class="move__card">
      <template v-if="state === 'waiting'">
        <IconLoader2 class="move__spin" :size="24" stroke-width="1.5" aria-hidden="true" />
        <p key="waiting" class="move__text" role="status" aria-live="polite" data-test="move-waiting">
          {{ t('move.waiting') }}
        </p>
      </template>

      <template v-else-if="state === 'busy'">
        <IconAlertTriangle class="move__icon move__icon--warn" :size="24" stroke-width="1.5" aria-hidden="true" />
        <p :key="`busy-${alertSeq}`" class="move__text" role="alert" data-test="move-busy">
          {{ t('move.busy') }}
        </p>
        <div class="move__actions">
          <Button variant="primary" size="lg" :icon="IconRefresh" data-test="move-retry" @click="handleRetry">
            {{ t('move.retry') }}
          </Button>
        </div>
      </template>

      <template v-else>
        <IconAlertTriangle class="move__icon move__icon--error" :size="24" stroke-width="1.5" aria-hidden="true" />
        <p :key="`failed-${alertSeq}`" class="move__text" role="alert" data-test="move-failed">
          {{ t('move.failed') }}
        </p>
        <div class="move__actions">
          <Button variant="primary" size="lg" :icon="IconRefresh" data-test="move-retry" @click="handleRetry">
            {{ t('move.retry') }}
          </Button>
          <div class="move__skip">
            <Button variant="secondary" size="md" data-test="move-skip" @click="emit('skip')">
              {{ t('move.skip') }}
            </Button>
            <p class="move__note" data-test="move-skip-note">
              {{ t('move.skipNote') }}
            </p>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.move {
  display: grid;
  place-items: center;
  min-height: 100%;
  padding: var(--s-6);
  background-color: var(--bg-0);
  background-image: var(--bg-art);
}
.move__card {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: var(--s-4);
  max-width: 440px;
  width: 100%;
}
.move__spin {
  color: var(--acc);
  animation: move-spin 0.9s linear infinite;
}
@keyframes move-spin { to { transform: rotate(360deg); } }
.move__icon--warn { color: var(--warn); }
.move__icon--error { color: var(--danger); }
.move__text {
  color: var(--fg-1);
  font-size: var(--fs-card);
  line-height: 1.5;
}
.move__actions {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-4);
  width: 100%;
}
.move__skip {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-2);
}
.move__note {
  color: var(--fg-3);
  font-size: var(--fs-label);
  line-height: 1.45;
  max-width: 380px;
}
</style>
