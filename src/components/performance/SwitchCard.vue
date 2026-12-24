<script setup lang="ts">
// Switch card of the Switch page: the switch fitted in the selected keys (DESIGN CSW §4.3, §9.5).
// Picking happens in SwitchPicker. Exposes openPicker() for the Switch tab's check strip (§11.2).
import { computed, nextTick, ref, useId, watch } from 'vue';
import { IconAlertTriangle, IconCheck, IconInfoCircle, IconLock, IconPencilPlus, IconPlus, IconReplace, IconRotate } from '@tabler/icons-vue';
import Card from '../ui/Card.vue';
import Button from '../ui/Button.vue';
import { formatMm } from '../ui/NumberField.vue';
import SwitchSwatch from './SwitchSwatch.vue';
import SwitchListEmpty from './SwitchListEmpty.vue';
import SwitchPicker from './SwitchPicker.vue';
import SwitchReturnDialog from './SwitchReturnDialog.vue';
import SwitchListFetch from '../switch/SwitchListFetch.vue';
import SwitchListResult from '../switch/SwitchListResult.vue';
import type { LearnSpec } from './CustomSwitchForm.vue';
import { groupKeys, identityOrder, shownMaker, swatchForKeySwitch } from './switchGroups';
import type { KeyGroup } from './switchGroups';
import { CUSTOM_SWITCH_MAX } from '../../data/customSwitch';
import { findShared } from '../../data/sharedSwitches';
import { switchBrand, switchName } from '../../data/switchDisplay';
import { switchCellKey } from '../../lib/switchRecord';
import { genericPlanRefusalText } from '../../lib/switchOpText';
import { ownRowDisplay, usableRowCount } from '../../swl';
import { useDeviceStore } from '../../stores/device';
import { useMkbwStore } from '../../stores/mkbw';
import { customSwitchName, usePerformanceStore } from '../../stores/performance';
import { useSwitchListStore } from '../../stores/switchList';
import { useSwitchFetchStore } from '../../stores/switchFetch';
import { revealAboveToast } from '../ui/toast';
import { t } from '../../i18n/vi';

const props = defineProps<{ ids: number[] }>();
const perf = usePerformanceStore();
const device = useDeviceStore();
const swl = useSwitchListStore();
const fetchStore = useSwitchFetchStore();

const open = ref(false);
const returnOpen = ref(false);
const pickerInitial = ref<{ uid: string } | null>(null);
const pickerDefaultCustom = ref(false);
const pickerLearn = ref<LearnSpec | null>(null);
const isGeneric = computed(() => device.support === 'generic');
const mkbw = computed(() => (isGeneric.value ? useMkbwStore() : null));
const returnWhyId = useId();
/** A non-generic board outside the write allow-list (WHOLE P3): the map shows, the switch cannot be changed. */
const ro = computed(() => !isGeneric.value && !device.boardAllowed);
const disabled = computed(() => (isGeneric.value ? !props.ids.length : ro.value || !perf.catalog || !props.ids.length));
const atMax = computed(() => perf.customSwitches.length >= CUSTOM_SWITCH_MAX);
const cardBodyRef = ref<HTMLElement | null>(null);
const fetchHostRef = ref<HTMLElement | null>(null);
const foot = ref<HTMLElement | null>(null);
const lastOpener = ref<HTMLButtonElement | null>(null);

const hasUsableList = computed(() =>
  Boolean(perf.importedList && usableRowCount(perf.importedList.rows, perf.importedList.kind) > 0),
);
const storedFromServer = computed(() => hasUsableList.value && perf.importedList?.source === 'server');
const showEmptyOwn = computed(() => isGeneric.value && !perf.catalog && !perf.importedList);
const showReplaceFetch = computed(() =>
  isGeneric.value && !perf.catalog && Boolean(perf.importedList) && fetchStore.eligible && !storedFromServer.value,
);

