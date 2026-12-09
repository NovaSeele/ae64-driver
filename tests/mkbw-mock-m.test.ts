// DESIGN v6.48m (F-MOCK-1, F-MOCK-2, G-MOCK-1; M1, M2, M3):
// - M1: card recovery texts follow the journal (clear lastReplugCheck on Restore/Keep; step 1/2 only while unchecked; omit empty <ol>).
// - M2: counts and journal list are per distinct target (entry.profile, target); journal data itself stays unchanged.
// - M3: mock quirk `atOnceNeedsCommit` keeps at-once kinds in RAM until any 02 02 commit; `persistUncommitted` wins.
// Kills: MM-1, MM-2, MM-3, MM-4, MM-5, MM-6.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { useToast } from '../src/components/ui/toast';
import {
  GenericMockTransport, SAVE_GROUP, createGenericMock,
} from '../src/protocol';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { devQuirksFromSearch } from '../src/protocol/mockGeneric';
import { routes } from '../src/router';
import { DKS_FULL_HOLD, useAdvancedStore } from '../src/stores/advanced';
import type { DksAssignment } from '../src/stores/advanced';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_RECORD_PREFIX, keyboardKeyFor, perfRecordEqual, useMkbwStore,
} from '../src/stores/mkbw';
import type { MkbwJournalEntry, MkbwRecord } from '../src/stores/mkbw';
import { useSettingsStore } from '../src/stores/settings';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30_000 });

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
    write: async (trp: import('../src/protocol').Ae64Transport) => {
      await trp.setPerformance({ row, col }, next);
    },
    verify: async (trp: import('../src/protocol').Ae64Transport) => perfRecordEqual(await trp.getPerformance({ row, col }), next),
  };
}

function statusText(w: VueWrapper): string {
  const el = w.find('[data-testid="mkbw-replug-status"]');
  return el.exists() ? el.text().trim() : '';
}

function makeBlankRecord(overrides: Partial<MkbwRecord> = {}): MkbwRecord {
  return {
    v: 1,
    rulesVersion: 1,
    optIn: null,
    stop: null,
    journal: [],
    baselines: {},
    timeouts: {},
    noserialUnchecked: {},
    noserialOpen: {},
    ...overrides,
  };
}

