// DESIGN v6.49 P9 / D-1 / D-2 / P5 / F-P2-1 / F-P2-2 end-to-end auto-on suite on in-app mocks: cases (a)–(r).
// Covers mutants MP-1 through MP-10, "Thử ghi lại" auto-finisher (l), KS1/MW9-12 zero trace (m), and emptyRecord (n).
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDenylist } = vi.hoisted(() => ({
  mockDenylist: [] as unknown[],
}));

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: mockDenylist };
});

import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { GenericMockTransport, SAVE_GROUP, createGenericMock } from '../src/protocol';
import type { Performance, WriteDenyEntry } from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_BACKUP_PREFIX,
  MKBW_RECORD_PREFIX,
  keyboardKeyFor,
  perfRecordEqual,
  useMkbwStore,
} from '../src/stores/mkbw';
import type { MkbwRecord, MkbwStopRecord } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import type { SyncJob } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

function installDisconnectBus() {
  const listeners = new Set<(ev: Event) => void>();
  const prev = navigator.hid;
  Object.defineProperty(navigator, 'hid', {
    configurable: true,
    value: {
      addEventListener: (type: string, fn: (ev: Event) => void) => { if (type === 'disconnect') listeners.add(fn); },
      removeEventListener: (type: string, fn: (ev: Event) => void) => { if (type === 'disconnect') listeners.delete(fn); },
    },
  });
  return {
    emit(vendorId: number, productId: number) {
      const ev = Object.assign(new Event('disconnect'), { device: { vendorId, productId } });
      for (const fn of [...listeners]) fn(ev);
    },
    restore() {
      if (prev === undefined) Reflect.deleteProperty(navigator, 'hid');
      else Object.defineProperty(navigator, 'hid', { configurable: true, value: prev });
    },
  };
}
let disconnectBus: ReturnType<typeof installDisconnectBus> | null = null;

vi.setConfig({ testTimeout: 30000 });

const pinias = createPiniaTracker();
const mounted: VueWrapper[] = [];

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function storedBackupKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(MKBW_BACKUP_PREFIX)) keys.push(k);
  }
  return keys;
}

function isProfileWriteFrame(req: Uint8Array): boolean {
  if (req.length < 2) return false;
  const [f, c] = req;
  return (f === 0x04 && c === 0x02)
    || (f === 0x06 && c === 0x02)
    || (f === 0x03 && c === 0x02)
    || (f === 0x02 && (c === 0x06 || (c === 0x07 && req[2] !== 0x00) || c === 0x09));
}

function makePerfJob(
  profile: number,
  row: number,
  col: number,
  before: Performance,
  normalPress: number,
  onDrop?: (reason: string) => void,
): SyncJob {
  const next: Performance = { ...before, normalPress, normalRelease: normalPress };
  return {
    key: `perf:${row},${col}`,
    group: SAVE_GROUP.PERFORMANCE,
    profile,
    kind: 'perf',
    label: `Travel ${row},${col}`,
    targets: [{ target: `perf:${row},${col}`, before }],
    onDrop,
    write: async (t) => { await t.setPerformance({ row, col }, next); },
    verify: async (t) => perfRecordEqual(await t.getPerformance({ row, col }), next),
  };
}

function makeOldStop(reason = 'old mismatch'): MkbwStopRecord {
  return {
    at: '2026-11-27T00:00:00.000Z',
    build: '0.0.1-old',
    kind: 'board',
    reason,
    job: { kind: 'perf', targets: [] },
    frames: { t: 1, kind: 'perf', target: 'perf:1,0', written: [], readBack: [], result: 'mismatch' },
  };
}

