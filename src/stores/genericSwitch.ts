// Generic keyboard switch-change planning, execution, spread recovery, and undo/redo (SWL-2 step 2c).
// Runs inside sync's exclusive slot (never the edit queue): flush edits -> re-read every key -> save firsts ->
// Batch 1 (lowest key, recheckAfterCommit) -> 2 untouched keys probe -> Batch 2 (rest, recheckAfterCommit).
// No UI, no new i18n keys, no AE64 behaviour changes (`support === 'generic'` guards every path).
import { defineStore } from 'pinia';
import { BaseTransport, SAVE_GROUP, TransportTimeoutError, WriteNotAllowedError } from '../protocol';
import type { AdvancedRecord, Ae64Transport, Performance } from '../protocol';
import { GenericIdentityChangedError } from '../protocol/client';
import { mmToUm } from '../protocol/codec';
import { SWITCH_BOUNDS } from '../protocol/genericWrite';
import type { ArmedSwitch, KnownSwitchRow, SwitchTargetOptions, SwitchTargetTriple } from '../protocol/genericWrite';
import { DIST_FIELDS } from '../protocol/safety';
import { FW_AXIS } from '../protocol/switches';
import { t as tr } from '../i18n/vi';
import { fitPerfToRange } from '../lib/genericFit';
import { perfRecordEqual } from '../lib/mkbwRestore';
import { recoveryToastAction } from '../lib/mkbwRoute';
import { formatMessage, msg, readErrorText } from '../lib/readErrorText';
import { switchOpText } from '../lib/switchOpText';
import { hasKnownSwitchTriple, pickWitness, switchCellKey } from '../lib/switchRecord';
import { useToast } from '../components/ui/toast';
import { useAdvancedStore } from './advanced';
import { useDeviceStore } from './device';
import { useHistoryStore } from './history';
import { useMkbwStore } from './mkbw';
import type { SwitchSpreadItem } from './mkbw';
import { isKnownMode, pickEdit, usePerformanceStore } from './performance';
import type { PerfEdit, TravelField } from './performance';
import { BoardChangedError, PermanentSyncError, isReported, useSyncStore } from './sync';
import type { BatchOutcome, GenericJobTarget, SyncJob } from './sync';

export type GenericSwitchGoal =
  | { origin: 'list'; rangeUm: number; coefficient: number; assign: string | null }
  | { origin: 'first' };

export type GenericSwitchPlanRefusal =
  | 'notGeneric'
  | 'writesOff'
  | 'blocked'
  | 'switchKind'
  | 'notRecognised'
  | 'recordUnreadable'
  | 'busy'
  | 'noKeys';

export type GenericSwitchApplyRefusal =
  | GenericSwitchPlanRefusal
  | 'changed'
  | 'notConnected'
  | 'profileChanged'
  | 'armRefused'
  | 'flushFailed'
  | 'storageFailed';

export type GenericSwitchLeftOutWhy =
  | 'unread'
  | 'badTriple'
  | 'range'
  | 'mode'
  | 'idChanged'
  | 'noFirst'
  | 'same'
  | 'changed';

export interface GenericSwitchLowered {
  field: TravelField;
  fromMm: number;
  toMm: number;
}

export interface GenericSwitchPlanKey {
  id: number;
  from: SwitchTargetTriple;
  to: SwitchTargetTriple;
  lowered: GenericSwitchLowered[];
  deeper: boolean;
  fromProfile?: number;
  /** Exact 13-field performance snapshot from which this key was planned (verified at Step 1). */
  expected: Performance;
  /** Fitted 8-field edit that will be written to this key. */
  afterEdit: PerfEdit;
  assignBefore: string | null;
  assignAfter: string | null;
}

export interface GenericSwitchLeftOut {
  id: number;
  why: GenericSwitchLeftOutWhy;
}

export interface GenericSwitchPlan {
  refusal: GenericSwitchPlanRefusal | null;
  keys: GenericSwitchPlanKey[];
  leftOut: GenericSwitchLeftOut[];
  noSerial: boolean;
  goal: GenericSwitchGoal;
  profile: number;
  connection: number;
}

export interface GenericSwitchApplyResult {
  ok: boolean;
  saved: number[];
  notSaved: number[];
  leftOut?: GenericSwitchLeftOut[];
  reason?: BatchOutcome;
  refusal?: GenericSwitchApplyRefusal;
  detail?: string;
}

interface GenericSwitchHistoryKey {
  id: number;
  beforeTriple: SwitchTargetTriple;
  afterTriple: SwitchTargetTriple;
  beforeEdit: PerfEdit;
  afterEdit: PerfEdit;
  assignBefore: string | null;
  assignAfter: string | null;
}

interface PlannedRunKey {
  id: number;
  from: SwitchTargetTriple;
  to: SwitchTargetTriple;
  origin: 'list' | 'first';
  expectedBefore: Performance;
  afterEdit: PerfEdit;
  assignBefore: string | null;
  assignAfter: string | null;
}

const isInt = (v: number, lo: number, hi: number): boolean =>
  Number.isInteger(v) && v >= lo && v <= hi;

const isValidFwTriple = (p: Performance): boolean =>
  isInt(p.axisV2Id, FW_AXIS.idMin, 0xffff)
  && isInt(p.axisRangeMax, FW_AXIS.rangeMin, FW_AXIS.rangeMax)
  && isInt(p.axisCoefficient, FW_AXIS.coefMin, 0xffff);

const isValidListRC = (rangeUm: number, coefficient: number): boolean =>
  isInt(rangeUm, SWITCH_BOUNDS.rangeMin, SWITCH_BOUNDS.rangeMax)
  && isInt(coefficient, SWITCH_BOUNDS.coefMin, SWITCH_BOUNDS.coefMax);

const isValidFwRC = (rangeUm: number, coefficient: number): boolean =>
  isInt(rangeUm, FW_AXIS.rangeMin, FW_AXIS.rangeMax)
  && isInt(coefficient, FW_AXIS.coefMin, 0xffff);

