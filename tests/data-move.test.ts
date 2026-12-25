// EVD Part C (C.1–C.4 and LEAD-NOTES Part C): moving browser data from https://ae64.novaseele.com
// to https://everdriver.novaseele.com through a hidden iframe at /firmware/move.html.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';

const desktopFlag = vi.hoisted(() => ({ value: false }));
vi.mock('../src/update/desktop', () => ({
  get DESKTOP() {
    return desktopFlag.value;
  },
}));

import {
  applyMoveData, MAX_CHARS, MAX_ENTRIES, MOVE_LOCK, MOVE_REQUEST, MOVE_TIMEOUT_MS, MOVE_WAIT_MS,
  MOVED_KEY, moveReload, NEW_HOST, OLD_IFRAME_URL, OLD_ORIGIN, parseMoveMessage, queryOldHost,
  runDataMove, shouldRunMove, type MoveScreenState,
} from '../src/move/dataMove';
import { MOVE_DONE_KEY, setMoveDone, takeMoveDone } from '../src/move/moveDone';
import MoveScreen from '../src/components/shell/MoveScreen.vue';
import App from '../src/App.vue';
import Wallpaper from '../src/components/shell/Wallpaper.vue';
import {
  IdbWallpaperStore, MemoryWallpaperStore, WALLPAPER_DB, WALLPAPER_KEY, WALLPAPER_STORE,
  setWallpaperStore, type WallRecord,
} from '../src/data/wallpaperStore';
import { WALLPAPER_KEY as WALL_PREFS_KEY, WALLPAPER_REV, WALLPAPER_REV_KEY } from '../src/data/wallpaperPrefs';
import { SEEN_VERSION_KEY } from '../src/data/whatsNew';
import { wallState } from '../src/data/wallpaperState';
import { bootWallpaper, resetWallpaperRuntime } from '../src/data/wallpaperRuntime';
import { buildExport, NOT_EXPORTED, pageReload, parseImport, resetKeys, SESSION_KEYS, useAppSettings } from '../src/data/appSettings';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import { MKBW_RULES_VERSION } from '../src/protocol';
import { useToast } from '../src/components/ui/toast';
import { locale, setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { computeReleaseFileList } from '../build/release';

const MOVE_HTML = fs.readFileSync(path.resolve('legacy/move.html'), 'utf8');
const MOVE_JS = fs.readFileSync(path.resolve('legacy/move.js'), 'utf8');

const makeWall = (name = 'wall.png', bytes = 'img'): WallRecord => ({
  v: 1,
  blob: new Blob([bytes], { type: 'image/png' }),
  name,
  type: 'image/png',
  size: bytes.length,
  w: 1920,
  h: 1080,
  box: { lo: [10, 20, 30], hi: [200, 210, 220] },
  savedAt: 1700000000000,
});

// ------------------------------------------------------------------ Test fakes

interface FakeDb { version: number; stores: Map<string, Map<string, unknown>> }

/** Minimal IndexedDB fake supporting abort-in-onupgradeneeded, missing store, read/write, and injected failures. */
class FakeIdb {
  dbs = new Map<string, FakeDb>();
  openedNames: string[] = [];
  accessedStores: string[] = [];
  accessedKeys: string[] = [];
  openConns = new Set<{ closed: boolean }>();
  writes = 0;
  failOpen = false;
  throwOpenSync = false;
  failGet = false;
  hangOpen = false;

  open(name: string, version?: number) {
    this.openedNames.push(name);
    if (this.throwOpenSync) throw new DOMException('blocked', 'SecurityError');
    const req: Record<string, unknown> & { result?: unknown; error?: unknown; transaction?: unknown } = {};
    if (this.hangOpen) return req;
    const fire = (k: string) => (req[k] as (() => void) | undefined)?.();
    setTimeout(() => {
      if (this.failOpen) {
        req.error = new DOMException('open failed', 'UnknownError');
        fire('onerror');
        return;
      }
      const existing = this.dbs.get(name);
      const fresh = !existing;
      const db: FakeDb = existing ?? { version: 0, stores: new Map() };
      const target = version ?? (fresh ? 1 : db.version);
      if (target > db.version) {
        let aborted = false;
        const conn = this.makeConn(db, true);
        req.result = conn;
        req.transaction = {
          abort: () => { aborted = true; },
        };
        if (fresh) this.dbs.set(name, db);
        db.version = target;
        fire('onupgradeneeded');
        conn.upgrading = false;
        if (aborted) {
          // Real IndexedDB deletes the nascent DB and fires onerror(AbortError) when upgrade aborts.
          if (fresh) this.dbs.delete(name);
          conn.close();
          req.error = new DOMException('aborted', 'AbortError');
          fire('onerror');
          return;
        }
        fire('onsuccess');
        return;
      }
      req.result = this.makeConn(db, false);
      fire('onsuccess');
    }, 0);
    return req;
  }

  private makeConn(db: FakeDb, upgrading: boolean) {
    const self = this;
    const conn = {
      upgrading,
      closed: false,
      onversionchange: null as null | (() => void),
      get version() { return db.version; },
      objectStoreNames: { contains: (n: string) => db.stores.has(n) },
      createObjectStore(n: string) {
        self.writes++;
        db.stores.set(n, new Map());
      },
      close() {
        conn.closed = true;
        self.openConns.delete(conn);
      },
      transaction(storeName: string, mode = 'readonly') {
        self.accessedStores.push(storeName);
        if (mode !== 'readonly') self.writes++;
        const s = db.stores.get(storeName);
        if (!s) throw new DOMException(`no store ${storeName}`, 'NotFoundError');
        const tx: Record<string, unknown> & { error?: unknown } = {};
        tx.objectStore = () => ({
          get: (k: string) => {
            self.accessedKeys.push(k);
            const r: Record<string, unknown> = {};
            setTimeout(() => {
              if (self.failGet) {
                tx.error = new DOMException('get failed', 'UnknownError');
                (r.onerror as (() => void) | undefined)?.();
                (tx.onerror as (() => void) | undefined)?.();
                return;
              }
              r.result = s.get(k);
              (tx.oncomplete as (() => void) | undefined)?.();
            }, 0);
            return r;
          },
          put: (v: unknown, k: string) => {
            self.writes++;
            self.accessedKeys.push(k);
            const r: Record<string, unknown> = {};
            setTimeout(() => {
              s.set(k, v);
              r.result = k;
              (tx.oncomplete as (() => void) | undefined)?.();
            }, 0);
            return r;
          },
          delete: (k: string) => {
            self.writes++;
            const r: Record<string, unknown> = {};
            setTimeout(() => {
              s.delete(k);
              (tx.oncomplete as (() => void) | undefined)?.();
            }, 0);
            return r;
          },
        });
        return tx;
      },
    };
    this.openConns.add(conn);
    return conn;
  }
}

/** Queuing Web Locks fake matching navigator.locks.request(name, cb) for multi-tab tests. */
class QueueLocks {
  private queues = new Map<string, Array<() => void>>();
  readonly active = new Set<string>();
  readonly requested: string[] = [];

  request<T>(name: string, cb: () => Promise<T>): Promise<T> {
    this.requested.push(name);
    const run = async (): Promise<T> => {
      this.active.add(name);
      try {
        return await cb();
      } finally {
        this.active.delete(name);
        const q = this.queues.get(name);
        const next = q?.shift();
        if (next) next();
        else this.queues.delete(name);
      }
    };
    if (!this.active.has(name)) return run();
    return new Promise<T>((resolve, reject) => {
      const q = this.queues.get(name) ?? [];
      q.push(() => { run().then(resolve, reject); });
      this.queues.set(name, q);
    });
  }
}

/** Runs legacy/move.js itself in an isolated sandbox and exposes message delivery and captured replies. */
function loadLegacyMove(opts?: {
  storage?: Record<string, string> | 'throw';
  idb?: FakeIdb | undefined;
  heldLocks?: string[];
  locksMode?: 'missing' | 'reject' | 'throwSync';
  onLocksQuery?: (storage: Map<string, string>) => Promise<{ held: { name: string }[] }>;
  failCloneWallpaper?: boolean;
  topLevel?: boolean;
}) {
  const data = new Map<string, string>(
    opts?.storage && opts.storage !== 'throw' ? Object.entries(opts.storage) : [],
  );
  const writes: string[] = [];
  const fakeStorage = opts?.storage === 'throw'
    ? {
        get length(): number { throw new DOMException('blocked', 'SecurityError'); },
        key(): string | null { throw new DOMException('blocked', 'SecurityError'); },
        getItem(): string | null { throw new DOMException('blocked', 'SecurityError'); },
        setItem() { writes.push('setItem'); },
        removeItem() { writes.push('removeItem'); },
        clear() { writes.push('clear'); },
      }
    : {
        get length() { return data.size; },
        key(i: number) { return [...data.keys()][i] ?? null; },
        getItem(k: string) { return data.has(k) ? data.get(k)! : null; },
        setItem(k: string, v: string) { writes.push(`set:${k}`); data.set(k, v); },
        removeItem(k: string) { writes.push(`rm:${k}`); data.delete(k); },
        clear() { writes.push('clear'); data.clear(); },
      };

  const replies: Array<{ data: unknown; targetOrigin: string }> = [];
  const parentWin = {
    postMessage: (msg: unknown, targetOrigin: string) => {
      if (opts?.failCloneWallpaper && (msg as { wallpaper?: { state?: string } })?.wallpaper?.state === 'ok') {
        throw new DOMException('could not clone wallpaper', 'DataCloneError');
      }
      replies.push({ data: msg, targetOrigin });
    },
  };
  const listeners: Array<(e: unknown) => void> = [];
  const fakeWin: Record<string, unknown> = {
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      if (type === 'message') listeners.push(fn);
    },
  };
  fakeWin.parent = opts?.topLevel ? fakeWin : parentWin;

  const fakeNav = opts?.locksMode === 'missing'
    ? {}
    : {
        locks: {
          query: () => {
            if (opts?.locksMode === 'throwSync') throw new DOMException('locks blocked', 'SecurityError');
            if (opts?.locksMode === 'reject') return Promise.reject(new DOMException('locks failed', 'UnknownError'));
            if (opts?.onLocksQuery) return opts.onLocksQuery(data);
            return Promise.resolve({ held: (opts?.heldLocks ?? []).map((name) => ({ name })) });
          },
        },
      };

  const fn = new Function('window', 'localStorage', 'indexedDB', 'navigator', MOVE_JS);
  fn(fakeWin, fakeStorage, opts?.idb, fakeNav);

  return {
    parentWin,
    replies,
    writes,
    send(e: { origin: string; source: unknown; data: unknown }) {
      for (const l of listeners) l(e);
    },
  };
}

