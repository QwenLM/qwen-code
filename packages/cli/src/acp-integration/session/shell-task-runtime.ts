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
import type { ShellProcessHealthSnapshot } from '@qwen-code/qwen-code-core/services/shell-process-probe.js';
import { serializeShellTask } from './tasksSnapshot.js';

const HEALTH_SAMPLE_TTL_MS = 2_000;
const MAX_HEALTH_CACHE_ENTRIES = 64;

interface CachedHealthSample {
  sampledAt: number;
  snapshot: ShellProcessHealthSnapshot | undefined;
}

const healthSampleCache = new Map<string, CachedHealthSample>();
const inFlightHealthSamples = new Map<string, Promise<CachedHealthSample>>();

function readCachedHealthSample(
  cacheKey: string,
  now: number,
): CachedHealthSample | undefined {
  const cached = healthSampleCache.get(cacheKey);
  if (!cached) return undefined;
  if (now - cached.sampledAt >= HEALTH_SAMPLE_TTL_MS) {
    healthSampleCache.delete(cacheKey);
    return undefined;
  }
  return cached;
}

function storeCachedHealthSample(
  cacheKey: string,
  now: number,
  snapshot: ShellProcessHealthSnapshot | undefined,
): void {
  for (const [key, entry] of healthSampleCache) {
    if (now - entry.sampledAt >= HEALTH_SAMPLE_TTL_MS) {
      healthSampleCache.delete(key);
    }
  }
  while (healthSampleCache.size >= MAX_HEALTH_CACHE_ENTRIES) {
    const oldestKey = healthSampleCache.keys().next().value;
    if (oldestKey === undefined) break;
    healthSampleCache.delete(oldestKey);
  }
  healthSampleCache.set(cacheKey, { sampledAt: now, snapshot });
}

function getOrSampleHealth(
  cacheKey: string,
  pid: number,
): Promise<CachedHealthSample> {
  const cached = readCachedHealthSample(cacheKey, Date.now());
  if (cached) return Promise.resolve(cached);

  const pending = inFlightHealthSamples.get(cacheKey);
  if (pending) return pending;

  const probePromise = sampleShellProcessHealth(pid)
    .then((snapshot): CachedHealthSample => {
      const sampledAt = Date.now();
      storeCachedHealthSample(cacheKey, sampledAt, snapshot);
      return { sampledAt, snapshot };
    })
    .finally(() => {
      if (inFlightHealthSamples.get(cacheKey) === probePromise) {
        inFlightHealthSamples.delete(cacheKey);
      }
    });
  inFlightHealthSamples.set(cacheKey, probePromise);
  return probePromise;
}

export function resetShellTaskRuntimeHealthCacheForTests(): void {
  healthSampleCache.clear();
  inFlightHealthSamples.clear();
}

export async function buildShellTaskRuntimeStatus(
  sessionId: string,
  config: Config,
  taskId: string,
  options?: { tailBytes?: number },
): Promise<ServeSessionTaskRuntimeStatus> {
  const persistedSessionId = config.getSessionId();
  const liveEntry = config.getBackgroundShellRegistry().get(taskId);
  const evictedEntry = liveEntry
    ? null
    : readEvictedShellTaskFromDisk(
        path.join(
          config.storage.getProjectTempDir(),
          'background-shells',
          persistedSessionId,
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
    const cacheKey = `${persistedSessionId}\0${taskId}\0${liveEntry.pid}`;
    const sample = await getOrSampleHealth(cacheKey, liveEntry.pid);
    const health = sample.snapshot;
    if (health) {
      runtime.processSampledAt = sample.sampledAt;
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
      if (health.childProcessCount !== undefined) {
        runtime.childProcessCount = health.childProcessCount;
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
      runtime.outputAgeMs = Math.max(0, Math.floor(Date.now() - stat.mtimeMs));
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
