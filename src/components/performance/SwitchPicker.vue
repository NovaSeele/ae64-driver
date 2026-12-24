<script setup lang="ts">
// Switch picker dialog: two peer tabs ("This keyboard" with maker sub-tabs or empty state, "Shared" with maker-confirmed
// rows, ready-made, user switches, generic switch, not-usable), create/edit/copy/learn/generic form view, switch pack
// panel & import view, swap question, rename-only (DESIGN CSW §4–§7, SWL).
// Choosing, searching, form, packs, rename-only and "Quay lại" write 0 HID. Only Apply writes.
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  IconAlertTriangle, IconArrowRight, IconChevronRight, IconCopy, IconDownload, IconFileImport,
  IconInfoCircle, IconPencil, IconPlus, IconRefresh, IconSearch, IconTrash,
} from '@tabler/icons-vue';
import Dialog from '../ui/Dialog.vue';
import Button from '../ui/Button.vue';
import Tabs from '../ui/Tabs.vue';
import type { TabItem } from '../ui/Tabs.vue';
import { formatMm } from '../ui/NumberField.vue';
import { useToast } from '../ui/toast';
import SwitchSwatch from './SwitchSwatch.vue';
import SwitchListEmpty from './SwitchListEmpty.vue';
import SwitchListFetch from '../switch/SwitchListFetch.vue';
import SwitchListResult from '../switch/SwitchListResult.vue';
import CustomSwitchForm from './CustomSwitchForm.vue';
import type { LearnSpec } from './CustomSwitchForm.vue';
import SwitchPackPanel from './SwitchPackPanel.vue';
import SwitchPackImport from './SwitchPackImport.vue';
import { groupKeys, identityOrder, swatchForKeySwitch, swatchForOwnRow } from './switchGroups';
import type { KeyGroup } from './switchGroups';
import {
  CUSTOM_SWITCH_MAX, GENERIC_START, GENERIC_UID,
  foldText, newCustomUid, readyToCustomLike, userToCustomLike,
} from '../../data/customSwitch';
import type { CustomLike, CustomSwitch } from '../../data/customSwitch';
import { INCOMPATIBLE_SWITCHES, READY_BOUNDS, READY_SWITCHES, findReadySwitch } from '../../data/readySwitches';
import type { IncompatibleSwitch, ReadyNote, ReadySwitch } from '../../data/readySwitches';
import { findShared, sharedById, sharedMatches, sharedMissingFrom, sharedToCustomLike } from '../../data/sharedSwitches';
import type { SharedSwitch } from '../../data/sharedSwitches';
import type { ParsedPack } from '../../data/switchPack';
import { makerTabOf, makerTabs, OTHER_TAB, switchAka, switchBrand, switchName } from '../../data/switchDisplay';
import { FW_AXIS, coefBounds, findSwitch, rangeBounds } from '../../protocol/switches';
import type { SwitchEntry } from '../../protocol/switches';
import { isRtMode } from '../../protocol';
import type { Performance } from '../../protocol';
import { serialReadable } from '../../protocol/firmware';
import { SWITCH_BOUNDS } from '../../protocol/genericWrite';
import type { KnownSwitchRow } from '../../protocol/genericWrite';
import { differsFromShared, ownListTabs, ownRowDisplay, ownRowMatches, removeSwitchList, rowState } from '../../swl';
import type { RowState, SwlRow } from '../../swl';
import { SETTINGS_MKBW_ROUTE, downloadBaselineBackup } from '../../lib/mkbwUi';
import { recoveryToastAction } from '../../lib/mkbwRoute';
import { msg } from '../../lib/readErrorText';
import type { StoredMessage } from '../../lib/readErrorText';
import { hasKnownSwitchTriple } from '../../lib/switchRecord';
import {
  formatUmMm3, genericPlanRefusalText, summarizeLeftOut, summarizeLowered, switchOpText,
} from '../../lib/switchOpText';
import type { SwitchOpTextResult } from '../../lib/switchOpText';
import { useDeviceStore } from '../../stores/device';
import { useHistoryStore } from '../../stores/history';
import { useMkbwStore } from '../../stores/mkbw';
import { customSwitchName, isKnownMode, usePerformanceStore } from '../../stores/performance';
import type {
  ApplySwitchResult, GenericSwitchApplyResult, GenericSwitchGoal, GenericSwitchPlan, GenericSwitchPlanRefusal, SwitchChoice,
} from '../../stores/performance';
import { useSwitchListStore } from '../../stores/switchList';
import { t } from '../../i18n/vi';

const TOP_OWN = 'own';
const TOP_SHARED = 'shared';
type TopTab = typeof TOP_OWN | typeof TOP_SHARED;
const NOTE_WARN = new Set<ReadyNote>(['multiMagnet', 'polarityUnknown']);

const open = defineModel<boolean>('open', { required: true });
/** True once this dialog is gone for good: another page of the app was opened (the Performance tabs are only hidden, which closes it). */
let gone = false;
onBeforeUnmount(() => { gone = true; });
const props = withDefaults(defineProps<{
  ids: number[];
  /** When set on open, the picker opens on the shared tab with that entry chosen; nothing is written until Apply (§11.2). */
  initial?: { uid: string } | null;
  /** When true (and initial is not set), open on the shared tab with nothing chosen (§4.3). */
  defaultCustom?: boolean;
  /** When set on open, open straight in the own-switch form in 'learn' mode (SWL). */
  learn?: LearnSpec | null;
}>(), { initial: null, defaultCustom: false, learn: null });
const emit = defineEmits<{ applied: [] }>();

const perf = usePerformanceStore();
const device = useDeviceStore();
const history = useHistoryStore();
const swl = useSwitchListStore();
const router = useRouter() as ReturnType<typeof useRouter> | undefined;
const isGeneric = computed(() => device.support === 'generic');
const mkbw = computed(() => (isGeneric.value ? useMkbwStore() : null));
const uid = useId();
const whyId = `${uid}-why`;
const packBtnId = `${uid}-pack-btn`;
const packPanelId = `${uid}-pack-panel`;
const askTitleId = `${uid}-ask-q`;
const askBodyId = `${uid}-ask-b`;
const applyWhyId = `${uid}-apply-why`;
const removeTitleId = `${uid}-rm-q`;
const removeBodyId = `${uid}-rm-b`;

type PickerChoice = SwitchChoice | { kind: 'imported'; row: SwlRow; key: string };

interface ImportedItem {
  key: string;
  row: SwlRow;
  state: RowState;
  differs: boolean;
  name: string;
  maker: string | null;
  tabId: string;
}

const entries = computed(() => perf.catalog ?? []);
const grouped = computed(() => makerTabs(entries.value));
const importedList = computed(() => perf.importedList);
const importedGroups = computed<{ id: string; label: string | null; items: ImportedItem[] }[]>(() => {
  const list = importedList.value;
  if (!list) return [];
  const base: ImportedItem[] = list.rows.map((row, idx) => {
    const d = ownRowDisplay(row);
    return {
      key: `imported:${row.id}:${row.rangeUm}:${row.coefficient}:${idx}`,
      row,
      state: rowState(row, list.kind),
      differs: differsFromShared(row),
      name: d.name,
      maker: d.maker,
      tabId: OTHER_TAB,
    };
  });
  return ownListTabs(base, (x) => x.row).map((tab) => ({
    id: tab.id,
    label: tab.label,
    items: tab.entries.map((item) => {
      item.tabId = tab.id;
      return item;
    }),
  }));
});
const importedItems = computed<ImportedItem[]>(() => importedGroups.value.flatMap((g) => g.items));
const importedTabItems = computed<TabItem[]>(() =>
  importedGroups.value.map((g) => ({ id: g.id, label: g.label ?? t('sw.groupOther'), count: g.items.length })),
);
const importedTabLabel = (id: string) => importedTabItems.value.find((x) => x.id === id)?.label ?? t('sw.groupOther');

const sharedMissing = computed(() => {
  if (perf.catalog) return sharedMissingFrom(perf.catalog);
  if (importedList.value) {
    const okIds = new Set(importedItems.value.filter((x) => x.state === 'ok').map((x) => x.row.id));
    if (okIds.size) {
      return sharedMissingFrom(null).filter((s) => !okIds.has(s.id));
    }
  }
  return sharedMissingFrom(null);
});
const rb = computed(() => rangeBounds(perf.catalog) ?? { min: READY_BOUNDS.rMin, max: READY_BOUNDS.rMax });
const cb = computed(() => coefBounds(perf.catalog) ?? { min: READY_BOUNDS.cMin, max: READY_BOUNDS.cMax });
const clampInt = (v: number, b: { min: number; max: number }) => Math.min(b.max, Math.max(b.min, Math.round(v)));
const mm = (um: number) => formatMm(um / 1000, 3);

const topTabs = computed<TabItem[]>(() => [
  {
    id: TOP_OWN,
    label: t('swl.tabOwn'),
    ...(perf.catalog
      ? { count: entries.value.length }
      : importedList.value
        ? { count: importedList.value.rows.length }
        : {}),
  },
  {
    id: TOP_SHARED,
    label: t('swl.tabShared'),
    count: sharedMissing.value.length + READY_SWITCHES.length + perf.customSwitches.length + 1,
  },
]);
const makerTabItems = computed<TabItem[]>(() =>
  grouped.value.map((g) => ({ id: g.id, label: g.label ?? t('sw.groupOther'), count: g.entries.length })),
);
const makerTabLabel = (id: string) => makerTabItems.value.find((x) => x.id === id)?.label ?? t('sw.groupOther');

// ---- Selected keys grouped by identity (§9.3)
const keyGroups = computed(() =>
  groupKeys(props.ids, (id) => perf.keySwitch(id), (ks) => identityOrder(ks, perf.catalog, importedList.value?.rows ?? null)),
);
const single = computed(() => keyGroups.value.length === 1);
const inUse = computed(() => new Map(keyGroups.value.map((g) => [g.key, g.ids.length] as const)));

const topTab = ref<TopTab>(TOP_OWN);
const makerTab = ref<string>(OTHER_TAB);
const chosen = ref<PickerChoice | null>(null);
const asking = ref(false);
const confirmingRemove = ref(false);
// A list from the server comes back at the next connection, so removing it would promise too much.
const removable = computed(() => importedList.value !== null && importedList.value.source !== 'server');
watch(removable, (can) => { if (!can) confirmingRemove.value = false; });
const running = ref(false);
const runningWhich = ref<'replaced' | 'notReplaced' | null>(null);
const keptPlan = shallowRef<GenericSwitchPlan | null>(null);
const opError = ref<SwitchOpTextResult | null>(null);
let askedIdsKey = '';
let askedProfile = -1;
let askedValuesRef: Record<number, Performance> | null = null;

/** The maker eyebrow on catalog tiles, only where the active tab does not already name that maker; never Unknown. */
const brandOf = (e: SwitchEntry) => {
  const b = switchBrand(e.id);
  return b && b !== makerTab.value ? b : null;
};

const importedBrandOf = (item: ImportedItem) => {
  const m = item.maker;
  return m && m.toLowerCase() !== makerTab.value.toLowerCase() ? m : null;
};

const importedLabel = (item: Pick<ImportedItem, 'name' | 'row'>) =>
  item.name || t('sw.unknownRow', { id: item.row.id });

function importedInUseCount(row: SwlRow): number {
  return inUse.value.get(`imported:${row.id}:${row.rangeUm}:${row.coefficient}`) ?? 0;
}

function defaultTabs(): { top: TopTab; maker: string } {
  const firstMaker = (perf.catalog ? grouped.value[0]?.id : importedGroups.value[0]?.id) || OTHER_TAB;
  const firstKnown = keyGroups.value.find(
    (g) => g.identity.kind === 'imported' || g.identity.kind === 'custom' || g.identity.kind === 'catalog',
  );
  if (firstKnown?.identity.kind === 'imported') {
    const r = firstKnown.identity.row;
    const match = importedItems.value.find(
      (x) => x.row.id === r.id && x.row.rangeUm === r.rangeUm && x.row.coefficient === r.coefficient,
    );
    return { top: TOP_OWN, maker: match?.tabId || firstMaker };
  }
  if (firstKnown?.identity.kind === 'custom') {
    const sh = findShared(firstKnown.identity.custom.uid);
    if (sh && findSwitch(perf.catalog, sh.id)) {
      return { top: TOP_OWN, maker: makerTabOf(grouped.value, sh.id) || firstMaker };
    }
    return { top: TOP_SHARED, maker: firstMaker };
  }
  if (firstKnown?.identity.kind === 'catalog') {
    if (findSwitch(perf.catalog, firstKnown.identity.entry.id)) {
      return { top: TOP_OWN, maker: makerTabOf(grouped.value, firstKnown.identity.entry.id) || firstMaker };
    }
    return { top: TOP_SHARED, maker: firstMaker };
  }
  return { top: TOP_OWN, maker: firstMaker };
}

function customLikeByUid(targetUid: string): CustomLike | null {
  if (targetUid === GENERIC_UID) return perf.genericEntry;
  const shared = findShared(targetUid);
  if (shared) return sharedToCustomLike(shared);
  const ready = findReadySwitch(targetUid);
  if (ready) return readyToCustomLike(ready);
  const user = perf.customSwitches.find((u) => u.uid === targetUid);
  if (user) return userToCustomLike(user);
  return null;
}

// ---- Dialog views: 'pick' | 'form' | 'import'
type ViewMode = 'pick' | 'form' | 'import';
const view = ref<ViewMode>('pick');
const formState = ref<{
  mode: 'new' | 'edit' | 'copy' | 'generic' | 'learn';
  entry?: CustomSwitch | null;
  copyFrom?: ReadySwitch | null;
  learn?: LearnSpec | null;
} | null>(null);
const importState = ref<{ fileName: string; result: ParsedPack } | null>(null);
const formDeleting = ref(false);

const dialogTitle = computed(() => {
  if (view.value === 'import') return t('csw.pkTitle');
  if (view.value === 'form' && formState.value) {
    if (formState.value.mode === 'generic') return t('csw.formGeneric');
    if (formState.value.mode === 'edit') return t('csw.formEdit');
    if (formState.value.mode === 'learn') return t('swl.learn');
    return t('csw.formNew');
  }
  return t('sw.pickTitle');
});

