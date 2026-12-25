// Pure UI-facing summaries for AE64 full-board backup, restore and profile copy (QOL-2 step 3).
// No Vue, no Pinia stores, no DOM, no transport.
import type { MessageKey } from '../i18n/vi';
import type { BackupErrorCode } from './boardBackup';
import { planBoard } from './boardPlan';
import type { BoardPlan, Difference, PlanResult, ProfilePlan, Refusal, Section, Target } from './boardPlan';
import type { At, RunOutcome, RunWhy } from './boardRun';
import { TRAVEL_FIELDS } from './boardState';
import type { BoardContext, BoardSource, LiveBoard, Travel } from './boardState';
import type { BoardOpsReadResult, BoardOpsRefuseReason, BoardOpsRunResult } from '../stores/boardOps';

export interface TextSpec {
  key: MessageKey;
  params?: Record<string, string | number>;
}

export interface ProfileCounts {
  keymap: number;
  travel: number;
  advanced: number;
  lighting: boolean;
  name: boolean;
  total: number;
}

export type SingleProfileRowResult =
  | { ok: true; plan: BoardPlan; counts: ProfileCounts; hasChanges: boolean }
  | { ok: false; refusals: Refusal[] };

export type SingleSharedRowResult =
  | { ok: true; plan: BoardPlan; changed: boolean }
  | { ok: false; refusals: Refusal[] };

export interface GroupedLeft {
  advancedCount: number;
  advancedKeysText: string;
  otherListText: string;
}

export interface SummaryFormatters {
  keyName: (id: number) => string;
  partName: (section: Section) => string;
  profileName: (index: number) => string;
  modeName: (mode: number) => string;
  whyText: (why: RunWhy) => string;
  macroName?: (id: number) => string;
  maxNames?: number;
}

export interface RunResultPresentation {
  /** Where to show the outcome: close dialog + toast, keep dialog open with an inline notice, or switch to the dialog's result view. */
  display: 'toast' | 'review' | 'needDownload' | 'refusedPlan' | 'resultView';
  tone: 'info' | 'success' | 'warn' | 'error';
  lines: TextSpec[];
  /** True when the dialog's result view should strongly warn and encourage using "Khôi phục lại" after closing. */
  offerKeptCopy?: boolean;
}

export const PRECHECK_ERROR_CODES: ReadonlySet<BackupErrorCode> = new Set<BackupErrorCode>([
  'tooLarge',
  'json',
  'schema',
  'newer',
  'board',
  'boardMismatch',
]);

export const PART_KEYS: Record<Section, MessageKey> = {
  keymap: 'bk.part.keymap',
  advanced: 'bk.part.advanced',
  lighting: 'bk.part.lighting',
  name: 'bk.part.name',
  macros: 'bk.part.macros',
  settings: 'bk.part.settings',
};

/** Capitalizes the first character of a lower-case `bk.part.*` label for progress lines ("Profile 2 / 4 · Keymap"). */
export function capitalizePart(part: string): string {
  if (!part) return part;
  const [first, ...rest] = [...part];
  return first.toLocaleUpperCase() + rest.join('');
}

export const WHY_KEYS: Record<RunWhy, MessageKey> = {
  mismatch: 'bk.why.mismatch',
  noReply: 'bk.why.noReply',
  refused: 'bk.why.refused',
  profileMoved: 'bk.why.profileMoved',
  modeMoved: 'bk.why.modeMoved',
  error: 'bk.why.error',
};

const SECTION_ORDER: readonly Section[] = ['keymap', 'advanced', 'lighting', 'name', 'macros', 'settings'];

function pickTravel(src: Record<number, Travel>): Record<number, Travel> {
  const out: Record<number, Travel> = {};
  for (const [k, rec] of Object.entries(src)) {
    const id = Number(k);
    const t = {} as Record<(typeof TRAVEL_FIELDS)[number], number>;
    for (const f of TRAVEL_FIELDS) {
      t[f] = rec[f];
    }
    out[id] = t as Travel;
  }
  return out;
}

