// DESIGN v6.49a gate fixes (F-G-6, F-G-7, G-6-1): usable-baseline invariant across store chokepoint,
// profile switch (case 3), mid-session damage (ensureBaseline), replug auto-replace with locale-reactive notice,
// manual re-backup auto-on grant, unwrapped MkbwPageLine / ViewModeBanner refusal sentences, and verify readBack echo filtering.
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import MkbwPageLine from '../src/components/shell/MkbwPageLine.vue';
import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { validateBackupFile } from '../src/lib/mkbwRestore';
import { FAMILY, GenericMockTransport, SAVE_GROUP, TransportTimeoutError, createGenericMock } from '../src/protocol';
import type { GenericMockName } from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { ALL_WRITE_KINDS, MKBW_BACKUP_PREFIX, MKBW_RECORD_PREFIX, perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30000 });

const pinias = createPiniaTracker();
const mounted: VueWrapper[] = [];

function storedBackupKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(MKBW_BACKUP_PREFIX)) keys.push(k);
  }
  return keys;
}

function readRecord(kbKey: string): MkbwRecord | null {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  return raw ? (JSON.parse(raw) as MkbwRecord) : null;
}

function backupKeyForProfile(kbKey: string, profile: number): string | null {
  const id = readRecord(kbKey)?.baselines[profile];
  return id ? `${MKBW_BACKUP_PREFIX}${id}` : null;
}

function corruptBackupWithEmptyRow0(backupKey: string): string {
  const parsed = JSON.parse(localStorage.getItem(backupKey)!) as { identity: { layoutRowsHex: string[] } };
  parsed.identity.layoutRowsHex[0] = '';
  const raw = JSON.stringify(parsed);
  localStorage.setItem(backupKey, raw);
  return raw;
}

function isPerfOrCommitWrite(req: ArrayLike<number>): boolean {
  return (req[0] === FAMILY.PERFORMANCE && req[1] === 0x02)
    || (req[0] === FAMILY.GLOBAL && req[1] === 0x02);
}

function isAnyWriteFrame(req: ArrayLike<number>): boolean {
  return isPerfOrCommitWrite(req)
    || (req[0] === FAMILY.GLOBAL && req[1] === 0x0d && (req[2] === 0x00 || req[2] === 0x02))
    || (req[0] === FAMILY.GLOBAL && req[1] === 0x03 && (req[2] === 0x02 || req[2] === 0x04));
}

function enqueuePerfEdit(
  sync: ReturnType<typeof useSyncStore>,
  profile: number,
  orig: Awaited<ReturnType<GenericMockTransport['getPerformance']>>,
  onDrop?: () => void,
) {
  const next = { ...orig, normalPress: orig.normalPress === 1.8 ? 1.6 : 1.8, normalRelease: orig.normalPress === 1.8 ? 1.6 : 1.8 };
  sync.enqueue({
    key: `perf:p${profile}:1,0`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: 'Travel 1,0',
    targets: [{ target: 'perf:1,0', before: orig }],
    write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, next); },
    verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), next),
    ...(onDrop ? { onDrop } : {}),
  });
}

function enqueueRgbSleepEdit(sync: ReturnType<typeof useSyncStore>, before: number) {
  const next = before === 5 ? 10 : 5;
  sync.enqueue({
    key: 'rgbSleep',
    kind: 'rgbSleep',
    atOnce: true,
    label: 'RGB sleep',
    targets: [{ target: 'rgbSleep', before }],
    write: async (t) => { await t.setRgbSleep(next); },
    verify: async (t) => (await t.getRgbSleep()) === next,
  });
}

function stubEmptyRow0OnBackupRead(
  mock: GenericMockTransport,
  shouldStub: () => boolean,
  initialCached?: Awaited<ReturnType<GenericMockTransport['getLayoutStyle']>>,
) {
  const origLayout = mock.getLayoutStyle.bind(mock);
  let cachedRow0 = initialCached ?? null;
  return vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
    if (!shouldStub()) {
      const res = await origLayout(row);
      if (row === 0) cachedRow0 = res;
      return res;
    }
    if (row === 0 && cachedRow0) return cachedRow0;
    return origLayout(row);
  });
}

function stubBackupSetItemQuota() {
  const origSetItem = Storage.prototype.setItem;
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    if (k.startsWith(MKBW_BACKUP_PREFIX)) {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    }
    return origSetItem.call(this, k, v);
  });
}

