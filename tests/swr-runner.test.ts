// @vitest-environment node
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRODUCTION_CONFIG } from '../server/switch-runner/config.mjs';
import { collectTreePids, parseProcStat, resolveServiceCgroupProcs } from '../server/switch-runner/lib/kill.mjs';
import { FAIL_STAGES } from '../server/switch-runner/lib/protocol.mjs';
import type { FailStage, JobResult } from '../server/switch-runner/lib/protocol.mjs';
import {
  buildChildEnv,
  createRunner,
  createSocketServer,
  readMemAvailableMb,
} from '../server/switch-runner/lib/runner.mjs';
import type { ChildProcessLike, Runner } from '../server/switch-runner/lib/runner.mjs';
import { runVisit } from '../server/switch-runner/lib/visit.mjs';
import { packRunner } from '../server/switch-runner/pack.mjs';

interface NetSocket {
  write(data: string | Uint8Array): boolean;
  destroy(): void;
  on(event: 'data', cb: (chunk: Buffer) => void): void;
  once(event: 'connect' | 'end' | 'close', cb: () => void): void;
  once(event: 'error', cb: (err: Error) => void): void;
}
interface NetModule {
  createConnection(socketPath: string): NetSocket;
}

const nodeNet = (await import('node:net' as string)) as NetModule;
const procInfo = process as unknown as { pid: number; platform: string };

const JOB = { board: '00300009', vidPid: '1ca63009' };
const GOOD_MSG: JobResult = {
  ok: true,
  kind: 'v2',
  from: 'hub.xsyd.top',
  rows: [[14544, 3400, 17664, 'White Wukong', 'Linear', '#fff']],
};

class FakeChild implements ChildProcessLike {
  pid: number;
  sent: unknown[] = [];
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  constructor(pid = 42424) {
    this.pid = pid;
  }
  on(event: string, listener: (...args: unknown[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) fn(...args);
  }
  send(msg: unknown): boolean {
    this.sent.push(msg);
    return true;
  }
}

const tempPaths: string[] = [];
const activeServers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempPaths.length > 0) {
    fs.rmSync(tempPaths.pop()!, { recursive: true, force: true });
  }
});

describe('switch-runner helpers', () => {
  it('parses /proc/meminfo MemAvailable and returns null when missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swr-mem-'));
    tempPaths.push(dir);
    const f = path.join(dir, 'meminfo');
    fs.writeFileSync(f, 'MemTotal:        8192000 kB\nMemAvailable:    1536000 kB\n', 'utf8');
    expect(readMemAvailableMb(f)).toBe(1500);
    expect(readMemAvailableMb(path.join(dir, 'missing'))).toBeNull();
  });

  it('builds a stripped child env pointing temp vars and HOME into tempDir', () => {
    const env = buildChildEnv('/tmp/swr-job-1', {
      PATH: '/usr/bin',
      SECRET_TOKEN: 'do-not-pass',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/browsers',
    }, 'linux');
    expect(env.TMPDIR).toBe('/tmp/swr-job-1');
    expect(env.TEMP).toBe('/tmp/swr-job-1');
    expect(env.TMP).toBe('/tmp/swr-job-1');
    expect(env.HOME).toBe('/tmp/swr-job-1');
    expect(env.PATH).toBe('/usr/bin');
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe('/opt/browsers');
    expect(env.SECRET_TOKEN).toBeUndefined();
  });

  it('parses Linux cgroup paths, /proc stat with spaces/parens in comm, and ppid trees', () => {
    expect(resolveServiceCgroupProcs('0::/system.slice/switch-runner.service\n'))
      .toBe('/sys/fs/cgroup/system.slice/switch-runner.service/cgroup.procs');
    expect(resolveServiceCgroupProcs('0::/user.slice/other.service\n')).toBeNull();
    expect(resolveServiceCgroupProcs('0::/system.slice/../switch-runner.service\n')).toBeNull();

    expect(parseProcStat(500, '500 (chrome (gpu) 1) S 100 200 300 0')).toEqual({
      pid: 500,
      ppid: 100,
      pgrp: 200,
    });

    // Even if rootPid (10) already exited, direct children (20) and grandchildren (30) are still found.
    const pids = collectTreePids(
      [
        { pid: 20, ppid: 10 },
        { pid: 30, ppid: 20 },
        { pid: 99, ppid: 1 },
      ],
      10,
    );
    expect(pids.sort((a, b) => a - b)).toEqual([20, 30]);
  });

  it('packRunner copies deploy files and src/swl/bookmark.src.js as lib/reader.src.js, refusing non-empty dir', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swr-pack-'));
    tempPaths.push(dir);
    const out = packRunner(dir);
    expect(out.files).toContain('lib/reader.src.js');
    expect(fs.readFileSync(path.join(dir, 'lib', 'reader.src.js'), 'utf8'))
      .toBe(fs.readFileSync(path.resolve('src/swl/bookmark.src.js'), 'utf8'));
    expect(fs.existsSync(path.join(dir, 'make-table.mjs'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'test'))).toBe(false);
    expect(() => packRunner(dir)).toThrow(/empty/);
  });
});

