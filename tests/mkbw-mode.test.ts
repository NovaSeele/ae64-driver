// MODE-3 (DESIGN v6.50 §14.5.1, §14.6.1, §14.11.1, §14.12.1):
// Backups, restore, and the journal of generic keyboards know the Windows/macOS system mode.
// Covers:
// - CODE-BRIEF-MODE3 §1 (all 4 bug cases, checking other bank unchanged in RAM and flash) and §4
// - REVIEW-MODE3-DESIGN-v6.50 §1 (M3-1..M3-4) and §2 (D50-1..D50-5)
// - Exact frame lists for: connect + facts read, baseline restore (same mode), silent/no-echo `/1` restore
// - Both two-bank (`keymapBanks: true`) and shared-bank (`keymapBanks: false`) generic mocks
// - 0.8.2 backward compatibility (`/1` backups, `v: 1` records, 0.8.2 view of `/2` and `v: 2`)
// - All 5 new i18n keys in vi, en, and zh.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import { routes } from '../src/router';
import { MKBW_RULES_VERSION } from '../src/protocol/constants';
import { MockTransport, SAVE_GROUP, TransportTimeoutError } from '../src/protocol';
import { createGenericMock, type GenericMockOptions, type GenericMockTransport } from '../src/protocol/mockGeneric';
import { isWriteCommand } from '../src/protocol/safety';
import {
  MKBW_BACKUP_PREFIX,
  MKBW_BACKUP_SCHEMA,
  MKBW_BACKUP_SCHEMA_V2,
  MKBW_RECORD_PREFIX,
  useMkbwStore,
  type MkbwBackup,
  type MkbwJournalEntry,
  type MkbwRecord,
} from '../src/stores/mkbw';
import { isOtherModeEntry, otherModeTargetCounts, partitionJournalByMode, validateBackupFile } from '../src/lib/mkbwRestore';
import { useDeviceStore } from '../src/stores/device';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { usePerformanceStore } from '../src/stores/performance';
import { PermanentSyncError, ReportedError, useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { en } from '../src/i18n/en';
import { zh } from '../src/i18n/zh';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { advanceUntilSettled } from './helpers/advanceUntil';

type GenericStorageInternal = {
  storage: {
    ram: { activeProfile: number; systemMode: number; profiles: { keymap: number[][][]; keymapMac?: number[][][] }[] };
    flash: { activeProfile: number; systemMode: number; profiles: { keymap: number[][][]; keymapMac?: number[][][] }[] };
  };
};

const hexPrefix = (bytes: ArrayLike<number>, n = 3): string =>
  Array.from(bytes).slice(0, n).map((b) => b.toString(16).padStart(2, '0')).join(' ');

function cloneBank(bank: number[][][]): number[][][] {
  return bank.map((layer) => layer.map((row) => row.slice()));
}

function ramBankOf(mock: GenericMockTransport, mode: 0 | 1, profile = 0): number[][][] {
  const p = (mock as unknown as GenericStorageInternal).storage.ram.profiles[profile];
  return mode === 1 && p.keymapMac ? p.keymapMac : p.keymap;
}

function flashBankOf(mock: GenericMockTransport, mode: 0 | 1, profile = 0): number[][][] {
  const p = (mock as unknown as GenericStorageInternal).storage.flash.profiles[profile];
  return mode === 1 && p.keymapMac ? p.keymapMac : p.keymap;
}

function snapshotRamAndFlash(mock: GenericMockTransport, mode: 0 | 1, profile = 0) {
  return {
    ram: cloneBank(ramBankOf(mock, mode, profile)),
    flash: cloneBank(flashBankOf(mock, mode, profile)),
  };
}

function expectBankUnchanged(
  mock: GenericMockTransport,
  mode: 0 | 1,
  before: { ram: number[][][]; flash: number[][][] },
  profile = 0,
): void {
  expect(ramBankOf(mock, mode, profile), `mode ${mode} RAM bank changed`).toEqual(before.ram);
  expect(flashBankOf(mock, mode, profile), `mode ${mode} flash bank changed`).toEqual(before.flash);
}

function assertNeverSent020402(mock: GenericMockTransport): void {
  const sent020402 = mock.frameLog.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x02);
  expect(sent020402, '02 04 02 must NEVER be sent to a generic keyboard').toEqual([]);
}

