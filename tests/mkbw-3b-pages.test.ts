// MKB-W step 3b-B — Page lines (F10), per-feature/per-target UI rules (MW6-44, W2, W3, W4, W5),
// and AE64 lazy-store isolation (MW6-98).
// Kills MW10a-1, MW10a-2, MW6-44 (UI), MW3-5, MW3-6, MW3-9, MW3-10, MW3-11, MW3-14 (UI).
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

import TravelTab from '../src/components/performance/TravelTab.vue';
import AdvancedTab from '../src/components/advanced/AdvancedTab.vue';
import DksEditor from '../src/components/advanced/DksEditor.vue';
import OutputPicker from '../src/components/advanced/OutputPicker.vue';
import KeymapPage from '../src/pages/KeymapPage.vue';
import LightingPage from '../src/pages/LightingPage.vue';
import ProfilesPage from '../src/pages/ProfilesPage.vue';
import ProfileSelect from '../src/components/shell/ProfileSelect.vue';
import MacroPage from '../src/pages/MacroPage.vue';
import NumberField from '../src/components/ui/NumberField.vue';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { GenericMockTransport, keycodeLabel } from '../src/protocol';
import type { GenericMockName, GenericMockOptions } from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import { usePerformanceStore } from '../src/stores/performance';
import { useAdvancedStore } from '../src/stores/advanced';
import { useKeymapStore } from '../src/stores/keymap';
import { useLightingStore } from '../src/stores/lighting';
import { useSelectionStore } from '../src/stores/selection';
import { useMkbwStore } from '../src/stores/mkbw';
import { useUserPresetsStore } from '../src/stores/userPresets';
import { useToast } from '../src/components/ui/toast';
import { installLocks, removeLocks } from './fake-locks';
import { waitForAutoWrites } from './helpers/mkbwAuto';

function holdNextAutoRead(device: ReturnType<typeof useDeviceStore>): () => void {
  const mock = device.transport as GenericMockTransport;
  const origLayout = mock.getLayoutStyle.bind(mock);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held = false;
  vi.spyOn(mock, 'getLayoutStyle').mockImplementation(async (row) => {
    if (!held) {
      held = true;
      await gate;
    }
    return origLayout(row);
  });
  return release;
}

vi.setConfig({ testTimeout: 30000 });

let pinia: Pinia;
let restorePoll: (() => void) | null = null;
const mounted: VueWrapper[] = [];

function pauseProfilePoll(): () => void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  return () => { Reflect.deleteProperty(document, 'visibilityState'); };
}

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function makeRouter(): Router {
  return createRouter({ history: createMemoryHistory(), routes });
}

async function mountComp(comp: object, routePath = '/performance'): Promise<{ wrapper: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(routePath);
  await router.isReady();
  const wrapper = mount(comp as never, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, router };
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = { latencyMs: 0 }) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  await waitForAutoWrites(mkbw);
  clearToasts();
  return { device, mkbw, mock: device.transport as GenericMockTransport };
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ------------------------------------------------------------------ F10 page lines (MW10a-1, MW10a-2)