describe('switch-runner createRunner (fake child/clock/memory)', () => {
  it('memory gate waits until memory rises, and returns busy after 5 min if still low', async () => {
    vi.useFakeTimers();
    let mem = 500;
    let spawns = 0;
    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => mem,
      killTree: async () => {},
      log: () => {},
      spawnJob: () => {
        spawns++;
        const c = new FakeChild();
        queueMicrotask(() => {
          c.emit('message', GOOD_MSG);
          c.emit('exit', 0);
        });
        return c;
      },
    });

    const p1 = runner.runJob(JOB);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(spawns).toBe(0);
    mem = 1_200;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await p1).toEqual(GOOD_MSG);
    expect(spawns).toBe(1);

    // Now keep memory low for the full 5 minutes -> busy, never spawns.
    mem = 400;
    const p2 = runner.runJob(JOB);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1_000);
    expect(await p2).toEqual({ ok: false, reason: 'busy' });
    expect(spawns).toBe(1);
  });

  it('refuses a second job with busy while one is waiting or running, and unlocks only after kill finishes', async () => {
    vi.useFakeTimers();
    let childRef: FakeChild | null = null;
    let resolveKill: (() => void) | null = null;
    let killStarted = false;
    let tempDirSeen = '';

    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: () => {},
      spawnJob: ({ env }) => {
        tempDirSeen = env.TMPDIR;
        childRef = new FakeChild(5555);
        return childRef;
      },
      killTree: () => {
        killStarted = true;
        return new Promise<void>((r) => {
          resolveKill = r;
        });
      },
    });

    const first = runner.runJob(JOB);
    await Promise.resolve();
    expect(childRef).not.toBeNull();
    expect(fs.existsSync(tempDirSeen)).toBe(true);

    // Concurrent job -> busy.
    expect(await runner.runJob(JOB)).toEqual({ ok: false, reason: 'busy' });

    // Child replies and exits cleanly; runner enters killTree and must STILL report busy until kill finishes.
    childRef!.emit('message', GOOD_MSG);
    childRef!.emit('exit', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(killStarted).toBe(true);
    expect(await runner.runJob(JOB)).toEqual({ ok: false, reason: 'busy' });

    // Finish kill -> temp dir removed, first resolves, next job now allowed.
    resolveKill!();
    expect(await first).toEqual(GOOD_MSG);
    expect(fs.existsSync(tempDirSeen)).toBe(false);
    expect(runner.isBusy()).toBe(false);
  });

  it('stops a job immediately when caller goes away (while waiting for memory and while running)', async () => {
    vi.useFakeTimers();
    let mem = 500;
    const killed: number[] = [];
    let childRef: FakeChild | null = null;

    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => mem,
      log: () => {},
      spawnJob: () => {
        childRef = new FakeChild(7777);
        return childRef;
      },
      killTree: async (pid) => {
        killed.push(pid);
      },
    });

    // Abort during memory wait.
    const ac1 = new AbortController();
    const p1 = runner.runJob(JOB, { signal: ac1.signal });
    await vi.advanceTimersByTimeAsync(5_000);
    ac1.abort();
    expect(await p1).toEqual({ ok: false, reason: 'failed' });
    expect(killed).toEqual([]);

    // Abort while child is running.
    mem = 2_000;
    const ac2 = new AbortController();
    const p2 = runner.runJob(JOB, { signal: ac2.signal });
    await Promise.resolve();
    expect(childRef).not.toBeNull();
    ac2.abort();
    expect(await p2).toEqual({ ok: false, reason: 'failed' });
    expect(killed).toEqual([7777]);
  });

  it('kills immediately at the 150 s deadline without waiting for the 2 s grace window', async () => {
    vi.useFakeTimers();
    const killed: number[] = [];
    const logs: string[] = [];
    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: (l) => logs.push(l),
      spawnJob: () => new FakeChild(8888),
      killTree: async (pid) => {
        killed.push(pid);
      },
    });

    const p = runner.runJob(JOB);
    await vi.advanceTimersByTimeAsync(149_999);
    expect(killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ ok: false, reason: 'timeout' });
    expect(killed).toEqual([8888]);
    expect(logs[0]).toContain('00300009');
    expect(logs[1]).toContain('reason=timeout');
  });

  it('gives 2 s grace after a result before killing when child has not exited yet', async () => {
    vi.useFakeTimers();
    const killed: number[] = [];
    let childRef: FakeChild | null = null;
    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: () => {},
      spawnJob: () => {
        childRef = new FakeChild(9999);
        return childRef;
      },
      killTree: async (pid) => {
        killed.push(pid);
      },
    });

    const p = runner.runJob(JOB);
    await Promise.resolve();
    childRef!.emit('message', GOOD_MSG);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual(GOOD_MSG);
    expect(killed).toEqual([9999]);
  });
});

