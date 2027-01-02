/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { stripDisplayControlChars } from './terminalSafe.js';

/**
 * Resident-set sampling for a process tree, used by the daemon's shell-task
 * detail surface.
 *
 * Two deliberate compromises:
 * - RSS overcounts shared pages (dynamic libraries, shared memory are counted
 *   once per process) and undercounts swapped-out pages. It answers "roughly
 *   how much is this task holding", not "what does the system charge it".
 * - The pid is sampled only while the registry still says `running`. A process
 *   that exits between the status read and the sample can have its pid reused
 *   before `ps` runs; the window is small, and a stale number is preferable to
 *   blocking the read path on a start-time probe.
 */

const SAMPLE_TIMEOUT_MS = 2_000;
const SAMPLE_MAX_BUFFER = 4 * 1024 * 1024;
/**
 * Larger buffer for the 6-column health query carrying unbounded `args=` so
 * hosts with tens of thousands of processes do not overflow stdio maxBuffer.
 */
export const POSIX_HEALTH_PS_MAX_BUFFER = 32 * 1024 * 1024;
/** `ps` reports RSS in 1024-byte units on both macOS and Linux. */
const PS_RSS_UNIT_BYTES = 1024;
/** `Win32_Process.WorkingSetSize` is already in bytes. */
const WINDOWS_RSS_UNIT_BYTES = 1;
export const MAX_CHILD_COMMAND_CHARS = 160;
const POSIX_RSS_PS_FIELDS = 'pid=,ppid=,rss=';
const POSIX_PS_FIELDS = 'pid=,ppid=,rss=,state=,cputime=,args=';

export interface ProcessNodeSample {
  pid: number;
  ppid: number;
  memoryBytes?: number;
  state?: string;
  cpuTimeMs?: number;
  command?: string;
}

const STATE_ALIASES: Readonly<Record<string, string>> = {
  R: 'R',
  S: 'S',
  I: 'S',
  D: 'D',
  U: 'D',
  T: 'T',
  Z: 'Z',
};

export function normalizeProcessState(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  return STATE_ALIASES[raw.trim().charAt(0).toUpperCase()];
}

