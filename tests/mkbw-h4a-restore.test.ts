// F-H4A-1 (DESIGN v6.48h S1b, S2): restore `ledPage` settle, `sanitizeWriteLogRecord` `settleReads` passthrough,
// and step-12 post-restore LED page settle re-reads. Kills MH-5 and restore-ledPage-without-settle mutant.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, LED_RECORDS_PER_PACKET, SAVE_GROUP, TransportTimeoutError } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, LedRecord } from '../src/protocol';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { normalizeBackupSource } from '../src/lib/mkbwRestore';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useLightingStore } from '../src/stores/lighting';
import { ledPageEqual, useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

vi.setConfig({ testTimeout: 30_000 });

let restorePoll: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  setActivePinia(createPinia());
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const lighting = useLightingStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  const exported = await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, sync, mkbw, lighting, mock, backup: exported.backup };
}

/** Encode a 64-byte `05 03 area page` reply from a slice of LED records (matching protocol B,G,R,flag order). */
function encodeLedReadReply(area: number, page: number, recs: readonly LedRecord[]): number[] {
  const out = new Array<number>(64).fill(0);
  out[0] = 0x05;
  out[1] = 0x03;
  out[2] = area;
  out[3] = page;
  for (let i = 0; i < Math.min(recs.length, LED_RECORDS_PER_PACKET); i++) {
    const r = recs[i];
    out[4 + i * 4] = r.b & 0xff;
    out[5 + i * 4] = r.g & 0xff;
    out[6 + i * 4] = r.r & 0xff;
    out[7 + i * 4] = r.custom ? 0xff : 0x00;
  }
  return out;
}

