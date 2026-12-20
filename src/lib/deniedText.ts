// Shared E3 / Lock-1 kill-switch refusal text (DESIGN v6.37–v6.40 §14.15: V37-2, V39-R1).
import type { WriteDenyEntry } from '../protocol';
import { t as tr, vi as viMessages } from '../i18n/vi';
import type { MessageKey } from '../i18n/vi';
import { en as enMessages } from '../i18n/en';
import { locale } from '../i18n/locale';
import { zhTexts } from '../i18n/load';
import { msg } from './readErrorText';
import type { MessageDesc } from './readErrorText';

/** Descriptor version of `deniedText` so live UI strings re-translate on locale switches (DESIGN v6.49b). */
export function deniedDesc(entry: WriteDenyEntry): MessageDesc {
  const key = `mkbw.e3.why.${entry.reason}`;
  const viTable = viMessages as unknown as Record<string, string>;
  const enTable = enMessages as unknown as Record<string, string>;
  const zhTable = zhTexts.value;
  if (
    !Object.prototype.hasOwnProperty.call(viTable, key) || !viTable[key]
    || !Object.prototype.hasOwnProperty.call(enTable, key) || !enTable[key]
    || (zhTable !== null && (!Object.prototype.hasOwnProperty.call(zhTable, key) || !zhTable[key]))
  ) {
    return msg('mkbw.e3.deniedNoReason', { since: entry.since });
  }
  return msg('mkbw.e3.denied', { since: entry.since, reason: msg(key as MessageKey) });
}

/** Look up `mkbw.e3.why.<reason>` in the active locale; fall back to `mkbw.e3.deniedNoReason` when absent. */
export function deniedText(entry: WriteDenyEntry): string {
  const key = `mkbw.e3.why.${entry.reason}`;
  const table = locale.value === 'zh'
    ? zhTexts.value
    : locale.value === 'en'
      ? (enMessages as unknown as Record<string, string>)
      : (viMessages as unknown as Record<string, string>);
  if (!table || !Object.prototype.hasOwnProperty.call(table, key) || !table[key]) {
    return tr('mkbw.e3.deniedNoReason', { since: entry.since });
  }
  return tr('mkbw.e3.denied', { since: entry.since, reason: tr(key as MessageKey) });
}
