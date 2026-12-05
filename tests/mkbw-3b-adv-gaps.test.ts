// MKB-W step 3b — AdvancedTab gap tests:
// G-3B-12 (mutant B30: applyKey drops blockedCodeForKey check; add-for line shows blockedCell text)
// G-3B-13 (mutant B34: MPT prefill ignores keymap.isKeycodeAllowed)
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
import DksEditor from '../src/components/advanced/DksEditor.vue';
import MptEditor from '../src/components/advanced/MptEditor.vue';
import { setLocale } from '../src/i18n/locale';
import { t } from '../src/i18n/vi';
import { GenericMockTransport, keycodeLabel } from '../src/protocol';
import type { GenericMockName, GenericMockOptions } from '../src/protocol';
import { isWriteCommand } from '../src/protocol/safety';
import { routes } from '../src/router';
import { MPT_BASIC_CODES, MPT_EXTENDED_CODES, dksHostEligible, useAdvancedStore } from '../src/stores/advanced';
import { useDeviceStore } from '../src/stores/device';
import { useKeymapStore } from '../src/stores/keymap';
import { useMkbwStore } from '../src/stores/mkbw';
import { useSelectionStore } from '../src/stores/selection';
import { useSyncStore } from '../src/stores/sync';
import { useToast } from '../src/components/ui/toast';
import { installLocks, removeLocks } from './fake-locks';
import { isProfilePoll } from './helpers/profilePoll';
import { fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30000 });

let pinia: Pinia;
const mounted: VueWrapper[] = [];

function clearToasts(): void {
  const toast = useToast();
  for (const item of [...toast.items.value]) toast.dismiss(item.id);
}

function makeRouter(): Router {
  return createRouter({ history: createMemoryHistory(), routes });
}

async function mountAdvanced(): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push('/performance?tab=advanced');
  await router.isReady();
  const w = mount(AdvancedTab as never, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  const adv = useAdvancedStore();
  await vi.waitFor(() => {
    expect(adv.loading).toBe(false);
    expect(adv.loadedProfile).toBe(0);
  }, { timeout: 10000, interval: 5 });
  await flushPromises();
  return { w, router };
}

async function connectAndEnable(name: GenericMockName = 'g60', opts: GenericMockOptions = { latencyMs: 0 }) {
  const device = useDeviceStore();
  const mkbw = useMkbwStore();
  await device.connectGenericMock(name, { latencyMs: 0, ...opts });
  await mkbw.takeOptInBackup();
  const res = mkbw.enableWrites();
  expect(res.ok, res.reason).toBe(true);
  clearToasts();
  return { device, mkbw, mock: device.transport as GenericMockTransport };
}

