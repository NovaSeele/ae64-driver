// Store for AE64 full-board read, plan, restore and profile copy (QOL-2 step 2B2).
// No visible text and no i18n keys: every outcome is a discriminated union with code fields.
import { defineStore, getActivePinia } from 'pinia';
import { ref, shallowRef, watch } from 'vue';
import { LED_STRIP_COUNT, MACRO_SLOTS, supportsIntervalRt } from '../protocol';
import type { Ae64Transport } from '../protocol';
import { backupFileName, buildBackup } from '../lib/boardBackup';
import type { BackupFileV2 } from '../lib/boardBackup';
import { newFactoryKeys, planBoard } from '../lib/boardPlan';
import type { BoardPlan, PlanResult, Refusal, Selection } from '../lib/boardPlan';
import { readBoard, readKeymaps, runPlan } from '../lib/boardRun';
import type { At, RunOutcome } from '../lib/boardRun';
import { PROFILE_SLOTS } from '../lib/boardState';
import type { BoardContext, BoardSource, LiveBoard } from '../lib/boardState';
import { boardFingerprint, buildKeptCopy, keptCopyRaw, putKeptCopyRaw, readKeptCopy, writeKeptCopy } from '../lib/keptCopy';
import type { KeptCopy, KeptCopyWhat } from '../lib/keptCopy';
import { useAdvancedStore } from './advanced';
import { useCalibrationStore } from './calibration';
import { useDeviceStore } from './device';
import { useFirmwareStore } from './firmware';
import { useGamepadStore } from './gamepad';
import { useHistoryStore } from './history';
import { useKeymapStore } from './keymap';
import { useLightingStore } from './lighting';
import { useMacroStore } from './macro';
import { usePerformanceStore } from './performance';
import { useSettingsStore } from './settings';
import { useSyncStore } from './sync';

export type BoardOpsPhase = 'idle' | 'reading' | 'writing';

export type BoardOpsRefuseReason =
  | 'disconnected'
  | 'generic'
  | 'readOnly'
  | 'calibrating'
  | 'firmware'
  | 'polling'
  | 'gamepadUsb'
  | 'busy';

export type BoardOpsNotStartedReason = 'flushFailed' | 'readError' | 'modeSwitchFailed';

export interface BoardOpsSnapshot {
  board: LiveBoard;
  ctx: BoardContext;
  home: number;
}

export interface BoardOpsDownload {
  filename: string;
  json: string;
  payload: BackupFileV2;
  fingerprint: string;
}

export type BoardOpsPlanOutcome =
  | PlanResult
  | { ok: false; notRead: true; refusals: Refusal[] };

export type BoardOpsReadResult =
  | { code: 'done'; board: LiveBoard; ctx: BoardContext; home: number }
  | { code: 'refused'; reason: BoardOpsRefuseReason }
  | { code: 'moved'; which: 'profile' | 'mode'; home: number | null; active: number | null; mode?: number | null }
  | { code: 'lost'; error?: string }
  | { code: 'notStarted'; reason: BoardOpsNotStartedReason; error?: string; home?: number | null; active?: number | null };

export type BoardOpsRunResult =
  | { code: 'done'; done: At[]; current: LiveBoard; active: number | null; wrote: boolean; homeModeRestored?: boolean }
  | { code: 'review'; plan: BoardPlan; newFactory: { profile: number; layer: number; id: number }[]; board: LiveBoard; ctx: BoardContext }
  | { code: 'needDownload'; board: LiveBoard; fingerprint: string; homeMode: number }
  | { code: 'refused'; reason: BoardOpsRefuseReason }
  | { code: 'refused'; reason: 'plan'; refusals: Refusal[] }
  | { code: 'moved'; which: 'profile' | 'mode'; home: number | null; active: number | null; mode?: number | null }
  | { code: 'stopped'; outcome: RunOutcome; modeReverted?: boolean }
  | { code: 'lost'; outcome?: RunOutcome; error?: string }
  | { code: 'notStarted'; reason: BoardOpsNotStartedReason; error?: string; home?: number | null; active?: number | null };