// When the fetch block disappears (a server list arrived), keep focus in the card instead of dropping to body.
watch(
  [showEmptyOwn, showReplaceFetch],
  async ([nowEmpty, nowReplace], [prevEmpty, prevReplace]) => {
    if (open.value) return;
    const prevShown = prevEmpty || prevReplace;
    const nowShown = nowEmpty || nowReplace;
    if (!prevShown) return;
    if (nowShown && nowEmpty === prevEmpty && nowReplace === prevReplace) return;
    const wasInFetch = Boolean(fetchHostRef.value?.contains(document.activeElement));
    if (!wasInFetch) return;
    await nextTick();
    if (open.value) return;
    if (!nowShown) {
      const btn = foot.value?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? null;
      (btn ?? cardBodyRef.value)?.focus({ preventScroll: true });
    } else {
      const target = fetchHostRef.value?.querySelector<HTMLElement>('button:not(:disabled), a[href]') ?? cardBodyRef.value;
      target?.focus({ preventScroll: true });
    }
  },
  { flush: 'sync' },
);

// Generic "Return to original switch" button state (SWL-2d §2)
const returnPlan = computed(() =>
  isGeneric.value && props.ids.length ? perf.planGenericSwitch(props.ids, { origin: 'first' }) : null,
);
const hasReturnableRecord = computed(() => {
  if (!isGeneric.value || !mkbw.value || !props.ids.length) return false;
  if (device.switchKind !== 'free' || mkbw.value.switchRecordState === 'unreadable') return false;
  const cells = mkbw.value.switchRecord;
  const prof = device.activeProfile;
  for (const id of props.ids) {
    const k = device.keys[id];
    const cur = perf.values[id];
    if (!k || !cur) continue;
    const rec = cells[switchCellKey(prof, `${k.row},${k.col}`)];
    if (!rec || rec.wrote.length === 0 || rec.id !== cur.axisV2Id) continue;
    if (cur.axisRangeMax !== rec.first.r || cur.axisCoefficient !== rec.first.c) return true;
  }
  return false;
});
const returnDisabledWhy = computed<string | null>(() => {
  const p = returnPlan.value;
  if (!p || p.refusal === null) return null;
  if (
    (p.refusal === 'writesOff' || p.refusal === 'blocked' || p.refusal === 'busy')
    && hasReturnableRecord.value
  ) {
    return genericPlanRefusalText(p.refusal, { boardName: device.displayName, switchKind: device.switchKind });
  }
  return null;
});
const showReturnBtn = computed(() =>
  isGeneric.value
  && (Boolean(returnPlan.value && returnPlan.value.refusal === null && returnPlan.value.keys.length > 0) || returnDisabledWhy.value !== null),
);

// Generic partial recalibration clear button (SWL-2d §3)
const selectedRecalIds = computed(() => {
  if (!isGeneric.value || !perf.needsCal.length) return [];
  const set = new Set(perf.needsCal);
  return props.ids.filter((id) => set.has(id));
});
const showClearSelectedRecal = computed(() =>
  selectedRecalIds.value.length > 0 && selectedRecalIds.value.length < perf.needsCal.length,
);

function openReturn(e: MouseEvent) {
  if (returnDisabledWhy.value !== null) return;
  lastOpener.value = (e.currentTarget as HTMLButtonElement | null) ?? null;
  returnOpen.value = true;
}

watch(open, (v) => {
  if (!v) {
    pickerInitial.value = null;
    pickerDefaultCustom.value = false;
    pickerLearn.value = null;
  }
});

function openDefault(e: MouseEvent) {
  lastOpener.value = (e.currentTarget as HTMLButtonElement | null) ?? null;
  pickerInitial.value = null;
  pickerDefaultCustom.value = false;
  pickerLearn.value = null;
  open.value = true;
}

function openCustomTab(e: MouseEvent) {
  lastOpener.value = (e.currentTarget as HTMLButtonElement | null) ?? null;
  pickerInitial.value = null;
  pickerDefaultCustom.value = true;
  pickerLearn.value = null;
  open.value = true;
}

