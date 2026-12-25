// Global keyboard settings (System mode, Polling rate, RGB sleep, Shake optimization, hardware info).
//
// Write sequence follows the factory driver (reference js/app/profiles.js applyChanges): system mode,
// RGB sleep and shake optimization are written directly — the firmware applies them without a
// `02 02` commit — and verified by read-back. The polling rate is special: the keyboard restarts its
// USB interface right after `02 05 02`, so it is written last, on its own, with nothing sent after it;
// the app then closes the session and reconnects once the keyboard is back.
import { defineStore } from 'pinia';
import { ref, watch } from 'vue';
import { UnsafeCommandError, WriteNotAllowedError } from '../protocol';
import type { Ae64Transport, LightingAreas } from '../protocol';
import { t as tr } from '../i18n/vi';
import { formatMessage, msg } from '../lib/readErrorText';
import type { MessageDesc } from '../lib/readErrorText';
import { useToast } from '../components/ui/toast';
import { useDeviceStore } from './device';
import { useHistoryStore } from './history';
import { useKeymapStore } from './keymap';
import { useSyncStore } from './sync';

const RECONNECT_TIMEOUT_MS = 10_000;
const RECONNECT_STEP_MS = 500;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The keyboard stores profile names as UTF-8 truncated to this many bytes (codec.encodeProfileName). */
export const PROFILE_NAME_MAX_BYTES = 32;

export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Longest prefix of `s` that fits in `maxBytes` of UTF-8, never splitting a character. */
export function truncateUtf8(s: string, maxBytes: number): string {
  let used = 0;
  let out = '';
  for (const ch of s) {
    const n = utf8Bytes(ch);
    if (used + n > maxBytes) break;
    used += n;
    out += ch;
  }
  return out;
}

export type PollingRateState = 'idle' | 'applying' | 'reconnecting' | 'error';

