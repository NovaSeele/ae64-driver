<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, useId } from 'vue';
import { IconAlertTriangle, IconInfoCircle } from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import KeyboardInfoDialog from './KeyboardInfoDialog.vue';
import { t } from '../../i18n/vi';
import { listKeyboards, readKeyboard, type KbiListed } from '../../kbi/desktop';
import type { KbiCollection, KbiDevice, KbiInterface } from '../../kbi/types';
import { startWebSession, usbUsable, type KbiPicked, type KbiWebSession } from '../../kbi/web';
import { useDeviceStore } from '../../stores/device';
import { useSettingsStore } from '../../stores/settings';
import { DESKTOP } from '../../update/desktop';

const POLL_MS = 2000;

interface OpenDialogData {
  source: 'web' | 'desktop';
  device: KbiDevice;
  interfaces: KbiInterface[];
  collections: KbiCollection[];
  session: KbiWebSession | null;
}

const device = useDeviceStore();
const settings = useSettingsStore();

const isDesktop = DESKTOP;
const usbRestarting = computed(() => settings.pollingState === 'applying' || settings.pollingState === 'reconnecting');
const blocked = computed(() => device.status === 'connecting' || usbRestarting.value);

const rootEl = ref<HTMLElement | null>(null);
const mainBtnRef = ref<{ $el?: HTMLElement } | null>(null);
const listEl = ref<HTMLElement | null>(null);
const listId = useId();

// Web state
const usbState = ref<'unknown' | 'usable' | 'unavailable'>('unknown');
const picking = ref(false);
let activeSession: KbiWebSession | null = null;

// Desktop state
const listed = ref<KbiListed[]>([]);
const listOpen = ref(false);
const reading = ref(false);
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollActive = false;
let pollInFlight = false;
let pollSeq = 0;
let readSeq = 0;

// Shared state
const inlineError = ref('');
const dialogOpen = ref(false);
const dialogData = ref<OpenDialogData | null>(null);
let unmounted = false;

function hex4(n: number): string {
  return (n & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}

function isSecurityError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'SecurityError';
}

function desktopReadErrorCode(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  return 'failed';
}

function sameListed(a: readonly KbiListed[], b: readonly KbiListed[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id
      || a[i].vendorId !== b[i].vendorId
      || a[i].productId !== b[i].productId
      || a[i].name !== b[i].name
    ) {
      return false;
    }
  }
  return true;
}

function applyListed(next: KbiListed[]): void {
  if (sameListed(listed.value, next)) return;
  const focusInList = !!(listEl.value && document.activeElement && listEl.value.contains(document.activeElement));
  listed.value = next;
  if (next.length <= 1 && listOpen.value) {
    listOpen.value = false;
    if (focusInList) {
      void nextTick(() => {
        const btn = mainBtnRef.value?.$el;
        if (btn && !btn.hasAttribute('disabled')) btn.focus();
      });
    }
  }
}

async function refreshDesktopList(): Promise<void> {
  if (!pollActive || pollInFlight) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  pollInFlight = true;
  const seq = pollSeq;
  try {
    const next = await listKeyboards();
    if (!pollActive || seq !== pollSeq) return;
    applyListed(next);
  } catch {
    if (!pollActive || seq !== pollSeq) return;
    applyListed([]);
  } finally {
    pollInFlight = false;
  }
}

function clearPollTimer(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function ensurePollTimer(): void {
  if (!pollActive || pollTimer !== null) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  pollTimer = setInterval(() => {
    void refreshDesktopList();
  }, POLL_MS);
}

function onVisibilityChange(): void {
  if (!pollActive) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    void refreshDesktopList();
    ensurePollTimer();
  } else {
    clearPollTimer();
  }
}

function startPolling(): void {
  if (!isDesktop || pollActive) return;
  pollActive = true;
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof document === 'undefined' || document.visibilityState === 'visible') {
    void refreshDesktopList();
    ensurePollTimer();
  }
}

function stopPolling(): void {
  pollActive = false;
  pollSeq += 1;
  clearPollTimer();
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }
}

onMounted(() => {
  if (isDesktop) {
    startPolling();
  } else {
    void usbUsable().then((ok) => {
      if (unmounted) return;
      usbState.value = ok ? 'usable' : 'unavailable';
    });
  }
});

onActivated(() => {
  if (isDesktop) startPolling();
});

