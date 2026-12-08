// Settle re-read helper for write read-back verification (DESIGN §14.7 v6.48h, F-H4A-1 S1).
// Firmwares such as the AE64 Max apply `05 04` LED pages on an internal tick (~9–15 ms), so an
// immediate read-back can return the previous record. When `verify()` returns false, re-read after
// 20, 40, and 80 ms (140 ms total) before declaring a mismatch. A matching first read performs no
// wait and no extra frame; a throw from `verify()` propagates immediately with no re-read.
import { t as tr } from '../i18n/vi';

/** Waits (ms) before each settle re-read after a non-matching read-back (140 ms total). */
export const SETTLE_WAITS_MS: readonly number[] = Object.freeze([20, 40, 80]);

export interface SettleVerifyOptions {
  /** Returns false if the connection dropped or changed; stops waiting and throws `error.notConnected`. */
  stillCurrent?: () => boolean;
}

export interface SettleVerifyResult {
  ok: boolean;
  /** Number of extra `verify()` calls made after the initial call (0–3). */
  extraReads: number;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function settleVerify(
  verify: () => Promise<boolean>,
  opts?: SettleVerifyOptions,
): Promise<SettleVerifyResult> {
  if (await verify()) return { ok: true, extraReads: 0 };
  const stillCurrent = opts?.stillCurrent;
  for (let i = 0; i < SETTLE_WAITS_MS.length; i++) {
    if (stillCurrent && !stillCurrent()) throw new Error(tr('error.notConnected'));
    await waitMs(SETTLE_WAITS_MS[i]);
    if (stillCurrent && !stillCurrent()) throw new Error(tr('error.notConnected'));
    if (await verify()) return { ok: true, extraReads: i + 1 };
  }
  return { ok: false, extraReads: SETTLE_WAITS_MS.length };
}