// ---- Element refs
const listRef = ref<HTMLElement | null>(null);
const ownBoxRef = ref<HTMLElement | null>(null);
const emptyRef = ref<HTMLElement | null>(null);
const customScrollRef = ref<HTMLElement | null>(null);
const customRadiosRef = ref<HTMLElement | null>(null);
const mineHeadingRef = ref<HTMLElement | null>(null);
const createBtnRef = ref<InstanceType<typeof Button> | null>(null);
const packBtnRef = ref<InstanceType<typeof Button> | null>(null);
const entryActBtnRef = ref<InstanceType<typeof Button> | null>(null);
const applyBtnRef = ref<InstanceType<typeof Button> | null>(null);
const askYesBtnRef = ref<InstanceType<typeof Button> | null>(null);
const formRef = ref<InstanceType<typeof CustomSwitchForm> | null>(null);
const importRef = ref<InstanceType<typeof SwitchPackImport> | null>(null);
const delBtnRef = ref<InstanceType<typeof Button> | null>(null);
const delCancelBtnRef = ref<InstanceType<typeof Button> | null>(null);
const importAddBtnRef = ref<InstanceType<typeof Button> | null>(null);
const importBackBtnRef = ref<InstanceType<typeof Button> | null>(null);

let returnFocusKind: 'create' | 'pack' | 'entry' | null = null;

// ---- Custom tab state (§4.4, §5)
const query = ref('');
const whyOpen = ref(false);
const packOpen = ref(false);
const atMax = computed(() => perf.customSwitches.length >= CUSTOM_SWITCH_MAX);

const foldedQuery = computed(() => foldText(query.value));
const searching = computed(() => Boolean(foldedQuery.value));
const matchesQuery = (maker: string, name: string, aka?: string) =>
  !foldedQuery.value || foldText(`${maker} ${name} ${aka ?? ''}`).includes(foldedQuery.value);
const catalogMatches = (e: SwitchEntry, q: string) => {
  const sh = sharedById(e.id);
  if (sh) return sharedMatches(sh, q);
  return foldText(`${switchBrand(e.id) ?? ''} ${switchName(e)} ${switchAka(e.id)} ${e.name}`).includes(q);
};

const ownOrdered = computed(() => grouped.value.flatMap((g) => g.entries));
const ownFiltered = computed(() =>
  foldedQuery.value ? ownOrdered.value.filter((e) => catalogMatches(e, foldedQuery.value)) : [],
);
const importedFiltered = computed(() =>
  foldedQuery.value
    ? importedItems.value.filter((item) => ownRowMatches(item.row, foldedQuery.value))
    : [],
);
const sharedFiltered = computed(() =>
  foldedQuery.value ? sharedMissing.value.filter((r) => sharedMatches(r, foldedQuery.value)) : sharedMissing.value,
);
const readyFiltered = computed(() => READY_SWITCHES.filter((r) => matchesQuery(r.maker, r.name, r.aka)));
const mineFiltered = computed(() => perf.customSwitches.filter((u) => matchesQuery(u.maker, u.name)));
const badFiltered = computed(() => INCOMPATIBLE_SWITCHES.filter((b) => matchesQuery(b.maker, b.name)));
const foundCount = computed(() =>
  ownFiltered.value.length + importedFiltered.value.length + sharedFiltered.value.length + readyFiltered.value.length + mineFiltered.value.length,
);
const noSearchMatch = computed(() =>
  searching.value
  && !ownFiltered.value.length
  && !importedFiltered.value.length
  && !sharedFiltered.value.length
  && !readyFiltered.value.length
  && !mineFiltered.value.length
  && !badFiltered.value.length,
);
const sharedSec = (title: string) => (searching.value ? `${t('swl.tabShared')} · ${title}` : title);

function sharedInUseCount(s: SharedSwitch): number {
  return (inUse.value.get(`custom:${s.uid}`) ?? 0) + (inUse.value.get(`catalog:${s.id}`) ?? 0);
}

watch(query, (rawNext, rawPrev) => {
  if (!open.value) return;
  const next = foldText(rawNext);
  const prev = foldText(rawPrev);
  asking.value = false;
  if (next) {
    if (!prev) {
      whyOpen.value = false;
      packOpen.value = false;
    }
    void nextTick(() => {
      if (customScrollRef.value) customScrollRef.value.scrollTop = 0;
    });
  } else if (prev) {
    const c = chosen.value;
    if (c?.kind === 'imported') {
      const match = importedItems.value.find((x) => x.key === c.key);
      topTab.value = TOP_OWN;
      makerTab.value = match?.tabId || importedGroups.value[0]?.id || OTHER_TAB;
    } else if (c?.kind === 'catalog' && findSwitch(perf.catalog, c.entry.id)) {
      topTab.value = TOP_OWN;
      makerTab.value = makerTabOf(grouped.value, c.entry.id) || grouped.value[0]?.id || OTHER_TAB;
    } else if (c?.kind === 'custom') {
      topTab.value = TOP_SHARED;
    }
  }
});

function toggleWhy() {
  if (running.value) return;
  whyOpen.value = !whyOpen.value;
  if (whyOpen.value) {
    packOpen.value = false;
    void nextTick(() => { if (customScrollRef.value) customScrollRef.value.scrollTop = 0; });
  }
}

function togglePack() {
  if (running.value) return;
  asking.value = false;
  packOpen.value = !packOpen.value;
  if (packOpen.value) {
    whyOpen.value = false;
    void nextTick(() => { if (customScrollRef.value) customScrollRef.value.scrollTop = 0; });
  }
}

function onSearchEsc(e: KeyboardEvent) {
  if (running.value) return;
  if (query.value !== '') {
    e.stopPropagation();
    query.value = '';
  }
}

// ---- Maker tab & shared tab roving tabindex (§4.5)
const shownCatalog = computed(() => grouped.value.find((g) => g.id === makerTab.value)?.entries ?? []);
const rovingCatalogId = computed(() => {
  const s = shownCatalog.value;
  const c = chosen.value;
  if (c?.kind === 'catalog' && s.some((e) => e.id === c.entry.id)) return c.entry.id;
  return (s.find((e) => inUse.value.has(`catalog:${e.id}`)) ?? s[0])?.id;
});

const shownImported = computed(() => importedGroups.value.find((g) => g.id === makerTab.value)?.items ?? []);
const selectableImported = computed(() => shownImported.value.filter((x) => x.state === 'ok'));
const rovingImportedKey = computed<string | undefined>(() => {
  const s = selectableImported.value;
  const c = chosen.value;
  if (c?.kind === 'imported' && s.some((x) => x.key === c.key)) return c.key;
  return (s.find((x) => importedInUseCount(x.row) > 0) ?? s[0])?.key;
});

type UsableRadioItem =
  | { key: string; kind: 'imported'; item: ImportedItem }
  | { key: string; kind: 'catalog'; entry: SwitchEntry }
  | { key: string; kind: 'custom'; uid: string; like: CustomLike };
const usableCustomItems = computed<UsableRadioItem[]>(() => [
  ...(searching.value
    ? importedFiltered.value
        .filter((x) => x.state === 'ok')
        .map((item) => ({ key: item.key, kind: 'imported' as const, item }))
    : []),
  ...(searching.value ? ownFiltered.value.map((e) => ({ key: `catalog:${e.id}`, kind: 'catalog' as const, entry: e })) : []),
  ...sharedFiltered.value.map((s) => ({ key: `custom:${s.uid}`, kind: 'custom' as const, uid: s.uid, like: sharedToCustomLike(s) })),
  ...readyFiltered.value.map((r) => ({ key: `custom:${r.uid}`, kind: 'custom' as const, uid: r.uid, like: readyToCustomLike(r) })),
  ...mineFiltered.value.map((u) => ({ key: `custom:${u.uid}`, kind: 'custom' as const, uid: u.uid, like: userToCustomLike(u) })),
  { key: `custom:${GENERIC_UID}`, kind: 'custom' as const, uid: GENERIC_UID, like: perf.genericEntry },
]);

const rovingCustomKey = computed<string | undefined>(() => {
  const items = usableCustomItems.value;
  const c = chosen.value;
  if (c) {
    const chosenKey = c.kind === 'imported' ? c.key : c.kind === 'catalog' ? `catalog:${c.entry.id}` : `custom:${c.custom.uid}`;
    if (items.some((x) => x.key === chosenKey)) return chosenKey;
  }
  const inUseMatch = items.find((x) => {
    if (x.kind === 'imported') return importedInUseCount(x.item.row) > 0;
    if (inUse.value.has(x.key)) return true;
    if (x.kind === 'custom') {
      const sh = findShared(x.uid);
      return sh ? inUse.value.has(`catalog:${sh.id}`) : false;
    }
    return false;
  });
  return (inUseMatch ?? items[0])?.key;
});

function selectImported(item: ImportedItem) {
  if (running.value || item.state !== 'ok') return;
  asking.value = false;
  keptPlan.value = null;
  opError.value = null;
  chosen.value = { kind: 'imported', row: item.row, key: item.key };
}

function selectCatalog(e: SwitchEntry) {
  if (running.value) return;
  asking.value = false;
  keptPlan.value = null;
  opError.value = null;
  chosen.value = { kind: 'catalog', entry: e };
}

function selectCustom(like: CustomLike) {
  if (running.value) return;
  asking.value = false;
  keptPlan.value = null;
  opError.value = null;
  chosen.value = { kind: 'custom', custom: like };
}

let skipNextMakerTabReset = false;
watch([topTab, makerTab], ([nextTop, nextMaker], [prevTop, prevMaker]) => {
  if (skipNextMakerTabReset && nextTop === prevTop && nextMaker !== prevMaker) {
    skipNextMakerTabReset = false;
    return;
  }
  skipNextMakerTabReset = false;
  if (running.value) return;
  asking.value = false;
  keptPlan.value = null;
  confirmingRemove.value = false;
});

watch(importedGroups, async (groups, prevGroups) => {
  if (!isGeneric.value) return;
  if (!groups.length) {
    confirmingRemove.value = false;
    if (chosen.value?.kind === 'imported' && !asking.value && !running.value) chosen.value = null;
    return;
  }
  // A first list opens at the same tab as the dialog does when the list is there already.
  const maker = prevGroups?.length === 0 ? defaultTabs().maker : makerTab.value;
  const nextMaker = groups.some((g) => g.id === maker) ? maker : groups[0].id;
  if (nextMaker !== makerTab.value) {
    skipNextMakerTabReset = true;
    makerTab.value = nextMaker;
  }
  // Empty own tab turned into a list while open: move focus off the vanished block into the list.
  if (
    prevGroups
    && prevGroups.length === 0
    && open.value
    && view.value === 'pick'
    && !searching.value
    && topTab.value === TOP_OWN
    && !asking.value
    && !running.value
  ) {
    const at = document.activeElement;
    const wasInEmpty = Boolean(emptyRef.value?.contains(at))
      || at === document.body
      || Boolean(at?.classList.contains('dlg__panel'));
    if (!wasInEmpty) return;
    await nextTick();
    if (!open.value || view.value !== 'pick' || searching.value || topTab.value !== TOP_OWN) return;
    (listRef.value?.querySelector<HTMLElement>('[tabindex="0"]')
      ?? ownBoxRef.value?.querySelector<HTMLElement>('.swp__subtabs [tabindex="0"], button'))?.focus();
  }
}, { flush: 'sync' });

watch(open, async (v) => {
  if (!v) {
    query.value = '';
    return;
  }
  view.value = 'pick';
  asking.value = false;
  keptPlan.value = null;
  opError.value = null;
  running.value = false;
  runningWhich.value = null;
  confirmingRemove.value = false;
  formState.value = null;
  importState.value = null;
  formDeleting.value = false;
  query.value = '';
  whyOpen.value = false;
  packOpen.value = false;

  const firstMaker = (perf.catalog ? grouped.value[0]?.id : importedGroups.value[0]?.id) || OTHER_TAB;
  if (props.learn) {
    topTab.value = TOP_SHARED;
    makerTab.value = firstMaker;
    chosen.value = null;
    formState.value = { mode: 'learn', learn: props.learn };
    view.value = 'form';
  } else if (props.initial?.uid) {
    topTab.value = TOP_SHARED;
    makerTab.value = firstMaker;
    const found = customLikeByUid(props.initial.uid);
    chosen.value = found ? { kind: 'custom', custom: found } : null;
  } else if (props.defaultCustom) {
    topTab.value = TOP_SHARED;
    makerTab.value = firstMaker;
    chosen.value = null;
  } else {
    chosen.value = null;
    const d = defaultTabs();
    topTab.value = d.top;
    makerTab.value = d.maker;
  }

  await nextTick();
  await nextTick(); // after Dialog's own first-focus
  if (view.value === 'form') {
    formRef.value?.focusInitial();
    return;
  }
  if (topTab.value === TOP_SHARED) {
    customRadiosRef.value?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  } else if (perf.catalog || importedList.value) {
    listRef.value?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  }
});

watch(() => device.connection, () => { open.value = false; });

// On generic boards, if selected keys, active profile, or key values change while the question is open (before running),
// return to the summary so the user reviews the updated plan (SWL-2d §1).
watch(
  () => [props.ids.join(','), device.activeProfile, perf.values] as const,
  ([idsKey, prof, vals]) => {
    if (!isGeneric.value || !asking.value || running.value) return;
    if (idsKey !== askedIdsKey || prof !== askedProfile || vals !== askedValuesRef) {
      asking.value = false;
      keptPlan.value = null;
    }
  },
);

