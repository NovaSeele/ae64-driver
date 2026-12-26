// App settings kept in this browser (localStorage), and their export / import / reset (DESIGN H §3.5, §3.6).
// Nothing here sends a command to the keyboard. Import and reset reload the page, so they first wait for every write to the
// keyboard to finish (applyAndReload).
import { computed } from 'vue';
import { isThemeChoice } from '../theme';
import { ACCENT_VARS_KEY, isAccentHex } from '../accentCache';
import { liftOldWallVeil, WALLPAPER_KEY, WALLPAPER_REV_KEY, wallpaperPrefsValid } from './wallpaperPrefs';
import { isLocale } from '../i18n/locale';
import { presetsValid } from '../stores/userPresets';
import { BOARD_PRESETS_KEY, boardPresetsValid } from '../lib/boardPreset';
import { asPerfTab } from '../router';
import { FX_VIEW_KEY, isFxView } from '../components/lighting/fxView';
import { recentValid } from '../components/ui/recentColors';
import { isDemoSeed } from '../protocol/mock';
import { APPCFG_DONE_KEY, setAppcfgDone } from './appcfgDone';
import { MOVED_KEY } from '../move/dataMove';
import { MOVE_DONE_KEY } from '../move/moveDone';
import { useSyncStore } from '../stores/sync';
import { LABS_FIRMWARE_KEY } from '../stores/firmware';
import { keyboardBusyKind } from '../update/busy';
import { BEST_KEY, PREFS_KEY, RESULTS_KEY, bestValid, prefsValid, resultsValid } from '../typing/store';
import {
  CUSTOM_SWITCHES_KEY, GENERIC_SWITCH_KEY, SWITCH_ASSIGN_KEY, SWITCH_CAPS_KEY, SWITCH_RECAL_KEY,
  assignValid, customValid, genericValid, isSwitchCaps,
} from './customSwitch';
import { AXIS_BACKUP_KEY } from './axisBackup';
import { MACRO_NAMES_KEY, macroNamesValid } from './macroNames';
import { OWN_GROUPS_KEY, ownGroupsValid } from './ownGroups';
import { SEEN_VERSION_KEY } from './whatsNew';
import { KEPT_COPY_KEY } from '../lib/keptCopyKey';
import { t } from '../i18n/vi';

/** The "Stored on this computer" list, in this order. A new key joins a group (or J adds one). */
export const APP_SETTING_GROUPS = ['theme', 'accent', 'wallpaper', 'locale', 'presets', 'tabs', 'toggles', 'colors', 'sidebar', 'demo', 'typing', 'switches'] as const;
export type AppSettingGroup = (typeof APP_SETTING_GROUPS)[number];

export interface AppSetting {
  key: string;
  group: AppSettingGroup;
  /** The same rule as the place that reads the key (stricter only where the reader silently fixes a value). */
  valid: (raw: string) => boolean;
  /** false: never written to an export file, and ignored (dropped, not refused) in an imported one; a reset removes it. */
  export?: false;
}

/** A remembered on/off switch: the readers take '1' as on and '0' as off. */
export const isFlag01 = (raw: string): boolean => raw === '0' || raw === '1';

