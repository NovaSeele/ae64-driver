<script setup lang="ts">
// Single status line showing the outcome of taking a keyboard's own switch list in (SWL step 3 §3–4).
// Shown in the Switch tab, in SwitchPicker's own tab, on #/switch-list, and on ConnectScreen when disconnected.
import { computed, onBeforeUnmount, ref } from 'vue';
import {
  IconAlertTriangle, IconCheck, IconCircleCheck, IconCopy, IconDownload,
  IconInfoCircle, IconLoader2, IconRefresh, IconSend, IconX,
} from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import IconButton from '../ui/IconButton.vue';
import { useToast } from '../ui/toast';
import { useSwitchListStore } from '../../stores/switchList';
import { t } from '../../i18n/vi';

const props = withDefaults(defineProps<{
  /** Shows "Chép danh sách" (token-free JSON via serializeForCopy) when a list or shape is held. */
  showCopy?: boolean;
}>(), { showCopy: false });

const swl = useSwitchListStore();
const toast = useToast();

const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(copyTimer));

const r = computed(() => swl.result);

const tone = computed<'ok' | 'warn' | 'info' | 'busy'>(() => {
  const cur = r.value;
  if (!cur) return 'info';
  if (cur.kind === 'used' || cur.kind === 'sent') return 'ok';
  if (cur.kind === 'sending') return 'busy';
  if (cur.kind === 'ae64') return 'info';
  return 'warn';
});

const mainText = computed(() => {
  const cur = r.value;
  if (!cur) return '';
  switch (cur.kind) {
    case 'used':
      return t('swl.res.used', { n: cur.count, name: swl.boardDisplayName(cur.board) });
    case 'sending':
      return t('swl.res.sending', { name: swl.boardDisplayName(cur.board) });
    case 'sent':
      return t('swl.res.sent', { name: swl.boardDisplayName(cur.board) });
    case 'sendFailed':
      return t('swl.res.notSent');
    case 'unreadable':
      return t('swl.res.unreadable');
    case 'ae64':
      return t('swl.res.ae64', { name: swl.boardDisplayName(cur.board) });
    case 'saveFailed':
      return t('swl.res.saveFailed');
    case 'noBoard':
      return t('swl.res.noBoard');
  }
});

const otherBoardText = computed(() => {
  const cur = r.value;
  if (!cur || !('board' in cur) || cur.kind === 'ae64') return '';
  return swl.isOtherBoard(cur.board) ? t('swl.res.otherBoard', { board: cur.board.toUpperCase() }) : '';
});

const canCopy = computed(() => props.showCopy && Boolean(swl.copyText()));

const hasActions = computed(() => {
  const cur = r.value;
  if (!cur) return false;
  return cur.kind === 'used' || cur.kind === 'sendFailed' || canCopy.value;
});

async function copyList(): Promise<void> {
  const text = swl.copyText();
  if (!text) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
    await navigator.clipboard.writeText(text);
    copied.value = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copied.value = false; }, 2000);
    toast.show(t('swl.res.copiedList'), 'success');
  } catch {
    toast.show(t('diagnostics.copyFailed'), 'error');
  }
}
</script>

<template>
  <div
    v-if="r"
    class="swlr"
    :class="`swlr--${tone}`"
    role="status"
    aria-live="polite"
    data-testid="switch-list-result"
  >
    <IconCircleCheck v-if="tone === 'ok'" class="swlr__icon" :size="16" aria-hidden="true" />
    <IconLoader2 v-else-if="tone === 'busy'" class="swlr__icon swlr__spin" :size="16" aria-hidden="true" />
    <IconAlertTriangle v-else-if="tone === 'warn'" class="swlr__icon" :size="16" aria-hidden="true" />
    <IconInfoCircle v-else class="swlr__icon" :size="16" aria-hidden="true" />

    <div class="swlr__body">
      <p class="swlr__text">{{ mainText }}</p>
      <p v-if="otherBoardText" class="swlr__sub" data-testid="swl-other-board">{{ otherBoardText }}</p>
      <div v-if="hasActions" class="swlr__acts">
        <template v-if="r.kind === 'used'">
          <span v-if="r.shareState === 'sent'" class="swlr__sent" data-testid="swl-sent-badge">
            <IconCheck :size="14" aria-hidden="true" />{{ t('swl.res.sentBadge') }}
          </span>
          <Button
            v-else
            variant="secondary"
            size="sm"
            :icon="IconSend"
            :loading="r.shareState === 'sending' || swl.sending"
            :disabled="r.shareState === 'sending' || swl.sending"
            data-testid="swl-share-btn"
            @click="swl.sendCurrent()"
          >
            {{ r.shareState === 'sending' ? t('swl.res.sendingBtn') : t('swl.res.share') }}
          </Button>
        </template>
        <template v-else-if="r.kind === 'sendFailed'">
          <Button
            variant="secondary"
            size="sm"
            :icon="IconRefresh"
            :loading="swl.sending"
            :disabled="swl.sending"
            data-testid="swl-retry-btn"
            @click="swl.sendCurrent()"
          >
            {{ swl.sending ? t('swl.res.sendingBtn') : t('swl.res.retry') }}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            :icon="IconDownload"
            data-testid="swl-save-btn"
            @click="swl.saveCurrentFile()"
          >
            {{ t('swl.res.saveFile') }}
          </Button>
        </template>
        <Button
          v-if="canCopy"
          variant="ghost"
          size="sm"
          :icon="copied ? IconCheck : IconCopy"
          data-testid="swl-copy-list-btn"
          @click="copyList"
        >
          {{ copied ? t('info.copied') : t('swl.res.copyList') }}
        </Button>
      </div>
    </div>

    <IconButton
      class="swlr__close"
      :icon="IconX"
      :label="t('swl.res.close')"
      size="sm"
      data-testid="swl-result-close"
      @click="swl.clearResult()"
    />
  </div>
</template>

<style scoped>
.swlr {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  padding: var(--s-3);
  border-radius: var(--r-control);
  border: 1px solid var(--line-2);
  background: var(--bg-3);
  color: var(--fg-1);
  font-size: var(--fs-label);
  line-height: 1.45;
  text-align: left;
  width: 100%;
  box-sizing: border-box;
}
.swlr--ok {
  border-color: color-mix(in srgb, var(--ok) 40%, transparent);
  background: color-mix(in srgb, var(--ok) var(--soft-pct), var(--bg-2));
}
.swlr--warn {
  border-color: color-mix(in srgb, var(--warn) 40%, transparent);
  background: color-mix(in srgb, var(--warn) var(--soft-pct), var(--bg-2));
}
.swlr__icon {
  flex: none;
  margin-top: 2px;
  color: var(--fg-3);
}
.swlr--ok .swlr__icon { color: var(--ok); }
.swlr--warn .swlr__icon { color: var(--warn); }
.swlr--busy .swlr__icon { color: var(--acc); }
.swlr__spin { animation: swlr-spin 0.9s linear infinite; }
@keyframes swlr-spin { to { transform: rotate(360deg); } }
.swlr__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}
.swlr__text, .swlr__sub {
  margin: 0;
  overflow-wrap: break-word;
}
.swlr__sub {
  color: var(--fg-2);
}
.swlr__acts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
.swlr__sent {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--fs-label);
  font-weight: 600;
  color: var(--ok);
}
.swlr__close {
  flex: none;
  width: 24px;
  height: 24px;
  margin: -3px -3px 0 0;
}
</style>
