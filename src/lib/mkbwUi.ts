// Shared UI helpers for MKB-W (DESIGN MKB §14.1, §14.3.3, §14.16, PLAN-3b-ui §2.1).
import { downloadKeyboardExport } from '../data/keyboardExport';
import { WRITE_DENYLIST } from '../protocol/constants';
import { denylistMatch } from '../protocol/genericWrite';
import type { ProtocolVersion, SupportLevel } from '../protocol/types';

export { SETTINGS_MKBW_ROUTE } from './mkbwRoute';

export const GITHUB_WRITE_ERROR_ISSUE_URL =
  'https://github.com/NovaSeele/ae64-driver/issues/new?template=write-error.yml';

export interface MkbwUiDevice {
  readonly connected: boolean;
  readonly support: SupportLevel | undefined;
  readonly info: { readonly boardIdHex?: string | null } | null;
  readonly version: ProtocolVersion | null;
}

/**
 * True while the shipped `notReleased` denylist entry applies to `{ boardIdHex, protocol }`
 * in the current Vite `MODE`. Never calls `useMkbwStore()`, so AE64 connections never
 * instantiate the MKB-W store and `ae64-unlisted` is covered too.
 */
export function isMkbwNotReleased(
  boardIdHex: string | null,
  protocol: ProtocolVersion | null,
): boolean {
  return (
    denylistMatch(WRITE_DENYLIST, { boardIdHex, protocol }, import.meta.env.MODE)?.reason ===
    'notReleased'
  );
}

/** True when MKB-W UI (banner, card, page lines) should be shown for a connected generic board. */
export function isMkbwUiShown(device: MkbwUiDevice): boolean {
  return (
    device.connected &&
    device.support === 'generic' &&
    !isMkbwNotReleased(device.info?.boardIdHex ?? null, device.version ?? null)
  );
}

/** True when the unlisted-AE64 Diagnostics card should be shown in Settings. */
export function isMkbwUnlistedCardShown(device: MkbwUiDevice): boolean {
  return (
    device.connected &&
    device.support === 'ae64-unlisted' &&
    !isMkbwNotReleased(device.info?.boardIdHex ?? null, device.version ?? null)
  );
}

/** Saves a JSON string as a local file download via the shared keyboard-export helper. */
export function downloadJsonFile(fileName: string, json: string): void {
  downloadKeyboardExport(fileName, json);
}
