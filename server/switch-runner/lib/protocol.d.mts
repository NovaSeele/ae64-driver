export type FailureReason =
  | 'bad_request'
  | 'busy'
  | 'maker_refused'
  | 'maker_has_none'
  | 'wrong_board'
  | 'timeout'
  | 'failed';

export type FailStage =
  | 'temp'
  | 'spawn'
  | 'load'
  | 'launch'
  | 'open'
  | 'page'
  | 'result'
  | 'abort';

export type SwitchRow = [number, number, number, string, string, string];

export interface JobRequest {
  board: string;
  vidPid: string;
}

export type ParseResult =
  | { ok: true; request: JobRequest }
  | { ok: false; reason: 'bad_request' };

export type JobResult =
  | { ok: true; kind: string; from: string; rows: SwitchRow[] }
  | { ok: false; reason: FailureReason };

export type ProgressPage = '-' | 'start' | 'spare';
export type ProgressTriple = [number | null, number | null, number | null];

export interface VisitProgress {
  page: ProgressPage;
  clicks: number;
  start: ProgressTriple;
  spare: ProgressTriple | null;
}

export const MAX_REQUEST_BYTES: number;
export const MAX_RESULT_BYTES: number;
export const FAILURE_REASONS: readonly FailureReason[];
export const JOB_FAILURE_REASONS: Set<string>;
export const FAIL_STAGES: readonly FailStage[];
export const FAIL_STAGE_SET: Set<string>;
export const REFUSED_BOARDS: readonly string[];
export const PROGRESS_PAGES: readonly ProgressPage[];
export const PROGRESS_PAGE_SET: Set<string>;
export const MAX_PROGRESS_MS: number;
export const MAX_PROGRESS_CLICKS: number;

export function parseRequest(text: unknown): ParseResult;
export function cleanResult(value: unknown): JobResult;
export function cleanProgress(value: unknown): VisitProgress | null;
export function formatProgress(progress: VisitProgress | null): string;
