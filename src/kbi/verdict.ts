import { CONFIG_USAGE, CONFIG_USAGE_PAGE, PLATFORM_VENDOR_IDS, RECEIVER_USAGE_PAGE } from '../protocol/constants';
import type { KbiHid, KbiVerdict } from './types';

const VIA_USAGE_PAGE = 0xff60;
const VIA_USAGE = 0x61;
const VENDOR_USAGE_PAGE_MIN = 0xff00;

export function kbiVerdict(
  vendorId: number,
  hid: KbiHid,
  collections: readonly { usagePage: number; usage: number }[],
): KbiVerdict {
  const isPlatformVid = PLATFORM_VENDOR_IDS.includes(vendorId);
  if (isPlatformVid && collections.some((c) => c.usagePage === RECEIVER_USAGE_PAGE)) return 'receiver';
  if (collections.some((c) => c.usagePage === CONFIG_USAGE_PAGE && c.usage === CONFIG_USAGE)) {
    return isPlatformVid ? 'platform' : 'platform-new';
  }
  if (collections.some((c) => c.usagePage === VIA_USAGE_PAGE && c.usage === VIA_USAGE)) return 'via';
  if (collections.some((c) => c.usagePage >= VENDOR_USAGE_PAGE_MIN)) return 'vendor';
  return hid === 'skipped' ? 'unknown' : 'none';
}
