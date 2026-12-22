import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendReport } from '../src/kbi/send';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockResponse(status: number, body: string): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: vi.fn(async () => body),
  } as unknown as Response;
}

describe('sendReport (send.ts)', () => {
  it('sends POST with required security headers/options and parses 200 ok', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockResponse(200, JSON.stringify({ ok: true, verdict: 'platform-new', known: true })),
    );

    const payload = '{"schema":"kbi/1"}';
    const result = await sendReport(payload, {});

    expect(result).toEqual({ status: 'sent', verdict: 'platform-new', known: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/keyboard-info');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init?.body).toBe(payload);
    expect(init?.credentials).toBe('omit');
    expect(init?.referrerPolicy).toBe('no-referrer');
    expect(init?.cache).toBe('no-store');
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('maps 429 -> limited, 503 -> full, 400 -> refused, each with exactly one fetch', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockResponse(429, '{"ok":false,"error":"rate_limit"}'))
      .mockResolvedValueOnce(mockResponse(503, '{"ok":false,"error":"full"}'))
      .mockResolvedValueOnce(mockResponse(400, '{"ok":false,"error":"bad_body"}'));

    expect(await sendReport('{}', {})).toEqual({ status: 'failed', reason: 'limited' });
    expect(await sendReport('{}', {})).toEqual({ status: 'failed', reason: 'full' });
    expect(await sendReport('{}', {})).toEqual({ status: 'failed', reason: 'refused' });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('maps 500 and 502 -> network (service down, not a bad report), 504 and 408 -> timeout, 413 -> refused', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const [status, reason] of [[500, 'network'], [502, 'network'], [504, 'timeout'], [408, 'timeout'], [413, 'refused']] as const) {
      fetchSpy.mockResolvedValueOnce(mockResponse(status, '{"ok":false}'));
      expect(await sendReport('{}', {}), String(status)).toEqual({ status: 'failed', reason });
    }
  });

  it('the desktop build posts to the full address of the live site, the one its CSP allows', async () => {
    vi.stubGlobal('__DESKTOP__', true);
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(502, ''));
      await sendReport('{}', {});
      expect(fetchSpy.mock.calls[0][0]).toBe('https://everdriver.novaseele.com/api/keyboard-info');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps 200 with HTML or unexpected JSON shape to refused', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockResponse(200, '<!doctype html><html><body>OK</body></html>'))
      .mockResolvedValueOnce(mockResponse(200, JSON.stringify({ ok: false, verdict: 'none', known: false })))
      .mockResolvedValueOnce(mockResponse(200, JSON.stringify({ ok: true, verdict: 'bogus', known: false })))
      .mockResolvedValueOnce(mockResponse(200, JSON.stringify({ ok: true, verdict: 'none' })));

    expect(await sendReport('{}', {})).toEqual({ status: 'failed', reason: 'refused' });
    expect(await sendReport('{}', {})).toEqual({ status: 'failed', reason: 'refused' });
    expect(await sendReport('{}', {})).toEqual({ status: 'failed', reason: 'refused' });
    expect(await sendReport('{}', {})).toEqual({ status: 'failed', reason: 'refused' });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('maps network failure to network without throwing or retrying', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const res = await sendReport('{}', {});
    expect(res).toEqual({ status: 'failed', reason: 'network' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('times out when fetch hangs (default 10 s)', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );

    const pending = sendReport('{}', {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toEqual({ status: 'failed', reason: 'timeout' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('times out when reading the response body hangs', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      status: 200,
      ok: true,
      text: () => new Promise<string>(() => {}),
    } as unknown as Response);

    const pending = sendReport('{}', { timeoutMs: 2_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toEqual({ status: 'failed', reason: 'timeout' });
  });

  it('aborts cleanly on caller AbortSignal before, during fetch, and during body read', async () => {
    const pre = new AbortController();
    pre.abort();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await sendReport('{}', { signal: pre.signal })).toEqual({ status: 'failed', reason: 'aborted' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Abort during fetch
    fetchSpy.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );
    const ac1 = new AbortController();
    const p1 = sendReport('{}', { signal: ac1.signal });
    ac1.abort();
    expect(await p1).toEqual({ status: 'failed', reason: 'aborted' });

    // Abort during body read
    fetchSpy.mockResolvedValueOnce({
      status: 200,
      ok: true,
      text: () => new Promise<string>(() => {}),
    } as unknown as Response);
    const ac2 = new AbortController();
    const p2 = sendReport('{}', { signal: ac2.signal });
    await Promise.resolve();
    ac2.abort();
    expect(await p2).toEqual({ status: 'failed', reason: 'aborted' });
  });
});