function assertNoOtherProfileText(text: string): void {
  expect(text.toLowerCase()).not.toContain('profile khác');
  expect(text.toLowerCase()).not.toContain('another profile');
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function readStoredRecordRaw(kbKey: string): Record<string, unknown> | null {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

function seedRecord(kbKey: string, overrides: Partial<MkbwRecord> = {}): void {
  const base: MkbwRecord = {
    v: 1,
    rulesVersion: MKBW_RULES_VERSION,
    optIn: null,
    stop: null,
    journal: [],
    baselines: {},
    timeouts: {},
    noserialUnchecked: {},
    noserialOpen: {},
    ...overrides,
  };
  const v = overrides.v ?? (base.journal.some((e) => e.mode !== undefined) ? 2 : 1);
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify({ ...base, v }));
}

function to082Backup(b: MkbwBackup): MkbwBackup {
  const clone = structuredClone(b);
  clone.schema = MKBW_BACKUP_SCHEMA;
  delete clone.global.systemMode;
  return clone;
}

/** Replicates 0.8.2's `isOtherVersionBackupSchema` rule (`n !== 1`). */
function is082OtherSchema(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const s = (raw as { schema?: unknown }).schema;
  if (typeof s !== 'string') return false;
  const m = /^mkb-backup\/(\d+)$/.exec(s);
  return m !== null && Number(m[1]) !== 1;
}

/** Replicates 0.8.2's `parseStoredRecord` version classification (`v > 1` -> `newerVersion`). */
function classify082Record(raw: string): 'ok-or-corrupt' | 'newerVersion' {
  const parsed = JSON.parse(raw) as { v?: unknown };
  if (typeof parsed.v === 'number' && Number.isInteger(parsed.v) && parsed.v > 1) return 'newerVersion';
  return 'ok-or-corrupt';
}

async function connectG60(opts: GenericMockOptions = {}, autoWait = true) {
  const mock = createGenericMock('g60', { latencyMs: 0, ...opts });
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.adoptFromFirmware(mock, true);
  if (autoWait) await waitForAutoWrites(mkbw);
  return {
    mock,
    device,
    mkbw,
    keymap: useKeymapStore(),
    lighting: useLightingStore(),
    perf: usePerformanceStore(),
    sync: useSyncStore(),
  };
}

let mounted: VueWrapper[] = [];

async function mountCard() {
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/settings');
  await router.isReady();
  const w = mount(GenericWriteCard, { global: { plugins: [router] } });
  mounted.push(w);
  await flushPromises();
  return w;
}

beforeEach(() => {
  localStorage.clear();
  clearToasts();
  installLocks();
  setActivePinia(createPinia());
  setLocale('vi');
  // Freeze setInterval so background 2 s polls never race frame assertions unless explicitly triggered.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore cleanup errors
  }
  clearToasts();
  removeLocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ============================================================================
// 1. Schema `/1` & `/2` (D50-1), Record `v: 1 | 2` (M3-3), & 0.8.2 compatibility
// ============================================================================
describe('MODE-3 schema (D50-1), record v:1|2 (M3-3), and 0.8.2 compatibility', () => {
  it('D50-1: validateBackupFile enforces /1 without systemMode, /2 with byte systemMode, /3 rejected; 0.8.2 treats /2 as newer', async () => {
    const { mock, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const v2 = mkbw.getBaseline(0)!;
    expect(v2.schema).toBe(MKBW_BACKUP_SCHEMA_V2);
    expect(v2.global.systemMode).toBe(0);
    expect(validateBackupFile(v2)).toEqual({ ok: true, backup: v2 });
    // Under 0.8.2 rules, our /2 backup is classified as newerVersion (never replaced or deleted).
    expect(is082OtherSchema(v2)).toBe(true);

    // /1 without systemMode is valid; /1 with systemMode is refused.
    const v1 = to082Backup(v2);
    expect(validateBackupFile(v1)).toEqual({ ok: true, backup: v1 });
    expect(validateBackupFile({ ...v1, global: { ...v1.global, systemMode: 0 } })).toEqual({ ok: false, field: 'global.systemMode' });
    expect(validateBackupFile({ ...v1, global: { ...v1.global, systemMode: null } })).toEqual({ ok: false, field: 'global.systemMode' });

    // /2 requires integer 0..255 systemMode.
    const v2NoMode = structuredClone(v2);
    delete v2NoMode.global.systemMode;
    expect(validateBackupFile(v2NoMode)).toEqual({ ok: false, field: 'global.systemMode' });
    for (const bad of [null, -1, 256, 1.5, '0', true]) {
      expect(validateBackupFile({ ...v2, global: { ...v2.global, systemMode: bad } }), String(bad))
        .toEqual({ ok: false, field: 'global.systemMode' });
    }
    expect(validateBackupFile({ ...v2, global: { ...v2.global, systemMode: 1 } }).ok).toBe(true);
    expect(validateBackupFile({ ...v2, global: { ...v2.global, systemMode: 255 } }).ok).toBe(true);

    // /3 fails schema and is treated as newerVersion (never replaced) by current store.
    expect(validateBackupFile({ ...v2, schema: 'mkb-backup/3' })).toEqual({ ok: false, field: 'schema' });
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const backupKey = `${MKBW_BACKUP_PREFIX}${rec.baselines[0]}`;
    const v3Raw = JSON.stringify({ ...v2, schema: 'mkb-backup/3' });
    localStorage.setItem(backupKey, v3Raw);
    mkbw.refresh();
    expect(mkbw.getBaseline(0)).toBeNull();
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(tr('mkbw.e7.newerVersion'));
    expect(localStorage.getItem(backupKey)).toBe(v3Raw);
    assertNeverSent020402(mock);
  });

  it('M3-3: record writes v:2 while any entry has mode, returns to v:1 when last mode entry settles; strict parser rejects mismatches', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    expect(readStoredRecordRaw(kbKey)?.v).toBe(1);

    await keymap.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // Provoke a session stop (timeout on verify) during a keymap write -> stray entry with mode: 0 -> stored record v: 2!
    vi.spyOn(mock, 'getKeycode').mockRejectedValueOnce(new TransportTimeoutError([0x03, 0x03]));
    keymap.applyKeycode([qKey.id], 0x0005);
    await sync.flush().catch(() => undefined);

    const rawWhileOpen = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`)!;
    const parsedWhileOpen = JSON.parse(rawWhileOpen) as MkbwRecord;
    expect(parsedWhileOpen.v).toBe(2);
    expect(parsedWhileOpen.journal).toHaveLength(1);
    expect(parsedWhileOpen.journal[0].kind).toBe('keymap');
    expect(parsedWhileOpen.journal[0].mode).toBe(0);
    // 0.8.2 classifies v: 2 as newerVersion (writes off, no discard button).
    expect(classify082Record(rawWhileOpen)).toBe('newerVersion');
    // Report preserves mode on journal entries.
    expect(mkbw.buildWriteReport().payload.journal[0].mode).toBe(0);

    // Replug -> replug check compares with Windows bank (matches before because uncommitted) -> settles -> record returns to v: 1!
    const nextMock = mock.replug();
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(nextMock, true);
    await waitForAutoWrites(m2);
    expect(m2.journal).toEqual([]);
    expect(readStoredRecordRaw(kbKey)?.v).toBe(1);

    // Strict parser cases:
    const modeEntry: MkbwJournalEntry = {
      id: 'c-old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
      targets: [{ target: 'keymap:0:2,1', before: 0x0014 }], state: 'stray', mode: 0,
    };
    const plainEntry: MkbwJournalEntry = {
      id: 'c-old:2', profile: 0, kind: 'perf', applied: 'onCommit',
      targets: [{ target: 'perf:2,1', before: {} }], state: 'stray',
    };
    // 1. v: 1 with a mode entry -> corrupt
    seedRecord(kbKey, { v: 1, journal: [modeEntry] });
    m2.refresh();
    expect(m2.unreadableRecord?.kind).toBe('corrupt');
    expect(m2.canDiscardUnreadableRecord).toBe(true);

    // 2. v: 2 without any mode entry -> corrupt
    seedRecord(kbKey, { v: 2, journal: [plainEntry] });
    m2.refresh();
    expect(m2.unreadableRecord?.kind).toBe('corrupt');

    // 3. mode on non-keymap kind -> corrupt
    seedRecord(kbKey, { v: 2, journal: [{ ...plainEntry, mode: 0 }] });
    m2.refresh();
    expect(m2.unreadableRecord?.kind).toBe('corrupt');

    // 4. out-of-range mode -> corrupt
    seedRecord(kbKey, { v: 2, journal: [{ ...modeEntry, mode: 256 }] });
    m2.refresh();
    expect(m2.unreadableRecord?.kind).toBe('corrupt');

    // 5. v: 3 -> newerVersion (no discard button)
    seedRecord(kbKey, { v: 3 as unknown as 1, journal: [] });
    m2.refresh();
    expect(m2.unreadableRecord?.kind).toBe('newerVersion');
    expect(m2.canDiscardUnreadableRecord).toBe(false);

    // 6. valid v: 2 with mode entry loads cleanly and preserves mode through cross-tab union
    seedRecord(kbKey, { v: 2, journal: [modeEntry] });
    m2.refresh();
    expect(m2.unreadableRecord).toBeNull();
    expect(m2.journal).toHaveLength(1);
    expect(m2.journal[0].mode).toBe(0);
    assertNeverSent020402(nextMock);
  });

  it('0.8.2 compatibility: /1 baseline, /1 picked file, and v:1 open keymap entry (no mode) load and restore as today', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const v1Backup = to082Backup(mkbw.getBaseline(0)!);
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const backupKey = `${MKBW_BACKUP_PREFIX}${rec.baselines[0]}`;
    localStorage.setItem(backupKey, JSON.stringify(v1Backup));
    mkbw.refresh();
    expect(mkbw.getBaseline(0)?.schema).toBe(MKBW_BACKUP_SCHEMA);

    // Modify one keymap key and restore from the 0.8.2 /1 baseline
    await keymap.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const origCode = keymap.values[0][qKey.id];
    keymap.applyKeycode([qKey.id], 0x0005);
    await sync.flush();
    expect(await mock.getKeycode(qKey, 0)).toBe(0x0005);

    const resBase = await mkbw.restoreFromBaseline(0);
    expect(resBase.ok, resBase.message).toBe(true);
    expect(await mock.getKeycode(qKey, 0)).toBe(origCode);

    // Modify again and restore from a 0.8.2 /1 backup file
    await keymap.load(true);
    keymap.applyKeycode([qKey.id], 0x0006);
    await sync.flush();
    const resFile = await mkbw.restoreFromFile(v1Backup);
    expect(resFile.ok, resFile.message).toBe(true);
    expect(await mock.getKeycode(qKey, 0)).toBe(origCode);

    // Seed a 0.8.2 v:1 record with a keymap entry lacking `mode` and a differing key on board -> replug check + restoreJournal
    await keymap.load(true);
    keymap.applyKeycode([qKey.id], 0x0007);
    await sync.flush();
    expect(await mock.getKeycode(qKey, 0)).toBe(0x0007);
    const mock2 = mock.replug();
    seedRecord(kbKey, {
      v: 1,
      baselines: rec.baselines,
      journal: [{
        id: 'old082:1',
        profile: 0,
        kind: 'keymap',
        applied: 'onCommit',
        targets: [{ target: `keymap:0:${qKey.row},${qKey.col}`, before: origCode }],
        state: 'stray',
      }],
    });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    expect(m2.unreadableRecord).toBeNull();
    expect(m2.journal).toHaveLength(1);
    expect(m2.journal[0].state).toBe('differs');

    const resJ = await m2.restoreJournal();
    expect(resJ.ok, resJ.message).toBe(true);
    expect(await mock2.getKeycode(qKey, 0)).toBe(origCode);
    expect(m2.journal).toEqual([]);
    assertNeverSent020402(mock2);
  });
});

// ============================================================================
// 2. Exact frame lists: connect + facts read, same-mode baseline restore, silent/no-echo `/1` restore
// ============================================================================
describe('MODE-3 exact frame lists and silent/no-echo 02 04 01', () => {
  it('exact frame list: connect + facts read on answering g60 places 02 04 01 right before first 03 01 and closing 02 03 01', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    expect(device.modeReads).toBe('yes');
    expect(device.keyboardMode).toBe(0);
    expect(mkbw.getBaseline(0)?.schema).toBe(MKBW_BACKUP_SCHEMA_V2);
    expect(mkbw.getBaseline(0)?.global.systemMode).toBe(0);

    const cmds = mock.frameLog.map((e) => hexPrefix(e.req, 3));
    // Connect ends at 02 07 00 (switch list probe); facts read begins at 03 05 00 right after.
    const switchListIdx = cmds.indexOf('02 07 00');
    expect(switchListIdx).toBeGreaterThan(0);
    const connectFrames = cmds.slice(0, switchListIdx + 1);
    // Connect itself sends 0 02 04 01 and 0 02 04 02 frames.
    expect(connectFrames.filter((c) => c === '02 04 01')).toEqual([]);
    expect(connectFrames.filter((c) => c === '02 04 02')).toEqual([]);

    const factsFrames = cmds.slice(switchListIdx + 1);
    const modeIdxs = factsFrames.map((c, i) => (c === '02 04 01' ? i : -1)).filter((i) => i >= 0);
    expect(modeIdxs).toHaveLength(2);
    // 1st 02 04 01 is immediately before the first 03 01
    const firstKeymapIdx = factsFrames.indexOf('03 01 00');
    expect(modeIdxs[0]).toBe(firstKeymapIdx - 1);
    // 2nd 02 04 01 is immediately before the closing 02 03 01 (last two frames of facts read)
    expect(factsFrames.slice(-2)).toEqual(['02 04 01', '02 03 01']);
    assertNeverSent020402(mock);
  });

  it('exact frame list: restore of a baseline with the same mode on answering g60', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const origCode = keymap.values[0][qKey.id];
    keymap.applyKeycode([qKey.id], 0x0005);
    await sync.flush();

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    const end = mock.frameLog.length;
    expect(res.ok, res.message).toBe(true);
    expect(await mock.getKeycode(qKey, 0)).toBe(origCode);

    const restoreSlice = mock.frameLog.slice(start, end);
    const frames = restoreSlice.map((e) => hexPrefix(e.req, 3));
    const keysCount = device.keys.length; // 61 on g60
    const ledPages = Math.ceil(mock.ledCount(0) / 15); // 9 pages on g60 (6x21 = 126 LEDs)
    const normProfileRead: string[] = [
      '02 03 01', // startProf
      '02 0d 01', // rgbSleep
      '02 03 03', // profile name
      '02 08 00', // lighting areas
      '05 01 00', // light base
      '05 01 00', // palette
      ...Array.from({ length: ledPages }, () => '05 03 00'),
      '02 04 01', // MODE-3: right before first 03 01
      ...Array.from({ length: 4 * device.rows.length }, (_, idx) => `03 01 0${Math.floor(idx / device.rows.length)}`),
      ...Array.from({ length: keysCount }, () => ['04 01', '06 01']).flat(),
      '02 04 01', // MODE-3: right before closing 02 03 01
      '02 03 01', // endProf
    ];
    // Compare exact command prefixes (first 2 bytes for per-key 04/06/03-04/03-03, 3 bytes for global/profile/mode/commit/lighting)
    const norm = restoreSlice.map((e) => {
      const f = e.req[0];
      const op = e.req[1];
      if (f === 0x04 && (op === 0x01 || op === 0x02)) return hexPrefix(e.req, 2);
      if (f === 0x06 && (op === 0x01 || op === 0x02)) return hexPrefix(e.req, 2);
      if (f === 0x03 && (op === 0x03 || op === 0x04)) return hexPrefix(e.req, 2);
      return hexPrefix(e.req, 3);
    });
    expect(norm).toEqual([
      '02 04 01', // §14.12.1 Step 1 start mode read
      ...normProfileRead, // §14.12.1 Step 4 Plan A read
      // §14.12.1 Steps 5 & 6 Plan A batch (single keymap job)
      '02 03 01', // runner step 1 profile
      '02 04 01', // runner step 1 system mode guard
      '03 04', // keymap write
      '03 03', // keymap verify read-back
      '02 03 01', // runner step 4 profile before commit
      '02 02 04', // runner step 5 commit group 4 (layout)
      '02 03 01', // runner step 6 profile after commit
      '02 04 01', // runner step 6b system mode after commit
      // Plan B perf reread (0 perf writes needed)
      ...Array.from({ length: keysCount }, () => '04 01'),
      // §14.12.1 Step 7 Final read
      ...normProfileRead,
    ]);
    expect(frames.filter((c) => c === '02 04 01')).toHaveLength(7);
    assertNeverSent020402(mock);
  });

  it.each(['missing', 'noEcho'] as const)(
    'exact frame list: %s on 02 04 01 sends 1 miss at facts read, then 0 02 04 01 on rebackup, replug check, and /1 baseline restore',
    async (quirkKind) => {
      const quirks = quirkKind === 'missing' ? { missing: '02 04 01' } : { noEchoOn: '02 04 01' };
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true, quirks });

      expect(device.modeReads).toBe('no');
      expect(device.keyboardMode).toBeNull();
      // Exactly 1 miss across entire connect + facts read, and backup is /1 without systemMode
      expect(mock.frameLog.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toHaveLength(1);
      const b = mkbw.getBaseline(0)!;
      expect(b.schema).toBe(MKBW_BACKUP_SCHEMA);
      expect('systemMode' in b.global).toBe(false);

      // Re-backup sends 0 02 04 01
      const reStart = mock.frameLog.length;
      const re = await mkbw.rebackupProfile();
      expect(re.backup.schema).toBe(MKBW_BACKUP_SCHEMA);
      expect(mock.frameLog.slice(reStart).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toEqual([]);

      // Edit one keymap key (0 02 04 01), then restore from /1 baseline: exact pre-MODE-3 frame list (0 02 04 01)
      await keymap.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      keymap.applyKeycode([qKey.id], 0x0005);
      await sync.flush();

      const resStart = mock.frameLog.length;
      const res = await mkbw.restoreFromBaseline(0);
      expect(res.ok, res.message).toBe(true);
      const restoreFrames = mock.frameLog.slice(resStart);
      expect(restoreFrames.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01)).toEqual([]);

      const keysCount = device.keys.length;
      const ledPages = Math.ceil(mock.ledCount(0) / 15);
      const norm = restoreFrames.map((e) => {
        const f = e.req[0];
        const op = e.req[1];
        if (f === 0x04 && (op === 0x01 || op === 0x02)) return hexPrefix(e.req, 2);
        if (f === 0x06 && (op === 0x01 || op === 0x02)) return hexPrefix(e.req, 2);
        if (f === 0x03 && (op === 0x03 || op === 0x04)) return hexPrefix(e.req, 2);
        return hexPrefix(e.req, 3);
      });
      const preMode3ProfileRead = [
        '02 03 01',
        '02 0d 01',
        '02 03 03',
        '02 08 00',
        '05 01 00',
        '05 01 00',
        ...Array.from({ length: ledPages }, () => '05 03 00'),
        ...Array.from({ length: 4 * device.rows.length }, (_, idx) => `03 01 0${Math.floor(idx / device.rows.length)}`),
        ...Array.from({ length: keysCount }, () => ['04 01', '06 01']).flat(),
        '02 03 01',
      ];
      expect(norm).toEqual([
        ...preMode3ProfileRead,
        '02 03 01',
        '03 04',
        '03 03',
        '02 03 01',
        '02 02 04',
        '02 03 01',
        ...Array.from({ length: keysCount }, () => '04 01'),
        ...preMode3ProfileRead,
      ]);
      assertNeverSent020402(mock);
    },
  );
});

// ============================================================================
// 3. Backup reads (§14.5.1): mixed backup prevented, auto-retry once, no retry on manual, ensureBaseline
// ============================================================================
describe('MODE-3 §14.5.1 backup reads & ensureBaseline', () => {
  it.each([true, false])('Bug case #2 (keymapBanks=%s): mid-backup flip once retries automatically and stores clean single-mode backup', async (keymapBanks) => {
    const mock = createGenericMock('g60', { latencyMs: 0, keymapBanks });
    // Flip 0 -> 1 midway through the FIRST backup's keymap rows (on layer 0 row 4)
    let flippedOnce = false;
    const origGetRow = mock.getKeymapRow.bind(mock);
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      if (!flippedOnce && layer === 0 && row === 4 && useDeviceStore().status === 'connected') {
        flippedOnce = true;
        mock.setHardwareSystemMode(1);
      }
      return origGetRow(layer, row);
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);

    expect(flippedOnce).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(device.keyboardMode).toBe(1);
    const baseline = mkbw.getBaseline(0)!;
    expect(baseline.schema).toBe(MKBW_BACKUP_SCHEMA_V2);
    expect(baseline.global.systemMode).toBe(1);
    // Row 5 in the stored backup is pure macOS (not mixed Windows/macOS!)
    if (keymapBanks) {
      expect(baseline.keymap['0']['5,1'].value).toBe(0x00e2); // LAlt on Mac
      expect(baseline.keymap['0']['5,2'].value).toBe(0x00e3); // Cmd on Mac
    }
    assertNeverSent020402(mock);
  });

  it('mid-backup flip on every try leaves no baseline, shows mkbw.backup.modeChanged + retry, and follows mode', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0, keymapBanks: true });
    let curMode: 0 | 1 = 0;
    let flipCount = 0;
    const origGetRow = mock.getKeymapRow.bind(mock);
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      // Trigger on layer 1 row 3 so followKeyboardMode's layer-0 refresh does not double-count backup attempts.
      if (layer === 1 && row === 3 && useDeviceStore().status === 'connected') {
        flipCount++;
        curMode = curMode === 0 ? 1 : 0;
        mock.setHardwareSystemMode(curMode);
      }
      return origGetRow(layer, row);
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();

    // Tried exactly twice (1 initial + 1 automatic retry)
    expect(flipCount).toBe(2);
    expect(mkbw.getBaseline(0)).toBeNull();
    expect(mkbw.writesEnabled).toBe(false);
    expect(mkbw.factsReadError).toBe(tr('mkbw.backup.modeChanged'));
    expect(device.keyboardMode).toBe(curMode);

    // Card shows the error and the retry button
    const w = await mountCard();
    expect(w.get('[data-testid="mkbw-status"]').text()).toContain(tr('mkbw.backup.modeChanged'));
    expect(w.find('[data-testid="mkbw-status-retry"]').exists()).toBe(true);
    assertNeverSent020402(mock);
  });

  it('manual rebackupProfile does NOT retry on mid-backup flip, keeps old baseline, follows mode; profile error wins if both move', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const oldBaseline = structuredClone(mkbw.getBaseline(0)!);

    // 1. Mid-rebackup mode flip: fails once (no retry), old baseline preserved, follows mode 1
    let rowReads = 0;
    const origGetRow = mock.getKeymapRow.bind(mock);
    const spy = vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      if (layer === 1 && row === 3) {
        rowReads++;
        mock.setHardwareSystemMode(1);
      }
      return origGetRow(layer, row);
    });
    await expect(mkbw.rebackupProfile()).rejects.toThrow(tr('mkbw.backup.modeChanged'));
    expect(rowReads).toBe(1); // NO retry on manual rebackup
    expect(mkbw.getBaseline(0)).toEqual(oldBaseline);
    expect(device.keyboardMode).toBe(1);
    spy.mockRestore();

    // 2. Same mode at both ends (0), different from app's mode (1): backup kept, app follows 0
    mock.setHardwareSystemMode(0);
    const okExp = await mkbw.rebackupProfile();
    expect(okExp.backup.global.systemMode).toBe(0);
    expect(device.keyboardMode).toBe(0);

    // 3. Both profile AND mode flip mid-backup -> profile error wins
    vi.spyOn(mock, 'getKeymapRow').mockImplementationOnce(async (layer, row) => {
      mock.setHardwareSystemMode(1);
      mock.setHardwareProfile(1);
      return origGetRow(layer, row);
    });
    await expect(mkbw.rebackupProfile()).rejects.toThrow(tr('mkbw.backup.profileChanged'));
    assertNeverSent020402(mock);
  });

  it('ensureBaseline inside an edit batch refuses unwritten with mkbw.backup.modeChanged when backup mode !== guardMode (no 2nd backup read)', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    await keymap.load();

    // Delete stored baseline for profile 0 so the next edit batch invokes ensureBaseline
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${rec.baselines[0]}`);
    mkbw.refresh();
    expect(mkbw.hasBaseline(0)).toBe(false);

    // Runner Step 1 guard reads 02 04 01 -> 0 (Windows), then board flips to macOS (1) BEFORE ensureBaseline reads 02 04 01!
    const origGetMode = mock.getSystemMode.bind(mock);
    let modeReads = 0;
    vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
      modeReads++;
      if (modeReads === 1) {
        const res = await origGetMode(); // 0 for runner guard
        mock.setHardwareSystemMode(1); // flips before ensureBaseline's backup read
        return res;
      }
      return origGetMode();
    });

    const macBefore = snapshotRamAndFlash(mock, 1);
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const startLog = mock.frameLog.length;
    keymap.applyKeycode([qKey.id], 0x0005);
    await expect(sync.flush()).rejects.toThrow(tr('mkbw.backup.modeChanged'));

    // 0 keymap writes, 0 commits, backup read ran ONLY ONCE (exactly 1 `03 05 00` layout-row-0 start frame!)
    const sent = mock.frameLog.slice(startLog).map((e) => e.req);
    expect(sent.filter(isWriteCommand)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x05 && r[2] === 0x00)).toHaveLength(1);
    expectBankUnchanged(mock, 1, macBefore);
    // Clean single-mode macOS baseline WAS kept, and app followed mode 1
    expect(mkbw.getBaseline(0)?.global.systemMode).toBe(1);
    expect(device.keyboardMode).toBe(1);
    assertNeverSent020402(mock);
  });
});

