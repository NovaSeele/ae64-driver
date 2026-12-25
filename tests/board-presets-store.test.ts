// Store tests for `ae64.perf.boardPresets` (QOL-2 §5.1): persistence, 12-item cap, same-name replacement,
// rename, delete + restore, cross-tab sync, damaged storage untouched on read, and `userPresets` untouched.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { BOARD_PRESETS_KEY, BOARD_PRESET_MAX, boardPresetsValid, type BoardPresetData } from '../src/lib/boardPreset';
import { useBoardPresetsStore } from '../src/stores/boardPresets';
import { buildExport, parseImport } from '../src/data/appSettings';

const USER_PRESETS_KEY = 'ae64.perf.userPresets';

function sampleData(actuation = 0.4, layout: 'ae64' | 'other' = 'ae64'): BoardPresetData {
  return {
    layout,
    sets: [{ mode: 1, continuous: true, actuation, rtPress: 0.15, rtRelease: 0.2, deadTop: 0.05, deadBottom: 0.05 }],
    keys: [
      { row: 1, col: 0, code: 0x29, set: 0 },
      { row: 2, col: 2, code: 0x1a, set: 0 },
    ],
  };
}

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('useBoardPresetsStore', () => {
  it('saves, persists in `{ v: 1, items }` format, passes APP_SETTINGS export/import, and leaves userPresets untouched', () => {
    const userBefore = JSON.stringify([{ id: 'u1', name: 'Old', mode: 0, continuous: false, actuation: 2, rtPress: 0.5, rtRelease: 0.5, deadTop: 0.2, deadBottom: 0.2 }]);
    localStorage.setItem(USER_PRESETS_KEY, userBefore);

    const store = useBoardPresetsStore();
    const res = store.save('  FPS \u202eMain  ', sampleData(0.3));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.replaced).toBe(false);
    expect(res.preset.name).toBe('FPS Main');

    const raw = localStorage.getItem(BOARD_PRESETS_KEY)!;
    expect(boardPresetsValid(raw)).toBe(true);
    expect(JSON.parse(raw)).toMatchObject({ v: 1, items: [{ id: res.preset.id, name: 'FPS Main', layout: 'ae64' }] });
    expect(localStorage.getItem(USER_PRESETS_KEY)).toBe(userBefore);

    // Export / import round-trip through APP_SETTINGS
    const exported = buildExport();
    expect(JSON.parse(exported.json).data[BOARD_PRESETS_KEY]).toBe(raw);
    expect(parseImport(exported.json, exported.json.length).ok).toBe(true);

    // Fresh store reloads persisted items
    setActivePinia(createPinia());
    expect(useBoardPresetsStore().presets).toHaveLength(1);
    expect(useBoardPresetsStore().presets[0].name).toBe('FPS Main');
  });

  it('caps at 12 presets and replaces an existing preset in place when the name matches (case-insensitive)', () => {
    const store = useBoardPresetsStore();
    for (let i = 0; i < BOARD_PRESET_MAX; i++) {
      const r = store.save(`Preset ${i}`, sampleData((200 + i * 50) / 1000));
      expect(r.ok).toBe(true);
    }
    expect(store.full).toBe(true);
    expect(store.presets).toHaveLength(BOARD_PRESET_MAX);

    // 13th distinct name is refused
    expect(store.save('Preset 12', sampleData(1.0))).toEqual({ ok: false, reason: 'full' });
    expect(store.presets).toHaveLength(BOARD_PRESET_MAX);

    // Same name (different case) replaces in place even when full
    const oldId = store.presets[2].id;
    const rep = store.save('preset 2', sampleData(2.5));
    expect(rep.ok).toBe(true);
    if (rep.ok) {
      expect(rep.replaced).toBe(true);
      expect(rep.preset.id).toBe(oldId);
      expect(rep.preset.name).toBe('preset 2');
      expect(rep.preset.sets[0].actuation).toBe(2.5);
    }
    expect(store.presets).toHaveLength(BOARD_PRESET_MAX);
    expect(store.presets[2].id).toBe(oldId);
    expect(store.presets[2].sets[0].actuation).toBe(2.5);
  });

  it('renames in place, rejects empty names and case-insensitive duplicates', () => {
    const store = useBoardPresetsStore();
    const a = store.save('Alpha', sampleData(0.3));
    const b = store.save('Beta', sampleData(0.5));
    if (!a.ok || !b.ok) throw new Error('setup failed');

    expect(store.rename(a.preset.id, '   \u202e')).toEqual({ ok: false, reason: 'badName' });
    expect(store.rename(a.preset.id, 'beta')).toEqual({ ok: false, reason: 'duplicate' });
    expect(store.rename('missing', 'Gamma')).toEqual({ ok: false, reason: 'notFound' });

    const same = store.rename(a.preset.id, 'Alpha');
    expect(same.ok && !same.changed).toBe(true);

    const renamed = store.rename(a.preset.id, 'Gamma');
    expect(renamed.ok && renamed.changed && renamed.preset.name === 'Gamma').toBe(true);
    expect(store.presets.map((p) => p.name)).toEqual(['Gamma', 'Beta']);
  });

  it('deletes and restores at original indexes, and removes the key when the last item is deleted', () => {
    const store = useBoardPresetsStore();
    const a = store.save('A', sampleData(0.2));
    const b = store.save('B', sampleData(0.4));
    const c = store.save('C', sampleData(0.6));
    if (!a.ok || !b.ok || !c.ok) throw new Error('setup failed');

    const d1 = store.remove(b.preset.id)!;
    const d2 = store.remove(a.preset.id)!;
    expect(store.presets.map((p) => p.name)).toEqual(['C']);

    expect(store.restore([d1, d2])).toBe(true);
    expect(store.presets.map((p) => p.name)).toEqual(['A', 'B', 'C']);

    for (const p of [...store.presets]) store.remove(p.id);
    expect(store.presets).toEqual([]);
    expect(localStorage.getItem(BOARD_PRESETS_KEY)).toBeNull();
  });

  it('restore refuses when another preset has filled the list to 12, leaving list and storage unchanged', () => {
    const store = useBoardPresetsStore();
    for (let i = 0; i < BOARD_PRESET_MAX; i++) {
      expect(store.save(`P${i}`, sampleData((200 + i * 50) / 1000)).ok).toBe(true);
    }
    const del1 = store.remove(store.presets[3].id)!;
    expect(store.presets).toHaveLength(BOARD_PRESET_MAX - 1);

    // Fill the freed slot up to 12 again
    expect(store.save('New12', sampleData(0.9)).ok).toBe(true);
    expect(store.presets).toHaveLength(BOARD_PRESET_MAX);
    const beforeNames = store.presets.map((p) => p.name);
    const beforeRaw = localStorage.getItem(BOARD_PRESETS_KEY);

    // Undo restore must be refused and leave the 12 presets untouched
    expect(store.restore([del1])).toBe(false);
    expect(store.presets.map((p) => p.name)).toEqual(beforeNames);
    expect(localStorage.getItem(BOARD_PRESETS_KEY)).toBe(beforeRaw);

    // Also when 2 were deleted and 1 new saved (11 + 2 = 13 > 12)
    const dA = store.remove(store.presets[0].id)!;
    const dB = store.remove(store.presets[0].id)!;
    expect(store.save('Fill11', sampleData(0.8)).ok).toBe(true);
    const names11 = store.presets.map((p) => p.name);
    expect(store.restore([dA, dB])).toBe(false);
    expect(store.presets.map((p) => p.name)).toEqual(names11);
  });

  it('damaged storage never throws and is NOT overwritten by merely reading it', () => {
    const brokenCases = [
      '{not-json',
      JSON.stringify({ v: 99, items: [] }),
      JSON.stringify({ v: 1, items: [{ id: 'x', name: 'Bad', layout: 'ae64', sets: [], keys: [] }] }),
    ];
    for (const broken of brokenCases) {
      localStorage.setItem(BOARD_PRESETS_KEY, broken);
      const setSpy = vi.spyOn(Storage.prototype, 'setItem');
      const remSpy = vi.spyOn(Storage.prototype, 'removeItem');
      setActivePinia(createPinia());
      const store = useBoardPresetsStore();
      expect(store.presets).toEqual([]);
      // Reading, finding, or removing a non-existent id must not overwrite damaged storage
      expect(store.findByName('Bad')).toBeNull();
      expect(store.remove('nope')).toBeNull();
      expect(setSpy).not.toHaveBeenCalled();
      expect(remSpy).not.toHaveBeenCalled();
      expect(localStorage.getItem(BOARD_PRESETS_KEY)).toBe(broken);
      setSpy.mockRestore();
      remSpy.mockRestore();
    }
  });

  it('keeps earlier in-memory presets when saving a second preset after storage refuses', () => {
    const store = useBoardPresetsStore();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    const first = store.save('First', sampleData(0.4));
    expect(first.ok).toBe(true);
    const second = store.save('Second', sampleData(0.6));
    expect(second.ok).toBe(true);
    expect(store.presets.map((p) => p.name)).toEqual(['First', 'Second']);
  });

  it('handles storage quota/unavailability gracefully and follows storage events from other tabs', () => {
    const store = useBoardPresetsStore();
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    const saved = store.save('InMemory', sampleData(0.5));
    expect(saved.ok).toBe(true);
    expect(store.presets.map((p) => p.name)).toEqual(['InMemory']);
    setSpy.mockRestore();

    // Cross-tab storage event updates persisted store
    setActivePinia(createPinia());
    const tabStore = useBoardPresetsStore();
    expect(tabStore.presets).toEqual([]);
    const incoming = JSON.stringify({
      v: 1,
      items: [{ id: 'tab1', name: 'FromTab', ...sampleData(0.7) }],
    });
    localStorage.setItem(BOARD_PRESETS_KEY, incoming);
    window.dispatchEvent(new StorageEvent('storage', { key: BOARD_PRESETS_KEY }));
    expect(tabStore.presets.map((p) => p.name)).toEqual(['FromTab']);
  });
});