beforeEach(() => {
  installLocks();
  // Stops the device store's profile-poll interval (T1): a hidden tab would still tick it.
  fakeProfilePollInterval();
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
  vi.useRealTimers();
  removeLocks();
  clearToasts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ================================================================== G-3B-12 (mutant B30)

describe('G-3B-12 (B30): AdvancedTab applyKey and add-for line refuse W3-blocked advanced keys', () => {
  it('applyKey on a key with a W3-blocked advanced code shows mkbw.w3.blockedCell toast, leaves draft unchanged with 0 write frames, and add-for line shows the same text', async () => {
    const BLOCKED_CODE = 0xf200;
    const { device, mock } = await connectAndEnable('g60', {
      overrideReply: (req) => {
        // Key (1,2): MT holding blocked output 0xF200 (little-endian: 0x00, 0xF2)
        if (req[0] === 0x06 && req[1] === 0x01 && req[2] === 1 && req[3] === 2) {
          const out = new Array<number>(64).fill(0);
          out.splice(0, 11, 0x06, 0x01, 1, 2, 3, 0x04, 0x00, 0x00, 0xf2, 200, 0);
          return out;
        }
        return undefined;
      },
    });

    const { w } = await mountAdvanced();
    const adv = useAdvancedStore();
    const sel = useSelectionStore();

    const blockedKey = device.keys.find((k) => k.row === 1 && k.col === 2)!;
    expect(blockedKey).toBeDefined();
    expect(dksHostEligible(device.layer0[blockedKey.id])).toBe(true);
    expect(adv.blockedCodeForKey(blockedKey.id)).toBe(BLOCKED_CODE);

    const lbl = keycodeLabel(BLOCKED_CODE);
    const codeText = lbl.long ?? lbl.label;
    const expectedText = t('mkbw.w3.blockedCell', { code: codeText });
    expect(expectedText).toContain(codeText);

    // Open a blank DKS draft
    sel.clear();
    await flushPromises();
    await w.get('.type[data-type="DKS"]').trigger('click');
    await flushPromises();

    const dksEditor = w.findComponent(DksEditor);
    expect(dksEditor.exists()).toBe(true);
    const draftBefore = JSON.parse(JSON.stringify(dksEditor.props('modelValue')));
    expect(draftBefore.keys).toEqual([-1]);

    clearToasts();
    const framesBefore = mock.frameLog.length;

    // Pick the blocked key while the draft is open -> triggers watch -> chooseKey -> applyKey(blockedKey.id)
    sel.select(blockedKey.id, 'replace');
    await useSyncStore().flush();
    await flushPromises();

    // Expect exact blockedCell toast (warn) including the code's label
    const toasts = useToast().items.value;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('warn');
    expect(toasts[0].text).toBe(expectedText);

    // Draft is completely unchanged (deep equal)
    expect(w.findComponent(DksEditor).props('modelValue')).toEqual(draftBefore);

    // No write frames (and no non-poll frames at all)
    const sent = mock.frameLog.slice(framesBefore);
    expect(sent.filter((f) => isWriteCommand(f.req))).toEqual([]);
    expect(sent.filter((f) => !isProfilePoll(f.req))).toEqual([]);

    // Close the editor and verify the add-for line shows the exact same blockedCell text
    await w.get('.ed__head button').trigger('click');
    await flushPromises();
    expect(w.find('.editor').exists()).toBe(false);

    // Keep boardRecords[blockedKey.id] (MT with 0xF200) while clearing optimistic records[blockedKey.id]
    // so addFor activates for blockedKey.id and exercises addForReadOnlyReason -> keyReadOnlyReason -> blockedCodeForKey.
    adv.records = {
      ...adv.records,
      [blockedKey.id]: { mode: 0, row: blockedKey.row, col: blockedKey.col, type: 'NONE' },
    };
    sel.select(blockedKey.id, 'replace');
    await flushPromises();

    expect(adv.blockedCodeForKey(blockedKey.id)).toBe(BLOCKED_CODE);
    const addForLine = w.find('[data-testid="adv-key-readonly"]');
    expect(addForLine.exists()).toBe(true);
    expect(addForLine.text()).toBe(expectedText);
    for (const chip of w.findAll('.addkey__btns .chip')) {
      expect((chip.element as HTMLButtonElement).disabled).toBe(true);
      expect(chip.attributes('title')).toBe(expectedText);
    }
  });
});

// ================================================================== G-3B-13 (mutant B34)

describe('G-3B-13 (B34): MPT stage-1 prefill respects keymap.isKeycodeAllowed', () => {
  it('does not prefill keycodes[0] when layer-0 code is in MPT lists but disallowed by keymap.isKeycodeAllowed, and prefills when allowed', async () => {
    const { device } = await connectAndEnable('g60');
    const keymap = useKeymapStore();
    const sel = useSelectionStore();

    const mptCodes = new Set([...MPT_BASIC_CODES, ...MPT_EXTENDED_CODES]);
    const disallowedKey = device.keys.find((k) => mptCodes.has(device.layer0[k.id]))!;
    const disallowedCode = device.layer0[disallowedKey.id];
    const allowedKey = device.keys.find(
      (k) => k.id !== disallowedKey.id && mptCodes.has(device.layer0[k.id]) && device.layer0[k.id] !== disallowedCode,
    )!;
    const allowedCode = device.layer0[allowedKey.id];

    expect(disallowedKey).toBeDefined();
    expect(allowedKey).toBeDefined();
    expect(mptCodes.has(disallowedCode)).toBe(true);
    expect(mptCodes.has(allowedCode)).toBe(true);

    const origAllowed = keymap.isKeycodeAllowed;
    const allowedSpy = vi.spyOn(keymap, 'isKeycodeAllowed').mockImplementation((c: number) =>
      (c === disallowedCode ? false : origAllowed(c)),
    );
    expect(keymap.isKeycodeAllowed(disallowedCode)).toBe(false);
    expect(keymap.isKeycodeAllowed(allowedCode)).toBe(true);

    const { w } = await mountAdvanced();

    // Disallowed layer-0 code: starting MPT on this key must NOT prefill keycodes[0] with disallowedCode
    sel.select(disallowedKey.id, 'replace');
    await flushPromises();
    await w.get('.type[data-type="MPT"]').trigger('click');
    await flushPromises();

    const mptDisallowed = w.findComponent(MptEditor);
    expect(mptDisallowed.exists()).toBe(true);
    expect(mptDisallowed.props('modelValue').keys).toEqual([disallowedKey.id]);
    expect(mptDisallowed.props('modelValue').keycodes[0]).not.toBe(disallowedCode);
    expect(mptDisallowed.props('modelValue').keycodes[0]).toBe(0);
    expect(allowedSpy).toHaveBeenCalledWith(disallowedCode);

    // Close editor before testing control key
    await w.get('.ed__head button').trigger('click');
    await flushPromises();
    expect(w.find('.editor').exists()).toBe(false);

    // Control: layer-0 code in MPT lists and allowed -> prefilled in keycodes[0]
    sel.select(allowedKey.id, 'replace');
    await flushPromises();
    await w.get('.type[data-type="MPT"]').trigger('click');
    await flushPromises();

    const mptAllowed = w.findComponent(MptEditor);
    expect(mptAllowed.exists()).toBe(true);
    expect(mptAllowed.props('modelValue').keys).toEqual([allowedKey.id]);
    expect(mptAllowed.props('modelValue').keycodes[0]).toBe(allowedCode);
  });
});
