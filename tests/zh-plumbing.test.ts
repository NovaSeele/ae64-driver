import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { MessageKey } from '../src/i18n/vi';

const origLanguage = Object.getOwnPropertyDescriptor(Navigator.prototype, 'language');

function setNavigatorLanguage(lang: string): void {
  Object.defineProperty(navigator, 'language', { value: lang, configurable: true });
}

function restoreNavigatorLanguage(): void {
  if (origLanguage) Object.defineProperty(navigator, 'language', origLanguage);
  else Reflect.deleteProperty(navigator, 'language');
}

describe('zh locale plumbing', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock('../src/i18n/zh');
    localStorage.clear();
    document.documentElement.lang = '';
    setNavigatorLanguage('en-US');
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../src/i18n/zh');
    vi.restoreAllMocks();
    restoreNavigatorLanguage();
    localStorage.clear();
    document.body.innerHTML = '';
  });

  it('loads zh chunk lazily then switches, sets html lang zh-CN and saves zh', async () => {
    localStorage.setItem('ae64.locale', 'vi');
    const { locale, setLocale } = await import('../src/i18n/locale');
    const { zhTexts } = await import('../src/i18n/load');
    const { t } = await import('../src/i18n/vi');

    expect(locale.value).toBe('vi');
    expect(document.documentElement.lang).toBe('vi');
    expect(zhTexts.value).toBeNull();

    const res = await setLocale('zh');
    expect(res).toBe('ok');
    expect(zhTexts.value).not.toBeNull();
    expect(locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(localStorage.getItem('ae64.locale')).toBe('zh');
    expect(t('nav.updateShort')).toBe('更新');

    // Switching away and back to zh once loaded happens synchronously before returning.
    const enPromise = setLocale('en');
    expect(locale.value).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(await enPromise).toBe('ok');

    const zhAgain = setLocale('zh');
    expect(locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(await zhAgain).toBe('ok');
  });

  it('concurrent loadZh calls share one import', async () => {
    let calls = 0;
    let resolveZh: ((mod: { zh: Record<string, string> }) => void) | undefined;
    vi.doMock('../src/i18n/zh', () => {
      calls++;
      return new Promise((res) => { resolveZh = res; });
    });

    const { loadZh, isZhLoading } = await import('../src/i18n/load');
    const p1 = loadZh();
    const p2 = loadZh();
    expect(p1).toBe(p2);
    expect(isZhLoading()).toBe(true);
    await vi.waitFor(() => expect(resolveZh).toBeDefined());
    resolveZh!({ zh: { 'nav.updateShort': '更新' } });
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(isZhLoading()).toBe(false);
    expect(calls).toBe(1);
  });

  it('failed zh load keeps language and storage, shows one toast, does not trigger chunkFailed, and allows retry', async () => {
    localStorage.setItem('ae64.locale', 'vi');
    let fail = true;
    vi.doMock('../src/i18n/zh', async () => {
      if (fail) {
        // Simulate Vite's preload error fired before dynamic import rejects.
        const ev = new Event('vite:preloadError', { cancelable: true });
        window.dispatchEvent(ev);
        throw new TypeError('Failed to fetch dynamically imported module');
      }
      return { zh: { 'nav.updateShort': '更新', 'lang.loadFailed': '无法加载中文文本' } };
    });

    const { locale } = await import('../src/i18n/locale');
    const { t } = await import('../src/i18n/vi');
    const { useToast } = await import('../src/components/ui/toast');
    const { installChunkGuard, useUpdateStore } = await import('../src/update');
    const { default: SidebarFooter } = await import('../src/components/shell/SidebarFooter.vue');

    const toast = useToast();
    toast.items.value.splice(0);

    const routerHandlers: ((e: unknown) => void)[] = [];
    const update = useUpdateStore();
    const off = installChunkGuard(
      { onError: (h: (e: unknown) => void) => { routerHandlers.push(h); return () => undefined; } } as never,
      () => update.noteChunkFailed(),
    );

    const w = mount(SidebarFooter, { attachTo: document.body });
    try {
      const zhBtn = w.find('[role="radio"][data-v="zh"]');
      await zhBtn.trigger('click');
      await flushPromises();

      expect(locale.value).toBe('vi');
      expect(document.documentElement.lang).toBe('vi');
      expect(localStorage.getItem('ae64.locale')).toBe('vi');
      expect(toast.items.value).toHaveLength(1);
      expect(toast.items.value[0].kind).toBe('error');
      expect(toast.items.value[0].text).toBe(t('lang.loadFailed'));
      expect(update.chunkFailed).toBe(false);

      // A router chunk failure is still reported as before.
      routerHandlers[0](new TypeError('Failed to fetch dynamically imported module: /assets/KeymapPage.js'));
      expect(update.chunkFailed).toBe(true);

      // Next attempt succeeds once the network is back.
      fail = false;
      vi.resetModules();
      // Keep the same loaded module instance: test retry directly on a fresh pair below.
    } finally {
      w.unmount();
      off();
      toast.items.value.splice(0);
    }

    // Verify loadZh retries after failure on the same load.ts instance.
    let attempt = 0;
    vi.doMock('../src/i18n/zh', async () => {
      attempt++;
      if (attempt === 1) throw new Error('offline');
      return { zh: { 'nav.updateShort': '更新' } };
    });
    const { loadZh, zhTexts } = await import('../src/i18n/load');
    expect(await loadZh()).toBe(false);
    expect(zhTexts.value).toBeNull();
    expect(await loadZh()).toBe(true);
    expect(zhTexts.value?.['nav.updateShort']).toBe('更新');
    expect(attempt).toBe(2);
  });

  it('a newer setLocale choice wins over an in-flight zh load and superseded failure shows no toast', async () => {
    localStorage.setItem('ae64.locale', 'vi');
    let resolveZh: ((mod: { zh: Record<string, string> }) => void) | undefined;

    vi.doMock('../src/i18n/zh', () => new Promise((res) => {
      resolveZh = res;
    }));

    const { locale, setLocale } = await import('../src/i18n/locale');
    const pZh = setLocale('zh');
    await vi.waitFor(() => expect(resolveZh).toBeDefined());
    const pEn = setLocale('en');
    expect(locale.value).toBe('en');
    expect(await pEn).toBe('ok');

    resolveZh!({ zh: { 'nav.updateShort': '更新' } });
    expect(await pZh).toBe('superseded');
    expect(locale.value).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('ae64.locale')).toBe('en');

    // Also when the superseded zh load rejects via SidebarFooter: 0 error toasts.
    vi.resetModules();
    localStorage.setItem('ae64.locale', 'vi');
    let rejectZh: ((err: unknown) => void) | undefined;
    vi.doMock('../src/i18n/zh', () => new Promise((_res, rej) => { rejectZh = rej; }));
    const { locale: loc2 } = await import('../src/i18n/locale');
    const { useToast } = await import('../src/components/ui/toast');
    const { default: SidebarFooter } = await import('../src/components/shell/SidebarFooter.vue');
    const toast = useToast();
    toast.items.value.splice(0);
    setActivePinia(createPinia());
    const w = mount(SidebarFooter, { attachTo: document.body });
    try {
      await w.find('[role="radio"][data-v="zh"]').trigger('click');
      await vi.waitFor(() => expect(rejectZh).toBeDefined());
      await w.find('[role="radio"][data-v="en"]').trigger('click');
      rejectZh!(new Error('network drop'));
      await flushPromises();
      expect(loc2.value).toBe('en');
      expect(toast.items.value).toHaveLength(0);
    } finally {
      w.unmount();
      toast.items.value.splice(0);
    }
  });

  it('fallback order is zh -> en -> vi for zh, and en -> vi for en', async () => {
    const { locale } = await import('../src/i18n/locale');
    const { zhTexts } = await import('../src/i18n/load');
    const { t, vi: viDict } = await import('../src/i18n/vi');
    const { en: enDict } = await import('../src/i18n/en');

    locale.value = 'zh';
    zhTexts.value = { 'nav.updateShort': '更新' };
    // Present in zh -> zh
    expect(t('nav.updateShort')).toBe('更新');
    // Missing in zh, present in en -> en (not vi)
    expect(t('nav.configure')).toBe(enDict['nav.configure']);
    expect(t('nav.configure')).not.toBe(viDict['nav.configure']);

    // Missing in both zh and en -> vi
    const origEn = (enDict as Record<string, string>)['nav.configure'];
    (enDict as Record<string, string | undefined>)['nav.configure'] = undefined;
    try {
      expect(t('nav.configure')).toBe(viDict['nav.configure']);
      locale.value = 'en';
      expect(t('nav.configure')).toBe(viDict['nav.configure']);
    } finally {
      (enDict as Record<string, string>)['nav.configure'] = origEn;
    }

    // Missing everywhere -> returns key itself
    expect(t('nonexistent.key' as MessageKey)).toBe('nonexistent.key');
  });

  it('saved zh start waits for the texts before resolving prepareStartLocale', async () => {
    localStorage.setItem('ae64.locale', 'zh');
    let resolveZh!: (mod: { zh: Record<string, string> }) => void;
    vi.doMock('../src/i18n/zh', () => new Promise((res) => { resolveZh = res; }));

    const { locale } = await import('../src/i18n/locale');
    const { zhTexts } = await import('../src/i18n/load');
    const { prepareStartLocale } = await import('../src/i18n/boot');
    const { t } = await import('../src/i18n/vi');

    expect(locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');

    let done = false;
    const ready = prepareStartLocale();
    expect(ready).not.toBeNull();
    void ready!.then(() => { done = true; });
    await flushPromises();
    expect(done).toBe(false);

    resolveZh({ zh: { 'move.waiting': '正在从旧地址迁移您的数据…' } });
    await ready;
    expect(done).toBe(true);
    expect(locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(zhTexts.value).not.toBeNull();
    expect(t('move.waiting')).toBe('正在从旧地址迁移您的数据…');
  });

  it('start with a failed load falls back to English without touching localStorage', async () => {
    localStorage.setItem('ae64.locale', 'zh');
    vi.doMock('../src/i18n/zh', () => Promise.reject(new Error('offline')));

    const { locale } = await import('../src/i18n/locale');
    const { prepareStartLocale } = await import('../src/i18n/boot');

    expect(locale.value).toBe('zh');
    await prepareStartLocale();
    expect(locale.value).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('ae64.locale')).toBe('zh');
  });

  it('start with a hanging load falls back to English after 10 s without touching localStorage', async () => {
    vi.useFakeTimers();
    localStorage.setItem('ae64.locale', 'zh');
    vi.doMock('../src/i18n/zh', () => new Promise(() => { /* never resolves */ }));

    const { locale } = await import('../src/i18n/locale');
    const { prepareStartLocale, START_LOCALE_TIMEOUT_MS } = await import('../src/i18n/boot');

    expect(START_LOCALE_TIMEOUT_MS).toBe(10_000);
    let done = false;
    const ready = prepareStartLocale();
    expect(ready).not.toBeNull();
    void ready!.then(() => { done = true; });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(done).toBe(false);
    expect(locale.value).toBe('zh');

    await vi.advanceTimersByTimeAsync(1);
    await ready;
    expect(done).toBe(true);
    expect(locale.value).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('ae64.locale')).toBe('zh');
  });

  it.each(['zh-CN', 'zh-TW'])('browser language %s with no saved choice starts in zh and sets html lang zh-CN', async (browserLang) => {
    setNavigatorLanguage(browserLang);
    const { locale } = await import('../src/i18n/locale');
    expect(locale.value).toBe('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
  });

  it.each([
    ['vi', 'vi-VN'],
    ['en', 'en-US'],
  ] as const)('a %s start mounts synchronously and never imports zh', async (saved, navLang) => {
    const zhFactory = vi.fn(() => ({ zh: {} }));
    vi.doMock('../src/i18n/zh', zhFactory);
    localStorage.setItem('ae64.locale', saved);
    setNavigatorLanguage(navLang);

    const { locale } = await import('../src/i18n/locale');
    const { prepareStartLocale } = await import('../src/i18n/boot');
    const { t } = await import('../src/i18n/vi');

    expect(locale.value).toBe(saved);
    expect(prepareStartLocale()).toBeNull();
    expect(t('nav.configure').length).toBeGreaterThan(0);
    expect(zhFactory).not.toHaveBeenCalled();
  });

  it('fwDate formats zh dates as YYYY年M月D日 without leading zeros and numLocale uses zh-CN', async () => {
    const { locale } = await import('../src/i18n/locale');
    const { fwDate, kib, num } = await import('../src/components/firmware/fwText');

    locale.value = 'zh';
    expect(fwDate('2026-12-21')).toBe('2026年12月21日');
    expect(fwDate('2026-01-05')).toBe('2026年1月5日');
    expect(kib(155 * 1024)).toBe('155.0');
    expect(num(262144)).toBe('262,144');
  });

  it('deniedText and deniedDesc respect zh texts when loaded', async () => {
    const { locale } = await import('../src/i18n/locale');
    const { zhTexts } = await import('../src/i18n/load');
    const { vi: viDict } = await import('../src/i18n/vi');
    const { en: enDict } = await import('../src/i18n/en');
    const { deniedDesc, deniedText } = await import('../src/lib/deniedText');

    const viRec = viDict as unknown as Record<string, string>;
    const enRec = enDict as unknown as Record<string, string>;
    const key = 'mkbw.e3.why.testReason';
    viRec[key] = 'lý do thử';
    enRec[key] = 'test reason';
    try {
      const entry = { board: '00f00001', reason: 'testReason', since: '0.3.2' };
      locale.value = 'zh';
      zhTexts.value = {
        'mkbw.e3.denied': '自 {since} 起已禁用写入：{reason}',
        'mkbw.e3.deniedNoReason': '自 {since} 起已禁用写入',
        [key]: '固件异常',
      };
      expect(deniedText(entry)).toBe('自 0.3.2 起已禁用写入：固件异常');
      expect(deniedDesc(entry)).toEqual({
        key: 'mkbw.e3.denied',
        params: { since: '0.3.2', reason: { key } },
      });

      // When reason is missing in loaded zhTexts, both fall back to deniedNoReason.
      zhTexts.value = {
        'mkbw.e3.denied': '自 {since} 起已禁用写入：{reason}',
        'mkbw.e3.deniedNoReason': '自 {since} 起已禁用写入',
      };
      expect(deniedText(entry)).toBe('自 0.3.2 起已禁用写入');
      expect(deniedDesc(entry)).toEqual({ key: 'mkbw.e3.deniedNoReason', params: { since: '0.3.2' } });
    } finally {
      delete viRec[key];
      delete enRec[key];
    }
  });

  it('SidebarFooter shows three segments (中 / VI / EN) and choosing 中 calls setLocale("zh")', async () => {
    localStorage.setItem('ae64.locale', 'en');
    const localeMod = await import('../src/i18n/locale');
    const spy = vi.spyOn(localeMod, 'setLocale');
    const { default: SidebarFooter } = await import('../src/components/shell/SidebarFooter.vue');

    const w = mount(SidebarFooter, { attachTo: document.body });
    try {
      const radios = w.findAll('[role="radio"]');
      expect(radios.map((r) => r.text().trim())).toEqual(['中', 'VI', 'EN']);
      expect(w.find('[role="radiogroup"]').attributes('aria-label')).toBe('Language / Ngôn ngữ / 语言');

      await radios[0].trigger('click');
      expect(spy).toHaveBeenCalledWith('zh');
      await vi.waitFor(() => expect(localeMod.locale.value).toBe('zh'));
      await flushPromises();

      expect(document.documentElement.lang).toBe('zh-CN');
      expect(w.find('[role="radiogroup"]').attributes('aria-label')).toBe('语言 / Language / Ngôn ngữ');
    } finally {
      w.unmount();
    }
  });
});
