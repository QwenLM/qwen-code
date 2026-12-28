/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Parses the process group ID (`pgrp`, 5th column) from a Linux `/proc/<pid>/stat`
 * line. Splitting after the last `')'` avoids misparsing executable names (`comm`)
 * that contain spaces, parentheses, or newlines.
 */
export function parseProcStatPgrp(statContent: string): number | undefined {
  const openParen = statContent.indexOf('(');
  const closeParen = statContent.lastIndexOf(')');
  if (openParen === -1 || closeParen <= openParen) return undefined;
  const fields = statContent
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  const rawPgrp = fields[2];
  if (rawPgrp === undefined || !/^\d+$/.test(rawPgrp)) return undefined;
  const pgid = Number(rawPgrp);
  return Number.isSafeInteger(pgid) && pgid > 0 ? pgid : undefined;
}

export interface ReadCurrentProcessGroupIdOptions {
  readonly platform?: NodeJS.Platform;
  readonly pid?: number;
  readonly readProcStat?: () => string;
  readonly readViaPs?: (pid: number) => string;
}

/**
 * Reads the current process's process group ID (pgid). Uses `/proc/self/stat`
 * on Linux to avoid spawning `/bin/ps` on worker startup, falling back to
 * `/bin/ps -o pgid= -p <pid>` on non-Linux platforms or when `/proc/self/stat`
 * cannot be read or parsed.
 */
export function readCurrentProcessGroupId(
  options?: ReadCurrentProcessGroupIdOptions,
): number {
  const platform = options?.platform ?? process.platform;
  if (platform === 'linux') {
    try {
      const statContent =
        options?.readProcStat?.() ?? readFileSync('/proc/self/stat', 'utf8');
      const parsed = parseProcStatPgrp(statContent);
      if (parsed !== undefined) {
        return parsed;
      }
    } catch {
      // Fall back to /bin/ps when /proc is unavailable or unreadable.
    }
  }
  const pid = options?.pid ?? process.pid;
  const output = (
    options?.readViaPs?.(pid) ??
    execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], {
      encoding: 'utf8',
    })
  ).trim();
  return /^\d+$/.test(output) ? Number(output) : Number.NaN;
}
