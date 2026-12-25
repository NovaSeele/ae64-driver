<script setup lang="ts">
// Macro — 16 slots (left) and the selected slot's editor (right): recorder, action table, playback mode and
// repeat count. Save writes meta + pages, commits group 6 and verifies the full sequence (stores/macro.ts).
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, useId, watch } from 'vue';
import type { ComponentPublicInstance } from 'vue';
import { onBeforeRouteLeave, useRouter } from 'vue-router';
import {
  IconAlertTriangle, IconChevronDown, IconCopy, IconEraser, IconKeyboard, IconPencil, IconPlayerRecordFilled, IconPlayerStopFilled, IconPlus, IconRefresh, IconRepeat,
} from '@tabler/icons-vue';
import PageLayout from '../components/shell/PageLayout.vue';
import Card from '../components/ui/Card.vue';
import Button from '../components/ui/Button.vue';
import IconButton from '../components/ui/IconButton.vue';
import NumberField from '../components/ui/NumberField.vue';
import Dialog from '../components/ui/Dialog.vue';
import ActionTable from '../components/macro/ActionTable.vue';
import { MacroRecorder } from '../components/macro/recorder';
import { useDeviceStore } from '../stores/device';
import { LAYER_NAMES, useKeymapStore } from '../stores/keymap';
import { useHistoryStore } from '../stores/history';
import {
  MACRO_CLICK_REPEAT_MAX, MACRO_DELAY_MAX, MACRO_DELAY_MIN, MACRO_MODES, balanceWarnings, isHoldMode, keyboardIdentity, useMacroStore, validateDraft,
} from '../stores/macro';
import { useMacroNamesStore } from '../stores/macroNames';
import { MACRO_NAME_MAX } from '../data/macroNames';
import { registerLeaveGate } from '../composables/leaveGate';
import type { MacroDraft, MacroMode } from '../stores/macro';
import { MACRO_ACTIONS_PER_PAGE, keycodeLabel } from '../protocol';
import type { MacroAction } from '../protocol';
import { useToast } from '../components/ui/toast';
import { t } from '../i18n/vi';
import type { MessageKey } from '../i18n/vi';

const device = useDeviceStore();
const macro = useMacroStore();
const macroNames = useMacroNamesStore();
const keymap = useKeymapStore();
const history = useHistoryStore();
const toast = useToast();
const router = useRouter();

function macroTitle(id: number): string {
  const name = macroNames.names[id];
  return name ? t('macro.titleNamed', { n: id, name }) : t('macro.slotName', { n: id });
}
function macroRef(id: number): string | number {
  const name = macroNames.names[id];
  return name ? `${id} · ${name}` : id;
}

const current = ref(0);
/** Unsaved drafts per slot (switching slots keeps them). */
const drafts = reactive(new Map<number, MacroDraft>());
const saving = ref(false);
const confirmClear = ref(false);
const confirmClearList = ref(false);
const isGeneric = computed(() => device.support === 'generic');
const readOnly = computed(() => !device.boardAllowed);

let offProfile: (() => void) | null = null;
onMounted(() => {
  if (isGeneric.value) return; // DESIGN MKB §9.2: notice only, no 07 xx or 02 0E read on generic
  void macro.load().then(restoreCarried, () => undefined);
  void keymap.load(); // "Đang gán" looks at every layer
  // The Fn layers are per profile: read the new one's (layer 0 comes with the switch itself).
  offProfile = device.onProfileChanged(() => void keymap.load(true));
});

const slot = computed(() => macro.slots.find((s) => s.id === current.value) ?? null);
function fromSlot(): MacroDraft {
  const s = slot.value!;
  return { mode: s.mode, repeatCount: isHoldMode(s.mode) ? 1 : s.repeatCount, actions: s.actions.map((a) => ({ ...a })) };
}
const draft = computed<MacroDraft | null>(() => (slot.value ? drafts.get(current.value) ?? fromSlot() : null));
function setDraft(patch: Partial<MacroDraft>) {
  // U-06: while a write runs the editor is read-only (its controls are off); this is the backstop.
  if (!draft.value || saving.value) return;
  drafts.set(current.value, { ...draft.value, ...patch });
}
function sameDraft(a: MacroDraft, b: MacroDraft): boolean {
  return a.mode === b.mode && (isHoldMode(a.mode) || a.repeatCount === b.repeatCount) && a.actions.length === b.actions.length
    && a.actions.every((x, i) => x.down === b.actions[i].down && x.delay === b.actions[i].delay && x.keycode === b.actions[i].keycode);
}
const dirtyIds = computed(() => new Set([...drafts].filter(([id, d]) => {
  const s = macro.slots.find((x) => x.id === id);
  return s && !sameDraft(d, { mode: s.mode, repeatCount: isHoldMode(s.mode) ? 1 : s.repeatCount, actions: s.actions });
}).map(([id]) => id)));
const dirty = computed(() => dirtyIds.value.has(current.value));
const anyDirty = computed(() => dirtyIds.value.size > 0);

