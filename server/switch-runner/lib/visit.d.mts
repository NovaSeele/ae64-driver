import type { RunnerConfig } from '../config.mjs';
import type { JobRequest, JobResult } from './protocol.mjs';

export function loadReaderSource(): string;
export function buildStandinInitScript(
  job: JobRequest,
  standinSource: string,
  tableJson: string | Record<string, string>,
): string;
export function buildReaderEvalScript(rawReaderSource: string): string;
export function runVisit(
  job: JobRequest,
  config: RunnerConfig,
  opts: {
    chromium: unknown;
    executablePath?: string;
    onResult?: (result: JobResult) => void;
    now?: () => number;
  },
): Promise<JobResult>;
