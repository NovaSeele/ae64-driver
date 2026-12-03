/** The firmware UI is hidden while firmware is beta (user, 2026-12-03). Shown only under vitest, so the existing firmware tests keep testing it. To bring it back: set this to false. */
export const FIRMWARE_UI_HIDDEN: boolean = import.meta.env.MODE !== 'test';