onDeactivated(() => {
  if (isDesktop) stopPolling();
});

onBeforeUnmount(() => {
  unmounted = true;
  readSeq += 1;
  stopPolling();
  const s = activeSession;
  activeSession = null;
  if (s) void s.dispose();
});

async function startWebPick(wide: boolean): Promise<void> {
  if (blocked.value || picking.value) return;
  inlineError.value = '';
  const activeEl = document.activeElement instanceof HTMLElement && rootEl.value?.contains(document.activeElement)
    ? document.activeElement
    : null;
  picking.value = true;
  const session = startWebSession();
  activeSession = session;
  let picked: KbiPicked | null;
  try {
    // First call in the click handler to preserve user activation.
    picked = await session.pickUsb(wide);
  } catch (err) {
    if (activeSession === session) activeSession = null;
    picking.value = false;
    await session.dispose();
    if (unmounted) return;
    if (isSecurityError(err)) {
      usbState.value = 'unavailable';
      return;
    }
    inlineError.value = t('kbi.err.pick');
    return;
  }
  if (unmounted || activeSession !== session) {
    await session.dispose();
    return;
  }
  picking.value = false;
  if (!picked) {
    activeSession = null;
    await session.dispose();
    return;
  }
  dialogData.value = {
    source: 'web',
    device: picked.device,
    interfaces: picked.interfaces,
    collections: [],
    session,
  };
  await nextTick();
  if (unmounted || activeSession !== session) {
    await session.dispose();
    return;
  }
  if (activeEl && activeEl.isConnected && !activeEl.hasAttribute('disabled')) {
    activeEl.focus();
  }
  dialogOpen.value = true;
}

async function readDesktopDevice(id: string): Promise<void> {
  if (blocked.value || reading.value) return;
  inlineError.value = '';
  const activeEl = document.activeElement instanceof HTMLElement && rootEl.value?.contains(document.activeElement)
    ? document.activeElement
    : null;
  reading.value = true;
  const seq = ++readSeq;
  try {
    const res = await readKeyboard(id);
    if (unmounted || seq !== readSeq) return;
    reading.value = false;
    dialogData.value = {
      source: 'desktop',
      device: res.device,
      interfaces: res.interfaces,
      collections: res.collections,
      session: null,
    };
    await nextTick();
    if (unmounted || seq !== readSeq) return;
    if (activeEl && activeEl.isConnected && !activeEl.hasAttribute('disabled')) {
      activeEl.focus();
    }
    dialogOpen.value = true;
  } catch (err) {
    if (unmounted || seq !== readSeq) return;
    reading.value = false;
    const code = desktopReadErrorCode(err);
    inlineError.value = code === 'unplugged' || code === 'unknown-device'
      ? t('kbi.err.unplugged')
      : t('kbi.err.readFailed');
    await nextTick();
    if (unmounted || seq !== readSeq) return;
    if (activeEl && activeEl.isConnected && !activeEl.hasAttribute('disabled')) {
      activeEl.focus();
    }
  }
}

function handleDesktopButtonClick(): void {
  if (blocked.value || reading.value || listed.value.length === 0) return;
  if (listed.value.length === 1) {
    listOpen.value = false;
    void readDesktopDevice(listed.value[0].id);
    return;
  }
  listOpen.value = !listOpen.value;
}

function onListKeydown(e: KeyboardEvent): void {
  if (!listEl.value) return;
  const items = [...listEl.value.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  if (!items.length) return;
  const idx = items.indexOf(document.activeElement as HTMLButtonElement);
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    items[(idx + 1) % items.length].focus();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    items[(idx - 1 + items.length) % items.length].focus();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    listOpen.value = false;
    mainBtnRef.value?.$el?.focus();
  }
}

function onDialogClosed(): void {
  activeSession = null;
}
</script>

