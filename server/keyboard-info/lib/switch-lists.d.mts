import type { RunnerCall, TimerProvider } from './runner-client.d.mts';

export const SWITCH_LISTS_PATH: string;
export const SWITCH_LIST_REQUEST_SCHEMA: string;
export const REFUSED_BOARDS: Set<string>;
export const DEFAULT_ALLOWED_FROM_HOSTS: string[];

export interface SwitchListsOptions {
  fetchEnabled?: boolean;
  runnerSocket?: string;
  runnerClient?: RunnerCall | null;
  timers?: TimerProvider;
  allowedFromHosts?: string[];
  maxPerAddrPerDay?: number;
  maxBodyBytes?: number;
  maxVisitsPerDay?: number;
  maxQueued?: number;
  visitGapMs?: number;
  listTtlMs?: number;
  failWaitMs?: number;
  busyWaitMs?: number;
  maxKeyFailsPerDay?: number;
  noneWaitMs?: number;
  refusalStopMs?: number;
  getRefreshWaitMs?: number;
  maxWantedKeys?: number;
}

export function parseSwlFetchEnv(
  raw: string | undefined,
  logger?: { error: (...args: unknown[]) => void },
): boolean;
export function parseListKey(rawKey: unknown): { key: string; board: string; vidPid: string } | null;
export function validateRequestBody(
  input: unknown,
): { ok: true; key: string; board: string; vidPid: string } | { ok: false };
export function validateIdentity(
  board: unknown,
  vidPid: unknown,
): { ok: true } | { ok: false; reason: string };
export function validateRunnerAnswer(
  answer: unknown,
  opts: { board: string; vidPid: string; endIso: string; allowedFromHosts: Set<string> },
):
  | { outcome: 'ok'; kind: string; from: string; rows: Array<[number, number, number, string, string, string]> }
  | { outcome: 'fail'; reason: string }
  | { outcome: 'invalid' };
export function createSwitchLists(options: SwitchListsOptions & {
  store: { db: unknown; isAtSizeCap(): boolean };
  now?: () => number;
  logger?: { error: (...args: unknown[]) => void };
}): {
  getByKey(rawKey: string): { status: number; body: Record<string, unknown>; cacheControl?: string };
  postRequest(parsedJson: unknown): { status: number; body: Record<string, unknown>; retryAfter?: number };
  start(): void;
  close(): Promise<void>;
};
