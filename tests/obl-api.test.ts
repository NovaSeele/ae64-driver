// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createApp } from '../server/keyboard-info/lib/app.mjs';
import { createRunnerClient } from '../server/keyboard-info/lib/runner-client.mjs';
import type { TimerProvider } from '../server/keyboard-info/lib/runner-client.d.mts';
import { parseSwlFetchEnv } from '../server/keyboard-info/lib/switch-lists.mjs';
import { runList } from '../server/keyboard-info/list.mjs';

interface NetSocket {
  write(data: string | Uint8Array): boolean;
  end(data?: string | Uint8Array): void;
  destroy(): void;
  on(event: 'data', cb: (chunk: Buffer) => void): void;
  on(event: 'end' | 'close' | 'error', cb: () => void): void;
  once(event: 'connect' | 'end' | 'close', cb: () => void): void;
  once(event: 'error', cb: (err: Error) => void): void;
}
interface NetServer {
  listen(path: string, cb: () => void): void;
  close(cb?: () => void): void;
  once(event: 'error', cb: (err: Error) => void): void;
}
interface NetModule {
  createConnection(opts: { host: string; port: number }): NetSocket;
  createServer(onConn: (sock: NetSocket) => void): NetServer;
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

interface SpawnedChild {
  stdout: { on(event: 'data', cb: (chunk: Buffer) => void): void };
  stderr: { on(event: 'data', cb: (chunk: Buffer) => void): void };
  once(event: 'exit', cb: (code: number | null) => void): void;
  kill(): void;
}
interface ChildProcessModule {
  spawn(
    cmd: string,
    args: string[],
    opts: { env: Record<string, string | undefined>; stdio: Array<'ignore' | 'pipe'> },
  ): SpawnedChild;
}

const nodeNet = (await import('node:net' as string)) as NetModule;
const nodeSqlite = (await import('node:sqlite' as string)) as SqliteModule;
const nodeChildProcess = (await import('node:child_process' as string)) as ChildProcessModule;
const nodeProcess = (await import('node:process' as string)) as {
  execPath: string;
  platform: string;
  pid: number;
  on(event: string, cb: (...args: unknown[]) => void): void;
  off(event: string, cb: (...args: unknown[]) => void): void;
};

const tempDirs: string[] = [];
const activeApps: Array<{ close(): Promise<void> }> = [];
const activeServers: Array<{ close(): Promise<void> }> = [];
let pipeSeq = 0;

function makeTempDir(prefix = 'obl-api-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSocketPath(): string {
  if (nodeProcess.platform === 'win32') {
    return `\\\\.\\pipe\\everdriver-obl-test-${nodeProcess.pid}-${++pipeSeq}`;
  }
  return path.join(makeTempDir('obl-sock-'), 'runner.sock');
}

interface FakeClock {
  now: () => number;
  timers: TimerProvider;
  set(ms: number): void;
  advance(ms: number): Promise<void>;
  flush(): Promise<void>;
  pendingCount(): number;
}

function createFakeClock(startMs = Date.UTC(2026, 11, 24, 10, 0, 0)): FakeClock {
  let current = startMs;
  let nextId = 1;
  const scheduled = new Map<number, { due: number; fn: () => void }>();

  const timers: TimerProvider = {
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      scheduled.set(id, { due: current + Math.max(0, ms), fn });
      return { id, unref() {} };
    },
    clearTimeout(handle: unknown) {
      if (handle && typeof handle === 'object' && 'id' in handle) {
        scheduled.delete((handle as { id: number }).id);
      }
    },
  };

