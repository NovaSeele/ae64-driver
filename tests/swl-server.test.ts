// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createApp } from '../server/keyboard-info/lib/app.mjs';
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
const nodeUrl = (await import('node:url' as string)) as { pathToFileURL(p: string): { href: string } };

const tempDirs: string[] = [];
const activeApps: Array<{ close(): Promise<void> }> = [];

function makeTempDir(prefix = 'swl-server-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function makeSwitchList(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'everdriver.switch-list/1',
    app: '0.6.0',
    source: 'web',
    createdAt: '2026-12-23T01:00:00.000Z',
    board: '0030000d',
    vidPid: '1CA6:300D',
    kind: 'v2',
    from: 'hub.xsyd.top',
    rows: [
      [1, 3500, 100, 'Skyline Magnetic', 'Everglide', '#7aa2f7'],
      [2, 3400, 95, 'Sticky Rice V2', 'Everglide', '#e0af68'],
    ],
    ...overrides,
  };
}

function makeSwitchShape(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'everdriver.switch-shape/1',
    app: '0.6.0',
    source: 'web',
    createdAt: '2026-12-23T01:00:00.000Z',
    board: '00300099',
    vidPid: null,
    kind: '',
    from: 'hub.xsyd.top',
    names: {
      performance: ['axisList', 'isAxisStatus'],
      device: ['info', 'connected'],
    },
    ...overrides,
  };
}

function makeKbiReport(overrides: Record<string, unknown> = {}) {
  return {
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
    user: { model: 'AE64 Max', software: 'EverDriver' },
    ...overrides,
  };
}

