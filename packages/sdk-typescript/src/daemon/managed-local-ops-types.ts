/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type ManagedLocalLogSource = 'server' | 'harness';

export interface ManagedLocalOpsHarnessSuspension {
  cleanSuspensions: number;
  revertedAttempts: number;
  eligibilityFailures: number;
  blockedTeardowns: number;
  openBusyRefusals: number;
  coldOpens: number;
  coldOpenTotalMs: number;
  approvalColdOpens: number;
  parkRefusalTotal: number;
}

export interface ManagedLocalOpsBackupMeta {
  lastSuccessfulCliVersion?: string;
  lastBackupAt?: string;
  lastBackupReason?: string;
  backupCount: number;
}

export interface ManagedLocalOpsRuntimeConfig {
  cliVersion?: string;
  hostCliVersion?: string;
  javaVersion?: string;
  javaSource?: 'bundled' | 'system';
  serverSha256Prefix?: string;
  approvalMode?: string;
  modelCount?: number;
  defaultModelId?: string;
  mcpManifestActive?: boolean;
  hookManifestActive?: boolean;
  totalManagedRssBytes?: number;
}

export interface ManagedLocalOpsWorkerItem {
  id: string;
  state: string;
  pid: number;
  alive: boolean;
  sameBoot: boolean | null;
  version: number;
  rssBytes?: number;
  startedAt?: string;
}

export interface ManagedLocalOpsControlPlaneJvm {
  uptimeMs: number;
  heapUsedBytes: number;
  heapCommittedBytes: number;
  heapMaxBytes: number | null;
  nonHeapUsedBytes: number;
  liveThreads: number;
  gcCount: number;
  gcTimeMs: number;
}

export interface ManagedLocalOpsControlPlaneDataSource {
  active: number;
  idle: number;
  maxActive: number;
  waitThreads: number;
  connectErrors: number;
}

export interface ManagedLocalOpsControlPlane {
  capturedAt?: string;
  sessions?: {
    active: number;
    harnessPlaced: number;
  };
  turns?: {
    active: number;
    actionParked: number;
    recoveryBlocked: number;
  };
  pendingActions?: number;
  recoveryBlockedHeads?: number;
  claimBacklog?: {
    count: number;
    oldestAgeMs: number;
  };
  workloadUnavailable?: boolean;
  jvm?: ManagedLocalOpsControlPlaneJvm;
  dataSource?: ManagedLocalOpsControlPlaneDataSource;
}

export interface ManagedLocalOpsWorkerGatewayStatus {
  enabled: boolean;
  mode: 'disabled' | 'external' | 'spawn';
  healthy: boolean;
  externalShellEnabled?: boolean;
  publicUrl?: string;
  providerUrl?: string;
  proxyOrigin?: string;
  pid?: number;
}

export interface ManagedLocalOpsStatusResponse {
  schemaVersion: 1;
  generatedAt: string;
  overallStatus: 'ok' | 'degraded' | 'error';
  dataDirectory: string | null;
  runtime?: ManagedLocalOpsRuntimeConfig;
  controlPlane?: ManagedLocalOpsControlPlane;
  java: {
    status: 'up' | 'down' | 'degraded' | 'unreachable';
    ready: boolean;
    httpStatus: number | null;
    pid: number | null;
    pidAlive: boolean | null;
    rssBytes?: number;
    actuatorStatus: string | null;
    components: Record<string, string>;
    componentDetails?: Record<string, string>;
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
    rssBytes?: number;
    instanceId: string | null;
    bootId?: string;
    startedAt: string | null;
    lastPollAt: string | null;
    updatedAt: string | null;
    stale: boolean;
    suspension?: ManagedLocalOpsHarnessSuspension;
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
    backupsBytes?: number | null;
    workspacesBytes?: number | null;
    runtimeBytes?: number | null;
    diskFreeBytes: number | null;
    diskTotalBytes: number | null;
    diskUsedPercent: number | null;
    backupMeta?: ManagedLocalOpsBackupMeta;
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
    totalRssBytes?: number;
    rssSampled?: number;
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
  workerGateway?: ManagedLocalOpsWorkerGatewayStatus;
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
