<script setup lang="ts">
// "What's new in {version}" section inside the Help dialog (QOL §9).
// Shown whenever the newest release entry up to the running version has at least one item.
import { computed, ref, useId } from 'vue';
import { entryForHelp } from '../../data/whatsNew';
import { t } from '../../i18n/vi';

const props = defineProps<{ version: string }>();
const headingId = useId();
const sectionEl = ref<HTMLElement | null>(null);
const headingEl = ref<HTMLElement | null>(null);

const entry = computed(() => entryForHelp(props.version));

/** Scrolls this section into view (respecting reduced motion) and moves focus to its heading. */
function focus(): void {
  const h = headingEl.value;
  if (!h) return;
  const reduce = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (typeof sectionEl.value?.scrollIntoView === 'function') {
    sectionEl.value.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  }
  h.focus();
}

defineExpose({ focus });
</script>

<template>
  <section v-if="entry" ref="sectionEl" class="wn" :aria-labelledby="headingId" data-test="whats-new">
    <h3 :id="headingId" ref="headingEl" class="micro wn__title" tabindex="-1">
      {{ t('news.title', { version: entry.version }) }}
    </h3>
    <ul class="wn__list">
      <li v-for="key in entry.items" :key="key">{{ t(key) }}</li>
    </ul>
  </section>
</template>

<style scoped>
.wn {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding-top: var(--s-2);
  border-top: 1px solid var(--line-1);
}
.wn__title {
  margin: 0;
  border-radius: 4px;
}
.wn__title:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}
.wn__list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--fs-body);
  line-height: 1.45;
  color: var(--fg-2);
}
</style>
