<script setup lang="ts">
// Whole-keyboard presets card beside single-set presets on Performance › Hành trình (QOL-2 §5.1).
// Stores up to 12 presets in localStorage (`ae64.perf.boardPresets`), with Apply, Copy code, inline rename,
// delete with undo toast, Save whole keyboard, and Enter code dialog.
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { IconCopy, IconPencil, IconX } from '@tabler/icons-vue';
import Card from '../ui/Card.vue';
import Button from '../ui/Button.vue';
import IconButton from '../ui/IconButton.vue';
import Dialog from '../ui/Dialog.vue';
import { useToast } from '../ui/toast';
import { currentPlatform, zoomModifier } from '../ui/zoomHint';
import BoardPresetCodeDialog from './BoardPresetCodeDialog.vue';
import {
  BOARD_PRESET_MAX,
  BOARD_PRESET_NAME_MAX,
  cleanBoardPresetName,
  encodeBoardPreset,
  needsLayer0ForMatch,
  type BoardPreset,
  type BoardPresetData,
  type BoardPresetLayout,
} from '../../lib/boardPreset';
import { useBoardPresetsStore, type DeletedBoardPreset } from '../../stores/boardPresets';
import { t } from '../../i18n/vi';

const props = defineProps<{
  ro: boolean;
  isGeneric: boolean;
  boardLayout: BoardPresetLayout;
  layer0Ready: boolean;
  decimals: number;
  applyBusy: boolean;
  editableCount: number;
  buildCurrent: () => BoardPresetData | null;
}>();
const emit = defineEmits<{ apply: [preset: BoardPreset] }>();

const boardPresets = useBoardPresetsStore();
const toast = useToast();

const noKeysId = useId();
const noKeymapId = useId();
const saveFullId = useId();
const renameErrId = useId();

// ----- row gating
const rowNeedsLayer0 = (p: BoardPreset) => needsLayer0ForMatch(p.layout, props.boardLayout);
const rowNoKeymap = (p: BoardPreset) => !props.ro && rowNeedsLayer0(p) && !props.layer0Ready;
// Saving needs the keymap too: a preset without key codes would match nothing on another keyboard.
const anyNoKeymap = computed(() => !(props.isGeneric && props.ro) && !props.layer0Ready && props.editableCount > 0);
const applyDisabledFor = (p: BoardPreset) => props.ro || props.applyBusy || (rowNeedsLayer0(p) && !props.layer0Ready);

function onApply(p: BoardPreset): void {
  if (applyDisabledFor(p)) return;
  emit('apply', p);
}

// ----- save whole keyboard dialog
const saveOpen = ref(false);
const saveName = ref('');
const saveFullBlocked = ref(false);
const cleanSaveName = computed(() => cleanBoardPresetName(saveName.value));
const saveReplacing = computed(() => (cleanSaveName.value ? boardPresets.findByName(cleanSaveName.value) : null));
const saveFull = computed(() => (boardPresets.full || saveFullBlocked.value) && !saveReplacing.value);
const saveBtnLabel = computed(() => (
  saveReplacing.value ? t('bp.replace', { name: saveReplacing.value.name }) : t('perf.presetSaveBtn')
));

watch(saveName, () => { saveFullBlocked.value = false; });

function openSave(): void {
  if ((props.isGeneric && props.ro) || props.editableCount === 0 || !props.layer0Ready) return;
  saveName.value = '';
  saveFullBlocked.value = false;
  saveOpen.value = true;
}

function confirmSave(): void {
  if ((props.isGeneric && props.ro) || !props.layer0Ready || !cleanSaveName.value || saveFull.value) return;
  const data = props.buildCurrent();
  if (!data) return;
  const res = boardPresets.save(saveName.value, data);
  if (!res.ok) {
    if (res.reason === 'full') saveFullBlocked.value = true;
    return;
  }
  saveOpen.value = false;
  toast.show(
    res.replaced ? t('bp.replaced', { name: res.preset.name }) : t('bp.saved', { name: res.preset.name }),
    'success',
  );
}

// ----- enter code dialog
const enterOpen = ref(false);
function openEnter(): void {
  if (props.isGeneric && props.ro) return;
  enterOpen.value = true;
}

// ----- copy code + clipboard fallback dialog (same pattern as CopyInfo.vue)
const copyDialogOpen = ref(false);
const copyText = ref('');
const copyArea = ref<HTMLTextAreaElement | null>(null);

