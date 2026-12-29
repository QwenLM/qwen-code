/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IndexedAutofixPrWatch } from '../../utils/autofixPrWatches';
import {
  getApplicableAuditEntry,
  type AutofixFleetAuditEntry,
} from './watch-fleet-audit';
import type {
  AutofixPrFleetItem,
  AutofixPrFleetItemState,
  WatchFleetDecisionBucket,
  WatchFleetPrActivityInput,
} from './watch-fleet-model';

export const WATCH_FLEET_TRIAGE_ORDER = [
  'approved_blocked',
  'needs_human',
  'watch_abnormal',
  'pr_problem',
  'executing',
  'waiting',
  'healthy',
  'terminal',
] as const;

export type WatchFleetTriagePriority =
  (typeof WATCH_FLEET_TRIAGE_ORDER)[number];

export interface WatchFleetTriageInput {
  bucket?: WatchFleetDecisionBucket;
  activity?: WatchFleetPrActivityInput;
  auditEntry?: AutofixFleetAuditEntry;
  headSha?: string;
  watchEntry?: Pick<IndexedAutofixPrWatch, 'phase' | 'needsHumanCount'>;
  fleetState?: AutofixPrFleetItemState;
  fleetItem?: Pick<
    AutofixPrFleetItem,
    'state' | 'needsHuman' | 'needsHumanCount'
  >;
  needsHumanCount?: number;
  hasConflict?: boolean;
  isQueued?: boolean;
  pendingStart?: boolean;
  prState?: string;
}

function normalizeLower(value: string | null | undefined): string {
  return value ? value.trim().toLowerCase() : '';
}

function isTerminalState(input: WatchFleetTriageInput): boolean {
  const prState = normalizeLower(input.prState);
  if (prState === 'merged' || prState === 'closed') return true;
  const phase = input.watchEntry?.phase;
  if (phase === 'merged' || phase === 'closed' || phase === 'ended') {
    return true;
  }
  const fleetState = input.fleetState ?? input.fleetItem?.state;
  return fleetState === 'ended';
}

function isApprovedButBlocked(input: WatchFleetTriageInput): boolean {
  const activity = input.activity;
  if (!activity) return false;
  if (normalizeLower(activity.reviewDecision) !== 'approved') return false;
  if (activity.isDraft === true) return true;
  if (normalizeLower(activity.mergeStateStatus) === 'draft') return true;
  const checks = normalizeLower(activity.checks);
  if (checks === 'failing' || checks === 'pending') return true;
  if (
    activity.unresolvedReviewThreads !== undefined &&
    activity.unresolvedReviewThreads > 0
  ) {
    return true;
  }
  const mergeable = normalizeLower(activity.mergeable);
  if (mergeable === 'conflicting') return true;
  const mergeStateStatus = normalizeLower(activity.mergeStateStatus);
  return (
    mergeStateStatus === 'blocked' ||
    mergeStateStatus === 'behind' ||
    mergeStateStatus === 'dirty' ||
    mergeStateStatus === 'unstable'
  );
}

function hasKnownPrProblem(input: WatchFleetTriageInput): boolean {
  if (input.hasConflict === true) return true;
  const activity = input.activity;
  if (!activity) return false;
  if (normalizeLower(activity.checks) === 'failing') return true;
  if (normalizeLower(activity.reviewDecision) === 'changes_requested') {
    return true;
  }
  const mergeable = normalizeLower(activity.mergeable);
  if (mergeable === 'conflicting') return true;
  return normalizeLower(activity.mergeStateStatus) === 'dirty';
}

export function getWatchFleetTriagePriority(
  input: WatchFleetTriageInput,
): WatchFleetTriagePriority {
  if (isTerminalState(input)) return 'terminal';

  const phase = input.watchEntry?.phase;
  const fleetState = input.fleetState ?? input.fleetItem?.state;
  const audit = getApplicableAuditEntry(
    input.auditEntry,
    input.headSha ?? input.activity?.headSha,
  );

  if (isApprovedButBlocked(input)) return 'approved_blocked';

  const needsHumanCount = Math.max(
    input.needsHumanCount ?? 0,
    input.watchEntry?.needsHumanCount ?? 0,
    input.fleetItem?.needsHumanCount ?? 0,
    input.fleetItem?.needsHuman ? 1 : 0,
  );
  if (
    input.bucket === 'needs_human' ||
    needsHumanCount > 0 ||
    phase === 'abandonedFix' ||
    audit?.phase === 'needs_human'
  ) {
    return 'needs_human';
  }

  if (
    fleetState === 'blocked' ||
    fleetState === 'failed' ||
    phase === 'idle' ||
    phase === 'unscheduled'
  ) {
    return 'watch_abnormal';
  }

  if (hasKnownPrProblem(input)) return 'pr_problem';

  if (
    input.bucket === 'fixing' ||
    input.bucket === 'auditing' ||
    fleetState === 'fixing' ||
    fleetState === 'running' ||
    phase === 'fixing'
  ) {
    return 'executing';
  }

  if (
    input.bucket === 'queued' ||
    input.isQueued === true ||
    input.pendingStart === true ||
    fleetState === 'queued'
  ) {
    return 'waiting';
  }

  return 'healthy';
}

const PRIORITY_RANK: Record<WatchFleetTriagePriority, number> = {
  approved_blocked: 0,
  needs_human: 1,
  watch_abnormal: 2,
  pr_problem: 3,
  executing: 4,
  waiting: 5,
  healthy: 6,
  terminal: 7,
};

/**
 * Stable comparator: items of equal priority compare equal, so a stable sort
 * keeps the caller's existing order inside each priority group.
 */
export function compareWatchFleetTriagePriority(
  a: WatchFleetTriageInput,
  b: WatchFleetTriageInput,
): number {
  return (
    PRIORITY_RANK[getWatchFleetTriagePriority(a)] -
    PRIORITY_RANK[getWatchFleetTriagePriority(b)]
  );
}
