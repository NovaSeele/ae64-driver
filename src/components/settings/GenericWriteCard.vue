<script setup lang="ts">
// Generic keyboard write card (DESIGN MKB §14.3.3, §14.4.1–§14.4.3, §14.5, §14.11, §14.12, §14.15, §14.16, v6.47e, v6.48).
// Lazily accesses `useMkbwStore()` only when `isMkbwUiShown(device)` is true (RG6(u)).
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { IconExternalLink } from '@tabler/icons-vue';
import Card from '../ui/Card.vue';
import Button from '../ui/Button.vue';
import Dialog from '../ui/Dialog.vue';
import { useDeviceStore } from '../../stores/device';
import {
  ALL_WRITE_KINDS,
  MKBW_BACKUP_FILE_MAX_BYTES,
  appBuildVersion,
  restoreResultOf,
  useMkbwStore,
} from '../../stores/mkbw';
import type {
  MkbwBackup,
  MkbwJournalEntry,
  RestoreResult,
} from '../../stores/mkbw';
import { ReportedError, isReported } from '../../stores/sync';
import {
  downloadBaselineBackup,
  downloadJsonFile,
  GITHUB_WRITE_ERROR_ISSUE_URL,
  isMkbwUiShown,
  isMkbwUnlistedCardShown,
} from '../../lib/mkbwUi';
import {
  isOtherModeEntry,
  partitionJournalByMode,
} from '../../lib/mkbwRestore';
import { deniedText } from '../../lib/deniedText';
import { WRITE_KIND_KEY } from '../../lib/writeKindLabel';
import { MkbwSentenceError, formatMessage, msg, readErrorDesc } from '../../lib/readErrorText';
import type { StoredMessage } from '../../lib/readErrorText';
import { t } from '../../i18n/vi';

const device = useDeviceStore();
const showGeneric = computed(() => isMkbwUiShown(device));
const showUnlisted = computed(() => isMkbwUnlistedCardShown(device));
// Lazy instantiation (RG6(u)): never created on AE64, ae64-unlisted, or disconnected.
const mkbw = computed(() => (showGeneric.value ? useMkbwStore() : null));

const headingEl = ref<HTMLElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

function focusHeading() {
  headingEl.value?.focus();
}

defineExpose({ focusHeading });

function cardRoot(): HTMLElement | null {
  const el = headingEl.value?.closest<HTMLElement>('[data-testid="mkbw-write-card"]') ?? null;
  return el && el.isConnected ? el : null;
}

function queryEnabled(testId: string): HTMLElement | null {
  const el = cardRoot()?.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null;
  if (!el || !el.isConnected || (el as HTMLButtonElement).disabled) return null;
  return el;
}

// E2 (v6.48e): when an action disables or removes the focused control, move focus instead of leaving it on body.
async function refocusIfLost(pick: () => HTMLElement | null | undefined) {
  await nextTick();
  if (!cardRoot()) return;
  const active = document.activeElement;
  if (active !== document.body && active !== null) return;
  const el = pick();
  if (el && el.isConnected && !(el as HTMLButtonElement).disabled) el.focus();
}

// Local card state (reset on reconnect)
const backupBusy = ref(false);
const backupErrorMsg = ref<StoredMessage | null>(null);
const backupError = computed(() => (backupErrorMsg.value ? formatMessage(backupErrorMsg.value) : null));
const factsBusy = ref(false);
const keepBusy = ref(false);
const keepFailResult = shallowRef<{ ok: boolean; reason?: string } | null>(null);
const keepError = computed(() => (keepFailResult.value && !keepFailResult.value.ok ? (keepFailResult.value.reason ?? null) : null));
const restoreResult = shallowRef<RestoreResult | null>(null);
const reportFileName = ref('');

// In-page dialogs (never native alert/confirm/prompt)
const discardOpen = ref(false);
const keepOpen = ref(false);
const rebackupOpen = ref(false);
const rebackupReturnId = ref<'mkbw-rebackup' | 'mkbw-keep-rebackup'>('mkbw-rebackup');
const reportDialogOpen = ref(false);

function openRebackup(id: 'mkbw-rebackup' | 'mkbw-keep-rebackup') {
  rebackupReturnId.value = id;
  rebackupOpen.value = true;
}

// S2F-R2 (MWR5-5 / MWR5-8): keep the exact map snapshot rendered on screen and pass it to dismissNoserialNotice.
const renderedNoserial = ref<Record<string, number>>({});
watch(
  () => [device.connection, mkbw.value?.noserialUncheckedShown] as const,
  ([, shown]) => {
    renderedNoserial.value = shown ? { ...shown } : {};
  },
  { immediate: true },
);
const noserialCount = computed(() =>
  Object.values(renderedNoserial.value).reduce((sum, n) => sum + n, 0),
);

watch(
  () => device.connection,
  () => {
    backupErrorMsg.value = null;
    keepFailResult.value = null;
    restoreResult.value = null;
    discardOpen.value = false;
    keepOpen.value = false;
    rebackupOpen.value = false;
    reportDialogOpen.value = false;
  },
);

const activeReplugResult = computed(() => {
  const r = mkbw.value?.lastReplugCheck ?? null;
  if (!r) return null;
  return r.profile === null || r.profile === device.activeProfile ? r : null;
});

const hasStopOrPause = computed(() => {
  const s = mkbw.value;
  if (!s) return false;
  return (
    s.boardStop !== null
    || s.sessionStop !== null
    || s.journalPaused
    || s.unreadableRecord !== null
    || s.denyEntry !== null
  );
});