// ============================================================================
// 4. Bug case #1, M3-2, Bug case #3, & all restore mode-change timing points (§14.12.1)
// ============================================================================
describe('MODE-3 §14.12.1 restore and system mode', () => {
  it.each([true, false])('Bug case #1 (keymapBanks=%s): restoring Windows baseline/file while keyboard is in macOS refuses with 0 writes (no profile select), RAM & flash unchanged', async (keymapBanks) => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks });
    const winBaseline = mkbw.getBaseline(0)!;
    expect(winBaseline.global.systemMode).toBe(0);

    // Switch keyboard to macOS (and also switch to profile 1 so Phase 1 would have sent 02 03 02 if not blocked first!)
    mock.setHardwareSystemMode(1);
    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    await waitForAutoWrites(mkbw);
    // Re-anchor app's keyboardMode to 0 to also verify quiet follow on refusal
    device.keyboardMode = 0;

    const macP0Before = snapshotRamAndFlash(mock, 1, 0);
    const winP0Before = snapshotRamAndFlash(mock, 0, 0);

    // restoreStartRefusal does NOT refuse before click (needs live read)
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBeNull();

    clearToasts();
    const startIdx = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toBe(tr('mkbw.restore.whyOtherMode', {
      a: tr('settings.systemModeWin'),
      b: tr('settings.systemModeMac'),
    }));
    const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent.filter(isWriteCommand)).toEqual([]); // 0 writes, NO 02 03 02 profile select!
    expectBankUnchanged(mock, 1, macP0Before, 0);
    expectBankUnchanged(mock, 0, winP0Before, 0);
    // Followed macOS quietly after slot release (only the 1 restore error toast!)
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].text).toBe(res.message);

    // Same for picked file
    const fileStart = mock.frameLog.length;
    const resFile = await mkbw.restoreFromFile(winBaseline);
    expect(resFile.ok).toBe(false);
    expect(resFile.message).toBe(res.message);
    expect(mock.frameLog.slice(fileStart).filter((e) => isWriteCommand(e.req))).toEqual([]);
    expectBankUnchanged(mock, 1, macP0Before, 0);
    assertNeverSent020402(mock);
  });

  it('M3-2: /2 backup restore asks 02 04 01 even when modeReads === "no", retries once, stops with 0 writes & whyTimeout', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const macBefore = snapshotRamAndFlash(mock, 1);
    const winBefore = snapshotRamAndFlash(mock, 0);

    // Force modeReads === 'no' (as if an earlier read missed) and silence 02 04 01
    device.modeReads = 'no';
    mock.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x04 && req[2] === 0x01 ? null : undefined));

    const startIdx = mock.frameLog.length;
    vi.useFakeTimers();
    const resP = mkbw.restoreFromBaseline(0);
    const res = await advanceUntilSettled(resP, { stepMs: 200 });
    vi.useRealTimers();

    expect(res.ok).toBe(false);
    expect(res.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanA'),
      reason: tr('mkbw.restore.whyTimeout'),
    }));
    const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x01)).toHaveLength(2); // initial + 1 retry
    expect(sent.filter(isWriteCommand)).toEqual([]);
    expect(device.modeReads).toBe('no'); // unchanged on miss
    expectBankUnchanged(mock, 0, winBefore);
    expectBankUnchanged(mock, 1, macBefore);
    assertNeverSent020402(mock);
  });

  it('restore timing (a) & (b): mode change between Phase 1 and Plan A read, and during Plan A read -> 0 Plan A writes, whyModeChanged, quiet follow', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    // Take profile 1 baseline so we can restore profile 0 from profile 1 (triggering Phase 1)
    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    await waitForAutoWrites(mkbw);

    const macP0Before = snapshotRamAndFlash(mock, 1, 0);

    // (a) Flip mode 0 -> 1 right after Phase 1's setActiveProfile(0)
    const origSetProf = mock.setActiveProfile.bind(mock);
    vi.spyOn(mock, 'setActiveProfile').mockImplementationOnce(async (p) => {
      const r = await origSetProf(p);
      mock.setHardwareSystemMode(1);
      return r;
    });
    clearToasts();
    const startA = mock.frameLog.length;
    const resA = await mkbw.restoreFromBaseline(0);
    expect(resA.ok).toBe(false);
    expect(resA.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanA'),
      reason: tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }),
    }));
    assertNoOtherProfileText(resA.message);
    // Only Phase 1's 02 03 02 was written; ZERO Plan A writes
    const writesA = mock.frameLog.slice(startA).map((e) => e.req).filter(isWriteCommand);
    expect(writesA.every((r) => r[0] === 0x02 && r[1] === 0x03 && r[2] === 0x02)).toBe(true);
    expectBankUnchanged(mock, 1, macP0Before, 0);
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1); // no extra mode toast!

    // (b) Flip mode 0 -> 1 mid-Plan-A read (on layer 1 row 3)
    await mkbw.waitForFactsRead();
    mock.setHardwareSystemMode(0);
    device.keyboardMode = 0;
    const origGetRow = mock.getKeymapRow.bind(mock);
    const spyB = vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (l, r) => {
      if (l === 1 && r === 3) mock.setHardwareSystemMode(1);
      return origGetRow(l, r);
    });
    clearToasts();
    const startB = mock.frameLog.length;
    const resB = await mkbw.restoreFromBaseline(0);
    spyB.mockRestore();
    expect(resB.ok).toBe(false);
    expect(resB.message).toContain(tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }));
    assertNoOtherProfileText(resB.message);
    expect(mock.frameLog.slice(startB).filter((e) => isWriteCommand(e.req))).toEqual([]);
    expectBankUnchanged(mock, 1, macP0Before, 0);
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    assertNeverSent020402(mock);
  });

  it('T1 (§14.12.1 step 4): mode flips before Plan A opening 02 04 01 and flips back during Plan A read -> 0 writes, stopped with whyModeChanged', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const winBefore = snapshotRamAndFlash(mock, 0);
    const macBefore = snapshotRamAndFlash(mock, 1);

    // Step 1 start read sees M=0 (Windows), then board flips to macOS (1) BEFORE Plan A's opening 02 04 01.
    const origGetMode = mock.getSystemMode.bind(mock);
    let modeReads = 0;
    vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
      modeReads++;
      const m = await origGetMode();
      if (modeReads === 1) mock.setHardwareSystemMode(1);
      return m;
    });
    // If Plan A's opening 02 04 01 check were missing, board flips BACK to M=0 on layer 1 so closing 02 04 01 equals M again.
    const origGetRow = mock.getKeymapRow.bind(mock);
    let flippedBack = false;
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (layer, row) => {
      if (!flippedBack && layer === 1) {
        flippedBack = true;
        mock.setHardwareSystemMode(0);
      }
      return origGetRow(layer, row);
    });

    clearToasts();
    const startIdx = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanA'),
      reason: tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }),
    }));
    assertNoOtherProfileText(res.message);
    const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent.filter(isWriteCommand)).toEqual([]);
    expect(flippedBack).toBe(false);
    expectBankUnchanged(mock, 0, winBefore);
    expectBankUnchanged(mock, 1, macBefore);
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    assertNeverSent020402(mock);
  });

  it.each([true, false])('Bug case #3 & timing (c) (keymapBanks=%s): mode changes between Plan A read and first write -> keymap dropped unwritten (otherMode), lighting commits, restore stops with whyModeChanged', async (keymapBanks) => {
    const { mock, device, mkbw, keymap, lighting, sync } = await connectG60({ keymapBanks });
    await keymap.load();
    await lighting.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const origBright = lighting.area0Base.brightness;
    const origCode = keymap.values[0][qKey.id];

    // Dirty both lighting AND keymap in Windows mode so Plan A has both jobs
    lighting.applyBase(0, { brightness: origBright === 50 ? 60 : 50 }, 'brightness');
    keymap.applyKeycode([qKey.id], 0x0005);
    await sync.flush();

    const macBefore = snapshotRamAndFlash(mock, 1);

    // Flip mode 0 -> 1 right when Plan A's batch calls getActiveProfile() (after Plan A read finished, before Plan A's 02 04 01 guard!)
    const origGetProf = mock.getActiveProfile.bind(mock);
    let profCalls = 0;
    vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
      profCalls++;
      // Call 1: Plan A read start; Call 2: Plan A read end; Call 3: Plan A batch Step 1!
      if (profCalls === 3) mock.setHardwareSystemMode(1);
      return origGetProf();
    });

    clearToasts();
    const startIdx = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toContain(tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }));
    assertNoOtherProfileText(res.message);
    expect(res.message).not.toContain('vẫn khác');

    const sent = mock.frameLog.slice(startIdx).map((e) => e.req);
    // ZERO keymap writes and ZERO layout commits; lighting WAS written and committed!
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x04)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02 && r[2] === SAVE_GROUP.LAYOUT)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02 && r[2] === SAVE_GROUP.LIGHTING)).toHaveLength(1);
    expect((await mock.getLightingBase(0)).brightness).toBe(origBright);
    expectBankUnchanged(mock, 1, macBefore);
    // Windows bank still has 0x0005 (not restored yet)
    expect(ramBankOf(mock, 0)[0][qKey.row][qKey.col]).toBe(0x0005);
    expect(origCode).not.toBe(0x0005);
    // Followed macOS quietly after slot release
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    assertNeverSent020402(mock);
  });

  it('restore timing (d): D50-3 keymap read-back mismatch in Plan A caused by mode flip -> sessionStop, whyModeChanged, quiet follow', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const origCode = keymap.values[0][qKey.id];

    keymap.applyKeycode([qKey.id], 0x0008);
    await sync.flush();
    const macBeforeD = snapshotRamAndFlash(mock, 1);
    const origSetKey = mock.setKeycode.bind(mock);
    vi.spyOn(mock, 'setKeycode').mockImplementationOnce(async (pos, code, layer) => {
      await origSetKey(pos, code, layer); // writes into Win RAM
      mock.setHardwareSystemMode(1); // flips to Mac before read-back
      // Ensure Mac key differs from origCode so read-back genuinely mismatches
      ramBankOf(mock, 1)[layer][pos.row][pos.col] = 0x0009;
    });
    clearToasts();
    const resD = await mkbw.restoreFromBaseline(0);
    expect(resD.ok).toBe(false);
    expect(resD.message).toContain(tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }));
    expect(resD.message).not.toContain(tr('mkbw.restore.whyError'));
    expect(resD.message).not.toContain(tr('mkbw.stop.modeToast', { mode: tr('settings.systemModeMac') }));
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).not.toBeNull();
    expect(flashBankOf(mock, 1)).toEqual(macBeforeD.flash); // Mac flash untouched (no commit!)
    expect(mkbw.journal.some((e) => e.kind === 'keymap' && e.state === 'stray' && e.mode === 0)).toBe(true);
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    expect(origCode).not.toBe(0x0009);
    assertNeverSent020402(mock);
  });

  it('restore timing (e): Step 6b mode flip after Plan A commits -> Plan B does not run, whyModeChanged, no stop, quiet follow', async () => {
    const { mock, device, mkbw, keymap, perf, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    await perf.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const origPress = perf.values[qKey.id].normalPress;

    keymap.applyKeycode([qKey.id], 0x0005);
    perf.apply([qKey.id], () => ({ normalPress: origPress === 1.5 ? 2.0 : 1.5 }), 'press');
    await sync.flush();

    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      if (g === SAVE_GROUP.LAYOUT) mock.setHardwareSystemMode(1);
    });
    clearToasts();
    const startE = mock.frameLog.length;
    const resE = await mkbw.restoreFromBaseline(0);
    expect(resE.ok).toBe(false);
    expect(resE.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phasePlanA'),
      reason: tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }),
    }));
    expect(mock.frameLog.slice(startE).filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toEqual([]); // Plan B did NOT run!
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    assertNeverSent020402(mock);
  });

  it('restore timing (f): mode flip during Plan B perf write -> caught by Step 12 Final read before compareAfterRestore, whyModeChanged, quiet follow', async () => {
    const { mock, device, mkbw, perf, sync } = await connectG60({ keymapBanks: true });
    await perf.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const origPress = perf.values[qKey.id].normalPress;

    perf.apply([qKey.id], () => ({ normalPress: origPress === 1.5 ? 2.0 : 1.5 }), 'press');
    await sync.flush();

    const macBeforeF = snapshotRamAndFlash(mock, 1);
    const origSetPerf = mock.setPerformance.bind(mock);
    vi.spyOn(mock, 'setPerformance').mockImplementationOnce(async (pos, p) => {
      const r = await origSetPerf(pos, p);
      mock.setHardwareSystemMode(1);
      return r;
    });
    clearToasts();
    const resF = await mkbw.restoreFromBaseline(0);
    expect(resF.ok).toBe(false);
    expect(resF.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phaseVerify'),
      reason: tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }),
    }));
    expect(resF.message).not.toContain('vẫn khác');
    assertNoOtherProfileText(resF.message);
    expectBankUnchanged(mock, 1, macBeforeF);
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    assertNeverSent020402(mock);
  });

  it('restore timing (g): mode flip during Step 12 Final read -> phaseVerify + whyModeChanged, quiet follow', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const origGetRow = mock.getKeymapRow.bind(mock);
    let keymapReadCount = 0;
    const rowsPerFull = 4 * device.rows.length;
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (l, r) => {
      keymapReadCount++;
      // Flip during the SECOND full keymap read (Final read, right after its first row)
      if (keymapReadCount === rowsPerFull + 1) mock.setHardwareSystemMode(1);
      return origGetRow(l, r);
    });
    clearToasts();
    const resG = await mkbw.restoreFromBaseline(0);
    expect(resG.ok).toBe(false);
    expect(resG.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phaseVerify'),
      reason: tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }),
    }));
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    assertNeverSent020402(mock);
  });

  it('restore that ends well in a mode the app did not know yet follows it quietly after slot release', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    // Take a macOS backup file
    mock.setHardwareSystemMode(1);
    const macExp = await mkbw.rebackupProfile();
    expect(macExp.backup.global.systemMode).toBe(1);
    // Simulate app still thinking mode is 0 while keyboard is in macOS (1)
    device.keyboardMode = 0;

    clearToasts();
    const res = await mkbw.restoreFromFile(macExp.backup);
    expect(res.ok, res.message).toBe(true);
    expect(device.keyboardMode).toBe(1);
    // Only the restore result toast — no extra follow toast
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].text).toBe(res.message);
    assertNeverSent020402(mock);
  });
});

// ============================================================================
// 5. Generic edit batch: D50-2 (Step 6b M4) & D50-3 + M3-4 (Read-back mismatch)
// ============================================================================
describe('MODE-3 §14.6.1 generic edit batch (D50-2, D50-3, M3-4)', () => {
  it('D50-2 (Step 6b M4): mode switch after commit removes journal entries, sets no stop, shows 1 modeSwitchedWhileSaving toast, follows mode; profile change at step 6 wins', async () => {
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // 1. Mode switches right after commit, before Step 6b's 02 04 01
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      mock.setHardwareSystemMode(1);
    });
    clearToasts();
    keymap.applyKeycode([qKey.id], 0x0005);
    await sync.flush();

    expect(mkbw.journal).toEqual([]);
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(device.keyboardMode).toBe(1);
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].text).toBe(tr('sync.modeSwitchedWhileSaving', {
      mode: tr('settings.systemModeMac'),
      k: 1,
    }));

    // 2. Profile AND mode both switch after commit -> F4 profile stop wins (Step 6b 02 04 01 is NOT sent)
    mock.setHardwareSystemMode(0);
    await device.followKeyboardMode(0, 0, { quiet: true });
    await keymap.load(true);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      mock.setHardwareProfile(1);
      mock.setHardwareSystemMode(1);
    });
    const startIdx = mock.frameLog.length;
    keymap.applyKeycode([qKey.id], 0x0006);
    await sync.flush().catch(() => undefined);
    const sent = mock.frameLog.slice(startIdx).map((e) => hexPrefix(e.req, 3));
    const commitIdx = sent.indexOf('02 02 04');
    expect(commitIdx).toBeGreaterThan(0);
    // After commit: 02 03 01 detected profile 1 -> NO 02 04 01 after commit!
    expect(sent.slice(commitIdx + 1).filter((c) => c === '02 04 01')).toEqual([]);
    expect(mkbw.sessionStop?.kind).toBe('f4');
    expect(device.activeProfile).toBe(1);
    assertNeverSent020402(mock);
  });

  it('D50-3 + M3-4: keymap read-back mismatch WITH mode change -> sessionStop (modeToast), entries stray with guard mode, quiet follow; WITHOUT mode change -> boardStop', async () => {
    // Part A: mismatch WITH mode switch -> sessionStop (NOT boardStop)
    {
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
      await keymap.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      const wKey = device.keys.find((k) => k.row === 2 && k.col === 2)!;

      // Job 1 (Q) succeeds in Windows, then during Job 2 (W) keyboard flips to macOS before read-back!
      const origSet = mock.setKeycode.bind(mock);
      let calls = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
        calls++;
        await origSet(pos, code, layer);
        if (calls === 2) {
          mock.setHardwareSystemMode(1);
          ramBankOf(mock, 1)[layer][pos.row][pos.col] = 0x001a; // differs from written 0x0006
        }
      });

      const macFlashBefore = cloneBank(flashBankOf(mock, 1));
      clearToasts();
      keymap.applyKeycode([qKey.id], 0x0005);
      keymap.applyKeycode([wKey.id], 0x0006);
      await sync.flush().catch(() => undefined);

      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).not.toBeNull();
      expect(mkbw.sessionStop?.reason).toBe(tr('mkbw.stop.modeToast', { mode: tr('settings.systemModeMac') }));
      // Both job 1 and job 2 stay stray with guard's mode (0), no commit happened
      expect(mkbw.journal).toHaveLength(2);
      expect(mkbw.journal.every((e) => e.state === 'stray' && e.mode === 0)).toBe(true);
      expect(flashBankOf(mock, 1)).toEqual(macFlashBefore);
      expect(device.keyboardMode).toBe(1);
      // Exactly 1 toast: mkbw.stop.modeToast (quiet follow did not add a second toast!)
      expect(useToast().items.value).toHaveLength(1);
      expect(useToast().items.value[0].text).toBe(tr('mkbw.stop.modeToast', { mode: tr('settings.systemModeMac') }));
      assertNeverSent020402(mock);
      await device.disconnect({ flush: false });
    }

    // Part B: mismatch WITHOUT mode switch -> genuine boardStop as today
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true, quirks: { mismatchOn: '03 04' } });
      await keymap.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      keymap.applyKeycode([qKey.id], 0x0005);
      await sync.flush().catch(() => undefined);

      expect(mkbw.boardStop).not.toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      assertNeverSent020402(mock);
      await device.disconnect({ flush: false });
    }

    // Part C: mismatch with unanswered 02 04 01 -> boardStop as today
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true, quirks: { mismatchOn: '03 04' } });
      await keymap.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      const origGetMode = mock.getSystemMode.bind(mock);
      let modeReads = 0;
      vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
        modeReads++;
        if (modeReads === 2) throw new TransportTimeoutError([0x02, 0x04, 0x01]);
        return origGetMode();
      });
      keymap.applyKeycode([qKey.id], 0x0005);
      await sync.flush().catch(() => undefined);

      expect(mkbw.boardStop).not.toBeNull();
      assertNeverSent020402(mock);
    }
  });
});

