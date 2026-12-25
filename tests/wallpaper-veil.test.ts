// One-time wallpaper veil migration (ae64.wallpaperRev = "2"), export/import/reset handling, and dataMove behaviour.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  migrateWallPrefs,
  WALL_DEFAULTS,
  WALLPAPER_KEY,
  WALLPAPER_REV,
  WALLPAPER_REV_KEY,
} from '../src/data/wallpaperPrefs';
import {
  buildExport,
  MIGRATION_KEYS,
  NOT_EXPORTED,
  pageReload,
  parseImport,
  resetKeys,
  storedSettings,
  useAppSettings,
} from '../src/data/appSettings';
import { applyMoveData, MOVED_KEY } from '../src/move/dataMove';
import { MemoryWallpaperStore, setWallpaperStore } from '../src/data/wallpaperStore';
import { useDeviceStore } from '../src/stores/device';

const prefsJson = (veil: number, extra: Partial<{ fit: string; blur: number; panel: number }> = {}) =>
  JSON.stringify({ fit: 'contain', veil, blur: 6, panel: 0.85, ...extra });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setActivePinia(createPinia());
  setWallpaperStore(new MemoryWallpaperStore());
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe('wallpaper veil migration (ae64.wallpaperRev)', () => {
  it('lowers stored veil > 0.5 to 0.15 when marker is absent, keeping fit/blur/panel and writing value before marker', () => {
    localStorage.setItem(WALLPAPER_KEY, prefsJson(0.97));
    const writes: [string, string][] = [];
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === localStorage) writes.push([k, v]);
      return realSet.call(this, k, v);
    });

    const got = migrateWallPrefs();
    expect(got).toEqual({ fit: 'contain', veil: 0.15, blur: 6, panel: 0.85 });
    expect(JSON.parse(localStorage.getItem(WALLPAPER_KEY)!)).toEqual({ fit: 'contain', veil: 0.15, blur: 6, panel: 0.85 });
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);
    expect(writes.map(([k]) => k)).toEqual([WALLPAPER_KEY, WALLPAPER_REV_KEY]);
  });

  it('keeps stored veil <= 0.5 unchanged when marker is absent and writes only the marker', () => {
    for (const veil of [0.3, 0.5]) {
      localStorage.clear();
      const raw = prefsJson(veil);
      localStorage.setItem(WALLPAPER_KEY, raw);
      const writes: string[] = [];
      const realSet = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (this === localStorage) writes.push(k);
        return realSet.call(this, k, v);
      });

      const got = migrateWallPrefs();
      expect(got).toEqual({ fit: 'contain', veil, blur: 6, panel: 0.85 });
      expect(localStorage.getItem(WALLPAPER_KEY)).toBe(raw);
      expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);
      expect(writes).toEqual([WALLPAPER_REV_KEY]);
      vi.restoreAllMocks();
    }
  });

  it('never touches a stored veil > 0.5 when the marker "2" is already present', () => {
    const raw = prefsJson(0.97);
    localStorage.setItem(WALLPAPER_REV_KEY, WALLPAPER_REV);
    localStorage.setItem(WALLPAPER_KEY, raw);
    const setSpy = vi.spyOn(Storage.prototype, 'setItem');

    const got = migrateWallPrefs();
    expect(got).toEqual({ fit: 'contain', veil: 0.97, blur: 6, panel: 0.85 });
    expect(localStorage.getItem(WALLPAPER_KEY)).toBe(raw);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('writes only the marker when no wallpaper prefs are stored and returns defaults', () => {
    const got = migrateWallPrefs();
    expect(got).toEqual(WALL_DEFAULTS);
    expect(localStorage.getItem(WALLPAPER_KEY)).toBeNull();
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);
  });

  it('handles invalid or hand-edited stored values without throwing, rewriting storage only when parsed veil > 0.5', () => {
    // Unreadable JSON -> default veil 0.15 <= 0.5: do not rewrite WALLPAPER_KEY
    localStorage.setItem(WALLPAPER_KEY, '{broken');
    expect(migrateWallPrefs()).toEqual(WALL_DEFAULTS);
    expect(localStorage.getItem(WALLPAPER_KEY)).toBe('{broken');
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);

    // Hand-edited with parsed veil <= 0.5: do not rewrite WALLPAPER_KEY
    localStorage.clear();
    const lowBad = '{"fit":"stretch","veil":0.3,"blur":7.5,"panel":0.5}';
    localStorage.setItem(WALLPAPER_KEY, lowBad);
    expect(migrateWallPrefs()).toEqual({ fit: 'cover', veil: 0.3, blur: 8, panel: 0.75 });
    expect(localStorage.getItem(WALLPAPER_KEY)).toBe(lowBad);
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);

    // Hand-edited with parsed veil > 0.5: rewrite with lowered veil and clamped fields, then marker
    localStorage.clear();
    localStorage.setItem(WALLPAPER_KEY, '{"fit":"stretch","veil":2,"blur":7.5,"panel":0.5}');
    expect(migrateWallPrefs()).toEqual({ fit: 'cover', veil: 0.15, blur: 8, panel: 0.75 });
    expect(JSON.parse(localStorage.getItem(WALLPAPER_KEY)!)).toEqual({ fit: 'cover', veil: 0.15, blur: 8, panel: 0.75 });
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);
  });

  it('returns defaults without throwing when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    expect(() => migrateWallPrefs()).not.toThrow();
    expect(migrateWallPrefs()).toEqual(WALL_DEFAULTS);
  });

  it('leaves no marker when writing the lowered value is refused, and uses the lowered value in memory', () => {
    const raw = prefsJson(0.97);
    localStorage.setItem(WALLPAPER_KEY, raw);
    const realSet = Storage.prototype.setItem;
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === localStorage && k === WALLPAPER_KEY) throw new DOMException('full', 'QuotaExceededError');
      return realSet.call(this, k, v);
    });

    const got = migrateWallPrefs();
    expect(got).toEqual({ fit: 'contain', veil: 0.15, blur: 6, panel: 0.85 });
    expect(localStorage.getItem(WALLPAPER_KEY)).toBe(raw);
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBeNull();
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledWith(WALLPAPER_KEY, expect.any(String));
  });

  it('runs automatically on first evaluation of wallpaperState', async () => {
    localStorage.setItem(WALLPAPER_KEY, prefsJson(0.97));
    vi.resetModules();
    const { wallState } = await import('../src/data/wallpaperState');
    expect(wallState.prefs).toEqual({ fit: 'contain', veil: 0.15, blur: 6, panel: 0.85 });
    expect(JSON.parse(localStorage.getItem(WALLPAPER_KEY)!).veil).toBe(0.15);
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);
  });
});