function clearToasts() {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

async function mountUi() {
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/settings');
  await router.isReady();
  const banner = mount(ViewModeBanner, { global: { plugins: [router] } });
  const card = mount(GenericWriteCard, { global: { plugins: [router] } });
  const pageLine = mount(MkbwPageLine, { props: { kind: 'perf' }, global: { plugins: [router] } });
  mounted.push(banner, card, pageLine);
  return { banner, card, pageLine };
}

/** Seeds valid backups for profile 0 and profile 1, corrupts profile 1's layoutRowsHex[0], and disconnects. */
async function seedDamagedProfile2(model: GenericMockName) {
  const d0 = useDeviceStore();
  const m0 = useMkbwStore();
  await d0.connectGenericMock(model, { latencyMs: 0 });
  const p0 = await waitForAutoWrites(m0);
  const mock0 = d0.transport as GenericMockTransport;
  mock0.setHardwareProfile(1);
  d0.activeProfile = 1;
  await nextTick();
  await m0.waitForFactsRead();
  await flushPromises();
  const kbKey = m0.activeKbKey!;
  const p1Key = backupKeyForProfile(kbKey, 1)!;
  expect(p1Key).toBeTruthy();
  const damagedRaw = corruptBackupWithEmptyRow0(p1Key);
  await d0.disconnect({ flush: false });
  return { kbKey, p0Key: p0.backupKey!, p1Key, damagedRaw };
}

beforeEach(() => { fastShortTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

beforeEach(() => {
  localStorage.clear();
  installLocks();
  setLocale('en');
  fakeProfilePollInterval();
  pinias.freshPinia();
  clearToasts();
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  await pinias.disconnectAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  removeLocks();
  localStorage.clear();
});

describe('F-G-6 usable-baseline invariant', () => {
  it('(a) damaged profile 2 baseline on switch 1->2: no 04 02 / 02 02 until fresh valid baseline is stored, then edit writes', async () => {
    const { kbKey, p1Key } = await seedDamagedProfile2('gmax');

    // Reconnect on profile 0.
    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('gmax', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);

    expect(mkbw.hasBaseline(1)).toBe(false);
    expect(mkbw.getBaseline(1)).toBeNull();
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 1 })).toBe(tr('mkbw.restore.noBackup', { n: 2 }));

    const mock = device.transport as GenericMockTransport;
    const origP1Perf = await mock.getPerformance({ row: 1, col: 0 });

    // Hold the case-3 facts read triggered by switching 0 -> 1.
    let releaseRead!: () => void;
    const readGate = new Promise<void>((r) => { releaseRead = r; });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let gatedOnce = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (!gatedOnce && row === 0) {
        gatedOnce = true;
        await readGate;
      }
      return origLayout(row);
    });

    const writeSnapshots: { key: string | null; valid: boolean }[] = [];
    mock.onPacketRaw((dir, bytes) => {
      if (dir !== 'out' || !isPerfOrCommitWrite(bytes)) return;
      const curKey = backupKeyForProfile(kbKey, 1);
      const raw = curKey ? localStorage.getItem(curKey) : null;
      const valid = raw !== null && validateBackupFile(JSON.parse(raw)).ok;
      writeSnapshots.push({ key: curKey, valid });
    });

    const idxBeforeSwitch = mock.frameLog.length;
    mock.setHardwareProfile(1);
    device.activeProfile = 1;

    // Edit immediately after switch (before case-3 completes) sends no 04 02 / 02 02.
    enqueuePerfEdit(sync, 1, origP1Perf);
    await sync.flush().catch(() => undefined);
    await flushPromises();
    expect(mock.frameLog.slice(idxBeforeSwitch).some((e) => isPerfOrCommitWrite(e.req))).toBe(false);

    // Release case-3 read so profile 2's damaged baseline is replaced with a fresh validated copy.
    releaseRead();
    await mkbw.waitForFactsRead();
    await flushPromises();

    const freshKey = backupKeyForProfile(kbKey, 1);
    expect(freshKey).toBeTruthy();
    expect(freshKey).not.toBe(p1Key);
    expect(localStorage.getItem(p1Key)).toBeNull();
    expect(validateBackupFile(JSON.parse(localStorage.getItem(freshKey!)!)).ok).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 1 })).toBeNull();

    // Edit after settle now writes 04 02 + 02 02, and every write observed the fresh valid baseline in storage.
    const idxAfterSettle = mock.frameLog.length;
    enqueuePerfEdit(sync, 1, origP1Perf);
    await sync.flush();
    await flushPromises();
    const afterSettleWrites = mock.frameLog.slice(idxAfterSettle).filter((e) => isPerfOrCommitWrite(e.req));
    expect(afterSettleWrites.some((e) => e.req[0] === FAMILY.PERFORMANCE && e.req[1] === 0x02)).toBe(true);
    expect(afterSettleWrites.some((e) => e.req[0] === FAMILY.GLOBAL && e.req[1] === 0x02)).toBe(true);
    expect(writeSnapshots.length).toBeGreaterThan(0);
    expect(writeSnapshots.every((s) => s.key === freshKey && s.valid)).toBe(true);
  });

  it('(a2) damaged profile 2 baseline on switch 1->2 when read fails or store fails: writes off, readFailed, 0 write frames; switch back turns writes on', async () => {
    for (const mode of ['readFail', 'storeFail'] as const) {
      while (mounted.length) mounted.pop()!.unmount();
      localStorage.clear();
      vi.restoreAllMocks();
      pinias.freshPinia();
      clearToasts();

      const { kbKey, p0Key, p1Key } = await seedDamagedProfile2('g60');
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const sync = useSyncStore();
      const { banner } = await mountUi();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      await waitForAutoWrites(mkbw);
      const mock = device.transport as GenericMockTransport;
      const origPerf = await mock.getPerformance({ row: 1, col: 0 });
      const origSleep = await mock.getRgbSleep();

      const layoutSpy = mode === 'readFail'
        ? vi.spyOn(mock, 'getLayoutStyle').mockRejectedValue(new TransportTimeoutError([FAMILY.LAYOUT, 0x05, 0]))
        : null;
      const setItemSpy = mode === 'storeFail' ? stubBackupSetItemQuota() : null;

      const idxBefore = mock.frameLog.length;
      mock.setHardwareProfile(1);
      device.activeProfile = 1;
      await nextTick();
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();

      expect(mkbw.writesEnabled, mode).toBe(false);
      expect(mkbw.writesActive, mode).toBe(false);
      expect(mock.hasGenericGrant, mode).toBe(false);
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state'), mode).toBe('readFailed');
      expect(mkbw.factsReadError, mode).toBe(
        mode === 'readFail'
          ? tr('mkbw.facts.readFailed', { error: tr('mkbw.readWhy.timeout') })
          : tr('mkbw.storage.backupSaveFailed'),
      );
      expect(backupKeyForProfile(kbKey, 1), mode).toBe(p1Key);
      expect(mkbw.backupReplacedNotice, mode).toBeNull();

      enqueuePerfEdit(sync, 1, origPerf);
      enqueueRgbSleepEdit(sync, origSleep);
      await sync.flush().catch(() => undefined);
      await flushPromises();
      expect(mock.frameLog.slice(idxBefore).filter((e) => isAnyWriteFrame(e.req)), mode).toEqual([]);

      // Restore transport/storage and switch back to profile 0: writes turn back on with profile 0's baseline kept.
      layoutSpy?.mockRestore();
      setItemSpy?.mockRestore();
      mock.setHardwareProfile(0);
      device.activeProfile = 0;
      await nextTick();
      await waitForAutoWrites(mkbw);
      expect(mkbw.writesEnabled, mode).toBe(true);
      expect(mkbw.writesActive, mode).toBe(true);
      expect(backupKeyForProfile(kbKey, 0), mode).toBe(p0Key);
      await device.disconnect({ flush: false });
    }
  });

  it('(a3) baseline damaged mid-session while writes are on (no switch): next edit batch captures a fresh valid baseline before its first write frame', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(mkbw);
    const kbKey = mkbw.activeKbKey!;
    const mock = device.transport as GenericMockTransport;
    const origPerf = await mock.getPerformance({ row: 1, col: 0 });

    corruptBackupWithEmptyRow0(first.backupKey!);
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(mkbw.getBaseline(0)).toBeNull();
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(tr('mkbw.restore.noBackup', { n: 1 }));

    let firstWriteBaseline: { key: string | null; valid: boolean } | null = null;
    mock.onPacketRaw((dir, bytes) => {
      if (dir === 'out' && isPerfOrCommitWrite(bytes) && firstWriteBaseline === null) {
        const curKey = backupKeyForProfile(kbKey, 0);
        const raw = curKey ? localStorage.getItem(curKey) : null;
        firstWriteBaseline = { key: curKey, valid: raw !== null && validateBackupFile(JSON.parse(raw)).ok };
      }
    });

    enqueuePerfEdit(sync, 0, origPerf);
    await sync.flush();
    await flushPromises();

    const replacedKey = backupKeyForProfile(kbKey, 0);
    expect(replacedKey).toBeTruthy();
    expect(replacedKey).not.toBe(first.backupKey);
    expect(localStorage.getItem(first.backupKey!)).toBeNull();
    expect(firstWriteBaseline).toEqual({ key: replacedKey, valid: true });
    expect(mkbw.backupReplacedNotice).toBe(tr('mkbw.backup.replacedDamaged', { n: 1 }));
  });

  it('(b) replug with profile 1 baseline damaged: replaces cleanly with locale-reactive notice; setItem failure keeps writes off with backupSaveFailed', async () => {
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(m0);
    const kbKey = m0.activeKbKey!;
    await d0.disconnect({ flush: false });

    const damagedRaw = corruptBackupWithEmptyRow0(first.backupKey!);

    // Storage writable -> replaced, old key removed, writes on, toast once + card line follows locale switch.
    pinias.freshPinia();
    clearToasts();
    setLocale('en');
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { card } = await mountUi();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    await nextTick();

    const newKey = backupKeyForProfile(kbKey, 0)!;
    expect(newKey).not.toBe(first.backupKey);
    expect(localStorage.getItem(first.backupKey!)).toBeNull();
    expect(validateBackupFile(JSON.parse(localStorage.getItem(newKey)!)).ok).toBe(true);
    expect(mkbw.writesActive).toBe(true);

    const expectedEn = 'The backup of profile 1 on this computer could not be read; a new backup was taken now.';
    const expectedVi = 'Bản sao lưu của profile 1 trên máy này không đọc được; ứng dụng đã sao lưu lại.';
    const matchingToasts = useToast().items.value.filter((item) => item.text === expectedEn);
    expect(matchingToasts).toHaveLength(1);
    expect(card.get('[data-testid="mkbw-backup-replaced-notice"]').text()).toBe(expectedEn);

    setLocale('vi');
    await nextTick();
    expect(card.get('[data-testid="mkbw-backup-replaced-notice"]').text()).toBe(expectedVi);
    await device.disconnect({ flush: false });

    // Storage write failing -> writes stay off, backupSaveFailed, damaged blob untouched, no notice, 0 write frames.
    while (mounted.length) mounted.pop()!.unmount();
    localStorage.setItem(newKey, damagedRaw);
    setLocale('en');
    pinias.freshPinia();
    clearToasts();
    const setItemSpy = stubBackupSetItemQuota();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    const mock2 = createGenericMock('g60', { latencyMs: 0 });
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    await flushPromises();
    setItemSpy.mockRestore();

    expect(m2.writesEnabled).toBe(false);
    expect(m2.writesActive).toBe(false);
    expect(mock2.hasGenericGrant).toBe(false);
    expect(m2.factsReadError).toBe(tr('mkbw.storage.backupSaveFailed'));
    expect(localStorage.getItem(newKey)).toBe(damagedRaw);
    expect(m2.backupReplacedNotice).toBeNull();
    expect(useToast().items.value.filter((item) => item.text === expectedEn)).toHaveLength(0);
    expect(mock2.frameLog.filter((e) => isAnyWriteFrame(e.req))).toEqual([]);
  });

  it.each(['emptyRow0', 'wrongProfile'] as const)(
    '(c) chokepoint rejects %s across auto read, rebackupProfile, keepCurrentValues, and ensureBaseline',
    async (defect) => {
      // 1. Auto read
      {
        localStorage.clear();
        vi.restoreAllMocks();
        pinias.freshPinia();
        const device = useDeviceStore();
        const mkbw = useMkbwStore();
        const mock = createGenericMock('g60', { latencyMs: 0 });
        if (defect === 'emptyRow0') {
          stubEmptyRow0OnBackupRead(mock, () => device.status === 'connected');
        } else {
          const origActive = mock.getActiveProfile.bind(mock);
          vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => (device.status === 'connected' ? 1 : origActive()));
        }
        await device.adoptFromFirmware(mock, true);
        await mkbw.waitForFactsRead();
        await flushPromises();

        expect(storedBackupKeys(), `auto:${defect}`).toEqual([]);
        expect(mkbw.writesActive, `auto:${defect}`).toBe(false);
        expect(mock.hasGenericGrant, `auto:${defect}`).toBe(false);
        if (defect === 'emptyRow0') {
          expect(mkbw.factsReadError, `auto:${defect}`).toBe(tr('mkbw.facts.backupIncomplete'));
        }
        expect(mock.frameLog.filter((e) => isAnyWriteFrame(e.req)), `auto:${defect}`).toEqual([]);
        await device.disconnect({ flush: false });
      }

      // 2. Manual rebackupProfile ("Back up again")
      {
        localStorage.clear();
        vi.restoreAllMocks();
        pinias.freshPinia();
        const device = useDeviceStore();
        const mkbw = useMkbwStore();
        const mock = createGenericMock('g60', { latencyMs: 0 });
        await device.adoptFromFirmware(mock, true);
        const first = await waitForAutoWrites(mkbw);
        const origRaw = localStorage.getItem(first.backupKey!)!;
        const cachedRow0 = await mock.getLayoutStyle(0);
        const idxBefore = mock.frameLog.length;

        if (defect === 'emptyRow0') {
          stubEmptyRow0OnBackupRead(mock, () => true, cachedRow0);
        } else {
          // Return the real active profile (0) to sync step 1's F4 pre-check, then return 1 inside readProfileBackupFromTransport.
          let insideBackupRead = false;
          const origLayout = mock.getLayoutStyle.bind(mock);
          vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
            insideBackupRead = true;
            return origLayout(row);
          });
          const origActive = mock.getActiveProfile.bind(mock);
          vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => (insideBackupRead ? 1 : origActive()));
        }
        let caught = '';
        try {
          await mkbw.rebackupProfile();
        } catch (err) {
          caught = err instanceof Error ? err.message : String(err);
        }
        expect(caught, `rebackup:${defect}`).toBe(
          defect === 'emptyRow0' ? tr('mkbw.facts.backupIncomplete') : tr('mkbw.backup.profileChanged'),
        );
        expect(storedBackupKeys(), `rebackup:${defect}`).toEqual([first.backupKey]);
        expect(localStorage.getItem(first.backupKey!), `rebackup:${defect}`).toBe(origRaw);
        expect(mock.frameLog.slice(idxBefore).filter((e) => isAnyWriteFrame(e.req)), `rebackup:${defect}`).toEqual([]);
        await device.disconnect({ flush: false });
      }

      // 3. keepCurrentValues ("Keep")
      {
        localStorage.clear();
        vi.restoreAllMocks();
        pinias.freshPinia();
        const d0 = useDeviceStore();
        const m0 = useMkbwStore();
        const s0 = useSyncStore();
        const mock = createGenericMock('g60', { latencyMs: 0 });
        await d0.adoptFromFirmware(mock, true);
        const first = await waitForAutoWrites(m0);
        const kbKey = m0.activeKbKey!;
        const origPerf = await mock.getPerformance({ row: 1, col: 0 });
        vi.spyOn(mock, 'setPerformance').mockRejectedValueOnce(new TransportTimeoutError([FAMILY.PERFORMANCE, 0x02, 1, 0]));
        enqueuePerfEdit(s0, 0, origPerf);
        await s0.flush().catch(() => undefined);
        await flushPromises();
        await d0.disconnect({ flush: false });

        // Remove the stored baseline and mark journal `before` different from fresh mock RAM so replug marks 'differs'.
        const rec = readRecord(kbKey)!;
        delete rec.baselines[0];
        (rec.journal[0].targets[0].before as { normalPress: number }).normalPress = 2.9;
        localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
        localStorage.removeItem(first.backupKey!);
        const mock2 = createGenericMock('g60', { latencyMs: 0 });

        pinias.freshPinia();
        const device = useDeviceStore();
        const mkbw = useMkbwStore();
        await device.adoptFromFirmware(mock2, true);
        await mkbw.waitForFactsRead();
        await flushPromises();
        expect(mkbw.hasBlockingJournal, `keep-setup:${defect}`).toBe(true);

        const cachedRow0 = await mock2.getLayoutStyle(0);
        const idxBefore = mock2.frameLog.length;
        if (defect === 'emptyRow0') {
          stubEmptyRow0OnBackupRead(mock2, () => true, cachedRow0);
        } else {
          vi.spyOn(mock2, 'getActiveProfile').mockResolvedValue(1);
        }
        const res = await mkbw.keepCurrentValues();
        expect(res, `keep:${defect}`).toEqual({
          ok: false,
          reason: defect === 'emptyRow0' ? tr('mkbw.facts.backupIncomplete') : tr('mkbw.backup.profileChanged'),
        });
        expect(storedBackupKeys(), `keep:${defect}`).toEqual([]);
        expect(mkbw.hasBlockingJournal, `keep:${defect}`).toBe(true);
        expect(mock2.frameLog.slice(idxBefore).filter((e) => isAnyWriteFrame(e.req)), `keep:${defect}`).toEqual([]);
        await device.disconnect({ flush: false });
      }

      // 4. ensureBaseline (triggered mid-session after damaging the baseline)
      {
        localStorage.clear();
        vi.restoreAllMocks();
        pinias.freshPinia();
        const device = useDeviceStore();
        const mkbw = useMkbwStore();
        const sync = useSyncStore();
        const mock = createGenericMock('g60', { latencyMs: 0 });
        await device.adoptFromFirmware(mock, true);
        const first = await waitForAutoWrites(mkbw);
        const origPerf = await mock.getPerformance({ row: 1, col: 0 });
        const cachedRow0 = await mock.getLayoutStyle(0);
        const damagedRaw = corruptBackupWithEmptyRow0(first.backupKey!);
        const idxBefore = mock.frameLog.length;

        clearToasts();
        if (defect === 'emptyRow0') {
          stubEmptyRow0OnBackupRead(mock, () => true, cachedRow0);
        } else {
          // Return the real active profile (0) to sync step 1's F4 pre-check, then return 1 inside readProfileBackupFromTransport.
          let insideBackupRead = false;
          const origLayout = mock.getLayoutStyle.bind(mock);
          vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
            insideBackupRead = true;
            return origLayout(row);
          });
          const origActive = mock.getActiveProfile.bind(mock);
          vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => (insideBackupRead ? 1 : origActive()));
        }
        enqueuePerfEdit(sync, 0, origPerf);
        await sync.flush().catch(() => undefined);
        await flushPromises();

        expect(storedBackupKeys(), `ensure:${defect}`).toEqual([first.backupKey]);
        expect(localStorage.getItem(first.backupKey!), `ensure:${defect}`).toBe(damagedRaw);
        expect(mock.frameLog.slice(idxBefore).filter((e) => isAnyWriteFrame(e.req)), `ensure:${defect}`).toEqual([]);
        expect(
          useToast().items.value.some((item) => item.text.includes(tr('mkbw.facts.backupIncomplete'))),
          `ensure-toast:${defect}`,
        ).toBe(true);
        await device.disconnect({ flush: false });
      }
    },
  );

  it('(d) manual rebackupProfile ("Back up again") from readFailed clears factsReadError, returns export, and grants writes with no replaced notice', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { banner } = await mountUi();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let failRead = true;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (device.status === 'connected' && failRead) throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, row]);
      return origLayout(row);
    });

    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();
    await nextTick();
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
    expect(mkbw.writesActive).toBe(false);

    failRead = false;
    const exported = await mkbw.rebackupProfile();
    await nextTick();
    expect(validateBackupFile(exported.backup).ok).toBe(true);
    expect(exported.fileName).toContain('.json');
    expect(exported.json.length).toBeGreaterThan(0);
    expect(mkbw.factsReadError).toBeNull();
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
    expect(mkbw.backupReplacedNotice).toBeNull();
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
  });

  it('(e) usable baseline is never replaced on profile switch or replug (D-4), and no replaced notice is shown', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const p0 = await waitForAutoWrites(mkbw);
    const kbKey = mkbw.activeKbKey!;
    const mock = device.transport as GenericMockTransport;

    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    await nextTick();
    await mkbw.waitForFactsRead();
    await flushPromises();
    const p1Key = backupKeyForProfile(kbKey, 1)!;
    expect(p1Key).toBeTruthy();

    clearToasts();
    mock.setHardwareProfile(0);
    device.activeProfile = 0;
    await nextTick();
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(backupKeyForProfile(kbKey, 0)).toBe(p0.backupKey);
    expect(mkbw.backupReplacedNotice).toBeNull();
    expect(useToast().items.value).toHaveLength(0);

    await device.disconnect({ flush: false });
    pinias.freshPinia();
    clearToasts();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(m2);
    expect(backupKeyForProfile(kbKey, 0)).toBe(p0.backupKey);
    expect(backupKeyForProfile(kbKey, 1)).toBe(p1Key);
    expect(m2.backupReplacedNotice).toBeNull();
    expect(useToast().items.value).toHaveLength(0);
  });

  it('noserial (a) switch 1->2 holds writes until valid memory baseline exists; failed switch turns writes off and switch back restores them', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    const { banner } = await mountUi();
    const mock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: '0000000000000000' } });
    await device.adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);
    expect(mkbw.activeNoSerial).toBe(true);
    expect(storedBackupKeys()).toEqual([]);

    const origPerf = await mock.getPerformance({ row: 1, col: 0 });
    const origSleep = await mock.getRgbSleep();

    // First switch 0 -> 1 fails layout read: writes turn off, banner is readFailed, 0 write frames.
    const failSpy = vi.spyOn(mock, 'getLayoutStyle').mockRejectedValue(new TransportTimeoutError([FAMILY.LAYOUT, 0x05, 0]));
    const idxFail = mock.frameLog.length;
    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    await nextTick();
    await mkbw.waitForFactsRead();
    await flushPromises();
    await nextTick();
    expect(mkbw.writesEnabled).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mkbw.getBaseline(1)).toBeNull();
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
    enqueuePerfEdit(sync, 1, origPerf);
    enqueueRgbSleepEdit(sync, origSleep);
    await sync.flush().catch(() => undefined);
    await flushPromises();
    expect(mock.frameLog.slice(idxFail).filter((e) => isAnyWriteFrame(e.req))).toEqual([]);

    // Switch back to profile 0 turns writes back on.
    failSpy.mockRestore();
    mock.setHardwareProfile(0);
    device.activeProfile = 0;
    await nextTick();
    await waitForAutoWrites(mkbw);
    expect(mkbw.writesActive).toBe(true);

    // Switch 0 -> 1 again with a gated read: no 04 02 / 02 02 until the valid memory baseline is captured, then edit writes.
    let releaseRead!: () => void;
    const gate = new Promise<void>((r) => { releaseRead = r; });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let gatedOnce = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (!gatedOnce && row === 0) {
        gatedOnce = true;
        await gate;
      }
      return origLayout(row);
    });
    const idxSwitch = mock.frameLog.length;
    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    enqueuePerfEdit(sync, 1, origPerf);
    await sync.flush().catch(() => undefined);
    await flushPromises();
    expect(mock.frameLog.slice(idxSwitch).some((e) => isPerfOrCommitWrite(e.req))).toBe(false);

    releaseRead();
    await mkbw.waitForFactsRead();
    await flushPromises();
    const p1Mem = mkbw.getBaseline(1);
    expect(p1Mem && validateBackupFile(p1Mem).ok).toBe(true);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 1 })).toBeNull();
    expect(storedBackupKeys()).toEqual([]);

    const idxWrite = mock.frameLog.length;
    enqueuePerfEdit(sync, 1, origPerf);
    await sync.flush();
    await flushPromises();
    expect(mock.frameLog.slice(idxWrite).some((e) => e.req[0] === FAMILY.PERFORMANCE && e.req[1] === 0x02)).toBe(true);
    expect(storedBackupKeys()).toEqual([]);
  });

  it('noserial (d) manual rebackupProfile from readFailed turns writes on with no localStorage backup written', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: '0000000000000000' } });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let failRead = true;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (device.status === 'connected' && failRead) throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, row]);
      return origLayout(row);
    });
    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(mkbw.activeNoSerial).toBe(true);
    expect(mkbw.writesActive).toBe(false);

    failRead = false;
    const exported = await mkbw.rebackupProfile();
    expect(validateBackupFile(exported.backup).ok).toBe(true);
    expect(mkbw.factsReadError).toBeNull();
    expect(mkbw.writesActive).toBe(true);
    expect(storedBackupKeys()).toEqual([]);
  });
});

