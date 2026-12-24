export interface RunnerConfig {
  readonly startUrl: string;
  readonly spareUrl: string;
  readonly allowedOrigins: readonly string[];
  readonly requestTimeoutMs: number;
  readonly maxRequestBytes: number;
  readonly maxResultBytes: number;
  readonly minMemAvailableMb: number;
  readonly memPollMs: number;
  readonly memWaitMaxMs: number;
  readonly jobTimeoutMs: number;
  readonly graceAfterResultMs: number;
  readonly killWaitMaxMs: number;
  readonly visitTimeoutMs: number;
  readonly spareAfterMs: number;
  readonly spareNoClickMs: number;
  readonly emptyWaitMs: number;
  readonly pollMs: number;
  readonly settleMs: number;
  readonly clickCooldownMs: number;
  readonly clickRetryMs: number;
  readonly clickTimeoutMs: number;
  readonly maxClicksPerButton: number;
  readonly readTimeoutMs: number;
  readonly baselineTimeoutMs: number;
  readonly gotoTimeoutMs: number;
  readonly locale: string;
  readonly viewport: Readonly<{ width: number; height: number }>;
}

export const PRODUCTION_CONFIG: RunnerConfig;
