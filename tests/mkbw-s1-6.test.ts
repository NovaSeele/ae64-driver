// MKB-W step 2 Phase A — S1-6 (addressFailureKey, hasAddressFailure) and BaseTransport.identityChanged getter.
// Covers DESIGN v6.11 §14.7, §14.15, §20 S1-6.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { MockTransport, createGenericMock } from '../src/protocol';
import { GenericIdentityChangedError, addressFailureKey } from '../src/protocol/client';
import { le16 } from '../src/protocol/codec';
import type { DemoSeed } from '../src/protocol/mock';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('S1-6: addressFailureKey and BaseTransport.hasAddressFailure (DESIGN v6.11 §14.7)', () => {
  it('formats all five DESIGN v6.11 §14.7 keys as two lowercase hex digits per byte', () => {
    expect(addressFailureKey([0x02, 0x03, 0x00])).toBe('02 03 00');
    expect(addressFailureKey([0x02, 0x08, 0x00])).toBe('02 08 00');
    expect(addressFailureKey([0x02, 0x0c, 0x00])).toBe('02 0c 00');
    expect(addressFailureKey([0x03, 0x05, 3])).toBe('03 05 03');
    expect(addressFailureKey([0x03, 0x06, 0x0a, 2])).toBe('03 06 0a 02');
    // Row 10 vs 0x10 (16) must produce distinct two-digit hex keys
    expect(addressFailureKey([0x03, 0x05, 10])).toBe('03 05 0a');
    expect(addressFailureKey([0x03, 0x05, 0x10])).toBe('03 05 10');
  });

  it('a 03 05 failure on row 10 is found by hasAddressFailure([0x03, 0x05, 10]) and by no other row 0–16', async () => {
    const mock = createGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => {
        if (req[0] === 0x03 && req[1] === 0x05 && req[2] === 10) {
          return [0x03, 0x05, 2, 0x04, 0x00]; // wrong row byte
        }
        return undefined;
      },
    });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');

    // Bypass frameOptions row 0-5 limit only to test row 10 encoding on the transport directly.
    vi.spyOn(mock as unknown as { frameOptions(): unknown }, 'frameOptions').mockReturnValue(undefined);
    const requestSpy = vi.spyOn(mock as unknown as { request(p: number[]): Promise<Uint8Array> }, 'request')
      .mockResolvedValueOnce(new Uint8Array([0x03, 0x05, 2, 0x04, 0x00]));

    await mock.getLayoutStyle(10);
    expect(requestSpy).toHaveBeenCalledWith([0x03, 0x05, 10]);

    expect(mock.addressFailures.has('03 05 0a')).toBe(true);
    expect(mock.addressFailures.has('03 05 10')).toBe(false);
    expect(mock.hasAddressFailure([0x03, 0x05, 10])).toBe(true);
    for (let r = 0; r <= 16; r++) {
      if (r === 10) continue;
      expect(mock.hasAddressFailure([0x03, 0x05, r]), `row=${r}`).toBe(false);
    }
  });

  it('populates addressFailures with exact DESIGN strings and matches hasAddressFailure for all five WR1b reads', async () => {
    const mock = createGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => {
        if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x00) return [0x02, 0x03, 0x01, 4];
        if (req[0] === 0x02 && req[1] === 0x08 && req[2] === 0x00) return [0x02, 0x08, 0x01, 1, 0, 12, 6, 15];
        if (req[0] === 0x02 && req[1] === 0x0c && req[2] === 0x00) return [0x02, 0x0c, 0x01, 1, 1];
        if (req[0] === 0x03 && req[1] === 0x05 && req[2] === 3) return [0x03, 0x05, 2, 0x04, 0x00];
        if (req[0] === 0x03 && req[1] === 0x06 && req[2] === 0x0a && req[3] === 2) return [0x03, 0x06, 0x0b, 2, ...le16(0x04)];
        return undefined;
      },
    });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');

    await mock.getProfileCount();
    await mock.getLightingAreas();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(3);
    // 03 06 x=0x0a, row=2: system=0, layer=10? x = (system<<4)|layer -> system=0, layer=0x0a -> bypass checkFrame layer<=3 only if needed;
    // Wait: system=0, layer=2 gives x=0x02; system=1, layer=2 gives x=0x12. Let's test real valid (system=0, layer=2, row=2) -> x=0x02 AND exact DESIGN example (0x0a, 2) via addressFailureKey!
    mock.setReplyOverride((req) => {
      if (req[0] === 0x03 && req[1] === 0x06 && req[2] === 0x02 && req[3] === 2) return [0x03, 0x06, 0x03, 2, ...le16(0x04)];
      return undefined;
    });
    await mock.getDefaultKeymapRow(0, 2, 2);

    expect(mock.hasAddressFailure([0x02, 0x03, 0x00])).toBe(true);
    expect(mock.hasAddressFailure([0x02, 0x08, 0x00])).toBe(true);
    expect(mock.hasAddressFailure([0x02, 0x0c, 0x00])).toBe(true);
    expect(mock.hasAddressFailure([0x03, 0x05, 3])).toBe(true);
    expect(mock.hasAddressFailure([0x03, 0x06, 0x02, 2])).toBe(true);
    expect(mock.hasAddressFailure([0x03, 0x05, 2])).toBe(false);
    expect(mock.hasAddressFailure([0x03, 0x06, 0x02, 1])).toBe(false);

    expect([...mock.addressFailures].sort()).toEqual([
      '02 03 00',
      '02 08 00',
      '02 0c 00',
      '03 05 03',
      '03 06 02 02',
    ]);
  });

  it('exposes read-only boolean identityChanged: false on AE64/demo and before drift, true after board/runMode/protocol drift (KS3g a)', async () => {
    for (const seed of ['max', 'pro', 'pro-xinput'] as DemoSeed[]) {
      const ae = new MockTransport({ seed, latencyMs: 0 });
      expect(ae.identityChanged, `${seed} before 01 02`).toBe(false);
      await ae.getDeviceInfo();
      await ae.getProtocolVersion();
      expect(ae.identityChanged, `${seed} after reads`).toBe(false);
    }

    const mBoard = createGenericMock('g60', { latencyMs: 0, quirks: { secondBoard: '00f00099' } });
    await mBoard.getDeviceInfo();
    await mBoard.getProtocolVersion();
    mBoard.setSupport('generic');
    expect(mBoard.identityChanged).toBe(false);
    await expect(mBoard.getDeviceInfo()).rejects.toThrow(GenericIdentityChangedError);
    expect(mBoard.identityChanged).toBe(true);

    let infoReads = 0;
    const mRunMode = createGenericMock('g60', {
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
    await mRunMode.getDeviceInfo();
    await mRunMode.getProtocolVersion();
    mRunMode.setSupport('generic');
    expect(mRunMode.identityChanged).toBe(false);
    await expect(mRunMode.getDeviceInfo()).rejects.toThrow(GenericIdentityChangedError);
    expect(mRunMode.identityChanged).toBe(true);

    const mProto = createGenericMock('g12', { latencyMs: 0, quirks: { secondProtocol: '1.3.0.0' } });
    await mProto.getDeviceInfo();
    await mProto.getProtocolVersion();
    mProto.setSupport('generic');
    expect(mProto.identityChanged).toBe(false);
    await expect(mProto.getProtocolVersion()).rejects.toThrow(GenericIdentityChangedError);
    expect(mProto.identityChanged).toBe(true);
  });
});
