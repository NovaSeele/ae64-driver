// MKB-W step 1 / RG14 — RG10 item 1 (transport mode gates), Tab lock (WR13), and Kill Switch KS1–KS3c (DESIGN §14.15, §16.3 RG9 E3, v6.48g).
// Does NOT top-level mock constants.ts so it tests the real shipped WRITE_DENYLIST (empty frozen array).
// Kills MW10-1, MWR13, MW9-9, MW14-1, MW14-3, MW9-11, MW9-14, MW9-15, MW9-16, MW9-17.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_USAGE, CONFIG_USAGE_PAGE, PRODUCT_ID_MAX, VENDOR_ID, WRITE_DENYLIST } from '../src/protocol/constants';
import type { WriteDenyEntry } from '../src/protocol/constants';
import { denylistMatch } from '../src/protocol/genericWrite';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock('../src/protocol/constants');
  vi.resetModules();
  window.history.replaceState({}, '', '/');
});

const ALLOWED_DENY_KEYS = new Set(['board', 'protocol', 'all', 'reason', 'since']);
const HEX8_RE = /^[0-9a-fA-F]{8}$/;
const PROTO_AB_RE = /^\d+\.\d+$/;

function validateShippedEntry(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return 'entry is not an object';
  const rec = entry as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (!ALLOWED_DENY_KEYS.has(k)) return `unexpected key '${k}'`;
  }
  const hasAll = 'all' in rec && rec.all !== undefined;
  const hasBoard = 'board' in rec && rec.board !== undefined;
  const hasProto = 'protocol' in rec && rec.protocol !== undefined;
  if (!hasAll && !hasBoard && !hasProto) return 'entry has no selector';
  if (hasAll && rec.all !== true) return 'all must be true';
  if (hasBoard && (typeof rec.board !== 'string' || !HEX8_RE.test(rec.board))) return `malformed board '${String(rec.board)}'`;
  if (hasProto && (typeof rec.protocol !== 'string' || !PROTO_AB_RE.test(rec.protocol))) return `malformed protocol '${String(rec.protocol)}'`;
  if (typeof rec.reason !== 'string' || rec.reason.trim().length === 0) return 'reason must be non-empty';
  if (typeof rec.since !== 'string' || rec.since.trim().length === 0) return 'since must be non-empty';
  return null;
}

function fakeAe64Device() {
  const dev = {
    opened: false,
    opens: 0,
    vendorId: VENDOR_ID,
    productId: PRODUCT_ID_MAX,
    productName: 'AE64 Max',
    collections: [{ usagePage: CONFIG_USAGE_PAGE, usage: CONFIG_USAGE }],
    open: async () => { dev.opened = true; dev.opens++; },
    close: async () => { dev.opened = false; },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    sendReport: async () => undefined,
  };
  return dev;
}

// ------------------------------------------------------------------ KS2 & KS2b: Shipped list & denylistMatch rules

