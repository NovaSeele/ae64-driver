<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import Dialog from '../ui/Dialog.vue';
import Button from '../ui/Button.vue';
import { GITHUB_KEYBOARD_INFO_ISSUE_URL } from '../../data/keyboardExport';
import { t, type MessageKey } from '../../i18n/vi';
import { buildReport, reportFile } from '../../kbi/report';
import { saveFile } from '../../kbi/save';
import { sendReport, type KbiSendResult } from '../../kbi/send';
import type { KbiCollection, KbiDevice, KbiHid, KbiInterface, KbiVerdict } from '../../kbi/types';
import { kbiVerdict } from '../../kbi/verdict';
import type { KbiWebSession } from '../../kbi/web';
import { DESKTOP } from '../../update/desktop';

const open = defineModel<boolean>('open', { required: true });

const props = withDefaults(defineProps<{
  source: 'web' | 'desktop';
  device: KbiDevice;
  interfaces: readonly KbiInterface[];
  initialCollections?: readonly KbiCollection[];
  session?: KbiWebSession | null;
}>(), {
  initialCollections: () => [],
  session: null,
});

const emit = defineEmits<{ closed: [] }>();

type ChannelStep = 'idle' | 'reading' | 'read' | 'ask-f2' | 'confirmed-empty';
type FailReason = Exclude<Extract<KbiSendResult, { status: 'failed' }>['reason'], 'aborted'>;

const VERDICT_KEY: Record<KbiVerdict, MessageKey> = {
  receiver: 'kbi.verdict.receiver',
  platform: 'kbi.verdict.platform',
  'platform-new': 'kbi.verdict.platformNew',
  via: 'kbi.verdict.via',
  vendor: 'kbi.verdict.vendor',
  none: 'kbi.verdict.none',
  unknown: 'kbi.verdict.unknown',
};

const REASON_KEY: Record<FailReason, MessageKey> = {
  limited: 'kbi.send.reasonLimited',
  full: 'kbi.send.reasonFull',
  timeout: 'kbi.send.reasonTimeout',
  network: 'kbi.send.reasonNetwork',
  refused: 'kbi.send.reasonRefused',
};

const modelId = useId();
const softwareId = useId();
const issueUrlId = useId();
const f2QuestionId = useId();

const channelsEl = ref<HTMLElement | null>(null);
const resultEl = ref<HTMLElement | null>(null);

const model = ref('');
const software = ref('');
const hidState = ref<KbiHid>(props.source === 'desktop' ? 'full' : 'skipped');
const collections = ref<KbiCollection[]>([...props.initialCollections]);
const channelStep = ref<ChannelStep>('idle');
const channelError = ref('');
const locked = ref(false);
const sending = ref(false);
const savedReport = ref<{ name: string; body: string } | null>(null);
const sentUser = ref({ model: '', software: '' });
const saveError = ref(false);
const sendResult = ref<KbiSendResult | null>(null);

let abortCtrl: AbortController | null = null;
let dialogRunId = 0;
let activeSessionForCleanup: KbiWebSession | null = null;

