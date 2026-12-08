// MKB-W step 2 Phase B — RG9 (E1–E7, E3 own result + mode tests, per-feature checks, WR1b/S1-3b,
// WR10, rulesVersion, F13) and MW9-12 end-to-end.
// Covers DESIGN v6.12 §14.1, §14.3, §14.4.2, §14.4.3, §14.7, §14.15, §16.3 RG9.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WriteDenyEntry } from '../src/protocol/constants';

const mockState = vi.hoisted(() => ({
  denylist: [] as WriteDenyEntry[],
}));

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return {
    ...orig,
    get WRITE_DENYLIST() {
      return mockState.denylist;
    },
  };
});

import {
  BaseTransport, CONFIG_USAGE, CONFIG_USAGE_PAGE, GenericMockTransport, MKBW_RULES_VERSION,
  PRODUCT_ID_MAX, SAVE_GROUP, VENDOR_ID, createGenericMock,
} from '../src/protocol';
import type { Ae64Transport, Bytes, Performance, TransportIdentity } from '../src/protocol';
import { setLocale } from '../src/i18n/locale';
import { t as tr, vi as viAll } from '../src/i18n/vi';
import { en as enAll } from '../src/i18n/en';
import { useToast } from '../src/components/ui/toast';
import { PROFILE_POLL_MS, useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, appBuildVersion, perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

const pinias = createPiniaTracker();

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

/** Minimal AE64-identity transport reporting an unlisted board `0030000F` (`support === 'ae64-unlisted'`, RG9 E1). */
class UnlistedAe64Transport extends BaseTransport {
  readonly kind = 'mock' as const;
  readonly productName = 'AE64 Unlisted';
  readonly productId = PRODUCT_ID_MAX;
  private open = true;
  override get identity(): TransportIdentity {
    return {
      vendorId: VENDOR_ID,
      productId: PRODUCT_ID_MAX,
      productName: this.productName,
      collections: [{ usagePage: CONFIG_USAGE_PAGE, usage: CONFIG_USAGE, inputReports: [64], outputReports: [64] }],
    };
  }
  get connected(): boolean { return this.open; }
  async close(): Promise<void> { this.open = false; }
  protected async exchange(frame: Uint8Array): Promise<Bytes> {
    const out = new Uint8Array(64);
    const [f, op, a = 0, b = 0] = frame;
    out[0] = f;
    out[1] = op;
    if (f === 0x01 && op === 0x02) {
      // Board 0030000F (not in ALLOWED_BOARDS), runMode 0
      out.set([0x01, 0x02, 1, 0, 0x00, 0x30, 0x00, 0x0f, 1, 0, 0, 0, 1, 0, 0, 0, 0], 0);
      out.set([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc], 17);
    } else if (f === 0x01 && op === 0x01) {
      out.set([0x01, 0x01, 1, 3, 0, 0], 0);
    } else if (f === 0x02 && op === 0x03 && a === 0x00) {
      out.set([0x02, 0x03, 0x00, 4], 0);
    } else if (f === 0x02 && op === 0x03 && a === 0x01) {
      out.set([0x02, 0x03, 0x01, 0], 0);
    } else if (f === 0x02 && op === 0x03 && a === 0x03) {
      out.set([0x02, 0x03, 0x03, b, 0x50, 0x31], 0);
    } else if (f === 0x02 && op === 0x0c && a === 0x00) {
      out.set([0x02, 0x0c, 0x00, 1, 1], 0);
    } else if (f === 0x03 && op === 0x05) {
      out[2] = a;
    } else if (f === 0x03 && op === 0x01) {
      out[2] = a;
      out[3] = b;
    }
    return out;
  }
}

beforeEach(() => {
  mockState.denylist = [];
  installLocks();
  clearToasts();
  pinias.freshPinia();
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  await pinias.disconnectAll();
  vi.useRealTimers();
  mockState.denylist = [];
  removeLocks();
  delete (navigator as unknown as { hid?: unknown }).hid;
  clearToasts();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('RG9 global eligibility checks E1–E7 (DESIGN v6.12 §14.3, §14.15)', () => {
  it('E1: ae64-unlisted (board 0030000F) fails E1 with F8 text and never calls grantGenericWrites', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const t = new UnlistedAe64Transport();
    const grantSpy = vi.spyOn(t, 'grantGenericWrites');
    await device.adoptFromFirmware(t, false);

    expect(device.support).toBe('ae64-unlisted');
    expect(device.boardAllowed).toBe(false);
    const e1 = mkbw.globalChecks.find((c) => c.id === 'E1')!;
    expect(e1.ok).toBe(false);
    expect(e1.reason).toBe(tr('mkbw.e1.unlisted', { board: '0030000F' }));
    expect(e1.reason).toContain('0030000F');
    expect(mkbw.writesActive).toBe(false);
    expect(grantSpy).not.toHaveBeenCalled();

    setLocale('en');
    const e1En = mkbw.globalChecks.find((c) => c.id === 'E1')!;
    expect(e1En.reason).toContain('0030000F');
    expect(e1En.reason).toContain('not on the verified list');
  });

  it('E2: protocol 1.1.0.0 and 1.4.0.0 fail E2 with version; g12 (1.2.1.0), gtwin (1.2.0.0) and g60 (1.3.0.0) pass (kills MW9-1)', async () => {
    for (const badProto of ['1.1.0.0', '1.4.0.0']) {
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { protocol: badProto } });
      const e2 = mkbw.globalChecks.find((c) => c.id === 'E2')!;
      expect(e2.ok, badProto).toBe(false);
      expect(e2.reason).toBe(tr('mkbw.e2.unsupported', { name: 'Mock 60', version: badProto }));
      expect(mkbw.allGlobalChecksPass).toBe(false);
    }

    for (const name of ['g12', 'gtwin', 'g60'] as const) {
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock(name, { latencyMs: 0 });
      const e2 = mkbw.globalChecks.find((c) => c.id === 'E2')!;
      expect(e2.ok, name).toBe(true);
      expect(e2.reason).toBeNull();
    }
  });

  it('E3: board, protocol, and all entries each fail E3 with exact text, keep stored opt-in, and NEVER call grantGenericWrites (kills MW9-2)', async () => {
    const cases: { mock: 'g60' | 'g12'; entry: WriteDenyEntry; kbKey: string }[] = [
      {
        mock: 'g60',
        entry: { board: '00f00001', reason: 'bad read-back', since: '0.3.2' },
        kbKey: '00f00001:102030405060708090a0b0c0',
      },
      {
        mock: 'g12',
        entry: { protocol: '1.2', reason: 'proto 1.2 paused', since: '0.3.3' },
        kbKey: '00f0000e:102030405060708090a0b0c0',
      },
      {
        mock: 'g60',
        entry: { all: true, reason: 'emergency pause', since: '0.3.4' },
        kbKey: '00f00001:102030405060708090a0b0c0',
      },
    ];

    for (const c of cases) {
      localStorage.clear();
      // Pre-store an existing valid opt-in to verify E3 keeps it intact!
      const savedOptIn = { at: '2026-11-28T00:00:00.000Z', build: '0.3.1' };
      localStorage.setItem(`${MKBW_RECORD_PREFIX}${c.kbKey}`, JSON.stringify({
        v: 1,
        rulesVersion: MKBW_RULES_VERSION,
        optIn: savedOptIn,
        stop: null,
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: {},
        noserialOpen: {},
      }));

      mockState.denylist = [c.entry];
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock(c.mock, { latencyMs: 0 });
      const grantSpy = vi.spyOn(mock, 'grantGenericWrites');

      await device.adoptFromFirmware(mock, true);

      // E3's own result (v6.37 V37-2): raw test reason with no mkbw.e3.why.* key shows mkbw.e3.deniedNoReason.
      setLocale('vi');
      const e3Vi = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3Vi.ok).toBe(false);
      expect(e3Vi.reason).toBe(tr('mkbw.e3.deniedNoReason', { since: c.entry.since }));
      expect(e3Vi.reason).not.toContain(c.entry.reason);

      setLocale('en');
      const e3En = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3En.ok).toBe(false);
      expect(e3En.reason).toBe(tr('mkbw.e3.deniedNoReason', { since: c.entry.since }));
      expect(e3En.reason).not.toContain(c.entry.reason);
      setLocale('vi');

      // Opt-in kept, writes off, grantGenericWrites NEVER called (not on connect, not on enableWrites, not on tryAutoResume)
      expect(mkbw.storedOptIn).toEqual(savedOptIn);
      const rawAfter = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${c.kbKey}`)!);
      expect(rawAfter.optIn).toEqual(savedOptIn);
      expect(mkbw.writesActive).toBe(false);
      expect(await mkbw.tryAutoResume()).toBe(false);
      const enableRes = mkbw.enableWrites();
      expect(enableRes.ok).toBe(false);
      expect(enableRes.reason).toBe(e3Vi.reason);
      expect(grantSpy).not.toHaveBeenCalled();
    }
  });

  it('E3 all-boards denylist entry: fails E3 under production/desktop/test/development (grantGenericWrites never called), passes when denylist is empty', async () => {
    const entry: WriteDenyEntry = { all: true, reason: 'testKill', since: '0.3.2' };
    const whyKey = 'mkbw.e3.why.testKill';
    const viMap = viAll as unknown as Record<string, string>;
    const enMap = enAll as unknown as Record<string, string>;
    viMap[whyKey] = 'Phát hiện lỗi ghi trên bo mạch này.';
    enMap[whyKey] = 'A write problem was found on this board.';
    mockState.denylist = [entry];

    try {
      for (const mode of ['production', 'desktop', 'test', 'development'] as const) {
        vi.stubEnv('MODE', mode);
        pinias.freshPinia();
        const device = useDeviceStore();
        const mkbw = useMkbwStore();
        const mock = createGenericMock('g60', { latencyMs: 0 });
        const grantSpy = vi.spyOn(mock, 'grantGenericWrites');
        await device.adoptFromFirmware(mock, true);

        const e3 = mkbw.globalChecks.find((x) => x.id === 'E3')!;
        expect(e3.ok, mode).toBe(false);
        expect(e3.reason, mode).toBe(tr('mkbw.e3.denied', { since: '0.3.2', reason: viMap[whyKey] }));
        expect(e3.reason, mode).not.toContain('testKill');
        expect(mkbw.writesActive, mode).toBe(false);
        expect(grantSpy, mode).not.toHaveBeenCalled();
      }

      mockState.denylist = [];
      vi.stubEnv('MODE', 'production');
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const e3Empty = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3Empty.ok).toBe(true);
    } finally {
      delete viMap[whyKey];
      delete enMap[whyKey];
    }
  });

  it('RG9 v6.37 (V37-2, kills MW9-41): E3 shows mkbw.e3.why.testKill when present in both languages, mkbw.e3.deniedNoReason when absent, never raw "testKill", and never grants', async () => {
    const entry: WriteDenyEntry = { board: '00f00001', reason: 'testKill', since: '0.3.2' };
    const whyKey = 'mkbw.e3.why.testKill';
    const viMap = viAll as unknown as Record<string, string>;
    const enMap = enAll as unknown as Record<string, string>;

    // 1. With mkbw.e3.why.testKill present in both languages -> E3 shows mkbw.e3.denied with that text, never raw "testKill".
    viMap[whyKey] = 'Phát hiện lỗi ghi trên bo mạch này.';
    enMap[whyKey] = 'A write problem was found on this board.';
    try {
      mockState.denylist = [entry];
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      const grantSpy = vi.spyOn(mock, 'grantGenericWrites');
      await device.adoptFromFirmware(mock, true);

      setLocale('vi');
      const e3Vi = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3Vi.ok).toBe(false);
      expect(e3Vi.reason).toBe('Ghi đã bị tắt cho bàn phím này từ bản 0.3.2: Phát hiện lỗi ghi trên bo mạch này.');
      expect(e3Vi.reason).not.toContain('testKill');

      setLocale('en');
      const e3En = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3En.ok).toBe(false);
      expect(e3En.reason).toBe('Writes were turned off for this keyboard in version 0.3.2: A write problem was found on this board.');
      expect(e3En.reason).not.toContain('testKill');
      setLocale('vi');

      expect(mkbw.enableWrites().ok).toBe(false);
      expect(grantSpy).not.toHaveBeenCalled();

      // Also verify Lock-1 WritesDeniedError fallback in syncGrant uses the localized text, never raw "testKill".
      await mkbw.takeOptInBackup();
      device.info = { ...device.info!, boardIdHex: 'deadbeef' };
      mkbw.refresh();
      expect(mkbw.globalChecks.find((x) => x.id === 'E3')!.ok).toBe(true);
      const deniedRes = mkbw.enableWrites();
      expect(deniedRes.ok).toBe(false);
      expect(deniedRes.reason).toBe('Ghi đã bị tắt cho bàn phím này từ bản 0.3.2: Phát hiện lỗi ghi trên bo mạch này.');
      expect(deniedRes.reason).not.toContain('testKill');
    } finally {
      delete viMap[whyKey];
      delete enMap[whyKey];
    }

    // 2. Without mkbw.e3.why.testKill -> E3 shows mkbw.e3.deniedNoReason in both languages, still no grant, never raw "testKill".
    {
      mockState.denylist = [entry];
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      const grantSpy = vi.spyOn(mock, 'grantGenericWrites');
      await device.adoptFromFirmware(mock, true);

      setLocale('vi');
      const e3Vi = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3Vi.ok).toBe(false);
      expect(e3Vi.reason).toBe('Ghi đã bị tắt cho bàn phím này từ bản 0.3.2.');
      expect(e3Vi.reason).not.toContain('testKill');

      setLocale('en');
      const e3En = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3En.ok).toBe(false);
      expect(e3En.reason).toBe('Writes were turned off for this keyboard in version 0.3.2.');
      expect(e3En.reason).not.toContain('testKill');
      setLocale('vi');

      expect(mkbw.enableWrites().ok).toBe(false);
      expect(grantSpy).not.toHaveBeenCalled();
    }
  });

  it('MW9-12 end-to-end: with E3 forced to pass on a denylisted board, Lock 1 WritesDeniedError leaves 0 trace (0 frames, 0 journal, 0 stop, 0 count, 0 write log, null sync error)', async () => {
    mockState.denylist = [{ board: '00f00001', reason: 'killed-board', since: '0.3.2' }];
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    await device.adoptFromFirmware(mock, true);
    const perf0 = await mock.getPerformance({ row: 1, col: 0 });
    await mkbw.takeOptInBackup();

    // Force E3 to pass by changing ONLY store's device.info.boardIdHex while Lock 1 keeps its own classified 00f00001 (KS3)!
    device.info = { ...device.info!, boardIdHex: 'deadbeef' };
    mkbw.refresh();
    expect(mkbw.globalChecks.find((c) => c.id === 'E3')!.ok).toBe(true);

    // 1. enableWrites() reaches Lock 1 -> WritesDeniedError -> 0 trace
    const framesBefore = mock.frameLog.length;
    const enableRes = mkbw.enableWrites();
    expect(enableRes.ok).toBe(false);
    expect(enableRes.denied?.reason).toBe('killed-board');
    expect(mock.frameLog.length).toBe(framesBefore);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.timeouts).toEqual({});
    expect(mkbw.writeLog).toHaveLength(0);
    expect(mkbw.storedOptIn).toBeNull();

    // 2. Also pre-store an opt-in so tryAutoResume() reaches syncGrant -> Lock 1 WritesDeniedError -> 0 trace,
    //    and sync.flush() hits beforeBatch (which never grants, S2PB-1) with 0 frames and 0 grant calls!
    const kbKey = mkbw.activeKbKey!;
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: '0.3.1' },
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    }));
    mkbw.refresh();

    expect(await mkbw.tryAutoResume()).toBe(false);
    expect(mock.frameLog.slice(framesBefore).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.timeouts).toEqual({});
    expect(mkbw.writeLog).toHaveLength(0);
    expect(useToast().items.value).toHaveLength(0);

    const grantSpy = vi.spyOn(mock, 'grantGenericWrites');
    const framesBeforeFlush = mock.frameLog.length;
    const onDrop = vi.fn();
    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel Esc',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async () => true,
      onDrop,
    });

    await expect(sync.flush()).rejects.toThrow();

    expect(grantSpy).not.toHaveBeenCalled();
    expect(mock.frameLog.length).toBe(framesBeforeFlush);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.timeouts).toEqual({});
    expect(mkbw.writeLog).toHaveLength(0);
    const report = mkbw.buildWriteReport();
    expect(report.payload.stop).toBeNull();
    expect(report.payload.journal).toHaveLength(0);
    expect(report.payload.writeLog).toHaveLength(0);
  });

  it('E4: gmiss (missing layout row 3) fails E4', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('gmiss', { latencyMs: 0 });
    const e4 = mkbw.globalChecks.find((c) => c.id === 'E4')!;
    expect(e4.ok).toBe(false);
    expect(e4.reason).toBe(tr('mkbw.e4.missingLayout'));
  });

  it('E5: localStorage throwing on setItem, getItem, or removeItem each fails E5 (kills MW9-3)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    expect(mkbw.globalChecks.find((c) => c.id === 'E5')!.ok).toBe(true);

    for (const method of ['setItem', 'getItem', 'removeItem'] as const) {
      const spy = vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
      mkbw.refresh();
      const e5 = mkbw.globalChecks.find((c) => c.id === 'E5')!;
      expect(e5.ok, `throw on ${method}`).toBe(false);
      expect(e5.reason).toBe(tr('mkbw.e5.noStorage'));
      spy.mockRestore();
    }
  });

  it('E6: navigator.locks undefined fails E6 (kills MW14-1); restored passes E6', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    removeLocks();
    await device.connectGenericMock('g60', { latencyMs: 0 });

    const e6Off = mkbw.globalChecks.find((c) => c.id === 'E6')!;
    expect(e6Off.ok).toBe(false);
    expect(e6Off.reason).toBe(tr('mkbw.e6.noLocks'));

    installLocks();
    mkbw.refresh();
    expect(mkbw.globalChecks.find((c) => c.id === 'E6')!.ok).toBe(true);
  });

  it('E7: board stop record fails E7 and blocks writes', async () => {
    const kbKey = '00f00001:102030405060708090a0b0c0';
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: '0.3.1' },
      stop: {
        at: '2026-11-28T00:01:00.000Z',
        build: '0.3.1',
        kind: 'board',
        reason: 'read-back mismatch',
        job: { kind: 'perf', targets: [] },
        frames: { t: 1, kind: 'perf', target: 'perf:1,0', written: [], readBack: [], result: 'mismatch' },
      },
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    }));
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });

    const e7 = mkbw.globalChecks.find((c) => c.id === 'E7')!;
    expect(e7.ok).toBe(false);
    expect(e7.reason).toContain('read-back mismatch');
    expect(mkbw.writesActive).toBe(false);
  });
});

describe('RG9 per-feature checks, S1-3b / WR1b, WR10, rulesVersion & F13', () => {
  it('missing 02 0C turns perf and advanced off while the rest stay on (kills MW9-6)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 0C 00' } });
    await mkbw.probeFeatures();

    expect(mkbw.featureChecks.perf.ok).toBe(false);
    expect(mkbw.featureChecks.advanced.ok).toBe(false);
    for (const k of ['lightBase', 'palette', 'ledPage', 'keymap', 'profileSelect', 'profileName', 'rgbSleep'] as const) {
      expect(mkbw.featureChecks[k].ok, k).toBe(true);
    }
  });

  it('one key with rangeMax 900 turns perf and advanced off; others stay on', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { range: { key: '1,0', um: 900 } } });
    await mkbw.probeFeatures();

    expect(mkbw.featureChecks.perf.ok).toBe(false);
    expect(mkbw.featureChecks.perf.reason).toBe(tr('mkbw.feat.perfRange'));
    expect(mkbw.featureChecks.advanced.ok).toBe(false);
    expect(mkbw.featureChecks.keymap.ok).toBe(true);
    expect(mkbw.featureChecks.lightBase.ok).toBe(true);
    expect(mkbw.featureChecks.rgbSleep.ok).toBe(true);
  });

  it('godd profile count 6 turns every profile-tagged feature off with profile reason, keeping RGB sleep ON (kills MW9-8)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('godd', { latencyMs: 0 });
    await mkbw.probeFeatures();

    for (const k of ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName'] as const) {
      expect(mkbw.featureChecks[k].ok, k).toBe(false);
      expect(mkbw.featureChecks[k].reason, k).toBe(tr('mkbw.feat.profiles', { n: 6 }));
    }
    expect(mkbw.featureChecks.rgbSleep.ok).toBe(true);
  });

  it('godd truncated 02 08 00 (with profiles: 4) turns lighting off; g75 strip disallows strip LEDs while allowing area 0', async () => {
    // Truncated 02 08 00 on godd
    const d1 = useDeviceStore();
    const m1 = useMkbwStore();
    await d1.connectGenericMock('godd', { latencyMs: 0, quirks: { profiles: 4 } });
    await m1.probeFeatures();
    expect(m1.featureChecks.lightBase.ok).toBe(false);
    expect(m1.featureChecks.palette.ok).toBe(false);
    expect(m1.featureChecks.ledPage.ok).toBe(false);
    expect(m1.featureChecks.keymap.ok).toBe(true);
    expect(m1.featureChecks.rgbSleep.ok).toBe(true);

    // g75: area 0 is 6x16 matrix, area 1 is 1x20 strip
    pinias.freshPinia();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g75', { latencyMs: 0 });
    await m2.takeOptInBackup();
    expect(m2.enableWrites().ok).toBe(true);
    expect(m2.canWriteLightArea(0)).toBe(true);
    expect(m2.canWriteLightArea(1)).toBe(true);
    expect(m2.canWriteLedArea(0)).toBe(true);
    expect(m2.canWriteLedArea(1)).toBe(false);
  });

  it('missing 02 0D 01 turns RGB sleep off while perf stays on', async () => {
    const d1 = useDeviceStore();
    const m1 = useMkbwStore();
    await d1.connectGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 0D 01' } });
    await m1.probeFeatures();
    expect(m1.featureChecks.rgbSleep.ok).toBe(false);
    expect(m1.featureChecks.perf.ok).toBe(true);
  });

  it('undecodable 06 01 marks only that key read-only while advanced stays on', async () => {
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { undecodable: '1,0' } });
    await m2.probeFeatures();
    expect(m2.featureChecks.advanced.ok).toBe(true);
    expect(m2.isAdvancedKeyReadOnly(1, 0)).toBe(true);
    expect(m2.isAdvancedKeyReadOnly(1, 1)).toBe(false);
  });

  it('WR10 noEchoOn 02 0D 01 turns RGB sleep off with notice, NO stop, NO timeout miss', async () => {
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();
    await d3.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0D 01' } });
    const mock3 = d3.transport as GenericMockTransport;
    const timeoutsBefore = mock3.stats.timeouts;
    await m3.probeFeatures();
    expect(m3.featureChecks.rgbSleep.ok).toBe(false);
    expect(m3.featureChecks.rgbSleep.reason).toBe(tr('mkbw.feat.noEcho', { cmd: '02 0D 01' }));
    expect(m3.boardStop).toBeNull();
    expect(m3.sessionStop).toBeNull();
    expect(mock3.stats.timeouts).toBe(timeoutsBefore);
  });

  it('S1-3b / WR1b: row-3 wrong-row reply turns keymap, perf, advanced off strictly via t.hasAddressFailure with WR10 notice (kills MW6-20)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => {
        // Row 3 answers with row 2's header byte (still valid layout entries, so MKB-V layout looks fine!)
        if (req[0] === 0x03 && req[1] === 0x05 && req[2] === 3) {
          return [0x03, 0x05, 2, 0x01, 0x00, 0x11, 0x00];
        }
        return undefined;
      },
    });
    const mock = device.transport as GenericMockTransport;
    expect(mock.hasAddressFailure([0x03, 0x05, 3])).toBe(true);
    expect(device.keys.length).toBeGreaterThan(0); // MKB-V view unchanged!
    expect(mkbw.globalChecks.find((c) => c.id === 'E4')!.ok).toBe(true);

    const notice = tr('mkbw.feat.noEcho', { cmd: '03 05 03' });
    expect(mkbw.featureChecks.keymap.ok).toBe(false);
    expect(mkbw.featureChecks.keymap.reason).toBe(notice);
    expect(mkbw.featureChecks.perf.ok).toBe(false);
    expect(mkbw.featureChecks.perf.reason).toBe(notice);
    expect(mkbw.featureChecks.advanced.ok).toBe(false);
    expect(mkbw.featureChecks.advanced.reason).toBe(notice);
    // S2PB-1: before the facts read ends, features without an init failure are off with `notRead`
    expect(mkbw.featureChecks.lightBase.ok).toBe(false);
    expect(mkbw.featureChecks.lightBase.reason).toBe(tr('mkbw.feat.notRead'));
    expect(mkbw.featureChecks.rgbSleep.ok).toBe(false);
    expect(mkbw.featureChecks.rgbSleep.reason).toBe(tr('mkbw.feat.notRead'));
    await mkbw.probeFeatures();
    expect(mkbw.featureChecks.keymap.ok).toBe(false);
    expect(mkbw.featureChecks.keymap.reason).toBe(notice);
    expect(mkbw.featureChecks.perf.ok).toBe(false);
    expect(mkbw.featureChecks.perf.reason).toBe(notice);
    expect(mkbw.featureChecks.advanced.ok).toBe(false);
    expect(mkbw.featureChecks.advanced.reason).toBe(notice);
    expect(mkbw.featureChecks.lightBase.ok).toBe(true);
    expect(mkbw.featureChecks.rgbSleep.ok).toBe(true);
    expect(mkbw.boardStop).toBeNull();
  });

  it('older rulesVersion ignores stored opt-in so writes stay off until re-enabled (kills MW9-7)', async () => {
    const kbKey = '00f00001:102030405060708090a0b0c0';
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION - 1,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: '0.3.1' },
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    }));
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const grantSpy = vi.spyOn(mock, 'grantGenericWrites');
    await device.adoptFromFirmware(mock, true);

    expect(mkbw.hasValidStoredOptIn).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(grantSpy).not.toHaveBeenCalled();
  });

  it('F13: storage throwing on opt-in save keeps writes off; storage throwing on stop keeps stop in page map across reconnect; new page fails E5 (kills MW9-4, MW9-5)', async () => {
    // 1. Storage throws ONLY while saving opt-in record -> writes stay off, grant revoked, enableError set
    const d1 = useDeviceStore();
    const m1 = useMkbwStore();
    await d1.connectGenericMock('g60', { latencyMs: 0 });
    await m1.takeOptInBackup();
    const t1 = d1.transport as GenericMockTransport;

    const origSetItem = Storage.prototype.setItem;
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) throw new DOMException('quota', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });
    const res = m1.enableWrites();
    expect(res.ok).toBe(false);
    expect(m1.writesActive).toBe(false);
    expect(t1.hasGenericGrant).toBe(false);
    expect(m1.enableError).toBe(tr('mkbw.storage.optInSaveFailed'));
    setSpy.mockRestore();

    // 2. Now enable cleanly, then make storage throw while saving a board stop -> stop holds across reconnect in SAME Pinia page!
    expect(m1.enableWrites().ok).toBe(true);
    const sync = useSyncStore();
    const mock1 = d1.transport as GenericMockTransport;
    const perf0 = await mock1.getPerformance({ row: 1, col: 0 });
    // Force mismatch on 04 02 by modifying mock reply via override
    mock1.setReplyOverride((req) => {
      if (req[0] === 0x04 && req[1] === 0x02) return Array.from(req); // accept without storing -> read-back mismatches!
      return undefined;
    });

    // Allow journalStart save (S2PB-4), then throw when saving the board stop!
    const stopSetSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX) && JSON.parse(v).stop !== null) {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      return origSetItem.call(this, k, v);
    });
    clearToasts();

    sync.enqueue({
      key: 'perf:0:0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel Esc',
      targets: [{ target: 'perf:1,0', before: perf0 }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...perf0, normalPress: 1.5, normalRelease: 1.5 }); },
      verify: async (t) => (await t.getPerformance({ row: 1, col: 0 })).normalPress === 1.5,
    });
    await expect(sync.flush()).rejects.toThrow();

    expect(m1.boardStop).not.toBeNull();
    expect(useToast().items.value[0]?.text).toContain(tr('mkbw.storage.stopSaveFailed'));

    // Reconnect in the SAME page (same Pinia app) while localStorage never received the stop!
    const replugged = mock1.replug();
    await d1.adoptFromFirmware(replugged, true);
    expect(m1.boardStop).not.toBeNull();
    expect(m1.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);
    expect(m1.writesActive).toBe(false);
    stopSetSpy.mockRestore();

    // 3. New page (fresh Pinia) with storage throwing on getItem -> E5 fails, opt-in never assumed (MW9-4)
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    pinias.freshPinia();
    const dNew = useDeviceStore();
    const mNew = useMkbwStore();
    await dNew.connectGenericMock('g60', { latencyMs: 0 });
    expect(mNew.globalChecks.find((c) => c.id === 'E5')!.ok).toBe(false);
    expect(mNew.storedOptIn).toBeNull();
    expect(mNew.writesActive).toBe(false);
    getSpy.mockRestore();
  });
});

function perfJobForElig(row: number, col: number, before: Performance, mm: number) {
  const next: Performance = { ...before, normalPress: mm, normalRelease: mm };
  return {
    key: `perf:0:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile: 0,
    kind: 'perf' as const,
    label: `Travel ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: async (t: Ae64Transport) => { await t.setPerformance({ row, col }, next); },
    verify: async (t: Ae64Transport) => perfRecordEqual(await t.getPerformance({ row, col }), next),
  };
}

describe('DESIGN v6.14 S2PB-1, D1, S2PB-3 & S2PB-5 (MW9-24..28, MW9-30..32)', () => {
  it('S2PB-1 P1 (kills MW9-24, MW9-25): features fail closed before facts read; g60 with key 1,1 rangeMax 6000 keeps Travel off after replug + new page (7 kinds granted, 0 frames on Travel edit)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { range: { key: '1,1', um: 6000 } } });
    const mock = device.transport as GenericMockTransport;

    // Before step 2 / facts read: EVERY feature is off with notRead; area & name helpers are false (kills MW9-24)
    expect(mkbw.factsReadDone).toBe(false);
    for (const k of ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep'] as const) {
      expect(mkbw.featureChecks[k].ok, `before read ${k}`).toBe(false);
      expect(mkbw.featureChecks[k].reason, `before read ${k}`).toBe(tr('mkbw.feat.notRead'));
      expect(mkbw.canWriteKind(k), `canWrite ${k}`).toBe(false);
    }
    expect(mkbw.canWriteLightArea(0)).toBe(false);
    expect(mkbw.canWriteLedArea(0)).toBe(false);
    expect(mkbw.canWriteProfileName(0)).toBe(false);
    expect(mkbw.enabledWriteKinds).toEqual([]);

    // Step 2 + Step 4: Travel & Advanced are off (6000 um > 5000 um); 7 other kinds granted
    await mkbw.takeOptInBackup();
    expect(mkbw.featureChecks.perf.ok).toBe(false);
    expect(mkbw.featureChecks.perf.reason).toBe(tr('mkbw.feat.perfRange'));
    expect(mkbw.featureChecks.advanced.ok).toBe(false);
    expect(mkbw.enableWrites().ok).toBe(true);
    expect(mkbw.enabledWriteKinds).toHaveLength(7);
    expect(mkbw.enabledWriteKinds).not.toContain('perf');
    expect(mkbw.enabledWriteKinds).not.toContain('advanced');

    const p10 = await mock.getPerformance({ row: 1, col: 0 });
    let f0 = mock.frameLog.length;
    sync.enqueue(perfJobForElig(1, 0, p10, 1.5));
    await expect(sync.flush()).rejects.toThrow(tr('mkbw.feat.perfRange'));
    expect(mock.frameLog.length).toBe(f0);

    // Replug + new Pinia page with stored opt-in (reviewer probe P1):
    const m2t = mock.replug({});
    pinias.freshPinia();
    const d2 = useDeviceStore();
    const k2 = useMkbwStore();
    const s2 = useSyncStore();
    await d2.adoptFromFirmware(m2t, true);

    // Immediately after connect (before async facts read ends): NOT granted yet (kills MW9-25)!
    expect(k2.writesActive).toBe(false);
    expect(m2t.hasGenericGrant).toBe(false);

    // After auto-resume facts read completes: Travel STILL off with its reason, 7 kinds granted!
    await k2.waitForFactsRead();
    expect(k2.factsReadDone).toBe(true);
    expect(k2.writesActive).toBe(true);
    expect(m2t.hasGenericGrant).toBe(true);
    expect(k2.featureChecks.perf.ok).toBe(false);
    expect(k2.featureChecks.perf.reason).toBe(tr('mkbw.feat.perfRange'));
    expect(k2.featureChecks.advanced.ok).toBe(false);
    expect(k2.enabledWriteKinds).toHaveLength(7);
    expect(k2.enabledWriteKinds).not.toContain('perf');
    expect(k2.enabledWriteKinds).not.toContain('advanced');

    // Even after Travel page reads key 1,0 (filling lock 2's fact for 1,0), Travel edit sends 0 frames!
    const q10 = await m2t.getPerformance({ row: 1, col: 0 });
    f0 = m2t.frameLog.length;
    s2.enqueue(perfJobForElig(1, 0, q10, 1.5));
    await expect(s2.flush()).rejects.toThrow(tr('mkbw.feat.perfRange'));
    expect(m2t.frameLog.length).toBe(f0);
  });

  const factCases: { label: string; mock: 'g60' | 'godd'; key: string; quirks: Record<string, unknown>; excluded: string[] }[] = [
    { label: 'g60 missing 02 0C 00', mock: 'g60', key: '00f00001:102030405060708090a0b0c0', quirks: { missing: '02 0C 00' }, excluded: ['perf', 'advanced'] },
    { label: 'g60 range 6000', mock: 'g60', key: '00f00001:102030405060708090a0b0c0', quirks: { range: { key: '1,1', um: 6000 } }, excluded: ['perf', 'advanced'] },
    { label: 'godd truncated lighting (profiles 4)', mock: 'godd', key: '00f00003:102030405060708090a0b0c0', quirks: { profiles: 4 }, excluded: ['lightBase', 'palette', 'ledPage'] },
    { label: 'g60 missing 02 0D 01', mock: 'g60', key: '00f00001:102030405060708090a0b0c0', quirks: { missing: '02 0D 01' }, excluded: ['rgbSleep'] },
    { label: 'g60 noEchoOn 02 0D 01', mock: 'g60', key: '00f00001:102030405060708090a0b0c0', quirks: { noEchoOn: '02 0D 01' }, excluded: ['rgbSleep'] },
    { label: 'g60 noEchoOn 02 03 03 00', mock: 'g60', key: '00f00001:102030405060708090a0b0c0', quirks: { noEchoOn: '02 03 03 00' }, excluded: ['profileName'] },
    { label: 'godd count-6 profiles', mock: 'godd', key: '00f00003:102030405060708090a0b0c0', quirks: {}, excluded: ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName'] },
  ];

  it.each(factCases)('S2PB-1: failing feature-wide fact ($label) on reconnect keeps excluded kinds out of grant', async (tc) => {
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${tc.key}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: appBuildVersion() },
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    }));
    const d = useDeviceStore();
    const m = useMkbwStore();
    await d.connectGenericMock(tc.mock, { latencyMs: 0, quirks: tc.quirks });
    await m.waitForFactsRead();
    expect(m.writesActive, tc.label).toBe(true);
    for (const ex of tc.excluded) {
      expect(m.enabledWriteKinds, `${tc.mock} ${ex}`).not.toContain(ex);
    }
  });

  it('S2PB-1: auto-resume read timeout sets factsReadError with retryFactsRead ("Đọc lại") and 0 write frames', async () => {
    const kbKey = '00f00001:102030405060708090a0b0c0';
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: appBuildVersion() },
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    }));
    const d = useDeviceStore();
    const m = useMkbwStore();
    const s = useSyncStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 0 ? null : undefined));

    vi.useFakeTimers();
    try {
      await advanceUntilSettled(d.adoptFromFirmware(mock, true).then(() => m.waitForFactsRead()));
    } finally {
      vi.useRealTimers();
    }

    expect(m.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(m.boardStop).toBeNull();
    expect(m.sessionStop).toBeNull();
    expect(m.factsReadError).toContain('Không đọc được dữ liệu của bàn phím nên chưa ghi được:');
    expect(mock.frameLog.some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);

    // Clearing override and clicking "Đọc lại" (retryFactsRead) succeeds and turns writes on!
    mock.setReplyOverride(undefined);
    expect(await m.retryFactsRead()).toBe(true);
    expect(m.factsReadError).toBeNull();
    expect(m.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
    const p10 = await mock.getPerformance({ row: 1, col: 0 });
    s.enqueue(perfJobForElig(1, 0, p10, 1.5));
    await s.flush();
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBe(1.5);
  });

  it('S2PB-1 (kills MW9-26): beforeBatch NEVER calls grantGenericWrites when transport has no grant', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
    const p10 = await mock.getPerformance({ row: 1, col: 0 });

    // Revoke Lock 1 grant directly behind the store's back while stored opt-in exists
    mock.endGenericWrites();
    const grantSpy = vi.spyOn(mock, 'grantGenericWrites');
    const f0 = mock.frameLog.length;

    sync.enqueue(perfJobForElig(1, 0, p10, 1.5));
    await expect(sync.flush()).rejects.toThrow(tr('mkbw.refusal.blocked'));
    expect(grantSpy).not.toHaveBeenCalled();
    expect(mock.frameLog.length).toBe(f0);
    expect(mock.hasGenericGrant).toBe(false);
  });

  it('D1 (kills MW9-27): profile change drops profile-tagged kinds immediately (notRead) and case-3 facts read reflects new profile (key 1,1 rangeMax 6000 on profile 1 keeps Travel off)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);
    expect(mkbw.featureChecks.perf.ok).toBe(true);
    expect(mkbw.enabledWriteKinds).toHaveLength(9);

    // Switch hardware to profile 1 where key 1,1 reports rangeMax = 6000 um
    mock.setHardwareProfile(1);
    const origReply = mock.getPerformance.bind(mock);
    let inProfile1 = true;
    mock.setReplyOverride((req) => {
      if (inProfile1 && req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 1) {
        // 27-byte 04 01 reply with axisRangeMax = 6000 (0x1770 LE at bytes 23..24)
        const out = new Array(64).fill(0);
        out[0] = 0x04; out[1] = 0x01; out[2] = 1; out[3] = 1;
        out[4] = 0; // mode
        out[5] = 0xd0; out[6] = 0x07; // normalPress 2000 um
        out[7] = 0xd0; out[8] = 0x07; // normalRelease 2000 um
        out[19] = 1; // axis
        out[23] = 0x70; out[24] = 0x17; // axisRangeMax = 6000 um
        return out;
      }
      return undefined;
    });

    // Update activeProfile -> synchronously drops profile-tagged facts & kinds BEFORE case-3 read ends!
    device.activeProfile = 1;
    expect(mkbw.profileFactsReady).toBe(false);
    expect(mkbw.featureChecks.perf.ok).toBe(false);
    expect(mkbw.featureChecks.perf.reason).toBe(tr('mkbw.feat.notRead'));
    expect(mkbw.canWriteKind('perf')).toBe(false);
    expect(mkbw.canWriteLightArea(0)).toBe(false);
    expect(mkbw.featureChecks.rgbSleep.ok).toBe(true); // global fact stays!

    // After case-3 facts read finishes on profile 1: Travel & Advanced are off with perfRange; 7 kinds granted!
    await mkbw.waitForFactsRead();
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mkbw.featureChecks.perf.ok).toBe(false);
    expect(mkbw.featureChecks.perf.reason).toBe(tr('mkbw.feat.perfRange'));
    expect(mkbw.featureChecks.advanced.ok).toBe(false);
    expect(mkbw.enabledWriteKinds).toHaveLength(7);

    const p10 = await origReply({ row: 1, col: 0 });
    const f0 = mock.frameLog.length;
    sync.enqueue({ ...perfJobForElig(1, 0, p10, 1.5), profile: 1 });
    await expect(sync.flush()).rejects.toThrow(tr('mkbw.feat.perfRange'));
    expect(mock.frameLog.length).toBe(f0);
    inProfile1 = false;
  });

  describe('S2PB-3 / T5 (kills MW9-28): all 8 §14.13 refusal reasons in exact order (vi & en), never error.boardNotAllowed on generic', () => {
    const assertToastNotBoardNotAllowed = (expected: string, label: string) => {
      const items = useToast().items.value;
      expect(items.length, label).toBeGreaterThan(0);
      const text = items[items.length - 1].text;
      expect(text, label).toContain(expected);
      expect(text, label).not.toContain(tr('error.boardNotAllowed'));
    };

    it('item 1: E check fails (E2 unsupported protocol)', async () => {
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { protocol: '1.4.0.0' } });
      const p0 = await (d.transport as GenericMockTransport).getPerformance({ row: 1, col: 0 });
      clearToasts();
      s.enqueue(perfJobForElig(1, 0, p0, 1.5));
      await expect(s.flush()).rejects.toThrow();
      const exp = tr('mkbw.e2.unsupported', { name: 'Mock 60', version: '1.4.0.0' });
      expect(m.refusalReason('perf')).toBe(exp);
      assertToastNotBoardNotAllowed(exp, 'item 1 E2');
    });

    it('item 2: Session stop (vi & en)', async () => {
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0 });
      const mock = d.transport as GenericMockTransport;
      await m.takeOptInBackup();
      expect(m.enableWrites().ok).toBe(true);
      const p0 = await mock.getPerformance({ row: 1, col: 0 });
      const p1 = await mock.getPerformance({ row: 1, col: 1 });
      // Trigger refusal session stop (2-frame job refused on 2nd frame)
      s.enqueue({
        key: 'perf:0:pair', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Pair',
        targets: [{ target: 'perf:1,0', before: p0 }, { target: 'perf:1,1', before: p1 }],
        write: async (t) => {
          await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: 1.5, normalRelease: 1.5 });
          await t.setPerformance({ row: 1, col: 1 }, { ...p1, normalPress: 0.05, normalRelease: 0.05 });
        },
        verify: async () => true,
      });
      await expect(s.flush()).rejects.toThrow();
      expect(m.sessionStop?.kind).toBe('refused');

      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        clearToasts();
        s.enqueue(perfJobForElig(1, 0, p0, 1.4));
        await expect(s.flush()).rejects.toThrow();
        const exp = loc === 'vi' ? 'Đã dừng ghi cho lần kết nối này.' : 'Writes are stopped for this connection.';
        expect(m.refusalReason('perf')).toBe(exp);
        assertToastNotBoardNotAllowed(exp, `item 2 ${loc}`);
      }
      setLocale('vi');
    });

    it('item 3: Writes off (no opt-in, vi & en)', async () => {
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0 });
      const p0 = await (d.transport as GenericMockTransport).getPerformance({ row: 1, col: 0 });
      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        clearToasts();
        s.enqueue(perfJobForElig(1, 0, p0, 1.5));
        await expect(s.flush()).rejects.toThrow();
        const exp = loc === 'vi' ? 'Ghi đang tắt cho bàn phím này.' : 'Writes are off for this keyboard.';
        expect(m.refusalReason('perf')).toBe(exp);
        assertToastNotBoardNotAllowed(exp, `item 3 ${loc}`);
      }
      setLocale('vi');
    });

    it('item 4: Page map holds unsaved changes (§14.4.3, T5, vi & en)', async () => {
      const serialHex = '00'.repeat(12);
      const kbKey = '00f00001:noserial';
      const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
      localStorage.setItem(storageKey, JSON.stringify({
        v: 1, rulesVersion: 0, optIn: null, stop: null, journal: [],
        baselines: {}, timeouts: {}, noserialUnchecked: { 'c-seed': 1 }, noserialOpen: {},
      }));
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serialHex } });
      const mock = d.transport as GenericMockTransport;
      await m.takeOptInBackup();
      expect(m.enableWrites().ok).toBe(true);
      const origSetItem = Storage.prototype.setItem;
      const failSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) throw new DOMException('quota', 'QuotaExceededError');
        return origSetItem.call(this, k, v);
      });
      try {
        m.dismissNoserialNotice(m.noserialUncheckedShown); // dirty map, no stop, grant still held
        mock.setHardwareProfile(1);
        d.activeProfile = 1; // syncGrant fails save -> grant ended, writesEnabled stays true!
        await m.waitForFactsRead();
        const rgbBefore = await mock.getRgbSleep();
        for (const loc of ['vi', 'en'] as const) {
          setLocale(loc);
          clearToasts();
          s.enqueue({
            key: 'settings:rgbSleep', kind: 'rgbSleep', atOnce: true, label: 'RGB sleep',
            targets: [{ target: 'rgbSleep', before: rgbBefore }],
            write: async (t) => { await t.setRgbSleep(15); },
            verify: async (t) => (await t.getRgbSleep()) === 15,
          });
          await expect(s.flush()).rejects.toThrow();
          const exp = loc === 'vi'
            ? 'Không lưu được trạng thái ghi của bàn phím vào trình duyệt; hãy giữ trang này mở cho tới khi khôi phục xong.'
            : 'The keyboard\'s write state could not be saved in the browser; keep this page open until you have recovered.';
          expect(m.refusalReason('rgbSleep')).toBe(exp);
          expect(m.refusalReason('perf')).toBe(exp);
          assertToastNotBoardNotAllowed(exp, `item 4 ${loc}`);
        }
      } finally {
        failSave.mockRestore();
        setLocale('vi');
      }
    });

    it('item 5: Journal blocks (with stored opt-in, vi & en)', async () => {
      const kbKey = '00f00001:102030405060708090a0b0c0';
      localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
        v: 1, rulesVersion: MKBW_RULES_VERSION,
        optIn: { at: '2026-11-28T00:00:00.000Z', build: appBuildVersion() },
        stop: null,
        journal: [{
          id: 'c-seed:1', profile: 0, kind: 'perf', applied: 'onCommit', state: 'stray',
          targets: [{ target: 'perf:1,0', before: {} }, { target: 'perf:1,1', before: {} }],
        }],
        baselines: {}, timeouts: {}, noserialUnchecked: {}, noserialOpen: {},
      }));
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0 });
      const p0 = await (d.transport as GenericMockTransport).getPerformance({ row: 1, col: 0 });
      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        clearToasts();
        s.enqueue(perfJobForElig(1, 0, p0, 1.5));
        await expect(s.flush()).rejects.toThrow();
        const exp = loc === 'vi' ? '2 giá trị có thể khác bản sao lưu.' : '2 values may differ from the backup.';
        expect(m.refusalReason('perf')).toBe(exp);
        assertToastNotBoardNotAllowed(exp, `item 5 ${loc}`);
      }
      setLocale('vi');
    });

    it('item 6: Facts read has not ended (stored opt-in, vi & en)', async () => {
      const kbKey = '00f00001:102030405060708090a0b0c0';
      localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
        v: 1, rulesVersion: MKBW_RULES_VERSION,
        optIn: { at: '2026-11-28T00:00:00.000Z', build: appBuildVersion() },
        stop: null, journal: [], baselines: {}, timeouts: {}, noserialUnchecked: {}, noserialOpen: {},
      }));
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      mock.setReplyOverride((req) => (req[0] === 0x04 && req[1] === 0x01 && req[2] === 1 && req[3] === 1 ? null : undefined));
      vi.useFakeTimers();
      try {
        await advanceUntilSettled(d.adoptFromFirmware(mock, true).then(() => m.waitForFactsRead()));
      } finally {
        vi.useRealTimers();
      }
      mock.setReplyOverride(undefined);
      const p0 = await mock.getPerformance({ row: 1, col: 0 });
      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        clearToasts();
        s.enqueue(perfJobForElig(1, 0, p0, 1.5));
        await expect(s.flush()).rejects.toThrow();
        const exp = loc === 'vi'
          ? 'Dữ liệu của tính năng này chưa được đọc trong lần kết nối này.'
          : 'This feature\'s data has not been read on this connection yet.';
        expect(m.refusalReason('perf')).toBe(exp);
        assertToastNotBoardNotAllowed(exp, `item 6 ${loc}`);
      }
      setLocale('vi');
    });

    it('item 7: Kind feature is off (perf off due to rangeMax 6000)', async () => {
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { range: { key: '1,1', um: 6000 } } });
      await m.takeOptInBackup();
      expect(m.enableWrites().ok).toBe(true);
      const p0 = await (d.transport as GenericMockTransport).getPerformance({ row: 1, col: 0 });
      clearToasts();
      s.enqueue(perfJobForElig(1, 0, p0, 1.5));
      await expect(s.flush()).rejects.toThrow();
      const exp = tr('mkbw.feat.perfRange');
      expect(m.refusalReason('perf')).toBe(exp);
      assertToastNotBoardNotAllowed(exp, 'item 7 feature off');
    });

    it('item 8: Store and Lock 1 disagree (Lock 1 narrowed -> item 8 text, NEVER error.boardNotAllowed, vi & en)', async () => {
      fakeProfilePollInterval();
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0 });
      const mock = d.transport as GenericMockTransport;
      await m.takeOptInBackup();
      expect(m.enableWrites().ok).toBe(true);
      const p0 = await mock.getPerformance({ row: 1, col: 0 });
      mock.grantGenericWrites(['keymap']); // perf missing from Lock 1 while store thinks perf is on!
      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        clearToasts();
        s.enqueue(perfJobForElig(1, 0, p0, 1.5));
        await expect(s.flush()).rejects.toThrow();
        const exp = loc === 'vi'
          ? 'Ứng dụng đã chặn lần ghi này để giữ an toàn cho bàn phím.'
          : 'The app blocked this write to keep the keyboard safe.';
        expect(m.refusalReason('perf')).toBe(exp);
        assertToastNotBoardNotAllowed(exp, `item 8 ${loc}`);
      }
      setLocale('vi');
    });
  });

  const p5Key = `${MKBW_RECORD_PREFIX}00f00001:102030405060708090a0b0c0`;
  const p5SampleStop = {
    at: '2026-11-28T00:00:00.000Z', build: '9.9.9', kind: 'board', reason: 'mismatch',
    job: { kind: 'perf', targets: [] },
    frames: { t: 1, kind: 'perf', target: 'perf:1,0', written: [], readBack: [], result: 'mismatch' },
  };
  const p5Cases: { label: string; raw: string; newer: boolean }[] = [
    { label: 'v:2 with board stop', raw: JSON.stringify({ v: 2, stop: p5SampleStop, journal: [], extra: { newField: 1 } }), newer: true },
    { label: 'truncated JSON with secret name', raw: `${JSON.stringify({ v: 1, stop: p5SampleStop, journal: [], secret: 'TopSecretNameXYZ' }).slice(0, 50)}`, newer: false },
    { label: 'v:1 missing noserialOpen', raw: JSON.stringify({ v: 1, rulesVersion: MKBW_RULES_VERSION, optIn: null, stop: null, journal: [], baselines: {}, timeouts: {}, noserialUnchecked: {} }), newer: false },
    { label: 'v:1 unknown field', raw: JSON.stringify({ v: 1, rulesVersion: MKBW_RULES_VERSION, optIn: null, stop: null, journal: [], baselines: {}, timeouts: {}, noserialUnchecked: {}, noserialOpen: {}, rogue: 1 }), newer: false },
    { label: 'v:1 journal entry without targets', raw: JSON.stringify({ v: 1, rulesVersion: MKBW_RULES_VERSION, optIn: null, stop: null, journal: [{ id: 'c-seed:1', profile: 0, kind: 'perf', applied: 'onCommit', state: 'stray' }], baselines: {}, timeouts: {}, noserialUnchecked: {}, noserialOpen: {} }), newer: false },
  ];

  it.each(p5Cases)('S2PB-5 P5 ($label) (kills MW9-30, MW9-31): fails E7 and stays byte-equal across connect/step2/edit/reconnect', async (tc) => {
    localStorage.setItem(p5Key, tc.raw);
    const d = useDeviceStore();
    const s = useSyncStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0 });
    const mock = d.transport as GenericMockTransport;

    // E7 fails with exact text (vi & en)
    setLocale('vi');
    const e7Vi = m.globalChecks.find((c) => c.id === 'E7')!;
    expect(e7Vi.ok, tc.label).toBe(false);
    expect(e7Vi.reason, tc.label).toBe(tc.newer ? tr('mkbw.e7.newerVersion') : tr('mkbw.e7.unreadable'));
    setLocale('en');
    const e7En = m.globalChecks.find((c) => c.id === 'E7')!;
    expect(e7En.reason, tc.label).toBe(tc.newer ? tr('mkbw.e7.newerVersion') : tr('mkbw.e7.unreadable'));
    setLocale('vi');

    // Discard is NEVER offered for newer v, ONLY for corrupt
    expect(m.canDiscardUnreadableRecord, tc.label).toBe(!tc.newer);
    if (tc.newer) expect(m.requestDiscardUnreadableRecord(), tc.label).toBe(false);

    // Report holds { bytes, why } ONLY — NEVER raw text / secret profile name
    const report = m.buildWriteReport();
    expect(report.payload.storedRecord?.bytes, tc.label).toBe(new TextEncoder().encode(tc.raw).length);
    expect(report.payload.storedRecord?.why, tc.label).toBeTruthy();
    expect(report.json, tc.label).not.toContain('TopSecretNameXYZ');

    // Stored text stays byte-equal through connect, step 2, enableWrites, an edit, and a reconnect (kills MW9-31)!
    expect(localStorage.getItem(p5Key), `${tc.label} connect`).toBe(tc.raw);
    await m.takeOptInBackup().catch(() => undefined);
    expect(localStorage.getItem(p5Key), `${tc.label} step2`).toBe(tc.raw);
    expect(m.enableWrites().ok, tc.label).toBe(false);
    expect(localStorage.getItem(p5Key), `${tc.label} enable`).toBe(tc.raw);

    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const f0 = mock.frameLog.length;
    s.enqueue(perfJobForElig(1, 0, p0, 1.5));
    await expect(s.flush()).rejects.toThrow();
    expect(mock.frameLog.length, `${tc.label} edit 0 frames`).toBe(f0);
    expect(localStorage.getItem(p5Key), `${tc.label} edit`).toBe(tc.raw);

    const mRe = mock.replug({});
    pinias.freshPinia();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mRe, true);
    expect(m2.globalChecks.find((c) => c.id === 'E7')!.ok, `${tc.label} reconnect`).toBe(false);
    expect(localStorage.getItem(p5Key), `${tc.label} reconnect`).toBe(tc.raw);
  });

  it('S2PB-5 P5 discard (kills MW9-32, MW9-37): removes corrupt record ONLY after matching WebHID disconnect + next connection', async () => {
    const hidListeners = new Map<string, Set<(ev: Event) => void>>();
    const fakeHid = {
      addEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
        let s = hidListeners.get(type);
        if (!s) hidListeners.set(type, (s = new Set()));
        s.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
        hidListeners.get(type)?.delete(fn);
      }),
      getDevices: vi.fn(async () => []),
      requestDevice: vi.fn(async () => []),
    };
    Object.defineProperty(navigator, 'hid', { value: fakeHid, configurable: true, writable: true });
    const emitHidDisconnect = (vendorId: number, productId: number) => {
      const ev = { type: 'disconnect', device: { vendorId, productId } } as unknown as Event;
      for (const fn of [...(hidListeners.get('disconnect') ?? [])]) fn(ev);
    };

    const corruptRaw = '{"v":1,"stop":';
    localStorage.setItem(p5Key, corruptRaw);
    const d = useDeviceStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0 });
    const mock = d.transport as GenericMockTransport;

    expect(m.canDiscardUnreadableRecord).toBe(true);
    expect(m.requestDiscardUnreadableRecord()).toBe(true);
    expect(m.pendingDiscardUnreadable).toBe(true);
    // STILL byte-equal in localStorage BEFORE unplug/replug (kills MW9-32)!
    expect(localStorage.getItem(p5Key)).toBe(corruptRaw);
    expect(m.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);

    // Software reconnect WITHOUT WebHID disconnect event -> record MUST stay byte-equal (kills MW9-37)!
    const soft = mock.reconnect({});
    await d.adoptFromFirmware(soft, true);
    expect(localStorage.getItem(p5Key)).toBe(corruptRaw);
    expect(m.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);
    expect(m.pendingDiscardUnreadable).toBe(true);

    // WebHID disconnect for a DIFFERENT device -> record MUST stay byte-equal!
    emitHidDisconnect(0xdead, 0xbeef);
    const soft2 = soft.reconnect({});
    await d.adoptFromFirmware(soft2, true);
    expect(localStorage.getItem(p5Key)).toBe(corruptRaw);
    expect(m.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);

    // Matching WebHID disconnect event for g60 + mock.replug() in the SAME page -> record removed, E7 passes, steps 1–4 work!
    emitHidDisconnect(soft2.identity.vendorId, soft2.identity.productId);
    const replugged = soft2.replug({});
    await d.adoptFromFirmware(replugged, true);
    expect(localStorage.getItem(p5Key)).toBeNull();
    expect(m.unreadableRecord).toBeNull();
    expect(m.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(true);
    await m.takeOptInBackup();
    expect(m.enableWrites().ok).toBe(true);
    expect(m.writesActive).toBe(true);
  });
});

describe('DESIGN v6.15 V14-2 … V14-5 (MW9-37, MW9-38)', () => {
  it('V14-2 (kills MW9-37): discard of corrupt record ignores software reconnect and non-matching disconnect, and removes ONLY on matching WebHID disconnect + next connection when still byte-equal', async () => {
    const KEY = `${MKBW_RECORD_PREFIX}00f00001:102030405060708090a0b0c0`;
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const fakeHid = {
      addEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
        let s = listeners.get(type);
        if (!s) listeners.set(type, (s = new Set()));
        s.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn);
      }),
      getDevices: vi.fn(async () => []),
      requestDevice: vi.fn(async () => []),
    };
    Object.defineProperty(navigator, 'hid', { value: fakeHid, configurable: true, writable: true });
    const emitDisconnect = (vendorId: number, productId: number) => {
      const ev = { type: 'disconnect', device: { vendorId, productId } } as unknown as Event;
      for (const fn of [...(listeners.get('disconnect') ?? [])]) fn(ev);
    };

    const corruptRaw = '{"v":1,"broken":';
    localStorage.setItem(KEY, corruptRaw);
    const d = useDeviceStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0 });
    const mock = d.transport as GenericMockTransport;

    // A disconnect event BEFORE confirm does NOT count
    emitDisconnect(mock.identity.vendorId, mock.identity.productId);
    expect(m.requestDiscardUnreadableRecord()).toBe(true);

    // 1. Software reconnect without disconnect after confirm -> stays intact (kills MW9-37)
    const m2 = mock.reconnect({});
    await d.adoptFromFirmware(m2, true);
    expect(localStorage.getItem(KEY)).toBe(corruptRaw);
    expect(m.unreadableRecord).not.toBeNull();
    expect(m.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);

    // 2. If record changed in storage before the unplug+reconnect, byte-equal guard refuses removal
    const changedRaw = '{"v":1,"different":';
    localStorage.setItem(KEY, changedRaw);
    emitDisconnect(m2.identity.vendorId, m2.identity.productId);
    const m3 = m2.replug({});
    await d.adoptFromFirmware(m3, true);
    expect(localStorage.getItem(KEY)).toBe(changedRaw);
    expect(m.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(false);

    // 3. Re-confirm on the changed raw -> matching WebHID disconnect + replug removes it!
    expect(m.requestDiscardUnreadableRecord()).toBe(true);
    emitDisconnect(m3.identity.vendorId, m3.identity.productId);
    const m4 = m3.replug({});
    await d.adoptFromFirmware(m4, true);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(m.unreadableRecord).toBeNull();
    expect(m.globalChecks.find((c) => c.id === 'E7')!.ok).toBe(true);
  });

  it('V14-3 (kills MW9-38): single grant function requires writesEnabled; after "Tắt ghi", a clearing replug check AND a profile change NEVER issue a grant', async () => {
    const d = useDeviceStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0 });
    const mock = d.transport as GenericMockTransport;
    await m.takeOptInBackup();
    expect(m.enableWrites().ok).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);

    // Seed a profile-1 entry whose before matches profile 1's current perf value so replug check will clear it
    const kbKey = m.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    mock.setHardwareProfile(1);
    const p1Before = await mock.getPerformance({ row: 1, col: 0 });
    mock.setHardwareProfile(0);
    const stored = JSON.parse(localStorage.getItem(storageKey)!);
    stored.journal = [{
      id: 'c-other:1',
      profile: 1,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,0', before: p1Before }],
      state: 'stray',
    }];
    localStorage.setItem(storageKey, JSON.stringify(stored));

    // "Tắt ghi": clears writesEnabled, revokes grant, clears optIn
    await m.disableWrites();
    expect(m.writesEnabled).toBe(false);
    expect(m.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);

    // Switch to profile 1 -> automatic replug check clears the entry -> MUST NOT grant!
    mock.setHardwareProfile(1);
    d.activeProfile = 1;
    await m.waitForFactsRead();
    expect(mock.hasGenericGrant).toBe(false);
    expect(m.writesEnabled).toBe(false);

    const rc = m.lastReplugCheck!;
    expect(rc.checkedCount).toBe(1);
    expect(rc.stillDifferentCount).toBe(0);
    expect(m.journal).toHaveLength(0);
    expect(m.hasBlockingJournal).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(m.writesEnabled).toBe(false);
    expect(m.writesActive).toBe(false);

    // Profile change back to profile 0 (where profileFacts already matched 0!) -> MUST NOT grant (kills MW9-38)!
    mock.setHardwareProfile(0);
    d.activeProfile = 0;
    await m.waitForFactsRead();
    expect(mock.hasGenericGrant).toBe(false);
    expect(m.writesEnabled).toBe(false);
    expect(m.writesActive).toBe(false);

    // Also direct profile change right after "Tắt ghi" with empty journal -> MUST NOT grant
    pinias.freshPinia();
    localStorage.clear();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0 });
    const mock2 = d2.transport as GenericMockTransport;
    await m2.takeOptInBackup();
    expect(m2.enableWrites().ok).toBe(true);
    await m2.disableWrites();
    expect(mock2.hasGenericGrant).toBe(false);
    mock2.setHardwareProfile(1);
    d2.activeProfile = 1;
    await m2.waitForFactsRead();
    expect(mock2.hasGenericGrant).toBe(false);
    expect(m2.writesEnabled).toBe(false);
    expect(m2.writesActive).toBe(false);
  });

  it('V14-4 (kills V14-4-e7): a session stop is NOT E7 — all E1–E7 rows pass during both timeout and refusal session stops, and refusals give §14.13 item 2 text', async () => {
    // 1. Refusal session stop
    const d = useDeviceStore();
    const s = useSyncStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0 });
    const mock = d.transport as GenericMockTransport;
    await m.takeOptInBackup();
    expect(m.enableWrites().ok).toBe(true);
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const p1 = await mock.getPerformance({ row: 1, col: 1 });

    s.enqueue({
      key: 'perf:0:pair', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Pair',
      targets: [{ target: 'perf:1,0', before: p0 }, { target: 'perf:1,1', before: p1 }],
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: 1.5, normalRelease: 1.5 });
        await t.setPerformance({ row: 1, col: 1 }, { ...p1, normalPress: 0.05, normalRelease: 0.05 });
      },
      verify: async () => true,
    });
    await expect(s.flush()).rejects.toThrow();
    expect(m.sessionStop?.kind).toBe('refused');
    expect(m.boardStop).toBeNull();

    // Every single E1–E7 check MUST pass (session stop shows in NO E row)!
    expect(m.allGlobalChecksPass).toBe(true);
    for (const c of m.globalChecks) {
      expect(c.ok, `refused stop ${c.id}`).toBe(true);
      expect(c.reason, `refused stop ${c.id}`).toBeNull();
    }
    expect(m.writesActive).toBe(false);
    expect(m.enableWrites().ok).toBe(false);

    // Refusal gives §14.13 item 2 text (vi & en)
    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      clearToasts();
      const exp = loc === 'vi' ? 'Đã dừng ghi cho lần kết nối này.' : 'Writes are stopped for this connection.';
      expect(m.refusalReason('perf')).toBe(exp);
      s.enqueue(perfJobForElig(1, 0, p0, 1.4));
      await expect(s.flush()).rejects.toThrow(exp);
      expect(useToast().items.value.at(-1)?.text).toContain(exp);
    }
    setLocale('vi');

    // 2. Timeout session stop -> E1–E7 also all pass
    pinias.freshPinia();
    localStorage.clear();
    const d2 = useDeviceStore();
    const s2 = useSyncStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01' } });
    const mock2 = d2.transport as GenericMockTransport;
    await m2.takeOptInBackup();
    expect(m2.enableWrites().ok).toBe(true);
    const q0 = await mock2.getPerformance({ row: 1, col: 0 });
    vi.useFakeTimers();
    try {
      s2.enqueue(perfJobForElig(1, 0, q0, 1.5));
      await advanceUntilSettled(s2.flush().catch((e) => e));
    } finally {
      vi.useRealTimers();
    }
    expect(m2.sessionStop?.kind).toBe('timeout');
    expect(m2.allGlobalChecksPass).toBe(true);
    expect(m2.globalChecks.find((c) => c.id === 'E7')).toEqual({ id: 'E7', ok: true, reason: null });
    expect(m2.refusalReason('perf')).toBe('Đã dừng ghi cho lần kết nối này.');
  });

  it('V14-5 (kills V14-5-rgbSleep, V14-5-profileSelect): before the facts read ends, EVERY feature row (rgbSleep and profileSelect included) shows notRead; on case-3 profile change, only profile-tagged rows return to notRead while rgbSleep stays on', async () => {
    const ALL = ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep'] as const;
    const PROFILE_TAGGED = ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName'] as const;

    const d = useDeviceStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0 });
    const mock = d.transport as GenericMockTransport;

    // Even after manually reading RGB sleep and active profile on the transport, the facts read has NOT run yet!
    expect(await mock.getRgbSleep()).toBeGreaterThanOrEqual(0);
    expect(await mock.getActiveProfile()).toBe(0);
    m.refresh();

    expect(m.factsReadDone).toBe(false);
    expect(m.enabledWriteKinds).toEqual([]);
    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      const expectedNotRead = loc === 'vi'
        ? 'Dữ liệu của tính năng này chưa được đọc trong lần kết nối này.'
        : 'This feature\'s data has not been read on this connection yet.';
      for (const k of ALL) {
        expect(m.featureChecks[k].ok, `${loc} before read ${k}`).toBe(false);
        expect(m.featureChecks[k].reason, `${loc} before read ${k}`).toBe(expectedNotRead);
      }
    }
    setLocale('vi');

    // After backup / facts read + enableWrites: all 9 pass
    await m.takeOptInBackup();
    expect(m.enableWrites().ok).toBe(true);
    for (const k of ALL) {
      expect(m.featureChecks[k].ok, `after read ${k}`).toBe(true);
      expect(m.featureChecks[k].reason, `after read ${k}`).toBeNull();
    }

    // Case 3 profile change (synchronously before case-3 read completes): all 8 profile-tagged rows return to notRead, rgbSleep stays ok!
    mock.setHardwareProfile(1);
    d.activeProfile = 1;
    for (const k of PROFILE_TAGGED) {
      expect(m.featureChecks[k].ok, `case 3 ${k}`).toBe(false);
      expect(m.featureChecks[k].reason, `case 3 ${k}`).toBe(tr('mkbw.feat.notRead'));
    }
    expect(m.featureChecks.rgbSleep.ok).toBe(true);
    expect(m.featureChecks.rgbSleep.reason).toBeNull();

    await m.waitForFactsRead();
    for (const k of ALL) {
      expect(m.featureChecks[k].ok, `after case 3 ${k}`).toBe(true);
    }
  });
});

describe('DESIGN v6.16 S2F-1: WR10 no-echo at init, poll, and t.addressFailures (MW6-24, MW6-25, MW6-26)', () => {
  const PROFILE_TAGGED = ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName'] as const;

  it('S2F-1 (kills MW6-24, MW6-25, MW6-26): 02 03 01 no-echo on FIRST read connects read-only ("không rõ", names read, no poll in 3 periods, miss run 0 with 2 timeouts right after), and stays WR10-off even after an echoing facts read', async () => {
    // 1. Direct noEchoOn: '02 03 01' quirk at connect (every 02 03 01 reply lacks echo)
    {
      const d = useDeviceStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 03 01' } });
      const mock = d.transport as GenericMockTransport;
      expect(d.status).toBe('connected'); // kills MW6-24
      expect(d.unknown.profiles).toBe(true);
      expect(d.activeProfileName).toBe(tr('mkb.common.unknown'));
      expect(d.profileNames).toHaveLength(4);
      expect(d.profileNames[0]).toBe('Profile 1');
      expect(mock.addressFailures.has('02 03 01')).toBe(true);
      expect(mock.hasAddressFailure([0x02, 0x03, 0x01])).toBe(true);
      await m.probeFeatures();
      const notice = tr('mkbw.feat.noEcho', { cmd: '02 03 01' });
      for (const k of PROFILE_TAGGED) {
        expect(m.featureChecks[k].ok, k).toBe(false);
        expect(m.featureChecks[k].reason, k).toBe(notice);
      }
      expect(m.featureChecks.rgbSleep.ok).toBe(true);
    }

    // 2. First-read-only no-echo on 02 03 01 followed immediately by 2 timeouts (02 03 03 0 and 02 03 03 1):
    //    miss run MUST stay 0 after 02 03 01 so 2 timeouts right after do NOT close (kills MW6-26);
    //    no poll frame fires across 3 poll periods; AND a later echoing facts read keeps WR10 notice (kills MW6-25)!
    pinias.freshPinia();
    localStorage.clear();
    const d = useDeviceStore();
    const m = useMkbwStore();
    let activeReads = 0;
    let p0Timeouts = 0;
    let p1Timeouts = 0;
    const mock = createGenericMock('g60', { latencyMs: 0 });
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01) {
        activeReads++;
        if (activeReads === 1) return [0x02, 0x03, 0xfe, 0]; // 1st read (init) has no echo; later reads echo!
      }
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 0 && p0Timeouts === 0) {
        p0Timeouts++;
        return null; // timeout #1 right after no-echo
      }
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 1 && p1Timeouts === 0) {
        p1Timeouts++;
        return null; // timeout #2 right after no-echo (total 2 < 3 -> must stay connected!)
      }
      return undefined;
    });

    vi.useFakeTimers();
    try {
      await advanceUntilSettled(d.adoptFromFirmware(mock, true));

      expect(d.status).toBe('connected'); // kills MW6-24 & MW6-26!
      expect(d.unknown.profiles).toBe(true);
      expect(d.activeProfileName).toBe(tr('mkb.common.unknown'));
      expect(d.profileNames).toEqual(['Profile 1', 'Profile 2', 'Profile 3', 'Profile 4']);
      expect(mock.addressFailures.has('02 03 01')).toBe(true);

      // No poll frame in 3 full poll periods (poll must NOT have started)
      const framesAfterInit = mock.frameLog.length;
      await vi.advanceTimersByTimeAsync(PROFILE_POLL_MS * 3 + 200);
      const pollFrames = mock.frameLog.slice(framesAfterInit).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x01);
      expect(pollFrames).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }

    // Facts read runs now: 02 03 01 ECHOES (activeReads becomes >= 2), yet profile-tagged rows MUST stay WR10-off (kills MW6-25)!
    await m.probeFeatures();
    expect(activeReads).toBeGreaterThanOrEqual(2);
    const notice = tr('mkbw.feat.noEcho', { cmd: '02 03 01' });
    for (const k of PROFILE_TAGGED) {
      expect(m.featureChecks[k].ok, `after echoing facts read ${k}`).toBe(false);
      expect(m.featureChecks[k].reason, `after echoing facts read ${k}`).toBe(notice);
    }
    expect(m.featureChecks.rgbSleep.ok).toBe(true);
  });

  it('S2F-1 (kills MW6-24, MW6-25): 02 03 03 1 no-echo on FIRST read connects with "Profile 2", keeps profile 0 writable, keeps profile 1 WR10-off even after an echoing facts read, and never leaks profile 1 no-echo to profile 0', async () => {
    // 1. noEchoOn: '02 03 03 01' on FIRST read (and echoing on subsequent reads!)
    let name1Reads = 0;
    const d = useDeviceStore();
    const m = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 1) {
        name1Reads++;
        if (name1Reads === 1) return [0x02, 0x03, 0xfe, 1]; // init read fails echo; later read echoes
      }
      return undefined;
    });
    await d.adoptFromFirmware(mock, true);

    expect(d.status).toBe('connected'); // kills MW6-24
    expect(d.unknown.profiles).toBe(false);
    expect(d.profileNames[1]).toBe('Profile 2');
    expect(mock.addressFailures.has('02 03 03 01')).toBe(true);
    expect(mock.hasAddressFailure([0x02, 0x03, 0x03, 0])).toBe(false);

    // Profile 0: name stays writable!
    await m.takeOptInBackup();
    expect(m.enableWrites().ok).toBe(true);
    expect(m.featureChecks.profileName.ok).toBe(true);
    expect(m.canWriteProfileName(0)).toBe(true);

    // Switch to profile 1 -> case-3 facts read calls 02 03 03 1 which ECHOES, yet profile 1's row MUST stay WR10-off (kills MW6-25)!
    mock.setHardwareProfile(1);
    d.activeProfile = 1;
    await m.waitForFactsRead();
    expect(name1Reads).toBeGreaterThanOrEqual(2);
    expect(m.featureChecks.profileName.ok).toBe(false);
    expect(m.featureChecks.profileName.reason).toBe(tr('mkbw.feat.noEcho', { cmd: '02 03 03' }));
    expect(m.canWriteProfileName(1)).toBe(false);
    expect(m.enabledWriteKinds).not.toContain('profileName');

    // 2. Active-profile-only reason: profile 1 has no-echo (02 03 03 01) while profile 0 merely timed out (missing) ->
    //    profile 0's row MUST show profileNameMissing, NEVER profile 1's no-echo!
    pinias.freshPinia();
    localStorage.clear();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    const mock2 = createGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 03 03 01' } });
    // DESIGN v6.48h S4: apply 02 03 03 00 timeout before init so profile 0 is never read with its echo on this connection.
    mock2.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 0 ? null : undefined));
    vi.useFakeTimers();
    try {
      await advanceUntilSettled(d2.adoptFromFirmware(mock2, true));
      expect(d2.status).toBe('connected');
      expect(mock2.hasAddressFailure([0x02, 0x03, 0x03, 1])).toBe(true);
      expect(mock2.hasAddressFailure([0x02, 0x03, 0x03, 0])).toBe(false);
      await advanceUntilSettled(m2.probeFeatures());
    } finally {
      vi.useRealTimers();
    }
    expect(d2.activeProfile).toBe(0);
    expect(m2.featureChecks.profileName.ok).toBe(false);
    expect(m2.featureChecks.profileName.reason).toBe(tr('mkbw.feat.profileNameMissing'));
    expect(m2.featureChecks.profileName.reason).not.toBe(tr('mkbw.feat.noEcho', { cmd: '02 03 03' }));
  });

  it('S2F-1 (kills MW6-25): profile poll no-echo follows no change, counts no miss (3 in a row do not stop poll), records 02 03 01 in addressFailures, and turns profile-tagged writes off with WR10 notice', async () => {
    const d = useDeviceStore();
    const s = useSyncStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0 });
    const mock = d.transport as GenericMockTransport;
    await m.takeOptInBackup();
    expect(m.enableWrites().ok).toBe(true);
    expect(m.enabledWriteKinds).toHaveLength(9);

    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const timeoutsBefore = mock.stats.timeouts;

    // Poll returns a no-echo reply carrying profile byte 2
    mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01 ? [0x02, 0x03, 0xfe, 2] : undefined));

    for (let i = 0; i < 3; i++) {
      await d.checkKeyboardProfile();
    }

    // No profile change followed, no miss counted, poll not stopped!
    expect(d.activeProfile).toBe(0);
    expect(d.unknown.profiles).toBe(false);
    expect(mock.stats.timeouts).toBe(timeoutsBefore);
    expect(mock.hasAddressFailure([0x02, 0x03, 0x01])).toBe(true);

    // Profile-tagged writes immediately off with WR10 notice; rgbSleep stays on!
    const notice = tr('mkbw.feat.noEcho', { cmd: '02 03 01' });
    for (const k of PROFILE_TAGGED) {
      expect(m.featureChecks[k].ok, k).toBe(false);
      expect(m.featureChecks[k].reason, k).toBe(notice);
    }
    expect(m.featureChecks.rgbSleep.ok).toBe(true);
    expect(m.enabledWriteKinds).toEqual(['rgbSleep']);

    // Subsequent perf edit sends 0 write frames!
    mock.setReplyOverride(undefined);
    const f0 = mock.frameLog.length;
    s.enqueue(perfJobForElig(1, 0, p0, 1.5));
    await expect(s.flush()).rejects.toThrow(notice);
    expect(mock.frameLog.slice(f0).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);
  });
});

describe('Reviewer T2 & T3 (mutants B17 & B18)', () => {
  it('Reviewer T2 (kills B17): right after device.activeProfile changes, before the facts read ends, Lock 1 holds NO profile-tagged kind, and a mixed RGB sleep + perf batch sends 0 perf frames', async () => {
    const d = useDeviceStore();
    const s = useSyncStore();
    const m = useMkbwStore();
    let mock!: GenericMockTransport;
    vi.useFakeTimers();
    try {
      await advanceUntilSettled(d.connectGenericMock('g60', { latencyMs: 0 }), { stepMs: 1 });
      mock = d.transport as GenericMockTransport;
      await advanceUntilSettled(m.takeOptInBackup(), { stepMs: 1 });
      expect(m.enableWrites().ok).toBe(true);

      // Visit profile 1 once so profile 1 already has a baseline (prevents step-2 ensureBaseline during the mixed batch), then return to profile 0.
      mock.setHardwareProfile(1);
      d.activeProfile = 1;
      await advanceUntilSettled(m.waitForFactsRead(), { stepMs: 1 });
      expect(m.hasBaseline(1)).toBe(true);
      mock.setHardwareProfile(0);
      d.activeProfile = 0;
      await advanceUntilSettled(m.waitForFactsRead(), { stepMs: 1 });
    } finally {
      vi.useRealTimers();
    }

    // Pause profile 1's upcoming case-3 facts read BEFORE its first HID frame so mock.queue stays free!
    let releaseFacts!: () => void;
    const factsGate = new Promise<void>((resolve) => { releaseFacts = resolve; });
    const origGetLayoutStyle = mock.getLayoutStyle.bind(mock);
    const layoutSpy = vi.spyOn(mock, 'getLayoutStyle').mockImplementationOnce(async (row) => {
      await factsGate;
      return origGetLayoutStyle(row);
    });
    const grantSpy = vi.spyOn(mock, 'grantGenericWrites');

    try {
      // Switch to profile 1; profile watcher must narrow Lock 1 SYNCHRONOUSLY before facts read finishes (kills B17)!
      mock.setHardwareProfile(1);
      d.activeProfile = 1;

      expect(m.profileFactsReady).toBe(false);
      expect(grantSpy).toHaveBeenCalledTimes(1);
      const grantedNow = [...grantSpy.mock.calls[0][0]];
      expect(grantedNow).toEqual(['rgbSleep']);
      for (const pt of ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName']) {
        expect(grantedNow).not.toContain(pt);
      }

      // Populate Lock 2's profile-1 facts for key 1,0 directly so ONLY Lock 1's narrowed grant stops the perf frame!
      expect(await mock.getActiveProfile()).toBe(1);
      const p1 = await mock.getPerformance({ row: 1, col: 0 });
      const rgbBefore = await mock.getRgbSleep();

      const startIdx = mock.frameLog.length;
      s.enqueue({
        key: 'settings:rgbSleep',
        kind: 'rgbSleep',
        atOnce: true,
        label: 'RGB sleep',
        targets: [{ target: 'rgbSleep', before: rgbBefore }],
        write: async (t) => { await t.setRgbSleep(15); },
        verify: async (t) => (await t.getRgbSleep()) === 15,
      });
      s.enqueue({
        key: 'perf:1:0',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 1,
        kind: 'perf',
        label: 'Travel 1,0',
        targets: [{ target: 'perf:1,0', before: p1 }],
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...p1, normalPress: 1.5, normalRelease: 1.5 }); },
        verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...p1, normalPress: 1.5, normalRelease: 1.5 }),
      });

      clearToasts();
      await expect(s.flush()).rejects.toThrow(tr('mkbw.feat.notRead'));

      // S2F-R3 (v6.21): RGB sleep (global) WAS written & read back, perf job dropped unwritten with not-read reason, 0 perf frames, NO stop!
      const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
      expect(sent.some((r) => r[0] === 0x02 && r[1] === 0x0d && r[2] === 0x00)).toBe(true);
      expect(sent.some((r) => r[0] === 0x04 && r[1] === 0x02)).toBe(false);
      expect(sent.some((r) => r[0] === 0x02 && r[1] === 0x02)).toBe(false);
      expect(m.sessionStop).toBeNull();
      expect(m.boardStop).toBeNull();
      expect(m.writesActive).toBe(true);
      expect(m.journal).toHaveLength(0);
      expect(useToast().items.value[0]?.text).toContain(tr('mkbw.feat.notRead'));
    } finally {
      releaseFacts();
      layoutSpy.mockRestore();
      grantSpy.mockRestore();
      vi.useFakeTimers();
      try {
        await advanceUntilSettled(m.waitForFactsRead(), { stepMs: 1 });
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('Reviewer T3 (kills B18): another page writes a v:2 record into localStorage -> "Tắt ghi" AND a replug-check journal removal leave the stored text byte-equal', async () => {
    const v2Raw = JSON.stringify({
      v: 2, rulesVersion: MKBW_RULES_VERSION, optIn: null, stop: null,
      journal: [], baselines: {}, timeouts: {}, noserialUnchecked: {}, noserialOpen: {},
    });

    // Part A: writes on -> another page writes v:2 -> "Tắt ghi" leaves stored text byte-equal (kills B18)
    {
      const d = useDeviceStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0 });
      await m.takeOptInBackup();
      expect(m.enableWrites().ok).toBe(true);
      const storageKey = `${MKBW_RECORD_PREFIX}${m.activeKbKey!}`;

      localStorage.setItem(storageKey, v2Raw);
      await m.disableWrites();
      expect(localStorage.getItem(storageKey)).toBe(v2Raw);
    }

    // Part B: stray entry -> replug -> another page writes v:2 -> runReplugCheck journal removal leaves stored text byte-equal (kills B18)
    {
      pinias.freshPinia();
      localStorage.clear();
      const d = useDeviceStore();
      const s = useSyncStore();
      const m = useMkbwStore();
      await d.connectGenericMock('g60', { latencyMs: 0 });
      const mock = d.transport as GenericMockTransport;
      await m.takeOptInBackup();
      expect(m.enableWrites().ok).toBe(true);
      const storageKey = `${MKBW_RECORD_PREFIX}${m.activeKbKey!}`;
      const p0 = await mock.getPerformance({ row: 1, col: 0 });
      const p1 = await mock.getPerformance({ row: 1, col: 1 });

      // Leave 1 stray entry via rule (b) refusal session stop
      s.enqueue({
        key: 'perf:0:pair', group: SAVE_GROUP.PERFORMANCE, profile: 0, kind: 'perf', label: 'Pair',
        targets: [{ target: 'perf:1,0', before: p0 }, { target: 'perf:1,1', before: p1 }],
        write: async (t) => {
          await t.setPerformance({ row: 1, col: 0 }, { ...p0, normalPress: 1.5, normalRelease: 1.5 });
          await t.setPerformance({ row: 1, col: 1 }, { ...p1, normalPress: 0.05, normalRelease: 0.05 });
        },
        verify: async () => true,
      });
      await expect(s.flush()).rejects.toThrow();
      expect(m.journal).toHaveLength(1);

      // Replug in same page (mem.journal still holds the 1 stray entry; RAM back to flash)
      const replugged = mock.replug({});
      await d.adoptFromFirmware(replugged, true);

      // Another page writes a v:2 record BEFORE runReplugCheck removes the matched entry
      localStorage.setItem(storageKey, v2Raw);
      await m.runReplugCheck();
      expect(localStorage.getItem(storageKey)).toBe(v2Raw);
    }
  });

  it('§14.13 item 4 beats item 5 (kills swapping dirty-map and journal checks): when map is dirty AND journal blocks at once, refused edit toast is item 4 F13 text, not item 5 journal banner text', async () => {
    const d = useDeviceStore();
    const s = useSyncStore();
    const m = useMkbwStore();
    await d.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutOn: '04 01' } });
    const mock = d.transport as GenericMockTransport;
    await m.takeOptInBackup();
    expect(m.enableWrites().ok).toBe(true);
    const storageKey = `${MKBW_RECORD_PREFIX}${m.activeKbKey!}`;
    const p0 = await mock.getPerformance({ row: 1, col: 0 });

    // Let journalStart save succeed, then fail subsequent record saves (journalUpdate + onTimeoutStop) so mem.dirty becomes true
    // alongside 1 stray journal entry and NO board stop (1st timeout -> session stop only).
    const origSetItem = Storage.prototype.setItem;
    let blockAfterStart = false;
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey) {
        if (blockAfterStart) throw new DOMException('quota on record', 'QuotaExceededError');
        blockAfterStart = true; // allow journalStart once, then fail every later record save!
      }
      return origSetItem.call(this, k, v);
    });

    try {
      vi.useFakeTimers();
      try {
        s.enqueue(perfJobForElig(1, 0, p0, 1.5));
        await advanceUntilSettled(s.flush().catch((e) => e));
      } finally {
        vi.useRealTimers();
      }
      expect(m.sessionStop?.kind).toBe('timeout');
      expect(m.boardStop).toBeNull();
      expect(m.journal).toHaveLength(1);

      // Reconnect in the SAME page while record saves STILL throw -> sessionStop clears, valid stored opt-in holds,
      // E1–E7 all pass, AND BOTH item 4 (mem.dirty) AND item 5 (hasBlockingJournal) are true simultaneously!
      // Keep missing '04 01' on reconnect so C3's automatic replug check times out cleanly without attempting a
      // failing record save (which would trigger an F13 storage sessionStop, item 2).
      const m2 = mock.reconnect({ quirks: { missing: '04 01' } });
      vi.useFakeTimers();
      try {
        await advanceUntilSettled(d.adoptFromFirmware(m2, true).then(() => m.waitForFactsRead()));
      } finally {
        vi.useRealTimers();
      }
      expect(m.allGlobalChecksPass).toBe(true);
      expect(m.sessionStop).toBeNull();
      expect(m.hasValidStoredOptIn).toBe(true);
      expect(m.hasBlockingJournal).toBe(true);
      expect(m.blockingTargetCount).toBe(1);
      expect(m2.hasGenericGrant).toBe(false);

      for (const loc of ['vi', 'en'] as const) {
        setLocale(loc);
        clearToasts();
        const expectedF13 = tr('mkbw.storage.stopSaveFailed');
        const journalBanner = tr('mkbw.refusal.journalBlocking', { k: 1 });
        const f0 = m2.frameLog.length;
        s.enqueue(perfJobForElig(1, 0, p0, 1.4));
        await expect(s.flush()).rejects.toThrow(expectedF13);
        expect(m.refusalReason('perf')).toBe(expectedF13);
        const toastText = useToast().items.value.at(-1)?.text ?? '';
        expect(toastText).toContain(expectedF13);
        expect(toastText).not.toContain(journalBanner);
        expect(m2.frameLog.slice(f0).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);
      }
    } finally {
      setSpy.mockRestore();
      setLocale('vi');
    }
  });

  it('Reviewer T7 (kills S13): after 3 no-echo polls on 02 03 01, clearing the override + setHardwareProfile(1) + 4th checkKeyboardProfile() still sends 02 03 01 and follows activeProfile to 1', async () => {
    const d = useDeviceStore();
    await d.connectGenericMock('g60', { latencyMs: 0 });
    const mock = d.transport as GenericMockTransport;
    expect(d.activeProfile).toBe(0);
    expect(d.unknown.profiles).toBe(false);

    // 3 consecutive no-echo replies on 02 03 01 MUST NOT count misses or stop the profile poll!
    mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01
      ? [0x02, 0x03, 0x00, 0x04]
      : undefined));
    for (let i = 0; i < 3; i++) {
      await d.checkKeyboardProfile();
    }
    expect(d.unknown.profiles).toBe(false);
    expect(d.activeProfile).toBe(0);

    // Clear override, move hardware to profile 1, run 4th checkKeyboardProfile() -> 02 03 01 sent & activeProfile follows to 1!
    mock.setReplyOverride(undefined);
    mock.setHardwareProfile(1);
    const f0 = mock.frameLog.length;
    await d.checkKeyboardProfile();

    const pollFrames = mock.frameLog.slice(f0).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x01);
    expect(pollFrames.length).toBeGreaterThanOrEqual(1);
    expect(d.activeProfile).toBe(1);
  });
});