describe('KS2 + KS2b: shipped WRITE_DENYLIST well-formedness and fail-closed match rules', () => {
  it('validates the shipped WRITE_DENYLIST is empty and frozen, well-formed, and rejects unknown keys such as boards (KS2b, MW14-3)', () => {
    expect(WRITE_DENYLIST).toEqual([]);
    expect(Object.isFrozen(WRITE_DENYLIST)).toBe(true);
    for (const entry of WRITE_DENYLIST) {
      expect(validateShippedEntry(entry)).toBeNull();
    }
    // Typo key `boards` fails the well-formed validator (KS2b)
    expect(validateShippedEntry({ boards: '00f00001', reason: 'typo', since: '0.3.1' })).not.toBeNull();
  });

  it('enforces AND semantics, case-insensitive 8-hex board, numeric major.minor protocol, and unread=match', () => {
    const p121 = { main: 1, sub: 2, hardware: 1, software: 0 };
    const p130 = { main: 1, sub: 3, hardware: 0, software: 0 };
    const p1200 = { main: 1, sub: 20, hardware: 0, software: 0 };

    // AND entry: both board and protocol must match
    const andEntry: WriteDenyEntry = { board: '00f00001', protocol: '1.2', reason: 'and', since: '0.3.2' };
    expect(denylistMatch([andEntry], { boardIdHex: '00f00001', protocol: p121 }, 'production')).toBe(andEntry);
    expect(denylistMatch([andEntry], { boardIdHex: '00F00001', protocol: p121 }, 'production')).toBe(andEntry);
    expect(denylistMatch([andEntry], { boardIdHex: '00f00001', protocol: p130 }, 'production')).toBeNull();
    expect(denylistMatch([andEntry], { boardIdHex: '00f00002', protocol: p121 }, 'production')).toBeNull();

    // Board case-insensitivity (upper in entry, lower in target and vice versa)
    const upperEntry: WriteDenyEntry = { board: '00F0ABCD', reason: 'upper', since: '0.3.2' };
    expect(denylistMatch([upperEntry], { boardIdHex: '00f0abcd', protocol: p130 }, 'development')).toBe(upperEntry);
    expect(denylistMatch([upperEntry], { boardIdHex: '00F0ABCD', protocol: p130 }, 'development')).toBe(upperEntry);
    expect(denylistMatch([upperEntry], { boardIdHex: '00f0abce', protocol: p130 }, 'development')).toBeNull();

    // Numeric major.minor protocol: "1.2" matches 1.2.1.0, not 1.3.0.0, not 1.20.0.0
    const protoEntry: WriteDenyEntry = { protocol: '1.2', reason: 'proto', since: '0.3.2' };
    expect(denylistMatch([protoEntry], { boardIdHex: '00f00002', protocol: p121 }, 'development')).toBe(protoEntry);
    expect(denylistMatch([protoEntry], { boardIdHex: '00f00002', protocol: p130 }, 'development')).toBeNull();
    expect(denylistMatch([protoEntry], { boardIdHex: '00f00002', protocol: p1200 }, 'development')).toBeNull();

    // Unread boardIdHex or unread protocol counts as a match (fail closed)
    expect(denylistMatch([upperEntry], { boardIdHex: null, protocol: p130 }, 'development')).toBe(upperEntry);
    expect(denylistMatch([upperEntry], { protocol: p130 }, 'development')).toBe(upperEntry);
    expect(denylistMatch([protoEntry], { boardIdHex: '00f00002', protocol: null }, 'development')).toBe(protoEntry);
    expect(denylistMatch([protoEntry], { boardIdHex: '00f00002' }, 'development')).toBe(protoEntry);
    expect(denylistMatch([andEntry], { boardIdHex: null, protocol: p121 }, 'development')).toBe(andEntry);
    expect(denylistMatch([andEntry], { boardIdHex: '00f00001', protocol: null }, 'development')).toBe(andEntry);
    expect(denylistMatch([andEntry], { boardIdHex: null, protocol: p130 }, 'development')).toBeNull();
  });

  it('fails closed on no-selector and every malformed selector form (MW9-11, MW9-14)', () => {
    const anyTarget = { boardIdHex: '11223344', protocol: { main: 1, sub: 3, hardware: 0, software: 0 } };

    // Entry with no selector matches every board (MW9-11)
    const noSelector = { reason: 'empty', since: '0.3.2' } as WriteDenyEntry;
    expect(denylistMatch([noSelector], anyTarget, 'development')).toBe(noSelector);

    // Malformed board values (7 digits, 9 digits, non-hex, leading 0x) match every board (MW9-14)
    for (const badBoard of ['00f0001', '00f000001', '00f0000g', '0x00f00001']) {
      const e: WriteDenyEntry = { board: badBoard, reason: 'bad-board', since: '0.3.2' };
      expect(denylistMatch([e], anyTarget, 'development'), `board=${badBoard}`).toBe(e);
    }

    // Malformed protocol values ("1", "1.2.1", "1.x") match every board
    for (const badProto of ['1', '1.2.1', '1.x']) {
      const e: WriteDenyEntry = { protocol: badProto, reason: 'bad-proto', since: '0.3.2' };
      expect(denylistMatch([e], anyTarget, 'development'), `protocol=${badProto}`).toBe(e);
    }

    // Malformed all values (false, 1) match every board (KS2b)
    for (const badAll of [false, 1]) {
      const e = { all: badAll, reason: 'bad-all', since: '0.3.2' } as unknown as WriteDenyEntry;
      expect(denylistMatch([e], anyTarget, 'development'), `all=${String(badAll)}`).toBe(e);
    }
  });

  it('matches an explicit all+notReleased entry in every mode including development, and shipped list matches nothing (kills MW14-1, MW14-3)', () => {
    const target = { boardIdHex: '00f00001', protocol: { main: 1, sub: 3, hardware: 0, software: 0 } };
    const explicitEntry: WriteDenyEntry = { all: true, reason: 'notReleased', since: '0.3.1' };
    for (const mode of ['production', 'desktop', 'test', 'development']) {
      expect(denylistMatch([explicitEntry], target, mode), `explicit entry in ${mode}`).toBe(explicitEntry);
      expect(denylistMatch(WRITE_DENYLIST, target, mode), `shipped list in ${mode}`).toBeNull();
    }
  });
});

