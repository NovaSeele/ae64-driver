// MKB-W Phase C4d — Generic keyboard RESTORE DRIVER & gates store suite
// Covers DESIGN MKB v6.44b §14.12, §14.13, §14.18, and §16.3 RG7 (cases 1–10, v6.21–v6.44b, MW7-1..MW7-34, MWR3, MWR4).
import { afterEach, beforeEach, describe, expect, it as vitestIt, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { watch } from 'vue';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  FAMILY, GenericMockTransport, LED_RECORDS_PER_PACKET, SAVE_GROUP, TransportTimeoutError,
  WRITE_DENYLIST, createGenericMock,
} from '../src/protocol';
import type {
  AdvancedRecord, Bytes, GenericMockName, GenericMockOptions, KeyPos, LedRecord, LightingBase,
  PaletteEntry, Performance, WriteDenyEntry,
} from '../src/protocol';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import type { WriteMockName } from '../src/protocol/mockGeneric';
import { NoEchoError, WritesDeniedError } from '../src/protocol/client';
import { encodeDks, encodePerformance, le16 } from '../src/protocol/codec';
import type { WriteKind } from '../src/protocol/genericWrite';
import { isWriteCommand } from '../src/protocol/safety';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { deniedText } from '../src/lib/deniedText';
import {
  compareAfterRestore, normalizeBackupSource, restoreLimitKey,
} from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import { useToast } from '../src/components/ui/toast';
import { isLayer0Ready } from '../src/data/proPresets';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { usePerformanceStore } from '../src/stores/performance';
import {
  MKBW_BACKUP_PREFIX, MKBW_RECORD_PREFIX, advancedRecordEqual, lightBaseEqual, paletteEqual,
  perfRecordEqual, useMkbwStore,
} from '../src/stores/mkbw';
import type { MkbwBackup, MkbwJournalEntry, MkbwRecord } from '../src/stores/mkbw';
import { ReportedError, isReported, useSyncStore } from '../src/stores/sync';
import type { GenericBatchHooks, SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

const hex2 = (b: number): string => (b & 0xff).toString(16).padStart(2, '0');
const toHex = (bytes: ArrayLike<number>, len = bytes.length): string =>
  Array.from({ length: Math.min(len, bytes.length) }, (_, i) => hex2(bytes[i])).join(' ');

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req).filter((f) => isWriteCommand(f));
}

function rawFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req);
}

let capturedGenericHooks: GenericBatchHooks | null = null;

function enqueuePastGate(sync: ReturnType<typeof useSyncStore>, job: SyncJob): void {
  if (!capturedGenericHooks) throw new Error('capturedGenericHooks not initialized');
  const orig = capturedGenericHooks.enqueueRefusal;
  capturedGenericHooks.enqueueRefusal = () => null;
  try {
    sync.enqueue(job);
  } finally {
    capturedGenericHooks.enqueueRefusal = orig;
  }
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const origSetHooks = sync.setGenericHooks.bind(sync);
  vi.spyOn(sync, 'setGenericHooks').mockImplementation((hooks: GenericBatchHooks) => {
    capturedGenericHooks = hooks;
    origSetHooks(hooks);
  });
  const mkbw = useMkbwStore();
  const history = useHistoryStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  const { baseline } = await waitForAutoWrites(mkbw);
  clearToasts();
  return { device, sync, mkbw, history, mock, backup: baseline };
}

/** Connect a pre-constructed GenericMockTransport through device.init via vi.mock-friendly path. */
async function reconnectMock(mock: GenericMockTransport) {
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const mod = await import('../src/protocol/mockGeneric');
  const spy = vi.spyOn(mod, 'createGenericMock').mockReturnValueOnce(mock);
  try {
    await device.connectGenericMock('g60', { latencyMs: 0 });
  } finally {
    spy.mockRestore();
  }
  return { device, sync, mkbw, mock };
}

/** Mutates every feature that `mkbw.featureChecks` allows on the connected mock, through `sync.runGenericBatch`. */
async function editAllAllowedKinds(
  device: ReturnType<typeof useDeviceStore>,
  sync: ReturnType<typeof useSyncStore>,
  mkbw: ReturnType<typeof useMkbwStore>,
  mock: GenericMockTransport,
): Promise<void> {
  const prof = device.activeProfile;
  const jobs: SyncJob[] = [];

  if (mkbw.canWriteProfileName(prof)) {
    const beforeName = await mock.getProfileName(prof);
    const nextName = 'EditedProf';
    jobs.push({
      key: `edit:name:${prof}`,
      kind: 'profileName',
      atOnce: true,
      profile: prof,
      label: 'tên profile',
      targets: [{ target: `profileName:${prof}`, before: beforeName }],
      write: async (t) => { await t.setProfileName(prof, nextName); },
      verify: async (t) => (await t.getProfileName(prof)) === nextName,
    });
  }

  if (mkbw.canWriteKind('lightBase')) {
    const beforeBase = await mock.getLightingBase(0);
    const nextBase: LightingBase = {
      ...beforeBase,
      brightness: beforeBase.brightness === 50 ? 75 : 50,
      speed: beforeBase.speed === 40 ? 60 : 40,
    };
    jobs.push({
      key: 'edit:lightBase:0',
      group: SAVE_GROUP.LIGHTING,
      profile: prof,
      kind: 'lightBase',
      label: 'cài đặt vùng đèn 1',
      targets: [{ target: 'lightBase:0', before: beforeBase }],
      write: async (t) => { await t.setLightingBase(nextBase); },
      verify: async (t) => lightBaseEqual(await t.getLightingBase(0), nextBase),
    });
  }

  if (mkbw.canWriteKind('palette')) {
    const beforePal = await mock.getPalette(0);
    const nextPal: PaletteEntry[] = beforePal.map((e, i) => (
      i === 0 ? { ...e, r: (e.r + 33) & 0xff, g: (e.g + 55) & 0xff, b: (e.b + 77) & 0xff } : { ...e }
    ));
    jobs.push({
      key: 'edit:palette:0',
      group: SAVE_GROUP.LIGHTING,
      profile: prof,
      kind: 'palette',
      label: 'bảng màu vùng đèn 1',
      targets: [{ target: 'palette:0', before: beforePal }],
      write: async (t) => { await t.setPalette(0, nextPal); },
      verify: async (t) => paletteEqual(await t.getPalette(0), nextPal),
    });
  }

  if (mkbw.canWriteLedArea(0)) {
    const full = await mock.readLedMatrix(0, [0]);
    const beforePage = full.slice(0, LED_RECORDS_PER_PACKET);
    const nextPage: LedRecord[] = beforePage.map((r, i) => (
      i === 0 ? { r: 12, g: 34, b: 56, custom: true } : { ...r }
    ));
    jobs.push({
      key: 'edit:ledPage:0,0',
      group: SAVE_GROUP.LIGHTING,
      profile: prof,
      kind: 'ledPage',
      label: 'màu từng phím vùng đèn 1, trang 1',
      targets: [{ target: 'ledPage:0,0', before: beforePage }],
      write: async (t) => { await (t as GenericMockTransport).writeLedPage(0, 0, nextPage); },
      verify: async (t) => {
        const after = (await t.readLedMatrix(0, [0])).slice(0, LED_RECORDS_PER_PACKET);
        return after[0].custom === true && after[0].r === 12 && after[0].g === 34 && after[0].b === 56;
      },
    });
  }

  const key0 = device.keys[0];
  const key1 = device.keys[1];
  if (mkbw.canWriteKind('keymap') && key0) {
    const beforeCode = await mock.getKeycode(key0, 0);
    const nextCode = beforeCode === 0x04 ? 0x05 : 0x04;
    jobs.push({
      key: `edit:keymap:0:${key0.row},${key0.col}`,
      group: SAVE_GROUP.LAYOUT,
      profile: prof,
      kind: 'keymap',
      label: 'keymap lớp 1',
      targets: [{ target: `keymap:0:${key0.row},${key0.col}`, before: beforeCode }],
      write: async (t) => { await t.setKeycode(key0, nextCode, 0); },
      verify: async (t) => (await t.getKeycode(key0, 0)) === nextCode,
    });
  }

  if (mkbw.canWriteKind('perf') && key0) {
    const beforePerf = await mock.getPerformance(key0);
    const nextPress = beforePerf.normalPress === 1.5 ? 1.8 : 1.5;
    const nextPerf: Performance = { ...beforePerf, normalPress: nextPress, normalRelease: nextPress };
    jobs.push({
      key: `edit:perf:${key0.row},${key0.col}`,
      group: SAVE_GROUP.PERFORMANCE,
      profile: prof,
      kind: 'perf',
      label: 'hành trình phím',
      targets: [{ target: `perf:${key0.row},${key0.col}`, before: beforePerf }],
      write: async (t) => { await t.setPerformance(key0, nextPerf); },
      verify: async (t) => perfRecordEqual(await t.getPerformance(key0), nextPerf),
    });
  }

  if (mkbw.canWriteKind('advanced') && key1 && !mkbw.isAdvancedKeyReadOnly(key1.row, key1.col)) {
    const beforeAdv = await mock.getAdvanced(key1);
    const beforePerf = await mock.getPerformance(key1);
    const dksExpected: Extract<AdvancedRecord, { type: 'DKS' }> = {
      mode: 1,
      row: key1.row,
      col: key1.col,
      type: 'DKS',
      keycodes: [0x04, 0x05, 0x00, 0x00],
      travels: [0x01, 0x02, 0x00, 0x00],
      deadzones: [1.0, 2.0],
    };
    jobs.push({
      key: `edit:adv:${key1.row},${key1.col}`,
      group: SAVE_GROUP.ADVANCED,
      profile: prof,
      kind: 'advanced',
      label: 'phím nâng cao',
      targets: [
        { target: `adv:${key1.row},${key1.col}`, before: beforeAdv },
        { target: `perf:${key1.row},${key1.col}`, before: beforePerf },
      ],
      write: async (t) => {
        await t.setDks({
          pos: key1,
          keycodes: [...dksExpected.keycodes],
          travels: [...dksExpected.travels],
          dbs: [...dksExpected.deadzones],
        });
      },
      verify: async (t) => advancedRecordEqual(await t.getAdvanced(key1), dksExpected),
    });
  }

  if (mkbw.canWriteKind('rgbSleep')) {
    const beforeSleep = await mock.getRgbSleep();
    const nextSleep = beforeSleep === 10 ? 15 : 10;
    jobs.push({
      key: 'edit:rgbSleep',
      kind: 'rgbSleep',
      atOnce: true,
      label: 'thời gian tắt đèn RGB',
      targets: [{ target: 'rgbSleep', before: beforeSleep }],
      write: async (t) => { await t.setRgbSleep(nextSleep); },
      verify: async (t) => (await t.getRgbSleep()) === nextSleep,
    });
  }

  expect(jobs.length).toBeGreaterThan(0);
  const ok = await sync.runGenericBatch(jobs);
  expect(ok).toBe(true);
}

/** Reads the current profile into a normalized `RestoreProfileData` for post-restore verification. */
async function snapshotCurrentProfile(
  mkbw: ReturnType<typeof useMkbwStore>,
): Promise<RestoreProfileData> {
  const saved = new Map<string, string>();
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)!;
    saved.set(k, localStorage.getItem(k)!);
  }
  try {
    const snap = await mkbw.rebackupProfile();
    return normalizeBackupSource(snap.backup);
  } finally {
    localStorage.clear();
    for (const [k, v] of saved) localStorage.setItem(k, v);
    mkbw.refresh();
  }
}

/** Re-encodes one `MkbwBackup` perf entry's `hex` after mutating its `value` so schema validation still passes. */
function setBackupPerf(backup: MkbwBackup, cell: string, patch: Partial<Performance>): void {
  const [row, col] = cell.split(',').map(Number);
  const next: Performance = { ...backup.perf[cell].value, ...patch };
  const frame = encodePerformance({ row, col }, next);
  frame[1] = 0x01;
  backup.perf[cell] = { value: next, hex: toHex(frame) };
}

function setBackupLightBase(backup: MkbwBackup, areaIdx: number, patch: Partial<LightingBase>): void {
  const entry = backup.lighting.areas[areaIdx];
  const next: LightingBase = { ...entry.base.value, ...patch };
  next.open = next.openMode !== 0;
  const frame = [FAMILY.LIGHTING, 0x01, next.area, 0x00, next.openMode, next.mode, next.brightness, next.speed, next.direction, next.paletteIndex];
  entry.base = { value: next, hex: toHex(frame) };
}

function setBackupKeymap(backup: MkbwBackup, layer: number, cell: string, code: number): void {
  backup.keymap[String(layer)][cell] = { value: code, hex: toHex(le16(code)) };
}

function setBackupAdvanced(backup: MkbwBackup, cell: string, rec: AdvancedRecord): void {
  const hdr = [FAMILY.ADVANCED, 0x01, rec.row, rec.col, rec.mode];
  let bytes: number[];
  switch (rec.type) {
    case 'NONE': bytes = hdr; break;
    case 'DKS': {
      const f = encodeDks({ pos: { row: rec.row, col: rec.col }, keycodes: [...rec.keycodes], travels: [...rec.travels], dbs: [...rec.deadzones] });
      f[1] = 0x01;
      bytes = f;
      break;
    }
    case 'MT': bytes = [...hdr, ...le16(rec.keycodes[0]), ...le16(rec.keycodes[1]), ...le16(rec.time)]; break;
    case 'TGL': bytes = [...hdr, ...le16(rec.keycode), ...le16(rec.time)]; break;
    case 'END': bytes = [...hdr, ...le16(rec.keycodes[0]), ...le16(rec.keycodes[1]), ...le16(rec.delay)]; break;
    case 'UNKNOWN': bytes = [...hdr, ...rec.raw]; break;
    default: throw new Error(`unsupported helper type ${rec.type}`);
  }
  backup.advanced[cell] = { value: rec, hex: toHex(bytes) };
}

