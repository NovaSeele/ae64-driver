export function resolveServiceCgroupProcs(cgroupText: string): string | null;
export function parseProcStat(pid: number, statText: string): { pid: number; ppid: number; pgrp: number } | null;
export function collectTreePids(rows: ReadonlyArray<{ pid: number; ppid: number }>, rootPid: number): number[];
export function killJobTree(childPid: number, opts?: { maxWaitMs?: number }): Promise<void>;