async function mountBannerAndCard() {
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/settings');
  await router.isReady();
  const banner = mount(ViewModeBanner, { global: { plugins: [router] } });
  const card = mount(GenericWriteCard, { global: { plugins: [router] } });
  mounted.push(banner, card);
  return { banner, card };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

beforeEach(() => {
  localStorage.clear();
  mockDenylist.length = 0;
  setLocale('vi');
  installLocks();
  fakeProfilePollInterval();
  clearToasts();
  pinias.freshPinia();
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  await pinias.disconnectAll();
  disconnectBus?.restore();
  disconnectBus = null;
  removeLocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  mockDenylist.length = 0;
  localStorage.clear();
});

describe('DESIGN v6.49 P9: generic auto-on suite', () => {
  it('(a) first connect stores profile baseline before applyFacts/grant (MP-1, MP-2), then writes, reads back and commits an edit', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const gate = deferred();
    const origLayout = mock.getLayoutStyle.bind(mock);
    let held = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (!held && device.status === 'connected') {
        held = true;
        await gate.promise;
      }
      return origLayout(row);
    });

    let factsDoneDuringBaselineWrite: boolean | null = null;
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_BACKUP_PREFIX) && factsDoneDuringBaselineWrite === null) {
        factsDoneDuringBaselineWrite = mkbw.factsReadDone;
      }
      return origSetItem.call(this, k, v);
    });

    await device.adoptFromFirmware(mock, true);
    // MP-2: no grant while auto-on facts read is still suspended.
    expect(mkbw.backupReading).toBe(true);
    expect(mkbw.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);

    gate.resolve();
    const { baseline, backupKey } = await waitForAutoWrites(mkbw);
    expect(mkbw.backupReading).toBe(false);
    expect(factsDoneDuringBaselineWrite).toBe(false); // MP-1: stored before applyFacts
    expect(backupKey).not.toBeNull();
    expect(localStorage.getItem(backupKey!)).not.toBeNull();
    const rec = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`)!) as MkbwRecord;
    expect(`${MKBW_BACKUP_PREFIX}${rec.baselines[0]}`).toBe(backupKey);
    expect(baseline.global.activeProfile).toBe(0);

    const before = await mock.getPerformance({ row: 1, col: 0 });
    const f0 = mock.frameLog.length;
    sync.enqueue(makePerfJob(0, 1, 0, before, 1.6));
    await sync.flush();

    const sent = mock.frameLog.slice(f0).map((e) => e.req);
    expect(sent.some((r) => r[0] === 0x04 && r[1] === 0x02)).toBe(true); // write
    expect(sent.some((r) => r[0] === 0x04 && r[1] === 0x01)).toBe(true); // read-back
    expect(sent.some((r) => r[0] === 0x02 && r[1] === 0x02)).toBe(true); // commit
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(1.6, 2);
  });

  it('(b) failed backup read stays in view mode with readFailed banner and Đọc lại; retry turns writes on', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { banner } = await mountBannerAndCard();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let failRead = true;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (failRead && device.status === 'connected') throw new Error('no answer');
      return origLayout(row);
    });

    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(mkbw.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(mkbw.factsReadError).toBeTruthy();
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
    const retryBtn = banner.get('[data-testid="view-mode-read-again"]');
    expect(retryBtn.text()).toBe(tr('mkbw.facts.readAgain'));

    failRead = false;
    await retryBtn.trigger('click');
    await waitForAutoWrites(mkbw);
    await flushPromises();
    expect(mkbw.writesActive).toBe(true);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
  });

  it('(c) edit pressed during the connect backup read is refused with mkbw.auto.reading (never queued, MP-3), then succeeds after read', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const before = await mock.getPerformance({ row: 1, col: 0 });
    const gate = deferred();
    const origLayout = mock.getLayoutStyle.bind(mock);
    let held = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (!held && device.status === 'connected') {
        held = true;
        await gate.promise;
      }
      return origLayout(row);
    });

    await device.adoptFromFirmware(mock, true);
    expect(mkbw.backupReading).toBe(true);

    const onDrop = vi.fn();
    const f0 = mock.frameLog.length;
    sync.enqueue(makePerfJob(0, 1, 0, before, 1.7, onDrop));
    expect(sync.pendingCount()).toBe(0); // MP-3: never queued
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop.mock.calls[0][0]).toContain(tr('mkbw.auto.reading'));

    gate.resolve();
    await waitForAutoWrites(mkbw);
    await sync.flush();
    expect(mock.frameLog.slice(f0).filter((e) => isProfileWriteFrame(new Uint8Array(e.req)))).toHaveLength(0);
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(before.normalPress, 2);

    sync.enqueue(makePerfJob(0, 1, 0, before, 1.7));
    await sync.flush();
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(1.7, 2);
  });

  it('(d) profile switch refuses profile-kind edits during read with mkbw.auto.reading and stores new profile baseline before write (MP-8)', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);

    const gate = deferred();
    const origLayout = mock.getLayoutStyle.bind(mock);
    vi.spyOn(mock, 'getLayoutStyle').mockImplementationOnce(async (row) => {
      await gate.promise;
      return origLayout(row);
    });

    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    expect(mkbw.backupReading).toBe(true);
    expect(mkbw.refusalReason('perf')).toBe(tr('mkbw.auto.reading'));

    const beforeP1 = await mock.getPerformance({ row: 1, col: 0 });
    const onDrop = vi.fn();
    const f0 = mock.frameLog.length;
    sync.enqueue(makePerfJob(1, 1, 0, beforeP1, 1.8, onDrop));
    expect(sync.pendingCount()).toBe(0);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop.mock.calls[0][0]).toContain(tr('mkbw.auto.reading'));

    gate.resolve();
    await mkbw.waitForFactsRead();
    await sync.flush();
    expect(mock.frameLog.slice(f0).filter((e) => isProfileWriteFrame(new Uint8Array(e.req)))).toHaveLength(0);

    // MP-8: profile 1 baseline stored in localStorage before any write to profile 1.
    const rec = JSON.parse(localStorage.getItem(`${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`)!) as MkbwRecord;
    expect(rec.baselines[1]).toBeTruthy();
    expect(localStorage.getItem(`${MKBW_BACKUP_PREFIX}${rec.baselines[1]}`)).not.toBeNull();

    sync.enqueue(makePerfJob(1, 1, 0, beforeP1, 1.8));
    await sync.flush();
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(1.8, 2);
  });

  it('(e) noserial keeps baseline in memory only (MP-5), shows memoryOnly hint in banner and card, and re-reads after replug()', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { banner, card } = await mountBannerAndCard();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: '0000000000000000' } });
    const mock1 = device.transport as GenericMockTransport;
    const first = await waitForAutoWrites(mkbw);
    await flushPromises();

    expect(mkbw.activeNoSerial).toBe(true);
    expect(first.backupKey).toBeNull();
    expect(storedBackupKeys()).toHaveLength(0); // MP-5
    expect(banner.get('[data-testid="view-mode-banner"]').text()).toContain(tr('mkbw.noserial.memoryOnly'));
    expect(card.get('[data-testid="mkbw-noserial-memory-only"]').text()).toBe(tr('mkbw.noserial.memoryOnly'));

    const mock2 = mock1.replug({});
    await device.adoptFromFirmware(mock2, true);
    const second = await waitForAutoWrites(mkbw);
    expect(mkbw.writesActive).toBe(true);
    expect(second.backupKey).toBeNull();
    expect(second.baseline).not.toBe(first.baseline);
    expect(storedBackupKeys()).toHaveLength(0);
    expect(mock2.frameLog.some((e) => e.req[0] === 0x04 && e.req[1] === 0x01)).toBe(true);
  });

  it('(f) failed E3 deny, E5 storage blocked, or E7 unreadable record stays in view mode with reason, no backup read, and no grant (MP-7)', async () => {
    // E3 denylist
    const probe = createGenericMock('g60', { latencyMs: 0 });
    const info = await probe.getDeviceInfo();
    const entry: WriteDenyEntry = {
      board: info.boardIdHex,
      since: '0.3.1',
      reason: 'test deny',
    };
    mockDenylist.push(entry);
    {
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      await device.adoptFromFirmware(mock, true);
      const f0 = mock.frameLog.length;
      await mkbw.waitForFactsRead();
      await flushPromises();
      expect(mkbw.writesActive).toBe(false);
      expect(mock.hasGenericGrant).toBe(false);
      expect(mkbw.firstFailedGlobalCheck?.id).toBe('E3');
      expect(mock.frameLog.slice(f0).some((e) => e.req[0] === 0x04 && e.req[1] === 0x01)).toBe(false);
    }

    // E5 storage blocked
    mockDenylist.length = 0;
    await pinias.disconnectAll();
    pinias.freshPinia();
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    {
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      await device.adoptFromFirmware(mock, true);
      const f0 = mock.frameLog.length;
      await mkbw.waitForFactsRead();
      await flushPromises();
      expect(mkbw.writesActive).toBe(false);
      expect(mock.hasGenericGrant).toBe(false);
      expect(mkbw.firstFailedGlobalCheck?.id).toBe('E5');
      expect(mock.frameLog.slice(f0).some((e) => e.req[0] === 0x04 && e.req[1] === 0x01)).toBe(false);
    }
    setSpy.mockRestore();

    // E7 unreadable record
    await pinias.disconnectAll();
    pinias.freshPinia();
    const { key } = keyboardKeyFor(info.boardIdHex, info.serialHex);
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${key}`, '{corrupt');
    {
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      await device.adoptFromFirmware(mock, true);
      const f0 = mock.frameLog.length;
      await mkbw.waitForFactsRead();
      await flushPromises();
      expect(mkbw.writesActive).toBe(false);
      expect(mock.hasGenericGrant).toBe(false);
      expect(mkbw.firstFailedGlobalCheck?.id).toBe('E7');
      expect(mock.frameLog.slice(f0).some((e) => e.req[0] === 0x04 && e.req[1] === 0x01)).toBe(false);
    }
  });

  it('(g) restores modified setting from the stored baseline and from a backup JSON file', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    const { baseline } = await waitForAutoWrites(mkbw);
    const orig = await mock.getPerformance({ row: 1, col: 0 });
    const fileCopy = JSON.parse(JSON.stringify(baseline)) as unknown;

    sync.enqueue(makePerfJob(0, 1, 0, orig, 2.2));
    await sync.flush();
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(2.2, 2);

    const resBase = await mkbw.restoreFromBaseline(0);
    expect(resBase.ok, resBase.message).toBe(true);
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(orig.normalPress, 2);

    sync.enqueue(makePerfJob(0, 1, 0, orig, 2.4));
    await sync.flush();
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(2.4, 2);

    const resFile = await mkbw.restoreFromFile(fileCopy);
    expect(resFile.ok, resFile.message).toBe(true);
    expect((await mock.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(orig.normalPress, 2);
  });

  it('(h) stored r148 record with optIn: null turns writes on without changing optIn/rulesVersion or replacing an existing baseline (MP-4)', async () => {
    // Capture a valid baseline first, then rewrite the record as turned-off r148 (`rulesVersion: 1, optIn: null`).
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    const first = await waitForAutoWrites(m0);
    const kbKey = m0.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const baselineId = first.backupKey!.slice(MKBW_BACKUP_PREFIX.length);
    const seeded: MkbwRecord = {
      v: 1,
      rulesVersion: 1,
      optIn: null,
      stop: null,
      journal: [],
      baselines: { 0: baselineId },
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    };
    localStorage.setItem(storageKey, JSON.stringify(seeded));

    await pinias.disconnectAll();
    pinias.freshPinia();
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    const second = await waitForAutoWrites(mkbw);

    expect(mkbw.writesActive).toBe(true);
    expect(second.backupKey).toBe(first.backupKey); // MP-4: existing baseline preserved

    const before = await mock.getPerformance({ row: 1, col: 0 });
    sync.enqueue(makePerfJob(0, 1, 0, before, 1.5));
    await sync.flush();

    const after = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    expect(after.optIn).toBeNull();
    expect(after.rulesVersion).toBe(1);
    expect(after.baselines[0]).toBe(baselineId);
  });

  it('(i) baseline store failure denies grant and shows backupSaveFailed', async () => {
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_BACKUP_PREFIX)) throw new DOMException('quota', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { banner } = await mountBannerAndCard();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(mkbw.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(mkbw.factsReadError).toContain(tr('mkbw.storage.backupSaveFailed'));
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
    expect(banner.get('[data-testid="view-mode-banner"]').text()).toContain(tr('mkbw.storage.backupSaveFailed'));
  });

  it('(j) D-2 (MP-10): blocking journal at connect cleared by Restore turns writes on without replug and preserves the baseline (MP-4)', async () => {
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    const mock0 = d0.transport as GenericMockTransport;
    const first = await waitForAutoWrites(m0);
    const orig = await mock0.getPerformance({ row: 1, col: 0 });
    const kbKey = m0.activeKbKey!;
    const baselineId = first.backupKey!.slice(MKBW_BACKUP_PREFIX.length);
    const s0 = useSyncStore();
    s0.enqueue(makePerfJob(0, 1, 0, orig, 2.3));
    await s0.flush();

    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const seeded: MkbwRecord = {
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: null,
      journal: [{
        id: 'prev-conn:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: orig }],
        state: 'stray',
      }],
      baselines: { 0: baselineId },
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    };
    localStorage.setItem(storageKey, JSON.stringify(seeded));

    const mock1 = mock0.replug({});
    await pinias.disconnectAll();
    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.adoptFromFirmware(mock1, true);
    await mkbw.waitForFactsRead();

    expect(mkbw.journalPaused).toBe(true);
    expect(mkbw.writesActive).toBe(false);

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    const after = await waitForAutoWrites(mkbw);
    expect(mkbw.writesActive).toBe(true);
    expect(mock1.hasGenericGrant).toBe(true);
    expect((await mock1.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(orig.normalPress, 2);
    expect(after.backupKey).toBe(first.backupKey); // MP-4: original baseline not replaced
  });

  it('(j2) D-2 (kills MP-10): when profileFactsReady is already true and writes are off on the same profile, Restore clearing a blocking journal still triggers auto-on', async () => {
    const d0 = useDeviceStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    const mock0 = d0.transport as GenericMockTransport;
    const first = await waitForAutoWrites(m0);
    const orig = await mock0.getPerformance({ row: 1, col: 0 });
    const kbKey = m0.activeKbKey!;
    const baselineId = first.backupKey!.slice(MKBW_BACKUP_PREFIX.length);
    const s0 = useSyncStore();
    s0.enqueue(makePerfJob(0, 1, 0, orig, 2.3));
    await s0.flush();

    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const seededWithJournal: MkbwRecord = {
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: null,
      journal: [{
        id: 'other-tab:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: orig }],
        state: 'stray',
      }],
      baselines: { 0: baselineId },
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    };

    const mock1 = mock0.replug({});
    await pinias.disconnectAll();
    pinias.freshPinia();
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    // Simulate a cross-tab blocking journal arriving right before runFactsRead resolves:
    // runFactsRead still calls applyFacts() (profileFactsReady = true), then tryAutoResume's
    // syncUnionFromStorage sees the blocking entry and returns with writesEnabled = false.
    let getProfCalls = 0;
    const origGetProfile = mock1.getActiveProfile.bind(mock1);
    vi.spyOn(mock1, 'getActiveProfile').mockImplementation(async () => {
      const prof = await origGetProfile();
      if (device.status === 'connected' && ++getProfCalls === 2) {
        localStorage.setItem(storageKey, JSON.stringify(seededWithJournal));
      }
      return prof;
    });

    await device.adoptFromFirmware(mock1, true);
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(device.activeProfile).toBe(0);
    expect(mkbw.factsReadDone).toBe(true);
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(mkbw.writesEnabled).toBe(false);
    expect(mkbw.writesActive).toBe(false);

    const res = await mkbw.restoreFromBaseline(0);
    expect(res.ok, res.message).toBe(true);
    await mkbw.waitForFactsRead();
    await flushPromises();

    expect(device.activeProfile).toBe(0);
    expect(mkbw.profileFactsReady).toBe(true);
    expect(mkbw.hasBlockingJournal).toBe(false);
    expect(mkbw.writesEnabled).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(mock1.hasGenericGrant).toBe(true);
    expect((await mock1.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(orig.normalPress, 2);
  });

  it('(k)/(k2a) D-1 (MP-9): E5 passes with dirty pageMap renders blocked (not reading) with stopSaveFailed; Đọc lại flushes and enables writes without replug', async () => {
    const serial = '0000000000000000';
    const probe = createGenericMock('g60', { latencyMs: 0, quirks: { serial } });
    const info = await probe.getDeviceInfo();
    const { key } = keyboardKeyFor(info.boardIdHex, info.serialHex);
    const storageKey = `${MKBW_RECORD_PREFIX}${key}`;
    const seeded: MkbwRecord = {
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: { 'stale-conn': 2 },
    };
    localStorage.setItem(storageKey, JSON.stringify(seeded));

    let blockRecordWrite = true;
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === storageKey && blockRecordWrite) {
        throw new DOMException('quota on record', 'QuotaExceededError');
      }
      return origSetItem.call(this, k, v);
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { banner, card } = await mountBannerAndCard();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial } });
    const mock = device.transport as GenericMockTransport;
    await mkbw.waitForFactsRead();
    await flushPromises();

    // (k) E5 still passes, pageMap is dirty -> blocked (never reading), stopSaveFailed shown, no grant.
    expect(mkbw.allGlobalChecksPass).toBe(true);
    expect(mkbw.backupReading).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(mkbw.refusalReason()).toBe(tr('mkbw.storage.stopSaveFailed'));
    const bannerEl = banner.get('[data-testid="view-mode-banner"]');
    expect(bannerEl.attributes('data-banner-state')).toBe('blocked');
    expect(bannerEl.text()).toContain(tr('mkbw.storage.stopSaveFailed'));
    expect(bannerEl.text()).not.toContain(tr('mkbw.auto.reading'));
    expect(card.get('[data-testid="mkbw-status"]').text()).toContain(tr('mkbw.storage.stopSaveFailed'));

    // Still blocked while storage refuses record saves.
    expect(await mkbw.retryFactsRead()).toBe(false);
    expect(mkbw.writesActive).toBe(false);

    // (k2a) Unblock record write and press Đọc lại -> flushes dirty fold and turns writes on without replug.
    blockRecordWrite = false;
    await banner.get('[data-testid="view-mode-read-again"]').trigger('click');
    await waitForAutoWrites(mkbw);
    await flushPromises();
    expect(mkbw.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
    const saved = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
    expect(saved.noserialOpen).toEqual({});
    expect(saved.noserialUnchecked).toEqual({ 'stale-conn': 2 });
  });

  it('(l) Thử ghi lại auto-finisher: replug without pressing keeps stop & no grant; press + WebHID disconnect + replug clears stop once and enables writes via P1', async () => {
    disconnectBus = installDisconnectBus();
    const mock1 = createGenericMock('g60', { latencyMs: 0 });
    const info = await mock1.getDeviceInfo();
    const { key } = keyboardKeyFor(info.boardIdHex, info.serialHex);
    const storageKey = `${MKBW_RECORD_PREFIX}${key}`;
    const seeded: MkbwRecord = {
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: makeOldStop(),
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    };
    const rawSeeded = JSON.stringify(seeded);
    localStorage.setItem(storageKey, rawSeeded);

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.adoptFromFirmware(mock1, true);
    await mkbw.waitForFactsRead();
    expect(mkbw.boardStop?.reason).toBe(tr('mkbw.stop.boardToast', { name: device.displayName, what: tr('mkbw.kind.perf') }));
    expect(mkbw.writesActive).toBe(false);

    // Replug WITHOUT pressing "Thử ghi lại": stop unchanged in map and record, no grant.
    disconnectBus.emit(mock1.identity.vendorId, mock1.identity.productId);
    const mock2 = mock1.replug({});
    await device.adoptFromFirmware(mock2, true);
    await mkbw.waitForFactsRead();
    expect(mkbw.boardStop?.reason).toBe(tr('mkbw.stop.boardToast', { name: device.displayName, what: tr('mkbw.kind.perf') }));
    expect(localStorage.getItem(storageKey)).toBe(rawSeeded);
    expect(mock2.hasGenericGrant).toBe(false);
    expect(mkbw.writesActive).toBe(false);

    // Press "Thử ghi lại", unplug (WebHID disconnect), and replug -> stop clears automatically and P1 turns writes on.
    expect(mkbw.requestRetryAfterUpdate()).toBe(true);
    disconnectBus.emit(mock2.identity.vendorId, mock2.identity.productId);
    const mock3 = mock2.replug({});
    await device.adoptFromFirmware(mock3, true);
    await waitForAutoWrites(mkbw);
    await nextTick();
    expect(mkbw.boardStop).toBeNull();
    expect((JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord).stop).toBeNull();
    expect(mock3.hasGenericGrant).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(mkbw.getBaseline(0)).not.toBeNull();
  });

  it('(m) KS1 / MW9-12 zero trace: E3-denied board with older board stop keeps record byte-identical with no grant and 0 write frames across retry + replug', async () => {
    disconnectBus = installDisconnectBus();
    const mock1 = createGenericMock('g60', { latencyMs: 0 });
    const info = await mock1.getDeviceInfo();
    const { key } = keyboardKeyFor(info.boardIdHex, info.serialHex);
    const storageKey = `${MKBW_RECORD_PREFIX}${key}`;
    const rawSeeded = JSON.stringify({
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: makeOldStop('denied board stop'),
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    } satisfies MkbwRecord);
    localStorage.setItem(storageKey, rawSeeded);

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    mockDenylist.push({ board: info.boardIdHex, since: '0.3.1', reason: 'killed' } satisfies WriteDenyEntry);
    await device.adoptFromFirmware(mock1, true);
    await mkbw.waitForFactsRead();
    expect(mkbw.canRetryAfterUpdate).toBe(false);
    expect(mkbw.requestRetryAfterUpdate()).toBe(false);

    // Even if retry was armed before the denylist matched, replugging under E3 deny leaves zero trace.
    mockDenylist.length = 0;
    mkbw.refresh();
    expect(mkbw.requestRetryAfterUpdate()).toBe(true);
    mockDenylist.push({ board: info.boardIdHex, since: '0.3.1', reason: 'killed' } satisfies WriteDenyEntry);
    disconnectBus.emit(mock1.identity.vendorId, mock1.identity.productId);
    const mock2 = mock1.replug({});
    await device.adoptFromFirmware(mock2, true);
    await mkbw.waitForFactsRead();

    expect(mkbw.boardStop?.reason).toBe(tr('mkbw.stop.boardToast', { name: device.displayName, what: tr('mkbw.kind.perf') }));
    expect(localStorage.getItem(storageKey)).toBe(rawSeeded);
    expect(mock2.hasGenericGrant).toBe(false);
    expect(mkbw.writesActive).toBe(false);
    expect(mock2.frameLog.filter((e) => isProfileWriteFrame(new Uint8Array(e.req)))).toHaveLength(0);
    expect(mkbw.writeLog).toHaveLength(0);
  });

  it('(n) emptyRecord: first-ever connect writes a record with rulesVersion 0 and optIn null', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    const raw = localStorage.getItem(`${MKBW_RECORD_PREFIX}${mkbw.activeKbKey!}`);
    expect(raw).not.toBeNull();
    const rec = JSON.parse(raw!) as MkbwRecord;
    expect(rec.v).toBe(1);
    expect(rec.rulesVersion).toBe(0);
    expect(rec.optIn).toBeNull();
  });

  it('(o) F-P2-1: failed backup read renders the facts-read-failed sentence exactly once in readFailed banner body (vi and en)', async () => {
    for (const locale of ['vi', 'en'] as const) {
      await pinias.disconnectAll();
      while (mounted.length) mounted.pop()!.unmount();
      pinias.freshPinia();
      localStorage.clear();
      setLocale(locale);

      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const { banner } = await mountBannerAndCard();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      const origLayout = mock.getLayoutStyle.bind(mock);
      let layoutCalls = 0;
      vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
        layoutCalls++;
        // Calls 1–6 belong to initGeneric(); call 7 fails the automatic backup read.
        if (layoutCalls === 7) throw new Error('read boom');
        return origLayout(row);
      });

      await device.adoptFromFirmware(mock, true);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();

      const err = mkbw.factsReadError!;
      expect(err, locale).toBeTruthy();
      const strip = banner.get('[data-testid="view-mode-banner"]');
      expect(strip.attributes('data-banner-state'), locale).toBe('readFailed');
      const body = strip.get('.vmb__text').text();
      expect(body.replace(/\s+/g, ' ').trim(), locale).toBe(`${tr('mkbw.banner.viewTitle')} — ${err}`);
      expect(body, locale).not.toContain(locale === 'vi' ? 'Chưa chỉnh được:' : 'Cannot be edited yet:');
      expect(body.split(err).length - 1, locale).toBe(1);
    }
  });

  it('(p) F-P2-2: when backup read succeeds but grantGenericWrites throws once with no dirty map, banner is blocked and both banner and card show mkbw.auto.notOn with retry button', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { banner, card } = await mountBannerAndCard();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    vi.spyOn(mock, 'grantGenericWrites').mockImplementationOnce(() => {
      throw new Error('grant refused once');
    });

    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();
    await nextTick();

    expect(mkbw.allGlobalChecksPass).toBe(true);
    expect(mkbw.backupReading).toBe(false);
    expect(mkbw.factsReadError).toBeNull();
    expect(mkbw.writesActive).toBe(false);
    expect(mock.hasGenericGrant).toBe(false);
    expect(mkbw.refusalReason()).toBe(tr('mkbw.refusal.blocked'));

    for (const locale of ['vi', 'en'] as const) {
      setLocale(locale);
      await nextTick();
      const expected = tr('mkbw.auto.notOn');
      const strip = banner.get('[data-testid="view-mode-banner"]');
      expect(strip.attributes('data-banner-state'), locale).toBe('blocked');
      expect(strip.get('.vmb__text').text(), locale).toContain(expected);
      expect(banner.find('[data-testid="view-mode-read-again"]').exists(), locale).toBe(true);
      const status = card.get('[data-testid="mkbw-status"]');
      expect(status.text(), locale).toContain(expected);
      expect(card.find('[data-testid="mkbw-status-retry"]').exists(), locale).toBe(true);
    }
  });

  it('(q) profile change while auto-on backup read is held right after its final profile read discards the stale read, stores no profile-0 baseline, applies no facts, grants only after profile 1 finishes', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });

    const storedProfiles: number[] = [];
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_BACKUP_PREFIX)) {
        const parsed = JSON.parse(v) as { global: { activeProfile: number } };
        storedProfiles.push(parsed.global.activeProfile);
      }
      return origSetItem.call(this, k, v);
    });

    const read0AtEnd = deferred();
    const releaseRead0 = deferred();
    const read1Started = deferred();
    const releaseRead1 = deferred();
    let read1Ended = false;
    let getProfCalls = 0;
    const origGetProfile = mock.getActiveProfile.bind(mock);
    vi.spyOn(mock, 'getActiveProfile').mockImplementation(async () => {
      const prof = await origGetProfile();
      if (device.status !== 'connected') return prof;
      getProfCalls++;
      if (getProfCalls === 2) {
        read0AtEnd.resolve();
        await releaseRead0.promise;
      } else if (getProfCalls === 3) {
        read1Started.resolve();
        await releaseRead1.promise;
      } else if (getProfCalls === 4) {
        read1Ended = true;
      }
      return prof;
    });

    let grantBeforeRead1End = false;
    const origGrant = mock.grantGenericWrites.bind(mock);
    const grantSpy = vi.spyOn(mock, 'grantGenericWrites').mockImplementation((...args) => {
      if (!read1Ended) grantBeforeRead1End = true;
      return origGrant(...args);
    });

    await device.adoptFromFirmware(mock, true);
    await read0AtEnd.promise;
    expect(mkbw.backupReading).toBe(true);
    expect(storedProfiles).toEqual([]);
    expect(grantSpy).not.toHaveBeenCalled();

    // Profile moves after read 0's closing getActiveProfile() already answered 0.
    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    releaseRead0.resolve();

    // Once profile 1's own read begins, read 0 has completed and must have had zero side effects.
    await read1Started.promise;
    expect(storedProfiles).toEqual([]);
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(mkbw.hasBaseline(1)).toBe(false);
    expect(mkbw.factsReadDone).toBe(false);
    expect(mkbw.profileFactsReady).toBe(false);
    expect(grantSpy).not.toHaveBeenCalled();
    expect(mock.hasGenericGrant).toBe(false);
    expect(mkbw.writesActive).toBe(false);

    releaseRead1.resolve();
    const { baseline } = await waitForAutoWrites(mkbw);
    expect(getProfCalls).toBe(4);
    expect(read1Ended).toBe(true);
    expect(grantBeforeRead1End).toBe(false);
    expect(storedProfiles).toEqual([1]);
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(mkbw.hasBaseline(1)).toBe(true);
    expect(baseline.global.activeProfile).toBe(1);
    expect(mkbw.getBaseline(1)?.global.activeProfile).toBe(1);
    expect(mkbw.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
  });

  it('(r) replug while auto-on backup read is held discards the old read with no baseline or grant, and connection 2 stores exactly one profile-0 baseline and turns writes on', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const mock1 = createGenericMock('g60', { latencyMs: 0 });

    const storedByConn: Array<{ conn: number; key: string; profile: number }> = [];
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_BACKUP_PREFIX)) {
        const parsed = JSON.parse(v) as { global: { activeProfile: number } };
        storedByConn.push({ conn: device.connection, key: k, profile: parsed.global.activeProfile });
      }
      return origSetItem.call(this, k, v);
    });

    const conn1AtEnd = deferred();
    const releaseConn1 = deferred();
    let conn1ProfCalls = 0;
    const origGetProfile1 = mock1.getActiveProfile.bind(mock1);
    vi.spyOn(mock1, 'getActiveProfile').mockImplementation(async () => {
      const prof = await origGetProfile1();
      if (device.status !== 'connected') return prof;
      conn1ProfCalls++;
      if (conn1ProfCalls === 2) {
        conn1AtEnd.resolve();
        await releaseConn1.promise;
      }
      return prof;
    });
    const grant1Spy = vi.spyOn(mock1, 'grantGenericWrites');

    await device.adoptFromFirmware(mock1, true);
    const conn1 = device.connection;
    await conn1AtEnd.promise;
    expect(storedByConn).toEqual([]);
    expect(grant1Spy).not.toHaveBeenCalled();

    const mock2 = mock1.replug({});
    const conn2Started = deferred();
    const releaseConn2 = deferred();
    let conn2ProfCalls = 0;
    const origGetProfile2 = mock2.getActiveProfile.bind(mock2);
    vi.spyOn(mock2, 'getActiveProfile').mockImplementation(async () => {
      const prof = await origGetProfile2();
      if (device.status !== 'connected') return prof;
      conn2ProfCalls++;
      if (conn2ProfCalls === 1) {
        conn2Started.resolve();
        await releaseConn2.promise;
      }
      return prof;
    });
    const grant2Spy = vi.spyOn(mock2, 'grantGenericWrites');

    await device.adoptFromFirmware(mock2, true);
    const conn2 = device.connection;
    expect(conn2).not.toBe(conn1);

    releaseConn1.resolve();
    await conn2Started.promise;
    expect(storedByConn).toEqual([]);
    expect(storedBackupKeys()).toEqual([]);
    expect(mkbw.hasBaseline(0)).toBe(false);
    expect(mkbw.factsReadDone).toBe(false);
    expect(grant1Spy).not.toHaveBeenCalled();
    expect(mock1.hasGenericGrant).toBe(false);
    expect(grant2Spy).not.toHaveBeenCalled();
    expect(mock2.hasGenericGrant).toBe(false);
    expect(mkbw.writesActive).toBe(false);

    releaseConn2.resolve();
    const { baseline } = await waitForAutoWrites(mkbw);
    expect(grant1Spy).not.toHaveBeenCalled();
    expect(mock1.hasGenericGrant).toBe(false);
    expect(grant2Spy).toHaveBeenCalled();
    expect(mock2.hasGenericGrant).toBe(true);
    expect(mkbw.writesActive).toBe(true);
    expect(storedByConn).toHaveLength(1);
    expect(storedByConn[0]).toMatchObject({ conn: conn2, profile: 0 });
    expect(storedBackupKeys()).toEqual([storedByConn[0].key]);
    expect(baseline.global.activeProfile).toBe(0);
    expect(mkbw.hasBaseline(0)).toBe(true);
  });
});
