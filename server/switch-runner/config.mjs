// Production constants for EverDriver switch-runner (PLAN B / Contract OBL §3).

export const PRODUCTION_CONFIG = Object.freeze({
  startUrl: 'https://v2-dev.xsyd.top/connect',
  spareUrl: 'https://hub.xsyd.top/',
  allowedOrigins: Object.freeze([
    'https://hub.xsyd.top',
    'https://v2-dev.xsyd.top',
    'https://api.sparklinkplayjoy.com',
  ]),
  requestTimeoutMs: 5_000,
  maxRequestBytes: 4_096,
  maxResultBytes: 256 * 1024,
  minMemAvailableMb: 1_000,
  memPollMs: 5_000,
  memWaitMaxMs: 5 * 60 * 1_000,
  // The server runs the maker's page 3-4x slower than the PC (VPS trial 2026-12-24).
  jobTimeoutMs: 150_000,
  graceAfterResultMs: 2_000,
  killWaitMaxMs: 3_000,
  visitTimeoutMs: 148_000,
  spareAfterMs: 75_000,
  // Switch sooner if no button was ever tried (the first real visit waited 75 s on a page that never showed a button).
  spareNoClickMs: 30_000,
  // A slow page may need long after the answer until its rows appear; maker_has_none is remembered for 24 h.
  emptyWaitMs: 20_000,
  pollMs: 250,
  settleMs: 500,
  // The real page took 8.3 s from click to list on the PC (2026-12-23), x4 for a slow server; button may stay visible.
  clickCooldownMs: 30_000,
  // Retry delay after a click that Playwright reports as failed or timed out (does not start clickCooldownMs).
  clickRetryMs: 2_000,
  clickTimeoutMs: 10_000,
  maxClicksPerButton: 3,
  // Ordinary loop read vs. baseline read taken before letting getAxisListV3 through.
  readTimeoutMs: 5_000,
  baselineTimeoutMs: 15_000,
  gotoTimeoutMs: 30_000,
  locale: 'en-US',
  viewport: Object.freeze({ width: 1400, height: 900 }),
});