describe('F10 locked-page lines and Macro out-of-scope notice (MW10a-1, MW10a-2)', () => {
  const PAGES = [
    { name: 'Travel', comp: TravelTab, kind: 'perf', path: '/performance' },
    { name: 'Advanced', comp: AdvancedTab, kind: 'advanced', path: '/performance?tab=advanced' },
    { name: 'Keymap', comp: KeymapPage, kind: 'keymap', path: '/keymap' },
    { name: 'Lighting', comp: LightingPage, kind: 'lightBase', path: '/lighting' },
    { name: 'Profiles', comp: ProfilesPage, kind: 'profileSelect', path: '/profiles' },
  ] as const;

  it.each(['vi', 'en'] as const)(
    'g60 backupReading (%s): every writable page shows mkbw.page.reading with no turn-on link (DESIGN v6.49 P7 / F-G-3)',
    async (loc) => {
      setLocale(loc);
      const device = useDeviceStore();
      await device.connectGenericMock('g60', { latencyMs: 0 });
      const release = holdNextAutoRead(device);

      for (const p of PAGES) {
        const { wrapper } = await mountComp(p.comp, p.path);
        const line = wrapper.find(`[data-testid="mkbw-page-line-${p.kind}"]`);
        expect(line.exists(), `${p.name} missing MkbwPageLine(${p.kind})`).toBe(true);
        expect(line.classes()).not.toContain('mkbw-line--warn');
        expect(line.text()).toBe(t('mkbw.page.reading'));
        expect(line.find('a[data-testid="mkbw-turn-on-link"]').exists()).toBe(false);
        wrapper.unmount();
        mounted.pop();
      }
      release();
      await waitForAutoWrites();
    },
  );

  it('gmiss (E4 fail) and g60 protocol 1.4 (E2 fail): all 5 pages show mkbw.page.unavailable and 0 turn-on links', async () => {
    const cases: { name: GenericMockName; opts?: GenericMockOptions; expectedReason: () => string }[] = [
      { name: 'gmiss', expectedReason: () => t('mkbw.e4.missingLayout') },
      {
        name: 'g60',
        opts: { quirks: { protocol: '1.4.0.0' } },
        expectedReason: () => t('mkbw.e2.unsupported', { name: useDeviceStore().displayName, version: '1.4.0.0' }),
      },
    ];

    for (const c of cases) {
      const device = useDeviceStore();
      await device.connectGenericMock(c.name, { latencyMs: 0, ...c.opts });
      for (const p of PAGES) {
        const { wrapper } = await mountComp(p.comp, p.path);
        const line = wrapper.find(`[data-testid="mkbw-page-line-${p.kind}"]`);
        expect(line.exists(), `${c.name}/${p.name}`).toBe(true);
        expect(line.text()).toBe(t('mkbw.page.unavailable', { reason: c.expectedReason() }));
        expect(line.find('a').exists()).toBe(false);
        wrapper.unmount();
        mounted.pop();
      }
      await device.disconnect({ flush: false });
    }
  });

  it('godd (6 profiles) writes off: all 5 profile-tagged pages show mkbw.feat.profiles and 0 turn-on links (v6.48)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('godd', { latencyMs: 0 });
    await useMkbwStore().waitForFactsRead();
    const expected = t('mkbw.page.unavailable', { reason: t('mkbw.feat.profiles', { n: 6 }) });

    for (const p of PAGES) {
      const { wrapper } = await mountComp(p.comp, p.path);
      const line = wrapper.find(`[data-testid="mkbw-page-line-${p.kind}"]`);
      expect(line.exists(), `godd/${p.name}`).toBe(true);
      expect(line.text()).toBe(expected);
      expect(line.find('a').exists()).toBe(false);
      wrapper.unmount();
      mounted.pop();
    }
  });

  it('Macro: shows mkbw.scope.macro as sibling outside macro-unsupported with 0 links (writes off & on, kills MW10a-2)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });

    // Writes off
    const { wrapper: wOff } = await mountComp(MacroPage, '/macro');
    expect(wOff.find('[data-testid="macro-unsupported"]').text()).toBe(t('mkb.page.macroUnsupported'));
    const scopeOff = wOff.find('[data-testid="macro-scope-reason"]');
    expect(scopeOff.exists()).toBe(true);
    expect(scopeOff.text()).toBe(t('mkbw.scope.macro'));
    expect(wOff.find('[data-testid="macro-unsupported"] [data-testid="macro-scope-reason"]').exists()).toBe(false);
    expect(wOff.findAll('a')).toHaveLength(0);
    expect(wOff.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
    wOff.unmount();
    mounted.pop();

    // Writes on
    const mkbw = useMkbwStore();
    await waitForAutoWrites(mkbw);
    const { wrapper: wOn } = await mountComp(MacroPage, '/macro');
    expect(wOn.find('[data-testid="macro-unsupported"]').text()).toBe(t('mkb.page.macroUnsupported'));
    expect(wOn.find('[data-testid="macro-scope-reason"]').text()).toBe(t('mkbw.scope.macro'));
    expect(wOn.findAll('a')).toHaveLength(0);
    expect(wOn.find('[data-testid^="mkbw-page-line"]').exists()).toBe(false);
  });
});

