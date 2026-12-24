// Short-texts (STX) guard suite: banned phrases across vi/en/zh dictionaries and
// template rules for GenericWriteCard, ViewModeBanner and MkbwPageLine.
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

import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import MkbwPageLine from '../src/components/shell/MkbwPageLine.vue';
import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import { setLocale } from '../src/i18n/locale';
import { en as enDict } from '../src/i18n/en';
import { t, vi as viDict } from '../src/i18n/vi';
import { zh as zhDict } from '../src/i18n/zh';
import {
  FAMILY,
  GenericMockTransport,
  MockTransport,
  PRODUCT_ID_MAX,
  TransportTimeoutError,
  VENDOR_ID,
  createGenericMock,
} from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { ALL_WRITE_KINDS, MKBW_RECORD_PREFIX, keyboardKeyFor, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { installLocks, removeLocks } from './fake-locks';
import { FakeHidDevice, installFakeHid, removeFakeHid } from './fw-hid';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

const LOCALES = ['vi', 'en'] as const;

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

function holdNextAutoRead(mock: GenericMockTransport): () => void {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const orig = mock.getLayoutStyle.bind(mock);
  vi.spyOn(mock, 'getLayoutStyle').mockImplementationOnce(async (row) => {
    await gate;
    return orig(row);
  });
  return release;
}

async function mountWithRouter(
  component: Parameters<typeof mount>[0],
  path = '/settings',
  props?: Record<string, unknown>,
): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(path);
  await router.isReady();
  const w = mount(component, {
    props,
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return { w, router };
}

function normalisedBannerTextWithoutLink(w: VueWrapper): string {
  const clone = w.get('.vmb__text').element.cloneNode(true) as HTMLElement;
  for (const el of clone.querySelectorAll('a, button')) el.remove();
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function resetTestEnv() {
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
  pinia = createPinia();
  setActivePinia(pinia);
  setLocale('vi');
  localStorage.clear();
  installLocks();
}

// ================================================================== 1. Banned phrases (vi, en, zh)

describe('short-texts: banned phrases in vi, en and zh dictionaries', () => {
  const HIDDEN_PREFIXES = ['fw.', 'gp.', 'labs.firmware'] as const;

  const DICTIONARIES: readonly {
    lang: 'vi' | 'en' | 'zh';
    dict: Record<string, string>;
    banned: readonly string[];
  }[] = [
    {
      lang: 'vi',
      dict: viDict as unknown as Record<string, string>,
      banned: [
        'không gửi',
        'không ghi gì',
        'không ghi vào',
        'không bị đụng tới',
        'danh sách được phép ghi',
        'đọc lại để kiểm tra',
        'ứng dụng không bao giờ',
      ],
    },
    {
      lang: 'en',
      dict: enDict as unknown as Record<string, string>,
      banned: [
        'write allowlist',
        'nothing is written',
        'nothing is sent',
        'not uploaded',
        'never writes',
        'reads back',
        'is not touched',
      ],
    },
    {
      lang: 'zh',
      dict: zhDict as unknown as Record<string, string>,
      banned: [
        '写入白名单',
        '不写入键盘',
        '不会向键盘发送',
        '不会上传',
        '从不写入',
        '不会触碰键盘',
      ],
    },
  ];

  it.each(DICTIONARIES)('$lang dictionary has > 2000 keys and contains no banned phrases outside hidden UI', ({ lang, dict, banned }) => {
    const entries = Object.entries(dict);
    expect(entries.length, `${lang} dictionary key count`).toBeGreaterThan(2000);

    const hits: string[] = [];
    for (const [key, value] of entries) {
      if (HIDDEN_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
      const lower = value.toLowerCase();
      for (const phrase of banned) {
        if (lower.includes(phrase.toLowerCase())) {
          hits.push(`${lang} | ${key} | ${phrase}`);
        }
      }
    }
    expect(hits, hits.join('\n')).toEqual([]);
  });
});

// ================================================================== 2-4. Component rules (vi and en)

describe('short-texts: GenericWriteCard, ViewModeBanner and MkbwPageLine', () => {
  beforeEach(() => {
    fastShortTimers();
    installLocks();
    restorePoll = pauseProfilePoll();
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
    try {
      const device = useDeviceStore();
      if (device.transport) await device.disconnect({ flush: false });
    } catch {
      // ignore
    }
    removeFakeHid();
    restorePoll?.();
    restorePoll = null;
    removeLocks();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    setLocale('vi');
  });

  // ------------------------------------------------------------------ 2. GenericWriteCard

  describe('GenericWriteCard', () => {
    it.each(LOCALES)('(%s) all features ok -> no mkbw-feature-checks, no featuresHeading text, no empty section', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const mkbw = useMkbwStore();
      await waitForAutoWrites(mkbw);

      expect(mkbw.allGlobalChecksPass).toBe(true);
      expect(ALL_WRITE_KINDS.every((k) => mkbw.featureChecks[k].ok)).toBe(true);

      const { w } = await mountWithRouter(GenericWriteCard, '/settings');
      expect(w.find('[data-testid="mkbw-global-checks"]').exists()).toBe(false);
      expect(w.find('[data-testid="mkbw-feature-checks"]').exists()).toBe(false);
      expect(w.text()).not.toContain(t('mkbw.card.featuresHeading'));
      for (const sec of w.findAll('section')) {
        expect(sec.text().trim().length, 'empty section in GenericWriteCard').toBeGreaterThan(0);
      }
    });

    it.each(LOCALES)('(%s) while facts are being read (every row notRead) -> no feature list, no featuresHeading, no empty section', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const releaseRead = holdNextAutoRead(device.transport as GenericMockTransport);
      const mkbw = useMkbwStore();
      const { w } = await mountWithRouter(GenericWriteCard, '/settings');

      try {
        expect(mkbw.allGlobalChecksPass).toBe(true);
        for (const k of ALL_WRITE_KINDS) {
          expect(mkbw.featureChecks[k].ok).toBe(false);
          expect(mkbw.featureChecks[k].reason).toBe(t('mkbw.feat.notRead'));
        }
        expect(w.find('[data-testid="mkbw-feature-checks"]').exists()).toBe(false);
        expect(w.text()).not.toContain(t('mkbw.card.featuresHeading'));
        for (const sec of w.findAll('section')) {
          expect(sec.text().trim().length, 'empty section while reading').toBeGreaterThan(0);
        }
      } finally {
        releaseRead();
        await waitForAutoWrites(mkbw);
      }
    });

    it.each(LOCALES)('(%s) exactly one feature off -> heading once, one row with kind name and raw reason (no Not passed / Chưa đạt prefix)', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0D 01' } });
      const mkbw = useMkbwStore();
      await waitForAutoWrites(mkbw);

      const offKinds = ALL_WRITE_KINDS.filter((k) => !mkbw.featureChecks[k].ok);
      expect(offKinds).toEqual(['rgbSleep']);

      const { w } = await mountWithRouter(GenericWriteCard, '/settings');
      const heading = t('mkbw.card.featuresHeading');
      expect(w.text().split(heading).length - 1).toBe(1);

      const rows = w.findAll('[data-testid="mkbw-feature-checks"] li');
      expect(rows).toHaveLength(1);
      expect(rows[0].attributes('data-feature')).toBe('rgbSleep');
      const expectedReason = t('mkbw.feat.noEcho', { cmd: '02 0D 01' });
      expect(rows[0].get('.mkbw-checks__name').text()).toBe(t('mkbw.kind.rgbSleep'));
      expect(rows[0].get('.mkbw-checks__state').text()).toBe(expectedReason);
      expect(rows[0].text()).not.toContain('Not passed');
      expect(rows[0].text()).not.toContain('Chưa đạt');
    });

    it.each(LOCALES)('(%s) profile change with the read held -> no rows for data still being read; a feature that is really off stays', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      for (const offRgb of [false, true]) {
        await device.connectGenericMock('g60', { latencyMs: 0, quirks: offRgb ? { noEchoOn: '02 0D 01' } : {} });
        await waitForAutoWrites(mkbw);
        const { w } = await mountWithRouter(GenericWriteCard, '/settings');
        const mock = device.transport as GenericMockTransport;
        const releaseRead = holdNextAutoRead(mock);
        try {
          mock.setHardwareProfile(1);
          await device.profileChangedOnKeyboard(1);
          await nextTick();
          expect(mkbw.backupReading).toBe(true);
          expect(ALL_WRITE_KINDS.filter((k) => mkbw.featureChecks[k].reason === t('mkbw.feat.notRead'))).toHaveLength(ALL_WRITE_KINDS.length - 1);

          const rows = w.findAll('[data-testid="mkbw-feature-checks"] li');
          expect(rows.map((r) => r.attributes('data-feature'))).toEqual(offRgb ? ['rgbSleep'] : []);
          expect(w.text().includes(t('mkbw.card.featuresHeading'))).toBe(offRgb);
          expect(w.text()).not.toContain(t('mkbw.feat.notRead'));
        } finally {
          releaseRead();
          await mkbw.waitForFactsRead();
        }
        w.unmount();
        mounted.splice(mounted.indexOf(w), 1);
        await device.disconnect({ flush: false });
      }
    });

    it.each(LOCALES)('(%s) global check fails (E5) while a feature is off too -> reason appears once in card text, no feature list', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0D 01' } });
      const mkbw = useMkbwStore();
      await waitForAutoWrites(mkbw);

      expect(mkbw.featureChecks.rgbSleep.ok).toBe(false);
      expect(mkbw.featureChecks.rgbSleep.reason).toBe(t('mkbw.feat.noEcho', { cmd: '02 0D 01' }));

      const { w } = await mountWithRouter(GenericWriteCard, '/settings');
      expect(w.find('[data-testid="mkbw-feature-checks"]').exists()).toBe(true);

      const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
      mkbw.refresh();
      await nextTick();
      setSpy.mockRestore();

      expect(mkbw.allGlobalChecksPass).toBe(false);
      expect(mkbw.firstFailedGlobalCheck?.id).toBe('E5');
      expect(mkbw.featureChecks.rgbSleep.ok).toBe(false);
      const reason = mkbw.firstFailedGlobalCheck!.reason!;
      expect(reason).toBe(t('mkbw.e5.noStorage'));
      expect(w.get('[data-testid="mkbw-status"]').text()).toContain(reason);
      expect(w.text().split(reason).length - 1).toBe(1);
      expect(w.find('[data-testid="mkbw-feature-checks"]').exists()).toBe(false);
      expect(w.text()).not.toContain(t('mkbw.card.featuresHeading'));
    });

    it.each(LOCALES)('(%s) each of E2, E4, E5, E6 failing puts firstFailedGlobalCheck.reason in mkbw-status', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      const { w } = await mountWithRouter(GenericWriteCard, '/settings');

      // E2: protocol 1.4
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { protocol: '1.4.0.0' } });
      const mkbw = useMkbwStore();
      await flushPromises();
      await nextTick();
      expect(mkbw.firstFailedGlobalCheck?.id).toBe('E2');
      expect(w.get('[data-testid="mkbw-status"]').text()).toContain(mkbw.firstFailedGlobalCheck!.reason!);

      // E4: gmiss (missing layout rows)
      await device.disconnect({ flush: false });
      await device.connectGenericMock('gmiss', { latencyMs: 0 });
      await flushPromises();
      await nextTick();
      expect(mkbw.firstFailedGlobalCheck?.id).toBe('E4');
      expect(w.get('[data-testid="mkbw-status"]').text()).toContain(mkbw.firstFailedGlobalCheck!.reason!);

      // E6: no Web Locks
      removeLocks();
      await device.disconnect({ flush: false });
      await device.connectGenericMock('g60', { latencyMs: 0 });
      await flushPromises();
      await nextTick();
      expect(mkbw.firstFailedGlobalCheck?.id).toBe('E6');
      expect(w.get('[data-testid="mkbw-status"]').text()).toContain(mkbw.firstFailedGlobalCheck!.reason!);
      installLocks();

      // E5: localStorage blocked
      const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
      mkbw.refresh();
      await nextTick();
      expect(mkbw.firstFailedGlobalCheck?.id).toBe('E5');
      expect(w.get('[data-testid="mkbw-status"]').text()).toContain(mkbw.firstFailedGlobalCheck!.reason!);
      setSpy.mockRestore();
    });

    it.each(['vi', 'en', 'zh'] as const)('(%s) restore result: nothing to change has its own sentence, one value is counted; toast and card say the same', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      await waitForAutoWrites(mkbw);
      const { w } = await mountWithRouter(GenericWriteCard, '/settings');
      const mock = device.transport as GenericMockTransport;
      const sleep = await mock.getRgbSleep();

      for (const [n, expected] of [[0, t('mkbw.restore.nothing')], [1, t('mkbw.restore.done', { n: 1 })]] as const) {
        if (n === 1) {
          const minutes = sleep === 15 ? 16 : 15;
          const sync = useSyncStore();
          sync.enqueue({
            key: 'settings:rgbSleep', kind: 'rgbSleep', atOnce: true, label: 'RGB sleep',
            targets: [{ target: 'rgbSleep', before: sleep }],
            write: async (tr) => { await tr.setRgbSleep(minutes); },
            verify: async (tr) => (await tr.getRgbSleep()) === minutes,
          });
          await sync.flush();
          expect(await mock.getRgbSleep()).toBe(minutes);
        }
        useToast().items.value.splice(0);
        await w.get('[data-testid="mkbw-restore-baseline"]').trigger('click');
        await vi.waitFor(() => expect(w.find('[data-testid="mkbw-restore-result"]').exists() && !mkbw.restoreRunning).toBe(true), { timeout: 15000 });
        await vi.waitFor(() => expect(w.get('[data-testid="mkbw-restore-result"]').text()).toBe(expected), { timeout: 5000 });
        expect(useToast().items.value.map((i) => i.text)).toContain(expected);
      }
      expect(await mock.getRgbSleep()).toBe(sleep);
      expect(t('mkbw.restore.nothing')).not.toMatch(/0/);
    });

    it.each(LOCALES)('(%s) unlisted AE64 card title is mkbw.banner.pausedTitle', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      const app = new MockTransport({ seed: 'max' });
      const bus = app.fwMock as { unplug: (t: unknown) => void };
      bus.unplug(app);
      const hid = installFakeHid(bus as never);
      const unlisted = new MockTransport({ seed: 'max', latencyMs: 0 });
      const origHandle = unlisted.handle.bind(unlisted);
      unlisted.handle = (req: number[]) => {
        const r = origHandle(req);
        if (req[0] === 0x01 && req[1] === 0x02) {
          r[4] = 0x00; r[5] = 0x30; r[6] = 0x00; r[7] = 0xab;
        }
        return r;
      };
      const dev = new FakeHidDevice(hid, unlisted, {
        vendorId: VENDOR_ID,
        productId: PRODUCT_ID_MAX,
        productName: 'AE64 Unlisted',
      });
      hid.strays.push(dev);
      hid.next = () => [dev];
      await device.connect();
      await flushPromises();

      const { w } = await mountWithRouter(GenericWriteCard, '/settings');
      expect(t('mkbw.banner.pausedTitle')).not.toBe(t('mkbw.card.title'));
      expect(w.get('[data-testid="mkbw-unlisted-card"] [data-testid="mkbw-card-heading"]').text()).toBe(
        t('mkbw.banner.pausedTitle'),
      );
    });
  });

  describe('stop state', () => {
    const LANGS = ['vi', 'en', 'zh'] as const;
    const SERIAL = '333333333333333333333333';
    const count = (w: VueWrapper, text: string) => w.text().split(text).length - 1;
    const buttons = (w: VueWrapper, label: string) => w.findAll('button').filter((b) => b.text() === label).length;

    async function seed(rec: Partial<MkbwRecord>): Promise<string> {
      const probe = createGenericMock('g60', { latencyMs: 0, quirks: { serial: SERIAL } });
      const info = await probe.getDeviceInfo();
      const storageKey = `${MKBW_RECORD_PREFIX}${keyboardKeyFor(info.boardIdHex, info.serialHex).key}`;
      const full: MkbwRecord = {
        v: 1, rulesVersion: 0, optIn: null, stop: null, journal: [], baselines: {}, timeouts: {},
        noserialUnchecked: {}, noserialOpen: {}, ...rec,
      };
      localStorage.setItem(storageKey, JSON.stringify(full));
      return storageKey;
    }

    function stopRecord(result: 'mismatch' | 'timeout', reason: string): MkbwRecord['stop'] {
      return {
        at: '2026-12-24T10:00:00.000Z', build: '0.8.1', kind: 'board', reason,
        job: { kind: 'rgbSleep', targets: [{ target: 'rgbSleep', before: 5 }] },
        frames: { t: 1, kind: 'rgbSleep', target: 'rgbSleep', written: ['02 0D 02'], readBack: [], result },
      };
    }

    async function connectSeeded() {
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: SERIAL } });
      await mkbw.waitForFactsRead();
      await flushPromises();
      return { device, mkbw };
    }

    it.each([
      ['mismatch', 'Mock 60 trả về giá trị khác giá trị vừa ghi (Thời gian tắt đèn RGB khi rảnh). Đã dừng ghi.'],
      ['mismatch', 'Mock 60 chưa nhận đúng “Thời gian tắt đèn RGB khi rảnh”. Đã dừng ghi.'],
      ['timeout', 'Bàn phím lại không trả lời khi ghi Thời gian tắt đèn RGB khi rảnh. Đã dừng ghi.'],
    ] as const)('a board stop saved in Vietnamese (%s: %s) shows in the language of the new page, once; the record stays as it was', async (result, saved) => {
      const storageKey = await seed({ stop: stopRecord(result, saved) });
      const before = JSON.parse(localStorage.getItem(storageKey)!).stop;
      const { device, mkbw } = await connectSeeded();
      const { w: card } = await mountWithRouter(GenericWriteCard, '/settings');
      const { w: banner } = await mountWithRouter(ViewModeBanner, '/overview');
      for (const loc of LANGS) {
        setLocale(loc);
        await nextTick();
        const what = t('mkbw.kind.rgbSleep');
        const sentence = result === 'timeout'
          ? t('mkbw.stop.timeoutAgainToast', { what })
          : t('mkbw.stop.boardToast', { name: device.displayName, what });
        expect(mkbw.boardStop?.reason, loc).toBe(sentence);
        expect(mkbw.globalChecks.find((c) => c.id === 'E7')!.reason, loc).toBe(sentence);
        expect(normalisedBannerTextWithoutLink(banner), loc).toBe(`${t('mkbw.banner.boardStopTitle')} — ${sentence}`);
        expect(card.get('[data-testid="mkbw-status"]').text(), loc).toBe(sentence);
        expect(count(card, sentence), loc).toBe(1);
        const report = mkbw.buildWriteReport().payload.stop!;
        expect(report.reason, loc).toBe(sentence);
        expect({ ...report, reason: saved }, loc).toEqual(before);
      }
      expect(JSON.parse(localStorage.getItem(storageKey)!).stop).toEqual(before);
    });

    it.each(LANGS)('(%s) session stop: the status line has the full reason, the panel does not repeat it', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      await waitForAutoWrites(mkbw);
      const { w } = await mountWithRouter(GenericWriteCard, '/settings');
      const reason = t('mkbw.stop.timeoutSessionToast', { name: device.displayName, what: t('mkbw.kind.perf') });
      mkbw.sessionStop = { at: '2026-12-25T00:00:00.000Z', kind: 'timeout', reason };
      await nextTick();
      expect(w.find('[data-testid="mkbw-recovery-panel"]').exists()).toBe(true);
      expect(w.get('[data-testid="mkbw-status"]').text()).toBe(reason);
      expect(count(w, reason)).toBe(1);
      expect(w.text()).not.toContain(t('mkbw.refusal.sessionStopped'));
    });

    it('another check in the status line: the panel still gives the stop reason', async () => {
      await seed({ stop: stopRecord('mismatch', 'x') });
      const { mkbw } = await connectSeeded();
      vi.spyOn(mkbw, 'firstFailedGlobalCheck', 'get').mockReturnValue({ id: 'E6', ok: false, reason: t('mkbw.e6.noLocks') } as never);
      const { w } = await mountWithRouter(GenericWriteCard, '/settings');
      expect(w.get('[data-testid="mkbw-status"]').text()).toBe(t('mkbw.e6.noLocks'));
      expect(w.get('[data-testid="mkbw-stop-reason"]').text()).toBe(mkbw.boardStop!.reason);
    });

    it.each(LOCALES)('(%s) "save report" and "back up again" are there exactly once in every state that offers them', async (loc) => {
      setLocale(loc);
      const journal: MkbwRecord['journal'] = [{
        id: 'aa:1', profile: null, kind: 'rgbSleep', applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 55 }], state: 'stray',
      }];
      const states: [string, Partial<MkbwRecord>, string, string][] = [
        ['normal', {}, 'mkbw-save-report', 'mkbw-rebackup'],
        ['board stop', { stop: stopRecord('mismatch', 'x') }, 'mkbw-stop-report', 'mkbw-rebackup'],
        ['value differs', { journal }, 'mkbw-stop-report', 'mkbw-keep-rebackup'],
        ['board stop, value differs', { stop: stopRecord('mismatch', 'x'), journal }, 'mkbw-stop-report', 'mkbw-keep-rebackup'],
      ];
      for (const [name, rec, reportId, rebackupId] of states) {
        resetTestEnv();
        setLocale(loc);
        // A first connection stores the backup; the state is seeded on top of its record.
        await seed({});
        const first = await connectSeeded();
        const storageKey = `${MKBW_RECORD_PREFIX}${first.mkbw.activeKbKey!}`;
        const stored = JSON.parse(localStorage.getItem(storageKey)!) as MkbwRecord;
        expect(Object.keys(stored.baselines), name).toEqual(['0']);
        await first.device.disconnect({ flush: false });
        localStorage.setItem(storageKey, JSON.stringify({ ...stored, ...rec }));
        pinia = createPinia();
        setActivePinia(pinia);
        const { device } = await connectSeeded();
        const { w } = await mountWithRouter(GenericWriteCard, '/settings');
        expect(buttons(w, t('mkbw.report.save')), name).toBe(1);
        expect(buttons(w, t('mkbw.backup.again')), name).toBe(1);
        expect(w.find(`[data-testid="${reportId}"]`).exists(), name).toBe(true);
        expect(w.find(`[data-testid="${rebackupId}"]`).exists(), name).toBe(true);
        await device.disconnect({ flush: false });
      }
    });
  });

  // ------------------------------------------------------------------ 3. ViewModeBanner

  describe('ViewModeBanner', () => {
    it.each(LOCALES)('(%s) offFail, readFailed and blocked with real reasons show exact title + reason', async (loc) => {
      // 1. offFail (E6 no locks)
      removeLocks();
      setLocale(loc);
      const device = useDeviceStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const mkbw = useMkbwStore();
      const { w } = await mountWithRouter(ViewModeBanner, '/overview');

      expect(w.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('offFail');
      expect(normalisedBannerTextWithoutLink(w)).toBe(
        `${t('mkbw.banner.viewTitle')} — ${mkbw.firstFailedGlobalCheck!.reason!}`,
      );

      // 2. readFailed (timeout reading layout during connect backup read)
      await device.disconnect({ flush: false });
      resetTestEnv();
      setLocale(loc);
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      const { w: w2 } = await mountWithRouter(ViewModeBanner, '/overview');
      const mock2 = createGenericMock('g60', { latencyMs: 0 });
      const origLayout = mock2.getLayoutStyle.bind(mock2);
      vi.spyOn(mock2, 'getLayoutStyle').mockImplementation(async (row) => {
        if (d2.status === 'connected') throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, row]);
        return origLayout(row);
      });
      await d2.adoptFromFirmware(mock2, true);
      await m2.waitForFactsRead();
      await flushPromises();
      await nextTick();

      expect(w2.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
      expect(m2.factsReadError).toBe(t('mkbw.facts.readFailed', { error: t('mkbw.readWhy.timeout') }));
      expect(normalisedBannerTextWithoutLink(w2)).toBe(
        `${t('mkbw.banner.viewTitle')} — ${m2.factsReadError!}`,
      );
      await d2.disconnect({ flush: false });

      // 3. blocked with a real reason (dirty pageMap -> mkbw.storage.stopSaveFailed)
      resetTestEnv();
      setLocale(loc);
      const serial = '0000000000000000';
      const probe = createGenericMock('g60', { latencyMs: 0, quirks: { serial } });
      const info = await probe.getDeviceInfo();
      const { key } = keyboardKeyFor(info.boardIdHex, info.serialHex);
      const storageKey = `${MKBW_RECORD_PREFIX}${key}`;
      const seeded: MkbwRecord = {
        v: 1, rulesVersion: 0, optIn: null, stop: null, journal: [], baselines: {}, timeouts: {},
        noserialUnchecked: {}, noserialOpen: { 'stale-conn': 1 },
      };
      localStorage.setItem(storageKey, JSON.stringify(seeded));
      const origSetItem = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === storageKey) throw new DOMException('quota', 'QuotaExceededError');
        return origSetItem.call(this, k, v);
      });

      const d3 = useDeviceStore();
      const m3 = useMkbwStore();
      const { w: w3 } = await mountWithRouter(ViewModeBanner, '/overview');
      await d3.adoptFromFirmware(createGenericMock('g60', { latencyMs: 0, quirks: { serial } }), true);
      await m3.waitForFactsRead();
      await flushPromises();
      await nextTick();

      expect(w3.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('blocked');
      expect(m3.refusalReason()).toBe(t('mkbw.storage.stopSaveFailed'));
      expect(normalisedBannerTextWithoutLink(w3)).toBe(
        `${t('mkbw.banner.viewTitle')} — ${t('mkbw.storage.stopSaveFailed')}`,
      );
      await d3.disconnect({ flush: false });
    });

    it.each(LOCALES)('(%s) blocked with refusal.blocked and offFail/readFailed with empty reason show mkbw.auto.notOn and never refusal.blocked', async (loc) => {
      // 1. blocked with mkbw.refusal.blocked
      setLocale(loc);
      const d1 = useDeviceStore();
      const m1 = useMkbwStore();
      const { w: w1 } = await mountWithRouter(ViewModeBanner, '/overview');
      const mock1 = createGenericMock('g60', { latencyMs: 0 });
      vi.spyOn(mock1, 'grantGenericWrites').mockImplementationOnce(() => {
        throw new Error('grant refused once');
      });
      await d1.adoptFromFirmware(mock1, true);
      await m1.waitForFactsRead();
      await flushPromises();
      await nextTick();

      expect(w1.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('blocked');
      expect(m1.refusalReason()).toBe(t('mkbw.refusal.blocked'));
      expect(normalisedBannerTextWithoutLink(w1)).toBe(
        `${t('mkbw.banner.viewTitle')} — ${t('mkbw.auto.notOn')}`,
      );
      expect(w1.text()).not.toContain(t('mkbw.refusal.blocked'));
      await d1.disconnect({ flush: false });

      // 2. offFail with empty reason
      resetTestEnv();
      removeLocks();
      setLocale(loc);
      const d2 = useDeviceStore();
      await d2.connectGenericMock('g60', { latencyMs: 0 });
      const m2 = useMkbwStore();
      expect(m2.allGlobalChecksPass).toBe(false);
      vi.spyOn(m2, 'firstFailedGlobalCheck', 'get').mockReturnValue({ id: 'E6', ok: false, reason: '' });
      const { w: w2 } = await mountWithRouter(ViewModeBanner, '/overview');

      expect(w2.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('offFail');
      expect(normalisedBannerTextWithoutLink(w2)).toBe(
        `${t('mkbw.banner.viewTitle')} — ${t('mkbw.auto.notOn')}`,
      );
      expect(w2.text()).not.toContain(t('mkbw.refusal.blocked'));
      await d2.disconnect({ flush: false });

      // 3. readFailed with empty reason (C3-R1 active profileReadFailed with empty factsReadError)
      resetTestEnv();
      setLocale(loc);
      const d3 = useDeviceStore();
      const m3 = useMkbwStore();
      await d3.connectGenericMock('g60', { latencyMs: 0 });
      await waitForAutoWrites(m3);
      const mock3 = d3.transport as GenericMockTransport;
      mock3.setHardwareProfile(1);
      await d3.profileChangedOnKeyboard(1);
      await m3.waitForFactsRead();
      await flushPromises();
      mock3.setHardwareProfile(0);
      await d3.profileChangedOnKeyboard(0);
      await m3.waitForFactsRead();
      await flushPromises();

      const origLayout3 = mock3.getLayoutStyle.bind(mock3);
      vi.spyOn(mock3, 'getLayoutStyle').mockImplementation(async (row) => {
        if (row === 2) throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, 2]);
        return origLayout3(row);
      });
      mock3.setHardwareProfile(1);
      await d3.profileChangedOnKeyboard(1);
      await m3.waitForFactsRead();
      await flushPromises();

      expect(m3.writesActive).toBe(true);
      expect(m3.profileReadFailed).toBe(true);
      m3.factsReadError = '';
      await nextTick();
      expect(m3.profileReadFailed).toBe(true);
      expect(m3.factsReadError).toBe('');

      const { w: w3 } = await mountWithRouter(ViewModeBanner, '/overview');
      expect(w3.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
      expect(normalisedBannerTextWithoutLink(w3)).toBe(
        `${t('mkbw.banner.viewTitle')} — ${t('mkbw.auto.notOn')}`,
      );
      expect(w3.text()).not.toContain(t('mkbw.refusal.blocked'));
      await d3.disconnect({ flush: false });
    });
  });

  describe('ViewModeBanner download link', () => {
    it.each(LOCALES)('(%s) only while writes are on and the backup is memory-only; the announcement has the text only', async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const { w, router } = await mountWithRouter(ViewModeBanner, '/overview');
      const state = () => w.get('[data-testid="view-mode-banner"]').attributes('data-banner-state');
      const link = () => w.find('[data-testid="view-mode-download"]');

      await device.connectGenericMock('g60', { latencyMs: 0 });
      await waitForAutoWrites(mkbw);
      await nextTick();
      expect(state()).toBe('on');
      expect(mkbw.activeNoSerial).toBe(false);
      expect(link().exists()).toBe(false);
      await device.disconnect({ flush: false });

      await device.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: '0000000000000000' } });
      await waitForAutoWrites(mkbw);
      await nextTick();
      expect(state()).toBe('on');
      expect(mkbw.activeNoSerial).toBe(true);
      expect(link().text()).toBe(t('swl.downloadBackup'));
      const body = `${t('mkbw.banner.onBody', { name: device.displayName })} ${t('mkbw.noserial.memoryOnly')}`;
      expect(normalisedBannerTextWithoutLink(w)).toBe(`${t('mkbw.banner.onTitle')} — ${body}`);
      expect(w.get('[data-testid="view-mode-announce"]').text()).toBe(
        t('mkbw.banner.announce', { title: t('mkbw.banner.onTitle'), body }),
      );

      mkbw.sessionStop = { at: '2026-12-25T00:00:00.000Z', kind: 'timeout', reason: 'stop' };
      await nextTick();
      expect(state()).toBe('sessionStop');
      expect(link().exists()).toBe(false);
      mkbw.sessionStop = null;
      await nextTick();

      await link().trigger('click');
      await flushPromises();
      expect(router.currentRoute.value.path).toBe('/settings');
    });
  });

  // ------------------------------------------------------------------ 4. MkbwPageLine

  describe('MkbwPageLine', () => {
    it.each(LOCALES)('(%s) own feature reason uses mkbw.page.unavailable prefix; factsReadError, session stop, global check and refusal.blocked have no prefix', async (loc) => {
      // 1. Own feature reason -> mkbw.page.unavailable prefix
      setLocale(loc);
      const d1 = useDeviceStore();
      const m1 = useMkbwStore();
      await d1.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 0D 01' } });
      await waitForAutoWrites(m1);
      const { w: wOwn } = await mountWithRouter(MkbwPageLine, '/settings', { kind: 'rgbSleep' });
      const ownReason = t('mkbw.feat.noEcho', { cmd: '02 0D 01' });
      expect(m1.featureChecks.rgbSleep.reason).toBe(ownReason);
      expect(wOwn.get('[data-testid="mkbw-page-line-rgbSleep"]').text()).toBe(
        t('mkbw.page.unavailable', { reason: ownReason }),
      );
      await d1.disconnect({ flush: false });

      // 2. factsReadError -> verbatim, no prefix
      resetTestEnv();
      setLocale(loc);
      const d2 = useDeviceStore();
      const m2 = useMkbwStore();
      const mock2 = createGenericMock('g60', { latencyMs: 0 });
      const origLayout2 = mock2.getLayoutStyle.bind(mock2);
      vi.spyOn(mock2, 'getLayoutStyle').mockImplementation(async (row) => {
        if (d2.status === 'connected') throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, row]);
        return origLayout2(row);
      });
      await d2.adoptFromFirmware(mock2, true);
      await m2.waitForFactsRead();
      await flushPromises();
      const { w: wErr } = await mountWithRouter(MkbwPageLine, '/performance', { kind: 'perf' });
      const errReason = t('mkbw.facts.readFailed', { error: t('mkbw.readWhy.timeout') });
      expect(m2.factsReadError).toBe(errReason);
      expect(wErr.get('[data-testid="mkbw-page-line-perf"]').text()).toBe(errReason);
      await d2.disconnect({ flush: false });

      // 3. Session stop -> verbatim, no prefix
      resetTestEnv();
      setLocale(loc);
      const d3 = useDeviceStore();
      const m3 = useMkbwStore();
      await d3.connectGenericMock('g60', { latencyMs: 0 });
      await waitForAutoWrites(m3);
      (d3.transport as GenericMockTransport).endGenericWrites();
      m3.writesEnabled = false;
      m3.sessionStop = { at: '2026-12-24T00:00:00.000Z', kind: 'timeout', reason: 'stop' };
      await nextTick();
      const { w: wStop } = await mountWithRouter(MkbwPageLine, '/performance', { kind: 'perf' });
      expect(wStop.get('[data-testid="mkbw-page-line-perf"]').text()).toBe(t('mkbw.refusal.sessionStopped'));
      await d3.disconnect({ flush: false });

      // 4. Global check reason (E6) -> verbatim, no prefix
      resetTestEnv();
      removeLocks();
      setLocale(loc);
      const d4 = useDeviceStore();
      await d4.connectGenericMock('g60', { latencyMs: 0 });
      const { w: wGlobal } = await mountWithRouter(MkbwPageLine, '/performance', { kind: 'perf' });
      expect(wGlobal.get('[data-testid="mkbw-page-line-perf"]').text()).toBe(t('mkbw.e6.noLocks'));
      await d4.disconnect({ flush: false });

      // 5. refusal.blocked -> mkbw.auto.notOn, no prefix
      resetTestEnv();
      setLocale(loc);
      const d5 = useDeviceStore();
      const m5 = useMkbwStore();
      const mock5 = createGenericMock('g60', { latencyMs: 0 });
      vi.spyOn(mock5, 'grantGenericWrites').mockImplementationOnce(() => {
        throw new Error('grant refused once');
      });
      await d5.adoptFromFirmware(mock5, true);
      await m5.waitForFactsRead();
      await flushPromises();
      expect(m5.refusalReason('perf')).toBe(t('mkbw.refusal.blocked'));
      const { w: wBlocked } = await mountWithRouter(MkbwPageLine, '/performance', { kind: 'perf' });
      const blockedText = wBlocked.get('[data-testid="mkbw-page-line-perf"]').text();
      expect(blockedText).toBe(t('mkbw.auto.notOn'));
      expect(blockedText).not.toContain(t('mkbw.refusal.blocked'));
      await d5.disconnect({ flush: false });
    });
  });
});