beforeEach(() => {
  installLocks();
  localStorage.clear();
  setLocale('vi');
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // store not active
  }
  clearToasts();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('F-H4A-1 S1b/S2: restore ledPage settle & post-restore after-read settle', () => {
  it('(a)+(c) restore of LED pages on g60 with staleReads n=2 succeeds, full read equals backup, and mkbw.writeLog + report keep settleReads=2 (kills restore-ledPage-without-settle)', async () => {
    const { device, sync, mkbw, lighting, mock, backup } = await connectAndEnable('g60', { quirks: { staleReads: 2 } });
    await lighting.load();
    const k0 = device.keys[0];
    const targetPage = Math.floor((k0.row * 15 + k0.col) / LED_RECORDS_PER_PACKET);

    // Edit a key's LED colour (also succeeds with staleReads=2 via lighting.matrixJob settle).
    lighting.applyKeyColors([k0.id], { r: 240, g: 30, b: 80 }, 'Edit LED before restore');
    await sync.flush();
    expect(mkbw.boardStop).toBeNull();

    const logStart = mkbw.writeLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);

    // Full LED read afterwards equals the backup byte for byte on every page of area 0.
    const fullAfter = await mock.readLedMatrix(0);
    const normalized = normalizeBackupSource(backup);
    for (const [key, expectedSlice] of normalized.ledPages) {
      const [areaStr, pageStr] = key.split(',');
      if (Number(areaStr) !== 0) continue;
      const p = Number(pageStr);
      const actualSlice = fullAfter.slice(p * LED_RECORDS_PER_PACKET, (p + 1) * LED_RECORDS_PER_PACKET);
      expect(ledPageEqual(actualSlice, expectedSlice), `page ${p} mismatch`).toBe(true);
    }

    // (c) Restore ledPage write log record has settleReads=2 in both mkbw.writeLog (after sanitizeWriteLogRecord) and buildWriteReport().
    const restoreLogs = mkbw.writeLog.slice(logStart).filter((r) => r.kind === 'ledPage');
    expect(restoreLogs.length).toBeGreaterThanOrEqual(1);
    const pageLog = restoreLogs.find((r) => r.target === `ledPage:0,${targetPage}`);
    expect(pageLog).toBeDefined();
    expect(pageLog!.result).toBe('ok');
    expect(pageLog!.settleReads).toBe(2);

    const reportLogs = mkbw.buildWriteReport().payload.writeLog;
    const reportEntry = reportLogs.find((r) => r.t === pageLog!.t && r.target === pageLog!.target && r.result === 'ok');
    expect(reportEntry?.settleReads).toBe(2);
  });

  it('(S2 / kills MH-5) after-read-only stale LED page (n=2): re-reads ONLY that differing page with settle waits and reports success', async () => {
    const { device, sync, mkbw, lighting, mock } = await connectAndEnable('g60');
    await lighting.load();
    const k0 = device.keys[0];
    const targetPage = Math.floor((k0.row * 15 + k0.col) / LED_RECORDS_PER_PACKET);

    // Edit k0 so targetPage differs from backup, then capture its edited reply before restore.
    lighting.applyKeyColors([k0.id], { r: 200, g: 50, b: 10 }, 'Edit LED for S2');
    await sync.flush();
    const editedFull = await mock.readLedMatrix(0);
    const editedSlice = editedFull.slice(targetPage * LED_RECORDS_PER_PACKET, (targetPage + 1) * LED_RECORDS_PER_PACKET);
    const staleReply = encodeLedReadReply(0, targetPage, editedSlice);

    // Arm stale after-read ONLY after Plan A's lighting commit (02 02 03), for n=2 reads of targetPage.
    let afterLightingCommit = false;
    let remainingStale = 2;
    let commitFrameIdx = -1;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x02 && req[2] === SAVE_GROUP.LIGHTING) {
        afterLightingCommit = true;
        commitFrameIdx = mock.frameLog.length;
        return undefined;
      }
      if (
        afterLightingCommit
        && req[0] === 0x05
        && req[1] === 0x03
        && req[2] === 0
        && req[3] === targetPage
        && remainingStale > 0
      ) {
        remainingStale--;
        return staleReply;
      }
      return undefined;
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(remainingStale).toBe(0);
    expect(commitFrameIdx).toBeGreaterThan(-1);

    // Verify step 12 read targetPage 3 times (1 initial + 2 settle re-reads), and other pages only ONCE.
    const postCommitFrames = mock.frameLog.slice(commitFrameIdx).map((e) => e.req);
    const targetPageReads = postCommitFrames.filter((f) => f[0] === 0x05 && f[1] === 0x03 && f[2] === 0 && f[3] === targetPage);
    const otherPage = targetPage === 0 ? 1 : 0;
    const otherPageReads = postCommitFrames.filter((f) => f[0] === 0x05 && f[1] === 0x03 && f[2] === 0 && f[3] === otherPage);
    expect(targetPageReads).toHaveLength(3);
    expect(otherPageReads).toHaveLength(1);
  });

  it('(b) after-read-only stale LED page (n=4, above bound): counted as differs after 3 settle re-reads', async () => {
    const { device, sync, mkbw, lighting, mock } = await connectAndEnable('g60');
    await lighting.load();
    const k0 = device.keys[0];
    const targetPage = Math.floor((k0.row * 15 + k0.col) / LED_RECORDS_PER_PACKET);

    lighting.applyKeyColors([k0.id], { r: 10, g: 240, b: 180 }, 'Edit LED for n=4');
    await sync.flush();
    const editedFull = await mock.readLedMatrix(0);
    const editedSlice = editedFull.slice(targetPage * LED_RECORDS_PER_PACKET, (targetPage + 1) * LED_RECORDS_PER_PACKET);
    const staleReply = encodeLedReadReply(0, targetPage, editedSlice);

    let afterLightingCommit = false;
    let remainingStale = 4;
    let commitFrameIdx = -1;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x02 && req[2] === SAVE_GROUP.LIGHTING) {
        afterLightingCommit = true;
        commitFrameIdx = mock.frameLog.length;
        return undefined;
      }
      if (
        afterLightingCommit
        && req[0] === 0x05
        && req[1] === 0x03
        && req[2] === 0
        && req[3] === targetPage
        && remainingStale > 0
      ) {
        remainingStale--;
        return staleReply;
      }
      return undefined;
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toContain(tr('mkbw.restore.verifyMismatch', { n: 1 }));
    // 1 initial after-read + 3 settle re-reads = 4 reads total (all 4 stale -> counted as differs).
    expect(remainingStale).toBe(0);
    const postCommitFrames = mock.frameLog.slice(commitFrameIdx).map((e) => e.req);
    const targetPageReads = postCommitFrames.filter((f) => f[0] === 0x05 && f[1] === 0x03 && f[2] === 0 && f[3] === targetPage);
    expect(targetPageReads).toHaveLength(4);
  });

  it('(d) non-LED kind (palette) differing in after-read gets NO settle re-read: exactly 1 after-read and counted as differs', async () => {
    const { sync, mkbw, lighting, mock } = await connectAndEnable('g60');
    await lighting.load();

    // Edit palette slot 1 on area 0, capture its edited raw 05 01 00 01 reply.
    lighting.applyPaletteColor(0, 1, { r: 12, g: 34, b: 56 }, 'Edit palette');
    await sync.flush();
    const lastPalRead = [...mock.frameLog].reverse().find(
      (e) => e.req[0] === 0x05 && e.req[1] === 0x01 && e.req[2] === 0 && e.req[3] === 1 && e.reply !== null,
    );
    expect(lastPalRead?.reply).toBeTruthy();
    const stalePalReply = lastPalRead!.reply!.slice();

    let afterLightingCommit = false;
    let commitFrameIdx = -1;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x02 && req[2] === SAVE_GROUP.LIGHTING) {
        afterLightingCommit = true;
        commitFrameIdx = mock.frameLog.length;
        return undefined;
      }
      if (afterLightingCommit && req[0] === 0x05 && req[1] === 0x01 && req[2] === 0 && req[3] === 1) {
        return stalePalReply;
      }
      return undefined;
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toContain(tr('mkbw.restore.verifyMismatch', { n: 1 }));

    const postCommitFrames = mock.frameLog.slice(commitFrameIdx).map((e) => e.req);
    const palReads = postCommitFrames.filter((f) => f[0] === 0x05 && f[1] === 0x01 && f[2] === 0 && f[3] === 1);
    expect(palReads).toHaveLength(1);
  });

  it('throw during step-12 LED page settle re-read is handled like an after-read failure (no extra re-reads)', async () => {
    const { device, sync, mkbw, lighting, mock } = await connectAndEnable('g60');
    await lighting.load();
    const k0 = device.keys[0];
    const targetPage = Math.floor((k0.row * 15 + k0.col) / LED_RECORDS_PER_PACKET);

    lighting.applyKeyColors([k0.id], { r: 99, g: 88, b: 77 }, 'Edit LED for throw');
    await sync.flush();
    const editedFull = await mock.readLedMatrix(0);
    const editedSlice = editedFull.slice(targetPage * LED_RECORDS_PER_PACKET, (targetPage + 1) * LED_RECORDS_PER_PACKET);

    let afterLightingCommit = false;
    let targetAfterReads = 0;
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementation(async (group) => {
      const r = await origCommit(group);
      if (group === SAVE_GROUP.LIGHTING) afterLightingCommit = true;
      return r;
    });
    const origReadLed = mock.readLedMatrix.bind(mock);
    vi.spyOn(mock, 'readLedMatrix').mockImplementation(async (area, pages) => {
      if (afterLightingCommit && area === 0 && pages?.length === 1 && pages[0] === targetPage) {
        targetAfterReads++;
        if (targetAfterReads === 1) {
          const full = await origReadLed(area, pages);
          const out = full.slice();
          for (let i = 0; i < editedSlice.length; i++) out[targetPage * LED_RECORDS_PER_PACKET + i] = editedSlice[i];
          return out;
        }
        throw new TransportTimeoutError([0x05, 0x03]);
      }
      return origReadLed(area, pages);
    });

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toContain(tr('mkbw.restore.phaseVerify'));
    // 1 initial stale read + 1 throwing settle re-read (stops immediately on throw).
    expect(targetAfterReads).toBe(2);
  });

  it('sanitizeWriteLogRecord keeps whole numbers 1–3 for settleReads and drops 0 / out-of-range / non-integer values', () => {
    setActivePinia(createPinia());
    const sync = useSyncStore();
    let capturedRecordWriteLog: ((entry: import('../src/stores/sync').GenericWriteLogRecord) => void) | undefined;
    const origSetHooks = sync.setGenericHooks.bind(sync);
    vi.spyOn(sync, 'setGenericHooks').mockImplementation((hooks) => {
      capturedRecordWriteLog = hooks.recordWriteLog;
      origSetHooks(hooks);
    });
    const mkbw = useMkbwStore();
    expect(capturedRecordWriteLog).toBeDefined();

    const base = { t: 1000, kind: 'ledPage' as const, target: 'ledPage:0,0', written: [], readBack: [], result: 'ok' as const };
    for (const bad of [0, -1, 4, 1.5, Number.NaN, undefined]) {
      capturedRecordWriteLog!({ ...base, ...(bad !== undefined ? { settleReads: bad } : {}) });
      expect('settleReads' in mkbw.writeLog.at(-1)!).toBe(false);
    }
    for (const good of [1, 2, 3]) {
      capturedRecordWriteLog!({ ...base, settleReads: good });
      expect(mkbw.writeLog.at(-1)?.settleReads).toBe(good);
    }
  });
});
