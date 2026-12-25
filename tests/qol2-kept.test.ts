// Tests for QOL-2 step 2B1 + S1/S1b/D1/D3 (`src/lib/keptCopy.ts`) and `NOT_EXPORTED` integration in `src/data/appSettings.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  KEPT_COPY_KEY, MAX_KEPT_COPIES, MAX_KEPT_RAW_BYTES, boardFingerprint, buildKeptCopy, closeCopy,
  parseKeptCopies, readKeptCopies, replaceCopy, storeCopy, undoStoreCopy,
} from '../src/lib/keptCopy';
import type { KeptCopyRecord, KeptCopyStorage } from '../src/lib/keptCopy';
import { BACKUP_MAX_BYTES } from '../src/lib/boardBackup';
import {
  NOT_EXPORTED, buildExport, pageReload, parseImport, resetKeys, useAppSettings,
} from '../src/data/appSettings';
import { diffSection } from '../src/lib/boardPlan';
import { PHYSICAL_KEYS } from '../src/protocol';
import { BoardRunMock } from './helpers/boardRunMock';

async function sampleBoard(seed: 'max' | 'pro' = 'max', boardIdOverride?: string) {
  const mock = new BoardRunMock({ seed, keymapBanks: true });
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  const board = mock.snapshotBoard('ram', 0);
  const ctx = mock.snapshotContext();
  await mock.close();
  if (boardIdOverride) {
    board.boardIdHex = boardIdOverride;
    ctx.boardIdHex = boardIdOverride;
  }
  return { board, ctx };
}

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('B1 + S1: keptCopy multi-copy store / close / replace / undo / parse', () => {
  it('round trips restore and copy records with homeMode 0 and 1, sorting open first then newest first', async () => {
    const { board, ctx } = await sampleBoard('max');

    const copy1 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    expect(copy1.open).toBe(true);
    expect(copy1.what).toBe('restore');
    expect(copy1.homeMode).toBe(0);
    expect(copy1.board).toBe(board.boardIdHex.toLowerCase());
    expect(storeCopy(copy1).ok).toBe(true);

    const list1 = readKeptCopies(ctx);
    expect(list1).toHaveLength(1);
    expect(list1[0].id).toBe(copy1.id);
    expect(list1[0].open).toBe(true);
    expect(list1[0].what).toBe('restore');
    expect(list1[0].homeMode).toBe(0);
    expect(list1[0].at).toBe('2026-12-25T10:00:00.000Z');
    expect(list1[0].source.profiles).toHaveLength(4);
    expect(list1[0].source.settings?.systemMode).toBe(0);

    // Close copy1, then store copy2 -> closed copy1 is replaced by open copy2 (closed copies: newest only)
    expect(closeCopy(copy1.id)).toBe(true);
    expect(readKeptCopies(ctx)[0].open).toBe(false);

    const copy2 = buildKeptCopy(board, 'copy', 1, new Date('2026-12-25T12:30:00.000Z'));
    const s2 = storeCopy(copy2);
    expect(s2.ok).toBe(true);
    if (s2.ok) expect(s2.displaced.map((d) => d.id)).toEqual([copy1.id]);

    const list2 = readKeptCopies(ctx);
    expect(list2).toHaveLength(1);
    expect(list2[0].id).toBe(copy2.id);
    expect(list2[0].open).toBe(true);
    expect(list2[0].what).toBe('copy');
    expect(list2[0].homeMode).toBe(1);
    expect(list2[0].at).toBe('2026-12-25T12:30:00.000Z');
  });

  it('K1: protects every open copy of the same keyboard, displaces only closed copies, and enforces newest-only closed on closeCopy (D3)', async () => {
    const { board, ctx } = await sampleBoard('max');

    const c1 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const c2 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:05:00.000Z'));
    const c3 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:10:00.000Z'));
    const c4 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:15:00.000Z'));

    expect(storeCopy(c1).ok).toBe(true);
    // Every open copy is protected -> c2 and c3 sit beside c1 with nothing displaced!
    const s2 = storeCopy(c2);
    expect(s2.ok).toBe(true);
    if (s2.ok) expect(s2.displaced).toEqual([]);
    const s3 = storeCopy(c3);
    expect(s3.ok).toBe(true);
    if (s3.ok) expect(s3.displaced).toEqual([]);
    // All three open, newest first: [c3, c2, c1]
    expect(readKeptCopies(ctx).map((c) => [c.id, c.open])).toEqual([
      [c3.id, true],
      [c2.id, true],
      [c1.id, true],
    ]);

    // Close c3 -> open copies come BEFORE closed c3!
    expect(closeCopy(c3.id)).toBe(true);
    expect(readKeptCopies(ctx).map((c) => [c.id, c.open])).toEqual([
      [c2.id, true],
      [c1.id, true],
      [c3.id, false],
    ]);

    // Storing c4 displaces ONLY closed c3 — never open c1 or c2!
    const s4 = storeCopy(c4);
    expect(s4.ok).toBe(true);
    if (s4.ok) expect(s4.displaced.map((d) => d.id)).toEqual([c3.id]);
    expect(readKeptCopies(ctx).map((c) => [c.id, c.open])).toEqual([
      [c4.id, true],
      [c2.id, true],
      [c1.id, true],
    ]);

    // D3: close c4 then close c1 -> two closed copies for this board -> newest closed (c4) stays beside open c2, older closed (c1) is dropped!
    expect(closeCopy(c4.id)).toBe(true);
    expect(closeCopy(c1.id)).toBe(true);
    expect(readKeptCopies(ctx).map((c) => [c.id, c.open])).toEqual([
      [c2.id, true],
      [c4.id, false],
    ]);
  });

  it('K1: enforces MAX_KEPT_COPIES = 5 globally: evicts oldest closed copies only, never open copies, and refuses when 5 open copies remain', async () => {
    expect(MAX_KEPT_COPIES).toBe(5);
    const b1 = await sampleBoard('max');
    const b2 = await sampleBoard('pro');
    const b3 = await sampleBoard('max', '33333333');
    const b4 = await sampleBoard('max', '44444444');
    const b5 = await sampleBoard('max', '55555555');
    const b6 = await sampleBoard('max', '66666666');
    const storedIds = () => (JSON.parse(localStorage.getItem(KEPT_COPY_KEY)!) as { copies: KeptCopyRecord[] }).copies.map((c) => c.id);

    // Fill 5 slots: 2 closed (b1 oldest, b2 newer) + 3 open (b3 x2, b4 x1)
    const c1 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const c2 = buildKeptCopy(b2.board, 'restore', 0, new Date('2026-12-25T10:01:00.000Z'));
    const c3a = buildKeptCopy(b3.board, 'restore', 0, new Date('2026-12-25T10:02:00.000Z'));
    const c3b = buildKeptCopy(b3.board, 'restore', 0, new Date('2026-12-25T10:03:00.000Z'));
    const c4 = buildKeptCopy(b4.board, 'restore', 0, new Date('2026-12-25T10:04:00.000Z'));
    expect(storeCopy(c1, { open: false }).ok).toBe(true);
    expect(storeCopy(c2, { open: false }).ok).toBe(true);
    expect(storeCopy(c3a).ok).toBe(true);
    expect(storeCopy(c3b).ok).toBe(true);
    expect(storeCopy(c4).ok).toBe(true);
    expect(storedIds()).toHaveLength(5);

    // Adding b5 drops oldest closed (c1) only!
    const c5 = buildKeptCopy(b5.board, 'restore', 0, new Date('2026-12-25T10:05:00.000Z'));
    const s5 = storeCopy(c5);
    expect(s5.ok).toBe(true);
    if (s5.ok) expect(s5.displaced.map((d) => d.id)).toEqual([c1.id]);
    expect(readKeptCopies(b1.ctx)).toEqual([]);
    expect(storedIds()).toEqual([c2.id, c3a.id, c3b.id, c4.id, c5.id]);

    // Adding b6 drops remaining closed (c2) only! Now 5 open copies (including 2 open on b3).
    const c6 = buildKeptCopy(b6.board, 'restore', 0, new Date('2026-12-25T10:06:00.000Z'));
    const s6 = storeCopy(c6);
    expect(s6.ok).toBe(true);
    if (s6.ok) expect(s6.displaced.map((d) => d.id)).toEqual([c2.id]);
    expect(readKeptCopies(b2.ctx)).toEqual([]);
    expect(storedIds()).toEqual([c3a.id, c3b.id, c4.id, c5.id, c6.id]);

    // All 5 slots hold open copies: storing another copy (even open: false or on b3) MUST fail without modifying storage!
    const rawBefore = localStorage.getItem(KEPT_COPY_KEY);
    const extraOpen = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:07:00.000Z'));
    const extraClosed = buildKeptCopy(b3.board, 'restore', 0, new Date('2026-12-25T10:08:00.000Z'));
    expect(storeCopy(extraOpen)).toEqual({ ok: false });
    expect(storeCopy(extraClosed, { open: false })).toEqual({ ok: false });
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe(rawBefore);
  });

  it('K1: storeCopy({ open, keepId }) and replaceCopy preserve open flag and protect keepId from per-board, cap-5 and quota eviction', async () => {
    const b1 = await sampleBoard('max');
    const b2 = await sampleBoard('pro');
    const b3 = await sampleBoard('max', '33333333');
    const b4 = await sampleBoard('max', '44444444');
    const b5 = await sampleBoard('max', '55555555');

    // 1. Storing with { open: false } stores a closed copy alongside open copies, and replaceCopy preserves open: false!
    const o1 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    expect(storeCopy(o1).ok).toBe(true);
    const recClosed1 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:01:00.000Z'));
    expect(storeCopy(recClosed1, { open: false }).ok).toBe(true);
    expect(readKeptCopies(b1.ctx).map((c) => [c.id, c.open])).toEqual([[o1.id, true], [recClosed1.id, false]]);

    const recClosed2 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:02:00.000Z'));
    expect(replaceCopy(recClosed1.id, recClosed2).ok).toBe(true);
    expect(readKeptCopies(b1.ctx).map((c) => [c.id, c.open])).toEqual([[o1.id, true], [recClosed2.id, false]]);

    // 2. Restoring a closed copy with keepId protects it from per-board displacement AND cap-5 eviction!
    localStorage.clear();
    const keptClosed = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const otherClosed = buildKeptCopy(b2.board, 'restore', 0, new Date('2026-12-25T10:01:00.000Z'));
    const open3 = buildKeptCopy(b3.board, 'restore', 0, new Date('2026-12-25T10:02:00.000Z'));
    const open4 = buildKeptCopy(b4.board, 'restore', 0, new Date('2026-12-25T10:03:00.000Z'));
    const open5 = buildKeptCopy(b5.board, 'restore', 0, new Date('2026-12-25T10:04:00.000Z'));
    expect(storeCopy(keptClosed, { open: false }).ok).toBe(true);
    expect(storeCopy(otherClosed, { open: false }).ok).toBe(true);
    expect(storeCopy(open3).ok).toBe(true);
    expect(storeCopy(open4).ok).toBe(true);
    expect(storeCopy(open5).ok).toBe(true);

    // Storing b1's own open copy with keepId=keptClosed.id must keep keptClosed and evict otherClosed instead!
    const own1 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:05:00.000Z'));
    const resKeep = storeCopy(own1, { open: true, keepId: keptClosed.id });
    expect(resKeep.ok).toBe(true);
    if (resKeep.ok) expect(resKeep.displaced.map((d) => d.id)).toEqual([otherClosed.id]);
    expect(readKeptCopies(b1.ctx).map((c) => [c.id, c.open])).toEqual([[own1.id, true], [keptClosed.id, false]]);

    // Now 4 open + keptClosed (5 total): another store with keepId=keptClosed.id has NO evictable closed copy -> { ok: false }, storage unchanged!
    const rawFull = localStorage.getItem(KEPT_COPY_KEY);
    const own2 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:06:00.000Z'));
    expect(storeCopy(own2, { open: true, keepId: keptClosed.id })).toEqual({ ok: false });
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe(rawFull);

    // 3. Quota retry drops other closed copies ONLY, never keepId (for both storeCopy and replaceCopy)!
    localStorage.clear();
    expect(storeCopy(keptClosed, { open: false }).ok).toBe(true);
    expect(storeCopy(otherClosed, { open: false }).ok).toBe(true);
    const origSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === KEPT_COPY_KEY && (JSON.parse(v) as { copies: KeptCopyRecord[] }).copies.length > 2) {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      }
      return origSet.call(this, k, v);
    });
    const ownQuota = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:07:00.000Z'));
    const resQ = storeCopy(ownQuota, { open: true, keepId: keptClosed.id });
    expect(resQ.ok).toBe(true);
    if (resQ.ok) expect(resQ.displaced.map((d) => d.id)).toEqual([otherClosed.id]);
    expect(readKeptCopies(b1.ctx).map((c) => [c.id, c.open])).toEqual([[ownQuota.id, true], [keptClosed.id, false]]);
    expect(readKeptCopies(b2.ctx)).toEqual([]);

    // If quota allows only 1 copy and storage has [keptClosed, ownQuota], replaceCopy with keepId=keptClosed.id MUST fail without touching storage!
    vi.restoreAllMocks();
    const rawBeforeReplace = localStorage.getItem(KEPT_COPY_KEY);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    const ownQuota2 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:08:00.000Z'));
    expect(replaceCopy(ownQuota.id, ownQuota2, { keepId: keptClosed.id })).toEqual({ ok: false });
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe(rawBeforeReplace);
  });

  it('K1: MAX_KEPT_RAW_BYTES holds five full BACKUP_MAX_BYTES copies, and an oversized raw value is never treated as empty or overwritten', async () => {
    const { board, ctx } = await sampleBoard('max');
    const c1 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const c2 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:01:00.000Z'));

    // Five max-size payloads + envelope overhead must fit within MAX_KEPT_RAW_BYTES
    const overheadPerEntry = JSON.stringify({ ...c1, payload: {} }).length;
    const fiveMaxBytes = 20 + MAX_KEPT_COPIES * (BACKUP_MAX_BYTES + overheadPerEntry + 2);
    expect(MAX_KEPT_RAW_BYTES).toBeGreaterThanOrEqual(fiveMaxBytes);

    // Oversized raw value (> MAX_KEPT_RAW_BYTES): reads as [] AND every mutator refuses without touching storage!
    const oversized = JSON.stringify({ v: 1, copies: [c1] }) + ' '.repeat(MAX_KEPT_RAW_BYTES + 1024);
    let stored: string | null = oversized;
    const setSpy = vi.fn((_k: string, v: string) => { stored = v; });
    const removeSpy = vi.fn(() => { stored = null; });
    const memStorage: KeptCopyStorage = {
      getItem: (k) => (k === KEPT_COPY_KEY ? stored : null),
      setItem: setSpy,
      removeItem: removeSpy,
    };

    expect(parseKeptCopies(oversized, ctx)).toEqual([]);
    expect(readKeptCopies(ctx, memStorage)).toEqual([]);
    expect(storeCopy(c2, undefined, memStorage)).toEqual({ ok: false });
    expect(replaceCopy(c1.id, c2, undefined, memStorage)).toEqual({ ok: false });
    expect(closeCopy(c1.id, undefined, memStorage)).toBe(false);
    undoStoreCopy(c1.id, [c2], memStorage);
    expect(setSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(stored).toBe(oversized);
  });

  it('retries once without closed copies on quota error; still refused leaves storage unchanged', async () => {
    const b1 = await sampleBoard('max');
    const b2 = await sampleBoard('pro');

    const closed1 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    expect(storeCopy(closed1).ok).toBe(true);
    expect(closeCopy(closed1.id)).toBe(true);

    const open2 = buildKeptCopy(b2.board, 'restore', 0, new Date('2026-12-25T10:05:00.000Z'));

    // Storage throws when length includes closed1 (2 copies), succeeds when only open2 (1 copy)
    const origSet = Storage.prototype.setItem;
    let attempts = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === KEPT_COPY_KEY) {
        attempts++;
        const parsed = JSON.parse(v) as { copies: KeptCopyRecord[] };
        if (parsed.copies.length > 1) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      }
      return origSet.call(this, k, v);
    });

    const res = storeCopy(open2);
    expect(attempts).toBe(2);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.displaced.map((d) => d.id)).toEqual([closed1.id]);
    expect(readKeptCopies(b1.ctx)).toEqual([]);
    expect(readKeptCopies(b2.ctx).map((c) => c.id)).toEqual([open2.id]);

    // Now with only open2 in storage (no closed copies), storing another copy that throws leaves storage unchanged!
    const rawBefore = localStorage.getItem(KEPT_COPY_KEY);
    const open2b = buildKeptCopy(b2.board, 'restore', 0, new Date('2026-12-25T10:10:00.000Z'));
    expect(storeCopy(open2b)).toEqual({ ok: false });
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe(rawBefore);
  });

  it('replaceCopy swaps the same run copy without touching the protected copy; undoStoreCopy preserves copies from another tab (D1)', async () => {
    const b1 = await sampleBoard('max');
    const b2 = await sampleBoard('pro');

    const prot = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const prevUnprot = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:01:00.000Z'));
    expect(storeCopy(prot).ok).toBe(true);
    expect(storeCopy(prevUnprot).ok).toBe(true);
    expect(closeCopy(prevUnprot.id)).toBe(true);

    // Run starts: step 2 stores runCopy1 (displaces prevUnprot, leaves prot intact)
    const runCopy1 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:05:00.000Z'));
    const s1 = storeCopy(runCopy1);
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    expect(s1.displaced.map((d) => d.id)).toEqual([prevUnprot.id]);

    // Step 3 replaces runCopy1 with runCopy2 without touching prot
    const runCopy2 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:05:01.000Z'));
    const s2 = replaceCopy(runCopy1.id, runCopy2);
    expect(s2.ok).toBe(true);
    expect(readKeptCopies(b1.ctx).map((c) => c.id)).toEqual([runCopy2.id, prot.id]);

    // Another tab stores a copy for b2 meanwhile!
    const tabCopy = buildKeptCopy(b2.board, 'copy', 0, new Date('2026-12-25T10:05:02.000Z'));
    expect(storeCopy(tabCopy).ok).toBe(true);

    // Run ends with 0 data writes -> undoStoreCopy removes runCopy2, restores prevUnprot, AND keeps tabCopy!
    undoStoreCopy(runCopy2.id, s1.displaced);
    expect(readKeptCopies(b1.ctx).map((c) => [c.id, c.open])).toEqual([[prot.id, true], [prevUnprot.id, false]]);
    expect(readKeptCopies(b2.ctx).map((c) => [c.id, c.open])).toEqual([[tabCopy.id, true]]);
  });

  it('K5/K6: boardFingerprint ignores timestamp, systemMode and non-custom animated LEDs, and changes on custom LED colour or any board edit', async () => {
    const { board } = await sampleBoard('max');
    const fpBase = boardFingerprint(board);

    // Only systemMode differs -> same fingerprint
    const modeDiff = structuredClone(board);
    modeDiff.settings.systemMode = 1;
    expect(boardFingerprint(modeDiff)).toBe(fpBase);

    // K6: animated non-custom LED RGB frame ticks -> same fingerprint
    const animDiff = structuredClone(board);
    const nonCustomIdx = animDiff.profiles[0].lighting[0].leds.findIndex((l) => !l.custom);
    expect(nonCustomIdx).toBeGreaterThanOrEqual(0);
    animDiff.profiles[0].lighting[0].leds[nonCustomIdx] = { r: 12, g: 34, b: 56, custom: false };
    expect(boardFingerprint(animDiff)).toBe(fpBase);

    // K5: TWO custom LEDs with DIFFERENT colours MUST give different fingerprints!
    const customA = structuredClone(board);
    customA.profiles[0].lighting[0].leds[nonCustomIdx] = { r: 12, g: 34, b: 56, custom: true };
    const customB = structuredClone(board);
    customB.profiles[0].lighting[0].leds[nonCustomIdx] = { r: 200, g: 34, b: 56, custom: true };
    expect(boardFingerprint(customA)).not.toBe(fpBase);
    expect(boardFingerprint(customB)).not.toBe(boardFingerprint(customA));

    // Changing any real setting / keymap / travel / lighting / name / macro -> different fingerprint
    const rgbDiff = structuredClone(board);
    rgbDiff.settings.rgbSleep = (rgbDiff.settings.rgbSleep + 5) % 60;
    expect(boardFingerprint(rgbDiff)).not.toBe(fpBase);

    const keyDiff = structuredClone(board);
    const q = PHYSICAL_KEYS.find((k) => k.name === 'Q')!;
    keyDiff.profiles[0].keymap[0][q.id] = 0x0010;
    expect(boardFingerprint(keyDiff)).not.toBe(fpBase);

    const travelDiff = structuredClone(board);
    travelDiff.profiles[1].travel[q.id].normalPress = 2.4;
    expect(boardFingerprint(travelDiff)).not.toBe(fpBase);

    const nameDiff = structuredClone(board);
    nameDiff.profiles[2].name = 'OtherName';
    expect(boardFingerprint(nameDiff)).not.toBe(fpBase);

    const macroDiff = structuredClone(board);
    macroDiff.macros = null;
    expect(boardFingerprint(macroDiff)).not.toBe(fpBase);
  });

  it('drops only damaged entries while keeping valid entries; rejects old single-copy format, malformed envelopes and leaves raw localStorage untouched', async () => {
    const { board: maxBoard, ctx: maxCtx } = await sampleBoard('max');
    const { board: proBoard, ctx: proCtx } = await sampleBoard('pro');
    const validMax = buildKeptCopy(maxBoard, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const validPro = buildKeptCopy(proBoard, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const wrap = (copies: unknown[]) => JSON.stringify({ v: 1, copies });

    // Damaged entry mixed with a valid entry: ONLY the damaged entry is dropped!
    const badContentEntry = {
      ...validMax,
      id: 'bad-content',
      payload: { ...validMax.payload, settings: { ...validMax.payload.settings, rgbSleep: -1 } },
    };
    const badStructEntry = { ...validMax, id: 'bad-struct', extra: true };
    const mixedRaw = wrap([badStructEntry, validMax, badContentEntry]);
    localStorage.setItem(KEPT_COPY_KEY, mixedRaw);
    const keptMixed = readKeptCopies(maxCtx);
    expect(keptMixed).toHaveLength(1);
    expect(keptMixed[0].id).toBe(validMax.id);
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe(mixedRaw);

    // Every rejected single-case envelope returns [] and leaves raw localStorage untouched
    const cases: { label: string; raw: string; ctx: typeof maxCtx }[] = [
      { label: 'broken JSON', raw: '{not-json', ctx: maxCtx },
      { label: 'non-object JSON', raw: '[1, 2, 3]', ctx: maxCtx },
      { label: 'old single-copy format counts as no copy', raw: JSON.stringify({ v: 1, board: validMax.board, at: validMax.at, what: 'restore', homeMode: 0, payload: validMax.payload }), ctx: maxCtx },
      { label: 'newer envelope v=2 (K2)', raw: JSON.stringify({ v: 2, copies: [validMax] }), ctx: maxCtx },
      { label: 'extra unknown envelope key', raw: JSON.stringify({ v: 1, copies: [validMax], extra: 1 }), ctx: maxCtx },
      { label: 'newer payload schemaVersion=3', raw: wrap([{ ...validMax, payload: { ...validMax.payload, schemaVersion: 3 } }]), ctx: maxCtx },
      { label: 'v1 payload instead of v2', raw: wrap([{ ...validMax, payload: { schemaVersion: 1, appName: 'ae64max', boardIdHex: maxBoard.boardIdHex, profileIndex: 0, profileName: 'P1' } }]), ctx: maxCtx },
      { label: 'foreign board (pro stored, max connected) (K1)', raw: wrap([validPro]), ctx: maxCtx },
      { label: 'foreign board (max stored, pro connected) (K1)', raw: wrap([validMax]), ctx: proCtx },
      { label: 'envelope board mismatch with payload (pro ctx)', raw: wrap([{ ...validMax, board: proBoard.boardIdHex }]), ctx: proCtx },
      { label: 'envelope board mismatch with ctx while payload matches ctx (K1)', raw: wrap([{ ...validMax, board: proBoard.boardIdHex }]), ctx: maxCtx },
      { label: 'missing id', raw: wrap([{ ...validMax, id: undefined }]), ctx: maxCtx },
      { label: 'missing open', raw: wrap([{ ...validMax, open: undefined }]), ctx: maxCtx },
      { label: 'missing board', raw: wrap([{ ...validMax, board: undefined }]), ctx: maxCtx },
      { label: 'missing at', raw: wrap([{ ...validMax, at: undefined }]), ctx: maxCtx },
      { label: 'missing what', raw: wrap([{ ...validMax, what: undefined }]), ctx: maxCtx },
      { label: 'missing homeMode', raw: wrap([{ ...validMax, homeMode: undefined }]), ctx: maxCtx },
      { label: 'missing payload', raw: wrap([{ ...validMax, payload: undefined }]), ctx: maxCtx },
      { label: 'extra unknown entry key (K4)', raw: wrap([{ ...validMax, extra: true }]), ctx: maxCtx },
      { label: 'invalid what', raw: wrap([{ ...validMax, what: 'other' }]), ctx: maxCtx },
      { label: 'invalid homeMode (K3)', raw: wrap([{ ...validMax, homeMode: 2 }]), ctx: maxCtx },
      { label: 'bad timestamp (K8)', raw: wrap([{ ...validMax, at: 'not-a-date' }]), ctx: maxCtx },
      { label: 'control char in timestamp (K8)', raw: wrap([{ ...validMax, at: '2026-12-25T10:00:00Z\n' }]), ctx: maxCtx },
      { label: 'corrupt payload content (out-of-range rgbSleep)', raw: wrap([badContentEntry]), ctx: maxCtx },
    ];

    for (const c of cases) {
      localStorage.setItem(KEPT_COPY_KEY, c.raw);
      expect(readKeptCopies(c.ctx), c.label).toEqual([]);
      expect(parseKeptCopies(c.raw, c.ctx), c.label).toEqual([]);
      expect(localStorage.getItem(KEPT_COPY_KEY), `${c.label}: raw value modified`).toBe(c.raw);
    }
  });

  it('never throws when localStorage throws on setItem or getItem', async () => {
    const { board, ctx } = await sampleBoard('max');
    const copy = buildKeptCopy(board, 'restore', 0);

    const throwingWriter = {
      getItem: () => null,
      setItem: () => { throw new DOMException('QuotaExceededError', 'QuotaExceededError'); },
    };
    expect(storeCopy(copy, undefined, throwingWriter)).toEqual({ ok: false });

    const throwingReader = { getItem: () => { throw new Error('SecurityError'); } };
    expect(readKeptCopies(ctx, throwingReader)).toEqual([]);
  });

  it('appSettings export, import and reset leave ae64.beforeWrite untouched (NOT_EXPORTED)', async () => {
    const { board, ctx } = await sampleBoard('max');
    const copy = buildKeptCopy(board, 'restore', 1, new Date('2026-12-25T14:20:00.000Z'));
    expect(storeCopy(copy).ok).toBe(true);
    const rawBefore = localStorage.getItem(KEPT_COPY_KEY)!;
    localStorage.setItem('ae64.theme', 'light');

    // 1. Registered in NOT_EXPORTED
    expect(NOT_EXPORTED).toContain(KEPT_COPY_KEY);

    // 2. Export excludes ae64.beforeWrite
    const exported = buildExport(new Date('2026-12-25T14:25:00.000Z'));
    const parsedExport = JSON.parse(exported.json) as { data: Record<string, string> };
    expect(parsedExport.data['ae64.theme']).toBe('light');
    expect(parsedExport.data[KEPT_COPY_KEY]).toBeUndefined();

    // 3. Import refuses a file trying to inject ae64.beforeWrite
    const badImportJson = JSON.stringify({
      app: 'ae64-control',
      version: '0.9.0',
      savedAt: '2026-12-25T14:25:00.000Z',
      data: { 'ae64.theme': 'light', [KEPT_COPY_KEY]: '{}' },
    });
    expect(parseImport(badImportJson, badImportJson.length)).toEqual({ ok: false, error: 'errKeys', keys: KEPT_COPY_KEY });

    // 4. Reset excludes ae64.beforeWrite and preserves it verbatim while clearing normal settings
    expect(resetKeys()).not.toContain(KEPT_COPY_KEY);
    expect(resetKeys()).toContain('ae64.theme');
    const reloadSpy = vi.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    await useAppSettings().applyAndReload('reset');
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('ae64.theme')).toBeNull();
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe(rawBefore);
    const after = readKeptCopies(ctx);
    expect(after).toHaveLength(1);
    expect(diffSection('settings', null, board, board, ctx)).toEqual([]);
  });
});
