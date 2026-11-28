import { vi } from 'vitest';

export interface AdvanceUntilOptions {
  /** Fake milliseconds to advance per step (default 100). */
  stepMs?: number;
  /** Maximum steps before throwing (default 600 = 60 s of fake time). */
  maxSteps?: number;
}

/**
 * Advances Vitest fake timers in fixed increments until `p` settles, then returns its value
 * or rethrows its rejection. Throws a clear error at `stepMs * maxSteps` ms instead of hanging.
 */
export async function advanceUntilSettled<T>(p: Promise<T>, opts: AdvanceUntilOptions = {}): Promise<T> {
  const stepMs = opts.stepMs ?? 100;
  const maxSteps = opts.maxSteps ?? 600;
  let settled = false;
  let ok = false;
  let value!: T;
  let error: unknown;

  p.then(
    (v) => {
      settled = true;
      ok = true;
      value = v;
    },
    (err) => {
      settled = true;
      error = err;
    },
  );

  await Promise.resolve();
  for (let i = 0; i < maxSteps && !settled; i++) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  if (!settled) {
    throw new Error(`promise did not settle after ${stepMs * maxSteps} ms of fake time`);
  }
  if (!ok) throw error;
  return value;
}