export const APP_SETTINGS: readonly AppSetting[] = [
  { key: 'ae64.theme', group: 'theme', valid: isThemeChoice },
  { key: 'ae64.accent', group: 'accent', valid: isAccentHex },
  { key: WALLPAPER_KEY, group: 'wallpaper', valid: wallpaperPrefsValid },
  { key: 'ae64.locale', group: 'locale', valid: isLocale },
  { key: 'ae64.perf.userPresets', group: 'presets', valid: presetsValid },
  { key: BOARD_PRESETS_KEY, group: 'presets', valid: boardPresetsValid },
  { key: MACRO_NAMES_KEY, group: 'presets', valid: macroNamesValid },
  { key: OWN_GROUPS_KEY, group: 'presets', valid: ownGroupsValid },
  { key: 'ae64.perfTab', group: 'tabs', valid: (r) => asPerfTab(r) !== null },
  // how the Lighting page draws its effect buttons (FXP §3): display only
  { key: FX_VIEW_KEY, group: 'tabs', valid: isFxView },
  { key: 'ae64.perf.depthShading', group: 'toggles', valid: isFlag01 },
  { key: 'ae64.perf.fineStep', group: 'toggles', valid: isFlag01 },
  { key: 'ae64.live.keyLock', group: 'toggles', valid: isFlag01 },
  { key: 'ae64.live.colorByResult', group: 'toggles', valid: isFlag01 },
  { key: 'ae64.calibration.showAdc', group: 'toggles', valid: isFlag01 },
  // Switch tab keycap view ('photo' | 'travel', DESIGN CSW §9.5): display only.
  { key: SWITCH_CAPS_KEY, group: 'toggles', valid: isSwitchCaps },
  // The Firmware page switch (DESIGN FW §3.8): turning it on is a choice made on this computer, never carried by a file.
  { key: LABS_FIRMWARE_KEY, group: 'toggles', valid: isFlag01, export: false },
  { key: 'ae64.recentColors', group: 'colors', valid: recentValid },
  { key: 'ae64.sidebarCollapsed', group: 'sidebar', valid: isFlag01 },
  { key: 'ae64.demoModel', group: 'demo', valid: isDemoSeed },
  // The typing test (DESIGN TT §7): its options go with the other preferences; its results and bests stay on this device
  // (never in a file), and a reset removes them.
  { key: PREFS_KEY, group: 'typing', valid: prefsValid },
  { key: RESULTS_KEY, group: 'typing', valid: resultsValid, export: false },
  { key: BEST_KEY, group: 'typing', valid: bestValid, export: false },
  // Custom switches (DESIGN CSW §13): user switches, generic declaration and per-board assignments move with the backup;
  // the recalibration list stays on this device (NOT_EXPORTED, kept on reset).
  { key: CUSTOM_SWITCHES_KEY, group: 'switches', valid: customValid },
  { key: GENERIC_SWITCH_KEY, group: 'switches', valid: genericValid },
  { key: SWITCH_ASSIGN_KEY, group: 'switches', valid: assignValid },
];
/**
 * localStorage, never exported, imported or reset: which keyboard this browser connected last (auto-reconnect), the keyboard
 * this app put into calibration with no stop answered yet (W-12: the next connection stops it; a reset must not forget it),
 * the swapped-switch recalibration list (DESIGN CSW §13: kept on reset, never exported), the pre-update switch backup
 * (OFU v1.10 addendum §1: describes one physical keyboard at one moment, never leaves this browser), the one-time data-move
 * flag (EVD C.3: kept on reset so a reset never brings old-address settings back), the last-seen release version
 * (QOL §9: kept on reset so a reset does not replay "What's new"), and the pre-write board backup copy
 * (QOL-2 §2.4: kept on reset so a reset never discards the safety net).
 */
export const NOT_EXPORTED = ['ae64.lastDevice', 'ae64.calibrating', SWITCH_RECAL_KEY, AXIS_BACKUP_KEY, MOVED_KEY, SEEN_VERSION_KEY, KEPT_COPY_KEY] as const;
/**
 * localStorage caches derived from a key of the table (DESIGN J §3.8): never exported (not in APP_SETTINGS), refused in an
 * imported file (an unknown key), removed by an import (with the keys it writes) and by a reset.
 */
export const DERIVED_KEYS = [ACCENT_VARS_KEY] as const;
/**
 * One-time localStorage migration markers: never exported (not in APP_SETTINGS), refused in an imported file (an unknown
 * key), kept on import (so importing other settings does not re-run the migration), and removed by a reset.
 */
export const MIGRATION_KEYS = [WALLPAPER_REV_KEY] as const;
/** sessionStorage keys. */
export const SESSION_KEYS = [APPCFG_DONE_KEY, MOVE_DONE_KEY] as const;

const BY_KEY = new Map(APP_SETTINGS.map((s) => [s.key, s]));
export const PRESETS_KEY = 'ae64.perf.userPresets';
export const MAX_IMPORT_BYTES = 1_048_576;
export const APP_ID = 'ae64-control';

export interface AppSettingsFile {
  app: typeof APP_ID;
  version: string;
  savedAt: string;
  data: Record<string, string>;
}

