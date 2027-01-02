/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionSummary,
  DaemonSessionSubSessionTaskStatus,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import {
  isSubSessionIssueBucket,
  resolveSubSessionTaskBucket,
} from '../panels/sub-session-fleet-model';
import { openableSessionPrs } from '../SessionPrBadge';

export interface StatusInput {
  sessionId?: string;
  workspaceCwd?: string;
  summary?: DaemonSessionSummary;
  git?: DaemonWorkspaceGitStatus;
  checkout?: string;
  tasks?: readonly DaemonSessionSubSessionTaskStatus[];
  acknowledgedTasks?: ReadonlySet<DaemonSessionSubSessionTaskStatus>;
  catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
  skipPrNumbers?: ReadonlySet<number>;
}

export type StatusActionKind =
  | 'review'
  | 'checks'
  | 'conflict'
  | 'git'
  | 'failed'
  | 'draft'
  | 'integration'
  | 'analyze'
  | 'retry';

export interface StatusAction {
  kind: StatusActionKind;
  expires: number;
  number?: number;
  completedTasks?: readonly string[];
  failedTasks?: readonly string[];
}

export type StatusDraftKind = 'draft' | 'integration' | 'analyze' | 'retry';

export function isStatusDraftKind(
  kind: StatusActionKind,
): kind is StatusDraftKind {
  return (
    kind === 'draft' ||
    kind === 'integration' ||
    kind === 'analyze' ||
    kind === 'retry'
  );
}

export function isStatusDraftAction(
  action: StatusAction,
): action is StatusAction & { kind: StatusDraftKind } {
  return isStatusDraftKind(action.kind);
}

export const statusLifetime = 5 * 60_000;

function taskLabel(task: DaemonSessionSubSessionTaskStatus): string {
  const label = task.label.trim().replace(/\s+/g, ' ');
  return label || task.id;
}

export function statusActions(
  {
    sessionId,
    workspaceCwd,
    summary,
    git,
    checkout,
    tasks,
    acknowledgedTasks,
    catalogSummaries,
    skipPrNumbers,
  }: StatusInput,
  now: number,
): StatusAction[] {
  if (!sessionId || !workspaceCwd) return [];
  const fresh = (time: number) =>
    time > 0 && time <= now && now < time + statusLifetime;
  const actions: StatusAction[] = [];
  if (
    summary?.sessionId === sessionId &&
    summary.workspaceCwd === workspaceCwd &&
    !summary.prsUnreadable
  ) {
    const prs = openableSessionPrs(summary.prs ?? []).reverse();
    for (const kind of ['review', 'checks', 'conflict'] as const) {
      const pr = prs.find(({ number, state, activity: a }) => {
        if (
          skipPrNumbers?.has(number) ||
          state !== 'open' ||
          !a?.headSha?.trim() ||
          !fresh(Date.parse(a.observedAt))
        )
          return false;
        if (kind === 'checks') return a.checks === 'failing';
        if (kind === 'conflict') return a.mergeable === 'conflicting';
        const threads = Date.parse(a.commentsObservedAt ?? '');
        return (
          fresh(threads) &&
          threads >= Date.parse(a.observedAt) &&
          (a.unresolvedReviewThreads ?? 0) > 0
        );
      });
      if (pr?.activity) {
        actions.push({
          kind,
          number: pr.number,
          expires: Date.parse(pr.activity.observedAt) + statusLifetime,
        });
        break;
      }
    }
  }
  if (
    checkout &&
    git?.v === 2 &&
    git.workspaceCwd === checkout &&
    (git.conflicted ?? 0) > 0 &&
    git.computedAt &&
    fresh(git.computedAt)
  ) {
    actions.push({ kind: 'git', expires: git.computedAt + statusLifetime });
  }
  const scopedTasks = tasks?.filter(
    (task) => !task.daemonLink && task.workspaceCwd === workspaceCwd,
  );
  if (scopedTasks?.length) {
    const activityTime = (
      item: Pick<DaemonSessionSubSessionTaskStatus, 'startTime' | 'endTime'>,
    ) => item.endTime ?? item.startTime;
    const supersededFailure = (task: DaemonSessionSubSessionTaskStatus) => {
      const failedAt = activityTime(task);
      return scopedTasks.some(
        (other) =>
          other !== task &&
          other.sessionId === task.sessionId &&
          activityTime(other) > failedAt,
      );
    };
    const stagedTasks = scopedTasks.filter((task) => {
      if (task.status !== 'failed') return true;
      const resolved = resolveSubSessionTaskBucket(task, {
        baseWorkspaceCwd: workspaceCwd,
        catalogSummaries,
      });
      if (!isSubSessionIssueBucket(resolved)) return false;
      return task.lostContact || !supersededFailure(task);
    });
    let latestFailure = 0;
    let latestPendingFailure = 0;
    let earliestEnd = Infinity;
    let settled = true;
    const completedTasks: string[] = [];
    const pendingFailedTasks: string[] = [];
    const labels = stagedTasks.map(taskLabel);
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const label of labels) {
      if (seen.has(label)) duplicates.add(label);
      seen.add(label);
    }
    for (const [index, task] of stagedTasks.entries()) {
      const label = labels[index];
      let name = label;
      if (duplicates.has(label)) {
        const base = `${label} (${task.id})`;
        name = base;
        for (let n = 2; seen.has(name); n++) name = `${base} #${n}`;
        seen.add(name);
      }
      const end = task.endTime ?? 0;
      if (task.lostContact || !fresh(end) || end < task.startTime) {
        settled = false;
        continue;
      }
      if (task.status === 'failed') {
        latestFailure = Math.max(latestFailure, end);
        if (!acknowledgedTasks?.has(task)) {
          latestPendingFailure = Math.max(latestPendingFailure, end);
          pendingFailedTasks.push(name);
        }
      } else if (task.status === 'completed') {
        completedTasks.push(name);
      } else {
        settled = false;
        continue;
      }
      earliestEnd = Math.min(earliestEnd, end);
    }
    if (latestPendingFailure) {
      actions.push({
        kind: 'failed',
        expires: latestPendingFailure + statusLifetime,
      });
      if (settled && completedTasks.length > 0) {
        const expires = earliestEnd + statusLifetime;
        actions.push({
          kind: 'analyze',
          expires,
          completedTasks,
          failedTasks: pendingFailedTasks,
        });
        actions.push({
          kind: 'retry',
          expires,
          completedTasks,
          failedTasks: pendingFailedTasks,
        });
      }
    } else if (settled && !latestFailure && completedTasks.length > 0) {
      const expires = earliestEnd + statusLifetime;
      actions.push({ kind: 'draft', expires, completedTasks });
      if (completedTasks.length > 1)
        actions.push({ kind: 'integration', expires, completedTasks });
    }
  }
  return actions;
}