const showRecoveryPanel = computed(() => {
  const s = mkbw.value;
  if (!s) return false;
  return (
    s.boardStop !== null
    || s.sessionStop !== null
    || s.shownJournal.length > 0
    || s.replugChecking
    || activeReplugResult.value !== null
    || s.unreadableRecord !== null
    || s.pendingDiscardUnreadable
    || s.denyEntry !== null
  );
});

function isUncheckedEntry(entry: MkbwJournalEntry): boolean {
  return entry.state !== 'differs';
}

function journalTargetKey(profile: number | null, target: string): string {
  return `${profile ?? 'global'}:${target}`;
}

interface ShownJournalLine {
  entry: MkbwJournalEntry;
  showStillDiffTag: boolean;
}

const hasUncheckedOnCommit = computed(() =>
  !!mkbw.value && mkbw.value.shownJournal.some((e) => e.applied === 'onCommit' && isUncheckedEntry(e)),
);

const hasUncheckedJournal = computed(() =>
  !!mkbw.value && mkbw.value.shownJournal.some(isUncheckedEntry),
);

const atOnceDiffersEntries = computed(() =>
  mkbw.value
    ? mkbw.value.shownJournal.filter((e) => e.applied === 'atOnce' && e.state === 'differs')
    : [],
);

const showRecoverySteps = computed(() =>
  hasUncheckedOnCommit.value || hasUncheckedJournal.value || atOnceDiffersEntries.value.length > 0,
);

// DESIGN v6.48m M2: oldest first, skipping an entry whose every target is already covered by an older shown entry
// of the same profile; a skipped entry in 'differs' still sets the "vẫn khác" tag on the covering line(s).
const shownJournalLines = computed<ShownJournalLine[]>(() => {
  const s = mkbw.value;
  if (!s) return [];
  const gone = s.goneJournalIds;
  const otherMode = s.otherModeJournalIds;
  const lines: ShownJournalLine[] = [];
  const coveredByTarget = new Map<string, ShownJournalLine>();
  for (const entry of s.shownJournal) {
    const isDiffTag = entry.state === 'differs'
      && !gone.has(entry.id)
      && !otherMode.has(entry.id)
      && !isOtherModeEntry(entry, device.keyboardMode);
    const keys = entry.targets.map((tg) => journalTargetKey(entry.profile, tg.target));
    if (keys.length > 0 && keys.every((k) => coveredByTarget.has(k))) {
      if (isDiffTag) {
        for (const k of keys) coveredByTarget.get(k)!.showStillDiffTag = true;
      }
      continue;
    }
    const line: ShownJournalLine = { entry, showStillDiffTag: isDiffTag };
    lines.push(line);
    for (const k of keys) {
      if (!coveredByTarget.has(k)) coveredByTarget.set(k, line);
    }
  }
  return lines;
});

const differsEntries = computed(() => {
  const s = mkbw.value;
  if (!s) return [];
  const { matching } = partitionJournalByMode(s.shownBlockingEntries, device.keyboardMode);
  return matching.filter((e) => e.state === 'differs' && !s.otherModeJournalIds.has(e.id));
});

const differsTargetCount = computed(() => {
  const seen = new Set<string>();
  for (const e of differsEntries.value) {
    for (const tg of e.targets) seen.add(journalTargetKey(e.profile, tg.target));
  }
  return seen.size;
});

const hasGoneEntries = computed(() =>
  !!mkbw.value
  && mkbw.value.shownBlockingEntries.some((e) => mkbw.value!.goneJournalIds.has(e.id)),
);

const hasOtherModeEntries = computed(() => {
  const s = mkbw.value;
  if (!s) return false;
  const { otherMode } = partitionJournalByMode(s.shownBlockingEntries, device.keyboardMode);
  return otherMode.length > 0 || s.shownBlockingEntries.some((e) => s.otherModeJournalIds.has(e.id));
});

const canOfferKeep = computed(() => differsTargetCount.value > 0 || hasGoneEntries.value || hasOtherModeEntries.value);

// S2F-5 + KS1 (MW9-13): keep visible (disabled) when denyEntry !== null on an older-build board stop.
const showRetryAfterUpdate = computed(() => {
  const s = mkbw.value;
  if (!s) return false;
  return s.unreadableRecord === null && s.boardStop !== null && s.boardStop.build !== appBuildVersion();
});

// Pre-click restore start refusals via the store's own restoreStartRefusal (v6.48, §14.12).
const baselineRestoreRefusal = computed<string | null>(() => {
  const s = mkbw.value;
  if (!s) return null;
  void device.addressFailureTick;
  void s.featureChecks;
  void s.journal;
  return s.restoreStartRefusal({ kind: 'baseline', profile: device.activeProfile });
});

const journalRestoreRefusal = computed<string | null>(() => {
  const s = mkbw.value;
  if (!s) return null;
  void device.addressFailureTick;
  void device.keyboardMode;
  void s.featureChecks;
  void s.journal;
  return s.restoreStartRefusal({ kind: 'journal' });
});

const filePickRefusal = computed<string | null>(() => {
  const s = mkbw.value;
  if (!s) return null;
  void device.addressFailureTick;
  void s.featureChecks;
  const r = s.restoreStartRefusal({ kind: 'file', json: null });
  return r === t('mkbw.restore.invalidFile', { field: 'root' }) ? null : r;
});

/** The reason under a restore button. While a restore runs the progress line says it; the button keeps its title. */
function refusalLine(reason: string | null): string | null {
  return mkbw.value?.restoreRunning ? null : reason;
}

const baselineFitCount = computed<number>(() => {
  const s = mkbw.value;
  if (!s) return 0;
  return s.restoreFitCount({ kind: 'baseline', profile: device.activeProfile });
});

