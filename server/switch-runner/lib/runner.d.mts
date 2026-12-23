import type { RunnerConfig } from '../config.mjs';
import type { JobRequest, JobResult } from './protocol.mjs';

export interface ChildProcessLike {
  pid?: number;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  send?(message: unknown): boolean;
}

export interface Runner {
  runJob(request: JobRequest, opts?: { signal?: AbortSignal }): Promise<JobResult>;
  shutdown(): Promise<void>;
  isBusy(): boolean;
}

export function readMemAvailableMb(meminfoPath?: string): number | null;
export function buildChildEnv(
  tempDir: string,
  baseEnv?: Record<string, string | undefined>,
  platform?: string,
): Record<string, string>;
export function createRunner(opts?: {
  config?: RunnerConfig;
  spawnJob?: (opts: { jobPath: string; env: Record<string, string>; cwd: string; detached: boolean }) => ChildProcessLike;
  readMem?: () => number | null;
  killTree?: (pid: number, opts?: { maxWaitMs?: number }) => Promise<void>;
  now?: () => number;
  /**
   * Receives `swr: start board=<board> vidPid=<vidPid>` and
   * `swr: end board=<board> ok rows=<n>[ page=...] ms=<ms>`,
   * `swr: end board=<board> reason=<reason>[ page=...] ms=<ms>`, or
   * `swr: end board=<board> reason=failed at=<stage>[ page=...] ms=<ms>`
   * (`stage` is one of `FAIL_STAGES`; progress fields and `at=<stage>` are never included in the socket answer).
   */
  log?: (line: string) => void;
  jobPath?: string;
  cwd?: string;
}): Runner;
export function createSocketServer(opts: {
  runner: Runner;
  socketPath: string;
  config?: RunnerConfig;
  socketMode?: number;
}): {
  server: unknown;
  start(): Promise<string>;
  close(): Promise<void>;
};
