// MKB-W (generic keyboard writes) strings (English). Same keys as ../mkbw.ts.
import type { mkbwVi } from '../mkbw';

export const mkbwEn: Record<keyof typeof mkbwVi, string> = {
  // §14.3.1–§14.3.3 global eligibility checks E1–E7
  'mkbw.e1.unlisted': 'The keyboard reports itself as an AE64, but its board {board} is not on the verified list, so the app only reads. Export the keyboard info (Diagnostics page) and send it to us.',
  'mkbw.e1.notGeneric': 'The current connection is not in generic AE64-platform mode.',
  'mkbw.e2.unsupported': '{name} uses protocol {version}; the app writes only with protocols 1.2 and 1.3.',
  'mkbw.e3.denied': 'Writes were turned off for this keyboard in version {since}: {reason}.',
  'mkbw.e3.killedBackup': 'Your backup is still there: download the file to keep it. When a later version allows writes again, you can restore from that file. To set the values back now, change them in the maker\'s software.',
  'mkbw.e4.missingLayout': 'Could not read all layout rows (03 05 rows 0–5) or the keyboard reported no keys.',
  'mkbw.e5.noStorage': 'The browser is blocking site storage (private mode or blocked). Writes need to store the backup and the stop state, so they cannot be turned on.',
  'mkbw.e6.noLocks': 'The browser does not support Web Locks or this page does not hold the keyboard\'s lock.',
  'mkbw.e7.stopped': 'Writes are stopped for this keyboard: {reason}',
  'mkbw.e7.sessionStopped': 'Writes are stopped for this connection: {reason}',

  // §14.3.1 & §14.7 per-feature checks + WR10 / WR1b
  'mkbw.feat.profiles': 'The keyboard reports {n} profiles; the app writes only when the keyboard has 1–4 profiles and reports the active one.',
  'mkbw.feat.noEcho': 'The keyboard answers {cmd} without its address, so a read-back cannot be checked.',
  'mkbw.feat.noStep': 'The keyboard did not report a travel step (02 0C 00) within 1–100 µm.',
  'mkbw.feat.perfRange': 'A key reported a maximum travel outside 1–5 mm or a distance beyond the key\'s travel.',
  'mkbw.feat.perfMissing': 'Could not read travel data (04 01) for every key.',
  'mkbw.feat.advMissing': 'Could not read advanced-key data (06 01) for every key.',
  'mkbw.feat.keymapMissing': 'Could not read all keymap layers 0–3 (03 01).',
  'mkbw.feat.lightingTruncated': 'The lighting areas list (02 08 00) is truncated or has no supported area.',
  'mkbw.feat.lightingMissing': 'Could not read lighting base or palette (05 01) from the keyboard.',
  'mkbw.feat.ledMatrixMissing': 'No writable LED matrix area was found or not all colour pages (05 03) answered.',
  'mkbw.feat.rgbSleepMissing': 'The keyboard did not answer RGB sleep (02 0D 01).',
  'mkbw.feat.profileNameMissing': 'Could not read profile names (02 03 03) with address echo.',

  // §14.4.2, §14.4.3, §14.5 storage, opt-in, noserial & backup
  'mkbw.storage.stopSaveFailed': 'The stop could not be saved; keep this page open until you have recovered.',
  'mkbw.storage.optInSaveFailed': 'Could not save the write opt-in to browser storage; writes stay off.',
  'mkbw.storage.backupSaveFailed': 'Could not save the backup to browser storage; write refused.',
  'mkbw.noserial.unchecked': 'The last connection of a keyboard of this model ended with {k} values not yet checked. If it was this keyboard, restore from the backup file you saved before writing.',
  'mkbw.backup.what': 'keyboard backup',
  'mkbw.backup.profileChanged': 'The keyboard switched profiles while reading the backup.',
  'mkbw.optIn.needsBackup': 'Read and save a backup before turning writes on.',

  // §14.10, §14.11 stops, timeouts, F4 & replug check
  'mkbw.stop.boardToast': '{name} returned a different value than the one written ({what}). Writes stopped.',
  'mkbw.stop.timeoutAgainToast': 'The keyboard again did not answer while writing {what}. Writes stopped.',
  'mkbw.stop.timeoutSessionToast': '{name} did not answer while writing {what}. Writes are stopped for this connection; connect again so the app can check.',
  'mkbw.stop.f4Toast': 'The keyboard switched to profile {n} while saving. Writes are stopped for this connection; this save\'s changes may not be stored. Unplug and replug the keyboard, then connect again to continue.',
  'mkbw.stop.howToRecover': 'How to recover',
  'mkbw.stop.updatedSince': 'The app was updated since writes stopped.',
  'mkbw.replug.what': 'replug value check',
  'mkbw.replug.allMatched': 'Read {n} values again: all are back to their saved values.',
  'mkbw.replug.stillDiff': '{k} values still differ from the saved values.',
};