const journalFitCount = computed<number>(() => {
  const s = mkbw.value;
  if (!s) return 0;
  void device.keyboardMode;
  return s.restoreFitCount({ kind: 'journal' });
});

const storedBaselines = computed(() => {
  const s = mkbw.value;
  if (!s) return [];
  void s.featureChecks;
  void s.journal;
  const list: { profile: number; backup: MkbwBackup }[] = [];
  for (let p = 0; p < 4; p++) {
    const b = s.getBaseline(p);
    if (b) list.push({ profile: p, backup: b });
  }
  return list;
});

const activeBaseline = computed(() => {
  const s = mkbw.value;
  if (!s) return null;
  return s.getBaseline(device.activeProfile);
});

const inlineWriteError = computed(() =>
  mkbw.value?.enableError ?? mkbw.value?.baselineError ?? null,
);

/** The recovery panel has its own "back up again" button; the one in the backups section is hidden meanwhile. */
const panelOffersRebackup = computed(() => showRecoveryPanel.value && canOfferKeep.value && activeBaseline.value !== null);

interface CardStatus {
  text: string;
  warn: boolean;
  canRetry: boolean;
}

// DESIGN v6.49 P7 / D-1, F-G-9: top status line (nothing when writes are fully on or journal pause panel owns recovery).
const cardStatus = computed<CardStatus | null>(() => {
  const s = mkbw.value;
  if (!s) return null;
  if (s.writesActive) {
    if (!s.profileReadFailed) return null;
    return s.backupReading
      ? { text: t('mkbw.auto.reading'), warn: false, canRetry: false }
      : { text: s.factsReadError!, warn: true, canRetry: true };
  }
  if (!s.allGlobalChecksPass) {
    const reason = s.firstFailedGlobalCheck?.reason ?? '';
    return reason ? { text: reason, warn: true, canRetry: false } : null;
  }
  if (s.sessionStop !== null) {
    return { text: s.sessionStop.reason || s.refusalReason(), warn: true, canRetry: false };
  }
  if (s.journalPaused) return null;
  if (s.backupReading) {
    return { text: t('mkbw.auto.reading'), warn: false, canRetry: false };
  }
  if (s.factsReadError) {
    return { text: s.factsReadError, warn: true, canRetry: true };
  }
  // F-P2-2: writes are off here, so the item-8 "blocked this write" sentence would describe a write that never happened.
  const reason = s.refusalReason();
  return { text: reason === t('mkbw.refusal.blocked') ? t('mkbw.auto.notOn') : reason, warn: true, canRetry: true };
});

/** A sentence for a place below the status line, or null when the status line already says it. */
function unlessInStatus(text: string | null | undefined): string | null {
  return text && text !== cardStatus.value?.text ? text : null;
}

const stopReasonLine = computed(() => unlessInStatus(mkbw.value?.boardStop?.reason ?? mkbw.value?.sessionStop?.reason));

const unreadableLine = computed(() => {
  const un = mkbw.value?.unreadableRecord;
  return un ? unlessInStatus(t(un.kind === 'newerVersion' ? 'mkbw.e7.newerVersion' : 'mkbw.e7.unreadable')) : null;
});

const killedLine = computed(() => {
  const entry = mkbw.value?.denyEntry;
  return entry ? unlessInStatus(deniedText(entry)) : null;
});

const writeErrorLine = computed(() => unlessInStatus(inlineWriteError.value));

/** Features that are off; not the ones still being read, and none while a global check fails (the status line has that reason). */
const offFeatures = computed(() => {
  const s = mkbw.value;
  if (!s || !s.allGlobalChecksPass) return [];
  const notRead = t('mkbw.feat.notRead');
  return ALL_WRITE_KINDS.map((kind) => s.featureChecks[kind]).filter((f) => !f.ok && f.reason !== notRead);
});

const showFactsErrorBar = computed(() => {
  const s = mkbw.value;
  return !!s?.factsReadError && !s.backupReading && cardStatus.value?.text !== s.factsReadError;
});

const restoreStatusLine = computed(() => {
  const s = mkbw.value;
  if (!s || !s.restoreRunning) return '';
  return s.restorePhase ? t('mkbw.restore.runningPhase', { phase: s.restorePhase }) : t('mkbw.restore.running');
});

function atOnceWhat(entry: MkbwJournalEntry): string {
  if (entry.kind === 'profileSelect') return t('mkbw.restore.phaseProfile');
  if (entry.kind === 'rgbSleep') return t('mkbw.restore.phaseRgbSleep');
  if (entry.kind === 'profileName') {
    const raw = entry.targets.find((tg) => tg.target.startsWith('profileName:'))?.target.slice(12);
    const parsed = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : (entry.profile ?? device.activeProfile);
    return t('mkbw.restore.jobName', { n: parsed + 1 });
  }
  return t(WRITE_KIND_KEY[entry.kind]);
}

function journalProfileLabel(entry: MkbwJournalEntry): string {
  return entry.profile === null ? t('mkbw.profile.global') : `profile ${entry.profile + 1}`;
}

function onDismissNoserial() {
  const s = mkbw.value;
  if (!s) return;
  s.dismissNoserialNotice({ ...renderedNoserial.value });
}

async function onRetryFacts() {
  const s = mkbw.value;
  if (!s || factsBusy.value || s.restoreRunning) return;
  factsBusy.value = true;
  const connAtClick = device.connection;
  try {
    await s.retryFactsRead();
  } finally {
    factsBusy.value = false;
    if (device.connection === connAtClick) {
      await refocusIfLost(() =>
        queryEnabled('mkbw-status-retry')
        ?? queryEnabled('mkbw-facts-retry')
        ?? headingEl.value,
      );
    }
  }
}

