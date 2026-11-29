// Reviewer G2 (kills R23, R24, R25): Lock 2 address-failure checks run in every mode ('edit', 'restoreLocal', 'restoreFile').
// Covers DESIGN §14.7 S2F-R1, §14.12, §14.13.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { UnsafeCommandError, createGenericMock } from '../src/protocol';
import type { LedRecord, LightingBase, PaletteEntry, Performance } from '../src/protocol';
import { restoreFrames } from '../src/protocol/client';
import {
  encodeColors, encodeDks, encodeLightingBase, encodePalette, encodePerformance, encodeProfileName, le16,
} from '../src/protocol/codec';
import { checkGenericWrite, createGenericFacts } from '../src/protocol/genericWrite';
import type { GenericFacts, RestoreSource, WriteKind } from '../src/protocol/genericWrite';

const ALL_KINDS: readonly WriteKind[] = [
  'lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName', 'rgbSleep',
];
const ALL_KIND_SET: ReadonlySet<WriteKind> = new Set(ALL_KINDS);

type PayloadKey =
  | 'lightBase'
  | 'palette'
  | 'ledPage'
  | 'keymap'
  | 'perf'
  | 'advanced'
  | 'profileSelect'
  | 'profileName0'
  | 'profileName1'
  | 'rgbSleep';

/** Reviewer N-G1: a lock-2 refusal counts only when it came from the failed-address check, not another lock-2 rule. */
const isAddressRefusal = (err: unknown): boolean => err instanceof UnsafeCommandError && /failed address/.test(err.reason);

function buildFixture() {
  const curPerf: Performance = {
    mode: 1,
    normalPress: 2.0,
    normalRelease: 2.0,
    rtFirstTouch: 1.0,
    rtPress: 0.5,
    rtRelease: 0.5,
    pressDeadStroke: 0.1,
    releaseDeadStroke: 0.1,
    axis: 0,
    calibrate: 1,
    axisV2Id: 0x3001,
    axisRangeMax: 4500,
    axisCoefficient: 20000,
  };
  const nextPerf: Performance = { ...curPerf, normalPress: 1.5, normalRelease: 1.5 };
  const base0: LightingBase = {
    area: 0,
    open: true,
    openMode: 3,
    mode: 1,
    brightness: 80,
    speed: 50,
    direction: 0,
    paletteIndex: 0,
  };
  const pal0: PaletteEntry[] = Array.from({ length: 8 }, (_, i) => ({
    r: (i * 30) & 0xff,
    g: (i * 20) & 0xff,
    b: (i * 10) & 0xff,
    hue: 0,
  }));
  const ledPage0: LedRecord[] = Array.from({ length: 15 }, () => ({ r: 10, g: 20, b: 30, custom: true }));

  const facts: GenericFacts = createGenericFacts();
  facts.protocol = { main: 1, sub: 3, hardware: 0, software: 0 };
  facts.profileCount = 4;
  facts.activeProfile = 0;
  facts.stepUm = 10;
  facts.lightingAreas = {
    count: 1,
    areas: [{ modes: 12 }],
    shapes: [{ id: 0, rows: 6, cols: 15 }],
    truncated: false,
    raw: [1, 0, 12, 6, 15],
  };
  facts.openModes.set(0, 3);
  facts.profileNames.set(0, 'Profile 1');
  facts.profileNames.set(1, 'Profile 2');
  facts.rgbSleep = 10;
  facts.keyCells.add('1,0');
  facts.keyCells.add('1,1');
  facts.keymapLayersRead.add(0);
  facts.keymap.set('0,1,0', 0x04);
  facts.perf.set('1,0', curPerf);
  facts.advanced.set('1,0', { mode: 0, row: 1, col: 0, type: 'NONE' });
  facts.lightBase.set(0, base0);
  facts.palette.set(0, pal0);
  facts.ledPages.set('0,0', ledPage0);

  const source: RestoreSource = {
    lightBase: new Map([[0, base0]]),
    palette: new Map([[0, pal0]]),
    ledPages: new Map([['0,0', ledPage0]]),
    keymap: new Map([['0,1,0', 0x05]]),
    perf: new Map([['1,0', nextPerf]]),
    advanced: new Map([['1,0', { mode: 0, row: 1, col: 0, type: 'NONE' }]]),
    profileNames: new Map([[0, 'Alpha'], [1, 'Beta']]),
    rgbSleep: 15,
  };

  const payloads: Record<PayloadKey, number[]> = {
    lightBase: encodeLightingBase(base0),
    palette: encodePalette(0, pal0),
    ledPage: [0x05, 0x04, 0, 0, ...encodeColors(ledPage0)],
    keymap: [0x03, 0x04, 0, 1, 0, ...le16(0x05)],
    perf: encodePerformance({ row: 1, col: 0 }, nextPerf),
    advanced: encodeDks({ pos: { row: 1, col: 0 }, keycodes: [0x04, 0, 0, 0], travels: [0x01, 0, 0, 0], dbs: [1.5, 1.5] }),
    profileSelect: [0x02, 0x03, 0x02, 1],
    profileName0: [0x02, 0x03, 0x04, 0, ...encodeProfileName('Alpha')],
    profileName1: [0x02, 0x03, 0x04, 1, ...encodeProfileName('Beta')],
    rgbSleep: [0x02, 0x0d, 0x00, ...le16(15)],
  };

  return { facts, source, payloads, curPerf };
}

