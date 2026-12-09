// MKB-W v6.48e (DESIGN.md v6.48e): E1 English count plurals, E2 focus after card & banner actions,
// E3 TopBar save pill during boardStop / sessionStop / paused, and E4 App.vue ?quirk= forwarding.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Router } from 'vue-router';

vi.mock('../src/protocol/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/protocol/constants')>();
  return { ...orig, WRITE_DENYLIST: [] };
});

import App from '../src/App.vue';
import GenericWriteCard from '../src/components/settings/GenericWriteCard.vue';
import TopBar from '../src/components/shell/TopBar.vue';
import ViewModeBanner from '../src/components/shell/ViewModeBanner.vue';
import * as keyboardExportMod from '../src/data/keyboardExport';
import { setLocale } from '../src/i18n/locale';
import { mkbwVi } from '../src/i18n/mkbw';
import { t } from '../src/i18n/vi';
import type { MessageKey } from '../src/i18n/vi';
import { GenericMockTransport } from '../src/protocol';
import { routes } from '../src/router';
import { useDeviceStore } from '../src/stores/device';
import {
  MKBW_RECORD_PREFIX,
  useMkbwStore,
} from '../src/stores/mkbw';
import type { MkbwRecord } from '../src/stores/mkbw';
import { useSyncStore } from '../src/stores/sync';
import { installLocks, removeLocks } from './fake-locks';
import { createPiniaTracker, fakeProfilePollInterval } from './helpers/stopProfilePoll';

vi.setConfig({ testTimeout: 30000 });

const tracker = createPiniaTracker();
let pinia: Pinia;
const mounted: VueWrapper[] = [];
let focusFixupObserver: MutationObserver | null = null;

function makeRouter(): Router {
  return createRouter({ history: createMemoryHistory(), routes });
}

function blankRecord(overrides: Partial<MkbwRecord> = {}): MkbwRecord {
  return {
    v: 1,
    rulesVersion: 1,
    optIn: null,
    stop: null,
    journal: [],
    baselines: {},
    timeouts: {},
    noserialUnchecked: {},
    noserialOpen: {},
    ...overrides,
  };
}

function writeStoredRecord(kbKey: string, rec: MkbwRecord): void {
  localStorage.setItem(`${MKBW_RECORD_PREFIX}${kbKey}`, JSON.stringify(rec));
}

/**
 * Emulate the HTML spec's focus fixup rule in jsdom: when the currently focused control
 * becomes `disabled` (e.g. a button during an async action), real browsers clear focus to `body`,
 * whereas jsdom 31 only clears focus on DOM removal.
 */
function installDisabledBlurFixup(): MutationObserver {
  const observer = new MutationObserver(() => {
    const active = document.activeElement as HTMLButtonElement | null;
    if (active && active !== document.body && active.disabled) {
      active.blur();
    }
  });
  observer.observe(document.body, { attributes: true, attributeFilter: ['disabled'], subtree: true });
  return observer;
}

async function mountWithRouter(
  component: Parameters<typeof mount>[0],
  path = '/settings',
): Promise<{ w: VueWrapper; router: Router }> {
  const router = makeRouter();
  await router.push(path);
  await router.isReady();
  const w = mount(component, {
    global: { plugins: [pinia, router] },
    attachTo: document.body,
  });
  mounted.push(w);
  await flushPromises();
  return { w, router };
}

function activeTestId(): string | null {
  return document.activeElement?.getAttribute('data-testid') ?? null;
}

/** Advance fake setTimeout in small steps until `promise` settles. */
async function settleTimers<T>(promise: Promise<T>, stepMs = 50, maxSteps = 400): Promise<T> {
  let done = false;
  let val!: T;
  let err: unknown;
  let failed = false;
  promise.then(
    (v) => { done = true; val = v; },
    (e) => { done = true; failed = true; err = e; },
  );
  for (let i = 0; i < maxSteps && !done; i++) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  if (!done) throw new Error('settleTimers: timed out');
  if (failed) throw err;
  return val;
}

