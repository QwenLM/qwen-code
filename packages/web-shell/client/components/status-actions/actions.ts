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
import { openableSessionPrs } from '../SessionPrBadge';

export interface StatusInput {
  sessionId?: string;
  workspaceCwd?: string;
  summary?: DaemonSessionSummary;
  git?: DaemonWorkspaceGitStatus;
  checkout?: string;
  tasks?: readonly DaemonSessionSubSessionTaskStatus[];
  skipPrNumbers?: ReadonlySet<number>;
}

type Action = {
  kind: 'review' | 'checks' | 'conflict' | 'git' | 'failed' | 'draft';
  expires: number;
  number?: number;
};

export const statusLifetime = 5 * 60_000;

export function statusActions(
  {
    sessionId,
    workspaceCwd,
    summary,
    git,
    checkout,
    tasks,
    skipPrNumbers,
  }: StatusInput,
  now: number,
): Action[] {
  if (!sessionId || !workspaceCwd) return [];
  const fresh = (time: number) =>
    time > 0 && time <= now && now < time + statusLifetime;
  const actions: Action[] = [];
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
  if (tasks?.length) {
    let latestFailure = 0;
    let earliestCompletion = Infinity;
    for (const task of tasks) {
      const end = task.endTime ?? 0;
      if (task.lostContact || !fresh(end) || end < task.startTime) {
        earliestCompletion = 0;
        continue;
      }
      if (task.status === 'failed')
        latestFailure = Math.max(latestFailure, end);
      earliestCompletion =
        task.status === 'completed' ? Math.min(earliestCompletion, end) : 0;
    }
    if (latestFailure)
      actions.push({ kind: 'failed', expires: latestFailure + statusLifetime });
    else if (earliestCompletion)
      actions.push({
        kind: 'draft',
        expires: earliestCompletion + statusLifetime,
      });
  }
  return actions;
}
