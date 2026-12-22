// Mounts every page and shell component in Simplified Chinese (zh), on both AE64 Max demo and a generic
// write-enabled mock, verifying no Vietnamese leaks into text nodes or title/aria-label/placeholder/alt,
// and reporting (without failing) any English sentences of >= 4 words. (2026-12-21-chinese-locale/TESTS.md §4)
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router';
import { nextTick } from 'vue';

declare function setImmediate(cb: () => void): unknown; // node's own; the project has no node types

vi.mock('../src/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/protocol')>();
  // Answers on a task, never on a microtask: the live loop of the Key test tab reads without a pause, and
  // with microtask replies it would never let a timer run again (the test hangs and no time limit can end it).
  class InstantMock extends actual.MockTransport {
    protected override exchange(frame: Uint8Array): Promise<Uint8Array> {
      const reply = (this as unknown as { handle(req: number[]): Uint8Array }).handle(Array.from(frame));
      return new Promise((resolve) => setImmediate(() => resolve(reply)));
    }
  }
  return {
    ...actual,
    createMockTransport: (opts?: Parameters<typeof actual.createMockTransport>[0]) => new InstantMock(opts),
  };
});

import { routes, installPerfTabGuard } from '../src/router';
import { locale, setLocale } from '../src/i18n/locale';
import { zhTexts } from '../src/i18n/load';
import { vi as viDict, t } from '../src/i18n/vi';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { useLiveStore } from '../src/stores/live';
import { useAdvancedStore } from '../src/stores/advanced';
import { useSettingsStore } from '../src/stores/settings';
import { useSelectionStore } from '../src/stores/selection';
import { useMkbwStore } from '../src/stores/mkbw';
import { useToast } from '../src/components/ui/toast';
import GamepadPage from '../src/pages/GamepadPage.vue';
import SettingsPage from '../src/pages/SettingsPage.vue';
import FirmwarePage from '../src/pages/FirmwarePage.vue';
import Sidebar from '../src/components/shell/Sidebar.vue';
import TopBar from '../src/components/shell/TopBar.vue';
import ConnectScreen from '../src/components/shell/ConnectScreen.vue';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30_000 });

const VI_LETTER = /[ăâđêôơưĂÂĐÊÔƠƯàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;
const CHECKED_ATTRS = ['title', 'aria-label', 'placeholder', 'alt'] as const;

const KEPT_EN_TERMS = new Set([
  'everdriver', 'everglide', 'ae64', 'max', 'pro', 'mock', 'usb', 'hid', 'webhid', 'xinput',
  'rapid', 'trigger', 'rappy', 'snappy', 'dks', 'mpt', 'mt', 'tgl', 'socd', 'rs', 'led', 'leds',
  'rgb', 'hex', 'adc', 'kib', 'wpm', 'mm', 'ms', 'hz', 'dpi', 'wasd', 'fn', 'fn1', 'fn2', 'fn3',
  'ctrl', 'shift', 'alt', 'win', 'esc', 'tab', 'enter', 'space', 'del', 'ins', 'home', 'end',
  'pgup', 'pgdn', 'pageup', 'pagedown', 'caps', 'num', 'scroll', 'lock', 'print', 'screen',
  'left', 'right', 'up', 'down', 'play', 'pause', 'next', 'prev', 'stop', 'mute', 'vol', 'media',
  'windows', 'macos', 'chrome', 'edge', 'github', 'issues', 'nord', 'dracula', 'telex', 'vni',
  'unicode', 'english', 'language', 'utc', 'id', 'crc', 'sha', 'agp1', 'reset', 'link', 'power',
  'sleep', 'wake', 'calc', 'mail', 'www', 'back', 'forward', 'refresh', 'search', 'favorites',
  'my', 'computer', 'brightness', 'app', 'menu', 'gui', 'meta', 'cmd', 'opt', 'backspace',
]);

interface DomEntry {
  where: string;
  text: string;
  insideTypingPrompt: boolean;
}

function walkDom(root: HTMLElement): DomEntry[] {
  const out: DomEntry[] = [];
  const walk = (node: Node, insideTypingPrompt: boolean): void => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE') return;
      const inPrompt = insideTypingPrompt || el.classList.contains('tt__words') || el.classList.contains('tt-words') || el.classList.contains('tt__box');
      for (const attr of CHECKED_ATTRS) {
        const val = el.getAttribute(attr);
        if (val && val.trim()) {
          out.push({ where: `${attr} on <${tag.toLowerCase()}>`, text: val.trim(), insideTypingPrompt: inPrompt });
        }
      }
      for (const child of el.childNodes) walk(child, inPrompt);
    } else if (node.nodeType === Node.TEXT_NODE) {
      const val = node.textContent?.trim();
      if (val) {
        const parentTag = node.parentElement?.tagName.toLowerCase() ?? 'text';
        out.push({ where: `text in <${parentTag}>`, text: val, insideTypingPrompt });
      }
    }
  };
  walk(root, false);
  return out;
}

