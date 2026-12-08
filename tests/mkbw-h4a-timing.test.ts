// F-H4A-1 timing (G-H4F-1): pins SETTLE_WAITS_MS = [20, 40, 80] and step-wise fake-clock timing
// for AE64 Max LED settle, generic g60 LED settle, and post-restore LED page settle (direct + store).
// Kills mutants W0 ([0,0,0]), W1 (immediate waitMs), W2 ([20,20,20]), W3 ([10,20,40]).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { GenericMockTransport, LED_RECORDS_PER_PACKET, MockTransport, SAVE_GROUP } from '../src/protocol';
import type { GenericMockName, GenericMockOptions, LedRecord } from '../src/protocol';
import { setMockQuirks } from '../src/protocol/mock';
import { SETTLE_WAITS_MS } from '../src/lib/settleVerify';
import { settleAfterRestoreLedPages } from '../src/lib/mkbwRestore';
import type { RestoreProfileData } from '../src/lib/mkbwRestore';
import { setLocale } from '../src/i18n/locale';
import { useToast } from '../src/components/ui/toast';
import { useDeviceStore } from '../src/stores/device';
import { useLightingStore } from '../src/stores/lighting';
import { ledPageEqual, useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

vi.setConfig({ testTimeout: 30_000 });

let restorePoll: (() => void) | null = null;

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

async function connectMax(staleReads?: number) {
  setActivePinia(createPinia());
  const device = useDeviceStore();
  const sync = useSyncStore();
  const lighting = useLightingStore();
  await device.connectDemo('max');
  const mock = device.transport as MockTransport;
  (mock as unknown as { latencyMs: number }).latencyMs = 0;
  if (staleReads !== undefined) setMockQuirks(mock, { staleReads });
  clearToasts();
  return { device, sync, lighting, mock };
}

async function connectGenericAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
  setActivePinia(createPinia());
  const device = useDeviceStore();
  const sync = useSyncStore();
  const mkbw = useMkbwStore();
  const lighting = useLightingStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason ?? 'enableWrites failed').toBe(true);
  clearToasts();
  return { device, sync, mkbw, lighting, mock };
}

function encodeLedReadReply(area: number, page: number, recs: readonly LedRecord[]): number[] {
  const out = new Array<number>(64).fill(0);
  out[0] = 0x05;
  out[1] = 0x03;
  out[2] = area;
  out[3] = page;
  for (let i = 0; i < Math.min(recs.length, LED_RECORDS_PER_PACKET); i++) {
    const r = recs[i];
    out[4 + i * 4] = r.b & 0xff;
    out[5 + i * 4] = r.g & 0xff;
    out[6 + i * 4] = r.r & 0xff;
    out[7 + i * 4] = r.custom ? 0xff : 0x00;
  }
  return out;
}

function makeEmptyProfileData(ledPages: Map<string, readonly LedRecord[]>): RestoreProfileData {
  return {
    profile: 0,
    select: null,
    profileNames: new Map(),
    lightBase: new Map(),
    palette: new Map(),
    ledPages,
    keymap: new Map(),
    perf: new Map(),
    advanced: new Map(),
    rgbSleep: null,
  };
}

function useFakeTimersWithZeroMsMicrotask(now: number): void {
  vi.useFakeTimers({ now });
  const fakeSetTimeout = globalThis.setTimeout;
  const fakeClearTimeout = globalThis.clearTimeout;
  const cancelled = new Set<number>();
  let nextMicroId = -1;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if ((ms ?? 0) === 0 && typeof fn === 'function') {
      const id = nextMicroId--;
      queueMicrotask(() => {
        if (!cancelled.has(id)) fn(...args);
      });
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return fakeSetTimeout(fn as TimerHandler, ms, ...args);
  }) as typeof setTimeout);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((id?: ReturnType<typeof setTimeout>) => {
    if (typeof id === 'number' && id < 0) {
      cancelled.add(id);
      return;
    }
    fakeClearTimeout(id);
  }) as typeof clearTimeout);
}

