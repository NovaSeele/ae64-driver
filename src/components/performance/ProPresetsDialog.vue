<script setup lang="ts">
// Pro player Rapid Trigger presets dialog: search and game-chip filter over PRO_PRESETS with one radio group, key
// groups from HID codes, live planner and source notes, and one apply button; closes if the profile, connection,
// or write permission changes while open.
import { computed, nextTick, ref, watch } from 'vue';
import { IconSearch } from '@tabler/icons-vue';
import Dialog from '../ui/Dialog.vue';
import Button from '../ui/Button.vue';
import { onRadioGroupKey, radioTabindex } from '../../composables/radioGroup';
import { foldText } from '../../data/customSwitch';
import { PRO_GAMES, PRO_PRESETS, isLayer0Ready, planProPreset } from '../../data/proPresets';
import type { ProGame, ProPreset, ProPresetId, ProPresetRule, ProSourceKind } from '../../data/proPresets';
import { fmtMm } from '../../data/keycapActuation';
import { keycodeLabel } from '../../protocol';
import { useDeviceStore } from '../../stores/device';
import { perfMinMm, usePerformanceStore } from '../../stores/performance';
import { t } from '../../i18n/vi';

const HID_W = 0x1a;
const MAX_VISIBLE_GROUPS = 4;

const SOURCE_KEYS = {
  prosettings: 'pro.src.prosettings',
  wooting: 'pro.src.wooting',
  interview: 'pro.src.interview',
  osuconfigs: 'pro.src.osuconfigs',
  community: 'pro.src.community',
} as const satisfies Record<ProSourceKind, string>;

const gameChips = PRO_GAMES.map((game) => ({
  game,
  firstId: PRO_PRESETS.find((p) => p.game === game)!.id,
  count: PRO_PRESETS.filter((p) => p.game === game).length,
}));

const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ apply: [preset: ProPreset] }>();

const device = useDeviceStore();
const perf = usePerformanceStore();

const chosenId = ref<ProPresetId>(PRO_PRESETS[0].id);
const query = ref('');
const groupsExpanded = ref(false);
const listRef = ref<HTMLElement | null>(null);
const groupsRef = ref<HTMLElement | null>(null);

const chosen = computed<ProPreset>(() => PRO_PRESETS.find((p) => p.id === chosenId.value) ?? PRO_PRESETS[0]);
const foldedQuery = computed(() => foldText(query.value));
const searching = computed(() => foldedQuery.value.length > 0);

const visiblePresets = computed<readonly ProPreset[]>(() => {
  const q = foldedQuery.value;
  if (q) {
    return PRO_PRESETS.filter((p) => foldText(p.player).includes(q) || foldText(p.game).includes(q));
  }
  return PRO_PRESETS.filter((p) => p.game === chosen.value.game);
});

const chosenInList = computed(() => visiblePresets.value.some((p) => p.id === chosenId.value));
const shownGroups = computed(() => (
  groupsExpanded.value ? chosen.value.groups : chosen.value.groups.slice(0, MAX_VISIBLE_GROUPS)
));
const hiddenGroupCount = computed(() => Math.max(0, chosen.value.groups.length - shownGroups.value.length));
const isSensitive = computed(() => chosen.value.rest.act < 0.2 || chosen.value.groups.some((g) => g.act < 0.2));
// Split the translated source sentence at the ISO date so CSS can keep the date on one line without altering copy/SR text.
const sourceParts = computed(() => {
  const { kind, date } = chosen.value.source;
  const full = t(SOURCE_KEYS[kind], { date });
  const at = full.indexOf(date);
  return at < 0
    ? { before: full, date: '', after: '' }
    : { before: full.slice(0, at), date, after: full.slice(at + date.length) };
});

function scrollChosenIntoView() {
  const radio = listRef.value?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
  radio?.scrollIntoView?.({ block: 'nearest' });
}

// Reset picker state on every open (component stays mounted while closed) and move initial focus to the chosen radio
// after Dialog's own first-focus lands on the search input.
watch(open, async (v) => {
  if (!v) return;
  chosenId.value = PRO_PRESETS[0].id;
  query.value = '';
  groupsExpanded.value = false;
  await nextTick();
  await nextTick(); // after Dialog's own first-focus
  if (!open.value) return;
  const radio = listRef.value?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
  radio?.focus();
  radio?.scrollIntoView?.({ block: 'nearest' });
}, { immediate: true });

