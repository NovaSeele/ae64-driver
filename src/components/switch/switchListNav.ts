// Navigation helpers for SWL step 3: same-tab redirect to the maker's site (injectable for tests)
// and desktop-only opener for https://everdriver.novaseele.com/#/switch-list (web build folds out the plugin).
import { PRODUCTION_ORIGIN } from '../../swl';
import { DESKTOP } from '../../update/desktop';

export const SWITCH_LIST_WEB_URL = `${PRODUCTION_ORIGIN}/#/switch-list`;

export const switchListNav = {
  assign(url: string): void {
    window.location.assign(url);
  },
};

/** Opens https://everdriver.novaseele.com/#/switch-list in the user's browser (desktop only). */
export async function openSwitchListInBrowser(): Promise<boolean> {
  // Written out here (not only DESKTOP) so the web build folds it to false and drops the plugin's code.
  if (!((typeof __DESKTOP__ !== 'undefined' && __DESKTOP__) || import.meta.env.MODE === 'test')) return false;
  if (!DESKTOP) return false;
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(SWITCH_LIST_WEB_URL);
    return true;
  } catch {
    return false;
  }
}
