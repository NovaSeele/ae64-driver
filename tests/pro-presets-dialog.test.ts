// ProPresetsDialog UI tests (PRO47): game chips, search, Escape, choice persistence, expand/collapse with focus,
// badges, per-kind sources in vi/en/zh, snap, sensitive, note order, rule & movement texts, keyboard nav, reopen reset.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileStyle, parse } from '@vue/compiler-sfc';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import { PRO_PRESETS } from '../src/data/proPresets';
import type { ProPreset } from '../src/data/proPresets';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useSyncStore } from '../src/stores/sync';
import { setLocale } from '../src/i18n/locale';
import { t, vi as viDict } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { zh as zhDict } from '../src/i18n/zh';
import ProPresetsDialog from '../src/components/performance/ProPresetsDialog.vue';
import { fastShortTimers } from './helpers/fastShortTimers';

vi.setConfig({ testTimeout: 30000 });

const searchInput = () => document.body.querySelector<HTMLInputElement>('[data-testid="pro-search"]')!;
const radiogroup = () => document.body.querySelector<HTMLElement>('[role="radiogroup"]')!;
const statusEl = () => document.body.querySelector<HTMLElement>('[data-testid="pro-nomatch"]')!;
const moreBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="pro-more"]');
const applyBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="pro-apply"]')!;
const chips = () => [...document.body.querySelectorAll<HTMLButtonElement>('button[data-game]')];
const chip = (game: string) => document.body.querySelector<HTMLButtonElement>(`button[data-game="${game}"]`)!;
const radios = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"][data-player]')];
const radio = (id: string) => document.body.querySelector<HTMLButtonElement>(`[role="radio"][data-player="${id}"]`)!;

async function setSearch(val: string) {
  const el = searchInput();
  el.value = val;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flushPromises();
}

async function pickPreset(id: string) {
  const p = PRO_PRESETS.find((x) => x.id === id)!;
  chip(p.game).click();
  await flushPromises();
  radio(id).click();
  await flushPromises();
}

