// Tests for QOL-2 step 2B1 (`src/lib/keptCopy.ts`) and `NOT_EXPORTED` integration in `src/data/appSettings.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  KEPT_COPY_KEY, boardFingerprint, buildKeptCopy, parseKeptCopy, readKeptCopy, writeKeptCopy,
} from '../src/lib/keptCopy';
import { BACKUP_MAX_BYTES } from '../src/lib/boardBackup';
import {
  NOT_EXPORTED, buildExport, pageReload, parseImport, resetKeys, useAppSettings,
} from '../src/data/appSettings';
import { diffSection } from '../src/lib/boardPlan';
import { PHYSICAL_KEYS } from '../src/protocol';
import { BoardRunMock } from './helpers/boardRunMock';

async function sampleBoard(seed: 'max' | 'pro' = 'max') {
  const mock = new BoardRunMock({ seed, keymapBanks: true });
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  const board = mock.snapshotBoard('ram', 0);
  const ctx = mock.snapshotContext();
  await mock.close();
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

describe('B1: keptCopy build / write / read / parse', () => {
  it('round trips restore and copy records with homeMode 0 and 1, keeping newest only', async () => {
    const { board, ctx } = await sampleBoard('max');

    const copy1 = buildKeptCopy(board, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    expect(copy1.v).toBe(1);
    expect(copy1.what).toBe('restore');
    expect(copy1.homeMode).toBe(0);
    expect(copy1.board).toBe(board.boardIdHex.toLowerCase());
    expect(writeKeptCopy(copy1)).toBe(true);

    const got1 = readKeptCopy(ctx);
    expect(got1).not.toBeNull();
    expect(got1!.what).toBe('restore');
    expect(got1!.homeMode).toBe(0);
    expect(got1!.at).toBe('2026-12-25T10:00:00.000Z');
    expect(got1!.source.profiles).toHaveLength(4);
    expect(got1!.source.settings?.systemMode).toBe(0);

    // Second write replaces the first (one per browser, newest only)
    const copy2 = buildKeptCopy(board, 'copy', 1, new Date('2026-12-25T12:30:00.000Z'));
    expect(writeKeptCopy(copy2)).toBe(true);
    const got2 = readKeptCopy(ctx);
    expect(got2).not.toBeNull();
    expect(got2!.what).toBe('copy');
    expect(got2!.homeMode).toBe(1);
    expect(got2!.at).toBe('2026-12-25T12:30:00.000Z');
  });

  it('boardFingerprint ignores timestamp and systemMode, and changes on any board data edit', async () => {
    const { board } = await sampleBoard('max');
    const fpBase = boardFingerprint(board);

    // Only systemMode differs -> same fingerprint
    const modeDiff = structuredClone(board);
    modeDiff.settings.systemMode = 1;
    expect(boardFingerprint(modeDiff)).toBe(fpBase);

    // Animated non-custom LED RGB frame ticks -> same fingerprint; custom LED change -> different fingerprint
    const animDiff = structuredClone(board);
    const nonCustomIdx = animDiff.profiles[0].lighting[0].leds.findIndex((l) => !l.custom);
    expect(nonCustomIdx).toBeGreaterThanOrEqual(0);
    animDiff.profiles[0].lighting[0].leds[nonCustomIdx] = { r: 12, g: 34, b: 56, custom: false };
    expect(boardFingerprint(animDiff)).toBe(fpBase);
    animDiff.profiles[0].lighting[0].leds[nonCustomIdx] = { r: 12, g: 34, b: 56, custom: true };
    expect(boardFingerprint(animDiff)).not.toBe(fpBase);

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

  it('rejects damaged, foreign-board, newer, or invalid kept copies and leaves raw localStorage untouched', async () => {
    const { board: maxBoard, ctx: maxCtx } = await sampleBoard('max');
    const { board: proBoard, ctx: proCtx } = await sampleBoard('pro');
    const validMax = buildKeptCopy(maxBoard, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));
    const validPro = buildKeptCopy(proBoard, 'restore', 0, new Date('2026-12-25T10:00:00.000Z'));

    const cases: { label: string; raw: string; ctx: typeof maxCtx }[] = [
      { label: 'broken JSON', raw: '{not-json', ctx: maxCtx },
      { label: 'non-object JSON', raw: '[1, 2, 3]', ctx: maxCtx },
      { label: 'newer envelope v=2', raw: JSON.stringify({ ...validMax, v: 2 }), ctx: maxCtx },
      { label: 'newer payload schemaVersion=3', raw: JSON.stringify({ ...validMax, payload: { ...validMax.payload, schemaVersion: 3 } }), ctx: maxCtx },
      { label: 'v1 payload instead of v2', raw: JSON.stringify({ ...validMax, payload: { schemaVersion: 1, appName: 'ae64max', boardIdHex: maxBoard.boardIdHex, profileIndex: 0, profileName: 'P1' } }), ctx: maxCtx },
      { label: 'foreign board (pro stored, max connected)', raw: JSON.stringify(validPro), ctx: maxCtx },
      { label: 'foreign board (max stored, pro connected)', raw: JSON.stringify(validMax), ctx: proCtx },
      { label: 'envelope board mismatch with payload (pro ctx)', raw: JSON.stringify({ ...validMax, board: proBoard.boardIdHex }), ctx: proCtx },
      { label: 'envelope board mismatch with ctx while payload matches ctx (k-board)', raw: JSON.stringify({ ...validMax, board: proBoard.boardIdHex }), ctx: maxCtx },
      { label: 'oversized valid JSON padded past limit (k-size)', raw: JSON.stringify(validMax) + ' '.repeat(BACKUP_MAX_BYTES + 4096), ctx: maxCtx },
      { label: 'missing v', raw: JSON.stringify({ ...validMax, v: undefined }), ctx: maxCtx },
      { label: 'missing board', raw: JSON.stringify({ ...validMax, board: undefined }), ctx: maxCtx },
      { label: 'missing at', raw: JSON.stringify({ ...validMax, at: undefined }), ctx: maxCtx },
      { label: 'missing what', raw: JSON.stringify({ ...validMax, what: undefined }), ctx: maxCtx },
      { label: 'missing homeMode', raw: JSON.stringify({ ...validMax, homeMode: undefined }), ctx: maxCtx },
      { label: 'missing payload', raw: JSON.stringify({ ...validMax, payload: undefined }), ctx: maxCtx },
      { label: 'extra unknown envelope key', raw: JSON.stringify({ ...validMax, extra: true }), ctx: maxCtx },
      { label: 'invalid what', raw: JSON.stringify({ ...validMax, what: 'other' }), ctx: maxCtx },
      { label: 'invalid homeMode', raw: JSON.stringify({ ...validMax, homeMode: 2 }), ctx: maxCtx },
      { label: 'bad timestamp', raw: JSON.stringify({ ...validMax, at: 'not-a-date' }), ctx: maxCtx },
      { label: 'control char in timestamp', raw: JSON.stringify({ ...validMax, at: '2026-12-25T10:00:00Z\n' }), ctx: maxCtx },
      {
        label: 'corrupt payload content (out-of-range rgbSleep)',
        raw: JSON.stringify({ ...validMax, payload: { ...validMax.payload, settings: { ...validMax.payload.settings, rgbSleep: -1 } } }),
        ctx: maxCtx,
      },
    ];

    for (const c of cases) {
      localStorage.setItem(KEPT_COPY_KEY, c.raw);
      expect(readKeptCopy(c.ctx), c.label).toBeNull();
      expect(parseKeptCopy(c.raw, c.ctx), c.label).toBeNull();
      // Raw storage value MUST remain untouched!
      expect(localStorage.getItem(KEPT_COPY_KEY), `${c.label}: raw value modified`).toBe(c.raw);
    }
  });

  it('never throws when localStorage throws on setItem or getItem', async () => {
    const { board, ctx } = await sampleBoard('max');
    const copy = buildKeptCopy(board, 'restore', 0);

    const throwingWriter = { setItem: () => { throw new DOMException('QuotaExceededError', 'QuotaExceededError'); } };
    expect(writeKeptCopy(copy, throwingWriter)).toBe(false);

    const throwingReader = { getItem: () => { throw new Error('SecurityError'); } };
    expect(readKeptCopy(ctx, throwingReader)).toBeNull();
  });

  it('appSettings export, import and reset leave ae64.beforeWrite untouched (NOT_EXPORTED)', async () => {
    const { board, ctx } = await sampleBoard('max');
    const copy = buildKeptCopy(board, 'restore', 1, new Date('2026-12-25T14:20:00.000Z'));
    expect(writeKeptCopy(copy)).toBe(true);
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
    const after = readKeptCopy(ctx);
    expect(after).not.toBeNull();
    expect(diffSection('settings', null, board, board, ctx)).toEqual([]);
  });
});