describe('Reviewer G2 (S2F-R1 Lock-2 address failures across edit, restoreLocal, restoreFile: R23, R24, R25)', () => {
  const TABLE: readonly [string, readonly PayloadKey[]][] = [
    ['02 03 00', ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName0', 'profileName1']],
    ['02 03 01', ['lightBase', 'palette', 'ledPage', 'keymap', 'perf', 'advanced', 'profileSelect', 'profileName0', 'profileName1']],
    ['02 03 03 00', ['profileName0']],
    ['02 0d 01', ['rgbSleep']],
    ['02 08 00', ['lightBase', 'palette', 'ledPage']],
    ['02 0c 00', ['perf', 'advanced']],
    ['03 05 03', ['keymap', 'perf', 'advanced']],
    ['03 06 00 01', []],
  ];

  it('checkGenericWrite refuses the exact same kinds for each failed address in edit, restoreLocal (with source), and restoreFile (with and without source)', () => {
    const { facts, source, payloads, curPerf } = buildFixture();
    const empty = new Set<string>();

    // Baseline: with no address failures, every payload passes in every mode
    for (const [name, payload] of Object.entries(payloads) as [PayloadKey, number[]][]) {
      expect(checkGenericWrite(payload, facts, ALL_KIND_SET, 'edit', undefined, empty), `${name} edit`).toBeNull();
      expect(checkGenericWrite(payload, facts, ALL_KIND_SET, 'restoreLocal', source, empty), `${name} restoreLocal`).toBeNull();
      expect(checkGenericWrite(payload, facts, ALL_KIND_SET, 'restoreFile', source, empty), `${name} restoreFile+src`).toBeNull();
      expect(checkGenericWrite(payload, facts, ALL_KIND_SET, 'restoreFile', undefined, empty), `${name} restoreFile`).toBeNull();
    }

    for (const [addr, refused] of TABLE) {
      const failures = new Set([addr]);
      const refusedSet = new Set<PayloadKey>(refused);
      for (const [name, payload] of Object.entries(payloads) as [PayloadKey, number[]][]) {
        const editRes = checkGenericWrite(payload, facts, ALL_KIND_SET, 'edit', undefined, failures);
        const localRes = checkGenericWrite(payload, facts, ALL_KIND_SET, 'restoreLocal', source, failures);
        const fileSrcRes = checkGenericWrite(payload, facts, ALL_KIND_SET, 'restoreFile', source, failures);
        const fileNoSrcRes = checkGenericWrite(payload, facts, ALL_KIND_SET, 'restoreFile', undefined, failures);

        if (refusedSet.has(name)) {
          expect(editRes, `${addr} -> ${name} edit`).not.toBeNull();
          expect(localRes, `${addr} -> ${name} restoreLocal`).toBe(editRes);
          expect(fileSrcRes, `${addr} -> ${name} restoreFile+src`).toBe(editRes);
          expect(fileNoSrcRes, `${addr} -> ${name} restoreFile`).toBe(editRes);
        } else {
          expect(editRes, `${addr} -> ${name} edit allowed`).toBeNull();
          expect(localRes, `${addr} -> ${name} restoreLocal allowed`).toBeNull();
          expect(fileSrcRes, `${addr} -> ${name} restoreFile+src allowed`).toBeNull();
          expect(fileNoSrcRes, `${addr} -> ${name} restoreFile allowed`).toBeNull();
        }
      }
    }

    // A restoreLocal source that lifts policy limits (4.2 mm on 4.5 mm key) still cannot bypass a failed address
    const liftedPerf: Performance = { ...curPerf, normalPress: 4.2, normalRelease: 4.2 };
    const liftedFrame = encodePerformance({ row: 1, col: 0 }, liftedPerf);
    const liftedSource: RestoreSource = { perf: new Map([['1,0', liftedPerf]]) };
    expect(checkGenericWrite(liftedFrame, facts, ALL_KIND_SET, 'restoreLocal', liftedSource, empty)).toBeNull();
    expect(checkGenericWrite(liftedFrame, facts, ALL_KIND_SET, 'restoreLocal', liftedSource, new Set(['02 0c 00']))).not.toBeNull();
    expect(checkGenericWrite(liftedFrame, facts, ALL_KIND_SET, 'restoreLocal', liftedSource, new Set(['03 05 01']))).not.toBeNull();
    expect(checkGenericWrite(liftedFrame, facts, ALL_KIND_SET, 'restoreLocal', liftedSource, new Set(['02 03 01']))).not.toBeNull();
  });

  it('bare transport grantGenericRestore enforces addressFailures in both restoreLocal (with source) and restoreFile with 0 write frames', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    for (let r = 0; r < 6; r++) await mock.getLayoutStyle(r);
    await mock.getRtPrecision();
    await mock.getLightingAreas();
    await mock.getRgbSleep();
    const p0 = await mock.getPerformance({ row: 1, col: 0 });
    const base0 = await mock.getLightingBase(0);
    const pal0 = await mock.getPalette(0);
    const leds0 = await mock.readLedMatrix(0);

    // Record 02 0C 00 and 02 08 00 failures
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x0c && req[2] === 0x00) return [0x02, 0x0c, 0x01, 10];
      if (req[0] === 0x02 && req[1] === 0x08 && req[2] === 0x00) return [0x02, 0x08, 0x01, 1, 0, 12, 6, 15];
      return undefined;
    });
    await mock.getRtPrecision();
    await mock.getLightingAreas();
    mock.setReplyOverride(undefined);
    expect(mock.addressFailures.has('02 0c 00')).toBe(true);
    expect(mock.addressFailures.has('02 08 00')).toBe(true);

    const nextPerf: Performance = { ...p0, normalPress: 1.5, normalRelease: 1.5 };
    const perfFrame = restoreFrames.performance({ row: 1, col: 0 }, nextPerf);
    const baseFrame = encodeLightingBase(base0);
    const palFrame = encodePalette(0, pal0);
    const ledFrame0 = [0x05, 0x04, 0, 0, ...encodeColors(leds0.slice(0, 15))];
    const sleepFrame = restoreFrames.rgbSleep(15);
    const src: RestoreSource = {
      perf: new Map([['1,0', nextPerf]]),
      lightBase: new Map([[0, base0]]),
      palette: new Map([[0, pal0]]),
      ledPages: new Map([['0,0', leds0.slice(0, 15)]]),
      rgbSleep: 15,
    };

    mock.setGenericBeforeSend(() => undefined);
    try {
      for (const mode of ['restoreLocal', 'restoreFile'] as const) {
        mock.grantGenericRestore(
          ['perf', 'lightBase', 'palette', 'ledPage', 'rgbSleep'],
          [perfFrame, baseFrame, palFrame, ledFrame0, sleepFrame],
          mode,
          mode === 'restoreLocal' ? src : undefined,
        );

        const fPerf = mock.frameLog.length;
        await expect(mock.setPerformance({ row: 1, col: 0 }, nextPerf), `${mode} perf`).rejects.toSatisfy(isAddressRefusal);
        expect(mock.frameLog.slice(fPerf).some((e) => e.req[0] === 0x04 && e.req[1] === 0x02)).toBe(false);

        const fBase = mock.frameLog.length;
        await expect(mock.setLightingBase(base0), `${mode} lightBase`).rejects.toSatisfy(isAddressRefusal);
        expect(mock.frameLog.slice(fBase).some((e) => e.req[0] === 0x05 && e.req[1] === 0x02)).toBe(false);

        const fPal = mock.frameLog.length;
        await expect(mock.setPalette(0, pal0), `${mode} palette`).rejects.toSatisfy(isAddressRefusal);
        expect(mock.frameLog.slice(fPal).some((e) => e.req[0] === 0x05 && e.req[1] === 0x02)).toBe(false);

        const fLed = mock.frameLog.length;
        await expect(mock.writeLedMatrix(0, leds0), `${mode} ledPage`).rejects.toSatisfy(isAddressRefusal);
        expect(mock.frameLog.slice(fLed).some((e) => e.req[0] === 0x05 && e.req[1] === 0x04)).toBe(false);

        // Unrelated kind (rgbSleep) is still allowed in the same restore grant
        await expect(mock.setRgbSleep(15), `${mode} rgbSleep`).resolves.toBeUndefined();
        mock.endGenericWrites();
      }
    } finally {
      mock.setGenericBeforeSend(null);
    }
  });
});