function makePerfEditJob(pos: KeyPos, before: Performance, nextPress: number, profile = 0): SyncJob {
  const next: Performance = { ...before, normalPress: nextPress, normalRelease: nextPress };
  return {
    key: `perf:${profile}:${pos.row},${pos.col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: `hành trình phím ${pos.row},${pos.col}`,
    targets: [{ target: `perf:${pos.row},${pos.col}`, before }],
    write: async (t) => { await t.setPerformance(pos, next); },
    verify: async (t) => perfRecordEqual(await t.getPerformance(pos), next),
  };
}

function seedStoredRecord(kbKey: string, patch: Partial<MkbwRecord>): void {
  const existingRaw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  const base: MkbwRecord = existingRaw
    ? (JSON.parse(existingRaw) as MkbwRecord)
    : {
        v: 1,
        rulesVersion: 0,
        optIn: null,
        stop: null,
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: {},
        noserialOpen: {},
      };
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({ ...base, ...patch }));
}

async function resetEnv(): Promise<void> {
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  capturedGenericHooks = null;
  setActivePinia(createPinia());
  clearToasts();
  localStorage.clear();
  setLocale('vi');
}

let restorePoll: (() => void) | null = null;

beforeEach(async () => {
  installLocks();
  await resetEnv();
  restorePoll = pauseProfilePoll();
});

const maybeSetImmediate = (globalThis as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
const realSetImmediate: ((cb: () => void) => unknown) | undefined =
  typeof maybeSetImmediate === 'function' ? maybeSetImmediate.bind(globalThis) : undefined;

async function drainTurn(): Promise<void> {
  if (realSetImmediate) {
    await new Promise<void>((resolve) => { realSetImmediate(resolve); });
    return;
  }
  for (let i = 0; i < 32; i++) await Promise.resolve();
}

/**
 * Runs each test with fake setTimeout/setInterval so mock frame exchanges (latencyMs: 0)
 * and 1500 ms TransportTimeoutError paths execute immediately without Windows ~15.6 ms timer ticks,
 * while still running through the real transport, Lock 1, Lock 2, and sync runner paths.
 */
async function runWithFastTimers(fn: () => Promise<void> | void): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let settled = false;
  let ok = false;
  let error: unknown;
  const p = Promise.resolve()
    .then(() => fn())
    .then(
      () => {
        settled = true;
        ok = true;
      },
      (err) => {
        settled = true;
        error = err;
      },
    );
  try {
    let idle = 0;
    for (let step = 0; step < 200_000 && !settled; step++) {
      await drainTurn();
      if (settled) break;
      if (vi.getTimerCount() > 0) {
        idle = 0;
        await vi.advanceTimersToNextTimerAsync();
      } else {
        idle++;
        if (idle > 500) break;
      }
    }
    if (!settled) {
      throw new Error('Test did not settle under fake timers');
    }
    if (!ok) throw error;
    await p;
  } finally {
    vi.useRealTimers();
  }
}

const it = Object.assign(
  (name: string, fn: () => Promise<void> | void, timeout?: number) =>
    vitestIt(name, () => runWithFastTimers(fn), timeout),
  {
    each: <T>(cases: readonly T[]) =>
      (name: string, fn: (arg: T) => Promise<void> | void, timeout?: number) =>
        vitestIt.each(cases)(name, (arg) => runWithFastTimers(() => fn(arg)), timeout),
  },
);

afterEach(async () => {
  vi.useRealTimers();
  restorePoll?.();
  restorePoll = null;
  await resetEnv();
  removeLocks();
  vi.restoreAllMocks();
});

// =========================================================================
// 1. RG7 Case 1 & 6: Full round-trip on every write mock + tuningReset/axis
// =========================================================================
describe('RG7-1 & RG7-6: full round-trip on every write mock, tuningReset + axisOnAssign, sensorDiffers, side effects', () => {
  it.each(WRITE_MOCK_NAMES)(
    'RG7-1 [%s]: backup -> edit every allowed kind -> restore -> full read equals backup record for record',
    async (mockName: WriteMockName) => {
      const { device, sync, mkbw, history, mock, backup } = await connectAndEnable(mockName);
      const origSource = normalizeBackupSource(backup);
      history.push({ label: 'edit', undo: () => undefined, redo: () => undefined });
      expect(history.canUndo).toBe(true);

      await editAllAllowedKinds(device, sync, mkbw, mock);
      clearToasts();

      const res = await mkbw.restoreFromBaseline(0);
      expect(res.ok, res.message).toBe(true);
      expect(res.message).toMatch(/^Đã khôi phục [1-9]\d* giá trị\./);
      expect(history.canUndo).toBe(false);
      expect(useToast().items.value.some((i) => i.kind === 'success' && i.text === res.message)).toBe(true);

      const after = await snapshotCurrentProfile(mkbw);
      const cmp = compareAfterRestore(origSource, origSource, after);
      expect(cmp.differs).toBe(0);
    },
    15000,
  );

  it('RG7-6 (MW7-2, MW7-6, MWR3): gmax with tuningReset + axisOnAssign -> Plan A no 04 02 write-back, Plan B uses latest axis, axis reported', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('gmax', {
      quirks: { tuningReset: true, axisOnAssign: true },
    });
    const k = device.keys[0];
    const cell = `${k.row},${k.col}`;
    const initPerf = await mock.getPerformance(k);
    const dksRec: Extract<AdvancedRecord, { type: 'DKS' }> = {
      mode: 1,
      row: k.row,
      col: k.col,
      type: 'DKS',
      keycodes: [0x04, 0x05, 0x00, 0x00],
      travels: [0x01, 0x02, 0x00, 0x00],
      deadzones: [1.0, 2.0],
    };

    // Put DKS + custom tuning (1.5 mm) into the keyboard, then re-backup as the baseline.
    expect(await sync.runGenericBatch([
      {
        key: 'setup:dks',
        group: SAVE_GROUP.ADVANCED,
        profile: 0,
        kind: 'advanced',
        label: 'dks',
        targets: [{ target: `adv:${cell}`, before: { mode: 0, row: k.row, col: k.col, type: 'NONE' } }],
        write: async (t) => {
          await t.setDks({ pos: k, keycodes: [...dksRec.keycodes], travels: [...dksRec.travels], dbs: [...dksRec.deadzones] });
        },
        verify: async (t) => advancedRecordEqual(await t.getAdvanced(k), dksRec),
      },
    ])).toBe(true);
    const afterDksPerf = await mock.getPerformance(k);
    const targetPerf: Performance = { ...afterDksPerf, normalPress: 1.5, normalRelease: 1.5 };
    expect(await sync.runGenericBatch([makePerfEditJob(k, afterDksPerf, 1.5)])).toBe(true);

    const { backup } = await mkbw.rebackupProfile();
    const origSource = normalizeBackupSource(backup);
    const axisInBackup = backup.perf[cell].value.axis;

    // Now clear DKS and change tuning to 2.2 mm, so restoring must re-apply DKS (triggering tuningReset + axisOnAssign!)
    expect(await sync.runGenericBatch([
      {
        key: 'edit:clear',
        group: SAVE_GROUP.ADVANCED,
        profile: 0,
        kind: 'advanced',
        label: 'clear',
        targets: [{ target: `adv:${cell}`, before: dksRec }],
        write: async (t) => { await t.clearAdvanced(k); },
        verify: async (t) => (await t.getAdvanced(k)).type === 'NONE',
      },
    ])).toBe(true);
    const afterClearPerf = await mock.getPerformance(k);
    expect(await sync.runGenericBatch([makePerfEditJob(k, afterClearPerf, 2.2)])).toBe(true);

    const startLog = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain(tr('mkbw.restore.axisDiffers'));

    const writes = writeFramesSince(mock, startLog);
    const advIdx = writes.findIndex((f) => f[0] === FAMILY.ADVANCED && f[1] === 0x02);
    const commit5Idx = writes.findIndex((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x02 && f[2] === SAVE_GROUP.ADVANCED);
    const perfIdx = writes.findIndex((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02);
    const commit2Idx = writes.findIndex((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x02 && f[2] === SAVE_GROUP.PERFORMANCE);

    // Plan A writes 06 02 and commits group 5 BEFORE any 04 02 (kills MW7-2).
    expect(advIdx).toBeGreaterThanOrEqual(0);
    expect(commit5Idx).toBeGreaterThan(advIdx);
    expect(perfIdx).toBeGreaterThan(commit5Idx);
    expect(commit2Idx).toBeGreaterThan(perfIdx);

    // Plan B wrote the latest axis (not backup's old axis; kills MW7-6, MWR3).
    const perfFrame = writes[perfIdx];
    const finalPerf = await mock.getPerformance(k);
    expect(finalPerf.axis).not.toBe(axisInBackup);
    expect(perfFrame[19]).toBe(finalPerf.axis);
    expect(finalPerf.normalPress).toBe(targetPerf.normalPress);
    expect(initPerf.axisRangeMax).toBe(finalPerf.axisRangeMax);

    const after = await snapshotCurrentProfile(mkbw);
    const cmp = compareAfterRestore(origSource, origSource, after);
    expect(cmp.differs).toBe(0);
    expect(cmp.axisDiffers).toBe(true);
  });

  it('RG7 sensorDiffers: external calibrate/triple difference vs backup is kept and reported, never written', async () => {
    const { device, sync, mkbw, mock, backup } = await connectAndEnable('g60');
    const k = device.keys[0];
    const cell = `${k.row},${k.col}`;
    const curPerf = await mock.getPerformance(k);
    expect(await sync.runGenericBatch([makePerfEditJob(k, curPerf, 1.4)])).toBe(true);

    // Pick a file equal to backup except calibrate differs from current board (simulating external calibration since backup).
    const fileBackup = structuredClone(backup);
    setBackupPerf(fileBackup, cell, { calibrate: (curPerf.calibrate + 1) & 0xff });

    const res = await mkbw.restoreFromFile(fileBackup);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain(tr('mkbw.restore.sensorDiffers'));
    const afterPerf = await mock.getPerformance(k);
    expect(afterPerf.calibrate).toBe(curPerf.calibrate);
    expect(afterPerf.normalPress).toBe(backup.perf[cell].value.normalPress);
  });

  it('RG7 Plan A advanced side effect (calibrate changed) sets board stop, skips Plan B', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60', { quirks: { sideEffect: 'calibrate' } });
    const k = device.keys[0];
    const cell = `${k.row},${k.col}`;
    const curPerf = await mock.getPerformance(k);
    expect(await sync.runGenericBatch([makePerfEditJob(k, curPerf, 1.4)])).toBe(true);

    const { backup } = await mkbw.rebackupProfile();
    // Create a file that restores a DKS assignment on key 0 AND changes normalPress back to 2.0.
    const file = structuredClone(backup);
    setBackupAdvanced(file, cell, {
      mode: 1, row: k.row, col: k.col, type: 'DKS',
      keycodes: [0x04, 0x05, 0, 0], travels: [1, 2, 0, 0], deadzones: [1.0, 2.0],
    });
    setBackupPerf(file, cell, { normalPress: 2.0, normalRelease: 2.0 });

    const startLog = mock.frameLog.length;
    const res = await mkbw.restoreFromFile(file);
    expect(res.ok).toBe(false);
    expect(mkbw.boardStop).not.toBeNull();
    const writes = writeFramesSince(mock, startLog);
    // Plan B (04 02) and commits must NEVER be sent after Plan A's side-effect stop.
    expect(writes.some((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02)).toBe(false);
    expect(writes.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x02)).toBe(false);
  });
});

// =========================================================================
// 2. RG7 Case 2: Identity mismatches (0 write frames, exact reasons & order)
// =========================================================================
describe('RG7-2 (MW7-1): identity mismatches refused with 0 write frames and exact reason', () => {
  it('refuses VID:PID, board, protocol (4 parts), layout row, profile count in §14.18 order with 0 write frames', async () => {
    const { mkbw, mock, backup } = await connectAndEnable('g60');

    const cases: { name: string; mutate: (b: MkbwBackup) => void; key: Parameters<typeof tr>[0] }[] = [
      { name: 'VID:PID', mutate: (b) => { b.identity.productId = (b.identity.productId + 1) & 0xffff; }, key: 'mkbw.restore.mismatchVidPid' },
      { name: 'board', mutate: (b) => { b.identity.boardIdHex = 'deadbeef'; }, key: 'mkbw.restore.mismatchBoard' },
      { name: 'protocol software (4th part, kills MW7-1)', mutate: (b) => { b.identity.protocol.software = (b.identity.protocol.software + 1) & 0xff; }, key: 'mkbw.restore.mismatchProtocol' },
      {
        name: 'layout row',
        mutate: (b) => {
          const bytes = b.identity.layoutRowsHex[1].split(' ');
          bytes[62] = bytes[62] === '00' ? '01' : '00';
          b.identity.layoutRowsHex[1] = bytes.join(' ');
        },
        key: 'mkbw.restore.mismatchLayout',
      },
      {
        name: 'profile count',
        mutate: (b) => { b.global.profileCount = 2; b.global.activeProfile = 0; },
        key: 'mkbw.restore.mismatchProfiles',
      },
    ];

    for (const c of cases) {
      const bad = structuredClone(backup);
      c.mutate(bad);
      const start = mock.frameLog.length;
      const res = await mkbw.restoreFromFile(bad);
      expect(res.ok, c.name).toBe(false);
      expect(writeFramesSince(mock, start), c.name).toHaveLength(0);
      expect(res.message, c.name).toContain('Không khôi phục được:');
      if (c.key === 'mkbw.restore.mismatchLayout') {
        expect(res.message).toBe(tr('mkbw.restore.mismatchLayout'));
      } else if (c.key === 'mkbw.restore.mismatchBoard') {
        expect(res.message).toContain('DEADBEEF');
      } else if (c.key === 'mkbw.restore.mismatchProfiles') {
        expect(res.message).toContain('2');
      } else if (c.key === 'mkbw.restore.mismatchProtocol') {
        expect(res.message).toContain(`${bad.identity.protocol.main}.${bad.identity.protocol.sub}.${bad.identity.protocol.hardware}.${bad.identity.protocol.software}`);
      }
    }

    // Order check: when both VID:PID and board differ, VID:PID wins.
    const bothBad = structuredClone(backup);
    bothBad.identity.vendorId = 0x1234;
    bothBad.identity.boardIdHex = 'deadbeef';
    const resBoth = await mkbw.restoreFromFile(bothBad);
    expect(resBoth.ok).toBe(false);
    expect(resBoth.message).toContain('1234:');
  });

  it('RG7-2 on godd (profile count 6): identity mismatch still refuses with 0 write frames', async () => {
    const { mkbw, mock, backup } = await connectAndEnable('godd');
    const bad = structuredClone(backup);
    bad.identity.boardIdHex = '11223344';
    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromFile(bad);
    expect(res.ok).toBe(false);
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(res.message).toContain('11223344');
  });
});

// =========================================================================
// 3. RG7 Case 3, 4, 9: Board/session stop recovery, Lock 1 phase frames, plan order, cross-profile
// =========================================================================
describe('RG7-3, RG7-4, RG7-9: recovery under stop, Lock 1 phase frames, plan order, cross-profile & pin (b)/(d)', () => {
  it('RG7-3 (MW7-3, MW7-8, MW7-9): under a board stop with NO facts read, restore sends only phase frames and restores backup', async () => {
    const { device, sync, mkbw, mock, backup } = await connectAndEnable('g60');
    const k = device.keys[0];
    const origPerf = await mock.getPerformance(k);

    // Edit key 0 cleanly first so board differs from backup.
    expect(await sync.runGenericBatch([makePerfEditJob(k, origPerf, 1.5)])).toBe(true);

    // Now set a real board stop and replug (RAM reloaded from flash, which holds normalPress = 1.5), then reconnect without facts read.
    const kbKey = mkbw.activeKbKey!;
    const m2 = mock.replug();
    seedStoredRecord(kbKey, {
      stop: {
        at: new Date().toISOString(),
        build: '0.0.0',
        kind: 'board',
        reason: 'Board stop test.',
        job: { kind: 'perf', targets: [{ target: `perf:${k.row},${k.col}`, before: origPerf }] },
        frames: { t: Date.now(), kind: 'perf', target: `perf:${k.row},${k.col}`, written: [], readBack: [], result: 'mismatch' },
      },
      journal: [
        {
          id: 'old:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k.row},${k.col}`, before: origPerf }], state: 'differs',
        },
        {
          id: 'old:2', profile: 1, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k.row},${k.col}`, before: origPerf }], state: 'differs',
        },
      ],
    });
    await reconnectMock(m2);
    await mkbw.waitForFactsRead();

    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.featureChecks.perf.ok).toBe(false);

    // Spy on grantGenericRestore to prove Lock 1 restricts frames strictly to phaseFrames (kills MW7-3).
    const grantedFrames: Uint8Array[][] = [];
    const origGrant = m2.grantGenericRestore.bind(m2);
    vi.spyOn(m2, 'grantGenericRestore').mockImplementation((kinds, phaseFrames, mode, source) => {
      grantedFrames.push(phaseFrames.map((f) => Uint8Array.from(f)));
      return origGrant(kinds, phaseFrames, mode, source);
    });

    const start = m2.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);

    // Every non-commit write frame sent was byte-equal (64-byte HID frame) to one of the phaseFrames granted to Lock 1.
    const pad64 = (f: Uint8Array): Uint8Array => {
      const out = new Uint8Array(64);
      out.set(f.subarray(0, 64));
      return out;
    };
    const allGrantedHex = new Set(grantedFrames.flat().map((f) => toHex(pad64(f))));
    const nonCommitWrites = writeFramesSince(m2, start).filter((f) => !(f[0] === FAMILY.GLOBAL && f[1] === 0x02));
    expect(nonCommitWrites.length).toBeGreaterThan(0);
    for (const w of nonCommitWrites) {
      expect(allGrantedHex.has(toHex(w))).toBe(true);
    }

    // Board stop is NEVER cleared by restore; profile 0's journal entry is settled while profile 1's stays.
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.journal.map((e) => e.id)).toEqual(['old:2']);
    expect((await m2.getPerformance(k)).normalPress).toBe(backup.perf[`${k.row},${k.col}`].value.normalPress);
  });

  it('RG7-4: restoreJournal restores ONLY active profile + global entries (never mixes two profiles) and supports WR11 advanced', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60', { quirks: { tuningReset: true } });
    const k = device.keys[0];
    const cell = `${k.row},${k.col}`;
    const beforePerf = await mock.getPerformance(k);
    const beforeAdv = await mock.getAdvanced(k);
    const beforeSleep = await mock.getRgbSleep();

    // Edit DKS on key 0 and rgbSleep, leaving RAM changed.
    const dksRec: Extract<AdvancedRecord, { type: 'DKS' }> = {
      mode: 1, row: k.row, col: k.col, type: 'DKS',
      keycodes: [0x04, 0x05, 0, 0], travels: [1, 2, 0, 0], deadzones: [1.0, 2.0],
    };
    expect(await sync.runGenericBatch([
      {
        key: 'e:dks', group: SAVE_GROUP.ADVANCED, profile: 0, kind: 'advanced', label: 'dks',
        targets: [{ target: `adv:${cell}`, before: beforeAdv }, { target: `perf:${cell}`, before: beforePerf }],
        write: async (t) => { await t.setDks({ pos: k, keycodes: [...dksRec.keycodes], travels: [...dksRec.travels], dbs: [...dksRec.deadzones] }); },
        verify: async (t) => advancedRecordEqual(await t.getAdvanced(k), dksRec),
      },
      {
        key: 'e:sleep', kind: 'rgbSleep', atOnce: true, label: 'sleep',
        targets: [{ target: 'rgbSleep', before: beforeSleep }],
        write: async (t) => { await t.setRgbSleep(45); },
        verify: async (t) => (await t.getRgbSleep()) === 45,
      },
    ])).toBe(true);

    // Seed blocking journal entries for profile 0, global, AND profile 1 (must NOT be mixed in!).
    const kbKey = mkbw.activeKbKey!;
    const p1Entry: MkbwJournalEntry = {
      id: 'j:3', profile: 1, kind: 'perf', applied: 'onCommit',
      targets: [{ target: `perf:${cell}`, before: { ...beforePerf, normalPress: 3.0, normalRelease: 3.0 } }],
      state: 'differs',
    };
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'j:1', profile: 0, kind: 'advanced', applied: 'onCommit',
          targets: [{ target: `adv:${cell}`, before: beforeAdv }, { target: `perf:${cell}`, before: beforePerf }],
          state: 'differs',
        },
        {
          id: 'j:2', profile: null, kind: 'rgbSleep', applied: 'atOnce',
          targets: [{ target: 'rgbSleep', before: beforeSleep }],
          state: 'differs',
        },
        p1Entry,
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect((await mock.getAdvanced(k)).type).toBe('NONE');
    expect((await mock.getPerformance(k)).normalPress).toBe(beforePerf.normalPress);
    expect(await mock.getRgbSleep()).toBe(beforeSleep);
    // Profile 0 + global entries settled; profile 1 entry untouched.
    expect(mkbw.journal.map((e) => e.id)).toEqual(['j:3']);
  });

  it('Plan order: name -> lighting (base, palette, ledPage) -> keymap -> adv clears -> adv records -> commits -> reread 04 01 -> Plan B -> commit 2 -> rgbSleep last', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];

    // Setup initial DKS on k1 in baseline so restoring must both CLEAR k0 (edited to DKS) and SET k1 (cleared in edit)!
    const dksK1: Extract<AdvancedRecord, { type: 'DKS' }> = {
      mode: 1, row: k1.row, col: k1.col, type: 'DKS',
      keycodes: [0x04, 0x05, 0, 0], travels: [1, 2, 0, 0], deadzones: [1.0, 2.0],
    };
    expect(await sync.runGenericBatch([{
      key: 'setup:k1', group: SAVE_GROUP.ADVANCED, profile: 0, kind: 'advanced', label: 'k1',
      targets: [{ target: `adv:${k1.row},${k1.col}`, before: await mock.getAdvanced(k1) }],
      write: async (t) => { await t.setDks({ pos: k1, keycodes: [...dksK1.keycodes], travels: [...dksK1.travels], dbs: [...dksK1.deadzones] }); },
      verify: async (t) => advancedRecordEqual(await t.getAdvanced(k1), dksK1),
    }])).toBe(true);
    await mkbw.rebackupProfile();

    // Edit every kind: clear k1, assign DKS to k0, plus name/lighting/keymap/perf/rgbSleep.
    await editAllAllowedKinds(device, sync, mkbw, mock);
    const dksK0: Extract<AdvancedRecord, { type: 'DKS' }> = {
      mode: 1, row: k0.row, col: k0.col, type: 'DKS',
      keycodes: [0x06, 0x07, 0, 0], travels: [1, 2, 0, 0], deadzones: [1.0, 2.0],
    };
    expect(await sync.runGenericBatch([
      {
        key: 'edit:clear-k1', group: SAVE_GROUP.ADVANCED, profile: 0, kind: 'advanced', label: 'clear k1',
        targets: [{ target: `adv:${k1.row},${k1.col}`, before: dksK1 }],
        write: async (t) => { await t.clearAdvanced(k1); },
        verify: async (t) => (await t.getAdvanced(k1)).type === 'NONE',
      },
      {
        key: 'edit:set-k0', group: SAVE_GROUP.ADVANCED, profile: 0, kind: 'advanced', label: 'set k0',
        targets: [{ target: `adv:${k0.row},${k0.col}`, before: await mock.getAdvanced(k0) }],
        write: async (t) => { await t.setDks({ pos: k0, keycodes: [...dksK0.keycodes], travels: [...dksK0.travels], dbs: [...dksK0.deadzones] }); },
        verify: async (t) => advancedRecordEqual(await t.getAdvanced(k0), dksK0),
      },
    ])).toBe(true);

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);

    const writes = writeFramesSince(mock, start);
    const idxName = writes.findIndex((f) => f[0] === 0x02 && f[1] === 0x03 && f[2] === 0x04);
    const idxLightBase = writes.findIndex((f) => f[0] === 0x05 && f[1] === 0x02 && f[3] === 0x00);
    const idxPalette = writes.findIndex((f) => f[0] === 0x05 && f[1] === 0x02 && f[3] === 0x01);
    const idxLedPage = writes.findIndex((f) => f[0] === 0x05 && f[1] === 0x04);
    const idxKeymap = writes.findIndex((f) => f[0] === 0x03 && f[1] === 0x04);
    const idxAdvClear = writes.findIndex((f) => f[0] === 0x06 && f[1] === 0x02 && f[4] === 0x00);
    const idxAdvSet = writes.findIndex((f) => f[0] === 0x06 && f[1] === 0x02 && f[4] === 0x01);
    const idxCommit5 = writes.findIndex((f) => f[0] === 0x02 && f[1] === 0x02 && f[2] === SAVE_GROUP.ADVANCED);
    const idxPerf = writes.findIndex((f) => f[0] === 0x04 && f[1] === 0x02);
    const idxCommit2 = writes.findIndex((f) => f[0] === 0x02 && f[1] === 0x02 && f[2] === SAVE_GROUP.PERFORMANCE);
    const idxRgbSleep = writes.findIndex((f) => f[0] === 0x02 && f[1] === 0x0d && f[2] === 0x00);

    expect(idxName).toBe(0);
    expect(idxLightBase).toBeGreaterThan(idxName);
    expect(idxPalette).toBeGreaterThan(idxLightBase);
    expect(idxLedPage).toBeGreaterThan(idxPalette);
    expect(idxKeymap).toBeGreaterThan(idxLedPage);
    expect(idxAdvClear).toBeGreaterThan(idxKeymap);
    expect(idxAdvSet).toBeGreaterThan(idxAdvClear);
    expect(idxCommit5).toBeGreaterThan(idxAdvSet);
    expect(idxPerf).toBeGreaterThan(idxCommit5);
    expect(idxCommit2).toBeGreaterThan(idxPerf);
    expect(idxRgbSleep).toBe(writes.length - 1);
    expect(idxRgbSleep).toBeGreaterThan(idxCommit2);
  });

  it('RG7-9 & pin (b)/(d) (MW7-28): cross-profile restore sets activeProfile inside slot before Plan A read, fires listeners with no switched toast, verifies name via storedProfileName', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    // Rename profile 1 with spaces + >32B boundary, then backup profile 1 and edit it.
    await device.renameProfile(1, 'AlphaName');
    const { backup: backupP1 } = await mkbw.rebackupProfile();
    const k0 = device.keys[0];
    const p1Before = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Before, 1.4, 1)])).toBe(true);
    await device.renameProfile(1, 'ChangedName');

    // Switch back to profile 0 before restoring profile 1!
    await device.switchProfile(0);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(0);
    clearToasts();

    let profileSeenAtPlanAFirstRead: number | null = null;
    const origGetPerf = mock.getPerformance.bind(mock);
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (profileSeenAtPlanAFirstRead === null) profileSeenAtPlanAFirstRead = device.activeProfile;
      return origGetPerf(pos);
    });

    const listenerCalls: number[] = [];
    const off = device.onProfileChanged(() => { listenerCalls.push(device.activeProfile); });
    try {
      // Also test pin (d) with a padded name in a picked file whose storedProfileName equals 'AlphaName'.
      const fileP1 = structuredClone(backupP1);
      fileP1.name = 'AlphaName';
      const res = await mkbw.restoreFromFile(fileP1);
      expect(res.ok, res.message).toBe(true);
    } finally {
      off();
    }

    // Pin (b) (kills MW7-28): activeProfile was ALREADY 1 before Plan A's first read!
    expect(profileSeenAtPlanAFirstRead).toBe(1);
    expect(device.activeProfile).toBe(1);
    expect(device.profileNames[1]).toBe('AlphaName');
    expect(listenerCalls.length).toBeGreaterThanOrEqual(1);
    expect(listenerCalls[0]).toBe(1);
    // No "keyboard switched" toast during quiet follow.
    expect(useToast().items.value.some((i) => i.text.includes(tr('device.keyboardSwitched', { n: 2 })))).toBe(false);
    expect((await mock.getPerformance(k0)).normalPress).toBe(p1Before.normalPress);
  });

  it('pin (d): profile name job in journal restore verifies via storedProfileName (trailing NUL causes no false stop)', async () => {
    const { mkbw, mock } = await connectAndEnable('g60');
    const nulName = 'Alpha\0'; // storedProfileName returns 'Alpha' (strips trailing NUL, <= 32 bytes so Lock 1 & Lock 2 allow it)
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'pind:1', profile: 0, kind: 'profileName', applied: 'atOnce',
        targets: [{ target: 'profileName:0', before: nulName }], state: 'differs',
      }],
    });
    mkbw.refresh();
    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(mkbw.boardStop).toBeNull();
    expect(await mock.getProfileName(0)).toBe('Alpha');
  });
});

// =========================================================================
// 4. Phase failures, drop callbacks, source mapping, verify failures
// =========================================================================
describe('RG7 phase failures, onJobDrop, DropSource mapping, and post-restore verify failures', () => {
  it('RG7-5: mismatch quirk stops restore with 0 retries, skips later phases, keeps journal & history', async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforePerf = await mock.getPerformance(k0);
    const beforeSleep = await mock.getRgbSleep();
    expect(await sync.runGenericBatch([
      makePerfEditJob(k0, beforePerf, 1.5),
      {
        key: 'e:sleep', kind: 'rgbSleep', atOnce: true, label: 'sleep',
        targets: [{ target: 'rgbSleep', before: beforeSleep }],
        write: async (t) => { await t.setRgbSleep(40); },
        verify: async (t) => (await t.getRgbSleep()) === 40,
      },
    ])).toBe(true);

    history.push({ label: 'keep-me', undo: () => undefined, redo: () => undefined });
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'keep:1', profile: 0, kind: 'perf', applied: 'onCommit',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: beforePerf }], state: 'differs',
      }],
    });
    mkbw.refresh();

    // Inject mismatch on 04 02 read-back: first perf job's verify reads wrong press -> board stop.
    const origGetPerf = mock.getPerformance.bind(mock);
    let writeSeen = false;
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementation(async (pos, p) => {
      writeSeen = true;
      return origSetPerf(pos, p);
    });
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      const p = await origGetPerf(pos);
      if (writeSeen && pos.row === k0.row && pos.col === k0.col) {
        return { ...p, normalPress: 2.9 };
      }
      return p;
    });

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toContain('Khôi phục dừng ở ');
    expect(res.message.endsWith('.')).toBe(true);
    // 1 write attempt only (no retry!), RGB sleep never sent.
    const writes = writeFramesSince(mock, start);
    expect(writes.filter((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02)).toHaveLength(1);
    expect(writes.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x0d && f[2] === 0x00)).toBe(false);
    // Journal & history kept on failure.
    expect(mkbw.journal.some((e) => e.id === 'keep:1')).toBe(true);
    expect(history.canUndo).toBe(false); // locked by board stop, NOT cleared
    expect(history.undoLabel).toBe('keep-me');
  });

  it('RG7 v6.24 (MW7-10, MW7-12): step-1 02 03 01 no-echo drops Plan A unwritten, 0 write frames, no stop, Plan B skipped, no sync.restored in toast', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforeCode = await mock.getKeycode(k0, 0);
    const beforePerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([
      {
        key: 'e:km', group: SAVE_GROUP.LAYOUT, profile: 0, kind: 'keymap', label: 'km',
        targets: [{ target: `keymap:0:${k0.row},${k0.col}`, before: beforeCode }],
        write: async (t) => { await t.setKeycode(k0, beforeCode === 0x04 ? 0x05 : 0x04, 0); },
        verify: async (t) => (await t.getKeycode(k0, 0)) === (beforeCode === 0x04 ? 0x05 : 0x04),
      },
      makePerfEditJob(k0, beforePerf, 1.5),
    ])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'ne:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${k0.row},${k0.col}`, before: beforeCode }], state: 'differs',
      }],
    });
    mkbw.refresh();

    // Inject NoEchoError on the 3rd getActiveProfile call (1 & 2 are Plan A's read start/end; 3 is Plan A batch step 1).
    let activeCalls = 0;
    const origActive = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
      activeCalls++;
      if (activeCalls >= 3) throw new NoEchoError([0x02, 0x03, 0x01], [0x02, 0x03, 0x99, 0x00]);
      return origActive();
    });

    clearToasts();
    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();

    const wr10 = tr('mkbw.feat.noEcho', { cmd: '02 03 01' });
    const jobLabel = tr('mkbw.restore.jobKeymap', { layer: 'Main', key: device.legend(k0) });
    expect(res.message).toBe(tr('mkbw.restore.stopped', { what: jobLabel, reason: wr10 }));
    // Drop toast must NOT contain sync.restored (kills MW7-12: restore jobs have no onDrop).
    expect(useToast().items.value.some((i) => i.text.includes(tr('sync.restored')))).toBe(false);
    expect(mkbw.journal.some((e) => e.id === 'ne:1')).toBe(true);
  });

  it('RG7 v6.24 & v6.39 (MW7-10, MW7-33): step-1 02 03 01 timeout stops with whyTimeout (no hex pair), no stop, timeouts unchanged', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforeCode = await mock.getKeycode(k0, 0);
    const beforePerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([
      {
        key: 'e:km', group: SAVE_GROUP.LAYOUT, profile: 0, kind: 'keymap', label: 'km',
        targets: [{ target: `keymap:0:${k0.row},${k0.col}`, before: beforeCode }],
        write: async (t) => { await t.setKeycode(k0, 0x05, 0); },
        verify: async (t) => (await t.getKeycode(k0, 0)) === 0x05,
      },
      makePerfEditJob(k0, beforePerf, 1.5),
    ])).toBe(true);

    let activeCalls = 0;
    const origActive = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
      activeCalls++;
      if (activeCalls >= 3) throw new TransportTimeoutError([0x02, 0x03, 0x01]);
      return origActive();
    });

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.timeouts).toEqual({});

    const jobLabel = tr('mkbw.restore.jobKeymap', { layer: 'Main', key: device.legend(k0) });
    expect(res.message).toBe(tr('mkbw.restore.stopped', { what: jobLabel, reason: tr('mkbw.restore.whyTimeout') }));
    expect(res.message).not.toMatch(/[0-9a-f]{2}[: ][0-9a-f]{2}/i);
  });

  it('RG7 v6.24 (MW7-10): restore grant narrowed on transport directly before Plan A -> Lock 1 refuses, no stop, Plan B skipped', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforeCode = await mock.getKeycode(k0, 0);
    const beforePerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([
      {
        key: 'e:km', group: SAVE_GROUP.LAYOUT, profile: 0, kind: 'keymap', label: 'km',
        targets: [{ target: `keymap:0:${k0.row},${k0.col}`, before: beforeCode }],
        write: async (t) => { await t.setKeycode(k0, 0x05, 0); },
        verify: async (t) => (await t.getKeycode(k0, 0)) === 0x05,
      },
      makePerfEditJob(k0, beforePerf, 1.5),
    ])).toBe(true);

    // Narrow Plan A's restore grant directly on transport so Lock 1 refuses its first frame.
    const origGrant = mock.grantGenericRestore.bind(mock);
    vi.spyOn(mock, 'grantGenericRestore').mockImplementation((_kinds, _frames, mode) => {
      origGrant([], [], mode);
    });

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    const jobLabel = tr('mkbw.restore.jobKeymap', { layer: 'Main', key: device.legend(k0) });
    expect(res.message).toBe(tr('mkbw.restore.stopped', { what: jobLabel, reason: tr('mkbw.refusal.blocked') }));
  });

  it('RG7 v6.25 & v6.26 (MW7-13, MW7-15): profile-name-only Plan A settled at once then F4 at step 4 stops with phasePlanA label; queued edit never triggers onJobDrop', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    await device.renameProfile(0, 'RenamedP1');
    const k0 = device.keys[0];
    const beforePerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, beforePerf, 1.4)])).toBe(true);

    // Inject F4 profile move at step 4 of Plan A (which holds ONLY the profileName job!).
    // 1st & 2nd getActiveProfile = Plan A's read start/end; 3rd = Plan A batch step 1; 4th = step 4 checkProfileAfter!
    let activeCalls = 0;
    const origActive = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
      activeCalls++;
      if (activeCalls === 4) return 2; // keyboard moved to profile 3 at step 4!
      return origActive();
    });

    // Also queue a stray edit past the gate during Plan A to kill MW7-15 (must drop via F2 onDrop, never onJobDrop).
    let strayDropped = false;
    const origSetName = mock.setProfileName.bind(mock);
    vi.spyOn(mock, 'setProfileName').mockImplementation(async (p, n) => {
      await origSetName(p, n);
      enqueuePastGate(sync, {
        key: 'stray:edit',
        kind: 'perf',
        label: 'STRAY_QUEUED_EDIT',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: beforePerf }],
        write: async () => undefined,
        verify: async () => true,
        onDrop: () => { strayDropped = true; },
      });
    });

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    // Must name phasePlanA (NOT the stray queued edit, NOT skip Plan A failure -> kills MW7-13 & MW7-15).
    expect(res.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanA'),
      reason: tr('mkbw.stop.f4Toast', { n: 3 }),
    }));
    expect(res.message).not.toContain('STRAY_QUEUED_EDIT');
    expect(strayDropped).toBe(true);
    // Plan B must NEVER have run.
    expect(writeFramesSince(mock, start).some((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02)).toBe(false);
  });

  it('RG7 v6.26 (MW7-14): Plan A with lighting + keymap whose layout commit (02 02 04) times out at step 5 names the keymap job, not lighting', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforeBase = await mock.getLightingBase(0);
    const beforeCode = await mock.getKeycode(k0, 0);
    expect(await sync.runGenericBatch([
      {
        key: 'e:lb', group: SAVE_GROUP.LIGHTING, profile: 0, kind: 'lightBase', label: 'lb',
        targets: [{ target: 'lightBase:0', before: beforeBase }],
        write: async (t) => { await t.setLightingBase({ ...beforeBase, brightness: 42 }); },
        verify: async (t) => (await t.getLightingBase(0)).brightness === 42,
      },
      {
        key: 'e:km', group: SAVE_GROUP.LAYOUT, profile: 0, kind: 'keymap', label: 'km',
        targets: [{ target: `keymap:0:${k0.row},${k0.col}`, before: beforeCode }],
        write: async (t) => { await t.setKeycode(k0, 0x06, 0); },
        verify: async (t) => (await t.getKeycode(k0, 0)) === 0x06,
      },
    ])).toBe(true);

    // Timeout ONLY on commit of SAVE_GROUP.LAYOUT (4), letting lighting commit (3) succeed!
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementation(async (grp) => {
      if (grp === SAVE_GROUP.LAYOUT) throw new TransportTimeoutError([0x02, 0x02, grp]);
      return origCommit(grp);
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    const keymapLabel = tr('mkbw.restore.jobKeymap', { layer: 'Main', key: device.legend(k0) });
    const lightLabel = tr('mkbw.restore.jobLightBase', { area: 1 });
    expect(res.message).toContain(`Khôi phục dừng ở ${keymapLabel}:`);
    expect(res.message).not.toContain(lightLabel);
  });

  it('RG7 v6.38/v6.39/v6.40 (MW7-33, MW7-34, MW9-42): DropSource mapping for lost, otherProfile, timeout, own (E3 WritesDeniedError), other (raw English), empty text, and batch rejection', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforePerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, beforePerf, 1.4)])).toBe(true);
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'src:1', profile: 0, kind: 'perf', applied: 'onCommit',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: beforePerf }], state: 'differs',
      }],
    });
    mkbw.refresh();
    const perfLabel = tr('mkbw.restore.jobPerf', { key: device.legend(k0) });

    // Helper to simulate a phase batch returning false with a specific onJobDrop or outcome.
    const spyBatch = vi.spyOn(sync, 'runGenericBatch');

    // 1. 'lost' -> whyLost
    spyBatch.mockImplementationOnce(async (_jobs, opts) => {
      opts?.onJobDrop?.(perfLabel, tr('sync.lost'), 'lost');
      if (opts?.outcome) { opts.outcome.reported = true; opts.outcome.text = tr('sync.lost'); opts.outcome.source = 'lost'; }
      return false;
    });
    const rLost = await mkbw.restoreJournal();
    expect(rLost).toEqual({ ok: false, message: tr('mkbw.restore.stopped', { what: perfLabel, reason: tr('mkbw.restore.whyLost') }) });

    // 2. 'otherProfile' -> whyOtherProfile
    spyBatch.mockImplementationOnce(async (_jobs, opts) => {
      opts?.onJobDrop?.(perfLabel, tr('sync.otherProfile'), 'otherProfile');
      if (opts?.outcome) { opts.outcome.reported = true; opts.outcome.text = tr('sync.otherProfile'); opts.outcome.source = 'otherProfile'; }
      return false;
    });
    const rOtherProf = await mkbw.restoreJournal();
    expect(rOtherProf).toEqual({ ok: false, message: tr('mkbw.restore.stopped', { what: perfLabel, reason: tr('mkbw.restore.whyOtherProfile') }) });

    // 3. 'other' with raw English ending in "." -> whyError (kills MW7-33 shape-testing!), English goes ONLY to sync.lastErrorDetail.
    spyBatch.mockImplementationOnce(async (_jobs, opts) => {
      opts?.onJobDrop?.(perfLabel, 'Failed to write the report.', 'other');
      if (opts?.outcome) { opts.outcome.reported = true; opts.outcome.text = 'Failed to write the report.'; opts.outcome.source = 'other'; }
      return false;
    });
    const rOther = await mkbw.restoreJournal();
    expect(rOther).toEqual({ ok: false, message: tr('mkbw.restore.stopped', { what: perfLabel, reason: tr('mkbw.restore.whyError') }) });
    expect(rOther.message).not.toContain('Failed to write');
    expect(sync.lastErrorDetail).toBe('Failed to write the report.');

    // 4. Empty outcome text with no drop -> whyError
    spyBatch.mockImplementationOnce(async (_jobs, opts) => {
      if (opts?.outcome) { opts.outcome.reported = false; opts.outcome.text = ''; opts.outcome.source = 'own'; }
      return false;
    });
    const rEmpty = await mkbw.restoreJournal();
    expect(rEmpty).toEqual({ ok: false, message: tr('mkbw.restore.stopped', { what: tr('mkbw.restore.phasePlanB'), reason: tr('mkbw.restore.whyError') }) });

    // 5. Phase batch REJECTION -> resolves { ok: false, whyError } (NEVER rejects the action!), raw message in lastErrorDetail.
    spyBatch.mockRejectedValueOnce(new Error('Failed to write the report.'));
    const rRej = await mkbw.restoreJournal();
    expect(rRej).toEqual({ ok: false, message: tr('mkbw.restore.stopped', { what: tr('mkbw.restore.phasePlanB'), reason: tr('mkbw.restore.whyError') }) });
    expect(sync.lastErrorDetail).toBe('Failed to write the report.');

    // 6. RG9 v6.40 (V39-R1, MW9-42): WritesDeniedError during a restore phase -> E3 sentence verbatim (source 'own'), never whyError or raw reason.
    spyBatch.mockRestore();
    const denyEntry = { all: true as const, reason: 'testKill', since: '0.3.2' };
    vi.spyOn(mock, 'grantGenericRestore').mockImplementationOnce(() => {
      throw new WritesDeniedError(denyEntry);
    });
    const rDenied = await mkbw.restoreJournal();
    expect(rDenied.ok).toBe(false);
    expect(rDenied.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanB'),
      reason: deniedText(denyEntry),
    }));
    expect(rDenied.message).not.toContain('Generic writes denied');
    expect(rDenied.message).not.toContain('testKill');
  }, 30000);

  it('RG7 v6.38: disconnect DURING Plan A resolves with whyLost (not rejects) and releases everything', async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforeCode = await mock.getKeycode(k0, 0);
    expect(await sync.runGenericBatch([{
      key: 'e:km', group: SAVE_GROUP.LAYOUT, profile: 0, kind: 'keymap', label: 'km',
      targets: [{ target: `keymap:0:${k0.row},${k0.col}`, before: beforeCode }],
      write: async (t) => { await t.setKeycode(k0, 0x05, 0); },
      verify: async (t) => (await t.getKeycode(k0, 0)) === 0x05,
    }])).toBe(true);

    // Unplug right when Plan A writes the keymap cell.
    vi.spyOn(mock, 'setKeycode').mockImplementationOnce(async () => {
      mock.replug();
      throw new Error(tr('error.notConnected'));
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toContain(tr('mkbw.restore.whyLost'));
    expect(mkbw.restoreRunning).toBe(false);
    expect(history.suspended).toBe(false);
  });

  it('RG7 post-restore full-read failure: verifyMismatch on differing record, readErrorText on read error', async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforePerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, beforePerf, 1.5)])).toBe(true);
    history.push({ label: 'stay', undo: () => undefined, redo: () => undefined });

    // Case 1: mock silently returns a differing value ONLY during Step 12's full read (after Plan B committed).
    let committedPerf = false;
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementation(async (g) => {
      await origCommit(g);
      if (g === SAVE_GROUP.PERFORMANCE) committedPerf = true;
    });
    const origGetPerf = mock.getPerformance.bind(mock);
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      const p = await origGetPerf(pos);
      if (committedPerf && pos.row === k0.row && pos.col === k0.col) return { ...p, normalPress: 2.7 };
      return p;
    });

    const resMismatch = await mkbw.restoreFromBaseline(0);
    expect(resMismatch).toEqual({
      ok: false,
      message: tr('mkbw.restore.stopped', {
        what: tr('mkbw.restore.phaseVerify'),
        reason: tr('mkbw.restore.verifyMismatch', { n: 1 }),
      }),
    });
    expect(history.undoLabel).toBe('stay');

    // Case 2: Step 12's full read times out -> readErrorText(TransportTimeoutError) = mkbw.readWhy.timeout, never raw cmd bytes.
    vi.restoreAllMocks();
    const curPerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, curPerf, 1.6)])).toBe(true);
    committedPerf = false;
    const origCommit2 = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementation(async (g) => {
      await origCommit2(g);
      if (g === SAVE_GROUP.PERFORMANCE) committedPerf = true;
    });
    const origGetPerf2 = mock.getPerformance.bind(mock);
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (committedPerf) throw new TransportTimeoutError([0x04, 0x01]);
      return origGetPerf2(pos);
    });

    const resReadErr = await mkbw.restoreFromBaseline(0);
    expect(resReadErr).toEqual({
      ok: false,
      message: tr('mkbw.restore.stopped', {
        what: tr('mkbw.restore.phaseVerify'),
        reason: tr('mkbw.readWhy.timeout'),
      }),
    });
    expect(resReadErr.message).not.toMatch(/04[: ]01/);
  });
});

