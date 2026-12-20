// DESIGN v6.48l (F-AUD-1, F-AUD-2) + v6.48m M4: firmware-assumptions audit fixes L1–L4 and M4 travel release point.
// Kills ML-1 (old edit.normalRelease = edit.normalPress in genericJobFor),
// ML-3 (showing hallNoteGeneric on AE64), ML-4 (reverted L1 texts, vi or en),
// MM-7 (depth check removed in genericReleaseFor), and MM-8 (commit re-ties against prev, losing release on undo).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import AdvancedTab from '../src/components/advanced/AdvancedTab.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import { mkbwVi } from '../src/i18n/mkbw';
import { mkbwEn } from '../src/i18n/en/mkbw';
import { advancedVi } from '../src/i18n/advanced';
import { advancedEn } from '../src/i18n/en/advanced';
import { profilesVi } from '../src/i18n/profiles';
import { profilesEn } from '../src/i18n/en/profiles';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import {
  GenericMockTransport, MockTransport, SAVE_GROUP, createGenericMock,
} from '../src/protocol';
import { decodePerformance, encodePerformance } from '../src/protocol/codec';
import { devQuirksFromSearch } from '../src/protocol/mockGeneric';
import type { GenericMockName, GenericMockOptions, KeyPos, Performance } from '../src/protocol';
import { routes } from '../src/router';
import { useToast } from '../src/components/ui/toast';
import { useAdvancedStore } from '../src/stores/advanced';
import { useDeviceStore } from '../src/stores/device';
import { useHistoryStore } from '../src/stores/history';
import { perfRecordEqual, useMkbwStore } from '../src/stores/mkbw';
import type { MkbwH4Seam } from '../src/stores/mkbwH4';
import { PRESETS, genericReleaseFor, usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30_000 });

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

// ------------------------------------------------------------------ L1: Exact texts & scan