// ------------------------------------------------------------------ KS1 + RG10 item 1: ?forceGeneric & WritesDeniedError

describe('RG10 item 1 & KS1: ?forceGeneric and WritesDeniedError under all modes (MW10-1, MW9-9, MW14-1, MW14-3)', () => {
  it('?forceGeneric replaces PID with 0xF0FF ONLY under MODE=development (kills MW10-1)', async () => {
    window.history.replaceState({}, '', '/?forceGeneric');
    const dev = fakeAe64Device() as unknown as HIDDevice;

    for (const mode of ['production', 'desktop', 'test'] as const) {
      vi.stubEnv('MODE', mode);
      vi.resetModules();
      const { identityFromHid } = await import('../src/protocol/hid');
      expect(identityFromHid(dev).productId, `MODE=${mode}`).toBe(PRODUCT_ID_MAX);
    }

    vi.stubEnv('MODE', 'development');
    vi.resetModules();
    const { identityFromHid } = await import('../src/protocol/hid');
    expect(identityFromHid(dev).productId, 'MODE=development with ?forceGeneric').toBe(0xf0ff);

    window.history.replaceState({}, '', '/');
    expect(identityFromHid(dev).productId, 'MODE=development without flag').toBe(PRODUCT_ID_MAX);
  });

  it('grantGenericWrites and grantGenericRestore succeed with shipped list in all modes and refuse with WritesDeniedError when a denylist entry matches (MW9-9, MW14-3)', async () => {
    for (const mode of ['production', 'desktop', 'test', 'development'] as const) {
      vi.stubEnv('MODE', mode);
      vi.resetModules();
      const { createGenericMock } = await import('../src/protocol/mockGeneric');
      const m = createGenericMock('g60', { latencyMs: 0 });
      await m.getDeviceInfo();
      await m.getProtocolVersion();
      m.setSupport('generic');
      expect(() => m.grantGenericWrites(['rgbSleep']), `grantGenericWrites MODE=${mode}`).not.toThrow();
      expect(m.hasGenericGrant, `hasGenericGrant MODE=${mode}`).toBe(true);
      m.endGenericWrites();
      expect(() => m.grantGenericRestore(['rgbSleep'], [], 'restoreLocal'), `grantGenericRestore MODE=${mode}`).not.toThrow();
      expect(m.hasGenericGrant, `hasGenericGrant restore MODE=${mode}`).toBe(true);
      m.endGenericWrites();
    }

    const testEntry: WriteDenyEntry = { all: true, reason: 'testKill', since: '0.3.2' };
    vi.doMock('../src/protocol/constants', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../src/protocol/constants')>();
      return { ...orig, WRITE_DENYLIST: [testEntry] };
    });
    for (const mode of ['production', 'desktop', 'test', 'development'] as const) {
      vi.stubEnv('MODE', mode);
      vi.resetModules();
      const { createGenericMock } = await import('../src/protocol/mockGeneric');
      const { WritesDeniedError } = await import('../src/protocol/client');
      const m = createGenericMock('g60', { latencyMs: 0 });
      await m.getDeviceInfo();
      await m.getProtocolVersion();
      m.setSupport('generic');

      let err1: unknown;
      try { m.grantGenericWrites(['rgbSleep']); } catch (e) { err1 = e; }
      expect(err1, `grantGenericWrites denied MODE=${mode}`).toBeInstanceOf(WritesDeniedError);
      expect((err1 as InstanceType<typeof WritesDeniedError>).entry.reason).toBe('testKill');

      let err2: unknown;
      try { m.grantGenericRestore(['rgbSleep'], [], 'restoreLocal'); } catch (e) { err2 = e; }
      expect(err2, `grantGenericRestore denied MODE=${mode}`).toBeInstanceOf(WritesDeniedError);
      expect((err2 as InstanceType<typeof WritesDeniedError>).entry.reason).toBe('testKill');
    }
  });
});