function postBody(
  baseUrl: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return fetch(`${baseUrl}/api/keyboard-info`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-KBI-Addr': '198.51.100.10',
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

describe('switch schemas validation, exact keys, and privacy rejections', () => {
  it('accepts valid switch-list/1 and switch-shape/1 payloads including optional group/colour, null vidPid, and max limits', async () => {
    const { dbPath, baseUrl } = await startTestApp({ maxPerAddrPerDay: 50 });

    // Full list with lowercase vidPid normalized to uppercase and uppercase from normalized to lowercase
    const r1 = await postBody(
      baseUrl,
      makeSwitchList({
        vidPid: '1ca6:300d',
        from: 'HUB.XSYD.TOP',
        source: 'desktop',
        rows: [
          [0, 0, 0, 'Min Switch'],
          [65535, 65535, 65535, 'Max Switch', 'GroupOnly'],
          [42, 3500, 100, 'Full Switch', 'Linear', '#112233'],
        ],
      }),
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect(await r1.json()).toEqual({ ok: true, known: false });

    // 400 rows (max) with empty from and null vidPid
    const maxRows = Array.from({ length: 400 }, (_, i) => [i, 3500, 100, `Sw${i}`]);
    const r400 = await postBody(
      baseUrl,
      makeSwitchList({ board: '0030000e', vidPid: null, from: '', rows: maxRows }),
    );
    expect(r400.status).toBe(200);
    expect(await r400.json()).toEqual({ ok: true, known: false });

    // Valid switch-shape/1 with 60 stores * 60 short fields (under 32 KB)
    const maxNames: Record<string, string[]> = {};
    for (let s = 0; s < 60; s++) {
      maxNames[`s${s}`] = Array.from({ length: 60 }, (_, f) => `f${f}`);
    }
    const rShape = await postBody(
      baseUrl,
      makeSwitchShape({ board: '0030000f', names: maxNames }),
    );
    expect(rShape.status).toBe(200);
    expect(await rShape.json()).toEqual({ ok: true, known: false });

    // Verify stored normalization
    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare('SELECT vid_pid, from_host, row_count, report_json FROM switch_reports WHERE board = ?')
        .get('0030000d');
      expect(row?.vid_pid).toBe('1CA6:300D');
      expect(row?.from_host).toBe('hub.xsyd.top');
      expect(row?.row_count).toBe(3);
      const parsed = JSON.parse(String(row?.report_json)) as { rows: unknown[] };
      expect(parsed.rows).toEqual([
        [0, 0, 0, 'Min Switch', '', ''],
        [65535, 65535, 65535, 'Max Switch', 'GroupOnly', ''],
        [42, 3500, 100, 'Full Switch', 'Linear', '#112233'],
      ]);
    } finally {
      db.close();
    }
  });

  it('refuses missing keys, extra keys, and serial/token/cookie/account fields on both schemas', async () => {
    const { baseUrl } = await startTestApp({ maxPerAddrPerDay: 100 });

    const listKeys = ['schema', 'app', 'source', 'createdAt', 'board', 'vidPid', 'kind', 'from', 'rows'];
    for (const k of listKeys) {
      const copy = { ...makeSwitchList() } as Record<string, unknown>;
      delete copy[k];
      const res = await postBody(baseUrl, copy);
      expect(res.status, `list missing ${k}`).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_report' });
    }

    const shapeKeys = ['schema', 'app', 'source', 'createdAt', 'board', 'vidPid', 'kind', 'from', 'names'];
    for (const k of shapeKeys) {
      const copy = { ...makeSwitchShape() } as Record<string, unknown>;
      delete copy[k];
      const res = await postBody(baseUrl, copy);
      expect(res.status, `shape missing ${k}`).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_report' });
    }

    const sensitiveFields: Array<[string, unknown]> = [
      ['serial', 'SN-123456'],
      ['sn', 'ABCDEF012345'],
      ['serialNumber', '999999'],
      ['token', 'eyJhbGciOiJIUzI1NiJ9.secret'],
      ['cookie', 'session=abc123'],
      ['cookies', 'sid=xyz'],
      ['account', 'user@example.com'],
      ['user', { id: 1, name: 'alice' }],
      ['auth', 'Bearer secret'],
      ['headers', { Authorization: 'Bearer x' }],
      ['extra', 1],
    ];
    for (const [key, value] of sensitiveFields) {
      const resList = await postBody(baseUrl, { ...makeSwitchList(), [key]: value });
      expect(resList.status, `list extra ${key}`).toBe(400);
      expect(await resList.json()).toEqual({ ok: false, error: 'invalid_report' });

      const resShape = await postBody(baseUrl, { ...makeSwitchShape(), [key]: value });
      expect(resShape.status, `shape extra ${key}`).toBe(400);
      expect(await resShape.json()).toEqual({ ok: false, error: 'invalid_report' });
    }

    // Swapped body key (rows on shape, names on list) refused
    expect((await postBody(baseUrl, { ...makeSwitchList(), names: {} })).status).toBe(400);
    expect((await postBody(baseUrl, { ...makeSwitchShape(), rows: [[1, 3500, 100, 'A']] })).status).toBe(400);
  });

  it('enforces strict field formats, ranges, and caps on switch-list/1 and switch-shape/1', async () => {
    const { baseUrl } = await startTestApp({ maxPerAddrPerDay: 100 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['bad app', makeSwitchList({ app: '0.6.0 bad' })],
      ['bad source', makeSwitchList({ source: 'cli' })],
      ['bad createdAt', makeSwitchList({ createdAt: '2026-02-30T00:00:00.000Z' })],
      ['board uppercase', makeSwitchList({ board: '0030000D' })],
      ['board too short', makeSwitchList({ board: '003000d' })],
      ['board too long', makeSwitchList({ board: '0030000d0' })],
      ['board non-hex', makeSwitchList({ board: '0030000g' })],
      ['vidPid empty', makeSwitchList({ vidPid: '' })],
      ['vidPid short', makeSwitchList({ vidPid: '1CA6:300' })],
      ['vidPid bad sep', makeSwitchList({ vidPid: '1CA6-300D' })],
      ['vidPid non-hex', makeSwitchList({ vidPid: '1CA6:ZZZZ' })],
      ['vidPid number', makeSwitchList({ vidPid: 0x1ca6 })],
      ['kind > 60', makeSwitchList({ kind: 'k'.repeat(61) })],
      ['kind non-string', makeSwitchList({ kind: 2 })],
      ['from > 80', makeSwitchList({ from: `${'a'.repeat(40)}.${'b'.repeat(40)}` })],
      ['from URL', makeSwitchList({ from: 'https://hub.xsyd.top' })],
      ['from path', makeSwitchList({ from: 'hub.xsyd.top/api' })],
      ['from query', makeSwitchList({ from: 'hub.xsyd.top?token=1' })],
      ['from port', makeSwitchList({ from: 'hub.xsyd.top:443' })],
      ['from userinfo', makeSwitchList({ from: 'user@hub.xsyd.top' })],
      ['from double dot', makeSwitchList({ from: 'hub..xsyd.top' })],
      ['from leading dash', makeSwitchList({ from: '-hub.xsyd.top' })],
      ['from control char', makeSwitchList({ from: 'hub.\x1bxsyd.top' })],
      ['rows empty', makeSwitchList({ rows: [] })],
      ['rows 401', makeSwitchList({ rows: Array.from({ length: 401 }, (_, i) => [i, 3500, 100, 'A']) })],
      ['row too short (3)', makeSwitchList({ rows: [[1, 3500, 100]] })],
      ['row too long (7)', makeSwitchList({ rows: [[1, 3500, 100, 'A', 'G', '#fff', 'x']] })],
      ['row object', makeSwitchList({ rows: [{ id: 1 }] })],
      ['row id negative', makeSwitchList({ rows: [[-1, 3500, 100, 'A']] })],
      ['row id > 65535', makeSwitchList({ rows: [[65536, 3500, 100, 'A']] })],
      ['row rangeUm float', makeSwitchList({ rows: [[1, 3500.5, 100, 'A']] })],
      ['row coeff string', makeSwitchList({ rows: [[1, 3500, '100', 'A']] })],
      ['row name > 40', makeSwitchList({ rows: [[1, 3500, 100, 'n'.repeat(41)]] })],
      ['row group > 60', makeSwitchList({ rows: [[1, 3500, 100, 'A', 'g'.repeat(61)]] })],
      ['row group null', makeSwitchList({ rows: [[1, 3500, 100, 'A', null]] })],
      ['row colour > 60', makeSwitchList({ rows: [[1, 3500, 100, 'A', 'G', 'c'.repeat(61)]] })],
      ['row colour null', makeSwitchList({ rows: [[1, 3500, 100, 'A', 'G', null]] })],
      ['names array', makeSwitchShape({ names: [] })],
      ['names null', makeSwitchShape({ names: null })],
      [
        'names 61 stores',
        makeSwitchShape({
          names: Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`s${i}`, []])),
        }),
      ],
      [
        'names 61 fields',
        makeSwitchShape({
          names: { perf: Array.from({ length: 61 }, (_, i) => `f${i}`) },
        }),
      ],
      ['names store key > 80', makeSwitchShape({ names: { ['k'.repeat(81)]: ['a'] } })],
      ['names field > 80', makeSwitchShape({ names: { perf: ['f'.repeat(81)] } })],
      ['names non-array store value', makeSwitchShape({ names: { perf: 'axisList' } })],
      ['names non-string field', makeSwitchShape({ names: { perf: [123] } })],
    ];

    for (const [label, body] of invalidCases) {
      const res = await postBody(baseUrl, body);
      expect(res.status, label).toBe(400);
      expect(await res.json(), label).toEqual({ ok: false, error: 'invalid_report' });
    }
  });

  it('handles __proto__-like keys safely (refused at root, harmless inside names) and cleans hostile strings', async () => {
    const { dbPath, baseUrl } = await startTestApp({ maxPerAddrPerDay: 50 });

    // __proto__ at root on both schemas -> 400 invalid_report
    const protoList = JSON.stringify(makeSwitchList()).replace('{', '{"__proto__":{"polluted":true},');
    expect((await postBody(baseUrl, protoList)).status).toBe(400);

    const protoShape = JSON.stringify(makeSwitchShape()).replace('{', '{"__proto__":{"polluted":true},');
    expect((await postBody(baseUrl, protoShape)).status).toBe(400);

    // __proto__ inside names with object value -> 400 invalid_report (not an array of strings)
    const protoNamesObj = JSON.stringify(makeSwitchShape()).replace(
      '"names":{',
      '"names":{"__proto__":{"polluted":true},',
    );
    expect((await postBody(baseUrl, protoNamesObj)).status).toBe(400);

    // __proto__, constructor, prototype, toString, hasOwnProperty inside names as valid string lists -> harmless
    const rawProtoNames = JSON.stringify(makeSwitchShape({ board: '00300011', names: {} })).replace(
      '"names":{}',
      '"names":{"__proto__":["polluted"],"constructor":["ctor"],"prototype":["proto"],"toString":["ts"],"hasOwnProperty":["hop"],"perf":["axisList"]}',
    );
    const resProto = await postBody(baseUrl, rawProtoNames);
    expect(resProto.status).toBe(200);
    expect(await resProto.json()).toEqual({ ok: true, known: false });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // list.mjs --switches --json also handles __proto__-like keys safely
    const protoListOut = runList(['--db', dbPath, '--switches', '--json', '00300011']);
    expect(protoListOut.exitCode).toBe(0);
    expect(protoListOut.stdout).toContain('"__proto__"');
    expect(protoListOut.stdout).toContain('"constructor"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Hostile strings within length limit -> accepted & cleaned (HTML preserved)
    const dirtyList = makeSwitchList({
      board: '00300012',
      kind: 'v2\u0000\u001b[31m\u202E',
      rows: [
        [
          1,
          3500,
          100,
          '<b>Sw</b>\u0007\u009b2J  \u200B\u{E0001}A',
          'Grp\u001b]0;pwn\u0007\u2066  1',
          '#ff\u202E0000\uFEFF',
        ],
      ],
    });
    expect((await postBody(baseUrl, dirtyList)).status).toBe(200);

    // 10 000 char strings refused with 400
    expect((await postBody(baseUrl, makeSwitchList({ kind: 'A'.repeat(10_000) }))).status).toBe(400);
    expect((await postBody(baseUrl, makeSwitchList({ rows: [[1, 3500, 100, 'A'.repeat(10_000)]] }))).status).toBe(400);

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare('SELECT kind, report_json FROM switch_reports WHERE board = ?')
        .get('00300012');
      expect(row?.kind).toBe('v2[31m');
      const stored = JSON.parse(String(row?.report_json)) as { rows: unknown[] };
      expect(stored.rows).toEqual([[1, 3500, 100, '<b>Sw</b>2J A', 'Grp]0;pwn 1', '#ff0000']]);
    } finally {
      db.close();
    }
  });

  it('returns exact kbi/1 error for unknown or missing schema', async () => {
    const { baseUrl } = await startTestApp({ maxPerAddrPerDay: 50 });

    for (const bad of [
      {},
      { schema: 'unknown/1' },
      { ...makeSwitchList(), schema: 'everdriver.switch-list/2' },
      { ...makeSwitchShape(), schema: 'everdriver.switch-shape/2' },
      '{"__proto__":{"schema":"everdriver.switch-list/1"}}',
    ]) {
      const res = await postBody(baseUrl, bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_report' });
    }
  });
});

describe('switch HTTP parity: CORS, 32 KB limit, timeouts, and shared per-address rate limit', () => {
  it('enforces the same CORS allowlist, 32 KB limit (Content-Length and chunked), Content-Type, and address checks', async () => {
    const { baseUrl, port } = await startTestApp({ maxPerAddrPerDay: 50 });

    for (const origin of [
      'https://everdriver.novaseele.com',
      'http://tauri.localhost',
      'https://tauri.localhost',
    ]) {
      const ok = await postBody(baseUrl, makeSwitchList(), { Origin: origin });
      expect(ok.status).toBe(200);
      expect(ok.headers.get('access-control-allow-origin')).toBe(origin);
    }

    const badOrigin = await postBody(baseUrl, makeSwitchList(), { Origin: 'https://evil.example' });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get('access-control-allow-origin')).toBeNull();
    expect(await badOrigin.json()).toEqual({ ok: false, error: 'forbidden_origin' });

    const wrongType = await fetch(`${baseUrl}/api/keyboard-info`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-KBI-Addr': '198.51.100.11' },
      body: JSON.stringify(makeSwitchList()),
    });
    expect(wrongType.status).toBe(415);

    // > 32 KB switch list rejected with 413
    const hugeList = makeSwitchList({
      rows: Array.from({ length: 400 }, (_, i) => [
        i,
        3500,
        100,
        `Switch-${i}-${'N'.repeat(25)}`,
        `Group-${'G'.repeat(50)}`,
        `Colour-${'C'.repeat(50)}`,
      ]),
    });
    const hugeJson = JSON.stringify(hugeList);
    expect(Buffer.from(hugeJson, 'utf8').length).toBeGreaterThan(32_768);
    const tooBig = await postBody(baseUrl, hugeJson);
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({ ok: false, error: 'payload_too_large' });

    // Chunked > 32 KB without Content-Length -> 413
    const rawChunked = await sendRawTcp(port, (sock) => {
      sock.write(
        'POST /api/keyboard-info HTTP/1.1\r\n' +
          'Host: 127.0.0.1\r\n' +
          'Content-Type: application/json\r\n' +
          'X-KBI-Addr: 198.51.100.12\r\n' +
          'Transfer-Encoding: chunked\r\n\r\n',
      );
      const half = Math.ceil(hugeJson.length / 2);
      const c1 = hugeJson.slice(0, half);
      const c2 = hugeJson.slice(half);
      sock.write(`${Buffer.from(c1, 'utf8').length.toString(16)}\r\n${c1}\r\n`);
      sock.write(`${Buffer.from(c2, 'utf8').length.toString(16)}\r\n${c2}\r\n`);
      sock.write('0\r\n\r\n');
    });
    expect(rawChunked).toContain('HTTP/1.1 413');
    expect(rawChunked).toContain('"payload_too_large"');
  });

  it('shares the per-address daily rate limit across kbi/1, switch-list/1, and switch-shape/1', async () => {
    let clock = Date.UTC(2026, 11, 22, 23, 55, 0);
    const { baseUrl } = await startTestApp({ now: () => clock, maxPerAddrPerDay: 3 });

    expect((await postBody(baseUrl, makeKbiReport(), { 'X-KBI-Addr': '198.51.100.20' })).status).toBe(200);
    expect((await postBody(baseUrl, makeSwitchList(), { 'X-KBI-Addr': '::ffff:198.51.100.20' })).status).toBe(200);
    expect((await postBody(baseUrl, makeSwitchShape(), { 'X-KBI-Addr': '198.51.100.20' })).status).toBe(200);

    const limited = await postBody(baseUrl, makeSwitchList(), {
      'X-KBI-Addr': '198.51.100.20',
      Origin: 'https://everdriver.novaseele.com',
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('access-control-allow-origin')).toBe('https://everdriver.novaseele.com');
    expect(await limited.json()).toEqual({ ok: false, error: 'rate_limited' });

    // Resets next UTC day
    clock = Date.UTC(2026, 11, 23, 0, 0, 1);
    expect((await postBody(baseUrl, makeSwitchList(), { 'X-KBI-Addr': '198.51.100.20' })).status).toBe(200);
  });
});