describe('wallpaper migration marker in app settings (export / import / reset)', () => {
  it('is not exported, not counted, refused on import as unknown key, kept across imports, and removed by reset', async () => {
    expect(NOT_EXPORTED).not.toContain(WALLPAPER_REV_KEY);
    expect(MIGRATION_KEYS).toContain(WALLPAPER_REV_KEY);

    const prefs = prefsJson(0.9);
    localStorage.setItem(WALLPAPER_KEY, prefs);
    localStorage.setItem(WALLPAPER_REV_KEY, WALLPAPER_REV);

    // Export omits and does not count the marker
    const exp = buildExport();
    expect(exp.n).toBe(1);
    expect(JSON.parse(exp.json).data).toEqual({ [WALLPAPER_KEY]: prefs });
    expect(storedSettings()).toEqual({ [WALLPAPER_KEY]: prefs });

    // Import refuses a file carrying the marker as an unknown key
    const badFile = JSON.stringify({
      app: 'ae64-control',
      version: '0.8.2',
      savedAt: '2026-12-25T00:00:00.000Z',
      data: { [WALLPAPER_KEY]: prefs, [WALLPAPER_REV_KEY]: WALLPAPER_REV },
    });
    expect(parseImport(badFile, badFile.length)).toEqual({
      ok: false,
      error: 'errKeys',
      keys: WALLPAPER_REV_KEY,
    });

    // Importing other settings keeps the marker so a user's chosen 90 % veil is not lowered again
    vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    await useDeviceStore().connectDemo('max');
    await useAppSettings().applyAndReload('import', { 'ae64.theme': 'ember' });
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBe(WALLPAPER_REV);

    // Reset removes the marker along with ae64.wallpaper
    expect(resetKeys()).toContain(WALLPAPER_REV_KEY);
    await useAppSettings().applyAndReload('reset');
    expect(localStorage.getItem(WALLPAPER_REV_KEY)).toBeNull();
    expect(localStorage.getItem(WALLPAPER_KEY)).toBeNull();
  });
});

