import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { MockTransport, PHYSICAL_KEYS } from '../src/protocol';
import { checkPerformanceWrite } from '../src/protocol/safety';
import { findSwitch } from '../src/protocol/switches';
import { useDeviceStore } from '../src/stores/device';
import { useSyncStore } from '../src/stores/sync';
import { useHistoryStore } from '../src/stores/history';
import { usePerformanceStore } from '../src/stores/performance';

const W = PHYSICAL_KEYS.find((k) => k.name === 'W')!;
const A = PHYSICAL_KEYS.find((k) => k.name === 'A')!;
const UR = { axisV2Id: 12432, axisRangeMax: 3310, axisCoefficient: 20500 };
const APOLLO = { axisV2Id: 4208, axisRangeMax: 3130, axisCoefficient: 24500 };

async function setup() {
  const device = useDeviceStore();
  await device.connectDemo();
  const mock = device.transport as MockTransport;
  const perf = usePerformanceStore();
  await perf.load();
  return { mock, perf };
}

describe('switch selector store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('applies a switch, clamps long travel and undoes it; nothing is written before apply', async () => {
    const { mock, perf } = await setup();
    expect(perf.catalog).not.toBeNull();
    expect(perf.switchOf(W.id)?.name).toBe('UR冰磁轴');
    const apollo = findSwitch(perf.catalog, 4208)!;

    // Give W values above 3.13 mm; A stays below.
    perf.apply([W.id], () => ({ normalPress: 3.3, mode: 0 }), 'long');
    await useSyncStore().flush();
    const wBefore = await mock.getPerformance(W);
    const aBefore = await mock.getPerformance(A);
    const setPerf = vi.spyOn(mock, 'setPerformance');
    const commit = vi.spyOn(mock, 'commit');

    const plan = perf.planSwitch({ kind: 'catalog', entry: apollo }, [W.id, A.id]);
    expect(plan.keys).toEqual([W.id, A.id]);
    expect(plan.limitMm).toBe(3.13);
    expect(plan.clamped.map((c) => `${c.id}:${c.field}:${c.from}->${c.to}`)).toEqual([
      `${W.id}:normalPress:3.3->3.13`, `${W.id}:normalRelease:3.3->3.13`,
    ]);
    expect(setPerf).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();

    perf.applySwitch({ kind: 'catalog', entry: apollo }, [W.id, A.id]);
    expect(setPerf).not.toHaveBeenCalled(); // debounced: nothing is sent until the queue runs
    await useSyncStore().flush();
    expect(setPerf).toHaveBeenCalledTimes(2);

    const w = await mock.getPerformance(W);
    const a = await mock.getPerformance(A);
    expect(w).toMatchObject({ ...APOLLO, normalPress: 3.13, normalRelease: 3.13 });
    expect({ ...w, ...UR, calibrate: 1, normalPress: 0, normalRelease: 0 }).toEqual({ ...wBefore, normalPress: 0, normalRelease: 0 }); // a changed triple resets calibrate (firmware)
    expect(a).toMatchObject(APOLLO);
    expect({ ...a, ...UR, calibrate: 1 }).toEqual(aBefore);
    expect(perf.switchNotices).toEqual([]);
    expect(perf.switchOf(W.id)?.name).toBe('阿波罗轴');

    useHistoryStore().undo();
    await useSyncStore().flush();
    // The reset of calibrate by the triple change survives the undo.
    expect(await mock.getPerformance(W)).toEqual({ ...wBefore, calibrate: 0 });
    expect(await mock.getPerformance(A)).toEqual({ ...aBefore, calibrate: 0 });

    useHistoryStore().redo();
    await useSyncStore().flush();
    expect(await mock.getPerformance(W)).toMatchObject({ ...APOLLO, normalPress: 3.13 });
  });

  it('skips keys that already have the switch', async () => {
    const { perf } = await setup();
    const ur = findSwitch(perf.catalog, 12432)!;
    const before = useHistoryStore().undoLabel;
    perf.applySwitch({ kind: 'catalog', entry: ur }, [W.id]);
    expect(useHistoryStore().undoLabel).toBe(before);
    expect(perf.planSwitch({ kind: 'catalog', entry: ur }, [W.id]).keys).toEqual([]);
  });

  it('a normal edit after a switch writes the triple the device reported', async () => {
    const { mock, perf } = await setup();
    const setPerf = vi.spyOn(mock, 'setPerformance');
    perf.applySwitch({ kind: 'catalog', entry: findSwitch(perf.catalog, 4208)! }, [W.id]);
    await useSyncStore().flush();
    setPerf.mockClear();

    perf.apply([W.id], () => ({ rtPress: 0.4 }), 'RT');
    await useSyncStore().flush();
    expect(setPerf).toHaveBeenCalledTimes(1);
    expect(setPerf.mock.calls[0][1]).toMatchObject({ ...APOLLO, rtPress: 0.4 });
  });

  it('undo while the switch write is in flight still restores the old triple', async () => {
    const { mock, perf } = await setup();
    const wBefore = await mock.getPerformance(W);
    const real = mock.setPerformance.bind(mock);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inFlight = new Promise<void>((r) => { entered = r; });
    let calls = 0;
    vi.spyOn(mock, 'setPerformance').mockImplementation(async (pos, p) => {
      if (++calls === 1) { entered(); await gate; }
      await real(pos, p);
    });

    perf.applySwitch({ kind: 'catalog', entry: findSwitch(perf.catalog, 4208)! }, [W.id]);
    const running = useSyncStore().flush();
    await inFlight; // the switch write is in flight, its verify has not run
    useHistoryStore().undo();
    release();
    await running.catch(() => undefined);
    await useSyncStore().flush();

    expect(await mock.getPerformance(W)).toEqual({ ...wBefore, calibrate: 0 });
    expect(perf.values[W.id]).toMatchObject(UR);
    expect(perf.values[W.id]).toEqual(await mock.getPerformance(W));
  });

  it('reports a notice and shows the read triple when the firmware normalises it', async () => {
    const { mock, perf } = await setup();
    const real = mock.getPerformance.bind(mock);
    const odd = { ...APOLLO, axisCoefficient: 24400 };
    let writes = 0;
    vi.spyOn(mock, 'setPerformance').mockImplementation(async () => { writes++; });
    vi.spyOn(mock, 'getPerformance').mockImplementation(async (pos) => ({ ...(await real(pos)), ...odd }));
    perf.applySwitch({ kind: 'catalog', entry: findSwitch(perf.catalog, 4208)! }, [W.id]);
    await useSyncStore().flush();
    expect(writes).toBe(1); // no retry loop
    expect(perf.switchNotices).toEqual([{ id: W.id, wanted: APOLLO, got: odd }]);
    expect(perf.values[W.id]).toMatchObject(odd);
    perf.applySwitch({ kind: 'catalog', entry: findSwitch(perf.catalog, 4208)! }, [A.id]);
    expect(perf.switchNotices).toEqual([]);
  });
});