describe('F-G-7 unwrapped full-sentence page line and banner body', () => {
  it.each(['en', 'vi'] as const)('locale=%s: readFailed, backupIncomplete, backupSaveFailed, and e5.noStorage render without duplicate unavailable wrapper', async (loc) => {
    const dupPattern = loc === 'en' ? /not available/gi : /chưa ghi được/gi;

    for (const kind of ['readFailed', 'backupIncomplete', 'backupSaveFailed', 'noStorage'] as const) {
      while (mounted.length) mounted.pop()!.unmount();
      localStorage.clear();
      vi.restoreAllMocks();
      setLocale(loc);
      pinias.freshPinia();

      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const { banner, pageLine } = await mountUi();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      if (kind === 'readFailed') {
        const origLayout = mock.getLayoutStyle.bind(mock);
        vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
          if (device.status === 'connected') throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, row]);
          return origLayout(row);
        });
      } else if (kind === 'backupIncomplete') {
        stubEmptyRow0OnBackupRead(mock, () => device.status === 'connected');
      } else if (kind === 'backupSaveFailed') {
        stubBackupSetItemQuota();
      } else {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('SecurityError', 'SecurityError');
        });
      }

      await device.adoptFromFirmware(mock, true);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();

      const expectedSentence = kind === 'readFailed'
        ? tr('mkbw.facts.readFailed', { error: tr('mkbw.readWhy.timeout') })
        : kind === 'backupIncomplete'
          ? tr('mkbw.facts.backupIncomplete')
          : kind === 'backupSaveFailed'
            ? tr('mkbw.storage.backupSaveFailed')
            : tr('mkbw.e5.noStorage');

      const lineEl = pageLine.get('[data-testid="mkbw-page-line-perf"]');
      expect(lineEl.classes(), `${loc}:${kind}`).toContain('mkbw-line--warn');
      expect(lineEl.text(), `${loc}:${kind}`).toBe(expectedSentence);
      expect((lineEl.text().match(dupPattern) ?? []).length, `${loc}:${kind}:line`).toBeLessThanOrEqual(1);

      const bannerBody = banner.get('.vmb__text').text();
      expect((bannerBody.match(dupPattern) ?? []).length, `${loc}:${kind}:banner`).toBeLessThanOrEqual(1);
      expect(bannerBody, `${loc}:${kind}:banner-contains`).toContain(expectedSentence);

      vi.restoreAllMocks();
      await device.disconnect({ flush: false });
    }
  });
});