async function onRetryReplug() {
  const s = mkbw.value;
  if (!s || s.replugChecking || s.restoreRunning) return;
  await s.runReplugCheck();
}

function onConfirmDiscard() {
  const s = mkbw.value;
  discardOpen.value = false;
  if (!s) return;
  s.requestDiscardUnreadableRecord();
}

async function onConfirmKeep() {
  const s = mkbw.value;
  keepOpen.value = false;
  if (!s || keepBusy.value) return;
  keepBusy.value = true;
  keepFailResult.value = null;
  const connAtClick = device.connection;
  try {
    const res = await s.keepCurrentValues();
    if (!res.ok) keepFailResult.value = res;
  } finally {
    keepBusy.value = false;
    if (device.connection === connAtClick) {
      await refocusIfLost(() => headingEl.value);
    }
  }
}

function cardErrorDesc(err: unknown): StoredMessage {
  if (err instanceof ReportedError && err.descriptor) return err.descriptor;
  if (err instanceof MkbwSentenceError && err.descriptor) return err.descriptor;
  if (isReported(err) && err instanceof Error) return { raw: err.message };
  return readErrorDesc(err);
}

async function onConfirmRebackup() {
  const s = mkbw.value;
  rebackupOpen.value = false;
  if (!s || backupBusy.value) return;
  backupBusy.value = true;
  backupErrorMsg.value = null;
  const connAtClick = device.connection;
  const targetId = rebackupReturnId.value;
  try {
    const exp = await s.rebackupProfile();
    if (device.connection !== connAtClick) return;
    downloadJsonFile(exp.fileName, exp.json);
  } catch (err) {
    if (device.connection !== connAtClick) return;
    backupErrorMsg.value = cardErrorDesc(err);
  } finally {
    backupBusy.value = false;
    if (device.connection === connAtClick) {
      await refocusIfLost(() => queryEnabled(targetId) ?? headingEl.value);
    }
  }
}

function onDownloadBaseline(profile: number, backup: MkbwBackup) {
  downloadBaselineBackup(profile, backup);
}

async function runRestoreAction(fn: () => Promise<RestoreResult>, returnTestId: string) {
  restoreResult.value = null;
  const connAtClick = device.connection;
  try {
    const res = await fn();
    if (device.connection === connAtClick) restoreResult.value = res;
  } catch (err) {
    if (device.connection !== connAtClick) return;
    restoreResult.value = restoreResultOf(false, cardErrorDesc(err));
  } finally {
    if (device.connection === connAtClick) {
      await refocusIfLost(() => queryEnabled(returnTestId) ?? headingEl.value);
    }
  }
}

function onRestoreBaseline() {
  const s = mkbw.value;
  if (!s || baselineRestoreRefusal.value !== null) return;
  void runRestoreAction(() => s.restoreFromBaseline(device.activeProfile), 'mkbw-restore-baseline');
}

function onRestoreJournal() {
  const s = mkbw.value;
  if (!s || journalRestoreRefusal.value !== null) return;
  void runRestoreAction(() => s.restoreJournal(), 'mkbw-restore-journal');
}

function triggerFilePick() {
  if (filePickRefusal.value !== null) return;
  fileInput.value?.click();
}

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsText(file);
  });
}

async function onBackupFilePicked(ev: Event) {
  const input = ev.target as HTMLInputElement | null;
  const file = input?.files?.[0] ?? null;
  if (input) input.value = '';
  const s = mkbw.value;
  if (!file || !s) return;

  if (file.size > MKBW_BACKUP_FILE_MAX_BYTES) {
    restoreResult.value = restoreResultOf(false, msg('mkbw.restore.fileTooLarge'));
    await refocusIfLost(() => queryEnabled('mkbw-restore-file') ?? headingEl.value);
    return;
  }

  let text: string;
  try {
    text = await readFileText(file);
  } catch {
    restoreResult.value = restoreResultOf(false, msg('mkbw.restore.invalidFile', { field: 'json' }));
    await refocusIfLost(() => queryEnabled('mkbw-restore-file') ?? headingEl.value);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    restoreResult.value = restoreResultOf(false, msg('mkbw.restore.invalidFile', { field: 'json' }));
    await refocusIfLost(() => queryEnabled('mkbw-restore-file') ?? headingEl.value);
    return;
  }

  await runRestoreAction(() => s.restoreFromFile(parsed), 'mkbw-restore-file');
}

function onSaveReport() {
  const s = mkbw.value;
  if (!s) return;
  const res = s.buildWriteReport();
  downloadJsonFile(res.fileName, res.json);
  reportFileName.value = res.fileName;
  reportDialogOpen.value = true;
}
</script>