// Drafts live only on this page. Ctrl+Z would write an older saved change to the keyboard instead: off while dirty.
let releaseHistory: (() => void) | null = null;
watch(anyDirty, (d) => {
  if (d && !releaseHistory) releaseHistory = history.suspend();
  else if (!d) { releaseHistory?.(); releaseHistory = null; }
});
const warnLeave = (e: BeforeUnloadEvent) => {
  if (!anyDirty.value) return;
  e.preventDefault();
  e.returnValue = '';
};
// Leaving with unsaved drafts asks first, in a Dialog (DESIGN L §3.3). The guard refuses the navigation and keeps its
// target; "Bỏ thay đổi" pushes it again and lets it pass. The drafts go with the page (unmount), never before the push.
/** Where a leave with unsaved drafts wanted to go; null = no question open. A second ask replaces it: the latest wins. */
const leaveTo = ref<string | null>(null);
const leaveOpen = computed({ get: () => leaveTo.value !== null, set: (v) => { if (!v) leaveTo.value = null; } });
/** "Bỏ thay đổi" was pressed: that one navigation passes. */
let leaving = false;
/** "Macro 0, Macro 2": every unsaved slot, lowest id first (dirtyIds is in edit order). */
const leaveNames = computed(() => [...dirtyIds.value].sort((a, b) => a - b).map(macroTitle).join(', '));
onBeforeRouteLeave((to) => {
  if (leaving) return true;
  // A write is in flight (Save, Clear, discarding a waiting slot): a failure before any packet puts the slot back to the
  // keyboard's copy, and only this page still holds the draft to save again. Also for a clean slot (§3.3 b).
  if (saving.value) { toast.show(t('macro.leaveSaving'), 'warn'); return false; }
  // The recorder swallows every key, Esc and Tab included: stop it (adding releases for held keys) before asking (§3.3 a).
  stopRecording();
  if (!anyDirty.value) return true;
  if (confirmClear.value || confirmClearList.value || copyOpen.value) return false; // another dialog is open: answer it first
  leaveTo.value = to.fullPath;
  leaveGo = null; // the latest ask wins
  return false;
});
async function leaveNow() {
  const go = leaveGo;
  if (go) {
    // Disconnect / Change keyboard / demo-model switch (U-06): the drafts are dropped here, then the action runs.
    leaveGo = null;
    leaveTo.value = null;
    drafts.clear();
    localUndo.value = null;
    go();
    return;
  }
  const to = leaveTo.value;
  if (to === null) return;
  leaving = true;
  leaveTo.value = null;
  try { await router.push(to); } finally { leaving = false; }
}
onMounted(() => window.addEventListener('beforeunload', warnLeave));

// U-06: Disconnect, Change keyboard and the demo-model switch unmount the page with no route change: they ask the same
// question through the leave gate. "Ở lại" (closing the dialog) keeps everything; "Bỏ thay đổi" drops the drafts and goes.
/** The action a gate question waits for; the dialog shows while it is set (leaveTo holds '' then). */
let leaveGo: (() => void) | null = null;
watch(leaveTo, (to) => { if (to === null) leaveGo = null; });
const offGate = registerLeaveGate((go) => {
  if (saving.value) { toast.show(t('macro.leaveSaving'), 'warn'); return true; }
  stopRecording();
  if (!anyDirty.value) return false;
  if (confirmClear.value || confirmClearList.value || copyOpen.value) return true; // another dialog is open: answer it first
  leaveTo.value = '';
  leaveGo = go;
  return true;
});

// U-06: a lost cable cannot be asked. The dirty drafts stay in the macro store with the keyboard and profile they
// belong to; the same keyboard and profile back in this browser page get them back here, still dirty, with a note.
/** The keyboard and profile the drafts were made on (read while connected: at unmount after a lost cable both are gone). */
let owner: { keyboard: string | null; profile: number } | null = null;
watch(() => [device.connected, device.info, device.activeProfile] as const, ([on]) => {
  if (on) owner = { keyboard: keyboardIdentity(device.info, device.demo), profile: device.activeProfile };
}, { immediate: true });
/** Slots whose draft came back from the last connection: the note shows on them while they stay dirty. */
const carriedIds = ref(new Set<number>());
function restoreCarried() {
  if (!device.connected) return;
  const c = macro.takeCarried(keyboardIdentity(device.info, device.demo), device.activeProfile);
  if (!c) return;
  const ids = new Set<number>();
  for (const [id, d] of c.drafts) {
    if (!macro.slots.some((s) => s.id === id)) continue;
    drafts.set(id, d);
    ids.add(id);
  }
  carriedIds.value = ids;
  if (ids.has(c.current)) current.value = c.current;
  else if (ids.size) current.value = Math.min(...ids);
}

// ----- slot list (tabs)
const slotRefs = ref<HTMLButtonElement[]>([]);
const slotsLocked = computed(() => recording.value || saving.value);
function onSlotKey(e: KeyboardEvent, i: number) {
  if (slotsLocked.value) return;
  const n = macro.slots.length;
  const to = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: n - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  const next = (to + n) % n;
  current.value = macro.slots[next].id;
  void nextTick(() => slotRefs.value[next]?.focus());
}

// ----- playback
const MODE_TEXT: Record<MacroMode, MessageKey> = {
  0: 'macro.mode0', 1: 'macro.mode1', 2: 'macro.mode2', 3: 'macro.mode3', 4: 'macro.mode4', 5: 'macro.mode5',
};
const clickModes = MACRO_MODES.filter((m) => !isHoldMode(m));
const holdModes = MACRO_MODES.filter((m) => isHoldMode(m));
function setMode(m: MacroMode) {
  setDraft({ mode: m });
}

