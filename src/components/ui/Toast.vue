<script setup lang="ts">
// Toast host — mount once (App.vue). Show toasts with useToast().show(text, kind).
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { IconAlertTriangle, IconCircleCheck, IconInfoCircle, IconX } from '@tabler/icons-vue';
import { toastSafeTarget, toastSafeVersion, useToast } from './toast';
import { t } from '../../i18n/vi';

const { items, dismiss, hold, release } = useToast();
// One polite and one assertive live region, present from mount: a region created together with its text is often not
// read at all. Each toast's text is added to the right one; the visible toasts carry no role of their own.
const polite = computed(() => items.value.filter((x) => x.kind !== 'error'));
const assertive = computed(() => items.value.filter((x) => x.kind === 'error'));
/** Focus left the toast (not just moved between its buttons). */
function focusOut(id: number, e: FocusEvent): void {
  const to = e.relatedTarget as Node | null;
  if (to && (e.currentTarget as HTMLElement).contains(to)) return;
  release(id, 'focus');
}
// While a toast is open, App.vue pads the page scroller by the stack height + 20 + 16 px (toastSafeTarget) so nothing stays under it.
const stack = ref<HTMLElement | null>(null);
let ro: ResizeObserver | null = null;
// The stack sits STACK_BOTTOM px above the window edge (.toasts bottom); content stays GAP px above its top.
const STACK_BOTTOM = 20;
const GAP = 16;
function setSafe(h: number): void {
  toastSafeTarget.value = h > 0 ? h + STACK_BOTTOM + GAP : 0;
  toastSafeVersion.value++;
}
onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !stack.value) return;
  ro = new ResizeObserver((entries) => setSafe(entries[entries.length - 1].contentRect.height));
  ro.observe(stack.value);
});
onBeforeUnmount(() => {
  ro?.disconnect();
  toastSafeTarget.value = 0;
});
const ICONS = { info: IconInfoCircle, success: IconCircleCheck, warn: IconAlertTriangle, error: IconAlertTriangle };
</script>

<template>
  <div class="sr-only" role="status" aria-live="polite" data-test="toast-live">
    <p v-for="it in polite" :key="it.id">{{ it.text }}</p>
  </div>
  <div class="sr-only" aria-live="assertive" data-test="toast-alert">
    <p v-for="it in assertive" :key="it.id">{{ it.text }}</p>
  </div>
  <div ref="stack" class="toasts">
    <TransitionGroup name="toast">
      <div
        v-for="it in items"
        :key="it.id"
        class="toast"
        :class="`toast--${it.kind}`"
        @mouseenter="hold(it.id, 'hover')"
        @mouseleave="release(it.id, 'hover')"
        @focusin="hold(it.id, 'focus')"
        @focusout="focusOut(it.id, $event)"
      >
        <component :is="ICONS[it.kind]" class="toast__icon" :size="18" stroke-width="1.5" aria-hidden="true" />
        <span class="toast__text" :class="{ 'toast__text--clip': it.title }" :title="it.title">{{ it.text }}</span>
        <button v-if="it.action" type="button" class="toast__act" :aria-label="it.action.ariaLabel" @click="it.action.run(); dismiss(it.id)">{{ it.action.label }}</button>
        <button type="button" class="toast__x" :aria-label="t('ui.close')" @click="dismiss(it.id)">
          <IconX :size="14" stroke-width="1.5" />
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.toasts {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 200;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--s-2);
  pointer-events: none;
}
.toast {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: var(--s-3);
  max-width: 420px;
  padding: 10px 10px 10px 14px;
  border-radius: var(--r-card);
  background: var(--bg-3);
  border: 1px solid var(--line-2);
  box-shadow: var(--shadow-pop);
}
.toast__icon { flex: none; color: var(--info); }
.toast--success .toast__icon { color: var(--ok); }
.toast--warn .toast__icon { color: var(--warn); }
.toast--error .toast__icon { color: var(--danger); }
.toast__text { min-width: 0; overflow-wrap: anywhere; font-size: var(--fs-body); color: var(--fg-1); }
.toast__text--clip { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.toast__act {
  flex: none;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-control);
  background: transparent;
  color: var(--acc);
  font-size: var(--fs-body);
  font-weight: 600;
}
.toast__act:hover { background: var(--acc-soft); }
.toast__x {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--r-control);
  background: transparent;
  color: var(--fg-3);
}
.toast__x:hover { color: var(--fg-1); background: var(--bg-4); }
.toast-enter-active, .toast-leave-active { transition: opacity var(--t-slow) var(--ease), transform var(--t-slow) var(--ease); }
.toast-enter-from { opacity: 0; transform: translateY(8px); }
.toast-leave-to { opacity: 0; transform: translateX(12px); }
</style>