// ---- Keyboard navigation inside maker and custom radiogroups
function onCatalogKey(e: KeyboardEvent) {
  if (running.value) return;
  const n = shownCatalog.value.length;
  if (!n) return;
  const c = chosen.value;
  const i = c?.kind === 'catalog' ? shownCatalog.value.findIndex((x) => x.id === c.entry.id) : -1;
  const cols = Math.max(1, (listRef.value ? getComputedStyle(listRef.value).gridTemplateColumns : '').split(' ').length);
  const from = i < 0 ? shownCatalog.value.findIndex((x) => x.id === rovingCatalogId.value) : i;
  let to: number;
  switch (e.key) {
    case 'ArrowRight': to = from + 1; break;
    case 'ArrowLeft': to = from - 1; break;
    case 'ArrowDown': to = from + cols; break;
    case 'ArrowUp': to = from - cols; break;
    case 'Home': to = 0; break;
    case 'End': to = n - 1; break;
    default: return;
  }
  e.preventDefault();
  to = ((to % n) + n) % n;
  selectCatalog(shownCatalog.value[to]);
  listRef.value?.querySelectorAll<HTMLElement>('.sw-opt')[to]?.focus();
}

function onImportedKey(e: KeyboardEvent) {
  if (running.value) return;
  const items = selectableImported.value;
  const n = items.length;
  if (!n) return;
  const c = chosen.value;
  const i = c?.kind === 'imported' ? items.findIndex((x) => x.key === c.key) : -1;
  const cols = Math.max(1, (listRef.value ? getComputedStyle(listRef.value).gridTemplateColumns : '').split(' ').length);
  const from = i < 0 ? Math.max(0, items.findIndex((x) => x.key === rovingImportedKey.value)) : i;
  let to: number;
  switch (e.key) {
    case 'ArrowRight': to = from + 1; break;
    case 'ArrowLeft': to = from - 1; break;
    case 'ArrowDown': to = from + cols; break;
    case 'ArrowUp': to = from - cols; break;
    case 'Home': to = 0; break;
    case 'End': to = n - 1; break;
    default: return;
  }
  e.preventDefault();
  to = ((to % n) + n) % n;
  const next = items[to];
  selectImported(next);
  listRef.value?.querySelector<HTMLElement>(`[data-ikey="${next.key}"]`)?.focus();
}

function onCustomKey(e: KeyboardEvent) {
  if (running.value) return;
  const items = usableCustomItems.value;
  const n = items.length;
  if (!n) return;
  const targetKey = (e.currentTarget as HTMLElement | null)?.dataset.rkey;
  const i = targetKey ? items.findIndex((x) => x.key === targetKey) : -1;
  const from = i >= 0 ? i : Math.max(0, items.findIndex((x) => x.key === rovingCustomKey.value));
  const grid = (e.currentTarget as HTMLElement | null)?.closest<HTMLElement>('.csw-grid');
  const cols = Math.max(1, (grid ? getComputedStyle(grid).gridTemplateColumns : '').split(' ').length);
  let to: number;
  switch (e.key) {
    case 'ArrowRight': to = from + 1; break;
    case 'ArrowLeft': to = from - 1; break;
    case 'ArrowDown': to = from + cols; break;
    case 'ArrowUp': to = from - cols; break;
    case 'Home': to = 0; break;
    case 'End': to = n - 1; break;
    default: return;
  }
  e.preventDefault();
  to = ((to % n) + n) % n;
  const next = items[to];
  if (next.kind === 'imported') selectImported(next.item);
  else if (next.kind === 'catalog') selectCatalog(next.entry);
  else selectCustom(next.like);
  customRadiosRef.value?.querySelector<HTMLElement>(`[data-rkey="${next.key}"]`)?.focus();
}

const removeBtnRef = ref<InstanceType<typeof Button> | null>(null);
const removeCancelRef = ref<InstanceType<typeof Button> | null>(null);
async function askRemove() {
  if (running.value) return;
  confirmingRemove.value = true;
  await nextTick();
  (removeCancelRef.value?.$el as HTMLElement | undefined)?.focus();
}
async function cancelRemove() {
  confirmingRemove.value = false;
  await nextTick();
  (removeBtnRef.value?.$el as HTMLElement | undefined)?.focus();
}

function confirmRemoveList() {
  const board = device.info?.boardIdHex;
  if (!board) return;
  confirmingRemove.value = false;
  if (chosen.value?.kind === 'imported') chosen.value = null;
  if (removeSwitchList(board)) {
    swl.clearIfUsedFor(board);
    useToast().show(t('swl.removed', { name: device.displayName }), 'info');
  }
}

function importedAria(item: ImportedItem): string {
  return [
    importedLabel(item),
    item.maker ?? t('sw.groupOther'),
    `${mm(item.row.rangeUm)} mm`,
    item.state !== 'ok' ? t('swl.rowOutside') : '',
    item.differs ? t('swl.rowDiffers') : '',
    t('swl.tabOwn'),
  ].filter(Boolean).join(', ');
}

// ---- Tile formatting helpers (§5.3, §5.7)
function catalogNameOrFallback(id: number, fallback: string): string {
  const e = findSwitch(perf.catalog, id) ?? sharedById(id);
  return e ? switchName(e) : fallback;
}

function ownSearchAria(e: SwitchEntry): string {
  return [switchName(e), switchBrand(e.id), `${mm(e.rangeMax)} mm`, t('swl.tabOwn')].filter(Boolean).join(', ');
}

function sharedAria(s: SharedSwitch): string {
  return [switchName(s), switchBrand(s.id), `${mm(s.rangeMax)} mm`, t('swl.sharedHead')].filter(Boolean).join(', ');
}

function badAria(b: IncompatibleSwitch): string {
  return isGeneric.value
    ? [b.name, b.maker, t('swl.badMeta'), t('swl.badHead')].filter(Boolean).join(', ')
    : [b.name, b.maker, t('csw.badMeta'), t('csw.badName')].filter(Boolean).join(', ');
}

function readySecondLine(r: ReadySwitch): string {
  const base = t('csw.like', { name: catalogNameOrFallback(r.curveFrom.id, r.curveFrom.name) });
  return r.confidence === 'low' ? `${base} · ${t('csw.lowTag')}` : base;
}

function userSecondLine(u: CustomSwitch): string {
  if (u.curve.kind === 'like') return t('csw.like', { name: catalogNameOrFallback(u.curve.id, u.curve.name) });
  if (u.curve.kind === 'travel') return t('csw.likeTravel');
  return t('csw.likeManual', { coef: u.coefficient });
}

function readyAria(r: ReadySwitch): string {
  return [r.name, r.maker, `${mm(r.travelUm)} mm`, readySecondLine(r), t('csw.readyName')].filter(Boolean).join(', ');
}

function userAria(u: CustomSwitch): string {
  return [u.name, u.maker, `${mm(u.travelUm)} mm`, userSecondLine(u), t('csw.mineName')].filter(Boolean).join(', ');
}

const genericSecondLine = computed(() => t('csw.likeManual', { coef: perf.genericEntry.coefficient }));
const genericAria = computed(() => [
  t('csw.generic'),
  t('csw.genericEyebrow'),
  `${mm(perf.genericEntry.rangeUm)} mm`,
  genericSecondLine.value,
  t('csw.genericName'),
].join(', '));

// ---- Chosen entry metadata & plan (§7.2–7.6)
const chosenShared = computed(() =>
  chosen.value?.kind === 'custom' ? (findShared(chosen.value.custom.uid) ?? null) : null,
);
const chosenReady = computed(() =>
  chosen.value?.kind === 'custom' ? (findReadySwitch(chosen.value.custom.uid) ?? null) : null,
);
const chosenUser = computed(() => {
  const c = chosen.value;
  return c?.kind === 'custom' ? (perf.customSwitches.find((u) => u.uid === c.custom.uid) ?? null) : null;
});
const chosenIsGeneric = computed(() =>
  chosen.value?.kind === 'custom' && chosen.value.custom.uid === GENERIC_UID,
);
const chosenColor = computed(() => chosenUser.value?.color ?? '');
const chosenDisplayName = computed(() => {
  if (!chosen.value) return '';
  if (chosen.value.kind === 'imported') return ownRowDisplay(chosen.value.row).name || t('sw.unknownRow', { id: chosen.value.row.id });
  if (chosen.value.kind === 'catalog') return switchName(chosen.value.entry);
  return chosenIsGeneric.value ? t('csw.generic') : chosen.value.custom.name;
});
const chosenEffectivePair = computed(() => {
  if (!chosen.value) return null;
  if (chosen.value.kind === 'imported') {
    return { rangeUm: chosen.value.row.rangeUm, coefficient: chosen.value.row.coefficient };
  }
  if (chosen.value.kind !== 'custom') return null;
  if (!perf.catalog) {
    return {
      rangeUm: Math.round(chosen.value.custom.rangeUm),
      coefficient: Math.round(chosen.value.custom.coefficient),
    };
  }
  return {
    rangeUm: clampInt(chosen.value.custom.rangeUm, rb.value),
    coefficient: clampInt(chosen.value.custom.coefficient, cb.value),
  };
});

const chosenToastName = computed(() => {
  if (!chosen.value) return '';
  if (chosen.value.kind === 'custom') return customSwitchName(chosen.value.custom);
  return chosenDisplayName.value;
});

function isValidFwTripleVal(p: Performance): boolean {
  return Number.isInteger(p.axisV2Id) && p.axisV2Id >= FW_AXIS.idMin && p.axisV2Id <= 0xffff
    && Number.isInteger(p.axisRangeMax) && p.axisRangeMax >= FW_AXIS.rangeMin && p.axisRangeMax <= FW_AXIS.rangeMax
    && Number.isInteger(p.axisCoefficient) && p.axisCoefficient >= FW_AXIS.coefMin && p.axisCoefficient <= 0xffff;
}

function isValidListRCVal(r: number, c: number): boolean {
  return Number.isInteger(r) && r >= SWITCH_BOUNDS.rangeMin && r <= SWITCH_BOUNDS.rangeMax
    && Number.isInteger(c) && c >= SWITCH_BOUNDS.coefMin && c <= SWITCH_BOUNDS.coefMax;
}

function alreadyNamedWith(id: number, targetUid: string): boolean {
  if (perf.assignments[id] === targetUid) return true;
  const ks = perf.keySwitch(id);
  if (!ks) return false;
  if (ks.kind === 'custom' && ks.custom.uid === targetUid) return true;
  if (ks.kind === 'catalog') {
    const sh = findShared(targetUid);
    if (sh && sh.id === ks.entry.id) return true;
  }
  // The row of the own list is this switch under the maker's name for this keyboard.
  if (ks.kind === 'imported') {
    const sh = findShared(targetUid);
    if (sh && sh.id === ks.row.id && sh.rangeMax === ks.row.rangeUm && sh.coefficient === ks.row.coefficient) return true;
  }
  return false;
}

const genericGoal = computed<GenericSwitchGoal | null>(() => {
  if (!isGeneric.value || !chosen.value) return null;
  if (chosen.value.kind === 'custom') {
    return {
      origin: 'list',
      rangeUm: Math.round(chosen.value.custom.rangeUm),
      coefficient: Math.round(chosen.value.custom.coefficient),
      assign: chosen.value.custom.uid,
    };
  }
  if (chosen.value.kind === 'imported') {
    const row = chosen.value.row;
    const sh = sharedById(row.id);
    const assign = sh && sh.rangeMax === row.rangeUm && sh.coefficient === row.coefficient ? sh.uid : null;
    return { origin: 'list', rangeUm: row.rangeUm, coefficient: row.coefficient, assign };
  }
  return null;
});

const genericPlan = computed<GenericSwitchPlan | null>(() => {
  if (!isGeneric.value || !genericGoal.value) return null;
  return perf.planGenericSwitch(props.ids, genericGoal.value);
});

const genericGlobalRefusal = computed<GenericSwitchPlanRefusal | null>(() => {
  if (!isGeneric.value) return null;
  if (device.switchKind !== 'free') return 'switchKind';
  if (genericPlan.value) return genericPlan.value.refusal;
  const probe = perf.planGenericSwitch(props.ids, {
    origin: 'list',
    rangeUm: SWITCH_BOUNDS.rangeMin,
    coefficient: SWITCH_BOUNDS.coefMin,
    assign: null,
  });
  return probe.refusal && probe.refusal !== 'noKeys' ? probe.refusal : null;
});