// ----- derived info
const warn = computed(() => (draft.value ? balanceWarnings(draft.value.actions) : { early: [], stuck: [] }));
const warnRows = computed(() => new Set(warn.value.early));
const totalMs = computed(() => draft.value?.actions.reduce((s, a) => s + a.delay, 0) ?? 0);
const pages = computed(() => Math.ceil((draft.value?.actions.length ?? 0) / MACRO_ACTIONS_PER_PAGE));
const problem = computed(() => (draft.value ? validateDraft(draft.value, macro.limit) : null));
/** Keys holding this macro on any layer ("Main:Q", "Fn1:W"). */
const assignedKeys = computed(() => {
  const code = 0xf500 + current.value;
  const out: string[] = [];
  // Fn layers only while they are the active profile's (another profile's are never shown as this one's).
  const fn = keymap.loadedProfile === device.activeProfile ? keymap.values : null;
  LAYER_NAMES.forEach((layer, l) => {
    for (const k of device.keys) {
      if ((l === 0 ? device.layer0[k.id] : fn?.[l]?.[k.id]) === code) out.push(`${layer}:${k.name}`);
    }
  });
  return out;
});
const full = computed(() => (draft.value?.actions.length ?? 0) >= macro.limit);

// ----- recorder (keydown/keyup captured on the page, logic in components/macro/recorder.ts)
const recording = ref(false);
let rec: MacroRecorder | null = null;

function onRecordKey(e: KeyboardEvent) {
  if (!recording.value || !draft.value || !rec) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const r = rec.handle({ code: e.code, type: e.type as 'keydown' | 'keyup', repeat: e.repeat }, draft.value.actions.length, performance.now());
  if (r.action) {
    localUndo.value = null;
    setDraft({ actions: [...draft.value.actions, r.action] });
  }
  if (r.stop) {
    stopRecording();
    if (r.stop === 'limit') toast.show(t('macro.limitReached', { n: macro.limit }), 'warn');
  }
}
/** The keyup of a held key never arrives after Alt+Tab / Win: stop and release everything. */
function onBlur() {
  if (!recording.value) return;
  stopRecording();
  toast.show(t('macro.recStoppedBlur'), 'warn');
}
function onVisibility() {
  if (document.visibilityState === 'hidden') onBlur();
}
function startRecording() {
  if (recording.value || readOnly.value) return;
  renaming.value = false;
  rec = new MacroRecorder(macro.limit);
  recording.value = true;
  (document.activeElement as HTMLElement | null)?.blur();
  window.addEventListener('keydown', onRecordKey, true);
  window.addEventListener('keyup', onRecordKey, true);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);
}
/** Stop and append releases for keys still held, as the reference recorder does (room is always reserved). */
function stopRecording() {
  if (!recording.value) return;
  window.removeEventListener('keydown', onRecordKey, true);
  window.removeEventListener('keyup', onRecordKey, true);
  window.removeEventListener('blur', onBlur);
  document.removeEventListener('visibilitychange', onVisibility);
  recording.value = false;
  const d = draft.value;
  const extra = rec?.finish(performance.now()) ?? [];
  if (d && extra.length) setDraft({ actions: [...d.actions, ...extra] });
  rec = null;
}
onBeforeUnmount(() => {
  offProfile?.();
  offProfile = null;
  offGate();
  stopRecording();
  // The page goes because the keyboard went (not a route change, not an answered question): keep the drafts.
  if (!device.connected && owner?.keyboard && dirtyIds.value.size) {
    macro.carry({
      keyboard: owner.keyboard,
      profile: owner.profile,
      current: current.value,
      drafts: [...dirtyIds.value].map((id) => [id, drafts.get(id)!] as [number, MacroDraft]),
    });
  }
  releaseHistory?.();
  releaseHistory = null;
  window.removeEventListener('beforeunload', warnLeave);
});
watch(current, () => { stopRecording(); localUndo.value = null; renaming.value = false; });

// ----- inline rename (5a: browser-local only, 0 HID, mirrors ProfileCard's keyboard/blur behaviour)
const renaming = ref(false);
const nameDraft = ref('');
const nameInput = ref<HTMLInputElement | null>(null);
const pencilBtn = ref<ComponentPublicInstance | null>(null);

function truncateChars(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = s.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}
async function focusPencil() {
  await nextTick();
  (pencilBtn.value?.$el as HTMLElement | undefined)?.focus();
}
async function startRename() {
  if (recording.value || saving.value || !macroNames.canRename) return;
  nameDraft.value = macroNames.names[current.value] ?? '';
  renaming.value = true;
  await nextTick();
  nameInput.value?.focus();
  nameInput.value?.select();
}
function onNameInput(e: Event) {
  const el = e.target as HTMLInputElement;
  // Composing (IME): leave el.value alone so composition is not broken; cut at compositionend.
  if ((e as InputEvent).isComposing) {
    nameDraft.value = el.value;
    return;
  }
  const v = truncateChars(el.value, MACRO_NAME_MAX);
  nameDraft.value = v;
  if (v !== el.value) el.value = v;
}
function saveName() {
  if (!renaming.value) return;
  macroNames.rename(current.value, nameDraft.value);
  renaming.value = false;
  void focusPencil();
}
function cancelRename() {
  if (!renaming.value) return;
  renaming.value = false;
  void focusPencil();
}
/** Enter saves, Esc cancels without closing anything else; IME candidates ignored; blur does neither. */
function onNameKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    saveName();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    cancelRename();
  }
}
watch(() => macroNames.canRename, (ok) => { if (!ok) renaming.value = false; });
watch(saving, (on) => { if (on) renaming.value = false; });

