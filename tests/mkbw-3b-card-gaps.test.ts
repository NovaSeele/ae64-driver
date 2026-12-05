// MKB-W step 3b — GenericWriteCard gap tests (G-3B-1..G-3B-4), R5 absent vs damaged baseline text,
// and R6 backup file size cap + mock backup size measurement.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import Button from '../src/components/ui/Button.vue';
import { useToast } from '../src/components/ui/toast';
import * as keyboardExportMod from '../src/data/keyboardExport';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { GenericMockTransport } from '../src/protocol';
import { ALL_GENERIC_MOCK_NAMES, WRITE_MOCK_NAMES } from '../src/protocol/mockGeneric';
import type { GenericMockName } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_BACKUP_FILE_MAX_BYTES,
  MKBW_BACKUP_PREFIX,
  MKBW_RECORD_PREFIX,
  keyboardKeyFor,
  useMkbwStore,
} from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { installLocks, removeLocks } from './fake-locks';

vi.setConfig({ testTimeout: 30000 });

let pinia: Pinia;
let restorePoll: (() => void) | null = null;
const mounted: VueWrapper[] = [];

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => {
    Reflect.deleteProperty(document, 'visibilityState');
  };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function makeRouter(): Router {
  return createRouter({ history: createMemoryHistory(), routes });
}

