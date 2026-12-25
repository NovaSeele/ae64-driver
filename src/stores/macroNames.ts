// Browser-local macro slot names for the connected keyboard (0 HID).
import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref, watch } from 'vue';
import { MACRO_SLOTS } from '../protocol/constants';
import { MACRO_NAMES_KEY, cleanMacroName, macroBoardKey, readMacroNames, tryReadMacroNames, writeBoardMacroNames } from '../data/macroNames';
import { useDeviceStore } from './device';

function sameMacroNames(a: Record<number, string>, b: Record<number, string>): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[Number(k)] !== b[Number(k)]) return false;
  }
  return true;
}

export const useMacroNamesStore = defineStore('macroNames', () => {
  const device = useDeviceStore();
  const boardKey = computed(() => (device.connected ? macroBoardKey(device.info, device.demo) : null));
  const canRename = computed(() => boardKey.value !== null);
  const names = ref<Record<number, string>>({});
  let persisted = true;

  function currentNames(): Record<number, string> {
    if (!persisted) return names.value;
    return tryReadMacroNames(boardKey.value) ?? names.value;
  }

  function reload(): void {
    const next = currentNames();
    if (!sameMacroNames(names.value, next)) names.value = next;
  }

  watch([boardKey, () => device.connection], () => {
    persisted = true;
    const next = readMacroNames(boardKey.value);
    if (!sameMacroNames(names.value, next)) names.value = next;
  }, { immediate: true, flush: 'sync' });

  // Other open tabs follow a change (key is null when storage was cleared); never write from here.
  function onStorage(e: StorageEvent): void {
    if (e.key !== MACRO_NAMES_KEY && e.key !== null) return;
    reload();
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    onScopeDispose(() => window.removeEventListener('storage', onStorage));
  }

  function nameOf(index: number): string {
    return names.value[index] ?? '';
  }

  /** Set or clear (empty name) one slot's name. If localStorage throws or is full, the name stays for this session. */
  function rename(index: number, name: string): void {
    const bk = boardKey.value;
    if (!bk || !Number.isInteger(index) || index < 0 || index >= MACRO_SLOTS) return;
    const cleaned = cleanMacroName(name);
    const next = { ...currentNames() };
    if (cleaned) next[index] = cleaned;
    else delete next[index];
    if (!sameMacroNames(names.value, next)) names.value = next;
    persisted = writeBoardMacroNames(bk, next);
  }

  return { names, boardKey, canRename, nameOf, rename, reload };
});
