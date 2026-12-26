// Tests for QOL-2 step 2B2 (`src/stores/boardOps.ts`), busyKind integration, and post-run store sync.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import keptCopyRaw from '../src/lib/keptCopy.ts?raw';
import boardOpsRaw from '../src/stores/boardOps.ts?raw';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { LAYER_COUNT, PHYSICAL_KEYS } from '../src/protocol';
import type { PhysicalKey } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { PROFILE_SLOTS, TRAVEL_FIELDS } from '../src/lib/boardState';
import type { BoardSource, LiveBoard, SourceProfile, Travel } from '../src/lib/boardState';
import { diffSection } from '../src/lib/boardPlan';
import type { Selection } from '../src/lib/boardPlan';
import { KEPT_COPY_KEY, boardFingerprint, buildKeptCopy, closeCopy, storeCopy } from '../src/lib/keptCopy';
import { useAdvancedStore } from '../src/stores/advanced';
import { useBoardOpsStore } from '../src/stores/boardOps';
import { useCalibrationStore } from '../src/stores/calibration';
import { useDeviceStore } from '../src/stores/device';
import { useFirmwareStore } from '../src/stores/firmware';
import { useGamepadStore } from '../src/stores/gamepad';
import { useHistoryStore } from '../src/stores/history';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { useMacroStore } from '../src/stores/macro';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import { keyboardBusyKind } from '../src/update/busy';
import { BoardRunMock, frameNameOf, isDataWriteFrame } from './helpers/boardRunMock';

type InternalPinia = Pinia & { _s: Map<string, unknown>; _e?: { stop(): void } };

let pinia: InternalPinia;
let restoreVis: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => {
    Reflect.deleteProperty(document, 'visibilityState');
  };
}

function makePinia(): InternalPinia {
  try {
    const dev = pinia?._s.get('device') as ReturnType<typeof useDeviceStore> | undefined;
    if (dev?.transport) void dev.disconnect({ flush: false });
  } catch {
    // ignore
  }
  pinia?._e?.stop();
  const p = createPinia() as InternalPinia;
  pinia = p;
  setActivePinia(p);
  return p;
}

function keyByName(name: string): PhysicalKey {
  return PHYSICAL_KEYS.find((k) => k.name === name)!;
}

function toSource(board: LiveBoard): BoardSource {
  return {
    boardIdHex: board.boardIdHex,
    settings: { ...board.settings },
    ...(board.macros !== null
      ? { macros: board.macros.map((m) => ({ meta: { ...m.meta }, actions: m.actions.map((a) => ({ ...a })) })) }
      : {}),
    profiles: board.profiles.map((p): SourceProfile => {
      const travel: Record<number, Travel> = {};
      for (const [idStr, perf] of Object.entries(p.travel)) {
        const tr = {} as Record<string, number>;
        for (const f of TRAVEL_FIELDS) tr[f] = perf[f];
        travel[Number(idStr)] = tr as unknown as Travel;
      }
      return {
        index: p.index,
        name: p.name,
        keymap: structuredClone(p.keymap),
        travel,
        advanced: structuredClone(p.advanced),
        lighting: structuredClone(p.lighting),
      };
    }),
  };
}

function fullRestoreSelection(): Selection {
  return {
    kind: 'restore',
    targets: [0, 1, 2, 3].map((i) => ({ from: i, to: i, name: true })),
    macros: true,
    settings: true,
  };
}

async function connectMock(opts: {
  seed?: 'max' | 'pro';
  keymapBanks?: boolean;
  resetTravelOnAdvanced?: boolean;
  mode?: number;
} = {}): Promise<{ mock: BoardRunMock; device: ReturnType<typeof useDeviceStore>; ops: ReturnType<typeof useBoardOpsStore> }> {
  const mock = new BoardRunMock({
    seed: opts.seed ?? 'max',
    keymapBanks: opts.keymapBanks ?? false,
    resetTravelOnAdvanced: opts.resetTravelOnAdvanced ?? false,
  });
  if (opts.mode === 1) mock.setHardwareMode(1);
  mock.syncFlash();
  const device = useDeviceStore();
  await device.adoptFromFirmware(mock, true, opts.seed ?? 'max');
  mock.resetCounters();
  const ops = useBoardOpsStore();
  return { mock, device, ops };
}

beforeEach(() => {
  restoreVis = pauseProfilePoll();
  pinia = makePinia();
  localStorage.clear();
});

afterEach(async () => {
  try {
    const dev = useDeviceStore();
    if (dev.transport) await dev.disconnect({ flush: false });
  } catch {
    // ignore
  }
  pinia?._e?.stop();
  restoreVis?.();
  restoreVis = null;
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('B2: no visible text or i18n imports in keptCopy.ts / boardOps.ts', () => {
  it('neither src/lib/keptCopy.ts nor src/stores/boardOps.ts imports src/i18n', () => {
    expect(keptCopyRaw).not.toMatch(/from\s+['"][^'"]*i18n/);
    expect(boardOpsRaw).not.toMatch(/from\s+['"][^'"]*i18n/);
  });
});

describe('B2: every refusal reason with 0 HID frames', () => {
  it('refuses disconnected, generic, readOnly, calibrating, firmware, polling, gamepadUsb and busy with 0 frames', async () => {
    // 1. Disconnected
    {
      const ops = useBoardOpsStore();
      expect(await ops.read()).toEqual({ code: 'refused', reason: 'disconnected' });
      expect(ops.plan({ boardIdHex: '01020304', profiles: [] }, fullRestoreSelection())).toEqual({
        ok: false, notRead: true, refusals: [],
      });
    }

    // 2. Generic board
    {
      const device = useDeviceStore();
      await device.connectGenericMock('g60');
      const ops = useBoardOpsStore();
      const t = device.transport!;
      const beforeReqs = t.stats.requests;
      expect(await ops.read()).toEqual({ code: 'refused', reason: 'generic' });
      expect(t.stats.requests).toBe(beforeReqs);
      await device.disconnect({ flush: false });
    }

    // 3..8. AE64 connected board with each blocker toggled on/off -> 0 frames sent for both read() and run()
    const { mock, device, ops } = await connectMock();
    const initialRead = await ops.read();
    expect(initialRead.code).toBe('done');
    if (initialRead.code !== 'done') return;
    const src = toSource(initialRead.board);
    const sel = fullRestoreSelection();
    const planned = ops.plan(src, sel);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;

    const assertRefusedZeroFrames = async (expectedReason: string, setup: () => () => void) => {
      const undo = setup();
      mock.resetCounters();
      try {
        expect(await ops.read(), `read:${expectedReason}`).toEqual({ code: 'refused', reason: expectedReason });
        expect(await ops.run(src, sel, planned.plan, 'restore'), `run:${expectedReason}`).toEqual({ code: 'refused', reason: expectedReason });
        expect(mock.outLog, `${expectedReason}: sent frames`).toEqual([]);
      } finally {
        undo();
      }
    };

    await assertRefusedZeroFrames('readOnly', () => {
      device.boardAllowed = false;
      return () => { device.boardAllowed = true; };
    });

    await assertRefusedZeroFrames('calibrating', () => {
      const cal = useCalibrationStore();
      cal.phase = 'running';
      return () => { cal.phase = 'idle'; };
    });

    await assertRefusedZeroFrames('calibrating', () => {
      const cal = useCalibrationStore();
      cal.stopFailed = true;
      return () => { cal.stopFailed = false; };
    });

    await assertRefusedZeroFrames('calibrating', () => {
      device.staleCalibration = true;
      return () => { device.staleCalibration = false; };
    });

    await assertRefusedZeroFrames('calibrating', () => {
      const spy = vi.spyOn(device, 'calibrationLocked').mockReturnValue(true);
      return () => { spy.mockRestore(); };
    });

    await assertRefusedZeroFrames('firmware', () => {
      const fw = useFirmwareStore();
      fw.active = true;
      return () => { fw.active = false; };
    });

    await assertRefusedZeroFrames('firmware', () => {
      const fw = useFirmwareStore();
      fw.axRestoring = true;
      return () => { fw.axRestoring = false; };
    });

    await assertRefusedZeroFrames('polling', () => {
      const st = useSettingsStore();
      st.pollingState = 'applying';
      return () => { st.pollingState = 'idle'; };
    });

    await assertRefusedZeroFrames('polling', () => {
      const st = useSettingsStore();
      st.pollingState = 'reconnecting';
      return () => { st.pollingState = 'idle'; };
    });

    await assertRefusedZeroFrames('gamepadUsb', () => {
      const gp = useGamepadStore();
      gp.usbBusy = true;
      return () => { gp.usbBusy = false; };
    });

    // Another exclusive job
    {
      let releaseExcl!: () => void;
      const exclPromise = device.withTransport(() => new Promise<void>((r) => { releaseExcl = r; }), { exclusive: true });
      await assertRefusedZeroFrames('busy', () => () => undefined);
      releaseExcl();
      await exclPromise;
    }
  });
});

describe('B2: lockout & non-blocking exclusive slot proof', () => {
  it('blocks sync writes, undo, switchProfile and idle poll while running, and never awaits page listeners', async () => {
    const { mock, device, ops } = await connectMock();
    const sync = useSyncStore();
    const history = useHistoryStore();

    // Register a page listener that NEVER resolves: neither read() nor run() may await it!
    let listenerCalls = 0;
    device.onProfileChanged(() => {
      listenerCalls++;
      return new Promise<void>(() => undefined);
    });

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;
    expect(listenerCalls).toBe(1);

    const q = keyByName('Q');
    const src = toSource(r.board);
    src.profiles[0].keymap![0][q.id] = 0x0007; // D
    src.profiles[0].name = 'EditedP1';
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: true }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Seed undo history so we can attempt undo() while run() is mid-flight!
    const undoSpy = vi.fn();
    history.push({ label: 'prior edit', undo: undoSpy, redo: vi.fn() });
    expect(history.canUndo).toBe(true);

    // Pause run() right when setKeycode is about to be sent (inside the exclusive slot!).
    let hitSetKeycode!: () => void;
    const reachedWrite = new Promise<void>((res) => { hitSetKeycode = res; });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((res) => { releaseWrite = res; });
    const origSetKeycode = mock.setKeycode.bind(mock);
    vi.spyOn(mock, 'setKeycode').mockImplementation(async (key, code, layer) => {
      hitSetKeycode();
      await writeGate;
      return origSetKeycode(key, code, layer);
    });

    mock.resetCounters();
    const runPromise = ops.run(src, sel, pl.plan, 'restore');
    await reachedWrite;

    // Now we are INSIDE the exclusive slot during phase === 'writing'!
    expect(ops.phase).toBe('writing');
    expect(keyboardBusyKind()).toBe('write');
    expect(history.suspended).toBe(true);

    // 1. Concurrent boardOps call refused with 0 frames
    expect(await ops.read()).toEqual({ code: 'refused', reason: 'busy' });

    // 2. Queue an edit through sync -> held, must NOT execute during run()!
    const intruderWrite = vi.fn(async (t) => { await t.setRgbSleep(55); });
    sync.enqueue({
      key: 'test:intruder',
      label: 'intruder',
      write: intruderWrite,
      verify: async () => true,
    });

    // 3. Press undo -> suspended, must NOT execute!
    history.undo();
    expect(undoSpy).not.toHaveBeenCalled();

    // 4. Call switchProfile -> refused immediately!
    await expect(device.switchProfile(1)).rejects.toThrow();

    // 5. Let idle profile/mode poll tick -> must send 0 frames!
    restoreVis?.();
    restoreVis = null;
    const framesBeforePoll = mock.outLog.length;
    await device.checkKeyboardProfile();
    expect(mock.outLog.length).toBe(framesBeforePoll);

    // Release gate and let run() finish cleanly!
    releaseWrite();
    const res = await runPromise;

    expect(res.code).toBe('done');
    expect(ops.phase).toBe('idle');
    expect(keyboardBusyKind()).toBeNull();
    expect(history.suspended).toBe(false);
    expect(history.canUndo).toBe(false); // cleared after write!
    expect(undoSpy).not.toHaveBeenCalled();
    expect(intruderWrite).not.toHaveBeenCalled();
    // Prove from the frame log that ZERO setRgbSleep(55) or unexpected profile switches happened during run()!
    const names = mock.outLog.map(frameNameOf);
    expect(names).not.toContain('setRgbSleep');
    expect(listenerCalls).toBe(2);
    expect(device.profileNames[0]).toBe('EditedP1');
  });
});

describe('B2: 0-write plan, needDownload & state change after download', () => {
  it('plan without any write returns done with 0 write frames, no kept copy, and keeps undo history', async () => {
    const { mock, ops } = await connectMock();
    const history = useHistoryStore();
    history.push({ label: 'keep me', undo: vi.fn(), redo: vi.fn() });

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const src = toSource(r.board);
    const sel = fullRestoreSelection();
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('done');
    if (out.code !== 'done') return;
    expect(out.wrote).toBe(false);
    expect(out.done).toEqual([]);
    // 0 data write frames and 0 commit frames!
    expect(mock.outLog.filter((f) => isDataWriteFrame(f) || frameNameOf(f).startsWith('commit:'))).toEqual([]);
    // No kept copy written
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBeNull();
    // Undo history preserved!
    expect(history.canUndo).toBe(true);
  });

  it('storage full -> needDownload with 0 write frames -> download() -> run() writes; changed board after download -> needDownload again', async () => {
    const { mock, ops } = await connectMock();
    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const q = keyByName('Q');
    const src = toSource(r.board);
    src.profiles[0].keymap![0][q.id] = 0x0009; // F
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Simulate full/throwing localStorage
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    // 1. First run -> needDownload with 0 write frames!
    mock.resetCounters();
    const res1 = await ops.run(src, sel, pl.plan, 'restore');
    expect(res1.code).toBe('needDownload');
    if (res1.code !== 'needDownload') return;
    expect(mock.outLog.filter((f) => isDataWriteFrame(f) || frameNameOf(f).startsWith('commit:'))).toEqual([]);
    expect(ops.needDownloadBoard).not.toBeNull();

    // 2. Download produces valid backup & records fingerprint
    const dl = ops.download(new Date(2026, 11, 25));
    expect(dl).not.toBeNull();
    expect(dl!.filename).toBe('everdriver-backup-20261225.json');
    expect(dl!.fingerprint).toBe(res1.fingerprint);

    // 3. Mutate the keyboard BEFORE retrying run() -> fingerprint changed -> needDownload AGAIN with 0 write frames!
    const w = keyByName('W');
    mock.injectKeycode(0, 0, w, 0x000b); // H
    mock.resetCounters();
    const resChanged = await ops.run(src, sel, pl.plan, 'restore');
    expect(resChanged.code).toBe('needDownload');
    if (resChanged.code !== 'needDownload') return;
    expect(resChanged.fingerprint).not.toBe(dl!.fingerprint);
    expect(mock.outLog.filter((f) => isDataWriteFrame(f) || frameNameOf(f).startsWith('commit:'))).toEqual([]);

    // 4. Download the NEW board state, then run() writes cleanly even though storage still throws!
    const dl2 = ops.download();
    expect(dl2).not.toBeNull();
    expect(dl2!.fingerprint).toBe(resChanged.fingerprint);

    mock.resetCounters();
    const resWrite = await ops.run(src, sel, pl.plan, 'restore');
    expect(resWrite.code).toBe('done');
    if (resWrite.code !== 'done') return;
    expect(resWrite.wrote).toBe(true);
    expect(mock.snapshotBoard('ram').profiles[0].keymap[0][q.id]).toBe(0x0009);
    expect(mock.snapshotBoard('ram').profiles[0].keymap[0][w.id]).toBe(r.board.profiles[0].keymap[0][w.id]);
    expect(ops.needDownloadBoard).toBeNull();
  });
});

describe('B2: mode change (1-bank & 2-bank), kept copy restore, newFactoryKeys, stopped', () => {
  it.each([false, true])('mode change with keymapBanks=%s: kept copy stores overwritten bank + homeMode, and restoring it brings back both banks and old mode', async (keymapBanks) => {
    const { mock, ops } = await connectMock({ keymapBanks, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');

    // Make Windows bank (mode 0) and macOS bank (mode 1, when 2-bank) distinct!
    mock.injectKeycode(0, 0, q, 0x0004, 0); // A in bank 0
    mock.injectKeycode(0, 0, w, 0x0005, 0); // B in bank 0
    if (keymapBanks) {
      mock.injectKeycode(0, 0, q, 0x0006, 1); // C in bank 1
      mock.injectKeycode(0, 0, w, 0x0007, 1); // D in bank 1
    }
    mock.syncFlash();

    const beforeWin = mock.snapshotBoard('ram', 0);
    const beforeMac = mock.snapshotBoard('ram', 1);

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;

    // Build a macOS backup file (systemMode = 1) with different keycodes & travel & name
    const macFile = toSource(beforeMac);
    macFile.settings!.systemMode = 1;
    macFile.profiles[0].keymap![0][q.id] = 0x0010; // M
    macFile.profiles[0].keymap![0][w.id] = 0x0011; // N
    macFile.profiles[0].travel![q.id].normalPress = 1.65;
    macFile.profiles[0].travel![q.id].normalRelease = 1.65;
    macFile.profiles[0].name = 'MacProfile';

    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: true }], macros: false, settings: false };
    const pl1 = ops.plan(macFile, sel);
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;
    expect(pl1.plan.mode).toEqual({ from: 0, to: 1 });

    // Run restore -> switches to mode 1, writes macFile into bank 1, keeps overwritten bank + homeMode=0
    const run1 = await ops.run(macFile, sel, pl1.plan, 'restore');
    expect(run1.code).toBe('done');
    expect(mock.hardwareMode).toBe(1);
    expect(mock.snapshotBoard('ram', 1).profiles[0].keymap[0][q.id]).toBe(0x0010);
    expect(mock.snapshotBoard('ram', 1).profiles[0].name).toBe('MacProfile');
    if (keymapBanks) {
      // Bank 0 (Windows) was NEVER overwritten!
      expect(mock.snapshotBoard('ram', 0).profiles[0].keymap[0][q.id]).toBe(0x0004);
      expect(mock.snapshotBoard('ram', 0).profiles[0].keymap[0][w.id]).toBe(0x0005);
    }

    // Inspect kept copy: holds overwritten bank (mode 1) and homeMode = 0!
    const kept = ops.keptCopy();
    expect(kept).not.toBeNull();
    expect(kept!.homeMode).toBe(0);
    expect(kept!.source.settings?.systemMode).toBe(1);
    expect(kept!.source.profiles[0].keymap![0][q.id]).toBe(keymapBanks ? 0x0006 : 0x0004);
    expect(kept!.source.profiles[0].keymap![0][w.id]).toBe(keymapBanks ? 0x0007 : 0x0005);

    // Now restore from the kept copy -> restores overwritten bank AND switches back to homeMode=0!
    const r2 = await ops.read();
    expect(r2.code).toBe('done');
    if (r2.code !== 'done') return;
    const pl2 = ops.plan(kept!.source, sel);
    expect(pl2.ok).toBe(true);
    if (!pl2.ok) return;

    const run2 = await ops.run(kept!.source, sel, pl2.plan, 'restore', { homeMode: kept!.homeMode });
    expect(run2.code).toBe('done');
    if (run2.code !== 'done') return;
    expect(run2.homeModeRestored).toBe(true);
    expect(mock.hardwareMode).toBe(0);

    // Check BOTH banks in RAM AND flash after replug!
    expect(diffSection('keymap', 0, beforeWin, mock.snapshotBoard('ram', 0), r1.ctx)).toEqual([]);
    expect(diffSection('keymap', 0, beforeMac, mock.snapshotBoard('ram', 1), r1.ctx)).toEqual([]);
    expect(diffSection('advanced', 0, beforeWin, mock.snapshotBoard('ram', 0), r1.ctx)).toEqual([]);
    expect(diffSection('name', 0, beforeWin, mock.snapshotBoard('ram', 0), r1.ctx)).toEqual([]);

    mock.simulateReplug();
    expect(mock.hardwareMode).toBe(0);
    expect(diffSection('keymap', 0, beforeWin, mock.snapshotBoard('ram', 0), r1.ctx)).toEqual([]);
    expect(diffSection('keymap', 0, beforeMac, mock.snapshotBoard('ram', 1), r1.ctx)).toEqual([]);
    expect(diffSection('advanced', 0, beforeWin, mock.snapshotBoard('ram', 0), r1.ctx)).toEqual([]);
    expect(diffSection('name', 0, beforeWin, mock.snapshotBoard('ram', 0), r1.ctx)).toEqual([]);
  });

  it('storage full with mode change: 1-bank needs 1 download (fingerprint ignores systemMode); 2-bank needs bank-1 download and reverts mode on needDownload', async () => {
    const q = keyByName('Q');
    for (const keymapBanks of [false, true]) {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ keymapBanks, mode: 0 });
      if (keymapBanks) {
        mock.injectKeycode(0, 0, q, 0x000e, 1); // distinct bank 1
        mock.syncFlash();
      }
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const macFile = toSource(r.board);
      macFile.settings!.systemMode = 1;
      macFile.profiles[0].keymap![0][q.id] = 0x0012;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macFile, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });

      // Step 2 needDownload (bank 0)
      const out1 = await ops.run(macFile, sel, pl.plan, 'restore');
      expect(out1.code, `banks=${keymapBanks}`).toBe('needDownload');
      expect(mock.hardwareMode).toBe(0);
      const dl1 = ops.download();
      expect(dl1).not.toBeNull();

      const out2 = await ops.run(macFile, sel, pl.plan, 'restore');
      if (!keymapBanks) {
        // 1-bank: bank 1 === bank 0 -> same fingerprint -> writes right away!
        expect(out2.code).toBe('done');
        expect(mock.hardwareMode).toBe(1);
      } else {
        // 2-bank: bank 1 differs -> reverts to mode 0 and returns needDownload with bank 1!
        expect(out2.code).toBe('needDownload');
        expect(mock.hardwareMode).toBe(0);
        if (out2.code === 'needDownload') {
          expect(out2.board.profiles[0].keymap[0][q.id]).toBe(0x000e);
          expect(out2.homeMode).toBe(0);
        }
        const dl2 = ops.download();
        expect(dl2).not.toBeNull();
        expect(dl2!.fingerprint).toBe(boardFingerprint(ops.needDownloadBoard!));
        const out3 = await ops.run(macFile, sel, pl.plan, 'restore');
        expect(out3.code).toBe('done');
        expect(mock.hardwareMode).toBe(1);
      }
      vi.restoreAllMocks();
    }
  });

  it('newFactoryKeys after confirm -> review with 0 writes; in other bank -> old mode back and review', async () => {
    const esc = keyByName('Esc');
    const q = keyByName('Q');

    // 1. Same bank
    {
      const { mock, ops } = await connectMock({ keymapBanks: false, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const src = toSource(r.board);
      src.profiles[0].keymap![2][esc.id] = 0x0004;
      src.profiles[0].keymap![0][q.id] = 0x0005;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;
      expect(pl.plan.profiles[0].factory).toEqual([]);

      // After confirm, a factory key appears on Esc layer 2!
      mock.injectKeycode(0, 2, esc, 0xf200);
      mock.resetCounters();

      const out = await ops.run(src, sel, pl.plan, 'restore');
      expect(out.code).toBe('review');
      if (out.code !== 'review') return;
      expect(out.newFactory).toEqual([{ profile: 0, layer: 2, id: esc.id }]);
      // 0 write frames sent!
      expect(mock.outLog.filter((f) => isWriteCommand(f) && frameNameOf(f) !== 'setActiveProfile')).toEqual([]);
      expect(mock.snapshotBoard('ram').profiles[0].keymap[0][q.id]).toBe(r.board.profiles[0].keymap[0][q.id]);
    }

    // 2. Other bank (2-bank keyboard): bank 0 has factory key on Q, bank 1 has DIFFERENT factory key on Esc
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ keymapBanks: true, mode: 0 });
      mock.injectKeycode(0, 1, q, 0xf20a, 0);
      mock.injectKeycode(0, 2, esc, 0xf200, 1);
      mock.syncFlash();

      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const macFile = toSource(r.board);
      macFile.settings!.systemMode = 1;
      macFile.profiles[0].keymap![1][q.id] = 0x0005;
      macFile.profiles[0].keymap![2][esc.id] = 0x0004;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macFile, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;
      expect(pl.plan.mode).toEqual({ from: 0, to: 1 });

      mock.resetCounters();
      const out = await ops.run(macFile, sel, pl.plan, 'restore');
      expect(out.code).toBe('review');
      if (out.code !== 'review') return;
      expect(out.newFactory).toEqual([{ profile: 0, layer: 2, id: esc.id }]);
      // Old mode (0) MUST be restored and confirmed, with 0 data writes!
      expect(mock.hardwareMode).toBe(0);
      expect(mock.outLog.filter((f) => isDataWriteFrame(f) && frameNameOf(f) !== 'setSystemMode')).toEqual([]);

      // Confirming with the refreshed bank-1 plan must NOT bounce back to review on bank 0's Q factory key!
      const out2 = await ops.run(macFile, sel, out.plan, 'restore');
      expect(out2.code).toBe('done');
      expect(mock.hardwareMode).toBe(1);
      expect(mock.snapshotBoard('ram', 1).profiles[0].keymap[2][esc.id]).toBe(0x0004);
      expect(mock.snapshotBoard('ram', 0).profiles[0].keymap[1][q.id]).toBe(0xf20a);
    }
  });

  it('stopped after step-3 mode switch: without finished keymap -> old mode back; with finished keymap -> new mode stays', async () => {
    const q = keyByName('Q');
    const w = keyByName('W');

    // Case A: stops during profile 0 keymap (NO keymap section finished) -> old mode 0 restored!
    {
      const { mock, ops } = await connectMock({ keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const macFile = toSource(r.board);
      macFile.settings!.systemMode = 1;
      macFile.profiles[0].keymap![0][q.id] = 0x0004;
      macFile.profiles[0].keymap![0][w.id] = 0x0005;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macFile, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      // Refuse 2nd setKeycode -> keymap section puts back & stops with done = []
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'refuse' } });

      const out = await ops.run(macFile, sel, pl.plan, 'restore');
      expect(out.code).toBe('stopped');
      if (out.code !== 'stopped') return;
      expect(out.outcome.done).toEqual([]);
      expect(out.modeReverted).toBe(true);
      expect(mock.hardwareMode).toBe(0);
    }

    // Case B: profile 0 keymap finishes, THEN profile 0 lighting fails -> new mode 1 STAYS, history cleared!
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ keymapBanks: true, mode: 0 });
      const history = useHistoryStore();
      history.push({ label: 'before partial stop', undo: () => {}, redo: () => {} });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const macFile = toSource(r.board);
      macFile.settings!.systemMode = 1;
      macFile.profiles[0].keymap![0][q.id] = 0x0004;
      macFile.profiles[0].lighting![0].base.brightness = 42;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macFile, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setLightingBase', nth: 1 }, action: { type: 'refuse' } });

      const out = await ops.run(macFile, sel, pl.plan, 'restore');
      expect(out.code).toBe('stopped');
      if (out.code !== 'stopped') return;
      expect(history.canUndo).toBe(false);
      expect(out.outcome.done).toContainEqual({ section: 'keymap', profile: 0 });
      expect(out.modeReverted).toBe(false);
      expect(mock.hardwareMode).toBe(1);
    }
  });
});

