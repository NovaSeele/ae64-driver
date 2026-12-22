// SWL step 3: sendSwitchData transport, 32 KB trimming, privacy, error mapping, once-per-browser and concurrent dedup.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SWL_MAX_SEND_BYTES,
  SWL_SENT_KEY,
  buildSwitchPayload,
  sendSwitchData,
  switchEndpointUrl,
  wasSwitchDataSent,
} from '../src/swl/send';
import {
  SWL_GROUP_MAX, SWL_LIST_SCHEMA, SWL_MAX_STORES, SWL_MAX_STORE_KEYS, SWL_NAME_MAX, SWL_SHAPE_SCHEMA, SWL_STORE_KEY_MAX,
} from '../src/swl/types';
import { validateSwitchReport } from '../server/keyboard-info/lib/validate.mjs';
import type { ParsedSwlList, ParsedSwlShape } from '../src/swl/types';

function mockResponse(status: number, body: string): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: vi.fn(async () => body),
  } as unknown as Response;
}

const sampleList: ParsedSwlList = {
  kind: 'list',
  board: '0030000b',
  from: 'hub.xsyd.top',
  listKind: 'v2',
  token: 'secret-token-must-never-be-sent-0123',
  rows: [
    { id: 4112, rangeUm: 3430, coefficient: 22800, name: '磁玉轴', group: 'GATERON', color: '#dbfdcd' },
  ],
};