export function sanitizeProcessCommand(
  raw: string,
  maxChars = MAX_CHILD_COMMAND_CHARS,
): string {
  const cleaned = stripDisplayControlChars(raw).replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars
    .slice(0, Math.max(0, maxChars - 1))
    .join('')
    .trimEnd()}…`;
}

export function parsePosixCpuTimeMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let days = 0;
  let rest = trimmed;
  const dashIdx = rest.indexOf('-');
  if (dashIdx >= 0) {
    const dayStr = rest.slice(0, dashIdx);
    if (!/^\d+$/.test(dayStr)) return undefined;
    days = Number(dayStr);
    rest = rest.slice(dashIdx + 1);
  }

  const parts = rest.split(':');
  if (parts.length !== 2 && parts.length !== 3) return undefined;

  let hours = 0;
  let minutesStr = '';
  let secondsStr = '';
  if (parts.length === 3) {
    if (!/^\d+$/.test(parts[0]!)) return undefined;
    hours = Number(parts[0]);
    minutesStr = parts[1]!;
    secondsStr = parts[2]!;
  } else {
    minutesStr = parts[0]!;
    secondsStr = parts[1]!;
  }
  if (!/^\d+$/.test(minutesStr) || !/^\d+(?:\.\d+)?$/.test(secondsStr)) {
    return undefined;
  }
  const minutes = Number(minutesStr);
  const seconds = Number(secondsStr);
  if (
    !Number.isFinite(days) ||
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds)
  ) {
    return undefined;
  }
  return Math.round(
    ((days * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000,
  );
}

export function parsePosixPsOutput(output: string): ProcessNodeSample[] {
  const rows: ProcessNodeSample[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(
      line,
    );
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKb = Number(match[3]);
    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !Number.isInteger(ppid) ||
      ppid < 0
    ) {
      continue;
    }
    const state = normalizeProcessState(match[4]);
    const cpuTimeMs = parsePosixCpuTimeMs(match[5]!);
    const command = sanitizeProcessCommand(match[6] ?? '');
    rows.push({
      pid,
      ppid,
      ...(Number.isFinite(rssKb) && rssKb >= 0
        ? { memoryBytes: rssKb * PS_RSS_UNIT_BYTES }
        : {}),
      ...(state !== undefined ? { state } : {}),
      ...(cpuTimeMs !== undefined ? { cpuTimeMs } : {}),
      ...(command ? { command } : {}),
    });
  }
  return rows;
}

/**
 * Single POSIX `ps` sampling entry point for the richer shell process-health
 * probe (`pid`, `ppid`, `rss`, `state`, `cputime`, `args`). Uses a 32 MiB
 * buffer because `args=` scales with host process count and argv length.
 */
export async function queryPosixProcessTable(): Promise<ProcessNodeSample[]> {
  const stdout = await run(
    'ps',
    ['-axo', POSIX_PS_FIELDS],
    POSIX_HEALTH_PS_MAX_BUFFER,
  );
  return parsePosixPsOutput(stdout);
}

export interface ProcessTableRow {
  pid: number;
  ppid: number;
  /** Resident set size in the unit the platform reports. */
  rss: number;
}

/** Parses `pid ppid rss` triplets, one per line, ignoring anything else. */
export function parseProcessTable(output: string): ProcessTableRow[] {
  const rows: ProcessTableRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rss: Number(match[3]),
    });
  }
  return rows;
}

/**
 * Sums RSS over the tree rooted at `rootPid` (the root included).
 * Returns `undefined` when the root is absent, which is the truthful answer
 * for a process that already exited.
 */
export function sumProcessTreeRssBytes(
  rows: readonly ProcessTableRow[],
  rootPid: number,
  rssUnitBytes: number,
): number | undefined {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return undefined;

  const rssByPid = new Map<number, number>();
  const childrenByPid = new Map<number, number[]>();
  for (const row of rows) {
    rssByPid.set(row.pid, row.rss);
    const siblings = childrenByPid.get(row.ppid);
    if (siblings) siblings.push(row.pid);
    else childrenByPid.set(row.ppid, [row.pid]);
  }
  if (!rssByPid.has(rootPid)) return undefined;

  let total = 0;
  const pending = [rootPid];
  const visited = new Set<number>();
  while (pending.length > 0) {
    const pid = pending.pop()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    total += (rssByPid.get(pid) ?? 0) * rssUnitBytes;
    const children = childrenByPid.get(pid);
    if (children) pending.push(...children);
  }
  return total;
}

function run(
  file: string,
  args: readonly string[],
  maxBuffer = SAMPLE_MAX_BUFFER,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: SAMPLE_TIMEOUT_MS,
        maxBuffer,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/**
 * Samples resident memory for the process tree rooted at `rootPid`, in bytes.
 * Returns `undefined` when the tree cannot be sampled (root gone, `ps`
 * unavailable, timeout). Never throws.
 *
 * Uses the compact 3-column `ps` query on POSIX (omitting unbounded `args=`)
 * so RSS-only callers stay within the 4 MiB buffer; exported as part of the
 * public process-resource surface and used directly on Windows.
 */
export async function sampleProcessTreeRssBytes(
  rootPid: number,
): Promise<number | undefined> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return undefined;
  try {
    if (process.platform === 'win32') {
      const stdout = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1} {2}" -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize }',
      ]);
      return sumProcessTreeRssBytes(
        parseProcessTable(stdout),
        rootPid,
        WINDOWS_RSS_UNIT_BYTES,
      );
    }
    const stdout = await run('ps', ['-axo', POSIX_RSS_PS_FIELDS]);
    return sumProcessTreeRssBytes(
      parseProcessTable(stdout),
      rootPid,
      PS_RSS_UNIT_BYTES,
    );
  } catch {
    return undefined;
  }
}
