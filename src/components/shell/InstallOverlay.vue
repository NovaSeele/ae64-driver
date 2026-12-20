<script setup lang="ts">
// Non-dismissible modal overlay while a desktop update is installing (DESIGN DUP §6 DUP-3):
// role="alertdialog", aria-modal, focus moved in and returned when closed (if install rejects),
// Esc / Tab / backdrop do nothing, and every sibling behind it is made inert.
import { nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { IconLoader2 } from '@tabler/icons-vue';
import { t } from '../../i18n/vi';

const props = defineProps<{ open: boolean }>();

const backdrop = ref<HTMLElement | null>(null);
const panel = ref<HTMLElement | null>(null);
const textId = useId();
let opener: HTMLElement | null = null;
let inerted: HTMLElement[] = [];
let listening = false;

function swallowKey(e: KeyboardEvent): void {
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
  if (panel.value && document.activeElement !== panel.value) {
    panel.value.focus();
  }
}

function lockBehind(): void {
  if (typeof document === 'undefined') return;
  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement) || child === backdrop.value) continue;
    if (child.inert || child.hasAttribute('inert')) continue;
    child.inert = true;
    child.setAttribute('inert', '');
    inerted.push(child);
  }
}

function unlockBehind(): void {
  for (const el of inerted) {
    el.inert = false;
    el.removeAttribute('inert');
  }
  inerted = [];
}

function detach(): void {
  if (listening && typeof window !== 'undefined') {
    window.removeEventListener('keydown', swallowKey, true);
    listening = false;
  }
  unlockBehind();
}

watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen) {
      if (typeof document !== 'undefined') {
        opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      if (!listening && typeof window !== 'undefined') {
        window.addEventListener('keydown', swallowKey, true);
        listening = true;
      }
      await nextTick();
      if (!props.open) return;
      lockBehind();
      panel.value?.focus();
    } else {
      detach();
      const target = opener;
      opener = null;
      await nextTick();
      target?.focus?.();
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  detach();
  opener = null;
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      ref="backdrop"
      class="inst-ov"
      data-test="install-overlay"
      @pointerdown.stop.prevent
      @mousedown.stop.prevent
      @click.stop.prevent
    >
      <div
        ref="panel"
        class="inst-ov__panel"
        role="alertdialog"
        aria-modal="true"
        :aria-labelledby="textId"
        tabindex="-1"
        @keydown="swallowKey"
      >
        <IconLoader2 class="inst-ov__spin" :size="22" stroke-width="1.5" aria-hidden="true" />
        <span :id="textId">{{ t('update.installing') }}</span>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.inst-ov {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: grid;
  place-items: center;
  background: var(--scrim);
  backdrop-filter: blur(3px);
}
.inst-ov__panel {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  max-width: min(440px, calc(100vw - 48px));
  padding: 20px 24px;
  background: var(--bg-2);
  border: 1px solid var(--line-2);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-case);
  color: var(--fg-1);
  font-size: var(--fs-body);
}
.inst-ov__panel:focus {
  outline: none;
}
.inst-ov__spin {
  flex-shrink: 0;
  color: var(--acc);
  animation: inst-ov-spin 1s linear infinite;
}
@keyframes inst-ov-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .inst-ov__spin { animation: none; }
}
</style>