describe('old veil in an imported settings file', () => {
  const importOf = (version: unknown, veil: number) => {
    const text = JSON.stringify({ app: 'ae64-control', version, savedAt: '', data: { [WALLPAPER_KEY]: prefsJson(veil), 'ae64.theme': 'ember' } });
    const r = parseImport(text, text.length);
    if (!r.ok) throw new Error(r.error);
    expect(r.data['ae64.theme']).toBe('ember');
    return r.data;
  };

  it.each(['0.8.2', '0.8.2+20261225093000', '0.8.1', '0.7.9', '0.0.0', '', undefined, null, 9, 'dev', '1', '0.9', '0.8.2.1'])(
    'a file of version %j brings 0.97 as 0.15 and keeps fit, blur and panel', (version) => {
      expect(JSON.parse(importOf(version, 0.97)[WALLPAPER_KEY])).toEqual({ fit: 'contain', veil: 0.15, blur: 6, panel: 0.85 });
    });

  it.each(['0.8.3', '0.8.10', '0.9.0+20270101000000', '0.10.0', '1.0.0'])('a file of version %s keeps a chosen 0.97', (version) => {
    expect(importOf(version, 0.97)[WALLPAPER_KEY]).toBe(prefsJson(0.97));
  });

  it('an old file keeps 0.3 and exactly 0.5', () => {
    for (const veil of [0.3, 0.5]) expect(importOf('0.8.2', veil)[WALLPAPER_KEY]).toBe(prefsJson(veil));
  });

  it('an old file without wallpaper settings gets none', () => {
    const text = JSON.stringify({ app: 'ae64-control', version: '0.8.2', savedAt: '', data: { 'ae64.theme': 'ember' } });
    expect(parseImport(text, text.length)).toMatchObject({ ok: true, data: { 'ae64.theme': 'ember' } });
    expect(Object.keys((parseImport(text, text.length) as { data: object }).data)).toEqual(['ae64.theme']);
  });

  it('the lowered value is the one that is written', async () => {
    localStorage.setItem(WALLPAPER_REV_KEY, WALLPAPER_REV);
    vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    await useDeviceStore().connectDemo('max');
    await useAppSettings().applyAndReload('import', importOf('0.8.2+20261225093000', 0.97));
    expect(JSON.parse(localStorage.getItem(WALLPAPER_KEY)!).veil).toBe(0.15);
  });
});

describe('wallpaper veil migration during dataMove (applyMoveData)', () => {
  it('lowers incoming 0.97 to 0.15 (keeping fit/blur/panel) even when local marker "2" already exists', async () => {
    localStorage.setItem(WALLPAPER_REV_KEY, WALLPAPER_REV);
    const res = await applyMoveData([[WALLPAPER_KEY, prefsJson(0.97)]], { state: 'none' });
    expect(res).toEqual({ ok: true, wrote: true, wallFailed: false });
    expect(JSON.parse(localStorage.getItem(WALLPAPER_KEY)!)).toEqual({ fit: 'contain', veil: 0.15, blur: 6, panel: 0.85 });
    expect(localStorage.getItem(MOVED_KEY)).toBe('done');
  });

  it('keeps incoming 0.97 when the moved entries themselves carry marker "2"', async () => {
    localStorage.setItem(WALLPAPER_REV_KEY, WALLPAPER_REV);
    const raw = prefsJson(0.97);
    const res = await applyMoveData(
      [[WALLPAPER_KEY, raw], [WALLPAPER_REV_KEY, WALLPAPER_REV]],
      { state: 'none' },
    );
    expect(res).toEqual({ ok: true, wrote: true, wallFailed: false });
    expect(localStorage.getItem(WALLPAPER_KEY)).toBe(raw);
  });

  it('keeps incoming 0.3 unchanged when moved without marker', async () => {
    localStorage.setItem(WALLPAPER_REV_KEY, WALLPAPER_REV);
    const raw = prefsJson(0.3);
    const res = await applyMoveData([[WALLPAPER_KEY, raw]], { state: 'none' });
    expect(res).toEqual({ ok: true, wrote: true, wallFailed: false });
    expect(localStorage.getItem(WALLPAPER_KEY)).toBe(raw);
  });

  it('does not overwrite an existing local wallpaper preference', async () => {
    const local = prefsJson(0.85, { fit: 'tile', blur: 2, panel: 0.95 });
    localStorage.setItem(WALLPAPER_REV_KEY, WALLPAPER_REV);
    localStorage.setItem(WALLPAPER_KEY, local);

    const res = await applyMoveData([[WALLPAPER_KEY, prefsJson(0.97)]], { state: 'none' });
    expect(res).toEqual({ ok: true, wrote: false, wallFailed: false });
    expect(localStorage.getItem(WALLPAPER_KEY)).toBe(local);
  });

  it('rolls back a moved lifted wallpaper preference if a later write fails', async () => {
    localStorage.setItem(WALLPAPER_REV_KEY, WALLPAPER_REV);
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (this === localStorage && k === MOVED_KEY) throw new DOMException('full', 'QuotaExceededError');
      return realSet.call(this, k, v);
    });

    const res = await applyMoveData([[WALLPAPER_KEY, prefsJson(0.97)]], { state: 'none' });
    expect(res).toEqual({ ok: false });
    expect(localStorage.getItem(WALLPAPER_KEY)).toBeNull();
    expect(localStorage.getItem(MOVED_KEY)).toBeNull();
  });
});