  const scheduleImmediate = (globalThis as unknown as { setImmediate: (cb: () => void) => void }).setImmediate;
  async function yieldTicks(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await new Promise<void>((r) => scheduleImmediate(r));
    }
  }

  async function runDue(): Promise<void> {
    for (let guard = 0; guard < 200; guard++) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, entry] of scheduled.entries()) {
        if (entry.due <= current && entry.due < earliestDue) {
          earliestDue = entry.due;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = scheduled.get(earliestId)!;
      scheduled.delete(earliestId);
      entry.fn();
      await yieldTicks();
    }
    await yieldTicks();
  }

  return {
    now: () => current,
    timers,
    set(ms: number) {
      current = ms;
    },
    async advance(ms: number) {
      const target = current + ms;
      for (let guard = 0; guard < 200; guard++) {
        let earliestId: number | null = null;
        let earliestDue = Infinity;
        for (const [id, entry] of scheduled.entries()) {
          if (entry.due <= target && entry.due < earliestDue) {
            earliestDue = entry.due;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = scheduled.get(earliestId)!;
        scheduled.delete(earliestId);
        current = Math.max(current, entry.due);
        entry.fn();
        await yieldTicks();
      }
      current = target;
      await runDue();
    },
    async flush() {
      await yieldTicks();
      await runDue();
    },
    pendingCount() {
      return scheduled.size;
    },
  };
}

async function waitUntil(cond: () => boolean | Promise<boolean>, clock: FakeClock): Promise<void> {
  for (let i = 0; i < 400; i++) {
    await clock.flush();
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitUntil timed out');
}

async function waitForJobDone(baseUrl: string, key: string, clock: FakeClock): Promise<Response> {
  let lastRes!: Response;
  await waitUntil(async () => {
    lastRes = await fetch(`${baseUrl}/api/switch-lists/${key}`);
    return lastRes.status !== 202;
  }, clock);
  return lastRes;
}

interface FakeRunnerConnection {
  rawLine: string;
  request: Record<string, unknown>;
  socket: NetSocket;
  halfClosedBeforeReply: boolean;
  closed: Promise<void>;
  sendJson(obj: unknown): void;
  sendRaw(data: string | Uint8Array): void;
}

interface FakeRunner {
  socketPath: string;
  calls: Array<{ rawLine: string; request: Record<string, unknown>; halfClosedBeforeReply: boolean }>;
  close(): Promise<void>;
}

async function startFakeRunner(
  onRequest: (conn: FakeRunnerConnection) => void | Promise<void>,
): Promise<FakeRunner> {
  const socketPath = makeSocketPath();
  const sockets = new Set<NetSocket>();
  const calls: FakeRunner['calls'] = [];

  const server = nodeNet.createServer((socket) => {
    sockets.add(socket);
    let replied = false;
    let halfClosedBeforeReply = false;
    let buf = Buffer.alloc(0);
    let handled = false;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((r) => {
      resolveClosed = r;
    });

    socket.on('end', () => {
      if (!replied) halfClosedBeforeReply = true;
    });
    socket.on('close', () => {
      sockets.delete(socket);
      resolveClosed();
    });
    socket.on('error', () => {
      sockets.delete(socket);
      resolveClosed();
    });

    socket.on('data', (chunk) => {
      if (handled) return;
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl === -1) return;
      handled = true;
      const rawLine = buf.subarray(0, nl).toString('utf8');
      const request = JSON.parse(rawLine) as Record<string, unknown>;
      const record = { rawLine, request, halfClosedBeforeReply };
      calls.push(record);
      const conn: FakeRunnerConnection = {
        rawLine,
        request,
        socket,
        get halfClosedBeforeReply() {
          return halfClosedBeforeReply;
        },
        closed,
        sendJson(obj: unknown) {
          replied = true;
          record.halfClosedBeforeReply = halfClosedBeforeReply;
          socket.end(`${JSON.stringify(obj)}\n`);
        },
        sendRaw(data: string | Uint8Array) {
          replied = true;
          record.halfClosedBeforeReply = halfClosedBeforeReply;
          socket.end(data);
        },
      };
      void onRequest(conn);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  const handle: FakeRunner = {
    socketPath,
    calls,
    close() {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  activeServers.push(handle);
  return handle;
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

function makeRows(count: number, prefix = 'Switch'): Array<[number, number, number, string, string, string]> {
  return Array.from({ length: count }, (_, i) => [
    i + 1,
    3500,
    100,
    `${prefix} ${i + 1}`,
    'Linear',
    '#7aa2f7',
  ]);
}

function makeReqBody(board = '00300009', vidPid = '1ca63009') {
  return {
    schema: 'everdriver.switch-list-request/1',
    board,
    vidPid,
  };
}

function postSwl(
  baseUrl: string,
  body: unknown = makeReqBody(),
  headers: Record<string, string> = {},
) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return fetch(`${baseUrl}/api/switch-lists`, {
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

afterEach(async () => {
  while (activeApps.length > 0) {
    await activeApps.pop()!.close();
  }
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('OBL HTTP routing, CORS, order of checks, and identity', () => {
  it('enforces OPTIONS, 405, CORS, order of checks, 4 KB body cap, timeout, and identity rules', async () => {
    const clock = createFakeClock();
    const runner = await startFakeRunner((c) => {
      c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
    });
    const { baseUrl, port, dbPath } = await startTestApp({
      now: clock.now,
      bodyTimeoutMs: 120,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxPerAddrPerDay: 50 },
    });

    // OPTIONS on both /api/switch-lists and /api/switch-lists/<key>
    for (const p of ['/api/switch-lists', '/api/switch-lists/00300009-1ca63009']) {
      const opt = await fetch(`${baseUrl}${p}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://everdriver.novaseele.com' },
      });
      expect(opt.status).toBe(204);
      expect(opt.headers.get('access-control-allow-origin')).toBe('https://everdriver.novaseele.com');
      expect(opt.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
      expect(opt.headers.get('access-control-allow-headers')).toBe('Content-Type');
      expect(opt.headers.get('cache-control')).toBe('no-store');
      expect(opt.headers.get('vary')).toBe('Origin');
    }

    // Foreign origin on GET, POST, OPTIONS -> 403 { error: 'forbidden_origin' } (no `ok` field), before addr check
    for (const method of ['OPTIONS', 'POST']) {
      const bad = await fetch(`${baseUrl}/api/switch-lists`, {
        method,
        headers: { Origin: 'https://evil.example' },
      });
      expect(bad.status).toBe(403);
      expect(bad.headers.get('access-control-allow-origin')).toBeNull();
      expect(await bad.json()).toEqual({ error: 'forbidden_origin' });
    }
    const badGet = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(badGet.status).toBe(403);
    expect(await badGet.json()).toEqual({ error: 'forbidden_origin' });

    // Wrong methods -> 405 { error: 'method_not_allowed' }
    const getRoot = await fetch(`${baseUrl}/api/switch-lists`);
    expect(getRoot.status).toBe(405);
    expect(await getRoot.json()).toEqual({ error: 'method_not_allowed' });

    const postItem = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`, { method: 'POST' });
    expect(postItem.status).toBe(405);
    expect(await postItem.json()).toEqual({ error: 'method_not_allowed' });

    // GET malformed and refused keys -> 404 { error: 'no_list', last: null }, no-store, no addr needed, not counted
    for (const badKey of [
      '',
      'not-a-key',
      '00300009-1CA63009',
      '00300009-1ca63009/extra',
      '0030000d-1ca6300d',
      '0030000a-1ca6300a',
      '0030000d-38a60001',
      '00300008-1ca63009',
      '00300009-dead3009',
      '00000000-38a60001',
    ]) {
      const g = await fetch(`${baseUrl}/api/switch-lists/${badKey}`);
      expect(g.status, badKey).toBe(404);
      expect(g.headers.get('cache-control')).toBe('no-store');
      expect(await g.json()).toEqual({ error: 'no_list', last: null });
    }

    // Missing / invalid X-KBI-Addr -> 400 { error: 'bad_address' }
    const noAddr = await fetch(`${baseUrl}/api/switch-lists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeReqBody()),
    });
    expect(noAddr.status).toBe(400);
    expect(await noAddr.json()).toEqual({ error: 'bad_address' });

    // Wrong Content-Type -> 415
    const wrongCt = await fetch(`${baseUrl}/api/switch-lists`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-KBI-Addr': '198.51.100.10' },
      body: JSON.stringify(makeReqBody()),
    });
    expect(wrongCt.status).toBe(415);
    expect(await wrongCt.json()).toEqual({ error: 'unsupported_media_type' });

    // > 4096 bytes body (Content-Length and chunked) -> 413
    const over4k = await postSwl(baseUrl, 'x'.repeat(4097));
    expect(over4k.status).toBe(413);
    expect(await over4k.json()).toEqual({ error: 'payload_too_large' });

    const chunked413 = await sendRawTcp(port, (sock) => {
      sock.write(
        'POST /api/switch-lists HTTP/1.1\r\n' +
          'Host: 127.0.0.1\r\n' +
          'Content-Type: application/json\r\n' +
          'X-KBI-Addr: 198.51.100.11\r\n' +
          'Transfer-Encoding: chunked\r\n\r\n',
      );
      const part = 'a'.repeat(2049);
      const hex = part.length.toString(16);
      sock.write(`${hex}\r\n${part}\r\n${hex}\r\n${part}\r\n0\r\n\r\n`);
    });
    expect(chunked413).toContain('HTTP/1.1 413');
    expect(chunked413).toContain('{"error":"payload_too_large"}');

    // Slow trickling body -> 408
    const timeout408 = await sendRawTcp(port, (sock) => {
      sock.write(
        'POST /api/switch-lists HTTP/1.1\r\n' +
          'Host: 127.0.0.1\r\n' +
          'Content-Type: application/json\r\n' +
          'X-KBI-Addr: 198.51.100.12\r\n' +
          'Content-Length: 80\r\n\r\n{"schema":',
      );
      const iv = setInterval(() => {
        try {
          sock.write(' ');
        } catch {
          clearInterval(iv);
        }
      }, 30);
      sock.once('close', () => clearInterval(iv));
      sock.once('end', () => clearInterval(iv));
    });
    expect(timeout408).toContain('HTTP/1.1 408');
    expect(timeout408).toContain('{"error":"request_timeout"}');

    // Bad JSON / exact keys / formats -> 400 bad_request
    for (const bad of [
      '{bad',
      '[]',
      'null',
      '{"__proto__":{"p":1},"schema":"everdriver.switch-list-request/1","board":"00300009","vidPid":"1ca63009"}',
      { schema: 'everdriver.switch-list-request/2', board: '00300009', vidPid: '1ca63009' },
      { ...makeReqBody(), extra: 1 },
      { ...makeReqBody(), axisList: [] },
      { schema: 'everdriver.switch-list-request/1', board: '00300009' },
      makeReqBody('0030000G', '1ca63009'),
      makeReqBody('00300009', '1CA63009'),
      makeReqBody('00300009', '1ca6:3009'),
    ]) {
      const r = await postSwl(baseUrl, bad);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: 'bad_request' });
    }

    // Refused identities -> 422 unsupported_board, counted in switch_wanted, no runner visit
    const refused: Array<[string, string]> = [
      ['0030000d', '1ca6300d'], // AE64 Max (1ca6)
      ['0030000a', '1ca6300a'], // AE64 Pro (1ca6)
      ['0030000d', '38a60001'], // AE64 Max with another platform VID
      ['0030000a', '36b50002'], // AE64 Pro with another platform VID
      ['00300009', 'dead3009'], // Unknown VID
      ['00300008', '1ca63009'], // 1ca6 PID HHLL != board 00HH00LL
      ['00000000', '38a60001'], // Zero board
      ['00000000', '1ca60000'], // Zero board even if matching 1ca6 0000
    ];
    for (const [b, vp] of refused) {
      const r = await postSwl(baseUrl, makeReqBody(b, vp));
      expect(r.status, `${b}-${vp}`).toBe(422);
      expect(await r.json()).toEqual({ error: 'unsupported_board' });
    }
    expect(runner.calls).toHaveLength(0);

    // Accepted platform vendors: 1ca6 (matching 00HH00LL), 38a6, 36b5
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    expect((await postSwl(baseUrl, makeReqBody('12345678', '38a6abcd'))).status).toBe(202);
    expect((await postSwl(baseUrl, makeReqBody('abcdef01', '36b59999'))).status).toBe(202);

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const wanted = db.prepare('SELECT key, count FROM switch_wanted').all();
      expect(wanted).toHaveLength(refused.length);
    } finally {
      db.close();
    }
  });

  it('caps switch_wanted at maxWantedKeys while still counting already-known refused keys', async () => {
    const clock = createFakeClock();
    const { baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      switchLists: { timers: clock.timers, maxWantedKeys: 2, maxPerAddrPerDay: 20 },
    });

    expect((await postSwl(baseUrl, makeReqBody('0030000d', '1ca6300d'))).status).toBe(422);
    expect((await postSwl(baseUrl, makeReqBody('0030000a', '1ca6300a'))).status).toBe(422);
    // 3rd unknown refused key: still 422, not inserted
    expect((await postSwl(baseUrl, makeReqBody('00300009', 'dead3009'))).status).toBe(422);
    // Known refused key still increments
    expect((await postSwl(baseUrl, makeReqBody('0030000d', '1ca6300d'))).status).toBe(422);

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT key, count FROM switch_wanted ORDER BY key ASC').all();
      expect(rows).toEqual([
        { key: '0030000a-1ca6300a', count: 1 },
        { key: '0030000d-1ca6300d', count: 2 },
      ]);
    } finally {
      db.close();
    }
  });
});

describe('OBL deduplication, runner protocol, limits, gap, waiting times, refusal, off, and restarts', () => {
  it('coalesces two POSTs for one key into one visit, keeps write side open, and serves cached GET / fresh POST', async () => {
    const clock = createFakeClock();
    let releaseRunner!: () => void;
    const runnerReady = new Promise<void>((r) => {
      releaseRunner = r;
    });
    const runner = await startFakeRunner(async (conn) => {
      await runnerReady;
      conn.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(3) });
    });

    const { baseUrl } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });

    // Two concurrent POSTs for the same key -> both 202
    const [p1, p2] = await Promise.all([
      postSwl(baseUrl, makeReqBody('00300009', '1ca63009'), { 'X-KBI-Addr': '198.51.100.1' }),
      postSwl(baseUrl, makeReqBody('00300009', '1ca63009'), { 'X-KBI-Addr': '198.51.100.2' }),
    ]);
    expect(p1.status).toBe(202);
    expect(p2.status).toBe(202);
    expect(await p1.json()).toEqual({ state: 'queued' });
    expect(await p2.json()).toEqual({ state: 'queued' });

    // Start the scheduled job (now running)
    await waitUntil(() => runner.calls.length === 1, clock);
    expect(runner.calls[0].request).toEqual({ board: '00300009', vidPid: '1ca63009' });

    // GET and POST while running both answer 202 { state: 'running' } with no-store
    const gRun = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gRun.status).toBe(202);
    expect(gRun.headers.get('cache-control')).toBe('no-store');
    expect(await gRun.json()).toEqual({ state: 'running' });

    const pRun = await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'), {
      'X-KBI-Addr': '198.51.100.3',
    });
    expect(pRun.status).toBe(202);
    expect(await pRun.json()).toEqual({ state: 'running' });

    // Finish the runner call; verify our client never half-closed before receiving the reply
    releaseRunner();
    await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].halfClosedBeforeReply).toBe(false);

    // GET returns 200 with Cache-Control: public, max-age=3600 and CORS
    const gOk = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`, {
      headers: { Origin: 'https://everdriver.novaseele.com' },
    });
    expect(gOk.status).toBe(200);
    expect(gOk.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(gOk.headers.get('access-control-allow-origin')).toBe('https://everdriver.novaseele.com');
    const listBody = await gOk.json();
    expect(listBody).toEqual({
      schema: 'everdriver.switch-list/1',
      board: '00300009',
      vidPid: '1ca63009',
      kind: 'v2',
      from: 'hub.xsyd.top',
      fetchedAt: new Date(clock.now()).toISOString(),
      rows: makeRows(3),
    });

    // POST while younger than 30 days returns 200 (no-store) without starting a visit
    const pHit = await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'), {
      'X-KBI-Addr': '198.51.100.4',
    });
    expect(pHit.status).toBe(200);
    expect(pHit.headers.get('cache-control')).toBe('no-store');
    expect(await pHit.json()).toEqual(listBody);
    expect(runner.calls).toHaveLength(1);
  });

  it('enforces per-address 10/day (independent of kbi), 20 visits/day across restart & midnight, 10 queued, and busy/unreachable non-counting', async () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 24, 23, 0, 0));
    let mode: 'ok' | 'busy' | 'hang' = 'ok';
    const pending: Array<FakeRunnerConnection> = [];
    const runner = await startFakeRunner((conn) => {
      if (mode === 'ok') {
        conn.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
      } else if (mode === 'busy') {
        conn.sendJson({ ok: false, reason: 'busy' });
      } else {
        pending.push(conn);
      }
    });

    const { app, dbPath, baseUrl } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });

    // 1. Per-address 10/day limit (counts invalid POSTs too, groups IPv4-mapped IPv6, independent of /api/keyboard-info)
    for (let i = 0; i < 10; i++) {
      const addr = i % 2 === 0 ? '198.51.100.50' : '::ffff:198.51.100.50';
      const r = await postSwl(baseUrl, '{bad', { 'X-KBI-Addr': addr });
      expect(r.status, `req ${i + 1}`).toBe(400);
    }
    const addrLimited = await postSwl(baseUrl, makeReqBody(), {
      'X-KBI-Addr': '198.51.100.50',
      Origin: 'https://everdriver.novaseele.com',
    });
    expect(addrLimited.status).toBe(429);
    expect(addrLimited.headers.get('access-control-allow-origin')).toBe('https://everdriver.novaseele.com');
    expect(Number(addrLimited.headers.get('retry-after'))).toBe(3600);
    expect(await addrLimited.json()).toEqual({ error: 'limited' });

    // /api/keyboard-info still accepts from the same IP (separate limiter)
    const kbiRes = await fetch(`${baseUrl}/api/keyboard-info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-KBI-Addr': '198.51.100.50' },
      body: '{}',
    });
    expect(kbiRes.status).toBe(400); // invalid_report, NOT 429

    // 2. Queue cap (10 keys queued while 1 is running)
    mode = 'hang';
    expect((await postSwl(baseUrl, makeReqBody('00010001', '38a60001'), { 'X-KBI-Addr': '203.0.113.1' })).status).toBe(202);
    await waitUntil(() => pending.length === 1, clock); // 00010001 is now running (1 visit started)

    for (let i = 2; i <= 11; i++) {
      const hex = i.toString(16).padStart(4, '0');
      const r = await postSwl(baseUrl, makeReqBody(`0001${hex}`, '38a60001'), {
        'X-KBI-Addr': `203.0.113.${i}`,
      });
      expect(r.status, `queued #${i - 1}`).toBe(202);
    }
    // 11th queued key -> 429 full
    const qFull = await postSwl(baseUrl, makeReqBody('00010099', '38a60001'), {
      'X-KBI-Addr': '203.0.113.99',
    });
    expect(qFull.status).toBe(429);
    expect(await qFull.json()).toEqual({ error: 'full' });

    // Let those 11 visits finish (with 30 s gap between each -> 11 visits total today)
    mode = 'ok';
    pending.shift()!.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
    await waitForJobDone(baseUrl, '00010001-38a60001', clock);
    for (let i = 2; i <= 11; i++) {
      const hex = i.toString(16).padStart(4, '0');
      await clock.advance(30_000);
      await waitForJobDone(baseUrl, `0001${hex}-38a60001`, clock);
    }
    expect(runner.calls).toHaveLength(11);

    // 3. busy and unreachable do NOT count as visits of the day (but keys still wait 1 h)
    mode = 'busy';
    await clock.advance(30_000);
    expect((await postSwl(baseUrl, makeReqBody('00020001', '38a60001'), { 'X-KBI-Addr': '203.0.113.20' })).status).toBe(202);
    await waitForJobDone(baseUrl, '00020001-38a60001', clock);
    // Key 00020001 must wait 1 h even though busy didn't count as a daily visit
    const busyWait = await postSwl(baseUrl, makeReqBody('00020001', '38a60001'), {
      'X-KBI-Addr': '203.0.113.21',
    });
    expect(busyWait.status).toBe(429);
    expect(await busyWait.json()).toEqual({ error: 'limited', last: 'failed' });

    // Unreachable runner (missing socket): also does not consume a daily visit, yet key still waits 1 h
    const deadSocket = makeSocketPath();
    const unreachApp = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: deadSocket, timers: clock.timers, maxVisitsPerDay: 1 },
    });
    expect((await postSwl(unreachApp.baseUrl, makeReqBody('00020002', '38a60001'))).status).toBe(202);
    await waitForJobDone(unreachApp.baseUrl, '00020002-38a60001', clock);
    const unreachWait = await postSwl(unreachApp.baseUrl, makeReqBody('00020002', '38a60001'));
    expect(unreachWait.status).toBe(429);
    expect(await unreachWait.json()).toEqual({ error: 'limited', last: 'failed' });
    // Another key can still use the 1/1 daily visit slot because unreachable didn't count
    expect((await postSwl(unreachApp.baseUrl, makeReqBody('00020003', '38a60001'))).status).toBe(202);
    await unreachApp.app.close();
    activeApps.pop();

    // 4. Complete 9 more real visits (total 20/20 today — proving busy did NOT consume a slot)
    mode = 'ok';
    for (let i = 1; i <= 9; i++) {
      await clock.advance(30_000);
      const hex = i.toString(16).padStart(4, '0');
      const r = await postSwl(baseUrl, makeReqBody(`0003${hex}`, '38a60001'), {
        'X-KBI-Addr': `203.0.113.${30 + i}`,
      });
      expect(r.status, `visit #${11 + i}`).toBe(202);
      await waitForJobDone(baseUrl, `0003${hex}-38a60001`, clock);
    }

    // 21st visit today -> 429 full
    const dayFull = await postSwl(baseUrl, makeReqBody('000300ff', '38a60001'), {
      'X-KBI-Addr': '203.0.113.45',
    });
    expect(dayFull.status).toBe(429);
    expect(await dayFull.json()).toEqual({ error: 'full' });

    // Restart server on same DB before midnight -> 20/day cap STILL enforced
    await app.close();
    activeApps.pop();
    const restarted = await startTestApp({
      dbPath,
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    const stillFull = await postSwl(restarted.baseUrl, makeReqBody('000300ff', '38a60001'), {
      'X-KBI-Addr': '203.0.113.46',
    });
    expect(stillFull.status).toBe(429);
    expect(await stillFull.json()).toEqual({ error: 'full' });

    // Advance past UTC midnight -> both per-address 10/day AND 20 visits/day reset
    clock.set(Date.UTC(2026, 11, 25, 0, 1, 0));
    const afterMidnight = await postSwl(restarted.baseUrl, makeReqBody('000300ff', '38a60001'), {
      'X-KBI-Addr': '198.51.100.50',
    });
    expect(afterMidnight.status).toBe(202);
  });

  it('enforces the 30 s gap between visits, including across a server restart', async () => {
    const clock = createFakeClock();
    const runner = await startFakeRunner((c) => {
      c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
    });
    const { app, dbPath, baseUrl } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });

    // Job 1 finishes at T0
    expect((await postSwl(baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300001-1ca63001', clock);
    expect(runner.calls).toHaveLength(1);

    // Queue Job 2 at T0; must NOT start at +29 999 ms, MUST start at +30 000 ms
    expect((await postSwl(baseUrl, makeReqBody('00300002', '1ca63002'))).status).toBe(202);
    await clock.advance(29_999);
    expect(runner.calls).toHaveLength(1);
    await clock.advance(1);
    await waitForJobDone(baseUrl, '00300002-1ca63002', clock);
    expect(runner.calls).toHaveLength(2);

    // Restart 10 s after Job 2 ended; Job 3 must still wait the remaining 20 s
    await clock.advance(10_000);
    await app.close();
    activeApps.pop();
    const restarted = await startTestApp({
      dbPath,
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });

    expect((await postSwl(restarted.baseUrl, makeReqBody('00300003', '1ca63003'))).status).toBe(202);
    await clock.advance(19_999);
    expect(runner.calls).toHaveLength(2);
    await clock.advance(1);
    await waitForJobDone(restarted.baseUrl, '00300003-1ca63003', clock);
    expect(runner.calls).toHaveLength(3);
  });

  it('enforces key waiting times: 1 h after fail, max 3 tries per UTC day, and 24 h after maker_has_none', async () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 24, 1, 0, 0));
    let reason = 'timeout';
    const runner = await startFakeRunner((c) => {
      c.sendJson({ ok: false, reason });
    });
    const { baseUrl } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxPerAddrPerDay: 50 },
    });

    // Try 1 fails at 01:00
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    const g1 = await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
    expect(g1.status).toBe(404);
    expect(g1.headers.get('cache-control')).toBe('no-store');
    expect(await g1.json()).toEqual({ error: 'no_list', last: 'failed' });

    // Within 1 h -> 429 { error: 'limited', last: 'failed' } + Retry-After
    await clock.advance(59 * 60 * 1000);
    const w1 = await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'));
    expect(w1.status).toBe(429);
    expect(Number(w1.headers.get('retry-after'))).toBe(60);
    expect(await w1.json()).toEqual({ error: 'limited', last: 'failed' });

    // At +1 h -> Try 2 allowed and fails
    await clock.advance(60 * 1000);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300009-1ca63009', clock);

    // At +1 h -> Try 3 allowed and fails (3/3 for the UTC day)
    await clock.advance(60 * 60 * 1000);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300009-1ca63009', clock);

    // 2 hours later on SAME UTC day -> STILL blocked until UTC midnight!
    await clock.advance(2 * 60 * 60 * 1000);
    const w3 = await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'));
    expect(w3.status).toBe(429);
    expect(await w3.json()).toEqual({ error: 'limited', last: 'failed' });
    expect(Number(w3.headers.get('retry-after'))).toBeGreaterThan(3600);

    // Next UTC day -> allowed again! Now runner replies maker_has_none
    reason = 'maker_has_none';
    clock.set(Date.UTC(2026, 11, 25, 0, 5, 0));
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    const gNone = await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
    expect(gNone.status).toBe(404);
    expect(await gNone.json()).toEqual({ error: 'no_list', last: 'maker_has_none' });

    // 23h59m59s later -> 429 { error: 'limited', last: 'maker_has_none' } + Retry-After: 1
    await clock.advance(24 * 60 * 60 * 1000 - 1_000);
    const wNone = await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'));
    expect(wNone.status).toBe(429);
    expect(Number(wNone.headers.get('retry-after'))).toBe(1);
    expect(await wNone.json()).toEqual({ error: 'limited', last: 'maker_has_none' });

    // At exactly +24 h -> allowed again
    await clock.advance(1_000);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
  });

  it('stops all visits for 24 h on maker_refused, fails queued jobs with stopped, and persists across restart', async () => {
    const clock = createFakeClock();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let step = 0;
    const runner = await startFakeRunner(async (conn) => {
      step += 1;
      if (step === 1) {
        await firstGate;
        conn.sendJson({ ok: false, reason: 'maker_refused' });
      } else {
        conn.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
      }
    });

    const { app, dbPath, baseUrl } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });

    // Queue K1 (starts running), then queue K2 behind it
    expect((await postSwl(baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(202);
    await waitUntil(() => runner.calls.length === 1, clock);
    expect((await postSwl(baseUrl, makeReqBody('00300002', '1ca63002'))).status).toBe(202);

    // K1 gets maker_refused -> K2 becomes failed(stopped) and runner is NEVER called for K2
    releaseFirst();
    await waitForJobDone(baseUrl, '00300001-1ca63001', clock);
    expect(runner.calls).toHaveLength(1);

    const g2 = await fetch(`${baseUrl}/api/switch-lists/00300002-1ca63002`);
    expect(g2.status).toBe(404);
    expect(await g2.json()).toEqual({ error: 'no_list', last: 'failed' });

    // POST for any key returns 503 off
    const p1 = await postSwl(baseUrl, makeReqBody('00300001', '1ca63001'));
    expect(p1.status).toBe(503);
    expect(await p1.json()).toEqual({ error: 'off' });

    const p3 = await postSwl(baseUrl, makeReqBody('00300003', '1ca63003'));
    expect(p3.status).toBe(503);
    expect(await p3.json()).toEqual({ error: 'off' });

    // Restart 12 h later -> refusal stop STILL holds
    await clock.advance(12 * 60 * 60 * 1000);
    await app.close();
    activeApps.pop();
    const restarted = await startTestApp({
      dbPath,
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    const stillOff = await postSwl(restarted.baseUrl, makeReqBody('00300003', '1ca63003'));
    expect(stillOff.status).toBe(503);
    expect(await stillOff.json()).toEqual({ error: 'off' });

    // After 24 h -> visits resume!
    await clock.advance(12 * 60 * 60 * 1000);
    expect((await postSwl(restarted.baseUrl, makeReqBody('00300003', '1ca63003'))).status).toBe(202);
    const g3 = await waitForJobDone(restarted.baseUrl, '00300003-1ca63003', clock);
    expect(runner.calls).toHaveLength(2);
    expect(g3.status).toBe(200);
  });

  it('handles SWL_FETCH=off: fails active rows on startup, refuses POST with 503 off, keeps GET working, never calls runner', async () => {
    const clock = createFakeClock();
    let callCount = 0;
    const runner = await startFakeRunner((conn) => {
      callCount += 1;
      if (callCount === 1) {
        conn.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(3) });
      }
      // 2nd call hangs so it stays running on close
    });

    const { app, dbPath, baseUrl } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });

    // Store one good list (K1), then leave K2 running and K3 queued
    expect((await postSwl(baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300001-1ca63001', clock);
    await clock.advance(30_000);
    expect((await postSwl(baseUrl, makeReqBody('00300002', '1ca63002'))).status).toBe(202);
    await waitUntil(() => runner.calls.length === 2, clock); // K2 running
    expect((await postSwl(baseUrl, makeReqBody('00300003', '1ca63003'))).status).toBe(202); // K3 queued

    await app.close();
    activeApps.pop();
    const callsBeforeOff = runner.calls.length;

    // Restart with SWL_FETCH=off
    const offApp = await startTestApp({
      dbPath,
      now: clock.now,
      switchLists: { fetchEnabled: false, runnerSocket: runner.socketPath, timers: clock.timers },
    });
    await clock.advance(60_000);
    expect(runner.calls.length).toBe(callsBeforeOff); // nothing ever sent to runner

    // K1 GET still works (200)
    const g1 = await fetch(`${offApp.baseUrl}/api/switch-lists/00300001-1ca63001`);
    expect(g1.status).toBe(200);

    // K1 POST returns 503 off (SWL_FETCH=off is checked before stored < 30 days)
    const p1 = await postSwl(offApp.baseUrl, makeReqBody('00300001', '1ca63001'));
    expect(p1.status).toBe(503);
    expect(await p1.json()).toEqual({ error: 'off' });

    // Refused identity STILL returns 422 (checked before SWL_FETCH=off)
    const pBad = await postSwl(offApp.baseUrl, makeReqBody('0030000d', '1ca6300d'));
    expect(pBad.status).toBe(422);

    // K2 & K3 became failed reason 'off'
    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const states = db
        .prepare("SELECT key, state, reason FROM switch_fetches WHERE key IN ('00300002-1ca63002', '00300003-1ca63003') ORDER BY key ASC")
        .all();
      expect(states).toEqual([
        { key: '00300002-1ca63002', state: 'failed', reason: 'off' },
        { key: '00300003-1ca63003', state: 'failed', reason: 'off' },
      ]);
    } finally {
      db.close();
    }
  });

  it('re-queues a running job once on restart, fails it on a second mid-run restart, and drops runner socket on close', async () => {
    const clock = createFakeClock();
    const conns: FakeRunnerConnection[] = [];
    let replyOnCall = 2; // succeed on 2nd start for scenario 1
    const runner = await startFakeRunner((conn) => {
      conns.push(conn);
      if (conns.length === replyOnCall) {
        conn.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
      }
    });

    // Scenario 1: restart once in the middle -> re-queued and succeeds on start #2
    const app1 = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    expect((await postSwl(app1.baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(202);
    await waitUntil(() => conns.length === 1, clock);

    // Closing app1 drops the socket to the runner immediately
    await app1.app.close();
    activeApps.pop();
    await conns[0].closed;

    const app2 = await startTestApp({
      dbPath: app1.dbPath,
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    await clock.advance(30_000); // the second visit keeps the gap to the cut one
    const gOk = await waitForJobDone(app2.baseUrl, '00300001-1ca63001', clock);
    expect(conns).toHaveLength(2);
    expect(gOk.status).toBe(200);
    await app2.app.close();
    activeApps.pop();

    // Scenario 2: restart TWICE in the middle -> fails with reason 'restart' after starts = 2, never runs a 3rd time
    replyOnCall = 99; // always hang
    const appA = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    expect((await postSwl(appA.baseUrl, makeReqBody('00300002', '1ca63002'))).status).toBe(202);
    await waitUntil(() => conns.length === 3, clock); // start 1
    await appA.app.close();
    activeApps.pop();
    await conns[2].closed;

    const appB = await startTestApp({
      dbPath: appA.dbPath,
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    await clock.advance(30_000);
    await waitUntil(() => conns.length === 4, clock); // start 2
    await appB.app.close();
    activeApps.pop();
    await conns[3].closed;

    const appC = await startTestApp({
      dbPath: appA.dbPath,
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    await clock.advance(60_000);
    expect(conns).toHaveLength(4); // NEVER started a 3rd time

    const gFail = await fetch(`${appC.baseUrl}/api/switch-lists/00300002-1ca63002`);
    expect(gFail.status).toBe(404);
    expect(await gFail.json()).toEqual({ error: 'no_list', last: 'failed' });

    const db = new nodeSqlite.DatabaseSync(appA.dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT state, reason, starts FROM switch_fetches WHERE key = ?').get('00300002-1ca63002');
      expect(row).toEqual({ state: 'failed', reason: 'restart', starts: 2 });
      const visits = db.prepare('SELECT n FROM switch_visits').get();
      expect(visits?.n).toBe(2); // both started runs counted accurately across restarts
    } finally {
      db.close();
    }
  });
});

describe('OBL 30-day refresh: worse (kept_old), equal (same_as), better, and failed', () => {
  it('handles refresh outcomes after 30 days without replacing stored list on worse or failed refreshes', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const clock = createFakeClock(Date.UTC(2026, 11, 1, 0, 0, 0));
    const initialRows = makeRows(10, 'Orig');
    const worseRows = makeRows(4, 'Short'); // 4 < 10 / 2 -> kept_old
    const betterRows = makeRows(12, 'Better');
    const replies = [
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: initialRows },
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: worseRows },
      { ok: false, reason: 'timeout' },
      { ok: true, kind: 'v2', from: 'v2-dev.xsyd.top', rows: initialRows }, // equal -> same_as
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: initialRows }, // equal again -> same_as still points to #1
      { ok: true, kind: 'v3', from: 'hub.xsyd.top', rows: betterRows }, // better -> new rows_json
    ];
    let idx = 0;
    const runner = await startFakeRunner((c) => c.sendJson(replies[idx++]));

    const { baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxPerAddrPerDay: 50 },
    });

    // Initial fetch at Day 0
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
    const fetchedAt0 = new Date(clock.now()).toISOString();

    // At Day 29: POST serves cached list immediately (200), no refresh
    await clock.advance(29 * DAY);
    const p29 = await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'));
    expect(p29.status).toBe(200);
    expect(runner.calls).toHaveLength(1);

    // Helper to wait for a refresh job row to reach a terminal state in SQLite
    const waitForRowCount = async (expectedTotal: number) => {
      await waitUntil(() => {
        const d = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const r = d
            .prepare("SELECT COUNT(*) AS n FROM switch_fetches WHERE state NOT IN ('queued', 'running')")
            .get();
          return Number(r?.n) >= expectedTotal;
        } finally {
          d.close();
        }
      }, clock);
    };

    // At Day 30: GET still serves old list; POST queues refresh -> worse (4 of 10 -> kept_old)
    await clock.advance(DAY);
    expect((await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).status).toBe(200);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForRowCount(2);

    // Served list unchanged (still initialRows, fetchedAt0)
    const afterWorse = (await (await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).json()) as {
      fetchedAt: string;
      rows: unknown[];
    };
    expect(afterWorse.fetchedAt).toBe(fetchedAt0);
    expect(afterWorse.rows).toEqual(initialRows);

    // kept_old triggers 1 h waiting time
    const waitAfterKeptOld = await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'));
    expect(waitAfterKeptOld.status).toBe(429);
    expect(await waitAfterKeptOld.json()).toEqual({ error: 'limited', last: 'failed' });

    // +1 h -> failed refresh (timeout): still keeps initialRows
    await clock.advance(60 * 60 * 1000);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForRowCount(3);
    const afterFail = (await (await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).json()) as {
      fetchedAt: string;
      rows: unknown[];
    };
    expect(afterFail.fetchedAt).toBe(fetchedAt0);
    expect(afterFail.rows).toEqual(initialRows);

    // +1 h -> equal refresh: new fetchedAt, rows_json NULL, same_as = 1
    await clock.advance(60 * 60 * 1000);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForRowCount(4);
    const fetchedAtEqual1 = new Date(clock.now()).toISOString();
    const afterEq1 = (await (await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).json()) as {
      fetchedAt: string;
      from: string;
      rows: unknown[];
    };
    expect(afterEq1.fetchedAt).toBe(fetchedAtEqual1);
    expect(afterEq1.from).toBe('v2-dev.xsyd.top');
    expect(afterEq1.rows).toEqual(initialRows);

    // +30 days -> second equal refresh: same_as STILL points directly to id=1 (no chain!)
    await clock.advance(30 * DAY);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForRowCount(5);

    // +30 days -> better refresh (12 rows): stores new rows_json and replaces served list
    await clock.advance(30 * DAY);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForRowCount(6);
    const fetchedAtBetter = new Date(clock.now()).toISOString();
    const afterBetter = (await (await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).json()) as {
      fetchedAt: string;
      kind: string;
      rows: unknown[];
    };
    expect(afterBetter.fetchedAt).toBe(fetchedAtBetter);
    expect(afterBetter.kind).toBe('v3');
    expect(afterBetter.rows).toEqual(betterRows);

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare('SELECT id, state, row_count, rows_json IS NULL AS no_json, same_as FROM switch_fetches ORDER BY id ASC')
        .all();
      expect(rows).toEqual([
        { id: 1, state: 'ok', row_count: 10, no_json: 0, same_as: null },
        { id: 2, state: 'kept_old', row_count: 4, no_json: 0, same_as: null },
        { id: 3, state: 'failed', row_count: 0, no_json: 1, same_as: null },
        { id: 4, state: 'ok', row_count: 10, no_json: 1, same_as: 1 },
        { id: 5, state: 'ok', row_count: 10, no_json: 1, same_as: 1 },
        { id: 6, state: 'ok', row_count: 12, no_json: 0, same_as: null },
      ]);
    } finally {
      db.close();
    }
  });
});

describe('OBL hostile runner answers, privacy markers, client disconnect, and full DB', () => {
  it('cleans bidi/NUL/controls while keeping HTML, and rejects 401 rows, __proto__, 600 KB, no newline, half line, wrong host, and timeout', async () => {
    const clock = createFakeClock();
    const cases: Array<{
      board: string;
      send: (c: FakeRunnerConnection) => void;
      expectState: string;
      expectReason: string;
    }> = [
      {
        board: '00000001',
        send: (c) =>
          c.sendJson({
            ok: true,
            kind: 'v2\u0000\u202E\u001b[31m',
            from: 'hub.xsyd.top',
            rows: [[1, 3500, 100, '<b>Sw</b>\u0000\u202E\u200B1', 'Grp\u2066\u0007A', '#ff\u00000000']],
          }),
        expectState: 'ok',
        expectReason: '',
      },
      {
        board: '00000002',
        send: (c) => c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(401) }),
        expectState: 'failed',
        expectReason: 'invalid',
      },
      {
        board: '00000003',
        send: (c) =>
          c.sendRaw(
            '{"ok":true,"__proto__":{"polluted":true},"kind":"v2","from":"hub.xsyd.top","rows":[[1,3500,100,"A","",""]]}\n',
          ),
        expectState: 'failed',
        expectReason: 'invalid',
      },
      {
        board: '00000004',
        send: (c) => c.sendRaw(`${'a'.repeat(600 * 1024)}\n`),
        expectState: 'failed',
        expectReason: 'no_answer',
      },
      {
        board: '00000005',
        send: (c) =>
          c.sendRaw(
            JSON.stringify({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(1) }), // no trailing \n
          ),
        expectState: 'failed',
        expectReason: 'no_answer',
      },
      {
        board: '00000006',
        send: (c) => c.sendRaw('{"ok":true,"kind":"v2"'), // half a line then closed
        expectState: 'failed',
        expectReason: 'no_answer',
      },
      {
        board: '00000007',
        send: (c) => c.sendJson({ ok: true, kind: 'v2', from: 'evil.example', rows: makeRows(1) }),
        expectState: 'failed',
        expectReason: 'invalid',
      },
      {
        board: '00000008',
        send: (c) => c.sendJson({ ok: false, reason: 'custom_evil\u001b[31m' }),
        expectState: 'failed',
        expectReason: 'invalid',
      },
      {
        board: '00000009',
        send: (c) => c.sendRaw('{broken json\n'),
        expectState: 'failed',
        expectReason: 'no_answer',
      },
      {
        board: '0000000a',
        send: (c) => c.sendJson({ ok: false, reason: 'unreachable' }),
        expectState: 'failed',
        expectReason: 'invalid',
      },
      {
        board: '0000000b',
        send: (c) => c.sendJson({ ok: false, reason: 'no_answer' }),
        expectState: 'failed',
        expectReason: 'invalid',
      },
      {
        board: '0000000c',
        send: (c) => c.sendJson({ ok: false, reason: 'invalid' }),
        expectState: 'failed',
        expectReason: 'invalid',
      },
    ];

    let idx = 0;
    const runner = await startFakeRunner((conn) => {
      cases[idx++].send(conn);
    });

    const { baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxPerAddrPerDay: 50 },
    });

    for (const c of cases) {
      expect((await postSwl(baseUrl, makeReqBody(c.board, '38a60001'))).status, c.board).toBe(202);
      await waitForJobDone(baseUrl, `${c.board}-38a60001`, clock);
      await clock.advance(30_000);
    }

    // Object.prototype not polluted
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Verify cleaned bidi/NUL/controls with HTML preserved on case 1
    const g1 = (await (await fetch(`${baseUrl}/api/switch-lists/00000001-38a60001`)).json()) as {
      kind: string;
      rows: unknown[];
    };
    expect(g1.kind).toBe('v2[31m');
    expect(g1.rows).toEqual([[1, 3500, 100, '<b>Sw</b>1', 'GrpA', '#ff0000']]);

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      for (const c of cases) {
        const row = db
          .prepare('SELECT state, reason FROM switch_fetches WHERE key = ?')
          .get(`${c.board}-38a60001`);
        expect(row, c.board).toEqual({ state: c.expectState, reason: c.expectReason });
      }
    } finally {
      db.close();
    }

    // Runner 8-minute timeout (5 min memory wait + 150 s visit + reserve) after request sent -> no_answer (via fake timers, no real waiting)
    let sawLine = false;
    const hangRunner = await startFakeRunner(() => {
      sawLine = true;
      // Never answers
    });
    const client = createRunnerClient({ socketPath: hangRunner.socketPath, timers: clock.timers });
    const pending = client({ board: '00300009', vidPid: '1ca63009' });
    await waitUntil(() => sawLine, clock);
    await clock.advance(8 * 60 * 1000);
    expect(await pending).toEqual({ ok: false, reason: 'no_answer' });

    // Unreachable socket (never connected) -> unreachable
    const deadClient = createRunnerClient({ socketPath: makeSocketPath(), timers: clock.timers });
    expect(await deadClient({ board: '00300009', vidPid: '1ca63009' })).toEqual({
      ok: false,
      reason: 'unreachable',
    });

    // Custom allowedFromHosts parameter accepts configured host
    const customRunner = await startFakeRunner((c) => {
      c.sendJson({ ok: true, kind: 'v2', from: 'maker.localhost', rows: makeRows(1) });
    });
    const customApp = await startTestApp({
      now: clock.now,
      switchLists: {
        runnerSocket: customRunner.socketPath,
        timers: clock.timers,
        allowedFromHosts: ['maker.localhost'],
      },
    });
    expect((await postSwl(customApp.baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    const customOk = await waitForJobDone(customApp.baseUrl, '00300009-1ca63009', clock);
    expect(customOk.status).toBe(200);
  });

  it('never writes marker strings from headers, address, sn, or rejected runner answers to the DB file or log', async () => {
    const clock = createFakeClock();
    const logged: string[] = [];
    const MARKERS = {
      addr: '198.51.100.77',
      badAddr: 'MARKER_BAD_ADDR_9911',
      cookie: 'MARKER_COOKIE_SECRET_2233',
      auth: 'MARKER_AUTH_TOKEN_4455',
      sn: 'MARKER_SERIAL_SN_6677',
      runnerSecret: 'MARKER_RUNNER_RAW_8899',
    };

    const runner = await startFakeRunner((conn) => {
      // Rejected runner answer (wrong host + extra secret field)
      conn.sendJson({
        ok: true,
        kind: 'v2',
        from: 'evil.example',
        rows: [[1, 3500, 100, MARKERS.runnerSecret, '', '']],
      });
    });

    const { app, baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      logger: { error: (...a) => logged.push(a.map(String).join(' ')) },
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxPerAddrPerDay: 50 },
    });

    // Bad address header
    await postSwl(baseUrl, makeReqBody(), {
      'X-KBI-Addr': MARKERS.badAddr,
      Cookie: `sid=${MARKERS.cookie}`,
      Authorization: `Bearer ${MARKERS.auth}`,
    });
    // Rejected body containing sn
    await postSwl(
      baseUrl,
      { ...makeReqBody(), sn: MARKERS.sn },
      {
        'X-KBI-Addr': MARKERS.addr,
        Cookie: `sid=${MARKERS.cookie}`,
        Authorization: `Bearer ${MARKERS.auth}`,
      },
    );
    // Refused identity with sensitive headers
    await postSwl(baseUrl, makeReqBody('0030000d', '1ca6300d'), {
      'X-KBI-Addr': MARKERS.addr,
      Cookie: `sid=${MARKERS.cookie}`,
      Authorization: `Bearer ${MARKERS.auth}`,
    });
    // Valid POST whose runner answer fails validation with MARKERS.runnerSecret
    expect(
      (
        await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'), {
          'X-KBI-Addr': MARKERS.addr,
          Cookie: `sid=${MARKERS.cookie}`,
          Authorization: `Bearer ${MARKERS.auth}`,
        })
      ).status,
    ).toBe(202);
    await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
    await app.close();
    activeApps.pop();

    const dbBytes = fs.readFileSync(dbPath, 'latin1');
    const logText = logged.join('\n');
    for (const [label, marker] of Object.entries(MARKERS)) {
      expect(dbBytes.includes(marker), `DB must not contain ${label}`).toBe(false);
      expect(logText.includes(marker), `log must not contain ${label}`).toBe(false);
    }
  });

  it('handles an HTTP client that drops mid-POST without crashing or enqueuing a job', async () => {
    const clock = createFakeClock();
    const runner = await startFakeRunner((c) => {
      c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(1) });
    });
    const { baseUrl, port } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });

    await new Promise<void>((resolve) => {
      const sock = nodeNet.createConnection({ host: '127.0.0.1', port });
      sock.once('connect', () => {
        sock.write(
          'POST /api/switch-lists HTTP/1.1\r\n' +
            'Host: 127.0.0.1\r\n' +
            'Content-Type: application/json\r\n' +
            'X-KBI-Addr: 198.51.100.80\r\n' +
            'Content-Length: 90\r\n\r\n{"schema":"everdriver',
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 20);
      });
    });

    await clock.flush();
    expect(runner.calls).toHaveLength(0);
    // Server stays healthy
    expect((await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).status).toBe(404);
  });

  it('marks a job failed (storage_full) instead of crashing when saving rows hits maxDbBytes', async () => {
    const clock = createFakeClock();
    // Runner returns a large 400-row list (~30 KB) that exceeds the tight DB cap
    const bigRows = Array.from({ length: 400 }, (_, i) => [
      i + 1,
      3500,
      100,
      `Switch-${i}-${'N'.repeat(25)}`,
      `Group-${'G'.repeat(30)}`,
      '#112233',
    ]);
    const runner = await startFakeRunner((c) => {
      c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: bigRows });
    });

    // 18 pages (~72 KB): fits initial schema + lazy OBL tables + queued row, fails when writing big rows_json
    const { baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      maxDbBytes: 4096 * 18,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxPerAddrPerDay: 50 },
    });

    const p = await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'));
    expect(p.status).toBe(202);
    const g = await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
    expect(g.status).toBe(404);
    expect(await g.json()).toEqual({ error: 'no_list', last: 'failed' });

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare('SELECT state, reason FROM switch_fetches WHERE key = ?')
        .get('00300009-1ca63009');
      expect(row).toEqual({ state: 'failed', reason: 'storage_full' });
    } finally {
      db.close();
    }

    // Even a refused identity on a completely full DB still returns 422 without crashing
    const fullApp = await startTestApp({
      now: clock.now,
      maxDbBytes: 4096 * 10, // already at/over cap right after store init
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    expect((await postSwl(fullApp.baseUrl, makeReqBody('0030000d', '1ca6300d'))).status).toBe(422);
    const fullPost = await postSwl(fullApp.baseUrl, makeReqBody('00300009', '1ca63009'));
    expect(fullPost.status).toBe(503);
    expect(await fullPost.json()).toEqual({ error: 'storage_full' });
  });
});

