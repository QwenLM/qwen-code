/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core';
import { worktreeHasWork } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  readSessionPrsDetailed,
  type SessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { WorktreeCleanupPlan } from './worktree-orphan-cleanup.js';

export interface RetentionEvictionCandidate {
  readonly plan: WorktreeCleanupPlan;
  readonly lockKey: string;
  readonly activityNs: bigint;
  readonly archiveState: SessionArchiveState;
}

const RETENTION_TIER_STANDARD_ACTIVE = 1;
const RETENTION_TIER_CLEAN_TERMINAL_PR = 0;

function isTerminalPrState(state: SessionPr['state']): boolean {
  return state === 'merged' || state === 'closed';
}

export async function hasOnlyTerminalSessionPrs(
  worktreeSidecarPath: string,
  sessionId: string,
): Promise<boolean> {
  const prSidecarPath = path.join(
    path.dirname(worktreeSidecarPath),
    `${sessionId}.pr.json`,
  );
  try {
    const detailed = await readSessionPrsDetailed(prSidecarPath);
    if (detailed.status !== 'ok' || detailed.prs.length === 0) {
      return false;
    }
    return detailed.prs.every((pr) => isTerminalPrState(pr.state));
  } catch {
    return false;
  }
}

export async function isCleanTerminalPrCandidate(
  candidate: RetentionEvictionCandidate,
): Promise<boolean> {
  if (
    !(await hasOnlyTerminalSessionPrs(
      candidate.plan.sidecarPath,
      candidate.plan.sessionId,
    ))
  ) {
    return false;
  }
  try {
    return !(await worktreeHasWork(candidate.plan.lockKey, undefined, {
      worktreeRoot: candidate.plan.worktreeRoot,
    }));
  } catch {
    return false;
  }
}

function compareRecencyThenPath(
  left: Pick<RetentionEvictionCandidate, 'activityNs' | 'lockKey'>,
  right: Pick<RetentionEvictionCandidate, 'activityNs' | 'lockKey'>,
): number {
  if (left.activityNs !== right.activityNs) {
    return left.activityNs < right.activityNs ? 1 : -1;
  }
  return left.lockKey < right.lockKey
    ? -1
    : left.lockKey > right.lockKey
      ? 1
      : 0;
}

/**
 * Selects eligible worktree candidates to evict and orders them for removal:
 * 1. Archived sessions are decoupled from the active `maxRetained` quota and
 *    evicted first (oldest first, canonical path tie-break).
 * 2. Active sessions compete for `maxRetained` slots. Only when active
 *    candidates exceed `limit` are PR sidecars and clean-worktree status
 *    consulted: clean sessions whose bound PRs are all terminal
 *    (`merged`/`closed`) evict ahead of in-progress sessions.
 */
export async function selectWorktreeEvictionOrder<
  T extends RetentionEvictionCandidate,
>(candidates: readonly T[], limit: number): Promise<T[]> {
  if (limit <= 0) {
    return [];
  }
  const archived: T[] = [];
  const active: T[] = [];
  for (const candidate of candidates) {
    if (candidate.archiveState === 'archived') {
      archived.push(candidate);
    } else {
      active.push(candidate);
    }
  }

  const evictedArchived = archived.sort(compareRecencyThenPath).reverse();

  if (active.length <= limit) {
    return evictedArchived;
  }

  const rankedActive: Array<{ candidate: T; retentionTier: number }> = [];
  for (const candidate of active) {
    const retentionTier = (await isCleanTerminalPrCandidate(candidate))
      ? RETENTION_TIER_CLEAN_TERMINAL_PR
      : RETENTION_TIER_STANDARD_ACTIVE;
    rankedActive.push({ candidate, retentionTier });
  }

  rankedActive.sort((left, right) => {
    if (left.retentionTier !== right.retentionTier) {
      return right.retentionTier - left.retentionTier;
    }
    return compareRecencyThenPath(left.candidate, right.candidate);
  });

  const evictedActive = rankedActive
    .slice(limit)
    .reverse()
    .map((entry) => entry.candidate);

  return [...evictedArchived, ...evictedActive];
}
