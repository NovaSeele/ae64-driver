// Shared trigger to open SidebarFooter's Help dialog and move to the "What's new" section (QOL §9).
import { ref } from 'vue';

/** Incremented each time a caller asks to open the Help dialog at the "What's new" section. */
export const helpWhatsNewSeq = ref(0);

/** Opens the Help dialog and moves focus / scroll to the "What's new" section. */
export function openWhatsNew(): void {
  helpWhatsNewSeq.value++;
}