beforeEach(() => {
  installLocks();
  fakeProfilePollInterval();
  pinia = tracker.freshPinia();
  setLocale('vi');
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: (e: unknown[]) => void) {}
    observe() { this.cb([{ contentRect: { width: 1000 } }]); }
    unobserve() {}
    disconnect() {}
  });
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  vi.spyOn(keyboardExportMod, 'downloadKeyboardExport').mockImplementation(() => undefined);
  focusFixupObserver = installDisabledBlurFixup();
});

afterEach(async () => {
  focusFixupObserver?.disconnect();
  focusFixupObserver = null;
  while (mounted.length) mounted.pop()!.unmount();
  await tracker.disconnectAll();
  removeLocks();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  setLocale('vi');
});

// ================================================================== E1: English count plurals

describe('E1: English count plurals (11 §14 keys)', () => {
  const CASES: readonly [keyof typeof mkbwVi & MessageKey, string, string, string][] = [
    ['mkbw.feat.profiles', 'n', '1 profile', '2 profiles'],
    ['mkbw.noserial.unchecked', 'k', '1 value', '2 values'],
    ['mkbw.refusal.journalBlocking', 'k', '1 value', '2 values'],
    [
      'mkbw.replug.allMatched',
      'n',
      'Read 1 value again: it is back to its saved value.',
      'Read 2 values again: all are back to their saved values.',
    ],
    ['mkbw.replug.stillDiff', 'k', '1 value still differs', '2 values still differ'],
    ['mkbw.replug.gone', 'k', '1 LED page no longer exists', '2 LED pages no longer exist'],
    ['mkbw.replug.restoreK', 'k', 'Restore 1 value', 'Restore 2 values'],
    [
      'mkbw.restore.journalUnusable',
      'm',
      '1 value in the journal could not be read, so the app did not use it and kept it',
      '2 values in the journal could not be read, so the app did not use them and kept them',
    ],
    ['mkbw.restore.done', 'n', 'Restored 1 value.', 'Restored 2 values.'],
    ['mkbw.restore.verifyMismatch', 'n', '1 value.', '2 values.'],
    ['mkbw.banner.pausedBody', 'k', '1 value may differ', '2 values may differ'],
  ];

  it('E1: all 11 count keys read singular for 1, plural for 2 in English, and keep unchanged Vietnamese form', () => {
    expect(CASES).toHaveLength(11);
    for (const [key, param, en1Sub, en2Sub] of CASES) {
      setLocale('en');
      const en1 = t(key, { [param]: 1 });
      const en2 = t(key, { [param]: 2 });
      expect(en1, `${key} (en, 1)`).not.toMatch(/\b1 (values|profiles|LED pages)\b/);
      expect(en1, `${key} (en, 1)`).not.toContain('|');
      expect(en1, `${key} (en, 1)`).toContain(en1Sub);
      expect(en2, `${key} (en, 2)`).not.toContain('|');
      expect(en2, `${key} (en, 2)`).toContain(en2Sub);

      setLocale('vi');
      const viTemplate = mkbwVi[key];
      expect(viTemplate, `${key} (vi template)`).not.toContain('|');
      expect(t(key, { [param]: 1 })).toBe(viTemplate.replace(`{${param}}`, '1'));
      expect(t(key, { [param]: 2 })).toBe(viTemplate.replace(`{${param}}`, '2'));
    }

    // Extra pronoun checks for mkbw.replug.gone
    setLocale('en');
    const gone1 = t('mkbw.replug.gone', { k: 1 });
    expect(gone1).toContain('it was written');
    expect(gone1).toContain('this entry.');
    const gone2 = t('mkbw.replug.gone', { k: 2 });
    expect(gone2).toContain('they were written');
    expect(gone2).toContain('these entries.');
  });

  it('E1: mkbw.restore.done exact English forms for n=1, n=0, n=2', () => {
    setLocale('en');
    expect(t('mkbw.restore.done', { n: 1 })).toBe('Restored 1 value.');
    expect(t('mkbw.restore.done', { n: 0 })).toBe('Restored 0 values.');
    expect(t('mkbw.restore.done', { n: 2 })).toBe('Restored 2 values.');
  });
});

