<script setup lang="ts">
// Keymap page: layer tabs Main/Fn1/Fn2/Fn3, RAKKA-style layout, KeyPicker, Fn release guard rule.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { IconAlertTriangle, IconInfoCircle, IconRefresh, IconRotateDot } from '@tabler/icons-vue';
import PageLayout from '../components/shell/PageLayout.vue';
import MkbwPageLine from '../components/shell/MkbwPageLine.vue';
import type { LegendItem } from '../components/keyboard/SelectionBar.vue';
import KeyboardView from '../components/keyboard/KeyboardView.vue';
import KeyPicker from '../components/ui/KeyPicker.vue';
import Segmented from '../components/ui/Segmented.vue';
import Button from '../components/ui/Button.vue';
import Card from '../components/ui/Card.vue';
import Dialog from '../components/ui/Dialog.vue';
import { useToast } from '../components/ui/toast';
import { useDeviceStore } from '../stores/device';
import { isMkbwUiShown } from '../lib/mkbwUi';
import { useSelectionStore } from '../stores/selection';
import { useMacroNamesStore } from '../stores/macroNames';
import { BULK_CONFIRM_KEYS, LAYER_NAMES, isFnSwitch, needsAssignConfirm, useKeymapStore } from '../stores/keymap';
import type { DefaultDiff, FactoryKey, KeycodePlan, LayerIndex } from '../stores/keymap';
import { LAYER_COUNT, keycodeLabel } from '../protocol';
import { t } from '../i18n/vi';

const device = useDeviceStore();
const sel = useSelectionStore();
const keymap = useKeymapStore();
const macroNames = useMacroNamesStore();
const toast = useToast();

// Restore-default: the layer and diff are captured at click time and used for dialog and write alike.
const confirmRestoreOpen = ref(false);
const restoreLayer = ref<LayerIndex>(0);
const restoreDiff = ref<DefaultDiff | null>(null);
const restoreForSelected = ref(false);
let restoreFromBtn = false;
const defaultBtn = ref<{ $el?: HTMLElement } | null>(null);
const pickerRef = ref<InstanceType<typeof KeyPicker> | null>(null);

// Assignment that needs confirmation (more than 8 keys, or overwrites factory keys).
const confirmAssignOpen = ref(false);
const pending = ref<{ ids: number[]; code: number; changed: number; factory: FactoryKey[]; epoch: number } | null>(null);

let offProfile: (() => void) | null = null;
let defaultsTimer: ReturnType<typeof setTimeout> | null = null;
function cancelDefaultsSchedule(): void {
  if (defaultsTimer !== null) {
    clearTimeout(defaultsTimer);
    defaultsTimer = null;
  }
}
onMounted(() => {
  void keymap.load();
  offProfile = device.onProfileChanged(() => void keymap.load(true));
});
onBeforeUnmount(() => {
  offProfile?.();
  cancelDefaultsSchedule();
  keymap.stopDefaults();
});

const isGeneric = computed(() => device.support === 'generic');
const showMkbw = computed(() => isMkbwUiShown(device));
const readOnly = computed(() => !device.canWrite('keymap'));
const ready = computed(() => !keymap.loading && !keymap.loadError && keymap.loadedProfile === device.activeProfile);

// Read factory defaults in the background one frame after the keymap is shown (and again after a mode/bank change).
watch(() => [ready.value, keymap.epoch] as const, ([isReady]) => {
  cancelDefaultsSchedule();
  if (!isReady || device.support === 'generic') return;
  defaultsTimer = setTimeout(() => {
    defaultsTimer = null;
    if (ready.value) void keymap.loadDefaults();
  }, 16);
}, { immediate: true, flush: 'post' });

