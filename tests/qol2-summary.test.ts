// Pure unit tests for src/lib/boardSummary.ts (QOL-2 step 3).
import { describe, expect, it } from 'vitest';
import { PHYSICAL_KEYS } from '../src/protocol';
import { readBoard } from '../src/lib/boardRun';
import type { RunOutcome } from '../src/lib/boardRun';
import { TRAVEL_FIELDS } from '../src/lib/boardState';
import type { Difference, ProfilePlan, Refusal } from '../src/lib/boardPlan';
import {
  PART_KEYS,
  PRECHECK_ERROR_CODES,
  WHY_KEYS,
  capitalizePart,
  describeReadFailure,
  describeRunResult,
  formatKeyList,
  formatNamedList,
  groupLeftDifferences,
  liveSource,
  parseErrorKey,
  planMacrosRow,
  planProfileRow,
  planSettingsRow,
  profilePlanCounts,
  refusalMessage,
  refuseReasonKey,
} from '../src/lib/boardSummary';
import type { SummaryFormatters } from '../src/lib/boardSummary';
import { t } from '../src/i18n/vi';
import { BoardRunMock } from './helpers/boardRunMock';

const FMT: SummaryFormatters = {
  keyName: (id) => PHYSICAL_KEYS.find((k) => k.id === id)?.name ?? `K${id}`,
  partName: (sec) => t(PART_KEYS[sec]),
  profileName: (i) => `Profile ${i + 1}`,
  modeName: (m) => (m === 1 ? 'macOS' : 'Windows'),
  whyText: (w) => t(WHY_KEYS[w]),
  macroName: (id) => `Macro ${id + 1}`,
  maxNames: 8,
};

async function readMockBoard() {
  const mock = new BoardRunMock({ seed: 'max' });
  const res = await readBoard(mock);
  if (!res.ok) throw new Error('readBoard failed');
  return { mock, board: res.board, ctx: res.ctx };
}

describe('boardSummary: liveSource', () => {
  it('copies ONLY TRAVEL_FIELDS and strips every switch, range, coefficient and calibration field', async () => {
    const { board } = await readMockBoard();
    const firstPerf = board.profiles[0].travel[0];
    expect('axis' in firstPerf).toBe(true);
    expect('calibrate' in firstPerf).toBe(true);
    expect('axisV2Id' in firstPerf).toBe(true);

    const src = liveSource(board);
    expect(src.boardIdHex).toBe(board.boardIdHex);
    expect(src.profiles).toHaveLength(4);
    for (const p of src.profiles) {
      for (const rec of Object.values(p.travel ?? {})) {
        expect(Object.keys(rec).sort()).toEqual([...TRAVEL_FIELDS].sort());
        expect('axis' in rec).toBe(false);
        expect('calibrate' in rec).toBe(false);
        expect('axisV2Id' in rec).toBe(false);
        expect('axisRangeMax' in rec).toBe(false);
        expect('axisCoefficient' in rec).toBe(false);
      }
    }

    // Deep-cloned: mutating source does not affect board.
    src.profiles[0].keymap![0][0] = 0x9999;
    expect(board.profiles[0].keymap[0][0]).not.toBe(0x9999);
  });
});

