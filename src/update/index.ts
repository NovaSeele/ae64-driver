import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { useDeviceStore } from '../stores/device';
import { useSyncStore } from '../stores/sync';
import { t as tr } from '../i18n/vi';
import { isNewerVersion } from './version';
import { DESKTOP } from './desktop';
import { keyboardBusyKind, type BusyKind } from './busy';
import {
  checkDesktop,
  DesktopUpdateError,
  installKind,
  openReleasePage,
  otherWindowOpen,
  type DesktopRelease,
} from './desktopUpdater';

export * from './version';
export { installChunkGuard, isChunkLoadError } from './chunkGuard';
export { DESKTOP };
export { keyboardBusyKind, type BusyKind };

/** Desktop only (DUP-1): asks every page's beforeunload listener whether unsaved drafts are open. */
export function hasUnsavedDraft(): boolean {
  if (typeof window === 'undefined') return false;
  const ev = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(ev);
  return ev.defaultPrevented;
}

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'upToDate'
  | 'available'
  | 'downloading'
  | 'deferred'
  | 'installing'
  | 'error';

export interface AvailableVersion {
  version: string;
  builtAt: string;
}

/** Minimum interval between quiet background update checks (30 minutes). */
export const QUIET_CHECK_MIN_MS = 30 * 60 * 1000;
const QUIET_CHECK_DELAY_MS = 10_000;
const QUIET_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export function registerServiceWorker(): void {
  if (DESKTOP || !import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  // After `load` and when idle: the first visit's precache must not compete with the page's own chunks and font.
  const register = () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.error('ServiceWorker registration failed:', err);
    });
  };
  const whenIdle = () => {
    if ('requestIdleCallback' in window) window.requestIdleCallback(register, { timeout: 3000 });
    else setTimeout(register, 0);
  };
  if (document.readyState === 'complete') whenIdle();
  else window.addEventListener('load', whenIdle, { once: true });
  announceVersion(navigator.serviceWorker);
}

/**
 * WX7 4a: tell the worker which release this window runs, now and whenever a worker takes control of it. The worker
 * keeps that release's cache while the window is open, so its lazy chunks still load after a newer release is applied.
 */
export function announceVersion(sw: Pick<ServiceWorkerContainer, 'controller' | 'addEventListener'>, version: string = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : ''): void {
  if (!version) return;
  const hello = () => {
    try {
      sw.controller?.postMessage({ type: 'hello', version });
    } catch {
      // no worker to tell: nothing is pruned without it either
    }
  };
  hello();
  sw.addEventListener('controllerchange', hello);
}

