<script setup lang="ts">
// Shared confirmation, progress and result dialog for AE64 restore (file / kept copy) and profile copy (QOL-2 step 3).
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { IconAlertTriangle, IconChevronDown, IconInfoCircle } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import Dialog from '../ui/Dialog.vue';
import { keycodeLabel } from '../../protocol';
import { PROFILE_SLOTS } from '../../lib/boardState';
import { PART_KEYS, capitalizePart } from '../../lib/boardParts';
import { formatNamedList } from '../../lib/boardSummary';
import type { ProfileCounts } from '../../lib/boardSummary';
import { renderTextSpec, useBoardFlowStore } from '../../stores/boardFlow';
import { useBoardOpsStore } from '../../stores/boardOps';
import { useDeviceStore } from '../../stores/device';
import { LAYER_NAMES } from '../../stores/keymap';
import { t } from '../../i18n/vi';

const device = useDeviceStore();
const ops = useBoardOpsStore();
const flow = useBoardFlowStore();

const slotSelectId = useId();
const resultEl = ref<HTMLElement | null>(null);

onMounted(() => flow.setDialogMounted(true));
onBeforeUnmount(() => flow.setDialogMounted(false));

const isRunning = computed(() => flow.running || ops.phase !== 'idle');
const isCopy = computed(() => flow.kind === 'copy');

const dialogTitle = computed(() => {
  if (flow.kind === 'copy') {
    return t('cp.title', { name: flow.profileLabel(flow.copyFrom ?? 0) });
  }
  if (flow.kind === 'restore-kept') return t('bk.beforeRestore');
  return t('bk.title');
});

const copyTargetSlots = computed(() => {
  const from = flow.copyFrom;
  return [0, 1, 2, 3].filter((i) => i !== from);
});

function formatCounts(c: ProfileCounts, modeSwitch = false): string {
  const parts: string[] = [];
  if (modeSwitch) parts.push(t('bk.part.keymap'));
  else if (c.keymap > 0) parts.push(t('bk.count.keymap', { n: c.keymap }));
  if (c.travel > 0) parts.push(t('bk.count.travel', { n: c.travel }));
  if (c.advanced > 0) parts.push(t('bk.count.advanced', { n: c.advanced }));
  if (c.lighting) parts.push(t('bk.count.lighting'));
  if (c.name) parts.push(t('bk.count.name'));
  return parts.join(' · ');
}

function modeName(mode: number): string {
  return t(mode === 1 ? 'settings.systemModeMac' : 'settings.systemModeWin');
}

const factoryKeysText = computed(() => {
  const list = flow.factoryKeys;
  if (list.length === 0) return '';
  const keysById = new Map((flow.ctx?.keys ?? device.keys).map((k) => [k.id, k.name]));
  const multi = new Set(list.map((f) => f.profile)).size > 1;
  const formatted = list.map((f) => {
    const item = t('keymap.factoryItem', {
      layer: LAYER_NAMES[f.layer] ?? String(f.layer),
      key: keysById.get(f.id) ?? String(f.id),
      code: keycodeLabel(f.factory).label,
    });
    return multi ? `${flow.profileLabel(f.profile)} · ${item}` : item;
  });
  return formatNamedList(formatted, 8);
});

const progressText = computed(() => {
  const at = ops.progress;
  if (!at) return '';
  if (at.profile === null) {
    return t(at.section === 'macros' ? 'bk.macros' : 'bk.settings');
  }
  return t('bk.progress', { n: at.profile + 1, total: PROFILE_SLOTS, part: capitalizePart(t(PART_KEYS[at.section])) });
});

const progressPct = computed(() => {
  if (ops.total <= 0) return 0;
  return Math.min(100, Math.round((ops.step / ops.total) * 100));
});

const announced = ref('');
let lastAnnouncedKey: string | null = null;
watch(
  () => [ops.phase, ops.progress?.profile ?? null, ops.progress?.section ?? null] as const,
  ([phase, profile, section]) => {
    if (phase === 'idle') {
      announced.value = '';
      lastAnnouncedKey = null;
      return;
    }
    if (!section) return;
    const key = profile !== null ? `p:${profile}` : `s:${section}`;
    if (key !== lastAnnouncedKey) {
      lastAnnouncedKey = key;
      announced.value = progressText.value;
    }
  },
);

// Focus moves onto the alert text when switching to the result view (STEP3-DESIGN §2).
watch(
  () => flow.resultView,
  async (rv) => {
    if (!rv) return;
    await nextTick();
    resultEl.value?.focus();
  },
);
</script>

