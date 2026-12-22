import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopShell } from '../src/data/desktopClose';
import { listKeyboards, readKeyboard } from '../src/kbi/desktop';
import { buildReport, reportFile } from '../src/kbi/report';
import { cleanText } from '../src/kbi/sanitize';
import { saveFile } from '../src/kbi/save';
import { KBI_SCHEMA } from '../src/kbi/types';
import type { KbiCollection, KbiHid, KbiInterface, KbiVerdict } from '../src/kbi/types';
import { kbiVerdict } from '../src/kbi/verdict';
import verdictFixtures from './fixtures/kbi-verdict.json';
import { FAKE_CONTAINER_MARKER, FAKE_PATH_MARKER, FAKE_SERIAL_MARKER } from './kbi-fakes';

interface VerdictFixture {
  name: string;
  vendorId: number;
  hid: KbiHid;
  collections: { usagePage: number; usage: number }[];
  verdict: KbiVerdict;
}

describe('cleanText (sanitize.ts)', () => {
  it('handles non-strings and non-positive limits', () => {
    expect(cleanText(null, 80)).toBe('');
    expect(cleanText(undefined, 80)).toBe('');
    expect(cleanText(12345, 80)).toBe('');
    expect(cleanText('hello', 0)).toBe('');
    expect(cleanText('hello', -5)).toBe('');
  });

  it('cuts 10 000 character strings cleanly and trims after cut', () => {
    const long = 'a'.repeat(10_000);
    expect(cleanText(long, 128)).toBe('a'.repeat(128));
    expect(cleanText('hello world', 6)).toBe('hello');
  });

  it('strips NUL, ESC sequences, C0/C1 controls, DEL, bidi/invisible marks, and tag characters', () => {
    expect(cleanText('AE\x0064\x07\x1b[31mMax\x7f\u0085\u009f', 80)).toBe('AE64[31mMax');
    const bidi = 'A\u200B\u200E\u200FB\u2028\u202A\u202EC\u2060\u2066\u206FD\uFEFF\u061C\u180EE\uFFF9\uFFFB';
    expect(cleanText(bidi, 80)).toBe('ABCDE');
    const tags = `ok\u{E0000}\u{E0041}\u{E007F}done`;
    expect(cleanText(tags, 80)).toBe('okdone');
  });

  it('leaves HTML as plain text without escaping or stripping tags', () => {
    const html = '<script>alert("xss")</script> & <b>bold</b>';
    expect(cleanText(html, 200)).toBe(html);
  });

  it('removes lone surrogates and never splits a valid surrogate pair when cutting', () => {
    expect(cleanText('a\uD800b\uDC00c\uDC00\uD800d', 80)).toBe('abcd');
    // High surrogate separated from low surrogate by NUL must NOT fuse into a valid pair.
    expect(cleanText('x\uD83D\x00\uDE00y', 80)).toBe('xy');
    // Valid emoji (2 UTF-16 code units) kept when fitting, dropped completely if cutting would split it.
    expect(cleanText('ab😀cd', 4)).toBe('ab😀');
    expect(cleanText('ab😀cd', 3)).toBe('ab');
    expect(cleanText('😀', 1)).toBe('');
  });

  it('collapses whitespace runs into a single ASCII space and trims', () => {
    expect(cleanText('  Everglide   \u00a0\u3000  AE64   Max  ', 80)).toBe('Everglide AE64 Max');
  });
});

describe('kbiVerdict (verdict.ts + shared fixture)', () => {
  const cases = verdictFixtures as VerdictFixture[];

  it('has fixture coverage for every verdict value', () => {
    const seen = new Set(cases.map((c) => c.verdict));
    expect([...seen].sort()).toEqual(['none', 'platform', 'platform-new', 'receiver', 'unknown', 'vendor', 'via']);
  });

  for (const tc of cases) {
    it(`verdict fixture: ${tc.name}`, () => {
      expect(kbiVerdict(tc.vendorId, tc.hid, tc.collections)).toBe(tc.verdict);
    });
  }
});

