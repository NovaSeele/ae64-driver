import './swl/fragment';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/themes.css';
import './styles/base.css';
import App from './App.vue';
import MoveScreen from './components/shell/MoveScreen.vue';
import { installFirmwareGuard, router } from './router';
import { useFirmwareStore } from './stores/firmware';
import { applyHtmlLang, locale } from './i18n/locale';
import { prepareStartLocale } from './i18n/boot';
import { t } from './i18n/vi';
import './theme';
import { DESKTOP, installChunkGuard, registerServiceWorker, useUpdateStore } from './update';
import { announceWindow } from './update/desktopUpdater';
import { CLOSE_BLOCKED_EVENT, installDesktopCloseGuard } from './data/desktopClose';
import { useCalibrationStore } from './stores/calibration';
import { useSwitchListStore } from './stores/switchList';
import { useToast } from './components/ui/toast';
import { runDataMove, shouldRunMove, type MoveScreenState } from './move/dataMove';

applyHtmlLang(locale.value);

registerServiceWorker();
if (DESKTOP) announceWindow();

const pinia = createPinia();
const app = createApp(App).use(pinia);
// WX7 4a: a lazy chunk that fails to load shows "a newer version is installed" with a reload button; never a reload.
installChunkGuard(router, () => useUpdateStore(pinia).noteChunkFailed());
installFirmwareGuard(router, () => {
  const fw = useFirmwareStore(pinia);
  return { enabled: fw.enabled, active: fw.active, rescue: fw.rescue };
});
// The desktop window also holds its close while the keyboard may be calibrating (W-12, reader A).
installDesktopCloseGuard(() => useFirmwareStore(pinia).active || useCalibrationStore(pinia).holdsWindow);
if (typeof window !== 'undefined') {
  window.addEventListener(CLOSE_BLOCKED_EVENT, () => useCalibrationStore(pinia).onCloseBlocked());
  // W-12: a last `02 06 01` while calibrating when the page goes away (the flag covers a stop that never gets out).
  window.addEventListener('pagehide', () => useCalibrationStore(pinia).onPageHide());
}

function mountApp(): void {
  useSwitchListStore(pinia).start();
  app.use(router).mount('#app');
  if (import.meta.env.PROD) {
    useUpdateStore(pinia).startQuietChecks();
  }
}

function start(): void {
  if (shouldRunMove()) {
    const moveState = ref<MoveScreenState>('silent');
    const ctrl = runDataMove({ onState: (s) => { moveState.value = s; } });
    const gate = createApp({
      render: () => h(MoveScreen, { state: moveState.value, onRetry: ctrl.retry, onSkip: ctrl.skip }),
    });
    gate.mount('#app');
    void ctrl.done.then((outcome) => {
      if (outcome !== 'reloaded') {
        gate.unmount();
        mountApp();
        if (outcome === 'start-wall') {
          useToast().show(t('move.wallFailed'), 'warn', 8000);
        }
      }
    });
  } else {
    mountApp();
  }
}

const localeReady = prepareStartLocale();
if (localeReady) void localeReady.then(start);
else start();