<template>
  <Dialog
    v-model:open="flow.dialogOpen"
    :title="dialogTitle"
    :width="560"
    :locked="isRunning"
  >
    <!-- Result view (moved / stopped / lost / notStarted) -->
    <div
      v-if="flow.resultView"
      ref="resultEl"
      class="bcd__result"
      :class="`bcd__result--${flow.resultView.tone}`"
      role="alert"
      tabindex="-1"
      data-test="board-result"
    >
      <p
        v-for="(line, idx) in flow.resultView.lines"
        :key="idx"
        :class="idx === 0 ? 'bcd__result-main' : 'bcd__result-sub'"
      >
        {{ renderTextSpec(line) }}
      </p>
    </div>

    <!-- Restore view (v1 / v2 file or kept copy) -->
    <div v-else-if="flow.kind === 'restore-file' || flow.kind === 'restore-kept'" class="bcd__body" data-test="board-restore-body">
      <div v-if="flow.fileVersion === 1" class="bcd__slot">
        <label :for="slotSelectId" class="bcd__label">{{ t('bk.slot') }}</label>
        <div class="bcd__select-wrap">
          <select
            :id="slotSelectId"
            class="bcd__select"
            :value="flow.v1Slot"
            :disabled="isRunning"
            data-test="bk-v1-slot"
            @change="flow.setV1Slot(Number(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="i in [0, 1, 2, 3]" :key="i" :value="i">
              {{ `${t('device.profile')} ${i + 1} · ${flow.profileLabel(i)}` }}
            </option>
          </select>
          <IconChevronDown class="bcd__chev" :size="16" aria-hidden="true" />
        </div>
      </div>

      <div class="bcd__rows">
        <label
          v-for="row in flow.profileRows"
          :key="row.rowKey"
          class="bcd__row"
          :class="{ 'bcd__row--same': !row.hasChanges && !row.refused }"
          :data-test="`bk-row-profile-${row.toIndex}`"
        >
          <input
            type="checkbox"
            class="bcd__box"
            :checked="flow.tickedProfiles.includes(row.rowKey)"
            :disabled="isRunning || (!row.hasChanges && !row.refused)"
            @change="flow.toggleProfileTick(row.rowKey, ($event.target as HTMLInputElement).checked)"
          >
          <span class="bcd__row-text">
            <span class="bcd__row-head">
              <span class="bcd__row-name">{{ row.sourceName }}</span>
              <span class="bcd__row-slot">{{ t('device.profile') }} {{ row.toIndex + 1 }}</span>
            </span>
            <span v-if="!row.hasChanges && !row.refused" class="bcd__row-meta bcd__row-meta--same">
              {{ t('bk.same') }}
            </span>
            <span v-else-if="row.hasChanges && formatCounts(row.counts, row.row.ok && row.row.plan.mode !== null)" class="bcd__row-meta num">
              {{ formatCounts(row.counts, row.row.ok && row.row.plan.mode !== null) }}
            </span>
          </span>
        </label>

        <label
          v-if="flow.hasMacrosRow && flow.macrosRow"
          class="bcd__row"
          :class="{ 'bcd__row--same': flow.macrosRow.ok && !flow.macrosRow.changed }"
          data-test="bk-row-macros"
        >
          <input
            type="checkbox"
            class="bcd__box"
            :checked="flow.tickedMacros"
            :disabled="isRunning || (flow.macrosRow.ok && !flow.macrosRow.changed)"
            @change="flow.setMacrosTick(($event.target as HTMLInputElement).checked)"
          >
          <span class="bcd__row-text">
            <span class="bcd__row-name">{{ t('bk.macros') }}</span>
            <span v-if="flow.macrosRow.ok && !flow.macrosRow.changed" class="bcd__row-meta bcd__row-meta--same">
              {{ t('bk.same') }}
            </span>
          </span>
        </label>

        <label
          v-if="flow.hasSettingsRow && flow.settingsRow"
          class="bcd__row"
          :class="{ 'bcd__row--same': flow.settingsRow.ok && !flow.settingsRow.changed }"
          data-test="bk-row-settings"
        >
          <input
            type="checkbox"
            class="bcd__box"
            :checked="flow.tickedSettings"
            :disabled="isRunning || (flow.settingsRow.ok && !flow.settingsRow.changed)"
            @change="flow.setSettingsTick(($event.target as HTMLInputElement).checked)"
          >
          <span class="bcd__row-text">
            <span class="bcd__row-name">{{ t('bk.settings') }}</span>
            <span v-if="flow.settingsRow.ok && !flow.settingsRow.changed" class="bcd__row-meta bcd__row-meta--same">
              {{ t('bk.same') }}
            </span>
          </span>
        </label>
      </div>

      <!-- Conditional notices -->
      <p v-if="flow.reviewAlert" class="bcd__notice bcd__notice--warn" role="alert" data-test="board-review">
        <IconAlertTriangle :size="16" stroke-width="1.6" aria-hidden="true" />
        <span>{{ t('bk.review') }}</span>
      </p>

      <div v-if="flow.needDownload" class="bcd__notice bcd__notice--warn bcd__notice--col" role="alert" data-test="board-need-download">
        <div class="bcd__notice-row">
          <IconAlertTriangle :size="16" stroke-width="1.6" aria-hidden="true" />
          <span>{{ t('bk.needDownload') }}</span>
        </div>
        <div>
          <Button
            variant="secondary"
            size="sm"
            :disabled="isRunning"
            data-test="board-need-download-btn"
            @click="flow.pressNeedDownload()"
          >
            {{ t('bk.needDownloadBtn') }}
          </Button>
        </div>
      </div>

      <p v-if="flow.refusalSpec" class="bcd__notice bcd__notice--danger" role="alert" data-test="board-refusal">
        <IconAlertTriangle :size="16" stroke-width="1.6" aria-hidden="true" />
        <span>{{ renderTextSpec(flow.refusalSpec) }}</span>
      </p>

      <p v-if="flow.modeAfter !== null" class="bcd__notice bcd__notice--info" data-test="board-mode">
        <IconInfoCircle :size="16" stroke-width="1.6" aria-hidden="true" />
        <span>{{ t('bk.mode', { mode: modeName(flow.modeAfter) }) }}</span>
      </p>
      <p v-else-if="flow.modeBack !== null" class="bcd__notice bcd__notice--info" data-test="board-mode">
        <IconInfoCircle :size="16" stroke-width="1.6" aria-hidden="true" />
        <span>{{ t('bk.modeBack', { mode: modeName(flow.modeBack) }) }}</span>
      </p>

      <div v-if="flow.factoryKeys.length > 0" class="bcd__notice bcd__notice--warn bcd__notice--col" data-test="board-factory">
        <div class="bcd__notice-row">
          <IconAlertTriangle :size="16" stroke-width="1.6" aria-hidden="true" />
          <span>{{ t('keymap.assignFactory', { n: flow.factoryKeys.length, keys: factoryKeysText }) }}</span>
        </div>
        <label class="bcd__check">
          <input
            v-model="flow.factoryOk"
            type="checkbox"
            class="bcd__box"
            :disabled="isRunning"
            data-test="board-factory-ok"
          >
          <span>{{ t('bk.factoryConfirm') }}</span>
        </label>
      </div>

      <p v-if="flow.groupedLeft.advancedCount > 0" class="bcd__notice bcd__notice--info" data-test="board-left-adv">
        <IconInfoCircle :size="16" stroke-width="1.6" aria-hidden="true" />
        <span>{{ t('bk.leftAlone', { n: flow.groupedLeft.advancedCount, keys: flow.groupedLeft.advancedKeysText }) }}</span>
      </p>

      <p v-if="flow.groupedLeft.otherListText" class="bcd__notice bcd__notice--info" data-test="board-left-other">
        <IconInfoCircle :size="16" stroke-width="1.6" aria-hidden="true" />
        <span>{{ t('bk.left.other', { list: flow.groupedLeft.otherListText }) }}</span>
      </p>
    </div>

    <!-- Copy view -->
    <div v-else-if="isCopy" class="bcd__body" data-test="board-copy-body">
      <fieldset class="bcd__radios" :disabled="isRunning">
        <legend class="bcd__label">{{ t('cp.target') }}</legend>
        <label
          v-for="slot in copyTargetSlots"
          :key="slot"
          class="bcd__radio-row"
          :class="{ 'bcd__radio-row--on': flow.copyTo === slot }"
          :data-test="`cp-target-${slot}`"
        >
          <input
            type="radio"
            name="cp-target"
            class="bcd__radio"
            :value="slot"
            :checked="flow.copyTo === slot"
            :disabled="isRunning"
            @change="flow.selectCopyTarget(slot)"
          >
          <span class="bcd__row-head">
            <span class="bcd__row-name">{{ flow.profileLabel(slot) }}</span>
            <span class="bcd__row-slot">{{ t('device.profile') }} {{ slot + 1 }}</span>
          </span>
        </label>
      </fieldset>

      <template v-if="flow.copyTo !== null">
        <p class="bcd__replaces" data-test="copy-replaces">
          {{ t('cp.replaces', { name: flow.profileLabel(flow.copyTo) }) }}
        </p>

        <p v-if="flow.copyRow?.ok && !flow.copyRow.hasChanges" class="bcd__same" data-test="copy-same">
          {{ t('bk.same') }}
        </p>
        <p v-else-if="flow.copyRow?.ok && formatCounts(flow.copyRow.counts)" class="bcd__counts num" data-test="copy-counts">
          {{ formatCounts(flow.copyRow.counts) }}
        </p>

        <p v-if="flow.reviewAlert" class="bcd__notice bcd__notice--warn" role="alert" data-test="board-review">
          <IconAlertTriangle :size="16" stroke-width="1.6" aria-hidden="true" />
          <span>{{ t('bk.review') }}</span>
        </p>

        <div v-if="flow.needDownload" class="bcd__notice bcd__notice--warn bcd__notice--col" role="alert" data-test="board-need-download">
          <div class="bcd__notice-row">
            <IconAlertTriangle :size="16" stroke-width="1.6" aria-hidden="true" />
            <span>{{ t('bk.needDownload') }}</span>
          </div>
          <div>
            <Button
              variant="secondary"
              size="sm"
              :disabled="isRunning"
              data-test="board-need-download-btn"
              @click="flow.pressNeedDownload()"
            >
              {{ t('bk.needDownloadBtn') }}
            </Button>
          </div>
        </div>

        <p v-if="flow.refusalSpec" class="bcd__notice bcd__notice--danger" role="alert" data-test="board-refusal">
          <IconAlertTriangle :size="16" stroke-width="1.6" aria-hidden="true" />
          <span>{{ renderTextSpec(flow.refusalSpec) }}</span>
        </p>

        <div v-if="flow.factoryKeys.length > 0" class="bcd__notice bcd__notice--warn bcd__notice--col" data-test="board-factory">
          <div class="bcd__notice-row">
            <IconAlertTriangle :size="16" stroke-width="1.6" aria-hidden="true" />
            <span>{{ t('keymap.assignFactory', { n: flow.factoryKeys.length, keys: factoryKeysText }) }}</span>
          </div>
          <label class="bcd__check">
            <input
              v-model="flow.factoryOk"
              type="checkbox"
              class="bcd__box"
              :disabled="isRunning"
              data-test="board-factory-ok"
            >
            <span>{{ t('bk.factoryConfirm') }}</span>
          </label>
        </div>

        <p v-if="flow.groupedLeft.advancedCount > 0" class="bcd__notice bcd__notice--info" data-test="board-left-adv">
          <IconInfoCircle :size="16" stroke-width="1.6" aria-hidden="true" />
          <span>{{ t('bk.leftAlone', { n: flow.groupedLeft.advancedCount, keys: flow.groupedLeft.advancedKeysText }) }}</span>
        </p>

        <p v-if="flow.groupedLeft.otherListText" class="bcd__notice bcd__notice--info" data-test="board-left-other">
          <IconInfoCircle :size="16" stroke-width="1.6" aria-hidden="true" />
          <span>{{ t('bk.left.other', { list: flow.groupedLeft.otherListText }) }}</span>
        </p>
      </template>
    </div>

    <template #footer>
      <template v-if="flow.resultView">
        <Button variant="primary" data-test="board-result-close" @click="flow.dialogOpen = false">
          {{ t('ui.close') }}
        </Button>
      </template>
      <template v-else>
        <div v-if="isRunning" class="bcd__prog" data-test="board-progress">
          <div class="bcd__prog-step num">{{ progressText }}</div>
          <div class="bcd__bar" aria-hidden="true">
            <div class="bcd__bar-fill" :style="{ width: `${progressPct}%` }" />
          </div>
          <p class="bcd__moving">{{ t('bk.moving') }}</p>
          <span class="sr-only" role="status" aria-live="polite">{{ announced }}</span>
        </div>
        <Button variant="ghost" :disabled="isRunning" data-test="board-cancel" @click="flow.dialogOpen = false">
          {{ t('pf.cancel') }}
        </Button>
        <Button
          variant="primary"
          :loading="isRunning"
          :disabled="!flow.canConfirm"
          data-test="board-confirm"
          @click="flow.runConfirmed()"
        >
          {{ isCopy ? t('macro.copyConfirm') : t('bk.confirm', { n: flow.tickedCount }) }}
        </Button>
      </template>
    </template>
  </Dialog>
