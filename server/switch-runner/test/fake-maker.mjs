// Local fake maker HTTP servers on 127.0.0.1 (accessed as *.localhost) for browser tests.
// Written from scratch; makes zero outside requests.

import * as http from 'node:http';

function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export const SAMPLE_ROWS_RAW = [
  {
    axis_name: 'Jade Magnetic',
    type_name_en: 'Linear',
    type_name: 'Linear',
    axis_color: '#44cc88',
    aixsDetail: [{ axis_id: 14544, axis_range_max: 3400, axis_coefficient: 17664 }],
  },
  {
    axis_name: 'Amber Pro',
    type_name_en: 'Tactile',
    type_name: 'Tactile',
    axis_color: '#ffaa22',
    aixsDetail: [{ axis_id: 12432, axis_range_max: 3310, axis_coefficient: 20500 }],
  },
];

export const OLD_ROWS_RAW = [
  {
    axis_name: 'Old Cached Switch',
    type_name_en: 'Old',
    type_name: 'Old',
    axis_color: '#111111',
    aixsDetail: [{ axis_id: 9999, axis_range_max: 3500, axis_coefficient: 15000 }],
  },
];

// Deterministic integer CPU loop shared between calibration and fake-maker pages.
export const BURN_FN_SOURCE = `function burnCpu(iters) {
  let x = 0x12345678;
  for (let i = 0; i < iters; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) | 0;
  }
  return x;
}`;

/**
 * Build a minimal fake maker HTML page implementing:
 * - head-time stand-in check (before document.body exists)
 * - Vue/Pinia state shape read by src/swl/bookmark.src.js
 * - "Add Device" / "Connect Now" layouts
 * - WebHID flow: requestDevice -> open -> 01 02 00 -> 02 07 00 -> fetch /api/v1/getAxisListV3
 */
