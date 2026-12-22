// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildReport, reportFile } from '../src/kbi/report';
import { cleanText as pageCleanText } from '../src/kbi/sanitize';
import { createApp } from '../server/keyboard-info/lib/app.mjs';
import { createDailyLimiter, normalizeAddr } from '../server/keyboard-info/lib/limits.mjs';
import { cleanText } from '../server/keyboard-info/lib/sanitize.mjs';
import { computeVerdict } from '../server/keyboard-info/lib/verdict.mjs';
import { runList } from '../server/keyboard-info/list.mjs';

interface NetSocket {
  write(data: string | Uint8Array): boolean;
  end(data?: string | Uint8Array): void;
  destroy(): void;
  on(event: 'data', cb: (chunk: Buffer) => void): void;
  once(event: 'connect' | 'end' | 'close', cb: () => void): void;
  once(event: 'error', cb: (err: Error) => void): void;
}
interface NetModule {
  createConnection(opts: { host: string; port: number }): NetSocket;
}
interface SqliteStmt {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number };
}
interface SqliteModule {
  DatabaseSync: new (filePath: string, opts?: { readOnly?: boolean }) => {
    prepare(sql: string): SqliteStmt;
    exec(sql: string): void;
    close(): void;
  };
}

const nodeNet = (await import('node:net' as string)) as NetModule;
const nodeSqlite = (await import('node:sqlite' as string)) as SqliteModule;

interface VerdictFixture {
  name: string;
  vendorId: number;
  hid: 'full' | 'read' | 'empty' | 'skipped';
  collections: Array<{ usagePage: number; usage: number }>;
  verdict: 'receiver' | 'platform' | 'platform-new' | 'via' | 'vendor' | 'none' | 'unknown';
}

const tempDirs: string[] = [];
const activeApps: Array<{ close(): Promise<void> }> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kbi-server-test-'));
  tempDirs.push(dir);
  return dir;
}

