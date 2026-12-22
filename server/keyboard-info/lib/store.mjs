// SQLite store (node:sqlite, prepared statements only) per DESIGN §9 V3-V4 and CONTRACT §5.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { utcDayString } from './limits.mjs';

const DEFAULT_MAX_DB_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_NEW_PER_DAY = 500;
const DEFAULT_MAX_USER_TEXTS = 50;

export function reportRank(hid) {
  return hid === 'read' || hid === 'full' ? 1 : 0;
}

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

function isSqliteFull(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.errcode === 13) return true;
  return /database or disk is full/i.test(String(err.message ?? ''));
}

export function createStore({
  dbPath,
  maxDbBytes = DEFAULT_MAX_DB_BYTES,
  maxNewPerDay = DEFAULT_MAX_NEW_PER_DAY,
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
    findByHash: db.prepare('SELECT id FROM keyboards WHERE hash = ?'),
    findRichByKey: db.prepare(
      "SELECT id FROM keyboards WHERE vendor_id = ? AND product_id = ? AND device_version = ? AND maker = ? AND product = ? AND hid IN ('read', 'full') ORDER BY last_seen DESC, id ASC LIMIT 1",
    ),
    findPoorByKey: db.prepare(
      "SELECT id FROM keyboards WHERE vendor_id = ? AND product_id = ? AND device_version = ? AND maker = ? AND product = ? AND hid IN ('skipped', 'empty') ORDER BY last_seen DESC, id ASC LIMIT 1",
    ),
    countNewToday: db.prepare('SELECT COUNT(*) AS n FROM keyboards WHERE first_day = ?'),
    bumpCount: db.prepare('UPDATE keyboards SET count = count + 1, last_seen = ? WHERE id = ?'),
    replacePoor: db.prepare(`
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

        // 1. Exact same keyboard hash -> increment count.
        const exact = stmts.findByHash.get(hash);
        if (exact) {
          stmts.bumpCount.run(nowIso, exact.id);
          recordUserText(exact.id, report.user, nowIso);
          stmts.commit.run();
          inTx = false;
          return { ok: true, verdict: report.verdict, known: true };
        }

        // 2. Poor report (skipped/empty) when a rich report (read/full) already exists for same VID+PID+version+maker+product -> count on it.
        if (rank === 0) {
          const existingRich = stmts.findRichByKey.get(vendorId, productId, deviceVersion, maker, product);
          if (existingRich) {
            stmts.bumpCount.run(nowIso, existingRich.id);
            recordUserText(existingRich.id, report.user, nowIso);
            stmts.commit.run();
            inTx = false;
            return { ok: true, verdict: report.verdict, known: true };
          }
        }

        // 3. Rich report (read/full) replaces a poorer row (skipped/empty) of same VID+PID+version+maker+product, never another rich row.
        if (rank === 1) {
          const existingPoor = stmts.findPoorByKey.get(vendorId, productId, deviceVersion, maker, product);
          if (existingPoor) {
            stmts.replacePoor.run(
              hash,
              usbVersion,
              maker,
              product,
              report.hid,
              report.verdict,
              report.source,
              JSON.stringify(report),
              nowIso,
              existingPoor.id,
            );
            recordUserText(existingPoor.id, report.user, nowIso);
            stmts.commit.run();
            inTx = false;
            return { ok: true, verdict: report.verdict, known: true };
          }
        }

        // 4. New keyboard -> enforce daily new-keyboard cap (counted from DB so it survives restart).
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

    dbSizeBytes() {
      return Number(stmts.pageCount.get().page_count) * pageSize;
    },

    close() {
      db.close();
    },
  };
}
