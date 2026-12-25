<script setup lang="ts">
// Import block for a keyboard's own switch list (SWL step 3 §1, §2, §4, §6, §7).
// Web: draggable bookmarklet, same-tab maker links (flush -> disconnect -> assign), copy code, paste/file dialog.
// Desktop: "Open EverDriver in browser" (tauri-plugin-opener) + paste/file dialog; no bookmarklet.
// Never shown on AE64 Max/Pro.
import { computed, onBeforeUnmount, ref, useId } from 'vue';
import {
  IconBookmark, IconCheck, IconClipboardText, IconCopy, IconExternalLink, IconFileUpload,
} from '@tabler/icons-vue';
import Button from '../ui/Button.vue';
import Dialog from '../ui/Dialog.vue';
import { useToast } from '../ui/toast';
import { SWITCH_LIST_WEB_URL, openSwitchListInBrowser, switchListNav } from './switchListNav';
import {
  MAKER_URLS,
  SWL_HAR_MAX_BYTES,
  acceptsImport,
  buildBookmark,
  buildBookmarkCode,
  getSwitchListToken,
} from '../../swl';
import { useDeviceStore } from '../../stores/device';
import { useSwitchListStore } from '../../stores/switchList';
import { DESKTOP } from '../../update/desktop';
import { t } from '../../i18n/vi';

const device = useDeviceStore();
const swl = useSwitchListStore();
const toast = useToast();

const isDesktop = computed(() => DESKTOP);
const isAe64 = computed(() => device.connected && !acceptsImport(device.info?.boardIdHex));
const connectedGeneric = computed(() => device.connected && acceptsImport(device.info?.boardIdHex));

const dragHintShown = ref(false);
const leaving = ref(false);
const codeCopied = ref(false);
const openBrowserFailed = ref(false);

const pasteOpen = ref(false);
const pasteText = ref('');
const pasteAreaId = useId();
const fileInputRef = ref<HTMLInputElement | null>(null);

let copyTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(copyTimer));

function bookmarkOptions() {
  return {
    token: getSwitchListToken(),
    texts: {
      noKeyboard: t('swl.bm.noKeyboard'),
      noList: t('swl.bm.noList'),
    },
  };
}

const bookmarkHref = computed(() => (isDesktop.value || isAe64.value ? '' : buildBookmark(bookmarkOptions())));

function onBookmarkActivate(): void {
  dragHintShown.value = true;
}

function onBookmarkAuxClick(e: MouseEvent): void {
  if (e.button === 2) return; // keep context menu
  e.preventDefault();
  onBookmarkActivate();
}

async function openMaker(url: string): Promise<void> {
  if (leaving.value) return;
  leaving.value = true;
  try {
    await device.leaveForMaker(() => switchListNav.assign(url));
  } finally {
    leaving.value = false;
  }
}

async function copyCode(): Promise<void> {
  const code = buildBookmarkCode(bookmarkOptions());
  try {
    if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
    await navigator.clipboard.writeText(code);
    codeCopied.value = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { codeCopied.value = false; }, 2000);
    toast.show(t('swl.import.codeCopied'), 'success');
  } catch {
    toast.show(t('diagnostics.copyFailed'), 'error');
  }
}

async function openInBrowser(): Promise<void> {
  openBrowserFailed.value = false;
  const ok = await openSwitchListInBrowser();
  if (!ok) openBrowserFailed.value = true;
}

function openPasteDialog(): void {
  pasteText.value = '';
  pasteOpen.value = true;
}

function closePasteDialog(): void {
  pasteText.value = '';
  pasteOpen.value = false;
}

function submitPaste(): void {
  const raw = pasteText.value;
  // Clear before parsing so pasted HAR headers/cookies never linger in the DOM.
  pasteText.value = '';
  pasteOpen.value = false;
  if (!raw.trim()) return;
  swl.paste(raw);
}

async function onFilePicked(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  pasteText.value = '';
  pasteOpen.value = false;
  if (file.size > SWL_HAR_MAX_BYTES) {
    swl.paste('');
    return;
  }
  try {
    const text = await file.text();
    swl.paste(text);
  } catch {
    swl.paste('');
  }
}
</script>