function getItem(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

/** The settings of the table that are stored now with a value the app reads as itself. */
export function storedSettings(): Record<string, string> {
  const data: Record<string, string> = {};
  for (const s of APP_SETTINGS) {
    if (s.export === false) continue;
    const v = getItem(s.key);
    if (v !== null && s.valid(v)) data[s.key] = v;
  }
  return data;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export function exportFileName(now: Date): string {
  return `everdriver-settings-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}.json`;
}

/** The export file: JSON (indent 2), its name and how many settings it holds. */
export function buildExport(now = new Date()): { json: string; file: string; n: number } {
  const data = storedSettings();
  const body: AppSettingsFile = {
    app: APP_ID,
    version: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0',
    savedAt: now.toISOString(),
    data,
  };
  return { json: JSON.stringify(body, null, 2), file: exportFileName(now), n: Object.keys(data).length };
}

export type ImportError = 'errSize' | 'errJson' | 'errApp' | 'errKeys' | 'errValue' | 'errEmpty';
export type ParsedImport =
  | { ok: true; data: Record<string, string>; savedAt: string; version: string }
  | { ok: false; error: ImportError; keys?: string };

/** The longest key shown whole in an error; a longer one is cut to 39 characters + "…" (the longest real key has 23). */
export const KEY_SHOWN_MAX = 40;
const shortKey = (k: string): string => {
  const ch = [...k];
  return ch.length > KEY_SHOWN_MAX ? `${ch.slice(0, KEY_SHOWN_MAX - 1).join('')}…` : k;
};

/** At most 3 keys, each at most KEY_SHOWN_MAX characters, then "…". */
function keyList(keys: string[]): string {
  return keys.slice(0, 3).map(shortKey).join(', ') + (keys.length > 3 ? '…' : '');
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The last version whose slider stored the veil its image needed (up to 97 %) instead of the one the user chose. */
const FORCED_VEIL_UNTIL = [0, 8, 2] as const;
/** True for a file of that version or older; the build stamp is ignored, a missing or unreadable version counts as old. */
function hasForcedVeil(version: unknown): boolean {
  const m = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)(?![\d.])/.exec(version) : null;
  if (!m) return true;
  for (let i = 0; i < 3; i++) {
    const d = Number(m[i + 1]) - FORCED_VEIL_UNTIL[i];
    if (d !== 0) return d < 0;
  }
  return true;
}

/** Checks a chosen file, in this order (§3.5). One unknown key or one wrong value refuses the whole file. */
export function parseImport(text: string, size: number): ParsedImport {
  if (size > MAX_IMPORT_BYTES) return { ok: false, error: 'errSize' };
  let file: unknown;
  try { file = JSON.parse(text); } catch { return { ok: false, error: 'errJson' }; }
  if (!isPlainObject(file) || file.app !== APP_ID || !isPlainObject(file.data)) return { ok: false, error: 'errApp' };
  const unknown = Object.keys(file.data).filter((k) => !BY_KEY.has(k));
  if (unknown.length) return { ok: false, error: 'errKeys', keys: keyList(unknown) };
  // A key that is never exported (the Firmware switch) is ignored: the file cannot turn it on or off.
  const data = Object.fromEntries(Object.entries(file.data).filter(([k]) => BY_KEY.get(k)!.export !== false));
  const keys = Object.keys(data);
  const bad = keys.filter((k) => { const v = data[k]; return typeof v !== 'string' || !BY_KEY.get(k)!.valid(v); });
  if (bad.length) return { ok: false, error: 'errValue', keys: keyList(bad) };
  if (!keys.length) return { ok: false, error: 'errEmpty' };
  // Lowered here, so what the dialog shows and what is written are the same value.
  const wall = data[WALLPAPER_KEY];
  if (typeof wall === 'string' && hasForcedVeil(file.version)) data[WALLPAPER_KEY] = liftOldWallVeil(wall)?.json ?? wall;
  return {
    ok: true,
    data: data as Record<string, string>,
    savedAt: typeof file.savedAt === 'string' ? file.savedAt : '',
    version: typeof file.version === 'string' ? file.version : '',
  };
}

/** What a reset removes: every `ae64.` key of localStorage (old builds' keys too) except NOT_EXPORTED. */
export function resetKeys(): string[] {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k !== null && k.startsWith('ae64.') && !(NOT_EXPORTED as readonly string[]).includes(k)) out.push(k);
  }
  return out;
}

