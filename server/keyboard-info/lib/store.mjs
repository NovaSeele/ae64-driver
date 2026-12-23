// SQLite store (node:sqlite, prepared statements only) per DESIGN §9 V3-V4 and CONTRACT §5.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { utcDayString } from './limits.mjs';

const DEFAULT_MAX_DB_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_NEW_PER_DAY = 500;
const DEFAULT_MAX_USER_TEXTS = 50;

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** How much a report says: channels not read < the user confirmed there are none < a channel list. */
export function reportRank(hid) {
  if (hid === 'read' || hid === 'full') return 2;
  return hid === 'empty' ? 1 : 0;
}

// The same order in SQL.
const RANK_SQL = "(CASE hid WHEN 'read' THEN 2 WHEN 'full' THEN 2 WHEN 'empty' THEN 1 ELSE 0 END)";

/**
 * Canonical same-device hash per CONTRACT §5 + §6 C-1:
 * sha256 over canonical { vendorId, productId, deviceVersion, maker, product, interfaces, collections }.
 */
export function canonicalHash(report) {
  const payload = {
    vendorId: report.device.vendorId,
    productId: report.device.productId,
    deviceVersion: report.device.deviceVersion,
    maker: report.device.maker,
    product: report.device.product,
    interfaces: report.interfaces,
    collections: report.collections,
  };
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

/**
 * Canonical content identity for everdriver.switch-list/1 and everdriver.switch-shape/1.
 * Lists hash board + kind + rows without colours and groups so shortened copies count as equal.
 */
export function switchCanonicalHash(report) {
  if (report.schema === 'everdriver.switch-list/1') {
    const stripped = report.rows
      .map((r) => [r[0], r[1], r[2], r[3]])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || cmpStr(a[3], b[3]));
    return createHash('sha256')
      .update(
        JSON.stringify({
          schema: report.schema,
          board: report.board,
          kind: report.kind,
          rows: stripped,
        }),
        'utf8',
      )
      .digest('hex');
  }
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: report.schema,
        board: report.board,
        kind: report.kind,
        names: report.names,
      }),
      'utf8',
    )
    .digest('hex');
}

/**
 * Richness score for choosing the fullest version when two switch submissions share an identity.
 * Groups and colours always outweigh metadata tie-breakers (vidPid, from).
 */
export function switchRichness(report) {
  let detailCount = 0;
  if (report.schema === 'everdriver.switch-list/1') {
    for (let i = 0; i < report.rows.length; i++) {
      const r = report.rows[i];
      if (r[4]) detailCount += 1;
      if (r[5]) detailCount += 1;
    }
  }
  return detailCount * 4 + (report.vidPid !== null ? 2 : 0) + (report.from !== '' ? 1 : 0);
}

export function isSqliteFull(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.errcode === 13) return true;
  return /database or disk is full/i.test(String(err.message ?? ''));
}

