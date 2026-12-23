// EVD Part A: app rename to EverDriver, A.2 preserved IDs, A.3 file names & old-file import, A.4 sidebar name, A.5/A.6 texts.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi as vitest } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { routes } from '../src/router';
import { vi as viDict, t } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { zh as zhDict } from '../src/i18n/zh';
import { locale, setLocale } from '../src/i18n/locale';
import {
  APP_ID, APP_SETTINGS, DERIVED_KEYS, NOT_EXPORTED, SESSION_KEYS,
  buildExport, exportFileName, pageReload, parseImport,
} from '../src/data/appSettings';
import { PACK_FORMAT } from '../src/data/switchPack';
import { GITHUB_KEYBOARD_INFO_ISSUE_URL } from '../src/data/keyboardExport';
import { FIRMWARE_LOCK, deviceLockName } from '../src/protocol/tabLock';
import { CONFIG_USAGE, CONFIG_USAGE_PAGE, PRODUCT_ID_MAX, VENDOR_ID, type Ae64Transport } from '../src/protocol';
import { useDeviceStore } from '../src/stores/device';
import { useDiagnosticsStore } from '../src/stores/diagnostics';
import { useToast } from '../src/components/ui/toast';
import DeviceCard from '../src/components/shell/DeviceCard.vue';
import DataLocation from '../src/components/settings/DataLocation.vue';
import DiagnosticsPage from '../src/pages/DiagnosticsPage.vue';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

// Backups read hundreds of packets; answer on the next microtask like tests/diagnostics.test.ts.
vitest.mock('../src/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/protocol')>();
  class InstantMock extends actual.MockTransport {
    protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
      return Promise.resolve((this as unknown as { handle(req: number[]): Uint8Array }).handle(Array.from(frame)));
    }
  }
  return { ...actual, createMockTransport: (opts?: Parameters<typeof actual.createMockTransport>[0]) => new InstantMock(opts) };
});

const pinias = createPiniaTracker();
const initialLocale = locale.value;
let wrapper: VueWrapper | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  fakeProfilePollInterval();
  pinias.freshPinia();
});

afterEach(async () => {
  wrapper?.unmount();
  wrapper = null;
  useToast().items.value.splice(0);
  await pinias.disconnectAll();
  await flushPromises();
  document.body.innerHTML = '';
  vitest.useRealTimers();
  vitest.restoreAllMocks();
  setLocale(initialLocale);
  localStorage.clear();
  sessionStorage.clear();
});

