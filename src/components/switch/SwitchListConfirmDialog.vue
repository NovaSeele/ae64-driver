<script setup lang="ts">
// Confirmation dialog for returned lists with a missing/foreign token, or pasted plain responses without a board id.
// Mounted once in App.vue.
import { computed } from 'vue';
import Dialog from '../ui/Dialog.vue';
import Button from '../ui/Button.vue';
import { useSwitchListStore } from '../../stores/switchList';
import { listResult } from '../../swl';
import { t } from '../../i18n/vi';

const swl = useSwitchListStore();

const pending = computed(() => swl.pendingConfirm);
const dialogOpen = computed(() => pending.value !== null);

const boardHex = computed(() => pending.value?.parsed.board.toUpperCase() ?? '');
const boardName = computed(() => (pending.value ? swl.boardDisplayName(pending.value.parsed.board) : ''));

const title = computed(() => {
  if (!pending.value) return '';
  return pending.value.reason === 'noBoard'
    ? t('swl.confirm.noBoardTitle', { name: boardName.value })
    : t('swl.confirm.foreignTitle');
});

const bodyText = computed(() => {
  if (!pending.value) return '';
  return pending.value.reason === 'noBoard'
    ? t('swl.confirm.noBoardBody')
    : t('swl.confirm.foreignBody');
});

const countText = computed(() => {
  const p = pending.value?.parsed;
  if (!p) return '';
  return p.kind === 'list' ? String(p.rows.length) : t('swl.confirm.shapeKind');
});

/** A list the app cannot use goes to the developer as soon as it is accepted: say so before the press. */
const willSend = computed(() => pending.value !== null && listResult(pending.value.parsed) !== 'used');

function onOpenChange(v: boolean): void {
  if (!v) swl.dismissPending();
}
</script>

<template>
  <Dialog
    :open="dialogOpen"
    :title="title"
    :width="460"
    describe
    @update:open="onOpenChange"
  >
    <div v-if="pending" class="swlc" data-testid="swl-confirm-dialog">
      <p class="swlc__body">{{ bodyText }}</p>
      <p v-if="willSend" class="swlc__body" data-testid="swl-confirm-send-note">{{ t('swl.import.sendNote') }}</p>
      <dl class="swlc__meta">
        <div class="swlc__row">
          <dt>{{ t('swl.confirm.board') }}</dt>
          <dd class="num">{{ boardName !== boardHex ? `${boardName} (${boardHex})` : boardHex }}</dd>
        </div>
        <div class="swlc__row">
          <dt>{{ t('swl.confirm.count') }}</dt>
          <dd class="num">{{ countText }}</dd>
        </div>
        <div v-if="pending.parsed.from" class="swlc__row">
          <dt>{{ t('swl.confirm.from') }}</dt>
          <dd>{{ pending.parsed.from }}</dd>
        </div>
      </dl>
    </div>
    <template #footer>
      <Button variant="secondary" data-testid="swl-confirm-discard" @click="swl.dismissPending()">
        {{ t('swl.confirm.discard') }}
      </Button>
      <Button variant="primary" data-testid="swl-confirm-use" @click="swl.acceptPending()">
        {{ t('swl.confirm.use') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.swlc {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
}
.swlc__body {
  margin: 0;
  font-size: var(--fs-body);
  line-height: 1.5;
  color: var(--fg-2);
}
.swlc__meta {
  margin: 0;
  padding: var(--s-3);
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-1);
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}
.swlc__row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: var(--s-3);
  font-size: var(--fs-label);
}
.swlc__row dt {
  color: var(--fg-3);
  flex: none;
}
.swlc__row dd {
  margin: 0;
  color: var(--fg-1);
  font-weight: 600;
  text-align: right;
  overflow-wrap: anywhere;
}
</style>
