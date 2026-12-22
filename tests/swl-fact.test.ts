// Generic 02 07 00 switch list read: safety, transport, device store, liveness, mock quirks, export & support text.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  BaseTransport, GenericMockTransport, TransportTimeoutError, UnsafeCommandError, createGenericMock,
} from '../src/protocol';
import { checkFrame, isWriteCommand } from '../src/protocol/safety';
import { devQuirksFromSearch } from '../src/protocol/mockGeneric';
import { GenericIdentityChangedError } from '../src/protocol/client';
import { useDeviceStore } from '../src/stores/device';
import { exportKeyboardInfo } from '../src/data/keyboardExport';
import { buildSupportInfo } from '../src/data/supportInfo';
import { setLocale } from '../src/i18n/locale';

const FAKE_TIMERS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] as const;

function captureOut() {
  const frames: Uint8Array[] = [];
  const proto = BaseTransport.prototype as unknown as { log: (d: 'out' | 'in', b: Uint8Array, note?: string) => void };
  const orig = proto.log;
  const spy = vi.spyOn(proto, 'log').mockImplementation(function (this: BaseTransport, dir, bytes, note) {
    if (dir === 'out') frames.push(Uint8Array.from(bytes));
    return orig.call(this, dir, bytes, note);
  });
  return {
    frames,
    count0207: () => frames.filter((f) => f[0] === 0x02 && f[1] === 0x07).length,
    spy,
  };
}

async function settle<T>(promise: Promise<T>, stepMs = 10, maxSteps = 5000): Promise<T> {
  let done = false;
  let val!: T;
  let err: unknown;
  let failed = false;
  promise.then(
    (v) => { done = true; val = v; },
    (e) => { done = true; failed = true; err = e; },
  );
  for (let i = 0; i < maxSteps && !done; i++) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  if (!done) throw new Error('settle: timed out');
  if (failed) throw err;
  return val;
}

beforeEach(() => {
  localStorage.clear();
  setLocale('vi');
  setActivePinia(createPinia());
});

afterEach(async () => {
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // store not active
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  setLocale('vi');
});

describe('safety rules for 02 07 / 02 09', () => {
  it('allows 02 07 00 (and trailing zero padding) read-only and refuses all other 02 07 / 02 09 payloads', () => {
    expect(() => checkFrame([0x02, 0x07, 0x00], { readOnly: true })).not.toThrow();
    expect(() => checkFrame([0x02, 0x07, 0x00, 0x00, 0x00], { readOnly: true })).not.toThrow();
    expect(isWriteCommand([0x02, 0x07, 0x00])).toBe(false);

    for (const bad of [
      [0x02, 0x07],
      [0x02, 0x07, 0x01],
      [0x02, 0x07, 0x02],
      [0x02, 0x07, 0xff],
      [0x02, 0x07, 0x00, 0x01],
      [0x02, 0x07, 0x00, 0x00, 0x05],
      [0x02, 0x09, 0x00],
      [0x02, 0x09, 0x01],
    ]) {
      expect(() => checkFrame(bad), bad.join(' ')).toThrow(UnsafeCommandError);
    }
  });
});

