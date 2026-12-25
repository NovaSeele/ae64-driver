// Diagnostics store: firmware build-time formatting and keyboard info export (DESIGN MKB §13).
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { exportKeyboardInfo as runKeyboardExport } from '../data/keyboardExport';
import type { KeyboardExportResult } from '../data/keyboardExport';

/** Build time as reported by the board ("YYYYMMDDHH:MM:SS") → "YYYY-MM-DD HH:MM:SS"; anything else is shown as is. */
export function formatBuildTime(raw: string | undefined): string {
  if (!raw) return '—';
  const m = /^(\d{4})(\d{2})(\d{2})\s*(\d{2}:\d{2}:\d{2})$/.exec(raw.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}` : raw;
}

export const useDiagnosticsStore = defineStore('diagnostics', () => {
  const isExportingInfo = ref(false);

  async function exportKeyboardInfo(opts?: { now?: Date }): Promise<KeyboardExportResult> {
    isExportingInfo.value = true;
    try {
      return await runKeyboardExport(opts);
    } finally {
      isExportingInfo.value = false;
    }
  }

  return { isExportingInfo, exportKeyboardInfo };
});
