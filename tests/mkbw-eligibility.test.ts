// MKB-W step 2 Phase B — RG9 (E1–E7, E3 own result + mode tests, per-feature checks, WR1b/S1-3b,
// WR10, rulesVersion, F13) and MW9-12 end-to-end.
// Covers DESIGN v6.12 §14.1, §14.3, §14.4.2, §14.4.3, §14.7, §14.15, §16.3 RG9.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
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
import type { Bytes, TransportIdentity } from '../src/protocol';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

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
  setActivePinia(createPinia());
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  mockState.denylist = [];
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  removeLocks();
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
      setActivePinia(createPinia());
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { protocol: badProto } });
      const e2 = mkbw.globalChecks.find((c) => c.id === 'E2')!;
      expect(e2.ok, badProto).toBe(false);
      expect(e2.reason).toBe(tr('mkbw.e2.unsupported', { name: 'Mock 60', version: badProto }));
      expect(mkbw.allGlobalChecksPass).toBe(false);
    }

    for (const name of ['g12', 'gtwin', 'g60'] as const) {
      setActivePinia(createPinia());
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
      }));

      mockState.denylist = [c.entry];
      setActivePinia(createPinia());
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock(c.mock, { latencyMs: 0 });
      const grantSpy = vi.spyOn(mock, 'grantGenericWrites');

      await device.adoptFromFirmware(mock, true);

      // E3's own result: exact vi & en text with {since} and {reason}
      setLocale('vi');
      const e3Vi = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3Vi.ok).toBe(false);
      expect(e3Vi.reason).toBe(`Ghi đã bị tắt cho bàn phím này từ bản ${c.entry.since}: ${c.entry.reason}.`);

      setLocale('en');
      const e3En = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3En.ok).toBe(false);
      expect(e3En.reason).toBe(`Writes were turned off for this keyboard in version ${c.entry.since}: ${c.entry.reason}.`);
      setLocale('vi');

      // Opt-in kept, writes off, grantGenericWrites NEVER called (not on connect, not on enableWrites, not on tryAutoResume)
      expect(mkbw.storedOptIn).toEqual(savedOptIn);
      const rawAfter = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${c.kbKey}`)!);
      expect(rawAfter.optIn).toEqual(savedOptIn);
      expect(mkbw.writesActive).toBe(false);
      expect(mkbw.tryAutoResume()).toBe(false);
      const enableRes = mkbw.enableWrites();
      expect(enableRes.ok).toBe(false);
      expect(enableRes.reason).toBe(e3Vi.reason);
      expect(grantSpy).not.toHaveBeenCalled();
    }
  });

  it('E3 shipped notReleased entry: fails E3 under production/desktop/test (isNotReleased=true, grantGenericWrites never called), passes under development', async () => {
    const shipped: WriteDenyEntry = { all: true, reason: 'notReleased', since: '0.3.1' };
    mockState.denylist = [shipped];

    for (const mode of ['production', 'desktop', 'test'] as const) {
      vi.stubEnv('MODE', mode);
      setActivePinia(createPinia());
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      const grantSpy = vi.spyOn(mock, 'grantGenericWrites');
      await device.adoptFromFirmware(mock, true);

      const e3 = mkbw.globalChecks.find((x) => x.id === 'E3')!;
      expect(e3.ok, mode).toBe(false);
      expect(e3.reason, mode).toBe('Ghi đã bị tắt cho bàn phím này từ bản 0.3.1: notReleased.');
      expect(mkbw.isNotReleased, mode).toBe(true);
      expect(mkbw.writesActive, mode).toBe(false);
      expect(grantSpy, mode).not.toHaveBeenCalled();
    }

    vi.stubEnv('MODE', 'development');
    setActivePinia(createPinia());
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const e3Dev = mkbw.globalChecks.find((x) => x.id === 'E3')!;
    expect(e3Dev.ok).toBe(true);
    expect(mkbw.isNotReleased).toBe(false);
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

    // 2. Also pre-store an opt-in so sync.flush() reaches beforeBatch -> grantGenericWrites -> WritesDeniedError -> 0 trace
    const kbKey = mkbw.activeKbKey!;
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({
      v: 1,
      rulesVersion: MKBW_RULES_VERSION,
      optIn: { at: '2026-11-28T00:00:00.000Z', build: '0.3.1' },
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
    }));
    mkbw.refresh();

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

    expect(mock.frameLog.length).toBe(framesBefore);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.timeouts).toEqual({});
    expect(mkbw.writeLog).toHaveLength(0);
    expect(sync.lastError).toBeNull();
    expect(sync.lastErrorDetail).toBeNull();
    expect(sync.lastProblem).toBeNull();
    expect(useToast().items.value).toHaveLength(0);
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
    setActivePinia(createPinia());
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

  it('missing 02 0D 01 turns RGB sleep off; undecodable 06 01 marks only that key read-only; WR10 noEcho turns off feature with no stop', async () => {
    // Missing 02 0D 01
    const d1 = useDeviceStore();
    const m1 = useMkbwStore();
    await d1.connectGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 0D 01' } });
    await m1.probeFeatures();
    expect(m1.featureChecks.rgbSleep.ok).toBe(false);
    expect(m1.featureChecks.perf.ok).toBe(true);

    // Undecodable 06 01 on key 1,0
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { undecodable: '1,0' } });
    await m2.probeFeatures();
    expect(m2.featureChecks.advanced.ok).toBe(true);
    expect(m2.isAdvancedKeyReadOnly(1, 0)).toBe(true);
    expect(m2.isAdvancedKeyReadOnly(1, 1)).toBe(false);

    // WR10 noEchoOn 02 0D 01: RGB sleep off with WR10 notice, NO stop, NO timeout miss
    setActivePinia(createPinia());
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

    const stopSetSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) throw new DOMException('quota', 'QuotaExceededError');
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
    setActivePinia(createPinia());
    const dNew = useDeviceStore();
    const mNew = useMkbwStore();
    await dNew.connectGenericMock('g60', { latencyMs: 0 });
    expect(mNew.globalChecks.find((c) => c.id === 'E5')!.ok).toBe(false);
    expect(mNew.storedOptIn).toBeNull();
    expect(mNew.writesActive).toBe(false);
    getSpy.mockRestore();
  });
});
