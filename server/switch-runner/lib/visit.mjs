// Headless Chromium visit logic for EverDriver switch-runner (PLAN B / Contract OBL §3).

import * as fs from 'node:fs';
import { cleanResult, MAX_PROGRESS_CLICKS, MAX_PROGRESS_MS } from './protocol.mjs';

const PACKED_READER_URL = new URL('./reader.src.js', import.meta.url);
const REPO_READER_URL = new URL('../../../src/swl/bookmark.src.js', import.meta.url);
const STANDIN_SRC_URL = new URL('./standin.src.js', import.meta.url);
const STANDIN_TABLE_URL = new URL('./standin-table.json', import.meta.url);

function loadTextFile(url) {
  return fs.readFileSync(url, 'utf8');
}

export function loadReaderSource() {
  if (fs.existsSync(PACKED_READER_URL)) return loadTextFile(PACKED_READER_URL);
  return loadTextFile(REPO_READER_URL);
}

function escapeJsonForScript(json) {
  return json.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function buildStandinInitScript(job, standinSource, tableJson) {
  const vid = parseInt(job.vidPid.slice(0, 4), 16);
  const pid = parseInt(job.vidPid.slice(4, 8), 16);
  const cfg = {
    vid,
    pid,
    board: job.board,
  };
  const cfgJson = escapeJsonForScript(JSON.stringify(cfg));
  const tbl = typeof tableJson === 'string' ? escapeJsonForScript(tableJson) : escapeJsonForScript(JSON.stringify(tableJson));
  return `(\n${standinSource}\n)(${cfgJson}, ${tbl});\n`;
}

export function buildReaderEvalScript(rawReaderSource) {
  const filled = rawReaderSource
    .replace('__RETURN_TO__', () => JSON.stringify('https://everdriver.invalid/'))
    .replace('__TOKEN__', () => JSON.stringify('runner'))
    .replace('__MSG_NO_KEYBOARD__', () => JSON.stringify('no-keyboard'))
    .replace('__MSG_NO_LIST__', () => JSON.stringify('no-list'));

  return `(() => {
  let caught = null;
  let alerted = false;
  const fakeLoc = {
    host: window.location.host,
    assign(url) { caught = String(url); },
  };
  const fakeAlert = () => { alerted = true; };
  ((location, alert) => {
    ${filled}
  })(fakeLoc, fakeAlert);
  const app = [...document.querySelectorAll('*')].find((e) => e.__vue_app__)?.__vue_app__;
  const state = app?.config?.globalProperties?.$pinia?.state?.value ?? {};
  const rawBoard = state.device?.info?.boardId;
  let piniaBoard = null;
  if (typeof rawBoard === 'number' && Number.isInteger(rawBoard) && rawBoard > 0 && rawBoard <= 0xffffffff) {
    piniaBoard = rawBoard.toString(16).padStart(8, '0');
  } else if (typeof rawBoard === 'string' && /^[0-9a-f]{8}$/i.test(rawBoard) && rawBoard !== '00000000') {
    piniaBoard = rawBoard.toLowerCase();
  }
  if (alerted || !caught) return { piniaBoard, list: null };
  const idx = caught.indexOf('#swl=');
  if (idx < 0) return { piniaBoard, list: null };
  try {
    const parsed = JSON.parse(decodeURIComponent(caught.slice(idx + 5)));
    if (parsed && parsed.s === 'everdriver.switch-list/1' && Array.isArray(parsed.rows) && parsed.rows.length > 0) {
      return {
        piniaBoard,
        list: {
          board: typeof parsed.board === 'string' ? parsed.board.toLowerCase() : null,
          kind: typeof parsed.kind === 'string' ? parsed.kind : '',
          from: typeof parsed.from === 'string' ? parsed.from : '',
          rows: parsed.rows,
        },
      };
    }
  } catch {}
  return { piniaBoard, list: null };
})()`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function raceTimeout(promise, ms, fallback) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), Math.max(1, ms));
  });
  return Promise.race([
    promise.finally(() => { if (timer !== null) clearTimeout(timer); }),
    timeout,
  ]);
}