describe('buildReport and reportFile (report.ts)', () => {
  it('builds a clean sorted report, strips marker fields, and formats filename with local time', () => {
    const now = new Date(2026, 11, 22, 9, 5, 30);
    const deviceWithExtras = {
      vendorId: 0x1ca6,
      productId: 0x00ab,
      maker: '  Everglide\x00\u202E  ',
      product: '<b>AE64 Max</b>',
      deviceVersion: '1.2.3',
      usbVersion: '2.0.0',
      serialNumber: FAKE_SERIAL_MARKER,
      devicePath: FAKE_PATH_MARKER,
      containerId: FAKE_CONTAINER_MARKER,
    };

    const report = buildReport({
      source: 'web',
      device: deviceWithExtras,
      interfaces: [
        { number: 2, class: 3, subclass: 0, protocol: 0, endpoints: [{ direction: 'out', type: 'interrupt', packetSize: 64 }] },
        { number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [{ direction: 'in', type: 'interrupt', packetSize: 8 }] },
      ],
      hid: 'read',
      collections: [
        {
          usagePage: 0xffb0,
          usage: 0x01,
          inputs: [{ id: 2, bytes: 32 }, { id: 0, bytes: 64 }],
          outputs: [{ id: 0, bytes: 64 }],
          features: [],
        },
        {
          usagePage: 0x000c,
          usage: 0x01,
          inputs: [{ id: 1, bytes: 4 }],
          outputs: [],
          features: [],
        },
      ],
      model: '  AE64 Max\x1b[31m  ',
      software: 'https://example.test/driver',
      now,
    });

    expect(report.schema).toBe(KBI_SCHEMA);
    expect(report.app).toMatch(/^[0-9A-Za-z.+-]+$/);
    expect(report.source).toBe('web');
    expect(report.createdAt).toBe(now.toISOString());
    expect(report.device).toEqual({
      vendorId: 0x1ca6,
      productId: 0x00ab,
      maker: 'Everglide',
      product: '<b>AE64 Max</b>',
      deviceVersion: '1.2.3',
      usbVersion: '2.0.0',
    });
    expect(report.interfaces.map((i) => i.number)).toEqual([0, 2]);
    expect(report.collections.map((c) => c.usagePage)).toEqual([0x000c, 0xffb0]);
    expect(report.collections[1].inputs).toEqual([{ id: 0, bytes: 64 }, { id: 2, bytes: 32 }]);
    expect(report.verdict).toBe('platform');
    expect(report.user).toEqual({ model: 'AE64 Max[31m', software: 'https://example.test/driver' });

    const file = reportFile(report);
    expect(file.name).toBe('everdriver-info-1CA6-00AB-20261222-0905.json');
    expect(JSON.parse(file.body)).toEqual(report);
    expect(file.body).not.toContain(FAKE_SERIAL_MARKER);
    expect(file.body).not.toContain(FAKE_PATH_MARKER);
    expect(file.body).not.toContain(FAKE_CONTAINER_MARKER);
  });

  it('forces empty collections when hid is skipped or empty', () => {
    const base = {
      source: 'web' as const,
      device: { vendorId: 0x1ca6, productId: 0x300d, maker: '', product: '', deviceVersion: '1.0.0', usbVersion: null },
      interfaces: [],
      collections: [{ usagePage: 0xffb0, usage: 1, inputs: [], outputs: [], features: [] }],
      model: '',
      software: '',
    };
    const skipped = buildReport({ ...base, hid: 'skipped' });
    expect(skipped.collections).toEqual([]);
    expect(skipped.verdict).toBe('unknown');

    const empty = buildReport({ ...base, hid: 'empty' });
    expect(empty.collections).toEqual([]);
    expect(empty.verdict).toBe('none');
  });

  it.each([
    { label: '3-byte UTF-8 characters', text: '键'.repeat(10_000) },
    { label: 'quotes and backslashes (doubled in JSON)', text: '"\\'.repeat(5_000) },
  ])('caps maximal reports ($label) with longest values everywhere under 32768 UTF-8 bytes (C-4)', ({ text }) => {
    const interfaces: KbiInterface[] = Array.from({ length: 40 }, (_, idx) => ({
      number: 255 - idx,
      class: 255,
      subclass: 255,
      protocol: 255,
      endpoints: Array.from({ length: 4 }, () => ({
        direction: 'out' as const,
        type: 'isochronous' as const,
        packetSize: 65535,
      })),
    }));

    // 65 collections (> 64 cap) with 9 report entries each (> 512 cap), all 3-digit ids and distinct 5-digit byte sizes.
    // First collection triggers the longest verdict ('platform-new', 12 chars); all others use 65535 usagePage/usage.
    let sizeCounter = 0;
    const makeSizes = (baseId: number) =>
      Array.from({ length: 3 }, (_, r) => ({ id: baseId + r, bytes: 65535 - sizeCounter++ }));
    const collections: KbiCollection[] = Array.from({ length: 70 }, (_, idx) => ({
      usagePage: idx === 0 ? 0xffb0 : 65535,
      usage: idx === 0 ? 1 : 65535,
      inputs: makeSizes(240),
      outputs: makeSizes(245),
      features: makeSizes(250),
    }));

    const report = buildReport({
      source: 'desktop',
      device: {
        vendorId: 65535,
        productId: 65535,
        maker: text,
        product: text,
        deviceVersion: '255.15.15',
        usbVersion: '255.15.15',
      },
      interfaces,
      hid: 'full',
      collections,
      model: text,
      software: text,
      now: new Date('2026-12-22T12:34:56.789Z'),
    });

    expect(report.device.maker.length).toBe(128);
    expect(report.device.product.length).toBe(128);
    expect(report.user.model.length).toBe(80);
    expect(report.user.software.length).toBe(200);
    expect(report.verdict).toBe('platform-new');
    expect(report.interfaces.length).toBe(32);
    expect(report.interfaces.every((i) => i.number >= 216 && i.number <= 255)).toBe(true);
    const totalEndpoints = report.interfaces.reduce((sum, i) => sum + i.endpoints.length, 0);
    expect(totalEndpoints).toBe(64);
    expect(report.collections.length).toBe(64);
    const allSizes = report.collections.flatMap((c) => [...c.inputs, ...c.outputs, ...c.features]);
    expect(allSizes.length).toBe(512);
    expect(new Set(allSizes.map((s) => s.bytes)).size).toBe(512);

    // Also test with the maximum 64-char app version and longest os string ('windows').
    const maxed = { ...report, app: '0.0.0+'.padEnd(64, 'a'), os: 'windows' as const };
    const { body } = reportFile(maxed);
    expect(JSON.parse(body)).toEqual(maxed);
    expect(new TextEncoder().encode(body).length).toBeLessThan(32768);
  });
});