describe('ProPresetsDialog (PRO47)', () => {
  let dlg: VueWrapper;
  let device: ReturnType<typeof useDeviceStore>;
  let perf: ReturnType<typeof usePerformanceStore>;
  let defaultVersion: ReturnType<typeof useDeviceStore>['version'];
  let defaultLayer0: number[];

  beforeAll(async () => {
    fastShortTimers();
    localStorage.clear();
    sessionStorage.clear();
    await setLocale('vi');
    setActivePinia(createPinia());

    device = useDeviceStore();
    await device.connectDemo('max');
    perf = usePerformanceStore();
    await perf.load();
    defaultVersion = device.version;
    defaultLayer0 = [...device.layer0];

    dlg = mount(ProPresetsDialog, { props: { open: true }, attachTo: document.body });
    await flushPromises();
  });

  afterAll(async () => {
    await useSyncStore().flush().catch(() => undefined);
    await flushPromises();
    dlg.unmount();
    await device.disconnect({ flush: false }).catch(() => undefined);
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await setLocale('vi');
    localStorage.clear();
    sessionStorage.clear();
  });

  beforeEach(async () => {
    await setLocale('vi');
    device.version = defaultVersion;
    device.layer0 = [...defaultLayer0];
    device.layer0Unread = new Set();
    perf.loading = false;
    perf.loadedProfile = device.activeProfile;
    // Close and reopen so every test starts from a clean reset state.
    await dlg.setProps({ open: false });
    await flushPromises();
    await dlg.setProps({ open: true });
    await flushPromises();
  });

  it('opens on PRO_PRESETS[0] with initial focus on the chosen radio (not search) and literal chip counts/order', () => {
    expect(document.activeElement).toBe(radio('donk'));
    expect(document.activeElement).not.toBe(searchInput());
    expect(radio('donk').getAttribute('aria-checked')).toBe('true');

    const group = document.body.querySelector<HTMLElement>('[role="group"]')!;
    expect(group.getAttribute('aria-label')).toBe('Chọn game');
    expect(radiogroup().getAttribute('aria-label')).toBe('Mẫu theo tuyển thủ');

    expect(chips().map((b) => [b.dataset.game, b.textContent?.trim()])).toEqual([
      ['CS2', 'CS2 10'],
      ['Valorant', 'Valorant 19'],
      ['Rainbow Six', 'Rainbow Six 3'],
      ['Overwatch', 'Overwatch 3'],
      ['osu!', 'osu! 5'],
      ['PUBG', 'PUBG 2'],
      ['Fortnite', 'Fortnite 1'],
      ['Apex Legends', 'Apex Legends 1'],
      ['Marvel Rivals', 'Marvel Rivals 1'],
      ['Geometry Dash', 'Geometry Dash 1'],
      ['Rust', 'Rust 1'],
    ]);
    expect(chip('CS2').getAttribute('aria-pressed')).toBe('true');
    expect(chips().filter((b) => b.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
    expect(radios()).toHaveLength(10);
  });

  it('chip click clears search and picks the first player of that game', async () => {
    await setSearch('mrekk');
    expect(chips().every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true);

    chip('Valorant').click();
    await flushPromises();
    expect(searchInput().value).toBe('');
    expect(chip('Valorant').getAttribute('aria-pressed')).toBe('true');
    expect(radios()).toHaveLength(19);
    expect(radios()[0].dataset.player).toBe('tenz');
    expect(radio('tenz').getAttribute('aria-checked')).toBe('true');

    chip('Overwatch').click();
    await flushPromises();
    expect(radios().map((r) => r.dataset.player)).toEqual(['kronik', 'lukemino', 'cjay']);
    expect(radio('kronik').getAttribute('aria-checked')).toBe('true');
  });

  it('searches by player and by game with spaces and mixed case, announces no-match in persistent status element', async () => {
    // Status element is always in DOM and empty when matches exist.
    expect(statusEl()).not.toBeNull();
    expect(statusEl().getAttribute('role')).toBe('status');
    expect(statusEl().textContent).toBe('');

    // By player with spaces and different case (digits preserved).
    await setSearch('  TN1R  ');
    expect(radios().map((r) => r.dataset.player)).toEqual(['tn1r']);
    expect(chips().every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true);
    expect(statusEl().textContent).toBe('');

    // By game with "!" preserved and mixed case.
    await setSearch('  OSU! ');
    expect(radios().map((r) => r.dataset.player)).toEqual(['mrekk', 'akolibed', 'ninerik', 'lifeline', 'nyanpotato']);

    // By game with space.
    await setSearch('rainbow six');
    expect(radios().map((r) => r.dataset.player)).toEqual(['shaiiko', 'spoit', 'beaulo']);

    // No match announces in role="status".
    await setSearch('no-such-player-xyz');
    expect(radios()).toHaveLength(0);
    expect(statusEl().textContent).toBe('Không có tuyển thủ nào khớp.');

    // Clearing restores list and empties status text.
    await setSearch('');
    expect(statusEl().textContent).toBe('');
    expect(radios()).toHaveLength(10);
  });

  it('Escape in search clears non-empty text first without closing, second Escape closes the dialog', async () => {
    await setSearch('niko');
    expect(radios().map((r) => r.dataset.player)).toEqual(['niko']);

    const input = searchInput();
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();

    // Still open, query cleared.
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(searchInput().value).toBe('');
    expect(dlg.emitted('update:open')?.at(-1)).not.toEqual([false]);

    // Second Escape closes the dialog.
    searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(dlg.emitted('update:open')?.at(-1)).toEqual([false]);
  });

  it('keeps chosen player, detail, and Apply payload while typing, and clearing after clicking a search result shows its game', async () => {
    await pickPreset('kyousuke');
    expect(document.body.querySelector('.pro__player')?.textContent).toBe('kyousuke');

    // Type a query that hides kyousuke: detail and Apply still belong to kyousuke.
    await setSearch('mrekk');
    expect(radios().map((r) => r.dataset.player)).toEqual(['mrekk']);
    expect(document.body.querySelector('.pro__player')?.textContent).toBe('kyousuke');
    expect(document.body.querySelector('.pro__meta')?.textContent).toBe('CS2');

    // Click a search result (mrekk), then clear search -> osu! game is shown.
    radio('mrekk').click();
    await flushPromises();
    expect(document.body.querySelector('.pro__player')?.textContent).toBe('mrekk');

    await setSearch('');
    expect(chip('osu!').getAttribute('aria-pressed')).toBe('true');
    expect(radios().map((r) => r.dataset.player)).toEqual(['mrekk', 'akolibed', 'ninerik', 'lifeline', 'nyanpotato']);
    expect(radio('mrekk').getAttribute('aria-checked')).toBe('true');

    // Now type something that matches nobody and click Apply -> emits mrekk!
    await setSearch('zzzzzz');
    expect(radios()).toHaveLength(0);
    const beforeCount = dlg.emitted('apply')?.length ?? 0;
    applyBtn().click();
    await flushPromises();
    const emitted = dlg.emitted('apply')!;
    expect(emitted).toHaveLength(beforeCount + 1);
    expect((emitted.at(-1)![0] as ProPreset).id).toBe('mrekk');
  });

  it('more button shows hidden count, moves focus to first newly shown row, collapses on player change, and is absent at 4 groups', async () => {
    // feyerist has 9 groups -> 4 shown + 1 rest row initially, hidden count = 5.
    await pickPreset('feyerist');
    expect(document.body.querySelectorAll('.pro__row')).toHaveLength(5);
    expect(moreBtn()?.tagName).toBe('BUTTON');
    expect(moreBtn()?.type).toBe('button');
    expect(moreBtn()?.textContent?.trim()).toBe('Xem thêm 5 nhóm phím');

    moreBtn()!.focus();
    moreBtn()!.click();
    await flushPromises();

    // Expanded: 9 group rows + 1 rest row = 10 rows; button gone; focus on 5th row (index 4).
    const rows = [...document.body.querySelectorAll<HTMLElement>('.pro__row')];
    expect(rows).toHaveLength(10);
    expect(moreBtn()).toBeNull();
    expect(document.activeElement).toBe(rows[4]);

    // Switching to another player collapses again (tgltn has 6 groups -> 2 hidden).
    radio('tgltn').click();
    await flushPromises();
    expect(document.body.querySelectorAll('.pro__row')).toHaveLength(5);
    expect(moreBtn()?.textContent?.trim()).toBe('Xem thêm 2 nhóm phím');

    // Switching back to feyerist is collapsed again.
    radio('feyerist').click();
    await flushPromises();
    expect(document.body.querySelectorAll('.pro__row')).toHaveLength(5);
    expect(moreBtn()?.textContent?.trim()).toBe('Xem thêm 5 nhóm phím');

    // Preset with exactly 4 groups (tn1r) has no more button.
    await pickPreset('tn1r');
    expect(document.body.querySelectorAll('.pro__row')).toHaveLength(5); // 4 groups + rest
    expect(moreBtn()).toBeNull();
  });

  it('shows community badge, snap note, and sensitive note for the exact literal preset sets (0.2 exact is off)', async () => {
    const communityIds: string[] = [];
    const snapIds: string[] = [];
    const sensitiveIds: string[] = [];

    for (const p of PRO_PRESETS) {
      await pickPreset(p.id);
      if (document.body.querySelector('[data-testid="pro-community"]')) communityIds.push(p.id);
      if (document.body.querySelector('[data-testid="pro-snap"]')) snapIds.push(p.id);
      if (document.body.querySelector('[data-testid="pro-sensitive"]')) sensitiveIds.push(p.id);
    }

    expect(communityIds).toEqual(['tgltn', 'feyerist', 'peterbot', 'faide', 'necros', 'trausi']);
    expect(snapIds).toEqual(['yay', 'spoit', 'kronik', 'lukemino', 'cjay', 'tgltn', 'feyerist']);
    expect(sensitiveIds).toEqual([
      'something', 'jinggg', 'primmie', 'chronicle', 'yay', 'benjyfishy', 'oxy', 'meteor',
      'neon', 'sato', 'hyunmin', 'spoit', 'beaulo', 'tgltn', 'feyerist', 'peterbot',
      'faide', 'necros', 'trausi',
    ]);
    // Explicitly verify derke and elige (act === 0.2) are not flagged sensitive.
    expect(sensitiveIds).not.toContain('derke');
    expect(sensitiveIds).not.toContain('elige');
  });

  it('renders exact full source text and nowrap date span for one preset of each kind in vi, en, and zh', async () => {
    const cases = [
      {
        id: 'donk',
        date: '2026-12-11',
        vi: 'Số lấy từ profile Wooting mà prosettings.net ghi cho tuyển thủ này (2026-12-11).',
        en: 'Values from the Wooting profile that prosettings.net lists for this player (2026-12-11).',
        zh: '数值取自 prosettings.net 为该选手列出的 Wooting 配置（2026-12-11）。',
      },
      {
        id: 'kronik',
        date: '2026-12-24',
        vi: 'Số lấy từ profile của tuyển thủ trong bài hướng dẫn của Wooting (đọc ngày 2026-12-24).',
        en: "Values from the player's profile in Wooting's own game guide (read on 2026-12-24).",
        zh: '数值取自 Wooting 官方游戏指南中该选手的配置（读取于 2026-12-24）。',
      },
      {
        id: 'niko',
        date: '2026-04-08',
        vi: 'Số do báo chí và blog của Razer ghi lại (2026-04-08), không có profile gốc.',
        en: "Values reported by the press and Razer's blog (2026-04-08). There is no original profile.",
        zh: '数值来自媒体报道和 Razer 博客（2026-04-08），没有原始配置。',
      },
      {
        id: 'mrekk',
        date: '2026-12-24',
        vi: 'Số lấy từ osuconfigs.com, nơi gom cấu hình của người chơi osu! (đọc ngày 2026-12-24). Nguồn chỉ ghi một con số cho các phím gõ, mẫu áp con số đó cho mọi phím.',
        en: "Values from osuconfigs.com, which collects osu! players' setups (read on 2026-12-24). It lists one value for the tapping keys; the preset uses it for every key.",
        zh: '数值取自收集 osu! 玩家配置的 osuconfigs.com（读取于 2026-12-24）。来源仅列出击打键的一个数值，此预设将其用于所有按键。',
      },
      {
        id: 'tgltn',
        date: '2026-12-24',
        vi: 'Profile do cộng đồng đăng trên Wootabase dưới tên tuyển thủ này (đọc ngày 2026-12-24), chưa được xác nhận chính thức.',
        en: "A profile the community posted on Wootabase under this player's name (read on 2026-12-24). Nobody official has confirmed it.",
        zh: '社区在 Wootabase 上以该选手名义发布的配置（读取于 2026-12-24），未经官方确认。',
      },
    ] as const;

    for (const loc of ['vi', 'en', 'zh'] as const) {
      await setLocale(loc);
      await flushPromises();
      for (const c of cases) {
        await pickPreset(c.id);
        const src = document.body.querySelector<HTMLElement>('[data-testid="pro-source"]')!;
        expect(src.textContent).toBe(c[loc]);
        expect(src.querySelector('.pro__date')?.textContent).toBe(c.date);
      }
    }
  });

  it('renders notes in exact required order, classes, and full literal text (including badge, capped > 1, and en/zh new keys)', async () => {
    device.layer0Unread = new Set([0]);
    device.version = { main: 1, sub: 2, hardware: 0, software: 0 };

    // yay triggers: no-keymap, capped (Esc/Space/LWin = 3 keys at 4.0 on 3.31mm Max), no-mode2, sensitive, snap, scope, source, disclaimer.
    await pickPreset('yay');
    const yayNotes = [...document.body.querySelectorAll<HTMLElement>('.pro__notes > .pro__note')];
    expect(yayNotes.map((el) => el.dataset.testid)).toEqual([
      'pro-no-keymap',
      'pro-capped',
      'pro-no-mode2',
      'pro-sensitive',
      'pro-snap',
      'pro-scope',
      'pro-source',
      'pro-disclaimer',
    ]);
    expect(document.body.querySelector('[data-testid="pro-no-keymap"]')?.textContent).toBe(
      'Cần đọc keymap của profile này trước.',
    );
    expect(document.body.querySelector('[data-testid="pro-capped"]')?.textContent).toBe(
      '3 phím có hành trình ngắn hơn, nên điểm nhận được giảm cho vừa.',
    );
    expect(document.body.querySelector('[data-testid="pro-no-mode2"]')?.textContent).toBe(
      'Firmware này chỉ có Rapid Trigger liên tục, nên mẫu dùng chế độ đó.',
    );
    expect(document.body.querySelector('[data-testid="pro-sensitive"]')?.textContent).toBe(
      'Có phím nhận ở dưới 0.2 mm: rất nhạy, để hờ tay cũng có thể nhận phím.',
    );
    expect(document.body.querySelector('[data-testid="pro-snap"]')?.textContent).toBe(
      'Profile gốc còn bật SOCD cho vài cặp phím. Mẫu này không bật.',
    );
    expect(document.body.querySelector('[data-testid="pro-scope"]')?.textContent).toBe(
      'Ghi lên mọi phím của profile đang dùng, không theo vùng đang chọn. Keymap, phím nâng cao và đèn giữ nguyên. Một lần Ctrl+Z là hoàn tác hết.',
    );
    expect(document.body.querySelector('[data-testid="pro-source"]')?.textContent).toBe(
      'Số lấy từ profile Wooting mà prosettings.net ghi cho tuyển thủ này (2026-12-14).',
    );
    expect(document.body.querySelector('[data-testid="pro-disclaimer"]')?.textContent).toBe(
      'Switch khác nhau nên cảm giác có thể khác. EverDriver không liên kết với tuyển thủ hay hãng bàn phím của họ.',
    );
    expect(document.body.querySelector('[data-testid="pro-sensitive"]')?.classList.contains('pro__note--info')).toBe(true);
    expect(document.body.querySelector('[data-testid="pro-source"]')?.classList.contains('pro__note--source')).toBe(true);
    expect(document.body.querySelector('[data-testid="pro-disclaimer"]')?.classList.contains('pro__note--source')).toBe(true);

    // donk triggers CS2 note right between no-mode2 and scope.
    await pickPreset('donk');
    const donkNotes = [...document.body.querySelectorAll<HTMLElement>('.pro__notes > .pro__note')];
    expect(donkNotes.map((el) => el.dataset.testid)).toEqual([
      'pro-no-keymap',
      'pro-capped',
      'pro-no-mode2',
      'pro-cs2',
      'pro-scope',
      'pro-source',
      'pro-disclaimer',
    ]);
    expect(document.body.querySelector('[data-testid="pro-cs2"]')?.textContent).toBe(
      'Máy chủ CS2 của Valve có thể kick người dùng SOCD hoặc Rappy Snappy. Mẫu này không bật chúng.',
    );

    // tenz triggers TenZ note right between capped (4 keys) and scope (all cont -> no no-mode2).
    await pickPreset('tenz');
    const tenzNotes = [...document.body.querySelectorAll<HTMLElement>('.pro__notes > .pro__note')];
    expect(tenzNotes.map((el) => el.dataset.testid)).toEqual([
      'pro-no-keymap',
      'pro-capped',
      'pro-tenz',
      'pro-scope',
      'pro-source',
      'pro-disclaimer',
    ]);
    expect(document.body.querySelector('[data-testid="pro-tenz"]')?.textContent).toBe(
      'TenZ còn dùng Rappy Snappy cho A/D và W/S. Mẫu này không bật.',
    );

    // tgltn has badge + sensitive + snap + source + disclaimer: check literal text in vi, en, zh.
    await pickPreset('tgltn');
    expect(document.body.querySelector('[data-testid="pro-community"]')?.textContent).toBe('Cộng đồng');

    await setLocale('en');
    await flushPromises();
    expect(document.body.querySelector('[data-testid="pro-community"]')?.textContent).toBe('Community');
    expect(document.body.querySelector('[data-testid="pro-sensitive"]')?.textContent).toBe(
      'Some keys actuate below 0.2 mm. That is very sensitive: a resting finger can press them.',
    );
    expect(document.body.querySelector('[data-testid="pro-snap"]')?.textContent).toBe(
      'The original profile also turns on SOCD for some key pairs. This preset does not.',
    );
    expect(document.body.querySelector('[data-testid="pro-source"]')?.textContent).toBe(
      "A profile the community posted on Wootabase under this player's name (read on 2026-12-24). Nobody official has confirmed it.",
    );
    expect(document.body.querySelector('[data-testid="pro-disclaimer"]')?.textContent).toBe(
      "Switches differ, so it may feel different. EverDriver is not affiliated with the player or their keyboard's maker.",
    );

    await setLocale('zh');
    await flushPromises();
    expect(document.body.querySelector('[data-testid="pro-community"]')?.textContent).toBe('社区');
    expect(document.body.querySelector('[data-testid="pro-sensitive"]')?.textContent).toBe(
      '部分按键的触发点低于 0.2 mm，非常灵敏，手指轻放也可能触发。',
    );
    expect(document.body.querySelector('[data-testid="pro-snap"]')?.textContent).toBe(
      '原配置还为部分按键对开启了 SOCD。此预设不会开启。',
    );
    expect(document.body.querySelector('[data-testid="pro-source"]')?.textContent).toBe(
      '社区在 Wootabase 上以该选手名义发布的配置（读取于 2026-12-24），未经官方确认。',
    );
    expect(document.body.querySelector('[data-testid="pro-disclaimer"]')?.textContent).toBe(
      '轴体不同，手感可能不同。EverDriver 与该选手及其键盘厂商无关联。',
    );
  });

  it('formats rule texts for split RT (tn1r), continuous RT (niko), no RT (donk rest), and all-keys (styko)', async () => {
    // donk: group 0 standard RT, rest no RT.
    expect(document.body.querySelectorAll('.pro__val')[0].textContent).toBe('1.5 mm · RT 0.4 mm');
    expect(document.body.querySelector('.pro__row--rest .pro__rest')?.textContent).toBe('Phím còn lại');
    expect(document.body.querySelector('.pro__row--rest .pro__val')?.textContent).toBe('1.5 mm · Không RT');

    // tn1r: split press/release RT.
    await pickPreset('tn1r');
    expect(document.body.querySelectorAll('.pro__val')[0].textContent).toBe('0.4 mm · RT 0.4 nhấn / 0.55 nhả mm');

    // niko: continuous RT; header no longer mentions continuous.
    await pickPreset('niko');
    expect(document.body.querySelectorAll('.pro__val')[0].textContent).toBe('1.2 mm · RT 0.3 mm liên tục');
    expect(document.body.querySelector('.pro__meta')?.textContent).toBe('CS2');

    // styko: no groups -> rest row says "Mọi phím".
    await pickPreset('styko');
    expect(document.body.querySelectorAll('.pro__row')).toHaveLength(1);
    expect(document.body.querySelector('.pro__row--rest .pro__rest')?.textContent).toBe('Mọi phím');
    expect(document.body.querySelector('.pro__row--rest .pro__val')?.textContent).toBe('0.4 mm · RT 0.4 mm');
  });

  it('formats movement small text in list (including W not in first group, no groups, split press-only, and search prefix)', async () => {
    // CS2 list (not searching): donk (W in group 0), tn1r (split -> press only), djoko (W not in first group -> rest), styko (no groups).
    expect(radio('donk').querySelector('.pro__sub')?.textContent).toBe('1.5 · RT 0.4');
    expect(radio('tn1r').querySelector('.pro__sub')?.textContent).toBe('0.4 · RT 0.4');
    expect(radio('djoko').querySelector('.pro__sub')?.textContent).toBe('1.0 · RT 0.5');
    expect(radio('styko').querySelector('.pro__sub')?.textContent).toBe('0.4 · RT 0.4');

    // Apex Legends (faide: W not in any of the 7 groups -> rest { act: 0.1 }, no RT).
    chip('Apex Legends').click();
    await flushPromises();
    expect(radio('faide').querySelector('.pro__sub')?.textContent).toBe('0.1');

    // In search mode, small text starts with "<game> · ".
    await setSearch('faide');
    expect(radio('faide').querySelector('.pro__sub')?.textContent).toBe('Apex Legends · 0.1');

    await setSearch('styko');
    expect(radio('styko').querySelector('.pro__sub')?.textContent).toBe('CS2 · 0.4 · RT 0.4');

    await setSearch('djoko');
    expect(radio('djoko').querySelector('.pro__sub')?.textContent).toBe('CS2 · 1.0 · RT 0.5');
  });

  it('keeps first radio as Tab stop and supports arrow keys while the chosen player is filtered out', async () => {
    // Chosen is donk (CS2); search Overwatch so donk is filtered out.
    await setSearch('overwatch');
    const shown = radios();
    expect(shown.map((r) => r.dataset.player)).toEqual(['kronik', 'lukemino', 'cjay']);
    expect(shown.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false']);
    expect(shown.map((r) => r.tabIndex)).toEqual([0, -1, -1]);

    // ArrowDown from first radio moves focus and selects the second radio (lukemino).
    shown[0].focus();
    shown[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushPromises();
    expect(document.activeElement).toBe(radio('lukemino'));
    expect(radio('lukemino').getAttribute('aria-checked')).toBe('true');
    expect(radios().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
    expect(document.body.querySelector('.pro__player')?.textContent).toBe('Lukemino');

    // End jumps to cjay, ArrowDown wraps to kronik.
    radio('lukemino').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await flushPromises();
    expect(radio('cjay').getAttribute('aria-checked')).toBe('true');

    radio('cjay').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await flushPromises();
    expect(radio('kronik').getAttribute('aria-checked')).toBe('true');
  });

  it('reopen resets chosen player, search query, expanded groups, and initial focus', async () => {
    await pickPreset('feyerist');
    moreBtn()!.click();
    await flushPromises();
    expect(moreBtn()).toBeNull();
    await setSearch('mrekk');

    await dlg.setProps({ open: false });
    await flushPromises();
    await dlg.setProps({ open: true });
    await flushPromises();
    await nextTick();

    expect(searchInput().value).toBe('');
    expect(chip('CS2').getAttribute('aria-pressed')).toBe('true');
    expect(radio('donk').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(radio('donk'));

    // Groups are collapsed again when selecting feyerist.
    await pickPreset('feyerist');
    expect(moreBtn()?.textContent?.trim()).toBe('Xem thêm 5 nhóm phím');
  });

  it('scrolls the chosen radio into view with { block: nearest } on open, player change, and clearing a search', async () => {
    const prev = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    const calls: Array<{ el: Element; arg: unknown; argCount: number }> = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value(this: Element, arg?: unknown) {
        calls.push({ el: this, arg, argCount: arguments.length });
      },
    });

    try {
      // (a) On open: donk is already chosen and search is empty, so neither chosenId nor visiblePresets changes.
      await dlg.setProps({ open: false });
      await flushPromises();
      calls.length = 0;

      await dlg.setProps({ open: true });
      await flushPromises();
      expect(calls).toHaveLength(1);
      expect(calls[0].el).toBe(radio('donk'));
      expect(calls[0].argCount).toBe(1);
      expect(calls[0].arg).toEqual({ block: 'nearest' });

      // (b) Choosing another player in the same game (chosenId changes, visiblePresets stays CS2).
      calls.length = 0;
      radio('djoko').click();
      await flushPromises();
      expect(calls).toHaveLength(1);
      expect(calls[0].el).toBe(radio('djoko'));
      expect(calls[0].argCount).toBe(1);
      expect(calls[0].arg).toEqual({ block: 'nearest' });

      // (c) Clearing a search that hid the chosen player restores its game list (only visiblePresets changes).
      await setSearch('mrekk');
      calls.length = 0;
      await setSearch('');
      expect(calls).toHaveLength(1);
      expect(calls[0].el).toBe(radio('djoko'));
      expect(calls[0].argCount).toBe(1);
      expect(calls[0].arg).toEqual({ block: 'nearest' });
    } finally {
      if (prev) Object.defineProperty(Element.prototype, 'scrollIntoView', prev);
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('sets matching aria-label and placeholder on the search input in vi and en', async () => {
    expect(searchInput().getAttribute('aria-label')).toBe('Tìm trong 47 tuyển thủ');
    expect(searchInput().getAttribute('placeholder')).toBe('Tìm trong 47 tuyển thủ');

    await setLocale('en');
    await flushPromises();
    expect(searchInput().getAttribute('aria-label')).toBe('Search 47 players');
    expect(searchInput().getAttribute('placeholder')).toBe('Search 47 players');
  });

  it('hides the radiogroup (display: none) when nothing matches and shows it otherwise', async () => {
    expect(getComputedStyle(radiogroup()).display).not.toBe('none');

    await setSearch('no-such-player-xyz');
    expect(getComputedStyle(radiogroup()).display).toBe('none');

    await setSearch('niko');
    expect(getComputedStyle(radiogroup()).display).not.toBe('none');

    await setSearch('');
    expect(getComputedStyle(radiogroup()).display).not.toBe('none');
  });

  it('sets title on keys whose long name differs from label and omits it when identical', () => {
    const keys = [...document.body.querySelectorAll<HTMLElement>('.pro__key')];
    const lwin = keys.find((el) => el.textContent === 'LWin');
    const wKey = keys.find((el) => el.textContent === 'W');

    expect(lwin).toBeDefined();
    expect(lwin?.getAttribute('title')).toBe('Left Win');
    expect(wKey).toBeDefined();
    expect(wKey?.hasAttribute('title')).toBe(false);
  });
});

describe('PRO47 i18n texts (vi, en, zh)', () => {
  afterAll(async () => {
    await setLocale('vi');
  });

  it('removes pro.source and has exact literal strings in vi, en, and zh (with en plural 1 and 5)', async () => {
    expect('pro.source' in viDict).toBe(false);
    expect('pro.source' in enDict).toBe(false);
    expect('pro.source' in zhDict).toBe(false);

    const expected = {
      'pro.search': {
        vi: 'Tìm trong {n} tuyển thủ',
        en: 'Search {n} players',
        zh: '在 {n} 位选手中搜索',
      },
      'pro.games': {
        vi: 'Chọn game',
        en: 'Choose a game',
        zh: '选择游戏',
      },
      'pro.noMatch': {
        vi: 'Không có tuyển thủ nào khớp.',
        en: 'No player matches.',
        zh: '没有匹配的选手。',
      },
      'pro.community': {
        vi: 'Cộng đồng',
        en: 'Community',
        zh: '社区',
      },
      'pro.allKeys': {
        vi: 'Mọi phím',
        en: 'All keys',
        zh: '所有按键',
      },
      'pro.more': {
        vi: 'Xem thêm {n} nhóm phím',
        en: 'Show {n|# more key group|# more key groups}',
        zh: '再显示 {n} 组按键',
      },
      'pro.noRt': {
        vi: 'Không RT',
        en: 'No RT',
        zh: '无 RT',
      },
      'pro.rtSplit': {
        vi: 'RT {press} nhấn / {release} nhả mm',
        en: 'RT {press} press / {release} release mm',
        zh: 'RT 按下 {press} / 抬起 {release} mm',
      },
      'pro.cont': {
        vi: 'liên tục',
        en: 'continuous',
        zh: '连续',
      },
      'pro.sensitive': {
        vi: 'Có phím nhận ở dưới 0.2 mm: rất nhạy, để hờ tay cũng có thể nhận phím.',
        en: 'Some keys actuate below 0.2 mm. That is very sensitive: a resting finger can press them.',
        zh: '部分按键的触发点低于 0.2 mm，非常灵敏，手指轻放也可能触发。',
      },
      'pro.snapNote': {
        vi: 'Profile gốc còn bật SOCD cho vài cặp phím. Mẫu này không bật.',
        en: 'The original profile also turns on SOCD for some key pairs. This preset does not.',
        zh: '原配置还为部分按键对开启了 SOCD。此预设不会开启。',
      },
      'pro.src.prosettings': {
        vi: 'Số lấy từ profile Wooting mà prosettings.net ghi cho tuyển thủ này ({date}).',
        en: 'Values from the Wooting profile that prosettings.net lists for this player ({date}).',
        zh: '数值取自 prosettings.net 为该选手列出的 Wooting 配置（{date}）。',
      },
      'pro.src.wooting': {
        vi: 'Số lấy từ profile của tuyển thủ trong bài hướng dẫn của Wooting (đọc ngày {date}).',
        en: "Values from the player's profile in Wooting's own game guide (read on {date}).",
        zh: '数值取自 Wooting 官方游戏指南中该选手的配置（读取于 {date}）。',
      },
      'pro.src.interview': {
        vi: 'Số do báo chí và blog của Razer ghi lại ({date}), không có profile gốc.',
        en: "Values reported by the press and Razer's blog ({date}). There is no original profile.",
        zh: '数值来自媒体报道和 Razer 博客（{date}），没有原始配置。',
      },
      'pro.src.osuconfigs': {
        vi: 'Số lấy từ osuconfigs.com, nơi gom cấu hình của người chơi osu! (đọc ngày {date}). Nguồn chỉ ghi một con số cho các phím gõ, mẫu áp con số đó cho mọi phím.',
        en: "Values from osuconfigs.com, which collects osu! players' setups (read on {date}). It lists one value for the tapping keys; the preset uses it for every key.",
        zh: '数值取自收集 osu! 玩家配置的 osuconfigs.com（读取于 {date}）。来源仅列出击打键的一个数值，此预设将其用于所有按键。',
      },
      'pro.src.community': {
        vi: 'Profile do cộng đồng đăng trên Wootabase dưới tên tuyển thủ này (đọc ngày {date}), chưa được xác nhận chính thức.',
        en: "A profile the community posted on Wootabase under this player's name (read on {date}). Nobody official has confirmed it.",
        zh: '社区在 Wootabase 上以该选手名义发布的配置（读取于 {date}），未经官方确认。',
      },
      'pro.disclaimer': {
        vi: 'Switch khác nhau nên cảm giác có thể khác. EverDriver không liên kết với tuyển thủ hay hãng bàn phím của họ.',
        en: "Switches differ, so it may feel different. EverDriver is not affiliated with the player or their keyboard's maker.",
        zh: '轴体不同，手感可能不同。EverDriver 与该选手及其键盘厂商无关联。',
      },
    } as const;

    for (const [key, vals] of Object.entries(expected)) {
      const k = key as keyof typeof expected;
      expect(viDict[k], `vi ${k}`).toBe(vals.vi);
      expect(enDict[k], `en ${k}`).toBe(vals.en);
      expect(zhDict[k], `zh ${k}`).toBe(vals.zh);
    }

    // Verify English plural resolution for 1 and 5 via t(), plus vi and zh interpolation.
    await setLocale('en');
    expect(t('pro.more', { n: 1 })).toBe('Show 1 more key group');
    expect(t('pro.more', { n: 5 })).toBe('Show 5 more key groups');
    expect(t('pro.search', { n: 47 })).toBe('Search 47 players');
    expect(t('pro.rtSplit', { press: '0.4', release: '0.55' })).toBe('RT 0.4 press / 0.55 release mm');

    await setLocale('vi');
    expect(t('pro.more', { n: 1 })).toBe('Xem thêm 1 nhóm phím');
    expect(t('pro.more', { n: 5 })).toBe('Xem thêm 5 nhóm phím');
    expect(t('pro.search', { n: 47 })).toBe('Tìm trong 47 tuyển thủ');

    await setLocale('zh');
    expect(t('pro.more', { n: 1 })).toBe('再显示 1 组按键');
    expect(t('pro.more', { n: 5 })).toBe('再显示 5 组按键');
    expect(t('pro.search', { n: 47 })).toBe('在 47 位选手中搜索');
  });
});

function stripAtMedia(css: string): string {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let out = '';
  let i = 0;
  while (i < clean.length) {
    const at = clean.indexOf('@media', i);
    if (at === -1) {
      out += clean.slice(i);
      break;
    }
    out += clean.slice(i, at);
    const open = clean.indexOf('{', at);
    if (open === -1) break;
    let depth = 1;
    let j = open + 1;
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth++;
      else if (clean[j] === '}') depth--;
      j++;
    }
    i = j;
  }
  return out;
}

describe('ProPresetsDialog compiled CSS', () => {
  it('keeps wide .pro__list scrolling (max-height 460px, overflow-y auto) and .pro__date nowrap', () => {
    const file = 'src/components/performance/ProPresetsDialog.vue';
    const src = readFileSync(resolve(file), 'utf8');
    const { descriptor } = parse(src);
    const scopedBlock = descriptor.styles.find((s) => s.scoped);
    expect(scopedBlock).toBeDefined();

    const compiled = compileStyle({
      source: scopedBlock!.content,
      filename: file,
      id: 'data-v-test',
      scoped: true,
    });
    expect(compiled.errors).toEqual([]);

    const wideCss = stripAtMedia(compiled.code);

    const listMatch = wideCss.match(/\.pro__list\[data-v-test\]\s*\{([^}]*)\}/);
    expect(listMatch, 'wide .pro__list rule missing').not.toBeNull();
    expect(listMatch![1]).toMatch(/max-height:\s*460px\b/);
    expect(listMatch![1]).toMatch(/overflow-y:\s*auto\b/);

    const dateMatch = wideCss.match(/\.pro__date\[data-v-test\]\s*\{([^}]*)\}/);
    expect(dateMatch, '.pro__date rule missing').not.toBeNull();
    expect(dateMatch![1]).toMatch(/white-space:\s*nowrap\b/);
  });
});
