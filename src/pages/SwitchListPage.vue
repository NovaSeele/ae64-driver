<script setup lang="ts">
// Standalone route #/switch-list (SWL step 3 §7): shows the switch-list import block,
// the result line, and "Chép danh sách" (serializeForCopy) without needing a connected keyboard.
import { computed, inject } from 'vue';
import { routerKey } from 'vue-router';
import { IconArrowLeft, IconInfoCircle } from '@tabler/icons-vue';
import PageLayout from '../components/shell/PageLayout.vue';
import Card from '../components/ui/Card.vue';
import SwitchListImport from '../components/switch/SwitchListImport.vue';
import SwitchListResult from '../components/switch/SwitchListResult.vue';
import { acceptsImport } from '../swl';
import { useDeviceStore } from '../stores/device';
import { t } from '../i18n/vi';

const device = useDeviceStore();
const router = inject(routerKey, null);

const isAe64 = computed(() => device.connected && !acceptsImport(device.info?.boardIdHex));

function goBack(e: MouseEvent): void {
  if (!router || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  void router.push('/');
}
</script>

<template>
  <PageLayout :title="t('page.switchList')">
    <div class="swlp" data-testid="switch-list-page">
      <div v-if="!device.connected" class="swlp__nav">
        <a href="#/" class="swlp__back wall-plate" data-testid="swl-page-back" @click="goBack">
          <IconArrowLeft :size="15" aria-hidden="true" />
          <span>{{ t('swl.pageBack') }}</span>
        </a>
      </div>
      <Card :title="t('page.switchList')" :subtitle="t('swl.pageSub')">
        <div class="swlp__body">
          <p v-if="isAe64" class="swlp__ae64">
            <IconInfoCircle :size="15" aria-hidden="true" />
            <span>{{ t('swl.res.ae64', { name: device.displayName }) }}</span>
          </p>
          <SwitchListImport v-else />
          <SwitchListResult show-copy />
        </div>
      </Card>
    </div>
  </PageLayout>
</template>

<style scoped>
.swlp {
  max-width: 680px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
}
.swlp__nav {
  display: flex;
  align-items: center;
}
.swlp__back {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-label);
  color: var(--fg-2);
  text-decoration: none;
  padding: 4px 2px;
  border-radius: 4px;
}
.swlp__back:hover {
  color: var(--fg-1);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.swlp__body {
  display: flex;
  flex-direction: column;
  gap: var(--s-4);
}
.swlp__ae64 {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-2);
}
.swlp__ae64 > svg {
  flex: none;
  color: var(--fg-3);
  margin-top: 2px;
}
</style>
