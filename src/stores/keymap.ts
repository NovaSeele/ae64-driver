// Per-layer keymap for the active profile (layers 0=Main, 1=Fn1, 2=Fn2, 3=Fn3).
// Follows the per-key page pattern: load all 4 layers → edit through history + sync (SAVE_GROUP.LAYOUT) → verify by read-back.
import { defineStore } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';
import { BaseTransport, FAMILY, KEYCODE_GROUPS, LAYER_COUNT, SAVE_GROUP, keycodeLabel } from '../protocol';
import { LAYER_NAMES } from '../protocol/constants';
import { BLOCKED_KEYCODES, isWritableKeycode } from '../protocol/safety';
import { decodeCombo, isFnSwitch, isKnownKeycode } from '../protocol/keycodes';
import type { Ae64Transport, PhysicalKey } from '../protocol';
import { t as tr } from '../i18n/vi';
import { formatMessage, msg } from '../lib/readErrorText';
import { useDeviceStore } from './device';
import { useHistoryStore } from './history';
import { useMkbwStore } from './mkbw';
import { useSettingsStore } from './settings';
import { useSyncStore } from './sync';
import type { SyncJob } from './sync';

/** Standard HID keyboard usages 0x04–0xE7 present in KEYCODE_GROUPS (DESIGN §14.8 W3). */
const STANDARD_HID_KEYCODES: ReadonlySet<number> = new Set(
  KEYCODE_GROUPS.flatMap((g) => g.codes.map((c) => c.code)).filter((code) => code >= 0x04 && code <= 0xe7),
);

// Defined in protocol/constants so lib/mkbwRestore never imports a store (an import cycle through device and performance).
export { LAYER_NAMES } from '../protocol/constants';
export type LayerIndex = 0 | 1 | 2 | 3;

/** An assignment touching more keys than this needs a confirmation. */
export const BULK_CONFIRM_KEYS = 8;

/** True when an assignment changing `changed` keys needs the user's confirmation first. */
export function needsAssignConfirm(changed: number, factoryLost: readonly FactoryKey[]): boolean {
  return changed > BULK_CONFIRM_KEYS || factoryLost.length > 0;
}

export interface FactoryKey { layer: number; id: number; code: number }

export interface DefaultDiff {
  diffCount: number;
  defaultCodes: Record<number, number>;
  /** Keys whose factory default is a blocked keycode: left as they are. */
  skipped: number;
  /** U-08: key ids whose default would break the Fn release rule: left as they are (not in `defaultCodes`). */
  fnBlocked: number[];
  /** Key ids holding a factory keycode now that the restore would overwrite for good. */
  factoryLost: number[];
  /** Keymap bank epoch when this diff was computed; `applyDefault` refuses diffs from an earlier epoch. */
  epoch?: number;
}

export interface KeycodePlan {
  /** Layer:key tokens that would change, with the keycode they hold now / would hold after. */
  before: Record<string, number>;
  after: Record<string, number>;
  fnGuarded: boolean;
  /** Keys holding a factory keycode (Reset/Link/wireless) that the assignment would overwrite for good. */
  factoryLost: FactoryKey[];
  /** U-08: keys left out because a lower layer holds an Fn switch there (`layer` / `code`: that switch). */
  fnBlocked: { id: number; layer: number; code: number }[];
  /** W3 (generic only): cells left out because they hold a blocked code (read-only). */
  blockedCells: FactoryKey[];
}

/** Moved to protocol/keycodes (the selection's key groups use it too); kept here for the existing imports. */
export { isFnSwitch } from '../protocol/keycodes';

/** Transparent: the key falls through to the layer below. */
export const TRANSPARENT = 0x0001;
type LayerValues = Record<number, Record<number, number> | undefined>;
/**
 * U-08, the Fn release rule: at a key where a layer holds an Fn switch (F101–F103), every higher layer holds Transparent,
 * or the Fn layer may never release. The lowest layer below `layer` holding an Fn switch at key `id`, or null.
 */
export function fnHolderBelow(values: LayerValues, layer: number, id: number): { layer: number; code: number } | null {
  for (let l = 0; l < layer; l++) {
    const code = values[l]?.[id];
    if (code !== undefined && isFnSwitch(code)) return { layer: l, code };
  }
  return null;
}
/** Would `code` on `layer` at key `id` break the rule, given the other layers in `values`? Transparent never does. */
export function breaksFnRule(values: LayerValues, layer: number, id: number, code: number): boolean {
  if (code === TRANSPARENT) return false;
  if (fnHolderBelow(values, layer, id)) return true;
  if (isFnSwitch(code)) {
    for (let l = layer + 1; l < LAYER_COUNT; l++) {
      const above = values[l]?.[id];
      if (above !== undefined && above !== TRANSPARENT) return true;
    }
  }
  return false;
}

/** True when the app recognizes a factory default code enough to compare against it. */
function isJudgeableDefault(code: number): boolean {
  return isKnownKeycode(code) || decodeCombo(code) !== null;
}

