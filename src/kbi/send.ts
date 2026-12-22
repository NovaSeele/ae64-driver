import { KBI_ENDPOINT_PATH } from './types';
import type { KbiVerdict } from './types';

const DESKTOP_ORIGIN = 'https://everdriver.novaseele.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const VALID_VERDICTS: ReadonlySet<string> = new Set<KbiVerdict>([
  'receiver',
  'platform',
  'platform-new',
  'via',
  'vendor',
  'none',
  'unknown',
]);

export type KbiSendResult =
  | { status: 'sent'; verdict: KbiVerdict; known: boolean }
  | { status: 'failed'; reason: 'limited' | 'full' | 'network' | 'timeout' | 'refused' | 'aborted' };

function endpointUrl(): string {
  return typeof __DESKTOP__ !== 'undefined' && __DESKTOP__
    ? `${DESKTOP_ORIGIN}${KBI_ENDPOINT_PATH}`
    : KBI_ENDPOINT_PATH;
}

function isVerdict(v: unknown): v is KbiVerdict {
  return typeof v === 'string' && VALID_VERDICTS.has(v);
}

export async function sendReport(
  body: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<KbiSendResult> {
  if (opts.signal?.aborted) return { status: 'failed', reason: 'aborted' };

  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;

  const onCallerAbort = (): void => {
    abortedByCaller = true;
    controller.abort();
  };
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const abortPromise = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

  try {
    const res = await Promise.race([
      fetch(endpointUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      }),
      abortPromise,
    ]);

    if (res.status === 429) return { status: 'failed', reason: 'limited' };
    if (res.status === 503) return { status: 'failed', reason: 'full' };
    if (res.status === 408 || res.status === 504) return { status: 'failed', reason: 'timeout' };
    // The service behind nginx is down or broken: nothing is wrong with the report.
    if (res.status >= 500) return { status: 'failed', reason: 'network' };
    if (res.status !== 200) return { status: 'failed', reason: 'refused' };

    const text = await Promise.race([res.text(), abortPromise]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 'failed', reason: 'refused' };
    }
    if (
      typeof parsed !== 'object'
      || parsed === null
      || (parsed as { ok?: unknown }).ok !== true
      || !isVerdict((parsed as { verdict?: unknown }).verdict)
      || typeof (parsed as { known?: unknown }).known !== 'boolean'
    ) {
      return { status: 'failed', reason: 'refused' };
    }
    return {
      status: 'sent',
      verdict: (parsed as { verdict: KbiVerdict }).verdict,
      known: (parsed as { known: boolean }).known,
    };
  } catch {
    if (timedOut) return { status: 'failed', reason: 'timeout' };
    if (abortedByCaller || opts.signal?.aborted) return { status: 'failed', reason: 'aborted' };
    return { status: 'failed', reason: 'network' };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
}
