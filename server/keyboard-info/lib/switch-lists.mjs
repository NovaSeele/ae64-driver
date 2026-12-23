// One-button switch-list store, identity checks, limits, and single-slot scheduler (OBL contract v1.2).

import { secondsUntilNextUtcDay, utcDayString } from './limits.mjs';
import { createRunnerClient, DEFAULT_RUNNER_SOCKET, LOCAL_RESULT } from './runner-client.mjs';
import { isSqliteFull } from './store.mjs';
import { SWITCH_LIST_SCHEMA, validateSwitchReport } from './validate.mjs';
import { PLATFORM_VENDOR_IDS } from './verdict.mjs';

export const SWITCH_LISTS_PATH = '/api/switch-lists';
export const SWITCH_LIST_REQUEST_SCHEMA = 'everdriver.switch-list-request/1';
export const REFUSED_BOARDS = new Set(['0030000d', '0030000a']);
export const DEFAULT_ALLOWED_FROM_HOSTS = ['hub.xsyd.top', 'v2-dev.xsyd.top'];

const HEX8_RE = /^[0-9a-f]{8}$/;
const KEY_RE = /^([0-9a-f]{8})-([0-9a-f]{8})$/;
const REQUEST_KEYS = ['schema', 'board', 'vidPid'];
const OK_ANSWER_KEYS = ['ok', 'kind', 'from', 'rows'];
const FAIL_ANSWER_KEYS = ['ok', 'reason'];

// Failure reasons accepted from the runner itself (matches switch-runner protocol.mjs).
const RUNNER_OWN_REASONS = new Set([
  'bad_request',
  'busy',
  'maker_refused',
  'maker_has_none',
  'wrong_board',
  'timeout',
  'failed',
]);

// Failure reasons generated only by our own runner client; never trusted from wire JSON.
const CLIENT_OWN_REASONS = new Set(['unreachable', 'no_answer', 'invalid']);

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const DEFAULT_LIST_TTL_MS = 30 * DAY_MS;
const DEFAULT_VISIT_GAP_MS = 30_000;
const DEFAULT_FAIL_WAIT_MS = HOUR_MS;
const DEFAULT_BUSY_WAIT_MS = 5 * MINUTE_MS;
const DEFAULT_MAX_KEY_FAILS_PER_DAY = 3;
const DEFAULT_NONE_WAIT_MS = DAY_MS;
const DEFAULT_REFUSAL_STOP_MS = DAY_MS;
const DEFAULT_GET_REFRESH_WAIT_MS = DAY_MS;
const DEFAULT_MAX_VISITS_PER_DAY = 20;
const DEFAULT_MAX_QUEUED = 10;
const DEFAULT_MAX_WANTED_KEYS = 1_000;

function isPlainObjectWithExactKeys(val, expected) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  if (Object.getPrototypeOf(val) !== Object.prototype) return false;
  const keys = Object.keys(val);
  if (keys.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (!Object.hasOwn(val, expected[i])) return false;
  }
  return true;
}

/**
 * Parse SWL_FETCH env var without failing startup: unset or 'on' -> true; 'off' -> false;
 * any unknown value logs one line and defaults to false so keyboard reports keep running.
 */
export function parseSwlFetchEnv(raw, logger = console) {
  if (raw === undefined) return true;
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'on') return true;
  if (norm === 'off') return false;
  logger.error('swl: unknown SWL_FETCH value, turning fetch off');
  return false;
}

export function parseListKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const m = KEY_RE.exec(rawKey);
  if (!m) return null;
  return { key: rawKey, board: m[1], vidPid: m[2] };
}

export function validateRequestBody(input) {
  if (!isPlainObjectWithExactKeys(input, REQUEST_KEYS)) return { ok: false };
  if (input.schema !== SWITCH_LIST_REQUEST_SCHEMA) return { ok: false };
  if (typeof input.board !== 'string' || !HEX8_RE.test(input.board)) return { ok: false };
  if (typeof input.vidPid !== 'string' || !HEX8_RE.test(input.vidPid)) return { ok: false };
  return {
    ok: true,
    key: `${input.board}-${input.vidPid}`,
    board: input.board,
    vidPid: input.vidPid,
  };
}