// ------------------------------------------------------------------ Travel (MW3-5, MW3-6, W2)

describe('TravelTab: 0.1 mm floor, W2 4.0 mm cap, and preset gating (kills MW3-5, MW3-6)', () => {
  it('clamps minMm to 0.1 mm and editable max to 4.0 mm on a 4.5 mm key, shows both notes, and gates presets on ro', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { range: { key: '1,0', um: 4500 } } });
    const release = holdNextAutoRead(device);
    useUserPresetsStore().add('Custom', {
      mode: 0, continuous: true, actuation: 1.5, rtPress: 0.3, rtRelease: 0.3, deadTop: 0.1, deadBottom: 0.1,
    });
    useSelectionStore().select(0, 'replace');

    const { wrapper } = await mountComp(TravelTab, '/performance');
    const perf = usePerformanceStore();
    await vi.waitFor(() => {
      expect(perf.loading).toBe(false);
      expect(perf.values[0]).toBeDefined();
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    // Writes off: read-only displays 4.5 mm, min note & cap4mm note shown, preset delete/save disabled
    expect(wrapper.find('[data-testid="travel-min-note"]').text()).toBe(t('mkbw.limit.minTravel'));
    expect(wrapper.find('[data-testid="travel-cap4mm"]').text()).toBe(t('mkbw.limit.cap4mm', { range: '4.5' }));
    const nfsOff = wrapper.findAllComponents(NumberField);
    expect(nfsOff[0].props('min')).toBe(0.1);
    expect(nfsOff[0].props('max')).toBe(4.5);
    expect((wrapper.find('.preset-x').element as HTMLButtonElement).disabled).toBe(true);
    expect((wrapper.find('.presets__save button').element as HTMLButtonElement).disabled).toBe(true);

    // Enable writes via auto-on: editable max clamps to 4.0 mm (kills MW3-6), min stays 0.1 mm (kills MW3-5), presets unlocked
    const mkbw = useMkbwStore();
    release();
    await waitForAutoWrites(mkbw);
    await flushPromises();

    expect(wrapper.find('[data-testid="mkbw-page-line-perf"]').exists()).toBe(false);
    const nfsOn = wrapper.findAllComponents(NumberField);
    expect(nfsOn[0].props('min')).toBe(0.1);
    expect(nfsOn[0].props('max')).toBe(4.0);
    expect(nfsOn[1].props('min')).toBe(0.1); // rtPress
    expect(nfsOn[2].props('min')).toBe(0.1); // rtRelease
    expect(wrapper.find('[data-testid="travel-rt-min-note"]').text()).toBe(t('mkbw.limit.minTravel'));
    expect((wrapper.find('.preset-x').element as HTMLButtonElement).disabled).toBe(false);
    expect((wrapper.find('.presets__save button').element as HTMLButtonElement).disabled).toBe(false);
  });
});

// ------------------------------------------------------------------ Keymap (MW3-9, MW3-14, W3)