/**
 * Advances fake timers 1 ms at a time across `[20, 40, 80]` ms, verifying that `readTimes.length`
 * never increases before each boundary (+19, +59, +139) and increases right at (+20, +60, +140).
 */
async function assertStepwiseSettleWaits(
  readTimes: readonly number[],
  t0: number,
  initialCount: number,
  waits: readonly number[] = [20, 40, 80],
): Promise<void> {
  expect(readTimes).toHaveLength(initialCount);
  let cumulative = 0;
  for (let i = 0; i < waits.length; i++) {
    const wait = waits[i];
    const countBefore = initialCount + i;
    const countAfter = initialCount + i + 1;
    for (let ms = 1; ms < wait; ms++) {
      await vi.advanceTimersByTimeAsync(1);
      expect(readTimes, `read count before +${cumulative + wait} ms (at +${cumulative + ms} ms)`).toHaveLength(countBefore);
    }
    cumulative += wait;
    await vi.advanceTimersByTimeAsync(1);
    expect(readTimes, `read count at +${cumulative} ms`).toHaveLength(countAfter);
    expect(readTimes[countAfter - 1] - t0).toBeGreaterThanOrEqual(cumulative);
  }
}

beforeEach(() => {
  installLocks();
  localStorage.clear();
  setLocale('vi');
  restorePoll = pauseProfilePoll();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  try {
    const device = useDeviceStore();
    if (device.transport) await device.disconnect({ flush: false });
  } catch {
    // store not initialized
  }
  clearToasts();
  restorePoll?.();
  restorePoll = null;
  removeLocks();
  localStorage.clear();
});