/** Rename-only on generic: every chosen key is `same` and goal has an `assign` not on all of them (0 HID, works even when writes are off/refused). */
const genericRenameIds = computed<number[]>(() => {
  if (!isGeneric.value) return [];
  const goal = genericGoal.value;
  if (!goal || goal.origin !== 'list' || !goal.assign) return [];
  if (!serialReadable(device.info?.serialHex)) return [];
  const uniqueIds = [...new Set(props.ids)].filter((id) => Number.isInteger(id)).sort((a, b) => a - b);
  if (!uniqueIds.length) return [];
  if (!isValidListRCVal(goal.rangeUm, goal.coefficient)) return [];
  for (const id of uniqueIds) {
    const cur = perf.values[id];
    if (!cur || !isValidFwTripleVal(cur) || !isKnownMode(cur.mode)) return [];
    if (cur.axisRangeMax !== goal.rangeUm || cur.axisCoefficient !== goal.coefficient) return [];
  }
  return uniqueIds.filter((id) => !alreadyNamedWith(id, goal.assign!));
});
const isGenericRenameOnly = computed(() => genericRenameIds.value.length > 0);
const genericApplyOn = computed(() =>
  isGeneric.value
  && device.switchKind === 'free'
  && !isGenericRenameOnly.value
  && Boolean(genericPlan.value && genericPlan.value.refusal === null && genericPlan.value.keys.length > 0),
);
const genericShownPlan = computed(() =>
  asking.value || running.value ? (keptPlan.value ?? genericPlan.value) : genericPlan.value,
);
const genericRefusal = computed<GenericSwitchPlanRefusal | null>(() => {
  if (!isGeneric.value || isGenericRenameOnly.value || genericApplyOn.value) return null;
  if (device.switchKind !== 'free') return 'switchKind';
  if (genericPlan.value) return genericPlan.value.refusal;
  return genericGlobalRefusal.value;
});
const genericWhyText = computed<string | null>(() => {
  const r = genericRefusal.value;
  if (!r) return null;
  return genericPlanRefusalText(r, {
    boardName: device.displayName,
    switchKind: device.switchKind,
    switchName: chosenDisplayName.value,
    leftOut: genericPlan.value?.leftOut,
  });
});
const genericNoKeysLeftOut = computed(() => {
  if (genericRefusal.value !== 'noKeys' || !genericPlan.value) return [];
  const lo = genericPlan.value.leftOut;
  if (lo.length > 0 && (lo.every((x) => x.why === 'same') || lo.every((x) => x.why === 'range'))) return [];
  return summarizeLeftOut(lo);
});
const genericLowered = computed(() =>
  genericShownPlan.value ? summarizeLowered(genericShownPlan.value.keys) : { act: 0, other: 0, maxMm: '' },
);
const genericDeeper = computed(() => {
  const keys = genericShownPlan.value?.keys ?? [];
  const deeper = keys.filter((k) => k.deeper);
  if (!deeper.length) return null;
  return { n: deeper.length, mm: formatUmMm3(Math.min(...deeper.map((k) => k.to.rangeUm))) };
});
const genericLeftOut = computed(() =>
  genericShownPlan.value ? summarizeLeftOut(genericShownPlan.value.leftOut) : [],
);
const activeBaseline = computed(() =>
  isGeneric.value && mkbw.value ? mkbw.value.getBaseline(device.activeProfile) : null,
);
const genericNoSerialAllUnknown = computed(() => {
  const p = genericShownPlan.value;
  if (!isGeneric.value || !p || !p.noSerial || p.refusal !== null || !p.keys.length) return false;
  const knownRows: KnownSwitchRow[] = (perf.importedList?.rows ?? [])
    .map((r) => ({ id: r.id, rangeMax: r.rangeUm, coefficient: r.coefficient }));
  const afterByCell = new Map<string, Performance>();
  for (const k of device.keys) {
    const cur = perf.values[k.id] ?? perf.boardValueOf(k.id) ?? mkbw.value?.profilePerfOf(p.profile, k.row, k.col);
    if (cur) afterByCell.set(`${k.row},${k.col}`, cur);
  }
  for (const pk of p.keys) {
    const k = device.keys[pk.id];
    if (!k) continue;
    afterByCell.set(`${k.row},${k.col}`, {
      ...pk.expected,
      axisV2Id: pk.to.axisV2Id,
      axisRangeMax: pk.to.rangeUm,
      axisCoefficient: pk.to.coefficient,
    });
  }
  return !hasKnownSwitchTriple(afterByCell, knownRows);
});

const plan = computed(() => (!isGeneric.value && chosen.value && chosen.value.kind !== 'imported' ? perf.planSwitch(chosen.value, props.ids) : null));
const hasAction = computed(() =>
  isGeneric.value
    ? (isGenericRenameOnly.value || genericApplyOn.value)
    : Boolean(plan.value && (plan.value.write > 0 || plan.value.rename > 0)),
);
const isRenameOnly = computed(() =>
  isGeneric.value
    ? isGenericRenameOnly.value
    : Boolean(plan.value && plan.value.write === 0 && plan.value.rename > 0),
);
const applyDisabled = computed(() => running.value || !hasAction.value);

/** sw.clampOther counts every key with a clamped field other than its actuation field (even if also in sw.clampAct). */
const clampLines = computed(() => {
  if (!plan.value) return { act: 0, other: 0 };
  const act = new Set<number>();
  const other = new Set<number>();
  for (const c of plan.value.clamped) {
    const v = perf.values[c.id];
    const rt = v ? isRtMode(v.mode) : false;
    if (c.field === (rt ? 'rtFirstTouch' : 'normalPress')) act.add(c.id);
    // In Standard mode the firmware ties normalRelease to normalPress: only count it as actuation when tied.
    else if (!rt && c.field === 'normalRelease' && v && Math.abs(v.normalRelease - v.normalPress) < 0.0005) act.add(c.id);
    else other.add(c.id);
  }
  return { act: act.size, other: other.size };
});
const limit = computed(() => (plan.value ? formatMm(plan.value.limitMm, 3) : ''));

const fromGroup = computed<KeyGroup | null>(() => keyGroups.value[0] ?? null);
const fromSwatch = computed(() => swatchForKeySwitch(fromGroup.value?.identity, perf.customSwitches));
const fromName = computed(() => {
  const g = fromGroup.value;
  if (!g) return t('sw.unknown');
  switch (g.identity.kind) {
    case 'imported': return ownRowDisplay(g.identity.row).name || t('sw.unknown');
    case 'catalog': return switchName(g.identity.entry);
    case 'custom': return g.identity.custom.uid === GENERIC_UID ? t('csw.generic') : g.identity.custom.name;
    case 'unnamed': return t('csw.unnamed');
    case 'lost': return t('csw.lost');
    case 'unknown': return t('sw.unknown');
  }
});

const customSummaryLines = computed<string[]>(() => {
  const pair = chosenEffectivePair.value;
  if (!chosen.value || chosen.value.kind !== 'custom' || !pair) return [];
  const v = { um: pair.rangeUm, coef: pair.coefficient };
  if (chosenIsGeneric.value) {
    return [t('csw.sumGeneric', { ...v, mm: mm(pair.rangeUm) }), t('csw.genericNote')];
  }
  const twin = entries.value.find((e) => e.rangeMax === pair.rangeUm && e.coefficient === pair.coefficient);
  if (twin) return [t('csw.sumSame', { ...v, name: switchName(twin) })];
  if (chosenShared.value) {
    return [t('swl.sharedHead'), t('csw.writes', v)];
  }
  if (chosenReady.value) {
    return [t('csw.sumLike', { ...v, name: catalogNameOrFallback(chosenReady.value.curveFrom.id, chosenReady.value.curveFrom.name) })];
  }
  if (chosenUser.value) {
    if (chosenUser.value.curve.kind === 'like') {
      return [t('csw.sumLike', { ...v, name: catalogNameOrFallback(chosenUser.value.curve.id, chosenUser.value.curve.name) })];
    }
    return [t(chosenUser.value.curve.kind === 'travel' ? 'csw.sumTravel' : 'csw.sumManual', v)];
  }
  return [t('csw.sumManual', v)];
});

const genericChosenLines = computed<string[]>(() => {
  const pair = chosenEffectivePair.value;
  if (!chosen.value || !pair) return [];
  const rc = t('csw.metaUnnamed', { mm: mm(pair.rangeUm), coef: pair.coefficient });
  if (chosen.value.kind === 'imported') {
    const maker = ownRowDisplay(chosen.value.row).maker ?? t('sw.groupOther');
    const lines = [`${maker} · ${rc}`];
    if (differsFromShared(chosen.value.row)) lines.push(t('swl.rowDiffers'));
    return lines;
  }
  if (chosen.value.kind !== 'custom') return [];
  if (chosenShared.value) return [`${t('swl.sharedHead')} · ${rc}`];
  if (chosenReady.value) return [`${readySecondLine(chosenReady.value)} · ${rc}`];
  if (chosenUser.value) return [`${userSecondLine(chosenUser.value)} · ${rc}`];
  if (chosenIsGeneric.value) return [rc, t('csw.genericNote')];
  return [rc];
});

function readyNoteText(r: ReadySwitch, n: ReadyNote): string {
  switch (n) {
    case 'multiMagnet': return t('csw.nMulti');
    case 'polarityUnknown': return t('csw.nPolarity');
    case 'lowConfidence': return t('csw.nLow');
    case 'samePart': return t('csw.nSamePart', { name: catalogNameOrFallback(r.curveFrom.id, r.curveFrom.name) });
    case 'rangeClamped': return t('csw.nClamped', { mm: mm(r.travelUm), max: mm(rb.value.max) });
    case 'travelConflict': {
      const list = [r.travelUm, ...(r.travelAlt ?? [])].map((u) => String(+(u / 1000).toFixed(3))).join(' / ');
      return t('csw.nConflict', { list, mm: mm(r.travelUm) });
    }
  }
}

const fallbackName = computed(() => {
  const id = plan.value?.fallbackId;
  if (id == null) return '';
  const e = findSwitch(perf.catalog, id) ?? sharedById(id);
  return e ? switchName(e) : String(id);
});

const applyLabel = computed(() => {
  if (!hasAction.value) return t('sw.applyBare');
  if (isGeneric.value) {
    if (isGenericRenameOnly.value) return t('csw.renameApply', { n: genericRenameIds.value.length });
    return t('sw.apply', { n: genericPlan.value?.keys.length ?? 0 });
  }
  if (!plan.value) return t('sw.applyBare');
  if (isRenameOnly.value) return t('csw.renameApply', { n: plan.value.rename });
  return t('sw.apply', { n: plan.value.write });
});

function onDownloadBackup() {
  const b = activeBaseline.value;
  if (b) downloadBaselineBackup(device.activeProfile, b);
}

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

// ---- Apply & swap question (§7.5, §7.6, §7.8, SWL-2d §1)
function finishApplyResult(res: ApplySwitchResult, alreadyUncal: boolean) {
  if (res.status === 'renamed') {
    open.value = false;
    useToast().show(t('csw.renamed', { n: res.renamed, name: res.name }), 'success');
    emit('applied');
    return;
  }
  if (res.status === 'applied') {
    open.value = false;
    const msgText = res.marked
      ? t('sw.appliedMarked', { n: res.written, name: res.name })
      : res.idNew > 0 || alreadyUncal
        ? t('sw.appliedUncal', { n: res.written, name: res.name })
        : t('sw.applied', { n: res.written, name: res.name });
    useToast().show(msgText, 'success');
    emit('applied');
  }
}

async function onApplyClick() {
  if (isGeneric.value) {
    if (running.value) return;
    if (isGenericRenameOnly.value && genericGoal.value?.origin === 'list' && genericGoal.value.assign) {
      const renameIds = [...genericRenameIds.value];
      const assign = genericGoal.value.assign;
      const beforeMap: Record<number, string | null> = {};
      const afterMap: Record<number, string | null> = {};
      for (const id of renameIds) {
        beforeMap[id] = perf.assignments[id] ?? null;
        afterMap[id] = assign;
      }
      const name = chosenToastName.value;
      const nameMsg: StoredMessage = chosenIsGeneric.value && chosen.value?.kind === 'custom'
        ? msg('csw.genericLabel', { mm: formatUmMm3(chosen.value.custom.rangeUm) })
        : { raw: name };
      perf.updateBoardAssignments(afterMap);
      history.push({
        labelMsg: msg('perf.switchLabel', { name: nameMsg, n: renameIds.length }),
        undo: () => perf.updateBoardAssignments(beforeMap),
        redo: () => perf.updateBoardAssignments(afterMap),
      });
      open.value = false;
      useToast().show(t('csw.renamed', { n: renameIds.length, name }), 'success');
      emit('applied');
      return;
    }
    if (!genericApplyOn.value || !genericPlan.value) return;
    opError.value = null;
    keptPlan.value = genericPlan.value;
    askedIdsKey = props.ids.join(',');
    askedProfile = device.activeProfile;
    askedValuesRef = perf.values;
    asking.value = true;
    await nextTick();
    (askYesBtnRef.value?.$el as HTMLElement | undefined)?.focus();
    return;
  }
  const choice = chosen.value;
  const p = plan.value;
  if (!choice || choice.kind === 'imported' || !p || !hasAction.value || !device.boardAllowed) return;
  const alreadyUncal = p.keys.some((id) => perf.uncalibrated.includes(id));
  const res = perf.applySwitch(choice, props.ids);
  if (res.status === 'question') {
    asking.value = true;
    await nextTick();
    (askYesBtnRef.value?.$el as HTMLElement | undefined)?.focus();
    return;
  }
  finishApplyResult(res, alreadyUncal);
}

async function answerAsk(answer: 'replaced' | 'notReplaced') {
  if (isGeneric.value) {
    if (running.value) return;
    const planToRun = keptPlan.value;
    if (!planToRun) return;
    const hadPriorWrote = Object.values(mkbw.value?.switchRecord ?? {}).some((c) => c.wrote.length > 0);
    const toastName = chosenToastName.value;
    running.value = true;
    runningWhich.value = answer;
    opError.value = null;
    try {
      const res = await perf.applyGenericSwitch(planToRun, { replaced: answer === 'replaced' });
      if (res.ok) {
        if (
          planToRun.goal.origin === 'list'
          && planToRun.goal.assign
          && serialReadable(device.info?.serialHex)
        ) {
          const sameChanges: Record<number, string | null> = {};
          for (const lo of planToRun.leftOut) {
            if (lo.why === 'same' && !alreadyNamedWith(lo.id, planToRun.goal.assign)) {
              sameChanges[lo.id] = planToRun.goal.assign;
            }
          }
          if (Object.keys(sameChanges).length) perf.updateBoardAssignments(sameChanges);
        }
        const out = switchOpText(res, {
          kind: 'change',
          switchName: toastName,
          firstWriteForBoard: !hadPriorWrote,
        });
        asking.value = false;
        keptPlan.value = null;
        open.value = false;
        useToast().show(out.text, 'success');
        emit('applied');
      } else {
        const stopped = Boolean(mkbw.value && (mkbw.value.boardStop !== null || mkbw.value.sessionStop !== null));
        const out = switchOpText(res, {
          kind: 'change',
          switchName: toastName,
          boardName: device.displayName,
          switchKind: device.switchKind,
          stopped,
        });
        if (out.showRecovery) dropStopToast(res);
        if (open.value && !gone) opError.value = out;
        // The page was left (browser Back) and took the dialog with it: the toast tells it.
        else useToast().show(out.text, 'error', undefined, out.showRecovery ? recoveryToastAction() : undefined);
        asking.value = false;
        keptPlan.value = null;
      }
    } finally {
      running.value = false;
      runningWhich.value = null;
    }
    return;
  }
  const choice = chosen.value;
  const p = plan.value;
  if (!choice || choice.kind === 'imported' || !p || !device.boardAllowed) return;
  const alreadyUncal = p.keys.some((id) => perf.uncalibrated.includes(id));
  const res = perf.applySwitch(choice, props.ids, answer);
  asking.value = false;
  finishApplyResult(res, alreadyUncal);
}

