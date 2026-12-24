// Real headless Chromium browser tests against the local fake maker (no outside network).
// Run with node --test server/switch-runner/test/browser.test.mjs
// Requires SWR_PLAYWRIGHT (or installed playwright-core) and SWR_CHROMIUM (or playwright's browser).

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PRODUCTION_CONFIG } from '../config.mjs';
import { createRunner } from '../lib/runner.mjs';
import { runVisit } from '../lib/visit.mjs';
import { BURN_FN_SOURCE, OLD_ROWS_RAW, SAMPLE_ROWS_RAW, startFakeMaker } from './fake-maker.mjs';

async function loadBrowserPrerequisites() {
  let pw = null;
  const customPw = process.env.SWR_PLAYWRIGHT;
  if (customPw) {
    const resolved = path.resolve(customPw);
    const entry = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
      ? path.join(resolved, 'index.mjs')
      : resolved;
    if (!fs.existsSync(entry)) {
      throw new Error(`SWR_PLAYWRIGHT path does not exist: ${entry}`);
    }
    pw = await import(pathToFileURL(entry).href);
  } else {
    try {
      pw = await import('playwright-core');
    } catch {
      throw new Error(
        'Cannot run browser tests: neither SWR_PLAYWRIGHT nor installed playwright-core was found. ' +
        'Set SWR_PLAYWRIGHT and SWR_CHROMIUM and re-run.',
      );
    }
  }

  const customChrome = process.env.SWR_CHROMIUM;
  if (customChrome) {
    if (!fs.existsSync(customChrome)) {
      throw new Error(`SWR_CHROMIUM executable does not exist: ${customChrome}`);
    }
  } else {
    const defaultExe = pw.chromium?.executablePath?.();
    if (!defaultExe || !fs.existsSync(defaultExe)) {
      throw new Error(
        'Cannot run browser tests: SWR_CHROMIUM is not set and playwright-core has no installed Chromium executable.',
      );
    }
  }
  return { pw, executablePath: customChrome || undefined };
}

const { pw: PLAYWRIGHT, executablePath: CHROMIUM_EXE } = await loadBrowserPrerequisites();

function wrapChromiumWithCpuThrottle(chromium, rate) {
  return {
    launch: async (opts) => {
      const browser = await chromium.launch(opts);
      const origNewContext = browser.newContext.bind(browser);
      browser.newContext = async (ctxOpts) => {
        const ctx = await origNewContext(ctxOpts);
        const origNewPage = ctx.newPage.bind(ctx);
        ctx.newPage = async () => {
          const p = await origNewPage();
          const cdp = await ctx.newCDPSession(p);
          await cdp.send('Emulation.setCPUThrottlingRate', { rate });
          return p;
        };
        return ctx;
      };
      return browser;
    },
  };
}

async function calibrateThrottledWork(rate, targetMs, chunks) {
  const throttled = wrapChromiumWithCpuThrottle(PLAYWRIGHT.chromium, rate);
  const browser = await throttled.launch({
    headless: true,
    chromiumSandbox: true,
    ...(CHROMIUM_EXE ? { executablePath: CHROMIUM_EXE } : {}),
    args: ['--disable-dev-shm-usage'],
  });
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const itersPerMs = await page.evaluate(`(() => {
      ${BURN_FN_SOURCE}
      window.__burnSink = burnCpu(200000);
      let iters = 2000000;
      let elapsed = 0;
      while (elapsed < 400 && iters < 200000000) {
        const t0 = performance.now();
        window.__burnSink = burnCpu(iters);
        elapsed = performance.now() - t0;
        if (elapsed < 400) iters *= 2;
      }
      return iters / Math.max(1, elapsed);
    })()`);
    return Math.max(10_000, Math.round((targetMs / chunks) * itersPerMs));
  } finally {
    await browser.close().catch(() => {});
  }
}

function listTempJobDirs() {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('swr-job-'));
}

function listProcesses() {
  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)\t$($_.ParentProcessId)\t$($_.Name)\t$($_.CommandLine)" }',
      ],
      { encoding: 'utf8', timeout: 8_000, windowsHide: true },
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.split('\t'))
      .filter((parts) => parts.length >= 3 && /^\d+$/.test(parts[0]))
      .map(([pid, ppid, name, ...rest]) => ({
        pid: Number(pid),
        ppid: Number(ppid),
        name,
        cmd: rest.join('\t'),
      }));
  }
  const out = execFileSync('ps', ['-eo', 'pid=,ppid=,comm=,args='], { encoding: 'utf8', timeout: 5_000 });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = /^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
      return m ? { pid: Number(m[1]), ppid: Number(m[2]), name: m[3], cmd: m[4] } : null;
    })
    .filter(Boolean);
}

const EXPECTED_ROWS = [
  [14544, 3400, 17664, 'Jade Magnetic', 'Linear', '#44cc88'],
  [12432, 3310, 20500, 'Amber Pro', 'Tactile', '#ffaa22'],
];

const JOB = { board: '00300009', vidPid: '1ca63009' };

