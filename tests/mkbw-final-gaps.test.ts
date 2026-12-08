// MKB-W final gap tests: G-F-1 (M1b), G-F-2 (M4b), G-F-3 (M5c), G-F-4 (E2y), and F2 (appcfg.busyWrite).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { useAppSettings } from '../src/data/appSettings';
import * as keyboardExportMod from '../src/data/keyboardExport';
import { en } from '../src/i18n/en';
import { setLocale } from '../src/i18n/locale';
import { t as tr, vi as viDict } from '../src/i18n/vi';
import {
  BaseTransport,
  UnsafeCommandError,
  createGenericMock,
} from '../src/protocol';
import { encodePerformance } from '../src/protocol/codec';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_RECORD_PREFIX, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30000 });

const tracker = createPiniaTracker();
let pinia: Pinia;
const mounted: VueWrapper[] = [];
let focusFixupObserver: MutationObserver | null = null;

const rawRequest = (t: BaseTransport, payload: number[]) =>
  (t as unknown as { request(p: number[]): Promise<Uint8Array> }).request(payload);

function installDisabledBlurFixup(): MutationObserver {
  const observer = new MutationObserver(() => {
    const active = document.activeElement as HTMLButtonElement | null;
    if (active && active !== document.body && active.disabled) {
      active.blur();
    }
  });
  observer.observe(document.body, { attributes: true, attributeFilter: ['disabled'], subtree: true });
  return observer;
}

function activeTestId(): string | null {
  return document.activeElement?.getAttribute('data-testid') ?? null;
}