function isAllowedVietnamese(text: string): boolean {
  if (text === 'Tiếng Việt') return true;
  if (text === '语言 / Language / Ngôn ngữ') return true;
  return false;
}

export function findVietnameseInDom(root: HTMLElement): string[] {
  const hits: string[] = [];
  for (const entry of walkDom(root)) {
    if (isAllowedVietnamese(entry.text)) continue;
    // tt.how includes the Vietnamese tone-placement example "（hoà / hòa）" identically in en and zh.
    const cleaned = entry.text.replace('（hoà / hòa）', '');
    if (VI_LETTER.test(cleaned)) {
      hits.push(`[${entry.where}] ${entry.text}`);
    }
  }
  return hits;
}

function findEnglishSentencesInDom(root: HTMLElement, pageTag: string): string[] {
  const hits: string[] = [];
  for (const entry of walkDom(root)) {
    if (entry.insideTypingPrompt) continue;
    for (const m of entry.text.matchAll(/[A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*){3,}/g)) {
      const words = m[0].split(/\s+/);
      const nonKept = words.filter((w) => !KEPT_EN_TERMS.has(w.toLowerCase()));
      if (nonKept.length >= 2) {
        hits.push(`${pageTag} [${entry.where}]: ${m[0]}`);
      }
    }
  }
  return hits;
}

const pinias = createPiniaTracker();
const initialLocale = locale.value;
const mounted: VueWrapper[] = [];
const englishReport = new Set<string>();

function makeRouter(): Router {
  const r = createRouter({ history: createMemoryHistory(), routes });
  installPerfTabGuard(r);
  return r;
}