/**
 * Converts a LiveBoard read from the keyboard into a BoardSource for profile copy.
 * Keeps ONLY `TRAVEL_FIELDS` on each key — never switch, range, coefficient or calibration fields.
 */
export function liveSource(board: LiveBoard): BoardSource {
  return {
    boardIdHex: board.boardIdHex,
    settings: {
      systemMode: board.settings.systemMode,
      rgbSleep: board.settings.rgbSleep,
      shakeOptimization: board.settings.shakeOptimization,
    },
    ...(board.macros !== null ? { macros: structuredClone(board.macros) } : {}),
    profiles: board.profiles.map((p) => ({
      index: p.index,
      name: p.name,
      keymap: structuredClone(p.keymap),
      travel: pickTravel(p.travel),
      advanced: structuredClone(p.advanced),
      lighting: structuredClone(p.lighting),
    })),
  };
}

/** Summarizes the planned changes for one profile. */
export function profilePlanCounts(p: ProfilePlan | undefined): ProfileCounts {
  if (!p) {
    return { keymap: 0, travel: 0, advanced: 0, lighting: false, name: false, total: 0 };
  }
  const advIds = new Set<number>();
  for (const op of p.advanced) {
    if (op.type === 'clear') {
      advIds.add(op.id);
    } else {
      for (const id of op.assignment.keys) advIds.add(id);
    }
  }
  const keymap = p.keymap.length;
  const travel = p.travelChanged.length;
  const advanced = advIds.size;
  const lighting = p.lighting.length > 0;
  const name = p.name !== null;
  const total = keymap + travel + advanced + (lighting ? 1 : 0) + (name ? 1 : 0);
  return { keymap, travel, advanced, lighting, name, total };
}

/** Plans one profile row alone so even an unticked row displays its exact change counts. */
export function planProfileRow(
  source: BoardSource,
  now: LiveBoard,
  target: Target,
  ctx: BoardContext,
  kind: 'restore' | 'copy' = 'restore',
): SingleProfileRowResult {
  const res: PlanResult = planBoard(source, now, { kind, targets: [target], macros: false, settings: false }, ctx);
  if (!res.ok) return { ok: false, refusals: res.refusals };
  const p = res.plan.profiles.find((x) => x.index === target.to);
  const counts = profilePlanCounts(p);
  return { ok: true, plan: res.plan, counts, hasChanges: counts.total > 0 || res.plan.mode !== null };
}

/** Plans the shared macros row alone. */
export function planMacrosRow(source: BoardSource, now: LiveBoard, ctx: BoardContext): SingleSharedRowResult {
  const res = planBoard(source, now, { kind: 'restore', targets: [], macros: true, settings: false }, ctx);
  if (!res.ok) return { ok: false, refusals: res.refusals };
  return { ok: true, plan: res.plan, changed: res.plan.macros.length > 0 };
}

/** Plans the shared device-settings row alone. */
export function planSettingsRow(source: BoardSource, now: LiveBoard, ctx: BoardContext): SingleSharedRowResult {
  const res = planBoard(source, now, { kind: 'restore', targets: [], macros: false, settings: true }, ctx);
  if (!res.ok) return { ok: false, refusals: res.refusals };
  const changed = res.plan.settings.rgbSleep !== undefined || res.plan.settings.shakeOptimization !== undefined;
  return { ok: true, plan: res.plan, changed };
}

/** Formats unique key IDs in keyboard order, capped at `max` names + `+n`. */
export function formatKeyList(ids: readonly number[], keyName: (id: number) => string, max = 8): string {
  const unique = [...new Set(ids)].sort((a, b) => a - b);
  if (unique.length === 0) return '';
  const shown = unique.slice(0, max).map(keyName).join(', ');
  return unique.length > max ? `${shown} +${unique.length - max}` : shown;
}