describe('G-6-1 sync verify readBack echo filter', () => {
  it('ignores a late foreign 04 01 01 02 reply arriving between verify out 04 01 01 00 and its own reply', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);

    const mock = device.transport as GenericMockTransport;
    const origPerf = await mock.getPerformance({ row: 1, col: 0 });

    const origOnPacketRaw = mock.onPacketRaw.bind(mock);
    let injected = false;
    vi.spyOn(mock, 'onPacketRaw').mockImplementation((listener) => {
      let awaitingVerifyIn = false;
      return origOnPacketRaw((dir, bytes) => {
        if (dir === 'out' && bytes[0] === FAMILY.PERFORMANCE && bytes[1] === 0x01 && bytes[2] === 1 && bytes[3] === 0) {
          awaitingVerifyIn = true;
          listener(dir, bytes);
          return;
        }
        if (dir === 'in' && awaitingVerifyIn && !injected) {
          awaitingVerifyIn = false;
          injected = true;
          const foreign = new Uint8Array(63);
          foreign[0] = FAMILY.PERFORMANCE;
          foreign[1] = 0x01;
          foreign[2] = 1;
          foreign[3] = 2;
          foreign[4] = 0xde;
          foreign[5] = 0xad;
          listener('in', foreign);
        }
        listener(dir, bytes);
      });
    });

    enqueuePerfEdit(sync, 0, origPerf);
    await sync.flush();
    await flushPromises();

    expect(injected).toBe(true);
    expect(mkbw.writeLog).toHaveLength(1);
    expect(mkbw.writeLog[0].result).toBe('ok');
    expect(mkbw.writeLog[0].readBack).toHaveLength(1);
    expect(mkbw.writeLog[0].readBack[0].startsWith('04 01 01 00')).toBe(true);
    expect(mkbw.writeLog[0].readBack.some((h) => h.startsWith('04 01 01 02'))).toBe(false);
  });
});

