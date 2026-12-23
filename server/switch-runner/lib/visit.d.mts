import type { RunnerConfig } from '../config.mjs';
import type { FailStage, JobRequest, JobResult, VisitProgress } from './protocol.mjs';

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
    onProgress?: (progress: VisitProgress) => void;
    onResult?: (result: JobResult, stage: FailStage | null) => void;
    now?: () => number;
  },
): Promise<JobResult>;