describe('switch deduplication, fullness replacement, and independent caps', () => {
  it('deduplicates lists ignoring colours/groups/metadata/order and keeps the fullest version', async () => {
    let clock = Date.UTC(2026, 11, 20, 10, 0, 0);
    const { app, dbPath, baseUrl } = await startTestApp({ now: () => clock, maxPerAddrPerDay: 50 });

    const bareRows = [
      [2, 3400, 95, 'Sticky Rice V2'],
      [1, 3500, 100, 'Skyline Magnetic'],
    ];
    const groupOnlyRows = [
      [1, 3500, 100, 'Skyline Magnetic', 'Everglide'],
      [2, 3400, 95, 'Sticky Rice V2', 'Everglide'],
    ];
    const fullRows = [
      [1, 3500, 100, 'Skyline Magnetic', 'Everglide', '#7aa2f7'],
      [2, 3400, 95, 'Sticky Rice V2', 'Everglide', '#e0af68'],
    ];

    // 1. Bare list (no groups, no colours, no vidPid) -> new
    const r1 = await postBody(
      baseUrl,
      makeSwitchList({ vidPid: null, from: 'v2-dev.xsyd.top', rows: bareRows }),
    );
    expect(await r1.json()).toEqual({ ok: true, known: false });

    // 2. Groups-only copy -> same identity, upgrades stored version
    clock = Date.UTC(2026, 11, 21, 10, 0, 0);
    const r2 = await postBody(
      baseUrl,
      makeSwitchList({ vidPid: null, from: 'v2-dev.xsyd.top', rows: groupOnlyRows }),
    );
    expect(await r2.json()).toEqual({ ok: true, known: true });

    // 3. Full copy (groups + colours + vidPid) -> same identity, upgrades stored version
    clock = Date.UTC(2026, 11, 22, 10, 0, 0);
    const r3 = await postBody(
      baseUrl,
      makeSwitchList({ vidPid: '1CA6:300D', from: 'hub.xsyd.top', rows: fullRows }),
    );
    expect(await r3.json()).toEqual({ ok: true, known: true });

    // 4. Another bare copy arrives AFTER full -> counted, does NOT downgrade stored full version
    clock = Date.UTC(2026, 11, 23, 10, 0, 0);
    const r4 = await postBody(
      baseUrl,
      makeSwitchList({ vidPid: null, from: '', rows: bareRows }),
    );
    expect(await r4.json()).toEqual({ ok: true, known: true });

    // 5. Different kind on same board -> separate row
    const rDiffKind = await postBody(
      baseUrl,
      makeSwitchList({ kind: 'v1', rows: fullRows }),
    );
    expect(await rDiffKind.json()).toEqual({ ok: true, known: false });

    // 6. Shape for same board & kind -> separate row; reordered keys/fields deduplicate
    const shape1 = makeSwitchShape({
      board: '0030000d',
      kind: 'v2',
      names: { b: ['z', 'a'], a: ['x'] },
    });
    const shape2 = makeSwitchShape({
      board: '0030000d',
      kind: 'v2',
      from: 'v2-dev.xsyd.top',
      names: { a: ['x'], b: ['a', 'z'] },
    });
    expect(await (await postBody(baseUrl, shape1)).json()).toEqual({ ok: true, known: false });
    expect(await (await postBody(baseUrl, shape2)).json()).toEqual({ ok: true, known: true });

    // Persists across restart
    await app.close();
    const restarted = await startTestApp({ dbPath, now: () => clock, maxPerAddrPerDay: 50 });
    expect(await (await postBody(restarted.baseUrl, makeSwitchList({ rows: bareRows }))).json()).toEqual({
      ok: true,
      known: true,
    });

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          'SELECT schema, board, vid_pid, kind, from_host, count, first_seen, last_seen, report_json FROM switch_reports ORDER BY schema ASC, kind DESC',
        )
        .all();
      expect(rows).toHaveLength(3);

      const v2List = rows.find((r) => r.schema === 'everdriver.switch-list/1' && r.kind === 'v2')!;
      expect(v2List.count).toBe(5);
      expect(v2List.vid_pid).toBe('1CA6:300D');
      expect(v2List.from_host).toBe('hub.xsyd.top');
      expect(v2List.first_seen).toBe('2026-12-20T10:00:00.000Z');
      expect(v2List.last_seen).toBe('2026-12-23T10:00:00.000Z');
      expect((JSON.parse(String(v2List.report_json)) as { rows: unknown[] }).rows).toEqual(fullRows);

      const shapeRow = rows.find((r) => r.schema === 'everdriver.switch-shape/1')!;
      expect(shapeRow.count).toBe(2);
    } finally {
      db.close();
    }
  });

  it('counts daily new cap for switches independently of kbi/1, survives restart, and resets next UTC day', async () => {
    let clock = Date.UTC(2026, 11, 22, 10, 0, 0);
    const { app, dbPath, baseUrl } = await startTestApp({
      now: () => clock,
      maxNewPerDay: 2,
      maxPerAddrPerDay: 50,
    });

    // Fill kbi/1 daily cap (2/2)
    expect((await postBody(baseUrl, makeKbiReport({ device: { ...makeKbiReport().device, productId: 1 } }))).status).toBe(200);
    expect((await postBody(baseUrl, makeKbiReport({ device: { ...makeKbiReport().device, productId: 2 } }))).status).toBe(200);
    const kbiCapped = await postBody(baseUrl, makeKbiReport({ device: { ...makeKbiReport().device, productId: 3 } }));
    expect(kbiCapped.status).toBe(503);
    expect(await kbiCapped.json()).toEqual({ ok: false, error: 'daily_cap' });

    // Switches have their own quota (2/2) even though kbi/1 is full
    expect((await postBody(baseUrl, makeSwitchList({ board: '00000001' }))).status).toBe(200);
    expect((await postBody(baseUrl, makeSwitchShape({ board: '00000002' }))).status).toBe(200);

    // 3rd new switch entry -> 503 daily_cap
    const swCapped = await postBody(baseUrl, makeSwitchList({ board: '00000003' }));
    expect(swCapped.status).toBe(503);
    expect(await swCapped.json()).toEqual({ ok: false, error: 'daily_cap' });

    // Already-known switch list still accepted
    const swKnown = await postBody(baseUrl, makeSwitchList({ board: '00000001' }));
    expect(swKnown.status).toBe(200);
    expect(await swKnown.json()).toEqual({ ok: true, known: true });

    // Restart -> cap still enforced
    await app.close();
    const restarted = await startTestApp({
      dbPath,
      now: () => clock,
      maxNewPerDay: 2,
      maxPerAddrPerDay: 50,
    });
    expect((await postBody(restarted.baseUrl, makeSwitchList({ board: '00000003' }))).status).toBe(503);

    // Next UTC day -> accepted
    clock = Date.UTC(2026, 11, 23, 0, 1, 0);
    const nextDay = await postBody(restarted.baseUrl, makeSwitchList({ board: '00000003' }));
    expect(nextDay.status).toBe(200);
    expect(await nextDay.json()).toEqual({ ok: true, known: false });
  });

  it('returns 503 storage_full instead of crashing when DB hits maxDbBytes', async () => {
    const { baseUrl } = await startTestApp({
      maxDbBytes: 4096 * 14,
      maxPerAddrPerDay: 200,
      maxNewPerDay: 200,
    });

    let okCount = 0;
    let hit503 = false;
    for (let i = 1; i <= 40; i++) {
      const board = i.toString(16).padStart(8, '0');
      const rows = Array.from({ length: 20 }, (_, j) => [
        j,
        3500,
        100,
        `Switch-${i}-${j}-${'X'.repeat(16)}`,
        `Group-${'G'.repeat(30)}`,
        `#abcdef`,
      ]);
      const res = await postBody(baseUrl, makeSwitchList({ board, rows }));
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
  });
});