function isAllowedUrl(rawUrl, allowedOriginSet) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (!allowedOriginSet.has(u.origin)) return false;
  let decoded = u.pathname;
  try {
    decoded = decodeURIComponent(u.pathname);
  } catch {
    // Keep raw pathname when percent-encoding is invalid.
  }
  const normRaw = u.pathname.replace(/\/+/g, '/').toLowerCase();
  const normDec = decoded.replace(/\/+/g, '/').toLowerCase();
  if (normRaw.includes('/storage/firmware/') || normDec.includes('/storage/firmware/')) {
    return false;
  }
  return true;
}

function lastPathSegment(urlObj) {
  const parts = urlObj.pathname.split('/');
  return parts[parts.length - 1] || '';
}

function axisListBoardId(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (lastPathSegment(u) !== 'getAxisListV3') return null;
  return (u.searchParams.get('board_id') || '').toLowerCase();
}

function buildResolverRules(allowedOrigins) {
  const hosts = [];
  const seen = new Set();
  for (const origin of allowedOrigins) {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error('unsupported origin protocol');
    }
    const h = u.hostname;
    if (!h || /[\s,]/.test(h)) throw new Error('invalid host');
    if (!seen.has(h)) {
      seen.add(h);
      hosts.push(h);
    }
  }
  return ['MAP * ~NOTFOUND', ...hosts.map((h) => `EXCLUDE ${h}`)].join(' , ');
}

function newPageState() {
  return {
    answered: false,
    baselineTaken: false,
    baselinePending: null,
    baseline: null,
    baselineUnknown: true,
    emptySince: null,
    rowsJson: null,
    rowsSince: null,
    otherApiBoard: null,
    lastSeenWrongBoard: false,
    connectClicks: 0,
    nextConnectAt: -Infinity,
    addClicks: 0,
    nextAddAt: -Infinity,
  };
}

function resetDocumentState(state) {
  state.answered = false;
  state.baselineTaken = false;
  state.baselinePending = null;
  state.baseline = null;
  state.baselineUnknown = true;
  state.emptySince = null;
  state.rowsJson = null;
  state.rowsSince = null;
  state.otherApiBoard = null;
  state.lastSeenWrongBoard = false;
  state.nextConnectAt = -Infinity;
  state.nextAddAt = -Infinity;
}

function isPrimaryMainFrame(req, primaryPage) {
  if (!primaryPage) return false;
  try {
    return req.frame() === primaryPage.mainFrame();
  } catch {
    return false;
  }
}

async function readPageWithTimeout(page, readScript, timeoutMs) {
  return raceTimeout(
    page.evaluate(readScript).catch(() => null),
    timeoutMs,
    null,
  );
}

async function checkVisible(loc, timeoutMs) {
  return raceTimeout(
    loc.isVisible().catch(() => null),
    timeoutMs,
    null,
  );
}

async function tryClickButtons(page, pageState, config, now, { deadline, getEpoch, onClickTried }) {
  const rem1 = deadline - now();
  if (rem1 <= 0) return;
  const connectLoc = page.getByText(/^\s*Connect Now\s*$/i).filter({ visible: true }).first();
  const connectVisible = await checkVisible(connectLoc, Math.min(config.clickTimeoutMs, rem1));
  // Unknown visibility (timeout/error): do nothing in this round; never fall through to "Add Device".
  if (connectVisible === null) return;
  if (connectVisible) {
    const t = now();
    const remClick = deadline - t;
    if (remClick > 0 && pageState.connectClicks < config.maxClicksPerButton && t >= pageState.nextConnectAt) {
      const clickEpoch = getEpoch();
      pageState.connectClicks++;
      onClickTried();
      const clickTimeout = Math.min(config.clickTimeoutMs, remClick);
      const clicked = await raceTimeout(
        connectLoc.click({ timeout: clickTimeout }).then(() => true, () => false),
        clickTimeout + 200,
        false,
      );
      if (getEpoch() === clickEpoch) {
        pageState.nextConnectAt = now() + (clicked ? config.clickCooldownMs : config.clickRetryMs);
      }
    }
    return;
  }

  const rem2 = deadline - now();
  if (rem2 <= 0) return;
  const addLoc = page.getByText(/^\s*Add Device\s*$/i).filter({ visible: true }).first();
  const addVisible = await checkVisible(addLoc, Math.min(config.clickTimeoutMs, rem2));
  if (addVisible === true) {
    const t = now();
    const remClick = deadline - t;
    if (remClick > 0 && pageState.addClicks < config.maxClicksPerButton && t >= pageState.nextAddAt) {
      const clickEpoch = getEpoch();
      pageState.addClicks++;
      onClickTried();
      const clickTimeout = Math.min(config.clickTimeoutMs, remClick);
      const clicked = await raceTimeout(
        addLoc.click({ timeout: clickTimeout }).then(() => true, () => false),
        clickTimeout + 200,
        false,
      );
      if (getEpoch() === clickEpoch) {
        pageState.nextAddAt = now() + (clicked ? config.clickCooldownMs : config.clickRetryMs);
      }
    }
  }
}