async function cancelAsk() {
  if (running.value) return;
  asking.value = false;
  keptPlan.value = null;
  await nextTick();
  (applyBtnRef.value?.$el as HTMLElement | undefined)?.focus();
}

// ---- Sub-views: Form & Switch Pack Import (§5.7, §6)
function assignedCount(targetUid: string | undefined): number {
  if (!targetUid) return 0;
  return Object.values(perf.assignments).filter((u) => u === targetUid).length;
}

const formInUseCount = computed(() => {
  if (!formState.value) return 0;
  if (formState.value.mode === 'generic') return assignedCount(GENERIC_UID);
  if (formState.value.mode === 'edit') return assignedCount(formState.value.entry?.uid);
  return 0;
});

function openNewForm() {
  if (running.value || atMax.value) return;
  asking.value = false;
  returnFocusKind = 'create';
  formDeleting.value = false;
  formState.value = { mode: 'new' };
  view.value = 'form';
}

function openEditForm(u: CustomSwitch) {
  if (running.value) return;
  asking.value = false;
  returnFocusKind = 'entry';
  formDeleting.value = false;
  formState.value = { mode: 'edit', entry: u };
  view.value = 'form';
}

function openCopyForm(r: ReadySwitch) {
  if (running.value) return;
  asking.value = false;
  returnFocusKind = 'entry';
  formDeleting.value = false;
  formState.value = { mode: 'copy', copyFrom: r };
  view.value = 'form';
}

function openGenericForm() {
  if (running.value) return;
  asking.value = false;
  returnFocusKind = 'entry';
  formDeleting.value = false;
  formState.value = { mode: 'generic' };
  view.value = 'form';
}

async function closeForm() {
  if (formState.value?.mode === 'learn') {
    open.value = false;
    return;
  }
  view.value = 'pick';
  formState.value = null;
  formDeleting.value = false;
  await nextTick();
  if (returnFocusKind === 'create') (createBtnRef.value?.$el as HTMLElement | undefined)?.focus();
  else if (returnFocusKind === 'entry') {
    const act = entryActBtnRef.value?.$el as HTMLElement | undefined;
    if (act) act.focus();
    else customRadiosRef.value?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  }
}

async function onSaveCustom(saved: CustomSwitch) {
  if (!perf.saveCustomSwitch(saved)) return;
  useToast().show(t('csw.saved', { name: saved.name }), 'success');
  view.value = 'pick';
  formState.value = null;
  formDeleting.value = false;
  topTab.value = TOP_SHARED;
  query.value = '';
  chosen.value = { kind: 'custom', custom: userToCustomLike(saved) };
  await nextTick();
  const tile = customRadiosRef.value?.querySelector<HTMLElement>(`[data-uid="${saved.uid}"]`);
  tile?.focus();
}

async function onSaveGeneric(rangeUm: number) {
  perf.setGenericRange(rangeUm);
  useToast().show(t('csw.genericSaved', { mm: mm(perf.genericEntry.rangeUm) }), 'success');
  view.value = 'pick';
  formState.value = null;
  formDeleting.value = false;
  topTab.value = TOP_SHARED;
  query.value = '';
  chosen.value = { kind: 'custom', custom: perf.genericEntry };
  await nextTick();
  customRadiosRef.value?.querySelector<HTMLElement>(`[data-uid="${GENERIC_UID}"]`)?.focus();
}

async function onDeleteCustom(targetUid: string) {
  const name = formState.value?.entry?.name ?? '';
  perf.deleteCustomSwitch(targetUid);
  useToast().show(t('csw.deleted', { name }), 'success');
  view.value = 'pick';
  formState.value = null;
  formDeleting.value = false;
  chosen.value = null;
  await nextTick();
  customRadiosRef.value?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
}

async function onDeleteStateChange(isDel: boolean) {
  formDeleting.value = isDel;
  await nextTick();
  if (isDel) (delCancelBtnRef.value?.$el as HTMLElement | undefined)?.focus();
  else (delBtnRef.value?.$el as HTMLElement | undefined)?.focus();
}

// ---- Switch pack import (§6.7)
async function onPackImported(payload: { fileName: string; result: ParsedPack }) {
  asking.value = false;
  returnFocusKind = 'pack';
  packOpen.value = false;
  importState.value = payload;
  view.value = 'import';
  await nextTick();
  if (payload.result.ok) (importAddBtnRef.value?.$el as HTMLElement | undefined)?.focus();
  else (importBackBtnRef.value?.$el as HTMLElement | undefined)?.focus();
}

const importAddCount = computed(() => importRef.value?.addEntries.length ?? 0);

async function closeImport() {
  view.value = 'pick';
  importState.value = null;
  await nextTick();
  (packBtnRef.value?.$el as HTMLElement | undefined)?.focus();
}

async function confirmImport() {
  const list = importRef.value?.addEntries ?? [];
  if (!list.length) return;
  const toAdd: CustomSwitch[] = list.map((e) => ({
    uid: newCustomUid(),
    name: e.name,
    maker: e.maker,
    travelUm: e.travelUm,
    rangeUm: e.rangeUm,
    coefficient: e.coefficient,
    curve: e.curve,
    color: e.color,
    note: e.note,
  }));
  const added = perf.addCustomSwitches(toAdd);
  useToast().show(t('csw.pkAdded', { n: added }), 'success');
  view.value = 'pick';
  importState.value = null;
  packOpen.value = false;
  topTab.value = TOP_SHARED;
  chosen.value = null;
  query.value = '';
  await nextTick();
  if (customScrollRef.value && mineHeadingRef.value) {
    customScrollRef.value.scrollTop = Math.max(0, mineHeadingRef.value.offsetTop - customScrollRef.value.offsetTop - 4);
  }
  customRadiosRef.value?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
}

// ---- Esc interception inside sub-views and swap question (stops Dialog from closing, §6.6, §6.7, §7.5)
function onInnerEscape(e: KeyboardEvent) {
  if (e.defaultPrevented) return;
  if (running.value) {
    e.stopPropagation();
    return;
  }
  if (view.value === 'form') {
    e.stopPropagation();
    if (formDeleting.value) formRef.value?.cancelDelete();
    else void closeForm();
    return;
  }
  if (view.value === 'import') {
    e.stopPropagation();
    void closeImport();
    return;
  }
  if (confirmingRemove.value) {
    e.stopPropagation();
    void cancelRemove();
    return;
  }
  if (asking.value) {
    e.stopPropagation();
    void cancelAsk();
  }
}
</script>

