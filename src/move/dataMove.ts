// One-time browser data move from https://ae64.novaseele.com to https://everdriver.novaseele.com
// via a hidden iframe at /firmware/move.html (runs before the app mounts so no keyboard connects first).
import { DESKTOP } from '../update/desktop';
import { getWallpaperStore, isWallRecord, type WallRecord } from '../data/wallpaperStore';
import { liftOldWallVeil, WALLPAPER_KEY, WALLPAPER_REV, WALLPAPER_REV_KEY } from '../data/wallpaperPrefs';
import { setMoveDone } from './moveDone';

export const MOVED_KEY = 'ae64.moved';
export const NEW_HOST = 'everdriver.novaseele.com';
export const OLD_ORIGIN = 'https://ae64.novaseele.com';
export const OLD_IFRAME_URL = `${OLD_ORIGIN}/firmware/move.html`;
export const MOVE_LOCK = 'ae64-move';
export const MOVE_REQUEST = { type: 'ae64-move-request', v: 1 } as const;
export const MOVE_WAIT_MS = 400;
export const MOVE_TIMEOUT_MS = 4000;
/** A wallpaper store that does not answer must not hold the app back. */
export const WALL_STORE_TIMEOUT_MS = 2000;
export const MAX_ENTRIES = 2000;
export const MAX_CHARS = 5 * 1024 * 1024;

export type MoveScreenState = 'silent' | 'waiting' | 'busy' | 'failed';
export type MoveOutcome = 'start' | 'start-wall' | 'reloaded';

export type MoveWallpaper =
  | { state: 'none' }
  | { state: 'ok'; record: WallRecord }
  | { state: 'failed' };

export type MovePayload =
  | { kind: 'busy' }
  | { kind: 'invalid' }
  | { kind: 'data'; entries: [string, string][]; wallpaper: MoveWallpaper };

export interface MoveCallbacks {
  onState: (state: MoveScreenState) => void;
}

export interface MoveController {
  done: Promise<MoveOutcome>;
  retry: () => void;
  skip: () => void;
}

/** The page reload, replaceable in tests. */
export const moveReload = { reload: (): void => window.location.reload() };

/** Synchronous check: true only in a web build on everdriver.novaseele.com when storage is readable and ae64.moved is absent. */
export function shouldRunMove(hostname?: string): boolean {
  if (DESKTOP) return false;
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  const host = hostname ?? window.location.hostname;
  if (host !== NEW_HOST) return false;
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(MOVED_KEY) === null;
  } catch {
    // Blocked storage: do not run the move, start the app.
    return false;
  }
}

function isMoveKey(k: string): boolean {
  return k.startsWith('ae64.') || k.startsWith('ae64:');
}

function parseWallpaper(raw: unknown): MoveWallpaper {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { state: 'failed' };
  const w = raw as Record<string, unknown>;
  if (w.state === 'none') return { state: 'none' };
  if (w.state === 'failed') return { state: 'failed' };
  if (w.state === 'ok') {
    // A malformed record matches IdbWallpaperStore.get returning null (never blocks backups).
    return isWallRecord(w.record) ? { state: 'ok', record: w.record } : { state: 'none' };
  }
  return { state: 'failed' };
}

/**
 * Checks a message body from the old host. Returns null for unrelated messages (ignored);
 * returns 'invalid' for a malformed, errored or oversized ae64-move-data reply.
 * Wallpaper state is normalized via parseWallpaper so wallpaper problems never block backups.
 */
export function parseMoveMessage(raw: unknown): MovePayload | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const d = raw as Record<string, unknown>;
  if (d.type !== 'ae64-move-data' || d.v !== 1) return null;
  if (d.error === true) return { kind: 'invalid' };
  if (typeof d.busy !== 'boolean') return { kind: 'invalid' };
  if (d.busy) return { kind: 'busy' };

  if (!Array.isArray(d.entries) || d.entries.length > MAX_ENTRIES) return { kind: 'invalid' };
  let chars = 0;
  const entries: [string, string][] = [];
  for (const item of d.entries) {
    if (!Array.isArray(item) || item.length !== 2) return { kind: 'invalid' };
    const [k, v] = item as [unknown, unknown];
    if (typeof k !== 'string' || typeof v !== 'string' || !isMoveKey(k)) return { kind: 'invalid' };
    chars += k.length + v.length;
    if (chars > MAX_CHARS) return { kind: 'invalid' };
    // Never adopt the old host's move flag.
    if (k !== MOVED_KEY) entries.push([k, v]);
  }

  return { kind: 'data', entries, wallpaper: parseWallpaper(d.wallpaper) };
}

function inTime<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('wallpaper store timeout')), WALL_STORE_TIMEOUT_MS);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Writes validated data in order: wallpaper first (if absent; a wallpaper store error marks wallFailed and still
 * moves the keys), then absent localStorage keys, then ae64.moved = 'done' last.
 * Any key/flag failure rolls back everything this run wrote (wallpaper included) and returns ok: false.
 */