// ----- copy to another slot (5b: deep copy into target draft, 0 HID)
const copyOpen = ref(false);
const copyTarget = ref<number | null>(null);
const copySelectId = useId();
const copyTargets = computed(() => macro.slots.filter((s) => s.id !== current.value));
const canCopy = computed(() => !saving.value && !recording.value && !readOnly.value && (draft.value?.actions.length ?? 0) > 0 && copyTargets.value.length > 0);
function slotHasContent(id: number): boolean {
  const s = macro.slots.find((x) => x.id === id);
  if (!s) return false;
  return s.actions.length > 0 || dirtyIds.value.has(id) || macro.waiting.has(id);
}
function copyOptionLabel(id: number): string {
  const s = macro.slots.find((x) => x.id === id);
  const count = drafts.get(id)?.actions.length ?? s?.actions.length ?? 0;
  const countText = count ? t('macro.actions', { n: count }) : t('macro.empty');
  const extra = dirtyIds.value.has(id) ? `, ${t('macro.tabDirty')}` : '';
  return `${macroTitle(id)} (${countText}${extra})`;
}
function openCopy() {
  if (!canCopy.value) return;
  const firstEmpty = copyTargets.value.find((s) => !slotHasContent(s.id));
  const curIdx = macro.slots.findIndex((s) => s.id === current.value);
  const nextSlot = macro.slots[(curIdx + 1) % macro.slots.length];
  copyTarget.value = firstEmpty ? firstEmpty.id : nextSlot.id;
  copyOpen.value = true;
}
function confirmCopy() {
  const src = draft.value;
  const targetId = copyTarget.value;
  copyOpen.value = false;
  if (!src || !src.actions.length || targetId === null || targetId === current.value || saving.value || recording.value || readOnly.value) return;
  const targetSlot = macro.slots.find((s) => s.id === targetId);
  if (!targetSlot) return;
  const copied: MacroDraft = {
    mode: src.mode,
    repeatCount: isHoldMode(src.mode) ? 1 : src.repeatCount,
    actions: src.actions.map((a) => ({ down: a.down, delay: a.delay, keycode: a.keycode })),
  };
  const targetStored: MacroDraft = {
    mode: targetSlot.mode,
    repeatCount: isHoldMode(targetSlot.mode) ? 1 : targetSlot.repeatCount,
    actions: targetSlot.actions,
  };
  const isSame = sameDraft(copied, targetStored);
  if (isSame) drafts.delete(targetId);
  else drafts.set(targetId, copied);
  if (carriedIds.value.has(targetId)) {
    const nextCarried = new Set(carriedIds.value);
    nextCarried.delete(targetId);
    carriedIds.value = nextCarried;
  }
  current.value = targetId;
  if (!isSame) toast.show(t('macro.copied', { n: macroRef(targetId) }), 'info');
}

// ----- list edits & bulk delay (5c): deleting rows or setting all delays can be undone once
const bulkDelay = ref(30);
const localUndo = ref<{ id: number; kind: 'remove' | 'edit'; actions: MacroAction[] } | null>(null);
function onActions(next: MacroAction[]) {
  const d = draft.value;
  if (!d) return;
  localUndo.value = next.length < d.actions.length ? { id: current.value, kind: 'remove', actions: d.actions } : null;
  setDraft({ actions: next });
}
function applyBulkDelay() {
  const d = draft.value;
  if (!d || d.actions.length < 2 || recording.value || readOnly.value || saving.value) return;
  const ms = Math.min(MACRO_DELAY_MAX, Math.max(MACRO_DELAY_MIN, Math.round(bulkDelay.value)));
  if (!Number.isFinite(ms) || d.actions.every((a) => a.delay === ms)) return;
  localUndo.value = { id: current.value, kind: 'edit', actions: d.actions.map((a) => ({ ...a })) };
  setDraft({ actions: d.actions.map((a) => ({ ...a, delay: ms })) });
}
function undoLocal() {
  if (localUndo.value?.id === current.value) setDraft({ actions: localUndo.value.actions });
  localUndo.value = null;
}
function clearList() {
  confirmClearList.value = false;
  onActions([]);
}

function addAction() {
  const d = draft.value;
  if (!d || full.value || readOnly.value) return;
  localUndo.value = null;
  const last = d.actions.at(-1);
  setDraft({ actions: [...d.actions, last ? { keycode: last.keycode, down: !last.down, delay: 30 } : { keycode: 4, down: true, delay: MACRO_DELAY_MIN }] });
}

