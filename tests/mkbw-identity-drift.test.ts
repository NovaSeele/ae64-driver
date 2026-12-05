// MKB-W step 2 Phase A — GenericIdentityChangedError handler in device.ts (KS3b–KS3g, S2B-3, MW9-21, MW9-22, MW9-23).
// Covers DESIGN v6.12 §14.15 and §16.3 RG9 E3: export, Diagnostics, liveness, poll, connect, tryAutoReconnect, replug, S2B-3 race, AE64 invariance.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watch } from 'vue';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

let nextConnectHid: (() => Promise<unknown>) | null = null;
let nextReconnectHid: (() => Promise<unknown>) | null = null;

vi.mock('../src/protocol/hid', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/hid')>();
  return {
    ...orig,
    connectHid: (...args: Parameters<typeof orig.connectHid>) =>
      nextConnectHid ? nextConnectHid() : orig.connectHid(...args),
    reconnectGrantedHid: (...args: Parameters<typeof orig.reconnectGrantedHid>) =>
      nextReconnectHid ? nextReconnectHid() : orig.reconnectGrantedHid(...args),
  };
});

import {
  CONFIG_USAGE, CONFIG_USAGE_PAGE, GenericMockTransport, MockTransport, SAVE_GROUP, VENDOR_ID, createGenericMock,
} from '../src/protocol';
import type { Bytes } from '../src/protocol';
import { GenericIdentityChangedError } from '../src/protocol/client';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';
import type { DemoSeed } from '../src/protocol/mock';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useDiagnosticsStore } from '../src/stores/diagnostics';
import { useFirmwareStore } from '../src/stores/firmware';
import { useSyncStore } from '../src/stores/sync';
import { exportKeyboardInfo } from '../src/data/keyboardExport';

const pinias = createPiniaTracker();

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