// =========================================================================
// 5. Start check, profile gate, cannotWrite, noBackup (V44-5), invalidFile, WR4 & V44-1
// =========================================================================
describe('RG7 start check, profile gate, cannotWrite, noBackup (V44-5), invalidFile, and WR4 / V44-1 file limits', () => {
  it('RG7 v6.21/v6.22 (MW7-7): start check refuses failed addresses per kind with 0 write frames', async () => {
    const cases: { noEcho: string; expectedCmd: string; targetKind: 'profile' | 'rgbSleep' | 'perf' | 'lighting' | 'layout' }[] = [
      { noEcho: '02 03 01', expectedCmd: '02 03 01', targetKind: 'profile' },
      { noEcho: '02 0d 01', expectedCmd: '02 0D 01', targetKind: 'rgbSleep' },
      { noEcho: '02 0c 00', expectedCmd: '02 0C 00', targetKind: 'perf' },
      { noEcho: '02 08 00', expectedCmd: '02 08 00', targetKind: 'lighting' },
      { noEcho: '03 05 01', expectedCmd: '03 05 01', targetKind: 'layout' },
    ];

    const { backup } = await connectAndEnable('g60');
    for (const c of cases) {
      await resetEnv();
      const mkbw = useMkbwStore();
      const mBad = createGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: c.noEcho } });
      await reconnectMock(mBad);
      await mkbw.waitForFactsRead();
      // Trigger reads for commands not read at init (02 0d 01, 02 08 00).
      if (c.noEcho === '02 0d 01') await mBad.getRgbSleep().catch(() => undefined);
      if (c.noEcho === '02 08 00') await mBad.getLightingAreas().catch(() => undefined);
      expect(mBad.addressFailures.has(c.noEcho), c.noEcho).toBe(true);

      const start = mBad.frameLog.length;
      const res = await mkbw.restoreFromFile(backup);
      expect(res.ok, c.noEcho).toBe(false);
      expect(res.message, c.noEcho).toBe(tr('mkbw.feat.noEcho', { cmd: c.expectedCmd }));
      expect(writeFramesSince(mBad, start), c.noEcho).toHaveLength(0);
    }
  }, 60000);

  it('RG7 v6.24 (MW7-11): profile gate refuses perf plan on godd (count 6) and on 02 03 00 timeout with mkbw.feat.profiles, while RGB sleep alone runs', async () => {
    // 1. godd (profileCount 6)
    {
      const { device, sync, mkbw, mock } = await connectAndEnable('godd');
      const k0 = device.keys[0];
      const beforeSleep = await mock.getRgbSleep();
      const beforePerf = await mock.getPerformance(k0);
      expect(await sync.runGenericBatch([{
        key: 'e:sleep', kind: 'rgbSleep', atOnce: true, label: 'sleep',
        targets: [{ target: 'rgbSleep', before: beforeSleep }],
        write: async (t) => { await t.setRgbSleep(33); },
        verify: async (t) => (await t.getRgbSleep()) === 33,
      }])).toBe(true);

      // Journal plan holding perf -> refused with mkbw.feat.profiles (same as featureChecks.perf.reason!), 0 write frames.
      const kbKey = mkbw.activeKbKey!;
      seedStoredRecord(kbKey, {
        journal: [{
          id: 'godd:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: beforePerf }], state: 'differs',
        }],
      });
      mkbw.refresh();
      const startPerf = mock.frameLog.length;
      const resPerf = await mkbw.restoreJournal();
      expect(resPerf.ok).toBe(false);
      expect(resPerf.message).toBe(mkbw.featureChecks.perf.reason);
      expect(resPerf.message).toBe(tr('mkbw.feat.profiles', { n: 6 }));
      expect(writeFramesSince(mock, startPerf)).toHaveLength(0);

      // Plan of RGB sleep alone -> runs and succeeds!
      seedStoredRecord(kbKey, {
        journal: [{
          id: 'godd:2', profile: null, kind: 'rgbSleep', applied: 'atOnce',
          targets: [{ target: 'rgbSleep', before: beforeSleep }], state: 'differs',
        }],
      });
      // Replace pageMap entry cleanly via restoreFromBaseline (godd baseline has ONLY rgbSleep!).
      const resSleep = await mkbw.restoreFromBaseline(0);
      expect(resSleep.ok, resSleep.message).toBe(true);
      expect(await mock.getRgbSleep()).toBe(beforeSleep);
    }

    // 2. g60 with 02 03 00 timeout at init (`device.unknown.profiles === true`)
    {
      await resetEnv();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 03 00' } });
      const mock = device.transport as GenericMockTransport;
      expect(device.unknown.profiles).toBe(true);
      const k0 = device.keys[0];
      const beforePerf = await mock.getPerformance(k0);
      const beforeSleep = await mock.getRgbSleep();
      const kbKey = mkbw.activeKbKey!;

      // Perf journal entry -> refused with mkbw.feat.profiles, 0 write frames.
      seedStoredRecord(kbKey, {
        journal: [{
          id: 'to:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: beforePerf }], state: 'differs',
        }],
      });
      mkbw.refresh();
      const start = mock.frameLog.length;
      const resPerf = await mkbw.restoreJournal();
      expect(resPerf.ok).toBe(false);
      expect(resPerf.message).toBe(mkbw.featureChecks.perf.reason);
      expect(writeFramesSince(mock, start)).toHaveLength(0);

      // RGB sleep alone -> runs and succeeds!
      await device.disconnect({ flush: false });
      localStorage.clear();
      const mSleep = createGenericMock('g60', { latencyMs: 0, quirks: { missing: '02 03 00' } });
      await reconnectMock(mSleep);
      await mkbw.waitForFactsRead();
      const kbKey2 = mkbw.activeKbKey!;
      seedStoredRecord(kbKey2, {
        journal: [{
          id: 'to:2', profile: null, kind: 'rgbSleep', applied: 'atOnce',
          targets: [{ target: 'rgbSleep', before: beforeSleep === 25 ? 30 : 25 }], state: 'differs',
        }],
      });
      mkbw.refresh();
      const resSleep = await mkbw.restoreJournal();
      expect(resSleep.ok, resSleep.message).toBe(true);
      expect(await mSleep.getRgbSleep()).toBe(beforeSleep === 25 ? 30 : 25);
    }
  }, 30000);

  it('cannotWrite: MT/TGL/END/UNKNOWN differing -> refused with 0 write frames; equal -> skipped and succeeds', async () => {
    const { device, mkbw, mock, backup } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const cell = `${k0.row},${k0.col}`;
    const expectedLabel = tr('mkbw.restore.jobAdvanced', { keys: device.legend(k0) });

    const neverRecs: AdvancedRecord[] = [
      { mode: 3, row: k0.row, col: k0.col, type: 'MT', keycodes: [0x04, 0x05], time: 200 },
      { mode: 4, row: k0.row, col: k0.col, type: 'TGL', keycode: 0x04, time: 200 },
      { mode: 5, row: k0.row, col: k0.col, type: 'END', keycodes: [0x04, 0x05], delay: 10 },
      { mode: 9, row: k0.row, col: k0.col, type: 'UNKNOWN', raw: [0xaa, 0xbb] },
    ];

    for (const rec of neverRecs) {
      const file = structuredClone(backup);
      setBackupAdvanced(file, cell, rec);
      const start = mock.frameLog.length;
      const res = await mkbw.restoreFromFile(file);
      expect(res.ok, rec.type).toBe(false);
      expect(res.message, rec.type).toBe(tr('mkbw.restore.cannotWrite', { what: expectedLabel }));
      expect(writeFramesSince(mock, start), rec.type).toHaveLength(0);
    }

    // Equal UNKNOWN on board and in file -> skipped cleanly with 0 write frames and succeeds!
    const equalRec: AdvancedRecord = { mode: 9, row: k0.row, col: k0.col, type: 'UNKNOWN', raw: [0xaa, 0xbb] };
    const fileEq = structuredClone(backup);
    setBackupAdvanced(fileEq, cell, equalRec);
    const origGetAdv = mock.getAdvanced.bind(mock);
    vi.spyOn(mock, 'getAdvanced').mockImplementation(async (pos) => {
      if (pos.row === k0.row && pos.col === k0.col) return structuredClone(equalRec);
      return origGetAdv(pos);
    });
    const resEq = await mkbw.restoreFromFile(fileEq);
    expect(resEq.ok, resEq.message).toBe(true);
  });

  it('noBackup (V44-5) & invalidFile (RG7-10): missing, non-JSON, schema-failing local baseline and invalid picked file', async () => {
    const { mkbw, mock, backup } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;

    // 1. Missing baseline for profile 2
    const start1 = mock.frameLog.length;
    const rMissing = await mkbw.restoreFromBaseline(2);
    expect(rMissing).toEqual({ ok: false, message: tr('mkbw.restore.noBackupYet', { n: 3 }) });
    expect(writeFramesSince(mock, start1)).toHaveLength(0);

    // 2. Non-JSON stored baseline for profile 0 (V44-5)
    const rec = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    const backupId = rec.baselines[0];
    expect(backupId).toBeTruthy();
    const origBackupStr = localStorage.getItem(`${MKBW_BACKUP_PREFIX}${backupId}`)!;
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${backupId}`, '{not json');
    const rBadJson = await mkbw.restoreFromBaseline(0);
    expect(rBadJson).toEqual({ ok: false, message: tr('mkbw.restore.noBackup', { n: 1 }) });

    // 3. Valid JSON that fails validateBackupFile (tampered hex) -> noBackup (V44-5)
    const tampered = structuredClone(backup);
    tampered.perf[Object.keys(tampered.perf)[0]].hex = '00 00';
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${backupId}`, JSON.stringify(tampered));
    const rBadSchema = await mkbw.restoreFromBaseline(0);
    expect(rBadSchema).toEqual({ ok: false, message: tr('mkbw.restore.noBackup', { n: 1 }) });
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${backupId}`, origBackupStr);

    // 4. invalidFile (wrong type, wrong hex length, non-re-encoding hex)
    const start4 = mock.frameLog.length;
    const rNull = await mkbw.restoreFromFile(null);
    expect(rNull).toEqual({ ok: false, message: tr('mkbw.restore.invalidFile', { field: 'root' }) });

    const badHexFile = structuredClone(backup);
    const firstCell = Object.keys(badHexFile.perf)[0];
    badHexFile.perf[firstCell].hex = '04 01 00';
    const rBadHex = await mkbw.restoreFromFile(badHexFile);
    expect(rBadHex).toEqual({ ok: false, message: tr('mkbw.restore.invalidFile', { field: `perf[${firstCell}].hex` }) });
    expect(writeFramesSince(mock, start4)).toHaveLength(0);
  });

  it('RG7-10 & MWR4: picked file out-of-limit refused on Plan A read with lastErrorDetail and 0 write frames', async () => {
    const { device, sync, mkbw, mock, backup } = await connectAndEnable('g75');
    const k0 = device.keys[0];
    const cell = `${k0.row},${k0.col}`;

    // Active-profile out-of-limit checks (0 write frames, MWR4 no backup exception for files).
    const limitCases: { name: string; mutate: (b: MkbwBackup) => void; kind: WriteKind }[] = [
      { name: 'travel > rangeMax', mutate: (b) => setBackupPerf(b, cell, { normalPress: 4.5, normalRelease: 4.5 }), kind: 'perf' },
      { name: 'rtPress 2.5', mutate: (b) => setBackupPerf(b, cell, { rtPress: 2.5 }), kind: 'perf' },
      { name: 'brightness 255', mutate: (b) => setBackupLightBase(b, 0, { brightness: 255 }), kind: 'lightBase' },
      { name: 'mode past count', mutate: (b) => setBackupLightBase(b, 0, { mode: 99 }), kind: 'lightBase' },
      { name: 'unseen keycode', mutate: (b) => setBackupKeymap(b, 0, cell, 0xf199), kind: 'keymap' },
      { name: 'rgbSleep 121', mutate: (b) => { b.global.rgbSleep = 121; }, kind: 'rgbSleep' },
      { name: 'name 33 bytes', mutate: (b) => { b.name = 'x'.repeat(33); }, kind: 'profileName' },
    ];

    for (const c of limitCases) {
      const file = structuredClone(backup);
      c.mutate(file);
      sync.lastErrorDetail = null;
      const start = mock.frameLog.length;
      const res = await mkbw.restoreFromFile(file);
      expect(res.ok, c.name).toBe(false);
      expect(writeFramesSince(mock, start), c.name).toHaveLength(0);
      expect(res.message, c.name).toContain(tr(restoreLimitKey(c.kind)));
      expect(sync.lastErrorDetail, c.name).toBeTruthy();
    }
  }, 60000);

  it('V44-1: cross-profile file out-of-limit equal to start read refused after Phase 1 (only 02 03 02 sent); value equal to target Plan A read allowed', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g75');
    const k0 = device.keys[0];
    const cell = `${k0.row},${k0.col}`;

    // V44-1 cross-profile case:
    // Profile 0 has rtPress = 2.5 (out of 2.0 mm policy cap, <= rangeMax), while profile 1 has rtPress = 0.5.
    // Picked file is for PROFILE 1 with rtPress = 2.5 (equals start profile 0's read, does NOT equal target profile 1's read!).
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    const { backup: backupP1 } = await mkbw.rebackupProfile();
    await device.switchProfile(0);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(0);

    // Make profile 0 report rtPress = 2.5 on key 0, while profile 1 reports normal rtPress (< 2.0).
    const origGetPerf = mock.getPerformance.bind(mock);
    let currentMockProfile = 0;
    const origSetProf = mock.setActiveProfile.bind(mock);
    vi.spyOn(mock, 'setActiveProfile').mockImplementation(async (p) => {
      currentMockProfile = p;
      return origSetProf(p);
    });
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      const p = await origGetPerf(pos);
      if (currentMockProfile === 0 && pos.row === k0.row && pos.col === k0.col) {
        return { ...p, rtPress: 2.5 };
      }
      return p;
    });

    const crossFile = structuredClone(backupP1);
    setBackupPerf(crossFile, cell, { rtPress: 2.5 });
    const startCross = mock.frameLog.length;
    const resCross = await mkbw.restoreFromFile(crossFile);
    expect(resCross.ok).toBe(false);
    expect(resCross.message).toContain(tr('mkbw.restore.limit.perf'));
    // ONLY write frame sent is Phase 1's profile select (02 03 02 01); keyboard and app stay on profile 1!
    const crossWrites = writeFramesSince(mock, startCross);
    expect(crossWrites).toHaveLength(1);
    expect(crossWrites[0].slice(0, 4)).toEqual([0x02, 0x03, 0x02, 0x01]);
    expect(device.activeProfile).toBe(1);
    // Let V44-3's post-restore case-3 facts read settle before reading mock directly.
    await mkbw.waitForFactsRead();
    expect(await mock.getActiveProfile()).toBe(1);

    // V44-1 allowed case: a file value equal to Plan A's read of the TARGET profile (profile 1) IS allowed!
    vi.restoreAllMocks();
    const p1Cur = await mock.getPerformance(k0);
    const origExchange = (mock as unknown as { exchange: (frame: Uint8Array, timeoutMs: number) => Promise<Bytes> }).exchange.bind(mock);
    let storedRtPressUm = 2500;
    vi.spyOn(mock as unknown as { exchange: (frame: Uint8Array, timeoutMs: number) => Promise<Bytes> }, 'exchange')
      .mockImplementation(async (frame, timeoutMs) => {
        if (frame[0] === 0x04 && frame[1] === 0x02 && frame[2] === k0.row && frame[3] === k0.col) {
          storedRtPressUm = frame[11] | (frame[12] << 8);
        }
        const reply = Uint8Array.from(await origExchange(frame, timeoutMs));
        if (frame[0] === 0x04 && frame[1] === 0x01 && frame[2] === k0.row && frame[3] === k0.col) {
          reply[11] = storedRtPressUm & 0xff;
          reply[12] = (storedRtPressUm >> 8) & 0xff;
        }
        return reply;
      });
    const allowedFile = structuredClone(backupP1);
    const nextNp = p1Cur.normalPress === 1.6 ? 1.8 : 1.6;
    setBackupPerf(allowedFile, cell, { rtPress: 2.5, normalPress: nextNp, normalRelease: nextNp });
    const resAllowed = await mkbw.restoreFromFile(allowedFile);
    expect(resAllowed.ok, resAllowed.message).toBe(true);
  }, 60000);
});

// =========================================================================
// 6. Queue gate, slot serialization, pins (a)–(e), finally, disableWrites, second restore
// =========================================================================
describe('RG7 queue gate, slot serialization, pins (a)–(e), disableWrites/enableWrites, second restore', () => {
  it('RG7 v6.26/v6.27 (MW7-16..21): pre-click edit flushed, keymap edit during Plan B refused (10->1 toast), direct queued job dropped on release, disableWrites/enableWrites/2nd restore refused', async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    const keymap = useKeymapStore();
    const perf = usePerformanceStore();
    await keymap.load(true);
    await perf.load(true);
    let keymapReloadP: Promise<void> = Promise.resolve();
    const offProfile = device.onProfileChanged(() => { keymapReloadP = keymap.load(true); });
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const beforePerf0 = await mock.getPerformance(k0);
    const beforePerf1 = await mock.getPerformance(k1);

    // Edit k0 first so restore will run Plan B on k0.
    expect(await sync.runGenericBatch([makePerfEditJob(k0, beforePerf0, 1.4)])).toBe(true);

    // Queue a pre-click edit on k1 (MUST be written by Step 3 flush — kills MW7-19!).
    sync.enqueue(makePerfEditJob(k1, beforePerf1, 1.7));

    // Capture writesActive AND canWriteKind(k) during Step 8's read (while restoreRunning is true, writesActive is STILL true, and BEFORE Plan B's journalStart adds an in-flight entry — kills N49!).
    const ALL_KINDS: WriteKind[] = ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep'];
    let writesActiveDuringRead = false;
    let canWriteDuringRead: Record<string, boolean> = {};
    const origGetAreas = mock.getLightingAreas.bind(mock);
    vi.spyOn(mock, 'getLightingAreas').mockImplementationOnce(async () => {
      writesActiveDuringRead = mkbw.restoreRunning && mkbw.writesActive;
      canWriteDuringRead = Object.fromEntries(ALL_KINDS.map((k) => [k, mkbw.canWriteKind(k)]));
      return origGetAreas();
    });

    // Pause Plan B right before k0's 04 02 write so we can exercise EVERY gate mid-restore!
    const gateHold = deferred<void>();
    const planBEntered = deferred<void>();
    const origSetPerf = mock.setPerformance.bind(mock);
    let pausedOnce = false;
    vi.spyOn(mock, 'setPerformance').mockImplementation(async (pos, p) => {
      if (!pausedOnce && pos.row === k0.row && pos.col === k0.col) {
        pausedOnce = true;
        planBEntered.resolve();
        await gateHold.promise;
      }
      return origSetPerf(pos, p);
    });

    const restoreP = mkbw.restoreFromBaseline(0);
    await planBEntered.promise;

    // Pre-click edit on k1 was written by Step 3 flush (NOT dropped!).
    expect((await mock.getPerformance(k1)).normalPress).toBe(1.7);

    // While restore runs: restoreRunning true, canWriteKind false for all kinds (including during Plan A read while writesActive is still true — kills N49), featureChecks & writesActive UNCHANGED (kills MW7-19)!
    expect(mkbw.restoreRunning).toBe(true);
    expect(writesActiveDuringRead).toBe(true);
    expect(mkbw.featureChecks.perf.ok).toBe(true);
    for (const k of ALL_KINDS) {
      expect(canWriteDuringRead[k], `canWriteKind(${k}) during Plan A read`).toBe(false);
      expect(mkbw.canWriteKind(k)).toBe(false);
      expect(device.canWrite(k)).toBe(false);
    }

    // 10 keymap edits through keymapStore's own path -> refused at queue gate, page put back AT ONCE (before restore ends, kills MW7-18 & MW7-38!), 1 toast, 0 keymap frames!
    clearToasts();
    const origKey0Code = keymap.values[0][k0.id];
    const origPerf0Press = perf.values[k0.id].normalPress;
    const framesBeforeEdits = mock.frameLog.length;
    keymap.activeLayer = 0;
    for (let i = 0; i < 10; i++) {
      keymap.applyKeycode([k0.id], 0x08 + i);
    }
    perf.apply([k0.id], () => ({ normalPress: 2.5 }), 'test-perf-during-restore');
    expect(sync.pendingCount()).toBe(0);
    // DESIGN v6.45b (MW7-38): keymap.values AND device.layer0 hold the keyboard's code IMMEDIATELY after the refused click, while Plan B is still running!
    expect(keymap.values[0][k0.id]).toBe(origKey0Code);
    expect(device.layer0[k0.id]).toBe(origKey0Code);
    expect(perf.values[k0.id].normalPress).toBe(origPerf0Press);
    const runningToasts = useToast().items.value.filter((t) => t.text === tr('mkbw.restore.running'));
    expect(runningToasts).toHaveLength(1);

    // Put a job directly into queue past enqueueRefusal -> must be dropped at release, NEVER written!
    let directDropped = false;
    let directWritten = false;
    enqueuePastGate(sync, {
      key: 'past-gate:1',
      kind: 'perf',
      label: 'past-gate',
      targets: [{ target: `perf:${k1.row},${k1.col}`, before: beforePerf1 }],
      write: async () => { directWritten = true; },
      verify: async () => true,
      onDrop: () => { directDropped = true; },
    });
    expect(sync.pendingCount()).toBe(1);

    // enableWrites() during Plan B -> refused with no change and 1 toast!
    const enRes = mkbw.enableWrites();
    expect(enRes).toEqual({ ok: false, reason: tr('mkbw.restore.running') });

    // Second restore while first runs -> refused with 0 frames! (kills MW7-21)
    const framesBefore2nd = mock.frameLog.length;
    const res2 = await mkbw.restoreFromBaseline(0);
    expect(res2).toEqual({ ok: false, message: tr('mkbw.restore.running') });
    expect(rawFramesSince(mock, framesBefore2nd)).toHaveLength(0);

    // Release Plan B -> first restore completes cleanly!
    gateHold.resolve();
    const res1 = await restoreP;
    expect(res1.ok, res1.message).toBe(true);
    await keymapReloadP;
    offProfile();

    // 0 keymap write frames during or after restore, and keymap page shows the keyboard's restored value!
    expect(writeFramesSince(mock, framesBeforeEdits).filter((f) => f[0] === FAMILY.LAYOUT && f[1] === 0x04)).toHaveLength(0);
    expect(keymap.values[0][k0.id]).toBe(origKey0Code);
    expect(device.layer0[k0.id]).toBe(origKey0Code);

    // Past-gate queued job was dropped at release, NEVER written!
    expect(directDropped).toBe(true);
    expect(directWritten).toBe(false);
    expect(sync.pendingCount()).toBe(0);

    // After restore: flag cleared, hold released, history resumed, canWriteKind restored!
    expect(mkbw.restoreRunning).toBe(false);
    expect(history.suspended).toBe(false);
    expect(mkbw.canWriteKind('perf')).toBe(true);
  });

  it('RG7 v6.26/v6.45d (MW7-17, MW7-23, C4D-R3): unexpected throw inside restore resolves with stopped + toast + lastErrorDetail and releases slot, hold, history, and flag', async () => {
    const { device, sync, mkbw, history, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforePerf = await mock.getPerformance(k0);

    // Force an unexpected throw inside the slot before phase 1 (step label defaults to phasePlanA).
    vi.spyOn(mock, 'addressFailures', 'get').mockImplementationOnce(() => {
      throw new TypeError('unexpected-boom');
    });

    clearToasts();
    sync.lastErrorDetail = null;
    const expectedMsg = tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanA'),
      reason: tr('mkbw.restore.whyError'),
    });
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({ ok: false, message: expectedMsg });
    expect(useToast().items.value.some((item) => item.kind === 'error' && item.text === expectedMsg)).toBe(true);
    expect(sync.lastErrorDetail).toContain('unexpected-boom');

    // Everything released cleanly: flag off, hold 0, slot free, history resumed, subsequent edits flush!
    expect(mkbw.restoreRunning).toBe(false);
    expect(sync.busy()).toBe(false);
    expect(history.suspended).toBe(false);
    expect(mkbw.canWriteKind('perf')).toBe(true);
    sync.enqueue(makePerfEditJob(k0, beforePerf, 1.6));
    await sync.flush();
    expect((await mock.getPerformance(k0)).normalPress).toBe(1.6);
  });

  it('RG7 v6.28/v6.29 (MW7-22, MW7-24, MW7-25, MW7-26, MW6-50): V28-1 slot wait behind E1->E2, poll blocked, reloadNow flush waits, switch/rename refused at once', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const p0 = await mock.getPerformance(k0);
    const p1 = await mock.getPerformance(k1);

    // V28-1: E1 is running; settle-style waiter queues E2 and awaits flush; restore clicked while E1 runs.
    const e1Gate = deferred<void>();
    const e1Started = deferred<void>();
    const origSetPerf = mock.setPerformance.bind(mock);
    let e1Done = false;
    let e2WrittenAfterRestoreRead = false;
    let restoreStartedReading = false;
    vi.spyOn(mock, 'setPerformance').mockImplementation(async (pos, p) => {
      if (!e1Done && pos.row === k0.row && pos.col === k0.col) {
        e1Started.resolve();
        await e1Gate.promise;
        e1Done = true;
      }
      if (restoreStartedReading && pos.row === k1.row && pos.col === k1.col && p.normalPress === 1.7) {
        e2WrittenAfterRestoreRead = true;
      }
      return origSetPerf(pos, p);
    });

    sync.enqueue(makePerfEditJob(k0, p0, 1.4));
    const e1Flush = sync.flush();
    await e1Started.promise;

    // Waiter queues E2 and awaits sync.flush() BEFORE restore clicks!
    const settleWaiter = e1Flush.then(() => {
      sync.enqueue(makePerfEditJob(k1, p1, 1.7));
      return sync.flush();
    });

    // Click restore while E1 runs (and hook Plan A's read to check E2 is finished first + check poll & switch/rename & reloadNow flush).
    const restoreReadGate = deferred<void>();
    const restoreInSlot = deferred<void>();
    const origGetLayout = mock.getLightingAreas.bind(mock);
    let heldSlotOnce = false;
    vi.spyOn(mock, 'getLightingAreas').mockImplementation(async () => {
      restoreStartedReading = true;
      if (!heldSlotOnce) {
        heldSlotOnce = true;
        restoreInSlot.resolve();
        await restoreReadGate.promise;
      }
      return origGetLayout();
    });

    const restoreP = mkbw.restoreFromBaseline(0);
    e1Gate.resolve();
    await settleWaiter;
    await restoreInSlot.promise;

    // V28-1 (kills MW7-24): E2 finished BEFORE restore's first read!
    expect(e2WrittenAfterRestoreRead).toBe(false);

    // No 02 03 01 poll read while restore holds the slot (kills MW7-22).
    restorePoll?.(); // temporarily un-hide document so only sync.busy() blocks poll
    const framesBeforePoll = mock.frameLog.length;
    await device.checkKeyboardProfile();
    expect(rawFramesSince(mock, framesBeforePoll)).toHaveLength(0);
    restorePoll = pauseProfilePoll();

    // Switch and rename clicked during restore -> refused AT ONCE with mkbw.restore.running and 0 frames (kills MW7-26).
    const framesBeforeSwitch = mock.frameLog.length;
    await expect(device.switchProfile(1)).rejects.toThrow(tr('mkbw.restore.running'));
    await expect(device.renameProfile(0, 'Blocked')).rejects.toThrow(tr('mkbw.restore.running'));
    expect(rawFramesSince(mock, framesBeforeSwitch)).toHaveLength(0);

    // reloadNow-style sync.flush() waits until restore ends (kills MW7-25)!
    let reloadFlushDone = false;
    const reloadFlushP = sync.flush().then(() => { reloadFlushDone = true; });
    await flushPromises();
    expect(reloadFlushDone).toBe(false);

    restoreReadGate.resolve();
    const res = await restoreP;
    expect(res.ok, res.message).toBe(true);
    await reloadFlushP;
    expect(reloadFlushDone).toBe(true);
    // Switch did NOT happen after restore ended.
    expect(device.activeProfile).toBe(0);
  });

  it('RG7 v6.30/v6.31/v6.33 (MW7-27, MW7-29..32): pins (a), (c), (e) — disconnect while waiting for slot & reconnect before release', async () => {
    // 1. Restore waiting for slot when keyboard disconnects -> ReportedError(whyLost), 0 frames, everything released.
    {
      const { sync, mkbw, history, mock } = await connectAndEnable('g60');
      const slotHold = deferred<void>();
      const slotTaken = deferred<void>();
      const holderP = sync.runGenericExclusive(() => null, async () => {
        slotTaken.resolve();
        await slotHold.promise;
      });
      await slotTaken.promise;

      const start = mock.frameLog.length;
      const restoreP = mkbw.restoreFromBaseline(0);
      await flushPromises();
      mock.replug();
      slotHold.resolve();
      await holderP;

      let caught: unknown = null;
      try {
        await restoreP;
      } catch (err) {
        caught = err;
      }
      expect(isReported(caught)).toBe(true);
      expect((caught as Error).message).toBe(tr('mkbw.restore.whyLost'));
      expect(writeFramesSince(mock, start)).toHaveLength(0);
      expect(mkbw.restoreRunning).toBe(false);
      expect(history.suspended).toBe(false);
    }

    // 2. Old slot holder kept pending across a RECONNECT to session 2, then released:
    //    0 frames on session 2, ReportedError(whyLost), hold & history released, session 2's queued edit KEPT & written! (kills MW7-29..32)
    {
      await resetEnv();
      const { device, sync, mkbw, history, mock: mock1 } = await connectAndEnable('g60');
      const slotHold = deferred<void>();
      const slotTaken = deferred<void>();
      const holderP = sync.runGenericExclusive(() => null, async () => {
        slotTaken.resolve();
        await slotHold.promise;
      });
      await slotTaken.promise;

      const restoreP = mkbw.restoreFromBaseline(0);
      await flushPromises();

      // Disconnect mock1 and connect mock2 BEFORE slotHold resolves!
      mock1.replug();
      const mock2 = createGenericMock('g60', { latencyMs: 0 });
      await reconnectMock(mock2);
      await mkbw.waitForFactsRead();
      expect(mkbw.writesActive).toBe(true);
      expect(mkbw.restoreRunning).toBe(false);

      // Queue an edit on session 2 BEFORE old restore's finally runs!
      const k0 = device.keys[0];
      const p0 = await mock2.getPerformance(k0);
      sync.enqueue(makePerfEditJob(k0, p0, 1.3));
      expect(sync.pendingCount()).toBe(1);

      const mock2Start = mock2.frameLog.length;
      slotHold.resolve();
      await holderP;

      let caught: unknown = null;
      try {
        await restoreP;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReportedError);
      expect((caught as Error).message).toBe(tr('mkbw.restore.whyLost'));
      // 0 frames from session 1's restore on mock2 (kills MW7-32).
      expect(writeFramesSince(mock2, mock2Start)).toHaveLength(0);
      // Session 2's queued edit was NOT dropped by session 1's finally (kills MW7-30)!
      expect(sync.pendingCount()).toBe(1);
      // Hold and history released (kills MW7-29, MW7-31) -> session 2's flush writes the edit!
      expect(history.suspended).toBe(false);
      await sync.flush();
      expect((await mock2.getPerformance(k0)).normalPress).toBe(1.3);
    }
  });
});

// =========================================================================
// 7. v6.44b: V44-2, V44-3, V44-4, V44-6, (R-b), and noserial dismiss on success only
// =========================================================================
describe('v6.44b: V44-2, V44-3, V44-4, V44-6, (R-b), and noserial dismiss', () => {
  it('V44-2: tryAutoResume in flight at click ends with writesEnabled true and grant right after finally', async () => {
    const { device, mkbw } = await connectAndEnable('g60');
    await device.disconnect({ flush: false });

    // Reconnect with a held read inside tryAutoResume's runFactsRead!
    const mock2 = createGenericMock('g60', { latencyMs: 0 });
    const resumeGate = deferred<void>();
    const resumeStarted = deferred<void>();
    const origGetAreas = mock2.getLightingAreas.bind(mock2);
    let heldOnce = false;
    vi.spyOn(mock2, 'getLightingAreas').mockImplementation(async () => {
      if (!heldOnce) {
        heldOnce = true;
        resumeStarted.resolve();
        await resumeGate.promise;
      }
      return origGetAreas();
    });

    await reconnectMock(mock2);
    await resumeStarted.promise;
    expect(mkbw.writesEnabled).toBe(false);

    // Click restore while tryAutoResume is in flight!
    const restoreP = mkbw.restoreFromBaseline(0);
    await flushPromises();
    resumeGate.resolve();

    const res = await restoreP;
    expect(res.ok, res.message).toBe(true);
    // Right after finally: writesEnabled is true AND Lock 1's normal grant is active!
    expect(mkbw.writesEnabled).toBe(true);
    expect(mock2.hasGenericGrant).toBe(true);
    expect(mkbw.writesActive).toBe(true);
  });

  it('V44-3 (Case A): after a restore that moved profile and succeeded (writes on), case-3 facts read runs once for new profile', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await mkbw.rebackupProfile();
    const k0 = device.keys[0];
    const p1Before = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Before, 1.4, 1)])).toBe(true);

    await device.switchProfile(0);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(0);
    expect(mkbw.profileFactsReady).toBe(true);

    const res = await mkbw.restoreFromBaseline(1);
    expect(res.ok, res.message).toBe(true);
    expect(device.activeProfile).toBe(1);
    // Wait for post-restore watcher work scheduled once in finally.
    await mkbw.waitForFactsRead();
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mkbw.writesActive).toBe(true);
  }, 45000);

  it('V44-3 (Case B): after a restore that stopped after Phase 1 with no stop set, watcher work runs once for profile 1 and executes its replug check', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    const { backup: backupP1 } = await mkbw.rebackupProfile();
    const k0 = device.keys[0];
    const p1Perf = await mock.getPerformance(k0);

    await device.switchProfile(0);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(0);

    // Seed a blocking journal entry for profile 1 whose `before` matches mock's profile 1 RAM, so replug check clears it!
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'p1:1', profile: 1, kind: 'perf', applied: 'onCommit',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: p1Perf }], state: 'stray',
      }],
    });
    mkbw.refresh();

    // File for profile 1 with brightness 255 -> Phase 1 moves to 1, precheckFile refuses with NO stop!
    const badP1File = structuredClone(backupP1);
    setBackupLightBase(badP1File, 0, { brightness: 255 });
    const res = await mkbw.restoreFromFile(badP1File);
    expect(res.ok).toBe(false);
    expect(device.activeProfile).toBe(1);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();

    await mkbw.waitForFactsRead();
    // Replug check ran for profile 1 and cleared the matching entry!
    expect(mkbw.lastReplugCheck?.profile).toBe(1);
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.profileFactsReady).toBe(true);
  }, 45000);

  it('V44-4: reconnect before old restore finally (with hold & slot taken), with blocking journal on new connection -> connect-time replug check runs and edits are not refused', async () => {
    const { device, sync, mkbw, history, mock: mock1 } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0 = await mock1.getPerformance(k0);

    // Pause restore 1 INSIDE its Plan A read so hold, slot, history.suspend, and restoreRunning are ALL held!
    const readHold = deferred<void>();
    const readEntered = deferred<void>();
    const origGetAreas = mock1.getLightingAreas.bind(mock1);
    vi.spyOn(mock1, 'getLightingAreas').mockImplementationOnce(async () => {
      readEntered.resolve();
      await readHold.promise;
      return origGetAreas();
    });

    const restore1P = mkbw.restoreFromBaseline(0);
    await readEntered.promise;
    expect(mkbw.restoreRunning).toBe(true);

    // Disconnect mock1, seed a matching blocking journal entry for mock2, and connect mock2 BEFORE restore 1 finishes!
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'c2:1', profile: 0, kind: 'perf', applied: 'onCommit',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: p0 }], state: 'stray',
      }],
    });
    mock1.replug();

    const mock2 = createGenericMock('g60', { latencyMs: 0 });
    await reconnectMock(mock2);
    // V44-4: restoreRunning is FALSE for session 2!
    expect(mkbw.restoreRunning).toBe(false);
    // Connect-time replug check runs (NOT dropped by scheduleFactsTask!) and clears the entry -> auto-resumes!
    await mkbw.waitForFactsRead();
    expect(mkbw.lastReplugCheck).not.toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.writesActive).toBe(true);

    // Edits on session 2 are NOT refused by enqueueRefusal!
    clearToasts();
    sync.enqueue(makePerfEditJob(k0, p0, 1.4));
    expect(sync.pendingCount()).toBe(1);
    expect(useToast().items.value.some((i) => i.text === tr('mkbw.restore.running'))).toBe(false);

    // Release restore 1's held read -> restore 1 fails with whyLost, releases hold & history, keeps session 2's edit -> session 2's flush writes it!
    const mock2Start = mock2.frameLog.length;
    readHold.resolve();
    const res1 = await restore1P;
    expect(res1.ok).toBe(false);
    // 0 frames from session 1 on mock2, session 2's queued edit kept, hold & history released (kills MW7-29..32)!
    expect(writeFramesSince(mock2, mock2Start)).toHaveLength(0);
    expect(sync.pendingCount()).toBe(1);
    expect(history.suspended).toBe(false);
    await sync.flush();
    expect((await mock2.getPerformance(k0)).normalPress).toBe(1.4);
  }, 30000);

  it('V44-6: every page read action refuses during a restore with exact shape, one toast, and 0 frames', async () => {
    const { mkbw, mock } = await connectAndEnable('g60');
    const hold = deferred<void>();
    const entered = deferred<void>();
    const origGetAreas = mock.getLightingAreas.bind(mock);
    let paused = false;
    vi.spyOn(mock, 'getLightingAreas').mockImplementation(async () => {
      if (!paused) {
        paused = true;
        entered.resolve();
        await hold.promise;
      }
      return origGetAreas();
    });

    const restoreP = mkbw.restoreFromBaseline(0);
    await entered.promise;
    const running = tr('mkbw.restore.running');
    const beforeReplug = mkbw.lastReplugCheck;
    const framesStart = mock.frameLog.length;

    // 1. rebackupProfile -> rejects ReportedError(running)
    clearToasts();
    let e2: unknown = null;
    try { await mkbw.rebackupProfile(); } catch (e) { e2 = e; }
    expect(isReported(e2)).toBe(true);
    expect((e2 as Error).message).toBe(running);
    expect(useToast().items.value.map((t) => t.text)).toEqual([running]);

    // 3. retryFactsRead -> resolves false
    clearToasts();
    expect(await mkbw.retryFactsRead()).toBe(false);
    expect(useToast().items.value.map((t) => t.text)).toEqual([running]);

    // 4. probeFeatures -> resolves undefined, no change
    clearToasts();
    expect(await mkbw.probeFeatures()).toBeUndefined();
    expect(useToast().items.value.map((t) => t.text)).toEqual([running]);

    // 5. keepCurrentValues -> resolves { ok: false, reason: running }
    clearToasts();
    expect(await mkbw.keepCurrentValues()).toEqual({ ok: false, reason: running });
    expect(useToast().items.value.map((t) => t.text)).toEqual([running]);

    // 6. runReplugCheck -> sets no result and returns refusal result with message = running
    clearToasts();
    const rReplug = await mkbw.runReplugCheck();
    expect(rReplug).toEqual({
      checkedCount: 0,
      stillDifferentCount: 0,
      comparisons: [],
      message: running,
      profile: null,
      failed: false,
    });
    expect(mkbw.lastReplugCheck).toBe(beforeReplug);
    expect(useToast().items.value.map((t) => t.text)).toEqual([running]);

    // 0 frames sent by any of the 6 refused page actions!
    expect(rawFramesSince(mock, framesStart)).toHaveLength(0);

    hold.resolve();
    const res = await restoreP;
    expect(res.ok, res.message).toBe(true);
  });

  it('(R-b): restore clicked while a facts-chain task is held sends 0 frames until that task ends', async () => {
    const { mkbw, mock } = await connectAndEnable('g60');
    const chainHold = deferred<void>();
    const chainEntered = deferred<void>();
    const origGetAreas = mock.getLightingAreas.bind(mock);
    let held = false;
    vi.spyOn(mock, 'getLightingAreas').mockImplementation(async () => {
      if (!held) {
        held = true;
        chainEntered.resolve();
        await chainHold.promise;
      }
      return origGetAreas();
    });

    const probeP = mkbw.probeFeatures();
    await chainEntered.promise;
    const framesAtClick = mock.frameLog.length;

    const restoreP = mkbw.restoreFromBaseline(0);
    await flushPromises();
    // 0 frames sent while the chain task is still held!
    expect(rawFramesSince(mock, framesAtClick)).toHaveLength(0);

    chainHold.resolve();
    await probeP;
    const res = await restoreP;
    expect(res.ok, res.message).toBe(true);
  });

  it('RG7 v6.24 noserial: dismisses ONLY ids shown at start (with stored <= shown) on success; stops dismiss nothing', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
      quirks: { serial: '00'.repeat(12) },
    });
    const k0 = device.keys[0];
    const p0 = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0, 1.5)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    expect(mkbw.activeNoSerial).toBe(true);
    seedStoredRecord(kbKey, {
      noserialUnchecked: { cOld: 2, cGrew: 2 },
    });
    mkbw.refresh();
    expect(mkbw.noserialUncheckedShown).toEqual({ cOld: 2, cGrew: 2 });

    // Case 1: Restore FAILS (mismatch on verify) -> noserialUnchecked untouched!
    const origGetPerf = mock.getPerformance.bind(mock);
    let failOnWrite = false;
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementation(async (pos, p) => {
      failOnWrite = true;
      return origSetPerf(pos, p);
    });
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      const p = await origGetPerf(pos);
      if (failOnWrite && pos.row === k0.row && pos.col === k0.col) return { ...p, normalPress: 2.8 };
      return p;
    });
    const rFail = await mkbw.restoreFromBaseline(0);
    expect(rFail.ok).toBe(false);
    expect(mkbw.noserialUncheckedShown).toEqual({ cOld: 2, cGrew: 2 });

    // Case 2: Restore SUCCEEDS while another page adds cNew: 3 and grows cGrew to 4 during the restore ->
    // ONLY cOld (2 <= 2) is dismissed; cGrew (4 > 2) and cNew (not shown at start) stay!
    vi.restoreAllMocks();
    const origGetAreas2 = mock.getLightingAreas.bind(mock);
    vi.spyOn(mock, 'getLightingAreas').mockImplementationOnce(async () => {
      seedStoredRecord(kbKey, {
        noserialUnchecked: { cOld: 2, cGrew: 4, cNew: 3 },
      });
      return origGetAreas2();
    });

    const rOk = await mkbw.restoreFromBaseline(0);
    expect(rOk.ok, rOk.message).toBe(true);
    const storedAfter = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(storedAfter.noserialUnchecked).toEqual({ cGrew: 4, cNew: 3 });
  }, 30000);
});

// =========================================================================
// 8. v6.45 / v6.45b: C4B-R1 trailing journal select phase (MW7-35) & C4A-R2 lock-1 E3 drop (MW7-37)
// =========================================================================
describe('v6.45 / v6.45b: C4B-R1 trailing journal select phase (MW7-35) & C4A-R2 lock-1 E3 drop (MW7-37)', () => {
  it('C4B-R1 (MW7-35): journal [perf on profile 1 (1.5 mm), profileSelect before 0] writes profile 1 first, then selects profile 0 last', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0Orig = await mock.getPerformance(k0);
    expect(p0Orig.normalPress).toBe(2.0);

    // Move to profile 1 and edit k0 so RAM on profile 1 is 1.8 mm (differing from before 1.5 mm).
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(1);
    const p1Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Orig, 1.8, 1)])).toBe(true);
    expect((await mock.getPerformance(k0)).normalPress).toBe(1.8);

    const kbKey = mkbw.activeKbKey!;
    const p1Before: Performance = { ...p1Orig, normalPress: 1.5, normalRelease: 1.5 };
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'c4br1:1', profile: 1, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p1Before }], state: 'differs',
        },
        {
          id: 'c4br1:2', profile: null, kind: 'profileSelect', applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 0 }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(tr('mkbw.restore.done', { n: 2 }));

    const writes = writeFramesSince(mock, start);
    const perfIdx = writes.findIndex((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02);
    const commitIdx = writes.findIndex((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x02 && f[2] === SAVE_GROUP.PERFORMANCE);
    const selectIdxs = writes
      .map((f, i) => (f[0] === FAMILY.GLOBAL && f[1] === 0x03 && f[2] === 0x02 ? i : -1))
      .filter((i) => i >= 0);

    // No 02 03 02 before 04 02; Plan B writes & commits profile 1 first; LAST write frame is 02 03 02 00 selecting profile 0!
    expect(perfIdx).toBeGreaterThanOrEqual(0);
    expect(commitIdx).toBeGreaterThan(perfIdx);
    expect(selectIdxs).toHaveLength(1);
    expect(selectIdxs[0]).toBe(writes.length - 1);
    expect(selectIdxs[0]).toBeGreaterThan(commitIdx);
    expect(writes[selectIdxs[0]].slice(0, 4)).toEqual([FAMILY.GLOBAL, 0x03, 0x02, 0x00]);

    // App and keyboard are now on profile 0; both journal entries removed.
    expect(device.activeProfile).toBe(0);
    await mkbw.waitForFactsRead();
    expect(await mock.getActiveProfile()).toBe(0);
    expect(mkbw.journal).toHaveLength(0);

    // Profile 0's perf was NOT overwritten (still 2.0 mm); profile 1's perf was restored to 1.5 mm!
    expect((await mock.getPerformance(k0)).normalPress).toBe(2.0);
    mock.setHardwareProfile(1);
    expect((await mock.getPerformance(k0)).normalPress).toBe(1.5);
  }, 30000);

  it('C4B-R1: trailing select phase read-back timing out stops with jobSelect label and keeps journal entries', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    const p1Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Orig, 1.8, 1)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    const p1Before: Performance = { ...p1Orig, normalPress: 1.5, normalRelease: 1.5 };
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'selto:1', profile: 1, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p1Before }], state: 'differs',
        },
        {
          id: 'selto:2', profile: null, kind: 'profileSelect', applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 0 }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    // Time out the 02 03 01 read-back right after 02 03 02 00 is written.
    let selectWritten = false;
    const origSetProf = mock.setActiveProfile.bind(mock);
    vi.spyOn(mock, 'setActiveProfile').mockImplementation(async (p) => {
      selectWritten = true;
      return origSetProf(p);
    });
    const origGetProf = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
      if (selectWritten) throw new TransportTimeoutError([0x02, 0x03, 0x01]);
      return origGetProf();
    });

    const res = await mkbw.restoreJournal();
    expect(res.ok).toBe(false);
    expect(res.message).toContain(`Khôi phục dừng ở ${tr('mkbw.restore.jobSelect', { n: 1 })}:`);
    // Original journal entries MUST stay because the trailing select phase failed!
    expect(mkbw.journal.some((e) => e.id === 'selto:1')).toBe(true);
    expect(mkbw.journal.some((e) => e.id === 'selto:2')).toBe(true);
  }, 30000);

  it('C4B-R1: select-only journal sends only the select write frame (no Plan A/B reads) and obeys start check', async () => {
    // 1. Select-only journal while on profile 1 -> only 02 03 02 00 write frame, no 04 01 / 05 01 / 03 01 reads.
    {
      const { device, mkbw, mock } = await connectAndEnable('g60');
      await device.switchProfile(1);
      await mkbw.waitForFactsRead();
      expect(device.activeProfile).toBe(1);

      const kbKey = mkbw.activeKbKey!;
      seedStoredRecord(kbKey, {
        journal: [{
          id: 'selonly:1', profile: null, kind: 'profileSelect', applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 0 }], state: 'differs',
        }],
      });
      mkbw.refresh();

      const start = mock.frameLog.length;
      const res = await mkbw.restoreJournal();
      expect(res.ok, res.message).toBe(true);
      expect(res.message).toBe(tr('mkbw.restore.done', { n: 1 }));

      const writes = writeFramesSince(mock, start);
      expect(writes).toHaveLength(1);
      expect(writes[0].slice(0, 4)).toEqual([FAMILY.GLOBAL, 0x03, 0x02, 0x00]);
      // No Plan A/B reads (04 01, 05 01, 06 01) sent at all before followRestoredProfile!
      const raw = rawFramesSince(mock, start);
      const selectFrameIdx = raw.findIndex((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x03 && f[2] === 0x02);
      const framesBeforeSelect = raw.slice(0, selectFrameIdx);
      expect(framesBeforeSelect).toHaveLength(0);

      expect(device.activeProfile).toBe(0);
      expect(mkbw.journal).toHaveLength(0);
      await mkbw.waitForFactsRead();
    }

    // 2. Select-only journal with failed 02 03 01 address -> refused at start check with 0 write frames.
    {
      await resetEnv();
      const mkbw = useMkbwStore();
      const mBad = createGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 03 01' } });
      await reconnectMock(mBad);
      await mkbw.waitForFactsRead();
      expect(mBad.addressFailures.has('02 03 01')).toBe(true);

      const kbKey = mkbw.activeKbKey!;
      seedStoredRecord(kbKey, {
        journal: [{
          id: 'selbad:1', profile: null, kind: 'profileSelect', applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 1 }], state: 'differs',
        }],
      });
      mkbw.refresh();

      const start = mBad.frameLog.length;
      const res = await mkbw.restoreJournal();
      expect(res.ok).toBe(false);
      expect(res.message).toBe(tr('mkbw.feat.noEcho', { cmd: '02 03 01' }));
      expect(writeFramesSince(mBad, start)).toHaveLength(0);
    }
  }, 30000);

  it('C4A-R2 (MW7-37): restore phase refused by Lock 1 WritesDeniedError inside runGenericBatch names the job and E3 sentence (never whyError)', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const beforePerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, beforePerf, 1.4)])).toBe(true);
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'mw737:1', profile: 0, kind: 'perf', applied: 'onCommit',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: beforePerf }], state: 'differs',
      }],
    });
    mkbw.refresh();

    // Simulate Lock 1 throwing WritesDeniedError at Step 0 (before any journal entry) inside runGenericBatch.
    const denyEntry = { all: true as const, reason: 'testKill', since: '0.3.2' };
    const origBeforeBatch = capturedGenericHooks!.beforeBatch;
    capturedGenericHooks!.beforeBatch = () => {
      capturedGenericHooks!.beforeBatch = origBeforeBatch;
      throw new WritesDeniedError(denyEntry);
    };

    const res = await mkbw.restoreJournal();
    expect(res.ok).toBe(false);
    const perfLabel = tr('mkbw.restore.jobPerf', { key: device.legend(k0) });
    expect(res.message).toBe(tr('mkbw.restore.stopped', {
      what: perfLabel,
      reason: deniedText(denyEntry),
    }));
    expect(res.message).not.toContain(tr('mkbw.restore.whyError'));
  });
});

// =========================================================================
// 9. v6.45c (MW7-39): step 14 settles only entries whose every target is covered by source
// =========================================================================
describe('v6.45c (MW7-39): journal settling removes only entries whose every target is covered by source', () => {
  it('baseline restore of profile 1 removes profile-1 perf entry and KEEPS profileName:2 and profileSelect (memory & storage)', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];

    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await mkbw.rebackupProfile();
    const p1Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Orig, 1.4, 1)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'v45c:1', profile: 1, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p1Orig }], state: 'differs',
        },
        {
          id: 'v45c:2', profile: null, kind: 'profileName', applied: 'atOnce',
          targets: [{ target: 'profileName:2', before: 'OrigP3' }], state: 'differs',
        },
        {
          id: 'v45c:3', profile: null, kind: 'profileSelect', applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 0 }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreFromBaseline(1);
    expect(res.ok, res.message).toBe(true);

    // In-memory journal: perf entry removed, profileName:2 and profileSelect KEPT!
    expect(mkbw.journal.map((e) => e.id)).toEqual(['v45c:2', 'v45c:3']);
    // Stored record: identical — perf entry removed, profileName:2 and profileSelect KEPT!
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['v45c:2', 'v45c:3']);
    // Keyboard stays on profile 1 (baseline restore never ran a select to 0).
    expect(device.activeProfile).toBe(1);
  }, 30000);

  it('journal restore of [perf on profile 1, profileName:2, profileSelect before 0] removes all three and ends on profile 0', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];

    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    const p1Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Orig, 1.4, 1)])).toBe(true);
    expect(await mock.getProfileName(2)).not.toBe('OrigP3');

    const kbKey = mkbw.activeKbKey!;
    const p1Before: Performance = { ...p1Orig, normalPress: 1.5, normalRelease: 1.5 };
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'v45cj:1', profile: 1, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p1Before }], state: 'differs',
        },
        {
          id: 'v45cj:2', profile: null, kind: 'profileName', applied: 'atOnce',
          targets: [{ target: 'profileName:2', before: 'OrigP3' }], state: 'differs',
        },
        {
          id: 'v45cj:3', profile: null, kind: 'profileSelect', applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 0 }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);

    // All three entries removed from BOTH in-memory journal and localStorage!
    expect(mkbw.journal).toHaveLength(0);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal).toHaveLength(0);
    expect(device.activeProfile).toBe(0);
    await mkbw.waitForFactsRead();
    expect(await mock.getActiveProfile()).toBe(0);
    expect(await mock.getProfileName(2)).toBe('OrigP3');
  }, 30000);

  it('journal entry whose before is malformed (perf before not an object) stays in memory and storage after an ok journal restore', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'v45cm:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p0Orig }], state: 'differs',
        },
        {
          id: 'v45cm:2', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k1.row},${k1.col}`, before: 'not-a-perf-object' }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);

    // Valid entry v45cm:1 settled; malformed entry v45cm:2 KEPT in memory AND storage!
    expect(mkbw.journal.map((e) => e.id)).toEqual(['v45cm:2']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['v45cm:2']);
  }, 30000);
});