const blockedCellReasons = computed<string[]>(() => {
  if (!showMkbw.value || !sel.ids.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of sel.ids) {
    const r = keymap.cellReadOnlyReason(keymap.activeLayer, id);
    if (r && !seen.has(r)) {
      seen.add(r);
      out.push(r);
    }
  }
  return out;
});
const allSelectedBlocked = computed(() =>
  showMkbw.value && sel.ids.length > 0 && sel.ids.every((id) => keymap.isCellReadOnly(keymap.activeLayer, id)),
);
const transparentReason = computed(() => (showMkbw.value ? keymap.keycodeReason(0x0001) : null));
const transparentDisabled = computed(() =>
  readOnly.value || allSelectedBlocked.value || (showMkbw.value && !keymap.isKeycodeAllowed(0x0001)),
);
const genericCodeReason = computed<((code: number) => string | null) | undefined>(() =>
  showMkbw.value ? (c: number) => keymap.keycodeReason(c) : undefined,
);

function closeDialogs() {
  confirmRestoreOpen.value = false;
  confirmAssignOpen.value = false;
  pending.value = null;
  restoreDiff.value = null;
  restoreFromBtn = false;
}

watch(readOnly, (ro) => {
  if (ro) closeDialogs();
});
// Close stale plan/default dialogs immediately when the keymap bank is forgotten or the profile changes.
watch(() => [keymap.epoch, device.activeProfile] as const, () => {
  closeDialogs();
  fnRefused.value = null;
}, { flush: 'sync' });

const LAYER_LABEL = ['keymap.layerMain', 'keymap.layerFn1', 'keymap.layerFn2', 'keymap.layerFn3'] as const;

/** Key ids on `layer` whose current code differs from a known factory default. */
function changedIdsOn(layer: LayerIndex): Set<number> {
  const out = new Set<number>();
  if (!ready.value) return out;
  const cur = keymap.values[layer];
  const defs = keymap.defaults[layer];
  if (!cur || !defs) return out;
  for (const k of device.keys) {
    const def = defs[k.id];
    const val = cur[k.id];
    if (def !== undefined && val !== undefined && val !== def) out.add(k.id);
  }
  return out;
}
const changedIds = computed<ReadonlySet<number>>(() => changedIdsOn(keymap.activeLayer));

/** Selection bar "Keycap: …" (DESIGN B §3.4): the function on the layer shown; ▽, — and ● only while some key has them. */
function legendFor(layer: LayerIndex): LegendItem[] | undefined {
  if (!ready.value) return undefined;
  const codes = keymap.values[layer] ?? [];
  const items: LegendItem[] = [{ text: t('keymap.shows', { layer: t(LAYER_LABEL[layer]) }) }];
  if (device.keys.some((k) => codes[k.id] === 0x0001)) items.push({ glyph: '▽', text: t('keymap.showsTrans') });
  if (device.keys.some((k) => codes[k.id] === 0x0000)) items.push({ glyph: '—', text: t('keymap.showsNone') });
  if (changedIdsOn(layer).size > 0) items.push({ glyph: '●', tone: 'var(--acc)', text: t('keymap.showsChanged') });
  return items;
}
const shows = computed(() => legendFor(keymap.activeLayer));
/** Widest possible legends (with ▽, — and ●): 3 alternates + active `shows` = 4 ghosts, always covering Main and Fn layers. */
const showsAlt = computed<LegendItem[][]>(() => {
  if (!ready.value) return [];
  const full = (layer: LayerIndex): LegendItem[] => [
    { text: t('keymap.shows', { layer: t(LAYER_LABEL[layer]) }) },
    { glyph: '▽', text: t('keymap.showsTrans') },
    { glyph: '—', text: t('keymap.showsNone') },
    { glyph: '●', tone: 'var(--acc)', text: t('keymap.showsChanged') },
  ];
  const layers: LayerIndex[] = keymap.activeLayer === 0
    ? [0, 1, 2]
    : ([0, 1, 2, 3] as LayerIndex[]).filter((l) => l !== keymap.activeLayer);
  return layers.map(full);
});
const totalRows = computed(() => LAYER_COUNT * device.rows.length);

const layerOptions = computed(() =>
  LAYER_NAMES.map((name, i) => ({
    value: i as LayerIndex,
    label: name,
    title: t('keymap.layerTab', { name }),
  })),
);