describe('boardSummary: profilePlanCounts and single-row planning', () => {
  it('counts keymap, travel, unique advanced keys (including pairs), lighting and name', () => {
    const plan: ProfilePlan = {
      index: 0,
      keymap: [
        { layer: 0, id: 1, code: 4, was: 5 },
        { layer: 1, id: 2, code: 6, was: 7 },
      ],
      factory: [],
      advanced: [
        { type: 'clear', id: 10 },
        { type: 'set', assignment: { type: 'DKS', keys: [10], keycodes: [4, 0, 0, 0], travels: [1, 2, 3, 4], dbs: [1.5, 3.0] } },
        { type: 'set', assignment: { type: 'SOCD', keys: [20, 21], keycodes: [4, 7], delay: 0, mode: 0 } },
      ],
      travel: {},
      travelChanged: [1, 2, 3],
      lighting: [{ type: 'base', area: 0, base: { area: 0, open: true, openMode: 0, mode: 1, brightness: 4, speed: 3, direction: 0, paletteIndex: 0 } }],
      name: 'NewName',
    };
    const counts = profilePlanCounts(plan);
    // id 10 deduplicated across clear + set; pair [20, 21] adds 2 -> 3 unique advanced keys.
    expect(counts).toEqual({
      keymap: 2,
      travel: 3,
      advanced: 3,
      lighting: true,
      name: true,
      total: 10,
    });
    expect(profilePlanCounts(undefined).total).toBe(0);
  });

  it('plans one profile row, macros row, and settings row independently (including mode-only diff and refusals)', async () => {
    const { board, ctx } = await readMockBoard();
    const src = liveSource(board);

    const sameProf = planProfileRow(src, board, { from: 0, to: 0, name: true }, ctx, 'restore');
    expect(sameProf.ok && !sameProf.hasChanges).toBe(true);

    // Mutate only profile 1's keymap and name in source
    src.profiles[1].name = 'Arena';
    src.profiles[1].keymap![0][0] = 0x0005;
    const diffProf = planProfileRow(src, board, { from: 1, to: 1, name: true }, ctx, 'restore');
    expect(diffProf.ok).toBe(true);
    if (diffProf.ok) {
      expect(diffProf.hasChanges).toBe(true);
      expect(diffProf.counts.keymap).toBe(1);
      expect(diffProf.counts.name).toBe(true);
    }

    // Mode change alone still counts as a change for the profile row
    const modeOnly = liveSource(board);
    modeOnly.settings = { ...board.settings, systemMode: board.settings.systemMode === 0 ? 1 : 0 };
    const modeRow = planProfileRow(modeOnly, board, { from: 0, to: 0, name: true }, ctx, 'restore');
    expect(modeRow.ok && modeRow.hasChanges).toBe(true);

    // Settings row diff
    const setSrc = liveSource(board);
    setSrc.settings = { ...board.settings, rgbSleep: board.settings.rgbSleep === 5 ? 10 : 5 };
    const setRow = planSettingsRow(setSrc, board, ctx);
    expect(setRow.ok && setRow.changed).toBe(true);

    // Macros row unavailable refusal
    const noMacrosBoard = { ...board, macros: null };
    const macRow = planMacrosRow(src, noMacrosBoard, ctx);
    expect(macRow.ok).toBe(false);
    if (!macRow.ok) {
      expect(macRow.refusals[0].code).toBe('macros_unavailable');
    }
  });
});

describe('boardSummary: lists and left-alone grouping', () => {
  it('deduplicates, orders, and caps key and label lists at 8 + "+n"', () => {
    const ids = [11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0, 2];
    const text = formatKeyList(ids, FMT.keyName, 8);
    expect(text).toBe('Esc, 1, 2, 3, 4, 5, 6, 7 +4');
    expect(formatKeyList([], FMT.keyName)).toBe('');

    expect(formatNamedList(['a', 'b', 'a', 'c'], 2)).toBe('a, b +1');
  });

  it('separates advanced left-alone keys from other left-alone items with 8-name cap', () => {
    const left: Difference[] = [
      { section: 'advanced', profile: 0, kind: 'advanced', id: 0, reason: 'read_only' },
      { section: 'advanced', profile: 0, kind: 'advanced', id: 1, reason: 'read_only' },
      { section: 'advanced', profile: 0, kind: 'advanced', id: 1, reason: 'half_pair' },
      { section: 'keymap', profile: 0, kind: 'keymap', id: 2, reason: 'factory_code' },
      { section: 'keymap', profile: 0, kind: 'keymap', id: 3, reason: 'fn_rule' },
      { section: 'macros', profile: null, kind: 'macro', id: 0, reason: 'invalid_macro' },
      { section: 'settings', profile: null, kind: 'rgbSleep', reason: 'bad_rgb_sleep' },
    ];
    const grouped = groupLeftDifferences(left, {
      keyName: FMT.keyName,
      partName: FMT.partName,
      profileName: FMT.profileName,
      macroName: FMT.macroName,
      multiProfile: true,
    });
    expect(grouped.advancedCount).toBe(2);
    expect(grouped.advancedKeysText).toBe('Esc, 1');
    expect(grouped.otherListText).toContain(`Profile 1 · ${t('bk.part.keymap')} (2, 3)`);
    expect(grouped.otherListText).toContain(`${t('bk.part.macros')} (Macro 1)`);
    expect(grouped.otherListText).toContain(t('bk.part.settings'));
  });
});

