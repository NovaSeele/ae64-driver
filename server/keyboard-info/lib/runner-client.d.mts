export const DEFAULT_RUNNER_SOCKET: string;
export const DEFAULT_MAX_REPLY_BYTES: number;
export const DEFAULT_RUNNER_TIMEOUT_MS: number;
export const LOCAL_RESULT: unique symbol;

export interface TimerProvider {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export type RunnerCall = (
  req: { board: string; vidPid: string },
  opts?: { signal?: AbortSignal },
) => Promise<unknown>;

export function parseRunnerReply(buf: Uint8Array): unknown;
export function createRunnerClient(options?: {
  socketPath?: string;
  maxReplyBytes?: number;
  timeoutMs?: number;
  timers?: TimerProvider;
}): RunnerCall;
