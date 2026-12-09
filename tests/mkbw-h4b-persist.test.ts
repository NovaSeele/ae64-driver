// DESIGN v6.48i (F-H4B-1, I2, I4, I5): uncommitted 04 02 writes survive unplug/replug on AE64 Max.
// Kills MI-1 (replug check clears a differing onCommit entry), MI-2 (persistUncommitted ignored by replug),
// and MI-3 (reverted text on any of the 5 changed keys, vi or en).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GenericMockTransport, SAVE_GROUP, createGenericMock,
} from '../src/protocol';
import { encodePerformance } from '../src/protocol/codec';
import { devQuirksFromSearch } from '../src/protocol/mockGeneric';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { mkbwVi } from '../src/i18n/mkbw';
import { mkbwEn } from '../src/i18n/en/mkbw';
import { diagnosticsVi } from '../src/i18n/diagnostics';
import { diagnosticsEn } from '../src/i18n/en/diagnostics';
import { setLocale } from '../src/i18n/locale';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwH4Seam } from '../src/stores/mkbwH4';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';
import { createPiniaTracker } from './helpers/stopProfilePoll';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function makePerfJob(
  row: number,
  col: number,
  before: Performance,
  nextPressMm: number,
  key = `perf:0:${row},${col}`,
  label = `Travel ${row},${col}`,
) {
  const next: Performance = { ...before, normalPress: nextPressMm, normalRelease: nextPressMm };
  return {
    key,
    group: SAVE_GROUP.PERFORMANCE,
    profile: 0,
    kind: 'perf' as const,
    label,
    targets: [{ target: `perf:${row},${col}`, before }],
    write: async (t: import('../src/protocol').Ae64Transport) => {
      await t.setPerformance({ row, col }, next);
    },
    verify: async (t: import('../src/protocol').Ae64Transport) => perfRecordEqual(await t.getPerformance({ row, col }), next),
  };
}