async function copyCode(p: BoardPreset): Promise<void> {
  if (props.isGeneric && props.ro) return;
  const code = encodeBoardPreset({ name: p.name, layout: p.layout, sets: p.sets, keys: p.keys });
  if (!code) return;
  copyText.value = code;
  try {
    if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
    await navigator.clipboard.writeText(code);
  } catch {
    copyDialogOpen.value = true;
    return;
  }
  toast.show(t('bp.codeCopied'), 'success');
}

watch(copyDialogOpen, async (v) => {
  if (!v) return;
  await nextTick();
  setTimeout(() => { copyArea.value?.focus(); copyArea.value?.select(); });
});

// ----- inline rename (Enter saves, Esc cancels, IME ignored, mirrors ProfileCard / MacroPage)
const renamingId = ref<string | null>(null);
const renameDraft = ref('');
const renameError = ref('');
const renameInput = ref<HTMLInputElement | null>(null);

const cleanRename = computed(() => cleanBoardPresetName(renameDraft.value));
const canSaveRename = computed(() => renamingId.value !== null && cleanRename.value.length > 0);

function truncateChars(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = s.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}

async function startRename(p: BoardPreset): Promise<void> {
  if (props.isGeneric && props.ro) return;
  renamingId.value = p.id;
  renameDraft.value = p.name;
  renameError.value = '';
  await nextTick();
  const el = Array.isArray(renameInput.value) ? renameInput.value[0] : renameInput.value;
  el?.focus();
  el?.select();
}

function onRenameInput(e: Event): void {
  const el = e.target as HTMLInputElement;
  renameError.value = '';
  if ((e as InputEvent).isComposing) {
    renameDraft.value = el.value;
    return;
  }
  const v = truncateChars(el.value, BOARD_PRESET_NAME_MAX);
  renameDraft.value = v;
  if (v !== el.value) el.value = v;
}

async function focusRowRename(id: string): Promise<void> {
  await nextTick();
  document.querySelector<HTMLElement>(`.bp-row[data-bp-id="${id}"] [data-testid="bp-rename"]`)?.focus();
}

function cancelRename(): void {
  const id = renamingId.value;
  renamingId.value = null;
  renameError.value = '';
  if (id) void focusRowRename(id);
}

function confirmRename(): void {
  const id = renamingId.value;
  if (!id || !cleanRename.value) return;
  const res = boardPresets.rename(id, renameDraft.value);
  if (!res.ok) {
    if (res.reason === 'duplicate') renameError.value = t('bp.nameTaken');
    return;
  }
  renamingId.value = null;
  renameError.value = '';
  void focusRowRename(id);
}

function onRenameKey(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    confirmRename();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    cancelRename();
  }
}

// ----- delete with merged undo toast (mirrors TravelTab's user-preset delete toast)
interface DeleteToastState { toastId: number; deleted: DeletedBoardPreset[] }
let deleteToast: DeleteToastState | null = null;
let ownDeleteChange = false;

function dismissDeleteToast(): void {
  if (deleteToast) toast.dismiss(deleteToast.toastId);
  deleteToast = null;
}

const stopListWatch = watch(() => boardPresets.presets, () => {
  if (!ownDeleteChange) dismissDeleteToast();
}, { flush: 'sync' });

watch(() => props.isGeneric && props.ro, (locked) => {
  if (!locked) return;
  saveOpen.value = false;
  enterOpen.value = false;
  copyDialogOpen.value = false;
  cancelRename();
});

onBeforeUnmount(() => {
  stopListWatch();
  dismissDeleteToast();
});

function removePreset(p: BoardPreset): void {
  if (props.isGeneric && props.ro) return;
  if (renamingId.value === p.id) cancelRename();
  ownDeleteChange = true;
  const removed = boardPresets.remove(p.id);
  ownDeleteChange = false;
  if (!removed) return;

  const openToast = deleteToast && toast.items.value.some((x) => x.id === deleteToast!.toastId) ? deleteToast : null;
  if (openToast) toast.dismiss(openToast.toastId);
  const state: DeleteToastState = { toastId: 0, deleted: [...(openToast?.deleted ?? []), removed] };
  const n = state.deleted.length;
  const names = state.deleted.map((d) => d.preset.name).join(', ');
  const text = n === 1 ? t('perf.presetDeleted', { name: p.name }) : t('perf.presetsDeleted', { n, names });
  const ariaLabel = n === 1 ? t('perf.presetUndoOne', { name: p.name }) : t('perf.presetUndoMany', { n });
  state.toastId = toast.show(
    text,
    'info',
    undefined,
    { label: t('history.undo'), ariaLabel, run: () => restoreDeleted(state) },
    n === 1 ? undefined : names,
  );
  deleteToast = state;
}

