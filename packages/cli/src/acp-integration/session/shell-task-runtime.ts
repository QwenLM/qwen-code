/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  readBackgroundShellOutputTail,
  readEvictedShellTaskFromDisk,
} from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import {
  detectShellOutputRedirectionTarget,
  sampleShellProcessHealth,
} from '@qwen-code/qwen-code-core/services/shell-process-probe.js';
import {
  STATUS_SCHEMA_VERSION,
  type ServeSessionShellTaskRuntime,
  type ServeSessionTaskRuntimeStatus,
} from '@qwen-code/acp-bridge/status';
import { serializeShellTask } from './tasksSnapshot.js';

export function parsePositiveTailBytesQuery(
  raw: unknown,
): number | undefined | 'invalid' {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return 'invalid';
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : 'invalid';
}

export async function forwardSessionTaskRuntimeRead(
  bridge: {
    getSessionTaskRuntime(
      sessionId: string,
      taskId: string,
      options?: { tailBytes?: number },
    ): Promise<ServeSessionTaskRuntimeStatus>;
  },
  sessionId: string,
  taskId: string,
  rawTailBytes: unknown,
): Promise<
  | { ok: true; data: ServeSessionTaskRuntimeStatus }
  | { ok: false; error: string }
> {
  const tailBytes = parsePositiveTailBytesQuery(rawTailBytes);
  if (tailBytes === 'invalid') {
    return { ok: false, error: '`tailBytes` must be a positive integer' };
  }
  const data =
    tailBytes !== undefined
      ? await bridge.getSessionTaskRuntime(sessionId, taskId, { tailBytes })
      : await bridge.getSessionTaskRuntime(sessionId, taskId);
  return { ok: true, data };
}

export async function buildShellTaskRuntimeStatus(
  sessionId: string,
  config: Config,
  taskId: string,
  options?: { tailBytes?: number },
): Promise<ServeSessionTaskRuntimeStatus> {
  const liveEntry = config.getBackgroundShellRegistry().get(taskId);
  const evictedEntry = liveEntry
    ? null
    : readEvictedShellTaskFromDisk(
        path.join(
          config.storage.getProjectTempDir(),
          'background-shells',
          config.getSessionId(),
        ),
        taskId,
      );
  const entry = liveEntry ?? evictedEntry;
  if (!entry) {
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      taskId,
      runtime: null,
    };
  }

  const runtime: ServeSessionShellTaskRuntime = {};
  if (
    liveEntry &&
    liveEntry.status === 'running' &&
    liveEntry.pid !== undefined
  ) {
    const health = await sampleShellProcessHealth(liveEntry.pid);
    if (health) {
      if (health.memoryBytes !== undefined) {
        runtime.memoryBytes = health.memoryBytes;
      }
      if (health.processState !== undefined) {
        runtime.processState = health.processState;
      }
      if (health.cpuTimeMs !== undefined) {
        runtime.cpuTimeMs = health.cpuTimeMs;
      }
      if (health.childProcesses && health.childProcesses.length > 0) {
        runtime.childProcesses = health.childProcesses;
      }
    }
  }

  const redirectedTarget = detectShellOutputRedirectionTarget(entry.command);
  if (redirectedTarget) {
    runtime.outputRedirectedTarget = redirectedTarget;
  }

  try {
    const stat = await fs.lstat(entry.outputFile);
    if (stat.isFile()) {
      runtime.outputBytes = stat.size;
      runtime.outputModifiedAt = stat.mtimeMs;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      runtime.outputError =
        error instanceof Error ? error.message : String(error);
    }
  }

  const tail = readBackgroundShellOutputTail(
    entry.outputFile,
    options?.tailBytes !== undefined
      ? { maxBytes: options.tailBytes }
      : undefined,
  );
  if (tail) {
    if ('error' in tail) {
      runtime.outputError ??= tail.error;
    } else {
      runtime.outputTail = tail.text;
      if (tail.truncated) runtime.outputTailTruncated = true;
    }
  }

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    taskId,
    runtime,
    ...(evictedEntry
      ? { task: serializeShellTask(evictedEntry, Date.now()) }
      : {}),
  };
}
