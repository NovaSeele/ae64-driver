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
  logger?: { error: (...args: unknown[]) => void };
}): {
  server: unknown;
  store: {
    record(report: unknown): { ok: true; verdict: string; known: boolean } | { ok: false; error: string };
    recordSwitch(report: unknown): { ok: true; known: boolean } | { ok: false; error: string };
    dbSizeBytes(): number;
    close(): void;
  };
  limiter: {
    consume(addr: string): { allowed: true } | { allowed: false; retryAfter: number };
    readonly size: number;
  };
  start(): Promise<{ address: string; port: number }>;
  close(): Promise<void>;
};
export const ENDPOINT_PATH: string;
export const ALLOWED_ORIGINS: Set<string>;