describe('v6.48i (a)–(b): interrupted edit batch + replug with persistUncommitted -> Restore / Keep', () => {
  const pinias = createPiniaTracker();
  let restorePoll: (() => void) | null = null;

  beforeEach(() => {
    installLocks();
    clearToasts();
    pinias.freshPinia();
    setLocale('vi');
    localStorage.clear();
    restorePoll = pauseProfilePoll();
  });

  afterEach(async () => {
    await pinias.disconnectAll();
    vi.useRealTimers();
    restorePoll?.();
    restorePoll = null;
    removeLocks();
    clearToasts();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  async function runInterruptedEditThenReplug() {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    // Step 1's 02 03 01 runs before any write (succeeds). After 04 02 write and 04 01 read-back,
    // step 4's pre-commit 02 03 01 times out -> session stop before any 02 02 commit is sent.
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { persistUncommitted: true, timeoutOn: '02 03 01' },
    });
    const mock = device.transport as GenericMockTransport;
    await mkbw.takeOptInBackup();
    const en = mkbw.enableWrites();
    expect(en.ok, en.reason).toBe(true);
    clearToasts();

    const pos: KeyPos = { row: 1, col: 0 };
    const before = await mock.getPerformance(pos);
    const nextPress = before.normalPress === 1.5 ? 1.65 : 1.5;

    const batchStart = mock.frameLog.length;
    vi.useFakeTimers();
    try {
      sync.enqueue(makePerfJob(pos.row, pos.col, before, nextPress));
      const err = await advanceUntilSettled(sync.flush().catch((e) => e));
      expect(err).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }

    const batchFrames = mock.frameLog.slice(batchStart);
    const writeIdx = batchFrames.findIndex(
      (e) => e.req[0] === 0x04 && e.req[1] === 0x02 && e.req[2] === pos.row && e.req[3] === pos.col && e.reply !== null,
    );
    expect(writeIdx).toBeGreaterThanOrEqual(0);
    const readBackAfter = batchFrames.slice(writeIdx + 1).filter(
      (e) => e.req[0] === 0x04 && e.req[1] === 0x01 && e.req[2] === pos.row && e.req[3] === pos.col && e.reply !== null,
    );
    expect(readBackAfter.length).toBeGreaterThanOrEqual(1);
    const okCommits = batchFrames.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.reply !== null);
    expect(okCommits).toHaveLength(0);

    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].applied).toBe('onCommit');

    // Replug keeping persistUncommitted and dropping timeoutOn -> uncommitted 04 02 survives on board.
    const m2 = mock.replug({ quirks: { persistUncommitted: true } });
    pinias.freshPinia();
    const d2 = useDeviceStore();
    const mkbw2 = useMkbwStore();
    await d2.adoptFromFirmware(m2, true);
    await mkbw2.waitForFactsRead();

    // Replug check sees the differing value: entry stays 'differs', writes stay off, no board stop (kills MI-1, MI-2).
    expect(mkbw2.journal).toHaveLength(1);
    expect(mkbw2.journal[0].state).toBe('differs');
    expect(mkbw2.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(mkbw2.hasBlockingJournal).toBe(true);
    expect(mkbw2.writesActive).toBe(false);
    expect(m2.hasGenericGrant).toBe(false);
    expect(mkbw2.boardStop).toBeNull();
    expect(mkbw2.sessionStop).toBeNull();

    return { pos, before, nextPress, m2, d2, mkbw2 };
  }

  it('(a) restoreJournal writes before, commits 02 02, restores board value, empties journal, and resumes writes', async () => {
    const { pos, before, m2, mkbw2 } = await runInterruptedEditThenReplug();

    const restoreStart = m2.frameLog.length;
    const res = await mkbw2.restoreJournal();
    expect(res.ok, res.message).toBe(true);

    const restoreFrames = m2.frameLog.slice(restoreStart);
    const expectedFrame = encodePerformance(pos, before);
    const restoreWriteIdx = restoreFrames.findIndex(
      (e) => e.reply !== null && expectedFrame.every((b, i) => e.req[i] === b),
    );
    expect(restoreWriteIdx).toBeGreaterThanOrEqual(0);
    const commitAfterWrite = restoreFrames.slice(restoreWriteIdx + 1).some(
      (e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE && e.reply !== null,
    );
    expect(commitAfterWrite).toBe(true);

    const readAfter = await m2.getPerformance(pos);
    expect(perfRecordEqual(readAfter, before)).toBe(true);
    expect(mkbw2.journal).toHaveLength(0);
    expect(mkbw2.hasBlockingJournal).toBe(false);
    await mkbw2.waitForFactsRead();
    expect(mkbw2.writesActive).toBe(true);
    expect(m2.hasGenericGrant).toBe(true);
  }, 30_000);

  it('(b) keepCurrentValues removes the differing entry, resumes writes, and leaves the new value on the keyboard', async () => {
    const { pos, nextPress, m2, mkbw2 } = await runInterruptedEditThenReplug();

    const keepStart = m2.frameLog.length;
    const res = await mkbw2.keepCurrentValues();
    expect(res.ok, res.reason).toBe(true);

    const keepWrites = m2.frameLog.slice(keepStart).filter(
      (e) => (e.req[0] === 0x04 && e.req[1] === 0x02) || (e.req[0] === 0x02 && e.req[1] === 0x02),
    );
    expect(keepWrites).toHaveLength(0);
    expect(mkbw2.journal).toHaveLength(0);
    expect(mkbw2.hasBlockingJournal).toBe(false);
    expect(mkbw2.writesActive).toBe(true);
    expect(m2.hasGenericGrant).toBe(true);
    expect((await m2.getPerformance(pos)).normalPress).toBe(nextPress);
  }, 30_000);
});