function renderMakerHtml(opts) {
  const cfgJson = JSON.stringify(opts);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Fake Maker</title>
<script>
const CFG = ${cfgJson};
const EARLY_CHECK = {
  bodyNull: document.body === null,
  hasHid: Boolean(navigator.hid && typeof navigator.hid.requestDevice === 'function'),
  noGlobalLeak: typeof window.__EVD_STANDIN__ === 'undefined' && typeof window.__STANDIN__ === 'undefined',
  userAgent: navigator.userAgent,
  webdriver: navigator.webdriver,
};
if (CFG.infiniteLoop) {
  while (true) {}
}
</script>
</head>
<body>
<div id="app"></div>
<script>
(function () {
  const appEl = document.getElementById('app');
  const piniaState = {
    device: {
      info: {
        boardId: CFG.initialBoardId ?? null,
        sn: CFG.markerSn ?? '',
      },
    },
    performance: {
      axisList: CFG.initialRows ? JSON.parse(JSON.stringify(CFG.initialRows)) : [],
      isAxisStatus: CFG.isAxisStatus ?? 'v2',
    },
  };
  appEl.__vue_app__ = {
    config: {
      globalProperties: {
        $pinia: { state: { value: piniaState } },
      },
    },
  };

  if (CFG.markerCookie) {
    document.cookie = 'maker_tok=' + CFG.markerCookie + '; path=/';
  }
  if (CFG.markerStorage) {
    try { localStorage.setItem('maker_secret', CFG.markerStorage); } catch {}
  }

  function report(payload) {
    fetch('/_probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  if (CFG.sideUrl) {
    const im = new Image();
    im.src = CFG.sideUrl;
  }
  if (CFG.sideApi) {
    fetch(CFG.apiOrigin + CFG.sideApi).catch(() => {});
  }
  if (CFG.testBlocks) {
    fetch(CFG.evilUrl + '/direct').catch(() => {});
    fetch('/storage/firmware/test.bin').catch(() => {});
    fetch('/redirect-evil').catch(() => {});

    let wsBlocked = false;
    try {
      const ws = new WebSocket(CFG.wsUrl);
      ws.onclose = () => { wsBlocked = true; report({ wsBlocked }); };
      ws.onerror = () => { wsBlocked = true; report({ wsBlocked }); };
    } catch {
      wsBlocked = true;
      report({ wsBlocked });
    }

    if (navigator.serviceWorker) {
      navigator.serviceWorker.register('/sw.js').then(
        async (reg) => {
          const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
          report({ swBlocked: !reg && regs.length === 0 });
        },
        () => report({ swBlocked: true }),
      );
    } else {
      report({ swBlocked: true });
    }
  }

  async function hidExchange(dev, reqBytes, waitMs) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          dev.removeEventListener('inputreport', onReport);
          resolve(null);
        }
      }, waitMs);
      function onReport(ev) {
        const bytes = Array.from(new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength));
        if (bytes[0] === reqBytes[0] && bytes[1] === reqBytes[1]) {
          if (!done) {
            done = true;
            clearTimeout(timer);
            dev.removeEventListener('inputreport', onReport);
            resolve(bytes);
          }
        }
      }
      dev.addEventListener('inputreport', onReport);
      dev.sendReport(0, new Uint8Array(reqBytes));
    });
  }

  ${BURN_FN_SOURCE}

  let run = 0;
  async function connectAndFetch() {
    const mine = ++run;
    report({ connectRun: mine });
    if (CFG.connectMs) {
      await new Promise((r) => setTimeout(r, CFG.connectMs));
      if (mine !== run) return;
    }
    if (CFG.workChunks && CFG.workItersPerChunk) {
      for (let c = 0; c < CFG.workChunks; c++) {
        if (mine !== run) return;
        window.__burnSink = burnCpu(CFG.workItersPerChunk);
        await new Promise((r) => setTimeout(r, 0));
      }
      if (mine !== run) return;
    }
    const beforeDevices = await navigator.hid.getDevices();
    const devices = await navigator.hid.requestDevice({ filters: [] });
    const dev = devices[0];
    await dev.open();

    const r01 = await hidExchange(dev, [0x01, 0x02, 0x00], 500);
    const boardHex = r01
      ? r01.slice(4, 8).map((b) => b.toString(16).padStart(2, '0')).join('')
      : '00000000';
    const serialAllZero = r01 ? r01.slice(17, 29).every((b) => b === 0) : false;

    const r0207 = await hidExchange(dev, [0x02, 0x07, 0x00], 80);

    report({
      early: EARLY_CHECK,
      beforeCount: beforeDevices.length,
      device: {
        vendorId: dev.vendorId,
        productId: dev.productId,
        productName: dev.productName,
        serialAllZero,
      },
      boardHex,
      axisReply: r0207 ? r0207.slice(0, 4 + (r0207[3] || 0)) : null,
    });

    if (CFG.neverFetch) return;

    const vid = dev.vendorId.toString(16).padStart(4, '0');
    const pid = dev.productId.toString(16).padStart(4, '0');
    const apiBoard = CFG.apiBoardOverride ?? boardHex;
    if (!CFG.keepInitialBoard && CFG.piniaBoardBeforeFetch !== false) {
      piniaState.device.info.boardId = CFG.piniaBoardOverride ?? boardHex;
    }

    const headers = {};
    if (CFG.markerHeader) headers['X-Maker-Key'] = CFG.markerHeader;

    const apiUrl = CFG.apiOrigin + '/api/v1/getAxisListV3?board_id=' + encodeURIComponent(apiBoard) + '&vid=' + vid + '&pid=' + pid;
    const fetchAt = Date.now();
    const fetchPromise = fetch(apiUrl, { headers });
    if (CFG.blockDuringFetchMs) {
      // Let the request leave the page first, so that the runner's baseline read meets a blocked thread.
      await new Promise((r) => setTimeout(r, 0));
      const until = performance.now() + CFG.blockDuringFetchMs;
      while (performance.now() < until) {}
      report({ fetchAt, blockEndAt: Date.now() });
    }
    const res = await fetchPromise;
    if (!res.ok) return;

    if (CFG.doubleFetch) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let text = '';
      let data = null;
      while (data === null) {
        const { value, done } = await reader.read();
        if (value) text += dec.decode(value, { stream: !done });
        try {
          data = JSON.parse(text);
        } catch {
          if (done) return;
        }
      }
      // Drain any trailing bytes asynchronously so requestfinished fires for the first request.
      void (async () => {
        try {
          while (!(await reader.read()).done) {}
        } catch {}
      })();
      if (!CFG.keepInitialBoard) {
        piniaState.device.info.boardId = CFG.piniaBoardOverride ?? boardHex;
      }
      piniaState.performance.axisList = data.rows;
      const res2 = await fetch(apiUrl, { headers });
      if (res2.ok) {
        const data2 = await res2.json();
        piniaState.performance.axisList = data2.rows;
      }
      return;
    }

    const data = await res.json();

    if (CFG.reloadAfterFetch) {
      await new Promise((r) => setTimeout(r, 150));
      window.location.reload();
      return;
    }

    if (CFG.piniaDelayMs) {
      await new Promise((r) => setTimeout(r, CFG.piniaDelayMs));
    }
    if (!CFG.keepInitialBoard) {
      piniaState.device.info.boardId = CFG.piniaBoardOverride ?? boardHex;
    }
    if (!CFG.keepOldRows) {
      if (CFG.partialMs) {
        piniaState.performance.axisList = data.rows.slice(0, 1);
        await new Promise((r) => setTimeout(r, CFG.partialMs));
      }
      piniaState.performance.axisList = data.rows;
    }
    if (CFG.blockAfterRowsMs) {
      await new Promise((r) => setTimeout(r, 1_000));
      const until = performance.now() + CFG.blockAfterRowsMs;
      while (performance.now() < until) {}
    }
  }

  if (CFG.layout === 'none') {
    report({ early: EARLY_CHECK });
    return;
  }

  function mountButtons() {
    if (CFG.layout === 'card-then-connect') {
      const addBtn = document.createElement('button');
      addBtn.textContent = 'Add Device';
      addBtn.onclick = () => {
        if (document.getElementById('connect-card')) return;
        const card = document.createElement('div');
        card.id = 'connect-card';
        const connBtn = document.createElement('button');
        connBtn.textContent = 'Connect Now';
        connBtn.onclick = () => void connectAndFetch();
        card.appendChild(connBtn);
        appEl.appendChild(card);
      };
      appEl.appendChild(addBtn);
    } else if (CFG.layout === 'connect-direct') {
      const connBtn = document.createElement('button');
      connBtn.textContent = 'Connect Now';
      connBtn.onclick = () => void connectAndFetch();
      appEl.appendChild(connBtn);
    } else {
      // Default: 'add-only'
      const addBtn = document.createElement('button');
      addBtn.textContent = 'Add Device';
      addBtn.onclick = () => {
        if (CFG.reloadOnClick) {
          report({ clickedBeforeReload: true });
          if (CFG.reloadDelayMs) setTimeout(() => window.location.reload(), CFG.reloadDelayMs);
          else window.location.reload();
          return;
        }
        void connectAndFetch();
      };
      appEl.appendChild(addBtn);
    }
    if (CFG.coverButton) {
      const blocker = document.createElement('div');
      blocker.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.01);';
      document.body.appendChild(blocker);
    }
  }

  if (CFG.buttonDelayMs) {
    setTimeout(mountButtons, CFG.buttonDelayMs);
  } else {
    mountButtons();
  }
})();
</script>
</body>
</html>`;
}

/**
 * Start four local HTTP servers on 127.0.0.1 representing:
 * - start (`http://start.localhost:<port>`)
 * - spare (`http://spare.localhost:<port>`)
 * - api (`http://api.localhost:<port>`)
 * - evil (`http://evil.localhost:<port>`, NOT in allowedOrigins)
 */
