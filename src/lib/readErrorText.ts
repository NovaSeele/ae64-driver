// Maps a failed MKB-W read error by class to a user-facing MKB-W message descriptor / sentence
// (DESIGN v6.43b §14.18, N-C3FU-1; v6.49 F-G-4 locale-reactive descriptors).
import { GenericIdentityChangedError, NoEchoError, TransportTimeoutError } from '../protocol/client';
import { t as tr, vi as viMessages } from '../i18n/vi';
import type { MessageKey } from '../i18n/vi';
import { en as enMessages } from '../i18n/en';

export type MessageParam = string | number | StoredMessage;

export interface MessageDesc {
  key: MessageKey;
  params?: Record<string, MessageParam>;
}

/** Either a translatable i18n message descriptor or a raw pre-formatted / foreign string fallback. */
export type StoredMessage = MessageDesc | { raw: string };

export function msg(key: MessageKey, params?: Record<string, MessageParam>): MessageDesc {
  return params ? { key, params } : { key };
}

/** Format a `StoredMessage` in the currently active locale (tracks `locale.value` reactively inside Vue computeds). */
export function formatMessage(m: StoredMessage): string {
  if ('raw' in m) return m.raw;
  if (!m.params) return tr(m.key);
  const resolved: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(m.params)) {
    resolved[k] = typeof v === 'object' ? formatMessage(v) : v;
  }
  return tr(m.key, resolved);
}

/**
 * Error raised by MKB-W itself whose message is already an `mkbw.*` sentence (e.g. `mkbw.backup.profileChanged`,
 * `mkbw.storage.backupSaveFailed`). Carries an optional `descriptor` so stored errors re-translate on locale switch.
 */
export class MkbwSentenceError extends Error {
  readonly descriptor?: MessageDesc;
  constructor(sentence: string, descriptor?: MessageDesc) {
    super(sentence);
    this.name = 'MkbwSentenceError';
    this.descriptor = descriptor;
  }
}

/** Build an `MkbwSentenceError` tagged with its translatable `MessageDesc`. */
export function sentenceError(key: MessageKey, params?: Record<string, MessageParam>): MkbwSentenceError {
  const descriptor = msg(key, params);
  return new MkbwSentenceError(formatMessage(descriptor), descriptor);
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
  const text = err.message;
  return LOST_ERROR_KEYS.some((k) => text === viMessages[k] || text === enMessages[k]);
}

/** Map a read error to a translatable `StoredMessage` suitable for `{error}` in read-failed descriptors (F-G-4). */
export function readErrorDesc(err: unknown): StoredMessage {
  if (err instanceof MkbwSentenceError) return err.descriptor ?? { raw: err.message };
  if (err instanceof TransportTimeoutError) return msg('mkbw.readWhy.timeout');
  if (err instanceof NoEchoError) return msg('mkbw.readWhy.mismatch');
  if (isLostConnectionError(err)) return msg('mkbw.readWhy.lost');
  return msg('mkbw.readWhy.error');
}

/** Map a read error to a single MKB-W sentence suitable for `{error}` in `mkbw.replug.readFailed` and `mkbw.facts.readFailed`. */
export function readErrorText(err: unknown): string {
  return formatMessage(readErrorDesc(err));
}
