// Tests for QOL-2 step 2B1 + S1/S1b/D1/D3 (`src/lib/keptCopy.ts`) and `NOT_EXPORTED` integration in `src/data/appSettings.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  KEPT_COPY_KEY, MAX_KEPT_RAW_BYTES, boardFingerprint, buildKeptCopy, closeCopy,
  parseKeptCopies, readKeptCopies, replaceCopy, storeCopy, undoStoreCopy,
} from '../src/lib/keptCopy';
import type { KeptCopyRecord } from '../src/lib/keptCopy';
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

  it('protects the oldest open copy per board, keeps at most 1 extra per board, and enforces newest-only on closeCopy (D3)', async () => {
    const { board, ctx } = await sampleBoard('max');

    const c1 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const c2 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:05:00.000Z'));
    const c3 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:10:00.000Z'));

    expect(storeCopy(c1).ok).toBe(true);
    // c1 is open -> protected! c2 sits beside c1.
    const s2 = storeCopy(c2);
    expect(s2.ok).toBe(true);
    if (s2.ok) expect(s2.displaced).toEqual([]);
    // Both open, newest first: [c2, c1]
    expect(readKeptCopies(ctx).map((c) => c.id)).toEqual([c2.id, c1.id]);

    // c3 replaces unprotected c2, never protected oldest open c1!
    const s3 = storeCopy(c3);
    expect(s3.ok).toBe(true);
    if (s3.ok) expect(s3.displaced.map((d) => d.id)).toEqual([c2.id]);
    expect(readKeptCopies(ctx).map((c) => c.id)).toEqual([c3.id, c1.id]);

    // Close c3 -> open c1 comes BEFORE closed c3!
    expect(closeCopy(c3.id)).toBe(true);
    const afterClose3 = readKeptCopies(ctx);
    expect(afterClose3.map((c) => [c.id, c.open])).toEqual([[c1.id, true], [c3.id, false]]);

    // D3: now close c1 too -> two closed copies for this board -> newest closed (c3) stays, older closed (c1) is dropped!
    expect(closeCopy(c1.id)).toBe(true);
    const afterClose1 = readKeptCopies(ctx);
    expect(afterClose1.map((c) => [c.id, c.open])).toEqual([[c3.id, false]]);
  });

  it('enforces max 3 copies globally: drops oldest closed first, then oldest unprotected, refuses if all 3 are protected', async () => {
    const b1 = await sampleBoard('max');
    const b2 = await sampleBoard('pro');
    const b3 = await sampleBoard('max', '33333333');
    const b4 = await sampleBoard('max', '44444444');
    const storedIds = () => (JSON.parse(localStorage.getItem(KEPT_COPY_KEY)!) as { copies: KeptCopyRecord[] }).copies.map((c) => c.id);

    // Fill 3 slots: b1 closed (oldest), b2 open (protected), b2 open (unprotected)
    const c1 = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const c2a = buildKeptCopy(b2.board, 'restore', 0, new Date('2026-12-25T10:01:00.000Z'));
    const c2b = buildKeptCopy(b2.board, 'restore', 0, new Date('2026-12-25T10:02:00.000Z'));
    expect(storeCopy(c1).ok).toBe(true);
    expect(closeCopy(c1.id)).toBe(true);
    expect(storeCopy(c2a).ok).toBe(true);
    expect(storeCopy(c2b).ok).toBe(true);

    // Adding b3 drops oldest closed (c1) first!
    const c3 = buildKeptCopy(b3.board, 'restore', 0, new Date('2026-12-25T10:03:00.000Z'));
    const s3 = storeCopy(c3);
    expect(s3.ok).toBe(true);
    if (s3.ok) expect(s3.displaced.map((d) => d.id)).toEqual([c1.id]);
    expect(readKeptCopies(b1.ctx)).toEqual([]);
    expect(readKeptCopies(b2.ctx).map((c) => c.id)).toEqual([c2b.id, c2a.id]);
    expect(storedIds()).toEqual([c2a.id, c2b.id, c3.id]);

    // Adding b4 drops oldest unprotected (c2b) next, keeping protected c2a and c3!
    const c4 = buildKeptCopy(b4.board, 'restore', 0, new Date('2026-12-25T10:04:00.000Z'));
    const s4 = storeCopy(c4);
    expect(s4.ok).toBe(true);
    if (s4.ok) expect(s4.displaced.map((d) => d.id)).toEqual([c2b.id]);
    expect(readKeptCopies(b2.ctx).map((c) => c.id)).toEqual([c2a.id]);
    expect(storedIds()).toEqual([c2a.id, c3.id, c4.id]);

    // Now all 3 slots hold protected open copies (b2, b3, b4): adding b1 MUST fail without modifying storage!
    const rawBefore = localStorage.getItem(KEPT_COPY_KEY);
    const c1New = buildKeptCopy(b1.board, 'restore', 0, new Date('2026-12-25T10:05:00.000Z'));
    expect(storeCopy(c1New)).toEqual({ ok: false });
    expect(localStorage.getItem(KEPT_COPY_KEY)).toBe(rawBefore);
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
      { label: 'oversized valid JSON padded past limit (K7)', raw: wrap([validMax]) + ' '.repeat(MAX_KEPT_RAW_BYTES + 1024), ctx: maxCtx },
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
    expect(storeCopy(copy, throwingWriter)).toEqual({ ok: false });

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
