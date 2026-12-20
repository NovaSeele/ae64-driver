import { applyHtmlLang, locale } from './locale';
import { loadZh, zhTexts } from './load';

export const START_LOCALE_TIMEOUT_MS = 10_000;

/**
 * Waits for the start locale's text chunk before the first mount (including the data-move gate).
 * Returns null when nothing needs to be waited for, so vi and en mount synchronously.
 * On load failure or timeout, falls back to English for this session without saving to storage.
 */
export function prepareStartLocale(timeoutMs = START_LOCALE_TIMEOUT_MS): Promise<void> | null {
  if (locale.value !== 'zh' || zhTexts.value !== null) return null;

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      resolve(false);
    }, timeoutMs);
  });

  return Promise.race([loadZh(), timeout]).then((ok) => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!ok && locale.value === 'zh') {
      locale.value = 'en';
      applyHtmlLang('en');
    }
  });
}
