<script setup lang="ts">
// Popover body for user-saved key selection groups (QOL §6).
// Selecting is UI state only (sel.group); saving and deleting touch localStorage only, never the keyboard.
import { computed, nextTick, onMounted, ref, useId } from 'vue';
import { IconTrash } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import IconButton from '../ui/IconButton.vue';
import { OWN_GROUPS_MAX, OWN_GROUP_NAME_MAX, normalizeGroupName } from '../../data/ownGroups';
import { useOwnGroupsStore, type ResolvedOwnGroup } from '../../stores/ownGroups';
import { useSelectionStore, type GroupMode } from '../../stores/selection';
import { t } from '../../i18n/vi';

const emit = defineEmits<{ pick: [] }>();

const own = useOwnGroupsStore();
const sel = useSelectionStore();

const rootEl = ref<HTMLElement | null>(null);
const nameInput = ref<HTMLInputElement | null>(null);
const inputId = useId();
const name = ref('');

const cleanedName = computed(() => normalizeGroupName(name.value));
const replacing = computed(() => (cleanedName.value ? own.findByName(cleanedName.value) : null));
const canSave = computed(
  () => own.layoutKey !== null
    && sel.count > 0
    && cleanedName.value.length >= 1
    && cleanedName.value.length <= OWN_GROUP_NAME_MAX
    && (!own.full || replacing.value !== null),
);
const saveLabel = computed(() =>
  replacing.value
    ? t('sel.ownReplace', { name: replacing.value.name })
    : t('sel.ownSave', { n: sel.count }),
);

// Popover focuses the first input/button, which may be a disabled group row; fall back to the first enabled control.
onMounted(() => {
  void nextTick(() => {
    const root = rootEl.value;
    if (!root) return;
    const active = document.activeElement;
    if (active && root.contains(active) && !active.matches(':disabled')) return;
    root.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)')?.focus();
  });
});

function pickGroup(g: ResolvedOwnGroup, e: MouseEvent | KeyboardEvent): void {
  if (!g.ids.length) return;
  const mode: GroupMode = e.ctrlKey || e.metaKey || e.shiftKey ? 'add' : 'replace';
  sel.group(g.ids, mode);
  if (mode === 'replace') emit('pick');
}

async function removeGroup(index: number, groupName: string): Promise<void> {
  own.remove(groupName);
  await nextTick();
  const root = rootEl.value;
  if (!root) return;
  // Removing the row drops its delete button; keep focus inside the popover so Esc and Tab still work.
  const rows = [...root.querySelectorAll<HTMLElement>('.og__row')];
  const row = rows[Math.min(index, rows.length - 1)];
  const target = row?.querySelector<HTMLElement>('button:not(:disabled)') ?? nameInput.value ?? root.querySelector<HTMLElement>('button:not(:disabled)');
  target?.focus();
}

function onInputEnter(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) e.preventDefault();
}

function onSave(): void {
  if (!canSave.value) return;
  const saved = own.save(name.value, sel.ids);
  if (!saved) return;
  name.value = '';
  // Clearing the name disables the submit button; move focus to the input so it never falls onto <body>.
  nameInput.value?.focus();
}
</script>

<template>
  <!-- data-keep-focus: picking a group on Keymap must not pull focus out of the popover into KeyPicker's search -->
  <div ref="rootEl" class="og" data-keep-focus data-test="own-groups">
    <p v-if="!own.resolved.length" class="og__empty" data-test="own-groups-empty">{{ t('sel.ownEmpty') }}</p>
    <ul v-else class="og__list">
      <li v-for="(g, i) in own.resolved" :key="g.name" class="og__row">
        <button
          type="button"
          class="og__pick"
          :disabled="g.ids.length === 0"
          :title="g.ids.length ? `${g.name} (${t('sel.ownKeys', { n: g.ids.length })}) · ${t('sel.addHint')}` : g.name"
          data-test="own-group-pick"
          @click="pickGroup(g, $event)"
          @keydown.enter.prevent="pickGroup(g, $event)"
        >
          <span class="og__name">{{ g.name }}</span>
          <span class="og__count num">{{ t('sel.ownKeys', { n: g.ids.length }) }}</span>
        </button>
        <IconButton
          class="og__del"
          :icon="IconTrash"
          :label="t('sel.ownDelete', { name: g.name })"
          size="sm"
          data-test="own-group-del"
          @click="removeGroup(i, g.name)"
        />
      </li>
    </ul>

    <form class="og__form" @submit.prevent="onSave">
      <label :for="inputId" class="sr-only">{{ t('sel.ownName') }}</label>
      <input
        :id="inputId"
        ref="nameInput"
        v-model="name"
        type="text"
        class="og__input"
        :maxlength="OWN_GROUP_NAME_MAX"
        :placeholder="t('sel.ownName')"
        autocomplete="off"
        data-test="own-group-name"
        @keydown.enter="onInputEnter"
      />
      <p v-if="own.full && !replacing" class="og__full" role="status" data-test="own-groups-full">
        {{ t('sel.ownFull', { n: OWN_GROUPS_MAX }) }}
      </p>
      <Button type="submit" size="sm" variant="primary" block :disabled="!canSave" data-test="own-group-save">
        {{ saveLabel }}
      </Button>
    </form>
  </div>
</template>

<style scoped>
.og {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}
.og__empty {
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-3);
}
.og__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.og__row {
  display: flex;
  align-items: center;
  gap: 4px;
}
.og__pick {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  height: 30px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-control);
  background: transparent;
  color: var(--fg-1);
  font: inherit;
  font-size: var(--fs-label);
  text-align: left;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}
.og__pick:hover:not(:disabled) { background: var(--bg-3); }
.og__pick:disabled { opacity: 0.45; cursor: not-allowed; }
.og__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.og__count {
  flex: none;
  font-size: var(--fs-caption);
  color: var(--fg-3);
}
.og__del { color: var(--fg-3); }
.og__del:hover:not(:disabled) { color: var(--danger); }
.og__form {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding-top: var(--s-2);
  border-top: 1px solid var(--line-1);
}
.og__input {
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
  font: inherit;
  font-size: var(--fs-label);
}
.og__input::placeholder { color: var(--fg-4); }
.og__input:focus { outline: none; border-color: var(--acc); box-shadow: var(--focus-ring); }
.og__full {
  margin: 0;
  font-size: var(--fs-caption);
  line-height: 1.4;
  color: var(--fg-3);
}
</style>
