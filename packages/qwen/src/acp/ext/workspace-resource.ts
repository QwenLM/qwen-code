/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import os from 'node:os';
import type {
  ShellRootSample,
  WorkspaceResourceResult,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import {
  isActiveStatus,
  isBashTask,
  type BashUnifiedTask,
  type UnifiedTask,
} from '@qwen-code/core';
import { normalizeSessionId } from '../session-id.js';

const MAX_SHELL_ROOT_SAMPLES = 32;
// ExecutionLifecycleService allocates synthetic IDs starting here when an OS
// PID collides with an active or still-flushing lifecycle slot.
const NON_PROCESS_EXECUTION_ID_START = 2_000_000_000;

export interface LiveSessionTasksEntry {
  readonly sessionId: string;
  readonly tasks: readonly UnifiedTask[];
}

export interface SessionTaskSource {
  readonly getActiveSessionIds: () => readonly string[];
  readonly getCanonicalSessionId: (sessionId: string) => string;
  readonly getSessionTasks: (
    sessionId: string,
  ) => readonly UnifiedTask[] | undefined;
}

export function collectSessionTasksForResource(
  source: SessionTaskSource,
): LiveSessionTasksEntry[] {
  const entries: LiveSessionTasksEntry[] = [];
  for (const sessionId of source.getActiveSessionIds()) {
    try {
      const allTasks = source.getSessionTasks(sessionId);
      if (!allTasks) continue;
      const canonicalId = source.getCanonicalSessionId(sessionId);
      const tasks = allTasks.filter(
        (task) =>
          task.sessionId === undefined ||
          task.sessionId === 'default' ||
          normalizeSessionId(task.sessionId) === canonicalId,
      );
      entries.push({ sessionId, tasks });
    } catch {
      continue;
    }
  }
  return entries;
}

export interface WorkspaceResourceHandlerOptions {
  readonly listSessionTasks?: () => Iterable<LiveSessionTasksEntry>;
  readonly platform?: NodeJS.Platform;
  readonly selfPid?: number;
  readonly readProcStatus?: (pid: number) => string | undefined;
}

// cpuUsage() and memoryUsage() can throw in restricted containers.
function read<T>(sample: () => T): T | undefined {
  try {
    return sample();
  } catch {
    return undefined;
  }
}

function readLinuxProcStatus(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/status`, 'utf8');
  } catch {
    return undefined;
  }
}

type BashTaskWithOptionalOsPid = BashUnifiedTask & {
  readonly osPid?: unknown;
};

function resolveShellOsPid(task: BashUnifiedTask): number | undefined {
  const explicitOsPid = (task as BashTaskWithOptionalOsPid).osPid;
  if (
    typeof explicitOsPid === 'number' &&
    Number.isSafeInteger(explicitOsPid) &&
    explicitOsPid > 0
  ) {
    return explicitOsPid;
  }
  if (
    Number.isSafeInteger(task.executionId) &&
    task.executionId > 0 &&
    task.executionId < NON_PROCESS_EXECUTION_ID_START
  ) {
    return task.executionId;
  }
  return undefined;
}

function sampleShellRoots(
  options: WorkspaceResourceHandlerOptions | undefined,
): ShellRootSample[] | undefined {
  if (!options?.listSessionTasks) return undefined;
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') return undefined;

  const selfPid = options.selfPid ?? process.pid;
  const readProcStatus = options.readProcStatus ?? readLinuxProcStatus;
  const samples: ShellRootSample[] = [];
  const seenPids = new Set<number>();

  for (const { sessionId, tasks } of options.listSessionTasks()) {
    for (const task of tasks) {
      if (samples.length >= MAX_SHELL_ROOT_SAMPLES) return samples;
      if (
        !isBashTask(task) ||
        task.kind === 'monitor' ||
        !isActiveStatus(task.status)
      ) {
        continue;
      }
      const pid = resolveShellOsPid(task);
      if (pid === undefined || seenPids.has(pid)) continue;
      seenPids.add(pid);

      const status = readProcStatus(pid);
      if (!status) continue;
      const ppid = /^PPid:\s+(\d+)/m.exec(status)?.[1];
      if (!ppid || Number(ppid) !== selfPid || /^State:\s+[ZX]/m.test(status)) {
        continue;
      }
      const rssKb = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1];
      const rssBytes = rssKb ? Number(rssKb) * 1024 : undefined;
      const agentId = task.ownerAgentId?.trim() || null;
      const callId = task.toolUseId?.trim() || undefined;
      samples.push({
        pid,
        sessionId,
        agentId,
        ...(callId ? { callId } : {}),
        ...(rssBytes !== undefined &&
        Number.isSafeInteger(rssBytes) &&
        rssBytes >= 0
          ? { rssBytes }
          : {}),
      });
    }
  }
  return samples;
}

/** CPU is averaged over the window since the previous successful poll. */
export function createWorkspaceResourceHandler(
  options?: WorkspaceResourceHandlerOptions,
): (params?: { cwd: string }) => WorkspaceResourceResult {
  const cores = os.availableParallelism();
  let previous = read(() => process.cpuUsage());
  let previousAt = Date.now();
  return () => {
    const now = Date.now();
    const current = read(() => process.cpuUsage());
    let cpuPercent = 0;
    if (previous && current && now > previousAt) {
      const usedUs =
        current.user - previous.user + (current.system - previous.system);
      const windowUs = (now - previousAt) * 1000;
      cpuPercent = Math.min(
        100,
        Math.max(0, ((usedUs / windowUs) * 100) / cores),
      );
    }
    if (current) {
      previous = current;
      previousAt = now;
    }
    const shellRoots = read(() => sampleShellRoots(options));
    return {
      rssBytes: read(() => process.memoryUsage().rss) ?? 0,
      cpuPercent,
      ...(shellRoots !== undefined ? { shellRoots } : {}),
    };
  };
}
