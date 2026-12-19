/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PS_TIMEOUT_MS = 1_500;
const PS_MAX_BUFFER_BYTES = 64 * 1024;
const MAX_BATCH_PIDS = 300;
const PROC_VM_RSS_RE = /^VmRSS:\s*(\d+)\s*kB$/m;
const PS_PID_RSS_LINE_RE = /^\s*(\d+)\s+(\d+)\s*$/;

export function parseProcStatusVmRssBytes(statusText: string): number | null {
  const match = PROC_VM_RSS_RE.exec(statusText);
  if (!match) return null;
  const kib = Number(match[1]);
  if (!Number.isFinite(kib) || kib < 0) return null;
  return kib * 1024;
}

export function parsePsRssOutput(
  stdout: string,
  allowedPids?: ReadonlySet<number>,
): Map<number, number> {
  const result = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = PS_PID_RSS_LINE_RE.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const kib = Number(match[2]);
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isFinite(kib) ||
      kib < 0
    ) {
      continue;
    }
    if (allowedPids && !allowedPids.has(pid)) continue;
    result.set(pid, kib * 1024);
  }
  return result;
}

export interface ReadProcessRssDeps {
  platform?: NodeJS.Platform;
  execFile?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number },
  ) => Promise<{ stdout: string }>;
  readFile?: (filePath: string, encoding: 'utf8') => Promise<string>;
}

const defaultExecFile: NonNullable<ReadProcessRssDeps['execFile']> = async (
  file,
  args,
  options,
) => {
  const result = await execFileAsync(file, [...args], options);
  return { stdout: String(result.stdout ?? '') };
};

export async function readProcessRssBytes(
  pids: readonly number[],
  deps: ReadProcessRssDeps = {},
): Promise<ReadonlyMap<number, number>> {
  const uniquePids: number[] = [];
  const seen = new Set<number>();
  for (const pid of pids) {
    if (
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      !seen.has(pid) &&
      uniquePids.length < MAX_BATCH_PIDS
    ) {
      seen.add(pid);
      uniquePids.push(pid);
    }
  }
  if (uniquePids.length === 0) return new Map();

  const platform = deps.platform ?? process.platform;
  const readFileImpl = deps.readFile ?? readFile;
  const execFileImpl = deps.execFile ?? defaultExecFile;

  if (platform === 'linux') {
    const entries = await Promise.all(
      uniquePids.map(async (pid) => {
        try {
          const text = await readFileImpl(`/proc/${pid}/status`, 'utf8');
          const bytes = parseProcStatusVmRssBytes(text);
          return bytes !== null ? ([pid, bytes] as const) : null;
        } catch {
          return null;
        }
      }),
    );
    const result = new Map<number, number>();
    for (const entry of entries) {
      if (entry) result.set(entry[0], entry[1]);
    }
    return result;
  }

  if (platform === 'darwin') {
    try {
      const { stdout } = await execFileImpl(
        'ps',
        ['-o', 'pid=,rss=', '-p', uniquePids.join(',')],
        { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER_BYTES },
      );
      return parsePsRssOutput(stdout, seen);
    } catch (error) {
      // `ps -p` exits non-zero when all requested PIDs exited, or may carry
      // partial stdout when a subset exited mid-flight or when killed on
      // timeout. Drop any unterminated trailing segment so a mid-line kill
      // cannot parse truncated digits as a valid RSS figure.
      const stdout =
        error && typeof error === 'object' && 'stdout' in error
          ? String((error as { stdout?: unknown }).stdout ?? '')
          : '';
      const lastNewline = stdout.lastIndexOf('\n');
      const completeLines =
        lastNewline === -1 ? '' : stdout.slice(0, lastNewline + 1);
      return completeLines ? parsePsRssOutput(completeLines, seen) : new Map();
    }
  }

  return new Map();
}
