<script setup lang="ts">
// Backup and restore section on the Profile page (QOL-2 §3, STEP3-DESIGN §1–§2).
// Never sends HID frames directly: all keyboard work runs through boardFlow → boardOps.
import { computed, ref, useId, watch } from 'vue';
import { IconDownload, IconHistory, IconLock, IconUpload } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import Card from '../ui/Card.vue';
import { PROFILE_SLOTS } from '../../lib/boardState';
import { PART_KEYS, capitalizePart } from '../../lib/boardSummary';
import { useBoardFlowStore } from '../../stores/boardFlow';
import { useBoardOpsStore } from '../../stores/boardOps';
import { useCalibrationStore } from '../../stores/calibration';
import { useDeviceStore } from '../../stores/device';
import { t } from '../../i18n/vi';

const device = useDeviceStore();
const calibration = useCalibrationStore();
const ops = useBoardOpsStore();
const flow = useBoardFlowStore();

const fileInput = ref<HTMLInputElement | null>(null);
const keptLabelPrefix = useId();

const visible = computed(() => device.support === 'ae64' || device.support === 'ae64-unlisted');
const readOnly = computed(() => device.support !== 'ae64' || !device.boardAllowed);
const calibrating = computed(() => calibration.phase !== 'idle' || device.calibrationLocked());
const disabled = computed(() => readOnly.value || calibrating.value || flow.isWorking);

const keptCopies = computed(() => {
  void ops.keptCopyVersion;
  void device.connection;
  void device.connected;
  void device.info?.boardIdHex;
  if (readOnly.value) return [];
  return ops.keptCopies();
});

function formatKeptTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const showInlineProgress = computed(() => ops.phase !== 'idle' && !flow.dialogOpen);

const progressText = computed(() => {
  const at = ops.progress;
  if (!at) return t('bk.moving');
  if (at.profile === null) {
    return t(at.section === 'macros' ? 'bk.macros' : 'bk.settings');
  }
  return t('bk.progress', { n: at.profile + 1, total: PROFILE_SLOTS, part: capitalizePart(t(PART_KEYS[at.section])) });
});

const progressPct = computed(() => {
  if (ops.total <= 0) return 0;
  return Math.min(100, Math.round((ops.step / ops.total) * 100));
});

// Announce progress politely only when the profile number (or shared section) changes, never on every sub-step.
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

function pickFile(): void {
  if (disabled.value) return;
  fileInput.value?.click();
}

function onFileChange(e: Event): void {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  // Reset value immediately so picking the exact same file twice in a row fires `change` both times.
  input.value = '';
  if (!file) return;
  void flow.startRestoreFile(file);
}

</script>

<template>
  <Card v-if="visible" :title="t('bk.title')" :subtitle="t('bk.sub')" data-test="backup-section">
    <p v-if="readOnly" class="bk__ro" data-test="backup-readonly">
      <IconLock :size="15" stroke-width="1.75" aria-hidden="true" />
      <span>{{ t('bk.readOnly') }}</span>
    </p>

    <div class="bk__actions">
      <Button
        variant="secondary"
        :icon="IconDownload"
        :loading="flow.busyAction === 'download'"
        :disabled="disabled"
        data-test="bk-download"
        @click="flow.startDownload()"
      >
        {{ t('bk.download') }}
      </Button>
      <Button
        variant="secondary"
        :icon="IconUpload"
        :loading="flow.busyAction === 'restore-file'"
        :disabled="disabled"
        data-test="bk-restore"
        @click="pickFile"
      >
        {{ t('bk.restore') }}
      </Button>
      <input
        ref="fileInput"
        type="file"
        accept=".json,application/json"
        class="sr-only"
        tabindex="-1"
        data-test="bk-file-input"
        @change="onFileChange"
      >
    </div>

    <div v-if="showInlineProgress" class="bk__prog" data-test="bk-progress">
      <div class="bk__prog-head">
        <span class="bk__prog-step num">{{ progressText }}</span>
      </div>
      <div class="bk__bar" aria-hidden="true">
        <div class="bk__bar-fill" :style="{ width: `${progressPct}%` }" />
      </div>
      <p class="bk__moving">{{ t('bk.moving') }}</p>
      <span class="sr-only" role="status" aria-live="polite" data-test="bk-progress-live">{{ announced }}</span>
    </div>

    <div
      v-for="copy in keptCopies"
      :key="copy.id"
      class="bk__kept"
      :class="{ 'bk__kept--open': copy.open }"
      data-test="bk-kept"
      :data-copy-id="copy.id"
      :data-open="copy.open ? '1' : '0'"
    >
      <div class="bk__kept-info">
        <IconHistory :size="16" stroke-width="1.6" aria-hidden="true" />
        <span :id="`${keptLabelPrefix}-${copy.id}`" class="bk__kept-label">
          {{ t(copy.open ? 'bk.beforeOpen' : 'bk.before', { time: formatKeptTime(copy.at) }) }}
        </span>
      </div>
      <div class="bk__kept-btns">
        <Button
          variant="secondary"
          size="sm"
          :loading="flow.busyAction === 'restore-kept' && flow.busyKeptId === copy.id"
          :disabled="disabled"
          :aria-describedby="`${keptLabelPrefix}-${copy.id}`"
          data-test="bk-kept-restore"
          @click="flow.startRestoreKept(copy.id)"
        >
          {{ t('bk.beforeRestore') }}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          :disabled="disabled"
          :aria-describedby="`${keptLabelPrefix}-${copy.id}`"
          data-test="bk-kept-download"
          @click="flow.downloadKept(copy.id)"
        >
          {{ t('bk.beforeDownload') }}
        </Button>
      </div>
    </div>
  </Card>
</template>

<style scoped>
.bk__ro {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-control);
  background: var(--bg-3);
  color: var(--fg-2);
  font-size: var(--fs-label);
}
.bk__ro svg { flex: none; }
.bk__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.bk__prog {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: var(--s-3);
  border-radius: var(--r-control);
  background: var(--bg-3);
  border: 1px solid var(--line-1);
}
.bk__prog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}
.bk__prog-step {
  font-size: var(--fs-label);
  font-weight: 600;
  color: var(--fg-1);
}
.bk__bar {
  height: 4px;
  border-radius: 2px;
  background: var(--line-1);
  overflow: hidden;
}
.bk__bar-fill {
  height: 100%;
  background: var(--acc);
  transition: width var(--t-fast) var(--ease);
}
.bk__moving {
  margin: 0;
  font-size: var(--fs-caption);
  color: var(--fg-3);
}
.bk__kept {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  padding-top: var(--s-3);
  border-top: 1px solid var(--line-1);
}
.bk__kept-info {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  color: var(--fg-2);
  font-size: var(--fs-label);
  min-width: 0;
}
.bk__kept-info svg { flex: none; color: var(--fg-3); }
.bk__kept-label { overflow-wrap: anywhere; }
.bk__kept-btns {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
</style>
