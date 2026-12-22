<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import { routerKey } from 'vue-router';
import { IconAlertTriangle, IconCheck, IconCopy, IconPlayerPlay, IconRefresh, IconUsb } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import KeyboardInfoBlock from './KeyboardInfoBlock.vue';
import SwitchListResult from '../switch/SwitchListResult.vue';
import { useToast } from '../ui/toast';
import { formatRefusalInfo } from '../../data/keyboardExport';
import { useDeviceStore } from '../../stores/device';
import { useSettingsStore } from '../../stores/settings';
import { t } from '../../i18n/vi';

const device = useDeviceStore();
const settings = useSettingsStore();
const toast = useToast();
const router = inject(routerKey, null);
const usbRestarting = computed(() => settings.pollingState === 'applying' || settings.pollingState === 'reconnecting');

function goSwitchList(e: MouseEvent): void {
  if (!router || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  void router.push('/switch-list');
}

const refusalCopied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | undefined;

watch(() => device.refusal, () => {
  refusalCopied.value = false;
  clearTimeout(copyTimer);
});

onBeforeUnmount(() => clearTimeout(copyTimer));

async function copyRefusalInfo() {
  if (!device.refusal) return;
  const text = formatRefusalInfo(device.refusal);
  try {
    if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
    await navigator.clipboard.writeText(text);
    refusalCopied.value = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { refusalCopied.value = false; }, 2000);
    toast.show(t('info.copiedToast'), 'success');
  } catch {
    toast.show(t('diagnostics.copyFailed'), 'error');
  }
}
</script>

<template>
  <div class="cs">
    <div class="cs__card">
      <div class="cs__art" aria-hidden="true">
        <svg viewBox="0 0 240 92" width="240" height="92">
          <rect x="1" y="1" width="238" height="90" rx="14" fill="var(--bg-1)" stroke="var(--line-2)" />
          <g v-for="r in 4" :key="r">
            <rect
              v-for="c in 12"
              :key="c"
              :x="12 + (c - 1) * 18.2 + (r % 2) * 4"
              :y="10 + (r - 1) * 18"
              width="15"
              height="15"
              rx="3.5"
              :fill="(r === 2 && c >= 2 && c <= 4) || (r === 3 && c === 3) ? 'var(--acc-soft)' : 'var(--bg-3)'"
              :stroke="(r === 2 && c >= 2 && c <= 4) || (r === 3 && c === 3) ? 'var(--acc)' : 'var(--line-1)'"
            />
          </g>
        </svg>
      </div>
      <h1 class="cs__title">{{ t('connect.title') }}</h1>
      <p class="cs__sub">{{ t('connect.subtitle') }}</p>

      <div class="cs__actions">
        <Button
          variant="primary"
          size="lg"
          :icon="IconUsb"
          :loading="device.status === 'connecting'"
          :disabled="!device.hidAvailable || usbRestarting"
          @click="device.connect()"
        >
          {{ device.status === 'connecting' ? t('device.connecting') : t('connect.button') }}
        </Button>
        <Button size="lg" :icon="IconPlayerPlay" :disabled="device.status === 'connecting' || usbRestarting" :title="t('connect.demoHint')" @click="device.connectDemo()">
          {{ t('connect.demo') }}
        </Button>
      </div>

      <p v-if="!device.hidAvailable" class="cs__note cs__note--warn">
        <IconAlertTriangle :size="16" stroke-width="1.5" aria-hidden="true" />{{ t('connect.noHid') }}
      </p>
      <div v-if="device.otherTab && device.status !== 'connecting'" class="cs__other" role="alert" data-test="other-tab">
        <p class="cs__note cs__note--error">
          <IconAlertTriangle :size="16" stroke-width="1.5" aria-hidden="true" />{{ t('device.otherTab') }}
        </p>
        <Button size="sm" :icon="IconRefresh" :disabled="usbRestarting" data-test="other-tab-retry" @click="device.retryOtherTab()">
          {{ t('device.otherTabRetry') }}
        </Button>
      </div>
      <div v-else-if="device.status === 'error' && device.error" class="cs__other" role="alert">
        <p class="cs__note cs__note--error">
          <IconAlertTriangle :size="16" stroke-width="1.5" aria-hidden="true" />{{ t('connect.failed') }}: {{ device.error }}
        </p>
        <Button
          v-if="device.refusal"
          size="sm"
          :icon="refusalCopied ? IconCheck : IconCopy"
          data-test="refusal-copy"
          @click="copyRefusalInfo"
        >
          {{ refusalCopied ? t('info.copied') : t('mkb.refuse.copy') }}
        </Button>
      </div>
      <p v-if="settings.pollingState === 'error' && settings.pollingError" class="cs__note cs__note--error" role="alert">
        <IconAlertTriangle :size="16" stroke-width="1.5" aria-hidden="true" />{{ settings.pollingError }}
      </p>
      <SwitchListResult v-if="!device.connected" show-copy />
      <KeyboardInfoBlock />
      <a
        href="#/switch-list"
        class="cs__swl-link"
        data-test="connect-switch-list"
        @click="goSwitchList"
      >
        {{ t('swl.connectLink') }}
      </a>
    </div>
  </div>
</template>

<style scoped>
.cs {
  flex: 1;
  display: grid;
  place-items: center;
  padding: var(--s-8);
  background: radial-gradient(ellipse 60% 50% at 50% 35%, color-mix(in srgb, var(--acc) 6%, transparent), transparent 70%);
  position: relative;
}
.cs__card {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: var(--s-4);
  max-width: 520px;
  animation: rise var(--t-slow) var(--ease) both;
}
@keyframes rise { from { opacity: 0; transform: translateY(8px); } }
.cs__art { margin-bottom: var(--s-3); filter: drop-shadow(0 20px 40px var(--cap-shade)); }
.cs__title { font-size: var(--fs-hero); }
.cs__sub { color: var(--fg-2); max-width: 440px; }
.cs__actions { display: flex; gap: var(--s-3); margin: var(--s-3) 0; flex-wrap: wrap; justify-content: center; }
.cs__note {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  color: var(--fg-3);
  font-size: var(--fs-label);
  text-align: left;
}
.cs__note svg { flex: none; margin-top: 1px; }
.cs__other { display: flex; flex-direction: column; align-items: center; gap: var(--s-2); }
.cs__note--warn { color: var(--warn); }
.cs__note--error { color: var(--danger); }
.cs__swl-link {
  color: var(--fg-2);
  font-size: var(--fs-label);
  text-decoration: underline;
  text-underline-offset: 2px;
  padding: 2px 6px;
  border-radius: 4px;
  transition: color var(--t-fast) var(--ease);
}
.cs__swl-link:hover { color: var(--fg-1); }
</style>