describe('list.mjs --switches, sanitization, and default output parity', () => {
  it('lists switches in table and JSON modes, sanitizes tampered DBs, and keeps default output unchanged', async () => {
    let clock = Date.UTC(2026, 11, 21, 12, 0, 0);
    const { app, dbPath, baseUrl } = await startTestApp({ now: () => clock, maxPerAddrPerDay: 50 });

    // Insert kbi/1 report and snapshot default list.mjs output BEFORE inserting any switches
    expect((await postBody(baseUrl, makeKbiReport())).status).toBe(200);
    const kbiTableBefore = runList(['--db', dbPath]);
    const kbiJsonBefore = runList(['--db', dbPath, '--json', '1CA6:300D']);
    expect(kbiTableBefore.exitCode).toBe(0);
    expect(kbiJsonBefore.exitCode).toBe(0);

    // Insert switch list (twice across two days) and switch shape on same board + another board
    expect((await postBody(baseUrl, makeSwitchList({ board: '0030000d' }))).status).toBe(200);
    clock = Date.UTC(2026, 11, 22, 12, 0, 0);
    expect((await postBody(baseUrl, makeSwitchList({ board: '0030000d' }))).status).toBe(200);
    expect((await postBody(baseUrl, makeSwitchShape({ board: '0030000d', kind: 'unknown' }))).status).toBe(200);
    expect((await postBody(baseUrl, makeSwitchShape({ board: '003000aa', from: 'v2-dev.xsyd.top' }))).status).toBe(200);

    // Default output (without --switches) is byte-for-byte identical
    expect(runList(['--db', dbPath])).toEqual(kbiTableBefore);
    expect(runList(['--db', dbPath, '--json', '1CA6:300D'])).toEqual(kbiJsonBefore);

    // Table mode via runList
    const swTable = runList(['--db', dbPath, '--switches']);
    expect(swTable.exitCode).toBe(0);
    const lines = (swTable.stdout ?? '').trim().split('\n');
    expect(lines[0]).toMatch(/^BOARD\s+KIND\s+ROWS\s+COUNT\s+FIRST\s+LAST\s+FROM$/);
    expect(lines).toHaveLength(4); // header + 3 entries
    const listLine = lines.find((l) => l.includes('0030000d') && l.includes('v2'))!;
    expect(listLine).toMatch(/0030000d\s+v2\s+2\s+2\s+2026-12-21\s+2026-12-22\s+hub\.xsyd\.top/);
    const shapeLine = lines.find((l) => l.includes('003000aa'))!;
    expect(shapeLine).toMatch(/003000aa\s+shape\s+1\s+2026-12-22\s+2026-12-22\s+v2-dev\.xsyd\.top/);

    // JSON mode (both flag orders, case-insensitive board arg; lists before shapes)
    const swJson1 = runList(['--db', dbPath, '--switches', '--json', '0030000D']);
    const swJson2 = runList(['--db', dbPath, '--json', '0030000d', '--switches']);
    expect(swJson1.exitCode).toBe(0);
    expect(swJson2.stdout).toBe(swJson1.stdout);
    const entries = JSON.parse(swJson1.stdout ?? '[]') as Array<{
      count: number;
      firstSeen: string;
      lastSeen: string;
      report: { schema: string; board: string; rows?: unknown[]; names?: Record<string, string[]> };
    }>;
    expect(entries).toHaveLength(2);
    expect(entries[0].report.schema).toBe('everdriver.switch-list/1');
    expect(entries[0].count).toBe(2);
    expect(entries[0].firstSeen).toBe('2026-12-21T12:00:00.000Z');
    expect(entries[0].lastSeen).toBe('2026-12-22T12:00:00.000Z');
    expect(entries[1].report.schema).toBe('everdriver.switch-shape/1');

    // Error cases
    expect(runList(['--db', dbPath, '--switches', '--json', 'bad']).exitCode).toBe(1);
    expect(runList(['--db', dbPath, '--switches', '--json', 'deadbeef']).exitCode).toBe(1);
    expect(runList(['--db', dbPath, '--switches', '--json']).exitCode).toBe(1);

    // Tamper DB directly with raw control & bidi chars and run real CLI subprocess
    await app.close();
    const rw = new nodeSqlite.DatabaseSync(dbPath);
    try {
      const poison = 'v2\x1b[31m\r\n\x07\x9b2J\u202Etail\x00cut';
      rw.prepare('UPDATE switch_reports SET kind = ?, from_host = ? WHERE board = ? AND schema = ?').run(
        poison,
        `host\x1b[32m\x07\u202E.xsyd.top`,
        '0030000d',
        'everdriver.switch-list/1',
      );
      const orig = rw
        .prepare('SELECT report_json FROM switch_reports WHERE board = ? AND schema = ?')
        .get('0030000d', 'everdriver.switch-list/1');
      const tampered = String(orig?.report_json).replace(
        'Skyline Magnetic',
        'Skyline\\u001b[31m\\u009b2J\\u202EMagnetic',
      );
      rw.prepare('UPDATE switch_reports SET report_json = ? WHERE board = ? AND schema = ?').run(
        tampered,
        '0030000d',
        'everdriver.switch-list/1',
      );
    } finally {
      rw.close();
    }

    const FORBIDDEN_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028-\u202E\u2060-\u206F]/;
    const cliTable = execFileSync('node', ['server/keyboard-info/list.mjs', '--db', dbPath, '--switches'], {
      encoding: 'utf8',
    });
    expect(FORBIDDEN_RE.test(cliTable)).toBe(false);
    expect(cliTable).toContain('v2[31m2Jtail');
    expect(cliTable).toContain('host[32m.xsyd.top');

    const cliJson = execFileSync(
      'node',
      ['server/keyboard-info/list.mjs', '--db', dbPath, '--switches', '--json', '0030000d'],
      { encoding: 'utf8' },
    );
    expect(FORBIDDEN_RE.test(cliJson)).toBe(false);
    const parsedCli = JSON.parse(cliJson) as Array<{ report: { rows: Array<[number, number, number, string]> } }>;
    expect(parsedCli[0].report.rows[0][3]).toBe('Skyline[31m2JMagnetic');

    // Read-only check: nonexistent DB must fail without creating file
    const missingPath = path.join(makeTempDir(), 'nope.sqlite');
    expect(runList(['--db', missingPath, '--switches']).exitCode).toBe(1);
    expect(fs.existsSync(missingPath)).toBe(false);
  });
});

