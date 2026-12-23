#!/usr/bin/env node
// Read-only inspector for the keyboard-info SQLite database (DESIGN §9 V6, §7 S3, CONTRACT §6 C-2/C-3, OBL §2).
// Usage:
//   node list.mjs [--db <path>]
//   node list.mjs [--db <path>] --json <VID:PID>
//   node list.mjs [--db <path>] --switches
//   node list.mjs [--db <path>] --switches --json <board>
//   node list.mjs [--db <path>] --lists
//   node list.mjs [--db <path>] --lists --json <board-vidpid>
//   node list.mjs [--db <path>] --lists-wanted

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { cleanText, sanitizeJsonStrings } from './lib/sanitize.mjs';

const VID_PID_RE = /^([0-9a-fA-F]{1,4}):([0-9a-fA-F]{1,4})$/;
const BOARD_RE = /^[0-9a-fA-F]{8}$/;
const LIST_KEY_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{8}$/;

// CONTRACT §6 C-3 best-verdict precedence (lower index wins).
const VERDICT_RANK = new Map([
  ['platform', 0],
  ['platform-new', 1],
  ['via', 2],
  ['vendor', 3],
  ['none', 4],
  ['receiver', 5],
  ['unknown', 6],
]);

function verdictRank(v) {
  return VERDICT_RANK.has(v) ? VERDICT_RANK.get(v) : VERDICT_RANK.size;
}

function bestVerdict(a, b) {
  return verdictRank(b) < verdictRank(a) ? b : a;
}

function hex4(n) {
  const num = Number(n);
  if (!Number.isInteger(num) || num < 0 || num > 0xffff) return '0000';
  return num.toString(16).toUpperCase().padStart(4, '0');
}

function datePart(iso) {
  return cleanText(String(iso ?? ''), 32).slice(0, 10);
}

