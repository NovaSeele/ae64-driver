<script setup lang="ts">
// "Nhập mã" dialog for importing a whole-keyboard preset from an EVD1 share code (QOL-2 §5.2).
// Reading or previewing a code is pure and never writes to the keyboard.
import { computed, ref, useId, watch } from 'vue';
import Dialog from '../ui/Dialog.vue';
import Button from '../ui/Button.vue';
import { formatMm } from '../ui/NumberField.vue';
import { useToast } from '../ui/toast';
import {
  BOARD_PRESET_MAX,
  BOARD_PRESET_NAME_MAX,
  cleanBoardPresetName,
  decodeBoardPreset,
  needsLayer0ForMatch,
  type BoardPreset,
  type BoardPresetLayout,
  type BoardPresetSet,
} from '../../lib/boardPreset';
import { useBoardPresetsStore } from '../../stores/boardPresets';
import { t } from '../../i18n/vi';

const open = defineModel<boolean>('open', { required: true });
const props = defineProps<{
  ro: boolean;
  isGeneric: boolean;
  boardLayout: BoardPresetLayout;
  layer0Ready: boolean;
  decimals: number;
  applyBusy: boolean;
}>();
const emit = defineEmits<{ apply: [preset: BoardPreset] }>();

const boardPresets = useBoardPresetsStore();
const toast = useToast();

const rawCode = ref('');
const nameDraft = ref('');
const fullBlocked = ref(false);

const codeId = useId();
const codeHintId = useId();
const codeErrId = useId();
const nameId = useId();
const fullErrId = useId();
const noKeymapId = useId();

watch(open, (v) => {
  if (!v) return;
  rawCode.value = '';
  nameDraft.value = '';
  fullBlocked.value = false;
});

const hasInput = computed(() => rawCode.value.trim().length > 0);
const decodedRes = computed(() => (hasInput.value ? decodeBoardPreset(rawCode.value) : null));
const decoded = computed(() => (decodedRes.value?.ok ? decodedRes.value.preset : null));
const codeError = computed<'bad' | 'newer' | null>(() => (
  decodedRes.value && !decodedRes.value.ok ? decodedRes.value.error : null
));

// Populate the editable name whenever a valid code is parsed (cleaned plain text).
watch(decoded, (next) => {
  fullBlocked.value = false;
  nameDraft.value = next ? next.name : '';
});

watch(nameDraft, () => {
  fullBlocked.value = false;
});

const cleanedName = computed(() => cleanBoardPresetName(nameDraft.value));
const replacing = computed(() => (cleanedName.value ? boardPresets.findByName(cleanedName.value) : null));
const isFull = computed(() => (boardPresets.full || fullBlocked.value) && !replacing.value);

const needsL0 = computed(() => (
  decoded.value ? needsLayer0ForMatch(decoded.value.layout, props.boardLayout) : false
));
const noKeymap = computed(() => !props.ro && needsL0.value && !props.layer0Ready);

const saveOnlyDisabled = computed(() => (
  !decoded.value || !cleanedName.value || (props.isGeneric && props.ro) || isFull.value
));
const saveApplyDisabled = computed(() => (
  !decoded.value || !cleanedName.value || props.ro || props.applyBusy || noKeymap.value || isFull.value
));

const saveOnlyLabel = computed(() => (
  replacing.value ? t('bp.replace', { name: replacing.value.name }) : t('bp.saveOnly')
));
const saveApplyLabel = computed(() => (
  replacing.value ? t('bp.replaceApply') : t('bp.saveApply')
));

const setRows = computed(() => {
  const p = decoded.value;
  if (!p) return [];
  const counts = new Array<number>(p.sets.length).fill(0);
  for (const k of p.keys) {
    if (k.set >= 0 && k.set < counts.length) counts[k.set]++;
  }
  return p.sets.map((s, idx) => ({
    index: idx,
    count: counts[idx],
    summary: formatSetSummary(s),
  }));
});

function formatSetSummary(s: BoardPresetSet): string {
  const d = props.decimals;
  const act = `${formatMm(s.actuation, d)} mm`;
  const parts: string[] = [act];
  if (s.mode === 0) {
    parts.push(t('pro.noRt'));
  } else {
    const sameRt = Math.abs(s.rtPress - s.rtRelease) < 0.0005;
    const rtText = sameRt
      ? `RT ${formatMm(s.rtPress, d)} mm`
      : `RT ${formatMm(s.rtPress, d)}/${formatMm(s.rtRelease, d)} mm`;
    parts.push(s.continuous ? `${rtText} ${t('pro.cont')}` : rtText);
  }
  if (s.deadTop > 0 || s.deadBottom > 0) {
    parts.push(t('bp.dz', { top: formatMm(s.deadTop, d), bottom: formatMm(s.deadBottom, d) }));
  }
  return parts.join(' · ');
}

