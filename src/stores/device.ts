// Connection, device identity, profiles, physical layout and live layer-0 legends.
import { defineStore, getActivePinia } from 'pinia';
import { computed, markRaw, ref, shallowRef } from 'vue';
import {
  FAMILY, FIRMWARE_ROWS, GENERIC_ROWS, NoDeviceSelectedError, PHYSICAL_KEYS, TransportTimeoutError, VENDOR_ID,
  buildGenericLayout, classify, connectHid, createMockTransport, genericDisplayName, hasReceiverCollection,
  isAe64, keycodeLabel, keysFromLayoutStyles, matchesPlatform, modelName as modelLabel, modelOf,
  reconnectGrantedHid, rememberDevice, webHidAvailable,
} from '../protocol';
import { isDemoSeed, type DemoSeed } from '../protocol/mock';
import type {
  Ae64Transport, DeviceInfo, FeatureBitmap, PacketLogEntry, PhysicalKey, ProtocolVersion,
  RefusalReason, SupportLevel, SwitchKind, SwitchListFact, TransportIdentity,
} from '../protocol';
import { storedProfileName, type LayoutStyleEntry } from '../protocol/codec';
import type { GenericMockName, GenericMockOptions } from '../protocol/mockGeneric';
import { t as tr } from '../i18n/vi';
import { locale } from '../i18n/locale';
import { useToast } from '../components/ui/toast';
import { recoveryToastAction } from '../lib/mkbwRoute';
import { formatMessage, msg } from '../lib/readErrorText';
import { useCalibrationStore } from './calibration';
import { useHistoryStore } from './history';
import { useKeymapStore } from './keymap';
import { useSettingsStore } from './settings';
import { isReported, ReportedError, useSyncStore, type BatchOutcome, type SyncJob } from './sync';
import { useFirmwareStore } from './firmware';
import { useMkbwStore } from './mkbw';
import { useSwitchFetchStore } from './switchFetch';
import { BaseTransport, GenericIdentityChangedError, NoEchoError } from '../protocol/client';
import type { WriteKind } from '../protocol/genericWrite';
import { TabLockedError } from '../protocol/tabLock';
import { clearCalibrationFlag, readCalibrationFlag } from '../data/calibrationFlag';
import { leaveTakenOver } from '../composables/leaveGate';
import { FIRMWARE_UI_HIDDEN } from '../config/firmwareUi';

export type DeviceStatus = 'idle' | 'connecting' | 'connected' | 'error';

/** USB facts of the last refused non-AE64 connect (DESIGN MKB §5.4: "Sao chép thông tin thiết bị"). */
export interface ConnectRefusal {
  reason: RefusalReason;
  identity: TransportIdentity;
  version?: ProtocolVersion;
}

/** Per-feature unknown / note flags collected during a generic connect (DESIGN MKB §5.2, §8). */
export interface GenericUnknown {
  features: boolean;
  profiles: boolean;
  rtPrecision: boolean;
  missingLayoutRows: number[];
  layoutPadding: number[];
  layoutOverlap: boolean;
}

const emptyUnknown = (): GenericUnknown => ({
  features: false,
  profiles: false,
  rtPrecision: false,
  missingLayoutRows: [],
  layoutPadding: [],
  layoutOverlap: false,
});

/** Consecutive read timeouts that close a generic connection after the gates (DESIGN MKB §5.2). */
const GENERIC_TIMEOUT_LIMIT = 3;
const TIMEOUT_LIMIT_EXCEEDED = Symbol('genericTimeoutLimit');
/** Short one-shot timeout for the generic `02 07 00` switch list probe; never retried and never counts toward liveness. */
const SWITCH_LIST_TIMEOUT_MS = 500;

const PACKET_LOG_SIZE = 200;
const LATENCY_REFRESH_MS = 250;
const PACKET_SEQ_MS = 250;
/** While connected and idle the keyboard's active profile is read this often (its P1–P4 keys switch it without telling the app). */
export const PROFILE_POLL_MS = 2000;

/**
 * Packets of a poll that the log collapses into one entry while they repeat (both the request and its reply):
 * 'travel' = live-travel axis read `04 03 …` (FAMILY.PERFORMANCE, command 0x03); 'profile' = the idle active-profile
 * (`02 03 01`) and system-mode (`02 04 01`) reads; null for anything else.
 */
export function pollKind(bytes: Uint8Array | number[]): 'travel' | 'profile' | null {
  if (bytes[0] === 0x04 && bytes[1] === 0x03) return 'travel';
  if (bytes[0] === 0x02 && ((bytes[1] === 0x03 && bytes[2] === 0x01) || (bytes[1] === 0x04 && bytes[2] === 0x01))) return 'profile';
  return null;
}

const DEMO_MODEL_KEY = 'ae64.demoModel';

const allowedDemoSeed = (m: DemoSeed): DemoSeed => (FIRMWARE_UI_HIDDEN && m === 'pro-xinput' ? 'pro' : m);

/** The keyboard of the last demo session (a UI pref); anything unreadable is 'max'. */
function readDemoModel(): DemoSeed {
  try {
    const v = localStorage.getItem(DEMO_MODEL_KEY);
    if (!isDemoSeed(v)) return 'max';
    return allowedDemoSeed(v);
  } catch {
    return 'max';
  }
}