/** Single keycode when all selected keys have the same code; null if mixed or empty. */
const selectedCurrentCode = computed<number | null>(() => {
  if (!sel.ids.length) return null;
  const currentL = keymap.activeLayer;
  const codes = sel.ids.map((id) => keymap.values[currentL]?.[id]);
  const first = codes[0];
  if (first === undefined) return null;
  return codes.every((c) => c === first) ? first : null;
});

function codeText(code: number): string {
  return code === 0 ? '—' : code === 1 ? '▽' : keycodeLabel(code).label;
}

const editingLabel = computed(() => {
  const keys = sel.ids.length === 1 ? (device.keys[sel.ids[0]]?.name ?? '') : t('keymap.keysCount', { n: sel.ids.length });
  return t('keymap.editing', { layer: LAYER_NAMES[keymap.activeLayer], keys });
});
const stickyLead = computed(() => (sel.count ? editingLabel.value : `${LAYER_NAMES[keymap.activeLayer]} · ${t('sel.none')}`));
const currentText = computed(() =>
  t('keymap.currentValue', {
    value: selectedCurrentCode.value === null ? t('keymap.mixed') : codeText(selectedCurrentCode.value),
  }),
);

const isFnSelected = computed(() => {
  if (!sel.ids.length) return false;
  const currentL = keymap.activeLayer;
  return sel.ids.some((id) => isFnSwitch(keymap.values[currentL]?.[id] ?? 0));
});

function factoryName(k: FactoryKey): string {
  return t('keymap.factoryItem', {
    layer: LAYER_NAMES[k.layer],
    key: device.keys[k.id]?.name ?? String(k.id),
    code: keycodeLabel(k.code).label,
  });
}
const factoryList = computed(() => keymap.factoryKeys.map(factoryName));
/** A selected key holds a factory keycode on the layer shown: assigning to it would lose that function. */
const factorySelected = computed(() => {
  if (!sel.ids.length) return false;
  const ids = new Set(sel.ids);
  return keymap.factoryKeys.some((k) => k.layer === keymap.activeLayer && ids.has(k.id));
});

/** U-08: keys a pick left out because a lower layer holds an Fn switch there; one sentence per key. */
const fnRefused = ref<string | null>(null);
function fnRefusedText(list: KeycodePlan['fnBlocked']): string | null {
  if (!list.length) return null;
  return list.map((b) => t('keymap.fnRuleRefused', {
    key: device.keys[b.id]?.name ?? String(b.id),
    fn: keycodeLabel(b.code).label,
    layer: LAYER_NAMES[b.layer],
  })).join(' ');
}
// the note is about the last pick: another selection or layer starts over
watch(() => [sel.selected, keymap.activeLayer], () => { fnRefused.value = null; });

function assign(ids: number[], code: number) {
  const { fnGuarded, fnBlocked } = keymap.applyKeycode(ids, code);
  fnRefused.value = fnRefusedText(fnBlocked);
  if (fnGuarded) {
    toast.show(t('keymap.fnGuardedApplied'), 'info');
  }
}

function onPickKeycode(code: number) {
  if (!ready.value || readOnly.value || allSelectedBlocked.value || !sel.ids.length) return;
  if (showMkbw.value && !keymap.isKeycodeAllowed(code)) return;
  const ids = [...sel.ids];
  const plan = keymap.planKeycode(ids, code);
  fnRefused.value = fnRefusedText(plan.fnBlocked);
  const changed = Object.keys(plan.after).length;
  if (!changed) return;
  if (needsAssignConfirm(changed, plan.factoryLost)) {
    pending.value = { ids, code, changed, factory: plan.factoryLost, epoch: keymap.epoch };
    confirmAssignOpen.value = true;
    return;
  }
  assign(ids, code);
}

function doAssign() {
  const p = pending.value;
  confirmAssignOpen.value = false;
  pending.value = null;
  if (p && p.epoch === keymap.epoch && !readOnly.value && ready.value) assign(p.ids, p.code);
}

