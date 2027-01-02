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
import {
  getManagedSubSessionWorkspaceId,
  isManagedSubSessionTask,
} from '../../utils/managed-sub-session';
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

export function subSessionSummaryKey(
  sessionId: string,
  workspaceCwd: string | undefined,
): string {
  return `${workspaceCwd ?? ''}\0${sessionId}`;
}

export function subSessionTaskTargetKey(
  task: Pick<
    DaemonSessionSubSessionTaskStatus,
    'daemonLink' | 'workspaceCwd' | 'sessionId' | 'managedWorkspaceId'
  >,
  baseWorkspaceCwd?: string,
): string {
  const workspaceCwd = task.workspaceCwd || baseWorkspaceCwd || '';
  return `${task.daemonLink ?? ''}\0${task.managedWorkspaceId ?? ''}\0${workspaceCwd}\0${task.sessionId}`;
}

function isPlaceholderLabel(label: string, sessionId: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return true;
  const shortId = sessionId.slice(0, 8);
  return trimmed === sessionId || (shortId.length > 0 && trimmed === shortId);
}

function taskActivityTime(
  task: Pick<DaemonSessionSubSessionTaskStatus, 'startTime' | 'endTime'>,
): number {
  return task.endTime ?? task.startTime;
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function isSubSessionIssueBucket(
  bucket: SubSessionFleetBucket,
): boolean {
  return (
    bucket === 'failed' || bucket === 'interrupted' || bucket === 'unknown'
  );
}

function hasLiveSessionWork(summary: DaemonSessionSummary): boolean {
  return (
    (summary.hasActivePrompt === true && !summary.backgroundTurn) ||
    (summary.pendingPromptCount ?? 0) > 0
  );
}

function reconcileBucketWithSummary(
  bucket: SubSessionFleetBucket,
  task: Pick<DaemonSessionSubSessionTaskStatus, 'startTime' | 'endTime'>,
  summary: DaemonSessionSummary | undefined,
): SubSessionFleetBucket {
  if (!isSubSessionIssueBucket(bucket) || !summary) return bucket;
  if (summary.isWaitingForPermission || summary.isWaitingForUserQuestion) {
    return 'waiting';
  }
  if (
    summary.hasTurnError === true ||
    (summary.hasTurnError !== false && Boolean(summary.turnError))
  ) {
    return bucket;
  }
  if (hasLiveSessionWork(summary)) {
    return 'running';
  }
  if (summary.hasTurnError === false) {
    const recencyAt = parseTimestampMs(summary.recencyAt);
    if (recencyAt !== undefined && recencyAt > taskActivityTime(task)) {
      return 'completed';
    }
  }
  return bucket;
}

interface CollapsedSubSessionTask {
  task: DaemonSessionSubSessionTaskStatus;
  fallbackLabel?: string;
}

function collapseSubSessionTasks(
  tasks: readonly DaemonSessionSubSessionTaskStatus[],
  baseWorkspaceCwd?: string,
): CollapsedSubSessionTask[] {
  const grouped = new Map<string, DaemonSessionSubSessionTaskStatus[]>();
  for (const task of tasks) {
    const key = subSessionTaskTargetKey(task, baseWorkspaceCwd);
    const list = grouped.get(key);
    if (list) list.push(task);
    else grouped.set(key, [task]);
  }
  const collapsed: CollapsedSubSessionTask[] = [];
  for (const group of grouped.values()) {
    const running = group.filter((task) => task.status === 'running');
    let chosen: DaemonSessionSubSessionTaskStatus;
    if (running.length > 0) {
      chosen = running[0]!;
      let anyWaiting = chosen.waitingForInput === true;
      for (let i = 1; i < running.length; i++) {
        const candidate = running[i]!;
        if (candidate.waitingForInput === true) anyWaiting = true;
        if (candidate.startTime >= chosen.startTime) {
          chosen = candidate;
        }
      }
      if (anyWaiting && chosen.waitingForInput !== true) {
        chosen = { ...chosen, waitingForInput: true };
      }
    } else {
      chosen = group[0]!;
      for (let i = 1; i < group.length; i++) {
        const candidate = group[i]!;
        if (taskActivityTime(candidate) >= taskActivityTime(chosen)) {
          chosen = candidate;
        }
      }
    }
    let fallbackLabel: string | undefined;
    if (isPlaceholderLabel(chosen.label, chosen.sessionId)) {
      for (let i = group.length - 1; i >= 0; i--) {
        const candidate = group[i]!;
        if (!isPlaceholderLabel(candidate.label, candidate.sessionId)) {
          fallbackLabel = candidate.label.trim();
          break;
        }
      }
    }
    collapsed.push({ task: chosen, fallbackLabel });
  }
  return collapsed;
}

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
  task: Pick<
    DaemonSessionSubSessionTaskStatus,
    | 'daemonLink'
    | 'workspaceCwd'
    | 'managedWorkspaceId'
    | 'managedWorkspaceDisplayName'
  >,
  baseWorkspaceCwd: string | undefined,
): string | undefined {
  const managedId = getManagedSubSessionWorkspaceId(task);
  if (managedId) {
    const name = task.managedWorkspaceDisplayName?.trim();
    return name ? `${name} · managed:${managedId}` : `managed:${managedId}`;
  }
  if (task.daemonLink) return task.daemonLink;
  if (!baseWorkspaceCwd || !task.workspaceCwd) return undefined;
  if (task.workspaceCwd === baseWorkspaceCwd) return undefined;
  return workspaceBasename(task.workspaceCwd);
}

