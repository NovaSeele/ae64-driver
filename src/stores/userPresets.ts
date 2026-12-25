// Hành trình presets saved by the user. They live in this browser's localStorage only: saving or deleting one never
// touches the keyboard. What is read back is untrusted (a hand edit or an old build can leave anything there), so every
// entry is validated and clamped on load; applying one still goes through performance.apply, which clamps again to each
// key's own range and the connected model's precision.
import { defineStore } from 'pinia';
import { onScopeDispose, ref } from 'vue';
import { LIMITS } from './performance';

export interface UserPreset {
  id: string;
  name: string;
  /** 0 Standard, 1 Rapid Trigger. */
  mode: 0 | 1;
  /** Rapid Trigger only: true = continuous (firmware mode 1), false = mode 2. */
  continuous: boolean;
  /** mm: one actuation point for Standard and Rapid Trigger. */
  actuation: number;
  rtPress: number;
  rtRelease: number;
  deadTop: number;
  deadBottom: number;
}

export const USER_PRESET_MAX = 6;
export const USER_PRESET_NAME_MAX = 24;
/** Ceiling for a stored actuation (mm). The real limit is each key's own travel range, applied when the preset is used. */
const ACTUATION_CEIL = 10;
const STORAGE_KEY = 'ae64.perf.userPresets';

const num = (v: unknown, lo: number, hi: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v)) * 1000) / 1000 : null;

/** A stored entry made safe, or null when its shape or types are wrong (numbers are clamped, not rejected). */
export function sanitizePreset(raw: unknown): UserPreset | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id || r.id.length > 40) return null;
  if (typeof r.name !== 'string') return null;
  const name = r.name.trim();
  if (!name || name.length > USER_PRESET_NAME_MAX) return null;
  if (r.mode !== 0 && r.mode !== 1) return null;
  if (typeof r.continuous !== 'boolean') return null;
  const actuation = num(r.actuation, LIMITS.minMm, ACTUATION_CEIL);
  const rtPress = num(r.rtPress, LIMITS.minMm, LIMITS.rtMax);
  const rtRelease = num(r.rtRelease, LIMITS.minMm, LIMITS.rtMax);
  const deadTop = num(r.deadTop, 0, LIMITS.deadMax);
  const deadBottom = num(r.deadBottom, 0, LIMITS.deadMax);
  if (actuation === null || rtPress === null || rtRelease === null || deadTop === null || deadBottom === null) return null;
  return { id: r.id, name, mode: r.mode, continuous: r.continuous, actuation, rtPress, rtRelease, deadTop, deadBottom };
}

const PRESET_FIELDS = ['id', 'name', 'mode', 'continuous', 'actuation', 'rtPress', 'rtRelease', 'deadTop', 'deadBottom'] as const;

/**
 * A stored value the settings import may write (DESIGN H §3.5): a JSON array of at most USER_PRESET_MAX presets, each one
 * exactly what `sanitizePreset` keeps (the same 9 fields, nothing clamped, trimmed or added) and no id twice. Stricter
 * than read(), which silently fixes or drops entries: an import refuses the whole file instead.
 */
export function presetsValid(raw: string): boolean {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return false; }
  if (!Array.isArray(v) || v.length > USER_PRESET_MAX) return false;
  const ids = new Set<string>();
  for (const e of v) {
    const p = sanitizePreset(e);
    if (!p || ids.has(p.id)) return false;
    const r = e as Record<string, unknown>;
    if (Object.keys(r).length !== PRESET_FIELDS.length) return false;
    if (PRESET_FIELDS.some((f) => !Object.prototype.hasOwnProperty.call(r, f) || r[f] !== p[f])) return false;
    ids.add(p.id);
  }
  return true;
}

function tryRead(): UserPreset[] | null {
  let raw: string | null;
  try {
    if (typeof localStorage === 'undefined') return null;
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: UserPreset[] = [];
  for (const item of parsed) {
    const p = sanitizePreset(item);
    if (p && !out.some((o) => o.id === p.id)) out.push(p);
  }
  return out.slice(0, USER_PRESET_MAX);
}

function samePresetList(a: readonly UserPreset[], b: readonly UserPreset[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (PRESET_FIELDS.some((f) => x[f] !== y[f])) return false;
  }
  return true;
}

export const useUserPresetsStore = defineStore('userPresets', () => {
  const presets = ref<UserPreset[]>(tryRead() ?? []);
  let persisted = true;

  function currentList(): UserPreset[] {
    if (!persisted) return presets.value;
    return tryRead() ?? presets.value;
  }

  // Other open tabs follow a change (key is null when storage was cleared); never write from here.
  function onStorage(e: StorageEvent): void {
    if (e.key !== STORAGE_KEY && e.key !== null) return;
    const next = currentList();
    if (!samePresetList(presets.value, next)) presets.value = next;
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    onScopeDispose(() => window.removeEventListener('storage', onStorage));
  }

  function persist(list: UserPreset[]): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      persisted = true;
    } catch {
      persisted = false;
      // storage unavailable or full: the presets stay for this session only
    }
  }

  /** Saves the values under a name. Re-reads storage first so another tab's presets are kept; enforces the 6-preset limit against the re-read list. */
  function add(name: string, values: Omit<UserPreset, 'id' | 'name'>): UserPreset | null {
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const p = sanitizePreset({ ...values, id, name });
    if (!p) return null;
    const current = currentList();
    if (current.length >= USER_PRESET_MAX) {
      presets.value = current;
      return null;
    }
    const next = [...current, p];
    presets.value = next;
    persist(next);
    return p;
  }

  function remove(id: string): void {
    const current = currentList();
    const next = current.filter((p) => p.id !== id);
    presets.value = next;
    if (next.length !== current.length) persist(next);
  }

  return { presets, add, remove };
});
