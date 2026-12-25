<script lang="ts">
/** The panels of the open dialogs, the last one on top: only that one may take back a lost focus. */
const openPanels: HTMLElement[] = [];
/** Monotonic stacking counter for open dialogs (reset when all close) so newer dialogs always paint on top. */
let topLayer = 0;
</script>

<script setup lang="ts">
// Modal dialog: teleported, Esc / backdrop closes, focus moves in, stays in and returns to the opener.
import { nextTick, onBeforeUnmount, onDeactivated, ref, useId, watch } from 'vue';
import { IconX } from '@tabler/icons-vue';
import IconButton from './IconButton.vue';
import { t } from '../../i18n/vi';

const open = defineModel<boolean>('open', { required: true });
// A page or tab kept alive and hidden (KeepAlive) closes what it had open: no overlay of a hidden tab (DESIGN E §3.6).
onDeactivated(() => { open.value = false; });
/** `describe`: the body is the dialog's description (aria-describedby), so a screen reader reads it after the title; off
 *  by default (a body with a form would be read whole on every open). DESIGN L §3.1.
 *  `locked`: disables closing via Esc, X button and backdrop click while an in-flight operation runs. */
const props = withDefaults(defineProps<{ title: string; width?: number; describe?: boolean; locked?: boolean }>(), {
  width: 460,
  describe: false,
  locked: false,
});

const panel = ref<HTMLElement | null>(null);
const zLayer = ref(0);
const titleId = useId();
const bodyId = useId();
let opener: HTMLElement | null = null;

/**
 * A focused button that goes away or is disabled (Check for updates) drops the focus to <body>: Esc and Tab would then act
 * on the page behind. The panel takes it back. Focus that is anywhere else (InstallOverlay) is left alone.
 */
function keepFocus(): void {
  const el = panel.value;
  if (!el || openPanels.at(-1) !== el || el.closest('[inert]')) return;
  const at = document.activeElement;
  if (!at || at === document.body || (el.contains(at) && at.matches(':disabled'))) el.focus();
}
const contentWatch = new MutationObserver(keepFocus);

let watched: HTMLElement | null = null;

/** Can `el` take the focus back? A button of a dialog that is fading out is still in the page, but not for long. */
function stays(el: HTMLElement | null): el is HTMLElement {
  if (!el?.isConnected) return false;
  const inDialog = el.closest<HTMLElement>('.dlg__panel');
  return !inDialog || openPanels.includes(inDialog);
}

function unwatchContent(): void {
  contentWatch.disconnect();
  if (watched) {
    const idx = openPanels.indexOf(watched);
    if (idx >= 0) openPanels.splice(idx, 1);
    watched = null;
    if (!openPanels.length) topLayer = 0;
  }
}
onBeforeUnmount(unwatchContent);

watch(open, async (v) => {
  if (v) {
    zLayer.value = ++topLayer;
    opener = document.activeElement as HTMLElement | null;
    await nextTick();
    if (!open.value || !panel.value) return;
    // If the dialog that opened us just closed and restored focus to its own opener, adopt that connected target.
    if (opener && !stays(opener) && document.activeElement instanceof HTMLElement && !panel.value.contains(document.activeElement)) {
      opener = document.activeElement;
    }
    unwatchContent();
    watched = panel.value;
    openPanels.push(watched);
    contentWatch.observe(watched, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    (panel.value?.querySelector<HTMLElement>('[autofocus], input, textarea, button:not(.dlg__close), [tabindex="0"]') ?? panel.value)?.focus();
  } else {
    const wasTop = watched !== null && openPanels.at(-1) === watched;
    unwatchContent();
    if (wasTop) {
      const back = stays(opener) ? opener : null;
      back?.focus();
      if (!back || document.activeElement !== back) openPanels.at(-1)?.focus(); // the opener was in the dialog below and is gone
    }
  }
}, { immediate: true }); // a dialog that is open from its first render (a list in the address) takes the focus too

function trap(e: KeyboardEvent) {
  if (e.key === 'Escape') { e.stopPropagation(); if (!props.locked) open.value = false; return; }
  if (e.key !== 'Tab' || !panel.value) return;
  const f = [...panel.value.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex="0"]')].filter((el) => !el.hasAttribute('disabled'));
  if (!f.length) return;
  const first = f[0];
  const last = f[f.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.value)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="dlg">
      <div v-if="open" class="dlg" :style="{ zIndex: 100 + zLayer }" @pointerdown.self="!locked && (open = false)">
        <div
          ref="panel"
          class="dlg__panel"
          role="dialog"
          aria-modal="true"
          :aria-labelledby="titleId"
          :aria-describedby="describe ? bodyId : undefined"
          tabindex="-1"
          :style="{ width: `${width}px` }"
          @keydown="trap"
        >
          <header class="dlg__head">
            <h2 :id="titleId" class="dlg__title">{{ title }}</h2>
            <IconButton class="dlg__close" :icon="IconX" :label="t('ui.close')" size="sm" :disabled="locked" @click="!locked && (open = false)" />
          </header>
          <div :id="describe ? bodyId : undefined" class="dlg__body"><slot /></div>
          <footer v-if="$slots.footer" class="dlg__foot"><slot name="footer" /></footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.dlg {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  background: var(--scrim);
  backdrop-filter: blur(3px);
}
.dlg__panel {
  display: flex;
  flex-direction: column;
  max-width: calc(100vw - 48px);
  max-height: calc(100vh - 64px);
  overflow: hidden;
  background: var(--bg-2);
  border: 1px solid var(--line-2);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-case);
}
.dlg__head { flex: none; display: flex; align-items: center; justify-content: space-between; padding: 18px 20px 0; }
.dlg__title { font-size: var(--fs-section); }
.dlg__body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 16px 20px; color: var(--fg-2); }
.dlg__foot { flex: none; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--s-2); padding: 12px 20px 20px; }
.dlg-enter-active, .dlg-leave-active { transition: opacity var(--t-med) var(--ease); }
.dlg-enter-active .dlg__panel, .dlg-leave-active .dlg__panel { transition: transform var(--t-med) var(--ease); }
.dlg-enter-from, .dlg-leave-to { opacity: 0; }
.dlg-enter-from .dlg__panel { transform: translateY(8px) scale(0.98); }
</style>
