import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { MockTransport } from '../src/protocol';
import { useDeviceStore } from '../src/stores/device';
import { formatBuildTime } from '../src/stores/diagnostics';

// Answer exchanges on the next microtask to keep packet-log ring tests fast under full-suite load.
vi.mock('../src/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/protocol')>();
  class InstantMock extends actual.MockTransport {
    protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
      return Promise.resolve((this as unknown as { handle(req: number[]): Uint8Array }).handle(Array.from(frame)));
    }
  }
  return { ...actual, createMockTransport: () => new InstantMock() };
});

async function connectMock(): Promise<MockTransport> {
  const device = useDeviceStore();
  await device.connectDemo();
  return device.transport as MockTransport;
}

describe('diagnostics store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('formats the board build time', () => {
    expect(formatBuildTime('2026101215:13:41')).toBe('2026-10-12 15:13:41');
    expect(formatBuildTime('unknown')).toBe('unknown');
    expect(formatBuildTime(undefined)).toBe('—');
  });

  it('records packets without a watcher, as a ring that keeps the newest 200 in order', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    expect(device.packetEntries().length).toBeGreaterThan(0); // the connect handshake itself
    for (let i = 0; i < 150; i++) await mock.getProfileCount(); // 300 packets
    const rows = device.packetEntries();
    expect(rows.length).toBe(200);
    for (let i = 1; i < rows.length; i++) expect(rows[i].t).toBeGreaterThanOrEqual(rows[i - 1].t);
    await mock.getProfileName(1);
    const after = device.packetEntries();
    expect(after.length).toBe(200);
    expect(after[198].bytes.slice(0, 2)).toEqual([0x02, 0x03]); // newest two: request, reply of getProfileName(1)
    expect(after[198].dir).toBe('out');
    expect(after[199].dir).toBe('in');
    expect(after[0]).toBe(rows[2]); // oldest two dropped
  });

  it('collapses consecutive live-travel polls into one row; another packet ends the group', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    const base = device.packetEntries().length;
    for (let i = 0; i < 5; i++) await mock.getAxisData('route', 1); // 10 packets
    let rows = device.packetEntries();
    expect(rows.length).toBe(base + 1);
    expect(rows[base].repeat).toBe(10);
    expect(rows[base].tEnd).toBeGreaterThanOrEqual(rows[base].t);
    await mock.getProfileCount(); // 2 packets
    await mock.getAxisData('route', 2);
    rows = device.packetEntries();
    expect(rows.length).toBe(base + 4);
    expect(rows[base + 1].repeat).toBeUndefined();
    expect(rows[base + 2].repeat).toBeUndefined();
    expect(rows[base + 3].repeat).toBe(2);
    expect(rows[base].repeat).toBe(10); // the earlier group is closed
  });

  it('listeners get the raw buffer; stored rows are copies, grouped polls store nothing', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    const seen: Uint8Array[] = [];
    const off = mock.onPacketRaw((_dir, bytes) => { seen.push(bytes); });
    const base = device.packetEntries().length;
    await mock.getAxisData('route', 1); // poll group starts: one row
    await mock.getAxisData('route', 1);
    expect(device.packetEntries().length).toBe(base + 1);
    expect(seen.length).toBe(4);
    expect(seen.every((b) => b instanceof Uint8Array)).toBe(true);
    const row = device.packetEntries()[base];
    expect(Array.isArray(row.bytes)).toBe(true);
    const snapshot = [...row.bytes];
    for (const b of seen) b.fill(0xee); // reusing/mutating the transport buffers must not touch the log
    expect(row.bytes).toEqual(snapshot);
    await mock.getProfileCount();
    const rows = device.packetEntries();
    const copy = [...rows[base + 1].bytes];
    seen.forEach((b) => b.fill(0x11));
    expect(rows[base + 1].bytes).toEqual(copy);
    off();
  });

  it('packetSeq is throttled to ~4 Hz and no timer runs without watchers', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); // the mock's own latency timers stay real
    const timersBefore = vi.getTimerCount();
    const remove = device.watchPackets();
    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    const seq0 = device.packetSeq;
    for (let i = 0; i < 110; i++) await mock.getProfileCount(); // 220 packets
    expect(device.packetEntries().length).toBe(200);
    expect(device.packetSeq).toBe(seq0); // nothing bumped between ticks
    await vi.advanceTimersByTimeAsync(1000);
    expect(device.packetSeq - seq0).toBe(1); // dirty once, then idle ticks do not bump
    remove();
    expect(vi.getTimerCount()).toBe(timersBefore);
    // Still recording, but silently: no timer, no bump.
    await mock.getProfileCount();
    await vi.advanceTimersByTimeAsync(2000);
    expect(device.packetSeq - seq0).toBe(1);
  });

  it('clears the buffer on a new connection', async () => {
    const mock = await connectMock();
    const device = useDeviceStore();
    for (let i = 0; i < 5; i++) await mock.getProfileCount();
    const old = device.packetEntries();
    await device.disconnect();
    await device.connectDemo();
    const fresh = device.packetEntries();
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.some((e) => old.includes(e))).toBe(false);
    expect(fresh.length).toBeLessThan(old.length + 5);
  });
});