// ============================================================================
// 6. Bug case #4: Journal filter, Replug check (D50-4, D50-5), M3-1 auto-check & Card, Keep
// ============================================================================
describe('MODE-3 §14.11.1 journal, replug check, M3-1, Keep, and card', () => {
  it('shared journal mode filter (isOtherModeEntry / partitionJournalByMode)', () => {
    expect(isOtherModeEntry({ mode: 0 }, 1)).toBe(true);
    expect(isOtherModeEntry({ mode: 0 }, 0)).toBe(false);
    expect(isOtherModeEntry({ mode: undefined }, 1)).toBe(false);
    expect(isOtherModeEntry({ mode: 0 }, null)).toBe(false);

    const list = [{ id: 'a', mode: 0 }, { id: 'b', mode: 1 }, { id: 'c' }];
    expect(partitionJournalByMode(list, 1)).toEqual({
      matching: [{ id: 'b', mode: 1 }, { id: 'c' }],
      otherMode: [{ id: 'a', mode: 0 }],
    });
  });

  it('Bug case #4: replug check skips other-mode entries (before N4!), reports otherMode without allMatched, restoreJournal/forceTargets/entryCoveredBySource leave them out', async () => {
    const { mock, device, mkbw, perf, sync } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const origBaseline = structuredClone(mkbw.getBaseline(0)!);
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // Dirty a perf key so we can test mixed (other-mode keymap + matching perf) journal restore
    await perf.load();
    const origPerf = structuredClone(perf.values[qKey.id]);
    perf.apply([qKey.id], () => ({ normalPress: origPerf.normalPress === 1.5 ? 2.0 : 1.5 }), 'press');
    await sync.flush();

    // Replug in macOS (1) with:
    // 1. OLDER Windows entry on lwin (0x00e3 -> differs from macOS 0x00e2!)
    // 2. NEWER macOS entry on lwin (before = 0x00e2 -> MATCHES macOS 0x00e2! Must NOT use older Windows entry as N4 reference!)
    // 3. Matching perf entry on qKey (differs -> can be restored!)
    const mock2 = mock.replug();
    mock2.setHardwareSystemMode(1);
    const macBefore = snapshotRamAndFlash(mock2, 1);

    const winEntry: MkbwJournalEntry = {
      id: 'old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
      targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e3 }],
      state: 'stray', mode: 0,
    };
    const macEntry: MkbwJournalEntry = {
      id: 'old:2', profile: 0, kind: 'keymap', applied: 'onCommit',
      targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e2 }],
      state: 'stray', mode: 1,
    };
    const perfEntry: MkbwJournalEntry = {
      id: 'old:3', profile: 0, kind: 'perf', applied: 'onCommit',
      targets: [{ target: `perf:${qKey.row},${qKey.col}`, before: origPerf }],
      state: 'stray',
    };
    seedRecord(kbKey, { v: 2, baselines: rec.baselines, journal: [winEntry, macEntry, perfEntry] });

    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();

    // macEntry matched macOS 0x00e2 and was REMOVED (proving N4 did NOT take winEntry as reference)!
    // winEntry was NOT compared and stayed 'stray' (NOT 'differs'); perfEntry became 'differs'!
    expect(m2.journal.map((e) => ({ id: e.id, state: e.state, mode: e.mode }))).toEqual([
      { id: 'old:1', state: 'stray', mode: 0 },
      { id: 'old:3', state: 'differs', mode: undefined },
    ]);
    expect(m2.otherModeJournalIds.has('old:1')).toBe(true);
    expect(m2.lastReplugCheck?.otherModeCount).toBe(1);
    expect(m2.lastReplugCheck?.message).toContain(tr('mkbw.replug.otherMode', { k: 1, mode: tr('settings.systemModeWin') }));
    expect(m2.lastReplugCheck?.message).toContain(tr('mkbw.replug.stillDiff', { k: 1 }));
    // Still blocks writes
    expect(m2.hasBlockingJournal).toBe(true);
    expect(m2.writesActive).toBe(false);

    // Card shows k=1 on "Khôi phục 1 giá trị" (excluding winEntry), offers Keep AND "Đọc lại" (M3-1)
    const w = await mountCard();
    expect(w.get('[data-testid="mkbw-restore-journal"]').text()).toBe(tr('mkbw.replug.restoreK', { k: 1 }));
    expect(w.find('[data-testid="mkbw-replug-retry"]').exists()).toBe(true);
    expect(w.find('[data-testid="mkbw-keep-values"]').exists()).toBe(true);

    // restoreJournal restores ONLY perfEntry, settles ONLY perfEntry, leaves winEntry untouched, appends otherMode, macOS keymap RAM+flash unchanged!
    const resMix = await m2.restoreJournal();
    expect(resMix.ok, resMix.message).toBe(true);
    expect(resMix.message).toContain(tr('mkbw.restore.done', { n: 1 }));
    expect(resMix.message).toContain(tr('mkbw.replug.otherMode', { k: 1, mode: tr('settings.systemModeWin') }));
    expect(m2.journal.map((e) => e.id)).toEqual(['old:1']);
    expectBankUnchanged(mock2, 1, macBefore);

    // Now ONLY winEntry remains -> replug check does NOT say "all matched", card hides "Khôi phục {k} giá trị", restoreJournal refuses with 0 writes!
    await m2.waitForFactsRead();
    await flushPromises();
    expect(m2.lastReplugCheck?.message).toBe(tr('mkbw.replug.otherMode', { k: 1, mode: tr('settings.systemModeWin') }));
    expect(m2.lastReplugCheck?.message).not.toContain(tr('mkbw.replug.allMatched', { n: 0 }));
    expect(w.find('[data-testid="mkbw-restore-journal"]').exists()).toBe(false);
    expect(w.find('[data-testid="mkbw-keep-values"]').exists()).toBe(true);
    expect(w.find('[data-testid="mkbw-replug-retry"]').exists()).toBe(true);

    const jStart = mock2.frameLog.length;
    const resOnlyOther = await m2.restoreJournal();
    expect(resOnlyOther.ok).toBe(false);
    expect(resOnlyOther.message).toBe(tr('mkbw.replug.otherMode', { k: 1, mode: tr('settings.systemModeWin') }));
    expect(mock2.frameLog.slice(jStart).filter((e) => isWriteCommand(e.req))).toEqual([]);
    expectBankUnchanged(mock2, 1, macBefore);

    // forceTargets & entryCoveredBySource on a macOS file restore: winEntry is left out of BOTH (no forced keymap write, winEntry stays in journal!)
    const macFile = structuredClone(origBaseline);
    macFile.global.systemMode = 1;
    // Set macFile's keymap to match mock2's current macOS bank so 0 keymap writes are needed unless forceTargets erroneously includes winEntry!
    for (let layer = 0; layer < 4; layer++) {
      for (const k of d2.keys) {
        const code = ramBankOf(mock2, 1)[layer][k.row][k.col];
        macFile.keymap[String(layer)][`${k.row},${k.col}`] = {
          value: code,
          hex: `${(code & 0xff).toString(16).padStart(2, '0')} ${((code >> 8) & 0xff).toString(16).padStart(2, '0')}`,
        };
      }
    }
    const fStart = mock2.frameLog.length;
    const resMacFile = await m2.restoreFromFile(macFile);
    expect(resMacFile.ok, resMacFile.message).toBe(true);
    expect(mock2.frameLog.slice(fStart).filter((e) => e.req[0] === 0x03 && e.req[1] === 0x04)).toEqual([]);
    expect(m2.journal.map((e) => e.id)).toEqual(['old:1']);
    assertNeverSent020402(mock2);
  });

  it('T2 (§14.12.1 step 3, forceTargets): same-mode baseline restore leaves out other-mode open onCommit keymap entry whose value already equals baseline', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    // Replug in Windows (0) with an open onCommit keymap entry of the OTHER mode (macOS, 1) naming lwin,
    // whose Windows value already equals the Windows baseline.
    const mock2 = mock.replug();
    const winBefore = snapshotRamAndFlash(mock2, 0);
    const macBefore = snapshotRamAndFlash(mock2, 1);
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e2 }],
        state: 'stray', mode: 1,
      }],
    });

    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    expect(d2.keyboardMode).toBe(0);
    expect(m2.getBaseline(0)?.global.systemMode).toBe(0);
    expect(m2.otherModeJournalIds.has('old:1')).toBe(true);

    const startIdx = mock2.frameLog.length;
    const res = await m2.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toBe(tr('mkbw.restore.nothing'));

    // Neither a 03 04 write nor a forceTargets verify-only read (03 03) or layout commit (02 02 04) is sent.
    const sent = mock2.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x04)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x03)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x02 && r[1] === 0x02 && r[2] === SAVE_GROUP.LAYOUT)).toEqual([]);
    expect(sent.filter(isWriteCommand)).toEqual([]);
    expect(m2.journal.map((e) => e.id)).toEqual(['old:1']);
    expectBankUnchanged(mock2, 0, winBefore);
    expectBankUnchanged(mock2, 1, macBefore);
    assertNeverSent020402(mock2);
  });

  it('T3 (M3-1, never during a restore): mode change noticed by a restore with a blocking mode entry runs the replug check once after restore ends', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    // Save a macOS baseline so restoring it while the keyboard switched back to Windows notices the mode change.
    mock.setHardwareSystemMode(1);
    await mkbw.rebackupProfile();
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;

    // Replug in macOS (1) with a blocking Windows (0) keymap entry whose before differs from Windows default (0x00e3),
    // so the post-restore replug check marks it 'differs' without triggering auto-resume.
    const mock2 = mock.replug();
    mock2.setHardwareSystemMode(1);
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
        state: 'stray', mode: 0,
      }],
    });

    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    expect(d2.keyboardMode).toBe(1);
    expect(m2.otherModeJournalIds.has('old:1')).toBe(true);

    // Hardware flips back to Windows (0) before the idle poll; restoring the macOS baseline notices mode 0.
    mock2.setHardwareSystemMode(0);
    const startIdx = mock2.frameLog.length;
    const res = await m2.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    expect(res.message).toBe(tr('mkbw.restore.whyOtherMode', {
      a: tr('settings.systemModeMac'),
      b: tr('settings.systemModeWin'),
    }));
    await m2.waitForFactsRead();

    expect(d2.keyboardMode).toBe(0);
    expect(m2.journal.map((e) => ({ id: e.id, state: e.state }))).toEqual([{ id: 'old:1', state: 'differs' }]);
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(1);

    // Exactly ONE replug check ran after the restore ended: one 03 03 key read (and 3 total 02 04 01: 1 restore start + 2 replug check).
    const sent = mock2.frameLog.slice(startIdx).map((e) => e.req);
    const keyReads = sent.filter((r) => r[0] === 0x03 && r[1] === 0x03);
    const modeReads = sent.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x01);
    expect(keyReads).toHaveLength(1);
    expect(modeReads).toHaveLength(3);
    expect(sent.filter(isWriteCommand)).toEqual([]);
    assertNeverSent020402(mock2);
  });

  it('M3-1: Windows entry open in macOS -> user switches back to Windows -> idle check follows mode, replug check runs automatically, settles entry, writes resume without reconnect', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    const mock2 = mock.replug();
    mock2.setHardwareSystemMode(1); // starts in macOS
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e3 }],
        state: 'stray', mode: 0,
      }],
    });

    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();

    expect(d2.keyboardMode).toBe(1);
    expect(m2.journal).toHaveLength(1);
    expect(m2.writesActive).toBe(false);

    // User switches keyboard back to Windows (0) -> idle check follows mode -> M3-1 runs replug check automatically!
    mock2.setHardwareSystemMode(0);
    await d2.checkKeyboardProfile();
    await m2.waitForFactsRead();
    await waitForAutoWrites(m2);

    expect(d2.keyboardMode).toBe(0);
    expect(m2.journal).toEqual([]);
    expect(m2.writesActive).toBe(true);
    expect(readStoredRecordRaw(kbKey)?.v).toBe(1);
    assertNeverSent020402(mock2);
  });

  it('D50-4: replug check mid-check mode flip retries once automatically; second flip leaves failed result with whyModeChanged', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    // Case 1: flips once between opening and closing 02 04 01 -> retries once and settles in Windows (0)!
    {
      const mock2 = mock.replug();
      mock2.setHardwareSystemMode(1); // opening read sees 1, then flips to 0 before closing read!
      seedRecord(kbKey, {
        v: 2,
        baselines: rec.baselines,
        journal: [{
          id: 'old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e3 }],
          state: 'stray', mode: 0,
        }],
      });
      const origGetMode = mock2.getSystemMode.bind(mock2);
      let reads = 0;
      vi.spyOn(mock2, 'getSystemMode').mockImplementation(async () => {
        reads++;
        const v = await origGetMode();
        if (reads === 1) mock2.setHardwareSystemMode(0);
        return v;
      });

      setActivePinia(createPinia());
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      await d2.adoptFromFirmware(mock2, true);
      await m2.waitForFactsRead();
      await waitForAutoWrites(m2);

      expect(d2.keyboardMode).toBe(0);
      expect(m2.journal).toEqual([]);
      expect(m2.writesActive).toBe(true);
      await d2.disconnect({ flush: false });
    }

    // Case 2: flips on BOTH tries -> failed result with whyModeChanged, journal untouched
    {
      const mock3 = mock.replug();
      let mode: 0 | 1 = 0;
      mock3.setHardwareSystemMode(mode);
      seedRecord(kbKey, {
        v: 2,
        baselines: rec.baselines,
        journal: [{
          id: 'old:2', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e3 }],
          state: 'stray', mode: 0,
        }],
      });
      const origGetMode = mock3.getSystemMode.bind(mock3);
      let reads = 0;
      vi.spyOn(mock3, 'getSystemMode').mockImplementation(async () => {
        reads++;
        const v = await origGetMode();
        // Flip after opening read of try 1 (read 1) and after opening read of try 2 (read 3)
        if (reads === 1 || reads === 3) {
          mode = mode === 0 ? 1 : 0;
          mock3.setHardwareSystemMode(mode);
        }
        return v;
      });

      setActivePinia(createPinia());
      const d3 = useDeviceStore();
      const m3 = useMkbwStore();
      await d3.adoptFromFirmware(mock3, true);
      await m3.waitForFactsRead();

      expect(m3.journal).toHaveLength(1);
      expect(m3.journal[0].state).toBe('stray');
      expect(m3.lastReplugCheck?.failed).toBe(true);
      expect(m3.lastReplugCheck?.message).toBe(tr('mkbw.replug.readFailed', {
        error: tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeWin') }),
      }));
      assertNeverSent020402(mock3);
    }
  });

  it('D50-5 & Keep: unanswered 02 04 01 leaves modeReads unchanged and puts mode entries in otherModeJournalIds so Keep clears them; Keep fails with modeChanged if baseline flips', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    // Replug with 02 04 01 unanswered AND NO baseline stored -> D50-5 lets Keep act on mode entry
    const mock2 = mock.replug({ quirks: { missing: '02 04 01' } });
    seedRecord(kbKey, {
      v: 2,
      baselines: {},
      journal: [{
        id: 'old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e3 }],
        state: 'stray', mode: 0,
      }],
    });

    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    vi.useFakeTimers();
    await advanceUntilSettled(d2.adoptFromFirmware(mock2, true), { stepMs: 2 });
    await advanceUntilSettled(m2.waitForFactsRead(), { stepMs: 200 });
    vi.useRealTimers();

    // modeReads did NOT flip to 'no' (stayed 'unknown') and entry is in otherModeJournalIds!
    expect(d2.modeReads).toBe('unknown');
    expect(m2.lastReplugCheck?.failed).toBe(true);
    expect(m2.otherModeJournalIds.has('old:1')).toBe(true);

    // Now restore 02 04 01 replies, and flip mode mid-Keep's baseline read -> Keep fails with mkbw.backup.modeChanged, removes NOTHING, follows mode!
    const mock3 = createGenericMock('g60', { latencyMs: 0, keymapBanks: true });
    mock3.setHardwareSystemMode(1);
    seedRecord(kbKey, {
      v: 2,
      baselines: {},
      journal: [{
        id: 'old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e3 }],
        state: 'stray', mode: 0,
      }],
    });
    setActivePinia(createPinia());
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();
    await d3.adoptFromFirmware(mock3, true);
    await m3.waitForFactsRead();
    expect(m3.otherModeJournalIds.has('old:1')).toBe(true);

    const origGetRow = mock3.getKeymapRow.bind(mock3);
    vi.spyOn(mock3, 'getKeymapRow').mockImplementationOnce(async (l, r) => {
      mock3.setHardwareSystemMode(0);
      return origGetRow(l, r);
    });
    const keepFailRes = await m3.keepCurrentValues();
    expect(keepFailRes.ok).toBe(false);
    expect(keepFailRes.reason).toBe(tr('mkbw.backup.modeChanged'));
    expect(m3.journal).toHaveLength(1); // NOTHING removed!
    expect(d3.keyboardMode).toBe(0);

    // Retry Keep cleanly on other-mode entry (now in macOS again) -> removes entry, writes come on, record v: 1!
    mock3.setHardwareSystemMode(1);
    await d3.checkKeyboardProfile();
    await m3.waitForFactsRead();
    const keepOkRes = await m3.keepCurrentValues();
    expect(keepOkRes.ok, keepOkRes.reason).toBe(true);
    expect(m3.journal).toEqual([]);
    expect(readStoredRecordRaw(kbKey)?.v).toBe(1);
    assertNeverSent020402(mock3);
  });
});

