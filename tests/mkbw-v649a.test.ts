// DESIGN v6.49 gate fixes (F-G-1 through F-G-5): per-request raw reply capture, backup validation & grant gate,
// blockedBody deduplication, unwrapped MkbwSentenceError in runFactsRead, action-neutral mkbw.auto.reading,
// and locale-reactive message descriptors (including optional S2PB-5 validated MkbwStopRecord.reasonMsg).
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import MkbwPageLine from '../src/components/shell/MkbwPageLine.vue';
import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import { useToast } from '../src/components/ui/toast';
import { setLocale } from '../src/i18n/locale';
import { t as tr } from '../src/i18n/vi';
import { validateBackupFile } from '../src/lib/mkbwRestore';
import { captureRawReply } from '../src/lib/rawCapture';
import { FAMILY, GENERIC_ROWS, GenericMockTransport, SAVE_GROUP, TransportTimeoutError, createGenericMock } from '../src/protocol';
import { le16 } from '../src/protocol/codec';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { MKBW_BACKUP_PREFIX, MKBW_RECORD_PREFIX, keyboardKeyFor, perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { parseR148StoredRecord } from './helpers/r148RecordParser';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30000 });

const pinias = createPiniaTracker();
const mounted: VueWrapper[] = [];

function toHex63(bytes: ArrayLike<number>): string {
  return Array.from({ length: 63 }, (_, i) => bytes[i].toString(16).padStart(2, '0')).join(' ');
}

function storedBackupKeys(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(MKBW_BACKUP_PREFIX)) keys.push(k);
  }
  return keys;
}

/** Records the mock's own 63-byte `03 05 r` replies via frameLog inspection after reads finish. */
function expectedLayoutRowsFromLog(mock: GenericMockTransport): string[] {
  const byRow = new Map<number, string>();
  for (const entry of mock.frameLog) {
    if (
      entry.reply !== null
      && entry.req[0] === FAMILY.LAYOUT
      && entry.req[1] === 0x05
      && entry.reply.length >= 63
      && entry.reply[0] === FAMILY.LAYOUT
      && entry.reply[1] === 0x05
      && entry.reply[2] === entry.req[2]
    ) {
      byRow.set(entry.req[2], toHex63(entry.reply));
    }
  }
  return GENERIC_ROWS.map((r) => byRow.get(r)!);
}

/**
 * Reproduces the F-G-5 same-tick queue interleaving: whenever an outgoing backup read packet is sent
 * while connected, immediately queue a concurrent `04 01 01 00` perf read directly on the transport queue
 * so its `'out'` fires right after the backup frame's `'in'` before the async wrapper resumes.
 */
function attachConcurrentPerfTraffic(mock: GenericMockTransport, isActive: () => boolean) {
  const pending: Promise<unknown>[] = [];
  let interleaved = 0;
  const off = mock.onPacketRaw((dir, bytes) => {
    if (!isActive() || dir !== 'out') return;
    if (bytes[0] === FAMILY.LAYOUT && bytes[1] === 0x05) {
      interleaved++;
      pending.push(mock.getPerformance({ row: 1, col: 0 }).catch(() => undefined));
    }
  });
  return {
    get count() { return interleaved; },
    async finish() {
      off();
      await Promise.all(pending);
    },
  };
}