describe('L1–L3 blocked auto-store guard, newer backup schema, and replace order', () => {
  async function seedStrayDiffers(opts: { baselineMode: 'damaged' | 'missing'; extraUncertain?: boolean }) {
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    const s0 = useSyncStore();
    const mock0 = createGenericMock('g60', { latencyMs: 0 });
    await d0.adoptFromFirmware(mock0, true);
    const first = await waitForAutoWrites(m0);
    const kbKey = m0.activeKbKey!;
    const origPerf10 = await mock0.getPerformance({ row: 1, col: 0 });
    const origPerf11 = await mock0.getPerformance({ row: 1, col: 1 });
    vi.spyOn(mock0, 'setPerformance').mockRejectedValueOnce(new TransportTimeoutError([FAMILY.PERFORMANCE, 0x02, 1, 0]));
    enqueuePerfEdit(s0, 0, origPerf10);
    await s0.flush().catch(() => undefined);
    await flushPromises();
    await d0.disconnect({ flush: false });

    const rec = readRecord(kbKey)!;
    const restoredPress = origPerf10.normalPress === 2.9 ? 2.6 : 2.9;
    const targetBefore = rec.journal[0].targets[0].before as { normalPress: number; normalRelease: number };
    targetBefore.normalPress = restoredPress;
    targetBefore.normalRelease = restoredPress;
    const entry1Id = rec.journal[0].id;
    const templateEntry = JSON.parse(JSON.stringify(rec.journal[0])) as MkbwRecord['journal'][number];

    if (opts.extraUncertain) {
      rec.journal[0].state = 'differs';
      rec.journal.push({
        ...templateEntry,
        id: 'other-tab:2',
        state: 'uncertain',
        targets: [{ target: 'perf:1,1', before: origPerf11 }],
      });
    }

    let damagedRaw: string | null = null;
    if (opts.baselineMode === 'damaged') {
      damagedRaw = corruptBackupWithEmptyRow0(first.backupKey!);
    } else {
      delete rec.baselines[0];
      localStorage.removeItem(first.backupKey!);
    }
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));

    return { kbKey, oldKey: first.backupKey!, damagedRaw, strayPress: origPerf10.normalPress, restoredPress, origPerf11, entry1Id, templateEntry };
  }

  it.each(['damaged', 'missing'] as const)(
    '(f/%s) blocked retryFactsRead stores nothing; restoreJournal captures fresh baseline holding restored value and turns writes on',
    async (baselineMode) => {
      const seeded = await seedStrayDiffers({ baselineMode });
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      await device.adoptFromFirmware(mock, true);
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.hasBlockingJournal).toBe(true);
      expect(mkbw.journal[0].state).toBe('differs');
      expect(mkbw.writesActive).toBe(false);

      // Read again while blocked may refresh facts, but must store/replace nothing and leave writes off.
      await mkbw.retryFactsRead();
      await flushPromises();
      if (baselineMode === 'damaged') {
        expect(backupKeyForProfile(seeded.kbKey, 0)).toBe(seeded.oldKey);
        expect(localStorage.getItem(seeded.oldKey)).toBe(seeded.damagedRaw);
        expect(storedBackupKeys()).toEqual([seeded.oldKey]);
      } else {
        expect(backupKeyForProfile(seeded.kbKey, 0)).toBeNull();
        expect(storedBackupKeys()).toEqual([]);
      }
      expect(mkbw.writesEnabled).toBe(false);
      expect(mkbw.writesActive).toBe(false);

      // restoreJournal restores the saved before value and triggers auto-on, storing the restored value (not stray RAM).
      const restoreRes = await mkbw.restoreJournal();
      expect(restoreRes.ok).toBe(true);
      const ready = await waitForAutoWrites(mkbw);
      expect(ready.backupKey).toBeTruthy();
      if (baselineMode === 'damaged') {
        expect(ready.backupKey).not.toBe(seeded.oldKey);
        expect(localStorage.getItem(seeded.oldKey)).toBeNull();
      } else {
        expect(mkbw.backupReplacedNotice).toBeNull();
      }
      const checked = validateBackupFile(JSON.parse(localStorage.getItem(ready.backupKey!)!));
      expect(checked.ok).toBe(true);
      if (checked.ok) {
        expect(checked.backup.perf['1,0'].value.normalPress).toBe(seeded.restoredPress);
        expect(checked.backup.perf['1,0'].value.normalPress).not.toBe(seeded.strayPress);
      }
      expect(mkbw.writesActive).toBe(true);
    },
  );

  it('(g) Keep with a remaining uncertain entry removes only differs and stores no baseline; clearing the second entry captures baseline and turns writes on', async () => {
    const seeded = await seedStrayDiffers({ baselineMode: 'missing', extraUncertain: true });
    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const origGetPerf = mock.getPerformance.bind(mock);
    let failKey11 = true;
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (failKey11 && pos.row === 1 && pos.col === 1) {
        throw new TransportTimeoutError([FAMILY.PERFORMANCE, 0x01, 1, 1]);
      }
      return origGetPerf(pos);
    });

    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(mkbw.journal.map((e) => [e.id, e.state])).toEqual([
      [seeded.entry1Id, 'differs'],
      ['other-tab:2', 'uncertain'],
    ]);

    // The keyboard answers again, so a baseline read by Keep would succeed: only the remainder check stops it.
    failKey11 = false;
    const keepRes = await mkbw.keepCurrentValues();
    expect(keepRes.ok).toBe(true);
    expect(mkbw.journal.map((e) => e.id)).toEqual(['other-tab:2']);
    expect(storedBackupKeys()).toEqual([]);
    expect(mkbw.writesActive).toBe(false);

    // Clear the remaining uncertain entry via replug check -> fresh valid baseline stored and writes turn on.
    await mkbw.runReplugCheck();
    const ready = await waitForAutoWrites(mkbw);
    expect(mkbw.journal).toEqual([]);
    expect(ready.backupKey).toBeTruthy();
    expect(validateBackupFile(JSON.parse(localStorage.getItem(ready.backupKey!)!)).ok).toBe(true);
    expect(mkbw.writesActive).toBe(true);
  });

  it('(g2) a new blocking entry appearing in storage mid-read during Keep prevents storing any baseline', async () => {
    const seeded = await seedStrayDiffers({ baselineMode: 'missing' });
    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(mkbw.journal.map((e) => [e.id, e.state])).toEqual([[seeded.entry1Id, 'differs']]);

    let enteredRead!: () => void;
    const readEntered = new Promise<void>((r) => { enteredRead = r; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((r) => { releaseRead = r; });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (!gated && row === 0) {
        gated = true;
        enteredRead();
        await readGate;
      }
      return origLayout(row);
    });

    const keepP = mkbw.keepCurrentValues();
    await readEntered;

    // Simulate another tab persisting a second blocking entry while Keep's backup read is in flight.
    const rec = readRecord(seeded.kbKey)!;
    rec.journal.push({
      ...seeded.templateEntry,
      id: 'other-tab:3',
      state: 'uncertain',
      targets: [{ target: 'perf:1,1', before: seeded.origPerf11 }],
    });
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${seeded.kbKey}`, JSON.stringify(rec));

    releaseRead();
    const keepRes = await keepP;
    expect(keepRes.ok).toBe(true);
    expect(mkbw.unreadableRecord).toBeNull();
    expect(mkbw.journal.map((e) => e.id)).toEqual(['other-tab:3']);
    expect(storedBackupKeys()).toEqual([]);
    expect(mkbw.writesActive).toBe(false);
  });

  it('(h) L2 schema "mkb-backup/2" is never replaced or deleted on replug, Read again, profile switch, or Back up again, and shows e7.newerVersion in en and vi', async () => {
    const seeded = await seedDamagedProfile2('g60');
    const newerRaw = '{"schema":"mkb-backup/2","future":{"keep":true}}';
    localStorage.setItem(seeded.p1Key, newerRaw);
    const p1Id = readRecord(seeded.kbKey)!.baselines[1];

    const assertNewerUi = async (
      banner: VueWrapper,
      card: VueWrapper,
      pageLine: VueWrapper,
      mkbw: ReturnType<typeof useMkbwStore>,
      profile: number,
    ) => {
      for (const loc of ['en', 'vi'] as const) {
        setLocale(loc);
        await nextTick();
        const newerText = tr('mkbw.e7.newerVersion');
        const forbidden = [
          tr('mkbw.facts.backupIncomplete'),
          tr('mkbw.restore.noBackup', { n: profile + 1 }),
          tr('mkbw.restore.noBackupYet', { n: profile + 1 }),
        ];
        const surfaces = [
          banner.get('.vmb__text').text(),
          card.get('[data-testid="mkbw-status"]').text(),
          pageLine.get('[data-testid="mkbw-page-line-perf"]').text(),
          mkbw.refusalReason('perf'),
          mkbw.restoreStartRefusal({ kind: 'baseline', profile }) ?? '',
        ];
        for (const text of surfaces) {
          expect(text, `${loc}/p${profile}`).toContain(newerText);
          for (const bad of forbidden) expect(text, `${loc}/p${profile}`).not.toContain(bad);
        }
      }
      setLocale('en');
    };

    // 1. Connect on valid profile 0, then switch to profile 1 ("mkb-backup/2").
    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const ui1 = await mountUi();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    await device.adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);
    const idxSwitch = mock.frameLog.length;

    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    await nextTick();
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(mkbw.writesEnabled).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(readRecord(seeded.kbKey)!.baselines[1]).toBe(p1Id);
    expect(localStorage.getItem(seeded.p1Key)).toBe(newerRaw);
    expect(mock.frameLog.slice(idxSwitch).filter((e) => isAnyWriteFrame(e.req))).toEqual([]);
    await assertNewerUi(ui1.banner, ui1.card, ui1.pageLine, mkbw, 1);

    // 2. Read again & Back up again on profile 1 leave it byte-identical with 0 write frames.
    expect(await mkbw.retryFactsRead()).toBe(false);
    await expect(mkbw.rebackupProfile()).rejects.toThrow(tr('mkbw.e7.newerVersion'));
    expect(readRecord(seeded.kbKey)!.baselines[1]).toBe(p1Id);
    expect(localStorage.getItem(seeded.p1Key)).toBe(newerRaw);
    expect(mock.frameLog.slice(idxSwitch).filter((e) => isAnyWriteFrame(e.req))).toEqual([]);
    await device.disconnect({ flush: false });

    // 3. Replug directly onto profile 0 holding "mkb-backup/2".
    while (mounted.length) mounted.pop()!.unmount();
    localStorage.setItem(seeded.p0Key, newerRaw);
    const p0Id = readRecord(seeded.kbKey)!.baselines[0];
    pinias.freshPinia();
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    const ui2 = await mountUi();
    const mock2 = createGenericMock('g60', { latencyMs: 0 });
    await d2.adoptFromFirmware(mock2, true);
    await m2.waitForFactsRead();
    await flushPromises();

    expect(m2.writesEnabled).toBe(false);
    expect(m2.writesActive).toBe(false);
    expect(mock2.hasGenericGrant).toBe(false);
    expect(readRecord(seeded.kbKey)!.baselines[0]).toBe(p0Id);
    expect(localStorage.getItem(seeded.p0Key)).toBe(newerRaw);
    expect(mock2.frameLog.filter((e) => isAnyWriteFrame(e.req))).toEqual([]);
    await assertNewerUi(ui2.banner, ui2.card, ui2.pageLine, m2, 0);
    await d2.disconnect({ flush: false });

    // 4. Foreign non-"mkb-backup/<n>" schema is still treated as damaged and replaced on reconnect.
    while (mounted.length) mounted.pop()!.unmount();
    localStorage.setItem(seeded.p0Key, '{"schema":"other-format/2"}');
    pinias.freshPinia();
    const d3 = useDeviceStore();
    const m3 = useMkbwStore();
    await d3.connectGenericMock('g60', { latencyMs: 0 });
    const replaced = await waitForAutoWrites(m3);
    expect(replaced.backupKey).not.toBe(seeded.p0Key);
    expect(localStorage.getItem(seeded.p0Key)).toBeNull();
  });

  it('L3 replace order: if saving the record key fails, the newly written backup entry is removed and the old record id and entry stay intact', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(mkbw);
    const kbKey = mkbw.activeKbKey!;
    const recordKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const oldId = readRecord(kbKey)!.baselines[0];
    const oldRaw = localStorage.getItem(first.backupKey!)!;

    const origSetItem = Storage.prototype.setItem;
    const writtenBackupKeys: string[] = [];
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === recordKey) {
        // New backup key must already have been written before pointing the record at it.
        expect(writtenBackupKeys.length).toBeGreaterThan(0);
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      }
      if (k.startsWith(MKBW_BACKUP_PREFIX)) writtenBackupKeys.push(k);
      return origSetItem.call(this, k, v);
    });

    await expect(mkbw.rebackupProfile()).rejects.toThrow(tr('mkbw.storage.backupSaveFailed'));
    expect(writtenBackupKeys).toHaveLength(1);
    expect(writtenBackupKeys[0]).not.toBe(first.backupKey);
    expect(readRecord(kbKey)!.baselines[0]).toBe(oldId);
    expect(localStorage.getItem(first.backupKey!)).toBe(oldRaw);
    expect(localStorage.getItem(writtenBackupKeys[0])).toBeNull();
    expect(storedBackupKeys()).toEqual([first.backupKey]);
  });

  it('(i) M1: incomplete facts read when a usable baseline already exists sets backupIncomplete, applies no facts, keeps baseline unchanged; Read again turns writes on', async () => {
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(m0);
    const kbKey = m0.activeKbKey!;
    const oldId = readRecord(kbKey)!.baselines[0];
    const oldRaw = localStorage.getItem(first.backupKey!)!;
    await d0.disconnect({ flush: false });

    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    let stubRow0 = true;
    stubEmptyRow0OnBackupRead(mock, () => device.status === 'connected' && stubRow0);

    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(mkbw.factsReadError).toBe(tr('mkbw.facts.backupIncomplete'));
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(mkbw.writesEnabled).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(mock.frameLog.filter((e) => isAnyWriteFrame(e.req))).toEqual([]);
    expect(readRecord(kbKey)!.baselines[0]).toBe(oldId);
    expect(localStorage.getItem(first.backupKey!)).toBe(oldRaw);
    expect(storedBackupKeys()).toEqual([first.backupKey]);

    // Once the keyboard answers cleanly, Read again applies facts and grants writes while preserving the existing baseline.
    stubRow0 = false;
    expect(await mkbw.retryFactsRead()).toBe(true);
    await flushPromises();
    expect(mkbw.factsReadError).toBeNull();
    expect(mkbw.factsReadDone).toBe(true);
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(readRecord(kbKey)!.baselines[0]).toBe(oldId);
    expect(localStorage.getItem(first.backupKey!)).toBe(oldRaw);
  });

  it('(j) N11: a blocking journal entry appearing in storage mid-read during ensureBaseline drops the batch with 0 write frames, stores nothing, and calls onDrop', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(mkbw);
    const kbKey = mkbw.activeKbKey!;
    const oldId = readRecord(kbKey)!.baselines[0];
    const mock = device.transport as GenericMockTransport;
    const origPerf10 = await mock.getPerformance({ row: 1, col: 0 });
    const origPerf11 = await mock.getPerformance({ row: 1, col: 1 });

    // Damage the stored baseline mid-session while writes are on (no profile switch) so the next edit triggers ensureBaseline.
    const damagedRaw = corruptBackupWithEmptyRow0(first.backupKey!);
    expect(mkbw.hasBaseline(0)).toBe(false);

    let enteredRead!: () => void;
    const readEntered = new Promise<void>((r) => { enteredRead = r; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((r) => { releaseRead = r; });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (!gated && row === 0) {
        gated = true;
        enteredRead();
        await readGate;
      }
      return origLayout(row);
    });

    const onDrop = vi.fn();
    const idxBefore = mock.frameLog.length;
    enqueuePerfEdit(sync, 0, origPerf10, onDrop);
    const flushP = sync.flush().catch(() => undefined);
    await readEntered;

    // Simulate another tab writing an 'uncertain' blocking entry for perf:1,1 while ensureBaseline's read is in flight.
    const rec = readRecord(kbKey)!;
    rec.journal.push({
      id: 'other-tab:4',
      profile: 0,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,1', before: origPerf11 }],
      state: 'uncertain',
    });
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));

    releaseRead();
    await flushP;
    await flushPromises();

    expect(mkbw.unreadableRecord).toBeNull();
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(mock.frameLog.slice(idxBefore).filter((e) => isAnyWriteFrame(e.req))).toEqual([]);
    expect(readRecord(kbKey)!.baselines[0]).toBe(oldId);
    expect(localStorage.getItem(first.backupKey!)).toBe(damagedRaw);
    expect(storedBackupKeys()).toEqual([first.backupKey]);
  });
});

describe('F-G-8 & F-G-9 profile-scoped factsReadError and C3-R1 status surfaces', () => {
  it.each(['withBackup', 'withoutBackup'] as const)(
    '(k/%s) F-G-8: profile 2 read error hides on switching back to profile 1; returning to profile 2 re-reads cleanly; journal refusal is not shadowed',
    async (mode) => {
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const { banner, card } = await mountUi();
      await device.connectGenericMock('gmax', { latencyMs: 0 });
      await waitForAutoWrites(mkbw);
      const mock = device.transport as GenericMockTransport;

      if (mode === 'withBackup') {
        mock.setHardwareProfile(1);
        await device.profileChangedOnKeyboard(1);
        await mkbw.waitForFactsRead();
        await flushPromises();
        expect(mkbw.hasBaseline(1)).toBe(true);
        mock.setHardwareProfile(0);
        await device.profileChangedOnKeyboard(0);
        await mkbw.waitForFactsRead();
        await flushPromises();
      } else {
        expect(mkbw.hasBaseline(1)).toBe(false);
      }

      const origLayout = mock.getLayoutStyle.bind(mock);
      let failRow2 = true;
      let row2Attempts = 0;
      vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
        if (row === 2) {
          row2Attempts++;
          if (failRow2) throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, 2]);
        }
        return origLayout(row);
      });

      // Switch to profile 2 (index 1): its read fails.
      mock.setHardwareProfile(1);
      await device.profileChangedOnKeyboard(1);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();
      expect(mkbw.factsReadError).toBe(tr('mkbw.facts.readFailed', { error: tr('mkbw.readWhy.timeout') }));

      // Clear fault and return to profile 1 (index 0) via the keyboard's own switch.
      failRow2 = false;
      mock.setHardwareProfile(0);
      await device.profileChangedOnKeyboard(0);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();

      expect(mkbw.factsReadError).toBeNull();
      expect(mkbw.writesActive).toBe(true);
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
      expect(card.find('[data-testid="mkbw-facts-error-bar"]').exists()).toBe(false);
      expect(card.get('[data-testid="mkbw-status"]').text().trim()).toBe('');

      // Switch back to profile 2: a fresh read runs and clears the error with writes on.
      const attemptsBeforeReturn = row2Attempts;
      mock.setHardwareProfile(1);
      await device.profileChangedOnKeyboard(1);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();
      expect(row2Attempts).toBeGreaterThan(attemptsBeforeReturn);
      expect(mkbw.factsReadError).toBeNull();
      expect(mkbw.profileFactsReady).toBe(true);
      expect(mkbw.writesActive).toBe(true);
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');

      // With writes off on profile 1 due to a blocking journal entry, profile 2's error must not shadow refusalReason().
      if (mode === 'withoutBackup') {
        const kbKey = mkbw.activeKbKey!;
        const origPerf10 = await mock.getPerformance({ row: 1, col: 0 });
        await device.disconnect({ flush: false });
        const rec = readRecord(kbKey)!;
        rec.journal.push({
          id: 'other-tab:9',
          profile: 0,
          kind: 'perf',
          applied: 'onCommit',
          targets: [{ target: 'perf:1,0', before: { ...origPerf10, normalPress: 2.9, normalRelease: 2.9 } }],
          state: 'differs',
        });
        localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));

        while (mounted.length) mounted.pop()!.unmount();
        pinias.freshPinia();
        const d2 = useDeviceStore();
        const m2 = useMkbwStore();
        const mock2 = createGenericMock('gmax', { latencyMs: 0 });
        await d2.adoptFromFirmware(mock2, true);
        await m2.waitForFactsRead();
        await flushPromises();
        expect(m2.hasBlockingJournal).toBe(true);
        expect(m2.writesEnabled).toBe(false);

        const origLayout2 = mock2.getLayoutStyle.bind(mock2);
        vi.spyOn(mock2, 'getLayoutStyle').mockImplementation(async (row) => {
          if (row === 2) throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, 2]);
          return origLayout2(row);
        });
        mock2.setHardwareProfile(1);
        await d2.profileChangedOnKeyboard(1);
        await m2.waitForFactsRead();
        await flushPromises();
        expect(m2.factsReadError).toBe(tr('mkbw.facts.readFailed', { error: tr('mkbw.readWhy.timeout') }));

        mock2.setHardwareProfile(0);
        await d2.profileChangedOnKeyboard(0);
        await m2.waitForFactsRead();
        await flushPromises();
        expect(m2.writesEnabled).toBe(false);
        expect(m2.factsReadError).toBeNull();
        expect(m2.refusalReason()).toBe(tr('mkbw.refusal.journalBlocking', { k: m2.journalPausedCount }));
      }
    },
  );

  it.each(['en', 'vi'] as const)(
    '(l/%s) F-G-9: C3-R1 profile read failure shows unified factsReadError on banner, page lines, card, and perf refusal while rgbSleep writes; banner Read again restores all kinds',
    async (loc) => {
      setLocale(loc);
      const dupPattern = loc === 'en' ? /not available/gi : /chưa ghi được/gi;

      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const sync = useSyncStore();
      const router = createRouter({ history: createMemoryHistory(), routes });
      await router.push('/settings');
      await router.isReady();
      const banner = mount(ViewModeBanner, { global: { plugins: [router] } });
      const card = mount(GenericWriteCard, { global: { plugins: [router] } });
      const perfLine = mount(MkbwPageLine, { props: { kind: 'perf' }, global: { plugins: [router] } });
      const lightLine = mount(MkbwPageLine, { props: { kind: 'lightBase' }, global: { plugins: [router] } });
      const keymapLine = mount(MkbwPageLine, { props: { kind: 'keymap' }, global: { plugins: [router] } });
      mounted.push(banner, card, perfLine, lightLine, keymapLine);

      await device.connectGenericMock('gmax', { latencyMs: 0 });
      await waitForAutoWrites(mkbw);
      const mock = device.transport as GenericMockTransport;

      // Capture a usable baseline for profile 2 (index 1), then return to profile 1 (index 0).
      mock.setHardwareProfile(1);
      await device.profileChangedOnKeyboard(1);
      await mkbw.waitForFactsRead();
      await flushPromises();
      expect(mkbw.hasBaseline(1)).toBe(true);
      mock.setHardwareProfile(0);
      await device.profileChangedOnKeyboard(0);
      await mkbw.waitForFactsRead();
      await flushPromises();

      // Switch to profile 2 with its layout read failing -> C3-R1 (only rgbSleep granted, writesActive stays true).
      const origLayout = mock.getLayoutStyle.bind(mock);
      let failRow2 = true;
      vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
        if (failRow2 && row === 2) throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, 2]);
        return origLayout(row);
      });

      mock.setHardwareProfile(1);
      await device.profileChangedOnKeyboard(1);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();

      const expectedErr = tr('mkbw.facts.readFailed', { error: tr('mkbw.readWhy.timeout') });
      expect(mkbw.writesActive).toBe(true);
      expect(mkbw.profileReadFailed).toBe(true);
      expect(mkbw.enabledWriteKinds).toEqual(['rgbSleep']);
      expect(mkbw.factsReadError).toBe(expectedErr);

      // Banner renders readFailed with expectedErr (<=1 occurrence of "not available"/"chưa ghi được") and Read again.
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
      const bannerBody = banner.get('.vmb__text').text();
      expect(bannerBody).toContain(expectedErr);
      expect((bannerBody.match(dupPattern) ?? []).length).toBeLessThanOrEqual(1);
      expect(banner.find('[data-testid="view-mode-read-again"]').exists()).toBe(true);

      // Page lines (perf, lightBase, keymap) show the unwrapped expectedErr with warn styling.
      for (const [kind, wrapper] of [['perf', perfLine], ['lightBase', lightLine], ['keymap', keymapLine]] as const) {
        const el = wrapper.get(`[data-testid="mkbw-page-line-${kind}"]`);
        expect(el.classes(), kind).toContain('mkbw-line--warn');
        expect(el.text(), kind).toBe(expectedErr);
        expect((el.text().match(dupPattern) ?? []).length, kind).toBeLessThanOrEqual(1);
      }

      // Card shows expectedErr once inside mkbw-status with Read again (no duplicate mkbw-facts-error-bar).
      const statusText = card.get('[data-testid="mkbw-status"]').text();
      expect(statusText).toContain(expectedErr);
      expect(card.find('[data-testid="mkbw-status-retry"]').exists()).toBe(true);
      expect(card.find('[data-testid="mkbw-facts-error-bar"]').exists()).toBe(false);
      expect((card.text().match(dupPattern) ?? []).length).toBeLessThanOrEqual(1);

      // Profile edit (perf) is refused with expectedErr and sends 0 write frames.
      const origPerf = await mock.getPerformance({ row: 1, col: 0 });
      const idxPerf = mock.frameLog.length;
      clearToasts();
      enqueuePerfEdit(sync, 1, origPerf);
      await expect(sync.flush()).rejects.toThrow(expectedErr);
      await flushPromises();
      expect(mock.frameLog.slice(idxPerf).filter((e) => isAnyWriteFrame(e.req))).toEqual([]);

      // Global edit (rgbSleep) is still accepted and written.
      const origSleep = await mock.getRgbSleep();
      const expectedSleep = origSleep === 5 ? 10 : 5;
      const idxSleep = mock.frameLog.length;
      enqueueRgbSleepEdit(sync, origSleep);
      await sync.flush();
      await flushPromises();
      expect(await mock.getRgbSleep()).toBe(expectedSleep);
      expect(
        mock.frameLog.slice(idxSleep).some((e) => e.req[0] === FAMILY.GLOBAL && e.req[1] === 0x0d && e.req[2] === 0x00),
      ).toBe(true);

      // Clicking Read again on the banner restores writes on for all kinds and returns bannerState to 'on'.
      failRow2 = false;
      await banner.get('[data-testid="view-mode-read-again"]').trigger('click');
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();
      expect(mkbw.factsReadError).toBeNull();
      expect(mkbw.profileReadFailed).toBe(false);
      expect(mkbw.writesActive).toBe(true);
      expect(mkbw.enabledWriteKinds.length).toBeGreaterThan(1);
      expect(mkbw.enabledWriteKinds).toEqual(expect.arrayContaining(['perf', 'lightBase', 'keymap', 'rgbSleep']));
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
    },
  );
});

describe('Guard mutant coverage (S1, S2, S5, S6, S9, S23, S26)', () => {
  it('(m) S6: a blocking entry appearing in storage mid-read during automatic connect read prevents storing a baseline; clearing it via recheck stores baseline and enables writes', async () => {
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(m0);
    const kbKey = m0.activeKbKey!;
    const mock0 = d0.transport as GenericMockTransport;
    const origPerf11 = await mock0.getPerformance({ row: 1, col: 1 });
    await d0.disconnect({ flush: false });

    const rec = readRecord(kbKey)!;
    delete rec.baselines[0];
    localStorage.removeItem(first.backupKey!);
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));

    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    let enteredRead!: () => void;
    const readEntered = new Promise<void>((r) => { enteredRead = r; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((r) => { releaseRead = r; });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (device.status === 'connected' && !gated && row === 0) {
        gated = true;
        enteredRead();
        await readGate;
      }
      return origLayout(row);
    });

    await device.adoptFromFirmware(mock, true);
    await readEntered;

    const midRec = readRecord(kbKey)!;
    midRec.journal.push({
      id: 'other-tab:10',
      profile: 0,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,1', before: origPerf11 }],
      state: 'uncertain',
    });
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(midRec));

    releaseRead();
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(mkbw.unreadableRecord).toBeNull();
    expect(storedBackupKeys()).toEqual([]);
    expect(backupKeyForProfile(kbKey, 0)).toBeNull();
    expect(mkbw.writesEnabled).toBe(false);
    expect(mkbw.writesActive).toBe(false);

    // Clear the uncertain entry via replug check -> fresh valid baseline stored and writes turn on.
    await mkbw.runReplugCheck();
    const ready = await waitForAutoWrites(mkbw);
    expect(mkbw.journal).toEqual([]);
    expect(ready.backupKey).toBeTruthy();
    expect(validateBackupFile(JSON.parse(localStorage.getItem(ready.backupKey!)!)).ok).toBe(true);
    expect(mkbw.writesActive).toBe(true);
  });

  it('(n) S5: when retryFactsRead starts while blocked (sessionStop) and the blocker clears mid-read, the first read is discarded and the second clean read is stored', async () => {
    // Note: a blocking journal entry cannot clear mid-read through existing store APIs (pageMap is module-private,
    // syncUnionFromStorage is union-only, and replug/Keep/restore serialize behind pendingFactsRead), so sessionStop
    // exercises canStoreAtStart and retryFactsReadBody's clean follow-up read via the public writable computed.
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(mkbw);
    const kbKey = mkbw.activeKbKey!;
    const mock = device.transport as GenericMockTransport;

    const capturePerfRaw = async (press: number): Promise<number[]> => {
      const cur = await mock.getPerformance({ row: 1, col: 0 });
      const target = { ...cur, normalPress: press, normalRelease: press };
      sync.enqueue({
        key: `perf:seed:${press}`,
        group: SAVE_GROUP.PERFORMANCE,
        profile: 0,
        kind: 'perf',
        label: 'Travel 1,0',
        targets: [{ target: 'perf:1,0', before: cur }],
        write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, target); },
        verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), target),
      });
      await sync.flush();
      let captured: number[] | null = null;
      const off = mock.onPacketRaw((dir, bytes) => {
        if (dir === 'in' && bytes[0] === FAMILY.PERFORMANCE && bytes[1] === 0x01 && bytes[2] === 1 && bytes[3] === 0) {
          captured = Array.from(bytes);
        }
      });
      try {
        await mock.getPerformance({ row: 1, col: 0 });
      } finally {
        off();
      }
      return captured!;
    };

    const strayRaw = await capturePerfRaw(1.6);
    const cleanRaw = await capturePerfRaw(2.4);

    // Drop the stored baseline and enter a blocked state (sessionStop) with writes off.
    const rec = readRecord(kbKey)!;
    delete rec.baselines[0];
    localStorage.removeItem(first.backupKey!);
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
    mkbw.writesEnabled = false;
    mkbw.sessionStop = { at: '2026-12-10T00:00:00.000Z', kind: 'timeout', reason: 'test stop' };
    mkbw.refresh();
    expect(mkbw.hasBaseline(0)).toBe(false);

    let activeRaw = strayRaw;
    mock.setReplyOverride((req) => (
      req[0] === FAMILY.PERFORMANCE && req[1] === 0x01 && req[2] === 1 && req[3] === 0 ? activeRaw : undefined
    ));

    // Pause read #1 in step 7 (getProfileName), after step 6 already captured strayRaw (1.6) for perf:1,0.
    let enteredRead1!: () => void;
    const read1Entered = new Promise<void>((r) => { enteredRead1 = r; });
    let releaseRead1!: () => void;
    const read1Gate = new Promise<void>((r) => { releaseRead1 = r; });
    const origName = mock.getProfileName.bind(mock);
    let nameCalls = 0;
    vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
      nameCalls++;
      if (nameCalls === 1) {
        enteredRead1();
        await read1Gate;
      }
      return origName(p);
    });

    const retryP = mkbw.retryFactsRead();
    await read1Entered;

    activeRaw = cleanRaw;
    mkbw.sessionStop = null;
    mkbw.refresh();
    releaseRead1();

    expect(await retryP).toBe(true);
    await flushPromises();
    expect(nameCalls).toBe(2);
    const storedKey = backupKeyForProfile(kbKey, 0)!;
    expect(storedKey).toBeTruthy();
    const checked = validateBackupFile(JSON.parse(localStorage.getItem(storedKey)!));
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.backup.perf['1,0'].value.normalPress).toBe(2.4);
      expect(checked.backup.perf['1,0'].value.normalPress).not.toBe(1.6);
    }
    expect(mkbw.writesActive).toBe(true);
  });

  it('(o/sessionStop) S2: retryFactsRead with no baseline and an active sessionStop stores nothing and leaves writes off', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let failInitial = true;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (device.status === 'connected' && failInitial) throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, row]);
      return origLayout(row);
    });

    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(storedBackupKeys()).toEqual([]);

    failInitial = false;
    mkbw.sessionStop = { at: '2026-12-10T00:00:00.000Z', kind: 'timeout', reason: 'test stop' };
    mkbw.refresh();
    await mkbw.retryFactsRead();
    await flushPromises();

    expect(storedBackupKeys()).toEqual([]);
    expect(mkbw.writesEnabled).toBe(false);
    expect(mkbw.writesActive).toBe(false);
  });

  it('(o/boardStop) S2: retryFactsRead with no baseline and a persisted boardStop (alone, no journal or sessionStop) stores nothing and leaves writes off', async () => {
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    const s0 = useSyncStore();
    const mock0 = createGenericMock('g60', { latencyMs: 0 });
    await d0.adoptFromFirmware(mock0, true);
    const first = await waitForAutoWrites(m0);
    const kbKey = m0.activeKbKey!;
    const origPerf = await mock0.getPerformance({ row: 1, col: 0 });
    // Force verify read-back (and settle re-read) to return the unchanged origPerf so sync records a genuine board stop.
    vi.spyOn(mock0, 'getPerformance').mockResolvedValue(origPerf);
    enqueuePerfEdit(s0, 0, origPerf);
    await s0.flush().catch(() => undefined);
    await flushPromises();
    await d0.disconnect({ flush: false });

    const rec = readRecord(kbKey)!;
    expect(rec.stop).not.toBeNull();
    rec.journal = [];
    delete rec.baselines[0];
    localStorage.removeItem(first.backupKey!);
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));

    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(storedBackupKeys()).toEqual([]);

    await mkbw.retryFactsRead();
    await flushPromises();
    expect(storedBackupKeys()).toEqual([]);
    expect(mkbw.writesEnabled).toBe(false);
    expect(mkbw.writesActive).toBe(false);
  });

  it('(p) S1 / S23: dirty page map blocks storing profile 2 baseline while storage fails; once storage recovers, runCase3FactsRead flushes dirty map, takes a clean baseline, and grants writes', async () => {
    const zeroSerial = '0000000000000000';
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: zeroSerial } });
    await waitForAutoWrites(m0);
    const kbKey = m0.activeKbKey!;
    const recordKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    await d0.disconnect({ flush: false });

    const seedUnchecked = () => {
      localStorage.setItem(recordKey, JSON.stringify({
        v: 1,
        rulesVersion: 0,
        optIn: null,
        stop: null,
        journal: [],
        baselines: {},
        timeouts: {},
        noserialUnchecked: { 'c-seed': 1 },
        noserialOpen: {},
      }));
    };

    // Part 1 (kills S1): storage remains failing throughout the switch to profile 2 -> no memory baseline stored.
    {
      seedUnchecked();
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: zeroSerial } });
      await waitForAutoWrites(mkbw);
      const mock = device.transport as GenericMockTransport;

      const origSetItem = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === recordKey) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        return origSetItem.call(this, k, v);
      });
      mkbw.dismissNoserialNotice(mkbw.noserialUncheckedShown);
      expect(mkbw.hasBaseline(1)).toBe(false);

      mock.setHardwareProfile(1);
      device.activeProfile = 1;
      await nextTick();
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.hasBaseline(1)).toBe(false);
      expect(mkbw.getBaseline(1)).toBeNull();
      expect(mkbw.writesActive).toBe(false);
      expect(readRecord(kbKey)!.noserialUnchecked).toEqual({ 'c-seed': 1 });
      vi.restoreAllMocks();
      await device.disconnect({ flush: false });
    }

    // Part 2 (kills S23): storage recovers while profile 2's case-3 read is in flight -> flushes first, re-reads clean baseline, then grants.
    {
      seedUnchecked();
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: zeroSerial } });
      await waitForAutoWrites(mkbw);
      const mock = device.transport as GenericMockTransport;

      let blockRecordSave = true;
      const events: string[] = [];
      const origSetItem = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === recordKey) {
          if (blockRecordSave) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
          const parsed = JSON.parse(v) as MkbwRecord;
          const sum = Object.values(parsed.noserialUnchecked).reduce((a, b) => a + b, 0);
          events.push(`save:noserialUnchecked=${sum}`);
        }
        return origSetItem.call(this, k, v);
      });
      const origGrant = mock.grantGenericWrites.bind(mock);
      vi.spyOn(mock, 'grantGenericWrites').mockImplementation((kinds) => {
        events.push('grant');
        return origGrant(kinds);
      });

      mkbw.dismissNoserialNotice(mkbw.noserialUncheckedShown);

      let enteredRead!: () => void;
      const readEntered = new Promise<void>((r) => { enteredRead = r; });
      let releaseRead!: () => void;
      const readGate = new Promise<void>((r) => { releaseRead = r; });
      const origName = mock.getProfileName.bind(mock);
      let gated = false;
      vi.spyOn(mock, 'getProfileName').mockImplementation(async (p) => {
        if (!gated) {
          gated = true;
          enteredRead();
          await readGate;
        }
        return origName(p);
      });

      mock.setHardwareProfile(1);
      device.activeProfile = 1;
      await readEntered;
      expect(mkbw.hasBaseline(1)).toBe(false);

      events.length = 0;
      blockRecordSave = false;
      releaseRead();
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(readRecord(kbKey)!.noserialUnchecked).toEqual({});
      expect(mkbw.hasBaseline(1)).toBe(true);
      expect(validateBackupFile(mkbw.getBaseline(1)).ok).toBe(true);
      expect(mkbw.writesActive).toBe(true);
      expect(events).toEqual(['save:noserialUnchecked=0', 'grant']);
    }
  });

  it('(q) S9: direct runReplugCheck clearing a blocking entry on a profile with writesEnabled and no baseline triggers case-3 read, stores baseline, and grants all write kinds', async () => {
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(m0);
    const kbKey = m0.activeKbKey!;
    const mock0 = d0.transport as GenericMockTransport;
    mock0.setHardwareProfile(1);
    const origP1Key11 = await mock0.getPerformance({ row: 1, col: 1 });
    await d0.disconnect({ flush: false });

    const rec = readRecord(kbKey)!;
    delete rec.baselines[1];
    rec.journal.push({
      id: 'other-tab:11',
      profile: 1,
      kind: 'perf',
      applied: 'onCommit',
      targets: [{ target: 'perf:1,1', before: origP1Key11 }],
      state: 'uncertain',
    });
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));

    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    const mock = device.transport as GenericMockTransport;
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.hasBaseline(1)).toBe(false);

    // Fail the watcher's automatic replug check on profile 2 so the watcher task ends while writesEnabled stays true.
    const origGetPerf = mock.getPerformance.bind(mock);
    let failKey11 = true;
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => {
      if (failKey11 && pos.row === 1 && pos.col === 1) {
        throw new TransportTimeoutError([FAMILY.PERFORMANCE, 0x01, 1, 1]);
      }
      return origGetPerf(pos);
    });
    mock.setHardwareProfile(1);
    await device.profileChangedOnKeyboard(1);
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.hasBaseline(1)).toBe(false);

    // Now key (1, 1) matches RAM; direct "Kiểm tra lại" (runReplugCheck) clears it and triggers case-3 read.
    failKey11 = false;
    await mkbw.runReplugCheck();
    await mkbw.waitForFactsRead();
    await flushPromises();
    expect(mkbw.journal).toEqual([]);
    expect(mkbw.hasBaseline(1)).toBe(true);
    expect(backupKeyForProfile(kbKey, 1)).toBeTruthy();
    expect(mkbw.writesActive).toBe(true);
    expect([...mkbw.enabledWriteKinds].sort()).toEqual([...ALL_WRITE_KINDS].sort());
  });

  it('(r) S26: backupReplacedNotice resets to null on a new connection (same store instance)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(mkbw);
    expect(mkbw.backupReplacedNotice).toBeNull();
    await device.disconnect({ flush: false });

    corruptBackupWithEmptyRow0(first.backupKey!);
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    expect(mkbw.backupReplacedNotice).toBe(tr('mkbw.backup.replacedDamaged', { n: 1 }));

    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    expect(mkbw.backupReplacedNotice).toBeNull();
  });
});
