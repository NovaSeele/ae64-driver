// Kills every process left behind by a job (Linux cgroup / /proc tree, Windows taskkill).

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sigkill(target) {
  try {
    process.kill(target, 'SIGKILL');
  } catch {
    // ESRCH / EPERM: process already gone or inaccessible.
  }
}

/**
 * Parse `/proc/self/cgroup` (cgroup v2 `0::<path>`).
 * Returns the `/sys/fs/cgroup<path>/cgroup.procs` path only when the path ends in `/switch-runner.service`.
 */
export function resolveServiceCgroupProcs(cgroupText) {
  if (typeof cgroupText !== 'string') return null;
  for (const line of cgroupText.split(/\r?\n/)) {
    const idx = line.indexOf('0::');
    if (idx !== 0) continue;
    const rel = line.slice(3).trim();
    if (!rel.startsWith('/') || rel.includes('..') || !rel.endsWith('/switch-runner.service')) {
      return null;
    }
    return `/sys/fs/cgroup${rel}/cgroup.procs`;
  }
  return null;
}

/** Parse one `/proc/<pid>/stat` line into `{ pid, ppid, pgrp }` (safe when comm holds spaces or parens). */
export function parseProcStat(pid, statText) {
  const close = statText.lastIndexOf(')');
  if (close < 0) return null;
  const fields = statText.slice(close + 2).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp)) return null;
  return { pid, ppid, pgrp };
}

function readLinuxProcTable() {
  const rows = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return rows;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const parsed = parseProcStat(pid, raw);
      if (parsed) rows.push(parsed);
    } catch {
      // Process exited while scanning.
    }
  }
  return rows;
}

/** Collect `rootPid` and all descendants from a `{ pid, ppid }` table (even if `rootPid` already exited). */
export function collectTreePids(rows, rootPid) {
  const byParent = new Map();
  const present = new Set();
  for (const row of rows) {
    present.add(row.pid);
    let list = byParent.get(row.ppid);
    if (!list) {
      list = [];
      byParent.set(row.ppid, list);
    }
    list.push(row.pid);
  }
  const found = new Set();
  const queue = [rootPid];
  if (present.has(rootPid)) found.add(rootPid);
  while (queue.length > 0) {
    const cur = queue.shift();
    const kids = byParent.get(cur);
    if (!kids) continue;
    for (const kid of kids) {
      if (kid === process.pid || found.has(kid)) continue;
      found.add(kid);
      queue.push(kid);
    }
  }
  return [...found];
}

async function killLinuxCgroup(procsPath, maxWaitMs) {
  const deadline = Date.now() + maxWaitMs;
  const selfPid = process.pid;
  while (true) {
    let pids = [];
    try {
      const text = fs.readFileSync(procsPath, 'utf8');
      pids = text
        .split(/\r?\n/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 1 && n !== selfPid);
    } catch {
      return;
    }
    if (pids.length === 0) return;
    for (const pid of pids) sigkill(pid);
    if (Date.now() >= deadline) return;
    await sleep(50);
  }
}

async function killLinuxTree(childPid, maxWaitMs) {
  const selfPid = process.pid;
  let selfPgrp = null;
  try {
    const selfStat = parseProcStat(selfPid, fs.readFileSync('/proc/self/stat', 'utf8'));
    if (selfStat) selfPgrp = selfStat.pgrp;
  } catch {
    // Ignore.
  }

  const initialRows = readLinuxProcTable();
  const pgrpByPid = new Map(initialRows.map((r) => [r.pid, r.pgrp]));
  const trackedPids = new Set(collectTreePids(initialRows, childPid));
  if (childPid > 1 && childPid !== selfPid) trackedPids.add(childPid);

  const trackedGroups = new Set();
  for (const pid of trackedPids) {
    const g = pgrpByPid.get(pid);
    if (g && g > 1 && g !== selfPgrp) trackedGroups.add(g);
  }
  if (childPid > 1 && childPid !== selfPgrp) trackedGroups.add(childPid);

  const deadline = Date.now() + maxWaitMs;
  while (true) {
    for (const g of trackedGroups) sigkill(-g);
    for (const pid of trackedPids) sigkill(pid);

    // Re-scan in case a descendant forked before SIGKILL landed.
    const rows = readLinuxProcTable();
    for (const pid of collectTreePids(rows, childPid)) {
      trackedPids.add(pid);
      const row = rows.find((r) => r.pid === pid);
      if (row && row.pgrp > 1 && row.pgrp !== selfPgrp) trackedGroups.add(row.pgrp);
    }

    const alive = [...trackedPids].filter((pid) => isPidAlive(pid));
    if (alive.length === 0) return;
    if (Date.now() >= deadline) return;
    await sleep(50);
  }
}

async function readWindowsProcTable() {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }',
      ],
      { encoding: 'utf8', timeout: 5_000, windowsHide: true },
    );
    const rows = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^(\d+),(\d+)$/.exec(line.trim());
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]) });
    }
    return rows;
  } catch {
    return [];
  }
}

async function runTaskkill(pids) {
  if (pids.length === 0) return;
  const args = ['/F', '/T'];
  for (const pid of pids) args.push('/PID', String(pid));
  try {
    await execFileAsync('taskkill', args, { timeout: 5_000, windowsHide: true });
  } catch {
    // Process may have already exited.
  }
}

async function killWindowsTree(childPid, maxWaitMs) {
  const rows = await readWindowsProcTable();
  const tree = collectTreePids(rows, childPid);
  const tracked = new Set(tree);
  if (childPid > 1 && childPid !== process.pid) tracked.add(childPid);

  const deadline = Date.now() + maxWaitMs;
  await runTaskkill([...tracked]);

  while (Date.now() < deadline) {
    const alive = [...tracked].filter((pid) => isPidAlive(pid));
    if (alive.length === 0) return;
    await runTaskkill(alive);
    await sleep(50);
  }
}

/**
 * Terminate a job child process and every process it spawned, waiting up to `maxWaitMs` (default 3 s) until gone.
 */
export async function killJobTree(childPid, { maxWaitMs = 3_000 } = {}) {
  if (!Number.isInteger(childPid) || childPid <= 1 || childPid === process.pid) return;

  if (process.platform === 'linux') {
    let procsPath = null;
    try {
      procsPath = resolveServiceCgroupProcs(fs.readFileSync('/proc/self/cgroup', 'utf8'));
    } catch {
      procsPath = null;
    }
    if (procsPath && fs.existsSync(procsPath)) {
      await killLinuxCgroup(procsPath, maxWaitMs);
      return;
    }
    await killLinuxTree(childPid, maxWaitMs);
    return;
  }

  if (process.platform === 'win32') {
    await killWindowsTree(childPid, maxWaitMs);
    return;
  }

  // Other POSIX fallback.
  sigkill(-childPid);
  sigkill(childPid);
  const deadline = Date.now() + maxWaitMs;
  while (isPidAlive(childPid) && Date.now() < deadline) {
    await sleep(50);
  }
}