async function mountPage(comp: object, path: string, router = makeRouter()): Promise<{ wrapper: VueWrapper; router: Router }> {
  await router.push(path);
  await router.isReady();
  const wrapper = mount(comp as never, {
    global: { plugins: [router] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  await nextTick();
  return { wrapper, router };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const requestCount = (): number => useDeviceStore().transport?.stats.requests ?? 0;

/** Wait until the page has stopped reading the keyboard, so the text is checked in its final state. */
async function settle(): Promise<void> {
  await vi.waitFor(async () => {
    const before = requestCount();
    await wait(15);
    expect(requestCount(), 'the page still reads the keyboard').toBe(before);
  }, { timeout: 10_000, interval: 1 });
  await flushPromises();
  await nextTick();
}

/** Stay on the Key test tab longer than its 40 ms pause poll, until the loop has really read the keyboard. */
async function stayOnKeyTest(): Promise<void> {
  const live = useLiveStore();
  await vi.waitFor(() => expect(live.running).toBe(true), { timeout: 10_000, interval: 5 });
  await wait(60);
  const { version } = live.data;
  await vi.waitFor(() => expect(live.data.version).toBeGreaterThan(version), { timeout: 10_000, interval: 5 });
  await flushPromises();
  await nextTick();
}

function unmountAll(): void {
  useLiveStore().stop();
  useLightingStore().stopLivePolling();
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
}

function assertCleanPage(tag: string): void {
  const viHits = findVietnameseInDom(document.body);
  expect(viHits, `Vietnamese text found on ${tag}`).toEqual([]);
  for (const s of findEnglishSentencesInDom(document.body, tag)) {
    englishReport.add(s);
  }
}

async function sweepPages(mode: 'ae64' | 'generic'): Promise<void> {
  // 1. Shell: Sidebar (+ Help/Update dialog) and TopBar
  {
    const { wrapper } = await mountPage(Sidebar, '/overview');
    assertCleanPage(`${mode}:Sidebar`);
    const helpBtn = wrapper.find('button[aria-haspopup="dialog"]');
    expect(helpBtn.exists()).toBe(true);
    await helpBtn.trigger('click');
    await settle();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    assertCleanPage(`${mode}:Sidebar:HelpDialog`);
    unmountAll();
  }
  {
    await mountPage(TopBar, '/overview');
    assertCleanPage(`${mode}:TopBar`);
    unmountAll();
  }

  // 2. OverviewPage
  {
    await mountPage(RouterView, '/overview');
    await vi.waitFor(() => {
      expect(usePerformanceStore().loading).toBe(false);
      expect(useSettingsStore().loading).toBe(false);
    }, { timeout: 10_000, interval: 5 });
    await settle();
    assertCleanPage(`${mode}:OverviewPage`);
    unmountAll();
  }

  // 3. PerformancePage (all available tabs + dialogs/editors)
  {
    const tabs = mode === 'ae64'
      ? (['travel', 'advanced', 'switch', 'calibration', 'test'] as const)
      : (['travel', 'advanced', 'switch', 'test'] as const);
    for (const tab of tabs) {
      useSelectionStore().select(0, 'replace');
      const { wrapper } = await mountPage(RouterView, `/performance?tab=${tab}`);
      if (tab === 'travel' || tab === 'switch') {
        await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10_000, interval: 5 });
      } else if (tab === 'advanced') {
        await vi.waitFor(() => expect(useAdvancedStore().loading).toBe(false), { timeout: 10_000, interval: 5 });
      }
      if (tab === 'test') await stayOnKeyTest();
      else await settle();
      assertCleanPage(`${mode}:PerformancePage:${tab}`);

      if (tab === 'advanced') {
        for (const typeBtn of wrapper.findAll('.type')) {
          if (!(typeBtn.element as HTMLButtonElement).disabled) {
            await typeBtn.trigger('click');
            await settle();
            assertCleanPage(`${mode}:PerformancePage:advanced:${typeBtn.attributes('data-type') ?? 'editor'}`);
          }
        }
      }
      unmountAll();
    }
  }

  // 4. ProfilesPage (+ rename dialog when enabled)
  {
    const { wrapper } = await mountPage(RouterView, '/profiles');
    await vi.waitFor(() => expect(usePerformanceStore().loading).toBe(false), { timeout: 10_000, interval: 5 });
    await settle();
    assertCleanPage(`${mode}:ProfilesPage`);
    const renameBtn = wrapper.find('.pfc__top .ibtn');
    if (renameBtn.exists() && !(renameBtn.element as HTMLButtonElement).disabled) {
      await renameBtn.trigger('click');
      await settle();
      assertCleanPage(`${mode}:ProfilesPage:RenameDialog`);
    }
    unmountAll();
  }

  // 5. TypingPage
  {
    await mountPage(RouterView, '/typing');
    await settle();
    assertCleanPage(`${mode}:TypingPage`);
    unmountAll();
  }

  // 6. KeymapPage (+ layer tabs + KeyPicker + restore-default dialog on AE64)
  {
    useSelectionStore().select(0, 'replace');
    const { wrapper } = await mountPage(RouterView, '/keymap');
    await vi.waitFor(() => expect(useKeymapStore().loading).toBe(false), { timeout: 10_000, interval: 5 });
    await settle();
    assertCleanPage(`${mode}:KeymapPage:Main`);
    for (const tab of wrapper.findAll('[role="tab"]')) {
      await tab.trigger('click');
      await settle();
      assertCleanPage(`${mode}:KeymapPage:${tab.text().trim()}`);
    }
    const restoreBtn = wrapper.find('button.kaside__restore');
    if (restoreBtn.exists() && !(restoreBtn.element as HTMLButtonElement).disabled) {
      await restoreBtn.trigger('click');
      await settle();
      if (mode === 'ae64') await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull(), { timeout: 10_000, interval: 5 });
      assertCleanPage(`${mode}:KeymapPage:RestoreDialog`);
    }
    unmountAll();
  }

  // 7. MacroPage
  {
    await mountPage(RouterView, '/macro');
    await settle();
    assertCleanPage(`${mode}:MacroPage`);
    unmountAll();
  }

  // 8. LightingPage (keys + strip tabs)
  {
    const { wrapper } = await mountPage(RouterView, '/lighting');
    await vi.waitFor(() => expect(useLightingStore().loading).toBe(false), { timeout: 10_000, interval: 5 });
    await settle();
    assertCleanPage(`${mode}:LightingPage:keys`);
    const stripTab = wrapper.find('[role="tab"][data-id="strip"]');
    if (stripTab.exists()) {
      await stripTab.trigger('click');
      await settle();
      assertCleanPage(`${mode}:LightingPage:strip`);
    }
    unmountAll();
  }

  // 9. GamepadPage (mounted directly so router guard does not redirect)
  {
    await mountPage(GamepadPage, '/overview');
    await settle();
    assertCleanPage(`${mode}:GamepadPage`);
    unmountAll();
  }

  // 10. SettingsPage (+ DataLocation reset dialog)
  {
    const { wrapper } = await mountPage(RouterView, '/settings');
    await vi.waitFor(() => expect(useSettingsStore().loading).toBe(false), { timeout: 10_000, interval: 5 });
    await settle();
    assertCleanPage(`${mode}:SettingsPage`);
    const resetBtn = wrapper.findAll('button').find((b) => b.text().trim() === t('appcfg.reset'));
    expect(resetBtn).toBeDefined();
    if (resetBtn && !(resetBtn.element as HTMLButtonElement).disabled) {
      await resetBtn.trigger('click');
      await settle();
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
      assertCleanPage(`${mode}:SettingsPage:ResetDialog`);
    }
    unmountAll();
  }

  // 11. DiagnosticsPage
  {
    await mountPage(RouterView, '/diagnostics');
    await settle();
    assertCleanPage(`${mode}:DiagnosticsPage`);
    unmountAll();
  }

  // 12. FirmwarePage (mounted directly so labs/hidden guard does not redirect)
  {
    await mountPage(FirmwarePage, '/firmware');
    await settle();
    assertCleanPage(`${mode}:FirmwarePage`);
    unmountAll();
  }
}

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  installLocks();
  fakeProfilePollInterval();
  pinias.freshPinia();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1200 } }]); }
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: false,
    status: 404,
    json: async () => ({}),
    text: async () => '',
  }));
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  const res = await setLocale('zh');
  expect(res).toBe('ok');
});

