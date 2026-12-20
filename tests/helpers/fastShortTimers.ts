import { vi } from 'vitest';

/**
 * The mocks answer after 0–2 ms, which the Windows timer rounds up to about 15 ms: hundreds of packets per test then take
 * seconds, and a busy PC pushes such a test over its limit. After this call a wait of 0–2 ms ends on the next turn of the
 * event loop instead; the order of the packets stays the same and longer waits are not touched.
 * Call it in a `beforeEach` (or one test) and end it with `vi.unstubAllGlobals()`. Not together with fake timers.
 */
export function fastShortTimers(): void {
  type Fn = (...a: unknown[]) => void;
  const node = globalThis as unknown as { setImmediate: (fn: Fn, ...a: unknown[]) => unknown; clearImmediate: (h: unknown) => void };
  const { setImmediate, clearImmediate } = node;
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const short = new WeakSet<object>();
  vi.stubGlobal('setTimeout', (fn: Fn, ms = 0, ...args: unknown[]) => {
    if (ms > 2) return realSet(fn, ms, ...args);
    const h = setImmediate(fn, ...args) as object;
    short.add(h);
    return h;
  });
  vi.stubGlobal('clearTimeout', (h: unknown) => {
    if (typeof h === 'object' && h !== null && short.has(h)) clearImmediate(h);
    else realClear(h as ReturnType<typeof setTimeout>);
  });
}