/** Formats unique labels preserving first-seen order, capped at `max` + `+n`. */
export function formatNamedList(items: readonly string[], max = 8): string {
  const unique = [...new Set(items)];
  if (unique.length === 0) return '';
  const shown = unique.slice(0, max).join(', ');
  return unique.length > max ? `${shown} +${unique.length - max}` : shown;
}

/**
 * Splits `plan.left` into advanced keys left alone (`bk.leftAlone`) and everything else left alone (`bk.left.other`),
 * grouped cleanly with at most `maxNames` (default 8) names + `+n` per group.
 */
export function groupLeftDifferences(
  left: readonly Difference[],
  opts: {
    keyName: (id: number) => string;
    partName: (section: Section) => string;
    profileName?: (index: number) => string;
    macroName?: (id: number) => string;
    multiProfile?: boolean;
    maxNames?: number;
  },
): GroupedLeft {
  const max = opts.maxNames ?? 8;
  const advKeyIds = new Set<number>();
  const otherGroups = new Map<string, {
    profile: number | null;
    section: Section;
    keyIds: number[];
    macroIds: number[];
  }>();

  for (const d of left) {
    if (d.section === 'advanced' && d.kind === 'advanced' && d.id !== undefined) {
      advKeyIds.add(d.id);
      continue;
    }
    const gKey = `${d.profile ?? 'shared'}:${d.section}`;
    let g = otherGroups.get(gKey);
    if (!g) {
      g = { profile: d.profile, section: d.section, keyIds: [], macroIds: [] };
      otherGroups.set(gKey, g);
    }
    if (d.id !== undefined) {
      if (d.kind === 'macro') g.macroIds.push(d.id);
      else if (d.kind === 'keymap' || d.kind === 'travel' || d.kind === 'advanced' || d.kind === 'sensor') {
        g.keyIds.push(d.id);
      }
    }
  }

  const ordered = [...otherGroups.values()].sort((a, b) => {
    const pa = a.profile ?? 99;
    const pb = b.profile ?? 99;
    if (pa !== pb) return pa - pb;
    return SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section);
  });

  const parts: string[] = [];
  for (const g of ordered) {
    const base = g.profile !== null && opts.multiProfile && opts.profileName
      ? `${opts.profileName(g.profile)} · ${opts.partName(g.section)}`
      : opts.partName(g.section);
    if (g.keyIds.length > 0) {
      parts.push(`${base} (${formatKeyList(g.keyIds, opts.keyName, max)})`);
    } else if (g.macroIds.length > 0) {
      const uniqueMacros = [...new Set(g.macroIds)].sort((a, b) => a - b);
      const labels = uniqueMacros.map((id) => opts.macroName?.(id) ?? `M${id + 1}`);
      parts.push(`${base} (${formatNamedList(labels, max)})`);
    } else {
      parts.push(base);
    }
  }

  const advSorted = [...advKeyIds].sort((a, b) => a - b);
  return {
    advancedCount: advSorted.length,
    advancedKeysText: formatKeyList(advSorted, opts.keyName, max),
    otherListText: parts.join(' · '),
  };
}

/** Maps a backup file parse error code to its user-facing i18n key. */
export function parseErrorKey(code: BackupErrorCode): MessageKey {
  switch (code) {
    case 'tooLarge': return 'bk.err.tooLarge';
    case 'json':
    case 'schema': return 'bk.err.json';
    case 'newer': return 'bk.err.newer';
    case 'board':
    case 'boardMismatch': return 'bk.err.board';
    case 'content': return 'bk.err.content';
  }
}

/** Maps a pre-flight refusal reason from `boardOps` to its user-facing i18n key. */
export function refuseReasonKey(reason: BoardOpsRefuseReason): MessageKey {
  switch (reason) {
    case 'disconnected': return 'error.disconnected';
    case 'readOnly':
    case 'generic': return 'bk.readOnly';
    case 'calibrating': return 'device.calibrating';
    case 'firmware':
    case 'polling':
    case 'gamepadUsb':
    case 'busy': return 'bk.busy';
  }
}