describe('saveFile (save.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('downloads exact body with given file name and revokes object URL', async () => {
    let capturedBlob: Blob | null = null;
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      capturedBlob = b as Blob;
      return 'blob:kbi-test';
    });
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    const body = '{"schema":"kbi/1"}';
    saveFile('everdriver-info-1CA6-300D-20261222-1015.json', body);

    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrl).toHaveBeenCalledWith('blob:kbi-test');
    expect(capturedBlob).not.toBeNull();
    expect(capturedBlob!.type).toBe('application/json');
    expect(await capturedBlob!.text()).toBe(body);
  });
});

describe('desktop adapter (desktop.ts)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const sampleShellRead = {
    device: {
      vendorId: 0x1ca6,
      productId: 0x300d,
      maker: 'Everglide\u202E',
      product: 'AE64 Max',
      deviceVersion: '1.0.0',
      usbVersion: null,
      serialNumber: FAKE_SERIAL_MARKER,
    },
    interfaces: [{ number: 1, class: 3, subclass: 0, protocol: 0, endpoints: [], devicePath: FAKE_PATH_MARKER }],
    collections: [{ usagePage: 0xffb0, usage: 1, inputs: [{ id: 0, bytes: 64 }], outputs: [], features: [] }],
    containerId: FAKE_CONTAINER_MARKER,
  };

  it('returns empty list and rejects readKeyboard with Error(failed) when desktop shell is absent', async () => {
    vi.spyOn(desktopShell, 'get').mockReturnValue(null);
    expect(await listKeyboards()).toEqual([]);
    await expect(readKeyboard('k1')).rejects.toThrow(new Error('failed'));
  });

  it('sorts mouse/receiver/dongle entries last and sanitizes names in listKeyboards', async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd !== 'kbi_list') throw new Error('unexpected cmd');
      return [
        { id: 'k1', vendorId: 0x373b, productId: 0x11fe, name: '2.4G Wireless Receiver' },
        { id: 'k2', vendorId: 0x3434, productId: 0x0123, name: 'Keychron Q1\x00' },
        { id: 'k3', vendorId: 0x046d, productId: 0xc547, name: 'Gaming Mouse' },
        { id: 'k4', vendorId: 0x1ca6, productId: 0x300d, name: 'AE64 Max' },
        { id: 'k5', vendorId: 0x1234, productId: 0x5678, name: 'SuperDongle' },
      ];
    });
    vi.spyOn(desktopShell, 'get').mockReturnValue({ invoke });

    const list = await listKeyboards();
    expect(list.map((x) => x.name)).toEqual([
      'AE64 Max',
      'Keychron Q1',
      '2.4G Wireless Receiver',
      'Gaming Mouse',
      'SuperDongle',
    ]);
  });

  it('reads a keyboard via kbi_read, strips extra markers, and normalizes shell error strings to Error', async () => {
    const invoke = vi.fn(async (_cmd: string, args?: Record<string, unknown>) => {
      if (args?.id === 'k1') return sampleShellRead;
      if (args?.id === 'k-unknown') throw 'unknown-device';
      if (args?.id === 'k-unplugged') throw 'unplugged';
      if (args?.id === 'k-failed') throw 'failed';
      throw 'some unexpected rust panic';
    });
    vi.spyOn(desktopShell, 'get').mockReturnValue({ invoke });

    const picked = await readKeyboard('k1');
    expect(invoke).toHaveBeenCalledWith('kbi_read', { id: 'k1' });
    expect(picked.device.maker).toBe('Everglide');
    const json = JSON.stringify(picked);
    expect(json).not.toContain(FAKE_SERIAL_MARKER);
    expect(json).not.toContain(FAKE_PATH_MARKER);
    expect(json).not.toContain(FAKE_CONTAINER_MARKER);

    for (const [id, expected] of [
      ['k-unknown', 'unknown-device'],
      ['k-unplugged', 'unplugged'],
      ['k-failed', 'failed'],
      ['k-other', 'failed'],
    ] as const) {
      const err = await readKeyboard(id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(expected);
    }
  });

  it('rejects with Error(failed) after 10 s, rejects concurrent calls with Error(busy), drops late resolve, then recovers (C-5)', async () => {
    vi.useFakeTimers();
    let resolveLate!: (v: unknown) => void;
    const invoke = vi
      .fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise((r) => { resolveLate = r; }))
      .mockResolvedValueOnce(sampleShellRead);
    vi.spyOn(desktopShell, 'get').mockReturnValue({ invoke });

    const first = readKeyboard('k1');
    // Attach rejection handler before advancing timers so Vitest never sees a transient unhandled rejection.
    const firstErr = first.catch((e: unknown) => e);

    // Concurrent call before timeout does not invoke shell again.
    const busyBefore = await readKeyboard('k2').catch((e: unknown) => e);
    expect(busyBefore).toBeInstanceOf(Error);
    expect((busyBefore as Error).message).toBe('busy');
    expect(invoke).toHaveBeenCalledTimes(1);

    // Default 10 s timeout fires -> rejects with Error('failed').
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await firstErr;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('failed');

    // Shell call still has not settled -> new call still rejects with Error('busy') without invoking shell.
    const busyAfterTimeout = await readKeyboard('k3').catch((e: unknown) => e);
    expect(busyAfterTimeout).toBeInstanceOf(Error);
    expect((busyAfterTimeout as Error).message).toBe('busy');
    expect(invoke).toHaveBeenCalledTimes(1);

    // Late answer settles and is dropped cleanly; reads work again afterward.
    resolveLate(sampleShellRead);
    await Promise.resolve();
    const recovered = await readKeyboard('k4');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(recovered.device.vendorId).toBe(0x1ca6);
  });

  it('drops a late rejection after timeout without an unhandled rejection and allows subsequent reads (C-5)', async () => {
    vi.useFakeTimers();
    let rejectLate!: (e: unknown) => void;
    const invoke = vi
      .fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise((_r, rej) => { rejectLate = rej; }))
      .mockResolvedValueOnce(sampleShellRead);
    vi.spyOn(desktopShell, 'get').mockReturnValue({ invoke });

    const firstErr = readKeyboard('k1', { timeoutMs: 2_000 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_000);
    const err = await firstErr;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('failed');

    // Late rejection must not cause an unhandled rejection and must clear the busy guard.
    rejectLate('unplugged');
    await Promise.resolve();
    const recovered = await readKeyboard('k2');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(recovered.device.productId).toBe(0x300d);
  });
});