describe('readSwitchList on BaseTransport & mockGeneric quirks', () => {
  it('decodes free, fixed, fixed:<n>, noEcho, short without throwing or adding to addressFailures; timeout throws', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });

    const mFree = createGenericMock('g60', { latencyMs: 0 });
    mFree.setSupport('generic');
    await expect(settle(mFree.readSwitchList())).resolves.toEqual({ kind: 'free', count: 0, hex: '02 07 00 00' });
    expect(mFree.addressFailures.size).toBe(0);

    const mFixed = createGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'fixed' } });
    mFixed.setSupport('generic');
    await expect(settle(mFixed.readSwitchList())).resolves.toEqual({
      kind: 'fixed',
      count: 2,
      hex: '02 07 00 02 01 30 02 30',
    });

    const mFixed3 = createGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'fixed:3' } });
    mFixed3.setSupport('generic');
    await expect(settle(mFixed3.readSwitchList())).resolves.toEqual({
      kind: 'fixed',
      count: 3,
      hex: '02 07 00 03 01 30 02 30 03 30',
    });

    const mNoEcho = createGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'noEcho' } });
    mNoEcho.setSupport('generic');
    await expect(settle(mNoEcho.readSwitchList())).resolves.toEqual({ kind: 'unknown', count: null, hex: '02 07 ff 00' });
    expect(mNoEcho.addressFailures.size).toBe(0);

    const mShort = createGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'short' } });
    mShort.setSupport('generic');
    await expect(settle(mShort.readSwitchList())).resolves.toEqual({ kind: 'unknown', count: null, hex: '02 07 00' });
    expect(mShort.addressFailures.size).toBe(0);

    const mSilent = createGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'silent' } });
    mSilent.setSupport('generic');
    await expect(settle(mSilent.readSwitchList(500))).rejects.toThrow(TransportTimeoutError);
    expect(mSilent.addressFailures.size).toBe(0);
  });

  it('devQuirksFromSearch parses switchList variants and existing generic quirks keep working', async () => {
    expect(devQuirksFromSearch('?mock=g60&quirk=switchList:free')).toEqual({ switchList: 'free' });
    expect(devQuirksFromSearch('?mock=g60&quirk=switchList:fixed')).toEqual({ switchList: 'fixed' });
    expect(devQuirksFromSearch('?mock=g60&quirk=switchList:fixed:4')).toEqual({ switchList: 'fixed:4' });
    expect(devQuirksFromSearch('?mock=g60&quirk=switchList:silent')).toEqual({ switchList: 'silent' });
    expect(devQuirksFromSearch('?mock=g60&quirk=switchList:noEcho')).toEqual({ switchList: 'noEcho' });
    expect(devQuirksFromSearch('?mock=g60&quirk=switchList:short')).toEqual({ switchList: 'short' });
    expect(devQuirksFromSearch('?mock=g60&quirk=switchList:bogus')).toEqual({});
    expect(devQuirksFromSearch('?mock=g60&quirk=switchList:fixed:0')).toEqual({});

    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    // Existing noEchoOn works on 02 07 00 too.
    const mNoEchoOn = createGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 07 00' } });
    mNoEchoOn.setSupport('generic');
    await expect(settle(mNoEchoOn.readSwitchList())).resolves.toEqual({ kind: 'unknown', count: null, hex: '02 07 ff 00' });

    // Existing shortReplyOn still zeroes bytes past header+bytes on other commands.
    const mShortOn = createGenericMock('g60', { latencyMs: 0, quirks: { shortReplyOn: { cmd: '02 03 03', bytes: 0 } } });
    mShortOn.setSupport('generic');
    await expect(settle(mShortOn.getProfileName(0))).resolves.toBe('');

    // Existing timeoutOn still triggers after a write (verified via missing on read before write).
    const mMissing = createGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 07 00' } });
    mMissing.setSupport('generic');
    await expect(settle(mMissing.readSwitchList(500))).rejects.toThrow(TransportTimeoutError);
  });
});