/** Captures every created iframe so tests can drive load events and postMessage replies deterministically. */
function spyIframes() {
  const created: Array<{
    el: HTMLIFrameElement;
    contentWindow: { postMessage: ReturnType<typeof vi.fn> };
  }> = [];
  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const el = realCreate(tag, options);
    if (tag.toLowerCase() === 'iframe') {
      const cw = { postMessage: vi.fn() };
      Object.defineProperty(el, 'contentWindow', { value: cw, configurable: true });
      created.push({ el: el as HTMLIFrameElement, contentWindow: cw });
    }
    return el;
  }) as typeof document.createElement);

  const replyFrom = (index: number, data: unknown, origin = OLD_ORIGIN) => {
    const entry = created[index];
    window.dispatchEvent(new MessageEvent('message', {
      origin,
      source: entry.contentWindow as unknown as Window,
      data,
    }));
  };

  return { created, replyFrom };
}

let origLocation: Location;

function setHostname(hostname: string) {
  Object.defineProperty(window, 'location', {
    value: { ...origLocation, hostname, reload: vi.fn() },
    writable: true,
    configurable: true,
  });
}

beforeEach(() => {
  origLocation = window.location;
  desktopFlag.value = false;
  locale.value = 'vi';
  localStorage.clear();
  sessionStorage.clear();
  setWallpaperStore(new MemoryWallpaperStore());
  setActivePinia(createPinia());
  useToast().items.value.splice(0);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  Object.defineProperty(window, 'location', { value: origLocation, writable: true, configurable: true });
  document.body.innerHTML = '';
  delete (navigator as unknown as { locks?: unknown }).locks;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  resetWallpaperRuntime();
  setWallpaperStore(new MemoryWallpaperStore());
  desktopFlag.value = false;
});

// ================================================================== 1. legacy/move.html & legacy/move.js