const sampleShape: ParsedSwlShape = {
  kind: 'shape',
  board: '0030000c',
  from: 'other.maker.example',
  token: 'secret-token-must-never-be-sent-4567',
  names: Object.assign(Object.create(null), { performance: ['axisList'], device: ['info'] }),
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('buildSwitchPayload & 32 KB limit (send.ts)', () => {
  it('builds exact list and shape bodies without token or serial', () => {
    const fixedDate = new Date('2026-12-23T01:02:03.000Z');
    const listBody = buildSwitchPayload(sampleList, { app: '0.4.0', vidPid: '1CA6:300B', now: fixedDate })!;
    expect(listBody).not.toContain(sampleList.token);
    expect(JSON.parse(listBody)).toEqual({
      schema: SWL_LIST_SCHEMA,
      app: '0.4.0',
      source: 'web',
      createdAt: '2026-12-23T01:02:03.000Z',
      board: '0030000b',
      vidPid: '1ca6:300b',
      kind: 'v2',
      from: 'hub.xsyd.top',
      rows: [[4112, 3430, 22800, '磁玉轴', 'GATERON', '#dbfdcd']],
    });

    const shapeBody = buildSwitchPayload(sampleShape, { app: '0.4.0', now: fixedDate })!;
    expect(shapeBody).not.toContain(sampleShape.token);
    expect(JSON.parse(shapeBody)).toEqual({
      schema: SWL_SHAPE_SCHEMA,
      app: '0.4.0',
      source: 'web',
      createdAt: '2026-12-23T01:02:03.000Z',
      board: '0030000c',
      vidPid: null,
      kind: '',
      from: 'other.maker.example',
      names: { device: ['info'], performance: ['axisList'] },
    });
  });

  it('the service takes what the app builds, at the largest sizes the app lets through', () => {
    const accepted = (p: ParsedSwlList | ParsedSwlShape) => validateSwitchReport(JSON.parse(buildSwitchPayload(p)!)).ok;
    const row = { id: 65535, rangeUm: 0, coefficient: 65535, name: 'n'.repeat(SWL_NAME_MAX), group: 'g'.repeat(SWL_GROUP_MAX), color: '#dbfdcd' };
    expect(accepted(sampleList)).toBe(true);
    expect(accepted(sampleShape)).toBe(true);
    expect(accepted({ ...sampleList, from: '', rows: Array.from({ length: 200 }, () => row) })).toBe(true);
    expect(accepted({ ...sampleList, from: 'maker.example:8443' })).toBe(true);
    expect(accepted({ ...sampleList, from: '[::1]:8443' })).toBe(true);
    const names: Record<string, string[]> = Object.create(null);
    for (let i = 0; i < SWL_MAX_STORES; i++) names[`s${i}`] = Array.from({ length: SWL_MAX_STORE_KEYS }, (_, k) => `f${k}`);
    names.s0 = ['k'.repeat(SWL_STORE_KEY_MAX)];
    expect(accepted({ ...sampleShape, names })).toBe(true);
  });

  it('drops colours first, then groups to fit within 32 KB', () => {
    // 400 rows sized so full > 32 KB, without colours <= 32 KB
    const needDropColor: ParsedSwlList = {
      ...sampleList,
      rows: Array.from({ length: 400 }, (_, i) => ({
        id: 0x1000 + i,
        rangeUm: 3400,
        coefficient: 20000,
        name: `SwitchName_${String(i).padStart(3, '0')}_${'a'.repeat(30)}`.slice(0, 40),
        group: 'GATERON_GRP',
        color: '#aabbcc',
      })),
    };
    const bodyNoColor = buildSwitchPayload(needDropColor, { app: '0.4.0' })!;
    expect(new TextEncoder().encode(bodyNoColor).byteLength).toBeLessThanOrEqual(SWL_MAX_SEND_BYTES);
    const parsedNoColor = JSON.parse(bodyNoColor) as { rows: [number, number, number, string, string, string][] };
    expect(parsedNoColor.rows).toHaveLength(400);
    expect(parsedNoColor.rows.every((r) => r[5] === '')).toBe(true); // colours dropped
    expect(parsedNoColor.rows.every((r) => r[4] === 'GATERON_GRP')).toBe(true); // groups kept

    // 400 rows sized so even without colours > 32 KB, without colours & groups <= 32 KB
    const needDropGroup: ParsedSwlList = {
      ...sampleList,
      rows: Array.from({ length: 400 }, (_, i) => ({
        id: 0x1000 + i,
        rangeUm: 3400,
        coefficient: 20000,
        name: `SwitchName_${String(i).padStart(3, '0')}_${'b'.repeat(30)}`.slice(0, 40),
        group: 'VERY_LONG_SWITCH_GROUP_NAME_0123456789AB',
        color: '#aabbcc',
      })),
    };
    const bodyNoGroup = buildSwitchPayload(needDropGroup, { app: '0.4.0' })!;
    expect(new TextEncoder().encode(bodyNoGroup).byteLength).toBeLessThanOrEqual(SWL_MAX_SEND_BYTES);
    const parsedNoGroup = JSON.parse(bodyNoGroup) as { rows: [number, number, number, string, string, string][] };
    expect(parsedNoGroup.rows.every((r) => r[5] === '')).toBe(true);
    expect(parsedNoGroup.rows.every((r) => r[4] === '')).toBe(true);
  });
});

describe('sendSwitchData (transport, status mapping, dedup)', () => {
  it('posts to /api/keyboard-info on web and production origin on desktop with security fetch options', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockResponse(200, JSON.stringify({ ok: true })),
    );

    const res = await sendSwitchData(sampleList, { app: '0.4.0' });
    expect(res).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/keyboard-info');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init?.credentials).toBe('omit');
    expect(init?.referrerPolicy).toBe('no-referrer');
    expect(init?.cache).toBe('no-store');
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(String(init?.body)).not.toContain(sampleList.token);

    // Desktop build
    vi.stubGlobal('__DESKTOP__', true);
    expect(switchEndpointUrl()).toBe('https://everdriver.novaseele.com/api/keyboard-info');
    localStorage.clear();
    fetchSpy.mockResolvedValueOnce(mockResponse(200, JSON.stringify({ ok: true })));
    const deskRes = await sendSwitchData(sampleShape, { app: '0.4.0' });
    expect(deskRes).toEqual({ ok: true });
    expect(fetchSpy.mock.calls[1][0]).toBe('https://everdriver.novaseele.com/api/keyboard-info');
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)).source).toBe('desktop');
  });

  it('maps 429 -> limit, 5xx/400/bad-200 -> server, 408/504 -> timeout, network error -> offline; writes sent hash only after OK', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    fetchSpy.mockResolvedValueOnce(mockResponse(429, '{"ok":false}'));
    expect(await sendSwitchData(sampleList, { app: '0.4.0' })).toEqual({ ok: false, why: 'limit' });
    expect(wasSwitchDataSent(sampleList)).toBe(false);

    for (const status of [500, 502, 503, 400, 413]) {
      fetchSpy.mockResolvedValueOnce(mockResponse(status, '{"ok":false}'));
      expect(await sendSwitchData(sampleList, { app: '0.4.0' }), String(status)).toEqual({ ok: false, why: 'server' });
      expect(wasSwitchDataSent(sampleList)).toBe(false);
    }

    // 200 with HTML or ok:false is NOT ok
    fetchSpy.mockResolvedValueOnce(mockResponse(200, '<html>OK</html>'));
    expect(await sendSwitchData(sampleList, { app: '0.4.0' })).toEqual({ ok: false, why: 'server' });
    fetchSpy.mockResolvedValueOnce(mockResponse(200, '{"ok":false}'));
    expect(await sendSwitchData(sampleList, { app: '0.4.0' })).toEqual({ ok: false, why: 'server' });
    expect(wasSwitchDataSent(sampleList)).toBe(false);

    // 408 and 504 -> timeout
    fetchSpy.mockResolvedValueOnce(mockResponse(408, ''));
    expect(await sendSwitchData(sampleList, { app: '0.4.0' })).toEqual({ ok: false, why: 'timeout' });
    fetchSpy.mockResolvedValueOnce(mockResponse(504, ''));
    expect(await sendSwitchData(sampleList, { app: '0.4.0' })).toEqual({ ok: false, why: 'timeout' });

    // Offline / network failure
    fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await sendSwitchData(sampleList, { app: '0.4.0' })).toEqual({ ok: false, why: 'offline' });
    expect(localStorage.getItem(SWL_SENT_KEY)).toBeNull();
  });

  it('times out when fetch hangs or response body hangs', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );

    const p1 = sendSwitchData(sampleList, { app: '0.4.0', timeoutMs: 2_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p1).toEqual({ ok: false, why: 'timeout' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(wasSwitchDataSent(sampleList)).toBe(false);

    // Body read hangs
    fetchSpy.mockResolvedValueOnce({
      status: 200,
      ok: true,
      text: () => new Promise<string>(() => {}),
    } as unknown as Response);
    const p2 = sendSwitchData(sampleList, { app: '0.4.0', timeoutMs: 1_500 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await p2).toEqual({ ok: false, why: 'timeout' });
    expect(wasSwitchDataSent(sampleList)).toBe(false);
  });

  it('sends equal content once per browser and coalesces concurrent double calls into one request', async () => {
    let resolveFetch!: (r: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      () => new Promise<Response>((r) => { resolveFetch = r; }),
    );

    // Concurrent double call shares a single request
    const p1 = sendSwitchData(sampleList, { app: '0.4.0' });
    const p2 = sendSwitchData({ ...sampleList }, { app: '0.4.0' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveFetch(mockResponse(200, '{"ok":true}'));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(wasSwitchDataSent(sampleList)).toBe(true);

    // Subsequent call after OK does not fetch again
    const r3 = await sendSwitchData(sampleList, { app: '0.5.0' });
    expect(r3).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Different content still sends
    fetchSpy.mockResolvedValueOnce(mockResponse(200, '{"ok":true}'));
    const r4 = await sendSwitchData(sampleShape, { app: '0.4.0' });
    expect(r4).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