describe('device store initGeneric, reconnect, AE64 invariance & liveness', () => {
  it('reads 02 07 00 exactly once per generic connection (last frame) and once again on reconnect', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const out = captureOut();
    const device = useDeviceStore();

    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    expect(device.connected).toBe(true);
    expect(device.switchList).toEqual({ kind: 'free', count: 0, hex: '02 07 00 00' });
    expect(device.switchKind).toBe('free');
    expect(out.count0207()).toBe(1);
    const last = out.frames[out.frames.length - 1];
    expect([last[0], last[1], last[2]]).toEqual([0x02, 0x07, 0x00]);

    // Disconnect clears the fact.
    await device.disconnect({ flush: false });
    expect(device.switchList).toBeNull();
    expect(device.switchKind).toBeNull();

    // Reconnect sends 02 07 00 once again.
    out.frames.length = 0;
    await settle(device.connectGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'fixed:4' } }));
    expect(out.count0207()).toBe(1);
    expect(device.switchList).toEqual({
      kind: 'fixed',
      count: 4,
      hex: '02 07 00 04 01 30 02 30 03 30 04 30',
    });
    expect(device.switchKind).toBe('fixed');
  });

  it('sends zero 02 07 frames on AE64 Max and Pro and clears stale generic fact on switching to AE64', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const out = captureOut();
    const device = useDeviceStore();

    // Start on generic fixed board so a fact is populated.
    await settle(device.connectGenericMock('g75', { latencyMs: 0, quirks: { switchList: 'fixed:2' } }));
    expect(device.switchKind).toBe('fixed');

    // Switch directly to AE64 Max -> stale fact cleared, 0 02 07 frames sent.
    out.frames.length = 0;
    await settle(device.connectDemo('max'));
    expect(device.connected).toBe(true);
    expect(device.switchList).toBeNull();
    expect(device.switchKind).toBeNull();
    expect(out.count0207()).toBe(0);

    // Switch to AE64 Pro -> still null, 0 02 07 frames sent.
    out.frames.length = 0;
    await settle(device.connectDemo('pro'));
    expect(device.connected).toBe(true);
    expect(device.switchList).toBeNull();
    expect(device.switchKind).toBeNull();
    expect(out.count0207()).toBe(0);
  });

  it('silent 02 07 00 board connects with unknown (after 500 ms) and subsequent reads work', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const out = captureOut();
    const device = useDeviceStore();

    const p = device.connectGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'silent' } });
    await settle(p);
    expect(device.connected).toBe(true);
    expect(device.switchList).toEqual({ kind: 'unknown', count: null, hex: '' });
    expect(device.switchKind).toBe('unknown');
    expect(out.count0207()).toBe(1);

    // Normal reads after connect keep working.
    const mode = await settle(device.withTransport((t) => t.getSystemMode()));
    expect(typeof mode).toBe('number');
  });

  it('liveness: two missed reads before 02 07 00 plus silent 02 07 00 still connects', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const device = useDeviceStore();
    // Drop the last two layer-0 keymap rows (rows 4 and 5) plus 02 07 00 -> 2 misses before + 1 probe timeout.
    await settle(device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { switchList: 'silent' },
      overrideReply: ([f, op, a, b]) => {
        if (f === 0x03 && op === 0x01 && a === 0 && (b === 4 || b === 5)) return null;
        return undefined;
      },
    }));

    expect(device.connected).toBe(true);
    expect(device.status).toBe('connected');
    expect(device.switchList).toEqual({ kind: 'unknown', count: null, hex: '' });
  });

  it('liveness: silent 02 07 00 does not carry into post-connect misses (2 real misses stay under limit; 3rd trips liveness)', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const device = useDeviceStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'silent' } }));
    expect(device.connected).toBe(true);

    const t = device.transport as GenericMockTransport;
    const release = device.holdExclusive(); // keep idle profile poll from resetting consecutiveTimeouts between misses
    const out = captureOut();
    try {
      // Make systemMode & pollingRate & rgbSleep time out; keep 01 02 alive.
      t.setReplyOverride(([f, op, a]) => {
        if (f === 0x02 && ((op === 0x04 && a === 0x01) || (op === 0x05 && a === 0x01) || (op === 0x0d && a === 0x01))) {
          return null;
        }
        return undefined;
      });

      // 2 real misses after connect: must NOT trip 01 02 liveness check!
      await expect(settle(device.withTransport((tr) => tr.getSystemMode()))).rejects.toThrow(TransportTimeoutError);
      await expect(settle(device.withTransport((tr) => tr.getPollingRate()))).rejects.toThrow(TransportTimeoutError);
      expect(out.frames.filter((f) => f[0] === 0x01 && f[1] === 0x02)).toHaveLength(0);
      expect(device.connected).toBe(true);

      // 3rd real miss DOES trip 01 02 liveness check.
      await expect(settle(device.withTransport((tr) => tr.getRgbSleep()))).rejects.toThrow(TransportTimeoutError);
      expect(out.frames.filter((f) => f[0] === 0x01 && f[1] === 0x02)).toHaveLength(1);
      expect(device.connected).toBe(true);
    } finally {
      release();
    }
  });

  it('disconnect during 02 07 00 leaves store clean (not connected, switchList null)', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const device = useDeviceStore();
    // On g60, initGeneric sends 20 frames before 02 07 00: 01 02, 01 01, 01 03, 02 03 00, 02 03 01, 02 03 03 x4, 02 0c 00, 03 05 x6, 03 01 x5 -> frame 22 is 02 07 00.
    // Confirm the exact frame index dynamically by counting first, then use disconnectAt on it.
    const probeOut = captureOut();
    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    const swFrameNum = probeOut.frames.length;
    expect([probeOut.frames[swFrameNum - 1][0], probeOut.frames[swFrameNum - 1][1], probeOut.frames[swFrameNum - 1][2]])
      .toEqual([0x02, 0x07, 0x00]);
    await device.disconnect({ flush: false });

    await expect(settle(device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { disconnectAt: swFrameNum },
    }))).rejects.toThrow('disconnected');
    expect(device.connected).toBe(false);
    expect(device.status).toBe('error');
    expect(device.switchList).toBeNull();
    expect(device.switchKind).toBeNull();
  });

  it('identity change during 02 07 00 closes connection with protocol error and clears switchList', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const device = useDeviceStore();
    const orig = BaseTransport.prototype.readSwitchList;
    vi.spyOn(BaseTransport.prototype, 'readSwitchList').mockImplementationOnce(async () => {
      throw new GenericIdentityChangedError('board', '00f00001 → 00f00099');
    });
    void orig;

    await settle(device.connectGenericMock('g60', { latencyMs: 0 }));
    expect(device.connected).toBe(false);
    expect(device.status).toBe('error');
    expect(device.refusal?.reason).toBe('protocol');
    expect(device.switchList).toBeNull();
  });
});

