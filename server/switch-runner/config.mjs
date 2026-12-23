// Production constants for EverDriver switch-runner (PLAN B / Contract OBL §3).

export const PRODUCTION_CONFIG = Object.freeze({
  startUrl: 'https://hub.xsyd.top/',
  spareUrl: 'https://v2-dev.xsyd.top/connect',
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
  jobTimeoutMs: 60_000,
  graceAfterResultMs: 2_000,
  killWaitMaxMs: 3_000,
  visitTimeoutMs: 58_000,
  spareAfterMs: 35_000,
  emptyWaitMs: 5_000,
  pollMs: 250,
  settleMs: 500,
  // The real page took 8.3 s from the click to the list (2026-12-23) and may keep its button meanwhile.
  clickCooldownMs: 10_000,
  clickTimeoutMs: 1_000,
  maxClicksPerButton: 3,
  baselineTimeoutMs: 2_000,
  gotoTimeoutMs: 20_000,
  locale: 'en-US',
  viewport: Object.freeze({ width: 1400, height: 900 }),
});