export function validateIdentity(board, vidPid) {
  if (typeof board !== 'string' || !HEX8_RE.test(board) || typeof vidPid !== 'string' || !HEX8_RE.test(vidPid)) {
    return { ok: false, reason: 'bad_format' };
  }
  if (board === '00000000') {
    return { ok: false, reason: 'zero_board' };
  }
  // AE64 Max and Pro ship with the app and are refused for every vendor id.
  if (REFUSED_BOARDS.has(board)) {
    return { ok: false, reason: 'shipped_board' };
  }
  const vid = parseInt(vidPid.slice(0, 4), 16);
  if (!PLATFORM_VENDOR_IDS.has(vid)) {
    return { ok: false, reason: 'unsupported_vendor' };
  }
  if (vid === 0x1ca6) {
    const pid = vidPid.slice(4, 8);
    const expectedBoard = `00${pid.slice(0, 2)}00${pid.slice(2, 4)}`;
    if (board !== expectedBoard) {
      return { ok: false, reason: 'board_pid_mismatch' };
    }
  }
  return { ok: true };
}

function formatColonVidPid(vidPid) {
  return `${vidPid.slice(0, 4)}:${vidPid.slice(4, 8)}`;
}

/**
 * Validate a runner response as if sent by a stranger.
 * Returns `{ outcome: 'ok', kind, from, rows }`, `{ outcome: 'fail', reason }`, or `{ outcome: 'invalid' }`.
 */
export function validateRunnerAnswer(answer, { board, vidPid, endIso, allowedFromHosts }) {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
    return { outcome: 'invalid' };
  }
  if (Object.getPrototypeOf(answer) !== Object.prototype) {
    return { outcome: 'invalid' };
  }

  if (answer.ok === false) {
    if (!isPlainObjectWithExactKeys(answer, FAIL_ANSWER_KEYS)) {
      return { outcome: 'invalid' };
    }
    if (typeof answer.reason !== 'string') {
      return { outcome: 'invalid' };
    }
    if (answer[LOCAL_RESULT] === true) {
      if (!CLIENT_OWN_REASONS.has(answer.reason)) return { outcome: 'invalid' };
      return answer.reason === 'invalid'
        ? { outcome: 'invalid' }
        : { outcome: 'fail', reason: answer.reason };
    }
    // Untrusted wire answer: never accept our own transport words (`unreachable`, `no_answer`, `invalid`).
    if (!RUNNER_OWN_REASONS.has(answer.reason)) {
      return { outcome: 'invalid' };
    }
    return { outcome: 'fail', reason: answer.reason };
  }

  if (answer.ok === true) {
    if (!isPlainObjectWithExactKeys(answer, OK_ANSWER_KEYS)) {
      return { outcome: 'invalid' };
    }
    const envelope = {
      schema: SWITCH_LIST_SCHEMA,
      app: '0.0.0',
      source: 'web',
      createdAt: endIso,
      board,
      vidPid: formatColonVidPid(vidPid),
      kind: answer.kind,
      from: answer.from,
      rows: answer.rows,
    };
    const checked = validateSwitchReport(envelope);
    if (!checked.ok) return { outcome: 'invalid' };
    if (!allowedFromHosts.has(checked.report.from)) return { outcome: 'invalid' };
    if (!Array.isArray(checked.report.rows) || checked.report.rows.length < 1) {
      return { outcome: 'invalid' };
    }
    return {
      outcome: 'ok',
      kind: checked.report.kind,
      from: checked.report.from,
      rows: checked.report.rows,
    };
  }

  return { outcome: 'invalid' };
}

function buildListResponse(row) {
  return {
    schema: SWITCH_LIST_SCHEMA,
    board: row.board,
    vidPid: row.vid_pid,
    kind: row.kind,
    from: row.from_host,
    fetchedAt: row.ended_at,
    rows: JSON.parse(String(row.resolved_rows_json)),
  };
}