// =========================================================================
// 10. RGB sleep (v6.45c: 1–4) and lead mutant kills (D17, D13)
// =========================================================================
describe('RGB sleep (v6.45c) and mutant kills D17 & D13', () => {
  it('RGB sleep (1): noEcho on 02 0D 01 at init refuses restore with RGB sleep value at start check with 0 write frames', async () => {
    const { mkbw, mock, backup } = await connectAndEnable('g60', {
      quirks: { noEchoOn: '02 0d 01' },
    });
    expect(mock.addressFailures.has('02 0d 01')).toBe(true);
    expect(backup.global.rgbSleep).toBeNull();

    // Picked file holding an RGB sleep value -> refused at start check with noEcho for 02 0D 01, 0 write frames.
    const fileWithSleep = structuredClone(backup);
    fileWithSleep.global.rgbSleep = 15;
    const startFile = mock.frameLog.length;
    const resFile = await mkbw.restoreFromFile(fileWithSleep);
    expect(resFile).toEqual({ ok: false, message: tr('mkbw.feat.noEcho', { cmd: '02 0D 01' }) });
    expect(writeFramesSince(mock, startFile)).toHaveLength(0);

    // Journal holding an rgbSleep entry -> refused at start check the same way, 0 write frames.
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'rgbs1:1', profile: null, kind: 'rgbSleep', applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 15 }], state: 'differs',
      }],
    });
    mkbw.refresh();
    const startJour = mock.frameLog.length;
    const resJour = await mkbw.restoreJournal();
    expect(resJour).toEqual({ ok: false, message: tr('mkbw.feat.noEcho', { cmd: '02 0D 01' }) });
    expect(writeFramesSince(mock, startJour)).toHaveLength(0);
  }, 30000);

  it('RGB sleep (2): real 02 0D 01 timeout at init is NOT a start refusal; answering in Plan A writes RGB sleep and ends with mkbw.restore.done', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;

    // Make 02 0D 01 time out through the mock's real timeout path during the facts init read (auto-on).
    mock.setReplyOverride((req) => (req[0] === FAMILY.GLOBAL && req[1] === 0x0d && req[2] === 0x01 ? null : undefined));
    const mkbw = useMkbwStore();
    const { baseline: backup } = await waitForAutoWrites(mkbw);
    expect(backup.global.rgbSleep).toBeNull();
    expect(mock.addressFailures.has('02 0d 01')).toBe(false);
    expect(mkbw.featureChecks.rgbSleep.ok).toBe(false);
    expect(mock.stats.timeouts).toBeGreaterThanOrEqual(1);

    // Now let the mock answer 02 0D 01 during Plan A (mock holds 0; source holds 30).
    mock.setReplyOverride(undefined);
    const fileWithSleep = structuredClone(backup);
    fileWithSleep.global.rgbSleep = 30;

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromFile(fileWithSleep);
    expect(res).toEqual({ ok: true, message: tr('mkbw.restore.done', { n: 1 }) });

    const rgbWrites = writeFramesSince(mock, start).filter(
      (f) => f[0] === FAMILY.GLOBAL && f[1] === 0x0d && f[2] === 0x00,
    );
    expect(rgbWrites).toHaveLength(1);
    expect(rgbWrites[0].slice(0, 5)).toEqual([FAMILY.GLOBAL, 0x0d, 0x00, 30, 0]);
    expect(await mock.getRgbSleep()).toBe(30);
  }, 30000);

  it('RGB sleep (3): real 02 0D 01 timeout in Plan A read stops at phasePlanA with readErrorText (timeout) and 0 write frames', async () => {
    const { mkbw, mock } = await connectAndEnable('g60');

    // Time out 02 0D 01 through the mock's real timeout path during Plan A's readRestoreProfile.
    mock.setReplyOverride((req) => (req[0] === FAMILY.GLOBAL && req[1] === 0x0d && req[2] === 0x01 ? null : undefined));
    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({
      ok: false,
      message: tr('mkbw.restore.stopped', {
        what: tr('mkbw.restore.phasePlanA'),
        reason: tr('mkbw.readWhy.timeout'),
      }),
    });
    expect(writeFramesSince(mock, start)).toHaveLength(0);
  }, 30000);

  it('RGB sleep (4, H2): mock where 02 0D 01 never answers succeeds for baseline (rgbSleep null) and journal (no rgbSleep) with 0 02 0D 01 reads and 0 RGB sleep writes', async () => {
    const { device, sync, mkbw, mock, backup } = await connectAndEnable('g60', {
      quirks: { missing: '02 0d 01' },
    });
    expect(backup.global.rgbSleep).toBeNull();
    expect(mkbw.featureChecks.rgbSleep.ok).toBe(false);

    const k0 = device.keys[0];
    const origPerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, origPerf, 1.5, 0)])).toBe(true);

    // 1. Baseline restore (source.rgbSleep === null): 0 02 0D 01 reads, 0 02 0D 00 writes, succeeds.
    const startBase = mock.frameLog.length;
    const resBase = await mkbw.restoreFromBaseline(0);
    expect(resBase).toEqual({ ok: true, message: tr('mkbw.restore.done', { n: 1 }) });
    const baseFrames = rawFramesSince(mock, startBase);
    expect(baseFrames.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x0d && f[2] === 0x01)).toBe(false);
    expect(baseFrames.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x0d && f[2] === 0x00)).toBe(false);
    expect((await mock.getPerformance(k0)).normalPress).toBe(origPerf.normalPress);

    // 2. Journal restore with no rgbSleep entry: 0 02 0D 01 reads, 0 02 0D 00 writes, succeeds.
    expect(await sync.runGenericBatch([makePerfEditJob(k0, origPerf, 1.6, 0)])).toBe(true);
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'h2j:1', profile: 0, kind: 'perf', applied: 'onCommit',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: origPerf }], state: 'differs',
      }],
    });
    mkbw.refresh();

    const startJour = mock.frameLog.length;
    const resJour = await mkbw.restoreJournal();
    expect(resJour).toEqual({ ok: true, message: tr('mkbw.restore.done', { n: 1 }) });
    const jourFrames = rawFramesSince(mock, startJour);
    expect(jourFrames.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x0d && f[2] === 0x01)).toBe(false);
    expect(jourFrames.some((f) => f[0] === FAMILY.GLOBAL && f[1] === 0x0d && f[2] === 0x00)).toBe(false);
    expect((await mock.getPerformance(k0)).normalPress).toBe(origPerf.normalPress);
    expect(mkbw.journal).toHaveLength(0);
  }, 30000);

  it('D17: each restore phase ends its Lock 1 grant in finally (hasGenericGrant false between Phase 1 and Plan A read, and right after a stopped phase)', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];

    // Capture baseline for profile 1, edit a keymap + perf cell on profile 1, then switch back to profile 0.
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await mkbw.rebackupProfile();
    const p1Perf = await mock.getPerformance(k0);
    const p1Code = await mock.getKeycode(k0, 0);
    expect(await sync.runGenericBatch([
      {
        key: 'e:d17:km', group: SAVE_GROUP.LAYOUT, profile: 1, kind: 'keymap', label: 'km',
        targets: [{ target: `keymap:0:${k0.row},${k0.col}`, before: p1Code }],
        write: async (t) => { await t.setKeycode(k0, p1Code === 0x04 ? 0x05 : 0x04, 0); },
        verify: async (t) => (await t.getKeycode(k0, 0)) === (p1Code === 0x04 ? 0x05 : 0x04),
      },
      makePerfEditJob(k0, p1Perf, 1.4, 1),
    ])).toBe(true);
    await device.switchProfile(0);
    await mkbw.waitForFactsRead();

    // 1. Between Phase 1 (profile select) and Plan A's read: observe mock.hasGenericGrant on the first 02 0D 01 read of Plan A.
    let phase1Sent = false;
    let grantAtPlanAFirstRead: boolean | null = null;
    mock.setReplyOverride((req) => {
      if (req[0] === FAMILY.GLOBAL && req[1] === 0x03 && req[2] === 0x02 && req[3] === 1) {
        phase1Sent = true;
      } else if (phase1Sent && grantAtPlanAFirstRead === null && req[0] === FAMILY.GLOBAL && req[1] === 0x0d && req[2] === 0x01) {
        grantAtPlanAFirstRead = mock.hasGenericGrant;
      }
      return undefined;
    });

    const resOk = await mkbw.restoreFromBaseline(1);
    expect(resOk.ok, resOk.message).toBe(true);
    expect(phase1Sent).toBe(true);
    expect(grantAtPlanAFirstRead).toBe(false);
    await mkbw.waitForFactsRead();

    // 2. After a phase that stopped (without t.stopGenericWrites): edit k0 again, turn writes off, and fail Plan B on step-1 02 03 01 timeout.
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Perf, 1.6, 1)])).toBe(true);
    mock.endGenericWrites();
    mkbw.writesEnabled = false;
    mkbw.sessionStop = { at: '2026-12-09T00:00:00.000Z', kind: 'timeout', reason: 'test stop' };
    expect(mock.hasGenericGrant).toBe(false);

    // Timeout ONLY the 3rd 02 03 01 read (1 & 2 are Plan A's read start/end; 3 is Plan B batch step 1, which drops unwritten with no stop).
    let activeReads = 0;
    mock.setReplyOverride((req) => {
      if (req[0] === FAMILY.GLOBAL && req[1] === 0x03 && req[2] === 0x01) {
        activeReads++;
        if (activeReads === 3) return null;
      }
      return undefined;
    });

    // Observe mock.hasGenericGrant inside sync.dropQueued (called in inner finally RIGHT after runRestorePhase returns, BEFORE outer finally's syncGrant).
    let grantRightAfterStoppedPhase: boolean | null = null;
    const origDropQueued = sync.dropQueued.bind(sync);
    vi.spyOn(sync, 'dropQueued').mockImplementation((reason: string) => {
      if (grantRightAfterStoppedPhase === null) grantRightAfterStoppedPhase = mock.hasGenericGrant;
      return origDropQueued(reason);
    });

    const resStopped = await mkbw.restoreFromBaseline(1);
    mock.setReplyOverride(undefined);
    expect(resStopped.ok).toBe(false);
    expect(resStopped.message).toContain(tr('mkbw.restore.whyTimeout'));
    expect(grantRightAfterStoppedPhase).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
  }, 45000);

  it('D13: outer finally dropQueued drops an edit enqueued after runGenericExclusive resolves while hold is still in force', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const origPerf0 = await mock.getPerformance(k0);
    const origPerf1 = await mock.getPerformance(k1);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, origPerf0, 1.5, 0)])).toBe(true);

    // Wrap sync.runGenericExclusive: after the real exclusive slot resolves (and inner finally's dropQueued already ran),
    // while sync.hold() is still active, put a normal edit job into the queue so ONLY runRestore's outer finally dropQueued can clear it.
    let dropReason: string | null = null;
    let editWriteCalled = false;
    const origExclusive = sync.runGenericExclusive.bind(sync);
    vi.spyOn(sync, 'runGenericExclusive').mockImplementationOnce(async (gate, fn) => {
      const out = await origExclusive(gate, fn);
      enqueuePastGate(sync, {
        key: 'd13:post-slot-edit',
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        label: 'D13 post-slot edit',
        targets: [{ target: `perf:${k1.row},${k1.col}`, before: origPerf1 }],
        write: async (t) => {
          editWriteCalled = true;
          await t.setPerformance(k1, { ...origPerf1, normalPress: 1.7, normalRelease: 1.7 });
        },
        verify: async (t) => (await t.getPerformance(k1)).normalPress === 1.7,
        onDrop: (reason) => { dropReason = reason; },
      });
      expect(sync.pendingCount()).toBe(1);
      return out;
    });

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);

    // After runRestore resolves and hold is released: queue is empty, dropped reason carries mkbw.restore.running, and flushing sends 0 frames for k1.
    expect(sync.pendingCount()).toBe(0);
    expect(dropReason).toBe(`D13 post-slot edit: ${tr('mkbw.restore.running')}`);
    expect(editWriteCalled).toBe(false);

    await sync.flush();
    expect(editWriteCalled).toBe(false);
    const k1Writes = writeFramesSince(mock, start).filter(
      (f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02 && f[2] === k1.row && f[3] === k1.col,
    );
    expect(k1Writes).toHaveLength(0);
    expect((await mock.getPerformance(k1)).normalPress).toBe(origPerf1.normalPress);
  }, 30000);
});