describe('C.1: legacy/move.html and legacy/move.js (executed directly from disk)', () => {
  it('legacy/move.html has lang, title, cache-busting ?v=1 with comment, and no inline script', () => {
    expect(MOVE_HTML).toContain('<html lang="en">');
    expect(MOVE_HTML).toContain('<title>EverDriver data move</title>');
    expect(MOVE_HTML).toMatch(/<!--.*move\.js.*-->/i);
    expect(MOVE_HTML).toContain('<script src="/firmware/move.js?v=1"></script>');
    expect(MOVE_HTML).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(MOVE_HTML).not.toMatch(/<script[^>]*>[^<]+<\/script>/i);
  });

  it('legacy/ is in no web or desktop build and never in release.json', () => {
    const viteCfg = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
    const tauriCfg = fs.readFileSync(path.resolve('src-tauri/tauri.conf.json'), 'utf8');
    const indexHtml = fs.readFileSync(path.resolve('index.html'), 'utf8');
    expect(viteCfg).not.toContain('legacy');
    expect(tauriCfg).not.toContain('legacy');
    expect(indexHtml).not.toContain('legacy');
    // public/ is what Vite copies verbatim into dist and dist-desktop; legacy files must not live there.
    expect(fs.existsSync(path.resolve('public/move.html'))).toBe(false);
    expect(fs.existsSync(path.resolve('public/move.js'))).toBe(false);
    expect(fs.existsSync(path.resolve('public/firmware/move.html'))).toBe(false);
    expect(fs.existsSync(path.resolve('public/firmware/move.js'))).toBe(false);
    // release.json also explicitly excludes /firmware/* paths.
    const release = computeReleaseFileList(['index.html', 'assets/a.js', 'firmware/move.html', 'firmware/move.js']);
    expect(release).not.toContain('firmware/move.html');
    expect(release).not.toContain('firmware/move.js');
  });

  it('answers only https://everdriver.novaseele.com from window.parent with valid request, posting only to that origin', async () => {
    const idb = new FakeIdb();
    const env = loadLegacyMove({
      storage: { 'ae64.theme': 'ember', 'ae64:mkbw:abc': '{"v":1}', 'other.app': 'skip' },
      idb,
    });

    // Wrong origin
    env.send({ origin: 'https://evil.example', source: env.parentWin, data: MOVE_REQUEST });
    env.send({ origin: 'http://everdriver.novaseele.com', source: env.parentWin, data: MOVE_REQUEST });
    // Wrong source
    env.send({ origin: 'https://everdriver.novaseele.com', source: {}, data: MOVE_REQUEST });
    // Wrong message body
    env.send({ origin: 'https://everdriver.novaseele.com', source: env.parentWin, data: { type: 'other', v: 1 } });
    env.send({ origin: 'https://everdriver.novaseele.com', source: env.parentWin, data: { type: 'ae64-move-request', v: 2 } });
    await flushPromises();
    await new Promise((r) => setTimeout(r, 10));
    expect(env.replies).toEqual([]);

    // Top-level (not inside an iframe) also refuses
    const top = loadLegacyMove({ storage: { 'ae64.theme': 'ember' }, idb, topLevel: true });
    top.send({ origin: 'https://everdriver.novaseele.com', source: top.parentWin, data: MOVE_REQUEST });
    await new Promise((r) => setTimeout(r, 10));
    expect(top.replies).toEqual([]);

    // Valid request from parent on new origin
    env.send({ origin: 'https://everdriver.novaseele.com', source: env.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(env.replies).toHaveLength(1));

    expect(env.replies[0].targetOrigin).toBe('https://everdriver.novaseele.com');
    expect(env.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64.theme', 'ember'], ['ae64:mkbw:abc', '{"v":1}']],
      wallpaper: { state: 'none' },
    });
    // Nothing written or deleted on the old host; DB was NOT created!
    expect(env.writes).toEqual([]);
    expect(idb.writes).toBe(0);
    expect(idb.dbs.has(WALLPAPER_DB)).toBe(false);
    expect([...idb.openConns]).toEqual([]);
  });

  it('database exists without wallpaper store or no IndexedDB API -> wallpaper { state: "none" }, nothing modified', async () => {
    const idb = new FakeIdb();
    idb.dbs.set(WALLPAPER_DB, { version: 1, stores: new Map() });
    const env = loadLegacyMove({ storage: {}, idb });
    env.send({ origin: 'https://everdriver.novaseele.com', source: env.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(env.replies).toHaveLength(1));
    expect(env.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [],
      wallpaper: { state: 'none' },
    });
    expect(idb.dbs.get(WALLPAPER_DB)!.version).toBe(1);
    expect(idb.dbs.get(WALLPAPER_DB)!.stores.size).toBe(0);
    expect([...idb.openConns]).toEqual([]);

    // No IndexedDB API at all -> { state: 'none' }
    const noIdb = loadLegacyMove({ storage: { 'ae64.theme': 'ember' }, idb: undefined });
    noIdb.send({ origin: 'https://everdriver.novaseele.com', source: noIdb.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(noIdb.replies).toHaveLength(1));
    expect(noIdb.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64.theme', 'ember']],
      wallpaper: { state: 'none' },
    });
  });

  it('database, store and key names of move.js equal those of wallpaperStore.ts (round-trip via IdbWallpaperStore)', async () => {
    const idb = new FakeIdb();
    vi.stubGlobal('indexedDB', idb);
    const wall = makeWall('hero.png', 'png-bytes');
    await new IdbWallpaperStore().put(wall);
    const storeDb = idb.openedNames[0];
    const storeName = idb.accessedStores[0];
    const storeKey = idb.accessedKeys[0];

    idb.openedNames = [];
    idb.accessedStores = [];
    idb.accessedKeys = [];
    const env = loadLegacyMove({ storage: {}, idb });
    env.send({ origin: 'https://everdriver.novaseele.com', source: env.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(env.replies).toHaveLength(1));

    expect(idb.openedNames).toEqual([storeDb]);
    expect(idb.accessedStores).toEqual([storeName]);
    expect(idb.accessedKeys).toEqual([storeKey]);
    expect(storeDb).toBe(WALLPAPER_DB);
    expect(storeName).toBe(WALLPAPER_STORE);
    expect(storeKey).toBe(WALLPAPER_KEY);
    expect((env.replies[0].data as { wallpaper: unknown }).wallpaper).toEqual({ state: 'ok', record: wall });
    expect([...idb.openConns]).toEqual([]);
  });

  it('IndexedDB open/get error sends wallpaper { state: "failed" } and still sends all entries; localStorage throw sends { error: true }', async () => {
    // 1) IDB open fails asynchronously -> entries still sent, wallpaper failed
    const idb1 = new FakeIdb();
    idb1.failOpen = true;
    const e1 = loadLegacyMove({ storage: { 'ae64:mkbw:k1': '{"v":1}' }, idb: idb1 });
    e1.send({ origin: 'https://everdriver.novaseele.com', source: e1.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(e1.replies).toHaveLength(1));
    expect(e1.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64:mkbw:k1', '{"v":1}']],
      wallpaper: { state: 'failed' },
    });

    // 2) IDB open throws synchronously -> entries still sent, wallpaper failed
    const idb2 = new FakeIdb();
    idb2.throwOpenSync = true;
    const e2 = loadLegacyMove({ storage: { 'ae64.theme': 'ember' }, idb: idb2 });
    e2.send({ origin: 'https://everdriver.novaseele.com', source: e2.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(e2.replies).toHaveLength(1));
    expect(e2.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64.theme', 'ember']],
      wallpaper: { state: 'failed' },
    });

    // 3) IDB get transaction fails -> entries still sent, wallpaper failed
    const idb3 = new FakeIdb();
    idb3.dbs.set(WALLPAPER_DB, { version: 1, stores: new Map([[WALLPAPER_STORE, new Map([[WALLPAPER_KEY, makeWall()]])]]) });
    idb3.failGet = true;
    const e3 = loadLegacyMove({ storage: { 'ae64:mkbw-backup:b1': '{"v":1}' }, idb: idb3 });
    e3.send({ origin: 'https://everdriver.novaseele.com', source: e3.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(e3.replies).toHaveLength(1));
    expect(e3.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64:mkbw-backup:b1', '{"v":1}']],
      wallpaper: { state: 'failed' },
    });
    expect([...idb3.openConns]).toEqual([]);

    // 4) localStorage throws -> { error: true }
    const e4 = loadLegacyMove({ storage: 'throw', idb: new FakeIdb() });
    e4.send({ origin: 'https://everdriver.novaseele.com', source: e4.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(e4.replies).toHaveLength(1));
    expect(e4.replies[0].data).toEqual({ type: 'ae64-move-data', v: 1, error: true });
  });

  it('failed clone (DataCloneError) reposts with wallpaper { state: "failed" } and all entries', async () => {
    const idb = new FakeIdb();
    idb.dbs.set(WALLPAPER_DB, { version: 1, stores: new Map([[WALLPAPER_STORE, new Map([[WALLPAPER_KEY, makeWall()]])]]) });
    const env = loadLegacyMove({
      storage: { 'ae64:mkbw:k1': '{"v":1}' },
      idb,
      failCloneWallpaper: true,
    });
    env.send({ origin: 'https://everdriver.novaseele.com', source: env.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(env.replies).toHaveLength(1));
    expect(env.replies[0].targetOrigin).toBe('https://everdriver.novaseele.com');
    expect(env.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64:mkbw:k1', '{"v":1}']],
      wallpaper: { state: 'failed' },
    });
  });

  it('blocked IndexedDB that never answers times out after 2 s with wallpaper { state: "failed" } and still sends entries', async () => {
    vi.useFakeTimers();
    const idb = new FakeIdb();
    idb.hangOpen = true;
    const env = loadLegacyMove({ storage: { 'ae64:mkbw:k1': '{"v":1}' }, idb });
    env.send({ origin: 'https://everdriver.novaseele.com', source: env.parentWin, data: MOVE_REQUEST });

    await vi.advanceTimersByTimeAsync(1999);
    expect(env.replies).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.replies).toHaveLength(1);
    expect(env.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64:mkbw:k1', '{"v":1}']],
      wallpaper: { state: 'failed' },
    });
  });

  it('busy is true for ae64-hid-* and ae64-firmware locks, false for other locks or missing locks API', async () => {
    for (const [heldLocks, expected] of [
      [[], false],
      [['ae64-move', 'other-lock'], false],
      [['ae64-hid-1234-5678'], true],
      [['ae64-firmware'], true],
    ] as const) {
      const env = loadLegacyMove({ storage: {}, idb: new FakeIdb(), heldLocks: [...heldLocks] });
      env.send({ origin: 'https://everdriver.novaseele.com', source: env.parentWin, data: MOVE_REQUEST });
      await vi.waitFor(() => expect(env.replies).toHaveLength(1));
      expect((env.replies[0].data as { busy: boolean }).busy, String(heldLocks)).toBe(expected);
    }

    // Missing navigator.locks API counts as not busy
    const noApi = loadLegacyMove({ storage: { 'ae64.theme': 'ember' }, idb: new FakeIdb(), locksMode: 'missing' });
    noApi.send({ origin: 'https://everdriver.novaseele.com', source: noApi.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(noApi.replies).toHaveLength(1));
    expect(noApi.replies[0].data).toEqual({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64.theme', 'ember']],
      wallpaper: { state: 'none' },
    });
  });

  it('asks for locks before reading localStorage (sees writes from a closing tab), and fails with error: true if locks.query fails', async () => {
    // Closing tab writes ae64.calibrating right before locks.query resolves -> must be included in entries
    const ordered = loadLegacyMove({
      storage: { 'ae64.theme': 'ember' },
      idb: new FakeIdb(),
      onLocksQuery: async (store) => {
        store.set('ae64.calibrating', '{"vendorId":1}');
        return { held: [] };
      },
    });
    ordered.send({ origin: 'https://everdriver.novaseele.com', source: ordered.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(ordered.replies).toHaveLength(1));
    expect((ordered.replies[0].data as { entries: [string, string][] }).entries).toEqual([
      ['ae64.theme', 'ember'],
      ['ae64.calibrating', '{"vendorId":1}'],
    ]);

    // navigator.locks.query exists and rejects -> { error: true }
    const rej = loadLegacyMove({ storage: {}, idb: new FakeIdb(), locksMode: 'reject' });
    rej.send({ origin: 'https://everdriver.novaseele.com', source: rej.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(rej.replies).toHaveLength(1));
    expect(rej.replies[0].data).toEqual({ type: 'ae64-move-data', v: 1, error: true });

    // navigator.locks.query exists and throws synchronously -> { error: true }
    const syncThrow = loadLegacyMove({ storage: {}, idb: new FakeIdb(), locksMode: 'throwSync' });
    syncThrow.send({ origin: 'https://everdriver.novaseele.com', source: syncThrow.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(syncThrow.replies).toHaveLength(1));
    expect(syncThrow.replies[0].data).toEqual({ type: 'ae64-move-data', v: 1, error: true });
  });
});

// ================================================================== 2. Protocol & shape validation

describe('C.2 & C.4: origin, source, shape and size checks', () => {
  it('wrong origin and wrong source are ignored; right iframe posts request on load and is removed after reply', async () => {
    vi.useFakeTimers();
    const iframes = spyIframes();
    const { promise } = queryOldHost(4000);

    expect(iframes.created).toHaveLength(1);
    const { el, contentWindow } = iframes.created[0];
    expect(el.hidden).toBe(true);
    expect(el.src).toBe(OLD_IFRAME_URL);
    expect(document.body.contains(el)).toBe(true);

    // Load fires -> posts ae64-move-request strictly to OLD_ORIGIN
    el.dispatchEvent(new Event('load'));
    expect(contentWindow.postMessage).toHaveBeenCalledWith(MOVE_REQUEST, OLD_ORIGIN);

    // Wrong origin -> ignored
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://evil.example',
      source: contentWindow as unknown as Window,
      data: { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } },
    }));
    // Wrong source -> ignored
    window.dispatchEvent(new MessageEvent('message', {
      origin: OLD_ORIGIN,
      source: window,
      data: { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } },
    }));
    // Unrelated message type -> ignored
    iframes.replyFrom(0, { type: 'other', v: 1 });
    iframes.replyFrom(0, { type: 'ae64-move-data', v: 2, busy: false, entries: [], wallpaper: { state: 'none' } });

    expect(document.body.contains(el)).toBe(true);

    // Real answer resolves and removes iframe
    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } });
    const res = await promise;
    expect(res).toEqual({ kind: 'data', entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } });
    expect(document.body.contains(el)).toBe(false);
  });

  it('wrong entries, bad prefix, and error: true return invalid; bad ok record -> none; missing/unknown wallpaper state -> failed', async () => {
    expect(parseMoveMessage(null)).toBeNull();
    expect(parseMoveMessage({ type: 'other', v: 1 })).toBeNull();
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 2, busy: false, entries: [], wallpaper: { state: 'none' } })).toBeNull();

    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, error: true })).toEqual({ kind: 'invalid' });
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: 'no', entries: [], wallpaper: { state: 'none' } })).toEqual({ kind: 'invalid' });
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: 'nope', wallpaper: { state: 'none' } })).toEqual({ kind: 'invalid' });
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.a']], wallpaper: { state: 'none' } })).toEqual({ kind: 'invalid' });
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.a', '1', 'x']], wallpaper: { state: 'none' } })).toEqual({ kind: 'invalid' });
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.a', 1]], wallpaper: { state: 'none' } })).toEqual({ kind: 'invalid' });
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: [['other.key', '1']], wallpaper: { state: 'none' } })).toEqual({ kind: 'invalid' });

    // state: 'ok' with a malformed record counts as 'none' (no wallFailed) and backups still move.
    for (const badRec of [{ v: 1 }, { v: 1, blob: 'not-a-blob' }, null, undefined]) {
      expect(parseMoveMessage({
        type: 'ae64-move-data',
        v: 1,
        busy: false,
        entries: [['ae64:mkbw-backup:b1', '{"schema":"mkb-backup/1"}']],
        wallpaper: { state: 'ok', record: badRec },
      })).toEqual({
        kind: 'data',
        entries: [['ae64:mkbw-backup:b1', '{"schema":"mkb-backup/1"}']],
        wallpaper: { state: 'none' },
      });
    }

    // Missing or unknown wallpaper state counts as 'failed', and backups still move.
    for (const badState of [undefined, null, {}, { state: 'weird' }, 'broken']) {
      expect(parseMoveMessage({
        type: 'ae64-move-data',
        v: 1,
        busy: false,
        entries: [['ae64:mkbw-backup:b1', '{"schema":"mkb-backup/1"}']],
        wallpaper: badState,
      })).toEqual({
        kind: 'data',
        entries: [['ae64:mkbw-backup:b1', '{"schema":"mkb-backup/1"}']],
        wallpaper: { state: 'failed' },
      });
    }

    const mem = new MemoryWallpaperStore();
    setWallpaperStore(mem);
    const parsed = parseMoveMessage({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64:mkbw-backup:b1', '{"schema":"mkb-backup/1"}']],
      wallpaper: { state: 'ok', record: { v: 1, blob: 'not-a-blob' } },
    });
    expect(parsed?.kind).toBe('data');
    if (!parsed || parsed.kind !== 'data') throw new Error('expected data');
    expect(await applyMoveData(parsed.entries, parsed.wallpaper)).toEqual({ ok: true, wrote: true, wallFailed: false });
    expect(localStorage.getItem('ae64:mkbw-backup:b1')).toBe('{"schema":"mkb-backup/1"}');
    expect(await mem.get()).toBeNull();
  });

  it('enforces 2000 entries and 5 MB string length; wallpaper is checked by isWallRecord and excluded from 5 MB', () => {
    const exact2000 = Array.from({ length: MAX_ENTRIES }, (_, i) => [`ae64.k${i}`, '1']);
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: exact2000, wallpaper: { state: 'none' } })?.kind).toBe('data');
    const over2000 = [...exact2000, ['ae64.extra', '1']];
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: over2000, wallpaper: { state: 'none' } })).toEqual({ kind: 'invalid' });

    const key = 'ae64.big';
    const exact5MB = [[key, 'x'.repeat(MAX_CHARS - key.length)]];
    const bigWall = makeWall('big.png', 'b'.repeat(200));
    const ok = parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: exact5MB, wallpaper: { state: 'ok', record: bigWall } });
    expect(ok).toEqual({ kind: 'data', entries: exact5MB, wallpaper: { state: 'ok', record: bigWall } });

    const over5MB = [[key, 'x'.repeat(MAX_CHARS - key.length + 1)]];
    expect(parseMoveMessage({ type: 'ae64-move-data', v: 1, busy: false, entries: over5MB, wallpaper: { state: 'none' } })).toEqual({ kind: 'invalid' });
  });

  it('ae64.moved from the old host is never taken', async () => {
    const parsed = parseMoveMessage({
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [[MOVED_KEY, 'skipped'], ['ae64.theme', 'ember']],
      wallpaper: { state: 'none' },
    });
    expect(parsed).toEqual({ kind: 'data', entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } });

    // Even passed straight to applyMoveData, ae64.moved is never copied and ends up 'done'.
    const res = await applyMoveData([[MOVED_KEY, 'skipped']], { state: 'none' });
    expect(res).toEqual({ ok: true, wrote: false, wallFailed: false });
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
  });
});