// ============================================================================
// 7. All 5 new MODE-3 i18n texts in vi, en, and zh
// ============================================================================
describe('MODE-3 i18n texts (vi, en, zh)', () => {
  it('all 5 new keys match DESIGN v6.50 & CODE-BRIEF-MODE3 verbatim across vi, en, and zh', () => {
    // vi
    setLocale('vi');
    expect(tr('mkbw.backup.modeChanged')).toBe('Bàn phím đã đổi chế độ Windows/macOS trong lúc sao lưu. Hãy thử lại.');
    expect(tr('mkbw.stop.modeToast', { mode: 'macOS' })).toBe(
      'Bàn phím đổi sang chế độ macOS trong lúc lưu nên đã dừng ghi. Rút cáp, cắm lại rồi kết nối lại để tiếp tục.',
    );
    expect(tr('mkbw.replug.otherMode', { k: 2, mode: 'Windows' })).toBe(
      '2 giá trị thuộc chế độ Windows. Đổi chế độ trên bàn phím rồi kiểm tra lại.',
    );
    expect(tr('mkbw.restore.whyOtherMode', { a: 'Windows', b: 'macOS' })).toBe(
      'Bản sao lưu thuộc chế độ Windows, bàn phím đang ở chế độ macOS. Đổi chế độ trên bàn phím rồi khôi phục lại.',
    );
    expect(tr('mkbw.restore.whyModeChanged', { mode: 'macOS' })).toBe('Bàn phím đã chuyển sang chế độ macOS.');

    // en (including singular/plural on mkbw.replug.otherMode)
    setLocale('en');
    expect(en['mkbw.backup.modeChanged']).toBe('The keyboard switched its Windows/macOS mode during the backup. Try again.');
    expect(tr('mkbw.stop.modeToast', { mode: 'macOS' })).toBe(
      'The keyboard switched to macOS mode while saving, so writes stopped. Unplug and replug it, then connect again to continue.',
    );
    expect(tr('mkbw.replug.otherMode', { k: 1, mode: 'Windows' })).toBe(
      '1 value belongs to Windows mode. Switch the mode on the keyboard, then check again.',
    );
    expect(tr('mkbw.replug.otherMode', { k: 3, mode: 'Windows' })).toBe(
      '3 values belong to Windows mode. Switch the mode on the keyboard, then check again.',
    );
    expect(tr('mkbw.restore.whyOtherMode', { a: 'Windows', b: 'macOS' })).toBe(
      'The backup is for Windows mode, but the keyboard is in macOS mode. Switch the mode on the keyboard, then restore again.',
    );
    expect(tr('mkbw.restore.whyModeChanged', { mode: 'macOS' })).toBe('The keyboard switched to macOS mode.');

    // zh
    expect(zh['mkbw.backup.modeChanged']).toBe('备份期间键盘切换了 Windows/macOS 模式。请重试。');
    expect(zh['mkbw.stop.modeToast']).toBe('保存期间键盘切换到了 {mode} 模式，写入已停止。请拔下并重新插入键盘，然后重新连接以继续。');
    expect(zh['mkbw.replug.otherMode']).toBe('{k} 个值属于 {mode} 模式。请在键盘上切换模式后重新检查。');
    expect(zh['mkbw.restore.whyOtherMode']).toBe('备份属于 {a} 模式，而键盘处于 {b} 模式。请在键盘上切换模式后再恢复。');
    expect(zh['mkbw.restore.whyModeChanged']).toBe('键盘已切换到 {mode} 模式。');
  });
});

// ============================================================================
// 8. N1 (generic runner modeGuard.after): dropped keymap counts & stop toast preservation
// ============================================================================
describe('N1 (generic runner modeGuard.after): dropped keymap counts and stop-toast preservation', () => {
  it('generic modeGuard.after: 2 more edits queued meanwhile -> Check 3 keys + Dropped 2 to Windows keymap', async () => {
    setLocale('en');
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    const ks = device.keys.filter((k) => k.row === 2).slice(0, 5);

    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      mock.setHardwareSystemMode(1);
      keymap.applyKeycode([ks[3].id, ks[4].id], 0x0006);
    });

    clearToasts();
    keymap.applyKeycode([ks[0].id, ks[1].id, ks[2].id], 0x0005);
    await sync.flush();

    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(device.keyboardMode).toBe(1);
    expect(sync.state).toBe('saved');
    expect(sync.pendingCount()).toBe(0);
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].kind).toBe('warn');
    expect(useToast().items.value[0].text).toBe(
      `${tr('sync.modeSwitchedWhileSaving', { mode: tr('settings.systemModeMac'), k: 3 })} ${tr('device.keyboardModeAlsoDropped', { mode: tr('settings.systemModeWin'), k: 2 })}`,
    );
    assertNeverSent020402(mock);
  });

  it('generic modeGuard.after: first write dropped unwritten (rule (a)) -> Check 2 keys + Dropped 1, 1 warn toast only', async () => {
    setLocale('en');
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    const ks = device.keys.filter((k) => k.row === 2).slice(0, 3);

    const origSet = mock.setKeycode.bind(mock);
    let calls = 0;
    vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
      calls++;
      if (calls === 1) throw new PermanentSyncError('rule-a refusal');
      return origSet(pos, code, layer);
    });
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      mock.setHardwareSystemMode(1);
    });

    clearToasts();
    keymap.applyKeycode(ks.map((k) => k.id), 0x0005);
    await sync.flush().catch(() => undefined);

    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.journal).toEqual([]);
    expect(device.keyboardMode).toBe(1);
    expect(sync.state).toBe('saved');
    expect(sync.pendingCount()).toBe(0);
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].kind).toBe('warn');
    expect(useToast().items.value[0].text).toBe(
      `${tr('sync.modeSwitchedWhileSaving', { mode: tr('settings.systemModeMac'), k: 2 })} ${tr('device.keyboardModeAlsoDropped', { mode: tr('settings.systemModeWin'), k: 1 })}`,
    );
    assertNeverSent020402(mock);
  });

  it('generic modeGuard.after: rule (a) dropped write + newer queued edit on the same key + another key -> Check 2 keys + Dropped 2 (counts once)', async () => {
    setLocale('en');
    const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    const ks = device.keys.filter((k) => k.row === 2).slice(0, 4);

    const origSet = mock.setKeycode.bind(mock);
    let calls = 0;
    vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
      calls++;
      if (calls === 1) throw new PermanentSyncError('rule-a refusal');
      return origSet(pos, code, layer);
    });
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      mock.setHardwareSystemMode(1);
      // Re-edit ks[0] (same key that failed rule (a)) and edit ks[3] (new key).
      keymap.applyKeycode([ks[0].id, ks[3].id], 0x0006);
    });

    clearToasts();
    keymap.applyKeycode([ks[0].id, ks[1].id, ks[2].id], 0x0005);
    await sync.flush().catch(() => undefined);

    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(device.keyboardMode).toBe(1);
    expect(sync.state).toBe('saved');
    expect(sync.pendingCount()).toBe(0);
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].kind).toBe('warn');
    expect(useToast().items.value[0].text).toBe(
      `${tr('sync.modeSwitchedWhileSaving', { mode: tr('settings.systemModeMac'), k: 2 })} ${tr('device.keyboardModeAlsoDropped', { mode: tr('settings.systemModeWin'), k: 2 })}`,
    );
    assertNeverSent020402(mock);
  });

  it('generic batch ending in a stop keeps its stop toast only (D50-3 mode stop & Step 7 unexpected stop after modeGuard.after)', async () => {
    setLocale('en');

    // A. D50-3 read-back mismatch due to mode switch with extra keymap edits queued -> stop toast ONLY.
    {
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
      await keymap.load();
      const ks = device.keys.filter((k) => k.row === 2).slice(0, 4);

      const origSet = mock.setKeycode.bind(mock);
      let calls = 0;
      vi.spyOn(mock, 'setKeycode').mockImplementation(async (pos, code, layer) => {
        calls++;
        await origSet(pos, code, layer);
        if (calls === 2) {
          mock.setHardwareSystemMode(1);
          ramBankOf(mock, 1)[layer][pos.row][pos.col] = 0x001a;
          keymap.applyKeycode([ks[2].id, ks[3].id], 0x0007);
        }
      });

      clearToasts();
      keymap.applyKeycode([ks[0].id, ks[1].id], 0x0005);
      await sync.flush().catch(() => undefined);

      expect(mkbw.sessionStop).not.toBeNull();
      expect(device.keyboardMode).toBe(1);
      expect(useToast().items.value).toHaveLength(1);
      expect(useToast().items.value[0].kind).toBe('error');
      expect(useToast().items.value[0].text).toBe(tr('mkbw.stop.modeToast', { mode: tr('settings.systemModeMac') }));
      assertNeverSent020402(mock);
      await device.disconnect({ flush: false });
    }

    // B. Step 6b catches modeGuard.after, then Step 7 storage save fails -> storage session stop toast ONLY (no modeSwitchedWhileSaving toast).
    {
      setActivePinia(createPinia());
      localStorage.clear();
      clearToasts();
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
      await keymap.load();
      const ks = device.keys.filter((k) => k.row === 2).slice(0, 3);

      const origCommit = mock.commit.bind(mock);
      vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
        await origCommit(g);
        mock.setHardwareSystemMode(1);
        keymap.applyKeycode([ks[2].id], 0x0006);
      });
      // Make localStorage.setItem fail in Step 7 (journalRemove) right after Step 6b sets modeGuard.after.
      const origGetMode = mock.getSystemMode.bind(mock);
      let modeReads = 0;
      let setItemSpy: ReturnType<typeof vi.spyOn> | undefined;
      vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
        modeReads++;
        const res = await origGetMode();
        if (modeReads === 2) {
          setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
            throw new Error('storage boom in step 7');
          });
        }
        return res;
      });

      clearToasts();
      keymap.applyKeycode([ks[0].id, ks[1].id], 0x0005);
      await sync.flush().catch(() => undefined);
      setItemSpy?.mockRestore();

      expect(mkbw.sessionStop?.kind).toBe('storage');
      expect(device.keyboardMode).toBe(1);
      expect(useToast().items.value).toHaveLength(1);
      expect(useToast().items.value[0].kind).toBe('error');
      expect(useToast().items.value[0].text).toBe(tr('mkbw.storage.stopSaveFailed'));
      assertNeverSent020402(mock);
    }
  });
});