<template>
  <Dialog v-model:open="open" :title="dialogTitle" :width="800" :locked="running">
    <!-- Form view (§5.7, §6, SWL) -->
    <div v-if="view === 'form' && formState" class="swp swp--sub" @keydown.escape="onInnerEscape">
      <CustomSwitchForm
        ref="formRef"
        :mode="formState.mode"
        :entry="formState.entry"
        :copy-from="formState.copyFrom"
        :learn="formState.learn"
        :catalog="entries"
        :existing="perf.customSwitches"
        :in-use-count="formInUseCount"
        :generic-range-um="perf.genericEntry.rangeUm"
        @save-custom="onSaveCustom"
        @save-generic="onSaveGeneric"
        @delete="onDeleteCustom"
        @delete-state-change="onDeleteStateChange"
      />
    </div>

    <!-- Switch pack import view (§6.7) -->
    <div v-else-if="view === 'import' && importState" class="swp swp--sub" @keydown.escape="onInnerEscape">
      <SwitchPackImport ref="importRef" :file-name="importState.fileName" :parsed="importState.result" />
    </div>

    <!-- Main picker view -->
    <div v-else class="swp" @keydown.escape="onInnerEscape">
      <p class="swp__for"><b>{{ t('sw.forKeys', { n: ids.length }) }}</b><template v-if="!isGeneric"> · {{ t('sw.forBoard') }}</template></p>
      <div class="swp__search-row">
        <label class="csw-search">
          <IconSearch :size="15" aria-hidden="true" />
          <input
            v-model="query"
            type="search"
            class="csw-search__in"
            :disabled="running"
            :placeholder="t('csw.search')"
            :aria-label="t('csw.search')"
            autocomplete="off"
            spellcheck="false"
            @keydown.escape="onSearchEsc"
          >
        </label>
      </div>
      <div v-if="searching" class="swp__found" role="status" data-testid="search-status">
        <span v-if="noSearchMatch" class="csw-nomatch">{{ t('csw.noMatch', { q: query.trim() }) }}</span>
        <template v-else-if="foundCount > 0">{{ t('swl.found', { n: foundCount }) }}</template>
      </div>
      <div v-else class="swp__toptabs">
        <Tabs v-model="topTab" :items="topTabs" :label="t('sw.pickTitle')" />
      </div>

      <!-- "This keyboard" tab -->
      <template v-if="!searching && topTab === TOP_OWN">
        <div v-if="perf.catalog" class="swp__ownbox">
          <SwitchListResult v-if="swl.result" />
          <div class="swp__subtabs">
            <Tabs v-model="makerTab" :items="makerTabItems" :label="t('sw.groups')" />
          </div>
          <div ref="listRef" class="swp__list" role="radiogroup" :aria-label="makerTabLabel(makerTab)">
            <button
              v-for="e in shownCatalog"
              :key="e.id"
              type="button"
              role="radio"
              class="sw-opt"
              :aria-checked="chosen?.kind === 'catalog' && chosen.entry.id === e.id"
              :tabindex="e.id === rovingCatalogId ? 0 : -1"
              @click="selectCatalog(e)"
              @keydown="onCatalogKey"
            >
              <SwitchSwatch :color="e.color" :id="e.id" />
              <span class="sw-opt__text">
                <span v-if="brandOf(e)" class="sw-opt__brand">{{ brandOf(e) }}</span>
                <span class="sw-opt__name" :title="switchName(e)">{{ switchName(e) }}</span>
                <span class="sw-opt__meta">
                  <span class="sw-opt__mm">{{ mm(e.rangeMax) }}<small>mm</small></span>
                  <span v-if="inUse.get(`catalog:${e.id}`)" class="sw-opt__tag">
                    {{ single ? t('sw.inUse') : t('sw.keys', { n: inUse.get(`catalog:${e.id}`)! }) }}
                  </span>
                </span>
              </span>
            </button>
          </div>
        </div>
        <div v-else-if="importedList" ref="ownBoxRef" class="swp__ownbox" data-testid="swl-own-imported">
          <SwitchListResult v-if="swl.result" />
          <div class="swp__ownbar">
            <div class="swp__subtabs swp__subtabs--grow">
              <Tabs v-model="makerTab" :items="importedTabItems" :label="t('sw.groups')" />
            </div>
            <Button
              v-if="removable && !confirmingRemove"
              ref="removeBtnRef"
              variant="ghost"
              size="sm"
              :icon="IconTrash"
              class="csw-danger-ghost"
              data-testid="swl-remove-btn"
              @click="askRemove"
            >{{ t('swl.removeList') }}</Button>
          </div>
          <div
            v-if="removable && confirmingRemove"
            class="swp__remove-ask"
            role="alertdialog"
            :aria-labelledby="removeTitleId"
            :aria-describedby="removeBodyId"
            data-testid="swl-remove-confirm"
          >
            <div class="swp__remove-text">
              <b :id="removeTitleId">{{ t('swl.removeTitle', { name: device.displayName }) }}</b>
              <span :id="removeBodyId">{{ t('swl.removeBody') }}</span>
            </div>
            <div class="swp__remove-btns">
              <Button ref="removeCancelRef" variant="secondary" size="sm" data-testid="swl-remove-cancel" @click="cancelRemove">{{ t('sw.cancel') }}</Button>
              <Button variant="danger" size="sm" data-testid="swl-remove-confirm-btn" @click="confirmRemoveList">{{ t('csw.delete') }}</Button>
            </div>
          </div>
          <div ref="listRef" class="swp__list" role="radiogroup" :aria-label="importedTabLabel(makerTab)">
            <button
              v-for="item in shownImported"
              :key="item.key"
              type="button"
              role="radio"
              class="sw-opt"
              :data-ikey="item.key"
              :data-swl-id="item.row.id"
              :aria-checked="item.state === 'ok' && chosen?.kind === 'imported' && chosen.key === item.key"
              :aria-disabled="item.state !== 'ok' ? 'true' : undefined"
              :aria-label="importedAria(item)"
              :tabindex="item.state === 'ok' && item.key === rovingImportedKey ? 0 : -1"
              @click="selectImported(item)"
              @keydown="onImportedKey"
            >
              <SwitchSwatch v-bind="swatchForOwnRow(item.row)" />
              <span class="sw-opt__text">
                <span v-if="importedBrandOf(item)" class="sw-opt__brand">{{ importedBrandOf(item) }}</span>
                <span class="sw-opt__name" :title="importedLabel(item)">{{ importedLabel(item) }}</span>
                <span class="sw-opt__meta">
                  <span class="sw-opt__mm">{{ mm(item.row.rangeUm) }}<small>mm</small></span>
                  <span v-if="importedInUseCount(item.row)" class="sw-opt__tag">
                    {{ single ? t('sw.inUse') : t('sw.keys', { n: importedInUseCount(item.row) }) }}
                  </span>
                  <span v-if="item.differs" class="sw-opt__tag sw-opt__tag--warn" data-testid="swl-differs-tag">
                    {{ t('swl.rowDiffers') }}
                  </span>
                </span>
                <span v-if="item.state !== 'ok'" class="csw-borrow" data-testid="swl-outside-note">
                  {{ t('swl.rowOutside') }}
                </span>
              </span>
            </button>
          </div>
        </div>
        <div v-else ref="emptyRef" class="swp__empty">
          <SwitchListEmpty>
            <SwitchListFetch @manual="open = false" />
            <template v-if="swl.result" #result>
              <SwitchListResult />
            </template>
          </SwitchListEmpty>
        </div>
      </template>

      <!-- "Shared" tab or whole-picker search results (§4.4, §5, SWL) -->
      <div v-else class="csw-box">
        <div v-if="!searching" class="csw-head">
          <button
            type="button"
            class="csw-why"
            :aria-expanded="whyOpen"
            :aria-controls="whyId"
            @click="toggleWhy"
          >{{ t('csw.why') }}<IconChevronRight :size="14" aria-hidden="true" /></button>
          <div class="csw-head__btns">
            <Button
              ref="createBtnRef"
              variant="secondary"
              size="sm"
              :icon="IconPlus"
              :disabled="atMax"
              :title="atMax ? t('csw.full') : undefined"
              @click="openNewForm"
            >{{ t('csw.create') }}</Button>
            <Button
              :id="packBtnId"
              ref="packBtnRef"
              variant="secondary"
              size="sm"
              :icon="IconFileImport"
              :aria-expanded="packOpen"
              :aria-controls="packPanelId"
              @click="togglePack"
            >{{ t('csw.pack') }}</Button>
          </div>
        </div>

        <div ref="customScrollRef" class="csw-scroll">
          <!-- Disclosures & cap note live at the top of the scroll area, outside the radiogroup (§4.4, §5.5, §6.7); hidden while searching -->
          <p v-if="!searching && atMax" class="swp__info csw-full-note">
            <IconInfoCircle :size="15" aria-hidden="true" />{{ t('csw.full') }}
          </p>
          <div v-if="!searching && whyOpen" :id="whyId" class="csw-whybody">
            <p>{{ t('csw.explain') }}</p>
            <template v-if="!isGeneric">
              <p>{{ t('csw.whyWrite') }}</p>
              <p>{{ t('csw.whyEst') }}</p>
              <p>{{ t('csw.whyCheck') }}</p>
            </template>
          </div>
          <SwitchPackPanel
            v-if="!searching && packOpen"
            :id="packPanelId"
            :labelled-by="packBtnId"
            :custom-switches="perf.customSwitches"
            @imported="onPackImported"
          />

          <div ref="customRadiosRef" class="csw-radios" role="radiogroup" :aria-label="searching ? t('csw.search') : t('swl.tabShared')">
            <!-- Own imported list matches while searching (SWL step 3) -->
            <template v-if="searching && importedFiltered.length">
              <h3 class="csw-sec">{{ t('swl.tabOwn') }}</h3>
              <div class="csw-grid">
                <button
                  v-for="item in importedFiltered"
                  :key="item.key"
                  type="button"
                  role="radio"
                  class="sw-opt"
                  :data-swl-id="item.row.id"
                  :data-rkey="item.state === 'ok' ? item.key : undefined"
                  :aria-checked="item.state === 'ok' && chosen?.kind === 'imported' && chosen.key === item.key"
                  :aria-disabled="item.state !== 'ok' ? 'true' : undefined"
                  :aria-label="importedAria(item)"
                  :tabindex="item.state === 'ok' && item.key === rovingCustomKey ? 0 : -1"
                  @click="selectImported(item)"
                  @keydown="onCustomKey"
                >
                  <SwitchSwatch v-bind="swatchForOwnRow(item.row)" />
                  <span class="sw-opt__text">
                    <span v-if="item.maker" class="sw-opt__brand">{{ item.maker }}</span>
                    <span class="sw-opt__name" :title="importedLabel(item)">{{ importedLabel(item) }}</span>
                    <span class="sw-opt__meta">
                      <span class="sw-opt__mm">{{ mm(item.row.rangeUm) }}<small>mm</small></span>
                      <span v-if="importedInUseCount(item.row)" class="sw-opt__tag">
                        {{ single ? t('sw.inUse') : t('sw.keys', { n: importedInUseCount(item.row) }) }}
                      </span>
                      <span v-if="item.differs" class="sw-opt__tag sw-opt__tag--warn">
                        {{ t('swl.rowDiffers') }}
                      </span>
                    </span>
                    <span v-if="item.state !== 'ok'" class="csw-borrow">{{ t('swl.rowOutside') }}</span>
                  </span>
                </button>
              </div>
            </template>

            <!-- Own catalog matches while searching (SWL) -->
            <template v-if="searching && ownFiltered.length">
              <h3 class="csw-sec">{{ t('swl.tabOwn') }}</h3>
              <div class="csw-grid">
                <button
                  v-for="e in ownFiltered"
                  :key="e.id"
                  type="button"
                  role="radio"
                  class="sw-opt"
                  :data-id="e.id"
                  :data-rkey="`catalog:${e.id}`"
                  :aria-checked="chosen?.kind === 'catalog' && chosen.entry.id === e.id"
                  :aria-label="ownSearchAria(e)"
                  :tabindex="`catalog:${e.id}` === rovingCustomKey ? 0 : -1"
                  @click="selectCatalog(e)"
                  @keydown="onCustomKey"
                >
                  <SwitchSwatch :color="e.color" :id="e.id" />
                  <span class="sw-opt__text">
                    <span v-if="switchBrand(e.id)" class="sw-opt__brand">{{ switchBrand(e.id) }}</span>
                    <span class="sw-opt__name" :title="switchName(e)">{{ switchName(e) }}</span>
                    <span class="sw-opt__meta">
                      <span class="sw-opt__mm">{{ mm(e.rangeMax) }}<small>mm</small></span>
                      <span v-if="inUse.get(`catalog:${e.id}`)" class="sw-opt__tag">
                        {{ single ? t('sw.inUse') : t('sw.keys', { n: inUse.get(`catalog:${e.id}`)! }) }}
                      </span>
                    </span>
                  </span>
                </button>
              </div>
            </template>

            <!-- Maker-confirmed shared rows missing from this board's own list (SWL) -->
            <template v-if="sharedFiltered.length">
              <h3 class="csw-sec">{{ sharedSec(t('swl.sharedHead')) }}</h3>
              <div class="csw-grid">
                <button
                  v-for="s in sharedFiltered"
                  :key="s.uid"
                  type="button"
                  role="radio"
                  class="sw-opt"
                  :data-uid="s.uid"
                  :data-rkey="`custom:${s.uid}`"
                  :aria-checked="chosen?.kind === 'custom' && chosen.custom.uid === s.uid"
                  :aria-label="sharedAria(s)"
                  :tabindex="`custom:${s.uid}` === rovingCustomKey ? 0 : -1"
                  @click="selectCustom(sharedToCustomLike(s))"
                  @keydown="onCustomKey"
                >
                  <SwitchSwatch :color="s.color" :id="s.id" />
                  <span class="sw-opt__text">
                    <span v-if="switchBrand(s.id)" class="sw-opt__brand">{{ switchBrand(s.id) }}</span>
                    <span class="sw-opt__name" :title="switchName(s)">{{ switchName(s) }}</span>
                    <span class="sw-opt__meta">
                      <span class="sw-opt__mm">{{ mm(s.rangeMax) }}<small>mm</small></span>
                      <span v-if="sharedInUseCount(s)" class="sw-opt__tag">
                        {{ single ? t('sw.inUse') : t('sw.keys', { n: sharedInUseCount(s) }) }}
                      </span>
                    </span>
                  </span>
                </button>
              </div>
            </template>

            <!-- Ready-made section -->
            <template v-if="readyFiltered.length">
              <h3 class="csw-sec">{{ sharedSec(t('csw.ready')) }}</h3>
              <div class="csw-grid">
                <button
                  v-for="r in readyFiltered"
                  :key="r.uid"
                  type="button"
                  role="radio"
                  class="sw-opt"
                  :data-uid="r.uid"
                  :data-rkey="`custom:${r.uid}`"
                  :aria-checked="chosen?.kind === 'custom' && chosen.custom.uid === r.uid"
                  :aria-label="readyAria(r)"
                  :tabindex="`custom:${r.uid}` === rovingCustomKey ? 0 : -1"
                  @click="selectCustom(readyToCustomLike(r))"
                  @keydown="onCustomKey"
                >
                  <SwitchSwatch color="" custom />
                  <span class="sw-opt__text">
                    <span class="sw-opt__brand">{{ r.maker }}</span>
                    <span class="sw-opt__name" :title="r.name">{{ r.name }}</span>
                    <span class="sw-opt__meta">
                      <span class="sw-opt__mm">{{ mm(r.travelUm) }}<small>mm</small></span>
                      <span v-if="inUse.get(`custom:${r.uid}`)" class="sw-opt__tag">
                        {{ single ? t('sw.inUse') : t('sw.keys', { n: inUse.get(`custom:${r.uid}`)! }) }}
                      </span>
                    </span>
                    <span class="csw-borrow" :title="readySecondLine(r)">{{ readySecondLine(r) }}</span>
                  </span>
                </button>
              </div>
            </template>

            <!-- User entries section -->
            <template v-if="!searching || mineFiltered.length">
              <h3 ref="mineHeadingRef" class="csw-sec">{{ sharedSec(t('csw.mine')) }}</h3>
              <div v-if="mineFiltered.length" class="csw-grid">
                <button
                  v-for="u in mineFiltered"
                  :key="u.uid"
                  type="button"
                  role="radio"
                  class="sw-opt"
                  :data-uid="u.uid"
                  :data-rkey="`custom:${u.uid}`"
                  :aria-checked="chosen?.kind === 'custom' && chosen.custom.uid === u.uid"
                  :aria-label="userAria(u)"
                  :tabindex="`custom:${u.uid}` === rovingCustomKey ? 0 : -1"
                  @click="selectCustom(userToCustomLike(u))"
                  @keydown="onCustomKey"
                >
                  <SwitchSwatch :color="u.color" custom />
                  <span class="sw-opt__text">
                    <span v-if="u.maker" class="sw-opt__brand">{{ u.maker }}</span>
                    <span class="sw-opt__name" :title="u.name">{{ u.name }}</span>
                    <span class="sw-opt__meta">
                      <span class="sw-opt__mm">{{ mm(u.travelUm) }}<small>mm</small></span>
                      <span v-if="inUse.get(`custom:${u.uid}`)" class="sw-opt__tag">
                        {{ single ? t('sw.inUse') : t('sw.keys', { n: inUse.get(`custom:${u.uid}`)! }) }}
                      </span>
                    </span>
                    <span class="csw-borrow" :title="userSecondLine(u)">{{ userSecondLine(u) }}</span>
                  </span>
                </button>
              </div>
              <p v-else class="csw-empty">{{ t('csw.mineEmpty') }}</p>
            </template>

            <!-- Generic switch section (always shown, §5.7) -->
            <h3 class="csw-sec">{{ sharedSec(t('csw.genericSec')) }}</h3>
            <p class="csw-intro">{{ t('csw.genericIntro') }}</p>
            <div class="csw-grid">
              <button
                type="button"
                role="radio"
                class="sw-opt"
                :data-uid="GENERIC_UID"
                :data-rkey="`custom:${GENERIC_UID}`"
                :aria-checked="chosen?.kind === 'custom' && chosen.custom.uid === GENERIC_UID"
                :aria-label="genericAria"
                :tabindex="rovingCustomKey === `custom:${GENERIC_UID}` ? 0 : -1"
                @click="selectCustom(perf.genericEntry)"
                @keydown="onCustomKey"
              >
                <SwitchSwatch color="" custom />
                <span class="sw-opt__text">
                  <span class="sw-opt__brand">{{ t('csw.genericEyebrow') }}</span>
                  <span class="sw-opt__name" :title="t('csw.generic')">{{ t('csw.generic') }}</span>
                  <span class="sw-opt__meta">
                    <span class="sw-opt__mm">{{ mm(perf.genericEntry.rangeUm) }}<small>mm</small></span>
                    <span v-if="inUse.get(`custom:${GENERIC_UID}`)" class="sw-opt__tag">
                      {{ single ? t('sw.inUse') : t('sw.keys', { n: inUse.get(`custom:${GENERIC_UID}`)! }) }}
                    </span>
                  </span>
                  <span class="csw-borrow" :title="genericSecondLine">{{ genericSecondLine }}</span>
                </span>
              </button>
            </div>

            <!-- Not-usable section (§5.1, §5.3, SWL) -->
            <template v-if="badFiltered.length">
              <h3 class="csw-sec">{{ sharedSec(t(isGeneric ? 'swl.badHead' : 'csw.bad')) }}</h3>
              <p class="csw-intro">{{ t(isGeneric ? 'swl.badText' : 'csw.badIntro') }}</p>
              <div class="csw-grid">
                <button
                  v-for="b in badFiltered"
                  :key="b.uid"
                  type="button"
                  role="radio"
                  class="sw-opt"
                  aria-checked="false"
                  aria-disabled="true"
                  tabindex="-1"
                  :aria-label="badAria(b)"
                >
                  <SwitchSwatch color="" custom />
                  <span class="sw-opt__text">
                    <span class="sw-opt__brand">{{ b.maker }}</span>
                    <span class="sw-opt__name" :title="b.name">{{ b.name }}</span>
                    <span class="csw-borrow" :title="t(isGeneric ? 'swl.badMeta' : 'csw.badMeta')">{{ t(isGeneric ? 'swl.badMeta' : 'csw.badMeta') }}</span>
                  </span>
                </button>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- Summary (§7.4, §7.5, §7.6, SWL) -->
      <div class="swp__sum" aria-live="polite">
        <!-- Generic board summary (SWL-2d §1) -->
        <template v-if="isGeneric">
          <div v-if="opError && !running" class="swp__alert" role="alert" data-testid="switch-op-error">
            <IconAlertTriangle :size="15" aria-hidden="true" />
            <div class="swp__alert-body">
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

          <p v-if="!chosen && (!genericWhyText || searching || topTab === TOP_SHARED || importedList)" class="swp__idle">{{ t('csw.idle') }}</p>

          <template v-else-if="chosen && chosenEffectivePair">
            <!-- Change row: from -> to when Apply is on or rename-only, else chosen switch header -->
            <div class="csw-changeline">
              <div class="swp__change">
                <template v-if="genericApplyOn || isGenericRenameOnly || asking || running">
                  <template v-if="single && fromGroup">
                    <SwitchSwatch v-bind="fromSwatch" size="sm" />
                    <span class="nm">{{ fromName }}</span>
                    <span v-if="fromGroup.identity.kind !== 'lost'" class="mm">{{ mm(fromGroup.rangeMax) }} mm</span>
                  </template>
                  <span v-else class="nm">{{ t('sw.kinds', { n: keyGroups.length }) }}</span>
                  <IconArrowRight class="arrow" :size="16" aria-hidden="true" />
                </template>
                <SwitchSwatch v-if="chosen.kind === 'imported'" v-bind="swatchForOwnRow(chosen.row)" size="sm" />
                <SwitchSwatch v-else-if="chosenShared" :color="chosenShared.color" :id="chosenShared.id" size="sm" />
                <SwitchSwatch v-else :color="chosenColor" custom size="sm" />
                <span class="nm">{{ chosenDisplayName }}</span>
                <span class="mm">{{ mm(chosenEffectivePair.rangeUm) }} mm</span>
              </div>
              <div v-if="!asking && !running" class="csw-acts">
                <Button v-if="chosenReady" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconCopy" @click="openCopyForm(chosenReady)">{{ t('csw.copy') }}</Button>
                <Button v-else-if="chosenUser" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconPencil" @click="openEditForm(chosenUser)">{{ t('csw.edit') }}</Button>
                <Button v-else-if="chosenIsGeneric" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconPencil" @click="openGenericForm">{{ t('csw.genericEdit') }}</Button>
              </div>
            </div>

            <!-- Question view (always asked on generic Apply) -->
            <template v-if="asking && genericShownPlan">
              <div class="csw-ask" role="group" :aria-labelledby="askTitleId" :aria-describedby="askBodyId">
                <IconAlertTriangle :size="16" aria-hidden="true" />
                <div class="csw-ask__text">
                  <b :id="askTitleId">{{ t('swl.askTitle', { n: genericShownPlan.keys.length }) }}</b>
                  <span :id="askBodyId">{{ t('swl.askBody', { name: device.displayName }) }}</span>
                </div>
              </div>
              <p v-if="running" class="swp__info" role="status" data-testid="switch-op-running">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('swl.op.running') }}
              </p>
            </template>

            <!-- Rename-only (0 HID, works even when writes are off/refused) -->
            <p v-else-if="isGenericRenameOnly" class="swp__info">
              <IconInfoCircle :size="15" aria-hidden="true" />{{ t('csw.renameOnly') }}
            </p>

            <!-- Summary when Apply is on (items 1–7 in exact order) -->
            <template v-else-if="genericApplyOn && genericShownPlan">
              <!-- 1. Choice lines, ready notes, own note -->
              <p v-for="(line, i) in genericChosenLines" :key="i" class="swp__info">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ line }}
              </p>
              <template v-if="chosenReady">
                <p
                  v-for="n in chosenReady.notes"
                  :key="n"
                  :class="NOTE_WARN.has(n) ? 'swp__warn' : 'swp__info'"
                >
                  <IconAlertTriangle v-if="NOTE_WARN.has(n)" :size="15" aria-hidden="true" />
                  <IconInfoCircle v-else :size="15" aria-hidden="true" />
                  {{ readyNoteText(chosenReady, n) }}
                </p>
              </template>
              <p v-if="chosenUser?.note" class="swp__info csw-noteline" :title="chosenUser.note">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('csw.noteLine', { note: chosenUser.note }) }}
              </p>

              <!-- 2. Lowered distances -->
              <p v-if="genericLowered.act" class="swp__warn" data-testid="generic-clamp-act">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clampAct', { n: genericLowered.act, max: genericLowered.maxMm }) }}
              </p>
              <p v-if="genericLowered.other" class="swp__warn" data-testid="generic-clamp-other">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clampOther', { n: genericLowered.other, max: genericLowered.maxMm }) }}
              </p>

              <!-- 3. Deeper DKS / MPT -->
              <p v-if="genericDeeper" class="swp__warn" data-testid="generic-deeper">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('swl.deeper', { n: genericDeeper.n, mm: genericDeeper.mm, page: t('page.advanced') }) }}
              </p>

              <!-- 4. Left out -->
              <p
                v-for="item in genericLeftOut"
                :key="item.why"
                :class="item.warn ? 'swp__warn' : 'swp__info'"
                :data-testid="`generic-leftout-${item.why}`"
              >
                <IconAlertTriangle v-if="item.warn" :size="15" aria-hidden="true" />
                <IconInfoCircle v-else :size="15" aria-hidden="true" />
                {{ item.text }}
              </p>

              <!-- 5. Profile scope + maker web note -->
              <p class="swp__info" data-testid="generic-profile-note">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('swl.profileNote', { n: genericShownPlan.profile + 1 }) }}
              </p>

              <!-- 6. Two or more keys -->
              <p v-if="genericShownPlan.keys.length >= 2" class="swp__info" data-testid="generic-first-key-note">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('swl.firstKeyNote', { n: genericShownPlan.keys.length - 1 }) }}
              </p>

              <!-- 7. No serial -->
              <template v-if="genericShownPlan.noSerial">
                <div class="swp__warn swp__noserial" data-testid="generic-noserial-note">
                  <IconAlertTriangle :size="15" aria-hidden="true" />
                  <span class="swp__noserial-text">{{ t('swl.noSerialNote') }}</span>
                  <Button
                    v-if="activeBaseline"
                    variant="secondary"
                    size="sm"
                    :icon="IconDownload"
                    data-testid="generic-noserial-download"
                    @click="onDownloadBackup"
                  >{{ t('swl.downloadBackup') }}</Button>
                </div>
                <p v-if="genericNoSerialAllUnknown" class="swp__warn" data-testid="generic-noserial-unknown">
                  <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('swl.noSerialAllUnknown', { name: device.displayName }) }}
                </p>
              </template>
            </template>

            <!-- Refused with a choice selected: keep choice details -->
            <template v-else>
              <p v-for="(line, i) in genericChosenLines" :key="i" class="swp__info">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ line }}
              </p>
              <template v-if="chosenReady">
                <p
                  v-for="n in chosenReady.notes"
                  :key="n"
                  :class="NOTE_WARN.has(n) ? 'swp__warn' : 'swp__info'"
                >
                  <IconAlertTriangle v-if="NOTE_WARN.has(n)" :size="15" aria-hidden="true" />
                  <IconInfoCircle v-else :size="15" aria-hidden="true" />
                  {{ readyNoteText(chosenReady, n) }}
                </p>
              </template>
              <p v-if="chosenUser?.note" class="swp__info csw-noteline" :title="chosenUser.note">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('csw.noteLine', { note: chosenUser.note }) }}
              </p>
            </template>
          </template>

          <p v-if="!asking && genericWhyText && !opError?.showRecovery" :id="applyWhyId" class="swp__info swp__why" data-testid="apply-disabled-why">
            <IconInfoCircle :size="15" aria-hidden="true" />{{ genericWhyText }}
          </p>
          <template v-if="!asking && genericNoKeysLeftOut.length">
            <p
              v-for="item in genericNoKeysLeftOut"
              :key="item.why"
              :class="item.warn ? 'swp__warn' : 'swp__info'"
              :data-testid="`generic-leftout-${item.why}`"
            >
              <IconAlertTriangle v-if="item.warn" :size="15" aria-hidden="true" />
              <IconInfoCircle v-else :size="15" aria-hidden="true" />
              {{ item.text }}
            </p>
          </template>
        </template>

        <template v-else>
          <p v-if="!chosen" class="swp__idle">{{ !searching && topTab === TOP_SHARED ? t('csw.idle') : t('sw.idle') }}</p>

          <template v-else-if="!hasAction">
            <div v-if="chosen.kind === 'custom'" class="csw-changeline">
              <p class="swp__idle">{{ t('sw.same') }}</p>
              <div class="csw-acts">
                <Button v-if="chosenReady" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconCopy" @click="openCopyForm(chosenReady)">{{ t('csw.copy') }}</Button>
                <Button v-else-if="chosenUser" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconPencil" @click="openEditForm(chosenUser)">{{ t('csw.edit') }}</Button>
                <Button v-else-if="chosenIsGeneric" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconPencil" @click="openGenericForm">{{ t('csw.genericEdit') }}</Button>
              </div>
            </div>
            <p v-else class="swp__idle">{{ t('sw.same') }}</p>
          </template>

          <template v-else-if="plan">
            <!-- Change row (+ entry actions for custom choices when not asking) -->
            <div :class="chosen.kind === 'custom' ? 'csw-changeline' : undefined">
              <div class="swp__change">
                <template v-if="single && fromGroup">
                  <SwitchSwatch v-bind="fromSwatch" size="sm" />
                  <span class="nm">{{ fromName }}</span>
                  <span v-if="fromGroup.identity.kind !== 'lost'" class="mm">{{ mm(fromGroup.rangeMax) }} mm</span>
                </template>
                <span v-else class="nm">{{ t('sw.kinds', { n: keyGroups.length }) }}</span>
                <IconArrowRight class="arrow" :size="16" aria-hidden="true" />
                <template v-if="chosen.kind === 'catalog'">
                  <SwitchSwatch :color="chosen.entry.color" :id="chosen.entry.id" size="sm" />
                  <span class="nm">{{ chosenDisplayName }}</span>
                  <span class="mm">{{ mm(chosen.entry.rangeMax) }} mm</span>
                </template>
                <template v-else-if="chosenShared && chosenEffectivePair">
                  <SwitchSwatch :color="chosenShared.color" :id="chosenShared.id" size="sm" />
                  <span class="nm">{{ chosenDisplayName }}</span>
                  <span class="mm">{{ mm(chosenEffectivePair.rangeUm) }} mm</span>
                </template>
                <template v-else-if="chosenEffectivePair">
                  <SwitchSwatch :color="chosenColor" custom size="sm" />
                  <span class="nm">{{ chosenDisplayName }}</span>
                  <span class="mm">{{ mm(chosenEffectivePair.rangeUm) }} mm</span>
                </template>
              </div>
              <div v-if="chosen.kind === 'custom' && !asking" class="csw-acts">
                <Button v-if="chosenReady" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconCopy" @click="openCopyForm(chosenReady)">{{ t('csw.copy') }}</Button>
                <Button v-else-if="chosenUser" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconPencil" @click="openEditForm(chosenUser)">{{ t('csw.edit') }}</Button>
                <Button v-else-if="chosenIsGeneric" ref="entryActBtnRef" variant="ghost" size="sm" :icon="IconPencil" @click="openGenericForm">{{ t('csw.genericEdit') }}</Button>
              </div>
            </div>

            <!-- Swap question in the summary's place (§7.5) -->
            <div v-if="asking" class="csw-ask" role="group" :aria-labelledby="askTitleId" :aria-describedby="askBodyId">
              <IconAlertTriangle :size="16" aria-hidden="true" />
              <div class="csw-ask__text">
                <b :id="askTitleId">{{ t('sw.askTitle', { n: plan.write }) }}</b>
                <span :id="askBodyId">{{ t('sw.askBody') }}</span>
              </div>
            </div>

            <!-- Rename-only (§7.6) -->
            <p v-else-if="isRenameOnly" class="swp__info">
              <IconInfoCircle :size="15" aria-hidden="true" />{{ t('csw.renameOnly') }}
            </p>

            <!-- Custom choice summary lines 2–6 (§7.4) -->
            <template v-else-if="chosen.kind === 'custom'">
              <p v-for="(line, i) in customSummaryLines" :key="i" class="swp__info">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ line }}
              </p>
              <template v-if="chosenReady">
                <p
                  v-for="n in chosenReady.notes"
                  :key="n"
                  :class="NOTE_WARN.has(n) ? 'swp__warn' : 'swp__info'"
                >
                  <IconAlertTriangle v-if="NOTE_WARN.has(n)" :size="15" aria-hidden="true" />
                  <IconInfoCircle v-else :size="15" aria-hidden="true" />
                  {{ readyNoteText(chosenReady, n) }}
                </p>
              </template>
              <p v-if="chosenUser?.note" class="swp__info csw-noteline" :title="chosenUser.note">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('csw.noteLine', { note: chosenUser.note }) }}
              </p>
              <p v-if="plan.rename > 0" class="swp__info">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('csw.renameAlso', { n: plan.rename }) }}
              </p>
              <p v-if="clampLines.act" class="swp__warn">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clampAct', { n: clampLines.act, max: limit }) }}
              </p>
              <p v-if="clampLines.other" class="swp__warn">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clampOther', { n: clampLines.other, max: limit }) }}
              </p>
              <p v-if="plan.idNew > 0" class="swp__warn">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('csw.idNew', { n: plan.idNew, name: fallbackName }) }}
              </p>
              <p v-if="plan.deeper" class="swp__info">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('sw.otherProfiles', { max: limit }) }}
              </p>
            </template>

            <!-- Listed choice summary (§7.4, §8) -->
            <template v-else>
              <p v-if="clampLines.act" class="swp__warn">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clampAct', { n: clampLines.act, max: limit }) }}
              </p>
              <p v-if="clampLines.other" class="swp__warn">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clampOther', { n: clampLines.other, max: limit }) }}
              </p>
              <p v-if="plan.idNew > 0" class="swp__warn">
                <IconAlertTriangle :size="15" aria-hidden="true" />{{ t('sw.clearsCal', { n: plan.idNew }) }}
              </p>
              <p v-if="plan.deeper" class="swp__info">
                <IconInfoCircle :size="15" aria-hidden="true" />{{ t('sw.otherProfiles', { max: limit }) }}
              </p>
            </template>
          </template>
        </template>
      </div>
    </div>

    <template #footer>
      <div class="swp__foot-wrap" @keydown.escape="onInnerEscape">
        <!-- Form view footer -->
        <template v-if="view === 'form' && formState">
          <template v-if="formDeleting">
            <Button ref="delCancelBtnRef" variant="secondary" @click="formRef?.cancelDelete()">{{ t('csw.cancel') }}</Button>
            <Button variant="danger" @click="formRef?.confirmDelete()">{{ t('csw.delete') }}</Button>
          </template>
          <template v-else>
            <Button
              v-if="formState.mode === 'edit'"
              ref="delBtnRef"
              variant="ghost"
              :icon="IconTrash"
              class="csw-foot-left csw-danger-ghost"
              @click="formRef?.requestDelete()"
            >{{ t('csw.delete') }}</Button>
            <Button
              v-else-if="formState.mode === 'generic' && formRef?.genericCanReset"
              variant="ghost"
              :icon="IconRefresh"
              class="csw-foot-left"
              @click="formRef?.resetGeneric()"
            >{{ t('csw.genericReset', { mm: mm(GENERIC_START) }) }}</Button>
            <Button variant="secondary" @click="closeForm">{{ t('csw.cancel') }}</Button>
            <Button variant="primary" @click="formRef?.submit()">{{ t('csw.save') }}</Button>
          </template>
        </template>

        <!-- Pack import view footer -->
        <template v-else-if="view === 'import' && importState">
          <template v-if="!importState.result.ok">
            <Button ref="importBackBtnRef" variant="secondary" @click="closeImport">{{ t('csw.pkBack') }}</Button>
          </template>
          <template v-else>
            <Button variant="secondary" @click="closeImport">{{ t('csw.cancel') }}</Button>
            <Button ref="importAddBtnRef" variant="primary" :disabled="!importAddCount" @click="confirmImport">
              {{ t('csw.pkAddN', { n: importAddCount }) }}
            </Button>
          </template>
        </template>

        <!-- Swap question footer (§7.5, SWL-2d §1) -->
        <template v-else-if="asking">
          <Button variant="ghost" :disabled="running" @click="cancelAsk">{{ t('sw.askBack') }}</Button>
          <Button
            variant="secondary"
            :disabled="running"
            :loading="running && runningWhich === 'notReplaced'"
            @click="answerAsk('notReplaced')"
          >{{ t(isGeneric ? 'swl.askNo' : 'sw.askNo') }}</Button>
          <Button
            ref="askYesBtnRef"
            variant="primary"
            :disabled="running"
            :loading="running && runningWhich === 'replaced'"
            @click="answerAsk('replaced')"
          >{{ t('sw.askYes') }}</Button>
        </template>

        <!-- Default picker footer -->
        <template v-else>
          <Button variant="secondary" :disabled="running" @click="open = false">{{ t('sw.cancel') }}</Button>
          <Button
            ref="applyBtnRef"
            variant="primary"
            :disabled="applyDisabled"
            :aria-describedby="isGeneric && applyDisabled && genericWhyText && !opError?.showRecovery ? applyWhyId : undefined"
            @click="onApplyClick"
          >{{ applyLabel }}</Button>
        </template>
      </div>
    </template>
  </Dialog>