afterEach(async () => {
  unmountAll();
  useToast().items.value.splice(0);
  await pinias.disconnectAll();
  await flushPromises();
  removeLocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await setLocale(initialLocale);
  localStorage.clear();
  sessionStorage.clear();
});

afterAll(() => {
  if (englishReport.size > 0) {
    console.info(`[zh-pages] English sentences (>= 4 words) found in zh (${englishReport.size}):\n` + [...englishReport].join('\n'));
  }
});

describe('zh mounted pages audit', () => {
  it('ConnectScreen (disconnected) shows no Vietnamese text in zh', async () => {
    await mountPage(ConnectScreen, '/overview');
    assertCleanPage('disconnected:ConnectScreen');
  });

  it('every page and cheap dialog/tab shows no Vietnamese text on AE64 Max demo in zh', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    expect(device.status).toBe('connected');
    await sweepPages('ae64');
  });

  it('every page and cheap dialog/tab shows no Vietnamese text on generic write mock (g75) in zh', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g75', { latencyMs: 0 });
    await waitForAutoWrites(useMkbwStore());
    expect(device.status).toBe('connected');
    await sweepPages('generic');
  });

  it('proves assertCleanPage fails when a Vietnamese text appears on SettingsPage', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');
    const orig = zhTexts.value;
    // Inject a Vietnamese value for one SettingsPage key to prove assertCleanPage fails on a leak.
    zhTexts.value = { ...orig!, 'settings.systemMode': viDict['settings.systemMode'] };
    try {
      await mountPage(SettingsPage, '/settings');
      await vi.waitFor(() => expect(useSettingsStore().loading).toBe(false), { timeout: 10_000, interval: 5 });
      await flushPromises();
      const hits = findVietnameseInDom(document.body);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.some((h) => h.includes(viDict['settings.systemMode']))).toBe(true);
      expect(() => assertCleanPage('ae64:SettingsPage')).toThrow(/Vietnamese text found on ae64:SettingsPage/);
    } finally {
      zhTexts.value = orig;
    }
  });
});