describe('B2: disconnect in the middle, new session isolation, Compare snapshots, open store reload, busyKind', () => {
  it('mid-run disconnect releases hold & history, sets phase=idle, keeps valid keptCopy, and lets a new connection run cleanly without interference', async () => {
    const { mock, device, ops } = await connectMock({ keymapBanks: true });
    const sync = useSyncStore();
    const history = useHistoryStore();

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const q = keyByName('Q');
    const w = keyByName('W');
    const src = toSource(r.board);
    src.profiles[0].keymap![0][q.id] = 0x0008;
    src.profiles[0].keymap![0][w.id] = 0x0009;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Unplug right on 2nd setKeycode (AFTER step 2 saved the kept copy!)
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'unplug', lands: false } });

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('lost');
    expect(ops.phase).toBe('idle');
    expect(ops.progress).toBeNull();
    expect(ops.total).toBe(0);
    expect(history.suspended).toBe(false);
    expect(keyboardBusyKind()).toBeNull();

    // Kept copy is present and valid in localStorage!
    const kept = ops.keptCopy(r.ctx);
    expect(kept).not.toBeNull();
    expect(kept!.what).toBe('restore');
    expect(kept!.source.profiles[0].keymap![0][q.id]).toBe(r.board.profiles[0].keymap[0][q.id]);

    // Disconnect cleanly and connect a brand new keyboard -> sync writes and boardOps.read() work without leaked holds!
    await device.disconnect({ flush: false });
    const mock2 = new BoardRunMock({ seed: 'max' });
    await device.adoptFromFirmware(mock2, true, 'max');
    const r2 = await ops.read();
    expect(r2.code).toBe('done');

    // Prove sync hold was NOT leaked onto the new connection: a queued edit flushes cleanly!
    const wrote = vi.fn(async (t) => { await t.setRgbSleep(15); });
    sync.enqueue({ key: 'test:afterReconnect', label: 'ok', write: wrote, verify: async () => true });
    await sync.flush();
    expect(wrote).toHaveBeenCalledTimes(1);
    expect(mock2.snapshotBoard('ram').settings.rgbSleep).toBe(15);
  });

  it('old unwinding session after disconnect + immediate reconnect touches nothing in the new session', async () => {
    const { mock, device, ops } = await connectMock();
    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    // Gate a frame inside read() so we can disconnect + connect a new board while old read() is still in flight
    let hit!: () => void;
    const hitP = new Promise<void>((res) => { hit = res; });
    let releaseOld!: () => void;
    const gate = new Promise<void>((res) => { releaseOld = res; });
    const origGetName = mock.getProfileName.bind(mock);
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (slot) => {
      if (slot === 0) {
        hit();
        await gate;
      }
      return origGetName(slot);
    });

    const oldReadPromise = ops.read();
    await hitP;
    expect(ops.phase).toBe('reading');

    // Disconnect old keyboard & connect a NEW Pro keyboard immediately!
    await device.disconnect({ flush: false });
    // Watch on device.connection already released old hold/history/phase!
    expect(ops.phase).toBe('idle');
    expect(useHistoryStore().suspended).toBe(false);

    const proMock = new BoardRunMock({ seed: 'pro' });
    await device.adoptFromFirmware(proMock, true, 'pro');
    const proRead = await ops.read();
    expect(proRead.code).toBe('done');
    if (proRead.code !== 'done') return;
    const proLastRead = ops.lastRead;
    const proNames = [...device.profileNames];

    // Now let the old hanging promise resolve -> must NOT clobber the new Pro session!
    releaseOld();
    const oldOut = await oldReadPromise;
    expect(oldOut.code).toBe('lost');
    expect(ops.lastRead).toBe(proLastRead);
    expect(device.profileNames).toEqual(proNames);
    expect(ops.phase).toBe('idle');
  });

  it('replaces all 4 performance.profileSnapshots with current (even when performance was already open with stale values) and reloads only open stores', async () => {
    const { mock, device, ops } = await connectMock();
    const perf = usePerformanceStore();
    const keymap = useKeymapStore();
    const settings = useSettingsStore();

    // Open performance, keymap, settings — leave macro, lighting, advanced unopened!
    await perf.load();
    await keymap.load();
    await settings.load();

    const q = keyByName('Q');
    const oldP0Press = perf.values[q.id].normalPress;

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const src = toSource(r.board);
    const newPress = [1.3, 1.4, 1.5, 1.6];
    for (let p = 0; p < PROFILE_SLOTS; p++) {
      src.profiles[p].travel![q.id].normalPress = newPress[p];
      src.profiles[p].travel![q.id].normalRelease = newPress[p];
      src.profiles[p].name = `Slot${p + 1}`;
    }
    src.profiles[0].keymap![0][q.id] = 0x000c; // I
    src.settings!.rgbSleep = 25;

    const sel = fullRestoreSelection();
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('done');

    // All 4 Compare snapshots replaced with the NEW restored values (NOT oldP0Press!)
    expect(perf.profileSnapshots.size).toBe(4);
    for (let p = 0; p < PROFILE_SLOTS; p++) {
      expect(perf.profileSnapshots.get(p)?.values[q.id].normalPress).toBeCloseTo(newPress[p], 3);
    }
    expect(perf.profileSnapshots.get(0)?.values[q.id].normalPress).not.toBeCloseTo(oldP0Press, 3);

    // Open stores reloaded with new values!
    expect(perf.values[q.id].normalPress).toBeCloseTo(1.3, 3);
    expect(keymap.values[0][q.id]).toBe(0x000c);
    expect(settings.rgbSleep).toBe(25);
    expect(device.profileNames).toEqual(['Slot1', 'Slot2', 'Slot3', 'Slot4']);
    expect(device.layer0[q.id]).toBe(0x000c);

    // Unopened stores were NOT eagerly instantiated!
    expect('macro' in pinia.state.value).toBe(false);
    expect('lighting' in pinia.state.value).toBe(false);
    expect('advanced' in pinia.state.value).toBe(false);
    // Reference them only for typecheck sanity (never called above)
    expect(typeof useMacroStore).toBe('function');
    expect(typeof useLightingStore).toBe('function');
    expect(typeof useAdvancedStore).toBe('function');
    expect(LAYER_COUNT).toBe(4);
    expect(mock.connected).toBe(true);
  });

  it('keyboardBusyKind checks boardOps lazily (never instantiates boardOps eagerly) and returns "write" while phase !== idle', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');

    // Before boardOps exists in Pinia, keyboardBusyKind() must NOT instantiate it!
    expect('boardOps' in pinia.state.value).toBe(false);
    expect(keyboardBusyKind()).toBeNull();
    expect('boardOps' in pinia.state.value).toBe(false);

    // Once instantiated: idle -> null, reading/writing -> 'write' (even when device.exclusiveActive is false!)
    const ops = useBoardOpsStore();
    expect(keyboardBusyKind()).toBeNull();
    ops.phase = 'reading';
    expect(device.exclusiveActive).toBe(false);
    expect(keyboardBusyKind()).toBe('write');
    ops.phase = 'writing';
    expect(keyboardBusyKind()).toBe('write');
    ops.phase = 'idle';
    expect(keyboardBusyKind()).toBeNull();
  });

  it('follows keyboard profile and mode at exit when keyboard moved during read()', async () => {
    // 1. Profile moved during read() -> returns moved and calls profileChangedOnKeyboard if left on another profile
    {
      const { mock, device, ops } = await connectMock();
      // Move profile at start of p1 (getActiveProfile #7) AND make both returnToHome attempts (setActiveProfile #3) fail so keyboard ends on profile 2!
      mock.addFault({ when: { kind: 'named', name: 'getActiveProfile', nth: 7 }, action: { type: 'switchProfile', to: 2, timing: 'before' } });
      mock.addFault({ when: { kind: 'named', name: 'setActiveProfile', nth: 3 }, action: { type: 'dropReply', lands: false }, times: 2 });

      const out = await ops.read();
      expect(out.code).toBe('moved');
      if (out.code !== 'moved') return;
      expect(out.which).toBe('profile');
      expect(out.active).toBe(2);
      expect(device.activeProfile).toBe(2);
    }

    // 2. Mode moved during read() -> returns moved and follows keyboard mode
    {
      makePinia();
      localStorage.clear();
      const { mock, device, ops } = await connectMock({ keymapBanks: true, mode: 0 });
      // Prime device.keyboardMode with an initial clean read
      expect((await ops.read()).code).toBe('done');
      expect(device.keyboardMode).toBe(0);
      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'getSystemMode', nth: 3 }, action: { type: 'switchMode', to: 1, timing: 'before' } });

      const out = await ops.read();
      expect(out.code).toBe('moved');
      if (out.code !== 'moved') return;
      expect(out.which).toBe('mode');
      expect(out.mode).toBe(1);
      expect(device.keyboardMode).toBe(1);
    }
  });

  it('covers notStarted (readError, flushFailed, modeSwitchFailed), step-3 plan refusal reverting mode, and profile copy via boardOps', async () => {
    // 1. readError while connected -> notStarted
    {
      const { mock, ops } = await connectMock();
      mock.addFault({ when: { kind: 'named', name: 'getPerformance', nth: 5 }, action: { type: 'dropReply', lands: false } });
      const out = await ops.read();
      expect(out.code).toBe('notStarted');
      if (out.code === 'notStarted') expect(out.reason).toBe('readError');
      expect(ops.phase).toBe('idle');
    }

    // 2. sync.flush() fails while connected -> notStarted(flushFailed), 0 boardOps frames
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock();
      const sync = useSyncStore();
      vi.spyOn(sync, 'flush').mockRejectedValueOnce(new Error('flush boom'));
      mock.resetCounters();
      const out = await ops.read();
      expect(out.code).toBe('notStarted');
      if (out.code === 'notStarted') expect(out.reason).toBe('flushFailed');
      expect(mock.outLog).toEqual([]);
      expect(ops.phase).toBe('idle');
    }

    // 3. Step-1 plan refusal (board_mismatch) releases hold & history suspension, & Step-3 modeSwitchFailed -> 0 data writes
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ keymapBanks: true, mode: 0 });
      const sync = useSyncStore();
      const history = useHistoryStore();
      let undone = false;
      history.push({ label: 'keep on plan refusal', undo: () => { undone = true; }, redo: () => {} });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const badSrc = toSource(r.board);
      badSrc.boardIdHex = 'ffffffff';
      const pl = ops.plan(toSource(r.board), fullRestoreSelection());
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      const refusedOut = await ops.run(badSrc, fullRestoreSelection(), pl.plan, 'restore');
      expect(refusedOut.code).toBe('refused');
      if (refusedOut.code === 'refused' && refusedOut.reason === 'plan') {
        expect(refusedOut.refusals.some((rf) => rf.code === 'board_mismatch')).toBe(true);
      } else {
        throw new Error(`expected plan refusal, got ${JSON.stringify(refusedOut)}`);
      }
      expect(mock.outLog.filter((f) => isDataWriteFrame(f))).toEqual([]);
      expect(sync.held).toBe(false);
      expect(ops.phase).toBe('idle');
      expect(history.canUndo).toBe(true);
      history.undo();
      expect(undone).toBe(true);

      // Step-3 modeSwitchFailed: drop both setSystemMode attempts while connected -> notStarted(modeSwitchFailed)
      const q = keyByName('Q');
      const macFile = toSource(r.board);
      macFile.settings!.systemMode = 1;
      macFile.profiles[0].keymap![0][q.id] = 0x0012;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl2 = ops.plan(macFile, sel);
      expect(pl2.ok).toBe(true);
      if (!pl2.ok) return;

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 1 }, action: { type: 'dropReply', lands: false }, times: 2 });
      const modeFailOut = await ops.run(macFile, sel, pl2.plan, 'restore');
      expect(modeFailOut.code).toBe('notStarted');
      if (modeFailOut.code === 'notStarted') expect(modeFailOut.reason).toBe('modeSwitchFailed');
      expect(mock.hardwareMode).toBe(0);
    }

    // 4. Profile copy through boardOps.run(..., 'copy'): keeps copy with what='copy', source untouched, target name kept
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock();
      const q = keyByName('Q');
      mock.injectKeycode(1, 0, q, 0x0015);
      mock.syncFlash();

      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const src = toSource(r.board);
      const sel: Selection = { kind: 'copy', targets: [{ from: 1, to: 2, name: false }], macros: false, settings: false };
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      const out = await ops.run(src, sel, pl.plan, 'copy');
      expect(out.code).toBe('done');
      const kept = ops.keptCopy();
      expect(kept).not.toBeNull();
      expect(kept!.what).toBe('copy');
      expect(mock.snapshotBoard('ram').profiles[2].keymap[0][q.id]).toBe(0x0015);
      expect(mock.snapshotBoard('ram').profiles[2].name).toBe(r.board.profiles[2].name);
      expect(diffSection('keymap', 1, r.board, mock.snapshotBoard('ram'), r.ctx)).toEqual([]);
    }
  });
});

