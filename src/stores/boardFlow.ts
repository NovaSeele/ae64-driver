// UI flow store for AE64 full-board backup / restore and profile copy (QOL-2 step 3).
// Owns the active operation, dialog state, file download and result handling so leaving the
// Profile page during a run lets the run finish and still delivers the result as a toast.
import { defineStore, getActivePinia } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';
import { CLOSE_BLOCKED_EVENT, holdWindowClose } from '../data/desktopClose';
import { downloadKeyboardExport } from '../data/keyboardExport';
import { t } from '../i18n/vi';
import { BACKUP_MAX_BYTES, backupFileName, parseBackup } from '../lib/boardBackup';
import { planBoard } from '../lib/boardPlan';
import type { BoardPlan, PlanResult, Refusal, Selection } from '../lib/boardPlan';
import { PROFILE_SLOTS } from '../lib/boardState';
import type { BoardContext, BoardSource, LiveBoard } from '../lib/boardState';
import {
  PART_KEYS,
  PRECHECK_ERROR_CODES,
  WHY_KEYS,
  describeReadFailure,
  describeRunResult,
  groupLeftDifferences,
  liveSource,
  parseErrorKey,
  planMacrosRow,
  planProfileRow,
  planSettingsRow,
  refusalMessage,
} from '../lib/boardSummary';
import type { ProfileCounts, SingleProfileRowResult, SingleSharedRowResult, SummaryFormatters, TextSpec } from '../lib/boardSummary';
import { useToast } from '../components/ui/toast';
import { boardFingerprint } from '../lib/keptCopy';
import { planHasWrites, useBoardOpsStore } from './boardOps';
import type { BoardOpsRunOptions, BoardOpsSeen } from './boardOps';
import { useDeviceStore } from './device';

export type BoardFlowKind = 'restore-file' | 'restore-kept' | 'copy';
export type BoardBusyAction = 'download' | 'restore-file' | 'restore-kept' | 'copy';

export interface DialogProfileRow {
  /** Key used for ticking: source index in v2, 0 in v1. */
  rowKey: number;
  fromIndex: number;
  toIndex: number;
  sourceName: string;
  row: SingleProfileRowResult;
  counts: ProfileCounts;
  hasChanges: boolean;
  refused: boolean;
}

export interface FactoryKeyEntry {
  profile: number;
  layer: number;
  id: number;
  factory: number;
}

export interface ResultViewState {
  tone: 'info' | 'warn' | 'error';
  lines: TextSpec[];
  offerKeptCopy?: boolean;
}

export function renderTextSpec(spec: TextSpec): string {
  return t(spec.key, spec.params);
}