const selectedDefaultDiff = computed<DefaultDiff>(() => keymap.planDefault(keymap.activeLayer, sel.ids));
const sharedDefaultCode = computed<number | null>(() => {
  if (!sel.ids.length) return null;
  const defs = keymap.defaults[keymap.activeLayer];
  if (!defs) return null;
  const first = defs[sel.ids[0]];
  if (first === undefined) return null;
  return sel.ids.every((id) => defs[id] === first) ? first : null;
});
const canResetSelected = computed(() =>
  ready.value && !readOnly.value && !allSelectedBlocked.value && selectedDefaultDiff.value.diffCount > 0,
);
const defaultButtonLabel = computed(() =>
  sharedDefaultCode.value === null
    ? t('keymap.toDefault')
    : t('keymap.toDefaultOf', { key: codeText(sharedDefaultCode.value) }),
);
const defaultButtonTitle = computed(() =>
  sharedDefaultCode.value === null
    ? t('keymap.toDefaultTip')
    : `${defaultButtonLabel.value} · ${t('keymap.toDefaultTip')}`,
);

function fnNames(ids: readonly number[]): string {
  return ids.map((id) => device.keys[id]?.name ?? id).join(', ');
}

const defaultBtnEl = () => defaultBtn.value?.$el ?? null;

/** After "Về mặc định" writes and disables itself, move focus to the picker's search only if the button (or dialog return) held it. */
async function focusSearchAfterDefault(btn: HTMLElement | null): Promise<void> {
  await nextTick();
  const at = document.activeElement;
  if (!at || at === document.body || at === btn) pickerRef.value?.focusSearch();
}

function applyRestoreDiff(layer: LayerIndex, diff: DefaultDiff, noteFnBlocked = false): number {
  const written = keymap.applyDefault(layer, diff);
  if (!written) {
    toast.show(t('keymap.restoreDefaultNothingWritten'), 'warn');
  } else if (diff.skipped) {
    toast.show(t('keymap.restoreDefaultSuccessSkipped', { n: written, skipped: diff.skipped }), 'success');
  } else {
    toast.show(t('keymap.restoreDefaultSuccess', { n: written }), 'success');
  }
  if (noteFnBlocked && diff.fnBlocked.length) {
    toast.show(t('keymap.restoreDefaultFnSkipped', { n: diff.fnBlocked.length, keys: fnNames(diff.fnBlocked) }), 'info');
  }
  return written;
}

function finishRestoreDiff(layer: LayerIndex, diff: DefaultDiff, alwaysConfirm: boolean, fromBtn = false): void {
  if (diff.diffCount === 0) {
    toast.show(
      diff.fnBlocked.length ? t('keymap.restoreDefaultFnSkipped', { n: diff.fnBlocked.length, keys: fnNames(diff.fnBlocked) })
        : diff.skipped ? t('keymap.restoreDefaultSkipped', { n: diff.skipped })
          : t('keymap.restoreDefaultNone'),
      'info',
    );
    return;
  }
  const factoryKeys: FactoryKey[] = diff.factoryLost.map((id) => ({ layer, id, code: keymap.values[layer]?.[id] ?? 0 }));
  if (alwaysConfirm || needsAssignConfirm(diff.diffCount, factoryKeys)) {
    restoreLayer.value = layer;
    restoreDiff.value = diff;
    restoreForSelected.value = !alwaysConfirm;
    restoreFromBtn = fromBtn;
    confirmRestoreOpen.value = true;
    return;
  }
  const written = applyRestoreDiff(layer, diff, true);
  if (written > 0 && fromBtn) void focusSearchAfterDefault(defaultBtnEl());
}

async function checkRestoreDefault() {
  if (!ready.value || readOnly.value) return;
  const layer = keymap.activeLayer;
  const epoch = keymap.epoch;
  try {
    const diff = await keymap.computeDefaultDiff(layer);
    if (keymap.epoch !== epoch || !ready.value || readOnly.value) return;
    finishRestoreDiff(layer, diff, true);
  } catch (err) {
    if (keymap.epoch !== epoch) return;
    toast.show(err instanceof Error ? err.message : String(err), 'error');
  }
}

