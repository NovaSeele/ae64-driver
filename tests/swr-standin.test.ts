// @vitest-environment node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockTransport } from '../src/protocol/mock';
import { buildStandinInitScript } from '../server/switch-runner/lib/visit.mjs';
import { buildReadCommands, buildTable } from '../server/switch-runner/make-table.mjs';

interface VmModule {
  createContext(sandbox: Record<string, unknown>): unknown;
  runInContext(code: string, context: unknown): unknown;
}
const vm = (await import('node:vm' as string)) as VmModule;

const STANDIN_SRC = fs.readFileSync(path.resolve('server/switch-runner/lib/standin.src.js'), 'utf8');
const TABLE_PATH = path.resolve('server/switch-runner/lib/standin-table.json');
const TABLE_RAW = fs.readFileSync(TABLE_PATH, 'utf8');
const TABLE = JSON.parse(TABLE_RAW) as Record<string, string>;

interface FakeHidDevice extends EventTarget {
  opened: boolean;
  oninputreport: ((ev: Event & { data: DataView; device: FakeHidDevice; reportId: number }) => void) | null;
  vendorId: number;
  productId: number;
  productName: string;
  collections: Array<{
    usagePage: number;
    usage: number;
    inputReports: Array<{ reportId: number; items: Array<{ reportSize: number; reportCount: number }> }>;
    outputReports: Array<{ reportId: number; items: Array<{ reportSize: number; reportCount: number }> }>;
  }>;
  open(): Promise<void>;
  close(): Promise<void>;
  forget(): Promise<void>;
  sendReport(reportId: number, data: BufferSource): Promise<void>;
  sendFeatureReport(reportId: number, data: BufferSource): Promise<void>;
  receiveFeatureReport(reportId: number): Promise<DataView>;
}

interface FakeHid extends EventTarget {
  getDevices(): Promise<FakeHidDevice[]>;
  requestDevice(opts?: unknown): Promise<FakeHidDevice[]>;
}

function runStandinInVm(job: { board: string; vidPid: string }) {
  class Navigator {}
  const navigator = new Navigator() as { hid?: FakeHid };
  const sandbox: Record<string, unknown> = {
    Navigator,
    navigator,
    EventTarget,
    Event,
    setTimeout,
    clearTimeout,
  };
  // Verify stand-in never touches `document` (absent from global scope).
  const ctx = vm.createContext(sandbox);
  const keysBefore = Object.keys(sandbox).sort();

  const script = buildStandinInitScript(job, STANDIN_SRC, TABLE_RAW);
  vm.runInContext(script, ctx);

  const keysAfter = Object.keys(sandbox).sort();
  return { navigator, keysBefore, keysAfter };
}

async function exchange(dev: FakeHidDevice, req: number[], waitMs = 40): Promise<number[] | null> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        dev.removeEventListener('inputreport', onEv);
        resolve(null);
      }
    }, waitMs);
    function onEv(ev: Event) {
      const e = ev as Event & { data: DataView };
      if (!done) {
        done = true;
        clearTimeout(timer);
        dev.removeEventListener('inputreport', onEv);
        resolve(Array.from(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength)));
      }
    }
    dev.addEventListener('inputreport', onEv);
    void dev.sendReport(0, new Uint8Array(req));
  });
}