function openLearn(e: MouseEvent) {
  if (!learnTarget.value || atMax.value) return;
  lastOpener.value = (e.currentTarget as HTMLButtonElement | null) ?? null;
  pickerInitial.value = null;
  pickerDefaultCustom.value = false;
  pickerLearn.value = learnTarget.value;
  open.value = true;
}

/** Programmatic open used by SwitchTab's check strip (§11.2, SWL-2d §3). Writes nothing until Apply. */
function openPicker(initial: { uid: string } | null = null): void {
  if (!isGeneric.value && (ro.value || !perf.catalog)) return;
  lastOpener.value = null;
  pickerInitial.value = initial;
  pickerDefaultCustom.value = Boolean(initial);
  pickerLearn.value = null;
  open.value = true;
}

defineExpose({ openPicker });

/** After Apply: keep focus on the trigger (the Dialog restores it on close) and scroll it clear of the toast. */
async function onApplied() {
  await nextTick();
  const fallback = foot.value?.querySelector<HTMLButtonElement>('button') ?? null;
  const btn = (lastOpener.value && document.contains(lastOpener.value) ? lastOpener.value : null) ?? fallback;
  if (!btn) return;
  if (document.activeElement !== btn) btn.focus({ preventScroll: true });
  await revealAboveToast(btn);
}

const groups = computed(() =>
  groupKeys(props.ids, (id) => perf.keySwitch(id), (ks) => identityOrder(ks, perf.catalog, perf.importedList?.rows ?? null)),
);

const learnTarget = computed<LearnSpec | null>(() => {
  if (groups.value.length !== 1) return null;
  const id = groups.value[0].ids[0];
  const pair = perf.learnable(id);
  if (!pair) return null;
  const key = device.keys[id];
  if (!key) return null;
  return { ...pair, keyLabel: device.legend(key) };
});

const unsupportedText = computed(() => t('sw.unsupported', { board: (device.info?.boardIdHex ?? '').toUpperCase() }));
const normalisedN = computed(() => new Set(perf.switchNotices.map((x) => x.id)).size);

const mm = (rangeMax: number) => formatMm(rangeMax / 1000, 3);

function swatchOf(g: KeyGroup) {
  return swatchForKeySwitch(g.identity, perf.customSwitches);
}

function nameOf(g: KeyGroup): string {
  switch (g.identity.kind) {
    case 'imported': return ownRowDisplay(g.identity.row).name || t('sw.unknown');
    case 'catalog': return switchName(g.identity.entry);
    case 'custom': return customSwitchName(g.identity.custom);
    case 'unnamed': return t('csw.unnamed');
    case 'lost': return t('csw.lost');
    case 'unknown': return t('sw.unknown');
  }
}

function metaOf(g: KeyGroup): string {
  const n = g.ids.length;
  switch (g.identity.kind) {
    case 'imported': {
      const what = ownRowDisplay(g.identity.row).maker ?? t('sw.groupOther');
      return `${what} · ${t('sw.keys', { n })}`;
    }
    case 'catalog': {
      const e = g.identity.entry;
      const what = switchBrand(e.id) ?? shownMaker(e.group);
      return `${what} · ${t('sw.keys', { n })}`;
    }
    case 'custom':
      if (findShared(g.identity.custom.uid)) {
        return `${g.identity.custom.maker || t('sw.groupOther')} · ${t('sw.keys', { n })}`;
      }
      return t('csw.cardMeta', { maker: g.identity.custom.maker || t('csw.kind'), n });
    case 'unnamed':
      return `${t('csw.metaUnnamed', { mm: mm(g.identity.triple.axisRangeMax), coef: g.identity.triple.axisCoefficient })} · ${t('sw.keys', { n })}`;
    case 'lost':
      return t('csw.lostMeta');
    case 'unknown': {
      const id = g.identity.triple.axisV2Id;
      const what = perf.catalog || perf.importedList ? t('sw.unknownMeta', { id }) : t('sw.idMeta', { id });
      return `${what} · ${t('sw.keys', { n })}`;
    }
  }
}

