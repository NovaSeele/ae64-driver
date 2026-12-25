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
import { KEPT_COPY_KEY, boardFingerprint } from '../src/lib/keptCopy';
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
  pinia?._e?.stop();
  const p = createPinia() as InternalPinia;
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
      // Move profile during readBoard AND make both returnToHome attempts fail so keyboard ends on profile 2!
      mock.addFault({ when: { kind: 'named', name: 'getActiveProfile', nth: 4 }, action: { type: 'switchProfile', to: 2, timing: 'before' } });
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
    const { mock, run } = await otherBankReview();
    localStorage.setItem(KEPT_COPY_KEY, 'earlier copy');
    expect((await run()).code).toBe('review');
    expect(mock.hardwareMode).toBe(0);
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe('earlier copy');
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
