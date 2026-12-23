// Shared UI helpers for MKB-W (DESIGN MKB §14.1, §14.3.3, §14.16, PLAN-3b-ui §2.1).
import { downloadKeyboardExport } from '../data/keyboardExport';
import type { ProtocolVersion, SupportLevel } from '../protocol/types';
import { backupFileName } from '../stores/mkbw';
import type { MkbwBackup } from '../stores/mkbw';

export { SETTINGS_MKBW_ROUTE } from './mkbwRoute';

export const GITHUB_WRITE_ERROR_ISSUE_URL =
  'https://github.com/NovaSeele/ae64-driver/issues/new?template=write-error.yml';

export interface MkbwUiDevice {
  readonly connected: boolean;
  readonly support: SupportLevel | undefined;
  readonly info: { readonly boardIdHex?: string | null } | null;
  readonly version: ProtocolVersion | null;
}

/** True when MKB-W UI (banner, card, page lines) should be shown for a connected generic board. */
export function isMkbwUiShown(device: MkbwUiDevice): boolean {
  return device.connected && device.support === 'generic';
}

/** True when the unlisted-AE64 Diagnostics card should be shown in Settings. */
export function isMkbwUnlistedCardShown(device: MkbwUiDevice): boolean {
  return device.connected && device.support === 'ae64-unlisted';
}

/** Saves a JSON string as a local file download via the shared keyboard-export helper. */
export function downloadJsonFile(fileName: string, json: string): void {
  downloadKeyboardExport(fileName, json);
}

/** Downloads a stored profile backup JSON file (shared by GenericWriteCard and SwitchPicker). */
export function downloadBaselineBackup(profile: number, backup: MkbwBackup): void {
  downloadJsonFile(
    backupFileName(backup.identity.boardIdHex, profile),
    `${JSON.stringify(backup, null, 2)}\n`,
  );
}