// =========================================================================
// 11. v6.45d / v6.45e (C4D-R1, C4D-R2, C4D-R3, MW7-43): journal before validation, LED page recovery, journalUnusable, no slot rejection
// =========================================================================
describe('v6.45d/v6.45e (C4D-R1, C4D-R2, C4D-R3, MW7-43): journal before validation, LED pages, journalUnusable, and slot throw catch', () => {
  const doneWithUnusable = (n: number, m: number): string =>
    `${tr('mkbw.restore.done', { n })} ${tr('mkbw.restore.journalUnusable', { m })}`;

  it('R1a: [malformed perf on k0, good perf on k0] -> earliest decides, 0 write frames for k0, both entries stay, result done {n: 0} + journalUnusable {m: 1}', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'r1a:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: 'not-a-perf-object' }], state: 'differs',
        },
        {
          id: 'r1a:2', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p0Orig }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: doneWithUnusable(0, 1) });
    const k0Writes = writeFramesSince(mock, start).filter(
      (f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02 && f[2] === k0.row && f[3] === k0.col,
    );
    expect(k0Writes).toHaveLength(0);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['r1a:1', 'r1a:2']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['r1a:1', 'r1a:2']);
  }, 30000);

  it('R1b: [good perf on k0, malformed perf on k0] -> k0 written from p0Orig, first entry removed, second stays, result done {n: 1} + journalUnusable {m: 1}', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'r1b:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p0Orig }], state: 'differs',
        },
        {
          id: 'r1b:2', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: 42 }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: doneWithUnusable(1, 1) });
    const k0Writes = writeFramesSince(mock, start).filter(
      (f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02 && f[2] === k0.row && f[3] === k0.col,
    );
    expect(k0Writes).toHaveLength(1);
    expect((await mock.getPerformance(k0)).normalPress).toBe(p0Orig.normalPress);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['r1b:2']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['r1b:2']);
  }, 30000);

  it('R2a: adv entry with before {} -> 0 frames for cell, entry stays, resolves with journalUnusable {m: 1} and no verify mismatch text', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'r2a:1', profile: 0, kind: 'advanced', applied: 'onCommit',
        targets: [{ target: `adv:${k0.row},${k0.col}`, before: {} }], state: 'differs',
      }],
    });
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: doneWithUnusable(0, 1) });
    expect(res.message).not.toContain('vẫn khác bản sao lưu');
    expect(writeFramesSince(mock, start).filter((f) => f[0] === FAMILY.ADVANCED)).toHaveLength(0);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['r2a:1']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['r2a:1']);
  }, 30000);

  it('v6.45e scope (lead F8): journal restore of profile 0 ignores an unusable entry of profile 1 (exact done {n: 1}, no journalUnusable, that entry stays)', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const origPerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, origPerf, 1.5, 0)])).toBe(true);
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'f8good:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: origPerf }], state: 'differs',
        },
        {
          id: 'f8other:1', profile: 1, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: 'not-a-perf-object' }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: tr('mkbw.restore.done', { n: 1 }) });
    expect((await mock.getPerformance(k0)).normalPress).toBe(origPerf.normalPress);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['f8other:1']);
  }, 30000);

  it('v6.45e scope (lead F9): baseline restore does not count an unusable global entry it does not hold (select before 99 stays, no journalUnusable)', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const origPerf = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, origPerf, 1.5, 0)])).toBe(true);
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'f9perf:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: origPerf }], state: 'differs',
        },
        {
          id: 'f9sel:1', profile: null, kind: 'profileSelect', applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 99 }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({ ok: true, message: tr('mkbw.restore.done', { n: 1 }) });
    expect(mkbw.journal.map((e) => e.id)).toEqual(['f9sel:1']);
  }, 30000);

  it('v6.45e scope (lead F15): a journal of global entries counts the start profile, not the trailing select\'s profile', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    expect(device.activeProfile).toBe(0);
    const k0 = device.keys[0];
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'f15sel:1', profile: null, kind: 'profileSelect', applied: 'atOnce',
          targets: [{ target: 'profileSelect', before: 1 }], state: 'differs',
        },
        {
          id: 'f15p1:1', profile: 1, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: 'not-a-perf-object' }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(res.message).not.toContain(tr('mkbw.restore.journalUnusable', { m: 1 }));
    expect(device.activeProfile).toBe(1);
    expect(await mock.getActiveProfile()).toBe(1);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['f15p1:1']);
  }, 30000);

  it('R2b: perf entry with before { mode: 1 } -> resolves with journalUnusable {m: 1} and no RangeError, 0 frames for cell, entry stays', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'r2b:1', profile: 0, kind: 'perf', applied: 'onCommit',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: { mode: 1 } }], state: 'differs',
      }],
    });
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: doneWithUnusable(0, 1) });
    expect(res.message).not.toContain('RangeError');
    expect(writeFramesSince(mock, start).filter((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02)).toHaveLength(0);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['r2b:1']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['r2b:1']);
  }, 30000);

  it('R2c: keymap entry with before 1.5 -> 0 frames for it, entry stays, resolves with journalUnusable {m: 1}', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'r2c:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${k0.row},${k0.col}`, before: 1.5 }], state: 'differs',
      }],
    });
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: doneWithUnusable(0, 1) });
    expect(writeFramesSince(mock, start).filter((f) => f[0] === FAMILY.LAYOUT)).toHaveLength(0);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['r2c:1']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['r2c:1']);
  }, 30000);

  it('Select out of range: profileSelect before === profileCount -> no 02 03 02 frame, entry stays, resolves with journalUnusable {m: 1}', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    expect(device.profileCount).toBe(4);
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'sel:1', profile: null, kind: 'profileSelect', applied: 'atOnce',
        targets: [{ target: 'profileSelect', before: device.profileCount }], state: 'differs',
      }],
    });
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: doneWithUnusable(0, 1) });
    const selectFrames = writeFramesSince(mock, start).filter(
      (f) => f[0] === FAMILY.GLOBAL && f[1] === 0x03 && f[2] === 0x02,
    );
    expect(selectFrames).toHaveLength(0);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['sel:1']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['sel:1']);
  }, 30000);

  it('Mixed: good perf on k0 and bad perf on k1 -> k0 restored and removed, k1 stays, result done {n: 1} + journalUnusable {m: 1}', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const k1 = device.keys[1];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'mix:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p0Orig }], state: 'differs',
        },
        {
          id: 'mix:2', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k1.row},${k1.col}`, before: { mode: 1 } }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: doneWithUnusable(1, 1) });
    const writes = writeFramesSince(mock, start).filter((f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x02);
    expect(writes).toHaveLength(1);
    expect([writes[0][2], writes[0][3]]).toEqual([k0.row, k0.col]);
    expect((await mock.getPerformance(k0)).normalPress).toBe(p0Orig.normalPress);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['mix:2']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['mix:2']);
  }, 30000);

  it('C4D-R1 on baseline restore: entry with unusable before stays in memory and storage and appends journalUnusable {m: 1}', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'base:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p0Orig }], state: 'differs',
        },
        {
          id: 'base:2', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: { mode: 1 } }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({ ok: true, message: doneWithUnusable(1, 1) });
    expect(mkbw.journal.map((e) => e.id)).toEqual(['base:2']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['base:2']);
  }, 30000);

  it('v6.45e scope: baseline restore of profile 1 ignores unusable entry of profile 2 (exact done {n}, no journalUnusable, profile-2 entry stays)', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];

    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await mkbw.rebackupProfile();
    const p1Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p1Orig, 1.4, 1)])).toBe(true);

    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [
        {
          id: 'scope:1', profile: 1, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: p1Orig }], state: 'differs',
        },
        {
          id: 'scope:2', profile: 2, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${k0.row},${k0.col}`, before: { mode: 1 } }], state: 'differs',
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreFromBaseline(1);
    expect(res).toEqual({ ok: true, message: tr('mkbw.restore.done', { n: 1 }) });
    expect(mkbw.journal.map((e) => e.id)).toEqual(['scope:2']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['scope:2']);
  }, 30000);

  it('v6.45e (MW7-43): fresh connection with blocking LED page journal (no facts read, unknown ledCount) writes page, ends done {n: 1}, and removes entry', async () => {
    // Obtain kbKey for g60, then start a clean Pinia app with a fresh transport that never ran facts read or 02 08 00.
    const probeDevice = useDeviceStore();
    const probeMkbw = useMkbwStore();
    await probeDevice.connectGenericMock('g60', { latencyMs: 0 });
    const kbKey = probeMkbw.activeKbKey!;
    await probeDevice.disconnect({ flush: false });

    setActivePinia(createPinia());
    clearToasts();
    localStorage.clear();

    const desiredPage0: LedRecord[] = Array.from(
      { length: LED_RECORDS_PER_PACKET },
      (_, i) => ({ r: (10 + i * 7) & 0xff, g: 40, b: 90, custom: true }),
    );
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'mw743:1', profile: 0, kind: 'ledPage', applied: 'onCommit', state: 'differs',
        targets: [{ target: 'ledPage:0,0', before: desiredPage0 }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => (req[0] === FAMILY.GLOBAL && req[1] === 0x08 && req[2] === 0x00 ? null : undefined),
    });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    // Preconditions: no facts read, 02 08 00 unanswered during connect replug check, ledCount(0) is unknown (0).
    expect(mkbw.factsReadDone).toBe(false);
    expect(mock.ledCount(0)).toBe(0);
    expect(mkbw.hasBlockingJournal).toBe(true);

    mock.setReplyOverride(undefined);
    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: tr('mkbw.restore.done', { n: 1 }) });

    const ledWrites = writeFramesSince(mock, start).filter(
      (f) => f[0] === FAMILY.LIGHTING && f[1] === 0x04 && f[2] === 0 && f[3] === 0,
    );
    expect(ledWrites).toHaveLength(1);
    expect(mkbw.journal).toHaveLength(0);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal).toHaveLength(0);
    const afterPage0 = (await mock.readLedMatrix(0, [0])).slice(0, LED_RECORDS_PER_PACKET);
    expect(afterPage0).toEqual(desiredPage0);
  }, 30000);

  it('v6.45e (MW7-43): non-last LED page with fewer records than a full page (judged by Plan A read) sends 0 frames, keeps entry, and reports journalUnusable {m: 1}', async () => {
    const probeDevice = useDeviceStore();
    const probeMkbw = useMkbwStore();
    await probeDevice.connectGenericMock('g60', { latencyMs: 0 });
    const kbKey = probeMkbw.activeKbKey!;
    await probeDevice.disconnect({ flush: false });

    setActivePinia(createPinia());
    clearToasts();
    localStorage.clear();

    const shortNonLastPage: LedRecord[] = Array.from(
      { length: 6 },
      (_, i) => ({ r: 20 + i, g: 30, b: 40, custom: true }),
    );
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'mw743:2', profile: 0, kind: 'ledPage', applied: 'onCommit', state: 'differs',
        targets: [{ target: 'ledPage:0,0', before: shortNonLastPage }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      overrideReply: (req) => (req[0] === FAMILY.GLOBAL && req[1] === 0x08 && req[2] === 0x00 ? null : undefined),
    });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(mkbw.factsReadDone).toBe(false);
    expect(mock.ledCount(0)).toBe(0);

    mock.setReplyOverride(undefined);
    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    expect(res).toEqual({ ok: true, message: doneWithUnusable(0, 1) });
    // Plan A's 02 08 00 read populated ledCount(0) (> 0) and judged page 0 as non-last -> 0 write frames!
    expect(mock.ledCount(0)).toBeGreaterThan(0);
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['mw743:2']);
    const stored = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['mw743:2']);
  }, 30000);

  it('v6.45e: clean restore has no journalUnusable sentence, and pins exact vi/en journalUnusable texts with toBe', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);

    // Clean baseline restore -> exact done sentence only, no journalUnusable sentence
    setLocale('vi');
    const cleanRes = await mkbw.restoreFromBaseline(0);
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.message).toBe('Đã khôi phục 1 giá trị.');

    // Pin exact vi and en texts of mkbw.restore.journalUnusable on real restoreJournal() results
    const kbKey = mkbw.activeKbKey!;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'txt:1', profile: 0, kind: 'perf', applied: 'onCommit', state: 'differs',
        targets: [{ target: `perf:${k0.row},${k0.col}`, before: { mode: 1 } }],
      }],
    });
    mkbw.refresh();

    setLocale('vi');
    expect(tr('mkbw.restore.journalUnusable', { m: 1 })).toBe(
      '1 giá trị trong nhật ký không đọc được nên ứng dụng không dùng và vẫn giữ trong nhật ký; nếu phím đang đúng, chọn “Giữ giá trị hiện tại”.',
    );
    const resVi = await mkbw.restoreJournal();
    expect(resVi.ok).toBe(true);
    expect(resVi.message).toBe(
      'Đã khôi phục 0 giá trị. 1 giá trị trong nhật ký không đọc được nên ứng dụng không dùng và vẫn giữ trong nhật ký; nếu phím đang đúng, chọn “Giữ giá trị hiện tại”.',
    );

    setLocale('en');
    expect(tr('mkbw.restore.journalUnusable', { m: 1 })).toBe(
      '1 value in the journal could not be read, so the app did not use it and kept it in the journal; if the keyboard is right, choose “Keep the keyboard\'s values”.',
    );
    const resEn = await mkbw.restoreJournal();
    expect(resEn.ok).toBe(true);
    expect(resEn.message).toBe(
      'Restored 0 values. 1 value in the journal could not be read, so the app did not use it and kept it in the journal; if the keyboard is right, choose “Keep the keyboard\'s values”.',
    );
  }, 30000);

  it('C4D-R3: unexpected throw during Phase 1 reports phaseProfile; throw after session ends reports whyLost', async () => {
    const { device, sync, mkbw } = await connectAndEnable('g60');
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();

    // 1) Throw inside Phase 1 (followRestoredProfile) while live -> phaseProfile + whyError
    vi.spyOn(device, 'followRestoredProfile').mockRejectedValueOnce(new Error('phase1-boom'));
    clearToasts();
    sync.lastErrorDetail = null;
    const expected1 = tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phaseProfile'),
      reason: tr('mkbw.restore.whyError'),
    });
    const res1 = await mkbw.restoreFromBaseline(0);
    expect(res1).toEqual({ ok: false, message: expected1 });
    expect(sync.lastErrorDetail).toBe('phase1-boom');
    expect(useToast().items.value.some((item) => item.kind === 'error' && item.text === expected1)).toBe(true);

    // 2) Throw during Phase 1 after session drops -> phaseProfile + whyLost
    vi.spyOn(device, 'followRestoredProfile').mockImplementationOnce(async () => {
      await device.disconnect({ flush: false });
      throw new Error('post-disconnect-boom');
    });
    sync.lastErrorDetail = null;
    const expected2 = tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phaseProfile'),
      reason: tr('mkbw.restore.whyLost'),
    });
    const res2 = await mkbw.restoreFromBaseline(0);
    expect(res2).toEqual({ ok: false, message: expected2 });
    expect(sync.lastErrorDetail).toBe('post-disconnect-boom');
  }, 30000);
});