export function createSwitchLists({
  store,
  now = () => Date.now(),
  timers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
  fetchEnabled = true,
  runnerSocket = DEFAULT_RUNNER_SOCKET,
  runnerClient = null,
  allowedFromHosts = DEFAULT_ALLOWED_FROM_HOSTS,
  maxVisitsPerDay = DEFAULT_MAX_VISITS_PER_DAY,
  maxQueued = DEFAULT_MAX_QUEUED,
  visitGapMs = DEFAULT_VISIT_GAP_MS,
  listTtlMs = DEFAULT_LIST_TTL_MS,
  failWaitMs = DEFAULT_FAIL_WAIT_MS,
  busyWaitMs = DEFAULT_BUSY_WAIT_MS,
  maxKeyFailsPerDay = DEFAULT_MAX_KEY_FAILS_PER_DAY,
  noneWaitMs = DEFAULT_NONE_WAIT_MS,
  refusalStopMs = DEFAULT_REFUSAL_STOP_MS,
  getRefreshWaitMs = DEFAULT_GET_REFRESH_WAIT_MS,
  maxWantedKeys = DEFAULT_MAX_WANTED_KEYS,
  logger = console,
} = {}) {
  const db = store.db;
  const fromHostSet = new Set(allowedFromHosts.map((h) => String(h).toLowerCase()));
  const callRunner = runnerClient ?? createRunnerClient({ socketPath: runnerSocket, timers });

  let tablesReady = false;
  let stmts = null;
  let started = false;
  let closed = false;
  let scheduleTimer = null;
  let activeJobPromise = null;
  let activeAbort = null;

  function hasFetchesTable() {
    return Boolean(
      db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'switch_fetches'").get(),
    );
  }

  function prepareStatements() {
    stmts = {
      begin: db.prepare('BEGIN IMMEDIATE'),
      commit: db.prepare('COMMIT'),
      rollback: db.prepare('ROLLBACK'),
      newestOk: db.prepare(`
        SELECT sf.id, sf.board, sf.vid_pid, sf.kind, sf.from_host, sf.ended_at,
               sf.row_count, sf.same_as, COALESCE(sf.rows_json, orig.rows_json) AS resolved_rows_json
          FROM switch_fetches sf
          LEFT JOIN switch_fetches orig ON orig.id = sf.same_as
         WHERE sf.key = ? AND sf.state = 'ok'
         ORDER BY sf.id DESC
         LIMIT 1
      `),
      activeForKey: db.prepare(`
        SELECT id, state
          FROM switch_fetches
         WHERE key = ? AND state IN ('queued', 'running')
         ORDER BY id DESC
         LIMIT 1
      `),
      newestFinishedForKey: db.prepare(`
        SELECT id, state, reason, ended_at
          FROM switch_fetches
         WHERE key = ? AND state IN ('ok', 'kept_old', 'failed', 'maker_has_none')
         ORDER BY id DESC
         LIMIT 1
      `),
      newestAttemptedForKey: db.prepare(`
        SELECT id, state, reason, ended_at
          FROM switch_fetches
         WHERE key = ?
           AND state IN ('ok', 'kept_old', 'failed', 'maker_has_none')
           AND reason NOT IN ('off', 'stopped', 'maker_refused')
         ORDER BY id DESC
         LIMIT 1
      `),
      countKeyFailsToday: db.prepare(`
        SELECT COUNT(*) AS n
          FROM switch_fetches
         WHERE key = ?
           AND state IN ('failed', 'kept_old')
           AND reason NOT IN ('off', 'stopped', 'maker_refused', 'busy', 'unreachable')
           AND substr(ended_at, 1, 10) = ?
      `),
      lastGetRefreshForKey: db.prepare(`
        SELECT MAX(COALESCE(ended_at, queued_at)) AS ts
          FROM switch_fetches
         WHERE key = ? AND source = 'get'
      `),
      lastRefusal: db.prepare(`
        SELECT MAX(ended_at) AS ended_at
          FROM switch_fetches
         WHERE reason = 'maker_refused'
      `),
      lastVisitEnd: db.prepare(`
        SELECT MAX(ended_at) AS ended_at
          FROM switch_fetches
         WHERE ended_at IS NOT NULL
           AND starts > 0
           AND reason NOT IN ('busy', 'unreachable', 'off', 'stopped')
      `),
      countQueued: db.prepare("SELECT COUNT(*) AS n FROM switch_fetches WHERE state = 'queued'"),
      nextQueued: db.prepare("SELECT * FROM switch_fetches WHERE state = 'queued' ORDER BY id ASC LIMIT 1"),
      insertJob: db.prepare(`
        INSERT INTO switch_fetches (key, board, vid_pid, state, reason, source, queued_at, starts)
        VALUES (?, ?, ?, 'queued', '', ?, ?, 0)
      `),
      markRunning: db.prepare(`
        UPDATE switch_fetches
           SET state = 'running', started_at = ?, starts = starts + 1
         WHERE id = ? AND state = 'queued'
      `),
      finishOk: db.prepare(`
        UPDATE switch_fetches
           SET state = 'ok',
               reason = '',
               ended_at = ?,
               kind = ?,
               from_host = ?,
               row_count = ?,
               rows_json = ?,
               same_as = ?
         WHERE id = ?
      `),
      finishKeptOld: db.prepare(`
        UPDATE switch_fetches
           SET state = 'kept_old',
               reason = 'too_few_rows',
               ended_at = ?,
               kind = ?,
               from_host = ?,
               row_count = ?,
               rows_json = ?,
               same_as = NULL
         WHERE id = ?
      `),
      finishFail: db.prepare(`
        UPDATE switch_fetches
           SET state = ?,
               reason = ?,
               ended_at = ?
         WHERE id = ?
      `),
      failAllQueued: db.prepare(`
        UPDATE switch_fetches
           SET state = 'failed',
               reason = ?,
               ended_at = ?
         WHERE state = 'queued'
      `),
      failAllActive: db.prepare(`
        UPDATE switch_fetches
           SET state = 'failed',
               reason = ?,
               ended_at = ?
         WHERE state IN ('queued', 'running')
      `),
      // `ended_at` marks when the cut visit ended, so its second visit keeps the gap too.
      requeueSingleStart: db.prepare(`
        UPDATE switch_fetches
           SET state = 'queued',
               ended_at = ?
         WHERE state = 'running' AND starts = 1
      `),
      failOtherRunning: db.prepare(`
        UPDATE switch_fetches
           SET state = 'failed',
               reason = 'restart',
               ended_at = ?
         WHERE state = 'running' AND starts <> 1
      `),
      visitsForDay: db.prepare('SELECT n FROM switch_visits WHERE day = ?'),
      incVisits: db.prepare(`
        INSERT INTO switch_visits (day, n) VALUES (?, 1)
        ON CONFLICT(day) DO UPDATE SET n = n + 1
      `),
      decVisits: db.prepare('UPDATE switch_visits SET n = MAX(0, n - 1) WHERE day = ?'),
      bumpWanted: db.prepare('UPDATE switch_wanted SET count = count + 1, last_seen = ? WHERE key = ?'),
      countWanted: db.prepare('SELECT COUNT(*) AS n FROM switch_wanted'),
      insertWanted: db.prepare(`
        INSERT INTO switch_wanted (key, reason, count, first_seen, last_seen)
        VALUES (?, ?, 1, ?, ?)
      `),
    };
  }

  // Create tables lazily so databases that never use /api/switch-lists keep their exact page count.
  function ensureTables() {
    if (tablesReady) return true;
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS switch_fetches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key TEXT NOT NULL,
          board TEXT NOT NULL,
          vid_pid TEXT NOT NULL,
          state TEXT NOT NULL,
          reason TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT 'post',
          queued_at TEXT NOT NULL,
          started_at TEXT,
          ended_at TEXT,
          starts INTEGER NOT NULL DEFAULT 0,
          kind TEXT NOT NULL DEFAULT '',
          from_host TEXT NOT NULL DEFAULT '',
          row_count INTEGER NOT NULL DEFAULT 0,
          rows_json TEXT,
          same_as INTEGER REFERENCES switch_fetches(id)
        );
        CREATE INDEX IF NOT EXISTS idx_switch_fetches_key_id ON switch_fetches (key, id);
        CREATE INDEX IF NOT EXISTS idx_switch_fetches_state_id ON switch_fetches (state, id);

        CREATE TABLE IF NOT EXISTS switch_visits (
          day TEXT PRIMARY KEY,
          n INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS switch_wanted (
          key TEXT PRIMARY KEY,
          reason TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 1,
          first_seen TEXT NOT NULL,
          last_seen TEXT NOT NULL
        ) WITHOUT ROWID;
      `);
      prepareStatements();
      tablesReady = true;
      return true;
    } catch (err) {
      if (isSqliteFull(err)) return false;
      throw err;
    }
  }

  function isRefusalActive(nowMs) {
    if (!tablesReady) return false;
    const row = stmts.lastRefusal.get();
    if (!row || !row.ended_at) return false;
    const endedMs = Date.parse(String(row.ended_at));
    return Number.isFinite(endedMs) && nowMs - endedMs < refusalStopMs;
  }

  function keyWaitStatus(key, nowMs) {
    if (!tablesReady) return null;
    const last = stmts.newestAttemptedForKey.get(key);
    if (!last || last.state === 'ok') return null;

    const endedMs = Date.parse(String(last.ended_at ?? ''));
    if (!Number.isFinite(endedMs)) return null;

    if (last.state === 'maker_has_none') {
      const untilMs = endedMs + noneWaitMs;
      if (nowMs < untilMs) {
        return {
          last: 'maker_has_none',
          retryAfter: Math.max(1, Math.ceil((untilMs - nowMs) / 1000)),
        };
      }
      return null;
    }

    // Nobody was visited: wait 5 min only, not counted toward the 3 tries/day cap.
    if (last.state === 'failed' && (last.reason === 'busy' || last.reason === 'unreachable')) {
      const untilMs = endedMs + busyWaitMs;
      if (nowMs < untilMs) {
        return {
          last: 'failed',
          retryAfter: Math.max(1, Math.ceil((untilMs - nowMs) / 1000)),
        };
      }
      return null;
    }

    // failed (including no_answer / invalid) or kept_old: wait 1 h, and at most 3 tries per UTC day.
    const today = utcDayString(nowMs);
    const failsToday = Number(stmts.countKeyFailsToday.get(key, today).n);
    let untilMs = endedMs + failWaitMs;
    if (failsToday >= maxKeyFailsPerDay) {
      const d = new Date(nowMs);
      const nextMidnightMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
      if (nextMidnightMs > untilMs) untilMs = nextMidnightMs;
    }
    if (nowMs < untilMs) {
      return {
        last: 'failed',
        retryAfter: Math.max(1, Math.ceil((untilMs - nowMs) / 1000)),
      };
    }
    return null;
  }

  function isGetRefreshCoolingDown(key, nowMs) {
    if (!tablesReady) return false;
    const row = stmts.lastGetRefreshForKey.get(key);
    if (!row || !row.ts) return false;
    const tsMs = Date.parse(String(row.ts));
    return Number.isFinite(tsMs) && nowMs - tsMs < getRefreshWaitMs;
  }

  function visitsCountForDay(day) {
    if (!tablesReady) return 0;
    const row = stmts.visitsForDay.get(day);
    return row ? Number(row.n) : 0;
  }

  function runTx(fn) {
    stmts.begin.run();
    try {
      const result = fn();
      stmts.commit.run();
      return result;
    } catch (err) {
      try {
        stmts.rollback.run();
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  function recoverOnStartup() {
    if (!hasFetchesTable()) return;
    if (!ensureTables()) return;

    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    try {
      runTx(() => {
        if (!fetchEnabled) {
          stmts.failAllActive.run('off', nowIso);
        } else if (isRefusalActive(nowMs)) {
          stmts.failAllActive.run('stopped', nowIso);
        } else {
          stmts.requeueSingleStart.run(nowIso);
          stmts.failOtherRunning.run(nowIso);
        }
      });
    } catch (err) {
      if (isSqliteFull(err)) {
        logger.error('swl: startup recovery skipped (storage_full)');
        return;
      }
      throw err;
    }
  }

  function clearTimer() {
    if (scheduleTimer !== null) {
      timers.clearTimeout(scheduleTimer);
      scheduleTimer = null;
    }
  }

  function schedule(delayMs = 0) {
    if (closed || !started || !fetchEnabled || !tablesReady || activeJobPromise) return;
    clearTimer();
    const wait = Math.max(0, Math.trunc(delayMs));
    scheduleTimer = timers.setTimeout(() => {
      scheduleTimer = null;
      void runTick();
    }, wait);
    if (scheduleTimer && typeof scheduleTimer.unref === 'function') {
      scheduleTimer.unref();
    }
  }

  async function runTick() {
    try {
      await tick();
    } catch (err) {
      logger.error('swl: tick error:', err?.code ?? err?.name ?? 'unknown');
      if (!closed) schedule(visitGapMs);
    }
  }

  function markJobFailedSafe(jobId, state, reason, endIso, decrementDay = null) {
    try {
      runTx(() => {
        stmts.finishFail.run(state, reason, endIso, jobId);
        if (reason === 'maker_refused') {
          stmts.failAllQueued.run('stopped', endIso);
        }
        if (decrementDay !== null) {
          stmts.decVisits.run(decrementDay);
        }
      });
    } catch (err) {
      if (isSqliteFull(err)) {
        try {
          stmts.finishFail.run(state, reason, endIso, jobId);
        } catch {
          // ignore
        }
        return;
      }
      logger.error('swl: finish error:', err?.code ?? err?.name ?? 'unknown');
    }
  }

  async function tick() {
    if (closed || !started || !fetchEnabled || !tablesReady || activeJobPromise) return;

    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();

    if (isRefusalActive(nowMs)) {
      try {
        stmts.failAllQueued.run('stopped', nowIso);
      } catch (err) {
        if (!isSqliteFull(err)) throw err;
      }
      return;
    }

    const queued = stmts.nextQueued.get();
    if (!queued) return;

    // Respect the 30 s gap from the end of the last actual visit (persisted in switch_fetches).
    const lastEnd = stmts.lastVisitEnd.get();
    if (lastEnd && lastEnd.ended_at) {
      const lastEndMs = Date.parse(String(lastEnd.ended_at));
      if (Number.isFinite(lastEndMs)) {
        const remaining = lastEndMs + visitGapMs - nowMs;
        if (remaining > 0) {
          schedule(remaining);
          return;
        }
      }
    }

    const startDay = utcDayString(nowMs);
    let claimed = false;
    try {
      claimed = runTx(() => {
        const changed = stmts.markRunning.run(nowIso, queued.id);
        if (changed.changes === 0) return false;
        stmts.incVisits.run(startDay);
        return true;
      });
    } catch (err) {
      if (isSqliteFull(err)) {
        markJobFailedSafe(queued.id, 'failed', 'storage_full', nowIso);
        schedule(visitGapMs);
        return;
      }
      throw err;
    }
    if (!claimed) {
      schedule(visitGapMs);
      return;
    }

    const controller = new AbortController();
    activeAbort = controller;

    const jobPromise = (async () => {
      let rawAnswer;
      try {
        rawAnswer = await callRunner(
          { board: String(queued.board), vidPid: String(queued.vid_pid) },
          { signal: controller.signal },
        );
      } catch {
        // Runner client never throws in normal paths; assume request may have been sent.
        const fallback = { ok: false, reason: 'no_answer' };
        Object.defineProperty(fallback, LOCAL_RESULT, { value: true });
        rawAnswer = fallback;
      }

      // On shutdown, leave the row in `running` so the next startup recovers it once.
      if (closed) return;

      const endMs = now();
      const endIso = new Date(endMs).toISOString();
      const checked = validateRunnerAnswer(rawAnswer, {
        board: String(queued.board),
        vidPid: String(queued.vid_pid),
        endIso,
        allowedFromHosts: fromHostSet,
      });

      if (checked.outcome === 'invalid') {
        markJobFailedSafe(queued.id, 'failed', 'invalid', endIso);
        return;
      }

      if (checked.outcome === 'fail') {
        if (checked.reason === 'maker_has_none') {
          markJobFailedSafe(queued.id, 'maker_has_none', '', endIso);
          return;
        }
        const decrementDay =
          checked.reason === 'busy' || checked.reason === 'unreachable' ? startDay : null;
        markJobFailedSafe(queued.id, 'failed', checked.reason, endIso, decrementDay);
        return;
      }

      // Validated list from runner: compare against newest served ok list (if any).
      const rowsJson = JSON.stringify(checked.rows);
      try {
        const saved = runTx(() => {
          const prev = stmts.newestOk.get(queued.key);
          if (prev && checked.rows.length * 2 < Number(prev.row_count)) {
            if (store.isAtSizeCap()) return false;
            stmts.finishKeptOld.run(
              endIso,
              checked.kind,
              checked.from,
              checked.rows.length,
              rowsJson,
              queued.id,
            );
            return true;
          }
          if (prev && rowsJson === String(prev.resolved_rows_json)) {
            const sourceId = prev.same_as !== null ? Number(prev.same_as) : Number(prev.id);
            stmts.finishOk.run(
              endIso,
              checked.kind,
              checked.from,
              checked.rows.length,
              null,
              sourceId,
              queued.id,
            );
            return true;
          }
          if (store.isAtSizeCap()) return false;
          stmts.finishOk.run(
            endIso,
            checked.kind,
            checked.from,
            checked.rows.length,
            rowsJson,
            null,
            queued.id,
          );
          return true;
        });
        if (!saved) {
          markJobFailedSafe(queued.id, 'failed', 'storage_full', endIso);
        }
      } catch (err) {
        if (isSqliteFull(err)) {
          markJobFailedSafe(queued.id, 'failed', 'storage_full', endIso);
          return;
        }
        logger.error('swl: save error:', err?.code ?? err?.name ?? 'unknown');
        markJobFailedSafe(queued.id, 'failed', 'failed', endIso);
      }
    })();

    let jobThrew = false;
    activeJobPromise = jobPromise;
    try {
      await jobPromise;
    } catch (err) {
      jobThrew = true;
      throw err;
    } finally {
      if (activeJobPromise === jobPromise) activeJobPromise = null;
      if (activeAbort === controller) activeAbort = null;
      if (!closed && !jobThrew) schedule(0);
    }
  }

  function recordWanted(key, reason, nowIso) {
    if (store.isAtSizeCap() || !ensureTables()) return;
    try {
      runTx(() => {
        const updated = stmts.bumpWanted.run(nowIso, key);
        if (updated.changes === 0 && Number(stmts.countWanted.get().n) < maxWantedKeys) {
          stmts.insertWanted.run(key, reason, nowIso, nowIso);
        }
      });
    } catch (err) {
      if (isSqliteFull(err)) return;
      logger.error('swl: wanted error:', err?.code ?? err?.name ?? 'unknown');
    }
  }

  function tryQueueGetRefresh(parsed, nowMs) {
    if (closed || !fetchEnabled || !tablesReady) return;
    if (store.isAtSizeCap()) return;

    try {
      if (stmts.activeForKey.get(parsed.key)) return;
      if (keyWaitStatus(parsed.key, nowMs)) return;
      if (isRefusalActive(nowMs)) return;
      if (isGetRefreshCoolingDown(parsed.key, nowMs)) return;

      const nowIso = new Date(nowMs).toISOString();
      const today = utcDayString(nowMs);
      const enqueued = runTx(() => {
        if (stmts.activeForKey.get(parsed.key)) return false;
        if (isGetRefreshCoolingDown(parsed.key, nowMs)) return false;
        const visitsToday = visitsCountForDay(today);
        const queuedCount = Number(stmts.countQueued.get().n);
        if (visitsToday + queuedCount >= maxVisitsPerDay || queuedCount >= maxQueued) {
          return false;
        }
        stmts.insertJob.run(parsed.key, parsed.board, parsed.vidPid, 'get', nowIso);
        return true;
      });
      if (enqueued) schedule(0);
    } catch {
      // Never let a background refresh failure alter a 200 GET answer.
    }
  }

  // Run recovery if OBL tables already exist in this database.
  recoverOnStartup();

  return {
    /**
     * Handle `GET /api/switch-lists/<rawKey>`.
     */
    getByKey(rawKey) {
      const parsed = parseListKey(rawKey);
      if (!parsed) {
        return { status: 404, body: { error: 'no_list', last: null } };
      }
      const idCheck = validateIdentity(parsed.board, parsed.vidPid);
      if (!idCheck.ok) {
        return { status: 404, body: { error: 'no_list', last: null } };
      }
      if (!tablesReady) {
        return { status: 404, body: { error: 'no_list', last: null } };
      }

      const served = stmts.newestOk.get(parsed.key);
      if (served && served.resolved_rows_json) {
        const response = {
          status: 200,
          body: buildListResponse(served),
          cacheControl: 'public, max-age=3600',
        };
        try {
          const nowMs = now();
          const endedMs = Date.parse(String(served.ended_at ?? ''));
          if (Number.isFinite(endedMs) && nowMs - endedMs >= listTtlMs) {
            tryQueueGetRefresh(parsed, nowMs);
          }
        } catch {
          // Never let a background refresh error alter a 200 GET answer.
        }
        return response;
      }

      const active = stmts.activeForKey.get(parsed.key);
      if (active) {
        return { status: 202, body: { state: active.state } };
      }

      const latest = stmts.newestFinishedForKey.get(parsed.key);
      if (!latest) {
        return { status: 404, body: { error: 'no_list', last: null } };
      }
      const last = latest.state === 'maker_has_none' ? 'maker_has_none' : 'failed';
      return { status: 404, body: { error: 'no_list', last } };
    },

    /**
     * Handle validated JSON body of `POST /api/switch-lists` (after origin, addr, limiter, content-type, body read).
     */
    postRequest(parsedJson) {
      const req = validateRequestBody(parsedJson);
      if (!req.ok) {
        return { status: 400, body: { error: 'bad_request' } };
      }

      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();

      const idCheck = validateIdentity(req.board, req.vidPid);
      if (!idCheck.ok) {
        recordWanted(req.key, idCheck.reason, nowIso);
        return { status: 422, body: { error: 'unsupported_board' } };
      }

      if (!fetchEnabled) {
        return { status: 503, body: { error: 'off' } };
      }

      if (tablesReady) {
        // 1. Stored and younger than 30 days -> 200 the list.
        const served = stmts.newestOk.get(req.key);
        if (served && served.resolved_rows_json) {
          const endedMs = Date.parse(String(served.ended_at ?? ''));
          if (Number.isFinite(endedMs) && nowMs - endedMs < listTtlMs) {
            return { status: 200, body: buildListResponse(served) };
          }
        }

        // 2. Job already queued or running for the key -> 202.
        const active = stmts.activeForKey.get(req.key);
        if (active) {
          return { status: 202, body: { state: active.state } };
        }

        // 3. Key in its waiting time -> 429 { error: 'limited', last } + Retry-After.
        const wait = keyWaitStatus(req.key, nowMs);
        if (wait) {
          return {
            status: 429,
            body: { error: 'limited', last: wait.last },
            retryAfter: wait.retryAfter,
          };
        }

        // 4. Visits stopped by a refusal -> 503 off.
        if (isRefusalActive(nowMs)) {
          return { status: 503, body: { error: 'off' } };
        }

        // 5. 20 visits a day (made/running today + queued) or 10 keys queued -> 429 full.
        const today = utcDayString(nowMs);
        const visitsToday = visitsCountForDay(today);
        const queuedCount = Number(stmts.countQueued.get().n);
        if (visitsToday + queuedCount >= maxVisitsPerDay || queuedCount >= maxQueued) {
          return {
            status: 429,
            body: { error: 'full' },
            retryAfter: visitsToday + queuedCount >= maxVisitsPerDay ? secondsUntilNextUtcDay(nowMs) : undefined,
          };
        }
      }

      // 6. Enqueue a new job (respecting DB size cap).
      if (store.isAtSizeCap() || !ensureTables()) {
        return { status: 503, body: { error: 'storage_full' } };
      }

      let outcome;
      try {
        outcome = runTx(() => {
          const active = stmts.activeForKey.get(req.key);
          if (active) return { status: 202, body: { state: active.state } };

          const today = utcDayString(nowMs);
          const visitsToday = visitsCountForDay(today);
          const queuedCount = Number(stmts.countQueued.get().n);
          if (visitsToday + queuedCount >= maxVisitsPerDay || queuedCount >= maxQueued) {
            return {
              status: 429,
              body: { error: 'full' },
              retryAfter:
                visitsToday + queuedCount >= maxVisitsPerDay
                  ? secondsUntilNextUtcDay(nowMs)
                  : undefined,
            };
          }

          stmts.insertJob.run(req.key, req.board, req.vidPid, 'post', nowIso);
          return { status: 202, body: { state: 'queued' }, enqueued: true };
        });
      } catch (err) {
        if (isSqliteFull(err)) {
          return { status: 503, body: { error: 'storage_full' } };
        }
        throw err;
      }

      if (outcome.enqueued) schedule(0);
      return {
        status: outcome.status,
        body: outcome.body,
        ...(outcome.retryAfter !== undefined ? { retryAfter: outcome.retryAfter } : {}),
      };
    },

    start() {
      started = true;
      if (fetchEnabled && tablesReady && !closed) {
        schedule(0);
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      clearTimer();
      if (activeAbort) {
        activeAbort.abort();
      }
      if (activeJobPromise) {
        await activeJobPromise;
      }
    },
  };
}