beforeEach(() => {
  nextConnectHid = null;
  nextReconnectHid = null;
  fakeProfilePollInterval();
  clearToasts();
  pinias.freshPinia();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  nextConnectHid = null;
  nextReconnectHid = null;
  await pinias.disconnectAll();
  vi.useRealTimers();
  clearToasts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('GenericIdentityChangedError handler in device.ts (KS3b–KS3g, S2B-3)', () => {
  it('exportKeyboardInfo on secondBoard closes ONCE via closeAfterTimeouts (1 t.close, 1 protocolUnknown, 1 refusal, 0 spurious toasts, 0 frames after mark)', async () => {
    const device = useDeviceStore();
    const fw = useFirmwareStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    const mock = device.transport as GenericMockTransport;
    const closeSpy = vi.spyOn(mock, 'close');
    clearToasts();
    expect(device.status).toBe('connected');

    const res = await exportKeyboardInfo();

    // Export keeps its MKB-V partial-result shape
    expect(res.payload.stoppedAt).toBe('01 02');
    expect(res.payload.error).toMatch(/Generic connection identity changed/);
    // Store closed ONCE via closeAfterTimeouts
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(device.refusal?.reason).toBe('protocol');
    expect(device.transport).toBeNull();
    expect(mock.connected).toBe(false);
    expect(mock.identityChanged).toBe(true);
    expect(mock.genericStopped).toBeNull();
    expect(fw.rescue).toBe(false);
    // No spurious/duplicate disconnect toast
    expect(useToast().items.value).toHaveLength(0);

    // 0 frames sent after the drifted 01 02, and no 08 frame
    const infoIndices = mock.frameLog.map((e, i) => (e.req[0] === 0x01 && e.req[1] === 0x02 ? i : -1)).filter((i) => i >= 0);
    expect(infoIndices.length).toBe(2);
    expect(mock.frameLog.length).toBe(infoIndices[1] + 1);
    expect(mock.frameLog.some((e) => e.req[0] === 0x08)).toBe(false);
  });

  it('exportKeyboardInfo on secondProtocol closes ONCE via closeAfterTimeouts, keeps MKB-V export result, 0 frames after mark', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g12', { latencyMs: 0, quirks: { secondProtocol: '1.3.0.0' } });
    const mock = device.transport as GenericMockTransport;
    const closeSpy = vi.spyOn(mock, 'close');
    clearToasts();

    const res = await exportKeyboardInfo();

    expect(res.payload.stoppedAt).toBe('01 01');
    expect(res.payload.error).toMatch(/Generic connection identity changed/);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 12' }));
    expect(device.refusal?.reason).toBe('protocol');
    expect(device.transport).toBeNull();
    expect(mock.connected).toBe(false);
    expect(mock.identityChanged).toBe(true);
    expect(useToast().items.value).toHaveLength(0);

    const protoIndices = mock.frameLog.map((e, i) => (e.req[0] === 0x01 && e.req[1] === 0x01 ? i : -1)).filter((i) => i >= 0);
    expect(protoIndices.length).toBe(2);
    expect(mock.frameLog.length).toBe(protoIndices[1] + 1);
  });

  it('exportKeyboardInfo on gspoof with matching second 01 02 / 01 01 keeps the connection open (R1)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('gspoof', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;

    const res = await exportKeyboardInfo();
    expect(res.payload.stoppedAt).toBeUndefined();
    expect(device.status).toBe('connected');
    expect(device.boardAllowed).toBe(false);
    expect(mock.connected).toBe(true);
    expect(mock.identityChanged).toBe(false);
  });

  it('S2B-3 (MW9-23): held drifted export reply on old transport A released after new mock B connects leaves B untouched (connected, no error/refusal/toast, B.close not called)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    const mockA = device.transport as GenericMockTransport;

    // Hold the second 01 02 reply on A via a deferred promise
    let releaseReply!: () => void;
    let replyEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => { replyEntered = r; });
    const holdPromise = new Promise<void>((r) => { releaseReply = r; });

    const origExchange = (mockA as unknown as { exchange(f: Uint8Array, ms: number): Promise<Bytes> }).exchange.bind(mockA);
    vi.spyOn(mockA as unknown as { exchange(f: Uint8Array, ms: number): Promise<Bytes> }, 'exchange')
      .mockImplementation(async (frame, ms) => {
        const reply = await origExchange(frame, ms);
        if (frame[0] === 0x01 && frame[1] === 0x02) {
          replyEntered();
          await holdPromise;
        }
        return reply;
      });

    // Start export on A; wait until A's drifted 01 02 reply is held in flight
    const exportPromise = exportKeyboardInfo();
    await enteredPromise;

    // Close A and connect a brand new generic mock B while A's export is still in flight
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g75', { latencyMs: 0 });
    const mockB = device.transport as GenericMockTransport;
    expect(device.status).toBe('connected');
    expect(mockB).not.toBe(mockA);
    const closeBSpy = vi.spyOn(mockB, 'close');
    clearToasts();

    // Release A's drifted reply so A marks identityChanged and unwinds withTransport's finally
    releaseReply();
    await exportPromise;

    expect(mockA.identityChanged).toBe(true);
    // B must remain completely untouched
    expect(device.status).toBe('connected');
    expect(device.transport).toBe(mockB);
    expect(device.error).toBeNull();
    expect(device.refusal).toBeNull();
    expect(useToast().items.value).toHaveLength(0);
    expect(closeBSpy).not.toHaveBeenCalled();
    expect(mockB.connected).toBe(true);
    expect(mockB.identityChanged).toBe(false);
    expect(await device.withTransport((t) => t.getActiveProfile())).toBe(0);
  });

  it('withTransport (Diagnostics / direct read) closes ONCE when catch and finally both see the mark, on board drift, protocol drift, and runMode 255 without rescue or 08 frame', async () => {
    const device = useDeviceStore();
    const diag = useDiagnosticsStore();
    const fw = useFirmwareStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    const mock1 = device.transport as GenericMockTransport;
    const close1 = vi.spyOn(mock1, 'close');
    clearToasts();

    await expect(diag.generateBackup()).rejects.toThrow(GenericIdentityChangedError);
    expect(close1).toHaveBeenCalledTimes(1);
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(device.refusal?.reason).toBe('protocol');
    expect(mock1.connected).toBe(false);
    expect(mock1.identityChanged).toBe(true);
    expect(fw.rescue).toBe(false);
    expect(useToast().items.value).toHaveLength(0);
    expect(mock1.frameLog.some((e) => e.req[0] === 0x08)).toBe(false);

    // Direct withTransport getDeviceInfo returning runMode 255 -> closed ONCE, NO rescue page, NO 08 frame (S1)
    let infoReads = 0;
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => {
        if (req[0] === 0x01 && req[1] === 0x02) {
          infoReads++;
          if (infoReads >= 2) {
            return [
              0x01, 0x02, 1, 0, 0x00, 0xf0, 0x00, 0x01, 1, 0, 0, 0, 1, 0, 0, 0, 255,
              0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0,
            ];
          }
        }
        return undefined;
      },
    });
    const mock2 = device.transport as GenericMockTransport;
    const close2 = vi.spyOn(mock2, 'close');
    await expect(device.withTransport((t) => t.getDeviceInfo())).rejects.toThrow(GenericIdentityChangedError);
    expect(close2).toHaveBeenCalledTimes(1);
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(mock2.connected).toBe(false);
    expect(mock2.identityChanged).toBe(true);
    expect(fw.rescue).toBe(false);
    expect(mock2.frameLog.some((e) => e.req[0] === 0x08)).toBe(false);

    // Direct withTransport getProtocolVersion drift
    await device.connectGenericMock('g12', { latencyMs: 0, quirks: { secondProtocol: '1.3.0.0' } });
    const mock3 = device.transport as GenericMockTransport;
    const close3 = vi.spyOn(mock3, 'close');
    await expect(device.withTransport((t) => t.getProtocolVersion())).rejects.toThrow(GenericIdentityChangedError);
    expect(close3).toHaveBeenCalledTimes(1);
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 12' }));
    expect(mock3.connected).toBe(false);
    expect(mock3.identityChanged).toBe(true);
  });

  it('pre-marked transport closes immediately via closeIfIdentityChanged on next withTransport and on profile poll with 0 frames sent', async () => {
    // 1. Direct withTransport on pre-marked transport
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    const mock = device.transport as GenericMockTransport;
    const closeSpy = vi.spyOn(mock, 'close');

    await expect(mock.getDeviceInfo()).rejects.toThrow(GenericIdentityChangedError);
    expect(mock.identityChanged).toBe(true);
    const framesAtMark = mock.frameLog.length;

    await expect(device.withTransport((t) => t.getActiveProfile())).rejects.toThrow(tr('error.notConnected'));
    expect(mock.frameLog.length).toBe(framesAtMark);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(mock.connected).toBe(false);

    // 2. Idle profile poll (checkKeyboardProfile) on pre-marked transport
    pinias.freshPinia();
    const d2 = useDeviceStore();
    await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    const m2 = d2.transport as GenericMockTransport;
    const close2 = vi.spyOn(m2, 'close');
    await expect(m2.getDeviceInfo()).rejects.toThrow(GenericIdentityChangedError);
    const framesAtMark2 = m2.frameLog.length;

    await d2.checkKeyboardProfile();
    expect(m2.frameLog.length).toBe(framesAtMark2);
    expect(close2).toHaveBeenCalledTimes(1);
    expect(d2.status).toBe('error');
    expect(d2.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(d2.unknown.profiles).toBe(false);
    expect(m2.connected).toBe(false);
  });

  it('paths outside withTransport: connect(), tryAutoReconnect(), and replug re-init each close ONCE with error.protocolUnknown on drift during init', async () => {
    const makeDriftingInitMock = () => {
      const m = createGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
      const origFeat = m.getFeatures.bind(m);
      vi.spyOn(m, 'getFeatures').mockImplementation(async () => {
        await m.getDeviceInfo(); // 2nd 01 02 right after setSupport('generic')
        return origFeat();
      });
      return m;
    };

    // 1. connect() path (runs `init(t, false).catch(() => undefined)`)
    const mConnect = makeDriftingInitMock();
    const closeConnect = vi.spyOn(mConnect, 'close');
    nextConnectHid = async () => mConnect;
    const d1 = useDeviceStore();
    await d1.connect();
    expect(closeConnect).toHaveBeenCalledTimes(1);
    expect(d1.status).toBe('error');
    expect(d1.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(d1.refusal?.reason).toBe('protocol');
    expect(d1.transport).toBeNull();
    expect(mConnect.connected).toBe(false);
    expect(mConnect.identityChanged).toBe(true);

    // 2. tryAutoReconnect() path
    const hidListeners = new Map<string, Set<(e: unknown) => void>>();
    vi.stubGlobal('navigator', {
      hid: {
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          let s = hidListeners.get(ev);
          if (!s) hidListeners.set(ev, (s = new Set()));
          s.add(fn);
        },
        removeEventListener: (ev: string, fn: (e: unknown) => void) => hidListeners.get(ev)?.delete(fn),
        getDevices: async () => [],
        requestDevice: async () => [],
      },
    });
    pinias.freshPinia();
    const mAuto = makeDriftingInitMock();
    const closeAuto = vi.spyOn(mAuto, 'close');
    nextReconnectHid = async () => mAuto;
    const d2 = useDeviceStore();
    expect(await d2.tryAutoReconnect()).toBe(false);
    expect(closeAuto).toHaveBeenCalledTimes(1);
    expect(d2.status).toBe('error');
    expect(d2.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(d2.refusal?.reason).toBe('protocol');
    expect(mAuto.connected).toBe(false);

    // 3. Replug re-init path (disconnect arms replug listener -> HID 'connect' fires tryAutoReconnect -> init)
    pinias.freshPinia();
    const mInitial = createGenericMock('g60', { latencyMs: 0 });
    nextConnectHid = async () => mInitial;
    const d3 = useDeviceStore();
    await d3.connect();
    expect(d3.status).toBe('connected');

    const mReplug = makeDriftingInitMock();
    const closeReplug = vi.spyOn(mReplug, 'close');
    let replugResolve!: () => void;
    const replugDone = new Promise<void>((r) => { replugResolve = r; });
    nextReconnectHid = async () => mReplug;
    vi.spyOn(mReplug, 'close').mockImplementation(async () => {
      await GenericMockTransport.prototype.close.call(mReplug);
      replugResolve();
    });

    // Simulate physical unplug -> arms replug listener
    mInitial.replug();
    expect(d3.status).toBe('idle');

    // Simulate replug connect event for the same VID:PID
    const connectEvent = {
      device: {
        vendorId: VENDOR_ID,
        productId: 0xf001,
        collections: [{ usagePage: CONFIG_USAGE_PAGE, usage: CONFIG_USAGE }],
      },
    };
    for (const fn of [...(hidListeners.get('connect') ?? [])]) fn(connectEvent);
    await replugDone;
    await new Promise((r) => setTimeout(r, 0));

    expect(closeReplug).toHaveBeenCalledTimes(1);
    expect(d3.status).toBe('error');
    expect(d3.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(d3.refusal?.reason).toBe('protocol');
    expect(mReplug.connected).toBe(false);
  });

  it('S2A-5 (kills A5+A6 pair): swallowed identity drift during the LAST init read (last row getKeymapRow) closes ONCE via closeIfIdentityChanged in both connect() and tryAutoReconnect(), and status NEVER reaches connected', async () => {
    const makeSwallowedLastInitDriftMock = () => {
      const m = createGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
      const origRow = m.getKeymapRow.bind(m);
      vi.spyOn(m, 'getKeymapRow').mockImplementation(async (layer, row) => {
        const res = await origRow(layer, row);
        // Last init read on g60 (row 5): drift happens and its error is swallowed!
        if (row === 5) await m.getDeviceInfo().catch(() => undefined);
        return res;
      });
      return m;
    };

    // 1. connect() path
    const mConnect = makeSwallowedLastInitDriftMock();
    const closeConnect = vi.spyOn(mConnect, 'close');
    nextConnectHid = async () => mConnect;
    const d1 = useDeviceStore();
    const seen1: string[] = [];
    const stop1 = watch(() => d1.status, (s) => seen1.push(s), { flush: 'sync' });
    try {
      await d1.connect();
    } finally {
      stop1();
    }
    expect(closeConnect).toHaveBeenCalledTimes(1);
    expect(seen1).not.toContain('connected');
    expect(d1.status).toBe('error');
    expect(d1.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(d1.refusal?.reason).toBe('protocol');
    expect(d1.transport).toBeNull();
    expect(mConnect.connected).toBe(false);
    expect(mConnect.identityChanged).toBe(true);

    // 2. tryAutoReconnect() path (needs navigator.hid present so tryAutoReconnect reaches reconnectGrantedHid -> init)
    vi.stubGlobal('navigator', {
      hid: {
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        getDevices: async () => [],
        requestDevice: async () => [],
      },
    });
    pinias.freshPinia();
    const mAuto = makeSwallowedLastInitDriftMock();
    const closeAuto = vi.spyOn(mAuto, 'close');
    nextReconnectHid = async () => mAuto;
    const d2 = useDeviceStore();
    const seen2: string[] = [];
    const stop2 = watch(() => d2.status, (s) => seen2.push(s), { flush: 'sync' });
    let autoOk = true;
    try {
      autoOk = await d2.tryAutoReconnect();
    } finally {
      stop2();
    }
    expect(autoOk).toBe(false);
    expect(closeAuto).toHaveBeenCalledTimes(1);
    expect(seen2).not.toContain('connected');
    expect(d2.status).toBe('error');
    expect(d2.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(d2.refusal?.reason).toBe('protocol');
    expect(d2.transport).toBeNull();
    expect(mAuto.connected).toBe(false);
    expect(mAuto.identityChanged).toBe(true);
  });

  it('liveness check after 3 consecutive misses closes ONCE with error.protocolUnknown on secondBoard drift without flushing queued edits or opening rescue', async () => {
    const device = useDeviceStore();
    const fw = useFirmwareStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    const mock = device.transport as GenericMockTransport;
    const closeSpy = vi.spyOn(mock, 'close');
    const journalStart = vi.fn(() => 'test:1');
    sync.setGenericHooks({ journalStart });
    const flushSpy = vi.spyOn(sync, 'flush');

    mock.setReplyOverride(([f, op]) => {
      if (f === 0x02 && op === 0x05) return null;
      if (f === 0x01 && op === 0x02) {
        // Queue an edit right as the liveness 01 02 runs: closeAfterTimeouts must drop it without flushing
        sync.enqueue({
          key: 'perf:0:0',
          group: SAVE_GROUP.PERFORMANCE,
          profile: 0,
          kind: 'perf',
          label: 'Queued edit',
          write: async () => undefined,
          verify: async () => true,
        });
      }
      return undefined;
    });

    vi.clearAllTimers();
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 3; i++) {
        await advanceUntilSettled(device.withTransport((t) => t.getPollingRate()).catch(() => undefined));
      }
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      fakeProfilePollInterval();
    }

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(device.status).toBe('error');
    expect(device.error).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
    expect(device.refusal?.reason).toBe('protocol');
    expect(mock.connected).toBe(false);
    expect(fw.rescue).toBe(false);
    expect(flushSpy).not.toHaveBeenCalled();
    expect(journalStart).not.toHaveBeenCalled();
    expect(sync.pendingCount()).toBe(0);
    expect(mock.frameLog.some((e) => e.req[0] === 0x08)).toBe(false);
  });

  it('MW9-21: closing on GenericIdentityChangedError never calls disconnect()/flush — two queued edits leave 0 journal entries and 0 write frames', async () => {
    for (const via of ['export', 'withTransport'] as const) {
      const pinia = pinias.freshPinia();
      const device = useDeviceStore();
      const sync = useSyncStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
      const mock = device.transport as GenericMockTransport;
      const perf1 = await mock.getPerformance({ row: 1, col: 0 });
      const perf2 = await mock.getPerformance({ row: 1, col: 1 });
      mock.grantGenericWrites(['perf']);

      const journalStart = vi.fn(() => 'test:1');
      sync.setGenericHooks({ journalStart });
      const flushSpy = vi.spyOn(sync, 'flush');

      sync.enqueue({
        key: 'perf:0:0',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,0', before: perf1 }],
        label: 'Travel Esc',
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf1, normalPress: 1.5, normalRelease: 1.5 }); },
        verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
      });
      sync.enqueue({
        key: 'perf:0:1',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        targets: [{ target: 'perf:1,1', before: perf2 }],
        label: 'Travel 1',
        write: async (t) => { await t.setPerformance({ row: 1, col: 1 }, { ...perf2, normalPress: 1.6, normalRelease: 1.6 }); },
        verify: async (t) => (await t.getPerformance({ row: 1, col: 1 })).normalPress === 1.6,
      });
      expect(sync.pendingCount()).toBe(2);

      const framesBefore = mock.frameLog.length;
      if (via === 'export') {
        await exportKeyboardInfo();
      } else {
        await expect(device.withTransport((t) => t.getDeviceInfo())).rejects.toThrow(GenericIdentityChangedError);
      }

      expect(flushSpy, via).not.toHaveBeenCalled();
      expect(journalStart, via).not.toHaveBeenCalled();
      const newFrames = mock.frameLog.slice(framesBefore);
      expect(newFrames.map((e) => e.req.slice(0, 2)), via).toEqual([[0x01, 0x02]]);
      expect(device.status, via).toBe('error');
      expect(device.error, via).toBe(tr('error.protocolUnknown', { name: 'Mock 60' }));
      expect(sync.pendingCount(), via).toBe(0);
      expect(mock.connected, via).toBe(false);
      // exportKeyboardInfo() touches useLiveStore -> useMkbwStore; withTransport never creates mkbw.
      if (via === 'withTransport') expect('mkbw' in pinia.state.value, via).toBe(false);
    }
  });

  it('AE64 invariance: an AE64/demo withTransport callback throwing an ordinary error does NOT trigger identityChanged close', async () => {
    for (const seed of ['max', 'pro', 'pro-xinput'] as DemoSeed[]) {
      pinias.freshPinia();
      const device = useDeviceStore();
      await device.connectDemo(seed);
      const mock = device.transport as MockTransport;
      const closeSpy = vi.spyOn(mock, 'close');
      clearToasts();

      expect(mock.identityChanged, seed).toBe(false);
      await expect(device.withTransport(async () => {
        throw new Error('ordinary failure');
      })).rejects.toThrow('ordinary failure');

      expect(device.status, seed).toBe('connected');
      expect(device.error, seed).toBeNull();
      expect(device.refusal, seed).toBeNull();
      expect(mock.connected, seed).toBe(true);
      expect(mock.identityChanged, seed).toBe(false);
      expect(closeSpy, seed).not.toHaveBeenCalled();
      expect(useToast().items.value, seed).toHaveLength(0);
    }
  });
});