function blankRecord(overrides: Partial<MkbwRecord> = {}): MkbwRecord {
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

function writeStoredRecord(kbKey: string, rec: MkbwRecord): void {
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
}

function readStoredRecord(kbKey: string): MkbwRecord | null {
  const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
  return raw ? (JSON.parse(raw) as MkbwRecord) : null;
}

function writeFramesSince(mock: GenericMockTransport, startIdx: number): number[][] {
  return mock.frameLog.slice(startIdx).map((e) => e.req).filter((f) => isWriteCommand(f));
}

async function mountWithRouter(
  component: Parameters<typeof mount>[0],
  path = '/settings',
): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(path);
  await router.isReady();
  const w = mount(component, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return { w, router };
}

function findButtonClickHandler(w: VueWrapper, testId: string): () => unknown {
  const btn = w.findAllComponents(Button).find((c) => c.attributes('data-testid') === testId);
  expect(btn, `Button[data-testid="${testId}"] not found`).toBeDefined();
  const onClick = (btn!.vm.$attrs as { onClick?: () => unknown }).onClick;
  expect(typeof onClick, `onClick handler missing on ${testId}`).toBe('function');
  return onClick!;
}

beforeEach(() => {
  installLocks();
  restorePoll = pauseProfilePoll();
  clearToasts();
  pinia = createPinia();
  setActivePinia(pinia);
  setLocale('vi');
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1000 } }]); }
    unobserve() {}
    disconnect() {}
  });
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  vi.spyOn(keyboardExportMod, 'downloadKeyboardExport').mockImplementation(() => undefined);
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // ignore
  }
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  clearToasts();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('GenericWriteCard gaps (G-3B-1..G-3B-4)', () => {
  // Mutant B4: `canStartOptIn` computed drops `!s.hasBlockingJournal`.
  it('G-3B-1 (mutant B4): blocking journal disables step 1 & step 2 and direct step-2 handler does not call takeOptInBackup', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;
    expect(mkbw.allGlobalChecksPass).toBe(true);

    writeStoredRecord(kbKey, blankRecord({
      journal: [{
        id: 'g3b1:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'perf:1,0', before: null }],
      }],
    }));
    mkbw.refresh();
    expect(mkbw.allGlobalChecksPass).toBe(true);
    expect(mkbw.hasBlockingJournal).toBe(true);

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    const step1 = w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement;
    const step2 = w.get('[data-testid="mkbw-step2"]').element as HTMLButtonElement;
    expect(step1.disabled).toBe(true);
    expect(step2.disabled).toBe(true);

    const backupSpy = vi.spyOn(mkbw, 'takeOptInBackup');
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await findButtonClickHandler(w, 'mkbw-step2')();
    await flushPromises();
    expect(backupSpy).not.toHaveBeenCalled();
  });

  // Mutant B5: `canStartOptIn` computed drops `s.sessionStop === null`.
  it('G-3B-2 (mutant B5): sessionStop disables step 1 & step 2 and direct step-2 handler does not call takeOptInBackup', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    expect(mkbw.allGlobalChecksPass).toBe(true);
    expect(mkbw.hasBlockingJournal).toBe(false);

    mkbw.sessionStop = { at: '2026-12-04T00:00:00.000Z', kind: 'timeout', reason: 'stop' };
    await nextTick();
    expect(mkbw.allGlobalChecksPass).toBe(true);
    expect(mkbw.hasBlockingJournal).toBe(false);

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    const step1 = w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement;
    const step2 = w.get('[data-testid="mkbw-step2"]').element as HTMLButtonElement;
    expect(step1.disabled).toBe(true);
    expect(step2.disabled).toBe(true);

    const backupSpy = vi.spyOn(mkbw, 'takeOptInBackup');
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await findButtonClickHandler(w, 'mkbw-step2')();
    await flushPromises();
    expect(backupSpy).not.toHaveBeenCalled();
  });

  // Mutant B26: noserial dismiss passes live `s.noserialUncheckedShown` instead of the rendered snapshot.
  it('G-3B-3 (mutant B26): same-tick Dismiss after store map changes {c1:1} -> {c1:2} passes rendered snapshot {c1:1}', async () => {
    const device = useDeviceStore();
    const zeroSerial = '000000000000000000000000';
    const kbKey = keyboardKeyFor('00f00001', zeroSerial).key;
    expect(kbKey).toBe('00f00001:noserial');
    writeStoredRecord(kbKey, blankRecord({ noserialUnchecked: { c1: 1 } }));

    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: zeroSerial } });
    const mkbw = useMkbwStore();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    expect(w.get('[data-testid="mkbw-noserial-notice"]').text()).toContain(
      t('mkbw.noserial.unchecked', { k: 1 }),
    );
    expect(mkbw.noserialUncheckedShown).toEqual({ c1: 1 });

    const dismissSpy = vi.spyOn(mkbw, 'dismissNoserialNotice');
    const dismissBtn = w.get('[data-testid="mkbw-noserial-dismiss"]').element as HTMLButtonElement;

    // Mutate the store so the live computed map becomes { c1: 2 }, then click Dismiss in the SAME tick (no await).
    writeStoredRecord(kbKey, blankRecord({ noserialUnchecked: { c1: 2 } }));
    mkbw.refresh();
    expect(mkbw.noserialUncheckedShown).toEqual({ c1: 2 });
    dismissBtn.click();

    expect(dismissSpy).toHaveBeenCalledTimes(1);
    expect(dismissSpy).toHaveBeenCalledWith({ c1: 1 });
    await flushPromises();
    expect(readStoredRecord(kbKey)?.noserialUnchecked).toEqual({ c1: 2 });
  });

  // Mutant B27: the card's "Tắt ghi" button or its click handler allowed during a restore.
  it('G-3B-4 (mutant B27): turn-off button is disabled during restore and direct handler neither calls disableWrites nor shows a toast', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    const mock = device.transport as GenericMockTransport;
    const mockEx = mock as unknown as {
      exchange: (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;
    };
    const origExchange = mockEx.exchange.bind(mockEx);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let gated = false;
    vi.spyOn(mockEx, 'exchange').mockImplementation(async (frame, timeoutMs) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origExchange(frame, timeoutMs);
    });

    const restoreP = mkbw.restoreFromBaseline(0);
    try {
      await vi.waitFor(() => expect(mkbw.restoreRunning).toBe(true), { timeout: 10000 });
      await nextTick();

      const turnOffBtn = w.get('[data-testid="mkbw-turn-off"]').element as HTMLButtonElement;
      expect(turnOffBtn.disabled).toBe(true);

      clearToasts();
      const disableSpy = vi.spyOn(mkbw, 'disableWrites');
      await w.get('[data-testid="mkbw-turn-off"]').trigger('click');
      await findButtonClickHandler(w, 'mkbw-turn-off')();
      await flushPromises();

      expect(disableSpy).not.toHaveBeenCalled();
      expect(useToast().items.value).toHaveLength(0);
    } finally {
      release();
      await restoreP;
    }
  });
});