<template>
  <div v-if="isDesktop || usbState !== 'unknown'" ref="rootEl" class="kbi" data-test="kbi-block">
    <template v-if="!isDesktop">
      <template v-if="usbState === 'usable'">
        <Button
          ref="mainBtnRef"
          variant="secondary"
          size="md"
          :icon="IconInfoCircle"
          :disabled="blocked"
          data-test="kbi-button"
          @click="startWebPick(false)"
        >
          {{ t('kbi.button') }}
        </Button>
        <button
          type="button"
          class="kbi__link"
          :disabled="blocked"
          data-test="kbi-wide-link"
          @click="startWebPick(true)"
        >
          {{ t('kbi.wideLink') }}
        </button>
        <p class="kbi__note">{{ t('kbi.note') }}</p>
      </template>
      <p v-else class="kbi__note" data-test="kbi-unsupported">{{ t('kbi.usbUnsupported') }}</p>
    </template>

    <template v-else>
      <Button
        ref="mainBtnRef"
        variant="secondary"
        size="md"
        :icon="IconInfoCircle"
        :loading="reading"
        :disabled="blocked || listed.length === 0"
        :aria-expanded="listed.length > 1 ? listOpen : undefined"
        :aria-controls="listed.length > 1 ? listId : undefined"
        data-test="kbi-button"
        @click="handleDesktopButtonClick"
      >
        {{ reading ? t('kbi.desktop.reading') : t('kbi.button') }}
      </Button>

      <p v-if="listed.length === 0" class="kbi__plug" data-test="kbi-plug-note">
        {{ t('kbi.desktop.plugUsb') }}
      </p>

      <ul
        v-if="listOpen && listed.length > 1"
        :id="listId"
        ref="listEl"
        class="kbi__list"
        :aria-label="t('kbi.desktop.chooseLabel')"
        data-test="kbi-desktop-list"
        @keydown="onListKeydown"
      >
        <li v-for="item in listed" :key="item.id">
          <button
            type="button"
            class="kbi__item"
            :disabled="blocked || reading"
            :data-kbi-id="item.id"
            @click="readDesktopDevice(item.id)"
          >
            <span class="kbi__item-name">{{ item.name || t('kbi.unknownValue') }}</span>
            <span class="kbi__item-id num">{{ hex4(item.vendorId) }}:{{ hex4(item.productId) }}</span>
          </button>
        </li>
      </ul>

      <p class="kbi__note">{{ t('kbi.note') }}</p>
    </template>

    <p v-if="inlineError" class="kbi__error" role="alert" data-test="kbi-inline-error">
      <IconAlertTriangle :size="15" stroke-width="1.5" aria-hidden="true" />
      <span>{{ inlineError }}</span>
    </p>

    <KeyboardInfoDialog
      v-if="dialogData"
      v-model:open="dialogOpen"
      :source="dialogData.source"
      :device="dialogData.device"
      :interfaces="dialogData.interfaces"
      :initial-collections="dialogData.collections"
      :session="dialogData.session"
      @closed="onDialogClosed"
    />
  </div>
</template>

<style scoped>
.kbi {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  margin-top: var(--s-2);
  padding-top: var(--s-4);
  border-top: 1px solid var(--line-1);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-2);
}
.kbi__link {
  background: transparent;
  border: 0;
  padding: 2px 6px;
  border-radius: 4px;
  color: var(--fg-2);
  font-size: var(--fs-label);
  text-decoration: underline;
  text-underline-offset: 2px;
  transition: color var(--t-fast) var(--ease);
}
.kbi__link:hover:not(:disabled) {
  color: var(--fg-1);
}
.kbi__link:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.kbi__plug {
  font-size: var(--fs-label);
  color: var(--fg-2);
}
.kbi__note {
  max-width: 440px;
  font-size: var(--fs-caption);
  color: var(--fg-3);
  line-height: 1.5;
  text-align: center;
  overflow-wrap: break-word;
}
.kbi__list {
  width: 100%;
  max-width: 380px;
  margin: var(--s-1) 0 0;
  padding: var(--s-1);
  list-style: none;
  border: 1px solid var(--line-2);
  border-radius: var(--r-card);
  background: var(--bg-2);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.kbi__item {
  width: 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding: 8px 10px;
  border: 0;
  border-radius: var(--r-control);
  background: transparent;
  color: var(--fg-1);
  font-size: var(--fs-label);
  text-align: left;
  transition: background var(--t-fast) var(--ease);
}
.kbi__item:hover:not(:disabled) {
  background: var(--bg-3);
}
.kbi__item:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.kbi__item-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kbi__item-id {
  flex: none;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--fs-caption);
  color: var(--fg-3);
}
.kbi__error {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  max-width: 440px;
  font-size: var(--fs-label);
  color: var(--danger);
  text-align: left;
}
.kbi__error svg {
  flex: none;
  margin-top: 2px;
}
</style>