describe('B2: a run that ends before anything was written', () => {
  async function otherBankReview() {
    const esc = keyByName('Esc');
    const q = keyByName('Q');
    const { mock, device, ops } = await connectMock({ keymapBanks: true, mode: 0 });
    mock.injectKeycode(0, 2, esc, 0xf200, 1);
    mock.injectKeycode(0, 0, q, 0x000e, 1);
    mock.syncFlash();
    const r = await ops.read();
    if (r.code !== 'done') throw new Error(r.code);
    const macFile = toSource(r.board);
    macFile.settings!.systemMode = 1;
    macFile.profiles[0].keymap![2][esc.id] = 0x0004;
    macFile.profiles[0].keymap![0][q.id] = 0x0005;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(macFile, sel);
    if (!pl.ok) throw new Error('plan');
    mock.resetCounters();
    return { mock, device, ops, q, run: () => ops.run(macFile, sel, pl.plan, 'restore') };
  }

  it('keeps the copy from before the last write', async () => {
    const { mock, ops, run } = await otherBankReview();
    const earlier = buildKeptCopy(mock.snapshotBoard('ram', 0), 'restore', 0, new Date('2026-12-25T09:00:00.000Z'));
    expect(storeCopy(earlier).ok).toBe(true);
    expect(closeCopy(earlier.id)).toBe(true);
    expect((await run()).code).toBe('review');
    expect(mock.hardwareMode).toBe(0);
    const copies = ops.keptCopies();
    expect(copies).toHaveLength(1);
    expect(copies[0].id).toBe(earlier.id);
    expect(copies[0].open).toBe(false);
  });

  it('leaves no kept copy when there was none', async () => {
    const { run } = await otherBankReview();
    expect((await run()).code).toBe('review');
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBeNull();
  });

  it('follows the keyboard when it cannot be put back to the old mode', async () => {
    const { mock, device, q, run } = await otherBankReview();
    const keymap = useKeymapStore();
    await keymap.load();
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 2 }, action: { type: 'dropReply', lands: false }, times: 2 });
    expect((await run()).code).toBe('review');
    expect(mock.hardwareMode).toBe(1);
    expect(device.keyboardMode).toBe(1);
    expect(device.layer0[q.id]).toBe(0x000e);
    await vi.waitFor(() => expect(keymap.loadedProfile).toBe(0));
    expect(keymap.values[0][q.id]).toBe(0x000e);
  });

  it('a read alone does not load the open pages again', async () => {
    const { ops } = await connectMock();
    const perf = usePerformanceStore();
    const keymap = useKeymapStore();
    await perf.load();
    await keymap.load();
    const seq = perf.readSeq;
    const load = vi.spyOn(keymap, 'load');
    expect((await ops.read()).code).toBe('done');
    expect(perf.readSeq).toBe(seq);
    expect(load).not.toHaveBeenCalled();
  });
});