// ================================================================== 3. Write order, existing keys, wallpaper & rollback

describe('C.2 & C.4: existing keys kept, write order, and full rollback on storage failure', () => {
  it('writes wallpaper first, then absent keys, then ae64.moved last; keeps existing keys and existing wallpaper', async () => {
    const order: string[] = [];
    const mem = new MemoryWallpaperStore();
    const origPut = mem.put.bind(mem);
    vi.spyOn(mem, 'put').mockImplementation(async (r) => { order.push('wall:put'); return origPut(r); });
    setWallpaperStore(mem);

    localStorage.setItem('ae64.theme', 'light');
    const origSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === localStorage) order.push(`ls:${k}`);
      return origSet.call(this, k, v);
    });

    const wall = makeWall('moved.png');
    const res = await applyMoveData(
      [['ae64.theme', 'ember'], ['ae64.locale', 'en'], ['ae64:mkbw:k1', '{"v":1}']],
      { state: 'ok', record: wall },
    );
    expect(res).toEqual({ ok: true, wrote: true, wallFailed: false });
    expect(order).toEqual(['wall:put', 'ls:ae64.locale', 'ls:ae64:mkbw:k1', `ls:${MOVED_KEY}`]);
    expect(localStorage.getItem('ae64.theme')).toBe('light'); // existing kept
    expect(localStorage.getItem('ae64.locale')).toBe('en');
    expect(localStorage.getItem('ae64:mkbw:k1')).toBe('{"v":1}');
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
    expect((await mem.get())?.name).toBe('moved.png');

    // Existing wallpaper is kept when new host already has one
    localStorage.removeItem(MOVED_KEY);
    const res2 = await applyMoveData([], { state: 'ok', record: makeWall('other.png') });
    expect(res2).toEqual({ ok: true, wrote: false, wallFailed: false });
    expect((await mem.get())?.name).toBe('moved.png');
  });

  it('new host wallpaper store put or get failure still moves keys and marks wallFailed (reload sets session flag "wall")', async () => {
    // 1) put() rejects -> keys still move, ae64.moved = 'done', reload with flag 'wall'
    vi.useFakeTimers();
    const mem = new MemoryWallpaperStore();
    vi.spyOn(mem, 'put').mockRejectedValue(new DOMException('quota', 'QuotaExceededError'));
    setWallpaperStore(mem);
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);

    const ctrl = runDataMove({ onState: () => undefined });
    iframes.replyFrom(0, {
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64:mkbw-backup:b1', '{"schema":"mkb-backup/1"}']],
      wallpaper: { state: 'ok', record: makeWall('big.png') },
    });
    expect(await ctrl.done).toBe('reloaded');
    expect(localStorage.getItem('ae64:mkbw-backup:b1')).toBe('{"schema":"mkb-backup/1"}');
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
    expect(sessionStorage.getItem(MOVE_DONE_KEY)).toBe('wall');
    expect(reload).toHaveBeenCalledTimes(1);

    // 2) get() rejects -> keys still move, wallFailed = true
    localStorage.clear();
    const mem2 = new MemoryWallpaperStore();
    vi.spyOn(mem2, 'get').mockRejectedValue(new Error('idb read failed'));
    setWallpaperStore(mem2);
    const r2 = await applyMoveData([['ae64.theme', 'ember']], { state: 'ok', record: makeWall() });
    expect(r2).toEqual({ ok: true, wrote: true, wallFailed: true });
    expect(localStorage.getItem('ae64.theme')).toBe('ember');
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
  });

  it('a wallpaper store that never answers does not hold the app back: the keys move after 2 s', async () => {
    vi.useFakeTimers();
    const mem = new MemoryWallpaperStore();
    vi.spyOn(mem, 'get').mockReturnValue(new Promise(() => undefined));
    setWallpaperStore(mem);
    const p = applyMoveData([['ae64.theme', 'ember']], { state: 'ok', record: makeWall() });
    await vi.advanceTimersByTimeAsync(1999);
    expect(localStorage.getItem('ae64.theme')).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ ok: true, wrote: true, wallFailed: true });
    expect(localStorage.getItem('ae64.theme')).toBe('ember');
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
  });

  it('storage full puts everything back (written keys AND written wallpaper), keeps pre-existing data, leaves ae64.moved unset', async () => {
    const mem = new MemoryWallpaperStore();
    setWallpaperStore(mem);
    localStorage.setItem('ae64.theme', 'light'); // pre-existing

    const realSet = Storage.prototype.setItem;
    let writes = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === localStorage && ++writes === 2) throw new DOMException('full', 'QuotaExceededError');
      return realSet.call(this, k, v);
    });

    const res = await applyMoveData(
      [['ae64.theme', 'ember'], ['ae64.locale', 'en'], ['ae64.sidebarCollapsed', '1']],
      { state: 'ok', record: makeWall('moved.png') },
    );
    expect(res).toEqual({ ok: false });
    expect(localStorage.getItem('ae64.theme')).toBe('light'); // pre-existing untouched
    expect(localStorage.getItem('ae64.locale')).toBeNull(); // rolled back
    expect(localStorage.getItem('ae64.sidebarCollapsed')).toBeNull();
    expect(localStorage.getItem(MOVED_KEY)).toBeNull(); // flag not set
    expect(await mem.get()).toBeNull(); // written wallpaper rolled back
  });

  it('rollback leaves a pre-existing wallpaper untouched if keys fail later', async () => {
    const mem = new MemoryWallpaperStore();
    await mem.put(makeWall('keep-me.png'));
    setWallpaperStore(mem);

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });

    const res = await applyMoveData([['ae64.locale', 'en']], { state: 'ok', record: makeWall('new.png') });
    expect(res).toEqual({ ok: false });
    expect((await mem.get())?.name).toBe('keep-me.png');
  });

  it('rollback also fires when setting ae64.moved itself throws', async () => {
    const mem = new MemoryWallpaperStore();
    setWallpaperStore(mem);
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === localStorage && k === MOVED_KEY) throw new DOMException('full', 'QuotaExceededError');
      return realSet.call(this, k, v);
    });

    const res = await applyMoveData([['ae64.locale', 'en']], { state: 'ok', record: makeWall('moved.png') });
    expect(res).toEqual({ ok: false });
    expect(localStorage.getItem('ae64.locale')).toBeNull();
    expect(localStorage.getItem(MOVED_KEY)).toBeNull();
    expect(await mem.get()).toBeNull();
  });
});