function rowName(g: KeyGroup): string {
  switch (g.identity.kind) {
    case 'imported': return ownRowDisplay(g.identity.row).name || t('sw.unknownRow', { id: g.identity.row.id });
    case 'catalog': return switchName(g.identity.entry);
    case 'custom': return customSwitchName(g.identity.custom);
    case 'unnamed': return t('csw.unnamed');
    case 'lost': return t('csw.lost');
    case 'unknown': return t('sw.unknownRow', { id: g.identity.triple.axisV2Id });
  }
}
</script>

<template>
  <Card :title="t('swp.selTitle')" :subtitle="t('sw.hint')">
    <div ref="cardBodyRef" class="swc" :tabindex="isGeneric ? -1 : undefined">
      <p v-if="!ids.length" class="swc__note">{{ t('swp.selEmpty') }}</p>
      <div v-else-if="groups.length === 1" class="swc__current">
        <SwitchSwatch v-bind="swatchOf(groups[0])" size="lg" />
        <div class="swc__text">
          <span class="swc__name swc__name--wrap" :title="nameOf(groups[0])">{{ nameOf(groups[0]) }}</span>
          <span class="swc__meta">{{ metaOf(groups[0]) }}</span>
        </div>
        <span class="swc__mm">
          <template v-if="groups[0].identity.kind === 'lost'">—</template>
          <template v-else>{{ mm(groups[0].rangeMax) }}<small>mm</small></template>
        </span>
      </div>
      <template v-else-if="groups.length > 1">
        <ul class="swc__rows">
          <li v-for="g in groups.slice(0, 3)" :key="g.key" class="swc__row">
            <SwitchSwatch v-bind="swatchOf(g)" size="sm" />
            <span class="swc__name" :title="rowName(g)">{{ rowName(g) }}</span>
            <span class="swc__mm">
              <template v-if="g.identity.kind === 'lost'">—</template>
              <template v-else>{{ mm(g.rangeMax) }}<small>mm</small></template>
            </span>
            <span class="swc__count">{{ t('sw.keys', { n: g.ids.length }) }}</span>
          </li>
        </ul>
        <span v-if="groups.length > 3" class="swc__more">{{ t('sw.more', { n: groups.length - 3 }) }}</span>
      </template>
      <div v-if="showEmptyOwn" ref="fetchHostRef">
        <SwitchListEmpty>
          <SwitchListFetch :active="!open" />
          <template v-if="swl.result && !open" #result>
            <SwitchListResult />
          </template>
        </SwitchListEmpty>
      </div>
      <div v-else-if="showReplaceFetch" ref="fetchHostRef" class="swc__fetch">
        <SwitchListFetch :active="!open" />
      </div>
      <SwitchListResult v-if="!showEmptyOwn && swl.result && !open" />
      <p v-if="ro" class="swc__note swc__note--warn" role="note" data-test="switch-read-only">
        <IconLock :size="14" aria-hidden="true" />{{ t('swp.readOnly') }}
      </p>
      <p v-if="!isGeneric && !perf.catalog" class="swc__note"><IconInfoCircle :size="14" aria-hidden="true" />{{ unsupportedText }}</p>
      <p v-if="!isGeneric && perf.switchNotices.length" class="swc__note swc__note--warn" role="status">
        <IconAlertTriangle :size="14" aria-hidden="true" />{{ t('sw.normalised', { n: normalisedN }) }}
      </p>
      <p v-if="returnDisabledWhy" :id="returnWhyId" class="swc__note" data-testid="switch-return-why">
        <IconInfoCircle :size="14" aria-hidden="true" />{{ returnDisabledWhy }}
      </p>
    </div>
    <div ref="foot" class="swc__foot">
      <Button variant="secondary" size="sm" :icon="IconReplace" :disabled="disabled" :title="isGeneric || perf.catalog ? undefined : unsupportedText" @click="openDefault">{{ t(isGeneric && device.switchKind !== 'free' ? 'swl.browse' : 'sw.change') }}</Button>
      <Button variant="secondary" size="sm" :icon="IconPencilPlus" :disabled="disabled" :title="isGeneric || perf.catalog ? undefined : unsupportedText" @click="openCustomTab">{{ t('csw.open') }}</Button>
      <Button
        v-if="showReturnBtn"
        variant="secondary"
        size="sm"
        :icon="IconRotate"
        :disabled="returnDisabledWhy !== null"
        :title="returnDisabledWhy ?? undefined"
        :aria-describedby="returnDisabledWhy ? returnWhyId : undefined"
        data-testid="switch-return-btn"
        @click="openReturn"
      >{{ t('swl.ret.btn') }}</Button>
      <Button
        v-if="showClearSelectedRecal"
        variant="ghost"
        size="sm"
        :icon="IconCheck"
        data-testid="switch-recal-clear-sel"
        @click="perf.clearRecal(selectedRecalIds)"
      >{{ t('swl.recalDoneSel', { n: selectedRecalIds.length }) }}</Button>
      <Button v-if="learnTarget" variant="ghost" size="sm" :icon="IconPlus" :disabled="atMax" :title="atMax ? t('csw.full') : undefined" data-testid="switch-learn" @click="openLearn">{{ t('swl.learn') }}</Button>
    </div>
    <SwitchPicker v-model:open="open" :ids="ids" :initial="pickerInitial" :default-custom="pickerDefaultCustom" :learn="pickerLearn" @applied="onApplied" />
    <SwitchReturnDialog v-if="isGeneric" v-model:open="returnOpen" :ids="ids" @applied="onApplied" />
  </Card>
