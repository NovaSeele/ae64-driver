// Helper for waiting on DESIGN v6.49 P1 auto-on writes after connecting a generic mock keyboard.
import { vi } from 'vitest';
import { useDeviceStore } from '../../src/stores/device';
import { MKBW_BACKUP_PREFIX, MKBW_RECORD_PREFIX, useMkbwStore } from '../../src/stores/mkbw';
import type { MkbwBackup, MkbwRecord } from '../../src/stores/mkbw';
import { advanceUntilSettled } from './advanceUntil';
import type { AdvanceUntilOptions } from './advanceUntil';

export interface AutoWritesReady {
  baseline: MkbwBackup;
  backupKey: string | null;
}

function setTimeoutIsFaked(): boolean {
  return vi.isFakeTimers() && typeof (globalThis.setTimeout as { clock?: unknown }).clock !== 'undefined';
}

/**
 * Waits after a generic connect (works under real timers, interval-only fake timers from
 * `fakeProfilePollInterval()`, and full `vi.useFakeTimers()`) until `mkbw.writesActive` is true,
 * returning the active profile's stored baseline and its localStorage key (`null` for `noserial`).
 */
export async function waitForAutoWrites(
  mkbw = useMkbwStore(),
  opts: AdvanceUntilOptions = {},
): Promise<AutoWritesReady> {
  const faked = setTimeoutIsFaked();
  if (faked) {
    await advanceUntilSettled(mkbw.waitForFactsRead(), opts);
    const stepMs = opts.stepMs ?? 100;
    const maxSteps = opts.maxSteps ?? 600;
    for (let i = 0; i < maxSteps && !mkbw.writesActive; i++) {
      await vi.advanceTimersByTimeAsync(stepMs);
      await advanceUntilSettled(mkbw.waitForFactsRead(), opts);
    }
  } else {
    await mkbw.waitForFactsRead();
    await Promise.resolve();
    if (!mkbw.writesActive) {
      await vi.waitFor(async () => {
        await mkbw.waitForFactsRead();
        if (!mkbw.writesActive) {
          throw new Error(`writesActive stayed false (${mkbw.refusalReason()})`);
        }
      }, { timeout: 10_000, interval: 1 });
    }
  }
  if (!mkbw.writesActive) {
    throw new Error(`writesActive stayed false (${mkbw.refusalReason()})`);
  }
  const profile = useDeviceStore().activeProfile;
  const baseline = mkbw.getBaseline(profile);
  if (!baseline) {
    throw new Error(`missing baseline for profile ${profile} after writesActive became true`);
  }
  let backupKey: string | null = null;
  if (!mkbw.activeNoSerial && mkbw.activeKbKey) {
    const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${mkbw.activeKbKey}`);
    const rec = raw ? (JSON.parse(raw) as MkbwRecord) : null;
    const id = rec?.baselines[profile];
    if (id) backupKey = `${MKBW_BACKUP_PREFIX}${id}`;
  }
  return { baseline, backupKey };
}