function writeDemoModel(m: DemoSeed): void {
  try {
    localStorage.setItem(DEMO_MODEL_KEY, m);
  } catch {
    // storage unavailable: the next demo starts as Max
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const useDeviceStore = defineStore('device', () => {
  const transport = shallowRef<Ae64Transport | null>(null);
  const status = ref<DeviceStatus>('idle');
  const error = ref<string | null>(null);
  const info = ref<DeviceInfo | null>(null);
  const version = ref<ProtocolVersion | null>(null);
  const features = ref<FeatureBitmap | null>(null);
  /** Connection support level (DESIGN MKB §3.2–§3.3); mirrors `transport.support`. */
  const support = ref<SupportLevel | undefined>(undefined);
  /** Firmware rows active on this connection: FIRMWARE_ROWS (1–5) on AE64 kinds; sorted present rows (0–5) on generic (DESIGN MKB §8.7). */
  const rows = ref<readonly number[]>([...FIRMWARE_ROWS]);
  /** Last refused non-AE64 connect (§5.4), kept while `status === 'error'` so the error panel can copy USB facts. */
  const refusal = ref<ConnectRefusal | null>(null);
  /** Per-feature unknown / layout notes from generic init (§5.2, §8). */
  const unknown = ref<GenericUnknown>(emptyUnknown());
  /** Result of the one-shot generic `02 07 00` switch list read; null on AE64 kinds and when disconnected. */
  const switchList = ref<SwitchListFact | null>(null);
  const switchKind = computed<SwitchKind | null>(() => switchList.value?.kind ?? null);
  const boardAllowed = ref(false);
  const demo = ref(false);
  /** W-11: the last real connection was refused because the keyboard is open in another tab or window of the app. */
  const otherTab = ref(false);
  /**
   * W-12: the previous page left this keyboard calibrating and the stop sent at connect failed: writes stay refused (the
   * transport's calibration lock) until "Try again" gets a stop answered.
   */
  const staleCalibration = ref(false);
  /** The keyboard the demo emulates ('pro-xinput': a Pro with the experimental gamepad firmware); null when not a demo. */
  const demoSeed = ref<DemoSeed | null>(null);
  const keys = shallowRef<PhysicalKey[]>(PHYSICAL_KEYS.map((k) => ({ ...k })));
  const profileCount = ref(0);
  const activeProfile = ref(0);
  /** Last Windows/macOS system mode confirmed by a `02 04 01` read on this connection (null: unknown). Never a queued app pick. */
  const keyboardMode = ref<number | null>(null);
  /** Whether this connection answers `02 04 01`; `'no'` only on a generic keyboard whose first read missed. */
  const modeReads = ref<'unknown' | 'yes' | 'no'>('unknown');
  const profileNames = ref<string[]>([]);
  const rtPrecision = ref(0.001);

  /** Layer-0 keycode per PhysicalKey.id for the active profile (drives keycap legends). */
  const layer0 = shallowRef<number[]>([]);
  /**
   * Key ids whose layer-0 code was never read: their row did not answer at connect (other keyboards only), so `layer0` holds
   * a stand-in 0 for them. A key that really sends nothing is not in here. Empty again after any full read of the layer.
   */
  const layer0Unread = shallowRef<ReadonlySet<number>>(new Set());
  /** Adopts codes for the whole layer; `unread` names the keys among them that were not read. */
  function setLayer0(codes: number[], unread: Iterable<number> = []): void {
    layer0Unread.value = new Set(unread);
    layer0.value = codes;
  }
  /** One key's code read back from the keyboard. Nothing to patch while the layer itself is not read. */
  function noteLayer0Key(id: number, code: number): void {
    if (layer0.value.length !== keys.value.length) return;
    const next = [...layer0.value];
    next[id] = code;
    const unread = new Set(layer0Unread.value);
    unread.delete(id);
    setLayer0(next, unread);
  }
  const latencyMs = ref(0);
  /**
   * Bumped on every new connection (also demo ↔ real and the reconnect after a polling-rate change).
   * Stores holding per-profile data watch it and drop their cache: data read from another keyboard must
   * never be shown, or written back, as this one's.
   */
  const connection = ref(0);
  /** Bumped at most every PACKET_SEQ_MS while the packet log is watched and has new packets (the ring itself is not reactive). */
  const packetSeq = ref(0);
  /** Bumped every LATENCY_REFRESH_MS while connected so views of `transport.stats` re-read it. */
  const statsTick = ref(0);
  /** Bumped whenever `t.addressFailures` grows on a generic connection so MKB-W re-checks WR10/WR1b immediately (DESIGN §14.7 S2F-1). */
  const addressFailureTick = ref(0);
  let lastAddressFailureCount = 0;
  /** > 0 while an exclusive job runs; pollers (live travel, LED preview) pause while true. */
  const exclusiveCount = ref(0);
  const exclusiveActive = computed(() => exclusiveCount.value > 0);
  const connected = computed(() => status.value === 'connected');
  /** Max or Pro (AE64 kinds only, DESIGN MKB §3.4): from the board ID in 01 02, until it is read from the transport's USB product ID. */
  const model = computed(() => {
    if (support.value === 'ae64' || support.value === 'ae64-unlisted') {
      return modelOf({ boardIdHex: info.value?.boardIdHex, productId: transport.value?.productId });
    }
    if (support.value === undefined && transport.value && isAe64(transport.value.identity)) {
      return modelOf({ boardIdHex: info.value?.boardIdHex, productId: transport.value?.productId });
    }
    return null;
  });
  const modelName = computed(() => (model.value ? modelLabel(model.value) : null));
  /** Shown name (DESIGN MKB §7): app name when disconnected; AE64 kinds keep DeviceCard's expression; generic uses the public name table / raw productName / VID:PID. */
  const displayName = computed(() => {
    const t = transport.value;
    if (!t) return tr('app.name');
    if (support.value === 'generic' || !isAe64(t.identity)) {
      return genericDisplayName(t.identity, info.value?.boardIdHex, locale.value);
    }
    return modelName.value ?? (t.productName || 'AE64');
  });
  const hidAvailable = webHidAvailable();

  /** Fixed-size ring of the newest packets, written without touching reactive state. */
  const packetRing: (PacketLogEntry | undefined)[] = markRaw(new Array(PACKET_LOG_SIZE).fill(undefined));
  let packetHead = 0;
  let packetCount = 0;
  /** The open row of each poll kind: a poll continues it while only poll rows came after it (any other packet closes both). */
  let pollRows: Record<'travel' | 'profile', PacketLogEntry | null> = { travel: null, profile: null };
  const profileListeners = new Set<() => void>();
  let detach: (() => void)[] = [];
  /** Pages that show the packet log; the timer behind `packetSeq` only runs while > 0. */
  let packetWatchers = 0;
  let packetTimer: ReturnType<typeof setInterval> | null = null;
  let packetsDirty = false;
  let latencyTimer: ReturnType<typeof setInterval> | null = null;
  let profileTimer: ReturnType<typeof setInterval> | null = null;
  /** Names of the exclusive jobs running now that gave one (a refused profile switch says what it waits for). */
  const busyWith: string[] = [];
  /**
   * Bumped on every reset: an exclusive job that started on an earlier connection must not decrement the
   * count of the current one (reset() zeroes it while that job may still be unwinding).
   */
  let session = 0;
  /** Consecutive read timeouts on a generic connection after G4 (resets on any answered read). */
  let consecutiveTimeouts = 0;
  let lastStatsRequests = 0;
  let lastStatsTimeouts = 0;
  /** Transport currently running the one-shot `02 07 00` probe: its timeout resyncs `lastStatsTimeouts` without counting. */
  let probingSwitchList: Ae64Transport | null = null;
  let pendingTimeoutClose: { t: Ae64Transport; promise: Promise<void> } | null = null;
  let livenessCheck: { t: Ae64Transport; promise: Promise<void>; token: object } | null = null;
  /** Generic profile-poll consecutive timeout count and per-connection stop flag (TO1, DESIGN MKB §5.2). */
  let profilePollMisses = 0;
  let profilePollStopped = false;
  let detachProfileFocus: (() => void) | null = null;

  const activeProfileName = computed(() => (
    support.value === 'generic' && unknown.value.profiles
      ? tr('mkb.common.unknown')
      : profileNames.value[activeProfile.value] ?? `Profile ${activeProfile.value + 1}`
  ));

  function legend(key: PhysicalKey): string {
    const code = layer0.value[key.id];
    if (code === undefined) return key.name;
    if (support.value === 'generic') {
      if (code === 0) return key.name;
      const lbl = keycodeLabel(code);
      return lbl.group === 'unknown' ? key.name : lbl.label;
    }
    return keycodeLabel(code).label;
  }

  function resetTimeoutTracker(t?: Ae64Transport | null): void {
    consecutiveTimeouts = 0;
    lastStatsRequests = t?.stats.requests ?? 0;
    lastStatsTimeouts = t?.stats.timeouts ?? 0;
    probingSwitchList = null;
    livenessCheck = null;
  }

  function hasIdentityChanged(t: Ae64Transport): boolean {
    return t instanceof BaseTransport && t.identityChanged;
  }

  /**
   * Single KS3g / S2B-3 close helper: acts ONLY when `mine === session && transport.value === t`,
   * so a late check on an old drifted transport can never reset a newer connection.
   */
  async function closeIfIdentityChanged(t: Ae64Transport, mine: number, err?: unknown): Promise<boolean> {
    if (!(err instanceof GenericIdentityChangedError) && !hasIdentityChanged(t)) return false;
    if (mine !== session || transport.value !== t) return false;
    await closeAfterTimeouts(t);
    return true;
  }

  /** Closes a generic connection after GENERIC_TIMEOUT_LIMIT timeouts in a row (DESIGN MKB §5.2). */
  function closeAfterTimeouts(t: Ae64Transport): Promise<void> {
    if (pendingTimeoutClose?.t === t) return pendingTimeoutClose.promise;
    const identity = t.identity;
    const board = info.value?.boardIdHex;
    const ver = version.value;
    const name = genericDisplayName(identity, board, locale.value);
    reset();
    status.value = 'error';
    error.value = tr('error.protocolUnknown', { name });
    refusal.value = { reason: 'protocol', identity, ...(ver ? { version: ver } : {}) };
    const promise = t.close().catch(() => undefined).finally(() => {
      if (pendingTimeoutClose?.t === t) pendingTimeoutClose = null;
    });
    pendingTimeoutClose = { t, promise };
    return promise;
  }

  /**
   * Post-connect TO1 liveness check (DESIGN MKB §5.2): send one raw `01 02` through the normal queue and parse
   * only board ID and run mode (never classify / setSupport / AE64 derivation / boardAllowed / device.info).
   * Only one check runs in flight at a time.
   */
  function checkGenericLiveness(t: Ae64Transport): Promise<void> {
    if (livenessCheck?.t === t) return livenessCheck.promise;
    const mine = session;
    const expectedBoardHex = info.value?.boardIdHex.toLowerCase();
    const token = {};
    const promise = (async () => {
      try {
        let alive = false;
        try {
          const reply = await t.raw([FAMILY.DEVICE, 0x02]);
          if (mine !== session || transport.value !== t) return;
          if (reply.length >= 17) {
            const boardId = ((reply[4] << 24) | (reply[5] << 16) | (reply[6] << 8) | reply[7]) >>> 0;
            const boardIdHex = boardId.toString(16).padStart(8, '0');
            const runMode = reply[16];
            alive = runMode === 0 && expectedBoardHex !== undefined && boardIdHex === expectedBoardHex;
          }
        } catch {
          alive = false;
        }
        if (await closeIfIdentityChanged(t, mine)) return;
        if (mine !== session || transport.value !== t) return;
        if (alive) {
          consecutiveTimeouts = 0;
          lastStatsRequests = t.stats.requests;
          lastStatsTimeouts = t.stats.timeouts;
          return;
        }
        await closeAfterTimeouts(t);
      } finally {
        if (livenessCheck?.token === token) livenessCheck = null;
      }
    })();
    livenessCheck = { t, promise, token };
    return promise;
  }

  /** `what`: for an exclusive job, its name in "Running {what}" (a profile switch refused meanwhile). */
  async function withTransport<T>(fn: (t: Ae64Transport) => Promise<T>, opts: { exclusive?: boolean; what?: string } = {}): Promise<T> {
    const t = transport.value;
    if (!t || status.value !== 'connected') throw new Error(tr('error.notConnected'));
    const mine = session;
    if (hasIdentityChanged(t)) {
      await closeIfIdentityChanged(t, mine);
      throw new Error(tr('error.notConnected'));
    }
    if (livenessCheck?.t === t) {
      await livenessCheck.promise;
      if (mine !== session || transport.value !== t || status.value !== 'connected') throw new Error(tr('error.notConnected'));
    }
    if (opts.exclusive) exclusiveCount.value++;
    const what = opts.exclusive ? opts.what : undefined;
    if (what) busyWith.push(what);
    let identityErr: GenericIdentityChangedError | null = null;
    try {
      // trackGenericIn is the only place that counts generic timeouts (answers reset it, timeouts add to it).
      return await fn(t);
    } catch (err) {
      if (err instanceof GenericIdentityChangedError) identityErr = err;
      throw err;
    } finally {
      // KS3d–KS3g / S2B-3: close once via closeAfterTimeouts only if this session & transport are still live.
      // Awaited only when marked, so an unmarked call (every AE64 call) keeps its old timing.
      if (identityErr || hasIdentityChanged(t)) await closeIfIdentityChanged(t, mine, identityErr);
      if (livenessCheck?.t === t) await livenessCheck.promise;
      if (pendingTimeoutClose?.t === t) await pendingTimeoutClose.promise;
      if (mine === session && transport.value === t && t instanceof BaseTransport && t.addressFailures.size !== lastAddressFailureCount) {
        lastAddressFailureCount = t.addressFailures.size;
        addressFailureTick.value++;
      }
      if (opts.exclusive && mine === session) exclusiveCount.value = Math.max(0, exclusiveCount.value - 1);
      if (what && mine === session) {
        const i = busyWith.lastIndexOf(what);
        if (i >= 0) busyWith.splice(i, 1);
      }
    }
  }

  /** True while the keyboard is (or may still be) in calibration mode: only "stop calibration" may be written. */
  function calibrationLocked(): boolean {
    return transport.value?.calibrationLocked ?? false;
  }

  /** Calibration is running or the keyboard may still be in calibration mode: the user may not leave it (nothing here ever stops it). */
  function calibrationBusy(): boolean {
    return useCalibrationStore().phase !== 'idle' || calibrationLocked();
  }

  function onProfileChanged(cb: () => void): () => void {
    profileListeners.add(cb);
    return () => profileListeners.delete(cb);
  }

  async function readLayer0(t: Ae64Transport): Promise<void> {
    const mine = session;
    const map = new Map<number, number[]>();
    for (const row of rows.value) {
      const rowCodes = await t.getKeymapRow(0, row);
      if (mine !== session || transport.value !== t) return;
      map.set(row, rowCodes);
    }
    if (mine !== session || transport.value !== t) return;
    setLayer0(keys.value.map((k) => map.get(k.row)?.[k.col] ?? 0));
  }

  async function refreshLayer0(): Promise<void> {
    await withTransport(readLayer0);
  }

  async function readProfiles(t: Ae64Transport): Promise<void> {
    profileCount.value = await t.getProfileCount();
    activeProfile.value = await t.getActiveProfile();
    const names: string[] = [];
    for (let i = 0; i < profileCount.value; i++) names.push((await t.getProfileName(i)) || `Profile ${i + 1}`);
    profileNames.value = names;
  }

  /** Updates the generic 3-consecutive-timeout counter on every `in` packet, including grouped poll replies. */
  function trackGenericIn(): void {
    const cur = transport.value;
    if (!cur || cur.support !== 'generic') return;
    if (cur.stats.requests > lastStatsRequests) {
      lastStatsRequests = cur.stats.requests;
      if (!livenessCheck || livenessCheck.t !== cur) consecutiveTimeouts = 0;
    } else if (cur.stats.timeouts > lastStatsTimeouts) {
      lastStatsTimeouts = cur.stats.timeouts;
      if (probingSwitchList === cur) return;
      consecutiveTimeouts++;
      if (consecutiveTimeouts >= GENERIC_TIMEOUT_LIMIT && status.value === 'connected') {
        void checkGenericLiveness(cur);
      }
    }
  }

  /** `bytes` is the transport's buffer: nothing is allocated for a grouped poll, a stored row gets its own copy. */
  function handlePacket(dir: 'out' | 'in', bytes: Uint8Array, note?: string): void {
    if (dir === 'in') trackGenericIn();
    packetsDirty = true;
    const t = Date.now();
    const kind = pollKind(bytes);
    if (kind) {
      // The live view polls travel and the idle check polls the profile at the same time: each continues its own row.
      const open = pollRows[kind];
      if (open?.repeat !== undefined) {
        open.repeat++;
        open.tEnd = t;
        return;
      }
      pollRows[kind] = packetRing[packetHead] = { t, dir, bytes: Array.from(bytes), note, repeat: 1, tEnd: t };
    } else {
      packetRing[packetHead] = { t, dir, bytes: Array.from(bytes), note };
      pollRows = { travel: null, profile: null };
    }
    packetHead = (packetHead + 1) % PACKET_LOG_SIZE;
    if (packetCount < PACKET_LOG_SIZE) packetCount++;
  }

  /** The recorded packets of this connection, oldest → newest (a collapsed poll group is one entry; `repeat` is live, copy it to freeze). */
  function packetEntries(): PacketLogEntry[] {
    const out: PacketLogEntry[] = [];
    const start = (packetHead - packetCount + PACKET_LOG_SIZE) % PACKET_LOG_SIZE;
    for (let i = 0; i < packetCount; i++) out.push(packetRing[(start + i) % PACKET_LOG_SIZE]!);
    return out;
  }

  function clearPackets(): void {
    packetRing.fill(undefined);
    packetHead = 0;
    packetCount = 0;
    pollRows = { travel: null, profile: null };
    packetsDirty = false;
  }

  function flushPackets(): void {
    if (!packetsDirty) return;
    packetsDirty = false;
    packetSeq.value++;
  }

  /** Let a page show the packet log: bumps `packetSeq` at most every PACKET_SEQ_MS while packets arrive. Returns the remover. */
  function watchPackets(): () => void {
    packetWatchers++;
    if (!packetTimer) packetTimer = setInterval(flushPackets, PACKET_SEQ_MS);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      packetWatchers--;
      if (packetWatchers === 0) {
        if (packetTimer) clearInterval(packetTimer);
        packetTimer = null;
        flushPackets();
      }
    };
  }

  /** Forget the connection. Returns how many unsaved edits were dropped. */
  function reset(): number {
    session++;
    detach.forEach((fn) => fn());
    detach = [];
    if (latencyTimer) clearInterval(latencyTimer);
    latencyTimer = null;
    if (profileTimer) clearInterval(profileTimer);
    profileTimer = null;
    profilePollMisses = 0;
    profilePollStopped = false;
    detachProfileFocus = null;
    busyWith.length = 0;
    transport.value = null;
    info.value = null;
    version.value = null;
    features.value = null;
    support.value = undefined;
    rows.value = [...FIRMWARE_ROWS];
    refusal.value = null;
    unknown.value = emptyUnknown();
    switchList.value = null;
    boardAllowed.value = false;
    demo.value = false;
    demoSeed.value = null;
    staleCalibration.value = false;
    keys.value = PHYSICAL_KEYS.map((k) => ({ ...k }));
    profileCount.value = 0;
    activeProfile.value = 0;
    keyboardMode.value = null;
    modeReads.value = 'unknown';
    rtPrecision.value = 0.001;
    setLayer0([]);
    profileNames.value = [];
    exclusiveCount.value = 0;
    lastAddressFailureCount = 0;
    resetTimeoutTracker();
    const lost = useSyncStore().reset();
    useHistoryStore().clear();
    return lost;
  }

  /** Clean refusal of a non-AE64 device (DESIGN MKB §5.1, §5.3, §5.4): close, record USB facts, no unhandled throw. */
  async function refuse(t: Ae64Transport, reason: RefusalReason, msg: string, ver?: ProtocolVersion): Promise<void> {
    const identity = t.identity;
    reset();
    await t.close().catch(() => undefined);
    status.value = 'error';
    error.value = msg;
    refusal.value = { reason, identity, ...(ver ? { version: ver } : {}) };
  }

  /** Gates G0–G4 and read-only view-mode init for a non-AE64 identity (DESIGN MKB §5.1–§5.3). */
  async function initGeneric(t: Ae64Transport, isDemo: boolean, mine: number): Promise<void> {
    demoSeed.value = null;
    const identityName = genericDisplayName(t.identity, null, locale.value);
    // G0: wireless receiver collection — refuse before sending any command.
    if (hasReceiverCollection(t.identity)) {
      await refuse(t, 'receiver', tr('error.receiver'));
      return;
    }
    // G1: `01 02` must answer and match.
    let first: DeviceInfo;
    try {
      first = await t.getDeviceInfo();
    } catch (err) {
      if (err instanceof TransportTimeoutError) {
        await refuse(t, 'protocol', tr('error.protocolUnknown', { name: identityName }));
        return;
      }
      throw err;
    }
    const boardName = genericDisplayName(t.identity, first.boardIdHex, locale.value);
    // G2 & §5.3 (S1): run mode 255 goes to rescue ONLY when classify returns 'rescue' (1CA6 + AE64/0/FFFFFFFF board).
    if (first.runMode !== 0) {
      const modeCls = classify(t.identity, first);
      if (modeCls.ok && modeCls.support === 'rescue') {
        await handOver(t, first, isDemo);
        return;
      }
      if (!modeCls.ok && modeCls.reason === 'bootOther') {
        await refuse(t, 'bootOther', tr('error.bootOther', { name: boardName }));
        return;
      }
      await refuse(t, 'mode', tr('fw.rescue.unknownMode', { mode: first.runMode }));
      return;
    }
    // G3: board 0 / FFFFFFFF refused before sending `01 01`.
    const preVer = classify(t.identity, first, null);
    if (!preVer.ok && preVer.reason === 'protocol') {
      await refuse(t, 'protocol', tr('error.protocolUnknown', { name: identityName }));
      return;
    }
    // G4: `01 01` with main === 1 (v2 dialect).
    let ver: ProtocolVersion;
    try {
      ver = await t.getProtocolVersion();
    } catch (err) {
      if (err instanceof TransportTimeoutError) {
        await refuse(t, 'protocol', tr('error.protocolUnknown', { name: boardName }));
        return;
      }
      throw err;
    }
    const cls = classify(t.identity, first, ver);
    if (!cls.ok || cls.support !== 'generic') {
      await refuse(t, 'version', tr('error.protocolVersion', { name: boardName, version: `${ver.main}.${ver.sub}` }), ver);
      return;
    }

    t.setSupport('generic');
    support.value = t.support;
    info.value = first;
    version.value = ver;
    boardAllowed.value = t instanceof BaseTransport ? t.boardAllowed : false;
    resetTimeoutTracker(t);

    const tryRead = async <T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
      try {
        const value = await fn();
        consecutiveTimeouts = 0;
        lastStatsRequests = t.stats.requests;
        return { ok: true, value };
      } catch (err) {
        if (err instanceof TransportTimeoutError) {
          if (consecutiveTimeouts >= GENERIC_TIMEOUT_LIMIT) throw TIMEOUT_LIMIT_EXCEEDED;
          return { ok: false };
        }
        if (err instanceof NoEchoError) {
          // S2F-1 (§14.7 WR10): reply without echo is unanswered for the view, never fails connect, and resets the miss run.
          consecutiveTimeouts = 0;
          lastStatsRequests = t.stats.requests;
          return { ok: false };
        }
        throw err;
      }
    };

    const unk = emptyUnknown();
    let activeAnswered = false;
    let swFact: SwitchListFact;
    try {
      // §5.2 exact order: 1. 01 03
      const feat = await tryRead(() => t.getFeatures());
      if (feat.ok) features.value = feat.value;
      else { features.value = null; unk.features = true; }

      // 2. Profiles (R10): 02 03 00; only if 1–4: 02 03 01 then 02 03 03 p.
      const pCount = await tryRead(() => t.getProfileCount());
      if (pCount.ok && pCount.value >= 1 && pCount.value <= 4) {
        profileCount.value = pCount.value;
        const active = await tryRead(() => t.getActiveProfile());
        if (active.ok) {
          activeProfile.value = active.value;
          activeAnswered = true;
        } else {
          unk.profiles = true;
        }
        const names: string[] = [];
        for (let p = 0; p < pCount.value; p++) {
          const nameRes = await tryRead(() => t.getProfileName(p));
          names.push(nameRes.ok ? (nameRes.value || `Profile ${p + 1}`) : `Profile ${p + 1}`);
        }
        profileNames.value = names;
      } else {
        profileCount.value = 0;
        activeProfile.value = 0;
        profileNames.value = [];
        unk.profiles = true;
      }

      // 3. 02 0C 00 (RT precision): no answer / 0 -> unknown, never the AE64 `|| 0.001` fallback (S4).
      const prec = await tryRead(() => t.getRtPrecision());
      if (prec.ok && prec.value > 0) {
        rtPrecision.value = prec.value;
      } else {
        rtPrecision.value = 0;
        unk.rtPrecision = true;
      }

      // 4. 03 05 r for r = 0..5 -> generic layout builder (never PHYSICAL_KEYS).
      const styles: (LayoutStyleEntry[] | null)[] = [];
      for (const r of GENERIC_ROWS) {
        const rowStyle = await tryRead(() => t.getLayoutStyle(r));
        styles.push(rowStyle.ok ? rowStyle.value : null);
      }
      const layout = buildGenericLayout(styles);
      keys.value = layout.keys;
      rows.value = layout.rows;
      unk.missingLayoutRows = layout.missingRows;
      unk.layoutPadding = layout.layoutPadding;
      unk.layoutOverlap = layout.hasOverlap;

      // 5. 03 01 0 r for every row with at least one key.
      const l0Map = new Map<number, number[]>();
      for (const r of layout.rows) {
        const rowCodes = await tryRead(() => t.getKeymapRow(0, r));
        if (rowCodes.ok) l0Map.set(r, rowCodes.value);
      }
      setLayer0(
        layout.keys.map((k) => l0Map.get(k.row)?.[k.col] ?? 0),
        layout.keys.filter((k) => l0Map.get(k.row)?.[k.col] === undefined).map((k) => k.id),
      );

      // 6. 02 07 00 (switch list): once, short 500 ms timeout, no retry, never counts toward GENERIC_TIMEOUT_LIMIT.
      probingSwitchList = t;
      try {
        swFact = await t.readSwitchList(SWITCH_LIST_TIMEOUT_MS);
      } catch (err) {
        if (err instanceof TransportTimeoutError) {
          swFact = { kind: 'unknown', count: null, hex: '' };
        } else {
          throw err;
        }
      } finally {
        if (probingSwitchList === t) probingSwitchList = null;
      }
    } catch (err) {
      if (err === TIMEOUT_LIMIT_EXCEEDED) {
        await refuse(t, 'protocol', tr('error.protocolUnknown', { name: boardName }), ver);
        return;
      }
      if (await closeIfIdentityChanged(t, mine, err)) return;
      throw err;
    }
    if (await closeIfIdentityChanged(t, mine)) return;
    if (mine !== session || transport.value !== t) return;

    switchList.value = swFact;
    unknown.value = unk;
    latencyMs.value = t.stats.lastLatencyMs;
    lastAddressFailureCount = t instanceof BaseTransport ? t.addressFailures.size : 0;
    status.value = 'connected';
    // Poll only when 02 03 01 answered at init (R13): otherwise it would time out every 2 s and close after 3.
    if (activeAnswered) watchKeyboardProfile(t);
    if (!isDemo) {
      rememberDevice(t.identity.vendorId, t.identity.productId);
      void useSwitchFetchStore().checkCurrent();
    }
  }

  async function init(t: Ae64Transport, isDemo: boolean): Promise<void> {
    disarmReplug();
    otherTab.value = false;
    refusal.value = null;
    // Another keyboard replaces an open one: drop its queue, history and transport before anything of the new one is read.
    const prev = transport.value;
    if (prev && prev !== t) {
      reset();
      void prev.close().catch(() => undefined);
    }
    status.value = 'connecting';
    error.value = null;
    keyboardMode.value = null;
    modeReads.value = 'unknown';
    connection.value++;
    transport.value = t;
    const mine = session;
    demo.value = isDemo;
    if (!isDemo) demoSeed.value = null;
    clearPackets();
    detach = [t.onDisconnect(handleDisconnect), t.onPacketRaw(handlePacket)];
    latencyTimer = setInterval(() => {
      if (transport.value !== t) return;
      latencyMs.value = t.stats.lastLatencyMs;
      statsTick.value++;
    }, LATENCY_REFRESH_MS);
    try {
      if (!isAe64(t.identity)) {
        await initGeneric(t, isDemo, mine);
        return;
      }
      // `01 02` first (DESIGN FW §3.3): a keyboard not running its app gets nothing else.
      const first = await t.getDeviceInfo();
      if (first.runMode !== 0) {
        await handOver(t, first, isDemo);
        return;
      }
      support.value = t.support;
      info.value = first;
      // W-12: this app put this keyboard into calibration and no stop was answered (a reload, a crash, a closed tab): `02 06 01`
      // before anything else is written, nothing committed. A flag naming another keyboard is left alone.
      const left = readCalibrationFlag();
      if (left && first.serialHex && left.serial === first.serialHex) await stopLeftCalibration(t, true);
      version.value = await t.getProtocolVersion();
      boardAllowed.value = t instanceof BaseTransport ? t.boardAllowed : false;
      features.value = await t.getFeatures();
      await readProfiles(t);
      rtPrecision.value = (await t.getRtPrecision()) || 0.001;
      try {
        const styles = [];
        for (const row of FIRMWARE_ROWS) styles.push(await t.getLayoutStyle(row));
        keys.value = keysFromLayoutStyles(styles);
      } catch {
        keys.value = PHYSICAL_KEYS.map((k) => ({ ...k }));
      }
      rows.value = [...FIRMWARE_ROWS];
      await readLayer0(t);
      latencyMs.value = t.stats.lastLatencyMs;
      status.value = 'connected';
      watchKeyboardProfile(t);
      if (!isDemo) rememberDevice(t.identity.vendorId, t.productId);
      if (!boardAllowed.value) useToast().show(tr('device.notAllowed'), 'warn');
    } catch (err) {
      if (await closeIfIdentityChanged(t, mine, err)) return;
      reset();
      await t.close().catch(() => undefined);
      status.value = 'error';
      error.value = message(err);
      throw err;
    } finally {
      await closeIfIdentityChanged(t, mine);
    }
  }

  /**
   * W-12: `02 06 01` (no commit) to a keyboard the previous page left calibrating. Writes are refused until it is answered (the
   * transport's calibration lock, as after `02 06 00`); a failed stop keeps the flag and the lock, and says so with "Try again".
   */
  async function stopLeftCalibration(t: Ae64Transport, atConnect: boolean): Promise<boolean> {
    const serial = info.value?.serialHex ?? null;
    t.lockCalibration();
    try {
      await t.stopCalibration();
    } catch {
      if (transport.value !== t) return false;
      staleCalibration.value = true;
      useToast().show(tr('calibration.leftStopFailed'), 'error', 20000, { label: tr('calibration.leftRetry'), run: () => void retryLeftCalibration() });
      return false;
    }
    clearCalibrationFlag(serial);
    staleCalibration.value = false;
    useToast().show(tr(atConnect ? 'calibration.leftStopped' : 'calibration.leftStoppedRetry'), atConnect ? 'warn' : 'success', 8000);
    return true;
  }

  /** "Try again" after the stop at connect failed (W-12). */
  async function retryLeftCalibration(): Promise<boolean> {
    const t = transport.value;
    if (!t || !staleCalibration.value) return false;
    return withTransport((tt) => stopLeftCalibration(tt, false), { exclusive: true }).catch(() => false);
  }

  /**
   * A connection whose `01 02` says it is not an AE64 running its app: run mode 255 (bootloader) goes to the firmware page's
   * rescue mode; another run mode, or a device found through the PID-less probe filter that is not an AE64, is refused. Nothing
   * more is sent to it here.
   */
  async function handOver(t: Ae64Transport, first: DeviceInfo, isDemo: boolean): Promise<void> {
    reset();
    if (first.runMode === 255 && t instanceof BaseTransport) {
      status.value = 'idle';
      useFirmwareStore().openRescue(t, first, isDemo);
      return;
    }
    await t.close().catch(() => undefined);
    status.value = 'error';
    error.value = first.runMode === 0 ? tr('error.noAe64Selected') : tr('fw.rescue.unknownMode', { mode: first.runMode });
  }

  /** Keeps every poller paused (exclusiveActive) until the returned release runs, or the connection is reset. */
  function holdExclusive(): () => void {
    const mine = session;
    exclusiveCount.value++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (mine === session) exclusiveCount.value = Math.max(0, exclusiveCount.value - 1);
    };
  }

  /**
   * The firmware page hands a keyboard back (DESIGN FW §3.3): a new connection whatever came before (sync and undo history
   * empty, everything read again), `init` once.
   */
  async function adoptFromFirmware(t: Ae64Transport, isDemo: boolean, seed?: DemoSeed): Promise<void> {
    const prev = transport.value;
    reset();
    if (prev && prev !== t) void prev.close().catch(() => undefined);
    await init(t, isDemo);
    if (isDemo && seed) {
      demoSeed.value = seed;
      writeDemoModel(seed);
    }
  }

  /** The keyboard that was unplugged while connected; set only for a lost real connection, until it is replugged or anything else connects. */
  let replugVendorId: number | null = null;
  let replugProductId: number | null = null;
  let replugAe64 = true;
  let replugListener: ((e: HIDConnectionEvent) => void) | null = null;

  function disarmReplug(): void {
    if (replugListener && webHidAvailable()) navigator.hid.removeEventListener('connect', replugListener);
    replugListener = null;
    replugVendorId = null;
    replugProductId = null;
  }

  function usbRestarting(): boolean {
    const state = useSettingsStore().pollingState;
    return state === 'applying' || state === 'reconnecting';
  }

  /** One 'connect' listener per lost connection: the same model plugged back in reconnects through tryAutoReconnect (DESIGN MKB §4). */
  function armReplug(vendorId: number, productId: number, ae64: boolean): void {
    disarmReplug();
    if (!webHidAvailable() || usbRestarting()) return;
    rememberDevice(vendorId, productId); // reconnectGrantedHid prefers the lost keyboard
    replugVendorId = vendorId;
    replugProductId = productId;
    replugAe64 = ae64;
    const listener = (e: HIDConnectionEvent): void => {
      if (transport.value || status.value === 'connecting' || usbRestarting()) return;
      const matched = replugAe64
        ? isAe64(e.device) && e.device.vendorId === VENDOR_ID && e.device.productId === replugProductId
        : matchesPlatform(e.device) && e.device.vendorId === replugVendorId && e.device.productId === replugProductId;
      if (!matched) return;
      void tryAutoReconnect();
    };
    replugListener = listener;
    navigator.hid.addEventListener('connect', listener);
  }

  function handleDisconnect(): void {
    // A firmware session expects the keyboard to leave USB: no reset, no toast, no replug (it finds the keyboard itself).
    if (useFirmwareStore().active) {
      detach.forEach((fn) => fn());
      detach = [];
      return;
    }
    const lostTransport = demo.value ? null : transport.value;
    const lostVendorId = lostTransport?.identity.vendorId;
    const lostProductId = lostTransport?.productId;
    const lostAe64 = lostTransport ? isAe64(lostTransport.identity) : true;
    // W-14: a polling-rate change restarts the keyboard's USB interface, which may beat the reply to `02 05 02`: that is the
    // restart the page already shows, not a lost keyboard.
    const restarting = usbRestarting();
    const lost = reset();
    status.value = 'idle';
    if (lostVendorId !== undefined && lostProductId !== undefined) armReplug(lostVendorId, lostProductId, lostAe64);
    if (restarting && lost === 0) return;
    useToast().show(lost > 0 ? tr('device.unsavedLost', { n: lost }) : tr('device.lost'), 'error');
  }

  /** `afterChange`: the chooser opens after an await, so the browser may refuse it (no user activation): back to the connect screen, not an error. */
  async function connect(opts: { afterChange?: boolean } = {}): Promise<void> {
    disarmReplug();
    status.value = 'connecting';
    error.value = null;
    refusal.value = null;
    otherTab.value = false;
    let t: Ae64Transport;
    try {
      t = await connectHid();
    } catch (err) {
      if (err instanceof TabLockedError) return lockedByOtherTab(err);
      // Closing the chooser without picking a device is not an error worth showing.
      const cancelled = err instanceof NoDeviceSelectedError
        || (err instanceof DOMException && (err.name === 'NotFoundError' || (opts.afterChange && err.name === 'SecurityError')));
      status.value = cancelled ? 'idle' : 'error';
      error.value = cancelled ? null : message(err);
      return;
    }
    await init(t, false).catch(() => undefined);
  }

  /** Without a seed: the keyboard of the last demo session. */
  async function connectDemo(seed?: DemoSeed): Promise<void> {
    const model = seed !== undefined ? allowedDemoSeed(seed) : readDemoModel();
    await init(createMockTransport({ seed: model }), true);
    demoSeed.value = model;
    writeDemoModel(model);
  }

  /** Dev/test-only generic mock keyboard (DESIGN MKB §15); runs through `init` so the classifier decides. */
  async function connectGenericMock(name: GenericMockName, opts?: GenericMockOptions): Promise<void> {
    if (!import.meta.env.DEV) return;
    const { createGenericMock } = await import('../protocol/mockGeneric');
    await init(createGenericMock(name, opts), true);
  }

  async function tryAutoReconnect(): Promise<boolean> {
    if (!hidAvailable || transport.value || useFirmwareStore().active) return false;
    try {
      status.value = 'connecting';
      const t = await reconnectGrantedHid();
      if (!t) {
        status.value = 'idle';
        otherTab.value = false;
        return false;
      }
      await init(t, false);
      return isAe64(t.identity) ? true : connected.value || useFirmwareStore().rescue;
    } catch (err) {
      if (err instanceof TabLockedError) {
        lockedByOtherTab(err);
        return false;
      }
      if (status.value === 'connecting') status.value = 'idle';
      return false;
    }
  }

  /** W-11: the keyboard is open in another tab or window: nothing was opened or sent; "Try again" reconnects to it. */
  function lockedByOtherTab(err: TabLockedError): void {
    rememberDevice(err.vendorId, err.productId); // "Try again" (tryAutoReconnect) takes this keyboard first
    status.value = 'error';
    error.value = tr('device.otherTab');
    otherTab.value = true;
  }

  /** "Try again" after the other tab was closed (W-11): the granted keyboard, no chooser. */
  async function retryOtherTab(): Promise<boolean> {
    if (transport.value) return false;
    return tryAutoReconnect();
  }

  /**
   * `user`: the Disconnect button; refused while calibrating, and a page with an unsaved draft asks first (U-06; `asked`
   * marks the call its "Bỏ thay đổi" makes). Internal callers (polling-rate reconnect) omit it.
   */
  async function disconnect(opts: { flush?: boolean; user?: boolean; asked?: boolean } = {}): Promise<void> {
    const t = transport.value;
    if (!t) return;
    // The firmware page owns the connections while it runs (DESIGN FW §3.4): the sidebar buttons are off, this is the backstop.
    if (opts.user && useFirmwareStore().active) return;
    if (opts.user && calibrationBusy()) {
      useToast().show(tr('device.calibrating'), 'warn');
      return;
    }
    if (opts.user && !opts.asked && leaveTakenOver(() => void disconnect({ ...opts, asked: true }))) return;
    disarmReplug();
    if (opts.flush !== false) await useSyncStore().flush().catch(() => undefined);
    reset();
    status.value = 'idle';
    await t.close().catch(() => undefined);
  }

  /** True when the keyboard may be left: not calibrating, and every edit was saved (otherwise a toast says why and the connection stays). */
  async function readyToLeave(): Promise<boolean> {
    if (useFirmwareStore().active) return false;
    if (calibrationBusy()) {
      useToast().show(tr('device.calibrating'), 'warn');
      return false;
    }
    const sync = useSyncStore();
    let saved = true;
    try {
      await sync.flush();
    } catch {
      saved = false;
    }
    if (!saved || sync.state === 'error') {
      useToast().show(tr('device.changeBlocked'), 'warn');
      return false;
    }
    return true;
  }

  /**
   * Back to the connect screen to pick another keyboard (a real one opens the chooser at once). Unsaved edits are
   * flushed first; if they cannot be saved the connection stays, so none is lost or sent to the other keyboard.
   */
  async function changeKeyboard(opts: { asked?: boolean } = {}): Promise<void> {
    if (!transport.value) return;
    if (!opts.asked && leaveTakenOver(() => void changeKeyboard({ asked: true }))) return;
    if (!(await readyToLeave())) return;
    const wasDemo = demo.value;
    await disconnect({ flush: false });
    if (!wasDemo) await connect({ afterChange: true });
  }

  /**
   * Flush queued edits and release the keyboard before navigating this tab to the maker's site (SWL step 3).
   * Reuses leaveTakenOver() and readyToLeave(), and blocks while calibration, firmware, polling-rate restart,
   * or generic restore runs. Calls `go()` only after disconnect completes.
   */
  async function leaveForMaker(go: () => void, opts: { asked?: boolean } = {}): Promise<boolean> {
    if (useFirmwareStore().active) {
      useToast().show(tr('fw.pill'), 'warn');
      return false;
    }
    if (usbRestarting()) {
      useToast().show(tr('device.busy'), 'warn');
      return false;
    }
    if (support.value === 'generic' && useMkbwStore().restoreRunning) {
      useToast().show(tr('mkbw.restore.running'), 'warn');
      return false;
    }
    if (!opts.asked && leaveTakenOver(() => void leaveForMaker(go, { asked: true }))) return false;
    if (transport.value) {
      if (!(await readyToLeave())) return false;
      await disconnect({ flush: false });
    }
    go();
    return true;
  }

  /** The demo keyboard becomes the other model: the same gates as changeKeyboard, then a fresh init resets every per-connection store. */
  async function switchDemoModel(m: DemoSeed, opts: { asked?: boolean } = {}): Promise<void> {
    const next = allowedDemoSeed(m);
    if (!demo.value || !transport.value || next === (demoSeed.value ?? model.value)) return;
    if (!opts.asked && leaveTakenOver(() => void switchDemoModel(next, { asked: true }))) return;
    if (!(await readyToLeave())) return;
    await init(createMockTransport({ seed: next }), true).then(() => { demoSeed.value = next; writeDemoModel(next); }, () => undefined);
  }

  /** Whether writes of `kind` are allowed on the active connection (DESIGN §14.13, RG1 item 4, MW1-2). */
  function canWrite(kind: WriteKind): boolean {
    if (support.value === 'generic') return useMkbwStore().canWriteKind(kind);
    return boardAllowed.value;
  }

  /** Refuse a profile switch while another exclusive job (backup, restore, gamepad write, …) talks to the keyboard. */
  function refuseWhileBusy(): void {
    // The write queue's own batch is not "another job": the switch flushes (waits for) it.
    if (!exclusiveActive.value || useSyncStore().busy()) return;
    const what = busyWith[busyWith.length - 1];
    throw new Error(what ? tr('device.busyWith', { what }) : tr('device.busy'));
  }

  async function switchProfile(i: number): Promise<void> {
    if (i === activeProfile.value) return;
    if (useFirmwareStore().active) throw new Error(tr('fw.pill'));
    if (calibrationLocked()) throw new Error(tr('device.calibrating'));
    if (support.value !== 'generic') {
      // AE64 path (DESIGN §14.6 v6.30–v6.33: V-C2A-1, V32-R4, V33-1):
      const mine = session;
      try {
        refuseWhileBusy();
        // Rejects unless every edit of the current profile reached the keyboard: never carry one across.
        await useSyncStore().flush();
        // v6.33 (V32-R4): the session that asked must still be current; 0 switch frames otherwise.
        if (mine !== session) throw new ReportedError(tr('sync.lost'));
        // The flush ran the queue's own exclusive batch; anything still exclusive is someone else's job.
        refuseWhileBusy();
        let switched = false;
        try {
          await withTransport(async (t) => {
            activeProfile.value = await t.setActiveProfile(i);
            switched = true;
            await readLayer0(t);
          }, { exclusive: true });
        } catch (err) {
          // v6.30 (V-C2A-1): the profile already switched while this session holds; clear layer0 and resolve.
          if (switched && mine === session) setLayer0([]);
          else throw err;
        }
      } catch (err) {
        // v6.33 (V32-R4, V33-1): any failure after which the session changed is reported (disconnect toast).
        throw reportedAfterSessionChange(err, mine);
      }
      if (mine !== session) return;
      useHistoryStore().clear();
      useToast().show(tr('device.switched', { name: activeProfileName.value }), 'success');
      for (const cb of [...profileListeners]) cb();
      return;
    }

    // Generic path (DESIGN §14.6 v6.28–v6.33, §14.13 S1-2/WR8b):
    const mine = session;
    try {
      await switchGeneric(i, mine);
    } catch (err) {
      // v6.33 (V32-R4): any failure after which the session changed is reported (disconnect toast or error screen).
      throw reportedAfterSessionChange(err, mine);
    }
    if (mine !== session || !transport.value || status.value !== 'connected') return;
    useToast().show(tr('device.switched', { name: activeProfileName.value }), 'success');
    for (const cb of [...profileListeners]) cb();
  }

  /** v6.31–v6.33 (V30-1, V32-R4): a failure after the session that started an action ended is reported, else unchanged. */
  function reportedAfterSessionChange(err: unknown, mine: number): unknown {
    if (mine === session || isReported(err)) return err;
    return new ReportedError(message(err));
  }

  /** The error of a generic one-job batch that ended `false` (v6.32, V32-3): from the call's own outcome only. */
  function batchError(outcome: BatchOutcome): Error {
    const text = outcome.text || tr('sync.error');
    return outcome.reported ? new ReportedError(text) : new Error(text);
  }

  async function switchGeneric(i: number, mine: number): Promise<void> {
    const sync = useSyncStore();
    // Ask enqueueRefusal() when the user acts, BEFORE pre-flush (v6.29).
    const earlyRefusal = sync.enqueueRefusal();
    if (earlyRefusal !== null) throw new Error(earlyRefusal);
    refuseWhileBusy();
    // Rejects unless every edit of the current profile reached the keyboard: never carry one across. A reported
    // failure comes back as ReportedError and is passed on as it is (v6.32, V32-1).
    await sync.flush();
    // The flush ran the queue's own exclusive batch; anything still exclusive is someone else's job.
    refuseWhileBusy();
    await sync.runGenericExclusive(
      () => {
        // v6.33 (V32-R4): the session that asked must still be current; 0 frames otherwise.
        if (mine !== session) return tr('sync.lost');
        const refused = sync.enqueueRefusal();
        if (refused !== null) return refused;
        if (!canWrite('profileSelect')) return useMkbwStore().refusalReason('profileSelect');
        return null;
      },
      async () => {
        const before = activeProfile.value;
        const labelMsg = msg('device.profile');
        const job: SyncJob = {
          key: 'device:profileSelect',
          kind: 'profileSelect',
          atOnce: true,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: [{ target: 'profileSelect', before }],
          write: async (t) => { await t.setActiveProfile(i); },
          // S1-2 / WR8b (§14.13): verify reads 02 03 01 through t.getActiveProfile(), restoring transport activeProfile before readLayer0.
          verify: async (t) => (await t.getActiveProfile()) === i,
        };
        const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };
        const ok = await sync.runGenericBatch([job], { outcome });
        if (!ok) throw batchError(outcome);
        // Tail inside the slot (before release; kills MW6-52): readLayer0, activeProfile follows, and history clears
        // before any waiting edit batch can run.
        // V-C2A-1 / V30-1 (DESIGN v6.30–v6.31 §14.6): catch readLayer0 failure inside the tail while the session holds,
        // clear layer0, and still resolve the switch; if the session changed (disconnect/drift), reject as ReportedError.
        try {
          await withTransport(readLayer0, { exclusive: true });
        } catch (err) {
          if (mine !== session) throw reportedAfterSessionChange(err, mine);
          setLayer0([]);
        }
        if (mine === session && transport.value && status.value === 'connected') {
          activeProfile.value = i;
          useHistoryStore().clear();
        }
      },
    );
  }

  /**
   * The keyboard is on profile `real`, not the one the app holds (its P1–P4 keys or another app switched it). Follow it
   * without writing anything: the unsaved edits of the profile it left are dropped, never written to `real` (`dropped`:
   * how many a running batch already dropped), undo / redo forget the old profile's steps, every page reloads, one toast.
   * `from`: the profile the caller saw; nothing happens when the app already moved on. `message`: the toast's text instead
   * of the default one (a switch noticed only after a batch wrote).
   */
  async function profileChangedOnKeyboard(real: number, dropped = 0, from = activeProfile.value, message?: string): Promise<void> {
    if (real === activeProfile.value || from !== activeProfile.value || !transport.value) return;
    const mine = session;
    activeProfile.value = real;
    const k = dropped + useSyncStore().dropProfile(from);
    useHistoryStore().clear();
    let text: string;
    if (message !== undefined) text = k > 0 ? `${message} ${tr('device.keyboardSwitchedAlsoDropped', { m: from + 1, k })}` : message;
    else text = k > 0 ? tr('device.keyboardSwitchedDropped', { n: real + 1, m: from + 1, k }) : tr('device.keyboardSwitched', { n: real + 1 });
    if (support.value === 'generic' && message !== undefined) {
      // §14.10 / §14.11 (v6.30, MW6-59, v6.48): F4 mid-batch session stop uses an assertive error toast with "Cách khôi phục".
      useToast().show(text, 'error', 10000, recoveryToastAction());
    } else {
      useToast().show(text, 'warn', message !== undefined || k > 0 ? 8000 : 4000);
    }
    try {
      await withTransport(async (t) => {
        // S1-2 / WR8b (§14.13): on generic, read 02 03 01 first so transport activeProfile is set before page records.
        if (support.value === 'generic') await t.getActiveProfile();
        await readLayer0(t);
      });
    } catch {
      // lost meanwhile: the keycaps show their names until the next read (DESIGN v6.30 §14.6 V-C2A-1)
      if (mine === session && activeProfile.value === real) setLayer0([]);
    }
    if (mine !== session || activeProfile.value !== real) return;
    for (const cb of [...profileListeners]) cb();
  }

  /** Clear the last confirmed system mode right before an app-initiated `02 04 02` write so the next read only records. */
  function forgetKeyboardMode(): void {
    keyboardMode.value = null;
  }

  /** Tell the settings store about a read mode only when that store already exists (never instantiate it early). */
  function adoptSettingsMode(m: number): void {
    const pinia = getActivePinia();
    if (pinia && 'settings' in pinia.state.value) useSettingsStore().adoptKeyboardMode(m);
  }

  /**
   * Record a confirmed `02 04 01` answer.
   * Returns true only when it differs from a previously confirmed mode (the caller then calls `followKeyboardMode`).
   */
  function noteKeyboardMode(m: number): boolean {
    modeReads.value = 'yes';
    if (keyboardMode.value === null) {
      keyboardMode.value = m;
      adoptSettingsMode(m);
      return false;
    }
    return m !== keyboardMode.value;
  }

  /**
   * Called when a `02 04 01` read misses. Returns true only on a generic keyboard's first miss (`modeReads === 'unknown'`
   * with timeout or no-echo), switching `modeReads` to `'no'` so it is not asked again on this connection.
   */
  function noteModeReadMiss(err: unknown): boolean {
    if (support.value !== 'generic' || modeReads.value !== 'unknown') return false;
    if (!(err instanceof TransportTimeoutError) && !(err instanceof NoEchoError)) return false;
    if (!transport.value?.connected || status.value !== 'connected') return false;
    modeReads.value = 'no';
    return true;
  }

  /**
   * The keyboard is in system mode `real`, not the last confirmed mode (held 0xF201/0xF202 keys or another app switched it).
   * Follow it without writing anything: drop unsaved keymap edits (`dropped`: those a running batch already dropped),
   * forget the keymap bank and keymap/mode undo, update settings unless a mode pick is queued, one toast, re-read layer 0
   * and reload the keymap if it was loaded.
   */
  async function followKeyboardMode(
    real: number,
    dropped = 0,
    opts?: { from?: number | null; reload?: boolean; message?: string; quiet?: boolean },
  ): Promise<void> {
    if (!transport.value || status.value !== 'connected') return;
    if (opts?.from !== undefined && opts.from !== keyboardMode.value) return;
    if (real === keyboardMode.value && dropped === 0 && opts?.message === undefined) return;
    const mine = session;
    const left = keyboardMode.value ?? (real === 1 ? 0 : 1);
    modeReads.value = 'yes';
    keyboardMode.value = real;
    const k = dropped + useSyncStore().dropKeymap();
    const keymap = useKeymapStore();
    keymap.forgetBank();
    useHistoryStore().dropOwned('systemMode');
    adoptSettingsMode(real);
    if (!opts?.quiet) {
      const modeName = msg(real === 1 ? 'settings.systemModeMac' : 'settings.systemModeWin');
      const leftName = msg(left === 1 ? 'settings.systemModeMac' : 'settings.systemModeWin');
      const text = opts?.message !== undefined
        ? (k > 0 ? `${opts.message} ${formatMessage(msg('device.keyboardModeAlsoDropped', { mode: leftName, k }))}` : opts.message)
        : k > 0
          ? formatMessage(msg('device.keyboardModeDropped', { mode: modeName, k }))
          : formatMessage(msg('device.keyboardMode', { mode: modeName }));
      useToast().show(text, 'warn', opts?.message !== undefined || k > 0 ? 8000 : 4000);
    }
    try {
      await withTransport(async (t) => {
        const map = new Map<number, number[]>();
        for (const row of rows.value) {
          const rowCodes = await t.getKeymapRow(0, row);
          if (mine !== session || transport.value !== t || keyboardMode.value !== real) return;
          map.set(row, rowCodes);
        }
        if (mine !== session || transport.value !== t || keyboardMode.value !== real) return;
        setLayer0(keys.value.map((key) => map.get(key.row)?.[key.col] ?? 0));
      });
    } catch {
      if (mine === session && keyboardMode.value === real) setLayer0([]);
    }
    if (mine !== session || !transport.value || status.value !== 'connected' || keyboardMode.value !== real) return;
    if (opts?.reload !== false) await keymap.reloadForgotten(false, true);
  }

  /**
   * Quietly follow a profile change (or post-restore reload) inside a generic restore slot (DESIGN §14.12 pin (b), §14.6):
   * sets `activeProfile`, clears `layer0` and re-reads it (or adopts `layer0Codes` when already read), and notifies
   * profile listeners without awaiting them — no toast, no queue drop, no history clear.
   */
  async function followRestoredProfile(nextProfile: number, opts?: { layer0Codes?: number[]; layer0Unread?: Iterable<number> }): Promise<void> {
    const mine = session;
    if (!transport.value || status.value !== 'connected') return;
    activeProfile.value = nextProfile;
    if (opts?.layer0Codes) {
      setLayer0(opts.layer0Codes, opts.layer0Unread);
    } else {
      setLayer0([]);
      try {
        await withTransport(readLayer0, { exclusive: true });
      } catch {
        if (mine === session && activeProfile.value === nextProfile) setLayer0([]);
      }
      if (mine !== session || !transport.value || status.value !== 'connected' || activeProfile.value !== nextProfile) return;
    }
    for (const cb of [...profileListeners]) {
      try {
        void Promise.resolve(cb()).catch(() => undefined);
      } catch {
        // a page listener must never break the restore
      }
    }
  }

  /**
   * Refresh profile names (and optionally Main-layer keycodes) after a full-board read/run, and notify
   * page listeners without awaiting them (QOL-2 step 2B). Guarded against disconnect/session changes.
   */
  function refreshAfterBoardRun(
    names: readonly string[],
    opts?: { layer0Codes?: readonly number[]; notify?: boolean },
  ): void {
    if (!transport.value || status.value !== 'connected') return;
    if (names.length > 0) {
      profileNames.value = names.map((n, i) => n || `Profile ${i + 1}`);
    }
    if (opts?.layer0Codes) {
      setLayer0([...opts.layer0Codes]);
    }
    if (opts?.notify !== false) {
      for (const cb of [...profileListeners]) {
        try {
          void Promise.resolve(cb()).catch(() => undefined);
        } catch {
          // a page listener must never break the post-run refresh
        }
      }
    }
  }

  /** Connected, and nothing else talks to the keyboard: no write batch, no exclusive job, no calibration or firmware session, tab visible. */
  function idleForProfilePoll(): boolean {
    if (status.value !== 'connected' || !transport.value || exclusiveActive.value) return false;
    if (useSyncStore().busy() || calibrationBusy() || useFirmwareStore().active) return false;
    return typeof document === 'undefined' || document.visibilityState !== 'hidden';
  }

  function stopProfilePoll(): void {
    profilePollStopped = true;
    if (profileTimer) clearInterval(profileTimer);
    profileTimer = null;
    detachProfileFocus?.();
    detachProfileFocus = null;
  }

  let profileCheck: Promise<void> | null = null;
  /** Read the keyboard's active profile once (when idle) and follow it if it changed. */
  function checkKeyboardProfile(): Promise<void> {
    if (profilePollStopped || profileCheck || !idleForProfilePoll()) return profileCheck ?? Promise.resolve();
    const mine = session;
    const seen = activeProfile.value;
    const run = (async () => {
      try {
        const real = await withTransport((t) => t.getActiveProfile());
        if (mine === session) profilePollMisses = 0;
        // Anything that started meanwhile (a write batch reads it itself, a sidebar switch) wins over this read.
        if (mine !== session || activeProfile.value !== seen || !idleForProfilePoll()) return;
        if (real !== seen) {
          await profileChangedOnKeyboard(real, 0, seen);
          return;
        }
        if (modeReads.value !== 'no') {
          const seenMode = keyboardMode.value;
          try {
            const realMode = await withTransport((t) => t.getSystemMode());
            if (mine !== session || activeProfile.value !== seen || keyboardMode.value !== seenMode || !idleForProfilePoll()) return;
            if (noteKeyboardMode(realMode)) await followKeyboardMode(realMode, 0, { from: seenMode });
          } catch (err) {
            if (mine === session) noteModeReadMiss(err);
          }
        }
      } catch (err) {
        if (mine === session && support.value === 'generic') {
          if (err instanceof TransportTimeoutError) {
            profilePollMisses++;
            if (profilePollMisses >= GENERIC_TIMEOUT_LIMIT) {
              stopProfilePoll();
              unknown.value = { ...unknown.value, profiles: true };
            }
          } else if (err instanceof NoEchoError) {
            // S2F-1 (§14.7 WR10): poll no-echo follows no change and counts no miss; addressFailureTick notifies MKB-W.
            profilePollMisses = 0;
          }
        }
        // busy or lost: the next tick reads again
      } finally {
        profileCheck = null;
      }
    })();
    profileCheck = run;
    return run;
  }

  /** Follow the keyboard while connected: every PROFILE_POLL_MS when idle, and when the window gets focus. Undone by reset(). */
  function watchKeyboardProfile(t: Ae64Transport): void {
    profilePollMisses = 0;
    profilePollStopped = false;
    if (profileTimer) clearInterval(profileTimer);
    profileTimer = setInterval(() => {
      if (transport.value === t) void checkKeyboardProfile();
    }, PROFILE_POLL_MS);
    if (typeof window !== 'undefined') {
      const onFocus = (): void => { if (transport.value === t) void checkKeyboardProfile(); };
      window.addEventListener('focus', onFocus);
      const off = () => window.removeEventListener('focus', onFocus);
      detachProfileFocus = off;
      detach.push(off);
    }
  }

  async function renameProfile(i: number, name: string): Promise<void> {
    const trimmed = name.trim();
    const expected = storedProfileName(trimmed);
    // V30-4 (DESIGN v6.31 §14.6): skip when the keyboard would store the name unchanged (shared across AE64 and generic).
    if (!trimmed || expected === profileNames.value[i] || expected === profileNames.value[i]?.trim()) return;
    if (support.value !== 'generic') {
      const mine = session;
      let verified: string;
      try {
        verified = await withTransport(async (t) => {
          await t.setProfileName(i, trimmed);
          return t.getProfileName(i);
        });
      } catch (err) {
        // v6.33 (V33-1): a failure after which the session changed is reported (disconnect toast).
        throw reportedAfterSessionChange(err, mine);
      }
      if (mine !== session) return;
      profileNames.value = profileNames.value.map((n, idx) => (idx === i ? verified : n));
      useToast().show(tr('device.renamed', { name: verified }), 'success');
      return;
    }

    // Generic path (DESIGN §14.6 v6.28–v6.33):
    const mine = session;
    let verified: string;
    try {
      verified = await renameGeneric(i, trimmed, expected, mine);
    } catch (err) {
      // v6.33 (V32-R4): any failure after which the session changed is reported (disconnect toast or error screen).
      throw reportedAfterSessionChange(err, mine);
    }
    if (mine !== session || !transport.value || status.value !== 'connected') return;
    useToast().show(tr('device.renamed', { name: verified }), 'success');
  }

  async function renameGeneric(i: number, trimmed: string, expected: string, mine: number): Promise<string> {
    const sync = useSyncStore();
    // Ask enqueueRefusal() when the user acts, before waiting on the slot (v6.29).
    const earlyRefusal = sync.enqueueRefusal();
    if (earlyRefusal !== null) throw new Error(earlyRefusal);
    return sync.runGenericExclusive(
      () => {
        // v6.33 (V32-R4): the session that asked must still be current; 0 frames otherwise.
        if (mine !== session) return tr('sync.lost');
        const refused = sync.enqueueRefusal();
        if (refused !== null) return refused;
        const mkbw = useMkbwStore();
        if (!mkbw.canWriteProfileName(i)) {
          if (!canWrite('profileName')) return mkbw.refusalReason('profileName');
          return mkbw.checkJobRow('profileName', [{ target: `profileName:${i}`, before: profileNames.value[i] ?? '' }])
            ?? mkbw.refusalReason('profileName');
        }
        return null;
      },
      async () => {
        const before = profileNames.value[i] ?? '';
        let readBack = '';
        const labelMsg = msg('device.rename');
        const job: SyncJob = {
          key: `device:profileName:${i}`,
          kind: 'profileName',
          atOnce: true,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: [{ target: `profileName:${i}`, before }],
          write: async (t) => { await t.setProfileName(i, trimmed); },
          verify: async (t) => {
            readBack = await t.getProfileName(i);
            return readBack === expected;
          },
        };
        const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };
        const ok = await sync.runGenericBatch([job], { outcome });
        if (!ok) throw batchError(outcome);
        if (mine === session && transport.value && status.value === 'connected') {
          profileNames.value = profileNames.value.map((n, idx) => (idx === i ? readBack : n));
        }
        return readBack;
      },
    );
  }

  return {
    transport, status, error, info, version, features, support, rows, refusal, unknown, switchList, switchKind, boardAllowed, demo, otherTab, retryOtherTab, staleCalibration, retryLeftCalibration, demoSeed, keys, profileCount, activeProfile,
    keyboardMode, modeReads,
    profileNames, rtPrecision, layer0, layer0Unread, setLayer0, noteLayer0Key, latencyMs, connection, packetSeq, statsTick, addressFailureTick, exclusiveActive, connected, hidAvailable, model, modelName, displayName, packetEntries, activeProfileName,
    legend, canWrite, withTransport, calibrationLocked, watchPackets, onProfileChanged, readLayer0, refreshLayer0, connect, connectDemo, connectGenericMock,
    tryAutoReconnect, disconnect, changeKeyboard, leaveForMaker, switchDemoModel, switchProfile, renameProfile, holdExclusive, adoptFromFirmware,
    profileChangedOnKeyboard, followRestoredProfile, refreshAfterBoardRun, checkKeyboardProfile,
    forgetKeyboardMode, noteKeyboardMode, noteModeReadMiss, followKeyboardMode,
  };
});