</template>

<style scoped>
.bcd__body {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
}
.bcd__label {
  display: block;
  font-size: var(--fs-label);
  font-weight: 500;
  color: var(--fg-2);
  margin-bottom: var(--s-1);
}
.bcd__slot {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
}
.bcd__select-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.bcd__select {
  width: 100%;
  height: 34px;
  padding: 0 32px 0 10px;
  appearance: none;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
  font: inherit;
  font-size: var(--fs-body);
}
.bcd__select:focus {
  outline: none;
  border-color: var(--acc-line);
  box-shadow: var(--focus-ring);
}
.bcd__select:disabled { opacity: 0.6; }
.bcd__chev {
  position: absolute;
  right: 10px;
  pointer-events: none;
  color: var(--fg-3);
}
.bcd__rows {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}
.bcd__row {
  display: flex;
  align-items: flex-start;
  gap: var(--s-3);
  padding: 10px 12px;
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-3);
  cursor: pointer;
}
.bcd__row--same {
  opacity: 0.72;
  cursor: default;
}
.bcd__box,
.bcd__radio {
  flex: none;
  width: 15px;
  height: 15px;
  margin-top: 2px;
  accent-color: var(--acc);
}
.bcd__row-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.bcd__row-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-2);
  min-width: 0;
  flex: 1;
}
.bcd__row-name {
  font-size: var(--fs-body);
  font-weight: 500;
  color: var(--fg-1);
  overflow-wrap: anywhere;
}
.bcd__row-slot {
  flex: none;
  font-size: var(--fs-caption);
  color: var(--fg-3);
}
.bcd__row-meta {
  font-size: var(--fs-caption);
  color: var(--fg-2);
  line-height: 1.4;
}
.bcd__row-meta--same { color: var(--fg-3); }

