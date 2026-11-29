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
  'mkbw.e7.unreadable': 'The stored write state of this keyboard cannot be read, so the app does not write.',
  'mkbw.e7.newerVersion': 'This keyboard\'s write state was saved by a newer version of the app, so this version does not write. Use the latest version (on the web: reload the page).',

  // §14.3.1 & §14.7 per-feature checks + WR10 / WR1b / S2PB-1
  'mkbw.feat.notRead': 'This feature\'s data has not been read on this connection yet.',
  'mkbw.facts.readFailed': 'The keyboard\'s data could not be read, so writes are not available: {error}.',
  'mkbw.facts.readAgain': 'Read again',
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
  'mkbw.adv.keyReadOnly': 'This key is read-only here: its advanced-key data (06 01) could not be read, or the key it pairs with is not in the layout.',
  'mkbw.light.areaReadOnly': 'This light area is read-only here: its lighting base or palette (05 01) could not be read.',
  'mkbw.led.areaReadOnly': 'Per-key colours of this area are read-only here: it is a light strip with unknown positions, or not all its colour pages (05 03) could be read.',
  'mkbw.feat.rgbSleepMissing': 'The keyboard did not answer RGB sleep (02 0D 01).',
  'mkbw.feat.profileNameMissing': 'Could not read profile names (02 03 03) with address echo.',

  // §14.4.2, §14.4.3, §14.5 storage, opt-in, noserial & backup
  'mkbw.storage.stopSaveFailed': 'The keyboard\'s write state could not be saved in the browser; keep this page open until you have recovered.',
  'mkbw.storage.journalStartFailed': 'The browser did not let the page store its data, so the app did not write {what} and stopped writes for this connection.',
  'mkbw.storage.optInSaveFailed': 'Could not save the write opt-in to browser storage; writes stay off.',
  'mkbw.storage.backupSaveFailed': 'Could not save the backup to browser storage; write refused.',
  'mkbw.storage.discardAction': 'Discard the stored state',
  'mkbw.storage.discardConfirm': 'Discard this keyboard\'s stored write state? The app cannot read it, so it does not know whether writes were stopped last time or whether some values are unchecked. After you discard it, unplug the keyboard and plug it back in, then turn on writes again from step 1 with a new backup.',
  'mkbw.storage.discardReplugPrompt': 'Unplug the keyboard and plug it back in to discard the stored state.',
  'mkbw.noserial.unchecked': 'The last connection of a keyboard of this model ended with {k} values not yet checked. If it was this keyboard, restore from the backup file you saved before writing.',
  'mkbw.backup.what': 'keyboard backup',
  'mkbw.backup.profileChanged': 'The keyboard switched profiles while reading the backup.',
  'mkbw.optIn.needsBackup': 'Read and save a backup before turning writes on.',

  // §14.13 generic refusal reasons (S2PB-3)
  'mkbw.refusal.sessionStopped': 'Writes are stopped for this connection.',
  'mkbw.refusal.writesOff': 'Writes are off for this keyboard.',
  'mkbw.refusal.journalBlocking': '{k} values may differ from the backup.',
  'mkbw.refusal.blocked': 'The app blocked this write to keep the keyboard safe.',

  // §14.10, §14.11 stops, timeouts, F4 & replug check
  'mkbw.stop.boardToast': '{name} returned a different value than the one written ({what}). Writes stopped.',
  'mkbw.stop.timeoutAgainToast': 'The keyboard again did not answer while writing {what}. Writes stopped.',
  'mkbw.stop.timeoutSessionToast': '{name} did not answer while writing {what}. Writes are stopped for this connection; connect again so the app can check.',
  'mkbw.stop.f4Toast': 'The keyboard switched to profile {n} while saving. Writes are stopped for this connection; this save\'s changes may not be stored. Unplug and replug the keyboard, then connect again to continue.',
  'mkbw.stop.refusalSessionToast': 'The app blocked part of writing {what} to keep the keyboard safe. Writes are stopped for this connection. Unplug the keyboard and plug it back in: values that were not saved are dropped, and the app reads them again to check.',
  'mkbw.contract.refused': 'The app made a mistake preparing this write, so nothing was sent to the keyboard.',
  'mkbw.stop.howToRecover': 'How to recover',
  'mkbw.stop.updatedSince': 'The app was updated since writes stopped.',
  'mkbw.stop.retryReplugPrompt': 'Unplug the keyboard and plug it back in to drop any unsaved values, then writes can be turned on again.',
  'mkbw.replug.what': 'replug value check',
  'mkbw.replug.allMatched': 'Read {n} values again: all are back to their saved values.',
  'mkbw.replug.stillDiff': '{k} values still differ from the saved values.',
};
