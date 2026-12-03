// The Settings route of the MKB-W write card (DESIGN §14.11 v6.30, v6.48). Imports nothing from the stores, so a store
// can use it without an import cycle (stores -> lib/mkbwUi -> data/keyboardExport -> stores).
import { t as tr } from '../i18n/vi';
import type { ToastAction } from '../components/ui/toast';

export const SETTINGS_MKBW_ROUTE = { path: '/settings', query: { card: 'write' } } as const;

/** The stop toast's "Cách khôi phục" action: opens Settings at the write card. The router is imported lazily (it imports the pages). */
export function recoveryToastAction(): ToastAction {
  return {
    label: tr('mkbw.stop.howToRecover'),
    run: () => {
      void import('../router').then(({ router }) => router.push(SETTINGS_MKBW_ROUTE)).catch(() => undefined);
    },
  };
}