async function startTestApp(opts: Parameters<typeof createApp>[0] = {}) {
  const dir = makeTempDir();
  const dbPath = opts.dbPath ?? path.join(dir, 'reports.sqlite');
  const app = createApp({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    logger: { error: () => {} },
    ...opts,
  });
  activeApps.push(app);
  const addr = await app.start();
  return { app, dbPath, baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

afterEach(async () => {
  while (activeApps.length > 0) {
    await activeApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeReport(overrides: Record<string, unknown> = {}) {
  const base = {
    schema: 'kbi/1',
    app: '0.5.0',
    source: 'web',
    os: 'windows',
    createdAt: '2026-12-22T12:00:00.000Z',
    device: {
      vendorId: 0x1ca6,
      productId: 0x300d,
      maker: 'Everglide',
      product: 'AE64 Max',
      deviceVersion: '1.0.0',
      usbVersion: '2.0.0',
    },
    interfaces: [
      {
        number: 0,
        class: 3,
        subclass: 1,
        protocol: 1,
        endpoints: [{ direction: 'in', type: 'interrupt', packetSize: 8 }],
      },
    ],
    hid: 'read',
    collections: [
      {
        usagePage: 0xffb0,
        usage: 0x01,
        inputs: [{ id: 0, bytes: 64 }],
        outputs: [{ id: 0, bytes: 64 }],
        features: [],
      },
    ],
    verdict: 'platform',
    user: { model: 'AE64 Max', software: '' },
  };
  return { ...base, ...overrides };
}

function postReport(
  baseUrl: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return fetch(`${baseUrl}/api/keyboard-info`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-KBI-Addr': '198.51.100.1',
      ...headers,
    },
    body: payload,
  });
}

function sendRawTcp(port: number, writer: (sock: NetSocket) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = nodeNet.createConnection({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    sock.once('connect', () => writer(sock));
    sock.on('data', (c) => chunks.push(c));
    sock.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.once('error', (err) => {
      if (chunks.length > 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(err);
    });
  });
}

describe('kbi verdict fixture table (CONTRACT §2)', () => {
  const fixturePath = path.resolve('tests/fixtures/kbi-verdict.json');
  const cases = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as VerdictFixture[];

  it('has fixture cases and matches every single verdict', () => {
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      expect(computeVerdict(c.vendorId, c.hid, c.collections), c.name).toBe(c.verdict);
    }
  });

  it('recomputes verdict on the server ignoring client-supplied verdict', async () => {
    const { baseUrl } = await startTestApp();
    // Client lies and claims "none" on a 1CA6 FFB0:01 platform keyboard.
    const res = await postReport(baseUrl, makeReport({ verdict: 'none' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, verdict: 'platform', known: false });
  });
});

describe('kbi HTTP routing, CORS, and headers (CONTRACT §5)', () => {
  const allowedOrigins = [
    'https://everdriver.novaseele.com',
    'http://tauri.localhost',
    'https://tauri.localhost',
  ];

  it('allows each expected Origin on OPTIONS and POST, and returns 403 for foreign Origin', async () => {
    const { baseUrl } = await startTestApp();

    for (const origin of allowedOrigins) {
      const opt = await fetch(`${baseUrl}/api/keyboard-info`, {
        method: 'OPTIONS',
        headers: { Origin: origin },
      });
      expect(opt.status).toBe(204);
      expect(opt.headers.get('access-control-allow-origin')).toBe(origin);
      expect(opt.headers.get('access-control-allow-methods')).toContain('POST');
      expect(opt.headers.get('access-control-allow-headers')).toContain('Content-Type');
      expect(opt.headers.get('cache-control')).toBe('no-store');
      expect(opt.headers.get('vary')).toBe('Origin');

      const post = await postReport(baseUrl, makeReport(), { Origin: origin });
      expect(post.status).toBe(200);
      expect(post.headers.get('access-control-allow-origin')).toBe(origin);
      expect(post.headers.get('cache-control')).toBe('no-store');
    }

    // Foreign origins rejected with 403 and no CORS header.
    for (const badOrigin of ['https://evil.example', 'null', 'http://everdriver.novaseele.com']) {
      const optBad = await fetch(`${baseUrl}/api/keyboard-info`, {
        method: 'OPTIONS',
        headers: { Origin: badOrigin },
      });
      expect(optBad.status).toBe(403);
      expect(optBad.headers.get('access-control-allow-origin')).toBeNull();
      expect(await optBad.json()).toEqual({ ok: false, error: 'forbidden_origin' });

      const postBad = await postReport(baseUrl, makeReport(), { Origin: badOrigin });
      expect(postBad.status).toBe(403);
      expect(postBad.headers.get('access-control-allow-origin')).toBeNull();
      expect(await postBad.json()).toEqual({ ok: false, error: 'forbidden_origin' });
    }
  });

  it('accepts requests with no Origin header (curl health check) and handles 404/405', async () => {
    const { baseUrl } = await startTestApp();

    const opt = await fetch(`${baseUrl}/api/keyboard-info`, { method: 'OPTIONS' });
    expect(opt.status).toBe(204);
    expect(opt.headers.get('access-control-allow-origin')).toBeNull();

    const getRes = await fetch(`${baseUrl}/api/keyboard-info`);
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('cache-control')).toBe('no-store');
    expect(await getRes.json()).toEqual({ ok: false, error: 'method_not_allowed' });

    const notFound = await fetch(`${baseUrl}/api/other`, { method: 'POST' });
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get('cache-control')).toBe('no-store');
    expect(await notFound.json()).toEqual({ ok: false, error: 'not_found' });

    const postNoOrigin = await postReport(baseUrl, makeReport());
    expect(postNoOrigin.status).toBe(200);
    expect(postNoOrigin.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects missing or invalid X-KBI-Addr with 400', async () => {
    const { baseUrl } = await startTestApp();

    const missing = await fetch(`${baseUrl}/api/keyboard-info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeReport()),
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ ok: false, error: 'bad_address' });

    for (const bad of ['', 'not-an-ip', '198.51.100.1:443', '198.51.100.1, 198.51.100.2', 'fe80::1%eth0']) {
      const res = await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': bad });
      expect(res.status, `addr=${bad}`).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'bad_address' });
    }
  });
});

describe('kbi body limits, timeouts, Content-Type, and strict validation', () => {
  it('rejects wrong Content-Type (415) and broken or non-object JSON (400)', async () => {
    const { baseUrl } = await startTestApp();

    const wrongType = await fetch(`${baseUrl}/api/keyboard-info`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-KBI-Addr': '198.51.100.2' },
      body: JSON.stringify(makeReport()),
    });
    expect(wrongType.status).toBe(415);
    expect(await wrongType.json()).toEqual({ ok: false, error: 'unsupported_media_type' });

    const withCharset = await postReport(baseUrl, makeReport(), {
      'Content-Type': 'application/json; charset=utf-8',
      'X-KBI-Addr': '198.51.100.2',
    });
    expect(withCharset.status).toBe(200);

    for (const raw of ['', '{broken', '[]', 'null', '"str"', '123', 'true']) {
      const res = await postReport(baseUrl, raw, { 'X-KBI-Addr': '198.51.100.3' });
      expect(res.status, `raw=${raw}`).toBe(400);
    }
  });

  it('rejects unknown fields at every level including __proto__ keys', async () => {
    const { baseUrl } = await startTestApp({ maxPerAddrPerDay: 50 });

    // Raw JSON with __proto__ key at root and inside device.
    const protoRoot = JSON.stringify(makeReport()).replace('{', '{"__proto__":{"polluted":true},');
    expect((await postReport(baseUrl, protoRoot)).status).toBe(400);

    const protoNested = JSON.stringify(makeReport()).replace('"vendorId":', '"__proto__":{}, "vendorId":');
    expect((await postReport(baseUrl, protoNested)).status).toBe(400);

    // Extra field at each object level.
    const extraRoot = { ...makeReport(), extra: 1 };
    const extraDevice = makeReport({ device: { ...makeReport().device, serialNumber: 'SN123' } });
    const extraIface = makeReport({
      interfaces: [{ ...makeReport().interfaces[0], extra: true }],
    });
    const extraEp = makeReport({
      interfaces: [
        {
          ...makeReport().interfaces[0],
          endpoints: [{ direction: 'in', type: 'interrupt', packetSize: 8, extra: 1 }],
        },
      ],
    });
    const extraCol = makeReport({
      collections: [{ ...makeReport().collections[0], extra: 1 }],
    });
    const extraRepSize = makeReport({
      collections: [
        {
          ...makeReport().collections[0],
          inputs: [{ id: 0, bytes: 64, extra: 1 }],
        },
      ],
    });
    const extraUser = makeReport({ user: { model: 'x', software: 'y', extra: 'z' } });

    for (const bad of [extraRoot, extraDevice, extraIface, extraEp, extraCol, extraRepSize, extraUser]) {
      const res = await postReport(baseUrl, bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_report' });
    }
  });

  it('enforces field ranges, cross-field source/hid rules, and array caps', async () => {
    const { baseUrl } = await startTestApp({ maxPerAddrPerDay: 50 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['bad schema', makeReport({ schema: 'kbi/2' })],
      ['bad app chars', makeReport({ app: '0.5.0 bad' })],
      ['bad createdAt date', makeReport({ createdAt: '2026-02-31T00:00:00.000Z' })],
      ['bad deviceVersion', makeReport({ device: { ...makeReport().device, deviceVersion: '1.0' } })],
      ['vendorId > 65535', makeReport({ device: { ...makeReport().device, vendorId: 70000 } })],
      ['vendorId float', makeReport({ device: { ...makeReport().device, vendorId: 1.5 } })],
      ['web with hid full', makeReport({ source: 'web', hid: 'full' })],
      ['desktop with hid read', makeReport({ source: 'desktop', hid: 'read' })],
      ['skipped with collections', makeReport({ hid: 'skipped', verdict: 'unknown' })],
      ['empty with collections', makeReport({ hid: 'empty', verdict: 'none' })],
      [
        'too many interfaces (33)',
        makeReport({
          interfaces: Array.from({ length: 33 }, (_, i) => ({
            number: i,
            class: 3,
            subclass: 0,
            protocol: 0,
            endpoints: [],
          })),
        }),
      ],
      [
        'too many endpoints (65)',
        makeReport({
          interfaces: [
            {
              number: 0,
              class: 3,
              subclass: 0,
              protocol: 0,
              endpoints: Array.from({ length: 65 }, () => ({
                direction: 'in',
                type: 'interrupt',
                packetSize: 8,
              })),
            },
          ],
        }),
      ],
      [
        'too many collections (65)',
        makeReport({
          collections: Array.from({ length: 65 }, (_, i) => ({
            usagePage: 0xff00,
            usage: i,
            inputs: [],
            outputs: [],
            features: [],
          })),
        }),
      ],
      [
        'too many report sizes (513)',
        makeReport({
          collections: [
            {
              usagePage: 0xffb0,
              usage: 1,
              inputs: Array.from({ length: 200 }, (_, i) => ({ id: i, bytes: 64 })),
              outputs: Array.from({ length: 200 }, (_, i) => ({ id: i, bytes: 64 })),
              features: Array.from({ length: 113 }, (_, i) => ({ id: i, bytes: 64 })),
            },
          ],
        }),
      ],
    ];

    for (const [label, body] of invalidCases) {
      const res = await postReport(baseUrl, body);
      expect(res.status, label).toBe(400);
    }
  });

  it('rejects oversized body (>32768 bytes) both with Content-Length and with chunked encoding (no Content-Length)', async () => {
    const { baseUrl, port } = await startTestApp({ maxPerAddrPerDay: 20 });

    // With Content-Length
    const tooBig = 'a'.repeat(32_769);
    const res1 = await postReport(baseUrl, tooBig);
    expect(res1.status).toBe(413);
    expect(await res1.json()).toEqual({ ok: false, error: 'payload_too_large' });

    // Chunked transfer with NO Content-Length
    const rawChunked = await sendRawTcp(port, (sock) => {
      sock.write(
        'POST /api/keyboard-info HTTP/1.1\r\n' +
          'Host: 127.0.0.1\r\n' +
          'Content-Type: application/json\r\n' +
          'X-KBI-Addr: 198.51.100.4\r\n' +
          'Transfer-Encoding: chunked\r\n\r\n',
      );
      const chunk = 'b'.repeat(16_385);
      const hex = chunk.length.toString(16);
      sock.write(`${hex}\r\n${chunk}\r\n`);
      sock.write(`${hex}\r\n${chunk}\r\n`);
      sock.write('0\r\n\r\n');
    });
    expect(rawChunked).toContain('HTTP/1.1 413');
    expect(rawChunked).toContain('"payload_too_large"');
  });

  it('times out a slow trickling body with 408', async () => {
    const { port } = await startTestApp({ bodyTimeoutMs: 150 });
    const raw = await sendRawTcp(port, (sock) => {
      sock.write(
        'POST /api/keyboard-info HTTP/1.1\r\n' +
          'Host: 127.0.0.1\r\n' +
          'Content-Type: application/json\r\n' +
          'X-KBI-Addr: 198.51.100.5\r\n' +
          'Content-Length: 100\r\n\r\n' +
          '{"schema":',
      );
      // Trickle a byte every 40ms to verify overall timeout (not idle timeout).
      const iv = setInterval(() => {
        try {
          sock.write(' ');
        } catch {
          clearInterval(iv);
        }
      }, 40);
      sock.once('close', () => clearInterval(iv));
      sock.once('end', () => clearInterval(iv));
    });
    expect(raw).toContain('HTTP/1.1 408');
    expect(raw).toContain('"request_timeout"');
  });
});

describe('kbi rate limits, IPv6 /64, IPv4-mapped IPv6, daily new cap, DB cap, and user text cap', () => {
  it('normalizes IPv6 by /64 and IPv4-mapped IPv6 as IPv4', () => {
    expect(normalizeAddr('198.51.100.7')).toBe('v4:198.51.100.7');
    expect(normalizeAddr('::ffff:198.51.100.7')).toBe('v4:198.51.100.7');
    expect(normalizeAddr('::ffff:c633:6407')).toBe('v4:198.51.100.7');
    expect(normalizeAddr('2001:db8:1:2::1')).toBe('v6:2001:0db8:0001:0002');
    expect(normalizeAddr('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe('v6:2001:0db8:0001:0002');
    expect(normalizeAddr('2001:db8:1:3::1')).toBe('v6:2001:0db8:0001:0003');
  });

  it('counts every POST (valid or invalid) toward daily per-address limit, groups IPv6 /64 & IPv4-mapped, resets next UTC day, bounds map size', async () => {
    let clock = Date.UTC(2026, 11, 22, 23, 50, 0);
    const logged: string[] = [];
    const { app, baseUrl } = await startTestApp({
      now: () => clock,
      maxPerAddrPerDay: 3,
      maxLimitEntries: 4,
      logger: { error: (...a) => logged.push(a.map(String).join(' ')) },
    });

    // 1. Broken JSON (400) + 2. Wrong Content-Type (415) + 3. Valid (200) across IPv4 and IPv4-mapped IPv6
    expect((await postReport(baseUrl, '{bad', { 'X-KBI-Addr': '198.51.100.7' })).status).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/keyboard-info`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain', 'X-KBI-Addr': '::ffff:198.51.100.7' },
          body: '{}',
        })
      ).status,
    ).toBe(415);
    expect((await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': '::ffff:c633:6407' })).status).toBe(200);

    // 4th from same IP -> 429 with Retry-After (~600s until UTC midnight)
    const limited = await postReport(baseUrl, makeReport(), {
      'X-KBI-Addr': '198.51.100.7',
      Origin: 'https://everdriver.novaseele.com',
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('access-control-allow-origin')).toBe('https://everdriver.novaseele.com');
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(599);
    expect(retryAfter).toBeLessThanOrEqual(601);
    expect(await limited.json()).toEqual({ ok: false, error: 'rate_limited' });

    // IPv6 /64 grouping: 3 requests from different host IDs in same /64 -> 4th hits 429; another /64 succeeds
    expect((await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': '2001:db8:a:b::1' })).status).toBe(200);
    expect((await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': '2001:db8:a:b::2' })).status).toBe(200);
    expect((await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': '2001:db8:a:b:ffff::3' })).status).toBe(200);
    expect((await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': '2001:db8:a:b::99' })).status).toBe(429);
    expect((await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': '2001:db8:a:c::1' })).status).toBe(200);

    // Bounded map size (maxLimitEntries = 4): send from 8 distinct IPs
    for (let i = 10; i < 18; i++) {
      await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': `203.0.113.${i}` });
    }
    expect(app.limiter.size).toBeLessThanOrEqual(4);

    // Advance past UTC midnight -> limit resets
    clock = Date.UTC(2026, 11, 23, 0, 0, 1);
    expect((await postReport(baseUrl, makeReport(), { 'X-KBI-Addr': '198.51.100.7' })).status).toBe(200);

    // No IP address ever logged
    expect(logged.join(' ')).not.toContain('198.51.100.7');
  });

  it('an address at its limit may send again after UTC midnight', () => {
    let clock = Date.UTC(2026, 11, 22, 23, 59, 0);
    const limiter = createDailyLimiter({ maxPerDay: 2, maxEntries: 100, now: () => clock });
    expect(limiter.consume('v4:198.51.100.7')).toEqual({ allowed: true });
    expect(limiter.consume('v4:198.51.100.7')).toEqual({ allowed: true });
    expect(limiter.consume('v4:198.51.100.7')).toEqual({ allowed: false, retryAfter: 60 });
    clock += 59_000;
    expect(limiter.consume('v4:198.51.100.7')).toEqual({ allowed: false, retryAfter: 1 });
    clock += 1_000;
    expect(limiter.consume('v4:198.51.100.7')).toEqual({ allowed: true });
    expect(limiter.size).toBe(1);
  });

  it('enforces daily new-keyboard cap across server restarts (counted from DB) and resets next UTC day', async () => {
    let clock = Date.UTC(2026, 11, 22, 10, 0, 0);
    const { app, dbPath, baseUrl } = await startTestApp({
      now: () => clock,
      maxNewPerDay: 2,
      maxPerAddrPerDay: 50,
    });

    const r1 = makeReport({ device: { ...makeReport().device, productId: 0x0001 } });
    const r2 = makeReport({ device: { ...makeReport().device, productId: 0x0002 } });
    const r3 = makeReport({ device: { ...makeReport().device, productId: 0x0003 } });

    expect(await (await postReport(baseUrl, r1)).json()).toEqual({ ok: true, verdict: 'platform', known: false });
    expect(await (await postReport(baseUrl, r2)).json()).toEqual({ ok: true, verdict: 'platform', known: false });

    // 3rd new keyboard today -> 503
    const capped = await postReport(baseUrl, r3);
    expect(capped.status).toBe(503);
    expect(await capped.json()).toEqual({ ok: false, error: 'daily_cap' });

    // Already-known keyboard still succeeds (does not spend new-keyboard quota)
    const knownRes = await postReport(baseUrl, r1);
    expect(knownRes.status).toBe(200);
    expect(await knownRes.json()).toEqual({ ok: true, verdict: 'platform', known: true });

    // Restart server on same DB -> daily new cap STILL enforced
    await app.close();
    const restarted = await startTestApp({
      dbPath,
      now: () => clock,
      maxNewPerDay: 2,
      maxPerAddrPerDay: 50,
    });
    const afterRestart = await postReport(restarted.baseUrl, r3);
    expect(afterRestart.status).toBe(503);
    expect(await afterRestart.json()).toEqual({ ok: false, error: 'daily_cap' });

    // Next UTC day -> new keyboard accepted
    clock = Date.UTC(2026, 11, 23, 0, 1, 0);
    const nextDay = await postReport(restarted.baseUrl, r3);
    expect(nextDay.status).toBe(200);
    expect(await nextDay.json()).toEqual({ ok: true, verdict: 'platform', known: false });
  });

  it('returns 503 storage_full instead of crashing when DB hits maxDbBytes / SQLITE_FULL', async () => {
    // 4096 * 12 = 48 KB: schema fits (~9 pages), a few inserts succeed, then SQLITE_FULL / page_count cap triggers 503.
    const { baseUrl } = await startTestApp({
      maxDbBytes: 4096 * 12,
      maxPerAddrPerDay: 200,
      maxNewPerDay: 200,
    });

    let okCount = 0;
    let hit503 = false;
    for (let i = 1; i <= 40; i++) {
      const res = await postReport(
        baseUrl,
        makeReport({
          device: {
            ...makeReport().device,
            productId: i,
            maker: `Maker-${i}-${'M'.repeat(90)}`,
            product: `Board-${i}-${'P'.repeat(90)}`,
          },
          user: { model: `Model-${i}-${'X'.repeat(50)}`, software: `https://example.invalid/${'s'.repeat(150)}` },
        }),
      );
      if (res.status === 503) {
        expect(await res.json()).toEqual({ ok: false, error: 'storage_full' });
        hit503 = true;
        break;
      }
      expect(res.status).toBe(200);
      okCount += 1;
    }
    expect(okCount).toBeGreaterThan(0);
    expect(hit503).toBe(true);

    // Server remains healthy and returns 503 (not a crash) on subsequent writes.
    const again = await postReport(
      baseUrl,
      makeReport({ device: { ...makeReport().device, productId: 999 } }),
    );
    expect(again.status).toBe(503);
    expect(await again.json()).toEqual({ ok: false, error: 'storage_full' });
  });

  it('stores at most 50 different user texts per keyboard', async () => {
    const { dbPath, baseUrl } = await startTestApp({ maxPerAddrPerDay: 100 });

    for (let i = 0; i < 55; i++) {
      const res = await postReport(
        baseUrl,
        makeReport({ user: { model: `Model ${i}`, software: `Soft ${i}` } }),
      );
      expect(res.status).toBe(200);
    }
    // Duplicate of an existing user text also succeeds and does not increase count.
    expect((await postReport(baseUrl, makeReport({ user: { model: 'Model 0', software: 'Soft 0' } }))).status).toBe(200);

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM user_texts').get();
      expect(Number(row?.n)).toBe(50);
    } finally {
      db.close();
    }
  });
});

describe('kbi persistence, dedup, known flag, and replace rule (CONTRACT §5)', () => {
  it('persists data across restarts, deduplicates regardless of array order, and applies the replace rule', async () => {
    const { app, dbPath, baseUrl } = await startTestApp({ maxPerAddrPerDay: 50 });

    // 1. Start with a poor report (hid: 'skipped')
    const skipped = makeReport({
      hid: 'skipped',
      collections: [],
      verdict: 'unknown',
      user: { model: 'First Model', software: '' },
    });
    expect(await (await postReport(baseUrl, skipped)).json()).toEqual({
      ok: true,
      verdict: 'unknown',
      known: false,
    });

    // 2. Rich report (hid: 'read') for the same VID+PID+version replaces the skipped row in place
    const rich = makeReport({
      hid: 'read',
      user: { model: 'Second Model', software: 'MakerTool' },
    });
    expect(await (await postReport(baseUrl, rich)).json()).toEqual({
      ok: true,
      verdict: 'platform',
      known: true,
    });

    // 3. Another poor report (hid: 'empty') for same VID+PID+version is counted on the rich row (does NOT replace it)
    const empty = makeReport({
      hid: 'empty',
      collections: [],
      verdict: 'none',
      user: { model: 'Third Model', software: '' },
    });
    expect(await (await postReport(baseUrl, empty)).json()).toEqual({
      ok: true,
      verdict: 'none',
      known: true,
    });

    // 4. Same rich keyboard with reordered interfaces/reports -> same canonical hash, known: true
    const reorderedRich = makeReport({
      hid: 'read',
      collections: [
        {
          usagePage: 0xffb0,
          usage: 0x01,
          inputs: [{ id: 0, bytes: 64 }],
          outputs: [{ id: 0, bytes: 64 }],
          features: [],
        },
      ],
      user: { model: '', software: '' },
    });
    expect(await (await postReport(baseUrl, reorderedRich)).json()).toEqual({
      ok: true,
      verdict: 'platform',
      known: true,
    });

    // 5. Desktop report (hid: 'full', endpoints: []) has a different hash and rank read/full -> NEVER replaces existing read/full row
    const desktopFull = makeReport({
      source: 'desktop',
      hid: 'full',
      device: { ...makeReport().device, usbVersion: null },
      interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [] }],
      user: { model: 'Desktop Model', software: '' },
    });
    expect(await (await postReport(baseUrl, desktopFull)).json()).toEqual({
      ok: true,
      verdict: 'platform',
      known: false,
    });

    // Restart server and verify data survived
    await app.close();
    const restarted = await startTestApp({ dbPath, maxPerAddrPerDay: 50 });
    expect(await (await postReport(restarted.baseUrl, rich)).json()).toEqual({
      ok: true,
      verdict: 'platform',
      known: true,
    });

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT hid, verdict, count FROM keyboards ORDER BY id ASC').all();
      expect(rows).toEqual([
        { hid: 'read', verdict: 'platform', count: 5 },
        { hid: 'full', verdict: 'platform', count: 1 },
      ]);
      const models = db
        .prepare('SELECT model FROM user_texts WHERE keyboard_id = 1 ORDER BY id ASC')
        .all()
        .map((r) => r.model);
      expect(models).toEqual(['First Model', 'Second Model', 'Third Model']);
    } finally {
      db.close();
    }
  });
});

describe('kbi replace rule: skipped < empty < read/full (K-1)', () => {
  const EMPTY = { hid: 'empty', collections: [], verdict: 'none' };
  const SKIPPED = { hid: 'skipped', collections: [], verdict: 'unknown' };
  const READ = { hid: 'read' };
  // The desktop app sees no endpoints, so its interfaces (and hash) differ from the web's.
  const FULL_NONE = { source: 'desktop', hid: 'full', collections: [], verdict: 'none', interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [] }] };
  const OTHER_IFACE = { interfaces: [{ number: 1, class: 3, subclass: 0, protocol: 0, endpoints: [] }] };

  it.each([
    ['skipped then empty', [SKIPPED, EMPTY], ['empty', 'none', 2]],
    ['empty then skipped', [EMPTY, SKIPPED], ['empty', 'none', 2]],
    ['empty then read', [EMPTY, READ], ['read', 'platform', 2]],
    ['read then empty', [READ, EMPTY], ['read', 'platform', 2]],
    ['skipped then empty with other interfaces', [SKIPPED, { ...EMPTY, ...OTHER_IFACE }], ['empty', 'none', 2]],
    ['empty then skipped with other interfaces', [EMPTY, { ...SKIPPED, ...OTHER_IFACE }], ['empty', 'none', 2]],
    ['desktop without a list entry, then skipped', [FULL_NONE, SKIPPED], ['full', 'none', 2]],
    ['skipped, empty, read, skipped', [SKIPPED, EMPTY, READ, SKIPPED], ['read', 'platform', 4]],
  ])('%s: one row that keeps the best report', async (_name, reports, [hid, verdict, count]) => {
    const { dbPath, baseUrl } = await startTestApp();
    for (const [i, r] of reports.entries()) {
      const res = await (await postReport(baseUrl, makeReport(r as Record<string, unknown>))).json() as { ok: boolean; known: boolean };
      expect([res.ok, res.known]).toEqual([true, i > 0]);
    }
    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT hid, verdict, count, source, report_json FROM keyboards').all();
      expect(rows).toHaveLength(1);
      expect([rows[0].hid, rows[0].verdict, rows[0].count]).toEqual([hid, verdict, count]);
      const stored = JSON.parse(String(rows[0].report_json)) as { hid: string; verdict: string; source: string };
      expect([stored.hid, stored.verdict, stored.source]).toEqual([hid, verdict, rows[0].source]);
    } finally {
      db.close();
    }
  });
});

describe('kbi replace rule: "full" and "read" rank the same (G-5)', () => {
  const FULL = {
    source: 'desktop',
    hid: 'full',
    interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [] }],
    collections: [
      { usagePage: 0x01, usage: 0x06, inputs: [{ id: 0, bytes: 8 }], outputs: [], features: [] },
      { usagePage: 0xffb0, usage: 0x01, inputs: [{ id: 0, bytes: 64 }], outputs: [{ id: 0, bytes: 64 }], features: [] },
    ],
  };
  const READ = { source: 'web', hid: 'read' };

  it.each([
    ['desktop full, then web read', [FULL, READ]],
    ['web read, then desktop full', [READ, FULL]],
  ])('%s: two rows, each keeps its own report', async (_name, reports) => {
    const { dbPath, baseUrl } = await startTestApp();
    for (const r of reports) {
      expect(await (await postReport(baseUrl, makeReport(r))).json()).toEqual({ ok: true, verdict: 'platform', known: false });
    }
    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT hid, count, report_json FROM keyboards ORDER BY id ASC').all();
      expect(rows.map((r) => [r.hid, r.count])).toEqual(reports.map((r) => [r.hid, 1]));
      rows.forEach((row, i) => {
        const { source, hid, interfaces, collections } = makeReport(reports[i]);
        expect(JSON.parse(String(row.report_json))).toMatchObject({ source, hid, interfaces, collections });
      });
    } finally {
      db.close();
    }
  });
});

describe('kbi hostile strings and list.mjs safety (DESIGN §7 S3, §9 V6)', () => {
  it('refuses 10 000 char strings with 400 and cleans control/bidi/lone-surrogate/tag chars while keeping HTML', async () => {
    const { dbPath, baseUrl } = await startTestApp({ maxPerAddrPerDay: 50 });

    const tenK = 'A'.repeat(10_000);
    expect((await postReport(baseUrl, makeReport({ device: { ...makeReport().device, maker: tenK } }))).status).toBe(400);
    expect((await postReport(baseUrl, makeReport({ device: { ...makeReport().device, product: tenK } }))).status).toBe(400);
    expect((await postReport(baseUrl, makeReport({ user: { model: tenK, software: '' } }))).status).toBe(400);
    expect((await postReport(baseUrl, makeReport({ user: { model: '', software: tenK } }))).status).toBe(400);

    // Lone surrogate & surrogate-pair boundary check
    expect(cleanText('ok\uD800bad\uDC00end', 50)).toBe('okbadend');
    expect(cleanText('a😀b', 2)).toBe('a'); // never leaves half a surrogate pair

    // Hostile but within length limit -> accepted, cleaned, HTML preserved
    const dirty = makeReport({
      device: {
        ...makeReport().device,
        maker: 'Ever\u0000\u001b[31m\u202Eglide\u200B\uFEFF\u{E0001}',
        product: '<b>AE64</b>\u0007   Max\u009b31m',
      },
      user: {
        model: 'Model\u001b]0;pwn\u0007\u2066  Pro',
        software: 'https://example.invalid/\u202Eapp',
      },
    });
    const res = await postReport(baseUrl, dirty);
    expect(res.status).toBe(200);

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT maker, product, report_json FROM keyboards LIMIT 1').get();
      expect(row?.maker).toBe('Ever[31mglide');
      expect(row?.product).toBe('<b>AE64</b> Max31m');
      const stored = JSON.parse(String(row?.report_json)) as { user: { model: string; software: string } };
      expect(stored.user.model).toBe('Model]0;pwn Pro');
      expect(stored.user.software).toBe('https://example.invalid/app');
    } finally {
      db.close();
    }
  });

  it('list.mjs opens read-only and prints zero control characters even if the DB was tampered with', async () => {
    const { app, dbPath, baseUrl } = await startTestApp();
    expect((await postReport(baseUrl, makeReport())).status).toBe(200);
    await app.close();

    // Tamper directly with SQLite to inject raw ESC, NUL, CR, LF, BEL, C1 CSI, and bidi marks.
    const rw = new nodeSqlite.DatabaseSync(dbPath);
    try {
      // SQLite cuts a text at its NUL, so everything that must be cleaned stands before it.
      const poison = 'Evil\x1b[31m\r\n\x07\x9b2J\u202EBoard\x00tail';
      rw.prepare('UPDATE keyboards SET product = ?, maker = ? WHERE id = 1').run(poison, `M\x1b[1m${poison}`);
      rw.prepare('UPDATE user_texts SET model = ? WHERE keyboard_id = 1').run(`U\x1b[32m\x07\x9b\u202EModel\x00tail`);
      const orig = rw.prepare('SELECT report_json FROM keyboards WHERE id = 1').get();
      const tampered = String(orig?.report_json).replace('AE64 Max', 'AE64\\u001b[31m\\u009b2J\\u202EMax');
      rw.prepare('UPDATE keyboards SET report_json = ? WHERE id = 1').run(tampered);
    } finally {
      rw.close();
    }

    // Control characters disallowed anywhere in output (except \n line breaks).
    const FORBIDDEN_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028-\u202E\u2060-\u206F]/;

    // 1. Table mode via real CLI subprocess
    const tableOut = execFileSync('node', ['server/keyboard-info/list.mjs', '--db', dbPath], { encoding: 'utf8' });
    expect(tableOut).toContain('1CA6:300D');
    expect(tableOut).toContain('platform');
    expect(tableOut).toMatch(/ Evil\[31m *2JBoard +M\[1mEvil\[31m *2JBoard .* U\[32mModel/);
    expect(FORBIDDEN_RE.test(tableOut)).toBe(false);

    // 2. --json mode via real CLI subprocess (returns JSON array of variants, richer first)
    const jsonOut = execFileSync('node', ['server/keyboard-info/list.mjs', '--db', dbPath, '--json', '1ca6:300d'], {
      encoding: 'utf8',
    });
    expect(FORBIDDEN_RE.test(jsonOut)).toBe(false);
    const parsed = JSON.parse(jsonOut) as Array<{
      count: number;
      firstSeen: string;
      lastSeen: string;
      userTexts: Array<{ model: string; software: string }>;
      report: { device: { product: string }; verdict: string };
    }>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].count).toBe(1);
    expect(parsed[0].report.verdict).toBe('platform');
    expect(parsed[0].report.device.product).toBe('AE64[31m2JMax');
    expect(parsed[0].userTexts).toEqual([{ model: 'U[32mModel', software: '' }]);

    // 3. Read-only check: nonexistent DB must fail without creating a file
    const missingPath = path.join(makeTempDir(), 'does-not-exist.sqlite');
    const missingRes = runList(['--db', missingPath]);
    expect(missingRes.exitCode).toBe(1);
    expect(fs.existsSync(missingPath)).toBe(false);
  });
});

describe('kbi CONTRACT §6 additions (C-1..C-4 and cleanText parity)', () => {
  it('C-1: keeps boards with same VID+PID+version and different product/maker apart in both rank directions', async () => {
    const { dbPath, baseUrl } = await startTestApp({ maxPerAddrPerDay: 50 });

    // Direction 1: full (Board A) then skipped (Board B) -> must stay apart
    const fullA = makeReport({
      source: 'desktop',
      hid: 'full',
      device: { ...makeReport().device, productId: 0x4001, product: 'Board A', usbVersion: null },
      interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [] }],
      user: { model: 'Model A', software: '' },
    });
    const skippedB = makeReport({
      source: 'web',
      hid: 'skipped',
      device: { ...makeReport().device, productId: 0x4001, product: 'Board B' },
      collections: [],
      verdict: 'unknown',
      user: { model: 'Model B', software: '' },
    });
    expect(await (await postReport(baseUrl, fullA)).json()).toEqual({ ok: true, verdict: 'platform', known: false });
    expect(await (await postReport(baseUrl, skippedB)).json()).toEqual({ ok: true, verdict: 'unknown', known: false });

    // Direction 2: skipped (Board C) then full (Board D) -> full must NOT replace skipped
    const skippedC = makeReport({
      source: 'web',
      hid: 'skipped',
      device: { ...makeReport().device, productId: 0x4002, product: 'Board C' },
      collections: [],
      verdict: 'unknown',
      user: { model: 'Model C', software: '' },
    });
    const fullD = makeReport({
      source: 'desktop',
      hid: 'full',
      device: { ...makeReport().device, productId: 0x4002, product: 'Board D', usbVersion: null },
      interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [] }],
      user: { model: 'Model D', software: '' },
    });
    expect(await (await postReport(baseUrl, skippedC)).json()).toEqual({ ok: true, verdict: 'unknown', known: false });
    expect(await (await postReport(baseUrl, fullD)).json()).toEqual({ ok: true, verdict: 'platform', known: false });

    // Different maker with same VID+PID+version+product also stays apart
    const fullMaker2 = makeReport({
      source: 'desktop',
      hid: 'full',
      device: { ...makeReport().device, productId: 0x4001, maker: 'OtherMaker', product: 'Board A', usbVersion: null },
      interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [] }],
    });
    expect(await (await postReport(baseUrl, fullMaker2)).json()).toEqual({ ok: true, verdict: 'platform', known: false });

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT product_id, maker, product, hid, count FROM keyboards ORDER BY id ASC').all();
      expect(rows).toEqual([
        { product_id: 0x4001, maker: 'Everglide', product: 'Board A', hid: 'full', count: 1 },
        { product_id: 0x4001, maker: 'Everglide', product: 'Board B', hid: 'skipped', count: 1 },
        { product_id: 0x4002, maker: 'Everglide', product: 'Board C', hid: 'skipped', count: 1 },
        { product_id: 0x4002, maker: 'Everglide', product: 'Board D', hid: 'full', count: 1 },
        { product_id: 0x4001, maker: 'OtherMaker', product: 'Board A', hid: 'full', count: 1 },
      ]);
    } finally {
      db.close();
    }
  });

  it('C-2 + C-3: list.mjs groups by VID:PID+maker+product with best verdict and variant count, and --json prints all variants richer first', async () => {
    let clock = Date.UTC(2026, 11, 20, 10, 0, 0);
    const { dbPath, baseUrl } = await startTestApp({
      now: () => clock,
      maxPerAddrPerDay: 50,
    });

    // Group 1 (1CA6:5001, Everglide, DualBoard): 3 variants with different versions/verdicts/dates/models
    // Variant A (earliest, receiver on 1CA6, count 2)
    const vReceiver = makeReport({
      device: { ...makeReport().device, productId: 0x5001, product: 'DualBoard', deviceVersion: '1.0.0' },
      collections: [{ usagePage: 0xff80, usage: 1, inputs: [], outputs: [], features: [] }],
      verdict: 'receiver',
      user: { model: 'M-Receiver', software: 'Sw1' },
    });
    expect((await postReport(baseUrl, vReceiver)).status).toBe(200);
    expect((await postReport(baseUrl, vReceiver)).status).toBe(200);

    // Variant B (middle date, skipped -> unknown, different deviceVersion so separate row)
    clock = Date.UTC(2026, 11, 21, 10, 0, 0);
    const vSkipped = makeReport({
      device: { ...makeReport().device, productId: 0x5001, product: 'DualBoard', deviceVersion: '1.1.0' },
      hid: 'skipped',
      collections: [],
      verdict: 'unknown',
      user: { model: 'M-Skipped', software: '' },
    });
    expect((await postReport(baseUrl, vSkipped)).status).toBe(200);

    // Variant C (latest date, desktop full -> platform, different deviceVersion)
    clock = Date.UTC(2026, 11, 22, 10, 0, 0);
    const vPlatform = makeReport({
      source: 'desktop',
      hid: 'full',
      device: { ...makeReport().device, productId: 0x5001, product: 'DualBoard', deviceVersion: '2.0.0', usbVersion: null },
      interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [] }],
      collections: [{ usagePage: 0xffb0, usage: 1, inputs: [{ id: 0, bytes: 64 }], outputs: [], features: [] }],
      verdict: 'platform',
      user: { model: 'M-Platform', software: 'Sw2' },
    });
    expect((await postReport(baseUrl, vPlatform)).status).toBe(200);

    // Group 2 (1CA6:5002, Everglide, NoneBeatsReceiver): verify C-3 order where `none` beats `receiver`
    const vRec2 = makeReport({
      device: { ...makeReport().device, productId: 0x5002, product: 'NoneBeatsRec', deviceVersion: '1.0.0' },
      collections: [{ usagePage: 0xff80, usage: 1, inputs: [], outputs: [], features: [] }],
      verdict: 'receiver',
      user: { model: 'R2', software: '' },
    });
    const vNone2 = makeReport({
      device: { ...makeReport().device, productId: 0x5002, product: 'NoneBeatsRec', deviceVersion: '2.0.0' },
      hid: 'empty',
      collections: [],
      verdict: 'none',
      user: { model: 'N2', software: '' },
    });
    expect((await postReport(baseUrl, vRec2)).status).toBe(200);
    expect((await postReport(baseUrl, vNone2)).status).toBe(200);

    // Group 3 (single variant: VARIANTS column must stay empty)
    const vSingle = makeReport({
      device: { ...makeReport().device, productId: 0x5003, product: 'SoloBoard', deviceVersion: '1.0.0' },
      collections: [{ usagePage: 0xff60, usage: 0x61, inputs: [], outputs: [], features: [] }],
      verdict: 'via',
      user: { model: 'Solo', software: '' },
    });
    expect((await postReport(baseUrl, vSingle)).status).toBe(200);

    // Table check
    const tableRes = runList(['--db', dbPath]);
    expect(tableRes.exitCode).toBe(0);
    const lines = (tableRes.stdout ?? '').trim().split('\n');
    expect(lines).toHaveLength(4); // header + 3 groups

    const dualLine = lines.find((l) => l.includes('1CA6:5001'))!;
    expect(dualLine).toContain('DualBoard');
    expect(dualLine).toContain('platform');
    expect(dualLine).toContain('2026-12-20');
    expect(dualLine).toContain('2026-12-22');
    expect(dualLine).toContain('M-Receiver');
    expect(dualLine).toContain('M-Skipped');
    expect(dualLine).toContain('M-Platform');
    // Count = 2 + 1 + 1 = 4, variants = 3
    expect(dualLine).toMatch(/platform\s+4\s+3\s+2026-12-20\s+2026-12-22/);

    const noneBeatsRecLine = lines.find((l) => l.includes('1CA6:5002'))!;
    expect(noneBeatsRecLine).toMatch(/none\s+2\s+2\s+2026-12-22/);

    const soloLine = lines.find((l) => l.includes('1CA6:5003'))!;
    // Single variant: count = 1, variants column blank (no "1" between count and date)
    expect(soloLine).toMatch(/via\s+1\s+2026-12-22/);

    // --json check: all 3 variants returned as an array, richer first (full -> read -> skipped)
    const jsonRes = runList(['--db', dbPath, '--json', '1CA6:5001']);
    expect(jsonRes.exitCode).toBe(0);
    const variants = JSON.parse(jsonRes.stdout ?? '[]') as Array<{
      count: number;
      firstSeen: string;
      lastSeen: string;
      userTexts: Array<{ model: string; software: string }>;
      report: { hid: string; verdict: string; device: { deviceVersion: string } };
    }>;
    expect(variants).toHaveLength(3);
    expect(variants.map((v) => v.report.hid)).toEqual(['full', 'read', 'skipped']);
    expect(variants[0].count).toBe(1);
    expect(variants[0].report.verdict).toBe('platform');
    expect(variants[0].userTexts).toEqual([{ model: 'M-Platform', software: 'Sw2' }]);
    expect(variants[1].count).toBe(2);
    expect(variants[1].firstSeen).toBe('2026-12-20T10:00:00.000Z');
    expect(variants[1].report.verdict).toBe('receiver');
    expect(variants[2].count).toBe(1);
    expect(variants[2].report.verdict).toBe('unknown');
  });

  it('C-4: accepts a max-limit report built with buildReport/reportFile (3-byte UTF-8 and quotes/backslashes) with HTTP 200', async () => {
    const { baseUrl } = await startTestApp({ maxPerAddrPerDay: 20 });

    const maxInterfaces = Array.from({ length: 32 }, (_, i) => ({
      number: i,
      class: 255,
      subclass: 255,
      protocol: 255,
      endpoints: [
        { direction: 'in' as const, type: 'isochronous' as const, packetSize: 65535 },
        { direction: 'out' as const, type: 'isochronous' as const, packetSize: 65535 },
      ],
    }));

    // 64 collections * 8 report sizes each = 512 total report sizes
    const maxCollections = Array.from({ length: 64 }, (_, i) => ({
      usagePage: 0xff00 + i,
      usage: 65535,
      inputs: [
        { id: 250, bytes: 65535 },
        { id: 251, bytes: 65535 },
        { id: 252, bytes: 65535 },
      ],
      outputs: [
        { id: 253, bytes: 65535 },
        { id: 254, bytes: 65535 },
        { id: 255, bytes: 65535 },
      ],
      features: [
        { id: 248, bytes: 65535 },
        { id: 249, bytes: 65535 },
      ],
    }));

    // 1. 3-byte UTF-8 characters at every string max
    const rUtf8 = buildReport({
      source: 'web',
      hid: 'read',
      device: {
        vendorId: 65535,
        productId: 65535,
        maker: '键'.repeat(128),
        product: 'ế'.repeat(128),
        deviceVersion: '255.15.15',
        usbVersion: '255.15.15',
      },
      interfaces: maxInterfaces,
      collections: maxCollections,
      model: '盘'.repeat(80),
      software: '网'.repeat(200),
      now: new Date('2026-12-22T12:00:00.000Z'),
    });
    const fileUtf8 = reportFile(rUtf8);
    expect(Buffer.from(fileUtf8.body, 'utf8').length).toBeLessThanOrEqual(32_768);
    const resUtf8 = await postReport(baseUrl, fileUtf8.body);
    expect(resUtf8.status).toBe(200);
    expect(await resUtf8.json()).toEqual({ ok: true, verdict: 'vendor', known: false });

    // 2. Quotes and backslashes (2x JSON expansion) at every string max
    const rEscaped = buildReport({
      source: 'web',
      hid: 'read',
      device: {
        vendorId: 65535,
        productId: 65534,
        maker: '"\\'.repeat(64),
        product: '\\"'.repeat(64),
        deviceVersion: '255.15.15',
        usbVersion: '255.15.15',
      },
      interfaces: maxInterfaces,
      collections: maxCollections,
      model: '"\\'.repeat(40),
      software: '\\"'.repeat(100),
      now: new Date('2026-12-22T12:00:00.000Z'),
    });
    const fileEscaped = reportFile(rEscaped);
    expect(Buffer.from(fileEscaped.body, 'utf8').length).toBeLessThanOrEqual(32_768);
    const resEscaped = await postReport(baseUrl, fileEscaped.body);
    expect(resEscaped.status).toBe(200);
    expect(await resEscaped.json()).toEqual({ ok: true, verdict: 'vendor', known: false });
  });

  it('matches src/kbi/sanitize.ts cleanText identically over all BMP chars, tag chars, lone surrogates, split surrogates, and emoji cuts', () => {
    // Every BMP code unit U+0000..U+FFFF between two letters
    for (let cp = 0; cp <= 0xffff; cp++) {
      const sample = `a${String.fromCharCode(cp)}b`;
      const expected = pageCleanText(sample, 128);
      const actual = cleanText(sample, 128);
      if (actual !== expected) {
        throw new Error(`cleanText mismatch at U+${cp.toString(16).toUpperCase().padStart(4, '0')}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
      }
    }

    // All Unicode tag characters U+E0000..U+E007F
    for (let cp = 0xe0000; cp <= 0xe007f; cp++) {
      const sample = `a${String.fromCodePoint(cp)}b`;
      expect(cleanText(sample, 128)).toBe(pageCleanText(sample, 128));
    }

    // Lone surrogates and surrogate pairs split by removed characters
    const tricky = [
      '\uD800',
      '\uDC00',
      '\uDC00\uD800',
      'x\uD83D\u0000\uDE00y',
      'x\uD83D\u200B\uDE00y',
      'x\uD83D\u202E\uDE00y',
      'x\uD83D\u{E0001}\uDE00y',
      '  \u00A0a\t\n\rb  ',
      '<b>html & "quotes"</b>',
    ];
    for (const s of tricky) {
      expect(cleanText(s, 128), JSON.stringify(s)).toBe(pageCleanText(s, 128));
    }

    // Cuts at every length around an emoji
    const emojiSamples = ['a😀b', '😀😀c', 'a 😀 b', '😀'];
    for (const s of emojiSamples) {
      for (let len = 0; len <= 10; len++) {
        expect(cleanText(s, len), `${s} @ ${len}`).toBe(pageCleanText(s, len));
      }
    }
  });
});
