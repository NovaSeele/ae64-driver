<script setup lang="ts">
// Page frame: optional keyboard block (keyboard + aside chips + selection bar) above the editor panels.
// Pages pass their own <KeyboardView> in the `keyboard` slot; without it a plain selectable keyboard
// with live legends is shown.
import { computed, provide, ref, watchEffect } from 'vue';
import KeyboardView from '../keyboard/KeyboardView.vue';
import SelectionBar from '../keyboard/SelectionBar.vue';
import StickyScope, { STICKY_HOST } from '../keyboard/StickyScope.vue';
import type { LegendItem } from '../keyboard/SelectionBar.vue';
import { useDeviceStore } from '../../stores/device';
import { t } from '../../i18n/vi';

const props = defineProps<{
  title: string;
  /** document.title before " · EverDriver" when it differs from the heading (Performance: "{tab} · Hiệu năng"). */
  docTitle?: string;
  keyboard?: boolean;
  /** Plain lead text for the sticky scope bar when `keyboard` is on (omitted = no sticky bar). */
  lead?: string;
  /** Selection bar: the keycap legend, the how-to-select line and the page's (i) sentence (SelectionBar props). */
  shows?: LegendItem[];
  hint?: string;
  tip?: string;
  showsAlt?: LegendItem[][];
}>();
const device = useDeviceStore();
const stickyHost = ref<HTMLElement | null>(null);
provide(STICKY_HOST, stickyHost);
const boardEl = ref<HTMLElement | null>(null);
const selBarRef = ref<{ $el?: unknown } | null>(null);
const selBarEl = computed<HTMLElement | null>(() => (selBarRef.value?.$el instanceof HTMLElement ? selBarRef.value.$el : null));

watchEffect(() => {
  document.title = `${props.docTitle ?? props.title} · ${t('app.name')}`;
});
</script>

<template>
  <div class="page">
    <div ref="stickyHost" class="page__sticky" />
    <h1 class="sr-only">{{ title }}</h1>
    <div v-if="$slots.toolbar" class="page__toolbar"><slot name="toolbar" /></div>
    <section v-if="keyboard" class="page__kb">
      <div class="page__kbrow">
        <div ref="boardEl" class="page__board">
          <slot name="keyboard">
            <KeyboardView :keys="device.keys" :legend="device.legend" selectable />
          </slot>
        </div>
        <aside v-if="$slots['keyboard-aside']" class="page__aside"><slot name="keyboard-aside" /></aside>
      </div>
      <SelectionBar ref="selBarRef" :shows="shows" :shows-alt="showsAlt" :hint="hint" :tip="tip">
        <template v-if="$slots.detail" #detail><slot name="detail" /></template>
      </SelectionBar>
      <StickyScope v-if="lead" :lead="lead" :target="selBarEl" :board="boardEl" />
    </section>
    <div class="page__panels"><slot /></div>
  </div>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  gap: var(--s-5);
  padding: var(--s-6) var(--s-7) var(--s-8);
  max-width: 1280px;
  margin: 0 auto;
  width: 100%;
}
.page__sticky {
  --ss-bleed: var(--s-6);
  position: sticky;
  top: 0;
  height: 0;
  margin-bottom: calc(-1 * var(--s-5));
  z-index: 20;
  overflow: visible;
}
.page__toolbar { display: flex; align-items: center; justify-content: flex-end; gap: var(--s-2); flex-wrap: wrap; }
.page__kb { display: flex; flex-direction: column; gap: var(--s-3); }
.page__kbrow { display: flex; gap: var(--s-5); align-items: flex-start; }
.page__board { flex: 1; min-width: 0; max-width: 940px; margin: 0 auto; }
.page__aside { flex: none; width: 168px; display: flex; flex-direction: column; gap: var(--s-2); }
.page__panels { min-width: 0; }

@media (min-width: 1600px) {
  .page { max-width: 1560px; }
  .page__board { max-width: 1100px; }
  .page__aside { width: 196px; }
}

@media (max-width: 1400px) {
  .page { padding: var(--s-5) var(--s-6) var(--s-7); }
  .page__kbrow { flex-direction: column-reverse; align-items: stretch; }
  .page__aside { width: auto; flex-direction: row; flex-wrap: wrap; justify-content: flex-end; }
  .page__board { width: 100%; }
}
</style>