/**
 * Run one headless Chromium visit for `job` under `config`.
 * If `onResult` is provided, it is invoked with `(result, failStage)` right before closing the browser
 * (`failStage` is a fixed stage word when `result` is `{ ok: false, reason: 'failed' }`, else `null`).
 */
export async function runVisit(job, config, { chromium, executablePath, onProgress, onResult, now = Date.now } = {}) {
  let browser = null;
  let result = { ok: false, reason: 'failed' };
  let stage = 'load';

  const progress = {
    page: '-',
    clicks: 0,
    start: [null, null, null],
    spare: null,
  };
  const emitProgress = () => {
    if (typeof onProgress === 'function') {
      try {
        onProgress({
          page: progress.page,
          clicks: progress.clicks,
          start: [...progress.start],
          spare: progress.spare ? [...progress.spare] : null,
        });
      } catch {
        // Ignore callback failure.
      }
    }
  };

  const emitResult = (res, failStage) => {
    result = cleanResult(res);
    const effectiveStage = result.ok === false && result.reason === 'failed'
      ? (res && res.ok === false && res.reason === 'failed' ? (failStage ?? stage) : 'result')
      : null;
    if (typeof onResult === 'function') {
      try {
        onResult(result, effectiveStage);
      } catch {
        // Ignore callback failure; still close browser.
      }
    }
    return result;
  };

  try {
    if (typeof config.spareAfterMs !== 'number' || !Number.isFinite(config.spareAfterMs) || config.spareAfterMs < 0) {
      throw new Error('invalid spareAfterMs');
    }
    if (typeof config.spareNoClickMs !== 'number' || !Number.isFinite(config.spareNoClickMs) || config.spareNoClickMs < 0) {
      throw new Error('invalid spareNoClickMs');
    }
    const askedBoard = job.board.toLowerCase();
    const allowedOriginSet = new Set(config.allowedOrigins.map((o) => new URL(o).origin));
    const resolverRules = buildResolverRules(config.allowedOrigins);
    const standinSource = loadTextFile(STANDIN_SRC_URL);
    const tableJson = loadTextFile(STANDIN_TABLE_URL);
    const standinScript = buildStandinInitScript(job, standinSource, tableJson);
    const readScript = buildReaderEvalScript(loadReaderSource());

    stage = 'launch';
    try {
      browser = await chromium.launch({
        headless: true,
        chromiumSandbox: true,
        ...(executablePath ? { executablePath } : {}),
        args: [
          '--disable-dev-shm-usage',
          `--host-resolver-rules=${resolverRules}`,
        ],
      });
    } catch {
      return emitResult({ ok: false, reason: 'failed' }, 'launch');
    }

    stage = 'open';
    emitProgress();
    const context = await browser.newContext({
      locale: config.locale,
      viewport: config.viewport,
      serviceWorkers: 'block',
      acceptDownloads: false,
      permissions: [],
    });

    await context.routeWebSocket(/.*/, (ws) => {
      ws.close();
    });

    let pageEpoch = 0;
    let pageState = newPageState();
    let refused = false;
    let softRefused = false; // 401/403 for another document/script/data call: a refusal only when no list is answered
    const requestEpochs = new WeakMap();
    let primaryPage = null;
    let t0 = now();
    let currentPage = 'start';
    const elapsed = () => Math.min(MAX_PROGRESS_MS, Math.max(0, Math.round(now() - t0)));

    context.on('page', (extra) => {
      if (primaryPage && extra !== primaryPage) {
        void extra.close().catch(() => {});
      }
    });

    await context.addInitScript({ content: standinScript });

    await context.route('**/*', async (route) => {
      const req = route.request();
      const rawUrl = req.url();
      if (!isAllowedUrl(rawUrl, allowedOriginSet)) {
        await route.abort().catch(() => {});
        return;
      }
      if (req.isNavigationRequest() && isPrimaryMainFrame(req, primaryPage)) {
        pageEpoch++;
        resetDocumentState(pageState);
      }
      const epoch = pageEpoch;
      requestEpochs.set(req, epoch);
      if (req.method() === 'GET' && !pageState.answered) {
        const bid = axisListBoardId(rawUrl);
        if (bid === askedBoard && primaryPage) {
          if (!pageState.baselineTaken) {
            pageState.baselineTaken = true;
            const p = (async () => {
              const snap = await readPageWithTimeout(primaryPage, readScript, config.baselineTimeoutMs);
              if (epoch === pageEpoch && !pageState.answered) {
                if (snap === null) {
                  pageState.baselineUnknown = true;
                  pageState.baseline = null;
                } else {
                  pageState.baselineUnknown = false;
                  pageState.baseline = snap.list?.rows ? JSON.stringify(snap.list.rows) : null;
                }
              }
            })();
            pageState.baselinePending = p;
            try {
              await p;
            } finally {
              if (pageState.baselinePending === p) pageState.baselinePending = null;
            }
          } else if (pageState.baselinePending) {
            await pageState.baselinePending;
          }
        }
      }
      await route.continue().catch(() => {});
    });

    context.on('response', (res) => {
      let u;
      try {
        u = new URL(res.url());
      } catch {
        return;
      }
      if (!allowedOriginSet.has(u.origin)) return;
      const status = res.status();
      if (status === 401 || status === 403 || status === 429) {
        const req = res.request();
        const decisive = status === 429
          || (req.isNavigationRequest() && isPrimaryMainFrame(req, primaryPage))
          || lastPathSegment(u) === 'getAxisListV3';
        if (decisive) refused = true;
        else if (/^(document|script|xhr|fetch)$/.test(req.resourceType())) softRefused = true;
      }
    });

    // Finished, not only answered: the rows cannot be on the page before the whole body is here.
    context.on('requestfinished', async (req) => {
      let u;
      try {
        u = new URL(req.url());
      } catch {
        return;
      }
      if (!allowedOriginSet.has(u.origin)) return;
      if (req.method() !== 'GET' || lastPathSegment(u) !== 'getAxisListV3') return;
      const epoch = requestEpochs.get(req);
      if (epoch !== pageEpoch) return;
      const res = await req.response().catch(() => null);
      if (!res || res.status() !== 200) return;
      if (epoch !== pageEpoch) return;
      const bid = (u.searchParams.get('board_id') || '').toLowerCase();
      if (bid === askedBoard) {
        pageState.answered = true;
        const slot = currentPage === 'spare' ? progress.spare : progress.start;
        if (slot && slot[2] === null) {
          slot[2] = elapsed();
          emitProgress();
        }
      } else if (/^[0-9a-f]{8}$/.test(bid) && bid !== '00000000') {
        pageState.otherApiBoard = bid;
      }
    });

    const page = await context.newPage();
    primaryPage = page;
    page.on('dialog', (dialog) => {
      void dialog.dismiss().catch(() => {});
    });

    stage = 'page';
    t0 = now();
    const visitDeadline = t0 + config.visitTimeoutMs;

    const navigateTo = async (url, which) => {
      const rem = visitDeadline - now();
      if (rem <= 0) return;
      let committed = false;
      try {
        await page.goto(url, {
          waitUntil: 'commit',
          timeout: Math.min(config.gotoTimeoutMs, rem),
        });
        committed = true;
      } catch {
        // Timed out or aborted before commit.
      }
      if (committed) {
        const slot = which === 'spare' ? progress.spare : progress.start;
        if (slot && slot[0] === null) {
          slot[0] = elapsed();
          emitProgress();
        }
      }
    };

    const onClickTried = () => {
      if (progress.clicks < MAX_PROGRESS_CLICKS) progress.clicks++;
      const slot = currentPage === 'spare' ? progress.spare : progress.start;
      if (slot && slot[1] === null) slot[1] = elapsed();
      emitProgress();
    };

    currentPage = 'start';
    progress.page = 'start';
    emitProgress();
    await navigateTo(config.startUrl, 'start');
    if (refused) return emitResult({ ok: false, reason: 'maker_refused' });

    let usedSpare = false;
    while (now() < visitDeadline) {
      if (refused) return emitResult({ ok: false, reason: 'maker_refused' });

      const elapsedMs = now() - t0;
      if (
        !usedSpare &&
        !pageState.answered &&
        (elapsedMs >= config.spareAfterMs || (elapsedMs >= config.spareNoClickMs && progress.clicks === 0))
      ) {
        usedSpare = true;
        currentPage = 'spare';
        pageEpoch++;
        pageState = newPageState();
        progress.page = 'spare';
        progress.spare = [null, null, null];
        emitProgress();
        await navigateTo(config.spareUrl, 'spare');
        if (refused) return emitResult({ ok: false, reason: 'maker_refused' });
        continue;
      }

      const rem = visitDeadline - now();
      if (rem <= 0) break;

      const snap = await readPageWithTimeout(page, readScript, Math.min(config.readTimeoutMs, rem));
      if (refused) return emitResult({ ok: false, reason: 'maker_refused' });

      const piniaBoard = snap?.piniaBoard ?? null;
      const list = snap?.list ?? null;
      const rowsJson = list?.rows ? JSON.stringify(list.rows) : null;

      if (list && rowsJson) {
        const isWrongBoard =
          (piniaBoard !== null && piniaBoard !== askedBoard) ||
          (piniaBoard === null && list.board !== null && list.board !== askedBoard) ||
          (!pageState.answered && pageState.otherApiBoard !== null && pageState.otherApiBoard !== askedBoard);
        pageState.lastSeenWrongBoard = isWrongBoard;
      } else if (snap !== null) {
        // A read without an answer (page busy, or cut short by the deadline) changes nothing.
        pageState.lastSeenWrongBoard = false;
      }

      if (pageState.answered) {
        const fresh = !pageState.baselineUnknown && piniaBoard === askedBoard && list && rowsJson !== null && rowsJson !== pageState.baseline;
        if (!fresh || rowsJson !== pageState.rowsJson) {
          pageState.rowsJson = fresh ? rowsJson : null;
          pageState.rowsSince = now();
        }
        if (fresh && now() - pageState.rowsSince >= config.settleMs) {
          return emitResult({
            ok: true,
            kind: list.kind,
            from: list.from,
            rows: list.rows,
          });
        }
        if (piniaBoard === askedBoard && !fresh) {
          if (pageState.emptySince === null) pageState.emptySince = now();
          if (now() - pageState.emptySince >= config.emptyWaitMs) {
            // Rows that were there before the answer (or with unknown baseline) say nothing about what the maker has.
            return emitResult({ ok: false, reason: rowsJson === null ? 'maker_has_none' : 'failed' });
          }
        } else {
          pageState.emptySince = null;
        }
      } else if (snap !== null) {
        await tryClickButtons(page, pageState, config, now, {
          deadline: visitDeadline,
          getEpoch: () => pageEpoch,
          onClickTried,
        });
      }

      if (refused) return emitResult({ ok: false, reason: 'maker_refused' });
      const left = visitDeadline - now();
      if (left <= 0) break;
      await sleep(Math.min(config.pollMs, left));
    }

    if (refused) return emitResult({ ok: false, reason: 'maker_refused' });
    if (softRefused && !pageState.answered) return emitResult({ ok: false, reason: 'maker_refused' });
    if (pageState.lastSeenWrongBoard) return emitResult({ ok: false, reason: 'wrong_board' });
    return emitResult({ ok: false, reason: 'timeout' });
  } catch {
    return emitResult({ ok: false, reason: 'failed' }, stage);
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