// ================================================================== 4. UI states, timers, busy, timeout, retry, skip

describe('C.2 & C.4: waiting (400 ms), busy, timeout (4 s), retry, late answers, and skip', () => {
  it('shows waiting text only after 400 ms, then reloads and sets session toast flag when data arrives', async () => {
    vi.useFakeTimers();
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);
    const states: MoveScreenState[] = [];

    const ctrl = runDataMove({ onState: (s) => states.push(s) });
    expect(states).toEqual([]);
    await vi.advanceTimersByTimeAsync(MOVE_WAIT_MS - 1);
    expect(states).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(states).toEqual(['waiting']);

    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } });
    expect(await ctrl.done).toBe('reloaded');
    expect(localStorage.getItem('ae64.theme')).toBe('ember');
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
    expect(sessionStorage.getItem(MOVE_DONE_KEY)).toBe('1');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('busy writes nothing, has no skip button, and retry creates a new iframe that succeeds once unblocked', async () => {
    vi.useFakeTimers();
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);
    const states: MoveScreenState[] = [];

    const ctrl = runDataMove({ onState: (s) => states.push(s) });
    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: true, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } });
    await vi.waitFor(() => expect(states).toEqual(['busy']));

    expect(localStorage.length).toBe(0);
    expect(reload).not.toHaveBeenCalled();
    // Skip does nothing while busy
    ctrl.skip();
    await flushPromises();
    expect(localStorage.getItem(MOVED_KEY)).toBeNull();

    // Screen shows exact text and ONLY Try again (no skip button)
    const w = mount(MoveScreen, { props: { state: 'busy' } });
    expect(w.get('[data-test="move-busy"]').text()).toBe('Bàn phím đang mở ở một tab của địa chỉ cũ. Đóng tab đó rồi bấm “Thử lại”.');
    expect(w.find('[data-test="move-retry"]').exists()).toBe(true);
    expect(w.find('[data-test="move-skip"]').exists()).toBe(false);
    locale.value = 'en';
    await flushPromises();
    expect(w.get('[data-test="move-busy"]').text()).toBe('The keyboard is open in a tab of the old address. Close that tab, then press “Try again”.');
    locale.value = 'vi';
    w.unmount();

    // Retry opens a second iframe and succeeds
    ctrl.retry();
    await vi.waitFor(() => expect(iframes.created).toHaveLength(2));
    expect(states[states.length - 1]).toBe('waiting');
    iframes.replyFrom(1, { type: 'ae64-move-data', v: 1, busy: false, entries: [], wallpaper: { state: 'none' } });
    expect(await ctrl.done).toBe('start');
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
    expect(reload).not.toHaveBeenCalled();
  });

  it('timeout after 4 s (from iframe add, even without load), late answer from earlier try ignored, retry and skip both work', async () => {
    vi.useFakeTimers();
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);
    const states: MoveScreenState[] = [];

    const ctrl = runDataMove({ onState: (s) => states.push(s) });
    // Never fire load: 4 s timer still triggers from iframe add
    await vi.advanceTimersByTimeAsync(MOVE_TIMEOUT_MS);
    await vi.waitFor(() => expect(states).toEqual(['waiting', 'failed']));
    expect(document.body.contains(iframes.created[0].el)).toBe(false);

    // Screen shows exact failed copy, both buttons, and skip note in vi & en
    const w = mount(MoveScreen, { props: { state: 'failed' } });
    expect(w.get('[data-test="move-failed"]').text()).toBe('Chưa lấy được dữ liệu từ địa chỉ cũ.');
    expect(w.get('[data-test="move-retry"]').text()).toBe('Thử lại');
    expect(w.get('[data-test="move-skip"]').text()).toBe('Tiếp tục không có dữ liệu cũ');
    expect(w.get('[data-test="move-skip-note"]').text()).toBe('Cài đặt và bản sao lưu ở địa chỉ cũ sẽ không được mang sang.');
    locale.value = 'en';
    await flushPromises();
    expect(w.get('[data-test="move-failed"]').text()).toBe('Could not get the data from the old address.');
    expect(w.get('[data-test="move-retry"]').text()).toBe('Try again');
    expect(w.get('[data-test="move-skip"]').text()).toBe('Continue without the old data');
    expect(w.get('[data-test="move-skip-note"]').text()).toBe('Settings and backups of the old address will not be moved.');
    locale.value = 'vi';
    w.unmount();

    // Retry creates iframe #1; a late reply from iframe #0 is IGNORED
    ctrl.retry();
    await vi.waitFor(() => expect(iframes.created).toHaveLength(2));
    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'late']], wallpaper: { state: 'none' } });
    await flushPromises();
    expect(localStorage.getItem('ae64.theme')).toBeNull();

    // Iframe #1 answers with bad shape -> shows failure screen immediately
    iframes.replyFrom(1, { type: 'ae64-move-data', v: 1, error: true });
    await vi.waitFor(() => expect(states[states.length - 1]).toBe('failed'));

    // Retry again; oversized reply also shows the same failure screen
    ctrl.retry();
    await vi.waitFor(() => expect(iframes.created).toHaveLength(3));
    iframes.replyFrom(2, { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.x', 'a'.repeat(MAX_CHARS)]], wallpaper: { state: 'none' } });
    await vi.waitFor(() => expect(states[states.length - 1]).toBe('failed'));

    // Skip sets ae64.moved = 'skipped' and starts app without reload
    ctrl.skip();
    expect(await ctrl.done).toBe('start');
    expect(localStorage.getItem(MOVED_KEY)).toBe('skipped');
    expect(reload).not.toHaveBeenCalled();
  });

  it('Continue without the old data still starts the app when localStorage.setItem throws', async () => {
    vi.useFakeTimers();
    spyIframes();
    const states: MoveScreenState[] = [];
    const ctrl = runDataMove({ onState: (s) => states.push(s) });
    await vi.advanceTimersByTimeAsync(MOVE_TIMEOUT_MS);
    await vi.waitFor(() => expect(states).toContain('failed'));

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'QuotaExceededError');
    });
    ctrl.skip();
    expect(await ctrl.done).toBe('start');
  });

  it('unexpected exception inside query or onState lands on failed screen with both buttons, never rejects done', async () => {
    vi.useFakeTimers();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);

    // 1) queryOldHost (document.createElement) throws once -> failed screen -> retry succeeds
    const realCreate = document.createElement.bind(document);
    let throwOnce = true;
    const created: Array<{ el: HTMLIFrameElement; cw: { postMessage: ReturnType<typeof vi.fn> } }> = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      if (tag.toLowerCase() === 'iframe' && throwOnce) {
        throwOnce = false;
        throw new Error('boom during iframe creation');
      }
      const el = realCreate(tag, options);
      if (tag.toLowerCase() === 'iframe') {
        const cw = { postMessage: vi.fn() };
        Object.defineProperty(el, 'contentWindow', { value: cw, configurable: true });
        created.push({ el: el as HTMLIFrameElement, cw });
      }
      return el;
    }) as typeof document.createElement);

    const states1: MoveScreenState[] = [];
    const ctrl1 = runDataMove({ onState: (s) => states1.push(s) });
    await vi.waitFor(() => expect(states1).toEqual(['failed']));

    ctrl1.retry();
    await vi.waitFor(() => expect(created).toHaveLength(1));
    window.dispatchEvent(new MessageEvent('message', {
      origin: OLD_ORIGIN,
      source: created[0].cw as unknown as Window,
      data: { type: 'ae64-move-data', v: 1, busy: false, entries: [], wallpaper: { state: 'none' } },
    }));
    expect(await ctrl1.done).toBe('start');
    expect(reload).not.toHaveBeenCalled();

    // 2) onState callback throws once (on busy) -> lands on failed screen -> skip resolves cleanly
    localStorage.clear();
    let throwState = true;
    const states2: MoveScreenState[] = [];
    const ctrl2 = runDataMove({
      onState: (s) => {
        if (throwState && s === 'busy') {
          throwState = false;
          throw new Error('boom in onState');
        }
        states2.push(s);
      },
    });
    await vi.waitFor(() => expect(created).toHaveLength(2));
    window.dispatchEvent(new MessageEvent('message', {
      origin: OLD_ORIGIN,
      source: created[1].cw as unknown as Window,
      data: { type: 'ae64-move-data', v: 1, busy: true, entries: [], wallpaper: { state: 'none' } },
    }));
    await vi.waitFor(() => expect(states2).toEqual(['failed']));
    ctrl2.skip();
    expect(await ctrl2.done).toBe('start');
    expect(localStorage.getItem(MOVED_KEY)).toBe('skipped');
  });

  it('MoveScreen recreates the role="alert" element and focuses Try again when returning to busy or failed after a retry click', async () => {
    const w = mount(MoveScreen, { props: { state: 'busy' }, attachTo: document.body });
    const firstAlert = w.get('[data-test="move-busy"]').element;

    await w.get('[data-test="move-retry"]').trigger('click');
    expect(w.emitted('retry')).toHaveLength(1);
    await w.setProps({ state: 'waiting' });
    await flushPromises();
    await w.setProps({ state: 'busy' });
    await flushPromises();

    const secondAlert = w.get('[data-test="move-busy"]').element;
    expect(secondAlert).not.toBe(firstAlert);
    expect(secondAlert.getAttribute('role')).toBe('alert');
    expect(document.activeElement).toBe(w.get('[data-test="move-retry"]').element);

    // Same when retry returns to failed screen
    await w.get('[data-test="move-retry"]').trigger('click');
    await w.setProps({ state: 'waiting' });
    await flushPromises();
    await w.setProps({ state: 'failed' });
    await flushPromises();
    expect(document.activeElement).toBe(w.get('[data-test="move-retry"]').element);

    w.unmount();
  });
});

