// Desktop self-update bridge (DESIGN DUP §3.1, §6 DUP-8): the only module that touches @tauri-apps/plugin-updater
// and the releases opener. Web builds constant-fold the inline __DESKTOP__ || MODE === 'test' guards
// to false and drop both plugins completely.
import { desktopShell } from '../data/desktopClose';

export type InstallKind = 'installed' | 'portable';
export type UpdateFailure = 'reach' | 'signature' | 'install';

export class DesktopUpdateError extends Error {
  constructor(readonly kind: UpdateFailure, detail?: string) {
    super(detail || kind);
    this.name = 'DesktopUpdateError';
  }
}

export interface DesktopRelease {
  version: string;
  builtAt: string;
  download(onProgress: (percent: number | null) => void): Promise<void>;
  install(): Promise<void>;
}

export const RELEASES_URL = 'https://github.com/NovaSeele/ae64-driver/releases/latest';
export const CHECK_TIMEOUT_MS = 15_000;
export const CHECK_DEADLINE_MS = 20_000;
export const DOWNLOAD_STALL_MS = 60_000;

const APP_WINDOW_LOCK = 'ae64-app-window';
// minisign's own errors, and the plugin's "The update was signed for version X but the update endpoint announced version Y".
const SIGNATURE_ERROR = /signature|minisign|public key|signed for version/i;

type ClosableUpdate = { close(): Promise<void> };

let checkSeq = 0;
let activeUpdate: ClosableUpdate | null = null;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function closeUpdate(u: ClosableUpdate | null): void {
  if (!u) return;
  void Promise.resolve(u.close()).catch(() => undefined);
}

export async function checkDesktop(): Promise<DesktopRelease | null> {
  if (!((typeof __DESKTOP__ !== 'undefined' && __DESKTOP__) || import.meta.env.MODE === 'test')) return null;

  const seq = ++checkSeq;
  const prev = activeUpdate;
  activeUpdate = null;
  closeUpdate(prev);

  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let update;
  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const checkPromise = check({ timeout: CHECK_TIMEOUT_MS });
    const guarded = checkPromise.then((u) => {
      if (timedOut && u) closeUpdate(u);
      return u;
    });
    update = await new Promise<Awaited<typeof checkPromise>>((resolve, reject) => {
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        reject(new DesktopUpdateError('reach', 'check timed out'));
      }, CHECK_DEADLINE_MS);
      guarded.then(resolve, reject);
    });
  } catch (err) {
    if (err instanceof DesktopUpdateError) throw err;
    throw new DesktopUpdateError('reach', errorText(err));
  } finally {
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
  }

  if (!update) return null;
  if (seq !== checkSeq) {
    closeUpdate(update);
    return null;
  }
  activeUpdate = update;

  const builtAt = typeof update.rawJson?.pub_date === 'string' ? update.rawJson.pub_date : '';

  return {
    version: update.version,
    builtAt,
    download(onProgress: (percent: number | null) => void): Promise<void> {
      let total: number | null = null;
      let loaded = 0;
      let lastSent: number | null | undefined = undefined;
      let stalled = false;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;

      const clearStall = (): void => {
        if (stallTimer !== null) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
      };

      const emit = (next: number | null): void => {
        if (stalled) return;
        if (next !== null) {
          const clamped = Math.max(0, Math.min(100, Math.floor(next)));
          if (typeof lastSent === 'number' && clamped <= lastSent) return;
          lastSent = clamped;
          onProgress(clamped);
          return;
        }
        if (lastSent === null || typeof lastSent === 'number') return;
        lastSent = null;
        onProgress(null);
      };

      return new Promise<void>((resolve, reject) => {
        const armStall = (): void => {
          clearStall();
          stallTimer = setTimeout(() => {
            stalled = true;
            stallTimer = null;
            if (activeUpdate === update) activeUpdate = null;
            closeUpdate(update);
            reject(new DesktopUpdateError('reach', 'download stalled'));
          }, DOWNLOAD_STALL_MS);
        };

        armStall();
        let p: Promise<void>;
        try {
          p = update.download((ev) => {
            if (stalled) return;
            if (ev.event === 'Started') {
              const len = ev.data.contentLength;
              if (typeof len === 'number' && Number.isFinite(len) && len > 0) {
                total = len;
                emit(0);
              } else {
                total = null;
                emit(null);
              }
            } else if (ev.event === 'Progress') {
              const chunk = Math.max(0, ev.data.chunkLength);
              if (chunk > 0) armStall();
              loaded += chunk;
              if (total !== null) {
                emit((loaded / total) * 100);
              } else {
                emit(null);
              }
            } else if (ev.event === 'Finished') {
              clearStall();
              if (total !== null) emit(100);
            }
          });
        } catch (err) {
          clearStall();
          const detail = errorText(err);
          reject(new DesktopUpdateError(SIGNATURE_ERROR.test(detail) ? 'signature' : 'reach', detail));
          return;
        }

        p.then(
          () => {
            clearStall();
            if (!stalled) resolve();
          },
          (err: unknown) => {
            clearStall();
            if (stalled) return;
            const detail = errorText(err);
            reject(new DesktopUpdateError(SIGNATURE_ERROR.test(detail) ? 'signature' : 'reach', detail));
          },
        );
      });
    },
    async install(): Promise<void> {
      try {
        await update.install();
      } catch (err) {
        throw new DesktopUpdateError('install', errorText(err));
      }
    },
  };
}

export async function installKind(): Promise<InstallKind> {
  try {
    const kind = await desktopShell.get()?.invoke('install_kind');
    return kind === 'installed' ? 'installed' : 'portable';
  } catch {
    return 'portable';
  }
}

export async function openReleasePage(): Promise<boolean> {
  if (!((typeof __DESKTOP__ !== 'undefined' && __DESKTOP__) || import.meta.env.MODE === 'test')) return false;
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(RELEASES_URL);
    return true;
  } catch {
    return false;
  }
}

type SharedLocksLike = {
  request?: (name: string, opts: { mode: 'shared' }, cb: () => Promise<void>) => Promise<unknown>;
  query?: () => Promise<{ held?: { name?: string }[] }>;
};

let announcedManager: unknown = null;

export function announceWindow(): void {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as { locks?: SharedLocksLike }).locks
    : undefined;
  if (!locks || typeof locks.request !== 'function' || announcedManager === locks) return;
  announcedManager = locks;
  try {
    void Promise.resolve(locks.request(APP_WINDOW_LOCK, { mode: 'shared' }, () => new Promise<void>(() => undefined)))
      .catch(() => {
        if (announcedManager === locks) announcedManager = null;
      });
  } catch {
    if (announcedManager === locks) announcedManager = null;
  }
}

/** Accepted limits: returns false without Web Locks, and a second window opened in the last milliseconds before exit cannot be seen here. */
export async function otherWindowOpen(): Promise<boolean> {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as { locks?: SharedLocksLike }).locks
    : undefined;
  if (!locks || typeof locks.query !== 'function') return false;
  try {
    const snap = await locks.query();
    const count = (snap.held ?? []).filter((l) => l.name === APP_WINDOW_LOCK).length;
    return count > 1;
  } catch {
    return false;
  }
}
