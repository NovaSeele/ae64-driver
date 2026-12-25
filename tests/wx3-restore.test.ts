// WX3: Reset dialog's wallpaper line. (The old Diagnostics restore tests were replaced by QOL-2 engine/page tests in tests/qol2-*.test.ts.)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import SettingsPage from '../src/pages/SettingsPage.vue';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { useSettingsStore } from '../src/stores/settings';
import { MemoryWallpaperStore, getWallpaperStore, setWallpaperStore } from '../src/data/wallpaperStore';
import type { WallRecord } from '../src/data/wallpaperStore';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';

let w: VueWrapper | null = null;
const prevWall = getWallpaperStore();
beforeEach(() => { localStorage.clear(); setActivePinia(createPinia()); setLocale('en'); });
afterEach(() => {
  w?.unmount();
  w = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  localStorage.clear();
  setWallpaperStore(prevWall);
});

describe('Reset dialog: the wallpaper image', () => {
  const rec: WallRecord = {
    v: 1, blob: new Blob(['x'], { type: 'image/png' }), name: 'w.png', type: 'image/png', size: 1, w: 1, h: 1,
    box: { lo: [0, 0, 0], hi: [1, 1, 1] }, savedAt: 1,
  } as unknown as WallRecord;
  async function resetDialog() {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/settings');
    w = mount(SettingsPage, { global: { plugins: [router] }, attachTo: document.body });
    await vi.waitFor(() => expect(useSettingsStore().loaded).toBe(true));
    await flushPromises();
    const btn = w.get('.dl-card').findAll('.dl__actions button').find((b) => b.text() === t('appcfg.reset'))!;
    await btn.trigger('click');
    await flushPromises();
    await new Promise((r) => setTimeout(r, 5));
    await flushPromises();
    return document.body.querySelector<HTMLElement>('.dlg__panel')!;
  }

  it('an image stored: the line says it is deleted too and the exported file does not hold it', async () => {
    const store = new MemoryWallpaperStore();
    await store.put(rec);
    setWallpaperStore(store);
    const d = await resetDialog();
    const line = d.querySelector('[data-test="reset-wallpaper"]');
    expect(line?.textContent).toBe(t('appcfg.resetWallpaper'));
    expect(t('appcfg.resetWallpaper')).toMatch(/deleted.*exported file does not hold it/);
  });

  it('no image stored: no line', async () => {
    setWallpaperStore(new MemoryWallpaperStore());
    const d = await resetDialog();
    expect(d.querySelector('[data-test="reset-wallpaper"]')).toBeNull();
  });
});
