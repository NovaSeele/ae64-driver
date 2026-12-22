export function normalizeAddr(raw: unknown): string | null;
export function utcDayString(tsMs: number): string;
export function secondsUntilNextUtcDay(tsMs: number): number;
export function createDailyLimiter(options?: {
  maxPerDay?: number;
  maxEntries?: number;
  now?: () => number;
}): {
  consume(normalizedAddr: string): { allowed: true } | { allowed: false; retryAfter: number };
  readonly size: number;
};