</template>

<style scoped>
/* Single constant picker body height across both tabs, search, form and pack sub-views (UI-1 / UI-1b). */
.swp {
  display: flex; flex-direction: column; gap: var(--s-3);
  height: clamp(320px, calc(100vh - 220px), 660px);
  min-height: 0; overflow: hidden;
}
.swp--sub > * { flex: 1 1 0; min-height: 0; }
.swp__foot-wrap { display: contents; }
.swp__for { flex: none; margin: 0; font-size: var(--fs-label); color: var(--fg-3); }
.swp__for b { color: var(--fg-1); font-weight: 600; }
.swp__search-row { flex: none; display: flex; align-items: center; }
.swp__toptabs, .swp__found { flex: none; box-sizing: border-box; min-height: 39px; }
.swp__toptabs :deep(.tabs__tab) { font-size: var(--fs-body); font-weight: 600; }
.swp__found {
  display: flex; align-items: center; padding: 4px 0; border-bottom: 1px solid var(--line-1);
  font-size: var(--fs-label); line-height: 1.4; color: var(--fg-2); font-variant-numeric: tabular-nums;
}
.swp__ownbox {
  display: flex; flex-direction: column; gap: var(--s-2);
  flex: 1 1 0; min-height: 0; overflow-y: auto; padding: 0 2px 2px; margin: 0 -2px -2px;
}
.swp__ownbox > * { flex-shrink: 0; }
.swp__ownbox > .swp__list { min-height: 136px; }
.swp__subtabs { flex: none; margin-top: calc(var(--s-1) * -1); }
.swp__subtabs--grow { flex: 1 1 auto; min-width: 0; }
.swp__subtabs :deep(.tabs__tab) { padding-top: 6px; padding-bottom: 8px; }
/* Too narrow for the tabs and "Remove this list" side by side: the button takes its own line. */
.swp__ownbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-1) var(--s-2); flex: none; }
.swp__ownbar > .btn { margin-left: auto; }
.swp__remove-ask {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2) var(--s-3);
  padding: var(--s-2) var(--s-3); border-radius: var(--r-control);
  border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
  background: color-mix(in srgb, var(--danger) var(--soft-pct), var(--bg-2));
  font-size: var(--fs-label); line-height: 1.4;
}
.swp__remove-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 240px; color: var(--fg-2); }
.swp__remove-text b { color: var(--fg-1); font-weight: 600; }
.swp__remove-btns { display: flex; gap: var(--s-2); flex: none; }
.sw-opt__tag--warn {
  color: var(--fg-1);
  border-color: color-mix(in srgb, var(--warn) 50%, transparent);
  background: color-mix(in srgb, var(--warn) var(--soft-pct), var(--bg-2));
}
.swp__empty {
  flex: 1 1 0; min-height: 0; overflow-y: auto;
  display: flex; flex-direction: column; justify-content: flex-start;
}
.swp__list {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: var(--s-2); align-content: start;
  grid-auto-rows: max-content; /* with a fixed height, auto rows would shrink below their content */
  flex: 1 1 0; min-height: 0; overflow-y: auto;
  padding: 2px; margin: -2px; /* room for the focus ring */
  scrollbar-gutter: stable;
}

