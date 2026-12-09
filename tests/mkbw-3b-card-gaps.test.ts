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
import * as keyboardExportMod from '../src/data/keyboardExport';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { GenericMockTransport } from '../src/protocol';
import * as mockGenericMod from '../src/protocol/mockGeneric';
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
import { waitForAutoWrites } from './helpers/mkbwAuto';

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

beforeEach(() => {
  installLocks();
  restorePoll = pauseProfilePoll();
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
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('GenericWriteCard gaps (G-3B-3)', () => {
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
});

describe('R5: absent baseline (noBackupYet) vs damaged baseline (noBackup)', () => {
  it('distinguishes absent baselines from damaged JSON/schema baselines in card UI, restoreStartRefusal, and restoreFromBaseline with 0 write frames', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    // Fail the initial auto-backup read once so the exclusive transport slot is free while baselines[0] is still absent.
    vi.spyOn(mock, 'getLayoutStyle').mockRejectedValueOnce(new Error('pause'));
    const mkbw = useMkbwStore();
    await mkbw.waitForFactsRead();
    const kbKey = mkbw.activeKbKey!;
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    const absentText = t('mkbw.restore.noBackupYet', { n: 1 });
    const damagedText = t('mkbw.restore.noBackup', { n: 1 });

    // 1. Absent baseline (fresh g60, initial auto-backup did not store baselines[0] id)
    expect((w.get('[data-testid="mkbw-restore-baseline"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(w.get('[data-testid="mkbw-restore-baseline-reason"]').text()).toBe(absentText);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBe(absentText);
    const start1 = mock.frameLog.length;
    const res1 = await mkbw.restoreFromBaseline(0);
    expect(res1).toEqual({ ok: false, message: absentText });
    expect(writeFramesSince(mock, start1)).toHaveLength(0);

    // Retry the facts read to store a real baseline id for profile 0
    expect(await mkbw.retryFactsRead()).toBe(true);
    const baseline = mkbw.getBaseline(0)!;
    expect(baseline).not.toBeNull();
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
    const wrongProfile = structuredClone(baseline);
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

    // 4. Absent baseline on a noserial connection (fail initial auto-backup once so connNoserialBaselines stays empty)
    await device.disconnect({ flush: false });
    const noserialMock = mockGenericMod.createGenericMock('g60', {
      latencyMs: 0,
      quirks: { serial: '000000000000000000000000' },
    });
    const origNoserialLayout = noserialMock.getLayoutStyle.bind(noserialMock);
    let noserialLayoutCalls = 0;
    vi.spyOn(noserialMock, 'getLayoutStyle').mockImplementation(async (row) => {
      noserialLayoutCalls++;
      if (noserialLayoutCalls === 7) throw new Error('pause');
      return origNoserialLayout(row);
    });
    vi.spyOn(mockGenericMod, 'createGenericMock').mockReturnValueOnce(noserialMock);
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: '000000000000000000000000' } });
    await mkbw.waitForFactsRead();
    await flushPromises();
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
    await waitForAutoWrites(mkbw);
    const exp = await mkbw.rebackupProfile();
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
          await mkbw.waitForFactsRead();
          const exp = await mkbw.rebackupProfile();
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
