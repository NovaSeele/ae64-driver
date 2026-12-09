// DESIGN v6.49 P8 / D-3 (updating F-R147-1 / F-R147-2): help.body, README Safety sections, and every mkbw.*
// string match automatic local backup + auto-on with no turn-on steps, no turn-off control, no server wording,
// and "on this computer" / "trên máy này" rather than "this browser" / "trình duyệt này".
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import { en } from '../src/i18n/en';
import { mkbwEn } from '../src/i18n/en/mkbw';
import { mkbwVi } from '../src/i18n/mkbw';
import { vi } from '../src/i18n/vi';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useMkbwStore } from '../src/stores/mkbw';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

function readmeSection(name: string, heading: string): string {
  const raw = readFileSync(resolve(name), 'utf8').replace(/\r\n/g, '\n');
  const start = raw.indexOf(`## ${heading}\n`);
  if (start < 0) throw new Error(`Missing heading "## ${heading}" in ${name}`);
  const rest = raw.slice(start + heading.length + 4);
  const next = rest.search(/^## /m);
  return flat(next < 0 ? rest : rest.slice(0, next));
}

const FORBIDDEN = [
  /Bật ghi cho/i,
  /Turn on writes/i,
  /Read and save a backup/i,
  /Đọc và lưu bản sao lưu/i,
  /I have saved the backup file somewhere safe/i,
  /Tôi đã lưu tệp sao lưu ở nơi an toàn/i,
  /from step 1/i,
  /từ bước 1/i,
  /Tắt ghi/,
  /Turn off writes/i,
  /\bserver\b/i,
  /máy chủ/i,
];

const NO_THIS_BROWSER = [/this browser/i, /trình duyệt này/i];

describe('v6.49 help, README Safety, mkbw texts, and removed UI controls (P8, D-3)', () => {
  it('en help.body describes auto-on backup on this computer with no forbidden phrases', () => {
    const body = en['help.body'];
    expect(body).toContain('saves a backup of the profile in use on this computer');
    expect(body).toContain('turns writes on by itself');
    expect(body).toContain('read back from the keyboard');
    expect(body).toContain('not uploaded anywhere');
    expect(body).toContain(`stays in view mode and ${en['page.settings']} says why`);
    expect(body).toContain('not on the verified list stays in view mode');
    for (const re of [...FORBIDDEN, ...NO_THIS_BROWSER]) expect(body).not.toMatch(re);
  });

  it('vi help.body describes auto-on backup on this computer with no forbidden phrases', () => {
    const body = vi['help.body'];
    expect(body).toContain('lưu bản sao lưu của profile đang dùng trên máy này');
    expect(body).toContain('tự bật ghi');
    expect(body).toContain('đọc lại từ phím');
    expect(body).toContain('không được tải lên đâu cả');
    expect(body).toContain(`ở chế độ xem và ${vi['page.settings']} cho biết lý do`);
    expect(body).toContain('chưa nằm trong danh sách đã kiểm chứng vẫn ở chế độ xem');
    for (const re of [...FORBIDDEN, ...NO_THIS_BROWSER]) expect(body).not.toMatch(re);
  });

  it('mkb.banner.body (R148-1) remains unchanged in en and vi', () => {
    expect(en['mkb.banner.body']).toBe('{name} has not been verified with AE64 Control. Writes are off.');
    expect(vi['mkb.banner.body']).toBe('{name} chưa được kiểm chứng với AE64 Control. Ghi đang tắt.');
  });

  it('every mkbw.* string in vi and en avoids forbidden phrases, and readingBody avoids this browser', () => {
    for (const [k, val] of Object.entries(mkbwVi)) {
      for (const re of FORBIDDEN) expect(val, `vi ${k}`).not.toMatch(re);
    }
    for (const [k, val] of Object.entries(mkbwEn)) {
      for (const re of FORBIDDEN) expect(val, `en ${k}`).not.toMatch(re);
    }
    expect(mkbwVi['mkbw.banner.readingBody']).toContain('trên máy này');
    expect(mkbwEn['mkbw.banner.readingBody']).toContain('on this computer');
    for (const re of NO_THIS_BROWSER) {
      expect(mkbwVi['mkbw.banner.readingBody']).not.toMatch(re);
      expect(mkbwEn['mkbw.banner.readingBody']).not.toMatch(re);
    }
  });

  it('README.md Safety section uses on-this-computer auto-on wording and no forbidden phrases', () => {
    const section = readmeSection('README.md', 'Safety');
    expect(section).toContain('in local storage on this computer');
    expect(section).toContain('then turns writes on by itself');
    expect(section).toContain('Nothing is uploaded');
    expect(section).toContain('the save command is sent only when the read-back matches');
    expect(section).toContain('An AE64 with a board not on the verified list only reads');
    for (const re of [...FORBIDDEN, ...NO_THIS_BROWSER]) expect(section).not.toMatch(re);
  });

  it('README.vi.md An toàn section uses trên-máy-này auto-on wording and no forbidden phrases', () => {
    const section = readmeSection('README.vi.md', 'An toàn');
    expect(section).toContain('trên máy này');
    expect(section).toContain('tự bật ghi');
    expect(section).toContain('Không có gì được tải lên');
    expect(section).toContain('lệnh lưu chỉ được gửi khi giá trị đọc lại khớp');
    expect(section).toContain('chưa nằm trong danh sách đã kiểm chứng thì chỉ đọc');
    for (const re of [...FORBIDDEN, ...NO_THIS_BROWSER]) expect(section).not.toMatch(re);
  });

  describe('banner and card render no removed turn-on / turn-off testids (MP-6)', () => {
    const pinias = createPiniaTracker();
    const removedTestIds = [
      'view-mode-turn-off',
      'mkbw-turn-off',
      'mkbw-step1',
      'mkbw-step2',
      'mkbw-step3',
      'mkbw-step4',
    ];

    beforeEach(() => {
      localStorage.clear();
      installLocks();
      fakeProfilePollInterval();
      pinias.freshPinia();
    });

    afterEach(async () => {
      await pinias.disconnectAll();
      removeLocks();
      localStorage.clear();
    });

    it('omits all removed controls in ViewModeBanner and GenericWriteCard', async () => {
      const router = createRouter({ history: createMemoryHistory(), routes });
      await router.push('/settings');
      await router.isReady();
      const device = useDeviceStore();
      const mkbw = useMkbwStore();
      const banner = mount(ViewModeBanner, { global: { plugins: [router] } });
      const card = mount(GenericWriteCard, { global: { plugins: [router] } });
      try {
        await device.connectGenericMock('g60', { latencyMs: 0 });
        await waitForAutoWrites(mkbw);
        await flushPromises();
        expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
        for (const id of removedTestIds) {
          expect(banner.find(`[data-testid="${id}"]`).exists(), `banner ${id}`).toBe(false);
          expect(card.find(`[data-testid="${id}"]`).exists(), `card ${id}`).toBe(false);
        }
      } finally {
        banner.unmount();
        card.unmount();
      }
    });
  });
});