beforeEach(() => { fastShortTimers(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('v6.48l L1: exact strings in vi and en, and forbidden-claim scan', () => {
  afterEach(() => {
    setLocale('vi');
  });

  it('pins every v6.48l L1 string character-for-character in vi and en (kills ML-4)', () => {
    expect(mkbwVi['mkbw.card.body']).toBe(
      '{name} chưa được kiểm chứng với EverDriver. Ứng dụng ghi theo cùng cách như với AE64 và đọc lại từng giá trị vừa ghi. Ứng dụng chỉ gửi lệnh lưu khi giá trị đọc lại khớp; chọn profile, tên profile và thời gian tắt đèn RGB khi rảnh không có lệnh lưu riêng. Bàn phím có thể giữ một giá trị ngay khi ghi, trước lệnh lưu. Nếu bàn phím trả về giá trị khác, ứng dụng dừng ghi ngay. Màu từng phím có thể rơi vào phím khác, vì sơ đồ đèn của bàn phím này chưa được kiểm chứng. Với bàn phím hai chip (TwinStar), công cụ của hãng dùng một driver khác, nên cách ghi này chưa có tiền lệ ở đó: hãy giữ file sao lưu.',
    );
    expect(mkbwEn['mkbw.card.body']).toBe(
      '{name} has not been verified with EverDriver. The app writes the same way it does to an AE64 and reads back every value it writes. The app sends the save command only when the read-back matches; the profile select, profile names and the RGB sleep timeout have no save command of their own. A keyboard may keep a value as soon as it is written, before the save command. If the keyboard returns a different value, the app stops writing at once. Per-key colors may land on other keys, because this keyboard\'s LED map is not verified. On dual-chip (TwinStar) keyboards the maker\'s tool uses a different driver, so this way of writing has no precedent there: keep the backup file.',
    );

    expect(mkbwVi['mkbw.stop.stepAtOnce']).toBe(
      'Trên bàn phím, {what} vẫn khác giá trị cũ. Hãy dùng Khôi phục để trả lại giá trị cũ.',
    );
    expect(mkbwEn['mkbw.stop.stepAtOnce']).toBe(
      'On the keyboard, {what} still differs from the old value. Use Restore to put the old value back.',
    );

    expect(mkbwVi['mkbw.restore.axisDiffers']).toBe(
      'Giá trị trục khác bản sao lưu; ứng dụng không bao giờ ghi giá trị này.',
    );
    expect(mkbwEn['mkbw.restore.axisDiffers']).toBe(
      'The axis value differs from the backup; the app never writes this value.',
    );

    expect(advancedVi['advanced.hallNoteGeneric']).toBe(
      'Ứng dụng đọc hành trình Hall của phím trước và sau khi ghi; nếu bàn phím đặt lại hành trình như AE64, ứng dụng ghi lại giá trị cũ, còn thay đổi khác thì dừng ghi.',
    );
    expect(advancedEn['advanced.hallNoteGeneric']).toBe(
      'The app reads the key\'s Hall travel before and after writing; if the keyboard resets it as an AE64 does, the app writes the old value back, and any other change stops writes.',
    );
    // S8: AE64 hallNote stays unchanged
    expect(advancedVi['advanced.hallNote']).toBe(
      'Firmware đặt lại hành trình Hall của phím khi đổi phím nâng cao; ứng dụng tự đọc trước và khôi phục sau khi ghi.',
    );
    expect(advancedEn['advanced.hallNote']).toBe(
      'Firmware resets Hall travel when updating advanced keys; the app preserves and restores it automatically.',
    );

    expect(mkbwVi['mkbw.pf.cardsSubGeneric']).toBe(
      'Bàn phím báo {n} profile. Chuyển profile ở đây hoặc ở thanh bên.',
    );
    expect(mkbwEn['mkbw.pf.cardsSubGeneric']).toBe(
      'The keyboard reports {n|# profile|# profiles}. Switch here or from the sidebar.',
    );
    expect(mkbwVi['mkbw.pf.cardsSubUnknown']).toBe('Bàn phím không báo số profile.');
    expect(mkbwEn['mkbw.pf.cardsSubUnknown']).toBe('The keyboard does not report how many profiles it has.');
    // S8: AE64 cardsSub stays unchanged
    expect(profilesVi['pf.cardsSub']).toBe(
      'Bàn phím lưu 4 profile trong bộ nhớ trên phím. Chuyển profile ở đây hoặc ở thanh bên.',
    );
    expect(profilesEn['pf.cardsSub']).toBe(
      'The keyboard keeps 4 profiles in its onboard memory. Switch here or from the sidebar.',
    );

    // Plural formatting check for mkbw.pf.cardsSubGeneric
    setLocale('en');
    expect(t('mkbw.pf.cardsSubGeneric', { n: 1 })).toBe('The keyboard reports 1 profile. Switch here or from the sidebar.');
    expect(t('mkbw.pf.cardsSubGeneric', { n: 4 })).toBe('The keyboard reports 4 profiles. Switch here or from the sidebar.');
    setLocale('vi');
    expect(t('mkbw.pf.cardsSubGeneric', { n: 1 })).toBe('Bàn phím báo 1 profile. Chuyển profile ở đây hoặc ở thanh bên.');
    expect(t('mkbw.pf.cardsSubGeneric', { n: 4 })).toBe('Bàn phím báo 4 profile. Chuyển profile ở đây hoặc ở thanh bên.');
  });

  it('scans mkbw.* (including mkbw.sync.saved / mkbw.sync.savedHelp) and advanced.hallNoteGeneric for forbidden firmware-behaviour claims', () => {
    const forbidden = /tự đặt|sets it itself|áp dụng ngay khi ghi|applied by the keyboard|Firmware đặt lại|resets Hall travel|Đã lưu vào phím|Saved to keyboard|được giữ nguyên|stay as they are/i;

    const entries: Array<[string, string, string]> = [];
    for (const [k, v] of Object.entries(mkbwVi)) entries.push(['vi', k, v]);
    for (const [k, v] of Object.entries(mkbwEn)) entries.push(['en', k, v]);
    entries.push(['vi', 'advanced.hallNoteGeneric', advancedVi['advanced.hallNoteGeneric']]);
    entries.push(['en', 'advanced.hallNoteGeneric', advancedEn['advanced.hallNoteGeneric']]);

    // Explicitly pin that the N2 generic sync keys are included in this scan.
    expect(entries.some(([lang, k]) => lang === 'vi' && k === 'mkbw.sync.saved')).toBe(true);
    expect(entries.some(([lang, k]) => lang === 'en' && k === 'mkbw.sync.saved')).toBe(true);
    expect(entries.some(([lang, k]) => lang === 'vi' && k === 'mkbw.sync.savedHelp')).toBe(true);
    expect(entries.some(([lang, k]) => lang === 'en' && k === 'mkbw.sync.savedHelp')).toBe(true);

    const violations = entries
      .filter(([, , val]) => forbidden.test(val))
      .map(([lang, key, val]) => `${lang}:${key}: ${val}`);
    expect(violations).toEqual([]);
  });
});

// ------------------------------------------------------------------ L1: Component render per support level

describe('v6.48l L1: AdvancedTab footer and ProfilesPage subtitle per support level', () => {
  let pinia: Pinia;
  let restorePoll: (() => void) | null = null;
  const mounted: VueWrapper[] = [];

  function makeRouter(): Router {
    return createRouter({ history: createMemoryHistory(), routes });
  }

  async function mountComp(comp: object, routePath: string): Promise<VueWrapper> {
    const router = makeRouter();
    await router.push(routePath);
    await router.isReady();
    const wrapper = mount(comp as never, {
      global: { plugins: [pinia, router] },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    return wrapper;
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
      observe() {}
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
    setLocale('vi');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('AdvancedTab footer shows hallNote on AE64 and hallNoteGeneric on generic (kills ML-3)', async () => {
    // 1. AE64 (demo max)
    const device = useDeviceStore();
    await device.connectDemo('max');
    const adv = useAdvancedStore();
    const wAe64 = await mountComp(AdvancedTab, '/performance?tab=advanced');
    await vi.waitFor(() => {
      expect(adv.loading).toBe(false);
      expect(adv.loadedProfile).toBe(device.activeProfile);
    }, { timeout: 15_000, interval: 5 });
    await flushPromises();

    await wAe64.find('.types button[data-type="DKS"]').trigger('click');
    await flushPromises();
    expect(wAe64.find('.ed__foot .ed__note').text()).toBe(t('advanced.hallNote'));
    setLocale('en');
    await flushPromises();
    expect(wAe64.find('.ed__foot .ed__note').text()).toBe(t('advanced.hallNote'));
    wAe64.unmount();
    mounted.pop();

    // 2. Generic (g60 with writes enabled)
    await device.disconnect({ flush: false });
    setLocale('vi');
    pinia = createPinia();
    setActivePinia(pinia);
    const dGen = useDeviceStore();
    const mkbw = useMkbwStore();
    const advGen = useAdvancedStore();
    await dGen.connectGenericMock('g60', { latencyMs: 0 });
    await waitForAutoWrites(mkbw);
    clearToasts();

    const wGen = await mountComp(AdvancedTab, '/performance?tab=advanced');
    await vi.waitFor(() => {
      expect(advGen.loading).toBe(false);
      expect(advGen.loadedProfile).toBe(dGen.activeProfile);
    }, { timeout: 15_000, interval: 5 });
    await flushPromises();

    await wGen.find('.types button[data-type="DKS"]').trigger('click');
    await flushPromises();
    expect(wGen.find('.ed__foot .ed__note').text()).toBe(t('advanced.hallNoteGeneric'));
    setLocale('en');
    await flushPromises();
    expect(wGen.find('.ed__foot .ed__note').text()).toBe(t('advanced.hallNoteGeneric'));
  });

  it('ProfilesPage subtitle shows cardsSub on AE64, cardsSubGeneric with n on generic, and cardsSubUnknown when count is unknown', async () => {
    // 1. AE64 (demo max)
    const dAe64 = useDeviceStore();
    await dAe64.connectDemo('max');
    const pAe64 = usePerformanceStore();
    await pAe64.load();
    const wAe64 = await mountComp(ProfilesPage, '/profiles');
    expect(wAe64.find('.pfs .pf__sub').text()).toBe(t('pf.cardsSub'));
    setLocale('en');
    await flushPromises();
    expect(wAe64.find('.pfs .pf__sub').text()).toBe(t('pf.cardsSub'));
    wAe64.unmount();
    mounted.pop();
    await dAe64.disconnect({ flush: false });

    // 2. Generic with known count (2 profiles, plus 1 profile for en singular)
    setLocale('vi');
    pinia = createPinia();
    setActivePinia(pinia);
    const dGen = useDeviceStore();
    await dGen.connectGenericMock('g60', { latencyMs: 0, quirks: { profiles: 2 } });
    await usePerformanceStore().load();
    const wGen = await mountComp(ProfilesPage, '/profiles');
    expect(wGen.find('.pfs .pf__sub').text()).toBe(t('mkbw.pf.cardsSubGeneric', { n: 2 }));
    setLocale('en');
    await flushPromises();
    expect(wGen.find('.pfs .pf__sub').text()).toBe('The keyboard reports 2 profiles. Switch here or from the sidebar.');
    wGen.unmount();
    mounted.pop();
    await dGen.disconnect({ flush: false });

    // 3. Generic with unknown profile count (gmiss: 02 03 01 returns null -> device.unknown.profiles = true)
    setLocale('vi');
    pinia = createPinia();
    setActivePinia(pinia);
    const dUnk = useDeviceStore();
    await dUnk.connectGenericMock('gmiss', { latencyMs: 0 });
    expect(dUnk.unknown.profiles).toBe(true);
    await usePerformanceStore().load();
    const wUnk = await mountComp(ProfilesPage, '/profiles');
    expect(wUnk.find('.pfs .pf__sub').text()).toBe(t('mkbw.pf.cardsSubUnknown'));
    setLocale('en');
    await flushPromises();
    expect(wUnk.find('.pfs .pf__sub').text()).toBe(t('mkbw.pf.cardsSubUnknown'));
  });
});

// ------------------------------------------------------------------ L2: Generic travel release rule

describe('v6.48l L2: generic travel release preservation, mismatch stop, presets, undo/redo, AE64 RG1, restore', () => {
  let pinia: Pinia;
  let restorePoll: (() => void) | null = null;

  beforeEach(() => {
    installLocks();
    restorePoll = pauseProfilePoll();
    clearToasts();
    pinia = createPinia();
    setActivePinia(pinia);
    setLocale('vi');
    localStorage.clear();
  });

  afterEach(async () => {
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
    vi.restoreAllMocks();
    localStorage.clear();
  });

  async function connectGenericReady(name: GenericMockName = 'g60', opts: GenericMockOptions = {}) {
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    const history = useHistoryStore();
    const mkbw = useMkbwStore();
    await device.connectGenericMock(name, { latencyMs: 0, ...opts });
    const mock = device.transport as GenericMockTransport;
    await waitForAutoWrites(mkbw);
    await perf.load();
    clearToasts();
    return { device, perf, sync, history, mkbw, mock };
  }

  function perfWriteFrames(mock: GenericMockTransport, startIdx: number, pos?: KeyPos) {
    return mock.frameLog
      .slice(startIdx)
      .filter((e) => e.req[0] === 0x04 && e.req[1] === 0x02 && (!pos || (e.req[2] === pos.row && e.req[3] === pos.col)));
  }

  function perfCommitFrames(mock: GenericMockTransport, startIdx: number) {
    return mock.frameLog
      .slice(startIdx)
      .filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02 && e.req[2] === SAVE_GROUP.PERFORMANCE && e.reply !== null);
  }

  function seedMockPerf(
    mock: GenericMockTransport,
    pos: KeyPos,
    rec: Performance,
    profile = 0,
  ): void {
    const pk = `${pos.row}:${pos.col}`;
    const bytes = encodePerformance(pos, rec).slice(4, 20);
    const storage = (mock as unknown as {
      storage: { ram: { profiles: { perf: Map<string, number[]> }[] }; flash: { profiles: { perf: Map<string, number[]> }[] } };
    }).storage;
    storage.ram.profiles[profile].perf.set(pk, bytes.slice());
    storage.flash.profiles[profile].perf.set(pk, bytes.slice());
  }

  it('helper genericReleaseFor checks µm equality and never leaves release deeper than press (kills MM-7)', () => {
    // Tied -> follows newPress
    expect(genericReleaseFor({ normalPress: 2.0, normalRelease: 2.0 }, 1.5)).toBe(1.5);
    expect(genericReleaseFor({ normalPress: 2.0, normalRelease: 2.0 }, 2.5)).toBe(2.5);
    // Separate and release <= newPress -> keeps release
    expect(genericReleaseFor({ normalPress: 2.0, normalRelease: 1.8 }, 2.3)).toBe(1.8);
    expect(genericReleaseFor({ normalPress: 2.3, normalRelease: 1.8 }, 1.8)).toBe(1.8);
    // Separate and release > newPress -> caps to newPress (never deeper than press)
    expect(genericReleaseFor({ normalPress: 2.3, normalRelease: 1.8 }, 1.4)).toBe(1.4);
    expect(genericReleaseFor({ normalPress: 2.0, normalRelease: 1.8 }, 1.4)).toBe(1.4);
    // Floating-point representation noise within the same µm still counts as equal
    expect(genericReleaseFor({ normalPress: 0.1 + 0.2, normalRelease: 0.3 }, 1.2)).toBe(1.2);
  });

  it('(i) separateRelease: editing press not shallower than kept release keeps release on wire/board, matches read-back, and commits 02 02 02 (kills ML-1)', async () => {
    const { device, perf, sync, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;
    const before = await mock.getPerformance(evenKey);
    expect(before.normalPress).toBe(2.0);
    expect(before.normalRelease).toBe(1.8);

    const start = mock.frameLog.length;
    const changed = perf.apply([evenKey.id], () => ({ normalPress: 2.3 }), 'Actuation');
    expect(changed).toBe(1);
    expect(perf.values[evenKey.id].normalPress).toBe(2.3);
    expect(perf.values[evenKey.id].normalRelease).toBe(1.8);

    await sync.flush();

    const writes = perfWriteFrames(mock, start, evenKey);
    expect(writes).toHaveLength(1);
    const decoded = decodePerformance(new Uint8Array(writes[0].req));
    expect(decoded.normalPress).toBe(2.3);
    expect(decoded.normalRelease).toBe(1.8);

    const commits = perfCommitFrames(mock, start);
    expect(commits).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();

    const after = await mock.getPerformance(evenKey);
    expect(after.normalPress).toBe(2.3);
    expect(after.normalRelease).toBe(1.8);
  });

  it('(i-b) M4: genericJobFor writes the model release and takes only the 5 sensor fields from fresh (W1)', async () => {
    const { device, perf, sync, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;
    const boardRec = await mock.getPerformance(evenKey);
    expect(boardRec.normalPress).toBe(2.0);
    expect(boardRec.normalRelease).toBe(1.8);

    // Diverge the local model so it holds tied 2.0/2.0 AND bogus sensor fields, while fresh still holds board's 2.0/1.8 + real sensor fields.
    perf.values = {
      ...perf.values,
      [evenKey.id]: {
        ...perf.values[evenKey.id],
        normalPress: 2.0,
        normalRelease: 2.0,
        axis: (boardRec.axis + 7) & 0xff,
        calibrate: boardRec.calibrate ? 0 : 1,
        axisV2Id: boardRec.axisV2Id + 1,
      },
    };

    const start = mock.frameLog.length;
    perf.apply([evenKey.id], () => ({ normalPress: 2.3 }), 'Actuation');
    await sync.flush();

    const writes = perfWriteFrames(mock, start, evenKey);
    expect(writes).toHaveLength(1);
    const decoded = decodePerformance(new Uint8Array(writes[0].req));
    // Model's release (2.3, from tied 2.0/2.0 -> 2.3/2.3) is written on the wire; sensor fields come from fresh (W1).
    expect(decoded.normalPress).toBe(2.3);
    expect(decoded.normalRelease).toBe(2.3);
    expect(decoded.axis).toBe(boardRec.axis);
    expect(decoded.calibrate).toBe(boardRec.calibrate);
    expect(decoded.axisV2Id).toBe(boardRec.axisV2Id);
    expect(decoded.axisRangeMax).toBe(boardRec.axisRangeMax);
    expect(decoded.axisCoefficient).toBe(boardRec.axisCoefficient);
    expect(mkbw.boardStop).toBeNull();
    expect(perfCommitFrames(mock, start)).toHaveLength(1);
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 2.3 });
  });

  it('(i-c) M4: separateRelease 2.3/1.8 -> press 1.4 caps release to 1.4/1.4 on wire and board, matches read-back, and commits (kills MM-7)', async () => {
    const { device, perf, sync, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;

    // Move to 2.3/1.8 first
    perf.apply([evenKey.id], () => ({ normalPress: 2.3 }), 'Actuation');
    await sync.flush();
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });

    // Now move press shallower than release (1.4 < 1.8) -> 1.4/1.4
    const start = mock.frameLog.length;
    perf.apply([evenKey.id], () => ({ normalPress: 1.4 }), 'Actuation');
    expect(perf.values[evenKey.id]).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
    await sync.flush();

    const writes = perfWriteFrames(mock, start, evenKey);
    expect(writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(writes[0].req))).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
    expect(perfCommitFrames(mock, start)).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
  });

  it('(i-d) M4: press equal to kept release (1.8) keeps release at 1.8 on wire and board and commits', async () => {
    const { device, perf, sync, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    const start = mock.frameLog.length;
    perf.apply([evenKey.id], () => ({ normalPress: 1.8 }), 'Actuation');
    expect(perf.values[evenKey.id]).toMatchObject({ normalPress: 1.8, normalRelease: 1.8 });
    await sync.flush();

    const writes = perfWriteFrames(mock, start, evenKey);
    expect(writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(writes[0].req))).toMatchObject({ normalPress: 1.8, normalRelease: 1.8 });
    expect(perfCommitFrames(mock, start)).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 1.8, normalRelease: 1.8 });
  });

  it('(ii) separateRelease + tieRelease: mismatch board stop, journal before equals old record, no 02 02 02 commit', async () => {
    const { device, perf, sync, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true, tieRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;
    const before = await mock.getPerformance(evenKey);
    expect(before.normalPress).toBe(2.0);
    expect(before.normalRelease).toBe(1.8);

    // Press 2.3 >= 1.8: app writes 2.3/1.8, while tieRelease stores 2.3/2.3 -> mismatch stop
    const start = mock.frameLog.length;
    perf.apply([evenKey.id], () => ({ normalPress: 2.3 }), 'Actuation');
    const err = await sync.flush().catch((e) => e);
    expect(err).toBeInstanceOf(Error);

    expect(mkbw.boardStop).not.toBeNull();
    expect(mkbw.journal).toHaveLength(1);
    expect(mkbw.journal[0].targets).toHaveLength(1);
    expect(mkbw.journal[0].targets[0].target).toBe(`perf:${evenKey.row},${evenKey.col}`);
    expect(perfRecordEqual(mkbw.journal[0].targets[0].before as Performance, before)).toBe(true);
    expect(perfCommitFrames(mock, start)).toHaveLength(0);
  });

  it('(iii) key with release == press: writes release == new press and commits 02 02 02', async () => {
    const { device, perf, sync, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const oddKey = device.keys.find((k) => k.col % 2 === 1)!;
    const before = await mock.getPerformance(oddKey);
    expect(before.normalPress).toBe(2.0);
    expect(before.normalRelease).toBe(2.0);

    const start = mock.frameLog.length;
    perf.apply([oddKey.id], () => ({ normalPress: 1.4 }), 'Actuation');
    expect(perf.values[oddKey.id].normalPress).toBe(1.4);
    expect(perf.values[oddKey.id].normalRelease).toBe(1.4);

    await sync.flush();

    const writes = perfWriteFrames(mock, start, oddKey);
    expect(writes).toHaveLength(1);
    const decoded = decodePerformance(new Uint8Array(writes[0].req));
    expect(decoded.normalPress).toBe(1.4);
    expect(decoded.normalRelease).toBe(1.4);
    expect(perfCommitFrames(mock, start)).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();

    const after = await mock.getPerformance(oddKey);
    expect(after.normalPress).toBe(1.4);
    expect(after.normalRelease).toBe(1.4);
  });

  it('(iv) M4: 10-key preset covers deeper (kept), shallower-capped, and tied keys on wire and board', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0, quirks: { separateRelease: true } });
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();

    const evens = device.keys.filter((k) => k.col % 2 === 0).slice(0, 6);
    const odds = device.keys.filter((k) => k.col % 2 === 1).slice(0, 4);
    expect(evens).toHaveLength(6);
    expect(odds).toHaveLength(4);
    const keepKeys = evens.slice(0, 3);      // seeded 2.0/0.8 -> gaming press 1.0 >= 0.8 -> keeps 0.8
    const capKeys = evens.slice(3, 6);       // default 2.0/1.8 -> gaming press 1.0 < 1.8 -> capped to 1.0
    const tiedKeys = odds;                   // default 2.0/2.0 -> gaming press 1.0 -> tied 1.0

    await waitForAutoWrites(mkbw);
    for (const k of keepKeys) {
      const cur = await mock.getPerformance(k);
      seedMockPerf(mock, k, { ...cur, normalPress: 2.0, normalRelease: 0.8 });
    }
    await mkbw.rebackupProfile();
    await perf.load();
    clearToasts();

    const gaming = PRESETS.find((p) => p.id === 'gaming')!; // normalPress: 1.0
    const ids = [...keepKeys, ...capKeys, ...tiedKeys].map((k) => k.id);

    const start = mock.frameLog.length;
    const changed = perf.apply(ids, () => ({ ...gaming.values }), 'Gaming');
    expect(changed).toBe(10);
    await sync.flush();

    expect(mkbw.boardStop).toBeNull();
    expect(perfCommitFrames(mock, start)).toHaveLength(1);

    for (const k of keepKeys) {
      const writes = perfWriteFrames(mock, start, k);
      expect(writes).toHaveLength(1);
      expect(decodePerformance(new Uint8Array(writes[0].req))).toMatchObject({ normalPress: 1.0, normalRelease: 0.8 });
      expect(perf.values[k.id]).toMatchObject({ normalPress: 1.0, normalRelease: 0.8 });
      expect(await mock.getPerformance(k)).toMatchObject({ normalPress: 1.0, normalRelease: 0.8 });
    }
    for (const k of [...capKeys, ...tiedKeys]) {
      const writes = perfWriteFrames(mock, start, k);
      expect(writes).toHaveLength(1);
      expect(decodePerformance(new Uint8Array(writes[0].req))).toMatchObject({ normalPress: 1.0, normalRelease: 1.0 });
      expect(perf.values[k.id]).toMatchObject({ normalPress: 1.0, normalRelease: 1.0 });
      expect(await mock.getPerformance(k)).toMatchObject({ normalPress: 1.0, normalRelease: 1.0 });
    }
  });

  it('(v) M4: undo and redo of (i) and of (i-c) restore release exactly on wire and board (kills MM-8)', async () => {
    const { device, perf, sync, history, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    // Part 1: undo/redo of (i) (2.0/1.8 -> 2.3/1.8)
    perf.apply([evenKey.id], () => ({ normalPress: 2.3 }), 'Actuation');
    await sync.flush();
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });

    const u1Start = mock.frameLog.length;
    history.undo();
    expect(perf.values[evenKey.id]).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });
    await sync.flush();
    const u1Writes = perfWriteFrames(mock, u1Start, evenKey);
    expect(u1Writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(u1Writes[0].req))).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });
    expect(mkbw.boardStop).toBeNull();

    const r1Start = mock.frameLog.length;
    history.redo();
    expect(perf.values[evenKey.id]).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    await sync.flush();
    const r1Writes = perfWriteFrames(mock, r1Start, evenKey);
    expect(r1Writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(r1Writes[0].req))).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    expect(mkbw.boardStop).toBeNull();

    // Part 2: undo/redo of (i-c) (2.3/1.8 -> 1.4/1.4 -> undo 2.3/1.8 -> redo 1.4/1.4; kills MM-8)
    perf.apply([evenKey.id], () => ({ normalPress: 1.4 }), 'Actuation');
    await sync.flush();
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });

    const u2Start = mock.frameLog.length;
    history.undo();
    expect(perf.values[evenKey.id]).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    await sync.flush();
    const u2Writes = perfWriteFrames(mock, u2Start, evenKey);
    expect(u2Writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(u2Writes[0].req))).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    expect(perfCommitFrames(mock, u2Start)).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();

    const r2Start = mock.frameLog.length;
    history.redo();
    expect(perf.values[evenKey.id]).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
    await sync.flush();
    const r2Writes = perfWriteFrames(mock, r2Start, evenKey);
    expect(r2Writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(r2Writes[0].req))).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
    expect(perfCommitFrames(mock, r2Start)).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();
  });

  it('(v-b) M4: deeper first (2.0/1.8 -> 2.3 gives 2.3/1.8 -> undo gives 2.0/1.8) on wire and board', async () => {
    const { device, perf, sync, history, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    const s1 = mock.frameLog.length;
    perf.apply([evenKey.id], () => ({ normalPress: 2.3 }), 'Actuation');
    await sync.flush();
    expect(decodePerformance(new Uint8Array(perfWriteFrames(mock, s1, evenKey)[0].req))).toMatchObject({
      normalPress: 2.3, normalRelease: 1.8,
    });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });

    const s2 = mock.frameLog.length;
    history.undo();
    await sync.flush();
    expect(decodePerformance(new Uint8Array(perfWriteFrames(mock, s2, evenKey)[0].req))).toMatchObject({
      normalPress: 2.0, normalRelease: 1.8,
    });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });
    expect(mkbw.boardStop).toBeNull();
  });

  it('(v-c) M4: chain 2.3/1.8 -> 1.4 (1.4/1.4) -> 2.5 (2.5/2.5 pinned) -> undo x2 (2.3/1.8 exact) on wire and board', async () => {
    const { device, perf, sync, history, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;

    // Start chain from 2.3/1.8
    perf.apply([evenKey.id], () => ({ normalPress: 2.3 }), 'Actuation');
    await sync.flush();
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });

    // Step 1: 2.3/1.8 -> press 1.4 gives 1.4/1.4
    const s1 = mock.frameLog.length;
    perf.apply([evenKey.id], () => ({ normalPress: 1.4 }), 'Actuation');
    await sync.flush();
    expect(decodePerformance(new Uint8Array(perfWriteFrames(mock, s1, evenKey)[0].req))).toMatchObject({
      normalPress: 1.4, normalRelease: 1.4,
    });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });

    // Step 2: 1.4/1.4 -> press 2.5 gives 2.5/2.5 (tied now, so release follows; pinned)
    const s2 = mock.frameLog.length;
    perf.apply([evenKey.id], () => ({ normalPress: 2.5 }), 'Actuation');
    await sync.flush();
    expect(decodePerformance(new Uint8Array(perfWriteFrames(mock, s2, evenKey)[0].req))).toMatchObject({
      normalPress: 2.5, normalRelease: 2.5,
    });
    expect(perf.values[evenKey.id]).toMatchObject({ normalPress: 2.5, normalRelease: 2.5 });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.5, normalRelease: 2.5 });

    // Undo #1 -> 1.4/1.4
    const u1 = mock.frameLog.length;
    history.undo();
    await sync.flush();
    expect(decodePerformance(new Uint8Array(perfWriteFrames(mock, u1, evenKey)[0].req))).toMatchObject({
      normalPress: 1.4, normalRelease: 1.4,
    });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });

    // Undo #2 -> 2.3/1.8 exact
    const u2 = mock.frameLog.length;
    history.undo();
    await sync.flush();
    expect(decodePerformance(new Uint8Array(perfWriteFrames(mock, u2, evenKey)[0].req))).toMatchObject({
      normalPress: 2.3, normalRelease: 1.8,
    });
    expect(perf.values[evenKey.id]).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    expect(perfCommitFrames(mock, u2)).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();
  });

  it('(v-d) M4: key seeded inverted (1.8/2.0), editing rtPress only keeps release 2.0 on wire and board, matches read-back, and commits', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0 });
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    const mkbw = useMkbwStore();
    await device.adoptFromFirmware(mock, true);
    await mkbw.waitForFactsRead();

    const key = device.keys[0];
    const base = await mock.getPerformance(key);
    seedMockPerf(mock, key, { ...base, normalPress: 1.8, normalRelease: 2.0, rtPress: 0.5 });

    await mkbw.rebackupProfile();
    await perf.load();
    clearToasts();

    expect(perf.values[key.id]).toMatchObject({ normalPress: 1.8, normalRelease: 2.0, rtPress: 0.5 });

    const start = mock.frameLog.length;
    const changed = perf.apply([key.id], () => ({ rtPress: 0.3 }), 'RT press');
    expect(changed).toBe(1);
    expect(perf.values[key.id]).toMatchObject({ normalPress: 1.8, normalRelease: 2.0, rtPress: 0.3 });
    await sync.flush();

    const writes = perfWriteFrames(mock, start, key);
    expect(writes).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(writes[0].req))).toMatchObject({
      normalPress: 1.8, normalRelease: 2.0, rtPress: 0.3,
    });
    expect(perfCommitFrames(mock, start)).toHaveLength(1);
    expect(mkbw.boardStop).toBeNull();
    expect(await mock.getPerformance(key)).toMatchObject({
      normalPress: 1.8, normalRelease: 2.0, rtPress: 0.3,
    });
  });

  it('(vi) AE64 path on max mock still writes normalRelease = normalPress (RG1)', async () => {
    const device = useDeviceStore();
    const perf = usePerformanceStore();
    const sync = useSyncStore();
    await device.connectDemo('max');
    expect(device.support).toBe('ae64');
    await perf.load();

    const mock = device.transport as MockTransport;
    const key = device.keys[0];
    // Simulate a key whose local/board record starts with release != press
    perf.values = {
      ...perf.values,
      [key.id]: { ...perf.values[key.id], mode: 0, normalPress: 2.0, normalRelease: 1.2 },
    };
    const spy = vi.spyOn(mock, 'setPerformance');

    perf.apply([key.id], () => ({ normalPress: 1.5 }), 'Actuation');
    await sync.flush();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toMatchObject({ normalPress: 1.5, normalRelease: 1.5 });
    expect(perf.values[key.id]).toMatchObject({ normalPress: 1.5, normalRelease: 1.5 });
    expect(await mock.getPerformance(key)).toMatchObject({ normalPress: 1.5, normalRelease: 1.5 });
  });

  it('(vii) restore from backup and from journal writes the source record\'s normalRelease verbatim', async () => {
    // Part 1: backup has normalPress = 2.0, normalRelease = 1.8; board is edited to press = 1.8 (now tied 1.8 / 1.8).
    // Restoring from backup must write source's normalRelease = 1.8 (NOT tie it to source's normalPress = 2.0).
    const { device, perf, sync, mkbw, mock } = await connectGenericReady('g60', {
      quirks: { separateRelease: true },
    });
    const evenKey = device.keys.find((k) => k.col % 2 === 0)!;
    const orig = await mock.getPerformance(evenKey);
    expect(orig).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    perf.apply([evenKey.id], () => ({ normalPress: 1.8 }), 'Actuation');
    await sync.flush();
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 1.8, normalRelease: 1.8 });

    const restoreBackupStart = mock.frameLog.length;
    const resBackup = await mkbw.restoreFromBaseline(0);
    expect(resBackup.ok, resBackup.message).toBe(true);

    const backupWrites = perfWriteFrames(mock, restoreBackupStart, evenKey);
    expect(backupWrites).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(backupWrites[0].req))).toMatchObject({
      normalPress: 2.0,
      normalRelease: 1.8,
    });
    expect(await mock.getPerformance(evenKey)).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    // Part 2: journal restore writes the journal entry's before.normalRelease verbatim.
    await device.disconnect({ flush: false });
    pinia = createPinia();
    setActivePinia(pinia);
    const s2 = await connectGenericReady('g60', {
      quirks: { separateRelease: true, tieRelease: true, persistUncommitted: true },
    });
    const k2 = s2.device.keys.find((k) => k.col % 2 === 0)!;
    const before2 = await s2.mock.getPerformance(k2);
    expect(before2).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    // Press 2.3 >= 1.8 so app writes 2.3/1.8 while tieRelease stores 2.3/2.3 -> mismatch stop
    s2.perf.apply([k2.id], () => ({ normalPress: 2.3 }), 'Actuation');
    await s2.sync.flush().catch(() => undefined);
    expect(s2.mkbw.boardStop).not.toBeNull();
    expect(s2.mkbw.journal).toHaveLength(1);

    // Replug keeping RAM (now 2.3 / 2.3 on board from tieRelease) and dropping tieRelease so restore can succeed.
    const mReplug = s2.mock.replug({ quirks: { separateRelease: true, tieRelease: false, persistUncommitted: true } });
    pinia = createPinia();
    setActivePinia(pinia);
    const d3 = useDeviceStore();
    const mkbw3 = useMkbwStore();
    await d3.adoptFromFirmware(mReplug, true);
    await mkbw3.waitForFactsRead();
    expect(await mReplug.getPerformance(k2)).toMatchObject({ normalPress: 2.3, normalRelease: 2.3 });

    const restoreJStart = mReplug.frameLog.length;
    const resJournal = await mkbw3.restoreJournal();
    expect(resJournal.ok, resJournal.message).toBe(true);

    const jWrites = perfWriteFrames(mReplug, restoreJStart, k2);
    expect(jWrites).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(jWrites[0].req))).toMatchObject({
      normalPress: 2.0,
      normalRelease: 1.8,
    });
    expect(await mReplug.getPerformance(k2)).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    // Part 3 (M4): baseline restore writes an inverted pair (1.8 / 2.0) verbatim too.
    await d3.disconnect({ flush: false });
    pinia = createPinia();
    setActivePinia(pinia);
    const invMock = createGenericMock('g60', { latencyMs: 0, quirks: { serial: '999999999999999999999999' } });
    const d4 = useDeviceStore();
    const p4 = usePerformanceStore();
    const sync4 = useSyncStore();
    const mkbw4 = useMkbwStore();
    await d4.adoptFromFirmware(invMock, true);
    await mkbw4.waitForFactsRead();
    const k4 = d4.keys[0];
    const base4 = await invMock.getPerformance(k4);
    seedMockPerf(invMock, k4, { ...base4, normalPress: 1.8, normalRelease: 2.0 });
    await mkbw4.rebackupProfile();
    await p4.load();
    clearToasts();

    // Edit press to 1.4 -> caps to 1.4/1.4 on board
    p4.apply([k4.id], () => ({ normalPress: 1.4 }), 'Actuation');
    await sync4.flush();
    expect(await invMock.getPerformance(k4)).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });

    // Restore baseline -> writes inverted 1.8/2.0 back verbatim
    const invStart = invMock.frameLog.length;
    const resInv = await mkbw4.restoreFromBaseline(0);
    expect(resInv.ok, resInv.message).toBe(true);
    const invWrites = perfWriteFrames(invMock, invStart, k4);
    expect(invWrites).toHaveLength(1);
    expect(decodePerformance(new Uint8Array(invWrites[0].req))).toMatchObject({
      normalPress: 1.8,
      normalRelease: 2.0,
    });
    expect(await invMock.getPerformance(k4)).toMatchObject({ normalPress: 1.8, normalRelease: 2.0 });
  }, 60_000);
});

