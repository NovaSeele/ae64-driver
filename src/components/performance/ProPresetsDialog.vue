<script setup lang="ts">
// Pro player Rapid Trigger presets dialog (EVD Part B): lists the six players as one radio group, shows the chosen
// player's key groups from HID codes, live planner notes, and one apply button; closes if the profile, connection,
// or write permission changes while open.
import { computed, ref, watch } from 'vue';
import Dialog from '../ui/Dialog.vue';
import Button from '../ui/Button.vue';
import { onRadioGroupKey, radioTabindex } from '../../composables/radioGroup';
import { PRO_PRESETS, isLayer0Ready, planProPreset } from '../../data/proPresets';
import type { ProPreset, ProPresetId, ProPresetRule } from '../../data/proPresets';
import { fmtMm } from '../../data/keycapActuation';
import { keycodeLabel } from '../../protocol';
import { useDeviceStore } from '../../stores/device';
import { perfMinMm, usePerformanceStore } from '../../stores/performance';
import { t } from '../../i18n/vi';

const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ apply: [preset: ProPreset] }>();

const device = useDeviceStore();
const perf = usePerformanceStore();

const chosenId = ref<ProPresetId>(PRO_PRESETS[0].id);
const chosen = computed<ProPreset>(() => PRO_PRESETS.find((p) => p.id === chosenId.value) ?? PRO_PRESETS[0]);

// Close if the active profile or connection changes, or writes become unavailable, while the dialog is open.
watch(
  () => [device.activeProfile, device.connection, device.connected, device.canWrite('perf')] as const,
  ([profile, conn, connected, writable], prev) => {
    if (!open.value) return;
    if (!connected || !writable || (prev && (profile !== prev[0] || conn !== prev[1]))) {
      open.value = false;
    }
  },
  { flush: 'sync' },
);

const isGeneric = computed(() => device.support === 'generic');
const layer0Ready = computed(() => isLayer0Ready(device.keys, device.layer0, device.layer0Unread));
const minMm = computed(() => perfMinMm(device.rtPrecision, isGeneric.value));
const plan = computed(() => planProPreset(chosen.value, {
  keys: device.keys,
  layer0: device.layer0,
  values: perf.values,
  minMm: minMm.value,
  version: device.version,
}));

const applyDisabled = computed(() => (
  !device.connected
  || !device.canWrite('perf')
  || !layer0Ready.value
  || perf.loading
  || perf.loadedProfile !== device.activeProfile
  || (isGeneric.value && device.unknown.rtPrecision)
  || plan.value.editable === 0
));

function keyName(code: number): { label: string; title?: string } {
  const k = keycodeLabel(code);
  return { label: k.label, title: k.long && k.long !== k.label ? k.long : undefined };
}

function ruleText(rule: ProPresetRule): string {
  const act = `${fmtMm(rule.act, 2)} mm`;
  if (rule.rt === undefined) return `${act} · ${t('perf.modeStandard')}`;
  return `${act} · RT ${fmtMm(rule.rt, 2)} mm`;
}

function onApply() {
  if (applyDisabled.value) return;
  emit('apply', chosen.value);
  open.value = false;
}
</script>