describe('R5: absent baseline (noBackupYet) vs damaged baseline (noBackup)', () => {
  it('distinguishes absent baselines from damaged JSON/schema baselines in card UI, restoreStartRefusal, and restoreFromBaseline with 0 write frames', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const mock = device.transport as GenericMockTransport;
    const kbKey = mkbw.activeKbKey!;
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    const absentText = t('mkbw.restore.noBackupYet', { n: 1 });
    const damagedText = t('mkbw.restore.noBackup', { n: 1 });

    // 1. Absent baseline (fresh g60, never backed up -> no baselines[0] id)
    expect((w.get('[data-testid="mkbw-restore-baseline"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(absentText);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(absentText);
    const start1 = mock.frameLog.length;
    const res1 = await mkbw.restoreFromBaseline(0);
    expect(res1).toEqual({ ok: false, message: absentText });
    expect(writeFramesSince(mock, start1)).toHaveLength(0);

    // Take a real backup to get a stored backup id for profile 0
    const exp = await mkbw.takeOptInBackup();
    const rec = readStoredRecord(kbKey)!;
    const backupId = rec.baselines[0];
    expect(backupId).toBeTruthy();

    // 1b. Lost backup payload (id exists in record, but localStorage item for MKBW_BACKUP_PREFIX + id is null) -> damaged (noBackup)
    localStorage.removeItem(`${MKBW_BACKUP_PREFIX}${backupId}`);
    mkbw.refresh();
    await nextTick();
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(damagedText);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(damagedText);
    const start1b = mock.frameLog.length;
    const res1b = await mkbw.restoreFromBaseline(0);
    expect(res1b).toEqual({ ok: false, message: damagedText });
    expect(writeFramesSince(mock, start1b)).toHaveLength(0);

    // 2. Damaged backup key: non-JSON string
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${backupId}`, 'not json');
    mkbw.refresh();
    await nextTick();
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(damagedText);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(damagedText);
    const start2 = mock.frameLog.length;
    const res2 = await mkbw.restoreFromBaseline(0);
    expect(res2).toEqual({ ok: false, message: damagedText });
    expect(writeFramesSince(mock, start2)).toHaveLength(0);

    // 3. Damaged backup key: valid JSON object failing backup schema
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${backupId}`, JSON.stringify({ schema: 'mkb-backup/1', broken: true }));
    mkbw.refresh();
    await nextTick();
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(damagedText);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(damagedText);
    const start3 = mock.frameLog.length;
    const res3 = await mkbw.restoreFromBaseline(0);
    expect(res3).toEqual({ ok: false, message: damagedText });
    expect(writeFramesSince(mock, start3)).toHaveLength(0);

    // 3b. Damaged backup key: profile mismatch
    const wrongProfile = structuredClone(exp.backup);
    wrongProfile.global.activeProfile = 1;
    localStorage.setItem(`${MKBW_BACKUP_PREFIX}${backupId}`, JSON.stringify(wrongProfile));
    mkbw.refresh();
    await nextTick();
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(damagedText);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(damagedText);
    const start3b = mock.frameLog.length;
    const res3b = await mkbw.restoreFromBaseline(0);
    expect(res3b).toEqual({ ok: false, message: damagedText });
    expect(writeFramesSince(mock, start3b)).toHaveLength(0);

    // 4. Absent baseline on a noserial connection (no connNoserialBaselines entry)
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: '000000000000000000000000' } });
    await flushPromises();
    const noserialMock = device.transport as GenericMockTransport;
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(absentText);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(absentText);
    const start4 = noserialMock.frameLog.length;
    const res4 = await mkbw.restoreFromBaseline(0);
    expect(res4).toEqual({ ok: false, message: absentText });
    expect(writeFramesSince(noserialMock, start4)).toHaveLength(0);
  });
});

