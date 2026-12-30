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
  | 'interrupted'
  | 'unknown'
  | 'completed'
  | 'cancelled';

export type SubSessionFleetFilter =
  | 'all'
  | 'running'
  | 'waiting'
  | 'issues'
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
}

export interface SubSessionFleetSummary {
  total: number;
  completed: number;
  running: number;
  waiting: number;
  failed: number;
  interrupted: number;
  unknown: number;
  cancelled: number;
  inProgress: number;
  attention: number;
  reconnecting: number;
  shouldShowFleetChip: boolean;
}

export function fleetStatusNotes(
  summary: SubSessionFleetSummary,
  t: (key: string) => string,
) {
  return [
    summary.interrupted &&
      `${t('restartRecovery.interrupted')} ${summary.interrupted}`,
    summary.unknown && `${t('subSessionFleet.unknown')} ${summary.unknown}`,
    summary.reconnecting &&
      `${t('subSessionFleet.reconnecting')} ${summary.reconnecting}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

const BUCKET_RANK: Record<SubSessionFleetBucket, number> = {
  waiting: 0,
  failed: 1,
  interrupted: 1,
  unknown: 1,
  running: 2,
  completed: 3,
  cancelled: 4,
};

export function classifySubSessionBucket(
  task: Pick<
    DaemonSessionSubSessionTaskStatus,
    'status' | 'waitingForInput' | 'lostContact'
  >,
): SubSessionFleetBucket {
  if (task.status === 'running')
    return task.waitingForInput ? 'waiting' : 'running';
  return task.lostContact &&
    (task.status === 'failed' || task.status === 'interrupted')
    ? 'unknown'
    : task.status;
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
    const summary = !task.daemonLink
      ? options.catalogSummaries?.get(task.sessionId)
      : undefined;
    const gitBranch =
      summary?.worktree?.branch ||
      summary?.worktree?.slug ||
      summary?.branch?.name;
    return {
      task,
      displayLabel: task.label.trim() || task.sessionId.slice(0, 8),
      location: resolveSubSessionLocation(task, options.baseWorkspaceCwd),
      bucket,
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
  let interrupted = 0;
  let unknown = 0;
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
      case 'unknown':
        unknown += 1;
        break;
      case 'interrupted':
        interrupted += 1;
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
  const attention = waiting + failed + interrupted + unknown;
  const reconnecting = entries.filter(
    ({ task }) =>
      task.status === 'running' && task.trackingStatus === 'lost-contact',
  ).length;

  return {
    total,
    completed,
    running,
    waiting,
    failed,
    interrupted,
    unknown,
    cancelled,
    inProgress,
    attention,
    reconnecting,
    shouldShowFleetChip:
      (total >= 2 && inProgress > 0) ||
      failed + interrupted + unknown > 0 ||
      reconnecting > 0,
  };
}

export function filterSubSessionFleet(
  entries: readonly SubSessionFleetEntry[],
  filter: SubSessionFleetFilter,
): SubSessionFleetEntry[] {
  if (filter === 'all') return [...entries];
  if (filter === 'issues') {
    return entries.filter(
      (entry) =>
        entry.bucket === 'failed' ||
        entry.bucket === 'interrupted' ||
        entry.bucket === 'unknown',
    );
  }
  return entries.filter((entry) => entry.bucket === filter);
}