// =========================================================================
// 12. C4d part-2 mutant kills (N60, N61, N62, N13, N12, N56, N16, N19, N67a, N67b, N68, N49)
// =========================================================================
describe('C4d part-2 mutant kills (N60, N61, N62, N13, N12, N56, N16, N19, N67a, N67b, N68, N49)', () => {
  it('N60: baseline stored under slot 0 with global.activeProfile = 1 gives noBackup {n: 1} with 0 frames', async () => {
    const { mkbw, mock, backup } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const rec = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!) as MkbwRecord;
    const backupId = rec.baselines[0];
    expect(backupId).toBeTruthy();

    // Valid mkb-backup/1 file (passes validateBackupFile) whose global.activeProfile disagrees with slot 0.
    const wrongProfileBackup = structuredClone(backup);
    wrongProfileBackup.global.activeProfile = 1;
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${backupId}`, JSON.stringify(wrongProfileBackup));

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({ ok: false, message: tr('mkbw.restore.noBackup', { n: 1 }) });
    expect(rawFramesSince(mock, start)).toHaveLength(0);
  }, 30000);

  it('N61: unreadable or newer-version stored record refuses restoreFromFile(valid) with e7 text and 0 frames (reads included)', async () => {
    const { mkbw, mock, backup } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;

    // 1) Newer version stored record -> mkbw.e7.newerVersion, 0 frames
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({ v: 99 }));
    mkbw.refresh();
    const startNewer = mock.frameLog.length;
    const resNewer = await mkbw.restoreFromFile(backup);
    expect(resNewer).toEqual({ ok: false, message: tr('mkbw.e7.newerVersion') });
    expect(rawFramesSince(mock, startNewer)).toHaveLength(0);

    // 2) Corrupt / unreadable stored record -> mkbw.e7.unreadable, 0 frames
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, '{not-valid-json');
    mkbw.refresh();
    const startBad = mock.frameLog.length;
    const resBad = await mkbw.restoreFromFile(backup);
    expect(resBad).toEqual({ ok: false, message: tr('mkbw.e7.unreadable') });
    expect(rawFramesSince(mock, startBad)).toHaveLength(0);
  }, 30000);

  it('N62: denylisted board refuses restore at KS1 check with deniedText(entry) and 0 frames', async () => {
    const { mkbw, mock } = await connectAndEnable('g60');
    const entry: WriteDenyEntry = { all: true, reason: 'testKill', since: '0.3.2' };
    const denylist = WRITE_DENYLIST as WriteDenyEntry[];
    denylist.push(entry);
    mkbw.refresh();
    try {
      expect(mkbw.denyEntry).toEqual(entry);
      const start = mock.frameLog.length;
      const res = await mkbw.restoreFromBaseline(0);
      expect(res).toEqual({ ok: false, message: deniedText(entry) });
      expect(rawFramesSince(mock, start)).toHaveLength(0);
    } finally {
      denylist.length = 0;
      mkbw.refresh();
    }
  }, 30000);

  it('N13: active profile mismatch at start of Plan A read returns stopped {phasePlanA, whyOtherProfile} with 0 write frames and 0 Plan A record reads', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);

    // Make Plan A's start 02 03 01 read report profile 1 while restoring profile 0.
    vi.spyOn(mock, 'getActiveProfile').mockResolvedValueOnce(1);
    const areasSpy = vi.spyOn(mock, 'getLightingAreas');
    const perfSpy = vi.spyOn(mock, 'getPerformance');
    const keymapSpy = vi.spyOn(mock, 'getKeymapRow');

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({
      ok: false,
      message: tr('mkbw.restore.stopped', {
        what: tr('mkbw.restore.phasePlanA'),
        reason: tr('mkbw.restore.whyOtherProfile'),
      }),
    });
    expect(writeFramesSince(mock, start)).toHaveLength(0);
    expect(areasSpy).not.toHaveBeenCalled();
    expect(perfSpy).not.toHaveBeenCalled();
    expect(keymapSpy).not.toHaveBeenCalled();
  }, 30000);

  it('N12: active profile changing during Plan A reads returns stopped {phasePlanA, profileChanged} with 0 write frames', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);

    let profileMoved = false;
    const origGetActive = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => (profileMoved ? 1 : origGetActive()));
    const origGetPerf = mock.getPerformance.bind(mock);
    vi.spyOn(mock, 'getPerformance').mockImplementationOnce(async (pos) => {
      profileMoved = true;
      return origGetPerf(pos);
    });

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res).toEqual({
      ok: false,
      message: tr('mkbw.restore.stopped', {
        what: tr('mkbw.restore.phasePlanA'),
        reason: tr('mkbw.backup.profileChanged'),
      }),
    });
    expect(writeFramesSince(mock, start)).toHaveLength(0);
  }, 30000);

  it('N56: failing Phase 1 profileSelect names phaseProfile, leaves activeProfile unchanged, fires no profile listener, and makes 0 Plan A reads', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(1);

    const listener = vi.fn();
    const offListener = device.onProfileChanged(listener);
    const followSpy = vi.spyOn(device, 'followRestoredProfile');
    const areasSpy = vi.spyOn(mock, 'getLightingAreas');
    const perfSpy = vi.spyOn(mock, 'getPerformance');
    vi.spyOn(mock, 'setActiveProfile').mockRejectedValueOnce(new TransportTimeoutError([0x02, 0x03, 0x02]));

    try {
      const res = await mkbw.restoreFromBaseline(0);
      expect(res.ok).toBe(false);
      expect(res.message).toContain(tr('mkbw.restore.phaseProfile'));
      expect(res.message).toContain(tr('mkbw.restore.jobSelect', { n: 1 }));
      expect(res.message).not.toContain(tr('mkbw.restore.phasePlanA'));
      expect(device.activeProfile).toBe(1);
      expect(followSpy).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
      expect(areasSpy).not.toHaveBeenCalled();
      expect(perfSpy).not.toHaveBeenCalled();
    } finally {
      offListener();
    }
  }, 30000);

  it('N16: releasing held restore A after disconnect/reconnect and restore B start does not clear restoreRunning or queue gate for B', async () => {
    const { device, sync, mkbw, mock: mock1 } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0 = await mock1.getPerformance(k0);

    // Hold restore A inside Plan A's read on session 1.
    const holdA = deferred<void>();
    const enteredA = deferred<void>();
    const origAreas1 = mock1.getLightingAreas.bind(mock1);
    vi.spyOn(mock1, 'getLightingAreas').mockImplementationOnce(async () => {
      enteredA.resolve();
      await holdA.promise;
      return origAreas1();
    });

    const restoreAP = mkbw.restoreFromBaseline(0);
    await enteredA.promise;
    expect(mkbw.restoreRunning).toBe(true);

    // Disconnect session 1 and connect session 2 while restore A is still held.
    mock1.replug();
    const mock2 = createGenericMock('g60', { latencyMs: 0 });
    await reconnectMock(mock2);
    await mkbw.waitForFactsRead();
    expect(mkbw.restoreRunning).toBe(false);

    // Start restore B on session 2 and hold it inside Plan A's read.
    const holdB = deferred<void>();
    const enteredB = deferred<void>();
    const origAreas2 = mock2.getLightingAreas.bind(mock2);
    vi.spyOn(mock2, 'getLightingAreas').mockImplementationOnce(async () => {
      enteredB.resolve();
      await holdB.promise;
      return origAreas2();
    });

    const restoreBP = mkbw.restoreFromBaseline(0);
    await enteredB.promise;
    expect(mkbw.restoreRunning).toBe(true);

    // Release restore A so its finally unwinds while restore B is still active!
    holdA.resolve();
    const resA = await restoreAP;
    expect(resA.ok).toBe(false);

    // B's restoreRunning flag MUST stay true and queue gate MUST still refuse edits!
    expect(mkbw.restoreRunning).toBe(true);
    clearToasts();
    sync.enqueue(makePerfEditJob(k0, p0, 1.5, 0));
    expect(sync.pendingCount()).toBe(0);
    expect(useToast().items.value.some((item) => item.text === tr('mkbw.restore.running'))).toBe(true);

    // Release restore B and confirm clean finish.
    holdB.resolve();
    const resB = await restoreBP;
    expect(resB.ok, resB.message).toBe(true);
    expect(mkbw.restoreRunning).toBe(false);
  }, 30000);

  it('N19: stale session whyLost result from runRestoreInSlot shows no toast on the new connection', async () => {
    const { mkbw, mock: mock1 } = await connectAndEnable('g60');

    // Hold restore 1 inside runRestoreInSlot so disconnect returns whyLost (not PIN_E).
    const hold = deferred<void>();
    const entered = deferred<void>();
    const origAreas1 = mock1.getLightingAreas.bind(mock1);
    vi.spyOn(mock1, 'getLightingAreas').mockImplementationOnce(async () => {
      entered.resolve();
      await hold.promise;
      return origAreas1();
    });

    const restore1P = mkbw.restoreFromBaseline(0);
    await entered.promise;

    // Disconnect and reconnect to a new session BEFORE restore 1 returns.
    mock1.replug();
    const mock2 = createGenericMock('g60', { latencyMs: 0 });
    await reconnectMock(mock2);
    await mkbw.waitForFactsRead();

    clearToasts();
    const shownTexts: string[] = [];
    const stopWatch = watch(
      useToast().items,
      (next) => { for (const item of next) shownTexts.push(item.text); },
      { flush: 'sync' },
    );
    try {
      hold.resolve();
      const res1 = await restore1P;
      expect(res1.ok).toBe(false);
      expect(res1.message).toContain(tr('mkbw.restore.whyLost'));
      expect(shownTexts).toEqual([]);
      expect(useToast().items.value).toHaveLength(0);
    } finally {
      stopWatch();
    }
  }, 30000);

  it('N67a: Plan B stop leaving a blocking entry on the same profile runs one replug check through the chain after finally', async () => {
    const { device, sync, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const p0Orig = await mock.getPerformance(k0);
    expect(await sync.runGenericBatch([makePerfEditJob(k0, p0Orig, 1.4, 0)])).toBe(true);
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mkbw.lastReplugCheck).toBeNull();

    // Fail Plan B's write on k0 with a timeout so a stray blocking entry stays on profile 0 (same profile, facts still ready).
    let failedFrameIdx = -1;
    let postFailPerfReads = 0;
    const origGetPerf = mock.getPerformance.bind(mock);
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (failedFrameIdx >= 0 && pos.row === k0.row && pos.col === k0.col) postFailPerfReads++;
      return origGetPerf(pos);
    });
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async () => {
      failedFrameIdx = mock.frameLog.length;
      throw new TransportTimeoutError([0x04, 0x02, k0.row, k0.col]);
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    await mkbw.waitForFactsRead();

    // The finally scheduled exactly one replug check through the chain (reading k0 once). DESIGN v6.48n N4(b): k0 was
    // written on this connection, so its match is not proven and the stray entry stays open.
    expect(mkbw.lastReplugCheck).not.toBeNull();
    expect(mkbw.lastReplugCheck!.checkedCount).toBe(0);
    expect(mkbw.lastReplugCheck!.notProvenCount).toBe(1);
    expect(postFailPerfReads).toBe(1);
    const replugReads = rawFramesSince(mock, failedFrameIdx).filter(
      (f) => f[0] === FAMILY.PERFORMANCE && f[1] === 0x01 && f[2] === k0.row && f[3] === k0.col,
    );
    expect(replugReads).toHaveLength(1);
  }, 30000);

  it('N67b: writes on with facts not ready on the same profile schedules one case-3 facts read after restore finally', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');

    // Create a valid baseline for profile 1, then return to profile 0 (profileFacts is now profile 0).
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    await mkbw.rebackupProfile();
    await device.switchProfile(0);
    await mkbw.waitForFactsRead();

    // Switch back to profile 1 while failing its case-3 facts read so profileFactsReady is false while writesEnabled stays true.
    vi.spyOn(mock, 'getLayoutStyle').mockRejectedValueOnce(new TransportTimeoutError([0x03, 0x05, 0]));
    await device.switchProfile(1);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(1);
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(mkbw.hasBlockingJournal).toBe(false);

    // Same-profile restore of profile 1: finally must schedule ONE case-3 facts read (03 05 00).
    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(1);
    expect(res.ok, res.message).toBe(true);
    await mkbw.waitForFactsRead();

    expect(mkbw.profileFactsReady).toBe(true);
    const row0Reads = rawFramesSince(mock, start).filter(
      (f) => f[0] === FAMILY.LAYOUT && f[1] === 0x05 && f[2] === 0,
    );
    expect(row0Reads).toHaveLength(1);
  }, 30000);

  it('N68: with writes on, switching P -> Q -> P while a chain task is held (and restoring back to P with P facts ready) runs no case-3 read for P', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    expect(device.activeProfile).toBe(0);
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.profileFactsReady).toBe(true);

    // Part 1: Hold a chain task (probeFeatures), switch 0 -> 1 -> 0 while held so profile-0 facts stay ready.
    const chainHold = deferred<void>();
    const chainEntered = deferred<void>();
    const origAreas = mock.getLightingAreas.bind(mock);
    vi.spyOn(mock, 'getLightingAreas').mockImplementationOnce(async () => {
      chainEntered.resolve();
      await chainHold.promise;
      return origAreas();
    });

    const startWatcher = mock.frameLog.length;
    const probeP = mkbw.probeFeatures();
    await chainEntered.promise;

    const toQ = device.profileChangedOnKeyboard(1);
    const backToP = device.profileChangedOnKeyboard(0);
    expect(device.activeProfile).toBe(0);
    expect(mkbw.profileFactsReady).toBe(true);

    chainHold.resolve();
    await probeP;
    await toQ;
    await backToP;
    await mkbw.waitForFactsRead();

    // Only probeFeatures itself sent 03 05 00 (1 read); NO extra case-3 read ran for profile 0!
    const watcherRow0Reads = rawFramesSince(mock, startWatcher).filter(
      (f) => f[0] === FAMILY.LAYOUT && f[1] === 0x05 && f[2] === 0,
    );
    expect(watcherRow0Reads).toHaveLength(1);

    // Part 2: Hold chain on P, switch P -> Q (so profileFacts stays at P), then restoreFromBaseline(0) (Q -> P):
    // after finally, curProf (0) !== startProfile (1) invokes scheduleProfileWatcherWork with profileFactsReady === true -> 0 case-3 reads!
    const hold2 = deferred<void>();
    const entered2 = deferred<void>();
    vi.spyOn(mock, 'getLightingAreas').mockImplementationOnce(async () => {
      entered2.resolve();
      await hold2.promise;
      return origAreas();
    });
    const probe2 = mkbw.probeFeatures();
    await entered2.promise;
    const toQ2 = device.profileChangedOnKeyboard(1);
    // Wait for probe2 (which exits without applying facts since activeProfile moved to 1) & toQ2; fail profile 1's case-3 read so profileFacts stays on profile 0!
    vi.spyOn(mock, 'getLayoutStyle').mockRejectedValueOnce(new TransportTimeoutError([0x03, 0x05, 0]));
    hold2.resolve();
    await probe2;
    await toQ2;
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(1);
    expect(mkbw.profileFactsReady).toBe(false);

    const startRestore = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(0);
    expect(mkbw.profileFactsReady).toBe(true);
    // 0 case-3 facts reads (03 05 00) ran for profile 0 after the restore!
    const postRestoreRow0Reads = rawFramesSince(mock, startRestore).filter(
      (f) => f[0] === FAMILY.LAYOUT && f[1] === 0x05 && f[2] === 0,
    );
    expect(postRestoreRow0Reads).toHaveLength(0);
  }, 30000);

  it('N49: inside Plan A getLightingAreas read spy (while writesActive is still true), canWriteKind(k) is false for every WriteKind', async () => {
    const { mkbw, mock } = await connectAndEnable('g60');
    const allKinds: WriteKind[] = [
      'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
    ];
    let sawRead = false;
    let writesActiveAtRead = false;
    let canWriteMap: Record<string, boolean> = {};
    const origGetAreas = mock.getLightingAreas.bind(mock);
    vi.spyOn(mock, 'getLightingAreas').mockImplementationOnce(async () => {
      sawRead = true;
      writesActiveAtRead = mkbw.writesActive;
      canWriteMap = Object.fromEntries(allKinds.map((k) => [k, mkbw.canWriteKind(k)]));
      return origGetAreas();
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(sawRead).toBe(true);
    expect(writesActiveAtRead).toBe(true);
    for (const k of allKinds) {
      expect(canWriteMap[k], `canWriteKind(${k}) during Plan A read`).toBe(false);
    }
  }, 30000);
});

// =========================================================================
// 13. C4d part 4 gaps (reviewer, 4012e00)
// =========================================================================
describe('C4d part 4 gaps (reviewer, 4012e00)', () => {
  it('EVD P-1: a restore that read layer 0 back leaves no key unread; one that did not keeps the unread keys', async () => {
    const { device, mkbw, mock, backup } = await connectAndEnable('g60');
    const whole = [...device.layer0];
    const lost = device.keys.filter((k) => k.row === 1).map((k) => k.id);
    const loseRow = (): void => device.setLayer0(whole.map((c, id) => (lost.includes(id) ? 0 : c)), lost);

    // The journal holds one key's performance only, so the keymap is not read back: what was unread before still is.
    const k = device.keys[0];
    const before = { ...(await mock.getPerformance(k)), normalPress: 3.0, normalRelease: 3.0 };
    seedStoredRecord(mkbw.activeKbKey!, {
      journal: [{ id: 'j:1', profile: 0, kind: 'perf', applied: 'onCommit', targets: [{ target: `perf:${k.row},${k.col}`, before }], state: 'differs' }],
    });
    mkbw.refresh();
    loseRow();
    const r1 = await mkbw.restoreJournal();
    expect(r1.ok, r1.message).toBe(true);
    expect([...device.layer0Unread]).toEqual(lost);

    loseRow();
    const r2 = await mkbw.restoreFromFile(structuredClone(backup));
    expect(r2.ok, r2.message).toBe(true);
    expect(device.layer0Unread.size).toBe(0);
    expect(device.layer0).toEqual(whole);
  });

  it('G-EVD-6: with no layer 0 held, a restore that reads back another layer only leaves every key unread', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const k = device.keys[0];
    const cur = await mock.getKeycode(k, 1);
    const before = cur === 0x04 ? 0x05 : 0x04;
    seedStoredRecord(mkbw.activeKbKey!, {
      journal: [{ id: 'j:1', profile: 0, kind: 'keymap', applied: 'onCommit', targets: [{ target: `keymap:1:${k.row},${k.col}`, before }], state: 'differs' }],
    });
    mkbw.refresh();
    device.setLayer0([]); // a profile switch whose layer-0 read failed
    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(await mock.getKeycode(k, 1)).toBe(before);
    expect([...device.layer0Unread]).toEqual(device.keys.map((x) => x.id));
    expect(isLayer0Ready(device.keys, device.layer0, device.layer0Unread)).toBe(false);
  });

  it('N39: followRestoredProfile adopts verify read layer 0 directly with 0 layer-0 keymap read frames after verify', async () => {
    const { device, mkbw, mock, backup } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const cell = `${k0.row},${k0.col}`;
    const origCode = device.layer0[k0.id];
    const nextCode = origCode === 0x04 ? 0x05 : 0x04;

    const fileBackup = structuredClone(backup);
    setBackupKeymap(fileBackup, 0, cell, nextCode);
    const expectedLayer0 = [...device.layer0];
    expectedLayer0[k0.id] = nextCode;

    // Mark the exact frame index right after the verify read, right as followRestoredProfile runs.
    let afterVerifyIdx = -1;
    const origFollow = device.followRestoredProfile.bind(device);
    const followSpy = vi.spyOn(device, 'followRestoredProfile').mockImplementation(async (nextProfile, opts) => {
      afterVerifyIdx = mock.frameLog.length;
      return origFollow(nextProfile, opts);
    });

    const startIdx = mock.frameLog.length;
    const res = await mkbw.restoreFromFile(fileBackup);

    // Immediately after restore resolves (before any flush), device.layer0 equals the verify read's layer 0.
    expect(res.ok, res.message).toBe(true);
    expect(device.layer0).toEqual(expectedLayer0);
    expect(device.layer0[k0.id]).toBe(nextCode);
    expect(followSpy).toHaveBeenCalledTimes(1);
    expect(afterVerifyIdx).toBeGreaterThan(startIdx);

    // 0 layer-0 keymap read frames (03 01 00 row read / 03 03 00 single read) after the verify read.
    const isLayer0Read = (f: number[]): boolean => (
      f[0] === FAMILY.LAYOUT && (f[1] === 0x01 || f[1] === 0x03) && f[2] === 0
    );
    expect(rawFramesSince(mock, afterVerifyIdx).filter(isLayer0Read)).toHaveLength(0);
    // Across the whole restore, only Plan A read + verify read sent 03 01 00 row reads (no 3rd readLayer0 pass).
    const allLayer0RowReads = rawFramesSince(mock, startIdx).filter(
      (f) => f[0] === FAMILY.LAYOUT && f[1] === 0x01 && f[2] === 0,
    );
    expect(allLayer0RowReads).toHaveLength(device.rows.length * 2);
  }, 30000);

  it('N5: baseline with global.rgbSleep === null does not settle a usable global rgbSleep journal entry', async () => {
    const { mkbw, mock, backup } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    const rec = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    const baselineId = rec.baselines[0];
    expect(baselineId).toBeTruthy();
    const baselineNoSleep = structuredClone(backup);
    baselineNoSleep.global.rgbSleep = null;
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${baselineId}`, JSON.stringify(baselineNoSleep));

    const curSleep = await mock.getRgbSleep();
    const otherSleep = curSleep === 10 ? 15 : 10;
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'n5:1',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: otherSleep }],
        state: 'differs',
      }],
    });
    mkbw.refresh();

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    await mkbw.waitForFactsRead();

    expect(mkbw.journal.map((e) => e.id)).toEqual(['n5:1']);
    const stored = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['n5:1']);
  }, 30000);

  it('N8: journal entry with targets [] is never settled by a successful restore', async () => {
    const { mkbw } = await connectAndEnable('g60');
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    seedStoredRecord(kbKey, {
      journal: [{
        id: 'n8:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [],
        state: 'differs',
      }],
    });
    mkbw.refresh();

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    await mkbw.waitForFactsRead();

    expect(mkbw.journal.map((e) => e.id)).toEqual(['n8:1']);
    const stored = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['n8:1']);
  }, 30000);

  it('P15: settle requires EVERY target — advanced entry with usable adv:<cell> and unusable perf:<cell> stays', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    const k0 = device.keys[0];
    const cell = `${k0.row},${k0.col}`;
    const beforeAdv = await mock.getAdvanced(k0);
    const kbKey = mkbw.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;

    seedStoredRecord(kbKey, {
      journal: [{
        id: 'p15:1',
        profile: 0,
        kind: 'advanced',
        applied: 'onCommit',
        targets: [
          { target: `adv:${cell}`, before: beforeAdv },
          { target: `perf:${cell}`, before: { mode: 1 } },
        ],
        state: 'differs',
      }],
    });
    mkbw.refresh();

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    await mkbw.waitForFactsRead();

    expect(mkbw.journal.map((e) => e.id)).toEqual(['p15:1']);
    const stored = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['p15:1']);
  }, 30000);

  it('P13 + P17: truncated 02 08 00 reply prunes listed-area LED page (0 writes, ok, journalUnusable {m: 1}, entry kept)', async () => {
    // Obtain kbKey for g60, then start a clean Pinia app with a fresh transport whose 02 08 00 reply is truncated
    // (declares 16 areas, lists 15 including area 0).
    const probeDevice = useDeviceStore();
    const probeMkbw = useMkbwStore();
    await probeDevice.connectGenericMock('g60', { latencyMs: 0, quirks: { areas: 16 } });
    const kbKey = probeMkbw.activeKbKey!;
    await probeDevice.disconnect({ flush: false });

    setActivePinia(createPinia());
    clearToasts();
    localStorage.clear();

    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const desiredPage0: LedRecord[] = Array.from(
      { length: LED_RECORDS_PER_PACKET },
      (_, i) => ({ r: (10 + i * 7) & 0xff, g: 40, b: 90, custom: true }),
    );
    seedStoredRecord(kbKey, {
      journal: [{
        id: 'p13p17:1',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        state: 'differs',
        targets: [{ target: 'ledPage:0,0', before: desiredPage0 }],
      }],
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { areas: 16 },
      overrideReply: (req) => (req[0] === FAMILY.GLOBAL && req[1] === 0x08 && req[2] === 0x00 ? null : undefined),
    });
    await mkbw.waitForFactsRead();
    const mock = device.transport as GenericMockTransport;

    expect(mkbw.factsReadDone).toBe(false);
    expect(mock.ledCount(0)).toBe(0);

    mock.setReplyOverride(undefined);
    const start = mock.frameLog.length;
    const res = await mkbw.restoreJournal();
    await mkbw.waitForFactsRead();

    const ledWrites = writeFramesSince(mock, start).filter(
      (f) => f[0] === FAMILY.LIGHTING && f[1] === 0x04,
    );
    expect(ledWrites).toHaveLength(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain(tr('mkbw.restore.journalUnusable', { m: 1 }));
    expect(mkbw.journal.map((e) => e.id)).toEqual(['p13p17:1']);
    const stored = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    expect(stored.journal.map((e) => e.id)).toEqual(['p13p17:1']);
  }, 30000);
});
