<script setup lang="ts">
// "Return to original switch" dialog for generic keyboards (SWL-2d §2).
// Shows distinct (current -> first, fromProfile) rows, lowered/deeper/left-out lines, and the swap question in one dialog.
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue';
import { useRouter } from 'vue-router';
import { IconAlertTriangle, IconArrowRight, IconInfoCircle } from '@tabler/icons-vue';
import Dialog from '../ui/Dialog.vue';
import Button from '../ui/Button.vue';
import { useToast } from '../ui/toast';
import SwitchSwatch from './SwitchSwatch.vue';
import { switchIdentityKey, swatchForKeySwitch } from './switchGroups';
import type { SwatchProps } from './switchGroups';
import { switchName } from '../../data/switchDisplay';
import { ownRowDisplay } from '../../swl';
import { SETTINGS_MKBW_ROUTE } from '../../lib/mkbwUi';
import { recoveryToastAction } from '../../lib/mkbwRoute';
import {
  formatUmMm3, genericPlanRefusalText, summarizeLeftOut, summarizeLowered, switchOpText,
} from '../../lib/switchOpText';
import type { SwitchOpTextResult } from '../../lib/switchOpText';
import type { SwitchTargetTriple } from '../../protocol/genericWrite';
import { useDeviceStore } from '../../stores/device';
import { useMkbwStore } from '../../stores/mkbw';
import { customSwitchName, usePerformanceStore } from '../../stores/performance';
import type { GenericSwitchApplyResult, GenericSwitchPlan, KeySwitch } from '../../stores/performance';
import { t } from '../../i18n/vi';

const open = defineModel<boolean>('open', { required: true });
/** True once this dialog is gone for good: another page of the app was opened (the Performance tabs are only hidden, which closes it). */
let gone = false;
onBeforeUnmount(() => { gone = true; });
const props = defineProps<{ ids: number[] }>();
const emit = defineEmits<{ applied: [] }>();

const device = useDeviceStore();
const perf = usePerformanceStore();
const router = useRouter() as ReturnType<typeof useRouter> | undefined;
const isGeneric = computed(() => device.support === 'generic');
const mkbw = computed(() => (isGeneric.value ? useMkbwStore() : null));

const uid = useId();
const askTitleId = `${uid}-ask-q`;
const askBodyId = `${uid}-ask-b`;
const yesBtnRef = ref<InstanceType<typeof Button> | null>(null);

const running = ref(false);
const runningWhich = ref<'replaced' | 'notReplaced' | null>(null);
const runningPlan = shallowRef<GenericSwitchPlan | null>(null);
const opError = ref<SwitchOpTextResult | null>(null);

const livePlan = computed<GenericSwitchPlan | null>(() => {
  if (!open.value || !isGeneric.value) return null;
  return perf.planGenericSwitch(props.ids, { origin: 'first' });
});
const shownPlan = computed(() => runningPlan.value ?? livePlan.value);
const canApply = computed(() =>
  Boolean(!running.value && livePlan.value && livePlan.value.refusal === null && livePlan.value.keys.length > 0),
);

interface ReturnRow {
  key: string;
  fromSwatch: SwatchProps;
  fromLabel: string;
  toSwatch: SwatchProps;
  toLabel: string;
  count: number;
  fromProfile?: number;
}

function describeTriple(ks: KeySwitch, triple: SwitchTargetTriple): { key: string; swatch: SwatchProps; label: string } {
  const numbers = t('csw.metaUnnamed', { mm: formatUmMm3(triple.rangeUm), coef: triple.coefficient });
  let label: string;
  switch (ks.kind) {
    case 'imported': label = ownRowDisplay(ks.row).name || numbers; break;
    case 'catalog': label = switchName(ks.entry); break;
    case 'custom': label = customSwitchName(ks.custom); break;
    default: label = numbers; break;
  }
  return {
    key: `${switchIdentityKey(ks)}:${triple.rangeUm}:${triple.coefficient}`,
    swatch: swatchForKeySwitch(ks, perf.customSwitches),
    label,
  };
}

const rows = computed<ReturnRow[]>(() => {
  const p = shownPlan.value;
  if (!p || !p.keys.length) return [];
  const map = new Map<string, ReturnRow>();
  for (const pk of p.keys) {
    const fromKs = perf.switchIdentity(
      { axisV2Id: pk.from.axisV2Id, axisRangeMax: pk.from.rangeUm, axisCoefficient: pk.from.coefficient },
      pk.id,
    );
    const toKs = perf.switchIdentity(
      { axisV2Id: pk.to.axisV2Id, axisRangeMax: pk.to.rangeUm, axisCoefficient: pk.to.coefficient },
      -1,
    );
    const from = describeTriple(fromKs, pk.from);
    const to = describeTriple(toKs, pk.to);
    const key = `${from.key}|${to.key}|${pk.fromProfile ?? ''}`;
    const existing = map.get(key);
    if (existing) {
      existing.count++;
    } else {
      map.set(key, {
        key,
        fromSwatch: from.swatch,
        fromLabel: from.label,
        toSwatch: to.swatch,
        toLabel: to.label,
        count: 1,
        ...(pk.fromProfile !== undefined ? { fromProfile: pk.fromProfile } : {}),
      });
    }
  }
  return [...map.values()];
});