export const useBoardFlowStore = defineStore('boardFlow', () => {
  const device = useDeviceStore();
  const ops = useBoardOpsStore();
  const toast = useToast();

  const dialogOpen = ref(false);
  const dialogMounted = ref(false);
  const kind = ref<BoardFlowKind | null>(null);
  const busyAction = ref<BoardBusyAction | null>(null);
  const busyKeptId = ref<string | null>(null);

  const source = shallowRef<BoardSource | null>(null);
  const board = shallowRef<LiveBoard | null>(null);
  const ctx = shallowRef<BoardContext | null>(null);
  const seen = shallowRef<BoardOpsSeen | null>(null);
  const fileVersion = ref<1 | 2>(2);
  const v1Slot = ref(0);
  const wantHomeMode = ref<number | undefined>(undefined);
  const keptId = ref<string | null>(null);

  /** The keyboard's mode when the dialog opened. */
  const startMode = ref<number | null>(null);
  let dialogGen = 0;

  const copyFrom = ref<number | null>(null);
  const copyTo = ref<number | null>(null);

  const tickedProfiles = ref<number[]>([]);
  const tickedMacros = ref(false);
  const tickedSettings = ref(false);

  const factoryOk = ref(false);
  const reviewAlert = ref(false);
  const needDownload = ref(false);
  const needDownloadPressed = ref(false);
  const runRefusal = shallowRef<Refusal[] | null>(null);
  const resultView = shallowRef<ResultViewState | null>(null);

  /** Synchronous lock: prevents two rapid clicks on Confirm or two concurrent actions from starting twice. */
  const running = ref(false);

  const isWorking = computed(() => running.value || busyAction.value !== null || ops.phase !== 'idle');

  // Leaving mid-run would stop the keyboard half way: the browser asks before the tab closes or reloads, the desktop window
  // stays open. Held here and not by the page, so it also holds on another page.
  const warnLeave = (e: BeforeUnloadEvent): void => { e.preventDefault(); e.returnValue = ''; };
  const onCloseBlocked = (): void => { toast.show(t('bk.moving'), 'warn'); };
  watch(() => ops.phase !== 'idle', (on) => {
    if (typeof window === 'undefined') return;
    holdWindowClose(on, 'board'); // no-op on the web
    if (on) {
      window.addEventListener('beforeunload', warnLeave);
      window.addEventListener(CLOSE_BLOCKED_EVENT, onCloseBlocked);
    } else {
      window.removeEventListener('beforeunload', warnLeave);
      window.removeEventListener(CLOSE_BLOCKED_EVENT, onCloseBlocked);
    }
  }, { flush: 'sync' });

  // The button that started an action is disabled while the keyboard is read, so it loses the focus: give it back at the end.
  let starter: HTMLElement | null = null;
  const occupied = computed(() => isWorking.value || dialogOpen.value);
  watch(occupied, (on) => {
    if (!on || typeof document === 'undefined') return;
    const at = document.activeElement;
    starter = at instanceof HTMLElement && at !== document.body ? at : null;
  }, { flush: 'sync' });
  watch(occupied, (on) => { // after the render: the button is enabled again
    if (on || typeof document === 'undefined') return;
    const back = starter;
    starter = null;
    const at = document.activeElement;
    // The closed dialog fades out with the focus still on its button.
    if (back?.isConnected && (!at || at === document.body || at.closest('.dlg__panel'))) back.focus();
  }, { flush: 'post' });

  function clearDialogWarnings(): void {
    runRefusal.value = null;
    reviewAlert.value = false;
    factoryOk.value = false;
    needDownload.value = false;
    needDownloadPressed.value = false;
  }

  function resetDialog(): void {
    dialogOpen.value = false;
    kind.value = null;
    source.value = null;
    board.value = null;
    ctx.value = null;
    seen.value = null;
    fileVersion.value = 2;
    v1Slot.value = 0;
    wantHomeMode.value = undefined;
    keptId.value = null;
    startMode.value = null;
    copyFrom.value = null;
    copyTo.value = null;
    tickedProfiles.value = [];
    tickedMacros.value = false;
    tickedSettings.value = false;
    resultView.value = null;
    clearDialogWarnings();
  }

  // Close an open idle dialog immediately on disconnect or connection swap so no write can happen afterwards.
  // If a run is mid-flight, let `ops.run()` unwind and present its `lost` result.
  watch(
    () => [device.connection, device.connected] as const,
    ([conn, isConn], [prevConn, prevIsConn]) => {
      if ((conn !== prevConn || (prevIsConn && !isConn)) && !running.value && dialogOpen.value) {
        resetDialog();
      }
    },
    { flush: 'sync' },
  );

  // When the user closes the dialog (Cancel, X, Esc, backdrop, or Close in result view), reset state cleanly.
  watch(dialogOpen, (open) => {
    if (!open && !running.value && kind.value !== null) {
      resetDialog();
    }
  });

  function profileLabel(index: number): string {
    const names = board.value?.profiles.find((p) => p.index === index)?.name
      || device.profileNames[index]
      || '';
    const fallback = `${t('device.profile')} ${index + 1}`;
    return names.trim() ? names : fallback;
  }

  function makeFormatters(): SummaryFormatters {
    const keysById = new Map((ctx.value?.keys ?? device.keys).map((k) => [k.id, k.name]));
    return {
      keyName: (id) => keysById.get(id) ?? String(id),
      partName: (sec) => t(PART_KEYS[sec]),
      profileName: (idx) => profileLabel(idx),
      modeName: (m) => t(m === 1 ? 'settings.systemModeMac' : 'settings.systemModeWin'),
      whyText: (w) => t(WHY_KEYS[w]),
      macroName: (id) => t('macro.slotName', { n: id + 1 }),
      maxNames: 8,
    };
  }

  const hasMacrosRow = computed(() =>
    kind.value !== 'copy' && source.value?.macros !== undefined,
  );

  const hasSettingsRow = computed(() =>
    kind.value !== 'copy'
    && source.value?.settings !== undefined
    && (source.value.settings.rgbSleep !== undefined || source.value.settings.shakeOptimization !== undefined),
  );

  const profileRows = computed<DialogProfileRow[]>(() => {
    const src = source.value;
    const cur = board.value;
    const c = ctx.value;
    if (!src || !cur || !c || kind.value === 'copy') return [];

    if (fileVersion.value === 1) {
      const sp = src.profiles[0];
      if (!sp) return [];
      const row = planProfileRow(src, cur, { from: sp.index, to: v1Slot.value, name: true }, c, 'restore');
      return [{
        rowKey: 0,
        fromIndex: sp.index,
        toIndex: v1Slot.value,
        sourceName: sp.name,
        row,
        counts: row.ok ? row.counts : { keymap: 0, travel: 0, advanced: 0, lighting: false, name: false, total: 0 },
        hasChanges: row.ok ? row.hasChanges : true,
        refused: !row.ok,
      }];
    }

    const sorted = [...src.profiles].sort((a, b) => a.index - b.index);
    return sorted.map((sp) => {
      const row = planProfileRow(src, cur, { from: sp.index, to: sp.index, name: true }, c, 'restore');
      return {
        rowKey: sp.index,
        fromIndex: sp.index,
        toIndex: sp.index,
        sourceName: sp.name,
        row,
        counts: row.ok ? row.counts : { keymap: 0, travel: 0, advanced: 0, lighting: false, name: false, total: 0 },
        hasChanges: row.ok ? row.hasChanges : true,
        refused: !row.ok,
      };
    });
  });

  const macrosRow = computed<SingleSharedRowResult | null>(() => {
    if (!hasMacrosRow.value || !source.value || !board.value || !ctx.value) return null;
    return planMacrosRow(source.value, board.value, ctx.value);
  });

  const settingsRow = computed<SingleSharedRowResult | null>(() => {
    if (!hasSettingsRow.value || !source.value || !board.value || !ctx.value) return null;
    return planSettingsRow(source.value, board.value, ctx.value);
  });

  const copyRow = computed<SingleProfileRowResult | null>(() => {
    if (kind.value !== 'copy' || copyFrom.value === null || copyTo.value === null) return null;
    if (!source.value || !board.value || !ctx.value) return null;
    return planProfileRow(source.value, board.value, { from: copyFrom.value, to: copyTo.value, name: false }, ctx.value, 'copy');
  });

  const tickedCount = computed(() => {
    if (kind.value === 'copy') return copyTo.value === null ? 0 : 1;
    return tickedProfiles.value.length
      + (hasMacrosRow.value && tickedMacros.value ? 1 : 0)
      + (hasSettingsRow.value && tickedSettings.value ? 1 : 0);
  });

  const selection = computed<Selection | null>(() => {
    const src = source.value;
    if (!src || !kind.value) return null;
    if (kind.value === 'copy') {
      if (copyFrom.value === null || copyTo.value === null) return null;
      return {
        kind: 'copy',
        targets: [{ from: copyFrom.value, to: copyTo.value, name: false }],
        macros: false,
        settings: false,
      };
    }
    const targets = fileVersion.value === 1
      ? (tickedProfiles.value.includes(0) && src.profiles[0]
        ? [{ from: src.profiles[0].index, to: v1Slot.value, name: true }]
        : [])
      : [...tickedProfiles.value].sort((a, b) => a - b).map((i) => ({ from: i, to: i, name: true }));
    return {
      kind: 'restore',
      targets,
      macros: hasMacrosRow.value && tickedMacros.value,
      settings: hasSettingsRow.value && tickedSettings.value,
    };
  });

  const planResult = computed<PlanResult | null>(() => {
    if (runRefusal.value !== null) return { ok: false, refusals: runRefusal.value };
    const src = source.value;
    const cur = board.value;
    const c = ctx.value;
    const sel = selection.value;
    if (!src || !cur || !c || !sel) return null;
    if (kind.value !== 'copy' && tickedCount.value === 0) return null;
    return planBoard(src, cur, sel, c);
  });

  const activePlan = computed<BoardPlan | null>(() => (planResult.value?.ok ? planResult.value.plan : null));

  /** The mode the keyboard will be in afterwards, when it changes. A review hands back a board already read in the new mode. */
  const modeAfter = computed<number | null>(() => {
    if (kind.value !== 'restore-file') return null;
    const plan = activePlan.value;
    if (!plan || !board.value) return null;
    if (plan.mode) return plan.mode.to;
    const now = board.value.settings.systemMode;
    return startMode.value !== null && now !== startMode.value && tickedProfiles.value.length > 0 ? now : null;
  });

  /** For a kept copy, the mode the keyboard will switch back to when its `homeMode` differs from `startMode`. */
  const modeBack = computed<number | null>(() => {
    if (kind.value !== 'restore-kept') return null;
    if (wantHomeMode.value === undefined || startMode.value === null) return null;
    return wantHomeMode.value !== startMode.value ? wantHomeMode.value : null;
  });

  const refusalSpec = computed<TextSpec | null>(() => {
    if (!planResult.value || planResult.value.ok) return null;
    return refusalMessage(planResult.value.refusals, makeFormatters());
  });

  const factoryKeys = computed<FactoryKeyEntry[]>(() => {
    const plan = activePlan.value;
    if (!plan) return [];
    const out: FactoryKeyEntry[] = [];
    for (const p of plan.profiles) {
      for (const f of p.factory) {
        out.push({ profile: p.index, layer: f.layer, id: f.id, factory: f.factory });
      }
    }
    return out;
  });

  const groupedLeft = computed(() => {
    const plan = activePlan.value;
    if (!plan || plan.left.length === 0) {
      return { advancedCount: 0, advancedKeysText: '', otherListText: '' };
    }
    const fmt = makeFormatters();
    return groupLeftDifferences(plan.left, {
      keyName: fmt.keyName,
      partName: fmt.partName,
      profileName: fmt.profileName,
      macroName: fmt.macroName,
      multiProfile: plan.profiles.length > 1,
      maxNames: 8,
    });
  });

  const canConfirm = computed(() => {
    if (running.value || ops.phase !== 'idle' || resultView.value !== null) return false;
    const plan = activePlan.value;
    if (!plan) return false;
    if (kind.value === 'copy') {
      if (copyTo.value === null) return false;
      if (!planHasWrites(plan)) return false;
    }
    if (factoryKeys.value.length > 0 && !factoryOk.value) return false;
    if (needDownload.value && !needDownloadPressed.value) return false;
    return true;
  });

  function setV1Slot(slot: number): void {
    if (running.value || ops.phase !== 'idle') return;
    v1Slot.value = slot;
    clearDialogWarnings();
    const row = profileRows.value[0];
    if (row) {
      tickedProfiles.value = (row.hasChanges || row.refused) ? [0] : [];
    }
  }

  function toggleProfileTick(rowKey: number, checked: boolean): void {
    if (running.value || ops.phase !== 'idle') return;
    clearDialogWarnings();
    const set = new Set(tickedProfiles.value);
    if (checked) set.add(rowKey);
    else set.delete(rowKey);
    tickedProfiles.value = [...set].sort((a, b) => a - b);
  }

  function setMacrosTick(checked: boolean): void {
    if (running.value || ops.phase !== 'idle') return;
    clearDialogWarnings();
    tickedMacros.value = checked;
  }

  function setSettingsTick(checked: boolean): void {
    if (running.value || ops.phase !== 'idle') return;
    clearDialogWarnings();
    tickedSettings.value = checked;
  }

  function selectCopyTarget(target: number): void {
    if (running.value || ops.phase !== 'idle') return;
    clearDialogWarnings();
    copyTo.value = target;
  }

  function openRestoreDialog(
    src: BoardSource,
    version: 1 | 2,
    cur: LiveBoard,
    c: BoardContext,
    home: number,
    flowKind: 'restore-file' | 'restore-kept',
    homeMode?: number,
    restoreKeptId?: string,
  ): void {
    clearDialogWarnings();
    resultView.value = null;
    kind.value = flowKind;
    source.value = src;
    board.value = cur;
    startMode.value = cur.settings.systemMode;
    ctx.value = c;
    seen.value = { fingerprint: boardFingerprint(cur), mode: cur.settings.systemMode };
    fileVersion.value = version;
    v1Slot.value = home;
    wantHomeMode.value = homeMode;
    keptId.value = restoreKeptId ?? null;
    copyFrom.value = null;
    copyTo.value = null;

    // Determine initial ticks from single-row plans.
    const nextProfiles: number[] = [];
    for (const r of profileRows.value) {
      if (r.hasChanges || r.refused) nextProfiles.push(r.rowKey);
    }
    tickedProfiles.value = nextProfiles;

    const mRow = macrosRow.value;
    tickedMacros.value = Boolean(mRow && (!mRow.ok || mRow.changed));

    const sRow = settingsRow.value;
    tickedSettings.value = Boolean(sRow && (!sRow.ok || sRow.changed));

    // Check whether anything at all differs. For v1, also check the other 3 slots so the user can pick another target slot.
    let anyDiff = nextProfiles.length > 0 || tickedMacros.value || tickedSettings.value;
    if (!anyDiff && version === 1 && src.profiles[0]) {
      const from = src.profiles[0].index;
      for (let slot = 0; slot < PROFILE_SLOTS; slot++) {
        if (slot === home) continue;
        const r = planProfileRow(src, cur, { from, to: slot, name: true }, c, 'restore');
        if (!r.ok || r.hasChanges) {
          anyDiff = true;
          break;
        }
      }
    }
    if (!anyDiff && homeMode !== undefined && homeMode !== cur.settings.systemMode) {
      // Kept copy differs only in homeMode: tick profile 0 so step 6 can run cleanly.
      anyDiff = true;
      if (profileRows.value.length > 0) tickedProfiles.value = [profileRows.value[0].rowKey];
    }

    if (!anyDiff) {
      resetDialog();
      toast.show(t('bk.nothing'), 'info');
      return;
    }

    dialogOpen.value = true;
  }

  /** Flow 1: Download full 4-profile backup (ops.read → ops.download → file → bk.saved). */
  async function startDownload(): Promise<void> {
    if (isWorking.value) return;
    busyAction.value = 'download';
    try {
      const readRes = await ops.read();
      if (readRes.code !== 'done') {
        const fail = describeReadFailure(readRes);
        toast.show(renderTextSpec(fail.line), fail.tone);
        return;
      }
      const dl = ops.download();
      if (!dl) {
        toast.show(t('bk.notStarted'), 'error');
        return;
      }
      downloadKeyboardExport(dl.filename, dl.json);
      if (dl.payload.macros === undefined) {
        toast.show(t('bk.savedNoMacros'), 'warn', 8000);
      } else {
        toast.show(t('bk.saved'), 'success');
      }
    } finally {
      busyAction.value = null;
    }
  }

  /** Flow 2: Restore from a chosen JSON file (size check → approximate pre-check → ops.read → real parse → dialog). */
  async function startRestoreFile(file: File): Promise<void> {
    if (isWorking.value) return;
    const gen = dialogGen;
    if (file.size > BACKUP_MAX_BYTES) {
      toast.show(t('bk.err.tooLarge'), 'error');
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      toast.show(t('bk.err.json'), 'error');
      return;
    }
    if (dialogGen !== gen) return;
    const approx = ops.approxContext();
    if (approx) {
      const pre = parseBackup(text, approx);
      if (!pre.ok && PRECHECK_ERROR_CODES.has(pre.code)) {
        toast.show(t(parseErrorKey(pre.code)), 'error');
        return;
      }
    }

    busyAction.value = 'restore-file';
    try {
      const readRes = await ops.read();
      if (readRes.code !== 'done') {
        const fail = describeReadFailure(readRes);
        toast.show(renderTextSpec(fail.line), fail.tone);
        return;
      }
      if (dialogGen !== gen) return;
      const parsed = parseBackup(text, readRes.ctx);
      if (!parsed.ok) {
        toast.show(t(parseErrorKey(parsed.code)), 'error');
        return;
      }
      openRestoreDialog(parsed.source, parsed.version, readRes.board, readRes.ctx, readRes.home, 'restore-file');
    } finally {
      busyAction.value = null;
    }
  }

  /** Flow 3: Restore from a specific kept copy (identified by `id`). */
  async function startRestoreKept(id?: string): Promise<void> {
    if (isWorking.value) return;
    const gen = dialogGen;
    busyAction.value = 'restore-kept';
    busyKeptId.value = id ?? null;
    try {
      const readRes = await ops.read();
      if (readRes.code !== 'done') {
        const fail = describeReadFailure(readRes);
        toast.show(renderTextSpec(fail.line), fail.tone);
        return;
      }
      if (dialogGen !== gen) return;
      if (id !== undefined && readRes.closedKept.includes(id)) {
        toast.show(t('bk.nothing'), 'info');
        return;
      }
      const copies = ops.keptCopies(readRes.ctx);
      const kept = id !== undefined ? copies.find((c) => c.id === id) ?? null : copies[0] ?? null;
      if (!kept) {
        ops.notifyKeptCopyChanged();
        toast.show(t('bk.err.content'), 'error');
        return;
      }
      const parsed = parseBackup(JSON.stringify(kept.payload), readRes.ctx);
      if (!parsed.ok) {
        ops.notifyKeptCopyChanged();
        toast.show(t('bk.err.content'), 'error');
        return;
      }
      openRestoreDialog(parsed.source, 2, readRes.board, readRes.ctx, readRes.home, 'restore-kept', kept.homeMode, kept.id);
    } finally {
      busyAction.value = null;
      busyKeptId.value = null;
    }
  }

  /** Downloads a specific kept copy (identified by `id`) directly from storage (0 HID frames). */
  function downloadKept(id?: string): void {
    const copies = ops.keptCopies();
    const kept = id !== undefined ? copies.find((c) => c.id === id) ?? null : copies[0] ?? null;
    if (!kept) {
      ops.notifyKeptCopyChanged();
      toast.show(t('bk.err.content'), 'error');
      return;
    }
    const at = new Date(kept.at);
    const filename = backupFileName(Number.isNaN(at.getTime()) ? new Date() : at);
    downloadKeyboardExport(filename, JSON.stringify(kept.payload, null, 2));
    if (kept.payload.macros === undefined) {
      toast.show(t('bk.savedNoMacros'), 'warn', 8000);
    } else {
      toast.show(t('bk.saved'), 'success');
    }
  }

  /** Flow 4: Copy a profile to one of the other three slots. */
  async function startCopy(from: number): Promise<void> {
    if (isWorking.value) return;
    const gen = dialogGen;
    busyAction.value = 'copy';
    try {
      const readRes = await ops.read();
      if (readRes.code !== 'done') {
        const fail = describeReadFailure(readRes);
        toast.show(renderTextSpec(fail.line), fail.tone);
        return;
      }
      if (dialogGen !== gen) return;
      clearDialogWarnings();
      resultView.value = null;
      kind.value = 'copy';
      source.value = liveSource(readRes.board);
      board.value = readRes.board;
      startMode.value = readRes.board.settings.systemMode;
      ctx.value = readRes.ctx;
      seen.value = { fingerprint: boardFingerprint(readRes.board), mode: readRes.board.settings.systemMode };
      fileVersion.value = 2;
      wantHomeMode.value = undefined;
      keptId.value = null;
      copyFrom.value = from;
      copyTo.value = null;
      tickedProfiles.value = [];
      tickedMacros.value = false;
      tickedSettings.value = false;
      dialogOpen.value = true;
    } finally {
      busyAction.value = null;
    }
  }

  /** Downloads the current state when browser storage could not keep a copy (`needDownload`). */
  function pressNeedDownload(): void {
    const dl = ops.download();
    if (!dl) {
      toast.show(t('bk.notStarted'), 'error');
      return;
    }
    downloadKeyboardExport(dl.filename, dl.json);
    needDownloadPressed.value = true;
    if (dl.payload.macros === undefined) {
      toast.show(t('bk.savedNoMacros'), 'warn', 8000);
    } else {
      toast.show(t('bk.saved'), 'success');
    }
  }

  /** Executes the confirmed plan through `ops.run()`. Guarded synchronously against double clicks. */
  async function runConfirmed(): Promise<void> {
    if (running.value || !canConfirm.value) return;
    const src = source.value;
    const sel = selection.value;
    const shown = activePlan.value;
    const flowKind = kind.value;
    if (!src || !sel || !shown || !flowKind) return;

    // Synchronous lock before any await: a second click in the same tick is ignored.
    running.value = true;
    const capturedFrom = copyFrom.value ?? undefined;
    const capturedTo = copyTo.value ?? undefined;
    const capturedHomeMode = wantHomeMode.value;
    const capturedKeptId = keptId.value ?? undefined;
    const what = flowKind === 'copy' ? 'copy' : 'restore';
    const runOpts: BoardOpsRunOptions = {
      ...(capturedHomeMode !== undefined ? { homeMode: capturedHomeMode } : {}),
      ...(capturedKeptId !== undefined ? { keptId: capturedKeptId } : {}),
      ...(seen.value ? { seen: seen.value } : {}),
    };

    try {
      const res = await ops.run(src, sel, shown, what, runOpts);
      const fmt = makeFormatters();
      // A finished restore may have renamed the profiles: name them as they are now.
      if (res.code === 'done') fmt.profileName = (i) => device.profileNames[i]?.trim() || `${t('device.profile')} ${i + 1}`;
      const pres = describeRunResult(res, {
        kind: what,
        copyFrom: capturedFrom,
        copyTo: capturedTo,
        wantHomeMode: capturedHomeMode,
        fmt,
      });

      // If the user left the Profile page (or App switched to ConnectScreen on disconnect), deliver the outcome as a toast.
      if (!dialogMounted.value) {
        const text = pres.lines.map(renderTextSpec).join(' ');
        toast.show(text, pres.tone, pres.tone === 'error' || pres.tone === 'warn' ? 8000 : undefined);
        resetDialog();
        return;
      }

      switch (pres.display) {
        case 'toast': {
          const text = pres.lines.map(renderTextSpec).join(' ');
          resetDialog();
          toast.show(text, pres.tone, pres.tone === 'warn' || pres.tone === 'error' ? 8000 : undefined);
          break;
        }
        case 'review': {
          if (res.code === 'review') {
            board.value = res.board;
            ctx.value = res.ctx;
            seen.value = res.seen;
            runRefusal.value = null;
            factoryOk.value = false;
            reviewAlert.value = true;
            needDownload.value = false;
            needDownloadPressed.value = false;
          }
          break;
        }
        case 'needDownload': {
          if (res.code === 'needDownload') {
            seen.value = res.seen;
          }
          needDownload.value = true;
          needDownloadPressed.value = false;
          break;
        }
        case 'refusedPlan': {
          if (res.code === 'refused' && res.reason === 'plan') {
            runRefusal.value = res.refusals;
          }
          break;
        }
        case 'resultView': {
          resultView.value = {
            tone: pres.tone === 'success' ? 'info' : pres.tone,
            lines: pres.lines,
            offerKeptCopy: pres.offerKeptCopy,
          };
          break;
        }
      }
    } finally {
      running.value = false;
    }
  }

  function setDialogMounted(mounted: boolean): void {
    dialogMounted.value = mounted;
    if (!mounted) {
      dialogGen++;
      if (!running.value && ops.phase === 'idle') resetDialog();
    }
  }

  return {
    dialogOpen,
    dialogMounted,
    kind,
    busyAction,
    busyKeptId,
    source,
    board,
    ctx,
    fileVersion,
    v1Slot,
    wantHomeMode,
    copyFrom,
    copyTo,
    tickedProfiles,
    tickedMacros,
    tickedSettings,
    factoryOk,
    reviewAlert,
    needDownload,
    needDownloadPressed,
    resultView,
    running,
    isWorking,
    hasMacrosRow,
    hasSettingsRow,
    profileRows,
    macrosRow,
    settingsRow,
    copyRow,
    tickedCount,
    selection,
    planResult,
    activePlan,
    modeAfter,
    modeBack,
    refusalSpec,
    factoryKeys,
    groupedLeft,
    canConfirm,
    profileLabel,
    setV1Slot,
    toggleProfileTick,
    setMacrosTick,
    setSettingsTick,
    selectCopyTarget,
    startDownload,
    startRestoreFile,
    startRestoreKept,
    downloadKept,
    startCopy,
    pressNeedDownload,
    runConfirmed,
    resetDialog,
    setDialogMounted,
  };
});

/** Lazy reactive accessor: true only while BoardChangeDialog is mounted and open on screen. */
export function isBoardFlowDialogVisible(): boolean {
  const pinia = getActivePinia();
  if (!(pinia && 'boardFlow' in pinia.state.value)) return false;
  const flow = useBoardFlowStore();
  return flow.dialogMounted && flow.dialogOpen;
}