// ------------------------------------------------------------------ KS3, KS3b–KS3f: Transport's own classification reads & identity-changed mark

describe('KS3 + KS3b–KS3f: lock 1 uses classification reads and marks transport on drift (MW9-15, MW9-16, MW9-17, MW9-18)', () => {
  it('KS3: board entry for mock own board refuses both grants with WritesDeniedError regardless of caller-supplied values (MW9-15)', async () => {
    const denyEntry: WriteDenyEntry = { board: '00f00001', reason: 'killed-board', since: '0.3.2' };
    vi.doMock('../src/protocol/constants', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../src/protocol/constants')>();
      return { ...orig, WRITE_DENYLIST: [denyEntry] };
    });
    vi.resetModules();
    const { createGenericMock } = await import('../src/protocol/mockGeneric');
    const { WritesDeniedError } = await import('../src/protocol/client');

    const m = createGenericMock('g60', { latencyMs: 0 });
    const info = await m.getDeviceInfo();
    await m.getProtocolVersion();
    m.setSupport('generic');

    // Mutating returned info or passing a different board to the grant call cannot bypass lock 1
    (info as { boardIdHex: string }).boardIdHex = '00f00099';
    expect(() => (m.grantGenericWrites as (f: Iterable<string>, extra?: unknown) => void)(['rgbSleep'], { boardIdHex: '00f00099' }))
      .toThrow(WritesDeniedError);
    expect(() => (m.grantGenericRestore as (k: Iterable<string>, p: unknown[], mode: string, src?: unknown) => void)(
      ['rgbSleep'], [], 'restoreLocal', { boardIdHex: '00f00099' },
    )).toThrow(WritesDeniedError);

    // If 01 02 was NOT read before setSupport('generic'), unread board still fails closed
    const mUnread = createGenericMock('g60', { latencyMs: 0 });
    mUnread.setSupport('generic');
    expect(() => mUnread.grantGenericWrites(['rgbSleep'])).toThrow(WritesDeniedError);
  });

  it('KS3b/KS3d–KS3f: second 01 02 with another board or runMode!=0 ends grant, marks transport without closing, blocks all later grants & frames, keeps classification board (MW9-16, MW9-18)', async () => {
    const denyFirst: WriteDenyEntry = { board: '00f00001', reason: 'first-board-denied', since: '0.3.2' };
    // 1. Board entry for first board (00f00001), second 01 02 reports 00f00099 -> GenericIdentityChangedError; lock 1 still sees 00f00001
    vi.doMock('../src/protocol/constants', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../src/protocol/constants')>();
      return { ...orig, WRITE_DENYLIST: [denyFirst] };
    });
    vi.resetModules();
    let modMock = await import('../src/protocol/mockGeneric');
    let modClient = await import('../src/protocol/client');

    const mDenied = modMock.createGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    expect((await mDenied.getDeviceInfo()).boardIdHex).toBe('00f00001');
    await mDenied.getProtocolVersion();
    mDenied.setSupport('generic');

    await expect(mDenied.getDeviceInfo()).rejects.toThrow(modClient.GenericIdentityChangedError);
    expect(mDenied.connected).toBe(true); // transport does not close itself; store closes it (KS3d)
    expect(mDenied.hasGenericGrant).toBe(false);
    // Lock 1 still matches the classification board 00f00001, NOT 00f00099 (kills MW9-16!)
    expect(() => mDenied.grantGenericWrites(['rgbSleep'])).toThrow(modClient.WritesDeniedError);
    expect(() => mDenied.grantGenericRestore(['rgbSleep'], [], 'restoreLocal')).toThrow(modClient.WritesDeniedError);

    // 2. Empty denylist + active grant: second 01 02 reporting another board ends grant, marks transport, blocks BOTH grants & every later frame (01 02 included)
    vi.doMock('../src/protocol/constants', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../src/protocol/constants')>();
      return { ...orig, WRITE_DENYLIST: [] };
    });
    vi.resetModules();
    modMock = await import('../src/protocol/mockGeneric');
    modClient = await import('../src/protocol/client');

    const mActive = modMock.createGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    await mActive.getDeviceInfo();
    await mActive.getProtocolVersion();
    mActive.setSupport('generic');
    await mActive.getRgbSleep();
    mActive.grantGenericWrites(['rgbSleep']);
    expect(mActive.hasGenericGrant).toBe(true);

    let err: unknown;
    try { await mActive.getDeviceInfo(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(modClient.GenericIdentityChangedError);
    expect((err as InstanceType<typeof modClient.GenericIdentityChangedError>).kind).toBe('board');
    expect(mActive.connected).toBe(true);
    expect(mActive.hasGenericGrant).toBe(false);
    expect(mActive.genericStopped).toBeNull(); // v6.10: drift mark is separate from genericStopped
    expect(mActive.runModeSeen).toBeNull();
    expect((mActive as unknown as { boardIdHex?: string }).boardIdHex).toBe('00f00001');
    expect(mActive.support).toBe('generic');
    // Both grantGenericWrites and grantGenericRestore must throw after identity changed (KS3d)
    expect(() => mActive.grantGenericWrites(['rgbSleep'])).toThrow(modClient.GenericIdentityChangedError);
    expect(() => mActive.grantGenericRestore(['rgbSleep'], [], 'restoreLocal')).toThrow(modClient.GenericIdentityChangedError);
    // Every later frame (getActiveProfile, getDeviceInfo, writes, raw) throws GenericIdentityChangedError (not UnsafeCommandError), 0 frames, stats unchanged (KS3e, KS3f a, MW9-19)
    const { UnsafeCommandError } = await import('../src/protocol/safety');
    const framesBefore = mActive.frameLog.length;
    const reqsBefore = mActive.stats.requests;
    const timeoutsBefore = mActive.stats.timeouts;
    let activeProfErr: unknown;
    try { await mActive.getActiveProfile(); } catch (e) { activeProfErr = e; }
    expect(activeProfErr).toBeInstanceOf(modClient.GenericIdentityChangedError);
    expect(activeProfErr).not.toBeInstanceOf(UnsafeCommandError);
    await expect(mActive.getDeviceInfo()).rejects.toThrow(modClient.GenericIdentityChangedError);
    await expect(mActive.setRgbSleep(10)).rejects.toThrow(modClient.GenericIdentityChangedError);
    await expect(mActive.raw([0x01, 0x02])).rejects.toThrow(modClient.GenericIdentityChangedError);
    expect(mActive.frameLog.length).toBe(framesBefore);
    expect(mActive.stats.requests).toBe(reqsBefore);
    expect(mActive.stats.timeouts).toBe(timeoutsBefore);

    // 3. Later 01 02 with runMode = 255: throws GenericIdentityChangedError('runMode'), keeps runModeSeen === null and boardIdHex (KS3e), blocks all later frames with 0 frames & stats unchanged (KS3f a, MW9-19)
    let infoCalls = 0;
    const mBoot = modMock.createGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => {
        if (req[0] === 0x01 && req[1] === 0x02) {
          infoCalls++;
          if (infoCalls >= 2) {
            return [
              0x01, 0x02, 1, 0, 0x00, 0xf0, 0x00, 0x01, 1, 0, 0, 0, 1, 0, 0, 0, 255,
              0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0,
            ];
          }
        }
        return undefined;
      },
    });
    await mBoot.getDeviceInfo();
    await mBoot.getProtocolVersion();
    mBoot.setSupport('generic');
    mBoot.grantGenericWrites(['rgbSleep']);
    let bootErr: unknown;
    try { await mBoot.getDeviceInfo(); } catch (e) { bootErr = e; }
    expect(bootErr).toBeInstanceOf(modClient.GenericIdentityChangedError);
    expect((bootErr as InstanceType<typeof modClient.GenericIdentityChangedError>).kind).toBe('runMode');
    expect(mBoot.runModeSeen).toBeNull(); // KS3e: compare ran before assigning #runModeSeen
    expect((mBoot as unknown as { boardIdHex?: string }).boardIdHex).toBe('00f00001');
    expect(mBoot.support).toBe('generic');
    expect(mBoot.genericStopped).toBeNull();
    expect(mBoot.connected).toBe(true);
    expect(() => mBoot.grantGenericWrites(['rgbSleep'])).toThrow(modClient.GenericIdentityChangedError);
    expect(() => mBoot.grantGenericRestore(['rgbSleep'], [], 'restoreLocal')).toThrow(modClient.GenericIdentityChangedError);
    const bootFramesBefore = mBoot.frameLog.length;
    const bootReqsBefore = mBoot.stats.requests;
    const bootTimeoutsBefore = mBoot.stats.timeouts;
    let bootProfErr: unknown;
    try { await mBoot.getActiveProfile(); } catch (e) { bootProfErr = e; }
    expect(bootProfErr).toBeInstanceOf(modClient.GenericIdentityChangedError);
    expect(bootProfErr).not.toBeInstanceOf(UnsafeCommandError);
    await expect(mBoot.getDeviceInfo()).rejects.toThrow(modClient.GenericIdentityChangedError);
    await expect(mBoot.setRgbSleep(10)).rejects.toThrow(modClient.GenericIdentityChangedError);
    await expect(mBoot.raw([0x01, 0x02])).rejects.toThrow(modClient.GenericIdentityChangedError);
    expect(mBoot.frameLog.length).toBe(bootFramesBefore);
    expect(mBoot.stats.requests).toBe(bootReqsBefore);
    expect(mBoot.stats.timeouts).toBe(bootTimeoutsBefore);

    // 4. Same board & runMode 0 on second 01 02 -> changes nothing, grants & writes still work
    const mSame = modMock.createGenericMock('g60', { latencyMs: 0 });
    await mSame.getDeviceInfo();
    await mSame.getProtocolVersion();
    mSame.setSupport('generic');
    await mSame.getRgbSleep();
    mSame.grantGenericWrites(['rgbSleep']);
    mSame.setGenericBeforeSend(() => {});
    expect((await mSame.getDeviceInfo()).boardIdHex).toBe('00f00001');
    expect(mSame.connected).toBe(true);
    expect(mSame.hasGenericGrant).toBe(true);
    await mSame.setRgbSleep(20);
    expect(await mSame.getRgbSleep()).toBe(20);
  });

  it('KS3c/KS3d–KS3f: second 01 01 with another major.minor ends grant, marks transport without closing, blocks all later grants & frames, keeps classification protocol (MW9-17, MW9-18)', async () => {
    const deny12: WriteDenyEntry = { protocol: '1.2', reason: 'proto-12-denied', since: '0.3.2' };
    // 1. Protocol entry for 1.2 on g12 (1.2.1.0); second 01 01 reports 1.3.0.0 -> GenericIdentityChangedError; lock 1 still sees 1.2
    vi.doMock('../src/protocol/constants', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../src/protocol/constants')>();
      return { ...orig, WRITE_DENYLIST: [deny12] };
    });
    vi.resetModules();
    let modMock = await import('../src/protocol/mockGeneric');
    let modClient = await import('../src/protocol/client');

    const mDenied = modMock.createGenericMock('g12', { latencyMs: 0, quirks: { secondProtocol: '1.3.0.0' } });
    await mDenied.getDeviceInfo();
    expect(await mDenied.getProtocolVersion()).toEqual({ main: 1, sub: 2, hardware: 1, software: 0 });
    mDenied.setSupport('generic');

    await expect(mDenied.getProtocolVersion()).rejects.toThrow(modClient.GenericIdentityChangedError);
    expect(mDenied.connected).toBe(true);
    expect(mDenied.hasGenericGrant).toBe(false);
    // Lock 1 still matches the classification protocol 1.2, NOT 1.3 (kills MW9-17!)
    expect(() => mDenied.grantGenericWrites(['rgbSleep'])).toThrow(modClient.WritesDeniedError);
    expect(() => mDenied.grantGenericRestore(['rgbSleep'], [], 'restoreLocal')).toThrow(modClient.WritesDeniedError);

    // 2. Empty denylist + active grant: second 01 01 changing major.minor ends grant, marks transport, blocks BOTH grants & every later frame
    vi.doMock('../src/protocol/constants', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../src/protocol/constants')>();
      return { ...orig, WRITE_DENYLIST: [] };
    });
    vi.resetModules();
    modMock = await import('../src/protocol/mockGeneric');
    modClient = await import('../src/protocol/client');

    const mActive = modMock.createGenericMock('g12', { latencyMs: 0, quirks: { secondProtocol: '1.3.0.0' } });
    await mActive.getDeviceInfo();
    await mActive.getProtocolVersion();
    mActive.setSupport('generic');
    await mActive.getRgbSleep();
    mActive.grantGenericWrites(['rgbSleep']);

    let err: unknown;
    try { await mActive.getProtocolVersion(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(modClient.GenericIdentityChangedError);
    expect((err as InstanceType<typeof modClient.GenericIdentityChangedError>).kind).toBe('protocol');
    expect(mActive.connected).toBe(true);
    expect(mActive.hasGenericGrant).toBe(false);
    expect(() => mActive.grantGenericWrites(['rgbSleep'])).toThrow(modClient.GenericIdentityChangedError);
    expect(() => mActive.grantGenericRestore(['rgbSleep'], [], 'restoreLocal')).toThrow(modClient.GenericIdentityChangedError);

    const beforeWrite = mActive.frameLog.length;
    await expect(mActive.setRgbSleep(10)).rejects.toThrow(modClient.GenericIdentityChangedError);
    await expect(mActive.getProtocolVersion()).rejects.toThrow(modClient.GenericIdentityChangedError);
    expect(mActive.frameLog.length).toBe(beforeWrite);

    // 3. Same major.minor (e.g. 1.2.9.9 on 1.2.1.0) -> changes nothing, grants & writes still work
    const mSame = modMock.createGenericMock('g12', { latencyMs: 0, quirks: { secondProtocol: '1.2.9.9' } });
    await mSame.getDeviceInfo();
    await mSame.getProtocolVersion();
    mSame.setSupport('generic');
    await mSame.getRgbSleep();
    mSame.grantGenericWrites(['rgbSleep']);
    mSame.setGenericBeforeSend(() => {});
    expect(await mSame.getProtocolVersion()).toEqual({ main: 1, sub: 2, hardware: 9, software: 9 });
    expect(mSame.connected).toBe(true);
    expect(mSame.hasGenericGrant).toBe(true);
    await mSame.setRgbSleep(25);
    expect(await mSame.getRgbSleep()).toBe(25);
  });
});