export const useUpdateStore = defineStore('update', () => {
  const currentVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';
  const state = ref<UpdateState>('idle');
  const availableInfo = ref<AvailableVersion | null>(null);
  /** True only when `checkQuietly()` moved the state to `available` (drives the one-shot screen-reader announcement). */
  const foundQuietly = ref(false);
  const error = ref<string | null>(null);
  /** Version downloaded but not yet applied (state 'deferred'). */
  const deferredVersion = ref('');
  /** The state 'error' came from Update (download/install), not from a check. */
  const applyFailed = ref(false);
  /** Desktop only: true when running the portable zip build (opens GitHub Releases instead of installing). */
  const portable = ref(false);
  /** Desktop only: whole-number download percent (0..100), or null when total size is unknown. */
  const progress = ref<number | null>(null);
  /** WX7 4a: a part of the app did not load (a newer release replaced this one): the page says so, the user reloads. */
  const chunkFailed = ref(false);
  function noteChunkFailed(): void {
    chunkFailed.value = true;
  }

  let pendingRelease: DesktopRelease | null = null;
  let applyInFlight = false;

  /** Checked fresh (the computed may cache device.calibrationLocked(), which is not reactive). */
  function busyNow(): string | null {
    const kind = keyboardBusyKind();
    if (kind === 'firmware') return tr('update.busyFirmware');
    if (kind === 'calibration') return tr('update.busyCalibration');
    if (kind === 'write' || useSyncStore().held) return tr('update.busyWrite');
    return null;
  }

  /** Why the page must not reload or exit now (a reload/exit mid-write or mid-calibration can leave the keyboard half-written). */
  const busyReason = computed<string | null>(busyNow);

  function desktopErrorText(err: unknown, fallback: 'reach' | 'install' = 'reach'): string {
    const kind = err instanceof DesktopUpdateError ? err.kind : fallback;
    if (kind === 'signature') return tr('update.errSignature');
    if (kind === 'install') return tr('update.errInstall');
    return tr('update.errReach');
  }

  async function postSwMessage<T>(msg: { type: string; version?: string }, timeoutMs = 15000): Promise<T> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      throw new Error('ServiceWorker not supported');
    }
    let controller = navigator.serviceWorker.controller;
    if (!controller) {
      try {
        await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, reject) => setTimeout(() => reject(new Error('SW ready timeout')), 2000)),
        ]);
        controller = navigator.serviceWorker.controller;
      } catch {
        // fall through
      }
    }
    if (!controller) {
      throw new Error('No active ServiceWorker controller');
    }

    return new Promise<T>((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => {
        channel.port1.close();
        reject(new Error('ServiceWorker message timed out'));
      }, timeoutMs);

      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data as T);
      };

      controller.postMessage(msg, [channel.port2]);
    });
  }

  async function lookupLatest(): Promise<{ info: AvailableVersion; release?: DesktopRelease } | null> {
    if (DESKTOP) {
      const rel = await checkDesktop();
      if (!rel) return null;
      return {
        info: { version: rel.version, builtAt: rel.builtAt },
        release: rel,
      };
    }

    const hasSw =
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      Boolean(navigator.serviceWorker.controller);

    if (hasSw) {
      interface CheckReply {
        ok: boolean;
        current?: string;
        latest?: string;
        builtAt?: string;
        available?: boolean;
        error?: string;
      }
      const reply = await postSwMessage<CheckReply>({ type: 'check' });
      if (!reply.ok) {
        throw new Error(reply.error || 'Failed to check for updates');
      }
      if (reply.available && reply.latest && isNewerVersion(reply.latest, currentVersion)) {
        return {
          info: {
            version: reply.latest,
            builtAt: reply.builtAt || '',
          },
        };
      }
      return null;
    }

    // No SW controller (e.g. dev server or unsupported browser): fetch release.json directly
    const res = await fetch('/release.json', { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Failed to fetch release.json (${res.status})`);
    }
    const data = await res.json();
    const latest = data.version;
    if (latest && isNewerVersion(latest, currentVersion)) {
      return {
        info: {
          version: latest,
          builtAt: data.builtAt || '',
        },
      };
    }
    return null;
  }

  let checkEpoch = 0;

  async function check(): Promise<void> {
    if (DESKTOP && (state.value === 'deferred' || state.value === 'downloading' || state.value === 'installing')) return;
    const epoch = ++checkEpoch;
    foundQuietly.value = false;
    state.value = 'checking';
    error.value = null;
    applyFailed.value = false;

    try {
      const next = await lookupLatest();
      if (checkEpoch !== epoch) return;
      if (next) {
        if (DESKTOP) {
          const isPortable = (await installKind()) === 'portable';
          if (checkEpoch !== epoch) return;
          portable.value = isPortable;
          pendingRelease = next.release ?? null;
        }
        state.value = 'available';
        availableInfo.value = next.info;
      } else {
        if (DESKTOP) pendingRelease = null;
        state.value = 'upToDate';
        availableInfo.value = null;
      }
    } catch (err) {
      if (checkEpoch !== epoch) return;
      if (DESKTOP) pendingRelease = null;
      state.value = 'error';
      error.value = DESKTOP ? tr('update.errReach') : (err instanceof Error ? err.message : String(err));
    }
  }

  let lastQuietCheckAt = -Infinity;

  async function checkQuietly(): Promise<void> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const startState = state.value;
    if (startState !== 'idle' && startState !== 'upToDate' && !(startState === 'error' && !applyFailed.value)) return;
    const now = Date.now();
    if (now - lastQuietCheckAt < QUIET_CHECK_MIN_MS) return;
    lastQuietCheckAt = now;
    const epoch = checkEpoch;

    try {
      const next = await lookupLatest();
      if (checkEpoch !== epoch || state.value !== startState) return;
      if (next) {
        if (DESKTOP) {
          const isPortable = (await installKind()) === 'portable';
          if (checkEpoch !== epoch || state.value !== startState) return;
          portable.value = isPortable;
          pendingRelease = next.release ?? null;
        }
        state.value = 'available';
        availableInfo.value = next.info;
        error.value = null;
        foundQuietly.value = true;
      } else if (startState === 'error') {
        if (DESKTOP) pendingRelease = null;
        state.value = 'upToDate';
        error.value = null;
      }
    } catch {
      // Quiet check: ignore network, SW timeout, or bad JSON without touching user-facing state.
    }
  }

  function startQuietChecks(): () => void {
    if (typeof document === 'undefined') return () => {};
    const firstTimer = setTimeout(() => {
      void checkQuietly();
    }, QUIET_CHECK_DELAY_MS);
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkQuietly();
      }
    }, QUIET_CHECK_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void checkQuietly();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(firstTimer);
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }

  /**
   * Desktop pre-install safety sequence (DESIGN DUP §6 DUP-1, DUP-2, DUP-3):
   * otherWindowOpen() (async) -> sync.flush() (async) -> one synchronous block checking busyNow(),
   * hasUnsavedDraft(), sync.busy()/pendingCount(), taking sync.hold() + device.holdExclusive(),
   * setting state 'installing', and calling install() in the same tick.
   */
  async function runDesktopInstall(rel: DesktopRelease, version: string): Promise<void> {
    const sync = useSyncStore();
    const device = useDeviceStore();
    const defer = (why: string): void => {
      state.value = 'deferred';
      deferredVersion.value = version;
      error.value = why;
    };

    const whyInitial = busyNow() ?? (hasUnsavedDraft() ? tr('update.busyDraft') : null);
    if (whyInitial) { defer(whyInitial); return; }

    if (await otherWindowOpen()) {
      defer(tr('update.busyOtherWindow'));
      return;
    }

    const whyAfterWin = busyNow() ?? (hasUnsavedDraft() ? tr('update.busyDraft') : null);
    if (whyAfterWin) { defer(whyAfterWin); return; }

    try {
      await sync.flush();
    } catch (err) {
      defer(err instanceof Error ? err.message : String(err));
      return;
    }

    // Yield one macrotask so any job waking from the same flush (e.g. applyRestore before sync.hold(), switchProfile before exclusive) claims its lock first.
    await new Promise<void>((r) => setTimeout(r, 0));

    // One synchronous block: every check, then holds, then state 'installing' and install() with no await between them.
    const whyFinal = busyNow()
      ?? (hasUnsavedDraft() ? tr('update.busyDraft') : null)
      ?? (sync.busy() || sync.pendingCount() > 0 ? tr('update.busyWrite') : null);
    if (whyFinal) { defer(whyFinal); return; }

    const releaseSyncHold = sync.hold();
    const releaseExclusive = device.holdExclusive();
    state.value = 'installing';
    error.value = null;
    applyFailed.value = false;
    try {
      await rel.install();
    } catch (err) {
      releaseExclusive();
      releaseSyncHold();
      state.value = 'error';
      applyFailed.value = true;
      error.value = desktopErrorText(err, 'install');
    }
  }

  /** The user chose to reload / install now (after a deferred update). Never called by the app itself. */
  async function reloadNow(): Promise<void> {
    if (DESKTOP) {
      if (applyInFlight || state.value !== 'deferred' || !pendingRelease) return;
      applyInFlight = true;
      try {
        await runDesktopInstall(pendingRelease, deferredVersion.value || availableInfo.value?.version || '');
      } finally {
        applyInFlight = false;
      }
      return;
    }
    if (busyNow() || typeof window === 'undefined') return;
    const sync = useSyncStore();
    try {
      await sync.flush(); // queued edits reach the keyboard before the page goes away
    } catch {
      return; // not saved: stay, the sync pill shows why
    }
    if (busyNow() || sync.busy() || sync.pendingCount() > 0) return;
    window.location.reload();
  }

  async function applyDesktop(): Promise<void> {
    if (applyInFlight || state.value === 'downloading' || state.value === 'installing' || state.value === 'deferred') return;
    applyInFlight = true;
    try {
      checkEpoch++;
      foundQuietly.value = false;

      if (portable.value) {
        const opened = await openReleasePage();
        if (!opened) {
          state.value = 'error';
          applyFailed.value = true;
          error.value = tr('update.errInstall');
        }
        return;
      }

      const sync = useSyncStore();
      const whyBefore = busyNow() ?? (hasUnsavedDraft() ? tr('update.busyDraft') : null);
      if (whyBefore) {
        state.value = 'available';
        error.value = whyBefore;
        return;
      }
      if (await otherWindowOpen()) {
        state.value = 'available';
        error.value = tr('update.busyOtherWindow');
        return;
      }
      const whyAfterWin = busyNow() ?? (hasUnsavedDraft() ? tr('update.busyDraft') : null);
      if (whyAfterWin) {
        state.value = 'available';
        error.value = whyAfterWin;
        return;
      }

      const rel = pendingRelease;
      const offeredVersion = availableInfo.value?.version;
      if (!offeredVersion || !rel) {
        state.value = 'error';
        applyFailed.value = true;
        error.value = tr('update.errReach');
        return;
      }

      state.value = 'downloading';
      progress.value = null;
      error.value = null;
      applyFailed.value = false;

      try {
        await sync.flush();
      } catch (err) {
        state.value = 'error';
        applyFailed.value = true;
        error.value = err instanceof Error ? err.message : String(err);
        return;
      }

      const whyAfterFlush = busyNow()
        ?? (hasUnsavedDraft() ? tr('update.busyDraft') : null)
        ?? (sync.busy() || sync.pendingCount() > 0 ? tr('update.busyWrite') : null);
      if (whyAfterFlush) {
        state.value = 'available';
        error.value = whyAfterFlush;
        return;
      }

      try {
        await rel.download((pct) => {
          progress.value = pct;
        });
      } catch (err) {
        state.value = 'error';
        applyFailed.value = true;
        error.value = desktopErrorText(err, 'reach');
        return;
      }

      await runDesktopInstall(rel, offeredVersion);
    } finally {
      applyInFlight = false;
    }
  }

  async function apply(): Promise<void> {
    if (DESKTOP) return applyDesktop();
    if (state.value === 'downloading' || state.value === 'installing') return;
    checkEpoch++;
    foundQuietly.value = false;
    const sync = useSyncStore();
    const busy = busyNow;
    /** Re-checked right before reloading: the download can take a while and the user keeps working meanwhile. */
    const readyToReload = async (): Promise<boolean> => {
      let why = busy();
      if (!why) {
        try {
          await sync.flush();
          why = busy() ?? (sync.busy() || sync.pendingCount() > 0 ? tr('update.busyWrite') : null);
        } catch (err) {
          why = err instanceof Error ? err.message : String(err);
        }
      }
      if (!why) return true;
      // Downloaded but not applied: not a failure; the user reloads when ready.
      state.value = 'deferred';
      deferredVersion.value = availableInfo.value?.version ?? '';
      error.value = null;
      return false;
    };

    const why = busy();
    if (why) {
      // Refused before downloading: a notice, not an error (the update stays available).
      state.value = 'available';
      error.value = why;
      return;
    }

    const offeredVersion = availableInfo.value?.version;
    if (!offeredVersion) {
      state.value = 'error';
      error.value = 'No update available to apply';
      return;
    }

    state.value = 'downloading';
    error.value = null;
    applyFailed.value = false;

    try {
      await sync.flush();
    } catch (err) {
      state.value = 'error';
      applyFailed.value = true;
      error.value = err instanceof Error ? err.message : String(err);
      return;
    }

    try {
      const hasSw =
        typeof navigator !== 'undefined' &&
        'serviceWorker' in navigator &&
        Boolean(navigator.serviceWorker.controller);

      if (hasSw) {
        interface ApplyReply {
          ok: boolean;
          version?: string;
          error?: string;
        }
        const reply = await postSwMessage<ApplyReply>(
          { type: 'apply', version: offeredVersion },
          120000
        );
        if (!reply.ok) {
          throw new Error(reply.error || 'Failed to apply update');
        }
        if (!(await readyToReload())) return;
        if (typeof window !== 'undefined') {
          window.location.reload();
        }
      } else {
        // Without service worker: reload, after the same check as above (the user kept working meanwhile).
        if (!(await readyToReload())) return;
        if (typeof window !== 'undefined') {
          window.location.reload();
        }
      }
    } catch (err) {
      // The worker kept the release this page runs (and its version): nothing switched.
      state.value = 'error';
      applyFailed.value = true;
      error.value = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    currentVersion,
    state,
    availableInfo,
    foundQuietly,
    deferredVersion,
    applyFailed,
    portable,
    progress,
    chunkFailed,
    noteChunkFailed,
    error,
    busyReason,
    check,
    checkQuietly,
    startQuietChecks,
    apply,
    reloadNow,
  };
});
