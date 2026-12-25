<script lang="ts">
import type { InjectionKey, Ref } from 'vue';

/** Zero-height sticky host at the top of PageLayout's `.page` so tab bars stick across the whole page. */
export const STICKY_HOST: InjectionKey<Ref<HTMLElement | null>> = Symbol('stickyScopeHost');
</script>

<script setup lang="ts">
// Slim sticky bar that appears when the page's selection bar has scrolled out of the top of `.main__scroll` (QOL-1 §8).
// Takes no layout space, stays opaque over wallpapers, is inert while hidden, and returns scroll + roving focus to the board.
import { inject, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { IconArrowUp } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import { t } from '../../i18n/vi';

const props = defineProps<{
  /** Plain lead text naming which keys are being edited. */
  lead: string;
  /** The SelectionBar element to watch. */
  target: HTMLElement | null;
  /** The keyboard container to scroll into view and focus when the button is pressed. */
  board: HTMLElement | null;
}>();

const host = inject(STICKY_HOST, ref(null));
const active = ref(false);
const visible = ref(false);

let observer: IntersectionObserver | null = null;

function stopObserver(): void {
  observer?.disconnect();
  observer = null;
}

function startObserver(): void {
  stopObserver();
  if (!active.value || !props.target || typeof IntersectionObserver === 'undefined') {
    visible.value = false;
    return;
  }
  const root = props.target.closest<HTMLElement>('.main__scroll');
  observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      if (entry.isIntersecting) {
        visible.value = false;
        return;
      }
      const r = entry.boundingClientRect;
      // A hidden/unlaid-out element reports an all-zero rect; never treat that as scrolled past the top.
      if (r.width === 0 && r.height === 0 && r.top === 0 && r.bottom === 0) {
        visible.value = false;
        return;
      }
      const rootTop = entry.rootBounds?.top ?? 0;
      visible.value = r.bottom <= rootTop;
    },
    { root: root ?? null, threshold: 0 },
  );
  observer.observe(props.target);
}

function activate(): void {
  if (active.value) return; // the first onActivated follows onMounted inside KeepAlive
  active.value = true;
}

function deactivate(): void {
  if (!active.value) return;
  active.value = false;
  visible.value = false;
  stopObserver();
}

watch([active, () => props.target], () => {
  if (active.value) startObserver();
  else stopObserver();
}, { flush: 'post' });

onMounted(activate);
onActivated(activate);
onDeactivated(deactivate);
onBeforeUnmount(() => {
  deactivate();
  stopObserver();
});

function backToBoard(): void {
  const board = props.board;
  if (!board) return;
  const reduced = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  board.scrollIntoView?.({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
  const keyBtn = board.querySelector<HTMLElement>('.kb__key[tabindex="0"]')
    ?? board.querySelector<HTMLElement>('.kb__key');
  keyBtn?.focus({ preventScroll: true });
}
</script>

<template>
  <Teleport v-if="active" defer :to="host" :disabled="!host">
    <div
      class="ss-bar"
      :class="{ 'ss-bar--on': visible }"
      :inert="!visible || undefined"
      :aria-hidden="!visible || undefined"
      data-testid="sticky-scope"
    >
      <div class="ss-bar__inner">
        <span class="ss-bar__lead num" aria-hidden="true">{{ lead }}</span>
        <Button
          size="sm"
          variant="secondary"
          :icon="IconArrowUp"
          :tabindex="visible ? undefined : -1"
          class="ss-bar__btn"
          data-testid="sticky-scope-btn"
          @click="backToBoard"
        >
          {{ t('sel.toBoard') }}
        </Button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.ss-bar {
  position: absolute;
  top: 0;
  left: calc(-1 * var(--ss-bleed, 0px));
  right: calc(-1 * var(--ss-bleed, 0px));
  height: 40px;
  padding: 0 var(--ss-bleed, var(--s-4));
  display: flex;
  align-items: center;
  background: var(--bg-0);
  border-bottom: 1px solid var(--line-1);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity var(--t-fast) var(--ease), visibility 0s linear var(--t-fast);
}
.ss-bar--on {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transition: opacity var(--t-fast) var(--ease), visibility 0s;
}
.ss-bar__inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  width: 100%;
  min-width: 0;
}
.ss-bar__lead {
  min-width: 0;
  font-size: var(--fs-label);
  font-weight: 500;
  color: var(--fg-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ss-bar__btn {
  flex: none;
}
</style>

<style>
/* Keep focused controls clear of the 40 px sticky bar while a page or tab with one is active. */
.main__scroll:has(.ss-bar) { scroll-padding-top: 48px; }
</style>