// ------------------------------------------------------------------ Tab lock (WR13)

describe('Tab lock (WR13): ?forceGeneric keeps the real HIDDevice IDs for the Web Lock (MWR13)', () => {
  it('forced page (PID 0xF0FF) and normal page (PID 0x300D) on the same device share the same lock and the second gets TabLockedError', async () => {
    const heldLocks = new Set<string>();
    const requestedNames: string[] = [];
    const fakeLocks = {
      async request(name: string, _opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<void> | void) {
        requestedNames.push(name);
        if (heldLocks.has(name)) {
          await cb(null);
          return;
        }
        heldLocks.add(name);
        try {
          await cb({ name });
        } finally {
          heldLocks.delete(name);
        }
      },
    };

    const devA = fakeAe64Device();
    const devB = fakeAe64Device();

    vi.stubEnv('MODE', 'development');
    window.history.replaceState({}, '', '/?forceGeneric');
    vi.stubGlobal('navigator', {
      locks: fakeLocks,
      hid: {
        requestDevice: async () => [devA],
        getDevices: async () => [devA],
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
    vi.resetModules();
    const tab1Hid = await import('../src/protocol/hid');
    const t1 = await tab1Hid.connectHid();
    expect(t1.identity.productId).toBe(0xf0ff);

    window.history.replaceState({}, '', '/');
    vi.stubGlobal('navigator', {
      locks: fakeLocks,
      hid: {
        requestDevice: async () => [devB],
        getDevices: async () => [devB],
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
    vi.resetModules();
    const tab2Hid = await import('../src/protocol/hid');
    const tab2Lock = await import('../src/protocol/tabLock');
    await expect(tab2Hid.connectHid()).rejects.toThrow(tab2Lock.TabLockedError);
    expect(devB.opens).toBe(0);

    expect(requestedNames.every((n) => n === 'ae64-hid-1ca6-300d')).toBe(true);

    await t1.close();
  });
});