// ============================================================================
// 9. MODE-3 review findings (R2, R1, R4, R3)
// ============================================================================
describe('MODE-3 review findings (R2, R1, R4, R3)', () => {
  it('R2: restore with unknown mode (/1 baseline, silent 02 04 01) neither settles nor force-writes mode-tagged journal entries; Keep stays available', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const q = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const v1 = to082Backup(mkbw.getBaseline(0)!);
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${rec.baselines[0]}`, JSON.stringify(v1));
    const winBefore = ramBankOf(mock, 0)[0][q.row][q.col];

    const mock2 = mock.replug();
    // Windows keymap holds a wrong value for Q, the entry knows the right one; keyboard is in macOS now and silent on 02 04 01.
    ramBankOf(mock2, 0)[0][q.row][q.col] = 0x0007;
    flashBankOf(mock2, 0)[0][q.row][q.col] = 0x0007;
    mock2.setHardwareSystemMode(1);
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'old:1',
        profile: 0,
        kind: 'keymap',
        applied: 'onCommit',
        targets: [{ target: `keymap:0:${q.row},${q.col}`, before: winBefore }],
        state: 'stray',
        mode: 0,
      }],
    });
    vi.spyOn(mock2, 'getSystemMode').mockRejectedValue(new TransportTimeoutError([0x02, 0x04, 0x01]));

    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    await d2.checkKeyboardProfile();
    await m2.waitForFactsRead();
    expect(d2.keyboardMode).toBeNull();
    expect(m2.otherModeJournalIds.has('old:1')).toBe(true);

    const startIdx = mock2.frameLog.length;
    const res = await m2.restoreFromBaseline(0);
    await m2.waitForFactsRead();

    expect(res.ok, res.message).toBe(true);
    // Entry with mode: 0 must NOT be settled under unknown mode, writes stay off, Windows Q stays wrong, Keep stays available.
    expect(m2.journal.map((e) => ({ id: e.id, mode: e.mode, state: e.state }))).toEqual([
      { id: 'old:1', mode: 0, state: 'stray' },
    ]);
    expect(m2.writesActive).toBe(false);
    expect(m2.otherModeJournalIds.has('old:1')).toBe(true);
    expect(ramBankOf(mock2, 0)[0][q.row][q.col]).toBe(0x0007);
    // forceTargets must NOT force-write or force-verify/commit Q on account of the mode: 0 entry either.
    const sent = mock2.frameLog.slice(startIdx).map((e) => e.req);
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x04 && r[2] === 0 && r[3] === q.row && r[4] === q.col)).toEqual([]);
    expect(sent.filter((r) => r[0] === 0x03 && r[1] === 0x03 && r[2] === 0 && r[3] === q.row && r[4] === q.col)).toEqual([]);
    assertNeverSent020402(mock2);
  });

  it('R1: mode flipping back during replug check follow reload triggers a fresh check and restores the card button', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    const mock2 = mock.replug();
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'old:1',
        profile: 0,
        kind: 'keymap',
        applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
        state: 'stray',
        mode: 0,
      }],
    });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    expect(d2.keyboardMode).toBe(0);
    expect(m2.journal[0].state).toBe('differs');

    // Keyboard switches to macOS before "Đọc lại"; while the check's followKeyboardMode(1) reloads layer 0,
    // keyboard flips back to Windows and idle poll follows it.
    mock2.setHardwareSystemMode(1);
    let modeOut = 0;
    let armed = false;
    mock2.onPacketRaw((dir, b) => {
      if (dir !== 'out') return;
      if (b[0] === 0x02 && b[1] === 0x04 && b[2] === 0x01) modeOut++;
      if (modeOut >= 2 && !armed && b[0] === 0x03 && b[1] === 0x01) {
        armed = true;
        mock2.setHardwareSystemMode(0);
        void d2.checkKeyboardProfile();
      }
    });

    await m2.runReplugCheck();
    await m2.waitForFactsRead();
    await flushPromises();
    await new Promise((q) => setTimeout(q, 30));
    await m2.waitForFactsRead();
    for (let i = 0; i < 3; i++) {
      await d2.checkKeyboardProfile();
      await m2.waitForFactsRead();
    }

    expect(armed).toBe(true);
    expect(d2.keyboardMode).toBe(0);
    expect(m2.journal.map((e) => ({ id: e.id, mode: e.mode, state: e.state }))).toEqual([
      { id: 'old:1', mode: 0, state: 'differs' },
    ]);
    expect(m2.otherModeJournalIds.size).toBe(0);
    expect(m2.lastReplugCheck?.otherModeCount).toBeUndefined();
    expect(m2.lastReplugCheck?.stillDifferentCount).toBe(1);
    const w = await mountCard();
    expect(w.find('[data-testid="mkbw-restore-journal"]').exists()).toBe(true);
    expect(w.get('[data-testid="mkbw-replug-status"]').text()).toContain(tr('mkbw.replug.stillDiff', { k: 1 }));
    assertNeverSent020402(mock2);
  });

  it('R4: a gone light entry keeps its goneJournalIds flag and Keep button when the system mode switches', async () => {
    const { mock, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;

    const mock2 = mock.replug();
    seedRecord(kbKey, {
      v: 1,
      baselines: rec.baselines,
      journal: [{
        id: 'gone:1',
        profile: 0,
        kind: 'ledPage',
        applied: 'onCommit',
        targets: [{ target: 'ledPage:0,9', before: [] }],
        state: 'stray',
      }],
    });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    await d2.checkKeyboardProfile();
    const w = await mountCard();
    await flushPromises();

    expect(d2.keyboardMode).toBe(0);
    expect(m2.goneJournalIds.has('gone:1')).toBe(true);
    expect(w.find('[data-testid="mkbw-keep-values"]').exists()).toBe(true);
    expect(w.get('[data-testid="mkbw-replug-status"]').text()).toContain(tr('mkbw.replug.gone', { k: 1 }));

    // Switch mode to macOS (1): goneJournalIds and the Keep button MUST stay intact.
    mock2.setHardwareSystemMode(1);
    await d2.checkKeyboardProfile();
    await m2.waitForFactsRead();
    await flushPromises();
    expect(d2.keyboardMode).toBe(1);
    expect(m2.goneJournalIds.has('gone:1')).toBe(true);
    expect(w.find('[data-testid="mkbw-keep-values"]').exists()).toBe(true);

    // Switch back to Windows (0): still intact, and Keep still clears it.
    mock2.setHardwareSystemMode(0);
    await d2.checkKeyboardProfile();
    await m2.waitForFactsRead();
    await flushPromises();
    expect(d2.keyboardMode).toBe(0);
    expect(m2.goneJournalIds.has('gone:1')).toBe(true);
    expect(w.find('[data-testid="mkbw-keep-values"]').exists()).toBe(true);

    const keepRes = await m2.keepCurrentValues();
    expect(keepRes.ok, keepRes.reason).toBe(true);
    expect(m2.journal).toEqual([]);
    assertNeverSent020402(mock2);
  });

  it('R3: mode switch between connect-time layer 0 read and first facts-read 02 04 01 updates device.layer0 without extra frames', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0, keymapBanks: true });
    // Connect reads layer 0 in Windows (0); right before facts read's first 02 04 01, hardware flips to macOS (1).
    const origGetMode = mock.getSystemMode.bind(mock);
    let flipped = false;
    vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
      if (!flipped) {
        flipped = true;
        mock.setHardwareSystemMode(1);
      }
      return origGetMode();
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);

    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    const lalt = device.keys.find((k) => k.row === 5 && k.col === 2)!;
    expect(flipped).toBe(true);
    expect(device.keyboardMode).toBe(1);
    expect(mkbw.getBaseline(0)?.global.systemMode).toBe(1);
    // device.layer0 now carries macOS labels (LAlt at 5,1 = 0x00e2, Cmd at 5,2 = 0x00e3), taken from the facts read!
    expect(device.layer0[lwin.id]).toBe(0x00e2);
    expect(device.layer0[lalt.id]).toBe(0x00e3);
    // Zero extra frames after facts read's closing 02 04 01 + 02 03 01.
    const cmds = mock.frameLog.map((e) => hexPrefix(e.req, 3));
    expect(cmds.slice(-2)).toEqual(['02 04 01', '02 03 01']);
    assertNeverSent020402(mock);
  });

  it('A9: profile switched while facts read follows mode does not adopt the old profile layer 0', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const q = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // Give profile 1 and profile 2 distinct macOS layer-0 codes on Q.
    ramBankOf(mock, 1, 1)[0][q.row][q.col] = 0x0010;
    flashBankOf(mock, 1, 1)[0][q.row][q.col] = 0x0010;
    ramBankOf(mock, 1, 2)[0][q.row][q.col] = 0x0020;
    flashBankOf(mock, 1, 2)[0][q.row][q.col] = 0x0020;

    // Trigger a facts read for profile 1 in macOS (1) while the app still thinks Windows (0).
    mock.setHardwareSystemMode(1);
    mock.setHardwareProfile(1);

    const origFollow = device.followKeyboardMode.bind(device);
    const origSetLayer0 = device.setLayer0.bind(device);
    let switchedDuringFollow = false;
    const adoptedOnP2: number[] = [];
    vi.spyOn(device, 'setLayer0').mockImplementation((codes, unread) => {
      origSetLayer0(codes, unread);
      if (switchedDuringFollow && device.activeProfile === 2) adoptedOnP2.push(codes[q.id]);
    });
    vi.spyOn(device, 'followKeyboardMode').mockImplementationOnce(async (real, dropped, opts) => {
      await origFollow(real, dropped, opts);
      // While profile 1's facts read is still awaiting followReadModeAfterExclusive, keyboard moves to profile 2.
      switchedDuringFollow = true;
      mock.setHardwareProfile(2);
      await device.profileChangedOnKeyboard(2);
    });

    await device.profileChangedOnKeyboard(1);
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(switchedDuringFollow).toBe(true);
    expect(device.activeProfile).toBe(2);
    expect(device.keyboardMode).toBe(1);
    // adoptVerifiedLayer0 must NEVER adopt profile 1's layer 0 (0x0010) after moving to profile 2.
    expect(adoptedOnP2).not.toContain(0x0010);
    expect(device.layer0[q.id]).toBe(0x0020);
    assertNeverSent020402(mock);
  });

  it('A10: mode switched while facts read follows mode does not adopt the old mode layer 0', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    // Trigger a facts read for profile 1 in macOS (1) while the app still thinks Windows (0).
    mock.setHardwareSystemMode(1);
    mock.setHardwareProfile(1);

    const origFollow = device.followKeyboardMode.bind(device);
    let flippedDuringFollow = false;
    vi.spyOn(device, 'followKeyboardMode').mockImplementationOnce(async (real, dropped, opts) => {
      await origFollow(real, dropped, opts);
      // While profile 1's facts read is still awaiting followReadModeAfterExclusive, keyboard flips back to Windows (0).
      flippedDuringFollow = true;
      mock.setHardwareSystemMode(0);
      await origFollow(0, 0, { from: 1 });
    });

    await device.profileChangedOnKeyboard(1);
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(flippedDuringFollow).toBe(true);
    expect(device.activeProfile).toBe(1);
    expect(device.keyboardMode).toBe(0);
    // adoptVerifiedLayer0 must NOT overwrite Windows layer 0 (0x00e3) with the stale macOS backup (0x00e2).
    expect(device.layer0[lwin.id]).toBe(0x00e3);
    assertNeverSent020402(mock);
  });

  it('A5: restore with unknown mode does not count a mode-tagged journal entry with unusable before as unusable', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const q = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const v1 = to082Backup(mkbw.getBaseline(0)!);
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${rec.baselines[0]}`, JSON.stringify(v1));

    const mock2 = mock.replug();
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'mode-unusable:1',
        profile: 0,
        kind: 'keymap',
        applied: 'onCommit',
        targets: [{ target: `keymap:0:${q.row},${q.col}`, before: -1 }],
        state: 'stray',
        mode: 0,
      }],
    });
    vi.spyOn(mock2, 'getSystemMode').mockRejectedValue(new TransportTimeoutError([0x02, 0x04, 0x01]));

    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    expect(d2.keyboardMode).toBeNull();

    const res = await m2.restoreFromBaseline(0);
    await m2.waitForFactsRead();

    expect(res.ok, res.message).toBe(true);
    expect(res.message).not.toContain(tr('mkbw.restore.journalUnusable', { m: 1 }));
    assertNeverSent020402(mock2);
  });
});

// ============================================================================
// 10. T-1 mock contract + Section 3 MODE-3 fault coverage + Section 4 generic (G5, N2b)
// ============================================================================
describe('T-1: latencyMs 0 mocks answer asynchronously in order without setTimeout and work with fake timers', () => {
  it('both MockTransport and GenericMockTransport answer async FIFO without setTimeout under fake timers', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    // 1. AE64 MockTransport with latencyMs: 0
    const ae64 = new MockTransport({ latencyMs: 0, fastLedReplies: false });
    let ae64Sync = false;
    const order1: number[] = [];
    const p1 = ae64.getActiveProfile().then(() => { ae64Sync = true; order1.push(1); });
    const p2 = ae64.getSystemMode().then(() => { order1.push(2); });
    const p3 = ae64.getProfileCount().then(() => { order1.push(3); });
    expect(ae64Sync).toBe(false); // must be asynchronous
    await Promise.all([p1, p2, p3]);
    expect(order1).toEqual([1, 2, 3]);
    await ae64.close();

    // 2. GenericMockTransport with latencyMs: 0
    const gen = createGenericMock('g60', { latencyMs: 0 });
    let genSync = false;
    const order2: number[] = [];
    const g1 = gen.getActiveProfile().then(() => { genSync = true; order2.push(1); });
    const g2 = gen.getSystemMode().then(() => { order2.push(2); });
    const g3 = gen.getProfileCount().then(() => { order2.push(3); });
    expect(genSync).toBe(false); // must be asynchronous
    await Promise.all([g1, g2, g3]);
    expect(order2).toEqual([1, 2, 3]);
    await gen.close();

    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });
});