/** Maps a plan refusal list to the single most helpful i18n descriptor. */
export function refusalMessage(
  refusals: readonly Refusal[],
  opts: Pick<SummaryFormatters, 'partName' | 'profileName'>,
): TextSpec {
  if (refusals.some((r) => r.code === 'macro_space')) {
    return { key: 'bk.refusedSpace' };
  }
  if (refusals.some((r) => r.code === 'macros_unavailable')) {
    return { key: 'bk.refusedMacros' };
  }
  const first = refusals[0];
  const section: Section = first?.section ?? 'settings';
  const profile = first && first.profile !== null ? ` · ${opts.profileName(first.profile)}` : '';
  return {
    key: 'bk.refused',
    params: { part: opts.partName(section), profile },
  };
}

/** Formats finished items from `done` for `bk.done` ("Restored: {list}."). */
export function formatRestoredList(
  done: readonly At[],
  opts: Pick<SummaryFormatters, 'partName' | 'profileName' | 'modeName'>,
  fallbackMode?: number,
): string {
  const items: string[] = [];
  const seenProfiles = new Set<number>();
  let hasMacros = false;
  let hasSettings = false;
  for (const at of done) {
    if (at.profile !== null) {
      if (!seenProfiles.has(at.profile)) {
        seenProfiles.add(at.profile);
        items.push(opts.profileName(at.profile));
      }
    } else if (at.section === 'macros') {
      hasMacros = true;
    } else if (at.section === 'settings') {
      hasSettings = true;
    }
  }
  if (hasMacros) items.push(opts.partName('macros'));
  if (hasSettings) items.push(opts.partName('settings'));
  if (items.length === 0 && fallbackMode !== undefined) {
    items.push(opts.modeName(fallbackMode));
  }
  return items.join(', ');
}

/** Formats finished sections from `outcome.done` for `bk.doneBefore`. */
export function formatDoneBeforeList(
  done: readonly At[],
  opts: Pick<SummaryFormatters, 'partName' | 'profileName'>,
): string {
  const items: string[] = [];
  for (const at of done) {
    if (at.profile !== null) {
      items.push(`${opts.profileName(at.profile)} · ${opts.partName(at.section)}`);
    } else {
      items.push(opts.partName(at.section));
    }
  }
  return formatNamedList(items, 20);
}

function appendOutcomeExtras(
  lines: TextSpec[],
  outcome: RunOutcome,
  fmt: SummaryFormatters,
): void {
  if (outcome.done.length > 0) {
    lines.push({
      key: 'bk.doneBefore',
      params: { list: formatDoneBeforeList(outcome.done, fmt) },
    });
  }
  if (outcome.otherBank) {
    lines.push({ key: 'bk.otherBank' });
  }
  if (outcome.sensorKeys.length > 0) {
    lines.push({
      key: 'bk.sensor',
      params: { keys: formatKeyList(outcome.sensorKeys, fmt.keyName, fmt.maxNames ?? 8) },
    });
  }
}

/** Maps a failed `ops.read()` result (before any dialog opens) to a toast message descriptor. */
export function describeReadFailure(
  result: Exclude<BoardOpsReadResult, { code: 'done' }>,
): { tone: 'warn' | 'error'; line: TextSpec } {
  switch (result.code) {
    case 'refused':
      return { tone: 'warn', line: { key: refuseReasonKey(result.reason) } };
    case 'moved':
      return { tone: 'warn', line: { key: result.which === 'mode' ? 'bk.movedMode' : 'bk.moved' } };
    case 'lost':
      return { tone: 'error', line: { key: 'bk.lostBefore' } };
    case 'notStarted':
      return { tone: 'error', line: { key: 'bk.notStarted' } };
  }
}

/**
 * Maps every row of the STEP3-DESIGN §2 Results table for `ops.run()` into a pure presentation descriptor.
 */
