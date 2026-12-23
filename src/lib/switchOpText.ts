// Pure formatting helpers for generic-board switch change / return / undo UI (SWL-2d).
// Never exposes English developer strings (`detail`, exception messages).
import { t } from '../i18n/vi';
import type { MessageKey } from '../i18n/vi';
import { isRtMode } from '../protocol';
import type { SwitchKind } from '../protocol/types';
import { SWITCH_BOUNDS } from '../protocol/genericWrite';
import type {
  GenericSwitchApplyResult,
  GenericSwitchLeftOut,
  GenericSwitchLeftOutWhy,
  GenericSwitchPlanKey,
  GenericSwitchPlanRefusal,
} from '../stores/genericSwitch';

export interface SwitchOpTextOptions {
  kind: 'change' | 'return' | 'undo' | 'redo';
  switchName?: string;
  boardName?: string;
  switchKind?: SwitchKind | null;
  stopped?: boolean;
  firstWriteForBoard?: boolean;
}

export interface SwitchOpTextResult {
  text: string;
  showRecovery: boolean;
}

export interface LeftOutSummaryLine {
  why: GenericSwitchLeftOutWhy;
  count: number;
  text: string;
  warn: boolean;
}

export interface LoweredSummary {
  act: number;
  other: number;
  maxMm: string;
}

/** Matches NumberField's formatMm(mm, 3) without importing a Vue component. */
export function formatUmMm3(um: number): string {
  const mm = um / 1000;
  return mm.toFixed(Math.abs(mm * 100 - Math.round(mm * 100)) < 0.0005 ? 2 : 3);
}

function formatMm3(mm: number): string {
  return mm.toFixed(Math.abs(mm * 100 - Math.round(mm * 100)) < 0.0005 ? 2 : 3);
}

/** Localised refusal sentence for `#applyWhy` in SwitchPicker and disabled Return button in SwitchCard. */
export function genericPlanRefusalText(
  refusal: GenericSwitchPlanRefusal,
  opts: {
    boardName: string;
    switchKind: SwitchKind | null;
    switchName?: string;
    leftOut?: readonly GenericSwitchLeftOut[];
  },
): string {
  const name = opts.boardName;
  switch (refusal) {
    case 'switchKind':
      return opts.switchKind === 'fixed' ? t('swl.whyFixed', { name }) : t('swl.whyUnknown', { name });
    case 'writesOff':
      return t('swl.whyWritesOff', { name });
    case 'blocked':
      return t('swl.whyBlocked', { name, card: t('mkbw.card.title'), page: t('page.settings') });
    case 'notRecognised':
      return t('swl.whyNotRecognised', { name });
    case 'recordUnreadable':
      return t('swl.whyRecordUnreadable', { name });
    case 'busy':
      return t('swl.whyBusy');
    case 'noKeys': {
      const lo = opts.leftOut ?? [];
      if (lo.length > 0 && lo.every((x) => x.why === 'same')) return t('sw.same');
      if (lo.length > 0 && lo.every((x) => x.why === 'range')) {
        return t('swl.whyRange', {
          switch: opts.switchName ?? '',
          rmin: formatUmMm3(SWITCH_BOUNDS.rangeMin),
          rmax: formatUmMm3(SWITCH_BOUNDS.rangeMax),
          cmin: SWITCH_BOUNDS.coefMin,
          cmax: SWITCH_BOUNDS.coefMax,
        });
      }
      return t('swl.whyNoKeys');
    }
    case 'notGeneric':
      return t('error.notConnected');
  }
}