function resetSelectedDefault() {
  if (!canResetSelected.value) return;
  const btn = defaultBtnEl();
  const fromBtn = btn !== null && document.activeElement === btn;
  const layer = keymap.activeLayer;
  const diff = keymap.planDefault(layer, sel.ids);
  finishRestoreDiff(layer, diff, false, fromBtn);
}

function doRestoreDefault() {
  const diff = restoreDiff.value;
  const fromBtn = restoreFromBtn;
  confirmRestoreOpen.value = false;
  restoreDiff.value = null;
  restoreFromBtn = false;
  if (!diff || readOnly.value || !ready.value) return;
  const written = applyRestoreDiff(restoreLayer.value, diff);
  if (written > 0 && fromBtn) void focusSearchAfterDefault(defaultBtnEl());
}
</script>

<template>
  <PageLayout :title="t('page.keymap')" keyboard :lead="stickyLead" :shows="shows" :shows-alt="showsAlt">
    <template #keyboard-aside>
      <div class="kaside">
        <Segmented
          v-model="keymap.activeLayer"
          class="kaside__layers"
          :options="layerOptions"
          :label="t('page.keymap')"
          size="sm"
        />
        <Button
          size="sm"
          variant="ghost"
          class="kaside__restore"
          :disabled="!ready || readOnly"
          @click="checkRestoreDefault"
        >
          <IconRotateDot :size="15" />
          {{ t('keymap.restoreDefault') }}
        </Button>
      </div>
    </template>

    <template #keyboard>
      <KeyboardView
        :keys="device.keys"
        :legend="(k) => (keymap.loadError ? '' : keymap.legendFor(k))"
        :sublabel="(k) => keymap.sublabelFor(k)"
        :changed="changedIds"
        :status="(k) => (changedIds.has(k.id) ? t('keymap.showsChanged') : undefined)"
        selectable
        :loading="keymap.loading"
      />
    </template>

    <div class="km-content">
      <p v-if="readOnly && !isGeneric" class="km-warn wall-plate">{{ t('keymap.readOnly') }}</p>
      <MkbwPageLine kind="keymap" class="wall-plate" />

      <Card v-if="keymap.loadError" :title="t('keymap.loadFailed')" :subtitle="keymap.loadError">
        <div><Button :icon="IconRefresh" :loading="keymap.loading" @click="keymap.load(true)">{{ t('keymap.reload') }}</Button></div>
      </Card>

      <Card v-else-if="keymap.loading" class="km-picker-card" aria-busy="true">
        <p class="km-empty-text num">{{ t('keymap.loading', { n: keymap.loadedCount, total: totalRows }) }}</p>
        <div class="skeleton" style="width: 40%; height: 14px; margin-top: 12px" />
        <div class="skeleton" style="width: 100%; height: 120px; margin-top: 12px" />
      </Card>

      <template v-else>
        <div v-if="isFnSelected" class="km-alert">
          <IconInfoCircle :size="16" stroke-width="1.8" class="km-alert__icon" />
          <span class="km-alert__text">{{ t('keymap.fnRuleNote') }}</span>
        </div>

        <div v-if="factoryList.length && (isFnSelected || factorySelected)" class="km-factory" role="note">
          <IconAlertTriangle :size="16" stroke-width="1.8" class="km-factory__icon" />
          <div>
            <strong>{{ t('keymap.factoryListTitle') }}</strong>
            <ul class="km-factory__list">
              <li v-for="name in factoryList" :key="name" class="num">{{ name }}</li>
            </ul>
            <span class="km-factory__hint">{{ t('keymap.factoryListHint') }}</span>
          </div>
        </div>

        <p v-if="fnRefused && sel.count > 0" class="km-warn wall-plate" role="status" data-test="fn-rule-refused">{{ fnRefused }}</p>
        <p
          v-for="(reason, i) in blockedCellReasons"
          :key="i"
          class="km-warn wall-plate"
          role="note"
          data-testid="keymap-blocked-cell"
        >
          {{ reason }}
        </p>

        <Card v-if="sel.count > 0" class="km-picker-card">
          <fieldset class="km-fieldset" :disabled="readOnly || allSelectedBlocked">
            <div class="km-head">
              <strong class="km-head__title">{{ editingLabel }}</strong>
              <span class="km-head__cur num">{{ currentText }}</span>
            </div>
            <div class="km-quick">
              <Button
                size="sm"
                data-testid="keymap-quick-transparent"
                :disabled="transparentDisabled"
                :aria-description="transparentReason ?? undefined"
                :title="transparentReason ?? t('keymap.transparentHintShort')"
                @click="onPickKeycode(0x0001)"
              >
                ▽ {{ t('keymap.quickTransparent') }}
              </Button>
              <Button size="sm" :disabled="readOnly || allSelectedBlocked" :title="t('keymap.emptyHintShort')" @click="onPickKeycode(0x0000)">
                — {{ t('keymap.quickEmpty') }}
              </Button>
              <Button
                ref="defaultBtn"
                size="sm"
                :icon="IconRotateDot"
                class="km-quick__default"
                data-testid="keymap-quick-default"
                :disabled="!canResetSelected"
                :title="defaultButtonTitle"
                @click="resetSelectedDefault"
              >
                {{ defaultButtonLabel }}
              </Button>
              <span class="km-quick__hint">{{ t('keymap.transparentHintShort') }} {{ t('keymap.emptyHintShort') }}</span>
            </div>
            <KeyPicker
              ref="pickerRef"
              :current="selectedCurrentCode"
              :target="`${keymap.activeLayer}:${sel.ids.join(',')}`"
              :code-disabled-reason="genericCodeReason"
              :macro-names="macroNames.names"
              @pick="onPickKeycode"
            />
          </fieldset>
        </Card>
        <Card v-else class="km-empty-card">
          <p class="km-empty-text">{{ t('keymap.selectKeyPrompt') }}</p>
        </Card>
      </template>
    </div>

    <Dialog
      v-model:open="confirmRestoreOpen"
      :title="restoreForSelected ? t('keymap.toDefault') : t('keymap.restoreDefaultTitle')"
      :width="440"
    >
      <div v-if="restoreDiff" class="km-dlg-body">
        <p>{{ t('keymap.restoreDefaultBody', { n: restoreDiff.diffCount, layer: LAYER_NAMES[restoreLayer] }) }}</p>
        <p v-if="restoreDiff.skipped">{{ t('keymap.restoreDefaultSkipped', { n: restoreDiff.skipped }) }}</p>
        <p v-if="restoreDiff.fnBlocked.length" data-test="restore-fn-skipped">
          {{ t('keymap.restoreDefaultFnSkipped', {
            n: restoreDiff.fnBlocked.length,
            keys: restoreDiff.fnBlocked.map((id) => device.keys[id]?.name ?? id).join(', '),
          }) }}
        </p>
        <p v-if="restoreDiff.factoryLost.length" class="km-warn">
          {{ t('keymap.assignFactory', {
            n: restoreDiff.factoryLost.length,
            keys: restoreDiff.factoryLost.map((id) => device.keys[id]?.name ?? id).join(', '),
          }) }}
        </p>
        <div class="km-dlg-actions">
          <Button variant="ghost" @click="confirmRestoreOpen = false">
            {{ t('keymap.restoreDefaultCancel') }}
          </Button>
          <Button variant="danger" @click="doRestoreDefault">
            {{ t('keymap.restoreDefaultConfirm', { n: restoreDiff.diffCount }) }}
          </Button>
        </div>
      </div>
    </Dialog>

    <Dialog v-model:open="confirmAssignOpen" :title="t('keymap.assignTitle')" :width="440">
      <div v-if="pending" class="km-dlg-body">
        <p v-if="pending.changed > BULK_CONFIRM_KEYS">
          {{ t('keymap.assignBulk', { code: codeText(pending.code), n: pending.changed }) }}
        </p>
        <p v-if="pending.factory.length" class="km-warn">
          {{ t('keymap.assignFactory', { n: pending.factory.length, keys: pending.factory.map(factoryName).join(', ') }) }}
        </p>
        <div class="km-dlg-actions">
          <Button variant="ghost" @click="confirmAssignOpen = false">
            {{ t('keymap.restoreDefaultCancel') }}
          </Button>
          <Button variant="danger" @click="doAssign">
            {{ t('keymap.assignConfirm') }}
          </Button>
        </div>
      </div>
    </Dialog>
  </PageLayout>
