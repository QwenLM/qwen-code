/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonCleanupCategory =
  | 'tool-results'
  | 'updates'
  | 'agent-worktrees';

export type DaemonCleanupReason = 'scheduled' | 'pressure' | 'manual';

export interface DaemonCleanupCategoryReport {
  category: DaemonCleanupCategory;
  removed: number;
  reclaimedBytes: number;
  errors: number;
  skipped?: boolean;
  skipReason?: string;
}

export interface DaemonCleanupReport {
  dryRun: boolean;
  reason: DaemonCleanupReason;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  totalRemoved: number;
  totalReclaimedBytes: number;
  totalErrors: number;
  categories: DaemonCleanupCategoryReport[];
}

export interface DaemonCleanupLastRunSummary {
  reason: DaemonCleanupReason;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  totalRemoved: number;
  totalReclaimedBytes: number;
  totalErrors: number;
}

export interface DaemonCleanupSnapshot {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  lastRun: DaemonCleanupLastRunSummary | null;
}

export interface DaemonCleanupStatusResponse {
  categories: DaemonCleanupCategory[];
  cleanupStatus: DaemonCleanupSnapshot;
}

export interface DaemonCleanupRunRequest {
  dryRun?: boolean;
  categories?: DaemonCleanupCategory[];
}

export interface DaemonCleanupRunResponse {
  cleanup: DaemonCleanupReport;
  cleanupStatus: DaemonCleanupSnapshot;
}