describe('F-H4A-1 timing: SETTLE_WAITS_MS and fake-clock step-wise settle verification', () => {
  it('1. SETTLE_WAITS_MS deep-equals [20, 40, 80] and is frozen', () => {
    expect(SETTLE_WAITS_MS).toEqual([20, 40, 80]);
    expect(Object.isFrozen(SETTLE_WAITS_MS)).toBe(true);
  });

  it('2a. AE64 Max LED edit with staleReads=3: re-reads occur at >= t0+20, t0+60, t0+140 and never earlier, ending saved', async () => {
    const ae = await connectMax(3);
    await ae.lighting.load();
    const k0 = ae.device.keys[0];

    useFakeTimersWithZeroMsMicrotask(1_000_000);
    const readTimes: number[] = [];
    const origReadLed = ae.mock.readLedMatrix.bind(ae.mock);
    vi.spyOn(ae.mock, 'readLedMatrix').mockImplementation(async (area, pages) => {
      readTimes.push(Date.now());
      return origReadLed(area, pages);
    });

    ae.lighting.applyKeyColors([k0.id], { r: 220, g: 40, b: 60 }, 'AE64 timing stale=3');
    const flushPromise = ae.sync.flush();

    // Flush microtasks so 0-ms mock transport frames (write, commit, 1st verify read) complete at t0.
    await vi.advanceTimersByTimeAsync(0);
    expect(readTimes).toHaveLength(1);
    const t0 = readTimes[0];

    await assertStepwiseSettleWaits(readTimes, t0, 1);

    await vi.advanceTimersByTimeAsync(0);
    await flushPromise;

    expect(ae.sync.state).toBe('saved');
    expect(ae.sync.lastError).toBeNull();
    expect(ae.sync.pendingCount()).toBe(0);
  });

  it('2b. Generic g60 LED edit with staleReads=3: re-reads occur at >= t0+20, t0+60, t0+140 and never earlier, ending saved', async () => {
    const gen = await connectGenericAndEnable('g60', { quirks: { staleReads: 3 } });
    await gen.lighting.load();
    const k0 = gen.device.keys[0];

    useFakeTimersWithZeroMsMicrotask(2_000_000);
    const readTimes: number[] = [];
    const origReadLed = gen.mock.readLedMatrix.bind(gen.mock);
    vi.spyOn(gen.mock, 'readLedMatrix').mockImplementation(async (area, pages) => {
      readTimes.push(Date.now());
      return origReadLed(area, pages);
    });

    gen.lighting.applyKeyColors([k0.id], { r: 10, g: 200, b: 90 }, 'Generic timing stale=3');
    const flushPromise = gen.sync.flush();

    await vi.advanceTimersByTimeAsync(0);
    expect(readTimes).toHaveLength(1);
    const t0 = readTimes[0];

    await assertStepwiseSettleWaits(readTimes, t0, 1);

    await vi.advanceTimersByTimeAsync(0);
    await flushPromise;

    expect(gen.sync.state).toBe('saved');
    expect(gen.mkbw.boardStop).toBeNull();
    expect(gen.mkbw.sessionStop).toBeNull();
    expect(gen.mkbw.journal).toHaveLength(0);
  });

  it('3a. Direct settleAfterRestoreLedPages: 3 re-reads occur at >= +20, +60, +140 ms and never earlier', async () => {
    vi.useFakeTimers({ now: 3_000_000 });
    const t0 = Date.now();

    const srcPage: LedRecord[] = [{ r: 10, g: 20, b: 30, custom: true }];
    const stalePage: LedRecord[] = [{ r: 200, g: 0, b: 0, custom: true }];
    const source = makeEmptyProfileData(new Map([['0,0', srcPage]]));
    const after = makeEmptyProfileData(new Map([['0,0', stalePage]]));

    const readTimes: number[] = [];
    const readPage = vi.fn(async (): Promise<LedRecord[]> => {
      readTimes.push(Date.now());
      // First 2 re-reads return stalePage; 3rd re-read returns srcPage.
      return readTimes.length < 3 ? stalePage : srcPage;
    });

    const settlePromise = settleAfterRestoreLedPages(source, after, readPage);
    await vi.advanceTimersByTimeAsync(0);
    expect(readTimes).toHaveLength(0);

    await assertStepwiseSettleWaits(readTimes, t0, 0);

    const updated = await settlePromise;
    expect(readPage).toHaveBeenCalledTimes(3);
    expect(ledPageEqual(updated.ledPages.get('0,0')!, srcPage)).toBe(true);
  });

  it('3b. Real store restoreFromBaseline(0) with after-read-only stale=3 on targetPage: settle re-reads at >= t0+20, t0+60, t0+140 ms', async () => {
    const { device, sync, mkbw, lighting, mock } = await connectGenericAndEnable('g60');
    await lighting.load();
    const k0 = device.keys[0];
    const targetPage = Math.floor((k0.row * 15 + k0.col) / LED_RECORDS_PER_PACKET);

    lighting.applyKeyColors([k0.id], { r: 200, g: 50, b: 10 }, 'Edit LED for restore timing');
    await sync.flush();
    const editedFull = await mock.readLedMatrix(0);
    const editedSlice = editedFull.slice(targetPage * LED_RECORDS_PER_PACKET, (targetPage + 1) * LED_RECORDS_PER_PACKET);
    const staleReply = encodeLedReadReply(0, targetPage, editedSlice);

    useFakeTimersWithZeroMsMicrotask(4_000_000);

    let afterLightingCommit = false;
    let remainingStale = 3;
    const targetReadTimes: number[] = [];

    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x02 && req[2] === SAVE_GROUP.LIGHTING) {
        afterLightingCommit = true;
        return undefined;
      }
      if (afterLightingCommit && req[0] === 0x05 && req[1] === 0x03 && req[2] === 0 && req[3] === targetPage) {
        targetReadTimes.push(Date.now());
        if (remainingStale > 0) {
          remainingStale--;
          return staleReply;
        }
      }
      return undefined;
    });

    const restorePromise = mkbw.restoreFromBaseline(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(targetReadTimes).toHaveLength(1);
    const t0 = targetReadTimes[0];

    await assertStepwiseSettleWaits(targetReadTimes, t0, 1);

    await vi.advanceTimersByTimeAsync(0);
    const res = await restorePromise;
    expect(res.ok, res.message).toBe(true);
    expect(remainingStale).toBe(0);
  });
});
