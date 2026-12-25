/**
 * True for the periodic idle reads (`02 03 01` active profile and `02 04 01` system mode) sent by
 * `watchKeyboardProfile` every `PROFILE_POLL_MS` while the keyboard is idle. Real-timer tests that
 * count all HID frames ignore only these exact frames.
 */
export function isProfilePoll(frame: Uint8Array | readonly number[]): boolean {
  return frame[0] === 0x02 && ((frame[1] === 0x03 && frame[2] === 0x01) || (frame[1] === 0x04 && frame[2] === 0x01));
}