describe('boardSummary: error / refusal / results-table mapping', () => {
  it('maps every BackupErrorCode and BoardOpsRefuseReason accurately', () => {
    expect(parseErrorKey('tooLarge')).toBe('bk.err.tooLarge');
    expect(parseErrorKey('json')).toBe('bk.err.json');
    expect(parseErrorKey('schema')).toBe('bk.err.json');
    expect(parseErrorKey('newer')).toBe('bk.err.newer');
    expect(parseErrorKey('board')).toBe('bk.err.board');
    expect(parseErrorKey('boardMismatch')).toBe('bk.err.board');
    expect(parseErrorKey('content')).toBe('bk.err.content');

    expect(PRECHECK_ERROR_CODES.has('content')).toBe(false);
    expect(PRECHECK_ERROR_CODES.has('boardMismatch')).toBe(true);

    expect(refuseReasonKey('disconnected')).toBe('error.disconnected');
    expect(refuseReasonKey('readOnly')).toBe('bk.readOnly');
    expect(refuseReasonKey('generic')).toBe('bk.readOnly');
    expect(refuseReasonKey('calibrating')).toBe('device.calibrating');
    expect(refuseReasonKey('firmware')).toBe('bk.busy');
    expect(refuseReasonKey('polling')).toBe('bk.busy');
    expect(refuseReasonKey('gamepadUsb')).toBe('bk.busy');
    expect(refuseReasonKey('busy')).toBe('bk.busy');
  });

  it('maps plan refusals: macro_space, macros_unavailable, profile and shared refusals', () => {
    const space: Refusal[] = [{ section: 'macros', profile: null, code: 'macro_space' }];
    expect(refusalMessage(space, FMT)).toEqual({ key: 'bk.refusedSpace' });

    const unavail: Refusal[] = [{ section: 'macros', profile: null, code: 'macros_unavailable' }];
    expect(refusalMessage(unavail, FMT)).toEqual({ key: 'bk.refusedMacros' });

    const profRef: Refusal[] = [{ section: 'lighting', profile: 2, code: 'bad_lighting_base' }];
    expect(refusalMessage(profRef, FMT)).toEqual({
      key: 'bk.refused',
      params: { part: t('bk.part.lighting'), profile: ' · Profile 3' },
    });

    const sharedRef: Refusal[] = [{ section: 'settings', profile: null, code: 'bad_settings' }];
    expect(refusalMessage(sharedRef, FMT)).toEqual({
      key: 'bk.refused',
      params: { part: t('bk.part.settings'), profile: '' },
    });
  });

  it('maps every read failure code', () => {
    expect(describeReadFailure({ code: 'refused', reason: 'calibrating' }).line.key).toBe('device.calibrating');
    expect(describeReadFailure({ code: 'moved', which: 'profile', home: 0, active: 1 }).line.key).toBe('bk.moved');
    expect(describeReadFailure({ code: 'moved', which: 'mode', home: 0, active: 0 }).line.key).toBe('bk.movedMode');
    expect(describeReadFailure({ code: 'lost' }).line.key).toBe('bk.lostBefore');
    expect(describeReadFailure({ code: 'notStarted', reason: 'readError' }).line.key).toBe('bk.notStarted');
  });

  it('maps every row of the STEP3-DESIGN §2 Results table', async () => {
    const { board, ctx } = await readMockBoard();

    // done (restore)
    const doneRes = describeRunResult(
      { code: 'done', done: [{ section: 'keymap', profile: 0 }, { section: 'macros', profile: null }], current: board, active: 0, wrote: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(doneRes).toEqual({
      display: 'toast',
      tone: 'success',
      lines: [{ key: 'bk.done', params: { list: `Profile 1, ${t('bk.part.macros')}` } }],
    });

    // done + homeModeRestored === false
    const homeModeRes = describeRunResult(
      { code: 'done', done: [{ section: 'keymap', profile: 0 }], current: board, active: 0, wrote: true, homeModeRestored: false },
      { kind: 'restore', wantHomeMode: 1, fmt: FMT },
    );
    expect(homeModeRes.tone).toBe('warn');
    expect(homeModeRes.lines.map((l) => l.key)).toEqual(['bk.done', 'bk.homeMode']);
    expect(homeModeRes.lines[1].params).toEqual({ mode: 'macOS' });

    // done (copy)
    const copyDone = describeRunResult(
      { code: 'done', done: [{ section: 'keymap', profile: 2 }], current: board, active: 0, wrote: true },
      { kind: 'copy', copyFrom: 0, copyTo: 2, fmt: FMT },
    );
    expect(copyDone).toEqual({
      display: 'toast',
      tone: 'success',
      lines: [{ key: 'cp.done', params: { from: 'Profile 1', to: 'Profile 3' } }],
    });

    // done, wrote: false
    const nothing = describeRunResult(
      { code: 'done', done: [], current: board, active: 0, wrote: false },
      { kind: 'restore', fmt: FMT },
    );
    expect(nothing).toEqual({ display: 'toast', tone: 'info', lines: [{ key: 'bk.nothing' }] });

    // review
    const review = describeRunResult(
      { code: 'review', plan: { mode: null, macros: [], profiles: [], settings: {}, left: [] }, newFactory: [], board, ctx, seen: { fingerprint: 'fp', mode: 0 } },
      { kind: 'restore', fmt: FMT },
    );
    expect(review.display).toBe('review');
    expect(review.lines[0].key).toBe('bk.review');

    // needDownload
    const needDl = describeRunResult(
      { code: 'needDownload', board, fingerprint: 'fp', homeMode: 0, seen: { fingerprint: 'fp', mode: 0 } },
      { kind: 'restore', fmt: FMT },
    );
    expect(needDl.display).toBe('needDownload');
    expect(needDl.lines[0].key).toBe('bk.needDownload');

    // refused (reason)
    const refBusy = describeRunResult({ code: 'refused', reason: 'busy' }, { kind: 'restore', fmt: FMT });
    expect(refBusy).toEqual({ display: 'toast', tone: 'warn', lines: [{ key: 'bk.busy' }] });

    // refused (plan)
    const refPlan = describeRunResult(
      { code: 'refused', reason: 'plan', refusals: [{ section: 'macros', profile: null, code: 'macro_space' }] },
      { kind: 'restore', fmt: FMT },
    );
    expect(refPlan.display).toBe('refusedPlan');
    expect(refPlan.lines[0].key).toBe('bk.refusedSpace');

    // moved profile / mode
    expect(describeRunResult({ code: 'moved', which: 'profile', home: 0, active: 1 }, { kind: 'restore', fmt: FMT }).lines[0].key).toBe('bk.moved');
    expect(describeRunResult({ code: 'moved', which: 'mode', home: 0, active: 0 }, { kind: 'restore', fmt: FMT }).lines[0].key).toBe('bk.movedMode');

    // stopped back true / false (profile & shared) + done + otherBank + sensorKeys
    const baseOut: RunOutcome = {
      end: 'stopped',
      done: [{ section: 'keymap', profile: 0 }],
      at: { section: 'lighting', profile: 1 },
      why: 'mismatch',
      back: true,
      cannot: [],
      sensorKeys: [0, 1],
      otherBank: true,
      wroteData: true,
      current: board,
      active: 0,
    };
    const stoppedBack = describeRunResult({ code: 'stopped', outcome: baseOut, keptRow: true }, { kind: 'restore', fmt: FMT });
    expect(stoppedBack.display).toBe('resultView');
    expect(stoppedBack.tone).toBe('warn');
    expect(stoppedBack.offerKeptCopy).toBe(false);
    expect(stoppedBack.lines.map((l) => l.key)).toEqual(['bk.failBack', 'bk.doneBefore', 'bk.otherBank', 'bk.sensor']);
    expect(stoppedBack.lines[3].params).toEqual({ keys: 'Esc, 1' });

    const stoppedNotBack = describeRunResult(
      { code: 'stopped', outcome: { ...baseOut, back: false, why: 'noReply' }, keptRow: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(stoppedNotBack.tone).toBe('error');
    expect(stoppedNotBack.offerKeptCopy).toBe(true);
    expect(stoppedNotBack.lines[0].key).toBe('bk.failNotBack');

    const stoppedSharedBack = describeRunResult(
      { code: 'stopped', outcome: { ...baseOut, done: [], otherBank: false, sensorKeys: [], at: { section: 'macros', profile: null }, back: true }, keptRow: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(stoppedSharedBack.lines.map((l) => l.key)).toEqual(['bk.failBackShared']);
    expect(stoppedSharedBack.offerKeptCopy).toBe(false);

    const stoppedSharedNotBack = describeRunResult(
      { code: 'stopped', outcome: { ...baseOut, done: [], otherBank: false, sensorKeys: [], at: { section: 'settings', profile: null }, back: false }, keptRow: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(stoppedSharedNotBack.lines.map((l) => l.key)).toEqual(['bk.failNotBackShared']);
    expect(stoppedSharedNotBack.offerKeptCopy).toBe(true);

    // lost writing vs before any write
    const lostWriting = describeRunResult(
      { code: 'lost', outcome: { ...baseOut, end: 'lost', at: { section: 'advanced', profile: 2 } }, keptRow: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(lostWriting.display).toBe('resultView');
    expect(lostWriting.lines[0]).toEqual({ key: 'bk.failLost', params: { profile: 'Profile 3' } });
    expect(lostWriting.lines.map((l) => l.key)).toEqual(['bk.failLost', 'bk.doneBefore', 'bk.otherBank', 'bk.sensor']);

    const lostBefore = describeRunResult({ code: 'lost', keptRow: false }, { kind: 'restore', fmt: FMT });
    expect(lostBefore).toEqual({ display: 'resultView', tone: 'error', lines: [{ key: 'bk.lostBefore' }] });

    // notStarted
    const notStarted = describeRunResult({ code: 'notStarted', reason: 'readError' }, { kind: 'restore', fmt: FMT });
    expect(notStarted).toEqual({ display: 'resultView', tone: 'error', lines: [{ key: 'bk.notStarted' }] });
  });

  it('K4 & U6: maps keptRow=false to *File keys, lost with wroteData=false & !modeTouched to lostBefore, and lost with modeTouched to failLost(File)', async () => {
    const { board } = await readMockBoard();
    const baseOut: RunOutcome = {
      end: 'stopped',
      done: [{ section: 'keymap', profile: 0 }],
      at: { section: 'lighting', profile: 1 },
      why: 'noReply',
      back: false,
      cannot: [],
      sensorKeys: [],
      otherBank: false,
      wroteData: true,
      current: board,
      active: 0,
    };

    // K4: stopped back=false with keptRow=false -> *File keys and offerKeptCopy=false
    const profFile = describeRunResult({ code: 'stopped', outcome: baseOut, keptRow: false }, { kind: 'restore', fmt: FMT });
    expect(profFile.tone).toBe('error');
    expect(profFile.offerKeptCopy).toBe(false);
    expect(profFile.lines[0]).toEqual({
      key: 'bk.failNotBackFile',
      params: { part: t('bk.part.lighting'), profile: 'Profile 2', why: t('bk.why.noReply') },
    });

    const sharedFile = describeRunResult(
      { code: 'stopped', outcome: { ...baseOut, done: [], at: { section: 'macros', profile: null } }, keptRow: false },
      { kind: 'restore', fmt: FMT },
    );
    expect(sharedFile.offerKeptCopy).toBe(false);
    expect(sharedFile.lines[0]).toEqual({
      key: 'bk.failNotBackSharedFile',
      params: { part: t('bk.part.macros'), why: t('bk.why.noReply') },
    });

    // K4: stopped back=true with keptRow=false still uses bk.failBack & offerKeptCopy=false
    const backNoRow = describeRunResult(
      { code: 'stopped', outcome: { ...baseOut, back: true }, keptRow: false },
      { kind: 'restore', fmt: FMT },
    );
    expect(backNoRow.tone).toBe('warn');
    expect(backNoRow.offerKeptCopy).toBe(false);
    expect(backNoRow.lines[0].key).toBe('bk.failBack');

    // K4: lost while writing with keptRow=false -> bk.failLostFile + extras
    const lostFile = describeRunResult(
      { code: 'lost', outcome: { ...baseOut, end: 'lost', at: { section: 'advanced', profile: 2 } }, keptRow: false },
      { kind: 'restore', fmt: FMT },
    );
    expect(lostFile.lines[0]).toEqual({ key: 'bk.failLostFile', params: { profile: 'Profile 3' } });
    expect(lostFile.lines[1].key).toBe('bk.doneBefore');

    // U6: lost WITH outcome, wroteData=false and !modeTouched -> bk.lostBefore (even if keptRow is true!)
    const lostOutcomeBefore = describeRunResult(
      { code: 'lost', outcome: { ...baseOut, end: 'lost', done: [], wroteData: false, at: { section: 'keymap', profile: 0 } }, keptRow: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(lostOutcomeBefore).toEqual({ display: 'resultView', tone: 'error', lines: [{ key: 'bk.lostBefore' }] });

    // U6: lost WITH outcome, wroteData=false and modeTouched=true -> bk.failLost / bk.failLostFile
    const lostModeOutcomeRow = describeRunResult(
      { code: 'lost', outcome: { ...baseOut, end: 'lost', done: [], wroteData: false, at: { section: 'keymap', profile: 0 } }, keptRow: true, modeTouched: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(lostModeOutcomeRow.lines[0]).toEqual({ key: 'bk.failLost', params: { profile: 'Profile 1' } });

    const lostModeOutcomeFile = describeRunResult(
      { code: 'lost', outcome: { ...baseOut, end: 'lost', done: [], wroteData: false, at: { section: 'keymap', profile: 0 } }, keptRow: false, modeTouched: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(lostModeOutcomeFile.lines[0]).toEqual({ key: 'bk.failLostFile', params: { profile: 'Profile 1' } });

    // U6: lost WITHOUT outcome and modeTouched=true -> bk.failLost / bk.failLostFile with partName('settings')
    const lostModeNoOutRow = describeRunResult(
      { code: 'lost', keptRow: true, modeTouched: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(lostModeNoOutRow).toEqual({
      display: 'resultView',
      tone: 'error',
      lines: [{ key: 'bk.failLost', params: { profile: t('bk.part.settings') } }],
    });

    const lostModeNoOutFile = describeRunResult(
      { code: 'lost', keptRow: false, modeTouched: true },
      { kind: 'restore', fmt: FMT },
    );
    expect(lostModeNoOutFile).toEqual({
      display: 'resultView',
      tone: 'error',
      lines: [{ key: 'bk.failLostFile', params: { profile: t('bk.part.settings') } }],
    });
  });

  it('capitalizePart uppercases the first letter including Vietnamese diacritics and leaves CJK/empty intact', () => {
    expect(capitalizePart('keymap')).toBe('Keymap');
    expect(capitalizePart('đèn')).toBe('Đèn');
    expect(capitalizePart('phím nâng cao và hành trình')).toBe('Phím nâng cao và hành trình');
    expect(capitalizePart('键位')).toBe('键位');
    expect(capitalizePart('')).toBe('');
  });
});