export async function applyMoveData(
  entries: readonly [string, string][],
  wallpaper: MoveWallpaper,
): Promise<{ ok: true; wrote: boolean; wallFailed: boolean } | { ok: false }> {
  let wroteWallpaper = false;
  let wallFailed = wallpaper.state === 'failed';

  if (wallpaper.state === 'ok') {
    try {
      const store = getWallpaperStore();
      const existing = await inTime(store.get());
      if (existing === null) {
        await inTime(store.put(wallpaper.record));
        wroteWallpaper = true;
      }
    } catch {
      wallFailed = true;
    }
  }

  const writtenKeys: string[] = [];
  try {
    // wallpaperState evaluates before runDataMove, so the local marker may already be "2": lift an old moved veil here
    // unless the moved entries themselves carry the marker "2".
    const incomingWallRev2 = entries.some(([k, v]) => k === WALLPAPER_REV_KEY && v === WALLPAPER_REV);
    for (const [k, v] of entries) {
      if (k === MOVED_KEY) continue;
      if (localStorage.getItem(k) !== null) continue;
      const val = k === WALLPAPER_KEY && !incomingWallRev2 ? (liftOldWallVeil(v)?.json ?? v) : v;
      localStorage.setItem(k, val);
      writtenKeys.push(k);
    }
    localStorage.setItem(MOVED_KEY, 'done');
    return { ok: true, wrote: wroteWallpaper || writtenKeys.length > 0, wallFailed };
  } catch {
    for (const k of writtenKeys) {
      try { localStorage.removeItem(k); } catch { /* nothing more to do */ }
    }
    if (wroteWallpaper) {
      try { await inTime(getWallpaperStore().remove()); } catch { /* nothing more to do */ }
    }
    return { ok: false };
  }
}

/** Opens one hidden iframe to the old host, requests the data on load, waits up to timeoutMs, and removes the iframe. */
export function queryOldHost(timeoutMs = MOVE_TIMEOUT_MS): { promise: Promise<MovePayload | 'timeout'>; cancel: () => void } {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolve!: (v: MovePayload | 'timeout') => void;
  const promise = new Promise<MovePayload | 'timeout'>((r) => { resolve = r; });

  const iframe = document.createElement('iframe');
  iframe.hidden = true;
  iframe.style.display = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;

  function finish(result: MovePayload | 'timeout'): void {
    if (done) return;
    done = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    window.removeEventListener('message', onMessage);
    iframe.removeEventListener('load', onLoad);
    iframe.remove();
    resolve(result);
  }

  function onMessage(e: MessageEvent): void {
    if (done) return;
    if (e.origin !== OLD_ORIGIN) return;
    if (!iframe.contentWindow || e.source !== iframe.contentWindow) return;
    const parsed = parseMoveMessage(e.data);
    if (parsed === null) return;
    finish(parsed);
  }

  function onLoad(): void {
    if (done) return;
    try {
      iframe.contentWindow?.postMessage(MOVE_REQUEST, OLD_ORIGIN);
    } catch {
      // let timeout handle an unreachable frame
    }
  }

  window.addEventListener('message', onMessage);
  iframe.addEventListener('load', onLoad);
  iframe.src = OLD_IFRAME_URL;
  (document.body ?? document.documentElement).appendChild(iframe);
  timer = setTimeout(() => finish('timeout'), timeoutMs);

  return { promise, cancel: () => finish('timeout') };
}

function readMovedFlag(): string | null {
  try {
    return localStorage.getItem(MOVED_KEY);
  } catch {
    return null;
  }
}

function snapshotAe64Keys(): Set<string> {
  const out = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k !== null && k !== MOVED_KEY && isMoveKey(k)) out.add(k);
    }
  } catch {
    // storage unreadable
  }
  return out;
}

function hasAddedKey(before: ReadonlySet<string>): boolean {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k !== null && k !== MOVED_KEY && isMoveKey(k) && !before.has(k)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/** If another tab already set ae64.moved, reload when it wrote data (relative to page-start snapshot) or start. */
async function resolveIfAlreadyMoved(beforeKeys: ReadonlySet<string>): Promise<MoveOutcome | null> {
  const existing = readMovedFlag();
  if (existing === null) return null;
  if (existing === 'done') {
    let wrote = hasAddedKey(beforeKeys);
    if (!wrote) {
      try { wrote = (await inTime(getWallpaperStore().get())) !== null; } catch { wrote = false; }
    }
    if (wrote) {
      moveReload.reload();
      return 'reloaded';
    }
  }
  return 'start';
}

type LockManagerLike = {
  request<T>(name: string, cb: () => Promise<T>): Promise<T>;
};

async function withMoveLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as { locks?: LockManagerLike }).locks
    : undefined;
  if (!locks || typeof locks.request !== 'function') return fn();
  let entered = false;
  try {
    return await locks.request(MOVE_LOCK, async () => {
      entered = true;
      return fn();
    });
  } catch (err) {
    if (entered) throw err;
    return fn();
  }
}