export function formatTable(db) {
  const rows = db
    .prepare(
      `SELECT id, vendor_id, product_id, product, maker, verdict, count, first_seen, last_seen
         FROM keyboards
        ORDER BY last_seen DESC, id DESC`,
    )
    .all();

  const modelsStmt = db.prepare(
    `SELECT model
       FROM user_texts
      WHERE keyboard_id = ? AND model <> ''
      ORDER BY id ASC`,
  );

  // Group by VID:PID + maker + product (CONTRACT §6 C-2).
  const groups = new Map();
  for (const row of rows) {
    const vidPid = `${hex4(row.vendor_id)}:${hex4(row.product_id)}`;
    const maker = cleanText(String(row.maker ?? ''), 128);
    const product = cleanText(String(row.product ?? ''), 128);
    const verdict = cleanText(String(row.verdict ?? ''), 32);
    const count = Number(row.count) || 0;
    const firstSeen = cleanText(String(row.first_seen ?? ''), 64);
    const lastSeen = cleanText(String(row.last_seen ?? ''), 64);
    const key = `${vidPid}\0${maker}\0${product}`;

    const rowModels = modelsStmt
      .all(row.id)
      .map((r) => cleanText(String(r.model ?? ''), 80))
      .filter(Boolean);

    let g = groups.get(key);
    if (!g) {
      g = {
        vidPid,
        product,
        maker,
        verdict,
        count: 0,
        variants: 0,
        firstSeen,
        lastSeen,
        models: new Set(),
      };
      groups.set(key, g);
    }

    g.count += count;
    g.variants += 1;
    g.verdict = bestVerdict(g.verdict, verdict);
    if (firstSeen && (!g.firstSeen || firstSeen < g.firstSeen)) g.firstSeen = firstSeen;
    if (lastSeen && (!g.lastSeen || lastSeen > g.lastSeen)) g.lastSeen = lastSeen;
    for (const m of rowModels) g.models.add(m);
  }

  const ordered = [...groups.values()].sort((a, b) =>
    a.lastSeen === b.lastSeen
      ? a.vidPid < b.vidPid
        ? -1
        : a.vidPid > b.vidPid
          ? 1
          : 0
      : a.lastSeen > b.lastSeen
        ? -1
        : 1,
  );

  const headers = ['VID:PID', 'NAME', 'MAKER', 'VERDICT', 'COUNT', 'VARIANTS', 'FIRST', 'LAST', 'MODELS'];
  const grid = [headers];

  for (const g of ordered) {
    grid.push([
      g.vidPid,
      g.product,
      g.maker,
      g.verdict,
      String(g.count),
      g.variants > 1 ? String(g.variants) : '',
      datePart(g.firstSeen),
      datePart(g.lastSeen),
      [...g.models].join(', '),
    ]);
  }

  const widths = headers.map((_, col) =>
    grid.reduce((max, r) => Math.max(max, r[col].length), 0),
  );

  return grid
    .map((r) =>
      r
        .map((cell, col) => (col === r.length - 1 ? cell : cell.padEnd(widths[col])))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

export function formatJsonReport(db, vidPid) {
  const match = VID_PID_RE.exec(String(vidPid ?? '').trim());
  if (!match) {
    return { ok: false, error: 'invalid VID:PID format (expected hex like 1CA6:300D)' };
  }
  const vid = parseInt(match[1], 16);
  const pid = parseInt(match[2], 16);

  // Return every variant for VID:PID, richer first (CONTRACT §6 C-2).
  const rows = db
    .prepare(
      `SELECT id, count, first_seen, last_seen, report_json
         FROM keyboards
        WHERE vendor_id = ? AND product_id = ?
        ORDER BY CASE hid
                   WHEN 'full' THEN 3
                   WHEN 'read' THEN 2
                   WHEN 'empty' THEN 1
                   ELSE 0
                 END DESC,
                 last_seen DESC,
                 id DESC`,
    )
    .all(vid, pid);

  if (rows.length === 0) {
    return { ok: false, error: `no report found for ${hex4(vid)}:${hex4(pid)}` };
  }

  const textsStmt = db.prepare(
    `SELECT model, software
       FROM user_texts
      WHERE keyboard_id = ?
      ORDER BY id ASC`,
  );

  const variants = [];
  for (const row of rows) {
    let parsed;
    try {
      parsed = JSON.parse(String(row.report_json));
    } catch {
      return { ok: false, error: 'stored report JSON is malformed' };
    }

    const userTexts = textsStmt.all(row.id).map((t) => ({
      model: cleanText(String(t.model ?? ''), 80),
      software: cleanText(String(t.software ?? ''), 200),
    }));

    variants.push({
      count: Number(row.count) || 0,
      firstSeen: cleanText(String(row.first_seen ?? ''), 64),
      lastSeen: cleanText(String(row.last_seen ?? ''), 64),
      userTexts,
      report: sanitizeJsonStrings(parsed),
    });
  }

  return { ok: true, output: JSON.stringify(variants, null, 2) };
}

function hasTable(db, name) {
  return Boolean(
    db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function hasSwitchReportsTable(db) {
  return hasTable(db, 'switch_reports');
}

function formatHex8VidPid(raw) {
  const cleaned = cleanText(String(raw ?? ''), 16);
  if (/^[0-9a-fA-F]{8}$/.test(cleaned)) {
    return `${cleaned.slice(0, 4).toUpperCase()}:${cleaned.slice(4, 8).toUpperCase()}`;
  }
  return cleaned;
}

function renderGrid(grid) {
  const widths = grid[0].map((_, col) =>
    grid.reduce((max, r) => Math.max(max, r[col].length), 0),
  );
  return grid
    .map((r) =>
      r
        .map((cell, col) => (col === r.length - 1 ? cell : cell.padEnd(widths[col])))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

export function formatSwitchesTable(db) {
  const headers = ['BOARD', 'KIND', 'ROWS', 'COUNT', 'FIRST', 'LAST', 'FROM'];
  const grid = [headers];

  if (hasSwitchReportsTable(db)) {
    const rows = db
      .prepare(
        `SELECT schema, board, kind, row_count, count, first_seen, last_seen, from_host
           FROM switch_reports
          ORDER BY last_seen DESC, board ASC, hash ASC`,
      )
      .all();

    for (const row of rows) {
      const schema = cleanText(String(row.schema ?? ''), 64);
      const board = cleanText(String(row.board ?? ''), 16);
      const kind = cleanText(String(row.kind ?? ''), 60);
      const rowsCol =
        schema === 'everdriver.switch-shape/1' ? 'shape' : String(Number(row.row_count) || 0);
      const count = String(Number(row.count) || 0);
      const firstSeen = datePart(row.first_seen);
      const lastSeen = datePart(row.last_seen);
      const fromHost = cleanText(String(row.from_host ?? ''), 80);
      grid.push([board, kind, rowsCol, count, firstSeen, lastSeen, fromHost]);
    }
  }

  const widths = headers.map((_, col) =>
    grid.reduce((max, r) => Math.max(max, r[col].length), 0),
  );

  return grid
    .map((r) =>
      r
        .map((cell, col) => (col === r.length - 1 ? cell : cell.padEnd(widths[col])))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

export function formatSwitchesJson(db, boardArg) {
  const trimmed = String(boardArg ?? '').trim();
  if (!BOARD_RE.test(trimmed)) {
    return { ok: false, error: 'invalid board id format (expected 8 hex digits like 0030000d)' };
  }
  const board = trimmed.toLowerCase();

  if (!hasSwitchReportsTable(db)) {
    return { ok: false, error: `no switch report found for ${board}` };
  }

  const rows = db
    .prepare(
      `SELECT count, first_seen, last_seen, report_json
         FROM switch_reports
        WHERE board = ?
        ORDER BY CASE schema
                   WHEN 'everdriver.switch-list/1' THEN 1
                   ELSE 0
                 END DESC,
                 richness DESC,
                 last_seen DESC,
                 hash ASC`,
    )
    .all(board);

  if (rows.length === 0) {
    return { ok: false, error: `no switch report found for ${board}` };
  }

  const entries = [];
  for (const row of rows) {
    let parsed;
    try {
      parsed = JSON.parse(String(row.report_json));
    } catch {
      return { ok: false, error: 'stored switch report JSON is malformed' };
    }

    entries.push({
      count: Number(row.count) || 0,
      firstSeen: cleanText(String(row.first_seen ?? ''), 64),
      lastSeen: cleanText(String(row.last_seen ?? ''), 64),
      report: sanitizeJsonStrings(parsed),
    });
  }

  return { ok: true, output: JSON.stringify(entries, null, 2) };
}

export function formatListsTable(db) {
  const headers = ['BOARD', 'VID:PID', 'STATE', 'ROWS', 'KIND', 'FROM', 'FETCHED', 'NOTE'];
  const grid = [headers];

  if (hasTable(db, 'switch_fetches')) {
    const rows = db
      .prepare(
        `SELECT id, key, board, vid_pid, state, reason, queued_at, ended_at, kind, from_host, row_count
           FROM switch_fetches
          ORDER BY id ASC`,
      )
      .all();

    const byKey = new Map();
    for (const row of rows) {
      const key = String(row.key ?? '');
      let entry = byKey.get(key);
      if (!entry) {
        entry = { key, newest: row, newestOk: null };
        byKey.set(key, entry);
      }
      entry.newest = row;
      if (row.state === 'ok') entry.newestOk = row;
    }

    const ordered = [...byKey.values()].sort((a, b) => {
      const ta = cleanText(String(a.newest.ended_at || a.newest.queued_at || ''), 64);
      const tb = cleanText(String(b.newest.ended_at || b.newest.queued_at || ''), 64);
      if (ta !== tb) return ta > tb ? -1 : 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

    for (const { newest, newestOk } of ordered) {
      if (newestOk) {
        let note = '';
        if (newest.id !== newestOk.id) {
          if (newest.state === 'kept_old') {
            note = `refresh kept old: ${Number(newest.row_count) || 0} of ${Number(newestOk.row_count) || 0} rows`;
          } else if (newest.state === 'failed') {
            note = `refresh failed: ${cleanText(String(newest.reason || 'failed'), 60)}`;
          } else if (newest.state === 'maker_has_none') {
            note = 'refresh: maker_has_none';
          } else if (newest.state === 'queued' || newest.state === 'running') {
            note = `refresh ${newest.state}`;
          }
        }
        grid.push([
          cleanText(String(newestOk.board ?? ''), 16),
          formatHex8VidPid(newestOk.vid_pid),
          'ok',
          String(Number(newestOk.row_count) || 0),
          cleanText(String(newestOk.kind ?? ''), 60),
          cleanText(String(newestOk.from_host ?? ''), 80),
          datePart(newestOk.ended_at),
          note,
        ]);
      } else {
        const state = cleanText(String(newest.state ?? ''), 32);
        const note =
          state === 'failed' && newest.reason ? cleanText(String(newest.reason), 60) : '';
        grid.push([
          cleanText(String(newest.board ?? ''), 16),
          formatHex8VidPid(newest.vid_pid),
          state,
          String(Number(newest.row_count) || 0),
          cleanText(String(newest.kind ?? ''), 60),
          cleanText(String(newest.from_host ?? ''), 80),
          datePart(newest.ended_at || newest.queued_at),
          note,
        ]);
      }
    }
  }

  return renderGrid(grid);
}

export function formatListsWantedTable(db) {
  const headers = ['KEY', 'STATUS', 'REASON', 'COUNT', 'FIRST', 'LAST'];
  const grid = [headers];
  const entries = [];

  if (hasTable(db, 'switch_wanted')) {
    const wanted = db
      .prepare('SELECT key, reason, count, first_seen, last_seen FROM switch_wanted')
      .all();
    for (const r of wanted) {
      entries.push({
        key: cleanText(String(r.key ?? ''), 32),
        status: 'refused',
        reason: cleanText(String(r.reason ?? ''), 60),
        count: Number(r.count) || 0,
        firstSeen: cleanText(String(r.first_seen ?? ''), 64),
        lastSeen: cleanText(String(r.last_seen ?? ''), 64),
      });
    }
  }

  if (hasTable(db, 'switch_fetches')) {
    const fetches = db
      .prepare(
        `SELECT id, key, state, reason, queued_at, ended_at
           FROM switch_fetches
          ORDER BY id ASC`,
      )
      .all();
    const byKey = new Map();
    for (const r of fetches) {
      const key = String(r.key ?? '');
      let rec = byKey.get(key);
      if (!rec) {
        rec = { newest: r, failCount: 0, firstFail: '', lastFail: '' };
        byKey.set(key, rec);
      }
      rec.newest = r;
      if (r.state === 'failed' || r.state === 'kept_old') {
        const ts = cleanText(String(r.ended_at || r.queued_at || ''), 64);
        rec.failCount += 1;
        if (ts && (!rec.firstFail || ts < rec.firstFail)) rec.firstFail = ts;
        if (ts && (!rec.lastFail || ts > rec.lastFail)) rec.lastFail = ts;
      }
    }

    for (const [key, rec] of byKey.entries()) {
      if (rec.newest.state !== 'failed' && rec.newest.state !== 'kept_old') continue;
      entries.push({
        key: cleanText(key, 32),
        status: cleanText(String(rec.newest.state), 32),
        reason: cleanText(String(rec.newest.reason || 'failed'), 60),
        count: rec.failCount,
        firstSeen: rec.firstFail,
        lastSeen: rec.lastFail,
      });
    }
  }

  entries.sort((a, b) => {
    if (a.lastSeen !== b.lastSeen) return a.lastSeen > b.lastSeen ? -1 : 1;
    if (a.count !== b.count) return b.count - a.count;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  for (const e of entries) {
    grid.push([
      e.key,
      e.status,
      e.reason,
      String(e.count),
      datePart(e.firstSeen),
      datePart(e.lastSeen),
    ]);
  }

  return renderGrid(grid);
}

export function formatListsJson(db, keyArg) {
  const trimmed = String(keyArg ?? '').trim();
  if (!LIST_KEY_RE.test(trimmed)) {
    return {
      ok: false,
      error: 'invalid list key format (expected 8 hex-8 hex like 00300009-1ca63009)',
    };
  }
  const key = trimmed.toLowerCase();

  if (!hasTable(db, 'switch_fetches')) {
    return { ok: false, error: `no switch list found for ${key}` };
  }

  const rows = db
    .prepare(
      `SELECT sf.id, sf.key, sf.board, sf.vid_pid, sf.state, sf.reason,
              sf.queued_at, sf.started_at, sf.ended_at, sf.starts,
              sf.kind, sf.from_host, sf.row_count, sf.same_as,
              COALESCE(sf.rows_json, orig.rows_json) AS resolved_rows_json
         FROM switch_fetches sf
         LEFT JOIN switch_fetches orig ON orig.id = sf.same_as
        WHERE sf.key = ?
        ORDER BY sf.id DESC`,
    )
    .all(key);

  if (rows.length === 0) {
    return { ok: false, error: `no switch list found for ${key}` };
  }

  const entries = [];
  for (const row of rows) {
    let parsedRows = null;
    if (row.resolved_rows_json !== null && row.resolved_rows_json !== undefined) {
      try {
        parsedRows = sanitizeJsonStrings(JSON.parse(String(row.resolved_rows_json)));
      } catch {
        return { ok: false, error: 'stored switch list rows JSON is malformed' };
      }
    }
    entries.push({
      id: Number(row.id) || 0,
      key: cleanText(String(row.key ?? ''), 32),
      board: cleanText(String(row.board ?? ''), 16),
      vidPid: cleanText(String(row.vid_pid ?? ''), 16),
      state: cleanText(String(row.state ?? ''), 32),
      reason: cleanText(String(row.reason ?? ''), 60),
      queuedAt: cleanText(String(row.queued_at ?? ''), 64),
      startedAt: row.started_at === null ? null : cleanText(String(row.started_at), 64),
      endedAt: row.ended_at === null ? null : cleanText(String(row.ended_at), 64),
      starts: Number(row.starts) || 0,
      kind: cleanText(String(row.kind ?? ''), 60),
      from: cleanText(String(row.from_host ?? ''), 80),
      rowCount: Number(row.row_count) || 0,
      sameAs: row.same_as === null ? null : Number(row.same_as),
      rows: parsedRows,
    });
  }

  return { ok: true, output: JSON.stringify(entries, null, 2) };
}

export function runList(argv, env = process.env) {
  let dbPath = env.KBI_DB || 'keyboard-info.sqlite';
  let jsonTarget = null;
  let switchesMode = false;
  let listsMode = false;
  let listsWantedMode = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db') {
      if (i + 1 >= argv.length) return { exitCode: 1, stderr: 'missing value for --db\n' };
      dbPath = argv[++i];
    } else if (arg === '--json') {
      if (i + 1 >= argv.length) return { exitCode: 1, stderr: 'missing value for --json\n' };
      jsonTarget = argv[++i];
    } else if (arg === '--switches') {
      switchesMode = true;
    } else if (arg === '--lists') {
      listsMode = true;
    } else if (arg === '--lists-wanted') {
      listsWantedMode = true;
    } else {
      return { exitCode: 1, stderr: `unknown argument: ${cleanText(arg, 64)}\n` };
    }
  }

  const modeCount = Number(switchesMode) + Number(listsMode) + Number(listsWantedMode);
  if (modeCount > 1) {
    return { exitCode: 1, stderr: 'cannot combine --switches, --lists, and --lists-wanted\n' };
  }
  if (listsWantedMode && jsonTarget !== null) {
    return { exitCode: 1, stderr: '--json is not supported with --lists-wanted\n' };
  }

  let db;
  try {
    db = new DatabaseSync(path.resolve(dbPath), { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000');
  } catch (err) {
    try {
      db?.close();
    } catch {
      // ignore
    }
    return { exitCode: 1, stderr: `failed to open database read-only: ${cleanText(String(err?.message ?? ''), 200)}\n` };
  }

  try {
    if (switchesMode) {
      if (jsonTarget !== null) {
        const res = formatSwitchesJson(db, jsonTarget);
        if (!res.ok) return { exitCode: 1, stderr: `${res.error}\n` };
        return { exitCode: 0, stdout: `${res.output}\n` };
      }
      return { exitCode: 0, stdout: `${formatSwitchesTable(db)}\n` };
    }
    if (listsMode) {
      if (jsonTarget !== null) {
        const res = formatListsJson(db, jsonTarget);
        if (!res.ok) return { exitCode: 1, stderr: `${res.error}\n` };
        return { exitCode: 0, stdout: `${res.output}\n` };
      }
      return { exitCode: 0, stdout: `${formatListsTable(db)}\n` };
    }
    if (listsWantedMode) {
      return { exitCode: 0, stdout: `${formatListsWantedTable(db)}\n` };
    }
    if (jsonTarget !== null) {
      const res = formatJsonReport(db, jsonTarget);
      if (!res.ok) return { exitCode: 1, stderr: `${res.error}\n` };
      return { exitCode: 0, stdout: `${res.output}\n` };
    }
    return { exitCode: 0, stdout: `${formatTable(db)}\n` };
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = runList(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