describe('keyboardExport & supportInfo', () => {
  it('generic export includes reads.switchList from connect fact with zero extra 02 07 frames', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const device = useDeviceStore();
    await settle(device.connectGenericMock('g60', { latencyMs: 0, quirks: { switchList: 'fixed:3' } }));

    const out = captureOut();
    const res = await settle(exportKeyboardInfo({ now: new Date(2026, 10, 27, 16, 5) }));
    expect(out.count0207()).toBe(0);
    expect(res.payload.reads.switchList).toEqual({
      hex: '02 07 00 03 01 30 02 30 03 30',
      value: { kind: 'fixed', count: 3 },
    });
  });

  it('AE64 export omits reads.switchList completely and sends zero 02 07 frames', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const device = useDeviceStore();
    await settle(device.connectDemo('max'));

    const out = captureOut();
    const res = await settle(exportKeyboardInfo({ now: new Date(2026, 10, 27, 16, 5) }));
    expect(out.count0207()).toBe(0);
    expect('switchList' in res.payload.reads).toBe(false);
    expect(res.json).not.toContain('switchList');
  });

  it('buildSupportInfo adds Switch list line only when provided (generic), leaves AE64 unchanged', () => {
    const base = {
      version: '0.5.0',
      browser: 'unknown',
      locale: 'en',
      theme: 'graphite',
      now: new Date(2026, 10, 13, 4, 35),
    };
    const kb = {
      model: 'Mock 60',
      demo: true,
      boardIdHex: '00f00001',
      firmware: '1.0.0.0',
      protocol: '1.3.0.0',
      rtPrecision: 0.001,
      pollingHz: 8000,
      macro: { capacity: 960, count: 16 },
    };

    const freeText = buildSupportInfo({ ...base, keyboard: { ...kb, switchList: { kind: 'free', count: 0, hex: '02 07 00 00' } } });
    expect(freeText).toContain('\nSwitch list: any switch (empty list)\n');

    const fixedText = buildSupportInfo({ ...base, keyboard: { ...kb, switchList: { kind: 'fixed', count: 5, hex: '02 07 00 05' } } });
    expect(fixedText).toContain('\nSwitch list: fixed (5 entries)\n');

    const unkText = buildSupportInfo({ ...base, keyboard: { ...kb, switchList: { kind: 'unknown', count: null, hex: '' } } });
    expect(unkText).toContain('\nSwitch list: unknown\n');

    const ae64Text = buildSupportInfo({ ...base, keyboard: kb });
    expect(ae64Text).not.toContain('Switch list:');

    const ae64NullText = buildSupportInfo({ ...base, keyboard: { ...kb, switchList: null } });
    expect(ae64NullText).toBe(ae64Text);

    const discText = buildSupportInfo({ ...base, keyboard: null });
    expect(discText).not.toContain('Switch list:');
  });
});
