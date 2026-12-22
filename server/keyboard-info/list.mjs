#!/usr/bin/env node
// Read-only inspector for the keyboard-info SQLite database (DESIGN §9 V6, §7 S3, CONTRACT §6 C-2/C-3).
// Usage:
//   node list.mjs [--db <path>]
//   node list.mjs [--db <path>] --json <VID:PID>
//   node list.mjs [--db <path>] --switches
//   node list.mjs [--db <path>] --switches --json <board>

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { cleanText, sanitizeJsonStrings } from './lib/sanitize.mjs';

const VID_PID_RE = /^([0-9a-fA-F]{1,4}):([0-9a-fA-F]{1,4})$/;
const BOARD_RE = /^[0-9a-fA-F]{8}$/;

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

function hasSwitchReportsTable(db) {
  return Boolean(
    db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'switch_reports'").get(),
  );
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

export function runList(argv, env = process.env) {
  let dbPath = env.KBI_DB || 'keyboard-info.sqlite';
  let jsonTarget = null;
  let switchesMode = false;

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
    } else {
      return { exitCode: 1, stderr: `unknown argument: ${cleanText(arg, 64)}\n` };
    }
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
