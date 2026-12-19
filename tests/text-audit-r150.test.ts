// Guards for TEXT-r150-to-code.md: dead keys, forbidden "(s)" / "...", T-1, T-2, T-3, T-7, and T-8 plurals.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { routes } from '../src/router';
import { GenericMockTransport } from '../src/protocol';
import { locale, setLocale } from '../src/i18n/locale';
import { t, vi as viDict, type MessageKey } from '../src/i18n/vi';
import { en as enDict } from '../src/i18n/en';
import { validateAssignment, type WritableAssignment } from '../src/stores/advanced';
import { useCalibrationStore } from '../src/stores/calibration';
import { useDeviceStore } from '../src/stores/device';
import { useLightingStore } from '../src/stores/lighting';
import { useToast } from '../src/components/ui/toast';
import DataLocation from '../src/components/settings/DataLocation.vue';
import LightingPage from '../src/pages/LightingPage.vue';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

// ----------------------------------------------------------------- Scan src/ once (outside src/i18n/)

function collectSrcText(dir: string, skipDir: string): string {
  const chunks: string[] = [];
  const walk = (cur: string): void => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        if (full === skipDir) continue;
        walk(full);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.vue')) {
        chunks.push(readFileSync(full, 'utf8'));
      }
    }
  };
  walk(dir);
  return chunks.join('\n');
}

const SRC_CORPUS = collectSrcText(resolve('src'), resolve('src/i18n'));

/** Narrow template-literal prefixes used to construct i18n keys dynamically in src/ outside src/i18n/. */
const DYNAMIC_PREFIXES = [
  'advanced.type',
  'advanced.short',
  'advanced.desc',
  'theme.',
  'wall.',
  'acc.c.',
  'csw.color.',
  'data.c.',
  'appcfg.',
  'gp.status.',
  'gp.out.',
  'fw.st.',
  'fw.on.chip.',
  'mkbw.e3.why.',
] as const;

/** Narrow expansion of `msg(\`gp.${dir}\`)` in src/components/gamepad/outputs.ts (`dir: 'up' | 'down' | 'left' | 'right'`). */
const DYNAMIC_GP_DIR = new Set(['gp.up', 'gp.down', 'gp.left', 'gp.right']);

/** Firmware UI is parked; `fw.dev.copy` stays allowed by exact name. */
const PARKED_EXACT = new Set([
  'fw.dev.copy',
  'gp.unconfirmed', 'gp.verifyMismatch', 'gp.press', 'gp.axisY', 'gp.stickL', 'gp.stickR',
]);

const pinias = createPiniaTracker();
let wrapper: VueWrapper | null = null;
const initialLocale = locale.value;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setLocale('vi');
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 900 } }]); }
    unobserve() {}
    disconnect() {}
  });
});

afterEach(async () => {
  wrapper?.unmount();
  wrapper = null;
  useToast().items.value.splice(0);
  await pinias.disconnectAll();
  await flushPromises();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale(initialLocale);
  localStorage.clear();
  sessionStorage.clear();
});

// ----------------------------------------------------------------- 1. Dead keys

describe('1. Dead i18n keys', () => {
  it('every allow-listed dynamic prefix is still used as a template literal in src', () => {
    const stale = DYNAMIC_PREFIXES.filter((p) => !SRC_CORPUS.includes(`\`${p}\${`));
    expect(stale).toEqual([]);
    expect(SRC_CORPUS).toContain('`gp.${');
  });

  it('every key in vi is referenced from src outside src/i18n', () => {
    const dead: string[] = [];
    for (const key of Object.keys(viDict)) {
      if (PARKED_EXACT.has(key) || DYNAMIC_GP_DIR.has(key)) continue;
      if (DYNAMIC_PREFIXES.some((p) => key.startsWith(p))) continue;
      if (
        SRC_CORPUS.includes(`'${key}'`)
        || SRC_CORPUS.includes(`"${key}"`)
        || SRC_CORPUS.includes(`\`${key}\``)
      ) {
        continue;
      }
      dead.push(key);
    }
    expect(dead).toEqual([]);
  });
});

// ----------------------------------------------------------------- 2. No "(s)" or "..."