watch(chosenId, () => {
  groupsExpanded.value = false;
});

watch([visiblePresets, chosenId], async () => {
  if (!open.value) return;
  await nextTick();
  scrollChosenIntoView();
});

// Close if the active profile or connection changes, or writes become unavailable, while the dialog is open.
watch(
  () => [device.activeProfile, device.connection, device.connected, device.canWrite('perf')] as const,
  ([profile, conn, connected, writable], prev) => {
    if (!open.value) return;
    if (!connected || !writable || (prev && (profile !== prev[0] || conn !== prev[1]))) {
      open.value = false;
    }
  },
  { flush: 'sync' },
);

const isGeneric = computed(() => device.support === 'generic');
const layer0Ready = computed(() => isLayer0Ready(device.keys, device.layer0, device.layer0Unread));
const minMm = computed(() => perfMinMm(device.rtPrecision, isGeneric.value));
const plan = computed(() => planProPreset(chosen.value, {
  keys: device.keys,
  layer0: device.layer0,
  values: perf.values,
  minMm: minMm.value,
  version: device.version,
}));

const applyDisabled = computed(() => (
  !device.connected
  || !device.canWrite('perf')
  || !layer0Ready.value
  || perf.loading
  || perf.loadedProfile !== device.activeProfile
  || (isGeneric.value && device.unknown.rtPrecision)
  || plan.value.editable === 0
));

function keyName(code: number): { label: string; title?: string } {
  const k = keycodeLabel(code);
  return { label: k.label, title: k.long && k.long !== k.label ? k.long : undefined };
}

function movementText(p: ProPreset): string {
  const rule = p.groups.find((g) => g.codes.includes(HID_W)) ?? p.rest;
  const nums = rule.rt === undefined
    ? fmtMm(rule.act, 2)
    : `${fmtMm(rule.act, 2)} · RT ${fmtMm(rule.rt, 2)}`;
  return searching.value ? `${p.game} · ${nums}` : nums;
}

function ruleText(rule: ProPresetRule): string {
  const act = `${fmtMm(rule.act, 2)} mm`;
  if (rule.rt === undefined) return `${act} · ${t('pro.noRt')}`;
  const rt = rule.rel !== undefined
    ? t('pro.rtSplit', { press: fmtMm(rule.rt, 2), release: fmtMm(rule.rel, 2) })
    : `RT ${fmtMm(rule.rt, 2)} mm`;
  return rule.cont ? `${act} · ${rt} ${t('pro.cont')}` : `${act} · ${rt}`;
}

function selectGame(game: ProGame) {
  query.value = '';
  const chip = gameChips.find((g) => g.game === game);
  if (chip) chosenId.value = chip.firstId;
}

function onSearchEsc(e: KeyboardEvent) {
  if (query.value !== '') {
    e.stopPropagation();
    query.value = '';
  }
}

async function expandGroups() {
  groupsExpanded.value = true;
  await nextTick();
  const rows = groupsRef.value?.querySelectorAll<HTMLElement>('.pro__row');
  rows?.[MAX_VISIBLE_GROUPS]?.focus();
}

function onApply() {
  if (applyDisabled.value) return;
  emit('apply', chosen.value);
  open.value = false;
}
</script>