// ------------------------------------------------------------------ L2 (viii): writeNoCommit dev seam

describe('v6.48l L2 (viii): __mkbwH4.writeNoCommit seam preserves separate release in dev mode', () => {
  let restorePoll: (() => void) | null = null;
  let activeCleanup: (() => Promise<void>) | null = null;

  function getWindowH4(): MkbwH4Seam | undefined {
    return (window as unknown as { __mkbwH4?: MkbwH4Seam }).__mkbwH4;
  }

  async function waitForH4(): Promise<MkbwH4Seam> {
    await vi.waitFor(() => {
      expect(getWindowH4()).toBeDefined();
    }, { timeout: 15_000 });
    return getWindowH4()!;
  }

  async function loadDevEnv() {
    if (activeCleanup) {
      await activeCleanup();
      activeCleanup = null;
    }
    vi.stubEnv('MODE', 'development');
    vi.resetModules();
    delete (window as unknown as { __mkbwH4?: unknown }).__mkbwH4;

    const piniaMod = await import('pinia');
    piniaMod.setActivePinia(piniaMod.createPinia());

    const locale = await import('../src/i18n/locale');
    const toastMod = await import('../src/components/ui/toast');
    const deviceMod = await import('../src/stores/device');
    const mkbwMod = await import('../src/stores/mkbw');

    locale.setLocale('vi');
    localStorage.clear();

    const device = deviceMod.useDeviceStore();
    const mkbw = mkbwMod.useMkbwStore();
    const toast = toastMod.useToast();
    const clearEnvToasts = () => {
      for (const item of [...toast.items.value]) toast.dismiss(item.id);
    };
    clearEnvToasts();

    activeCleanup = async () => {
      try {
        if (device.transport) await device.disconnect({ flush: false });
      } catch {
        // ignore
      }
      clearEnvToasts();
    };

    return { device, mkbw, clearEnvToasts };
  }

  beforeEach(() => {
    installLocks();
    localStorage.clear();
    restorePoll = pauseProfilePoll();
  });

  afterEach(async () => {
    if (activeCleanup) {
      await activeCleanup();
      activeCleanup = null;
    }
    restorePoll?.();
    restorePoll = null;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
    delete (window as unknown as { __mkbwH4?: unknown }).__mkbwH4;
    localStorage.clear();
    removeLocks();
  });

  it('keeps before.normalRelease on an even-col key with release != press, and ties on an odd-col key with release == press', async () => {
    const env = await loadDevEnv();
    const seam = await waitForH4();
    await env.device.connectGenericMock('g60', { latencyMs: 0, quirks: { separateRelease: true } });
    const mock = env.device.transport as GenericMockTransport;
    await env.mkbw.waitForFactsRead();
    expect(env.mkbw.writesActive, env.mkbw.refusalReason()).toBe(true);
    env.clearEnvToasts();

    // Even col: 2.0 press / 1.8 release -> writeNoCommit to 2.3 keeps 1.8 release
    const evenKey = env.device.keys.find((k) => k.col % 2 === 0)!;
    const evenStart = mock.frameLog.length;
    const resEven = await seam.writeNoCommit(evenKey.row, evenKey.col, 2.3);
    expect(resEven.ok).toBe(true);
    if (resEven.ok) {
      expect(resEven.before).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });
      expect(resEven.written).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
      expect(resEven.readBack).toMatchObject({ normalPress: 2.3, normalRelease: 1.8 });
    }
    const evenCommits = mock.frameLog
      .slice(evenStart)
      .filter((e) => e.req[0] === 0x02 && e.req[1] === 0x02);
    expect(evenCommits).toHaveLength(0);

    // Even col shallower than 1.8 (fresh dev env): 2.0 / 1.8 -> writeNoCommit to 1.4 caps release to 1.4
    const envCap = await loadDevEnv();
    const seamCap = await waitForH4();
    await envCap.device.connectGenericMock('g60', { latencyMs: 0, quirks: { separateRelease: true } });
    await envCap.mkbw.waitForFactsRead();
    expect(envCap.mkbw.writesActive, envCap.mkbw.refusalReason()).toBe(true);
    envCap.clearEnvToasts();
    const capKey = envCap.device.keys.find((k) => k.col % 2 === 0)!;
    const resCap = await seamCap.writeNoCommit(capKey.row, capKey.col, 1.4);
    expect(resCap.ok).toBe(true);
    if (resCap.ok) {
      expect(resCap.before).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });
      expect(resCap.written).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
      expect(resCap.readBack).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
    }

    // Odd col (fresh dev env): 2.0 press / 2.0 release -> writeNoCommit to 1.4 writes 1.4 release
    const envOdd = await loadDevEnv();
    const seamOdd = await waitForH4();
    await envOdd.device.connectGenericMock('g60', { latencyMs: 0, quirks: { separateRelease: true } });
    await envOdd.mkbw.waitForFactsRead();
    expect(envOdd.mkbw.writesActive, envOdd.mkbw.refusalReason()).toBe(true);
    envOdd.clearEnvToasts();
    const oddKey = envOdd.device.keys.find((k) => k.col % 2 === 1)!;
    const resOdd = await seamOdd.writeNoCommit(oddKey.row, oddKey.col, 1.4);
    expect(resOdd.ok).toBe(true);
    if (resOdd.ok) {
      expect(resOdd.before).toMatchObject({ normalPress: 2.0, normalRelease: 2.0 });
      expect(resOdd.written).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
      expect(resOdd.readBack).toMatchObject({ normalPress: 1.4, normalRelease: 1.4 });
    }
  });
});