describe('switch-runner socket server', () => {
  function makeSocketPath() {
    const id = `${procInfo.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    if (procInfo.platform === 'win32') return `\\\\.\\pipe\\swr-test-${id}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swr-sock-'));
    tempPaths.push(dir);
    return path.join(dir, 'runner.sock');
  }

  function sendLine(socketPath: string, payload: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const sock = nodeNet.createConnection(socketPath);
      const chunks: Buffer[] = [];
      sock.once('error', reject);
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.once('connect', () => {
        sock.write(payload);
      });
    });
  }

  it('handles valid request, bad request, two lines, over 4 KB, busy, idle timeout, and caller disconnect', async () => {
    let holdChild: FakeChild | null = null;
    const killed: number[] = [];
    const cfg = { ...PRODUCTION_CONFIG, requestTimeoutMs: 250 };
    const runner = createRunner({
      config: cfg,
      readMem: () => null,
      log: () => {},
      spawnJob: () => {
        holdChild = new FakeChild(31337);
        return holdChild;
      },
      killTree: async (pid) => {
        killed.push(pid);
      },
    });

    const socketPath = makeSocketPath();
    const srv = createSocketServer({ runner, socketPath, config: cfg });
    activeServers.push(srv);
    await srv.start();

    // Bad request (extra key / removed axisList key)
    const bad = await sendLine(socketPath, '{"board":"00300009","vidPid":"1ca63009","x":1}\n');
    expect(JSON.parse(bad)).toEqual({ ok: false, reason: 'bad_request' });
    const withAxis = await sendLine(socketPath, '{"board":"00300009","vidPid":"1ca63009","axisList":null}\n');
    expect(JSON.parse(withAxis)).toEqual({ ok: false, reason: 'bad_request' });

    // Two lines in one write -> bad_request
    const line = JSON.stringify(JOB);
    const two = await sendLine(socketPath, `${line}\n${line}\n`);
    expect(JSON.parse(two)).toEqual({ ok: false, reason: 'bad_request' });

    // Over 4 KB -> bad_request
    const big = await sendLine(socketPath, ' '.repeat(4097) + '\n');
    expect(JSON.parse(big)).toEqual({ ok: false, reason: 'bad_request' });

    // Idle connection with no newline within requestTimeoutMs -> closed with empty response
    const idleClosed = await new Promise<string>((resolve, reject) => {
      const sock = nodeNet.createConnection(socketPath);
      const chunks: Buffer[] = [];
      sock.once('error', reject);
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.once('connect', () => sock.write('{"board":"00300009"'));
    });
    expect(idleClosed).toBe('');

    // Start one running job, verify a second connection gets busy, then resolve first
    const req1Promise = sendLine(socketPath, `${line}\n`);
    await new Promise((r) => setTimeout(r, 30));
    expect(holdChild).not.toBeNull();

    const busyReply = await sendLine(socketPath, `${line}\n`);
    expect(JSON.parse(busyReply)).toEqual({ ok: false, reason: 'busy' });

    holdChild!.emit('message', GOOD_MSG);
    holdChild!.emit('exit', 0);
    expect(JSON.parse(await req1Promise)).toEqual(GOOD_MSG);

    // Caller disconnects mid-job -> kills child and frees the runner
    holdChild = null;
    killed.length = 0;
    await new Promise<void>((resolve, reject) => {
      const sock = nodeNet.createConnection(socketPath);
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.write(`${line}\n`);
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 40);
      });
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(killed).toEqual([31337]);
    expect(runner.isBusy()).toBe(false);
  });

  it('catches a rejecting runner.runJob and replies with failed without crashing', async () => {
    let calls = 0;
    const rejectingRunner: Runner = {
      async runJob() {
        calls++;
        if (calls === 1) throw new Error('unexpected runner crash');
        return GOOD_MSG;
      },
      async shutdown() {},
      isBusy: () => false,
    };

    const socketPath = makeSocketPath();
    const srv = createSocketServer({ runner: rejectingRunner, socketPath, config: PRODUCTION_CONFIG });
    activeServers.push(srv);
    await srv.start();

    const line = `${JSON.stringify(JOB)}\n`;
    const first = await sendLine(socketPath, line);
    expect(JSON.parse(first)).toEqual({ ok: false, reason: 'failed' });

    // Server keeps serving subsequent requests cleanly.
    const second = await sendLine(socketPath, line);
    expect(JSON.parse(second)).toEqual(GOOD_MSG);
  });

  it('keeps the socket answer strictly unchanged when a job fails with a stage word', async () => {
    const logs: string[] = [];
    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: (l) => logs.push(l),
      killTree: async () => {},
      spawnJob: () => {
        const c = new FakeChild(6060);
        queueMicrotask(() => {
          c.emit('message', { result: { ok: false, reason: 'failed' }, stage: 'launch' });
          c.emit('exit', 0);
        });
        return c;
      },
    });

    const socketPath = makeSocketPath();
    const srv = createSocketServer({ runner, socketPath, config: PRODUCTION_CONFIG });
    activeServers.push(srv);
    await srv.start();

    const raw = await sendLine(socketPath, `${JSON.stringify(JOB)}\n`);
    expect(raw).toBe('{"ok":false,"reason":"failed"}\n');
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['ok', 'reason']);
    expect(logs[1]).toMatch(/^swr: end board=00300009 reason=failed at=launch ms=\d+$/);
  });

  it('refuses shipped boards 0030000d and 0030000a on the socket with bad_request and spawns no child', async () => {
    let spawns = 0;
    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: () => {},
      killTree: async () => {},
      spawnJob: () => {
        spawns++;
        return new FakeChild(6061);
      },
    });
    const socketPath = makeSocketPath();
    const srv = createSocketServer({ runner, socketPath, config: PRODUCTION_CONFIG });
    activeServers.push(srv);
    await srv.start();

    for (const req of [
      { board: '0030000d', vidPid: '1ca6300d' },
      { board: '0030000d', vidPid: '1ca63009' },
      { board: '0030000a', vidPid: '1ca6300a' },
      { board: '0030000a', vidPid: 'deadbeef' },
    ]) {
      const raw = await sendLine(socketPath, `${JSON.stringify(req)}\n`);
      expect(JSON.parse(raw)).toEqual({ ok: false, reason: 'bad_request' });
    }
    expect(spawns).toBe(0);
  });
});