describe('KeymapPage + KeyPicker: W3 unseen codes/combos/0x0001 and blocked cells (kills MW3-9, MW3-14)', () => {
  it('greys out unseen function codes and unseen modifier combos, enables standard + D9 factory seen codes, and locks blocked cells', async () => {
    // 0x20E9 (Vol +) seen via D9 factory keymap; 0x20EA (Vol -) unseen
    await connectAndEnable('g60', {
      quirks: { seenCode: { where: 'factory', code: 0x20e9 } },
    });

    const { wrapper } = await mountComp(KeymapPage, '/keymap');
    const keymap = useKeymapStore();
    await vi.waitFor(() => {
      expect(keymap.loading).toBe(false);
      expect(keymap.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    // Select key 0
    useSelectionStore().select(0, 'replace');
    await flushPromises();

    // Standard HID code 'A' (0x04) is enabled
    const btnA = wrapper.findAll('.kp__key').find((b) => b.find('.kp__label').text() === 'A');
    expect(btnA).toBeDefined();
    expect((btnA!.element as HTMLButtonElement).disabled).toBe(false);

    // Toggle Ctrl modifier -> unseen Ctrl+A (0x0104) is disabled with mkbw.w3.unseenCode (kills MW3-9)
    const ctrlMod = wrapper.findAll('.kp__mod').find((b) => b.text() === 'Ctrl')!;
    await ctrlMod.trigger('click');
    await flushPromises();
    const btnCtrlA = wrapper.findAll('.kp__key').find((b) => b.find('.kp__label').text() === 'A')!;
    expect((btnCtrlA.element as HTMLButtonElement).disabled).toBe(true);
    expect(btnCtrlA.attributes('aria-description')).toBe(t('mkbw.w3.unseenCode'));
    expect(btnCtrlA.attributes('title')).toContain(t('mkbw.w3.unseenCode'));
    await ctrlMod.trigger('click'); // clear Ctrl
    await flushPromises();

    // Search media codes: seen 0x20E9 enabled, unseen 0x20EA disabled with mkbw.w3.unseenCode
    const searchInput = wrapper.find('.kp__search input');
    await searchInput.setValue('20e9');
    await flushPromises();
    const seenBtn = wrapper.findAll('.kp__key').find((b) => (b.attributes('title') ?? '').includes('0x20E9'));
    expect(seenBtn).toBeDefined();
    expect((seenBtn!.element as HTMLButtonElement).disabled).toBe(false);

    await searchInput.setValue('20ea');
    await flushPromises();
    const unseenBtn = wrapper.findAll('.kp__key').find((b) => (b.attributes('title') ?? '').includes('0x20EA'));
    expect(unseenBtn).toBeDefined();
    expect((unseenBtn!.element as HTMLButtonElement).disabled).toBe(true);
    expect(unseenBtn!.attributes('aria-description')).toBe(t('mkbw.w3.unseenCode'));
    await searchInput.setValue('');
    await flushPromises();

    // Normal g60 has 0x0001 on layer 1 -> quick Transparent button is enabled
    expect((wrapper.find('[data-testid="keymap-quick-transparent"]').element as HTMLButtonElement).disabled).toBe(false);

    // Cell holding blocked code 0xF200 is read-only with mkbw.w3.blockedCell (kills MW3-14)
    keymap.values = { ...keymap.values, 0: { ...keymap.values[0], 0: 0xf200 } };
    await flushPromises();
    const blockedNote = wrapper.find('[data-testid="keymap-blocked-cell"]');
    expect(blockedNote.exists()).toBe(true);
    expect(blockedNote.text()).toBe(t('mkbw.w3.blockedCell', { code: keycodeLabel(0xf200).long ?? keycodeLabel(0xf200).label }));
    expect((wrapper.find('fieldset.km-fieldset').element as HTMLFieldSetElement).disabled).toBe(true);
  });

  it('disables ▽ quick Transparent (0x0001) with mkbw.w3.unseenCode when keyboard never reported 0x0001 (kills MW3-9)', async () => {
    const device = useDeviceStore();
    // Override 03 01 & 03 06 so 0x0001 is replaced by 0x0000 in every keymap row reply
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    const origEx = (mock as unknown as { exchange: (f: Uint8Array, ms?: number) => Promise<Uint8Array> }).exchange.bind(mock);
    vi.spyOn(mock as unknown as { exchange: (f: Uint8Array, ms?: number) => Promise<Uint8Array> }, 'exchange').mockImplementation(
      async (f: Uint8Array, ms?: number) => {
        const rep = await origEx(f, ms);
        if (f[0] === 0x03 && (f[1] === 0x01 || f[1] === 0x06)) {
          const out = new Uint8Array(rep);
          for (let i = 4; i + 1 < out.length; i += 2) {
            if (out[i] === 0x01 && out[i + 1] === 0x00) out[i] = 0x00;
          }
          return out;
        }
        return rep;
      },
    );
    const mkbw = useMkbwStore();
    await waitForAutoWrites(mkbw);

    const { wrapper } = await mountComp(KeymapPage, '/keymap');
    const keymap = useKeymapStore();
    await vi.waitFor(() => {
      expect(keymap.loading).toBe(false);
      expect(keymap.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    useSelectionStore().select(0, 'replace');
    await flushPromises();

    const transBtn = wrapper.find('[data-testid="keymap-quick-transparent"]');
    expect((transBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(transBtn.attributes('aria-description')).toBe(t('mkbw.w3.unseenCode'));
    expect(transBtn.attributes('title')).toBe(t('mkbw.w3.unseenCode'));
  });
});

// ------------------------------------------------------------------ Advanced (MW6-44, MW3-10, MW3-14, W3, W4)

describe('AdvancedTab + DksEditor + OutputPicker: W3/W4/MW6-44 rules', () => {
  it('read-only while writes off, editable when writes on, checkJobRow on UNKNOWN, blocked-output row disabled, DKS W4 + dksLimit (kills MW6-44, MW3-10, MW3-14)', async () => {
    const device = useDeviceStore();
    // Key (1,2) reports MT holding blocked output 0xF200 directly from the board
    await device.connectGenericMock('g60', {
      latencyMs: 0,
      quirks: { undecodable: '1,0', range: { key: '1,1', um: 3000 } },
      overrideReply: (req) => {
        if (req[0] === 0x06 && req[1] === 0x01 && req[2] === 1 && req[3] === 2) {
          const out = new Array<number>(64).fill(0);
          out.splice(0, 11, 0x06, 0x01, 1, 2, 3, 0x04, 0x00, 0x00, 0xf2, 200, 0);
          return out;
        }
        return undefined;
      },
    });

    // Writes off (backup read held): MKB-V single-column DOM preserved
    const release = holdNextAutoRead(device);
    const { wrapper } = await mountComp(AdvancedTab, '/performance?tab=advanced');
    const adv = useAdvancedStore();
    await vi.waitFor(() => {
      expect(adv.loading).toBe(false);
      expect(adv.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    expect(wrapper.find('.cols--single').exists()).toBe(true);
    expect(wrapper.find('.types').exists()).toBe(false);

    // Enable writes via auto-on -> 2-column editor unlocks
    const mkbw = useMkbwStore();
    release();
    await waitForAutoWrites(mkbw);
    await flushPromises();

    expect(wrapper.find('.cols--single').exists()).toBe(false);
    expect(wrapper.find('.types').exists()).toBe(true);

    // Key (1,0) is UNKNOWN -> displays exact checkJobRow text mkbw.adv.keyReadOnly and disables delete (kills MW6-44)
    const unknownItem = wrapper.find('[data-item="UNKNOWN:0"]');
    expect(unknownItem.exists()).toBe(true);
    expect(unknownItem.find('[data-testid="adv-row-readonly"]').text()).toBe(t('mkbw.adv.keyReadOnly'));
    for (const btn of unknownItem.findAll('button')) {
      expect((btn.element as HTMLButtonElement).disabled).toBe(true);
    }

    // Blocked output assignment (0xF200 on key 2) displays mkbw.w3.blockedCell and disables edit/delete (kills MW3-14)
    const blockedItem = wrapper.find('[data-item="MT:2"]');
    expect(blockedItem.exists()).toBe(true);
    expect(blockedItem.find('[data-testid="adv-row-readonly"]').text()).toBe(
      t('mkbw.w3.blockedCell', { code: keycodeLabel(0xf200).long ?? keycodeLabel(0xf200).label }),
    );
    for (const btn of blockedItem.findAll('button')) {
      expect((btn.element as HTMLButtonElement).disabled).toBe(true);
    }

    // Open DKS editor on key 1 (1,1) which has rangeMax = 3000 µm (3.0 mm)
    useSelectionStore().select(1, 'replace');
    await flushPromises();
    await wrapper.find('.type[data-type="DKS"]').trigger('click');
    await flushPromises();

    const dksEditor = wrapper.findComponent(DksEditor);
    expect(dksEditor.exists()).toBe(true);
    expect(dksEditor.props('generic')).toBe(true);
    await vi.waitFor(() => {
      expect(dksEditor.props('max')).toBe(3.0);
    }, { timeout: 5000, interval: 5 });

    // P2·R2 NumberField max is clamped to 3.0 (dksLimit)
    const dksNfs = dksEditor.findAllComponents(NumberField);
    expect(dksNfs[1].props('max')).toBe(3.0);

    // Open DKS OutputPicker -> W4 hides Mouse group and only includes Extended modifiers 224..230 that were seen (kills MW3-10)
    await dksEditor.find('.os').trigger('click');
    await flushPromises();
    const picker = wrapper.findComponent(OutputPicker);
    expect(picker.exists()).toBe(true);
    const groupIds = picker.props('groups').map((g) => g.id);
    expect(groupIds).not.toContain('mouse');
    const extGroup = picker.props('groups').find((g) => g.id === 'extended')!;
    const seen = useKeymapStore().seenCodes;
    for (const c of extGroup.codes) {
      if (c >= 224 && c <= 230) expect(seen.has(c), `modifier ${c} must be in seenCodes`).toBe(true);
    }

    // With no modifiers or mouse codes in seenCodes, DksEditor(generic=true) omits both Mouse group and all 224..230 modifiers (kills MW3-10)
    const dksOnly = mount(DksEditor, {
      props: {
        modelValue: { type: 'DKS', keys: [1], keycodes: [0, 0, 0, 0], travels: [0, 0, 0, 0], dbs: [1.5, 3.0] },
        firmware: '1.2.0.0',
        generic: true,
        seenCodes: new Set([0x04]),
        max: 3.0,
      },
      attachTo: document.body,
    });
    mounted.push(dksOnly);
    await dksOnly.find('.os').trigger('click');
    await flushPromises();
    const dksPicker = dksOnly.findComponent(OutputPicker);
    expect(dksPicker.props('groups').map((g) => g.id)).not.toContain('mouse');
    const dksExt = dksPicker.props('groups').find((g) => g.id === 'extended')!;
    expect(dksExt.codes.some((c) => c >= 224 && c <= 230)).toBe(false);
  });

  it('OutputPicker greys out disallowed codes with mkbw.w3.unseenCode via codeDisabledReason (kills MW3-9)', async () => {
    const w = mount(OutputPicker, {
      props: {
        groups: [{ id: 'test', label: 'Test', codes: [0x04, 0x4000] }],
        codeDisabledReason: (c: number) => (c === 0x4000 ? t('mkbw.w3.unseenCode') : null),
      },
      attachTo: document.body,
    });
    mounted.push(w);
    const btns = w.findAll('.op__key');
    expect((btns[0].element as HTMLButtonElement).disabled).toBe(false);
    expect((btns[1].element as HTMLButtonElement).disabled).toBe(true);
    expect(btns[1].attributes('aria-description')).toBe(t('mkbw.w3.unseenCode'));
    expect(btns[1].attributes('title')).toContain(t('mkbw.w3.unseenCode'));
  });
});

// ------------------------------------------------------------------ Lighting (MW6-44, MW3-11, W5)

describe('LightingPage: per-area checkJobRow notices, extra areas sibling, and W5 openMode (kills MW6-44, MW3-11)', () => {
  it('g75 writes on: strip tab allows base/palette while showing mkbw.led.areaReadOnly (kills MW6-44)', async () => {
    await connectAndEnable('g75');
    const { wrapper } = await mountComp(LightingPage, '/lighting');
    const lighting = useLightingStore();
    await vi.waitFor(() => {
      expect(lighting.loading).toBe(false);
      expect(lighting.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    // Switch to strip tab (area 1)
    await wrapper.find('[role="tab"][data-id="strip"]').trigger('click');
    await flushPromises();

    // Base/palette controls enabled on strip
    expect((wrapper.find('.col--tune fieldset').element as HTMLFieldSetElement).disabled).toBe(false);
    expect((wrapper.find('.col--pal fieldset').element as HTMLFieldSetElement).disabled).toBe(false);
    // Per-key LED read-only notice shows exact checkJobRow text mkbw.led.areaReadOnly
    expect(wrapper.find('[data-testid="lighting-led-readonly"]').text()).toBe(t('mkbw.led.areaReadOnly'));
    // MKB-V strip line stays intact
    expect(wrapper.find('[data-testid="generic-strip-line"]').text()).toBe(t('mkb.light.strip', { n: 20 }));
  });

  it('g75 with missing 05 01 01 00: disables area 1 base/palette and shows mkbw.light.areaReadOnly (kills MW6-44)', async () => {
    await connectAndEnable('g75', { quirks: { missing: '05 01 01 00' } });
    const { wrapper } = await mountComp(LightingPage, '/lighting');
    const lighting = useLightingStore();
    await vi.waitFor(() => {
      expect(lighting.loading).toBe(false);
      expect(lighting.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    await wrapper.find('[role="tab"][data-id="strip"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="lighting-area-readonly"]').text()).toBe(t('mkbw.light.areaReadOnly'));
    // No enabled write controls for area 1
    expect(wrapper.find('.dock').exists()).toBe(false);
  });

  it('g60 with areas=3: shows mkbw.light.areaReadOnly as separate sibling outside generic-extra-area-2 (kills MW6-44)', async () => {
    await connectAndEnable('g60', { quirks: { areas: 3 } });
    const { wrapper } = await mountComp(LightingPage, '/lighting');
    const lighting = useLightingStore();
    await vi.waitFor(() => {
      expect(lighting.loading).toBe(false);
      expect(lighting.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const extra = wrapper.find('[data-testid="generic-extra-area-2"]');
    expect(extra.exists()).toBe(true);
    expect(extra.text()).toBe(t('mkb.light.extraArea', { n: 2, m: lighting.extraAreas[0].modes }));
    const sibling = wrapper.find('[data-testid="generic-extra-area-readonly-2"]');
    expect(sibling.exists()).toBe(true);
    expect(sibling.text()).toBe(t('mkbw.light.areaReadOnly'));
    expect(extra.find('[data-testid="generic-extra-area-readonly-2"]').exists()).toBe(false);
  });

  it('W5: area starting off (openMode=0) disables On option and shows mkbw.w5.unknownOpenMode (kills MW3-11)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mock = device.transport as GenericMockTransport;
    const origEx = (mock as unknown as { exchange: (f: Uint8Array, ms?: number) => Promise<Uint8Array> }).exchange.bind(mock);
    vi.spyOn(mock as unknown as { exchange: (f: Uint8Array, ms?: number) => Promise<Uint8Array> }, 'exchange').mockImplementation(
      async (f: Uint8Array, ms?: number) => {
        const rep = await origEx(f, ms);
        if (f[0] === 0x05 && f[1] === 0x01 && f[2] === 0x00 && f[3] === 0x00) {
          const out = new Uint8Array(rep);
          out[4] = 0; // openMode = 0 (off)
          return out;
        }
        return rep;
      },
    );
    const mkbw = useMkbwStore();
    await waitForAutoWrites(mkbw);

    const { wrapper } = await mountComp(LightingPage, '/lighting');
    const lighting = useLightingStore();
    await vi.waitFor(() => {
      expect(lighting.loading).toBe(false);
      expect(lighting.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const powerOpts = wrapper.findAll('.wb__group .seg__opt');
    expect(powerOpts).toHaveLength(2);
    expect((powerOpts[0].element as HTMLButtonElement).disabled).toBe(false); // Off
    expect((powerOpts[1].element as HTMLButtonElement).disabled).toBe(true); // On disabled (W5)
    expect(powerOpts[1].attributes('title')).toBe(t('mkbw.w5.unknownOpenMode'));
    expect(wrapper.find('[data-testid="lighting-w5-note"]').text()).toBe(t('mkbw.w5.unknownOpenMode'));
  });
});

// ------------------------------------------------------------------ Profiles & ProfileSelect (MW6-44)

describe('ProfilesPage + ProfileSelect: write gating and per-profile noEchoOn (kills MW6-44)', () => {
  it('ProfileSelect disabled when writes off; with noEchoOn 02 03 03 1 & writes on, profile 0 renameable and profile 1 shows checkJobRow', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0, quirks: { noEchoOn: '02 03 03 1' } });

    // Writes off (backup read held): trigger disabled
    const release = holdNextAutoRead(device);
    const { wrapper: psOff } = await mountComp(ProfileSelect, '/profiles');
    expect((psOff.find('button.ps__trigger').element as HTMLButtonElement).disabled).toBe(true);
    psOff.unmount();
    mounted.pop();

    // Enable writes via auto-on
    const mkbw = useMkbwStore();
    release();
    await waitForAutoWrites(mkbw);

    // ProfileSelect: trigger enabled, profile 0 has pencil, profile 1 has NO pencil
    const { wrapper: psOn } = await mountComp(ProfileSelect, '/profiles');
    expect((psOn.find('button.ps__trigger').element as HTMLButtonElement).disabled).toBe(false);
    await psOn.find('button.ps__trigger').trigger('click');
    await flushPromises();
    const rows = psOn.findAll('[role="option"]');
    expect(rows[0].find('.ps__edit').exists()).toBe(true);
    expect(rows[1].find('.ps__edit').exists()).toBe(false);
    psOn.unmount();
    mounted.pop();

    // ProfilesPage: profile 0 has rename pencil & no note; profile 1 has no pencil & shows checkJobRow('profileName', ...)
    const { wrapper: pp } = await mountComp(ProfilesPage, '/profiles');
    const perf = usePerformanceStore();
    await vi.waitFor(() => {
      expect(perf.loading).toBe(false);
      expect(perf.loadedProfile).toBe(0);
    }, { timeout: 10000, interval: 5 });
    await flushPromises();

    const cards = pp.findAll('.pfc');
    expect(cards[0].find('.pfc__top .ibtn').exists()).toBe(true);
    expect(cards[0].find('[data-testid="profile-rename-note"]').exists()).toBe(false);
    expect(cards[1].find('.pfc__top .ibtn').exists()).toBe(false);
    expect(cards[1].find('[data-testid="profile-rename-note"]').text()).toBe(
      t('mkbw.feat.noEcho', { cmd: '02 03 03' }),
    );
  });
});

// ------------------------------------------------------------------ AE64 lazy store isolation (MW6-98)

describe('AE64 isolation: mounting edited pages on AE64 never instantiates useMkbwStore (kills MW6-98)', () => {
  it('keeps pinia.state.value.mkbw undefined across all pages in our lane on AE64 demo', async () => {
    const device = useDeviceStore();
    await device.connectDemo('max');

    const comps = [
      { comp: TravelTab, path: '/performance' },
      { comp: AdvancedTab, path: '/performance?tab=advanced' },
      { comp: KeymapPage, path: '/keymap' },
      { comp: LightingPage, path: '/lighting' },
      { comp: ProfilesPage, path: '/profiles' },
      { comp: ProfileSelect, path: '/profiles' },
      { comp: MacroPage, path: '/macro' },
    ];
    for (const c of comps) {
      const { wrapper } = await mountComp(c.comp, c.path);
      expect('mkbw' in pinia.state.value, `mkbw store instantiated by ${c.path}`).toBe(false);
      wrapper.unmount();
      mounted.pop();
    }
  });
});