export const useKeymapStore = defineStore('keymap', () => {
  const device = useDeviceStore();
  const history = useHistoryStore();
  const sync = useSyncStore();

  const activeLayer = ref<LayerIndex>(0);
  /** Keycodes by layer index (0..3) and PhysicalKey.id (0..63). */
  const values = shallowRef<Record<number, Record<number, number>>>({ 0: {}, 1: {}, 2: {}, 3: {} });
  /** Known factory default keycodes by layer (0..3) and key id; missing key = unknown. */
  const defaults = shallowRef<Record<number, Record<number, number>>>({ 0: {}, 1: {}, 2: {}, 3: {} });
  const loading = ref(false);
  const loadedCount = ref(0);
  const loadError = ref<string | null>(null);
  const loadedProfile = ref<number | null>(null);
  /** System mode (`02 04 01`) the loaded rows came from, or null when not loaded / unknown (`modeReads === 'no'`). */
  const loadedMode = ref<number | null>(null);

  /** Last keycode read from the board per layer:keyId. */
  const fresh = new Map<string, number>();
  const seenCodesTick = ref(0);
  /** Bumped on every bank forget, generic restore epoch, or new connection: invalidates in-flight loads and cached plans. */
  const epoch = ref(0);
  let loadPromise: Promise<void> | null = null;
  /** True when `forgetBank()` discarded a loaded or loading keymap so it can be reloaded after the mode change. */
  let wantReload = false;
  let d9Done = false;
  /** Background defaults cache state (AE64): one attempt per connection & epoch, paused when no page shows it. */
  const defaultsAttemptedRows = new Set<string>();
  let defaultsSys: number | null = null;
  let defaultsDoneEpoch: number | null = null;
  let defaultsPromise: Promise<void> | null = null;
  const defaultsRunId = ref(0);

  function clearDefaults(): void {
    defaultsRunId.value++;
    defaults.value = { 0: {}, 1: {}, 2: {}, 3: {} };
    defaultsAttemptedRows.clear();
    defaultsSys = null;
    defaultsDoneEpoch = null;
    defaultsPromise = null;
  }

  /** Pause an in-flight AE64 background defaults read (e.g. when leaving the Keymap page); keeps rows already read. */
  function stopDefaults(): void {
    defaultsRunId.value++;
    defaultsPromise = null;
  }

  // Another keyboard (or the demo) was connected: nothing cached belongs to it.
  watch(() => device.connection, () => {
    epoch.value++;
    wantReload = false;
    values.value = { 0: {}, 1: {}, 2: {}, 3: {} };
    clearDefaults();
    fresh.clear();
    loadedProfile.value = null;
    loadedMode.value = null;
    loadPromise = null; // a load of the old keyboard may still be running: a new load() must start fresh
    loading.value = false;
    loadError.value = null;
    d9Done = false;
    seenCodesTick.value++;
  }, { flush: 'sync' });
  watch(() => device.connected, (c) => {
    if (!c) clearDefaults();
  }, { flush: 'sync' });
  // DESIGN v6.47b–c (P3A-1, P3A-4; kills MW3A-22, MW3A-25): after any generic restore leaves its slot, advance
  // load generation, drop any in-flight load, forget cached board keycodes, and mark stale (keep values as shown
  // and keep d9Done since seen codes are connection-wide; never instantiates mkbw on AE64).
  watch(
    () => (device.support === 'generic' ? useMkbwStore().restoreEpoch : 0),
    (n, o) => {
      if (n === o || device.support !== 'generic') return;
      epoch.value++;
      fresh.clear();
      loadedProfile.value = null;
      loadedMode.value = null;
      loadPromise = null;
      loading.value = false;
    },
    { flush: 'sync' },
  );

  /**
   * Drop the cached keymap bank (system-mode switch / restore): discards any in-flight load,
   * clears values so edits/plans refuse until reloaded, drops keymap undo/redo entries, and remembers
   * whether the keymap had been loaded or loading so it can be reloaded afterwards.
   */
  function forgetBank(): void {
    if (loadedProfile.value !== null || loading.value || loadPromise !== null || loadError.value !== null) {
      wantReload = true;
    }
    epoch.value++;
    fresh.clear();
    loadedProfile.value = null;
    loadedMode.value = null;
    loadPromise = null;
    loading.value = false;
    loadedCount.value = 0;
    loadError.value = null;
    values.value = { 0: {}, 1: {}, 2: {}, 3: {} };
    clearDefaults();
    history.dropOwned('keymap');
  }

  /** Start a fresh load when `forgetBank()` saw a loaded or loading keymap (or `always`); no-op otherwise. */
  function reloadForgotten(always = false, fromModeFollow = false): Promise<void> {
    if (!wantReload && !always) return Promise.resolve();
    wantReload = false;
    return runLoad(true, fromModeFollow);
  }

  /** W3 (DESIGN §14.8): keycodes observed from echoed `03 01`, `03 03`, and `03 06` reads on this generic connection. */
  const seenCodes = computed<ReadonlySet<number>>(() => {
    void seenCodesTick.value;
    void device.connection;
    void loadedProfile.value;
    void device.layer0;
    const t = device.transport;
    return device.support === 'generic' && t instanceof BaseTransport ? t.seenCodesSnapshot() : new Set<number>();
  });

  function isKeycodeAllowed(code: number): boolean {
    if (device.support !== 'generic') return isWritableKeycode(code);
    // Hard bound (DESIGN §14.8 W3, kills MW3-14): BLOCKED_KEYCODES is always refused even when seen.
    if (BLOCKED_KEYCODES.has(code) || !isWritableKeycode(code)) return false;
    if (code === 0x0000 || STANDARD_HID_KEYCODES.has(code)) return true;
    void seenCodes.value;
    const t = device.transport;
    return t instanceof BaseTransport && t.seenCodesSnapshot().has(code);
  }

  function keycodeReason(code: number): string | null {
    if (device.support !== 'generic' || isKeycodeAllowed(code)) return null;
    if (BLOCKED_KEYCODES.has(code)) return tr('mkbw.refusal.blocked');
    return tr('mkbw.w3.unseenCode');
  }

  function isCellReadOnly(layer: number, id: number): boolean {
    if (device.support !== 'generic') return false;
    const v = values.value[layer]?.[id];
    const f = fresh.get(token(layer, id));
    return (v !== undefined && BLOCKED_KEYCODES.has(v)) || (f !== undefined && BLOCKED_KEYCODES.has(f));
  }

  function cellReadOnlyReason(layer: number, id: number): string | null {
    if (device.support !== 'generic') return null;
    const v = values.value[layer]?.[id];
    const f = fresh.get(token(layer, id));
    const code = (v !== undefined && BLOCKED_KEYCODES.has(v))
      ? v
      : (f !== undefined && BLOCKED_KEYCODES.has(f) ? f : undefined);
    if (code === undefined) return null;
    const lbl = keycodeLabel(code);
    return tr('mkbw.w3.blockedCell', { code: lbl.long ?? lbl.label });
  }

  function token(layer: number, id: number): string {
    return `${layer}:${id}`;
  }

  function keyById(id: number): PhysicalKey | undefined {
    return device.keys[id];
  }

  /** Sequentially load 4 layers × active rows for the active profile. */
  function runLoad(force: boolean, fromModeFollow: boolean): Promise<void> {
    if (loadPromise) return force ? loadPromise.then(() => runLoad(true, fromModeFollow)) : loadPromise;
    if (!force && loadedProfile.value === device.activeProfile && (Object.keys(values.value[0] || {}).length || !device.keys.length)) {
      return Promise.resolve();
    }
    const gen = device.connection;
    const eg = epoch.value;
    let mine: Promise<void> | null = null;
    mine = (async () => {
      loading.value = true;
      loadError.value = null;
      loadedCount.value = 0;
      values.value = { 0: {}, 1: {}, 2: {}, 3: {} };
      fresh.clear();
      const profile = device.activeProfile;
      try {
        const next: Record<number, Record<number, number>> = { 0: {}, 1: {}, 2: {}, 3: {} };
        let mode: number | null = null;
        let modeMoved: number | null = null;
        let modeFrom: number | null = null;
        await device.withTransport(async (t) => {
          if (device.modeReads !== 'no') {
            modeFrom = device.keyboardMode;
            try {
              const m = await t.getSystemMode();
              if (gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) return;
              if (device.noteKeyboardMode(m)) {
                modeMoved = m;
                return;
              }
              mode = m;
            } catch (err) {
              if (gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) return;
              if (!device.noteModeReadMiss(err)) throw err;
            }
          }
          for (let layer = 0; layer < LAYER_COUNT; layer++) {
            for (const row of device.rows) {
              const rowCodes = await t.getKeymapRow(layer, row);
              if (gen !== device.connection || eg !== epoch.value) return;
              // A read carries no profile number: it reads the keyboard's active profile. Switched mid-read: drop it all.
              if (device.activeProfile !== profile) return;
              for (const key of device.keys) {
                if (key.row === row) {
                  const code = rowCodes[key.col] ?? 0;
                  next[layer][key.id] = code;
                  fresh.set(token(layer, key.id), code);
                }
              }
              loadedCount.value++;
            }
          }
        });
        if (gen !== device.connection || eg !== epoch.value) return;
        // Not an error: the read stops, `values` stays empty, and the new profile's load() reads it fresh.
        if (device.activeProfile !== profile) return;
        if (modeMoved !== null) {
          await device.followKeyboardMode(modeMoved, 0, { from: modeFrom, reload: !fromModeFollow });
          // Switched again while it was being followed: stop here (no endless loop), the page offers Reload.
          if (fromModeFollow && gen === device.connection && loadedProfile.value === null && !loadPromise) loadError.value = tr('keymap.notLoaded');
          return;
        }

        // DESIGN §14.6 D9, §14.8 W3: once per generic connection, read optional factory keymap (`03 06`) so
        // `BaseTransport` records echoed factory codes into its W3 seen set. Each optional read uses its own
        // `withTransport` so TO1 liveness settles cleanly; `loadedCount` is never touched.
        if (device.support === 'generic') {
          seenCodesTick.value++;
          if (!d9Done) {
            const sys = mode ?? 0;
            const nextDefaults: Record<number, Record<number, number>> = { 0: {}, 1: {}, 2: {}, 3: {} };
            for (let layer = 0; layer < LAYER_COUNT; layer++) {
              for (const row of device.rows) {
                if (!device.connected || gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) return;
                try {
                  const rowCodes = await device.withTransport((t) => t.getDefaultKeymapRow(sys, layer, row));
                  if (!device.connected || gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) return;
                  const x = ((sys & 15) << 4) | (layer & 15);
                  const t = device.transport;
                  if (t instanceof BaseTransport && t.hasAddressFailure([FAMILY.LAYOUT, 0x06, x, row])) continue;
                  for (const key of device.keys) {
                    if (key.row === row) {
                      const defCode = rowCodes[key.col];
                      if (defCode !== undefined && isJudgeableDefault(defCode)) {
                        nextDefaults[layer][key.id] = defCode;
                      }
                    }
                  }
                } catch {
                  // unanswered row adds nothing
                }
              }
            }
            if (!device.connected || gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) return;
            defaults.value = nextDefaults;
            d9Done = true;
            seenCodesTick.value++;
          }
        }

        values.value = next;
        loadedProfile.value = profile;
        loadedMode.value = mode;
        wantReload = false;
        // Every row answered just now: fill in what the read at connect or after a profile switch missed,
        // and keep AE64 layer-0 legends aligned after a bank reload.
        if (device.support !== 'generic' || device.layer0Unread.size > 0 || device.layer0.length !== device.keys.length) {
          device.setLayer0(device.keys.map((k) => next[0][k.id] ?? 0));
        }
      } catch (err) {
        if (gen !== device.connection || eg !== epoch.value) return;
        loadError.value = err instanceof Error ? err.message : String(err);
      } finally {
        if (loadPromise === mine) {
          loading.value = false;
          loadPromise = null;
        }
      }
    })();
    loadPromise = mine;
    return mine;
  }

  function load(force = false): Promise<void> {
    return runLoad(force, false);
  }

  function isBusyForDefaults(): boolean {
    return loading.value || device.exclusiveActive || sync.held || sync.state === 'pending' || sync.state === 'writing';
  }

  async function waitIdleForDefaults(gen: number, eg: number, runId: number): Promise<boolean> {
    const alive = () => gen === device.connection && eg === epoch.value && runId === defaultsRunId.value && device.connected;
    while (alive()) {
      if (sync.busy()) {
        await sync.waitCurrentBatch();
        continue;
      }
      if (!isBusyForDefaults()) return true;
      const ok = await new Promise<boolean>((resolve) => {
        let stop: (() => void) | null = null;
        const check = () => {
          if (!alive()) {
            stop?.();
            resolve(false);
          } else if (!isBusyForDefaults()) {
            stop?.();
            resolve(true);
          }
        };
        stop = watch(
          () => [device.connection, epoch.value, defaultsRunId.value, device.connected, loading.value, device.exclusiveActive, sync.held, sync.state] as const,
          check,
          { flush: 'sync' },
        );
        check();
      });
      if (!ok) return false;
    }
    return false;
  }

  /**
   * AE64 only: read factory defaults in the background (one row per transport call), yielding while the sync queue
   * or an exclusive operation is busy. One attempt per connection & mode; unanswered rows or unknown codes stay unknown.
   */
  function loadDefaults(): Promise<void> {
    if (device.support === 'generic') return Promise.resolve();
    if (!device.connected || !device.keys.length) return Promise.resolve();
    const gen = device.connection;
    const eg = epoch.value;
    if (defaultsDoneEpoch === eg) return Promise.resolve();
    if (defaultsPromise) return defaultsPromise;
    const runId = ++defaultsRunId.value;
    const alive = () => gen === device.connection && eg === epoch.value && runId === defaultsRunId.value && device.connected;
    let mine: Promise<void> | null = null;
    mine = (async () => {
      try {
        if (defaultsSys === null) {
          if (loadedMode.value !== null) {
            defaultsSys = loadedMode.value;
          } else {
            if (!(await waitIdleForDefaults(gen, eg, runId))) return;
            try {
              const sys = await device.withTransport((t) => t.getSystemMode());
              if (!alive()) return;
              defaultsSys = sys;
            } catch {
              if (gen === device.connection && eg === epoch.value && device.connected) {
                defaultsDoneEpoch = eg;
              }
              return;
            }
          }
        }
        const sys = defaultsSys;
        const rows = device.rows.slice();
        const keys = device.keys.slice();
        for (let layer = 0; layer < LAYER_COUNT; layer++) {
          for (const row of rows) {
            const rowKey = `${layer}:${row}`;
            if (defaultsAttemptedRows.has(rowKey)) continue;
            if (!(await waitIdleForDefaults(gen, eg, runId))) return;
            let rowCodes: number[];
            try {
              rowCodes = await device.withTransport((t) => t.getDefaultKeymapRow(sys, layer, row));
            } catch {
              if (gen === device.connection && eg === epoch.value && device.connected) {
                defaultsAttemptedRows.add(rowKey);
                continue;
              }
              return;
            }
            if (!alive()) return;
            defaultsAttemptedRows.add(rowKey);
            const layerMap = { ...defaults.value[layer] };
            let changed = false;
            for (const key of keys) {
              if (key.row === row) {
                const defCode = rowCodes[key.col];
                if (defCode !== undefined && isJudgeableDefault(defCode)) {
                  layerMap[key.id] = defCode;
                  changed = true;
                }
              }
            }
            if (changed) {
              defaults.value = { ...defaults.value, [layer]: layerMap };
            }
          }
        }
        if (alive()) defaultsDoneEpoch = eg;
      } finally {
        if (defaultsPromise === mine) defaultsPromise = null;
      }
    })();
    defaultsPromise = mine;
    return mine;
  }

  /**
   * Compute a DefaultDiff for a subset of keys on `layer` from the cached `defaults`, using the same safety and Fn
   * rules as `computeDefaultDiff`. Only keys in `ids` that differ from a known writable default enter `defaultCodes`.
   */
  function planDefault(layer: number, ids: readonly number[]): DefaultDiff {
    const eg = epoch.value;
    const defaultCodes: Record<number, number> = {};
    let diffCount = 0;
    let skipped = 0;
    const factoryLost: number[] = [];
    const fnBlocked: number[] = [];
    if (loadedProfile.value !== device.activeProfile || layer < 0 || layer >= LAYER_COUNT) {
      return { diffCount, defaultCodes, skipped, factoryLost, fnBlocked, epoch: eg };
    }
    const isGeneric = device.support === 'generic';
    const layerDefs = defaults.value[layer] ?? {};
    const layerVals = values.value[layer] ?? {};
    for (const id of ids) {
      const defCode = layerDefs[id];
      if (defCode === undefined) continue;
      const cur = layerVals[id];
      if (isGeneric) {
        if (!keyById(id) || cur === undefined || !fresh.has(token(layer, id))) continue;
        if (!isKeycodeAllowed(defCode) || isCellReadOnly(layer, id)) {
          if (cur !== defCode) skipped++;
          continue;
        }
        if (cur !== defCode && breaksFnRule(values.value, layer, id, defCode)) {
          fnBlocked.push(id);
          continue;
        }
        if (cur !== defCode) {
          defaultCodes[id] = defCode;
          diffCount++;
        }
        continue;
      }
      if (!isWritableKeycode(defCode)) {
        if (cur !== defCode) skipped++;
        continue;
      }
      if (cur !== defCode && breaksFnRule(values.value, layer, id, defCode)) {
        fnBlocked.push(id);
        continue;
      }
      if (cur !== defCode) {
        defaultCodes[id] = defCode;
        diffCount++;
        if (cur !== undefined && BLOCKED_KEYCODES.has(cur)) factoryLost.push(id);
      }
    }
    return { diffCount, defaultCodes, skipped, factoryLost, fnBlocked, epoch: eg };
  }

  /** Find the keycode inherited from lower layers when this key is Transparent (0x0001). */
  function inheritedKeycode(keyId: number, fromLayer: number): number {
    for (let l = fromLayer - 1; l >= 0; l--) {
      const code = values.value[l]?.[keyId];
      if (code !== undefined && code !== 0x0001) return code;
    }
    return values.value[0]?.[keyId] ?? 0;
  }

  /** What to display on the keycap legend (top). Transparent shows faint '▽', Empty shows '—'. */
  function legendFor(key: PhysicalKey, layer = activeLayer.value): string {
    const code = values.value[layer]?.[key.id];
    if (code === undefined) return key.name;
    if (code === 0x0000) return '—';
    if (code === 0x0001) return '▽';
    return keycodeLabel(code).label;
  }

  /** Secondary sublabel (underneath). For Transparent keys, shows inherited key label. */
  function sublabelFor(key: PhysicalKey, layer = activeLayer.value): string | undefined {
    const code = values.value[layer]?.[key.id];
    if (code === 0x0001) {
      const inh = inheritedKeycode(key.id, layer);
      if (inh === 0x0000) return '—';
      if (inh === 0x0001) return key.name;
      return keycodeLabel(inh).label;
    }
    return undefined;
  }

  function jobFor(layer: number, id: number, profile: number, keycode: number): SyncJob {
    const key = keyById(id)!;
    const labelMsg = msg('keymap.keyLabel', { layer: LAYER_NAMES[layer], key: device.legend(key) });
    const eg = epoch.value;
    const keymapMode = loadedMode.value;
    if (device.support !== 'generic') {
      return {
        key: `keymap:${profile}:${layer}:${id}`,
        group: SAVE_GROUP.LAYOUT,
        keys: [id],
        profile,
        keymapMode,
        labelMsg,
        get label() { return formatMessage(labelMsg); },
        write: async (t: Ae64Transport) => {
          if (eg !== epoch.value) return 'skip'; // planned against the other system's bank: never written into this one
          await t.setKeycode(key, keycode, layer);
        },
        verify: async (t: Ae64Transport) => {
          const read = await t.getKeycode(key, layer);
          if (eg === epoch.value) {
            fresh.set(token(layer, id), read);
            if (layer === 0 && loadedProfile.value === profile) {
              device.noteLayer0Key(id, read);
            }
          }
          return read === keycode;
        },
        // Not saved: show the keycode the key really has.
        onDrop: () => {
          if (eg !== epoch.value) return;
          const real = fresh.get(token(layer, id));
          if (real === undefined || loadedProfile.value !== profile || !values.value[layer]) return;
          values.value = { ...values.value, [layer]: { ...values.value[layer], [id]: real } };
          if (layer === 0) device.layer0 = device.keys.map((k) => values.value[0]?.[k.id] ?? 0);
        },
      };
    }
    return {
      key: `keymap:${profile}:${layer}:${id}`,
      group: SAVE_GROUP.LAYOUT,
      keys: [id],
      profile,
      keymapMode,
      kind: 'keymap',
      atOnce: false,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: () => {
        const prev = fresh.get(token(layer, id));
        return prev !== undefined && key
          ? [{ target: `keymap:${layer}:${key.row},${key.col}`, before: prev }]
          : [];
      },
      write: async (t: Ae64Transport) => {
        if (eg !== epoch.value) return 'skip';
        await t.setKeycode(key, keycode, layer);
      },
      verify: async (t: Ae64Transport) => {
        const read = await t.getKeycode(key, layer);
        if (eg === epoch.value) {
          fresh.set(token(layer, id), read);
          seenCodesTick.value++;
          if (layer === 0 && loadedProfile.value === profile) device.noteLayer0Key(id, read);
        }
        return read === keycode;
      },
      // Not saved: show the keycode the key really has.
      onDrop: () => {
        if (eg !== epoch.value) return;
        const real = fresh.get(token(layer, id));
        if (real === undefined || loadedProfile.value !== profile || !values.value[layer]) return;
        values.value = { ...values.value, [layer]: { ...values.value[layer], [id]: real } };
        if (layer === 0) device.layer0 = device.keys.map((k) => values.value[0]?.[k.id] ?? 0);
      },
    };
  }

  function commit(map: Record<string, number>): void {
    const profile = device.activeProfile;
    if (profile !== loadedProfile.value) return;
    const isGeneric = device.support === 'generic';
    const next: Record<number, Record<number, number>> = {
      0: { ...values.value[0] },
      1: { ...values.value[1] },
      2: { ...values.value[2] },
      3: { ...values.value[3] },
    };
    let layer0Changed = false;
    const jobs: SyncJob[] = [];
    for (const [tok, code] of Object.entries(map)) {
      if (isGeneric ? !isKeycodeAllowed(code) : !isWritableKeycode(code)) continue;
      const [lStr, idStr] = tok.split(':');
      const layer = Number(lStr);
      const id = Number(idStr);
      if (isGeneric) {
        if (!Number.isInteger(layer) || layer < 0 || layer >= LAYER_COUNT) continue;
        if (!Number.isInteger(id) || !keyById(id)) continue;
        if (!fresh.has(token(layer, id)) || isCellReadOnly(layer, id)) continue;
      }
      if (next[layer]) next[layer][id] = code;
      if (layer === 0) layer0Changed = true;
      jobs.push(jobFor(layer, id, profile, code));
    }
    if (isGeneric && jobs.length === 0) return;
    // DESIGN v6.45b (MW7-38): set page values BEFORE sync.enqueue so a synchronous queue-gate onDrop put-back is not overwritten.
    values.value = next;
    if (layer0Changed) {
      device.layer0 = device.keys.map((k) => next[0][k.id] ?? 0);
    }
    for (const job of jobs) sync.enqueue(job);
  }

  /** Keys on any layer that hold a factory keycode: this app can never write those back. */
  const factoryKeys = computed<FactoryKey[]>(() => {
    const list: FactoryKey[] = [];
    for (let layer = 0; layer < LAYER_COUNT; layer++) {
      for (const [idStr, code] of Object.entries(values.value[layer] ?? {})) {
        if (BLOCKED_KEYCODES.has(code)) list.push({ layer, id: Number(idStr), code });
      }
    }
    return list;
  });

  /**
   * What assigning a keycode to keys on the active layer would change.
   * If keycode is an Fn-layer switch (F101–F103), higher layers at the same position
   * automatically receive Transparent (0x0001) per reference rule.
   */
  function planKeycode(ids: number[], keycode: number): KeycodePlan {
    const plan: KeycodePlan = { before: {}, after: {}, fnGuarded: false, factoryLost: [], fnBlocked: [], blockedCells: [] };
    const isGeneric = device.support === 'generic';
    if (isGeneric ? !isKeycodeAllowed(keycode) : !isWritableKeycode(keycode)) return plan;
    if (loadedProfile.value !== device.activeProfile || !ids.length) return plan;
    const currentL = activeLayer.value;
    const note = (layer: number, id: number, prev: number, next: number) => {
      plan.before[token(layer, id)] = prev;
      plan.after[token(layer, id)] = next;
      if (!isGeneric && BLOCKED_KEYCODES.has(prev)) plan.factoryLost.push({ layer, id, code: prev });
    };
    for (const id of ids) {
      if (isGeneric) {
        if (!keyById(id)) continue;
        const prev = values.value[currentL]?.[id];
        if (prev === undefined || !fresh.has(token(currentL, id))) continue;
        if (isCellReadOnly(currentL, id)) {
          plan.blockedCells.push({ layer: currentL, id, code: prev });
          continue;
        }
        // U-08: a lower layer holds an Fn switch here: only Transparent may go on this layer (the key is left out).
        const holder = keycode === TRANSPARENT ? null : fnHolderBelow(values.value, currentL, id);
        if (holder) {
          plan.fnBlocked.push({ id, ...holder });
          continue;
        }
        // Fn release rule on generic (DESIGN v6.47): skip key if any higher layer needing 0x0001 is blocked or 0x0001 is unseen.
        if (isFnSwitch(keycode)) {
          let skipKey = false;
          let needsTransparent = false;
          for (let higher = currentL + 1; higher < LAYER_COUNT; higher++) {
            const higherPrev = values.value[higher]?.[id];
            if (higherPrev === undefined || !fresh.has(token(higher, id))) {
              skipKey = true;
            } else if (higherPrev !== TRANSPARENT) {
              if (isCellReadOnly(higher, id)) {
                plan.blockedCells.push({ layer: higher, id, code: higherPrev });
                skipKey = true;
              } else {
                needsTransparent = true;
              }
            }
          }
          if (skipKey || (needsTransparent && !isKeycodeAllowed(TRANSPARENT))) continue;
        }
        if (prev !== keycode) note(currentL, id, prev, keycode);
        if (isFnSwitch(keycode)) {
          for (let higher = currentL + 1; higher < LAYER_COUNT; higher++) {
            const higherPrev = values.value[higher]?.[id] ?? 0;
            if (higherPrev !== TRANSPARENT) {
              note(higher, id, higherPrev, TRANSPARENT);
              plan.fnGuarded = true;
            }
          }
        }
        continue;
      }

      // U-08: a lower layer holds an Fn switch here: only Transparent may go on this layer (the key is left out).
      const holder = keycode === TRANSPARENT ? null : fnHolderBelow(values.value, currentL, id);
      if (holder) {
        plan.fnBlocked.push({ id, ...holder });
        continue;
      }
      const prev = values.value[currentL]?.[id] ?? 0;
      if (prev !== keycode) note(currentL, id, prev, keycode);

      // Fn release rule: higher layers get Transparent (0x0001)
      if (isFnSwitch(keycode)) {
        for (let higher = currentL + 1; higher < LAYER_COUNT; higher++) {
          const higherPrev = values.value[higher]?.[id] ?? 0;
          if (higherPrev !== 0x0001) {
            note(higher, id, higherPrev, 0x0001);
            plan.fnGuarded = true;
          }
        }
      }
    }
    return plan;
  }

  /** Assign a keycode to multiple keys on the active layer (see planKeycode). */
  function applyKeycode(ids: number[], keycode: number): { fnGuarded: boolean; fnBlocked: KeycodePlan['fnBlocked'] } {
    const { before, after, fnGuarded, fnBlocked } = planKeycode(ids, keycode);
    if (!Object.keys(after).length) return { fnGuarded: false, fnBlocked };

    commit(after);
    history.push({
      labelMsg: msg('keymap.editLabel', { n: ids.length }),
      owner: 'keymap',
      undo: () => commit(before),
      redo: () => commit(after),
    });

    return { fnGuarded, fnBlocked };
  }

  /**
   * Read the factory default keycodes for a layer (using current systemMode) and compute diff.
   */
  async function computeDefaultDiff(layer = activeLayer.value): Promise<DefaultDiff> {
    if (loadedProfile.value !== device.activeProfile) throw new Error(tr('keymap.notLoaded'));
    const defaultCodes: Record<number, number> = {};
    let diffCount = 0;
    let skipped = 0;
    const factoryLost: number[] = [];
    const fnBlocked: number[] = [];
    if (device.support === 'generic') {
      const gen = device.connection;
      const eg = epoch.value;
      const profile = device.activeProfile;
      let sys = loadedMode.value;
      if (sys === null) {
        if (device.modeReads === 'no') {
          sys = 0;
        } else {
          const settings = useSettingsStore();
          if (settings.loaded) {
            sys = settings.answered.systemMode ? settings.systemMode : 0;
          } else {
            try {
              sys = await device.withTransport((t) => t.getSystemMode());
            } catch (err) {
              if (gen === device.connection) device.noteModeReadMiss(err);
              sys = 0;
            }
          }
        }
      }
      for (const row of device.rows) {
        if (!device.connected || gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) break;
        let rowCodes: number[];
        try {
          rowCodes = await device.withTransport((t) => t.getDefaultKeymapRow(sys, layer, row));
        } catch {
          continue;
        }
        if (!device.connected || gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) break;
        for (const key of device.keys) {
          if (key.row === row) {
            const defCode = rowCodes[key.col] ?? 0;
            // W3: blocked codes and unseen codes (including any from non-echoed 03 06) are never written.
            if (!isKeycodeAllowed(defCode)) {
              skipped++;
              continue;
            }
            // W3: cells holding a blocked code are read-only on generic (never proposed for overwrite).
            if (isCellReadOnly(layer, key.id)) {
              skipped++;
              continue;
            }
            const cur = values.value[layer]?.[key.id];
            // U-08: a default that would break the Fn release rule is left out, and said in the dialog.
            if (cur !== defCode && breaksFnRule(values.value, layer, key.id, defCode)) {
              fnBlocked.push(key.id);
              continue;
            }
            defaultCodes[key.id] = defCode;
            if (cur !== defCode) diffCount++;
          }
        }
      }
      if (gen === device.connection && eg === epoch.value && device.activeProfile === profile) {
        seenCodesTick.value++;
      }
      return { diffCount, defaultCodes, skipped, factoryLost, fnBlocked, epoch: eg };
    }
    const gen = device.connection;
    const eg = epoch.value;
    const profile = device.activeProfile;
    await device.withTransport(async (t) => {
      const sys = loadedMode.value ?? await t.getSystemMode();
      if (gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) return;
      for (const row of device.rows) {
        const rowCodes = await t.getDefaultKeymapRow(sys, layer, row);
        if (gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) return;
        for (const key of device.keys) {
          if (key.row === row) {
            const defCode = rowCodes[key.col] ?? 0;
            // Factory reset / wireless codes and codes the guard refuses are never written (protocol/safety.ts).
            if (!isWritableKeycode(defCode)) {
              skipped++;
              continue;
            }
            const cur = values.value[layer]?.[key.id];
            // U-08: a default that would break the Fn release rule is left out, and said in the dialog.
            if (cur !== defCode && breaksFnRule(values.value, layer, key.id, defCode)) {
              fnBlocked.push(key.id);
              continue;
            }
            defaultCodes[key.id] = defCode;
            if (cur !== defCode) {
              diffCount++;
              if (cur !== undefined && BLOCKED_KEYCODES.has(cur)) factoryLost.push(key.id);
            }
          }
        }
      }
    });
    if (gen !== device.connection || eg !== epoch.value || device.activeProfile !== profile) {
      throw new Error(tr('keymap.notLoaded'));
    }
    return { diffCount, defaultCodes, skipped, factoryLost, fnBlocked, epoch: eg };
  }

  function isDefaultDiff(x: Record<number, number> | DefaultDiff): x is DefaultDiff {
    return 'defaultCodes' in x && typeof x.defaultCodes === 'object' && x.defaultCodes !== null;
  }

  /** Apply default keymap to the layer (a diff from before a mode change is refused). Returns how many keys were really queued. */
  function applyDefault(layer: number, source: Record<number, number> | DefaultDiff): number {
    if (isDefaultDiff(source) && source.epoch !== undefined && source.epoch !== epoch.value) return 0;
    const defaultCodes = isDefaultDiff(source) ? source.defaultCodes : source;
    if (loadedProfile.value !== device.activeProfile) return 0;
    const isGeneric = device.support === 'generic';
    const before: Record<string, number> = {};
    const after: Record<string, number> = {};
    for (const [idStr, defCode] of Object.entries(defaultCodes)) {
      const id = Number(idStr);
      if (isGeneric) {
        if (!Number.isInteger(layer) || layer < 0 || layer >= LAYER_COUNT) continue;
        if (!Number.isInteger(id) || !keyById(id)) continue;
        const cur = values.value[layer]?.[id];
        if (cur === undefined || !fresh.has(token(layer, id))) continue;
        if (
          cur !== defCode
          && isKeycodeAllowed(defCode)
          && !isCellReadOnly(layer, id)
          && !breaksFnRule(values.value, layer, id, defCode)
        ) {
          before[token(layer, id)] = cur;
          after[token(layer, id)] = defCode;
        }
        continue;
      }
      const cur = values.value[layer]?.[id] ?? 0;
      // the rule again: the other layers may have changed since the dialog opened (U-08)
      if (cur !== defCode && isWritableKeycode(defCode) && !breaksFnRule(values.value, layer, id, defCode)) {
        before[token(layer, id)] = cur;
        after[token(layer, id)] = defCode;
      }
    }
    const n = Object.keys(after).length;
    if (!n) return 0;
    commit(after);
    history.push({
      labelMsg: msg('keymap.restoreDefaultTitle'),
      owner: 'keymap',
      undo: () => commit(before),
      redo: () => commit(after),
    });
    return n;
  }

  return {
    activeLayer, values, defaults, loading, loadedCount, loadError, loadedProfile, loadedMode, epoch,
    factoryKeys, seenCodes, isKeycodeAllowed, keycodeReason, isCellReadOnly, cellReadOnlyReason,
    load, loadDefaults, stopDefaults, forgetBank, reloadForgotten, legendFor, sublabelFor, inheritedKeycode,
    planKeycode, applyKeycode, planDefault, computeDefaultDiff, applyDefault,
  };
});
