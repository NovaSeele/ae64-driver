// Name of each kind of keyboard value, as the write card and the stop sentence show it.
import type { MessageKey } from '../i18n/vi';
import type { WriteKind } from '../protocol/genericWrite';

export const WRITE_KIND_KEY: Record<WriteKind, MessageKey> = {
  lightBase: 'mkbw.kind.lightBase',
  palette: 'mkbw.kind.palette',
  ledPage: 'mkbw.kind.ledPage',
  keymap: 'mkbw.kind.keymap',
  perf: 'mkbw.kind.perf',
  advanced: 'mkbw.kind.advanced',
  profileSelect: 'mkbw.kind.profileSelect',
  profileName: 'mkbw.kind.profileName',
  rgbSleep: 'mkbw.kind.rgbSleep',
};