describe('B2: survivor guards (o-otherkm, o-km-reload, o-token, o-clear-dl, o-lastread, o-afterflush, o-conn-flush, o-step6only, o-layer0)', () => {
  it('o-otherkm: step-3 mode switch passes otherKeymaps to runPlan so modeMoved during keymap restores BOTH banks', async () => {
    const { mock, ops } = await connectMock({ keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');
    mock.injectKeycode(0, 0, q, 0x0004, 0); // bank 0: A
    mock.injectKeycode(0, 0, w, 0x0005, 0); // bank 0: B
    mock.injectKeycode(0, 0, q, 0x0006, 1); // bank 1: C
    mock.injectKeycode(0, 0, w, 0x0007, 1); // bank 1: D
    mock.syncFlash();

    const beforeWin = mock.snapshotBoard('ram', 0);
    const beforeMac = mock.snapshotBoard('ram', 1);

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const macFile = toSource(beforeMac);
    macFile.settings!.systemMode = 1;
    macFile.profiles[0].keymap![0][q.id] = 0x0010;
    macFile.profiles[0].keymap![0][w.id] = 0x0011;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(macFile, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    // During step 4 writes to bank 1, switch hardware mode back to 0 right before 2nd setKeycode so it lands in bank 0!
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 0, timing: 'before' } });

    const out = await ops.run(macFile, sel, pl.plan, 'restore');
    expect(out.code).toBe('stopped');
    if (out.code !== 'stopped') return;
    expect(out.outcome.why).toBe('modeMoved');
    expect(out.outcome.back).toBe(true);
    expect(out.outcome.otherBank).toBe(false);
    expect(out.modeReverted).toBe(true);
    expect(mock.hardwareMode).toBe(0);

    // BOTH banks must equal their original state in RAM AND flash after replug!
    expect(diffSection('keymap', 0, beforeWin, mock.snapshotBoard('ram', 0), r.ctx)).toEqual([]);
    expect(diffSection('keymap', 0, beforeMac, mock.snapshotBoard('ram', 1), r.ctx)).toEqual([]);
    mock.simulateReplug();
    expect(diffSection('keymap', 0, beforeWin, mock.snapshotBoard('ram', 0), r.ctx)).toEqual([]);
    expect(diffSection('keymap', 0, beforeMac, mock.snapshotBoard('ram', 1), r.ctx)).toEqual([]);
  });

  it('o-km-reload: mode change clears old-mode factory defaults and bumps keymap epoch so stale DefaultDiff is refused', async () => {
    const { mock, ops } = await connectMock({ keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const keymap = useKeymapStore();
    await keymap.load();
    await keymap.loadDefaults();
    expect(Object.keys(keymap.defaults[0]).length).toBeGreaterThan(0);
    const oldEpoch = keymap.epoch;
    const oldDiff = await keymap.computeDefaultDiff(0);

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const macFile = toSource(r.board);
    macFile.settings!.systemMode = 1;
    macFile.profiles[0].keymap![0][q.id] = 0x0013;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(macFile, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    const out = await ops.run(macFile, sel, pl.plan, 'restore');
    expect(out.code).toBe('done');
    expect(mock.hardwareMode).toBe(1);
    expect(keymap.epoch).toBeGreaterThan(oldEpoch);
    expect(Object.keys(keymap.defaults[0])).toEqual([]);
    expect(keymap.applyDefault(0, oldDiff)).toBe(0);
    expect(keymap.values[0][q.id]).toBe(0x0013);
  });

  it('o-token: old connection run unwinding while a NEW run is active on the new connection preserves new run hold, history suspension and phase', async () => {
    const { mock: mock1, device, ops } = await connectMock({ seed: 'max' });
    const sync = useSyncStore();
    const history = useHistoryStore();

    // Gate old run on mock1
    let hit1!: () => void;
    const hit1P = new Promise<void>((res) => { hit1 = res; });
    let release1!: () => void;
    const gate1 = new Promise<void>((res) => { release1 = res; });
    const orig1 = mock1.getProfileName.bind(mock1);
    vi.spyOn(mock1, 'getProfileName').mockImplementation(async (slot) => {
      if (slot === 0) { hit1(); await gate1; }
      return orig1(slot);
    });

    const oldRun = ops.read();
    await hit1P;
    expect(ops.phase).toBe('reading');

    // Disconnect mock1 and connect mock2, then start a NEW read gated mid-flight on mock2!
    await device.disconnect({ flush: false });
    const mock2 = new BoardRunMock({ seed: 'pro' });
    await device.adoptFromFirmware(mock2, true, 'pro');

    let hit2!: () => void;
    const hit2P = new Promise<void>((res) => { hit2 = res; });
    let release2!: () => void;
    const gate2 = new Promise<void>((res) => { release2 = res; });
    const orig2 = mock2.getProfileName.bind(mock2);
    vi.spyOn(mock2, 'getProfileName').mockImplementation(async (slot) => {
      if (slot === 0) { hit2(); await gate2; }
      return orig2(slot);
    });

    const newRun = ops.read();
    await hit2P;
    expect(ops.phase).toBe('reading');
    expect(history.suspended).toBe(true);

    // Unwind old run WHILE newRun is still active!
    release1();
    expect((await oldRun).code).toBe('lost');

    // New run MUST keep phase, history suspension, AND sync hold!
    expect(ops.phase).toBe('reading');
    expect(history.suspended).toBe(true);
    const intruder = vi.fn(async (t) => { await t.setRgbSleep(44); });
    sync.enqueue({ key: 'test:tokenHold', label: 'hold', write: intruder, verify: async () => true });
    await expect(sync.flush()).rejects.toThrow();
    expect(intruder).not.toHaveBeenCalled();

    // Release new run -> finishes cleanly and releases everything
    release2();
    expect((await newRun).code).toBe('done');
    expect(ops.phase).toBe('idle');
    expect(history.suspended).toBe(false);
  });

  it('o-clear-dl and o-lastread: disconnect clears lastRead and downloaded fingerprints so a download on connection 1 does not count on connection 2', async () => {
    const { device, ops } = await connectMock({ seed: 'max' });
    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;

    const q = keyByName('Q');
    const src = toSource(r1.board);
    src.profiles[0].keymap![0][q.id] = 0x0015; // R (differs from Q=0x14)
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl1 = ops.plan(src, sel);
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect((await ops.run(src, sel, pl1.plan, 'restore')).code).toBe('needDownload');
    expect(ops.download()).not.toBeNull();

    // o-lastread: disconnect clears lastRead immediately (plan refuses notRead, download returns null)
    await device.disconnect({ flush: false });
    expect(ops.lastRead).toBeNull();
    expect(ops.download()).toBeNull();
    expect(ops.plan(src, sel)).toEqual({ ok: false, notRead: true, refusals: [] });

    // o-clear-dl: reconnect an identical Max board (same fingerprint) -> MUST require a fresh download on this connection!
    const mock2 = new BoardRunMock({ seed: 'max' });
    await device.adoptFromFirmware(mock2, true, 'max');
    const r2 = await ops.read();
    expect(r2.code).toBe('done');
    if (r2.code !== 'done') return;
    const pl2 = ops.plan(src, sel);
    expect(pl2.ok).toBe(true);
    if (!pl2.ok) return;

    mock2.resetCounters();
    const out2 = await ops.run(src, sel, pl2.plan, 'restore');
    expect(out2.code).toBe('needDownload');
    expect(mock2.outLog.filter((f) => isDataWriteFrame(f) || frameNameOf(f).startsWith('commit:'))).toEqual([]);
  });

  it('o-afterflush and o-conn-flush: calibration starting or connection swapping during sync.flush() aborts with 0 frames to the board', async () => {
    // 1. o-afterflush: calibration starts during sync.flush() -> refused(calibrating), 0 frames
    {
      const { mock, ops } = await connectMock();
      const sync = useSyncStore();
      const cal = useCalibrationStore();
      vi.spyOn(sync, 'flush').mockImplementationOnce(async () => {
        cal.phase = 'running';
      });
      mock.resetCounters();
      expect(await ops.read()).toEqual({ code: 'refused', reason: 'calibrating' });
      expect(mock.outLog).toEqual([]);
      expect(ops.phase).toBe('idle');
      cal.phase = 'idle';
    }

    // 2. o-conn-flush: keyboard disconnects and a NEW keyboard connects while sync.flush() resolves -> lost, 0 frames to new keyboard!
    {
      makePinia();
      localStorage.clear();
      const { device, ops } = await connectMock({ seed: 'max' });
      const sync = useSyncStore();
      const mock2 = new BoardRunMock({ seed: 'pro' });
      vi.spyOn(sync, 'flush').mockImplementationOnce(async () => {
        await device.disconnect({ flush: false });
        await device.adoptFromFirmware(mock2, true, 'pro');
        mock2.resetCounters();
      });

      expect(await ops.read()).toEqual({ code: 'lost' });
      expect(mock2.outLog).toEqual([]);
      expect(ops.phase).toBe('idle');
    }
  });

  it('o-step6only: kept copy whose keymaps already equal the active bank still switches back to homeMode when homeMode differs', async () => {
    const { mock, ops } = await connectMock({ keymapBanks: true, mode: 1 });
    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    // Source equals current board in mode 1 (0 writes, plan.mode === null), EXCEPT opts.homeMode === 0!
    const src = toSource(r.board);
    const sel = fullRestoreSelection();
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;
    expect(pl.plan.mode).toBeNull();

    const out = await ops.run(src, sel, pl.plan, 'restore', { homeMode: 0 });
    expect(out.code).toBe('done');
    if (out.code !== 'done') return;
    expect(out.wrote).toBe(true);
    expect(out.homeModeRestored).toBe(true);
    expect(mock.hardwareMode).toBe(0);
  });

  it('o-layer0: when Step 6 setSystemMode lands on homeMode but confirm fails (swHome.ok=false, fallback getSystemMode reads homeMode), layer0 is re-read from hardware instead of copying current', async () => {
    const { mock, device, ops } = await connectMock({ keymapBanks: true, mode: 1 });
    const q = keyByName('Q');
    mock.injectKeycode(0, 0, q, 0x0004, 0); // bank 0: A
    mock.injectKeycode(0, 0, q, 0x0006, 1); // bank 1: C
    mock.syncFlash();

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const src = toSource(r.board);
    src.profiles[0].keymap![0][q.id] = 0x0010; // write M into bank 1, then step 6 switches to homeMode=0
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    // Drop the 2 getSystemMode confirmation reads right after setSystemMode(0) in step 6 (so swHome.ok=false while hardware IS in mode 0),
    // and allow the 3rd getSystemMode (line 741 fallback) to return 0!
    let sawSetMode = false;
    let droppedAfterSetMode = 0;
    mock.addFault({
      when: {
        kind: 'match',
        predicate: (_req, ctx) => {
          if (ctx.name === 'setSystemMode') { sawSetMode = true; return false; }
          if (sawSetMode && ctx.name === 'getSystemMode' && droppedAfterSetMode < 2) {
            droppedAfterSetMode++;
            return true;
          }
          return false;
        },
      },
      action: { type: 'dropReply', lands: false },
      times: 2,
    });

    const out = await ops.run(src, sel, pl.plan, 'restore', { homeMode: 0 });
    expect(out.code).toBe('done');
    if (out.code !== 'done') return;
    expect(out.homeModeRestored).toBe(false);
    expect(mock.hardwareMode).toBe(0);
    // Hardware is in bank 0 (A = 0x0004), NOT bank 1 (M = 0x0010 from `current`)!
    expect(device.layer0[q.id]).toBe(0x0004);
  });
});

describe('Review fixes: S1, S1b (kept copies)', () => {
  it('S1: recovery interrupted too keeps original open copy across reconnects and restores original on second recovery', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max', keymapBanks: true });
    const q = keyByName('Q');
    const w = keyByName('W');

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    const orig = structuredClone(r1.board);
    const ctx = r1.ctx;

    const src = toSource(r1.board);
    for (const p of [0, 1]) {
      src.profiles[p].keymap![0][q.id] = 0x0008;
      src.profiles[p].keymap![0][w.id] = 0x0009;
    }
    const sel: Selection = { kind: 'restore', targets: [0, 1].map((i) => ({ from: i, to: i, name: false })), macros: false, settings: false };
    const pl1 = ops.plan(src, sel);
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;

    // Step 1: restore unplugged after profile 0 committed, halfway through profile 1 -> half-written keyboard
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'unplug', lands: false } });
    const out1 = await ops.run(src, sel, pl1.plan, 'restore');
    expect(out1.code).toBe('lost');

    // Reconnect (simulating reload with fresh Pinia too)
    await device.disconnect({ flush: false });
    mock.simulateReplug();
    makePinia();
    const device2 = useDeviceStore();
    await device2.adoptFromFirmware(mock, true, 'max');
    const ops2 = useBoardOpsStore();
    const keptAfter1 = ops2.keptCopy(ctx);
    expect(keptAfter1).not.toBeNull();
    expect(keptAfter1!.source.profiles[0].keymap![0][q.id]).toBe(orig.profiles[0].keymap[0][q.id]);

    // Step 2: start recovery from keptAfter1, unplugged on 1st setKeycode!
    const r2 = await ops2.read();
    expect(r2.code).toBe('done');
    const pl2 = ops2.plan(keptAfter1!.source, sel);
    expect(pl2.ok).toBe(true);
    if (!pl2.ok) return;
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 1 }, action: { type: 'unplug', lands: false } });
    const out2 = await ops2.run(keptAfter1!.source, sel, pl2.plan, 'restore', { homeMode: keptAfter1!.homeMode });
    expect(out2.code).toBe('lost');

    // Step 3: reconnect again after reload — original state MUST still be kept and restore cleanly!
    await device2.disconnect({ flush: false });
    mock.simulateReplug();
    makePinia();
    const device3 = useDeviceStore();
    await device3.adoptFromFirmware(mock, true, 'max');
    const ops3 = useBoardOpsStore();
    const r3 = await ops3.read();
    expect(r3.code).toBe('done');

    const copies3 = ops3.keptCopies(ctx);
    expect(copies3).toHaveLength(2);
    // K2: Step 2 unplugged on setKeycode #1 with lands=false (never reached flash), so r3 closed Step 2's copy,
    // leaving only the original copy open as the top row!
    expect(copies3.map((c) => c.open)).toEqual([true, false]);
    const origKept = copies3[0];
    expect(origKept.source.profiles[0].keymap![0][q.id]).toBe(orig.profiles[0].keymap[0][q.id]);

    const fullSel = fullRestoreSelection();
    const pl3 = ops3.plan(origKept.source, fullSel);
    expect(pl3.ok).toBe(true);
    if (!pl3.ok) return;
    const out3 = await ops3.run(origKept.source, fullSel, pl3.plan, 'restore', { homeMode: origKept.homeMode });
    expect(out3.code).toBe('done');
    expect([0, 1].flatMap((p) => diffSection('keymap', p, orig, mock.snapshotBoard('ram'), ctx))).toEqual([]);
    mock.simulateReplug();
    expect([0, 1].flatMap((p) => diffSection('keymap', p, orig, mock.snapshotBoard('ram'), ctx))).toEqual([]);
    // D3: after complete recovery, original closes and only the single newest closed copy remains!
    const afterDone = ops3.keptCopies(ctx);
    expect(afterDone).toHaveLength(1);
    expect(afterDone[0].open).toBe(false);
    expect(afterDone[0].id).not.toBe(origKept.id);
  });

  it('S1: full storage at step 2 returns needDownload while keeping the original open copy intact', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max', keymapBanks: true });
    const q = keyByName('Q');
    const w = keyByName('W');

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    const orig = structuredClone(r1.board);
    const ctx = r1.ctx;

    const src = toSource(r1.board);
    for (const p of [0, 1]) {
      src.profiles[p].keymap![0][q.id] = 0x0008;
      src.profiles[p].keymap![0][w.id] = 0x0009;
    }
    const sel: Selection = { kind: 'restore', targets: [0, 1].map((i) => ({ from: i, to: i, name: false })), macros: false, settings: false };
    const pl1 = ops.plan(src, sel);
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;

    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'unplug', lands: false } });
    expect((await ops.run(src, sel, pl1.plan, 'restore')).code).toBe('lost');

    // Reconnect and simulate full localStorage on step 2
    await device.disconnect({ flush: false });
    mock.simulateReplug();
    await device.adoptFromFirmware(mock, true, 'max');
    const copiesBefore = ops.keptCopies(ctx);
    expect(copiesBefore).toHaveLength(1);
    expect(copiesBefore[0].open).toBe(true);
    const origId = copiesBefore[0].id;
    const rawBefore = localStorage.getItem(KEPT_COPY_KEY);

    expect((await ops.read()).code).toBe('done');
    const pl2 = ops.plan(copiesBefore[0].source, fullRestoreSelection());
    expect(pl2.ok).toBe(true);
    if (!pl2.ok) return;

    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    mock.resetCounters();
    const outNeed = await ops.run(copiesBefore[0].source, fullRestoreSelection(), pl2.plan, 'restore', { homeMode: copiesBefore[0].homeMode });
    expect(outNeed.code).toBe('needDownload');
    expect(mock.outLog.filter((f) => isDataWriteFrame(f))).toEqual([]);
    // Original open copy MUST remain untouched!
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe(rawBefore);
    expect(ops.keptCopies(ctx).map((c) => c.id)).toEqual([origId]);

    // After downloading current state, recovery proceeds even with full storage, restoring original!
    expect(ops.download()).not.toBeNull();
    setSpy.mockRestore();
    const outDone = await ops.run(copiesBefore[0].source, fullRestoreSelection(), pl2.plan, 'restore', { homeMode: copiesBefore[0].homeMode });
    expect(outDone.code).toBe('done');
    expect([0, 1].flatMap((p) => diffSection('keymap', p, orig, mock.snapshotBoard('ram'), ctx))).toEqual([]);
  });

  it('S1 + D2 + D3: interrupted restore that switched mode — partial recovery or failed homeMode switch keeps open copy open; complete recovery closes it', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');
    mock.injectKeycode(0, 0, q, 0x0004, 0);
    mock.injectKeycode(0, 0, q, 0x0006, 1);
    mock.injectKeycode(1, 0, w, 0x0007, 1);
    mock.syncFlash();

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    const ctx = r1.ctx;

    const macSrc = toSource(mock.snapshotBoard('ram', 1));
    macSrc.settings!.systemMode = 1;
    macSrc.profiles[0].keymap![0][q.id] = 0x0010;
    macSrc.profiles[1].keymap![0][w.id] = 0x0011;
    const sel01: Selection = { kind: 'restore', targets: [0, 1].map((i) => ({ from: i, to: i, name: false })), macros: false, settings: false };
    const pl1 = ops.plan(macSrc, sel01);
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;

    // Unplug after profile 0 committed in macOS mode (mode 1), before profile 1 finishes
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'unplug', lands: false } });
    expect((await ops.run(macSrc, sel01, pl1.plan, 'restore')).code).toBe('lost');

    // Reconnect: keyboard is in mode 1; open copy holds mode-1 keymaps with homeMode = 0!
    await device.disconnect({ flush: false });
    mock.simulateReplug();
    await device.adoptFromFirmware(mock, true, 'max');
    expect(mock.hardwareMode).toBe(1);
    const openBefore = ops.keptCopies(ctx);
    expect(openBefore).toHaveLength(1);
    expect(openBefore[0].open).toBe(true);
    expect(openBefore[0].homeMode).toBe(0);
    expect(openBefore[0].payload.settings.systemMode).toBe(1);
    const origOpenId = openBefore[0].id;

    // 1. Partial recovery (only profile 1, leaving profile 0 changed, no homeMode) -> open copy stays OPEN!
    expect((await ops.read()).code).toBe('done');
    const partialSel: Selection = { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false };
    const plPart = ops.plan(openBefore[0].source, partialSel);
    expect(plPart.ok).toBe(true);
    if (!plPart.ok) return;
    expect((await ops.run(openBefore[0].source, partialSel, plPart.plan, 'restore')).code).toBe('done');
    const afterPartial = ops.keptCopies(ctx);
    expect(afterPartial.some((c) => c.id === origOpenId && c.open)).toBe(true);

    // 2. Full recovery where Step 6 (switch back to homeMode=0) FAILS -> keymap matches, but mode is still 1 !== homeMode(0) -> stays OPEN!
    expect((await ops.read()).code).toBe('done');
    const fullSel = fullRestoreSelection();
    const plFull1 = ops.plan(openBefore[0].source, fullSel);
    expect(plFull1.ok).toBe(true);
    if (!plFull1.ok) return;
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 1 }, action: { type: 'dropReply', lands: false }, times: 2 });
    const outFailHome = await ops.run(openBefore[0].source, fullSel, plFull1.plan, 'restore', { homeMode: 0 });
    expect(outFailHome.code).toBe('done');
    if (outFailHome.code === 'done') expect(outFailHome.homeModeRestored).toBe(false);
    expect(mock.hardwareMode).toBe(1);
    const afterFailHome = ops.keptCopies(ctx);
    expect(afterFailHome.find((c) => c.id === origOpenId)?.open).toBe(true);

    // 3. Complete recovery where Step 6 succeeds -> mode returns to 0, open copy closes, and D3 leaves only 1 closed row!
    expect((await ops.read()).code).toBe('done');
    const plFull2 = ops.plan(openBefore[0].source, fullSel);
    expect(plFull2.ok).toBe(true);
    if (!plFull2.ok) return;
    const outComplete = await ops.run(openBefore[0].source, fullSel, plFull2.plan, 'restore', { homeMode: 0 });
    expect(outComplete.code).toBe('done');
    if (outComplete.code === 'done') expect(outComplete.homeModeRestored).toBe(true);
    expect(mock.hardwareMode).toBe(0);
    const afterComplete = ops.keptCopies(ctx);
    expect(afterComplete).toHaveLength(1);
    expect(afterComplete[0].open).toBe(false);
    expect(afterComplete[0].id).not.toBe(origOpenId);
  });

  it('S1b + D1: a run stopped or lost before its first data write removes its own copy, restores the displaced copy, and keeps another tab copy', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max' });
    const q = keyByName('Q');

    // Run 1 succeeds -> stores a closed kept copy with original Q value
    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    const origQ = r1.board.profiles[1].keymap[0][q.id];
    const src1 = toSource(r1.board);
    src1.profiles[1].keymap![0][q.id] = 0x0008;
    const sel: Selection = { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false };
    const pl1 = ops.plan(src1, sel);
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;
    expect((await ops.run(src1, sel, pl1.plan, 'restore')).code).toBe('done');
    const keptAfter1 = ops.keptCopies(r1.ctx);
    expect(keptAfter1).toHaveLength(1);
    const earlierId = keptAfter1[0].id;
    expect(keptAfter1[0].open).toBe(false);
    expect(keptAfter1[0].source.profiles[1].keymap![0][q.id]).toBe(origQ);

    // Prepare a foreign-board copy that another tab will write mid-run (D1)
    const proMock = new BoardRunMock({ seed: 'pro' });
    await proMock.getDeviceInfo();
    await proMock.getProtocolVersion();
    const proBoard = proMock.snapshotBoard('ram', 0);
    const proCtx = proMock.snapshotContext();
    await proMock.close();
    const otherTabCopy = buildKeptCopy(proBoard, 'restore', 0, new Date('2026-12-25T23:59:00.000Z'));

    // Run 2 stops before its first data write while another tab writes otherTabCopy!
    const r2 = await ops.read();
    expect(r2.code).toBe('done');
    if (r2.code !== 'done') return;
    const src2 = toSource(r2.board);
    src2.profiles[1].keymap![0][q.id] = 0x0009;
    const pl2 = ops.plan(src2, sel);
    expect(pl2.ok).toBe(true);
    if (!pl2.ok) return;

    mock.resetCounters();
    let writeFrames = 0;
    mock.addFault({
      when: {
        kind: 'match',
        predicate: () => {
          if (ops.phase !== 'writing') return false;
          writeFrames++;
          if (writeFrames === 1) {
            // Simulate another tab storing its copy during this run!
            storeCopy(otherTabCopy);
            return true;
          }
          return false;
        },
      },
      action: { type: 'switchProfile', to: 3, timing: 'before' },
    });

    const out2 = await ops.run(src2, sel, pl2.plan, 'restore');
    expect(out2.code).toBe('stopped');
    if (out2.code !== 'stopped') return;
    expect(out2.outcome.why).toBe('profileMoved');
    expect(out2.outcome.back).toBe(true);
    expect(out2.outcome.wroteData).toBe(false);
    expect(mock.outLog.filter((f) => isDataWriteFrame(f))).toEqual([]);

    // Earlier kept copy is back AND otherTabCopy from the other tab was NOT lost (D1)!
    const keptAfter2 = ops.keptCopies(r1.ctx);
    expect(keptAfter2).toHaveLength(1);
    expect(keptAfter2[0].id).toBe(earlierId);
    expect(keptAfter2[0].source.profiles[1].keymap![0][q.id]).toBe(origQ);
    expect(ops.keptCopies(proCtx).map((c) => c.id)).toEqual([otherTabCopy.id]);

    // Run 3 is LOST before its first data write -> also restores earlierId & keeps otherTabCopy!
    mock.resetCounters();
    let writeFrames3 = 0;
    mock.addFault({
      when: {
        kind: 'match',
        predicate: () => {
          if (ops.phase !== 'writing') return false;
          writeFrames3++;
          return writeFrames3 === 1;
        },
      },
      action: { type: 'unplug', lands: false },
    });
    const out3 = await ops.run(src2, sel, pl2.plan, 'restore');
    expect(out3.code).toBe('lost');
    if (out3.code === 'lost' && out3.outcome) expect(out3.outcome.wroteData).toBe(false);
    expect(ops.keptCopies(r1.ctx).map((c) => c.id)).toEqual([earlierId]);
    expect(ops.keptCopies(proCtx).map((c) => c.id)).toEqual([otherTabCopy.id]);
    await device.disconnect({ flush: false });
  });
});

describe('Review fixes: S5 (copy source and mode guard)', () => {
  it('S5: copy planned in Windows mode, mode switched to macOS before run() -> moved(mode), 0 data writes, both banks untouched', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    mock.injectKeycode(0, 0, q, 0x0010, 0);
    mock.injectKeycode(0, 0, q, 0x0011, 1);
    mock.injectKeycode(1, 0, q, 0x0004, 0);
    mock.injectKeycode(1, 0, q, 0x0005, 1);
    mock.syncFlash();

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;
    const src = toSource(r.board);
    const cs: Selection = { kind: 'copy', targets: [{ from: 0, to: 1, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, cs);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Switch hardware to macOS mode before Confirm!
    mock.setHardwareMode(1);
    mock.resetCounters();
    const out = await ops.run(src, cs, pl.plan, 'copy');
    expect(out.code).toBe('moved');
    if (out.code !== 'moved') return;
    expect(out.which).toBe('mode');
    expect(out.mode).toBe(1);
    expect(device.keyboardMode).toBe(1);
    expect(mock.outLog.filter((f) => isDataWriteFrame(f) || frameNameOf(f).startsWith('commit:'))).toEqual([]);
    // Both banks untouched!
    expect(mock.snapshotBoard('ram', 0).profiles[1].keymap[0][q.id]).toBe(0x0004);
    expect(mock.snapshotBoard('ram', 1).profiles[1].keymap[0][q.id]).toBe(0x0005);
  });

  it('S5: copy takes its source from the read inside run(), never the stale source from behind the dialog', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    mock.injectKeycode(0, 0, q, 0x0010, 0);
    mock.injectKeycode(1, 0, q, 0x0004, 0);
    mock.syncFlash();

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;
    const staleSrc = toSource(r.board);
    const cs: Selection = { kind: 'copy', targets: [{ from: 0, to: 1, name: false }], macros: false, settings: false };
    const pl = ops.plan(staleSrc, cs);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Profile 0 changes on the keyboard BEFORE Confirm (now Q = 0x0019 instead of stale 0x0010)!
    mock.injectKeycode(0, 0, q, 0x0019, 0);
    mock.syncFlash();

    const out = await ops.run(staleSrc, cs, pl.plan, 'copy');
    expect(out.code).toBe('done');
    expect(mock.snapshotBoard('ram', 0).profiles[1].keymap[0][q.id]).toBe(0x0019);
    expect(mock.snapshotBoard('flash', 0).profiles[1].keymap[0][q.id]).toBe(0x0019);
  });
});

