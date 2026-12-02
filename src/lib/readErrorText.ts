// Maps a failed MKB-W read error by class to a user-facing MKB-W sentence (DESIGN v6.43b §14.18, N-C3FU-1).
import { GenericIdentityChangedError, NoEchoError, TransportTimeoutError } from '../protocol/client';
import { t as tr, vi as viMessages } from '../i18n/vi';
import { en as enMessages } from '../i18n/en';

/**
 * Error raised by MKB-W itself whose message is already an `mkbw.*` sentence (e.g. `mkbw.backup.profileChanged`,
 * `mkbw.storage.backupSaveFailed`). `readErrorText()` passes its message through unchanged.
 */
export class MkbwSentenceError extends Error {
  constructor(sentence: string) {
    super(sentence);
    this.name = 'MkbwSentenceError';
  }
}

const LOST_ERROR_KEYS = ['error.notConnected', 'error.disconnected', 'error.connectionClosed'] as const;

function isLostConnectionError(err: unknown): boolean {
  if (err instanceof GenericIdentityChangedError) return true;
  if (
    typeof DOMException !== 'undefined'
    && err instanceof DOMException
    && (err.name === 'InvalidStateError' || err.name === 'NotFoundError' || err.name === 'NetworkError')
  ) {
    return true;
  }
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return LOST_ERROR_KEYS.some((k) => msg === viMessages[k] || msg === enMessages[k]);
}

/** Map a read error to a single MKB-W sentence suitable for `{error}` in `mkbw.replug.readFailed` and `mkbw.facts.readFailed`. */
export function readErrorText(err: unknown): string {
  if (err instanceof MkbwSentenceError) return err.message;
  if (err instanceof TransportTimeoutError) return tr('mkbw.readWhy.timeout');
  if (err instanceof NoEchoError) return tr('mkbw.readWhy.mismatch');
  if (isLostConnectionError(err)) return tr('mkbw.readWhy.lost');
  return tr('mkbw.readWhy.error');
}
