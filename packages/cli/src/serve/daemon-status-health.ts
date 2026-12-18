/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  summarizeDiskHeadroom,
  type DiskSpaceSnapshot,
} from './disk-space-monitor.js';
import type { HostMemorySnapshot } from './host-memory-monitor.js';
import type { HostResourceLimitsSnapshot } from './host-resource-limits.js';
import type { LoadAdmissionSnapshot } from './load-admission.js';
import type {
  DaemonStatusIssue,
  DaemonStatusLevel,
  DaemonStatusResponse,
} from './daemon-status.js';

type DaemonStatusHealthActivity = DaemonStatusResponse['runtime']['activity'];
type DaemonStatusHealthMemoryPressure = NonNullable<
  DaemonStatusResponse['runtime']['memory']
>['pressure'];

export interface ParseDaemonStatusMetricsSinceResult {
  ok: boolean;
  metricsSince?: number;
}

export interface DaemonStatusHealthResponse {
  v: 1;
  detail: 'health';
  generatedAt: string;
  status: DaemonStatusLevel;
  issues: DaemonStatusIssue[];
  daemon: {
    pid: number;
    uptimeMs: number;
    qwenCodeVersion?: string;
    runId?: string;
  };
  runtime: {
    loading?: boolean;
    error?: string;
    activity: DaemonStatusHealthActivity;
    memory?: {
      pressure: DaemonStatusHealthMemoryPressure;
    };
    loadAdmission?: LoadAdmissionSnapshot;
    hostMemory?: HostMemorySnapshot;
    diskSpace?: DiskSpaceSnapshot;
    hostResources?: HostResourceLimitsSnapshot;
  };
}

export function parseDaemonStatusMetricsSince(
  raw: unknown,
): ParseDaemonStatusMetricsSinceResult {
  if (raw === undefined) return { ok: true, metricsSince: undefined };
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return { ok: false };
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return { ok: false };
  return { ok: true, metricsSince: parsed };
}

function compactDiskSpaceForHealth(
  diskSpace: DiskSpaceSnapshot | undefined,
): DiskSpaceSnapshot | undefined {
  if (!diskSpace) return undefined;
  const headroom =
    diskSpace.headroom ?? summarizeDiskHeadroom(diskSpace.mounts);
  return {
    enabled: diskSpace.enabled,
    level: diskSpace.level,
    sampledAtMs: diskSpace.sampledAtMs,
    ...(diskSpace.tickSampledAtMs !== undefined
      ? { tickSampledAtMs: diskSpace.tickSampledAtMs }
      : {}),
    mounts: diskSpace.mounts.filter((mount) => mount.level !== 'ok'),
    ...(headroom ? { headroom } : {}),
  };
}

export function buildDaemonStatusHealthResponse(input: {
  generatedAt: string;
  status: DaemonStatusLevel;
  issues: DaemonStatusIssue[];
  qwenCodeVersion?: string;
  runId?: string;
  activity: DaemonStatusHealthActivity;
  memoryPressure?: DaemonStatusHealthMemoryPressure;
  loadAdmission?: LoadAdmissionSnapshot;
  hostMemory?: HostMemorySnapshot;
  diskSpace?: DiskSpaceSnapshot;
  hostResources?: HostResourceLimitsSnapshot;
}): DaemonStatusHealthResponse {
  const diskSpace = compactDiskSpaceForHealth(input.diskSpace);
  return {
    v: 1,
    detail: 'health',
    generatedAt: input.generatedAt,
    status: input.status,
    issues: input.issues,
    daemon: {
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
      ...(input.qwenCodeVersion
        ? { qwenCodeVersion: input.qwenCodeVersion }
        : {}),
      ...(input.runId ? { runId: input.runId } : {}),
    },
    runtime: {
      activity: input.activity,
      ...(input.memoryPressure
        ? { memory: { pressure: input.memoryPressure } }
        : {}),
      ...(input.loadAdmission ? { loadAdmission: input.loadAdmission } : {}),
      ...(input.hostMemory ? { hostMemory: input.hostMemory } : {}),
      ...(diskSpace ? { diskSpace } : {}),
      ...(input.hostResources ? { hostResources: input.hostResources } : {}),
    },
  };
}

export function buildBootstrapDaemonStatusHealthResponse(input: {
  status: DaemonStatusLevel;
  issues: DaemonStatusIssue[];
  qwenCodeVersion?: string;
  runId?: string;
  runtimeError?: string;
  hostMemory?: HostMemorySnapshot;
  diskSpace?: DiskSpaceSnapshot;
  hostResources?: HostResourceLimitsSnapshot;
}): DaemonStatusHealthResponse {
  const diskSpace = compactDiskSpaceForHealth(input.diskSpace);
  return {
    v: 1,
    detail: 'health',
    generatedAt: new Date().toISOString(),
    status: input.status,
    issues: input.issues,
    daemon: {
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
      ...(input.qwenCodeVersion
        ? { qwenCodeVersion: input.qwenCodeVersion }
        : {}),
      ...(input.runId ? { runId: input.runId } : {}),
    },
    runtime: {
      loading: input.runtimeError === undefined,
      ...(input.runtimeError ? { error: input.runtimeError } : {}),
      activity: {
        activePrompts: 0,
        pendingPrompts: 0,
        queuedPrompts: 0,
        lastActivityAt: null,
        idleSinceMs: null,
      },
      ...(input.hostMemory ? { hostMemory: input.hostMemory } : {}),
      ...(diskSpace ? { diskSpace } : {}),
      ...(input.hostResources ? { hostResources: input.hostResources } : {}),
    },
  };
}