/** The service as released with 0.5.0. */
const RELEASED = 'cd53eb0';
const haveReleased = (() => {
  try {
    execFileSync('git', ['cat-file', '-e', `${RELEASED}^{commit}`], { encoding: 'utf8' });
    return true;
  } catch {
    return false; // a shallow clone or a source archive
  }
})();

describe.skipIf(!haveReleased)('upgrade from the released service and rollback', () => {
  const RELEASED_FILES = [
    'lib/app.mjs',
    'lib/limits.mjs',
    'lib/sanitize.mjs',
    'lib/store.mjs',
    'lib/validate.mjs',
    'lib/verdict.mjs',
    'list.mjs',
  ];

  function extractReleasedService(): string {
    const dir = makeTempDir('kbi-head-');
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    for (const rel of RELEASED_FILES) {
      const content = execFileSync('git', ['show', `${RELEASED}:server/keyboard-info/${rel}`], {
        encoding: 'utf8',
      });
      fs.writeFileSync(path.join(dir, rel), content, 'utf8');
    }
    return dir;
  }

  it('upgrades a released database in place without altering existing rows, and the released code still opens it on rollback', async () => {
    const headDir = extractReleasedService();
    const headAppMod = (await import(nodeUrl.pathToFileURL(path.join(headDir, 'lib/app.mjs')).href)) as {
      createApp: typeof createApp;
    };
    const headListMod = (await import(nodeUrl.pathToFileURL(path.join(headDir, 'list.mjs')).href)) as {
      runList: typeof runList;
    };

    const dbPath = path.join(makeTempDir('kbi-upgrade-db-'), 'reports.sqlite');

    // 1. Create and populate DB with the released code
    const headApp = headAppMod.createApp({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      logger: { error: () => {} },
    });
    activeApps.push(headApp);
    const headAddr = await headApp.start();
    const headBase = `http://127.0.0.1:${headAddr.port}`;

    expect((await postBody(headBase, makeKbiReport())).status).toBe(200);
    expect((await postBody(headBase, makeKbiReport({ user: { model: 'Second Name', software: '' } }))).status).toBe(200);
    expect(
      (
        await postBody(
          headBase,
          makeKbiReport({
            device: { ...makeKbiReport().device, productId: 0x300a, product: 'AE64 Pro' },
            user: { model: 'AE64 Pro', software: '' },
          }),
        )
      ).status,
    ).toBe(200);
    // The released code rejects switch-list/1 as invalid_report
    expect((await postBody(headBase, makeSwitchList())).status).toBe(400);

    await headApp.close();
    activeApps.pop();

    // New list.mjs --switches handles a pre-upgrade DB (no switch_reports table yet) cleanly
    const preUpgradeSw = runList(['--db', dbPath, '--switches']);
    expect(preUpgradeSw.exitCode).toBe(0);
    expect((preUpgradeSw.stdout ?? '').trim()).toMatch(/^BOARD\s+KIND\s+ROWS\s+COUNT\s+FIRST\s+LAST\s+FROM$/);

    // Snapshot the tables & list output before upgrade
    const snapBefore = (() => {
      const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        return {
          keyboards: db.prepare('SELECT * FROM keyboards ORDER BY id ASC').all(),
          userTexts: db.prepare('SELECT * FROM user_texts ORDER BY id ASC').all(),
        };
      } finally {
        db.close();
      }
    })();
    const headListBefore = headListMod.runList(['--db', dbPath]);
    expect(headListBefore.exitCode).toBe(0);

    // 2. Open with NEW code: old rows stay completely unchanged, switch reports work
    const upgraded = await startTestApp({ dbPath, maxPerAddrPerDay: 50 });

    const snapAfterOpen = (() => {
      const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        return {
          keyboards: db.prepare('SELECT * FROM keyboards ORDER BY id ASC').all(),
          userTexts: db.prepare('SELECT * FROM user_texts ORDER BY id ASC').all(),
        };
      } finally {
        db.close();
      }
    })();
    expect(snapAfterOpen).toEqual(snapBefore);

    // Store switch list & shape with new code
    expect(await (await postBody(upgraded.baseUrl, makeSwitchList())).json()).toEqual({ ok: true, known: false });
    expect(await (await postBody(upgraded.baseUrl, makeSwitchShape())).json()).toEqual({ ok: true, known: false });

    // Old kbi/1 tables STILL untouched after switch inserts
    const snapAfterSwitches = (() => {
      const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        return {
          keyboards: db.prepare('SELECT * FROM keyboards ORDER BY id ASC').all(),
          userTexts: db.prepare('SELECT * FROM user_texts ORDER BY id ASC').all(),
        };
      } finally {
        db.close();
      }
    })();
    expect(snapAfterSwitches).toEqual(snapBefore);
    expect(runList(['--db', dbPath])).toEqual(headListBefore);
    expect(runList(['--db', dbPath, '--switches']).exitCode).toBe(0);

    await upgraded.app.close();
    activeApps.pop();

    // 3. Roll-back: the released code opens the upgraded DB cleanly, serves kbi/1, and leaves switch_reports intact
    const rolledBack = headAppMod.createApp({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      logger: { error: () => {} },
    });
    activeApps.push(rolledBack);
    const rbAddr = await rolledBack.start();
    const rbBase = `http://127.0.0.1:${rbAddr.port}`;

    const rbKbi = await postBody(rbBase, makeKbiReport());
    expect(rbKbi.status).toBe(200);
    expect(await rbKbi.json()).toEqual({ ok: true, verdict: 'platform', known: true });

    const headListAfter = headListMod.runList(['--db', dbPath]);
    expect(headListAfter.exitCode).toBe(0);
    expect(headListAfter.stdout).toContain('1CA6:300D');
    expect(headListAfter.stdout).toContain('1CA6:300A');
    expect(headListMod.runList(['--db', dbPath, '--json', '1CA6:300D']).exitCode).toBe(0);

    await rolledBack.close();
    activeApps.pop();

    const dbCheck = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const swCount = Number(dbCheck.prepare('SELECT COUNT(*) AS n FROM switch_reports').get()?.n);
      expect(swCount).toBe(2);
      const maxRow = dbCheck.prepare('SELECT count FROM keyboards WHERE product_id = ?').get(0x300d);
      expect(maxRow?.count).toBe(3);
    } finally {
      dbCheck.close();
    }
  });
});