export const useSettingsStore = defineStore('settings', () => {
  const device = useDeviceStore();
  const history = useHistoryStore();
  const sync = useSyncStore();

  const systemMode = ref<number>(0); // 0 = Windows, 1 = macOS
  const pollingRate = ref<number>(0); // 0=8000Hz ... 5=250Hz
  const supportedRates = ref<number[]>([0, 1, 2, 3, 4, 5]);
  const rgbSleep = ref<number>(10); // minutes (0 = disabled / always on)
  const shakeOptimization = ref<boolean>(false);
  const macroSpace = ref<{ count: number; capacity: number }>({ count: 16, capacity: 960 });
  const lightingAreas = ref<LightingAreas | null>(null);
  const pollingState = ref<PollingRateState>('idle');
  const pollingError = ref<string | null>(null);
  /** Rate being applied while pollingState is applying/reconnecting (the UI shows it as pending). */
  const pollingTarget = ref<number | null>(null);

  const loading = ref(false);
  /** True once the values above were read from the connected keyboard (not the built-in defaults). */
  const loaded = ref(false);
  const loadError = ref<string | null>(null);
  /** Per-setting answer flags for generic boards (DESIGN MKB §9.2: answered values shown read-only, unanswered hidden). */
  const answered = ref({
    systemMode: false,
    pollingRate: false,
    rgbSleep: false,
    shakeOptimization: false,
    macroSpace: false,
    lightingAreas: false,
  });
  let loadPromise: Promise<void> | null = null;
  /** Last value of each undoable setting read from the keyboard (load or verify): what a dropped write puts back. */
  const boardValue = new Map<string, unknown>();

  const resetAnswered = (val: boolean) => {
    answered.value = {
      systemMode: val,
      pollingRate: val,
      rgbSleep: val,
      shakeOptimization: val,
      macroSpace: val,
      lightingAreas: val,
    };
  };

  // New connection: the defaults above are not this keyboard's values until load() has run.
  watch(() => device.transport, () => { loaded.value = false; loadError.value = null; resetAnswered(false); boardValue.clear(); });
  // A failed polling change is only worth showing until the keyboard is connected again.
  watch(() => device.connected, (c) => {
    if (c && pollingState.value === 'error') { pollingState.value = 'idle'; pollingError.value = null; }
  });

  /** Record a system mode read from the keyboard (without overwriting a mode pick still queued in the app). */
  function adoptKeyboardMode(m: number): void {
    boardValue.set('systemMode', m);
    if (!sync.hasPending('settings:systemMode')) systemMode.value = m;
    if (loaded.value && !answered.value.systemMode) answered.value = { ...answered.value, systemMode: true };
  }
  if (device.keyboardMode !== null) adoptKeyboardMode(device.keyboardMode);

  async function load(): Promise<void> {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      loading.value = true;
      loaded.value = false;
      loadError.value = null;
      resetAnswered(false);
      try {
        if (device.support === 'generic') {
          const conn = device.connection;
          const next = {
            systemMode: false,
            pollingRate: false,
            rgbSleep: false,
            shakeOptimization: false,
            macroSpace: false,
            lightingAreas: false,
          };
          // Each optional read uses its own withTransport so a TO1 liveness check triggered on the 3rd miss settles before the next read.
          const tryRead = async <T>(fn: (t: Ae64Transport) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; err: unknown }> => {
            if (!device.connected || device.connection !== conn) return { ok: false, err: null };
            try {
              return { ok: true, value: await device.withTransport(fn) };
            } catch (err) {
              return { ok: false, err };
            }
          };
          let modeMoved: number | null = null;
          let modeFrom: number | null = null;
          if (device.modeReads !== 'no') {
            modeFrom = device.keyboardMode;
            const sys = await tryRead((t) => t.getSystemMode());
            if (!device.connected || device.connection !== conn) return;
            if (sys.ok) {
              next.systemMode = true;
              if (device.noteKeyboardMode(sys.value)) modeMoved = sys.value;
              else if (modeFrom !== null) adoptKeyboardMode(sys.value);
            } else {
              device.noteModeReadMiss(sys.err);
            }
          }
          if (!device.connected || device.connection !== conn) return;
          let gotRates = false;
          const rates = await tryRead((t) => t.getPollingRates());
          if (rates.ok && rates.value.length) {
            supportedRates.value = rates.value;
            gotRates = true;
          }
          if (!device.connected || device.connection !== conn) return;
          const rate = await tryRead((t) => t.getPollingRate());
          if (rate.ok) {
            pollingRate.value = rate.value;
            next.pollingRate = true;
            if (!gotRates) supportedRates.value = [pollingRate.value];
            else if (!supportedRates.value.includes(pollingRate.value)) supportedRates.value = [...supportedRates.value, pollingRate.value];
          }
          if (!device.connected || device.connection !== conn) return;
          const sleepMin = await tryRead((t) => t.getRgbSleep());
          if (sleepMin.ok) { rgbSleep.value = sleepMin.value; boardValue.set('rgbSleep', sleepMin.value); next.rgbSleep = true; }
          if (!device.connected || device.connection !== conn) return;
          const shake = await tryRead((t) => t.getShakeOptimization());
          if (shake.ok) { shakeOptimization.value = shake.value; boardValue.set('shakeOptimization', shake.value); next.shakeOptimization = true; }
          if (!device.connected || device.connection !== conn) return;
          const macro = await tryRead((t) => t.getMacroSpace());
          if (macro.ok) { macroSpace.value = macro.value; next.macroSpace = true; }
          if (!device.connected || device.connection !== conn) return;
          const areas = await tryRead((t) => t.getLightingAreas());
          if (areas.ok) { lightingAreas.value = areas.value; next.lightingAreas = true; }
          if (!device.connected || device.connection !== conn) return;
          answered.value = next;
          loaded.value = true;
          if (modeMoved !== null) await device.followKeyboardMode(modeMoved, 0, { from: modeFrom });
          return;
        }

        const conn = device.connection;
        let sys = 0;
        let modeFrom: number | null = null;
        let modeMoved = false;
        await device.withTransport(async (t) => {
          modeFrom = device.keyboardMode;
          sys = await t.getSystemMode();
          if (!device.connected || device.connection !== conn) return;
          modeMoved = device.noteKeyboardMode(sys);
          try {
            const rates = await t.getPollingRates();
            if (rates.length) supportedRates.value = rates;
          } catch {
            supportedRates.value = [0, 1, 2, 3, 4, 5];
          }
          pollingRate.value = await t.getPollingRate();
          rgbSleep.value = await t.getRgbSleep();
          shakeOptimization.value = await t.getShakeOptimization();
          macroSpace.value = await t.getMacroSpace();
          lightingAreas.value = await t.getLightingAreas();
        });
        if (!device.connected || device.connection !== conn) return;
        if (!modeMoved && modeFrom !== null) adoptKeyboardMode(sys);
        boardValue.set('rgbSleep', rgbSleep.value);
        boardValue.set('shakeOptimization', shakeOptimization.value);
        resetAnswered(true);
        loaded.value = true;
        if (modeMoved) await device.followKeyboardMode(sys, 0, { from: modeFrom });
      } catch (err) {
        loadError.value = err instanceof Error ? err.message : String(err);
      } finally {
        loading.value = false;
        loadPromise = null;
      }
    })();
    return loadPromise;
  }

  /** One undoable global setting: optimistic state, a sync job without commit, read-back verify. */
  function setting<T>(
    key: string,
    labelMsg: MessageDesc,
    state: { value: T },
    write: (t: Ae64Transport, v: T) => Promise<void>,
    read: (t: Ae64Transport) => Promise<T>,
    opts?: { generic?: { kind: 'rgbSleep'; target: string }; bankSwitch?: boolean; historyOwner?: string },
  ) {
    function apply(v: T): void {
      const beforeFallback = state.value;
      state.value = v;
      const isBankSwitch = Boolean(opts?.bankSwitch && device.support !== 'generic');
      const genericFields = opts?.generic && device.support === 'generic'
        ? {
          kind: opts.generic.kind,
          atOnce: true,
          targets: () => [{
            target: opts.generic!.target,
            before: boardValue.has(key) ? boardValue.get(key) : beforeFallback,
          }],
        }
        : {};
      sync.enqueue({
        key: `settings:${key}`,
        labelMsg,
        get label() { return formatMessage(labelMsg); },
        ...(isBankSwitch ? { last: true as const } : {}),
        ...genericFields,
        write: async (t) => {
          if (!isBankSwitch) { await write(t, v); return; }
          const conn = device.connection;
          const keymap = useKeymapStore();
          keymap.forgetBank();
          device.forgetKeyboardMode();
          try {
            await write(t, v);
          } catch (err) {
            if (device.connection === conn && device.transport === t && device.connected && t.connected) {
              keymap.forgetBank();
              void keymap.reloadForgotten(true); // the board may have switched all the same: layer 0 must be read again too
            }
            throw err;
          }
        },
        verify: async (t) => {
          if (!isBankSwitch) {
            const got = await read(t);
            boardValue.set(key, got);
            state.value = got;
            return got === v;
          }
          const conn = device.connection;
          const stillSame = () => device.connection === conn && device.transport === t && device.connected && t.connected;
          const keymap = useKeymapStore();
          let got: T;
          try {
            got = await read(t);
          } catch (err) {
            if (stillSame()) {
              keymap.forgetBank();
              void keymap.reloadForgotten(true); // the board may have switched all the same: layer 0 must be read again too
            }
            throw err;
          }
          if (!stillSame()) return false;
          device.forgetKeyboardMode();
          device.noteKeyboardMode(got as number);
          keymap.forgetBank();
          // Edits made on the old mode's keymap while the switch was being written never go into the new one; say so.
          const lost = sync.dropKeymap();
          if (lost > 0) {
            const mode = msg(got === 1 ? 'settings.systemModeMac' : 'settings.systemModeWin');
            useToast().show(formatMessage(msg('device.keyboardModeDropped', { mode, k: lost })), 'warn', 8000);
          }
          try {
            await device.readLayer0(t);
          } catch {
            if (stillSame()) device.setLayer0([]);
          }
          if (!stillSame()) return false;
          void keymap.reloadForgotten();
          return got === v;
        },
        // Not saved: show what the keyboard really has, unless a newer change is already showing.
        onDrop: () => {
          if (state.value !== v) return;
          if (boardValue.has(key)) state.value = boardValue.get(key) as T;
          else loaded.value = false; // never read: the Settings page reloads
        },
      });
    }
    return (v: T): void => {
      const prev = state.value;
      if (prev === v) return;
      apply(v);
      history.push({
        labelMsg,
        ...(opts?.historyOwner ? { owner: opts.historyOwner } : {}),
        undo: () => apply(prev),
        redo: () => apply(v),
      });
    };
  }

  const setSystemMode = setting('systemMode', msg('settings.systemMode'), systemMode,
    (t, v) => t.setSystemMode(v), (t) => t.getSystemMode(), { bankSwitch: true, historyOwner: 'systemMode' });
  const setRgbSleep = setting('rgbSleep', msg('settings.rgbSleep'), rgbSleep,
    (t, v) => t.setRgbSleep(v), (t) => t.getRgbSleep(), { generic: { kind: 'rgbSleep', target: 'rgbSleep' } });
  const setShakeOptimization = setting('shakeOptimization', msg('settings.shakeOptimization'), shakeOptimization,
    (t, v) => t.setShakeOptimization(v), (t) => t.getShakeOptimization());

  /**
   * Change the polling rate. Not undoable and not queued: pending writes are flushed first, then
   * `02 05 02` is the last command of the session. The keyboard re-enumerates; we close and reconnect.
   */
  async function setPollingRate(rate: number): Promise<void> {
    if (rate === pollingRate.value || pollingState.value === 'applying' || pollingState.value === 'reconnecting') return;
    if (!supportedRates.value.includes(rate)) return;
    pollingError.value = null;
    pollingTarget.value = rate;
    pollingState.value = 'applying';
    try {
      await sync.flush();
      if (sync.state === 'error') throw new Error(sync.lastError ?? tr('sync.error'));
      const isDemo = device.demo;
      // The reply may or may not arrive before the USB restart; either way nothing else is sent.
      await device.withTransport((t) => t.setPollingRate(rate), { exclusive: true }).catch((err: unknown) => {
        // Refused before anything was sent (safety guard, read-only board): nothing to reconnect.
        if (isDemo || err instanceof UnsafeCommandError || err instanceof WriteNotAllowedError) throw err;
        // Otherwise the USB restart may have beaten the reply: carry on and reconnect.
      });
      if (isDemo) {
        pollingRate.value = await device.withTransport((t) => t.getPollingRate());
        pollingState.value = 'idle';
        return;
      }
      pollingState.value = 'reconnecting';
      await device.disconnect({ flush: false });
      const until = Date.now() + RECONNECT_TIMEOUT_MS;
      await sleep(1000);
      while (Date.now() < until) {
        if (await device.tryAutoReconnect()) break;
        await sleep(RECONNECT_STEP_MS);
      }
      if (!device.connected) throw new Error(tr('settings.pollingReconnectFailed'));
      await load();
      pollingState.value = pollingRate.value === rate ? 'idle' : 'error';
      if (pollingState.value === 'error') pollingError.value = tr('sync.verifyFailed', { labels: tr('settings.pollingRate') });
    } catch (err) {
      pollingState.value = 'error';
      pollingError.value = err instanceof Error ? err.message : String(err);
    } finally {
      pollingTarget.value = null;
    }
  }

  return {
    systemMode, pollingRate, supportedRates, rgbSleep, shakeOptimization, macroSpace, lightingAreas,
    pollingState, pollingError, pollingTarget, answered,
    loading, loaded, loadError, load, adoptKeyboardMode, setSystemMode, setPollingRate, setRgbSleep, setShakeOptimization,
  };
});
