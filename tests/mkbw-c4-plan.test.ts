// MKB-W phase C4b — pure restore planning, `mkb-backup/1` schema validation & READ-REPLY re-encoding,
// §14.18 identity mismatch order, Plan A/B / Phase 1 / RGB sleep builders, never-written & WR4 file
// pre-checks, post-restore compare exceptions, journal-entry source normalization, and BaseTransport
// `writeLedPage` + `seenCodesSnapshot`.
// Covers DESIGN v6.44 §14.5, §14.8, §14.12, §14.13, §14.18, and §16.3 RG7.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import {
  BaseTransport, FAMILY, GENERIC_ROWS, LAYER_COUNT, LED_MATRIX_COLS, LED_MATRIX_ROWS, LED_RECORDS_PER_PACKET,
  PALETTE_SIZE, SAVE_GROUP, UnsafeCommandError, WriteNotAllowedError, buildGenericLayout, createGenericMock,
} from '../src/protocol';
import type {
  AdvancedRecord, LedRecord, LightingAreas, LightingBase, PaletteEntry, Performance, PhysicalKey,
} from '../src/protocol';
import { WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import type { GenericMockOptions, WriteMockName } from '../src/protocol/mockGeneric';
import {
  encodeClearAdvanced, encodeColors, encodeDks, encodeLightingBase, encodeMpt, encodePalette,
  encodePerformance, encodeRappySnappyPair, encodeSocdPair, le16, storedProfileName,
} from '../src/protocol/codec';
import { checkGenericWrite, createGenericFacts } from '../src/protocol/genericWrite';
import type { GenericFacts, WriteKind } from '../src/protocol/genericWrite';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { useDeviceStore } from '../src/stores/device';
import { useMkbwStore } from '../src/stores/mkbw';
import type { MkbwBackup, MkbwBackupLightingArea, MkbwHexRecord, MkbwJournalEntry } from '../src/stores/mkbw';
import {
  buildPhase1, buildPhaseFrames, buildPlanA, buildPlanB, buildRestoreSource, buildRgbSleep,
  compareAfterRestore, findNeverWritten, identityFromBackup, identityMismatch, journalBeforeUsable,
  normalizeBackupSource, normalizeJournalSource, precheckFile, pruneSourceLedPages, restoreLimitKey,
  validateBackupFile,
} from '../src/lib/mkbwRestore';
import type { JournalSourceContext, RestoreIdentity, RestoreProfileData } from '../src/lib/mkbwRestore';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];
const ALL_KIND_SET: ReadonlySet<WriteKind> = new Set(ALL_KINDS);

const hex2 = (b: number): string => (b & 0xff).toString(16).padStart(2, '0');
const toHex = (bytes: ArrayLike<number>, maxLen?: number): string => {
  const n = maxLen !== undefined ? Math.min(bytes.length, maxLen) : bytes.length;
  return Array.from({ length: n }, (_, i) => hex2(bytes[i])).join(' ');
};

function advReplyLen(rec: AdvancedRecord): number {
  switch (rec.type) {
    case 'NONE': return 5;
    case 'DKS': return 21;
    case 'MPT': return 17;
    case 'MT': return 11;
    case 'TGL': return 9;
    case 'END': return 11;
    case 'SOCD': return 14;
    case 'RS': return 13;
    case 'UNKNOWN': return 5 + rec.raw.length;
  }
}

/**
 * Pure transport-only read mirroring `readProfileBackupFromTransport` in `stores/mkbw.ts`,
 * returning a realistic `MkbwBackup`, layout `PhysicalKey[]`, and populated `GenericFacts` without Pinia.
 */
async function readMockBackup(name: WriteMockName, opts: GenericMockOptions = {}): Promise<{
  mock: ReturnType<typeof createGenericMock>;
  backup: MkbwBackup;
  keys: PhysicalKey[];
  facts: GenericFacts;
  areas: LightingAreas;
}> {
  const mock = createGenericMock(name, { latencyMs: 0, ...opts });
  const info = await mock.getDeviceInfo();
  const protocol = await mock.getProtocolVersion();
  mock.setSupport('generic');

  let lastReply: Uint8Array = new Uint8Array(0);
  let waiting = false;
  const off = mock.onPacketRaw((dir, bytes) => {
    if (dir === 'out') { waiting = true; lastReply = new Uint8Array(0); }
    else if (dir === 'in' && waiting && bytes.length > 0) { lastReply = Uint8Array.from(bytes); waiting = false; }
  });
  const cap = async <T>(fn: () => Promise<T>): Promise<{ value: T; raw: Uint8Array }> => {
    waiting = false;
    lastReply = new Uint8Array(0);
    const value = await fn();
    return { value, raw: lastReply };
  };

  try {
    const facts = createGenericFacts();
    facts.protocol = { ...protocol };

    const rawRows: ({ y: number; x: number; ratio: number }[] | null)[] = [];
    const layoutRowsHex: string[] = [];
    for (const r of GENERIC_ROWS) {
      const res = await cap(() => mock.getLayoutStyle(r));
      rawRows[r] = res.value;
      layoutRowsHex.push(toHex(res.raw, 63));
      facts.layoutRowsRead.add(r);
      for (let c = 0; c < Math.min(res.value.length, LED_MATRIX_COLS); c++) {
        if (res.value[c].ratio !== 0) facts.keyCells.add(`${r},${c}`);
      }
    }
    const layout = buildGenericLayout(rawRows);
    const keys = layout.keys;
    const rowsWithKeys = [...new Set(keys.map((k) => k.row))].sort((a, b) => a - b);

    const stepMm = await mock.getRtPrecision();
    const stepUm = stepMm > 0 ? Math.round(stepMm * 1000) : null;
    facts.stepUm = stepUm;

    const profileCount = await mock.getProfileCount();
    facts.profileCount = profileCount;
    const profilesValid = profileCount >= 1 && profileCount <= 4;
    let activeProfile = 0;
    if (profilesValid) {
      activeProfile = await mock.getActiveProfile();
      facts.activeProfile = activeProfile;
    }

    const rgbSleep = await mock.getRgbSleep();
    facts.rgbSleep = rgbSleep;

    const areas = await mock.getLightingAreas();
    facts.lightingAreas = structuredClone(areas);

    const areasOut: MkbwBackupLightingArea[] = [];
    const keymapOut: Record<string, Record<string, MkbwHexRecord<number>>> = {};
    const perfOut: Record<string, MkbwHexRecord<Performance>> = {};
    const advOut: Record<string, MkbwHexRecord<AdvancedRecord>> = {};
    let profileName: string | null = null;

    if (profilesValid) {
      if (!areas.truncated) {
        for (const sh of areas.shapes) {
          if (sh.id !== 0 && sh.id !== 1) continue;
          const bRead = await cap(() => mock.getLightingBase(sh.id));
          const pRead = await cap(() => mock.getPalette(sh.id));
          facts.lightBase.set(sh.id, { ...bRead.value });
          if (bRead.value.openMode !== 0) facts.openModes.set(sh.id, bRead.value.openMode);
          facts.palette.set(sh.id, pRead.value.map((e) => ({ ...e })));
          const entry: MkbwBackupLightingArea = {
            area: sh.id,
            base: { value: bRead.value, hex: toHex(bRead.raw, 10) },
            palette: { value: pRead.value, hex: toHex(pRead.raw, 4 + PALETTE_SIZE * 4) },
          };
          const isMatrix = sh.rows >= 2 && sh.rows <= LED_MATRIX_ROWS && sh.cols >= 1 && sh.cols <= LED_MATRIX_COLS;
          const count = mock.ledCount(sh.id);
          if (isMatrix && count > 0) {
            const totalPages = Math.ceil(count / LED_RECORDS_PER_PACKET);
            const pages: MkbwHexRecord<LedRecord[]>[] = [];
            for (let page = 0; page < totalPages; page++) {
              const lRead = await cap(() => mock.readLedMatrix(sh.id, [page]));
              const slice = lRead.value.slice(page * LED_RECORDS_PER_PACKET, (page + 1) * LED_RECORDS_PER_PACKET);
              facts.ledPages.set(`${sh.id},${page}`, slice.map((r) => ({ ...r })));
              pages.push({ value: slice, hex: toHex(lRead.raw, 64) });
            }
            entry.ledPages = pages;
          }
          areasOut.push(entry);
        }
      }

      for (let layer = 0; layer < LAYER_COUNT; layer++) {
        facts.keymapLayersRead.add(layer);
        const layerMap: Record<string, MkbwHexRecord<number>> = {};
        for (const row of rowsWithKeys) {
          const codes = await mock.getKeymapRow(layer, row);
          for (const k of keys.filter((x) => x.row === row)) {
            const code = codes[k.col] ?? 0;
            layerMap[`${k.row},${k.col}`] = { value: code, hex: toHex(le16(code)) };
            facts.keymap.set(`${layer},${k.row},${k.col}`, code);
            facts.seenCodes.add(code);
          }
        }
        keymapOut[String(layer)] = layerMap;
      }

      for (const k of keys) {
        const cell = `${k.row},${k.col}`;
        const pr = await cap(() => mock.getPerformance({ row: k.row, col: k.col }));
        perfOut[cell] = { value: pr.value, hex: toHex(pr.raw, 27) };
        facts.perf.set(cell, { ...pr.value });

        const ar = await cap(() => mock.getAdvanced({ row: k.row, col: k.col }));
        advOut[cell] = { value: ar.value, hex: toHex(ar.raw, advReplyLen(ar.value)) };
        facts.advanced.set(cell, structuredClone(ar.value));
      }

      profileName = await mock.getProfileName(activeProfile);
      facts.profileNames.set(activeProfile, profileName);
    }

    const backup: MkbwBackup = {
      schema: 'mkb-backup/1',
      buildVersion: '0.3.1',
      at: '2026-12-02T00:00:00.000Z',
      identity: {
        vendorId: mock.identity.vendorId,
        productId: mock.identity.productId,
        productName: mock.identity.productName,
        boardIdHex: info.boardIdHex.toLowerCase(),
        protocol: { ...protocol },
        firmware: info.firmware,
        stepUm,
        layoutRowsHex,
      },
      global: { rgbSleep, profileCount, activeProfile },
      lighting: { areas: areasOut },
      keymap: keymapOut,
      perf: perfOut,
      advanced: advOut,
      name: profileName,
    };
    return { mock, backup, keys, facts, areas };
  } finally {
    off();
  }
}

function emptyProfileData(profile: number | null = 0): RestoreProfileData {
  return {
    profile,
    select: null,
    profileNames: new Map(),
    lightBase: new Map(),
    palette: new Map(),
    ledPages: new Map(),
    keymap: new Map(),
    perf: new Map(),
    advanced: new Map(),
    rgbSleep: null,
  };
}

afterEach(() => {
  setLocale('vi');
  vi.restoreAllMocks();
  removeLocks();
  localStorage.clear();
});

// ========================================================================= 1. Schema validation