type AttemptResult =
  | { done: true; outcome: MoveOutcome }
  | { done: false; screen: 'busy' | 'failed' };

/**
 * Runs the move lifecycle, holding Web Lock ae64-move only for one attempt (or the skip commit)
 * so another tab never stalls behind a user waiting on the busy or failed screen.
 * Any unexpected error lands on the failed screen rather than rejecting `done`.
 */
export function runDataMove(
  callbacks: MoveCallbacks,
  opts?: { waitMs?: number; timeoutMs?: number },
): MoveController {
  const waitMs = opts?.waitMs ?? MOVE_WAIT_MS;
  const timeoutMs = opts?.timeoutMs ?? MOVE_TIMEOUT_MS;
  let state: MoveScreenState = 'silent';
  let waitingAction: ((action: 'retry' | 'skip') => void) | null = null;
  let allowSkip = false;
  let cancelActiveQuery: (() => void) | null = null;

  function setState(next: MoveScreenState): void {
    state = next;
    callbacks.onState(next);
  }

  function setFailedSafe(): void {
    state = 'failed';
    try { callbacks.onState('failed'); } catch { /* never reject done */ }
  }

  function waitForUser(canSkip: boolean): Promise<'retry' | 'skip'> {
    allowSkip = canSkip;
    return new Promise<'retry' | 'skip'>((resolve) => {
      waitingAction = (action) => {
        waitingAction = null;
        allowSkip = false;
        resolve(action);
      };
    });
  }

  const beforeKeys = snapshotAe64Keys();
  let waitTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    waitTimer = null;
    if (state !== 'silent') return;
    try {
      setState('waiting');
    } catch {
      // Abort the in-flight attempt so the loop surfaces the failed screen instead of throwing inside a timer.
      cancelActiveQuery?.();
    }
  }, waitMs);

  const clearWaitTimer = (): void => {
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  };

  async function runOneAttempt(): Promise<AttemptResult> {
    return withMoveLock<AttemptResult>(async () => {
      if (readMovedFlag() !== null) {
        const already = await resolveIfAlreadyMoved(beforeKeys);
        if (already !== null) return { done: true, outcome: already };
      }

      const q = queryOldHost(timeoutMs);
      cancelActiveQuery = q.cancel;
      let res: MovePayload | 'timeout';
      try {
        res = await q.promise;
      } finally {
        if (cancelActiveQuery === q.cancel) cancelActiveQuery = null;
      }

      if (res === 'timeout' || res.kind === 'invalid') {
        return { done: false, screen: 'failed' };
      }
      if (res.kind === 'busy') {
        return { done: false, screen: 'busy' };
      }
      const applied = await applyMoveData(res.entries, res.wallpaper);
      if (!applied.ok) {
        return { done: false, screen: 'failed' };
      }
      if (applied.wrote) {
        setMoveDone(applied.wallFailed ? 'wall' : '1');
        moveReload.reload();
        return { done: true, outcome: 'reloaded' };
      }
      return { done: true, outcome: applied.wallFailed ? 'start-wall' : 'start' };
    });
  }

  async function commitSkip(): Promise<MoveOutcome> {
    try {
      return await withMoveLock<MoveOutcome>(async () => {
        const already = await resolveIfAlreadyMoved(beforeKeys);
        if (already !== null) return already;
        try { localStorage.setItem(MOVED_KEY, 'skipped'); } catch { /* start anyway */ }
        return 'start';
      });
    } catch {
      try { localStorage.setItem(MOVED_KEY, 'skipped'); } catch { /* start anyway */ }
      return 'start';
    }
  }

  const done: Promise<MoveOutcome> = (async () => {
    try {
      for (;;) {
        let screen: 'busy' | 'failed';
        try {
          const attempt = await runOneAttempt();
          clearWaitTimer();
          if (attempt.done) return attempt.outcome;
          screen = attempt.screen;
          setState(screen);
        } catch {
          clearWaitTimer();
          screen = 'failed';
          setFailedSafe();
        }

        const choice = await waitForUser(screen === 'failed');
        if (choice === 'skip') return commitSkip();
        try {
          setState('waiting');
        } catch {
          setFailedSafe();
          const afterErr = await waitForUser(true);
          if (afterErr === 'skip') return commitSkip();
        }
      }
    } finally {
      clearWaitTimer();
    }
  })();

  return {
    done,
    retry: () => { waitingAction?.('retry'); },
    skip: () => { if (allowSkip) waitingAction?.('skip'); },
  };
}