/** The groups of the table that have a key in `keys`, in list order. */
export function groupsOf(keys: Iterable<string>): AppSettingGroup[] {
  const set = new Set([...keys].map((k) => BY_KEY.get(k)?.group).filter((g): g is AppSettingGroup => !!g));
  return APP_SETTING_GROUPS.filter((g) => set.has(g));
}

/** How many presets a stored or imported presets value holds (0 when unreadable). */
export function presetCount(raw: string | null | undefined): number {
  if (!raw) return 0;
  try { const v: unknown = JSON.parse(raw); return Array.isArray(v) ? v.length : 0; } catch { return 0; }
}

/** The page reload, replaceable in tests. */
export const pageReload = { reload: (): void => window.location.reload() };

export function useAppSettings() {
  const sync = useSyncStore();

  /**
   * Why the page must not reload now, or null; delegates to the shared `keyboardBusyKind()` check (DESIGN DUP §5)
   * so appSettings.ts and the update store enforce the exact same busy conditions.
   */
  function busyNow(): string | null {
    const kind = keyboardBusyKind();
    if (kind === 'firmware') return t('update.busyFirmware');
    if (kind === 'calibration') return t('appcfg.busyCal');
    if (kind === 'write') return t('appcfg.busyWrite');
    return null;
  }
  /** For the buttons and the `dl__lock` line only; applyAndReload calls busyNow(). */
  const busyReason = computed(busyNow);

  /**
   * Import (write the file's keys) or reset (remove resetKeys()), then reload. Nothing is written and nothing reloads
   * when the keyboard is busy before or after flush(), when flush() refuses, or when the browser refuses a write (the
   * keys already written get their old values back).
   */
  async function applyAndReload(kind: 'import' | 'reset', data?: Record<string, string>): Promise<void> {
    const before = busyNow();
    if (before) throw new Error(before);
    try {
      await sync.flush();
    } catch (e) {
      throw new Error(t('appcfg.errPending', { msg: e instanceof Error ? e.message : String(e) }));
    }
    // Reset also removes the wallpaper image (IndexedDB), and waits until the delete is committed: a reload in the middle
    // would abort it and the image would outlive the reset. If it fails nothing is reset (DESIGN J §3.8). Import keeps it.
    if (kind === 'reset') {
      // Checked again before the delete: the image must not go while the keyboard became busy during flush().
      const mid = busyNow();
      if (mid) throw new Error(mid);
      try {
        const { getWallpaperStore } = await import('./wallpaperStore');
        await getWallpaperStore().remove();
      } catch {
        throw new Error(t('appcfg.errWallpaper'));
      }
    }
    // An exclusive write may have started while flush() (or the wallpaper delete) waited.
    const after = busyNow();
    if (after) throw new Error(after);
    writeKeys(kind === 'import' ? data ?? {} : null);
    setAppcfgDone(kind);
    pageReload.reload();
  }

  return { busyNow, busyReason, applyAndReload };
}

/**
 * Removes the derived caches and writes `data` (or removes resetKeys() when null), key by key; on a refused write every key
 * touched gets its old value, the caches too (a cache removed but a write refused would leave the old colour without its
 * early copy). The caches go first: they are never written from a file, so removing them cannot fail on quota.
 */
function writeKeys(data: Record<string, string> | null): void {
  const old = new Map<string, string | null>();
  try {
    if (data) {
      for (const k of DERIVED_KEYS) {
        old.set(k, localStorage.getItem(k));
        localStorage.removeItem(k);
      }
    }
    const keys = data ? Object.keys(data) : resetKeys();
    for (const k of keys) {
      if (!old.has(k)) old.set(k, localStorage.getItem(k));
      if (data) localStorage.setItem(k, data[k]);
      else localStorage.removeItem(k);
    }
  } catch {
    for (const [k, v] of old) {
      try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* nothing more to do */ }
    }
    throw new Error(t('appcfg.errWrite'));
  }
}