const lowered = computed(() =>
  shownPlan.value ? summarizeLowered(shownPlan.value.keys) : { act: 0, other: 0, maxMm: '' },
);

const deeper = computed(() => {
  const keys = shownPlan.value?.keys ?? [];
  const list = keys.filter((k) => k.deeper);
  if (!list.length) return null;
  return {
    n: list.length,
    mm: formatUmMm3(Math.min(...list.map((k) => k.to.rangeUm))),
  };
});

const leftOutLines = computed(() =>
  shownPlan.value ? summarizeLeftOut(shownPlan.value.leftOut) : [],
);

const refusalText = computed<string | null>(() => {
  if (running.value || !livePlan.value || livePlan.value.refusal === null) return null;
  if (device.switchKind !== 'free') {
    return genericPlanRefusalText('switchKind', { boardName: device.displayName, switchKind: device.switchKind });
  }
  return genericPlanRefusalText(livePlan.value.refusal, {
    boardName: device.displayName,
    switchKind: device.switchKind,
    leftOut: livePlan.value.leftOut,
  });
});

watch(open, async (v) => {
  if (!v) return;
  opError.value = null;
  running.value = false;
  runningWhich.value = null;
  runningPlan.value = null;
  await nextTick();
  await nextTick();
  if (canApply.value) {
    (yesBtnRef.value?.$el as HTMLElement | undefined)?.focus();
  }
});

watch(() => device.connection, () => { open.value = false; });

/** The dialog tells the stop itself, with the same way to the recovery card: the toast of that stop would cover its buttons. */
function dropStopToast(res: GenericSwitchApplyResult): void {
  const text = res.reason?.reported ? res.reason.text : '';
  if (!text) return;
  const toast = useToast();
  for (const item of [...toast.items.value]) if (item.text.startsWith(text)) toast.dismiss(item.id);
}

function goRecovery() {
  open.value = false;
  void router?.push(SETTINGS_MKBW_ROUTE);
}

async function runReturn(replaced: boolean) {
  if (running.value) return;
  const planToRun = livePlan.value;
  if (!planToRun || planToRun.refusal !== null || !planToRun.keys.length) return;
  running.value = true;
  runningWhich.value = replaced ? 'replaced' : 'notReplaced';
  runningPlan.value = planToRun;
  opError.value = null;
  try {
    const res = await perf.applyGenericSwitch(planToRun, { replaced });
    if (res.ok) {
      const out = switchOpText(res, { kind: 'return' });
      useToast().show(out.text, 'success');
      open.value = false;
      emit('applied');
    } else {
      const stopped = Boolean(mkbw.value && (mkbw.value.boardStop !== null || mkbw.value.sessionStop !== null));
      const out = switchOpText(res, {
        kind: 'return',
        boardName: device.displayName,
        switchKind: device.switchKind,
        stopped,
      });
      if (out.showRecovery) dropStopToast(res);
      if (open.value && !gone) opError.value = out;
      // The page was left (browser Back) and took the dialog with it: the toast tells it.
      else useToast().show(out.text, 'error', undefined, out.showRecovery ? recoveryToastAction() : undefined);
    }
  } finally {
    running.value = false;
    runningWhich.value = null;
    runningPlan.value = null;
  }
}
</script>