describe('Review fixes: S3 (follow mode after modeMoved even when back=true)', () => {
  it('S3: mode switched right before first write of run -> app follows real mode and clears lastRead', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    mock.injectKeycode(0, 0, q, 0x0004, 0);
    mock.injectKeycode(0, 0, q, 0x000c, 1);
    mock.syncFlash();

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;
    const src = toSource(r.board);
    src.profiles[0].keymap![0][q.id] = 0x0008;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    let fired = false;
    mock.addFault({
      when: {
        kind: 'match',
        predicate: (_req, ctx) => {
          if (fired || ops.phase !== 'writing' || ctx.name !== 'getActiveProfile') return false;
          fired = true;
          return true;
        },
      },
      action: { type: 'switchMode', to: 1, timing: 'after' },
    });

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('stopped');
    if (out.code !== 'stopped') return;
    expect(out.outcome.why).toBe('modeMoved');
    expect(out.outcome.back).toBe(true);
    expect(mock.hardwareMode).toBe(1);
    expect(device.keyboardMode).toBe(1);
    expect(ops.lastRead).toBeNull();
    expect(device.layer0[q.id]).toBe(0x000c);
  });

  it('S3: mode switched before next section after a keymap section already finished (Step 3 mode switch) -> app follows real mode and clears lastRead', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    mock.injectKeycode(0, 0, q, 0x0004, 0);
    mock.injectKeycode(0, 0, q, 0x0006, 1);
    mock.syncFlash();

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;
    const macSrc = toSource(mock.snapshotBoard('ram', 1));
    macSrc.settings!.systemMode = 1;
    macSrc.profiles[0].keymap![0][q.id] = 0x0010;
    macSrc.profiles[0].lighting![0].base.brightness = 42;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(macSrc, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    // After keymap section commits, switch hardware mode back to 0 right before lighting section checks mode!
    let sawLayoutCommit = false;
    let switched = false;
    mock.addFault({
      when: {
        kind: 'match',
        predicate: (_req, ctx) => {
          if (ctx.name === 'commit:LAYOUT') { sawLayoutCommit = true; return false; }
          if (sawLayoutCommit && !switched && ops.progress?.section === 'lighting' && ctx.name === 'getActiveProfile') {
            switched = true;
            return true;
          }
          return false;
        },
      },
      action: { type: 'switchMode', to: 0, timing: 'after' },
    });

    const out = await ops.run(macSrc, sel, pl.plan, 'restore');
    expect(out.code).toBe('stopped');
    if (out.code !== 'stopped') return;
    expect(out.outcome.done).toContainEqual({ section: 'keymap', profile: 0 });
    expect(out.outcome.why).toBe('modeMoved');
    expect(out.outcome.back).toBe(true);
    expect(mock.hardwareMode).toBe(0);
    expect(device.keyboardMode).toBe(0);
    expect(ops.lastRead).toBeNull();
    expect(device.layer0[q.id]).toBe(0x0004);
  });
});

describe('Review fixes: S4 (seen.fingerprint double-read guard in boardOps.run)', () => {
  it('S4: matching seen.fingerprint costs 1 read; differing seen re-reads once (equal twice proceeds, differing again returns moved with 0 writes)', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;
    const seen = { fingerprint: boardFingerprint(r.board), mode: r.board.settings.systemMode };

    const src = toSource(r.board);
    src.profiles[0].keymap![0][q.id] = 0x0008;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // 1. Normal case (seen matches read1): exactly 1 readBoard (1 getDeviceInfo), proceeds to done!
    mock.resetCounters();
    const outNormal = await ops.run(src, sel, pl.plan, 'restore', { seen });
    expect(outNormal.code).toBe('done');
    expect(mock.outLog.filter((f) => frameNameOf(f) === 'getDeviceInfo')).toHaveLength(1);

    // 2. Keyboard changed cleanly between dialog and Confirm (stable across both reads): re-reads once (2 getDeviceInfo), equal twice -> proceeds!
    mock.injectKeycode(0, 0, q, r.board.profiles[0].keymap[0][q.id]);
    mock.injectKeycode(0, 0, w, 0x0013); // stable change vs `seen`
    mock.syncFlash();
    mock.resetCounters();
    const outStable = await ops.run(src, sel, pl.plan, 'restore', { seen });
    expect(outStable.code).toBe('done');
    expect(mock.outLog.filter((f) => frameNameOf(f) === 'getDeviceInfo')).toHaveLength(2);
    expect(mock.snapshotBoard('ram').profiles[0].keymap[0][q.id]).toBe(0x0008);

    // 3. Disturbed read (read1 differs from seen AND read2 differs from read1): stops with `moved` and 0 data writes!
    mock.injectKeycode(0, 0, q, r.board.profiles[0].keymap[0][q.id]);
    mock.injectKeycode(0, 0, w, 0x0014); // differs from `seen`
    mock.syncFlash();
    mock.resetCounters();
    let devInfoCalls = 0;
    const origGetDeviceInfo = mock.getDeviceInfo.bind(mock);
    vi.spyOn(mock, 'getDeviceInfo').mockImplementation(async () => {
      devInfoCalls++;
      if (devInfoCalls === 2) {
        // Mutate keyboard before the second read so read1 !== read2!
        mock.injectKeycode(0, 0, w, 0x0015);
      }
      return origGetDeviceInfo();
    });

    const outUnstable = await ops.run(src, sel, pl.plan, 'restore', { seen });
    expect(outUnstable.code).toBe('moved');
    expect(devInfoCalls).toBe(2);
    expect(mock.outLog.filter((f) => isDataWriteFrame(f) || frameNameOf(f).startsWith('commit:'))).toEqual([]);
  });

  it('S4: after mode-branch review, res.seen holds the old-mode board really read so a second press costs 0 extra reads', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const esc = keyByName('Esc');
    const q = keyByName('Q');
    mock.injectKeycode(0, 0, q, 0x0004, 0);
    mock.injectKeycode(0, 0, q, 0x0006, 1); // distinct bank 1
    mock.injectKeycode(0, 2, esc, 0xf200, 1); // factory key only in bank 1
    mock.syncFlash();

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;
    const seen0 = { fingerprint: boardFingerprint(r.board), mode: r.board.settings.systemMode };

    const macFile = toSource(r.board);
    macFile.settings!.systemMode = 1;
    macFile.profiles[0].keymap![2][esc.id] = 0x0005;
    macFile.profiles[0].keymap![0][q.id] = 0x0010;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(macFile, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    const revOut = await ops.run(macFile, sel, pl.plan, 'restore', { seen: seen0 });
    expect(revOut.code).toBe('review');
    if (revOut.code !== 'review') return;
    // Second press passing revOut.seen must do ONLY 1 readBoard (no extra read even though revOut.board is bank 1)!
    const seenAfterRev = (revOut as { seen?: { fingerprint: string; mode: number } }).seen;
    expect(seenAfterRev).toEqual(seen0);

    mock.resetCounters();
    const doneOut = await ops.run(macFile, sel, revOut.plan, 'restore', { seen: seenAfterRev });
    expect(doneOut.code).toBe('done');
    expect(mock.outLog.filter((f) => frameNameOf(f) === 'getDeviceInfo')).toHaveLength(1);
  });
});

describe('Review survivor table: O37, O33, O11-O13, O16, O35-O36, O38', () => {
  it('O37: keyboard in macOS mode with no mode change -> first kept copy has homeMode === 1', async () => {
    const { ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 1 });
    const q = keyByName('Q');
    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;
    expect(r.board.settings.systemMode).toBe(1);

    const src = toSource(r.board);
    src.profiles[0].keymap![0][q.id] = 0x0015;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;
    expect(pl.plan.mode).toBeNull();

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('done');
    const copies = ops.keptCopies(r.ctx);
    expect(copies).toHaveLength(1);
    expect(copies[0].homeMode).toBe(1);
    expect(copies[0].payload.settings.systemMode).toBe(1);
  });

  it('O33: switchModeConfirmed retries when first setSystemMode is accepted without effect, and fails when both tries have no effect', async () => {
    const q = keyByName('Q');

    // Case 1: 1st setSystemMode resolves without changing hardware mode -> 2nd try succeeds!
    {
      const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const macSrc = toSource(r.board);
      macSrc.settings!.systemMode = 1;
      macSrc.profiles[0].keymap![0][q.id] = 0x0016;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macSrc, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      const origSetMode = mock.setSystemMode.bind(mock);
      let calls = 0;
      vi.spyOn(mock, 'setSystemMode').mockImplementation(async (m) => {
        calls++;
        if (calls === 1) return; // accepted silently without changing hardware mode!
        return origSetMode(m);
      });

      const out = await ops.run(macSrc, sel, pl.plan, 'restore');
      expect(out.code).toBe('done');
      expect(calls).toBe(2);
      expect(mock.hardwareMode).toBe(1);
      expect(mock.snapshotBoard('ram', 1).profiles[0].keymap[0][q.id]).toBe(0x0016);
    }

    // Case 2: BOTH setSystemMode tries resolve without changing hardware mode -> notStarted(modeSwitchFailed), 0 data writes!
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const macSrc = toSource(r.board);
      macSrc.settings!.systemMode = 1;
      macSrc.profiles[0].keymap![0][q.id] = 0x0016;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macSrc, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      const origSetMode = mock.setSystemMode.bind(mock);
      let calls = 0;
      vi.spyOn(mock, 'setSystemMode').mockImplementation(async (m) => {
        calls++;
        if (calls <= 2) return; // both switch attempts have no effect
        return origSetMode(m);
      });

      mock.resetCounters();
      const out = await ops.run(macSrc, sel, pl.plan, 'restore');
      expect(out.code).toBe('notStarted');
      if (out.code === 'notStarted') expect(out.reason).toBe('modeSwitchFailed');
      expect(mock.hardwareMode).toBe(0);
      expect(mock.outLog.filter((f) => isDataWriteFrame(f) && frameNameOf(f) !== 'setSystemMode')).toEqual([]);
    }
  });

  it('O11, O12, O13: advanced, lighting, and macro pages open -> new values shown after a run', async () => {
    const { ops } = await connectMock({ seed: 'max' });
    const adv = useAdvancedStore();
    const light = useLightingStore();
    const macro = useMacroStore();
    await adv.load();
    await light.load();
    await macro.load();

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const z = keyByName('Z');
    const src = toSource(r.board);
    src.profiles[0].advanced![z.id] = {
      mode: 1, row: z.row, col: z.col, type: 'DKS',
      keycodes: [0x04, 0x05, 0, 0], travels: [1, 4, 0, 0], deadzones: [1.0, 2.5],
    };
    const newBright = r.board.profiles[0].lighting[0].base.brightness === 33 ? 66 : 33;
    src.profiles[0].lighting![0].base.brightness = newBright;
    src.macros![0] = {
      meta: { id: 0, valid: true, actionCount: 2, repeatCount: 7, mode: 0 },
      actions: [
        { down: true, delay: 12, keycode: 0x04 },
        { down: false, delay: 15, keycode: 0x04 },
      ],
    };

    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: true, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('done');

    // O11: advanced store reloaded with new DKS record
    expect(adv.records[z.id]?.type).toBe('DKS');
    // O12: lighting store reloaded with new brightness
    expect(light.area0Base.brightness).toBe(newBright);
    // O13: macro store reloaded with new slot 0 meta
    expect(macro.slots[0].valid).toBe(true);
    expect(macro.slots[0].repeatCount).toBe(7);
  });

  it('O16: device.layer0 shows new keys after a run without another getKeymapRow read (keymap page closed)', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max' });
    const q = keyByName('Q');
    expect('keymap' in pinia.state.value).toBe(false);

    const r = await ops.read();
    expect(r.code).toBe('done');
    if (r.code !== 'done') return;

    const src = toSource(r.board);
    src.profiles[0].keymap![0][q.id] = 0x0017; // T
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Count getKeymapRow calls after phase returns to idle (finish() must NOT re-read layer0!)
    let extraReadsAfterCommit = 0;
    let sawCommit = false;
    const origGetKmRow = mock.getKeymapRow.bind(mock);
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      if (sawCommit) extraReadsAfterCommit++;
      return origGetKmRow(layer, row);
    });
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementation(async (group) => {
      const res = await origCommit(group);
      sawCommit = true;
      return res;
    });

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('done');
    expect(sawCommit).toBe(true);
    expect(extraReadsAfterCommit).toBe(0);
    expect(device.layer0[q.id]).toBe(0x0017);
  });

  it('O35, O36, O38: lastRead equals new state after done and after stopped; second read() clears needDownloadBoard', async () => {
    const { mock, ops } = await connectMock({ seed: 'max' });
    const q = keyByName('Q');

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;

    // O36: after done, lastRead holds the NEW restored value!
    const srcDone = toSource(r1.board);
    srcDone.profiles[0].keymap![0][q.id] = 0x0018;
    const sel0: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const plDone = ops.plan(srcDone, sel0);
    expect(plDone.ok).toBe(true);
    if (!plDone.ok) return;
    expect((await ops.run(srcDone, sel0, plDone.plan, 'restore')).code).toBe('done');
    expect(ops.lastRead?.board.profiles[0].keymap[0][q.id]).toBe(0x0018);

    // O35: after stopped (profile 0 finishes, profile 1 fails and is put back), lastRead holds profile 0's NEW value!
    const srcStop = toSource(ops.lastRead!.board);
    srcStop.profiles[0].keymap![0][q.id] = 0x0019;
    srcStop.profiles[1].keymap![0][q.id] = 0x001a;
    const sel01: Selection = { kind: 'restore', targets: [0, 1].map((i) => ({ from: i, to: i, name: false })), macros: false, settings: false };
    const plStop = ops.plan(srcStop, sel01);
    expect(plStop.ok).toBe(true);
    if (!plStop.ok) return;
    mock.resetCounters();
    // 1st setKeycode (p0) succeeds & commits; 2nd setKeycode (p1) refuses -> stopped with p0 done!
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'refuse' } });
    const outStop = await ops.run(srcStop, sel01, plStop.plan, 'restore');
    expect(outStop.code).toBe('stopped');
    expect(ops.lastRead?.board.profiles[0].keymap[0][q.id]).toBe(0x0019);

    // O38: storage throws -> needDownload sets needDownloadBoard; a subsequent ops.read() clears needDownloadBoard!
    const srcDl = toSource(ops.lastRead!.board);
    srcDl.profiles[0].keymap![0][q.id] = 0x001b;
    const plDl = ops.plan(srcDl, sel0);
    expect(plDl.ok).toBe(true);
    if (!plDl.ok) return;
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect((await ops.run(srcDl, sel0, plDl.plan, 'restore')).code).toBe('needDownload');
    expect(ops.needDownloadBoard).not.toBeNull();
    setSpy.mockRestore();

    expect((await ops.read()).code).toBe('done');
    expect(ops.needDownloadBoard).toBeNull();
  });

  it('fuzz regression (seeds 5209, 5261): stopped with refused after mode move, or transient timeout on post-stop getSystemMode, still follows hardware mode', async () => {
    const q = keyByName('Q');

    // Seed 5209: mode moves right after getActiveProfile, then setActiveProfile is refused -> why=refused, back=true, app MUST still follow mode 1!
    {
      const { mock, device, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const src = toSource(r.board);
      src.profiles[1].keymap![0][q.id] = 0x0018;
      const sel: Selection = { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false };
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      let moved = false;
      let refused = false;
      mock.addFault({
        when: {
          kind: 'match',
          predicate: (_req, ctx) => {
            if (moved || ops.phase !== 'writing' || ctx.name !== 'getActiveProfile') return false;
            moved = true;
            return true;
          },
        },
        action: { type: 'switchMode', to: 1, timing: 'after' },
      });
      mock.addFault({
        when: {
          kind: 'match',
          predicate: (_req, ctx) => {
            if (refused || !moved || ctx.name !== 'setActiveProfile') return false;
            refused = true;
            return true;
          },
        },
        action: { type: 'refuse' },
      });

      const out = await ops.run(src, sel, pl.plan, 'restore');
      expect(out.code).toBe('stopped');
      expect(mock.hardwareMode).toBe(1);
      expect(device.keyboardMode).toBe(1);
      expect(ops.lastRead).toBeNull();
    }

    // Seed 5261: modeMoved before first write AND post-stop getSystemMode drops once -> retry succeeds and app follows mode 0!
    {
      makePinia();
      localStorage.clear();
      const { mock, device, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 1 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const src = toSource(r.board);
      src.profiles[0].keymap![0][q.id] = 0x0018;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      let moved = false;
      let modeGetsInWrite = 0;
      mock.addFault({
        when: {
          kind: 'match',
          predicate: (_req, ctx) => {
            if (moved || ops.phase !== 'writing' || ctx.name !== 'getActiveProfile') return false;
            moved = true;
            return true;
          },
        },
        action: { type: 'switchMode', to: 0, timing: 'before' },
      });
      mock.addFault({
        when: {
          kind: 'match',
          predicate: (_req, ctx) => {
            if (!moved || ctx.name !== 'getSystemMode') return false;
            modeGetsInWrite++;
            // 1st getSystemMode is inside runPlan (detects modeMoved); 2nd is Step 5's first try -> drop it!
            return modeGetsInWrite === 2;
          },
        },
        action: { type: 'dropReply', lands: false },
      });

      const out = await ops.run(src, sel, pl.plan, 'restore');
      expect(out.code).toBe('stopped');
      expect(mock.hardwareMode).toBe(0);
      expect(device.keyboardMode).toBe(0);
      expect(ops.lastRead).toBeNull();
    }
  });
});

