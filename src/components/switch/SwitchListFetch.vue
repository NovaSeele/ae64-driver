<script setup lang="ts">
// One-button switch-list fetch block (OBL part C): one button, one line under it, persistent live region
// (role="status" aria-live="polite"), and a small manual link to #/switch-list. On ineligible boards shows only the link.
import { computed, inject, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { routerKey } from 'vue-router';
import { IconAlertTriangle, IconDownload, IconInfoCircle, IconRefresh } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import { useSwitchFetchStore } from '../../stores/switchFetch';
import type { SwitchFetchStatus } from '../../stores/switchFetch';
import { t } from '../../i18n/vi';

type LiveKey = 'swl.fetch.working' | 'swl.fetch.none' | 'swl.fetch.failed';

function liveKeyFor(status: SwitchFetchStatus): LiveKey | null {
  switch (status) {
    case 'working': return 'swl.fetch.working';
    case 'none': return 'swl.fetch.none';
    case 'failed': return 'swl.fetch.failed';
    default: return null;
  }
}

const props = withDefaults(defineProps<{
  /** False while occluded by SwitchPicker modal so only the on-screen block counts as visible. */
  active?: boolean;
}>(), { active: true });

const emit = defineEmits<{ manual: [] }>();

const fetchStore = useSwitchFetchStore();
const router = inject(routerKey, null);

const blockRef = ref<HTMLElement | null>(null);
const retryBtnRef = ref<InstanceType<typeof Button> | null>(null);

const eligible = computed(() => fetchStore.eligible);
const board = computed(() => fetchStore.target?.board ?? null);
const status = computed(() => fetchStore.statusOf(board.value));

const mountedActive = ref(false);
const liveKey = ref<LiveKey | null>(null);
const liveText = computed(() => (liveKey.value ? t(liveKey.value) : ''));
let registeredBoard: string | null = null;

function syncVisible(): void {
  const next = mountedActive.value && props.active && eligible.value ? board.value : null;
  if (next === registeredBoard) return;
  if (registeredBoard) fetchStore.unregisterVisible(registeredBoard);
  registeredBoard = next;
  if (registeredBoard) fetchStore.registerVisible(registeredBoard);
}

onMounted(() => {
  mountedActive.value = true;
  syncVisible();
});
onActivated(() => {
  mountedActive.value = true;
  syncVisible();
});
onDeactivated(() => {
  mountedActive.value = false;
  liveKey.value = null;
  syncVisible();
});
onBeforeUnmount(() => {
  mountedActive.value = false;
  liveKey.value = null;
  syncVisible();
});
watch([() => props.active, eligible, board], () => {
  if (!props.active || !eligible.value) liveKey.value = null;
  syncVisible();
});

watch([board, status], ([nextBoard, nextStatus], [prevBoard, prevStatus]) => {
  if (!mountedActive.value || !props.active || !eligible.value) {
    liveKey.value = null;
    return;
  }
  if (nextBoard !== prevBoard) {
    liveKey.value = null;
    return;
  }
  if (nextStatus !== prevStatus) {
    liveKey.value = liveKeyFor(nextStatus);
  }
});

function onFetch(): void {
  if (status.value === 'working') return;
  // Move focus off the button before disabling it so focus never drops to document.body.
  if (blockRef.value?.contains(document.activeElement)) {
    blockRef.value.focus({ preventScroll: true });
  }
  void fetchStore.requestCurrent();
}

watch(status, async (next, prev) => {
  if (prev === 'working' && next === 'failed') {
    const at = document.activeElement;
    const hadFocus = Boolean(blockRef.value?.contains(at)) || at === document.body;
    await nextTick();
    if (hadFocus && mountedActive.value && props.active && blockRef.value?.isConnected) {
      (retryBtnRef.value?.$el as HTMLElement | undefined)?.focus({ preventScroll: true });
    }
  }
});

function goManual(e: MouseEvent): void {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  if (router) {
    e.preventDefault();
    emit('manual');
    void router.push('/switch-list');
  } else {
    emit('manual');
  }
}
</script>

<template>
  <div ref="blockRef" class="swlf" tabindex="-1" data-testid="switch-list-fetch">
    <span
      v-if="eligible && active"
      class="sr-only"
      role="status"
      aria-live="polite"
      data-testid="swl-fetch-live"
    >{{ liveText }}</span>

    <template v-if="eligible">
      <template v-if="status === 'idle' || status === 'working'">
        <div class="swlf__action">
          <Button
            variant="primary"
            size="sm"
            class="swlf__btn"
            :icon="IconDownload"
            :loading="status === 'working'"
            :disabled="status === 'working'"
            data-testid="swl-fetch-btn"
            @click="onFetch"
          >
            {{ status === 'working' ? t('swl.fetch.working') : t('swl.fetch.btn') }}
          </Button>
        </div>
        <p class="swlf__line" data-testid="swl-fetch-line">{{ t('swl.fetch.line') }}</p>
      </template>

      <div
        v-else-if="status === 'none'"
        class="swlf__status swlf__status--info"
        data-testid="swl-fetch-status"
      >
        <IconInfoCircle class="swlf__icon" :size="15" aria-hidden="true" />
        <p class="swlf__msg">{{ t('swl.fetch.none') }}</p>
      </div>

      <div
        v-else-if="status === 'failed'"
        class="swlf__status swlf__status--warn"
        data-testid="swl-fetch-status"
      >
        <IconAlertTriangle class="swlf__icon" :size="15" aria-hidden="true" />
        <div class="swlf__fail-body">
          <p class="swlf__msg">{{ t('swl.fetch.failed') }}</p>
          <Button
            ref="retryBtnRef"
            variant="secondary"
            size="sm"
            class="swlf__retry"
            :icon="IconRefresh"
            data-testid="swl-fetch-retry"
            @click="onFetch"
          >
            {{ t('swl.fetch.retry') }}
          </Button>
        </div>
      </div>
    </template>

    <a
      href="#/switch-list"
      tabindex="0"
      class="swlf__manual"
      data-testid="swl-fetch-manual"
      @click="goManual"
    >
      {{ t('swl.fetch.manual') }}
    </a>
  </div>
</template>

<style scoped>
.swlf {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--s-2);
  min-width: 0;
  max-width: 100%;
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-2);
  text-align: left;
}
.swlf:focus {
  outline: none;
}
.swlf__action {
  display: flex;
  flex-wrap: wrap;
  max-width: 100%;
}
.swlf__btn {
  white-space: normal;
  height: auto;
  min-height: 30px;
  padding: 5px 12px;
  max-width: 100%;
  text-align: left;
  line-height: 1.35;
}
/* Disabled only while working: its text says what is going on, so it must stay readable. */
.swlf .swlf__btn:disabled {
  opacity: 1;
  cursor: progress;
}
.swlf__btn :deep(.spinner) {
  flex: none;
}
.swlf__line {
  margin: 0;
  color: var(--fg-3);
  font-size: var(--fs-caption);
  line-height: 1.5;
  overflow-wrap: break-word;
  max-width: 100%;
}
.swlf__status {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  width: 100%;
  min-width: 0;
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-control);
  border: 1px solid var(--line-2);
  background: var(--bg-3);
  color: var(--fg-1);
}
.swlf__status--warn {
  border-color: color-mix(in srgb, var(--warn) 40%, transparent);
  background: color-mix(in srgb, var(--warn) var(--soft-pct), var(--bg-2));
}
.swlf__icon {
  flex: none;
  margin-top: 2px;
  color: var(--fg-3);
}
.swlf__status--warn .swlf__icon {
  color: var(--warn);
}
.swlf__fail-body {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--s-2);
  flex: 1;
  min-width: 0;
}
.swlf__msg {
  margin: 0;
  overflow-wrap: break-word;
  max-width: 100%;
}
.swlf__retry {
  white-space: normal;
  height: auto;
  min-height: 28px;
  padding: 4px 10px;
}
.swlf__manual {
  color: var(--fg-2);
  font-size: var(--fs-caption);
  text-decoration: underline;
  text-underline-offset: 2px;
  padding: 2px 0;
  border-radius: 4px;
  transition: color var(--t-fast) var(--ease);
}
.swlf__manual:hover {
  color: var(--fg-1);
}
</style>
