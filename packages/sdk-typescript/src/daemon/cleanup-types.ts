/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonDiskPressureLevel = 'normal' | 'soft' | 'hard' | 'critical';
export type DaemonDiskPressureSource = 'space' | 'inodes' | 'unknown';

export interface DaemonDiskMountReading {
  path: string;
  labels: string[];
  level: DaemonDiskPressureLevel;
  source: DaemonDiskPressureSource;
  totalBytes: number;
  freeBytes: number;
  usedRatio: number;
  totalInodes: number | null;
  freeInodes: number | null;
  inodeUsedRatio: number | null;
}

export interface DaemonDiskPressureSnapshot {
  level: DaemonDiskPressureLevel;
  source: DaemonDiskPressureSource;
  sampledAt: string;
  mounts: DaemonDiskMountReading[];
}

export interface DaemonHousekeepingLastRunSummary {
  reason: 'scheduled' | 'pressure' | 'manual';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  totalRemoved: number;
  totalReclaimedBytes: number;
  totalErrors: number;
}

export interface DaemonHousekeepingSnapshot {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  lastRun: DaemonHousekeepingLastRunSummary | null;
}