describe('Review fixes STEP3: K1, K2, K3, K4, U5, U6', () => {
  it('K1: old unfinished copy never steals protection from a new original; cutting recovery of top open copy keeps both originals open and stores recovery copy closed', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max' });
    const q = keyByName('Q');
    const qVec = () => mock.snapshotBoard('ram', 0).profiles.map((p) => p.keymap[0][q.id]);
    const copyQVec = (c: ReturnType<typeof ops.keptCopies>[number]) => c.source.profiles.map((p) => p.keymap![0][q.id]);

    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;
    const ctx = r0.ctx;
    const origQ = qVec();

    const runFile = async (code: number, cutAt?: number) => {
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') throw new Error('read');
      const src = toSource(r.board);
      for (const p of src.profiles) p.keymap![0][q.id] = code;
      const sel = fullRestoreSelection();
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) throw new Error('plan');
      mock.resetCounters();
      if (cutAt !== undefined) {
        mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: cutAt }, action: { type: 'unplug', lands: false } });
      }
      const res = await ops.run(src, sel, pl.plan, 'restore');
      if (cutAt !== undefined) {
        await device.disconnect({ flush: false });
        mock.simulateReplug();
        await device.adoptFromFirmware(mock, true, 'max');
      }
      return res;
    };

    // 1. First restore (0x04) cut at 3rd setKeycode -> open copy of original state
    expect((await runFile(0x04, 3)).code).toBe('lost');
    const after1 = ops.keptCopies(ctx);
    expect(after1.map((c) => [c.open, copyQVec(c)])).toEqual([[true, origQ]]);

    // 2. Second restore (0x05) succeeds -> keyboard is [5, 5, 5, 5], original remains open
    expect((await runFile(0x05)).code).toBe('done');
    expect(qVec()).toEqual([5, 5, 5, 5]);
    expect(ops.keptCopies(ctx).some((c) => c.open && copyQVec(c).every((v, i) => v === origQ[i]))).toBe(true);

    // 3. Third restore (0x06) cut at 3rd setKeycode -> keyboard is [6, 6, 5, 5], BOTH [5, 5, 5, 5] (top) AND origQ stay open!
    expect((await runFile(0x06, 3)).code).toBe('lost');
    expect(qVec()).toEqual([6, 6, 5, 5]);
    const beforeRecovery = ops.keptCopies(ctx);
    expect(beforeRecovery.filter((c) => c.open).map(copyQVec)).toEqual([
      [5, 5, 5, 5],
      origQ,
    ]);

    // 4. Recover top open copy ([5, 5, 5, 5]) passing keptId, and cut THAT recovery too!
    const top = beforeRecovery[0];
    expect((await ops.read()).code).toBe('done');
    const plRec = ops.plan(top.source, fullRestoreSelection());
    expect(plRec.ok).toBe(true);
    if (!plRec.ok) return;
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 1 }, action: { type: 'unplug', lands: false } });
    const recCut = await ops.run(top.source, fullRestoreSelection(), plRec.plan, 'restore', { homeMode: top.homeMode, keptId: top.id });
    expect(recCut.code).toBe('lost');
    await device.disconnect({ flush: false });
    mock.simulateReplug();
    await device.adoptFromFirmware(mock, true, 'max');

    // BOTH [5, 5, 5, 5] (top!) and origQ MUST still be open, and the cut recovery's own copy (if kept) is closed!
    const afterRecCut = ops.keptCopies(ctx);
    expect(afterRecCut[0].id).toBe(top.id);
    expect(afterRecCut[0].open).toBe(true);
    expect(afterRecCut.filter((c) => c.open).map(copyQVec)).toEqual([
      [5, 5, 5, 5],
      origQ,
    ]);
    expect(afterRecCut.filter((c) => !c.open).length).toBeLessThanOrEqual(1);

    // 5. Pressing top row again restores [5, 5, 5, 5] cleanly and closes [5, 5, 5, 5] while keeping origQ open!
    expect((await ops.read()).code).toBe('done');
    const plRec2 = ops.plan(afterRecCut[0].source, fullRestoreSelection());
    expect(plRec2.ok).toBe(true);
    if (!plRec2.ok) return;
    const recDone = await ops.run(afterRecCut[0].source, fullRestoreSelection(), plRec2.plan, 'restore', {
      homeMode: afterRecCut[0].homeMode,
      keptId: afterRecCut[0].id,
    });
    expect(recDone.code).toBe('done');
    expect(qVec()).toEqual([5, 5, 5, 5]);
    mock.simulateReplug();
    expect(qVec()).toEqual([5, 5, 5, 5]);
    const finalCopies = ops.keptCopies(ctx);
    expect(finalCopies.filter((c) => c.open).map(copyQVec)).toEqual([origQ]);
  });

  it('K1: restoring a closed copy with keptId stores own copy open and protects keptId even on quota retry', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max' });
    const q = keyByName('Q');
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;
    const ctx = r0.ctx;

    // Run 1 succeeds -> creates a closed copy C1 of original state
    const src1 = toSource(r0.board);
    for (const p of src1.profiles) p.keymap![0][q.id] = 0x0007;
    const pl1 = ops.plan(src1, fullRestoreSelection());
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;
    expect((await ops.run(src1, fullRestoreSelection(), pl1.plan, 'restore')).code).toBe('done');
    const c1 = ops.keptCopies(ctx)[0];
    expect(c1.open).toBe(false);

    // Add a closed copy of another keyboard (pro) that quota retry may evict
    const proMock = new BoardRunMock({ seed: 'pro' });
    await proMock.getDeviceInfo();
    await proMock.getProtocolVersion();
    const proClosed = buildKeptCopy(proMock.snapshotBoard('ram', 0), 'restore', 0, new Date('2026-12-25T08:00:00.000Z'), { open: false });
    const proCtx = proMock.snapshotContext();
    await proMock.close();
    expect(storeCopy(proClosed, { open: false }).ok).toBe(true);

    // Quota allows at most 2 copies -> storing own copy + keeping c1 MUST drop proClosed, NEVER c1!
    expect((await ops.read()).code).toBe('done');
    const plBack = ops.plan(c1.source, fullRestoreSelection());
    expect(plBack.ok).toBe(true);
    if (!plBack.ok) return;

    const origSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === KEPT_COPY_KEY && (JSON.parse(v) as { copies: unknown[] }).copies.length > 2) {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      }
      return origSet.call(this, k, v);
    });
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'unplug', lands: false } });
    const cut = await ops.run(c1.source, fullRestoreSelection(), plBack.plan, 'restore', { homeMode: c1.homeMode, keptId: c1.id });
    vi.restoreAllMocks();
    expect(cut.code).toBe('lost');
    if (cut.code === 'lost') expect(cut.keptRow).toBe(true);

    const copiesAfter = ops.keptCopies(ctx);
    expect(copiesAfter).toHaveLength(2);
    expect(copiesAfter[0].open).toBe(true); // own copy of state before write
    expect(copiesAfter[1].id).toBe(c1.id);
    expect(copiesAfter[1].open).toBe(false); // restored closed copy survived quota retry!
    expect(ops.keptCopies(proCtx)).toEqual([]);
    await device.disconnect({ flush: false });
  });

  it('K2: read() closes matching open copies with 0 extra frames and returns closedKept; run() closes before Step 2; read without macros never closes a copy with macros', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max' });
    const q = keyByName('Q');
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;
    const ctx = r0.ctx;
    expect(r0.closedKept).toEqual([]);

    // 1. Restore cut in first section BEFORE commit (lands: true on setKeycode #1 -> wroteData=true so copy stays open,
    //    then replug reloads flash -> keyboard is back to original!)
    const src = toSource(r0.board);
    for (const p of src.profiles) p.keymap![0][q.id] = 0x0004;
    const pl = ops.plan(src, fullRestoreSelection());
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 1 }, action: { type: 'unplug', lands: true } });
    const out1 = await ops.run(src, fullRestoreSelection(), pl.plan, 'restore');
    expect(out1.code).toBe('lost');
    await device.disconnect({ flush: false });
    mock.simulateReplug();
    await device.adoptFromFirmware(mock, true, 'max');

    const openBefore = ops.keptCopies(ctx);
    expect(openBefore).toHaveLength(1);
    expect(openBefore[0].open).toBe(true);
    const openId = openBefore[0].id;

    // 2. First test read WITHOUT macros (getMacroMeta throws while connected -> board.macros === null):
    //    open copy has macros -> MUST NOT close it!
    const metaSpy = vi.spyOn(mock, 'getMacroMeta').mockRejectedValue(new Error('macro read unsupported'));
    const rNoMacros = await ops.read();
    metaSpy.mockRestore();
    expect(rNoMacros.code).toBe('done');
    if (rNoMacros.code !== 'done') return;
    expect(rNoMacros.board.macros).toBeNull();
    expect(rNoMacros.closedKept).toEqual([]);
    expect(ops.keptCopies(ctx).find((c) => c.id === openId)?.open).toBe(true);

    // 3. Normal read() WITH macros closes the matching open copy with 0 extra frames and returns closedKept = [openId]!
    mock.resetCounters();
    const rNormal = await ops.read();
    expect(rNormal.code).toBe('done');
    if (rNormal.code !== 'done') return;
    expect(rNormal.closedKept).toEqual([openId]);
    expect(ops.keptCopies(ctx).find((c) => c.id === openId)?.open).toBe(false);
    const normalReadFrames = mock.outLog.length;

    // Compare frame count against a clean read with no open copies -> 0 extra frames!
    mock.resetCounters();
    const rClean = await ops.read();
    expect(rClean.code).toBe('done');
    if (rClean.code === 'done') expect(rClean.closedKept).toEqual([]);
    expect(normalReadFrames).toBe(mock.outLog.length);

    // 4. Inside run(): an open copy that already matches the confirmed keyboard state is closed before Step 2!
    localStorage.clear();
    const matchingOpen = buildKeptCopy(rNormal.board, 'restore', rNormal.board.settings.systemMode, new Date('2026-12-25T09:00:00.000Z'), { open: true });
    expect(storeCopy(matchingOpen).ok).toBe(true);
    expect(ops.keptCopies(ctx)[0].open).toBe(true);
    // Run a restore of matchingOpen itself without calling ops.read() first -> K2 closes it before Step 2 and returns wrote: false!
    const plSame = ops.plan(ops.keptCopies(ctx)[0].source, fullRestoreSelection());
    expect(plSame.ok).toBe(true);
    if (!plSame.ok) return;
    const outSame = await ops.run(ops.keptCopies(ctx)[0].source, fullRestoreSelection(), plSame.plan, 'restore', { keptId: matchingOpen.id });
    expect(outSame.code).toBe('done');
    if (outSame.code === 'done') expect(outSame.wrote).toBe(false);
    expect(ops.keptCopies(ctx).find((c) => c.id === matchingOpen.id)?.open).toBe(false);
  });

  it('K1: a closed copy that is being restored stays while it holds something the keyboard does not; an equal open copy never pushes it out', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max' });
    const q = keyByName('Q');
    const r0 = await ops.read();
    if (r0.code !== 'done') throw new Error('read');
    const ctx = r0.ctx;
    const src = toSource(r0.board);
    for (const p of src.profiles) p.keymap![0][q.id] = 0x0005;
    const pl0 = ops.plan(src, fullRestoreSelection());
    if (!pl0.ok) throw new Error('plan');
    expect((await ops.run(src, fullRestoreSelection(), pl0.plan, 'restore')).code).toBe('done');
    const orig = ops.keptCopies(ctx)[0];
    expect(orig.open).toBe(false);
    const has = () => ops.keptCopies(ctx).some((c) => c.id === orig.id);
    const restore = async (targets: number[]) => {
      const sel = { ...fullRestoreSelection(), targets: targets.map((i) => ({ from: i, to: i, name: true })) };
      const pl = ops.plan(orig.source, sel);
      if (!pl.ok) throw new Error('plan');
      return ops.run(orig.source, sel, pl.plan, 'restore', { homeMode: orig.homeMode, keptId: orig.id });
    };

    // Stopped in the second profile, that part put back: the source is still wanted.
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'refuse' } });
    const stopped = await restore([0, 1, 2, 3]);
    expect(stopped.code).toBe('stopped');
    expect(has()).toBe(true);

    // Only one more profile put back: the source still holds the other two.
    expect((await ops.read()).code).toBe('done');
    expect((await restore([1])).code).toBe('done');
    expect(has()).toBe(true);

    // An open copy equal to the keyboard, newer than the source: read() closes it and the source stays.
    const now = await ops.read();
    if (now.code !== 'done') throw new Error('read');
    const equal = buildKeptCopy(now.board, 'restore', now.board.settings.systemMode as 0 | 1, new Date(Date.now() + 1000));
    expect(storeCopy({ ...equal, open: true }, { open: true, keepId: orig.id }).ok).toBe(true);
    const again = await ops.read();
    expect(again.code === 'done' && again.closedKept).toEqual([equal.id]);
    expect(ops.keptCopies(ctx).map((c) => [c.id, c.open])).toEqual([[orig.id, false]]);

    // All of it back: the source equals the keyboard and goes, the state before stays.
    expect((await restore([0, 1, 2, 3])).code).toBe('done');
    expect(mock.snapshotBoard('ram', 0).profiles.map((p) => p.keymap[0][q.id])).toEqual(r0.board.profiles.map((p) => p.keymap[0][q.id]));
    expect(has()).toBe(false);
    expect(ops.keptCopies(ctx)).toHaveLength(1);
    await device.disconnect({ flush: false });
  });

  it('K3: cut recovery leaves original as the first open row and pressing it restores original cleanly', async () => {
    const { mock, device, ops } = await connectMock({ seed: 'max' });
    const q = keyByName('Q');
    const qVec = () => mock.snapshotBoard('ram', 0).profiles.map((p) => p.keymap[0][q.id]);

    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;
    const ctx = r0.ctx;
    const origQ = qVec();

    const src = toSource(r0.board);
    for (const p of src.profiles) p.keymap![0][q.id] = 0x0004;
    const pl1 = ops.plan(src, fullRestoreSelection());
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;

    // 1. Restore cut at 3rd setKeycode
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'unplug', lands: false } });
    expect((await ops.run(src, fullRestoreSelection(), pl1.plan, 'restore')).code).toBe('lost');
    await device.disconnect({ flush: false });
    mock.simulateReplug();
    await device.adoptFromFirmware(mock, true, 'max');
    const origCopy = ops.keptCopies(ctx)[0];
    expect(origCopy.open).toBe(true);

    // 2. Recovery of origCopy cut at 2nd setKeycode (with keptId)
    expect((await ops.read()).code).toBe('done');
    const pl2 = ops.plan(origCopy.source, fullRestoreSelection());
    expect(pl2.ok).toBe(true);
    if (!pl2.ok) return;
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'unplug', lands: false } });
    expect((await ops.run(origCopy.source, fullRestoreSelection(), pl2.plan, 'restore', { homeMode: origCopy.homeMode, keptId: origCopy.id })).code).toBe('lost');
    await device.disconnect({ flush: false });
    mock.simulateReplug();
    await device.adoptFromFirmware(mock, true, 'max');

    // 3. First row MUST STILL be origCopy (the ONLY open row); pressing it restores original!
    const rowsAfterCut = ops.keptCopies(ctx);
    expect(rowsAfterCut[0].id).toBe(origCopy.id);
    expect(rowsAfterCut[0].open).toBe(true);
    expect(rowsAfterCut.filter((c) => c.open)).toHaveLength(1);

    expect((await ops.read()).code).toBe('done');
    const pl3 = ops.plan(rowsAfterCut[0].source, fullRestoreSelection());
    expect(pl3.ok).toBe(true);
    if (!pl3.ok) return;
    expect((await ops.run(rowsAfterCut[0].source, fullRestoreSelection(), pl3.plan, 'restore', { homeMode: rowsAfterCut[0].homeMode, keptId: rowsAfterCut[0].id })).code).toBe('done');
    expect(qVec()).toEqual(origQ);
    mock.simulateReplug();
    expect(qVec()).toEqual(origQ);
    expect(ops.keptCopies(ctx).every((c) => !c.open)).toBe(true);
  });

  it('K4: storage full -> download -> lost or stopped(back=false) reports keptRow=false; restoring an open copy while storage full still reports keptRow=true', async () => {
    const q = keyByName('Q');
    const w = keyByName('W');

    // 1. Normal restore, storage full -> download -> lost mid-write => keptRow: false
    {
      const { mock, ops } = await connectMock({ seed: 'max' });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const src = toSource(r.board);
      for (const p of src.profiles) p.keymap![0][q.id] = 0x0004;
      const pl = ops.plan(src, fullRestoreSelection());
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
      expect((await ops.run(src, fullRestoreSelection(), pl.plan, 'restore')).code).toBe('needDownload');
      expect(ops.download()).not.toBeNull();

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'unplug', lands: false } });
      const outLost = await ops.run(src, fullRestoreSelection(), pl.plan, 'restore');
      expect(outLost.code).toBe('lost');
      if (outLost.code === 'lost') {
        expect(outLost.keptRow).toBe(false);
        expect(outLost.outcome?.wroteData).toBe(true);
      }
      vi.restoreAllMocks();
    }

    // 2. Normal restore, storage full -> download -> stopped with back=false => keptRow: false
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ seed: 'max' });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const src = toSource(r.board);
      src.profiles[0].keymap![0][q.id] = 0x0008;
      src.profiles[0].keymap![0][w.id] = 0x0009;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
      expect((await ops.run(src, sel, pl.plan, 'restore')).code).toBe('needDownload');
      expect(ops.download()).not.toBeNull();

      // Refuse 2nd setKeycode (write fails) AND refuse put-back setKeycode (back=false!)
      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'refuse' }, times: 10 });
      const outStop = await ops.run(src, sel, pl.plan, 'restore');
      expect(outStop.code).toBe('stopped');
      if (outStop.code === 'stopped') {
        expect(outStop.outcome.back).toBe(false);
        expect(outStop.keptRow).toBe(false);
      }
      vi.restoreAllMocks();
    }

    // 3. Recovering an OPEN copy (keptId) when storage is full -> needDownload -> download -> cut => keptRow: true (open copy still exists!)
    {
      makePinia();
      localStorage.clear();
      const { mock, device, ops } = await connectMock({ seed: 'max' });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const ctx = r.ctx;
      const src = toSource(r.board);
      for (const p of src.profiles) p.keymap![0][q.id] = 0x0004;
      const pl = ops.plan(src, fullRestoreSelection());
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 3 }, action: { type: 'unplug', lands: false } });
      expect((await ops.run(src, fullRestoreSelection(), pl.plan, 'restore')).code).toBe('lost');
      await device.disconnect({ flush: false });
      mock.simulateReplug();
      await device.adoptFromFirmware(mock, true, 'max');
      const openOrig = ops.keptCopies(ctx)[0];
      expect(openOrig.open).toBe(true);

      expect((await ops.read()).code).toBe('done');
      const plRec = ops.plan(openOrig.source, fullRestoreSelection());
      expect(plRec.ok).toBe(true);
      if (!plRec.ok) return;

      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
      expect((await ops.run(openOrig.source, fullRestoreSelection(), plRec.plan, 'restore', { homeMode: openOrig.homeMode, keptId: openOrig.id })).code).toBe('needDownload');
      expect(ops.download()).not.toBeNull();

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 1 }, action: { type: 'unplug', lands: true } });
      const outRecLost = await ops.run(openOrig.source, fullRestoreSelection(), plRec.plan, 'restore', { homeMode: openOrig.homeMode, keptId: openOrig.id });
      expect(outRecLost.code).toBe('lost');
      if (outRecLost.code === 'lost') {
        expect(outRecLost.keptRow).toBe(true);
      }
      vi.restoreAllMocks();
    }
  });

  it('U6: modeTouched is set on lost after Step-3 or Step-6 mode request, and omitted when lost before any write without mode switch', async () => {
    const q = keyByName('Q');

    // 1. Lost during Step 3 switchModeConfirmed (no outcome) -> modeTouched: true, keptRow: true
    {
      const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const macSrc = toSource(r.board);
      macSrc.settings!.systemMode = 1;
      macSrc.profiles[0].keymap![0][q.id] = 0x0010;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macSrc, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 1 }, action: { type: 'unplug', lands: true } });
      const out = await ops.run(macSrc, sel, pl.plan, 'restore');
      expect(out.code).toBe('lost');
      if (out.code === 'lost') {
        expect(out.outcome).toBeUndefined();
        expect(out.modeTouched).toBe(true);
        expect(out.keptRow).toBe(true);
      }
    }

    // 2. Lost during Step 4 BEFORE first data write AFTER Step-3 mode switch -> modeTouched: true, keptRow: true, copy NOT undone!
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const ctx = r.ctx;
      const macSrc = toSource(r.board);
      macSrc.settings!.systemMode = 1;
      macSrc.profiles[0].keymap![0][q.id] = 0x0010;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macSrc, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      let writeFrames = 0;
      mock.addFault({
        when: { kind: 'match', predicate: () => ops.phase === 'writing' && ++writeFrames === 1 },
        action: { type: 'unplug', lands: false },
      });
      const out = await ops.run(macSrc, sel, pl.plan, 'restore');
      expect(out.code).toBe('lost');
      if (out.code === 'lost') {
        expect(out.outcome?.wroteData).toBe(false);
        expect(out.modeTouched).toBe(true);
        expect(out.keptRow).toBe(true);
      }
      expect(ops.keptCopies(ctx)).toHaveLength(1);
    }

    // 3. Lost during Step 4 BEFORE first data write WITHOUT mode switch -> modeTouched undefined, keptRow: false, copy undone!
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const src = toSource(r.board);
      src.profiles[0].keymap![0][q.id] = 0x0010;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      let writeFrames = 0;
      mock.addFault({
        when: { kind: 'match', predicate: () => ops.phase === 'writing' && ++writeFrames === 1 },
        action: { type: 'unplug', lands: false },
      });
      const out = await ops.run(src, sel, pl.plan, 'restore');
      expect(out.code).toBe('lost');
      if (out.code === 'lost') {
        expect(out.outcome?.wroteData).toBe(false);
        expect(out.modeTouched).toBeUndefined();
        expect(out.keptRow).toBe(false);
      }
      expect(localStorage.getItem(KEPT_COPY_KEY)).toBeNull();
    }

    // 4. Lost during Step 6 switchModeConfirmed(wantHomeMode) on Step-6-only run -> modeTouched: true, keptRow: true!
    {
      makePinia();
      localStorage.clear();
      const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 1 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const src = toSource(r.board);
      const sel = fullRestoreSelection();
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      mock.resetCounters();
      mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 1 }, action: { type: 'unplug', lands: true } });
      const out = await ops.run(src, sel, pl.plan, 'restore', { homeMode: 0 });
      expect(out.code).toBe('lost');
      if (out.code === 'lost') {
        expect(out.outcome?.wroteData).toBe(false);
        expect(out.modeTouched).toBe(true);
        expect(out.keptRow).toBe(true);
      }
    }
  });

  it('U5: step resets to 0 with accurate total for S4 second read and Step-3 readKeymaps so progress never stays stuck at 100%', async () => {
    const { watch } = await import('vue');
    const q = keyByName('Q');
    const w = keyByName('W');

    // 1. S4 second read: read 1 reaches 18/18, read 2 resets to 0/18 -> 1..18/18, writing resets to 0/N -> 1..N/N
    {
      const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;
      const seen = { fingerprint: boardFingerprint(r.board), mode: r.board.settings.systemMode };

      const src = toSource(r.board);
      src.profiles[0].keymap![0][q.id] = 0x0008;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(src, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      // Mutate W stably so S4 triggers a second readBoard!
      mock.injectKeycode(0, 0, w, 0x0013);
      mock.syncFlash();

      const samples: { phase: string; step: number; total: number }[] = [];
      const stop = watch(
        () => [ops.phase, ops.step, ops.total] as const,
        ([p, s, t]) => {
          if (p !== 'idle') samples.push({ phase: p, step: s, total: t });
        },
        { flush: 'sync' },
      );

      const out = await ops.run(src, sel, pl.plan, 'restore', { seen });
      stop();
      expect(out.code).toBe('done');

      // Never step > total!
      expect(samples.every((x) => x.step <= x.total)).toBe(true);
      // Must see two reading resets to step=0 with total=18, each advancing up to 18!
      const readingZeroes = samples.filter((x) => x.phase === 'reading' && x.step === 0 && x.total === 18);
      const readingFulls = samples.filter((x) => x.phase === 'reading' && x.step === 18 && x.total === 18);
      expect(readingZeroes.length).toBe(2);
      expect(readingFulls.length).toBe(2);
      expect(samples.some((x) => x.phase === 'writing' && x.step === 0 && x.total === 1)).toBe(true);
      expect(samples.some((x) => x.phase === 'writing' && x.step === 1 && x.total === 1)).toBe(true);
    }

    // 2. Step-3 mode switch: read 1 is 0..18/18, readKeymaps resets to 0/4 -> 1..4/4, writing resets to 0/1 -> 1/1
    {
      makePinia();
      localStorage.clear();
      const { ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
      const r = await ops.read();
      expect(r.code).toBe('done');
      if (r.code !== 'done') return;

      const macSrc = toSource(r.board);
      macSrc.settings!.systemMode = 1;
      macSrc.profiles[0].keymap![0][q.id] = 0x0010;
      const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
      const pl = ops.plan(macSrc, sel);
      expect(pl.ok).toBe(true);
      if (!pl.ok) return;

      const samples: { phase: string; step: number; total: number }[] = [];
      const stop = watch(
        () => [ops.phase, ops.step, ops.total] as const,
        ([p, s, t]) => {
          if (p !== 'idle') samples.push({ phase: p, step: s, total: t });
        },
        { flush: 'sync' },
      );

      const out = await ops.run(macSrc, sel, pl.plan, 'restore');
      stop();
      expect(out.code).toBe('done');

      expect(samples.every((x) => x.step <= x.total)).toBe(true);
      expect(samples.some((x) => x.phase === 'reading' && x.step === 0 && x.total === 18)).toBe(true);
      expect(samples.some((x) => x.phase === 'reading' && x.step === 18 && x.total === 18)).toBe(true);
      expect(samples.some((x) => x.phase === 'reading' && x.step === 0 && x.total === PROFILE_SLOTS)).toBe(true);
      expect(samples.some((x) => x.phase === 'reading' && x.step === PROFILE_SLOTS && x.total === PROFILE_SLOTS)).toBe(true);
      expect(samples.some((x) => x.phase === 'writing' && x.step === 0 && x.total === 1)).toBe(true);
      expect(samples.some((x) => x.phase === 'writing' && x.step === 1 && x.total === 1)).toBe(true);
    }
  });
});