// ----- device writes
async function save() {
  const d = draft.value;
  if (!d || problem.value || readOnly.value) return;
  stopRecording();
  const id = current.value; // slots are locked while saving, but never trust current after an await
  saving.value = true;
  try {
    await macro.save(id, d);
    // the draft goes only if it is still what was sent (the editor is read-only while saving; this is the backstop)
    const now = drafts.get(id);
    if (now && sameDraft(now, d)) drafts.delete(id);
    localUndo.value = null;
    toast.show(t('macro.saved', { n: macroRef(id) }), 'success');
  } catch (err) {
    toast.show(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    saving.value = false;
  }
}
async function clearData() {
  confirmClear.value = false;
  if (readOnly.value) return;
  stopRecording();
  const id = current.value;
  saving.value = true;
  try {
    await macro.clearData(id);
    drafts.delete(id);
    localUndo.value = null;
    toast.show(t('macro.cleared', { n: macroRef(id) }), 'success');
  } catch (err) {
    toast.show(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    saving.value = false;
  }
}
async function discard() {
  stopRecording();
  const id = current.value;
  drafts.delete(id);
  localUndo.value = null;
  if (!macro.waiting.has(id)) return;
  saving.value = true;
  try {
    await macro.discardWaiting(id);
  } catch (err) {
    toast.show(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <PageLayout :title="t('page.macro')">
    <template v-if="isGeneric">
      <Card data-testid="macro-unsupported">
        <p class="none">{{ t('mkb.page.macroUnsupported') }}</p>
      </Card>
    </template>

    <Card v-else-if="macro.loadError" :title="t('macro.loadFailed')" :subtitle="macro.loadError">
      <div><Button :icon="IconRefresh" @click="macro.load(true)">{{ t('macro.reload') }}</Button></div>
    </Card>

    <div v-else-if="macro.loading" class="cols" aria-busy="true">
      <div class="skel-card">
        <p class="muted num">{{ t('macro.loading', { n: macro.loadedCount, total: macro.slotCount }) }}</p>
        <div v-for="i in 6" :key="i" class="skeleton" style="height: 44px" />
      </div>
      <div class="skel-card">
        <div class="skeleton" style="width: 40%; height: 14px" />
        <div class="skeleton" style="height: 240px" />
      </div>
    </div>

    <div v-else-if="draft && slot" class="cols">
      <!-- slot list -->
      <Card :title="t('macro.slots')" :subtitle="t('macro.capacity', { n: macro.limit })">
        <div class="slots" role="tablist" aria-orientation="vertical" :aria-label="t('macro.slots')">
          <button
            v-for="(s, i) in macro.slots"
            :id="`macro-tab-${s.id}`"
            :key="s.id"
            ref="slotRefs"
            type="button"
            role="tab"
            class="slot"
            aria-controls="macro-panel"
            :aria-selected="s.id === current"
            :tabindex="s.id === current ? 0 : -1"
            :class="{ 'slot--used': s.actions.length > 0, 'slot--named': !!macroNames.names[s.id] }"
            :title="macroNames.names[s.id] || undefined"
            :disabled="slotsLocked"
            @click="current = s.id"
            @keydown="onSlotKey($event, i)"
          >
            <span class="slot__id num">M{{ s.id }}</span>
            <span v-if="macroNames.names[s.id]" class="slot__name" :title="macroNames.names[s.id]">{{ macroNames.names[s.id] }}</span>
            <span class="slot__count">{{ s.actions.length ? t('macro.actions', { n: s.actions.length }) : t('macro.empty') }}</span>
            <template v-if="dirtyIds.has(s.id)">
              <span class="slot__dirty" aria-hidden="true" :title="t('macro.dirty')" />
              <span class="sr-only">({{ t('macro.tabDirty') }})</span>
            </template>
            <span v-else-if="macro.waiting.has(s.id)" class="slot__dirty" :title="t('macro.waiting')" />
          </button>
        </div>
      </Card>

      <div id="macro-panel" class="main" role="tabpanel" :aria-labelledby="`macro-tab-${current}`">
        <p v-if="readOnly" class="warn-note" role="note">{{ t('macro.readOnly') }}</p>
        <!-- header -->
        <div class="head wall-plate">
          <div class="head__info">
            <div v-if="renaming" class="head__rename">
              <span class="head__slot">{{ t('macro.slotName', { n: current }) }}</span>
              <input
                ref="nameInput"
                :value="nameDraft"
                type="text"
                class="head__input"
                :aria-label="t('macro.nameLabel')"
                autocomplete="off"
                spellcheck="false"
                @input="onNameInput"
                @compositionend="onNameInput"
                @keydown="onNameKey"
              >
              <Button variant="primary" size="sm" @click="saveName">{{ t('pf.save') }}</Button>
              <Button variant="ghost" size="sm" @click="cancelRename">{{ t('pf.cancel') }}</Button>
            </div>
            <div v-else class="head__row">
              <h2 class="head__title" :title="macroTitle(current)">{{ macroTitle(current) }}</h2>
              <IconButton
                v-if="macroNames.canRename"
                ref="pencilBtn"
                :icon="IconPencil"
                size="sm"
                :label="t('macro.rename', { n: current })"
                :disabled="recording || saving"
                @click="startRename"
              />
              <span v-if="dirty" class="badge">{{ t('macro.dirty') }}</span>
              <span v-else-if="macro.waiting.has(current)" class="badge">{{ t('macro.waiting') }}</span>
            </div>
            <p v-if="macro.waiting.has(current)" class="head__hint" role="status">{{ t('macro.waitingHint', { n: macroRef(current) }) }}</p>
            <p v-if="dirty && carriedIds.has(current)" class="head__hint" role="status" data-test="macro-carried">{{ t('macro.carried') }}</p>
            <p class="head__hint">
              <IconKeyboard :size="14" stroke-width="1.6" aria-hidden="true" />
              <span v-if="assignedKeys.length">{{ t('macro.assignedTo', { keys: assignedKeys.join(', ') }) }} · </span>
              {{ t('macro.assignHint', { n: current }) }}
              <button type="button" class="link" @click="router.push('/keymap')">{{ t('macro.openKeymap') }}</button>
            </p>
          </div>
          <div class="head__acts">
            <Button variant="ghost" :icon="IconCopy" :disabled="!canCopy" @click="openCopy">{{ t('macro.copyTo') }}</Button>
            <Button variant="ghost" :icon="IconEraser" :disabled="saving || recording || readOnly || !slot.actions.length" @click="confirmClear = true">{{ t('macro.clearData') }}</Button>
            <Button variant="secondary" :disabled="(!dirty && !macro.waiting.has(current)) || saving" @click="discard">{{ t('macro.discard') }}</Button>
            <Button variant="primary" :loading="saving" :disabled="!dirty || !!problem || saving || recording || readOnly" @click="save">{{ t('macro.save') }}</Button>
          </div>
        </div>

        <!-- sequence -->
        <Card class="seqcard" :title="t('macro.editor')" :subtitle="recording ? undefined : t('macro.recordHint')">
          <template #actions>
            <Button v-if="!recording" variant="secondary" size="sm" :icon="IconPlayerRecordFilled" class="rec" :disabled="full || readOnly || saving" @click="startRecording">{{ t('macro.record') }}</Button>
            <Button v-else variant="danger" size="sm" :icon="IconPlayerStopFilled" @click="stopRecording">{{ t('macro.stop') }}</Button>
            <Button variant="ghost" size="sm" :icon="IconPlus" :disabled="recording || full || readOnly || saving" @click="addAction">{{ t('macro.add') }}</Button>
            <Button variant="ghost" size="sm" :disabled="recording || readOnly || saving || !draft.actions.length" @click="confirmClearList = true">{{ t('macro.clearList') }}</Button>
          </template>

          <div v-if="recording" class="recbar" role="status">
            <span class="recbar__dot" />
            <span>{{ t('macro.recording') }} {{ t('macro.recordStop') }}</span>
            <span class="recbar__n num">{{ draft.actions.length }}</span>
          </div>

          <div v-if="draft.actions.length >= 2" class="delaybar">
            <span class="delaybar__label">{{ t('macro.delayAll') }}</span>
            <NumberField
              :model-value="bulkDelay"
              :min="MACRO_DELAY_MIN"
              :max="MACRO_DELAY_MAX"
              :step="10"
              :fine-step="1"
              :decimals="0"
              unit="ms"
              :label="t('macro.delayAll')"
              :disabled="recording || readOnly || saving"
              @update:model-value="bulkDelay = Math.round($event)"
            />
            <Button
              variant="secondary"
              size="sm"
              :disabled="recording || readOnly || saving"
              @click="applyBulkDelay"
            >{{ t('macro.delayApply') }}</Button>
          </div>

          <ActionTable
            v-if="draft.actions.length"
            :actions="draft.actions"
            :disabled="recording || readOnly || saving"
            :can-insert="!full"
            :warnings="warnRows"
            @update="onActions"
          />
          <p v-else class="none">{{ t('macro.noActions') }}</p>

          <footer class="seqfoot">
            <span class="num muted">{{ t('macro.total', { n: draft.actions.length, max: macro.limit, pages, ms: totalMs }) }}</span>
            <span v-if="warn.early.length" class="warn"><IconAlertTriangle :size="14" />{{ t('macro.warnRelease', { i: warn.early[0] + 1 }) }}</span>
            <span v-else-if="warn.stuck.length" class="warn"><IconAlertTriangle :size="14" />{{ t('macro.warnStuck', { keys: warn.stuck.map((c) => keycodeLabel(c).label).join(', ') }) }}</span>
            <span v-if="problem && draft.actions.length" class="err">{{ problem }}</span>
            <button v-if="localUndo?.id === current && !recording && !readOnly && !saving" type="button" class="link" @click="undoLocal">{{ t(localUndo.kind === 'remove' ? 'macro.undoRemove' : 'macro.undoEdit') }}</button>
          </footer>
        </Card>

        <!-- playback -->
        <Card :title="t('macro.playback')">
          <div class="modes">
            <div v-for="grp in [{ id: 'click', list: clickModes }, { id: 'hold', list: holdModes }]" :key="grp.id" class="modes__grp">
              <span class="micro muted">{{ grp.id === 'click' ? t('macro.click') : t('macro.hold') }}</span>
              <div class="modes__list" role="radiogroup" :aria-label="grp.id === 'click' ? t('macro.groupClick') : t('macro.groupHold')">
                <button v-for="m in grp.list" :key="m" type="button" role="radio" class="mode" :aria-checked="draft.mode === m" :disabled="readOnly || saving" @click="setMode(m)">
                  <span class="mode__radio" />
                  {{ t(MODE_TEXT[m]) }}
                </button>
              </div>
            </div>
          </div>
          <div class="repeat">
            <span class="repeat__label"><IconRepeat :size="16" stroke-width="1.6" />{{ t('macro.repeat') }}</span>
            <span v-if="isHoldMode(draft.mode)" class="muted">{{ t('macro.repeatHold') }}</span>
            <NumberField
              v-else
              :model-value="Math.min(MACRO_CLICK_REPEAT_MAX, Math.max(1, draft.repeatCount))"
              :min="1"
              :max="MACRO_CLICK_REPEAT_MAX"
              :step="1"
              :decimals="0"
              unit="×"
              :label="t('macro.repeat')"
              :disabled="readOnly || saving"
              @update:model-value="setDraft({ repeatCount: Math.round($event) })"
            />
          </div>
        </Card>
      </div>
    </div>

    <Dialog v-model:open="confirmClearList" :title="t('macro.clearList')">
      <p>{{ t('macro.clearListConfirm', { n: draft?.actions.length ?? 0 }) }}</p>
      <template #footer>
        <Button variant="secondary" @click="confirmClearList = false">{{ t('advanced.cancel') }}</Button>
        <Button variant="danger" @click="clearList">{{ t('macro.clearList') }}</Button>
      </template>
    </Dialog>

    <Dialog v-model:open="copyOpen" :title="t('macro.copyTitle', { n: macroRef(current) })">
      <div class="copy">
        <label :for="copySelectId" class="copy__label">{{ t('macro.copyTarget') }}</label>
        <div class="copy__select-wrap">
          <select :id="copySelectId" v-model.number="copyTarget" class="copy__select">
            <option v-for="s in copyTargets" :key="s.id" :value="s.id">{{ copyOptionLabel(s.id) }}</option>
          </select>
          <IconChevronDown class="copy__chev" :size="16" aria-hidden="true" />
        </div>
        <p v-if="copyTarget !== null && slotHasContent(copyTarget)" class="copy__warn" role="status">
          <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('macro.copyReplaces', { n: macroRef(copyTarget) }) }}
        </p>
      </div>
      <template #footer>
        <Button variant="secondary" @click="copyOpen = false">{{ t('advanced.cancel') }}</Button>
        <Button variant="primary" :disabled="copyTarget === null" @click="confirmCopy">{{ t('macro.copyConfirm') }}</Button>
      </template>
    </Dialog>

    <Dialog v-model:open="confirmClear" :title="t('macro.clearData')">
      <p>{{ t('macro.clearConfirm', { n: macroRef(current) }) }}</p>
      <template #footer>
        <Button variant="secondary" @click="confirmClear = false">{{ t('advanced.cancel') }}</Button>
        <Button variant="danger" :icon="IconEraser" @click="clearData">{{ t('macro.clearData') }}</Button>
      </template>
    </Dialog>

    <Dialog v-model:open="leaveOpen" describe :title="t('macro.leaveTitle')">
      <p>{{ t('macro.leaveBody', { names: leaveNames }) }}</p>
      <template #footer>
        <Button variant="secondary" @click="leaveOpen = false">{{ t('macro.leaveKeep') }}</Button>
        <Button variant="danger" @click="leaveNow">{{ t('macro.discard') }}</Button>
      </template>
    </Dialog>
  </PageLayout>
</template>

<style scoped>
.cols { display: grid; grid-template-columns: 260px 1fr; gap: var(--s-4); }
.cols > * { min-width: 0; }
@media (max-width: 1000px) {
  .cols { grid-template-columns: 1fr; }
  /* One column: no growers, the table keeps its natural height (capped at 460 px, long macros scroll inside). */
  .main > .seqcard { flex: none; }
  .main :deep(.at) { flex: none; min-height: 0; }
}
.skel-card {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-5);
  background: var(--panel);
  border: 1px solid var(--line-1);
  border-radius: var(--r-card);
}
.muted { color: var(--fg-3); }

.slots { flex: 1 1 auto; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.slot {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--s-2);
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  min-height: 38px;
  max-height: 56px;
  padding: 0 12px;
  border-radius: var(--r-control);
  border: 1px solid transparent;
  background: transparent;
  text-align: left;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease);
}
.slot:hover:not(:disabled) { background: var(--bg-3); }
.slot[aria-selected='true'] { background: var(--acc-soft); border-color: var(--acc-line); }
.slot__id { width: 32px; flex: none; font-weight: 600; color: var(--fg-3); }
.slot--used .slot__id { color: var(--fg-1); }
.slot[aria-selected='true'] .slot__id { color: var(--acc); }
.slot__name {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: var(--fs-label);
  font-weight: 500;
  color: var(--fg-1);
}
.slot__count { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: var(--fs-label); color: var(--fg-3); }
.slot--named .slot__count { flex: none; font-size: var(--fs-caption); }
.slot--used .slot__count { color: var(--fg-2); }
.warn-note { margin: 0; padding: 10px 12px; border-radius: var(--r-control); background: var(--warn-soft); color: var(--warn); font-size: var(--fs-label); }
.slot__dirty { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); }