describe('source safety guard (src/kbi)', () => {
  const kbiDir = path.resolve('src/kbi');
  const files = fs.readdirSync(kbiDir).filter((f) => f.endsWith('.ts'));

  it('contains no forbidden device call names or serialNumber anywhere in src/kbi', () => {
    expect(files.length).toBeGreaterThan(0);

    const alwaysForbidden = [
      /\bopen\b/,
      /\bclaimInterface\b/,
      /\bselectConfiguration\b/,
      /\breset\b/,
      /\bcontrolTransfer\w*\b/,
      /\btransfer\w*\b/,
      /\bisochronousTransfer\w*\b/,
      /\bsendFeatureReport\b/,
      /\breceiveFeatureReport\b/,
      /\bserialNumber\b/,
    ];

    for (const file of files) {
      const src = fs.readFileSync(path.join(kbiDir, file), 'utf8');
      for (const re of alwaysForbidden) {
        expect(src, `${file} matched ${re}`).not.toMatch(re);
      }
      if (file === 'send.ts') {
        // send.ts exports the HTTP helper sendReport; it must never invoke .sendReport on a device.
        expect(src, `${file} must not access .sendReport`).not.toMatch(/\.\s*sendReport\b|['"]sendReport['"]/);
      } else {
        expect(src, `${file} must not name sendReport`).not.toMatch(/\bsendReport\b/);
      }
    }
  });

  it('imports no Vue, Pinia, stores, or protocol barrel in src/kbi', () => {
    for (const file of files) {
      const src = fs.readFileSync(path.join(kbiDir, file), 'utf8');
      expect(src, `${file} imports vue/pinia/stores`).not.toMatch(/from\s+['"](?:vue|pinia|\.\.\/stores)/);
      expect(src, `${file} imports protocol barrel`).not.toMatch(/from\s+['"]\.\.\/protocol['"]/);
    }
  });
});
