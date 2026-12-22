// Shared text cleaning and folding helpers for switch names and maker names (DESIGN CSW §6.2, §6.4, §6.7 rule 3).
// Control chars (C0, DEL, C1) and bidi direction controls / isolates.
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** NFC, control and direction-override characters removed, trimmed (shared with switch packs, §6.7 rule 3). */
export function cleanText(s: string): string {
  return s.normalize('NFC').replace(UNSAFE_TEXT_RE, '').trim();
}

/** Accent- and case-insensitive key for comparing switch names and maker names (§6.2, §6.4). */
export function foldText(s: string): string {
  return cleanText(s).normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();
}