describe('Review STEP3 §5 faults & lead edit: S16-S19, S21, S10, S12-S13, S3, closeRunCopy(keepId), copyMatches(homeMode)', () => {
  it('S16: open copy holding the other mode keymap is NOT closed by a read in this mode even when all fields match', async () => {
    // 1-bank keyboard (or equal banks): bank 0 and bank 1 have identical keymaps, homeMode=0, copy's payload.settings.systemMode=1.
    const { ops } = await connectMock({ seed: 'max', keymapBanks: false, mode: 0 });
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    const otherModeBoard = structuredClone(r0.board);
    otherModeBoard.settings.systemMode = 1;
    // homeMode === 0 matches current mode 0, all profiles/macros/settings match, ONLY keymap's systemMode is 1 !== 0!
    const otherModeCopy = buildKeptCopy(otherModeBoard, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'), { open: true });
    expect(storeCopy(otherModeCopy).ok).toBe(true);

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    expect(r1.closedKept).toEqual([]);
    expect(ops.keptCopies(r1.ctx).find((c) => c.id === otherModeCopy.id)?.open).toBe(true);
  });

  it('S17: open copy stays open when only a macro differs', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', mode: 0 });
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    const openCopy = buildKeptCopy(r0.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'), { open: true });
    expect(storeCopy(openCopy).ok).toBe(true);

    await mock.setMacroMeta({ id: 0, valid: true, actionCount: 2, repeatCount: 5, mode: 0 });
    await mock.writeMacroActions(0, [
      { down: true, delay: 10, keycode: 0x04 },
      { down: false, delay: 10, keycode: 0x04 },
    ]);
    mock.syncFlash();

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    expect(r1.closedKept).toEqual([]);
    expect(ops.keptCopies(r1.ctx).find((c) => c.id === openCopy.id)?.open).toBe(true);
  });

  it('S18: open copy stays open when only a device setting differs', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', mode: 0 });
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    const openCopy = buildKeptCopy(r0.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'), { open: true });
    expect(storeCopy(openCopy).ok).toBe(true);

    await mock.setRgbSleep(r0.board.settings.rgbSleep === 30 ? 45 : 30);
    mock.syncFlash();

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    expect(r1.closedKept).toEqual([]);
    expect(ops.keptCopies(r1.ctx).find((c) => c.id === openCopy.id)?.open).toBe(true);
  });

  it('S19: open copy stays open when only a profile name differs', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', mode: 0 });
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    const openCopy = buildKeptCopy(r0.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'), { open: true });
    expect(storeCopy(openCopy).ok).toBe(true);

    await mock.setProfileName(0, 'OnlyNameDiff');
    mock.syncFlash();

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    expect(r1.closedKept).toEqual([]);
    expect(ops.keptCopies(r1.ctx).find((c) => c.id === openCopy.id)?.open).toBe(true);
  });

  it('S21: run() with nothing to write closes a matching open copy even without a prior ops.read()', async () => {
    const { ops } = await connectMock({ seed: 'max', mode: 0 });
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    const matchingOpen = buildKeptCopy(r0.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'), { open: true });
    expect(storeCopy(matchingOpen).ok).toBe(true);

    const src = toSource(r0.board);
    const sel = fullRestoreSelection();
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('done');
    if (out.code === 'done') expect(out.wrote).toBe(false);
    expect(ops.keptCopies(r0.ctx).find((c) => c.id === matchingOpen.id)?.open).toBe(false);
  });

  it('S10: Step-3 mode switch succeeds, readKeymaps fails, and switching back to old mode fails -> run kept copy stays open', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    const macFile = toSource(r0.board);
    macFile.settings!.systemMode = 1;
    macFile.profiles[0].keymap![0][q.id] = 0x0010;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(macFile, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    // 1. After Step 3 switches to mode 1 (setSystemMode #1 succeeds), drop the first getKeymapRow inside readKeymaps (which is in mode 1) -> readError.
    let switched = false;
    mock.addFault({
      when: {
        kind: 'match',
        predicate: (_req, ctx) => {
          if (ctx.name === 'setSystemMode' && !switched) { switched = true; return false; }
          return switched && ctx.name === 'getKeymapRow';
        },
      },
      action: { type: 'dropReply', lands: false },
      times: 1,
    });
    // 2. Drop both tries of revertToOldMode (setSystemMode #2 and #3) so hardware STAYS in mode 1!
    mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 2 }, action: { type: 'dropReply', lands: false }, times: 2 });

    const out = await ops.run(macFile, sel, pl.plan, 'restore');
    expect(out.code).toBe('notStarted');
    if (out.code === 'notStarted') expect(out.reason).toBe('readError');
    expect(mock.hardwareMode).toBe(1);

    // Because mode stayed at 1 (revert failed), the run's copy MUST NOT be undone — it must stay open with homeMode 0!
    const copies = ops.keptCopies(r0.ctx);
    expect(copies).toHaveLength(1);
    expect(copies[0].open).toBe(true);
    expect(copies[0].homeMode).toBe(0);
  });

  it('S12: stopped with back=true and otherBank=true leaves the run copy open', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');
    mock.injectKeycode(0, 0, q, 0x0004, 0);
    mock.injectKeycode(0, 0, w, 0x0005, 0);
    mock.injectKeycode(0, 0, q, 0x0006, 1);
    mock.injectKeycode(0, 0, w, 0x0007, 1);
    mock.syncFlash();

    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    // Same-mode restore (no Step-3 mode switch -> otherKeymaps is unknown!).
    const src = toSource(r0.board);
    src.profiles[0].keymap![0][q.id] = 0x0010;
    src.profiles[0].keymap![0][w.id] = 0x0011;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    // Flip to mode 1 right before 2nd setKeycode so it lands in the unknown bank 1 -> back=true, otherBank=true!
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'switchMode', to: 1, timing: 'before' } });

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('stopped');
    if (out.code !== 'stopped') return;
    expect(out.outcome.back).toBe(true);
    expect(out.outcome.otherBank).toBe(true);

    const copies = ops.keptCopies(r0.ctx);
    expect(copies).toHaveLength(1);
    expect(copies[0].open).toBe(true);
  });

  it('S13: stopped with back=true and otherBank=false after Step-3 mode switch when reverting to old mode fails -> run copy stays open', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');

    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    const macFile = toSource(r0.board);
    macFile.settings!.systemMode = 1;
    macFile.profiles[0].keymap![0][q.id] = 0x0010;
    macFile.profiles[0].keymap![0][w.id] = 0x0011;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(macFile, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    // Refuse 2nd setKeycode -> put-back succeeds (back=true, otherBank=false, done=[]), then Step 5 tries to revert mode 1 -> 0.
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'refuse' } });
    // Drop both tries of Step 5's mode revert (setSystemMode #2 and #3) so revertFailed=true!
    mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 2 }, action: { type: 'dropReply', lands: false }, times: 2 });

    const out = await ops.run(macFile, sel, pl.plan, 'restore');
    expect(out.code).toBe('stopped');
    if (out.code !== 'stopped') return;
    expect(out.outcome.back).toBe(true);
    expect(out.outcome.otherBank).toBe(false);
    expect(out.modeReverted).toBe(false);
    expect(mock.hardwareMode).toBe(1);

    const copies = ops.keptCopies(r0.ctx);
    expect(copies).toHaveLength(1);
    expect(copies[0].open).toBe(true);
    expect(copies[0].homeMode).toBe(0);
  });

  it('S3: S4 double-read where read1 and read2 have equal fingerprints and differ ONLY in systemMode returns moved(mode) with 0 writes', async () => {
    // 1-bank keyboard so mode 0 and mode 1 have identical keymaps -> fp2 === fp1 while modeDiff === true!
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: false, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');

    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;
    const seen = { fingerprint: boardFingerprint(r0.board), mode: 0 };

    const src = toSource(r0.board);
    src.profiles[0].keymap![0][q.id] = 0x0015;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Change W so read1 differs from seen (triggers S4 second read), and flip ONLY hardware mode 0 -> 1 before read2 starts!
    mock.injectKeycode(0, 0, w, 0x0019);
    mock.syncFlash();
    mock.resetCounters();
    let devInfoCalls = 0;
    const origGetDeviceInfo = mock.getDeviceInfo.bind(mock);
    vi.spyOn(mock, 'getDeviceInfo').mockImplementation(async () => {
      devInfoCalls++;
      return origGetDeviceInfo();
    });
    // Flip mode 0 -> 1 right before the 2nd readBoard's initial getSystemMode (every readBoard calls getSystemMode 6 times: 1 start + 4 profiles + 1 end -> 7th is start of read2!)
    mock.addFault({ when: { kind: 'named', name: 'getSystemMode', nth: 7 }, action: { type: 'switchMode', to: 1, timing: 'before' } });

    const out = await ops.run(src, sel, pl.plan, 'restore', { seen });
    expect(devInfoCalls).toBe(2);
    expect(out.code).toBe('moved');
    if (out.code !== 'moved') return;
    expect(out.which).toBe('mode');
    expect(out.mode).toBe(1);
    expect(mock.outLog.filter((f) => isDataWriteFrame(f) || frameNameOf(f).startsWith('commit:'))).toEqual([]);
    expect(mock.snapshotBoard('ram', 0).profiles[0].keymap[0][q.id]).toBe(r0.board.profiles[0].keymap[0][q.id]);
  });

  it('lead edit: closeRunCopy passes keepId so a partial restore from a closed kept copy keeps that closed copy alive beside the new closed copy', async () => {
    const { ops } = await connectMock({ seed: 'max', mode: 0 });
    const q = keyByName('Q');
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    // 1. Overwrite BOTH profile 0 and profile 1 -> creates a closed kept copy C1 holding original P0 & P1!
    const src1 = toSource(r0.board);
    src1.profiles[0].keymap![0][q.id] = 0x0008;
    src1.profiles[1].keymap![0][q.id] = 0x0009;
    const sel01: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }, { from: 1, to: 1, name: false }], macros: false, settings: false };
    const pl1 = ops.plan(src1, sel01);
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;
    expect((await ops.run(src1, sel01, pl1.plan, 'restore')).code).toBe('done');
    const c1 = ops.keptCopies(r0.ctx)[0];
    expect(c1.open).toBe(false);

    // 2. Partially restore ONLY profile 0 from C1 (with keptId = c1.id); profile 1 still differs from C1!
    expect((await ops.read()).code).toBe('done');
    const sel0Only: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const plPart = ops.plan(c1.source, sel0Only);
    expect(plPart.ok).toBe(true);
    if (!plPart.ok) return;
    const outPart = await ops.run(c1.source, sel0Only, plPart.plan, 'restore', { homeMode: c1.homeMode, keptId: c1.id });
    expect(outPart.code).toBe('done');

    // C1 MUST still be in storage (not dropped by D3 in closeRunCopy!) because profile 1 still differs from C1!
    const after = ops.keptCopies(r0.ctx);
    expect(after.some((c) => c.id === c1.id && !c.open)).toBe(true);
    expect(after).toHaveLength(2);
  });

  it('lead edit: copyMatches checks homeMode — an open copy matching mode-1 keymaps with homeMode=0 stays open on read() in mode 1, and a closed copy with homeMode=0 stays via keepId when Step 6 fails', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 1 });
    const q = keyByName('Q');
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    // 1. Open copy whose payload.settings.systemMode === 1 (matches current mode 1 & all data) but homeMode === 0!
    const openHome0 = buildKeptCopy(r0.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'), { open: true });
    expect(storeCopy(openHome0).ok).toBe(true);

    const r1 = await ops.read();
    expect(r1.code).toBe('done');
    if (r1.code !== 'done') return;
    expect(r1.closedKept).toEqual([]);
    expect(ops.keptCopies(r1.ctx).find((c) => c.id === openHome0.id)?.open).toBe(true);

    // 2. Closed copy whose payload.settings.systemMode === 1 and homeMode === 0: restore it in mode 1 while Step 6 fails ->
    //    closeRunCopy calls copyMatches(from, now, ctx, 1) which MUST return false (homeMode 0 !== 1) so the closed copy stays via keepId!
    localStorage.clear();
    const closedHome0Board = structuredClone(r0.board);
    closedHome0Board.profiles[0].keymap[0][q.id] = 0x001a;
    const closedHome0 = buildKeptCopy(closedHome0Board, 'restore', 0, new Date('2026-12-25T10:01:00.000Z'), { open: false });
    expect(storeCopy(closedHome0, { open: false }).ok).toBe(true);
    const saved = ops.keptCopies(r1.ctx)[0];

    const sel = fullRestoreSelection();
    const pl = ops.plan(saved.source, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    // Drop both tries of Step 6 setSystemMode(0) so hardware stays in mode 1!
    mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 1 }, action: { type: 'dropReply', lands: false }, times: 2 });
    const out = await ops.run(saved.source, sel, pl.plan, 'restore', { homeMode: 0, keptId: saved.id });
    expect(out.code).toBe('done');
    if (out.code === 'done') expect(out.homeModeRestored).toBe(false);
    expect(mock.hardwareMode).toBe(1);
    expect(ops.keptCopies(r1.ctx).some((c) => c.id === saved.id && !c.open)).toBe(true);
  });
});

