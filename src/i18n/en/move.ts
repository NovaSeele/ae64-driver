// Data move strings (English). Same keys as ../move.ts.
import type { moveVi } from '../move';

export const moveEn: Record<keyof typeof moveVi, string> = {
  'move.waiting': 'Moving your data from the old address…',
  'move.busy': 'The keyboard is open in a tab of the old address. Close that tab, then press “Try again”.',
  'move.failed': 'Could not get the data from the old address.',
  'move.retry': 'Try again',
  'move.skip': 'Continue without the old data',
  'move.skipNote': 'Settings, automatic backups and the stopped-writes state of the old address will not be moved.',
  'move.doneToast': 'Your settings and backups were moved from the old address. Press “Connect keyboard” and pick your keyboard once more.',
  'move.wallFailed': 'The wallpaper could not be moved; please choose it again.',
};