.bcd__radios {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  border: 0;
  margin: 0;
  padding: 0;
}
.bcd__radio-row {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: 10px 12px;
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-3);
  cursor: pointer;
}
.bcd__radio-row--on {
  border-color: var(--acc);
  background: var(--acc-soft);
}
.bcd__replaces {
  margin: 0;
  font-size: var(--fs-label);
  color: var(--fg-2);
  line-height: 1.45;
}
.bcd__counts {
  margin: 0;
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-control);
  background: var(--bg-3);
  border: 1px solid var(--line-1);
  font-size: var(--fs-label);
  color: var(--fg-1);
}
.bcd__same {
  margin: 0;
  font-size: var(--fs-label);
  color: var(--fg-3);
}

.bcd__notice {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--r-control);
  font-size: var(--fs-label);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.bcd__notice svg { flex: none; margin-top: 2px; }
.bcd__notice--col { flex-direction: column; gap: var(--s-2); }
.bcd__notice-row { display: flex; align-items: flex-start; gap: var(--s-2); }
.bcd__notice--info {
  background: var(--bg-3);
  border: 1px solid var(--line-1);
  color: var(--fg-2);
}
.bcd__notice--warn {
  background: var(--warn-soft);
  border: 1px solid color-mix(in srgb, var(--warn) 35%, transparent);
  color: var(--fg-1);
}
.bcd__notice--warn svg { color: var(--warn); }
.bcd__notice--danger {
  background: var(--danger-soft);
  border: 1px solid var(--danger-line);
  color: var(--danger);
}
.bcd__check {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  font-size: var(--fs-label);
  font-weight: 500;
  color: var(--fg-1);
  cursor: pointer;
}

