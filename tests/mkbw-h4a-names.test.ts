// F-H4A-2 / DESIGN v6.48h S4 (§14.3): connection-wide profileNamesRead mirrored from transport generic facts.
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

import ProfileCard from '../src/components/profiles/ProfileCard.vue';
import ProfileSelect from '../src/components/shell/ProfileSelect.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { GenericMockTransport, createGenericMock } from '../src/protocol';
import type { GenericMockName, GenericMockOptions } from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useMkbwStore } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { advanceUntilSettled } from './helpers/advanceUntil';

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

async function mountComp(comp: object, path = '/profiles'): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(path);
  await router.isReady();
  const w = mount(comp as never, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return { w, router };
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = { latencyMs: 0 }) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  const mock = device.transport as GenericMockTransport;
  await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, mkbw, mock };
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
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('F-H4A-2 / DESIGN v6.48h S4: connection-wide profileNamesRead', () => {
  it('1. g60 with 4 profiles: after connect and enable, canWriteProfileName(p) is true for p = 0..3 (active and non-active)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    expect(device.profileCount).toBe(4);
    expect(device.activeProfile).toBe(0);

    // Before facts read: every profile name helper stays false (V14-5 / S2PB-1)
    for (let p = 0; p < 4; p++) {
      expect(mkbw.canWriteProfileName(p)).toBe(false);
    }

    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    // After facts read + enable: all 4 profiles echoed at init -> all 4 are writable (kills MH-6)
    for (let p = 0; p < 4; p++) {
      expect(mkbw.canWriteProfileName(p), `profile ${p}`).toBe(true);
      expect(mkbw.checkJobRow('profileName', [{ target: `profileName:${p}`, before: null }]), `row ${p}`).toBeNull();
    }
  });

  it('2. renaming non-active profile 2 (index 1) sends 02 03 04 01 then read-back 02 03 03 01, stores the name, and sets no stop', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60');
    expect(device.activeProfile).toBe(0);
    expect(mkbw.canWriteProfileName(1)).toBe(true);

    const startIdx = mock.frameLog.length;
    await device.renameProfile(1, 'H4a');

    const sent = mock.frameLog.slice(startIdx);
    const writeIdx = sent.findIndex((e) => e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x04 && e.req[3] === 1);
    const readBackIdx = sent.findIndex((e, idx) => idx > writeIdx && e.req[0] === 0x02 && e.req[1] === 0x03 && e.req[2] === 0x03 && e.req[3] === 1);
    const commits = sent.filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02);

    expect(writeIdx).toBeGreaterThanOrEqual(0);
    expect(readBackIdx).toBeGreaterThan(writeIdx);
    expect(commits).toHaveLength(0);
    expect(device.profileNames[1]).toBe('H4a');
    expect(await mock.getProfileName(1)).toBe('H4a');
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.boardStop).toBeNull();
    expect(mkbw.journal).toHaveLength(0);
    expect(mkbw.writesActive).toBe(true);
  });

  it('3. ProfilesPage and ProfileSelect enable rename for non-active profiles', async () => {
    await connectAndEnable('g60');

    // ProfilesPage
    const { w: page } = await mountComp(ProfilesPage, '/profiles');
    const perf = usePerformanceStore();
    await vi.waitFor(() => {
      expect(perf.loading).toBe(false);
      expect(perf.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const cards = page.findAllComponents(ProfileCard);
    expect(cards).toHaveLength(4);
    for (let p = 0; p < 4; p++) {
      expect(cards[p].props('canRename'), `card ${p} canRename`).toBe(true);
      expect(cards[p].props('renameNote'), `card ${p} renameNote`).toBeNull();
      const pencil = cards[p].find('.pfc__top button');
      expect(pencil.exists(), `card ${p} pencil`).toBe(true);
      expect((pencil.element as HTMLButtonElement).disabled, `card ${p} pencil enabled`).toBe(false);
    }

    // ProfileSelect
    const { w: menu } = await mountComp(ProfileSelect, '/profiles');
    const trigger = menu.get('button.ps__trigger');
    expect((trigger.element as HTMLButtonElement).disabled).toBe(false);
    await trigger.trigger('click');
    await nextTick();

    const rows = menu.findAll('[role="option"]');
    expect(rows).toHaveLength(4);
    for (let p = 0; p < 4; p++) {
      const editBtn = rows[p].find('button.ps__edit');
      expect(editBtn.exists(), `menu row ${p} edit button`).toBe(true);
      expect((editBtn.element as HTMLButtonElement).disabled, `menu row ${p} edit enabled`).toBe(false);
    }
  });

  it('4. a profile whose 02 03 03 p gives no echo at init stays off with the WR10 text and lock 2 refuses with 0 frames', async () => {
    const { device, mkbw, mock } = await connectAndEnable('g60', { quirks: { noEchoOn: '02 03 03 01' } });
    const wr10 = tr('mkbw.feat.noEcho', { cmd: '02 03 03' });

    expect(mock.hasAddressFailure([0x02, 0x03, 0x03, 1])).toBe(true);
    expect(mock.profileNamesSnapshot().has(1)).toBe(false);
    expect(mkbw.canWriteProfileName(0)).toBe(true);
    expect(mkbw.canWriteProfileName(1)).toBe(false); // kills MH-7
    expect(mkbw.canWriteProfileName(2)).toBe(true);
    expect(mkbw.canWriteProfileName(3)).toBe(true);
    expect(mkbw.checkJobRow('profileName', [{ target: 'profileName:1', before: null }])).toBe(wr10);

    // renameProfile(1, ...) refuses with WR10 text and sends 0 frames
    const beforeRenameFrames = mock.frameLog.length;
    await expect(device.renameProfile(1, 'NoEchoName')).rejects.toThrow(wr10);
    expect(mock.frameLog.length).toBe(beforeRenameFrames);

    // Lock 2 directly refuses with 0 frames sent
    const beforeLock2Frames = mock.frameLog.length;
    await expect(mock.setProfileName(1, 'Lock2Blocked')).rejects.toThrow(/02 03 03 01|not read with echo/i);
    expect(mock.frameLog.length).toBe(beforeLock2Frames);

    // ProfilesPage shows WR10 note on card 1 while cards 0, 2, 3 remain editable
    const { w: page } = await mountComp(ProfilesPage, '/profiles');
    const perf = usePerformanceStore();
    await vi.waitFor(() => {
      expect(perf.loading).toBe(false);
      expect(perf.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const cards = page.findAllComponents(ProfileCard);
    expect(cards[0].props('canRename')).toBe(true);
    expect(cards[1].props('canRename')).toBe(false);
    expect(cards[1].props('renameNote')).toBe(wr10);
    expect(cards[2].props('canRename')).toBe(true);
    expect(cards[3].props('canRename')).toBe(true);
  });

  it('5. a profile name read later by the store (batch read-back or later facts read) is counted reactively', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });

    // Time out 02 03 03 01 and 02 03 03 02 on their FIRST read (init only), then answer normally later.
    let p1Reads = 0;
    let p2Reads = 0;
    mock.setReplyOverride((req) => {
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 1) {
        p1Reads++;
        if (p1Reads === 1) return null;
      }
      if (req[0] === 0x02 && req[1] === 0x03 && req[2] === 0x03 && req[3] === 2) {
        p2Reads++;
        if (p2Reads === 1) return null;
      }
      return undefined;
    });

    vi.useFakeTimers();
    try {
      await advanceUntilSettled(device.adoptFromFirmware(mock, true), { stepMs: 50, maxSteps: 600 });
      await advanceUntilSettled(mkbw.takeOptInBackup(), { stepMs: 50, maxSteps: 600 });
    } finally {
      vi.useRealTimers();
    }
    expect(mkbw.enableWrites().ok).toBe(true);
    expect(mock.hasAddressFailure([0x02, 0x03, 0x03, 1])).toBe(false);
    expect(mock.hasAddressFailure([0x02, 0x03, 0x03, 2])).toBe(false);
    expect(mkbw.canWriteProfileName(0)).toBe(true);
    expect(mkbw.canWriteProfileName(1)).toBe(false);
    expect(mkbw.canWriteProfileName(2)).toBe(false);
    expect(mkbw.canWriteProfileName(3)).toBe(true);

    // 5a. Later read during a batch (e.g. read-back): onBatchEnd syncs connFacts.profileNamesRead from transport facts
    const rgbBefore = await mock.getRgbSleep();
    const rgbNext = rgbBefore === 15 ? 20 : 15;
    const ok = await sync.runGenericBatch([{
      key: 'test:laterNameRead',
      kind: 'rgbSleep',
      atOnce: true,
      label: 'RGB sleep',
      targets: [{ target: 'rgbSleep', before: rgbBefore }],
      write: async (t) => { await t.setRgbSleep(rgbNext); },
      verify: async (t) => {
        await t.getProfileName(1);
        return (await t.getRgbSleep()) === rgbNext;
      },
    }]);
    expect(ok).toBe(true);
    expect(mkbw.canWriteProfileName(1)).toBe(true);
    await device.renameProfile(1, 'LaterP2');
    expect(device.profileNames[1]).toBe('LaterP2');
    expect(await mock.getProfileName(1)).toBe('LaterP2');

    // 5b. Later read in step 7 (case-3 facts read on profile 2): stays true after switching back to profile 0
    await device.switchProfile(2);
    await mkbw.waitForFactsRead();
    expect(mkbw.canWriteProfileName(2)).toBe(true);
    await device.switchProfile(0);
    await mkbw.waitForFactsRead();
    expect(mkbw.canWriteProfileName(2)).toBe(true);
    await device.renameProfile(2, 'LaterP3');
    expect(device.profileNames[2]).toBe('LaterP3');
    expect(await mock.getProfileName(2)).toBe('LaterP3');
  });
});