// ================================================================== 5. Two new tabs at once (Web Lock ae64-move)

describe('LEAD-NOTES Part C: two new tabs at once share Web Lock ae64-move', () => {
  it('second tab waits for ae64-move, creates no iframe, and reloads when first tab wrote data', async () => {
    vi.useFakeTimers();
    const locks = new QueueLocks();
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true, writable: true });
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);

    const tab1 = runDataMove({ onState: () => undefined });
    const tab2 = runDataMove({ onState: () => undefined });
    await flushPromises();

    // Only tab 1 holds the lock and opened an iframe
    expect(locks.requested).toEqual([MOVE_LOCK, MOVE_LOCK]);
    expect(iframes.created).toHaveLength(1);

    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } });
    expect(await tab1.done).toBe('reloaded');
    expect(await tab2.done).toBe('reloaded');
    expect(iframes.created).toHaveLength(1); // tab 2 never created an iframe
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('second tab starts without reload when first tab wrote nothing', async () => {
    vi.useFakeTimers();
    const locks = new QueueLocks();
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true, writable: true });
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);

    const tab1 = runDataMove({ onState: () => undefined });
    const tab2 = runDataMove({ onState: () => undefined });
    await flushPromises();
    expect(iframes.created).toHaveLength(1);

    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: false, entries: [], wallpaper: { state: 'none' } });
    expect(await tab1.done).toBe('start');
    expect(await tab2.done).toBe('start');
    expect(iframes.created).toHaveLength(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('second tab reloads when first tab wrote only a wallpaper', async () => {
    vi.useFakeTimers();
    const locks = new QueueLocks();
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true, writable: true });
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);

    const tab1 = runDataMove({ onState: () => undefined });
    const tab2 = runDataMove({ onState: () => undefined });
    await flushPromises();

    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: false, entries: [], wallpaper: { state: 'ok', record: makeWall('only.png') } });
    expect(await tab1.done).toBe('reloaded');
    expect(await tab2.done).toBe('reloaded');
    expect(iframes.created).toHaveLength(1);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('lock is released before waiting on busy/failed: second tab runs; first tab skip reloads instead of writing skipped if second finished done', async () => {
    vi.useFakeTimers();
    const locks = new QueueLocks();
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true, writable: true });
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);
    const states1: MoveScreenState[] = [];
    const states2: MoveScreenState[] = [];

    const tab1 = runDataMove({ onState: (s) => states1.push(s) });
    const tab2 = runDataMove({ onState: (s) => states2.push(s) });
    await flushPromises();
    expect(iframes.created).toHaveLength(1);

    // Tab 1 fails -> releases lock so Tab 2 immediately gets its own attempt (no stuck waiting)
    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, error: true });
    await vi.waitFor(() => expect(states1).toEqual(['failed']));
    await vi.waitFor(() => expect(iframes.created).toHaveLength(2));

    // Tab 2 succeeds and writes data -> sets ae64.moved = 'done' and reloads; lock is now free while Tab 1 still waits on user
    iframes.replyFrom(1, { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } });
    expect(await tab2.done).toBe('reloaded');
    expect(locks.active.has(MOVE_LOCK)).toBe(false);
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
    expect(reload).toHaveBeenCalledTimes(1);

    // Tab 1 clicks "Continue without the old data" -> takes lock, sees 'done' + added key relative to page start -> reloads, does NOT overwrite with 'skipped'
    tab1.skip();
    expect(await tab1.done).toBe('reloaded');
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('first tab on busy/failed: retry or skip sees another tab\'s done/skipped flag inside the lock without opening a new iframe', async () => {
    vi.useFakeTimers();
    const locks = new QueueLocks();
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true, writable: true });
    const iframes = spyIframes();
    const reload = vi.spyOn(moveReload, 'reload').mockImplementation(() => undefined);

    // Case A: Tab 1 on busy -> Tab 2 finishes with done + data -> Tab 1 clicks Try again -> reloads without new iframe
    const statesA: MoveScreenState[] = [];
    const tabA1 = runDataMove({ onState: (s) => statesA.push(s) });
    const tabA2 = runDataMove({ onState: () => undefined });
    await flushPromises();
    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: true, entries: [], wallpaper: { state: 'none' } });
    await vi.waitFor(() => expect(statesA).toEqual(['busy']));
    await vi.waitFor(() => expect(iframes.created).toHaveLength(2));
    iframes.replyFrom(1, { type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' } });
    expect(await tabA2.done).toBe('reloaded');

    tabA1.retry();
    expect(await tabA1.done).toBe('reloaded');
    expect(iframes.created).toHaveLength(2); // no 3rd iframe created
    expect(reload).toHaveBeenCalledTimes(2);

    // Case B: Tab 1 on failed -> Tab 2 skips -> Tab 1 clicks skip -> just starts (no reload, no extra iframe)
    localStorage.clear();
    const statesB1: MoveScreenState[] = [];
    const statesB2: MoveScreenState[] = [];
    const tabB1 = runDataMove({ onState: (s) => statesB1.push(s) });
    const tabB2 = runDataMove({ onState: (s) => statesB2.push(s) });
    await flushPromises();
    iframes.replyFrom(2, { type: 'ae64-move-data', v: 1, error: true });
    await vi.waitFor(() => expect(statesB1).toEqual(['failed']));
    await vi.waitFor(() => expect(iframes.created).toHaveLength(4));
    iframes.replyFrom(3, { type: 'ae64-move-data', v: 1, error: true });
    await vi.waitFor(() => expect(statesB2).toEqual(['failed']));

    tabB2.skip();
    expect(await tabB2.done).toBe('start');
    expect(localStorage.getItem(MOVED_KEY)).toBe('skipped');

    tabB1.skip();
    expect(await tabB1.done).toBe('start');
    expect(localStorage.getItem(MOVED_KEY)).toBe('skipped');
    expect(reload).toHaveBeenCalledTimes(2);
    expect(iframes.created).toHaveLength(4);
  });
});