.main { display: flex; flex-direction: column; gap: var(--s-4); min-width: 0; }
/* The Action sequence card is the right column's grower: its table (or the empty note) takes the spare height. */
.main > .seqcard { flex: 1 1 auto; }
.head { display: flex; align-items: flex-end; justify-content: space-between; gap: var(--s-4); flex-wrap: wrap; min-width: 0; }
/* 420 px keeps a full name readable: with less room the buttons take their own row */
.head__info { flex: 1 1 420px; min-width: 0; max-width: 100%; }
.head__row { display: flex; align-items: center; gap: var(--s-2); min-width: 0; max-width: 100%; }
.head__title {
  margin: 0;
  min-width: 0;
  font-size: var(--fs-hero);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.head__rename { display: flex; align-items: center; gap: var(--s-2); flex-wrap: wrap; min-width: 0; }
.head__slot { font-size: var(--fs-hero); font-weight: 600; white-space: nowrap; }
.head__input {
  flex: 1 1 160px;
  max-width: 240px;
  min-width: 0;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
  font: inherit;
  font-size: var(--fs-body);
}
.head__input:focus { border-color: var(--acc-line); box-shadow: var(--focus-ring); outline: none; }
.badge { flex: none; white-space: nowrap; font-size: var(--fs-caption); font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--warn-soft); color: var(--warn); }
.head__hint { display: flex; align-items: center; gap: 6px; margin: 4px 0 0; color: var(--fg-3); font-size: var(--fs-label); flex-wrap: wrap; }
.link { border: 0; background: none; padding: 0; color: var(--acc); font-size: var(--fs-label); cursor: pointer; }
.link:hover { text-decoration: underline; }
.head__acts { display: flex; gap: var(--s-2); flex-wrap: wrap; margin-left: auto; }

