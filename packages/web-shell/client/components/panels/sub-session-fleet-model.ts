/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { workspaceBasename } from '../../utils/workspace';
import {
  derivePrQuickSignal,
  type LiveMonitorPrSignal,
} from '../monitor/live-monitor-model';

export type SubSessionFleetBucket =
  | 'waiting'
  | 'running'
  | 'failed'
  | 'completed'
  | 'cancelled';

export type SubSessionFleetFilter =
  | 'all'
  | 'running'
  | 'waiting'
  | 'failed'
  | 'completed';

export interface SubSessionFleetEntry {
  task: DaemonSessionSubSessionTaskStatus;
  displayLabel: string;
  location?: string;
  bucket: SubSessionFleetBucket;
  gitBranch?: string;
  prs?: DaemonSessionPrInfo[];
  prSignal?: LiveMonitorPrSignal;
  canCancel: boolean;
  lastTurnAt?: number;
  waitingForApproval?: boolean;
  waitingForAnswer?: boolean;
}

export interface SubSessionFleetSummary {
  total: number;
  completed: number;
  running: number;
  waiting: number;
  failed: number;
  cancelled: number;
  inProgress: number;
  attention: number;
  shouldShowFleetChip: boolean;
}

const BUCKET_RANK: Record<SubSessionFleetBucket, number> = {
  waiting: 0,
  failed: 1,
  running: 2,
  completed: 3,
  cancelled: 4,
};

export function subSessionSummaryKey(
  sessionId: string,
  workspaceCwd: string | undefined,
): string {
  return `${workspaceCwd ?? ''}\0${sessionId}`;
}

export function classifySubSessionBucket(
  task: Pick<DaemonSessionSubSessionTaskStatus, 'status' | 'waitingForInput'>,
): SubSessionFleetBucket {
  if (task.status === 'running') {
    return task.waitingForInput ? 'waiting' : 'running';
  }
  if (task.status === 'interrupted') {
    return 'failed';
  }
  return task.status;
}

export function resolveSubSessionLocation(
  task: Pick<DaemonSessionSubSessionTaskStatus, 'daemonLink' | 'workspaceCwd'>,
  baseWorkspaceCwd: string | undefined,
): string | undefined {
  if (task.daemonLink) return task.daemonLink;
  if (!baseWorkspaceCwd || !task.workspaceCwd) return undefined;
  if (task.workspaceCwd === baseWorkspaceCwd) return undefined;
  return workspaceBasename(task.workspaceCwd);
}

export function buildSubSessionFleetEntries(
  tasks: readonly DaemonSessionSubSessionTaskStatus[],
  options: {
    baseWorkspaceCwd?: string;
    catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
  } = {},
): SubSessionFleetEntry[] {
  const entries = tasks.map<SubSessionFleetEntry>((task) => {
    const bucket = classifySubSessionBucket(task);
    const taskWorkspaceCwd = task.workspaceCwd || options.baseWorkspaceCwd;
    const rawSummary =
      !task.daemonLink && taskWorkspaceCwd
        ? options.catalogSummaries?.get(
            subSessionSummaryKey(task.sessionId, taskWorkspaceCwd),
          )
        : undefined;
    const summary =
      rawSummary?.sessionId === task.sessionId &&
      rawSummary.workspaceCwd === taskWorkspaceCwd
        ? rawSummary
        : undefined;
    const live =
      task.status === 'running' && taskWorkspaceCwd ? summary : undefined;
    const turn = Date.parse(live?.recencyAt ?? '');
    const gitBranch =
      summary?.worktree?.branch ||
      summary?.worktree?.slug ||
      summary?.branch?.name;
    return {
      task,
      displayLabel: task.label.trim() || task.sessionId.slice(0, 8),
      location: resolveSubSessionLocation(task, options.baseWorkspaceCwd),
      bucket,
      lastTurnAt:
        turn >= task.startTime && turn <= Date.now() ? turn : undefined,
      waitingForApproval:
        bucket === 'waiting' && live?.isWaitingForPermission === true,
      waitingForAnswer:
        bucket === 'waiting' && live?.isWaitingForUserQuestion === true,
      gitBranch,
      prs: summary?.prs,
      prSignal: derivePrQuickSignal(summary?.prs),
      canCancel:
        (bucket === 'running' || bucket === 'waiting') && !task.daemonLink,
    };
  });

  // Stable sort by priority bucket so rows within the same state keep their
  // incoming launch order.
  return entries.sort((a, b) => BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket]);
}

export function summarizeSubSessionFleet(
  entries: readonly SubSessionFleetEntry[],
): SubSessionFleetSummary {
  let completed = 0;
  let running = 0;
  let waiting = 0;
  let failed = 0;
  let cancelled = 0;

  for (const entry of entries) {
    switch (entry.bucket) {
      case 'completed':
        completed += 1;
        break;
      case 'running':
        running += 1;
        break;
      case 'waiting':
        waiting += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'cancelled':
        cancelled += 1;
        break;
    }
  }

  const total = entries.length;
  const inProgress = running + waiting;
  const attention = waiting + failed;

  return {
    total,
    completed,
    running,
    waiting,
    failed,
    cancelled,
    inProgress,
    attention,
    shouldShowFleetChip:
      total >= 2 && (running > 0 || waiting > 0 || failed > 0),
  };
}

export function filterSubSessionFleet(
  entries: readonly SubSessionFleetEntry[],
  filter: SubSessionFleetFilter,
): SubSessionFleetEntry[] {
  if (filter === 'all') return [...entries];
  return entries.filter((entry) => entry.bucket === filter);
}
