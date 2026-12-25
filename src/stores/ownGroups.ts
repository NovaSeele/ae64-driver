// User-saved key selection groups for the connected keyboard (QOL §6).
// Lives in localStorage only (ae64.keyGroups); saving, selecting or deleting never sends anything to the keyboard.
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { isAe64 } from '../protocol';
import {
  OWN_GROUPS_MAX,
  OWN_GROUP_NAME_MAX,
  groupNameKey,
  keyCoord,
  layoutKeyOf,
  normalizeGroupName,
  readOwnGroups,
  resolveGroupKeys,
  writeOwnGroups,
  type OwnGroupsData,
  type OwnKeyGroup,
} from '../data/ownGroups';
import { useDeviceStore } from './device';

export interface ResolvedOwnGroup extends OwnKeyGroup {
  /** PhysicalKey ids on the connected keyboard (keys this board lacks are omitted here, kept in storage). */
  ids: number[];
}

export const useOwnGroupsStore = defineStore('ownGroups', () => {
  const device = useDeviceStore();
  const data = ref<OwnGroupsData>(readOwnGroups());

  const layoutKey = computed(() => layoutKeyOf({
    support: device.support,
    boardIdHex: device.info?.boardIdHex,
    isAe64: device.transport ? isAe64(device.transport.identity) : false,
  }));

  const groups = computed<readonly OwnKeyGroup[]>(() => {
    const lk = layoutKey.value;
    return lk ? (data.value.boards[lk] ?? []) : [];
  });

  const resolved = computed<readonly ResolvedOwnGroup[]>(() =>
    groups.value.map((g) => ({ ...g, ids: resolveGroupKeys(g.keys, device.keys) })),
  );

  const full = computed(() => groups.value.length >= OWN_GROUPS_MAX);

  function findByName(rawName: string): OwnKeyGroup | null {
    const nk = groupNameKey(rawName);
    if (!nk) return null;
    return groups.value.find((g) => groupNameKey(g.name) === nk) ?? null;
  }

  /**
   * Saves the given key ids under `rawName` for the connected keyboard.
   * Same name (case-insensitive) replaces that entry (even when at the 8-group limit). Returns null on invalid input or full list.
   */
  function save(rawName: string, keyIds: readonly number[]): OwnKeyGroup | null {
    const lk = layoutKey.value;
    if (!lk) return null;
    const name = normalizeGroupName(rawName);
    if (!name || name.length > OWN_GROUP_NAME_MAX) return null;
    const idSet = new Set(keyIds);
    const coords = device.keys.filter((k) => idSet.has(k.id)).map((k) => keyCoord(k));
    if (!coords.length) return null;

    const list = [...(data.value.boards[lk] ?? [])];
    const nk = groupNameKey(name);
    const existing = list.findIndex((g) => groupNameKey(g.name) === nk);
    const entry: OwnKeyGroup = { name, keys: coords };
    if (existing >= 0) {
      list[existing] = entry;
    } else {
      if (list.length >= OWN_GROUPS_MAX) return null;
      list.push(entry);
    }

    const boards = { ...data.value.boards, [lk]: list };
    data.value = { v: 1, boards };
    writeOwnGroups(data.value);
    return entry;
  }

  /** Removes a saved group by name (case-insensitive) for the connected keyboard. */
  function remove(name: string): boolean {
    const lk = layoutKey.value;
    if (!lk) return false;
    const list = data.value.boards[lk];
    if (!list?.length) return false;
    const nk = groupNameKey(name);
    const next = list.filter((g) => groupNameKey(g.name) !== nk);
    if (next.length === list.length) return false;

    const boards = { ...data.value.boards };
    if (next.length) boards[lk] = next;
    else delete boards[lk];
    data.value = { v: 1, boards };
    writeOwnGroups(data.value);
    return true;
  }

  function reload(): void {
    data.value = readOwnGroups();
  }

  return { layoutKey, groups, resolved, full, findByName, save, remove, reload };
});
