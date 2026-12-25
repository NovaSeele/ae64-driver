// User-saved key selection groups for the connected keyboard (QOL §6).
// Lives in localStorage only (ae64.keyGroups); saving, selecting or deleting never sends anything to the keyboard.
import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref } from 'vue';
import { isAe64 } from '../protocol';
import {
  OWN_GROUPS_KEY,
  OWN_GROUPS_MAX,
  OWN_GROUP_NAME_MAX,
  groupNameKey,
  keyCoord,
  layoutKeyOf,
  normalizeGroupName,
  readOwnGroups,
  resolveGroupKeys,
  tryReadOwnGroups,
  writeOwnGroups,
  type OwnGroupsData,
  type OwnKeyGroup,
} from '../data/ownGroups';
import { useDeviceStore } from './device';

export interface ResolvedOwnGroup extends OwnKeyGroup {
  /** PhysicalKey ids on the connected keyboard (keys this board lacks are omitted here, kept in storage). */
  ids: number[];
}

function sameOwnGroupsData(a: OwnGroupsData, b: OwnGroupsData): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a.boards);
  const keysB = Object.keys(b.boards);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const la = a.boards[k];
    const lb = b.boards[k];
    if (!lb || la.length !== lb.length) return false;
    for (let i = 0; i < la.length; i++) {
      if (la[i].name !== lb[i].name || la[i].keys.length !== lb[i].keys.length) return false;
      for (let j = 0; j < la[i].keys.length; j++) {
        if (la[i].keys[j] !== lb[i].keys[j]) return false;
      }
    }
  }
  return true;
}

export const useOwnGroupsStore = defineStore('ownGroups', () => {
  const device = useDeviceStore();
  const data = ref<OwnGroupsData>(readOwnGroups());
  let persisted = true;

  function currentData(): OwnGroupsData {
    if (!persisted) return data.value;
    return tryReadOwnGroups() ?? data.value;
  }

  // Other open tabs follow a change (key is null when storage was cleared); never write from here.
  function onStorage(e: StorageEvent): void {
    if (e.key !== OWN_GROUPS_KEY && e.key !== null) return;
    const next = currentData();
    if (!sameOwnGroupsData(data.value, next)) data.value = next;
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    onScopeDispose(() => window.removeEventListener('storage', onStorage));
  }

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
   * Re-reads storage before writing so another tab's changes are kept; enforces limits and duplicates against the re-read list.
   */
  function save(rawName: string, keyIds: readonly number[]): OwnKeyGroup | null {
    const lk = layoutKey.value;
    if (!lk) return null;
    const name = normalizeGroupName(rawName);
    if (!name || name.length > OWN_GROUP_NAME_MAX) return null;
    const idSet = new Set(keyIds);
    const coords = device.keys.filter((k) => idSet.has(k.id)).map((k) => keyCoord(k));
    if (!coords.length) return null;

    const current = currentData();
    const list = [...(current.boards[lk] ?? [])];
    const nk = groupNameKey(name);
    const existing = list.findIndex((g) => groupNameKey(g.name) === nk);
    const entry: OwnKeyGroup = { name, keys: coords };
    if (existing >= 0) {
      list[existing] = entry;
    } else {
      if (list.length >= OWN_GROUPS_MAX) {
        data.value = current;
        return null;
      }
      list.push(entry);
    }

    const boards = { ...current.boards, [lk]: list };
    const next: OwnGroupsData = { v: 1, boards };
    data.value = next;
    persisted = writeOwnGroups(next);
    return entry;
  }

  /** Removes a saved group by name (case-insensitive) for the connected keyboard, preserving other tabs' writes. */
  function remove(name: string): boolean {
    const lk = layoutKey.value;
    if (!lk) return false;
    const current = currentData();
    const list = current.boards[lk];
    if (!list?.length) {
      data.value = current;
      return false;
    }
    const nk = groupNameKey(name);
    const next = list.filter((g) => groupNameKey(g.name) !== nk);
    if (next.length === list.length) {
      data.value = current;
      return false;
    }

    const boards = { ...current.boards };
    if (next.length) boards[lk] = next;
    else delete boards[lk];
    const updated: OwnGroupsData = { v: 1, boards };
    data.value = updated;
    persisted = writeOwnGroups(updated);
    return true;
  }

  return { layoutKey, groups, resolved, full, findByName, save, remove };
});
