// MKB-W RG11 — Profile-poll stress with writes enabled across every write mock (DESIGN §16.3 RG11).
//
// Write mocks covered (`WRITE_MOCK_NAMES` from src/protocol/mockGeneric.ts):
//   - g60, g75, gtwin, g12, gmax: all 9 write kinds (`ALL_WRITE_KINDS`) + backup + baseline restore + F4 quirk run.
//   - godd: E1–E7 pass and writes enable, but profileCount === 6 (outside 1–4) and truncated lighting (16 areas)
//     disable the 8 profile-tagged kinds (`lightBase`, `palette`, `ledPage`, `keymap`, `perf`, `advanced`,
//     `profileSelect`, `profileName`); only `rgbSleep` is writable. Runs backup + `rgbSleep` batch + baseline restore.
//     F4 does not apply on `godd` (no profile-tagged writes, and `watchKeyboardProfile` does not start when
//     `02 03 01` is not read at init).
//
// Generic mocks excluded (from `ALL_GENERIC_MOCK_NAMES`):
//   - gmiss: E4 fails (row 3 `03 05` missing; `02 03 01` unanswered, no poll); read-only by design.
//   - gsilent: refused at connect after 3 read timeouts (`error.protocolUnknown`).
//   - gv3: refused at connect at G1 (`55 aa` non-v2 reply, `error.protocolUnknown`).
//   - gproto2: refused at connect at G4 (protocol 2.0.0.0, `error.protocolVersion`).
//   - gboot: refused at connect at G2 (run mode 255 non-AE64 bootloader, `error.bootOther`).
//   - gff80: refused at connect at G0 (wireless receiver collection FF80, `error.receiver`).
//   - gspoof, gspoofPro: non-AE64 PIDs spoofing AE64 Max/Pro board IDs for S1/R1/R3/N4 isolation tests,
//     not part of `WRITE_MOCK_NAMES` (§15, §16.3).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  GenericMockTransport,
  LED_MATRIX_COLS,
  LED_RECORDS_PER_PACKET,
  SAVE_GROUP,
} from '../src/protocol';
import type { Performance } from '../src/protocol';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import type { WriteMockName } from '../src/protocol/mockGeneric';
import { mmToUm } from '../src/protocol/codec';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import { PROFILE_POLL_MS, useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { useLightingStore } from '../src/stores/lighting';
import { useKeymapStore } from '../src/stores/keymap';
import { usePerformanceStore } from '../src/stores/performance';
import { DKS_FULL_HOLD, dksHostEligible, useAdvancedStore } from '../src/stores/advanced';
import type { DksAssignment } from '../src/stores/advanced';
import { useSettingsStore } from '../src/stores/settings';
import { ALL_WRITE_KINDS, perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import type { SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { isProfilePoll } from './helpers/profilePoll';
import { createPiniaTracker } from './helpers/stopProfilePoll';

const LATENCY_MS = 2;
const pinias = createPiniaTracker();

const isCommitFrame = (req: readonly number[]): boolean => req[0] === 0x02 && req[1] === 0x02;
const isNonCommitWrite = (req: readonly number[]): boolean => isWriteCommand(req) && !isCommitFrame(req);
const isLayer0Read = (req: readonly number[]): boolean => req[0] === 0x03 && req[1] === 0x01 && req[2] === 0x00;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function countPollsInSlice(mock: GenericMockTransport, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i++) {
    if (isProfilePoll(mock.frameLog[i].req)) n++;
  }
  return n;
}

/**
 * Exclusive backup/facts read (`readProfileBackupFromTransport`):
 * Reads `03 05 0..5` first, then (on 1–4 profile boards) Step 2's single `02 03 01`, then all profile reads
 * (`02 0D 01`, `02 08 00`, `05 01`/`05 03`, `03 01`, `04 01`, `06 01`, `02 03 03`), then closing `02 03 01`.
 * Strictly between `firstNonPoll` (`03 05 00`) and `lastNonPoll` (`02 03 03`), only Step 2's single `02 03 01`
 * immediately after `03 05 05` is allowed on profile-capable mocks (0 on `godd`).
 */
function assertNoPollInsideExclusiveRead(
  mock: GenericMockTransport,
  start: number,
  end: number,
  hasProfileRead: boolean,
  label: string,
): void {
  const slice = mock.frameLog.slice(start, end);
  let first = -1;
  let last = -1;
  for (let i = 0; i < slice.length; i++) {
    if (!isProfilePoll(slice[i].req)) {
      if (first === -1) first = i;
      last = i;
    }
  }
  expect(first, `${label}: expected non-poll frames`).toBeGreaterThanOrEqual(0);
  expect(last, `${label}: expected multiple non-poll frames`).toBeGreaterThan(first);

  const innerPollIndices: number[] = [];
  for (let i = first + 1; i < last; i++) {
    if (isProfilePoll(slice[i].req)) innerPollIndices.push(i);
  }
  if (!hasProfileRead) {
    expect(innerPollIndices, `${label}: poll frame landed inside exclusive read`).toHaveLength(0);
    return;
  }
  // MODE-3 §14.5.1: inside an answering board's exclusive backup/facts read, strictly between `03 05 00` and
  // `02 03 03`, only Step 2's `02 03 01` (right after `03 05 05`) and the opening `02 04 01` (right before the
  // first `03 01`) may appear; zero idle poll frames may land anywhere inside.
  expect(innerPollIndices, `${label}: unexpected poll frame(s) inside exclusive backup/facts read`).toHaveLength(2);
  const step2Idx = innerPollIndices[0];
  expect(slice[step2Idx].req.slice(0, 3), `${label}: first inner read must be 02 03 01`).toEqual([0x02, 0x03, 0x01]);
  expect(slice[step2Idx - 1].req.slice(0, 3), `${label}: 02 03 01 not at Step 2 after 03 05 05`).toEqual([0x03, 0x05, 0x05]);
  const modeIdx = innerPollIndices[1];
  expect(slice[modeIdx].req.slice(0, 3), `${label}: second inner read must be MODE-3 opening 02 04 01`).toEqual([0x02, 0x04, 0x01]);
  expect(slice[modeIdx + 1].req.slice(0, 2), `${label}: 02 04 01 not right before first 03 01`).toEqual([0x03, 0x01]);
}

/**
 * Profile-tagged on-commit batch (`lightBase`, `palette`, `ledPage`, `keymap`, `perf`, `advanced`):
 * Between `firstWrite` and `lastCommit`, `runGenericBatch` legitimately sends only Step 4's single `02 03 01`
 * immediately before `firstCommit`. Zero poll frames may appear between writes/read-backs, between commits,
 * or as extra `02 03 01` frames before commit.
 */
function assertNoPollInsideOnCommitBatch(mock: GenericMockTransport, start: number, end: number, label: string): void {
  const slice = mock.frameLog.slice(start, end);
  const firstWrite = slice.findIndex((e) => isNonCommitWrite(e.req));
  const firstCommit = slice.findIndex((e) => isCommitFrame(e.req));
  let lastCommit = -1;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (isCommitFrame(slice[i].req)) { lastCommit = i; break; }
  }
  expect(firstWrite, `${label}: missing write frame`).toBeGreaterThanOrEqual(0);
  expect(firstCommit, `${label}: missing commit frame`).toBeGreaterThan(firstWrite);
  expect(lastCommit, `${label}: invalid commit span`).toBeGreaterThanOrEqual(firstCommit);

  let lastNonPollBeforeCommit = -1;
  for (let i = firstCommit - 1; i >= firstWrite; i--) {
    if (!isProfilePoll(slice[i].req)) { lastNonPollBeforeCommit = i; break; }
  }
  expect(lastNonPollBeforeCommit, `${label}: missing read-back before commit`).toBeGreaterThan(firstWrite);

  const pollsInWriteReadBack = slice.slice(firstWrite, lastNonPollBeforeCommit + 1).filter((e) => isProfilePoll(e.req));
  expect(pollsInWriteReadBack, `${label}: poll frame landed between write and read-back`).toHaveLength(0);

  // Between the last read-back and the first commit, ONLY Step 4's single `02 03 01` is allowed.
  const step4Polls = slice.slice(lastNonPollBeforeCommit + 1, firstCommit).filter((e) => isProfilePoll(e.req));
  expect(step4Polls, `${label}: expected exactly Step 4's single 02 03 01 before commit`).toHaveLength(1);

  const pollsBetweenCommits = slice.slice(firstCommit, lastCommit + 1).filter((e) => isProfilePoll(e.req));
  expect(pollsBetweenCommits, `${label}: poll frame landed between commits`).toHaveLength(0);
}

/** `atOnce` non-select batch (`rgbSleep`, `profileName`): zero `02 03 01` anywhere between write and verify read-back. */
function assertNoPollInsideAtOnceBatch(
  mock: GenericMockTransport,
  start: number,
  end: number,
  isWrite: (req: readonly number[]) => boolean,
  isReadBack: (req: readonly number[]) => boolean,
  label: string,
): void {
  const slice = mock.frameLog.slice(start, end);
  const firstWrite = slice.findIndex((e) => isWrite(e.req));
  let lastReadBack = -1;
  for (let i = slice.length - 1; i > firstWrite; i--) {
    if (isReadBack(slice[i].req)) { lastReadBack = i; break; }
  }
  expect(firstWrite, `${label}: missing write frame`).toBeGreaterThanOrEqual(0);
  expect(lastReadBack, `${label}: missing read-back frame`).toBeGreaterThan(firstWrite);
  const innerPolls = slice.slice(firstWrite, lastReadBack + 1).filter((e) => isProfilePoll(e.req));
  expect(innerPolls, `${label}: poll frame landed inside atOnce batch`).toHaveLength(0);
}

/** `profileSelect` (`device.switchProfile`): `02 03 02`, then exactly 1 verify `02 03 01`, then contiguous `layer0` reads. */
function assertNoPollInsideProfileSelect(mock: GenericMockTransport, start: number, end: number, label: string): void {
  const slice = mock.frameLog.slice(start, end);
  const firstWrite = slice.findIndex((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x02);
  const firstLayer0 = slice.findIndex((e, i) => i > firstWrite && isLayer0Read(e.req));
  let lastLayer0 = -1;
  for (let i = slice.length - 1; i >= firstLayer0 && firstLayer0 >= 0; i--) {
    if (isLayer0Read(slice[i].req)) { lastLayer0 = i; break; }
  }
  expect(firstWrite, `${label}: missing 02 03 02 frame`).toBeGreaterThanOrEqual(0);
  expect(firstLayer0, `${label}: missing layer0 reads`).toBeGreaterThan(firstWrite);
  expect(lastLayer0, `${label}: invalid layer0 span`).toBeGreaterThanOrEqual(firstLayer0);

  const verifyPolls = slice.slice(firstWrite + 1, firstLayer0).filter((e) => isProfilePoll(e.req));
  expect(verifyPolls, `${label}: expected only profileSelect verify 02 03 01 before layer0`).toHaveLength(1);

  const layer0Polls = slice.slice(firstLayer0, lastLayer0 + 1).filter((e) => isProfilePoll(e.req));
  expect(layer0Polls, `${label}: poll frame landed inside layer0 read`).toHaveLength(0);
}

/**
 * Baseline restore (`mkbw.restoreFromBaseline(0)`):
 * - On `godd` (`hasProfilePhases = false`): restores `rgbSleep` only; zero `02 03 01` strictly between first and last non-poll frame.
 * - On 4-profile mocks (`hasProfilePhases = true`, restoring profile 0 while on profile 1):
 *   strictly between Phase 1's `02 03 02` (`firstNonPoll`) and Step 12's last non-poll read (`lastNonPoll`),
 *   restore legitimately sends exactly 10 `02 03 01` frames:
 *   1 Phase-1 verify + 2 Step-8 readRestoreProfile + 3 Plan-A (Step 1/4/6) + 3 Plan-B (Step 1/4/6) + 1 Step-12 start.
 *   Any profile poll leaking inside any phase or between phases pushes this count > 10 and/or lands inside a read/write span.
 */
function assertNoPollInsideRestore(
  mock: GenericMockTransport,
  start: number,
  end: number,
  hasProfilePhases: boolean,
  label: string,
): void {
  const slice = mock.frameLog.slice(start, end);
  // Exclude any trailing `03 05` frame that `runRestore`'s finally queued for post-restore `runCase3FactsRead`
  // (`restoreFromBaseline` itself reads `layoutRowsHex` from `connFacts` and sends no `03 05`).
  const isLayoutStyle = (req: readonly number[]): boolean => req[0] === 0x03 && req[1] === 0x05;
  let firstNonPoll = -1;
  let lastNonPoll = -1;
  for (let i = 0; i < slice.length; i++) {
    if (!isProfilePoll(slice[i].req) && !isLayoutStyle(slice[i].req)) {
      if (firstNonPoll === -1) firstNonPoll = i;
      lastNonPoll = i;
    }
  }
  expect(firstNonPoll, `${label}: expected non-poll frames`).toBeGreaterThanOrEqual(0);
  expect(lastNonPoll, `${label}: expected multiple non-poll frames`).toBeGreaterThan(firstNonPoll);

  const innerPolls = slice.slice(firstNonPoll + 1, lastNonPoll).filter((e) => isProfilePoll(e.req));
  if (!hasProfilePhases) {
    expect(innerPolls, `${label}: poll frame landed inside rgbSleep-only restore`).toHaveLength(0);
    return;
  }

  // Exact structural check across all phases of restoreFromBaseline(0) from profile 1:
  // - 10 `02 03 01` frames (Phase-1 verify + 2 Step-8 + 3 Plan-A + 3 Plan-B + 1 Step-12 start)
  // - 5 `02 04 01` frames (MODE-3 §14.12.1: 2 in Plan A's read + 2 in Plan A's batch [Step 1, Step 6b] + 1 before Step 12's 03 01;
  //   Step 1's start 02 04 01 sits before firstNonPoll and Step 12's closing 02 04 01 sits after lastNonPoll).
  expect(slice[firstNonPoll].req.slice(0, 4), `${label}: expected Phase 1 select 02 03 02 00`).toEqual([0x02, 0x03, 0x02, 0x00]);
  const innerProfileReads = innerPolls.filter((e) => e.req[1] === 0x03 && e.req[2] === 0x01);
  const innerModeReads = innerPolls.filter((e) => e.req[1] === 0x04 && e.req[2] === 0x01);
  expect(innerProfileReads, `${label}: extra 02 03 01 poll frame(s) landed inside restore`).toHaveLength(10);
  expect(innerModeReads, `${label}: expected exactly 5 MODE-3 02 04 01 frames inside restore`).toHaveLength(5);

  // Also check Step 11 (`02 0D 00` -> `02 0D 01`) has zero poll frames inside it.
  const rgbWrite = slice.findIndex((e, i) => i > firstNonPoll && e.req[0] === 0x02 && e.req[1] === 0x0d && e.req[2] === 0x00);
  const rgbRead = slice.findIndex((e, i) => i > rgbWrite && e.req[0] === 0x02 && e.req[1] === 0x0d && e.req[2] === 0x01);
  expect(rgbWrite, `${label}: missing Step 11 rgbSleep write`).toBeGreaterThan(firstNonPoll);
  expect(rgbRead, `${label}: missing Step 11 rgbSleep read-back`).toBeGreaterThan(rgbWrite);
  expect(
    slice.slice(rgbWrite, rgbRead + 1).filter((e) => isProfilePoll(e.req)),
    `${label}: poll frame landed inside Step 11 rgbSleep`,
  ).toHaveLength(0);
}

/** F4 Step-4 stop batch: zero commits, zero poll frames between write and read-back or inside `layer0` reload. */
function assertNoPollInsideF4Batch(mock: GenericMockTransport, start: number, end: number, label: string): void {
  const slice = mock.frameLog.slice(start, end);
  expect(slice.filter((e) => isCommitFrame(e.req)), `${label}: must not commit into wrong profile`).toHaveLength(0);

  const firstWrite = slice.findIndex((e) => e.req[0] === 0x04 && e.req[1] === 0x02);
  const readBack = slice.findIndex((e, i) => i > firstWrite && e.req[0] === 0x04 && e.req[1] === 0x01);
  const firstLayer0 = slice.findIndex((e, i) => i > readBack && isLayer0Read(e.req));
  let lastLayer0 = -1;
  for (let i = slice.length - 1; i >= firstLayer0 && firstLayer0 >= 0; i--) {
    if (isLayer0Read(slice[i].req)) { lastLayer0 = i; break; }
  }

  expect(firstWrite, `${label}: missing 04 02 write`).toBeGreaterThanOrEqual(0);
  expect(readBack, `${label}: missing 04 01 read-back`).toBeGreaterThan(firstWrite);
  expect(firstLayer0, `${label}: missing layer0 reload after F4`).toBeGreaterThan(readBack);

  expect(
    slice.slice(firstWrite, readBack + 1).filter((e) => isProfilePoll(e.req)),
    `${label}: poll frame landed between F4 write and read-back`,
  ).toHaveLength(0);
  // Step 4's `02 03 01` (detected profile 1) + WR8b's `02 03 01` before `readLayer0`.
  expect(
    slice.slice(readBack + 1, firstLayer0).filter((e) => isProfilePoll(e.req)),
    `${label}: unexpected poll frames between F4 read-back and layer0`,
  ).toHaveLength(2);
  expect(
    slice.slice(firstLayer0, lastLayer0 + 1).filter((e) => isProfilePoll(e.req)),
    `${label}: poll frame landed inside F4 layer0 reload`,
  ).toHaveLength(0);
}

function makePerfJob(row: number, col: number, before: Performance, nextPress: number, profile = 0): SyncJob {
  const next: Performance = { ...before, normalPress: nextPress, normalRelease: nextPress };
  return {
    key: `rg11:perf:${profile}:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: `Travel ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: async (t) => { await t.setPerformance({ row, col }, next); },
    verify: async (t) => perfRecordEqual(await t.getPerformance({ row, col }), next),
  };
}

beforeEach(() => {
  // Real timers only and document visible: the idle profile poll must stay live throughout RG11.
  vi.useRealTimers();
  expect(document.visibilityState).not.toBe('hidden');
  installLocks();
  localStorage.clear();
  setLocale('vi');
  clearToasts();
  pinias.freshPinia();
});

afterEach(async () => {
  await pinias.disconnectAll();
  vi.restoreAllMocks();
  removeLocks();
  clearToasts();
  localStorage.clear();
  setLocale('vi');
});

describe.each(WRITE_MOCK_NAMES)('RG11 poll stress [%s]', (mockName: WriteMockName) => {
  const isOdd = mockName === 'godd';
  const title = isOdd
    ? 'backup, rgbSleep batch (skips 8 profile-tagged kinds: profileCount=6 & truncated lighting), and baseline restore with no poll frame inside any batch'
    : 'backup, all 9 write kinds, baseline restore, and F4 switchProfileAt quirk run with no poll frame inside any batch';

  it(title, async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const history = useHistoryStore();
    const lighting = useLightingStore();
    const keymap = useKeymapStore();
    const perf = usePerformanceStore();
    const adv = useAdvancedStore();
    const settings = useSettingsStore();

    // 1. Connect with real latency and live idle profile poll.
    await device.connectGenericMock(mockName, { latencyMs: LATENCY_MS });
    expect(device.connected).toBe(true);
    expect(device.support).toBe('generic');
    const mock = device.transport as GenericMockTransport;
    const initFrames = mock.frameLog.length;

    // 2. Auto-on backup read + automatic grant (DESIGN v6.49 P1).
    const backupStart = mock.frameLog.length;
    const mkbw = useMkbwStore();
    const { baseline: backup } = await waitForAutoWrites(mkbw);
    const backupEnd = mock.frameLog.length;
    const backupFrames = backupEnd - backupStart;
    assertNoPollInsideExclusiveRead(mock, backupStart, backupEnd, !isOdd, `${mockName}/backup`);

    expect(mkbw.writesActive).toBe(true);
    clearToasts();

    let betweenBatchPolls = 0;

    if (isOdd) {
      // godd: only `rgbSleep` passes featureChecks; all 8 profile-tagged kinds are disabled by design.
      const skippedKinds = ALL_WRITE_KINDS.filter((k) => k !== 'rgbSleep');
      for (const k of skippedKinds) {
        expect(mkbw.featureChecks[k].ok, `godd ${k} should fail featureChecks`).toBe(false);
        expect(mkbw.canWriteKind(k), `godd canWriteKind(${k}) should be false`).toBe(false);
      }
      expect(mkbw.canWriteKind('rgbSleep')).toBe(true);

      // 3. rgbSleep batch through settings store.
      const idleStart = mock.frameLog.length;
      await settings.load();
      await sleep(50);
      betweenBatchPolls += countPollsInSlice(mock, idleStart, mock.frameLog.length);

      const origSleep = settings.rgbSleep;
      const nextSleep = origSleep === 25 ? 35 : 25;
      const rgbStart = mock.frameLog.length;
      settings.setRgbSleep(nextSleep);
      await sync.flush();
      const rgbEnd = mock.frameLog.length;
      assertNoPollInsideAtOnceBatch(
        mock,
        rgbStart,
        rgbEnd,
        (r) => r[0] === 0x02 && r[1] === 0x0d && r[2] === 0x00,
        (r) => r[0] === 0x02 && r[1] === 0x0d && r[2] === 0x01,
        `${mockName}/rgbSleep`,
      );
      expect(await mock.getRgbSleep()).toBe(nextSleep);
      expect(mkbw.journal).toEqual([]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();

      // 4. Baseline restore (restores rgbSleep only).
      const restoreStart = mock.frameLog.length;
      const restoreRes = await mkbw.restoreFromBaseline(0);
      const restoreEnd = mock.frameLog.length;
      expect(restoreRes.ok, restoreRes.message).toBe(true);
      assertNoPollInsideRestore(mock, restoreStart, restoreEnd, false, `${mockName}/restore`);
      expect(await mock.getRgbSleep()).toBe(origSleep);
      expect(mkbw.journal).toEqual([]);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();

      await device.disconnect({ flush: false });
      return;
    }

    // All 9 write kinds must pass featureChecks on g60, g75, gtwin, g12, gmax.
    for (const k of ALL_WRITE_KINDS) {
      expect(mkbw.canWriteKind(k), `${mockName}: expected canWriteKind(${k}) === true`).toBe(true);
    }

    // Idle gap + non-exclusive load gives the live profile poll opportunities between batches.
    const load1Start = mock.frameLog.length;
    await sleep(50);
    await lighting.load();
    betweenBatchPolls += countPollsInSlice(mock, load1Start, mock.frameLog.length);

    // 3a. lightBase
    const nextBrightness = lighting.area0Base.brightness === 55 ? 70 : 55;
    const lbStart = mock.frameLog.length;
    lighting.applyBase(0, { brightness: nextBrightness }, 'RG11 lightBase');
    await sync.flush();
    const lbEnd = mock.frameLog.length;
    assertNoPollInsideOnCommitBatch(mock, lbStart, lbEnd, `${mockName}/lightBase`);
    expect((await mock.getLightingBase(0)).brightness).toBe(nextBrightness);
    expect(mkbw.journal).toEqual([]);

    // 3b. palette
    const palColor = { r: 12, g: 34, b: 56 };
    const palStart = mock.frameLog.length;
    lighting.applyPaletteColor(0, 1, palColor, 'RG11 palette');
    await sync.flush();
    const palEnd = mock.frameLog.length;
    assertNoPollInsideOnCommitBatch(mock, palStart, palEnd, `${mockName}/palette`);
    const palAfter = await mock.getPalette(0);
    expect({ r: palAfter[1].r, g: palAfter[1].g, b: palAfter[1].b }).toEqual(palColor);
    expect(mkbw.journal).toEqual([]);

    // 3c. ledPage
    const ledKey = device.keys.find((k) => k.row === 1 && k.col === 0) ?? device.keys[0];
    const ledColor = { r: 90, g: 120, b: 150 };
    const ledStart = mock.frameLog.length;
    lighting.applyKeyColors([ledKey.id], ledColor, 'RG11 ledPage');
    await sync.flush();
    const ledEnd = mock.frameLog.length;
    assertNoPollInsideOnCommitBatch(mock, ledStart, ledEnd, `${mockName}/ledPage`);
    const ledIdx = ledKey.row * LED_MATRIX_COLS + ledKey.col;
    const ledPage = Math.floor(ledIdx / LED_RECORDS_PER_PACKET);
    const ledMatrixAfter = await mock.readLedMatrix(0, [ledPage]);
    expect(ledMatrixAfter[ledIdx]).toEqual({ ...ledColor, custom: true });
    expect(mkbw.journal).toEqual([]);

    // 3d. keymap
    const load2Start = mock.frameLog.length;
    await keymap.load();
    betweenBatchPolls += countPollsInSlice(mock, load2Start, mock.frameLog.length);

    const kmKey = device.keys.find((k) => dksHostEligible(device.layer0[k.id])) ?? device.keys[0];
    const origKmCode = keymap.values[0][kmKey.id];
    const nextKmCode = origKmCode === 0x04 ? 0x05 : 0x04;
    const kmStart = mock.frameLog.length;
    keymap.applyKeycode([kmKey.id], nextKmCode);
    await sync.flush();
    const kmEnd = mock.frameLog.length;
    assertNoPollInsideOnCommitBatch(mock, kmStart, kmEnd, `${mockName}/keymap`);
    expect(await mock.getKeycode(kmKey, 0)).toBe(nextKmCode);
    expect(mkbw.journal).toEqual([]);

    // 3e. perf (4 keys so the batch spans multiple frames under real latency)
    const load3Start = mock.frameLog.length;
    await perf.load();
    betweenBatchPolls += countPollsInSlice(mock, load3Start, mock.frameLog.length);

    const perfKeys = device.keys.slice(0, 4);
    const expectedPressById = new Map<number, number>();
    for (const k of perfKeys) {
      const cur = perf.values[k.id];
      expectedPressById.set(k.id, mmToUm(cur.normalPress) === 1500 ? 1.8 : 1.5);
    }
    const perfStart = mock.frameLog.length;
    expect(
      perf.apply(perfKeys.map((k) => k.id), (p) => {
        const next = mmToUm(p.normalPress) === 1500 ? 1.8 : 1.5;
        return { normalPress: next };
      }, 'RG11 perf'),
    ).toBe(perfKeys.length);
    await sync.flush();
    const perfEnd = mock.frameLog.length;
    assertNoPollInsideOnCommitBatch(mock, perfStart, perfEnd, `${mockName}/perf`);
    for (const k of perfKeys) {
      const got = await mock.getPerformance(k);
      expect(mmToUm(got.normalPress)).toBe(mmToUm(expectedPressById.get(k.id)!));
    }
    expect(mkbw.journal).toEqual([]);

    // 3f. advanced (DKS on an eligible key not touched by keymap)
    const load4Start = mock.frameLog.length;
    await adv.load();
    betweenBatchPolls += countPollsInSlice(mock, load4Start, mock.frameLog.length);

    const advKey = device.keys.find(
      (k) => k.id !== kmKey.id
        && dksHostEligible(device.layer0[k.id])
        && adv.records[k.id]?.type === 'NONE'
        && !mkbw.isAdvancedKeyReadOnly(k.row, k.col),
    );
    expect(advKey, `${mockName}: expected an eligible unused DKS host key`).toBeDefined();
    const dks: DksAssignment = {
      type: 'DKS',
      keys: [advKey!.id],
      keycodes: [0x04, 0, 0, 0],
      travels: [DKS_FULL_HOLD, 0, 0, 0],
      dbs: [1.5, 3.0],
    };
    const advStart = mock.frameLog.length;
    await adv.save(dks);
    const advEnd = mock.frameLog.length;
    assertNoPollInsideOnCommitBatch(mock, advStart, advEnd, `${mockName}/advanced`);
    expect((await mock.getAdvanced(advKey!)).type).toBe('DKS');
    expect(mkbw.journal).toEqual([]);

    // 3g. profileName
    const origName = device.profileNames[0];
    const nextName = 'RG11 Profile';
    const nameStart = mock.frameLog.length;
    await device.renameProfile(0, nextName);
    const nameEnd = mock.frameLog.length;
    assertNoPollInsideAtOnceBatch(
      mock,
      nameStart,
      nameEnd,
      (r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x04,
      (r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x03,
      `${mockName}/profileName`,
    );
    expect(await mock.getProfileName(0)).toBe(nextName);
    expect(mkbw.journal).toEqual([]);

    // 3h. rgbSleep
    const load5Start = mock.frameLog.length;
    await settings.load();
    await sleep(50);
    betweenBatchPolls += countPollsInSlice(mock, load5Start, mock.frameLog.length);

    const origSleep = settings.rgbSleep;
    const nextSleep = origSleep === 25 ? 35 : 25;
    const rgbStart = mock.frameLog.length;
    settings.setRgbSleep(nextSleep);
    await sync.flush();
    const rgbEnd = mock.frameLog.length;
    assertNoPollInsideAtOnceBatch(
      mock,
      rgbStart,
      rgbEnd,
      (r) => r[0] === 0x02 && r[1] === 0x0d && r[2] === 0x00,
      (r) => r[0] === 0x02 && r[1] === 0x0d && r[2] === 0x01,
      `${mockName}/rgbSleep`,
    );
    expect(await mock.getRgbSleep()).toBe(nextSleep);
    expect(mkbw.journal).toEqual([]);

    // 3i. profileSelect (0 -> 1; wait for profile 1's exclusive facts read cleanly before restore)
    const selStart = mock.frameLog.length;
    await device.switchProfile(1);
    const selEnd = mock.frameLog.length;
    assertNoPollInsideProfileSelect(mock, selStart, selEnd, `${mockName}/profileSelect`);
    expect(device.activeProfile).toBe(1);
    expect(mkbw.journal).toEqual([]);

    const facts1Start = selEnd;
    await mkbw.waitForFactsRead();
    const facts1End = mock.frameLog.length;
    if (facts1End > facts1Start) {
      assertNoPollInsideExclusiveRead(mock, facts1Start, facts1End, true, `${mockName}/factsRead-p1`);
    }

    // 4. Baseline restore of profile 0 (runs Phase 1 select 1->0, Plan A, Plan B, RGB sleep, verify).
    const restoreStart = mock.frameLog.length;
    const restoreRes = await mkbw.restoreFromBaseline(0);
    const restoreEnd = mock.frameLog.length;
    expect(restoreRes.ok, restoreRes.message).toBe(true);
    assertNoPollInsideRestore(mock, restoreStart, restoreEnd, true, `${mockName}/restore`);
    expect(device.activeProfile).toBe(0);
    expect(history.canUndo).toBe(false);
    expect(mkbw.journal).toEqual([]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();

    // Wait for post-restore profile-0 facts read to settle before verification reads.
    await mkbw.waitForFactsRead();
    expect(await mock.getProfileName(0)).toBe(backup.name ?? origName);
    expect(await mock.getRgbSleep()).toBe(origSleep);
    expect((await mock.getLightingBase(0)).brightness).toBe(backup.lighting.areas[0].base.value.brightness);
    expect(await mock.getKeycode(kmKey, 0)).toBe(origKmCode);
    expect((await mock.getAdvanced(advKey!)).type).toBe('NONE');
    for (const k of perfKeys) {
      const origPerf = backup.perf[`${k.row},${k.col}`].value;
      expect(mmToUm((await mock.getPerformance(k)).normalPress)).toBe(mmToUm(origPerf.normalPress));
    }

    // Under the 40 ms stress copy, prove the idle profile poll actually fired between batches.
    if (PROFILE_POLL_MS <= 100) {
      // eslint-disable-next-line no-console
      console.info(`[RG11 ${mockName}] betweenBatchPolls=${betweenBatchPolls}`);
      expect(betweenBatchPolls, `${mockName}: expected live 40 ms profile poll frames between batches`).toBeGreaterThan(0);
    }

    await device.disconnect({ flush: false });

    // 5. F4 quirk run (`switchProfileAt` triggers right on Step 4's `02 03 01` after write + read-back).
    // Fresh Pinia + storage so init + backup + batch send the exact deterministic frame count
    // (`initFrames + backupFrames + 4`: Step 1 `02 03 01`, Step 2 `04 02`, Step 3 `04 01`, Step 4 `02 03 01`).
    localStorage.clear();
    clearToasts();
    pinias.freshPinia();
    const f4Device = useDeviceStore();
    const f4Sync = useSyncStore();
    const f4History = useHistoryStore();

    const switchProfileAt = initFrames + backupFrames + 4;
    await f4Device.connectGenericMock(mockName, { latencyMs: LATENCY_MS, quirks: { switchProfileAt } });
    const f4Mock = f4Device.transport as GenericMockTransport;
    const f4BackupStart = f4Mock.frameLog.length;
    const f4Mkbw = useMkbwStore();
    const { baseline: f4Backup } = await waitForAutoWrites(f4Mkbw);
    const f4BackupEnd = f4Mock.frameLog.length;
    assertNoPollInsideExclusiveRead(f4Mock, f4BackupStart, f4BackupEnd, true, `${mockName}/f4-backup`);

    expect(f4Mkbw.writesActive).toBe(true);
    clearToasts();
    f4History.push({ label: 'pre-f4', undo: () => undefined, redo: () => undefined });

    const f4Key = f4Device.keys[0];
    const f4PerfBefore = f4Backup.perf[`${f4Key.row},${f4Key.col}`].value;
    const f4NextPress = mmToUm(f4PerfBefore.normalPress) === 1500 ? 1.8 : 1.5;

    const f4Start = f4Mock.frameLog.length;
    f4Sync.enqueue(makePerfJob(f4Key.row, f4Key.col, f4PerfBefore, f4NextPress, 0));
    const expectedF4Text = tr('mkbw.stop.f4Toast', { n: 2 });
    await expect(f4Sync.flush()).rejects.toThrow(expectedF4Text);
    const f4End = f4Mock.frameLog.length;

    assertNoPollInsideF4Batch(f4Mock, f4Start, f4End, `${mockName}/f4-batch`);
    expect(f4Mkbw.sessionStop?.kind).toBe('f4');
    expect(f4Mkbw.boardStop).toBeNull();
    expect(f4Mkbw.writesActive).toBe(false);
    expect(f4Device.activeProfile).toBe(1);
    expect(f4Mkbw.journal).toHaveLength(1);
    expect(f4Mkbw.journal[0].state).toBe('stray');
    expect(f4Mkbw.journal[0].profile).toBe(0);
    expect(f4History.canUndo).toBe(false);

    const f4Toast = useToast().items.value.find((item) => item.text === expectedF4Text);
    expect(f4Toast, `${mockName}: missing F4 error toast`).toBeDefined();
    expect(f4Toast!.kind).toBe('error');

    // Follow-up write attempt after F4 session stop must send 0 write frames.
    const afterF4Idx = f4Mock.frameLog.length;
    f4Sync.enqueue(makePerfJob(f4Key.row, f4Key.col, f4PerfBefore, 2.2, 1));
    await f4Sync.flush().catch(() => undefined);
    expect(f4Mock.frameLog.slice(afterF4Idx).filter((e) => isWriteCommand(e.req))).toHaveLength(0);

    await f4Device.disconnect({ flush: false });
  }, 60_000);
});