async function mountUi() {
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/settings');
  await router.isReady();
  const banner = mount(ViewModeBanner, { global: { plugins: [router] } });
  const card = mount(GenericWriteCard, { global: { plugins: [router] } });
  const pageLine = mount(MkbwPageLine, { props: { kind: 'perf' }, global: { plugins: [router] } });
  mounted.push(banner, card, pageLine);
  return { banner, card, pageLine };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

beforeEach(() => { fastShortTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

beforeEach(() => {
  localStorage.clear();
  setLocale('vi');
  installLocks();
  fakeProfilePollInterval();
  clearToasts();
  pinias.freshPinia();
});

afterEach(async () => {
  while (mounted.length) mounted.pop()!.unmount();
  await pinias.disconnectAll();
  removeLocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe('DESIGN v6.49 gate F-G-5: per-request raw capture & backup validation gate', () => {
  it('G5-1 (kills M2): auto-on backup on gmax with concurrent perf.load(true) and interleaved transport reads validates and is restorable', async () => {
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('gmax', { latencyMs: 0 });
    const traffic = attachConcurrentPerfTraffic(mock, () => device.status === 'connected');

    await device.adoptFromFirmware(mock, true);
    const loadP = perf.load(true);
    const { baseline, backupKey } = await waitForAutoWrites(mkbw);
    await traffic.finish();
    await loadP;

    expect(traffic.count).toBe(GENERIC_ROWS.length);
    expect(backupKey).not.toBeNull();
    const stored = JSON.parse(localStorage.getItem(backupKey!)!) as unknown;
    const checked = validateBackupFile(stored);
    expect(checked.ok, checked.ok ? '' : checked.field).toBe(true);
    expect(baseline.identity.layoutRowsHex).toEqual(expectedLayoutRowsFromLog(mock));
    expect(baseline.identity.layoutRowsHex.every((r) => r.length > 0)).toBe(true);
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBeNull();
  });

  it('G5-2: profile switch backup with concurrent perf.load(true) and interleaved reads validates and is restorable', async () => {
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });

    await device.adoptFromFirmware(mock, true);
    await waitForAutoWrites(mkbw);

    let armTraffic = true;
    const traffic = attachConcurrentPerfTraffic(mock, () => armTraffic);
    mock.setHardwareProfile(1);
    device.activeProfile = 1;
    const loadP = perf.load(true);
    await mkbw.waitForFactsRead();
    armTraffic = false;
    await traffic.finish();
    await loadP;

    expect(traffic.count).toBe(GENERIC_ROWS.length);
    expect(mkbw.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
    const b1 = mkbw.getBaseline(1);
    expect(b1).not.toBeNull();
    const checked = validateBackupFile(b1);
    expect(checked.ok, checked.ok ? '' : checked.field).toBe(true);
    expect(b1!.global.activeProfile).toBe(1);
    expect(b1!.identity.layoutRowsHex).toEqual(expectedLayoutRowsFromLog(mock));
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 1 })).toBeNull();
  });

  it('G5-3 (kills M1): empty or foreign captured raw bytes block grant, show readFailed with backupIncomplete, and store no baseline (serial and noserial)', async () => {
    // (a) Serial: getLayoutStyle(0) resolves without sending a packet -> empty raw capture.
    {
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const { banner } = await mountUi();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      const origLayout = mock.getLayoutStyle.bind(mock);
      let cachedRow0: Awaited<ReturnType<GenericMockTransport['getLayoutStyle']>> | null = null;
      vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
        if (device.status !== 'connected') {
          const res = await origLayout(row);
          if (row === 0) cachedRow0 = res;
          return res;
        }
        if (row === 0 && cachedRow0) return cachedRow0;
        return origLayout(row);
      });

      await device.adoptFromFirmware(mock, true);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();

      expect(mkbw.writesActive).toBe(false);
      expect(mock.hasGenericGrant).toBe(false);
      expect(mkbw.factsReadDone).toBe(false);
      expect(mkbw.factsReadError).toBe(tr('mkbw.facts.backupIncomplete'));
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
      expect(banner.get('.vmb__text').text()).toContain(tr('mkbw.facts.backupIncomplete'));
      expect(storedBackupKeys()).toEqual([]);
      expect(mkbw.getBaseline(0)).toBeNull();
      await device.disconnect({ flush: false });
    }

    // (b) Serial: reply to 03 05 00 echoes foreign row index 5.
    {
      while (mounted.length) mounted.pop()!.unmount();
      localStorage.clear();
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const { banner } = await mountUi();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      const foreignRow = new Array<number>(64).fill(0);
      foreignRow[0] = FAMILY.LAYOUT;
      foreignRow[1] = 0x05;
      foreignRow[2] = 5;
      mock.setReplyOverride((req) => (
        device.status === 'connected' && req[0] === FAMILY.LAYOUT && req[1] === 0x05 && req[2] === 0
          ? foreignRow
          : undefined
      ));

      await device.adoptFromFirmware(mock, true);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();

      expect(mkbw.writesActive).toBe(false);
      expect(mock.hasGenericGrant).toBe(false);
      expect(mkbw.factsReadError).toBe(tr('mkbw.facts.backupIncomplete'));
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');
      expect(banner.get('.vmb__text').text()).toContain(tr('mkbw.facts.backupIncomplete'));
      expect(storedBackupKeys()).toEqual([]);
      expect(mkbw.getBaseline(0)).toBeNull();
      await device.disconnect({ flush: false });
    }

    // (c) Noserial: empty raw capture stores no memory baseline and grants nothing.
    {
      while (mounted.length) mounted.pop()!.unmount();
      localStorage.clear();
      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const mock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: '0000000000000000' } });
      const origLayout = mock.getLayoutStyle.bind(mock);
      let cachedRow0: Awaited<ReturnType<GenericMockTransport['getLayoutStyle']>> | null = null;
      vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
        if (device.status !== 'connected') {
          const res = await origLayout(row);
          if (row === 0) cachedRow0 = res;
          return res;
        }
        if (row === 0 && cachedRow0) return cachedRow0;
        return origLayout(row);
      });

      await device.adoptFromFirmware(mock, true);
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.activeNoSerial).toBe(true);
      expect(mkbw.writesActive).toBe(false);
      expect(mock.hasGenericGrant).toBe(false);
      expect(mkbw.factsReadError).toBe(tr('mkbw.facts.backupIncomplete'));
      expect(storedBackupKeys()).toEqual([]);
      expect(mkbw.getBaseline(0)).toBeNull();
      await device.disconnect({ flush: false });
    }

    // (d) Grant gate (updated for F-G-6 item 2/7): a damaged stored baseline that cannot be replaced (setItem fails)
    // stays off with mkbw.storage.backupSaveFailed on both auto-on and retryFactsRead.
    {
      while (mounted.length) mounted.pop()!.unmount();
      localStorage.clear();
      pinias.freshPinia();
      const d0 = useDeviceStore();
      const m0 = useMkbwStore();
      await d0.connectGenericMock('g60', { latencyMs: 0 });
      const first = await waitForAutoWrites(m0);
      const damaged = JSON.parse(localStorage.getItem(first.backupKey!)!) as { identity: { layoutRowsHex: string[] } };
      damaged.identity.layoutRowsHex = ['', '', '', '', '', ''];
      localStorage.setItem(first.backupKey!, JSON.stringify(damaged));
      await d0.disconnect({ flush: false });

      const origSetItem = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k.startsWith(MKBW_BACKUP_PREFIX)) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        return origSetItem.call(this, k, v);
      });

      pinias.freshPinia();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const { banner } = await mountUi();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      await mkbw.waitForFactsRead();
      await flushPromises();

      expect(mkbw.writesActive).toBe(false);
      expect(mkbw.factsReadError).toBe(tr('mkbw.storage.backupSaveFailed'));
      expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('readFailed');

      expect(await mkbw.retryFactsRead()).toBe(false);
      expect(mkbw.writesActive).toBe(false);
      expect(mkbw.factsReadError).toBe(tr('mkbw.storage.backupSaveFailed'));
      vi.restoreAllMocks();
    }
  });

  it('G5-4: noserial auto-on with concurrent traffic stores a valid, restorable memory baseline only', async () => {
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: '0000000000000000' } });
    const traffic = attachConcurrentPerfTraffic(mock, () => device.status === 'connected');

    await device.adoptFromFirmware(mock, true);
    const loadP = perf.load(true);
    const { baseline, backupKey } = await waitForAutoWrites(mkbw);
    await traffic.finish();
    await loadP;

    expect(mkbw.activeNoSerial).toBe(true);
    expect(traffic.count).toBe(GENERIC_ROWS.length);
    expect(backupKey).toBeNull();
    expect(storedBackupKeys()).toEqual([]);
    const checked = validateBackupFile(baseline);
    expect(checked.ok, checked.ok ? '' : checked.field).toBe(true);
    expect(baseline.identity.layoutRowsHex).toEqual(expectedLayoutRowsFromLog(mock));
    expect(mkbw.restoreStartRefusal({ kind: 'baseline', profile: 0 })).toBeNull();
  });
});