// ------------------------------------------------------------------ L3: Mock quirks & ?quirk= parser unit tests

describe('v6.48l L3: GenericMockTransport separateRelease & tieRelease quirks and ?quirk= parser', () => {
  async function readyMockForPerf(mock: GenericMockTransport, pos: KeyPos): Promise<Performance> {
    await mock.getDeviceInfo();
    await mock.getProtocolVersion();
    mock.setSupport('generic');
    await mock.getProfileCount();
    await mock.getActiveProfile();
    await mock.getRtPrecision();
    await mock.getLayoutStyle(pos.row);
    const perf = await mock.getPerformance(pos);
    mock.grantGenericWrites(new Set(['perf']));
    mock.setGenericBeforeSend(() => {});
    return perf;
  }

  it('separateRelease seeds normalRelease = normalPress - 0.2 mm on even cols and leaves odd cols tied, storing written release verbatim', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0, quirks: { separateRelease: true } });
    const evenPos: KeyPos = { row: 1, col: 0 };
    const oddPos: KeyPos = { row: 1, col: 1 };

    const evenPerf = await readyMockForPerf(mock, evenPos);
    const oddPerf = await mock.getPerformance(oddPos);

    expect(evenPerf.normalPress).toBe(2.0);
    expect(evenPerf.normalRelease).toBe(1.8);
    expect(oddPerf.normalPress).toBe(2.0);
    expect(oddPerf.normalRelease).toBe(2.0);

    // Without tieRelease, writing press != release stores release verbatim
    await mock.setPerformance(evenPos, { ...evenPerf, normalPress: 1.5, normalRelease: 1.8 });
    expect(await mock.getPerformance(evenPos)).toMatchObject({ normalPress: 1.5, normalRelease: 1.8 });
  });

  it('tieRelease stores normalRelease = normalPress on every 04 02 write', async () => {
    const mock = createGenericMock('g60', { latencyMs: 0, quirks: { separateRelease: true, tieRelease: true } });
    const evenPos: KeyPos = { row: 1, col: 0 };
    const before = await readyMockForPerf(mock, evenPos);
    expect(before).toMatchObject({ normalPress: 2.0, normalRelease: 1.8 });

    await mock.setPerformance(evenPos, { ...before, normalPress: 1.5, normalRelease: 1.8 });
    expect(await mock.getPerformance(evenPos)).toMatchObject({ normalPress: 1.5, normalRelease: 1.5 });
  });

  it('devQuirksFromSearch parses separateRelease and tieRelease (true, false, and combined)', () => {
    expect(devQuirksFromSearch('?mock=g60&quirk=separateRelease')).toEqual({ separateRelease: true });
    expect(devQuirksFromSearch('?mock=g60&quirk=separateRelease:false')).toEqual({ separateRelease: false });
    expect(devQuirksFromSearch('?mock=g60&quirk=tieRelease')).toEqual({ tieRelease: true });
    expect(devQuirksFromSearch('?mock=g60&quirk=tieRelease:false')).toEqual({ tieRelease: false });
    expect(devQuirksFromSearch('?mock=g60&quirk=separateRelease&quirk=tieRelease')).toEqual({
      separateRelease: true,
      tieRelease: true,
    });
  });
});