describe('switch-runner real browser tests', () => {
  let fake;

  before(async () => {
    fake = await startFakeMaker();
  });

  after(async () => {
    await fake.close();
  });

  beforeEach(() => {
    fake.state.reset();
  });

  function makeConfig(overrides = {}) {
    return Object.freeze({
      ...PRODUCTION_CONFIG,
      startUrl: fake.urls.startUrl,
      spareUrl: fake.urls.spareUrl,
      allowedOrigins: Object.freeze([...fake.urls.allowedOrigins]),
      // Long enough for a busy PC: a run that gets its answer ends long before these.
      jobTimeoutMs: 40_000,
      visitTimeoutMs: 20_000,
      spareAfterMs: 12_000,
      spareNoClickMs: 6_000,
      emptyWaitMs: 900,
      pollMs: 100,
      clickCooldownMs: 400,
      clickRetryMs: 200,
      clickTimeoutMs: 1_000,
      readTimeoutMs: 1_000,
      baselineTimeoutMs: 1_000,
      gotoTimeoutMs: 5_000,
      ...overrides,
    });
  }

  function makeProductionConfig(overrides = {}) {
    return Object.freeze({
      ...PRODUCTION_CONFIG,
      startUrl: fake.urls.startUrl,
      spareUrl: fake.urls.spareUrl,
      allowedOrigins: Object.freeze([...fake.urls.allowedOrigins]),
      ...overrides,
    });
  }

  function runOne(job, configOverrides = {}, extraRunnerOpts = {}) {
    const logs = [];
    let spawnedTempDir = null;
    let spawnedPid = null;
    const baseSpawn = extraRunnerOpts.spawnJob ?? (({ jobPath, env, cwd, detached }) => {
      spawnedTempDir = env.TMPDIR;
      const child = spawn(process.execPath, [jobPath], {
        cwd,
        env,
        detached,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      });
      spawnedPid = child.pid;
      return child;
    });
    const runner = createRunner({
      config: makeConfig(configOverrides),
      readMem: () => null,
      log: (line) => logs.push(line),
      spawnJob: baseSpawn,
    });
    return runner.runJob(job).then((result) => ({
      result,
      logs,
      spawnedTempDir,
      spawnedPid,
    }));
  }

  it('layout 1 (Add Device -> card -> Connect Now) returns switch list, checks UA, early stand-in, and cleans temp dir', async () => {
    const dirsBefore = new Set(listTempJobDirs());
    fake.state.startPage = { layout: 'card-then-connect' };

    const { result, logs, spawnedTempDir } = await runOne(JOB);
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });

    // Temp dir removed after job.
    assert.ok(spawnedTempDir, 'expected temp dir to be created');
    assert.equal(fs.existsSync(spawnedTempDir), false, 'temp dir must be gone after job');
    const leftover = listTempJobDirs().filter((d) => !dirsBefore.has(d));
    assert.deepEqual(leftover, []);

    // Stand-in ran before document.body existed, left no globals, used real browser UA, and did not hide automation.
    const probe = fake.stats.probes.find((p) => p.which === 'start' && p.data.early)?.data;
    assert.ok(probe, 'expected page probe');
    assert.equal(probe.early.bodyNull, true, 'stand-in probe ran in <head> before document.body existed');
    assert.equal(probe.early.hasHid, true);
    assert.equal(probe.early.noGlobalLeak, true);
    assert.equal(probe.early.webdriver, true, 'automation must not be disguised');
    assert.match(probe.early.userAgent, /HeadlessChrome\//, 'UA must be the headless browser own UA');
    assert.equal(fake.stats.startUserAgents[0], probe.early.userAgent);

    assert.equal(probe.beforeCount, 0);
    assert.equal(probe.device.vendorId, 0x1ca6);
    assert.equal(probe.device.productId, 0x3009);
    assert.equal(probe.device.productName, 'Keyboard');
    assert.equal(probe.device.serialAllZero, true);
    assert.equal(probe.boardHex, '00300009');
    assert.deepEqual(probe.axisReply, [0x02, 0x07, 0x00, 0]);
    assert.equal(logs.length, 2);
  });

  it('layout 2 (Add Device only) works and 02 07 00 always answers with an empty list', async () => {
    fake.state.startPage = { layout: 'add-only' };
    const { result } = await runOne(JOB);
    assert.equal(result.ok, true);
    assert.deepEqual(result.rows, EXPECTED_ROWS);
    const probe = fake.stats.probes.find((p) => p.data.device)?.data;
    assert.ok(probe);
    assert.deepEqual(probe.axisReply, [0x02, 0x07, 0x00, 0]);
  });

  it('switches to spare page when first page never gives a list', async () => {
    fake.state.startPage = { layout: 'none' };
    fake.state.sparePage = { layout: 'connect-direct' };
    const { result } = await runOne(JOB, { spareAfterMs: 1_000, spareNoClickMs: 10_000 });
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.spareUrl).host,
      rows: EXPECTED_ROWS,
    });
  });

  it('handles a slow API response and delayed Pinia update', async () => {
    fake.state.startPage = { layout: 'add-only', piniaDelayMs: 400 };
    fake.state.apiDelayMs = 600;
    const { result } = await runOne(JOB, { emptyWaitMs: 1_200 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.rows, EXPECTED_ROWS);
  });

  it('rejects when API asked for another board', async () => {
    fake.state.startPage = { layout: 'add-only', apiBoardOverride: '0030000d' };
    fake.state.sparePage = { layout: 'add-only', apiBoardOverride: '0030000d' };
    const { result } = await runOne(JOB, { spareAfterMs: 4_000, visitTimeoutMs: 9_000 });
    assert.deepEqual(result, { ok: false, reason: 'wrong_board' });
  });

  it('rejects with wrong_board when device.info has another board', async () => {
    fake.state.startPage = { layout: 'add-only', piniaBoardOverride: '0030000d' };
    const { result } = await runOne(JOB, { spareAfterMs: 5_000, visitTimeoutMs: 6_000 });
    assert.deepEqual(result, { ok: false, reason: 'wrong_board' });
  });

  it('keeps wrong_board when the last reads before the deadline get no answer', async () => {
    fake.state.startPage = { layout: 'add-only', piniaBoardOverride: '0030000d', blockAfterRowsMs: 15_000 };
    const { result } = await runOne(JOB, { visitTimeoutMs: 6_000 });
    assert.deepEqual(result, { ok: false, reason: 'wrong_board' });
  });

  it('does not count an old list already on the page before the answer when never replaced', async () => {
    fake.state.startPage = {
      layout: 'add-only',
      initialBoardId: '00300009',
      initialRows: OLD_ROWS_RAW,
      keepOldRows: true,
    };
    const { result, logs } = await runOne(JOB, { emptyWaitMs: 700 });
    assert.deepEqual(result, { ok: false, reason: 'failed' });
    assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason']);
    assert.match(logs[1] || '', /^swr: end board=00300009 reason=failed at=page page=start clicks=\d+ start=\d+,\d+,\d+ ms=\d+$/);
  });

  it('counts an old list once replaced after the answer', async () => {
    fake.state.startPage = {
      layout: 'add-only',
      initialBoardId: '00300009',
      initialRows: OLD_ROWS_RAW,
      piniaDelayMs: 250,
    };
    const { result } = await runOne(JOB, { emptyWaitMs: 1_200 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.rows, EXPECTED_ROWS);
  });

  it('returns maker_has_none when answered with empty rows', async () => {
    fake.state.startPage = { layout: 'add-only' };
    fake.state.apiRows = [];
    const { result } = await runOne(JOB, { emptyWaitMs: 700 });
    assert.deepEqual(result, { ok: false, reason: 'maker_has_none' });
  });

  it('returns maker_refused immediately on 403', async () => {
    fake.state.startPage = { layout: 'add-only' };
    fake.state.apiStatus = 403;
    const { result } = await runOne(JOB);
    assert.deepEqual(result, { ok: false, reason: 'maker_refused' });
  });

  it('returns timeout when neither page ever answers', async () => {
    fake.state.startPage = { layout: 'add-only', neverFetch: true };
    fake.state.sparePage = { layout: 'none' };
    const { result } = await runOne(JOB, { spareAfterMs: 3_000, visitTimeoutMs: 5_000 });
    assert.deepEqual(result, { ok: false, reason: 'timeout' });
  });

  it('blocks other hosts, /storage/firmware/, redirect to another host, WebSocket, and Service Worker', async () => {
    fake.state.startPage = { layout: 'add-only', testBlocks: true, piniaDelayMs: 350 };
    const { result } = await runOne(JOB);
    assert.equal(result.ok, true);
    assert.equal(fake.stats.evilHits, 0, 'requests and redirects to other hosts must never arrive');
    assert.equal(fake.stats.firmwareHits, 0, 'requests to /storage/firmware/ must never arrive');
    assert.ok(fake.stats.redirectHits >= 1, 'redirect endpoint on start should have been hit');
    assert.equal(fake.stats.wsHits, 0, 'WebSocket upgrade must never reach the server');
    assert.equal(fake.stats.swHits, 0, 'Service Worker script must never be fetched');
    const wsProbe = fake.stats.probes.find((p) => typeof p.data.wsBlocked === 'boolean');
    const swProbe = fake.stats.probes.find((p) => typeof p.data.swBlocked === 'boolean');
    assert.equal(wsProbe?.data.wsBlocked, true, 'page should see WebSocket blocked');
    assert.equal(swProbe?.data.swBlocked, true, 'page should see Service Worker blocked');
  });

  it('never leaks marker strings from request header, cookie, localStorage, response body, or device.info.sn', async () => {
    const markers = [
      'MARKER_REQ_HEADER_9f1a',
      'MARKER_COOKIE_7c2b',
      'MARKER_STORAGE_4e3d',
      'MARKER_RESP_BODY_8a5e',
      'MARKER_DEVICE_SN_6b9f',
    ];
    fake.state.startPage = {
      layout: 'add-only',
      markerHeader: markers[0],
      markerCookie: markers[1],
      markerStorage: markers[2],
      markerSn: markers[4],
    };
    fake.state.cookieHeader = `srv_cookie=${markers[1]}; Path=/`;
    fake.state.apiBodyExtra = { debugSecret: markers[3] };

    const { result, logs } = await runOne(JOB);
    assert.equal(result.ok, true);
    assert.ok(fake.stats.apiRequests.some((r) => r.hasMarkerHeader), 'page should have sent the marker header');

    const serialized = `${JSON.stringify(result)}\n${logs.join('\n')}`;
    for (const marker of markers) {
      assert.equal(serialized.includes(marker), false, `marker ${marker} must never appear in result or logs`);
    }
  });

  it('kills an endless while(true) page at the deadline and leaves no browser or job process behind', async () => {
    fake.state.startPage = { layout: 'none', infiniteLoop: true };

    const { result, spawnedPid, spawnedTempDir } = await runOne(JOB, {
      jobTimeoutMs: 2_500,
      visitTimeoutMs: 10_000,
      spareAfterMs: 8_000,
      spareNoClickMs: 8_000,
    });
    assert.deepEqual(result, { ok: false, reason: 'timeout' });
    assert.ok(spawnedPid && spawnedTempDir);
    assert.equal(fs.existsSync(spawnedTempDir), false, 'temp dir must be removed after deadline kill');

    const procs = listProcesses();
    const survivors = procs.filter(
      (p) =>
        p.pid === spawnedPid ||
        p.ppid === spawnedPid ||
        (spawnedTempDir && p.cmd && p.cmd.toLowerCase().includes(spawnedTempDir.toLowerCase())),
    );
    assert.deepEqual(survivors, [], `leftover processes found after deadline kill: ${JSON.stringify(survivors)}`);
  });

  it('resets answered on self-reload: old list on reloaded document without new API answer does not count', async () => {
    fake.state.apiRows = [];
    fake.state.startPages = [
      { layout: 'add-only', reloadAfterFetch: true },
      { layout: 'none', initialBoardId: '00300009', initialRows: OLD_ROWS_RAW },
    ];
    fake.state.sparePage = { layout: 'none' };

    const { result } = await runOne(JOB, { spareAfterMs: 5_000, visitTimeoutMs: 6_000 });
    assert.equal(fake.stats.startPageLoads >= 2, true, 'page should have reloaded itself');
    assert.equal(fake.stats.apiRequests.length, 1, 'reloaded document must not call the API');
    assert.deepEqual(result, { ok: false, reason: 'timeout' });
  });

  it('recovers when a page reloads itself once and then works normally (and caps clicks across reload loop)', async () => {
    fake.state.startPages = [
      { layout: 'add-only', reloadOnClick: true },
      { layout: 'add-only' },
    ];
    const { result } = await runOne(JOB, { clickCooldownMs: 250 });
    assert.equal(fake.stats.startPageLoads, 2, 'page should have reloaded itself once');
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });

    // A page in a reload loop must never get more than 3 clicks on the same button.
    fake.state.reset();
    fake.state.startPage = { layout: 'add-only', reloadOnClick: true };
    fake.state.sparePage = { layout: 'none' };
    const loopRes = await runOne(JOB, { clickCooldownMs: 150, spareAfterMs: 6_000, visitTimeoutMs: 7_000 });
    assert.deepEqual(loopRes.result, { ok: false, reason: 'timeout' });
    // Initial load + at most 3 reloads triggered by clicks = at most 4 loads.
    assert.equal(fake.stats.startPageLoads, 4, `expected initial load + 3 capped click reloads, got ${fake.stats.startPageLoads}`);
  });

  it('does not count a 302-redirected getAxisListV3 response on the same host', async () => {
    fake.state.startPage = { layout: 'add-only' };
    fake.state.sparePage = { layout: 'none' };
    fake.state.apiRedirectTo = '/api/v2/getAxisListV3';

    const { result } = await runOne(JOB, { spareAfterMs: 5_000, visitTimeoutMs: 6_000 });
    assert.ok(
      fake.stats.apiRequests.some((r) => r.pathname === '/api/v2/getAxisListV3' && r.boardId === '00300009'),
      'redirected getAxisListV3 should have reached the API and returned rows to the page',
    );
    assert.deepEqual(result, { ok: false, reason: 'timeout' });
  });

  it('ignores a 403 for a picture when a good list arrives', async () => {
    fake.state.startPage = { layout: 'add-only', sideUrl: '/status/403.png' };
    const { result } = await runOne(JOB);
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
    assert.ok(fake.stats.statusHits.some((h) => h.pathname === '/status/403.png' && h.status === 403));
  });

  it('ignores a 401 for an account call when a good list arrives', async () => {
    fake.state.startPage = { layout: 'add-only', sideApi: '/status/401/user' };
    const { result } = await runOne(JOB);
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
    assert.ok(fake.stats.statusHits.some((h) => h.pathname === '/status/401/user' && h.status === 401));
  });

  it('leaves a 403 page immediately without opening the spare page', async () => {
    fake.state.startStatus = 403;
    fake.state.sparePage = { layout: 'add-only' };
    const { result } = await runOne(JOB, { spareAfterMs: 5_000 });
    assert.deepEqual(result, { ok: false, reason: 'maker_refused' });
    assert.equal(fake.stats.probes.filter((p) => p.which === 'spare').length, 0, 'spare opened');
    assert.equal(fake.stats.apiRequests.length, 0);
  });

  it('waits for rows to settle so a list written in two portions comes back whole', async () => {
    fake.state.startPage = { layout: 'add-only', partialMs: 120 };
    const { result } = await runOne(JOB, { pollMs: 50 });
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
  });

  it('waits for the full response body before starting the empty-list timer', async () => {
    fake.state.startPage = { layout: 'add-only' };
    fake.state.slowBodyMs = 1_800;
    const { result } = await runOne(JOB, { emptyWaitMs: 900 });
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
  });

  it('returns failed instead of maker_has_none when the same rows were already on the page before the answer', async () => {
    fake.state.startPage = { layout: 'add-only', initialBoardId: '00300009', initialRows: SAMPLE_ROWS_RAW };
    const { result, logs } = await runOne(JOB, { emptyWaitMs: 700 });
    assert.deepEqual(result, { ok: false, reason: 'failed' });
    assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason']);
    assert.match(logs[1] || '', /^swr: end board=00300009 reason=failed at=page page=start clicks=\d+ start=\d+,\d+,\d+ ms=\d+$/);
  });

  it('respects production click cooldown so a slow connect with a visible button is not started twice', async () => {
    fake.state.startPage = { layout: 'connect-direct', connectMs: 4_000 };
    const { result } = await runOne(JOB, {
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
      spareAfterMs: 9_000,
      visitTimeoutMs: 10_000,
    });
    const runs = fake.stats.probes.filter((p) => p.data.connectRun).length;
    assert.equal(runs, 1, `connect started ${runs} times, result ${JSON.stringify(result).slice(0, 80)}`);
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
  });

  it('returns failed and stays usable when the temp folder cannot be created', async () => {
    const keep = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
    const logs = [];
    const runner = createRunner({ config: makeConfig(), readMem: () => null, log: (l) => logs.push(l) });
    process.env.TMP = process.env.TEMP = process.env.TMPDIR = path.join(os.tmpdir(), 'no-such-folder-here');
    let res;
    try {
      res = await runner.runJob(JOB);
    } finally {
      for (const k of Object.keys(keep)) {
        if (keep[k] === undefined) delete process.env[k];
        else process.env[k] = keep[k];
      }
    }
    assert.deepEqual(res, { ok: false, reason: 'failed' });
    assert.equal(runner.isBusy(), false);
    assert.match(logs[1] || '', /^swr: end board=00300009 reason=failed at=temp ms=\d+$/);
  });

  it('turns a 403 on another page API call into maker_refused when no list arrives', async () => {
    fake.state.startPage = { layout: 'none', sideApi: '/status/403/devices' };
    fake.state.sparePage = { layout: 'none' };
    const { result } = await runOne(JOB, { spareAfterMs: 3_000, spareNoClickMs: 5_000, visitTimeoutMs: 5_000 });
    assert.deepEqual(result, { ok: false, reason: 'maker_refused' });
    assert.ok(fake.stats.statusHits.some((h) => h.pathname === '/status/403/devices' && h.status === 403));
  });

  it('takes baseline only once per document when the page asks twice for the same board after writing rows', async () => {
    fake.state.startPage = { layout: 'add-only', doubleFetch: true };
    fake.state.firstApiTailMs = 300;
    const { result } = await runOne(JOB, {
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
      emptyWaitMs: 900,
    });
    assert.equal(fake.stats.apiRequests.length, 2, 'expected two getAxisListV3 requests for the same board');
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
  });

  it('returns maker_has_none instead of maker_refused when an account call returns 401 and getAxisListV3 returns an empty list', async () => {
    fake.state.startPage = { layout: 'add-only', sideApi: '/status/401/user' };
    fake.state.apiRows = [];
    const { result } = await runOne(JOB, { emptyWaitMs: 700 });
    assert.ok(fake.stats.statusHits.some((h) => h.pathname === '/status/401/user' && h.status === 401));
    assert.deepEqual(result, { ok: false, reason: 'maker_has_none' });
  });

  it('returns timeout instead of maker_refused when only a picture returns 403 and no list arrives', async () => {
    fake.state.startPage = { layout: 'none', sideUrl: '/status/403.png' };
    fake.state.sparePage = { layout: 'none' };
    const { result } = await runOne(JOB, { spareAfterMs: 3_000, spareNoClickMs: 5_000, visitTimeoutMs: 5_000 });
    assert.deepEqual(result, { ok: false, reason: 'timeout' });
    assert.ok(fake.stats.statusHits.some((h) => h.pathname === '/status/403.png'));
  });

  it('keeps wrong_board when an account call returns 401 and getAxisListV3 answered for another device board', async () => {
    fake.state.startPage = { layout: 'add-only', sideApi: '/status/401/user', piniaBoardOverride: '0030000d' };
    fake.state.sparePage = { layout: 'none' };
    const { result } = await runOne(JOB, { spareAfterMs: 7_000, visitTimeoutMs: 6_000 });
    assert.deepEqual(result, { ok: false, reason: 'wrong_board' });
    assert.ok(fake.stats.statusHits.some((h) => h.pathname === '/status/401/user' && h.status === 401));
  });

  it('logs at=load when the child process cannot load playwright-core and keeps the result unchanged', async () => {
    const missingPw = path.join(os.tmpdir(), 'swr-missing-playwright-does-not-exist');
    const { result, logs } = await runOne(JOB, {}, {
      spawnJob: ({ jobPath, env, cwd, detached }) => spawn(process.execPath, [jobPath], {
        cwd,
        env: { ...env, SWR_PLAYWRIGHT: missingPw },
        detached,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      }),
    });
    assert.deepEqual(result, { ok: false, reason: 'failed' });
    assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason']);
    assert.match(logs[1] || '', /^swr: end board=00300009 reason=failed at=load ms=\d+$/);
    assert.equal(logs.join('\n').includes(missingPw), false);
  });

  it('logs at=launch when the browser executable cannot start and keeps the result unchanged', async () => {
    const missingExe = path.join(os.tmpdir(), 'swr-missing-chrome-does-not-exist.exe');
    const { result, logs } = await runOne(JOB, {}, {
      spawnJob: ({ jobPath, env, cwd, detached }) => spawn(process.execPath, [jobPath], {
        cwd,
        env: { ...env, SWR_CHROMIUM: missingExe },
        detached,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      }),
    });
    assert.deepEqual(result, { ok: false, reason: 'failed' });
    assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason']);
    assert.match(logs[1] || '', /^swr: end board=00300009 reason=failed at=launch ms=\d+$/);
    assert.equal(logs.join('\n').includes(missingExe), false);
  });

  it('slow machine (x8 CPU throttle, production times): completes >12 s work with exactly one click', async () => {
    const workChunks = 150;
    const workItersPerChunk = await calibrateThrottledWork(8, 14_500, workChunks);
    fake.state.startPage = {
      layout: 'connect-direct',
      workChunks,
      workItersPerChunk,
    };

    const prodCfg = makeProductionConfig();
    let lastProgress = null;
    const result = await runVisit(JOB, prodCfg, {
      chromium: wrapChromiumWithCpuThrottle(PLAYWRIGHT.chromium, 8),
      executablePath: CHROMIUM_EXE,
      onProgress: (p) => { lastProgress = p; },
    });

    const connectRuns = fake.stats.probes.filter((p) => p.data.connectRun).length;
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
    assert.equal(connectRuns, 1, `expected 1 click start, got ${connectRuns}`);
    assert.ok(lastProgress, 'expected progress updates');
    assert.equal(lastProgress.page, 'start');
    assert.equal(lastProgress.clicks, 1);
    assert.equal(lastProgress.spare, null);
    assert.ok(lastProgress.start[1] !== null && lastProgress.start[2] !== null);
    const clickToListMs = lastProgress.start[2] - lastProgress.start[1];
    assert.ok(clickToListMs >= 12_000, `expected throttled click-to-list >= 12000 ms, got ${clickToListMs} ms`);
  });

  it('accepts rows arriving 7 s after the answer under production times (not maker_has_none)', async () => {
    fake.state.startPage = { layout: 'add-only', piniaDelayMs: 7_000 };
    const logs = [];
    const runner = createRunner({
      config: makeProductionConfig(),
      readMem: () => null,
      log: (l) => logs.push(l),
    });
    const result = await runner.runJob(JOB);
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
    assert.match(logs[1] || '', /^swr: end board=00300009 ok rows=2 page=start clicks=1 start=\d+,\d+,\d+ ms=\d+$/);
  });

  it('rejects old rows when baseline read times out on a blocked thread (baseline unknown)', async () => {
    fake.state.startPage = {
      layout: 'add-only',
      initialBoardId: '00300009',
      initialRows: OLD_ROWS_RAW,
      keepOldRows: true,
      blockDuringFetchMs: 2_500,
    };
    const { result, logs } = await runOne(JOB, {
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
      baselineTimeoutMs: 300,
      emptyWaitMs: 700,
    });
    assert.equal(fake.stats.apiRequests.length, 1);
    // The runner lets the request go only when the baseline read is over. Gone after the 300 ms limit but while the
    // page was still blocked: the read got no answer (an answered read is either quicker, or comes after the block).
    const block = fake.stats.probes.find((p) => p.data.blockEndAt)?.data;
    assert.ok(block, 'expected the page to report its block');
    const { receivedAt } = fake.stats.apiRequests[0];
    assert.ok(receivedAt - block.fetchAt >= 290, `baseline read was answered early: ${receivedAt - block.fetchAt} ms`);
    assert.ok(receivedAt < block.blockEndAt, `baseline read was answered after the block: ${receivedAt - block.blockEndAt} ms`);
    assert.deepEqual(result, { ok: false, reason: 'failed' });
    assert.match(logs[1] || '', /^swr: end board=00300009 reason=failed at=page page=start clicks=1 start=\d+,\d+,\d+ ms=\d+$/);
  });

  it('ends button cooldown on reload without waiting 30 s, and still caps clicks at 3', async () => {
    // Part 1: reloads once after the first click; the second click must come before the 30 s cooldown is over.
    // 700 ms: the click has ended and set its cooldown. 0: the reload comes while the click still runs.
    for (const reloadDelayMs of [700, 0]) {
      fake.state.reset();
      fake.state.startPages = [
        { layout: 'add-only', reloadOnClick: true, reloadDelayMs },
        { layout: 'add-only' },
      ];
      const first = await runOne(JOB, {
        clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
        spareAfterMs: 20_000,
      });
      assert.equal(fake.stats.startPageLoads, 2);
      assert.deepEqual(first.result, {
        ok: true,
        kind: 'v2',
        from: new URL(fake.urls.startUrl).host,
        rows: EXPECTED_ROWS,
      }, `reload after ${reloadDelayMs} ms`);
    }

    // Part 2: endless reload loop clicks at most 3 times total even with cooldown reset each reload.
    fake.state.reset();
    fake.state.startPage = { layout: 'add-only', reloadOnClick: true };
    fake.state.sparePage = { layout: 'none' };
    const loop = await runOne(JOB, {
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
      spareAfterMs: 6_000,
      visitTimeoutMs: 7_000,
    });
    assert.deepEqual(loop.result, { ok: false, reason: 'timeout' });
    assert.equal(fake.stats.startPageLoads, 4, `expected 1 initial load + 3 capped reloads, got ${fake.stats.startPageLoads}`);
  });

  it('logs structured end lines with timing progress for real ok, child timeout, and parent-kill timeout runs', async () => {
    // 1. Real ok run (2 clicks on start).
    fake.state.startPage = { layout: 'card-then-connect' };
    const okRun = await runOne(JOB);
    assert.equal(okRun.result.ok, true);
    const okMatch = /^swr: end board=00300009 ok rows=2 page=start clicks=2 start=(\d+),(\d+),(\d+) ms=(\d+)$/.exec(okRun.logs[1] || '');
    assert.ok(okMatch, `unexpected ok end line: ${okRun.logs[1]}`);
    const [, okCommit, okClick, okAns, okMs] = okMatch.map(Number);
    assert.ok(okCommit <= okClick && okClick <= okAns && okAns <= okMs, `non-monotonic ok timings: ${okRun.logs[1]}`);
    assert.equal((okRun.logs[1] || '').includes('spare='), false);

    // 2. Real timeout by child (switches from start to spare).
    fake.state.reset();
    fake.state.startPage = { layout: 'add-only', neverFetch: true };
    fake.state.sparePage = { layout: 'connect-direct', neverFetch: true };
    const childTo = await runOne(JOB, {
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
      spareAfterMs: 4_000,
      visitTimeoutMs: 9_000,
    });
    assert.deepEqual(childTo.result, { ok: false, reason: 'timeout' });
    assert.match(
      childTo.logs[1] || '',
      /^swr: end board=00300009 reason=timeout page=spare clicks=2 start=\d+,\d+,- spare=\d+,\d+,- ms=\d+$/,
    );

    // 3. Real timeout by parent deadline kill (keeps last IPC progress).
    fake.state.reset();
    fake.state.startPage = { layout: 'add-only', neverFetch: true };
    const parentKill = await runOne(JOB, {
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
      jobTimeoutMs: 7_000,
    });
    assert.deepEqual(parentKill.result, { ok: false, reason: 'timeout' });
    assert.match(
      parentKill.logs[1] || '',
      /^swr: end board=00300009 reason=timeout page=start clicks=1 start=\d+,\d+,- ms=\d+$/,
    );
  });

  it('switches to spare at spareNoClickMs (well before spareAfterMs) when start page never shows a button', async () => {
    fake.state.startPage = { layout: 'none' };
    fake.state.sparePage = { layout: 'connect-direct' };
    const { result, logs } = await runOne(JOB, {
      spareNoClickMs: 1_500,
      spareAfterMs: 12_000,
    });
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.spareUrl).host,
      rows: EXPECTED_ROWS,
    });
    const m = /^swr: end board=00300009 ok rows=2 page=spare clicks=1 start=\d+,-,- spare=(\d+),(\d+),(\d+) ms=(\d+)$/.exec(logs[1] || '');
    assert.ok(m, `unexpected end line: ${logs[1]}`);
    const spareCommit = Number(m[1]);
    assert.ok(spareCommit >= 1_450, `switched before spareNoClickMs: ${spareCommit} ms`);
    assert.ok(spareCommit < 6_000, `switched too late (near spareAfterMs): ${spareCommit} ms`);
  });

  it('stays on start past spareNoClickMs and never opens spare when a button shows just before spareNoClickMs', async () => {
    fake.state.startPage = { layout: 'connect-direct', buttonDelayMs: 2_000, connectMs: 2_000 };
    fake.state.sparePage = { layout: 'connect-direct' };
    const { result, logs } = await runOne(JOB, {
      spareNoClickMs: 3_500,
      spareAfterMs: 14_000,
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
    });
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.startUrl).host,
      rows: EXPECTED_ROWS,
    });
    assert.equal(fake.stats.sparePageLoads, 0, 'spare page must never be opened');
    const m = /^swr: end board=00300009 ok rows=2 page=start clicks=1 start=\d+,(\d+),(\d+) ms=\d+$/.exec(logs[1] || '');
    assert.ok(m, `unexpected end line: ${logs[1]}`);
    const [, startClick, startAns] = m.map(Number);
    assert.ok(startClick < 3_500, `expected click before spareNoClickMs, got ${startClick} ms`);
    assert.ok(startAns >= 3_500, `expected answer after spareNoClickMs, got ${startAns} ms`);
  });

  it('stays past spareNoClickMs until spareAfterMs when start page was clicked but never answers', async () => {
    fake.state.startPage = { layout: 'add-only', neverFetch: true };
    fake.state.sparePage = { layout: 'connect-direct' };
    const { result, logs } = await runOne(JOB, {
      spareNoClickMs: 1_500,
      spareAfterMs: 4_500,
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
    });
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.spareUrl).host,
      rows: EXPECTED_ROWS,
    });
    const m = /^swr: end board=00300009 ok rows=2 page=spare clicks=2 start=\d+,(\d+),- spare=(\d+),\d+,\d+ ms=\d+$/.exec(logs[1] || '');
    assert.ok(m, `unexpected end line: ${logs[1]}`);
    const [, startClick, spareCommit] = m.map(Number);
    assert.ok(startClick < 1_500, `expected click before spareNoClickMs, got ${startClick} ms`);
    assert.ok(spareCommit >= 4_450, `switched before spareAfterMs: ${spareCommit} ms`);
  });

  it('never leaves a start page that has answered, even when its rows show after spareAfterMs', async () => {
    fake.state.startPage = { layout: 'add-only', piniaDelayMs: 4_000 };
    fake.state.sparePage = { layout: 'connect-direct' };
    const { result, logs } = await runOne(JOB, {
      spareNoClickMs: 2_500,
      spareAfterMs: 2_500,
      emptyWaitMs: PRODUCTION_CONFIG.emptyWaitMs,
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
    });
    assert.equal(result.ok, true);
    assert.equal(result.from, new URL(fake.urls.startUrl).host);
    assert.equal(fake.stats.sparePageLoads, 0, 'spare page must never be opened');
    const m = /page=start clicks=1 start=\d+,\d+,(\d+) ms=\d+$/.exec(logs[1] || '');
    assert.ok(m, `unexpected end line: ${logs[1]}`);
    assert.ok(Number(m[1]) < 2_500, `expected the answer before spareAfterMs, got ${m[1]} ms`);
  });

  it('counts a failed click (covered button timing out) as clicked and does not switch at spareNoClickMs', async () => {
    fake.state.startPage = { layout: 'connect-direct', coverButton: true };
    fake.state.sparePage = { layout: 'connect-direct' };
    const { result, logs } = await runOne(JOB, {
      spareNoClickMs: 2_000,
      spareAfterMs: 5_000,
      clickTimeoutMs: 300,
      clickRetryMs: 150,
      clickCooldownMs: PRODUCTION_CONFIG.clickCooldownMs,
    });
    assert.deepEqual(result, {
      ok: true,
      kind: 'v2',
      from: new URL(fake.urls.spareUrl).host,
      rows: EXPECTED_ROWS,
    });
    const startConnectRuns = fake.stats.probes.filter((p) => p.which === 'start' && p.data.connectRun).length;
    assert.equal(startConnectRuns, 0, 'covered start button handler must never run');
    const m = /^swr: end board=00300009 ok rows=2 page=spare clicks=(\d+) start=\d+,(\d+),- spare=(\d+),\d+,\d+ ms=\d+$/.exec(logs[1] || '');
    assert.ok(m, `unexpected end line: ${logs[1]}`);
    const [, clicks, startClick, spareCommit] = m.map(Number);
    assert.ok(clicks >= 2, `expected failed start click(s) plus spare click, got ${clicks}`);
    assert.ok(startClick < 2_000, `expected failed click attempt before spareNoClickMs, got ${startClick} ms`);
    assert.ok(spareCommit >= 4_950, `switched before spareAfterMs despite failed click: ${spareCommit} ms`);
  });
});