describe('switch-runner failure stages (log-only at=<stage>)', () => {
  it('logs at=temp when temp folder creation fails', async () => {
    const keep = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
    const logs: string[] = [];
    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: (l) => logs.push(l),
    });
    process.env.TMP = process.env.TEMP = process.env.TMPDIR = path.join(os.tmpdir(), 'swr-missing-tmp-dir');
    let res: JobResult;
    try {
      res = await runner.runJob(JOB);
    } finally {
      for (const k of ['TMP', 'TEMP', 'TMPDIR'] as const) {
        if (keep[k] === undefined) delete process.env[k];
        else process.env[k] = keep[k];
      }
    }
    expect(res).toEqual({ ok: false, reason: 'failed' });
    expect(logs[1]).toMatch(/^swr: end board=00300009 reason=failed at=temp ms=\d+$/);
  });

  it('logs at=spawn when spawnJob throws or child emits error', async () => {
    const logs1: string[] = [];
    const r1 = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: (l) => logs1.push(l),
      killTree: async () => {},
      spawnJob: () => {
        throw new Error('ENOENT');
      },
    });
    expect(await r1.runJob(JOB)).toEqual({ ok: false, reason: 'failed' });
    expect(logs1[1]).toMatch(/^swr: end board=00300009 reason=failed at=spawn ms=\d+$/);

    const logs2: string[] = [];
    const r2 = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: (l) => logs2.push(l),
      killTree: async () => {},
      spawnJob: () => {
        const c = new FakeChild(6161);
        queueMicrotask(() => c.emit('error', new Error('spawn failed')));
        return c;
      },
    });
    expect(await r2.runJob(JOB)).toEqual({ ok: false, reason: 'failed' });
    expect(logs2[1]).toMatch(/^swr: end board=00300009 reason=failed at=spawn ms=\d+$/);
  });

  it('logs at=abort when caller disconnects mid-job', async () => {
    const logs: string[] = [];
    const runner = createRunner({
      config: PRODUCTION_CONFIG,
      readMem: () => null,
      log: (l) => logs.push(l),
      killTree: async () => {},
      spawnJob: () => new FakeChild(6262),
    });
    const ac = new AbortController();
    const p = runner.runJob(JOB, { signal: ac.signal });
    await Promise.resolve();
    ac.abort();
    expect(await p).toEqual({ ok: false, reason: 'failed' });
    expect(logs[1]).toMatch(/^swr: end board=00300009 reason=failed at=abort ms=\d+$/);
  });

  it('logs at=result on early exit, invalid result, smuggled key, or hostile stage word', async () => {
    const cases: Array<{ name: string; emit: (c: FakeChild) => void }> = [
      {
        name: 'exit without message',
        emit: (c) => c.emit('exit', 1),
      },
      {
        name: 'hostile stage word',
        emit: (c) => {
          c.emit('message', {
            result: { ok: false, reason: 'failed' },
            stage: 'https://evil.invalid/leak\nforged',
          });
          c.emit('exit', 0);
        },
      },
      {
        name: 'invalid result with valid stage',
        emit: (c) => {
          c.emit('message', {
            result: { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: [] },
            stage: 'launch',
          });
          c.emit('exit', 0);
        },
      },
      {
        name: 'smuggled at field inside result',
        emit: (c) => {
          c.emit('message', {
            result: { ok: false, reason: 'failed', at: 'launch' },
            stage: 'launch',
          });
          c.emit('exit', 0);
        },
      },
    ];

    for (const tc of cases) {
      const logs: string[] = [];
      const runner = createRunner({
        config: PRODUCTION_CONFIG,
        readMem: () => null,
        log: (l) => logs.push(l),
        killTree: async () => {},
        spawnJob: () => {
          const c = new FakeChild(6363);
          queueMicrotask(() => tc.emit(c));
          return c;
        },
      });
      const res = await runner.runJob(JOB);
      expect(res, tc.name).toEqual({ ok: false, reason: 'failed' });
      expect(Object.keys(res).sort(), tc.name).toEqual(['ok', 'reason']);
      expect(logs[1], tc.name).toMatch(/^swr: end board=00300009 reason=failed at=result ms=\d+$/);
      expect(logs.join('\n'), tc.name).not.toContain('evil.invalid');
    }
  });

  it('omits at= from the log line for non-failed reasons even if a child includes stage', async () => {
    for (const reason of ['maker_refused', 'maker_has_none', 'wrong_board', 'timeout'] as const) {
      const logs: string[] = [];
      const runner = createRunner({
        config: PRODUCTION_CONFIG,
        readMem: () => null,
        log: (l) => logs.push(l),
        killTree: async () => {},
        spawnJob: () => {
          const c = new FakeChild(6464);
          queueMicrotask(() => {
            c.emit('message', { result: { ok: false, reason }, stage: 'launch' });
            c.emit('exit', 0);
          });
          return c;
        },
      });
      expect(await runner.runJob(JOB)).toEqual({ ok: false, reason });
      expect(logs[1]).toMatch(new RegExp(`^swr: end board=00300009 reason=${reason} ms=\\d+$`));
      expect(logs[1]).not.toContain('at=');
    }
  });

  it('reports load, launch, open, and page stages from runVisit', async () => {
    expect(FAIL_STAGES).toEqual(['temp', 'spawn', 'load', 'launch', 'open', 'page', 'result', 'abort']);

    // load: bad allowedOrigins or missing spareNoClickMs fails before launch
    let loadStage: FailStage | null = null;
    const loadRes = await runVisit(JOB, { ...PRODUCTION_CONFIG, allowedOrigins: ['ftp://bad.invalid'] }, {
      chromium: { launch: async () => { throw new Error('should not launch'); } },
      onResult: (_r, s) => { loadStage = s; },
    });
    expect(loadRes).toEqual({ ok: false, reason: 'failed' });
    expect(loadStage).toBe('load');

    let missingKeyStage: FailStage | null = null;
    const cfgMissingNoClick = { ...PRODUCTION_CONFIG } as Record<string, unknown>;
    delete cfgMissingNoClick.spareNoClickMs;
    const missingKeyRes = await runVisit(JOB, cfgMissingNoClick as unknown as typeof PRODUCTION_CONFIG, {
      chromium: { launch: async () => { throw new Error('should not launch'); } },
      onResult: (_r, s) => { missingKeyStage = s; },
    });
    expect(missingKeyRes).toEqual({ ok: false, reason: 'failed' });
    expect(missingKeyStage).toBe('load');

    // launch: chromium.launch rejects
    let launchStage: FailStage | null = null;
    const launchRes = await runVisit(JOB, PRODUCTION_CONFIG, {
      chromium: { launch: async () => { throw new Error('sandbox error'); } },
      onResult: (_r, s) => { launchStage = s; },
    });
    expect(launchRes).toEqual({ ok: false, reason: 'failed' });
    expect(launchStage).toBe('launch');

    // open: newContext rejects, and newPage rejects
    let ctxStage: FailStage | null = null;
    const ctxRes = await runVisit(JOB, PRODUCTION_CONFIG, {
      chromium: {
        launch: async () => ({
          newContext: async () => { throw new Error('context failed'); },
          close: async () => {},
        }),
      },
      onResult: (_r, s) => { ctxStage = s; },
    });
    expect(ctxRes).toEqual({ ok: false, reason: 'failed' });
    expect(ctxStage).toBe('open');

    let pageOpenStage: FailStage | null = null;
    const pageOpenRes = await runVisit(JOB, PRODUCTION_CONFIG, {
      chromium: {
        launch: async () => ({
          newContext: async () => ({
            routeWebSocket: async () => {},
            on: () => {},
            addInitScript: async () => {},
            route: async () => {},
            newPage: async () => { throw new Error('newPage failed'); },
          }),
          close: async () => {},
        }),
      },
      onResult: (_r, s) => { pageOpenStage = s; },
    });
    expect(pageOpenRes).toEqual({ ok: false, reason: 'failed' });
    expect(pageOpenStage).toBe('open');

    // page: error thrown during the visit after page is open
    let pageStage: FailStage | null = null;
    const pageRes = await runVisit(JOB, PRODUCTION_CONFIG, {
      chromium: {
        launch: async () => ({
          newContext: async () => ({
            routeWebSocket: async () => {},
            on: () => {},
            addInitScript: async () => {},
            route: async () => {},
            newPage: async () => ({
              on: () => {},
              goto: async () => {},
              evaluate: async () => ({ piniaBoard: null, list: null }),
              getByText: () => { throw new Error('locator boom'); },
            }),
          }),
          close: async () => {},
        }),
      },
      onResult: (_r, s) => { pageStage = s; },
    });
    expect(pageRes).toEqual({ ok: false, reason: 'failed' });
    expect(pageStage).toBe('page');
  });
});

