// Browser-local macro slot names for the connected keyboard (0 HID).
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { MACRO_SLOTS } from '../protocol/constants';
import { cleanMacroName, macroBoardKey, readMacroNames, writeMacroName } from '../data/macroNames';
import { useDeviceStore } from './device';

export const useMacroNamesStore = defineStore('macroNames', () => {
  const device = useDeviceStore();
  const boardKey = computed(() => (device.connected ? macroBoardKey(device.info, device.demo) : null));
  const canRename = computed(() => boardKey.value !== null);
  const names = ref<Record<number, string>>({});

  function reload(): void {
    names.value = readMacroNames(boardKey.value);
  }

  watch([boardKey, () => device.connection], reload, { immediate: true, flush: 'sync' });

  function nameOf(index: number): string {
    return names.value[index] ?? '';
  }

  /** Set or clear (empty name) one slot's name. If localStorage throws or is full, the name stays for this session. */
  function rename(index: number, name: string): void {
    const bk = boardKey.value;
    if (!bk || !Number.isInteger(index) || index < 0 || index >= MACRO_SLOTS) return;
    const cleaned = cleanMacroName(name);
    const next = { ...names.value };
    if (cleaned) next[index] = cleaned;
    else delete next[index];
    names.value = next;
    writeMacroName(bk, index, cleaned);
  }

  return { names, boardKey, canRename, nameOf, rename, reload };
});