describe('validateBackupFile (DESIGN v6.44 §14.12 "Schema first")', () => {
  it.each(WRITE_MOCK_NAMES)('accepts a realistic backup read from write mock %s', async (mockName) => {
    const { backup } = await readMockBackup(mockName);
    const parsed = JSON.parse(JSON.stringify(backup)) as unknown;
    const res = validateBackupFile(parsed);
    expect(res.ok, res.ok ? '' : `unexpected failure at ${res.field}`).toBe(true);
    if (res.ok) {
      expect(res.backup).toEqual(backup);
    }
  });

  it('accepts real backups produced by mkbw.takeOptInBackup() on g75 (row 0, strip, short last LED page) and gmax', async () => {
    installLocks();
    for (const name of ['g75', 'gmax'] as const) {
      setActivePinia(createPinia());
      localStorage.clear();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock(name, { latencyMs: 0 });
      try {
        const { baseline } = await waitForAutoWrites(mkbw);
        const res = validateBackupFile(JSON.parse(JSON.stringify(baseline)));
        expect(res.ok, `${name} failed at ${res.ok ? '' : res.field}`).toBe(true);
        if (name === 'g75' && res.ok) {
          // Verify g75 last LED page has short value array (6 LEDs for 126 total) and strip omits ledPages
          expect(res.backup.lighting.areas[0].ledPages).toHaveLength(9);
          expect(res.backup.lighting.areas[0].ledPages![8].value).toHaveLength(6);
          expect(res.backup.lighting.areas[1].ledPages).toBeUndefined();
        }
      } finally {
        await device.disconnect({ flush: false });
      }
    }
  });

  it('accepts all 9 AdvancedRecord variants (NONE, DKS, MPT, MT, TGL, END, SOCD, RS, UNKNOWN) when hex matches re-encoded 06 01 reply', async () => {
    const { backup } = await readMockBackup('g60');
    const copy = structuredClone(backup);
    const cells = Object.keys(copy.advanced);
    const setAdv = (idx: number, rec: AdvancedRecord, replyBytes: number[]) => {
      const cell = cells[idx];
      const [r, c] = cell.split(',').map(Number);
      const patched = { ...rec, row: r, col: c } as AdvancedRecord;
      const bytes = [...replyBytes];
      bytes[2] = r;
      bytes[3] = c;
      copy.advanced[cell] = { value: patched, hex: toHex(bytes) };
    };

    setAdv(0, { mode: 0, row: 0, col: 0, type: 'NONE' }, [0x06, 0x01, 0, 0, 0]);
    setAdv(1, { mode: 1, row: 0, col: 0, type: 'DKS', keycodes: [4, 5, 0, 0], travels: [0xff, 0, 0, 0], deadzones: [1.5, 3.0] },
      [0x06, 0x01, 0, 0, 1, 4, 0, 5, 0, 0, 0, 0, 0, 0xff, 0, 0, 0, ...le16(1500), ...le16(3000)]);
    setAdv(2, { mode: 2, row: 0, col: 0, type: 'MPT', keycodes: [4, 5, 6], depths: [0.5, 1.0, 2.0] },
      [0x06, 0x01, 0, 0, 2, 4, 0, 5, 0, 6, 0, ...le16(500), ...le16(1000), ...le16(2000)]);
    setAdv(3, { mode: 3, row: 0, col: 0, type: 'MT', keycodes: [4, 5], time: 200 },
      [0x06, 0x01, 0, 0, 3, 4, 0, 5, 0, ...le16(200)]);
    setAdv(4, { mode: 4, row: 0, col: 0, type: 'TGL', keycode: 6, time: 150 },
      [0x06, 0x01, 0, 0, 4, 6, 0, ...le16(150)]);
    setAdv(5, { mode: 5, row: 0, col: 0, type: 'END', keycodes: [7, 8], delay: 40 },
      [0x06, 0x01, 0, 0, 5, 7, 0, 8, 0, ...le16(40)]);
    setAdv(6, { mode: 6, row: 0, col: 0, type: 'SOCD', pairedRow: 1, pairedCol: 1, keycodes: [4, 7], delay: 10, socdMode: 1 },
      [0x06, 0x01, 0, 0, 6, 1, 1, 4, 0, 7, 0, ...le16(10), 1]);
    setAdv(7, { mode: 7, row: 0, col: 0, type: 'RS', pairedRow: 1, pairedCol: 2, keycodes: [4, 7], delay: 5 },
      [0x06, 0x01, 0, 0, 7, 1, 2, 4, 0, 7, 0, ...le16(5)]);
    const raw59 = Array.from({ length: 59 }, (_, i) => i & 0xff);
    setAdv(8, { mode: 9, row: 0, col: 0, type: 'UNKNOWN', raw: raw59 },
      [0x06, 0x01, 0, 0, 9, ...raw59]);

    const res = validateBackupFile(copy);
    expect(res.ok, res.ok ? '' : res.field).toBe(true);
  });

  it('refuses each kind of bad field, range, type, or extra key with its exact field path', async () => {
    const { backup } = await readMockBackup('g75');
    const mutate = (fn: (b: Record<string, unknown>) => void) => {
      const clone = structuredClone(backup) as unknown as Record<string, unknown>;
      fn(clone);
      return validateBackupFile(clone);
    };

    expect(validateBackupFile(null)).toEqual({ ok: false, field: 'root' });
    expect(validateBackupFile([])).toEqual({ ok: false, field: 'root' });
    expect(mutate((b) => { b.schema = 'mkb-backup/3'; })).toEqual({ ok: false, field: 'schema' });
    expect(mutate((b) => { b.schema = 'mkb-backup/2'; })).toEqual({ ok: false, field: 'global.systemMode' });
    expect(mutate((b) => { b.extra = 1; })).toEqual({ ok: false, field: 'extra' });
    expect(mutate((b) => { b.buildVersion = ''; })).toEqual({ ok: false, field: 'buildVersion' });
    expect(mutate((b) => { b.at = 123; })).toEqual({ ok: false, field: 'at' });
    expect(mutate((b) => { b.name = 42; })).toEqual({ ok: false, field: 'name' });

    // identity checks (including stray serial refusal)
    expect(mutate((b) => { (b.identity as Record<string, unknown>).serial = '1122'; }))
      .toEqual({ ok: false, field: 'identity.serial' });
    expect(mutate((b) => { (b.identity as Record<string, unknown>).vendorId = 0x10000; }))
      .toEqual({ ok: false, field: 'identity.vendorId' });
    expect(mutate((b) => { (b.identity as Record<string, unknown>).productId = -1; }))
      .toEqual({ ok: false, field: 'identity.productId' });
    expect(mutate((b) => { (b.identity as Record<string, unknown>).boardIdHex = '0x00F00002'; }))
      .toEqual({ ok: false, field: 'identity.boardIdHex' });
    expect(mutate((b) => { (b.identity as Record<string, unknown>).boardIdHex = '00f0002'; }))
      .toEqual({ ok: false, field: 'identity.boardIdHex' });
    expect(mutate((b) => { ((b.identity as Record<string, unknown>).protocol as Record<string, unknown>).software = 256; }))
      .toEqual({ ok: false, field: 'identity.protocol.software' });
    expect(mutate((b) => { (b.identity as Record<string, unknown>).stepUm = 0; }))
      .toEqual({ ok: false, field: 'identity.stepUm' });
    expect(mutate((b) => { ((b.identity as Record<string, unknown>).layoutRowsHex as string[]).pop(); }))
      .toEqual({ ok: false, field: 'identity.layoutRowsHex' });
    expect(mutate((b) => { ((b.identity as Record<string, unknown>).layoutRowsHex as string[])[2] = '03 05 02'; }))
      .toEqual({ ok: false, field: 'identity.layoutRowsHex[2]' });
    expect(mutate((b) => {
      const rows = (b.identity as Record<string, unknown>).layoutRowsHex as string[];
      rows[1] = rows[0]; // row byte 0 in slot 1
    })).toEqual({ ok: false, field: 'identity.layoutRowsHex[1]' });

    // global checks
    expect(mutate((b) => { (b.global as Record<string, unknown>).rgbSleep = 70000; }))
      .toEqual({ ok: false, field: 'global.rgbSleep' });
    expect(mutate((b) => { (b.global as Record<string, unknown>).profileCount = 256; }))
      .toEqual({ ok: false, field: 'global.profileCount' });
    expect(mutate((b) => { (b.global as Record<string, unknown>).activeProfile = 4; }))
      .toEqual({ ok: false, field: 'global.activeProfile' });

    // lighting checks
    expect(mutate((b) => {
      const areas = (b.lighting as { areas: MkbwBackupLightingArea[] }).areas;
      areas[0].base.value.open = !areas[0].base.value.open;
    })).toEqual({ ok: false, field: 'lighting.areas[0].base.value.open' });
    expect(mutate((b) => {
      const areas = (b.lighting as { areas: MkbwBackupLightingArea[] }).areas;
      areas[0].base.value.area = 1;
    })).toEqual({ ok: false, field: 'lighting.areas[0].base.value.area' });
    expect(mutate((b) => {
      const areas = (b.lighting as { areas: MkbwBackupLightingArea[] }).areas;
      areas.push(structuredClone(areas[0]));
    })).toEqual({ ok: false, field: 'lighting.areas[2].area' });
    expect(mutate((b) => {
      const areas = (b.lighting as { areas: MkbwBackupLightingArea[] }).areas;
      areas[0].palette.value.pop();
    })).toEqual({ ok: false, field: 'lighting.areas[0].palette.value' });
    expect(mutate((b) => {
      const areas = (b.lighting as { areas: MkbwBackupLightingArea[] }).areas;
      areas[0].ledPages![0].value.pop(); // non-last page cannot be short
    })).toEqual({ ok: false, field: 'lighting.areas[0].ledPages[0].value' });
    expect(mutate((b) => {
      const areas = (b.lighting as { areas: MkbwBackupLightingArea[] }).areas;
      areas[0].ledPages = []; // ledPages array cannot be empty when present
    })).toEqual({ ok: false, field: 'lighting.areas[0].ledPages' });
    expect(mutate((b) => {
      const areas = (b.lighting as { areas: MkbwBackupLightingArea[] }).areas;
      areas[0].ledPages![8].value = []; // last page cannot be empty
    })).toEqual({ ok: false, field: 'lighting.areas[0].ledPages[8].value' });

    // keymap checks
    expect(mutate((b) => {
      (b.keymap as Record<string, unknown>)['4'] = {};
    })).toEqual({ ok: false, field: 'keymap[4]' });
    expect(mutate((b) => {
      ((b.keymap as Record<string, Record<string, unknown>>)['0'])['6,0'] = { value: 4, hex: '04 00' };
    })).toEqual({ ok: false, field: 'keymap[0][6,0]' });
    expect(mutate((b) => {
      const km0 = (b.keymap as Record<string, Record<string, MkbwHexRecord<number>>>)['0'];
      const cell = Object.keys(km0)[0];
      km0[cell].value = 0x10000;
    })).toEqual({ ok: false, field: `keymap[0][${Object.keys(backup.keymap['0'])[0]}].value` });

    // perf checks
    const firstPerfCell = Object.keys(backup.perf)[0];
    expect(mutate((b) => {
      (b.perf as Record<string, MkbwHexRecord<Performance>>)[firstPerfCell].value.mode = 3 as 0;
    })).toEqual({ ok: false, field: `perf[${firstPerfCell}].value.mode` });
    expect(mutate((b) => {
      (b.perf as Record<string, MkbwHexRecord<Performance>>)[firstPerfCell].value.normalPress = 1.5004;
    })).toEqual({ ok: false, field: `perf[${firstPerfCell}].value.normalPress` });
    expect(mutate((b) => {
      (b.perf as Record<string, MkbwHexRecord<Performance>>)[firstPerfCell].value.axisRangeMax = -1;
    })).toEqual({ ok: false, field: `perf[${firstPerfCell}].value.axisRangeMax` });

    // advanced checks
    const firstAdvCell = Object.keys(backup.advanced)[0];
    expect(mutate((b) => {
      (b.advanced as Record<string, MkbwHexRecord<AdvancedRecord>>)[firstAdvCell].value = {
        mode: 1, row: 0, col: 0, type: 'NONE',
      } as unknown as AdvancedRecord;
    })).toEqual({ ok: false, field: `advanced[${firstAdvCell}].value.mode` });
    expect(mutate((b) => {
      const [r, c] = firstAdvCell.split(',').map(Number);
      (b.advanced as Record<string, MkbwHexRecord<AdvancedRecord>>)[firstAdvCell].value = {
        mode: 0, row: r, col: (c + 1) % 20, type: 'NONE',
      };
    })).toEqual({ ok: false, field: `advanced[${firstAdvCell}].value.col` });
    expect(mutate((b) => {
      const [r, c] = firstAdvCell.split(',').map(Number);
      (b.advanced as Record<string, MkbwHexRecord<AdvancedRecord>>)[firstAdvCell].value = {
        mode: 7, row: r, col: c, type: 'UNKNOWN', raw: [],
      };
    })).toEqual({ ok: false, field: `advanced[${firstAdvCell}].value.mode` });
  });

  it('refuses every record kind whose stored hex does not match re-encoded READ-REPLY bytes', async () => {
    const { backup } = await readMockBackup('g75');
    const flipLastByte = (hex: string): string => {
      const parts = hex.split(' ');
      parts[parts.length - 1] = hex2((parseInt(parts[parts.length - 1], 16) ^ 0x01));
      return parts.join(' ');
    };
    const mutate = (fn: (b: MkbwBackup) => void) => {
      const clone = structuredClone(backup);
      fn(clone);
      return validateBackupFile(clone);
    };

    expect(mutate((b) => { b.lighting.areas[0].base.hex = flipLastByte(b.lighting.areas[0].base.hex); }))
      .toEqual({ ok: false, field: 'lighting.areas[0].base.hex' });
    expect(mutate((b) => { b.lighting.areas[0].palette.hex = flipLastByte(b.lighting.areas[0].palette.hex); }))
      .toEqual({ ok: false, field: 'lighting.areas[0].palette.hex' });
    expect(mutate((b) => { b.lighting.areas[0].ledPages![0].hex = flipLastByte(b.lighting.areas[0].ledPages![0].hex); }))
      .toEqual({ ok: false, field: 'lighting.areas[0].ledPages[0].hex' });
    // Tamper trailing padding byte on the short last LED page (page 8, only 6 valid LEDs)
    expect(mutate((b) => { b.lighting.areas[0].ledPages![8].hex = flipLastByte(b.lighting.areas[0].ledPages![8].hex); }))
      .toEqual({ ok: false, field: 'lighting.areas[0].ledPages[8].hex' });

    const kmCell = Object.keys(backup.keymap['0'])[0];
    expect(mutate((b) => { b.keymap['0'][kmCell].hex = flipLastByte(b.keymap['0'][kmCell].hex); }))
      .toEqual({ ok: false, field: `keymap[0][${kmCell}].hex` });
    // Uppercase hex also refused because re-encoded hex is lowercase
    expect(mutate((b) => { b.keymap['0'][kmCell].hex = 'FF 00'; b.keymap['0'][kmCell].value = 0x00ff; }))
      .toEqual({ ok: false, field: `keymap[0][${kmCell}].hex` });

    const perfCell = Object.keys(backup.perf)[0];
    expect(mutate((b) => { b.perf[perfCell].hex = flipLastByte(b.perf[perfCell].hex); }))
      .toEqual({ ok: false, field: `perf[${perfCell}].hex` });

    const advCell = Object.keys(backup.advanced)[0];
    expect(mutate((b) => { b.advanced[advCell].hex = flipLastByte(b.advanced[advCell].hex); }))
      .toEqual({ ok: false, field: `advanced[${advCell}].hex` });
    // Decoded field edited without updating hex
    expect(mutate((b) => { b.perf[perfCell].value.normalPress = 1.111; }))
      .toEqual({ ok: false, field: `perf[${perfCell}].hex` });
  });
});

// ========================================================================= 2. Identity mismatch (§14.18 order)