// ================================================================== 6. Guards, start order & toast in App.vue

describe('C.2 & C.4: guards (localhost, desktop, old host, blocked storage), main.ts start order, and toast', () => {
  it('shouldRunMove is false on localhost, desktop build, old host, when ae64.moved is set, and when storage throws', () => {
    setHostname('localhost');
    expect(shouldRunMove()).toBe(false);

    setHostname('127.0.0.1');
    expect(shouldRunMove()).toBe(false);

    setHostname('ae64.novaseele.com');
    expect(shouldRunMove()).toBe(false);

    setHostname(NEW_HOST);
    expect(shouldRunMove()).toBe(true);

    desktopFlag.value = true;
    expect(shouldRunMove()).toBe(false);
    desktopFlag.value = false;

    localStorage.setItem(MOVED_KEY, 'done');
    expect(shouldRunMove()).toBe(false);
    localStorage.removeItem(MOVED_KEY);

    // Blocked storage (localStorage.getItem throws)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    expect(shouldRunMove()).toBe(false);
  });

  it('main.ts mounts synchronously with zero iframes and zero writes on localhost, desktop, and old host', async () => {
    for (const cfg of [
      { host: 'localhost', desktop: false },
      { host: 'ae64.novaseele.com', desktop: false },
      { host: NEW_HOST, desktop: true },
    ]) {
      vi.resetModules();
      localStorage.clear();
      document.body.innerHTML = '<div id="app"></div>';
      setHostname(cfg.host);
      desktopFlag.value = cfg.desktop;

      await import('../src/main');
      // Mounted synchronously: App shell is already in #app right after module evaluation
      expect(document.querySelector('#app .shell'), JSON.stringify(cfg)).not.toBeNull();
      expect(document.querySelectorAll('iframe')).toHaveLength(0);
      // Only the wallpaper migration marker and the last-seen version (QOL §9) are written at startup; dataMove writes nothing.
      expect(localStorage.getItem(MOVED_KEY)).toBeNull();
      expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).sort()).toEqual([SEEN_VERSION_KEY, WALLPAPER_REV_KEY]);
      expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);
    }
  });

  it('main.ts uses static import (no lazy chunk) and holds mount until the move finishes on everdriver.novaseele.com', async () => {
    const mainSrc = fs.readFileSync(path.resolve('src/main.ts'), 'utf8');
    expect(mainSrc).not.toMatch(/import\s*\([^)]*move/);

    vi.resetModules();
    localStorage.clear();
    document.body.innerHTML = '<div id="app"></div>';
    setHostname(NEW_HOST);
    desktopFlag.value = false;
    const iframes = spyIframes();

    await import('../src/main');
    // App has NOT mounted yet while move is in flight
    expect(document.querySelector('#app .shell')).toBeNull();
    expect(iframes.created).toHaveLength(1);
    expect(iframes.created[0].el.src).toBe(OLD_IFRAME_URL);

    // Empty reply -> sets ae64.moved = 'done', unmounts gate, mounts App
    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: false, entries: [], wallpaper: { state: 'none' } });
    await vi.waitFor(() => expect(document.querySelector('#app .shell')).not.toBeNull());
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
  });

  it('main.ts does not start the app between "data written" and the reload', async () => {
    vi.resetModules();
    localStorage.clear();
    document.body.innerHTML = '<div id="app"></div>';
    setHostname(NEW_HOST);
    desktopFlag.value = false;
    const iframes = spyIframes();
    const fresh = await import('../src/move/dataMove'); // the copy main.ts gets after resetModules
    const reload = vi.spyOn(fresh.moveReload, 'reload').mockImplementation(() => undefined);

    await import('../src/main');
    iframes.replyFrom(0, {
      type: 'ae64-move-data', v: 1, busy: false, entries: [['ae64.theme', 'ember']], wallpaper: { state: 'none' },
    });
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(localStorage.getItem('ae64.theme')).toBe('ember');
    expect(document.querySelector('#app .shell')).toBeNull();
  });

  it('reload pagehide listener installed by main.ts does not change or remove a moved ae64.calibrating entry', async () => {
    vi.resetModules();
    localStorage.clear();
    document.body.innerHTML = '<div id="app"></div>';
    setHostname(NEW_HOST);
    desktopFlag.value = false;
    const iframes = spyIframes();

    // Simulate the browser firing pagehide when moveReload.reload() triggers a page reload.
    const reloadFn = vi.fn(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    const mod = await import('../src/move/dataMove');
    vi.spyOn(mod.moveReload, 'reload').mockImplementation(reloadFn);

    await import('../src/main');
    expect(iframes.created).toHaveLength(1);

    const calValue = JSON.stringify({ vendorId: 0x3554, productId: 0xfa09, at: 1700000000000 });
    iframes.replyFrom(0, {
      type: 'ae64-move-data',
      v: 1,
      busy: false,
      entries: [['ae64.calibrating', calValue]],
      wallpaper: { state: 'none' },
    });

    await vi.waitFor(() => expect(reloadFn).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem('ae64.calibrating')).toBe(calValue);
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
  });

  it('App.vue shows one-use move toasts after reload for "1" and "wall" in vi and en', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
    });
    await router.push('/');

    for (const [loc, normal, wallNote] of [
      [
        'vi',
        'Đã mang cài đặt và bản sao lưu từ địa chỉ cũ sang. Bấm “Kết nối bàn phím” và chọn lại bàn phím một lần.',
        'Không lấy được hình nền, hãy chọn lại.',
      ],
      [
        'en',
        'Your settings and backups were moved from the old address. Press “Connect keyboard” and pick your keyboard once more.',
        'The wallpaper could not be moved; please choose it again.',
      ],
    ] as const) {
      // Flag '1': normal toast
      setLocale(loc);
      useToast().items.value.splice(0);
      setMoveDone('1');
      const w1 = mount(App, {
        global: { plugins: [router], stubs: { Sidebar: true, TopBar: true, ConnectScreen: true, Wallpaper: true } },
      });
      await flushPromises();
      expect(useToast().items.value.map((x) => x.text)).toEqual([normal]);
      expect(takeMoveDone()).toBeNull(); // consumed once
      w1.unmount();

      // Flag 'wall': one toast with wallpaper sentence appended
      useToast().items.value.splice(0);
      setMoveDone('wall');
      const w2 = mount(App, {
        global: { plugins: [router], stubs: { Sidebar: true, TopBar: true, ConnectScreen: true, Wallpaper: true } },
      });
      await flushPromises();
      expect(useToast().items.value.map((x) => x.text)).toEqual([`${normal} ${wallNote}`]);
      expect(takeMoveDone()).toBeNull();
      w2.unmount();
    }
  });

  it.each([
    ['vi', 'Không lấy được hình nền, hãy chọn lại.'],
    ['en', 'The wallpaper could not be moved; please choose it again.'],
  ] as const)('when wallpaper failed and nothing else was written (%s): no reload, app starts and shows only the wallpaper toast', async (loc, expected) => {
    vi.resetModules();
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '<div id="app"></div>';
    setHostname(NEW_HOST);
    desktopFlag.value = false;
    const iframes = spyIframes();

    const locMod = await import('../src/i18n/locale');
    locMod.locale.value = loc;
    const toastMod = await import('../src/components/ui/toast');
    toastMod.useToast().items.value.splice(0);
    const moveMod = await import('../src/move/dataMove');
    const reload = vi.spyOn(moveMod.moveReload, 'reload').mockImplementation(() => undefined);

    await import('../src/main');
    expect(iframes.created).toHaveLength(1);
    iframes.replyFrom(0, { type: 'ae64-move-data', v: 1, busy: false, entries: [], wallpaper: { state: 'failed' } });

    await vi.waitFor(() => expect(document.querySelector('#app .shell')).not.toBeNull());
    expect(reload).not.toHaveBeenCalled();
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
    expect(toastMod.useToast().items.value.map((x) => x.text)).toEqual([expected]);
  });

  it('ae64.wallpaper prefs present with no stored image: bootWallpaper and Wallpaper.vue show no wallpaper and no error', async () => {
    resetWallpaperRuntime();
    setWallpaperStore(new MemoryWallpaperStore());
    const prefs = JSON.stringify({ fit: 'cover', veil: 0.4, blur: 6, panel: 0.85 });

    const applied = await applyMoveData([[WALL_PREFS_KEY, prefs]], { state: 'failed' });
    expect(applied).toEqual({ ok: true, wrote: true, wallFailed: true });
    expect(localStorage.getItem(WALL_PREFS_KEY)).toBe(prefs);

    await expect(bootWallpaper()).resolves.toBeUndefined();
    expect(wallState.url).toBeNull();
    expect(wallState.meta).toBeNull();

    const w = mount(Wallpaper);
    expect(w.find('.wall').exists()).toBe(false);
    expect(document.documentElement.dataset.wall).toBeUndefined();
    w.unmount();
  });
});