function restoreDeleted(state: DeleteToastState): void {
  if (deleteToast !== state) return;
  deleteToast = null;
  toast.dismiss(state.toastId);
  ownDeleteChange = true;
  let restored = false;
  try {
    restored = boardPresets.restore(state.deleted);
  } finally {
    ownDeleteChange = false;
  }
  if (!restored) {
    const msg = boardPresets.presets.length + state.deleted.length > BOARD_PRESET_MAX
      ? t('bp.full', { n: BOARD_PRESET_MAX })
      : t('bp.nameTaken');
    toast.show(msg, 'error');
  }
}
</script>

<template>
  <Card
    class="bp-card"
    :title="t('bp.title')"
    :subtitle="t('perf.presetsOwnSub', { n: boardPresets.presets.length, max: BOARD_PRESET_MAX })"
    data-testid="bp-card"
  >
    <div class="bp-list">
      <p v-if="!boardPresets.presets.length" class="hint" data-testid="bp-empty">{{ t('bp.empty') }}</p>
      <div v-for="p in boardPresets.presets" :key="p.id" class="bp-row" :data-bp-id="p.id" data-testid="bp-row">
        <div v-if="renamingId === p.id" class="bp-rename">
          <div class="bp-rename__line">
            <input
              ref="renameInput"
              :value="renameDraft"
              type="text"
              class="bp-input bp-rename__input"
              :aria-label="t('perf.presetName')"
              :aria-invalid="renameError ? 'true' : undefined"
              :aria-describedby="renameError ? renameErrId : undefined"
              autocomplete="off"
              spellcheck="false"
              data-testid="bp-rename-input"
              @input="onRenameInput"
              @compositionend="onRenameInput"
              @keydown="onRenameKey"
            >
            <Button variant="primary" size="sm" :disabled="!canSaveRename" data-testid="bp-rename-save" @click="confirmRename">
              {{ t('pf.save') }}
            </Button>
            <Button variant="ghost" size="sm" data-testid="bp-rename-cancel" @click="cancelRename">
              {{ t('pf.cancel') }}
            </Button>
          </div>
          <p v-if="renameError" :id="renameErrId" class="bp-err" role="alert" data-testid="bp-rename-err">{{ renameError }}</p>
        </div>

        <template v-else>
          <div class="bp-row__info">
            <span class="bp-row__name" :title="p.name" data-testid="bp-row-name">{{ p.name }}</span>
            <span class="bp-row__meta num" data-testid="bp-row-meta">{{ t('bp.meta', { n: p.keys.length, m: p.sets.length }) }}</span>
          </div>
          <div class="bp-row__actions">
            <Button
              variant="secondary"
              size="sm"
              :aria-label="t('bp.applyLabel', { name: p.name })"
              :disabled="applyDisabledFor(p)"
              :title="rowNoKeymap(p) ? t('pro.noKeymap') : undefined"
              :aria-describedby="rowNoKeymap(p) ? noKeymapId : undefined"
              data-testid="bp-apply"
              @click="onApply(p)"
            >
              {{ t('sw.applyBare') }}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              :icon="IconCopy"
              :aria-label="t('bp.copyCodeLabel', { name: p.name })"
              :disabled="isGeneric && ro"
              data-testid="bp-copy"
              @click="copyCode(p)"
            >
              {{ t('bp.copyCode') }}
            </Button>
            <IconButton
              :icon="IconPencil"
              size="sm"
              :label="t('bp.rename', { name: p.name })"
              :disabled="isGeneric && ro"
              data-testid="bp-rename"
              @click="startRename(p)"
            />
            <IconButton
              class="bp-del"
              :icon="IconX"
              size="sm"
              :label="t('perf.presetDelete', { name: p.name })"
              :disabled="isGeneric && ro"
              data-testid="bp-delete"
              @click="removePreset(p)"
            />
          </div>
        </template>
      </div>
    </div>

    <p v-if="anyNoKeymap" :id="noKeymapId" class="hint" data-testid="bp-nokeymap">{{ t('pro.noKeymap') }}</p>

    <div class="bp-foot">
      <div class="bp-foot__btns">
        <Button
          variant="secondary"
          size="sm"
          :disabled="(isGeneric && ro) || editableCount === 0 || !layer0Ready"
          :aria-describedby="editableCount === 0 ? noKeysId : anyNoKeymap ? noKeymapId : undefined"
          data-testid="bp-save-open"
          @click="openSave"
        >
          {{ t('bp.save') }}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          :disabled="isGeneric && ro"
          data-testid="bp-enter-open"
          @click="openEnter"
        >
          {{ t('bp.enter') }}
        </Button>
      </div>
      <p v-if="editableCount === 0" :id="noKeysId" class="hint">{{ t('perf.presetNoKeys') }}</p>
    </div>

    <Dialog v-model:open="saveOpen" :title="t('bp.saveTitle')" :width="400">
      <form class="bp-save" @submit.prevent="confirmSave">
        <label class="bp-save__label">
          {{ t('perf.presetName') }}
          <input
            v-model="saveName"
            class="bp-input"
            :maxlength="BOARD_PRESET_NAME_MAX"
            autocomplete="off"
            spellcheck="false"
            data-testid="bp-save-input"
          >
        </label>
        <p v-if="saveFull" :id="saveFullId" class="bp-err" role="alert" data-testid="bp-save-full">
          {{ t('bp.full', { n: BOARD_PRESET_MAX }) }}
        </p>
        <p v-else class="hint">{{ t('perf.presetNote') }}</p>
      </form>
      <template #footer>
        <Button variant="ghost" @click="saveOpen = false">{{ t('perf.presetCancel') }}</Button>
        <Button
          variant="primary"
          :disabled="!cleanSaveName || saveFull"
          :aria-describedby="saveFull ? saveFullId : undefined"
          data-testid="bp-save-confirm"
          @click="confirmSave"
        >
          {{ saveBtnLabel }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model:open="copyDialogOpen" :title="t('bp.copyCode')" :width="520">
      <p class="bp-copy__help">{{ t('info.copyHelp', { mod: zoomModifier(currentPlatform()) }) }}</p>
      <textarea
        ref="copyArea"
        class="bp-copy__text"
        readonly
        rows="4"
        spellcheck="false"
        :aria-label="t('bp.codeLabel')"
        :value="copyText"
        data-testid="bp-copy-fallback"
        @focus="copyArea?.select()"
      />
      <template #footer>
        <Button variant="secondary" @click="copyDialogOpen = false">{{ t('info.close') }}</Button>
      </template>
    </Dialog>

    <BoardPresetCodeDialog
      v-model:open="enterOpen"
      :ro="ro"
      :is-generic="isGeneric"
      :board-layout="boardLayout"
      :layer0-ready="layer0Ready"
      :decimals="decimals"
      :apply-busy="applyBusy"
      @apply="emit('apply', $event)"
    />
  </Card>
</template>

<style scoped>
.bp-list { display: flex; flex-direction: column; gap: var(--s-2); }
.bp-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2) var(--s-3);
  padding: 8px 10px 8px 12px;
  border-radius: var(--r-control);
  border: 1px solid var(--line-1);
  background: var(--bg-3);
}
.bp-row__info { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 140px; }
.bp-row__name { font-weight: 600; color: var(--fg-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bp-row__meta { font-size: var(--fs-label); color: var(--fg-3); }
.bp-row__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; flex: none; }
.bp-del { color: var(--fg-3); }
.bp-del:hover:not(:disabled) { color: var(--danger); }

.bp-rename { display: flex; flex-direction: column; gap: var(--s-1); width: 100%; }
.bp-rename__line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.bp-rename__input { flex: 1 1 140px; min-width: 0; }

.bp-foot { display: flex; flex-direction: column; align-items: flex-start; gap: var(--s-1); }
.bp-foot__btns { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.hint { margin: 0; font-size: var(--fs-caption); color: var(--fg-3); }
.bp-err { margin: 0; font-size: var(--fs-label); color: var(--danger); }

.bp-save { display: grid; gap: var(--s-3); }
.bp-save__label { display: grid; gap: var(--s-2); color: var(--fg-2); }
.bp-input {
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
}
.bp-input:focus { border-color: var(--acc-line); box-shadow: var(--focus-ring); outline: none; }

.bp-copy__help { margin: 0 0 var(--s-3); font-size: var(--fs-label); line-height: 18px; color: var(--fg-2); }
.bp-copy__text {
  display: block;
  width: 100%;
  padding: 10px 12px;
  resize: none;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--fs-label);
  line-height: 1.45;
  word-break: break-all;
}
.bp-copy__text:focus { border-color: var(--acc-line); box-shadow: var(--focus-ring); outline: none; }
.bp-copy__text::selection { background: color-mix(in srgb, var(--acc) 35%, transparent); color: var(--fg-1); }
</style>