<template>
  <Dialog v-model:open="open" :title="t('pro.title')" :width="740">
    <div class="pro-dlg">
      <label class="pro__search">
        <IconSearch :size="15" aria-hidden="true" />
        <input
          v-model="query"
          type="search"
          class="pro__search-in"
          data-testid="pro-search"
          :placeholder="t('pro.search', { n: PRO_PRESETS.length })"
          :aria-label="t('pro.search', { n: PRO_PRESETS.length })"
          autocomplete="off"
          spellcheck="false"
          @keydown.escape="onSearchEsc"
        >
      </label>

      <div class="pro__chips" role="group" :aria-label="t('pro.games')">
        <button
          v-for="g in gameChips"
          :key="g.game"
          type="button"
          class="pro__chip"
          :data-game="g.game"
          :aria-pressed="!searching && chosen.game === g.game"
          @click="selectGame(g.game)"
        >
          <span class="pro__chip-name">{{ g.game }}</span> <span class="pro__chip-count num">{{ g.count }}</span>
        </button>
      </div>

      <div class="pro">
        <div class="pro__side">
          <div
            v-show="visiblePresets.length > 0"
            ref="listRef"
            class="pro__list"
            role="radiogroup"
            :aria-label="t('pro.title')"
            @keydown="onRadioGroupKey"
          >
            <button
              v-for="(p, i) in visiblePresets"
              :key="p.id"
              type="button"
              role="radio"
              class="pro__item"
              :data-player="p.id"
              :aria-checked="chosenId === p.id"
              :tabindex="radioTabindex(chosenId === p.id, i, chosenInList)"
              @click="chosenId = p.id"
            >
              <span class="pro__name">{{ p.player }}</span>
              <span class="pro__sub num">{{ movementText(p) }}</span>
            </button>
          </div>
          <p class="pro__nomatch" role="status" data-testid="pro-nomatch">{{ visiblePresets.length === 0 ? t('pro.noMatch') : '' }}</p>
        </div>

        <div class="pro__detail">
          <div class="pro__head">
            <strong class="pro__player">{{ chosen.player }}</strong>
            <span class="pro__meta">{{ chosen.game }}</span>
            <span v-if="chosen.source.kind === 'community'" class="pro__badge" data-testid="pro-community">{{ t('pro.community') }}</span>
          </div>

          <ul ref="groupsRef" class="pro__groups">
            <li v-for="(g, gi) in shownGroups" :key="gi" class="pro__row" tabindex="-1">
              <span class="pro__keys">
                <kbd v-for="code in g.codes" :key="code" class="pro__key" :title="keyName(code).title">{{ keyName(code).label }}</kbd>
              </span>
              <span class="pro__val num">{{ ruleText(g) }}</span>
            </li>
            <li v-if="hiddenGroupCount > 0" class="pro__more-item">
              <button type="button" class="pro__more" data-testid="pro-more" @click="expandGroups">
                {{ t('pro.more', { n: hiddenGroupCount }) }}
              </button>
            </li>
            <li class="pro__row pro__row--rest">
              <span class="pro__rest">{{ chosen.groups.length === 0 ? t('pro.allKeys') : t('pro.otherKeys') }}</span>
              <span class="pro__val num">{{ ruleText(chosen.rest) }}</span>
            </li>
          </ul>

          <div class="pro__notes">
            <p v-if="!layer0Ready" class="pro__note pro__note--warn" data-testid="pro-no-keymap">{{ t('pro.noKeymap') }}</p>
            <p v-if="plan.capped > 0" class="pro__note pro__note--info" data-testid="pro-capped">{{ t('pro.keysCapped', { n: plan.capped }) }}</p>
            <p v-if="plan.noMode2" class="pro__note pro__note--info" data-testid="pro-no-mode2">{{ t('pro.noMode2') }}</p>
            <p v-if="isSensitive" class="pro__note pro__note--info" data-testid="pro-sensitive">{{ t('pro.sensitive') }}</p>
            <p v-if="chosen.game === 'CS2'" class="pro__note" data-testid="pro-cs2">{{ t('pro.cs2Note') }}</p>
            <p v-if="chosen.id === 'tenz'" class="pro__note" data-testid="pro-tenz">{{ t('pro.tenzNote') }}</p>
            <p v-if="chosen.snap" class="pro__note" data-testid="pro-snap">{{ t('pro.snapNote') }}</p>
            <p class="pro__note" data-testid="pro-scope">{{ t('pro.scope') }}</p>
            <p class="pro__note pro__note--source" data-testid="pro-source">{{ sourceParts.before }}<span v-if="sourceParts.date" class="pro__date">{{ sourceParts.date }}</span>{{ sourceParts.after }}</p>
            <p class="pro__note pro__note--source" data-testid="pro-disclaimer">{{ t('pro.disclaimer') }}</p>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <Button variant="primary" :disabled="applyDisabled" data-testid="pro-apply" @click="onApply">
        {{ t('pro.apply') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.pro-dlg {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  min-width: 0;
}

.pro__search {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-3);
}

.pro__search:focus-within {
  border-color: var(--acc);
  box-shadow: var(--focus-ring);
}

.pro__search > svg {
  flex: none;
}

.pro__search-in {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--fg-1);
  font: inherit;
  font-size: var(--fs-body);
  outline: none;
}

/* The ring is on the whole field, never a second one around the text. */
.pro__search-in:focus-visible {
  outline: none;
  box-shadow: none;
}

.pro__search-in::placeholder {
  color: var(--fg-3);
}

.pro__search-in::-webkit-search-cancel-button {
  filter: grayscale(1);
}