describe('2. Forbidden "(s)" and "..." in i18n values', () => {
  it('no vi or en value contains "(s)" or three ASCII dots "..."', () => {
    const hits: string[] = [];
    for (const [loc, table] of [['vi', viDict], ['en', enDict]] as const) {
      for (const [key, val] of Object.entries(table)) {
        if (val.includes('(s)')) hits.push(`${loc}:${key} contains "(s)": ${val}`);
        if (val.includes('...')) hits.push(`${loc}:${key} contains "...": ${val}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

// ----------------------------------------------------------------- 3. T-1 DKS range error

describe('3. T-1: advanced.errDksDbs reports the real dksMax limit', () => {
  const makeDks = (dbs: [number, number]): WritableAssignment => ({
    type: 'DKS',
    keys: [0],
    keycodes: [0x04, 0, 0, 0],
    travels: [1, 0, 0, 0],
    dbs,
  });

  it.each(['vi', 'en'] as const)('%s: generic dksMax 3.0 names 3.0 (not 3.3), AE64 names 3.3, and [1.5, 3.0] is accepted', (loc) => {
    setLocale(loc);
    const genericCtx = { layer0: () => 0x04, generic: true, dksMax: 3.0 };
    const ae64Ctx = { layer0: () => 0x04 };

    const errGeneric = validateAssignment(makeDks([1.5, 3.1]), genericCtx);
    expect(errGeneric).not.toBeNull();
    expect(errGeneric).toContain('3.0');
    expect(errGeneric).not.toContain('3.3');
    expect(errGeneric).not.toContain('{');

    const errAe64 = validateAssignment(makeDks([1.5, 3.4]), ae64Ctx);
    expect(errAe64).not.toBeNull();
    expect(errAe64).toContain('3.3');
    expect(errAe64).not.toContain('{');

    expect(validateAssignment(makeDks([1.5, 3.0]), genericCtx)).toBeNull();
  });
});

// ----------------------------------------------------------------- 4. T-2 calibration close-blocked toast

describe('4. T-2: calibration.closeBlocked uses the real finish/cancel button labels', () => {
  it.each(['vi', 'en'] as const)('%s: close-blocked toast names calibration.finish and calibration.cancel with no leftover "{"', (loc) => {
    pinias.freshPinia();
    setLocale(loc);
    const cal = useCalibrationStore();
    cal.phase = 'running';

    useToast().items.value.splice(0);
    cal.onCloseBlocked();

    const texts = useToast().items.value.map((x) => x.text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(t('calibration.finish'));
    expect(texts[0]).toContain(t('calibration.cancel'));
    expect(texts[0]).not.toContain('{');
  });
});

// ----------------------------------------------------------------- 5. T-3 LightingPage strip tab subtitle

describe('5. T-3: LightingPage strip tab subtitle reflects the keyboard LED count', () => {
  async function mountLightingAndWait() {
    const device = useDeviceStore();
    const lighting = useLightingStore();
    wrapper = mount(LightingPage, { attachTo: document.body });
    await vi.waitFor(() => {
      expect(lighting.loading).toBe(false);
      expect(lighting.loadedProfile).toBe(device.activeProfile);
    }, { timeout: 10_000, interval: 1 });
    await flushPromises();
    return { device, lighting };
  }

  it('AE64 shows 38 LEDs on the strip tab subtitle', async () => {
    fakeProfilePollInterval();
    pinias.freshPinia();
    const device = useDeviceStore();
    await device.connectDemo('max');
    await mountLightingAndWait();

    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await nextTick();
      const expected = t('lighting.tabStripSub', { n: 38 });
      expect(wrapper!.get('#lighting-tab-sub-strip').text()).toBe(expected);
      expect(wrapper!.get('[role="tab"][data-id="strip"]').attributes('title')).toBe(expected);
      expect(expected).toContain('38');
    }
  });

  it('another keyboard (g75, 20-LED strip) shows its own LED count and not 38', async () => {
    fakeProfilePollInterval();
    pinias.freshPinia();
    const device = useDeviceStore();
    await device.connectGenericMock('g75', { latencyMs: 0 });
    await mountLightingAndWait();

    expect(wrapper!.find('[role="tab"][data-id="strip"]').exists()).toBe(true);
    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await nextTick();
      const expected = t('lighting.tabStripSub', { n: 20 });
      const sub = wrapper!.get('#lighting-tab-sub-strip').text();
      expect(sub).toBe(expected);
      expect(wrapper!.get('[role="tab"][data-id="strip"]').attributes('title')).toBe(expected);
      expect(sub).toContain('20');
      expect(sub).not.toContain('38');
    }
  });

  it('unknown / 0 strip LED count falls back to lighting.tabStripSubUnknown', async () => {
    fakeProfilePollInterval();
    pinias.freshPinia();
    const device = useDeviceStore();
    await device.connectGenericMock('g75', { latencyMs: 0 });
    const transport = device.transport as GenericMockTransport;
    const target = transport as unknown as { exchange: (f: Uint8Array, timeoutMs?: number) => Promise<Uint8Array> };
    const orig = target.exchange.bind(transport);
    vi.spyOn(target, 'exchange').mockImplementation((f: Uint8Array, timeoutMs?: number) => {
      if (f[0] === 0x02 && f[1] === 0x08 && f[2] === 0x00) {
        const out = new Uint8Array(64);
        out.set([0x02, 0x08, 0x00, 1, 1, 5, 1, 0]); // area 1 strip reporting 0 LEDs
        return Promise.resolve(out);
      }
      return orig(f, timeoutMs);
    });

    await mountLightingAndWait();

    expect(wrapper!.find('[role="tab"][data-id="strip"]').exists()).toBe(true);
    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await nextTick();
      const expected = t('lighting.tabStripSubUnknown');
      const sub = wrapper!.get('#lighting-tab-sub-strip').text();
      expect(sub).toBe(expected);
      expect(wrapper!.get('[role="tab"][data-id="strip"]').attributes('title')).toBe(expected);
      expect(sub).not.toContain('38');
      expect(sub).not.toContain('0');
    }
  });
});

// ----------------------------------------------------------------- 6. T-7 DataLocation card

describe('6. T-7: DataLocation card shows data.autoBackup in both languages', () => {
  it('renders data.autoBackup in vi and en', async () => {
    pinias.freshPinia();
    const router = createRouter({ history: createMemoryHistory(), routes });
    await router.push('/settings');
    wrapper = mount(DataLocation, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();

    setLocale('vi');
    await nextTick();
    const viText = t('data.autoBackup');
    expect(wrapper.text()).toContain(viText);

    setLocale('en');
    await nextTick();
    const enText = t('data.autoBackup');
    expect(wrapper.text()).toContain(enText);
    expect(enText).not.toBe(viText);
  });
});

// ----------------------------------------------------------------- 7. T-8 plurals (en)

describe('7. T-8: English plurals for n = 1 and n = 2', () => {
  const PLURAL_CASES: readonly {
    key: MessageKey;
    oneParams: Record<string, string | number>;
    twoParams: Record<string, string | number>;
    one: string;
    two: string;
  }[] = [
    {
      key: 'keymap.restoreDefaultBody',
      oneParams: { n: 1, layer: 'Main' },
      twoParams: { n: 2, layer: 'Main' },
      one: 'This will restore 1 key on layer Main to factory defaults. Are you sure you want to proceed?',
      two: 'This will restore 2 keys on layer Main to factory defaults. Are you sure you want to proceed?',
    },
    {
      key: 'keymap.restoreDefaultConfirm',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Restore 1 key',
      two: 'Restore 2 keys',
    },
    {
      key: 'keymap.restoreDefaultSuccess',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Restored 1 key to default.',
      two: 'Restored 2 keys to default.',
    },
    {
      key: 'keymap.restoreDefaultSkipped',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: '1 key is left as it is because its default is a factory key (Reset/Link/wireless): this app never writes those.',
      two: '2 keys are left as they are because their default is a factory key (Reset/Link/wireless): this app never writes those.',
    },
    {
      key: 'keymap.restoreDefaultSuccessSkipped',
      oneParams: { n: 1, skipped: 1 },
      twoParams: { n: 2, skipped: 2 },
      one: 'Restored 1 key to default; 1 left as it is because it is a factory key.',
      two: 'Restored 2 keys to default; 2 left as they are because they are factory keys.',
    },
    {
      key: 'keymap.restoreDefaultFnSkipped',
      oneParams: { n: 1, keys: 'Fn' },
      twoParams: { n: 2, keys: 'Fn, W' },
      one: '1 key is left as it is so Fn can release (a lower layer holds Fn, or a higher layer is not Transparent): Fn.',
      two: '2 keys are left as they are so Fn can release (a lower layer holds Fn, or a higher layer is not Transparent): Fn, W.',
    },
    {
      key: 'keymap.editLabel',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Remap (1 key)',
      two: 'Remap (2 keys)',
    },
    {
      key: 'keymap.keysCount',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: '1 key',
      two: '2 keys',
    },
    {
      key: 'keymap.assignBulk',
      oneParams: { code: 'A', n: 1 },
      twoParams: { code: 'A', n: 2 },
      one: 'This writes A to 1 key (including higher layers under the Fn rule) on the keyboard.',
      two: 'This writes A to 2 keys (including higher layers under the Fn rule) on the keyboard.',
    },
    {
      key: 'keymap.assignFactory',
      oneParams: { n: 1, keys: 'Esc' },
      twoParams: { n: 2, keys: 'Esc, Tab' },
      one: 'This overwrites 1 factory key: Esc. This app can never write it back. It cannot be undone.',
      two: 'This overwrites 2 factory keys: Esc, Tab. This app can never write them back. It cannot be undone.',
    },
    {
      key: 'diagnostics.importDiffKeymap',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Keymap: 1 key to change',
      two: 'Keymap: 2 keys to change',
    },
    {
      key: 'diagnostics.importDiffPerf',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Performance: 1 key to change',
      two: 'Performance: 2 keys to change',
    },
    {
      key: 'diagnostics.importDiffSettings',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Device settings: 1 setting to change',
      two: 'Device settings: 2 settings to change',
    },
    {
      key: 'diagnostics.importSkipped',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Skipped 1 key: its current travel settings could not be read or it uses an unsupported mode.',
      two: 'Skipped 2 keys: their current travel settings could not be read or they use an unsupported mode.',
    },
    {
      key: 'diagnostics.importUnrestorable',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: '1 key cannot be restored by this app (a factory key in the file) and stays as it is on the keyboard:',
      two: '2 keys cannot be restored by this app (factory keys in the file) and stay as they are on the keyboard:',
    },
    {
      key: 'diagnostics.importUnrestorableOnly',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Nothing to restore: 1 other key in the file is a factory key, which this app cannot write; it stays as it is.',
      two: 'Nothing to restore: 2 other keys in the file are factory keys, which this app cannot write; they stay as they are.',
    },
    {
      key: 'diagnostics.restoreFactoryLost',
      oneParams: { n: 1, keys: 'Esc' },
      twoParams: { n: 2, keys: 'Esc, Tab' },
      one: '1 factory key written over (Esc) cannot be put back: this app never writes it.',
      two: '2 factory keys written over (Esc, Tab) cannot be put back: this app never writes them.',
    },
    {
      key: 'calibration.result',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Calibration saved for 1 key.',
      two: 'Calibration saved for 2 keys.',
    },
    {
      key: 'calibration.finishShallow',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: '1 key too shallow',
      two: '2 keys too shallow',
    },
    {
      key: 'calibration.finishUncal',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: '1 key not calibrated',
      two: '2 keys not calibrated',
    },
    {
      key: 'calibration.waitConfirm',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: 'Waiting for the keyboard to confirm 1 key.',
      two: 'Waiting for the keyboard to confirm 2 keys.',
    },
    {
      key: 'calibration.keptOld',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: '1 pressed key kept its previous calibration.',
      two: '2 pressed keys kept their previous calibration.',
    },
    {
      key: 'calibration.uncalibrated',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: '1 uncalibrated key. Consider recalibrating.',
      two: '2 uncalibrated keys. Consider recalibrating.',
    },
    {
      key: 'sync.failedSame',
      oneParams: { n: 1, group: 'Keymap', reasons: 'timeout' },
      twoParams: { n: 2, group: 'Keymap', reasons: 'timeout' },
      one: '1 item not saved (Keymap): timeout',
      two: '2 items not saved (Keymap): timeout',
    },
    {
      key: 'appcfg.exported',
      oneParams: { n: 1, file: 'cfg.json' },
      twoParams: { n: 2, file: 'cfg.json' },
      one: 'Exported 1 setting to cfg.json.',
      two: 'Exported 2 settings to cfg.json.',
    },
    {
      key: 'advanced.configuredCount',
      oneParams: { n: 1 },
      twoParams: { n: 2 },
      one: '1 item',
      two: '2 items',
    },
    {
      key: 'lighting.selectedLeds',
      oneParams: { count: 1 },
      twoParams: { count: 2 },
      one: '1 LED selected',
      two: '2 LEDs selected',
    },
    {
      key: 'cmp.topItem',
      oneParams: { field: 'Actuation', a: '1.0 mm', b: '2.0 mm', n: 1 },
      twoParams: { field: 'Actuation', a: '1.0 mm', b: '2.0 mm', n: 2 },
      one: 'Actuation: 1.0 mm → 2.0 mm, 1 key',
      two: 'Actuation: 1.0 mm → 2.0 mm, 2 keys',
    },
  ];

  it.each(PLURAL_CASES)('$key renders exact singular and plural English strings', ({ key, oneParams, twoParams, one, two }) => {
    setLocale('en');
    expect(t(key, oneParams)).toBe(one);
    expect(t(key, twoParams)).toBe(two);
  });

  it('rendering any English value containing a plural spec with 1 leaves no "{x|" in the output', () => {
    setLocale('en');
    let checked = 0;
    const leftover: string[] = [];
    for (const [key, val] of Object.entries(enDict)) {
      if (!/\{\w+\|/.test(val)) continue;
      checked++;
      const params: Record<string, number> = {};
      for (const [, name] of val.matchAll(/\{(\w+)(?:\|[^}]*)?\}/g)) params[name] = 1;
      const rendered = t(key as MessageKey, params);
      if (/\{\w+\|/.test(rendered)) leftover.push(`${key} => ${rendered}`);
    }
    expect(checked).toBeGreaterThanOrEqual(PLURAL_CASES.length);
    expect(leftover).toEqual([]);
  });
});