<template>
  <!-- Variant A: ae64-unlisted (F8, §14.3.3) -->
  <Card v-if="showUnlisted" data-testid="mkbw-unlisted-card">
    <template #title>
      <span ref="headingEl" tabindex="-1" class="mkbw-heading" data-testid="mkbw-card-heading">{{ t('mkbw.banner.pausedTitle') }}</span>
    </template>
    <p class="mkbw-body">
      {{ t('mkbw.e1.unlisted', { board: (device.info?.boardIdHex ?? '').toUpperCase() }) }}
    </p>
    <p class="mkbw-body">
      <RouterLink to="/diagnostics" class="mkbw-link" data-testid="mkbw-unlisted-export-link">
        {{ t('mkb.export.button') }}
      </RouterLink>
    </p>
  </Card>

  <!-- Variant B: generic keyboard (MKB-W) -->
  <Card
    v-else-if="showGeneric && mkbw"
    class="mkbw-card"
    :class="{ 'mkbw-card--warn': hasStopOrPause }"
    data-testid="mkbw-write-card"
  >
    <template #title>
      <span ref="headingEl" tabindex="-1" class="mkbw-heading" data-testid="mkbw-card-heading">{{ t('mkbw.card.title') }}</span>
    </template>

    <p class="mkbw-body">{{ t('mkbw.card.body', { name: device.displayName }) }}</p>

    <!-- Persistent top write-status live region (DESIGN v6.49 P7 / D-1) -->
    <div class="mkbw-status-live" role="status" data-testid="mkbw-status">
      <div v-if="cardStatus" class="mkbw-status">
        <p :class="cardStatus.warn ? 'mkbw-warn' : 'mkbw-note'">{{ cardStatus.text }}</p>
        <Button
          v-if="cardStatus.canRetry"
          size="sm"
          variant="secondary"
          :loading="factsBusy"
          :disabled="mkbw.restoreRunning"
          data-testid="mkbw-status-retry"
          @click="onRetryFacts"
        >
          {{ t('mkbw.facts.readAgain') }}
        </Button>
      </div>
    </div>

    <!-- Recovery / Stop / Replug / Unreadable / Killed panel (§14.11, §14.12, §14.15) -->
    <section v-if="showRecoveryPanel" class="mkbw-section mkbw-recovery" data-testid="mkbw-recovery-panel">
      <h4 class="mkbw-subhead">{{ t('mkbw.card.recoveryHeading') }}</h4>

      <!-- Unreadable stored record (S2PB-5 / V14-2) -->
      <template v-if="mkbw.unreadableRecord">
        <p v-if="unreadableLine" class="mkbw-warn" role="note" data-testid="mkbw-unreadable-msg">{{ unreadableLine }}</p>
        <div v-if="mkbw.canDiscardUnreadableRecord" class="mkbw-row">
          <Button variant="danger" size="sm" data-testid="mkbw-discard-record" @click="discardOpen = true">
            {{ t('mkbw.storage.discardAction') }}
          </Button>
        </div>
      </template>
      <p v-if="mkbw.pendingDiscardUnreadable" class="mkbw-note" role="status" data-testid="mkbw-discard-replug">
        {{ t('mkbw.storage.discardReplugPrompt') }}
      </p>

      <!-- Stop reason, when the status line above says something else -->
      <p v-if="stopReasonLine" class="mkbw-warn" data-testid="mkbw-stop-reason">{{ stopReasonLine }}</p>

      <!-- Replug check status & result (profile-scoped, C3-R5, v6.47e) -->
      <div class="mkbw-replug-live" role="status" data-testid="mkbw-replug-status">
        <p v-if="mkbw.replugChecking" class="mkbw-note">{{ t('mkbw.replug.checking') }}</p>
        <p v-else-if="activeReplugResult" class="mkbw-note" :class="{ 'mkbw-warn': activeReplugResult.failed }">
          {{ activeReplugResult.message }}
        </p>
      </div>
      <div v-if="activeReplugResult?.failed || (activeReplugResult?.otherModeCount ?? 0) > 0" class="mkbw-row">
        <Button
          size="sm"
          variant="secondary"
          :disabled="mkbw.replugChecking || mkbw.restoreRunning"
          data-testid="mkbw-replug-retry"
          @click="onRetryReplug"
        >
          {{ t('mkbw.facts.readAgain') }}
        </Button>
      </div>

      <!-- Open journal entries (v6.48m M2: one line per uncovered target set, oldest first) -->
      <ul v-if="shownJournalLines.length > 0" class="mkbw-list" data-testid="mkbw-journal-list">
        <li v-for="line in shownJournalLines" :key="line.entry.id" class="mkbw-journal-item">
          <span>{{ t('mkbw.stop.journalItem', { what: t(WRITE_KIND_KEY[line.entry.kind]), profile: journalProfileLabel(line.entry) }) }}</span>
          <span
            v-if="line.showStillDiffTag"
            class="mkbw-tag"
            data-testid="mkbw-still-diff-tag"
          >{{ t('mkbw.replug.stillDiffTag') }}</span>
        </li>
      </ul>

      <!-- Conditional recovery steps (v6.48m M1: stepUnplug / stepReconnect only while unchecked; omit empty list) -->
      <ol
        v-if="showRecoverySteps"
        class="mkbw-steps-list"
        data-testid="mkbw-recovery-steps"
      >
        <li v-if="hasUncheckedOnCommit" data-testid="mkbw-step-unplug">{{ t('mkbw.stop.stepUnplug') }}</li>
        <li v-if="hasUncheckedJournal" data-testid="mkbw-step-reconnect">
          {{ t('mkbw.stop.stepReconnect') }}
        </li>
        <li v-for="e in atOnceDiffersEntries" :key="e.id" data-testid="mkbw-step-at-once">
          {{ t('mkbw.stop.stepAtOnce', { what: atOnceWhat(e) }) }}
        </li>
      </ol>

      <!-- Recovery actions -->
      <div class="mkbw-actions">
        <div v-if="differsTargetCount > 0" class="mkbw-action-item">
          <Button
            variant="primary"
            size="sm"
            :disabled="journalRestoreRefusal !== null"
            :title="journalRestoreRefusal ?? undefined"
            :aria-describedby="journalFitCount > 0 && !journalRestoreRefusal ? 'mkbw-restore-journal-fit' : undefined"
            data-testid="mkbw-restore-journal"
            @click="onRestoreJournal"
          >
            {{ t('mkbw.replug.restoreK', { k: differsTargetCount }) }}
          </Button>
          <span
            v-if="refusalLine(journalRestoreRefusal) && !mkbw.denyEntry"
            class="mkbw-refusal"
            data-testid="mkbw-restore-journal-reason"
          >{{ journalRestoreRefusal }}</span>
          <span
            v-else-if="journalFitCount > 0 && !journalRestoreRefusal"
            id="mkbw-restore-journal-fit"
            class="mkbw-refusal"
            data-testid="mkbw-restore-journal-fit"
          >{{ t('mkbw.restore.willFit', { k: journalFitCount }) }}</span>
        </div>

        <template v-if="canOfferKeep">
          <Button
            variant="secondary"
            size="sm"
            :disabled="mkbw.restoreRunning || keepBusy"
            data-testid="mkbw-keep-values"
            @click="keepOpen = true"
          >
            {{ t('mkbw.replug.keep') }}
          </Button>
          <Button
            v-if="panelOffersRebackup"
            variant="ghost"
            size="sm"
            :disabled="mkbw.restoreRunning || backupBusy"
            data-testid="mkbw-keep-rebackup"
            @click="openRebackup('mkbw-keep-rebackup')"
          >
            {{ t('mkbw.backup.again') }}
          </Button>
        </template>

        <div class="mkbw-action-item">
          <Button
            variant="secondary"
            size="sm"
            :disabled="baselineRestoreRefusal !== null"
            :title="baselineRestoreRefusal ?? undefined"
            :aria-describedby="baselineFitCount > 0 && !baselineRestoreRefusal ? 'mkbw-restore-baseline-fit' : undefined"
            data-testid="mkbw-restore-baseline"
            @click="onRestoreBaseline"
          >
            {{ t('mkbw.stop.restoreFromBackup') }}
          </Button>
          <span
            v-if="refusalLine(baselineRestoreRefusal) && !mkbw.denyEntry"
            class="mkbw-refusal"
            data-testid="mkbw-restore-baseline-reason"
          >{{ baselineRestoreRefusal }}</span>
          <span
            v-else-if="baselineFitCount > 0 && !baselineRestoreRefusal"
            id="mkbw-restore-baseline-fit"
            class="mkbw-refusal"
            data-testid="mkbw-restore-baseline-fit"
          >{{ t('mkbw.restore.willFit', { k: baselineFitCount }) }}</span>
        </div>

        <div class="mkbw-action-item">
          <Button
            variant="secondary"
            size="sm"
            :disabled="filePickRefusal !== null"
            :title="filePickRefusal ?? undefined"
            data-testid="mkbw-restore-file"
            @click="triggerFilePick"
          >
            {{ t('mkbw.backup.pickFile') }}
          </Button>
          <span
            v-if="refusalLine(filePickRefusal) && !mkbw.denyEntry"
            class="mkbw-refusal"
            data-testid="mkbw-restore-file-reason"
          >{{ filePickRefusal }}</span>
        </div>

        <Button variant="ghost" size="sm" data-testid="mkbw-stop-report" @click="onSaveReport">
          {{ t('mkbw.report.save') }}
        </Button>
      </div>

      <p v-if="keepError" class="mkbw-warn" role="alert" data-testid="mkbw-keep-error">{{ keepError }}</p>

      <!-- S2F-5 retry after update (kept visible & disabled under KS1, MW9-13) -->
      <div v-if="showRetryAfterUpdate" class="mkbw-retry-update" data-testid="mkbw-retry-update">
        <p class="mkbw-note" data-testid="mkbw-updated-since">{{ t('mkbw.stop.updatedSince') }}</p>
        <div class="mkbw-row">
          <Button
            variant="secondary"
            size="sm"
            :disabled="!mkbw.canRetryAfterUpdate || mkbw.restoreRunning || mkbw.pendingRetryAfterUpdate"
            data-testid="mkbw-try-again"
            @click="mkbw.requestRetryAfterUpdate()"
          >
            {{ t('mkbw.stop.tryAgain') }}
          </Button>
        </div>
        <p v-if="mkbw.retryAfterUpdatePrompt" class="mkbw-note" role="status" data-testid="mkbw-retry-replug">
          {{ mkbw.retryAfterUpdatePrompt }}
        </p>
      </div>

      <!-- KS1 killed-board notices directly underneath disabled restore & retry buttons -->
      <div v-if="mkbw.denyEntry !== null" class="mkbw-killed" data-testid="mkbw-killed-block">
        <p v-if="killedLine" class="mkbw-warn" data-testid="mkbw-killed-reason">{{ killedLine }}</p>
        <p class="mkbw-note" data-testid="mkbw-killed-backup">{{ t('mkbw.e3.killedBackup') }}</p>
      </div>
    </section>

    <!-- Persistent restore progress & last result live region (§14.12, v6.48) -->
    <div class="mkbw-restore-live" role="status" data-testid="mkbw-restore-status">
      <p v-if="mkbw.restoreRunning" class="mkbw-note" data-testid="mkbw-restore-running">
        {{ restoreStatusLine }}
      </p>
      <p
        v-else-if="restoreResult"
        class="mkbw-note"
        :class="{ 'mkbw-warn': !restoreResult.ok }"
        data-testid="mkbw-restore-result"
      >
        {{ restoreResult.message }}
      </p>
    </div>

    <!-- Features that cannot be edited, with their reasons (§14.3.1, §14.18); global checks show in the status line above -->
    <section v-if="offFeatures.length > 0 || showFactsErrorBar" class="mkbw-section">
      <template v-if="offFeatures.length > 0">
        <h4 class="mkbw-subhead">{{ t('mkbw.card.featuresHeading') }}</h4>
        <ul class="mkbw-checks" data-testid="mkbw-feature-checks">
          <li v-for="f in offFeatures" :key="f.kind" class="mkbw-checks__row" :data-feature="f.kind">
            <span class="mkbw-checks__name">{{ t(WRITE_KIND_KEY[f.kind]) }}</span>
            <span class="mkbw-checks__state">{{ f.reason }}</span>
          </li>
        </ul>
      </template>

      <div v-if="showFactsErrorBar" class="mkbw-facts-err" data-testid="mkbw-facts-error-bar">
        <p class="mkbw-warn" data-testid="mkbw-facts-error">{{ mkbw.factsReadError }}</p>
        <Button
          size="sm"
          variant="secondary"
          :loading="factsBusy"
          :disabled="mkbw.restoreRunning"
          data-testid="mkbw-facts-retry"
          @click="onRetryFacts"
        >
          {{ t('mkbw.facts.readAgain') }}
        </Button>
      </div>
    </section>

    <!-- WR5 / S2F-R2 noserial notice and inline backup/write errors (opt-in steps and turn-off removed; DESIGN v6.49 P5) -->
    <section v-if="noserialCount > 0 || backupError || writeErrorLine" class="mkbw-section">
      <div v-if="noserialCount > 0" class="mkbw-noserial" role="note" data-testid="mkbw-noserial-notice">
        <p class="mkbw-warn">{{ t('mkbw.noserial.unchecked', { k: noserialCount }) }}</p>
        <Button size="sm" variant="secondary" data-testid="mkbw-noserial-dismiss" @click="onDismissNoserial">
          {{ t('mkbw.noserial.dismiss') }}
        </Button>
      </div>
      <p v-if="backupError" class="mkbw-warn" role="alert" data-testid="mkbw-backup-error">{{ backupError }}</p>
      <p v-if="writeErrorLine" class="mkbw-warn" role="alert" data-testid="mkbw-write-error">
        {{ writeErrorLine }}
      </p>
    </section>

    <!-- Backups section (§14.5, §14.12, §14.15, DESIGN v6.49 P6) -->
    <section class="mkbw-section" data-testid="mkbw-backups-section">
      <h4 class="mkbw-subhead">{{ t('mkbw.card.backupsHeading') }}</h4>
      <p v-if="mkbw.activeNoSerial" class="mkbw-note" data-testid="mkbw-noserial-memory-only">
        {{ t('mkbw.noserial.memoryOnly') }}
      </p>
      <p v-if="mkbw.backupReplacedNotice" class="mkbw-note" role="status" data-testid="mkbw-backup-replaced-notice">
        {{ mkbw.backupReplacedNotice }}
      </p>
      <div class="mkbw-actions">
        <Button
          v-for="item in storedBaselines"
          :key="item.profile"
          size="sm"
          variant="ghost"
          :data-testid="`mkbw-dl-baseline-${item.profile}`"
          @click="onDownloadBaseline(item.profile, item.backup)"
        >
          {{ t('mkbw.backup.download', { n: item.profile + 1 }) }}
        </Button>
        <Button
          v-if="!panelOffersRebackup && mkbw.unreadableRecord === null && !device.unknown.profiles"
          size="sm"
          variant="secondary"
          :disabled="mkbw.restoreRunning || backupBusy"
          data-testid="mkbw-rebackup"
          @click="openRebackup('mkbw-rebackup')"
        >
          {{ t('mkbw.backup.again') }}
        </Button>

        <template v-if="!showRecoveryPanel">
          <div class="mkbw-action-item">
            <Button
              variant="secondary"
              size="sm"
              :disabled="baselineRestoreRefusal !== null"
              :title="baselineRestoreRefusal ?? undefined"
              :aria-describedby="baselineFitCount > 0 && !baselineRestoreRefusal ? 'mkbw-restore-baseline-fit' : undefined"
              data-testid="mkbw-restore-baseline"
              @click="onRestoreBaseline"
            >
              {{ t('mkbw.stop.restoreFromBackup') }}
            </Button>
            <span
              v-if="refusalLine(baselineRestoreRefusal)"
              class="mkbw-refusal"
              data-testid="mkbw-restore-baseline-reason"
            >{{ baselineRestoreRefusal }}</span>
            <span
              v-else-if="baselineFitCount > 0 && !baselineRestoreRefusal"
              id="mkbw-restore-baseline-fit"
              class="mkbw-refusal"
              data-testid="mkbw-restore-baseline-fit"
            >{{ t('mkbw.restore.willFit', { k: baselineFitCount }) }}</span>
          </div>
          <div class="mkbw-action-item">
            <Button
              variant="secondary"
              size="sm"
              :disabled="filePickRefusal !== null"
              :title="filePickRefusal ?? undefined"
              data-testid="mkbw-restore-file"
              @click="triggerFilePick"
            >
              {{ t('mkbw.backup.pickFile') }}
            </Button>
            <span
              v-if="refusalLine(filePickRefusal)"
              class="mkbw-refusal"
              data-testid="mkbw-restore-file-reason"
            >{{ filePickRefusal }}</span>
          </div>
        </template>
      </div>
    </section>

    <!-- Error report footer (§14.16); while the recovery panel is shown, its own button is the one -->
    <div v-if="!showRecoveryPanel" class="mkbw-footer">
      <Button size="sm" variant="ghost" data-testid="mkbw-save-report" @click="onSaveReport">
        {{ t('mkbw.report.save') }}
      </Button>
    </div>

    <input
      ref="fileInput"
      type="file"
      accept=".json,application/json"
      hidden
      data-testid="mkbw-file-input"
      @change="onBackupFilePicked"
    >

    <!-- In-page confirmation & report dialogs -->
    <Dialog v-model:open="discardOpen" :title="t('mkbw.storage.discardAction')" :width="460" describe>
      <p class="mkbw-dialog-body">{{ t('mkbw.storage.discardConfirm') }}</p>
      <template #footer>
        <Button variant="ghost" @click="discardOpen = false">{{ t('pf.cancel') }}</Button>
        <Button variant="danger" data-testid="mkbw-discard-confirm" @click="onConfirmDiscard">
          {{ t('mkbw.storage.discardAction') }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model:open="keepOpen" :title="t('mkbw.replug.keep')" :width="460" describe>
      <p class="mkbw-dialog-body">{{ t('mkbw.replug.keepConfirm') }}</p>
      <template #footer>
        <Button variant="ghost" data-testid="mkbw-keep-cancel" @click="keepOpen = false">{{ t('pf.cancel') }}</Button>
        <Button variant="primary" data-testid="mkbw-keep-confirm" @click="onConfirmKeep">
          {{ t('mkbw.replug.keep') }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model:open="rebackupOpen" :title="t('mkbw.backup.again')" :width="460" describe>
      <p class="mkbw-dialog-body">
        {{ t('mkbw.backup.againConfirm', { n: device.activeProfile + 1 }) }}
      </p>
      <template #footer>
        <Button variant="ghost" data-testid="mkbw-rebackup-cancel" @click="rebackupOpen = false">{{ t('pf.cancel') }}</Button>
        <Button variant="primary" data-testid="mkbw-rebackup-confirm" @click="onConfirmRebackup">
          {{ t('mkbw.backup.again') }}
        </Button>
      </template>
    </Dialog>

    <Dialog v-model:open="reportDialogOpen" :title="t('mkbw.report.save')" :width="480" describe>
      <p class="mkbw-dialog-body" data-testid="mkbw-report-dialog-body">
        {{ t('mkbw.report.savedDialog', { file: reportFileName }) }}
      </p>
      <template #footer>
        <Button variant="ghost" @click="reportDialogOpen = false">{{ t('ui.close') }}</Button>
        <Button
          variant="primary"
          :href="GITHUB_WRITE_ERROR_ISSUE_URL"
          :icon="IconExternalLink"
          data-testid="mkbw-report-github"
        >
          {{ t('mkbw.report.openGithub') }}
        </Button>
      </template>
    </Dialog>
  </Card>
</template>

<style scoped>
/* A long label wraps instead of pushing the card wider than a narrow screen. */
.mkbw-card :deep(.btn) {
  max-width: 100%;
  height: auto;
  min-height: 28px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.mkbw-card--warn {
  border-left: 3px solid var(--warn);
}
.mkbw-heading:focus {
  outline: none;
}
.mkbw-heading:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
  border-radius: 3px;
}
.mkbw-body {
  margin: 0;
  color: var(--fg-2);
  font-size: var(--fs-body);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.mkbw-link {
  color: var(--fg-1);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.mkbw-link:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
  border-radius: 3px;
}
.mkbw-section {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding-top: var(--s-3);
  border-top: 1px solid var(--line-1);
  min-width: 0;
}
.mkbw-recovery {
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  border-left: 3px solid var(--warn);
  border-radius: var(--r-control);
  padding: var(--s-4);
}
.mkbw-subhead {
  margin: 0;
  font-size: var(--fs-label);
  font-weight: 600;
  color: var(--fg-1);
}
.mkbw-note {
  margin: 0;
  color: var(--fg-2);
  font-size: var(--fs-label);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.mkbw-warn {
  margin: 0;
  color: var(--fg-1);
  border-left: 3px solid var(--warn);
  padding-left: var(--s-3);
  font-size: var(--fs-label);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.mkbw-refusal {
  color: var(--fg-2);
  font-size: var(--fs-label);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.mkbw-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
  min-width: 0;
}
.mkbw-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
  min-width: 0;
}
.mkbw-action-item {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
  min-width: 0;
  max-width: 100%;
}
.mkbw-list,
.mkbw-steps-list {
  margin: 0;
  padding-left: var(--s-5);
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  color: var(--fg-1);
  font-size: var(--fs-label);
  line-height: 1.5;
}
.mkbw-journal-item {
  overflow-wrap: anywhere;
}
.mkbw-tag {
  display: inline-block;
  margin-left: var(--s-2);
  padding: 1px 6px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-3);
  color: var(--fg-1);
  font-size: var(--fs-label);
  font-weight: 600;
}
.mkbw-checks {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mkbw-checks__row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-2);
  font-size: var(--fs-label);
  line-height: 1.45;
  min-width: 0;
}
.mkbw-checks__name {
  font-weight: 600;
  color: var(--fg-1);
}
.mkbw-checks__state {
  color: var(--fg-1);
  overflow-wrap: anywhere;
}
.mkbw-status,
.mkbw-facts-err,
.mkbw-noserial,
.mkbw-retry-update,
.mkbw-killed {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--s-2);
}
.mkbw-status-live:empty,
.mkbw-replug-live:empty,
.mkbw-restore-live:empty {
  display: none;
}
.mkbw-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
  padding-top: var(--s-2);
  border-top: 1px solid var(--line-1);
}
.mkbw-dialog-body {
  margin: 0;
  line-height: 1.55;
  color: var(--fg-2);
  overflow-wrap: anywhere;
}
@media (width < 900px) {
  .shell--generic .mkbw-recovery {
    padding: var(--s-3);
  }
}
</style>