.delaybar { display: flex; align-items: center; gap: var(--s-2); flex-wrap: wrap; }
.delaybar__label { font-size: var(--fs-label); color: var(--fg-2); }
.delaybar :deep(.nf) { width: 130px; }

.copy { display: flex; flex-direction: column; gap: var(--s-2); }
.copy__label { font-size: var(--fs-label); font-weight: 600; color: var(--fg-1); }
.copy__select-wrap { position: relative; }
.copy__select {
  box-sizing: border-box;
  width: 100%;
  height: 34px;
  padding: 0 32px 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
  font: inherit;
  font-size: var(--fs-body);
  appearance: none;
  text-overflow: ellipsis;
  color-scheme: inherit;
}
.copy__select:focus-visible { outline: none; border-color: var(--acc); box-shadow: var(--focus-ring); }
.copy__chev { position: absolute; right: 9px; top: 50%; transform: translateY(-50%); color: var(--fg-3); pointer-events: none; }
.copy__warn { display: flex; align-items: flex-start; gap: 6px; margin: var(--s-1) 0 0; font-size: var(--fs-label); color: var(--warn); }
.copy__warn svg { flex: none; margin-top: 2px; }

.rec :deep(svg) { color: var(--danger); }
.recbar {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  margin-bottom: var(--s-3);
  padding: 10px 12px;
  border-radius: var(--r-control);
  background: var(--danger-soft);
  color: var(--fg-1);
}
.recbar__dot { width: 9px; height: 9px; border-radius: 50%; background: var(--danger); animation: pulse 1.1s ease-in-out infinite; }
.recbar__key { padding: 1px 6px; border-radius: 4px; border: 1px solid var(--line-3); background: var(--bg-3); font-family: inherit; font-size: var(--fs-label); }
.recbar__n { margin-left: auto; font-weight: 600; color: var(--danger); }
@keyframes pulse { 50% { opacity: 0.3; } }
.none { flex: 1 1 auto; display: grid; place-items: center; margin: 0; padding: var(--s-6) 0; text-align: center; color: var(--fg-3); }
.seqfoot { display: flex; align-items: center; gap: var(--s-4); flex-wrap: wrap; margin-top: auto; padding-top: var(--s-3); border-top: 1px solid var(--line-1); font-size: var(--fs-label); }
.warn { display: inline-flex; align-items: center; gap: 4px; color: var(--warn); }
.err { color: var(--danger); }