.pro__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.pro__chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 4px 9px;
  border: 1px solid var(--line-2);
  border-radius: 999px;
  background: var(--bg-3);
  color: var(--fg-2);
  font-size: var(--fs-caption);
  font-weight: 500;
  line-height: 1.3;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}

.pro__chip:hover {
  background: var(--bg-4);
  border-color: var(--line-3);
  color: var(--fg-1);
}

.pro__chip[aria-pressed='true'] {
  background: var(--sel-bg);
  border-color: var(--acc-line);
  color: var(--fg-1);
}

.pro__chip-count {
  color: var(--fg-3);
}

.pro__chip[aria-pressed='true'] .pro__chip-count {
  color: var(--fg-2);
}

.pro {
  display: grid;
  grid-template-columns: 184px minmax(0, 1fr);
  gap: var(--s-4);
  align-items: start;
}

.pro__side {
  min-width: 0;
}

.pro__list {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
  max-height: 460px;
  overflow-y: auto;
  /* Room for the focus ring, taken back so the list lines up with the search field. */
  margin: -3px;
  padding: 3px;
}

.pro__nomatch {
  margin: 0;
  font-size: var(--fs-label);
  color: var(--fg-3);
}

.pro__nomatch:not(:empty) {
  padding: 10px 4px;
}

.pro__item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-3);
  color: var(--fg-2);
  text-align: left;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}

.pro__item:hover {
  background: var(--bg-4);
  border-color: var(--line-3);
  color: var(--fg-1);
}

.pro__item[aria-checked='true'] {
  background: var(--sel-bg);
  border-color: var(--acc-line);
  color: var(--fg-1);
}

.pro__name {
  max-width: 100%;
  font-size: var(--fs-body);
  font-weight: 600;
  color: var(--fg-1);
  overflow-wrap: anywhere;
}

.pro__sub {
  max-width: 100%;
  font-size: var(--fs-caption);
  color: var(--fg-3);
  overflow-wrap: break-word;
}

.pro__item[aria-checked='true'] .pro__sub {
  color: var(--fg-2);
}

.pro__detail {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  min-width: 0;
}

.pro__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-2);
}

.pro__player {
  font-size: var(--fs-card);
  font-weight: 600;
  color: var(--fg-1);
  overflow-wrap: anywhere;
}

.pro__meta {
  font-size: var(--fs-label);
  color: var(--fg-3);
}

.pro__badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border: 1px solid var(--line-2);
  border-radius: 999px;
  background: var(--bg-3);
  color: var(--fg-2);
  font-size: var(--fs-caption);
  font-weight: 500;
  line-height: 1.4;
}

.pro__groups {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}

.pro__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-radius: var(--r-control);
  background: var(--bg-1);
}

.pro__more-item {
  display: flex;
}

.pro__more {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 5px 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-3);
  color: var(--fg-1);
  font-size: var(--fs-label);
  font-weight: 500;
  text-align: left;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease);
}

.pro__more:hover {
  background: var(--bg-4);
  border-color: var(--line-3);
}

.pro__keys {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}

.pro__key {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--line-2);
  border-radius: 4px;
  background: var(--bg-3);
  color: var(--fg-1);
  font-family: inherit;
  font-size: var(--fs-caption);
  font-weight: 500;
  line-height: 1.4;
}

.pro__rest {
  font-size: var(--fs-label);
  color: var(--fg-2);
}

.pro__val {
  font-size: var(--fs-label);
  font-weight: 500;
  color: var(--fg-1);
  white-space: nowrap;
}

.pro__notes {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}

.pro__note {
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-2);
}

.pro__note--info {
  padding: 6px 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-3);
  color: var(--fg-1);
}

.pro__note--warn {
  padding: 6px 10px;
  border-radius: var(--r-control);
  background: color-mix(in srgb, var(--warn) 14%, var(--tint-base));
  color: var(--fg-1);
}

.pro__note--source {
  font-size: var(--fs-caption);
  color: var(--fg-3);
}

.pro__date {
  white-space: nowrap;
}

@media (max-width: 560px) {
  .pro {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--s-3);
  }

  .pro__list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--s-1);
    max-height: 240px;
  }

  .pro__row {
    flex-direction: column;
    align-items: flex-start;
  }

  .pro__val {
    white-space: normal;
    overflow-wrap: break-word;
    max-width: 100%;
  }
}
</style>
