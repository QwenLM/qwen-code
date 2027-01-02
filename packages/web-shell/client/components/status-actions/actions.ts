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
  buildSubSessionFleetEntries,
  subSessionTaskTargetKey,
  type SubSessionFleetEntry,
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
    const entries = buildSubSessionFleetEntries(scopedTasks, {
      baseWorkspaceCwd: workspaceCwd,
      catalogSummaries,
    });
    const groupsByKey = new Map<string, DaemonSessionSubSessionTaskStatus[]>();
    const taskOrder = new Map<string, number>();
    for (const [index, task] of scopedTasks.entries()) {
      const key = subSessionTaskTargetKey(task, workspaceCwd);
      const group = groupsByKey.get(key);
      if (group) group.push(task);
      else groupsByKey.set(key, [task]);
      if (!taskOrder.has(task.id)) taskOrder.set(task.id, index);
    }
    const orderedEntries = entries
      .map((entry) => ({
        entry,
        index: taskOrder.get(entry.task.id) ?? Number.MAX_SAFE_INTEGER,
      }))
      .sort((a, b) => a.index - b.index)
      .map(({ entry }) => entry);
    const entryLabel = (entry: SubSessionFleetEntry) => {
      const normalized = entry.displayLabel.trim().replace(/\s+/g, ' ');
      return entry.task.label.trim() && normalized
        ? normalized
        : taskLabel(entry.task);
    };
    let latestFailure = 0;
    let latestPendingFailure = 0;
    let earliestEnd = Infinity;
    let settled = true;
    const completedTasks: string[] = [];
    const pendingFailedTasks: string[] = [];
    const labels = orderedEntries.map(entryLabel);
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const label of labels) {
      if (seen.has(label)) duplicates.add(label);
      seen.add(label);
    }
    for (const [index, entry] of orderedEntries.entries()) {
      const task = entry.task;
      const bucket = entry.bucket;
      const label = labels[index];
      let name = label;
      if (duplicates.has(label)) {
        const base = `${label} (${task.id})`;
        name = base;
        for (let n = 2; seen.has(name); n++) name = `${base} #${n}`;
        seen.add(name);
      }
      const recordFailure = (
        failedTask: DaemonSessionSubSessionTaskStatus,
        failureEnd: number,
      ) => {
        latestFailure = Math.max(latestFailure, failureEnd);
        earliestEnd = Math.min(earliestEnd, failureEnd);
        if (!acknowledgedTasks?.has(failedTask)) {
          latestPendingFailure = Math.max(latestPendingFailure, failureEnd);
          pendingFailedTasks.push(name);
        }
      };
      if (bucket === 'completed') {
        const end = task.endTime ?? 0;
        if (task.status !== 'completed') continue;
        if (task.lostContact || !fresh(end) || end < task.startTime) {
          settled = false;
          continue;
        }
        completedTasks.push(name);
        earliestEnd = Math.min(earliestEnd, end);
        continue;
      }
      if (bucket === 'failed') {
        const end = task.endTime ?? 0;
        if (!task.lostContact && fresh(end) && end >= task.startTime) {
          recordFailure(task, end);
        } else {
          settled = false;
        }
        continue;
      }
      settled = false;
      if (
        bucket === 'interrupted' ||
        bucket === 'unknown' ||
        bucket === 'cancelled'
      ) {
        const group = groupsByKey.get(
          subSessionTaskTargetKey(task, workspaceCwd),
        );
        if (group) {
          let reliableFailure: DaemonSessionSubSessionTaskStatus | undefined;
          let reliableEnd = 0;
          for (const candidate of group) {
            if (
              candidate === task ||
              candidate.status !== 'failed' ||
              candidate.lostContact
            ) {
              continue;
            }
            const end = candidate.endTime ?? 0;
            if (!fresh(end) || end < candidate.startTime) continue;
            if (end >= reliableEnd) {
              reliableFailure = candidate;
              reliableEnd = end;
            }
          }
          if (reliableFailure) {
            recordFailure(reliableFailure, reliableEnd);
          }
        }
      }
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