describe('R6: backup file size cap & mock backup size measurement', () => {
  it('refuses picked files over MKBW_BACKUP_FILE_MAX_BYTES before reading, and reads files at the exact cap normally', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const exp = await mkbw.takeOptInBackup();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    const input = w.get('[data-testid="mkbw-file-input"]').element as HTMLInputElement;
    const restoreSpy = vi.spyOn(mkbw, 'restoreFromFile');

    // File over cap: text() / arrayBuffer() never called, restoreFromFile never called, fileTooLarge shown (vi and en)
    const overFile = new File(['x'], 'b.json', { type: 'application/json' });
    Object.defineProperty(overFile, 'size', { value: MKBW_BACKUP_FILE_MAX_BYTES + 1 });
    const overTextSpy = vi.spyOn(overFile, 'text');
    const overBufSpy = typeof overFile.arrayBuffer === 'function' ? vi.spyOn(overFile, 'arrayBuffer') : null;

    Object.defineProperty(input, 'files', { configurable: true, value: [overFile] });
    await w.get('[data-testid="mkbw-file-input"]').trigger('change');
    await flushPromises();

    expect(overTextSpy).not.toHaveBeenCalled();
    if (overBufSpy) expect(overBufSpy).not.toHaveBeenCalled();
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(w.get('[data-testid="mkbw-restore-result"]').text()).toBe(t('mkbw.restore.fileTooLarge'));

    setLocale('en');
    Object.defineProperty(input, 'files', { configurable: true, value: [overFile] });
    await w.get('[data-testid="mkbw-file-input"]').trigger('change');
    await flushPromises();
    expect(w.get('[data-testid="mkbw-restore-result"]').text()).toBe(t('mkbw.restore.fileTooLarge'));
    setLocale('vi');

    // File exactly at cap: read normally and passed to restoreFromFile
    const atCapFile = new File([exp.json], exp.fileName, { type: 'application/json' });
    Object.defineProperty(atCapFile, 'size', { value: MKBW_BACKUP_FILE_MAX_BYTES });
    const atCapTextSpy = vi.spyOn(atCapFile, 'text');

    Object.defineProperty(input, 'files', { configurable: true, value: [atCapFile] });
    await w.get('[data-testid="mkbw-file-input"]').trigger('change');
    await vi.waitFor(() => expect(restoreSpy).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await vi.waitFor(() => expect(mkbw.restoreRunning).toBe(false), { timeout: 15000 });
    await flushPromises();

    expect(atCapTextSpy).toHaveBeenCalledTimes(1);
    expect(w.get('[data-testid="mkbw-restore-result"]').text()).toBe(t('mkbw.restore.done', { n: 0 }));
  });

  it('MKBW_BACKUP_FILE_MAX_BYTES is >= 1 MiB and >= 4x the largest pretty-printed mock backup', async () => {
    const maybeSetImmediate = (globalThis as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
    const realSetImmediate = typeof maybeSetImmediate === 'function' ? maybeSetImmediate.bind(globalThis) : undefined;
    const drainTurn = async () => {
      if (realSetImmediate) {
        await new Promise<void>((r) => { realSetImmediate(r); });
        return;
      }
      for (let i = 0; i < 32; i++) await Promise.resolve();
    };
    const runFast = async (fn: () => Promise<void>) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      let settled = false;
      let ok = false;
      let err: unknown;
      const p = Promise.resolve().then(fn).then(
        () => { settled = true; ok = true; },
        (e) => { settled = true; err = e; },
      );
      try {
        for (let step = 0; step < 200_000 && !settled; step++) {
          await drainTurn();
          if (settled) break;
          if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
        }
        if (!settled) throw new Error('did not settle under fake timers');
        if (!ok) throw err;
        await p;
      } finally {
        vi.useRealTimers();
      }
    };

    await runFast(async () => {
      expect(MKBW_BACKUP_FILE_MAX_BYTES).toBeGreaterThanOrEqual(1_048_576);
      const measured: Record<string, number> = {};

      for (const name of ALL_GENERIC_MOCK_NAMES as readonly GenericMockName[]) {
        setActivePinia(createPinia());
        localStorage.clear();
        const device = useDeviceStore();
        await device.connectGenericMock(name, { latencyMs: 0 });
        if (!device.connected || device.support !== 'generic') {
          await device.disconnect({ flush: false }).catch(() => undefined);
          continue;
        }
        const mkbw = useMkbwStore();
        try {
          const exp = await mkbw.takeOptInBackup();
          const byteLen = new TextEncoder().encode(exp.json).length;
          measured[name] = exp.json.length;
          expect(exp.json.length * 4, `${name}: json.length=${exp.json.length}`).toBeLessThanOrEqual(
            MKBW_BACKUP_FILE_MAX_BYTES,
          );
          expect(byteLen * 4, `${name}: byteLen=${byteLen}`).toBeLessThanOrEqual(
            MKBW_BACKUP_FILE_MAX_BYTES,
          );
        } catch {
          // Mocks that intentionally fail backup reads (e.g. gsilent / gmiss) cannot produce a backup.
          expect((WRITE_MOCK_NAMES as readonly string[]).includes(name), `${name} must back up`).toBe(false);
        } finally {
          await device.disconnect({ flush: false }).catch(() => undefined);
        }
      }

      // Ensure every write-capable mock was measured
      for (const name of WRITE_MOCK_NAMES) {
        expect(measured[name], `${name} missing from measurement`).toBeGreaterThan(0);
      }
    });
  }, 60_000);
});