<template>
  <div v-if="!isAe64" class="swli" data-testid="switch-list-import">
    <p class="swli__note" data-testid="swl-send-note">{{ t('swl.import.sendNote') }}</p>

    <template v-if="!isDesktop">
      <div class="swli__block">
        <p class="swli__step">{{ t('swl.import.step1') }}</p>
        <div class="swli__row">
          <a
            :href="bookmarkHref"
            draggable="true"
            class="swli__bm"
            data-testid="swl-bookmark"
            @click.prevent="onBookmarkActivate"
            @auxclick="onBookmarkAuxClick"
            @keydown.enter.prevent="onBookmarkActivate"
          >
            <IconBookmark :size="15" aria-hidden="true" />
            <span>{{ t('swl.import.bookmark') }}</span>
          </a>
        </div>
        <p v-if="dragHintShown" class="swli__hint" role="status" data-testid="swl-drag-hint">
          {{ t('swl.import.dragHint') }}
        </p>
      </div>

      <div class="swli__block">
        <p class="swli__step">{{ t('swl.import.step2') }}</p>
        <div class="swli__row">
          <Button
            variant="secondary"
            size="sm"
            :icon="IconExternalLink"
            :loading="leaving"
            :disabled="leaving"
            data-testid="swl-open-maker"
            @click="openMaker(MAKER_URLS.main)"
          >
            {{ t('swl.import.openMaker') }}
          </Button>
          <button
            type="button"
            class="swli__link"
            :disabled="leaving"
            data-testid="swl-open-backup"
            @click="openMaker(MAKER_URLS.backup)"
          >
            {{ t('swl.import.openBackup') }}
          </button>
        </div>
      </div>

      <p class="swli__step">{{ t('swl.import.step3') }}</p>

      <div class="swli__alts">
        <Button
          variant="ghost"
          size="sm"
          :icon="codeCopied ? IconCheck : IconCopy"
          data-testid="swl-copy-code"
          @click="copyCode"
        >
          {{ codeCopied ? t('info.copied') : t('swl.import.copyCode') }}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          :icon="IconClipboardText"
          data-testid="swl-paste-open"
          @click="openPasteDialog"
        >
          {{ t('swl.import.paste') }}
        </Button>
      </div>
    </template>

    <template v-else>
      <p class="swli__step">{{ t('swl.import.desktopHint') }}</p>
      <div class="swli__row">
        <Button
          variant="secondary"
          size="sm"
          :icon="IconExternalLink"
          data-testid="swl-open-browser"
          @click="openInBrowser"
        >
          {{ t('swl.import.openBrowser') }}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          :icon="IconClipboardText"
          data-testid="swl-paste-open"
          @click="openPasteDialog"
        >
          {{ t('swl.import.paste') }}
        </Button>
      </div>
      <p v-if="openBrowserFailed" class="swli__err" role="alert" data-testid="swl-browser-err">
        {{ t('swl.import.openBrowserFailed', { url: SWITCH_LIST_WEB_URL }) }}
      </p>
    </template>

    <Dialog v-model:open="pasteOpen" :title="t('swl.paste.title')" :width="520">
      <div class="swli__dlg" data-testid="swl-paste-dialog">
        <p class="swli__dlg-intro">{{ t('swl.paste.intro') }}</p>
        <p class="swli__dlg-note" data-testid="swl-paste-send-note">{{ t('swl.import.sendNote') }}</p>
        <p v-if="connectedGeneric" class="swli__dlg-note">
          {{ t('swl.paste.connectedNote', { name: device.displayName }) }}
        </p>
        <div class="swli__field">
          <label :for="pasteAreaId" class="swli__label">{{ t('swl.paste.label') }}</label>
          <textarea
            :id="pasteAreaId"
            v-model="pasteText"
            class="swli__area"
            rows="5"
            spellcheck="false"
            :placeholder="t('swl.paste.placeholder')"
            data-testid="swl-paste-input"
          />
        </div>
        <div class="swli__file-row">
          <input
            ref="fileInputRef"
            type="file"
            accept=".json,.har,.txt,application/json"
            hidden
            data-testid="swl-paste-file-input"
            @change="onFilePicked"
          >
          <Button
            variant="secondary"
            size="sm"
            :icon="IconFileUpload"
            data-testid="swl-paste-file-btn"
            @click="fileInputRef?.click()"
          >
            {{ t('swl.paste.pickFile') }}
          </Button>
        </div>
      </div>
      <template #footer>
        <Button variant="secondary" @click="closePasteDialog">{{ t('sw.cancel') }}</Button>
        <Button
          variant="primary"
          :disabled="!pasteText.trim()"
          data-testid="swl-paste-submit"
          @click="submitPaste"
        >
          {{ t('swl.paste.submit') }}
        </Button>
      </template>
    </Dialog>
  </div>
</template>

<style scoped>
.swli {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  font-size: var(--fs-label);
  line-height: 1.45;
  color: var(--fg-2);
  text-align: left;
}
.swli__note {
  margin: 0;
  color: var(--fg-3);
  font-size: var(--fs-caption);
  line-height: 1.5;
}
.swli__block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.swli__step {
  margin: 0;
  color: var(--fg-2);
}
.swli__row, .swli__alts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
.swli__alts {
  padding-top: var(--s-1);
  border-top: 1px solid var(--line-1);
}
.swli__bm {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: var(--r-control);
  border: 1px dashed var(--acc);
  background: var(--acc-soft);
  color: var(--fg-1);
  font-size: var(--fs-label);
  font-weight: 600;
  text-decoration: none;
  cursor: grab;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease);
}
.swli__bm:hover {
  background: color-mix(in srgb, var(--acc) 22%, var(--tint-base));
}
.swli__bm:focus-visible {
  outline: 2px solid var(--acc);
  outline-offset: 2px;
}
.swli__hint {
  margin: 0;
  color: var(--fg-1);
  font-size: var(--fs-caption);
}
.swli__link {
  background: transparent;
  border: 0;
  padding: 2px 4px;
  border-radius: 4px;
  color: var(--fg-2);
  font: inherit;
  font-size: var(--fs-caption);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.swli__link:hover:not(:disabled) {
  color: var(--fg-1);
}
.swli__link:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.swli__err {
  margin: 0;
  color: var(--danger);
  font-size: var(--fs-caption);
}
.swli__dlg {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
}
.swli__dlg-intro, .swli__dlg-note {
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.5;
  color: var(--fg-2);
}
.swli__dlg-note {
  color: var(--fg-3);
}
.swli__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.swli__label {
  font-size: var(--fs-label);
  font-weight: 600;
  color: var(--fg-1);
}
.swli__area {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--fs-caption);
  line-height: 1.45;
  resize: vertical;
}
.swli__area:focus-visible {
  outline: none;
  border-color: var(--acc);
  box-shadow: var(--focus-ring);
}
.swli__file-row {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}
</style>