describe('write guard memory', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('keeps the first read of a key, so its original triple stays restorable after many reads', async () => {
    const { mock, perf } = await setup();
    const apollo = findSwitch(perf.catalog, 4208)!;
    perf.applySwitch({ kind: 'catalog', entry: apollo }, [W.id]);
    await useSyncStore().flush();
    for (let i = 0; i < 12; i++) await mock.getPerformance(W);
    const seen = (mock as unknown as { perfSeen: Map<string, { axisV2Id: number }[]> }).perfSeen.get(`${W.row}:${W.col}`)!;
    expect(seen).toHaveLength(8);
    expect(seen[0].axisV2Id).toBe(UR.axisV2Id);
    expect(seen[seen.length - 1].axisV2Id).toBe(APOLLO.axisV2Id);
  });

  it('keeps the page\'s own read history across 10 more reads after a switch change so undo and restore are not refused', async () => {
    const device = useDeviceStore();
    await device.connectDemo();
    const mock = device.transport as MockTransport;
    // Start W with an unlisted triple (only allowed back because the key reported it on this connection).
    const ORIG = { axisV2Id: 0x5555, axisRangeMax: 3310, axisCoefficient: 20500 };
    (mock as unknown as { axis: Map<string, { calibrate: number; axisV2Id: number; axisRangeMax: number; axisCoefficient: number }> })
      .axis.set(`${W.row}:${W.col}`, { calibrate: 1, ...ORIG });

    const perf = usePerformanceStore();
    await perf.load();
    const origRec = { ...perf.values[W.id] };
    expect(origRec).toMatchObject(ORIG);

    const apollo = findSwitch(perf.catalog, 4208)!;
    perf.applySwitch({ kind: 'catalog', entry: apollo }, [W.id]);
    await useSyncStore().flush();
    expect(perf.values[W.id]).toMatchObject(APOLLO);

    // 10 more reads of the key through both the transport and the store's noteFresh history.
    for (let i = 0; i < 10; i++) {
      const read = await mock.getPerformance(W);
      perf.noteRead(device.activeProfile, W.id, read);
    }

    // Store's own read history (seenFor) still allows restoring the original triple.
    const restoreCandidate = { ...perf.values[W.id], ...ORIG };
    expect(checkPerformanceWrite(restoreCandidate, perf.seenFor(W.id), { intervalRt: true, boardIdHex: device.info?.boardIdHex })).toBeNull();

    // Undo is not refused and puts the original triple back.
    useHistoryStore().undo();
    await useSyncStore().flush();
    expect(useSyncStore().state).toBe('saved');
    expect(await mock.getPerformance(W)).toMatchObject(ORIG);
    expect(perf.values[W.id]).toMatchObject(ORIG);

    // Redo back to Apollo, then restoreAxis (which checks perf.seenFor) is also not refused.
    useHistoryStore().redo();
    await useSyncStore().flush();
    const res = await perf.restoreAxis({ [W.id]: origRec });
    expect(res).toEqual({ restored: [W.id], failed: [], refused: [] });
    expect(await mock.getPerformance(W)).toMatchObject(ORIG);
  });
});