describe('identityMismatch (DESIGN §14.12, §14.18 order, no serial)', () => {
  it('returns null when identical (case-insensitive board/layout hex) and enforces exact 5-step priority order', async () => {
    const { backup: b60 } = await readMockBackup('g60');
    const { backup: b75 } = await readMockBackup('g75');
    const id60 = identityFromBackup(b60);
    const id75 = identityFromBackup(b75);

    // Same identity (even with uppercase boardIdHex) -> null
    expect(identityMismatch(id60, { ...id60, boardIdHex: id60.boardIdHex.toUpperCase() })).toBeNull();

    // Different serial on same model -> still null (serial is never in RestoreIdentity or compared)
    const { backup: b60OtherSerial } = await readMockBackup('g60', { quirks: { serial: 'aabbccddeeff001122334455' } });
    expect(identityMismatch(id60, identityFromBackup(b60OtherSerial))).toBeNull();

    // All 5 differ: 1) VID:PID wins first
    const allDiff: RestoreIdentity = {
      vendorId: id75.vendorId,
      productId: id75.productId,
      boardIdHex: id75.boardIdHex,
      protocol: { main: 1, sub: 2, hardware: 1, software: 9 },
      layoutRowsHex: id75.layoutRowsHex,
      profileCount: 6,
    };
    const m1 = identityMismatch(id60, allDiff);
    expect(m1).toEqual({
      key: 'mkbw.restore.mismatchVidPid',
      params: { source: '1CA6:F001', keyboard: '38A6:F002' },
    });
    setLocale('vi');
    expect(tr(m1!.key, m1!.params)).toBe('Không khôi phục được: bản sao lưu của bàn phím khác (1CA6:F001, bàn phím này là 38A6:F002).');
    setLocale('en');
    expect(tr(m1!.key, m1!.params)).toBe('Cannot restore: the backup is from another keyboard (1CA6:F001; this one is 38A6:F002).');

    // 2) Match VID:PID -> board wins next
    const diffFromBoard: RestoreIdentity = { ...allDiff, vendorId: id60.vendorId, productId: id60.productId };
    expect(identityMismatch(id60, diffFromBoard)).toEqual({
      key: 'mkbw.restore.mismatchBoard',
      params: { source: '00F00001', keyboard: '00F00002' },
    });

    // 3) Match board -> protocol (all 4 parts, including hardware & software) wins next
    const diffFromProto: RestoreIdentity = { ...diffFromBoard, boardIdHex: id60.boardIdHex };
    expect(identityMismatch(id60, diffFromProto)).toEqual({
      key: 'mkbw.restore.mismatchProtocol',
      params: { source: '1.3.0.0', keyboard: '1.2.1.9' },
    });
    // Even 4th part alone triggers mismatchProtocol (kills MW7-1 / partial protocol compare)
    expect(identityMismatch(id60, { ...id60, protocol: { ...id60.protocol, software: id60.protocol.software + 1 } })).toEqual({
      key: 'mkbw.restore.mismatchProtocol',
      params: { source: '1.3.0.0', keyboard: '1.3.0.1' },
    });

    // 4) Match protocol -> layout rows win next
    const diffFromLayout: RestoreIdentity = { ...diffFromProto, protocol: { ...id60.protocol } };
    expect(identityMismatch(id60, diffFromLayout)).toEqual({
      key: 'mkbw.restore.mismatchLayout',
      params: {},
    });

    // 5) Match layout -> profile count wins last
    const diffOnlyProfiles: RestoreIdentity = { ...diffFromLayout, layoutRowsHex: [...id60.layoutRowsHex] };
    expect(identityMismatch(id60, diffOnlyProfiles)).toEqual({
      key: 'mkbw.restore.mismatchProfiles',
      params: { source: 4, keyboard: 6 },
    });
  });
});

// ========================================================================= 3. Plan builders

describe('plan builders: Phase 1, Plan A, Plan B, RGB sleep, RestoreSource & phase frames', () => {
  it('buildPhase1 returns null when sourceProfile is null or already active, else emits 02 03 02 with 1-based label', () => {
    expect(buildPhase1(null, 0)).toBeNull();
    expect(buildPhase1(2, 2)).toBeNull();

    setLocale('vi');
    const jobVi = buildPhase1(2, 0);
    expect(jobVi).not.toBeNull();
    expect(jobVi!.kind).toBe('profileSelect');
    expect(jobVi!.atOnce).toBe(true);
    expect(jobVi!.payload).toEqual([FAMILY.GLOBAL, 0x03, 0x02, 2]);
    expect(jobVi!.payloads).toEqual([[FAMILY.GLOBAL, 0x03, 0x02, 2]]);
    expect(jobVi!.targets).toEqual([{ target: 'profileSelect', before: 0 }]);
    expect(jobVi!.label).toBe('chọn profile 3');

    setLocale('en');
    const jobEn = buildPhase1(2, 0);
    expect(jobEn!.label).toBe('selecting profile 3');
  });

  it('buildPlanA emits only differing records in exact §14.12 order (name -> lightBase -> palette -> ledPage -> keymap -> advanced clears -> advanced records) with injected legend and X1/X2 rules', async () => {
    const { backup, keys } = await readMockBackup('g75');
    const baseData = normalizeBackupSource(backup);
    const legendFn = vi.fn((id: number) => `K${id}`);
    const opts = { keys, legend: legendFn };

    // Identical source and read -> 0 jobs
    expect(buildPlanA(baseData, baseData, opts)).toEqual([]);

    // Build a read that differs in every category, plus X1 hue-only and X2 flag-00-only diffs that must NOT emit jobs.
    const src = normalizeBackupSource(backup);
    const read = normalizeBackupSource(backup);

    // 1. Name differs
    (read.profileNames as Map<number, string>).set(0, 'Changed');

    // 2a. Light base: area 0 differs, area 1 equal
    const b0 = read.lightBase.get(0)!;
    (read.lightBase as Map<number, LightingBase>).set(0, { ...b0, brightness: (b0.brightness + 10) % 100 });

    // 2b. Palette: area 0 RGB differs AND read has recomputed hue (X1: payload must carry read's hue!);
    //     area 1 ONLY hue differs -> must be skipped!
    const p0Read = read.palette.get(0)!.map((e, i) => ({ ...e, r: i === 0 ? (e.r ^ 0x55) : e.r, hue: (i + 77) & 0xff }));
    (read.palette as Map<number, PaletteEntry[]>).set(0, p0Read);
    const p1Read = read.palette.get(1)!.map((e) => ({ ...e, hue: (e.hue + 13) & 0xff }));
    (read.palette as Map<number, PaletteEntry[]>).set(1, p1Read);

    // 2c. LED pages: page 0 custom LED differs; page 1 only flag-00 RGB differs (X2: skipped!); page 8 (short last page of 6) differs
    const lp0 = read.ledPages.get('0,0')!.map((r, i) => (i === 0 ? { r: 1, g: 2, b: 3, custom: true } : { ...r }));
    (read.ledPages as Map<string, LedRecord[]>).set('0,0', lp0);
    const lp1Src = src.ledPages.get('0,1')!.map((r) => ({ ...r, r: 10, custom: false }));
    const lp1Read = read.ledPages.get('0,1')!.map((r) => ({ ...r, r: 99, custom: false }));
    (src.ledPages as Map<string, LedRecord[]>).set('0,1', lp1Src);
    (read.ledPages as Map<string, LedRecord[]>).set('0,1', lp1Read);
    const lp8 = read.ledPages.get('0,8')!.map((r, i) => (i === 5 ? { r: 200, g: 100, b: 50, custom: true } : { ...r }));
    (read.ledPages as Map<string, LedRecord[]>).set('0,8', lp8);

    // 3. Keymap: layer 1 on key 0 differs
    const k0 = keys[0];
    const k1 = keys[1];
    const k2 = keys[2];
    const k3 = keys[3];
    const k4 = keys[4];
    const k5 = keys[5];
    const k6 = keys[6];
    (src.keymap as Map<string, number>).set(`1,${k0.row},${k0.col}`, 0x04);
    (read.keymap as Map<string, number>).set(`1,${k0.row},${k0.col}`, 0x05);

    // 4. Advanced:
    // - k6 (higher cell) is a CLEAR (source=NONE, read=DKS) -> must come BEFORE k1/k2/k3+k4/k5 records!
    (src.advanced as Map<string, AdvancedRecord>).set(`${k6.row},${k6.col}`, { mode: 0, row: k6.row, col: k6.col, type: 'NONE' });
    (read.advanced as Map<string, AdvancedRecord>).set(`${k6.row},${k6.col}`, {
      mode: 1, row: k6.row, col: k6.col, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [1, 0, 0, 0], deadzones: [1.5, 3.0],
    });
    // - k1 is DKS (differs)
    const dks1: AdvancedRecord = {
      mode: 1, row: k1.row, col: k1.col, type: 'DKS', keycodes: [4, 5, 0, 0], travels: [0xff, 0, 0, 0], deadzones: [1.2, 2.8],
    };
    (src.advanced as Map<string, AdvancedRecord>).set(`${k1.row},${k1.col}`, dks1);
    // - k2 is MPT (differs)
    const mpt2: AdvancedRecord = {
      mode: 2, row: k2.row, col: k2.col, type: 'MPT', keycodes: [4, 5, 6], depths: [0.5, 1.5, 2.5],
    };
    (src.advanced as Map<string, AdvancedRecord>).set(`${k2.row},${k2.col}`, mpt2);
    // - k3 + k4 is reciprocal SOCD pair (mode 1 -> [1, 2])
    const socdA: AdvancedRecord = {
      mode: 6, row: k3.row, col: k3.col, type: 'SOCD', pairedRow: k4.row, pairedCol: k4.col, keycodes: [4, 7], delay: 10, socdMode: 1,
    };
    const socdB: AdvancedRecord = {
      mode: 6, row: k4.row, col: k4.col, type: 'SOCD', pairedRow: k3.row, pairedCol: k3.col, keycodes: [7, 4], delay: 10, socdMode: 2,
    };
    (src.advanced as Map<string, AdvancedRecord>).set(`${k3.row},${k3.col}`, socdA);
    (src.advanced as Map<string, AdvancedRecord>).set(`${k4.row},${k4.col}`, socdB);
    // - k5 + k0 is reciprocal RS pair (only k5 differs from read -> full 2-frame pair emitted)
    const rsA: AdvancedRecord = {
      mode: 7, row: k0.row, col: k0.col, type: 'RS', pairedRow: k5.row, pairedCol: k5.col, keycodes: [8, 9], delay: 15,
    };
    const rsB: AdvancedRecord = {
      mode: 7, row: k5.row, col: k5.col, type: 'RS', pairedRow: k0.row, pairedCol: k0.col, keycodes: [9, 8], delay: 15,
    };
    (src.advanced as Map<string, AdvancedRecord>).set(`${k0.row},${k0.col}`, rsA);
    (src.advanced as Map<string, AdvancedRecord>).set(`${k5.row},${k5.col}`, rsB);
    (read.advanced as Map<string, AdvancedRecord>).set(`${k0.row},${k0.col}`, structuredClone(rsA));

    setLocale('vi');
    const plan = buildPlanA(src, read, opts);
    expect(plan.map((j) => (j.kind === 'advanced' ? `adv:${j.op}` : j.kind))).toEqual([
      'profileName',
      'lightBase',
      'palette',
      'ledPage',
      'ledPage',
      'keymap',
      'adv:clear',
      'adv:rs',
      'adv:dks',
      'adv:mpt',
      'adv:socd',
    ]);

    // Verify labels (1-based area/page, LAYER_NAMES, injected legend(keyId))
    expect(plan[0].label).toBe('tên profile 1');
    expect(plan[1].label).toBe('cài đặt vùng đèn 1');
    expect(plan[2].label).toBe('bảng màu vùng đèn 1');
    expect(plan[3].label).toBe('màu từng phím vùng đèn 1, trang 1');
    expect(plan[4].label).toBe('màu từng phím vùng đèn 1, trang 9');
    expect(plan[5].label).toBe(`keymap layer Fn1, phím K${k0.id}`);
    expect(plan[6].label).toBe(`xoá phím nâng cao K${k6.id}`);
    expect(plan[7].label).toBe(`phím nâng cao K${k0.id} + K${k5.id}`);
    expect(plan[8].label).toBe(`phím nâng cao K${k1.id}`);
    expect(plan[9].label).toBe(`phím nâng cao K${k2.id}`);
    expect(plan[10].label).toBe(`phím nâng cao K${k3.id} + K${k4.id}`);
    expect(legendFn).toHaveBeenCalled();

    // Verify lightBase payload matches codec encoder verbatim
    expect(plan[1].payload).toEqual(encodeLightingBase(src.lightBase.get(0)!));

    // Verify X1 hue preservation on palette payload (hue comes from read, RGB from src)
    const expectedPal = src.palette.get(0)!.map((e, i) => ({ r: e.r, g: e.g, b: e.b, hue: p0Read[i].hue }));
    expect(plan[2].payload).toEqual(encodePalette(0, expectedPal));

    // Verify short last LED page (page 8, 6 LEDs) encodes to full 64-byte 05 04 frame with trailing zeros
    expect(plan[4].payload).toEqual([FAMILY.LIGHTING, 0x04, 0, 8, ...encodeColors([...src.ledPages.get('0,8')!])]);
    expect(plan[4].payload).toHaveLength(64);

    // Verify advanced pair payloads match codec encoders verbatim
    expect(plan[6].payload).toEqual(encodeClearAdvanced({ row: k6.row, col: k6.col }));
    expect(plan[7].payloads).toEqual(encodeRappySnappyPair({
      first: { row: k0.row, col: k0.col }, second: { row: k5.row, col: k5.col }, keycodes: [8, 9], delay: 15,
    }));
    expect(plan[8].payload).toEqual(encodeDks({
      pos: { row: k1.row, col: k1.col }, keycodes: [4, 5, 0, 0], travels: [0xff, 0, 0, 0], dbs: [1.2, 2.8],
    }));
    expect(plan[9].payload).toEqual(encodeMpt({
      pos: { row: k2.row, col: k2.col }, keycodes: [4, 5, 6], depths: [0.5, 1.5, 2.5],
    }));
    expect(plan[10].payloads).toEqual(encodeSocdPair({
      first: { row: k3.row, col: k3.col }, second: { row: k4.row, col: k4.col }, keycodes: [4, 7], delay: 10, mode: 1,
    }));

    // buildPhaseFrames flattens all payloads including both frames of SOCD & RS pairs (11 jobs -> 13 frames)
    const frames = buildPhaseFrames(plan);
    expect(frames).toHaveLength(13);
    expect(frames[0]).toBeInstanceOf(Uint8Array);

    // English labels check
    setLocale('en');
    const planEn = buildPlanA(src, read, opts);
    expect(planEn[0].label).toBe('the name of profile 1');
    expect(planEn[1].label).toBe('lighting area 1 settings');
    expect(planEn[2].label).toBe('lighting area 1 palette');
    expect(planEn[3].label).toBe('lighting area 1 key colors, page 1');
    expect(planEn[5].label).toBe(`keymap of layer Fn1, key K${k0.id}`);
    expect(planEn[6].label).toBe(`clearing advanced key K${k6.id}`);
    expect(planEn[10].label).toBe(`advanced key K${k3.id} + K${k4.id}`);
  });

  it('buildPlanA skips a profile name whose storedProfileName form equals the board read (matching compareAfterRestore)', async () => {
    const { backup, keys } = await readMockBackup('g60');
    const opts = { keys };

    // Case 1: 33-byte UTF-8 name truncated to 31 bytes without splitting 'é'
    const truncatedRaw = `${'a'.repeat(31)}é`;
    const truncatedStored = storedProfileName(truncatedRaw);
    expect(truncatedStored).not.toBe(truncatedRaw);
    expect(truncatedStored).toBe('a'.repeat(31));

    const srcTrunc = normalizeBackupSource(backup);
    const readTrunc = normalizeBackupSource(backup);
    (srcTrunc.profileNames as Map<number, string>).set(0, truncatedRaw);
    (readTrunc.profileNames as Map<number, string>).set(0, truncatedStored);
    expect(buildPlanA(srcTrunc, readTrunc, opts)).toEqual([]);
    expect(compareAfterRestore(srcTrunc, readTrunc, readTrunc).differs).toBe(0);

    // Case 2: name containing NUL normalized by decodeProfileName
    const nulRaw = 'Work\0';
    const nulStored = storedProfileName(nulRaw);
    expect(nulStored).toBe('Work');
    expect(nulStored).not.toBe(nulRaw);

    const srcNul = normalizeBackupSource(backup);
    const readNul = normalizeBackupSource(backup);
    (srcNul.profileNames as Map<number, string>).set(0, nulRaw);
    (readNul.profileNames as Map<number, string>).set(0, nulStored);
    expect(buildPlanA(srcNul, readNul, opts)).toEqual([]);
    expect(compareAfterRestore(srcNul, readNul, readNul).differs).toBe(0);

    // Case 3: when board read differs from stored form, a profileName job IS emitted
    (readNul.profileNames as Map<number, string>).set(0, 'Other');
    const planDiff = buildPlanA(srcNul, readNul, opts);
    expect(planDiff).toHaveLength(1);
    expect(planDiff[0].kind).toBe('profileName');
  });

  it('buildPlanB never uses source sensor block when a cell is missing from reread (0 jobs, counted by compareAfterRestore)', async () => {
    const { backup, keys } = await readMockBackup('gmax');
    const src = normalizeBackupSource(backup);
    const reread = normalizeBackupSource(backup);
    const opts = { keys, legend: (id: number) => keys[id].name };

    const c0 = `${keys[0].row},${keys[0].col}`;
    const srcSensor: Performance = {
      ...src.perf.get(c0)!,
      normalPress: 1.7,
      normalRelease: 1.7,
      axis: 0x5a,
      calibrate: 0x01,
      axisV2Id: 0x7788,
      axisRangeMax: 3750,
      axisCoefficient: 22334,
    };
    (src.perf as Map<string, Performance>).set(c0, srcSensor);
    (reread.perf as Map<string, Performance>).delete(c0);

    // Missing from reread -> 0 jobs; no frame carries source's axis/calibrate/triple
    const jobs = buildPlanB(src, reread, opts);
    expect(jobs).toEqual([]);
    expect(buildPhaseFrames(jobs)).toEqual([]);

    // Full-read compare counts the missing perf cell so restore ends with verifyMismatch
    expect(compareAfterRestore(src, reread, reread)).toEqual({
      differs: 1,
      axisDiffers: false,
      sensorDiffers: false,
      switchDiffers: 0,
    });

    // Even when another cell DOES have a reread record and differs, the missing cell still emits no job
    const c1 = `${keys[1].row},${keys[1].col}`;
    const p1Reread: Performance = {
      ...reread.perf.get(c1)!,
      normalPress: 2.5,
      normalRelease: 2.5,
      calibrate: 0,
      axisV2Id: 0x1122,
      axisRangeMax: 3500,
      axisCoefficient: 19000,
    };
    (reread.perf as Map<string, Performance>).set(c1, p1Reread);
    const jobs2 = buildPlanB(src, reread, opts);
    expect(jobs2).toHaveLength(1);
    expect(jobs2[0].targets).toEqual([{ target: `perf:${c1}`, before: p1Reread }]);
    expect(jobs2[0].kind === 'perf' && jobs2[0].value.axisV2Id).toBe(0x1122);
    expect(jobs2[0].kind === 'perf' && jobs2[0].value.axisV2Id).not.toBe(srcSensor.axisV2Id);
  });

  it('buildPlanB skips keys with matching tuning (even when sensor block differs), detects every tuning field, and copies latest sensor block from reread', async () => {
    const { backup, keys } = await readMockBackup('gmax');
    const src = normalizeBackupSource(backup);
    const reread = normalizeBackupSource(backup);
    const opts = { keys, legend: (id: number) => keys[id].name };

    // Sensor block differs on key 0 (axis, calibrate, triple) while mode + 7 distances match -> 0 jobs (kills MW7-6)
    const c0 = `${keys[0].row},${keys[0].col}`;
    const p0 = reread.perf.get(c0)!;
    (reread.perf as Map<string, Performance>).set(c0, {
      ...p0, axis: (p0.axis + 1) & 0xff, calibrate: p0.calibrate ^ 1, axisV2Id: p0.axisV2Id + 1, axisRangeMax: 3600, axisCoefficient: p0.axisCoefficient + 10,
    });
    expect(buildPlanB(src, reread, opts)).toEqual([]);

    // Differ each of the 8 tuning fields individually on 8 distinct keys, with updated sensor block on reread
    const distFields = [
      'normalPress', 'normalRelease', 'rtFirstTouch', 'rtPress', 'rtRelease', 'pressDeadStroke', 'releaseDeadStroke',
    ] as const;

    const kMode = keys[1];
    const cMode = `${kMode.row},${kMode.col}`;
    const pmSrc = src.perf.get(cMode)!;
    const pmReread: Performance = {
      ...pmSrc,
      mode: pmSrc.mode === 1 ? 0 : 1,
      axis: 7,
      calibrate: 0,
      axisV2Id: 0x4321,
      axisRangeMax: 3800,
      axisCoefficient: 21000,
    };
    (reread.perf as Map<string, Performance>).set(cMode, pmReread);

    for (let i = 0; i < distFields.length; i++) {
      const k = keys[2 + i];
      const cell = `${k.row},${k.col}`;
      const p = reread.perf.get(cell)!;
      const f = distFields[i];
      (reread.perf as Map<string, Performance>).set(cell, { ...p, [f]: p[f] === 0.5 ? 0.6 : 0.5, axis: 9 });
    }

    const planB = buildPlanB(src, reread, opts);
    expect(planB).toHaveLength(8);
    expect(planB.every((j) => j.kind === 'perf')).toBe(true);

    // Key 1 payload MUST have src's mode + 7 distances AND reread's sensor block (W1 / MWR3)
    const modeJob = planB.find((j) => j.targets[0].target === `perf:${cMode}`)!;
    const expectedPerf: Performance = {
      ...pmSrc,
      axis: pmReread.axis,
      calibrate: pmReread.calibrate,
      axisV2Id: pmReread.axisV2Id,
      axisRangeMax: pmReread.axisRangeMax,
      axisCoefficient: pmReread.axisCoefficient,
    };
    expect(modeJob.payload).toEqual(encodePerformance({ row: kMode.row, col: kMode.col }, expectedPerf));
    expect(modeJob.label).toBe(`hành trình phím ${kMode.name}`);
  });

  it('buildRgbSleep emits 02 0D 00 with phaseRgbSleep label only when source is set and differs from read', () => {
    const src = emptyProfileData(0);
    const read = emptyProfileData(0);
    expect(buildRgbSleep(src, read)).toBeNull();

    const src15: RestoreProfileData = { ...src, rgbSleep: 15 };
    const read15: RestoreProfileData = { ...read, rgbSleep: 15 };
    const read30: RestoreProfileData = { ...read, rgbSleep: 30 };
    expect(buildRgbSleep(src15, read15)).toBeNull();

    setLocale('vi');
    const jobVi = buildRgbSleep(src15, read30);
    expect(jobVi).not.toBeNull();
    expect(jobVi!.kind).toBe('rgbSleep');
    expect(jobVi!.atOnce).toBe(true);
    expect(jobVi!.payload).toEqual([FAMILY.GLOBAL, 0x0d, 0x00, 15, 0]);
    expect(jobVi!.targets).toEqual([{ target: 'rgbSleep', before: 30 }]);
    expect(jobVi!.label).toBe('thời gian tắt đèn RGB khi rảnh');

    setLocale('en');
    expect(buildRgbSleep(src15, read30)!.label).toBe('RGB sleep timeout');
  });

  it('buildRgbSleep returns job with before: null when source.rgbSleep = 15 and read.rgbSleep = null', () => {
    const src: RestoreProfileData = { ...emptyProfileData(0), rgbSleep: 15 };
    const read: RestoreProfileData = { ...emptyProfileData(0), rgbSleep: null };
    const job = buildRgbSleep(src, read);
    expect(job).not.toBeNull();
    expect(job!.kind).toBe('rgbSleep');
    expect(job!.payload).toEqual([FAMILY.GLOBAL, 0x0d, 0x00, 15, 0]);
    expect(job!.targets).toEqual([{ target: 'rgbSleep', before: null }]);
  });
});