describe('v6.48m: M1, M2, M3', () => {
  const pinias = createPiniaTracker();
  const mounted: VueWrapper[] = [];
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
    while (mounted.length > 0) mounted.pop()!.unmount();
    await pinias.disconnectAll();
    restorePoll?.();
    restorePoll = null;
    removeLocks();
    clearToasts();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  async function mountCard(): Promise<{ w: VueWrapper; router: Router }> {
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/settings');
    await router.isReady();
    const w = mount(GenericWriteCard, { global: { plugins: [router] } });
    mounted.push(w);
    await flushPromises();
    return { w, router };
  }

  async function connectAndEnable(name: GenericMockName, opts: GenericMockOptions = {}) {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock(name, { latencyMs: 0, ...opts });
    const mock = device.transport as GenericMockTransport;
    await mkbw.takeOptInBackup();
    const en = mkbw.enableWrites();
    expect(en.ok, en.reason).toBe(true);
    clearToasts();
    return { device, sync, mkbw, mock };
  }

  async function triggerPerfMismatchStop(
    mock: GenericMockTransport,
    sync: ReturnType<typeof useSyncStore>,
    pos: KeyPos = { row: 1, col: 0 },
  ) {
    const before = await mock.getPerformance(pos);
    const nextPress = before.normalPress === 1.5 ? 1.65 : 1.5;
    sync.enqueue(makePerfJob(pos.row, pos.col, before, nextPress));
    await expect(sync.flush()).rejects.toThrow();
    await flushPromises();
    return { pos, before, nextPress };
  }

  // ================================================================== M1

  describe('M1: card recovery texts follow the journal (kills MM-1, MM-2, MM-3)', () => {
    it('non-persist (gmax + mismatchOn 04 02): after stop -> after replug check (board stop, 0 entries -> no steps list) -> after Restore (status cleared)', async () => {
      const { device, sync, mkbw, mock } = await connectAndEnable('gmax', {
        quirks: { mismatchOn: '04 02' },
      });
      const { w } = await mountCard();

      // 1. After stop (before replug): 1 unchecked onCommit entry -> step 1 + step 2 shown, no status line yet
      await triggerPerfMismatchStop(mock, sync);
      expect(mkbw.boardStop).not.toBeNull();
      expect(mkbw.journal).toHaveLength(1);
      expect(mkbw.journal[0].state).not.toBe('differs');

      expect(statusText(w)).toBe('');
      expect(w.find('[data-testid="mkbw-journal-list"]').findAll('li')).toHaveLength(1);
      expect(w.find('[data-testid="mkbw-still-diff-tag"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(true);
      expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(true);
      expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(true);
      expect(w.findAll('[data-testid="mkbw-step-at-once"]')).toHaveLength(0);

      // 2. After replug check (non-persist): uncommitted write lost -> entry removed, board stop remains, NO steps list (kills MM-3)
      const m2 = mock.replug({ quirks: {} });
      await device.adoptFromFirmware(m2, true);
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.boardStop).not.toBeNull();
      expect(mkbw.journal).toHaveLength(0);
      expect(statusText(w)).toBe(t('mkbw.replug.allMatched', { n: 1 }));
      expect(w.find('[data-testid="mkbw-journal-list"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(false);
      expect(w.findAll('[data-testid="mkbw-step-at-once"]')).toHaveLength(0);

      // 3. After Restore from backup: old replug status line is cleared (kills MM-1), no steps list
      await w.get('[data-testid="mkbw-restore-baseline"]').trigger('click');
      await vi.waitFor(() => expect(w.find('[data-testid="mkbw-restore-result"]').exists()).toBe(true), { timeout: 15_000 });
      await flushPromises();

      expect(mkbw.lastReplugCheck).toBeNull();
      expect(statusText(w)).toBe('');
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);
    });

    it('persistUncommitted (g60 + mismatchOn 04 02): after stop -> after replug check (differs onCommit -> no step 1/2/list) -> after Restore (status cleared)', async () => {
      const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
        quirks: { mismatchOn: '04 02', persistUncommitted: true },
      });
      const { w } = await mountCard();

      // 1. After stop (before replug)
      await triggerPerfMismatchStop(mock, sync);
      expect(mkbw.boardStop).not.toBeNull();
      expect(mkbw.journal).toHaveLength(1);
      expect(statusText(w)).toBe('');
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(true);
      expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(true);
      expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(true);
      expect(w.findAll('[data-testid="mkbw-step-at-once"]')).toHaveLength(0);

      // 2. After replug check: entry is 'differs' (checked) -> NO step 1 (kills MM-2), NO step 2 (kills MM-3), NO <ol>
      const m2 = mock.replug({ quirks: { persistUncommitted: true } });
      await device.adoptFromFirmware(m2, true);
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.journal).toHaveLength(1);
      expect(mkbw.journal[0].state).toBe('differs');
      expect(statusText(w)).toBe(t('mkbw.replug.stillDiff', { k: 1 }));
      expect(w.find('[data-testid="mkbw-still-diff-tag"]').exists()).toBe(true);
      expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(false);
      expect(w.findAll('[data-testid="mkbw-step-at-once"]')).toHaveLength(0);
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);

      // 3. After Restore (card button): journal empty, old status line cleared (kills MM-1), restore result shown
      await w.get('[data-testid="mkbw-restore-journal"]').trigger('click');
      await vi.waitFor(() => expect(w.find('[data-testid="mkbw-restore-result"]').exists()).toBe(true), { timeout: 15_000 });
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.journal).toHaveLength(0);
      expect(mkbw.lastReplugCheck).toBeNull();
      expect(statusText(w)).toBe('');
      expect(w.find('[data-testid="mkbw-journal-list"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);
    });

    it('persistUncommitted (g60 + mismatchOn 04 02): after Keep, old replug status line is cleared and no steps list remains', async () => {
      const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
        quirks: { mismatchOn: '04 02', persistUncommitted: true },
      });
      const { w } = await mountCard();

      await triggerPerfMismatchStop(mock, sync);

      const m2 = mock.replug({ quirks: { persistUncommitted: true } });
      await device.adoptFromFirmware(m2, true);
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(statusText(w)).toBe(t('mkbw.replug.stillDiff', { k: 1 }));
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);

      // Confirm Keep via the card's button + dialog
      await w.get('[data-testid="mkbw-keep-values"]').trigger('click');
      await flushPromises();
      document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-keep-confirm"]')!.click();
      await vi.waitFor(() => expect(mkbw.journal).toHaveLength(0), { timeout: 15_000 });
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.lastReplugCheck).toBeNull();
      expect(statusText(w)).toBe('');
      expect(w.find('[data-testid="mkbw-journal-list"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);
    });

    it('failed Restore (file) and failed Keep also clear lastReplugCheck while preserving differing entries', async () => {
      // Part A: failed restoreFromFile clears lastReplugCheck when no blocking journal remains
      const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
        quirks: { mismatchOn: '04 02' },
      });
      const { w } = await mountCard();
      await triggerPerfMismatchStop(mock, sync);

      const m2 = mock.replug({ quirks: {} });
      await device.adoptFromFirmware(m2, true);
      await mkbw.waitForFactsRead();
      await flushPromises();
      expect(statusText(w)).toBe(t('mkbw.replug.allMatched', { n: 1 }));

      const badRes = await mkbw.restoreFromFile({ invalid: true });
      await flushPromises();
      expect(badRes.ok).toBe(false);
      expect(mkbw.lastReplugCheck).toBeNull();
      expect(statusText(w)).toBe('');

      // Part B: failed keepCurrentValues clears lastReplugCheck while keeping 'still different' tag
      // Use a fresh serial with no stored baseline so Keep must read a baseline first, and make that read fail.
      const keepFailSerial = '777777777777777777777777';
      const keepFailKey = keyboardKeyFor('00f00001', keepFailSerial).key;
      const samplePerf = await m2.getPerformance({ row: 1, col: 0 });
      const diffBefore: Performance = { ...samplePerf, normalPress: 0.5, normalRelease: 0.5 };
      await device.disconnect({ flush: false });
      localStorage.setItem(
        `${MKBW_RECORD_PREFIX}${keepFailKey}`,
        JSON.stringify(makeBlankRecord({
          journal: [{
            id: 'keepfail:1',
            profile: 0,
            kind: 'perf',
            applied: 'onCommit',
            targets: [{ target: 'perf:1,0', before: diffBefore }],
            state: 'stray',
          }],
        })),
      );
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: keepFailSerial } });
      await mkbw.waitForFactsRead();
      await flushPromises();

      const m4 = device.transport as GenericMockTransport;
      expect(mkbw.journal[0]?.state).toBe('differs');
      expect(statusText(w)).toBe(t('mkbw.replug.stillDiff', { k: 1 }));

      // Make Keep fail when reading the missing baseline (bad echo on 02 03 01 fails immediately)
      m4.setReplyOverride((req) => (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x01 ? [0xff, 0xff, 0, 0] : undefined));
      const keepRes = await mkbw.keepCurrentValues();
      await flushPromises();
      m4.setReplyOverride(undefined);

      expect(keepRes.ok).toBe(false);
      expect(mkbw.lastReplugCheck).toBeNull();
      expect(statusText(w)).toBe('');
      expect(w.find('[data-testid="mkbw-still-diff-tag"]').exists()).toBe(true);
    });

    it('atOnce entry in differs (rgbSleep mismatch): shows step 3 only (no step 1, no step 2), clears on Restore', async () => {
      const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
        quirks: { mismatchOn: '02 0d 00' },
      });
      const settings = useSettingsStore();
      await settings.load();
      const { w } = await mountCard();

      const nextSleep = settings.rgbSleep === 15 ? 20 : 15;
      settings.setRgbSleep(nextSleep);
      await sync.flush().catch(() => undefined);
      await flushPromises();

      // After stop: atOnce mismatch marks entry 'differs' -> step 3 shown, NO step 1, NO step 2
      expect(mkbw.boardStop).not.toBeNull();
      expect(mkbw.journal).toHaveLength(1);
      expect(mkbw.journal[0].applied).toBe('atOnce');
      expect(mkbw.journal[0].state).toBe('differs');

      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(true);
      expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(false);
      const step3 = w.findAll('[data-testid="mkbw-step-at-once"]');
      expect(step3).toHaveLength(1);
      expect(step3[0].text()).toBe(t('mkbw.stop.stepAtOnce', { what: t('mkbw.restore.phaseRgbSleep') }));

      // After replug check: still differs -> step 3 still shown, no step 1 or 2
      const m2 = mock.replug({ quirks: {} });
      await device.adoptFromFirmware(m2, true);
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(statusText(w)).toBe(t('mkbw.replug.stillDiff', { k: 1 }));
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(true);
      expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(false);
      expect(w.findAll('[data-testid="mkbw-step-at-once"]')).toHaveLength(1);

      // After Restore: status cleared, journal empty, steps list gone
      await w.get('[data-testid="mkbw-restore-journal"]').trigger('click');
      await vi.waitFor(() => expect(w.find('[data-testid="mkbw-restore-result"]').exists()).toBe(true), { timeout: 15_000 });
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.journal).toHaveLength(0);
      expect(mkbw.lastReplugCheck).toBeNull();
      expect(statusText(w)).toBe('');
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);
    });

    it('rendered steps list with a differs onCommit entry still hides step 1 (kills MM-2)', async () => {
      // Case 1: differs onCommit + differs atOnce -> <ol> renders with step 3 only; step 1 and step 2 are hidden
      const device = useDeviceStore();
      const serial1 = '555555555555555555555551';
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serial1 } });
      const mkbw = useMkbwStore();
      const kbKey1 = mkbw.activeKbKey!;
      const onCommitDiffers: MkbwJournalEntry = {
        id: 'mm2:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: null }],
        state: 'differs',
      };
      const atOnceDiffers: MkbwJournalEntry = {
        id: 'mm2:2',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 10 }],
        state: 'differs',
      };
      localStorage.setItem(
        `${MKBW_RECORD_PREFIX}${kbKey1}`,
        JSON.stringify(makeBlankRecord({ journal: [onCommitDiffers, atOnceDiffers] })),
      );
      mkbw.refresh();

      const { w } = await mountCard();
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(true);
      expect(w.findAll('[data-testid="mkbw-step-at-once"]')).toHaveLength(1);
      expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);

      // Case 2: differs onCommit + unchecked atOnce ('stray') -> <ol> renders with step 2 only; step 1 is hidden
      const serial2 = '555555555555555555555552';
      await device.disconnect({ flush: false });
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: serial2 } });
      const kbKey2 = mkbw.activeKbKey!;
      const atOnceUnchecked: MkbwJournalEntry = {
        id: 'mm2:3',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 10 }],
        state: 'stray',
      };
      localStorage.setItem(
        `${MKBW_RECORD_PREFIX}${kbKey2}`,
        JSON.stringify(makeBlankRecord({ journal: [onCommitDiffers, atOnceUnchecked] })),
      );
      mkbw.refresh();
      await flushPromises();

      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(true);
      expect(w.find('[data-testid="mkbw-step-reconnect"]').exists()).toBe(true);
      expect(w.findAll('[data-testid="mkbw-step-at-once"]')).toHaveLength(0);
      expect(w.find('[data-testid="mkbw-step-unplug"]').exists()).toBe(false);
    });
  });

  // ================================================================== M2

  describe('M2: counts and journal lines are per distinct target (kills MM-4, MM-5)', () => {
    it('gmax + sideEffect:calibrate + persistUncommitted (H4f phased): DKS stop -> replug -> Restore 1 stops at plan A -> 1 line, button k=2, distinct status counts -> Restore 2 empties journal', async () => {
      const { device, mkbw, mock } = await connectAndEnable('gmax', {
        quirks: { sideEffect: 'calibrate', persistUncommitted: true },
      });
      const adv = useAdvancedStore();
      await adv.load();
      const { w } = await mountCard();

      // Key S at (3, 2) on gmax (same target as H4f phased in the review report)
      const keyS = device.keys.find((k) => k.row === 3 && k.col === 2);
      expect(keyS).toBeDefined();
      const pos: KeyPos = { row: keyS!.row, col: keyS!.col };
      const origPerf = await mock.getPerformance(pos);
      expect((await mock.getAdvanced(pos)).type).toBe('NONE');

      // 1. DKS edit gives a board stop (sideEffect:calibrate), journaling adv:3,2 + perf:3,2
      const dks: DksAssignment = {
        type: 'DKS',
        keys: [keyS!.id],
        keycodes: [0x04, 0, 0, 0],
        travels: [DKS_FULL_HOLD, 0, 0, 0],
        dbs: [1.5, 3.0],
      };
      await expect(adv.save(dks)).rejects.toThrow();
      await flushPromises();

      expect(mkbw.boardStop).not.toBeNull();
      expect(mkbw.journal).toHaveLength(1);
      expect(mkbw.journal[0].targets.map((tg) => tg.target)).toEqual(['adv:3,2', 'perf:3,2']);

      // 2. Replug: button reads "Restore 2 values", status reads 2 still differ
      const m2 = mock.replug({ quirks: { sideEffect: 'calibrate', persistUncommitted: true } });
      await device.adoptFromFirmware(m2, true);
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.journal).toHaveLength(1);
      expect(mkbw.journal[0].state).toBe('differs');
      expect(mkbw.lastReplugCheck?.checkedCount).toBe(2);
      expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(2);
      expect(w.find('[data-testid="mkbw-journal-list"]').findAll('li')).toHaveLength(1);
      expect(w.get('[data-testid="mkbw-restore-journal"]').text()).toBe(t('mkbw.replug.restoreK', { k: 2 }));
      expect(statusText(w)).toBe(t('mkbw.replug.stillDiff', { k: 2 }));

      // 3. Card's Restore 1 stops at plan A (clear DKS triggers sideEffect:calibrate again), creating a 2nd journal entry over the same 2 targets
      await w.get('[data-testid="mkbw-restore-journal"]').trigger('click');
      await vi.waitFor(() => expect(w.find('[data-testid="mkbw-restore-result"]').exists()).toBe(true), { timeout: 15_000 });
      await mkbw.waitForFactsRead();
      await flushPromises();

      // Journal data itself is unchanged: both entries remain
      expect(mkbw.journal).toHaveLength(2);
      expect(mkbw.journal[0].targets.map((tg) => tg.target)).toEqual(['adv:3,2', 'perf:3,2']);
      expect(mkbw.journal[1].targets.map((tg) => tg.target)).toEqual(['adv:3,2', 'perf:3,2']);

      // 4. Card shows 1 line (no duplicate, kills MM-5), button k=2 (not 4, kills MM-4), distinct status counts (v6.48n N4: perf differs 1, adv not proven 1)
      const listItems = w.find('[data-testid="mkbw-journal-list"]').findAll('li');
      expect(listItems).toHaveLength(1);
      expect(listItems[0].find('[data-testid="mkbw-still-diff-tag"]').exists()).toBe(true);
      expect(w.get('[data-testid="mkbw-restore-journal"]').text()).toBe(t('mkbw.replug.restoreK', { k: 2 }));
      expect(mkbw.blockingTargetCount).toBe(2);
      expect(mkbw.journalPausedCount).toBe(2);
      expect(mkbw.lastReplugCheck?.checkedCount).toBe(1);
      expect(mkbw.lastReplugCheck?.stillDifferentCount).toBe(1);
      expect(mkbw.lastReplugCheck?.notProvenCount).toBe(1);
      expect(statusText(w)).toBe(`${t('mkbw.replug.stillDiff', { k: 1 })} ${t('mkbw.replug.notProven', { n: 1 })}`);

      // 5. Second Restore writes P0's tuning back, empties journal, clears counts and lines
      await w.get('[data-testid="mkbw-restore-journal"]').trigger('click');
      await vi.waitFor(() => expect(mkbw.journal).toHaveLength(0), { timeout: 15_000 });
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.journal).toHaveLength(0);
      expect(mkbw.lastReplugCheck).toBeNull();
      expect(statusText(w)).toBe('');
      expect(w.find('[data-testid="mkbw-journal-list"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-restore-journal"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-recovery-steps"]').exists()).toBe(false);

      // Board matches original adv (NONE) and original perf tuning
      expect((await m2.getAdvanced(pos)).type).toBe('NONE');
      const finalPerf = await m2.getPerformance(pos);
      expect(finalPerf.normalPress).toBe(origPerf.normalPress);
      expect(finalPerf.mode).toBe(origPerf.mode);
    });

    it('skipped newer entry in differs still sets the "still different" tag on the covering older line', async () => {
      const device = useDeviceStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const mkbw = useMkbwStore();
      const kbKey = mkbw.activeKbKey!;

      const older: MkbwJournalEntry = {
        id: 'm2:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: null }],
        state: 'stray',
      };
      const newer: MkbwJournalEntry = {
        id: 'm2:2',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: null }],
        state: 'differs',
      };
      localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(makeBlankRecord({ journal: [older, newer] })));
      mkbw.refresh();

      const { w } = await mountCard();
      const items = w.find('[data-testid="mkbw-journal-list"]').findAll('li');
      expect(items).toHaveLength(1);
      expect(items[0].find('[data-testid="mkbw-still-diff-tag"]').exists()).toBe(true);
      expect(w.get('[data-testid="mkbw-restore-journal"]').text()).toBe(t('mkbw.replug.restoreK', { k: 1 }));
      expect(mkbw.blockingTargetCount).toBe(1);
      expect(mkbw.journalPausedCount).toBe(1);
    });

    it('countOpenTargets counts distinct (profile, target) for blockingTargetCount, journalPausedCount and noserialOpen', async () => {
      // Part A: serial board — two entries on same (0, perf:1,0) count as 1, plus same target on profile 1 does not merge
      const device = useDeviceStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const mkbw = useMkbwStore();
      const kbKey = mkbw.activeKbKey!;
      const entries: MkbwJournalEntry[] = [
        { id: 'c:1', profile: 0, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,0', before: null }], state: 'stray' },
        { id: 'c:2', profile: 0, kind: 'perf', applied: 'onCommit', targets: [{ target: 'perf:1,0', before: null }], state: 'differs' },
        { id: 'c:3', profile: null, kind: 'rgbSleep', applied: 'atOnce', targets: [{ target: 'rgbSleep', before: 10 }], state: 'differs' },
        { id: 'c:4', profile: null, kind: 'rgbSleep', applied: 'atOnce', targets: [{ target: 'rgbSleep', before: 15 }], state: 'differs' },
      ];
      localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(makeBlankRecord({ journal: entries })));
      mkbw.refresh();

      expect(mkbw.blockingTargetCount).toBe(2);
      expect(mkbw.journalPausedCount).toBe(2);

      // Part B: noserial board — two open entries over the same two targets (H4f phased Restore 1 stop) record noserialOpen = 2, not 4
      await device.disconnect({ flush: false });
      pinias.freshPinia();
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      await d2.connectGenericMock('gmax', {
        latencyMs: 0,
        quirks: { serial: '000000000000000000000000', sideEffect: 'calibrate', persistUncommitted: true },
      });
      await m2.takeOptInBackup();
      expect(m2.enableWrites().ok).toBe(true);
      const adv = useAdvancedStore();
      await adv.load();
      const keyS = d2.keys.find((k) => k.row === 3 && k.col === 2)!;
      await expect(adv.save({
        type: 'DKS',
        keys: [keyS.id],
        keycodes: [0x04, 0, 0, 0],
        travels: [DKS_FULL_HOLD, 0, 0, 0],
        dbs: [1.5, 3.0],
      })).rejects.toThrow();

      // Restore 1 stops at plan A and adds a second entry on the same (0, adv:3,2) + (0, perf:3,2) targets
      await m2.restoreJournal();
      await m2.waitForFactsRead();
      expect(m2.journal).toHaveLength(2);
      expect(m2.blockingTargetCount).toBe(2);
      expect(m2.journalPausedCount).toBe(2);
      const storedNoserial = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${m2.activeKbKey!}`)!) as MkbwRecord;
      expect(Object.values(storedNoserial.noserialOpen)).toEqual([2]);
    });
  });

  // ================================================================== M3

  describe('M3: mock quirk atOnceNeedsCommit (kills MM-6)', () => {
    it('g60 + atOnceNeedsCommit through the generic app path: replug reloads board old values everywhere with no journal entry', async () => {
      const { device, sync, mkbw, mock } = await connectAndEnable('g60', {
        quirks: { atOnceNeedsCommit: true },
      });
      const settings = useSettingsStore();
      await settings.load();

      const origProfile = device.activeProfile;
      const origName0 = device.profileNames[0];
      const origSleep = settings.rgbSleep;
      const nextProfile = origProfile === 0 ? 1 : 0;
      const nextSleep = origSleep === 15 ? 20 : 15;
      const nextName = 'TempNameM3';

      const writeStart = mock.frameLog.length;

      // Change RGB sleep, profile 0 name, and active profile through the real generic app stores
      settings.setRgbSleep(nextSleep);
      await sync.flush();
      await device.renameProfile(0, nextName);
      await device.switchProfile(nextProfile);
      await mkbw.waitForFactsRead();
      await flushPromises();

      // No 02 02 commit sent, no journal entry, app shows the new values before replug
      const commits = mock.frameLog.slice(writeStart).filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02);
      expect(commits).toHaveLength(0);
      expect(mkbw.journal).toHaveLength(0);
      expect(settings.rgbSleep).toBe(nextSleep);
      expect(device.profileNames[0]).toBe(nextName);
      expect(device.activeProfile).toBe(nextProfile);

      // Replug: mock drops uncommitted at-once values back to flash; app reloads board's old values
      const m2 = mock.replug();
      await device.adoptFromFirmware(m2, true);
      await mkbw.waitForFactsRead();
      await settings.load();
      await flushPromises();

      expect(device.activeProfile).toBe(origProfile);
      expect(device.profileNames[0]).toBe(origName0);
      expect(settings.rgbSleep).toBe(origSleep);
      expect(mkbw.journal).toHaveLength(0);
      expect(mkbw.boardStop).toBeNull();
      expect(mkbw.sessionStop).toBeNull();
    });

    it('bare mock unit test: atOnceNeedsCommit drops uncommitted at-once writes on replug (kills MM-6), commits copy them to flash, and persistUncommitted wins', async () => {
      const grantForTest = async (trp: GenericMockTransport) => {
        await trp.getDeviceInfo();
        await trp.getProtocolVersion();
        trp.setSupport('generic');
        const pCount = await trp.getProfileCount();
        await trp.getActiveProfile();
        for (let p = 0; p < pCount; p++) await trp.getProfileName(p);
        await trp.getRgbSleep();
        await trp.getLightingAreas();
        await trp.getLightingBase(0);
        trp.grantGenericWrites(['profileSelect', 'profileName', 'rgbSleep', 'lightBase']);
        trp.setGenericBeforeSend(() => {});
      };
      const writeAtOnce = async (trp: GenericMockTransport, profile: number, name0: string, name1: string, sleep: number) => {
        await trp.setActiveProfile(profile);
        await trp.getActiveProfile();
        await trp.setProfileName(0, name0);
        await trp.getProfileName(0);
        await trp.setProfileName(1, name1);
        await trp.getProfileName(1);
        await trp.setRgbSleep(sleep);
        await trp.getRgbSleep();
      };

      // (a) Without any 02 02 commit, replug drops all three at-once kinds
      const m1 = createGenericMock('g60', { latencyMs: 0, quirks: { atOnceNeedsCommit: true } });
      await grantForTest(m1);
      const origProfile = await m1.getActiveProfile();
      const origName0 = await m1.getProfileName(0);
      const origName1 = await m1.getProfileName(1);
      const origSleep = await m1.getRgbSleep();

      const nextProfile = origProfile === 0 ? 1 : 0;
      const nextSleep = origSleep === 15 ? 25 : 15;
      await writeAtOnce(m1, nextProfile, 'RamOnly0', 'RamOnly1', nextSleep);

      // Visible in RAM before replug
      expect(await m1.getActiveProfile()).toBe(nextProfile);
      expect(await m1.getProfileName(0)).toBe('RamOnly0');
      expect(await m1.getProfileName(1)).toBe('RamOnly1');
      expect(await m1.getRgbSleep()).toBe(nextSleep);

      // Replug reloads flash -> old values back
      const m1After = m1.replug();
      await grantForTest(m1After);
      expect(await m1After.getActiveProfile()).toBe(origProfile);
      expect(await m1After.getProfileName(0)).toBe(origName0);
      expect(await m1After.getProfileName(1)).toBe(origName1);
      expect(await m1After.getRgbSleep()).toBe(origSleep);

      // (b) Any 02 02 commit (e.g. group 3 LIGHTING) copies all three to flash so they survive replug
      await writeAtOnce(m1After, nextProfile, 'Committed0', 'Committed1', nextSleep);
      await m1After.setLightingBase(await m1After.getLightingBase(0));
      await m1After.getLightingBase(0);
      m1After.ackReadBack([0x05, 0x01, 0, 0]);
      await m1After.commit(SAVE_GROUP.LIGHTING);

      const m1Committed = m1After.replug();
      expect(await m1Committed.getActiveProfile()).toBe(nextProfile);
      expect(await m1Committed.getProfileName(0)).toBe('Committed0');
      expect(await m1Committed.getProfileName(1)).toBe('Committed1');
      expect(await m1Committed.getRgbSleep()).toBe(nextSleep);

      // (c) With persistUncommitted also set, persistUncommitted wins even without a commit
      const m2 = createGenericMock('g60', {
        latencyMs: 0,
        quirks: { atOnceNeedsCommit: true, persistUncommitted: true },
      });
      await grantForTest(m2);
      await writeAtOnce(m2, nextProfile, 'PersistWins', 'PersistWins1', nextSleep);

      const m2After = m2.replug();
      expect(await m2After.getActiveProfile()).toBe(nextProfile);
      expect(await m2After.getProfileName(0)).toBe('PersistWins');
      expect(await m2After.getProfileName(1)).toBe('PersistWins1');
      expect(await m2After.getRgbSleep()).toBe(nextSleep);
    });

    it('?quirk= parser parses atOnceNeedsCommit (bare, :true, :false, and absent without ?mock=)', () => {
      expect(devQuirksFromSearch('?mock=g60&quirk=atOnceNeedsCommit')).toEqual({ atOnceNeedsCommit: true });
      expect(devQuirksFromSearch('?mock=g60&quirk=atOnceNeedsCommit:true')).toEqual({ atOnceNeedsCommit: true });
      expect(devQuirksFromSearch('?mock=g60&quirk=atOnceNeedsCommit:false')).toEqual({ atOnceNeedsCommit: false });
      expect(devQuirksFromSearch('?mock=g60&quirk=atOnceNeedsCommit&quirk=persistUncommitted')).toEqual({
        atOnceNeedsCommit: true,
        persistUncommitted: true,
      });
      expect(devQuirksFromSearch('?quirk=atOnceNeedsCommit')).toBeUndefined();
    });
  });
});
