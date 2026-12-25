import { describe, expect, it, vi } from 'vitest';
import { MockTransport, PHYSICAL_KEYS, UnsafeCommandError } from '../src/protocol';
import { checkPerformanceWrite, rememberPerformance } from '../src/protocol/safety';
import type { Performance } from '../src/protocol';

const base: Performance = {
  mode: 0, normalPress: 1.5, normalRelease: 1.5, rtFirstTouch: 0.5, rtPress: 0.3, rtRelease: 0.3,
  pressDeadStroke: 0.1, releaseDeadStroke: 0.1, axis: 1, calibrate: 1, axisV2Id: 7, axisRangeMax: 3500, axisCoefficient: 120,
};
const rec = (over: Partial<Performance>): Performance => ({ ...base, ...over });

describe('calibrate must equal the latest read', () => {
  it('seen [1, 0]: a write with 1 is refused, a write with 0 passes', () => {
    const seen = [rec({ calibrate: 1 }), rec({ calibrate: 0 })];
    expect(checkPerformanceWrite(rec({ calibrate: 1 }), seen)).toBe(
      'sensor field calibrate would change (0 → 1): must equal the latest read',
    );
    expect(checkPerformanceWrite(rec({ calibrate: 0 }), seen)).toBeNull();
  });

  it('seen [1]: a write with 1 passes, a write with 0 is refused', () => {
    const seen = [rec({ calibrate: 1 })];
    expect(checkPerformanceWrite(rec({ calibrate: 1 }), seen)).toBeNull();
    expect(checkPerformanceWrite(rec({ calibrate: 0 }), seen)).toMatch(/calibrate would change \(1 → 0\).*latest read/);
  });

  it('axis: an earlier seen value still passes', () => {
    const seen = [rec({ axis: 1 }), rec({ axis: 0 })];
    expect(checkPerformanceWrite(rec({ axis: 1 }), seen)).toBeNull();
    expect(checkPerformanceWrite(rec({ axis: 2 }), seen)).toMatch(/axis would change/);
  });

  it('after a switch change the board reports calibrate 0: a write with 1 throws and sends nothing', async () => {
    const t = new MockTransport({ latencyMs: 0 });
    await t.getDeviceInfo(); // sets the board id the catalog check needs
    const w = PHYSICAL_KEYS.find((k) => k.name === 'W')!;
    const before = await t.getPerformance(w);
    expect(before.calibrate).toBe(1);
    // Apollo: a catalog switch of the Max board, different from W's UR.
    await t.setPerformance(w, { ...before, axisV2Id: 4208, axisRangeMax: 3130, axisCoefficient: 24500 });
    const after = await t.getPerformance(w);
    expect(after.calibrate).toBe(0);

    const write = vi.spyOn(t as unknown as { write(p: number[]): Promise<void> }, 'write');
    await expect(t.setPerformance(w, { ...after, calibrate: 1 })).rejects.toBeInstanceOf(UnsafeCommandError);
    expect(write).not.toHaveBeenCalled();
    await expect(t.setPerformance(w, { ...after, rtPress: 0.5 })).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('records remembered per key', () => {
  const own = { axisRangeMax: 3500, axisCoefficient: 24000 };
  const after = (reads: Performance[]) => reads.reduce<Performance[]>((seen, r) => rememberPerformance(seen, r), []);
  const many = (n: number) => Array.from({ length: n }, (_, i) => rec({ normalPress: 1 + i / 100 }));

  it.each([
    ['mode 2', { mode: 2 as const }],
    ['another axis', { axis: 0 }],
    ['another switch', { ...own, axisV2Id: 9 }],
    ['another range', { ...own, axisRangeMax: 3400 }],
    ['another coefficient', { ...own, axisCoefficient: 24001 }],
  ])('a record with %s survives any number of later reads', (_, over) => {
    const old = rec(over);
    const seen = after([rec({}), old, ...many(40)]);
    expect(seen).toContainEqual(old);
    expect(checkPerformanceWrite(old, seen, { intervalRt: false })).toBeNull();
  });

  it('keeps the first record, the 7 newest in order, and only the newest of each kind', () => {
    const first = rec({ normalPress: 0.4 });
    const reads = many(12);
    expect(after([first, ...reads])).toEqual([first, ...reads.slice(-7)]);
    const a = rec({ mode: 2, normalPress: 0.6 });
    const b = rec({ mode: 2, normalPress: 0.7 });
    expect(after([first, a, b, ...reads])).toEqual([first, b, ...reads.slice(-7)]);
  });

  it('a mode 2 key of profile 4 can be written back on protocol 1.2 after the other profiles were read many times', async () => {
    const t = new MockTransport({ latencyMs: 0 });
    await t.getDeviceInfo();
    const w = PHYSICAL_KEYS.find((k) => k.name === 'W')!;
    await t.getPerformance(w);
    await t.setActiveProfile(3);
    // The keyboard has mode 2 already; this app never wrote it on this connection.
    const own = (t as unknown as { profiles: { perf: Map<string, number[]> }[] }).profiles[3].perf.get(`${w.row}:${w.col}`)!;
    own[0] = 2;
    const old = await t.getPerformance(w);
    expect(old.mode).toBe(2);
    for (let round = 0; round < 4; round++) {
      for (const p of [0, 1, 2]) {
        await t.setActiveProfile(p);
        const other = await t.getPerformance(w);
        expect(other.mode).not.toBe(2);
        await t.setPerformance(w, other);
        await t.getPerformance(w);
      }
    }
    await t.setActiveProfile(3);
    await t.setPerformance(w, { ...old, mode: 1 });
    expect((await t.getPerformance(w)).mode).toBe(1);
    await t.setPerformance(w, old);
    expect(await t.getPerformance(w)).toEqual(old);
  });
});