</template>

<style scoped>
.swc { display: flex; flex-direction: column; gap: var(--s-3); }
.swc:focus { outline: none; }
.swc__fetch {
  padding: var(--s-3);
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-2);
}
.swc__foot { margin-top: var(--s-4); display: flex; flex-wrap: wrap; gap: var(--s-2); justify-content: flex-start; }
.swc__current { display: flex; align-items: center; gap: var(--s-3); }
.swc__text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.swc__name { font-size: var(--fs-card); font-weight: 600; color: var(--fg-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* The single-switch name may take two lines (English names run up to 31 characters). */
.swc__name--wrap { white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; line-height: 1.25; }
.swc__meta { font-size: var(--fs-label); color: var(--fg-3); }
.swc__mm { font-size: var(--fs-card); font-weight: 600; color: var(--fg-1); white-space: nowrap; }
.swc__mm small { font-size: var(--fs-label); font-weight: 500; color: var(--fg-3); margin-left: 2px; }
.swc__rows { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.swc__row { display: grid; grid-template-columns: auto 1fr auto auto; align-items: center; gap: var(--s-2) var(--s-3); padding: 6px 0; border-top: 1px solid var(--line-1); }
.swc__row:first-child { border-top: 0; padding-top: 0; }
.swc__row .swc__name { font-size: var(--fs-body); font-weight: 500; }
.swc__row .swc__mm { font-size: var(--fs-body); font-weight: 500; }
.swc__count { font-size: var(--fs-label); color: var(--fg-3); min-width: 52px; text-align: right; }
.swc__more { font-size: var(--fs-label); color: var(--fg-3); }
.swc__note { display: flex; gap: var(--s-2); align-items: flex-start; margin: 0; font-size: var(--fs-label); line-height: 1.45; color: var(--fg-3); }
.swc__note svg { flex: none; margin-top: 1px; }
.swc__note--warn { color: var(--fg-1); }
.swc__note--warn svg { color: var(--warn); }
</style>