export function createStore({
  dbPath,
  maxDbBytes = DEFAULT_MAX_DB_BYTES,
  maxNewPerDay = DEFAULT_MAX_NEW_PER_DAY,
  maxNewSwitchesPerDay = maxNewPerDay,
  maxUserTextsPerKeyboard = DEFAULT_MAX_USER_TEXTS,
  now = () => Date.now(),
} = {}) {
  if (!dbPath) throw new Error('dbPath is required');

  const db = new DatabaseSync(dbPath);
  let pageSize;
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 3000');

    db.exec(`
      CREATE TABLE IF NOT EXISTS keyboards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL UNIQUE,
        vendor_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        device_version TEXT NOT NULL,
        usb_version TEXT,
        maker TEXT NOT NULL,
        product TEXT NOT NULL,
        hid TEXT NOT NULL,
        verdict TEXT NOT NULL,
        source TEXT NOT NULL,
        report_json TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        first_day TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_keyboards_vpvmp ON keyboards (vendor_id, product_id, device_version, maker, product);
      CREATE INDEX IF NOT EXISTS idx_keyboards_vp ON keyboards (vendor_id, product_id);
      CREATE INDEX IF NOT EXISTS idx_keyboards_first_day ON keyboards (first_day);

      CREATE TABLE IF NOT EXISTS user_texts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        keyboard_id INTEGER NOT NULL REFERENCES keyboards(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        software TEXT NOT NULL,
        first_seen TEXT NOT NULL,
        UNIQUE(keyboard_id, model, software)
      );
      CREATE INDEX IF NOT EXISTS idx_user_texts_kbd ON user_texts (keyboard_id);

      CREATE TABLE IF NOT EXISTS switch_reports (
        hash TEXT PRIMARY KEY,
        schema TEXT NOT NULL,
        board TEXT NOT NULL,
        vid_pid TEXT,
        kind TEXT NOT NULL,
        from_host TEXT NOT NULL,
        source TEXT NOT NULL,
        row_count INTEGER NOT NULL,
        richness INTEGER NOT NULL,
        report_json TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        first_day TEXT NOT NULL
      ) WITHOUT ROWID;
    `);

    pageSize = Number(db.prepare('PRAGMA page_size').get().page_size);
    const maxPages = Math.max(1, Math.floor(maxDbBytes / pageSize));
    db.exec(`PRAGMA max_page_count = ${maxPages}`);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }

  const stmts = {
    begin: db.prepare('BEGIN IMMEDIATE'),
    commit: db.prepare('COMMIT'),
    rollback: db.prepare('ROLLBACK'),
    pageCount: db.prepare('PRAGMA page_count'),
    findByHash: db.prepare(`SELECT id, ${RANK_SQL} AS rank FROM keyboards WHERE hash = ?`),
    findOtherRank: db.prepare(
      `SELECT id, ${RANK_SQL} AS rank FROM keyboards
        WHERE vendor_id = ? AND product_id = ? AND device_version = ? AND maker = ? AND product = ? AND ${RANK_SQL} <> ?
        ORDER BY rank DESC, last_seen DESC, id ASC LIMIT 1`,
    ),
    countNewToday: db.prepare('SELECT COUNT(*) AS n FROM keyboards WHERE first_day = ?'),
    bumpCount: db.prepare('UPDATE keyboards SET count = count + 1, last_seen = ? WHERE id = ?'),
    replaceRow: db.prepare(`
      UPDATE keyboards
         SET hash = ?,
             usb_version = ?,
             maker = ?,
             product = ?,
             hid = ?,
             verdict = ?,
             source = ?,
             report_json = ?,
             count = count + 1,
             last_seen = ?
       WHERE id = ?
    `),
    insertKeyboard: db.prepare(`
      INSERT INTO keyboards (
        hash, vendor_id, product_id, device_version, usb_version,
        maker, product, hid, verdict, source, report_json,
        count, first_seen, last_seen, first_day
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `),
    hasUserText: db.prepare(
      'SELECT 1 AS hit FROM user_texts WHERE keyboard_id = ? AND model = ? AND software = ?',
    ),
    countUserTexts: db.prepare('SELECT COUNT(*) AS n FROM user_texts WHERE keyboard_id = ?'),
    insertUserText: db.prepare(
      'INSERT INTO user_texts (keyboard_id, model, software, first_seen) VALUES (?, ?, ?, ?)',
    ),
    findSwitchByHash: db.prepare('SELECT richness FROM switch_reports WHERE hash = ?'),
    countNewSwitchesToday: db.prepare('SELECT COUNT(*) AS n FROM switch_reports WHERE first_day = ?'),
    bumpSwitchCount: db.prepare('UPDATE switch_reports SET count = count + 1, last_seen = ? WHERE hash = ?'),
    replaceSwitchRow: db.prepare(`
      UPDATE switch_reports
         SET vid_pid = ?,
             from_host = ?,
             source = ?,
             richness = ?,
             report_json = ?,
             count = count + 1,
             last_seen = ?
       WHERE hash = ?
    `),
    insertSwitch: db.prepare(`
      INSERT INTO switch_reports (
        hash, schema, board, vid_pid, kind, from_host, source,
        row_count, richness, report_json, count, first_seen, last_seen, first_day
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `),
  };

  function isAtSizeCap() {
    const pages = Number(stmts.pageCount.get().page_count);
    return pages * pageSize >= maxDbBytes;
  }

  function recordUserText(keyboardId, user, nowIso) {
    if (!user.model && !user.software) return;
    if (stmts.hasUserText.get(keyboardId, user.model, user.software)) return;
    const current = Number(stmts.countUserTexts.get(keyboardId).n);
    if (current >= maxUserTextsPerKeyboard) return;
    stmts.insertUserText.run(keyboardId, user.model, user.software, nowIso);
  }

  return {
    /**
     * Store or deduplicate a validated report.
     * Returns `{ ok: true, verdict, known }` or `{ ok: false, error: 'storage_full' | 'daily_cap' }`.
     */
    record(report) {
      if (isAtSizeCap()) {
        return { ok: false, error: 'storage_full' };
      }

      const tsMs = now();
      const nowIso = new Date(tsMs).toISOString();
      const today = utcDayString(tsMs);
      const hash = canonicalHash(report);
      const rank = reportRank(report.hid);
      const { vendorId, productId, deviceVersion, usbVersion, maker, product } = report.device;

      let inTx = false;
      try {
        stmts.begin.run();
        inTx = true;

        // 1. The row this report belongs to: the same content, else the best known row of the same
        //    VID+PID+version+maker+product when one of the two says less than the other. Two full lists that differ
        //    stay apart (two boards, or web and desktop views), and so do two equally poor reports.
        const row =
          stmts.findByHash.get(hash) ??
          stmts.findOtherRank.get(vendorId, productId, deviceVersion, maker, product, rank);

        if (row) {
          // 2. A report that says more replaces the row, also when the hash is equal (skipped and empty both have no
          //    collections); any other report only counts.
          if (rank > row.rank) {
            stmts.replaceRow.run(
              hash,
              usbVersion,
              maker,
              product,
              report.hid,
              report.verdict,
              report.source,
              JSON.stringify(report),
              nowIso,
              row.id,
            );
          } else {
            stmts.bumpCount.run(nowIso, row.id);
          }
          recordUserText(row.id, report.user, nowIso);
          stmts.commit.run();
          inTx = false;
          return { ok: true, verdict: report.verdict, known: true };
        }

        // 3. New keyboard -> enforce daily new-keyboard cap (counted from DB so it survives restart).
        const newToday = Number(stmts.countNewToday.get(today).n);
        if (newToday >= maxNewPerDay) {
          stmts.rollback.run();
          inTx = false;
          return { ok: false, error: 'daily_cap' };
        }

        const inserted = stmts.insertKeyboard.run(
          hash,
          vendorId,
          productId,
          deviceVersion,
          usbVersion,
          maker,
          product,
          report.hid,
          report.verdict,
          report.source,
          JSON.stringify(report),
          nowIso,
          nowIso,
          today,
        );
        recordUserText(inserted.lastInsertRowid, report.user, nowIso);
        stmts.commit.run();
        inTx = false;
        return { ok: true, verdict: report.verdict, known: false };
      } catch (err) {
        if (inTx) {
          try {
            stmts.rollback.run();
          } catch {
            // ignore rollback error
          }
        }
        if (isSqliteFull(err)) {
          return { ok: false, error: 'storage_full' };
        }
        throw err;
      }
    },

    /**
     * Store or deduplicate a validated switch-list/1 or switch-shape/1 report.
     * Returns `{ ok: true, known }` or `{ ok: false, error: 'storage_full' | 'daily_cap' }`.
     */
    recordSwitch(report) {
      if (isAtSizeCap()) {
        return { ok: false, error: 'storage_full' };
      }

      const tsMs = now();
      const nowIso = new Date(tsMs).toISOString();
      const today = utcDayString(tsMs);
      const hash = switchCanonicalHash(report);
      const richness = switchRichness(report);
      const rowCount = report.schema === 'everdriver.switch-list/1' ? report.rows.length : 0;

      let inTx = false;
      try {
        stmts.begin.run();
        inTx = true;

        const existing = stmts.findSwitchByHash.get(hash);
        if (existing) {
          if (richness > Number(existing.richness)) {
            stmts.replaceSwitchRow.run(
              report.vidPid,
              report.from,
              report.source,
              richness,
              JSON.stringify(report),
              nowIso,
              hash,
            );
          } else {
            stmts.bumpSwitchCount.run(nowIso, hash);
          }
          stmts.commit.run();
          inTx = false;
          return { ok: true, known: true };
        }

        const newToday = Number(stmts.countNewSwitchesToday.get(today).n);
        if (newToday >= maxNewSwitchesPerDay) {
          stmts.rollback.run();
          inTx = false;
          return { ok: false, error: 'daily_cap' };
        }

        stmts.insertSwitch.run(
          hash,
          report.schema,
          report.board,
          report.vidPid,
          report.kind,
          report.from,
          report.source,
          rowCount,
          richness,
          JSON.stringify(report),
          nowIso,
          nowIso,
          today,
        );
        stmts.commit.run();
        inTx = false;
        return { ok: true, known: false };
      } catch (err) {
        if (inTx) {
          try {
            stmts.rollback.run();
          } catch {
            // ignore rollback error
          }
        }
        if (isSqliteFull(err)) {
          return { ok: false, error: 'storage_full' };
        }
        throw err;
      }
    },

    db,
    isAtSizeCap,

    dbSizeBytes() {
      return Number(stmts.pageCount.get().page_count) * pageSize;
    },

    close() {
      db.close();
    },
  };
}
