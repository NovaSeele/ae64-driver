// Macro slots (family 07). Follows reference AE64_PROTOCOL.md ("Advanced keys and macros") and macro.js:
// 16 slots, 15 actions per page (the offset byte is a page number), 6 playback modes, repeat 1–9999 for
// click modes and 65535 stored for hold modes, delays 1–32767 ms, capacity guard count + actNum ≤ capacity,
// "Xoá dữ liệu" keeps the slot valid with actNum = 0 and sends no pages.
// Save = meta + every page → commit(SAVE_GROUP.MACRO) (sync store) → full read-back verify; history undoes it.
import { defineStore } from 'pinia';
import { computed, reactive, ref, shallowRef, watch } from 'vue';
import { MACRO_ACTIONS_PER_PAGE, MACRO_MAX_DELAY_MS, MACRO_SLOTS, SAVE_GROUP, UnsafeCommandError, WriteNotAllowedError } from '../protocol';
import type { Ae64Transport, DeviceInfo, MacroAction, MacroMeta } from '../protocol';
import { serialReadable } from '../protocol/firmware';
import { t as tr } from '../i18n/vi';
import { formatMessage, msg } from '../lib/readErrorText';
import type { MessageDesc } from '../lib/readErrorText';
import { useDeviceStore } from './device';
import { useHistoryStore } from './history';
import { useSyncStore } from './sync';
import { KEYBOARD_CODES } from './advanced';

export const MACRO_DELAY_MIN = 1;
export const MACRO_DELAY_MAX = MACRO_MAX_DELAY_MS;
export const MACRO_CLICK_REPEAT_MAX = 9999;
export const MACRO_HOLD_REPEAT = 0xffff;
export const MACRO_PROTOCOL_EVENT_LIMIT = 64 * MACRO_ACTIONS_PER_PAGE;
/** Default capacity when 02 0E reports nothing (the Max reports 16 slots / 960). */
const DEFAULT_CAPACITY = 960;

/** Playback modes 0–3 repeat on click (count 1–9999); 4–5 repeat while held. */
export const MACRO_MODES = [0, 1, 2, 3, 4, 5] as const;
export type MacroMode = (typeof MACRO_MODES)[number];
export function isHoldMode(mode: number): boolean {
  return mode === 4 || mode === 5;
}

export interface MacroSlot { id: number; valid: boolean; mode: MacroMode; repeatCount: number; actions: MacroAction[] }
export interface MacroDraft { valid?: boolean; mode: MacroMode; repeatCount: number; actions: MacroAction[] }
/** U-06: the Macro page's unsaved drafts when the cable was lost, for the same keyboard and profile only. */
export interface CarriedDrafts { keyboard: string; profile: number; current: number; drafts: [number, MacroDraft][] }

/** Which keyboard: the demo, or a real one by board and serial; null when a real keyboard's serial cannot tell it apart. */
export function keyboardIdentity(info: DeviceInfo | null, demo: boolean): string | null {
  if (!info) return null;
  if (demo) return `demo:${info.boardIdHex}:${info.serialHex}`;
  return serialReadable(info.serialHex) ? `hid:${info.boardIdHex}:${info.serialHex}` : null;
}

export function storedRepeat(d: { mode: number; repeatCount: number }): number {
  return isHoldMode(d.mode) ? MACRO_HOLD_REPEAT : Math.round(Math.min(MACRO_CLICK_REPEAT_MAX, Math.max(1, d.repeatCount || 1)));
}

/** Per-slot action limit: macroCount + actNum ≤ capacity (macro.js macroActionLimit). */
export function actionLimit(space: { count: number; capacity: number }): number {
  const slots = Math.max(1, Math.min(MACRO_SLOTS, space.count || MACRO_SLOTS));
  const cap = space.capacity || DEFAULT_CAPACITY;
  const raw = Math.max(1, cap > slots ? cap - slots : cap);
  return Math.min(raw, MACRO_PROTOCOL_EVENT_LIMIT);
}

export function validateDraft(d: MacroDraft, limit: number): string | null {
  if (!d.actions.length) return tr('macro.errEmpty');
  if (d.actions.length > limit) return tr('macro.errCapacity', { n: limit });
  for (const [i, a] of d.actions.entries()) {
    if (!KEYBOARD_CODES.has(a.keycode)) return tr('macro.errKey', { i: i + 1 });
    if (!Number.isInteger(a.delay) || a.delay < MACRO_DELAY_MIN || a.delay > MACRO_DELAY_MAX) return tr('macro.errDelay', { i: i + 1, max: MACRO_DELAY_MAX });
  }
  return null;
}

/** Unbalanced press/release warnings (macro.js macroBalanceWarnings). */
export function balanceWarnings(actions: MacroAction[]): { early: number[]; stuck: number[] } {
  const held = new Map<number, number>();
  const early: number[] = [];
  actions.forEach((a, index) => {
    const n = held.get(a.keycode) ?? 0;
    if (a.down) held.set(a.keycode, n + 1);
    else if (!n) early.push(index);
    else held.set(a.keycode, n - 1);
  });
  return { early, stuck: [...held].filter(([, n]) => n > 0).map(([code]) => code) };
}