<template>
  <Dialog v-model:open="open" :title="t('swl.ret.btn')" :width="620" :locked="running">
    <div class="swr" data-testid="switch-return-dialog">
      <p class="swr__intro">{{ t('swl.ret.intro') }}</p>

      <div v-if="opError && !running" class="swr__alert" role="alert" data-testid="switch-op-error">
        <IconAlertTriangle :size="15" aria-hidden="true" />
        <div class="swr__alert-body">
          <span>{{ opError.text }}</span>
          <Button
            v-if="opError.showRecovery"
            variant="secondary"
            size="sm"
            data-testid="switch-op-recover"
            @click="goRecovery"
          >{{ t('mkbw.stop.howToRecover') }}</Button>
        </div>
      </div>

      <ul v-if="rows.length" class="swr__rows" data-testid="switch-return-rows">
        <li v-for="row in rows" :key="row.key" class="swr__row">
          <span class="swr__pair">
            <SwitchSwatch v-bind="row.fromSwatch" size="sm" />
            <span class="swr__name" :title="row.fromLabel">{{ row.fromLabel }}</span>
            <IconArrowRight class="swr__arrow" :size="15" aria-hidden="true" />
            <SwitchSwatch v-bind="row.toSwatch" size="sm" />
            <span class="swr__name" :title="row.toLabel">{{ row.toLabel }}</span>
          </span>
          <span class="swr__meta">
            <span class="swr__count num">{{ t('sw.keys', { n: row.count }) }}</span>
            <span v-if="row.fromProfile !== undefined" class="swr__prof" data-testid="return-from-profile">
              {{ t('swl.ret.fromProfile', { n: row.fromProfile + 1 }) }}
            </span>
          </span>
        </li>
      </ul>

      <p v-if="lowered.act" class="swr__warn" data-testid="return-clamp-act">
        <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clampAct', { n: lowered.act, max: lowered.maxMm }) }}
      </p>
      <p v-if="lowered.other" class="swr__warn" data-testid="return-clamp-other">
        <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clampOther', { n: lowered.other, max: lowered.maxMm }) }}
      </p>
      <p v-if="deeper" class="swr__warn" data-testid="return-deeper">
        <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('swl.deeper', { n: deeper.n, mm: deeper.mm, page: t('page.advanced') }) }}
      </p>
      <p
        v-for="item in leftOutLines"
        :key="item.why"
        :class="item.warn ? 'swr__warn' : 'swr__info'"
        :data-testid="`return-leftout-${item.why}`"
      >
        <IconAlertTriangle v-if="item.warn" :size="15" aria-hidden="true" />
        <IconInfoCircle v-else :size="15" aria-hidden="true" />
        {{ item.text }}
      </p>

      <p v-if="refusalText && !opError?.showRecovery" class="swr__info" data-testid="return-refusal">
        <IconInfoCircle :size="15" aria-hidden="true" />{{ refusalText }}
      </p>

      <div v-if="canApply || running" class="swr__ask" role="group" :aria-labelledby="askTitleId" :aria-describedby="askBodyId">
        <IconAlertTriangle :size="16" aria-hidden="true" />
        <div class="swr__ask-text">
          <b :id="askTitleId">{{ t('swl.ret.askTitle') }}</b>
          <span :id="askBodyId">{{ t('swl.askBody', { name: device.displayName }) }}</span>
        </div>
      </div>

      <p v-if="running" class="swr__info" role="status" data-testid="switch-op-running">
        <IconInfoCircle :size="15" aria-hidden="true" />{{ t('swl.op.running') }}
      </p>
    </div>

    <template #footer>
      <Button variant="ghost" :disabled="running" @click="open = false">{{ t('sw.cancel') }}</Button>
      <Button
        variant="secondary"
        :disabled="running || !canApply"
        :loading="running && runningWhich === 'notReplaced'"
        @click="runReturn(false)"
      >{{ t('swl.askNo') }}</Button>
      <Button
        ref="yesBtnRef"
        variant="primary"
        :disabled="running || !canApply"
        :loading="running && runningWhich === 'replaced'"
        @click="runReturn(true)"
      >{{ t('swl.ret.askYes') }}</Button>
    </template>
  </Dialog>
</template>

<style scoped>
.swr {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  max-height: calc(100vh - 220px);
  min-height: 0;
  overflow-y: auto;
}
.swr__intro {
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-2);
}
.swr__rows {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 252px;
  overflow-y: auto;
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-3);
}
.swr__row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--s-2) var(--s-3);
  min-height: 40px;
  padding: 6px 10px;
  border-top: 1px solid var(--line-1);
  font-size: var(--fs-label);
  color: var(--fg-1);
}
.swr__row:first-child { border-top: 0; }
.swr__pair {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  flex: 1 1 240px;
}
.swr__name { font-weight: 500; overflow-wrap: anywhere; }
.swr__arrow { color: var(--fg-3); flex: none; }
.swr__meta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  flex: none;
  margin-left: auto;
}
.swr__count { color: var(--fg-2); white-space: nowrap; }
.swr__prof {
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--fg-2);
  font-size: var(--fs-caption);
  font-weight: 600;
  white-space: nowrap;
}
.swr__warn,
.swr__info {
  display: flex;
  gap: var(--s-2);
  align-items: flex-start;
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.45;
}
.swr__warn { color: var(--fg-1); }
.swr__warn svg { color: var(--warn); flex: none; margin-top: 1px; }
.swr__info { color: var(--fg-2); }
.swr__info svg { color: var(--fg-3); flex: none; margin-top: 1px; }
.swr__alert {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-control);
  border: 1px solid color-mix(in srgb, var(--warn) 45%, transparent);
  background: color-mix(in srgb, var(--warn) var(--soft-pct), var(--bg-2));
  color: var(--fg-1);
  font-size: var(--fs-label);
  line-height: 1.45;
}
.swr__alert > svg { color: var(--warn); flex: none; margin-top: 2px; }
.swr__alert-body { display: flex; flex-direction: column; align-items: flex-start; gap: var(--s-2); min-width: 0; flex: 1; }
.swr__ask {
  display: flex;
  align-items: flex-start;
  gap: var(--s-3);
  padding: var(--s-3);
  border-radius: var(--r-control);
  border: 1px solid color-mix(in srgb, var(--warn) 40%, transparent);
  background: color-mix(in srgb, var(--warn) var(--soft-pct), var(--bg-2));
}
.swr__ask > svg { flex: none; color: var(--warn); margin-top: 2px; }
.swr__ask-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: var(--fs-label); line-height: 1.45; color: var(--fg-1); }
.swr__ask-text b { font-size: var(--fs-body); font-weight: 600; }
</style>