function hex4(n: number): string {
  return (n & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}

const isDesktop = computed(() => DESKTOP || props.source === 'desktop');
const vidPidText = computed(() => `${hex4(props.device.vendorId)}:${hex4(props.device.productId)}`);
const versionText = computed(() =>
  props.device.usbVersion ? `${props.device.deviceVersion} (USB ${props.device.usbVersion})` : props.device.deviceVersion,
);

/** Web: the channels are not read yet. Reading them is then the main step, and sending without them is "skip" (DESIGN §4b). */
const channelsPending = computed(() =>
  props.source === 'web' && !locked.value && channelStep.value !== 'read' && channelStep.value !== 'confirmed-empty');

const showPreSendVerdict = computed(() => {
  if (sendResult.value?.status === 'sent') return false;
  if (props.source === 'desktop') return true;
  return channelStep.value === 'read' || channelStep.value === 'confirmed-empty';
});

const preSendVerdict = computed<KbiVerdict>(() => {
  const hid: KbiHid = props.source === 'desktop' ? 'full' : hidState.value;
  const cols = hid === 'full' || hid === 'read' ? collections.value : [];
  return kbiVerdict(props.device.vendorId, hid, cols);
});

const failReasonKey = computed<MessageKey | null>(() => {
  const res = sendResult.value;
  if (!res || res.status !== 'failed' || res.reason === 'aborted') return null;
  return REASON_KEY[res.reason];
});

function resetState(): void {
  dialogRunId += 1;
  model.value = '';
  software.value = '';
  hidState.value = props.source === 'desktop' ? 'full' : 'skipped';
  collections.value = [...props.initialCollections];
  channelStep.value = 'idle';
  channelError.value = '';
  locked.value = false;
  sending.value = false;
  savedReport.value = null;
  saveError.value = false;
  sendResult.value = null;
  activeSessionForCleanup = props.session ?? null;
}

function cleanup(notifyClosed: boolean): void {
  stopIgnoringMouse?.();
  dialogRunId += 1;
  if (abortCtrl) {
    abortCtrl.abort();
    abortCtrl = null;
  }
  sending.value = false;
  const session = activeSessionForCleanup ?? props.session ?? null;
  activeSessionForCleanup = null;
  if (session) {
    void session.dispose();
  }
  if (notifyClosed) {
    emit('closed');
  }
}

watch(
  open,
  (isOpen, wasOpen) => {
    if (isOpen) {
      resetState();
    } else if (wasOpen) {
      cleanup(true);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (open.value || abortCtrl || activeSessionForCleanup) {
    cleanup(false);
  }
});

/** After a read, focus goes to what it found. Never to a send button: an Enter meant for the browser's list must not send. */
async function focusOutcome(): Promise<void> {
  await nextTick();
  (resultEl.value ?? channelsEl.value?.querySelector<HTMLElement>('[tabindex="-1"]'))?.focus();
}

async function handleReadChannels(): Promise<void> {
  if (locked.value || channelStep.value === 'reading' || !props.session) return;
  const runId = dialogRunId;
  channelError.value = '';
  channelStep.value = 'reading';
  try {
    const cols = await props.session.readChannels();
    if (runId !== dialogRunId) return;
    if (locked.value) { channelStep.value = 'idle'; return; } // sent meanwhile, as "skipped"
    if (cols.length > 0) {
      collections.value = cols;
      hidState.value = 'read';
      channelStep.value = 'read';
    } else {
      collections.value = [];
      hidState.value = 'skipped';
      channelStep.value = 'ask-f2';
    }
    void focusOutcome();
  } catch {
    if (runId !== dialogRunId) return;
    if (locked.value) { channelStep.value = 'idle'; return; }
    collections.value = [];
    hidState.value = 'skipped';
    channelStep.value = 'idle';
    channelError.value = t('kbi.err.channels');
    void focusOutcome();
  }
}

function confirmEmptyChannels(): void {
  if (locked.value) return;
  collections.value = [];
  hidState.value = 'empty';
  channelStep.value = 'confirmed-empty';
  void focusOutcome();
}

/**
 * The dialog gets shorter when sending starts, so the second click of a double click on a send button lands on "Close" or
 * on the backdrop: it would close the dialog and cancel the report. The mouse is ignored for one double-click time; keys
 * and clicks made by a key (detail 0) are not.
 */
const DOUBLE_CLICK_MS = 500;
let stopIgnoringMouse: (() => void) | null = null;

function ignoreSecondClick(): void {
  stopIgnoringMouse?.();
  const swallow = (e: Event): void => {
    if (e.type === 'click' && (e as MouseEvent).detail === 0) return;
    e.stopPropagation();
    e.preventDefault();
  };
  window.addEventListener('pointerdown', swallow, true);
  window.addEventListener('click', swallow, true);
  const timer = setTimeout(() => stopIgnoringMouse?.(), DOUBLE_CLICK_MS);
  stopIgnoringMouse = () => {
    clearTimeout(timer);
    window.removeEventListener('pointerdown', swallow, true);
    window.removeEventListener('click', swallow, true);
    stopIgnoringMouse = null;
  };
}

async function performSend(body: string): Promise<void> {
  ignoreSecondClick();
  const runId = dialogRunId;
  const ctrl = new AbortController();
  abortCtrl = ctrl;
  sending.value = true;
  sendResult.value = null;

  const res = await sendReport(body, { signal: ctrl.signal });
  if (abortCtrl === ctrl) abortCtrl = null;
  if (runId !== dialogRunId) return;

  sending.value = false;
  if (res.status === 'failed' && res.reason === 'aborted') return;
  sendResult.value = res;
}

function trySave(file: { name: string; body: string }): void {
  try {
    saveFile(file.name, file.body);
    saveError.value = false;
  } catch {
    saveError.value = true;
  }
}

async function handleSendAndSave(): Promise<void> {
  if (sending.value || locked.value || sendResult.value?.status === 'sent') return;
  locked.value = true;
  sending.value = true;
  saveError.value = false;
  sendResult.value = null;

  const hid: KbiHid = props.source === 'desktop' ? 'full' : hidState.value;
  const cols = hid === 'full' || hid === 'read' ? collections.value : [];
  const report = buildReport({
    source: props.source,
    device: props.device,
    interfaces: props.interfaces,
    hid,
    collections: cols,
    model: model.value,
    software: software.value,
  });
  const file = reportFile(report);
  savedReport.value = file;
  sentUser.value = report.user;

  trySave(file);
  await performSend(file.body);
}

async function handleRetrySend(): Promise<void> {
  if (sending.value || !savedReport.value || sendResult.value?.status === 'sent') return;
  if (saveError.value) trySave(savedReport.value); // a file already saved is not saved twice
  await performSend(savedReport.value.body);
}

function selectAll(e: FocusEvent): void {
  (e.target as HTMLInputElement | null)?.select();
}
</script>

<template>
  <Dialog v-model:open="open" :title="t('kbi.dialog.title')" :width="500">
    <div class="kbi-dlg">
      <p class="kbi-dlg__safe">{{ t('kbi.dialog.safeNote') }}</p>

      <dl class="kbi-dlg__meta" data-test="kbi-device-meta">
        <dt>{{ t('kbi.meta.product') }}</dt>
        <dd data-test="kbi-meta-product">{{ device.product || t('kbi.unknownValue') }}</dd>
        <dt>{{ t('kbi.meta.maker') }}</dt>
        <dd data-test="kbi-meta-maker">{{ device.maker || t('kbi.unknownValue') }}</dd>
        <dt>{{ t('kbi.meta.vidPid') }}</dt>
        <dd class="num" data-test="kbi-meta-vidpid">{{ vidPidText }}</dd>
        <dt>{{ t('kbi.meta.version') }}</dt>
        <dd class="num" data-test="kbi-meta-version">{{ versionText }}</dd>
        <dt>{{ t('kbi.meta.interfaces') }}</dt>
        <dd class="num" data-test="kbi-meta-interfaces">{{ interfaces.length }}</dd>
        <!-- Saved: the two texts are part of the file now, so they are shown, not edited. -->
        <template v-if="savedReport && sentUser.model">
          <dt>{{ t('kbi.meta.model') }}</dt>
          <dd data-test="kbi-meta-model">{{ sentUser.model }}</dd>
        </template>
        <template v-if="savedReport && sentUser.software">
          <dt>{{ t('kbi.meta.software') }}</dt>
          <dd data-test="kbi-meta-software">{{ sentUser.software }}</dd>
        </template>
      </dl>

      <div v-if="!locked" class="kbi-dlg__fields">
        <div class="kbi-dlg__field">
          <label :for="modelId" class="kbi-dlg__label">{{ t('kbi.field.model') }}</label>
          <input
            :id="modelId"
            v-model="model"
            type="text"
            maxlength="80"
            :placeholder="t('kbi.field.modelPlaceholder')"
            class="kbi-dlg__input"
            data-test="kbi-input-model"
          />
        </div>
        <div class="kbi-dlg__field">
          <label :for="softwareId" class="kbi-dlg__label">{{ t('kbi.field.software') }}</label>
          <input
            :id="softwareId"
            v-model="software"
            type="text"
            maxlength="200"
            :placeholder="t('kbi.field.softwarePlaceholder')"
            class="kbi-dlg__input"
            data-test="kbi-input-software"
          />
        </div>
        <p class="kbi-dlg__privacy">{{ t('kbi.field.privacyNote') }}</p>
      </div>

      <div v-if="channelsPending" ref="channelsEl" class="kbi-dlg__channels" data-test="kbi-channels-section">
        <p v-if="channelStep !== 'ask-f2'" class="kbi-dlg__why" data-test="kbi-channels-why">{{ t('kbi.channels.why') }}</p>

        <div v-else class="kbi-dlg__f2" role="group" :aria-labelledby="f2QuestionId" tabindex="-1" data-test="kbi-f2-box">
          <p :id="f2QuestionId" class="kbi-dlg__f2-q">{{ t('kbi.channels.f2Question') }}</p>
          <div class="kbi-dlg__f2-actions">
            <Button
              variant="secondary"
              size="sm"
              data-test="kbi-f2-confirmed"
              @click="confirmEmptyChannels"
            >
              {{ t('kbi.channels.f2Confirmed') }}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-test="kbi-f2-retry"
              @click="handleReadChannels"
            >
              {{ t('kbi.channels.f2Retry') }}
            </Button>
          </div>
        </div>

        <p v-if="channelError" class="kbi-dlg__err" role="alert" tabindex="-1" data-test="kbi-channel-error">
          {{ channelError }}
        </p>
      </div>

      <p v-if="saveError" class="kbi-dlg__err" role="alert" data-test="kbi-save-error">
        {{ t('kbi.err.saveFailed') }}
      </p>

      <div class="kbi-dlg__live" role="status" aria-live="polite">
        <div v-if="showPreSendVerdict" ref="resultEl" class="kbi-dlg__box" tabindex="-1" data-test="kbi-presend-status">
          <p v-if="collections.length > 0" class="kbi-dlg__count" data-test="kbi-channel-count">
            {{ t('kbi.channels.found', { n: collections.length }) }}
          </p>
          <p class="kbi-dlg__verdict" data-test="kbi-verdict">{{ t(VERDICT_KEY[preSendVerdict]) }}</p>
        </div>

        <div v-else-if="sendResult?.status === 'sent'" class="kbi-dlg__box kbi-dlg__box--ok" data-test="kbi-send-result">
          <p class="kbi-dlg__ok">{{ t(saveError ? 'kbi.send.sentUnsaved' : 'kbi.send.sent') }}</p>
          <p class="kbi-dlg__verdict" data-test="kbi-verdict">{{ t(VERDICT_KEY[sendResult.verdict]) }}</p>
          <p v-if="sendResult.known" class="kbi-dlg__known" data-test="kbi-known">{{ t('kbi.send.known') }}</p>
        </div>
      </div>

      <div v-if="sendResult?.status === 'failed'" class="kbi-dlg__fail" role="alert" data-test="kbi-send-error">
        <p class="kbi-dlg__fail-title">{{ t(saveError ? 'kbi.send.failedUnsaved' : 'kbi.send.failedSaved') }}</p>
        <p v-if="failReasonKey" class="kbi-dlg__fail-reason" data-test="kbi-send-reason">{{ t(failReasonKey) }}</p>
        <a
          v-if="!saveError && !isDesktop"
          :href="GITHUB_KEYBOARD_INFO_ISSUE_URL"
          target="_blank"
          rel="noopener noreferrer"
          referrerpolicy="no-referrer"
          tabindex="0"
          class="kbi-dlg__issue-link"
          data-test="kbi-issue-link"
        >
          {{ t('kbi.send.githubLink') }}
        </a>
        <div v-else-if="!saveError" class="kbi-dlg__issue-box">
          <label :for="issueUrlId" class="kbi-dlg__issue-label">{{ t('kbi.send.githubAddress') }}</label>
          <input
            :id="issueUrlId"
            type="text"
            readonly
            :value="GITHUB_KEYBOARD_INFO_ISSUE_URL"
            class="kbi-dlg__input kbi-dlg__issue-input"
            data-test="kbi-issue-address"
            @focus="selectAll"
          />
        </div>
      </div>
    </div>

    <template #footer>
      <Button variant="ghost" data-test="kbi-close" @click="open = false">
        {{ t('ui.close') }}
      </Button>
      <template v-if="channelsPending">
        <Button variant="secondary" data-test="kbi-skip-send" @click="handleSendAndSave">
          {{ t('kbi.channels.skip') }}
        </Button>
        <Button
          v-if="channelStep !== 'ask-f2'"
          variant="primary"
          :loading="channelStep === 'reading'"
          data-test="kbi-read-channels"
          @click="handleReadChannels"
        >
          {{ channelStep === 'reading' ? t('kbi.channels.reading') : t('kbi.channels.button') }}
        </Button>
      </template>
      <Button
        v-else-if="sendResult?.status === 'failed'"
        variant="primary"
        :loading="sending"
        data-test="kbi-retry-send"
        @click="handleRetrySend"
      >
        {{ sending ? t('kbi.send.sending') : t('kbi.send.retry') }}
      </Button>
      <Button
        v-else-if="sendResult?.status !== 'sent'"
        variant="primary"
        :loading="sending"
        data-test="kbi-send"
        @click="handleSendAndSave"
      >
        {{ sending ? t('kbi.send.sending') : t('kbi.send.button') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.kbi-dlg {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  min-width: 0;
}
.kbi-dlg__safe {
  font-size: var(--fs-label);
  color: var(--fg-3);
}
.kbi-dlg__meta {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 3px 14px;
  margin: 0;
  padding: var(--s-3);
  border-radius: var(--r-card);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
  font-size: var(--fs-label);
}
.kbi-dlg__meta dt {
  color: var(--fg-3);
  white-space: nowrap;
}
.kbi-dlg__meta dd {
  margin: 0;
  color: var(--fg-1);
  min-width: 0;
  overflow-wrap: anywhere;
}
.kbi-dlg__fields {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  min-width: 0;
}
.kbi-dlg__field {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
  min-width: 0;
}
.kbi-dlg__label {
  font-size: var(--fs-label);
  font-weight: 500;
  color: var(--fg-1);
}
.kbi-dlg__input {
  width: 100%;
  min-width: 0;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: var(--r-control);
  background: var(--bg-1);
  color: var(--fg-1);
  font-size: var(--fs-body);
}
.kbi-dlg__input::placeholder {
  color: var(--fg-4);
}
.kbi-dlg__privacy {
  font-size: var(--fs-caption);
  color: var(--fg-3);
}
.kbi-dlg__channels {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--s-2);
}
.kbi-dlg__why {
  font-size: var(--fs-label);
  color: var(--fg-2);
}
.kbi-dlg__f2 {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: var(--s-3);
  border-radius: var(--r-card);
  background: var(--bg-1);
  border: 1px solid var(--line-2);
}
.kbi-dlg__f2-q {
  font-size: var(--fs-label);
  color: var(--fg-1);
}
.kbi-dlg__f2-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.kbi-dlg__live:empty {
  display: none;
}
.kbi-dlg__box {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
  padding: var(--s-3);
  border-radius: var(--r-card);
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  font-size: var(--fs-label);
}
.kbi-dlg__box--ok {
  border-color: color-mix(in srgb, var(--ok) 40%, var(--line-2));
}
.kbi-dlg__count {
  font-weight: 500;
  color: var(--fg-1);
}
.kbi-dlg__ok {
  font-weight: 600;
  color: var(--ok);
}
.kbi-dlg__verdict {
  color: var(--fg-1);
}
.kbi-dlg__known {
  color: var(--fg-2);
}
.kbi-dlg__err {
  font-size: var(--fs-label);
  color: var(--danger);
}
.kbi-dlg__fail {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: var(--s-3);
  border-radius: var(--r-card);
  background: var(--danger-soft, color-mix(in srgb, var(--danger) 10%, var(--bg-1)));
  border: 1px solid var(--danger-line, color-mix(in srgb, var(--danger) 35%, transparent));
  font-size: var(--fs-label);
}
.kbi-dlg__fail-title {
  font-weight: 600;
  color: var(--danger);
}
.kbi-dlg__fail-reason {
  color: var(--fg-1);
}
.kbi-dlg__issue-link {
  align-self: flex-start;
  color: var(--acc);
  text-decoration: underline;
  text-underline-offset: 2px;
  border-radius: 4px;
}
.kbi-dlg__issue-link:hover {
  color: var(--acc-hover);
}
.kbi-dlg__issue-box {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
  min-width: 0;
}
.kbi-dlg__issue-label {
  color: var(--fg-2);
  font-size: var(--fs-caption);
}
.kbi-dlg__issue-input {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--fs-caption);
  height: 30px;
}
</style>