export type BoardOpsResult = BoardOpsReadResult | BoardOpsRunResult;

export interface BoardOpsRunOptions {
  /** When restoring from a kept copy whose `homeMode` differs from its keymap's mode, switch back after `done` (B2 step 6). */
  homeMode?: number;
}

const READ_TOTAL_STEPS = PROFILE_SLOTS * 4 + 2;

export function planHasWrites(plan: BoardPlan): boolean {
  if (plan.macros.length > 0) return true;
  if (plan.settings.rgbSleep !== undefined || plan.settings.shakeOptimization !== undefined) return true;
  for (const p of plan.profiles) {
    if (
      p.keymap.length > 0
      || p.advanced.length > 0
      || Object.keys(p.travel).length > 0
      || p.lighting.length > 0
      || p.name !== null
    ) {
      return true;
    }
  }
  return false;
}

function countPlanSections(plan: BoardPlan): number {
  let n = 0;
  if (plan.macros.length > 0) n++;
  for (const p of plan.profiles) {
    if (p.keymap.length > 0) n++;
    if (p.advanced.length > 0 || Object.keys(p.travel).length > 0) n++;
    if (p.lighting.length > 0) n++;
    if (p.name !== null) n++;
  }
  if (plan.settings.rgbSleep !== undefined || plan.settings.shakeOptimization !== undefined) n++;
  return n;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function withNewBank(board: LiveBoard, keymaps: readonly Record<number, Record<number, number>>[], mode: number): LiveBoard {
  return {
    boardIdHex: board.boardIdHex,
    settings: { ...board.settings, systemMode: mode },
    macros: board.macros === null ? null : structuredClone(board.macros),
    profiles: board.profiles.map((p, idx) => ({
      ...structuredClone(p),
      keymap: structuredClone(keymaps[idx] ?? p.keymap),
    })),
  };
}

function extractLayer0(board: LiveBoard, profile: number, keyIds: readonly number[]): number[] | undefined {
  const prof = board.profiles.find((p) => p.index === profile);
  const layer0 = prof?.keymap[0];
  if (!layer0) return undefined;
  return keyIds.map((id) => layer0[id] ?? 0);
}

interface FinishInfo {
  current: LiveBoard | null;
  wrote: boolean;
  finalActive: number | null;
  finalMode: number | null;
  modeChanged: boolean;
  layer0NeedsRead: boolean;
  /** The mode the app was on, when the keyboard could not be put back to it: the app then follows the keyboard. */
  leftMode: number | null;
}

export const useBoardOpsStore = defineStore('boardOps', () => {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const history = useHistoryStore();

  const phase = ref<BoardOpsPhase>('idle');
  const progress = shallowRef<At | null>(null);
  const step = ref(0);
  const total = ref(0);
  const lastRead = shallowRef<BoardOpsSnapshot | null>(null);
  const needDownloadBoard = shallowRef<LiveBoard | null>(null);
  const keptCopyVersion = ref(0);

  const downloadedFingerprints = new Set<string>();
  let running = false;
  let runToken = 0;
  let activeToken = 0;
  let activeCleanup: (() => void) | null = null;

  function releaseActive(token: number): void {
    if (activeToken !== token) return;
    const cleanup = activeCleanup;
    activeCleanup = null;
    activeToken = 0;
    running = false;
    phase.value = 'idle';
    progress.value = null;
    step.value = 0;
    total.value = 0;
    cleanup?.();
  }

  // Disconnect or new connection: drop session-scoped state and immediately release
  // any hold/suspension left by the previous connection so the next connection starts completely clean.
  watch(
    () => [device.connection, device.connected] as const,
    ([conn, isConn], [prevConn, prevIsConn]) => {
      if (conn !== prevConn || (prevIsConn && !isConn)) {
        lastRead.value = null;
        needDownloadBoard.value = null;
        downloadedFingerprints.clear();
        if (activeToken !== 0) releaseActive(activeToken);
      }
    },
    { flush: 'sync' },
  );

  function storeExists(id: string): boolean {
    const pinia = getActivePinia();
    return Boolean(pinia && id in pinia.state.value);
  }

  /** Pre-flight refusal check (0 HID frames). */
  function checkRefusal(ignoreOwnRun = false): BoardOpsRefuseReason | null {
    if (!ignoreOwnRun && (running || phase.value !== 'idle')) return 'busy';
    if (storeExists('firmware')) {
      const fw = useFirmwareStore();
      if (fw.active || fw.axRestoring) return 'firmware';
    }
    if (device.staleCalibration || device.calibrationLocked()) return 'calibrating';
    if (storeExists('calibration')) {
      const cal = useCalibrationStore();
      if (cal.phase !== 'idle' || cal.stopFailed) return 'calibrating';
    }
    if (storeExists('settings')) {
      const st = useSettingsStore();
      if (st.pollingState === 'applying' || st.pollingState === 'reconnecting') return 'polling';
    }
    if (storeExists('gamepad') && useGamepadStore().usbBusy) return 'gamepadUsb';
    if (!device.connected || !device.transport) return 'disconnected';
    if (device.support === 'generic') return 'generic';
    if (device.support !== 'ae64' || !device.boardAllowed) return 'readOnly';
    if (device.exclusiveActive) return 'busy';
    return null;
  }

  /** Switches system mode inside the exclusive slot with 2 tries and confirmation. */
  async function switchModeConfirmed(
    t: Ae64Transport,
    to: number,
  ): Promise<{ ok: true; lost: false; error?: undefined } | { ok: false; lost: boolean; error?: string }> {
    let lastError: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!t.connected) return { ok: false, lost: true, error: lastError };
      try {
        device.forgetKeyboardMode();
        await t.setSystemMode(to);
        const got = await t.getSystemMode();
        if (got === to) {
          device.noteKeyboardMode(got);
          return { ok: true, lost: false };
        }
      } catch (err) {
        lastError = errorText(err);
        if (!t.connected) return { ok: false, lost: true, error: lastError };
      }
    }
    return { ok: false, lost: !t.connected, error: lastError };
  }

  /**
   * Shared exit path for `read()` and `run()` (B2): always runs OUTSIDE the exclusive slot.
   * Never touches a newer connection if the session changed mid-run.
   */
  async function finish(mineConn: number, token: number, info: FinishInfo): Promise<void> {
    if (mineConn === device.connection && info.wrote) {
      history.clear();
    }
    releaseActive(token);

    if (mineConn !== device.connection || !device.connected || !device.transport) return;

    let profileFollowed = false;
    if (info.finalActive !== null && info.finalActive !== device.activeProfile) {
      await device.profileChangedOnKeyboard(info.finalActive);
      profileFollowed = true;
    }
    if (mineConn !== device.connection || !device.connected || !device.transport) return;

    let modeFollowed = false;
    if (info.leftMode !== null && device.keyboardMode === null) device.noteKeyboardMode(info.leftMode);
    if (info.finalMode !== null && device.keyboardMode !== null && info.finalMode !== device.keyboardMode) {
      await device.followKeyboardMode(info.finalMode, 0, { from: device.keyboardMode });
      modeFollowed = true;
    }
    if (mineConn !== device.connection || !device.connected || !device.transport) return;

    // `current` holds the keymap of its own mode: with the keyboard in another one, its codes are not the layer to show.
    const layer0NeedsRead = info.layer0NeedsRead
      || (info.current !== null && info.finalMode !== info.current.settings.systemMode);

    // Reload only stores that are already open/loaded in this Pinia instance (outside the exclusive slot),
    // and only when something was written.
    const reloads: Promise<unknown>[] = [];
    if (info.wrote && storeExists('keymap')) {
      const km = useKeymapStore();
      const kmWasOpen = km.loadedProfile !== null || km.loading || km.loadError !== null;
      if (info.modeChanged && !modeFollowed) {
        km.forgetBank();
        if (kmWasOpen) reloads.push(km.load(true));
      } else if (!modeFollowed && km.loadedProfile !== null) {
        reloads.push(km.load(true));
      }
    }
    if (info.wrote && storeExists('performance')) {
      const perf = usePerformanceStore();
      if (perf.loadedProfile !== null) reloads.push(perf.load(true));
    }
    if (info.wrote && storeExists('advanced')) {
      const adv = useAdvancedStore();
      if (adv.loadedProfile !== null) reloads.push(adv.load(true));
    }
    if (info.wrote && storeExists('lighting')) {
      const light = useLightingStore();
      if (light.loadedProfile !== null) reloads.push(light.load(true));
    }
    if (info.wrote && storeExists('macro')) {
      const macro = useMacroStore();
      if (macro.loaded) reloads.push(macro.load(true));
    }
    if (info.wrote && storeExists('settings')) {
      const st = useSettingsStore();
      if (st.loaded) reloads.push(st.load());
    }
    if (layer0NeedsRead && !profileFollowed && !modeFollowed) {
      reloads.push(device.refreshLayer0());
    }

    if (reloads.length > 0) {
      await Promise.allSettled(reloads);
    }
    if (mineConn !== device.connection || !device.connected || !device.transport) return;

    // Replace all 4 Compare snapshots AFTER perf.load(true) so perf.load cannot overwrite the active profile with old values.
    if (info.current) {
      usePerformanceStore().replaceProfileSnapshots(info.current.profiles);
      const names = info.current.profiles.map((p) => p.name);
      const layer0Codes = !layer0NeedsRead && !profileFollowed && !modeFollowed
        ? extractLayer0(info.current, device.activeProfile, device.keys.map((k) => k.id))
        : undefined;
      device.refreshAfterBoardRun(names, {
        ...(layer0Codes ? { layer0Codes } : {}),
        notify: !profileFollowed,
      });
    } else if (!profileFollowed) {
      device.refreshAfterBoardRun([], { notify: true });
    }
  }

  /**
   * Acquires pre-flight flush, sync hold, and history suspension, then runs `fn` inside one exclusive `withTransport`.
   * Guarantees `finish` always runs on exit.
   */
  async function withBoardSession<R extends BoardOpsReadResult | BoardOpsRunResult>(
    fn: (
      t: Ae64Transport,
      mineConn: number,
      token: number,
      info: FinishInfo,
    ) => Promise<R>,
  ): Promise<R> {
    const initialRefusal = checkRefusal();
    if (initialRefusal !== null) {
      return { code: 'refused', reason: initialRefusal } as R;
    }

    const mineConn = device.connection;
    const token = ++runToken;
    running = true;
    activeToken = token;
    phase.value = 'reading';
    progress.value = null;
    step.value = 0;
    total.value = READ_TOTAL_STEPS;

    let releaseHold: (() => void) | null = null;
    let releaseHistory: (() => void) | null = null;
    activeCleanup = () => {
      releaseHistory?.();
      releaseHistory = null;
      releaseHold?.();
      releaseHold = null;
    };

    const info: FinishInfo = {
      current: null,
      wrote: false,
      finalActive: null,
      finalMode: null,
      modeChanged: false,
      layer0NeedsRead: false,
      leftMode: null,
    };

    // Flush queued edits BEFORE entering hold/exclusive (never inside the exclusive slot!).
    try {
      await sync.flush();
    } catch (err) {
      const lost = mineConn !== device.connection || !device.connected || !device.transport;
      releaseActive(token);
      if (lost) return { code: 'lost', error: errorText(err) } as R;
      return { code: 'notStarted', reason: 'flushFailed', error: errorText(err) } as R;
    }

    if (mineConn !== device.connection) {
      releaseActive(token);
      return { code: 'lost' } as R;
    }

    const afterFlushRefusal = checkRefusal(true);
    if (afterFlushRefusal !== null) {
      releaseActive(token);
      return { code: 'refused', reason: afterFlushRefusal } as R;
    }

    releaseHold = sync.hold();
    releaseHistory = history.suspend();

    let result: R;
    try {
      result = await device.withTransport(
        (t) => fn(t, mineConn, token, info),
        { exclusive: true },
      );
    } catch (err) {
      const lost = mineConn !== device.connection || !device.connected || !device.transport;
      result = (lost
        ? { code: 'lost', error: errorText(err) }
        : { code: 'notStarted', reason: 'readError', error: errorText(err) }) as R;
    }

    await finish(mineConn, token, info);
    return result;
  }

  /** Reads all 4 profiles, macros, settings and context in one exclusive transport slot. */
  function read(): Promise<BoardOpsReadResult> {
    return withBoardSession<BoardOpsReadResult>(async (t, mineConn, token, info) => {
      const res = await readBoard(t, {
        progress: (at) => {
          if (activeToken === token) {
            progress.value = at;
            step.value++;
          }
        },
        modeNote: (m) => {
          if (mineConn === device.connection) device.noteKeyboardMode(m);
        },
      });

      if (!res.ok) {
        if (res.why === 'lost' || !t.connected) {
          return { code: 'lost', ...(res.error ? { error: res.error } : {}) };
        }
        info.finalActive = res.active;
        if (res.why === 'modeMoved') {
          const realMode = await t.getSystemMode().catch(() => null);
          info.finalMode = realMode;
          return { code: 'moved', which: 'mode', home: res.home, active: res.active, mode: realMode };
        }
        if (res.why === 'profileMoved') {
          return { code: 'moved', which: 'profile', home: res.home, active: res.active };
        }
        return {
          code: 'notStarted',
          reason: 'readError',
          ...(res.error ? { error: res.error } : {}),
          home: res.home,
          active: res.active,
        };
      }

      if (mineConn === device.connection) {
        lastRead.value = { board: res.board, ctx: res.ctx, home: res.home };
        needDownloadBoard.value = null;
      }
      info.current = res.board;
      info.finalActive = res.home;
      info.finalMode = res.board.settings.systemMode;
      return { code: 'done', board: res.board, ctx: res.ctx, home: res.home };
    });
  }

  /** Pure `planBoard` against `lastRead`. */
  function plan(source: BoardSource, sel: Selection): BoardOpsPlanOutcome {
    const snap = lastRead.value;
    if (!snap) return { ok: false, notRead: true, refusals: [] };
    return planBoard(source, snap.board, sel, snap.ctx);
  }

  /**
   * Executes restore or copy in one hold and one exclusive `withTransport` (STEP2-DESIGN B2 steps 1–6).
   */
  function run(
    source: BoardSource,
    sel: Selection,
    shown: BoardPlan,
    what: KeptCopyWhat,
    opts?: BoardOpsRunOptions,
  ): Promise<BoardOpsRunResult> {
    return withBoardSession<BoardOpsRunResult>(async (t, mineConn, token, info) => {
      const initialMode = device.keyboardMode;
      const setProgress = (at: At) => {
        if (activeToken === token) {
          progress.value = at;
          step.value++;
        }
      };
      const onModeNote = (m: number) => {
        if (mineConn === device.connection) device.noteKeyboardMode(m);
      };
      const onModeForget = () => {
        if (mineConn === device.connection) device.forgetKeyboardMode();
      };

      // Step 1: read again, plan again.
      const read1 = await readBoard(t, { progress: setProgress, modeNote: onModeNote });
      if (!read1.ok) {
        if (read1.why === 'lost' || !t.connected) {
          return { code: 'lost', ...(read1.error ? { error: read1.error } : {}) };
        }
        info.finalActive = read1.active;
        if (read1.why === 'modeMoved') {
          const realMode = await t.getSystemMode().catch(() => null);
          info.finalMode = realMode;
          return { code: 'moved', which: 'mode', home: read1.home, active: read1.active, mode: realMode };
        }
        if (read1.why === 'profileMoved') {
          return { code: 'moved', which: 'profile', home: read1.home, active: read1.active };
        }
        return {
          code: 'notStarted',
          reason: 'readError',
          ...(read1.error ? { error: read1.error } : {}),
          home: read1.home,
          active: read1.active,
        };
      }

      const { board: board1, ctx, home } = read1;
      const oldMode = board1.settings.systemMode;
      if (mineConn === device.connection) {
        lastRead.value = { board: board1, ctx, home };
      }
      info.current = board1;
      info.finalActive = home;
      info.finalMode = oldMode;

      const plan1Res = planBoard(source, board1, sel, ctx);
      if (!plan1Res.ok) {
        return { code: 'refused', reason: 'plan', refusals: plan1Res.refusals };
      }
      const next1 = plan1Res.plan;

      const wantHomeMode = opts?.homeMode === 0 || opts?.homeMode === 1 ? opts.homeMode : undefined;
      const needsStep6Only = wantHomeMode !== undefined && wantHomeMode !== oldMode;

      // Plan without any write (and no mode change): done with 0 write frames, no kept copy, no history clear.
      if (!planHasWrites(next1) && next1.mode === null && !needsStep6Only) {
        if (mineConn === device.connection) needDownloadBoard.value = null;
        return { code: 'done', done: [], current: board1, active: home, wrote: false };
      }

      if (next1.mode === null) {
        const added1 = newFactoryKeys(next1, shown);
        if (added1.length > 0) {
          return { code: 'review', plan: next1, newFactory: added1, board: board1, ctx };
        }
      }

      // Step 2: kept copy of the state just read, or already downloaded in this session.
      const fp1 = boardFingerprint(board1);
      const keptBefore = keptCopyRaw();
      const copy1 = buildKeptCopy(board1, what, oldMode);
      const saved1 = writeKeptCopy(copy1);
      if (saved1) keptCopyVersion.value++;
      if (!saved1 && !downloadedFingerprints.has(fp1)) {
        if (mineConn === device.connection) needDownloadBoard.value = board1;
        return { code: 'needDownload', board: board1, fingerprint: fp1, homeMode: oldMode };
      }

      // Step 3: if plan.mode switches system mode, switch first, confirm, readKeymaps, re-plan, and keep THAT bank.
      let activePlan: BoardPlan = next1;
      let activeBoard: LiveBoard = board1;
      let activeMode = oldMode;
      let switchedModeInStep3 = false;
      let otherKeymaps: Record<number, Record<number, number>>[] | undefined;

      if (next1.mode !== null) {
        const targetMode = next1.mode.to;
        const revertToOldMode = async (): Promise<{ ok: boolean; lost: boolean }> => {
          const rev = await switchModeConfirmed(t, oldMode);
          if (rev.lost || !t.connected) return { ok: false, lost: true };
          info.finalMode = rev.ok ? oldMode : await t.getSystemMode().catch(() => null);
          if (!rev.ok) info.leftMode = oldMode;
          putKeptCopyRaw(keptBefore); // nothing was written: the copy from before the last write stays the kept one
          keptCopyVersion.value++;
          return { ok: rev.ok, lost: false };
        };

        const sw = await switchModeConfirmed(t, targetMode);
        if (sw.lost || !t.connected) {
          return { code: 'lost', ...(sw.error ? { error: sw.error } : {}) };
        }
        if (!sw.ok) {
          const rev = await revertToOldMode();
          if (rev.lost) return { code: 'lost', ...(sw.error ? { error: sw.error } : {}) };
          return {
            code: 'notStarted',
            reason: 'modeSwitchFailed',
            ...(sw.error ? { error: sw.error } : {}),
            home,
            active: home,
          };
        }
        switchedModeInStep3 = true;

        const kmRes = await readKeymaps(t, {
          ctx,
          home,
          mode: targetMode,
          hooks: { progress: setProgress, modeNote: onModeNote },
        });
        if (!kmRes.ok) {
          if (kmRes.why === 'lost' || !t.connected) {
            return { code: 'lost', ...(kmRes.error ? { error: kmRes.error } : {}) };
          }
          info.finalActive = kmRes.active;
          const rev = await revertToOldMode();
          if (rev.lost) return { code: 'lost', ...(kmRes.error ? { error: kmRes.error } : {}) };
          if (kmRes.why === 'profileMoved' || kmRes.why === 'modeMoved') {
            return {
              code: 'moved',
              which: kmRes.why === 'profileMoved' ? 'profile' : 'mode',
              home: kmRes.home,
              active: kmRes.active,
              ...(kmRes.why === 'modeMoved' ? { mode: info.finalMode } : {}),
            };
          }
          return {
            code: 'notStarted',
            reason: 'readError',
            ...(kmRes.error ? { error: kmRes.error } : {}),
            home: kmRes.home,
            active: kmRes.active,
          };
        }

        const board2 = withNewBank(board1, kmRes.keymaps, targetMode);
        const plan2Res = planBoard(source, board2, sel, ctx);
        if (!plan2Res.ok) {
          const rev = await revertToOldMode();
          if (rev.lost) return { code: 'lost' };
          return { code: 'refused', reason: 'plan', refusals: plan2Res.refusals };
        }

        const added2 = newFactoryKeys(plan2Res.plan, shown);
        if (added2.length > 0) {
          const rev = await revertToOldMode();
          if (rev.lost) return { code: 'lost' };
          return { code: 'review', plan: plan2Res.plan, newFactory: added2, board: board2, ctx };
        }

        const fp2 = boardFingerprint(board2);
        const copy2 = buildKeptCopy(board2, what, oldMode);
        const saved2 = writeKeptCopy(copy2);
        if (saved2) keptCopyVersion.value++;
        if (!saved2 && !downloadedFingerprints.has(fp2)) {
          const rev = await revertToOldMode();
          if (rev.lost) return { code: 'lost' };
          if (mineConn === device.connection) needDownloadBoard.value = board2;
          return { code: 'needDownload', board: board2, fingerprint: fp2, homeMode: oldMode };
        }

        activePlan = plan2Res.plan;
        activeBoard = board2;
        activeMode = targetMode;
        otherKeymaps = board1.profiles.map((p) => structuredClone(p.keymap));
        info.current = board2;
        info.finalMode = targetMode;
      }

      // Step 4: runPlan.
      if (activeToken === token) {
        phase.value = 'writing';
        step.value = 0;
        total.value = countPlanSections(activePlan);
      }
      if (mineConn === device.connection) needDownloadBoard.value = null;

      const runOut = await runPlan(t, {
        plan: activePlan,
        before: activeBoard,
        ctx,
        home,
        mode: activeMode,
        hooks: {
          progress: setProgress,
          modeForget: onModeForget,
          modeNote: onModeNote,
          ...(otherKeymaps ? { otherKeymaps } : {}),
        },
      });

      info.current = runOut.current;
      info.finalActive = runOut.active;
      info.wrote = planHasWrites(activePlan) || switchedModeInStep3;

      if (runOut.end === 'lost' || !t.connected) {
        return { code: 'lost', outcome: runOut, ...(runOut.error ? { error: runOut.error } : {}) };
      }

      // Step 5: stopped — if mode was switched in 3 and no keymap section is done, put old mode back;
      // if a keymap section IS done, the new mode stays.
      if (runOut.end === 'stopped') {
        let modeReverted: boolean | undefined;
        if (switchedModeInStep3) {
          const keymapDone = runOut.done.some((d) => d.section === 'keymap');
          if (!keymapDone) {
            const rev = await switchModeConfirmed(t, oldMode);
            if (rev.lost || !t.connected) {
              return { code: 'lost', outcome: runOut, ...(rev.error ? { error: rev.error } : {}) };
            }
            modeReverted = rev.ok;
            info.finalMode = rev.ok ? oldMode : await t.getSystemMode().catch(() => null);
            if (!rev.ok) info.modeChanged = initialMode !== info.finalMode;
            if (rev.ok) {
              info.layer0NeedsRead = true;
              if (mineConn === device.connection) lastRead.value = null;
            }
          } else {
            modeReverted = false;
            info.finalMode = activeMode;
            info.modeChanged = initialMode !== activeMode;
          }
        } else if (runOut.why === 'modeMoved' && !runOut.back) {
          info.finalMode = await t.getSystemMode().catch(() => null);
          info.leftMode = oldMode;
        }

        if (mineConn === device.connection && !info.layer0NeedsRead) {
          lastRead.value = { board: runOut.current, ctx, home: runOut.active ?? home };
        }
        return {
          code: 'stopped',
          outcome: runOut,
          ...(modeReverted !== undefined ? { modeReverted } : {}),
        };
      }

      // Step 6: source is a kept copy with homeMode other than its keymap's mode -> set homeMode after done.
      let homeModeRestored: boolean | undefined;
      if (wantHomeMode !== undefined && wantHomeMode !== activeMode) {
        const swHome = await switchModeConfirmed(t, wantHomeMode);
        if (swHome.lost || !t.connected) {
          return { code: 'lost', outcome: runOut, ...(swHome.error ? { error: swHome.error } : {}) };
        }
        info.wrote = true;
        homeModeRestored = swHome.ok;
        if (swHome.ok) {
          info.finalMode = wantHomeMode;
          info.modeChanged = initialMode !== wantHomeMode || activeMode !== wantHomeMode;
          info.layer0NeedsRead = true;
          if (mineConn === device.connection) lastRead.value = null;
        } else {
          info.finalMode = await t.getSystemMode().catch(() => activeMode);
          info.modeChanged = initialMode !== info.finalMode;
        }
      } else {
        info.finalMode = activeMode;
        info.modeChanged = initialMode !== activeMode;
        if (mineConn === device.connection) {
          lastRead.value = { board: runOut.current, ctx, home: runOut.active ?? home };
        }
      }

      return {
        code: 'done',
        done: runOut.done,
        current: runOut.current,
        active: runOut.active,
        wrote: info.wrote,
        ...(homeModeRestored !== undefined ? { homeModeRestored } : {}),
      };
    });
  }

  /**
   * Produces a schema-v2 backup file from `needDownloadBoard` (if set) or `lastRead`,
   * and records its fingerprint in this session's downloaded set (B2).
   */
  function download(at: Date = new Date()): BoardOpsDownload | null {
    const target = needDownloadBoard.value ?? lastRead.value?.board ?? null;
    if (!target) return null;
    const payload = buildBackup(target, at);
    const json = JSON.stringify(payload, null, 2);
    const filename = backupFileName(at);
    const fingerprint = boardFingerprint(target);
    downloadedFingerprints.add(fingerprint);
    return { filename, json, payload, fingerprint };
  }

  /** Reads and strictly validates the kept copy for the connected AE64 board (or explicit `ctx`). */
  function keptCopy(ctx?: BoardContext): KeptCopy | null {
    const useCtx = ctx ?? lastRead.value?.ctx ?? fallbackContext();
    if (!useCtx) return null;
    return readKeptCopy(useCtx);
  }

  function fallbackContext(): BoardContext | null {
    if (!device.connected || device.support !== 'ae64' || !device.info) return null;
    const st = storeExists('settings') ? useSettingsStore() : null;
    const areas = st?.lightingAreas?.areas;
    const macroSpace = st?.macroSpace ?? { count: MACRO_SLOTS, capacity: 960 };
    return {
      boardIdHex: device.info.boardIdHex,
      keys: device.keys,
      firmware: device.info.firmware,
      intervalRt: device.version ? supportsIntervalRt(device.version) : true,
      rtPrecision: device.rtPrecision,
      areas: [
        { modes: areas?.[0]?.modes ?? 19, leds: device.transport?.ledCount(0) ?? 126 },
        { modes: areas?.[1]?.modes ?? 5, leds: device.transport?.ledCount(1) ?? LED_STRIP_COUNT },
      ],
      macroSpace: { count: macroSpace.count, capacity: macroSpace.capacity },
    };
  }

  function notifyKeptCopyChanged(): void {
    keptCopyVersion.value++;
  }

  return {
    phase,
    progress,
    step,
    total,
    lastRead,
    needDownloadBoard,
    keptCopyVersion,
    read,
    plan,
    run,
    download,
    keptCopy,
    approxContext: fallbackContext,
    notifyKeptCopyChanged,
  };
});

/** Lazy reactive accessor: returns the boardOps store only if already instantiated in the active Pinia. */
export function getActiveBoardOps(): ReturnType<typeof useBoardOpsStore> | null {
  const pinia = getActivePinia();
  if (!(pinia && 'boardOps' in pinia.state.value)) return null;
  return useBoardOpsStore();
}