function submit(andApply: boolean): void {
  const p = decoded.value;
  if (!p || !cleanedName.value) return;
  if (props.isGeneric && props.ro) return;
  if (andApply && (props.ro || props.applyBusy || noKeymap.value)) return;
  if (isFull.value) {
    fullBlocked.value = true;
    return;
  }

  const res = boardPresets.save(nameDraft.value, {
    layout: p.layout,
    sets: p.sets,
    keys: p.keys,
  });
  if (!res.ok) {
    if (res.reason === 'full') fullBlocked.value = true;
    return;
  }

  open.value = false;
  if (andApply) {
    emit('apply', res.preset);
  } else {
    toast.show(
      res.replaced ? t('bp.replaced', { name: res.preset.name }) : t('bp.saved', { name: res.preset.name }),
      'success',
    );
  }
}
</script>

<template>
  <Dialog v-model:open="open" :title="t('bp.enter')" :width="500">
    <div class="bpc">
      <div class="bpc__field">
        <label :for="codeId" class="bpc__label">{{ t('bp.codeLabel') }}</label>
        <textarea
          :id="codeId"
          v-model="rawCode"
          class="bpc__area"
          rows="3"
          autocomplete="off"
          spellcheck="false"
          :aria-invalid="codeError ? 'true' : undefined"
          :aria-describedby="codeError ? codeErrId : codeHintId"
          data-testid="bp-code-input"
        />
        <p v-if="codeError" :id="codeErrId" class="bpc__err" role="alert" data-testid="bp-code-err">
          {{ codeError === 'newer' ? t('bp.newer') : t('bp.bad') }}
        </p>
        <p v-else :id="codeHintId" class="hint">{{ t('bp.enterHint') }}</p>
      </div>

      <div v-if="decoded" class="bpc__preview" data-testid="bp-code-preview">
        <div class="bpc__field">
          <label :for="nameId" class="bpc__label">{{ t('perf.presetName') }}</label>
          <input
            :id="nameId"
            v-model="nameDraft"
            type="text"
            class="bpc__input"
            :maxlength="BOARD_PRESET_NAME_MAX"
            autocomplete="off"
            spellcheck="false"
            data-testid="bp-code-name"
          >
        </div>

        <p class="bpc__meta num" data-testid="bp-code-meta">
          {{ t('bp.meta', { n: decoded.keys.length, m: decoded.sets.length }) }}
        </p>

        <ul class="bpc__sets" data-testid="bp-code-sets">
          <li v-for="row in setRows" :key="row.index" class="bpc__set">
            <span class="bpc__set-count num">{{ t('sw.keys', { n: row.count }) }}</span>
            <span class="bpc__set-val num">{{ row.summary }}</span>
          </li>
        </ul>

        <p v-if="isFull" :id="fullErrId" class="bpc__err" role="alert" data-testid="bp-code-full">
          {{ t('bp.full', { n: BOARD_PRESET_MAX }) }}
        </p>
        <p v-if="noKeymap" :id="noKeymapId" class="hint" data-testid="bp-code-nokeymap">
          {{ t('pro.noKeymap') }}
        </p>
      </div>
    </div>

    <template #footer>
      <Button variant="ghost" @click="open = false">{{ t('perf.presetCancel') }}</Button>
      <Button
        variant="secondary"
        :disabled="saveOnlyDisabled"
        :aria-describedby="decoded && isFull ? fullErrId : undefined"
        data-testid="bp-code-save"
        @click="submit(false)"
      >
        {{ saveOnlyLabel }}
      </Button>
      <Button
        variant="primary"
        :disabled="saveApplyDisabled"
        :aria-describedby="decoded && isFull ? fullErrId : decoded && noKeymap ? noKeymapId : undefined"
        data-testid="bp-code-save-apply"
        @click="submit(true)"
      >
        {{ saveApplyLabel }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.bpc { display: flex; flex-direction: column; gap: var(--s-4); }
.bpc__field { display: flex; flex-direction: column; gap: var(--s-1); }
.bpc__label { font-size: var(--fs-label); color: var(--fg-2); }
.bpc__area {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--fs-label);
  line-height: 1.45;
  resize: vertical;
  word-break: break-all;
}
.bpc__area:focus,
.bpc__input:focus { border-color: var(--acc-line); box-shadow: var(--focus-ring); outline: none; }
.bpc__input {
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
}
.bpc__err { margin: 0; font-size: var(--fs-label); color: var(--danger); }
.hint { margin: 0; font-size: var(--fs-label); color: var(--fg-3); }
.bpc__preview {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding-top: var(--s-3);
  border-top: 1px solid var(--line-1);
}
.bpc__meta { margin: 0; font-size: var(--fs-label); font-weight: 600; color: var(--fg-1); }
.bpc__sets {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 168px;
  overflow: auto;
  margin: 0;
  padding: 0;
  list-style: none;
}
.bpc__set {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-3);
  padding: 6px 10px;
  border-radius: var(--r-control);
  background: var(--bg-3);
  font-size: var(--fs-label);
}
.bpc__set-count { flex: none; font-weight: 600; color: var(--fg-1); }
.bpc__set-val { color: var(--fg-2); text-align: right; }
</style>
