/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
