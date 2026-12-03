// MKB-W step 3b prelude tests: src/lib/mkbwUi.ts and src/components/shell/MkbwPageLine.vue.
// Covers PLAN-3b-ui §2.1, §2.4 (steps 1–6), §5.1, and RG6(u) lazy store instantiation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';

const { mockDenylist, realDenylist } = vi.hoisted(() => ({
  mockDenylist: [] as unknown[],
  realDenylist: { value: [] as readonly unknown[] },
}));

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  realDenylist.value = orig.WRITE_DENYLIST;
  return { ...orig, WRITE_DENYLIST: mockDenylist };
});

import MkbwPageLine from '../src/components/shell/MkbwPageLine.vue';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import {
  GITHUB_WRITE_ERROR_ISSUE_URL,
  SETTINGS_MKBW_ROUTE,
  isMkbwNotReleased,
  isMkbwUiShown,
  isMkbwUnlistedCardShown,
} from '../src/lib/mkbwUi';
import type { WriteKind } from '../src/protocol/genericWrite';
import { GenericMockTransport, SAVE_GROUP } from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';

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

async function mountPageLine(kind: WriteKind): Promise<{ wrapper: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push('/performance');
  await router.isReady();
  const wrapper = mount(MkbwPageLine, {
    props: { kind },
    global: { plugins: [pinia, router] },
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, router };
}

beforeEach(() => {
  installLocks();
  restorePoll = pauseProfilePoll();
  pinia = createPinia();
  setActivePinia(pinia);
  setLocale('vi');
  localStorage.clear();
});

afterEach(async () => {
  while (mounted.length) {
    mounted.pop()!.unmount();
  }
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
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('mkbwUi helpers', () => {
  it('exports exact GITHUB_WRITE_ERROR_ISSUE_URL and SETTINGS_MKBW_ROUTE', () => {
    expect(GITHUB_WRITE_ERROR_ISSUE_URL).toBe(
      'https://github.com/NovaSeele/ae64-driver/issues/new?template=write-error.yml',
    );
    expect(SETTINGS_MKBW_ROUTE).toEqual({ path: '/settings', query: { card: 'write' } });
  });

  it('computes isMkbwUiShown and isMkbwUnlistedCardShown by connection and support tier', () => {
    expect(
      isMkbwUiShown({ connected: false, support: 'generic', info: null, version: null }),
    ).toBe(false);
    expect(
      isMkbwUiShown({ connected: true, support: 'ae64', info: null, version: null }),
    ).toBe(false);
    expect(
      isMkbwUiShown({ connected: true, support: 'ae64-unlisted', info: null, version: null }),
    ).toBe(false);
    expect(
      isMkbwUiShown({ connected: true, support: 'generic', info: null, version: null }),
    ).toBe(true);

    expect(
      isMkbwUnlistedCardShown({ connected: false, support: 'ae64-unlisted', info: null, version: null }),
    ).toBe(false);
    expect(
      isMkbwUnlistedCardShown({ connected: true, support: 'generic', info: null, version: null }),
    ).toBe(false);
    expect(
      isMkbwUnlistedCardShown({ connected: true, support: 'ae64-unlisted', info: null, version: null }),
    ).toBe(true);
  });

  it('isMkbwNotReleased is true for the real shipped denylist under MODE=test', () => {
    // With WRITE_DENYLIST: [], isMkbwNotReleased is false:
    expect(isMkbwNotReleased(null, null)).toBe(false);

    mockDenylist.push(...realDenylist.value);
    try {
      expect(isMkbwNotReleased(null, null)).toBe(true);
      expect(
        isMkbwNotReleased('00f00001', { main: 1, sub: 2, hardware: 0, software: 0 }),
      ).toBe(true);
      expect(
        isMkbwUiShown({
          connected: true,
          support: 'generic',
          info: { boardIdHex: '00f00001' },
          version: { main: 1, sub: 2, hardware: 0, software: 0 },
        }),
      ).toBe(false);
      expect(
        isMkbwUnlistedCardShown({
          connected: true,
          support: 'ae64-unlisted',
          info: { boardIdHex: '00aa0001' },
          version: { main: 1, sub: 2, hardware: 0, software: 0 },
        }),
      ).toBe(false);
    } finally {
      mockDenylist.length = 0;
    }
  });
});

describe('MkbwPageLine', () => {
  it('renders nothing on AE64 demo connection and never creates the mkbw store', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');

    const { wrapper } = await mountPageLine('perf');
    expect(wrapper.find('[data-testid="mkbw-page-line-perf"]').exists()).toBe(false);
    expect('mkbw' in pinia.state.value).toBe(false);
  });

  it('renders nothing when canWrite(kind) is true', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.takeOptInBackup();
    const res = mkbw.enableWrites();
    expect(res.ok, res.reason).toBe(true);
    expect(device.canWrite('perf')).toBe(true);

    const { wrapper } = await mountPageLine('perf');
    expect(wrapper.find('[data-testid="mkbw-page-line-perf"]').exists()).toBe(false);
  });

  it('§2.4 step 5 (writes off, notRead only): shows readOnly + link to /settings?card=write in vi and en', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });

    const { wrapper } = await mountPageLine('perf');
    const line = wrapper.get('[data-testid="mkbw-page-line-perf"]');
    expect(line.classes()).not.toContain('mkbw-line--warn');
    expect(line.text()).toBe(`${t('mkbw.page.readOnly')} — ${t('mkbw.page.turnOnInSettings')}.`);

    const link = wrapper.get('[data-testid="mkbw-turn-on-link"]');
    expect(link.attributes('href')).toBe('/settings?card=write');

    setLocale('en');
    await flushPromises();
    expect(line.text()).toBe(`${t('mkbw.page.readOnly')} — ${t('mkbw.page.turnOnInSettings')}.`);
    expect(line.text()).toBe('Read only — turn on writes in Settings.');
  });

  it('§2.4 step 5 (writes off on godd, 6 profiles): shows unavailable with mkbw.feat.profiles and no link', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('godd', { latencyMs: 0 });

    const { wrapper } = await mountPageLine('perf');
    const line = wrapper.get('[data-testid="mkbw-page-line-perf"]');
    expect(line.classes()).toContain('mkbw-line--warn');
    expect(line.text()).toBe(
      t('mkbw.page.unavailable', { reason: t('mkbw.feat.profiles', { n: 6 }) }),
    );
    expect(wrapper.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);

    // On godd, rgbSleep is not profile-tagged so it still offers the turn-on link.
    const { wrapper: sleepWrapper } = await mountPageLine('rgbSleep');
    expect(sleepWrapper.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(true);
  });

  it('§2.4 step 1 (running restore): shows unavailable with mkbw.restore.running', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.takeOptInBackup();
    const res = mkbw.enableWrites();
    expect(res.ok, res.reason).toBe(true);

    const mock = device.transport as unknown as {
      exchange: (frame: Uint8Array, timeoutMs?: number) => Promise<Uint8Array>;
    };
    let releaseFirstFrame!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirstFrame = resolve;
    });
    const origExchange = mock.exchange.bind(mock);
    let gated = false;
    vi.spyOn(mock, 'exchange').mockImplementation(async (frame, timeoutMs) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      return origExchange(frame, timeoutMs);
    });

    const restorePromise = mkbw.restoreFromBaseline(0);
    await flushPromises();
    expect(mkbw.restoreRunning).toBe(true);

    const { wrapper } = await mountPageLine('perf');
    const line = wrapper.get('[data-testid="mkbw-page-line-perf"]');
    expect(line.classes()).toContain('mkbw-line--warn');
    expect(line.text()).toBe(
      t('mkbw.page.unavailable', { reason: t('mkbw.restore.running') }),
    );
    expect(wrapper.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);

    releaseFirstFrame();
    await restorePromise;
  });

  it('§2.4 step 2 (failed global check): shows unavailable with firstFailedGlobalCheck reason', async () => {
    removeLocks();
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });

    const { wrapper } = await mountPageLine('perf');
    const line = wrapper.get('[data-testid="mkbw-page-line-perf"]');
    expect(line.classes()).toContain('mkbw-line--warn');
    expect(line.text()).toBe(
      t('mkbw.page.unavailable', { reason: t('mkbw.e6.noLocks') }),
    );
    expect(wrapper.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
  });

  it('§2.4 step 3 (session stop): shows unavailable with mkbw.refusal.sessionStopped', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.takeOptInBackup();
    const res = mkbw.enableWrites();
    expect(res.ok, res.reason).toBe(true);

    const mock = device.transport as GenericMockTransport;
    const perf0 = await mock.getPerformance({ row: 1, col: 0 });
    const nextPress = perf0.normalPress === 1.5 ? 2.0 : 1.5;
    const nextPerf = { ...perf0, normalPress: nextPress, normalRelease: nextPress };
    sync.enqueue({
      key: 'perf:0:1,0',
      label: 'perf-edit',
      profile: 0,
      kind: 'perf',
      group: SAVE_GROUP.PERFORMANCE,
      targets: [{ target: 'perf:1,0', before: perf0 }],
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, nextPerf);
      },
      verify: async (t) => {
        const ok = perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), nextPerf);
        mock.setHardwareProfile(2);
        return ok;
      },
    });
    await expect(sync.flush()).rejects.toThrow();
    await flushPromises();
    expect(mkbw.sessionStop).not.toBeNull();

    const { wrapper } = await mountPageLine('perf');
    const line = wrapper.get('[data-testid="mkbw-page-line-perf"]');
    expect(line.classes()).toContain('mkbw-line--warn');
    expect(line.text()).toBe(
      t('mkbw.page.unavailable', { reason: t('mkbw.refusal.sessionStopped') }),
    );
    expect(wrapper.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
  });

  it('§2.4 step 4 (blocking journal): shows unavailable with mkbw.refusal.journalBlocking', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const sync = useSyncStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.takeOptInBackup();
    const res = mkbw.enableWrites();
    expect(res.ok, res.reason).toBe(true);

    const mock = device.transport as GenericMockTransport;
    const perf0 = await mock.getPerformance({ row: 1, col: 0 });
    const nextPress = perf0.normalPress === 1.5 ? 2.0 : 1.5;
    const nextPerf = { ...perf0, normalPress: nextPress, normalRelease: nextPress };
    sync.enqueue({
      key: 'perf:0:1,0',
      label: 'perf-edit',
      profile: 0,
      kind: 'perf',
      group: SAVE_GROUP.PERFORMANCE,
      targets: [{ target: 'perf:1,0', before: perf0 }],
      write: async (t) => {
        await t.setPerformance({ row: 1, col: 0 }, nextPerf);
      },
      verify: async (t) => {
        const ok = perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), nextPerf);
        mock.setHardwareProfile(2);
        return ok;
      },
    });
    await expect(sync.flush()).rejects.toThrow();
    await flushPromises();
    expect(mkbw.sessionStop).not.toBeNull();

    // Reconnect: sessionStop clears, while the open journal entry remains blocking.
    await device.disconnect({ flush: false });
    await device.connectGenericMock('g60', { latencyMs: 0 });
    expect(mkbw.sessionStop).toBeNull();
    expect(mkbw.hasBlockingJournal).toBe(true);

    const { wrapper } = await mountPageLine('perf');
    const line = wrapper.get('[data-testid="mkbw-page-line-perf"]');
    expect(line.classes()).toContain('mkbw-line--warn');
    expect(line.text()).toBe(
      t('mkbw.page.unavailable', { reason: t('mkbw.refusal.journalBlocking', { k: mkbw.blockingTargetCount }) }),
    );
    expect(wrapper.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
  });

  it('§2.4 step 6 (writes on, canWrite false): shows unavailable with refusalReason(kind)', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0D 01' } });
    await mkbw.takeOptInBackup();
    const res = mkbw.enableWrites();
    expect(res.ok, res.reason).toBe(true);
    expect(device.canWrite('rgbSleep')).toBe(false);

    const { wrapper } = await mountPageLine('rgbSleep');
    const line = wrapper.get('[data-testid="mkbw-page-line-rgbSleep"]');
    expect(line.classes()).toContain('mkbw-line--warn');
    expect(line.text()).toBe(
      t('mkbw.page.unavailable', { reason: mkbw.refusalReason('rgbSleep') }),
    );
    expect(wrapper.find('[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
  });
});