describe('MODE-3 review §3 fault guards (safety first)', () => {
  it('Y17, M51, Y18: D50-3 keymap mismatch stop (edit, restore, and runner-only backstop) stops transport, disables writes, and logs written + read-back bytes', async () => {
    // 1. Edit batch D50-3 mismatch with mkbw hooks: writesEnabled off, transport stopped & refuses direct write, writeLog has written+readBack bytes (M51 + Y18).
    {
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
      await keymap.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      const origSet = mock.setKeycode.bind(mock);
      vi.spyOn(mock, 'setKeycode').mockImplementationOnce(async (pos, code, layer) => {
        await origSet(pos, code, layer);
        mock.setHardwareSystemMode(1);
        ramBankOf(mock, 1)[layer][pos.row][pos.col] = 0x001a;
      });

      keymap.applyKeycode([qKey.id], 0x0005);
      await sync.flush().catch(() => undefined);

      expect(mkbw.writesEnabled).toBe(false);
      expect(mkbw.writesActive).toBe(false);
      expect(mock.genericStopped).not.toBeNull();
      expect(mock.hasGenericGrant).toBe(false);
      await expect(mock.setKeycode(qKey, 0x0006, 0)).rejects.toThrow();

      // Y18: write log entry records non-empty written and readBack hex frames.
      const mismatchLog = mkbw.writeLog.find((entry) => entry.kind === 'keymap' && entry.result === 'mismatch');
      expect(mismatchLog).toBeDefined();
      expect(mismatchLog!.written.some((h) => h.startsWith('03 04'))).toBe(true);
      expect(mismatchLog!.readBack.some((h) => h.startsWith('03 03'))).toBe(true);
      await device.disconnect({ flush: false });
    }

    // 2. Restore D50-3 mismatch: writesEnabled off, transport stopped & refuses direct write (M51).
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
      await keymap.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      keymap.applyKeycode([qKey.id], 0x0008);
      await sync.flush();

      const origSet = mock.setKeycode.bind(mock);
      vi.spyOn(mock, 'setKeycode').mockImplementationOnce(async (pos, code, layer) => {
        await origSet(pos, code, layer);
        mock.setHardwareSystemMode(1);
        ramBankOf(mock, 1)[layer][pos.row][pos.col] = 0x0009;
      });
      const res = await mkbw.restoreFromBaseline(0);
      expect(res.ok).toBe(false);
      expect(mkbw.writesEnabled).toBe(false);
      expect(mkbw.writesActive).toBe(false);
      expect(mock.genericStopped).not.toBeNull();
      expect(mock.hasGenericGrant).toBe(false);
      await expect(mock.setKeycode(qKey, 0x0006, 0)).rejects.toThrow();
      await device.disconnect({ flush: false });
    }

    // 3. Runner-only D50-3 mismatch without onModeStop hook: ensureTransportStopped stops the transport itself (Y17).
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, sync } = await connectG60({ keymapBanks: true });
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      const origCode = await mock.getKeycode(qKey, 0);
      sync.setGenericHooks({});
      mock.grantGenericWrites(['keymap']);
      const origSet = mock.setKeycode.bind(mock);
      vi.spyOn(mock, 'setKeycode').mockImplementationOnce(async (pos, code, layer) => {
        await origSet(pos, code, layer);
        mock.setHardwareSystemMode(1);
        ramBankOf(mock, 1)[layer][pos.row][pos.col] = 0x001b;
      });

      const outcome = { reported: false, text: '', source: 'other' as const };
      const ok = await sync.runGenericBatch([{
        key: 'keymap:0:0:q',
        kind: 'keymap',
        group: SAVE_GROUP.LAYOUT,
        profile: 0,
        keymapMode: 0,
        label: 'Q',
        targets: [{ target: `keymap:0:${qKey.row},${qKey.col}`, before: origCode }],
        write: async (t) => { await t.setKeycode(qKey, 0x0005, 0); },
        verify: async (t) => (await t.getKeycode(qKey, 0)) === 0x0005,
      }], { mode: 'edit', outcome });
      expect(ok, `outcome=${JSON.stringify(outcome)} detail=${sync.lastErrorDetail}`).toBe(false);
      expect(mock.genericStopped, `outcome=${JSON.stringify(outcome)} detail=${sync.lastErrorDetail}`).not.toBeNull();
      expect(mock.hasGenericGrant).toBe(false);
      await expect(mock.setKeycode(qKey, 0x0006, 0)).rejects.toThrow();
    }
  });

  it('Y14, Y15: connection lost at mode read after keymap mismatch (Y14) and after commits (Y15) -> sync.lost, no stop, entries stay', async () => {
    // Y14: connection lost during the mismatch 02 04 01 read -> sync.lost, NO board/session stop, entry stays.
    {
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true, quirks: { mismatchOn: '03 04' } });
      const kbKey = mkbw.activeKbKey!;
      await keymap.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

      const origGetMode = mock.getSystemMode.bind(mock);
      let modeCalls = 0;
      vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
        modeCalls++;
        if (modeCalls === 2) {
          mock.replug();
          throw new Error('disconnected');
        }
        return origGetMode();
      });

      keymap.applyKeycode([qKey.id], 0x0005);
      await expect(sync.flush()).rejects.toThrow(tr('sync.lost'));
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      expect(rec.stop).toBeNull();
      expect(rec.journal).toHaveLength(1);
    }

    // Y15: connection lost during Step 6b's 02 04 01 read after commits -> sync.lost, no stop, entry stays (not removed by Step 7).
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, mkbw, keymap, sync } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      await keymap.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

      const origGetMode = mock.getSystemMode.bind(mock);
      let modeCalls = 0;
      vi.spyOn(mock, 'getSystemMode').mockImplementation(async () => {
        modeCalls++;
        if (modeCalls === 2) {
          mock.replug();
          throw new Error('disconnected');
        }
        return origGetMode();
      });

      keymap.applyKeycode([qKey.id], 0x0005);
      await expect(sync.flush()).rejects.toThrow(tr('sync.lost'));
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      expect(rec.stop).toBeNull();
      expect(rec.journal).toHaveLength(1);
    }
  });

  it('Y2: a light write reading back wrong when mode also switched causes a normal mismatch boardStop and sends no 02 04 01 for it', async () => {
    const { mock, device, mkbw, keymap, lighting, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    await lighting.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // Put a keymap job in the same batch so modeGuard.real is populated (0); make the lighting write mismatch AND flip mode.
    const origSetBase = mock.setLightingBase.bind(mock);
    let lightWriteIdx = -1;
    vi.spyOn(mock, 'setLightingBase').mockImplementationOnce(async (b) => {
      lightWriteIdx = mock.frameLog.length;
      await origSetBase(b);
      mock.setHardwareSystemMode(1);
    });
    const origGetBase = mock.getLightingBase.bind(mock);
    vi.spyOn(mock, 'getLightingBase').mockImplementationOnce(async (area) => {
      const base = await origGetBase(area);
      return { ...base, brightness: (base.brightness + 17) % 100 };
    });

    lighting.applyBase(0, { brightness: 55 }, 'brightness');
    keymap.applyKeycode([qKey.id], 0x0005);
    await sync.flush().catch(() => undefined);

    expect(lightWriteIdx).toBeGreaterThanOrEqual(0);
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    const afterLight = mock.frameLog.slice(lightWriteIdx).map((e) => e.req);
    expect(afterLight.filter((r) => r[0] === 0x02 && r[1] === 0x04 && r[2] === 0x01)).toEqual([]);
    assertNeverSent020402(mock);
  });

  it('M27, M28: closing 02 04 01 lost during replug check lets Keep clear mode-bearing entries but NOT plain entries', async () => {
    const { mock, device, mkbw, perf } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    await perf.load();
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const qPerf = structuredClone(perf.values[qKey.id]);

    const mock2 = mock.replug();
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [
        {
          id: 'mode:1', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
          state: 'stray', mode: 0,
        },
        {
          id: 'plain:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${qKey.row},${qKey.col}`, before: qPerf }],
          state: 'stray',
        },
      ],
    });
    // Opening 02 04 01 succeeds (0), closing 02 04 01 fails with timeout!
    const origGetMode = mock2.getSystemMode.bind(mock2);
    let modeCalls = 0;
    vi.spyOn(mock2, 'getSystemMode').mockImplementation(async () => {
      modeCalls++;
      if (modeCalls === 2) throw new TransportTimeoutError([0x02, 0x04, 0x01]);
      return origGetMode();
    });

    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();

    expect(modeCalls).toBe(2);
    expect(m2.lastReplugCheck?.failed).toBe(true);
    expect(m2.otherModeJournalIds.has('mode:1')).toBe(true); // M27
    expect(m2.otherModeJournalIds.has('plain:1')).toBe(false); // M28

    // Keep clears ONLY mode:1, leaving plain:1 untouched.
    const keepRes = await m2.keepCurrentValues();
    expect(keepRes.ok, keepRes.reason).toBe(true);
    expect(m2.journal.map((e) => e.id)).toEqual(['plain:1']);
    assertNeverSent020402(mock2);
  });

  it('M17: Keep on a stray entry of the app\'s own mode when check could not read 02 04 01 is allowed via otherModeJournalIds', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    // App knows keyboardMode === 0 (Windows); seed a stray entry ALSO of mode 0, then fail replug check's 02 04 01.
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'own:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
        state: 'stray', mode: 0,
      }],
    });
    mkbw.refresh();
    expect(device.keyboardMode).toBe(0);

    vi.spyOn(mock, 'getSystemMode').mockRejectedValueOnce(new TransportTimeoutError([0x02, 0x04, 0x01]));
    const chk = await mkbw.runReplugCheck();
    expect(chk.failed).toBe(true);
    expect(mkbw.otherModeJournalIds.has('own:1')).toBe(true);
    expect(device.keyboardMode).toBe(0); // same mode as entry -> isOtherModeEntry(e, 0) is false

    const res = await mkbw.keepCurrentValues();
    expect(res.ok, res.reason).toBe(true);
    expect(mkbw.journal).toEqual([]);
    assertNeverSent020402(mock);
  });

  it('M8, Y10, Y11: ensureBaseline retries once on mid-read flip (M8) and edit batch follows mode on both mid-read flip (Y10) and pre-read mode difference (Y11)', async () => {
    // Part 1 (M8 + Y10): mode switches during ensureBaseline's first read -> second read stores clean macOS baseline, edit succeeds, app follows macOS (labels + keymap).
    {
      const { mock, device, mkbw, keymap, perf, sync } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      await keymap.load();
      await perf.load();
      const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      expect(device.keyboardMode).toBe(0);
      expect(keymap.values[0][lwin.id]).toBe(0x00e3);

      // Remove baseline so the perf edit invokes ensureBaseline with guardMode === null.
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${rec.baselines[0]}`);
      mkbw.refresh();
      expect(mkbw.hasBaseline(0)).toBe(false);

      const origGetRow = mock.getKeymapRow.bind(mock);
      let flipped = false;
      vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (l, r) => {
        if (!flipped && l === 1 && r === 3) {
          flipped = true;
          mock.setHardwareSystemMode(1);
        }
        return origGetRow(l, r);
      });

      const origPress = perf.values[qKey.id].normalPress;
      perf.apply([qKey.id], () => ({ normalPress: origPress === 1.5 ? 2.0 : 1.5 }), 'press');
      await sync.flush();

      expect(flipped).toBe(true);
      expect(mkbw.getBaseline(0)?.global.systemMode).toBe(1);
      expect(device.keyboardMode).toBe(1);
      expect(device.layer0[lwin.id]).toBe(0x00e2);
      expect(keymap.loadedMode).toBe(1);
      expect(keymap.values[0][lwin.id]).toBe(0x00e2);
      await device.disconnect({ flush: false });
    }

    // Part 2 (Y11): keyboard already switched to macOS BEFORE ensureBaseline runs (no mid-read flip) -> batch follows macOS (labels + keymap).
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, mkbw, keymap, perf, sync } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      await keymap.load();
      await perf.load();
      const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${rec.baselines[0]}`);
      mkbw.refresh();
      mock.setHardwareSystemMode(1); // already macOS before ensureBaseline starts

      const origPress = perf.values[qKey.id].normalPress;
      perf.apply([qKey.id], () => ({ normalPress: origPress === 1.5 ? 2.0 : 1.5 }), 'press');
      await sync.flush();

      expect(mkbw.getBaseline(0)?.global.systemMode).toBe(1);
      expect(device.keyboardMode).toBe(1);
      expect(device.layer0[lwin.id]).toBe(0x00e2);
      expect(keymap.loadedMode).toBe(1);
      expect(keymap.values[0][lwin.id]).toBe(0x00e2);
    }
  });

  it('M23: mode watcher clears last blocking entry while writes are on and profile lacks facts -> runs case-3 facts read and writes work', async () => {
    const { mock, device, mkbw, perf, sync } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // Move keyboard to macOS (1) and let app follow; writes stay enabled.
    mock.setHardwareSystemMode(1);
    await device.checkKeyboardProfile();
    expect(device.keyboardMode).toBe(1);
    expect(mkbw.writesEnabled).toBe(true);

    // Seed a Windows (mode: 0) entry on profile 1 whose before matches profile 1's Windows bank (0x00e3).
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'p1:1', profile: 1, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x00e3 }],
        state: 'stray', mode: 0,
      }],
    });
    mkbw.refresh();

    // Switch hardware to profile 1 while in macOS: replug check sees p1:1 as other-mode, so profile 1 has NO facts yet.
    mock.setHardwareProfile(1);
    await device.checkKeyboardProfile();
    await mkbw.waitForFactsRead();
    expect(device.activeProfile).toBe(1);
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.hasBlockingJournal).toBe(true);

    // Switch hardware back to Windows (0): watcher runs replug check -> settles p1:1 -> runs case-3 facts read for profile 1!
    mock.setHardwareSystemMode(0);
    await device.checkKeyboardProfile();
    await mkbw.waitForFactsRead();

    expect(mkbw.journal).toEqual([]);
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mkbw.hasBaseline(1)).toBe(true);
    expect(mkbw.writesActive).toBe(true);

    // A write on profile 1 now succeeds.
    await perf.load(true);
    const beforePress = perf.values[qKey.id].normalPress;
    const nextPress = beforePress === 1.5 ? 2.0 : 1.5;
    perf.apply([qKey.id], () => ({ normalPress: nextPress }), 'press');
    await sync.flush();
    expect((await mock.getPerformance(qKey)).normalPress).toBeCloseTo(nextPress, 3);
    assertNeverSent020402(mock);
  });

  it('M19: after mode switch the new check fails with a read error -> card does not keep stale other-mode mark for current-mode entry', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    const mock2 = mock.replug();
    mock2.setHardwareSystemMode(1);
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'old:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
        state: 'differs', mode: 0,
      }],
    });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    expect(d2.keyboardMode).toBe(1);
    expect(m2.otherModeJournalIds.has('old:1')).toBe(true);

    const w = await mountCard();
    expect(w.find('[data-testid="mkbw-restore-journal"]').exists()).toBe(false);

    // Switch back to Windows (0), but make the new replug check fail with a keycode read error (NOT 02 04 01).
    mock2.setHardwareSystemMode(0);
    vi.spyOn(mock2, 'getKeycode').mockRejectedValueOnce(new TransportTimeoutError([0x03, 0x03]));
    await d2.checkKeyboardProfile();
    await m2.waitForFactsRead();
    await flushPromises();

    expect(d2.keyboardMode).toBe(0);
    expect(m2.lastReplugCheck?.failed).toBe(true);
    expect(m2.otherModeJournalIds.size).toBe(0);
    // Because old:1 is of the current mode (0) and state 'differs', the card shows its restore button and "vẫn khác" tag.
    expect(w.find('[data-testid="mkbw-restore-journal"]').exists()).toBe(true);
    expect(w.findAll('[data-testid="mkbw-still-diff-tag"]')).toHaveLength(1);
    expect(w.text()).toContain(tr('mkbw.replug.stillDiffTag'));
    assertNeverSent020402(mock2);
  });

  it('M49, M50: restoreStartRefusal and restoreFitCount look only at current-mode journal entries', async () => {
    // Part 1 (M50): Windows (mode 0) has deep perf on Q, macOS (mode 1) has deep perf on W -> restoreFitCount counts only the active mode's entry (1, not 2).
    {
      const { device, mkbw, perf } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      await perf.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      const wKey = device.keys.find((k) => k.row === 2 && k.col === 2)!;
      const deepQ = { ...perf.values[qKey.id], normalPress: 3.8, rtFirstTouch: 3.8 };
      const deepW = { ...perf.values[wKey.id], normalPress: 3.8, rtFirstTouch: 3.8 };

      seedRecord(kbKey, {
        v: 2,
        baselines: rec.baselines,
        journal: [
          {
            id: 'win:1', profile: 0, kind: 'keymap', applied: 'onCommit',
            targets: [{ target: `perf:${qKey.row},${qKey.col}`, before: deepQ }],
            state: 'differs', mode: 0,
          },
          {
            id: 'mac:1', profile: 0, kind: 'keymap', applied: 'onCommit',
            targets: [{ target: `perf:${wKey.row},${wKey.col}`, before: deepW }],
            state: 'differs', mode: 1,
          },
        ],
      });
      mkbw.refresh();
      device.keyboardMode = 1;
      expect(mkbw.restoreFitCount({ kind: 'journal' })).toBe(1);
      device.keyboardMode = 0;
      expect(mkbw.restoreFitCount({ kind: 'journal' })).toBe(1);
      await device.disconnect({ flush: false });
    }

    // Part 2 (M49): record layout-row-0 address failure ('03 05 00'), which refuses keymap restores (not lightBase).
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

      mock.setReplyOverride((req) => (req[0] === 0x03 && req[1] === 0x05 && req[2] === 0 ? [0x03, 0x05, 0xfe, 0x00] : undefined));
      await mock.getLayoutStyle(0).catch(() => undefined);
      mock.setReplyOverride(undefined);
      expect(mock.addressFailures.has('03 05 00')).toBe(true);

      const lightBase0 = await mock.getLightingBase(0);
      seedRecord(kbKey, {
        v: 2,
        baselines: rec.baselines,
        journal: [
          {
            id: 'win:2', profile: 0, kind: 'keymap', applied: 'onCommit',
            targets: [{ target: `keymap:0:${qKey.row},${qKey.col}`, before: 0x0014 }],
            state: 'differs', mode: 0,
          },
          {
            id: 'plain:3', profile: 0, kind: 'lightBase', applied: 'onCommit',
            targets: [{ target: 'lightBase:0', before: lightBase0 }],
            state: 'differs',
          },
        ],
      });
      mkbw.refresh();

      // In macOS (1): win:2 is other-mode -> only lightBase remains -> allowed (null).
      device.keyboardMode = 1;
      expect(mkbw.restoreStartRefusal({ kind: 'journal' })).toBeNull();
      // In Windows (0): win:2 IS in this mode -> refused for '03 05 00'.
      device.keyboardMode = 0;
      expect(mkbw.restoreStartRefusal({ kind: 'journal' })).toContain('03 05 00');
    }
  });
});