.modes { display: grid; grid-template-columns: 1fr 1fr; gap: var(--s-4); }
@media (max-width: 1200px) { .modes { grid-template-columns: 1fr; } }
/* Tied to the .modes breakpoint above (change both together): in two columns with the playback groups stacked,
   Kiểu phát is ~120 px taller, so a 460 px table would push the right column past what the 16 slots can stretch
   to (56 px cap) and open a blank band above the note. Cap the table at ~7 rows there; 460 elsewhere. */
@media (min-width: 1001px) and (max-width: 1200px) { .main :deep(.at__body) { max-height: 320px; } }
.modes__grp { display: flex; flex-direction: column; gap: var(--s-2); }
.modes__list { display: flex; flex-direction: column; gap: 4px; }
.mode {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: 9px 12px;
  border-radius: var(--r-control);
  border: 1px solid var(--line-1);
  background: var(--bg-3);
  text-align: left;
  color: var(--fg-2);
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}
.mode:hover { border-color: var(--line-3); color: var(--fg-1); }
.mode[aria-checked='true'] { background: var(--acc-soft); border-color: var(--acc-line); color: var(--fg-1); }
.mode__radio { width: 14px; height: 14px; flex: none; border-radius: 50%; border: 1.5px solid var(--fg-3); transition: border-color var(--t-fast) var(--ease), border-width var(--t-fast) var(--ease), background-color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease); }
.mode[aria-checked='true'] .mode__radio { border: 4px solid var(--acc); }
.repeat { display: flex; align-items: center; justify-content: space-between; gap: var(--s-4); margin-top: var(--s-4); padding-top: var(--s-4); border-top: 1px solid var(--line-1); min-height: 36px; }
.repeat__label { display: inline-flex; align-items: center; gap: var(--s-2); color: var(--fg-2); }
.repeat :deep(.nf) { width: 140px; }
</style>