/** Pure mapping from `applyGenericSwitch` / undo-redo replay result + context to user-facing text. */
export function switchOpText(
  res: GenericSwitchApplyResult,
  opts: SwitchOpTextOptions,
): SwitchOpTextResult {
  if (res.ok) {
    if (opts.kind === 'change') {
      const base = t('swl.op.ok', { n: res.saved.length, switch: opts.switchName ?? '' });
      const text = opts.firstWriteForBoard ? `${base} ${t('swl.op.replugHint')}` : base;
      return { text, showRecovery: false };
    }
    if (opts.kind === 'return') {
      return { text: t('swl.ret.ok', { n: res.saved.length }), showRecovery: false };
    }
    if (res.leftOut && res.leftOut.length > 0) {
      return { text: t('swl.op.undoLeftOut', { n: res.leftOut.length }), showRecovery: false };
    }
    return { text: '', showRecovery: false };
  }

  // A stop found by the last look at the board: every key was saved, so there is no count of keys left to tell.
  const allSaved = res.saved.length > 0 && res.notSaved.length === 0;
  const prefix = res.saved.length === 0
    ? t('swl.op.noneSaved')
    : t('swl.op.partSaved', { a: res.saved.length, b: res.notSaved.length });

  let reason = '';
  let showRecovery = false;
  const boardName = opts.boardName ?? '';

  if (res.refusal !== undefined) {
    switch (res.refusal) {
      case 'changed':
        reason = t('swl.op.changed');
        break;
      case 'profileChanged':
        reason = t('swl.op.profileChanged');
        break;
      case 'notConnected':
        reason = t('swl.op.notConnected');
        break;
      case 'flushFailed':
        reason = t('swl.op.flushFailed');
        break;
      case 'storageFailed':
        reason = t('swl.op.storageFailed');
        break;
      case 'armRefused':
        reason = t('swl.op.armRefused');
        break;
      case 'noKeys':
        reason = (opts.kind === 'undo' || opts.kind === 'redo') && res.leftOut && res.leftOut.length > 0
          ? t('swl.op.undoLeftOut', { n: res.leftOut.length })
          : t('swl.whyNoKeys');
        break;
      default:
        reason = genericPlanRefusalText(res.refusal, {
          boardName,
          switchKind: opts.switchKind ?? null,
          switchName: opts.switchName,
          leftOut: res.leftOut,
        });
        break;
    }
  } else if (opts.stopped) {
    reason = t(allSaved ? 'swl.op.stoppedAfter' : 'swl.op.stopped', { card: t('mkbw.card.title'), page: t('page.settings') });
    showRecovery = true;
  } else if (res.reason && !res.reason.reported && res.reason.text.trim()) {
    // When reason.reported is false, reason.text is already a localised sentence with the key and its reason.
    reason = res.reason.text.trim();
  }

  const parts = allSaved && reason ? [] : [prefix];
  if (reason) parts.push(reason);
  if ((opts.kind === 'undo' || opts.kind === 'redo') && res.refusal !== 'noKeys' && res.leftOut && res.leftOut.length > 0) {
    parts.push(t('swl.op.undoLeftOut', { n: res.leftOut.length }));
  }
  return { text: parts.join(' '), showRecovery };
}

/** Counts lowered actuation vs other travel fields (same rule as AE64 clampLines) and the largest `toMm`. */
export function summarizeLowered(keys: readonly GenericSwitchPlanKey[]): LoweredSummary {
  const act = new Set<number>();
  const other = new Set<number>();
  let maxToMm = 0;
  for (const pk of keys) {
    const v = pk.expected;
    const rt = isRtMode(v.mode);
    for (const c of pk.lowered) {
      if (c.toMm > maxToMm) maxToMm = c.toMm;
      if (c.field === (rt ? 'rtFirstTouch' : 'normalPress')) {
        act.add(pk.id);
      } else if (!rt && c.field === 'normalRelease' && Math.abs(v.normalRelease - v.normalPress) < 0.0005) {
        act.add(pk.id);
      } else {
        other.add(pk.id);
      }
    }
  }
  return { act: act.size, other: other.size, maxMm: maxToMm > 0 ? formatMm3(maxToMm) : '' };
}

const LEFT_OUT_ORDER: readonly GenericSwitchLeftOutWhy[] = [
  'unread',
  'badTriple',
  'mode',
  'idChanged',
  'noFirst',
  'same',
  'range',
];

const LEFT_OUT_KEY: Partial<Record<GenericSwitchLeftOutWhy, MessageKey>> = {
  unread: 'swl.leftOut.unread',
  badTriple: 'swl.leftOut.badTriple',
  mode: 'swl.leftOut.mode',
  idChanged: 'swl.leftOut.idChanged',
  noFirst: 'swl.leftOut.noFirst',
  same: 'swl.leftOut.same',
  range: 'swl.leftOut.range',
};

/** Groups left-out keys by reason in deterministic display order. */
export function summarizeLeftOut(leftOut: readonly GenericSwitchLeftOut[]): LeftOutSummaryLine[] {
  const counts = new Map<GenericSwitchLeftOutWhy, number>();
  for (const item of leftOut) {
    counts.set(item.why, (counts.get(item.why) ?? 0) + 1);
  }
  const lines: LeftOutSummaryLine[] = [];
  for (const why of LEFT_OUT_ORDER) {
    const count = counts.get(why) ?? 0;
    const key = LEFT_OUT_KEY[why];
    if (count > 0 && key) {
      lines.push({
        why,
        count,
        text: t(key, { n: count }),
        warn: why !== 'same' && why !== 'noFirst',
      });
    }
  }
  return lines;
}