async function mountCard(): Promise<VueWrapper> {
  const router: Router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/settings');
  await router.isReady();
  const w = mount(GenericWriteCard, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return w;
}

async function hydrateG60(mock: ReturnType<typeof createGenericMock>) {
  await mock.getDeviceInfo();
  await mock.getProtocolVersion();
  mock.setSupport('generic');
  await mock.getProfileCount();
  await mock.getActiveProfile();
  await mock.getProfileName(0);
  await mock.getRtPrecision();
  await mock.getLightingAreas();
  await mock.getRgbSleep();
  for (let r = 0; r <= 5; r++) await mock.getLayoutStyle(r);
  await mock.getKeymapRow(0, 1);
  const perf = await mock.getPerformance({ row: 1, col: 0 });
  await mock.getAdvanced({ row: 1, col: 0 });
  await mock.getLightingBase(0);
  await mock.getPalette(0);
  await mock.readLedMatrix(0);
  mock.boardAllowed = true;
  mock.setGenericBeforeSend(() => {});
  return { perf };
}

beforeEach(() => {
  installLocks();
  fakeProfilePollInterval();
  pinia = tracker.freshPinia();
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
  focusFixupObserver = installDisabledBlurFixup();
});

afterEach(async () => {
  focusFixupObserver?.disconnect();
  focusFixupObserver = null;
  while (mounted.length) mounted.pop()!.unmount();
  await tracker.disconnectAll();
  removeLocks();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  setLocale('vi');
});

describe('MKB-W final gap tests', () => {
  it('G-F-1 (kills M1b): restoreLocal source must not lift the keyboard axisRangeMax distance bound', async () => {
    const key = { row: 1, col: 0 };
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const { perf: cur } = await hydrateG60(mock);

    // Source has a larger axisRangeMax and a distance between cur.axisRangeMax and src.axisRangeMax.
    const largerMaxUm = cur.axisRangeMax + 400;
    const betweenMm = (cur.axisRangeMax + 200) / 1000;
    const srcPerf = {
      ...cur,
      axisRangeMax: largerMaxUm,
      normalPress: betweenMm,
      normalRelease: betweenMm,
    };

    // Frame keeps the keyboard's own sensor fields (so switch-triple check passes) but uses betweenMm.
    const overMaxFrame = encodePerformance(key, {
      ...cur,
      normalPress: betweenMm,
      normalRelease: betweenMm,
    });
    mock.grantGenericRestore(['perf'], [overMaxFrame], 'restoreLocal', {
      perf: new Map([['1,0', srcPerf]]),
    });

    const before = mock.frameLog.length;
    let err: unknown;
    try {
      await rawRequest(mock, overMaxFrame);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UnsafeCommandError);
    expect((err as Error).message).toMatch(new RegExp(`exceeds key rangeMax ${cur.axisRangeMax} µm`));
    expect(mock.frameLog.length).toBe(before);
    mock.endGenericWrites();

    // Control: a distance under the keyboard's axisRangeMax (and on the step grid) passes.
    const underMm = 1.5;
    const okFrame = encodePerformance(key, {
      ...cur,
      normalPress: underMm,
      normalRelease: underMm,
    });
    mock.grantGenericRestore(['perf'], [okFrame], 'restoreLocal', {
      perf: new Map([['1,0', srcPerf]]),
    });
    await expect(rawRequest(mock, okFrame)).resolves.toBeInstanceOf(Uint8Array);
  });

  it.each([
    ['noserial board', { serial: '000000000000000000000000' }],
    ['serial board without stored opt-in', { serial: '112233445566778899aabbcc' }],
  ])('G-F-2 (kills M4b): reconnect resets optInBackupTaken (%s)', async (_label, quirks) => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();

    await device.connectGenericMock('g60', { latencyMs: 0, quirks });
    await mkbw.takeOptInBackup();
    expect(mkbw.optInBackupTaken).toBe(true);

    // Reconnect without having enabled writes (so no opt-in is stored).
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0, quirks });
    await mkbw.waitForFactsRead();

    expect(mkbw.optInBackupTaken).toBe(false);
    expect(mkbw.enableWrites()).toEqual({ ok: false, reason: tr('mkbw.optIn.needsBackup') });
  });

  it('G-F-3: restoreFile grant with source still refuses source-only policy lift (M5c equivalent via genericWrite.ts)', async () => {
    const key = { row: 1, col: 0 };
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const { perf: cur } = await hydrateG60(mock);

    // Source has a policy-violating normalPress (250 µm on 100 µm grid? use off-grid 150 µm on 100 µm step, or >2000 µm rtPress).
    const srcPerf = { ...cur, rtPress: 2.5 };
    const frame = encodePerformance(key, srcPerf);

    mock.grantGenericRestore(['perf'], [frame], 'restoreFile', {
      perf: new Map([['1,0', srcPerf]]),
    });
    const before = mock.frameLog.length;
    await expect(rawRequest(mock, frame)).rejects.toThrow(UnsafeCommandError);
    expect(mock.frameLog.length).toBe(before);
    mock.endGenericWrites();

    // Control: restoreLocal with the same source lifts the policy cap.
    mock.grantGenericRestore(['perf'], [frame], 'restoreLocal', {
      perf: new Map([['1,0', srcPerf]]),
    });
    await expect(rawRequest(mock, frame)).resolves.toBeInstanceOf(Uint8Array);
  });

  it('G-F-4 (kills E2y): "Sao lưu lại" from the keep-values row returns focus to mkbw-keep-rebackup', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;
    await mkbw.takeOptInBackup();
    await device.disconnect({ flush: false });

    // Keep the stored baseline (so activeBaseline is truthy) and add a differing rgbSleep journal entry.
    const rawRec = localStorage.getItem(`${MKBW_RECORD_PREFIX}${kbKey}`);
    const rec: MkbwRecord = rawRec
      ? (JSON.parse(rawRec) as MkbwRecord)
      : {
          v: 1,
          rulesVersion: 1,
          optIn: null,
          stop: null,
          journal: [],
          baselines: {},
          timeouts: {},
          noserialUnchecked: {},
          noserialOpen: {},
        };
    rec.journal = [{
      id: 'gf4-j:1',
      profile: null,
      kind: 'rgbSleep',
      applied: 'atOnce',
      targets: [{ target: 'rgbSleep', before: 55 }],
      state: 'stray',
    }];
    localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));

    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    const w = await mountCard();
    const keepRebackupBtn = w.get('[data-testid="mkbw-keep-rebackup"]').element as HTMLButtonElement;
    keepRebackupBtn.focus();
    expect(activeTestId()).toBe('mkbw-keep-rebackup');

    const dlSpy = vi.mocked(keyboardExportMod.downloadKeyboardExport);
    dlSpy.mockClear();

    await w.get('[data-testid="mkbw-keep-rebackup"]').trigger('click');
    await flushPromises();
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-rebackup-confirm"]')!;
    confirmBtn.focus();
    confirmBtn.click();
    await nextTick();
    expect((w.get('[data-testid="mkbw-keep-rebackup"]').element as HTMLButtonElement).disabled).toBe(true);

    await vi.waitFor(() => expect(dlSpy).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-keep-rebackup');
  });

  it('F2: pins appcfg.busyWrite (vi + en) and busyNow() while MKB-W opt-in backup holds the exclusive slot', async () => {
    expect(viDict['appcfg.busyWrite']).toBe(
      'Ứng dụng đang làm việc với bàn phím: chờ xong rồi mới nhập hoặc đặt lại.',
    );
    expect(en['appcfg.busyWrite']).toBe(
      'The app is working with the keyboard: wait for it to finish before importing or resetting.',
    );

    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });

    const mkbw = useMkbwStore();
    await mkbw.waitForFactsRead();
    const appSettings = useAppSettings();
    expect(appSettings.busyNow()).toBeNull();

    const transport = device.transport!;
    const origGetPerf = transport.getPerformance.bind(transport);
    let held = false;
    vi.spyOn(transport, 'getPerformance').mockImplementation(async (pos) => {
      if (!held) {
        held = true;
        await gate;
      }
      return origGetPerf(pos);
    });

    const backupPromise = mkbw.takeOptInBackup();
    await vi.waitFor(() => expect(device.exclusiveActive).toBe(true), { timeout: 10000 });

    expect(appSettings.busyNow()).toBe(
      'Ứng dụng đang làm việc với bàn phím: chờ xong rồi mới nhập hoặc đặt lại.',
    );

    releaseRead();
    await backupPromise;
    expect(appSettings.busyNow()).toBeNull();
  });
});