export function describeRunResult(
  result: BoardOpsRunResult,
  opts: {
    kind: 'restore' | 'copy';
    copyFrom?: number;
    copyTo?: number;
    wantHomeMode?: number;
    fmt: SummaryFormatters;
  },
): RunResultPresentation {
  const { fmt } = opts;

  switch (result.code) {
    case 'done': {
      if (!result.wrote) {
        return { display: 'toast', tone: 'info', lines: [{ key: 'bk.nothing' }] };
      }
      if (opts.kind === 'copy' && opts.copyFrom !== undefined && opts.copyTo !== undefined) {
        return {
          display: 'toast',
          tone: 'success',
          lines: [{
            key: 'cp.done',
            params: { from: fmt.profileName(opts.copyFrom), to: fmt.profileName(opts.copyTo) },
          }],
        };
      }
      const lines: TextSpec[] = [{
        key: 'bk.done',
        params: { list: formatRestoredList(result.done, fmt, opts.wantHomeMode) },
      }];
      if (result.homeModeRestored === false && opts.wantHomeMode !== undefined) {
        lines.push({ key: 'bk.homeMode', params: { mode: fmt.modeName(opts.wantHomeMode) } });
        return { display: 'toast', tone: 'warn', lines };
      }
      return { display: 'toast', tone: 'success', lines };
    }

    case 'review':
      return { display: 'review', tone: 'warn', lines: [{ key: 'bk.review' }] };

    case 'needDownload':
      return { display: 'needDownload', tone: 'warn', lines: [{ key: 'bk.needDownload' }] };

    case 'refused': {
      if (result.reason === 'plan') {
        return {
          display: 'refusedPlan',
          tone: 'error',
          lines: [refusalMessage(result.refusals, fmt)],
        };
      }
      return {
        display: 'toast',
        tone: 'warn',
        lines: [{ key: refuseReasonKey(result.reason) }],
      };
    }

    case 'moved':
      return {
        display: 'resultView',
        tone: 'warn',
        lines: [{ key: result.which === 'mode' ? 'bk.movedMode' : 'bk.moved' }],
      };

    case 'stopped': {
      const { outcome, keptRow } = result;
      const at = outcome.at;
      const part = fmt.partName(at?.section ?? 'settings');
      const why = fmt.whyText(outcome.why ?? 'error');
      const back = outcome.back === true;
      const shared = !at || at.profile === null;
      const primary: TextSpec = shared
        ? {
          key: back ? 'bk.failBackShared' : (keptRow ? 'bk.failNotBackShared' : 'bk.failNotBackSharedFile'),
          params: { part, why },
        }
        : {
          key: back ? 'bk.failBack' : (keptRow ? 'bk.failNotBack' : 'bk.failNotBackFile'),
          params: { part, profile: fmt.profileName(at.profile!), why },
        };
      const lines: TextSpec[] = [primary];
      appendOutcomeExtras(lines, outcome, fmt);
      return {
        display: 'resultView',
        tone: back ? 'warn' : 'error',
        lines,
        offerKeptCopy: !back && keptRow,
      };
    }

    case 'lost': {
      const { outcome, keptRow, modeTouched } = result;
      if (outcome && (outcome.wroteData || modeTouched)) {
        const at = outcome.at;
        const profile = at && at.profile !== null
          ? fmt.profileName(at.profile)
          : fmt.partName(at?.section ?? 'settings');
        const lines: TextSpec[] = [{ key: keptRow ? 'bk.failLost' : 'bk.failLostFile', params: { profile } }];
        appendOutcomeExtras(lines, outcome, fmt);
        return { display: 'resultView', tone: 'error', lines };
      }
      if (!outcome && modeTouched) {
        const lines: TextSpec[] = [{
          key: keptRow ? 'bk.failLost' : 'bk.failLostFile',
          params: { profile: fmt.partName('settings') },
        }];
        return { display: 'resultView', tone: 'error', lines };
      }
      return {
        display: 'resultView',
        tone: 'error',
        lines: [{ key: 'bk.lostBefore' }],
      };
    }

    case 'notStarted':
      return {
        display: 'resultView',
        tone: 'error',
        lines: [{ key: 'bk.notStarted' }],
      };
  }
}
