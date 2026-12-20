// Served at https://ae64.novaseele.com/firmware/move.js (never in a Vite or Tauri build).
// Answers the new host's hidden iframe with read-only browser data: ae64.* / ae64:* localStorage,
// the IndexedDB wallpaper state ({ state: 'none' | 'ok' | 'failed' }), and whether an old tab holds
// a keyboard or firmware Web Lock.
(function () {
  'use strict';

  var TARGET = 'https://everdriver.novaseele.com';
  var DB_NAME = 'ae64';
  var STORE_NAME = 'wallpaper';
  var KEY_NAME = 'current';
  var REQ_TYPE = 'ae64-move-request';
  var RES_TYPE = 'ae64-move-data';
  var PROTOCOL_V = 1;
  // Cap IndexedDB waits so a blocked database never consumes the new page's 4 s timeout.
  var IDB_TIMEOUT_MS = 2000;

  function post(payload) {
    window.parent.postMessage(payload, TARGET);
  }

  function postError() {
    try {
      post({ type: RES_TYPE, v: PROTOCOL_V, error: true });
    } catch (_) {
      // parent unavailable
    }
  }

  function readBusy() {
    if (typeof navigator === 'undefined' || !navigator.locks || typeof navigator.locks.query !== 'function') {
      return Promise.resolve(false);
    }
    try {
      return navigator.locks.query().then(function (snap) {
        var held = (snap && snap.held) || [];
        for (var i = 0; i < held.length; i++) {
          var name = held[i] && held[i].name;
          if (typeof name === 'string' && (name === 'ae64-firmware' || name.indexOf('ae64-hid-') === 0)) {
            return true;
          }
        }
        return false;
      });
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function readLocalStorage() {
    var out = [];
    var len = localStorage.length;
    for (var i = 0; i < len; i++) {
      var k = localStorage.key(i);
      if (typeof k !== 'string') continue;
      if (k.indexOf('ae64.') !== 0 && k.indexOf('ae64:') !== 0) continue;
      var v = localStorage.getItem(k);
      if (typeof v === 'string') out.push([k, v]);
    }
    return out;
  }

  function readWallpaper() {
    if (typeof indexedDB === 'undefined') return Promise.resolve({ state: 'none' });
    return new Promise(function (resolve) {
      var aborted = false;
      var settled = false;
      var openDb = null;
      var timer = setTimeout(function () {
        finish({ state: 'failed' });
      }, IDB_TIMEOUT_MS);

      function finish(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (openDb) {
          var dbToClose = openDb;
          openDb = null;
          try { dbToClose.close(); } catch (_) {}
        }
        resolve(result);
      }

      var req;
      try {
        req = indexedDB.open(DB_NAME);
      } catch (_) {
        finish({ state: 'failed' });
        return;
      }

      // Never create the database on the old host if it does not exist yet.
      req.onupgradeneeded = function () {
        aborted = true;
        try {
          if (req.transaction && typeof req.transaction.abort === 'function') {
            req.transaction.abort();
          } else if (req.result && typeof req.result.close === 'function') {
            req.result.close();
          }
        } catch (_) {
          // ignore abort error
        }
      };

      req.onerror = function () {
        finish(aborted ? { state: 'none' } : { state: 'failed' });
      };

      req.onsuccess = function () {
        var db = req.result;
        if (aborted || settled) {
          try { if (db && typeof db.close === 'function') db.close(); } catch (_) {}
          finish({ state: 'none' });
          return;
        }
        openDb = db;
        db.onversionchange = function () { db.close(); };
        if (!db.objectStoreNames || !db.objectStoreNames.contains(STORE_NAME)) {
          finish({ state: 'none' });
          return;
        }
        try {
          var tx = db.transaction(STORE_NAME, 'readonly');
          var getReq = tx.objectStore(STORE_NAME).get(KEY_NAME);
          tx.oncomplete = function () {
            if (getReq.result === undefined || getReq.result === null) {
              finish({ state: 'none' });
            } else {
              finish({ state: 'ok', record: getReq.result });
            }
          };
          tx.onerror = function () { finish({ state: 'failed' }); };
          tx.onabort = function () { finish({ state: 'failed' }); };
          getReq.onerror = function () { finish({ state: 'failed' }); };
        } catch (_) {
          finish({ state: 'failed' });
        }
      };
    });
  }

  window.addEventListener('message', function (e) {
    if (e.origin !== TARGET) return;
    if (!window.parent || window.parent === window || e.source !== window.parent) return;
    var d = e.data;
    if (!d || typeof d !== 'object' || d.type !== REQ_TYPE || d.v !== PROTOCOL_V) return;

    // Ask for the locks first and read localStorage only after that answer so writes made by a
    // closing tab before it frees its lock are included.
    readBusy().then(function (busy) {
      var entries = readLocalStorage();
      return readWallpaper().then(function (wallpaper) {
        try {
          post({
            type: RES_TYPE,
            v: PROTOCOL_V,
            busy: busy,
            entries: entries,
            wallpaper: wallpaper,
          });
        } catch (_) {
          // DataCloneError when cloning the wallpaper record: send everything else with wallpaper failed.
          if (wallpaper.state === 'ok') {
            post({
              type: RES_TYPE,
              v: PROTOCOL_V,
              busy: busy,
              entries: entries,
              wallpaper: { state: 'failed' },
            });
          } else {
            postError();
          }
        }
      });
    }).catch(function () {
      postError();
    });
  });
})();
