export const PLATFORM_VENDOR_IDS: Set<number>;
export function computeVerdict(
  vendorId: number,
  hid: 'full' | 'read' | 'empty' | 'skipped',
  collections: ReadonlyArray<{ usagePage: number; usage: number }>,
): 'receiver' | 'platform' | 'platform-new' | 'via' | 'vendor' | 'none' | 'unknown';