describe('v6.48i (d): exact texts for the 5 changed keys and forbidden-promise scan', () => {
  it('pins all 5 changed keys in vi and en to the exact DESIGN v6.48i I2 strings (kills MI-3)', () => {
    expect(mkbwVi['mkbw.stop.refusalSessionToast']).toBe(
      'Ứng dụng đã chặn một phần của lần ghi {what} để giữ an toàn cho bàn phím. Đã dừng ghi cho lần kết nối này. Hãy rút cáp rồi cắm lại: ứng dụng sẽ đọc lại các giá trị và cho bạn khôi phục những giá trị còn khác.',
    );
    expect(mkbwEn['mkbw.stop.refusalSessionToast']).toBe(
      'The app blocked part of writing {what} to keep the keyboard safe. Writes are stopped for this connection. Unplug the keyboard and plug it back in: the app reads the values again and offers to restore any that still differ.',
    );

    expect(mkbwVi['mkbw.stop.retryReplugPrompt']).toBe(
      'Hãy rút cáp bàn phím rồi cắm lại, rồi mới bật ghi lại. Ứng dụng sẽ kiểm tra lại bàn phím và sao lưu lại trước khi ghi tiếp.',
    );
    expect(mkbwEn['mkbw.stop.retryReplugPrompt']).toBe(
      'Unplug the keyboard and plug it back in, then writes can be turned on again. The app checks the keyboard again and takes a new backup before it writes.',
    );

    expect(mkbwVi['mkbw.stop.stepUnplug']).toBe(
      'Rút cáp bàn phím ra rồi cắm lại. Giá trị chưa lưu có thể vẫn còn trên bàn phím sau đó; nếu còn khác, hãy dùng Khôi phục.',
    );
    expect(mkbwEn['mkbw.stop.stepUnplug']).toBe(
      'Unplug the keyboard and plug it back in. Unsaved values may still be on the keyboard after that; if any still differ, use Restore.',
    );

    expect(diagnosticsVi['diagnostics.restoreFailedMayReturn']).toBe(
      'Phần {section} bị lỗi ({msg}); những gì phần đó đã ghi được trả lại như cũ, nhưng lưu lại lỗi: bàn phím có thể giữ giá trị cũ hoặc giá trị của tệp, kể cả sau khi rút cáp. Hãy kiểm tra lại phần này.',
    );
    expect(diagnosticsEn['diagnostics.restoreFailedMayReturn']).toBe(
      '{section} failed ({msg}); what it had written was put back as it was, but saving that failed: the keyboard may keep either its old values or the file’s, even after you unplug it. Check this section again.',
    );

    expect(diagnosticsVi['diagnostics.restoreFailedUnsaved']).toBe(
      'Phần {section} bị lỗi ({msg}) và trả lại cũng lỗi: một phần của nó có thể vẫn nằm trên bàn phím, kể cả sau khi rút cáp. Hãy kiểm tra lại phần này.',
    );
    expect(diagnosticsEn['diagnostics.restoreFailedUnsaved']).toBe(
      '{section} failed ({msg}), and putting it back failed too: part of it may stay on the keyboard, even after you unplug it. Check this section again.',
    );
  });

  it('pins mkbw.stop.stepAtOnce in vi and en to the DESIGN v6.48l L1 strings (kills MJ-1 / ML-4)', () => {
    expect(mkbwVi['mkbw.stop.stepAtOnce']).toBe('Trên bàn phím, {what} vẫn khác giá trị cũ. Hãy dùng Khôi phục để trả lại giá trị cũ.');
    expect(mkbwEn['mkbw.stop.stepAtOnce']).toBe('On the keyboard, {what} still differs from the old value. Use Restore to put the old value back.');
  });

  it('scans all mkbw.* and diagnostics.restoreFailed* strings (vi and en) for any drop-on-unplug promise', () => {
    // v6.48j J3: no text says what a replug does to a value, in either direction ("không hoàn tác" / "does not undo" added).
    const forbidden = /sẽ mất|thường mất|bỏ các giá trị chưa lưu|cho tới khi bạn rút|are dropped|drop any unsaved|usually gone|until you unplug|come back with the file|không hoàn tác|does not undo/i;
    const allowed: Record<string, string> = {
      // Confirming a restore from an earlier backup warns that subsequent edits will be overwritten ("sẽ mất"), unrelated to unplugging.
      'mkbw.restore.bannerConfirm': 'restore-overwrite warning, not an unplug promise',
    };

    const dicts: Array<[string, Record<string, string>]> = [
      ['vi:mkbw', mkbwVi],
      ['en:mkbw', mkbwEn],
      ['vi:diagnostics', diagnosticsVi],
      ['en:diagnostics', diagnosticsEn],
    ];

    const violations: string[] = [];
    for (const [label, dict] of dicts) {
      for (const [key, value] of Object.entries(dict)) {
        if (!key.startsWith('mkbw.') && !key.startsWith('diagnostics.restoreFailed')) continue;
        if (key in allowed) continue;
        if (forbidden.test(value)) {
          violations.push(`${label} ${key}: ${value}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe('v6.48i (e): GenericMockTransport persistUncommitted quirk unit test', () => {
  async function readyMockForPerf(mock: GenericMockTransport, pos: KeyPos): Promise<Performance> {
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(pos.row);
    const perf = await mock.getPerformance(pos);
    mock.grantGenericWrites(new Set(['perf']));
    mock.setGenericBeforeSend(() => {});
    return perf;
  }

  it('keeps an uncommitted 04 02 write across replug() when persistUncommitted is true, and drops it without the quirk (kills MI-2)', async () => {
    const pos: KeyPos = { row: 1, col: 0 };

    // With persistUncommitted: true
    const mPersist = createGenericMock('g60', { latencyMs: 0, quirks: { persistUncommitted: true } });
    const beforeP = await readyMockForPerf(mPersist, pos);
    const nextPressP = beforeP.normalPress === 1.5 ? 1.7 : 1.5;
    await mPersist.setPerformance(pos, { ...beforeP, normalPress: nextPressP, normalRelease: nextPressP });
    const afterReplugP = mPersist.replug();
    expect((await afterReplugP.getPerformance(pos)).normalPress).toBe(nextPressP);

    // Control without persistUncommitted
    const mDrop = createGenericMock('g60', { latencyMs: 0 });
    const beforeD = await readyMockForPerf(mDrop, pos);
    const nextPressD = beforeD.normalPress === 1.5 ? 1.7 : 1.5;
    await mDrop.setPerformance(pos, { ...beforeD, normalPress: nextPressD, normalRelease: nextPressD });
    const afterReplugD = mDrop.replug();
    expect((await afterReplugD.getPerformance(pos)).normalPress).toBe(beforeD.normalPress);

    // Dev URL parser (?quirk=persistUncommitted)
    expect(devQuirksFromSearch('?mock=g60&quirk=persistUncommitted')).toEqual({ persistUncommitted: true });
    expect(devQuirksFromSearch('?mock=g60&quirk=persistUncommitted:false')).toEqual({ persistUncommitted: false });
  });
});

describe('v6.48i (c): __mkbwH4.writeNoCommit seam + replug with persistUncommitted (and control)', () => {
  let restorePoll: (() => void) | null = null;
  let activeCleanup: (() => Promise<void>) | null = null;

  function getWindowH4(): MkbwH4Seam | undefined {
    return (window as unknown as { __mkbwH4?: MkbwH4Seam }).__mkbwH4;
  }

  async function waitForH4(): Promise<MkbwH4Seam> {
    await vi.waitFor(() => {
      expect(getWindowH4()).toBeDefined();
    });
    return getWindowH4()!;
  }

  async function loadDevEnv() {
    if (activeCleanup) {
      await activeCleanup();
      activeCleanup = null;
    }
    vi.stubEnv('MODE', 'development');
    vi.resetModules();
    delete (window as unknown as { __mkbwH4?: unknown }).__mkbwH4;

    const piniaMod = await import('pinia');
    piniaMod.setActivePinia(piniaMod.createPinia());

    const mockMod = await import('../src/protocol/mockGeneric');
    const locale = await import('../src/i18n/locale');
    const toastMod = await import('../src/components/ui/toast');
    const deviceMod = await import('../src/stores/device');
    const mkbwMod = await import('../src/stores/mkbw');

    locale.setLocale('vi');
    localStorage.clear();

    const device = deviceMod.useDeviceStore();
    const mkbw = mkbwMod.useMkbwStore();
    const toast = toastMod.useToast();
    const clearEnvToasts = () => {
      for (const item of [...toast.items.value]) toast.dismiss(item.id);
    };
    clearEnvToasts();

    activeCleanup = async () => {
      try {
        if (device.transport) await device.disconnect({ flush: false });
      } catch {
        // ignore
      }
      clearEnvToasts();
    };

    async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
      await device.connectGenericMock(name, { latencyMs: 0, ...opts });
      const mock = device.transport as GenericMockTransport;
      await mkbw.takeOptInBackup();
      const res = mkbw.enableWrites();
      expect(res.ok, res.reason).toBe(true);
      clearEnvToasts();
      return { mock };
    }

    async function reconnectMock(mock: GenericMockTransport, name: GenericMockName = 'g60') {
      const spy = vi.spyOn(mockMod, 'createGenericMock').mockReturnValueOnce(mock);
      try {
        await device.connectGenericMock(name, { latencyMs: 0 });
      } finally {
        spy.mockRestore();
      }
    }

    return { device, mkbw, connectAndEnable, reconnectMock };
  }

  beforeEach(() => {
    installLocks();
    localStorage.clear();
    restorePoll = pauseProfilePoll();
  });

  afterEach(async () => {
    if (activeCleanup) {
      await activeCleanup();
      activeCleanup = null;
    }
    restorePoll?.();
    restorePoll = null;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
    delete (window as unknown as { __mkbwH4?: unknown }).__mkbwH4;
    localStorage.clear();
    removeLocks();
  });

  it('writeNoCommit + replug with persistUncommitted reports differs, keeps journal, leaves writes off and no stop; control without quirk clears', async () => {
    // With persistUncommitted: true
    const env = await loadDevEnv();
    const seam = await waitForH4();
    const { mock } = await env.connectAndEnable('g60', { quirks: { persistUncommitted: true } });

    const k0 = env.device.keys[0];
    const orig = await mock.getPerformance(k0);
    const targetMm = orig.normalPress === 1.5 ? 1.65 : 1.5;

    const res = await seam.writeNoCommit(k0.row, k0.col, targetMm);
    expect(res.ok).toBe(true);
    expect(env.mkbw.journal).toHaveLength(1);

    const m2 = mock.replug({ quirks: { persistUncommitted: true } });
    await env.reconnectMock(m2);
    await env.mkbw.waitForFactsRead();

    expect(env.mkbw.lastReplugCheck?.stillDifferentCount).toBe(1);
    expect(env.mkbw.journal).toHaveLength(1);
    expect(env.mkbw.journal[0].state).toBe('differs');
    expect(env.mkbw.writesActive).toBe(false);
    expect(m2.hasGenericGrant).toBe(false);
    expect(env.mkbw.boardStop).toBeNull();
    expect(env.mkbw.sessionStop).toBeNull();
    expect((await m2.getPerformance(k0)).normalPress).toBe(targetMm);

    // Control: without persistUncommitted, the same run clears the journal on replug
    const envCtrl = await loadDevEnv();
    const seamCtrl = await waitForH4();
    const { mock: mockCtrl } = await envCtrl.connectAndEnable('g60');
    const kc = envCtrl.device.keys[0];
    const origC = await mockCtrl.getPerformance(kc);
    const targetC = origC.normalPress === 1.5 ? 1.65 : 1.5;

    const resC = await seamCtrl.writeNoCommit(kc.row, kc.col, targetC);
    expect(resC.ok).toBe(true);
    const m2Ctrl = mockCtrl.replug();
    await envCtrl.reconnectMock(m2Ctrl);
    await envCtrl.mkbw.waitForFactsRead();
    expect(envCtrl.mkbw.journal).toHaveLength(0);
  }, 30_000);
});
