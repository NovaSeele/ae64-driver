// Whole-keyboard travel presets saved in localStorage (`ae64.perf.boardPresets`, at most 12, QOL-2 §5.1).
// Lives in this browser only: saving, renaming, deleting or reading never touches the keyboard.
// Damaged storage never throws and is never overwritten by merely reading it.
import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref } from 'vue';
import {
  BOARD_PRESETS_KEY,
  BOARD_PRESET_MAX,
  boardPresetNameKey,
  cleanBoardPresetName,
  parseBoardPresets,
  validateBoardPresetData,
  type BoardPreset,
  type BoardPresetData,
} from '../lib/boardPreset';

export type SaveBoardPresetResult =
  | { ok: true; preset: BoardPreset; replaced: boolean }
  | { ok: false; reason: 'badName' | 'invalid' | 'full' };

export type RenameBoardPresetResult =
  | { ok: true; preset: BoardPreset; changed: boolean }
  | { ok: false; reason: 'badName' | 'notFound' | 'duplicate' };

export interface DeletedBoardPreset {
  preset: BoardPreset;
  index: number;
}

function clonePreset(p: BoardPreset): BoardPreset {
  return {
    id: p.id,
    name: p.name,
    layout: p.layout,
    sets: p.sets.map((s) => ({ ...s })),
    keys: p.keys.map((k) => ({ ...k })),
  };
}

function samePresetList(a: readonly BoardPreset[], b: readonly BoardPreset[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Reads `ae64.perf.boardPresets` without ever throwing or modifying storage. Returns null if storage itself throws/is absent. */
function tryRead(): BoardPreset[] | null {
  let raw: string | null;
  try {
    if (typeof localStorage === 'undefined') return null;
    raw = localStorage.getItem(BOARD_PRESETS_KEY);
  } catch {
    return null;
  }
  if (raw === null) return [];
  const res = parseBoardPresets(raw);
  return res.ok ? res.data.items : [];
}

function makeId(existing: readonly BoardPreset[]): string {
  const used = new Set(existing.map((p) => p.id));
  for (let i = 0; i < 8; i++) {
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    if (!used.has(id)) return id;
  }
  return `bp${Date.now().toString(36)}${existing.length}`;
}

export const useBoardPresetsStore = defineStore('boardPresets', () => {
  const presets = ref<BoardPreset[]>(tryRead() ?? []);
  let persisted = true;

  function currentList(): BoardPreset[] {
    if (!persisted) return presets.value;
    return tryRead() ?? presets.value;
  }

  // Other open tabs follow a change (key is null when storage was cleared); never writes from here.
  function onStorage(e: StorageEvent): void {
    if (e.key !== BOARD_PRESETS_KEY && e.key !== null) return;
    const next = currentList();
    if (!samePresetList(presets.value, next)) presets.value = next;
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    onScopeDispose(() => window.removeEventListener('storage', onStorage));
  }

  function persist(list: BoardPreset[]): void {
    try {
      if (!list.length) localStorage.removeItem(BOARD_PRESETS_KEY);
      else localStorage.setItem(BOARD_PRESETS_KEY, JSON.stringify({ v: 1, items: list }));
      persisted = true;
    } catch {
      persisted = false;
      // storage unavailable or full: keep in memory for this session only
    }
  }

  const full = computed(() => presets.value.length >= BOARD_PRESET_MAX);

  /** Finds an existing preset with the same name (case-insensitive after cleaning), or null. */
  function findByName(rawName: string): BoardPreset | null {
    const nk = boardPresetNameKey(rawName);
    if (!nk) return null;
    return presets.value.find((p) => boardPresetNameKey(p.name) === nk) ?? null;
  }

  /**
   * Saves a whole-keyboard preset under `rawName`. A matching name (case-insensitive) replaces that entry in place.
   * Re-reads storage first so another tab's edits are preserved; enforces the 12-preset cap against the re-read list.
   */
  function save(rawName: string, rawData: BoardPresetData): SaveBoardPresetResult {
    const name = cleanBoardPresetName(rawName);
    if (!name) return { ok: false, reason: 'badName' };
    const data = validateBoardPresetData(rawData);
    if (!data) return { ok: false, reason: 'invalid' };

    const current = currentList();
    const nk = boardPresetNameKey(name);
    const existingIdx = current.findIndex((p) => boardPresetNameKey(p.name) === nk);

    if (existingIdx >= 0) {
      const updated: BoardPreset = { id: current[existingIdx].id, name, ...data };
      const next = current.map((p, i) => (i === existingIdx ? updated : p));
      presets.value = next;
      persist(next);
      return { ok: true, preset: clonePreset(updated), replaced: true };
    }

    if (current.length >= BOARD_PRESET_MAX) {
      presets.value = current;
      return { ok: false, reason: 'full' };
    }

    const created: BoardPreset = { id: makeId(current), name, ...data };
    const next = [...current, created];
    presets.value = next;
    persist(next);
    return { ok: true, preset: clonePreset(created), replaced: false };
  }

  /** Renames a preset in place. Refuses empty names and collisions with another preset's name. */
  function rename(id: string, rawName: string): RenameBoardPresetResult {
    const name = cleanBoardPresetName(rawName);
    if (!name) return { ok: false, reason: 'badName' };

    const current = currentList();
    const idx = current.findIndex((p) => p.id === id);
    if (idx < 0) {
      presets.value = current;
      return { ok: false, reason: 'notFound' };
    }
    const nk = boardPresetNameKey(name);
    if (current.some((p, i) => i !== idx && boardPresetNameKey(p.name) === nk)) {
      presets.value = current;
      return { ok: false, reason: 'duplicate' };
    }
    if (current[idx].name === name) {
      presets.value = current;
      return { ok: true, preset: clonePreset(current[idx]), changed: false };
    }
    const updated: BoardPreset = { ...current[idx], name };
    const next = current.map((p, i) => (i === idx ? updated : p));
    presets.value = next;
    persist(next);
    return { ok: true, preset: clonePreset(updated), changed: true };
  }

  /** Removes a preset by id, returning the deleted preset and its former index (for the undo toast), or null. */
  function remove(id: string): DeletedBoardPreset | null {
    const current = currentList();
    const index = current.findIndex((p) => p.id === id);
    if (index < 0) {
      presets.value = current;
      return null;
    }
    const deleted = clonePreset(current[index]);
    const next = current.filter((_, i) => i !== index);
    presets.value = next;
    persist(next);
    return { preset: deleted, index };
  }

  /** Restores previously deleted presets at their original indexes (newest delete restored first). */
  function restore(entries: readonly DeletedBoardPreset[]): boolean {
    if (!entries.length) return false;
    const current = currentList();
    if (current.length + entries.length > BOARD_PRESET_MAX) {
      presets.value = current;
      return false;
    }
    const next = [...current];
    const usedIds = new Set(next.map((p) => p.id));
    const usedNames = new Set(next.map((p) => boardPresetNameKey(p.name)));

    for (const { preset, index } of [...entries].reverse()) {
      const name = cleanBoardPresetName(preset.name);
      const data = validateBoardPresetData(preset);
      if (!name || !data) return false;
      const nk = boardPresetNameKey(name);
      if (usedIds.has(preset.id) || usedNames.has(nk)) return false;
      usedIds.add(preset.id);
      usedNames.add(nk);
      const pos = Math.max(0, Math.min(index, next.length));
      next.splice(pos, 0, { id: preset.id, name, ...data });
    }

    presets.value = next;
    persist(next);
    return true;
  }

  return { presets, full, findByName, save, rename, remove, restore };
});
