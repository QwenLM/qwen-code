/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type ManagedLocalLogSource = 'server' | 'harness';

export interface ManagedLocalOpsWorkerItem {
  id: string;
  state: string;
  pid: number;
  alive: boolean;
  sameBoot: boolean | null;
  version: number;
}

export interface ManagedLocalOpsStatusResponse {
  schemaVersion: 1;
  generatedAt: string;
  overallStatus: 'ok' | 'degraded' | 'error';
  dataDirectory: string | null;
  java: {
    status: 'up' | 'down' | 'degraded' | 'unreachable';
    ready: boolean;
    httpStatus: number | null;
    pid: number | null;
    pidAlive: boolean | null;
    actuatorStatus: string | null;
    components: Record<string, string>;
    checkedAt: string;
    latencyMs: number;
    error?: string;
  };
  harness: {
    status: 'ok' | 'draining' | 'degraded' | 'unavailable';
    state: string | null;
    pollStatus: string | null;
    pid: number | null;
    pidAlive: boolean | null;
    instanceId: string | null;
    startedAt: string | null;
    lastPollAt: string | null;
    updatedAt: string | null;
    stale: boolean;
    error?: string;
  };
  storage: {
    status: 'ok' | 'unavailable';
    databaseEngine?: 'h2' | 'mysql';
    databaseTarget?: string;
    dataDirectoryBytes: number | null;
    dataDirectoryBytesTruncated: boolean;
    databaseBytes: number | null;
    logsBytes: number | null;
    diskFreeBytes: number | null;
    diskTotalBytes: number | null;
    diskUsedPercent: number | null;
    error?: string;
  };
  workers: {
    status: 'ok' | 'unavailable';
    total: number;
    alive: number;
    ready: number;
    retiring: number;
    retired: number;
    stale: number;
    truncated: boolean;
    itemsTruncated: boolean;
    items: ManagedLocalOpsWorkerItem[];
    error?: string;
  };
  takeover: {
    startedAt: string | null;
    uptimeMs: number | null;
    writerLeaseDurationMs: number;
    leaseTakeoverRemainingMs: number;
    leaseTakeoverActive: boolean;
    phase: 'settling' | 'steady';
    adoptableWorkers: number;
  };
  logs: {
    sources: Array<{
      source: ManagedLocalLogSource;
      available: boolean;
      sizeBytes: number | null;
      updatedAt: string | null;
    }>;
  };
}

export interface ManagedLocalOpsLogsResponse {
  schemaVersion: 1;
  source: ManagedLocalLogSource;
  tailLines: number;
  maxTailLines: number;
  maxBytes: number;
  sizeBytes: number;
  truncatedByBytes: boolean;
  truncatedByLines: boolean;
  redactedLines: number;
  updatedAt: string;
  lines: string[];
}