describe('GenericWriteCard onTakeBackup guard gaps (G-3B-9..G-3B-11)', () => {
  type SetupStateWithTakeBackup = { $: { setupState: { onTakeBackup: () => Promise<void> } } };

  // Mutant F14: `onTakeBackup` guard drops `!canStartOptIn.value`.
  it('G-3B-9 (mutant F14): direct onTakeBackup after step 1 checked does not call takeOptInBackup when blocking journal or sessionStop appears', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    await w.get('[data-testid="mkbw-step1"]').setValue(true);
    await nextTick();

    // Sub-case 1: sessionStop set after step 1 was ticked
    mkbw.sessionStop = { at: '2026-12-05T00:00:00.000Z', kind: 'timeout', reason: 'stop' };
    await nextTick();
    expect(mkbw.hasBlockingJournal).toBe(false);

    const backupSpy = vi.spyOn(mkbw, 'takeOptInBackup');
    expect((w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement).checked).toBe(true);
    await (w.vm as unknown as SetupStateWithTakeBackup).$.setupState.onTakeBackup();
    await flushPromises();
    expect(backupSpy).not.toHaveBeenCalled();

    // Sub-case 2: clear sessionStop, add blocking journal instead
    mkbw.sessionStop = null;
    writeStoredRecord(kbKey, blankRecord({
      journal: [{
        id: 'g3b9:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        state: 'stray',
        targets: [{ target: 'perf:1,0', before: null }],
      }],
    }));
    mkbw.refresh();
    await nextTick();
    expect(mkbw.hasBlockingJournal).toBe(true);

    expect((w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement).checked).toBe(true);
    await (w.vm as unknown as SetupStateWithTakeBackup).$.setupState.onTakeBackup();
    await flushPromises();
    expect(backupSpy).not.toHaveBeenCalled();
  });

  // Mutant F15: `onTakeBackup` guard drops `!step1Checked.value`.
  it('G-3B-10 (mutant F15): direct onTakeBackup with step 1 unticked does not call takeOptInBackup', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    const step1 = w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement;
    expect(step1.checked).toBe(false);

    const backupSpy = vi.spyOn(mkbw, 'takeOptInBackup');
    await (w.vm as unknown as SetupStateWithTakeBackup).$.setupState.onTakeBackup();
    await flushPromises();
    expect(backupSpy).not.toHaveBeenCalled();
  });

  // Mutant F16: `onTakeBackup` guard drops `s.restoreRunning`.
  it('G-3B-11 (mutant F16): direct onTakeBackup during restoreRunning does not call takeOptInBackup and shows no toast', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    await w.get('[data-testid="mkbw-step1"]').setValue(true);
    await nextTick();

    const mock = device.transport as GenericMockTransport;
    const mockEx = mock as unknown as {
      exchange: (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;
    };
    const origExchange = mockEx.exchange.bind(mockEx);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let gated = false;
    vi.spyOn(mockEx, 'exchange').mockImplementation(async (frame, timeoutMs) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origExchange(frame, timeoutMs);
    });

    const restoreP = mkbw.restoreFromBaseline(0);
    try {
      await vi.waitFor(() => expect(mkbw.restoreRunning).toBe(true), { timeout: 10000 });
      await nextTick();

      clearToasts();
      const backupSpy = vi.spyOn(mkbw, 'takeOptInBackup');
      expect((w.get('[data-testid="mkbw-step1"]').element as HTMLInputElement).checked).toBe(true);
      await (w.vm as unknown as SetupStateWithTakeBackup).$.setupState.onTakeBackup();
      await flushPromises();

      expect(backupSpy).not.toHaveBeenCalled();
      expect(useToast().items.value).toHaveLength(0);
    } finally {
      release();
      await restoreP;
    }
  });
});