describe('switch-runner stand-in (node:vm without document)', () => {
  it('installs Navigator.prototype.hid without document and leaves no globals behind', async () => {
    const { navigator, keysBefore, keysAfter } = runStandinInVm({
      board: '00300009',
      vidPid: '1ca63009',
    });
    expect(keysAfter).toEqual(keysBefore);
    expect(navigator.hid).toBeInstanceOf(EventTarget);
    expect(await navigator.hid!.getDevices()).toEqual([]);

    const devs = await navigator.hid!.requestDevice();
    expect(devs).toHaveLength(1);
    const dev = devs[0];
    expect(await navigator.hid!.getDevices()).toEqual([dev]);

    expect(dev.vendorId).toBe(0x1ca6);
    expect(dev.productId).toBe(0x3009);
    expect(dev.productName).toBe('Keyboard');
    expect(dev.collections[0].usagePage).toBe(0xffb0);
    expect(dev.collections[0].usage).toBe(1);
    expect(dev.collections[0].inputReports[0].items[0].reportCount).toBe(64);
    expect(dev.collections[0].outputReports[0].items[0].reportCount).toBe(64);

    await dev.open();
    expect(dev.opened).toBe(true);
    const feat = await dev.receiveFeatureReport(0);
    expect(feat.byteLength).toBe(64);
    await dev.sendFeatureReport(0, new Uint8Array(64));

    // Both addEventListener and oninputreport fire for 01 02, with asked board and zeroed serial.
    let propReply: number[] | null = null;
    dev.oninputreport = (e) => {
      propReply = Array.from(new Uint8Array(e.data.buffer));
    };
    const r01 = await exchange(dev, [0x01, 0x02, 0x00]);
    expect(r01).not.toBeNull();
    expect(propReply).toEqual(r01);
    expect(r01!.slice(4, 8)).toEqual([0x00, 0x30, 0x00, 0x09]);
    expect(r01!.slice(17, 29)).toEqual(new Array(12).fill(0));
    dev.oninputreport = null;

    // 02 07 00 always answers with an empty list (02 07 00 00).
    const r0207 = await exchange(dev, [0x02, 0x07, 0x00]);
    expect(r0207).toEqual([0x02, 0x07, 0x00, 0x00, ...new Array(60).fill(0)]);

    // Writes echo first 4 bytes and keep no state.
    const rWrite = await exchange(dev, [0x02, 0x03, 0x02, 0x02, 0xaa]);
    expect(rWrite!.slice(0, 5)).toEqual([0x02, 0x03, 0x02, 0x02, 0x00]);
    const rActive = await exchange(dev, [0x02, 0x03, 0x01]);
    expect(rActive!.slice(0, 4)).toEqual([0x02, 0x03, 0x01, 0x00]);

    // Family 08 echoes 4 bytes; family 0x10 answers 10 ff.
    const r08 = await exchange(dev, [0x08, 0x01, 0x02, 0x03, 0x04]);
    expect(r08!.slice(0, 5)).toEqual([0x08, 0x01, 0x02, 0x03, 0x00]);
    const r10 = await exchange(dev, [0x10, 0x01, 0x01, 0x00]);
    expect(r10!.slice(0, 4)).toEqual([0x10, 0xff, 0x00, 0x00]);

    await dev.close();
    expect(dev.opened).toBe(false);
    await dev.forget();
    expect(await navigator.hid!.getDevices()).toEqual([]);
  });

  it('always answers 02 07 00 with 02 07 00 00 regardless of trailing request bytes', async () => {
    const { navigator } = runStandinInVm({
      board: '00300009',
      vidPid: '1ca63009',
    });
    const [dev] = await navigator.hid!.requestDevice();
    await dev.open();
    const reply = await exchange(dev, [0x02, 0x07, 0x00, 0x05, 0xff]);
    expect(reply).toEqual([0x02, 0x07, 0x00, 0x00, ...new Array(60).fill(0)]);
  });
});

describe('switch-runner standin-table.json freshness and privacy', () => {
  it('matches MockTransport({ seed: "pro" }) exactly (fails if stale)', async () => {
    const mock = new MockTransport({ seed: 'pro' });
    const expected = buildTable(mock);
    await mock.close();
    expect(TABLE).toEqual(expected);
    expect(Object.keys(TABLE).length).toBe(buildReadCommands().length);
  });

  it('holds no serial, no board id, no 02 07, and no family 08 or 0x10', () => {
    const infoBytes = TABLE['01 02'].split(' ').map((h) => parseInt(h, 16));
    expect(infoBytes.slice(4, 8)).toEqual([0, 0, 0, 0]);
    expect(infoBytes.slice(17, 29)).toEqual(new Array(12).fill(0));

    // Raw serial from src/protocol/mock.ts must not appear anywhere in the file.
    expect(TABLE_RAW).not.toContain('36 08 12 50 43 39 46 35 36 05 16 57');
    expect(TABLE['01 02']).not.toContain('00 30 00 0a');
    expect(TABLE['01 02']).not.toContain('00 30 00 0d');

    for (const key of Object.keys(TABLE)) {
      expect(key.startsWith('02 07')).toBe(false);
      expect(key.startsWith('08 ')).toBe(false);
      expect(key.startsWith('10 ')).toBe(false);
    }

    // 05 03 replies are zeroed after byte 3 (clock-independent).
    for (const [k, v] of Object.entries(TABLE)) {
      if (k.startsWith('05 03 ')) {
        const bytes = v.split(' ').map((h) => parseInt(h, 16));
        expect(bytes.length).toBeLessThanOrEqual(4);
      }
    }
  });
});