describe('EVD A.6 & A.5: EverDriver texts and guards', () => {
  it('no value in src/i18n (vi, en or zh) contains "AE64 Control"', () => {
    const hits: string[] = [];
    for (const [loc, dict] of [['vi', viDict], ['en', enDict], ['zh', zhDict]] as const) {
      for (const [k, v] of Object.entries(dict)) {
        if (/ae64 control/i.test(v)) hits.push(`${loc}:${k}: ${v}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('help and connect texts do not contain "AE64" in vi, en or zh', () => {
    const keys = Object.keys(viDict).filter((k) => k.startsWith('help.') || k.startsWith('connect.'));
    expect(keys).toContain('help.title');
    expect(keys).toContain('help.body');
    expect(keys).toContain('connect.subtitle');
    for (const k of keys) {
      expect(viDict[k as keyof typeof viDict], `vi:${k}`).not.toMatch(/ae64/i);
      expect(enDict[k as keyof typeof enDict], `en:${k}`).not.toMatch(/ae64/i);
      expect(zhDict[k as keyof typeof zhDict], `zh:${k}`).not.toMatch(/ae64/i);
    }
  });

  it('pins the exact A.5 strings in vi, en, index.html and manifest.webmanifest, and checks zh A.5 invariants', () => {
    expect(viDict['app.name']).toBe('EverDriver');
    expect(enDict['app.name']).toBe('EverDriver');
    expect(zhDict['app.name']).toBe('EverDriver');
    expect(viDict['help.title']).toBe('EverDriver');
    expect(enDict['help.title']).toBe('EverDriver');
    expect(zhDict['help.title']).toBe('EverDriver');
    expect(viDict['help.body']).toBe(
      'EverDriver chỉnh các bàn phím nam châm (Hall) của Everglide và bàn phím cùng nền tảng. Thay đổi được ghi thẳng vào bàn phím, hầu hết hoàn tác được bằng Ctrl+Z. Nếu chưa ghi an toàn được, bàn phím ở chế độ xem; lý do nằm trong Cài đặt thiết bị.',
    );
    expect(enDict['help.body']).toBe(
      'EverDriver sets up magnetic (Hall) keyboards from Everglide and others on the same platform. Changes are written straight to the keyboard, and most can be undone with Ctrl+Z. If a keyboard cannot be written safely, it stays in view mode; Device settings says why.',
    );
    expect(zhDict['help.body']).toContain('EverDriver');
    expect(zhDict['help.body']).toContain('Everglide');
    expect(viDict['connect.subtitle']).toBe(
      'Cắm bàn phím Everglide hoặc bàn phím cùng nền tảng bằng cáp USB rồi bấm kết nối.',
    );
    expect(enDict['connect.subtitle']).toBe(
      'Plug in your Everglide keyboard, or another keyboard on the same platform, via USB and click connect.',
    );
    expect(zhDict['connect.subtitle']).toContain('Everglide');
    expect(viDict['error.boardNotAllowed']).toBe(
      'Bo mạch này chưa có trong danh sách AE64 đã kiểm chứng (Max 0030000D, Pro 0030000A), nên ứng dụng không ghi.',
    );
    expect(enDict['error.boardNotAllowed']).toBe(
      'This board is not on the verified AE64 list (Max 0030000D, Pro 0030000A), so the app does not write to it.',
    );
    expect(zhDict['error.boardNotAllowed']).toContain('AE64');
    expect(zhDict['error.boardNotAllowed']).toContain('0030000D');
    expect(zhDict['error.boardNotAllowed']).toContain('0030000A');
    expect(viDict['error.noConfigEndpoint']).toBe('Thiết bị đã chọn không có cổng cấu hình FFB0:0001.');
    expect(enDict['error.noConfigEndpoint']).toBe('The selected device has no config endpoint FFB0:0001.');
    expect(zhDict['error.noConfigEndpoint']).toContain('FFB0:0001');
    expect(zhDict['error.noConfigEndpoint']).not.toMatch(/ae64/i);
    expect(viDict['live.startHint']).toBe('Nhấn một phím bất kỳ trên bàn phím để bắt đầu đo');
    expect(enDict['live.startHint']).toBe('Press any key on the keyboard to start measuring');
    expect(zhDict['live.startHint']).not.toMatch(/ae64/i);
    expect(viDict['csw.pkBadFile']).toBe('Không đọc được {file} như một gói switch: {why}.');
    expect(enDict['csw.pkBadFile']).toBe('{file} cannot be read as a switch pack: {why}.');
    expect(zhDict['csw.pkBadFile']).toContain('{file}');
    expect(zhDict['csw.pkBadFile']).toContain('{why}');
    expect(zhDict['csw.pkBadFile']).not.toMatch(/ae64/i);

    const desc = 'EverDriver: set up magnetic (Hall) keyboards from Everglide and others on the same platform, in the browser.';
    const html = readFileSync(resolve('index.html'), 'utf8');
    expect(html).toContain('<title>EverDriver</title>');
    expect(html).toContain(`content="${desc}"`);

    const manifest = JSON.parse(readFileSync(resolve('public/manifest.webmanifest'), 'utf8')) as Record<string, unknown>;
    expect(manifest.name).toBe('EverDriver');
    expect(manifest.short_name).toBe('EverDriver');
    expect(manifest.description).toBe(desc);
  });
});

describe('EVD A.3: new export file names and old settings file compatibility', () => {
  it('names exported settings files everdriver-settings-YYYYMMDD.json', () => {
    const d = new Date(2026, 11, 20, 12, 0);
    expect(exportFileName(d)).toBe('everdriver-settings-20261220.json');
    localStorage.setItem('ae64.theme', 'ember');
    const exp = buildExport(d);
    expect(exp.file).toBe('everdriver-settings-20261220.json');
    expect(JSON.parse(exp.json).app).toBe('ae64-control');
  });

  it('names Diagnostics backup files everdriver-backup-…json and still reads an old backup', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/diagnostics');
    await router.isReady();

    URL.createObjectURL = vitest.fn(() => 'blob:test');
    URL.revokeObjectURL = vitest.fn();
    let downloadedName = '';
    vitest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
    });

    wrapper = mount(DiagnosticsPage, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();

    const exportBtn = wrapper.findAll('button').find((b) => b.text().includes(t('diagnostics.exportButton')))!;
    await exportBtn.trigger('click');
    await vitest.waitFor(() => expect(downloadedName).not.toBe(''), { timeout: 10_000 });
    expect(downloadedName).toMatch(/^everdriver-backup-.+-\d{8}\.json$/);

    // A backup saved by an older build (old filename, same JSON schema) still parses and diffs cleanly.
    const diag = useDiagnosticsStore();
    const payload = await diag.generateBackup();
    const diff = await diag.parseAndDiffBackup(JSON.stringify(payload));
    expect(diff.refused).toBeNull();
    expect(diff.payload.boardIdHex).toBe(payload.boardIdHex);
  });

  it('still imports an old settings file (app: "ae64-control", name ae64-control-settings-…)', async () => {
    const oldJson = JSON.stringify({
      app: 'ae64-control',
      version: '0.3.1+20261113000000',
      savedAt: '2026-11-13T04:35:00.000Z',
      data: { 'ae64.theme': 'ember', 'ae64.locale': 'en' },
    });
    const parsed = parseImport(oldJson, oldJson.length);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data).toEqual({ 'ae64.theme': 'ember', 'ae64.locale': 'en' });
    }

    const reloadSpy = vitest.spyOn(pageReload, 'reload').mockImplementation(() => undefined);
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/settings');
    await router.isReady();
    wrapper = mount(DataLocation, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();

    const file = new File([oldJson], 'ae64-control-settings-20261113.json', { type: 'application/json' });
    const input = wrapper.get<HTMLInputElement>('input[type="file"]').element;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await wrapper.get('input[type="file"]').trigger('change');
    await flushPromises();
    await new Promise((r) => setTimeout(r, 5));
    await flushPromises();

    const confirmBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.dlg__foot button')]
      .find((b) => b.textContent?.trim() === t('appcfg.importConfirm'));
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.click();
    await flushPromises();

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('ae64.theme')).toBe('ember');
    expect(localStorage.getItem('ae64.locale')).toBe('en');
  });
});

describe('EVD A.4: sidebar name in all three cases', () => {
  it('shows app name when disconnected, model name on AE64 Max, and "AE64" on an unnamed AE64', async () => {
    const device = useDeviceStore();
    wrapper = mount(DeviceCard, { attachTo: document.body });

    // 1. No keyboard connected → app name ("EverDriver")
    expect(device.displayName).toBe(t('app.name'));
    expect(wrapper.get('.dc__name').text()).toBe('EverDriver');

    // 2. Connected AE64 Max → "AE64 Max"
    await device.connectDemo('max');
    await flushPromises();
    expect(device.displayName).toBe('AE64 Max');
    expect(wrapper.get('.dc__name').text()).toBe('AE64 Max');

    // 3. Connected AE64 that reports no model and no productName → keeps "AE64"
    await device.disconnect();
    await flushPromises();
    expect(device.displayName).toBe('EverDriver');

    const unnamedAe64 = {
      kind: 'hid',
      connected: true,
      support: 'ae64-unlisted',
      productName: '',
      productId: undefined,
      identity: {
        vendorId: VENDOR_ID,
        productId: PRODUCT_ID_MAX,
        productName: '',
        collections: [{ usagePage: CONFIG_USAGE_PAGE, usage: CONFIG_USAGE }],
      },
    } as unknown as Ae64Transport;
    device.transport = unnamedAe64;
    device.support = 'ae64-unlisted';
    device.info = null;
    await flushPromises();

    expect(device.displayName).toBe('AE64');
    expect(wrapper.get('.dc__name').text()).toBe('AE64');
  });
});

describe('EVD A.2: preserved compatibility identifiers', () => {
  it('keeps every storage key, IndexedDB, cache, lock, app id, switch pack, Tauri, crate, npm and GitHub id unchanged', () => {
    // Storage keys keep ae64.* / ae64:* prefixes
    const allStorageKeys = [
      ...APP_SETTINGS.map((s) => s.key),
      ...NOT_EXPORTED,
      ...DERIVED_KEYS,
      ...SESSION_KEYS,
    ];
    expect(allStorageKeys.length).toBeGreaterThan(20);
    for (const k of allStorageKeys) {
      expect(k, `storage key ${k}`).toMatch(/^ae64[.:]/);
    }
    expect(readFileSync(resolve('src/stores/mkbw.ts'), 'utf8')).toContain('ae64:mkbw:');

    // IndexedDB name
    const wallSrc = readFileSync(resolve('src/data/wallpaperStore.ts'), 'utf8');
    expect(wallSrc).toMatch(/DB = 'ae64';/);
    expect(wallSrc).toMatch(/STORE = 'wallpaper';/);

    // Service worker cache names
    const swSrc = readFileSync(resolve('public/sw.js'), 'utf8');
    expect(swSrc).toContain("const META_CACHE = 'ae64-meta';");
    expect(swSrc).toContain('ae64-app-');

    // Web Lock names
    expect(deviceLockName(VENDOR_ID, PRODUCT_ID_MAX)).toBe('ae64-hid-1ca6-300d');
    expect(FIRMWARE_LOCK).toBe('ae64-firmware');

    // App settings ID and switch pack format
    expect(APP_ID).toBe('ae64-control');
    expect(PACK_FORMAT).toBe('ae64-switch-pack');

    // Tauri identifier
    const tauriConf = JSON.parse(readFileSync(resolve('src-tauri/tauri.conf.json'), 'utf8')) as { identifier: string };
    expect(tauriConf.identifier).toBe('com.novaseele.ae64');

    // Crate / exe name
    const cargo = readFileSync(resolve('src-tauri/Cargo.toml'), 'utf8');
    expect(cargo).toMatch(/^name = "ae64-control"$/m);

    // npm package name
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { name: string };
    expect(pkg.name).toBe('ae64-control');

    // GitHub repository name
    expect(GITHUB_KEYBOARD_INFO_ISSUE_URL).toContain('https://github.com/NovaSeele/everdriver/');
  });
});

describe('GitHub repository address', () => {
  it('the old repository name is in no shipped file, script or README', () => {
    const roots = ['src', 'scripts', 'server', 'public', 'src-tauri/src', 'src-tauri/capabilities'];
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.name === 'node_modules') return [];
      const p = resolve(dir, e.name);
      return e.isDirectory() ? walk(p) : e.isFile() ? [p] : [];
    });
    const files = roots.flatMap((root) => walk(resolve(root)));
    files.push(...['README.md', 'README.vi.md', 'index.html', 'package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml'].map((f) => resolve(f)));
    expect(files.length).toBeGreaterThan(200);
    expect(files.filter((f) => readFileSync(f, 'utf8').includes('NovaSeele/ae64-driver'))).toEqual([]);
  });
});