<template>
  <Dialog v-model:open="open" :title="t('pro.title')" :width="740">
    <div class="pro">
      <div class="pro__list" role="radiogroup" :aria-label="t('pro.title')" @keydown="onRadioGroupKey">
        <button
          v-for="(p, i) in PRO_PRESETS"
          :key="p.id"
          type="button"
          role="radio"
          class="pro__item"
          :data-player="p.id"
          :aria-checked="chosenId === p.id"
          :tabindex="radioTabindex(chosenId === p.id, i, true)"
          :autofocus="chosenId === p.id ? true : undefined"
          @click="chosenId = p.id"
        >
          <span class="pro__name">{{ p.player }}</span>
          <span class="pro__game">{{ p.game }}</span>
        </button>
      </div>

      <div class="pro__detail">
        <div class="pro__head">
          <strong class="pro__player">{{ chosen.player }}</strong>
          <span class="pro__meta">{{ chosen.game }}<template v-if="chosen.continuous"> · {{ t('perf.continuous') }}</template></span>
        </div>

        <ul class="pro__groups">
          <li v-for="(g, gi) in chosen.groups" :key="gi" class="pro__row">
            <span class="pro__keys">
              <kbd v-for="code in g.codes" :key="code" class="pro__key" :title="keyName(code).title">{{ keyName(code).label }}</kbd>
            </span>
            <span class="pro__val num">{{ ruleText(g) }}</span>
          </li>
          <li class="pro__row pro__row--rest">
            <span class="pro__rest">{{ t('pro.otherKeys') }}</span>
            <span class="pro__val num">{{ ruleText(chosen.rest) }}</span>
          </li>
        </ul>

        <div class="pro__notes">
          <p v-if="!layer0Ready" class="pro__note pro__note--warn" data-testid="pro-no-keymap">{{ t('pro.noKeymap') }}</p>
          <p v-if="plan.capped > 0" class="pro__note pro__note--info" data-testid="pro-capped">{{ t('pro.keysCapped', { n: plan.capped }) }}</p>
          <p v-if="plan.noMode2" class="pro__note pro__note--info" data-testid="pro-no-mode2">{{ t('pro.noMode2') }}</p>
          <p v-if="chosen.game === 'CS2'" class="pro__note" data-testid="pro-cs2">{{ t('pro.cs2Note') }}</p>
          <p v-if="chosen.id === 'tenz'" class="pro__note" data-testid="pro-tenz">{{ t('pro.tenzNote') }}</p>
          <p class="pro__note">{{ t('pro.scope') }}</p>
          <p class="pro__note pro__note--source">{{ t('pro.source', { date: chosen.date }) }}</p>
        </div>
      </div>
    </div>

    <template #footer>
      <Button variant="primary" :disabled="applyDisabled" data-testid="pro-apply" @click="onApply">
        {{ t('pro.apply') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.pro {
  display: grid;
  grid-template-columns: 168px minmax(0, 1fr);
  gap: var(--s-4);
  align-items: start;
}

.pro__list {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
}

.pro__item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-3);
  color: var(--fg-2);
  text-align: left;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}

.pro__item:hover {
  background: var(--bg-4);
  border-color: var(--line-3);
  color: var(--fg-1);
}

.pro__item[aria-checked='true'] {
  background: var(--sel-bg);
  border-color: var(--acc-line);
  color: var(--fg-1);
}

.pro__name {
  font-size: var(--fs-body);
  font-weight: 600;
  color: var(--fg-1);
}

.pro__game {
  font-size: var(--fs-caption);
  color: var(--fg-3);
}

.pro__item[aria-checked='true'] .pro__game {
  color: var(--fg-2);
}

.pro__detail {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  min-width: 0;
}

.pro__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-2);
}

.pro__player {
  font-size: var(--fs-card);
  font-weight: 600;
  color: var(--fg-1);
}

.pro__meta {
  font-size: var(--fs-label);
  color: var(--fg-3);
}

.pro__groups {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}

.pro__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-1);
}

.pro__keys {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}

.pro__key {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--line-2);
  border-radius: 4px;
  background: var(--bg-3);
  color: var(--fg-1);
  font-family: inherit;
  font-size: var(--fs-caption);
  font-weight: 500;
  line-height: 1.4;
}

.pro__rest {
  font-size: var(--fs-label);
  color: var(--fg-2);
}

.pro__val {
  font-size: var(--fs-label);
  font-weight: 500;
  color: var(--fg-1);
  white-space: nowrap;
}

.pro__notes {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}

.pro__note {
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-2);
}

.pro__note--info {
  padding: 6px 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-3);
  color: var(--fg-1);
}

.pro__note--warn {
  padding: 6px 10px;
  border-radius: var(--r-control);
  background: color-mix(in srgb, var(--warn) 14%, transparent);
  color: var(--fg-1);
}

.pro__note--source {
  font-size: var(--fs-caption);
  color: var(--fg-3);
}

@media (max-width: 560px) {
  .pro {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--s-3);
  }

  .pro__list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--s-1);
  }

  .pro__row {
    flex-direction: column;
    align-items: flex-start;
  }

  .pro__val {
    white-space: normal;
    overflow-wrap: break-word;
    max-width: 100%;
  }
}
</style>