describe('OBL parity with old schemas, list.mjs output, and unit/nginx files', () => {
  it('leaves /api/keyboard-info schemas and existing list.mjs modes untouched', async () => {
    const clock = createFakeClock();
    const runner = await startFakeRunner((c) => {
      c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
    });
    const { baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });

    const kbiPayload = {
      schema: 'kbi/1',
      app: '0.6.0',
      source: 'web',
      os: 'windows',
      createdAt: '2026-12-24T00:00:00.000Z',
      device: {
        vendorId: 0x1ca6,
        productId: 0x300d,
        maker: 'Everglide',
        product: 'AE64 Max',
        deviceVersion: '1.0.0',
        usbVersion: '2.0.0',
      },
      interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, endpoints: [] }],
      hid: 'read',
      collections: [
        { usagePage: 0xffb0, usage: 1, inputs: [{ id: 0, bytes: 64 }], outputs: [], features: [] },
      ],
      verdict: 'platform',
      user: { model: 'AE64 Max', software: '' },
    };
    const swlReportPayload = {
      schema: 'everdriver.switch-list/1',
      app: '0.6.0',
      source: 'web',
      createdAt: '2026-12-24T00:00:00.000Z',
      board: '0030000d',
      vidPid: '1CA6:300D',
      kind: 'v2',
      from: 'hub.xsyd.top',
      rows: [[1, 3500, 100, 'Skyline', 'Everglide', '#7aa2f7']],
    };

    const rKbi = await fetch(`${baseUrl}/api/keyboard-info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-KBI-Addr': '198.51.100.1' },
      body: JSON.stringify(kbiPayload),
    });
    expect(rKbi.status).toBe(200);
    expect(await rKbi.json()).toEqual({ ok: true, verdict: 'platform', known: false });

    const rSwl = await fetch(`${baseUrl}/api/keyboard-info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-KBI-Addr': '198.51.100.1' },
      body: JSON.stringify(swlReportPayload),
    });
    expect(rSwl.status).toBe(200);
    expect(await rSwl.json()).toEqual({ ok: true, known: false });

    // Before OBL tables exist: list.mjs --lists and --lists-wanted succeed with headers only
    const preLists = runList(['--db', dbPath, '--lists']);
    expect(preLists.exitCode).toBe(0);
    expect((preLists.stdout ?? '').trim()).toMatch(
      /^BOARD\s+VID:PID\s+STATE\s+ROWS\s+KIND\s+FROM\s+FETCHED\s+NOTE$/,
    );
    const preWanted = runList(['--db', dbPath, '--lists-wanted']);
    expect(preWanted.exitCode).toBe(0);
    expect((preWanted.stdout ?? '').trim()).toMatch(/^KEY\s+STATUS\s+REASON\s+COUNT\s+FIRST\s+LAST$/);
    expect(runList(['--db', dbPath, '--lists', '--json', '00300009-1ca63009']).exitCode).toBe(1);

    const kbiBefore = runList(['--db', dbPath]);
    const swBefore = runList(['--db', dbPath, '--switches']);

    // Use /api/switch-lists
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300009-1ca63009', clock);

    // Default and --switches outputs are byte-for-byte unchanged
    expect(runList(['--db', dbPath])).toEqual(kbiBefore);
    expect(runList(['--db', dbPath, '--switches'])).toEqual(swBefore);
  });

  it('prints --lists, --lists-wanted, and --lists --json <key>, and strips control/bidi chars on tampered DBs', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const clock = createFakeClock(Date.UTC(2026, 11, 1, 12, 0, 0));
    const replies = [
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(77) },
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(12) }, // kept_old: 12 of 77
      { ok: false, reason: 'timeout' },
      { ok: false, reason: 'maker_has_none' },
    ];
    let idx = 0;
    const runner = await startFakeRunner((c) => c.sendJson(replies[idx++]));

    const { app, baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxPerAddrPerDay: 50 },
    });

    // K1: ok (77 rows), then 31 days later refresh kept_old (12 of 77 rows)
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
    await clock.advance(31 * DAY);
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitUntil(() => {
      const d = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const r = d
          .prepare("SELECT COUNT(*) AS n FROM switch_fetches WHERE key = '00300009-1ca63009' AND state = 'kept_old'")
          .get();
        return Number(r?.n) === 1;
      } finally {
        d.close();
      }
    }, clock);

    // K2: failed (timeout)
    await clock.advance(30_000);
    expect((await postSwl(baseUrl, makeReqBody('00300008', '1ca63008'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300008-1ca63008', clock);

    // K3: maker_has_none
    await clock.advance(30_000);
    expect((await postSwl(baseUrl, makeReqBody('00300007', '1ca63007'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300007-1ca63007', clock);

    // Refused identity counted twice
    expect((await postSwl(baseUrl, makeReqBody('0030000d', '1ca6300d'))).status).toBe(422);
    expect((await postSwl(baseUrl, makeReqBody('0030000d', '1ca6300d'))).status).toBe(422);

    // --lists table
    const listsOut = runList(['--db', dbPath, '--lists']);
    expect(listsOut.exitCode).toBe(0);
    expect(listsOut.stdout).toContain('00300009');
    expect(listsOut.stdout).toContain('1CA6:3009');
    expect(listsOut.stdout).toContain('refresh kept old: 12 of 77 rows');
    expect(listsOut.stdout).toContain('maker_has_none');
    expect(listsOut.stdout).toContain('timeout');

    // --lists-wanted table (refused + newest failed/kept_old, with counts)
    const wantedOut = runList(['--db', dbPath, '--lists-wanted']);
    expect(wantedOut.exitCode).toBe(0);
    expect(wantedOut.stdout).toMatch(/0030000d-1ca6300d\s+refused\s+shipped_board\s+2/);
    expect(wantedOut.stdout).toMatch(/00300008-1ca63008\s+failed\s+timeout\s+1/);
    expect(wantedOut.stdout).toMatch(/00300009-1ca63009\s+kept_old\s+too_few_rows\s+1/);
    expect(wantedOut.stdout).not.toContain('198.51.100');

    // --lists --json <key> (both flag orders, case-insensitive, all kept fetches newest first)
    const json1 = runList(['--db', dbPath, '--lists', '--json', '00300009-1CA63009']);
    const json2 = runList(['--db', dbPath, '--json', '00300009-1ca63009', '--lists']);
    expect(json1.exitCode).toBe(0);
    expect(json2.stdout).toBe(json1.stdout);
    const parsed = JSON.parse(json1.stdout ?? '[]') as Array<{ state: string; rowCount: number; rows: unknown[] }>;
    expect(parsed).toHaveLength(2);
    expect(parsed[0].state).toBe('kept_old');
    expect(parsed[0].rowCount).toBe(12);
    expect(parsed[1].state).toBe('ok');
    expect(parsed[1].rowCount).toBe(77);
    expect(parsed[1].rows).toHaveLength(77);

    // Invalid flag combos & bad key
    expect(runList(['--db', dbPath, '--lists', '--switches']).exitCode).toBe(1);
    expect(runList(['--db', dbPath, '--lists-wanted', '--json', '00300009-1ca63009']).exitCode).toBe(1);
    expect(runList(['--db', dbPath, '--lists', '--json', 'bad-key']).exitCode).toBe(1);

    // Tamper DB with raw ESC / BEL / C1 CSI / bidi / NUL and verify real subprocess cleans all output
    await app.close();
    activeApps.pop();
    const rw = new nodeSqlite.DatabaseSync(dbPath);
    try {
      const poison = 'v2\x1b[31m\r\n\x07\x9b2J\u202Etail\x00cut';
      rw.prepare('UPDATE switch_fetches SET kind = ?, reason = ? WHERE key = ?').run(
        poison,
        `r\x1b[32m\u202Efail`,
        '00300008-1ca63008',
      );
      rw.prepare('UPDATE switch_wanted SET reason = ? WHERE key = ?').run(poison, '0030000d-1ca6300d');
    } finally {
      rw.close();
    }

    const FORBIDDEN_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028-\u202E\u2060-\u206F]/;
    const cliLists = execFileSync('node', ['server/keyboard-info/list.mjs', '--db', dbPath, '--lists'], {
      encoding: 'utf8',
    });
    const cliWanted = execFileSync('node', ['server/keyboard-info/list.mjs', '--db', dbPath, '--lists-wanted'], {
      encoding: 'utf8',
    });
    const cliJson = execFileSync(
      'node',
      ['server/keyboard-info/list.mjs', '--db', dbPath, '--lists', '--json', '00300008-1ca63008'],
      { encoding: 'utf8' },
    );
    expect(FORBIDDEN_RE.test(cliLists)).toBe(false);
    expect(FORBIDDEN_RE.test(cliWanted)).toBe(false);
    expect(FORBIDDEN_RE.test(cliJson)).toBe(false);
  });

  it('checks systemd unit, nginx configs, and README deploy/rollback notes as text', () => {
    const unit = fs.readFileSync(path.resolve('server/keyboard-info/keyboard-info.service'), 'utf8');
    expect(unit).toContain('RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX');
    expect(unit).toContain('SupplementaryGroups=switch-runner');
    expect(unit).toContain('Environment=SWL_FETCH=on');
    expect(unit).toContain('NoNewPrivileges=yes');
    expect(unit).toContain('ProtectSystem=strict');

    const swlHttp = fs.readFileSync(path.resolve('server/keyboard-info/nginx/swl-http.conf'), 'utf8');
    expect(swlHttp).toContain('limit_req_zone $kbi_limit_key zone=swl_per_ip:4m rate=60r/m;');

    const swlLoc = fs.readFileSync(path.resolve('server/keyboard-info/nginx/swl-location.conf'), 'utf8');
    expect(swlLoc).toContain('location ^~ /api/switch-lists');
    expect(swlLoc).toContain('limit_req zone=swl_per_ip burst=30 nodelay;');
    expect(swlLoc).toContain('client_max_body_size 4k;');
    expect(swlLoc).toContain('proxy_set_header X-KBI-Addr $kbi_client_addr;');
    expect(swlLoc).not.toContain('proxy_hide_header Cache-Control');
    // Main location block must not override Node's Cache-Control (only @swl_err_* sets no-store)
    const mainLoc = swlLoc.split('location @swl_err_413')[0];
    expect(mainLoc).not.toContain('add_header Cache-Control');
    expect(swlLoc).toContain('return 429 \'{"error":"limited"}\';');
    expect(swlLoc).toContain('return 413 \'{"error":"payload_too_large"}\';');
    expect(swlLoc).toContain('return 502 \'{"error":"bad_gateway"}\';');
    expect(swlLoc).toContain('return 504 \'{"error":"gateway_timeout"}\';');
    expect(swlLoc).toContain('add_header Access-Control-Allow-Origin $kbi_cors_origin always;');
    expect(swlLoc).not.toContain('"ok":false');

    const readme = fs.readFileSync(path.resolve('server/keyboard-info/README.md'), 'utf8');
    expect(readme).toContain('216/GROUP');
    expect(readme).toContain('SWL_FETCH=off');
    expect(readme).toContain('SupplementaryGroups=switch-runner');
  });
});

describe('OBL v1.2: GET refresh, 5 min busy/unreachable, no_answer accounting, unparseable URL, SWL_FETCH, tick safety', () => {
  it('queues a background refresh on GET after 30 days (max once per 24 h/key, never counts for addr, respects limits, never breaks 200 GET)', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const HOUR = 60 * 60 * 1000;
    const clock = createFakeClock(Date.UTC(2026, 11, 1, 0, 0, 0));
    const origRows = makeRows(10, 'Orig');
    const shortRows = makeRows(4, 'Short'); // < half -> kept_old
    const freshRows = makeRows(12, 'Fresh');
    const replies = [
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: origRows },
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: shortRows }, // GET refresh #1 -> kept_old
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: shortRows }, // POST refresh at +1h -> kept_old
      { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: freshRows }, // GET refresh #2 at +24h -> ok
    ];
    let idx = 0;
    const runner = await startFakeRunner((c) => c.sendJson(replies[idx++]));

    const { app, baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxPerAddrPerDay: 50 },
    });

    // Key with no stored list: GET never queues anything
    expect((await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).status).toBe(404);
    await clock.flush();
    expect(runner.calls).toHaveLength(0);

    // Seed stored list at Day 0 via POST
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
    expect(runner.calls).toHaveLength(1);
    const limiterSizeBeforeGet = app.swlLimiter.size;

    const waitTerminalCount = async (expected: number) => {
      await waitUntil(() => {
        const d = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const r = d
            .prepare("SELECT COUNT(*) AS n FROM switch_fetches WHERE state NOT IN ('queued', 'running')")
            .get();
          return Number(r?.n) >= expected;
        } finally {
          d.close();
        }
      }, clock);
    };

    // Edge at 30 days - 1 ms: GET returns 200 and does NOT queue a refresh
    await clock.advance(30 * DAY - 1);
    const gBefore = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gBefore.status).toBe(200);
    await clock.flush();
    expect(runner.calls).toHaveLength(1);

    // Edge at exactly 30 days: GET (with no address header) returns 200 with OLD stored list AND queues refresh
    await clock.advance(1);
    const gAt30 = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gAt30.status).toBe(200);
    expect(gAt30.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(((await gAt30.json()) as { rows: unknown[] }).rows).toEqual(origRows);
    expect(app.swlLimiter.size).toBe(limiterSizeBeforeGet); // GET never counts for address

    // Second GET while refresh is queued joins it (no duplicate job)
    expect((await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).status).toBe(200);
    await waitTerminalCount(2);
    expect(runner.calls).toHaveLength(2);

    // At +1 h: GET must NOT queue again (24 h per-key GET cooldown holds even after kept_old)
    await clock.advance(HOUR);
    expect((await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).status).toBe(200);
    await clock.flush();
    expect(runner.calls).toHaveLength(2);

    // POST keeps its own rules: allowed at +1 h and runs independently
    expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitTerminalCount(3);
    expect(runner.calls).toHaveLength(3);

    // At 24 h - 1 ms since the GET refresh ended: GET still does NOT queue
    await clock.advance(23 * HOUR - 1);
    expect((await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`)).status).toBe(200);
    await clock.flush();
    expect(runner.calls).toHaveLength(3);

    // At exactly 24 h since the GET refresh ended: GET queues refresh #2 and succeeds with freshRows
    await clock.advance(1);
    const gAt24h = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gAt24h.status).toBe(200);
    expect(((await gAt24h.json()) as { rows: unknown[] }).rows).toEqual(origRows);
    await waitTerminalCount(4);
    expect(runner.calls).toHaveLength(4);

    // Subsequent GET serves freshRows
    const gFresh = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gFresh.status).toBe(200);
    expect(((await gFresh.json()) as { rows: unknown[] }).rows).toEqual(freshRows);

    // Respects SWL_FETCH=off and full DB without ever changing the 200 GET answer
    await clock.advance(31 * DAY);
    await app.close();
    activeApps.pop();

    const offApp = await startTestApp({
      dbPath,
      now: clock.now,
      switchLists: { fetchEnabled: false, runnerSocket: runner.socketPath, timers: clock.timers },
    });
    const gOff = await fetch(`${offApp.baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gOff.status).toBe(200);
    await clock.flush();
    expect(runner.calls).toHaveLength(4);
    await offApp.app.close();
    activeApps.pop();

    // Full DB: GET still returns 200 cleanly even when enqueue cannot write
    const fullApp = await startTestApp({
      dbPath,
      now: clock.now,
      maxDbBytes: 4096 * 10, // strictly below current DB size -> isAtSizeCap() is true
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
    });
    const gFull = await fetch(`${fullApp.baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gFull.status).toBe(200);
    expect(((await gFull.json()) as { rows: unknown[] }).rows).toEqual(freshRows);
    await clock.flush();
    expect(runner.calls).toHaveLength(4);
    await fullApp.app.close();
    activeApps.pop();

    // Daily cap (20/day) and refusal stop (maker_refused) also block GET refresh while keeping 200 GET
    const limClock = createFakeClock(Date.UTC(2026, 11, 1, 0, 0, 0));
    let limStep = 0;
    const limRunner = await startFakeRunner((c) => {
      limStep += 1;
      if (limStep === 1) c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: origRows });
      else c.sendJson({ ok: false, reason: 'maker_refused' });
    });
    const limApp = await startTestApp({
      now: limClock.now,
      switchLists: {
        runnerSocket: limRunner.socketPath,
        timers: limClock.timers,
        maxVisitsPerDay: 1,
        maxPerAddrPerDay: 50,
      },
    });
    expect((await postSwl(limApp.baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForJobDone(limApp.baseUrl, '00300009-1ca63009', limClock);

    // Move to Day 30 and spend the day's 1/1 visit on another key which hits maker_refused
    await limClock.advance(30 * DAY);
    expect((await postSwl(limApp.baseUrl, makeReqBody('00300008', '1ca63008'))).status).toBe(202);
    await waitForJobDone(limApp.baseUrl, '00300008-1ca63008', limClock);
    expect(limRunner.calls).toHaveLength(2);

    // GET on 00300009 while daily cap (1/1) AND refusal stop are active -> 200, no refresh queued
    const gBlocked = await fetch(`${limApp.baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gBlocked.status).toBe(200);
    await limClock.advance(60_000);
    expect(limRunner.calls).toHaveLength(2);

    // Next UTC day (daily cap reset) but STILL within 24 h refusal stop -> GET still 200, no refresh queued
    await limClock.advance(12 * HOUR);
    const gStillRefused = await fetch(`${limApp.baseUrl}/api/switch-lists/00300009-1ca63009`);
    expect(gStillRefused.status).toBe(200);
    await limClock.advance(60_000);
    expect(limRunner.calls).toHaveLength(2);
  });

  it('waits 5 min after busy/unreachable without counting in 3/day or 20/day, and counts no_answer with 30 s gap + 1 h / 3/day', async () => {
    const MIN = 60 * 1000;
    const HOUR = 60 * MIN;
    const clock = createFakeClock(Date.UTC(2026, 11, 24, 1, 0, 0));

    // 1. busy: 5 min edge, 4 times in a day allowed (not in 3/day), 0 visits counted (not in 20/day), no 30 s gap
    const busyRunner = await startFakeRunner((c) => c.sendJson({ ok: false, reason: 'busy' }));
    const busyApp = await startTestApp({
      now: clock.now,
      switchLists: {
        runnerSocket: busyRunner.socketPath,
        timers: clock.timers,
        maxPerAddrPerDay: 50,
        maxVisitsPerDay: 2,
      },
    });

    for (let i = 1; i <= 4; i++) {
      expect((await postSwl(busyApp.baseUrl, makeReqBody('00300009', '1ca63009'))).status, `busy #${i}`).toBe(202);
      await waitForJobDone(busyApp.baseUrl, '00300009-1ca63009', clock);
      await clock.advance(5 * MIN - 1_000);
      const stillWaiting = await postSwl(busyApp.baseUrl, makeReqBody('00300009', '1ca63009'));
      expect(stillWaiting.status).toBe(429);
      expect(Number(stillWaiting.headers.get('retry-after'))).toBe(1);
      expect(await stillWaiting.json()).toEqual({ error: 'limited', last: 'failed' });
      await clock.advance(1_000);
    }
    // 5th try on the same day is STILL allowed (proving busy is not in 3/day and not in 20/day)
    expect((await postSwl(busyApp.baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
    await waitForJobDone(busyApp.baseUrl, '00300009-1ca63009', clock);

    const busyDb = new nodeSqlite.DatabaseSync(busyApp.dbPath, { readOnly: true });
    try {
      const visits = busyDb.prepare('SELECT n FROM switch_visits').get();
      expect(visits?.n).toBe(0);
    } finally {
      busyDb.close();
    }
    await busyApp.app.close();
    activeApps.pop();

    // 2. unreachable (never connected): 5 min wait (custom busyWaitMs tested too), 0 visits counted, not in 3/day
    const unreachApp = await startTestApp({
      now: clock.now,
      switchLists: {
        runnerSocket: makeSocketPath(), // does not exist -> never connects
        timers: clock.timers,
        maxPerAddrPerDay: 50,
        maxVisitsPerDay: 1,
        busyWaitMs: 2 * MIN,
      },
    });
    for (let i = 1; i <= 4; i++) {
      expect((await postSwl(unreachApp.baseUrl, makeReqBody('00300009', '1ca63009'))).status, `unreach #${i}`).toBe(202);
      await waitForJobDone(unreachApp.baseUrl, '00300009-1ca63009', clock);
      await clock.advance(2 * MIN - 1_000);
      expect((await postSwl(unreachApp.baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(429);
      await clock.advance(1_000);
    }
    const unreachDb = new nodeSqlite.DatabaseSync(unreachApp.dbPath, { readOnly: true });
    try {
      const visits = unreachDb.prepare('SELECT n FROM switch_visits').get();
      expect(visits?.n).toBe(0);
    } finally {
      unreachDb.close();
    }
    await unreachApp.app.close();
    activeApps.pop();

    // 3. no_answer (connected, request sent, then dropped): counts as visit, holds 30 s gap, waits 1 h (max 3/day)
    const dropRunner = await startFakeRunner((c) => {
      c.socket.destroy(); // drop immediately after reading request line
    });
    const noAnsApp = await startTestApp({
      now: clock.now,
      switchLists: {
        runnerSocket: dropRunner.socketPath,
        timers: clock.timers,
        maxPerAddrPerDay: 50,
        maxVisitsPerDay: 4,
      },
    });

    // Try 1 -> no_answer: holds 30 s gap for another key!
    expect((await postSwl(noAnsApp.baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(202);
    await waitForJobDone(noAnsApp.baseUrl, '00300001-1ca63001', clock);
    expect((await postSwl(noAnsApp.baseUrl, makeReqBody('00300002', '1ca63002'))).status).toBe(202);
    await clock.advance(29_999);
    expect(dropRunner.calls).toHaveLength(1); // 30 s gap held!
    await clock.advance(1);
    await waitForJobDone(noAnsApp.baseUrl, '00300002-1ca63002', clock);
    expect(dropRunner.calls).toHaveLength(2);

    // Key 00300001 waits 1 h (not 5 min!)
    await clock.advance(5 * MIN);
    expect((await postSwl(noAnsApp.baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(429);

    // Complete tries 2 & 3 on 00300001 (total 4 visits today -> hits maxVisitsPerDay=4 AND 3/day for key)
    await clock.advance(HOUR);
    expect((await postSwl(noAnsApp.baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(202);
    await waitForJobDone(noAnsApp.baseUrl, '00300001-1ca63001', clock);
    await clock.advance(HOUR);
    expect((await postSwl(noAnsApp.baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(202);
    await waitForJobDone(noAnsApp.baseUrl, '00300001-1ca63001', clock);

    // Another key hits 429 full (4/4 visits counted from no_answer!)
    const dayFull = await postSwl(noAnsApp.baseUrl, makeReqBody('00300003', '1ca63003'));
    expect(dayFull.status).toBe(429);
    expect(await dayFull.json()).toEqual({ error: 'full' });

    // Key 00300001 hits 3/day even >1 h later
    await clock.advance(2 * HOUR);
    const keyCapped = await postSwl(noAnsApp.baseUrl, makeReqBody('00300001', '1ca63001'));
    expect(keyCapped.status).toBe(429);
    expect(await keyCapped.json()).toEqual({ error: 'limited', last: 'failed' });

    const noAnsDb = new nodeSqlite.DatabaseSync(noAnsApp.dbPath, { readOnly: true });
    try {
      const visits = noAnsDb.prepare('SELECT n FROM switch_visits').get();
      expect(visits?.n).toBe(4);
    } finally {
      noAnsDb.close();
    }
  });

  it('counts spoofed unreachable/no_answer/invalid runner JSON replies as invalid visits', async () => {
    const clock = createFakeClock();
    const spoofed = ['unreachable', 'no_answer', 'invalid'];
    let i = 0;
    const runner = await startFakeRunner((c) => c.sendJson({ ok: false, reason: spoofed[i++] }));
    const { baseUrl, dbPath } = await startTestApp({
      now: clock.now,
      switchLists: { runnerSocket: runner.socketPath, timers: clock.timers, maxVisitsPerDay: 3 },
    });

    for (let k = 1; k <= 3; k++) {
      const board = `0030000${k}`;
      const vidPid = `1ca6300${k}`;
      expect((await postSwl(baseUrl, makeReqBody(board, vidPid))).status).toBe(202);
      await waitForJobDone(baseUrl, `${board}-${vidPid}`, clock);
      if (k < 3) await clock.advance(30_000);
    }

    // All 3 counted against maxVisitsPerDay=3, so 4th is 429 full
    const fourth = await postSwl(baseUrl, makeReqBody('00300004', '1ca63004'));
    expect(fourth.status).toBe(429);
    expect(await fourth.json()).toEqual({ error: 'full' });

    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const reasons = db.prepare('SELECT reason FROM switch_fetches ORDER BY id ASC').all();
      expect(reasons).toEqual([{ reason: 'invalid' }, { reason: 'invalid' }, { reason: 'invalid' }]);
      const visits = db.prepare('SELECT n FROM switch_visits').get();
      expect(visits?.n).toBe(3);
    } finally {
      db.close();
    }
  });

  it('pins unparseable URL responses byte-for-byte with raw sockets (foreign Origin -> 403, allowed Origin -> 400 with CORS)', async () => {
    const { port } = await startTestApp();

    const foreignRaw = await sendRawTcp(port, (sock) => {
      sock.end(
        'POST //[::1 HTTP/1.1\r\n' +
          'Host: 127.0.0.1\r\n' +
          'Origin: https://evil.example\r\n' +
          'Content-Length: 0\r\n\r\n',
      );
    });
    expect(foreignRaw).toContain('HTTP/1.1 403');
    expect(foreignRaw).not.toMatch(/Access-Control-Allow-Origin/i);
    expect(foreignRaw).toContain('{"ok":false,"error":"forbidden_origin"}');

    const allowedRaw = await sendRawTcp(port, (sock) => {
      sock.end(
        'POST //[::1 HTTP/1.1\r\n' +
          'Host: 127.0.0.1\r\n' +
          'Origin: https://everdriver.novaseele.com\r\n' +
          'Content-Length: 0\r\n\r\n',
      );
    });
    expect(allowedRaw).toContain('HTTP/1.1 400');
    expect(allowedRaw).toContain('Access-Control-Allow-Origin: https://everdriver.novaseele.com');
    expect(allowedRaw).toContain('{"ok":false,"error":"bad_request"}');
  });

  it('treats any unknown SWL_FETCH value as off with one log line without stopping server.mjs', async () => {
    const warnings: string[] = [];
    const fakeLogger = { error: (...a: unknown[]) => warnings.push(a.map(String).join(' ')) };
    expect(parseSwlFetchEnv(undefined, fakeLogger)).toBe(true);
    expect(parseSwlFetchEnv('on', fakeLogger)).toBe(true);
    expect(parseSwlFetchEnv('off', fakeLogger)).toBe(false);
    expect(warnings).toHaveLength(0);
    expect(parseSwlFetchEnv('bogus', fakeLogger)).toBe(false);
    expect(warnings).toHaveLength(1);

    // Spawn real server.mjs with SWL_FETCH=bogus and verify it starts, logs one line, serves kbi, and disables swl POST
    const dbPath = path.join(makeTempDir('obl-env-'), 'reports.sqlite');
    // The real binary: a `node` in PATH may be a version manager's shim, and killing that leaves the server running.
    const child = nodeChildProcess.spawn(nodeProcess.execPath, ['server/keyboard-info/server.mjs'], {
      env: { ...process.env, KBI_PORT: '0', KBI_DB: dbPath, SWL_FETCH: 'bogus' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });

    try {
      const port = await new Promise<number>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error(`server.mjs did not listen: ${stderr}`)), 5_000);
        const check = () => {
          const m = /listening on 127\.0\.0\.1:(\d+)/.exec(stdout);
          if (m) {
            clearTimeout(deadline);
            resolve(Number(m[1]));
          }
        };
        child.stdout.on('data', check);
        child.once('exit', (code) => {
          clearTimeout(deadline);
          reject(new Error(`server.mjs exited early with ${code}: ${stderr}`));
        });
      });

      const base = `http://127.0.0.1:${port}`;
      // /api/keyboard-info still alive
      const kbiOpt = await fetch(`${base}/api/keyboard-info`, { method: 'OPTIONS' });
      expect(kbiOpt.status).toBe(204);
      // /api/switch-lists POST answers 503 off
      const swlPost = await postSwl(base, makeReqBody('00300009', '1ca63009'));
      expect(swlPost.status).toBe(503);
      expect(await swlPost.json()).toEqual({ error: 'off' });

      const swlWarnLines = stderr
        .split('\n')
        .filter((l) => l.includes('SWL_FETCH'));
      expect(swlWarnLines).toHaveLength(1);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
  });

  it('catches unexpected errors in tick() without unhandled rejection, logs code only, and retries after visitGapMs', async () => {
    const clock = createFakeClock();
    const logged: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    nodeProcess.on('unhandledRejection', onUnhandled);

    let failNextNow = false;
    const flakyNow = () => {
      if (failNextNow) {
        failNextNow = false;
        const err = new Error('SENSITIVE_SECRET_MESSAGE') as Error & { code?: string };
        err.code = 'ERR_SYNTHETIC_TICK';
        throw err;
      }
      return clock.now();
    };

    const runner = await startFakeRunner((c) => {
      c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
    });

    try {
      const { baseUrl } = await startTestApp({
        now: flakyNow,
        logger: { error: (...a) => logged.push(a.map(String).join(' ')) },
        switchLists: { runnerSocket: runner.socketPath, timers: clock.timers },
      });

      expect((await postSwl(baseUrl, makeReqBody('00300009', '1ca63009'))).status).toBe(202);
      // Arm the synthetic failure right before tick() fires
      failNextNow = true;
      await clock.flush();

      expect(unhandled).toHaveLength(0);
      expect(logged.join('\n')).toContain('ERR_SYNTHETIC_TICK');
      expect(logged.join('\n')).not.toContain('SENSITIVE_SECRET_MESSAGE');
      expect(runner.calls).toHaveLength(0);

      // No busy loop: does NOT retry before visitGapMs (30 s)
      await clock.advance(29_999);
      expect(runner.calls).toHaveLength(0);
      expect(logged).toHaveLength(1);

      // At visitGapMs (30 s): retries and finishes cleanly
      await clock.advance(1);
      const gOk = await waitForJobDone(baseUrl, '00300009-1ca63009', clock);
      expect(gOk.status).toBe(200);
      expect(runner.calls).toHaveLength(1);
      expect(unhandled).toHaveLength(0);
    } finally {
      nodeProcess.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('OBL review gaps', () => {
  it('Y1 (F-A1) a visit cut by a restart also keeps the 30 s gap', async () => {
    const clock = createFakeClock();
    let answer = false;
    const conns: FakeRunnerConnection[] = [];
    const runner = await startFakeRunner((conn) => {
      conns.push(conn);
      if (answer) conn.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: makeRows(2) });
    });
    const sl = { runnerSocket: runner.socketPath, timers: clock.timers };
    const a = await startTestApp({ now: clock.now, switchLists: sl });
    expect((await postSwl(a.baseUrl, makeReqBody('00300001', '1ca63001'))).status).toBe(202);
    await waitUntil(() => conns.length === 1, clock);
    await clock.advance(40_000); // the visit itself is longer than the gap
    await a.app.close();
    activeApps.pop();
    await conns[0].closed;
    answer = true;
    const b = await startTestApp({ dbPath: a.dbPath, now: clock.now, switchLists: sl });
    await clock.advance(29_000);
    expect(conns).toHaveLength(1);
    expect((await fetch(`${b.baseUrl}/api/switch-lists/00300001-1ca63001`)).status).toBe(202);
    await clock.advance(1_100);
    await waitUntil(() => conns.length === 2, clock);
    expect((await waitForJobDone(b.baseUrl, '00300001-1ca63001', clock)).status).toBe(200);
  });

  it('Y2 a refresh with exactly half of the rows replaces the list, one row less does not', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const clock = createFakeClock(Date.UTC(2026, 11, 1, 0, 0, 0));
    const lists = [makeRows(10, 'A'), makeRows(5, 'B'), makeRows(2, 'C')];
    let i = 0;
    const runner = await startFakeRunner((c) => c.sendJson({ ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: lists[i++] }));
    const { baseUrl } = await startTestApp({ now: clock.now, switchLists: { runnerSocket: runner.socketPath, timers: clock.timers } });
    const url = `${baseUrl}/api/switch-lists/00300009-1ca63009`;
    const rowsNow = async () => ((await (await fetch(url)).json()) as { rows: unknown[] }).rows;
    await postSwl(baseUrl);
    expect((await waitForJobDone(baseUrl, '00300009-1ca63009', clock)).status).toBe(200);
    await clock.advance(31 * DAY);
    expect((await postSwl(baseUrl)).status).toBe(202);
    await waitUntil(async () => runner.calls.length === 2 && (await rowsNow()).length === 5, clock);
    await clock.advance(31 * DAY);
    expect((await postSwl(baseUrl)).status).toBe(202);
    await waitUntil(() => runner.calls.length === 3, clock);
    for (let n = 0; n < 5; n++) { await clock.flush(); await new Promise((r) => setTimeout(r, 5)); }
    expect(await rowsNow()).toEqual(lists[1]);
  });

  it('Y3 a GET that carries an address never uses up the 10 a day of that address', async () => {
    const clock = createFakeClock();
    const { baseUrl, app } = await startTestApp({ now: clock.now, switchLists: { fetchEnabled: true, runnerSocket: makeSocketPath(), timers: clock.timers } });
    const before = app.swlLimiter.size;
    for (let n = 0; n < 12; n++) {
      const r = await fetch(`${baseUrl}/api/switch-lists/00300009-1ca63009`, { headers: { 'X-KBI-Addr': '198.51.100.10' } });
      expect(r.status).toBe(404);
    }
    expect(app.swlLimiter.size).toBe(before);
    expect((await postSwl(baseUrl)).status).toBe(202);
  });
});
