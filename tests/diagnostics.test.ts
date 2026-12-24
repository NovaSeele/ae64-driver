import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import { useDeviceStore } from '../src/stores/device';
import { useKeymapStore } from '../src/stores/keymap';
import { usePerformanceStore } from '../src/stores/performance';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import { useHistoryStore } from '../src/stores/history';
import { RestoreRefusedError, formatBuildTime, useDiagnosticsStore } from '../src/stores/diagnostics';
import { t as tr } from '../src/i18n/vi';

// Backups are thousands of exchanges. The demo answers each one after a timer (>= 1 ms in Node), which
// made this file take ~77 s and pushed some tests near the 5 s default timeout under full-suite load.
// Same mock and same replies, answered on the next microtask instead.
vi.mock('../src/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/protocol')>();
  class InstantMock extends actual.MockTransport {
    protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
      return Promise.resolve((this as unknown as { handle(req: number[]): Uint8Array }).handle(Array.from(frame)));
    }
  }
  return { ...actual, createMockTransport: () => new InstantMock() };
});

async function connectMock(): Promise<MockTransport> {
  const device = useDeviceStore();
  await device.connectDemo();
  return device.transport as MockTransport;
}

describe('diagnostics store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('exports configuration with valid versioned schema shape', async () => {
    await connectMock();
    const diag = useDiagnosticsStore();
    const backup = await diag.generateBackup();

    expect(backup.schemaVersion).toBe(1);
    expect(backup.appName).toBe('ae64max');
    expect(backup.boardIdHex).toBe('0030000d');
    expect(backup.profileIndex).toBe(0);
    expect(backup.profileName).toBeTruthy();
    expect(new Date(backup.timestamp).getTime()).toBeGreaterThan(0);

    // Global settings
    expect(backup.globalSettings).toBeDefined();
    expect(typeof backup.globalSettings.systemMode).toBe('number');
    expect(typeof backup.globalSettings.pollingRate).toBe('number');

    // Keymap: 4 layers × 64 keys
    expect(Object.keys(backup.keymap).length).toBe(4);
    expect(Object.keys(backup.keymap[0]).length).toBe(64);

    // Performance: 64 keys
    expect(Object.keys(backup.performance).length).toBe(64);

    // Lighting: 2 areas
    expect(backup.lighting.areas.length).toBe(2);
    expect(backup.lighting.areas[0].leds.length).toBe(126);
    expect(backup.lighting.areas[1].leds.length).toBe(38);

    // Macros: 16 slots
    expect(backup.macros.length).toBe(16);
  }, 15000);

  it('rejects invalid JSON, wrong schema, or disallowed board ID', async () => {
    await connectMock();
    const diag = useDiagnosticsStore();

    await expect(diag.parseAndDiffBackup('{ invalid json')).rejects.toThrow('invalid_json');

    const badSchema = JSON.stringify({ schemaVersion: 99, boardIdHex: '0030000d' });
    await expect(diag.parseAndDiffBackup(badSchema)).rejects.toThrow('invalid_schema');

    const badBoard = JSON.stringify({ schemaVersion: 1, boardIdHex: 'ffffffff' });
    await expect(diag.parseAndDiffBackup(badBoard)).rejects.toThrow('invalid_board');
  });

  it('calculates diff summary on import', async () => {
    await connectMock();
    const diag = useDiagnosticsStore();
    const backup = await diag.generateBackup();

    // Modify some values in backup
    const esc = PHYSICAL_KEYS[0];
    backup.keymap[0][esc.id] = 0x004c; // Delete
    backup.performance[esc.id].normalPress = 1.0;
    backup.globalSettings.systemMode = 1; // macOS
    backup.globalSettings.pollingRate = 2; // 2000 Hz — never restored from a backup (USB restart)

    const diff = await diag.parseAndDiffBackup(JSON.stringify(backup));
    expect(diff.keymapDiffCount).toBe(1);
    expect(diff.perfDiffCount).toBe(1);
    expect(diff.settingsDiffCount).toBe(1);
  }, 15000);

  it('restores keymap, performance and global settings from backup', async () => {
    const mock = await connectMock();
    const diag = useDiagnosticsStore();
    const keymapStore = useKeymapStore();
    const perfStore = usePerformanceStore();
    const settingsStore = useSettingsStore();

    const backup = await diag.generateBackup();
    const esc = PHYSICAL_KEYS[0];
    backup.keymap[0][esc.id] = 0x0014; // Key 'Q'
    backup.performance[esc.id].mode = 0;
    backup.performance[esc.id].normalPress = 1.5;
    backup.globalSettings.rgbSleep = 5;

    const diff = await diag.parseAndDiffBackup(JSON.stringify(backup));
    await diag.applyRestore(diff);

    // Verify keymap restored
    expect(keymapStore.values[0][esc.id]).toBe(0x0014);
    expect(await mock.getKeycode(esc, 0)).toBe(0x0014);

    // Verify performance restored
    expect(perfStore.values[esc.id].mode).toBe(0);
    expect(perfStore.values[esc.id].normalPress).toBe(1.5);

    // Verify settings restored
    expect(settingsStore.rgbSleep).toBe(5);
    expect(await mock.getRgbSleep()).toBe(5);
  }, 15000);

  it('a blocked keycode (0xF200) the keyboard does not have is listed and left alone, never written (WX3 U-01)', async () => {
    const mock = await connectMock();
    const diag = useDiagnosticsStore();
    const backup = await diag.generateBackup();
    const esc = PHYSICAL_KEYS[0];
    backup.keymap[0][esc.id] = 0xf200; // Blocked keycode

    const setKeycode = vi.spyOn(mock, 'setKeycode');
    const setPerformance = vi.spyOn(mock, 'setPerformance');

    const diff = await diag.parseAndDiffBackup(JSON.stringify(backup));
    expect(diff.unrestorable).toEqual([{ layer: 0, id: esc.id, code: 0xf200 }]);
    expect(diff.keymapDiffCount).toBe(0);
    await expect(diag.applyRestore(diff)).resolves.toEqual({ skipped: 0 });
    expect(await mock.getKeycode(esc, 0)).not.toBe(0xf200);

    expect(setKeycode).not.toHaveBeenCalled();
    expect(setPerformance).not.toHaveBeenCalled();
  }, 15000);

  it('rejects backup payload with unknown unassignable keycode (0xF204) without writing to transport', async () => {
    const mock = await connectMock();
    const diag = useDiagnosticsStore();
    const backup = await diag.generateBackup();
    const esc = PHYSICAL_KEYS[0];
    backup.keymap[0][esc.id] = 0xf204; // Unknown unassignable keycode

    const setKeycode = vi.spyOn(mock, 'setKeycode');
    const setPerformance = vi.spyOn(mock, 'setPerformance');

    const diff = await diag.parseAndDiffBackup(JSON.stringify(backup));
    expect(diff.refused).toBe(tr('diagnostics.vRefused', {
      msg: tr('diagnostics.vUnassignable', { code: '0xF204', layer: 'Main', key: esc.name }),
    }));
    await expect(diag.applyRestore(diff)).rejects.toThrow(diff.refused!);

    expect(setKeycode).not.toHaveBeenCalled();
    expect(setPerformance).not.toHaveBeenCalled();
  }, 15000);

  it('flushes pending queued edits before restore writes, and clears history after restore', async () => {
    await connectMock();
    const diag = useDiagnosticsStore();
    const perfStore = usePerformanceStore();
    const history = useHistoryStore();
    const sync = useSyncStore();

    await perfStore.load();
    const esc = PHYSICAL_KEYS[0];
    const wKey = PHYSICAL_KEYS[16];

    // Enqueue a pending perf edit on 'W'
    perfStore.apply([wKey.id], () => ({ normalPress: 1.1 }), 'edit W');
    expect(sync.state).toBe('pending');
    expect(history.canUndo).toBe(true);

    const backup = await diag.generateBackup();
    backup.keymap[0][esc.id] = 0x0014; // Key 'Q'
    // The backup holds a different value for W than the pending edit, so W's writes show the order.
    backup.performance[wKey.id] = { ...backup.performance[wKey.id], normalPress: 1.6 };
    const diff = await diag.parseAndDiffBackup(JSON.stringify(backup));

    const t = useDeviceStore().transport!;
    const wWrites: number[] = [];
    const setPerformance = t.setPerformance.bind(t);
    t.setPerformance = (pos, p) => {
      if (pos.row === wKey.row && pos.col === wKey.col) wWrites.push(Math.round(p.normalPress * 10) / 10);
      return setPerformance(pos, p);
    };

    await diag.applyRestore(diff);
    const stateAfter = sync.state;
    await sync.flush(); // anything still queued behind the restore lands now

    // The pending edit is written first (not dropped), then the restore, and nothing lands after it.
    // Without the flush the queued write would land behind the restore ([1.6, 1.6]); a discarded queue gives [1.6].
    expect(wWrites).toEqual([1.1, 1.6]);
    expect(stateAfter).toBe('saved');
    expect(perfStore.values[wKey.id].normalPress).toBeCloseTo(1.6);
    expect((await useDeviceStore().transport!.getPerformance(wKey)).normalPress).toBeCloseTo(1.6);
    expect(history.canUndo).toBe(false);
  }, 15000);

  it('reports written sections and clears history when restore fails part-way', async () => {
    const mock = await connectMock();
    const diag = useDiagnosticsStore();
    const history = useHistoryStore();

    const backup = await diag.generateBackup();
    const esc = PHYSICAL_KEYS[0];
    backup.keymap[0][esc.id] = 0x0014; // Key 'Q' (changed keymap)
    backup.performance[esc.id].normalPress = 1.3; // changed perf

    const diff = await diag.parseAndDiffBackup(JSON.stringify(backup));

    // Force performance write to fail after keymap writes
    vi.spyOn(mock, 'setPerformance').mockRejectedValue(new Error('simulated perf bus error'));

    // Push something to history to verify it gets cleared
    history.push({ label: 'test', undo: () => {}, redo: () => {} });
    expect(history.canUndo).toBe(true);

    // WX3: the keymap section is done (committed); the travel section that failed is put back, and not committed. The
    // put-back is setPerformance too, which this test makes fail: "unsaved until unplugged".
    await expect(diag.applyRestore(diff)).rejects.toThrow(`${tr('diagnostics.restoreDoneList', { list: tr('diagnostics.secKeymap') })} `
      + tr('diagnostics.restoreFailedUnsaved', { section: tr('diagnostics.secPerformance'), msg: 'simulated perf bus error' }));

    expect(history.canUndo).toBe(false);
  }, 15000);

  it('undo is refused during a restore and nothing is written after it', async () => {
    const mock = await connectMock();
    const diag = useDiagnosticsStore();
    const history = useHistoryStore();
    const sync = useSyncStore();
    const backup = await diag.generateBackup();
    const diff = await diag.parseAndDiffBackup(JSON.stringify(backup));

    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const orig = MockTransport.prototype.getPerformance;
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (key) => { await gate; return orig.call(mock, key); });

    const undo = vi.fn(() => sync.enqueue({ key: 'x', label: 'X', write: async () => undefined }));
    history.push({ label: 'edit', undo, redo: () => undefined });

    const restoring = diag.applyRestore(diff);
    await vi.waitFor(() => expect(history.suspended).toBe(true));
    history.undo();
    expect(undo).not.toHaveBeenCalled();
    open();
    await restoring;

    expect(history.suspended).toBe(false);
    expect(sync.pendingCount()).toBe(0);
    expect(sync.state).toBe('saved');
  }, 15000);

  it('a validation error releases the hold and the history suspension', async () => {
    const mock = await connectMock();
    const diag = useDiagnosticsStore();
    const history = useHistoryStore();
    const sync = useSyncStore();
    const backup = await diag.generateBackup();
    backup.keymap[0][PHYSICAL_KEYS[0].id] = 0xf204; // unassignable (a blocked one is now left alone, WX3 U-01)
    const diff = await diag.parseAndDiffBackup(JSON.stringify(backup));
    await expect(diag.applyRestore(diff)).rejects.toThrow(RestoreRefusedError);

    expect(history.suspended).toBe(false);
    const write = vi.fn(async () => undefined);
    sync.enqueue({ key: 'y', label: 'Y', write });
    await sync.flush();
    expect(write).toHaveBeenCalledTimes(1);
    expect(sync.state).toBe('saved');
    void mock;
  }, 15000);

  it('refuses a backup of another board even when that board is allowed', async () => {
    await connectMock();
    const diag = useDiagnosticsStore();
    const backup = await diag.generateBackup();
    backup.boardIdHex = '0030000A'; // Pro backup, Max connected

    await expect(diag.parseAndDiffBackup(JSON.stringify(backup))).rejects.toThrow('invalid_board_mismatch:0030000A:0030000D');
    await expect(diag.applyRestore({ payload: backup, keymapDiffCount: 1, perfDiffCount: 0, settingsDiffCount: 0, unrestorable: [], factory: [] }))
      .rejects.toThrow('invalid_board_mismatch');

    backup.boardIdHex = '0030000D'; // same board, other case: accepted
    await expect(diag.parseAndDiffBackup(JSON.stringify(backup))).resolves.toBeDefined();
  }, 15000);

  it('formats the board build time', () => {
    expect(formatBuildTime('2026101215:13:41')).toBe('2026-10-12 15:13:41');
    expect(formatBuildTime('unknown')).toBe('unknown');
    expect(formatBuildTime(undefined)).toBe('—');
  });

  it('records packets without a watcher, as a ring that keeps the newest 200 in order', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    expect(device.packetEntries().length).toBeGreaterThan(0); // the connect handshake itself
    for (let i = 0; i < 150; i++) await mock.getProfileCount(); // 300 packets
    const rows = device.packetEntries();
    expect(rows.length).toBe(200);
    for (let i = 1; i < rows.length; i++) expect(rows[i].t).toBeGreaterThanOrEqual(rows[i - 1].t);
    await mock.getProfileName(1);
    const after = device.packetEntries();
    expect(after.length).toBe(200);
    expect(after[198].bytes.slice(0, 2)).toEqual([0x02, 0x03]); // newest two: request, reply of getProfileName(1)
    expect(after[198].dir).toBe('out');
    expect(after[199].dir).toBe('in');
    expect(after[0]).toBe(rows[2]); // oldest two dropped
  });

  it('collapses consecutive live-travel polls into one row; another packet ends the group', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    const base = device.packetEntries().length;
    for (let i = 0; i < 5; i++) await mock.getAxisData('route', 1); // 10 packets
    let rows = device.packetEntries();
    expect(rows.length).toBe(base + 1);
    expect(rows[base].repeat).toBe(10);
    expect(rows[base].tEnd).toBeGreaterThanOrEqual(rows[base].t);
    await mock.getProfileCount(); // 2 packets
    await mock.getAxisData('route', 2);
    rows = device.packetEntries();
    expect(rows.length).toBe(base + 4);
    expect(rows[base + 1].repeat).toBeUndefined();
    expect(rows[base + 2].repeat).toBeUndefined();
    expect(rows[base + 3].repeat).toBe(2);
    expect(rows[base].repeat).toBe(10); // the earlier group is closed
  });

  it('listeners get the raw buffer; stored rows are copies, grouped polls store nothing', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    const seen: Uint8Array[] = [];
    const off = mock.onPacketRaw((_dir, bytes) => { seen.push(bytes); });
    const base = device.packetEntries().length;
    await mock.getAxisData('route', 1); // poll group starts: one row
    await mock.getAxisData('route', 1);
    expect(device.packetEntries().length).toBe(base + 1);
    expect(seen.length).toBe(4);
    expect(seen.every((b) => b instanceof Uint8Array)).toBe(true);
    const row = device.packetEntries()[base];
    expect(Array.isArray(row.bytes)).toBe(true);
    const snapshot = [...row.bytes];
    for (const b of seen) b.fill(0xee); // reusing/mutating the transport buffers must not touch the log
    expect(row.bytes).toEqual(snapshot);
    await mock.getProfileCount();
    const rows = device.packetEntries();
    const copy = [...rows[base + 1].bytes];
    seen.forEach((b) => b.fill(0x11));
    expect(rows[base + 1].bytes).toEqual(copy);
    off();
  });

  it('packetSeq is throttled to ~4 Hz and no timer runs without watchers', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); // the mock's own latency timers stay real
    const timersBefore = vi.getTimerCount();
    const remove = device.watchPackets();
    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    const seq0 = device.packetSeq;
    for (let i = 0; i < 110; i++) await mock.getProfileCount(); // 220 packets
    expect(device.packetEntries().length).toBe(200);
    expect(device.packetSeq).toBe(seq0); // nothing bumped between ticks
    await vi.advanceTimersByTimeAsync(1000);
    expect(device.packetSeq - seq0).toBe(1); // dirty once, then idle ticks do not bump
    remove();
    expect(vi.getTimerCount()).toBe(timersBefore);
    // Still recording, but silently: no timer, no bump.
    await mock.getProfileCount();
    await vi.advanceTimersByTimeAsync(2000);
    expect(device.packetSeq - seq0).toBe(1);
  });

  it('clears the buffer on a new connection', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    for (let i = 0; i < 5; i++) await mock.getProfileCount();
    const old = device.packetEntries();
    await device.disconnect();
    await device.connectDemo();
    const fresh = device.packetEntries();
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.some((e) => old.includes(e))).toBe(false);
    expect(fresh.length).toBeLessThan(old.length + 5);
  });

  it('restore refuses before writing when the keyboard could not be read, and reports skipped keys', async () => {
    const mock = await connectMock();
    const diag = useDiagnosticsStore();
    const payload = await diag.generateBackup();
    payload.keymap[0][PHYSICAL_KEYS[0].id] = payload.keymap[0][PHYSICAL_KEYS[0].id] === 0x0004 ? 0x0005 : 0x0004;
    const setKeycode = vi.spyOn(mock, 'setKeycode');
    vi.spyOn(mock, 'getKeymapRow').mockRejectedValueOnce(new Error('usb hiccup'));
    await expect(diag.applyRestore({ payload } as never)).rejects.toThrow(tr('diagnostics.importUnreadable'));
    expect(setKeycode).not.toHaveBeenCalled();

    // A key in an unknown firmware mode is skipped and counted.
    const good = await diag.generateBackup();
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (key) => {
      const r = await MockTransport.prototype.getPerformance.call(mock, key);
      return key.row === PHYSICAL_KEYS[0].row && key.col === PHYSICAL_KEYS[0].col ? { ...r, mode: 9 as never } : r;
    });
    const res = await diag.applyRestore({ payload: good } as never);
    expect(res.skipped).toBe(1);
  }, 15000);
});