describe('Review STEP3-5ebb265: K6 quota-at-close & Y14, Y15, Y16, Y20', () => {
  it('K6: storage quota equal to the first stored open copy closes cleanly on done with 0 refused writes', async () => {
    const { ops } = await connectMock({ seed: 'max', mode: 0 });
    const q = keyByName('Q');
    const rd = await ops.read();
    expect(rd.code).toBe('done');
    if (rd.code !== 'done') return;

    const src = toSource(rd.board);
    src.profiles[0].keymap![0][q.id] = 0x0004;
    const sel = fullRestoreSelection();
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Cap localStorage for KEPT_COPY_KEY to the exact length of the first stored (open) value!
    let quota = Infinity;
    let writes = 0;
    let refused = 0;
    const origSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === KEPT_COPY_KEY) {
        writes++;
        if (quota === Infinity) quota = v.length;
        if (v.length > quota) {
          refused++;
          throw new DOMException('full', 'QuotaExceededError');
        }
      }
      return origSet.call(this, k, v);
    });

    const out = await ops.run(src, sel, pl.plan, 'restore');
    expect(out.code).toBe('done');
    expect(writes).toBe(2); // 1 open store + 1 close
    expect(refused).toBe(0);
    const rows = ops.keptCopies(rd.ctx);
    expect(rows).toHaveLength(1);
    expect(rows[0].open).toBe(false);

    // One more read sees the row already closed (0 closedKept, stays closed).
    const r2 = await ops.read();
    expect(r2.code).toBe('done');
    if (r2.code === 'done') expect(r2.closedKept).toEqual([]);
    expect(ops.keptCopies(rd.ctx).map((c) => c.open)).toEqual([false]);
  });

  it('Y14: Step-3 second copy fails to store after Step-2 succeeded (user downloaded bank 2) -> lost reports keptRow: false', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');
    // Make bank 1 distinct and larger in JSON than bank 0 (2-digit decimal keycodes 30 vs 1-digit 4, all plain HID keys)
    for (const name of ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P', 'A', 'S']) {
      const k = keyByName(name);
      mock.injectKeycode(0, 0, k, 0x0004, 0);
      mock.injectKeycode(0, 0, k, 0x001e, 1);
    }
    mock.syncFlash();

    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    const macFile = toSource(mock.snapshotBoard('ram', 1));
    macFile.settings!.systemMode = 1;
    macFile.profiles[0].keymap![0][q.id] = 0x0010;
    macFile.profiles[0].keymap![0][w.id] = 0x0011;
    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(macFile, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    // Storage accepts Step 2's bank-0 copy (systemMode: 0) and refuses Step 3's bank-1 copy (systemMode: 1) with QuotaExceededError.
    const origSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === KEPT_COPY_KEY) {
        const parsed = JSON.parse(v) as { copies: { payload: { settings: { systemMode: number } } }[] };
        if (parsed.copies.some((c) => c.payload.settings.systemMode === 1)) {
          throw new DOMException('full', 'QuotaExceededError');
        }
      }
      return origSet.call(this, k, v);
    });

    // 1. First attempt: Step 2 stores copy1, Step 3 replaceCopy fails -> needDownload for bank 1!
    const need = await ops.run(macFile, sel, pl.plan, 'restore');
    expect(need.code).toBe('needDownload');
    if (need.code !== 'needDownload') return;
    expect(ops.download()).not.toBeNull();

    // 2. Second attempt: Step 2 stores copy1 again, Step 3 replaceCopy still fails (downloaded bank 1 lets run continue),
    //    Step 4 loses connection mid-write -> keptRow MUST be false because bank 1 was NOT stored in a row!
    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'unplug', lands: false } });
    const out = await ops.run(macFile, sel, pl.plan, 'restore', { seen: need.seen });
    expect(out.code).toBe('lost');
    if (out.code === 'lost') {
      expect(out.outcome?.wroteData).toBe(true);
      expect(out.keptRow).toBe(false);
    }
  });

  it('Y15: undo during a restore of a closed kept copy puts back the other displaced closed copy of the same keyboard', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', mode: 0 });
    const q = keyByName('Q');
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    // 1. Overwrite P0 and P1 -> creates closed copy `source`.
    const src1 = toSource(r0.board);
    src1.profiles[0].keymap![0][q.id] = 0x0008;
    src1.profiles[1].keymap![0][q.id] = 0x0009;
    const sel01: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }, { from: 1, to: 1, name: false }], macros: false, settings: false };
    const pl1 = ops.plan(src1, sel01);
    expect(pl1.ok).toBe(true);
    if (!pl1.ok) return;
    expect((await ops.run(src1, sel01, pl1.plan, 'restore')).code).toBe('done');
    const sourceCopy = ops.keptCopies(r0.ctx)[0];
    expect(sourceCopy.open).toBe(false);

    // 2. Partially restore ONLY P0 from `sourceCopy` (with keptId) -> storage now holds TWO closed copies (`newerCopy` and `sourceCopy`)!
    expect((await ops.read()).code).toBe('done');
    const sel0: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const plPart = ops.plan(sourceCopy.source, sel0);
    expect(plPart.ok).toBe(true);
    if (!plPart.ok) return;
    expect((await ops.run(sourceCopy.source, sel0, plPart.plan, 'restore', { homeMode: sourceCopy.homeMode, keptId: sourceCopy.id })).code).toBe('done');
    const twoClosed = ops.keptCopies(r0.ctx);
    expect(twoClosed).toHaveLength(2);
    expect(twoClosed.every((c) => !c.open)).toBe(true);
    const newerCopy = twoClosed.find((c) => c.id !== sourceCopy.id)!;
    expect(newerCopy).toBeDefined();

    // 3. Start restoring P1 from `sourceCopy` (with keptId); stop BEFORE first data write -> undoRunCopy MUST put `newerCopy` back!
    expect((await ops.read()).code).toBe('done');
    const sel1: Selection = { kind: 'restore', targets: [{ from: 1, to: 1, name: false }], macros: false, settings: false };
    const plP1 = ops.plan(sourceCopy.source, sel1);
    expect(plP1.ok).toBe(true);
    if (!plP1.ok) return;

    mock.resetCounters();
    let writeFrames = 0;
    mock.addFault({
      when: { kind: 'match', predicate: () => ops.phase === 'writing' && ++writeFrames === 1 },
      action: { type: 'switchProfile', to: 3, timing: 'before' },
    });
    const out = await ops.run(sourceCopy.source, sel1, plP1.plan, 'restore', { homeMode: sourceCopy.homeMode, keptId: sourceCopy.id });
    expect(out.code).toBe('stopped');
    if (out.code === 'stopped') expect(out.outcome.wroteData).toBe(false);

    // Both closed copies (`newerCopy` AND `sourceCopy`) MUST still be present!
    const afterUndo = ops.keptCopies(r0.ctx);
    expect(afterUndo.map((c) => [c.id, c.open])).toEqual([
      [newerCopy.id, false],
      [sourceCopy.id, false],
    ]);
  });

  it('Y16: lost during Step-6 mode switch of a restore without data writes reports modeTouched: true, keptRow: true, and keeps the copy open', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 1 });
    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    // Source matches current board in mode 1 (0 data writes), ONLY homeMode=0 differs -> Step 6 switches mode!
    const src = toSource(r0.board);
    const sel = fullRestoreSelection();
    const pl = ops.plan(src, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;

    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setSystemMode', nth: 1 }, action: { type: 'unplug', lands: true } });
    const out = await ops.run(src, sel, pl.plan, 'restore', { homeMode: 0 });
    expect(out.code).toBe('lost');
    if (out.code === 'lost') {
      expect(out.outcome?.wroteData).toBe(false);
      expect(out.modeTouched).toBe(true);
      expect(out.keptRow).toBe(true);
    }
    expect(ops.keptCopies(r0.ctx).map((c) => c.open)).toEqual([true]);
  });

  it('Y20: Step-3 mode-switch replaceCopy under tight quota preserves the closed copy being restored (keptId) while dropping another keyboard copy', async () => {
    const { mock, ops } = await connectMock({ seed: 'max', keymapBanks: true, mode: 0 });
    const q = keyByName('Q');
    const w = keyByName('W');

    // Make bank 1 slightly larger in JSON than bank 0 (2-digit decimal keycodes 30 vs 1-digit 4, all plain HID keys)
    // so Step 2 (3 copies) fits quota while Step 3 (3 copies) triggers quota retry!
    for (const name of ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P', 'A', 'S']) {
      const k = keyByName(name);
      mock.injectKeycode(0, 0, k, 0x0004, 0);
      mock.injectKeycode(0, 0, k, 0x001e, 1);
    }
    mock.syncFlash();

    const r0 = await ops.read();
    expect(r0.code).toBe('done');
    if (r0.code !== 'done') return;

    // Seed a closed copy of another keyboard (`pro`) AND a closed copy of `max` holding a macOS (mode 1) state with homeMode=0!
    const proMock = new BoardRunMock({ seed: 'pro' });
    await proMock.getDeviceInfo();
    await proMock.getProtocolVersion();
    const proClosed = buildKeptCopy(proMock.snapshotBoard('ram', 0), 'restore', 0, new Date('2026-12-25T08:00:00.000Z'), { open: false });
    const proCtx = proMock.snapshotContext();
    await proMock.close();
    expect(storeCopy(proClosed, { open: false }).ok).toBe(true);

    const macSavedBoard = mock.snapshotBoard('ram', 1);
    macSavedBoard.settings.systemMode = 1;
    macSavedBoard.profiles[0].keymap[0][q.id] = 0x0010;
    macSavedBoard.profiles[0].keymap[0][w.id] = 0x0011;
    const keptClosedRec = buildKeptCopy(macSavedBoard, 'restore', 0, new Date('2026-12-25T09:00:00.000Z'), { open: false });
    expect(storeCopy(keptClosedRec, { open: false }).ok).toBe(true);
    const keptClosed = ops.keptCopies(r0.ctx)[0];
    expect(keptClosed.id).toBe(keptClosedRec.id);
    expect(keptClosed.open).toBe(false);

    const sel: Selection = { kind: 'restore', targets: [{ from: 0, to: 0, name: false }], macros: false, settings: false };
    const pl = ops.plan(keptClosed.source, sel);
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;
    expect(pl.plan.mode).toEqual({ from: 0, to: 1 });

    // Step 2 (3 copies, bank-0 copy1) succeeds; Step 3 replaceCopy (3 copies with bank-1 copy2) hits QuotaExceededError
    // and retries with 2 copies -> MUST drop only proClosed and preserve keptClosed!
    const origSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === KEPT_COPY_KEY) {
        const parsed = JSON.parse(v) as { copies: { id: string; payload: { settings: { systemMode: number } } }[] };
        if (parsed.copies.length > 2 && parsed.copies.some((c) => c.id !== keptClosed.id && c.payload.settings.systemMode === 1)) {
          throw new DOMException('full', 'QuotaExceededError');
        }
      }
      return origSet.call(this, k, v);
    });

    mock.resetCounters();
    mock.addFault({ when: { kind: 'named', name: 'setKeycode', nth: 2 }, action: { type: 'unplug', lands: false } });
    const out = await ops.run(keptClosed.source, sel, pl.plan, 'restore', { homeMode: keptClosed.homeMode, keptId: keptClosed.id });
    vi.restoreAllMocks();

    expect(out.code).toBe('lost');
    if (out.code === 'lost') expect(out.keptRow).toBe(true);
    // Both own open copy AND the restored closed copy (`keptClosed`) MUST survive; `proClosed` was dropped on quota retry!
    const maxCopies = ops.keptCopies(r0.ctx);
    expect(maxCopies).toHaveLength(2);
    expect(maxCopies[0].open).toBe(true);
    expect(maxCopies[1].id).toBe(keptClosed.id);
    expect(maxCopies[1].open).toBe(false);
    expect(ops.keptCopies(proCtx)).toEqual([]);
  });
});