function lookupSubSessionSummary(
  task: Pick<
    DaemonSessionSubSessionTaskStatus,
    'daemonLink' | 'workspaceCwd' | 'sessionId' | 'managedWorkspaceId'
  >,
  options: {
    baseWorkspaceCwd?: string;
    catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
  },
): {
  taskWorkspaceCwd: string | undefined;
  summary: DaemonSessionSummary | undefined;
} {
  const taskWorkspaceCwd = task.workspaceCwd || options.baseWorkspaceCwd;
  const rawSummary =
    !task.daemonLink && !isManagedSubSessionTask(task) && taskWorkspaceCwd
      ? options.catalogSummaries?.get(
          subSessionSummaryKey(task.sessionId, taskWorkspaceCwd),
        )
      : undefined;
  const summary =
    rawSummary?.sessionId === task.sessionId &&
    rawSummary.workspaceCwd === taskWorkspaceCwd
      ? rawSummary
      : undefined;
  return { taskWorkspaceCwd, summary };
}

export function resolveSubSessionTaskBucket(
  task: DaemonSessionSubSessionTaskStatus,
  options: {
    baseWorkspaceCwd?: string;
    catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
  } = {},
): SubSessionFleetBucket {
  const { summary } = lookupSubSessionSummary(task, options);
  return reconcileBucketWithSummary(
    classifySubSessionBucket(task),
    task,
    summary,
  );
}

export function buildSubSessionFleetEntries(
  tasks: readonly DaemonSessionSubSessionTaskStatus[],
  options: {
    baseWorkspaceCwd?: string;
    catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
  } = {},
): SubSessionFleetEntry[] {
  const entries = collapseSubSessionTasks(
    tasks,
    options.baseWorkspaceCwd,
  ).map<SubSessionFleetEntry>(({ task, fallbackLabel }) => {
    const { taskWorkspaceCwd, summary } = lookupSubSessionSummary(
      task,
      options,
    );
    const isManaged = isManagedSubSessionTask(task);
    const bucket = reconcileBucketWithSummary(
      classifySubSessionBucket(task),
      task,
      summary,
    );
    const isLive = bucket === 'running' || bucket === 'waiting';
    const live = isLive && taskWorkspaceCwd ? summary : undefined;
    const turn = parseTimestampMs(live?.recencyAt);
    const updatedAt = parseTimestampMs(summary?.updatedAt);
    const recencyAt = parseTimestampMs(summary?.recencyAt);
    const recoveredAt =
      bucket === 'completed' && task.status !== 'completed'
        ? updatedAt !== undefined && recencyAt !== undefined
          ? Math.max(updatedAt, recencyAt)
          : (updatedAt ?? recencyAt)
        : undefined;
    const gitBranch =
      summary?.worktree?.branch ||
      summary?.worktree?.slug ||
      summary?.branch?.name;
    const taskLabel = task.label.trim();
    const displayLabel =
      (!isPlaceholderLabel(task.label, task.sessionId)
        ? taskLabel
        : fallbackLabel) ||
      taskLabel ||
      task.sessionId.slice(0, 8);
    return {
      task,
      displayLabel,
      location: resolveSubSessionLocation(task, options.baseWorkspaceCwd),
      bucket,
      lastTurnAt:
        turn !== undefined && turn >= task.startTime ? turn : recoveredAt,
      waitingForApproval:
        bucket === 'waiting' && live?.isWaitingForPermission === true,
      waitingForAnswer:
        bucket === 'waiting' && live?.isWaitingForUserQuestion === true,
      gitBranch,
      prs: summary?.prs,
      prSignal: derivePrQuickSignal(summary?.prs),
      canCancel: isLive && !task.daemonLink && !isManaged,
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