function hasDeeperAdvanced(rec: AdvancedRecord | undefined, rangeUm: number): boolean {
  if (!rec) return false;
  if (rec.type === 'DKS') return rec.deadzones.some((d) => mmToUm(d) > rangeUm);
  if (rec.type === 'MPT') return rec.depths.some((d) => mmToUm(d) > rangeUm);
  return false;
}

function loweredFieldsOf(before: Performance, after: Performance): GenericSwitchLowered[] {
  const out: GenericSwitchLowered[] = [];
  for (const field of DIST_FIELDS) {
    if (mmToUm(after[field]) !== mmToUm(before[field])) {
      out.push({ field, fromMm: before[field], toMm: after[field] });
    }
  }
  return out;
}

function sameTriple(a: SwitchTargetTriple, b: SwitchTargetTriple): boolean {
  return a.axisV2Id === b.axisV2Id && a.rangeUm === b.rangeUm && a.coefficient === b.coefficient;
}

export const useGenericSwitchStore = defineStore('genericSwitch', () => {
  const device = useDeviceStore();
  const perf = usePerformanceStore();
  const adv = useAdvancedStore();
  const mkbw = useMkbwStore();
  const sync = useSyncStore();
  const history = useHistoryStore();

  let lastReplay: Promise<GenericSwitchApplyResult> | null = null;

  function importedKnownRows(): KnownSwitchRow[] {
    const rows = perf.importedList?.rows;
    if (!rows?.length) return [];
    return rows.map((r) => ({ id: r.id, rangeMax: r.rangeUm, coefficient: r.coefficient }));
  }

  /** Preconditions shared by planning and pre-execution checks. */
  function checkGlobalPreconditions(skipBusy = false): GenericSwitchPlanRefusal | null {
    const t = device.transport;
    if (!device.connected || device.support !== 'generic' || !(t instanceof BaseTransport)) {
      return 'notGeneric';
    }
    if (!skipBusy && (mkbw.restoreRunning || mkbw.switchOpRunning)) {
      return 'busy';
    }
    if (
      mkbw.boardStop !== null
      || mkbw.sessionStop !== null
      || mkbw.hasBlockingJournal
      || mkbw.unreadableRecord !== null
      || mkbw.denyEntry !== null
      || !mkbw.allGlobalChecksPass
    ) {
      return 'blocked';
    }
    if (!mkbw.writesEnabled) {
      return 'writesOff';
    }
    if (
      !mkbw.writesActive
      || !mkbw.canWriteKind('perf')
      || !t.hasGenericGrant
      || perf.genericStepUm() === null
    ) {
      return 'blocked';
    }
    if (device.switchKind !== 'free') {
      return 'switchKind';
    }
    if (mkbw.switchRecordState === 'unreadable') {
      return 'recordUnreadable';
    }
    return null;
  }

  function currentPerfSnapshot(profile: number, overrideById?: ReadonlyMap<number, Performance>): {
    byId: Map<number, Performance>;
    byCell: Map<string, Performance>;
  } {
    const byId = new Map<number, Performance>();
    const byCell = new Map<string, Performance>();
    const useStoreValues = !overrideById && perf.loadedProfile === profile;
    for (const k of device.keys) {
      const p = overrideById
        ? overrideById.get(k.id)
        : (useStoreValues ? (perf.values[k.id] ?? perf.boardValueOf(k.id)) : undefined)
          ?? mkbw.profilePerfOf(profile, k.row, k.col);
      if (!p) continue;
      byId.set(k.id, p);
      byCell.set(`${k.row},${k.col}`, p);
    }
    return { byId, byCell };
  }

  function buildPlan(
    ids: readonly number[],
    goal: GenericSwitchGoal,
    opts: { skipBusy?: boolean; overrideReadsById?: ReadonlyMap<number, Performance> } = {},
  ): GenericSwitchPlan {
    const profile = device.activeProfile;
    const connection = device.connection;
    const noSerial = device.support === 'generic' ? mkbw.activeNoSerial : false;
    const uniqueIds = [...new Set(ids)].filter((id) => Number.isInteger(id)).sort((a, b) => a - b);
    const goalCopy: GenericSwitchGoal = goal.origin === 'list'
      ? { origin: 'list', rangeUm: goal.rangeUm, coefficient: goal.coefficient, assign: goal.assign ?? null }
      : { origin: 'first' };

    const fail = (refusal: GenericSwitchPlanRefusal, leftOut: GenericSwitchLeftOut[] = []): GenericSwitchPlan => ({
      refusal,
      keys: [],
      leftOut,
      noSerial,
      goal: goalCopy,
      profile,
      connection,
    });

    const pre = checkGlobalPreconditions(opts.skipBusy);
    if (pre !== null) return fail(pre);

    const t = device.transport as BaseTransport;
    const stepUm = perf.genericStepUm()!;
    const { byId, byCell } = currentPerfSnapshot(profile, opts.overrideReadsById);
    const knownRows = importedKnownRows();
    const recordCells = mkbw.switchRecord;

    // D-1 / D-2 (Override 4): 'notRecognised' applies only to 'list' goals.
    if (goalCopy.origin === 'list') {
      const hasKnown = hasKnownSwitchTriple(byCell, knownRows);
      const witness = hasKnown ? undefined : pickWitness(recordCells, profile, byCell, knownRows);
      if (!hasKnown && !witness) return fail('notRecognised');
    }

    const advSnapshot = t.advancedSnapshot();
    const useAdvStore = adv.loadedProfile === profile;
    const keys: GenericSwitchPlanKey[] = [];
    const leftOut: GenericSwitchLeftOut[] = [];

    for (const id of uniqueIds) {
      const k = device.keys[id];
      const cur = k ? byId.get(id) : undefined;
      if (!k || !cur) {
        leftOut.push({ id, why: 'unread' });
        continue;
      }
      if (!isValidFwTriple(cur)) {
        leftOut.push({ id, why: 'badTriple' });
        continue;
      }
      if (!isKnownMode(cur.mode)) {
        leftOut.push({ id, why: 'mode' });
        continue;
      }

      const cell = `${k.row},${k.col}`;
      let toRangeUm: number;
      let toCoefficient: number;
      let fromProfile: number | undefined;
      let assignAfter: string | null;

      if (goalCopy.origin === 'list') {
        if (!isValidListRC(goalCopy.rangeUm, goalCopy.coefficient)) {
          leftOut.push({ id, why: 'range' });
          continue;
        }
        if (cur.axisRangeMax === goalCopy.rangeUm && cur.axisCoefficient === goalCopy.coefficient) {
          leftOut.push({ id, why: 'same' });
          continue;
        }
        toRangeUm = goalCopy.rangeUm;
        toCoefficient = goalCopy.coefficient;
        assignAfter = goalCopy.assign;
      } else {
        // Override 3: "Trả về" (origin: 'first') is offered only for keys with at least one `wrote` in the record.
        const rec = recordCells[switchCellKey(profile, cell)];
        if (!rec || rec.wrote.length === 0) {
          leftOut.push({ id, why: 'noFirst' });
          continue;
        }
        if (rec.id !== cur.axisV2Id) {
          leftOut.push({ id, why: 'idChanged' });
          continue;
        }
        if (!isValidFwRC(rec.first.r, rec.first.c)) {
          leftOut.push({ id, why: 'range' });
          continue;
        }
        if (cur.axisRangeMax === rec.first.r && cur.axisCoefficient === rec.first.c) {
          leftOut.push({ id, why: 'same' });
          continue;
        }
        toRangeUm = rec.first.r;
        toCoefficient = rec.first.c;
        fromProfile = rec.fromProfile;
        assignAfter = null;
      }

      const fitted = fitPerfToRange(cur, toRangeUm, stepUm);
      const lowered = loweredFieldsOf(cur, fitted.value);
      const advRec = useAdvStore ? (adv.records[id] ?? advSnapshot.get(cell)) : advSnapshot.get(cell);
      const deeper = hasDeeperAdvanced(advRec, toRangeUm);
      const assignBefore = perf.assignments[id] ?? null;

      keys.push({
        id,
        from: { axisV2Id: cur.axisV2Id, rangeUm: cur.axisRangeMax, coefficient: cur.axisCoefficient },
        to: { axisV2Id: cur.axisV2Id, rangeUm: toRangeUm, coefficient: toCoefficient },
        lowered,
        deeper,
        ...(fromProfile !== undefined ? { fromProfile } : {}),
        expected: { ...cur },
        afterEdit: pickEdit(fitted.value),
        assignBefore,
        assignAfter,
      });
    }

    if (keys.length === 0) return fail('noKeys', leftOut);
    return {
      refusal: null,
      keys,
      leftOut,
      noSerial,
      goal: goalCopy,
      profile,
      connection,
    };
  }

  /** Pure store-level plan for changing switches on `ids` with `goal`. Sends 0 HID frames. */
  function planGenericSwitch(ids: readonly number[], goal: GenericSwitchGoal): GenericSwitchPlan {
    return buildPlan(ids, goal);
  }

  /**
   * Core executor shared by `applyGenericSwitch` and undo/redo replay:
   * - Assumes caller already claimed `beginSwitchOp`, flushed edits, held sync, and entered `runGenericExclusive`.
   */
  async function executeSwitchOperation(params: {
    startTransport: BaseTransport;
    startConn: number;
    profile: number;
    isSessionLive: () => boolean;
    step1ReadsById: Map<number, Performance>;
    step1ReadsByCell: Map<string, Performance>;
    runKeys: readonly PlannedRunKey[];
    replaced: boolean;
    pushHistory: boolean;
    leftOut?: GenericSwitchLeftOut[];
  }): Promise<GenericSwitchApplyResult> {
    const {
      startTransport, startConn, profile, isSessionLive,
      step1ReadsById, step1ReadsByCell, runKeys,
      replaced, pushHistory, leftOut,
    } = params;
    const allRunIds = runKeys.map((k) => k.id);
    const withLeftOut = (res: GenericSwitchApplyResult): GenericSwitchApplyResult =>
      (leftOut !== undefined ? { ...res, leftOut } : res);

    // Step 2: save `first` for ALL keys read in Step 1 in one save before the first armed frame (R2).
    try {
      mkbw.saveSwitchFirsts(profile, step1ReadsByCell);
    } catch (err) {
      const stopText = mkbw.stopStorageForSwitch(startTransport, msg('perf.travel'), err);
      return withLeftOut({
        ok: false,
        saved: [],
        notSaved: allRunIds,
        refusal: 'storageFailed',
        reason: { reported: true, text: stopText, source: 'own' },
      });
    }

    // Build `firsts` map from the saved record (used by any key armed with `origin: 'first'`).
    const firstsMap = new Map<string, SwitchTargetTriple>();
    const curRecs = mkbw.switchRecord;
    const prefix = `${profile}:`;
    for (const [keyStr, rec] of Object.entries(curRecs)) {
      if (!keyStr.startsWith(prefix)) continue;
      firstsMap.set(keyStr.slice(prefix.length), {
        axisV2Id: rec.id,
        rangeUm: rec.first.r,
        coefficient: rec.first.c,
      });
    }
    const knownRows = importedKnownRows();
    const livePerfByCell = new Map<string, Performance>(step1ReadsByCell);
    const writtenInOp = new Set<number>();
    /** What each key must hold now: the step 1 read, and the new record once a key is saved. */
    const expectedNow = new Map<number, Performance>(step1ReadsById);
    const targetRecordOf = (rk: PlannedRunKey): Performance => ({
      ...rk.expectedBefore,
      ...rk.afterEdit,
      axisV2Id: rk.to.axisV2Id,
      axisRangeMax: rk.to.rangeUm,
      axisCoefficient: rk.to.coefficient,
    });

    const runSpreadScan = async (excludeIds: ReadonlySet<number>): Promise<void> => {
      if (!isSessionLive()) return;
      const spreadItems: SwitchSpreadItem[] = [];
      try {
        await device.withTransport(async (t) => {
          const mark = mkbw.readMark();
          for (const key of device.keys) {
            if (!isSessionLive() || t !== startTransport) return;
            const now = await t.getPerformance(key);
            if (!isSessionLive() || t !== startTransport) return;
            const cell = `${key.row},${key.col}`;
            livePerfByCell.set(cell, now);
            perf.applyBoardPerfRead(profile, key.id, now);
            mkbw.notePerfRead(mark, profile, key.row, key.col, now);
            if (excludeIds.has(key.id)) continue;
            const before = expectedNow.get(key.id);
            if (before && !perfRecordEqual(now, before)) {
              spreadItems.push({ row: key.row, col: key.col, before, now });
            }
          }
        }, { exclusive: true });
      } catch {
        // Record whatever keys were read before any read error/disconnect.
      }
      if (spreadItems.length > 0 && isSessionLive()) {
        mkbw.recordSwitchSpread(profile, spreadItems);
      }
    };

    const runBatchKeys = async (
      batchKeys: readonly PlannedRunKey[],
    ): Promise<{
      ok: boolean;
      committedIds: number[];
      sawBoardChanged: boolean;
      armRefusedDetail: string | null;
      outcome: BatchOutcome;
    }> => {
      let sawBoardChanged = false;
      let armRefusedDetail: string | null = null;
      const verifiedInStep3 = new Set<number>();
      const droppedInBatch = new Set<number>();
      let firstDrop: string | null = null;
      const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };

      const jobs: SyncJob[] = batchKeys.map((rk) => {
        const key = device.keys[rk.id];
        const cell = `${key.row},${key.col}`;
        const labelMsg = msg('perf.keyLabel', { key: device.legend(key) });
        const targetRecord = targetRecordOf(rk);
        return {
          key: `switch:${profile}:${rk.id}`,
          group: SAVE_GROUP.PERFORMANCE,
          keys: [rk.id],
          profile,
          kind: 'perf',
          atOnce: false,
          labelMsg,
          get label() { return formatMessage(labelMsg); },
          targets: (): readonly GenericJobTarget[] => [{ target: `perf:${cell}`, before: { ...rk.expectedBefore } }],
          write: async (t: Ae64Transport) => {
            // Re-read the key and compare all 13 fields with Step 1 before arming (A6 / R2).
            const preRead = await t.getPerformance(key);
            livePerfByCell.set(cell, preRead);
            perf.applyBoardPerfRead(profile, rk.id, preRead);
            mkbw.notePerfRead(mkbw.readMark(), profile, key.row, key.col, preRead);
            if (!perfRecordEqual(preRead, rk.expectedBefore)) {
              sawBoardChanged = true;
              throw new BoardChangedError(`key ${cell} changed on the keyboard before write`);
            }
            // Pick witness fresh for each arm (D-2): earlier keys in this op may have changed.
            const witness = rk.origin === 'list'
              ? pickWitness(mkbw.switchRecord, profile, livePerfByCell, knownRows)
              : undefined;
            const armedTarget: ArmedSwitch = {
              profile,
              row: key.row,
              col: key.col,
              axisV2Id: rk.to.axisV2Id,
              rangeUm: rk.to.rangeUm,
              coefficient: rk.to.coefficient,
              origin: rk.origin,
            };
            const armOpts: SwitchTargetOptions = rk.origin === 'first'
              ? { firsts: firstsMap }
              : { knownRows, witness };

            const bt = t as BaseTransport;
            try {
              bt.armSwitchTarget(armedTarget, armOpts);
            } catch (err) {
              if (err instanceof GenericIdentityChangedError || err instanceof WriteNotAllowedError || !t.connected) {
                throw err;
              }
              // Overrides 5 & 6: Lock 2 arm refusal (plain Error, 0 frames) -> drop job without board stop or retry.
              armRefusedDetail = err instanceof Error ? err.message : String(err);
              throw new PermanentSyncError(tr('mkbw.contract.refused'), msg('mkbw.contract.refused'));
            }
            try {
              // saveSwitchWrote runs AFTER arm and BEFORE the 04 02 frame leaves; failure disarms with 0 frames.
              mkbw.saveSwitchWrote(profile, cell, { r: rk.to.rangeUm, c: rk.to.coefficient });
              writtenInOp.add(rk.id);
              await t.setPerformance(key, targetRecord);
            } finally {
              bt.disarmSwitchTarget();
            }
          },
          verify: async (t: Ae64Transport) => {
            const mark = mkbw.readMark();
            const read = await t.getPerformance(key);
            livePerfByCell.set(cell, read);
            perf.applyBoardPerfRead(profile, rk.id, read);
            mkbw.notePerfRead(mark, profile, key.row, key.col, read);
            // R1: record differing R/c BEFORE returning false to the batch (and before H-1b / stop).
            if (read.axisRangeMax !== targetRecord.axisRangeMax || read.axisCoefficient !== targetRecord.axisCoefficient) {
              mkbw.saveSwitchGot(profile, cell, { r: read.axisRangeMax, c: read.axisCoefficient });
            }
            const matched = perfRecordEqual(read, targetRecord);
            if (matched) verifiedInStep3.add(rk.id);
            return matched;
          },
          onDrop: (reason: string) => {
            droppedInBatch.add(rk.id);
            firstDrop ??= reason;
          },
        };
      });

      const ok = await sync.runGenericBatch(jobs, {
        mode: 'edit',
        recheckAfterCommit: true,
        stopOnRefusal: true,
        outcome,
      });

      // Nothing was shown for this end (e.g. the perf row turned off): pass on the key and its reason, not the summary.
      if (!ok && !outcome.reported && firstDrop !== null) outcome.text = firstDrop;

      // A job in this batch was committed & post-commit-verified iff Step 3 verified it AND onDrop was never called.
      const committedIds = isSessionLive()
        ? batchKeys
            .map((rk) => rk.id)
            .filter((id) => verifiedInStep3.has(id) && !droppedInBatch.has(id))
        : [];
      return { ok, committedIds, sawBoardChanged, armRefusedDetail, outcome };
    };

    const byRunId = new Map<number, PlannedRunKey>(runKeys.map((rk) => [rk.id, rk]));
    const applyAssignmentsFor = (idsToAssign: readonly number[]): void => {
      const changes: Record<number, string | null> = {};
      for (const id of idsToAssign) {
        const rk = byRunId.get(id);
        if (!rk) continue;
        changes[id] = rk.assignAfter;
      }
      if (Object.keys(changes).length > 0) perf.updateBoardAssignments(changes);
    };

    const finalizeAndPushHistory = (savedIds: readonly number[]): void => {
      if (savedIds.length === 0) return;
      if (replaced) perf.addRecal(savedIds);
      if (!pushHistory) return;
      const savedSet = new Set(savedIds);
      const snapshot: GenericSwitchHistoryKey[] = runKeys
        .filter((rk) => savedSet.has(rk.id))
        .map((rk) => ({
          id: rk.id,
          beforeTriple: { ...rk.from },
          afterTriple: { ...rk.to },
          beforeEdit: pickEdit(rk.expectedBefore),
          afterEdit: { ...rk.afterEdit },
          assignBefore: rk.assignBefore,
          assignAfter: rk.assignAfter,
        }));
      if (snapshot.length === 0) return;
      history.push({
        labelMsg: msg('swl.historyLabel', { n: snapshot.length }),
        undo: () => { lastReplay = runReplayWithToast(snapshot, profile, startConn, 'undo'); },
        redo: () => { lastReplay = runReplayWithToast(snapshot, profile, startConn, 'redo'); },
      });
    };

    // Step 3: Batch 1 = the lowest key, with recheckAfterCommit.
    const firstKey = runKeys[0];
    const restKeys = runKeys.slice(1);
    const b1 = await runBatchKeys([firstKey]);
    if (b1.sawBoardChanged) {
      await runSpreadScan(writtenInOp);
    }
    if (!b1.ok || b1.committedIds.length === 0) {
      return withLeftOut({
        ok: false,
        saved: [],
        notSaved: allRunIds,
        reason: b1.outcome,
        ...(b1.armRefusedDetail !== null ? { refusal: 'armRefused', detail: b1.armRefusedDetail } : {}),
      });
    }

    // Keys this operation does not write (a selected key that was left out is one too): lowest and highest id.
    const runIds = new Set(allRunIds);
    const untouchedIds = device.keys.map((k) => k.id).filter((id) => !runIds.has(id)).sort((x, y) => x - y);
    const probeIds = [...new Set([untouchedIds[0], untouchedIds[untouchedIds.length - 1]])].filter((id) => id !== undefined);

    /** Reads `ids` again and compares them with `expectedNow`. */
    const probe = async (ids: readonly number[]): Promise<{ changed: number | null; err: unknown }> => {
      let changed: number | null = null;
      try {
        await device.withTransport(async (t) => {
          const mark = mkbw.readMark();
          for (const pid of ids) {
            if (!isSessionLive() || t !== startTransport) return;
            const k = device.keys[pid];
            const p = await t.getPerformance(k);
            if (!isSessionLive() || t !== startTransport) return;
            livePerfByCell.set(`${k.row},${k.col}`, p);
            perf.applyBoardPerfRead(profile, pid, p);
            mkbw.notePerfRead(mark, profile, k.row, k.col, p);
            const before = expectedNow.get(pid);
            if (before && !perfRecordEqual(p, before)) { changed = pid; return; }
          }
        }, { exclusive: true });
      } catch (err) {
        return { changed: null, err };
      }
      return { changed, err: null };
    };
    const stopForSpread = async (id: number): Promise<string> => {
      const k = device.keys[id];
      const text = mkbw.stopBoardForSpread(
        startTransport,
        msg('perf.keyLabel', { key: device.legend(k) }),
        [{ target: `perf:${k.row},${k.col}`, before: { ...expectedNow.get(id)! } }],
      );
      await runSpreadScan(new Set<number>());
      return text;
    };
    const stopForProbeError = (err: unknown): BatchOutcome => ({
      reported: true,
      text: mkbw.stopBoardForSpread(
        startTransport, msg('perf.keyLabel', { key: device.legend(device.keys[firstKey.id]) }), [], readErrorText(err), err,
      ),
      source: err instanceof TransportTimeoutError ? 'timeout' : 'other',
    });

    if (probeIds.length > 0) {
      const p1 = await probe(probeIds);
      if (!isSessionLive() || p1.err instanceof GenericIdentityChangedError) {
        return withLeftOut({ ok: false, saved: [firstKey.id], notSaved: restKeys.map((k) => k.id), refusal: 'notConnected' });
      }
      if (p1.changed !== null) {
        // The first key's own journal entry is gone: `expectedNow` still holds its step 1 read, so it goes back too.
        const text = await stopForSpread(p1.changed);
        return withLeftOut({ ok: false, saved: [], notSaved: allRunIds, reason: { reported: true, text, source: 'own' } });
      }
      if (p1.err !== null) {
        applyAssignmentsFor([firstKey.id]);
        finalizeAndPushHistory([firstKey.id]);
        return withLeftOut({ ok: false, saved: [firstKey.id], notSaved: restKeys.map((k) => k.id), reason: stopForProbeError(p1.err) });
      }
    }

    // Batch 1 succeeded and passed the untouched-keys probe!
    const saved: number[] = [firstKey.id];
    applyAssignmentsFor([firstKey.id]);
    expectedNow.set(firstKey.id, targetRecordOf(firstKey));

    // Step 4: Batch 2 = the rest, one batch, with recheckAfterCommit too.
    let finalReason: BatchOutcome | undefined;
    let finalRefusal: GenericSwitchApplyRefusal | undefined;
    let finalDetail: string | undefined;

    if (restKeys.length > 0) {
      const b2 = await runBatchKeys(restKeys);
      if (b2.sawBoardChanged) {
        // Keys of this batch keep their own entries; the saved first key is compared with its new record.
        await runSpreadScan(new Set([...writtenInOp].filter((id) => id !== firstKey.id)));
      }
      if (b2.committedIds.length > 0) {
        saved.push(...b2.committedIds);
        applyAssignmentsFor(b2.committedIds);
      }
      if (!b2.ok) {
        finalReason = b2.outcome;
        if (b2.armRefusedDetail !== null) {
          finalRefusal = 'armRefused';
          finalDetail = b2.armRefusedDetail;
        }
      }
      // The last write of batch 2 has no later read of its own: look at the first key and the untouched keys once more.
      if (isSessionLive() && mkbw.boardStop === null && mkbw.sessionStop === null) {
        for (const id of b2.committedIds) expectedNow.set(id, targetRecordOf(byRunId.get(id)!));
        const p2 = await probe([firstKey.id, ...probeIds]);
        if (isSessionLive() && p2.changed !== null) {
          finalReason = { reported: true, text: await stopForSpread(p2.changed), source: 'own' };
        } else if (isSessionLive() && p2.err !== null) {
          finalReason = stopForProbeError(p2.err);
        }
      }
    }

    const savedSet = new Set(saved);
    const notSaved = allRunIds.filter((id) => !savedSet.has(id));
    finalizeAndPushHistory(saved);

    return withLeftOut({
      ok: notSaved.length === 0 && finalReason === undefined && finalRefusal === undefined,
      saved,
      notSaved,
      ...(finalReason !== undefined ? { reason: finalReason } : {}),
      ...(finalRefusal !== undefined ? { refusal: finalRefusal } : {}),
      ...(finalDetail !== undefined ? { detail: finalDetail } : {}),
    });
  }

  /** Step 1 helper: read `02 03 01` and every key's `04 01` inside an exclusive transport call. */
  async function readAllProfileKeys(
    startTransport: BaseTransport,
    profile: number,
    isSessionLive: () => boolean,
  ): Promise<
    | { ok: true; byId: Map<number, Performance>; byCell: Map<string, Performance> }
    | { ok: false; kind: 'notConnected' }
    | { ok: false; kind: 'profileChanged'; realProfile: number }
    | { ok: false; kind: 'readError'; err: unknown }
  > {
    const byId = new Map<number, Performance>();
    const byCell = new Map<string, Performance>();
    let movedTo: number | null = null;
    try {
      await device.withTransport(async (t) => {
        if (!isSessionLive() || t !== startTransport) return;
        const real = await t.getActiveProfile();
        if (!isSessionLive() || t !== startTransport) return;
        if (real !== profile) {
          movedTo = real;
          return;
        }
        const mark = mkbw.readMark();
        for (const key of device.keys) {
          if (!isSessionLive() || t !== startTransport) return;
          const p = await t.getPerformance(key);
          if (!isSessionLive() || t !== startTransport) return;
          byId.set(key.id, p);
          byCell.set(`${key.row},${key.col}`, p);
          perf.applyBoardPerfRead(profile, key.id, p);
          mkbw.notePerfRead(mark, profile, key.row, key.col, p);
        }
      }, { exclusive: true });
    } catch (err) {
      if (!isSessionLive() || err instanceof GenericIdentityChangedError) return { ok: false, kind: 'notConnected' };
      return { ok: false, kind: 'readError', err };
    }
    if (!isSessionLive()) return { ok: false, kind: 'notConnected' };
    if (movedTo !== null) return { ok: false, kind: 'profileChanged', realProfile: movedTo };
    return { ok: true, byId, byCell };
  }

  /**
   * Executes a confirmed `plan` from `planGenericSwitch` (Override 1: takes the confirmed plan directly).
   * Never throws an unhandled rejection to the UI on refusals; returns `{ ok, saved, notSaved, refusal?, reason? }`.
   */
  async function applyGenericSwitch(
    plan: GenericSwitchPlan,
    opts: { replaced: boolean },
  ): Promise<GenericSwitchApplyResult> {
    const allPlanIds = plan.keys.map((k) => k.id);
    if (plan.refusal !== null || plan.keys.length === 0) {
      return { ok: false, saved: [], notSaved: allPlanIds, refusal: plan.refusal ?? 'noKeys' };
    }
    const startTransport = device.transport;
    if (!device.connected || device.support !== 'generic' || !(startTransport instanceof BaseTransport)) {
      return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'notGeneric' };
    }
    if (device.connection !== plan.connection) {
      return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'notConnected' };
    }
    if (device.activeProfile !== plan.profile) {
      return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'profileChanged' };
    }

    // Synchronous claim before first await so double-press / concurrent calls get 'busy' with 0 frames.
    const releaseSwitchOp = mkbw.beginSwitchOp();
    if (!releaseSwitchOp) {
      return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'busy' };
    }

    const startConn = device.connection;
    const profile = plan.profile;
    const isSessionLive = (): boolean => (
      device.connected && device.connection === startConn && device.transport === startTransport
    );
    const resumeHistory = history.suspend();
    let holdRelease: (() => void) | null = null;

    try {
      await mkbw.waitForFactsRead();
      if (!isSessionLive()) return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'notConnected' };

      // Flush queued edits BEFORE entering runGenericExclusive (a failed flush ends it with 0 armed frames).
      try {
        await sync.flush();
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          saved: [],
          notSaved: allPlanIds,
          refusal: 'flushFailed',
          reason: { reported: isReported(err), text, source: isReported(err) ? 'own' : 'other' },
        };
      }
      if (!isSessionLive()) return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'notConnected' };
      if (device.activeProfile !== profile) return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'profileChanged' };
      holdRelease = sync.hold();

      return await sync.runGenericExclusive(
        () => (isSessionLive() ? null : 'notConnected'),
        async () => {
          if (!isSessionLive()) return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'notConnected' };
          if (device.activeProfile !== profile) return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'profileChanged' };
          const pre = checkGlobalPreconditions(true);
          if (pre !== null) return { ok: false, saved: [], notSaved: allPlanIds, refusal: pre };

          // Step 1: 02 03 01 + read every key of the profile again.
          const step1 = await readAllProfileKeys(startTransport, profile, isSessionLive);
          if (!step1.ok) {
            if (step1.kind === 'profileChanged') {
              await device.profileChangedOnKeyboard(step1.realProfile, 0, profile);
              return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'profileChanged' };
            }
            if (step1.kind === 'notConnected') {
              return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'notConnected' };
            }
            return {
              ok: false,
              saved: [],
              notSaved: allPlanIds,
              reason: {
                reported: false,
                text: readErrorText(step1.err),
                source: step1.err instanceof TransportTimeoutError ? 'timeout' : 'other',
              },
            };
          }

          // Override 1 & 2: ONLY the selected keys decide whether the plan is still the confirmed one.
          // For each selected key, all 13 fields must equal what planGenericSwitch was made from.
          for (const pk of plan.keys) {
            const freshP = step1.byId.get(pk.id);
            if (!freshP || !perfRecordEqual(freshP, pk.expected)) {
              return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'changed' };
            }
          }

          // Re-plan from fresh Step 1 reads: if any key fell out or a global check (e.g. R5 / record) changed, refuse with 0 writes.
          const replan = buildPlan(allPlanIds, plan.goal, { skipBusy: true, overrideReadsById: step1.byId });
          if (replan.refusal !== null) {
            const refusal: GenericSwitchApplyRefusal = replan.refusal === 'noKeys' ? 'changed' : replan.refusal;
            return { ok: false, saved: [], notSaved: allPlanIds, refusal };
          }
          if (replan.keys.length !== plan.keys.length) {
            return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'changed' };
          }
          for (let i = 0; i < plan.keys.length; i++) {
            const a = plan.keys[i];
            const b = replan.keys[i];
            if (a.id !== b.id || !sameTriple(a.from, b.from) || !sameTriple(a.to, b.to)) {
              return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'changed' };
            }
          }

          const runKeys: PlannedRunKey[] = plan.keys.map((pk) => ({
            id: pk.id,
            from: pk.from,
            to: pk.to,
            origin: plan.goal.origin,
            expectedBefore: step1.byId.get(pk.id)!,
            afterEdit: pk.afterEdit,
            assignBefore: pk.assignBefore,
            assignAfter: pk.assignAfter,
          }));

          return executeSwitchOperation({
            startTransport,
            startConn,
            profile,
            isSessionLive,
            step1ReadsById: step1.byId,
            step1ReadsByCell: step1.byCell,
            runKeys,
            replaced: opts.replaced,
            pushHistory: true,
          });
        },
      );
    } catch (err) {
      if (!isSessionLive() || (err instanceof Error && err.message === 'notConnected')) {
        return { ok: false, saved: [], notSaved: allPlanIds, refusal: 'notConnected' };
      }
      return {
        ok: false,
        saved: [],
        notSaved: allPlanIds,
        reason: { reported: false, text: readErrorText(err), source: 'other' },
      };
    } finally {
      startTransport.disarmSwitchTarget();
      holdRelease?.();
      resumeHistory();
      releaseSwitchOp();
    }
  }

  /**
   * Undo / redo replay of a generic switch history entry (same first-key-first operation shape).
   * - Keys whose present triple or id is not what the entry left behind are skipped and returned in `leftOut`.
   * - Each key's arm uses `origin: 'first'` if its target equals the recorded `first`, else `'list'`.
   * - Override 5: `'list'` arm refusals (outside SWITCH_BOUNDS or no witness) return cleanly as `refusal: 'armRefused'` with 0 frames and no stop.
   */
  async function replayHistory(
    entries: readonly GenericSwitchHistoryKey[],
    profile: number,
    entryConn: number,
    dir: 'undo' | 'redo',
  ): Promise<GenericSwitchApplyResult> {
    const allIds = entries.map((e) => e.id);
    const startTransport = device.transport;
    if (!device.connected || device.support !== 'generic' || !(startTransport instanceof BaseTransport)) {
      return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'notGeneric' };
    }
    if (device.connection !== entryConn) {
      return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'notConnected' };
    }
    if (device.activeProfile !== profile) {
      return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'profileChanged' };
    }

    const releaseSwitchOp = mkbw.beginSwitchOp();
    if (!releaseSwitchOp) {
      return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'busy' };
    }

    const isSessionLive = (): boolean => (
      device.connected && device.connection === entryConn && device.transport === startTransport
    );
    const resumeHistory = history.suspend();
    let holdRelease: (() => void) | null = null;

    try {
      await mkbw.waitForFactsRead();
      if (!isSessionLive()) return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'notConnected' };

      try {
        await sync.flush();
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          saved: [],
          notSaved: allIds,
          leftOut: [],
          refusal: 'flushFailed',
          reason: { reported: isReported(err), text, source: isReported(err) ? 'own' : 'other' },
        };
      }
      if (!isSessionLive()) return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'notConnected' };
      if (device.activeProfile !== profile) {
        return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'profileChanged' };
      }
      holdRelease = sync.hold();

      return await sync.runGenericExclusive(
        () => (isSessionLive() ? null : 'notConnected'),
        async () => {
          if (!isSessionLive()) return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'notConnected' };
          if (device.activeProfile !== profile) {
            return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'profileChanged' };
          }
          const pre = checkGlobalPreconditions(true);
          if (pre !== null) return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: pre };

          const step1 = await readAllProfileKeys(startTransport, profile, isSessionLive);
          if (!step1.ok) {
            if (step1.kind === 'profileChanged') {
              await device.profileChangedOnKeyboard(step1.realProfile, 0, profile);
              return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'profileChanged' };
            }
            if (step1.kind === 'notConnected') {
              return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'notConnected' };
            }
            return {
              ok: false,
              saved: [],
              notSaved: allIds,
              leftOut: [],
              reason: {
                reported: false,
                text: readErrorText(step1.err),
                source: step1.err instanceof TransportTimeoutError ? 'timeout' : 'other',
              },
            };
          }

          const stepUm = perf.genericStepUm()!;
          const recordCells = mkbw.switchRecord;
          const sorted = [...entries].sort((a, b) => a.id - b.id);
          const runKeys: PlannedRunKey[] = [];
          const leftOut: GenericSwitchLeftOut[] = [];

          for (const item of sorted) {
            const k = device.keys[item.id];
            const cur = k ? step1.byId.get(item.id) : undefined;
            if (!k || !cur) {
              leftOut.push({ id: item.id, why: 'unread' });
              continue;
            }
            const expectedLeftBehind = dir === 'undo' ? item.afterTriple : item.beforeTriple;
            const targetTriple = dir === 'undo' ? item.beforeTriple : item.afterTriple;
            const targetEdit = dir === 'undo' ? item.beforeEdit : item.afterEdit;
            const targetAssign = dir === 'undo' ? item.assignBefore : item.assignAfter;

            // Skip any key whose present triple or id is not what the history entry left behind.
            if (cur.axisV2Id !== expectedLeftBehind.axisV2Id) {
              leftOut.push({ id: item.id, why: 'idChanged' });
              continue;
            }
            if (
              cur.axisRangeMax !== expectedLeftBehind.rangeUm
              || cur.axisCoefficient !== expectedLeftBehind.coefficient
            ) {
              leftOut.push({ id: item.id, why: 'changed' });
              continue;
            }
            if (!isValidFwTriple(cur)) {
              leftOut.push({ id: item.id, why: 'badTriple' });
              continue;
            }
            if (!isKnownMode(cur.mode)) {
              leftOut.push({ id: item.id, why: 'mode' });
              continue;
            }

            const cell = `${k.row},${k.col}`;
            const rec = recordCells[switchCellKey(profile, cell)];
            const matchesRecordedFirst = rec !== undefined
              && rec.id === targetTriple.axisV2Id
              && rec.first.r === targetTriple.rangeUm
              && rec.first.c === targetTriple.coefficient;
            const origin: 'first' | 'list' = matchesRecordedFirst ? 'first' : 'list';

            // Fit targetEdit safely to targetTriple.rangeUm (already-fitting distances are untouched).
            const candidate: Performance = { ...cur, ...targetEdit };
            const fitted = fitPerfToRange(candidate, targetTriple.rangeUm, stepUm);

            runKeys.push({
              id: item.id,
              from: { axisV2Id: cur.axisV2Id, rangeUm: cur.axisRangeMax, coefficient: cur.axisCoefficient },
              to: { axisV2Id: cur.axisV2Id, rangeUm: targetTriple.rangeUm, coefficient: targetTriple.coefficient },
              origin,
              expectedBefore: cur,
              afterEdit: pickEdit(fitted.value),
              assignBefore: perf.assignments[item.id] ?? null,
              assignAfter: targetAssign,
            });
          }

          if (runKeys.length === 0) {
            return { ok: false, saved: [], notSaved: [], leftOut, refusal: 'noKeys' };
          }

          return executeSwitchOperation({
            startTransport,
            startConn: entryConn,
            profile,
            isSessionLive,
            step1ReadsById: step1.byId,
            step1ReadsByCell: step1.byCell,
            runKeys,
            replaced: false,
            pushHistory: false,
            leftOut,
          });
        },
      );
    } catch (err) {
      if (!isSessionLive() || (err instanceof Error && err.message === 'notConnected')) {
        return { ok: false, saved: [], notSaved: allIds, leftOut: [], refusal: 'notConnected' };
      }
      return {
        ok: false,
        saved: [],
        notSaved: allIds,
        leftOut: [],
        reason: { reported: false, text: readErrorText(err), source: 'other' },
      };
    } finally {
      startTransport.disarmSwitchTarget();
      holdRelease?.();
      resumeHistory();
      releaseSwitchOp();
    }
  }

  async function runReplayWithToast(
    entries: readonly GenericSwitchHistoryKey[],
    profile: number,
    entryConn: number,
    dir: 'undo' | 'redo',
  ): Promise<GenericSwitchApplyResult> {
    const res = await replayHistory(entries, profile, entryConn, dir);
    // A stop has shown its own toast, with the way to the recovery card.
    const told = !res.ok && res.reason?.reported === true;
    if (device.connection === entryConn && !told && (!res.ok || (res.leftOut && res.leftOut.length > 0))) {
      const stopped = mkbw.boardStop !== null || mkbw.sessionStop !== null;
      const out = switchOpText(res, {
        kind: dir,
        boardName: device.displayName,
        switchKind: device.switchKind,
        stopped,
      });
      if (out.text) {
        useToast().show(
          out.text,
          res.ok ? 'warn' : 'error',
          undefined,
          out.showRecovery ? recoveryToastAction() : undefined,
        );
      }
    }
    return res;
  }

  /** Awaits the most recent undo/redo switch replay (if any) and returns its result. */
  async function waitForSwitchReplay(): Promise<GenericSwitchApplyResult | null> {
    if (!lastReplay) return null;
    return await lastReplay;
  }

  return {
    planGenericSwitch,
    applyGenericSwitch,
    waitForSwitchReplay,
  };
});
