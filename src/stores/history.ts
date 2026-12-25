// Session undo/redo. Entries mutate page-store state and enqueue the same sync jobs as the original edit.
import { defineStore } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';
import { useDeviceStore } from './device';
import { useCalibrationStore } from './calibration';
import { useMkbwStore } from './mkbw';
import { useToast } from '../components/ui/toast';
import { t as tr } from '../i18n/vi';
import { formatLabel } from '../lib/readErrorText';
import type { StoredMessage } from '../lib/readErrorText';

export interface HistoryEntry {
  label?: string;
  /** Translatable label descriptor; preferred over plain `label` when rendering (DESIGN v6.49b). */
  labelMsg?: StoredMessage;
  undo: () => void;
  redo: () => void;
  /** Consecutive pushes with the same key within COALESCE_MS merge into one entry (slider drags, typing). */
  coalesce?: string;
  /**
   * Merging into the gesture's entry (`older`, same `coalesce`): the merged entry. Without it the older undo is kept and the
   * newer redo taken, which is right only when every step of the gesture changes the same state (U-02: a step may change
   * other keys than the step before; their values from before the gesture must be in the undo too).
   */
  absorb?: (older: HistoryEntry) => HistoryEntry;
  /** Whose state the entry changes (e.g. 'gamepad'): `dropOwned` removes that owner's entries only (U-16). */
  owner?: string;
}

const MAX_ENTRIES = 200;
const COALESCE_MS = 800;

interface Stored extends HistoryEntry { at: number; id: number }

export const useHistoryStore = defineStore('history', () => {
  let nextId = 1;
  const undoStack = shallowRef<Stored[]>([]);
  const redoStack = shallowRef<Stored[]>([]);
  /**
   * > 0 while a page holds an unsaved draft (macro editor, advanced-key editor): Ctrl+Z would otherwise
   * write an older saved change to the keyboard instead of undoing the draft edit.
   */
  const suspensions = ref(0);
  const suspended = computed(() => suspensions.value > 0);
  /** True on a generic keyboard during a board stop or a session stop (DESIGN MKB §14.11, §14.14 F15). */
  function genericStopped(): boolean {
    const dev = useDeviceStore();
    if (dev.support !== 'generic') return false;
    const mkbw = useMkbwStore();
    return mkbw.boardStop !== null || mkbw.sessionStop !== null;
  }
  const canUndo = computed(() => !suspended.value && !genericStopped() && undoStack.value.length > 0);
  const canRedo = computed(() => !suspended.value && !genericStopped() && redoStack.value.length > 0);
  const undoLabel = computed(() => {
    const e = undoStack.value.at(-1);
    return e ? formatLabel(e) : null;
  });
  /** Identity of the top entry (kept through coalescing, undo and redo): lets a toast undo only the entry it named. */
  const undoId = computed(() => undoStack.value.at(-1)?.id ?? null);
  const redoLabel = computed(() => {
    const e = redoStack.value.at(-1);
    return e ? formatLabel(e) : null;
  });

  function push(entry: HistoryEntry): void {
    const now = Date.now();
    const top = undoStack.value.at(-1);
    redoStack.value = [];
    if (entry.coalesce && top?.coalesce === entry.coalesce && now - top.at < COALESCE_MS) {
      // Keep the oldest undo (state before the gesture), take the newest redo; or the entry's own merge (first value wins).
      const merged = entry.absorb ? entry.absorb(top) : { ...top, redo: entry.redo };
      const owner = merged.owner ?? entry.owner ?? top.owner;
      undoStack.value = [...undoStack.value.slice(0, -1), { ...merged, ...(owner !== undefined ? { owner } : {}), coalesce: top.coalesce, at: now, id: top.id }];
      return;
    }
    undoStack.value = [...undoStack.value, { ...entry, at: now, id: nextId++ }].slice(-MAX_ENTRIES);
  }

  /** No undo/redo while calibrating or during a generic write stop (DESIGN MKB §14.14 F15). */
  function locked(): boolean {
    return suspended.value || useDeviceStore().calibrationLocked() || useCalibrationStore().phase !== 'idle' || genericStopped();
  }

  /** Turn undo/redo off until the returned release is called (idempotent). */
  function suspend(): () => void {
    suspensions.value++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      suspensions.value--;
    };
  }

  // Track dropOwned / clear called synchronously inside e.undo()/e.redo() so an already-dropped entry is not pushed onto the other stack.
  let activeOwnersDropped: Set<string> | null = null;
  let activeCleared = false;

  function runStep(e: Stored, fn: () => void, pushOther: (next: Stored) => void): void {
    const prevDropped = activeOwnersDropped;
    const prevCleared = activeCleared;
    const droppedHere = new Set<string>();
    activeOwnersDropped = droppedHere;
    activeCleared = false;
    let keep = true;
    try {
      fn();
      keep = !activeCleared && !(e.owner !== undefined && droppedHere.has(e.owner));
    } finally {
      if (prevDropped) for (const o of droppedHere) prevDropped.add(o);
      activeCleared = prevCleared || activeCleared;
      activeOwnersDropped = prevDropped;
    }
    if (keep) pushOther({ ...e, coalesce: undefined });
  }

  function undo(): void {
    if (locked()) {
      if (!suspended.value && genericStopped()) useToast().show(tr('mkbw.history.locked'), 'warn');
      return;
    }
    const e = undoStack.value.at(-1);
    if (!e) return;
    undoStack.value = undoStack.value.slice(0, -1);
    runStep(e, () => e.undo(), (next) => { redoStack.value = [...redoStack.value, next]; });
  }

  function redo(): void {
    if (locked()) {
      if (!suspended.value && genericStopped()) useToast().show(tr('mkbw.history.locked'), 'warn');
      return;
    }
    const e = redoStack.value.at(-1);
    if (!e) return;
    redoStack.value = redoStack.value.slice(0, -1);
    runStep(e, () => e.redo(), (next) => { undoStack.value = [...undoStack.value, next]; });
  }

  function clear(): void {
    activeCleared = true;
    undoStack.value = [];
    redoStack.value = [];
  }

  /** Forget one owner's undo and redo entries (its state was replaced from elsewhere); every other entry stays. */
  function dropOwned(owner: string): void {
    activeOwnersDropped?.add(owner);
    undoStack.value = undoStack.value.filter((e) => e.owner !== owner);
    redoStack.value = redoStack.value.filter((e) => e.owner !== owner);
  }

  // Another keyboard (or the demo) was connected: an entry made on the old one must never be undone onto this one.
  watch(() => useDeviceStore().connection, clear, { flush: 'sync' });

  /** Global Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z. Text inputs keep their native undo. Returns a remover. */
  function installShortcuts(target: Window = window): () => void {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && (el as HTMLInputElement).type !== 'range' && !el.closest('[data-app-keys]')))) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
    };
    target.addEventListener('keydown', onKey);
    return () => target.removeEventListener('keydown', onKey);
  }

  return { canUndo, canRedo, undoLabel, undoId, redoLabel, suspended, locked, push, undo, redo, clear, dropOwned, suspend, installShortcuts };
});