describe('switch-runner IPC progress and end log lines', () => {
  it('records valid progress without settling, ignores hostile progress, and logs ok, child timeout, parent-kill timeout, and failed', async () => {
    vi.useFakeTimers();

    // 1. ok with start progress + hostile progress messages ignored + unchanged socket answer.
    {
      const logs: string[] = [];
      let childRef: FakeChild | null = null;
      const runner = createRunner({
        config: PRODUCTION_CONFIG,
        readMem: () => null,
        log: (l) => logs.push(l),
        killTree: async () => {},
        spawnJob: () => {
          childRef = new FakeChild(7101);
          return childRef;
        },
      });
      const p = runner.runJob(JOB);
      await Promise.resolve();
      expect(childRef).not.toBeNull();

      // Valid initial and updated progress.
      childRef!.emit('message', { progress: { page: 'start', clicks: 0, start: [820, null, null], spare: null } });
      childRef!.emit('message', { progress: { page: 'start', clicks: 2, start: [820, 1200, 4500], spare: null } });

      // Hostile progress messages: must not settle and must not overwrite valid progress or pollute Object.prototype.
      const hostile: unknown[] = [
        { progress: { page: 'start', clicks: 3, start: [1, 2, 3], spare: null }, extra: 'leak' },
        { progress: { page: 'start', clicks: 3, start: [1, 2, 3], spare: null, extra: 'https://evil.invalid' } },
        { progress: { page: 'hub', clicks: 3, start: [1, 2, 3], spare: null } },
        { progress: { page: 'start', clicks: 3, hub: [1, 2, 3], spare: null } },
        { progress: { page: 'https://evil.invalid', clicks: 3, start: [1, 2, 3], spare: null } },
        { progress: { page: 'start', clicks: '3', start: [1, 2, 3], spare: null } },
        { progress: { page: 'start', clicks: Number.NaN, start: [1, 2, 3], spare: null } },
        { progress: { page: 'start', clicks: -1, start: [1, 2, 3], spare: null } },
        { progress: { page: 'start', clicks: 100, start: [1, 2, 3], spare: null } },
        { progress: { page: 'start', clicks: 1, start: [-5, 2, 3], spare: null } },
        { progress: { page: 'start', clicks: 1, start: [600001, 2, 3], spare: null } },
        { progress: { page: 'start', clicks: 1, start: ['820', 2, 3], spare: null } },
        JSON.parse('{"progress":{"page":"start","clicks":9,"start":[1,2,3],"spare":null,"__proto__":{"polluted":true}}}'),
        JSON.parse('{"progress":{"page":"start","clicks":9,"start":[1,2,3],"spare":null},"__proto__":{"polluted":true}}'),
        Object.assign(Object.create(null), { progress: { page: 'start', clicks: 9, start: [1, 2, 3], spare: null } }),
      ];
      for (const h of hostile) childRef!.emit('message', h);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      // Still unsettled until real result arrives.
      let resolved = false;
      void p.then(() => { resolved = true; });
      await Promise.resolve();
      expect(resolved).toBe(false);

      childRef!.emit('message', { result: GOOD_MSG, stage: null });
      childRef!.emit('exit', 0);
      const res = await p;
      expect(res).toEqual(GOOD_MSG);
      expect(Object.keys(res).sort()).toEqual(['from', 'kind', 'ok', 'rows']);
      expect(logs[1]).toMatch(/^swr: end board=00300009 ok rows=1 page=start clicks=2 start=820,1200,4500 ms=\d+$/);
      expect(logs.join('\n')).not.toContain('evil.invalid');
    }

    // 2. timeout reported by child with spare progress.
    {
      const logs: string[] = [];
      let childRef: FakeChild | null = null;
      const runner = createRunner({
        config: PRODUCTION_CONFIG,
        readMem: () => null,
        log: (l) => logs.push(l),
        killTree: async () => {},
        spawnJob: () => {
          childRef = new FakeChild(7102);
          return childRef;
        },
      });
      const p = runner.runJob(JOB);
      await Promise.resolve();
      childRef!.emit('message', {
        progress: { page: 'spare', clicks: 4, start: [820, 5100, null], spare: [75400, 80100, null] },
      });
      childRef!.emit('message', { result: { ok: false, reason: 'timeout' }, stage: null });
      childRef!.emit('exit', 0);
      expect(await p).toEqual({ ok: false, reason: 'timeout' });
      expect(logs[1]).toMatch(
        /^swr: end board=00300009 reason=timeout page=spare clicks=4 start=820,5100,- spare=75400,80100,- ms=\d+$/,
      );
    }

    // 3. timeout by parent's deadline kill keeps last progress received over IPC.
    {
      const logs: string[] = [];
      const killed: number[] = [];
      let childRef: FakeChild | null = null;
      const runner = createRunner({
        config: PRODUCTION_CONFIG,
        readMem: () => null,
        log: (l) => logs.push(l),
        killTree: async (pid) => { killed.push(pid); },
        spawnJob: () => {
          childRef = new FakeChild(7103);
          return childRef;
        },
      });
      const p = runner.runJob(JOB);
      await Promise.resolve();
      childRef!.emit('message', {
        progress: { page: 'spare', clicks: 4, start: [820, 5100, null], spare: [75400, 80100, null] },
      });
      await vi.advanceTimersByTimeAsync(PRODUCTION_CONFIG.jobTimeoutMs);
      expect(await p).toEqual({ ok: false, reason: 'timeout' });
      expect(killed).toEqual([7103]);
      expect(logs[1]).toMatch(
        /^swr: end board=00300009 reason=timeout page=spare clicks=4 start=820,5100,- spare=75400,80100,- ms=\d+$/,
      );
    }

    // 4. failed at=page keeps at=<stage> before progress fields.
    {
      const logs: string[] = [];
      let childRef: FakeChild | null = null;
      const runner = createRunner({
        config: PRODUCTION_CONFIG,
        readMem: () => null,
        log: (l) => logs.push(l),
        killTree: async () => {},
        spawnJob: () => {
          childRef = new FakeChild(7104);
          return childRef;
        },
      });
      const p = runner.runJob(JOB);
      await Promise.resolve();
      childRef!.emit('message', {
        progress: { page: 'start', clicks: 1, start: [400, 900, 2100], spare: null },
      });
      childRef!.emit('message', { result: { ok: false, reason: 'failed' }, stage: 'page' });
      childRef!.emit('exit', 0);
      expect(await p).toEqual({ ok: false, reason: 'failed' });
      expect(logs[1]).toMatch(/^swr: end board=00300009 reason=failed at=page page=start clicks=1 start=400,900,2100 ms=\d+$/);
    }
  });
});

