// Frozen verbatim copy of r148's `parseStoredRecord` validator and helpers from `git show 7ae3197:src/stores/mkbw.ts`.
// Used by compatibility tests to prove every persisted `ae64:mkbw:<key>` record written by this build is accepted by r148.
const ALL_WRITE_KINDS = Object.freeze([
  'lightBase',
  'palette',
  'ledPage',
  'keymap',
  'perf',
  'advanced',
  'profileSelect',
  'profileName',
  'rgbSleep',
] as const);

const WRITE_KIND_SET: ReadonlySet<string> = new Set(ALL_WRITE_KINDS);
const JOURNAL_STATES: ReadonlySet<string> = new Set(['writing', 'stray', 'uncertain', 'differs']);
const JOURNAL_APPLIED: ReadonlySet<string> = new Set(['onCommit', 'atOnce']);
const LOG_RESULTS: ReadonlySet<string> = new Set(['ok', 'mismatch', 'timeout', 'noEcho', 'sideEffect', 'refused', 'unexpected']);

const RECORD_KEYS = [
  'v', 'rulesVersion', 'optIn', 'stop', 'journal', 'baselines', 'timeouts', 'noserialUnchecked', 'noserialOpen',
] as const;
const OPTIN_KEYS = ['at', 'build'] as const;
const STOP_KEYS = ['at', 'build', 'kind', 'reason', 'job', 'frames'] as const;
const STOP_JOB_KEYS = ['kind', 'targets'] as const;
const LOG_KEYS = ['t', 'kind', 'target', 'written', 'readBack', 'result'] as const;
const LOG_OPTIONAL_KEYS = ['settleReads'] as const;
const JOURNAL_KEYS = ['id', 'profile', 'kind', 'applied', 'targets', 'state'] as const;
const JOURNAL_ID_RE = /^[^:\s]+:[1-9]\d*$/;
const TARGET_KEYS = ['target', 'before'] as const;
const TIMEOUT_KEYS = ['build', 'count'] as const;

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkExactKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): string | null {
  const allowedSet = new Set([...required, ...optional]);
  for (const k of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return `missing-field:${k}`;
  }
  for (const k of Object.keys(obj)) {
    if (!allowedSet.has(k)) return `unknown-field:${k}`;
  }
  return null;
}

function isSettleReads(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 3;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function validateTargets(v: unknown): string | null {
  if (!Array.isArray(v)) return 'bad-targets';
  for (const item of v) {
    if (!isPlainObject(item)) return 'bad-target-item';
    const keyErr = checkExactKeys(item, TARGET_KEYS);
    if (keyErr) return `target:${keyErr}`;
    if (typeof item.target !== 'string') return 'bad-target-name';
  }
  return null;
}

function validateWriteLogRecord(v: unknown): string | null {
  if (!isPlainObject(v)) return 'bad-frames';
  const keyErr = checkExactKeys(v, LOG_KEYS, LOG_OPTIONAL_KEYS);
  if (keyErr) return `frames:${keyErr}`;
  if (typeof v.t !== 'number' || !Number.isFinite(v.t)) return 'bad-frames-t';
  if (typeof v.kind !== 'string' || !WRITE_KIND_SET.has(v.kind)) return 'bad-frames-kind';
  if (typeof v.target !== 'string') return 'bad-frames-target';
  if (!isStringArray(v.written)) return 'bad-frames-written';
  if (!isStringArray(v.readBack)) return 'bad-frames-readBack';
  if (typeof v.result !== 'string' || !LOG_RESULTS.has(v.result)) return 'bad-frames-result';
  if (Object.prototype.hasOwnProperty.call(v, 'settleReads') && !isSettleReads(v.settleReads)) {
    return 'bad-frames-settleReads';
  }
  return null;
}

function validateStopRecord(v: unknown): string | null {
  if (!isPlainObject(v)) return 'bad-stop';
  const keyErr = checkExactKeys(v, STOP_KEYS);
  if (keyErr) return `stop:${keyErr}`;
  if (typeof v.at !== 'string' || typeof v.build !== 'string' || v.kind !== 'board' || typeof v.reason !== 'string') {
    return 'bad-stop-fields';
  }
  if (!isPlainObject(v.job)) return 'bad-stop-job';
  const jobErr = checkExactKeys(v.job, STOP_JOB_KEYS);
  if (jobErr) return `stop.job:${jobErr}`;
  if (typeof v.job.kind !== 'string' || !WRITE_KIND_SET.has(v.job.kind)) return 'bad-stop-job-kind';
  const tErr = validateTargets(v.job.targets);
  if (tErr) return `stop.job:${tErr}`;
  const fErr = validateWriteLogRecord(v.frames);
  if (fErr) return `stop.${fErr}`;
  return null;
}

function validateJournalEntry(v: unknown): string | null {
  if (!isPlainObject(v)) return 'bad-journal-entry';
  const keyErr = checkExactKeys(v, JOURNAL_KEYS);
  if (keyErr) return `journal:${keyErr}`;
  if (typeof v.id !== 'string' || !JOURNAL_ID_RE.test(v.id)) return 'bad-journal-id';
  if (v.profile !== null && !isNonNegInt(v.profile)) return 'bad-journal-profile';
  if (typeof v.kind !== 'string' || !WRITE_KIND_SET.has(v.kind)) return 'bad-journal-kind';
  if (typeof v.applied !== 'string' || !JOURNAL_APPLIED.has(v.applied)) return 'bad-journal-applied';
  const tErr = validateTargets(v.targets);
  if (tErr) return `journal:${tErr}`;
  if (typeof v.state !== 'string' || !JOURNAL_STATES.has(v.state)) return 'bad-journal-state';
  return null;
}

export type R148ParseRecordResult =
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; error: { kind: 'newerVersion' | 'corrupt'; why: string; bytes: number; raw: string } };