export async function startFakeMaker() {
  const state = {
    startPage: { layout: 'card-then-connect' },
    startPages: null,
    sparePage: { layout: 'add-only' },
    apiStatus: 200,
    apiDelayMs: 0,
    slowBodyMs: 0,
    firstApiTailMs: 0,
    apiRows: SAMPLE_ROWS_RAW,
    apiBodyExtra: {},
    apiRedirectTo: null,
    startStatus: 200,
    cookieHeader: null,
    reset() {
      this.startPage = { layout: 'card-then-connect' };
      this.startPages = null;
      this.sparePage = { layout: 'add-only' };
      this.apiStatus = 200;
      this.apiDelayMs = 0;
      this.slowBodyMs = 0;
      this.firstApiTailMs = 0;
      this.apiRows = SAMPLE_ROWS_RAW;
      this.apiBodyExtra = {};
      this.apiRedirectTo = null;
      this.startStatus = 200;
      this.cookieHeader = null;
      stats.reset();
    },
  };

  const stats = {
    evilHits: 0,
    firmwareHits: 0,
    redirectHits: 0,
    wsHits: 0,
    swHits: 0,
    startPageLoads: 0,
    sparePageLoads: 0,
    apiRequests: [],
    statusHits: [],
    startUserAgents: [],
    probes: [],
    reset() {
      this.evilHits = 0;
      this.firmwareHits = 0;
      this.redirectHits = 0;
      this.wsHits = 0;
      this.swHits = 0;
      this.startPageLoads = 0;
      this.sparePageLoads = 0;
      this.apiRequests = [];
      this.statusHits = [];
      this.startUserAgents = [];
      this.probes = [];
    },
  };

  let startPort = 0;
  let sparePort = 0;
  let apiPort = 0;
  let evilPort = 0;

  function makePageServer(which) {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/_probe' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          try {
            stats.probes.push({ which, t: Date.now(), data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch {}
          res.writeHead(204);
          res.end();
        });
        return;
      }
      if (url.pathname.includes('/storage/firmware/')) {
        stats.firmwareHits++;
        res.writeHead(200);
        res.end('firmware-bytes');
        return;
      }
      if (url.pathname === '/redirect-evil') {
        stats.redirectHits++;
        res.writeHead(302, { Location: `http://evil.localhost:${evilPort}/via-redirect` });
        res.end();
        return;
      }
      const st = /^\/status\/(\d+)/.exec(url.pathname);
      if (st) {
        const code = Number(st[1]);
        stats.statusHits.push({ which, pathname: url.pathname, status: code });
        res.writeHead(code);
        res.end('x');
        return;
      }
      if (url.pathname === '/sw.js') {
        stats.swHits++;
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end('self.addEventListener("install", () => {});');
        return;
      }

      if (which === 'start') {
        if (req.headers['user-agent']) stats.startUserAgents.push(req.headers['user-agent']);
        if (state.startStatus !== 200) {
          res.writeHead(state.startStatus, { 'Content-Type': 'text/plain' });
          res.end('refused');
          return;
        }
      }

      let pageCfg;
      if (which === 'start') {
        const idx = stats.startPageLoads++;
        if (Array.isArray(state.startPages) && state.startPages.length > 0) {
          pageCfg = state.startPages[Math.min(idx, state.startPages.length - 1)];
        } else {
          pageCfg = state.startPage;
        }
      } else {
        stats.sparePageLoads++;
        pageCfg = state.sparePage;
      }
      const html = renderMakerHtml({
        ...pageCfg,
        apiOrigin: `http://api.localhost:${apiPort}`,
        evilUrl: `http://evil.localhost:${evilPort}`,
        wsUrl: `ws://${which}.localhost:${which === 'start' ? startPort : sparePort}/ws`,
      });
      const headers = { 'Content-Type': 'text/html; charset=utf-8' };
      if (state.cookieHeader) headers['Set-Cookie'] = state.cookieHeader;
      res.writeHead(200, headers);
      res.end(html);
    });

    server.on('upgrade', (_req, socket) => {
      stats.wsHits++;
      socket.destroy();
    });
    return server;
  }

  const startServer = makePageServer('start');
  const spareServer = makePageServer('spare');

  const apiServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const origin = req.headers.origin || '*';
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Maker-Key',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const st = /^\/status\/(\d+)/.exec(url.pathname);
    if (st) {
      const code = Number(st[1]);
      stats.statusHits.push({ which: 'api', pathname: url.pathname, status: code });
      res.writeHead(code, cors);
      res.end('{}');
      return;
    }
    stats.apiRequests.push({
      pathname: url.pathname,
      boardId: url.searchParams.get('board_id'),
      vid: url.searchParams.get('vid'),
      pid: url.searchParams.get('pid'),
      hasMarkerHeader: Boolean(req.headers['x-maker-key']),
      receivedAt: Date.now(),
    });
    if (state.apiDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.apiDelayMs));
    }
    if (state.apiRedirectTo && url.pathname === '/api/v1/getAxisListV3') {
      res.writeHead(302, {
        ...cors,
        Location: `http://api.localhost:${apiPort}${state.apiRedirectTo}${url.search}`,
      });
      res.end();
      return;
    }
    if (state.apiStatus !== 200) {
      res.writeHead(state.apiStatus, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'refused' }));
      return;
    }
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
    if (state.firstApiTailMs > 0 && stats.apiRequests.length === 1) {
      res.flushHeaders();
      res.write(JSON.stringify({ ...state.apiBodyExtra, rows: state.apiRows }));
      await new Promise((r) => setTimeout(r, state.firstApiTailMs));
      res.end(' ');
      return;
    }
    if (state.slowBodyMs > 0) {
      res.flushHeaders();
      res.write(' ');
      await new Promise((r) => setTimeout(r, state.slowBodyMs));
    }
    res.end(JSON.stringify({ ...state.apiBodyExtra, rows: state.apiRows }));
  });

  const evilServer = http.createServer((_req, res) => {
    stats.evilHits++;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('evil-reached');
  });

  [startPort, sparePort, apiPort, evilPort] = await Promise.all([
    listenOnLoopback(startServer),
    listenOnLoopback(spareServer),
    listenOnLoopback(apiServer),
    listenOnLoopback(evilServer),
  ]);

  const startOrigin = `http://start.localhost:${startPort}`;
  const spareOrigin = `http://spare.localhost:${sparePort}`;
  const apiOrigin = `http://api.localhost:${apiPort}`;

  return {
    state,
    stats,
    urls: {
      startUrl: `${startOrigin}/connect`,
      spareUrl: `${spareOrigin}/`,
      allowedOrigins: [startOrigin, spareOrigin, apiOrigin],
    },
    async close() {
      await Promise.all([
        closeServer(startServer),
        closeServer(spareServer),
        closeServer(apiServer),
        closeServer(evilServer),
      ]);
    },
  };
}
