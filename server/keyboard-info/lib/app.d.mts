import type { SwitchListsOptions } from './switch-lists.d.mts';

export function createApp(options?: {
  host?: string;
  port?: number;
  dbPath?: string;
  now?: () => number;
  maxBodyBytes?: number;
  bodyTimeoutMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxConnections?: number;
  maxPerAddrPerDay?: number;
  maxLimitEntries?: number;
  maxDbBytes?: number;
  maxNewPerDay?: number;
  maxNewSwitchesPerDay?: number;
  maxUserTextsPerKeyboard?: number;
  switchLists?: SwitchListsOptions;
  logger?: { error: (...args: unknown[]) => void };
}): {
  server: unknown;
  store: {
    db: unknown;
    isAtSizeCap(): boolean;
    record(report: unknown): { ok: true; verdict: string; known: boolean } | { ok: false; error: string };
    recordSwitch(report: unknown): { ok: true; known: boolean } | { ok: false; error: string };
    dbSizeBytes(): number;
    close(): void;
  };
  limiter: {
    consume(addr: string): { allowed: true } | { allowed: false; retryAfter: number };
    readonly size: number;
  };
  swlLimiter: {
    consume(addr: string): { allowed: true } | { allowed: false; retryAfter: number };
    readonly size: number;
  };
  swl: {
    getByKey(rawKey: string): { status: number; body: Record<string, unknown>; cacheControl?: string };
    postRequest(parsedJson: unknown): { status: number; body: Record<string, unknown>; retryAfter?: number };
    start(): void;
    close(): Promise<void>;
  };
  start(): Promise<{ address: string; port: number }>;
  close(): Promise<void>;
};
export const ENDPOINT_PATH: string;
export const SWITCH_LISTS_PATH: string;
export const ALLOWED_ORIGINS: Set<string>;