describe('switch-runner runVisit click safeguards', () => {
  it('skips clicking when loop read returns null, does not fall through when Connect Now visibility is unknown, and retries failed clicks after clickRetryMs', async () => {
    // 1. Null snapshot -> never touches getByText.
    let getByTextCalls = 0;
    const nullSnapRes = await runVisit(
      JOB,
      { ...PRODUCTION_CONFIG, visitTimeoutMs: 120, spareAfterMs: 500, spareNoClickMs: 500, pollMs: 20, readTimeoutMs: 50 },
      {
        chromium: {
          launch: async () => ({
            newContext: async () => ({
              routeWebSocket: async () => {},
              on: () => {},
              addInitScript: async () => {},
              route: async () => {},
              newPage: async () => ({
                on: () => {},
                goto: async () => {},
                evaluate: async () => null,
                getByText: () => {
                  getByTextCalls++;
                  throw new Error('should not be called');
                },
              }),
            }),
            close: async () => {},
          }),
        },
      },
    );
    expect(nullSnapRes).toEqual({ ok: false, reason: 'timeout' });
    expect(getByTextCalls).toBe(0);

    // 2. Connect Now isVisible rejects -> unknown -> never checks or clicks Add Device.
    let addChecked = 0;
    const unknownVisRes = await runVisit(
      JOB,
      { ...PRODUCTION_CONFIG, visitTimeoutMs: 120, spareAfterMs: 500, spareNoClickMs: 500, pollMs: 20, clickTimeoutMs: 50 },
      {
        chromium: {
          launch: async () => ({
            newContext: async () => ({
              routeWebSocket: async () => {},
              on: () => {},
              addInitScript: async () => {},
              route: async () => {},
              newPage: async () => ({
                on: () => {},
                goto: async () => {},
                evaluate: async () => ({ piniaBoard: null, list: null }),
                getByText: (re: RegExp) => ({
                  filter: () => ({
                    first: () => ({
                      isVisible: async () => {
                        if (re.source.includes('Add Device')) {
                          addChecked++;
                          return true;
                        }
                        throw new Error('visibility timeout');
                      },
                      click: async () => {},
                    }),
                  }),
                }),
              }),
            }),
            close: async () => {},
          }),
        },
      },
    );
    expect(unknownVisRes).toEqual({ ok: false, reason: 'timeout' });
    expect(addChecked).toBe(0);

    // 3. Rejected click counts towards maxClicksPerButton and retries after clickRetryMs (not clickCooldownMs).
    const clickTimes: number[] = [];
    const retryRes = await runVisit(
      JOB,
      {
        ...PRODUCTION_CONFIG,
        visitTimeoutMs: 450,
        spareAfterMs: 2_000,
        spareNoClickMs: 2_000,
        pollMs: 20,
        clickCooldownMs: 30_000,
        clickRetryMs: 60,
        clickTimeoutMs: 100,
        maxClicksPerButton: 3,
      },
      {
        chromium: {
          launch: async () => ({
            newContext: async () => ({
              routeWebSocket: async () => {},
              on: () => {},
              addInitScript: async () => {},
              route: async () => {},
              newPage: async () => ({
                on: () => {},
                goto: async () => {},
                evaluate: async () => ({ piniaBoard: null, list: null }),
                getByText: (re: RegExp) => ({
                  filter: () => ({
                    first: () => ({
                      isVisible: async () => re.source.includes('Connect Now'),
                      click: async () => {
                        clickTimes.push(Date.now());
                        throw new Error('click failed');
                      },
                    }),
                  }),
                }),
              }),
            }),
            close: async () => {},
          }),
        },
      },
    );
    expect(retryRes).toEqual({ ok: false, reason: 'timeout' });
    expect(clickTimes.length).toBe(3);
    expect(clickTimes[1] - clickTimes[0]).toBeGreaterThanOrEqual(50);
    expect(clickTimes[2] - clickTimes[1]).toBeGreaterThanOrEqual(50);
  });
});