describe('MODE-3 review §3 fault guards (remaining table rows)', () => {
  it('M42, M43: restore message with other-mode entries does not report them as unusable or say "nothing to restore"', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const curName = await mock.getProfileName(0);
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

    // Switch to macOS (1), then seed:
    // 1) an atOnce matching entry whose before already equals the board -> restoredTargets.size === 0
    // 2) an other-mode (mode: 0) entry whose before is unusable ('corrupt-keycode').
    mock.setHardwareSystemMode(1);
    await device.checkKeyboardProfile();
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [
        {
          id: 'name:1', profile: 0, kind: 'profileName', applied: 'atOnce',
          targets: [{ target: 'profileName:0', before: curName }],
          state: 'differs',
        },
        {
          id: 'win:1', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 'corrupt-keycode' }],
          state: 'stray', mode: 0,
        },
      ],
    });
    mkbw.refresh();

    const res = await mkbw.restoreJournal();
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain(tr('mkbw.replug.otherMode', { k: 1, mode: tr('settings.systemModeWin') }));
    expect(res.message).not.toContain(tr('mkbw.restore.journalUnusable', { m: 1 })); // M42
    expect(res.message).not.toContain(tr('mkbw.restore.nothing')); // M43
    assertNeverSent020402(mock);
  });

  it('M36, M31, M12, M13, M15: every mode-reading path follows the new mode at once (labels and keymap page)', async () => {
    // 1. M36: restoreJournal with only other-mode entries while app thinks mode 0 and board is in macOS (1).
    {
      const { mock, device, mkbw, keymap } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
      await keymap.load();
      expect(keymap.values[0][lwin.id]).toBe(0x00e3);

      seedRecord(kbKey, {
        v: 2,
        baselines: rec.baselines,
        journal: [{
          id: 'win:1', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
          state: 'differs', mode: 0,
        }],
      });
      mkbw.refresh();
      mock.setHardwareSystemMode(1);

      const res = await mkbw.restoreJournal();
      expect(res.ok).toBe(false);
      expect(device.keyboardMode).toBe(1);
      expect(device.layer0[lwin.id]).toBe(0x00e2);
      expect(keymap.loadedMode).toBe(1);
      expect(keymap.values[0][lwin.id]).toBe(0x00e2);
      await device.disconnect({ flush: false });
    }

    // 2. M31: runReplugCheck sees board switched to macOS -> app follows at once (labels + keymap).
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, mkbw, keymap } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
      await keymap.load();
      seedRecord(kbKey, {
        v: 2,
        baselines: rec.baselines,
        journal: [{
          id: 'win:1', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
          state: 'stray', mode: 0,
        }],
      });
      mkbw.refresh();
      mock.setHardwareSystemMode(1);

      await mkbw.runReplugCheck();
      expect(device.keyboardMode).toBe(1);
      expect(device.layer0[lwin.id]).toBe(0x00e2);
      expect(keymap.loadedMode).toBe(1);
      expect(keymap.values[0][lwin.id]).toBe(0x00e2);
      await device.disconnect({ flush: false });
    }

    // 3. M12 & M13: probeFeatures follows mode both on mid-probe flip (M12) and on clean read in new mode (M13).
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, mkbw, keymap } = await connectG60({ keymapBanks: true });
      const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
      await keymap.load();

      // M12: flip mid-probe (0 -> 1)
      const origGetRow = mock.getKeymapRow.bind(mock);
      const spy = vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (l, r) => {
        if (l === 1 && r === 3) mock.setHardwareSystemMode(1);
        return origGetRow(l, r);
      });
      await expect(mkbw.probeFeatures()).rejects.toThrow(tr('mkbw.backup.modeChanged'));
      spy.mockRestore();
      expect(device.keyboardMode).toBe(1);
      expect(device.layer0[lwin.id]).toBe(0x00e2);
      expect(keymap.loadedMode).toBe(1);
      expect(keymap.values[0][lwin.id]).toBe(0x00e2);

      // M13: flip before probe (1 -> 0), probe succeeds -> follows 0
      mock.setHardwareSystemMode(0);
      await mkbw.probeFeatures();
      expect(device.keyboardMode).toBe(0);
      expect(device.layer0[lwin.id]).toBe(0x00e3);
      expect(keymap.loadedMode).toBe(0);
      expect(keymap.values[0][lwin.id]).toBe(0x00e3);
      await device.disconnect({ flush: false });
    }

    // 4. M15: keepCurrentValues reads a missing baseline in macOS while app thinks mode 0 -> follows macOS.
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, mkbw, keymap } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
      await keymap.load();
      expect(keymap.values[0][lwin.id]).toBe(0x00e3);

      // Seed a differing entry and NO baseline so Keep reads a baseline.
      seedRecord(kbKey, {
        v: 2,
        baselines: {},
        journal: [{
          id: 'win:1', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
          state: 'differs', mode: 0,
        }],
      });
      mkbw.refresh();
      mock.setHardwareSystemMode(1); // keyboard already in macOS while app still thinks 0

      const res = await mkbw.keepCurrentValues();
      expect(res.ok, res.reason).toBe(true);
      expect(device.keyboardMode).toBe(1);
      expect(device.layer0[lwin.id]).toBe(0x00e2);
      expect(keymap.loadedMode).toBe(1);
      expect(keymap.values[0][lwin.id]).toBe(0x00e2);
    }
  });

  it('Y8: profile AND mode switched during a generic edit batch -> profile follow only, one toast', async () => {
    const { mock, device, mkbw, keymap, lighting, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    await lighting.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // Keyboard is in macOS (1) at Step 1 -> keymap dropped with modeGuard.moved = 1; lighting runs, then profile switches to 1 before commit (F4 stop)!
    mock.setHardwareSystemMode(1);
    const origGetBase = mock.getLightingBase.bind(mock);
    vi.spyOn(mock, 'getLightingBase').mockImplementationOnce(async (area) => {
      const r = await origGetBase(area);
      mock.setHardwareProfile(1);
      return r;
    });

    clearToasts();
    keymap.applyKeycode([qKey.id], 0x0005);
    lighting.applyBase(0, { brightness: 55 }, 'brightness');
    await sync.flush().catch(() => undefined);

    expect(mkbw.sessionStop?.kind).toBe('f4');
    expect(device.activeProfile).toBe(1);
    // Only the profile follow ran (no separate mode follow toast); keyboardMode stays 0 until next read.
    expect(device.keyboardMode).toBe(0);
    expect(useToast().items.value).toHaveLength(1);
    expect(useToast().items.value[0].kind).toBe('error');
    assertNeverSent020402(mock);
  });

  it('M7: first mode read of a connection flips during facts read -> retry succeeds and layer 0 is read again with follow toast', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0, keymapBanks: true });
    let flipped = false;
    const origGetRow = mock.getKeymapRow.bind(mock);
    vi.spyOn(mock, 'getKeymapRow').mockImplementation(async (l, r) => {
      if (!flipped && l === 1 && r === 3 && useDeviceStore().status === 'connected') {
        flipped = true;
        mock.setHardwareSystemMode(1);
      }
      return origGetRow(l, r);
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    clearToasts();
    await device.adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);

    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    const lalt = device.keys.find((k) => k.row === 5 && k.col === 2)!;
    expect(flipped).toBe(true);
    expect(device.keyboardMode).toBe(1);
    expect(device.layer0[lwin.id]).toBe(0x00e2);
    expect(device.layer0[lalt.id]).toBe(0x00e3);
    // followKeyboardMode re-read layer 0 (03 01 00) AFTER the retry backup's closing 02 03 01 and showed 1 mode toast!
    const cmds = mock.frameLog.map((e) => hexPrefix(e.req, 3));
    const lastProfCheck = cmds.lastIndexOf('02 03 01');
    expect(cmds.slice(lastProfCheck + 1).filter((c) => c === '03 01 00')).toHaveLength(device.rows.length);
    expect(useToast().items.value.some((x) => x.text === tr('device.keyboardMode', { mode: tr('settings.systemModeMac') }))).toBe(true);
    assertNeverSent020402(mock);
  });

  it('M45: restore that ends with a mode follow reloads the keymap page AFTER the follow, once, with the new mode codes', async () => {
    const { mock, device, mkbw, keymap } = await connectG60({ keymapBanks: true });
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    mock.setHardwareSystemMode(1);
    const macExp = await mkbw.rebackupProfile();
    // Put app back in Windows view with keymap page loaded and subscribed to profile changes (as KeymapPage.vue does).
    mock.setHardwareSystemMode(0);
    await device.followKeyboardMode(0, 0, { quiet: true });
    await keymap.load(true);
    expect(keymap.loadedMode).toBe(0);
    expect(keymap.values[0][lwin.id]).toBe(0x00e3);

    // Hardware flips to macOS before restoreFromFile(macBackup).
    mock.setHardwareSystemMode(1);
    const listenerModes: Array<number | null> = [];
    const off = device.onProfileChanged(() => {
      listenerModes.push(device.keyboardMode);
    });
    const getRowSpy = vi.spyOn(mock, 'getKeymapRow');
    try {
      const res = await mkbw.restoreFromFile(macExp.backup);
      expect(res.ok, res.message).toBe(true);
      await flushPromises();
    } finally {
      off();
    }

    // onProfileChanged ran ONCE and ONLY AFTER followKeyboardMode had already set keyboardMode = 1.
    expect(listenerModes).toEqual([1]);
    // Keymap rows read: 2 full restore reads (Plan A + Final = 8*rows) + followKeyboardMode layer 0 (1*rows) + 1 reloadForgotten (4*rows) = 13*rows.
    expect(getRowSpy).toHaveBeenCalledTimes(13 * device.rows.length);
    expect(device.keyboardMode).toBe(1);
    expect(keymap.loadedMode).toBe(1);
    expect(keymap.values[0][lwin.id]).toBe(0x00e2);
    assertNeverSent020402(mock);
  });

  it('Y5: verify-only keymap jobs in a restore batch are not counted in wroteKeymapCount (no Step 6b 02 04 01 after commit)', async () => {
    const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const origCode = ramBankOf(mock, 0)[0][qKey.row][qKey.col];

    // Seed an open onCommit Windows keymap entry whose target ALREADY equals the Windows baseline ->
    // forceTargets emits a verify-only keymap job (0 real writes!) + commit(LAYOUT).
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [{
        id: 'vo:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: `keymap:0:${qKey.row},${qKey.col}`, before: origCode }],
        state: 'stray', mode: 0,
      }],
    });
    mkbw.refresh();

    // Flip mode 0 -> 1 right after commit(LAYOUT): if wroteKeymapCount wrongly counted the verify-only job,
    // Step 6b would send 02 04 01 after commit and fail in phasePlanA instead of proceeding to Plan B + Final read (phaseVerify)!
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      if (g === SAVE_GROUP.LAYOUT) mock.setHardwareSystemMode(1);
    });

    const start = mock.frameLog.length;
    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok).toBe(false);
    // Stopped at phaseVerify (Final read), NOT phasePlanA (Step 6b)!
    expect(res.message).toBe(tr('mkbw.restore.stopped', {
      what: tr('mkbw.restore.phaseVerify'),
      reason: tr('mkbw.restore.whyModeChanged', { mode: tr('settings.systemModeMac') }),
    }));
    const sent = mock.frameLog.slice(start).map((e) => hexPrefix(e.req, 3));
    const commitIdx = sent.indexOf('02 02 04');
    expect(commitIdx).toBeGreaterThan(0);
    // Immediately after 02 02 04: 02 03 01 (profile check), then directly 04 01 (Plan B perf reread) — NO 02 04 01 from Step 6b!
    expect(sent[commitIdx + 1]).toBe('02 03 01');
    expect(sent[commitIdx + 2].startsWith('04 01')).toBe(true);
    assertNeverSent020402(mock);
  });

  it('C1, C2: card with one differing entry and one other-mode entry (also in differs state) tags and counts only the current-mode entry', async () => {
    const { mock, device, mkbw, perf } = await connectG60({ keymapBanks: true });
    const kbKey = mkbw.activeKbKey!;
    const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
    await perf.load();
    const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
    const diffPerf = { ...perf.values[qKey.id], normalPress: perf.values[qKey.id].normalPress === 1.5 ? 2.0 : 1.5 };

    const mock2 = mock.replug();
    mock2.setHardwareSystemMode(1);
    seedRecord(kbKey, {
      v: 2,
      baselines: rec.baselines,
      journal: [
        {
          id: 'other:1', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
          state: 'differs', mode: 0,
        },
        {
          id: 'cur:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${qKey.row},${qKey.col}`, before: diffPerf }],
          state: 'differs',
        },
      ],
    });
    setActivePinia(createPinia());
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();

    const w = await mountCard();
    // Exactly one "vẫn khác" tag (on cur:1 only, NOT other:1 -> C1) and restore button shows k=1 (NOT 2 -> C2).
    const diffTags = w.findAll('[data-testid="mkbw-still-diff-tag"]');
    expect(diffTags).toHaveLength(1);
    expect(w.get('[data-testid="mkbw-restore-journal"]').text()).toBe(tr('mkbw.replug.restoreK', { k: 1 }));
    assertNeverSent020402(mock2);
  });

  it('script-R1: otherModeTargetCounts deduplicates two entries naming the same (profile, target)', () => {
    const entries: MkbwJournalEntry[] = [
      {
        id: 'c:1', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: 'keymap:0:5,1', before: 0x00e3 }], state: 'stray', mode: 0,
      },
      {
        id: 'c:2', profile: 0, kind: 'keymap', applied: 'onCommit',
        targets: [{ target: 'keymap:0:5,1', before: 0x0005 }], state: 'stray', mode: 0,
      },
    ];
    expect(otherModeTargetCounts(entries)).toEqual([{ mode: 0, count: 1 }]);
  });

  it('M21, M25: mode switch with only plain entries sends no replug check (M21); check\'s own follow does not start a second check or wipe otherModeJournalIds (M25)', async () => {
    // Part 1 (M21): only a plain (non-mode) blocking entry -> switching mode sends ZERO perf/replug-check frames.
    {
      const { mock, device, mkbw, perf } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      await perf.load();
      const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;
      const diffPerf = { ...perf.values[qKey.id], normalPress: perf.values[qKey.id].normalPress === 1.5 ? 2.0 : 1.5 };

      const mock2 = mock.replug();
      seedRecord(kbKey, {
        v: 1,
        baselines: rec.baselines,
        journal: [{
          id: 'plain:1', profile: 0, kind: 'perf', applied: 'onCommit',
          targets: [{ target: `perf:${qKey.row},${qKey.col}`, before: diffPerf }],
          state: 'stray',
        }],
      });
      setActivePinia(createPinia());
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      await d2.adoptFromFirmware(mock2, true);
      await m2.waitForFactsRead();
      await d2.checkKeyboardProfile(); // confirms keyboardMode = 0
      expect(d2.keyboardMode).toBe(0);

      mock2.setHardwareSystemMode(1);
      const start = mock2.frameLog.length;
      await d2.checkKeyboardProfile();
      await m2.waitForFactsRead();
      const sent = mock2.frameLog.slice(start).map((e) => e.req);
      // Only 02 03 01, 02 04 01, and follow's 03 01 layer-0 reads — ZERO 04 01 replug-check reads!
      expect(sent.filter((r) => r[0] === 0x04 && r[1] === 0x01)).toEqual([]);
      await d2.disconnect({ flush: false });
    }

    // Part 2 (M25): runReplugCheck follows mode 0 -> 1 without wiping otherModeJournalIds or starting a 2nd check.
    {
      setActivePinia(createPinia());
      localStorage.clear();
      const { mock, device, mkbw } = await connectG60({ keymapBanks: true });
      const kbKey = mkbw.activeKbKey!;
      const rec = readStoredRecordRaw(kbKey) as unknown as MkbwRecord;
      const lwin = device.keys.find((k) => k.row === 5 && k.col === 1)!;

      const mock2 = mock.replug();
      seedRecord(kbKey, {
        v: 2,
        baselines: rec.baselines,
        journal: [{
          id: 'win:1', profile: 0, kind: 'keymap', applied: 'onCommit',
          targets: [{ target: `keymap:0:${lwin.row},${lwin.col}`, before: 0x0005 }],
          state: 'stray', mode: 0,
        }],
      });
      setActivePinia(createPinia());
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      await d2.adoptFromFirmware(mock2, true);
      await m2.waitForFactsRead();
      expect(d2.keyboardMode).toBe(0);

      mock2.setHardwareSystemMode(1);
      const start = mock2.frameLog.length;
      await m2.runReplugCheck();
      await m2.waitForFactsRead();
      expect(d2.keyboardMode).toBe(1);
      expect(m2.otherModeJournalIds.has('win:1')).toBe(true); // NOT wiped by mode watcher!
      const modeReads = mock2.frameLog.slice(start).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x04 && e.req[2] === 0x01);
      expect(modeReads).toHaveLength(2); // opening + closing of ONE check only (no 2nd check)
      assertNeverSent020402(mock2);
    }
  });
});

describe('N1/N2 review §4 fault guards on generic runner (G5, N2b)', () => {
  it('G5: generic batch with an unrelated lighting job that fails permanently while mode switches keeps its own drop toast', async () => {
    setLocale('en');
    const { mock, device, mkbw, keymap, lighting, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    await lighting.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    // Lighting job fails permanently (rule (a) before first frame); keymap writes & commits, then mode flips after commit!
    vi.spyOn(mock, 'setLightingBase').mockRejectedValueOnce(new PermanentSyncError('light refused'));
    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      if (g === SAVE_GROUP.LAYOUT) mock.setHardwareSystemMode(1);
    });

    clearToasts();
    lighting.applyBase(0, { brightness: 55 }, 'brightness');
    keymap.applyKeycode([qKey.id], 0x0005);
    await sync.flush().catch(() => undefined);

    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(device.keyboardMode).toBe(1);
    // Two toasts: the mode-switch warn toast (0 dropped keymaps!) AND the lighting job's own error drop toast!
    const toasts = useToast().items.value;
    expect(toasts).toHaveLength(2);
    expect(toasts.some((x) => x.kind === 'warn' && x.text === tr('sync.modeSwitchedWhileSaving', { mode: tr('settings.systemModeMac'), k: 1 }))).toBe(true);
    expect(toasts.some((x) => x.kind === 'error' && x.text.includes('light refused'))).toBe(true);
    assertNeverSent020402(mock);
  });

  it('N2b: generic runner connection lost during followKeyboardMode(modeGuard.after) rejects flush with sync.lost', async () => {
    const { mock, device, keymap, sync } = await connectG60({ keymapBanks: true });
    await keymap.load();
    const qKey = device.keys.find((k) => k.row === 2 && k.col === 1)!;

    const origCommit = mock.commit.bind(mock);
    vi.spyOn(mock, 'commit').mockImplementationOnce(async (g) => {
      await origCommit(g);
      if (g === SAVE_GROUP.LAYOUT) mock.setHardwareSystemMode(1);
    });
    // Lose connection during followKeyboardMode's layer-0 read!
    vi.spyOn(mock, 'getKeymapRow').mockImplementationOnce(async () => {
      mock.replug();
      throw new Error('gone');
    });

    keymap.applyKeycode([qKey.id], 0x0005);
    let caught: unknown = null;
    try {
      await sync.flush();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ReportedError);
    expect((caught as Error).message).toBe(tr('sync.lost'));
    expect(device.connected).toBe(false);
    expect(sync.state).toBe('saved');
    expect(sync.pendingCount()).toBe(0);
  });
});