/** Strict parser verbatim from r148 (`7ae3197:src/stores/mkbw.ts`). Never casts; rejects unknown/missing fields. */
export function parseR148StoredRecord(raw: string): R148ParseRecordResult {
  const bytes = new TextEncoder().encode(raw).length;
  const fail = (kind: 'newerVersion' | 'corrupt', why: string): R148ParseRecordResult => ({
    ok: false,
    error: { kind, why, bytes, raw },
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail('corrupt', 'json-parse');
  }
  if (!isPlainObject(parsed)) return fail('corrupt', 'not-object');
  if (typeof parsed.v !== 'number' || !Number.isInteger(parsed.v)) return fail('corrupt', 'bad-version');
  if (parsed.v > 1) return fail('newerVersion', `newer-version:${parsed.v}`);
  if (parsed.v !== 1) return fail('corrupt', `bad-version:${parsed.v}`);

  const topKeyErr = checkExactKeys(parsed, RECORD_KEYS);
  if (topKeyErr) return fail('corrupt', topKeyErr);

  if (!isNonNegInt(parsed.rulesVersion)) return fail('corrupt', 'bad-rulesVersion');

  let optIn: { at: string; build: string } | null = null;
  if (parsed.optIn !== null) {
    if (!isPlainObject(parsed.optIn)) return fail('corrupt', 'bad-optIn');
    const optErr = checkExactKeys(parsed.optIn, OPTIN_KEYS);
    if (optErr) return fail('corrupt', `optIn:${optErr}`);
    if (typeof parsed.optIn.at !== 'string' || typeof parsed.optIn.build !== 'string') return fail('corrupt', 'bad-optIn-fields');
    optIn = { at: parsed.optIn.at, build: parsed.optIn.build };
  }

  let stop: Record<string, unknown> | null = null;
  if (parsed.stop !== null) {
    const stopErr = validateStopRecord(parsed.stop);
    if (stopErr) return fail('corrupt', stopErr);
    stop = cloneJson(parsed.stop) as Record<string, unknown>;
  }

  if (!Array.isArray(parsed.journal)) return fail('corrupt', 'bad-journal');
  const journal: Record<string, unknown>[] = [];
  for (const item of parsed.journal) {
    const jErr = validateJournalEntry(item);
    if (jErr) return fail('corrupt', jErr);
    journal.push(cloneJson(item as Record<string, unknown>));
  }

  if (!isPlainObject(parsed.baselines)) return fail('corrupt', 'bad-baselines');
  const baselines: Record<number, string> = {};
  for (const [k, v] of Object.entries(parsed.baselines)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || String(idx) !== k || typeof v !== 'string') {
      return fail('corrupt', 'bad-baselines-entry');
    }
    baselines[idx] = v;
  }

  if (!isPlainObject(parsed.timeouts)) return fail('corrupt', 'bad-timeouts');
  const timeouts: Record<string, { build: string; count: number }> = {};
  for (const [k, v] of Object.entries(parsed.timeouts)) {
    if (!WRITE_KIND_SET.has(k) || !isPlainObject(v)) return fail('corrupt', 'bad-timeouts-entry');
    const tErr = checkExactKeys(v, TIMEOUT_KEYS);
    if (tErr) return fail('corrupt', `timeouts:${tErr}`);
    if (typeof v.build !== 'string' || !isNonNegInt(v.count)) return fail('corrupt', 'bad-timeouts-fields');
    timeouts[k] = { build: v.build, count: v.count };
  }

  if (!isPlainObject(parsed.noserialUnchecked)) return fail('corrupt', 'bad-noserialUnchecked');
  const noserialUnchecked: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed.noserialUnchecked)) {
    if (!k || typeof v !== 'number' || !Number.isInteger(v) || v < 1) return fail('corrupt', 'bad-noserialUnchecked-entry');
    noserialUnchecked[k] = v;
  }

  if (!isPlainObject(parsed.noserialOpen)) return fail('corrupt', 'bad-noserialOpen');
  const noserialOpen: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed.noserialOpen)) {
    if (!k || typeof v !== 'number' || !isNonNegInt(v)) return fail('corrupt', 'bad-noserialOpen-entry');
    noserialOpen[k] = v;
  }

  return {
    ok: true,
    record: {
      v: 1,
      rulesVersion: parsed.rulesVersion,
      optIn,
      stop,
      journal,
      baselines,
      timeouts,
      noserialUnchecked,
      noserialOpen,
    },
  };
}