// ========================================================================= 4. Pre-checks (never-written & precheckFile)

describe('pre-checks: findNeverWritten and precheckFile (DESIGN v6.44 §14.12, §14.13)', () => {
  it('findNeverWritten skips equal never-written records and refuses differing MT/TGL/END/UNKNOWN and unwritable pairs', async () => {
    const { backup, keys } = await readMockBackup('g60');
    const opts = { keys, legend: (id: number) => `L${id}` };
    const k0 = keys[0];
    const k1 = keys[1];
    const c0 = `${k0.row},${k0.col}`;
    const c1 = `${k1.row},${k1.col}`;

    const cases: { name: string; rec: AdvancedRecord; partner?: AdvancedRecord; expectedLabel: string }[] = [
      {
        name: 'MT (type 3)',
        rec: { mode: 3, row: k0.row, col: k0.col, type: 'MT', keycodes: [4, 5], time: 200 },
        expectedLabel: `phím nâng cao L${k0.id}`,
      },
      {
        name: 'TGL (type 4)',
        rec: { mode: 4, row: k0.row, col: k0.col, type: 'TGL', keycode: 6, time: 150 },
        expectedLabel: `phím nâng cao L${k0.id}`,
      },
      {
        name: 'END (type 5)',
        rec: { mode: 5, row: k0.row, col: k0.col, type: 'END', keycodes: [7, 8], delay: 20 },
        expectedLabel: `phím nâng cao L${k0.id}`,
      },
      {
        name: 'UNKNOWN (type 9)',
        rec: { mode: 9, row: k0.row, col: k0.col, type: 'UNKNOWN', raw: [1, 2, 3] },
        expectedLabel: `phím nâng cao L${k0.id}`,
      },
      {
        name: 'orphan SOCD (partner missing / NONE)',
        rec: { mode: 6, row: k0.row, col: k0.col, type: 'SOCD', pairedRow: k1.row, pairedCol: k1.col, keycodes: [4, 7], delay: 0, socdMode: 0 },
        expectedLabel: `phím nâng cao L${k0.id}`,
      },
      {
        name: 'SOCD with invalid mode pair [1, 1]',
        rec: { mode: 6, row: k0.row, col: k0.col, type: 'SOCD', pairedRow: k1.row, pairedCol: k1.col, keycodes: [4, 7], delay: 0, socdMode: 1 },
        partner: { mode: 6, row: k1.row, col: k1.col, type: 'SOCD', pairedRow: k0.row, pairedCol: k0.col, keycodes: [7, 4], delay: 0, socdMode: 1 },
        expectedLabel: `phím nâng cao L${k0.id} + L${k1.id}`,
      },
      {
        name: 'RS with mismatched delay',
        rec: { mode: 7, row: k0.row, col: k0.col, type: 'RS', pairedRow: k1.row, pairedCol: k1.col, keycodes: [4, 7], delay: 10 },
        partner: { mode: 7, row: k1.row, col: k1.col, type: 'RS', pairedRow: k0.row, pairedCol: k0.col, keycodes: [7, 4], delay: 20 },
        expectedLabel: `phím nâng cao L${k0.id} + L${k1.id}`,
      },
    ];

    for (const tc of cases) {
      const src = normalizeBackupSource(backup);
      const read = normalizeBackupSource(backup);
      (src.advanced as Map<string, AdvancedRecord>).set(c0, structuredClone(tc.rec));
      if (tc.partner) (src.advanced as Map<string, AdvancedRecord>).set(c1, structuredClone(tc.partner));

      // Differs from read -> refused with job label
      expect(findNeverWritten(src, read, opts), `${tc.name} differing`).toBe(tc.expectedLabel);

      // Equal to read -> skipped (returns null)
      (read.advanced as Map<string, AdvancedRecord>).set(c0, structuredClone(tc.rec));
      if (tc.partner) (read.advanced as Map<string, AdvancedRecord>).set(c1, structuredClone(tc.partner));
      expect(findNeverWritten(src, read, opts), `${tc.name} equal`).toBeNull();
    }

    // Board currently holds UNKNOWN while source is NONE (clear) or DKS -> refused before any write (Lock 2 refuses touching UNKNOWN)
    {
      const srcClear = normalizeBackupSource(backup);
      const readUnknown = normalizeBackupSource(backup);
      (srcClear.advanced as Map<string, AdvancedRecord>).set(c0, { mode: 0, row: k0.row, col: k0.col, type: 'NONE' });
      (readUnknown.advanced as Map<string, AdvancedRecord>).set(c0, { mode: 9, row: k0.row, col: k0.col, type: 'UNKNOWN', raw: [1, 2] });
      expect(findNeverWritten(srcClear, readUnknown, opts)).toBe(`xoá phím nâng cao L${k0.id}`);

      const srcDks = normalizeBackupSource(backup);
      (srcDks.advanced as Map<string, AdvancedRecord>).set(c0, {
        mode: 1, row: k0.row, col: k0.col, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [1, 0, 0, 0], deadzones: [1.5, 3.0],
      });
      expect(findNeverWritten(srcDks, readUnknown, opts)).toBe(`phím nâng cao L${k0.id}`);
    }

    // Board currently holds MT (type 3) while source is NONE (clear) -> clearing MT IS writable (06 02 r c 00)
    {
      const srcClear = normalizeBackupSource(backup);
      const readMt = normalizeBackupSource(backup);
      (srcClear.advanced as Map<string, AdvancedRecord>).set(c0, { mode: 0, row: k0.row, col: k0.col, type: 'NONE' });
      (readMt.advanced as Map<string, AdvancedRecord>).set(c0, { mode: 3, row: k0.row, col: k0.col, type: 'MT', keycodes: [4, 5], time: 200 });
      expect(findNeverWritten(srcClear, readMt, opts)).toBeNull();
    }

    // Valid differing writable records (DKS, MPT, reciprocal SOCD/RS) -> null
    const srcOk = normalizeBackupSource(backup);
    const readOk = normalizeBackupSource(backup);
    (srcOk.advanced as Map<string, AdvancedRecord>).set(c0, {
      mode: 6, row: k0.row, col: k0.col, type: 'SOCD', pairedRow: k1.row, pairedCol: k1.col, keycodes: [4, 7], delay: 10, socdMode: 1,
    });
    (srcOk.advanced as Map<string, AdvancedRecord>).set(c1, {
      mode: 6, row: k1.row, col: k1.col, type: 'SOCD', pairedRow: k0.row, pairedCol: k0.col, keycodes: [7, 4], delay: 10, socdMode: 2,
    });
    expect(findNeverWritten(srcOk, readOk, opts)).toBeNull();
  });

  describe('SOCD / RS pair rule (G-C4B-1)', () => {
    const makeValidPairSetup = async (type: 'SOCD' | 'RS' = 'SOCD') => {
      const { backup, keys } = await readMockBackup('g60');
      const opts = { keys, legend: (id: number) => `L${id}` };
      const k0 = keys[0];
      const k1 = keys[1];
      const k2 = keys[2];
      const c0 = `${k0.row},${k0.col}`;
      const c1 = `${k1.row},${k1.col}`;
      const read = normalizeBackupSource(backup);
      const src = normalizeBackupSource(backup);
      const rec0: AdvancedRecord = type === 'SOCD'
        ? { mode: 6, row: k0.row, col: k0.col, type: 'SOCD', pairedRow: k1.row, pairedCol: k1.col, keycodes: [4, 7], delay: 10, socdMode: 1 }
        : { mode: 7, row: k0.row, col: k0.col, type: 'RS', pairedRow: k1.row, pairedCol: k1.col, keycodes: [4, 7], delay: 10 };
      const rec1: AdvancedRecord = type === 'SOCD'
        ? { mode: 6, row: k1.row, col: k1.col, type: 'SOCD', pairedRow: k0.row, pairedCol: k0.col, keycodes: [7, 4], delay: 10, socdMode: 2 }
        : { mode: 7, row: k1.row, col: k1.col, type: 'RS', pairedRow: k0.row, pairedCol: k0.col, keycodes: [7, 4], delay: 10 };
      (src.advanced as Map<string, AdvancedRecord>).set(c0, rec0);
      (src.advanced as Map<string, AdvancedRecord>).set(c1, rec1);

      expect(findNeverWritten(src, read, opts)).toBeNull();
      const validJobs = buildPlanA(src, read, opts).filter((j) => j.kind === 'advanced');
      expect(validJobs).toHaveLength(1);
      expect(validJobs[0].payloads).toHaveLength(2);

      return { src, read, opts, k0, k1, k2, c0, c1, rec0, rec1 };
    };

    it('1. refuses SOCD pair whose partner keycodes are not swapped and emits no advanced job', async () => {
      const { src, read, opts, k0, k1, c1, rec1 } = await makeValidPairSetup('SOCD');
      (src.advanced as Map<string, AdvancedRecord>).set(c1, { ...rec1, keycodes: [4, 7] } as AdvancedRecord);

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: `${opts.legend(k0.id)} + ${opts.legend(k1.id)}` }),
      );
      expect(buildPlanA(src, read, opts).filter((j) => j.kind === 'advanced')).toHaveLength(0);
    });

    it('2. refuses SOCD pair when only partner.keycodes[0] is wrong', async () => {
      const { src, read, opts, k0, k1, c1, rec1 } = await makeValidPairSetup('SOCD');
      (src.advanced as Map<string, AdvancedRecord>).set(c1, { ...rec1, keycodes: [99, 4] } as AdvancedRecord);

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: `${opts.legend(k0.id)} + ${opts.legend(k1.id)}` }),
      );
    });

    it('3. refuses SOCD pair when only partner.keycodes[1] is wrong', async () => {
      const { src, read, opts, k0, k1, c1, rec1 } = await makeValidPairSetup('SOCD');
      (src.advanced as Map<string, AdvancedRecord>).set(c1, { ...rec1, keycodes: [7, 99] } as AdvancedRecord);

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: `${opts.legend(k0.id)} + ${opts.legend(k1.id)}` }),
      );
    });

    it('4. refuses RS record whose partner is a SOCD record pointing back and emits no advanced job', async () => {
      const { src, read, opts, k0, k1, c1 } = await makeValidPairSetup('RS');
      (src.advanced as Map<string, AdvancedRecord>).set(c1, {
        mode: 6, row: k1.row, col: k1.col, type: 'SOCD', pairedRow: k0.row, pairedCol: k0.col, keycodes: [7, 4], delay: 10, socdMode: 2,
      });

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: `${opts.legend(k0.id)} + ${opts.legend(k1.id)}` }),
      );
      expect(buildPlanA(src, read, opts).filter((j) => j.kind === 'advanced')).toHaveLength(0);
    });

    it('5. refuses pair when partner points back to a third key on a different row, naming only the first key', async () => {
      const { src, read, opts, k0, c1, rec1 } = await makeValidPairSetup('SOCD');
      (src.advanced as Map<string, AdvancedRecord>).set(c1, {
        ...rec1, pairedRow: k0.row + 1, pairedCol: k0.col,
      } as AdvancedRecord);

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: opts.legend(k0.id) }),
      );
    });

    it('6. refuses pair when partner points back to a third key on a different col, naming only the first key', async () => {
      const { src, read, opts, k0, k2, c1, rec1 } = await makeValidPairSetup('SOCD');
      (src.advanced as Map<string, AdvancedRecord>).set(c1, {
        ...rec1, pairedRow: k0.row, pairedCol: k2.col,
      } as AdvancedRecord);

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: opts.legend(k0.id) }),
      );
    });

    it('7. refuses self-pair where pairedRow/pairedCol equal own cell, naming only that key', async () => {
      const { src, read, opts, k0, c0, rec0 } = await makeValidPairSetup('SOCD');
      (src.advanced as Map<string, AdvancedRecord>).set(c0, {
        ...rec0, pairedRow: k0.row, pairedCol: k0.col,
      } as AdvancedRecord);

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: opts.legend(k0.id) }),
      );
    });

    it('8. refuses RS self-pair with equal keycodes [k, k] and emits no advanced job (R9e)', async () => {
      const { src, read, opts, k0, c0, c1, rec0 } = await makeValidPairSetup('RS');
      (src.advanced as Map<string, AdvancedRecord>).set(c0, {
        ...rec0, pairedRow: k0.row, pairedCol: k0.col, keycodes: [4, 4],
      } as AdvancedRecord);
      const origC1 = read.advanced.get(c1);
      if (origC1) (src.advanced as Map<string, AdvancedRecord>).set(c1, origC1);
      else (src.advanced as Map<string, AdvancedRecord>).delete(c1);

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: opts.legend(k0.id) }),
      );
      expect(buildPlanA(src, read, opts).filter((j) => j.kind === 'advanced')).toHaveLength(0);
    });

    it('9. refuses SOCD self-pair with equal keycodes [k, k] and symmetric socdMode 0, emitting no advanced job (R9e)', async () => {
      const { src, read, opts, k0, c0, c1, rec0 } = await makeValidPairSetup('SOCD');
      (src.advanced as Map<string, AdvancedRecord>).set(c0, {
        ...rec0, pairedRow: k0.row, pairedCol: k0.col, keycodes: [4, 4], socdMode: 0,
      } as AdvancedRecord);
      const origC1 = read.advanced.get(c1);
      if (origC1) (src.advanced as Map<string, AdvancedRecord>).set(c1, origC1);
      else (src.advanced as Map<string, AdvancedRecord>).delete(c1);

      expect(findNeverWritten(src, read, opts)).toBe(
        tr('mkbw.restore.jobAdvanced', { keys: opts.legend(k0.id) }),
      );
      expect(buildPlanA(src, read, opts).filter((j) => j.kind === 'advanced')).toHaveLength(0);
    });
  });

  it('precheckFile refuses every out-of-limit kind with { label, kind, detail } and maps to mkbw.restore.limit.*', async () => {
    const { backup: b75, keys: keys75, facts: facts75 } = await readMockBackup('g75');
    const { backup: b12, keys: keys12, facts: facts12 } = await readMockBackup('g12');
    const opts75 = { keys: keys75, legend: (id: number) => keys75[id].name };
    const opts12 = { keys: keys12, legend: (id: number) => keys12[id].name };

    // Clean valid diff passes precheckFile
    const cleanSrc = normalizeBackupSource(b75);
    const cleanRead = normalizeBackupSource(b75);
    const k0 = keys75[0];
    const c0 = `${k0.row},${k0.col}`;
    (cleanSrc.perf as Map<string, Performance>).set(c0, { ...cleanSrc.perf.get(c0)!, normalPress: 1.5, normalRelease: 1.5 });
    expect(precheckFile([buildPlanB(cleanSrc, cleanRead, opts75)], facts75, ALL_KIND_SET)).toBeNull();

    // Every frame of a job is checked, not only the first (an SOCD / RS pair writes two frames).
    {
      const badSrc = normalizeBackupSource(b75);
      (badSrc.perf as Map<string, Performance>).set(c0, { ...badSrc.perf.get(c0)!, normalPress: 4.5, normalRelease: 4.5 });
      const good = buildPlanB(cleanSrc, cleanRead, opts75)[0];
      const bad = buildPlanB(badSrc, cleanRead, opts75)[0];
      const twoFrames = { ...good, payloads: [good.payload, bad.payload] };
      expect(precheckFile([[twoFrames]], facts75, ALL_KIND_SET)?.kind).toBe('perf');
    }

    // 1. perf: 4.5 mm on 3.5 mm key (g75)
    {
      const src = normalizeBackupSource(b75);
      (src.perf as Map<string, Performance>).set(c0, { ...src.perf.get(c0)!, normalPress: 4.5, normalRelease: 4.5 });
      const ref = precheckFile([buildPlanB(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref).not.toBeNull();
      expect(ref!.kind).toBe('perf');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.perf');
      expect(ref!.detail).toMatch(/rangeMax/i);
    }

    // 2. perf: rtPress 2.5 mm (> 2.0 mm cap)
    {
      const src = normalizeBackupSource(b75);
      (src.perf as Map<string, Performance>).set(c0, { ...src.perf.get(c0)!, rtPress: 2.5 });
      const ref = precheckFile([buildPlanB(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('perf');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.perf');
    }

    // 3. perf: off-grid 1.235 mm on g12 (10 µm step)
    {
      const src12 = normalizeBackupSource(b12);
      const read12 = normalizeBackupSource(b12);
      const c12 = `${keys12[0].row},${keys12[0].col}`;
      (src12.perf as Map<string, Performance>).set(c12, { ...src12.perf.get(c12)!, normalPress: 1.235, normalRelease: 1.235 });
      const ref = precheckFile([buildPlanB(src12, read12, opts12)], facts12, ALL_KIND_SET);
      expect(ref?.kind).toBe('perf');
      expect(ref?.detail).toMatch(/step grid/i);
    }

    // 4. lighting: brightness 255 & mode past count -> lightBase -> limit.lighting
    {
      const src = normalizeBackupSource(b75);
      (src.lightBase as Map<number, LightingBase>).set(0, { ...src.lightBase.get(0)!, brightness: 255 });
      const ref = precheckFile([buildPlanA(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('lightBase');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.lighting');
      expect(ref?.detail).toMatch(/brightness/i);
    }
    {
      const src = normalizeBackupSource(b75);
      (src.lightBase as Map<number, LightingBase>).set(0, { ...src.lightBase.get(0)!, mode: 99 });
      const ref = precheckFile([buildPlanA(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('lightBase');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.lighting');
    }
    // lighting: LED page on strip area 1 -> ledPage -> limit.lighting
    {
      const src = normalizeBackupSource(b75);
      (src.ledPages as Map<string, LedRecord[]>).set('1,0', Array.from({ length: 15 }, () => ({ r: 1, g: 2, b: 3, custom: true })));
      const ref = precheckFile([buildPlanA(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('ledPage');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.lighting');
    }

    // 5. keymap: unseen function code (W3) -> keymap -> limit.keymap
    {
      const src = normalizeBackupSource(b75);
      (src.keymap as Map<string, number>).set(`0,${c0}`, 0xf099);
      const ref = precheckFile([buildPlanA(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('keymap');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.keymap');
      expect(ref?.detail).toMatch(/not seen/i);
    }

    // 6. advanced: DKS deadzone > 3.3 mm & non-increasing MPT depths -> advanced -> limit.advanced
    {
      const src = normalizeBackupSource(b75);
      (src.advanced as Map<string, AdvancedRecord>).set(c0, {
        mode: 1, row: k0.row, col: k0.col, type: 'DKS', keycodes: [4, 0, 0, 0], travels: [1, 0, 0, 0], deadzones: [1.5, 3.4],
      });
      const ref = precheckFile([buildPlanA(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('advanced');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.advanced');
    }
    {
      const src = normalizeBackupSource(b75);
      (src.advanced as Map<string, AdvancedRecord>).set(c0, {
        mode: 2, row: k0.row, col: k0.col, type: 'MPT', keycodes: [4, 5, 6], depths: [1.5, 1.5, 2.0],
      });
      const ref = precheckFile([buildPlanA(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('advanced');
      expect(ref?.detail).toMatch(/strictly increasing/i);
    }

    // 7. profileName: 33 bytes -> profileName -> limit.profileName
    {
      const src = normalizeBackupSource(b75);
      (src.profileNames as Map<number, string>).set(0, 'A'.repeat(33));
      const ref = precheckFile([buildPlanA(src, cleanRead, opts75)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('profileName');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.profileName');
      expect(ref?.detail).toMatch(/length 33/i);
    }

    // 8. profileSelect: profile 4 on 4-profile board -> profileSelect -> limit.profileSelect
    {
      const p1 = buildPhase1(4, 0);
      const ref = precheckFile([p1], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('profileSelect');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.profileSelect');
    }

    // 9. rgbSleep: 121 -> rgbSleep -> limit.rgbSleep
    {
      const src = { ...normalizeBackupSource(b75), rgbSleep: 121 };
      const ref = precheckFile([buildRgbSleep(src, cleanRead)], facts75, ALL_KIND_SET);
      expect(ref?.kind).toBe('rgbSleep');
      expect(restoreLimitKey(ref!.kind)).toBe('mkbw.restore.limit.rgbSleep');
    }

    // 10. addressFailures passed through to checkGenericWrite
    {
      const src = { ...normalizeBackupSource(b75), rgbSleep: 20 };
      const ref = precheckFile([buildRgbSleep(src, cleanRead)], facts75, ALL_KIND_SET, new Set(['02 0d 01']));
      expect(ref?.kind).toBe('rgbSleep');
      expect(ref?.detail).toMatch(/02 0D 01/i);
    }
  });

  it('WR4 / MWR4: in restoreFile mode, equal-to-latest-read is allowed while equal-to-backup is NOT allowed', async () => {
    // Use g75 with key 0 rangeMax = 4500 µm so 4.2 mm is inside hard rangeMax (4.5 mm) but outside 4.0 mm policy cap.
    const { backup, keys, facts } = await readMockBackup('g75', {
      quirks: { range: { key: '0,0', um: 4500 } },
    });
    const c0 = `${keys[0].row},${keys[0].col}`;
    const opts = { keys, legend: (id: number) => keys[id].name };

    // Case A: board's LATEST READ holds 4.2 mm (outside 4.0 mm policy cap); file keeps normalPress=4.2 and changes rtPress=0.4
    const latestWith42: Performance = { ...facts.perf.get(c0)!, normalPress: 4.2, normalRelease: 4.2, rtPress: 0.5 };
    const factsLatest42: GenericFacts = { ...facts, perf: new Map(facts.perf) };
    factsLatest42.perf.set(c0, latestWith42);

    const readA = normalizeBackupSource(backup);
    (readA.perf as Map<string, Performance>).set(c0, latestWith42);
    const fileA = normalizeBackupSource(backup);
    (fileA.perf as Map<string, Performance>).set(c0, { ...latestWith42, rtPress: 0.4 });
    const planA_equalToRead = buildPlanB(fileA, readA, opts);
    expect(planA_equalToRead).toHaveLength(1);
    expect(precheckFile([planA_equalToRead], factsLatest42, ALL_KIND_SET)).toBeNull();

    // Case B: board's LATEST READ holds 2.0 mm; source holds 4.2 mm.
    // - In 'restoreLocal' with buildRestoreSource(source), 4.2 mm is ALLOWED (backup exception).
    // - In 'restoreFile' via precheckFile, 4.2 mm is REFUSED (WR4: backup exception never applies to a file).
    const latestWith20: Performance = { ...facts.perf.get(c0)!, normalPress: 2.0, normalRelease: 2.0 };
    const factsLatest20: GenericFacts = { ...facts, perf: new Map(facts.perf) };
    factsLatest20.perf.set(c0, latestWith20);

    const readB = normalizeBackupSource(backup);
    (readB.perf as Map<string, Performance>).set(c0, latestWith20);
    const fileB = normalizeBackupSource(backup);
    (fileB.perf as Map<string, Performance>).set(c0, { ...latestWith20, normalPress: 4.2, normalRelease: 4.2 });
    const planB_onlyInBackup = buildPlanB(fileB, readB, opts);
    expect(planB_onlyInBackup).toHaveLength(1);

    // Proof that restoreLocal allows it (confirming it is specifically a policy limit, not a hard bound)
    expect(
      checkGenericWrite(planB_onlyInBackup[0].payload, factsLatest20, ALL_KIND_SET, 'restoreLocal', buildRestoreSource(fileB)),
    ).toBeNull();
    // Proof that precheckFile ('restoreFile') refuses it (kills MWR4)
    const refusal = precheckFile([planB_onlyInBackup], factsLatest20, ALL_KIND_SET);
    expect(refusal).not.toBeNull();
    expect(refusal!.kind).toBe('perf');
    expect(refusal!.detail).toMatch(/exceeds cap 4000/i);
  });

  it('v6.44b V44-1: precheckFile runs on the TARGET profile facts (after phase 1), refusing an out-of-limit value that only matched another profile read', async () => {
    // Key 0 has rangeMax = 4500 µm so 4.2 mm is inside hard bound (4.5 mm) but outside 4.0 mm policy cap.
    const { backup, keys, facts: baseFacts } = await readMockBackup('g75', {
      quirks: { range: { key: '0,0', um: 4500 } },
    });
    const c0 = `${keys[0].row},${keys[0].col}`;
    const opts = { keys, legend: (id: number) => keys[id].name };

    // Profile 0 (another profile, active before phase 1) holds 4.2 mm on key 0.
    const otherProfilePerf: Performance = { ...baseFacts.perf.get(c0)!, normalPress: 4.2, normalRelease: 4.2, rtPress: 0.5 };
    const factsOtherProfile: GenericFacts = {
      ...baseFacts,
      activeProfile: 0,
      perf: new Map(baseFacts.perf),
    };
    factsOtherProfile.perf.set(c0, otherProfilePerf);

    // Profile 1 (the target profile, read in plan A after phase 1) holds 2.0 mm on key 0.
    const targetProfilePerf: Performance = { ...baseFacts.perf.get(c0)!, normalPress: 2.0, normalRelease: 2.0, rtPress: 0.5 };
    const factsTargetProfile: GenericFacts = {
      ...baseFacts,
      activeProfile: 1,
      perf: new Map(baseFacts.perf),
    };
    factsTargetProfile.perf.set(c0, targetProfilePerf);

    // Picked file targets profile 1 and asks for normalPress = 4.2 mm, rtPress = 0.4 mm.
    const fileData: RestoreProfileData = { ...normalizeBackupSource(backup), profile: 1 };
    (fileData.perf as Map<string, Performance>).set(c0, { ...targetProfilePerf, normalPress: 4.2, normalRelease: 4.2, rtPress: 0.4 });
    const targetRead: RestoreProfileData = { ...normalizeBackupSource(backup), profile: 1 };
    (targetRead.perf as Map<string, Performance>).set(c0, targetProfilePerf);

    const planA = buildPlanA(fileData, targetRead, opts);
    const planB = buildPlanB(fileData, targetRead, opts);
    const sleep = buildRgbSleep(fileData, targetRead);
    expect(planB).toHaveLength(1);

    // With another profile's facts (pre-phase-1 bug V44-1), 4.2 mm would falsely match "equal to latest read".
    expect(precheckFile([planA, planB, sleep], factsOtherProfile, ALL_KIND_SET)).toBeNull();

    // With the TARGET profile's facts (after phase 1, on plan A's read), 4.2 mm is refused!
    const refusal = precheckFile([planA, planB, sleep], factsTargetProfile, ALL_KIND_SET);
    expect(refusal).not.toBeNull();
    expect(refusal!.kind).toBe('perf');
    expect(restoreLimitKey(refusal!.kind)).toBe('mkbw.restore.limit.perf');
    expect(refusal!.detail).toMatch(/exceeds cap 4000/i);
  });
});

// ========================================================================= 5. Post-restore compare

describe('compareAfterRestore (DESIGN §14.12 sensor block exceptions)', () => {
  it('handles axis-only diff, calibrate/triple equal to before vs changed from before, X1/X2, and non-sensor diffs', async () => {
    const { backup, keys } = await readMockBackup('g60');
    const c0 = `${keys[0].row},${keys[0].col}`;
    const c1 = `${keys[1].row},${keys[1].col}`;

    // 1. Exact match (with X1 palette hue diff and X2 flag-00 RGB diff) -> clean
    {
      const src = normalizeBackupSource(backup);
      const before = normalizeBackupSource(backup);
      const after = normalizeBackupSource(backup);
      (after.palette as Map<number, PaletteEntry[]>).set(
        0, after.palette.get(0)!.map((e) => ({ ...e, hue: (e.hue + 5) & 0xff })),
      );
      (after.ledPages as Map<string, LedRecord[]>).set(
        '0,0', after.ledPages.get('0,0')!.map((r) => (r.custom ? r : { ...r, r: (r.r + 7) & 0xff })),
      );
      expect(compareAfterRestore(src, before, after)).toEqual({ differs: 0, axisDiffers: false, sensorDiffers: false, switchDiffers: 0 });
    }

    // 2. axis differs from source (and before) alone -> axisDiffers: true, differs: 0
    {
      const src = normalizeBackupSource(backup);
      const before = normalizeBackupSource(backup);
      const after = normalizeBackupSource(backup);
      const p0 = after.perf.get(c0)!;
      (after.perf as Map<string, Performance>).set(c0, { ...p0, axis: (p0.axis + 3) & 0xff });
      expect(compareAfterRestore(src, before, after)).toEqual({ differs: 0, axisDiffers: true, sensorDiffers: false, switchDiffers: 0 });
    }

    // 3. calibrate & triple differ from source, but equal before -> sensorDiffers: true, differs: 0
    {
      const src = normalizeBackupSource(backup);
      const before = normalizeBackupSource(backup);
      const after = normalizeBackupSource(backup);
      const changedSensor: Performance = {
        ...before.perf.get(c0)!,
        calibrate: before.perf.get(c0)!.calibrate ^ 1,
        axisV2Id: before.perf.get(c0)!.axisV2Id + 5,
      };
      (before.perf as Map<string, Performance>).set(c0, changedSensor);
      (after.perf as Map<string, Performance>).set(c0, { ...changedSensor });
      expect(compareAfterRestore(src, before, after)).toEqual({ differs: 0, axisDiffers: false, sensorDiffers: true, switchDiffers: 0 });
    }

    // 4. calibrate changed from before during restore (EVEN IF it happens to equal source!) -> differs: 1
    {
      const src = normalizeBackupSource(backup);
      const before = normalizeBackupSource(backup);
      const after = normalizeBackupSource(backup);
      const origCal = src.perf.get(c0)!.calibrate;
      (before.perf as Map<string, Performance>).set(c0, { ...before.perf.get(c0)!, calibrate: origCal ^ 1 });
      // after has origCal (equals source, differs from before!)
      (after.perf as Map<string, Performance>).set(c0, { ...after.perf.get(c0)!, calibrate: origCal });
      expect(compareAfterRestore(src, before, after)).toEqual({ differs: 1, axisDiffers: false, sensorDiffers: false, switchDiffers: 0 });
    }

    // 5. triple changed from before during restore -> differs: 1
    {
      const src = normalizeBackupSource(backup);
      const before = normalizeBackupSource(backup);
      const after = normalizeBackupSource(backup);
      (after.perf as Map<string, Performance>).set(c1, { ...after.perf.get(c1)!, axisRangeMax: 3999 });
      expect(compareAfterRestore(src, before, after)).toEqual({ differs: 1, axisDiffers: false, sensorDiffers: false, switchDiffers: 0 });
    }

    // 6. Both axis diff AND calibrate/triple equal-to-before diff + 2 real record diffs (keymap + rgbSleep)
    {
      const src = normalizeBackupSource(backup);
      const before = normalizeBackupSource(backup);
      const after = normalizeBackupSource(backup);
      const p0 = src.perf.get(c0)!;
      (before.perf as Map<string, Performance>).set(c0, { ...p0, calibrate: p0.calibrate ^ 1 });
      (after.perf as Map<string, Performance>).set(c0, { ...p0, calibrate: p0.calibrate ^ 1, axis: (p0.axis + 2) & 0xff });
      (after.keymap as Map<string, number>).set(`0,${c1}`, (after.keymap.get(`0,${c1}`)! ^ 0x01));
      const afterWithSleep = { ...after, rgbSleep: (after.rgbSleep ?? 0) + 5 };
      expect(compareAfterRestore(src, before, afterWithSleep)).toEqual({ differs: 2, axisDiffers: true, sensorDiffers: true, switchDiffers: 0 });
    }
  });

  it('counts profile mismatch only when source.profile is non-null (G-C4B-2)', async () => {
    const { backup } = await readMockBackup('g60');
    const base = normalizeBackupSource(backup);
    const after: RestoreProfileData = { ...base, profile: 2 };

    const srcMismatch: RestoreProfileData = { ...base, profile: 1 };
    expect(compareAfterRestore(srcMismatch, base, after).differs).toBe(1);

    const srcNull: RestoreProfileData = { ...base, profile: null };
    expect(compareAfterRestore(srcNull, base, after).differs).toBe(0);
  });
});

// ========================================================================= 6. Journal-entry source

describe('normalizeJournalSource & journalBeforeUsable (DESIGN §14.11 WR11, §14.12, v6.45d C4D-R1/R2)', () => {
  const defaultCtx: JournalSourceContext = {
    profileCount: 4,
    ledPageCount: (area) => (area === 0 ? 7 : null),
  };

  const validPerf = (): Performance => ({
    mode: 0,
    normalPress: 2.0,
    normalRelease: 2.0,
    rtFirstTouch: 0.5,
    rtPress: 0.5,
    rtRelease: 0.5,
    pressDeadStroke: 0.1,
    releaseDeadStroke: 0.1,
    axis: 0,
    calibrate: 0,
    axisV2Id: 1,
    axisRangeMax: 3500,
    axisCoefficient: 1000,
  });

  const validLightBase = (area = 0, brightness = 100): LightingBase => ({
    area,
    open: true,
    openMode: 1,
    mode: 1,
    brightness,
    speed: 2,
    direction: 0,
    paletteIndex: 0,
  });

  const validPalette = (r = 10): PaletteEntry[] =>
    Array.from({ length: PALETTE_SIZE }, (_, i) => ({ r: (r + i) & 0xff, g: 20, b: 30, hue: i }));

  const validLedPage = (len: number, r = 10): LedRecord[] =>
    Array.from({ length: len }, () => ({ r, g: 20, b: 30, custom: true }));

  it('journalBeforeUsable validates every target kind with validateBackupFile rules, ledPage last-page/unknown-count, and keymap 0x10000', () => {
    const ctx: JournalSourceContext = {
      profileCount: 4,
      ledPageCount: (area) => (area === 0 ? 9 : null),
    };

    // perf:<cell> (including 0.001 mm grid pin: 1.0005 is off-grid -> unusable)
    expect(journalBeforeUsable('perf:1,0', validPerf(), ctx)).toBe(true);
    expect(journalBeforeUsable('perf:1,0', { mode: 1 }, ctx)).toBe(false);
    expect(journalBeforeUsable('perf:1,0', { ...validPerf(), normalPress: 1.0005 }, ctx)).toBe(false);
    expect(journalBeforeUsable('perf:1,0', { ...validPerf(), normalPress: 1.5004 }, ctx)).toBe(false);
    expect(journalBeforeUsable('perf:6,0', validPerf(), ctx)).toBe(false);

    // adv:<cell>
    const dks: AdvancedRecord = {
      mode: 1, row: 1, col: 0, type: 'DKS', keycodes: [4, 5, 0, 0], travels: [0xff, 0, 0, 0], deadzones: [1.5, 3.0],
    };
    expect(journalBeforeUsable('adv:1,0', dks, ctx)).toBe(true);
    expect(journalBeforeUsable('adv:1,0', { mode: 0, row: 1, col: 0, type: 'NONE' }, ctx)).toBe(true);
    expect(journalBeforeUsable('adv:1,0', {}, ctx)).toBe(false);
    expect(journalBeforeUsable('adv:1,1', dks, ctx)).toBe(false); // row/col mismatch with cell

    // lightBase:<area>
    expect(journalBeforeUsable('lightBase:0', validLightBase(0), ctx)).toBe(true);
    expect(journalBeforeUsable('lightBase:0', validLightBase(1), ctx)).toBe(false); // area mismatch
    expect(journalBeforeUsable('lightBase:0', { ...validLightBase(0), open: false }, ctx)).toBe(false); // open !== (openMode !== 0)

    // palette:<area>
    expect(journalBeforeUsable('palette:0', validPalette(), ctx)).toBe(true);
    expect(journalBeforeUsable('palette:0', validPalette().slice(0, PALETTE_SIZE - 1), ctx)).toBe(false);
    expect(journalBeforeUsable('palette:0', [{ r: 256, g: 0, b: 0, hue: 0 }, ...validPalette().slice(1)], ctx)).toBe(false);

    // ledPage:<area>,<page> (non-last full 15, last 1..15, out-of-range page, unknown area count shape check v6.45e)
    expect(journalBeforeUsable('ledPage:0,0', validLedPage(LED_RECORDS_PER_PACKET), ctx)).toBe(true);
    expect(journalBeforeUsable('ledPage:0,0', validLedPage(6), ctx)).toBe(false); // short non-last page
    expect(journalBeforeUsable('ledPage:0,8', validLedPage(6), ctx)).toBe(true); // short last page (page === count - 1)
    expect(journalBeforeUsable('ledPage:0,8', [], ctx)).toBe(false); // empty last page
    expect(journalBeforeUsable('ledPage:0,9', validLedPage(LED_RECORDS_PER_PACKET), ctx)).toBe(false); // page out of range
    expect(journalBeforeUsable('ledPage:1,0', validLedPage(LED_RECORDS_PER_PACKET), ctx)).toBe(true); // unknown count -> shape check (1..15)
    expect(journalBeforeUsable('ledPage:1,0', validLedPage(6), ctx)).toBe(true); // unknown count -> accepts 1..15 until Plan A reads 02 08 00
    expect(journalBeforeUsable('ledPage:1,0', [], ctx)).toBe(false); // unknown count still rejects empty
    expect(journalBeforeUsable('ledPage:1,0', validLedPage(LED_RECORDS_PER_PACKET + 1), ctx)).toBe(false); // unknown count still rejects > 15
    expect(journalBeforeUsable('ledPage:1,9', validLedPage(LED_RECORDS_PER_PACKET), ctx)).toBe(false); // page >= MAX_LED_PAGES
    expect(journalBeforeUsable('ledPage:2,0', validLedPage(LED_RECORDS_PER_PACKET), { profileCount: 4, ledPageCount: () => 0 })).toBe(false); // known 0 pages -> unusable

    // keymap:<layer>:<row>,<col>
    expect(journalBeforeUsable('keymap:0:1,0', 0x0004, ctx)).toBe(true);
    expect(journalBeforeUsable('keymap:3:5,20', 0xffff, ctx)).toBe(true);
    expect(journalBeforeUsable('keymap:0:1,0', 0x10000, ctx)).toBe(false);
    expect(journalBeforeUsable('keymap:0:1,0', 1.5, ctx)).toBe(false);
    expect(journalBeforeUsable('keymap:4:1,0', 0x0004, ctx)).toBe(false); // layer out of 0–3
    expect(journalBeforeUsable('keymap:0:6,0', 0x0004, ctx)).toBe(false); // row out of 0–5

    // profileName:<k>
    expect(journalBeforeUsable('profileName:3', 'Work', ctx)).toBe(true);
    expect(journalBeforeUsable('profileName:4', 'Work', ctx)).toBe(false); // k >= profileCount
    expect(journalBeforeUsable('profileName:0', 123, ctx)).toBe(false); // non-string

    // rgbSleep
    expect(journalBeforeUsable('rgbSleep', 0, ctx)).toBe(true);
    expect(journalBeforeUsable('rgbSleep', 0xffff, ctx)).toBe(true);
    expect(journalBeforeUsable('rgbSleep', 0x10000, ctx)).toBe(false);
    expect(journalBeforeUsable('rgbSleep', -1, ctx)).toBe(false);

    // profileSelect
    expect(journalBeforeUsable('profileSelect', 0, ctx)).toBe(true);
    expect(journalBeforeUsable('profileSelect', 3, ctx)).toBe(true);
    expect(journalBeforeUsable('profileSelect', 4, ctx)).toBe(false); // === profileCount
    expect(journalBeforeUsable('profileSelect', -1, ctx)).toBe(false);

    // unknown target
    expect(journalBeforeUsable('macro:0', [1, 2, 3], ctx)).toBe(false);
    expect(journalBeforeUsable('unknown', 'x', ctx)).toBe(false);
  });

  it('pruneSourceLedPages (v6.45e MW7-43) keeps valid pages and removes short non-last, out-of-range, and unknown-count pages', () => {
    const unknownCtx: JournalSourceContext = { profileCount: 4, ledPageCount: () => null };
    const entries: MkbwJournalEntry[] = [{
      id: 'p:1', profile: 0, kind: 'ledPage', applied: 'onCommit', state: 'differs',
      targets: [
        { target: 'ledPage:0,0', before: validLedPage(LED_RECORDS_PER_PACKET, 10) }, // valid full non-last
        { target: 'ledPage:0,1', before: validLedPage(6, 20) }, // short non-last -> must be pruned once count=9 is known
        { target: 'ledPage:0,8', before: validLedPage(6, 30) }, // valid short last (page === 8)
        { target: 'ledPage:0,7', before: validLedPage(LED_RECORDS_PER_PACKET, 40) }, // valid full non-last (page 7 of 9)
        { target: 'ledPage:1,0', before: validLedPage(LED_RECORDS_PER_PACKET, 50) }, // area 1 still unknown -> must be pruned
        { target: 'ledPage:2,3', before: validLedPage(LED_RECORDS_PER_PACKET, 60) }, // page 3 >= count 3 -> must be pruned
      ],
    }];

    // Before Plan A's read (unknown count): all 6 pass shape validation
    const raw = normalizeJournalSource(entries, unknownCtx);
    expect([...raw.ledPages.keys()].sort()).toEqual(['0,0', '0,1', '0,7', '0,8', '1,0', '2,3']);

    // After Plan A's read: area 0 has 9 pages, area 1 is unknown (null), area 2 has 3 pages
    const pruned = pruneSourceLedPages(raw, (area) => (area === 0 ? 9 : area === 2 ? 3 : null));
    expect([...pruned.ledPages.keys()].sort()).toEqual(['0,0', '0,7', '0,8']);
    expect(pruned.ledPages.get('0,0')).toEqual(validLedPage(LED_RECORDS_PER_PACKET, 10));
    expect(pruned.ledPages.get('0,8')).toEqual(validLedPage(6, 30));
    // Original source map was not mutated
    expect(raw.ledPages.size).toBe(6);
  });

  it('normalizeJournalSource: earliest entry decides each target in both [bad, good] and [good, bad] orders', () => {
    const pGood = validPerf();
    const advGood: AdvancedRecord = { mode: 0, row: 1, col: 0, type: 'NONE' };
    const lbGood = validLightBase(0, 80);
    const palGood = validPalette(50);
    const ledGood = validLedPage(LED_RECORDS_PER_PACKET, 50);

    const badEntry: MkbwJournalEntry = {
      id: 'e:bad', profile: 0, kind: 'perf', applied: 'onCommit', state: 'differs',
      targets: [
        { target: 'perf:1,0', before: { mode: 1 } },
        { target: 'adv:1,0', before: {} },
        { target: 'lightBase:0', before: { mode: 1 } },
        { target: 'palette:0', before: [] },
        { target: 'ledPage:0,0', before: validLedPage(3) },
        { target: 'keymap:0:1,0', before: 1.5 },
        { target: 'profileName:0', before: 42 },
        { target: 'rgbSleep', before: 0x10000 },
        { target: 'profileSelect', before: 4 },
      ],
    };
    const goodEntry: MkbwJournalEntry = {
      id: 'e:good', profile: 0, kind: 'perf', applied: 'onCommit', state: 'differs',
      targets: [
        { target: 'perf:1,0', before: pGood },
        { target: 'adv:1,0', before: advGood },
        { target: 'lightBase:0', before: lbGood },
        { target: 'palette:0', before: palGood },
        { target: 'ledPage:0,0', before: ledGood },
        { target: 'keymap:0:1,0', before: 4 },
        { target: 'profileName:0', before: 'Main' },
        { target: 'rgbSleep', before: 15 },
        { target: 'profileSelect', before: 2 },
      ],
    };

    // [bad, good]: earliest was unusable -> every target stays OUT of source despite later good entry
    const badFirst = normalizeJournalSource([badEntry, goodEntry], defaultCtx);
    expect(badFirst.perf.size).toBe(0);
    expect(badFirst.advanced.size).toBe(0);
    expect(badFirst.lightBase.size).toBe(0);
    expect(badFirst.palette.size).toBe(0);
    expect(badFirst.ledPages.size).toBe(0);
    expect(badFirst.keymap.size).toBe(0);
    expect(badFirst.profileNames.size).toBe(0);
    expect(badFirst.rgbSleep).toBeNull();
    expect(badFirst.select).toBeNull();

    // [good, bad]: earliest was usable -> every target holds the earliest validated value
    const goodFirst = normalizeJournalSource([goodEntry, badEntry], defaultCtx);
    expect(goodFirst.perf.get('1,0')).toEqual(pGood);
    expect(goodFirst.advanced.get('1,0')).toEqual(advGood);
    expect(goodFirst.lightBase.get(0)).toEqual(lbGood);
    expect(goodFirst.palette.get(0)).toEqual(palGood);
    expect(goodFirst.ledPages.get('0,0')).toEqual(ledGood);
    expect(goodFirst.keymap.get('0,1,0')).toBe(4);
    expect(goodFirst.profileNames.get(0)).toBe('Main');
    expect(goodFirst.rgbSleep).toBe(15);
    expect(goodFirst.select).toBe(2);
  });

  it('builds plans and compares from journal entries, preserving earliest before on duplicate targets and handling WR11 advanced+perf entries', async () => {
    const { backup, keys } = await readMockBackup('g60');
    const fullRead = normalizeBackupSource(backup);
    const opts = { keys, legend: (id: number) => keys[id].name };
    const k0 = keys[0];
    const k1 = keys[1];
    const c0 = `${k0.row},${k0.col}`;
    const c1 = `${k1.row},${k1.col}`;

    const p0Orig = fullRead.perf.get(c0)!;
    const p0Mid: Performance = { ...p0Orig, normalPress: 1.8, normalRelease: 1.8 };
    const p0AfterEdit: Performance = { ...p0Orig, normalPress: 2.4, normalRelease: 2.4, axis: (p0Orig.axis + 1) & 0xff };
    const dksBefore: AdvancedRecord = {
      mode: 1, row: k1.row, col: k1.col, type: 'DKS', keycodes: [4, 5, 0, 0], travels: [0xff, 0, 0, 0], deadzones: [1.5, 3.0],
    };

    const entries: MkbwJournalEntry[] = [
      // Duplicate target perf:c0 across two entries -> earliest before (p0Orig) must win
      { id: 'c1:1', profile: 1, kind: 'perf', applied: 'onCommit', state: 'differs', targets: [{ target: `perf:${c0}`, before: p0Orig }] },
      { id: 'c1:2', profile: 1, kind: 'perf', applied: 'onCommit', state: 'differs', targets: [{ target: `perf:${c0}`, before: p0Mid }] },
      // WR11 advanced entry carrying both adv and perf targets
      {
        id: 'c1:3',
        profile: 1,
        kind: 'advanced',
        applied: 'onCommit',
        state: 'differs',
        targets: [
          { target: `adv:${c0}`, before: { mode: 0, row: k0.row, col: k0.col, type: 'NONE' } satisfies AdvancedRecord },
          { target: `adv:${c1}`, before: dksBefore },
          { target: `perf:${c1}`, before: fullRead.perf.get(c1)! },
        ],
      },
      { id: 'c1:4', profile: null, kind: 'profileName', applied: 'atOnce', state: 'differs', targets: [{ target: 'profileName:1', before: 'Work' }] },
      { id: 'c1:5', profile: null, kind: 'rgbSleep', applied: 'atOnce', state: 'differs', targets: [{ target: 'rgbSleep', before: 20 }] },
    ];

    const src = normalizeJournalSource(entries, defaultCtx);
    expect(src.profile).toBe(1);
    expect(src.perf.get(c0)).toEqual(p0Orig); // earliest entry won!
    expect(src.advanced.get(c1)).toEqual(dksBefore);
    expect(src.profileNames.get(1)).toBe('Work');
    expect(src.rgbSleep).toBe(20);

    // Phase 1 needed when keyboard is on profile 0
    expect(buildPhase1(src.profile, 0)?.payload).toEqual([FAMILY.GLOBAL, 0x03, 0x02, 1]);
    expect(buildPhase1(src.profile, 1)).toBeNull();

    // Board state differs on profileName:1, adv:c0 (DKS -> clear), adv:c1 (NONE -> DKS), perf:c0, rgbSleep
    const boardRead = normalizeBackupSource(backup);
    (boardRead.profileNames as Map<number, string>).set(1, 'Dirty');
    (boardRead.advanced as Map<string, AdvancedRecord>).set(c0, {
      mode: 1, row: k0.row, col: k0.col, type: 'DKS', keycodes: [6, 0, 0, 0], travels: [1, 0, 0, 0], deadzones: [1.5, 3.0],
    });
    (boardRead.perf as Map<string, Performance>).set(c0, p0AfterEdit);

    const planA = buildPlanA(src, boardRead, opts);
    expect(planA.map((j) => (j.kind === 'advanced' ? `adv:${j.op}` : j.kind))).toEqual([
      'profileName', 'adv:clear', 'adv:dks',
    ]);

    const planB = buildPlanB(src, boardRead, opts);
    expect(planB).toHaveLength(1);
    expect(planB[0].payload).toEqual(encodePerformance(
      { row: k0.row, col: k0.col },
      { ...p0Orig, axis: p0AfterEdit.axis },
    ));

    const sleepJob = buildRgbSleep(src, boardRead);
    expect(sleepJob?.payload).toEqual([FAMILY.GLOBAL, 0x0d, 0x00, 20, 0]);

    // Global-only journal entry (e.g. godd rgbSleep) produces null profile -> no phase 1 / plan A / plan B
    const globalOnly = normalizeJournalSource([
      { id: 'c2:1', profile: null, kind: 'rgbSleep', applied: 'atOnce', state: 'differs', targets: [{ target: 'rgbSleep', before: 10 }] },
    ], defaultCtx);
    expect(globalOnly.profile).toBeNull();
    expect(buildPhase1(globalOnly.profile, 0)).toBeNull();
    expect(buildPlanA(globalOnly, boardRead, opts)).toEqual([]);
    expect(buildPlanB(globalOnly, boardRead, opts)).toEqual([]);
    expect(buildRgbSleep(globalOnly, boardRead)?.payload).toEqual([FAMILY.GLOBAL, 0x0d, 0x00, 10, 0]);
  });

  it('normalizeJournalSource: for every target kind the earliest entry\'s before wins', () => {
    const entry = (id: string, n: number): MkbwJournalEntry => ({
      id, profile: 1, kind: 'keymap', applied: 'onCommit', state: 'differs',
      targets: [
        { target: 'profileSelect', before: n },
        { target: 'profileName:1', before: `Name${n}` },
        { target: 'rgbSleep', before: n },
        { target: 'lightBase:0', before: validLightBase(0, n) },
        { target: 'palette:0', before: validPalette(n) },
        { target: 'ledPage:0,3', before: validLedPage(LED_RECORDS_PER_PACKET, n) },
        { target: 'keymap:0:1,0', before: n },
      ],
    });
    const src = normalizeJournalSource([entry('c1:1', 1), entry('c1:2', 2), entry('c1:3', 3)], defaultCtx);
    expect(src.profile).toBe(1);
    expect(src.select).toBe(1);
    expect(src.profileNames.get(1)).toBe('Name1');
    expect(src.rgbSleep).toBe(1);
    expect(src.lightBase.get(0)).toEqual(validLightBase(0, 1));
    expect(src.palette.get(0)).toEqual(validPalette(1));
    expect(src.ledPages.get('0,3')).toEqual(validLedPage(LED_RECORDS_PER_PACKET, 1));
    expect(src.keymap.get('0,1,0')).toBe(1);
  });

  it('normalizeJournalSource: profileSelect entry does not override profile of earlier profile edits (v6.45)', async () => {
    const { backup, keys } = await readMockBackup('g60');
    const baseRead = normalizeBackupSource(backup);
    const k0 = keys[0];
    const c0 = `${k0.row},${k0.col}`;
    const p0Orig: Performance = { ...baseRead.perf.get(c0)!, normalPress: 1.5, normalRelease: 1.5 };
    const p0Board: Performance = { ...p0Orig, normalPress: 2.2, normalRelease: 2.2 };

    const entries: MkbwJournalEntry[] = [
      { id: 'c1:1', profile: 1, kind: 'perf', applied: 'onCommit', state: 'differs', targets: [{ target: `perf:${c0}`, before: p0Orig }] },
      { id: 'c1:2', profile: null, kind: 'profileSelect', applied: 'atOnce', state: 'differs', targets: [{ target: 'profileSelect', before: 0 }] },
    ];

    const src = normalizeJournalSource(entries, defaultCtx);
    expect(src.profile).toBe(1);
    expect(src.select).toBe(0);
    expect(buildPhase1(src.profile, 1)).toBeNull();

    const boardRead: RestoreProfileData = { ...normalizeBackupSource(backup), profile: 1 };
    (boardRead.perf as Map<string, Performance>).set(c0, p0Board);

    const planB = buildPlanB(src, boardRead, { keys, legend: (id) => keys[id].name });
    expect(planB).toHaveLength(1);
    expect(planB[0].kind).toBe('perf');
    expect(planB[0].payload).toEqual(encodePerformance({ row: k0.row, col: k0.col }, p0Orig));
  });

  it('normalizeJournalSource: throws when entries carry two different non-null profiles', () => {
    const mk = (id: string, profile: number | null): MkbwJournalEntry => ({
      id, profile, kind: 'keymap', applied: 'onCommit', state: 'differs',
      targets: [{ target: 'keymap:0:1,0', before: 4 }],
    });
    expect(() => normalizeJournalSource([mk('c1:1', 0), mk('c1:2', null), mk('c1:3', 1)], defaultCtx))
      .toThrow('normalizeJournalSource: entries of two profiles');
    expect(() => normalizeJournalSource([mk('c1:1', 2), mk('c1:2', 1)], defaultCtx))
      .toThrow('normalizeJournalSource: entries of two profiles');
  });

  it('normalizeJournalSource: select-only plus global entries gives profile null and select set', () => {
    const src = normalizeJournalSource([
      { id: 'c1:1', profile: null, kind: 'rgbSleep', applied: 'atOnce', state: 'differs', targets: [{ target: 'rgbSleep', before: 15 }] },
      { id: 'c1:2', profile: null, kind: 'profileSelect', applied: 'atOnce', state: 'differs', targets: [{ target: 'profileSelect', before: 3 }] },
      { id: 'c1:3', profile: null, kind: 'profileName', applied: 'atOnce', state: 'differs', targets: [{ target: 'profileName:3', before: 'P4' }] },
    ], defaultCtx);
    expect(src.profile).toBeNull();
    expect(src.select).toBe(3);
    expect(src.rgbSleep).toBe(15);
    expect(src.profileNames.get(3)).toBe('P4');
  });

  it('normalizeJournalSource: no profileSelect entry gives select null', () => {
    const src = normalizeJournalSource([
      { id: 'c1:1', profile: 2, kind: 'keymap', applied: 'onCommit', state: 'differs', targets: [{ target: 'keymap:0:1,0', before: 4 }] },
    ], defaultCtx);
    expect(src.profile).toBe(2);
    expect(src.select).toBeNull();
  });

  it('normalizeBackupSource always sets select to null', async () => {
    const { backup } = await readMockBackup('g60');
    const src = normalizeBackupSource(backup);
    expect(src.profile).toBe(backup.global.activeProfile);
    expect(src.select).toBeNull();
  });

  it('normalizeJournalSource: non-integer or out-of-range profileSelect before gives select null', () => {
    for (const bad of [1.5, '0', null, undefined, Number.NaN, -1, 4]) {
      const src = normalizeJournalSource([
        { id: 'c1:1', profile: null, kind: 'profileSelect', applied: 'atOnce', state: 'differs', targets: [{ target: 'profileSelect', before: bad }] },
      ], defaultCtx);
      expect(src.profile).toBeNull();
      expect(src.select).toBeNull();
    }
  });
});

// ========================================================================= 7. Transport additions (writeLedPage & seenCodesSnapshot)

describe('BaseTransport writeLedPage and seenCodesSnapshot (DESIGN §14.8 W3, §14.12)', () => {
  it('writeLedPage writes a single 05 04 page under Lock 1 restore grant + Lock 2 + commit gate, and enforces Lock 1/2 refusals', async () => {
    const { mock, backup, keys } = await readMockBackup('g75');
    const src = normalizeBackupSource(backup);
    const read = normalizeBackupSource(backup);

    // Modify ONLY page 8 (short last page of 6 LEDs) in source
    const editedPage8 = src.ledPages.get('0,8')!.map((r, i) => (i === 0 ? { r: 12, g: 34, b: 56, custom: true } : { ...r }));
    (src.ledPages as Map<string, LedRecord[]>).set('0,8', editedPage8);

    const planA = buildPlanA(src, read, { keys });
    expect(planA).toHaveLength(1);
    expect(planA[0].kind).toBe('ledPage');

    // Lock 1: refused with 0 frames when no grant exists
    const beforeNoGrant = mock.frameLog.length;
    await expect(mock.writeLedPage(0, 8, editedPage8)).rejects.toThrow(WriteNotAllowedError);
    expect(mock.frameLog.length).toBe(beforeNoGrant);

    // Grant restore phase with exact buildPhaseFrames(planA)
    mock.grantGenericRestore(['ledPage'], buildPhaseFrames(planA), 'restoreLocal', buildRestoreSource(src));
    mock.setGenericBeforeSend(() => undefined);
    try {
      // Wrong page (page 0 not in phaseFrames) -> refused by Lock 1, 0 frames sent
      const beforeWrong = mock.frameLog.length;
      await expect(mock.writeLedPage(0, 0, src.ledPages.get('0,0')!)).rejects.toThrow(WriteNotAllowedError);
      expect(mock.frameLog.length).toBe(beforeWrong);

      // Exact page 8 -> sends ONLY 1 frame (`05 04 00 08`), passes Lock 1 & Lock 2, reads back equal, and commits!
      const beforeOk = mock.frameLog.length;
      await mock.writeLedPage(0, 8, editedPage8);
      const sent = mock.frameLog.slice(beforeOk).map((e) => e.req);
      expect(sent).toHaveLength(1);
      expect(sent[0].slice(0, 4)).toEqual([FAMILY.LIGHTING, 0x04, 0, 8]);

      // Read-back + ack + commit group 3
      const readBack = await mock.readLedMatrix(0, [8]);
      expect(readBack.slice(8 * LED_RECORDS_PER_PACKET, 8 * LED_RECORDS_PER_PACKET + 6)).toEqual(editedPage8);
      mock.ackReadBack([FAMILY.LIGHTING, 0x03, 0, 8]);
      await mock.commit(SAVE_GROUP.LIGHTING);
      mock.endGenericWrites();

      // Lock 2 refusals on writeLedPage under normal write grant: strip area 1 & non-zero past-count LED on page 8
      mock.grantGenericWrites(['ledPage']);
      const beforeStrip = mock.frameLog.length;
      await expect(mock.writeLedPage(1, 0, [{ r: 1, g: 2, b: 3, custom: true }])).rejects.toThrow(UnsafeCommandError);
      const badPastCount = Array.from({ length: 15 }, () => ({ r: 1, g: 2, b: 3, custom: true }));
      await expect(mock.writeLedPage(0, 8, badPastCount)).rejects.toThrow(UnsafeCommandError);
      expect(mock.frameLog.length).toBe(beforeStrip);
    } finally {
      mock.setGenericBeforeSend(null);
    }
  });

  it('seenCodesSnapshot returns a defensive read-only snapshot including 03 01, 03 03, and echoed 03 06 codes only', async () => {
    const mock = createGenericMock('g60', {
      latencyMs: 0,
      quirks: { seenCode: { where: 'factory', code: 0xf012 } },
    });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');

    expect(mock.seenCodesSnapshot().size).toBe(0);
    await mock.getKeymapRow(0, 1);
    const snap1 = mock.seenCodesSnapshot();
    expect(snap1.size).toBeGreaterThan(0);
    expect(snap1.has(0xf012)).toBe(false);

    // Mutating returned snapshot cannot affect internal transport state
    (snap1 as Set<number>).add(0xf099);
    expect(mock.seenCodesSnapshot().has(0xf099)).toBe(false);

    // Reading echoed 03 06 adds factory code 0xf012
    await mock.getDefaultKeymapRow(0, 0, 1);
    expect(mock.seenCodesSnapshot().has(0xf012)).toBe(true);

    // Failed WR1b echo on 03 06 does NOT add codes
    const mockNoEcho = createGenericMock('g60', {
      latencyMs: 0,
      quirks: { seenCode: { where: 'factory', code: 0xf013 }, noEchoOn: '03 06' },
    });
    await mockNoEcho.getDeviceInfo();
    await mockNoEcho.getProtocolVersion();
    mockNoEcho.setSupport('generic');
    await mockNoEcho.getDefaultKeymapRow(0, 0, 1);
    expect(mockNoEcho.seenCodesSnapshot().has(0xf013)).toBe(false);
    expect(mockNoEcho instanceof BaseTransport).toBe(true);
  });
});
