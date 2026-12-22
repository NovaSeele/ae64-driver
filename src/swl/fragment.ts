// MUST be the very first import of src/main.ts (zero imports of its own so nothing reads location before it).
// Strips `#swl=...` out of the URL at once, replaces it with `#/performance?tab=switch`, keeps the raw text
// in memory and sessionStorage (survives a first-visit data-move reload, expires after 10 minutes), and listens
// for in-tab hashchange/popstate transitions to `#swl=` before vue-router acts on them.

export const SWL_FRAGMENT_PREFIX = '#swl=';
export const SWL_TARGET_HASH = '#/performance?tab=switch';
export const SWL_PENDING_KEY = 'ae64:switch-list-pending';
export const SWL_PENDING_TTL_MS = 10 * 60 * 1000;
export const SWL_MAX_FRAGMENT_BYTES = 64 * 1024;
/** Decoded payload is capped at 64 KB; percent-encoding expands each UTF-8 byte up to 3 bytes. */
const SWL_MAX_ENCODED_FRAGMENT_BYTES = SWL_MAX_FRAGMENT_BYTES * 3;

let pendingRaw: string | null = null;
let pendingAt = 0;
const listeners = new Set<() => void>();
const encoder = new TextEncoder();

function utf8Bytes(s: string): number {
  return encoder.encode(s).byteLength;
}

function saveSession(raw: string): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(SWL_PENDING_KEY, JSON.stringify({ at: Date.now(), raw }));
    }
  } catch {
    // Storage blocked; in-memory pendingRaw still works for this load.
  }
}

function clearSession(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(SWL_PENDING_KEY);
    }
  } catch {
    // ignore
  }
}

function takeSession(): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const stored = sessionStorage.getItem(SWL_PENDING_KEY);
    if (stored === null) return null;
    sessionStorage.removeItem(SWL_PENDING_KEY);
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as { at?: unknown; raw?: unknown };
    if (typeof rec.at !== 'number' || !Number.isFinite(rec.at) || typeof rec.raw !== 'string') return null;
    const age = Date.now() - rec.at;
    if (age < 0 || age > SWL_PENDING_TTL_MS) return null;
    return rec.raw;
  } catch {
    clearSession();
    return null;
  }
}

function captureFromLocation(): boolean {
  if (typeof window === 'undefined' || typeof location === 'undefined') return false;
  const hash = location.hash;
  if (!hash.startsWith(SWL_FRAGMENT_PREFIX)) return false;

  const encoded = hash.slice(SWL_FRAGMENT_PREFIX.length);
  try {
    history.replaceState(history.state, '', SWL_TARGET_HASH);
  } catch {
    // ignore replaceState failure in restricted contexts
  }

  let raw = '';
  if (encoded.length > 0 && utf8Bytes(encoded) <= SWL_MAX_ENCODED_FRAGMENT_BYTES) {
    try {
      const decoded = decodeURIComponent(encoded);
      if (utf8Bytes(decoded) <= SWL_MAX_FRAGMENT_BYTES) {
        raw = decoded;
      }
    } catch {
      // Broken percent-encoding -> empty raw (parseReturned('') -> { kind: 'unreadable' }).
      raw = '';
    }
  }

  const now = Date.now();
  pendingRaw = raw;
  pendingAt = now;
  saveSession(raw);
  return true;
}

function onHashNavigation(): void {
  if (!captureFromLocation()) return;
  for (const cb of [...listeners]) {
    try {
      cb();
    } catch {
      // Isolate listener errors.
    }
  }
}

// Run immediately at import time (before vue-router and dataMove) and listen in capture phase
// so in-tab bookmark clicks are stripped before vue-router sees `#swl=`.
const HANDLER_SLOT = Symbol.for('swl.fragment.handler');

captureFromLocation();
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const g = globalThis as Record<symbol, (() => void) | undefined>;
  const prev = g[HANDLER_SLOT];
  if (prev) {
    window.removeEventListener('popstate', prev, true);
    window.removeEventListener('hashchange', prev, true);
  }
  g[HANDLER_SLOT] = onHashNavigation;
  window.addEventListener('popstate', onHashNavigation, true);
  window.addEventListener('hashchange', onHashNavigation, true);
}

/** Hands out the pending raw switch-list payload once (returns null when none arrived or expired). */
export function takePendingList(): string | null {
  if (pendingRaw !== null) {
    const out = pendingRaw;
    const age = Date.now() - pendingAt;
    pendingRaw = null;
    pendingAt = 0;
    clearSession();
    if (age < 0 || age > SWL_PENDING_TTL_MS) return null;
    return out;
  }
  return takeSession();
}

/** Subscribes to new `#swl=` arrivals while the tab stays open; returns an unsubscribe function. */
export function onPendingList(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