</template>

<style scoped>
.kaside {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  flex-wrap: wrap;
}
.kaside__layers {
  width: 100%;
}
.kaside .kaside__restore {
  max-width: 100%;
  height: auto;
  min-height: 28px;
  padding-block: 4px;
  white-space: normal;
  text-align: left;
}
:root[data-wall] .kaside .kaside__restore {
  background: var(--bg-3);
  border-color: var(--line-2);
  color: var(--fg-1);
}
:root[data-wall] .kaside .kaside__restore:hover:not(:disabled) {
  background: var(--bg-4);
  border-color: var(--line-3);
}
:root[data-wall] .kaside .kaside__restore:disabled {
  opacity: 1;
  background: var(--panel);
  border-color: var(--line-1);
  color: var(--fg-3);
}
.kaside__layers :deep(.seg__opt) {
  flex: 1;
  padding: 0 6px;
}
.km-warn {
  color: var(--warn);
  font-size: var(--fs-label);
}
.km-factory {
  display: flex;
  gap: var(--s-3);
  padding: 10px 14px;
  background: var(--warn-soft);
  border: 1px solid var(--warn);
  border-radius: var(--r-control);
  color: var(--fg-1);
  font-size: var(--fs-label);
  line-height: 1.4;
}
.km-factory__icon {
  color: var(--warn);
  flex: none;
  margin-top: 2px;
}
.km-factory__list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-1) var(--s-3);
  margin: 4px 0;
  padding: 0;
  list-style: none;
}
.km-factory__hint {
  color: var(--fg-3);
}
.km-fieldset {
  border: 0;
  margin: 0;
  padding: 0;
  min-width: 0;
}
.km-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-3);
  margin-bottom: var(--s-2);
}
.km-head__title {
  color: var(--fg-1);
}
.km-head__cur {
  color: var(--fg-3);
  font-size: var(--fs-label);
}
.km-quick {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
  margin-bottom: var(--s-3);
}
.km-quick__default {
  max-width: 220px;
  min-width: 0;
}
.km-quick__default :deep(.btn__label) {
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.km-quick__hint {
  color: var(--fg-3);
  font-size: var(--fs-label);
}
.km-content {
  display: flex;
  flex-direction: column;
  gap: var(--s-4);
  max-width: 1200px;
  margin: 0 auto;
  width: 100%;
}
:root[data-wall] .km-content {
  gap: 18px;
}
.km-alert {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: 10px 14px;
  background: var(--acc-soft);
  border: 1px solid var(--acc-line);
  border-radius: var(--r-control);
  color: var(--fg-1);
  font-size: var(--fs-label);
  line-height: 1.4;
}
.km-alert__icon {
  color: var(--acc);
  flex: none;
}
.km-alert__text {
  flex: 1;
}
.km-picker-card {
  padding: var(--s-4);
}
.km-empty-card {
  padding: var(--s-6);
  text-align: center;
  border-style: dashed;
}
.km-empty-text {
  color: var(--fg-3);
  font-size: var(--fs-body);
}
.km-dlg-body {
  display: flex;
  flex-direction: column;
  gap: var(--s-4);
  color: var(--fg-2);
  line-height: 1.5;
}
.km-dlg-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--s-2);
  margin-top: var(--s-2);
}
</style>