describe('DESIGN v6.49 gate F-G-1..F-G-4: banner, error wrapping, refusal text, and locale switching', () => {
  it('F-G-1: blocked banner shows mkbw.auto.notOn for refusal.blocked without repeating it, and shows dirty-map stopSaveFailed verbatim', async () => {
    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { banner } = await mountUi();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    vi.spyOn(mock, 'grantGenericWrites').mockImplementationOnce(() => {
      throw new Error('grant refused once');
    });

    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();
    await flushPromises();
    await nextTick();

    for (const loc of ['en', 'vi'] as const) {
      setLocale(loc);
      await nextTick();
      const strip = banner.get('[data-testid="view-mode-banner"]');
      const text = strip.get('.vmb__text').text();
      const expectedBody = tr('mkbw.auto.notOn');
      expect(strip.attributes('data-banner-state'), loc).toBe('blocked');
      expect(text.replace(/\s+/g, ' ').trim(), loc).toBe(`${tr('mkbw.banner.viewTitle')} — ${expectedBody}`);
      expect(text, loc).not.toContain(tr('mkbw.refusal.blocked'));
    }

    // Dirty pageMap reason (not mkbw.refusal.blocked) shows the reason itself.
    await device.disconnect({ flush: false });
    while (mounted.length) mounted.pop()!.unmount();
    localStorage.clear();
    pinias.freshPinia();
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
    const d2 = useDeviceStore();
    const m2 = useMkbwStore();
    const ui2 = await mountUi();
    await d2.adoptFromFirmware(createGenericMock('g60', { latencyMs: 0, quirks: { serial } }), true);
    await m2.waitForFactsRead();
    await flushPromises();
    await nextTick();
    expect(ui2.banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('blocked');
    expect(ui2.banner.get('.vmb__text').text().replace(/\s+/g, ' ').trim()).toBe(
      `${tr('mkbw.banner.viewTitle')} — ${tr('mkbw.storage.stopSaveFailed')}`,
    );
  });

  it('F-G-2: backup setItem failure sets factsReadError to backupSaveFailed directly without wrapping in facts.readFailed (en and vi)', async () => {
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_BACKUP_PREFIX)) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const { banner } = await mountUi();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    for (const loc of ['en', 'vi'] as const) {
      setLocale(loc);
      await nextTick();
      expect(mkbw.factsReadError, loc).toBe(tr('mkbw.storage.backupSaveFailed'));
      const text = banner.get('.vmb__text').text();
      expect(text, loc).toContain(tr('mkbw.storage.backupSaveFailed'));
      expect(text, loc).not.toContain('could not be read');
      expect(text, loc).not.toContain('Không đọc được');
    }
  });

  it('F-G-3: profileSelect refused during auto-on read uses action-neutral mkbw.auto.reading while MkbwPageLine keeps mkbw.page.reading', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    const mock = createGenericMock('g60', { latencyMs: 0 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const origLayout = mock.getLayoutStyle.bind(mock);
    let held = false;
    vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
      if (!held && device.status === 'connected') {
        held = true;
        await gate;
      }
      return origLayout(row);
    });

    const { pageLine } = await mountUi();
    await device.adoptFromFirmware(mock, true);
    expect(mkbw.backupReading).toBe(true);

    for (const loc of ['en', 'vi'] as const) {
      setLocale(loc);
      await nextTick();
      clearToasts();
      const dropped: string[] = [];
      sync.enqueue({
        key: 'profile:select',
        kind: 'profileSelect',
        atOnce: true,
        label: 'Profile',
        targets: [{ target: 'profileSelect', before: 0 }],
        write: async (t) => { await t.setActiveProfile(1); },
        verify: async (t) => (await t.getActiveProfile()) === 1,
        onDrop: (why) => { dropped.push(why); },
      });

      const expectedRefusal = loc === 'en'
        ? 'Reading and backing up the keyboard. Try again when it is done.'
        : 'Đang đọc và sao lưu bàn phím. Hãy thử lại khi xong.';
      expect(mkbw.refusalReason('profileSelect'), loc).toBe(expectedRefusal);
      expect(sync.enqueueRefusal('profileSelect'), loc).toBe(expectedRefusal);
      expect(dropped, loc).toEqual([`Profile: ${expectedRefusal}`]);
      expect(useToast().items.value[0]?.text, loc).toBe(expectedRefusal);
      expect(pageLine.get('[data-testid="mkbw-page-line-perf"]').text(), loc).toBe(tr('mkbw.page.reading'));
    }

    release();
    await waitForAutoWrites(mkbw);
  });

  it('F-G-4: stored read failure re-translates across banner, card status, and page line on en -> vi -> en and vi -> en switches', async () => {
    for (const [startLoc, nextLoc] of [['en', 'vi'], ['vi', 'en']] as const) {
      while (mounted.length) mounted.pop()!.unmount();
      localStorage.clear();
      pinias.freshPinia();
      setLocale(startLoc);

      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const { banner, card, pageLine } = await mountUi();
      const mock = createGenericMock('g60', { latencyMs: 0 });
      const origLayout = mock.getLayoutStyle.bind(mock);
      vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
        if (device.status === 'connected') throw new TransportTimeoutError([FAMILY.LAYOUT, 0x05, row]);
        return origLayout(row);
      });

      await device.adoptFromFirmware(mock, true);
      await mkbw.waitForFactsRead();
      await flushPromises();
      await nextTick();

      const assertLocaleRendered = (loc: 'en' | 'vi') => {
        const expectedErr = tr('mkbw.facts.readFailed', { error: tr('mkbw.readWhy.timeout') });
        const foreignSnippet = loc === 'vi' ? 'could not be read' : 'Không đọc được';
        const bannerText = banner.get('.vmb__text').text();
        const cardText = card.get('[data-testid="mkbw-status"]').text();
        const lineText = pageLine.get('[data-testid="mkbw-page-line-perf"]').text();
        expect(mkbw.factsReadError, loc).toBe(expectedErr);
        expect(bannerText.replace(/\s+/g, ' ').trim(), loc).toBe(`${tr('mkbw.banner.viewTitle')} — ${expectedErr}`);
        expect(cardText, loc).toContain(expectedErr);
        expect(lineText, loc).toBe(expectedErr);
        expect(bannerText, loc).not.toContain(foreignSnippet);
        expect(cardText, loc).not.toContain(foreignSnippet);
        expect(lineText, loc).not.toContain(foreignSnippet);
      };

      assertLocaleRendered(startLoc);
      setLocale(nextLoc);
      await nextTick();
      assertLocaleRendered(nextLoc);
      setLocale(startLoc);
      await nextTick();
      assertLocaleRendered(startLoc);
      await device.disconnect({ flush: false });
    }
  });

  it('F-G-4 / r148 schema lock: frozen r148 parser accepts every record written by this build (baselines, journal, board stop, noserial, empty), and this build rejects malformed stops', async () => {
    const assertAcceptedByR148 = (label: string, raw: string | null) => {
      expect(raw, `${label}: expected stored JSON`).not.toBeNull();
      const res = parseR148StoredRecord(raw!);
      expect(res.ok, `${label}: ${res.ok ? '' : res.error.why}`).toBe(true);
      return JSON.parse(raw!) as MkbwRecord;
    };

    // 1. Capture every write made by this build to localStorage for a serial board: baseline, open journal entry, and board stop.
    const seenJournalSnapshots: string[] = [];
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) {
        const obj = JSON.parse(v) as MkbwRecord;
        if (obj.journal.length > 0) seenJournalSnapshots.push(v);
      }
      return origSetItem.call(this, k, v);
    });

    const d1 = useDeviceStore();
    const s1 = useSyncStore();
    const m1 = useMkbwStore();
    await d1.connectGenericMock('g60', { latencyMs: 0, quirks: { mismatchOn: '04 02' } });
    const mock1 = d1.transport as GenericMockTransport;
    await waitForAutoWrites(m1);
    const serialKey = `${MKBW_RECORD_PREFIX}${m1.activeKbKey!}`;

    // Baseline-only record (rulesVersion 0, optIn null, baselines populated).
    const baselineRec = assertAcceptedByR148('baselines', localStorage.getItem(serialKey));
    expect(baselineRec.rulesVersion).toBe(0);
    expect(baselineRec.optIn).toBeNull();
    expect(Object.keys(baselineRec.baselines)).toEqual(['0']);

    // Board stop record (and captured mid-batch open journal record).
    const orig = await mock1.getPerformance({ row: 1, col: 0 });
    s1.enqueue({
      key: 'perf:1,0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel 1,0',
      targets: [{ target: 'perf:1,0', before: orig }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...orig, normalPress: 1.8, normalRelease: 1.8 }); },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...orig, normalPress: 1.8, normalRelease: 1.8 }),
    });
    await s1.flush().catch(() => undefined);

    expect(seenJournalSnapshots.length).toBeGreaterThan(0);
    for (const snap of seenJournalSnapshots) {
      assertAcceptedByR148('journal', snap);
    }
    const stopRec = assertAcceptedByR148('boardStop', localStorage.getItem(serialKey));
    expect(stopRec.stop?.kind).toBe('board');
    expect(Object.prototype.hasOwnProperty.call(stopRec.stop, 'reasonMsg')).toBe(false);
    await d1.disconnect({ flush: false });

    // 2. Noserial record: captures active `noserialOpen` during a write and the finalized empty-field record after commit.
    const seenNoserialOpen: string[] = [];
    localStorage.clear();
    pinias.freshPinia();
    vi.restoreAllMocks();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith(MKBW_RECORD_PREFIX)) {
        const obj = JSON.parse(v) as MkbwRecord;
        if (Object.keys(obj.noserialOpen).length > 0) seenNoserialOpen.push(v);
      }
      return origSetItem.call(this, k, v);
    });
    const d2 = useDeviceStore();
    const s2 = useSyncStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { serial: '0000000000000000' } });
    const mock2 = d2.transport as GenericMockTransport;
    await waitForAutoWrites(m2);
    const nsKey = `${MKBW_RECORD_PREFIX}${m2.activeKbKey!}`;
    const nsOrig = await mock2.getPerformance({ row: 1, col: 0 });
    s2.enqueue({
      key: 'perf:1,0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel 1,0',
      targets: [{ target: 'perf:1,0', before: nsOrig }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...nsOrig, normalPress: 1.8, normalRelease: 1.8 }); },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...nsOrig, normalPress: 1.8, normalRelease: 1.8 }),
    });
    await s2.flush();
    expect(seenNoserialOpen.length).toBeGreaterThan(0);
    assertAcceptedByR148('noserialOpen', seenNoserialOpen[0]);
    const emptyAfterCommit = assertAcceptedByR148('emptyRecord', localStorage.getItem(nsKey));
    expect(emptyAfterCommit).toEqual({
      v: 1,
      rulesVersion: 0,
      optIn: null,
      stop: null,
      journal: [],
      baselines: {},
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    });
    await d2.disconnect({ flush: false });
    vi.restoreAllMocks();

    // 3. This build still rejects malformed stops (missing field, extra field such as reasonMsg, wrong kind) as corrupt.
    const baseStop = stopRec.stop!;
    const { reason: _missingReason, ...withoutReason } = baseStop;
    void _missingReason;
    const badStops: Array<[string, Record<string, unknown>]> = [
      ['missing-reason', withoutReason],
      ['unknown-reasonMsg', { ...baseStop, reasonMsg: { key: 'mkbw.stop.timeoutAgainToast', params: { what: 'Travel 1,0' } } }],
      ['bad-kind', { ...baseStop, kind: 'session' }],
    ];
    for (const [label, badStop] of badStops) {
      localStorage.clear();
      pinias.freshPinia();
      localStorage.setItem(serialKey, JSON.stringify({ ...emptyAfterCommit, stop: badStop }));
      const db = useDeviceStore();
      const mb = useMkbwStore();
      await db.connectGenericMock('g60', { latencyMs: 0 });
      expect(mb.unreadableRecord?.kind, label).toBe('corrupt');
      await db.disconnect({ flush: false });
    }
  });

  it('G5-5: concurrent reverse-order 03 05 rows and other-cell perf/advanced reads during backup leave every row and key hex matched to its own address (including non-zero advanced mode)', async () => {
    const h2 = (n: number) => n.toString(16).padStart(2, '0');
    const mock = createGenericMock('g60', { latencyMs: 0 });
    // Reply to 06 01 01 00 with an active DKS record (mode byte 4 = 1) so we also prove 06 01 matches bytes 0–3, not trailing request byte 0x00.
    const dksReply = [0x06, 0x01, 1, 0, 1, ...le16(0x04), 0, 0, 0, 0, 0, 0, 0x0f, 0, 0, 0, ...le16(1000), ...le16(2500)];
    mock.setReplyOverride((req) => (
      req[0] === FAMILY.ADVANCED && req[1] === 0x01 && req[2] === 1 && req[3] === 0 ? dksReply : undefined
    ));

    const device = useDeviceStore();
    const mkbw = useMkbwStore();
    const pending: Promise<unknown>[] = [];
    let reverseRowsIssued = 0;
    let otherPerfIssued = 0;
    let otherAdvIssued = 0;
    let injecting = false;
    const off = mock.onPacketRaw((dir, bytes) => {
      if (device.status !== 'connected' || dir !== 'out' || injecting) return;
      injecting = true;
      try {
        if (bytes[0] === FAMILY.LAYOUT && bytes[1] === 0x05) {
          const revRow = 5 - bytes[2];
          reverseRowsIssued++;
          pending.push(mock.getLayoutStyle(revRow).catch(() => undefined));
        } else if (bytes[0] === FAMILY.PERFORMANCE && bytes[1] === 0x01 && otherPerfIssued < 12) {
          const other = bytes[2] === 1 && bytes[3] === 0 ? { row: 2, col: 1 } : { row: 1, col: 0 };
          otherPerfIssued++;
          pending.push(mock.getPerformance(other).catch(() => undefined));
        } else if (bytes[0] === FAMILY.ADVANCED && bytes[1] === 0x01 && otherAdvIssued < 12) {
          const other = bytes[2] === 1 && bytes[3] === 0 ? { row: 2, col: 1 } : { row: 1, col: 0 };
          otherAdvIssued++;
          pending.push(mock.getAdvanced(other).catch(() => undefined));
        }
      } finally {
        injecting = false;
      }
    });

    await device.adoptFromFirmware(mock, true);
    const { baseline, backupKey } = await waitForAutoWrites(mkbw);
    off();
    await Promise.all(pending);

    expect(reverseRowsIssued).toBeGreaterThanOrEqual(GENERIC_ROWS.length);
    expect(otherPerfIssued).toBe(12);
    expect(otherAdvIssued).toBe(12);
    expect(mkbw.writesActive).toBe(true);
    expect(mock.hasGenericGrant).toBe(true);
    expect(backupKey).not.toBeNull();

    const checked = validateBackupFile(JSON.parse(localStorage.getItem(backupKey!)!) as unknown);
    expect(checked.ok, checked.ok ? '' : checked.field).toBe(true);
    for (const r of GENERIC_ROWS) {
      expect(baseline.identity.layoutRowsHex[r].startsWith(`03 05 ${h2(r)} `)).toBe(true);
    }
    const perfEntries = Object.entries(baseline.perf);
    expect(perfEntries.length).toBeGreaterThan(0);
    for (const [cell, rec] of perfEntries) {
      const [r, c] = cell.split(',').map(Number);
      expect(rec.hex.startsWith(`04 01 ${h2(r)} ${h2(c)} `), `perf ${cell}`).toBe(true);
    }
    const advEntries = Object.entries(baseline.advanced);
    expect(advEntries.length).toBeGreaterThan(0);
    for (const [cell, rec] of advEntries) {
      const [r, c] = cell.split(',').map(Number);
      expect(rec.hex.startsWith(`06 01 ${h2(r)} ${h2(c)} `), `adv ${cell}`).toBe(true);
    }
    expect(baseline.advanced['1,0'].value.type).toBe('DKS');
    expect(baseline.advanced['1,0'].hex.startsWith('06 01 01 00 01')).toBe(true);
  });

  it('G5-5b: captureRawReply skips a same-family reply with a mismatched address byte and keeps waiting, and matches 06 01 on bytes 0–3', async () => {
    const listeners = new Set<(dir: 'out' | 'in', bytes: Uint8Array) => void>();
    const fake = {
      onPacketRaw(cb: (dir: 'out' | 'in', bytes: Uint8Array) => void) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    const emit = (dir: 'out' | 'in', bytes: number[]) => {
      const u8 = Uint8Array.from(bytes);
      for (const cb of [...listeners]) cb(dir, u8);
    };

    const row0 = await captureRawReply(fake, [0x03, 0x05, 0], async () => {
      emit('out', [0x03, 0x05, 0]);
      emit('in', [0x03, 0x05, 5, 0xaa]); // foreign row on same family/op -> keep waiting
      emit('in', [0x03, 0x05, 0, 0xbb]); // matching row
      return 'ok';
    });
    expect(Array.from(row0.raw)).toEqual([0x03, 0x05, 0, 0xbb]);

    const adv = await captureRawReply(fake, [0x06, 0x01, 1, 0, 0], async () => {
      emit('out', [0x06, 0x01, 1, 0, 0]);
      emit('in', [0x06, 0x01, 2, 0, 0]); // wrong row -> ignore
      emit('in', [0x06, 0x01, 1, 0, 4]); // matching row/col with non-zero advanced mode byte 4
      return 'ok';
    });
    expect(Array.from(adv.raw)).toEqual([0x06, 0x01, 1, 0, 4]);
  });

  it('F-G-4 compat: r148-shaped plain-sentence board stop (no reasonMsg) loads, renders in the app language, allows replug check and Restore; live stop with reasonMsg round-trips with and without it', async () => {
    const d0 = useDeviceStore();
    const s0 = useSyncStore();
    const m0 = useMkbwStore();
    await d0.connectGenericMock('g60', { latencyMs: 0 });
    const mock0 = d0.transport as GenericMockTransport;
    const first = await waitForAutoWrites(m0);
    const orig = await mock0.getPerformance({ row: 1, col: 0 });
    const kbKey = m0.activeKbKey!;
    const storageKey = `${MKBW_RECORD_PREFIX}${kbKey}`;
    const baselineId = first.backupKey!.slice(MKBW_BACKUP_PREFIX.length);
    s0.enqueue({
      key: 'perf:1,0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel 1,0',
      targets: [{ target: 'perf:1,0', before: orig }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...orig, normalPress: 2.2, normalRelease: 2.2 }); },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...orig, normalPress: 2.2, normalRelease: 2.2 }),
    });
    await s0.flush();

    // Exact 7ae3197 (r148) persisted shape: optIn present, stop has the 6 STOP_KEYS only (no reasonMsg).
    const r148Sentence = 'Mock 60 trả về giá trị khác giá trị vừa ghi (Travel 1,0). Đã dừng ghi.';
    const r148Record = {
      v: 1,
      rulesVersion: 1,
      optIn: { at: '2026-12-08T12:00:00.000Z', build: '0.3.1' },
      stop: {
        at: '2026-12-08T12:05:00.000Z',
        build: '0.3.1',
        kind: 'board',
        reason: r148Sentence,
        job: { kind: 'perf', targets: [{ target: 'perf:1,0', before: orig }] },
        frames: { t: 1, kind: 'perf', target: 'perf:1,0', written: ['04 02 01 00'], readBack: ['04 01 01 00'], result: 'mismatch' },
      },
      journal: [{
        id: 'r148:1',
        profile: 0,
        kind: 'perf',
        applied: 'onCommit',
        targets: [{ target: 'perf:1,0', before: orig }],
        state: 'stray',
      }],
      baselines: { 0: baselineId },
      timeouts: {},
      noserialUnchecked: {},
      noserialOpen: {},
    };
    localStorage.setItem(storageKey, JSON.stringify(r148Record));

    const mock1 = mock0.replug({});
    await d0.disconnect({ flush: false });
    pinias.freshPinia();
    const d1 = useDeviceStore();
    const m1 = useMkbwStore();
    await d1.adoptFromFirmware(mock1, true);
    await m1.waitForFactsRead();

    expect(m1.unreadableRecord).toBeNull();
    const rebuilt = () => tr('mkbw.stop.boardToast', { name: d1.displayName, what: tr('mkbw.kind.perf') });
    expect(m1.boardStop?.reason).toBe(rebuilt());
    setLocale('en');
    expect(m1.boardStop?.reason).toBe(rebuilt());
    expect(m1.boardStop?.reason).not.toBe(r148Sentence);
    expect(m1.lastReplugCheck?.failed).toBe(false);
    expect(m1.lastReplugCheck?.checkedCount).toBe(1);
    expect(m1.lastReplugCheck?.stillDifferentCount).toBe(1);

    const restored = await m1.restoreFromBaseline(0);
    expect(restored.ok, restored.message).toBe(true);
    expect(m1.unreadableRecord).toBeNull();
    expect(m1.hasBlockingJournal).toBe(false);
    expect((await mock1.getPerformance({ row: 1, col: 0 })).normalPress).toBeCloseTo(orig.normalPress, 2);
    await d1.disconnect({ flush: false });

    // Live board stop written by this build persists reasonMsg and validates both with and without it.
    localStorage.clear();
    pinias.freshPinia();
    setLocale('en');
    const d2 = useDeviceStore();
    const s2 = useSyncStore();
    const m2 = useMkbwStore();
    await d2.connectGenericMock('g60', { latencyMs: 0, quirks: { mismatchOn: '04 02' } });
    const mock2 = d2.transport as GenericMockTransport;
    await waitForAutoWrites(m2);
    const basePerf = await mock2.getPerformance({ row: 1, col: 0 });
    const liveKey = `${MKBW_RECORD_PREFIX}${m2.activeKbKey!}`;
    const boardName = d2.displayName;
    s2.enqueue({
      key: 'perf:1,0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel 1,0',
      targets: [{ target: 'perf:1,0', before: basePerf }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, { ...basePerf, normalPress: 1.9, normalRelease: 1.9 }); },
      verify: async (t) => perfRecordEqual(await t.getPerformance({ row: 1, col: 0 }), { ...basePerf, normalPress: 1.9, normalRelease: 1.9 }),
    });
    await s2.flush().catch(() => undefined);
    // In-session descriptor tracks locale switches without persisting any extra field.
    setLocale('vi');
    expect(m2.boardStop?.reason).toBe(tr('mkbw.stop.boardToast', { name: boardName, what: 'Travel 1,0' }));
    setLocale('en');
    const enSentence = tr('mkbw.stop.boardToast', { name: boardName, what: 'Travel 1,0' });
    expect(m2.boardStop?.reason).toBe(enSentence);
    await d2.disconnect({ flush: false });

    const writtenRaw = localStorage.getItem(liveKey);
    expect(writtenRaw).not.toBeNull();
    expect(parseR148StoredRecord(writtenRaw!).ok).toBe(true);
    const parsed = JSON.parse(writtenRaw!) as MkbwRecord;
    expect(Object.prototype.hasOwnProperty.call(parsed.stop, 'reasonMsg')).toBe(false);
    expect(parsed.stop?.reason).toBe(enSentence);
  });

  it('sync readBackHex ignores a concurrent same-family read for another cell during verify', async () => {
    const device = useDeviceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);
    const orig = await mock.getPerformance({ row: 1, col: 0 });
    const next = { ...orig, normalPress: 1.7, normalRelease: 1.7 };

    sync.enqueue({
      key: 'perf:1,0',
      group: SAVE_GROUP.PERFORMANCE,
      profile: 0,
      kind: 'perf',
      label: 'Travel 1,0',
      targets: [{ target: 'perf:1,0', before: orig }],
      write: async (t) => { await t.setPerformance({ row: 1, col: 0 }, next); },
      verify: async (t) => {
        const [, actual] = await Promise.all([
          mock.getPerformance({ row: 1, col: 2 }), // foreign same-family read 04 01 01 02
          t.getPerformance({ row: 1, col: 0 }),
        ]);
        return perfRecordEqual(actual, next);
      },
    });
    await sync.flush();

    expect(mkbw.writeLog).toHaveLength(1);
    const entry = mkbw.writeLog[0];
    expect(entry.result).toBe('ok');
    expect(entry.readBack.some((h) => h.startsWith('04 01 01 00'))).toBe(true);
    expect(entry.readBack.some((h) => h.startsWith('04 01 01 02'))).toBe(false);
  });
});
