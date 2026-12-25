// Pure "What's new" release notes and version-comparison logic (QOL §9).
// Keeps the last three releases; build suffixes (+timestamp) are ignored when comparing major.minor.patch.
import type { MessageKey } from '../i18n/vi';

export const SEEN_VERSION_KEY = 'ae64.seenVersion';
const LAST_DEVICE_KEY = 'ae64.lastDevice';

export interface WhatsNewEntry {
  readonly version: string;
  readonly items: readonly MessageKey[];
}

/** Newest first, 0 to 4 short lines each. An entry with `items: []` shows neither toast nor help section. */
export const WHATS_NEW: readonly WhatsNewEntry[] = [
  {
    version: '0.9.0',
    items: ['news.v090.1', 'news.v090.2', 'news.v090.3', 'news.v090.4'],
  },
  {
    version: '0.8.2',
    items: [],
  },
];

const CORE_VER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

/** Parses major.minor.patch as numbers, ignoring any prerelease/build suffix; null when not a valid version. */
export function parseCoreVersion(raw: string | null | undefined): readonly [number, number, number] | null {
  if (typeof raw !== 'string') return null;
  const m = CORE_VER_RE.exec(raw);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Canonical "major.minor.patch" without build suffix, or null when unreadable. */
export function coreVersion(raw: string | null | undefined): string | null {
  const p = parseCoreVersion(raw);
  return p ? `${p[0]}.${p[1]}.${p[2]}` : null;
}

/** Numeric comparison of major.minor.patch (> 0 when a > b, < 0 when a < b, 0 when equal). */
export function compareCoreVersions(a: string, b: string): number {
  const pa = parseCoreVersion(a);
  const pb = parseCoreVersion(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** True when `entries` has an entry matching the running version's major.minor.patch. */
export function hasEntryForVersion(version: string, entries: readonly WhatsNewEntry[] = WHATS_NEW): boolean {
  const target = coreVersion(version);
  if (!target) return false;
  return entries.some((e) => coreVersion(e.version) === target);
}

/**
 * The entry shown in the Help dialog's "What's new" section: the newest entry up to `runningVersion`,
 * or null when there is none or that newest entry has `items: []`.
 */
export function entryForHelp(
  runningVersion: string,
  entries: readonly WhatsNewEntry[] = WHATS_NEW,
): WhatsNewEntry | null {
  if (!parseCoreVersion(runningVersion)) return null;
  let newest: WhatsNewEntry | null = null;
  for (const e of entries) {
    if (!parseCoreVersion(e.version)) continue;
    if (compareCoreVersions(e.version, runningVersion) > 0) continue;
    if (!newest || compareCoreVersions(e.version, newest.version) > 0) newest = e;
  }
  return newest && newest.items.length > 0 ? newest : null;
}

export type WhatsNewDecision =
  | { kind: 'none' }
  | { kind: 'store'; version: string }
  | { kind: 'toast'; version: string; entry: WhatsNewEntry };

/**
 * Pure startup decision (QOL §9):
 * - Unreadable running version → none.
 * - Unreadable `storedSeen` counts as none.
 * - No seen version and no `ae64.lastDevice` → new user: store running version, say nothing.
 * - Stored version newer than or equal to running version → say nothing, store nothing.
 * - Otherwise, if the newest entry up to running has items and is newer than `storedSeen` (or none stored) → toast
 *   (and store running version only when the toast actually shows); else store running version quietly.
 */
export function decideWhatsNew(
  runningVersion: string,
  storedSeen: string | null | undefined,
  hasLastDevice: boolean,
  entries: readonly WhatsNewEntry[] = WHATS_NEW,
): WhatsNewDecision {
  const running = coreVersion(runningVersion);
  if (!running) return { kind: 'none' };

  const seen = coreVersion(storedSeen);
  if (seen === null && !hasLastDevice) {
    return { kind: 'store', version: running };
  }
  if (seen !== null && compareCoreVersions(seen, running) >= 0) {
    return { kind: 'none' };
  }

  const entry = entryForHelp(running, entries);
  if (entry && (seen === null || compareCoreVersions(entry.version, seen) > 0)) {
    return { kind: 'toast', version: running, entry };
  }
  return { kind: 'store', version: running };
}

export function writeSeenVersion(version: string): void {
  const core = coreVersion(version);
  if (!core) return;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SEEN_VERSION_KEY, core);
  } catch {
    // storage unavailable
  }
}

export interface PendingWhatsNew {
  version: string;
  entry: WhatsNewEntry;
}

/**
 * Reads `ae64.seenVersion` and `ae64.lastDevice` once at startup (must run before auto-reconnect can write
 * `ae64.lastDevice`). Immediately stores the version for new users / silent releases; returns a pending toast
 * descriptor when the toast should appear once idle (caller writes `seenVersion` when showing the toast).
 */
export function startWhatsNew(
  runningVersion: string,
  entries: readonly WhatsNewEntry[] = WHATS_NEW,
): PendingWhatsNew | null {
  let seen: string | null;
  let hasLastDevice: boolean;
  try {
    if (typeof localStorage === 'undefined') return null;
    seen = localStorage.getItem(SEEN_VERSION_KEY);
    hasLastDevice = localStorage.getItem(LAST_DEVICE_KEY) !== null;
  } catch {
    return null;
  }

  const decision = decideWhatsNew(runningVersion, seen, hasLastDevice, entries);
  if (decision.kind === 'store') {
    writeSeenVersion(decision.version);
    return null;
  }
  if (decision.kind === 'toast') {
    return { version: decision.version, entry: decision.entry };
  }
  return null;
}
