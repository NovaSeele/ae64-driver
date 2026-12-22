// Verdict computation per DESIGN §6 and CONTRACT §2.

export const PLATFORM_VENDOR_IDS = new Set([0x1ca6, 0x38a6, 0x36b5]);

const RECEIVER_USAGE_PAGE = 0xff80;
const PLATFORM_USAGE_PAGE = 0xffb0;
const PLATFORM_USAGE = 0x01;
const VIA_USAGE_PAGE = 0xff60;
const VIA_USAGE = 0x61;
const VENDOR_USAGE_PAGE_MIN = 0xff00;

export function computeVerdict(vendorId, hid, collections) {
  const isPlatformVid = PLATFORM_VENDOR_IDS.has(vendorId);
  if (isPlatformVid && collections.some((c) => c.usagePage === RECEIVER_USAGE_PAGE)) {
    return 'receiver';
  }
  if (collections.some((c) => c.usagePage === PLATFORM_USAGE_PAGE && c.usage === PLATFORM_USAGE)) {
    return isPlatformVid ? 'platform' : 'platform-new';
  }
  if (collections.some((c) => c.usagePage === VIA_USAGE_PAGE && c.usage === VIA_USAGE)) {
    return 'via';
  }
  if (collections.some((c) => c.usagePage >= VENDOR_USAGE_PAGE_MIN)) {
    return 'vendor';
  }
  if (hid === 'full' || hid === 'read' || hid === 'empty') {
    return 'none';
  }
  return 'unknown';
}