.bcd__prog {
  flex: 1 0 100%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin-bottom: var(--s-1);
  padding: var(--s-3);
  border-radius: var(--r-control);
  background: var(--bg-3);
  border: 1px solid var(--line-1);
}
.bcd__prog-step {
  font-size: var(--fs-label);
  font-weight: 600;
  line-height: 1.4;
  min-height: 1.4em;
  color: var(--fg-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.bcd__bar {
  height: 4px;
  border-radius: 2px;
  background: var(--line-1);
  overflow: hidden;
}
.bcd__bar-fill {
  height: 100%;
  background: var(--acc);
  transition: width var(--t-fast) var(--ease);
}
.bcd__moving {
  margin: 0;
  font-size: var(--fs-caption);
  color: var(--fg-3);
}

.bcd__result {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: 12px 14px;
  border-radius: var(--r-control);
  border: 1px solid var(--line-1);
  background: var(--bg-3);
  color: var(--fg-1);
  font-size: var(--fs-body);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.bcd__result:focus {
  outline: none;
  box-shadow: var(--focus-ring);
}
.bcd__result--warn {
  background: var(--warn-soft);
  border-color: color-mix(in srgb, var(--warn) 40%, transparent);
}
.bcd__result--error {
  background: var(--danger-soft);
  border-color: var(--danger-line);
}
.bcd__result-main { margin: 0; font-weight: 500; }
.bcd__result-sub { margin: 0; font-size: var(--fs-label); color: var(--fg-2); }
</style>
