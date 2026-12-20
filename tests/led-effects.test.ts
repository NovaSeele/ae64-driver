import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, getActivePinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { LED_EFFECTS, effectHint, effectName } from '../src/data/ledEffects';
import { setLocale } from '../src/i18n/locale';
import { useDeviceStore } from '../src/stores/device';
import { useLightingStore } from '../src/stores/lighting';
import LightingPage from '../src/pages/LightingPage.vue';

const MAX = '0030000d';
const PRO = '0030000a';

describe('effect names', () => {
  it('shows the recorded names in vi and en', () => {
    expect(effectName(MAX, 0, 3, 'vi')).toBe('Sóng dọc');
    expect(effectName(MAX, 0, 3, 'en')).toBe('Vertical wave');
    expect(effectName(MAX, 0, 16, 'en')).toBe('Bouncing glow'); // FXP §6: a glow sliding along the diagonal
    expect(effectName(MAX, 0, 16, 'vi')).toBe('Đốm nảy');
    expect(effectName(MAX, 1, 4, 'vi')).toBe('Sóng đối xứng');
    expect(effectName(PRO, 0, 4, 'en')).toBe('Ripple');
  });

  it('has numbers only for 6, 7, 9 and the Pro 20, and for unknown boards', () => {
    for (const n of [6, 7, 9]) expect(effectName(MAX, 0, n, 'vi')).toBeNull();
    expect(effectName(PRO, 0, 20, 'en')).toBeNull();
    expect(effectName(MAX, 0, 20, 'en')).toBeNull();
    expect(effectName('deadbeef', 0, 3, 'en')).toBeNull();
    expect(effectName(undefined, 0, 3, 'en')).toBeNull();
    expect(effectName(MAX, 1, 6, 'en')).toBeNull();
  });

  it('17–19 are the reactive effects (key, spread, row), each with the typing hint', () => {
    const names: Record<number, [string, string]> = {
      17: ['Phản hồi khi gõ', 'Reactive'], 18: ['Phản hồi lan', 'Reactive spread'], 19: ['Phản hồi hàng', 'Reactive row'],
    };
    for (const n of [17, 18, 19]) {
      expect(effectName(MAX, 0, n, 'vi')).toBe(names[n][0]);
      expect(effectName(MAX, 0, n, 'en')).toBe(names[n][1]);
      expect(effectHint(MAX, 0, n, 'vi')).toBe('Sáng khi bạn gõ phím');
      expect(effectHint(MAX, 0, n, 'en')).toBe('Lights up as you type');
    }
    expect(effectHint(MAX, 0, 3, 'en')).toBeNull();
  });

  it('every sure effect has a non-empty zh name and reactive effects have the zh hint', () => {
    for (const [board, areas] of Object.entries(LED_EFFECTS)) {
      for (const area of [0, 1] as const) {
        for (const e of areas[area]) {
          if (!e.sure) continue;
          const zh = effectName(board, area, e.n, 'zh');
          expect(zh, `Missing zh name for board ${board} area ${area} effect ${e.n}`).toBeTruthy();
        }
      }
    }

    const keyZh: Record<number, string> = {
      1: '静态', 2: '横向波浪', 3: '纵向波浪', 4: '涟漪', 5: '螺旋', 8: '呼吸',
      10: '颜色擦除', 11: '弧形波浪', 12: '正弦波', 13: '随机颜色', 14: '闪烁',
      15: '星光', 16: '弹跳光斑', 17: '按键响应', 18: '按键响应扩散', 19: '按键响应整行',
    };
    for (const [n, expected] of Object.entries(keyZh)) {
      expect(effectName(MAX, 0, Number(n), 'zh')).toBe(expected);
    }
    const stripZh: Record<number, string> = {
      1: '静态', 2: '追逐', 3: '呼吸', 4: '对称波浪', 5: '对称追逐',
    };
    for (const [n, expected] of Object.entries(stripZh)) {
      expect(effectName(MAX, 1, Number(n), 'zh')).toBe(expected);
    }
    for (const n of [17, 18, 19]) {
      expect(effectHint(MAX, 0, n, 'zh')).toBe('打字时亮起');
    }
    expect(effectHint(MAX, 0, 3, 'zh')).toBeNull();
  });
});

describe('Lighting page: effect names', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); setLocale('en'); });

  async function mountPage(seed: 'max' | 'pro' = 'max') {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: (e: unknown[]) => void) {}
      observe() { this.cb([{ contentRect: { width: 400 } }]); }
      disconnect() {}
    });
    setActivePinia(createPinia());
    const device = useDeviceStore();
    await device.connectDemo(seed);
    (device.transport as any).latencyMs = 0;
    const lighting = useLightingStore();
    await lighting.load();
    const page = mount(LightingPage, { global: { plugins: [getActivePinia()!], stubs: { teleport: true } } });
    await flushPromises();
    return { page, lighting };
  }

  it('labels the buttons and the column head readout; the grid stays numeric', async () => {
    setLocale('vi');
    const { page, lighting } = await mountPage();
    const btns = () => page.findAll('.effect-btn');
    expect(btns()[2].attributes('aria-label')).toBe('Hiệu ứng 3 · Sóng dọc');
    expect(btns()[2].attributes('title')).toBe('Hiệu ứng 3 · Sóng dọc');
    expect(btns()[2].find('.effect-btn__n').text()).toBe('3'); // FXP: the default view adds the icon and the name
    expect(btns()[2].find('.effect-btn__name').text()).toBe('Sóng dọc');
    expect(btns()[8].attributes('aria-label')).toBe('Hiệu ứng 9');
    expect(btns()[16].attributes('title')).toBe('Hiệu ứng 17 · Phản hồi khi gõ — Sáng khi bạn gõ phím');

    const readout = () => page.find('[data-testid="effect-readout"]');
    lighting.area0Base.mode = 2;
    await flushPromises();
    expect(readout().text()).toBe('3 · Sóng dọc');
    expect(readout().attributes('title')).toBe('Hiệu ứng 3 · Sóng dọc');
    lighting.area0Base.mode = 8;
    await flushPromises();
    expect(readout().text()).toBe('9');

    setLocale('en');
    lighting.area0Base.mode = 2;
    await flushPromises();
    expect(btns()[2].attributes('aria-label')).toBe('Effect 3 · Vertical wave');
    expect(readout().text()).toBe('3 · Vertical wave');
    page.unmount();
  });

  it('the Pro shows only the number on 20', async () => {
    setLocale('en');
    const { page } = await mountPage('pro');
    const btns = page.findAll('.effect-btn');
    expect(btns).toHaveLength(20);
    expect(btns[19].attributes('aria-label')).toBe('Effect 20');
    expect(btns[3].attributes('aria-label')).toBe('Effect 4 · Ripple');
    page.unmount();
  });
});