// ================================================================== E2: Focus after actions

describe('E2: focus after card and banner actions', () => {
  it('E2: card step 2 failure returns focus to step 2; step 2 success moves focus to step 3', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    await w.get('[data-testid="mkbw-step1"]').setValue(true);
    await nextTick();

    // Step 2 failure -> focus returns to step 2 button
    const failSpy = vi.spyOn(mkbw, 'takeOptInBackup').mockImplementationOnce(async () => {
      await nextTick();
      await Promise.resolve();
      throw new Error('backup read failed');
    });
    const step2 = w.get('[data-testid="mkbw-step2"]').element as HTMLButtonElement;
    step2.focus();
    expect(activeTestId()).toBe('mkbw-step2');
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await vi.waitFor(() => expect(w.find('[data-testid="mkbw-backup-error"]').exists()).toBe(true));
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-step2');
    failSpy.mockRestore();

    // Step 2 success -> focus moves to step 3 checkbox
    step2.focus();
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await vi.waitFor(() => expect(w.find('[data-testid="mkbw-saved-file"]').exists()).toBe(true), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-step3');
  });

  it('E2: card step 4 moves focus to Turn off; card Turn off moves focus to step 4 when enabled or heading when disabled', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    await w.get('[data-testid="mkbw-step1"]').setValue(true);
    await w.get('[data-testid="mkbw-step2"]').trigger('click');
    await vi.waitFor(() => expect(w.find('[data-testid="mkbw-saved-file"]').exists()).toBe(true), { timeout: 10000 });
    await w.get('[data-testid="mkbw-step3"]').setValue(true);
    await nextTick();

    // Step 4 -> Turn off
    const step4 = w.get('[data-testid="mkbw-step4"]').element as HTMLButtonElement;
    step4.focus();
    expect(activeTestId()).toBe('mkbw-step4');
    await w.get('[data-testid="mkbw-step4"]').trigger('click');
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-turn-off');

    // Card Turn off (steps 1-3 still checked in this view -> step 4 is enabled) -> step 4
    const turnOff = w.get('[data-testid="mkbw-turn-off"]').element as HTMLButtonElement;
    turnOff.focus();
    await w.get('[data-testid="mkbw-turn-off"]').trigger('click');
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-step4');

    // Freshly mounted card with writes already on -> step 4 is disabled after Turn off -> card heading
    const mkbw = useMkbwStore();
    expect(mkbw.enableWrites().ok).toBe(true);
    w.unmount();
    mounted.pop();
    const { w: w2 } = await mountWithRouter(GenericWriteCard, '/settings');
    const turnOff2 = w2.get('[data-testid="mkbw-turn-off"]').element as HTMLButtonElement;
    turnOff2.focus();
    await w2.get('[data-testid="mkbw-turn-off"]').trigger('click');
    await flushPromises();
    expect((w2.get('[data-testid="mkbw-step4"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(activeTestId()).toBe('mkbw-card-heading');
  });

  it('E2: card Restore from backup, picked file, and Re-backup return focus to the same button (and Dialog Esc still works)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const exported = await mkbw.takeOptInBackup();
    const { w } = await mountWithRouter(GenericWriteCard, '/settings');

    // 1. Restore from backup -> same button
    const baseBtn = w.get('[data-testid="mkbw-restore-baseline"]').element as HTMLButtonElement;
    baseBtn.focus();
    expect(activeTestId()).toBe('mkbw-restore-baseline');
    await w.get('[data-testid="mkbw-restore-baseline"]').trigger('click');
    await vi.waitFor(() => expect(w.find('[data-testid="mkbw-restore-result"]').exists()).toBe(true), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-restore-baseline');

    // 2. Picked file restore -> same button
    const fileBtn = w.get('[data-testid="mkbw-restore-file"]').element as HTMLButtonElement;
    fileBtn.focus();
    const file = new File([exported.json], exported.fileName, { type: 'application/json' });
    const inputEl = w.get('[data-testid="mkbw-file-input"]').element as HTMLInputElement;
    Object.defineProperty(inputEl, 'files', { configurable: true, value: [file] });
    const fileSpy = vi.spyOn(mkbw, 'restoreFromFile');
    await w.get('[data-testid="mkbw-file-input"]').trigger('change');
    await vi.waitFor(() => expect(fileSpy).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await vi.waitFor(() => expect(mkbw.restoreRunning).toBe(false), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-restore-file');
    fileSpy.mockRestore();

    // 3. Re-backup Dialog Esc -> returns focus to opener
    const rebackupBtn = w.get('[data-testid="mkbw-rebackup"]').element as HTMLButtonElement;
    rebackupBtn.focus();
    await w.get('[data-testid="mkbw-rebackup"]').trigger('click');
    await flushPromises();
    const dlgPanel = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    dlgPanel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(activeTestId()).toBe('mkbw-rebackup');

    // 4. Re-backup confirm -> returns focus to mkbw-rebackup
    const dlSpy = vi.mocked(keyboardExportMod.downloadKeyboardExport);
    dlSpy.mockClear();
    rebackupBtn.focus();
    await w.get('[data-testid="mkbw-rebackup"]').trigger('click');
    await flushPromises();
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-rebackup-confirm"]')!;
    confirmBtn.focus();
    confirmBtn.click();
    await nextTick();
    expect((w.get('[data-testid="mkbw-rebackup"]').element as HTMLButtonElement).disabled).toBe(true);
    await vi.waitFor(() => expect(dlSpy).toHaveBeenCalledTimes(1), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-rebackup');
  });

  it('E2: card Restore K values (clears journal -> heading) and Keep (heading)', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const kbKey = mkbw.activeKbKey!;
    await device.disconnect({ flush: false });

    // Seed differing rgbSleep journal entry -> replug check marks it differs -> mkbw-restore-journal shown
    writeStoredRecord(kbKey, blankRecord({
      journal: [{
        id: 'e2-j:1',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 55 }],
        state: 'stray',
      }],
    }));
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    const { w } = await mountWithRouter(GenericWriteCard, '/settings');
    const jBtn = w.get('[data-testid="mkbw-restore-journal"]').element as HTMLButtonElement;
    jBtn.focus();
    expect(activeTestId()).toBe('mkbw-restore-journal');
    await w.get('[data-testid="mkbw-restore-journal"]').trigger('click');
    await vi.waitFor(() => expect(mkbw.journal).toHaveLength(0), { timeout: 10000 });
    await flushPromises();
    expect(w.find('[data-testid="mkbw-restore-journal"]').exists()).toBe(false);
    expect(activeTestId()).toBe('mkbw-card-heading');

    // Re-seed differing entry for Keep -> focus moves to card heading
    await device.disconnect({ flush: false });
    writeStoredRecord(kbKey, blankRecord({
      journal: [{
        id: 'e2-k:1',
        profile: null,
        kind: 'rgbSleep',
        applied: 'atOnce',
        targets: [{ target: 'rgbSleep', before: 40 }],
        state: 'stray',
      }],
    }));
    await device.connectGenericMock('g60', { latencyMs: 0 });
    await mkbw.waitForFactsRead();
    await flushPromises();

    const keepBtn = w.get('[data-testid="mkbw-keep-values"]').element as HTMLButtonElement;
    keepBtn.focus();
    await w.get('[data-testid="mkbw-keep-values"]').trigger('click');
    await flushPromises();
    const keepConfirm = document.body.querySelector<HTMLButtonElement>('[data-testid="mkbw-keep-confirm"]')!;
    keepConfirm.focus();
    keepConfirm.click();
    await vi.waitFor(() => expect(mkbw.journal).toHaveLength(0), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('mkbw-card-heading');
  });

  it('E2: banner confirmed Restore returns focus to Restore (or link if stopped) and banner Turn off focuses Turn on link', async () => {
    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    await mkbw.takeOptInBackup();
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w } = await mountWithRouter(ViewModeBanner, '/overview');

    // 1. Banner confirmed Restore (stays on) -> focus returns to view-mode-restore
    const restoreBtn = w.get('[data-testid="view-mode-restore"]').element as HTMLButtonElement;
    restoreBtn.focus();
    await w.get('[data-testid="view-mode-restore"]').trigger('click');
    await flushPromises();
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="view-mode-restore-confirm"]')!;
    confirmBtn.focus();
    confirmBtn.click();
    await vi.waitFor(() => expect(mkbw.restoreRunning).toBe(false), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('view-mode-restore');

    // 2. Banner Turn off -> focus moves to view-mode-turn-on link
    const turnOffBtn = w.get('[data-testid="view-mode-turn-off"]').element as HTMLButtonElement;
    turnOffBtn.focus();
    await w.get('[data-testid="view-mode-turn-off"]').trigger('click');
    await flushPromises();
    expect(activeTestId()).toBe('view-mode-turn-on');

    // 3. Banner confirmed Restore that stops (writes no longer on) -> falls back to banner link (view-mode-recover)
    expect(mkbw.enableWrites().ok).toBe(true);
    await nextTick();
    const origRestore = mkbw.restoreFromBaseline.bind(mkbw);
    const stopRestoreSpy = vi.spyOn(mkbw, 'restoreFromBaseline').mockImplementationOnce(async () => {
      await nextTick();
      mkbw.sessionStop = { at: '2026-12-05T00:00:00.000Z', kind: 'timeout', reason: 'stop' };
      return { ok: false, message: 'stop' };
    });
    const restoreBtn2 = w.get('[data-testid="view-mode-restore"]').element as HTMLButtonElement;
    restoreBtn2.focus();
    await w.get('[data-testid="view-mode-restore"]').trigger('click');
    await flushPromises();
    const confirmBtn2 = document.body.querySelector<HTMLButtonElement>('[data-testid="view-mode-restore-confirm"]')!;
    confirmBtn2.focus();
    confirmBtn2.click();
    await flushPromises();
    expect(w.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('sessionStop');
    expect(activeTestId()).toBe('view-mode-recover');
    stopRestoreSpy.mockRestore();
    void origRestore;
  });

  it('E2: negative case — focus moved to an outside button while action is running is never stolen (card & banner)', async () => {
    const outside = document.createElement('button');
    outside.type = 'button';
    outside.setAttribute('data-testid', 'outside-btn');
    outside.textContent = 'Outside';
    document.body.appendChild(outside);

    const device = useDeviceStore();
    await device.connectGenericMock('g60', { latencyMs: 0 });
    const mkbw = useMkbwStore();
    const { w: cardW } = await mountWithRouter(GenericWriteCard, '/settings');

    // Card: gate takeOptInBackup, move focus to outside button before it resolves
    await cardW.get('[data-testid="mkbw-step1"]').setValue(true);
    await nextTick();
    const realBackup = mkbw.takeOptInBackup.bind(mkbw);
    let releaseBackup!: () => void;
    const backupGate = new Promise<void>((r) => { releaseBackup = r; });
    vi.spyOn(mkbw, 'takeOptInBackup').mockImplementationOnce(async () => {
      await backupGate;
      return realBackup();
    });
    const step2 = cardW.get('[data-testid="mkbw-step2"]').element as HTMLButtonElement;
    step2.focus();
    await cardW.get('[data-testid="mkbw-step2"]').trigger('click');
    await nextTick();
    outside.focus();
    expect(activeTestId()).toBe('outside-btn');
    releaseBackup();
    await vi.waitFor(() => expect(cardW.find('[data-testid="mkbw-saved-file"]').exists()).toBe(true), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('outside-btn');

    // Banner: gate restoreFromBaseline, move focus to outside button before it resolves
    expect(mkbw.enableWrites().ok).toBe(true);
    const { w: bannerW } = await mountWithRouter(ViewModeBanner, '/overview');
    const realRestore = mkbw.restoreFromBaseline.bind(mkbw);
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((r) => { releaseRestore = r; });
    vi.spyOn(mkbw, 'restoreFromBaseline').mockImplementationOnce(async (p) => {
      await restoreGate;
      return realRestore(p);
    });
    const restoreBtn = bannerW.get('[data-testid="view-mode-restore"]').element as HTMLButtonElement;
    restoreBtn.focus();
    await bannerW.get('[data-testid="view-mode-restore"]').trigger('click');
    await flushPromises();
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="view-mode-restore-confirm"]')!;
    confirmBtn.focus();
    confirmBtn.click();
    await nextTick();
    outside.focus();
    expect(activeTestId()).toBe('outside-btn');
    releaseRestore();
    await vi.waitFor(() => expect(mkbw.restoreRunning).toBe(false), { timeout: 10000 });
    await flushPromises();
    expect(activeTestId()).toBe('outside-btn');
  });
});

// ================================================================== E3: TopBar pill during stops

describe('E3: TopBar save pill during boardStop, sessionStop, and paused', () => {
  async function writeRgbSleep(val: number): Promise<void> {
    const sync = useSyncStore();
    sync.enqueue({
      key: 'rgbSleep',
      label: 'RGB sleep',
      kind: 'rgbSleep',
      atOnce: true,
      targets: [{ target: 'rgbSleep', before: 5 }],
      write: async (tr) => { await tr.setRgbSleep(val); },
      verify: async (tr) => (await tr.getRgbSleep()) === val,
    });
    await settleTimers(sync.flush().catch(() => undefined));
    await flushPromises();
  }

  async function hoverPillTip(tb: VueWrapper): Promise<string[]> {
    const tipRoot = tb.get('.pill').element.parentElement!;
    tipRoot.dispatchEvent(new Event('pointerenter'));
    await vi.advanceTimersByTimeAsync(400);
    await flushPromises();
    const texts = [...document.querySelectorAll('[role="tooltip"]')].map((e) => e.textContent ?? '');
    tipRoot.dispatchEvent(new Event('pointerleave'));
    await flushPromises();
    return texts;
  }

  it('E3: writes on shows sync.saved; timeoutWriteOn rgbSleep -> sessionStop -> paused -> second timeout -> boardStop match banner titles (en/vi), warn tone, aria-live="off", tooltip bubble, no retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const device = useDeviceStore();
    const sync = useSyncStore();

    await settleTimers(device.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '02 0D 00' } }));
    const mkbw = useMkbwStore();
    await settleTimers(mkbw.takeOptInBackup());
    expect(mkbw.enableWrites().ok).toBe(true);

    const { w: tb } = await mountWithRouter(TopBar, '/overview');
    const { w: banner } = await mountWithRouter(ViewModeBanner, '/overview');

    const pill = () => tb.get('.pill');
    const bannerTitle = () => banner.get('.vmb__title').text();

    // 1. Writes on, no stop -> pill shows mkbw.sync.saved with aria-live="polite"
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('on');
    expect(pill().text()).toContain(t('mkbw.sync.saved'));
    expect(pill().attributes('aria-live')).toBe('polite');
    expect(pill().classes()).not.toContain('pill--stop');

    // 2. First timeoutWriteOn on rgbSleep -> sessionStop (sync.state is 'saved', yet pill shows sessionStopTitle!)
    await writeRgbSleep(15);
    expect(sync.state).toBe('saved');
    expect(mkbw.sessionStop?.kind).toBe('timeout');
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('sessionStop');

    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await nextTick();
      expect(pill().text()).toBe(t('mkbw.banner.sessionStopTitle'));
      expect(pill().text()).toBe(bannerTitle());
      expect(pill().text()).not.toContain(t('sync.saved'));
      expect(pill().text()).not.toContain(t('mkbw.sync.saved'));
      expect(pill().text()).not.toContain('Saved to keyboard');
      expect(pill().text()).not.toContain('Written and read back');
      expect(pill().attributes('aria-live')).toBe('off');
      expect(pill().classes()).toContain('pill--stop');
      expect(tb.find('.pill__retry').exists()).toBe(false);
    }

    // Tooltip shows sync.lastProblem when set, else sessionStopBody
    expect(sync.lastProblem).toBeTruthy();
    expect(await hoverPillTip(tb)).toEqual([sync.lastProblem!]);
    sync.lastProblem = null;
    await nextTick();
    expect(await hoverPillTip(tb)).toEqual([
      t('mkbw.banner.sessionStopBody', { why: t('mkbw.banner.sessionWhyTimeout') }),
    ]);

    // 3. Reconnect with open differing rgbSleep journal -> paused state
    await settleTimers(device.disconnect({ flush: false }));
    await settleTimers(device.connectGenericMock('g60', { latencyMs: 0, quirks: { timeoutWriteOn: '02 0D 00' } }));
    await settleTimers(mkbw.waitForFactsRead());
    await flushPromises();
    expect(mkbw.hasBlockingJournal).toBe(true);
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('paused');

    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await nextTick();
      expect(pill().text()).toBe(t('mkbw.banner.pausedTitle'));
      expect(pill().text()).toBe(bannerTitle());
      expect(pill().text()).not.toContain(t('sync.saved'));
      expect(pill().text()).not.toContain(t('mkbw.sync.saved'));
      expect(pill().attributes('aria-live')).toBe('off');
      expect(pill().classes()).toContain('pill--stop');
      expect(tb.find('.pill__retry').exists()).toBe(false);
    }
    expect(await hoverPillTip(tb)).toEqual([
      t('mkbw.banner.pausedBody', { k: mkbw.blockingTargetCount }),
    ]);

    // 4. Keep current values (auto-resumes writes since opt-in persists) and write rgbSleep a second time -> boardStop!
    await settleTimers(mkbw.keepCurrentValues());
    expect(mkbw.writesActive).toBe(true);
    await writeRgbSleep(25);
    expect(sync.state).toBe('saved');
    expect(mkbw.boardStop).not.toBeNull();
    expect(banner.get('[data-testid="view-mode-banner"]').attributes('data-banner-state')).toBe('boardStop');

    for (const loc of ['vi', 'en'] as const) {
      setLocale(loc);
      await nextTick();
      expect(pill().text()).toBe(t('mkbw.banner.boardStopTitle'));
      expect(pill().text()).toBe(bannerTitle());
      expect(pill().text()).not.toContain(t('sync.saved'));
      expect(pill().text()).not.toContain(t('mkbw.sync.saved'));
      expect(pill().text()).not.toContain('Saved to keyboard');
      expect(pill().text()).not.toContain('Written and read back');
      expect(pill().attributes('aria-live')).toBe('off');
      expect(pill().classes()).toContain('pill--stop');
      expect(tb.find('.pill__retry').exists()).toBe(false);
    }

    // Tooltip shows sync.lastProblem when set, else boardStop.reason
    expect(sync.lastProblem).toBeTruthy();
    expect(await hoverPillTip(tb)).toEqual([sync.lastProblem!]);
    sync.lastProblem = null;
    await nextTick();
    expect(await hoverPillTip(tb)).toEqual([mkbw.boardStop!.reason]);
  });
});

// ================================================================== E4: ?quirk= reaches the mock

describe('E4: App.vue forwards devQuirksFromSearch() to connectGenericMock', () => {
  it('E4: ?mock=g60&quirk=timeoutWriteOn:02%200D%2000#/settings passes quirks.timeoutWriteOn to GenericMockTransport', async () => {
    const origHref = window.location.href;
    window.history.replaceState({}, '', '/?mock=g60&quirk=timeoutWriteOn:02%200D%2000#/settings');
    try {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
      });
      await router.push('/settings');
      await router.isReady();

      const w = mount(App, {
        global: { plugins: [pinia, router], stubs: { Sidebar: true, TopBar: true, ConnectScreen: true } },
        attachTo: document.body,
      });
      mounted.push(w);

      const device = useDeviceStore();
      await vi.waitFor(() => expect(device.connected).toBe(true), { timeout: 10000 });
      expect(device.support).toBe('generic');
      expect(device.transport).toBeInstanceOf(GenericMockTransport);
      const quirks = (device.transport as unknown as { quirks?: { timeoutWriteOn?: string } }).quirks;
      expect(quirks?.timeoutWriteOn).toBe('02 0D 00');
    } finally {
      window.history.replaceState({}, '', origHref);
    }
  });
});