// ================================================================== 7. Reset keeps ae64.moved & stopped keyboard stays stopped

describe('C.3 & C.4: reset keeps ae64.moved and a stopped keyboard stays stopped after move', () => {
  it('ae64.moved is in NOT_EXPORTED (never exported, refused on import, kept on reset) and ae64.move.done is in SESSION_KEYS', async () => {
    expect(NOT_EXPORTED).toContain(MOVED_KEY);
    expect(SESSION_KEYS).toContain(MOVE_DONE_KEY);

    localStorage.setItem(MOVED_KEY, 'done');
    localStorage.setItem('ae64.theme', 'ember');

    const { json } = buildExport();
    expect(json).not.toContain(MOVED_KEY);
    expect(parseImport(JSON.stringify({ app: 'ae64-control', data: { [MOVED_KEY]: 'done' } }), 100)).toEqual({
      ok: false,
      error: 'errKeys',
      keys: MOVED_KEY,
    });
    expect(resetKeys()).not.toContain(MOVED_KEY);

    vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    await useDeviceStore().connectDemo('max');
    await useAppSettings().applyAndReload('reset');
    expect(localStorage.getItem('ae64.theme')).toBeNull();
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
  });

  it('a stopped keyboard on the old host is still stopped after moving via legacy/move.js + applyMoveData', async () => {
    const kbKey = '00f00001:102030405060708090a0b0c0';
    const stopRecord = JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: null,
      stop: {
        at: '2026-12-19T00:00:00.000Z',
        build: '0.3.1+20261219000000',
        kind: 'board',
        reason: 'verify mismatch',
        job: { kind: 'perf', targets: [] },
        frames: { t: 1, kind: 'perf', target: 'perf:1,0', written: [], readBack: [], result: 'mismatch' },
      },
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    });

    // 1) Old host's move.js reads the stopped keyboard record
    const oldEnv = loadLegacyMove({
      storage: { [`${MKBW_RECORD_PREFIX}${kbKey}`]: stopRecord },
      idb: new FakeIdb(),
    });
    oldEnv.send({ origin: 'https://everdriver.novaseele.com', source: oldEnv.parentWin, data: MOVE_REQUEST });
    await vi.waitFor(() => expect(oldEnv.replies).toHaveLength(1));

    // 2) New host validates and applies the reply into fresh localStorage
    const parsed = parseMoveMessage(oldEnv.replies[0].data);
    expect(parsed?.kind).toBe('data');
    if (!parsed || parsed.kind !== 'data') throw new Error('expected data');
    const applied = await applyMoveData(parsed.entries, parsed.wallpaper);
    expect(applied).toEqual({ ok: true, wrote: true, wallFailed: false });
    const sentStop = JSON.parse(stopRecord).stop;
    const storedStop = () => JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!).stop;
    expect(sentStop.reason).toBe('verify mismatch');
    expect(storedStop()).toEqual(sentStop);

    // 3) Connecting g60 sees the persisted board stop and keeps writes stopped
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    expect(mkbw.boardStop).not.toBeNull();
    // The shown sentence is rebuilt in the app's language; the stored record stays as it was sent.
    expect(mkbw.boardStop!.reason).toBe(t('mkbw.stop.boardToast', { name: device.displayName, what: t('mkbw.kind.perf') }));
    expect(storedStop()).toEqual(sentStop);
    expect(device.canWrite('perf')).toBe(false);
    await device.disconnect();
  });

  it('MoveScreen renders waiting text in both languages and hides when silent', async () => {
    const w = mount(MoveScreen, { props: { state: 'silent' } });
    expect(w.find('[data-test="move-screen"]').exists()).toBe(false);

    await w.setProps({ state: 'waiting' });
    expect(w.get('[data-test="move-waiting"]').text()).toBe(t('move.waiting'));
    expect(w.get('[data-test="move-waiting"]').text()).toBe('Đang chuyển dữ liệu từ địa chỉ cũ…');

    setLocale('en');
    await flushPromises();
    expect(w.get('[data-test="move-waiting"]').text()).toBe('Moving your data from the old address…');
    w.unmount();
  });
});