function sameActions(a: MacroAction[], b: MacroAction[]): boolean {
  return a.length === b.length && a.every((x, i) => x.down === b[i].down && x.delay === b[i].delay && x.keycode === b[i].keycode);
}

export const useMacroStore = defineStore('macro', () => {
  const device = useDeviceStore();
  const history = useHistoryStore();
  const sync = useSyncStore();

  const space = ref<{ count: number; capacity: number }>({ count: MACRO_SLOTS, capacity: DEFAULT_CAPACITY });
  const slots = shallowRef<MacroSlot[]>([]);
  const loading = ref(false);
  const loadedCount = ref(0);
  const loadError = ref<string | null>(null);
  const loaded = ref(false);
  let loadPromise: Promise<void> | null = null;
  /** Transport the slots were read from (a reconnect or demo switch reloads). */
  let loadedFor: unknown = null;
  /** Last state read back from the keyboard per slot: what a failed or dropped write falls back to. */
  const confirmed = new Map<number, MacroSlot>();
  /** Last state known complete and consistent (from load or a verified save): what "discard" writes back. */
  const lastGood = new Map<number, MacroSlot>();

  // Another keyboard (or the demo) was connected: its macros, drafts and in-flight jobs are not this one's.
  watch(() => device.connection, () => {
    slots.value = [];
    space.value = { count: MACRO_SLOTS, capacity: DEFAULT_CAPACITY };
    loaded.value = false;
    loadedFor = null;
    loadError.value = null;
    loadedCount.value = 0;
    loading.value = false;
    loadPromise = null; // a load of the old keyboard may still be running: a new load() must start fresh
    confirmed.clear();
    lastGood.clear();
    jobs.clear();
    waiting.clear();
  }, { flush: 'sync' });

  /** Put a slot back to what the keyboard really has (a write failed, so the optimistic copy is wrong). */
  function restore(id: number): void {
    const real = confirmed.get(id);
    if (real) slots.value = slots.value.map((s) => (s.id === id ? real : s));
  }

  const slotCount = computed(() => Math.max(1, Math.min(MACRO_SLOTS, space.value.count || MACRO_SLOTS)));
  const limit = computed(() => actionLimit(space.value));

  async function readSlot(t: Ae64Transport, id: number): Promise<MacroSlot> {
    const meta = await t.getMacroMeta(id);
    const actions = meta.actionCount ? (await t.readMacroActions(id, meta.actionCount)).slice(0, meta.actionCount) : [];
    return { id, valid: meta.valid, mode: (MACRO_MODES.includes(meta.mode as MacroMode) ? meta.mode : 0) as MacroMode, repeatCount: meta.repeatCount, actions };
  }

  /** Macros are device-wide (not per profile): read once per connection unless forced. */
  function load(force = false): Promise<void> {
    if (device.support === 'generic') return Promise.resolve(); // DESIGN MKB §9.2: no 07 xx or 02 0E reads on generic
    if (loadPromise) return force ? loadPromise.then(() => load(true)) : loadPromise;
    if (!force && loaded.value && loadedFor === device.transport) return Promise.resolve();
    const gen = device.connection;
    loadPromise = (async () => {
      loading.value = true;
      loadError.value = null;
      loadedCount.value = 0;
      try {
        const next: MacroSlot[] = [];
        await device.withTransport(async (t) => {
          space.value = await t.getMacroSpace();
          for (let id = 0; id < slotCount.value; id++) {
            next.push(await readSlot(t, id));
            loadedCount.value++;
          }
        });
        if (gen !== device.connection) return;
        slots.value = next;
        confirmed.clear();
        lastGood.clear();
        for (const s of next) { confirmed.set(s.id, s); lastGood.set(s.id, s); }
        loaded.value = true;
        loadedFor = device.transport;
      } catch (err) {
        if (gen === device.connection) loadError.value = err instanceof Error ? err.message : String(err);
      } finally {
        if (gen === device.connection) {
          loading.value = false;
          loadPromise = null;
        }
      }
    })();
    return loadPromise;
  }

  /** Latest job per slot: `sent` once its first write packet (07 02) went out, `settled` once verified or dropped, `verified` if it verified. */
  const jobs = new Map<number, { sent: boolean; settled: boolean; verified: boolean }>();
  /** Slots whose write was interrupted after packets went out: the job keeps retrying and the slot shows the draft. */
  const waiting = reactive(new Set<number>());

  function jobFor(id: number, d: MacroDraft) {
    const actions = d.actions.map((a) => ({ ...a }));
    // Always valid: the reference never writes valid = 0 (an unused slot is restored as "Clear Data": valid, 0 actions).
    const meta: MacroMeta = { id, valid: true, actionCount: actions.length, repeatCount: storedRepeat(d), mode: d.mode };
    const st = { sent: false, settled: false, verified: false };
    jobs.set(id, st);
    const labelMsg = msg('macro.slotName', { n: id });
    return {
      key: `macro:${id}`,
      group: SAVE_GROUP.MACRO,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      write: async (t: Ae64Transport) => {
        const wasSent = st.sent;
        st.sent = true;
        try {
          await t.setMacroMeta(meta);
        } catch (err) {
          // A refusal (safety guard, read-only board) happens before anything is sent.
          if (err instanceof UnsafeCommandError || err instanceof WriteNotAllowedError) st.sent = wasSent;
          throw err;
        }
        if (actions.length) await t.writeMacroActions(id, actions);
      },
      verify: async (t: Ae64Transport) => {
        const read = await readSlot(t, id);
        confirmed.set(id, read);
        slots.value = slots.value.map((s) => (s.id === id ? read : s));
        const ok = read.valid === meta.valid && read.actions.length === actions.length && read.repeatCount === meta.repeatCount
          && read.mode === meta.mode && sameActions(read.actions, actions);
        if (ok) { st.settled = true; st.verified = true; lastGood.set(id, read); waiting.delete(id); }
        return ok;
      },
      onDrop: () => { st.settled = true; waiting.delete(id); restore(id); },
    };
  }

  function commit(id: number, d: MacroDraft): void {
    waiting.delete(id);
    slots.value = slots.value.map((s) => (s.id === id
      ? { id, valid: true, mode: d.mode, repeatCount: storedRepeat(d), actions: d.actions.map((a) => ({ ...a })) }
      : s));
    sync.enqueue(jobFor(id, d));
  }

  function snapshot(s: MacroSlot): MacroDraft {
    return { valid: s.valid, mode: s.mode, repeatCount: s.repeatCount, actions: s.actions.map((a) => ({ ...a })) };
  }

  function push(id: number, before: MacroDraft, after: MacroDraft, labelMsg: MessageDesc): void {
    commit(id, after);
    history.push({ labelMsg, undo: () => commit(id, before), redo: () => commit(id, after) });
  }

  /**
   * A failed save must not look saved. Nothing sent yet: the job is replaced by a no-op (sync has no cancel) and the
   * slot shows what the keyboard has. Packets sent: cancelling would leave a meta without its pages, so the job keeps
   * retrying and the slot shows as waiting.
   */
  async function flushOrRestore(id: number): Promise<void> {
    try {
      await sync.flush();
    } catch (err) {
      const st = jobs.get(id);
      // Another job made the flush fail, but this macro was written and verified: the save itself succeeded.
      if (st?.settled && st.verified) return;
      if (st?.sent && !st.settled) {
        waiting.add(id);
      } else {
        if (st && !st.settled) {
          st.settled = true;
          const labelMsg = msg('macro.slotName', { n: id });
          sync.enqueue({ key: `macro:${id}`, labelMsg, get label() { return formatMessage(labelMsg); }, write: async () => 'skip' as const });
        }
        restore(id);
      }
      throw err;
    }
  }

  /** Discard a draft that is waiting to be written: write the confirmed version back under the same sync key. */
  async function discardWaiting(id: number): Promise<void> {
    const real = lastGood.get(id);
    if (!waiting.has(id) || !real) return;
    commit(id, snapshot(real));
    await flushOrRestore(id);
  }

  /** Validate and write a slot's mode, repeat and full action list; resolves after read-back verification. */
  async function save(id: number, d: MacroDraft): Promise<void> {
    const err = validateDraft(d, limit.value);
    if (err) throw new Error(err);
    const slot = slots.value.find((s) => s.id === id)!;
    push(id, snapshot(slot), { valid: true, mode: d.mode, repeatCount: d.repeatCount, actions: d.actions }, msg('macro.histSave', { n: id }));
    await flushOrRestore(id);
  }

  /** "Xoá dữ liệu": slot stays valid, actNum = 0, no data pages; key mappings to the slot are untouched. */
  async function clearData(id: number): Promise<void> {
    const slot = slots.value.find((s) => s.id === id)!;
    push(id, snapshot(slot), { valid: true, mode: slot.mode, repeatCount: slot.repeatCount, actions: [] }, msg('macro.histClear', { n: id }));
    await flushOrRestore(id);
  }

  // ----- U-06: drafts carried over a lost cable (memory only: a page reload drops them; nothing is written on its own)
  const carried = shallowRef<CarriedDrafts | null>(null);
  function carry(c: CarriedDrafts): void {
    carried.value = c;
  }
  /** The carried drafts when they belong to this keyboard and profile (handed over once); any other keyboard drops them. */
  function takeCarried(keyboard: string | null, profile: number): CarriedDrafts | null {
    const c = carried.value;
    carried.value = null;
    return c && keyboard !== null && c.keyboard === keyboard && c.profile === profile ? c : null;
  }
  // Another keyboard connected: the carried drafts are not its own.
  watch(() => device.info, (info) => {
    if (!info || !carried.value) return;
    if (keyboardIdentity(info, device.demo) !== carried.value.keyboard) carried.value = null;
  });

  return {
    space, slots, slotCount, limit, loading, loadedCount, loadError, loaded, waiting, load, save, clearData, discardWaiting,
    carried, carry, takeCarried,
  };
});