/* Custom tab box & scroll area share the single body height and yield space to summary lines when shown. */
.csw-box {
  display: flex; flex-direction: column; flex: 1 1 0; min-height: 0;
}
.csw-head {
  display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2) var(--s-4);
  padding: 2px 2px var(--s-3); border-bottom: 1px solid var(--line-1);
}
.csw-head__btns { display: flex; flex-wrap: wrap; gap: var(--s-2); margin-left: auto; }
.csw-search {
  box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; height: 34px; padding: 0 10px;
  border: 1px solid var(--line-2); border-radius: var(--r-control); background: var(--bg-1); color: var(--fg-3);
}
.csw-search:focus-within { border-color: var(--acc); box-shadow: var(--focus-ring); }
.csw-search > svg { flex: none; }
.csw-search__in {
  flex: 1; min-width: 0; height: 100%; border: 0; padding: 0;
  background: transparent; color: var(--fg-1); font: inherit; font-size: var(--fs-body); outline: none;
}
/* The ring is on the whole field, never a second one around the text. */
.csw-search__in:focus-visible { outline: none; box-shadow: none; }
.csw-search__in::placeholder { color: var(--fg-3); }
.csw-search__in::-webkit-search-cancel-button { filter: grayscale(1); }
.csw-why {
  display: inline-flex; align-items: center; gap: 2px; border: 0; padding: 0; background: none;
  font: inherit; font-size: var(--fs-label); font-weight: 600; color: var(--fg-1);
  cursor: pointer; text-decoration: underline; text-underline-offset: 3px;
}
.csw-why svg { transition: transform var(--t-fast) var(--ease); }
.csw-why[aria-expanded='true'] svg { transform: rotate(90deg); }
.csw-whybody {
  display: flex; flex-direction: column; gap: 6px; margin: 0 0 var(--s-4); padding: 10px 12px;
  border: 1px solid var(--line-1); border-radius: var(--r-control); background: var(--bg-2);
  font-size: var(--fs-label); line-height: 1.45; color: var(--fg-2);
}
.csw-whybody p { margin: 0; }
.csw-full-note { margin-bottom: var(--s-3); }
.csw-scroll {
  flex: 1 1 0; min-height: 0; overflow-y: auto; scrollbar-gutter: stable;
  padding: var(--s-3) 2px 2px; margin: 0 -2px;
}
.csw-sec {
  margin: 0 0 var(--s-2); font-size: var(--fs-caption); font-weight: 600;
  letter-spacing: 0.04em; text-transform: uppercase; color: var(--fg-3);
}
.csw-grid + .csw-sec, .csw-empty + .csw-sec { margin-top: var(--s-4); }
.csw-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: var(--s-2); }
.csw-empty, .csw-intro { margin: 0 0 var(--s-2); font-size: var(--fs-label); line-height: 1.45; color: var(--fg-2); }
.csw-empty { color: var(--fg-3); }
.csw-nomatch { color: var(--fg-2); }

.sw-opt {
  position: relative;
  display: flex; align-items: center; gap: 10px;
  min-height: 52px; padding: 8px 10px;
  border-radius: var(--r-control);
  border: 1px solid var(--line-1);
  background: var(--bg-3);
  color: var(--fg-1); text-align: left;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease);
}
.sw-opt:hover { background: var(--bg-4); border-color: var(--line-3); }
.sw-opt:focus-visible { outline: 2px solid var(--acc); outline-offset: 1px; }
.sw-opt[aria-checked='true'] { background: var(--sel-bg); border-color: var(--acc); box-shadow: inset 0 0 0 1px var(--acc); }
.sw-opt[aria-checked='true']:focus-visible { box-shadow: var(--focus-ring), inset 0 0 0 1px var(--acc); }
.sw-opt[aria-disabled='true'] { cursor: not-allowed; background: transparent; border-style: dashed; border-color: var(--line-3); }
.sw-opt__text { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
.sw-opt__brand { display: block; font-size: var(--fs-caption); font-weight: 600; line-height: 14px; color: var(--fg-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sw-opt:hover .sw-opt__brand, .sw-opt[aria-checked='true'] .sw-opt__brand { color: var(--fg-2); }
.sw-opt__name { font-size: var(--fs-body); font-weight: 500; line-height: 1.3; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; overflow-wrap: anywhere; }
.sw-opt__mm { flex: none; white-space: nowrap; font-size: var(--fs-label); color: var(--fg-2); font-variant-numeric: tabular-nums; }
.sw-opt__mm small { font-size: var(--fs-caption); margin-left: 1px; }
.sw-opt[aria-checked='true'] .sw-opt__mm { color: var(--fg-1); }
.sw-opt__meta { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 6px; min-width: 0; }
.sw-opt__tag {
  padding: 0 4px; border-radius: 4px; white-space: nowrap;
  font-size: var(--fs-caption); font-weight: 600; line-height: 16px;
  color: var(--fg-2); background: var(--bg-2); border: 1px solid var(--line-2);
}
.sw-opt__tag.sw-opt__tag--warn { white-space: normal; } /* a long label wraps inside the tile */
.sw-opt .csw-borrow { display: block; font-size: var(--fs-caption); line-height: 15px; color: var(--fg-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sw-opt:hover .csw-borrow, .sw-opt[aria-checked='true'] .csw-borrow { color: var(--fg-2); }
.sw-opt[aria-disabled='true'] .csw-borrow { white-space: normal; color: var(--fg-2); }

/* Summary takes its content height with a small one-line floor; the list above yields space when needed. */
.swp__sum {
  flex: 0 0 auto; display: flex; flex-direction: column; gap: var(--s-2);
  padding-top: var(--s-3); border-top: 1px solid var(--line-1);
  min-height: 44px; max-height: 45%; overflow-y: auto;
}
.swp__change { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; font-size: var(--fs-body); color: var(--fg-1); }
.swp__change .nm { font-weight: 600; }
.swp__change .mm { color: var(--fg-2); font-variant-numeric: tabular-nums; }
.swp__change .arrow { color: var(--fg-3); }
.csw-changeline { display: flex; align-items: center; flex-wrap: wrap; gap: 6px var(--s-3); }
.csw-changeline > .swp__change, .csw-changeline > .swp__idle { flex: 1 1 auto; min-width: 0; }
.csw-acts { display: flex; gap: var(--s-2); margin-left: auto; }
.swp__idle { margin: 0; font-size: var(--fs-body); color: var(--fg-3); }
.swp__warn, .swp__info { display: flex; gap: var(--s-2); align-items: flex-start; margin: 0; font-size: var(--fs-label); line-height: 1.45; }
.swp__warn { color: var(--fg-1); }
.swp__warn svg { color: var(--warn); flex: none; margin-top: 1px; }
.swp__info { color: var(--fg-2); }
.swp__info svg { color: var(--fg-3); flex: none; margin-top: 1px; }
.swp__info.csw-noteline { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.csw-noteline > svg { vertical-align: -3px; margin-right: 8px; }

.csw-ask {
  display: flex; align-items: flex-start; gap: var(--s-3); padding: var(--s-3);
  border-radius: var(--r-control);
  border: 1px solid color-mix(in srgb, var(--warn) 40%, transparent);
  background: color-mix(in srgb, var(--warn) var(--soft-pct), var(--bg-2));
}
.csw-ask > svg { flex: none; color: var(--warn); margin-top: 2px; }
.csw-ask__text { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: var(--fs-label); line-height: 1.45; color: var(--fg-1); }
.csw-ask__text b { font-size: var(--fs-body); font-weight: 600; }

.swp__alert {
  display: flex; align-items: flex-start; gap: var(--s-2); padding: var(--s-2) var(--s-3);
  border-radius: var(--r-control);
  border: 1px solid color-mix(in srgb, var(--warn) 45%, transparent);
  background: color-mix(in srgb, var(--warn) var(--soft-pct), var(--bg-2));
  color: var(--fg-1); font-size: var(--fs-label); line-height: 1.45;
}
.swp__alert > svg { color: var(--warn); flex: none; margin-top: 2px; }
.swp__alert-body { display: flex; flex-direction: column; align-items: flex-start; gap: var(--s-2); min-width: 0; flex: 1; }
.swp__noserial { align-items: center; flex-wrap: wrap; }
.swp__noserial-text { flex: 1 1 220px; min-width: 0; }
.csw-foot-left { margin-right: auto; }
.csw-danger-ghost { color: var(--danger); }
</style>
